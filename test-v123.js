'use strict';

/**
 * v1.2.3 测试：node test-v123.js
 * 覆盖：权限模式切换、附件读取、斜杠面板（搜索/过滤/渲染）、技能安装与删除。
 */

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { loadPolicy } = require('./src/security/policy');
const { resolveSafePath } = require('./src/security/path');
const {
  buildEntries, paletteQuery, filterEntries, renderPalette,
} = require('./src/ui/palette');
const { render } = require('./src/ui/layout');
const { resolveTheme } = require('./src/ui/theme');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-${tag}-`));
}

function makeAgent(root, extra = {}) {
  return new Agent({
    config: {
      llmUrl: 'http://127.0.0.1:1/v1/chat/completions',
      model: 'mock',
      maxContextTokens: 0,
      memoryDir: path.join(root, '.mem'),
      workspaceRoot: root,
      enableNativeTools: false,
      ...extra,
    },
  });
}

// ---------------------------------------------------------------- 权限模式

test('默认权限是仅工作区', () => {
  const root = tmpdir('perm');
  const a = makeAgent(root);
  assert.strictEqual(a.getPermissionMode(), 'workspace');
  assert.strictEqual(a.tools.policy.allowOutsideWorkspace, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('切换到完全访问后 allowOutsideWorkspace 生效', () => {
  const root = tmpdir('perm2');
  const outside = tmpdir('outside');
  const a = makeAgent(root);

  // 工作区模式下越界被拒
  assert.throws(() => resolveSafePath(path.join(outside, 'x.txt'), a.tools.policy), /超出工作区/);

  a.setPermissionMode('full');
  assert.strictEqual(a.getPermissionMode(), 'full');
  assert.strictEqual(a.tools.policy.allowOutsideWorkspace, true);

  const abs = resolveSafePath(path.join(outside, 'x.txt'), a.tools.policy);
  assert.strictEqual(path.resolve(abs), path.resolve(path.join(outside, 'x.txt')));

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('togglePermissionMode 来回切换', () => {
  const root = tmpdir('perm3');
  const a = makeAgent(root);
  assert.strictEqual(a.togglePermissionMode(), 'full');
  assert.strictEqual(a.togglePermissionMode(), 'workspace');
  fs.rmSync(root, { recursive: true, force: true });
});

test('权限事件带 label', () => {
  const root = tmpdir('perm4');
  const a = makeAgent(root);
  let seen = null;
  a.on('permission', (p) => { seen = p; });
  a.setPermissionMode('full');
  assert.strictEqual(seen.mode, 'full');
  assert.strictEqual(seen.label, '完全访问');
  fs.rmSync(root, { recursive: true, force: true });
});

test('未知权限模式报错', () => {
  const root = tmpdir('perm5');
  const a = makeAgent(root);
  assert.throws(() => a.setPermissionMode('root'), /未知权限模式/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('loadPolicy 由 allowOutsideWorkspace 推导 permissionMode', () => {
  assert.strictEqual(loadPolicy({ allowOutsideWorkspace: true }).permissionMode, 'full');
  assert.strictEqual(loadPolicy({ allowOutsideWorkspace: false }).permissionMode, 'workspace');
});

// ---------------------------------------------------------------- 附件

test('attachFile 读取内容并给出相对路径', () => {
  const root = tmpdir('att');
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\nworld');
  const a = makeAgent(root);
  const f = a.attachFile('a.txt');
  assert.strictEqual(f.path, 'a.txt');
  assert.strictEqual(f.content, 'hello\nworld');
  assert.strictEqual(f.truncated, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('attachFile 对 .env 脱敏', () => {
  const root = tmpdir('att2');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\nPLAIN=ok');
  const a = makeAgent(root);
  const f = a.attachFile('.env');
  assert.strictEqual(f.redacted, true);
  assert.ok(f.content.includes('SECRET=***'), '值必须打码');
  assert.ok(!f.content.includes('SECRET=1'), '不能泄露原文');
  fs.rmSync(root, { recursive: true, force: true });
});

test('attachFile 拒绝凭据文件', () => {
  const root = tmpdir('att2s');
  fs.writeFileSync(path.join(root, 'credentials.json'), '{"token":"secret"}');
  const a = makeAgent(root);
  assert.throws(() => a.attachFile('credentials.json'), /受保护/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('attachFile 拒绝目录与不存在的文件', () => {
  const root = tmpdir('att3');
  fs.mkdirSync(path.join(root, 'sub'));
  const a = makeAgent(root);
  assert.throws(() => a.attachFile('sub'), /不是文件/);
  assert.throws(() => a.attachFile('nope.txt'), /文件不存在/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('附件进入 history，模型能看到内容', async () => {
  const root = tmpdir('att4');
  fs.writeFileSync(path.join(root, 'a.txt'), 'FILE_BODY_MARKER');
  const a = makeAgent(root);
  // 桩掉网络：只要不抛错、返回空工具调用即可
  a._callLLM = async () => ({ toolCalls: [], content: 'ok', usage: null });

  const f = a.attachFile('a.txt');
  await a.run('看看这个文件', { attachments: [f] });

  assert.strictEqual(a.history[0].role, 'user');
  assert.ok(a.history[0].content.includes('看看这个文件'), '保留用户原话');
  assert.ok(a.history[0].content.includes('FILE_BODY_MARKER'), '带上文件内容');
  assert.ok(a.history[0].content.includes('[Attached file: a.txt]'), '带来源标记');
  fs.rmSync(root, { recursive: true, force: true });
});

test('没有附件时 user 消息保持原样', async () => {
  const root = tmpdir('att5');
  const a = makeAgent(root);
  a._callLLM = async () => ({ toolCalls: [], content: 'ok', usage: null });
  await a.run('就一句话');
  assert.strictEqual(a.history[0].content, '就一句话');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 斜杠面板

test('paletteQuery 只在 / 开头且无空格时触发', () => {
  assert.strictEqual(paletteQuery('/'), '');
  assert.strictEqual(paletteQuery('/sk'), 'sk');
  assert.strictEqual(paletteQuery('/model '), null);
  assert.strictEqual(paletteQuery('/model qwen'), null);
  assert.strictEqual(paletteQuery('hello'), null);
  assert.strictEqual(paletteQuery(''), null);
});

test('buildEntries 含命令和技能', () => {
  const entries = buildEntries([{ name: 'review', description: '代码审查', active: true }]);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('access'));
  assert.ok(names.includes('add'));
  assert.ok(names.includes('review'));
  const sk = entries.find((e) => e.name === 'review');
  assert.strictEqual(sk.kind, 'skill');
  assert.strictEqual(sk.active, true);
});

test('filterEntries 前缀命中排在前面', () => {
  const entries = buildEntries([]);
  const res = filterEntries(entries, 're');
  assert.ok(res.length > 0);
  assert.strictEqual(res[0].name, 'reset', '前缀命中应排第一');
});

test('filterEntries 能按描述命中', () => {
  const entries = buildEntries([{ name: 'zzz', description: '代码审查专用', active: false }]);
  const res = filterEntries(entries, '审查');
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].name, 'zzz');
});

test('filterEntries 空查询返回全部', () => {
  const entries = buildEntries([]);
  assert.strictEqual(filterEntries(entries, '').length, entries.length);
});

test('renderPalette 行数受 maxRows 限制', () => {
  const entries = buildEntries([]);
  const t = resolveTheme('default');
  const lines = renderPalette(entries, 0, t, 80, 4);
  // 4 行可见 + 1 行「还有 N 项」
  assert.ok(lines.length <= 5, `实际 ${lines.length}`);
});

test('renderPalette 空列表返回空', () => {
  const t = resolveTheme('default');
  assert.deepStrictEqual(renderPalette([], 0, t, 80, 6), []);
});

test('带面板时整帧行数仍然等于终端高度', () => {
  const t = resolveTheme('default');
  const state = {
    theme: t,
    header: { title: 'astronomos', model: 'm', cwd: '/tmp' },
    blocks: [{ type: 'user', text: 'hi' }, { type: 'assistant', text: 'yo' }],
    input: { value: '/s', cursor: 2 },
    status: { left: '', right: '' },
    scroll: 0,
    frame: 0,
    attachments: [{ path: 'a.js', bytes: 10 }],
    palette: { entries: buildEntries([]), index: 0 },
  };
  for (const rows of [10, 16, 24, 40]) {
    const { lines, cursor } = render(state, 80, rows);
    assert.strictEqual(lines.length, rows, `rows=${rows} 时行数不对`);
    assert.ok(cursor.row >= 1 && cursor.row <= rows, `光标越界 row=${cursor.row}`);
  }
});

test('面板 + 附件行不会挤掉输入框', () => {
  const t = resolveTheme('default');
  const state = {
    theme: t,
    header: {},
    blocks: [],
    input: { value: '/', cursor: 1 },
    status: { left: '', right: '' },
    scroll: 0,
    frame: 0,
    attachments: [{ path: 'a.js', bytes: 10 }, { path: 'b.md', bytes: 20 }],
    palette: { entries: buildEntries([]), index: 0 },
  };
  const { lines } = render(state, 80, 24);
  const joined = lines.join('\n');
  assert.ok(joined.includes('[附件]'), '应显示附件行');
  assert.ok(joined.includes(' > '), '输入提示符仍在');
});

// ---------------------------------------------------------------- 技能安装

function writeSkill(dir, name, desc) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'skill.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\nBody for ${name}.\n`);
}

