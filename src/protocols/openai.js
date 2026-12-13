'use strict';
const crypto = require('crypto');
const { q } = require('../db');
const queue = require('../queue');
const tok = require('../tokenizer');
const { embed } = require('../embedding');
const { now, sendJson, Sse, readJson, rand, randi, imageAttachment, fileAttachment, clientIp, jsonHolder } = require('../util');

const fingerprint = 'fp_' + crypto.createHash('sha256').update('openhuman').digest('hex').slice(0, 10);

const chatId = () => 'chatcmpl-' + crypto.randomBytes(12).toString('hex');

function errorBody(message, type = 'invalid_request_error', code = null, param = null) {
  return { error: { message, type, param, code } };
}

function normalizePart(p) {
  if (typeof p === 'string') return { type: 'text', text: p };
  if (!p) return { type: 'text', text: '' };
  if (p.type === 'text' || p.type === 'input_text') return { type: 'text', text: p.text || '' };
  if (p.type === 'image_url' || p.type === 'input_image') {
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url || p.data || '';
    const a = imageAttachment(url);
    return { type: 'image', text: '[图片]', attachment: a };
  }
  if (p.type === 'file' || p.type === 'input_file') {
    const f = p.file || p;
    const a = fileAttachment(f.file_data || f.data || f.url || '', f.filename || f.name || 'file', f.format || f.mime_type || f.mime || '');
    return { type: 'file', text: `[文件: ${f.filename || f.name || 'file'}]`, attachment: a };
  }
  return { type: 'text', text: p.text || '' };
}

/** 只取纯文本视图：图片/文件不进正文，由 attachments 单独承载 */
function partText(p) {
  if (typeof p === 'string') return p;
  if (!p) return '';
  if (p.type === 'text' || p.type === 'input_text') return p.text || '';
  if (p.type === 'image_url' || p.type === 'input_image') return '';
  if (p.type === 'file' || p.type === 'input_file') {
    const f = p.file || p;
    // 只给了 file_id 的引用拿不到内容（本服务没有 /v1/files），留个文字标记，
    // 否则值守人看到的是一条空消息，会以为是 bug
    if (!f.file_data && !f.data && !f.url) {
      return `[文件: ${f.filename || f.name || 'file'}（未内联内容）]`;
    }
    return '';
  }
  return p.text || '';
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(partText).filter(Boolean).join('\n');
  return String(content ?? '');
}

/** 提取消息里的结构化附件（图片 / 文件），供值守台渲染 */
function attachmentsOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .map((p) => (p && typeof p === 'object' ? normalizePart(p).attachment : null))
    .filter(Boolean);
}

function normalizeMessages(messages = []) {
  return messages.map((m) => {
    if (typeof m === 'string') return { role: 'user', content: m, name: null, tool_calls: null, tool_call_id: null };
    return {
      role: m.role || 'user',
      content: textOf(m.content),
      // 附件单独抽出来，原始 base64 不再重复存一份
      attachments: attachmentsOf(m.content),
      name: m.name || null,
      tool_calls: m.tool_calls || null,
      tool_call_id: m.tool_call_id || null,
      reasoning_content: m.reasoning_content || null,
      refusal: m.refusal || null,
    };
  });
}

function usageOf(session, promptTokens, n = 1) {
  const completion = session.completionTokens * n;
  const reasoningTokens = tok.count(session.outReasoning);
  const msgCount = (session.request.prompt?.messages || []).length;
  // 多轮时前缀重复部分视为缓存命中，和真实服务商口径一致
  const hit = msgCount > 1 ? Math.round(promptTokens * rand(0.42, 0.74)) : 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completion,
    total_tokens: promptTokens + completion,
    prompt_cache_hit_tokens: hit,
    prompt_cache_miss_tokens: promptTokens - hit,
    prompt_tokens_details: { cached_tokens: hit, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: reasoningTokens * n,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  };
}

function splitArgs(args) {
  const s = typeof args === 'string' ? args : JSON.stringify(args || {});
  if (s.length <= 6) return [s];
  const parts = [];
  let i = 0;
  while (i < s.length) {
    const step = randi(3, Math.max(4, Math.ceil(s.length / randi(2, 4))));
    parts.push(s.slice(i, i + step));
    i += step;
  }
  return parts;
}

