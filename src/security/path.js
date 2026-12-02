'use strict';

/**
 * 路径沙箱。
 *
 * 所有文件类工具的路径参数都必须经过 resolveSafePath()。它负责：
 *   1. 拒绝绝对路径越界（允许工作区内的绝对路径）
 *   2. 拒绝 .. 穿越
 *   3. 拒绝符号链接指向工作区外（包括中间目录）
 *   4. 拒绝敏感路径（.env、.git 内部）
 */

const fs = require('fs');
const path = require('path');

class SecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecurityError';
  }
}

/** 把 glob 转成正则（只支持 *、** 和 ?） */
function globToRegex(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else {
        out += '[^/\\\\]*';
      }
    } else if (c === '?') {
      out += '[^/\\\\]';
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(out + '$', 'i');
}

function isDenied(relPath, policy) {
  const normalized = relPath.split(path.sep).join('/');
  for (const pattern of policy.deniedPaths || []) {
    if (globToRegex(pattern).test(normalized)) return true;
  }
  return false;
}

/**
 * 检查从 root 到 abs 的每一级，确保没有符号链接指向工作区外。
 */
function assertNoSymlinkEscape(root, abs) {
  const rel = path.relative(root, abs);
  if (!rel) return;

  let cur = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      // 路径还不存在（写文件时正常），后面逐级创建时再校验
      break;
    }
    if (st.isSymbolicLink()) {
      const real = fs.realpathSync(cur);
      const realRel = path.relative(root, real);
      if (realRel === '..' || realRel.startsWith('..' + path.sep) || path.isAbsolute(realRel)) {
        throw new SecurityError(`符号链接指向工作区之外：${part}`);
      }
    }
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * @param {string} userPath  用户（LLM）给出的路径
 * @param {object} policy
 * @param {object} [opts]
 * @param {boolean} [opts.checkDenied=true] 是否检查 .env/.git 等敏感路径
 * @returns {string} 绝对路径
 */
function resolveSafePath(userPath, policy, opts = {}) {
  const { checkDenied = true } = opts;

  if (typeof userPath !== 'string' || userPath.trim() === '') {
    throw new SecurityError('path 必须是非空字符串');
  }
  if (userPath.includes('\0')) {
    throw new SecurityError('path 含非法字符');
  }

  const root = path.resolve(policy.workspaceRoot);
  const abs = path.resolve(root, userPath);

  if (!isInside(root, abs)) {
    if (policy.allowOutsideWorkspace) {
      // 即使允许访问外部，符号链接逃逸仍不做检查（调用方自我承担）
      return abs;
    }
    throw new SecurityError('路径超出工作区范围');
  }

  const rel = path.relative(root, abs);
  if (checkDenied && isDenied(rel, policy)) {
    throw new SecurityError(`路径受保护，禁止访问：${rel}`);
  }

  assertNoSymlinkEscape(root, abs);
  return abs;
}

/** 给错误信息用：显示相对路径，不暴露用户的绝对目录结构 */
function displayPath(absPath, policy) {
  const rel = path.relative(path.resolve(policy.workspaceRoot), absPath);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

module.exports = {
  SecurityError,
  resolveSafePath,
  assertNoSymlinkEscape,
  isDenied,
  globToRegex,
  displayPath,
};
