'use strict';
const config = require('../env');
const queue = require('../queue');
const { q } = require('../db');
const { subscribe } = require('../session');
const { readJson, sendJson, now } = require('../util');

/* ------------------------------- 通用帮助 ------------------------------- */

const short = (id) => String(id).slice(-6);
// IM 的操作者身份：用会话/账号 id 而不是显示名，硬锁才能分辨谁是谁
const tgOp = (chatId) => ({ id: 'tg:' + chatId, name: 'tg:' + chatId });
const qqOp = (sender) => ({ id: 'qq:' + sender, name: 'qq:' + sender });
const resolve = (prefix) => {
  if (!prefix) return null;
  const hit = queue.pending().find((s) => s.id.endsWith(prefix));
  return hit ? hit.id : null;
};

function summarize(s) {
  const p = s.prompt || {};
  const msgs = p.messages || [];
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  let text = '';
  if (lastUser) {
    const c = lastUser.content;
    text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join(' ') : JSON.stringify(c || '');
  }
  const atts = Array.isArray(lastUser?.attachments) ? lastUser.attachments : [];
  if (atts.length) {
    const marks = atts.map((a) => (a && a.kind === 'image' ? '[图片]' : `[文件: ${(a && a.name) || 'file'}]`)).join(' ');
    text = text ? text + ' ' + marks : marks;
  }
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
}

function notifyText(s) {
  return [
    `🔔 新请求 · ${s.model}`,
    `#${short(s.id)} · ${s.promptTokens || 0} prompt tokens · ${s.stream ? '流式' : '整包'} · ${s.protocol}`,
    '────────────',
    summarize(s),
    '────────────',
    `回 /a ${short(s.id)} <内容> 逐字回；/f ${short(s.id)} 结束`,
  ].join('\n');
}

/* --------------------------------- 通道 --------------------------------- */

