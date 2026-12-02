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
const { spawnSync } = require('child_process');

const { loadPolicy } = require('../security/policy');
const {
  resolveSafePath, SecurityError, displayPath, isDenied, globToRegex,
} = require('../security/path');
const { applyEdits, summarizeDiff } = require('./edit');
const { TOOL_SCHEMAS } = require('./schemas');

// 命令名只允许这些字符 —— 杜绝 "node; rm -rf /" 这类注入
const SAFE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;
// argv 模式下参数原样传递，只有控制字符真正危险
const CONTROL_RE = /[\0\r\n]/;
// 仅在退回 shell 执行时才需要额外拦截 cmd.exe 的展开符
const WIN_SHELL_META_RE = /["%^&|<>]/;

class ToolRegistry {
  constructor(policy) {
    this.policy = policy || loadPolicy();
    this.tools = new Map();
    this._registerDefaults();
  }

  _registerDefaults() {
    this.registerTool('read_file', this._readFile.bind(this));
    this.registerTool('edit_file', this._editFile.bind(this));
    this.registerTool('write_file', this._writeFile.bind(this));
    this.registerTool('list_dir', this._listDir.bind(this));
    this.registerTool('exec_command', this._execCommand.bind(this));
    this.registerTool('search_code', this._searchCode.bind(this));
  }

  registerTool(name, fn) { this.tools.set(name, fn); }
  unregisterTool(name) { this.tools.delete(name); }
  listTools() { return Array.from(this.tools.keys()); }

  /** 供原生 function calling 使用的 schema（只包含已注册的工具） */
  getToolSchemas() {
    const names = new Set(this.tools.keys());
    return TOOL_SCHEMAS.filter((s) => names.has(s.function.name));
  }

  async execute(name, params) {
    const fn = this.tools.get(name);
    if (!fn) return { ok: false, error: `Tool not found: ${name}` };
    try {
      return await fn(params || {});
    } catch (err) {
      const denied = err instanceof SecurityError;
      return {
        ok: false,
        error: err.message,
        ...(denied ? { denied: true } : {}),
      };
    }
  }

  // ---------------------------------------------------------------- 文件

  _readFile(params) {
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

    const content = fs.readFileSync(abs, 'utf-8');
    return {
      ok: true,
      content,
      path: displayPath(abs, this.policy),
      bytes: st.size,
    };
  }

  _editFile(params) {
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

    fs.writeFileSync(abs, result.content, 'utf-8');
    const diff = summarizeDiff(before, result.content);

    return {
      ok: true,
      path: displayPath(abs, this.policy),
      applied: result.applied,
      added: diff.added,
      removed: diff.removed,
    };
  }

  _writeFile(params) {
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

    fs.writeFileSync(abs, content, 'utf-8');
    return { ok: true, path: displayPath(abs, this.policy), bytes };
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

  _execCommand(params) {
    const { command, args, cwd } = params;
    if (typeof command !== 'string' || !command) {
      return { ok: false, error: 'command 必须是非空字符串' };
    }

    const cmdName = path.basename(command).toLowerCase();
    if (!SAFE_COMMAND_RE.test(command)) {
      return { ok: false, error: 'command 含非法字符，不允许 shell 语法', denied: true };
    }

    const blocked = this.policy.blockedCommands || [];
    if (blocked.includes(cmdName) || blocked.includes(command.toLowerCase())) {
      return { ok: false, error: `命令被安全策略禁止：${cmdName}`, denied: true };
    }
    const allowed = this.policy.allowedCommands || [];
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
        if (this.policy.allowShell && WIN_SHELL_META_RE.test(a)) {
          throw new SecurityError('shell 模式下参数含危险字符，已拒绝');
        }
        return a;
      });
    }

    const cwdAbs = resolveSafePath(cwd || '.', this.policy);

    let result = spawnSync(command, argList, {
      cwd: cwdAbs,
      encoding: 'utf-8',
      timeout: this.policy.commandTimeoutMs,
      shell: false,
      input: '',
      // maxBuffer 必须远大于展示上限，否则进程会因为输出稍多被 ENOBUFS 杀掉；
      // 真正的截断在下面对 stdout/stderr 做。
      maxBuffer: Math.max(1024 * 1024, this.policy.maxOutputChars * 20),
    });

    // Windows 上 npm/npx 是 .cmd，shell:false 可能找不到。
    // 只有显式开启 AGENT_ALLOW_SHELL 才允许退回 shell，且参数已校验过。
    if (result.error && result.error.code === 'ENOENT' && process.platform === 'win32') {
      if (this.policy.allowShell) {
        const quoted = [command, ...argList].map((a) => `"${a.replace(/"/g, '""')}"`).join(' ');
        result = spawnSync(quoted, {
          cwd: cwdAbs,
          encoding: 'utf-8',
          timeout: this.policy.commandTimeoutMs,
          shell: true,
          input: '',
          // maxBuffer 必须远大于展示上限，否则进程会因为输出稍多被 ENOBUFS 杀掉；
      // 真正的截断在下面对 stdout/stderr 做。
      maxBuffer: Math.max(1024 * 1024, this.policy.maxOutputChars * 20),
        });
      } else {
        return {
          ok: false,
          error: `找不到命令 ${command}。Windows 上若需运行 .cmd，请设置 AGENT_ALLOW_SHELL=1`,
        };
      }
    }

    if (result.error) {
      return {
        ok: false,
        error: result.error.message,
        ...(result.error.code === 'ETIMEDOUT' ? { timeout: true } : {}),
      };
    }

    const limit = this.policy.maxOutputChars;
    const output = String(result.stdout || '').slice(0, limit);
    const stderr = String(result.stderr || '').slice(0, limit);
    const truncated = (result.stdout || '').length > limit || (result.stderr || '').length > limit;

    return {
      ok: result.status === 0,
      output,
      stderr,
      command: [command, ...argList].join(' '),
      exitCode: result.status,
      ...(truncated ? { truncated: true } : {}),
    };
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
          lines = fs.readFileSync(full, 'utf-8').split(/\r?\n/);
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
