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
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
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
  const i = str.indexOf(',');
  if (!str.startsWith('data:') || i < 0) return null;
  const b64 = str.slice(i + 1);
  return Math.floor((b64.length * 3) / 4 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0));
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
};
