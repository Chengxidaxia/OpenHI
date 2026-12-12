'use strict';
const crypto = require('crypto');

/**
 * 确定性伪向量。
 * 真实 embedding 服务对同一段文本永远返回同一向量，语义相近的文本余弦相似度高。
 * 这里用「字符 n-gram + 哈希桶 + 位置加权」构造同性质向量，够客户端做相似度检索。
 */
function hash32(str, seed) {
  const h = crypto.createHash('sha256').update(seed + '|' + str).digest();
  return h.readUInt32BE(0);
}

function embed(text, dim = 1024) {
  const s = String(text || '');
  const v = new Float64Array(dim);
  const grams = [];
  for (let n = 2; n <= 4; n++) {
    for (let i = 0; i + n <= s.length; i++) grams.push(s.slice(i, i + n));
  }
  if (!grams.length) grams.push(s || ' ');
  for (let i = 0; i < grams.length; i++) {
    const g = grams[i];
    const h1 = hash32(g, 'a');
    const h2 = hash32(g, 'b');
    const w = 1 / Math.sqrt(1 + i * 0.02);
    const idx1 = h1 % dim;
    const idx2 = h2 % dim;
    v[idx1] += (h1 & 1 ? 1 : -1) * w;
    v[idx2] += (h2 & 1 ? 1 : -1) * w * 0.6;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  return Array.from(v, (x) => Number((x / norm).toFixed(6)));
}

module.exports = { embed };
