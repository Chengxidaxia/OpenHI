'use strict';
const crypto = require('crypto');
const config = require('../env');
const auth = require('../auth');
const { q } = require('../db');
const queue = require('../queue');
const ollama = require('../protocols/ollama');
const { subscribe } = require('../session');
const { sendJson, readJson, Sse, now, uid, safeJson, clientIp } = require('../util');

const online = new Map(); // opId -> { id, name, lastSeen }

/* -------------------------------- 鉴权 ---------------------------------- */

const cookieName = 'oh_panel';

function sign(v) {
  return crypto.createHmac('sha256', String(config.panel.token)).update(v).digest('hex').slice(0, 40);
}

function newSession() {
  const sid = crypto.randomBytes(12).toString('hex');
  return `${sid}.${sign(sid)}`;
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isValidSession(v) {
  if (!v) return false;
  const [sid, sig] = String(v).split('.');
  if (!sid || !sig || sig.length !== 40) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(sign(sid), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * 面板鉴权。三条路都认：
 *   1. cookie 会话（登录后种下的 oh_panel）
 *   2. x-panel-token 头（脚本 / 自测用）
 *   3. ?t=<token> 查询参数（启动器直接打开的 URL）
 * config.panel.token 为空时退化为不校验，避免把自己锁在门外。
 */
function authed(req, url) {
  const token = String(config.panel.token || '');
  if (!token) return true;
  if (isValidSession(parseCookies(req)[cookieName])) return true;
  const given = req.headers['x-panel-token'] || (url && url.searchParams.get('t')) || '';
  if (!given) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(String(given), 'utf8'), Buffer.from(token, 'utf8'));
  } catch {
    return false;
  }
}

// 每个请求都写一次 operators 表太重（真流式下每秒十几次），节流到 5 秒一次
const lastTouch = new Map();

function touchOperator(req, body) {
  const c = parseCookies(req);
  let sid = (c[cookieName] || '').split('.')[0];
  if (!sid) {
    const t = req.headers['x-panel-token'];
    sid = t ? crypto.createHash('sha256').update('op:' + t).digest('hex').slice(0, 24) : 'anon0';
  }
  const id = (body && body.operatorId) || sid.slice(0, 10);
  const name = (body && body.operatorName) || online.get(id)?.name || '值守员';
  const t = now();
  online.set(id, { id, name, lastSeen: t });
  if (!lastTouch.has(id) || t - lastTouch.get(id) > 5000) {
    lastTouch.set(id, t);
    q.setOperator(id, name);
  }
  return id;
}

/* -------------------------------- 路由 ---------------------------------- */

function state() {
  const st = q.stats();
  const stat = {
    total: st.total || 0,
    done: st.done || 0,
    failed: st.failed || 0,
    avgTtft: st.avg_ttft ? Math.round(st.avg_ttft) : 0,
    avgHandle: st.avg_handle ? Math.round(st.avg_handle) : 0,
    avgTotal: st.avg_total ? Math.round(st.avg_total) : 0,
    outTokens: st.out_tokens || 0,
    inflight: queue.inflightCount(),
  };
  const ops = [...online.values()].filter((o) => now() - o.lastSeen < 90000);
  return {
    pending: queue.pending().map((p) => {
      const { prompt, ...rest } = p;
      return rest;
    }),
    recent: q.recent(50).map((r) => ({
      id: r.id,
      model: r.model,
      protocol: r.protocol,
      state: r.state,
      createdAt: r.created_at,
      doneAt: r.done_at,
      finishReason: r.finish_reason,
      promptTokens: r.prompt_tokens,
      outTokens: r.out_tokens,
      ttft: r.first_token_at ? r.first_token_at - r.created_at : null,
      handle: r.done_at && r.claimed_at ? r.done_at - r.claimed_at : null,
      answer: (r.answer || '').slice(0, 400),
      error: r.error || '',
      keyName: r.key_name || '',
    })),
    operators: ops,
    stats: stat,
    models: q.listModels(),
    keys: q.listKeys().map(auth.publicView),
    keyUsage: q.keyUsage(30),
    sim: config.sim,
    im: config.im,
    server: {
      port: config.server.port,
      publicPort: Number(config.server.publicPort) || 0,
      maxInflight: config.server.maxInflight,
      authMode: config.server.authMode || 'optional',
      anonRpm: config.server.anonRpm || 0,
      apiKey: config.server.apiKey || '',
    },
    version: '1.1.0',
  };
}

async function handle(req, res, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/panel';
  const method = req.method;

  // 登录
  if (path === '/panel/api/login' && method === 'POST') {
    const body = await readJson(req);
    if (body.token !== config.panel.token) {
      q.audit(body.name || 'anon', 'login_failed', '', { ip: clientIp(req) });
      return sendJson(res, { ok: false, error: '访问令牌不正确' }, 401);
    }
    // 新会话的 cookie 还没进 req，touchOperator 会算成 anon0。
    // 必须按新 sid 注册身份，否则后续请求拿不到名字（硬锁提示会显示"值守员"）。
    const s = newSession();
    const opId = s.split('.')[0].slice(0, 10);
    const name = String(body.name || '').trim() || '值守员';
    online.set(opId, { id: opId, name, lastSeen: now() });
    q.setOperator(opId, name);
    q.audit(name, 'login', '', { ip: clientIp(req) });
    return sendJson(
      res,
      { ok: true, operator: { id: opId, name } },
      200,
      { 'set-cookie': `${cookieName}=${s}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` }
    );
  }

  if (!authed(req, url)) {
    if (process.env.OH_DEBUG) {
      console.log('[panel] 401', path, {
        cookie: !!req.headers.cookie,
        token: !!req.headers['x-panel-token'],
        q: url.search,
      });
    }
    return sendJson(res, { ok: false, error: 'unauthorized' }, 401);
  }

  // SSE
  if (path === '/panel/api/stream' && method === 'GET') {
    const opId = touchOperator(req, null);
    const sse = new Sse(res, { ping: 12000 });
    sse.write(JSON.stringify({ kind: 'hello', operator: opId, at: now() }));
    const unsub = subscribe((ev) => {
      if (sse.closed) return;
      const payload = { ...ev, at: now() };
      if (ev.kind === 'typing') payload.by = ev.operator || null;
      sse.write(JSON.stringify(payload));
    });
    const hb = setInterval(() => {
      if (sse.closed) return;
      const rec = online.get(opId);
      if (rec) rec.lastSeen = now();
      q.heartbeat(opId);
    }, 20000);
    res.on('close', () => {
      clearInterval(hb);
      unsub();
      online.delete(opId);
      q.offline(opId);
    });
    return;
  }

  if (path === '/panel/api/state' && method === 'GET') {
    touchOperator(req, null);
    return sendJson(res, state());
  }

  if (path === '/panel/api/audit' && method === 'GET') {
    return sendJson(res, { items: q.listAudit(150) });
  }

  /* ------------------------------ API 密钥 ------------------------------ */
  if (path === '/panel/api/keys' && method === 'GET') {
    return sendJson(res, { keys: q.listKeys().map(auth.publicView) });
  }
  if (path === '/panel/api/keys' && method === 'POST') {
    const body = await readJson(req);
    let k;
    try {
      k = auth.createKey(body);
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, e.status || 400);
    }
    q.audit(touchOperator(req, null), 'key_create', '', { name: k.name, models: k.models, custom: !!body.key });
    return sendJson(res, { ok: true, key: auth.publicView(k), keys: q.listKeys().map(auth.publicView) });
  }
  const km = path.match(/^\/panel\/api\/keys\/([^/]+)$/);
  if (km) {
    const id = decodeURIComponent(km[1]);
    if (method === 'POST' || method === 'PATCH') {
      const body = await readJson(req);
      q.updateKey(id, body);
      q.audit(touchOperator(req, null), 'key_update', '', { id, patch: Object.keys(body) });
      return sendJson(res, { ok: true, keys: q.listKeys().map(auth.publicView) });
    }
    if (method === 'DELETE') {
      q.deleteKey(id);
      q.audit(touchOperator(req, null), 'key_delete', '', { id });
      return sendJson(res, { ok: true, keys: q.listKeys().map(auth.publicView) });
    }
  }

  // /panel/api/requests/:id
  const m = path.match(/^\/panel\/api\/requests\/([^/]+)(?:\/([a-z]+))?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const action = m[2] || '';
    const opId = touchOperator(req, null);
    const opName = online.get(opId)?.name || '值守员';

    if (!action && method === 'GET') {
      // live=1：面板轮询/打字刷新时用，不重复下发 prompt（里面可能有几 MB 附件）
      const live = url.searchParams.get('live') === '1';
      const s = queue.get(id);
      if (s) {
        const snap = queue.snapshot(s);
        if (live) {
          delete snap.prompt;
          delete snap.preview;
        }
        return sendJson(res, snap);
      }
      const row = q.getRequest(id);
      if (!row) return sendJson(res, { error: 'not found' }, 404);
      const payload = {
        id: row.id,
        model: row.model,
        protocol: row.protocol,
        endpoint: row.endpoint,
        state: row.state,
        stream: !!row.stream,
        createdAt: row.created_at,
        claimedBy: row.claimed_by,
        promptTokens: row.prompt_tokens,
        prompt: row.prompt,
        outText: row.answer || '',
        outReasoning: '',
        toolCalls: [],
        ttft: row.first_token_at ? row.first_token_at - row.created_at : null,
        client: row.client,
        userAgent: row.user_agent,
        readOnly: true,
      };
      if (live) delete payload.prompt;
      return sendJson(res, payload);
    }

    const body = method === 'POST' ? await readJson(req) : {};
    // 稳定身份用于硬锁：opId 来自 cookie 会话，不会因为改名字而变
    const op = { id: opId, name: opName };
    const reply = (r) => sendJson(res, r, r.ok ? 200 : r.reason === 'unknown request' ? 404 : 409);

    if (action === 'claim') return reply(queue.claim(id, op));
    if (action === 'text') {
      const ch = body.channel === 'reasoning' ? 'reasoning' : 'content';
      return reply(queue.feed(id, ch, String(body.delta ?? ''), op));
    }
    if (action === 'tool') {
      return reply(queue.addTool(id, { name: body.name, arguments: body.arguments, id: body.id }, op));
    }
    if (action === 'finish') return reply(queue.finish(id, body.reason || 'stop', op));
    if (action === 'abort') return reply(queue.abort(id, body.message || 'aborted by operator', op));
    if (action === 'takeover') return reply(queue.takeover(id, op));
    if (action === 'release') return reply(queue.release(id, op));
  }

  // 模型管理
  if (path === '/panel/api/models' && method === 'GET') {
    // size 是算出来的有效值（自定义优先），面板据此回显
    return sendJson(res, { models: q.allModels().map((m) => ({ ...m, size: ollama.sizeOf(m) })) });
  }
  if (path === '/panel/api/models' && method === 'POST') {
    const body = await readJson(req);
    if (!body.name) return sendJson(res, { error: 'name required' }, 400);
    // 面板按 GB 输入，库里存字节；0 表示自动推算
    if (body.size_gb != null) {
      const gb = Number(body.size_gb);
      body.size_bytes = gb > 0 ? Math.round(gb * 1e9) : 0;
      delete body.size_gb;
    }
    // 面板表单不含 params/quant/family，直接 upsert 会把它们冲成默认值，
    // 导致改个大小就把模型元数据改没了。先合并已有行再写。
    const prev = q.getModel(body.name);
    q.upsertModel(prev ? { ...prev, ...body } : body);
    q.audit(touchOperator(req, null), 'model_upsert', '', { name: body.name });
    return sendJson(res, { ok: true, models: q.allModels().map((m) => ({ ...m, size: ollama.sizeOf(m) })) });
  }
  const dm = path.match(/^\/panel\/api\/models\/(.+)$/);
  if (dm && method === 'DELETE') {
    q.deleteModel(decodeURIComponent(dm[1]));
    return sendJson(res, { ok: true, models: q.allModels() });
  }

  // 通道 / 服务端配置
  if (path === '/panel/api/config' && method === 'POST') {
    const body = await readJson(req);
    const merge = (target, patch) => {
      for (const [k, v] of Object.entries(patch || {})) {
        if (Array.isArray(v)) target[k] = v;
        else if (v && typeof v === 'object' && target[k] && typeof target[k] === 'object') merge(target[k], v);
        else if (['string', 'number', 'boolean'].includes(typeof v)) target[k] = v;
      }
    };
    if (body.im) merge(config.im, body.im);
    if (body.server) merge(config.server, body.server);
    require('../env').save();
    q.audit(touchOperator(req, null), 'config_update', '', Object.keys(body));
    return sendJson(res, { ok: true, im: config.im });
  }

  // 拟真参数热更新
  if (path === '/panel/api/sim' && method === 'POST') {
    const body = await readJson(req);
    const apply = (target, patch) => {
      for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') {
          apply(target[k], v);
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          target[k] = v;
        }
      }
    };
    apply(config.sim, body);
    if (body.queue) Object.assign(config.queue, body.queue);
    require('../env').save();
    q.audit(touchOperator(req, null), 'sim_update', '', body);
    return sendJson(res, { ok: true, sim: config.sim });
  }

  if (path === '/panel/api/logout' && method === 'POST') {
    return sendJson(res, { ok: true }, 200, { 'set-cookie': `${cookieName}=; Path=/; Max-Age=0` });
  }

  return sendJson(res, { error: 'not found' }, 404);
}

module.exports = { handle, authed, online };
