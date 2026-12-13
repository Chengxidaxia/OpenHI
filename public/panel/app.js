'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const S = {
  pending: [],
  recent: [],
  stats: {},
  models: [],
  sim: null,
  current: null,
  currentId: null,
  channel: 'content',
  sentChars: 0,
  es: null,
  pollTimer: null,
  refreshTimer: null,
  audioCtx: null,
  seen: new Set(),
  token: '',
  firstName: localStorage.getItem('oh_name') || '',
  // 真流式输入：输入即输出，lastSent 记录"已经发给服务端的前缀"
  live: false,
  lastSent: '',
  feedBuf: '',
  feedTimer: null,
  composing: false, // 输入法正在组词，此时编辑器里的拼音还不是最终内容
  sending: false, // 一次发送没回来之前不允许再发，避免连按 Enter 重复入队
  refreshing: false,
};

/* ------------------------------- 小工具 -------------------------------- */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ago = (ts) => {
  const d = Math.max(0, Date.now() - ts);
  if (d < 1000) return '刚刚';
  if (d < 60000) return Math.floor(d / 1000) + 's 前';
  if (d < 3600000) return Math.floor(d / 60000) + 'm 前';
  return Math.floor(d / 3600000) + 'h 前';
};

const dur = (ms) => {
  if (ms == null) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  return Math.floor(ms / 60000) + 'm' + Math.round((ms % 60000) / 1000) + 's';
};

const num = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 320);
  }, 2400);
}

function beep() {
  try {
    if (!S.audioCtx) S.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = S.audioCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(1046, ctx.currentTime);
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.07, ctx.currentTime + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.2);
    o.connect(g);
    g.connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.22);
  } catch {}
}

/* -------------------------------- 主题 --------------------------------- */

