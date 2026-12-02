'use strict';

/** 不依赖测试框架的冒烟测试：node test.js */

const assert = require('assert');
const A = require('./src/ui/ansi');
const { render } = require('./src/ui/layout');
const { resolveTheme } = require('./src/ui/theme');
const { parseToolCalls, StreamRouter } = require('./src/core/agent');
const { renderMarkdown } = require('./src/ui/markdown');

let pass = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

console.log('ansi');
test('中文按 2 列计算宽度', () => {
  assert.strictEqual(A.stringWidth('你好'), 4);
  assert.strictEqual(A.stringWidth('abc'), 3);
  assert.strictEqual(A.stringWidth('a中b'), 4);
});
test('ANSI 序列不计入宽度', () => {
  assert.strictEqual(A.stringWidth(A.fg('#ff0000') + '你好' + A.reset), 4);
});
test('emoji 按 2 列', () => {
  assert.strictEqual(A.stringWidth('🚀'), 2);
});
test('CJK 折行不超宽', () => {
  const lines = A.wrapText('这是一段很长的中文文本用来测试折行是否正确工作', 10);
  for (const l of lines) assert.ok(A.stringWidth(l) <= 10, `超宽: ${l}`);
});
test('truncate 保留省略号且不超宽', () => {
  const out = A.truncate(A.fg('#fff') + '这是一段很长的中文文本' + A.reset, 8);
  assert.ok(A.stringWidth(out) <= 8, `实际 ${A.stringWidth(out)}`);
});

console.log('markdown');
test('代码块被渲染成带边框的行', () => {
  const lines = renderMarkdown('```js\nconst a = 1;\n```', resolveTheme('dark'), 60);
  assert.ok(lines.some((l) => A.stripAnsi(l).includes('│')));
});
test('标题和列表', () => {
  const lines = renderMarkdown('# 标题\n- 第一项\n1. 第二项', resolveTheme('dark'), 60);
  assert.ok(A.stripAnsi(lines[0]).includes('标题'));
  assert.ok(A.stripAnsi(lines[1]).includes('第一项'));
});

console.log('tool call parsing');
test('标准单行 PARAMS', () => {
  const calls = parseToolCalls('TOOL: read_file\nPARAMS: {"path":"a.js"}');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].name, 'read_file');
  assert.strictEqual(calls[0].params.path, 'a.js');
});
test('多行 JSON + --- 分隔', () => {
  const src = [
    'TOOL: read_file',
    'PARAMS: {',
    '  "path": "a.js"',
    '}',
    '---',
    'TOOL: list_dir',
    'PARAMS: {"path": "."}',
  ].join('\n');
  const calls = parseToolCalls(src);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].params.path, 'a.js');
  assert.strictEqual(calls[1].name, 'list_dir');
});
test('带 markdown 围栏', () => {
  const calls = parseToolCalls('TOOL: list_dir\nPARAMS: ```json\n{"path":"."}\n```');
  assert.strictEqual(calls[0].params.path, '.');
});

console.log('stream router');
test('工具调用开头被识别，不吐正文', () => {
  const emitted = [];
  const r = new StreamRouter((x) => emitted.push(x));
  r.push('TOOL:');
  r.push(' read_file\nPARAMS: {"path":"a"}');
  const out = r.finish();
  assert.strictEqual(emitted.length, 0);
  assert.strictEqual(out.toolCalls.length, 1);
});
test('普通正文逐字吐出', () => {
  const emitted = [];
  const r = new StreamRouter((x) => emitted.push(x));
  for (const ch of '你好世界，这是正文。') r.push(ch);
  const out = r.finish();
  assert.ok(emitted.join('').includes('你好'));
  assert.strictEqual(out.toolCalls.length, 0);
});
test('正文后接工具块能切开', () => {
  const emitted = [];
  const r = new StreamRouter((x) => emitted.push(x));
  r.push('这是结论。');
  r.push('\n---\nTOOL: read_file\nPARAMS: {"path":"a"}');
  const out = r.finish();
  assert.ok(emitted.join('').includes('这是结论'));
  assert.strictEqual(out.toolCalls.length, 1);
});

console.log('layout');
test('输出行数严格等于 rows', () => {
  const state = {
    theme: resolveTheme('dark'),
    header: { title: 'x', model: 'm' },
    blocks: [{ type: 'user', text: '测试' }],
    input: { value: '', cursor: 0 },
    status: {},
    scroll: 0,
    frame: 0,
  };
  for (const rows of [10, 24, 40]) {
    const { lines } = render(state, 80, rows);
    assert.strictEqual(lines.length, rows);
    for (const l of lines) assert.strictEqual(A.stringWidth(l), 80);
  }
});
test('中文输入时光标位置按列计算', () => {
  const state = {
    theme: resolveTheme('dark'),
    header: {},
    blocks: [],
    input: { value: '中文abc', cursor: 2 },
    status: {},
    scroll: 0,
  };
  const { cursor } = render(state, 80, 24);
  assert.strictEqual(cursor.col, 3 + 4 + 1); // prompt 3 列 + "中文" 4 列 + 1（1-based）
});

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
