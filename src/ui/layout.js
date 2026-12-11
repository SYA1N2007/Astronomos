'use strict';

/**
 * 纯布局渲染器。
 *
 * 设计要点：render() 是纯函数 —— 输入状态 + 终端尺寸，输出「正好 rows 行」的
 * 字符串数组，外加真实光标的行列位置。它不碰 stdout、不读 stdin。
 *
 * 这样做的两个好处：
 *   1. 可以脱离终端做快照测试（见 demo.js）
 *   2. 窗口 resize 只是重新调一次 render，没有增量更新的状态 bug
 */

const A = require('./ansi');
const { renderMarkdown } = require('./markdown');
const { renderPalette } = require('./palette');

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const INDENT = '  ';
const INPUT_MAX_ROWS = 5;

/** 硬折行（按显示宽度切），用于输入框——保证光标位置可精确计算 */
function hardWrap(text, width) {
  const w = Math.max(1, width);
  const out = [];
  let line = '';
  let lineW = 0;
  for (const ch of String(text)) {
    const cw = A.charWidth(ch.codePointAt(0));
    if (lineW + cw > w) { out.push(line); line = ''; lineW = 0; }
    line += ch;
    lineW += cw;
  }
  out.push(line);
  return out.length ? out : [''];
}

function shortArgs(params, max = 60) {
  if (params == null) return '';
  let s;
  try {
    s = typeof params === 'string' ? params : JSON.stringify(params);
  } catch {
    s = String(params);
  }
  if (s === '{}' || s === '') return '';
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s;
}

function formatDuration(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 待发送附件行：贴在输入框正上方 */
function renderAttachments(list, t, width) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const names = list.map((a) => a.path);
  const head = '[附件] ';
  const tail = '   (/drop 清除)';
  const room = Math.max(8, width - head.length - tail.length - 1);
  let body = names.join(' · ');
  if (body.length > room) body = body.slice(0, Math.max(1, room - 1)) + '…';
  return A.fg(t.accent) + head + A.reset
    + A.fg(t.fgStrong) + body + A.reset
    + A.fg(t.faint) + A.dim + tail + A.reset;
}

// ---------------------------------------------------------------- 块渲染

