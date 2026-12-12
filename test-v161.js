'use strict';

// 子代理管理器测试：node test-v161.js

const assert = require('assert');
const { EventEmitter } = require('events');
const { SubAgentManager } = require('./src/core/subagents');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function fakeAgent(emitter, hooks = {}) {
  const a = new EventEmitter();
  a.run = async () => {
    if (hooks.onRun) hooks.onRun(a);
    return { text: 'done', reason: 'completed' };
  };
  a.abort = () => { a.aborted = true; };
  a.closeMCP = async () => { a.closed = true; };
  emitter.push(a);
  return a;
}

test('并发同名工具按 id 对应结果，不串到另一条', async () => {
  const agents = [];
  let child;
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => {
      child = fakeAgent(agents, {
        onRun: (a) => {
          a.emit('tool:start', { id: 't1', name: 'exec_command', args: { command: 'a' } });
          a.emit('tool:start', { id: 't2', name: 'exec_command', args: { command: 'b' } });
          a.emit('tool:end', { id: 't1', name: 'exec_command', ok: false, duration: 10 });
          a.emit('tool:end', { id: 't2', name: 'exec_command', ok: true, duration: 20 });
        },
      });
      return child;
    },
  });
  await manager.spawn({ task: 'run two commands' });
  const steps = manager.get('s1').steps;
  assert.strictEqual(steps.length, 2);
  assert.strictEqual(steps[0].status, 'error', 't1 失败要记在 t1 上');
  assert.strictEqual(steps[1].status, 'ok', 't2 成功要记在 t2 上');
});

test('没有 id 时仍按名字回退匹配', async () => {
  const agents = [];
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => fakeAgent(agents, {
      onRun: (a) => {
        a.emit('tool:start', { name: 'read_file', args: { path: 'x' } });
        a.emit('tool:end', { name: 'read_file', ok: true, duration: 5 });
      },
    }),
  });
  await manager.spawn({ task: 'read' });
  assert.strictEqual(manager.get('s1').steps[0].status, 'ok');
});

test('淘汰最早完成项时归还 MCP 连接', async () => {
  const agents = [];
  const manager = new SubAgentManager({
    sessionId: 'p1', maxTotal: 2,
    factory: () => fakeAgent(agents),
  });
  const removed = [];
  manager.on('removed', (p) => removed.push(p.id));
  await manager.spawn({ task: 'first' });
  await manager.spawn({ task: 'second' });
  await manager.spawn({ task: 'third' });
  assert.deepStrictEqual(removed, ['s1']);
  assert.strictEqual(agents[0].closed, true, '被淘汰的 agent 必须 closeMCP');
  assert.strictEqual(manager.get('s1'), null);
});

test('并发上限拒绝新任务且标记 retryable', async () => {
  const agents = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const manager = new SubAgentManager({
    sessionId: 'p1', maxConcurrent: 1,
    factory: () => {
      const a = fakeAgent(agents);
      a.run = async () => { await gate; return { text: 'ok', reason: 'completed' }; };
      return a;
    },
  });
  const first = manager.spawn({ task: 'long' });
  await new Promise((r) => setTimeout(r, 20));
  const second = await manager.spawn({ task: 'short' });
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.retryable, true);
  release();
  await first;
});

test('factory 返回前取消也能传给子代理', async () => {
  const agents = [];
  let resolveFactory;
  const factoryGate = new Promise((r) => { resolveFactory = r; });
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => factoryGate,
  });
  const running = manager.spawn({ task: 'cancel me' });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(manager.abort('s1'), true);
  const child = new EventEmitter();
  child.run = async () => ({ text: '', reason: child.aborted ? 'aborted' : 'completed' });
  child.abort = () => { child.aborted = true; };
  child.closeMCP = async () => {};
  resolveFactory(child);
  const result = await running;
  assert.strictEqual(child.aborted, true, 'factory 返回后必须补上取消');
  assert.strictEqual(result.status, 'aborted');
});

(async () => {
  let pass = 0;
  let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
