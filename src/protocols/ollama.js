'use strict';
const crypto = require('crypto');
const { q } = require('../db');
const queue = require('../queue');
const tok = require('../tokenizer');
const { embed } = require('../embedding');
const { now, iso, randi, rand, sendJson, Ndjson, readJson, sleep, imageAttachment } = require('../util');

const VERSION = '0.5.7';

/* ------------------------------ 元信息类端点 ----------------------------- */

function detailsOf(m) {
  return {
    parent_model: '',
    format: 'gguf',
    family: m.family || 'llama',
    families: [m.family || 'llama'],
    parameter_size: m.params || '',
    quantization_level: m.quant || 'F16',
  };
}

function sizeOf(m) {
  const gb = { '7B': 4.7, '8B': 5.4, '14B': 9.0, '32B': 20.0 }[m.params] || 4.2;
  return Math.round(gb * 1024 ** 3);
}

function digestOf(name) {
  return crypto.createHash('sha256').update('openhuman:' + name).digest('hex');
}

function handleTags(req, res) {
  const models = q.listModels().map((m) => ({
    name: m.name,
    model: m.name,
    modified_at: iso(m.created_at || now()),
    size: sizeOf(m),
    digest: digestOf(m.name),
    details: detailsOf(m),
  }));
  sendJson(res, { models });
}

function handlePs(req, res) {
  const running = new Map();
  for (const s of queue.all()) {
    if (!s.model) continue;
    if (!running.has(s.model)) {
      const m = q.getModel(s.model);
      running.set(s.model, {
        name: m?.name || s.model,
        model: m?.name || s.model,
        size: sizeOf(m || {}),
        digest: digestOf(m?.name || s.model),
        details: detailsOf(m || {}),
        expires_at: new Date(now() + 5 * 60 * 1000).toISOString(),
        size_vram: sizeOf(m || {}),
        context_length: (m && m.context) || 32768,
      });
    }
  }
  sendJson(res, { models: [...running.values()] });
}

function handleShow(req, res, body) {
  const model = body.model || body.name;
  const m = q.getModel(model);
  if (!m) return sendJson(res, { error: `model "${model}" not found, try pulling it first` }, 404);

  const family = m.family || 'llama';
  const payload = {
    license: 'OpenHuman Runtime License\n\nHuman-in-the-loop inference runtime.',
    modelfile: `FROM ${m.name}\nPARAMETER temperature ${body.options?.temperature ?? 0.7}\nPARAMETER num_ctx ${m.context}`,
    parameters: `temperature 0.7\nnum_ctx ${m.context}\nstop "<|endoftext|>"`,
    template:
      '{{ if .System }}<|im_start|>system\n{{ .System }}<|im_end|>\n{{ end }}<|im_start|>user\n{{ .Prompt }}<|im_end|>\n<|im_start|>assistant\n',
    details: detailsOf(m),
    model_info: {
      'general.architecture': family,
      'general.parameter_count': Number(String(m.params).replace(/[^0-9]/g, '')) * 1e9 || 7000000000,
      [`${family}.context_length`]: m.context,
      [`${family}.embedding_length`]: 4096,
      [`${family}.block_count`]: 32,
      'general.quantization_version': 2,
      'general.file_type': 1,
    },
    capabilities: [...m.caps],
    modified_at: iso(m.created_at || now()),
  };

  if (m.caps.includes('vision')) {
    payload.projector_info = {
      'clip.has_text_encoder': true,
      'clip.has_vision_encoder': true,
      'clip.projection_dim': 768,
    };
  }

  // verbose=true 时真 Ollama 会带每个张量的信息，客户端据此算显存
  if (body.verbose) {
    payload.tensors = [
      { name: 'token_embd.weight', type: 'F16', shape: [4096, 32000] },
      { name: 'blk.0.attn_q.weight', type: 'F16', shape: [4096, 4096] },
      { name: 'blk.0.attn_k.weight', type: 'F16', shape: [4096, 1024] },
      { name: 'output_norm.weight', type: 'F32', shape: [4096] },
    ];
  }

  sendJson(res, payload);
}

function handleVersion(req, res) {
  sendJson(res, { version: VERSION });
}

function handleRoot(req, res) {
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Ollama is running');
}

/* -------------------------------- 生成类 -------------------------------- */

