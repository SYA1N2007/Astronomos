'use strict';

/**
 * 敏感能力：与「文件访问范围」「shell 模式」正交的第三维权限。
 *
 * 威胁模型：模型输出（或中转站伪造的 tool_calls）不可信。
 * 所以这些能力不能被模型「申请」——没有弹窗让点，只有用户主动在设置里开。
 *
 * 三项能力，各三档：
 *   deny  拒绝（默认）—— 静默拒绝，不弹窗，避免审批疲劳
 *   ask   询问 —— 弹窗给用户决定（保留，但一般不推荐）
 *   allow 允许 —— 用户显式授权后的状态
 *
 * 设计要点：
 *  - 密钥类文件（私钥、cookie、钱包）永远 deny，即使 allow 档也只脱敏不原文；
 *  - 配置文件（.env）在 deny 档仍可读，但 value 打码——模型能检查有没有这项配置，
 *    却拿不到值。这样「硬拒绝」不会把「检查配置」这个正当需求一起砍掉。
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const CAP_KEYS = ['secretPaths', 'inlineCode', 'network'];
const CAP_MODES = ['deny', 'ask', 'allow'];

const CAP_LABELS = {
  secretPaths: '敏感路径读取',
  inlineCode: '内联代码执行',
  network: '网络外发',
};

const DEFAULT_CAPS = {
  secretPaths: 'deny',
  inlineCode: 'deny',
  network: 'deny',
};

// 原文永远不给的类：私钥 / 凭据 / 浏览器数据 / 钱包。
// allow 档只是允许「读到文件存在与字段名」，内容一律打码。
const SECRET_FILE_RE = /(^|[/\\])(id_rsa|id_dsa|id_ecdsa|id_ed25519|\.npmrc|\.netrc|\.git-credentials|credentials\.json|cookies\.sqlite3|Login Data|key(3)?\.db|wallet\.dat|\*?\.pem|\*?\.key)$/i;

// 配置类：deny 档可脱敏读取（保留 key 名，打掉 value）。
const REDACT_FILE_RE = /(^|[/\\])\.env(\..+)?$|[/\\](config|settings)\.(json|ya?ml|toml)$/i;

/**
 * 判断一个绝对路径属于哪类敏感文件。
 * @returns {'secret'|'config'|null}
 */
function classifySensitiveFile(absPath) {
  if (typeof absPath !== 'string' || !absPath) return null;
  const p = path.resolve(absPath);
  const home = path.resolve(os.homedir());

  // 用户主目录下的凭据目录：整个目录都算 secret
  const relativeToHome = path.relative(home, p).split(path.sep);
  if (relativeToHome[0] && /^(\.ssh|\.aws|\.gnupg|\.kube|\.docker)$/i.test(relativeToHome[0])) {
    return 'secret';
  }
  if (SECRET_FILE_RE.test(p.replace(/\\/g, '/'))) return 'secret';
  if (REDACT_FILE_RE.test(p.replace(/\\/g, '/'))) return 'config';
  return null;
}

/** 从路径里取出 SECRET_FILE_RE 匹配的基名（用于更宽松的 glob） */
function isSecretName(name) {
  return SECRET_FILE_RE.test(String(name || ''));
}

/**
 * 是否内联代码执行：node -e / python -c / npx 任意包 等。
 * 这类命令的代码是模型临时拼的，用户看不见，等于绕过所有文件边界。
 */
function isInlineCode(command, args) {
  const name = path.basename(String(command || '')).toLowerCase().replace(/\.exe$/, '');
  const list = Array.isArray(args) ? args.map(String) : [];
  const interp = {
    node: ['-e', '--eval', '-p', '--print', '-c', '--check'],
    python: ['-c', '-m'],
    python3: ['-c', '-m'],
    ruby: ['-e'],
    perl: ['-e'],
    php: ['-r'],
  };
  if (interp[name] && list.some((a) => interp[name].includes(a.toLowerCase()))) return true;
  if (name === 'npx' || name === 'npx.cmd') return true;
  if ((name === 'npm' || name === 'npm.cmd') && list.some((a) => ['exec', 'x', 'run'].includes(a.toLowerCase()))) return true;
  return false;
}

