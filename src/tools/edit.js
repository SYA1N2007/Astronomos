'use strict';

/**
 * SEARCH/REPLACE 补丁应用。
 *
 * 为什么不用整文件覆写：模型重写整个文件时，容易在无关位置"顺手"改动，
 * 长文件还会被 max_tokens 截断。只给要改的片段，diff 面积小、可校验。
 *
 * 匹配策略（从严到宽，命中即停）：
 *   1. 精确匹配，且必须唯一
 *   2. 忽略行尾空白后唯一匹配
 *   3. 忽略缩进差异后唯一匹配
 *
 * 多处匹配一律报错而不是"改第一处"——猜错位置的代价比失败高得多。
 */

/** 判断文件主要用 CRLF 还是 LF */
function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

function toLF(s) {
  return String(s).replace(/\r\n/g, '\n');
}

function lineNumbersOf(content, needle) {
  const lines = content.split('\n');
  const hits = [];
  const needleLines = needle.split('\n').length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(needle.split('\n')[0])) {
      const slice = lines.slice(i, i + needleLines).join('\n');
      if (slice === needle) hits.push(i + 1);
    }
  }
  return hits;
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

/**
 * 把归一化文本中的匹配位置映射回原文的精确区间。
 *
 * 归一化（去行尾空白 / 去缩进）会改变长度，直接用归一化后的下标切原文，
 * 会把被去掉的空白留在结果里。这里按"行"重新对齐：
 *   1. 在原文中定位归一化匹配覆盖的行范围
 *   2. 在这些行里重新做一次精确的子串定位，拿到真实下标
 *   3. 映射失败就放弃，宁可报 not-found 也不做错误替换
 */
function mapNormalizedIndex(original, normalized, normIdx, normLen) {
  const oLines = original.split('\n');
  const nLines = normalized.split('\n');

  // 归一化后匹配的起止行
  const before = normalized.slice(0, normIdx);
  const matchText = normalized.slice(normIdx, normIdx + normLen);
  const matchParts = matchText.split('\n');
  const startLine = before.split('\n').length - 1;
  // matchText 以 \n 结尾时，split 的最后一项是空串，不代表占用了下一行
  const extraLines = matchText.endsWith('\n') ? matchParts.length - 2 : matchParts.length - 1;
  const endLine = startLine + extraLines;

  if (startLine >= oLines.length || endLine >= oLines.length) return null;

  // 归一化后的首尾行内容，用来在原文对应行里做精确查找
  const nFirst = matchText.split('\n')[0];
  const nLast = matchText.split('\n').slice(-1)[0];
  const oFirst = oLines[startLine];
  const oLast = oLines[endLine];

  // 首行的列偏移：原文行里找归一化首行的位置
  let firstCol = 0;
  if (nFirst) {
    firstCol = oFirst.indexOf(nFirst);
    if (firstCol < 0) return null;
  }

  // 末行的结束列：原文行里归一化末行之后的字符数
  let lastEnd = 0;
  if (nLast) {
    const at = oLast.indexOf(nLast);
    if (at < 0) return null;
    lastEnd = at + nLast.length;
  } else {
    lastEnd = oLast.length;
  }

  // 计算绝对下标
  let start = 0;
  for (let i = 0; i < startLine; i++) start += oLines[i].length + 1;
  start += firstCol;

  let end = 0;
  for (let i = 0; i < endLine; i++) end += oLines[i].length + 1;
  end += lastEnd;

  if (end <= start) return null;
  return { start, end };
}

/** 逐行去掉行尾空白，用于宽松匹配 */
function stripTrailingWs(text) {
  return text.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n');
}

/** 逐行去掉前导缩进，用于更宽松匹配 */
function stripIndent(text) {
  return text.split('\n').map((l) => l.replace(/^[ \t]+/, '')).join('\n');
}

/**
 * 在 content 中定位 search 的实际位置（原始文本里的起止下标）。
 * @returns {{start:number,end:number,strategy:string}|{error:string,hits?:number[]}}
 */
