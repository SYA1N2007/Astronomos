'use strict';

/**
 * v1.3.4 测试：MCP 连接池共享 + markdown 渲染。
 *
 * 这两块都是「看起来只是改个实现，其实很容易回归」的地方：
 *   - 池子数错引用就会漏进程，或者把别的会话还在用的连接关掉
 *   - markdown 渲染错一个转义就是 XSS
 */

const path = require('path');
const assert = require('assert');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail++;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

// ---------------------------------------------------------------- MCP 连接池

// 先把 MCPClient 换成假的，再加载池子——池子在加载时解构这个类
const mcpPath = path.join(__dirname, 'src', 'plugins', 'mcp.js');
const fake = {
  spawned: [],
  closed: [],
};
class FakeMCPClient {
  constructor(opts) {
    this.opts = opts;
    this.tools = [{ name: 'fake_tool', description: 'x' }];
    fake.spawned.push(opts);
  }
  async connect() {
    if (this.opts.command === 'boom') throw new Error('连不上');
    this.connected = true;
  }
  async callTool(name) { return { name, ok: true }; }
  async close() { fake.closed.push(this.opts.command); }
}
const mcpMod = require(mcpPath);
mcpMod.MCPClient = FakeMCPClient;

const pool = require(path.join(__dirname, 'src', 'plugins', 'mcp-pool.js'));

const SPEC = { command: 'npx', args: ['-y', 'server-a'] };

t('同一个 server 配置只 spawn 一次', async () => {
  fake.spawned.length = 0;
  const a = await pool.acquire(SPEC);
  const b = await pool.acquire({ ...SPEC });
  assert.strictEqual(fake.spawned.length, 1, `实际 spawn 了 ${fake.spawned.length} 次`);
  assert.strictEqual(a.client, b.client, '两个会话应该拿到同一个 client');
  assert.strictEqual(a.key, b.key);
  pool.release(a.key);
  pool.release(b.key);
});

t('不同配置各自独立', async () => {
  fake.spawned.length = 0;
  const a = await pool.acquire({ command: 'npx', args: ['server-x'] });
  const b = await pool.acquire({ command: 'npx', args: ['server-y'] });
  assert.strictEqual(fake.spawned.length, 2);
  assert.notStrictEqual(a.client, b.client);
  pool.release(a.key);
  pool.release(b.key);
});

t('env 键顺序不同仍视为同一个 server', async () => {
  fake.spawned.length = 0;
  const a = await pool.acquire({ command: 'node', args: ['s.js'], env: { A: '1', B: '2' } });
  const b = await pool.acquire({ command: 'node', args: ['s.js'], env: { B: '2', A: '1' } });
  assert.strictEqual(fake.spawned.length, 1, 'env 键顺序不该导致重复 spawn');
  assert.strictEqual(a.key, b.key);
  pool.release(a.key);
  pool.release(b.key);
});

t('还有人引用时不关闭连接', async () => {
  fake.spawned.length = 0;
  fake.closed.length = 0;
  const a = await pool.acquire({ command: 'keepalive' });
  const b = await pool.acquire({ command: 'keepalive' });
  const closedFirst = pool.release(a.key);
  assert.strictEqual(closedFirst, false, '还有 1 个引用，不该关');
  assert.strictEqual(fake.closed.length, 0);
  const closedLast = pool.release(b.key);
  assert.strictEqual(closedLast, true, '最后一个引用释放时才关');
  assert.strictEqual(fake.closed.length, 1);
});

t('引用归零后同一个配置会重新连接', async () => {
  fake.spawned.length = 0;
  const a = await pool.acquire({ command: 'respawn' });
  pool.release(a.key);
  const b = await pool.acquire({ command: 'respawn' });
  assert.strictEqual(fake.spawned.length, 2, '池子空了之后再取应该重新 spawn');
  pool.release(b.key);
});

t('连接失败不会污染池子', async () => {
  fake.spawned.length = 0;
  await assert.rejects(() => pool.acquire({ command: 'boom' }));
  await assert.rejects(() => pool.acquire({ command: 'boom' }));
  assert.strictEqual(fake.spawned.length, 2, '失败后应允许重试，而不是复用坏连接');
});

t('stats 反映当前引用数', async () => {
  fake.spawned.length = 0;
  const a = await pool.acquire({ command: 'stat' });
  const b = await pool.acquire({ command: 'stat' });
  const s = pool.stats().find((x) => x.key === a.key);
  assert.strictEqual(s.refs, 2);
  pool.release(a.key);
  pool.release(b.key);
});

