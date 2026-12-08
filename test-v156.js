'use strict';

/**
 * v1.5.6 测试：一轮审计修掉的五个问题。
 *
 *   1. CLI 会话没传 sessionId，所有会话共用 default 快照栈
 *   2. 写盘失败会留下幽灵快照，此后撤销永久被阻断
 *   3. 流式 delta 的 text 把本 chunk 拼了两遍
 *   4. 恢复历史时没丢弃「有 toolCalls 无结果」的半截消息
 *   5. 单条取消没设 abortRequested，factory 未返回时取消丢失
 */

const path = require('path');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');

const { Agent } = require(path.join(__dirname, 'src', 'core', 'agent.js'));
const { createSession } = require(path.join(__dirname, 'src', 'core', 'session.js'));
const { SubAgentManager } = require(path.join(__dirname, 'src', 'core', 'subagents.js'));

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
  constructor() { super(); this.aborted = false; }
  async run() {
    await new Promise((r) => setTimeout(r, 60));
    return { text: 'x', reason: this.aborted ? 'aborted' : 'completed' };
  }
  abort() { this.aborted = true; }
  async closeMCP() {}
}

(async () => {
  console.log('\nv1.5.6 审计修复测试\n');

  await t('CLI 两个会话拿到不同的快照 sessionId', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v156-cli-'));
    try {
      const cfg = { workspaceRoot: base, memoryDir: path.join(base, 'data'), maxContextTokens: 8000 };
      const a = createSession(cfg);
      const b = createSession(cfg);
      assert.strictEqual(a.agent.snapshots.sessionId, String(a.id));
      assert.strictEqual(b.agent.snapshots.sessionId, String(b.id));
      assert.notStrictEqual(a.agent.snapshots.sessionId, b.agent.snapshots.sessionId);
      await a.agent.closeMCP();
      await b.agent.closeMCP();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await t('写盘失败不留快照，撤销深度保持 0', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v156-ghost-'));
    const agent = new Agent({
      config: { workspaceRoot: ws, sessionId: 's1', memoryDir: path.join(ws, 'm') },
    });
    try {
      const target = path.join(ws, 'ro.txt');
      fs.writeFileSync(target, 'orig', 'utf-8');
      fs.chmodSync(target, 0o444);
      const r = await agent.tools.execute('write_file', { path: 'ro.txt', content: 'changed' }, {});
      assert.strictEqual(r.ok, false, '只读文件应当写入失败');
      assert.strictEqual(agent.undoDepth(), 0, '失败后不能留下快照');
      assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'orig');
      fs.chmodSync(target, 0o666);
    } finally {
      await agent.closeMCP();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await t('写成功后才记快照，且带 afterHash', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v156-order-'));
    const agent = new Agent({
      config: { workspaceRoot: ws, sessionId: 's1', memoryDir: path.join(ws, 'm') },
    });
    try {
      const r = await agent.tools.execute('write_file', { path: 'ok.txt', content: 'hello' }, {});
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.undoable, true);
      assert.strictEqual(agent.undoDepth(), 1);
      const snaps = agent.snapshots.list();
      assert.ok(snaps[0].afterHash, '快照应记录写后哈希');
    } finally {
      await agent.closeMCP();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await t('恢复历史时丢弃没有工具结果的 assistant 消息', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v156-restore-'));
    const mem = path.join(ws, 'm');
    fs.mkdirSync(mem, { recursive: true });
    fs.writeFileSync(path.join(mem, 'conversation.json'), JSON.stringify([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'read_file', arguments: {} }] },
      { role: 'assistant', content: '正常回复' },
    ]), 'utf-8');
    const agent = new Agent({ config: { workspaceRoot: ws, sessionId: 's', memoryDir: mem } });
    try {
      const r = agent.restoreSession();
      assert.strictEqual(r.dropped, 1, '半截工具调用应被丢弃');
      assert.deepStrictEqual(agent.history.map((m) => m.role), ['user', 'assistant']);
      assert.strictEqual(agent.history[1].content, '正常回复');
    } finally {
      await agent.closeMCP();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await t('流式 delta 的 text 不再重复拼接本 chunk', async () => {
    const src = fs.readFileSync(path.join(__dirname, 'src', 'core', 'agent.js'), 'utf-8');
    assert.match(src, /text:\s*fullText\s*\}\)/, 'delta.text 应直接用 fullText');
    assert.ok(!/text:\s*fullText\s*\+\s*piece/.test(src), '不能再拼一次 piece');
  });

  await t('单条取消在 factory 未返回时也生效', async () => {
    let built = null;
    const manager = new SubAgentManager({
      sessionId: 1,
      factory: async () => {
        await new Promise((r) => setTimeout(r, 40));
        built = new FakeAgent();
        return built;
      },
    });
    const p = manager.spawn({ task: '慢启动' });
    await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(manager.abort('s1'), true, '运行中的子代理应接受取消');
    const r = await p;
    assert.ok(built, 'factory 应已返回');
    assert.strictEqual(built.aborted, true, 'factory 返回后必须补上 abort');
    assert.strictEqual(r.status, 'aborted');
    await manager.closeAll();
  });

  await t('取消已结束的子代理返回 false', async () => {
    const manager = new SubAgentManager({ sessionId: 1, factory: async () => new FakeAgent() });
    await manager.spawn({ task: '短任务' });
    assert.strictEqual(manager.abort('s1'), false, '已结束的不该再接受取消');
    await manager.closeAll();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