/** Ollama 的 options 是采样参数；我们不模拟采样，但会影响截断与思考开关 */
function normalizeOptions(options = {}) {
  const o = { ...options };
  if (o.num_predict != null) o.max_tokens = o.num_predict;
  if (o.num_ctx != null) o.num_ctx = o.num_ctx;
  // 有些客户端把 stop 放在顶层，Ollama 官方放在 options 里，两种都收
  return o;
}

function withStop(options, body) {
  if (body.stop != null && options.stop == null) options.stop = body.stop;
  if (body.stop_sequences != null && options.stop == null) options.stop = body.stop_sequences;
  return options;
}

function normalizeChat(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return {
    messages: messages.map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : normalizeBlocks(m.content),
      tool_calls: m.tool_calls || null,
      tool_name: m.tool_name || null,
      // Ollama 的 images 是裸 base64 数组，统一成 attachments 后不再重复存一份
      attachments: (Array.isArray(m.images) ? m.images : []).map(imageAttachment).filter(Boolean),
      name: m.name || null,
    })),
    tools: Array.isArray(body.tools) ? body.tools : [],
    system: body.system || '',
    options: withStop(normalizeOptions(body.options), body),
    format: body.format || null,
    think: body.think,
    keep_alive: body.keep_alive ?? '5m',
    protocol: 'ollama',
  };
}

function normalizeBlocks(content) {
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .map((p) => (typeof p === 'string' ? p : p?.text || ''))
    .filter(Boolean)
    .join('\n');
}

function buildDur(session) {
  const total = now() - session.createdAt;
  const ttft = session.ttft || total;
  const evalDur = Math.max(1, now() - (session.createdAt + ttft));
  return {
    total_duration: total * 1e6,
    load_duration: randi(90, 420) * 1e6,
    prompt_eval_count: session.request.prompt_tokens || 0,
    prompt_eval_duration: Math.round(ttft * 0.72) * 1e6,
    eval_count: session.completionTokens,
    eval_duration: evalDur * 1e6,
  };
}

/** 把一段文本切成 token 级 logprobs，和真模型返回的结构一致 */
function logprobsFor(text, topK = 0) {
  const parts = tok.chunkify(text);
  return parts.map((p) => {
    const item = {
      token: p.text,
      logprob: -Math.abs(rand(0.01, 1.8)),
      bytes: [...Buffer.from(p.text, 'utf8')],
    };
    if (topK > 0) {
      const alts = [];
      for (let i = 0; i < Math.min(topK, 5); i++) {
        alts.push({
          token: String.fromCharCode(97 + randi(0, 25)),
          logprob: -Math.abs(rand(1.9, 6.5)),
          bytes: [97 + i],
        });
      }
      item.top_logprobs = alts;
    }
    return item;
  });
}

function safeArgs(a) {
  if (a == null) return {};
  if (typeof a === 'object') return a;
  try {
    return JSON.parse(a);
  } catch {
    return { _raw: String(a) };
  }
}

async function handleChat(req, res, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, { error: `model "${body.model}" not found, try pulling it first` }, 404);

  const stream = body.stream !== false;
  const wantLogprobs = body.logprobs === true;
  const topK = Number(body.top_logprobs) || 0;
  const prompt = normalizeChat(body);
  const session = queue.create({
    protocol: 'ollama',
    endpoint: '/api/chat',
    model,
    prompt,
    stream,
    key: req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: req.socket.remoteAddress || '',
  });

  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  if (!stream) {
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') return sendJson(res, { error: ev.message }, 500);
    }
    const msg = { role: 'assistant', content: last?.content || '' };
    if (last?.reasoning) msg.thinking = last.reasoning;
    if (last?.tool_calls?.length) {
      msg.tool_calls = last.tool_calls.map((t) => ({
        function: { name: t.name, arguments: safeArgs(t.arguments) },
      }));
    }
    if (wantLogprobs) msg.logprobs = logprobsFor(last?.content || '', topK);
    return sendJson(res, {
      model: model.name,
      created_at: iso(now()),
      message: msg,
      done: true,
      done_reason: last?.finish_reason || 'stop',
      ...buildDur(session),
    });
  }

  const out = new Ndjson(res);

  for await (const ev of session.stream()) {
    if (out.closed) break;
    switch (ev.type) {
      case 'keepalive':
        // NDJSON 没有注释行语义，发一帧空内容的增量，客户端解析后不会追加任何文字
        out.write({
          model: model.name,
          created_at: iso(now()),
          message: { role: 'assistant', content: '' },
          done: false,
        });
        break;
      case 'reasoning':
        out.write({
          model: model.name,
          created_at: iso(now()),
          message: { role: 'assistant', content: '', thinking: ev.text },
          done: false,
        });
        break;
      case 'content': {
        const msg = { role: 'assistant', content: ev.text };
        if (wantLogprobs) msg.logprobs = logprobsFor(ev.text, topK);
        out.write({ model: model.name, created_at: iso(now()), message: msg, done: false });
        break;
      }
      case 'tool':
        out.write({
          model: model.name,
          created_at: iso(now()),
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: ev.name, arguments: safeArgs(ev.args) } }],
          },
          done: false,
        });
        break;
      case 'done':
        out.write({
          model: model.name,
          created_at: iso(now()),
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: ev.finish_reason || 'stop',
          ...buildDur(session),
        });
        break;
      case 'error':
        out.write({ error: ev.message });
        break;
    }
  }
  out.close();
}

