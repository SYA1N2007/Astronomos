'use strict';

/**
 * 加固后的工具注册表。
 *
 * 相对原版的改动：
 *   - 所有路径参数经过路径沙箱（穿越 / 符号链接 / .env / .git 全部拦截）
 *   - exec_command 不再拼 shell 字符串，改用 spawnSync + argv 数组
 *   - 命令走白名单 + 黑名单，危险解释器默认禁止
 *   - search_code 改为纯 Node 递归搜索，彻底移除 shell grep
 *   - 文件大小、输出长度、搜索结果数都有上限
 *
 * 注意：node / python 这类解释器本身就能执行任意代码，白名单挡不住。
 * 它们留在列表里是为了可用性；真正的边界是「工作区目录 + 无 shell」。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { unifiedDiff } = require('../safety/snapshots');

const { loadPolicy } = require('../security/policy');
const { validateOutput } = require('./output-schema');
const {
  CAP_LABELS, classifySensitiveFile, redactContent, isInlineCode, isNetworkTool,
  getCaps, audit,
} = require('../security/capabilities');
const {
  resolveSafePath, SecurityError, displayPath, isDenied, globToRegex,
} = require('../security/path');
const { applyEdits, summarizeDiff } = require('./edit');
const { TOOL_SCHEMAS } = require('./schemas');

const EMPTY_PARAMS = { type: 'object', properties: {}, additionalProperties: false };

/** 插件/MCP 传来的 schema 可能是标准 function 包装，也可能只是参数 JSON Schema */
function normalizeToolSchema(name, schema) {
  if (!schema || typeof schema !== 'object') return null;
  if (schema.type === 'function' && schema.function) {
    return {
      type: 'function',
      function: {
        ...schema.function,
        name: schema.function.name || name,
        description: schema.function.description || '',
        parameters: schema.function.parameters || EMPTY_PARAMS,
      },
    };
  }
  return {
    type: 'function',
    function: {
      name,
      description: schema.description || '',
      parameters: schema.parameters || schema,
    },
  };
}

