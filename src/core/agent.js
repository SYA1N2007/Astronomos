'use strict';

/**
 * Agent 核心 —— 事件驱动 + 流式 + 原生 function calling。
 *
 * v1.2 的四个变化：
 *   1. 优先走原生 tools / tool_calls；服务端不支持时自动降级到文本协议
 *   2. 上下文按 token 预算压缩，而不是粗暴 slice
 *   3. 编辑走 edit_file（SEARCH/REPLACE），write_file 只用于新建
 *   4. LLM 调用失败有退避重试（在 llm.js 里）
 *
 * 事件契约（UI 层只依赖这些）：
 *   'iteration'       { n, max }
 *   'assistant:start' {}
 *   'assistant:delta' { delta, text }
 *   'assistant:end'   { text, hasToolCalls }
 *   'tool:start'      { id, index, name, args }
 *   'tool:end'        { id, index, name, ok, duration, result, preview }
 *   'thinking'        { text }
 *   'tools:batch'     { count, ids }
 *   'compaction'      { before, after, dropped }
 *   'context'         { tokens, budget, ratio }
 *   'permission'      { mode, label }
 *   'shellmode'       { enabled }
 *   'retry'           { attempt, delayMs, error }
 *   'error'           { message }
 *   'done'            { reason }
 */

const { EventEmitter } = require('events');
const config = require('../config/defaults');
const { MemoryManager } = require('../memory/memory');
const { ToolRegistry } = require('../tools/registry');
const { streamChat, LLMError } = require('./llm');
const { estimateMessages, estimateTokens } = require('./tokens');
const { compactHistory, shouldCompact } = require('./compaction');
const { COMPACTION_SYSTEM_PROMPT } = require('../prompts/compaction');
const { buildSystemPrompt } = require('../prompts/system');
const { loadAll, parseFrontmatter } = require('../plugins/loader');
const mcpPool = require('../plugins/mcp-pool');
const { applyPermissionMode, setShellEnabled, loadPolicy, PERMISSION_MODES } = require('../security/policy');
const { resolveSafePath, displayPath } = require('../security/path');
const {
  getCaps, setCaps, classifySensitiveFile, redactContent,
} = require('../security/capabilities');
const fs = require('fs');
const path = require('path');
const { ProviderStore } = require('../providers/store');
const { SnapshotStore } = require('../safety/snapshots');

// ---------------------------------------------------------------- 文本协议（降级用）

