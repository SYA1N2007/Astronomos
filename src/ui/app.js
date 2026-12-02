'use strict';

/**
 * TUI 主控：把 Agent 事件 → 状态 → layout.render() → stdout。
 *
 * 渲染策略：
 *   - 整帧重绘（alt screen 内光标归位 + 一次性写出），避免增量更新的残影
 *   - 16ms 节流合并高频 delta，防止每个 token 都触发一次全量重绘
 *   - 关闭自动换行（?7l），防止宽度算错时把界面顶乱
 */

const readline = require('readline');
const A = require('./ansi');
const { render } = require('./layout');
const { LineEditor } = require('./input');
const { resolveTheme, listThemes } = require('./theme');

const FRAME_MS = 16;
const SPINNER_MS = 90;

class App {
  constructor({ agent, theme, header = {} }) {
    this.agent = agent;
    this.theme = resolveTheme(theme);
    this.header = header;

    this.state = {
      theme: this.theme,
      header: { title: 'astronomos', model: header.model, cwd: header.cwd },
      blocks: [],
      input: { value: '', cursor: 0 },
      status: { left: '', right: '' },
      scroll: 0,
      frame: 0,
    };

    this.editor = new LineEditor();
    this.stickToBottom = true;
    this.dirty = false;
    this.renderTimer = null;
    this.spinnerTimer = null;
    this.busy = false;
    this.currentAssistant = null;
    this.toolBlocks = new Map();
    this.startedAt = 0;
    this.tokenChars = 0;
    this.msgCount = 0;
  }

  // ------------------------------------------------------------ 生命周期

  start() {
    const out = process.stdout;

    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();

    out.write(A.screen.altEnter + A.screen.clear + A.screen.hideCursor + '\x1b[?7l');

    process.stdin.on('keypress', this._onKey.bind(this));
    out.on('resize', this._onResize.bind(this));
    process.on('exit', this._cleanup.bind(this));
    process.on('SIGINT', () => this._quit());
    process.on('SIGTERM', () => this._quit());
    process.on('uncaughtException', (err) => {
      this._cleanup();
      console.error('Uncaught:', err);
      process.exit(1);
    });

    this.editor.on('change', () => {
      this.state.input = { value: this.editor.value, cursor: this.editor.cursor };
      this._schedule();
    });
    this.editor.on('submit', (text) => this._onSubmit(text));
    this.editor.on('redraw', () => this._schedule());
    this.editor.on('exit', () => {
      if (this.busy) {
        this.agent.abort();
        this._pushInfo('已发送中断信号');
      } else {
        this._quit();
      }
    });
    this.editor.on('interrupt', () => this._schedule());
    this.editor.on('scroll', (delta) => this._scrollBy(delta));

    this._bindAgent();
    this._welcome();
    this._render();
    this._startSpinner();
  }

  _cleanup() {
    try {
      process.stdout.write(A.reset + '\x1b[?7h' + A.screen.showCursor + A.screen.altExit);
    } catch { /* ignore */ }
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch { /* ignore */ }
  }

  _quit() {
    this._cleanup();
    process.exit(0);
  }

  _onResize() {
    this._schedule();
  }

  // ------------------------------------------------------------ Agent 事件