const telegram = {
  name: 'telegram',
  cfg: () => config.im.telegram,
  running: false,
  offset: 0,
  bind: new Map(), // chatId -> reqId

  enabled() {
    return !!(this.cfg().enabled && this.cfg().token);
  },

  async api(method, payload) {
    const r = await fetch(`https://api.telegram.org/bot${this.cfg().token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return r.json();
  },

  async push(text) {
    for (const chatId of this.cfg().chatIds || []) {
      try {
        await this.api('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
      } catch (e) {
        console.warn('[im:telegram] push failed', e.message);
      }
    }
  },

  async start() {
    if (!this.enabled() || this.running) return;
    this.running = true;
    console.log('[im:telegram] 长轮询已启动');
    this.loop();
  },

  async loop() {
    while (this.running) {
      try {
        const r = await this.api('getUpdates', { timeout: 25, offset: this.offset, allowed_updates: ['message'] });
        if (!r.ok) {
          console.warn('[im:telegram]', r.description);
          await new Promise((x) => setTimeout(x, 8000));
          continue;
        }
        for (const u of r.result || []) {
          this.offset = u.update_id + 1;
          try {
            await this.onMessage(u.message);
          } catch (e) {
            console.warn('[im:telegram] handle', e.message);
          }
        }
      } catch (e) {
        console.warn('[im:telegram] poll error', e.message);
        await new Promise((x) => setTimeout(x, 10000));
      }
    }
  },

  async onMessage(msg) {
    if (!msg || !msg.text) return;
    const chatId = String(msg.chat.id);
    const text = msg.text.trim();
    const reply = (t) =>
      this.api('sendMessage', { chat_id: chatId, text: t, reply_to_message_id: msg.message_id, disable_web_page_preview: true });

    if (/^\/(start|help)/.test(text)) {
      return reply('OpenHuman 值守机器人\n/q 待答列表\n/a <短码> 文本  追加正文\n/r <短码> 文本  追加思考\n/t <短码> 名称 {json}  工具调用\n/f <短码> 结束\n/x <短码> 中断\n/b <短码> 绑定该请求（之后直接发文本即正文）\n/u 解绑');
    }
    if (/^\/q/.test(text) || /^\/list/.test(text)) {
      const list = queue.pending();
      if (!list.length) return reply('当前无待答请求。');
      return reply(list.map((s) => `#${short(s.id)} ${s.model} · ${s.state} · ${summarize(s).slice(0, 60)}`).join('\n'));
    }
    if (/^\/u/.test(text)) {
      this.bind.delete(chatId);
      return reply('已解绑。');
    }
    const bm = text.match(/^\/b\s+(\w+)/);
    if (bm) {
      const id = resolve(bm[1]);
      if (!id) return reply('未找到该请求。');
      queue.claim(id, tgOp(chatId));
      this.bind.set(chatId, id);
      return reply(`已绑定 #${short(id)}，直接发文本即正文，/f 结束。`);
    }
    const am = text.match(/^\/a\s+(\w+)\s+([\s\S]+)$/);
    if (am) {
      const id = resolve(am[1]);
      if (!id) return reply('未找到该请求。');
      queue.feed(id, 'content', am[2], tgOp(chatId));
      return reply(`已追加 ${am[2].length} 字 → #${short(id)}`);
    }
    const rm = text.match(/^\/r\s+(\w+)\s+([\s\S]+)$/);
    if (rm) {
      const id = resolve(rm[1]);
      if (!id) return reply('未找到该请求。');
      queue.feed(id, 'reasoning', rm[2], tgOp(chatId));
      return reply(`已追加思考 ${rm[2].length} 字`);
    }
    const tm = text.match(/^\/t\s+(\w+)\s+(\w+)\s+([\s\S]+)$/);
    if (tm) {
      const id = resolve(tm[1]);
      if (!id) return reply('未找到该请求。');
      queue.addTool(id, { name: tm[2], arguments: tm[3] }, tgOp(chatId));
      return reply(`已排队工具调用 ${tm[2]}`);
    }
    const fm = text.match(/^\/f\s+(\w+)/);
    if (fm) {
      const id = resolve(fm[1]);
      if (!id) return reply('未找到该请求。');
      queue.finish(id, 'stop', tgOp(chatId));
      this.bind.delete(chatId);
      return reply(`已结束 #${short(id)}`);
    }
    const xm = text.match(/^\/x\s+(\w+)/);
    if (xm) {
      const id = resolve(xm[1]);
      if (!id) return reply('未找到该请求。');
      queue.abort(id, 'aborted via telegram', tgOp(chatId));
      return reply(`已中断 #${short(id)}`);
    }
    // 普通文本：优先按绑定请求处理
    const bound = this.bind.get(chatId);
    if (bound && queue.get(bound)) {
      queue.feed(bound, 'content', msg.text, tgOp(chatId));
      return;
    }
    // 回复某条通知消息
    if (msg.reply_to_message && msg.reply_to_message.text) {
      const hit = msg.reply_to_message.text.match(/#([a-z0-9]{6})/);
      if (hit) {
        const id = resolve(hit[1]);
        if (id) {
          queue.feed(id, 'content', msg.text, tgOp(chatId));
          return;
        }
      }
    }
    return reply('未识别的指令，发 /help 查看。');
  },
};

const onebot = {
  name: 'onebot',
  cfg: () => config.im.onebot,
  bind: new Map(),

  enabled() {
    return !!(this.cfg().enabled && this.cfg().url);
  },

  async api(action, payload) {
    const url = this.cfg().url.replace(/\/$/, '') + '/' + action;
    const headers = { 'content-type': 'application/json' };
    if (this.cfg().token) headers.authorization = 'Bearer ' + this.cfg().token;
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload || {}) });
    return r.json().catch(() => ({}));
  },

  async push(text) {
    const t = this.cfg().target || '';
    const isGroup = /^g:/i.test(t) || /^\d{6,}$/.test(t);
    const id = t.replace(/^[a-z]:/i, '');
    try {
      if (isGroup) await this.api('send_group_msg', { group_id: Number(id), message: text });
      else await this.api('send_private_msg', { user_id: Number(id), message: text });
    } catch (e) {
      console.warn('[im:onebot] push failed', e.message);
    }
  },

  /** OneBot v11 反向 HTTP 上报 */
  async onWebhook(req, res, url) {
    // 配了 token 就校验：否则局域网任何人都能往 /im/onebot 灌 /a /f 指令，
    // 直接接管值守队列里的请求
    const tok = String(this.cfg().token || '');
    if (tok) {
      const given =
        String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() ||
        String((url && url.searchParams.get('access_token')) || '').trim();
      if (given !== tok) return sendJson(res, { ok: false, error: 'unauthorized' }, 401);
    }

    const body = await readJson(req).catch(() => ({}));
    if (body.post_type !== 'message') return sendJson(res, { ok: true });
    const text = String(body.raw_message || '').trim();
    const sender = body.user_id;
    const isGroup = body.message_type === 'group';
    const reply = (t) => {
      if (isGroup) this.api('send_group_msg', { group_id: body.group_id, message: t });
      else this.api('send_private_msg', { user_id: sender, message: t });
    };

    const bm = text.match(/^\/b\s+(\w+)/);
    if (bm) {
      const id = resolve(bm[1]);
      if (!id) return sendJson(res, (reply('未找到该请求。'), { ok: true }));
      queue.claim(id, qqOp(sender));
      this.bind.set(String(sender), id);
      reply(`已绑定 #${short(id)}`);
      return sendJson(res, { ok: true });
    }
    const bound = this.bind.get(String(sender));
    let id = bound;
    const am = text.match(/^\/a\s+(\w+)\s+([\s\S]+)$/);
    const fm = text.match(/^\/f\s+(\w+)?/);
    if (am) {
      id = resolve(am[1]);
      if (!id) return sendJson(res, (reply('未找到该请求。'), { ok: true }));
      queue.feed(id, 'content', am[2], qqOp(sender));
      return sendJson(res, { ok: true });
    }
    if (fm && (fm[1] || bound)) {
      id = fm[1] ? resolve(fm[1]) : bound;
      if (id) queue.finish(id, 'stop', qqOp(sender));
      this.bind.delete(String(sender));
      reply('已结束。');
      return sendJson(res, { ok: true });
    }
    if (id && queue.get(id) && text && !text.startsWith('/')) {
      queue.feed(id, 'content', text, qqOp(sender));
    }
    return sendJson(res, { ok: true });
  },
};