test('installSkill 复制目录并立即可用', () => {
  const root = tmpdir('inst');
  const src = tmpdir('src');
  writeSkill(src, 'audit', '安全检查');

  const a = makeAgent(root);
  const name = a.installSkill(src);
  assert.strictEqual(name, 'audit');
  assert.ok(a.listSkills().some((s) => s.name === 'audit'));
  assert.ok(fs.existsSync(path.join(root, '.astronomos', 'skills', 'audit', 'skill.md')));

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
});

test('installSkill 缺 skill.md 报错', () => {
  const root = tmpdir('inst2');
  const src = tmpdir('src2');
  const a = makeAgent(root);
  assert.throws(() => a.installSkill(src), /没有 skill\.md/);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
});

test('installSkill 重名拒绝覆盖', () => {
  const root = tmpdir('inst3');
  const src = tmpdir('src3');
  writeSkill(src, 'dup', 'd');
  const a = makeAgent(root);
  a.installSkill(src);
  assert.throws(() => a.installSkill(src), /技能已存在/);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
});

test('removeSkill 删除目录并清掉激活状态', () => {
  const root = tmpdir('rm');
  const src = tmpdir('src4');
  writeSkill(src, 'temp', 't');
  const a = makeAgent(root);
  a.installSkill(src);
  a.activateSkill('temp');
  assert.ok(a.listSkills().find((s) => s.name === 'temp').active);

  a.removeSkill('temp');
  assert.ok(!a.listSkills().some((s) => s.name === 'temp'));
  assert.ok(!fs.existsSync(path.join(root, '.astronomos', 'skills', 'temp')));

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
});

test('removeSkill 不存在的技能报错', () => {
  const root = tmpdir('rm2');
  const a = makeAgent(root);
  assert.throws(() => a.removeSkill('ghost'), /没有这个技能/);
  fs.rmSync(root, { recursive: true, force: true });
});

// ----------------------------------------------------------------

async function main() {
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