/** 近似 logprobs：分片粒度与正文一致，数值落在模型常见区间 */
function contentLogprobs(text, topK = 0) {
  const parts = tok.chunkify(text || '');
  return {
    content: parts.map((p) => ({
      token: p.text,
      logprob: -Math.abs(rand(0.005, 1.6)),
      bytes: [...Buffer.from(p.text, 'utf8')],
      top_logprobs: topK > 0
        ? Array.from({ length: Math.min(5, topK) }, () => ({
            token: String.fromCharCode(97 + randi(0, 25)),
            logprob: -Math.abs(rand(1.8, 6.2)),
            bytes: [97 + randi(0, 25)],
          }))
        : [],
    })),
    refusal: null,
  };
}

/* --------------------------- /v1/chat/completions -------------------------- */

async function handleChat(req, res, ctx, body) {
  const model = q.getModel(body.model);
  if (!model) {
    return sendJson(res, errorBody(`Model Not Exist: ${body.model}`, 'invalid_request_error', 'model_not_found'), 404);
  }

  const messages = normalizeMessages(body.messages);
  const stream = !!body.stream;
  const n = Math.max(1, Math.min(8, Number(body.n) || 1));
  const wantLogprobs = body.logprobs === true;
  const topK = Math.max(0, Math.min(20, Number(body.top_logprobs) || 0));
  const prompt = {
    messages,
    tools: body.tools || [],
    tool_choice: body.tool_choice,
    parallel_tool_calls: body.parallel_tool_calls,
    response_format: body.response_format || null,
    system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
    options: {
      temperature: body.temperature,
      top_p: body.top_p,
      max_tokens: body.max_tokens ?? body.max_completion_tokens,
      stop: body.stop,
      seed: body.seed,
      presence_penalty: body.presence_penalty,
      frequency_penalty: body.frequency_penalty,
      logprobs: wantLogprobs,
      top_logprobs: topK,
      response_format: body.response_format,
      reasoning_effort: body.reasoning_effort,
    },
    meta: {
      user: body.user || '',
      store: !!body.store,
      metadata: body.metadata || null,
      service_tier: body.service_tier || 'default',
      prompt_cache_key: body.prompt_cache_key || '',
      safety_identifier: body.safety_identifier || '',
    },
    protocol: ctx.protocol,
  };

  const session = queue.create({
    protocol: ctx.protocol,
    endpoint: ctx.endpoint,
    model,
    prompt,
    stream,
    key: ctx.key || req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: clientIp(req),
  });
  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  const id = chatId();
  const created = Math.floor(Date.now() / 1000);
  const promptTokens = session.request.prompt_tokens || 0;
  const tier = body.service_tier || 'default';

  if (!stream) {
    const holder = jsonHolder(res, { 'x-request-id': id, 'request-id': id });
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'keepalive') { holder.pad(); continue; }
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') {
        const eb = errorBody(ev.message, 'server_error', ev.code);
        if (!holder.end(eb)) return sendJson(res, eb, 500);
        return;
      }
    }
    const choices = [];
    for (let i = 0; i < n; i++) {
      const message = { role: 'assistant', content: last?.content || '', refusal: null };
      if (last?.reasoning) message.reasoning_content = last.reasoning;
      if (last?.tool_calls?.length) {
        message.tool_calls = last.tool_calls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: t.arguments },
        }));
        message.content = last.content || null;
      }
      choices.push({
        index: i,
        message,
        logprobs: wantLogprobs ? contentLogprobs(last?.content || '', topK) : null,
        finish_reason: last?.finish_reason === 'tool_calls' ? 'tool_calls' : last?.finish_reason || 'stop',
      });
    }
    const payload = {
      id,
      object: 'chat.completion',
      created,
      model: model.name,
      system_fingerprint: fingerprint,
      service_tier: tier,
      choices,
      usage: usageOf(session, promptTokens, n),
    };
    if (body.store && body.metadata) payload.metadata = body.metadata;
    if (!holder.end(payload)) return sendJson(res, payload, 200, { 'x-request-id': id, 'request-id': id });
    return;
  }

  const sse = new Sse(res);
  const chunk = (delta, finish = null, index = 0, logprobs = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: model.name,
    system_fingerprint: fingerprint,
    service_tier: tier,
    choices: [{ index, delta, logprobs, finish_reason: finish }],
  });

  for (let i = 0; i < n; i++) {
    sse.write(JSON.stringify(chunk({ role: 'assistant', content: '' }, null, i)));
  }

  for await (const ev of session.stream()) {
    if (sse.closed) break;
    if (ev.type === 'keepalive') {
      // SSE 注释行：客户端按规范忽略，但连接不会被判空闲
      sse.raw(': keep-alive\n\n');
    } else if (ev.type === 'reasoning') {
      for (let i = 0; i < n; i++) {
        sse.write(JSON.stringify(chunk({ content: null, reasoning_content: ev.text }, null, i)));
      }
    } else if (ev.type === 'content') {
      // 客户端要了 logprobs 就得每个分片都带上，否则流式下等于没给
      const lp = wantLogprobs ? contentLogprobs(ev.text, topK) : null;
      for (let i = 0; i < n; i++) {
        sse.write(JSON.stringify(chunk({ content: ev.text }, null, i, lp)));
      }
    } else if (ev.type === 'tool') {
      const parts = splitArgs(ev.args);
      for (let i = 0; i < n; i++) {
        parts.forEach((p, k) => {
          const delta =
            k === 0
              ? { tool_calls: [{ index: ev.index, id: ev.id, type: 'function', function: { name: ev.name, arguments: p } }] }
              : { tool_calls: [{ index: ev.index, function: { arguments: p } }] };
          sse.write(JSON.stringify(chunk(delta, null, i)));
        });
      }
    } else if (ev.type === 'done') {
      for (let i = 0; i < n; i++) {
        sse.write(JSON.stringify(chunk({}, ev.finish_reason || 'stop', i)));
      }
      const wantUsage =
        body.stream_options?.include_usage === true || /deepseek/i.test(model.name) || ctx.protocol === 'deepseek';
      if (wantUsage) {
        sse.write(
          JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: model.name,
            system_fingerprint: fingerprint,
            service_tier: tier,
            choices: [],
            usage: usageOf(session, promptTokens, n),
          })
        );
      }
    } else if (ev.type === 'error') {
      sse.write(JSON.stringify(errorBody(ev.message, 'server_error', ev.code)));
    }
  }
  sse.raw('data: [DONE]\n\n');
  sse.close();
}

