'use strict';

// 过滤掉 node:sqlite 的实验性警告，其余照常输出
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w && w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  console.warn('[warning]', w.message);
});

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const config = require('./src/env');
const auth = require('./src/auth');
const ollama = require('./src/protocols/ollama');
const openai = require('./src/protocols/openai');
const anthropic = require('./src/protocols/anthropic');
const panel = require('./src/panel/api');
const im = require('./src/im');
const { readJson, sendJson, cors, shortTime, beijingStamp, clientIp, isLoopback } = require('./src/util');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const BUILD = Date.now().toString(36);

// 默认 API Key：启动横幅与聊天页注入共用，避免页面里让用户手填
let bootApiKey = '';
function defaultApiKey() {
  if (!bootApiKey) {
    try {
      const k = auth.ensureDefaultKey();
      bootApiKey = k ? k.key : '';
    } catch (e) {
      console.error('[auth] 取默认密钥失败：', e.message);
    }
  }
  return bootApiKey;
}

function serveStatic(res, filePath, inject = {}) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html') {
      // 每次启动换一次构建号，前端资源不会被浏览器旧缓存粘住
      let html = buf.toString('utf8').replace(/__BUILD__/g, BUILD);
      for (const [k, v] of Object.entries(inject)) html = html.split(k).join(v);
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
}

/* --------------------------------- 鉴权 ---------------------------------- */

/** 按路径判断客户端期望的错误体格式 */
function protoOf(p) {
  if (p.startsWith('/v1/messages')) return 'anthropic';
  if (p === '/' || p === '/api' || p === '/ollama/api' || p.startsWith('/api/')) return 'ollama';
  return 'openai';
}

function reqId() {
  return 'req_' + crypto.randomBytes(8).toString('hex');
}

/* ------------------------- AI 聊天页的服务端代理 -------------------------- */

/**
 * 聊天页不再把密钥注入 HTML，改由服务端回环转发。
 * 这样浏览器里没有 key，抓包/查看源码都拿不到；鉴权、限流、记账全部复用协议层。
 */
function loopbackBase() {
  const h = config.server.host;
  const host = !h || h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h;
  return `http://${host}:${config.server.port}`;
}

async function chatProxy(req, res, url, p) {
  const cfg = config.chat || {};
  if (cfg.enabled === false) {
    return sendJson(res, { error: { message: 'chat page is disabled', type: 'invalid_request_error' } }, 403);
  }

  // 每个 IP 的简单限流，避免聊天页被当成免费网关刷
  const rpm = Number(cfg.rpm) || 0;
  if (rpm > 0) {
    const ip = clientIp(req);
    if (auth.hitRate('chat:' + ip) > rpm) {
      return sendJson(
        res,
        { error: { message: `rate limit reached: ${rpm}/min`, type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
        429,
        { 'retry-after': '60' }
      );
    }
  }

  const key = defaultApiKey();
  if (!key) return sendJson(res, { error: { message: 'no default api key' } }, 500);

  if (p === '/chat/api/models' && req.method === 'GET') {
    const r = await fetch(loopbackBase() + '/v1/models', { headers: { authorization: 'Bearer ' + key } });
    const j = await r.json().catch(() => ({ data: [] }));
    return sendJson(res, j, r.status);
  }

  if (p === '/chat/api/chat' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return sendJson(
        res,
        { error: { message: e.message, type: 'invalid_request_error' } },
        e.status || 400,
        e.status === 413 ? { connection: 'close' } : {}
      );
    }
    const up = await fetch(loopbackBase() + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    });

    res.writeHead(up.status, {
      'content-type': up.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    if (!up.body) return res.end();

    const reader = up.body.getReader();
    let gone = false;
    res.on('close', () => {
      gone = true;
      // 页面关掉时把上游也断掉，值守台不会留下僵尸请求
      reader.cancel().catch(() => {});
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || gone) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => res.once('drain', r));
        }
      }
    } catch {}
    return res.end();
  }

  return sendJson(res, { error: { message: 'unknown chat api endpoint' } }, 404);
}

/* --------------------------------- 路由 ---------------------------------- */

