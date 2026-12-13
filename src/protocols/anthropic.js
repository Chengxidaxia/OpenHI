'use strict';
const crypto = require('crypto');
const { q } = require('../db');
const queue = require('../queue');
const tok = require('../tokenizer');
const { now, sendJson, Sse, readJson, rand, imageAttachment, fileAttachment, clientIp, jsonHolder } = require('../util');

const msgId = () => 'msg_' + crypto.randomBytes(16).toString('hex').slice(0, 24);
const toolId = () => 'toolu_' + crypto.randomBytes(16).toString('hex').slice(0, 24);

function err(res, status, message, type = 'invalid_request_error') {
  return sendJson(res, { type: 'error', error: { type, message } }, status);
}

function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (!b) return '';
      if (b.type === 'text') return b.text || '';
      if (b.type === 'tool_result') return typeof b.content === 'string' ? b.content : flattenContent(b.content);
      // 图片与文档不进正文，由 attachments 单独承载，避免与附件卡片重复
      if (b.type === 'image' || b.type === 'document') return '';
      if (b.type === 'thinking') return '';
      return b.text || '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Anthropic 图片/文档 → 统一附件结构 */
function attachmentsOf(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'image') {
      const s = b.source || {};
      const a = imageAttachment(s.type === 'base64' ? s.data : s.url || s.data);
      if (a) out.push(a);
    } else if (b.type === 'document') {
      const s = b.source || {};
      const name = s.filename || b.title || 'file';
      let a = null;
      if (s.type === 'text') {
        // 纯文本文档的 data 是原文，不是 base64，得先编码再包装成 data URL
        const b64 = Buffer.from(String(s.data || ''), 'utf8').toString('base64');
        a = fileAttachment('data:' + (s.media_type || 'text/plain') + ';base64,' + b64, name, s.media_type || 'text/plain');
      } else {
        a = fileAttachment(s.type === 'base64' ? s.data : s.url || s.data, name, s.media_type || '');
      }
      if (a) out.push(a);
    }
  }
  return out;
}

function normalize(body) {
  const messages = (body.messages || []).map((m) => ({
    role: m.role,
    content: m.content,
    text: flattenContent(m.content),
    attachments: attachmentsOf(m.content),
    tool_call_id: Array.isArray(m.content) ? m.content.find((b) => b && b.type === 'tool_result')?.tool_use_id : null,
  }));
  const system = flattenContent(body.system || '');
  const tools = (body.tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    input_schema: t.input_schema || {},
  }));
  return { messages, system, tools };
}

function stopReason(r) {
  if (r === 'tool_calls' || r === 'tool_use') return 'tool_use';
  if (r === 'length' || r === 'max_tokens') return 'max_tokens';
  if (r === 'stop_sequence') return 'stop_sequence';
  return 'end_turn';
}

function fakeSignature() {
  return crypto.createHash('sha256').update(String(Math.random())).digest('base64').slice(0, 88);
}

function safeParse(a) {
  if (a == null) return {};
  if (typeof a === 'object') return a;
  try {
    return JSON.parse(a);
  } catch {
    return { _raw: String(a) };
  }
}

/* ------------------------------- /v1/messages ----------------------------- */