  _bindAgent() {
    const a = this.agent;

    a.on('iteration', ({ n, max }) => {
      if (n > 1) this._pushInfo(`第 ${n}/${max} 轮`);
    });

    a.on('assistant:start', () => {
      this.busy = true;
      this.startedAt = Date.now();
      this.tokenChars = 0;
      this.currentAssistant = {
        type: 'assistant',
        text: '',
        streaming: true,
      };
      this.state.blocks.push(this.currentAssistant);
      this._stick();
    });

    // 原生调用被拒、降级重试时，清掉第一次尝试已经显示了一半的文本
    a.on('assistant:rewrite', () => {
      if (this.currentAssistant) {
        this.currentAssistant.text = '';
      }
      this.tokenChars = 0;
      this._stick();
      this._schedule();
    });

    a.on('assistant:delta', ({ text }) => {
      if (!this.currentAssistant) return;
      this.currentAssistant.text = text;
      this.tokenChars = text.length;
      this._stick();
      this._schedule();
    });

    a.on('assistant:end', ({ text, hasToolCalls }) => {
      if (this.currentAssistant) {
        this.currentAssistant.text = text;
        this.currentAssistant.streaming = false;
        // 纯工具调用轮次，正文为空 → 把空气泡删掉
        if (!text.trim() && hasToolCalls) {
          const idx = this.state.blocks.indexOf(this.currentAssistant);
          if (idx >= 0) this.state.blocks.splice(idx, 1);
        }
      }
      this.currentAssistant = null;
      this._schedule();
    });

    a.on('tool:start', ({ id, name, args }) => {
      const block = {
        type: 'tool',
        id,
        name,
        argsText: compactArgs(args),
        status: 'running',
        duration: null,
        preview: '',
      };
      this.toolBlocks.set(id, block);
      this.state.blocks.push(block);
      this._stick();
      this._schedule();
    });

    a.on('tool:end', ({ id, ok, duration, preview }) => {
      const block = this.toolBlocks.get(id);
      if (block) {
        block.status = ok ? 'ok' : 'err';
        block.duration = duration;
        block.preview = preview || '';
      }
      this._schedule();
    });

    a.on('error', ({ message }) => {
      this._pushError(message);
    });

    a.on('info', ({ text }) => {
      this._pushInfo(text);
    });

    a.on('usage', (usage) => {
      this.lastUsage = usage;
    });

    a.on('done', ({ reason }) => {
      this.busy = false;
      this.msgCount += 1;
      if (reason === 'aborted') this._pushInfo('已中断');
      if (reason === 'max_iterations') this._pushInfo('已达最大迭代次数');
      this._stick();
      this._schedule();
    });
  }

  // ------------------------------------------------------------ 状态操作

  _welcome() {
    this.state.blocks.push({
      type: 'assistant',
      text: [
        '输入指令开始。Agent 会自己读文件、跑命令、验证结果。',
        '',
        '`/help` 看命令　`Ctrl+C` 中断　`PgUp/PgDn` 翻历史',
      ].join('\n'),
      streaming: false,
      label: 'astronomos',
    });
  }

  _pushInfo(text) {
    this.state.blocks.push({ type: 'info', text });
    this._stick();
    this._schedule();
  }

  _pushError(text) {
    this.state.blocks.push({ type: 'error', text });
    this._stick();
    this._schedule();
  }

  _stick() {
    if (this.stickToBottom) this.state.scroll = 0;
  }

  _scrollBy(delta) {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const maxScroll = Math.max(0, this._totalLines() - this._transcriptHeight(rows, cols));
    this.state.scroll = Math.min(maxScroll, Math.max(0, this.state.scroll - delta));
    this.stickToBottom = this.state.scroll === 0;
    this._schedule();
  }

  _transcriptHeight(rows, cols) {
    const inputLines = Math.min(5, Math.max(1, Math.ceil(A.stringWidth(this.editor.value || ' ') / Math.max(1, cols - 3))));
    return Math.max(1, rows - 2 - 1 - inputLines - 1 - 1);
  }

  _totalLines() {
    // 粗略估算，仅用于滚动上限
    return this.state.blocks.reduce((sum, b) => {
      const text = b.text || b.preview || '';
      return sum + 2 + Math.ceil(String(text).length / 60);
    }, 0);
  }

  // ------------------------------------------------------------ 输入处理

  _onKey(str, key) {
    if (!key) return;
    // 滚轮 / 方向键交给编辑器，其余也交给它
    this.editor.handleKey(str, key);
    // PgUp/PgDn 已在编辑器里以 'scroll' 事件抛出
    if (key.name === 'pageup' || key.name === 'pagedown') return;
  }

