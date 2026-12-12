'use strict';

// 子代理审计后的修复验证：node test-v162.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadAll } = require('./src/plugins/loader');
const { ToolRegistry } = require('./src/tools/registry');
const { redactContent } = require('./src/security/capabilities');
const { Agent } = require('./src/core/agent');
const { ProviderStore } = require('./src/providers/store');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('恢复历史时清掉反向校验后残留的孤儿 tool 消息', () => {
  const dir = tmp('restore-orphan-');
  fs.writeFileSync(path.join(dir, 'conversation.json'), JSON.stringify([
    { role: 'user', content: 'hi' },
    {
      role: 'assistant', content: '',
      toolCalls: [{ id: 'tc1', name: 'read_file' }, { id: 'tc2', name: 'exec_command' }],
    },
    { role: 'tool', content: 'file content', toolCallId: 'tc1', toolName: 'read_file' },
  ]));
  const a = new Agent({
    providers: new ProviderStore({ dir: path.join(dir, 'providers') }),
    config: { workspaceRoot: dir, memoryDir: dir, llmUrl: 'http://127.0.0.1:1/v1', model: 'x' },
  });
  assert.strictEqual(a.history.some((m) => m.role === 'tool'), false, '孤儿 tool 消息必须清掉');
  assert.strictEqual(a.history.some((m) => Array.isArray(m.toolCalls)), false, '缺结果的 assistant 必须丢掉');
  a.restoreSession();
  assert.strictEqual(a.history.some((m) => m.role === 'user'), true, '正常 user 消息要保留');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('单行 JSON 与点号 TOML 密钥脱敏', () => {
  const dir = tmp('redact-');
  const json = path.join(dir, 'config.json');
  fs.writeFileSync(json, '{"password":"s3cr3t","user":"bob"}');
  const r1 = redactContent(fs.readFileSync(json, 'utf-8'), json);
  assert.ok(!r1.includes('s3cr3t'), 'password 值不能出现');
  const toml = path.join(dir, 'settings.toml');
  fs.writeFileSync(toml, 'aws.secret_key=AKIASECRET');
  const r2 = redactContent(fs.readFileSync(toml, 'utf-8'), toml);
  assert.ok(!r2.includes('AKIASECRET'), '点号键的密钥值不能出现');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('插件裸 JSON Schema 的参数保留', () => {
  const dir = tmp('bare-schema-');
  const toolsDir = path.join(dir, '.astronomos', 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(path.join(toolsDir, 'bare.js'), `
module.exports = {
  name: 'bare_tool',
  description: 'bare schema',
  schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  execute: async (p) => ({ ok: true, echo: p.message }),
};
`, 'utf-8');
  const r = loadAll(dir);
  assert.strictEqual(r.errors.length, 0);
  const reg = new ToolRegistry({ workspaceRoot: dir });
  reg.registerTool(r.tools[0].name, r.tools[0].execute, r.tools[0].schema);
  const schema = reg.getToolSchemas().find((s) => s.function.name === 'bare_tool').function.parameters;
  assert.ok(schema.properties.message, '参数 message 不能丢');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('改过的插件文件会被重新 require', () => {
  const dir = tmp('hot-plugin-');
  const toolsDir = path.join(dir, '.astronomos', 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  const file = path.join(toolsDir, 'version.js');
  fs.writeFileSync(file, 'module.exports={name:"version_tool",description:"v1",execute:async()=>({v:1})};');
  assert.strictEqual(loadAll(dir).tools[0].description, 'v1');
  fs.writeFileSync(file, 'module.exports={name:"version_tool",description:"v2",execute:async()=>({v:2})};');
  assert.strictEqual(loadAll(dir).tools[0].description, 'v2');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('shell 模式下分号后的 curl 仍被网络授权拦截', async () => {
  const dir = tmp('shell-cap-');
  const reg = new ToolRegistry({
    workspaceRoot: dir,
    allowShell: true,
    blockedCommands: [],
    sensitiveCaps: { secretPaths: 'deny', inlineCode: 'deny', network: 'deny' },
  });
  const r = await reg._execCommand({ command: 'echo ok; curl https://example.com' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true, '第二条命令也不能绕过 deny');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('技能白名单在执行层也拦住伪造工具调用', async () => {
  const dir = tmp('whitelist-exec-');
  const skillDir = path.join(dir, '.astronomos', 'skills', 'limited');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'skill.md'), `---
name: limited
description: limited tools
tools: read_file
---

Body.`, 'utf-8');
  const a = new Agent({
    providers: new ProviderStore({ dir: path.join(dir, 'providers') }),
    config: { workspaceRoot: dir, memoryDir: path.join(dir, 'memory'), llmUrl: 'http://127.0.0.1:1/v1', model: 'x' },
  });
  a.activateSkill('limited');
  const called = [];
  const original = a.tools.execute.bind(a.tools);
  a.tools.execute = async (name, params, ctx) => { called.push(name); return original(name, params, ctx); };
  const wl = a._toolWhitelist();
  const denied = await a._executeToolCall({ name: 'exec_command', arguments: {} }, {}, wl);
  assert.strictEqual(denied.denied, true);
  assert.deepStrictEqual(called, [], '白名单外的工具不能真的执行');
  const allowed = await a._executeToolCall({ name: 'read_file', arguments: { path: 'nope' } }, {}, wl);
  assert.strictEqual(allowed.ok, false); // 文件不存在，但确实走到了执行
  assert.deepStrictEqual(called, ['read_file']);
  await a.closeMCP();
  fs.rmSync(dir, { recursive: true, force: true });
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