async function handleMessages(req, res, body) {
  if (!req.headers['anthropic-version']) {
    return err(res, 400, 'anthropic-version: header is required');
  }
  if (body.max_tokens == null) {
    return err(res, 400, 'max_tokens: field required');
  }
  const model = q.getModel(body.model);
  if (!model) return err(res, 404, `model: ${body.model}`, 'not_found_error');

  const norm = normalize(body);
  const stream = !!body.stream;
  const maxTokens = Number(body.max_tokens) || 4096;
  const thinking = body.thinking || null;
  const thinkingOn = thinking && thinking.type === 'enabled';
  const toolChoice = body.tool_choice || null;

  const session = queue.create({
    protocol: 'anthropic',
    endpoint: '/v1/messages',
    model,
    prompt: {
      messages: norm.messages.map((m) => ({
        role: m.role,
        content: m.text,
        attachments: m.attachments,
        tool_call_id: m.tool_call_id || undefined,
      })),
      tools: norm.tools,
      system: norm.system,
      options: {
        temperature: body.temperature,
        top_p: body.top_p,
        top_k: body.top_k,
        max_tokens: maxTokens,
        stop: body.stop_sequences,
        think: thinkingOn ? true : thinking && thinking.type === 'disabled' ? false : undefined,
        tool_choice: toolChoice,
        disable_parallel_tool_use: body.tool_choice?.disable_parallel_tool_use,
        thinking_budget: thinkingOn ? thinking.budget_tokens : 0,
      },
      meta: {
        user_id: body.metadata?.user_id || '',
        service_tier: body.service_tier || 'standard',
      },
      protocol: 'anthropic',
    },
    stream,
    key: req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: clientIp(req),
  });
  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  const id = msgId();
  const inputTokens = session.request.prompt_tokens || 0;
  const cached = inputTokens > 0 && norm.messages.length > 1 ? Math.round(inputTokens * rand(0.4, 0.72)) : 0;
  const usageBase = {
    input_tokens: inputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: 1,
    service_tier: body.service_tier || 'standard',
  };

  if (!stream) {
    const holder = jsonHolder(res);
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'keepalive') { holder.pad(); continue; }
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') {
        const eb = { type: 'error', error: { type: 'api_error', message: ev.message } };
        if (!holder.end(eb)) return err(res, 500, ev.message, 'api_error');
        return;
      }
    }
    const content = [];
    if (last?.reasoning && thinkingOn) {
      content.push({ type: 'thinking', thinking: last.reasoning, signature: fakeSignature() });
    }
    if (last?.content) content.push({ type: 'text', text: last.content });
    for (const t of last?.tool_calls || []) {
      content.push({
        type: 'tool_use',
        id: t.id.startsWith('toolu_') ? t.id : toolId(),
        name: t.name,
        input: safeParse(t.arguments),
      });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    const msgPayload = {
      id,
      type: 'message',
      role: 'assistant',
      model: model.name,
      content,
      stop_reason: last?.tool_calls?.length ? 'tool_use' : stopReason(last?.finish_reason),
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: session.completionTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: cached,
        service_tier: body.service_tier || 'standard',
      },
    };
    if (!holder.end(msgPayload)) return sendJson(res, msgPayload);
    return;
  }

  const sse = new Sse(res, { event: null });
  const emit = (type, data) => sse.write(JSON.stringify({ type, ...data }), type);

  emit('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: model.name,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: usageBase,
    },
  });

  let blockIndex = -1;
  let openBlock = null;

  const openBlockAs = (type, extra = {}) => {
    blockIndex++;
    openBlock = { index: blockIndex, type };
    const block =
      type === 'thinking'
        ? { type: 'thinking', thinking: '', signature: '' }
        : type === 'text'
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: extra.id, name: extra.name, input: {} };
    emit('content_block_start', { index: blockIndex, content_block: block });
    return blockIndex;
  };
  const closeBlock = () => {
    if (!openBlock) return;
    // thinking block 收尾前必须补 signature_delta，多轮续聊时客户端要靠它校验
    if (openBlock.type === 'thinking') {
      emit('content_block_delta', {
        index: openBlock.index,
        delta: { type: 'signature_delta', signature: fakeSignature() },
      });
    }
    emit('content_block_stop', { index: openBlock.index });
    openBlock = null;
  };

  emit('ping', {});

  for await (const ev of session.stream()) {
    if (sse.closed) break;
    if (ev.type === 'keepalive') {
      // Anthropic 官方就是靠 ping 事件维持长连接
      emit('ping', {});
    } else if (ev.type === 'reasoning') {
      if (!thinkingOn) continue;
      if (!openBlock || openBlock.type !== 'thinking') {
        closeBlock();
        openBlockAs('thinking');
      }
      emit('content_block_delta', {
        index: openBlock.index,
        delta: { type: 'thinking_delta', thinking: ev.text },
      });
    } else if (ev.type === 'content') {
      if (!openBlock || openBlock.type !== 'text') {
        closeBlock();
        openBlockAs('text');
      }
      emit('content_block_delta', { index: openBlock.index, delta: { type: 'text_delta', text: ev.text } });
    } else if (ev.type === 'tool') {
      closeBlock();
      const idLocal = ev.id.startsWith('toolu_') ? ev.id : toolId();
      openBlockAs('tool_use', { id: idLocal, name: ev.name });
      const raw = typeof ev.args === 'string' ? ev.args : JSON.stringify(ev.args || {});
      let i = 0;
      while (i < raw.length) {
        const step = Math.max(3, Math.ceil(raw.length / (2 + Math.floor(rand(0, 3)))));
        emit('content_block_delta', {
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: raw.slice(i, i + step) },
        });
        i += step;
      }
      closeBlock();
    } else if (ev.type === 'done') {
      closeBlock(); // thinking 的 signature_delta 由 closeBlock 统一补发
      emit('message_delta', {
        delta: { stop_reason: ev.tool_calls?.length ? 'tool_use' : stopReason(ev.finish_reason), stop_sequence: null },
        usage: {
          output_tokens: session.completionTokens,
          input_tokens: inputTokens,
          cache_read_input_tokens: cached,
          service_tier: body.service_tier || 'standard',
        },
      });
      emit('message_stop', {});
    } else if (ev.type === 'error') {
      emit('error', { error: { type: 'api_error', message: ev.message } });
    }
  }

  sse.close();
}

/* ------------------------------- /v1/models ------------------------------- */

function handleModels(req, res, url) {
  const all = q.listModels();
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 20));
  const after = url.searchParams.get('after_id');
  let start = 0;
  if (after) {
    const i = all.findIndex((m) => m.name === after);
    start = i >= 0 ? i + 1 : 0;
  }
  const slice = all.slice(start, start + limit);
  const data = slice.map((m) => ({
    type: 'model',
    id: m.name,
    display_name: m.display || m.name,
    created_at: new Date(m.created_at || Date.now()).toISOString(),
  }));
  sendJson(res, {
    data,
    has_more: start + limit < all.length,
    first_id: data[0]?.id || null,
    last_id: data[data.length - 1]?.id || null,
  });
}

function handleModelOne(req, res, name) {
  const m = q.getModel(name);
  if (!m) {
    return sendJson(res, { type: 'error', error: { type: 'not_found_error', message: `model: ${name}` } }, 404);
  }
  sendJson(res, {
    type: 'model',
    id: m.name,
    display_name: m.display || m.name,
    created_at: new Date(m.created_at || Date.now()).toISOString(),
  });
}

/* --------------------------- /v1/messages/count_tokens -------------------- */

async function handleCountTokens(req, res, body) {
  if (!req.headers['anthropic-version']) {
    return err(res, 400, 'anthropic-version: header is required');
  }
  const norm = normalize(body);
  // 附件也要计入，否则带图的请求 count_tokens 会明显偏低
  const n = tok.countPrompt(
    norm.messages.map((m) => ({ role: m.role, content: m.text, attachments: m.attachments })),
    norm.tools,
    norm.system
  );
  sendJson(res, { input_tokens: n });
}

module.exports = { handleMessages, handleModels, handleModelOne, handleCountTokens, err };