// ---------------------------------------------------------------- markdown

const MD = require(path.join(__dirname, 'src', 'gui', 'renderer', 'markdown.js'));

t('围栏代码块渲染成 code-block 并带语言标签', () => {
  const html = MD.render('```js\nconst a = 1;\n```');
  assert.ok(html.includes('class="code-block"'), '缺少代码块容器');
  assert.ok(html.includes('>js<'), '缺少语言标签');
  assert.ok(html.includes('data-copy'), '缺少复制按钮');
});

t('未闭合的围栏也能渲染（流式输出中途）', () => {
  const html = MD.render('```js\nconst a = 1;');
  assert.ok(html.includes('code-block'));
  assert.ok(html.includes('tok-kw'), '关键字应被着色');
});

t('关键字、字符串、数字、注释各自着色', () => {
  const html = MD.render('```js\n// 说明\nconst s = "hi";\nlet n = 42;\n```');
  assert.ok(html.includes('tok-com'));
  assert.ok(html.includes('tok-str'));
  assert.ok(html.includes('tok-num'));
});

t('字符串里的关键字不会被当成关键字', () => {
  const html = MD.render('```js\nconst s = "return const function";\n```');
  const strPart = html.split('tok-str')[1] || '';
  assert.ok(!strPart.slice(0, 200).includes('tok-kw'), '字符串内部不该出现关键字着色');
});

t('未知语言退化为纯文本但依然转义', () => {
  const html = MD.render('```wat\n<script>alert(1)</script>\n```');
  assert.ok(!html.includes('<script>'), '必须转义');
  assert.ok(html.includes('&lt;script&gt;'));
});

t('行内代码、粗体、删除线', () => {
  const html = MD.render('这是 `code` 和 **粗** 和 ~~删~~');
  assert.ok(html.includes('inline-code'));
  assert.ok(html.includes('<strong>粗</strong>'));
  assert.ok(html.includes('<del>删</del>'));
});

t('行内代码里的星号不被当成强调', () => {
  const html = MD.render('用 `a * b * c` 做乘法');
  assert.ok(html.includes('<code class="inline-code">a * b * c</code>'), '星号应原样保留');
  assert.ok(!html.includes('<em>'));
});

t('有序列表与无序列表', () => {
  const ul = MD.render('- 甲\n- 乙');
  assert.ok(ul.includes('<ul class="md-list">') && ul.includes('<li>甲</li>'));
  const ol = MD.render('1. 一\n2. 二');
  assert.ok(ol.includes('<ol class="md-list">') && ol.includes('<li>二</li>'));
});

t('表格渲染出 thead/tbody', () => {
  const html = MD.render('| a | b |\n|---|---|\n| 1 | 2 |');
  assert.ok(html.includes('<thead>'));
  assert.ok(html.includes('<th>a</th>'));
  assert.ok(html.includes('<td>2</td>'));
});

t('引用块与分隔线', () => {
  assert.ok(MD.render('> 引用').includes('<blockquote>'));
  assert.ok(MD.render('---').includes('<hr>'));
});

t('标题从 h3 起，不会出现巨型 h1', () => {
  const html = MD.render('# 一级\n## 二级');
  assert.ok(!html.includes('<h1'), '消息区不该出现 h1');
  assert.ok(html.includes('<h3 class="md-h">一级</h3>'));
  assert.ok(html.includes('<h4 class="md-h">二级</h4>'));
});

t('javascript: 链接不会被放行', () => {
  const html = MD.render('[点我](javascript:alert(1))');
  assert.ok(!html.includes('href="javascript'), '危险协议必须拦掉');
});

t('http 链接带 noopener', () => {
  const html = MD.render('[站](https://example.com)');
  assert.ok(html.includes('rel="noreferrer noopener"'));
  assert.ok(html.includes('target="_blank"'));
});

t('正文里的 HTML 标签被转义', () => {
  const html = MD.render('<img src=x onerror=alert(1)>');
  assert.ok(!html.includes('<img'), '标签必须转义');
  assert.ok(html.includes('&lt;img'));
});

t('空输入不炸', () => {
  assert.strictEqual(MD.render(''), '');
  assert.strictEqual(MD.render(null), '');
  assert.strictEqual(MD.render(undefined), '');
});

t('长文本渲染耗时可接受（20KB）', () => {
  const big = ('这是一段普通文字，包含 `code` 和 **粗体**。\n\n').repeat(400);
  const start = Date.now();
  MD.render(big);
  const ms = Date.now() - start;
  assert.ok(ms < 800, `20KB 渲染用了 ${ms}ms，太慢`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
