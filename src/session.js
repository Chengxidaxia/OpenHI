'use strict';
const config = require('./env');
const { now, sleep, rand, clamp } = require('./util');
const tok = require('./tokenizer');

const SIM = config.sim;

/** 异步管道：把 pump 产出的事件推给协议适配器 */
class Chan {
  constructor() {
    this.buf = [];
    this.waiters = [];
    this.closed = false;
  }
  push(v) {
    if (this.closed) return;
    if (this.waiters.length) this.waiters.shift()(v);
    else this.buf.push(v);
  }
  pull() {
    if (this.buf.length) return Promise.resolve(this.buf.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((r) => this.waiters.push(r));
  }
  close() {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()(null);
  }
}

/**
 * 一次生成 = 一个 Session。
 *
 * 它对外只暴露"事件流"，事件形态和任何真实推理引擎完全一致：
 *   reasoning -> content* -> tool* -> done
 * 内部由值守人驱动：面板每敲一段字就 feed() 进来，pump 按真人/真模型共通的节奏吐出去。
 *
 * 关键在于延迟是从"请求到达"开始算的，所以值守人晚接单不会造成首 token 超慢；
 * 反过来值守人接单后飞速贴一大段，也会被限速成正常模型的吐字速度。
 */
class Session {
  constructor({ request, model, onEvent }) {
    this.id = request.id;
    this.request = request;
    this.model = model;
    this.onEvent = onEvent || (() => {});
    this.createdAt = request.created_at || now();

    this.state = 'queued'; // queued | claimed | streaming | done | failed | aborted
    this.claimedBy = null;
    this.claimedById = null; // 稳定身份（面板 operatorId / IM 的 tg:xxx），用于硬锁
    this.claimedAt = null;

    this.buf = { reasoning: '', content: '' };
    this.tools = []; // 待发工具调用
    this.finishWanted = null;
    this.stop = false;

    this.firstEmitted = false;
    this.inReasoning = false;
    this.starvedCount = 0;
    this.lastActivity = now(); // 值守人最后一次动作，供 stall 看门狗判断
    this._lastPing = 0;

    this.outText = '';
    this.outReasoning = '';
    this.toolCalls = [];
    this.toolSeq = 0;
    this.completionTokens = 0;
    this.ttft = null;

    this.rateMult = (model && model.rate_mult) || 1;
    const ft = SIM.firstToken;
    this.plannedFirstTokenDelay = clamp(
      ft.base + rand(-ft.jitter / 2, ft.jitter / 2) + (request.prompt_tokens || 0) * ft.perPromptToken,
      120,
      ft.max
    );

    // 协议参数里真正会影响输出的几个：stop / max_tokens / think
    const opt = (request.prompt && request.prompt.options) || {};
    const stop = opt.stop ?? opt.stop_sequences;
    this.stopSeqs = (Array.isArray(stop) ? stop : stop ? [stop] : []).map(String).filter(Boolean);
    this.maxTokens = Number(opt.max_tokens ?? opt.max_completion_tokens ?? opt.num_predict ?? 0) || 0;
    this.allowThinking = opt.think === false || opt.thinking === false ? false : true;
    this.holdback = '';

    this.chan = new Chan();
    this._wake = null;
    this._queueWaitTimer = null;
  }

  /* ------------------------------ 值守人接口 ------------------------------ */

  claim(op) {
    if (this.state !== 'queued') return { ok: false, reason: 'request already ' + this.state };
    this.state = 'claimed';
    this.claimedBy = op.name || '值守员';
    this.claimedById = op.id || '';
    this.claimedAt = now();
    this.lastActivity = this.claimedAt;
    this.announce('claimed', { by: this.claimedBy });
    return { ok: true };
  }

  feed(channel, delta) {
    if (this.stop || !delta) return;
    if (this.state === 'queued') return;
    this.state = 'streaming';
    this.lastActivity = now();
    this.buf[channel] = (this.buf[channel] || '') + delta;
    if (channel === 'reasoning') this.inReasoning = true;
    this._notify();
    this.announce('typing', { channel, delta });
  }

  addTool(def) {
    if (this.stop || !def || !def.name) return;
    this.state = 'streaming';
    this.lastActivity = now();
    this.tools.push({
      id: def.id || 'call_' + Math.random().toString(36).slice(2, 12),
      name: def.name,
      args: typeof def.arguments === 'string' ? def.arguments : JSON.stringify(def.arguments || {}),
    });
    this._notify();
    this.announce('tool', { name: def.name });
  }

  finish(reason = 'stop') {
    if (this.stop) return;
    this.finishWanted = reason;
    this.state = 'streaming';
    this._notify();
  }

