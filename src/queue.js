'use strict';
const config = require('./env');
const { q } = require('./db');
const tok = require('./tokenizer');
const auth = require('./auth');
const { Session, subscribe, hubEmit } = require('./session');
const { uid, now } = require('./util');

const sessions = new Map(); // id -> Session
let inflight = 0;

/* 生命周期收尾：写库 + 释放 */
subscribe((ev) => {
  const s = sessions.get(ev.requestId);
  if (!s) return;
  if (ev.kind === 'done') {
    const answer =
      (s.outReasoning ? '[reasoning]\n' + s.outReasoning + '\n\n[content]\n' : '') + (s.outText || '');
    q.finishRequest(s.id, ev.finish_reason || 'stop', ev.usage?.completion_tokens || 0, answer);
    // 按实际消耗记到密钥头上
    auth.settle(s.apiKey, (s.request.prompt_tokens || 0) + (ev.usage?.completion_tokens || 0));
    s._finalized = true;
    scheduleCleanup(s.id);
  } else if (ev.kind === 'failed') {
    q.failRequest(s.id, ev.message || 'failed');
    s._finalized = true;
    scheduleCleanup(s.id);
  } else if (ev.kind === 'aborted') {
    q.setState(s.id, 'aborted');
    s._finalized = true;
    s._onFinal && s._onFinal(); // 中断同样要释放并发计数，否则槽位永久泄漏
    scheduleCleanup(s.id);
  } else if (ev.kind === 'first_token') {
    // 首字时间落库，面板的"首字延迟"与历史统计才有数据
    q.firstToken(s.id);
  }
});

/**
 * 卡死看门狗：接单后长时间没有任何输出（缓冲空、无待发工具、未请求结束），
 * 说明值守人掉线或忘了收尾，按 queue.stallTimeout 释放，避免客户端一直挂着。
 */
setInterval(() => {
  const limit = Number(config.queue.stallTimeout) || 0;
  if (!limit) return;
  const t = now();
  for (const s of sessions.values()) {
    if (s.state !== 'claimed' && s.state !== 'streaming') continue;
    if (s.finishWanted) continue;
    if (s.buf.content || s.buf.reasoning || s.tools.length) continue;
    if (t - (s.lastActivity || s.createdAt) < limit) continue;
    s.fail(`no output for ${Math.round(limit / 1000)}s, released by watchdog`, 'stalled');
  }
}, 15000).unref?.();

function scheduleCleanup(id) {
  setTimeout(() => {
    const s = sessions.get(id);
    if (s && s.chan.closed) sessions.delete(id);
  }, 60000).unref?.();
}

function inflightCount() {
  return inflight;
}

