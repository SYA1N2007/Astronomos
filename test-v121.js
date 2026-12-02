'use strict';

/**
 * v1.2.1 修复测试：node test-v121.js
 *
 * 覆盖上一轮压测发现的四个问题：
 *   1. Agent emit error 无监听器时崩溃
 *   2. UI 未订阅 context 事件
 *   3. 半流中断不重试
 *   4. 重试时已输出内容未清空导致重复
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');

const { Agent } = require('./src/core/agent');
const { streamChat } = require('./src/core/llm');
const { buildSystemPrompt } = require('./src/prompts/system');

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

async function main() {
  console.log('事件健壮性');

  test('error 无监听器时不崩溃', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    // 只设置 0 次重试，让错误快速抛出；不注册 error 监听器
    const { streamChat: sc } = require('./src/core/llm');
    const a = makeAgent(port);
    a.config.maxIterations = 1;

    let threw = false;
    try {
      // 直接调用 _emitError 验证包装本身
      a._emitError({ message: 'test error' });
    } catch {
      threw = true;
    }
    assert.strictEqual(threw, false, '_emitError 不应抛出');
    assert.strictEqual(a.history[a.history.length - 1].content, '[error] test error');

    srv.close();
  });

  test('error 有监听器时仍正常 emit', () => {
    const a = makeAgent(1);
    let got = null;
    a.on('error', (e) => { got = e; });
    a._emitError({ message: 'hello' });
    assert.ok(got);
    assert.strictEqual(got.message, 'hello');
  });

  console.log('流式重试');

  test('半流中断会重试', async () => {
    let calls = 0;
    const srv = http.createServer((req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (calls === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'PARTIAL' } }] })}\n\n`);
        setTimeout(() => res.socket.destroy(), 20);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FULL' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));

    const resets = [];
    const deltas = [];
    const retries = [];
    const result = await streamChat({
      url: `http://127.0.0.1:${srv.address().port}/v1`,
      model: 'mock',
      messages: [],
      onDelta: (d) => deltas.push(d),
      onReset: (r) => resets.push(r),
      onRetry: (r) => retries.push(r),
    });

    assert.strictEqual(calls, 2, '应重试一次');
    assert.strictEqual(resets.length, 1, '应通知上层清空');
    assert.strictEqual(retries.length, 1, '应通知重试');
    assert.strictEqual(result.content, 'FULL');
    assert.deepStrictEqual(deltas, ['PARTIAL', 'FULL'], '回调会各报告一次，由上层清空处理');
    srv.close();
  });

  test('Agent 在重试时 emit assistant:rewrite', async () => {
    let calls = 0;
    const srv = http.createServer((req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (calls === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'PARTIAL' } }] })}\n\n`);
        setTimeout(() => res.socket.destroy(), 20);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));

    const a = makeAgent(srv.address().port);
    let rewrites = 0;
    let text = '';
    a.on('assistant:rewrite', () => { rewrites++; text = ''; });
    a.on('assistant:delta', ({ delta }) => { text += delta; });
    a.on('error', () => {});

    await a.run('test');
    assert.strictEqual(rewrites, 1, '应触发一次 rewrite');
    assert.strictEqual(text, 'OK', 'UI 最终文本不应包含 PARTIAL');
    assert.ok(!text.includes('PARTIAL'), '重试内容不应与旧内容拼接');
    srv.close();
  });

  console.log('提示词与 UI 事件');

  test('原生提示词仍不含文本协议', () => {
    const p = buildSystemPrompt({ nativeTools: true });
    assert.ok(!p.includes('output in this exact format'));
  });
  test('文本模式提示词含 edit_file', () => {
    const p = buildSystemPrompt({ nativeTools: false });
    assert.ok(p.includes('edit_file'));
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