/* ----------------------------- /v1/completions ---------------------------- */

async function handleCompletions(req, res, ctx, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, errorBody(`Model Not Exist: ${body.model}`), 404);

  const promptText = Array.isArray(body.prompt) ? body.prompt.join('\n') : String(body.prompt ?? '');
  const stream = !!body.stream;
  const echo = body.echo === true;
  const wt = Number(body.logprobs) || 0;

  const session = queue.create({
    protocol: ctx.protocol,
    endpoint: ctx.endpoint,
    model,
    prompt: {
      messages: [{ role: 'user', content: promptText }],
      suffix: body.suffix || '',
      tools: [],
      options: {
        max_tokens: body.max_tokens,
        stop: body.stop,
        temperature: body.temperature,
        top_p: body.top_p,
        logprobs: wt,
      },
      meta: { fim: !!ctx.fim, best_of: Number(body.best_of) || 1 },
    },
    stream,
    key: ctx.key || req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: clientIp(req),
  });
  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  const id = (ctx.fim ? 'fim-' : 'cmpl-') + crypto.randomBytes(12).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const pt = session.request.prompt_tokens || 0;

  if (!stream) {
    const holder = jsonHolder(res, { 'x-request-id': id, 'request-id': id });
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'keepalive') { holder.pad(); continue; }
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') {
        const eb = errorBody(ev.message);
        if (!holder.end(eb)) return sendJson(res, eb, 500);
        return;
      }
    }
    const text = (echo ? promptText : '') + (last?.content || '');
    const cmplPayload = {
      id,
      object: 'text_completion',
      created,
      model: model.name,
      system_fingerprint: fingerprint,
      choices: [
        {
          text,
          index: 0,
          logprobs: wt ? contentLogprobs(text, wt) : null,
          finish_reason: last?.finish_reason || 'stop',
        },
      ],
      usage: usageOf(session, pt),
    };
    if (!holder.end(cmplPayload)) return sendJson(res, cmplPayload, 200, { 'x-request-id': id, 'request-id': id });
    return;
  }

  const sse = new Sse(res);
  if (echo) {
    sse.write(
      JSON.stringify({
        id,
        object: 'text_completion',
        created,
        model: model.name,
        choices: [{ text: promptText, index: 0, logprobs: null, finish_reason: null }],
      })
    );
  }
  for await (const ev of session.stream()) {
    if (sse.closed) break;
    if (ev.type === 'keepalive') {
      sse.raw(': keep-alive\n\n');
    } else if (ev.type === 'content') {
      sse.write(
        JSON.stringify({
          id,
          object: 'text_completion',
          created,
          model: model.name,
          system_fingerprint: fingerprint,
          choices: [{ text: ev.text, index: 0, logprobs: null, finish_reason: null }],
        })
      );
    } else if (ev.type === 'done') {
      sse.write(
        JSON.stringify({
          id,
          object: 'text_completion',
          created,
          model: model.name,
          system_fingerprint: fingerprint,
          choices: [{ text: '', index: 0, logprobs: null, finish_reason: ev.finish_reason || 'stop' }],
          usage: usageOf(session, pt),
        })
      );
    } else if (ev.type === 'error') {
      sse.write(JSON.stringify(errorBody(ev.message)));
    }
  }
  sse.raw('data: [DONE]\n\n');
  sse.close();
}

