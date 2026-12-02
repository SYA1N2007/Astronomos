'use strict';

/**
 * v1.2 新功能测试：node test-v12.js
 * 覆盖：token 估算、上下文压缩、SEARCH/REPLACE 编辑、原生 function calling。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { estimateTokens, estimateMessages } = require('./src/core/tokens');
const { compactHistory, shouldCompact } = require('./src/core/compaction');
const { COMPACTION_SYSTEM_PROMPT } = require('./src/prompts/compaction');
const { buildSystemPrompt, SYSTEM_PROMPT } = require('./src/prompts/system');
const { applyEdits, summarizeDiff, detectEol } = require('./src/tools/edit');
const { ToolRegistry } = require('./src/tools/registry');
const { loadPolicy } = require('./src/security/policy');
const { TOOL_SCHEMAS, describeToolsForPrompt } = require('./src/tools/schemas');
const { compactHistory: compactHistoryFn } = require('./src/core/compaction');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

async function main() {
  // ---------------------------------------------------------------- token 估算
  console.log('token 估算');
  test('中文按字数估算', () => {
    const t = estimateTokens('你好世界');
    assert.strictEqual(t, 4);
  });
  test('英文按 4 字符 1 token', () => {
    assert.strictEqual(estimateTokens('abcdefgh'), 2);
  });
  test('空字符串为 0', () => {
    assert.strictEqual(estimateTokens(''), 0);
    assert.strictEqual(estimateTokens(null), 0);
  });
  test('中英混合', () => {
    const t = estimateTokens('hello 你好 world');
    assert.ok(t > 0 && t < 20);
  });
  test('messages 数组含结构开销', () => {
    const n = estimateMessages([
      { role: 'system', content: 'abc' },
      { role: 'user', content: '你好' },
    ]);
    // 两条消息各 4 token 开销 + abc(1) + 你好(2) = 11
    assert.strictEqual(n, 11);
  });
  test('tool_calls 参数计入', () => {
    const a = estimateMessages([{ role: 'assistant', content: '', tool_calls: [] }]);
    const b = estimateMessages([{
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
    }]);
    assert.ok(b > a);
  });

  // ---------------------------------------------------------------- 压缩
  console.log('上下文压缩');
  test('压缩提示词是独立模块且结构完整', () => {
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('## Goal'));
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('## Constraints'));
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('## Done'));
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('## Findings'));
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('## Open'));
    assert.ok(COMPACTION_SYSTEM_PROMPT.includes('Never copy credentials'));
  });
  test('短历史不触发压缩', async () => {
    const h = [{ role: 'user', content: '你好' }];
    const r = await compactHistory({ history: h, summarize: async () => 'x' });
    assert.strictEqual(r.compacted, false);
    assert.strictEqual(r.history, h);
  });
  test('压缩保留原始目标、摘要和最近消息', async () => {
    const history = [
      { role: 'user', content: '原始目标：不要碰 config.js' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '中途消息1' },
      { role: 'assistant', content: '回复1' },
      { role: 'user', content: '中途消息2' },
      { role: 'assistant', content: '回复2' },
      { role: 'user', content: '最近消息' },
      { role: 'assistant', content: '最近回复' },
    ];
    let received = '';
    const r = await compactHistoryFn({
      history,
      keepRecent: 2,
      summarize: async (text) => { received = text; return '摘要内容' },
    });
    assert.strictEqual(r.compacted, true);
    assert.strictEqual(r.history[0].content, '原始目标：不要碰 config.js');
    assert.ok(r.history[1].content.includes('[CONTEXT SUMMARY'));
    assert.ok(r.history[1].content.includes('摘要内容'));
    assert.strictEqual(r.history[r.history.length - 1].content, '最近回复');
    assert.ok(received.includes('中途消息1'));
    assert.ok(!received.includes('原始目标'), '原始目标不应进入摘要');
    assert.ok(!received.includes('最近回复'), '最近消息不应进入摘要');
  });
  test('摘要失败时降级但不丢最近消息', async () => {
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `消息${i}`,
    }));
    const r = await compactHistoryFn({
      history,
      keepRecent: 2,
      summarize: async () => { throw new Error('boom') },
    });
    assert.strictEqual(r.compacted, true);
    assert.strictEqual(r.error, 'boom');
    assert.ok(r.history.length <= 3);
  });
  test('压缩不产生孤立的 tool 结果', async () => {
    const history = [
      { role: 'user', content: '目标' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: '结果' },
      { role: 'user', content: 'm1' }, { role: 'assistant', content: 'r1' },
      { role: 'user', content: 'm2' }, { role: 'assistant', content: 'r2' },
      { role: 'user', content: 'm3' }, { role: 'assistant', content: 'r3' },
    ];
    const r = await compactHistoryFn({
      history, keepRecent: 1, summarize: async () => '摘要',
    });
    // 最近消息里若有 tool，前面必须能找到对应 assistant toolCalls
    const recentStart = r.history.findIndex((m) => m.content === 'r3');
    const tail = r.history.slice(0, recentStart);
    for (const m of tail) {
      if (m.role === 'tool') {
        assert.ok(tail.some((x) => x.role === 'assistant' && x.toolCalls?.some((t) => t.id === m.toolCallId)));
      }
    }
  });
  test('shouldCompact 按 token 阈值判断', () => {
    const h = [{ role: 'user', content: 'x'.repeat(4000) }];
    assert.strictEqual(shouldCompact(h, { maxTokens: 100, threshold: 0.75, reserve: 100 }), true);
    assert.strictEqual(shouldCompact(h, { maxTokens: 100000 }), false);
  });

  // ---------------------------------------------------------------- edit_file
  console.log('SEARCH/REPLACE 编辑');
  test('精确唯一匹配', () => {
    const r = applyEdits('const a = 1;\nconst b = 2;\n', [
      { search: 'const a = 1;', replace: 'const a = 3;' },
    ]);
    assert.strictEqual(r.ok, true);
    assert.ok(r.content.includes('const a = 3;'));
    assert.strictEqual(r.details.applied[0].strategy, 'exact');
  });
  test('多处匹配报错并给出行号', () => {
    const r = applyEdits('foo\nfoo\n', [{ search: 'foo', replace: 'bar' }]);
    assert.strictEqual(r.ok, false);
    assert.ok(r.details.hits.includes(1));
    assert.ok(r.details.hits.includes(2));
  });
  test('未找到时给出近似提示', () => {
    const r = applyEdits('const answer = 42;\n', [
      { search: 'const answear = 42;', replace: 'x' },
    ]);
    assert.strictEqual(r.ok, false);
    assert.ok(r.details.hint.includes('第 1 行'));
  });
  test('忽略行尾空白的宽松匹配', () => {
    const r = applyEdits('const a = 1;   \n', [{ search: 'const a = 1;\n', replace: 'x\n' }]);
    assert.strictEqual(r.ok, true);
  });
  test('宽松匹配不得破坏后续行或残留空白', () => {
    const src = 'const a = 1;   \nconst b = 2;\n';
    const r = applyEdits(src, [{ search: 'const a = 1;\n', replace: 'const a = 9;\n' }]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.content, 'const a = 9;\n\nconst b = 2;\n');
    assert.ok(r.content.includes('const b = 2;'), '后续行不能丢失');
    assert.ok(!r.content.includes('1;   '), '原有空白应被替换掉');
  });
  test('宽松匹配跨行不吞掉下一行', () => {
    const src = 'function f() {   \n  return 1;   \n}\n';
    const search = 'function f() {\n  return 1;\n';
    const r = applyEdits(src, [{ search, replace: 'function g() {\n  return 2;\n' }]);
    assert.strictEqual(r.ok, true);
    assert.ok(r.content.includes('}\n'), '结尾大括号必须保留');
  });
  test('多块编辑按序应用', () => {
    const r = applyEdits('a\nb\nc\n', [
      { search: 'a', replace: 'A' },
      { search: 'c', replace: 'C' },
    ]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.applied, 2);
    assert.ok(r.content.includes('A'));
    assert.ok(r.content.includes('C'));
  });
  test('CRLF 文件保持换行风格', () => {
    const src = 'line1\r\nline2\r\n';
    const r = applyEdits(src, [{ search: 'line1', replace: 'LINE1' }]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.content, 'LINE1\r\nline2\r\n');
  });
  test('diff 统计', () => {
    const d = summarizeDiff('a\nb\n', 'a\nc\n');
    assert.strictEqual(d.added, 1);
    assert.strictEqual(d.removed, 1);
  });
  test('registry 中 edit_file 可用且经过沙箱', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-edit-'));
    fs.writeFileSync(path.join(ws, 'a.js'), 'const x = 1;\n', 'utf-8');
    const policy = loadPolicy({ workspaceRoot: ws, allowOutsideWorkspace: false });
    const tools = new ToolRegistry(policy);
    const ok = await tools.execute('edit_file', {
      path: 'a.js', edits: [{ search: 'const x = 1;', replace: 'const x = 2;' }],
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(fs.readFileSync(path.join(ws, 'a.js'), 'utf-8'), 'const x = 2;\n');

    const bad = await tools.execute('edit_file', {
      path: '../outside.js', edits: [{ search: 'a', replace: 'b' }],
    });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.denied, true);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------- 提示词组合
  console.log('提示词组合');
  test('用户原始提示词文件未被改动', () => {
    assert.ok(SYSTEM_PROMPT.includes('TOOL: tool_name'));
    assert.ok(SYSTEM_PROMPT.includes('**Authorized Scope**'));
  });
  test('原生模式移除文本协议但保留人格段落', () => {
    const p = buildSystemPrompt({ nativeTools: true });
    assert.ok(!p.includes('output in this exact format'));
    assert.ok(p.includes("API's native function-calling interface"));
    assert.ok(p.includes('**Authorized Scope**'));
    assert.ok(p.includes('**Security Boundaries**'));
  });
  test('文本模式工具清单含 edit_file', () => {
    const p = buildSystemPrompt({ nativeTools: false });
    assert.ok(p.includes('edit_file'));
    assert.ok(p.includes('TOOL: tool_name'));
  });

  // ---------------------------------------------------------------- 原生工具调用
  console.log('原生 function calling');
  test('schema 覆盖所有内置工具', () => {
    const names = TOOL_SCHEMAS.map((s) => s.function.name);
    for (const n of ['read_file', 'edit_file', 'write_file', 'list_dir', 'exec_command', 'search_code']) {
      assert.ok(names.includes(n), `缺少 ${n}`);
    }
  });
  test('schema 结构合法', () => {
    for (const s of TOOL_SCHEMAS) {
      assert.strictEqual(s.type, 'function');
      assert.ok(s.function.name);
      assert.ok(s.function.description);
      assert.ok(s.function.parameters.properties);
      assert.ok(Array.isArray(s.function.parameters.required));
    }
  });
  test('registry.getToolSchemas 只返回已注册工具', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-schema-'));
    const tools = new ToolRegistry(loadPolicy({ workspaceRoot: ws }));
    tools.unregisterTool('write_file');
    const names = tools.getToolSchemas().map((s) => s.function.name);
    assert.ok(!names.includes('write_file'));
    assert.ok(names.includes('edit_file'));
    fs.rmSync(ws, { recursive: true, force: true });
  });
  test('提示词工具描述从 schema 生成', () => {
    const text = describeToolsForPrompt();
    assert.ok(text.includes('edit_file'));
    assert.ok(text.includes('SEARCH/REPLACE') || text.includes('Replace exact snippets'));
  });

  // ---------------------------------------------------------------- 执行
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
