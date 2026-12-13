'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
// 密钥留在服务端，页面只跟 /chat/api 说话
const BASE = location.origin;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STORE_KEY = 'oh_chat_sessions_v1';
const S = {
  convs: [],
  activeId: null,
  models: [],
  model: '',
  streaming: false,
  abort: null,
  attachments: [],   // 待发送附件 { kind, mime, name, data, size }
};

/* ------------------------------ 存储 ------------------------------ */
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const d = JSON.parse(raw);
      S.convs = Array.isArray(d.convs) ? d.convs : [];
      S.model = d.model || '';
    }
  } catch {}
}
function save() {
  const write = () => localStorage.setItem(STORE_KEY, JSON.stringify({ convs: S.convs, model: S.model }));
  try {
    write();
    return;
  } catch {}

  // 附件是 data URL，很容易撑爆 localStorage 的 5MB 配额。
  // 先丢掉历史消息里的附件内容（保留文件名），再试一次。
  let dropped = 0;
  for (const c of S.convs) {
    for (const m of c.msgs) {
      m.blocks = null;
      if (!Array.isArray(m.attachments)) continue;
      for (const a of m.attachments) {
        if (a && a.data) {
          a.data = '';
          a.dropped = true;
          dropped++;
        }
      }
    }
  }
  try {
    write();
    if (dropped) toast('附件过大，历史图片已从本地记录中移除', 'err');
    return;
  } catch {}

  // 仍然存不下：只保留最近 20 个会话
  S.convs = S.convs.slice(0, 20);
  try {
    write();
  } catch {}
}

/** 切换会话时清掉待发送附件，避免串到别的对话里 */
function resetAttach() {
  S.attachments = [];
  if ($('#attachPreview')) renderAttachPreview();
}

function newConv() {
  const c = { id: 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: '新对话', msgs: [] };
  S.convs.unshift(c);
  S.activeId = c.id;
  save();
  renderConvs();
  renderMessages();
  return c;
}
function active() {
  return S.convs.find((c) => c.id === S.activeId) || null;
}
function delConv(id) {
  S.convs = S.convs.filter((c) => c.id !== id);
  if (S.activeId === id) S.activeId = S.convs[0]?.id || null;
  save();
  renderConvs();
  renderMessages();
}

/* ------------------------------ 渲染 ------------------------------ */
function renderConvs() {
  const el = $('#convList');
  if (!S.convs.length) {
    el.innerHTML = '<div style="padding:14px 18px;color:var(--dim);font-size:12px">还没有对话</div>';
    return;
  }
  el.innerHTML = S.convs
    .map(
      (c) => `<div class="conv-item ${c.id === S.activeId ? 'active' : ''}" data-id="${esc(c.id)}">
        <span class="conv-name">${esc(c.title)}</span>
        <button class="conv-del" data-del="${esc(c.id)}" title="删除">×</button>
      </div>`
    )
    .join('');
}

