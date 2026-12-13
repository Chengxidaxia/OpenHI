'use strict';
/**
 * 冒烟测试：逐个协议跑一遍完整链路（请求 -> 值守接管 -> 流式输出 -> 收尾）。
 * 用法：node scripts/smoke.js <panel-token> [base-url]
 */

const BASE = process.argv[3] || process.env.OH_BASE || 'http://127.0.0.1:11434';
const TOKEN = process.argv[2];
if (!TOKEN) {
  console.error('用法: node scripts/smoke.js <面板令牌> [base-url]');
  process.exit(1);
}

let cookie = '';
let failures = 0;

const C = { g: '\x1b[32m', r: '\x1b[31m', d: '\x1b[90m', b: '\x1b[1m', x: "\x1b[0m" };
const head = (t) => console.log(`\n${C.b}${t}${C.x}`);
function check(cond, msg, extra) {
  if (cond) console.log(`  ${C.g}✓${C.x} ${msg}`);
  else {
    failures++;
    console.log(`  ${C.r}✗${C.x} ${msg}${extra ? C.d + '  ' + JSON.stringify(extra).slice(0, 300) + C.x : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function panel(path, body) {
  const r = await fetch(BASE + '/panel/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function login() {
  const r = await fetch(BASE + '/panel/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: TOKEN, name: 'smoke' }),
  });
  if (!r.ok) throw new Error('登录失败，检查令牌');
  cookie = r.headers.getSetCookie()[0].split(';')[0];
}

async function pendingIds() {
  const { json } = await panel('/state');
  return (json.pending || []).map((p) => p.id);
}

async function waitNew(exclude = []) {
  for (let i = 0; i < 60; i++) {
    const ids = await pendingIds();
    const hit = ids.find((id) => !exclude.includes(id));
    if (hit) return hit;
    await sleep(150);
  }
  throw new Error('等待请求入队超时');
}

async function feed(id, text, channel = 'content') {
  return panel(`/requests/${id}/text`, { delta: text, channel });
}
async function finish(id, reason = 'stop') {
  return panel(`/requests/${id}/finish`, { reason });
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l.startsWith('data:'));
    if (!lines.length) continue;
    const data = lines.map((l) => l.slice(5).trim()).join('\n');
    if (data === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    try {
      events.push(JSON.parse(data));
    } catch {
      events.push({ raw: data });
    }
  }
  return events;
}

function parseNdjson(text) {
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
}

/* ------------------------------- 用例 ---------------------------------- */

async function tOllamaStream() {
  head('1. Ollama /api/chat · 流式');
  const before = await pendingIds();
  const p = fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      stream: true,
      messages: [{ role: 'user', content: '冒烟测试：流式' }],
    }),
  });
  const id = await waitNew(before);
  await sleep(200);
  await feed(id, '这是流式输出。');
  await finish(id);
  const text = await (await p).text();
  const evs = parseNdjson(text);
  const last = evs[evs.length - 1];
  check(evs.length >= 3, `收到 ${evs.length} 个 NDJSON 分片`);
  check(last?.done === true, '末帧 done=true');
  check(last?.message?.role === 'assistant', '末帧 message.role=assistant');
  check(evs.filter((e) => e.message?.content).map((e) => e.message.content).join('') === '这是流式输出。', '拼回完整文本一致');
  check(typeof last?.eval_count === 'number' && last.eval_count > 0, `eval_count=${last?.eval_count}`);
  check(last?.prompt_eval_count > 0, `prompt_eval_count=${last?.prompt_eval_count}`);
  check(typeof last?.total_duration === 'number' && last.eval_duration > 0, '计时字段（纳秒）完整');
  check(typeof last?.created_at === 'string' && !isNaN(Date.parse(last.created_at)), 'created_at 是合法时间戳');
}

async function tOpenaiStream() {
  head('2. OpenAI /v1/chat/completions · 流式 + 工具调用');
  const before = await pendingIds();
  const p = fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: '冒烟测试：工具' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: '查天气',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        },
      ],
    }),
  });
  const id = await waitNew(before);
  await feed(id, '我帮你查一下。');
  await panel(`/requests/${id}/tool`, { name: 'get_weather', arguments: '{"city":"杭州"}' });
  await finish(id);
  const text = await (await p).text();
  const evs = parseSse(text).filter((e) => !e.done);
  const content = evs.map((e) => e.choices?.[0]?.delta?.content || '').join('');
  const toolDeltas = evs.flatMap((e) => e.choices?.[0]?.delta?.tool_calls || []);
  const finishReason = evs.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).pop();
  const usage = evs.find((e) => e.usage)?.usage;
  check(content.includes('我帮你查一下'), '正文 delta 正确');
  check(toolDeltas.length >= 2, `工具参数分 ${toolDeltas.length} 片流出`);
  check(toolDeltas[0]?.function?.name === 'get_weather', '首个工具片带 name');
  check(toolDeltas[0]?.id && toolDeltas[0]?.type === 'function', '工具片带 id 与 type');
  check(finishReason === 'tool_calls', `finish_reason=${finishReason}`);
  check(usage && usage.completion_tokens > 0, `usage.completion_tokens=${usage?.completion_tokens}`);
  check(typeof usage?.prompt_cache_hit_tokens === 'number', 'DeepSeek 缓存命中字段存在');
  const firstChunk = evs[0];
  check(
    !!firstChunk?.id && firstChunk.object === 'chat.completion.chunk' && typeof firstChunk.created === "number" && !!firstChunk.model,
    'chunk 顶层字段符合规范'
  );
  check(
    evs.every((e) => Array.isArray(e.choices) && 'finish_reason' in (e.choices[0] || { finish_reason: null })),
    '每片 choices[0] 结构完整'
  );
}

async function tOpenaiSync() {
  head('3. OpenAI 非流式');
  const before = await pendingIds();
  const p = fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen2.5:14b', messages: [{ role: 'user', content: '冒烟测试：整包' }] }),
  });
  const id = await waitNew(before);
  await sleep(300);
  await feed(id, '整包返回的内容。');
  await finish(id);
  const j = await (await p).json();
  check(j.object === 'chat.completion', 'object=chat.completion');
  check(j.choices?.[0]?.message?.content === '整包返回的内容。', 'message.content 正确');
  check(j.choices?.[0]?.finish_reason === 'stop', 'finish_reason=stop');
  check(j.usage?.total_tokens > 0, `usage.total_tokens=${j.usage?.total_tokens}`);
  check(typeof j.id === 'string' && typeof j.created === 'number', '响应 id/created 字段完整');
  check('logprobs' in (j.choices?.[0] || {}) && j.choices[0].logprobs === null, 'logprobs 为 null');
  check(j.choices?.[0]?.message?.role === 'assistant', 'message.role=assistant');
}

async function tAnthropic() {
  head('4. Anthropic /v1/messages · 流式 + thinking');
  const before = await pendingIds();
  const p = fetch(BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'deepseek-reasoner',
      max_tokens: 512,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [{ role: 'user', content: '冒烟测试：思考' }],
    }),
  });
  const id = await waitNew(before);
  await feed(id, '先想想这句话对不对。', 'reasoning');
  await sleep(600);
  await feed(id, '答案是对的。');
  await finish(id);
  const text = await (await p).text();
  const evs = parseSse(text);
  const types = evs.map((e) => e.type).filter(Boolean);
  check(types[0] === 'message_start', '首个事件 message_start');
  check(types.includes('content_block_start'), '有 content_block_start');
  check(types.includes('content_block_delta'), '有 content_block_delta');
  check(types[types.length - 1] === 'message_stop', '最后一个事件 message_stop');
  const thinking = evs
    .filter((e) => e.delta?.type === 'thinking_delta')
    .map((e) => e.delta.thinking)
    .join('');
  const out = evs.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  check(thinking.includes('先想想'), 'thinking_delta 拼回正确');
  check(out.includes('答案是对的'), 'text_delta 拼回正确');
  const stop = evs.find((e) => e.type === 'message_delta')?.delta?.stop_reason;
  check(stop === 'end_turn', `stop_reason=${stop}`);
  const startMsg = evs.find((e) => e.type === 'message_start')?.message;
  check(startMsg?.usage?.input_tokens > 0, 'message_start 带 input_tokens');
  check(evs.find((e) => e.type === 'content_block_start')?.content_block?.type === 'thinking', '首个 block 是 thinking');
  check(evs.filter((e) => e.type === 'content_block_stop').length >= 2, '两个 block 都正常关闭');
}

async function tMeta() {
  head('0. 元信息端点');
  const v = await (await fetch(BASE + '/api/version')).json();
  check(!!v.version, `/api/version -> ${v.version}`);
  const tags = await (await fetch(BASE + '/api/tags')).json();
  check(tags.models?.length >= 6, `/api/tags 返回 ${tags.models?.length} 个模型`);
  const models = await (await fetch(BASE + '/v1/models')).json();
  check(models.object === 'list', '/v1/models object=list');
  const am = await (
    await fetch(BASE + '/v1/models', { headers: { 'anthropic-version': '2023-06-01' } })
  ).json();
  check(Array.isArray(am.data) && am.data[0]?.display_name, '同路径按 anthropic 头返回 Claude 格式');
  const emb = await (
    await fetch(BASE + '/api/embed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'hello' }),
    })
  ).json();
  check(emb.embeddings?.[0]?.length === 1024, `embedding 维度 ${emb.embeddings?.[0]?.length}`);
  const root = await (await fetch(BASE + '/')).text();
  check(root.includes('Ollama is running'), '根路径返回 Ollama 健康文案');
}

async function tOllamaGenerate() {
  head('5. Ollama /api/generate · 非流式 + context + stop');
  const before = await pendingIds();
  const p = fetch(BASE + '/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen2.5:14b',
      prompt: '冒烟测试：补全',
      stream: false,
      options: { num_predict: 64, temperature: 0.3, stop: ['###'] },
    }),
  });
  const id = await waitNew(before);
  await feed(id, '补全内容。###这段不该出现');
  await finish(id);
  const j = await (await p).json();
  check(j.response === '补全内容。', `response=${JSON.stringify(j.response)}`);
  check(Array.isArray(j.context) && j.context.length > 0, `context 是 ${j.context?.length} 个 token id`);
  check(j.done === true && j.done_reason === 'stop', `done_reason=${j.done_reason}`);
  check(j.prompt_eval_count > 0 && j.eval_count > 0, 'eval 计数完整');
}

async function tOpenaiN() {
  head('6. OpenAI n=2 + logprobs + stop');
  const before = await pendingIds();
  const p = fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'llama3.1:8b',
      n: 2,
      logprobs: true,
      top_logprobs: 2,
      stop: ['END'],
      messages: [{ role: 'user', content: '冒烟测试：多候选' }],
    }),
  });
  const id = await waitNew(before);
  await feed(id, '候选内容。END截断');
  await finish(id);
  const j = await (await p).json();
  check(j.choices?.length === 2, `choices 数量 ${j.choices?.length}`);
  check(j.choices?.[0]?.message?.content === '候选内容。', `内容已按 stop 截断：${JSON.stringify(j.choices?.[0]?.message?.content)}`);
  check(j.choices?.[0]?.logprobs?.content?.length > 0, 'logprobs.content 非空');
  check(typeof j.choices?.[0]?.logprobs?.content?.[0]?.logprob === 'number', 'logprob 是数字');
  check(Array.isArray(j.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs), 'top_logprobs 是数组');
  check(j.usage?.completion_tokens > 0, `usage.completion_tokens=${j.usage?.completion_tokens}`);
}

async function tAnthropicStrict() {
  head('7. Anthropic 头校验 + 模型单查 + stop_sequences');
  const noVer = await fetch(BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', max_tokens: 16, messages: [{ role: 'user', content: 'x' }] }),
  });
  const nj = await noVer.json();
  check(noVer.status === 400 && nj.error?.type === 'invalid_request_error', '缺 anthropic-version 返回 400');

  const noMax = await fetch(BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'x' }] }),
  });
  check(noMax.status === 400, '缺 max_tokens 返回 400');

  const one = await (
    await fetch(BASE + '/v1/models/deepseek-chat', { headers: { 'anthropic-version': '2023-06-01' } })
  ).json();
  check(one.type === 'model' && one.display_name, `模型单查 -> ${one.display_name}`);

  const before = await pendingIds();
  const p = fetch(BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      max_tokens: 128,
      stream: true,
      stop_sequences: ['STOP'],
      messages: [{ role: 'user', content: '冒烟测试：停止序列' }],
    }),
  });
  const id = await waitNew(before);
  await feed(id, '答完了。STOP多余部分');
  await finish(id);
  const evs = parseSse(await (await p).text());
  const out = evs.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  check(out === '答完了。', `stop_sequences 生效：${JSON.stringify(out)}`);
}

async function tResponses() {
  head('8. OpenAI /v1/responses · 流式');
  const before = await pendingIds();
  const p = fetch(BASE + '/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: '冒烟测试：responses' }),
  });
  const id = await waitNew(before);
  await feed(id, 'responses 流式内容。');
  await finish(id);
  const evs = parseSse(await (await p).text());
  const types = evs.map((e) => e.type).filter(Boolean);
  check(types[0] === 'response.created', `首个事件 ${types[0]}`);
  check(types.includes('response.output_text.delta'), '有 output_text.delta');
  check(types[types.length - 1] === 'response.completed', `末事件 ${types[types.length - 1]}`);
  const txt = evs.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join('');
  check(txt === 'responses 流式内容。', '文本拼回一致');
  const done = evs.find((e) => e.type === 'response.completed')?.response;
  check(done?.status === 'completed' && done.output?.[0]?.content?.[0]?.type === 'output_text', 'completed 响应结构完整');
  check(done?.usage?.output_tokens > 0, `usage.output_tokens=${done?.usage?.output_tokens}`);
}

async function tDeepseekExtras() {
  head('9. DeepSeek 余额 / FIM / 向量 base64');
  const bal = await (await fetch(BASE + '/user/balance')).json();
  check(bal.is_available === true && bal.balance_infos?.[0]?.currency === 'CNY', 'user/balance 结构正确');

  const before = await pendingIds();
  const p = fetch(BASE + '/beta/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen2.5-coder:7b', prompt: 'func main() {', suffix: '}', max_tokens: 64 }),
  });
  const id = await waitNew(before);
  await feed(id, '\n  println("hi")\n');
  await finish(id);
  const j = await (await p).json();
  check(j.id?.startsWith('fim-'), `FIM 响应 id=${j.id}`);
  check(j.object === 'text_completion' && j.choices?.[0]?.text.includes('println'), 'FIM 返回补全文本');

  const emb = await (
    await fetch(BASE + '/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'hi', encoding_format: 'base64', dimensions: 256 }),
    })
  ).json();
  const b = emb.data?.[0]?.embedding;
  check(typeof b === 'string' && Buffer.from(b, 'base64').length === 256 * 4, 'base64 向量长度 = dim*4');
}

async function tAuth() {
  head('10. 密钥鉴权 / 配额 / 模型白名单');
  const created = await panel('/keys', {
    name: 'smoke-key',
    models: ['deepseek-chat'],
    rpm: 0,
    quota_tokens: 0,
  });
  const k = created.json.key;
  check(/^sk-[0-9a-f]{48}$/.test(k?.key || ''), '新建密钥成功（新格式不带 -oh-）');

  const prev = (await panel('/state')).json.server?.authMode || 'optional';

  await panel('/config', { server: { authMode: 'strict' } });
  const noKey = await fetch(BASE + '/v1/models');
  check(noKey.status === 401, '严格模式无 key -> 401');
  const badKey = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer sk-nope' } });
  check(badKey.status === 401, '严格模式错误 key -> 401');
  const goodKey = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer ' + k.key } });
  check(goodKey.status === 200, '正确 key -> 200');

  const denied = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + k.key },
    body: JSON.stringify({ model: 'qwen2.5:14b', messages: [{ role: 'user', content: 'x' }] }),
  });
  check(denied.status === 404, '模型白名单外 -> 404');

  const anth = await fetch(BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', max_tokens: 8, messages: [] }),
  });
  const aj = await anth.json();
  check(anth.status === 401 && aj.error?.type === 'authentication_error', 'Anthropic 错误体是 Anthropic 格式');

  await panel('/config', { server: { authMode: prev } });

  const del = await fetch(BASE + '/panel/api/keys/' + encodeURIComponent(k.id), {
    method: 'DELETE',
    headers: { cookie },
  });
  check(del.ok, '删除密钥成功');
  const after = await panel('/keys');
  check(!(after.json.keys || []).some((x) => x.id === k.id), '密钥已从列表移除');
}

async function tMeta2() {
  head('11. 补齐的元信息端点');
  const mod = await (
    await fetch(BASE + '/v1/moderations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello' }),
    })
  ).json();
  check(mod.results?.[0]?.categories?.harassment === false, 'moderations 分类字段齐全');

  const one = await (await fetch(BASE + '/v1/models/deepseek-chat')).json();
  check(one.id === 'deepseek-chat' && one.object === 'model', 'OpenAI 模型单查');

  const show = await (
    await fetch(BASE + '/api/show', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', verbose: true }),
    })
  ).json();
  check(Array.isArray(show.tensors) && show.capabilities?.length, 'show verbose 带 tensors 与 capabilities');

  const ps = await (await fetch(BASE + '/api/ps')).json();
  check(Array.isArray(ps.models), '/api/ps 结构正确');

  const legacy = await (
    await fetch(BASE + '/api/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', prompt: 'hi' }),
    })
  ).json();
  check(Array.isArray(legacy.embedding) && legacy.embedding.length === 1024, '/api/embeddings 兼容端点');
}

async function tPublicPort() {
  head('12. 公开 API 端口（仅 API · 强制密钥）');
  const st = await (await fetch(BASE + '/panel/api/state?t=' + TOKEN)).json();
  const pubPort = st.server && st.server.publicPort;
  if (!pubPort) {
    console.log(`  ${C.d}未启用 publicPort，跳过${C.x}`);
    return;
  }
  const base = BASE.replace(/:(\d+)$/, ':' + pubPort);
  const created = await panel('/keys', { name: 'smoke-pub', models: [], rpm: 0 });
  const key = created.json.key?.key;
  check(/^sk-[0-9a-f]{48}$/.test(key || ''), '为公开端口新建密钥');

  const noKey = await fetch(base + '/v1/models');
  check(noKey.status === 401, `不带密钥 → 401（实际 ${noKey.status}）`);

  const badKey = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer sk-nope-1234' } });
  check(badKey.status === 401, `错误密钥 → 401（实际 ${badKey.status}）`);

  const okKey = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + key } });
  check(okKey.status === 200, `正确密钥 → 200（实际 ${okKey.status}）`);

  const panelRes = await fetch(base + '/panel/');
  check(panelRes.status === 404, `面板不在公开端口（实际 ${panelRes.status}）`);

  const chat = await fetch(base + '/chat');
  check(chat.status === 404, `聊天页不在公开端口（实际 ${chat.status}）`);

  const tags = await fetch(base + '/api/tags', { headers: { authorization: 'Bearer ' + key } });
  check(tags.status === 200, `Ollama 协议在公开端口可用（实际 ${tags.status}）`);

  // /chat/completions 是 DeepSeek 兼容路径，不能被聊天页前缀 /chat/ 误伤
  const ds = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'x' }] }),
  });
  const dsj = await ds.json().catch(() => ({}));
  const dsMsg = dsj.error?.message || '';
  check(!dsMsg.includes('model API only'), `DeepSeek 路径 /chat/completions 未被拦（${dsMsg.slice(0, 40)}）`);

  await fetch(BASE + '/panel/api/keys/' + encodeURIComponent(created.json.key.id), {
    method: 'DELETE',
    headers: { cookie },
  });
}

/* -------------------------------- 主流程 -------------------------------- */

(async () => {
  console.log(`${C.d}OpenHuman 冒烟测试 · ${BASE}${C.x}`);
  await login();
  console.log(`  ${C.d}面板登录成功${C.x}`);
  await tMeta();
  await tOllamaStream();
  await tOpenaiStream();
  await tOpenaiSync();
  await tAnthropic();
  await tOllamaGenerate();
  await tOpenaiN();
  await tAnthropicStrict();
  await tResponses();
  await tDeepseekExtras();
  await tAuth();
  await tMeta2();
  await tPublicPort();
  console.log(failures === 0 ? `\n${C.g}全部通过${C.x}` : `\n${C.r}${failures} 项失败${C.x}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error(C.r + '测试中断: ' + e.message + C.x);
  process.exit(1);
});