/** Ollama 的 context 是 token id 数组，客户端会原样回传做续写 */
function pseudoContext(text, size = 64) {
  const h = crypto.createHash('sha256').update(String(text)).digest();
  const out = [];
  for (let i = 0; i < Math.min(size, Math.floor(h.length / 2)); i++) out.push(h.readUInt16BE(i * 2) % 32000);
  return out;
}

async function handleGenerate(req, res, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, { error: `model "${body.model}" not found, try pulling it first` }, 404);

  const stream = body.stream !== false;
  const raw = body.raw === true;
  const promptText = body.prompt ?? '';

  // raw=true 表示不做模板包装；我们统一下发到面板，留给值守人判断
  // /api/generate 的 images 在顶层，和 chat 一样转成附件
  const genImages = (Array.isArray(body.images) ? body.images : []).map(imageAttachment).filter(Boolean);
  const prompt = {
    messages: [{ role: 'user', content: raw ? promptText : String(promptText), attachments: genImages }],
    system: body.system || '',
    template: body.template || '',
    suffix: body.suffix || '',
    raw,
    tools: [],
    options: withStop(normalizeOptions(body.options), body),
    format: body.format || null,
    think: body.think,
    keep_alive: body.keep_alive ?? '5m',
    protocol: 'ollama',
  };

  const session = queue.create({
    protocol: 'ollama',
    endpoint: '/api/generate',
    model,
    prompt,
    stream,
    key: req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: req.socket.remoteAddress || '',
  });
  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  const ctx = pseudoContext(promptText + (body.suffix || ''), Math.min(128, Math.max(8, Number(body.options?.num_ctx) ? 128 : 64)));

  if (!stream) {
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') return sendJson(res, { error: ev.message }, 500);
    }
    const payload = {
      model: model.name,
      created_at: iso(now()),
      response: last?.content || '',
      done: true,
      done_reason: last?.finish_reason || 'stop',
      context: ctx,
      ...buildDur(session),
    };
    if (last?.reasoning) payload.thinking = last.reasoning;
    return sendJson(res, payload);
  }

  const out = new Ndjson(res);
  for await (const ev of session.stream()) {
    if (out.closed) break;
    if (ev.type === 'keepalive') {
      out.write({ model: model.name, created_at: iso(now()), response: '', done: false });
    } else if (ev.type === 'reasoning') {
      out.write({ model: model.name, created_at: iso(now()), response: '', thinking: ev.text, done: false });
    } else if (ev.type === 'content') {
      out.write({ model: model.name, created_at: iso(now()), response: ev.text, done: false });
    } else if (ev.type === 'done') {
      out.write({
        model: model.name,
        created_at: iso(now()),
        response: '',
        done: true,
        done_reason: ev.finish_reason || 'stop',
        context: ctx,
        ...buildDur(session),
      });
    } else if (ev.type === 'error') {
      out.write({ error: ev.message });
    }
  }
  out.close();
}

/* -------------------------------- 向量类 -------------------------------- */