const wecom = {
  name: 'wecom',
  cfg: () => config.im.wecom,
  enabled() {
    return !!(this.cfg().enabled && this.cfg().webhook);
  },
  async push(text) {
    try {
      await fetch(this.cfg().webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
      });
    } catch (e) {
      console.warn('[im:wecom] push failed', e.message);
    }
  },
};

/* --------------------------------- 编排 --------------------------------- */

let started = false;

function start() {
  if (started) return;
  started = true;
  telegram.start();

  subscribe((ev) => {
    if (ev.kind !== 'queued') return;
    const s = queue.get(ev.requestId);
    const snap = s ? queue.snapshot(s) : { id: ev.requestId, model: ev.model, promptTokens: ev.promptTokens, stream: ev.stream, protocol: ev.protocol, prompt: {} };
    const text = notifyText(snap);
    for (const ch of [telegram, onebot, wecom]) {
      if (ch.enabled()) ch.push(text).catch(() => {});
    }
  });

  const on = [telegram, onebot, wecom].filter((c) => c.enabled()).map((c) => c.name);
  if (on.length) console.log('[im] 已启用的通知通道：' + on.join(', '));
}

async function handleWebhook(req, res, url) {
  if (url.pathname === '/im/onebot') return onebot.onWebhook(req, res, url);
  return sendJson(res, { error: 'not found' }, 404);
}

module.exports = { start, handleWebhook, telegram, onebot, wecom };