function renderBlock(block, t, width, frame) {
  const out = [];
  const inner = Math.max(8, width - INDENT.length);

  switch (block.type) {
    case 'user': {
      out.push(A.fg(t.user) + A.bold + '▌ ' + 'you' + A.reset);
      for (const line of renderMarkdown(block.text || '', t, inner)) {
        for (const w of A.wrapText(A.stripAnsi(line) ? line : ' ', inner)) {
          out.push(INDENT + w);
        }
      }
      if (Array.isArray(block.attachments) && block.attachments.length) {
        const line = '⊞ ' + block.attachments.join(' · ');
        for (const w of A.wrapText(line, inner)) {
          out.push(INDENT + A.fg(t.accent) + A.dim + w + A.reset);
        }
      }
      break;
    }

    case 'assistant': {
      const label = block.label || 'astronomos';
      const cursorMark = block.streaming
        ? ' ' + A.fg(t.accent) + SPINNER[frame % SPINNER.length] + A.reset
        : '';
      out.push(A.fg(t.agent) + A.bold + '▌ ' + label + A.reset + cursorMark);

      if (!block.text && block.streaming) {
        out.push(INDENT + A.fg(t.muted) + A.dim + 'thinking…' + A.reset);
        break;
      }
      const md = renderMarkdown(block.text || '', t, inner);
      for (const line of md) {
        // 代码行已带样式，不能再 strip；普通行需要按宽度折
        if (A.stringWidth(A.stripAnsi(line)) === 0) { out.push(''); continue; }
        if (A.stripAnsi(line).startsWith('│')) { out.push(INDENT + line); continue; }
        for (const w of A.wrapText(line, inner)) out.push(INDENT + w);
      }

      // 回复内容下方的页脚行：[复制] [撤回] · N tok · cache N
      if (!block.streaming && block.text) {
        const parts = [];
        parts.push(A.fg(t.faint) + A.dim + '[复制]' + A.reset);
        parts.push(A.fg(t.faint) + A.dim + '[撤回]' + A.reset);
        if (block.usage) {
          const u = block.usage;
          const total = u.total_tokens || 0;
          const cached = u.prompt_tokens_details?.cached_tokens || 0;
          if (total > 0) {
            parts.push(A.fg(t.faint) + A.dim + `${total} tok` + A.reset);
            if (cached > 0) {
              parts.push(A.fg(t.faint) + A.dim + `cache ${cached}` + A.reset);
            }
          }
        }
        const footer = parts.join(A.fg(t.faint) + A.dim + ' · ' + A.reset);
        out.push(INDENT + A.fg(t.faint) + A.dim + footer + A.reset);
      }
      break;
    }

    // 折叠分组标题：下面连续的 step / tool / thinking / shell 归属这个 group
    case 'toolgroup': {
      const icon = block.collapsed ? '▶' : '▼';
      out.push(INDENT + A.fg(t.muted) + icon + A.reset
        + ' ' + A.fg(t.fgStrong) + `执行工具 ${block.count} 次` + A.reset);
      break;
    }

    // 模型 API 返回的思考链（DeepSeek reasoning_content 等）。没有就不显示。
    case 'reasoning': {
      const pad = INDENT + '  ';
      const label = block.streaming ? '深度思考 …' : '深度思考';
      out.push(pad + A.fg(t.muted) + '◇ ' + label + A.reset);
      const lines = String(block.text || '').split(/\r?\n/);
      const shown = lines.slice(0, 16);
      for (const line of shown) {
        if (!line.trim()) continue;
        for (const w of A.wrapText('  ' + line, inner - 2)) {
          out.push(pad + A.fg(t.muted) + A.dim + w + A.reset);
        }
      }
      if (lines.length > shown.length) {
        out.push(pad + A.fg(t.faint) + A.dim + `  … 还有 ${lines.length - shown.length} 行` + A.reset);
      }
      break;
    }

    // 模型调用工具前的正文，不是思考链
    case 'thinking': {
      const first = '✓ 模型说明 · ' + String(block.text || '').replace(/\s+/g, ' ');
      const pad = INDENT + '  ';
      for (const w of A.wrapText(first, inner - 2)) {
        out.push(pad + A.fg(t.muted) + A.dim + w + A.reset);
      }
      break;
    }

    // shell 命令单独成一类步骤，显示实际命令串
    case 'shell': {
      const isRun = block.status === 'running';
      const isErr = block.status === 'err';
      const color = isRun ? t.warn : isErr ? t.err : t.ok;
      const icon = isRun ? SPINNER[frame % SPINNER.length] : isErr ? '✖' : '✓';
      const stateLabel = isRun ? '运行中' : isErr ? '失败' : '已运行';
      const dur = block.duration != null ? ' · ' + formatDuration(block.duration) : '';
      const first = icon + ' 终端命令 ' + stateLabel + dur + ' · ' + (block.argsText || '');
      const pad = INDENT + '  ';
      for (const w of A.wrapText(first, inner - 2)) {
        out.push(pad + A.fg(color) + (w.startsWith(icon) ? w : '  ' + w) + A.reset);
      }
      if (!isRun) {
        const raw = String(block.output || block.preview || '');
        const lines = raw.split(/\r?\n/).filter((x) => x.trim()).slice(0, 6);
        for (const line of lines) {
          for (const w of A.wrapText('    ' + line, inner - 2)) {
            out.push(pad + A.fg(t.faint) + A.dim + w + A.reset);
          }
        }
      }
      break;
    }

    case 'tool': {
      const isRun = block.status === 'running';
      const isErr = block.status === 'err';
      const color = isRun ? t.warn : isErr ? t.err : t.ok;
      const icon = isRun ? SPINNER[frame % SPINNER.length] : isErr ? '✖' : '✓';

      const left = A.fg(color) + icon + A.reset + ' '
        + A.fg(t.tool) + block.name + A.reset
        + (block.argsText ? ' ' + A.fg(t.muted) + A.dim + block.argsText + A.reset : '');
      const right = A.fg(color)
        + (isRun ? 'running' : isErr ? 'failed' : formatDuration(block.duration))
        + A.reset;

      const leftW = A.stringWidth(left);
      const rightW = A.stringWidth(right);
      // 末尾留 1 列，避免状态文字贴到终端右边缘
      const pad = block.group ? INDENT + '  ' : INDENT;
      const gap = Math.max(1, width - A.stringWidth(pad) - leftW - rightW - 1);
      out.push(pad + A.truncate(left, width - A.stringWidth(pad) - rightW - gap - 1)
        + ' '.repeat(gap) + right + ' ');

      if (block.preview && !isRun) {
        const p = A.fg(t.muted) + A.dim + '  ' + block.preview + A.reset;
        out.push(pad + A.truncate(p, width - A.stringWidth(pad)));
      }
      break;
    }

    case 'error': {
      const text = '✖ ' + (block.text || 'unknown error');
      for (const w of A.wrapText(text, inner)) {
        out.push(INDENT + A.fg(t.err) + w + A.reset);
      }
      break;
    }

    case 'info': {
      for (const w of A.wrapText('· ' + (block.text || ''), inner)) {
        out.push(INDENT + A.fg(t.muted) + A.dim + w + A.reset);
      }
      break;
    }

    default:
      break;
  }
  return out;
}

