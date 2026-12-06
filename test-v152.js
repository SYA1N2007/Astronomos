'use strict';

/**
 * v1.5.2 回归：并发写入、会话快照隔离、取消后的孤立消息。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const { ToolRegistry } = require('./src/tools/registry');
const { loadPolicy } = require('./src/security/policy');
const { SnapshotStore } = require('./src/safety/snapshots');
const { Agent } = require('./src/core/agent');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (err) { fail++; console.log(`  ✗ ${name}\n      ${err.message}`); }
}

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-${tag}-`));
}

(async () => {
  await t('并行编辑同一个文件时两处改动都不丢', async () => {
    const ws = tmpdir('write-race');
    try {
      const reg = new ToolRegistry(loadPolicy({ workspaceRoot: ws }));
      const target = 'a.txt';
      fs.writeFileSync(path.join(ws, target), 'a=X\nb=Y\n', 'utf-8');

      const results = await Promise.all([
        reg.execute('edit_file', { path: target, edits: [{ search: 'X', replace: 'A' }] }),
        reg.execute('edit_file', { path: target, edits: [{ search: 'Y', replace: 'B' }] }),
      ]);

      assert.ok(results.every((r) => r.ok), `有编辑失败：${JSON.stringify(results)}`);
      const content = fs.readFileSync(path.join(ws, target), 'utf-8');
      assert.ok(content.includes('a=A'), `第一处改动丢了：${content}`);
      assert.ok(content.includes('b=B'), `第二处改动丢了：${content}`);
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await t('不同文件的编辑仍然并行，不互相阻塞', async () => {
    const ws = tmpdir('write-parallel');
    try {
      const reg = new ToolRegistry(loadPolicy({ workspaceRoot: ws }));
      fs.writeFileSync(path.join(ws, 'a.txt'), 'A', 'utf-8');
      fs.writeFileSync(path.join(ws, 'b.txt'), 'B', 'utf-8');
      const started = Date.now();
      const rs = await Promise.all([
        reg.execute('edit_file', { path: 'a.txt', edits: [{ search: 'A', replace: '1' }] }),
        reg.execute('edit_file', { path: 'b.txt', edits: [{ search: 'B', replace: '2' }] }),
      ]);
      assert.ok(rs.every((r) => r.ok));
      assert.ok(Date.now() - started < 2000, '两个不相干的文件不该被串行拖慢');
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await t('两个会话的快照目录互相隔离', async () => {
    const ws = tmpdir('snap-isolate');
    try {
      const a = new SnapshotStore({ root: ws, sessionId: '1' });
      const b = new SnapshotStore({ root: ws, sessionId: '2' });
      a.record({ absPath: path.join(ws, 'x.txt'), before: 'one', existed: true, tool: 'edit_file' });
      b.record({ absPath: path.join(ws, 'y.txt'), before: 'two', existed: true, tool: 'edit_file' });
      assert.strictEqual(a.list().length, 1);
      assert.strictEqual(b.list().length, 1);
      assert.notStrictEqual(a.list()[0].dir, b.list()[0].dir);
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await t('Agent 构造时传入的 sessionId 决定快照目录', async () => {
    const ws = tmpdir('agent-session');
    try {
      const agent = new Agent({ config: {
        workspaceRoot: ws, memoryDir: path.join(ws, 'mem'), sessionId: '42',
      } });
      assert.strictEqual(agent.snapshots.sessionId, '42');
      await agent.closeMCP();
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await t('取消后孤立的用户消息不会留在有历史的会话里', async () => {
    const ws = tmpdir('orphan');
    try {
      const { EventEmitter } = require('events');
      const agent = new Agent({ config: {
        workspaceRoot: ws, memoryDir: path.join(ws, 'mem'), sessionId: '7',
      } });
      // 模拟"恢复过历史"：history 里已有内容，不是只有刚 push 的一条
      agent.history = [
        { role: 'user', content: '之前的目标' },
        { role: 'assistant', content: '之前的回复' },
      ];
      // 让首次 LLM 调用被取消；run() 会走 aborted 分支并在 finally 清理
      agent._callLLM = async () => {
        agent.abortCtrl.abort();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      };
      await agent.run('这条不该留下');
      assert.ok(
        !agent.history.some((m) => m.role === 'user' && m.content === '这条不该留下'),
        '取消后孤立的用户消息应被移除',
      );
      assert.strictEqual(agent.history.length, 2, '原有历史应保留');
      await agent.closeMCP();
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