  abort(reason = 'aborted') {
    if (this.stop) return;
    // 已经正常收尾的会话不能再被"客户端断开"覆盖成 aborted，否则库里丢 finish_reason
    if (this.state === 'done' || this.state === 'failed') return;
    this.stop = true;
    this.state = 'aborted';
    this.chan.push({ type: 'error', code: 'aborted', message: reason });
    this.chan.close();
    this.announce('aborted', { reason });
  }

  /* -------------------------------- 内部 --------------------------------- */

  _notify() {
    if (this._wake) {
      const w = this._wake;
      this._wake = null;
      w();
    }
  }

  _waitData() {
    return new Promise((r) => {
      this._wake = r;
      setTimeout(() => {
        if (this._wake === r) {
          this._wake = null;
          r();
        }
      }, 1200);
    });
  }

  _hasData() {
    return !!(this.buf.reasoning || this.buf.content || this.tools.length || this.finishWanted);
  }

  /**
   * 自动保活：排队或等人输入时按间隔发心跳事件。
   * 具体形态交给各协议适配器（SSE 注释行 / Anthropic ping / Ollama 空 delta），
   * 对客户端只是"连接还活着"，不产生任何内容。
   */
  _ping() {
    const ka = SIM.keepAlive;
    if (!ka || ka.enabled === false) return;
    const gap = Math.max(1000, Number(ka.interval) || 15000);
    const t = now();
    if (t - (this._lastPing || this.createdAt) < gap) return;
    this._lastPing = t;
    this._emit({ type: 'keepalive' });
  }

  /** 首 token 延迟：从请求到达时刻起算 */
  async _gateFirst() {
    if (this.firstEmitted) return;
    const elapsed = now() - this.createdAt;
    const need = this.plannedFirstTokenDelay;
    if (need > elapsed) await sleep(need - elapsed);
    this.firstEmitted = true;
    this.ttft = now() - this.createdAt;
    this.announce('first_token', { ttft: this.ttft });
  }

  _starved() {
    const left = (this.buf.reasoning || '').length + (this.buf.content || '').length;
    return !this.finishWanted && left <= 6;
  }

  _takeChunk(channel) {
    const src = this.buf[channel];
    const window = src.slice(0, 400);
    const chunks = tok.chunkify(window);
    if (!chunks.length) return { text: '', tokens: 0, weight: 0 };
    const pick = chunks[0];
    this.buf[channel] = src.slice(pick.text.length);
    return pick;
  }

  _delayFor(chunk) {
    const baseRate = SIM.rate.base + rand(-SIM.rate.jitter / 2, SIM.rate.jitter / 2);
    let rate = Math.max(SIM.rate.min, baseRate * this.rateMult);
    if (this._starved() && this.starvedCount < 40) {
      rate = Math.min(rate, SIM.rate.starved);
      this.starvedCount++;
    }
    let d = (Math.max(0.5, chunk.tokens) / rate) * 1000;
    const last = chunk.text.slice(-1);
    if (/[。！？!?…]/.test(last) || /\n$/.test(chunk.text)) {
      d += rand(0.55, 1.7) * SIM.punctuation.sentence;
    } else if (/[，,、；;：:—]/.test(last)) {
      d += rand(0.5, 1.4) * SIM.punctuation.clause;
    } else {
      d += rand(0, 1) * SIM.punctuation.base;
    }
    return d;
  }

  /**
   * stop 序列可能被切成两半（比如 "END" 拆成 "EN"+"D"），
   * 所以每次都要留出 maxLen-1 个字符的尾巴，等下一块进来再判断。
   */
  _applyStop(text) {
    if (!this.stopSeqs.length) return { emit: text, hit: false };
    const buf = this.holdback + text;
    let idx = -1;
    for (const s of this.stopSeqs) {
      const i = buf.indexOf(s);
      if (i >= 0 && (idx < 0 || i < idx)) idx = i;
    }
    if (idx >= 0) {
      const emit = buf.slice(0, idx);
      this.holdback = '';
      this.stopSeqs = [];
      return { emit, hit: true };
    }
    const keep = Math.max(0, ...this.stopSeqs.map((s) => s.length - 1));
    if (buf.length <= keep) {
      this.holdback = buf;
      return { emit: '', hit: false };
    }
    this.holdback = buf.slice(buf.length - keep);
    return { emit: buf.slice(0, buf.length - keep), hit: false };
  }