function locate(content, search) {
  // 1) 精确
  const exact = countOccurrences(content, search);
  if (exact === 1) {
    const start = content.indexOf(search);
    return { start, end: start + search.length, strategy: 'exact' };
  }
  if (exact > 1) {
    return { error: 'multiple', hits: lineNumbersOf(content, search) };
  }

  // 2) 忽略行尾空白 —— 必须把归一化文本里的下标映射回原文，
  //    否则原文里被去掉的空白会残留在替换结果中（曾经造成"多出一行空格"的 bug）。
  const cStripped = stripTrailingWs(content);
  const sStripped = stripTrailingWs(search);
  const n2 = countOccurrences(cStripped, sStripped);
  if (n2 === 1) {
    const normIdx = cStripped.indexOf(sStripped);
    const mapped = mapNormalizedIndex(content, cStripped, normIdx, sStripped.length);
    if (mapped) return { ...mapped, strategy: 'trailing-ws' };
  }
  if (n2 > 1) return { error: 'multiple', hits: lineNumbersOf(cStripped, sStripped) };

  // 3) 忽略缩进 —— 同样做下标映射
  const cIndent = stripIndent(cStripped);
  const sIndent = stripIndent(sStripped);
  const n3 = countOccurrences(cIndent, sIndent);
  if (n3 === 1) {
    const normIdx = cIndent.indexOf(sIndent);
    const mapped = mapNormalizedIndex(content, cIndent, normIdx, sIndent.length);
    if (mapped) return { ...mapped, strategy: 'indent' };
  }
  if (n3 > 1) return { error: 'multiple', hits: lineNumbersOf(cIndent, sIndent) };

  return { error: 'not-found' };
}

/** 找到最接近的一行，用于"没找到"时给提示 */
function nearestHint(content, search) {
  const target = stripIndent(stripTrailingWs(search)).split('\n')[0].trim();
  if (!target) return '';
  const lines = content.split('\n');
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // 简单相似度：公共前缀长度
    let p = 0;
    while (p < line.length && p < target.length && line[p] === target[p]) p++;
    if (p > bestScore) { bestScore = p; best = i; }
  }
  if (best >= 0 && bestScore >= 8) {
    return `第 ${best + 1} 行最接近：${lines[best].trim().slice(0, 100)}`;
  }
  return '';
}

/**
 * 应用一组编辑。
 * @param {string} original
 * @param {Array<{search:string, replace:string}>} edits
 * @returns {{ok:boolean, content?:string, applied?:number, error?:string, details?:object}}
 */
function applyEdits(original, edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'edits 不能为空' };
  }

  const eol = detectEol(original);
  let work = toLF(original);
  const applied = [];

  for (let i = 0; i < edits.length; i++) {
    const raw = edits[i] || {};
    const search = toLF(raw.search);
    const replace = toLF(raw.replace ?? '');

    if (!search) {
      return { ok: false, error: `第 ${i + 1} 个编辑缺少 search`, details: { index: i } };
    }
    if (search === replace) {
      return { ok: false, error: `第 ${i + 1} 个编辑 search 与 replace 相同`, details: { index: i } };
    }

    const loc = locate(work, search);

    if (loc.error === 'multiple') {
      return {
        ok: false,
        error: `第 ${i + 1} 个编辑匹配到多处，无法确定改哪里。请把 search 扩到足够唯一。`,
        details: { index: i, hits: loc.hits },
      };
    }
    if (loc.error === 'not-found') {
      const hint = nearestHint(work, search);
      return {
        ok: false,
        error: `第 ${i + 1} 个编辑未找到匹配内容${hint ? '。' + hint : ''}`,
        details: { index: i, hint },
      };
    }

    // 按定位到的区间替换，保证替换的是原文对应片段（可能空白略有差异）
    work = work.slice(0, loc.start) + replace + work.slice(loc.end);
    applied.push({ index: i + 1, strategy: loc.strategy });
  }

  // 还原原文件的换行风格
  const out = eol === '\r\n' ? work.replace(/\n/g, '\r\n') : work;

  return { ok: true, content: out, applied: applied.length, details: { applied, eol } };
}

/** 生成一个粗略的变更摘要，给 UI 显示 */
function summarizeDiff(before, after) {
  const a = toLF(before).split('\n');
  const b = toLF(after).split('\n');
  let added = 0;
  let removed = 0;

  // 简易 LCS 行级 diff（文件不大时够用）
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return { added: Math.max(0, m - n), removed: Math.max(0, n - m), approximate: true };
  }

  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const common = dp[0][0];
  added = m - common;
  removed = n - common;
  return { added, removed };
}

module.exports = { applyEdits, summarizeDiff, detectEol, locate, nearestHint, mapNormalizedIndex };