function tryParseJson(str) {
  try { return JSON.parse(str); } catch { /* fallthrough */ }

  const start = str.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < str.length; i++) {
      const c = str[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(str.slice(start, i + 1)); } catch { /* continue */ }
          break;
        }
      }
    }
  }

  try { return JSON.parse(str.replace(/'/g, '"')); } catch { /* ignore */ }
  return null;
}

function parseToolCalls(text) {
  if (!text) return [];

  const blocks = String(text).split(/\n\s*-{3,}\s*\n/);
  const calls = [];

  for (const block of blocks) {
    const m = /TOOL:\s*([A-Za-z0-9_.\-]+)/.exec(block);
    if (!m) continue;

    const name = m[1].trim();
    let params = {};

    const pIdx = block.search(/PARAMS\s*:/);
    if (pIdx >= 0) {
      let jsonStr = block.slice(pIdx).replace(/^PARAMS\s*:/, '').trim();
      jsonStr = jsonStr.replace(/```\s*$/g, '').trim();
      const parsed = tryParseJson(jsonStr);
      params = parsed && typeof parsed === 'object' ? parsed : { raw: jsonStr };
    }

    // params 是 v1.1 的字段名，arguments 对齐原生 function calling。
    // 两个都给，避免破坏已有的调用方和测试。
    calls.push({ name, params, arguments: params });
  }

  return calls;
}

/**
 * 流式文本路由：决定这段 delta 是正文还是工具协议。
 * 只在降级模式（或原生调用返回空）时使用。
 */
class StreamRouter {
  constructor(onText) {
    this.onText = onText;
    this.buffer = '';
    this.emitted = 0;
    this.mode = 'undecided';
  }

  /** 降级重试前清空已积累的状态 */
  reset() {
    this.buffer = '';
    this.emitted = 0;
    this.mode = 'undecided';
  }

  push(delta) {
    this.buffer += delta;
    this._evaluate();
  }

  _evaluate() {
    if (this.mode === 'undecided') {
      const head = this.buffer.replace(/^\s+/, '');
      if (head.length === 0) return;

      if (head.startsWith('TOOL:')) {
        this.mode = 'tool';
        return;
      }
      if (head.length < 5 && 'TOOL:'.startsWith(head)) return;

      this.mode = 'text';
    }

    if (this.mode === 'text') {
      const marker = /\n\s*-{3,}\s*\n\s*TOOL:|^\s*TOOL:/m;
      const rest = this.buffer.slice(this.emitted);
      const hit = marker.exec(rest);
      if (hit) {
        const cut = this.emitted + hit.index;
        if (cut > this.emitted) {
          const piece = this.buffer.slice(this.emitted, cut);
          this.emitted = cut;
          this.onText(piece);
        }
        this.mode = 'tool';
        return;
      }

      const safe = this.buffer.length - 10;
      if (safe > this.emitted) {
        const piece = this.buffer.slice(this.emitted, safe);
        this.emitted = safe;
        this.onText(piece);
      }
    }
  }

  finish() {
    if (this.mode === 'text' && this.buffer.length > this.emitted) {
      const piece = this.buffer.slice(this.emitted);
      this.emitted = this.buffer.length;
      this.onText(piece);
    }
    return {
      mode: this.mode,
      text: this.mode === 'tool' ? '' : this.buffer,
      toolCalls: this.mode === 'tool' ? parseToolCalls(this.buffer) : [],
      raw: this.buffer,
    };
  }
}

// ---------------------------------------------------------------- Agent

/**
 * 把附件拼到 user 消息后面。附件放在正文之后，指令仍在最前面，
 * 模型不会因为一大段代码而漏掉用户的要求。
 */
function composeUserContent(text, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return text;
  const blocks = attachments.map((a) => {
    const note = a.truncated ? ' (truncated)' : '';
    return `[Attached file: ${a.path}${note}]\n\`\`\`\n${a.content}\n\`\`\``;
  });
  return `${text}\n\n${blocks.join('\n\n')}`;
}

class Agent extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = { ...config, ...(options.config || {}) };
    this.memory = new MemoryManager(this.config.memoryDir || './data');
    // 沙箱根必须和插件目录用同一个 workspaceRoot，否则 config 里指定了
    // 工作区、工具却还在 cwd 里读写——两边会静默不一致。
    const policy = loadPolicy({
      ...(this.config.workspaceRoot ? { workspaceRoot: path.resolve(this.config.workspaceRoot) } : {}),
      ...(Array.isArray(this.config.approvalTools) ? { approvalTools: this.config.approvalTools } : {}),
    });
    // 每个会话一份快照栈，撤销只影响自己改过的文件
    this.snapshots = new SnapshotStore({
      root: policy.workspaceRoot,
      sessionId: options.sessionId || this.config.sessionId || 'default',
    });
    this.tools = new ToolRegistry(policy, { snapshots: this.snapshots });
    this.history = [];
    this.abortCtrl = null;
    this.busy = false;
    this.toolSeq = 0;

    // 原生工具调用是否可用。首次判定不支持后永久降级为文本协议。
    this.nativeTools = this.config.enableNativeTools !== false;
    this.lastContextTokens = 0;

    // 模型提供商：store 可由外部注入，多会话共享同一份用户级配置；
    // providerId / modelName 是会话级状态，各任务可以跑不同模型。
    this.providers = options.providers || new ProviderStore({ dir: this.config.providerDir });
    this.providerId = this.providers.getActiveId() || null;
    this.modelName = this.config.model;
    this.writeGuard = null;

    // 加载本地插件
    this.skills = [];
    this.pluginErrors = [];
    this.pluginToolNames = [];
    this.toolPluginNames = [];
    this.mcpKeys = [];
    this._loadPlugins();
    // MCP is async; fire and forget. Tools register when ready.
    this._loadMCP().catch((err) => {
      this.pluginErrors.push(`MCP 加载失败：${err.message}`);
    });
  }

  /** 激活一个技能：它的 prompt 会被追加到系统提示词 */
  activateSkill(name) {
    const skill = this.skills.find((s) => s.name === name || s.name.toLowerCase() === name.toLowerCase());
    if (!skill) return false;
    this.activeSkills.add(skill.name);
    this.emit('info', { text: `技能已激活：${skill.name}` });
    return true;
  }

  /** 停用技能 */
  deactivateSkill(name) {
    const skill = this.skills.find((s) => s.name === name || s.name.toLowerCase() === name.toLowerCase());
    if (!skill) return false;
    this.activeSkills.delete(skill.name);
    this.emit('info', { text: `技能已停用：${skill.name}` });
    return true;
  }

  /** 列出所有技能 */
  listSkills() {
    return this.skills.map((s) => ({
      name: s.name,
      description: s.description,
      active: this.activeSkills.has(s.name),
      tools: s.tools || null,
      dir: s.dir,
    }));
  }

  /**
   * 从本地目录安装技能：把含 skill.md 的目录整个复制到
   * .astronomos/skills/<name>/，然后重新扫描。
   *
   * 这里的源路径是用户亲手敲的，不是模型给的，所以不走路径沙箱——
   * 沙箱的用途是约束模型，不是约束用户。目标位置始终在插件目录内。
   */
  installSkill(srcDir) {
    const src = path.resolve(String(srcDir || ''));
    const skillFile = path.join(src, 'skill.md');
    if (!fs.existsSync(skillFile)) throw new Error(`目录里没有 skill.md：${src}`);

    const { fm } = parseFrontmatter(fs.readFileSync(skillFile, 'utf-8'));
    const name = (fm.name || path.basename(src)).replace(/[^A-Za-z0-9._-]/g, '-');

    const destRoot = path.join(this.tools.policy.workspaceRoot, '.astronomos', 'skills');
    const dest = path.join(destRoot, name);
    if (fs.existsSync(dest)) throw new Error(`技能已存在：${name}（先 /skill rm ${name}）`);

    fs.mkdirSync(destRoot, { recursive: true });
    fs.cpSync(src, dest, { recursive: true });

    this._reloadSkills();
    this.emit('info', { text: `技能已安装：${name}` });
    return name;
  }

  /** 删除已安装的技能目录 */
  removeSkill(name) {
    const skill = this.skills.find((s) => s.name === name || s.name.toLowerCase() === String(name).toLowerCase());
    if (!skill) throw new Error(`没有这个技能：${name}`);

    const destRoot = path.join(this.tools.policy.workspaceRoot, '.astronomos', 'skills');
    const dir = path.resolve(skill.dir || path.join(destRoot, skill.name));
    // 只允许删插件目录内的东西，防止 dir 字段被写坏后误删
    const rel = path.relative(destRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('拒绝删除插件目录之外的路径');
    }

    fs.rmSync(dir, { recursive: true, force: true });
    this.activeSkills.delete(skill.name);
    this._reloadSkills();
    this.emit('info', { text: `技能已删除：${skill.name}` });
    return true;
  }

  _reloadSkills() {
    const result = loadAll(this.tools.policy.workspaceRoot);
    this.skills = result.skills;

    // 顺手重扫工具插件：loader 已清 require 缓存，这里替换掉旧的执行函数，
    // 否则改完插件代码只有重启才生效。
    const replaced = new Set(this.toolPluginNames);
    for (const name of replaced) this.tools.unregisterTool(name);
    this.toolPluginNames = [];
    // 只摘掉旧的插件工具；MCP 工具仍在 pluginToolNames 里给设置面板展示
    this.pluginToolNames = this.pluginToolNames.filter((n) => !replaced.has(n));
    for (const tool of result.tools) {
      if (this.tools.hasTool(tool.name)) {
        this.pluginErrors.push(`插件工具 ${tool.name} 与已有工具重名，已跳过`);
        continue;
      }
      this.tools.registerTool(tool.name, tool.execute, tool.schema);
      this.toolPluginNames.push(tool.name);
      this.pluginToolNames.push(tool.name);
    }

    // 清掉已经不存在的激活项
    const names = new Set(this.skills.map((s) => s.name));
    for (const n of Array.from(this.activeSkills)) {
      if (!names.has(n)) this.activeSkills.delete(n);
    }
  }

  /**
   * Auto-trigger: if the user message matches a skill description,
   * activate it without requiring /skill command.
   * Matches on description keywords (lowercased substring match).
   * Only triggers if the skill is not already active.
   */
  _autoTriggerSkills(userInput) {
    if (!this.skills.length || !userInput) return;
    const text = userInput.toLowerCase();

    for (const skill of this.skills) {
      if (this.activeSkills.has(skill.name)) continue;
      if (!skill.description) continue;

      // Check if any word in the description appears in the user message
      const descWords = skill.description
        .toLowerCase()
        .split(/[\s,]+/)
        .filter((w) => w.length >= 3); // skip short words

      for (const word of descWords) {
        if (text.includes(word)) {
          this.activeSkills.add(skill.name);
          this.emit('info', { text: `技能自动激活：${skill.name}` });
          break;
        }
      }
    }
  }

  /** 扫描 .astronomos/ 目录，注册工具插件、加载技能 */
  _loadPlugins() {
    const ws = this.config.workspaceRoot || process.cwd();
    const result = loadAll(ws);

    // 注册工具插件
    for (const tool of result.tools) {
      try {
        // 不能覆盖内置工具：执行函数换了但 schema 还是内置的，模型会按旧参数调用
        if (this.tools.hasTool(tool.name)) {
          this.pluginErrors.push(`插件工具 ${tool.name} 与已有工具重名，已跳过`);
          continue;
        }
        this.tools.registerTool(tool.name, tool.execute, tool.schema);
        this.pluginToolNames.push(tool.name);
        this.toolPluginNames.push(tool.name);
        this.emit('info', { text: `插件工具已加载：${tool.name}` });
      } catch (err) {
        this.pluginErrors.push(`工具 ${tool.name} 注册失败：${err.message}`);
      }
    }

    // 加载技能
    this.skills = result.skills;
    this.activeSkills = new Set(); // 当前激活的技能名

    if (result.errors.length) {
      for (const e of result.errors) {
        this.pluginErrors.push(`${e.file || e.dir || '插件'}：${e.error}`);
      }
    }

    if (result.counts.tools > 0 || result.counts.skills > 0) {
      this.emit('info', {
        text: `插件：${result.counts.tools} 个工具，${result.counts.skills} 个技能`,
      });
    }
  }

  /**
   * Load MCP servers from .astronomos/mcp.json or config.mcpServers.
   * Connects to each server, registers their tools.
   * Failures are logged but do not crash the agent.
   */
  async _loadMCP() {
    const ws = this.config.workspaceRoot || process.cwd();
    const mcpPath = require('path').join(ws, '.astronomos', 'mcp.json');

    let servers = [];
    // Try config first, then mcp.json file
    if (this.config.mcpServers && Array.isArray(this.config.mcpServers)) {
      servers = this.config.mcpServers;
    } else {
      try {
        const raw = require('fs').readFileSync(mcpPath, 'utf-8');
        servers = JSON.parse(raw);
        if (!Array.isArray(servers)) servers = [];
      } catch { /* no mcp.json */ }
    }

    if (servers.length === 0) return;

    for (const srv of servers) {
      try {
        // 走全局连接池：同一个 server 配置在所有会话间共享一份进程
        const { key, client, tools } = await mcpPool.acquire(srv);
        this.mcpKeys.push(key);

        for (const tool of tools) {
          const toolName = tool.name;
          if (this.tools.hasTool(toolName)) {
            this.pluginErrors.push(`MCP 工具 ${toolName} 与已有工具重名，已跳过`);
            continue;
          }
          // Bind the client so the wrapper can call it
          const clientRef = client;
          this.tools.registerTool(toolName, async (params) => {
            return clientRef.callTool(toolName, params);
          }, {
            type: 'function',
            function: {
              name: toolName,
              description: tool.description || '',
              parameters: tool.schema || { type: 'object', properties: {}, additionalProperties: false },
            },
          });
          this.pluginToolNames.push(toolName);
        }

        this.emit('info', {
          text: `MCP 已连接：${srv.command} (${tools.length} 个工具)`,
        });
      } catch (err) {
        this.pluginErrors.push(`MCP ${srv.command}: ${err.message}`);
        this.emit('info', { text: `MCP 连接失败：${srv.command} — ${err.message}` });
      }
    }
  }

  /** Close all MCP connections. Call on shutdown. */
  async closeMCP() {
    // 只归还引用；池子里还有其他会话在用的话，进程会继续留着
    for (const key of this.mcpKeys) mcpPool.release(key);
    this.mcpKeys = [];
  }

  /**
   * 从上次的 conversation.json 恢复对话历史。
   *
   * 原版 saveConversation 只写不读，等于白存。恢复时要校验结构：
   *   - 每条消息必须有 role 和 content
   *   - tool 消息的 toolCallId 必须能在前面的 assistant(toolCalls) 里找到，
   *     否则原生 API 会拒绝整段请求
   * 校验失败的条目直接丢弃，宁可少恢复也不要发一个必失败的请求。
   *
   * @returns {{restored:number, dropped:number}}
   */
  restoreSession() {
    const dir = this.config.memoryDir || './data';
    const file = require('path').join(dir, 'conversation.json');
    let raw;
    try {
      raw = require('fs').readFileSync(file, 'utf-8');
    } catch {
      return { restored: 0, dropped: 0 };
    }

    let messages;
    try {
      messages = JSON.parse(raw);
    } catch {
      return { restored: 0, dropped: 0 };
    }
    if (!Array.isArray(messages)) return { restored: 0, dropped: 0 };

    const seenCallIds = new Set();
    const history = [];
    let dropped = 0;

    for (const m of messages) {
      if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
        dropped++;
        continue;
      }

      if (m.role === 'tool') {
        // 悬空的 tool 结果：原生 API 会 400，直接丢弃
        if (!m.toolCallId || !seenCallIds.has(m.toolCallId)) {
          dropped++;
          continue;
        }
      }

      if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
        for (const tc of m.toolCalls) {
          if (tc && tc.id) seenCallIds.add(tc.id);
        }
      }

      history.push({
        role: m.role,
        content: m.content,
        ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
        ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
        ...(m.toolName ? { toolName: m.toolName } : {}),
      });
    }

    // 反向校验：assistant 声明的每个 toolCall 都要有对应的 tool 结果。
    // 进程崩溃或旧版本可能在磁盘上留下「有调用、无结果」的半截消息，
    // 直接发给原生 API 会 400，所以恢复时就丢掉。
    const answered = new Set(
      history.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => m.toolCallId),
    );
    const clean = history.filter((m) => {
      if (m.role !== 'assistant' || !Array.isArray(m.toolCalls) || !m.toolCalls.length) return true;
      return m.toolCalls.every((tc) => !tc?.id || answered.has(tc.id));
    });
    dropped += history.length - clean.length;

    // 反向校验丢掉 assistant 后，它前面留下的 tool 结果就成了孤儿。
    // 正向校验时那些 toolCallId 还算"见过"，所以没被丢；不补这一刀，
    // 原生 API 仍会因为 tool 消息没有对应 tool_calls 而 400。
    const finalAnswered = new Set();
    for (const m of clean) {
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)) {
        for (const tc of m.toolCalls) if (tc?.id) finalAnswered.add(tc.id);
      }
    }
    const finalHistory = clean.filter((m) => m.role !== 'tool' || finalAnswered.has(m.toolCallId));
    dropped += clean.length - finalHistory.length;

    this.history = finalHistory;
    this.toolSeq = finalHistory.filter((m) => m.role === 'tool').length;
    return { restored: finalHistory.length, dropped };
  }

  /**
   * emit 'error' 的安全包装。
   * EventEmitter 对 error 事件特殊处理：没有监听器时会直接 throw。
   * 作为库，不能要求调用方必须监听 error 才能不崩。
   */
  _emitError(payload) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', payload);
    } else {
      // 没人监听就降级为普通事件，并把错误写进历史，避免静默丢失
      this.emit('info', { text: payload.message });
      this.history.push({
        role: 'assistant',
        content: `[error] ${payload.message}`,
      });
    }
  }

  abort() {
    if (this.abortCtrl) this.abortCtrl.abort();
  }

  reset() {
    this.history.length = 0;
  }

  // ---------------------------------------------------------- 权限模式

  getPermissionMode() {
    return this.tools.policy.permissionMode || 'workspace';
  }

  /** 'workspace' | 'full' —— 只影响文件访问范围 */
  setPermissionMode(mode) {
    applyPermissionMode(this.tools.policy, mode);
    this.emit('permission', {
      mode,
      label: PERMISSION_MODES[mode].label,
      workspaceRoot: this.tools.policy.workspaceRoot,
    });
    return mode;
  }

  togglePermissionMode() {
    return this.setPermissionMode(this.getPermissionMode() === 'full' ? 'workspace' : 'full');
  }

  // ---------------------------------------------------------- shell 模式
  // 独立于文件权限：shell 能自己 cd / 用绝对路径，开启后等于同时放开文件边界。

  getShellMode() {
    return !!this.tools.policy.allowShell;
  }

  setShellMode(enabled) {
    setShellEnabled(this.tools.policy, enabled);
    this.emit('shellmode', { enabled: this.getShellMode() });
    return this.getShellMode();
  }

  toggleShellMode() {
    return this.setShellMode(!this.getShellMode());
  }

  // ---------------------------------------------------------- 敏感能力（第三维）
  // 会话级：随 Agent 实例销毁，不写盘。设置面板里的默认值另有一套持久化。

  getCaps() {
    return getCaps(this.tools.policy);
  }

  /** patch 形如 { secretPaths: 'deny'|'ask'|'allow', ... } */
  setCaps(patch) {
    const caps = setCaps(this.tools.policy, patch);
    this.emit('caps', { caps });
    return caps;
  }

  setCapGuard(fn) {
    this.tools.setCapGuard(fn);
  }

  // ---------------------------------------------------------- 模型 / 提供商

  /** 当前会话实际用于请求的 provider + model */
  connection() {
    // CLI 显式 --url / --key / --model 优先级最高
    if (this.connectionOverride) {
      const o = this.connectionOverride;
      return {
        providerId: 'cli',
        providerName: 'CLI',
        protocol: 'openai-chat',
        url: o.url || this.config.llmUrl,
        apiKey: o.apiKey !== undefined ? o.apiKey : (this.config.llmApiKey || ''),
        headers: {},
        model: this.modelName || o.model || this.config.model,
        models: o.model ? [o.model] : [],
      };
    }

    // 只有用户真的写过 providers.json 才以它为准。否则不能让 store 里
    // 自动生成的 legacy 默认项盖掉调用方传入的 config.llmUrl / model。
    const configured = this.providerId
      && this.providers.configFile
      && fs.existsSync(this.providers.configFile);
    if (configured) {
      // 另一会话可能删掉了这个 provider；静默回退，别让整轮请求炸掉
      const p = this.providers.get(this.providerId);
      if (p && p.enabled !== false) {
        return this.providers.connection({
          providerId: this.providerId,
          model: this.modelName,
        });
      }
      this.providerId = null;
    }
    // 没有配置 provider 时退回旧环境变量，保持兼容
    return {
      providerId: 'legacy',
      providerName: 'LLM_URL',
      protocol: 'openai-chat',
      url: this.config.llmUrl,
      apiKey: this.config.llmApiKey,
      headers: {},
      model: this.modelName || this.config.model,
      models: [],
    };
  }

  // ---------------------------------------------------------- 撤销 / 审批

  /** 撤销本会话最近 N 次文件写入 */
  undo(steps = 1) {
    const r = this.snapshots.undo(steps);
    if (r.undone > 0) {
      this.emit('undo', r);
      // 文件内容变了，历史里对文件的描述可能已过期，提示上层重新读
      this.emit('info', {
        text: `已撤销 ${r.undone} 次写入：${r.results.map((x) => path.basename(x.path)).join('、')}`,
      });
    } else if (r.blocked || r.failed) {
      // 整批阻断或失败也要告诉用户，不能静默
      this.emit('info', { text: r.reason || '撤销未执行' });
    }
    return r;
  }

  /** 剩余可撤销步数 */
  undoDepth() {
    return this.snapshots.list().length;
  }

  /**
   * 写盘前审批钩子。传 null 表示不审批（CLI 默认）。
   * GUI 会注册一个弹窗确认的异步函数。
   */
  setWriteGuard(fn) {
    this.writeGuard = fn || null;
    this.tools.setGuard(fn || null);
  }

  setApprovalGuard(fn) {
    this.tools.setApprovalGuard(fn || null);
  }

  getModelInfo() {
    const c = this.connection();
    return {
      providerId: c.providerId,
      providerName: c.providerName,
      model: c.model,
      protocol: c.protocol,
      url: c.url,
      // 没有任何 provider 配置、走环境变量兜底时，界面要提示用户去配置
      legacy: c.providerId === 'legacy',
    };
  }

  /** 切换当前会话的提供商；不带 model 时用该 provider 的首个模型 */
  useProvider(id, model = null) {
    const p = this.providers.get(id);
    if (!p) throw new Error(`没有这个提供商：${id}`);
    this.providerId = id;
    this.modelName = model || (p.models || [])[0] || this.config.model;
    // 协议不支持原生工具时，让调用层自己降级；这里重置标志以便重新探测
    this.nativeTools = this.config.enableNativeTools !== false;
    this.emit('modelchange', this.getModelInfo());
    return this.getModelInfo();
  }

  /** 真正改变请求里的 model（不是只改界面标签） */
  useModel(model) {
    if (!model) throw new Error('模型名不能为空');
    this.modelName = String(model);
    this.emit('modelchange', this.getModelInfo());
    return this.getModelInfo();
  }

  listProviders() {
    return this.providers.list();
  }

  addProvider(spec, opts) {
    return this.providers.add(spec, opts);
  }

  updateProvider(id, patch) {
    return this.providers.update(id, patch);
  }

  removeProvider(id) {
    if (this.providerId === id) {
      const next = this.providers.list().find((p) => p.id !== id);
      this.providerId = next?.id || null;
      this.modelName = this.config.model;
    }
    return this.providers.remove(id);
  }

  listModels() {
    const c = this.connection();
    return c.models || [];
  }

  // ---------------------------------------------------------- 附件

  /**
   * 读一个文件作为对话附件。走和工具完全相同的路径沙箱，
   * 因此 .env / .git / 越界路径一样会被拒。
   * @param {string} userPath
   * @returns {{path:string, absPath:string, bytes:number, truncated:boolean, content:string}}
   */
  attachFile(userPath) {
    const policy = this.tools.policy;
    const abs = resolveSafePath(userPath, policy);

    let st;
    try { st = fs.statSync(abs); } catch { throw new Error(`文件不存在：${userPath}`); }
    if (!st.isFile()) throw new Error(`不是文件：${userPath}`);

    // 附件同样受敏感文件策略约束：私钥/凭据目录直接拒绝，
    // .env 等配置脱敏后再给模型，否则显式 @ 一下就把密钥原文送出去了。
    const kind = classifySensitiveFile(abs);
    if (kind === 'secret') throw new Error(`该文件受保护，不能作为附件：${userPath}`);

    // 单个附件上限 64KB —— 再多就是浪费上下文，模型也读不完
    const limit = Math.min(policy.maxFileBytes || 2 * 1024 * 1024, 64 * 1024);
    const buf = fs.readFileSync(abs);
    const truncated = buf.length > limit;
    let content = buf.subarray(0, limit).toString('utf-8');
    if (kind === 'config') content = redactContent(content, abs);

    return {
      path: displayPath(abs, policy),
      absPath: abs,
      bytes: buf.length,
      truncated,
      content,
      ...(kind === 'config' ? { redacted: true } : {}),
    };
  }

  /** 把历史转成 messages 数组；按当前模式选择 tool 消息格式 */
  buildMessages(userInput) {
    // 系统提示词 + 激活技能的追加内容
    let systemContent = buildSystemPrompt({
      nativeTools: this.nativeTools,
      schemas: this._getAllowedToolSchemas(),
    });
    const activeSkillPrompts = [];
    for (const name of this.activeSkills) {
      const skill = this.skills.find((s) => s.name === name);
      if (skill) {
        activeSkillPrompts.push(`## Active Skill: ${skill.name}\n${skill.prompt}`);
      }
    }
    if (activeSkillPrompts.length) {
      systemContent += '\n\n---\n\n' + activeSkillPrompts.join('\n\n---\n\n');
    }
    const msgs = [{ role: 'system', content: systemContent }];
    const native = this.nativeTools;

    for (const m of this.history) {
      if (m.role === 'tool') {
        if (native && m.toolCallId) {
          msgs.push({
            role: 'tool',
            tool_call_id: m.toolCallId,
            content: m.content,
          });
        } else {
          msgs.push({
            role: 'user',
            content: `[TOOL RESULT: ${m.toolName || 'tool'}]\n${m.content}`,
          });
        }
        continue;
      }

      if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length && native) {
        msgs.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
          })),
        });
        continue;
      }

      msgs.push({ role: m.role, content: m.content });
    }

    if (userInput) msgs.push({ role: 'user', content: userInput });
    return msgs;
  }

  /** 超预算时压缩上下文 */
  async maybeCompact() {
    const budget = this.config.maxContextTokens;
    if (!budget) return;

    const probe = this.buildMessages('');
    const tokens = estimateMessages(probe);

    if (!shouldCompact(probe, {
      maxTokens: budget,
      threshold: this.config.compactThreshold,
      reserve: this.config.maxTokens,
    })) {
      return;
    }

    const result = await compactHistory({
      history: this.history,
      keepRecent: this.config.compactKeepRecent,
      summarize: async (text) => {
        const c = this.connection();
        const r = await streamChat({
          url: c.url,
          apiKey: c.apiKey,
          model: c.model,
          protocol: c.protocol,
          headers: c.headers,
          messages: [
            { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
          temperature: 0.2,
          maxTokens: 800,
          signal: this.abortCtrl?.signal,
        });
        return r.content || '';
      },
    });

    if (result.compacted) {
      this.history = result.history;
      const after = estimateMessages(this.buildMessages(''));
      this.emit('compaction', { before: tokens, after, dropped: result.dropped });
    }
  }

  /**
   * 跑一轮完整任务。
   * @param {string} userInput
   * @param {object} [opts]
   * @param {Array<{path:string, content:string, truncated?:boolean}>} [opts.attachments]
   */
  async run(userInput, opts = {}) {
    if (this.busy) throw new Error('Agent is busy');
    this.busy = true;
    this.abortCtrl = new AbortController();

    // 轮次标识：同一条用户消息里 spawn 的子代理属于同一批，界面据此分组。
    // 时间+自增序号保证唯一，label 是给用户看的摘要（去掉附件正文）。
    this._turnSeq = (this._turnSeq || 0) + 1;
    this._turn = {
      id: `t${Date.now()}-${this._turnSeq}`,
      label: String(userInput || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '新任务',
      startedAt: Date.now(),
    };

    // 附件拼进 user 消息本体，这样历史里也带着，后续轮次模型仍能看到
    const composed = composeUserContent(userInput, opts.attachments);

    const maxIter = this.config.maxIterations || 20;
    let finalText = '';
    let reason = 'completed';

    // Auto-trigger: if user message matches a skill description, activate it
    this._autoTriggerSkills(userInput);

    this.history.push({ role: 'user', content: composed });

    try {
      for (let iteration = 1; iteration <= maxIter; iteration++) {
        if (this.abortCtrl.signal.aborted) { reason = 'aborted'; break; }

        await this.maybeCompact();

        this.lastContextTokens = estimateMessages(this.buildMessages(''));
        this.emit('context', {
          tokens: this.lastContextTokens,
          budget: this.config.maxContextTokens,
          ratio: this.config.maxContextTokens
            ? this.lastContextTokens / this.config.maxContextTokens
            : 0,
        });

        this.emit('iteration', { n: iteration, max: maxIter });
        this.emit('assistant:start');

        // 本轮对外声明的工具集合要在发请求前冻结：
        // 运行中才注册进来的 MCP / 插件工具不能被调用，模型看到什么就能用什么。
        const stepTools = new Set(this._getAllowedToolSchemas().map((s) => s.function.name));

        let fullText = '';
        // 思考链单独走一条流，不进 StreamRouter（它不是正文，也不参与工具协议解析）
        let fullReasoning = '';
        // fullText 在 onText 里已经更新成包含本 chunk 的累计值，
        // 这里再拼一次 piece 会让气泡尾部多出一段重复文本（流式时会跳动）。
        const router = new StreamRouter((piece) => {
          this.emit('assistant:delta', { delta: piece, text: fullText });
        });

        let nativeCalls = [];
        let llmUsage = null;
        try {
          const result = await this._callLLM({
            messages: this.buildMessages(''),
            router,
            onText: (d, acc) => { fullText = acc; },
            onReasoning: (d, acc) => {
              fullReasoning = acc;
              this.emit('reasoning:delta', { delta: d, text: acc });
            },
          });
          nativeCalls = result.toolCalls || [];
          llmUsage = result.usage || null;
          if (result.content && !fullText) fullText = result.content;
          // 非流式 provider 只在返回值里给整段思考
          if (result.reasoning && !fullReasoning) {
            fullReasoning = result.reasoning;
            this.emit('reasoning:delta', { delta: result.reasoning, text: result.reasoning });
          }
          if (fullReasoning) this.emit('reasoning:end', { text: fullReasoning });
          if (result.usage) this.emit('usage', result.usage);
        } catch (err) {
          if (fullReasoning) this.emit('reasoning:end', { text: fullReasoning });
          // abort 会让 fetch 抛 AbortError。要识别成 'aborted' 而不是 'error'，
          // 否则 UI 显示"出错"而不是"已取消"。
          if (this.abortCtrl?.signal.aborted) {
            reason = 'aborted';
            this.emit('info', { text: '已取消' });
          } else {
            this._emitError({ message: err.message });
            reason = 'error';
          }
          break;
        }

        const outcome = router.finish();
        // 非流式 provider 只给 content，不经过 router；这里兜住，
        // 否则「思考」步骤会空，正文也会丢。
        const text = outcome.text || fullText || '';

        // 原生调用优先；没有原生调用时看文本协议是否命中
        const calls = nativeCalls.length
          ? nativeCalls.map((c) => ({ name: c.name, arguments: c.arguments, id: c.id }))
          : outcome.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments }));

        this.emit('assistant:end', {
          text,
          hasToolCalls: calls.length > 0,
          usage: llmUsage,
        });

        if (!calls.length) {
          finalText = text;
          this.history.push({ role: 'assistant', content: text });
          break;
        }

        this.history.push({
          role: 'assistant',
          content: text,
          ...(nativeCalls.length ? { toolCalls: nativeCalls } : {}),
        });

        if (calls.length && this.abortCtrl.signal.aborted) {
          reason = 'aborted';
          break;
        }

        if (calls.length) {
          // 同一轮里的工具调用互不依赖时并发执行。spawnAsync 让 shell
          // 命令也不再阻塞事件循环，所以这里是真并行。
          const ids = calls.map(() => ++this.toolSeq);
          const signal = this.abortCtrl.signal;

          // 模型的正文就是「思考」步骤，先展示再展示工具
          if (text.trim()) this.emit('thinking', { text });
          this.emit('tools:batch', { count: calls.length, ids });

          // 白名单不能只用来过滤 schema：中转站可以伪造 tool_calls，
          // 真正执行前必须再拦一次，否则技能声明的限制形同虚设。
          const whitelist = this._toolWhitelist();
          const outcomes = await Promise.all(calls.map(async (call, i) => {
            const id = ids[i];
            this.emit('tool:start', { id, name: call.name, args: call.arguments, index: i });

            const started = Date.now();
            const toolResult = await this._executeToolCall(
              call, { signal, turn: this._turn }, whitelist, stepTools,
            );
            const duration = Date.now() - started;

            this.emit('tool:end', {
              id,
              index: i,
              name: call.name,
              ok: toolResult.ok !== false,
              duration,
              result: toolResult,
              preview: summarizeResult(toolResult),
            });

            return { call, toolResult };
          }));

          // 原生 API 要求 tool 结果紧跟对应的 assistant(tool_calls)，
          // 顺序必须和调用一致，不能按完成先后写。
          for (const { call, toolResult } of outcomes) {
            this.history.push({
              role: 'tool',
              toolName: call.name,
              toolCallId: call.id,
              content: JSON.stringify(toolResult).slice(0, 4000),
            });
          }
        }

        if (iteration === maxIter) {
          reason = 'max_iterations';
          this.emit('info', { text: `达到最大迭代次数 (${maxIter})，任务可能未完成` });
        }
      }
    } catch (err) {
      if (this.abortCtrl?.signal.aborted) {
        reason = 'aborted';
      } else {
        this._emitError({ message: err.message });
        reason = 'error';
      }
    } finally {
      this.busy = false;
      this.abortCtrl = null;

      // 任务没完成且这一轮一条回复都没产生时，丢掉刚 push 的 user 消息。
      // 否则历史里会留下"问了但没人答"的孤立消息，污染下一轮上下文。
      // 只看最后一条而不是 history.length===1 —— 恢复过历史的会话里，
      // 这个条件永远不成立，取消时会把孤立的用户消息留在磁盘上。
      const last = this.history[this.history.length - 1];
      if (reason !== 'completed' && reason !== 'max_iterations'
        && last?.role === 'user' && last.content === composed) {
        this.history.pop();
      }

      // 兜底：最后一条是带 toolCalls 的 assistant 却没有对应的 tool 结果，
      // 说明刚好在「已 push 调用、还没执行」之间被中止。这种半截消息落盘后，
      // 下一次原生请求会因为没有 tool 响应而被 API 拒绝。
      const tail = this.history[this.history.length - 1];
      if (tail?.role === 'assistant' && Array.isArray(tail.toolCalls) && tail.toolCalls.length) {
        this.history.pop();
      }

      try {
        this.memory.saveConversation(this.history);
      } catch { /* ignore */ }
      this.emit('done', { reason, text: finalText });
      return { text: finalText, reason };
    }
  }

  /**
   * 调 LLM。原生工具模式失败且判定为"不支持 tools"时，自动降级重试一次。
   */
  /**
   * Get tool schemas, filtered by active skills' whitelists.
   * If any active skill declares a tools list, only those tools are available.
   * Union of all active skills' whitelists is used.
   */
  _toolWhitelist() {
    const active = this.skills.filter(
      (s) => this.activeSkills.has(s.name) && s.tools && s.tools.length > 0
    );
    if (active.length === 0) return { restricted: false, names: new Set() };
    const names = new Set();
    for (const skill of active) {
      for (const t of skill.tools) names.add(t);
    }
    return { restricted: true, names };
  }

  _getAllowedToolSchemas() {
    const allSchemas = this.tools.getToolSchemas();
    const whitelist = this._toolWhitelist();
    // 白名单写了不存在的工具时返回空数组，而不是悄悄退回「全部工具」——
    // 否则声明了限制却拿到全部权限，比不写白名单更危险。
    if (!whitelist.restricted) return allSchemas;
    return allSchemas.filter((s) => whitelist.names.has(s.function.name));
  }

  _getFilteredToolSchemas() {
    return this.nativeTools ? this._getAllowedToolSchemas() : undefined;
  }

  /** 执行前再过一次技能白名单：schema 过滤挡不住伪造的 tool_calls */
  async _executeToolCall(call, ctx, whitelist = this._toolWhitelist(), stepTools = null) {
    if (stepTools && !stepTools.has(call.name)) {
      return {
        ok: false,
        denied: true,
        error: `工具 ${call.name} 不是本轮开始时声明的工具；下一轮再试`,
      };
    }
    if (whitelist.restricted && !whitelist.names.has(call.name)) {
      return {
        ok: false,
        denied: true,
        error: `工具 ${call.name} 不在当前技能的白名单内`,
      };
    }
    return this.tools.execute(call.name, call.arguments, ctx);
  }

  async _callLLM({ messages, router, onText, onReasoning }) {
    const tools = this._getFilteredToolSchemas();
    const c = this.connection();

    const attempt = (useTools) => streamChat({
      url: c.url,
      apiKey: c.apiKey,
      model: c.model,
      protocol: c.protocol,
      headers: c.headers,
      messages,
      tools: useTools ? tools : undefined,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
      signal: this.abortCtrl.signal,
      onDelta: (delta, acc) => {
        onText(delta, acc);
        router.push(delta);
      },
      onReasoning: (delta, acc) => {
        if (onReasoning) onReasoning(delta, acc);
      },
      onRetry: (info) => this.emit('retry', info),
      onReset: () => {
        // 重试前丢弃这一轮已经解析/显示的内容
        router.reset();
        if (onText) onText('', '');
        if (onReasoning) onReasoning('', '');
        this.emit('assistant:rewrite', {});
        this.emit('reasoning:rewrite', {});
      },
    });

    try {
      return await attempt(true);
    } catch (err) {
      if (!this.nativeTools) throw err;

      const status = err instanceof LLMError ? err.status : undefined;
      const msg = String(err.message || '');

      // 只有明确提到 tools/tool_calls/function calling 的 4xx 才视为"不支持原生工具"。
      // 不能用泛泛的 /tool|function/ —— API key 报错里的 "function access" 会误命中，
      // 那会导致错误地被降级，掩盖真正的认证问题。
      const toolRejected = status === 400 || status === 404 || status === 422;
      const mentionsTools = /\btools?\b|tool_calls|function[_ -]?call/i.test(msg);
      const unsupported = toolRejected && mentionsTools;

      if (!unsupported) throw err;

      this.nativeTools = false;
      this.emit('info', { text: '该服务端不支持原生工具调用，已降级为文本协议' });

      // 第一次尝试可能已经往 router 写了一半内容；不重置的话降级重试
      // 会把两份输出拼在一起。同时回滚这一轮已 emit 的文本。
      router.reset();
      if (onText) onText('', '');
      if (onReasoning) onReasoning('', '');
      this.emit('assistant:rewrite', {});
      this.emit('reasoning:rewrite', {});

      return attempt(false);
    }
  }
}

/** 给 UI 用的一行结果摘要 */
function summarizeResult(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.ok === false) return String(result.error || 'failed').slice(0, 120);
  if (typeof result.output === 'string') {
    const firstLine = result.output.trim().split('\n')[0] || '';
    return firstLine.slice(0, 120);
  }
  if (Array.isArray(result.items)) return `${result.items.length} 项`;
  if (Array.isArray(result.matches)) return `${result.matches.length} 处匹配`;
  if (typeof result.applied === 'number') {
    return `改动 ${result.applied} 处 (+${result.added} -${result.removed})`;
  }
  if (typeof result.content === 'string') return `${result.content.length} 字符`;
  return 'ok';
}

module.exports = {
  Agent, parseToolCalls, StreamRouter, summarizeResult,
  estimateTokens, estimateMessages,
};
