'use strict';

/**
 * v1.5.5 测试：撤销的事务性与冲突安全。
 *
 * 对照 ZCode 的 rewind 机制修了四个真实问题：
 *   1. 同毫秒写入导致撤销顺序颠倒
 *   2. 撤销覆盖用户手动改动
 *   3. 大文件/二进制写入静默不可撤销
 *   4. 撤销中途失败留下半吊子状态
 */

const path = require('path');
const assert = require('assert');
const fs = require('fs');
const os = require('os');

const { SnapshotStore } = require(path.join(__dirname, 'src', 'safety', 'snapshots.js'));

let pass = 0, fail = 0;
async function t(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail++;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

function sandbox(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `undo155-${tag}-`));
  const store = new SnapshotStore({ root: dir, sessionId: 's1' });
  return { dir, store };
}

/** 手动造一个指定 seq 和时间戳的快照，用来精确控制竞态条件 */
function injectSnapshot(store, { seq, at, absPath, before, afterHash }) {
  const dir = path.join(store._sessionDir(), `${seq}-${at}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    absPath, existed: true, tool: 'edit_file', sessionId: 's1', at, seq, afterHash,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'before'), before, 'utf-8');
}

(async () => {
  console.log('\n撤销事务性测试\n');

  await t('同毫秒写入按 seq 排序，撤销顺序正确', async () => {
    const { dir, store } = sandbox('seq');
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'v2', 'utf-8');
    const h1 = require('crypto').createHash('sha256').update('v1').digest('hex');
    const h2 = require('crypto').createHash('sha256').update('v2').digest('hex');
    injectSnapshot(store, { seq: 1, at: 1000, absPath: f, before: 'v0', afterHash: h1 });
    injectSnapshot(store, { seq: 2, at: 1000, absPath: f, before: 'v1', afterHash: h2 });

    const order = store.list().map((x) => x.seq);
    assert.deepStrictEqual(order, [2, 1], '应按 seq 倒序，而不是时间戳');

    const r = store.undo(1);
    assert.strictEqual(r.undone, 1);
    assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'v1', '第一步应退到 v1，不能跳到 v0');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('外部改动触发 CAS 校验，整批阻断且不覆盖用户修改', async () => {
    const { dir, store } = sandbox('cas');
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'original', 'utf-8');
    const snap = store.recordWithStatus({
      absPath: f, before: 'original', after: 'agent-value', existed: true, tool: 'edit_file',
    });
    assert.ok(snap.id);
    fs.writeFileSync(f, 'agent-value', 'utf-8');
    // 用户随后手动改了
    fs.writeFileSync(f, 'user-edit', 'utf-8');

    const r = store.undo(1);
    assert.strictEqual(r.undone, 0);
    assert.strictEqual(r.blocked, true);
    assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'user-edit', '用户改动必须保留');
    assert.strictEqual(store.list().length, 1, '快照应保留，便于用户处理后重试');
    assert.strictEqual(r.results[0].action, 'conflict');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('整批撤销 all-or-nothing：一个文件冲突则全批不动', async () => {
    const { dir, store } = sandbox('atomic');
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'a0', 'utf-8');
    fs.writeFileSync(b, 'b0', 'utf-8');
    store.recordWithStatus({ absPath: a, before: 'a0', after: 'a1', existed: true, tool: 'edit_file' });
    store.recordWithStatus({ absPath: b, before: 'b0', after: 'b1', existed: true, tool: 'edit_file' });
    fs.writeFileSync(a, 'a1', 'utf-8');
    fs.writeFileSync(b, 'b1', 'utf-8');
    // 只有 b 被外部改动
    fs.writeFileSync(b, 'b-user', 'utf-8');

    const r = store.undo(2);
    assert.strictEqual(r.undone, 0);
    assert.strictEqual(r.blocked, true);
    assert.strictEqual(fs.readFileSync(a, 'utf-8'), 'a1', 'a 也不能被动');
    assert.strictEqual(fs.readFileSync(b, 'utf-8'), 'b-user');
    assert.strictEqual(store.list().length, 2, '两个快照都还在');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('大文件跳过快照并返回 undoable:false', async () => {
    const { dir, store } = sandbox('large');
    const f = path.join(dir, 'big.txt');
    const huge = 'x'.repeat(3 * 1024 * 1024);
    const r = store.recordWithStatus({
      absPath: f, before: 'small', after: huge, existed: true, tool: 'write_file',
    });
    assert.strictEqual(r.id, null);
    assert.strictEqual(r.skipped, 'too_large');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('二进制内容跳过快照并返回 binary', async () => {
    const { dir, store } = sandbox('binary');
    const f = path.join(dir, 'img.bin');
    const r = store.recordWithStatus({
      absPath: f, before: '', after: '\uFFFD\uFFFD\uFFFD', existed: false, tool: 'write_file',
    });
    assert.strictEqual(r.id, null);
    assert.strictEqual(r.skipped, 'binary');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('正常撤销仍逐步回退，返回结构中带 verified 标记', async () => {
    const { dir, store } = sandbox('normal');
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'v0', 'utf-8');
    const a = store.recordWithStatus({ absPath: f, before: 'v0', after: 'v1', existed: true, tool: 'edit_file' });
    fs.writeFileSync(f, 'v1', 'utf-8');
    const b = store.recordWithStatus({ absPath: f, before: 'v1', after: 'v2', existed: true, tool: 'edit_file' });
    fs.writeFileSync(f, 'v2', 'utf-8');
    assert.ok(a.id && b.id);

    let r = store.undo(1);
    assert.strictEqual(r.undone, 1);
    assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'v1');
    assert.strictEqual(r.results[0].verified, true);
    r = store.undo(1);
    assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'v0');
    assert.strictEqual(r.remaining, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('老快照没有 afterHash 时仍可撤销（升级兼容）', async () => {
    const { dir, store } = sandbox('legacy');
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'new', 'utf-8');
    injectSnapshot(store, { seq: 1, at: Date.now(), absPath: f, before: 'old', afterHash: null });

    const r = store.undo(1);
    assert.strictEqual(r.undone, 1);
    assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'old');
    assert.strictEqual(r.results[0].verified, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('写入工具返回 undoable 字段', async () => {
    const registryPath = require(path.join(__dirname, 'src', 'tools', 'registry.js'));
    assert.ok(registryPath.ToolRegistry, 'registry 应导出 ToolRegistry');
    const src = fs.readFileSync(path.join(__dirname, 'src', 'tools', 'registry.js'), 'utf-8');
    assert.match(src, /undoable:\s*!snap\.skipped/, '写入结果要透传 undoable');
    assert.match(src, /undoReason:\s*snap\.skipped/, '跳过时要给出原因');
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
