'use strict';
/**
 * API Key 鉴权。
 *
 * 三种客户端习惯都要认：
 *   Authorization: Bearer sk-xxx   （OpenAI / DeepSeek SDK）
 *   x-api-key: sk-xxx             （Anthropic SDK）
 *   api-key / x-goog-api-key      （Azure / Gemini 风格客户端）
 * 另外兼容 ?api_key= 查询参数（某些前端直连的写法）。
 *
 * 校验顺序：取 key → 查库 → 是否启用 / 过期 → 模型白名单 → RPM → 配额。
 * 错误体按协议分别构造，客户端解析出来的报错和真服务商一致。
 */
const crypto = require('crypto');
const config = require('./env');
const { q } = require('./db');
const { now, clientIp } = require('./util');

/* ------------------------------ key 的读写 ------------------------------ */

function newId() {
  return 'key_' + crypto.randomBytes(6).toString('hex');
}

function newSecret() {
  // 不再带 -oh- 标识，和常见服务商的 sk-xxx 形态一致
  return 'sk-' + crypto.randomBytes(24).toString('hex');
}

/** 手动输入的 key：去掉首尾空白，做基本校验，不合法返回 null */
function normalizeCustomKey(raw) {
  const k = String(raw || '').trim();
  if (!k) return null;
  if (k.length < 8 || k.length > 128) return null;
  if (/\s/.test(k)) return null;
  // 只允许可见 ASCII，避免复制粘贴时混进全角字符/控制字符
  if (!/^[\x21-\x7e]+$/.test(k)) return null;
  return k;
}

function mask(k) {
  if (!k) return '';
  if (k.length <= 14) return k.slice(0, 4) + '****';
  return k.slice(0, 10) + '…' + k.slice(-4);
}

function createKey({ name, key, models = [], rpm = 0, quota_tokens = 0, expires_at = 0, note = '' } = {}) {
  let secret;
  if (key != null && String(key).trim() !== '') {
    secret = normalizeCustomKey(key);
    if (!secret) {
      throw Object.assign(new Error('自定义密钥不合法：8–128 位，不能含空格，只能用可见 ASCII 字符'), { status: 400 });
    }
    if (q.getKeyByValue(secret)) {
      throw Object.assign(new Error('这个密钥已经存在，换一个'), { status: 409 });
    }
  } else {
    secret = newSecret();
  }
  const k = {
    id: newId(),
    name: name || '未命名密钥',
    key: secret,
    prefix: mask(secret),
    models,
    rpm,
    quota_tokens,
    expires_at,
    note,
  };
  q.insertKey(k);
  return q.getKeyById(k.id);
}

/** 至少保证有一把可用密钥；返回明文（首次启动时会打印到控制台） */
function ensureDefaultKey() {
  const existing = q.listKeys();
  if (existing.length) return existing[0];

  const envKey = process.env.OPENHUMAN_API_KEY || config.server.apiKey || '';
  const secret = envKey || newSecret();
  const k = {
    id: newId(),
    name: '默认密钥',
    key: secret,
    prefix: mask(secret),
    models: [],
    rpm: 0,
    quota_tokens: 0,
    expires_at: 0,
    note: envKey ? '来自 config.server.apiKey' : '首次启动自动生成',
  };
  q.insertKey(k);

  // 写回 config，面板与启动横幅都能看到
  if (config.server.apiKey !== secret) {
    config.server.apiKey = secret;
    try {
      require('./env').save();
    } catch {}
  }
  return q.getKeyById(k.id);
}

/* ------------------------------- 请求解析 ------------------------------- */

function extractKey(req, url) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  if (auth && !/\s/.test(auth)) return auth; // 有些客户端直接塞裸 key
  const h =
    req.headers['x-api-key'] ||
    req.headers['api-key'] ||
    req.headers['x-goog-api-key'] ||
    req.headers['x-auth-token'];
  if (h) return String(h).trim();
  if (url) {
    const qp = url.searchParams.get('api_key') || url.searchParams.get('key');
    if (qp) return qp;
  }
  return '';
}

/* ------------------------------- 限流窗口 ------------------------------- */

const windows = new Map(); // keyId -> number[]（最近 60s 的时间戳）

function hitRate(id) {
  const t = now();
  const arr = (windows.get(id) || []).filter((x) => t - x < 60000);
  arr.push(t);
  windows.set(id, arr);
  return arr.length;
}

// 匿名客户端每来一个 IP 就多一个键，这里定期清掉过期窗口，避免长期运行内存只增不减
setInterval(() => {
  const t = now();
  for (const [id, arr] of windows) {
    const kept = arr.filter((x) => t - x < 60000);
    if (kept.length) windows.set(id, kept);
    else windows.delete(id);
  }
}, 600000).unref?.();

function rateInfo(key) {
  const t = now();
  const arr = (windows.get(key.id) || []).filter((x) => t - x < 60000);
  const limit = key.rpm || 0;
  const used = arr.length;
  const reset = arr.length ? Math.ceil((60000 - (t - arr[0])) / 1000) : 0;
  return { limit, used, remaining: limit ? Math.max(0, limit - used) : -1, reset };
}

/* ------------------------------ 错误构造器 ------------------------------ */

