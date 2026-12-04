'use strict';

/**
 * v1.4.1 测试：node test-v132.js
 * 覆盖审查发现的 bug 修复：非流式正文重复、密钥残留、附件串会话、
 * provider 被删后的兜底、CLI 参数覆盖、切会话标题同步。
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { App } = require('./src/ui/app');
const { ProviderStore } = require('./src/providers/store');
const { streamChat } = require('./src/core/llm');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-v132-${tag}-`));
}

function makeAgent(dir, store) {
  return new Agent({
    providers: store,
    config: {
      llmUrl: 'http://127.0.0.1:1/v1/chat/completions',
      model: 'fallback',
      memoryDir: path.join(dir, 'data'),
      enableNativeTools: false,
      maxContextTokens: 0,
    },
  });
}

function makeApp(dir, store) {
  const app = new App({
    agent: makeAgent(dir, store),
    theme: 'light',
    header: { model: 'fallback' },
    config: { memoryDir: path.join(dir, 'data') },
  });
  app._render = () => {};
  return app;
}

// ---------------------------------------------------------------- 正文重复

test('非流式响应正文只回调一次', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'HELLO_WORLD' }, finish_reason: 'stop' }],
      usage: { total_tokens: 5 },
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  const deltas = [];
  const out = await streamChat({
    url: `http://127.0.0.1:${srv.address().port}/v1/chat/completions`,
    model: 'm',
    messages: [],
    onDelta: (d) => deltas.push(d),
  });

  assert.strictEqual(out.content, 'HELLO_WORLD');
  assert.deepStrictEqual(deltas, ['HELLO_WORLD'], '正文不应重复输出');
  srv.close();
});

// ---------------------------------------------------------------- 密钥残留

test('切到 env: 时清掉旧明文密钥', () => {
  const dir = tmpdir('keyenv');
  const s = new ProviderStore({ dir });
  s.add({ id: 'x', name: 'x', url: 'https://gw', key: 'sk-OLD' });
  const credFile = path.join(dir, 'credentials.json');
  assert.ok(fs.readFileSync(credFile, 'utf-8').includes('sk-OLD'));

  process.env.ASTRO_V132_KEY = 'sk-ENV';
  s.update('x', { key: 'env:ASTRO_V132_KEY' });

  assert.strictEqual(s.resolveApiKey(s.get('x')), 'sk-ENV');
  assert.ok(!fs.existsSync(credFile), '切到 env: 后凭据文件应被删除');
  delete process.env.ASTRO_V132_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('清空密钥时删除旧凭据', () => {
  const dir = tmpdir('keyclear');
  const s = new ProviderStore({ dir });
  s.add({ id: 'x', name: 'x', url: 'https://gw', key: 'sk-OLD' });
  s.update('x', { key: '' });
  assert.strictEqual(s.resolveApiKey(s.get('x')), '');
  assert.ok(!fs.existsSync(path.join(dir, 'credentials.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 附件隔离

test('待发送附件按会话隔离', () => {
  const dir = tmpdir('attach');
  const store = new ProviderStore({ dir });
  const app = makeApp(dir, store);
  const s1 = app.active;

  app.attachments.push({ path: 'a.js', content: 'x' });
  assert.strictEqual(s1.attachments.length, 1);

  const s2 = app._newSession();
  assert.strictEqual(app.attachments.length, 0, '新会话不应继承附件');

  app.attachments.push({ path: 'b.md', content: 'y' });
  app._activate(s1);
  assert.deepStrictEqual(app.attachments.map((a) => a.path), ['a.js']);

  app._activate(s2);
  assert.deepStrictEqual(app.attachments.map((a) => a.path), ['b.md']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 删除兜底

test('provider 被另一会话删除后，原会话 connection 安全回退', () => {
  const dir = tmpdir('deleted');
  const store = new ProviderStore({ dir });
  store.add({ id: 'shared', name: 'shared', url: 'https://gw' });
  const a = makeAgent(dir, store);
  a.useProvider('shared');
  assert.strictEqual(a.connection().url, 'https://gw');

  // 模拟另一会话删掉了它
  store.remove('shared');

  const c = a.connection();
  assert.strictEqual(c.providerId, 'legacy', '应回退到 config 而不是抛错');
  assert.strictEqual(c.url, a.config.llmUrl);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- CLI 覆盖

test('--url / --key 覆盖用户级配置', () => {
  const dir = tmpdir('override');
  const store = new ProviderStore({ dir });
  store.add({ id: 'p', name: 'p', url: 'https://configured', key: 'sk-CFG', models: ['cfg-model'] });
  store.setActive('p');
  const a = makeAgent(dir, store);
  a.useProvider('p');

  a.connectionOverride = {
    url: 'http://127.0.0.1:9999/v1',
    apiKey: 'sk-CLI',
  };
  // cli.js 把 --model 写进会话状态，/model 仍可随时覆盖
  a.modelName = 'cli-model';

  const c = a.connection();
  assert.strictEqual(c.url, 'http://127.0.0.1:9999/v1');
  assert.strictEqual(c.apiKey, 'sk-CLI');
  assert.strictEqual(c.model, 'cli-model');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 标题同步

test('切换会话时模型标题同步', () => {
  const dir = tmpdir('header');
  const store = new ProviderStore({ dir });
  const app = makeApp(dir, store);
  const s1 = app.active;
  const s2 = app._newSession();

  s1.agent.useModel('model-A');
  s2.agent.useModel('model-B');

  app._activate(s1);
  assert.strictEqual(app.header.model, 'model-A');
  assert.strictEqual(app.state.header.model, 'model-A');

  app._activate(s2);
  assert.strictEqual(app.header.model, 'model-B');
  assert.strictEqual(app.state.header.model, 'model-B');
  fs.rmSync(dir, { recursive: true, force: true });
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
