'use strict';

// 工具输出 schema 校验：node test-v165.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolRegistry } = require('./src/tools/registry');
const { validateOutput } = require('./src/tools/output-schema');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'out-schema-'));

test('校验器覆盖 object / required / enum / array items', () => {
  const schema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mode: { enum: ['a', 'b'] },
      items: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok'],
    additionalProperties: true,
  };
  assert.deepStrictEqual(validateOutput(schema, { ok: true, mode: 'a', items: ['x'] }), []);
  assert.ok(validateOutput(schema, { mode: 'a' }).some((e) => e.includes('缺少必填')));
  assert.ok(validateOutput(schema, { ok: 'yes' }).some((e) => e.includes('期望 boolean')));
  assert.ok(validateOutput(schema, { ok: true, mode: 'c' }).some((e) => e.includes('enum')));
  assert.ok(validateOutput(schema, { ok: true, items: [1] }).some((e) => e.includes('items[0]')));
});

test('不支持的 schema 写法不误伤', () => {
  assert.deepStrictEqual(validateOutput({ type: 'nonsense' }, { anything: 1 }), []);
});

test('工具输出不符合声明时不会把坏值交给模型', async () => {
  const dir = tmp();
  const reg = new ToolRegistry({ workspaceRoot: dir });
  reg.registerTool(
    'typed_tool',
    async () => ({ ok: 'yes' }),
    undefined,
    { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  );
  const r = await reg.execute('typed_tool', {});
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('输出不符合声明'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('合法输出原样通过', async () => {
  const dir = tmp();
  const reg = new ToolRegistry({ workspaceRoot: dir });
  reg.registerTool(
    'typed_tool',
    async () => ({ ok: true, value: 42 }),
    undefined,
    { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  );
  const r = await reg.execute('typed_tool', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.value, 42);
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