function previewOf(prompt) {
  const msgs = prompt?.messages || [];
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user') || msgs[msgs.length - 1];
  let text = '';
  if (lastUser) {
    const c = lastUser.content;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) text = c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join(' ');
    else text = JSON.stringify(c || '');
  }
  // 附件不进正文，摘要里单独补上标记，否则"只发了一张图"的请求看起来是空的
  const atts = Array.isArray(lastUser?.attachments) ? lastUser.attachments : [];
  if (atts.length) {
    const marks = atts.map((a) => (a && a.kind === 'image' ? '[图片]' : `[文件: ${(a && a.name) || 'file'}]`)).join(' ');
    text = text ? text + ' ' + marks : marks;
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * 建一次生成会话。
 * @param {object} o
 * @param {string} o.protocol  ollama | openai | deepseek | anthropic
 * @param {string} o.endpoint  原始路径，便于面板区分来源
 * @param {object} o.model     模型配置行
 * @param {object} o.prompt    归一化后的请求（messages/tools/options/...）
 * @param {boolean} o.stream
 * @param {string} o.userAgent
 * @param {string} o.client
 */
function create(o) {
  if (inflight >= config.server.maxInflight) {
    const err = new Error('server is overloaded, please retry later');
    err.status = 429;
    throw err;
  }

  const promptTokens = tok.countPrompt(o.prompt.messages || [], o.prompt.tools || [], o.prompt.system || '');
  const id = o.id || uid('chatcmpl');
  q.createRequest({
    id,
    model: o.model.name,
    protocol: o.protocol,
    endpoint: o.endpoint,
    stream: o.stream,
    prompt: o.prompt,
    prompt_tokens: promptTokens,
    user_agent: o.userAgent,
    client: o.client,
    key_id: o.key ? o.key.id : '',
    key_name: o.key ? o.key.name : '',
  });

  const request = q.getRequest(id);
  const session = new Session({ request, model: o.model });
  session.apiKey = o.key || null;
  sessions.set(id, session);
  inflight++;

  // 幂等：done / fail / abort 任一路径先到先算，重复调用不再重复扣减
  let counted = false;
  session._onFinal = () => {
    if (counted) return;
    counted = true;
    inflight = Math.max(0, inflight - 1);
  };

  const origDone = session._done.bind(session);
  session._done = function patched() {
    origDone();
    session._onFinal();
  };
  const origFail = session.fail.bind(session);
  session.fail = function patchedFail(msg, code) {
    origFail(msg, code);
    session._onFinal();
  };

  session.start();

  hubEmit({
    kind: 'queued',
    requestId: id,
    model: o.model.name,
    protocol: o.protocol,
    endpoint: o.endpoint,
    promptTokens,
    createdAt: session.createdAt,
    preview: previewOf(o.prompt),
    stream: o.stream,
    client: o.client || '',
  });

  const timer = setTimeout(() => {
    if (!session._finalized && !session.stop) {
      session.fail('request timeout while waiting for completion', 'timeout');
    }
  }, config.queue.requestTimeout);
  timer.unref?.();

  return session;
}

function get(id) {
  return sessions.get(id) || null;
}

/* ------------------------------ 值守人身份 ------------------------------ */

/**
 * 统一成 { id, name }。
 * id 是稳定身份（面板的 operatorId、IM 的 tg:xxx），硬锁靠它判断；
 * 只传字符串的旧调用方视为"无身份"，不参与锁定，保持向后兼容。
 */
function normOp(operator) {
  if (!operator) return { id: '', name: '值守员' };
  if (typeof operator === 'string') return { id: '', name: operator };
  return { id: String(operator.id || ''), name: String(operator.name || '值守员') };
}

/** 当前请求是否被别人占着；返回 null 表示可以写 */
function lockOf(s, op) {
  if (!s.claimedById || !op.id || s.claimedById === op.id) return null;
  return s.claimedBy || '其他人';
}

function claim(id, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  if (s.state !== 'queued') return { ok: false, reason: 'already ' + s.state };
  const op = normOp(operator);
  const r = s.claim(op);
  if (r.ok) {
    q.claimRequest(id, op.name);
    q.audit(op.name, 'claim', id, { model: s.model?.name });
  }
  return r;
}

function feed(id, channel, delta, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  const op = normOp(operator);

  if (s.state === 'queued') {
    // 值守人直接开打（未点接单）也算接管
    const r = s.claim(op);
    if (r.ok) q.claimRequest(id, op.name);
  }
  const held = lockOf(s, op);
  if (held) return { ok: false, reason: `已被 ${held} 接管`, lockedBy: held };

  s.feed(channel, delta);
  return { ok: true };
}

function addTool(id, def, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  const op = normOp(operator);

  if (s.state === 'queued') {
    const r = s.claim(op);
    if (r.ok) q.claimRequest(id, op.name);
  }
  const held = lockOf(s, op);
  if (held) return { ok: false, reason: `已被 ${held} 接管`, lockedBy: held };

  s.addTool(def);
  return { ok: true };
}

function finish(id, reason = 'stop', operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  const op = normOp(operator);
  const held = lockOf(s, op);
  if (held) return { ok: false, reason: `已被 ${held} 接管`, lockedBy: held };

  s.finish(reason);
  q.audit(op.name, 'finish', id, { reason });
  return { ok: true };
}

/** 抢管：把所有权强制转给当前操作者（两人值守时解决卡死） */
function takeover(id, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  if (s.state === 'done' || s.state === 'failed' || s.state === 'aborted') {
    return { ok: false, reason: 'request already ' + s.state };
  }
  const op = normOp(operator);
  const from = s.claimedBy || '';
  const wasQueued = s.state === 'queued';

  s.claimedBy = op.name;
  s.claimedById = op.id || '';
  s.claimedAt = now();
  s.lastActivity = now();
  if (wasQueued) {
    s.state = 'claimed';
    q.claimRequest(id, op.name);
  }
  q.audit(op.name, 'takeover', id, { from });
  s.announce('claimed', { by: op.name, takeover: true });
  return { ok: true, from };
}

/** 释放：只允许在还没开始输出时放手，让给别人接 */
function release(id, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  const op = normOp(operator);
  const held = lockOf(s, op);
  if (held) return { ok: false, reason: `已被 ${held} 接管`, lockedBy: held };
  if (s.state !== 'claimed') {
    return { ok: false, reason: s.state === 'queued' ? '当前无人接管' : '已经开始输出，只能中断' };
  }

  s.claimedBy = null;
  s.claimedById = null;
  s.claimedAt = null;
  s.state = 'queued';
  q.setState(id, 'queued');
  q.audit(op.name, 'release', id, {});
  return { ok: true };
}

function abort(id, message, operator) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'unknown request' };
  // 中断是安全阀：别人接管着也允许强停，但审计里会记下是谁干的
  const op = normOp(operator);
  s.abort(message || 'aborted by operator');
  q.audit(op.name, 'abort', id, { message, heldBy: s.claimedBy || '' });
  return { ok: true };
}

/** 面板用：会话快照（含实时输出，便于多值守协同查看） */
function snapshot(s) {
  return {
    id: s.id,
    model: s.model?.name,
    modelDisplay: s.model?.display,
    protocol: s.request.protocol,
    endpoint: s.request.endpoint,
    state: s.state,
    stream: !!s.request.stream,
    createdAt: s.createdAt,
    claimedAt: s.claimedAt,
    claimedBy: s.claimedBy,
    claimedById: s.claimedById,
    promptTokens: s.request.prompt_tokens,
    prompt: s.request.prompt,
    preview: previewOf(s.request.prompt),
    outText: s.outText,
    outReasoning: s.outReasoning,
    toolCalls: s.toolCalls,
    ttft: s.ttft,
    finishWanted: s.finishWanted,
    client: s.request.client,
    userAgent: s.request.user_agent,
    keyName: s.request.key_name || '',
  };
}

function pending() {
  const out = [];
  for (const s of sessions.values()) {
    if (s.state === 'queued' || s.state === 'claimed' || s.state === 'streaming') out.push(snapshot(s));
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

function all() {
  return [...sessions.values()].map(snapshot);
}

module.exports = {
  create,
  get,
  claim,
  feed,
  addTool,
  finish,
  abort,
  takeover,
  release,
  pending,
  all,
  snapshot,
  inflightCount,
  sessions,
};
