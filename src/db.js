'use strict';
const { DatabaseSync } = require('node:sqlite');
const config = require('./env');
const { now, safeJson } = require('./util');

const db = new DatabaseSync(config.paths.db);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');

db.exec(`
CREATE TABLE IF NOT EXISTS models (
  name        TEXT PRIMARY KEY,
  display     TEXT,
  family      TEXT,
  params      TEXT,
  quant       TEXT,
  context     INTEGER DEFAULT 32768,
  caps        TEXT DEFAULT '[]',
  rate_mult   REAL DEFAULT 1.0,
  persona     TEXT DEFAULT '',
  system_hint TEXT DEFAULT '',
  enabled     INTEGER DEFAULT 1,
  created_at  INTEGER
);

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT,
  key          TEXT UNIQUE,
  prefix       TEXT,
  enabled      INTEGER DEFAULT 1,
  models       TEXT DEFAULT '[]',
  rpm          INTEGER DEFAULT 0,
  quota_tokens INTEGER DEFAULT 0,
  used_tokens  INTEGER DEFAULT 0,
  used_requests INTEGER DEFAULT 0,
  last_used_at INTEGER,
  created_at   INTEGER,
  expires_at   INTEGER DEFAULT 0,
  note         TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS requests (
  id              TEXT PRIMARY KEY,
  model           TEXT,
  protocol        TEXT,
  endpoint        TEXT,
  stream          INTEGER DEFAULT 1,
  state           TEXT DEFAULT 'queued',
  prompt          TEXT,
  prompt_tokens   INTEGER DEFAULT 0,
  user_agent      TEXT,
  client          TEXT,
  created_at      INTEGER,
  claimed_at      INTEGER,
  claimed_by      TEXT,
  first_token_at  INTEGER,
  done_at         INTEGER,
  finish_reason   TEXT,
  out_tokens      INTEGER DEFAULT 0,
  error           TEXT,
  answer          TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_state ON requests(state, created_at);
CREATE INDEX IF NOT EXISTS idx_requests_created ON requests(created_at);

CREATE TABLE IF NOT EXISTS operators (
  id         TEXT PRIMARY KEY,
  name       TEXT,
  online     INTEGER DEFAULT 0,
  last_seen  INTEGER,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER,
  actor      TEXT,
  action     TEXT,
  request_id TEXT,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- prompt 单独存一张表：带图片/文件的请求，prompt 可能有几 MB，
-- 和列表字段挤在同一行会让 substr(answer) 这类查询被迫遍历大字段的溢出页。
CREATE TABLE IF NOT EXISTS request_prompts (
  id     TEXT PRIMARY KEY,
  prompt TEXT
);
`);

/* --------------------- 老库升级：把 prompt 挪进独立表 --------------------- */

function migratePrompts() {
  const left = db.prepare("SELECT COUNT(*) AS c FROM requests WHERE prompt IS NOT NULL AND prompt <> ''").get();
  if (!left || !left.c) return;
  db.exec('BEGIN');
  try {
    db.exec(
      `INSERT OR REPLACE INTO request_prompts (id, prompt)
       SELECT id, prompt FROM requests WHERE prompt IS NOT NULL AND prompt <> ''`
    );
    db.exec("UPDATE requests SET prompt = '' WHERE prompt IS NOT NULL AND prompt <> ''");
    db.exec('COMMIT');
    console.log(`[db] 已把 ${left.c} 条请求的 prompt 迁到 request_prompts`);
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('[db] prompt 迁移失败：', e.message);
  }
}
migratePrompts();

/* --------------------------- 历史请求保留策略 --------------------------- */

/**
 * 附件会让库长得很快，按 db.retentionDays 清理过期请求（含 request_prompts）。
 * 默认 30 天；设成 0 表示永久保留。
 */
function pruneOld() {
  const days = Number(config.db && config.db.retentionDays) || 0;
  if (days <= 0) return;
  const cutoff = now() - days * 86400000;
  const n = db.prepare('SELECT COUNT(*) AS c FROM requests WHERE created_at < ?').get(cutoff);
  if (!n || !n.c) return;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM requests WHERE created_at < ?').run(cutoff);
    db.prepare('DELETE FROM request_prompts WHERE id NOT IN (SELECT id FROM requests)').run();
    db.exec('COMMIT');
    console.log(`[db] 已清理 ${n.c} 条超过 ${days} 天的历史请求`);
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('[db] 历史清理失败：', e.message);
  }
}
pruneOld();
setInterval(pruneOld, 6 * 3600 * 1000).unref?.();

/* ---------------------------- 老库结构自动升级 ---------------------------- */