async function route(req, res, url, opts = {}) {
  const publicApi = !!opts.publicApi;
  const p0 = url.pathname.replace(/\/+$/, '') || '/';

  // 面板路径必须带尾斜杠，否则相对资源（app.css / app.js）会被解析到站点根目录
  if (!publicApi && config.panel.enabled && url.pathname === config.panel.path) {
    res.writeHead(302, { location: config.panel.path + '/' + url.search });
    return res.end();
  }

  const p = p0;
  const m = req.method;
  const isPanel = p === config.panel.path || p.startsWith(config.panel.path + '/');

  // 公开端口只出模型 API：面板、聊天页、IM 回调都不在这条链路上。
  // 注意 /chat/completions 是 DeepSeek 兼容路径，别被聊天页前缀 /chat/ 误伤
  if (publicApi) {
    const isChatPage = p === '/chat' || (p.startsWith('/chat/') && p !== '/chat/completions');
    if (isPanel || isChatPage || p === '/im' || p.startsWith('/im/')) {
      return sendJson(
        res,
        { error: { message: 'This port serves the model API only.', type: 'invalid_request_error' } },
        404
      );
    }
  }

  if (m === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  /* ---------- AI 聊天页：公开页面，调用走 /chat/api 服务端代理 ---------- */
  if (p === '/chat/api' || p.startsWith('/chat/api/')) {
    try {
      return await chatProxy(req, res, url, p);
    } catch (e) {
      console.error('[chat]', e);
      if (!res.headersSent) return sendJson(res, { error: { message: e.message } }, 500);
      return res.end();
    }
  }

  if (m === 'GET' && (p === '/chat' || p.startsWith('/chat/'))) {
    const rel = p === '/chat' ? 'index.html' : p.slice('/chat/'.length);
    const base = path.join(config.paths.public, 'chat');
    const file = path.join(base, rel);
    if (!file.startsWith(base)) return sendJson(res, { error: 'forbidden' }, 403);
    return serveStatic(res, file);
  }

  /* ---------- 面板 ---------- */
  if (config.panel.enabled && isPanel) {
    // 对公网暴露 API 时，别把值守台一起暴露出去。注意这里用的是"真实客户端 IP"：
    // 走 frp/nginx 时它是 X-Forwarded-For 里的地址，不是代理的本机地址
    if (config.panel.localOnly && !isLoopback(clientIp(req))) {
      return sendJson(res, { error: 'panel is local-only' }, 404);
    }
    if (!p.startsWith(config.panel.path + '/api')) {
      const rel = p.slice(config.panel.path.length).replace(/^\//, '');
      const file = rel ? path.join(config.paths.public, 'panel', rel) : path.join(config.paths.public, 'panel', 'index.html');
      if (!file.startsWith(path.join(config.paths.public, 'panel'))) {
        return sendJson(res, { error: 'forbidden' }, 403);
      }
      return serveStatic(res, file);
    }
    try {
      return await panel.handle(req, res, url);
    } catch (e) {
      console.error('[panel]', e);
      return sendJson(res, { error: e.message }, 500);
    }
  }

  /* ---------- 协议：先鉴权，再分发 ---------- */
  const proto = protoOf(p);
  const rid = reqId();
  res.setHeader('x-request-id', rid);
  res.setHeader('request-id', rid);

  let body = {};
  if (m === 'POST' || m === 'PUT' || m === 'PATCH') {
    try {
      body = await readJson(req);
    } catch (e) {
      const err = auth.errorFor(proto, e.status || 400, e.message || 'invalid request body', 'invalid_json');
      // 413 时请求体没读完，连接不能再复用
      return sendJson(res, err.body, err.status, e.status === 413 ? { connection: 'close' } : {});
    }
  }

  const av = auth.verify(req, url, {
    protocol: proto,
    model: body.model || body.name || '',
    // 公开端口固定 strict：必须带有效密钥，和 DeepSeek / OpenAI 的用法一致
    mode: publicApi ? 'strict' : '',
  });
  if (!av.ok) return sendJson(res, av.body, av.status, av.headers || {});
  req.ohKey = av.key;
  for (const [k, v] of Object.entries(av.headers || {})) res.setHeader(k, v);

  try {
    if (p === '/im/onebot') return im.handleWebhook(req, res, url);

    /* ---------------- Ollama 原生 ---------------- */
    if (p === '/' || p === '/api' || p === '/ollama/api') return ollama.handleRoot(req, res);
    if (p === '/api/version') return ollama.handleVersion(req, res);
    if (p === '/api/tags') return ollama.handleTags(req, res);
    if (p === '/api/ps') return ollama.handlePs(req, res);
    if (p === '/api/show') return ollama.handleShow(req, res, body);
    if (p === '/api/chat') return ollama.handleChat(req, res, body);
    if (p === '/api/generate') return ollama.handleGenerate(req, res, body);
    if (p === '/api/embed') return ollama.handleEmbed(req, res, body);
    if (p === '/api/embeddings') return ollama.handleLegacyEmbeddings(req, res, body);
    if (p === '/api/pull') return ollama.handlePull(req, res, body);
    if (p === '/api/create') return ollama.handleCreate(req, res, body);
    if (p === '/api/delete') return ollama.handleDelete(req, res, body);
    if (p === '/api/copy') return ollama.handleCopy(req, res, body);
    if (p === '/api/push') return ollama.handlePush(req, res, body);
    if (p.startsWith('/api/blobs/')) {
      return sendJson(res, { error: `blob not found: ${p.slice(11)}` }, 404);
    }

    /* ---------------- Anthropic ---------------- */
    const isAnthropic = !!req.headers['anthropic-version'] || /anthropic/i.test(req.headers['user-agent'] || '');
    if (p === '/v1/messages') return anthropic.handleMessages(req, res, body);
    if (p === '/v1/messages/count_tokens') return anthropic.handleCountTokens(req, res, body);
    if (p === '/v1/messages/batches') {
      return sendJson(res, { type: 'error', error: { type: 'not_found_error', message: 'batches are not supported' } }, 404);
    }
    if (p === '/v1/models' && isAnthropic) return anthropic.handleModels(req, res, url);
    if (p.startsWith('/v1/models/') && isAnthropic) {
      return anthropic.handleModelOne(req, res, decodeURIComponent(p.slice(11)));
    }

    /* ---------------- OpenAI / DeepSeek ---------------- */
    if (p === '/v1/chat/completions' || p === '/chat/completions' || p === '/beta/chat/completions') {
      const pr = p.startsWith('/v1') ? 'openai' : 'deepseek';
      return openai.handleChat(req, res, { protocol: pr, endpoint: p, key: av.key }, body);
    }
    if (p === '/v1/completions' || p === '/completions' || p === '/beta/completions') {
      const pr = p.startsWith('/v1') ? 'openai' : 'deepseek';
      return openai.handleCompletions(req, res, { protocol: pr, endpoint: p, key: av.key, fim: p === '/beta/completions' }, body);
    }
    if (p === '/v1/responses' || p === '/responses') {
      return openai.handleResponses(req, res, { protocol: 'openai', endpoint: p, key: av.key }, body);
    }
    if (p === '/v1/moderations' || p === '/moderations') return openai.handleModerations(req, res, body);
    if (p === '/v1/models' || p === '/models') return openai.handleModels(req, res);
    if (p.startsWith('/v1/models/')) return openai.handleModelOne(req, res, decodeURIComponent(p.slice(11)));
    if (p === '/v1/embeddings' || p === '/embeddings') return openai.handleEmbeddings(req, res, body);
    if (p === '/user/balance') return openai.handleBalance(req, res, av.key);

    /* ---------------- 运维 ---------------- */
    if (p === '/health' || p === '/v1/health') {
      return sendJson(res, {
        status: 'ok',
        service: 'openhuman',
        models: require('./src/db').q.listModels().length,
        inflight: require('./src/queue').inflightCount(),
      });
    }

    // 明确告知"这些确实没实现"，而不是笼统 404，客户端不至于以为是路径写错
    const unsupported = [
      /^\/v1\/audio\//,
      /^\/v1\/images\//,
      /^\/v1\/files/,
      /^\/v1\/batches/,
      /^\/v1\/fine_tuning/,
      /^\/v1\/assistants/,
      /^\/v1\/threads/,
      /^\/v1\/vector_stores/,
      /^\/v1\/realtime/,
      /^\/v1\/uploads/,
    ];
    if (unsupported.some((re) => re.test(p))) {
      return sendJson(
        res,
        {
          error: {
            message: `${p} is not implemented by this runtime. Supported: chat/completions, completions, responses, embeddings, models, moderations, messages.`,
            type: 'invalid_request_error',
            param: null,
            code: 'unsupported_endpoint',
          },
        },
        404
      );
    }

    return sendJson(
      res,
      { error: { message: `unknown endpoint ${p}`, type: 'invalid_request_error', code: 'not_found' } },
      404
    );
  } catch (e) {
    console.error('[route]', p, e);
    if (!res.headersSent) {
      const err = auth.errorFor(proto, e.status || 500, e.message || 'internal error', 'server_error');
      sendJson(res, err.body, err.status);
    } else {
      res.end();
    }
  }
}

/* -------------------------------- 启动 ---------------------------------- */

function makeHandler(publicApi) {
  return (req, res) => {
    cors(res);
    const started = Date.now();
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    res.on('finish', () => {
      if (url.pathname.startsWith('/panel')) return;
      const ms = Date.now() - started;
      const tag = publicApi ? '\x1b[35m[api]\x1b[0m ' : '';
      console.log(
        `${tag}\x1b[90m${shortTime()}\x1b[0m ${req.method.padEnd(4)} ${url.pathname} \x1b[90m${res.statusCode} ${ms}ms\x1b[0m`
      );
    });
    route(req, res, url, { publicApi }).catch((e) => {
      console.error('[fatal]', e);
      if (!res.headersSent) sendJson(res, { error: { message: e.message } }, 500);
    });
  };
}

const server = http.createServer(makeHandler(false));

server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

function lanIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

server.listen(config.server.port, config.server.host, () => {
  const port = config.server.port;
  const line = '─'.repeat(64);

  let defaultKey = null;
  try {
    defaultKey = auth.ensureDefaultKey();
    bootApiKey = defaultKey ? defaultKey.key : '';
  } catch (e) {
    console.error('[auth] 初始化密钥失败：', e.message);
  }

  console.log('\x1b[36m' + line + '\x1b[0m');
  console.log('  \x1b[1mOpenHuman\x1b[0m  ·  human-in-the-loop model provider  ·  v1.1.0');
  console.log('\x1b[36m' + line + '\x1b[0m');
  console.log('  服务已启动  ' + beijingStamp());
  console.log('');
  console.log('  Ollama 客户端     \x1b[32mhttp://127.0.0.1:' + port + '\x1b[0m');
  console.log('  OpenAI / DeepSeek \x1b[32mhttp://127.0.0.1:' + port + '/v1\x1b[0m');
  console.log('  Anthropic         \x1b[32mhttp://127.0.0.1:' + port + '\x1b[0m');
  for (const ip of lanIps()) {
    console.log('  局域网            \x1b[32mhttp://' + ip + ':' + port + '\x1b[0m');
  }
  console.log('');
  console.log('  AI 聊天页         \x1b[32mhttp://127.0.0.1:' + port + '/chat\x1b[0m （走服务端代理）');
  console.log('  值守面板          \x1b[33mhttp://127.0.0.1:' + port + '/panel\x1b[0m （需要令牌）');
  console.log('  面板令牌          \x1b[90m' + config.panel.token + '\x1b[0m');
  if (defaultKey) {
    console.log('  API Key           \x1b[33m' + defaultKey.key + '\x1b[0m');
    console.log('  \x1b[90m客户端填 Authorization: Bearer <key> 或 x-api-key: <key>\x1b[0m');
  }
  console.log('\x1b[36m' + line + '\x1b[0m');
  im.start();
});

/* ---------- 第二个监听：只有模型 API，强制密钥 ---------- */
const publicPort = Number(config.server.publicPort) || 0;
let publicServer = null;

if (publicPort && publicPort !== Number(config.server.port)) {
  publicServer = http.createServer(makeHandler(true));
  publicServer.keepAliveTimeout = 65000;
  publicServer.headersTimeout = 70000;
  publicServer.on('error', (e) => {
    console.error(`\x1b[31m[api] 端口 ${publicPort} 监听失败：${e.message}\x1b[0m`);
  });
  publicServer.listen(publicPort, config.server.host, () => {
    const line = '─'.repeat(64);
    console.log('\x1b[36m' + line + '\x1b[0m');
    console.log(`  公开 API 端口 \x1b[32mhttp://127.0.0.1:${publicPort}/v1\x1b[0m  \x1b[90m（仅 API · 强制密钥 · 面板/聊天页不在此端口）\x1b[0m`);
    for (const ip of lanIps()) {
      console.log(`                \x1b[32mhttp://${ip}:${publicPort}/v1\x1b[0m`);
    }
    console.log('  \x1b[90m密钥在值守台的「密钥」页新建；不带密钥一律 401\x1b[0m');
    console.log('\x1b[36m' + line + '\x1b[0m');
  });
}

process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e && e.message ? e.message : e);
});

function shutdown() {
  console.log('\n[openhuman] 正在关闭…');
  if (publicServer) publicServer.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
