'use strict';

/**
 * v1.5.0 测试：子代理管理器。
 *
 * 重点验证「按会话隔离」和限额——这两处一旦写错，
 * 要么子代理跑到别的会话面板里，要么父会话被无限 spawn 拖死。
 */

const path = require('path');
const assert = require('assert');
const { EventEmitter } = require('events');

const { SubAgentManager } = require(path.join(__dirname, 'src', 'core', 'subagents.js'));
const { TOOL_SCHEMAS } = require(path.join(__dirname, 'src', 'tools', 'schemas.js'));
const { SnapshotStore } = require(path.join(__dirname, 'src', 'safety', 'snapshots.js'));
const os = require('os');
const fs = require('fs');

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

class FakeAgent extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.aborted = false; this.closed = false; }
  async run(task) {
    if (this.opts.hang) {
      await new Promise((r) => setTimeout(r, 500));
      return { text: '', reason: 'aborted' };
    }
    this.emit('thinking', { text: '正在分析' });
    this.emit('tool:start', { name: 'read_file', args: { path: 'a.js' } });
    await new Promise((r) => setTimeout(r, 8));
    this.emit('tool:end', { name: 'read_file', ok: true, duration: 5 });
    this.emit('assistant:delta', { text: '结论' });
    this.emit('done', { reason: 'completed', text: '结论：' + task });
    return { text: '结论：' + task, reason: 'completed' };
  }
  abort() { this.aborted = true; }
  async closeMCP() { this.closed = true; }
}

class FakeAgentWithReason extends EventEmitter {
  constructor(reason) { super(); this.reason = reason; }
  async run() { return { text: '', reason: this.reason }; }
  abort() {}
  async closeMCP() {}
}

function makeManager(overrides = {}) {
  const created = [];
  const manager = new SubAgentManager({
    sessionId: 1,
    factory: async (o) => {
      const a = new FakeAgent(o);
      created.push(a);
      return a;
    },
    ...overrides,
  });
  return { manager, created };
}

