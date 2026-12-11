'use strict';

/**
 * 思考链展示测试：node test-v158.js
 * 覆盖 OpenAI 兼容 / Anthropic / Gemini 三种协议，以及 Agent 事件与历史隔离。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const openai = require('./src/llm/protocols/openai');
const anthropic = require('./src/llm/protocols/anthropic');
const gemini = require('./src/llm/protocols/gemini');
const { Agent } = require('./src/core/agent');
const { ProviderStore } = require('./src/providers/store');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

// ---------------------------------------------------------------- 协议解析

test('OpenAI 兼容：reasoning_content 单独走思考通道', () => {
  let text = '';
  let reasoning = '';
  const p = openai.createParser((d) => { text += d; }, (d) => { reasoning += d; });
  p.onEvent({ choices: [{ delta: { reasoning_content: '先想' } }] });
  p.onEvent({ choices: [{ delta: { reasoning_content: '一下' } }] });
  p.onEvent({ choices: [{ delta: { content: '答案' } }] });
  const out = p.finish();
  assert.strictEqual(out.content, '答案');
  assert.strictEqual(out.reasoning, '先想一下');
  assert.strictEqual(reasoning, '先想一下');
  assert.strictEqual(text, '答案');
});

test('OpenAI 兼容：非流式 reasoning_content 也能解析', () => {
  let reasoning = '';
  const out = openai.parseJson({
    choices: [{ message: { content: '答', reasoning_content: '思考' } }],
  }, () => {}, (d) => { reasoning += d; });
  assert.strictEqual(out.reasoning, '思考');
  assert.strictEqual(reasoning, '思考');
});

test('OpenAI 兼容：没有思考字段时 reasoning 为空', () => {
  let called = false;
  const out = openai.parseJson({ choices: [{ message: { content: '答' } }] }, () => {}, () => { called = true; });
  assert.strictEqual(out.reasoning, '');
  assert.strictEqual(called, false);
});

test('Anthropic：thinking_delta 解析为思考链', () => {
  let reasoning = '';
  const p = anthropic.createParser(() => {}, (d) => { reasoning += d; });
  p.onEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start');
  p.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '推理' } }, 'content_block_delta');
  p.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '结论' } }, 'content_block_delta');
  const out = p.finish();
  assert.strictEqual(out.reasoning, '推理');
  assert.strictEqual(out.content, '结论');
  assert.strictEqual(reasoning, '推理');
});

test('Gemini：part.thought 不混进正文', () => {
  let reasoning = '';
  let content = '';
  const p = gemini.createParser((d) => { content += d; }, (d) => { reasoning += d; });
  p.onEvent({ candidates: [{ content: { parts: [{ text: '思考', thought: true }, { text: '正文' }] } }] });
  const out = p.finish();
  assert.strictEqual(out.reasoning, '思考');
  assert.strictEqual(out.content, '正文');
  assert.strictEqual(reasoning, '思考');
  assert.strictEqual(content, '正文');
});

// ---------------------------------------------------------------- Agent 事件

function startServer(chunks) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function makeAgent(url, dir) {
  const providers = new ProviderStore({ dir: path.join(dir, 'providers') });
  return new Agent({
    providers,
    config: {
      workspaceRoot: dir,
      memoryDir: path.join(dir, 'memory'),
      llmUrl: url,
      llmApiKey: 'test-key',
      model: 'test-model',
      maxContextTokens: 0,
      enableNativeTools: false,
    },
  });
}

test('Agent：发出 reasoning:delta / reasoning:end，且不写进历史', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reason-'));
  const { server, port } = await startServer([
    { choices: [{ delta: { reasoning_content: '先分析' } }] },
    { choices: [{ delta: { reasoning_content: '问题' } }] },
    { choices: [{ delta: { content: '结论' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  const agent = await makeAgent(`http://127.0.0.1:${port}/v1/chat/completions`, dir);
  const deltas = [];
  let ended = '';
  agent.on('reasoning:delta', (p) => deltas.push(p.text));
  agent.on('reasoning:end', (p) => { ended = p.text; });

  try {
    await agent.run('你好');
    assert.ok(deltas.length >= 2, '应至少收到两次思考增量');
    assert.strictEqual(ended, '先分析问题');
    const assistant = agent.history.filter((m) => m.role === 'assistant').pop();
    assert.strictEqual(assistant.content, '结论');
    assert.strictEqual(assistant.reasoning, undefined, '思考链不能写进历史');
    assert.ok(!JSON.stringify(agent.history).includes('先分析'), '历史里不能出现思考内容');
  } finally {
    await agent.closeMCP();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent：没有思考字段时不发思考事件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noreason-'));
  const { server, port } = await startServer([
    { choices: [{ delta: { content: '直接回答' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  const agent = await makeAgent(`http://127.0.0.1:${port}/v1/chat/completions`, dir);
  let count = 0;
  agent.on('reasoning:delta', () => { count++; });

  try {
    await agent.run('你好');
    assert.strictEqual(count, 0);
    assert.strictEqual(agent.history.filter((m) => m.role === 'assistant').pop().content, '直接回答');
  } finally {
    await agent.closeMCP();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 执行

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