// ---------------------------------------------------------------- 主渲染

/**
 * @param {object} state
 * @param {number} cols
 * @param {number} rows
 * @returns {{ lines: string[], cursor: { row: number, col: number } }}
 */
function render(state, cols, rows) {
  const t = state.theme;
  const width = Math.max(20, cols);
  const height = Math.max(8, rows);
  const frame = state.frame || 0;

  // ---- 输入区高度 ----
  const promptW = 3; // " > "
  const inputValue = state.input ? state.input.value : '';
  const inputCursor = state.input ? state.input.cursor : 0;
  const inputLines = hardWrap(inputValue || ' ', Math.max(1, width - promptW));
  const inputHeight = Math.min(Math.max(1, inputLines.length), INPUT_MAX_ROWS);

  // ---- 区域划分 ----
  const statusRow = height;
  const inputStart = height - inputHeight;      // 1-based
  const dividerRow = inputStart - 1;

  // 输入框上方的浮层：斜杠面板（上）+ 待发送附件行（下，贴近输入框）
  // 固定开销：header 1 + 标签栏 1 + 分割线 1 + 输入区分割线 1 + 状态栏 1 = 5
  // 再留 1 行给转写区，所以浮层最多 height - inputHeight - 6 行
  const attachLine = renderAttachments(state.attachments, t, width);
  const overlayBudget = Math.max(0, height - inputHeight - 6);
  const paletteBudget = Math.max(0, overlayBudget - (attachLine ? 1 : 0));

  let paletteLines = [];
  if (state.palette && paletteBudget > 0) {
    // 再压一道 6 行上限：面板再高也不该把对话挤没
    const rows = Math.min(6, Math.max(1, paletteBudget - 1));
    paletteLines = renderPalette(
      state.palette.entries || [],
      state.palette.index || 0,
      t,
      width,
      rows,
    );
    if (paletteLines.length > paletteBudget) paletteLines = paletteLines.slice(0, paletteBudget);
  }
  const overlayLines = paletteLines.concat(attachLine ? [attachLine] : []);

  const transcriptTop = 4;
  const transcriptBottom = dividerRow - 1 - overlayLines.length;
  const transcriptHeight = Math.max(1, transcriptBottom - transcriptTop + 1);

  // ---- 转写区内容 ----
  const blockLines = [];
  const blocks = state.blocks || [];
  let skipGroup = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'toolgroup') {
      skipGroup = b.collapsed ? b.id : null;
    } else {
      // 折叠时跳过属于该组的步骤；遇到非步骤块就退出折叠区
      if (skipGroup !== null && b.group === skipGroup) continue;
      if (b.type !== 'tool' && b.type !== 'thinking' && b.type !== 'shell') skipGroup = null;
    }
    if (i > 0) blockLines.push('');
    const rendered = renderBlock(b, t, width, frame);
    for (const l of rendered) blockLines.push(l);
  }

  // 滚动：scroll = 距离底部的行数
  const maxScroll = Math.max(0, blockLines.length - transcriptHeight);
  const scroll = Math.min(Math.max(0, state.scroll || 0), maxScroll);
  const startIdx = Math.max(0, blockLines.length - transcriptHeight - scroll);
  const visible = blockLines.slice(startIdx, startIdx + transcriptHeight);

  // ---- 组装 ----
  const lines = [];
  const bgFill = (str) => A.bg(t.bg) + A.padEnd(str, width) + A.reset;

  // 1) header
  const h = state.header || {};
  const leftParts = [A.fg(t.accent) + A.bold + (h.title || 'astronomos') + A.reset];
  if (h.model) leftParts.push(A.fg(t.muted) + h.model + A.reset);
  if (h.cwd) leftParts.push(A.fg(t.faint) + h.cwd + A.reset);
  const leftStr = ' ' + leftParts.join(A.fg(t.faint) + '  ·  ' + A.reset);
  const rightStr = (h.right || '') + ' ';
  const gapH = Math.max(1, width - A.stringWidth(leftStr) - A.stringWidth(rightStr));
  lines.push(A.bg(t.panel) + leftStr + ' '.repeat(gapH) + A.fg(t.muted) + rightStr + A.reset);

  // 2) 会话标签栏（固定一行）
  const tabs = h.tabs || [];
  let tabLine = ' ';
  if (tabs.length) {
    for (const tab of tabs) {
      const label = `#${tab.id} ${tab.title}${tab.busy ? ' ⟳' : ''}`;
      const short = A.stringWidth(label) > 20 ? label.slice(0, 19) + '…' : label;
      tabLine += tab.active
        ? A.bg(t.panel) + A.fg(t.accent) + A.bold + ' ' + short + ' ' + A.reset
        : A.fg(t.muted) + ' ' + short + ' ' + A.reset;
    }
  }
  lines.push(A.bg(t.bg) + A.padEnd(A.truncate(tabLine, width), width) + A.reset);

  // 3) header 下分割线
  lines.push(A.fg(t.border) + '─'.repeat(width) + A.reset);

  // 3) 转写区
  for (let i = 0; i < transcriptHeight; i++) {
    const l = visible[i];
    lines.push(l === undefined ? bgFill('') : A.bg(t.bg) + A.padEnd(l, width) + A.reset);
  }

  // 4) 输入区上方的浮层 + 分割线
  for (const l of overlayLines) {
    lines.push(A.bg(t.bg) + A.padEnd(l, width) + A.reset);
  }
  lines.push(A.fg(t.border) + '─'.repeat(width) + A.reset);

  // 5) 输入区
  const cursorRowLocal = (() => {
    // 计算光标落在第几行、第几列
    let idx = 0;
    let row = 0;
    let col = 0;
    for (const ch of inputValue.slice(0, inputCursor)) {
      const cw = A.charWidth(ch.codePointAt(0));
      if (col + cw > width - promptW) { row++; col = 0; }
      col += cw;
      idx++;
    }
    return { row, col };
  })();

  for (let i = 0; i < inputHeight; i++) {
    const text = inputLines[i] || '';
    const isFirst = i === 0;
    const prompt = isFirst ? A.fg(t.accent) + A.bold + ' > ' + A.reset : '   ';
    const body = A.fg(t.fgStrong) + A.padEnd(text, width - promptW) + A.reset;
    lines.push(A.bg(t.panel) + prompt + body + A.reset);
  }

  // 6) 状态栏
  const st = state.status || {};
  const sLeft = ' ' + (st.left || '');
  const sRight = (st.right || '') + ' ';
  const gapS = Math.max(1, width - A.stringWidth(sLeft) - A.stringWidth(sRight));
  lines.push(A.bg(t.panel) + A.fg(t.muted) + sLeft + ' '.repeat(gapS) + sRight + A.reset);

  // ---- 光标绝对位置 ----
  const cursor = {
    row: inputStart + cursorRowLocal.row,
    col: promptW + cursorRowLocal.col + 1,
  };

  return { lines, cursor };
}

module.exports = { render, hardWrap, SPINNER, formatDuration, shortArgs };
