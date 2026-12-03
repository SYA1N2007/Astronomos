'use strict';

/**
 * v1.2.5 测试：node test-v125.js
 * 覆盖：并行工具执行、步骤事件与分组、多会话隔离、并发任务、标签栏渲染。
 */

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { App } = require('./src/ui/app');
const { Session, createSession } = require('./src/core/session');
const { render } = require('./src/ui/layout');
const { resolveTheme } = require('./src/ui/theme');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-v125-${tag}-`));
}

function makeConfig(root) {
  return {
    llmUrl: 'http://127.0.0.1:1/v1/chat/completions',
    model: 'mock',
    maxContextTokens: 0,
    memoryDir: path.join(root, 'data'),
    enableNativeTools: false,
  };
}

function makeApp(root) {
  const cfg = makeConfig(root);
  const agent = new Agent({ config: cfg });
  const app = new App({ agent, theme: 'light', header: { model: 'mock' }, config: cfg });
  app._render = () => {};   // 测试里不碰 stdout
  return app;
}

// ---------------------------------------------------------------- 并行工具

test('一轮里的多个工具调用并行执行', async () => {
  const root = tmpdir('par');
  const a = new Agent({ config: makeConfig(root) });
  let n = 0;
  a._callLLM = async () => {
    n += 1;
    if (n === 1) {
      return {
        toolCalls: [
          { id: 't1', name: 'read_file', arguments: { path: 'a' } },
          { id: 't2', name: 'read_file', arguments: { path: 'b' } },
          { id: 't3', name: 'read_file', arguments: { path: 'c' } },
        ],
        content: '',
        usage: null,
      };
    }
    return { toolCalls: [], content: 'done', usage: null };
  };

  let running = 0;
  let peak = 0;
  a.tools.execute = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 100));
    running -= 1;
    return { ok: true, output: 'x' };
  };

  await a.run('并行测试');
  assert.strictEqual(peak, 3, `应有 3 个工具同时执行，实际峰值 ${peak}`);

  // history 里的 tool 结果必须按调用顺序，不能按完成顺序
  const tools = a.history.filter((m) => m.role === 'tool');
  assert.deepStrictEqual(tools.map((m) => m.toolCallId), ['t1', 't2', 't3']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('abort 会中断正在跑的子进程', async () => {
  const root = tmpdir('abortproc');
  const a = new Agent({ config: makeConfig(root) });
  const ctrl = new AbortController();
  const started = Date.now();
  const p = require('./src/tools/registry');
  const tools = new a.tools.constructor(a.tools.policy);

  // 用 node 睡 5 秒；abort 应该秒退
  setTimeout(() => ctrl.abort(), 80);
  const r = await tools.execute('exec_command', {
    command: 'node',
    args: ['-e', 'setTimeout(()=>{},5000)'],
  }, { signal: ctrl.signal });
  const elapsed = Date.now() - started;
  assert.strictEqual(r.ok, false);
  assert.ok(elapsed < 2500, `abort 后应快速返回，实际 ${elapsed}ms`);
  void p;
  fs.rmSync(root, { recursive: true, force: true });
});

test('一轮多工具时发出 thinking / tools:batch 事件', async () => {
  const root = tmpdir('events');
  const a = new Agent({ config: makeConfig(root) });
  let n = 0;
  a._callLLM = async () => {
    n += 1;
    return n === 1
      ? { toolCalls: [{ id: 'x1', name: 'read_file', arguments: { path: 'a' } }], content: '先想一下', usage: null }
      : { toolCalls: [], content: 'ok', usage: null };
  };
  a.tools.execute = async () => ({ ok: true, output: 'x' });

  const seen = [];
  a.on('thinking', (p) => seen.push(['thinking', p.text]));
  a.on('tools:batch', (p) => seen.push(['batch', p.count]));
  a.on('tool:start', (p) => seen.push(['start', p.name, p.index]));
  a.on('tool:end', (p) => seen.push(['end', p.name, p.index]));

  await a.run('测事件');
  assert.deepStrictEqual(seen[0], ['thinking', '先想一下']);
  assert.deepStrictEqual(seen[1], ['batch', 1]);
  assert.ok(seen.some((x) => x[0] === 'start'));
  assert.ok(seen.some((x) => x[0] === 'end'));
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 多会话

test('Session 之间 Agent 与历史完全独立', () => {
  const root = tmpdir('isolate');
  const cfg = makeConfig(root);
  const a1 = new Agent({ config: cfg });
  const s1 = new Session({ agent: a1, baseDir: cfg.memoryDir });
  const s2 = createSession(cfg);

  assert.notStrictEqual(s1.agent, s2.agent);
  assert.notStrictEqual(s1.agent.history, s2.agent.history);
  assert.notStrictEqual(s1.blocks, s2.blocks);
  assert.notStrictEqual(s1.agent.tools.policy, s2.agent.tools.policy);

  s1.agent.history.push({ role: 'user', content: '只在 1' });
  assert.strictEqual(s2.agent.history.length, 0);

  s1.agent.setShellMode(true);
  assert.strictEqual(s2.agent.getShellMode(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('新会话用独立 memoryDir，避免互写 conversation.json', () => {
  const root = tmpdir('memdir');
  const cfg = makeConfig(root);
  const s1 = createSession(cfg, { first: true });
  const s2 = createSession(cfg);
  assert.strictEqual(s1.agent.config.memoryDir, cfg.memoryDir);
  assert.notStrictEqual(s2.agent.config.memoryDir, cfg.memoryDir);
  assert.ok(String(s2.agent.config.memoryDir).includes('sessions'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('后台会话的事件不会写进当前会话的 blocks', () => {
  const root = tmpdir('leak');
  const app = makeApp(root);
  const s1 = app.active;
  const s2 = app._newSession();

  const before = s2.blocks.length;
  s1.agent.emit('info', { text: '后台消息' });

  assert.ok(s1.blocks.some((b) => b.text === '后台消息'));
  assert.strictEqual(s2.blocks.length, before, '当前会话不应被后台事件污染');
  fs.rmSync(root, { recursive: true, force: true });
});

test('Tab 切换会话，Ctrl+T 新建', () => {
  const root = tmpdir('keys');
  const app = makeApp(root);
  const first = app.active;

  app._onKey('', { name: 'tab', ctrl: false, shift: false });
  assert.strictEqual(app.active, first, '只有一个会话时绕回自己');

  app._onKey('', { name: 't', ctrl: true, shift: false });
  assert.strictEqual(app.sessions.length, 2);
  assert.notStrictEqual(app.active, first);

  app._onKey('', { name: 'tab', ctrl: false, shift: false });
  assert.strictEqual(app.active, first);

  app._onKey('', { name: 'tab', ctrl: false, shift: true });
  assert.notStrictEqual(app.active, first);
  fs.rmSync(root, { recursive: true, force: true });
});

test('/session 命令：列表、切换、新建、关闭', () => {
  const root = tmpdir('cmd');
  const app = makeApp(root);
  const s1 = app.active;

  app._runCommand('/session new');
  assert.strictEqual(app.sessions.length, 2);
  const s2 = app.active;

  app._runCommand(`/session ${s1.id}`);
  assert.strictEqual(app.active, s1);

  app._runCommand('/session rename 我的任务');
  assert.strictEqual(s1.title, '我的任务');

  app._runCommand(`/session close ${s2.id}`);
  assert.strictEqual(app.sessions.length, 1);
  assert.strictEqual(app.active, s1);

  // 最后一个会话不允许关闭
  app._runCommand('/session close');
  assert.strictEqual(app.sessions.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('两个会话可以同时运行任务', async () => {
  const root = tmpdir('concurrent');
  const app = makeApp(root);
  const s1 = app.active;
  const s2 = app._newSession();

  for (const s of [s1, s2]) {
    s.agent._callLLM = async () => {
      await new Promise((r) => setTimeout(r, 180));
      return { toolCalls: [], content: '完成', usage: null };
    };
  }

  app._activate(s1);
  const p1 = app._onSubmit('任务一');
  app._activate(s2);
  const p2 = app._onSubmit('任务二');

  // busy 由 assistant:start 事件置位，而 run() 里有 await，会晚一个微任务
  await new Promise((r) => setImmediate(r));

  assert.strictEqual(s1.busy, true);
  assert.strictEqual(s2.busy, true);

  await Promise.all([p1, p2]);

  assert.strictEqual(s1.busy, false);
  assert.strictEqual(s2.busy, false);
  assert.strictEqual(s1.agent.history[0].content, '任务一');
  assert.strictEqual(s2.agent.history[0].content, '任务二');
  assert.strictEqual(s1.title, '任务一');
  assert.strictEqual(s2.title, '任务二');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 渲染

test('标签栏显示所有会话与运行中标记', () => {
  const t = resolveTheme('light');
  const state = {
    theme: t,
    header: {
      title: 'astronomos',
      tabs: [
        { id: 1, title: '任务一', active: true, busy: true },
        { id: 2, title: '任务二', active: false, busy: false },
      ],
    },
    blocks: [],
    input: { value: '', cursor: 0 },
    status: { left: '', right: '' },
    scroll: 0,
    frame: 0,
  };
  const { lines } = render(state, 80, 20);
  const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(plain.includes('#1 任务一 ⟳'), '运行中的会话应有标记');
  assert.ok(plain.includes('#2 任务二'));
  assert.strictEqual(lines.length, 20);
});

test('折叠分组隐藏步骤', () => {
  const t = resolveTheme('light');
  const base = {
    theme: t,
    header: { title: 'astronomos' },
    input: { value: '', cursor: 0 },
    status: { left: '', right: '' },
    scroll: 0,
    frame: 0,
  };
  const blocks = [
    { type: 'toolgroup', id: 'g1', group: 'g1', count: 2, collapsed: false },
    { type: 'thinking', group: 'g1', text: 'SECRET_THOUGHT' },
    { type: 'shell', group: 'g1', status: 'ok', argsText: 'SECRET_COMMAND' },
  ];
  const open = render({ ...base, blocks }, 80, 20).lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(open.includes('SECRET_THOUGHT'));
  assert.ok(open.includes('SECRET_COMMAND'));

  const closed = render({
    ...base,
    blocks: blocks.map((b) => (b.type === 'toolgroup' ? { ...b, collapsed: true } : b)),
  }, 80, 20).lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(!closed.includes('SECRET_THOUGHT'), '折叠后不应显示思考');
  assert.ok(!closed.includes('SECRET_COMMAND'), '折叠后不应显示命令');
  assert.ok(closed.includes('执行工具 2 次'));
});

test('带标签栏与分组时整帧行数仍等于终端高度', () => {
  const t = resolveTheme('light');
  const state = {
    theme: t,
    header: { title: 'astronomos', model: 'm', tabs: [{ id: 1, title: 'x', active: true, busy: false }] },
    blocks: [
      { type: 'toolgroup', id: 'g', group: 'g', count: 1, collapsed: false },
      { type: 'thinking', group: 'g', text: 't' },
    ],
    input: { value: '/s', cursor: 2 },
    status: { left: '', right: '' },
    scroll: 0,
    frame: 0,
    attachments: [{ path: 'a', bytes: 1 }],
    palette: { entries: [], index: 0 },
  };
  for (const rows of [12, 16, 24, 40]) {
    const { lines, cursor } = render(state, 80, rows);
    assert.strictEqual(lines.length, rows, `rows=${rows}`);
    assert.ok(cursor.row >= 1 && cursor.row <= rows);
  }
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
