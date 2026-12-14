'use strict';

// 小巧化改造验证：node test-v163.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolRegistry } = require('./src/tools/registry');
const { loadPolicy } = require('./src/security/policy');
const { Agent } = require('./src/core/agent');
const { ProviderStore } = require('./src/providers/store');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('默认没有工具需要审批，避免 CLI 一上来全被拒', () => {
  assert.deepStrictEqual(loadPolicy({ workspaceRoot: tmp('pol-') }).approvalTools, []);
});

test('点名的工具在审批钩子拒绝时不执行', async () => {
  const dir = tmp('tool-approval-');
  const reg = new ToolRegistry({ workspaceRoot: dir, approvalTools: ['danger'] });
  let ran = 0;
  reg.registerTool('danger', async () => { ran++; return { ok: true }; });
  reg.setApprovalGuard(async () => false);
  const r = await reg.execute('danger', { x: 1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  assert.strictEqual(ran, 0, '拒绝后工具体不能执行');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('审批通过后工具执行一次', async () => {
  const dir = tmp('tool-approval-ok-');
  const reg = new ToolRegistry({ workspaceRoot: dir, approvalTools: ['danger'] });
  let ran = 0;
  reg.registerTool('danger', async () => { ran++; return { ok: true, value: 42 }; });
  reg.setApprovalGuard(async (req) => req.tool === 'danger');
  const r = await reg.execute('danger', { x: 1 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(ran, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('需要审批但没有钩子时 fail-closed', async () => {
  const dir = tmp('tool-approval-none-');
  const reg = new ToolRegistry({ workspaceRoot: dir, approvalTools: ['danger'] });
  reg.registerTool('danger', async () => ({ ok: true }));
  const r = await reg.execute('danger', {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('工具在请求发出后新注册，本轮不能调用', async () => {
  const dir = tmp('step-freeze-');
  const a = new Agent({
    providers: new ProviderStore({ dir: path.join(dir, 'providers') }),
    config: { workspaceRoot: dir, memoryDir: path.join(dir, 'memory'), llmUrl: 'http://127.0.0.1:1/v1', model: 'x' },
  });
  const stepTools = new Set(['old_tool']);
  a.tools.registerTool('late_tool', async () => ({ ok: true }));
  const r = await a._executeToolCall(
    { name: 'late_tool', arguments: {} }, {}, { restricted: false, names: new Set() }, stepTools,
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  assert.ok(r.error.includes('不是本轮开始时声明的工具'));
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
