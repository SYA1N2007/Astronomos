'use strict';

/**
 * v1.2.2 测试：node test-v122.js
 * 覆盖：abort 语义、历史清理、会话恢复、重试时长上限。
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { streamChat } = require('./src/core/llm');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function makeAgent(port, extra = {}) {
  return new Agent({
    config: {
      llmUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      model: 'mock',
      maxContextTokens: 0,
      memoryDir: os.tmpdir(),
      enableNativeTools: false,
      ...extra,
    },
  });
}

/** 起一个永不结束的 SSE 服务，用于测 abort */
function hangingServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '半句' } }] })}\n\n`);
      // 保持连接，等客户端 abort
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function main() {
  console.log('abort 语义');

  test('abort 后 done.reason 是 aborted 而非 error', async () => {
    const srv = await hangingServer();
    const a = makeAgent(srv.address().port);
    let reason = null;
    a.on('done', (r) => { reason = r.reason; });
    a.on('error', () => {});
    a.on('info', () => {});

    const p = a.run('问题');
    setTimeout(() => a.abort(), 80);
    await p;

    assert.strictEqual(reason, 'aborted');
    srv.close();
  });

  test('abort 后历史不留孤立 user 消息', async () => {
    const srv = await hangingServer();
    const a = makeAgent(srv.address().port);
    a.on('error', () => {});
    a.on('info', () => {});

    const p = a.run('问题');
    setTimeout(() => a.abort(), 80);
    await p;

    assert.strictEqual(a.history.length, 0, '没产生任何回复时，user 消息应被回滚');
    srv.close();
  });

  test('有回复后 abort，user 消息保留', async () => {
    let calls = 0;
    const srv = http.createServer((req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (calls === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '回复' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '继续' } }] })}\n\n`);
        // 挂着等 abort
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));

    const a = makeAgent(srv.address().port);
    a.on('error', () => {});
    a.on('info', () => {});

    await a.run('问题');
    assert.ok(a.history.some((m) => m.role === 'user'), '第一轮有回复，user 应保留');

    const p = a.run('第二个问题');
    setTimeout(() => a.abort(), 80);
    await p;

    assert.ok(a.history.filter((m) => m.role === 'user').length >= 2);
    srv.close();
  });

  console.log('会话恢复');

  test('恢复有效历史', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-s-'));
    const a = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: dir, enableNativeTools: false },
    });
    a.history = [
      { role: 'user', content: '目标' },
      { role: 'assistant', content: '回复' },
    ];
    a.memory.saveConversation(a.history);

    const b = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: dir, enableNativeTools: false },
    });
    const r = b.restoreSession();
    assert.strictEqual(r.restored, 2);
    assert.strictEqual(b.history[0].content, '目标');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('丢弃悬空的 tool 消息', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-s-'));
    const a = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: dir, enableNativeTools: false },
    });
    a.history = [
      { role: 'user', content: '目标' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'r' },
      { role: 'tool', toolCallId: 'c9', toolName: 'x', content: '悬空的' },
    ];
    a.memory.saveConversation(a.history);

    const b = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: dir, enableNativeTools: false },
    });
    const r = b.restoreSession();
    assert.strictEqual(r.restored, 3);
    assert.strictEqual(r.dropped, 1);
    assert.ok(b.history.every((m) => !(m.role === 'tool' && m.toolCallId === 'c9')));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('文件不存在时静默返回', () => {
    const a = makeAgent(1, { memoryDir: path.join(os.tmpdir(), 'astro-no-such-dir-xyz') });
    const r = a.restoreSession();
    assert.deepStrictEqual(r, { restored: 0, dropped: 0 });
  });

  console.log('重试上限');

  test('超过总时长上限后不再重试', async () => {
    let calls = 0;
    const srv = http.createServer((req, res) => {
      calls++;
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));

    // deadline 设成过去，立即耗尽
    const t0 = Date.now();
    await assert.rejects(
      streamChat({
        url: `http://127.0.0.1:${srv.address().port}/v1`,
        model: 'mock',
        messages: [],
        retryDeadlineMs: 1,
      }),
      /重试总时长已用尽/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `应在 deadline 后立即放弃，实际 ${elapsed}ms`);
    assert.ok(calls <= 2, `不应无限重试，实际 ${calls} 次`);
    srv.close();
  });

  // ----------------------------------------------------------------
  let pass = 0;
  let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main();