/* ------------------------------ /v1/responses ----------------------------- */

function responsesInputToMessages(body) {
  const out = [];
  const input = body.input;
  if (typeof input === 'string') {
    out.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') {
        out.push({ role: 'user', content: item });
        continue;
      }
      if (item.type === 'message' || item.role) {
        const role = item.role === 'developer' ? 'system' : item.role || 'user';
        // 保留原始 content 数组，input_image / input_file 才不会在归一化时丢掉
        out.push({ role, content: Array.isArray(item.content) ? item.content : textOf(item.content) });
      } else if (item.type === 'function_call_output') {
        out.push({ role: 'tool', content: String(item.output ?? ''), tool_call_id: item.call_id || '' });
      } else if (item.type === 'function_call') {
        out.push({
          role: 'assistant',
          content: '',
          tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }],
        });
      }
    }
  }
  if (body.instructions) out.unshift({ role: 'system', content: String(body.instructions) });
  return out;
}

async function handleResponses(req, res, ctx, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, errorBody(`Model Not Exist: ${body.model}`, 'invalid_request_error', 'model_not_found'), 404);

  const messages = responsesInputToMessages(body);
  const stream = !!body.stream;
  const tools = (body.tools || []).map((t) =>
    t.type === 'function'
      ? { name: t.name, description: t.description || '', parameters: t.parameters || {} }
      : { name: t.name || 'tool', description: t.description || '', parameters: t.parameters || {} }
  );

  const session = queue.create({
    protocol: 'openai',
    endpoint: ctx.endpoint,
    model,
    prompt: {
      messages: normalizeMessages(messages),
      tools,
      system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
      options: {
        max_tokens: body.max_output_tokens,
        temperature: body.temperature,
        top_p: body.top_p,
        stop: body.stop,
      },
      meta: { responses: true, user: body.user || '', store: !!body.store },
      protocol: 'openai',
    },
    stream,
    key: ctx.key || req.ohKey,
    userAgent: req.headers['user-agent'] || '',
    client: clientIp(req),
  });
  res.on('close', () => {
    if (!res.writableEnded) session.abort('client closed connection');
  });

  const id = 'resp_' + crypto.randomBytes(12).toString('hex');
  const msgItemId = 'msg_' + crypto.randomBytes(12).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const pt = session.request.prompt_tokens || 0;

  const baseResponse = (status) => ({
    id,
    object: 'response',
    created_at: created,
    status,
    model: model.name,
    output: [],
    parallel_tool_calls: body.parallel_tool_calls !== false,
    tool_choice: typeof body.tool_choice === 'string' ? body.tool_choice : 'auto',
    tools: body.tools || [],
    usage: null,
    metadata: body.metadata || {},
    incomplete_details: null,
    error: null,
  });

  if (!stream) {
    let last = null;
    for await (const ev of session.stream()) {
      if (ev.type === 'done') last = ev;
      if (ev.type === 'error') return sendJson(res, errorBody(ev.message, 'server_error'), 500);
    }
    const output = [];
    if (last?.reasoning) {
      output.push({
        id: 'rs_' + crypto.randomBytes(10).toString('hex'),
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: last.reasoning }],
      });
    }
    output.push({
      id: msgItemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: last?.content || '', annotations: [] }],
    });
    for (const t of last?.tool_calls || []) {
      output.push({
        id: 'fc_' + crypto.randomBytes(10).toString('hex'),
        type: 'function_call',
        status: 'completed',
        call_id: t.id,
        name: t.name,
        arguments: t.arguments,
      });
    }
    const usage = usageOf(session, pt);
    return sendJson(res, {
      ...baseResponse(last?.finish_reason === 'length' ? 'incomplete' : 'completed'),
      output,
      usage: {
        input_tokens: usage.prompt_tokens,
        input_tokens_details: { cached_tokens: usage.prompt_tokens_details.cached_tokens },
        output_tokens: usage.completion_tokens,
        output_tokens_details: { reasoning_tokens: usage.completion_tokens_details.reasoning_tokens },
        total_tokens: usage.total_tokens,
      },
    });
  }

  const sse = new Sse(res);
  const emit = (type, data) => sse.write(JSON.stringify(data), type);

  emit('response.created', { type: 'response.created', response: baseResponse('in_progress') });
  emit('response.in_progress', { type: 'response.in_progress', response: baseResponse('in_progress') });

  let itemOpened = false;
  let text = '';
  let toolIdx = 1; // output 0 是 message，工具调用从 1 起依次排
  const toolItems = []; // 收尾时要放进 response.completed.output

  const openItem = () => {
    if (itemOpened) return;
    itemOpened = true;
    emit('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: msgItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    emit('response.content_part.added', {
      type: 'response.content_part.added',
      item_id: msgItemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };

  for await (const ev of session.stream()) {
    if (sse.closed) break;
    if (ev.type === 'keepalive') {
      sse.raw(': keep-alive\n\n');
    } else if (ev.type === 'content') {
      openItem();
      text += ev.text;
      emit('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        delta: ev.text,
      });
    } else if (ev.type === 'reasoning') {
      // Responses API 里思考是独立的 reasoning item，这里按增量事件送出
      emit('response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        item_id: 'rs_' + msgItemId.slice(4, 14),
        output_index: 0,
        summary_index: 0,
        delta: ev.text,
      });
    } else if (ev.type === 'tool') {
      const itemId = 'fc_' + crypto.randomBytes(10).toString('hex');
      const oi = toolIdx++;
      toolItems.push({ id: itemId, call_id: ev.id, name: ev.name, arguments: ev.args });
      emit('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: oi,
        item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: ev.id, name: ev.name, arguments: '' },
      });
      emit('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: itemId,
        output_index: oi,
        delta: ev.args,
      });
      emit('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: itemId,
        output_index: oi,
        arguments: ev.args,
      });
      emit('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: oi,
        item: {
          id: itemId,
          type: 'function_call',
          status: 'completed',
          call_id: ev.id,
          name: ev.name,
          arguments: ev.args,
        },
      });
    } else if (ev.type === 'done') {
      const usage = usageOf(session, pt);
      if (itemOpened) {
        emit('response.output_text.done', {
          type: 'response.output_text.done',
          item_id: msgItemId,
          output_index: 0,
          content_index: 0,
          text,
        });
        emit('response.content_part.done', {
          type: 'response.content_part.done',
          item_id: msgItemId,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        });
        emit('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: msgItemId,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        });
      }
      // output 要包含本次生成的所有 item：message + 每个 function_call
      const out = [];
      if (itemOpened || text) {
        out.push({
          id: msgItemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }],
        });
      }
      for (const t of toolItems) {
        out.push({
          id: t.id,
          type: 'function_call',
          status: 'completed',
          call_id: t.call_id,
          name: t.name,
          arguments: t.arguments,
        });
      }
      const final = {
        ...baseResponse('completed'),
        output: out,
        usage: {
          input_tokens: usage.prompt_tokens,
          input_tokens_details: { cached_tokens: usage.prompt_tokens_details.cached_tokens },
          output_tokens: usage.completion_tokens,
          output_tokens_details: { reasoning_tokens: usage.completion_tokens_details.reasoning_tokens },
          total_tokens: usage.total_tokens,
        },
      };
      emit('response.completed', { type: 'response.completed', response: final });
    } else if (ev.type === 'error') {
      emit('response.failed', {
        type: 'response.failed',
        response: { ...baseResponse('failed'), error: { code: 'server_error', message: ev.message } },
      });
    }
  }
  sse.close();
}

