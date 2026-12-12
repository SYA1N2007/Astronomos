'use strict';

/**
 * TUI 主控：Agent 事件 → 会话状态 → layout.render() → stdout。
 *
 * 多会话：每个任务一个 Session（独立 Agent / 历史 / abort / 工具策略），
 * 后台会话的事件照常写进自己的 blocks，切回去就能看到完整过程。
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
const {
  buildEntries, paletteQuery, modelPickerQuery, buildModelEntries, filterEntries,
} = require('./palette');
const { Session, createSession } = require('../core/session');

const FRAME_MS = 16;
const SPINNER_MS = 90;

class App {
  constructor({ agent, theme, header = {}, config = {} }) {
    this.theme = resolveTheme(theme);
    this.header = header;
    this.config = config;

    this.state = {
      theme: this.theme,
      header: { title: 'astronomos', model: header.model, cwd: header.cwd, tabs: [] },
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

    // 附件存在每个 Session 里，通过 getter 映射到当前会话
    this.palette = null;     // 斜杠面板 { entries, index }
    this.paletteDismissed = false;

    // 所有会话共享同一份用户级 provider 配置；会话各自记住当前模型
    this.providers = agent.providers;

    // 第一个会话沿用 CLI 传进来的 Agent，保留启动参数与恢复的历史
    const first = new Session({
      id: agent.sessionId || undefined,
      agent,
      baseDir: config.memoryDir || './data',
    });
    this.sessions = [first];
    this.activeId = first.id;

    this._bindAgent(first);
    this._welcome(first);
  }

  // ------------------------------------------------------------ 会话访问

  get active() {
    return this.sessions.find((s) => s.id === this.activeId) || this.sessions[0];
  }

  get agent() { return this.active.agent; }
  get busy() { return this.active.busy; }
  set busy(v) { this.active.busy = v; }
  get attachments() { return this.active.attachments; }
  set attachments(v) { this.active.attachments = v; }

  /** 切到另一个会话。各自的状态都存在 Session 里，不需要搬运。 */
  _activate(session) {
    if (!session) return;
    this.activeId = session.id;
    this.stickToBottom = session.stickToBottom;
    // 每个会话可以用不同模型，切回来要同步标题栏和状态栏
    const info = session.agent.getModelInfo?.();
    if (info) {
      this.header.model = info.model;
      this.state.header.model = info.model;
    }
    this._refreshPalette();
    this._schedule();
  }

  _newSession() {
    const s = createSession(this.config, { providers: this.providers });
    // CLI 没有弹窗能力：ask 档一律拒绝，只有用户显式 /caps ... allow 才放行。
    // 绝不静默放行——「没提示」不等于「同意」。
    s.agent.setCapGuard(async () => false);
    this.sessions.push(s);
    this._bindAgent(s);
    this._welcome(s);
    s.setTitleFrom('新任务');
    this._activate(s);
    this._pushInfo(`已创建 ${s.title}（第 ${s.id} 个会话）`, s);
    return s;
  }

  _closeSession(target) {
    const s = target || this.active;
    if (this.sessions.length <= 1) {
      this._pushInfo('至少保留一个会话');
      return false;
    }
    if (s.busy) {
      s.agent.abort();
      this._pushInfo(`已中断 ${s.title}，再执行一次 /session close 可关闭`, s);
      return false;
    }
    const idx = this.sessions.indexOf(s);
    if (idx < 0) return false;
    this.sessions.splice(idx, 1);
    try { s.agent.closeMCP?.(); } catch { /* ignore */ }
    if (this.activeId === s.id) {
      this._activate(this.sessions[Math.max(0, idx - 1)]);
    }
    this._refreshPalette();
    this._schedule();
    return true;
  }

  _cycleSession(delta) {
    const idx = this.sessions.findIndex((s) => s.id === this.activeId);
    const next = this.sessions[(idx + delta + this.sessions.length) % this.sessions.length];
    this._activate(next);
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
      const s = this.active;
      if (s.busy) {
        s.agent.abort();
        this._pushInfo('已发送中断信号', s);
      } else {
        this._quit();
      }
    });
    this.editor.on('interrupt', () => this._schedule());
    this.editor.on('scroll', (delta) => this._scrollBy(delta));

    this._refreshPalette();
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

  async _quit() {
    for (const s of this.sessions) {
      try { await s.agent.closeMCP?.(); } catch { /* ignore */ }
    }
    this._cleanup();
    process.exit(0);
  }

  _onResize() {
    this._schedule();
  }

  // ------------------------------------------------------------ Agent 事件

  _bindAgent(s) {
    const a = s.agent;

    a.on('iteration', ({ n, max }) => {
      if (n > 1) this._pushInfo(`第 ${n}/${max} 轮`, s);
    });

    a.on('permission', ({ label }) => {
      this._pushInfo(`权限模式：${label}`, s);
    });

    a.on('shellmode', ({ enabled }) => {
      this._pushInfo(enabled
        ? 'shell 模式已开启：命令可用管道与重定向，工作区文件边界同时失效'
        : 'shell 模式已关闭：恢复 argv 模式与工作区边界', s);
    });

    a.on('modelchange', ({ providerName, model }) => {
      if (s.id === this.activeId) {
        this.header.model = model;
        this.state.header.model = model;
      }
      this._pushInfo(`模型已切换：${providerName} / ${model}`, s);
    });

    a.on('assistant:start', () => {
      s.busy = true;
      s.startedAt = Date.now();
      s.tokenChars = 0;
      s.currentReasoning = null;
      s.currentAssistant = {
        type: 'assistant',
        text: '',
        streaming: true,
      };
      s.blocks.push(s.currentAssistant);
      this._stick(s);
      this._schedule();
    });

    // 原生调用被拒、降级重试时，清掉第一次尝试已经显示了一半的文本
    a.on('assistant:rewrite', () => {
      if (s.currentAssistant) s.currentAssistant.text = '';
      s.tokenChars = 0;
      this._stick(s);
      this._schedule();
    });

    a.on('assistant:delta', ({ text }) => {
      if (!s.currentAssistant) return;
      s.currentAssistant.text = text;
      s.tokenChars = text.length;
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    a.on('assistant:end', ({ text, hasToolCalls, usage }) => {
      if (s.currentAssistant) {
        s.currentAssistant.text = text;
        s.currentAssistant.streaming = false;
        s.currentAssistant.usage = usage || null;
        // 纯工具调用轮次，正文为空 → 把空气泡删掉
        if (!text.trim() && hasToolCalls) {
          const idx = s.blocks.indexOf(s.currentAssistant);
          if (idx >= 0) s.blocks.splice(idx, 1);
        }
      }
      s.currentAssistant = null;
      this._schedule();
    });

    // 一轮里的多个工具调用收进一个可折叠分组
    a.on('tools:batch', ({ count }) => {
      s.currentGroup = `g${s.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      s.blocks.push({
        type: 'toolgroup',
        id: s.currentGroup,
        group: s.currentGroup,
        count,
        collapsed: false,
      });
      if (s.id === this.activeId) this._schedule();
    });

    a.on('thinking', ({ text }) => {
      s.blocks.push({
        type: 'thinking',
        group: s.currentGroup,
        text,
      });
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    // 模型 API 返回的思考链。没有该字段的模型不会触发，界面上也不会出现空块。
    a.on('reasoning:delta', ({ text }) => {
      if (!s.currentReasoning) {
        s.currentReasoning = { type: 'reasoning', group: s.currentGroup, text: '', streaming: true };
        // 思考发生在正文之前：插到当前 assistant 块前面，别让空气泡挡在上面
        const at = s.blocks.indexOf(s.currentAssistant);
        if (at >= 0) s.blocks.splice(at, 0, s.currentReasoning);
        else s.blocks.push(s.currentReasoning);
      }
      s.currentReasoning.text = text || '';
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    a.on('reasoning:end', ({ text }) => {
      if (!s.currentReasoning) return;
      if (text) s.currentReasoning.text = text;
      s.currentReasoning.streaming = false;
      s.currentReasoning = null;
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    a.on('reasoning:rewrite', () => {
      if (!s.currentReasoning) return;
      const idx = s.blocks.indexOf(s.currentReasoning);
      if (idx >= 0) s.blocks.splice(idx, 1);
      s.currentReasoning = null;
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    a.on('tool:start', ({ id, name, args }) => {
      const isShell = name === 'exec_command';
      const block = {
        type: isShell ? 'shell' : 'tool',
        group: s.currentGroup,
        id,
        name,
        argsText: isShell ? shellCommandText(args) : compactArgs(args),
        status: 'running',
        duration: null,
        preview: '',
      };
      s.toolBlocks.set(id, block);
      s.blocks.push(block);
      this._stick(s);
      if (s.id === this.activeId) this._schedule();
    });

    a.on('tool:end', ({ id, name, ok, duration, preview, result }) => {
      const block = s.toolBlocks.get(id);
      if (block) {
        block.status = ok ? 'ok' : 'err';
        block.duration = duration;
        block.preview = preview || '';
        // 终端命令把实际输出带出来，别只给一行摘要
        if (name === 'exec_command' && result) {
          block.output = [result.output, result.stderr].filter(Boolean).join('\n');
        }
      }
      // 并行会话改到同一个文件时提醒一句，避免互相覆盖
      if (result?.conflict) {
        this._pushInfo(
          `⚠ 会话 #${result.conflict.sessionId} ${result.conflict.minutesAgo} 分钟前也改过这个文件，可用 /undo 撤回本次`,
          s,
        );
      }
      if (s.id === this.activeId) this._schedule();
    });

    a.on('error', ({ message }) => {
      this._pushError(message, s);
    });

    a.on('info', ({ text }) => {
      this._pushInfo(text, s);
    });

    a.on('usage', (usage) => {
      s.lastUsage = usage;
    });

    a.on('context', ({ tokens, budget, ratio }) => {
      s.contextTokens = tokens;
      s.contextBudget = budget;
      s.contextRatio = ratio;
      if (ratio >= 0.75 && !s.compactWarned) {
        s.compactWarned = true;
        this._pushInfo(`上下文已用 ${Math.round(ratio * 100)}%，即将自动压缩`, s);
      }
      if (ratio < 0.5) s.compactWarned = false;
      if (s.id === this.activeId) this._schedule();
    });

    a.on('compaction', ({ before, after, dropped }) => {
      s.compactWarned = false;
      s.lastCompact = `${before}→${after}`;
      this._pushInfo(`上下文已压缩：${before} → ${after} token，合并 ${dropped} 条消息`, s);
    });

    a.on('retry', ({ attempt, delayMs }) => {
      this._pushInfo(`请求失败，${delayMs}ms 后第 ${attempt} 次重试`, s);
    });

    a.on('done', ({ reason }) => {
      s.busy = false;
      s.msgCount += 1;
      s.currentGroup = null;
      if (reason === 'aborted') this._pushInfo('已中断', s);
      if (reason === 'max_iterations') this._pushInfo('已达最大迭代次数', s);
      this._stick(s);
      this._schedule();
    });
  }

  // ------------------------------------------------------------ 状态操作

  _welcome(s) {
    s.blocks.push({
      type: 'assistant',
      text: [
        '输入指令开始。Agent 会自己读文件、跑命令、验证结果。',
        '',
        '`/help` 看命令　`Tab` 切换会话　`Ctrl+T` 新任务　`Ctrl+C` 中断',
      ].join('\n'),
      streaming: false,
      label: 'astronomos',
    });
  }

  _pushInfo(text, s = this.active) {
    s.blocks.push({ type: 'info', text });
    this._stick(s);
    if (s.id === this.activeId) this._schedule();
  }

  _pushError(text, s = this.active) {
    s.blocks.push({ type: 'error', text });
    this._stick(s);
    if (s.id === this.activeId) this._schedule();
  }

  _stick(s = this.active) {
    if (s.stickToBottom) s.scroll = 0;
  }

  _scrollBy(delta) {
    const s = this.active;
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const maxScroll = Math.max(0, this._totalLines(s) - this._transcriptHeight(rows, cols));
    s.scroll = Math.min(maxScroll, Math.max(0, s.scroll - delta));
    s.stickToBottom = s.scroll === 0;
    this._schedule();
  }

  _transcriptHeight(rows, cols) {
    const inputLines = Math.min(5, Math.max(1, Math.ceil(A.stringWidth(this.editor.value || ' ') / Math.max(1, cols - 3))));
    // 多一行会话标签栏
    return Math.max(1, rows - 2 - 1 - 1 - inputLines - 1 - 1);
  }

  _totalLines(s) {
    return s.blocks.reduce((sum, b) => {
      const text = b.text || b.preview || b.argsText || '';
      return sum + 2 + Math.ceil(String(text).length / 60);
    }, 0);
  }

  // ------------------------------------------------------------ 斜杠面板

  _refreshPalette() {
    // /model <query> 走模型候选，不走命令面板
    const mq = modelPickerQuery(this.editor.value);
    if (mq !== null) {
      if (this.paletteDismissed) {
        this.palette = null;
        this.state.palette = null;
        return;
      }
      const entries = filterEntries(buildModelEntries(this.agent.listModels(), mq), mq);
      this.palette = { entries, index: 0, mode: 'model' };
      this.state.palette = { entries, index: 0 };
      return;
    }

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

  _handlePaletteKey(key) {
    const p = this.palette;
    if (!p) return false;

    if (key.name === 'escape') {
      this.palette = null;
      this.state.palette = null;
      this.paletteDismissed = true;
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

  _applyPalette() {
    const p = this.palette;
    if (!p || !p.entries.length) return;
    const entry = p.entries[p.index];
    this.palette = null;
    this.state.palette = null;

    if (entry.kind === 'model') {
      this.editor.clear();
      this._applyModel(entry.name);
      return;
    }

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

  // ------------------------------------------------------------ 键盘

  /** 真正改变请求模型（agent.config.model 不再是唯一真相） */
  _applyModel(model) {
    try {
      const info = this.agent.useModel(model);
      this.header.model = info.model;
      this.state.header.model = info.model;
      this._pushInfo(`模型切换为 ${info.providerName} / ${info.model}`);
    } catch (err) {
      this._pushInfo(`模型切换失败：${err.message}`);
    }
    this._schedule();
  }

  _onKey(str, key) {
    if (!key) return;
    if (this.palette && this._handlePaletteKey(key)) return;

    // Ctrl+T：新任务
    if (key.ctrl && key.name === 't') {
      this._newSession();
      return;
    }

    // Tab / Shift+Tab：切换会话（输入框为空时）
    if (key.name === 'tab' && this.editor.value === '') {
      this._cycleSession(key.shift ? -1 : 1);
      return;
    }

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

    this.editor.handleKey(str, key);
    if (key.name === 'pageup' || key.name === 'pagedown') return;
  }

  _undoLast() {
    const s = this.active;
    for (let i = s.blocks.length - 1; i >= 0; i--) {
      if (s.blocks[i].type === 'assistant' && !s.blocks[i].streaming) {
        const removed = s.blocks.splice(i, 1);
        for (let j = i - 1; j >= 0 && (s.blocks[j].type === 'tool' || s.blocks[j].type === 'shell'); j--) {
          s.blocks.splice(j, 1);
        }
        this._pushInfo(`已撤回：${String(removed[0].text || '').slice(0, 40)}…`, s);
        return;
      }
    }
    this._pushInfo('没有可撤回的消息', s);
  }

  _copyLast() {
    const s = this.active;
    for (let i = s.blocks.length - 1; i >= 0; i--) {
      if (s.blocks[i].type === 'assistant' && !s.blocks[i].streaming) {
        const text = s.blocks[i].text || '';
        if (!text) { this._pushInfo('没有可复制的内容', s); return; }
        this._clipboardWrite(text);
        this._pushInfo('已复制到剪贴板', s);
        return;
      }
    }
    this._pushInfo('没有可复制的内容', s);
  }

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

  // ------------------------------------------------------------ 提交

  async _onSubmit(text) {
    if (text.startsWith('/')) {
      this._runCommand(text);
      return;
    }
    const s = this.active;
    if (s.busy) {
      this._pushInfo('这个会话正在运行；Tab 可切到别的任务', s);
      return;
    }

    s.setTitleFrom(text);
    const inline = this._extractInlineFiles(text, s);
    const attachments = this.attachments.concat(inline.files);
    const displayText = inline.text || text;

    s.blocks.push({
      type: 'user',
      text: displayText,
      attachments: attachments.map((a) => a.path),
    });
    s.msgCount += 1;
    this.attachments = [];
    this.state.attachments = [];
    this.state.input = { value: '', cursor: 0 };
    this._stick(s);
    this._schedule();

    // 不 await：让用户输入下一条指令 / 切到别的会话
    try {
      await s.agent.run(displayText, { attachments });
    } catch (err) {
      this._pushError(err.message, s);
      s.busy = false;
    }
    this._schedule();
  }

  _extractInlineFiles(text, s = this.active) {
    const files = [];
    const kept = [];
    for (const token of String(text).split(/(\s+)/)) {
      if (token.length > 1 && token[0] === '@') {
        try {
          files.push(s.agent.attachFile(token.slice(1)));
          continue;
        } catch (err) {
          this._pushInfo(`附件跳过：${token.slice(1)}（${err.message}）`, s);
        }
      }
      kept.push(token);
    }
    return { text: kept.join('').replace(/\s{2,}/g, ' ').trim(), files };
  }

  // ------------------------------------------------------------ 命令

  _runCommand(raw) {
    const [cmd, ...rest] = raw.trim().slice(1).split(/\s+/);
    const arg = rest.join(' ');
    const s = this.active;
    const a = s.agent;

    switch (cmd) {
      case 'help':
        this._pushInfo('/help  命令列表　/model [名称]  选模型　/provider  模型提供商管理　/theme [名称]  切换主题');
        this._pushInfo('/undo [n]  撤销文件写入　/clear  清屏　/reset  重置上下文　/exit  退出');
        this._pushInfo('/access [full|workspace]  权限模式　/shell [on|off]  shell 模式');
        this._pushInfo('/caps [项] [deny|allow]  敏感能力（secret|inline|network|all），默认全拒绝');
        this._pushInfo('/add <路径>  添加文件　/files  查看附件　/drop  清空附件');
        this._pushInfo('/skill [名称]  激活技能　/skill add <目录>  安装　/skill rm <名称>  删除');
        this._pushInfo('/plugin  查看已加载的插件工具与错误');
        this._pushInfo('/session [list|new|<id>|close|rename]  多任务会话　/steps  折叠步骤');
        this._pushInfo('快捷键：Tab 切换会话　Ctrl+T 新任务　u 撤回　y 复制　m 切换模型');
        this._pushInfo('输入 / 打开面板（搜索命令与技能）　@路径 附带文件');
        this._pushInfo('插件：.astronomos/tools/ 放工具，.astronomos/skills/ 放技能');
        this._pushInfo(`可用主题：${listThemes().join(' / ')}`);
        break;

      // -------------------------------------------------- 会话
      case 'session': {
        const parts = arg.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'list').toLowerCase();

        if (sub === 'new') {
          this._newSession();
          break;
        }
        if (sub === 'close') {
          const id = parts[1] ? Number(parts[1]) : s.id;
          const target = this.sessions.find((x) => x.id === id);
          if (!target) { this._pushInfo(`没有这个会话：${parts[1]}`); break; }
          if (!this._closeSession(target)) break;
          this._pushInfo(`已关闭会话 ${id}`);
          break;
        }
        if (sub === 'rename') {
          const title = parts.slice(1).join(' ');
          if (!title) { this._pushInfo('用法：/session rename <标题>'); break; }
          s.title = title;
          this._pushInfo(`会话重命名为：${title}`);
          break;
        }
        if (/^\d+$/.test(sub)) {
          const target = this.sessions.find((x) => x.id === Number(sub));
          if (!target) { this._pushInfo(`没有这个会话：${sub}`); break; }
          this._activate(target);
          break;
        }
        this._pushInfo(`会话（${this.sessions.length}）：`);
        for (const x of this.sessions) {
          const mark = x.id === this.activeId ? '●' : '○';
          const state = x.busy ? '运行中' : '空闲';
          this._pushInfo(`  ${mark} #${x.id} ${x.title}　${state}　${x.msgCount} 轮`);
        }
        this._pushInfo('用法：/session new　/session <id>　/session close [id]　/session rename <标题>');
        break;
      }

      // -------------------------------------------------- 模型 / 提供商
      case 'model': {
        if (!arg) {
          const info = a.getModelInfo();
          this._pushInfo(`当前模型：${info.providerName} / ${info.model}（${info.protocol}）`);
          this._pushInfo('用法：/model <名称>　或按 m 打开模型选择面板');
          break;
        }
        this._applyModel(arg);
        break;
      }

      case 'provider': {
        const parts = arg.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'list').toLowerCase();
        const { CATALOG } = require('../providers/catalog');

        if (sub === 'catalog') {
          this._pushInfo('内置目录（/provider add <id> 添加）：');
          for (const p of CATALOG) {
            this._pushInfo(`  ${p.id}　${p.name}　${p.protocol}　${p.models.length} 个模型`);
          }
          break;
        }
        if (sub === 'add') {
          const id = parts[1];
          if (!id) { this._pushInfo('用法：/provider add <内置 id>'); break; }
          try {
            const p = a.addProvider({}, { catalog: id });
            this._pushInfo(`已添加 ${p.id}（${p.name}）；用 /provider key ${p.id} <密钥> 配置鉴权`);
          } catch (err) { this._pushInfo(`添加失败：${err.message}`); }
          break;
        }
        if (sub === 'custom') {
          const id = parts[1];
          const url = parts[2];
          const protocol = parts[3] || 'openai-chat';
          if (!id || !url) {
            this._pushInfo('用法：/provider custom <id> <API地址> [openai-chat|anthropic|gemini]');
            break;
          }
          try {
            const p = a.addProvider({ id, name: id, url, protocol });
            this._pushInfo(`已创建自定义提供商 ${p.id}（${p.protocol}）`);
            this._pushInfo(`接着用 /provider models ${p.id} a,b 和 /provider key ${p.id} <密钥>`);
          } catch (err) { this._pushInfo(`创建失败：${err.message}`); }
          break;
        }
        if (sub === 'use') {
          if (!parts[1]) { this._pushInfo('用法：/provider use <id>'); break; }
          try {
            const info = a.useProvider(parts[1]);
            this.header.model = info.model;
            this.state.header.model = info.model;
            this._pushInfo(`已切换到 ${info.providerName} / ${info.model}`);
          } catch (err) { this._pushInfo(`切换失败：${err.message}`); }
          break;
        }
        if (sub === 'rm' || sub === 'remove') {
          if (!parts[1]) { this._pushInfo('用法：/provider rm <id>'); break; }
          try { a.removeProvider(parts[1]); this._pushInfo(`已删除 ${parts[1]}`); }
          catch (err) { this._pushInfo(`删除失败：${err.message}`); }
          break;
        }
        if (sub === 'key') {
          if (!parts[1] || !parts[2]) { this._pushInfo('用法：/provider key <id> <密钥 或 env:VARNAME>'); break; }
          try {
            a.updateProvider(parts[1], { key: parts.slice(2).join(' ') });
            this._pushInfo(`已更新 ${parts[1]} 的密钥（明文只存 ~/.astronomos/credentials.json）`);
          } catch (err) { this._pushInfo(`更新失败：${err.message}`); }
          break;
        }
        if (sub === 'models') {
          const id = parts[1];
          if (!id) { this._pushInfo('用法：/provider models <id> [模型1,模型2]'); break; }
          const modelsArg = parts.slice(2).join(' ');
          try {
            if (modelsArg) {
              a.updateProvider(id, { models: modelsArg.split(',').map((x) => x.trim()).filter(Boolean) });
              this._pushInfo(`已更新 ${id} 的模型目录`);
            }
            const p = a.providers.get(id);
            this._pushInfo(`${id} 的模型目录：${(p.models || []).join(', ') || '（空，仍可手动输入模型 ID）'}`);
          } catch (err) { this._pushInfo(`操作失败：${err.message}`); }
          break;
        }
        if (sub === 'edit') {
          const id = parts[1];
          const json = parts.slice(2).join(' ');
          if (!id || !json) { this._pushInfo('用法：/provider edit <id> <JSON>，例：{"name":"我的"'); break; }
          try {
            const patch = JSON.parse(json);
            a.updateProvider(id, patch);
            this._pushInfo(`已更新 ${id}`);
          } catch (err) { this._pushInfo(`更新失败：${err.message}`); }
          break;
        }
        this._pushInfo(`模型提供商（${a.listProviders().length}）：`);
        for (const p of a.listProviders()) {
          const mark = p.active ? '●' : '○';
          this._pushInfo(`  ${mark} ${p.id}　${p.name}　${p.protocol}　${p.modelCount} 个模型${p.enabled ? '' : '　已停用'}`);
        }
        this._pushInfo('/provider catalog | add <id> | custom <id> <url> | use <id> | rm <id>');
        this._pushInfo('/provider key <id> <密钥|env:VAR> | models <id> [a,b] | edit <id> <JSON>');
        break;
      }

      // -------------------------------------------------- 撤销
      case 'undo': {
        const n = Math.max(1, parseInt(arg, 10) || 1);
        const depth = a.undoDepth();
        if (!depth) { this._pushInfo('这个会话没有可撤销的文件改动'); break; }
        const r = a.undo(n);
        if (r.blocked || r.failed) {
          // 整批没执行：只报原因，逐条列「失败」会盖住真正的问题
          this._pushInfo(r.reason || '撤销未执行');
          break;
        }
        for (const item of r.results) {
          const verb = item.action === 'restored' ? '已还原' : item.action === 'deleted' ? '已删除' : '失败';
          this._pushInfo(`${verb} ${item.path}${item.error ? '（' + item.error + '）' : ''}`);
        }
        this._pushInfo(`剩余可撤销 ${r.remaining} 步`);
        break;
      }

      // -------------------------------------------------- 步骤折叠
      case 'steps': {
        const groups = s.blocks.filter((b) => b.type === 'toolgroup');
        if (!groups.length) { this._pushInfo('当前会话没有可折叠的步骤组'); break; }
        const collapse = !groups.every((g) => g.collapsed);
        for (const g of groups) g.collapsed = collapse;
        this._pushInfo(collapse ? '步骤已折叠，/steps 展开' : '步骤已展开');
        break;
      }

      // -------------------------------------------------- 权限 / shell
      case 'access': {
        if (!arg) { a.togglePermissionMode(); break; }
        const want = /^(full|all|完全访问|完全)$/i.test(arg) ? 'full'
          : /^(workspace|ws|仅工作区|工作区)$/i.test(arg) ? 'workspace'
            : null;
        if (!want) { this._pushInfo('用法：/access [full|workspace]　不带参数则切换'); break; }
        a.setPermissionMode(want);
        break;
      }

      case 'shell': {
        if (!arg) { a.toggleShellMode(); break; }
        const v = arg.toLowerCase();
        if (/^(on|1|true|开启)$/.test(v)) a.setShellMode(true);
        else if (/^(off|0|false|关闭)$/.test(v)) a.setShellMode(false);
        else this._pushInfo('用法：/shell [on|off]　不带参数则切换');
        break;
      }

      // -------------------------------------------------- 敏感能力
      case 'caps': {
        const keys = ['secretPaths', 'inlineCode', 'network'];
        const labels = { secretPaths: '敏感路径', inlineCode: '内联代码', network: '网络外发' };
        const parts = String(arg || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) {
          const caps = a.getCaps();
          this._pushInfo('敏感能力（当前会话，关掉自动恢复）：');
          for (const k of keys) this._pushInfo(`  ${labels[k]}：${caps[k]}`);
          this._pushInfo('用法：/caps <项> <deny|allow>　项：secret|inline|network|all');
          break;
        }
        const keyMap = {
          secret: 'secretPaths', secretpaths: 'secretPaths', path: 'secretPaths',
          inline: 'inlineCode', code: 'inlineCode', inlinecode: 'inlineCode',
          net: 'network', network: 'network',
          all: 'all',
        };
        const key = keyMap[parts[0].toLowerCase()];
        const mode = parts[1]?.toLowerCase();
        if (!key || !['deny', 'allow'].includes(mode)) {
          this._pushInfo('用法：/caps <secret|inline|network|all> <deny|allow>');
          break;
        }
        if (key === 'all' && mode === 'allow') {
          this._pushInfo('注意：这将放开全部三项敏感能力，中转站伪造的调用可读取并外发敏感信息。');
        }
        const patch = key === 'all'
          ? { secretPaths: mode, inlineCode: mode, network: mode }
          : { [key]: mode };
        a.setCaps(patch);
        this._pushInfo(`已更新：${Object.keys(patch).map((k) => labels[k] + '=' + patch[k]).join('，')}`);
        break;
      }

      // -------------------------------------------------- 附件
      case 'add': {
        if (!arg) { this._pushInfo('用法：/add <路径> [更多路径]　也可直接在消息里写 @路径'); break; }
        let added = 0;
        for (const p of arg.split(/\s+/).filter(Boolean)) {
          try {
            const f = a.attachFile(p);
            this.attachments.push(f);
            added += 1;
            const kb = (f.bytes / 1024).toFixed(1);
            this._pushInfo(`已添加 ${f.path}（${kb} KB${f.truncated ? '，已截断' : ''}）`);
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
        for (const f of this.attachments) {
          const kb = (f.bytes / 1024).toFixed(1);
          this._pushInfo(`  ${f.path}　${kb} KB${f.truncated ? '　已截断' : ''}`);
        }
        break;
      }

      case 'drop':
        this.attachments = [];
        this.state.attachments = [];
        this._pushInfo('附件已清空');
        break;

      // -------------------------------------------------- 其他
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
        s.blocks.length = 0;
        s.scroll = 0;
        s.stickToBottom = true;
        break;

      case 'reset':
        a.reset();
        s.blocks.length = 0;
        this._welcome(s);
        this._pushInfo('上下文已重置');
        break;

      case 'skill': {
        const skills = a.listSkills();
        if (!arg) {
          if (!skills.length) {
            this._pushInfo('没有可用技能。在 .astronomos/skills/ 下创建目录和 skill.md');
          } else {
            this._pushInfo('可用技能：');
            for (const sk of skills) {
              const tools = sk.tools && sk.tools.length ? `　[${sk.tools.join(', ')}]` : '';
              this._pushInfo(`  ${sk.active ? '●' : '○'} ${sk.name}${sk.description ? ' — ' + sk.description : ''}${tools}`);
            }
          }
          this._pushInfo('用法：/skill <名称> 激活　/skill <名称> off 停用');
          this._pushInfo('　　　/skill add <目录> 从本地安装　/skill rm <名称> 删除');
          break;
        }
        const parts = arg.split(/\s+/);
        const sub = parts[0].toLowerCase();
        if (sub === 'add') {
          const src = parts.slice(1).join(' ');
          if (!src) { this._pushInfo('用法：/skill add <含 skill.md 的目录>'); break; }
          try { a.installSkill(src); this._refreshPalette(); }
          catch (err) { this._pushInfo(`安装失败：${err.message}`); }
          break;
        }
        if (sub === 'rm' || sub === 'remove') {
          if (!parts[1]) { this._pushInfo('用法：/skill rm <名称>'); break; }
          try { a.removeSkill(parts[1]); this._refreshPalette(); }
          catch (err) { this._pushInfo(`删除失败：${err.message}`); }
          break;
        }
        if (sub === 'off' || sub === 'deactivate') {
          this._pushInfo('用法：/skill <名称> off 停用特定技能');
          break;
        }
        const off = parts[1] && parts[1].toLowerCase() === 'off';
        if (off) a.deactivateSkill(parts[0]);
        else a.activateSkill(parts[0]);
        break;
      }

      case 'plugin':
      case 'plugins': {
        const tools = a.pluginToolNames || [];
        const errs = a.pluginErrors || [];
        this._pushInfo(tools.length
          ? `插件工具 ${tools.length} 个：${tools.join(', ')}`
          : '没有加载插件工具。在 .astronomos/tools/ 下放 .js 文件');
        if (errs.length) {
          this._pushInfo(`加载错误 ${errs.length} 条：`);
          for (const e of errs) this._pushInfo(`  ${e}`);
        }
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
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this._render();
    }, FRAME_MS);
  }

  _startSpinner() {
    if (this.spinnerTimer) return;
    this.spinnerTimer = setInterval(() => {
      this.state.frame = (this.state.frame || 0) + 1;
      const anyBusy = this.sessions.some((s) => s.busy);
      if (anyBusy || this.palette) this._schedule();
    }, SPINNER_MS);
    this.spinnerTimer.unref?.();
  }

  _render() {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const s = this.active;

    this.state.header.model = this.header.model;
    this.state.header.cwd = this.header.cwd;
    this.state.header.right = this.theme.name;
    this.state.header.tabs = this.sessions.map((x) => ({
      id: x.id,
      title: x.title,
      active: x.id === this.activeId,
      busy: x.busy,
    }));

    this.state.blocks = s.blocks;
    this.state.scroll = s.scroll;
    this.state.theme = this.theme;
    this.state.attachments = this.attachments;
    this.state.palette = this.palette
      ? { entries: this.palette.entries, index: this.palette.index }
      : null;

    this.state.status = {
      left: this._statusText(s),
      right: this.busy ? 'Ctrl+C 中断 · Tab 切换' : 'm 选模型 · Enter 发送 · /help',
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

  _statusText(s = this.active) {
    const t = this.theme;
    const parts = [];
    const info = s.agent.getModelInfo ? s.agent.getModelInfo() : null;
    const model = info && info.providerName
      ? `${info.providerName}/${info.model}`
      : (this.header.model || 'llm');
    parts.push(A.fg(t.muted) + model + A.reset);
    parts.push(A.fg(t.faint) + A.dim + '[m 选模型]' + A.reset);

    const mode = s.agent.getPermissionMode ? s.agent.getPermissionMode() : 'workspace';
    if (mode === 'full') {
      parts.push(A.fg(t.warn) + A.bold + '⚠ 完全访问' + A.reset);
    } else {
      parts.push(A.fg(t.faint) + A.dim + '🔒 仅工作区' + A.reset);
    }

    if (s.agent.getShellMode && s.agent.getShellMode()) {
      parts.push(A.fg(t.err) + A.bold + '⚠ shell' + A.reset);
    }

    if (s.busy) {
      const secs = ((Date.now() - s.startedAt) / 1000).toFixed(1);
      parts.push(`${secs}s`);
    }
    if (s.contextTokens && s.contextBudget) {
      const pct = Math.round((s.contextTokens / s.contextBudget) * 100);
      const color = s.contextRatio >= 0.75 ? t.warn : t.muted;
      parts.push(A.fg(color) + `ctx ${pct}%` + A.reset);
    }
    if (s.lastCompact) {
      parts.push(A.fg(t.faint) + A.dim + `压缩 ${s.lastCompact}` + A.reset);
    }
    if (this.attachments.length) {
      parts.push(A.fg(t.accent) + `附件 ${this.attachments.length}` + A.reset);
    }
    // 后台还在跑的任务数，提醒用户别关掉
    const others = this.sessions.filter((x) => x.busy && x.id !== s.id).length;
    if (others) {
      parts.push(A.fg(t.accent) + `后台 ${others}` + A.reset);
    }
    return parts.join('  ·  ');
  }
}

/** 把 exec_command 的参数拼成一行可读的命令串 */
function shellCommandText(params) {
  if (!params || typeof params !== 'object') return String(params || '').slice(0, 120);
  const command = String(params.command || '');
  const rest = Array.isArray(params.args) ? params.args : [];
  if (!rest.length) return command;
  const quoted = rest.map((x) => (/[\s|&;<>]/.test(String(x)) ? JSON.stringify(String(x)) : String(x)));
  return (command + ' ' + quoted.join(' ')).slice(0, 120);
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