(async () => {
  await t('spawn 跑完返回子代理的最终文本', async () => {
    const { manager } = makeManager();
    const r = await manager.spawn({ task: '审查鉴权模块' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'done');
    assert.ok(r.result.includes('审查鉴权模块'), `实际结果：${r.result}`);
    assert.ok(r.durationMs >= 0);
  });

  await t('spawn 事件按顺序发出 spawn → update → done', async () => {
    const { manager } = makeManager();
    const seen = [];
    manager.on('spawn', (p) => seen.push(`spawn:${p.status}`));
    manager.on('update', (p) => seen.push(`update:${p.status}`));
    manager.on('done', (p) => seen.push(`done:${p.status}`));
    await manager.spawn({ task: 'x' });
    assert.strictEqual(seen[0], 'spawn:running');
    assert.ok(seen.includes('update:running'));
    assert.strictEqual(seen[seen.length - 1], 'done:done');
  });

  await t('工具步骤被记录并带上状态', async () => {
    const { manager } = makeManager();
    await manager.spawn({ task: 'x' });
    const e = manager.get('s1');
    const tool = e.steps.find((s) => s.kind === 'tool');
    assert.ok(tool, '没有记录工具步骤');
    assert.strictEqual(tool.status, 'ok');
    assert.strictEqual(tool.duration, 5);
  });

  await t('并发上限：超出的 spawn 返回 retryable', async () => {
    const { manager } = makeManager({ maxConcurrent: 1 });
    const hangFactory = async (o) => {
      const a = new FakeAgent({ ...o, hang: true });
      return a;
    };
    manager.factory = hangFactory;
    const p1 = manager.spawn({ task: '占用中' });
    const r2 = await manager.spawn({ task: '第二个' });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.retryable, true, '应该告诉调用方稍后重试');
    manager.abortAll();
    await p1;
  });

  await t('两个管理器的子代理互不串台', async () => {
    const a = makeManager({ sessionId: 1 });
    const b = makeManager({ sessionId: 2 });
    await a.manager.spawn({ task: '会话一的任务' });
    await b.manager.spawn({ task: '会话二的任务' });
    assert.strictEqual(a.manager.list().length, 1);
    assert.strictEqual(b.manager.list().length, 1);
    assert.strictEqual(a.manager.get('s1').task, '会话一的任务');
    assert.strictEqual(b.manager.get('s1').task, '会话二的任务');
  });

  await t('factory 收到带父会话 id 的独立 sessionId', async () => {
    const seen = [];
    const { manager } = makeManager({ sessionId: 42 });
    manager.factory = async (o) => { seen.push(o); return new FakeAgent(o); };
    await manager.spawn({ task: 'x' });
    assert.strictEqual(seen[0].sessionId, '42:sub-s1');
    assert.strictEqual(seen[0].id, 's1');
  });

  await t('总数满时淘汰最早的已完成项，而不是永久拒绝', async () => {
    const { manager } = makeManager({ maxTotal: 2, maxConcurrent: 4 });
    await manager.spawn({ task: '第一条' });
    await manager.spawn({ task: '第二条' });
    const r = await manager.spawn({ task: '第三条' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(manager.list().length, 2);
    assert.ok(!manager.list().some((x) => x.task === '第一条'), '最早的已完成项应被淘汰');
  });

  await t('factory 抛错时标记 error 而不是抛出到父 Agent', async () => {
    const { manager } = makeManager();
    manager.factory = async () => { throw new Error('起不来'); };
    const r = await manager.spawn({ task: 'x' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'error');
    assert.match(r.error, /起不来/);
  });

  await t('abortAll 取消正在运行的子代理', async () => {
    const { manager, created } = makeManager();
    manager.factory = async (o) => {
      const a = new FakeAgent({ ...o, hang: true });
      created.push(a);
      return a;
    };
    const p = manager.spawn({ task: '长任务' });
    await new Promise((r) => setTimeout(r, 20));
    manager.abortAll();
    const r = await p;
    assert.strictEqual(created[0].aborted, true);
    assert.strictEqual(r.status, 'aborted', '取消必须记为 aborted，不能报 done');
    assert.strictEqual(r.ok, false);
  });

  await t('run 返回 error / max_iterations 时不再误报 done', async () => {
    for (const [reason, want] of [['error', 'error'], ['max_iterations', 'error'], ['aborted', 'aborted']]) {
      const { manager } = makeManager();
      manager.factory = async () => new FakeAgentWithReason(reason);
      const r = await manager.spawn({ task: 'x' });
      assert.strictEqual(r.status, want, `reason=${reason} 应为 ${want}，实际 ${r.status}`);
      assert.strictEqual(r.ok, false);
      await manager.closeAll();
    }
  });

  await t('淘汰旧记录时发出 removed 事件', async () => {
    const { manager } = makeManager({ maxTotal: 2, maxConcurrent: 4 });
    const removed = [];
    manager.on('removed', (p) => removed.push(p.id));
    await manager.spawn({ task: 'a' });
    await manager.spawn({ task: 'b' });
    await manager.spawn({ task: 'c' });
    assert.deepStrictEqual(removed, ['s1'], '应通知界面删掉 s1 这张卡片');
  });

  await t('factory 还没返回就被取消，返回后立刻 abort', async () => {
    const { manager } = makeManager();
    let built = null;
    manager.factory = async () => {
      await new Promise((r) => setTimeout(r, 30));
      built = new FakeAgent({ hang: true });
      return built;
    };
    const p = manager.spawn({ task: '慢启动' });
    manager.abortAll();
    await p;
    assert.ok(built, 'factory 应已返回');
    assert.strictEqual(built.aborted, true, 'factory 返回后必须补上 abort');
  });

  await t('高频增量被合并，不会每条都发事件', async () => {
    const { manager } = makeManager();
    let updates = 0;
    manager.on('update', () => updates++);
    const e = { id: 'x', steps: [], status: 'running' };
    for (let i = 0; i < 100; i++) manager._emitUpdate(e);
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(updates, 1, `100 条增量应合并成 1 条，实际 ${updates}`);
    await manager.closeAll();
  });

  await t('子代理的冒号 sessionId 不会让快照目录创建失败', async () => {
    const root = path.join(os.tmpdir(), `astro-snap-test-${Date.now()}`);
    fs.mkdirSync(root, { recursive: true });
    try {
      // Windows 文件名不允许 ":"，子代理 id 形如 1:sub-s1
      const store = new SnapshotStore({ root, sessionId: '1:sub-s1' });
      const target = path.join(root, 'a.txt');
      fs.writeFileSync(target, 'old', 'utf-8');
      const id = store.record({ absPath: target, before: 'old', existed: true, tool: 'edit_file' });
      assert.ok(id, '快照应记录成功');
      assert.strictEqual(store.sessionId, '1:sub-s1', '原始 id 要保留给冲突提示');
      assert.ok(!store.dirName.includes(':'), '目录名必须已转义');
      fs.writeFileSync(target, 'new', 'utf-8');
      assert.strictEqual(store.undo(1).undone, 1);
      assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'old');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await t('closeAll 关闭每个子代理的 MCP 连接', async () => {
    const { manager, created } = makeManager();
    await manager.spawn({ task: 'a' });
    await manager.spawn({ task: 'b' });
    await manager.closeAll();
    assert.ok(created.every((a) => a.closed));
  });

  await t('spawn_agent schema 存在且 task 必填', () => {
    const s = TOOL_SCHEMAS.find((x) => x.function.name === 'spawn_agent');
    assert.ok(s, '缺少 spawn_agent schema');
    assert.deepStrictEqual(s.function.parameters.required, ['task']);
    assert.strictEqual(s.function.parameters.additionalProperties, false);
    assert.match(s.function.description, /child agent/i);
  });

  await t('空任务直接拒绝', async () => {
    const { manager } = makeManager();
    const r = await manager.spawn({ task: '   ' });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /任务描述/);
  });

  await t('spawn 记录用户轮次信息，summary 带出 turnId / turnLabel', async () => {
    const { manager } = makeManager();
    const turn = { id: 't123-1', label: '审查最近的改动', startedAt: 123 };
    await manager.spawn({ task: '看 git 提交' }, undefined, turn);
    const listed = manager.list()[0];
    assert.strictEqual(listed.turnId, 't123-1');
    assert.strictEqual(listed.turnLabel, '审查最近的改动');
    await manager.closeAll();
  });

  await t('不同轮次的 spawn 保留各自批次，不互相覆盖', async () => {
    const { manager } = makeManager();
    await manager.spawn({ task: 'a' }, undefined, { id: 't1', label: '任务一' });
    await manager.spawn({ task: 'b' }, undefined, { id: 't2', label: '任务二' });
    await manager.spawn({ task: 'c' }, undefined, { id: 't1', label: '任务一' });
    const byTurn = new Map();
    for (const e of manager.list()) {
      if (!byTurn.has(e.turnId)) byTurn.set(e.turnId, []);
      byTurn.get(e.turnId).push(e.id);
    }
    assert.deepStrictEqual([...byTurn.keys()], ['t1', 't2']);
    assert.deepStrictEqual(byTurn.get('t1'), ['s1', 's3']);
    assert.deepStrictEqual(byTurn.get('t2'), ['s2']);
    await manager.closeAll();
  });

  await t('没传轮次时不编造批次，保持空字符串', async () => {
    const { manager } = makeManager();
    await manager.spawn({ task: '旧调用' });
    const listed = manager.list()[0];
    assert.strictEqual(listed.turnId, '');
    assert.strictEqual(listed.turnLabel, '');
    await manager.closeAll();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