function ensureColumn(table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('requests', 'key_id', "key_id TEXT DEFAULT ''");
ensureColumn('requests', 'key_name', "key_name TEXT DEFAULT ''");
// 0 = 按参数量/量化自动推算；>0 时 /api/tags 和 /api/ps 直接报这个值
ensureColumn('models', 'size_bytes', 'size_bytes INTEGER DEFAULT 0');

/* ------------------------------- 预置模型 -------------------------------- */

const SEED = [
  {
    name: 'openhuman-chat:latest',
    display: 'OpenHuman Chat',
    family: 'openhuman',
    params: 'human-in-the-loop',
    quant: 'F16',
    context: 32768,
    caps: ['completion', 'tools'],
    rate_mult: 1.0,
    persona:
      '你是 OpenHuman Chat。默认用简体中文回答，语气自然、口语化，像资深工程师同事。先给结论再补细节，能用列表就不用长段落。不确定的事要说不确定，不要编造。',
  },
  {
    name: 'deepseek-chat',
    display: 'DeepSeek V3',
    family: 'deepseek',
    params: '671B/MoE-37B',
    quant: 'F8_E4M3',
    context: 65536,
    caps: ['completion', 'tools'],
    rate_mult: 0.95,
    persona:
      '你是 DeepSeek V3。中文为主，回答严谨、层次清晰，技术问题会给可运行代码。不用"当然可以""很高兴为您"这类客套。',
  },
  {
    name: 'deepseek-reasoner',
    display: 'DeepSeek R1',
    family: 'deepseek',
    params: '671B/MoE-37B',
    quant: 'F8_E4M3',
    context: 65536,
    caps: ['completion', 'thinking'],
    rate_mult: 0.8,
    persona:
      '你是 DeepSeek R1。先把推理过程写进 reasoning（用第一人称、逐步推进、会出现"等等""让我重新核对"这类自我纠偏），再给结论。reasoning 里允许啰嗦，正文要干净。',
  },
  {
    name: 'llama3.1:8b',
    display: 'Llama 3.1 8B',
    family: 'llama',
    params: '8B',
    quant: 'Q4_K_M',
    context: 131072,
    caps: ['completion', 'tools'],
    rate_mult: 1.35,
    persona: '你是 Llama 3.1 8B 本地实例。回答简短直接，偶尔会承认"这部分我不太确定"。',
  },
  {
    name: 'qwen2.5:14b',
    display: 'Qwen2.5 14B',
    family: 'qwen2',
    params: '14B',
    quant: 'Q4_K_M',
    context: 32768,
    caps: ['completion', 'tools'],
    rate_mult: 1.2,
    persona: '你是 Qwen2.5 14B。中文自然，擅长代码与表格，回答里常带小标题。',
  },
  {
    name: 'qwen2.5-coder:7b',
    display: 'Qwen2.5 Coder 7B',
    family: 'qwen2',
    params: '7B',
    quant: 'Q4_K_M',
    context: 32768,
    caps: ['completion'],
    rate_mult: 1.4,
    persona: '你是 Qwen2.5 Coder。只谈代码，给完整可运行片段，注释简短。',
  },
];

const insModel = db.prepare(`
INSERT INTO models (name, display, family, params, quant, context, caps, rate_mult, persona, enabled, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
ON CONFLICT(name) DO NOTHING
`);
for (const m of SEED) {
  insModel.run(m.name, m.display, m.family, m.params, m.quant, m.context, JSON.stringify(m.caps), m.rate_mult, m.persona, now());
}

// 老库里 deepseek 两个模型是 F16 —— 671B 按 F16 算出来是 1.3 TB，不像真会部署的形态。
// 真实 DeepSeek-V3 权重就是 FP8，这里只改还没被手动指定过大小的那两条。
db.prepare(
  "UPDATE models SET quant = 'F8_E4M3' WHERE name IN ('deepseek-chat','deepseek-reasoner') AND quant = 'F16' AND (size_bytes IS NULL OR size_bytes = 0)"
).run();

/* ---------------------------------- DAO ---------------------------------- */

function hydrateModel(row) {
  if (!row) return null;
  return { ...row, caps: safeJson(row.caps, []), enabled: !!row.enabled };
}

const q = {
  listModels: () => db.prepare('SELECT * FROM models WHERE enabled = 1 ORDER BY created_at ASC').all().map(hydrateModel),
  allModels: () => db.prepare('SELECT * FROM models ORDER BY created_at ASC').all().map(hydrateModel),
  getModel: (name) => {
    if (!name) return null;
    const exact = db.prepare('SELECT * FROM models WHERE name = ?').get(name);
    if (exact) return hydrateModel(exact);
    // 兼容 Ollama 的 tag 省略写法：llama3.1 -> llama3.1:latest
    const withTag = db.prepare('SELECT * FROM models WHERE name = ?').get(String(name) + ':latest');
    if (withTag) return hydrateModel(withTag);
    const base = String(name).split(':')[0];
    const any = db.prepare('SELECT * FROM models WHERE name LIKE ? LIMIT 1').get(base + '%');
    return hydrateModel(any || null);
  },
  upsertModel: (m) => {
    // 和已有行合并后再写：调用方只传要改的字段时，不能把 params/quant/family 冲成默认值
    const prev = m && m.name ? db.prepare('SELECT * FROM models WHERE name = ?').get(m.name) : null;
    const v = prev ? hydrateModel(prev) : {};
    for (const [k, val] of Object.entries(m || {})) if (val !== undefined) v[k] = val;

    return db
      .prepare(
        `INSERT INTO models (name, display, family, params, quant, context, caps, rate_mult, persona, system_hint, enabled, created_at, size_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET display=excluded.display, family=excluded.family, params=excluded.params,
           quant=excluded.quant, context=excluded.context, caps=excluded.caps, rate_mult=excluded.rate_mult,
           persona=excluded.persona, system_hint=excluded.system_hint, enabled=excluded.enabled,
           size_bytes=excluded.size_bytes`
      )
      .run(
        v.name,
        v.display || v.name,
        v.family || 'openhuman',
        v.params || '',
        v.quant || 'F16',
        Number(v.context) || 32768,
        JSON.stringify(v.caps || ['completion']),
        Number(v.rate_mult) || 1,
        v.persona || '',
        v.system_hint || '',
        v.enabled === false ? 0 : 1,
        prev ? prev.created_at : now(),
        Math.max(0, Math.round(Number(v.size_bytes) || 0))
      );
  },
  deleteModel: (name) => db.prepare('DELETE FROM models WHERE name = ?').run(name),

  createRequest: (r) => {
    db.prepare(
      `INSERT INTO requests (id, model, protocol, endpoint, stream, state, prompt, prompt_tokens, user_agent, client, created_at, key_id, key_name)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`
    ).run(
      r.id,
      r.model,
      r.protocol,
      r.endpoint,
      r.stream ? 1 : 0,
      'queued',
      r.prompt_tokens || 0,
      r.user_agent || '',
      r.client || '',
      now(),
      r.key_id || '',
      r.key_name || ''
    );
    // prompt 另存，避免把几 MB 的附件塞进主表行里
    db.prepare('INSERT OR REPLACE INTO request_prompts (id, prompt) VALUES (?, ?)').run(
      r.id,
      JSON.stringify(r.prompt || {})
    );
  },
  getRequest: (id) => {
    const row = db
      .prepare(
        `SELECT r.*, p.prompt AS prompt_json
           FROM requests r LEFT JOIN request_prompts p ON p.id = r.id
          WHERE r.id = ?`
      )
      .get(id);
    if (!row) return null;
    const { prompt_json, ...rest } = row;
    return { ...rest, prompt: safeJson(prompt_json, {}) };
  },
  setState: (id, state) => db.prepare('UPDATE requests SET state = ? WHERE id = ?').run(state, id),
  claimRequest: (id, who) =>
    db.prepare('UPDATE requests SET state = ?, claimed_at = ?, claimed_by = ? WHERE id = ?').run('claimed', now(), who, id),
  firstToken: (id) => db.prepare('UPDATE requests SET first_token_at = ? WHERE id = ?').run(now(), id),
  finishRequest: (id, reason, outTokens, answer) =>
    db
      .prepare('UPDATE requests SET state = ?, done_at = ?, finish_reason = ?, out_tokens = ?, answer = ? WHERE id = ?')
      .run('done', now(), reason, outTokens, answer || '', id),
  failRequest: (id, err) =>
    db.prepare('UPDATE requests SET state = ?, done_at = ?, error = ? WHERE id = ?').run('failed', now(), String(err), id),
  queued: () => db.prepare("SELECT * FROM requests WHERE state IN ('queued','claimed') ORDER BY created_at ASC").all(),
  /**
   * 最近完成的请求（列表用）。
   * 不能 SELECT *：prompt 里可能有几 MB 的附件 base64，每 2.5s 轮询都读一遍会把
   * 单线程的 node 卡住。这里只取列表需要的列，answer 也只取前 400 字。
   */
  recent: (limit = 60) =>
    db
      .prepare(
        `SELECT id, model, protocol, state, created_at, claimed_at, done_at, finish_reason,
                prompt_tokens, out_tokens, first_token_at, error, key_name,
                substr(answer, 1, 400) AS answer
           FROM requests
          WHERE state NOT IN ('queued','claimed')
          ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit),
  stats: () => {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const day = dayStart.getTime();
    const s = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN state='done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN state='failed' THEN 1 ELSE 0 END) AS failed,
           AVG(CASE WHEN first_token_at IS NOT NULL THEN first_token_at - created_at END) AS avg_ttft,
           AVG(CASE WHEN done_at IS NOT NULL AND claimed_at IS NOT NULL THEN done_at - claimed_at END) AS avg_handle,
           AVG(CASE WHEN done_at IS NOT NULL THEN done_at - created_at END) AS avg_total
         FROM requests WHERE created_at >= ?`
      )
      .get(day);
    const out = db
      .prepare('SELECT SUM(out_tokens) AS t FROM requests WHERE created_at >= ?')
      .get(day);
    return { ...s, out_tokens: out?.t || 0 };
  },

  setOperator: (id, name) =>
    db
      .prepare(
        `INSERT INTO operators (id, name, online, last_seen, created_at) VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, online=1, last_seen=excluded.last_seen`
      )
      .run(id, name, now(), now()),
  heartbeat: (id) => db.prepare('UPDATE operators SET online = 1, last_seen = ? WHERE id = ?').run(now(), id),
  offline: (id) => db.prepare('UPDATE operators SET online = 0 WHERE id = ?').run(id),
  onlineOperators: () => db.prepare('SELECT * FROM operators WHERE online = 1 AND last_seen > ?').all(now() - 90000),

  audit: (actor, action, requestId, detail) =>
    db.prepare('INSERT INTO audit (at, actor, action, request_id, detail) VALUES (?, ?, ?, ?, ?)').run(now(), actor || '', action, requestId || '', typeof detail === 'string' ? detail : JSON.stringify(detail || '')),
  listAudit: (limit = 120) => db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit),

  kvGet: (k) => db.prepare('SELECT v FROM kv WHERE k = ?').get(k)?.v ?? null,
  kvSet: (k, v) =>
    db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)),

  /* ------------------------------ API 密钥 ------------------------------- */

  listKeys: () => db.prepare('SELECT * FROM api_keys ORDER BY created_at ASC').all().map(hydrateKey),
  getKeyById: (id) => hydrateKey(db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id)),
  getKeyByValue: (v) => hydrateKey(db.prepare('SELECT * FROM api_keys WHERE key = ?').get(v)),

  insertKey: (k) =>
    db
      .prepare(
        `INSERT INTO api_keys (id, name, key, prefix, enabled, models, rpm, quota_tokens,
           used_tokens, used_requests, last_used_at, created_at, expires_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?)`
      )
      .run(
        k.id,
        k.name || '',
        k.key,
        k.prefix || String(k.key).slice(0, 10),
        k.enabled === false ? 0 : 1,
        JSON.stringify(k.models || []),
        Number(k.rpm) || 0,
        Number(k.quota_tokens) || 0,
        now(),
        Number(k.expires_at) || 0,
        k.note || ''
      ),

  updateKey: (id, patch) => {
    const allowed = {
      name: 'name',
      enabled: 'enabled',
      models: 'models',
      rpm: 'rpm',
      quota_tokens: 'quota_tokens',
      expires_at: 'expires_at',
      note: 'note',
      used_tokens: 'used_tokens',
      used_requests: 'used_requests',
    };
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch || {})) {
      const col = allowed[k];
      if (!col) continue;
      sets.push(`${col} = ?`);
      vals.push(k === 'models' ? JSON.stringify(v || []) : k === 'enabled' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) return;
    db.prepare(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  },

  deleteKey: (id) => db.prepare('DELETE FROM api_keys WHERE id = ?').run(id),

  touchKey: (id, tokens) =>
    db
      .prepare(
        'UPDATE api_keys SET used_tokens = used_tokens + ?, used_requests = used_requests + 1, last_used_at = ? WHERE id = ?'
      )
      .run(Math.max(0, tokens | 0), now(), id),

  keyUsage: (limit = 30) =>
    db
      .prepare(
        `SELECT key_id, key_name, COUNT(*) n, SUM(prompt_tokens) pin, SUM(out_tokens) pout
         FROM requests WHERE key_id != '' GROUP BY key_id ORDER BY n DESC LIMIT ?`
      )
      .all(limit),
};

function hydrateKey(row) {
  if (!row) return null;
  return { ...row, models: safeJson(row.models, []), enabled: !!row.enabled };
}


module.exports = { db, q };
