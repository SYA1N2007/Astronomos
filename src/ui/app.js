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
const { buildEntries, paletteQuery, filterEntries } = require('./palette');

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
    this.lastUsage = null;
    this.contextTokens = 0;
    this.contextBudget = 0;
    this.contextRatio = 0;
    this.compactWarned = false;
    this.lastCompact = null;
    this.attachments = [];   // 待发送附件 { path, content, bytes, truncated }
    this.palette = null;     // 斜杠面板 { entries, index }
    this.paletteDismissed = false;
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
      this._refreshPalette();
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

    a.on('permission', ({ label }) => {
      this._pushInfo(`权限模式：${label}`);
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

    a.on('assistant:end', ({ text, hasToolCalls, usage }) => {
      if (this.currentAssistant) {
        this.currentAssistant.text = text;
        this.currentAssistant.streaming = false;
        this.currentAssistant.usage = usage || null;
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

    a.on('context', ({ tokens, budget, ratio }) => {
      this.contextTokens = tokens;
      this.contextBudget = budget;
      this.contextRatio = ratio;
      // 接近上限时提醒用户，压缩即将发生
      if (ratio >= 0.75 && !this.compactWarned) {
        this.compactWarned = true;
        this._pushInfo(`上下文已用 ${Math.round(ratio * 100)}%，即将自动压缩`);
      }
      if (ratio < 0.5) this.compactWarned = false;
      this._schedule();
    });

    a.on('compaction', ({ before, after, dropped }) => {
      this.compactWarned = false;
      this.lastCompact = `${before}→${after}`;
      this._pushInfo(`上下文已压缩：${before} → ${after} token，合并 ${dropped} 条消息`);
      this._schedule();
    });

    a.on('retry', ({ attempt, delayMs }) => {
      this._pushInfo(`请求失败，${delayMs}ms 后第 ${attempt} 次重试`);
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

  // ------------------------------------------------------------ 斜杠面板

  /** 输入变化时重算面板候选。`/` 开头且未打空格才弹。 */
  _refreshPalette() {
    const q = paletteQuery(this.editor.value);
    if (q === null) {
      this.palette = null;
      this.paletteDismissed = false;
      this.state.palette = null;
      return;
    }
    if (this.paletteDismissed) {
      this.palette = null;
      this.state.palette = null;
      return;
    }
    const entries = filterEntries(buildEntries(this.agent.listSkills()), q);
    this.palette = { entries, index: 0 };
    this.state.palette = { entries, index: 0 };
  }

  /** 面板打开时优先吃掉方向键 / Tab / Enter / Esc */
  _handlePaletteKey(key) {
    const p = this.palette;
    if (!p) return false;

    if (key.name === 'escape') {
      this.palette = null;
      this.state.palette = null;
      this.paletteDismissed = true;   // 本次输入内不再自动弹
      this._schedule();
      return true;
    }
    if (key.name === 'up' || key.name === 'down') {
      if (p.entries.length) {
        const d = key.name === 'up' ? -1 : 1;
        p.index = (p.index + d + p.entries.length) % p.entries.length;
        this.state.palette = { entries: p.entries, index: p.index };
      }
      this._schedule();
      return true;
    }
    if (key.name === 'tab' || key.name === 'return' || key.name === 'enter') {
      this._applyPalette();
      return true;
    }
    return false;
  }

  /** 选中项：命令补全到输入框，技能直接激活 */
  _applyPalette() {
    const p = this.palette;
    if (!p || !p.entries.length) return;
    const entry = p.entries[p.index];
    this.palette = null;
    this.state.palette = null;

    if (entry.kind === 'skill') {
      this.editor.clear();
      this.paletteDismissed = true;
      this.agent.activateSkill(entry.name);
      this._schedule();
      return;
    }

    this.editor.setValue(entry.insert);
    this.paletteDismissed = false;
    this._refreshPalette();
    this._schedule();
  }

  _onKey(str, key) {
    if (!key) return;
    // 面板优先
    if (this.palette && this._handlePaletteKey(key)) return;

    // 不忙且输入为空时，单键快捷操作
    if (!this.busy && this.editor.value === '' && str && str.length === 1) {
      if (str === 'u') { this._undoLast(); return; }
      if (str === 'y') { this._copyLast(); return; }
      if (str === 'm') {
        this.editor.value = '/model ';
        this.editor.cursor = this.editor.value.length;
        this.state.input = { value: this.editor.value, cursor: this.editor.cursor };
        this._schedule();
        return;
      }
    }
    // 滚轮 / 方向键交给编辑器，其余也交给它
    this.editor.handleKey(str, key);
    // PgUp/PgDn 已在编辑器里以 'scroll' 事件抛出
    if (key.name === 'pageup' || key.name === 'pagedown') return;
  }

  /** 撤回最后一条助手消息（连同其工具调用） */
  _undoLast() {
    // 从 blocks 末尾往前找到最后一条 assistant
    for (let i = this.state.blocks.length - 1; i >= 0; i--) {
      if (this.state.blocks[i].type === 'assistant' && !this.state.blocks[i].streaming) {
        const removed = this.state.blocks.splice(i, 1);
        // 同时移除这条 assistant 前面的 tool 块
        for (let j = i - 1; j >= 0 && this.state.blocks[j].type === 'tool'; j--) {
          this.state.blocks.splice(j, 1);
        }
        this._pushInfo(`已撤回：${String(removed[0].text || '').slice(0, 40)}…`);
        this._schedule();
        return;
      }
    }
    this._pushInfo('没有可撤回的消息');
    this._schedule();
  }

  /** 复制最后一条助手消息到剪贴板 */
  _copyLast() {
    for (let i = this.state.blocks.length - 1; i >= 0; i--) {
      if (this.state.blocks[i].type === 'assistant' && !this.state.blocks[i].streaming) {
        const text = this.state.blocks[i].text || '';
        if (!text) { this._pushInfo('没有可复制的内容'); return; }
        this._clipboardWrite(text);
        this._pushInfo('已复制到剪贴板');
        this._schedule();
        return;
      }
    }
    this._pushInfo('没有可复制的内容');
    this._schedule();
  }

  /** 写剪贴板：Windows 用 clip，macOS 用 pbcopy，Linux 用 xclip */
  _clipboardWrite(text) {
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') {
        execSync('clip', { input: text, encoding: 'utf-8' });
      } else if (process.platform === 'darwin') {
          execSync('pbcopy', { input: text, encoding: 'utf-8' });
        } else {
          execSync('xclip -selection clipboard', { input: text, encoding: 'utf-8' });
        }
    } catch {
      this._pushInfo('剪贴板写入失败');
    }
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

    // `@路径` 内联附件：解析失败的原样留在文本里，别把用户的话吃掉
    const inline = this._extractInlineFiles(text);
    const attachments = this.attachments.concat(inline.files);
    const displayText = inline.text || text;

    this.state.blocks.push({
      type: 'user',
      text: displayText,
      attachments: attachments.map((a) => a.path),
    });
    this.msgCount += 1;
    this.attachments = [];
    this.state.attachments = [];
    this.state.input = { value: '', cursor: 0 };
    this._stick();
    this._schedule();

    try {
      await this.agent.run(displayText, { attachments });
    } catch (err) {
      this._pushError(err.message);
      this.busy = false;
    }
    this._schedule();
  }

  /**
   * 从文本里抽出 `@path` 形式的附件。
   * @returns {{text:string, files:Array}}
   */
  _extractInlineFiles(text) {
    const files = [];
    const kept = [];
    for (const token of String(text).split(/(\s+)/)) {
      if (token.length > 1 && token[0] === '@') {
        try {
          files.push(this.agent.attachFile(token.slice(1)));
          continue;
        } catch (err) {
          this._pushInfo(`附件跳过：${token.slice(1)}（${err.message}）`);
        }
      }
      kept.push(token);
    }
    const cleaned = kept.join('').replace(/\s{2,}/g, ' ').trim();
    return { text: cleaned, files };
  }

  _runCommand(raw) {
    const [cmd, ...rest] = raw.trim().slice(1).split(/\s+/);
    const arg = rest.join(' ');

    switch (cmd) {
      case 'help':
        this._pushInfo('/help  命令列表　/model [名称]  切换模型　/theme [名称]  切换主题　/clear  清屏　/reset  重置上下文　/exit  退出');
        this._pushInfo('/access [full|workspace]  权限模式　/add <路径>  添加文件　/files  查看附件　/drop  清空附件');
        this._pushInfo('/skill [名称]  激活技能　/skill add <目录>  从本地安装　/skill rm <名称>  删除');
        this._pushInfo('快捷键：u 撤回　y 复制　m 切换模型');
        this._pushInfo('输入 / 打开面板（搜索命令与技能，↑↓ 选择，Tab 确认）');
        this._pushInfo('输入 @路径 把文件直接带进这条消息');
        this._pushInfo('插件：.astronomos/tools/ 放工具，.astronomos/skills/ 放技能');
        this._pushInfo(`可用主题：${listThemes().join(' / ')}`);
        break;

      case 'access': {
        if (!arg) {
          this.agent.togglePermissionMode();
          break;
        }
        const want = /^(full|all|完全访问|完全)$/i.test(arg) ? 'full'
          : /^(workspace|ws|仅工作区|工作区)$/i.test(arg) ? 'workspace'
            : null;
        if (!want) {
          this._pushInfo('用法：/access [full|workspace]　不带参数则切换');
          break;
        }
        this.agent.setPermissionMode(want);
        break;
      }

      case 'add': {
        if (!arg) {
          this._pushInfo('用法：/add <路径> [更多路径]　也可直接在消息里写 @路径');
          break;
        }
        let added = 0;
        for (const p of arg.split(/\s+/).filter(Boolean)) {
          try {
            const a = this.agent.attachFile(p);
            this.attachments.push(a);
            added += 1;
            const kb = (a.bytes / 1024).toFixed(1);
            this._pushInfo(`已添加 ${a.path}（${kb} KB${a.truncated ? '，已截断' : ''}）`);
          } catch (err) {
            this._pushInfo(`添加失败 ${p}：${err.message}`);
          }
        }
        if (added) this._pushInfo(`共 ${this.attachments.length} 个附件，发送后自动清空`);
        break;
      }

      case 'files': {
        if (!this.attachments.length) {
          this._pushInfo('没有待发送的附件。用 /add <路径> 或消息里写 @路径');
          break;
        }
        this._pushInfo(`待发送附件（${this.attachments.length}）：`);
        for (const a of this.attachments) {
          const kb = (a.bytes / 1024).toFixed(1);
          this._pushInfo(`  ${a.path}　${kb} KB${a.truncated ? '　已截断' : ''}`);
        }
        break;
      }

      case 'drop':
        this.attachments = [];
        this.state.attachments = [];
        this._pushInfo('附件已清空');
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

      case 'model': {
        if (!arg) {
          this._pushInfo(`当前模型：${this.header.model || '未设置'}`);
          this._pushInfo('用法：/model <模型名>');
          break;
        }
        this.header.model = arg;
        this.state.header.model = arg;
        this._pushInfo(`模型切换为 ${arg}`);
        this._schedule();
        break;
      }

      case 'skill': {
        const skills = this.agent.listSkills();
        if (!arg) {
          if (skills.length === 0) {
            this._pushInfo('没有可用技能。在 .astronomos/skills/ 下创建目录和 skill.md');
          } else {
            this._pushInfo('可用技能：');
            for (const s of skills) {
              const tools = s.tools && s.tools.length ? `　[${s.tools.join(', ')}]` : '';
              this._pushInfo(`  ${s.active ? '●' : '○'} ${s.name}${s.description ? ' — ' + s.description : ''}${tools}`);
            }
          }
          this._pushInfo('用法：/skill <名称> 激活　/skill <名称> off 停用');
          this._pushInfo('　　　/skill add <目录> 从本地安装　/skill rm <名称> 删除');
          this._pushInfo('提示：输入 / 打开面板，可直接搜索并选中技能');
          break;
        }

        const parts = arg.split(/\s+/);
        const sub = parts[0].toLowerCase();

        if (sub === 'add') {
          const src = parts.slice(1).join(' ');
          if (!src) { this._pushInfo('用法：/skill add <含 skill.md 的目录>'); break; }
          try {
            this.agent.installSkill(src);
            this._refreshPalette();
          } catch (err) {
            this._pushInfo(`安装失败：${err.message}`);
          }
          break;
        }

        if (sub === 'rm' || sub === 'remove') {
          const name = parts[1];
          if (!name) { this._pushInfo('用法：/skill rm <名称>'); break; }
          try {
            this.agent.removeSkill(name);
            this._refreshPalette();
          } catch (err) {
            this._pushInfo(`删除失败：${err.message}`);
          }
          break;
        }

        if (sub === 'off' || sub === 'deactivate') {
          this._pushInfo('用法：/skill <名称> off 停用特定技能');
          break;
        }

        const name = parts[0];
        const off = parts[1] && parts[1].toLowerCase() === 'off';
        if (off) {
          this.agent.deactivateSkill(name);
        } else {
          this.agent.activateSkill(name);
        }
        this._schedule();
        break;
      }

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
    const t = this.theme;
    const parts = [];
    const model = this.header.model || 'llm';
    parts.push(A.fg(t.muted) + model + A.reset);
    parts.push(A.fg(t.faint) + A.dim + '[m 切换]' + A.reset);

    // 权限模式：完全访问用警示色，别让人忘了自己开的是哪一档
    const mode = this.agent.getPermissionMode ? this.agent.getPermissionMode() : 'workspace';
    if (mode === 'full') {
      parts.push(A.fg(t.warn) + A.bold + '⚠ 完全访问' + A.reset);
    } else {
      parts.push(A.fg(t.faint) + A.dim + '🔒 仅工作区' + A.reset);
    }

    if (this.busy) {
      const secs = ((Date.now() - this.startedAt) / 1000).toFixed(1);
      parts.push(`${secs}s`);
    }
    if (this.contextTokens && this.contextBudget) {
      const pct = Math.round((this.contextTokens / this.contextBudget) * 100);
      const color = this.contextRatio >= 0.75 ? t.warn : t.muted;
      parts.push(A.fg(color) + `ctx ${pct}%` + A.reset);
    }
    if (this.lastCompact) {
      parts.push(A.fg(t.faint) + A.dim + `压缩 ${this.lastCompact}` + A.reset);
    }
    if (this.attachments.length) {
      parts.push(A.fg(t.accent) + `附件 ${this.attachments.length}` + A.reset);
    }
    return parts.join('  ·  ');
  }

  _render() {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;

    this.state.header.model = this.header.model;
    this.state.header.cwd = this.header.cwd;
    this.state.header.right = this.theme.name;
    this.state.attachments = this.attachments;
    this.state.palette = this.palette
      ? { entries: this.palette.entries, index: this.palette.index }
      : null;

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
