'use strict';

/**
 * v1.3.1 测试：node test-v131.js
 * 覆盖：provider 配置 CRUD、密钥隔离、三种协议请求/解析、运行时模型切换。
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { App } = require('./src/ui/app');
const { ProviderStore } = require('./src/providers/store');
const { CATALOG, getCatalogEntry, fromCatalog } = require('./src/providers/catalog');
const { streamChat, PROTOCOLS } = require('./src/core/llm');
const { modelPickerQuery, buildModelEntries } = require('./src/ui/palette');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-prov-${tag}-`));
}

function makeStore(dir) {
  return new ProviderStore({ dir });
}

function makeAgent(dir, store) {
  return new Agent({
    providers: store,
    config: {
      llmUrl: 'http://127.0.0.1:1/v1/chat/completions',
      llmApiKey: '',
      model: 'fallback',
      memoryDir: path.join(dir, 'data'),
      enableNativeTools: false,
      maxContextTokens: 0,
    },
  });
}

// ---------------------------------------------------------------- 目录

test('内置目录含常见 provider 且分协议', () => {
  assert.ok(CATALOG.length >= 10);
  assert.strictEqual(getCatalogEntry('deepseek').protocol, 'openai-chat');
  assert.strictEqual(getCatalogEntry('anthropic').protocol, 'anthropic');
  assert.strictEqual(getCatalogEntry('gemini').protocol, 'gemini');
});

test('fromCatalog 返回可直接保存的配置且不含密钥', () => {
  const p = fromCatalog('deepseek');
  assert.strictEqual(p.id, 'deepseek');
  assert.strictEqual(p.keyEnv, 'DEEPSEEK_API_KEY');
  assert.strictEqual(p.key, '');
  assert.ok(p.models.includes('deepseek-chat'));
  assert.throws(() => fromCatalog('nope'), /没有/);
});

// ---------------------------------------------------------------- 配置存储

test('存储：添加内置 provider 并落盘', () => {
  const dir = tmpdir('add');
  const s = makeStore(dir);
  s.add({}, { catalog: 'deepseek' });
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf-8'));
  assert.ok(raw.providers.some((p) => p.id === 'deepseek'));
  // 添加不自动切换，保持用户当前选择
  assert.strictEqual(raw.active, 'default');

  s.setActive('deepseek');
  const s2 = makeStore(dir);
  assert.strictEqual(s2.getActive().id, 'deepseek');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：自定义 provider 的增删改', () => {
  const dir = tmpdir('crud');
  const s = makeStore(dir);
  s.add({ id: 'mygw', name: 'My Gateway', url: 'https://gw.example/v1', protocol: 'openai-chat' });
  assert.strictEqual(s.list().length, 2);

  s.update('mygw', { name: '改名', models: ['m1', 'm2'] });
  assert.strictEqual(s.get('mygw').name, '改名');
  assert.deepStrictEqual(s.get('mygw').models, ['m1', 'm2']);

  s.setActive('mygw');
  s.remove('mygw');
  assert.ok(!s.get('mygw'));
  assert.strictEqual(s.getActiveId(), 'default');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：明文密钥只进 credentials.json，配置里不出现', () => {
  const dir = tmpdir('cred');
  const s = makeStore(dir);
  s.add({ id: 'sk', name: 'sk', url: 'https://x', key: 'sk-SECRET123' });

  const configText = fs.readFileSync(path.join(dir, 'providers.json'), 'utf-8');
  assert.ok(!configText.includes('sk-SECRET123'), '配置文件不能有明文密钥');
  const credText = fs.readFileSync(path.join(dir, 'credentials.json'), 'utf-8');
  assert.ok(credText.includes('sk-SECRET123'));
  assert.strictEqual(s.resolveApiKey(s.get('sk')), 'sk-SECRET123');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：env: 引用从环境变量解析', () => {
  const dir = tmpdir('envkey');
  process.env.ASTRO_TEST_KEY = 'from-env';
  const s = makeStore(dir);
  s.add({ id: 'envp', name: 'envp', url: 'https://x', key: 'env:ASTRO_TEST_KEY' });
  assert.strictEqual(s.resolveApiKey(s.get('envp')), 'from-env');
  assert.ok(!fs.existsSync(path.join(dir, 'credentials.json')));
  delete process.env.ASTRO_TEST_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：重复 ID / 非法 ID / 未知协议被拒', () => {
  const dir = tmpdir('invalid');
  const s = makeStore(dir);
  assert.throws(() => s.add({ id: '1bad', url: 'x' }), /ID/);
  assert.throws(() => s.add({ id: 'good', name: 'g', url: 'x', protocol: 'weird' }), /协议/);
  s.add({ id: 'good', name: 'g', url: 'x' });
  assert.throws(() => s.add({ id: 'good', name: 'g', url: 'x' }), /已存在/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('connection 返回协议与解析后的密钥', () => {
  const dir = tmpdir('conn');
  process.env.ASTRO_CONN_KEY = 'k123';
  const s = makeStore(dir);
  s.add({ id: 'c', name: 'c', url: 'https://gw/v1', key: 'env:ASTRO_CONN_KEY', models: ['m1'] });
  s.setActive('c');
  const c = s.connection();
  assert.strictEqual(c.protocol, 'openai-chat');
  assert.strictEqual(c.apiKey, 'k123');
  assert.strictEqual(c.model, 'm1');
  assert.strictEqual(s.resolveModel(s.get('c'), 'custom-out-of-catalog'), 'custom-out-of-catalog');
  delete process.env.ASTRO_CONN_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- Agent 真切换

test('useModel 真正改变请求使用的 model', () => {
  const dir = tmpdir('model');
  const store = makeStore(dir);
  const a = makeAgent(dir, store);
  assert.strictEqual(a.connection().model, 'fallback');

  a.useModel('deepseek-reasoner');
  assert.strictEqual(a.connection().model, 'deepseek-reasoner');
  assert.notStrictEqual(a.config.model, 'deepseek-reasoner', '不应偷偷改全局 config');

  let seen = null;
  a.on('modelchange', (p) => { seen = p; });
  a.useModel('another');
  assert.strictEqual(seen.model, 'another');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('useProvider 切换端点与模型，且发 modelchange', () => {
  const dir = tmpdir('usep');
  const store = makeStore(dir);
  store.add({}, { catalog: 'deepseek' });
  store.add({ id: 'gw', name: 'gw', url: 'https://gw/v1', models: ['gm'] });
  const a = makeAgent(dir, store);
  let seen = null;
  a.on('modelchange', (p) => { seen = p; });

  const info = a.useProvider('deepseek');
  assert.strictEqual(info.providerId, 'deepseek');
  assert.strictEqual(info.model, 'deepseek-chat');
  assert.deepStrictEqual(seen, info);

  a.useProvider('gw');
  assert.strictEqual(a.connection().url, 'https://gw/v1');
  assert.strictEqual(a.connection().model, 'gm');
  assert.throws(() => a.useProvider('nope'), /没有这个提供商/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 协议

test('OpenAI 协议请求体与 Bearer 鉴权', () => {
  const p = PROTOCOLS['openai-chat'];
  const built = p.buildRequest({
    url: 'https://x/v1/chat/completions', apiKey: 'K', model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't', parameters: {} } }],
  });
  assert.strictEqual(built.headers.Authorization, 'Bearer K');
  assert.strictEqual(built.body.model, 'm');
  assert.strictEqual(built.body.stream, true);
  assert.strictEqual(built.body.tools.length, 1);
});

test('Anthropic 协议把 system 抽出并转换工具', () => {
  const p = PROTOCOLS.anthropic;
  const built = p.buildRequest({
    url: 'https://api.anthropic.com/v1/messages', apiKey: 'K', model: 'claude',
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'hi' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: { type: 'object' } } }],
  });
  assert.strictEqual(built.headers['x-api-key'], 'K');
  assert.strictEqual(built.headers['anthropic-version'], '2023-06-01');
  assert.strictEqual(built.body.system, 'SYS');
  assert.strictEqual(built.body.messages.length, 1);
  assert.strictEqual(built.body.tools[0].name, 'read_file');
  assert.deepStrictEqual(built.body.tools[0].input_schema, { type: 'object' });
});

test('Gemini 协议把 key/model 放进 URL', () => {
  const p = PROTOCOLS.gemini;
  const built = p.buildRequest({
    url: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'K', model: 'gemini-2.0-flash',
    messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object' } } }],
  });
  assert.ok(built.url.includes('/models/gemini-2.0-flash:streamGenerateContent'));
  assert.ok(built.url.includes('key=K'));
  assert.strictEqual(built.body.systemInstruction.parts[0].text, 'SYS');
  assert.strictEqual(built.body.tools[0].functionDeclarations[0].name, 't');
});

test('OpenAI SSE 解析流式工具参数', () => {
  const p = PROTOCOLS['openai-chat'];
  const parser = p.createParser(() => {});
  parser.onEvent({ choices: [{ delta: { content: '你好' } }] });
  parser.onEvent({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"p"' } }] } }] });
  parser.onEvent({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a"}' } }] } }] });
  const r = parser.finish();
  assert.strictEqual(r.content, '你好');
  assert.strictEqual(r.toolCalls.length, 1);
  assert.strictEqual(r.toolCalls[0].arguments, '{"p":"a"}');
});

test('Anthropic SSE 解析 tool_use 分片', () => {
  const p = PROTOCOLS.anthropic;
  const parser = p.createParser(() => {});
  parser.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }, 'content_block_delta');
  parser.onEvent({
    type: 'content_block_start', index: 1,
    content_block: { type: 'tool_use', id: 't1', name: 'read_file', input: {} },
  }, 'content_block_start');
  parser.onEvent({
    type: 'content_block_delta', index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"path":"x"}' },
  }, 'content_block_delta');
  const r = parser.finish();
  assert.strictEqual(r.content, 'ok');
  assert.strictEqual(r.toolCalls[0].name, 'read_file');
  assert.deepStrictEqual(r.toolCalls[0].arguments, { path: 'x' });
});

test('Gemini SSE 解析 functionCall', () => {
  const p = PROTOCOLS.gemini;
  const parser = p.createParser(() => {});
  parser.onEvent({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] });
  parser.onEvent({ candidates: [{ content: { parts: [{ functionCall: { name: 't', args: { a: 1 } } }] } }] });
  const r = parser.finish();
  assert.strictEqual(r.content, 'hi');
  assert.deepStrictEqual(r.toolCalls[0].arguments, { a: 1 });
});

test('streamChat 按协议发出对应请求（mock server）', async () => {
  let captured = null;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      captured = { url: req.url, headers: req.headers, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG"}}\n\n');
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const out = await streamChat({
    protocol: 'anthropic',
    url: `http://127.0.0.1:${port}/v1/messages`,
    apiKey: 'SECRET',
    model: 'claude-x',
    messages: [{ role: 'user', content: 'ping' }],
  });

  assert.strictEqual(out.content, 'PONG');
  assert.strictEqual(captured.headers['x-api-key'], 'SECRET');
  assert.strictEqual(captured.body.model, 'claude-x');
  srv.close();
});

// ---------------------------------------------------------------- UI

test('modelPickerQuery 只识别 /model 后带空格', () => {
  assert.strictEqual(modelPickerQuery('/model'), null);
  assert.strictEqual(modelPickerQuery('/model '), '');
  assert.strictEqual(modelPickerQuery('/model dee'), 'dee');
  assert.strictEqual(modelPickerQuery('/provider'), null);
});

test('buildModelEntries 目录外 ID 也可选', () => {
  const entries = buildModelEntries(['a', 'b'], 'custom-x');
  assert.strictEqual(entries[0].name, 'custom-x');
  assert.strictEqual(entries[0].kind, 'model');
  const none = buildModelEntries([], '');
  assert.strictEqual(none.length, 0);
});

test('/model 命令真正改变 agent 的模型', () => {
  const dir = tmpdir('uimodel');
  const store = makeStore(dir);
  store.add({}, { catalog: 'deepseek' });
  const app = new App({
    agent: makeAgent(dir, store),
    theme: 'light',
    header: { model: 'fallback' },
    config: { memoryDir: path.join(dir, 'data') },
  });
  app._render = () => {};

  app._runCommand('/model deepseek-reasoner');
  assert.strictEqual(app.agent.connection().model, 'deepseek-reasoner');
  assert.strictEqual(app.header.model, 'deepseek-reasoner');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/provider 命令可添加、切换、删除', () => {
  const dir = tmpdir('uiprov');
  const store = makeStore(dir);
  const app = new App({
    agent: makeAgent(dir, store),
    theme: 'light',
    header: {},
    config: { memoryDir: path.join(dir, 'data') },
  });
  app._render = () => {};

  app._runCommand('/provider add deepseek');
  assert.ok(app.agent.listProviders().some((p) => p.id === 'deepseek'));
  app._runCommand('/provider use deepseek');
  assert.strictEqual(app.agent.getModelInfo().providerId, 'deepseek');
  app._runCommand('/provider models deepseek custom-a,custom-b');
  assert.deepStrictEqual(store.get('deepseek').models, ['custom-a', 'custom-b']);
  app._runCommand('/provider rm deepseek');
  assert.ok(!app.agent.listProviders().some((p) => p.id === 'deepseek'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('模型面板：/model 后输入过滤出候选', () => {
  const dir = tmpdir('uipick');
  const store = makeStore(dir);
  store.add({}, { catalog: 'deepseek' });
  const app = new App({
    agent: makeAgent(dir, store),
    theme: 'light',
    header: {},
    config: { memoryDir: path.join(dir, 'data') },
  });
  app._render = () => {};
  app.agent.useProvider('deepseek');

  app.editor.setValue('/model reasoner');
  // editor 的 change 监听在 start() 里才绑定，测试里手动同步面板状态
  app._refreshPalette();
  assert.ok(app.palette, '应打开模型面板');
  assert.strictEqual(app.palette.mode, 'model');
  assert.ok(app.palette.entries.some((e) => e.name === 'deepseek-reasoner'));

  // 前缀命中的自由输入排在目录命中之前；两者都可选
  app._applyPalette();
  assert.strictEqual(app.agent.connection().model, 'reasoner');
  assert.strictEqual(app.editor.value, '');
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
