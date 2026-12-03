'use strict';

/**
 * v1.2.4 测试：node test-v124.js
 * 覆盖：shell 模式开关、管道执行、阻止名单、注入构造、cwd 沙箱、输出截断、面板条目。
 */

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { Agent } = require('./src/core/agent');
const { setShellEnabled } = require('./src/security/policy');
const { buildEntries } = require('./src/ui/palette');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function makeAgent(root) {
  return new Agent({
    config: {
      llmUrl: 'http://127.0.0.1:1/v1/chat/completions',
      model: 'mock',
      maxContextTokens: 0,
      memoryDir: path.join(root, '.mem'),
      workspaceRoot: root,
      enableNativeTools: false,
    },
  });
}

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `astro-shell-${tag}-`));
}

// ---------------------------------------------------------------- 开关

test('shell 模式默认关闭', () => {
  const root = tmpdir('off');
  const a = makeAgent(root);
  assert.strictEqual(a.getShellMode(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('默认拒绝 shell 语法', async () => {
  const root = tmpdir('deny');
  const a = makeAgent(root);
  const r = await a.tools.execute('exec_command', {
    command: `node -e "console.log(1)" && echo pwned`,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('setShellMode / toggleShellMode 与事件', () => {
  const root = tmpdir('toggle');
  const a = makeAgent(root);
  const seen = [];
  a.on('shellmode', (p) => seen.push(p.enabled));

  assert.strictEqual(a.setShellMode(true), true);
  assert.strictEqual(a.getShellMode(), true);
  assert.strictEqual(a.toggleShellMode(), false);
  assert.strictEqual(a.toggleShellMode(), true);
  assert.deepStrictEqual(seen, [true, false, true]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('setShellEnabled 只改 allowShell，不动文件权限', () => {
  const root = tmpdir('policy');
  const a = makeAgent(root);
  const p = a.tools.policy;
  setShellEnabled(p, true);
  assert.strictEqual(p.allowShell, true);
  assert.strictEqual(p.allowOutsideWorkspace, false, '文件权限不应被顺带放开');
  assert.strictEqual(p.permissionMode, 'workspace');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 实际执行

test('shell 模式下管道与 && 可用', async () => {
  const root = tmpdir('pipe');
  const a = makeAgent(root);
  a.setShellMode(true);
  const r = await a.tools.execute('exec_command', {
    command: `node -e "console.log('SHELL_ONE')" && node -e "console.log('SHELL_TWO')"`,
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.output.includes('SHELL_ONE'), JSON.stringify(r));
  assert.ok(r.output.includes('SHELL_TWO'), JSON.stringify(r));
  fs.rmSync(root, { recursive: true, force: true });
});

test('shell 模式下 args 被正确加引号', async () => {
  const root = tmpdir('args');
  const a = makeAgent(root);
  a.setShellMode(true);
  const r = await a.tools.execute('exec_command', {
    command: 'node -e',
    args: ['console.log(process.argv[1])', 'a|b'],
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.output.includes('a|b'), JSON.stringify(r));
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 剩余防线

test('shell 模式仍拒绝阻止名单里的命令', async () => {
  const root = tmpdir('blocked');
  const a = makeAgent(root);
  a.setShellMode(true);
  for (const cmd of [
    'echo hi && rm -rf /tmp/x',
    'echo hi; del /Q x',
    'cmd /c echo hi',
    'powershell -Command echo hi',
  ]) {
    const r = await a.tools.execute('exec_command', { command: cmd });
    assert.strictEqual(r.ok, false, `${cmd} 应被拒绝：${JSON.stringify(r)}`);
    assert.strictEqual(r.denied, true, `${cmd} 应标记 denied`);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('shell 模式拒绝命令替换', async () => {
  const root = tmpdir('subst');
  const a = makeAgent(root);
  a.setShellMode(true);
  for (const cmd of [
    'echo $(whoami)',
    'echo `whoami`',
    'echo <(whoami)',
    'cat << EOF',
  ]) {
    const r = await a.tools.execute('exec_command', { command: cmd });
    assert.strictEqual(r.ok, false, `${cmd} 应被拒绝`);
    assert.strictEqual(r.denied, true);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('shell 模式下 cwd 沙箱仍然生效', async () => {
  const root = tmpdir('cwd');
  const a = makeAgent(root);
  a.setShellMode(true);
  const r = await a.tools.execute('exec_command', {
    command: 'pwd',
    cwd: '../',
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  assert.match(r.error, /超出工作区/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('shell 模式下工作区内的 cwd 可用', async () => {
  const root = tmpdir('cwd2');
  fs.mkdirSync(path.join(root, 'sub'));
  const a = makeAgent(root);
  a.setShellMode(true);
  const r = await a.tools.execute('exec_command', { command: 'pwd', cwd: 'sub' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.output.trim().replace(/\\/g, '/').endsWith('/sub'), JSON.stringify(r));
  fs.rmSync(root, { recursive: true, force: true });
});

test('shell 模式下输出上限仍生效', async () => {
  const root = tmpdir('limit');
  const a = makeAgent(root);
  a.setShellMode(true);
  a.tools.policy.maxOutputChars = 20;
  const r = await a.tools.execute('exec_command', {
    command: `node -e "console.log('x'.repeat(200))"`,
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.output.length, 20);
  assert.strictEqual(r.truncated, true);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- UI 元数据

test('面板包含 shell 命令', () => {
  const entries = buildEntries([]);
  const shell = entries.find((e) => e.name === 'shell');
  assert.ok(shell, '面板里应有 shell 命令');
  assert.strictEqual(shell.insert, '/shell');
  assert.match(shell.desc, /管道/);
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
