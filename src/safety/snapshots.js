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
const crypto = require('crypto');

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;   // 单文件快照上限
const CONFLICT_WINDOW_MS = 10 * 60 * 1000;   // 10 分钟内算「刚被别的会话改过」

function sha256(s) {
  return crypto.createHash('sha256').update(String(s ?? ''), 'utf-8').digest('hex');
}

/** 二进制内容按 UTF-8 读会出现替换字符，这种文件不能安全快照/撤销。 */
function looksBinary(s) {
  return typeof s === 'string' && s.includes('\uFFFD');
}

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

  /** 旧接口：返回快照 id，跳过时返回 null。 */
  record(args) {
    return this.recordWithStatus(args).id;
  }

  /**
   * 记录写之前的内容。返回 { id, skipped }。
   * id 为 null 表示这次写入没有快照，skipped 说明原因，调用方必须告知用户不可撤销。
   */
  recordWithStatus({ absPath, before, after, existed, tool }) {
    // 别给快照目录自己拍快照
    if (absPath.startsWith(this.root + path.sep)) return { id: null, skipped: 'internal' };

    if (looksBinary(before) || looksBinary(after)) {
      return { id: null, skipped: 'binary' };
    }
    if (after && Buffer.byteLength(after, 'utf-8') > this.maxBytes) {
      return { id: null, skipped: 'too_large' };
    }
    if (before && Buffer.byteLength(before, 'utf-8') > this.maxBytes) {
      // 原内容太大：不能完整保存，撤销会损坏文件，宁可不记
      return { id: null, skipped: 'too_large' };
    }

    const seq = this._seq();
    const dir = path.join(this._sessionDir(), `${seq}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      absPath,
      existed: !!existed,
      tool: tool || '',
      sessionId: this.sessionId,
      at: Date.now(),
      seq,
      // 写后内容的哈希。撤销前用它校验文件没有被外部改动——
      // 这正是 ZCode 的 CAS 做法：hash 不符就整批阻断，绝不覆盖用户改动。
      afterHash: after === undefined ? null : sha256(after),
    }, null, 2), 'utf-8');

    if (existed) fs.writeFileSync(path.join(dir, 'before'), before ?? '', 'utf-8');
    this._touchIndex(absPath);
    return { id: `${seq}-${dir.split(path.sep).pop().split('-')[1]}`, skipped: null };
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
          // seq 取自目录名而非时间戳：同一毫秒内连续写入时，毫秒会相等，
          // 稳定排序会把顺序搞反，撤销就会跳过中间那步。
          const seq = Number.parseInt(name.split('-')[0], 10) || meta.seq || 0;
          return { dir, name, seq, ...meta };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((x, y) => (y.seq - x.seq) || (y.at - x.at));
  }

  /**
   * 撤销最近 N 次写入。两阶段，all-or-nothing：
   *   1. 先校验整批（写后哈希是否匹配、文件是否还在），任一不符就一个文件都不动；
   *   2. 全部通过才执行，执行中若某步写失败，按 journal 逆序补偿已写的文件。
   *
   * 这样不会出现「撤销到一半失败，留下几个文件是新值、几个是旧值」的状态。
   */
  undo(steps = 1) {
    const all = this.list();
    const take = all.slice(0, Math.max(1, steps));
    if (!take.length) {
      return { undone: 0, results: [], remaining: 0, blocked: false, failed: false };
    }

    // ---- 阶段 1：整批预检 ----
    // 每个文件各自校验，因为一次可能撤销多个文件、同一文件也可能有多条快照：
    //   该文件最新的一条 → 当前磁盘内容必须等于它记录的 afterHash（CAS）；
    //   更早的条目       → 它的 afterHash 必须等于下一条更新快照的 before 哈希，
    //                      证明中间没有别的写入插队，逐步回退不会跳步。
    const prepared = [];
    const seen = new Map();   // absPath -> 该文件已处理过的、更新的那条快照的 before 哈希
    const blockedResult = (conflictPath) => {
      const results = take.map((s) => ({
        path: s.absPath,
        action: s.absPath === conflictPath ? 'conflict' : 'blocked',
        tool: s.tool,
      }));
      return {
        undone: 0, remaining: all.length, blocked: true, failed: false,
        reason: '文件在写入后被改动过，为避免覆盖你的修改，整批撤销已取消',
        results,
      };
    };

    for (const snap of take) {
      let current;
      try { current = fs.readFileSync(snap.absPath, 'utf-8'); }
      catch (err) {
        if (err.code !== 'ENOENT') {
          return {
            undone: 0, remaining: all.length, blocked: true, failed: false,
            reason: `无法读取 ${path.basename(snap.absPath)}：${err.message}`,
            results: take.map((s) => ({ path: s.absPath, action: 'blocked', tool: s.tool })),
          };
        }
        current = null;
      }

      const newer = seen.get(snap.absPath);

      // 老快照没有 afterHash（v1.5.4 之前写的），无法校验，放行但在结果里标记。
      // 不阻断是为了升级后仍能用旧快照，代价是这类记录仍可能覆盖外部改动。
      if (snap.afterHash) {
        if (!newer) {
          // 新建后又没了：撤销等价于无事发生，不算冲突
          const gone = current === null && !snap.existed;
          if (!gone && sha256(current ?? '') !== snap.afterHash) {
            return blockedResult(snap.absPath);
          }
        } else if (newer.beforeHash && snap.afterHash !== newer.beforeHash) {
          // 两条快照之间还夹着别的写入，逐步回退会跳步
          return blockedResult(snap.absPath);
        }
      }

      // 记录本条快照的 before 哈希，供更早的那条做链式校验
      let beforeText = '';
      try {
        if (snap.existed) beforeText = fs.readFileSync(path.join(snap.dir, 'before'), 'utf-8');
      } catch {
        beforeText = null;
      }
      seen.set(snap.absPath, {
        beforeHash: beforeText === null ? null : sha256(beforeText),
      });

      prepared.push({
        snap,
        current,
        // 只有和磁盘比对过的那条才算 verified
        verified: !!snap.afterHash && !newer,
      });
    }

    // ---- 阶段 2：执行 + journal 补偿 ----
    const journal = [];
    const results = [];
    let failure = null;

    for (const { snap, current, verified } of prepared) {
      try {
        if (snap.existed) {
          fs.mkdirSync(path.dirname(snap.absPath), { recursive: true });
          const content = fs.readFileSync(path.join(snap.dir, 'before'), 'utf-8');
          fs.writeFileSync(snap.absPath, content, 'utf-8');
          results.push({ path: snap.absPath, action: 'restored', tool: snap.tool, verified });
        } else {
          try { fs.unlinkSync(snap.absPath); } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
          results.push({ path: snap.absPath, action: 'deleted', tool: snap.tool, verified });
        }
        // 记下写之前的样子，失败时逆序写回去
        journal.push({ snap, current });
      } catch (err) {
        failure = { path: snap.absPath, message: err.message };
        results.push({ path: snap.absPath, action: 'failed', tool: snap.tool, error: err.message });
        break;
      }
    }

    if (failure) {
      // 逆序补偿：把已撤销的文件恢复成撤销前的状态，快照目录保留以便重试
      for (const { snap, current } of journal.reverse()) {
        try {
          if (current === null) {
            try { fs.unlinkSync(snap.absPath); } catch (err) {
              if (err.code !== 'ENOENT') throw err;
            }
          } else {
            fs.mkdirSync(path.dirname(snap.absPath), { recursive: true });
            fs.writeFileSync(snap.absPath, current, 'utf-8');
          }
        } catch { /* 补偿失败只能留给用户，至少不再继续破坏 */ }
      }
      return {
        undone: 0, results, remaining: all.length, blocked: false, failed: true,
        reason: `撤销失败（${path.basename(failure.path)}：${failure.message}），已恢复到撤销前状态`,
      };
    }

    // 全部成功：删快照目录
    for (const { snap } of journal) {
      fs.rmSync(snap.dir, { recursive: true, force: true });
    }

    // 撤销后把索引里这些文件的所有者清掉，避免继续误报冲突
    const idx = this._readIndex();
    for (const r of results) delete idx[r.path];
    try { fs.writeFileSync(this.indexFile, JSON.stringify(idx, null, 2), 'utf-8'); } catch { /* ignore */ }

    return {
      undone: results.length, results, remaining: this.list().length,
      blocked: false, failed: false,
    };
  }

  clear() {
    fs.rmSync(this._sessionDir(), { recursive: true, force: true });
    return true;
  }
}

module.exports = { SnapshotStore, unifiedDiff, CONFLICT_WINDOW_MS, DEFAULT_MAX_BYTES };
