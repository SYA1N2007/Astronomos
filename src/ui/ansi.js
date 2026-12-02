'use strict';

/**
 * 终端底层工具：ANSI 序列、字符宽度、换行、裁剪。
 * 零依赖，纯 CommonJS。
 *
 * 关键点：中文/日文/韩文是双宽字符，占 2 列。所有排版计算
 * 必须用 stringWidth() 而不是 str.length，否则中文界面会错位。
 */

const ESC = '\x1b';

// ---------------------------------------------------------------- 颜色

/** #rrggbb -> 24bit 前景色 */
function fg(hex) {
  const [r, g, b] = parseHex(hex);
  return `${ESC}[38;2;${r};${g};${b}m`;
}

/** #rrggbb -> 24bit 背景色 */
function bg(hex) {
  const [r, g, b] = parseHex(hex);
  return `${ESC}[48;2;${r};${g};${b}m`;
}

function parseHex(hex) {
  if (typeof hex !== 'string') return [255, 255, 255];
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [
    parseInt(full.slice(0, 2), 16) || 0,
    parseInt(full.slice(2, 4), 16) || 0,
    parseInt(full.slice(4, 6), 16) || 0,
  ];
}

const reset = `${ESC}[0m`;
const bold = `${ESC}[1m`;
const dim = `${ESC}[2m`;
const italic = `${ESC}[3m`;
const underline = `${ESC}[4m`;
const inverse = `${ESC}[7m`;
const strike = `${ESC}[9m`;

/** 组合样式：s('#fff', '#000', 'bold') */
function s(color, bgColor, ...styles) {
  const codes = styles.map((name) => ({
    bold, dim, italic, underline, inverse, strike,
  }[name]) || '').join('');
  return (color ? fg(color) : '') + (bgColor ? bg(bgColor) : '') + codes;
}

// ---------------------------------------------------------------- 屏幕

const screen = {
  altEnter: `${ESC}[?1049h`,
  altExit: `${ESC}[?1049l`,
  hideCursor: `${ESC}[?25l`,
  showCursor: `${ESC}[?25h`,
  clear: `${ESC}[2J`,
  clearLine: `${ESC}[2K`,
  home: `${ESC}[H`,
  moveTo: (row, col) => `${ESC}[${row};${col}H`,
  saveCursor: `${ESC}[s`,
  restoreCursor: `${ESC}[u`,
};

// ---------------------------------------------------------------- 字符宽度

const WIDE_RANGES = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff],
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f1e6, 0x1f1ff], [0x1f300, 0x1faff],
  [0x20000, 0x3fffd],
];

const ZERO_WIDTH = [
  [0x0300, 0x036f], [0x200b, 0x200f], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f],
];

function inRanges(cp, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (cp >= ranges[i][0] && cp <= ranges[i][1]) return true;
  }
  return false;
}

function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (inRanges(cp, ZERO_WIDTH)) return 0;
  if (inRanges(cp, WIDE_RANGES)) return 2;
  return 1;
}

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;

function stripAnsi(str) {
  return String(str).replace(ANSI_RE, '');
}

/** 显示宽度（列数） */
function stringWidth(str) {
  const plain = stripAnsi(str);
  let w = 0;
  for (const ch of plain) {
    w += charWidth(ch.codePointAt(0));
  }
  return w;
}

// ---------------------------------------------------------------- 裁剪 / 填充

/** 按显示宽度截断，保留 ANSI 序列 */
function truncate(str, maxWidth) {
  if (maxWidth <= 0) return '';
  if (stringWidth(str) <= maxWidth) return str;

  let out = '';
  let w = 0;
  let i = 0;
  const src = String(str);

  while (i < src.length) {
    if (src[i] === ESC) {
      const m = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(src.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    const cp = src.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(cp);
    if (w + cw > maxWidth - 1) {
      out += '…';
      break;
    }
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + reset;
}

/** 右侧补空格到指定显示宽度 */
function padEnd(str, width, fill = ' ') {
  const w = stringWidth(str);
  if (w >= width) return str;
  return str + fill.repeat(width - w);
}

function padStart(str, width, fill = ' ') {
  const w = stringWidth(str);
  if (w >= width) return str;
  return fill.repeat(width - w) + str;
}

/** 居中（用于 header 之类） */
function center(str, width) {
  const w = stringWidth(str);
  if (w >= width) return str;
  const left = Math.floor((width - w) / 2);
  return ' '.repeat(left) + str;
}

// ---------------------------------------------------------------- 换行

/**
 * 按显示宽度折行。拉丁文尽量在空格处断，CJK 可任意断。
 * @returns {string[]}
 */
function wrapText(text, width) {
  if (width <= 0) return [''];
  const out = [];
  const paragraphs = String(text).replace(/\r\n/g, '\n').split('\n');

  for (const para of paragraphs) {
    if (para === '') { out.push(''); continue; }

    // 切成"词单元"：连续的非 CJK 非空格算一个词，CJK 单字算一个单元
    const units = [];
    let buf = '';
    for (const ch of para) {
      const cp = ch.codePointAt(0);
      const w = charWidth(cp);
      if (ch === ' ') {
        if (buf) { units.push(buf); buf = ''; }
        units.push(' ');
      } else if (w === 2) {
        if (buf) { units.push(buf); buf = ''; }
        units.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) units.push(buf);

    let line = '';
    let lineW = 0;
    for (const unit of units) {
      const uw = stringWidth(unit);

      if (unit === ' ' && line === '') continue; // 行首不留空格

      if (lineW + uw > width) {
        if (line !== '') { out.push(line); line = ''; lineW = 0; }
        // 单个单元比整行还宽（超长单词）→ 硬切
        if (uw > width) {
          let chunk = '';
          let cw = 0;
          for (const ch of unit) {
            const w = charWidth(ch.codePointAt(0));
            if (cw + w > width) { out.push(chunk); chunk = ''; cw = 0; }
            chunk += ch; cw += w;
          }
          line = chunk; lineW = cw;
          continue;
        }
        if (unit === ' ') continue;
      }
      line += unit;
      lineW += uw;
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

module.exports = {
  ESC, fg, bg, s, reset, bold, dim, italic, underline, inverse, strike,
  screen, stripAnsi, stringWidth, charWidth, truncate, padEnd, padStart,
  center, wrapText,
};
