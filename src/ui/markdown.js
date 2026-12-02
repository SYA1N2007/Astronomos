'use strict';

/**
 * 极简 Markdown 渲染器 —— 只为终端对话场景服务。
 * 不做完整解析，只处理实际会出现的东西：
 *   代码围栏、行内代码、粗体、斜体、标题、列表、引用、分割线。
 *
 * 输出：已带 ANSI 样式的行数组（每行宽度不保证，由 layout 再折行）
 */

const A = require('./ansi');

function styleInline(text, t) {
  let out = String(text);

  // 行内代码 `code` —— 先处理，避免内部内容被其他规则改写
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });

  // 粗体 **x**
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, x) => A.bold + A.fg(t.fgStrong) + x + A.reset);
  // 斜体 *x* / _x_
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, (_, pre, x) => pre + A.italic + x + A.reset);

  // 还原行内代码
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => {
    // 不加额外空格：中文行里加空格会出现难看的断档，底色本身就足够区分
    return A.fg(t.accent2) + A.bg(t.codeBg) + codes[Number(i)] + A.reset;
  });

  return out;
}

/**
 * @param {string} text   markdown 原文
 * @param {object} t      主题
 * @param {number} width  可用宽度（用于代码块边框）
 * @returns {string[]}    渲染后的行
 */
function renderMarkdown(text, t, width) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceLang = '';
  let fenceBuf = [];
  let fenceWidth = 0;

  const flushFence = () => {
    if (!fenceBuf.length) return;
    const inner = Math.max(10, Math.min(width - 4, fenceWidth));
    const head = A.fg(t.border) + '│ ' + A.fg(t.muted) + (fenceLang || 'code') + A.reset;
    out.push(head);
    for (const raw of fenceBuf) {
      // 代码不折行，超宽直接截断（折行会破坏缩进语义）
      const body = A.fg(t.code) + A.padEnd(raw.replace(/\t/g, '  '), inner) + A.reset;
      out.push(A.fg(t.border) + '│ ' + A.reset + body);
    }
    out.push(A.fg(t.border) + '│' + A.reset);
    fenceBuf = [];
    fenceWidth = 0;
    fenceLang = '';
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 代码围栏
    const fence = /^\s*(```|~~~)(.*)$/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceLang = fence[2].trim();
      } else {
        inFence = false;
        flushFence();
      }
      continue;
    }
    if (inFence) {
      fenceBuf.push(line);
      fenceWidth = Math.max(fenceWidth, A.stringWidth(line));
      continue;
    }

    // 空行
    if (line.trim() === '') { out.push(''); continue; }

    // 分割线
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push(A.fg(t.faint) + '─'.repeat(Math.max(10, Math.min(width, 40))) + A.reset);
      continue;
    }

    // 标题
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const mark = level <= 2 ? '▌' : '▏';
      const color = level <= 2 ? t.accent : t.fgStrong;
      out.push(A.fg(color) + A.bold + mark + ' ' + A.stripAnsi(styleInline(h[2], t)) + A.reset);
      continue;
    }

    // 引用
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      out.push(A.fg(t.faint) + '┃ ' + A.reset + A.fg(t.muted) + styleInline(q[1], t) + A.reset);
      continue;
    }

    // 无序列表
    const ul = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      const indent = ' '.repeat(Math.min(ul[1].length, 8));
      out.push(indent + A.fg(t.accent) + '• ' + A.reset + styleInline(ul[2], t));
      continue;
    }

    // 有序列表
    const ol = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (ol) {
      const indent = ' '.repeat(Math.min(ol[1].length, 8));
      out.push(indent + A.fg(t.accent) + ol[2] + '. ' + A.reset + styleInline(ol[3], t));
      continue;
    }

    // 普通段落
    out.push(styleInline(line, t));
  }

  // 未闭合的围栏也要输出（流式输出时常见）
  if (inFence) flushFence();

  return out;
}

module.exports = { renderMarkdown, styleInline };