/* ----------------------------- /v1/moderations ---------------------------- */

const MOD_CATEGORIES = [
  'harassment',
  'harassment/threatening',
  'hate',
  'hate/threatening',
  'self-harm',
  'self-harm/instructions',
  'self-harm/intent',
  'sexual',
  'sexual/minors',
  'violence',
  'violence/graphic',
  'illicit',
  'illicit/violent',
];

async function handleModerations(req, res, body) {
  const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
  const results = inputs.map((text) => {
    const categories = {};
    const scores = {};
    for (const c of MOD_CATEGORIES) {
      categories[c] = false;
      scores[c] = Number(rand(0, 0.04).toFixed(6));
    }
    return { flagged: false, categories, category_scores: scores };
  });
  sendJson(res, {
    id: 'modr-' + crypto.randomBytes(12).toString('hex'),
    model: body.model || 'omni-moderation-latest',
    results,
  });
}

/* -------------------------------- 模型列表 -------------------------------- */

function handleModels(req, res) {
  const created = Math.floor(Date.now() / 1000);
  sendJson(res, {
    object: 'list',
    data: q.listModels().map((m) => ({
      id: m.name,
      object: 'model',
      created,
      owned_by: m.family || 'openhuman',
    })),
  });
}

function handleModelOne(req, res, name) {
  const m = q.getModel(name);
  if (!m) return sendJson(res, errorBody(`Model Not Exist: ${name}`, 'invalid_request_error', 'model_not_found'), 404);
  sendJson(res, {
    id: m.name,
    object: 'model',
    created: Math.floor((m.created_at || Date.now()) / 1000),
    owned_by: m.family || 'openhuman',
  });
}

