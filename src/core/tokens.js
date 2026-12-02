'use strict';

/**
 * Token 估算。
 *
 * 不引入 tiktoken 之类的依赖（那是几 MB 的 WASM/二进制），用分层字符统计做近似：
 *   CJK 汉字/假名/韩文  ≈ 1 token / 字
 *   拉丁字母与数字      ≈ 1 token / 4 字符
 *   其他（标点、符号）  ≈ 1 token / 2 字符
 *
 * 误差大约 ±15%，对"是否该压缩上下文"这种阈值判断足够了。
 * 需要精确计费时应该用真实 tokenizer，但那不该是 agent 循环里的热路径。
 */

const CJK_RANGES = [
  [0x3040, 0x30ff],   // 日文假名
  [0x3400, 0x4dbf],   // CJK 扩展 A
  [0x4e00, 0x9fff],   // CJK 基本区
  [0xac00, 0xd7a3],   // 韩文
  [0xf900, 0xfaff],   // CJK 兼容
  [0x20000, 0x2fa1f], // CJK 扩展 B+
];

function isCJK(cp) {
  for (const [lo, hi] of CJK_RANGES) {
    if (cp >= lo && cp <= hi) return true;
  }
  return false;
}

/**
 * @param {string} text
 * @returns {number} 估算 token 数
 */
function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);

  let cjk = 0;
  let ascii = 0;
  let other = 0;

  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (isCJK(cp)) cjk++;
    else if (cp < 128) ascii++;
    else other++;
  }

  return Math.ceil(cjk + ascii / 4 + other / 2);
}

/** 单条消息的 token（含 role / 结构开销） */
const MESSAGE_OVERHEAD = 4;

/**
 * 估算整个 messages 数组的 token 数。
 * 兼容 content 为字符串或 content parts 数组的情况。
 */
function estimateMessages(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    total += MESSAGE_OVERHEAD;
    const c = m && m.content;
    if (typeof c === 'string') {
      total += estimateTokens(c);
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (typeof part === 'string') total += estimateTokens(part);
        else if (part && typeof part.text === 'string') total += estimateTokens(part.text);
      }
    }
    // tool_calls 里的参数也要算
    if (Array.isArray(m && m.tool_calls)) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc?.function?.name || '');
        total += estimateTokens(tc?.function?.arguments || '');
      }
    }
  }
  return total;
}

module.exports = { estimateTokens, estimateMessages, isCJK, MESSAGE_OVERHEAD };
