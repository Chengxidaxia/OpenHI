'use strict';
const crypto = require('crypto');

const uid = (prefix = 'r') => prefix + '_' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex');
const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const rand = (a, b) => a + Math.random() * (b - a);
const randi = (a, b) => Math.floor(rand(a, b + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function readBody(req, limit = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    // 先看 Content-Length：超大请求连读都不用读，直接回 413
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > limit) {
      return reject(
        Object.assign(new Error(`payload too large (max ${Math.round(limit / 1024 / 1024)}MB)`), { status: 413 })
      );
    }

    let size = 0;
    const chunks = [];
    let done = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    // 超限时不能立刻 req.destroy()，否则调用方没机会把 413 写回去，
    // 客户端只会看到连接被重置。先暂停接收，留一点时间回包，再断开。
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      try {
        req.pause();
      } catch {}
      setTimeout(() => {
        try {
          req.destroy();
        } catch {}
      }, 500).unref?.();
      reject(err);
    };

    function onData(c) {
      size += c.length;
      if (size > limit) {
        fail(Object.assign(new Error(`payload too large (max ${Math.round(limit / 1024 / 1024)}MB)`), { status: 413 }));
        return;
      }
      chunks.push(c);
    }
    function onEnd() {
      if (done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    }
    function onError(e) {
      if (done) return;
      done = true;
      cleanup();
      reject(e);
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

async function readJson(req) {
  // 路由层要先拿到 model 做鉴权/白名单，处理器还要再读一次，这里做一次性缓存
  if (req._jsonBody !== undefined) return req._jsonBody;
  if (req._jsonPromise) return req._jsonPromise;
  req._jsonPromise = (async () => {
    const raw = await readBody(req);
    if (!raw || !raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw Object.assign(new Error('invalid JSON body'), { status: 400 });
    }
  })();
  req._jsonBody = await req._jsonPromise;
  return req._jsonBody;
}

function send(res, status, body, headers = {}) {
  if (res.writableEnded) return;
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sendJson(res, body, status = 200, headers = {}) {
  send(res, status, JSON.stringify(body), headers);
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader(
    'access-control-allow-headers',
    'content-type,authorization,x-api-key,anthropic-version,anthropic-beta,x-stainless-arch,x-stainless-lang,x-stainless-os,x-stainless-package-version,x-stainless-runtime,x-stainless-runtime-version'
  );
  res.setHeader('access-control-expose-headers', 'x-request-id,request-id');
}

/* ------------------------------- SSE / NDJSON ------------------------------ */

class Sse {
  constructor(res, { event = null, ping = 15000 } = {}) {
    this.res = res;
    this.event = event;
    this.closed = false;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    if (res.flushHeaders) res.flushHeaders();
    this.pingTimer = ping
      ? setInterval(() => {
          if (!this.closed) this.res.write(': ping\n\n');
        }, ping)
      : null;
    this.pingTimer && this.pingTimer.unref && this.pingTimer.unref();
    res.on('close', () => {
      this.closed = true;
      this.pingTimer && clearInterval(this.pingTimer);
    });
  }
  write(text, ev = this.event) {
    if (this.closed) return false;
    let head = '';
    if (ev) head += `event: ${ev}\n`;
    for (const line of String(text).split('\n')) head += `data: ${line}\n`;
    head += '\n';
    this.res.write(head);
    return true;
  }
  raw(chunk) {
    if (this.closed) return false;
    this.res.write(chunk);
    return true;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.pingTimer && clearInterval(this.pingTimer);
    this.res.end();
  }
}

class Ndjson {
  constructor(res) {
    this.res = res;
    this.closed = false;
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    if (res.flushHeaders) res.flushHeaders();
    res.on('close', () => {
      this.closed = true;
    });
  }
  write(obj) {
    if (this.closed) return false;
    this.res.write(JSON.stringify(obj) + '\n');
    return true;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.res.end();
  }
}

/* --------------------------------- helpers -------------------------------- */

function iso(ms) {
  return new Date(ms || Date.now()).toISOString();
}

function beijingStamp(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`;
}

function shortTime(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function safeJson(text, fallback = null) {
  if (text == null) return fallback;
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/* ---------------------------- 附件（图片 / 文件） ---------------------------- */
// 统一结构：{ kind: 'image'|'file', mime, name, data, size, truncated? }
// data 为 data: URL 或普通 http(s) URL，前端可直接放进 img.src / a.href
// 附件会随 prompt 一起落到 SQLite，所以设上限：超过就只留元数据，内容不落库

const MAX_ATTACH_BYTES = 8 * 1024 * 1024;

function limitAttachment(a) {
  if (!a) return null;
  if (a.size != null && a.size > MAX_ATTACH_BYTES) {
    return { kind: a.kind, mime: a.mime, name: a.name, size: a.size, data: '', truncated: true };
  }
  return a;
}

function dataUrlOf(value, mime = 'application/octet-stream') {
  if (value == null) return '';
  const s = String(value);
  if (!s) return '';
  if (/^(data:|https?:\/\/|blob:|\/)/i.test(s)) return s;
  // Ollama 的 images 是裸 base64
  return 'data:' + mime + ';base64,' + s;
}

function mimeOfDataUrl(s) {
  const m = /^data:([^;,]+)/.exec(String(s || ''));
  return m ? m[1] : '';
}

function guessImageMime(s) {
  const m = mimeOfDataUrl(s);
  if (m) return m;
  if (/\.jpe?g(\?|$)/i.test(String(s))) return 'image/jpeg';
  if (/\.png(\?|$)/i.test(String(s))) return 'image/png';
  if (/\.gif(\?|$)/i.test(String(s))) return 'image/gif';
  if (/\.webp(\?|$)/i.test(String(s))) return 'image/webp';
  // 裸 base64（Ollama 的 images）没有媒体类型，按文件头魔数判断
  try {
    const head = Buffer.from(String(s).slice(0, 32), 'base64');
    if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e) return 'image/png';
    if (head.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
    if (head.slice(0, 4).toString('latin1') === 'RIFF' && head.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
  } catch {}
  return 'image/png';
}

/** 估算 data URL 解码后的字节数，仅用于面板显示 */
function dataSize(s) {
  const str = String(s || '');
  if (!str.startsWith('data:')) return null;
  const comma = str.indexOf(',');
  if (comma < 0) return null;
  const meta = str.slice(5, comma);
  const body = str.slice(comma + 1);
  // 非 base64 的 data URL（data:text/plain,hello）是百分号编码的文本，不能按 3/4 折算
  if (!/;base64$/i.test(meta)) {
    try {
      return Buffer.byteLength(decodeURIComponent(body), 'utf8');
    } catch {
      return Buffer.byteLength(body, 'utf8');
    }
  }
  const pad = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((body.length * 3) / 4) - pad);
}

function imageAttachment(value) {
  const data = dataUrlOf(value, 'image/png');
  return limitAttachment(data ? { kind: 'image', mime: guessImageMime(data), name: '', data, size: dataSize(data) } : null);
}

function fileAttachment(value, name = 'file', mime = '') {
  const data = dataUrlOf(value, mime || 'application/octet-stream');
  if (!data) return null;
  return limitAttachment({
    kind: 'file',
    mime: mime || mimeOfDataUrl(data) || 'application/octet-stream',
    name: String(name || 'file'),
    data,
    size: dataSize(data),
  });
}

function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

/* ------------------------------ 客户端 IP ------------------------------- */

function isLoopback(ip) {
  const s = String(ip || '');
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

/**
 * 取真实客户端 IP。
 * 放在 frp / nginx 后面时，socket 永远是代理的地址，必须看 X-Forwarded-For。
 * 但只信任来自本机（loopback）的代理头——否则任何客户端伪造一个
 * "X-Forwarded-For: 1.2.3.4" 就能绕过按 IP 限流。
 */
function clientIp(req) {
  const sock = String((req.socket && req.socket.remoteAddress) || '');
  let trust = false;
  try {
    // 注意：env 模块直接导出 config 对象，不是 { config }
    trust = !!require('./env').server?.trustProxy;
  } catch {}
  if (trust && isLoopback(sock)) {
    const xff = req.headers['x-forwarded-for'];
    const raw = String(Array.isArray(xff) ? xff[0] : xff || '');
    // 取最右边那条：frp / nginx 都是把真实 IP 追加到客户端自带的值后面
    // （XFF: "<客户端可能伪造的>, <代理看到的真实 IP>"），取第一个等于信任伪造值
    const parts = raw
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
    const real = req.headers['x-real-ip'];
    if (real) return String(real).trim();
  }
  return sock || 'unknown';
}

/* ---------------------------- 非流式占位写入器 ---------------------------- */

/**
 * 非流式请求要等答案写完才返回，人工作答可能要几分钟，这段时间一个字节都不发，
 * 任何带空闲超时的客户端都会断。这里在收到保活事件时先发响应头，再往连接里写
 * 一个空格——JSON 允许前导空白，客户端最后 json.loads / JSON.parse 照样能解析。
 *
 * 注意：它只对"空闲超时"有效，救不了 curl -m 60 这种总时长限制。
 */
function jsonHolder(res, headers = {}) {
  let started = false;
  return {
    started: () => started,
    pad() {
      if (!started) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...headers });
        started = true;
      }
      res.write(' ');
    },
    /** 已经发过头就直接收尾，返回 true；没发过返回 false，交给调用方走 sendJson */
    end(obj) {
      if (!started) return false;
      res.end(JSON.stringify(obj));
      return true;
    },
  };
}

module.exports = {
  uid,
  now,
  sleep,
  rand,
  randi,
  pick,
  clamp,
  readBody,
  readJson,
  send,
  sendJson,
  cors,
  Sse,
  Ndjson,
  iso,
  beijingStamp,
  shortTime,
  safeJson,
  dataUrlOf,
  mimeOfDataUrl,
  guessImageMime,
  dataSize,
  imageAttachment,
  fileAttachment,
  formatSize,
  jsonHolder,
  clientIp,
  isLoopback,
};