  async _pump() {
    // 队列静默期：没人接单时先挂住连接，像在排队 prefill
    const graceEnd = this.createdAt + SIM.queueGrace;
    while (!this.stop) {
      if (!this._hasData()) {
        if (this.finishWanted) break;
        await this._waitData();
        this._ping();
        continue;
      }

      // 还没人接单：只允许 finish/abort 穿透，内容不吐
      if (this.state === 'queued') {
        if (this.finishWanted) break;
        if (now() < graceEnd) {
          await sleep(300);
          continue;
        }
        await this._waitData();
        this._ping();
        continue;
      }

      if (this.buf.reasoning && !this.allowThinking) this.buf.reasoning = '';

      if (this.buf.reasoning) {
        await this._gateFirst();
        const c = this._takeChunk('reasoning');
        if (!c.text) continue;
        await sleep(this._delayFor(c));
        if (this.stop) break;
        this.outReasoning += c.text;
        this.completionTokens += tok.count(c.text);
        this._emit({ type: 'reasoning', text: c.text });
        // max_tokens 也覆盖思考内容（Anthropic / OpenAI 都这么算）
        if (this.maxTokens && this.completionTokens >= this.maxTokens) {
          this.finishWanted = 'length';
          break;
        }
        continue;
      }

      if (this.buf.content) {
        await this._gateFirst();
        if (this.inReasoning) {
          this.inReasoning = false;
          await sleep(rand(SIM.thinkingGap.min, SIM.thinkingGap.max));
        }
        const c = this._takeChunk('content');
        if (!c.text) continue;
        await sleep(this._delayFor(c));
        if (this.stop) break;

        const out = this._applyStop(c.text);
        if (out.emit) {
          this.outText += out.emit;
          this.completionTokens += tok.count(out.emit);
          this._emit({ type: 'content', text: out.emit });
        }
        if (out.hit) {
          this.finishWanted = 'stop';
          break;
        }
        if (this.maxTokens && this.completionTokens >= this.maxTokens) {
          this.finishWanted = 'length';
          break;
        }
        continue;
      }

      if (this.tools.length) {
        await this._gateFirst();
        const t = this.tools.shift();
        await sleep(rand(180, 900));
        if (this.stop) break;
        const idx = this.toolSeq++;
        this.toolCalls.push({ index: idx, id: t.id, name: t.name, arguments: t.args });
        this.completionTokens += tok.count(t.name + t.args) + 8;
        this._emit({ type: 'tool', index: idx, id: t.id, name: t.name, args: t.args });
        continue;
      }

      if (this.finishWanted) break;
    }

    if (this.stop) return;

    // 被 stop 序列挡下来的尾巴，如果没有命中就补发出去
    if (this.holdback) {
      const tail = this.holdback;
      this.holdback = '';
      this.outText += tail;
      this.completionTokens += tok.count(tail);
      this._emit({ type: 'content', text: tail });
    }

    await sleep(rand(120, 420));
    this._done();
  }

  _done() {
    if (this.state === 'done') return;
    let reason = this.finishWanted || 'stop';
    if (this.toolCalls.length && (reason === 'stop' || !reason)) reason = 'tool_calls';
    this.state = 'done';

    // 用整段重算，避免逐块取整带来的累积误差
    let ct = tok.count(this.outReasoning) + tok.count(this.outText);
    for (const t of this.toolCalls) ct += tok.count(t.name + t.arguments) + 8;
    this.completionTokens = ct;

    const usage = {
      prompt_tokens: this.request.prompt_tokens || 0,
      completion_tokens: this.completionTokens,
      total_tokens: (this.request.prompt_tokens || 0) + this.completionTokens,
    };
    this._emit({
      type: 'done',
      finish_reason: reason,
      usage,
      ttft: this.ttft,
      reasoning: this.outReasoning,
      content: this.outText,
      tool_calls: this.toolCalls,
    });
    this.chan.close();
    this.announce('done', { finish_reason: reason, usage });
  }

  fail(message, code = 'server_error') {
    if (this.state === 'done' || this.stop) return;
    this.stop = true;
    this.state = 'failed';
    this._emit({ type: 'error', code, message });
    this.chan.close();
    this.announce('failed', { message });
  }

  _emit(ev) {
    if (ev.type === 'content' && this.outText && !this._firstContentAt) this._firstContentAt = now();
    this.chan.push(ev);
    this.onEvent(ev);
  }

  announce(kind, extra = {}) {
    // 给面板/IM 的内部事件，不进客户端协议流
    hubEmit({
      kind,
      requestId: this.id,
      model: this.model && this.model.name,
      state: this.state,
      ...extra,
    });
  }

  async *stream() {
    for (;;) {
      const ev = await this.chan.pull();
      if (!ev) return;
      yield ev;
      if (ev.type === 'done' || ev.type === 'error') return;
    }
  }

  start() {
    this._pump().catch((e) => this.fail('internal pump error: ' + e.message));
    return this;
  }
}

/* ------------------------- 面板/IM 的订阅总线 ------------------------- */

const subscribers = new Set();
function hubEmit(ev) {
  for (const fn of subscribers) {
    try {
      fn(ev);
    } catch {}
  }
}
function subscribe(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

module.exports = { Session, Chan, subscribe, hubEmit };