function applyTheme(t) {
  const theme = t === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('oh_theme', theme);
  const btn = $('#themeBtn');
  if (btn) {
    btn.textContent = theme === 'light' ? '☾' : '☀';
    btn.title = theme === 'light' ? '切换到深色' : '切换到浅色';
  }
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

/* -------------------------------- 请求 --------------------------------- */

async function api(path, body) {
  const headers = { 'content-type': 'application/json' };
  if (S.token) headers['x-panel-token'] = S.token;
  const r = await fetch('/panel/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) {
    showLogin();
    throw new Error('未登录');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.reason || j.message || 'HTTP ' + r.status);
  return j;
}

async function refreshState() {
  // 轮询 2.5s 一次，慢的时候（带附件的请求）容易叠起来，叠了就跳过这一轮
  if (S.refreshing) return;
  S.refreshing = true;
  try {
    await refreshStateInner();
  } finally {
    S.refreshing = false;
  }
}

async function refreshStateInner() {
  const st = await api('/state');
  S.pending = st.pending || [];
  S.recent = st.recent || [];
  S.stats = st.stats || {};
  S.models = st.models || [];
  S.keys = st.keys || [];
  S.serverCfg = st.server || {};
  S.sim = st.sim || null;
  S.im = st.im || null;
  S.serverPort = st.server?.port || 11434;
  renderQueue();
  renderRecent();
  renderStats();
  renderOps(st.operators || []);

  // 新请求提醒
  for (const p of S.pending) {
    if (p.state === 'queued' && !S.seen.has(p.id)) {
      S.seen.add(p.id);
      if (S.booted) {
        beep();
        toast('新请求 · ' + p.model);
      }
      if (!S.currentId) select(p.id);
    }
  }

  // 没有选中时，优先接管最新到达且无人处理的请求
  if (!S.currentId && S.pending.length) {
    const q = S.pending.filter((p) => p.state === 'queued');
    const target = q.length ? q[q.length - 1] : S.pending[S.pending.length - 1];
    select(target.id);
  }
}

function scheduleRefresh() {
  if (S.refreshTimer) return;
  S.refreshTimer = setTimeout(() => {
    S.refreshTimer = null;
    refreshState().catch(() => {});
  }, 220);
}

/* -------------------------------- 渲染 --------------------------------- */

function renderStats() {
  const s = S.stats || {};
  $('#stTotal').textContent = num(s.total || 0);
  $('#stQueue').textContent = num(S.pending.length);
  $('#stTtft').textContent = s.avgTtft ? dur(s.avgTtft) : '—';
  $('#stHandle').textContent = s.avgHandle ? dur(s.avgHandle) : '—';
  $('#stOut').textContent = num(s.outTokens || 0);
}

function renderOps(ops) {
  const box = $('#ops');
  box.innerHTML = ops
    .slice(0, 4)
    .map((o) => `<div class="op" title="${esc(o.name || '值守员')}">${esc((o.name || '值')[0])}</div>`)
    .join('');
}

function renderQueue() {
  const list = $('#queueList');
  $('#queueCount').textContent = S.pending.length;
  if (!S.pending.length) {
    list.innerHTML =
      '<div class="empty">暂无待答请求<div class="empty-sub">客户端发来的请求会出现在这里</div></div>';
    return;
  }
  list.innerHTML = S.pending
    .map(
      (p) => `
    <div class="q-item ${esc(p.state)} ${p.id === S.currentId ? 'active' : ''}" data-id="${esc(p.id)}">
      <div class="q-top">
        <span class="q-model">${esc(p.model || '')}</span>
        <span class="q-time">${ago(p.createdAt)}</span>
      </div>
      <div class="q-preview">${esc(p.preview || '（无文本内容）')}</div>
      <div class="q-meta">
        <span>${num(p.promptTokens)} tok</span>
        <span>${esc(p.protocol)}</span>
        <span>${p.stream ? 'stream' : 'sync'}</span>
        <span>${p.state}</span>
      </div>
    </div>`
    )
    .join('');
}

function renderRecent() {
  const box = $('#recentList');
  $('#recentCount').textContent = S.recent.length;
  box.innerHTML = S.recent
    .slice(0, 24)
    .map(
      (r) => `
    <div class="r-item" data-id="${esc(r.id)}">
      <span class="r-dot ${r.state === 'failed' ? 'fail' : ''}"></span>
      <span>#${esc(r.id.slice(-6))} ${dur(r.handle || 0)}</span>
      <span class="r-model">${esc(r.model || '')}</span>
    </div>`
    )
    .join('');
}

/* ------------------------------- 选中请求 ------------------------------- */

async function select(id) {
  if (S.currentId === id) return;
  S.currentId = id;
  S.sentChars = 0;
  S.channel = 'content';
  clearEditor();
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.ch === 'content'));
  $('#editor').classList.remove('reasoning-mode');
  renderQueue();
  $('#detailEmpty').hidden = true;
  $('#detail').hidden = false;
  $('#thread').innerHTML = '';
  try {
    await refreshCurrent(true);
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function refreshCurrent(full = false) {
  const id = S.currentId;
  if (!id) return;
  // 非全量刷新只要运行态（输出、状态），不要 prompt —— 附件可能有几 MB
  const d = await api('/requests/' + encodeURIComponent(id) + (full ? '' : '?live=1'));
  // 请求期间用户切到了别的请求：这份数据已经过期，直接丢掉，
  // 否则会把上一条的正文/检查器内容画到当前请求上
  if (S.currentId !== id) return;
  const prev = S.current;
  // 检查器要用 prompt.system，live 响应里没有就沿用上一次的
  if (!d.prompt && prev && prev.prompt) d.prompt = prev.prompt;
  S.current = d;

  if (full) {
    S.sentChars = (d.outText || '').length + (d.outReasoning || '').length;
    renderThread(d);
  }
  renderHead(d);
  renderLive(d);
  renderInspector(d, prev);
}

function renderHead(d) {
  $('#dModel').textContent = d.model || '—';
  $('#dProto').textContent = (d.protocol || '') + (d.endpoint ? ' · ' + d.endpoint : '');
  const badge = $('#dState');
  badge.textContent = d.state;
  badge.className = 'state-badge ' + d.state;

  // 硬锁：服务端按稳定身份（claimedById）判断，同名也不会误判
  const lockedOut = !!(d.claimedById && S.opId && d.claimedById !== S.opId);
  const claim = $('#dClaim');
  if (claim) {
    claim.hidden = !lockedOut;
    claim.textContent = lockedOut ? `已被 ${d.claimedBy || '其他人'} 接管 · 抢管` : '';
    claim.title = lockedOut ? '对方正在作答。抢管会拿走所有权，对方的输入会被拒绝' : '';
  }
  const rel = $('#btnRelease');
  if (rel) rel.hidden = !(S.opId && d.claimedById === S.opId && d.state === 'claimed');
  $('#dId').textContent = d.id;
  $('#dTokens').textContent = num(d.promptTokens) + ' prompt tokens';
  $('#dClient').textContent = (d.client || '') + (d.stream ? ' · 流式' : ' · 整包');

  // 思考通道始终可切：模型没声明 thinking 能力时只做弱化提示，不再把 tab 藏起来
  const caps = (S.models.find((m) => m.name === d.model)?.caps) || [];
  const thinkTab = $('#tabs').querySelector('[data-ch="reasoning"]');
  if (thinkTab) {
    const supported = caps.includes('thinking');
    thinkTab.classList.toggle('soft', !supported);
    thinkTab.title = supported
      ? '思考内容走 reasoning_content / thinking 字段'
      : '该模型未声明 thinking 能力，客户端可能忽略思考内容';
  }

  const dead = d.state === 'done' || d.state === 'failed' || d.state === 'aborted' || d.readOnly;
  const lock = dead || lockedOut;
  $('#btnSend').disabled = lock;
  $('#btnSendEnd').disabled = lock;
  $('#btnFinish').disabled = lock || !!d.finishWanted;
  $('#btnAbort').disabled = dead; // 中断是安全阀：被别人锁着也允许强停
  $('#editor').disabled = lock;
  updatePlaceholder();
}

function contentText(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (typeof b === 'string') return b;
        if (!b) return '';
        if (b.type === 'text') return b.text || '';
        if (b.type === 'image') return '［图片］';
        if (b.type === 'image_url') return '［图片］';
        if (b.type === 'tool_result') return typeof b.content === 'string' ? b.content : contentText(b.content);
        return b.text || '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(c);
}

/** 渲染消息附件：图片缩略图（点击放大）、文件下载卡片 */
function renderAttachments(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return `<div class="att-row">${list
    .map((a) => {
      if (!a) return '';
      if (a.truncated) {
        // 超过落库上限的附件只留元数据
        return `<span class="att-item att-file att-cut" title="超过 8MB，内容未落库"><span class="att-file-ico">⚠</span><span class="att-file-meta"><b>${esc(
          a.name || (a.kind === 'image' ? '图片' : 'file')
        )}</b><small>${esc(a.mime || '')}${a.size ? ' · ' + (a.size / 1024 / 1024).toFixed(1) + 'MB' : ''} · 内容未保留</small></span></span>`;
      }
      if (!a.data) return '';
      if (a.kind === 'image') {
        const mime = a.mime || 'image/png';
        const sz = a.size != null ? ` · ${(a.size / 1024).toFixed(0)}KB` : '';
        return `<figure class="att-item att-img" title="点击查看大图"><img src="${esc(a.data)}" alt="附件图片" data-zoom="${esc(a.data)}"><figcaption>图片 · ${esc(mime)}${sz}</figcaption></figure>`;
      }
      const sz = a.size != null ? ` · ${(a.size / 1024).toFixed(0)}KB` : '';
      return `<a class="att-item att-file" href="${esc(a.data)}" download="${esc(a.name || 'file')}" title="下载文件"><span class="att-file-ico">📄</span><span class="att-file-meta"><b>${esc(a.name || 'file')}</b><small>${esc(a.mime || 'file')}${sz}</small></span></a>`;
    })
    .join('')}</div>`;
}

function renderThread(d) {
  const p = d.prompt || {};
  const msgs = p.messages || [];
  const tools = p.tools || [];
  const box = $('#thread');
  const parts = [];

  // system 消息逐条显示（可能来自 messages 数组，也可能是顶层 p.system）
  // 顶层 p.system 是 messages 里 system 消息的拼接，两者都在时只显示消息本身，避免重复
  const sysInMessages = msgs.filter((m) => m.role === 'system');
  if (p.system && !sysInMessages.length) {
    parts.push(`
      <div class="msg system">
        <div class="msg-head"><span class="msg-role system">system</span></div>
        <div class="msg-body">${esc(p.system)}</div>
      </div>`);
  }

  for (const m of msgs) {
    const body = contentText(m.content);
    const toolCalls = m.tool_calls || [];
    parts.push(`
      <div class="msg ${esc(m.role)}">
        <div class="msg-head">
          <span class="msg-role ${esc(m.role)}">${esc(m.role)}</span>
          ${m.name ? `<span>${esc(m.name)}</span>` : ''}
          ${m.tool_call_id ? `<span class="mono">${esc(m.tool_call_id)}</span>` : ''}
        </div>
        ${body ? `<div class="msg-body">${esc(body)}</div>` : ''}
        ${renderAttachments(
          m.attachments ||
            (Array.isArray(m.images)
              ? m.images.map((d) => ({ kind: 'image', mime: 'image/png', data: String(d).startsWith('data:') ? d : 'data:image/png;base64,' + d }))
              : null)
        )}
        ${
          toolCalls.length
            ? `<div class="tool-chip-row">${toolCalls
                .map((t) => `<span class="tool-chip">→ ${esc(t.function?.name || t.name || '')}</span>`)
                .join('')}</div>`
            : ''
        }
      </div>`);
  }

  if (tools.length) {
    parts.push(`
      <div class="msg">
        <div class="msg-head"><span class="msg-role">tools</span><span>${tools.length} 个可用工具</span></div>
        <div class="tool-def">${tools
          .map((t) => esc(t.function?.name || t.name || ''))
          .join(' · ')}</div>
      </div>`);
  }

  parts.push('<div id="liveZone"></div>');
  box.innerHTML = parts.join('');
  box.scrollTop = box.scrollHeight;
}

function renderLive(d) {
  const zone = $('#liveZone');
  if (!zone) return;
  const running = d.state !== 'done' && d.state !== 'failed' && d.state !== 'aborted';
  const html = [];

  if (d.outReasoning) {
    html.push(`
      <div class="msg assistant">
        <div class="msg-head"><span class="msg-role assistant">thinking</span><span>${num(
          d.outReasoning.length
        )} 字符</span></div>
        <div class="msg-body" style="border-left:2px solid #a78bfa">${esc(d.outReasoning)}${
      running ? '<span class="caret"></span>' : ''
    }</div>
      </div>`);
  }

  if (d.toolCalls && d.toolCalls.length) {
    html.push(`
      <div class="msg assistant">
        <div class="msg-head"><span class="msg-role tool">tool_calls</span></div>
        <div class="thread-tools">${d.toolCalls
          .map(
            (t) =>
              `<div class="tool-chip" style="display:block;margin-top:4px">${esc(t.name)}(${esc(
                String(t.arguments).slice(0, 300)
              )})</div>`
          )
          .join('')}</div>
      </div>`);
  }

  if (d.outText) {
    html.push(`
      <div class="msg assistant">
        <div class="msg-head"><span class="msg-role assistant">assistant</span><span>${num(
          d.outText.length
        )} 字符 已发出</span></div>
        <div class="msg-body msg-live ${running ? '' : ''}">${esc(d.outText)}${
      running ? '<span class="caret"></span>' : ''
    }</div>
      </div>`);
  } else if (running && d.state === 'queued') {
    html.push(`
      <div class="msg">
        <div class="msg-head"><span class="msg-role">waiting</span></div>
        <div class="msg-body mono" style="color:#64707f">客户端在等首个 token…选中后开始输入即可接管</div>
      </div>`);
  }

  zone.innerHTML = html.join('');

  const buf = Math.max(0, S.sentChars - (d.outText || '').length - (d.outReasoning || '').length);
  $('#bufInfo').textContent = buf > 0 ? `缓冲 ${buf} 字待吐` : '';
  $('#bufInfo').style.color = buf > 0 ? '#fbbf24' : '';
}

function renderInspector(d, prev) {
  const m = S.models.find((x) => x.name === d.model) || {};
  const p = d.prompt || {};
  const opts = p.options || {};
  const tools = p.tools || [];
  const running = d.state !== 'done' && d.state !== 'failed' && d.state !== 'aborted';

  const rows = [
    ['模型', m.name || d.model],
    ['家族', m.family || '—'],
    ['上下文', m.context ? num(m.context) : '—'],
    ['能力', (m.caps || []).join(', ') || '—'],
    ['协议', d.protocol],
    ['端点', d.endpoint],
    ['流式', d.stream ? '是' : '否'],
    ['temperature', opts.temperature ?? '默认'],
    ['max_tokens', opts.max_tokens ?? '默认'],
    ['工具数', String(tools.length)],
    ['密钥', d.keyName || '匿名'],
    ['客户端', d.client || '—'],
    ['TTFT', d.ttft ? dur(d.ttft) : '—'],
    ['已发出', `${num((d.outText || '').length)} 字符`],
    ['已排队', `${num(Math.max(0, S.sentChars - (d.outText || '').length))} 字符`],
  ];

  $('#insp').innerHTML = `
    <div class="insp-sec">
      <h4>运行指标</h4>
      <div class="kv"><span>状态</span><span>${esc(d.state)}</span></div>
      <div class="kv"><span>接管人</span><span>${esc(d.claimedBy || '—')}</span></div>
      ${rows.map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
    </div>
    ${
      m.persona
        ? `<div class="insp-sec"><h4>人格设定</h4><div class="persona">${esc(m.persona)}</div></div>`
        : ''
    }
    ${
      tools.length
        ? `<div class="insp-sec"><h4>工具清单</h4>${tools
            .map(
              (t) =>
                `<div class="kv"><span>${esc(t.function?.name || t.name || '')}</span><span>${esc(
                  (t.function?.description || t.description || '').slice(0, 40)
                )}</span></div>`
            )
            .join('')}</div>`
        : ''
    }
    ${
      p.response_format && p.response_format.type === 'json_object'
        ? `<div class="insp-sec"><h4>输出约束</h4><div class="persona" style="border-left-color:#38bdf8">客户端要求 JSON 对象，回答必须是合法 JSON。</div></div>`
        : ''
    }
    <div class="insp-sec">
      <h4>上下文规模</h4>
      <div class="meter"><i style="width:${Math.min(100, ((d.promptTokens || 0) / (m.context || 32768)) * 100)}%"></i></div>
      <div class="kv"><span>占比</span><span>${(((d.promptTokens || 0) / (m.context || 32768)) * 100).toFixed(1)}%</span></div>
    </div>
    ${
      p.system
        ? `<div class="insp-sec"><h4>System 提示</h4><div class="persona">${esc(p.system)}</div></div>`
        : ''
    }`;
}

/* -------------------------------- 动作 --------------------------------- */

function needCurrent() {
  if (!S.currentId || !S.current) {
    toast('先选一个请求', 'err');
    return false;
  }
  return true;
}

/* ------------------------- 编辑器 / 真流式输入 ------------------------- */

function clearEditor() {
  const ed = $('#editor');
  if (!ed) return;
  ed.value = '';
  ed.style.height = '';
  S.lastSent = '';
  S.feedBuf = '';
  S.composing = false;
  if (S.feedTimer) {
    clearTimeout(S.feedTimer);
    S.feedTimer = null;
  }
}

function insertNewline() {
  const ed = $('#editor');
  if (S.live) {
    // 真流式只允许在末尾追加，否则与已发出的前缀对不上
    ed.value += '\n';
    ed.selectionStart = ed.selectionEnd = ed.value.length;
    return;
  }
  const start = ed.selectionStart ?? ed.value.length;
  const end = ed.selectionEnd ?? start;
  ed.value = ed.value.slice(0, start) + '\n' + ed.value.slice(end);
  ed.selectionStart = ed.selectionEnd = start + 1;
}

function flushFeed() {
  if (S.feedTimer) {
    clearTimeout(S.feedTimer);
    S.feedTimer = null;
  }
  if (!S.feedBuf || !S.currentId) {
    S.feedBuf = '';
    return;
  }
  const text = S.feedBuf;
  S.feedBuf = '';
  S.sentChars += text.length; // 真流式下也要记，否则"缓冲待吐"永远是 0
  const id = S.currentId;
  api(`/requests/${encodeURIComponent(id)}/text`, { delta: text, channel: S.channel }).catch((e) =>
    toast(e.message, 'err')
  );
}

/** 真流式：输入框里的增量直接进队列，不需要手动发送 */
function onLiveInput(e) {
  if (!S.live || !S.currentId) return;
  // 输入法组词期间编辑器里是拼音/候选，不是最终内容，等 compositionend 再算增量
  if (S.composing || (e && e.isComposing)) return;
  const ed = $('#editor');
  const v = ed.value;
  if (!v.startsWith(S.lastSent)) {
    ed.value = S.lastSent;
    ed.selectionStart = ed.selectionEnd = ed.value.length;
    toast('真流式下不能修改已发出的内容', 'err');
    return;
  }
  const delta = v.slice(S.lastSent.length);
  S.lastSent = v;
  if (!delta) return;
  S.feedBuf += delta;
  if (S.feedTimer) clearTimeout(S.feedTimer);
  S.feedTimer = setTimeout(flushFeed, 80);
}

/** 当前请求是否被别的值守人锁着 */
function isLockedOut() {
  const d = S.current;
  return !!(d && d.claimedById && S.opId && d.claimedById !== S.opId);
}

function updatePlaceholder() {
  const ed = $('#editor');
  if (!ed) return;
  if (isLockedOut()) {
    ed.placeholder = `已被 ${S.current.claimedBy || '其他人'} 接管，点上方「抢管」才能继续输入。`;
    return;
  }
  if (S.live) {
    ed.placeholder =
      S.channel === 'reasoning'
        ? '真流式：直接敲字，边打边作为思考输出给客户端。'
        : '真流式：直接敲字，边打边输出给客户端，不需要点发送。';
  } else {
    ed.placeholder =
      S.channel === 'reasoning'
        ? '写思考过程，会以 reasoning_content / thinking 字段先于正文输出。'
        : '在这里写回答。发出去后系统会按模型节奏逐字吐给客户端。';
  }
}

function setLive(on) {
  S.live = !!on;
  localStorage.setItem('oh_live', S.live ? '1' : '0');
  const t = $('#liveToggle');
  if (t) t.checked = S.live;
  const b1 = $('#btnSend');
  const b2 = $('#btnSendEnd');
  if (b1) b1.hidden = S.live;
  if (b2) b2.hidden = S.live;
  updatePlaceholder();
  const ed = $('#editor');
  if (ed) S.lastSent = ed.value;
}

async function send(end = false) {
  if (S.sending) return; // 连按 Enter 时后一次直接丢掉，避免同一段文字重复入队
  if (!S.currentId || !S.current) return toast('先选一个请求', 'err');

  // 真流式：文字早已在流里，这里只做「确认这一段 / 结束输出」
  if (S.live) {
    flushFeed();
    clearEditor();
    if (end) {
      S.sending = true;
      try {
        await finishOut();
      } finally {
        S.sending = false;
      }
    } else {
      toast('已实时送达');
    }
    return;
  }

  const ed = $('#editor');
  const text = ed.value;
  if (!text.trim()) return toast('内容为空', 'err');
  const ch = S.channel;
  const id = S.currentId;
  S.sending = true;
  try {
    await api(`/requests/${encodeURIComponent(id)}/text`, { delta: text, channel: ch });
    S.sentChars += text.length;
    ed.value = '';
    ed.style.height = '';
    if (end) await api(`/requests/${encodeURIComponent(id)}/finish`, { reason: 'stop' });
    refreshCurrent(false).catch(() => {});
    scheduleRefresh();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    S.sending = false;
  }
}

async function finishOut() {
  if (!S.currentId) return;
  try {
    await api(`/requests/${encodeURIComponent(S.currentId)}/finish`, { reason: 'stop' });
    toast('已结束输出，队列内文字会先吐完');
    refreshCurrent(false).catch(() => {});
    scheduleRefresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function abortReq() {
  if (!S.currentId) return;
  if (!confirm('中断后客户端会立刻收到错误，无法恢复。确定？')) return;
  try {
    await api(`/requests/${encodeURIComponent(S.currentId)}/abort`, { message: 'request aborted by operator' });
    toast('已中断');
    refreshCurrent(false).catch(() => {});
    scheduleRefresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function claimReq() {
  if (!S.currentId) return;
  try {
    await api(`/requests/${encodeURIComponent(S.currentId)}/claim`, {});
    toast('已接单');
    refreshCurrent(false).catch(() => {});
    scheduleRefresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function sendTool() {
  if (!S.currentId) return;
  const name = $('#toolName').value.trim();
  const raw = $('#toolArgs').value.trim() || '{}';
  if (!name) return toast('工具名必填', 'err');
  try {
    JSON.parse(raw);
  } catch {
    return toast('参数不是合法 JSON', 'err');
  }
  try {
    await api(`/requests/${encodeURIComponent(S.currentId)}/tool`, { name, arguments: raw });
    $('#toolPanel').hidden = true;
    $('#toolName').value = '';
    $('#toolArgs').value = '';
    toast('工具调用已入队，将在流中输出');
    refreshCurrent(false).catch(() => {});
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* -------------------------------- 登录 --------------------------------- */

function showLogin() {
  $('#loginWrap').hidden = false;
  $('#app').hidden = true;
  if (S.es) {
    S.es.close();
    S.es = null;
  }
  setTimeout(() => $('#tokenInput').focus(), 60);
}

async function doLogin(token, name) {
  const r = await fetch('/panel/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, name }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || '令牌不正确');
  // 令牌只换 HttpOnly cookie，不在 localStorage 里留明文
  if (name) localStorage.setItem('oh_name', name);
  S.firstName = name || S.firstName;
  return j;
}

function start() {
  $('#loginWrap').hidden = true;
  $('#app').hidden = false;
  S.booted = false;
  connect();
  setTimeout(() => {
    S.booted = true;
  }, 1500);
}

/* --------------------------------- SSE --------------------------------- */

function connect() {
  if (S.es) S.es.close();
  const qs = S.token ? '?t=' + encodeURIComponent(S.token) : '';
  const es = new EventSource('/panel/api/stream' + qs);
  S.es = es;

  es.onopen = () => {
    $('#liveDot').className = 'dot-live on';
    $('#liveLabel').textContent = '实时';
  };
  es.onerror = () => {
    $('#liveDot').className = 'dot-live off';
    $('#liveLabel').textContent = '重连中';
  };
  es.onmessage = (e) => {
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    if (ev.kind === 'hello') {
      S.opId = ev.operator || S.opId; // 服务端认的稳定身份，硬锁按它判断
      $('#liveDot').className = 'dot-live on';
      $('#liveLabel').textContent = '实时';
      return;
    }
    if (ev.kind === 'queued' || ev.kind === 'claimed' || ev.kind === 'done' || ev.kind === 'failed' || ev.kind === 'aborted') {
      scheduleRefresh();
      if (S.currentId === ev.requestId && ev.kind !== 'queued') refreshCurrent(false).catch(() => {});
      if (ev.kind === 'done' && S.currentId === ev.requestId) {
        const u = ev.usage;
        toast(`完成 · ${u ? u.completion_tokens + ' tokens' : ''}`);
        setTimeout(() => refreshCurrent(false).catch(() => {}), 300);
      }
    } else if (ev.requestId === S.currentId) {
      if (ev.kind === 'first_token') toast(`首 token ${dur(ev.ttft)}`);
      if (ev.kind === 'tool') toast(`工具输出 · ${ev.name}`);
      refreshCurrent(false).catch(() => {});
    }
  };

  clearInterval(S.pollTimer);
  S.pollTimer = setInterval(() => {
    if (S.currentId && S.current && !['done', 'failed', 'aborted'].includes(S.current.state)) {
      refreshCurrent(false).catch(() => {});
    }
    refreshState().catch(() => {});
  }, 2500);
}

/* -------------------------------- 绑定 --------------------------------- */

function bindEvents() {
  // 点击附件图片放大
  document.addEventListener('click', (e) => {
    const z = e.target.closest('[data-zoom]');
    if (!z) return;
    const box = document.createElement('div');
    box.className = 'lightbox';
    box.innerHTML = `<img src="${z.dataset.zoom}" alt="附件预览">`;
    box.addEventListener('click', () => box.remove());
    document.body.appendChild(box);
  });

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $('#tokenInput').value.trim();
    const name = $('#nameInput').value.trim() || S.firstName;
    try {
      await doLogin(token, name);
      const st = await api('/state').catch(() => null);
      if (!st) return showLogin();
      S.pending = st.pending || [];
      S.recent = st.recent || [];
      S.stats = st.stats || {};
      S.models = st.models || [];
      renderQueue();
      renderRecent();
      renderStats();
      start();
      toast('已进入值守台');
    } catch (err) {
      $('#loginErr').textContent = err.message;
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    await api('/logout', {}).catch(() => {});
    location.reload();
  });

  $('#queueList').addEventListener('click', (e) => {
    const item = e.target.closest('.q-item');
    if (item) select(item.dataset.id);
  });
  $('#recentList').addEventListener('click', (e) => {
    const item = e.target.closest('.r-item');
    if (item) {
      S.currentId = null;
      select(item.dataset.id);
    }
  });

  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    flushFeed(); // 切通道前先把上一段的增量送出去
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    S.channel = t.dataset.ch;
    $('#editor').classList.toggle('reasoning-mode', S.channel === 'reasoning');
    updatePlaceholder();
    // 编辑器里已有的文字已经发到旧通道了，切换后不再重发
    if (S.live) S.lastSent = $('#editor').value;
    $('#editor').focus();
  });

  $('#themeBtn').addEventListener('click', toggleTheme);
  $('#liveToggle').addEventListener('change', (e) => {
    setLive(e.target.checked);
    toast(S.live ? '真流式已开启：输入即输出' : '真流式已关闭：恢复手动发送');
  });

  const ed = $('#editor');
  ed.addEventListener('input', onLiveInput);
  // 输入法：组词结束（上屏）后才把这一段算作增量
  ed.addEventListener('compositionstart', () => {
    S.composing = true;
  });
  ed.addEventListener('compositionend', () => {
    S.composing = false;
    // 某些浏览器在 compositionend 之后才补发 input，这里先算一次，
    // 后面的 input 因为 value 已等于 lastSent，增量是空，不会重复发送
    onLiveInput();
  });

  $('#btnSend').addEventListener('click', () => send(false));
  $('#btnSendEnd').addEventListener('click', () => send(true));
  $('#btnFinish').addEventListener('click', finishOut);
  $('#btnAbort').addEventListener('click', abortReq);

  // 抢管：从别人手里拿走所有权
  $('#dClaim').addEventListener('click', async () => {
    if (!S.currentId) return;
    const who = (S.current && S.current.claimedBy) || '对方';
    if (!confirm(`从 ${who} 手里接管这个请求？对方的后续输入会被拒绝。`)) return;
    try {
      await api(`/requests/${encodeURIComponent(S.currentId)}/takeover`, {});
      toast('已接管');
      await refreshCurrent(false).catch(() => {});
      scheduleRefresh();
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  // 释放：还没开始输出时放手，让别人接
  $('#btnRelease').addEventListener('click', async () => {
    if (!S.currentId) return;
    try {
      await api(`/requests/${encodeURIComponent(S.currentId)}/release`, {});
      toast('已释放，其他人可以接');
      await refreshCurrent(false).catch(() => {});
      scheduleRefresh();
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('#btnTool').addEventListener('click', () => {
    const p = $('#toolPanel');
    p.hidden = !p.hidden;
    if (!p.hidden) $('#toolName').focus();
  });
  $('#toolCancel').addEventListener('click', () => ($('#toolPanel').hidden = true));
  $('#toolSend').addEventListener('click', sendTool);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#toolPanel').hidden) {
        $('#toolPanel').hidden = true;
        return;
      }
      if (!$('#settingsModal').hidden) {
        $('#settingsModal').hidden = true;
        return;
      }
      S.currentId = null;
      S.current = null;
      $('#detail').hidden = true;
      $('#detailEmpty').hidden = false;
      renderQueue();
      return;
    }

    if (e.key !== 'Enter') return;
    const inEditor = e.target === $('#editor');
    const composing = e.isComposing || e.keyCode === 229;
    // 输入法组词时的回车是"选字"，不能当成发送
    if (composing) return;

    // Ctrl/Cmd + Shift + Enter：发送并结束
    if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
      e.preventDefault();
      send(true);
      return;
    }

    // Shift / Ctrl / Cmd + Enter：换行（Shift+Enter 走浏览器默认行为，其余手工插入）
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) {
      if (inEditor && !e.shiftKey) {
        e.preventDefault();
        insertNewline();
      }
      return;
    }

    // 单独 Enter：发送
    if (inEditor && !composing) {
      e.preventDefault();
      send(false);
    }
  });

  // 设置面板
  const modal = $('#settingsModal');
  $('#settingsBtn').addEventListener('click', () => openSettings('sim'));
  $('#setClose').addEventListener('click', () => (modal.hidden = true));
  $('#setSave').addEventListener('click', saveSettings);
  $('#modalTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.mtab');
    if (b) switchPane(b.dataset.pane);
  });
  $('#mNew').addEventListener('click', () => editModel(null));
  $('#mDelete').addEventListener('click', deleteModel);
  $('#mSave').addEventListener('click', () => saveModel());
  $('#kCreate').addEventListener('click', createKey);

  window.addEventListener('beforeunload', () => S.es && S.es.close());
}

/* ------------------------------ 设置面板逻辑 ----------------------------- */

let modalPane = 'sim';
let editingModel = null;
const CAP_OPTIONS = [
  ['completion', '补全'],
  ['tools', '工具调用'],
  ['thinking', '思维链'],
  ['vision', '图像输入'],
];

const bindRange = (slider, label, path) => {
  const el = $(slider);
  const lb = $(label);
  const cur = path.reduce((o, k) => o?.[k], S.sim || {});
  if (typeof cur === 'number') el.value = cur;
  lb.textContent = el.value;
  el.oninput = () => (lb.textContent = el.value);
};

function openSettings(pane) {
  $('#settingsModal').hidden = false;
  switchPane(pane || 'sim');
}

function switchPane(pane) {
  modalPane = pane;
  $$('#modalTabs .mtab').forEach((b) => b.classList.toggle('active', b.dataset.pane === pane));
  $$('#settingsModal .pane').forEach((p) => (p.hidden = p.id !== 'pane-' + pane));
  const actions = $('#settingsModal .modal-actions');
  if (actions) actions.hidden = pane === 'models';
  if (pane === 'sim') {
    bindRange('#sRate', '#vRate', ['rate', 'base']);
    bindRange('#sJitter', '#vJitter', ['rate', 'jitter']);
    bindRange('#sFt', '#vFt', ['firstToken', 'base']);
    bindRange('#sPpt', '#vPpt', ['firstToken', 'perPromptToken']);
    bindRange('#sSent', '#vSent', ['punctuation', 'sentence']);

    const ka = (S.sim && S.sim.keepAlive) || {};
    const on = $('#sKeepAlive');
    if (on) on.checked = ka.enabled !== false;
    const iv = $('#sKa');
    if (iv) {
      iv.value = Math.min(60000, Math.max(3000, Number(ka.interval) || 15000));
      $('#vKa').textContent = iv.value;
      iv.oninput = () => ($('#vKa').textContent = iv.value);
    }
  } else if (pane === 'models') {
    $('#mCaps').innerHTML = CAP_OPTIONS.map(
      ([v, t]) => `<label><input type="checkbox" value="${v}">${t}</label>`
    ).join('');
    renderModelList();
  } else if (pane === 'keys') {
    renderKeyList();
  } else if (pane === 'im') {
    const im = S.im || {};
    $('#tgToken').value = im.telegram?.token || '';
    $('#tgChats').value = (im.telegram?.chatIds || []).join(', ');
    $('#obUrl').value = im.onebot?.url || '';
    $('#obToken').value = im.onebot?.token || '';
    $('#obTarget').value = im.onebot?.target || '';
    $('#wecomHook').value = im.wecom?.webhook || '';
    $('#obHint').textContent = 'http://' + (location.hostname || '127.0.0.1') + (S.serverPort || 11434) + '/im/onebot';
  }
}

async function renderModelList() {
  const r = await api('/models').catch(() => ({ models: [] }));
  const list = r.models || [];
  $('#modelList').innerHTML = list
    .map(
      (m) => `
    <div class="model-row ${editingModel === m.name ? 'sel' : ''} ${m.enabled ? '' : 'off'}" data-name="${esc(m.name)}">
      <span class="mr-name">${esc(m.name)}</span>
      <span class="mr-meta">${esc(m.family)} · ${num(m.context)} · ×${m.rate_mult}${
        m.size ? ' · ' + (m.size / 1e9).toFixed(1) + ' GB' + (m.size_bytes ? '（指定）' : '') : ''
      }</span>
    </div>`
    )
    .join('');
  $('#modelList').onclick = (e) => {
    const row = e.target.closest('.model-row');
    if (row) editModel(list.find((m) => m.name === row.dataset.name) || null);
  };
}

function editModel(m) {
  editingModel = m ? m.name : null;
  $('#mName').value = m ? m.name : '';
  $('#mName').readOnly = !!m;
  $('#mDisplay').value = m ? m.display || '' : '';
  $('#mContext').value = m ? m.context : 32768;
  $('#mRate').value = m ? m.rate_mult : 1;
  $('#mFamily').value = m ? m.family || '' : '';
  $('#mParams').value = m ? m.params || '' : '';
  $('#mQuant').value = m ? m.quant || '' : '';
  // 自定义大小按 GB 回显；没设过就留空，表示按参数量自动推算
  $('#mSize').value = m && m.size_bytes ? (m.size_bytes / 1e9).toFixed(2) : '';
  $('#mSize').placeholder = m && m.size ? `自动（当前 ${(m.size / 1e9).toFixed(2)} GB）` : '文件大小 GB（空 = 自动推算）';
  const hint = $('#mMetaHint');
  if (hint) {
    hint.textContent = m
      ? `自动大小按「参数量 × 量化位数」推算，当前 ${m.size ? (m.size / 1e9).toFixed(2) : '?'} GB；改参数量或量化后会重算。`
      : '';
  }
  $('#mPersona').value = m ? m.persona || '' : '';
  const caps = m ? m.caps || [] : ['completion'];
  $$('#mCaps input').forEach((c) => (c.checked = caps.includes(c.value)));
  $$('#modelList .model-row').forEach((r) => r.classList.toggle('sel', r.dataset.name === editingModel));
}

async function saveModel() {
  const name = $('#mName').value.trim();
  if (!name) return toast('模型名必填', 'err');
  const caps = $$('#mCaps input:checked').map((x) => x.value);
  try {
    await api('/models', {
      name,
      display: $('#mDisplay').value.trim() || name,
      family: $('#mFamily').value.trim(),
      params: $('#mParams').value.trim(),
      quant: $('#mQuant').value.trim(),
      context: Number($('#mContext').value) || 32768,
      rate_mult: Number($('#mRate').value) || 1,
      size_gb: Number($('#mSize').value) || 0,
      persona: $('#mPersona').value,
      caps: caps.length ? caps : ['completion'],
      enabled: true,
    });
    editingModel = name;
    toast('模型已保存');
    await renderModelList();
    await refreshState();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function deleteModel() {
  if (!editingModel) return toast('先选中一个模型', 'err');
  if (!confirm(`删除模型 ${editingModel}？客户端将不再看到它。`)) return;
  try {
    const r = await fetch('/panel/api/models/' + encodeURIComponent(editingModel), {
      method: 'DELETE',
      headers: S.token ? { 'x-panel-token': S.token } : {},
    });
    if (!r.ok) throw new Error('删除失败');
    toast('已删除');
    editingModel = null;
    editModel(null);
    await renderModelList();
    await refreshState();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function saveSettings() {
  try {
    if (modalPane === 'sim') {
      const patch = {
        rate: { base: +$('#sRate').value, jitter: +$('#sJitter').value },
        firstToken: { base: +$('#sFt').value, perPromptToken: +$('#sPpt').value },
        punctuation: { sentence: +$('#sSent').value },
        keepAlive: { enabled: $('#sKeepAlive').checked, interval: +$('#sKa').value },
      };
      const r = await api('/sim', patch);
      S.sim = r.sim;
      toast('节奏参数已生效');
    } else if (modalPane === 'models') {
      return saveModel();
    } else if (modalPane === 'keys') {
      const server = { authMode: $('#kMode').value, anonRpm: +$('#kAnonRpm').value || 0 };
      await api('/config', { server });
      S.serverCfg = { ...(S.serverCfg || {}), ...server };
      toast('鉴权设置已生效');
    } else {
      const im = {
        telegram: {
          token: $('#tgToken').value.trim(),
          chatIds: $('#tgChats')
            .value.split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        onebot: {
          url: $('#obUrl').value.trim(),
          token: $('#obToken').value.trim(),
          target: $('#obTarget').value.trim(),
        },
        wecom: { webhook: $('#wecomHook').value.trim() },
      };
      im.telegram.enabled = !!im.telegram.token && im.telegram.chatIds.length > 0;
      im.onebot.enabled = !!im.onebot.url && !!im.onebot.target;
      im.wecom.enabled = !!im.wecom.webhook;
      await api('/config', { im });
      S.im = im;
      toast('通道已保存，重启服务后生效');
    }
    $('#settingsModal').hidden = true;
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* --------------------------------- 启动 -------------------------------- */

const dbg = (m) => {
  if (location.search.includes('debug')) console.log('[oh]', m);
};
window.addEventListener('error', (e) => console.error('[oh] error', e.message, e.lineno + ':' + e.colno));
window.addEventListener('unhandledrejection', (e) =>
  console.error('[oh] rejection', e.reason && e.reason.message ? e.reason.message : e.reason)
);

async function boot() {
  dbg('boot');
  applyTheme(localStorage.getItem('oh_theme') || 'dark');
  setLive(localStorage.getItem('oh_live') === '1');
  bindEvents();
  dbg('bound');

  const search0 = location.search;
  const u = new URL(location.href);
  const urlToken = u.searchParams.get('t');
  if (urlToken) {
    // 启动器带过来的令牌：换成 HttpOnly cookie 后立刻从地址栏抹掉
    try {
      await doLogin(urlToken, S.firstName);
    } catch (e) {
      dbg('login fail: ' + e.message);
    }
    u.searchParams.delete('t');
    history.replaceState(null, '', u.pathname + (u.search || ''));
  }

  dbg('state...');
  try {
    await refreshState();
    dbg('state ok');
  } catch (e) {
    dbg('state fail: ' + e.message);
    // 401 时 api() 已经切到登录页，这里保持不动
    return;
  }
  start();
  dbg('started');
  if (/[?&]settings/.test(search0)) openSettings('sim');
}

boot();

/* ------------------------------ API 密钥 ------------------------------ */

function copyText(t) {
  if (!t) return;
  const ok = () => toast('已复制到剪贴板');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t).then(ok).catch(() => fallbackCopy(t, ok));
  } else {
    fallbackCopy(t, ok);
  }
}

function fallbackCopy(t, done) {
  const ta = document.createElement('textarea');
  ta.value = t;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    toast('复制失败，请手动选中', 'err');
  }
  document.body.removeChild(ta);
}

function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

async function renderKeyList() {
  const r = await api('/keys').catch(() => ({ keys: [] }));
  S.keys = r.keys || [];
  const cfg = S.serverCfg || {};
  $('#kMode').value = cfg.authMode || 'optional';
  $('#kAnonRpm').value = cfg.anonRpm || 0;

  // 公开端口：只出 API，永远强制密钥，不受上面的鉴权模式影响
  const pub = $('#pubHint');
  if (pub) {
    const pp = Number(cfg.publicPort) || 0;
    pub.hidden = !pp;
    if (pp) {
      const host = location.hostname || '127.0.0.1';
      const mainPort = Number(cfg.port) || 11434;
      pub.innerHTML = `公开 API 端口 <code>http://${esc(host)}:${pp}/v1</code> —— 只提供模型 API，
        强制密钥鉴权（不带 key 一律 401），面板与聊天页不在这个端口上。
        上面的「鉴权模式」只影响 ${mainPort}。`;
    }
  }

  if (!S.keys.length) {
    $('#keyList').innerHTML =
      '<div class="muted small" style="padding:12px 2px">还没有密钥。新建一个后，客户端用 <code>Authorization: Bearer &lt;key&gt;</code> 连接。</div>';
    return;
  }

  $('#keyList').innerHTML = S.keys
    .map(
      (k) => `
    <div class="key-row ${k.enabled ? '' : 'off'}" data-id="${esc(k.id)}">
      <div class="kr-main">
        <span class="kr-name">${esc(k.name || '未命名')}</span>
        <code class="kr-key" title="点击复制">${esc(k.key)}</code>
      </div>
      <div class="kr-meta">
        ${k.used_requests || 0} 次 · ${fmtTok(k.used_tokens)} tok${k.rpm ? ' · ' + k.rpm + ' RPM' : ''}${
        k.quota_tokens ? ' · 配额 ' + fmtTok(k.quota_tokens) : ''
      }${k.models?.length ? ' · ' + esc(k.models.join(',')) : ''}
      </div>
      <div class="kr-actions">
        <button class="btn ghost tiny" data-act="copy">复制</button>
        <button class="btn ghost tiny" data-act="toggle">${k.enabled ? '禁用' : '启用'}</button>
        <button class="btn ghost tiny danger" data-act="del">删除</button>
      </div>
    </div>`
    )
    .join('');

  $('#keyList').onclick = async (e) => {
    const row = e.target.closest('.key-row');
    if (!row) return;
    const k = (S.keys || []).find((x) => x.id === row.dataset.id);
    if (!k) return;
    const btn = e.target.closest('button');
    if (!btn) {
      copyText(k.key);
      return;
    }
    const act = btn.dataset.act;
    try {
      if (act === 'copy') {
        copyText(k.key);
        return;
      }
      if (act === 'toggle') {
        await api('/keys/' + encodeURIComponent(k.id), { enabled: !k.enabled });
        toast(k.enabled ? '已禁用' : '已启用');
        await renderKeyList();
        return;
      }
      if (act === 'del') {
        // 不用 confirm 弹窗：第一次点变成「确认删除」，3 秒内再点才真删
        if (!btn.dataset.armed) {
          btn.dataset.armed = '1';
          btn.textContent = '确认删除';
          setTimeout(() => {
            if (btn.isConnected) {
              btn.textContent = '删除';
              delete btn.dataset.armed;
            }
          }, 3000);
          return;
        }
        const res = await fetch('/panel/api/keys/' + encodeURIComponent(k.id), {
          method: 'DELETE',
          headers: S.token ? { 'x-panel-token': S.token } : {},
        });
        if (!res.ok) throw new Error('删除失败');
        toast('已删除');
        await renderKeyList();
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  };
}

async function createKey() {
  const models = $('#kModels')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    const custom = ($('#kCustom')?.value || '').trim();
    const r = await api('/keys', {
      name: $('#kName').value.trim() || '未命名密钥',
      models,
      rpm: +$('#kRpm').value || 0,
      quota_tokens: +$('#kQuota').value || 0,
      key: custom || undefined,
    });
    $('#kName').value = '';
    $('#kRpm').value = '';
    $('#kQuota').value = '';
    $('#kModels').value = '';
    if ($('#kCustom')) $('#kCustom').value = '';
    await renderKeyList();
    if (r.key?.key) copyText(r.key.key);
    toast(custom ? '已用自定义密钥创建' : '已新建密钥');
  } catch (e) {
    toast(e.message, 'err');
  }
}
