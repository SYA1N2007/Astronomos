'use strict';

/**
 * v1.5.1 测试：node test-v133.js
 * 覆盖：写盘快照、按会话撤销、跨会话冲突检测、写前审批、diff 生成。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { ProviderStore } = require('./src/providers/store');
const { SnapshotStore, unifiedDiff } = require('./src/safety/snapshots');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function sandbox(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `astro-snap-${tag}-`));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  return { dir, ws };
}

function makeAgent(ctx, sessionId) {
  const store = new ProviderStore({ dir: path.join(ctx.dir, 'providers') });
  return new Agent({
    providers: store,
    sessionId,
    config: {
      workspaceRoot: ctx.ws,
      llmUrl: 'http://127.0.0.1:1/v1',
      model: 'm',
      memoryDir: path.join(ctx.dir, `data-${sessionId}`),
      enableNativeTools: false,
      maxContextTokens: 0,
    },
  });
}

const write = (agent, p, content) => agent.tools.execute('write_file', { path: p, content });
const edit = (agent, p, edits) => agent.tools.execute('edit_file', { path: p, edits });

// ---------------------------------------------------------------- 基础撤销

test('新建文件后撤销会删掉它', async () => {
  const ctx = sandbox('new');
  const a = makeAgent(ctx, 's1');
  const r = await write(a, 'hello.txt', 'hi');
  assert.ok(r.ok);
  assert.ok(fs.existsSync(path.join(ctx.ws, 'hello.txt')));

  const u = a.undo();
  assert.strictEqual(u.undone, 1);
  assert.strictEqual(u.results[0].action, 'deleted');
  assert.ok(!fs.existsSync(path.join(ctx.ws, 'hello.txt')));
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('改已有文件后撤销恢复原内容', async () => {
  const ctx = sandbox('restore');
  const file = path.join(ctx.ws, 'a.txt');
  fs.writeFileSync(file, 'original\n', 'utf-8');

  const a = makeAgent(ctx, 's1');
  const r = await edit(a, 'a.txt', [{ search: 'original', replace: 'changed' }]);
  assert.ok(r.ok);
  assert.ok(fs.readFileSync(file, 'utf-8').includes('changed'));

  a.undo();
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'original\n');
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('多次写入可连续撤销到任意步', async () => {
  const ctx = sandbox('multi');
  const file = path.join(ctx.ws, 'b.txt');
  fs.writeFileSync(file, 'v1', 'utf-8');
  const a = makeAgent(ctx, 's1');

  await edit(a, 'b.txt', [{ search: 'v1', replace: 'v2' }]);
  await edit(a, 'b.txt', [{ search: 'v2', replace: 'v3' }]);
  await edit(a, 'b.txt', [{ search: 'v3', replace: 'v4' }]);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'v4');
  assert.strictEqual(a.undoDepth(), 3);

  a.undo(2);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'v2');
  assert.strictEqual(a.undoDepth(), 1);

  a.undo(1);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'v1');
  assert.strictEqual(a.undoDepth(), 0);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 会话隔离

test('撤销只影响本会话改过的文件', async () => {
  const ctx = sandbox('isolate');
  const a = makeAgent(ctx, 'A');
  const b = makeAgent(ctx, 'B');

  await write(a, 'a.txt', 'from A');
  await write(b, 'b.txt', 'from B');

  a.undo();
  assert.ok(!fs.existsSync(path.join(ctx.ws, 'a.txt')), 'A 的文件应被撤销');
  assert.ok(fs.existsSync(path.join(ctx.ws, 'b.txt')), 'B 的文件不该被动');

  b.undo();
  assert.ok(!fs.existsSync(path.join(ctx.ws, 'b.txt')));
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 冲突

test('另一个会话刚改过的文件会被标记冲突', async () => {
  const ctx = sandbox('conflict');
  const a = makeAgent(ctx, 'A');
  const b = makeAgent(ctx, 'B');

  await write(a, 'shared.txt', 'A 写的');
  const r = await write(b, 'shared.txt', 'B 覆盖');

  assert.ok(r.ok);
  assert.ok(r.conflict, '应检测到冲突');
  assert.strictEqual(r.conflict.sessionId, 'A');
  assert.ok(r.conflict.minutesAgo <= 1);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('同一会话连续写不报冲突', async () => {
  const ctx = sandbox('noconflict');
  const a = makeAgent(ctx, 'A');
  await write(a, 'x.txt', '1');
  const r = await write(a, 'x.txt', '2');
  assert.ok(!r.conflict);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('十分钟之前的改动不算冲突', async () => {
  const ctx = sandbox('stale');
  const a = makeAgent(ctx, 'A');
  const b = makeAgent(ctx, 'B');
  await write(a, 'old.txt', 'A');

  // 手动把索引时间改成 20 分钟前
  const idxFile = path.join(ctx.ws, '.astronomos', 'snapshots', 'index.json');
  const idx = JSON.parse(fs.readFileSync(idxFile, 'utf-8'));
  for (const k of Object.keys(idx)) idx[k].at -= 20 * 60 * 1000;
  fs.writeFileSync(idxFile, JSON.stringify(idx), 'utf-8');

  const r = await write(b, 'old.txt', 'B');
  assert.ok(!r.conflict);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 审批

test('审批拒绝时不写盘、不留快照', async () => {
  const ctx = sandbox('guard');
  const file = path.join(ctx.ws, 'g.txt');
  fs.writeFileSync(file, 'keep', 'utf-8');
  const a = makeAgent(ctx, 's1');

  let seen = null;
  a.setWriteGuard(async (req) => { seen = req; return false; });

  const r = await edit(a, 'g.txt', [{ search: 'keep', replace: 'changed' }]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.denied);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'keep', '文件不该变');
  assert.strictEqual(a.undoDepth(), 0, '被拒绝的写入不该留快照');

  assert.ok(seen, '守卫应被调用');
  assert.ok(seen.diff.text.includes('+ changed'), 'diff 应包含新内容');
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('审批通过才写盘，并能撤销', async () => {
  const ctx = sandbox('approve');
  const file = path.join(ctx.ws, 'p.txt');
  fs.writeFileSync(file, 'one', 'utf-8');
  const a = makeAgent(ctx, 's1');
  a.setWriteGuard(async () => true);

  const r = await edit(a, 'p.txt', [{ search: 'one', replace: 'two' }]);
  assert.ok(r.ok);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'two');

  a.undo();
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'one');
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('新建文件不触发审批（不存在的东西没有可覆盖风险）', async () => {
  const ctx = sandbox('newfile');
  const a = makeAgent(ctx, 's1');
  let called = 0;
  a.setWriteGuard(async () => { called++; return false; });

  const r = await write(a, 'fresh.txt', 'x');
  assert.ok(r.ok, '新文件应直接创建');
  assert.strictEqual(called, 0);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- diff

test('unifiedDiff 标出增删行', () => {
  const d = unifiedDiff('a\nb\nc', 'a\nB\nc');
  assert.ok(d.text.includes('- b'));
  assert.ok(d.text.includes('+ B'));
  assert.ok(d.text.includes('  a'), '上下文应保留');
});

test('unifiedDiff 对超大文件退化为统计', () => {
  const big = Array.from({ length: 3000 }, (_, i) => `line${i}`).join('\n');
  const d = unifiedDiff(big, big + '\nextra');
  assert.ok(d.text.includes('仅统计') || d.truncated);
});

// ---------------------------------------------------------------- 快照边界

test('不给自己拍快照，超大文件跳过', () => {
  const ctx = sandbox('edge');
  const s = new SnapshotStore({ root: ctx.ws, sessionId: 'x', maxBytes: 10 });
  const inside = path.join(ctx.ws, '.astronomos', 'snapshots', 'a.txt');
  assert.strictEqual(s.record({ absPath: inside, before: 'x', existed: true }), null);

  const huge = path.join(ctx.ws, 'huge.txt');
  assert.strictEqual(s.record({ absPath: huge, before: 'x'.repeat(50), existed: true }), null);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------

async function main() {
  let pass = 0;
  let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.stack || e.message}`); }
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main();
