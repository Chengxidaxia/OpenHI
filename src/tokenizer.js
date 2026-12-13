'use strict';

/**
 * 近似 tokenizer。
 * 目标不是精确复现 tiktoken / sentencepiece，而是让 usage 数字、流式 chunk 粒度
 * 与真实服务处在同一量级，客户端看 stats 时不会觉得"这数字不对劲"。
 *
 * 经验系数（GPT-4o / DeepSeek / Llama 混合平均）：
 *   - 汉字 / 假名 / 谚文：1 字 ≈ 1.55 token
 *   - 英文单词：<=4 字符 1 token，<=8 字符 2 token，更长的按 4 字符递进
 *   - 数字：每 3 位 1 token
 *   - 标点 / 符号：1 token
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uf900-\ufaff]/;

const ATOM_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uf900-\ufaff]|[A-Za-z]+(?:'[A-Za-z]+)?|\d+|[ \t]+|\n+|[^\s]/g;

function tokenCost(atom) {
  if (!atom) return 0;
  if (CJK.test(atom)) return 1.55;
  if (/^[ \t]+$/.test(atom)) return atom.length >= 4 ? 1 : 0.28;
  if (/^\n+$/.test(atom)) return 1;
  if (/^\d+$/.test(atom)) return Math.max(1, Math.ceil(atom.length / 3));
  if (/^[A-Za-z]/.test(atom)) {
    if (atom.length <= 4) return 1;
    return Math.ceil(atom.length / 4);
  }
  return 1;
}

/** 估算一段文本的 token 数（向上取整） */
function count(text) {
  if (!text) return 0;
  const s = String(text);
  let acc = 0;
  ATOM_RE.lastIndex = 0;
  let m;
  while ((m = ATOM_RE.exec(s))) acc += tokenCost(m[0]);
  return Math.max(0, Math.round(acc));
}

/** 把 messages / tools 一起折算成 prompt token（含每轮 role 开销） */
function countPrompt(messages = [], tools = [], extra = '') {
  let n = 3; // 模板固定开销
  for (const msg of messages) {
    n += 4; // <|role|> 分隔符
    const content = msg && msg.content;
    if (typeof content === 'string') n += count(content);
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part) continue;
        if (typeof part === 'string') n += count(part);
        else if (part.type === 'text') n += count(part.text || '');
        else if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') n += 780; // 图像折算
        else if ((part.type === 'file' || part.type === 'input_file') && (part.file?.file_data || part.data)) {
          // 文件按内容量级折算：base64 太长，按 4 字符 ≈ 1 token 粗估，封顶避免异常大文件
          const d = part.file?.file_data || part.file?.data || part.data || '';
          n += Math.min(4096, Math.ceil(String(d).length / 4));
        } else if (part.text) n += count(part.text);
      }
    }
    // 协议层归一化后可能把 blocks 收进 attachments（content 已是纯文本）
    if (msg && Array.isArray(msg.attachments)) {
      for (const a of msg.attachments) {
        if (!a || !a.data) continue;
        if (a.kind === 'image') n += 780;
        else n += Math.min(4096, Math.ceil(String(a.data).length / 4));
      }
    }
    if (msg && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        n += 6 + count(tc?.function?.name || tc?.name || '') + count(tc?.function?.arguments || '');
      }
    }
    if (msg && msg.role === 'tool') n += 3;
  }
  if (Array.isArray(tools) && tools.length) {
    n += count(JSON.stringify(tools));
  }
  if (extra) n += count(extra);
  return n;
}

/**
 * 把文本切成"原子"序列（token 边界近似），供流式切块使用。
 * 返回 [{ text, tokens }]
 */
function atoms(text) {
  const s = String(text || '');
  const out = [];
  ATOM_RE.lastIndex = 0;
  let m;
  while ((m = ATOM_RE.exec(s))) {
    out.push({ text: m[0], tokens: tokenCost(m[0]) });
  }
  return out;
}

const SENTENCE_END = /[。！？!?…\n]|[.]\s|\.$/;
const CLAUSE_END = /[，,、；;：:—]/;

/**
 * 拟真切块：把待输出缓冲切成若干 (chunk, weight) 片段。
 * 真实模型一次吐 1~3 个 token，遇到标点后往往一顿。这里把原子按 1~3 个随机合并。
 */
function chunkify(text) {
  const list = atoms(text);
  const chunks = [];
  let i = 0;
  while (i < list.length) {
    let take = 1;
    const r = Math.random();
    if (r > 0.78) take = 3;
    else if (r > 0.42) take = 2;

    // 不要在句子边界中间硬拼太多
    const head = list[i];
    if (head.text && SENTENCE_END.test(head.text)) take = 1;
    else if (head.text && CLAUSE_END.test(head.text)) take = 1;

    const slice = list.slice(i, i + take);
    i += slice.length;
    const chunk = slice.map((a) => a.text).join('');
    const tokens = slice.reduce((s, a) => s + a.tokens, 0);

    let weight = Math.max(0.55, tokens);
    if (SENTENCE_END.test(chunk)) weight += 1.5;
    else if (CLAUSE_END.test(chunk)) weight += 0.55;

    // 代码/JSON 里的缩进与换行不适合长时间停顿
    const looksCode = /[{}[\]();=<>]/.test(chunk);
    if (looksCode) weight = Math.max(0.5, Math.min(weight, tokens));

    chunks.push({ text: chunk, tokens, weight });
  }
  return chunks;
}

module.exports = { count, countPrompt, atoms, chunkify, tokenCost };
