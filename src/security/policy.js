'use strict';

/**
 * 安全策略。所有限制集中在这里，通过环境变量覆盖。
 *
 * 威胁模型：LLM 的输入可能被它读到的文件内容污染（提示注入），
 * 因此不能信任模型传来的工具参数。工具层必须自己设边界。
 */

const path = require('path');
const { DEFAULT_CAPS, normalizeMode } = require('./capabilities');

function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

function envNumber(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function envList(name, fallback) {
  const v = process.env[name];
  if (!v) return fallback;
  return v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// 默认允许的命令：都是解析参数执行的，不带 shell 就不会被注入
const DEFAULT_ALLOWED_COMMANDS = [
  'node', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3',
  'git', 'ls', 'dir', 'pwd', 'cat', 'type', 'echo',
  'grep', 'find', 'head', 'tail', 'sort', 'wc',
  'tsc', 'eslint', 'pytest',
];

// 无论白名单如何都禁止：能绕过边界或直接执行任意命令串的程序
const DEFAULT_BLOCKED_COMMANDS = [
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh',
  'sh', 'bash', 'zsh', 'eval', 'exec',
  'rm', 'rmdir', 'del', 'erase', 'rd',
  'format', 'diskpart', 'bcdedit', 'vssadmin', 'cipher',
  'shutdown', 'taskkill', 'reg', 'regedit', 'net', 'sc',
];

/**
 * 工作区内禁止工具触碰的路径（glob 风格，相对工作区根）。
 * .env 不再在这里无条件拒绝：它由 sensitiveCaps.secretPaths 管，
 * deny 档也能脱敏读取（保留字段名、打掉 value），这样"检查配置有没有配齐"
 * 这个正当需求不会被安全策略砍掉。
 */
const DEFAULT_DENIED_PATHS = [
  '.git/**',
  '**/.git/**',
];

/**
 * 权限模式。只影响「文件能访问到哪」，不动命令白名单——
 * 完全访问也不放开 shell，那是另一条独立开关（AGENT_ALLOW_SHELL）。
 */
const PERMISSION_MODES = {
  workspace: { label: '仅工作区', allowOutsideWorkspace: false },
  full: { label: '完全访问', allowOutsideWorkspace: true },
};

function applyPermissionMode(policy, mode) {
  const m = PERMISSION_MODES[mode];
  if (!m) throw new Error(`未知权限模式：${mode}`);
  policy.permissionMode = mode;
  policy.allowOutsideWorkspace = m.allowOutsideWorkspace;
  return policy;
}

/**
 * shell 模式是独立于文件权限的第二道开关。
 * 开启后 exec_command 接受完整 shell 字符串，且 shell 能绕过工作区边界，
 * 所以调用方必须在 UI 上常驻提示，不能让人忘了自己开的是哪一档。
 */
function setShellEnabled(policy, enabled) {
  policy.allowShell = !!enabled;
  return policy;
}

function loadPolicy(overrides = {}) {
  const root = process.env.AGENT_WORKSPACE || process.cwd();

  const policy = {
    workspaceRoot: path.resolve(root),

    // 工具能否访问工作区之外的路径
    allowOutsideWorkspace: envBool('AGENT_ALLOW_OUTSIDE', false),

    // Windows 上 npm/npx 是 .cmd，需要 shell 才能启动。
    // 默认关闭；开启时仍会严格校验参数，不允许任何 shell 元字符。
    allowShell: envBool('AGENT_ALLOW_SHELL', false),

    allowedCommands: envList('AGENT_ALLOW_COMMANDS', DEFAULT_ALLOWED_COMMANDS),
    blockedCommands: envList('AGENT_BLOCK_COMMANDS', DEFAULT_BLOCKED_COMMANDS),
    deniedPaths: envList('AGENT_DENIED_PATHS', DEFAULT_DENIED_PATHS),
    // 需要一次性确认的工具。默认空：CLI 没有审批通道，不能一上来就拒绝所有命令。
    approvalTools: envList('AGENT_APPROVAL_TOOLS', []),

    maxFileBytes: envNumber('AGENT_MAX_FILE_BYTES', 2 * 1024 * 1024),
    maxOutputChars: envNumber('AGENT_MAX_OUTPUT_CHARS', 20000),
    maxSearchResults: envNumber('AGENT_MAX_SEARCH_RESULTS', 50),
    maxSearchFileBytes: envNumber('AGENT_MAX_SEARCH_FILE_BYTES', 1024 * 1024),
    commandTimeoutMs: envNumber('AGENT_COMMAND_TIMEOUT', 30000),
    maxPatternChars: 200,

    // 第三维：敏感能力，独立于文件范围和 shell 模式
    sensitiveCaps: { ...DEFAULT_CAPS },

    ...overrides,
  };

  const caps = policy.sensitiveCaps || {};
  policy.sensitiveCaps = {
    secretPaths: normalizeMode(caps.secretPaths),
    inlineCode: normalizeMode(caps.inlineCode),
    network: normalizeMode(caps.network),
  };

  // permissionMode 由实际生效的 allowOutsideWorkspace 推导，避免两个字段打架
  policy.permissionMode = policy.allowOutsideWorkspace ? 'full' : 'workspace';
  return policy;
}

module.exports = {
  loadPolicy,
  applyPermissionMode,
  setShellEnabled,
  PERMISSION_MODES,
  DEFAULT_ALLOWED_COMMANDS,
  DEFAULT_BLOCKED_COMMANDS,
  DEFAULT_DENIED_PATHS,
  DEFAULT_CAPS,
};
