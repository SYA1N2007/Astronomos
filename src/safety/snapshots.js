'use strict';

/**
 * 文件写入快照与撤销。
 *
 * 目的：agent 改坏文件时能退回去，而且不用依赖 git。
 *
 * 布局（工作区内，已 gitignore）：
 *   .astronomos/snapshots/index.json          每个文件最后一次写入的会话与时间
 *   .astronomos/snapshots/<sessionId>/<seq>/   meta.json + before（原始内容）
 *
 * 只记录「写之前的样子」。撤销就是把 before 写回去；原本不存在的文件
 * 撤销时直接删除。快照按会话隔离，A 会话的 /undo 不会动 B 会话的改动。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;   // 单文件快照上限
const CONFLICT_WINDOW_MS = 10 * 60 * 1000;   // 10 分钟内算「刚被别的会话改过」

// ---------------------------------------------------------------- diff

function toLF(s) {
  return String(s ?? '').replace(/\r\n?/g, '\n');
}

/**
 * 行级 unified diff，给审批界面看。
 * 文件太大时退化为「只给统计」，避免把主进程算死。
 */
function unifiedDiff(before, after, { context = 2, maxLines = 160 } = {}) {
  const a = toLF(before).split('\n');
  const b = toLF(after).split('\n');
  const n = a.length;
  const m = b.length;

  if (n * m > 4_000_000) {
    return { text: `（文件较大，仅统计） -${Math.max(0, n - m)} 行 / +${Math.max(0, m - n)} 行`, truncated: true };
  }

  // LCS 表
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  // 回溯成操作序列
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', s: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', s: a[i] }); i++; }
    else { ops.push({ t: '+', s: b[j] }); j++; }
  }
  while (i < n) { ops.push({ t: '-', s: a[i++] }); }
  while (j < m) { ops.push({ t: '+', s: b[j++] }); }

  // 只保留改动附近的行
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, idx) => {
    if (op.t === ' ') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) {
      keep[k] = true;
    }
  });

  const out = [];
  let gap = false;
  for (let k = 0; k < ops.length; k++) {
    if (!keep[k]) { gap = true; continue; }
    if (gap && out.length) out.push('…');
    gap = false;
    out.push(op2line(ops[k]));
    if (out.length >= maxLines) { out.push('…（已截断）'); break; }
  }
  return { text: out.join('\n') || '（无内容变化）', truncated: out.length >= maxLines };
}

function op2line(op) {
  return `${op.t} ${op.s}`;
}

// ---------------------------------------------------------------- 快照

class SnapshotStore {
  constructor({ root, sessionId, maxBytes = DEFAULT_MAX_BYTES }) {
    this.root = path.join(root, '.astronomos', 'snapshots');
    this.sessionId = String(sessionId || 'default');
    // Windows 文件名不允许 : \ / ? * " < > | 和控制字符。
    // 子代理的 sessionId 形如 "1:sub-s1"，直接拿来当目录名会让 mkdir 抛 ENOENT，
    // 结果就是子代理的所有写文件工具都失败（但报的是工具错误，很难查）。
    // sessionId 本身保留原样，冲突提示里还要显示真实 id。
    this.dirName = this.sessionId.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_') || 'default';
    this.maxBytes = maxBytes;
    this.indexFile = path.join(this.root, 'index.json');
  }

  _sessionDir() {
    return path.join(this.root, this.dirName);
  }

  _seq() {
    const dir = this._sessionDir();
    try {
      const nums = fs.readdirSync(dir)
        .map((x) => parseInt(x.split('-')[0], 10))
        .filter((x) => Number.isFinite(x));
      return nums.length ? Math.max(...nums) + 1 : 1;
    } catch {
      return 1;
    }
  }

  /** 记录写之前的内容。返回快照 id；跳过时返回 null。 */
  record({ absPath, before, existed, tool }) {
    // 别给快照目录自己拍快照
    if (absPath.startsWith(this.root + path.sep)) return null;
    if (before && Buffer.byteLength(before, 'utf-8') > this.maxBytes) return null;

    const seq = this._seq();
    const dir = path.join(this._sessionDir(), `${seq}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      absPath,
      existed: !!existed,
      tool: tool || '',
      sessionId: this.sessionId,
      at: Date.now(),
    }, null, 2), 'utf-8');

    if (existed) fs.writeFileSync(path.join(dir, 'before'), before ?? '', 'utf-8');
    this._touchIndex(absPath);
    return `${seq}-${dir.split(path.sep).pop().split('-')[1]}`;
  }

  _touchIndex(absPath) {
    const idx = this._readIndex();
    idx[absPath] = { sessionId: this.sessionId, at: Date.now() };
    try {
      fs.mkdirSync(this.root, { recursive: true });
      fs.writeFileSync(this.indexFile, JSON.stringify(idx, null, 2), 'utf-8');
    } catch { /* 索引写不进去不影响撤销 */ }
  }

  _readIndex() {
    try { return JSON.parse(fs.readFileSync(this.indexFile, 'utf-8')) || {}; }
    catch { return {}; }
  }

  /**
   * 这个文件最近是否被「别的会话」改过。
   * 只有并行会话才会触发，单会话永远返回 null。
   */
  detectConflict(absPath) {
    const rec = this._readIndex()[absPath];
    if (!rec || rec.sessionId === this.sessionId) return null;
    const ago = Date.now() - rec.at;
    if (!(ago >= 0 && ago < CONFLICT_WINDOW_MS)) return null;
    return { sessionId: rec.sessionId, at: rec.at, minutesAgo: Math.max(0, Math.round(ago / 60000)) };
  }

  list() {
    let dirs = [];
    try { dirs = fs.readdirSync(this._sessionDir()); } catch { return []; }
    return dirs
      .map((name) => {
        const dir = path.join(this._sessionDir(), name);
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf-8'));
          return { dir, name, ...meta };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((x, y) => y.at - x.at);
  }

  /**
   * 撤销最近 N 次写入。返回每个文件的处理结果。
   * 快照目录用过即删，重复 /undo 会继续往前退。
   */
  undo(steps = 1) {
    const all = this.list();
    const take = all.slice(0, Math.max(1, steps));
    const results = [];

    for (const snap of take) {
      try {
        if (snap.existed) {
          fs.mkdirSync(path.dirname(snap.absPath), { recursive: true });
          const content = fs.readFileSync(path.join(snap.dir, 'before'), 'utf-8');
          fs.writeFileSync(snap.absPath, content, 'utf-8');
          results.push({ path: snap.absPath, action: 'restored', tool: snap.tool });
        } else {
          try { fs.unlinkSync(snap.absPath); } catch { /* 已经不在了 */ }
          results.push({ path: snap.absPath, action: 'deleted', tool: snap.tool });
        }
        fs.rmSync(snap.dir, { recursive: true, force: true });
      } catch (err) {
        results.push({ path: snap.absPath, action: 'failed', error: err.message });
      }
    }

    // 撤销后把索引里这些文件的所有者清掉，避免继续误报冲突
    const idx = this._readIndex();
    for (const r of results) delete idx[r.path];
    try { fs.writeFileSync(this.indexFile, JSON.stringify(idx, null, 2), 'utf-8'); } catch { /* ignore */ }

    return { undone: results.filter((r) => r.action !== 'failed').length, results, remaining: this.list().length };
  }

  clear() {
    fs.rmSync(this._sessionDir(), { recursive: true, force: true });
    return true;
  }
}

module.exports = { SnapshotStore, unifiedDiff, CONFLICT_WINDOW_MS, DEFAULT_MAX_BYTES };