function errorFor(proto, status, message, code) {
  if (proto === 'anthropic') {
    const type =
      status === 401
        ? 'authentication_error'
        : status === 403
        ? 'permission_error'
        : status === 404
        ? 'not_found_error'
        : status === 429
        ? 'rate_limit_error'
        : status === 402
        ? 'billing_error'
        : 'invalid_request_error';
    return { status, body: { type: 'error', error: { type, message } } };
  }
  if (proto === 'ollama') {
    return { status, body: { error: message } };
  }
  const type =
    status === 401
      ? 'authentication_error'
      : status === 403
      ? 'permission_error'
      : status === 404
      ? 'invalid_request_error'
      : status === 429
      ? 'rate_limit_error'
      : status === 402
      ? 'insufficient_quota'
      : 'invalid_request_error';
  return { status, body: { error: { message, type, param: null, code: code || null } } };
}

/* ------------------------------ 匿名放行 -------------------------------- */

function anonPass(req, protocol) {
  const anonRpm = Number(config.server.anonRpm) || 0;
  if (anonRpm > 0) {
    const ip = clientIp(req);
    const n = hitRate('anon:' + ip);
    if (n > anonRpm) {
      return {
        ...errorFor(protocol, 429, `Rate limit reached: ${anonRpm} requests per minute for anonymous clients.`, 'rate_limit_exceeded'),
        headers: { 'retry-after': '60' },
      };
    }
  }
  return { ok: true, key: null, headers: {} };
}

/* -------------------------------- 校验 --------------------------------- */

/**
 * @param {object} req
 * @param {URL} url
 * @param {object} opts { protocol, model }
 * @returns {{ok:true, key:object, headers:object}|{ok:false, status:number, body:object}}
 */
function verify(req, url, { protocol = 'openai', model = '', mode = '' } = {}) {
  const authMode = mode || config.server.authMode || 'optional';
  const raw = extractKey(req, url);

  // 没带 key：Ollama 客户端本来就不发 key，宽松模式下按匿名放行
  if (!raw) {
    if (authMode === 'strict') {
      return errorFor(
        protocol,
        401,
        'You must provide an API key. Send it in the Authorization header: Bearer <key>.',
        'invalid_api_key'
      );
    }
    return anonPass(req, protocol);
  }

  const key = q.getKeyByValue(raw);
  if (!key) {
    // 宽松模式认不出 key 也不拦（很多本地客户端随便填 sk-test），严格模式才拒
    if (authMode === 'strict') {
      return errorFor(protocol, 401, 'Incorrect API key provided.', 'invalid_api_key');
    }
    return anonPass(req, protocol);
  }
  if (!key.enabled) {
    return errorFor(protocol, 403, 'This API key has been disabled.', 'key_disabled');
  }
  if (key.expires_at && now() > key.expires_at) {
    return errorFor(protocol, 401, 'This API key has expired.', 'key_expired');
  }
  if (key.models && key.models.length && model) {
    const base = String(model).split(':')[0];
    const allowed = key.models.some((m) => m === model || m === base || String(m).split(':')[0] === base);
    if (!allowed) {
      return errorFor(
        protocol,
        404,
        `Model Not Exist: ${model}. This API key is limited to: ${key.models.join(', ')}`,
        'model_not_found'
      );
    }
  }
  if (key.quota_tokens && key.used_tokens >= key.quota_tokens) {
    return errorFor(protocol, 402, 'This API key has run out of token quota.', 'insufficient_quota');
  }
  if (key.rpm) {
    const n = hitRate(key.id);
    if (n > key.rpm) {
      const r = rateInfo(key);
      return {
        ...errorFor(protocol, 429, `Rate limit reached: ${key.rpm} requests per minute.`, 'rate_limit_exceeded'),
        headers: {
          'retry-after': String(Math.max(1, r.reset)),
          'x-ratelimit-limit-requests': String(key.rpm),
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': `${r.reset}s`,
        },
      };
    }
  }

  const r = rateInfo(key);
  const headers = {
    'x-ratelimit-limit-requests': key.rpm ? String(key.rpm) : 'unlimited',
    'x-ratelimit-remaining-requests': r.remaining >= 0 ? String(r.remaining) : 'unlimited',
    'x-ratelimit-reset-requests': `${r.reset || 60}s`,
    'x-ratelimit-limit-tokens': key.quota_tokens ? String(key.quota_tokens) : 'unlimited',
    'x-ratelimit-remaining-tokens': key.quota_tokens
      ? String(Math.max(0, key.quota_tokens - key.used_tokens))
      : 'unlimited',
  };
  return { ok: true, key, headers };
}

/** 请求结束时按实际 token 记账 */
function settle(key, tokens) {
  if (!key) return;
  try {
    q.touchKey(key.id, tokens || 0);
  } catch {}
}

/* ------------------------------ 面板用视图 ------------------------------ */

function publicView(k) {
  return {
    id: k.id,
    name: k.name,
    key: k.key,
    prefix: k.prefix || mask(k.key),
    enabled: k.enabled,
    models: k.models || [],
    rpm: k.rpm || 0,
    quota_tokens: k.quota_tokens || 0,
    used_tokens: k.used_tokens || 0,
    used_requests: k.used_requests || 0,
    last_used_at: k.last_used_at || null,
    created_at: k.created_at || null,
    expires_at: k.expires_at || 0,
    note: k.note || '',
  };
}

module.exports = {
  createKey,
  ensureDefaultKey,
  extractKey,
  verify,
  settle,
  mask,
  publicView,
  newSecret,
  errorFor,
  rateInfo,
  hitRate,
};
