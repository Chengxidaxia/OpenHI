'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const PUBLIC = path.join(ROOT, 'public');
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });

const CONFIG_PATH = path.join(DATA, 'config.json');
const DB_PATH = path.join(DATA, 'openhuman.db');

const DEFAULTS = {
  server: {
    host: '0.0.0.0',
    port: 11434,
    // 第二个监听：只提供模型 API，强制密钥鉴权（面板/聊天页/IM 一律 404）。
    // 适合直接暴露给外部客户端；0 表示关闭。
    publicPort: 11435,
    apiKey: '',
    // optional：没带 key 或 key 认不出时按匿名放行（Ollama 客户端本来就不发 key）
    // strict：必须带一把有效密钥
    authMode: 'optional',
    // 匿名客户端每 IP 每分钟请求上限，0 = 不限
    anonRpm: 0,
    // 并发上限：超过后请求在队内等待，和真实服务商的行为一致
    maxInflight: 32,
    // 部署在 frp / nginx 后面时打开：信任来自本机代理的 X-Forwarded-For。
    // 否则所有请求的来源都记成 127.0.0.1，按 IP 限流会退化成所有人共用一个桶
    trustProxy: false,
  },
  panel: {
    enabled: true,
    path: '/panel',
    token: '',
    // 面板空闲自动登出（分钟）
    idleLogout: 240,
    // 只允许本机访问面板。对公网暴露 API 时打开，别把值守台一起暴露出去
    localOnly: false,
  },
  sim: {
    // 首 token 延迟：从"请求到达"开始计，所以值守人来晚了他也不会觉得慢
    firstToken: { base: 380, jitter: 420, perPromptToken: 2.1, max: 6000 },
    // 输出速度（token/秒）
    rate: { base: 46, jitter: 18, min: 16, starved: 9 },
    // 标点停顿基准（毫秒，会按 weight 缩放）
    punctuation: { sentence: 150, clause: 55, base: 22 },
    // reasoning 结束到正文开始之间的停顿
    thinkingGap: { min: 500, max: 2200 },
    // 队列里还没人接单时，客户端先保持连接静默（毫秒）
    queueGrace: 6000,
    // 自动保活：排队/等待输入期间按协议规则发心跳，避免客户端空闲超时断开
    keepAlive: { enabled: true, interval: 15000 },
  },
  queue: {
    // 请求兜底超时（毫秒）
    requestTimeout: 600000,
    // 接单后长时间无输出自动释放（毫秒）
    stallTimeout: 240000,
  },
  // 历史请求保留策略：附件让库增长很快，超过保留期的请求会连同 prompt 一起清掉
  db: {
    retentionDays: 30,
  },
  // AI 聊天页：走服务端代理，密钥不出服务端
  chat: {
    enabled: true,
    // 每个 IP 每分钟上限，0 = 不限
    rpm: 60,
  },
  im: {
    telegram: { enabled: false, token: '', chatIds: [] },
    onebot: { enabled: false, url: '', token: '', target: '' },
    wecom: { enabled: false, webhook: '' },
  },
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = k in base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k])
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

function load() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      console.error('[config] data/config.json 解析失败，回退默认值：', e.message);
    }
  }
  const cfg = deepMerge(DEFAULTS, fileCfg);

  // 首次运行生成面板访问令牌
  let dirty = !fs.existsSync(CONFIG_PATH);
  if (!cfg.panel.token) {
    cfg.panel.token = crypto.randomBytes(16).toString('base64url');
    dirty = true;
  }
  if (dirty) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  }

  // 环境变量覆盖
  const env = process.env;
  if (env.OPENHUMAN_PORT) cfg.server.port = Number(env.OPENHUMAN_PORT);
  if (env.OPENHUMAN_HOST) cfg.server.host = env.OPENHUMAN_HOST;
  if (env.OPENHUMAN_API_KEY) cfg.server.apiKey = env.OPENHUMAN_API_KEY;
  if (env.OPENHUMAN_PANEL_TOKEN) cfg.panel.token = env.OPENHUMAN_PANEL_TOKEN;

  cfg.paths = { root: ROOT, data: DATA, public: PUBLIC, config: CONFIG_PATH, db: DB_PATH };
  return cfg;
}

/** 落盘（面板里改配置时用） */
function save(cfg) {
  // DEFAULTS 以不可枚举属性挂载，这里再显式剔除一次，防止历史 config.json 里的脏数据被反复写回
  const plain = { ...cfg };
  delete plain.paths;
  delete plain.DEFAULTS;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(plain, null, 2), 'utf8');
}

const config = load();
config.save = () => save(config);
// 不可枚举：JSON.stringify 与 spread 都不会带上它，config.json 不会再被 DEFAULTS 撑大
Object.defineProperty(config, 'DEFAULTS', { value: DEFAULTS, enumerable: false, writable: true, configurable: true });
module.exports = config;