function md(src) {
  // 轻量 Markdown：转义后处理代码块 / 行内代码 / 粗体 / 标题 / 列表，足够日常对话
  let s = esc(src);
  s = s.replace(/```([\s\S]*?)```/g, (_, code) => `<pre style="background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow:auto;font-size:13px"><code>${code}</code></pre>`);
  s = s.replace(/`([^`\n]+)`/g, '<code style="background:var(--panel);padding:1px 5px;border-radius:4px">$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/^### (.*)$/gm, '<h3 style="font-size:15px;margin:12px 0 6px">$1</h3>');
  s = s.replace(/^## (.*)$/gm, '<h2 style="font-size:17px;margin:14px 0 6px">$1</h2>');
  s = s.replace(/^[-*] (.*)$/gm, '• $1');
  return s;
}

/* ------------------------------ 附件 ------------------------------ */
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve({ name: file.name, mime: file.type || '', size: file.size, data: r.result });
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

async function addFiles(fileList, kind) {
  const files = [...fileList];
  if (!files.length) return;
  for (const f of files) {
    const r = await readAsDataURL(f);
    S.attachments.push({
      kind: kind === 'image' || (r.mime || '').startsWith('image/') ? 'image' : 'file',
      mime: r.mime || 'application/octet-stream',
      name: r.name,
      size: r.size,
      data: r.data,
    });
  }
  renderAttachPreview();
}

function renderAttachPreview() {
  const el = $('#attachPreview');
  if (!S.attachments.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = S.attachments
    .map((a, i) => {
      const thumb = a.kind === 'image' ? `<img src="${a.data}" alt="">` : '<span style="font-size:20px">📄</span>';
      const label = a.kind === 'image' ? (a.name || '图片') : a.name;
      return `<div class="attach-chip" data-i="${i}">${thumb}<span class="fname" title="${esc(a.name)}">${esc(label)}</span><button class="rm" title="移除">×</button></div>`;
    })
    .join('');
  $$('.attach-chip .rm', el).forEach((b) =>
    b.addEventListener('click', () => {
      const i = Number(b.closest('.attach-chip').dataset.i);
      S.attachments.splice(i, 1);
      renderAttachPreview();
    })
  );
}

function renderAttachments(list) {
  if (!list || !list.length) return '';
  return `<div class="attachments">${list
    .map((a) => {
      if (!a || !a.data) return '';
      if (a.kind === 'image') {
        return `<span class="att-image"><img src="${a.data}" alt="${esc(a.name || '图片')}" data-zoom="${esc(a.data)}"></span>`;
      }
      return `<a class="att-file" href="${a.data}" download="${esc(a.name || 'file')}" title="${esc(a.name || 'file')}"><span class="fi">📄</span><span>${esc(a.name || 'file')}</span></a>`;
    })
    .join('')}</div>`;
}

function openLightbox(src) {
  const box = document.createElement('div');
  box.className = 'lightbox';
  box.innerHTML = `<img src="${src}" alt="预览">`;
  box.addEventListener('click', () => box.remove());
  document.body.appendChild(box);
}

function renderMessages() {
  const box = $('#messages');
  const c = active();
  if (!c || !c.msgs.length) {
    box.innerHTML = `<div class="welcome" id="welcome">
      <div class="welcome-icon"><svg viewBox="0 0 32 32" width="40" height="40"><rect width="32" height="32" rx="9" fill="#141b26"/><circle cx="16" cy="12.5" r="4.2" fill="#38bdf8"/><path d="M8.5 24c0-4 3.4-6.4 7.5-6.4s7.5 2.4 7.5 6.4" stroke="#38bdf8" stroke-width="2.3" fill="none" stroke-linecap="round"/></svg></div>
      <h1>有什么可以帮你？</h1>
      <p>消息会进入值守队列，由真人从这里作答，回复会像真实模型一样逐字输出。</p>
      <div class="suggest" id="suggest"></div>
    </div>`;
    renderSuggest();
    $('#chatTitle').textContent = '新对话';
    return;
  }
  $('#chatTitle').textContent = c.title;
  box.innerHTML = c.msgs.map((m, i) => msgHtml(m, i)).join('');
  scrollBottom();
}

/** 单条消息的 HTML，全量渲染和流式增量渲染共用 */
function msgHtml(m, idx) {
  const reasoning = m.reasoning
    ? `<details class="reasoning" ${m.streaming ? 'open' : ''}><summary>思考过程</summary><div>${md(m.reasoning)}</div></details>`
    : '';
  const pending = m.pending
    ? '<div class="pending-note"><span class="spin"></span>已送达值守队列，等待真人作答…</div>'
    : md(m.content || '');
  const cursor = m.streaming ? '<span class="cursor"></span>' : '';
  const attachments = renderAttachments(m.attachments);
  return `<div class="msg ${m.role}" data-mid="${idx}">
    <div class="avatar">${m.role === 'user' ? '你' : 'AI'}</div>
    <div class="body">
      <div class="role">${m.role === 'user' ? '你' : esc(m.model || 'OpenHuman')}</div>
      ${reasoning}<div class="content">${pending}${cursor}</div>${attachments}
    </div>
  </div>`;
}

/**
 * 流式输出时只重画最后一条消息。
 * 原来每个 delta 都 renderMessages()，会重建整个列表（含所有历史图片 <img>），
 * 长对话下每来一个字都要重排一遍，明显卡顿。
 */
let patchQueued = false;
function patchLastMessage() {
  if (patchQueued) return;
  patchQueued = true;
  requestAnimationFrame(() => {
    patchQueued = false;
    const c = active();
    if (!c || !c.msgs.length) return;
    const i = c.msgs.length - 1;
    const el = document.querySelector(`.msg[data-mid="${i}"]`);
    if (!el) return renderMessages();
    el.outerHTML = msgHtml(c.msgs[i], i);
    scrollBottom();
  });
}

function renderSuggest() {
  const el = $('#suggest');
  if (!el) return;
  const items = ['帮我分析一段日志', '解释一个技术概念', '写一段示例代码', '翻译并润色这段文字'];
  el.innerHTML = items.map((t) => `<button type="button">${esc(t)}</button>`).join('');
  $$('#suggest button').forEach((b) =>
    b.addEventListener('click', () => {
      $('#input').value = b.textContent;
      $('#input').focus();
    })
  );
}
function scrollBottom() {
  const el = $('#messages');
  el.scrollTop = el.scrollHeight;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 320);
  }, 2600);
}

/* ------------------------------ 模型 ------------------------------ */
async function loadModels() {
  try {
    const r = await fetch(BASE + '/chat/api/models');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.models = (j.data || []).map((m) => m.id);
    const sel = $('#modelSel');
    sel.innerHTML = S.models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    if (S.model && S.models.includes(S.model)) sel.value = S.model;
    S.model = sel.value || S.models[0] || '';
  } catch (e) {
    toast('模型列表加载失败：' + e.message, 'err');
  }
}

/* ------------------------------ 发送 ------------------------------ */
function setStreaming(on) {
  S.streaming = on;
  $('#sendBtn').disabled = on;
  $('#sendBtn').hidden = on;
  $('#stopBtn').hidden = !on;
  $('#input').disabled = false;
}

async function send(text) {
  if (S.streaming || (!text.trim() && !S.attachments.length)) return;
  let c = active();
  if (!c) c = newConv();
  const model = S.model || $('#modelSel').value;
  const atts = S.attachments.slice();
  // 只存 attachments；多模态 blocks 在发送时按 attachments 重建，避免同一份 base64 存两遍
  c.msgs.push({ role: 'user', content: text, attachments: atts });
  const reply = { role: 'assistant', content: '', reasoning: '', model, pending: true, streaming: false };
  c.msgs.push(reply);
  if (c.msgs.length === 2) {
    const seed = text.trim() || (atts[0] && atts[0].name) || '新对话';
    c.title = seed.slice(0, 24).replace(/\s+/g, ' ');
  }
  save();
  renderConvs();
  renderMessages();
  $('#input').value = '';
  S.attachments = [];
  renderAttachPreview();
  autoHeight();

  setStreaming(true);
  const ctrl = new AbortController();
  S.abort = ctrl;

  try {
    const messages = c.msgs
      .filter((m) => !m.pending && !(m.role === 'assistant' && m === reply))
      .map((m) => {
        // 已有原始 blocks（如历史会话）直接复用
        if (Array.isArray(m.blocks)) return { role: m.role, content: m.blocks };
        // 有附件则重建为 OpenAI 多模态 content blocks
        if (Array.isArray(m.attachments) && m.attachments.length) {
          const parts = [{ type: 'text', text: m.content || '' }];
          for (const a of m.attachments) {
            if (!a || !a.data) continue;
            if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: a.data } });
            else parts.push({ type: 'file', file: { filename: a.name || 'file', file_data: a.data } });
          }
          return { role: m.role, content: parts };
        }
        return { role: m.role, content: m.content };
      });
    // 历史附件每轮都会重新上传，超过服务端 24MB 限制前先自行瘦身
    const payload = { model, messages, stream: true, stream_options: { include_usage: true } };
    let body = JSON.stringify(payload);
    const MAX_BODY = 16 * 1024 * 1024;
    if (body.length > MAX_BODY) {
      let trimmed = 0;
      for (let i = 0; i < messages.length - 1 && body.length > MAX_BODY; i++) {
        if (typeof messages[i].content === 'string') continue;
        messages[i] = {
          role: messages[i].role,
          content: messages[i].content
            .map((p) => (p.type === 'text' ? p.text : ''))
            .filter(Boolean)
            .join('\n'),
        };
        trimmed++;
        body = JSON.stringify(payload);
      }
      if (trimmed) toast(`历史附件过多，已省略 ${trimmed} 条早期附件`, 'err');
    }
    if (body.length > MAX_BODY) {
      reply.pending = false;
      reply.content = '⚠ 请求体过大（历史附件累积），请新建对话或减少附件后重试。';
      save();
      renderMessages();
      toast('请求体过大', 'err');
      return;
    }

    const res = await fetch(BASE + '/chat/api/chat', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (!res.ok || !res.body) {
      let msg = 'HTTP ' + res.status;
      try {
        const j = await res.json();
        msg = j?.error?.message || msg;
      } catch {}
      if (res.status === 413) msg = '请求体过大，请减少附件或新建对话';
      throw new Error(msg);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    reply.pending = false;
    reply.streaming = true;
    renderMessages();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw new Error(j.error.message || 'stream error');
        const d = j.choices?.[0]?.delta;
        if (!d) continue;
        if (d.reasoning_content) reply.reasoning = (reply.reasoning || '') + d.reasoning_content;
        if (d.content) reply.content = (reply.content || '') + d.content;
        patchLastMessage();
      }
    }
    reply.streaming = false;
    save();
    renderMessages();
  } catch (e) {
    if (ctrl.signal.aborted) {
      reply.content += reply.content ? '\n\n[已停止]' : '[已停止]';
    } else {
      reply.content += (reply.content ? '\n\n' : '') + '⚠ ' + e.message;
      toast(e.message, 'err');
    }
    reply.pending = false;
    reply.streaming = false;
    save();
    renderMessages();
  } finally {
    S.abort = null;
    setStreaming(false);
    $('#input').focus();
  }
}

function autoHeight() {
  const el = $('#input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 180) + 'px';
}

/* ------------------------------ 事件 ------------------------------ */
function bind() {
  $('#newChatBtn').addEventListener('click', () => { resetAttach(); newConv(); $('#input').focus(); });
  $('#resetBtn').addEventListener('click', () => {
    const c = active();
    if (c && confirm('清空当前对话的消息？')) { c.msgs = []; c.title = '新对话'; save(); renderConvs(); renderMessages(); }
  });
  $('#clearAll').addEventListener('click', (e) => {
    e.preventDefault();
    if (confirm('删除所有对话记录？此操作不可恢复。')) {
      S.convs = []; S.activeId = null; save(); renderConvs(); renderMessages();
    }
  });
  $('#sideToggle').addEventListener('click', () => $('#sidebar').classList.add('collapsed'));
  $('#mobileMenu').addEventListener('click', () => $('#sidebar').classList.remove('collapsed'));

  $('#convList').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); resetAttach(); delConv(del.dataset.del); return; }
    const item = e.target.closest('.conv-item');
    if (item) { resetAttach(); S.activeId = item.dataset.id; save(); renderConvs(); renderMessages(); }
  });

  $('#imgBtn').addEventListener('click', () => $('#imgInput').click());
  $('#fileBtn').addEventListener('click', () => $('#fileInput').click());
  $('#imgInput').addEventListener('change', (e) => {
    addFiles(e.target.files, 'image').catch((err) => toast('读取图片失败：' + err.message, 'err'));
    e.target.value = '';
  });
  $('#fileInput').addEventListener('change', (e) => {
    addFiles(e.target.files, 'file').catch((err) => toast('读取文件失败：' + err.message, 'err'));
    e.target.value = '';
  });
  $('#messages').addEventListener('click', (e) => {
    const z = e.target.closest('[data-zoom]');
    if (z) openLightbox(z.dataset.zoom);
  });

  const input = $('#input');
  input.addEventListener('input', autoHeight);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send(input.value);
    }
  });
  $('#sendBtn').addEventListener('click', () => send(input.value));
  $('#stopBtn').addEventListener('click', () => { if (S.abort) S.abort.abort(); });

  $('#modelSel').addEventListener('change', (e) => { S.model = e.target.value; save(); });
}

async function boot() {
  // 窄屏下侧栏是浮层，默认收起，避免盖住正文；点菜单按钮再展开
  if (window.innerWidth <= 820) $('#sidebar').classList.add('collapsed');
  bind();
  load();
  if (!S.convs.length) newConv();
  else { renderConvs(); renderMessages(); }
  await loadModels();
  $('#input').focus();
}

boot();