// 命令名只允许这些字符 —— 杜绝 "node; rm -rf /" 这类注入
const SAFE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;
// argv 模式下参数原样传递，只有控制字符真正危险
const CONTROL_RE = /[\0\r\n]/;
// shell 模式下仍要拦的构造：命令替换 / 进程替换 / heredoc。
// 它们会让「按命令位置检查阻止名单」的静态分析失效。
const SHELL_EVASION_RE = /\$\(|`|<\(|>\(|<</;

/** 按 shell 分隔符拆开，逐段取命令名；能力检查也要用这个，不能只看第一段 */
function shellSegments(commandLine) {
  const out = [];
  for (const seg of String(commandLine || '').split(/[|&;\n]/)) {
    const text = seg.trim().replace(/^[("']+/, '');
    if (!text) continue;
    const parts = text.split(/\s+/);
    let i = 0;
    // 跳过 FOO=bar 这类前缀
    while (i < parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[i])) i++;
    const first = (parts[i] || '').replace(/^["']|["']$/g, '');
    if (!first) continue;
    out.push({ name: path.basename(first).toLowerCase(), args: parts.slice(i + 1) });
  }
  return out;
}

function blockedInShell(commandLine, blocked) {
  if (!Array.isArray(blocked) || !blocked.length) return null;
  for (const { name } of shellSegments(commandLine)) {
    if (blocked.includes(name)) return name;
  }
  return null;
}

/** shell 模式下给参数加引号，避免参数被当成命令语法 */
function shellQuote(arg) {
  if (process.platform === 'win32') return '"' + arg.replace(/"/g, '""') + '"';
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function formatExecResult(result, commandLine, limit) {
  if (result.error) {
    return {
      ok: false,
      error: result.error.message,
      command: commandLine,
      ...(result.error.code === 'ETIMEDOUT' ? { timeout: true } : {}),
    };
  }
  const output = String(result.stdout || '').slice(0, limit);
  const stderr = String(result.stderr || '').slice(0, limit);
  const truncated = result.hitLimit
    || (result.stdout || '').length > limit
    || (result.stderr || '').length > limit;
  return {
    ok: !result.timedOut && !result.aborted && result.status === 0,
    output,
    stderr,
    command: commandLine,
    exitCode: result.status,
    ...(result.timedOut ? { timeout: true, error: '命令超时' } : {}),
    ...(result.aborted ? { aborted: true } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * 异步起子进程。用 spawn 而不是 spawnSync —— spawnSync 会阻塞事件循环，
 * 多个工具调用就没法真正并行。
 */
function spawnAsync(command, args, options, cap) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, options);
    } catch (err) {
      resolve({ error: err });
      return;
    }

    let stdout = '';
    let stderr = '';
    let hitLimit = false;
    const add = (stream, chunk) => {
      const text = String(chunk);
      if (stream === 'out') {
        if (stdout.length >= cap) { hitLimit = true; return; }
        stdout += text;
        if (stdout.length > cap) { stdout = stdout.slice(0, cap); hitLimit = true; }
      } else {
        if (stderr.length >= cap) { hitLimit = true; return; }
        stderr += text;
        if (stderr.length > cap) { stderr = stderr.slice(0, cap); hitLimit = true; }
      }
    };

    child.stdout?.on('data', (d) => add('out', d));
    child.stderr?.on('data', (d) => add('err', d));

    // 外部 abort（用户按 Ctrl+C）要能杀掉正在跑的子进程
    const signal = options.signal;
    let onAbort = null;
    if (signal) {
      onAbort = () => { try { child.kill(); } catch { /* already gone */ } };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, options.timeoutMs || 30000);

    child.on('error', (err) => {
      clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      resolve({ error: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      resolve({ status: code, stdout, stderr, hitLimit, timedOut, aborted: !!signal?.aborted });
    });

    try { child.stdin?.end(); } catch { /* ignore */ }
  });
}

class ToolRegistry {
  constructor(policy, options = {}) {
    this.policy = policy || loadPolicy();
    this.tools = new Map();
    this.schemas = new Map();
    this.outputs = new Map();
    // 写盘前快照（撤销用）与可选的人工审批钩子
    this.snapshots = options.snapshots || null;
    this.guard = options.guard || null;
    // 通用工具审批钩子：策略里点名的工具在执行前问一次，不依赖写文件的 diff 流程。
    this.approvalGuard = options.approvalGuard || null;
    // 同一轮里的工具是 Promise.all 并行跑的。两个写工具瞄准同一个文件时，
    // 如果各自读一遍 before 再写，后写的会覆盖前一个的改动。
    // 按绝对路径串行化「读-改-写」，不同文件仍然并行。
    this._writeChains = new Map();
    // 敏感能力审批钩子：由 CLI / GUI 注入。没注入时 ask 档一律按 deny 处理，
    // 绝不静默放行——「用户没看到弹窗」不能等同于「用户同意」。
    this.capGuard = options.capGuard || null;
    this._registerDefaults();
  }

  setSnapshots(store) { this.snapshots = store; }
  setGuard(fn) { this.guard = fn; }
  setCapGuard(fn) { this.capGuard = fn; }
  setApprovalGuard(fn) { this.approvalGuard = fn; }

  /**
   * 检查一项敏感能力是否可用。
   * @returns {{allowed:boolean, reason?:string}}
   * deny -> 直接拒绝；ask -> 交给调用方注入的审批钩子（没有则拒绝）；allow -> 放行。
   * 注意这里刻意「不弹窗」：模型可以刷请求，弹窗会被审批疲劳击穿。
   * ask 档必须是一次性的、用户主动发起的授权，不能是模型能反复触发的对话框。
   */
  async checkCap(cap, detail) {
    const mode = getCaps(this.policy)[cap] || 'deny';
    const note = {
      cap,
      mode,
      path: detail?.path || undefined,
      tool: detail?.command ? String(detail.command).split(/\s+/)[0] : undefined,
    };
    if (mode === 'allow') {
      audit(this.policy.workspaceRoot, { ...note, decision: 'allowed' });
      return { allowed: true };
    }
    if (mode === 'deny') {
      audit(this.policy.workspaceRoot, { ...note, decision: 'denied' });
      return { allowed: false, reason: `${CAP_LABELS[cap] || cap} 已被安全策略禁止` };
    }
    if (!this.capGuard) {
      audit(this.policy.workspaceRoot, { ...note, decision: 'denied', why: 'no-guard' });
      return { allowed: false, reason: `${CAP_LABELS[cap] || cap} 需要授权，但当前界面不支持审批` };
    }
    const ok = await this.capGuard({ cap, label: CAP_LABELS[cap] || cap, detail });
    audit(this.policy.workspaceRoot, { ...note, decision: ok ? 'allowed' : 'denied', why: 'prompt' });
    return ok ? { allowed: true } : { allowed: false, reason: `用户拒绝了${CAP_LABELS[cap] || cap}` };
  }

  /**
   * 写盘统一入口：冲突检测 → 审批 → 快照 → 落盘。
   * 返回 { conflict, diff } 供上层展示。
   */
  async _commitWrite({ absPath, before, after, existed, tool }) {
    const conflict = this.snapshots?.detectConflict(absPath) || null;

    // 写敏感文件也要过能力检查，否则模型可以往 .env 里塞假配置再诱导用户读。
    const kind = classifySensitiveFile(absPath);
    if (kind) {
      const verdict = await this.checkCap('secretPaths', { path: displayPath(absPath, this.policy), kind, write: true });
      if (!verdict.allowed) return { ok: false, denied: true, error: verdict.reason };
    }

    if (this.guard && existed) {
      const verdict = await this.guard({
        tool,
        path: displayPath(absPath, this.policy),
        absPath,
        before: before ?? '',
        after,
        diff: unifiedDiff(before ?? '', after),
        conflict,
      });
      if (verdict === false) {
        return { ok: false, denied: true, error: '用户拒绝了这次写入' };
      }
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, after, 'utf-8');

    // 快照必须等写盘成功之后再记。反过来的话，写盘失败（文件被占用、磁盘满）
    // 会留下一条 afterHash 指向「从未落盘的内容」的幽灵快照，
    // 此后每次撤销都会 CAS 不匹配而被永久阻断。
    let snap = { id: null, skipped: 'no_snapshots' };
    if (this.snapshots) {
      try {
        // afterHash 用的是刚写进去的内容：撤销时拿它校验文件有没有被外部改动。
        snap = this.snapshots.recordWithStatus({ absPath, before, after, existed, tool });
      } catch {
        // 快照记不下来不能让写入失败——文件已经落盘了，只是这次退不回去
        snap = { id: null, skipped: 'snapshot_failed' };
      }
    }
    return {
      ok: true,
      snapshotId: snap.id,
      undoable: !snap.skipped,
      ...(snap.skipped ? { undoReason: snap.skipped } : {}),
      conflict,
    };
  }

  _registerDefaults() {
    // 所有内置工具至少承诺返回一个对象且带 ok；其余字段保持开放，
    // 避免为了严格 schema 把现有工具返回结构全改一遍。
    const baseOutput = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: true,
    };
    const builtins = {
      read_file: this._readFile.bind(this),
      edit_file: this._editFile.bind(this),
      write_file: this._writeFile.bind(this),
      list_dir: this._listDir.bind(this),
      exec_command: this._execCommand.bind(this),
      search_code: this._searchCode.bind(this),
    };
    for (const [name, fn] of Object.entries(builtins)) {
      this.registerTool(name, fn, undefined, baseOutput);
    }
  }

  /**
   * 注册工具。
   * @param {string} name
   * @param {Function} fn
   * @param {object} [schema] OpenAI function schema，或裸 JSON Schema。
   *   插件和 MCP 工具必须带 schema，否则模型看不到它——注册了也调不到。
   */
  registerTool(name, fn, schema, outputSchema) {
    this.tools.set(name, fn);
    if (outputSchema) this.outputs.set(name, outputSchema);
    else this.outputs.delete(name);
    const normalized = normalizeToolSchema(name, schema);
    if (normalized) {
      this.schemas.set(name, normalized);
    } else if (!this.schemas.has(name)) {
      // 内置工具：schema 在静态表里，按名字补上
      const builtin = TOOL_SCHEMAS.find((s) => s.function.name === name);
      if (builtin) this.schemas.set(name, builtin);
    }
  }

  unregisterTool(name) {
    this.tools.delete(name);
    this.schemas.delete(name);
    this.outputs.delete(name);
  }

  setOutputSchema(name, schema) {
    if (schema) this.outputs.set(name, schema);
    else this.outputs.delete(name);
  }

  /** 执行后按声明的输出 schema 校验；不支持的 schema 写法会自动跳过 */
  async _runTool(name, params, ctx, fn) {
    const result = await fn(params, ctx);
    const schema = this.outputs.get(name);
    if (!schema) return result;
    const errors = validateOutput(schema, result);
    if (errors.length) {
      return {
        ok: false,
        error: `工具 ${name} 的输出不符合声明: ${errors.join('; ')}`,
      };
    }
    return result;
  }

  hasTool(name) { return this.tools.has(name); }
  listTools() { return Array.from(this.tools.keys()); }

  /** 供原生 function calling 使用的 schema（内置 + 插件 + MCP，只含已注册的） */
  getToolSchemas() {
    const out = [];
    for (const name of this.tools.keys()) {
      const schema = this.schemas.get(name);
      if (schema) out.push(schema);
    }
    return out;
  }

  _toolError(err) {
    const denied = err instanceof SecurityError;
    return {
      ok: false,
      error: err.message,
      ...(denied ? { denied: true } : {}),
    };
  }

  async execute(name, params, ctx = {}) {
    const fn = this.tools.get(name);
    if (!fn) return { ok: false, error: `Tool not found: ${name}` };
    const p = params || {};

    // 需要一次性确认的工具（默认由 GUI 配置），没注入审批钩子时一律拒绝，
    // 不能因为"没弹窗"就当成用户同意。
    const approvalTools = this.policy.approvalTools || [];
    if (approvalTools.includes(name)) {
      if (!this.approvalGuard) {
        return { ok: false, denied: true, error: `工具 ${name} 需要审批，但当前界面不支持` };
      }
      let approved;
      try { approved = await this.approvalGuard({ tool: name, args: p }); }
      catch (err) { return this._toolError(err); }
      if (!approved) {
        return { ok: false, denied: true, error: `用户拒绝了这次 ${name} 执行` };
      }
    }

    // 写工具按目标文件排队；路径无效时让工具自己报错，这里不拦
    let key = null;
    if (name === 'edit_file' || name === 'write_file') {
      try { key = resolveSafePath(p.path || p.filePath, this.policy); } catch { key = null; }
    }
    if (!key) {
      try { return await this._runTool(name, p, ctx, fn); } catch (err) { return this._toolError(err); }
    }

    const prev = this._writeChains.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const chain = prev.then(() => gate);
    this._writeChains.set(key, chain);
    try {
      await prev;
      return await this._runTool(name, p, ctx, fn);
    } catch (err) {
      return this._toolError(err);
    } finally {
      release();
      if (this._writeChains.get(key) === chain) this._writeChains.delete(key);
    }
  }

  // ---------------------------------------------------------------- 文件

  async _readFile(params) {
    const userPath = params.path || params.filePath;
    if (!userPath) return { ok: false, error: 'path is required' };

    const abs = resolveSafePath(userPath, this.policy);
    const st = fs.statSync(abs);
    if (st.isDirectory()) return { ok: false, error: '目标是目录，不是文件' };
    if (st.size > this.policy.maxFileBytes) {
      return {
        ok: false,
        error: `文件过大（${st.size} 字节），上限 ${this.policy.maxFileBytes} 字节`,
      };
    }

    const kind = classifySensitiveFile(abs);
    const raw = fs.readFileSync(abs, 'utf-8');

    if (!kind) {
      return { ok: true, content: raw, path: displayPath(abs, this.policy), bytes: st.size };
    }

    const verdict = await this.checkCap('secretPaths', { path: displayPath(abs, this.policy), kind });

    // 私钥 / cookie / 钱包：任何档都不给原文。allow 档只返回占位结构，
    // 让模型知道文件在、格式是什么，但拿不到可用于外泄的内容。
    if (kind === 'secret') {
      if (!verdict.allowed) return { ok: false, error: verdict.reason, denied: true };
      return {
        ok: true,
        content: `[已脱敏] ${displayPath(abs, this.policy)} 属于私钥/凭据文件，内容不可读取。`,
        path: displayPath(abs, this.policy),
        bytes: st.size,
        redacted: true,
        redactReason: 'secret-file',
      };
    }

    // 配置类（.env / config.json）：
    // - deny：静默脱敏返回（保留 key 名，打掉 value）——"检查配置齐不齐"不会被砍
    // - ask 被拒：同样脱敏返回，不硬拒绝
    // - allow：原文
    if (verdict.allowed) {
      return { ok: true, content: raw, path: displayPath(abs, this.policy), bytes: st.size };
    }
    return {
      ok: true,
      content: redactContent(raw, abs),
      path: displayPath(abs, this.policy),
      bytes: st.size,
      redacted: true,
      redactReason: verdict.reason || 'sensitive-cap',
    };
  }

  async _editFile(params) {
    const userPath = params.path || params.filePath;
    if (!userPath) return { ok: false, error: 'path is required' };

    const edits = Array.isArray(params.edits)
      ? params.edits
      : (params.search !== undefined
        ? [{ search: params.search, replace: params.replace }]
        : null);

    if (!edits) {
      return { ok: false, error: 'edits 必须是 [{search, replace}] 数组' };
    }

    const abs = resolveSafePath(userPath, this.policy);
    const st = fs.statSync(abs);
    if (st.isDirectory()) return { ok: false, error: '目标是目录，不是文件' };
    if (st.size > this.policy.maxFileBytes) {
      return { ok: false, error: `文件过大（${st.size} 字节），请改用更小的目标` };
    }

    const before = fs.readFileSync(abs, 'utf-8');
    const result = applyEdits(before, edits);

    if (!result.ok) {
      return {
        ok: false,
        error: result.error,
        ...(result.details ? { details: result.details } : {}),
      };
    }

    if (Buffer.byteLength(result.content, 'utf-8') > this.policy.maxFileBytes) {
      return { ok: false, error: '编辑后文件超过大小上限' };
    }

    const commit = await this._commitWrite({
      absPath: abs, before, after: result.content, existed: true, tool: 'edit_file',
    });
    if (!commit.ok) return commit;

    const diff = summarizeDiff(before, result.content);

    return {
      ok: true,
      path: displayPath(abs, this.policy),
      applied: result.applied,
      added: diff.added,
      removed: diff.removed,
      snapshotId: commit.snapshotId,
      undoable: commit.undoable,
      ...(commit.undoReason ? { undoReason: commit.undoReason } : {}),
      ...(commit.conflict ? { conflict: commit.conflict } : {}),
    };
  }

  async _writeFile(params) {
    const userPath = params.path || params.filePath;
    if (!userPath || params.content === undefined) {
      return { ok: false, error: 'path and content required' };
    }

    const content = typeof params.content === 'string'
      ? params.content
      : JSON.stringify(params.content, null, 2);

    const bytes = Buffer.byteLength(content, 'utf-8');
    if (bytes > this.policy.maxFileBytes) {
      return {
        ok: false,
        error: `内容过大（${bytes} 字节），上限 ${this.policy.maxFileBytes} 字节`,
      };
    }

    const abs = resolveSafePath(userPath, this.policy);
    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const parentRel = path.relative(this.policy.workspaceRoot, dir);
    if (parentRel && isDenied(parentRel, this.policy)) {
      throw new SecurityError('目标目录受保护');
    }

    const existed = fs.existsSync(abs);
    const before = existed ? fs.readFileSync(abs, 'utf-8') : '';

    const commit = await this._commitWrite({
      absPath: abs, before, after: content, existed, tool: 'write_file',
    });
    if (!commit.ok) return commit;

    return {
      ok: true,
      path: displayPath(abs, this.policy),
      bytes,
      snapshotId: commit.snapshotId,
      undoable: commit.undoable,
      ...(commit.undoReason ? { undoReason: commit.undoReason } : {}),
      ...(commit.conflict ? { conflict: commit.conflict } : {}),
    };
  }

  _listDir(params) {
    const userPath = params.path || '.';
    const abs = resolveSafePath(userPath, this.policy);
    const st = fs.statSync(abs);
    if (!st.isDirectory()) return { ok: false, error: '目标不是目录' };

    const items = fs.readdirSync(abs);
    return {
      ok: true,
      items,
      path: displayPath(abs, this.policy),
      count: items.length,
    };
  }

  // ---------------------------------------------------------------- 命令

  async _execCommand(params, ctx = {}) {
    const { command, args, cwd } = params;
    if (typeof command !== 'string' || !command) {
      return { ok: false, error: 'command 必须是非空字符串' };
    }

    const cmdName = path.basename(command).toLowerCase();
    const blocked = this.policy.blockedCommands || [];
    const allowed = this.policy.allowedCommands || [];

    // 第三维敏感能力：内联代码（node -e 等）和网络外发工具。
    // 这两类能绕过工作区边界，是中转站伪造 tool_calls 时最危险的路径。
    const argsForCheck = Array.isArray(args) ? args : [];
    if (isInlineCode(command, argsForCheck)) {
      const verdict = await this.checkCap('inlineCode', { command, args: argsForCheck });
      if (!verdict.allowed) return { ok: false, error: verdict.reason, denied: true };
    }
    if (isNetworkTool(command, argsForCheck)) {
      const verdict = await this.checkCap('network', { command, args: argsForCheck });
      if (!verdict.allowed) return { ok: false, error: verdict.reason, denied: true };
    }

    // -------------------------------------------------------------- shell 模式
    // 用户显式开启后 command 是完整命令串，可以用管道/重定向。
    // 这是有意降级：whitelist 不再生效，但阻止名单、cwd 沙箱、超时、
    // 输出上限都保留。注意 shell 能自己 cd 或用绝对路径，所以 shell
    // 模式实际上也放开了文件边界——UI 会常驻警示。
    if (this.policy.allowShell) {
      // 一条命令串里可以有 echo ok; curl ... ——只查第一段会被分号绕过。
      // 逐段取命令名查能力，任何一段要外发/内联执行都必须过对应的授权。
      for (const seg of shellSegments(command)) {
        if (isInlineCode(seg.name, seg.args)) {
          const verdict = await this.checkCap('inlineCode', { command });
          if (!verdict.allowed) return { ok: false, error: verdict.reason, denied: true };
        }
        if (isNetworkTool(seg.name, seg.args)) {
          const verdict = await this.checkCap('network', { command });
          if (!verdict.allowed) return { ok: false, error: verdict.reason, denied: true };
        }
      }
      if (SHELL_EVASION_RE.test(command)) {
        return {
          ok: false,
          error: 'shell 模式下不允许命令替换 / 进程替换 / heredoc',
          denied: true,
        };
      }
      const bad = blockedInShell(command, blocked);
      if (bad) {
        return {
          ok: false,
          error: `shell 模式下命令被安全策略禁止：${bad}`,
          denied: true,
        };
      }
      if (args !== undefined && args !== null && !Array.isArray(args)) {
        return { ok: false, error: 'args 必须是字符串数组' };
      }
      const extra = (args || []).map((a) => {
        if (typeof a !== 'string') throw new SecurityError('args 只能包含字符串');
        if (CONTROL_RE.test(a)) throw new SecurityError('参数含控制字符，已拒绝');
        return shellQuote(a);
      });
      const commandLine = command + (extra.length ? ' ' + extra.join(' ') : '');
      const shellCwd = resolveSafePath(cwd || '.', this.policy);

      const result = await spawnAsync(commandLine, [], {
        cwd: shellCwd,
        encoding: 'utf-8',
        timeoutMs: this.policy.commandTimeoutMs,
        shell: true,
        signal: ctx.signal,
      }, Math.max(1024 * 1024, this.policy.maxOutputChars * 20));
      return formatExecResult(result, commandLine, this.policy.maxOutputChars);
    }

    // ------------------------------------------------------------ argv 模式（默认）
    if (!SAFE_COMMAND_RE.test(command)) {
      return { ok: false, error: 'command 含非法字符，不允许 shell 语法', denied: true };
    }
    if (blocked.includes(cmdName) || blocked.includes(command.toLowerCase())) {
      return { ok: false, error: `命令被安全策略禁止：${cmdName}`, denied: true };
    }
    if (allowed.length && !allowed.includes(cmdName)) {
      return { ok: false, error: `命令不在白名单：${cmdName}`, denied: true };
    }

    let argList = [];
    if (args !== undefined && args !== null) {
      if (!Array.isArray(args)) {
        return { ok: false, error: 'args 必须是字符串数组（不能用字符串）' };
      }
      argList = args.map((a) => {
        if (typeof a !== 'string') throw new SecurityError('args 只能包含字符串');
        if (CONTROL_RE.test(a)) throw new SecurityError('参数含控制字符，已拒绝');
        // 这里不需要拦 " | & 之类：shell:false + argv 数组，它们只是普通字符
        return a;
      });
    }

    const cwdAbs = resolveSafePath(cwd || '.', this.policy);
    const result = await spawnAsync(command, argList, {
      cwd: cwdAbs,
      encoding: 'utf-8',
      timeoutMs: this.policy.commandTimeoutMs,
      shell: false,
      signal: ctx.signal,
    }, Math.max(1024 * 1024, this.policy.maxOutputChars * 20));

    // Windows 上 npm/npx 是 .cmd，shell:false 找不到。
    // 关闭 shell 时给明确提示，不悄悄退回 shell；要跑 .cmd 请显式开 shell。
    if (result.error && result.error.code === 'ENOENT' && process.platform === 'win32') {
      return {
        ok: false,
        error: `找不到命令 ${command}。Windows 上若需运行 .cmd，请用 /shell on 开启 shell 模式`,
      };
    }

    return formatExecResult(result, [command, ...argList].join(' '), this.policy.maxOutputChars);
  }

  // ---------------------------------------------------------------- 搜索

  _searchCode(params) {
    const { dir, pattern, include, exclude } = params;
    if (!dir || !pattern) return { ok: false, error: 'dir and pattern required' };
    if (typeof pattern !== 'string' || pattern.length > this.policy.maxPatternChars) {
      return { ok: false, error: 'pattern 过长', denied: true };
    }

    let regex;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      return { ok: false, error: `无效的正则：${err.message}` };
    }

    const rootAbs = resolveSafePath(dir, this.policy);
    const includeRe = include ? globToRegex(include) : null;
    const excludeRe = exclude ? globToRegex(exclude) : null;

    const matches = [];
    const stack = [rootAbs];
    let scanned = 0;

    while (stack.length && matches.length < this.policy.maxSearchResults) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (matches.length >= this.policy.maxSearchResults) break;

        // 不跟随符号链接 —— 防止借此逃出工作区
        if (entry.isSymbolicLink()) continue;

        const full = path.join(cur, entry.name);
        const relFromRoot = path.relative(this.policy.workspaceRoot, full);
        if (relFromRoot && isDenied(relFromRoot, this.policy)) continue;

        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;

        const relFromSearch = path.relative(rootAbs, full).split(path.sep).join('/');
        if (includeRe && !(
          includeRe.test(entry.name) || includeRe.test(relFromSearch)
        )) continue;
        if (excludeRe && (
          excludeRe.test(entry.name) || excludeRe.test(relFromSearch)
        )) continue;

        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size > this.policy.maxSearchFileBytes) continue;

        scanned++;
        let lines;
        try {
          // 敏感文件先脱敏再搜索：不能让 search_code 成为读取密钥值的后门。
          // 私钥/cookie 类整个跳过，配置类脱敏后仍可搜到字段名。
          const kind = classifySensitiveFile(full);
          if (kind === 'secret') continue;
          const text = kind === 'config'
            ? redactContent(fs.readFileSync(full, 'utf-8'), full)
            : fs.readFileSync(full, 'utf-8');
          lines = text.split(/\r?\n/);
        } catch { continue; }

        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            matches.push(`${relFromSearch}:${i + 1}:${lines[i].trim().slice(0, 200)}`);
            if (matches.length >= this.policy.maxSearchResults) break;
          }
          regex.lastIndex = 0;
        }
      }
    }

    return {
      ok: true,
      matches,
      pattern,
      dir: displayPath(rootAbs, this.policy),
      scannedFiles: scanned,
      ...(matches.length >= this.policy.maxSearchResults ? { truncated: true } : {}),
    };
  }
}

module.exports = { ToolRegistry };