async function handleEmbed(req, res, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, { error: `model "${body.model}" not found, try pulling it first` }, 404);
  const input = body.input ?? body.prompt ?? '';
  let arr = Array.isArray(input) ? input : [input];
  const truncate = body.truncate !== false;
  if (truncate) arr = arr.map((t) => String(t).slice(0, 8192));
  const dim = Number(body.dimensions) || 1024;
  const embeddings = arr.map((t) => embed(String(t), dim));
  let tokens = 0;
  for (const t of arr) tokens += tok.count(String(t));
  sendJson(res, {
    model: model.name,
    embeddings,
    total_duration: rand(30, 60) * 1e6,
    load_duration: rand(8, 20) * 1e6,
    prompt_eval_count: tokens,
  });
}

async function handleLegacyEmbeddings(req, res, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, { error: `model "${body.model}" not found, try pulling it first` }, 404);
  sendJson(res, { embedding: embed(String(body.prompt ?? ''), 1024) });
}

/* ------------------------------ 模型管理类 ------------------------------ */

const PULL_STEPS = [
  { status: 'pulling manifest' },
  { status: 'pulling 8934d96d3f08', digest: 'sha256:8934d96d3f08', total: 1200000000, completed: 0 },
  { status: 'pulling 2af3b81862c6', digest: 'sha256:2af3b81862c6', total: 890000000, completed: 890000000 },
  { status: 'verifying sha256 digest' },
  { status: 'writing manifest' },
  { status: 'removing any unused layers' },
  { status: 'success' },
];

function ensureModel(name, extra = {}) {
  if (!name || q.getModel(name)) return;
  q.upsertModel({
    name,
    display: name,
    family: 'openhuman',
    params: 'human-in-the-loop',
    quant: 'F16',
    context: 32768,
    caps: ['completion', 'tools'],
    rate_mult: 1,
    persona: '',
    ...extra,
  });
}

async function handlePull(req, res, body) {
  const name = body.model || body.name || '';
  const stream = body.stream !== false;
  if (!stream) {
    ensureModel(name);
    return sendJson(res, { status: 'success' });
  }
  const out = new Ndjson(res);
  for (const step of PULL_STEPS) {
    if (out.closed) break;
    out.write(step);
    await sleep(60);
  }
  ensureModel(name);
  out.close();
}

async function handleCreate(req, res, body) {
  const name = body.model || body.name;
  if (!name) return sendJson(res, { error: 'model name is required' }, 400);
  if (q.getModel(name)) return sendJson(res, { error: `model "${name}" already exists` }, 400);

  const base = body.from ? q.getModel(body.from) : null;
  const extra = base
    ? {
        family: base.family,
        params: base.params,
        quant: base.quant,
        context: base.context,
        caps: base.caps,
        rate_mult: base.rate_mult,
        persona: base.persona,
        system_hint: body.system || base.system_hint,
      }
    : { system_hint: body.system || '' };

  const stream = body.stream !== false;
  if (!stream) {
    ensureModel(name, extra);
    return sendJson(res, { status: 'success' });
  }

  const out = new Ndjson(res);
  const steps = ['reading model metadata', 'creating system layer', 'writing manifest', 'success'];
  if (body.adapters?.length) steps.unshift('using adapter');
  for (const status of steps) {
    if (out.closed) break;
    out.write({ status });
    await sleep(50);
  }
  ensureModel(name, extra);
  out.close();
}

async function handleDelete(req, res, body) {
  const name = body.model || body.name;
  const m = q.getModel(name);
  if (!m) return sendJson(res, { error: `model "${name}" not found` }, 404);
  q.deleteModel(m.name);
  sendJson(res, { status: 'success' });
}

async function handleCopy(req, res, body) {
  const src = q.getModel(body.source);
  if (!src) return sendJson(res, { error: `model "${body.source}" not found` }, 404);
  if (q.getModel(body.destination)) return sendJson(res, { error: `model "${body.destination}" already exists` }, 400);
  q.upsertModel({ ...src, name: body.destination, display: body.destination });
  sendJson(res, { status: 'success' });
}

async function handlePush(req, res, body) {
  const stream = body.stream !== false;
  if (!stream) return sendJson(res, { status: 'success' });
  const out = new Ndjson(res);
  out.write({ status: 'retrieving manifest' });
  await sleep(40);
  out.write({ status: 'success' });
  out.close();
}

module.exports = {
  VERSION,
  handleRoot,
  handleVersion,
  handleTags,
  handlePs,
  handleShow,
  handleChat,
  handleGenerate,
  handleEmbed,
  handleLegacyEmbeddings,
  handlePull,
  handleCreate,
  handleDelete,
  handleCopy,
  handlePush,
};