  async _onSubmit(text) {
    if (text.startsWith('/')) {
      this._runCommand(text);
      return;
    }
    if (this.busy) {
      this._pushInfo('Agent 正在运行，Ctrl+C 可中断');
      return;
    }

    this.state.blocks.push({ type: 'user', text });
    this.msgCount += 1;
    this.state.input = { value: '', cursor: 0 };
    this._stick();
    this._schedule();

    try {
      await this.agent.run(text);
    } catch (err) {
      this._pushError(err.message);
      this.busy = false;
    }
    this._schedule();
  }

  _runCommand(raw) {
    const [cmd, ...rest] = raw.trim().slice(1).split(/\s+/);
    const arg = rest.join(' ');

    switch (cmd) {
      case 'help':
        this._pushInfo('/help  命令列表　/theme [名称]  切换主题　/clear  清屏　/reset  重置上下文　/exit  退出');
        this._pushInfo(`可用主题：${listThemes().join(' / ')}`);
        break;

      case 'theme': {
        if (!arg) {
          this._pushInfo(`当前主题：${this.theme.name}；可用：${listThemes().join(' / ')}`);
          break;
        }
        const next = resolveTheme(arg);
        this.theme = next;
        this.state.theme = next;
        this._pushInfo(`主题切换为 ${next.name}`);
        break;
      }

      case 'clear':
        this.state.blocks.length = 0;
        this.state.scroll = 0;
        this.stickToBottom = true;
        break;

      case 'reset':
        this.agent.reset();
        this._pushInfo('上下文已重置');
        break;

      case 'exit':
      case 'quit':
        this._quit();
        break;

      default:
        this._pushInfo(`未知命令：/${cmd}，输入 /help 查看`);
    }
    this._schedule();
  }

  // ------------------------------------------------------------ 渲染

  _schedule() {
    this.dirty = true;
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      if (this.dirty) {
        this.dirty = false;
        this._render();
      }
    }, FRAME_MS);
  }

  _startSpinner() {
    this.spinnerTimer = setInterval(() => {
      if (!this.busy) return;
      this.state.frame = (this.state.frame + 1) % 1000;
      this._render();
    }, SPINNER_MS);
    if (this.spinnerTimer.unref) this.spinnerTimer.unref();
  }

  _statusText() {
    const parts = [];
    const model = this.header.model || 'llm';
    parts.push(model);

    if (this.busy) {
      const secs = ((Date.now() - this.startedAt) / 1000).toFixed(1);
      const tok = Math.round(this.tokenChars / 4);
      parts.push(`${secs}s`);
      if (tok > 0) parts.push(`~${tok} tok`);
    } else if (this.lastUsage && this.lastUsage.total_tokens) {
      parts.push(`${this.lastUsage.total_tokens} tok`);
    }
    return parts.join(' · ');
  }

  _render() {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;

    this.state.header.model = this.header.model;
    this.state.header.cwd = this.header.cwd;
    this.state.header.right = this.theme.name;

    this.state.status = {
      left: this._statusText(),
      right: this.busy ? 'Ctrl+C 中断' : 'Enter 发送 · /help',
    };

    const { lines, cursor } = render(this.state, cols, rows);

    const buf = A.screen.moveTo(1, 1) + lines.join('\n');
    process.stdout.write(buf);

    if (!this.busy) {
      process.stdout.write(A.screen.showCursor + A.screen.moveTo(cursor.row, cursor.col));
    } else {
      process.stdout.write(A.screen.hideCursor);
    }
  }
}

/** 参数压缩成一行，方便展示 */
function compactArgs(params) {
  if (params == null) return '';
  if (typeof params !== 'object') return String(params).slice(0, 70);

  const preferred = ['path', 'command', 'pattern', 'dir', 'filePath'];
  for (const key of preferred) {
    if (params[key] != null) {
      const extra = key === 'command' && Array.isArray(params.args)
        ? ' ' + params.args.join(' ')
        : '';
      return String(params[key] + extra).slice(0, 70);
    }
  }
  try {
    return JSON.stringify(params).slice(0, 70);
  } catch {
    return '';
  }
}

module.exports = { App };
