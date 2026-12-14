'use strict';

// 子代理控制工具与历史继承：node test-v164.js

const assert = require('assert');
const { EventEmitter } = require('events');
const { SubAgentManager, seedHistory } = require('./src/core/subagents');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeAgent(calls, onRun) {
  const a = new EventEmitter();
  a.run = async (text) => {
    calls.push(text);
    if (onRun) await onRun(a, calls.length);
    return { text: `done:${text}`, reason: 'completed' };
  };
  a.abort = () => { a.aborted = true; };
  a.closeMCP = async () => {};
  return a;
}

test('seedHistory 只要文本对话并限制长度', () => {
  const seeded = seedHistory([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1' }] },
    { role: 'tool', content: 'raw', toolCallId: 't1' },
    { role: 'assistant', content: 'answer' },
  ]);
  assert.deepStrictEqual(seeded, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'answer' },
  ]);
  const many = seedHistory(Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `m${i}` })), 5);
  assert.strictEqual(many.length, 5);
  assert.strictEqual(many[0].content, 'm55');
});

test('运行中的后续消息排队，当前任务结束后依次执行', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => fakeAgent(calls, async (a, n) => { if (n === 1) await gate; }),
  });
  const first = manager.spawn({ task: 'first' });
  await wait(20);
  const queued = manager.message('s1', 'second');
  assert.strictEqual(queued.queued, true);
  assert.strictEqual(manager.get('s1').queue.size(), 1);
  release();
  await first;
  assert.deepStrictEqual(calls, ['first', 'second']);
  assert.strictEqual(manager.get('s1').queue.size(), 0);
  assert.strictEqual(manager.get('s1').status, 'done');
});

test('结束后的消息开启新一轮', async () => {
  const calls = [];
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => fakeAgent(calls),
  });
  await manager.spawn({ task: 'first' });
  const r = manager.message('s1', 'follow-up');
  assert.strictEqual(r.queued, false);
  await wait(50);
  assert.deepStrictEqual(calls, ['first', 'follow-up']);
  assert.strictEqual(manager.get('s1').status, 'done');
});

test('listForModel 给模型最小状态，interrupt 只打运行中的', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const manager = new SubAgentManager({
    sessionId: 'p1',
    factory: () => fakeAgent(calls, async (a, n) => { if (n === 1) await gate; }),
  });
  const first = manager.spawn({ task: 'long', label: '长任务' });
  await wait(20);
  const list = manager.listForModel();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].label, '长任务');
  assert.strictEqual(list[0].status, 'running');
  assert.strictEqual(typeof list[0].progress, 'string');
  assert.strictEqual(manager.abort('missing'), false);
  assert.strictEqual(manager.abort('s1'), true);
  release();
  await first;
  assert.strictEqual(manager.get('s1').status, 'aborted');
  assert.strictEqual(manager.abort('s1'), false, '结束后不能再打断');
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