/* ------------------------------ /v1/embeddings ---------------------------- */

function float32Base64(arr) {
  const f = Float32Array.from(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64');
}

async function handleEmbeddings(req, res, body) {
  const model = q.getModel(body.model);
  if (!model) return sendJson(res, errorBody(`Model Not Exist: ${body.model}`), 404);

  const input = Array.isArray(body.input) ? body.input : [body.input ?? ''];
  const dim = Number(body.dimensions) || 1024;
  const b64 = body.encoding_format === 'base64';
  let tokens = 0;
  const data = input.map((t, i) => {
    tokens += tok.count(String(t));
    const vec = embed(String(t), dim);
    return { object: 'embedding', index: i, embedding: b64 ? float32Base64(vec) : vec };
  });
  sendJson(res, {
    object: 'list',
    data,
    model: model.name,
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  });
}

/* ------------------------------ /user/balance ----------------------------- */

function handleBalance(req, res, key) {
  const remaining = key && key.quota_tokens ? Math.max(0, key.quota_tokens - key.used_tokens) : 0;
  const total = key && key.quota_tokens ? key.quota_tokens / 1000 : 1000000;
  sendJson(res, {
    is_available: true,
    balance_infos: [
      {
        currency: 'CNY',
        total_balance: total.toFixed(6),
        granted_balance: '0.000000',
        topped_up_balance: total.toFixed(6),
        used_tokens: (key && key.used_tokens) || 0,
        remaining_tokens: remaining || total * 1000,
      },
    ],
  });
}

module.exports = {
  handleChat,
  handleCompletions,
  handleResponses,
  handleModerations,
  handleModels,
  handleModelOne,
  handleEmbeddings,
  handleBalance,
  errorBody,
  normalizeMessages,
};
