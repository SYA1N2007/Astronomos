'use strict';

// 消息队列测试：node test-v160.js

const assert = require('assert');
const { MessageQueue } = require('./src/core/message-queue');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

test('FIFO 顺序与唯一 id', () => {
  const q = new MessageQueue();
  const a = q.enqueue('第一条');
  const b = q.enqueue('第二条');
  assert.strictEqual(a.position, 1);
  assert.strictEqual(b.position, 2);
  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(q.size(), 2);
  assert.strictEqual(q.shift().text, '第一条');
  assert.strictEqual(q.shift().text, '第二条');
  assert.strictEqual(q.shift(), null);
});

test('list 返回副本，外部改不动内部队列', () => {
  const q = new MessageQueue();
  q.enqueue('原值');
  const list = q.list();
  list[0].text = '被篡改';
  assert.strictEqual(q.peek().text, '原值');
});

test('取消队首、队中与不存在的 id', () => {
  const q = new MessageQueue();
  const a = q.enqueue('A');
  const b = q.enqueue('B');
  const c = q.enqueue('C');
  assert.strictEqual(q.cancel(b.id), true);
  assert.strictEqual(q.size(), 2);
  assert.strictEqual(q.cancel(a.id), true);
  assert.deepStrictEqual(q.list().map((x) => x.text), ['C']);
  assert.strictEqual(q.cancel('nope'), false);
  assert.strictEqual(q.cancel(c.id), true);
  assert.strictEqual(q.size(), 0);
});

test('清空返回被清掉的数量', () => {
  const q = new MessageQueue();
  q.enqueue('A');
  q.enqueue('B');
  assert.strictEqual(q.clear(), 2);
  assert.strictEqual(q.size(), 0);
  assert.strictEqual(q.peek(), null);
});

test('空文本不特殊处理，由调用方校验', () => {
  const q = new MessageQueue();
  q.enqueue('   ');
  assert.strictEqual(q.peek().text, '   ');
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