/**
 * 是否网络外发工具。
 * 注意：不含 git（agent 需要 git log/diff/status），只含能任意外发内容的工具。
 */
function isNetworkTool(command, args) {
  const name = path.basename(String(command || '')).toLowerCase().replace(/\.exe$/, '');
  const tools = new Set([
    'curl', 'wget', 'nc', 'netcat', 'ncat', 'telnet', 'ftp',
    'scp', 'sftp', 'rsync', 'ssh',
    'certutil', 'bitsadmin', 'start-bitstransfer', 'invoke-webrequest', 'iwr',
    'invoke-restmethod', 'irm',
  ]);
  return tools.has(name);
}

/**
 * 脱敏：.env 的 KEY=value -> KEY=***；JSON 里的常见密钥字段打码。
 * 保留字段名和行数，让模型能判断配置是否齐全，但拿不到值。
 */
function redactContent(content, absPath) {
  const text = String(content ?? '');
  if (classifySensitiveFile(absPath) !== 'config') return text;

  if (/\.env(\..+)?$/i.test(absPath)) {
    return text.split(/\r?\n/).map((line) => {
      const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*)(.*)$/.exec(line);
      if (!m) return line;
      const v = m[2].trim();
      if (!v) return line;
      // 保留引号类型，值换成 ***
      const quoted = /^(['"])(.*)\1$/.exec(v);
      return m[1] + (quoted ? quoted[1] + '***' + quoted[1] : '***');
    }).join('\n');
  }

  // JSON/YAML/TOML：常见密钥字段名打码。
  // 兼容单行/压缩 JSON（{"password":"x"}）和 TOML 点号键（aws.secret_key=x）。
  // 宁可把整行剩余部分打掉，也不能让密钥原文漏出去。
  const secretKey = /(pass(word)?|secret|token|api[_-]?key|private[_-]?key|credential|auth)/i;
  return text.split(/\r?\n/).map((line) => {
    const m = /^(\s*[{\[,]?\s*["']?[\w.\-]+["']?\s*[:=]\s*)(.+?)([,}\]]?\s*)$/.exec(line);
    if (!m || !secretKey.test(m[1])) return line;
    return m[1] + (m[2].startsWith('"') || m[2].startsWith("'")
      ? m[2][0] + '***' + m[2][0]
      : '***') + m[3];
  }).join('\n');
}

function normalizeMode(mode) {
  return CAP_MODES.includes(mode) ? mode : 'deny';
}

/** 读取当前生效的三项能力（policy 上没有就全 deny） */
function getCaps(policy) {
  const c = policy?.sensitiveCaps || {};
  return {
    secretPaths: normalizeMode(c.secretPaths),
    inlineCode: normalizeMode(c.inlineCode),
    network: normalizeMode(c.network),
  };
}

/** 设置会话级能力覆盖；会话结束随 policy 一起丢弃 */
function setCaps(policy, patch) {
  if (!policy) return getCaps(policy);
  const next = getCaps(policy);
  for (const key of CAP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch || {}, key)) {
      next[key] = normalizeMode(patch[key]);
    }
  }
  policy.sensitiveCaps = next;
  return { ...next };
}

/**
 * 审计日志：敏感能力被拒绝/放行时记一行，落在工作区的 .astronomos 下。
 * 只记元信息，不记文件内容或命令参数里的值。
 */
function audit(root, entry) {
  try {
    const dir = path.join(root || process.cwd(), '.astronomos');
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
    fs.appendFileSync(path.join(dir, 'capabilities.log'), line, 'utf-8');
  } catch { /* 审计写不进去不能影响主流程 */ }
}

module.exports = {
  audit,
  CAP_KEYS,
  CAP_MODES,
  CAP_LABELS,
  DEFAULT_CAPS,
  classifySensitiveFile,
  isSecretName,
  isInlineCode,
  isNetworkTool,
  redactContent,
  normalizeMode,
  getCaps,
  setCaps,
};
