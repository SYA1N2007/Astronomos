'use strict';

/**
 * 安全加固测试：node test-security.js
 * 全部在临时目录里进行，不碰真实项目文件。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ToolRegistry } = require('./src/tools/registry');
const { loadPolicy } = require('./src/security/policy');
const { resolveSafePath, SecurityError } = require('./src/security/path');

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'astronomos-sec-ws-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'astronomos-sec-out-'));

fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'a.js'), 'const secret = 42;\nconst other = 1;\n');
fs.writeFileSync(path.join(workspace, 'run.js'), 'console.log(1 + 1);\n');
fs.writeFileSync(path.join(workspace, 'big.js'), 'console.log("x".repeat(500));\n');
fs.writeFileSync(path.join(workspace, '.env'), 'LLM_API_KEY=sk-real-1234567890abcdef');
fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE DATA');

const policy = loadPolicy({
  workspaceRoot: workspace,
  allowOutsideWorkspace: false,
  allowShell: false,
});
const tools = new ToolRegistry(policy);

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

async function main() {
  console.log('路径沙箱');
  test('工作区内相对路径可解析', () => {
    assert.strictEqual(resolveSafePath('src/a.js', policy), path.join(workspace, 'src', 'a.js'));
  });
  test('工作区内绝对路径允许', () => {
    assert.strictEqual(
      resolveSafePath(path.join(workspace, 'src', 'a.js'), policy),
      path.join(workspace, 'src', 'a.js')
    );
  });
  test('.. 穿越被拒绝', () => {
    const rel = path.relative(workspace, path.join(outside, 'secret.txt'));
    assert.throws(() => resolveSafePath(rel, policy), SecurityError);
  });
  test('工作区外绝对路径被拒绝', () => {
    assert.throws(() => resolveSafePath(path.join(outside, 'secret.txt'), policy), SecurityError);
  });
  test('.env 路径可解析（内容由敏感能力层脱敏）', () => {
    assert.strictEqual(resolveSafePath('.env', policy), path.join(workspace, '.env'));
  });
  test('.git/config 被拒绝', () => assert.throws(() => resolveSafePath('.git/config', policy), SecurityError));

  console.log('文件工具');
  test('read_file 正常读取', async () => {
    const r = await tools.execute('read_file', { path: 'src/a.js' });
    assert.strictEqual(r.ok, true);
    assert.ok(r.content.includes('secret = 42'));
    assert.strictEqual(r.path, 'src/a.js');
  });
  test('read_file 拒绝越界', async () => {
    const r = await tools.execute('read_file', { path: path.join(outside, 'secret.txt') });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('read_file 对 .env 脱敏，不泄露 value', async () => {
    const r = await tools.execute('read_file', { path: '.env' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.redacted, true);
    assert.ok(r.content.includes('LLM_API_KEY'));
    assert.ok(!r.content.includes('sk-real-1234567890abcdef'));
  });
  test('write_file 拒绝越界', async () => {
    const r = await tools.execute('write_file', { path: path.join(outside, 'pwned.txt'), content: 'x' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
    assert.ok(!fs.existsSync(path.join(outside, 'pwned.txt')));
  });
  test('write_file 拒绝 .env', async () => {
    const r = await tools.execute('write_file', { path: '.env', content: 'x' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('write_file Windows 反斜杠路径可用', async () => {
    const r = await tools.execute('write_file', { path: 'src\\sub\\b.js', content: 'ok' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(fs.readFileSync(path.join(workspace, 'src', 'sub', 'b.js'), 'utf-8'), 'ok');
  });
  test('list_dir 拒绝越界', async () => {
    const r = await tools.execute('list_dir', { path: outside });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });

  console.log('符号链接');
  const linkPath = path.join(workspace, 'escape-link');
  let symlinkSupported = true;
  try { fs.symlinkSync(outside, linkPath, 'dir'); } catch { symlinkSupported = false; }

  if (symlinkSupported) {
    test('符号链接逃逸被拒绝', async () => {
      const r = await tools.execute('read_file', { path: path.join('escape-link', 'secret.txt') });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.denied, true);
    });
    test('search_code 不跟随符号链接', async () => {
      const r = await tools.execute('search_code', { dir: '.', pattern: 'OUTSIDE DATA', include: '*.txt' });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.matches.length, 0);
    });
  } else {
    console.log('  - 符号链接逃逸被拒绝 (跳过：当前用户无建链接权限)');
    console.log('  - search_code 不跟随符号链接 (跳过)');
  }

  console.log('命令执行');
  test('shell 注入字符串被拒绝', async () => {
    const r = await tools.execute('exec_command', { command: 'node --version; echo pwned' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('cmd / powershell / rm 被拒绝', async () => {
    for (const cmd of ['cmd', 'powershell', 'bash', 'rm', 'del']) {
      const r = await tools.execute('exec_command', { command: cmd });
      assert.strictEqual(r.ok, false, `${cmd} 应该被拒绝`);
      assert.strictEqual(r.denied, true);
    }
  });
  test('白名单外命令被拒绝', async () => {
    const r = await tools.execute('exec_command', { command: 'curl' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('args 必须是数组', async () => {
    const r = await tools.execute('exec_command', { command: 'node', args: '--version' });
    assert.strictEqual(r.ok, false);
  });
  test('执行脚本文件正常（内联代码默认拒绝）', async () => {
    const r = await tools.execute('exec_command', {
      command: 'node', args: ['run.js'], cwd: '.',
    });
    assert.strictEqual(r.ok, true);
    assert.ok(r.output.includes('2'));
  });

  test('node -e 内联代码默认拒绝', async () => {
    const r = await tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1+1)'], cwd: '.',
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('命令 cwd 不能越界', async () => {
    const r = await tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1)'], cwd: outside,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });

  console.log('代码搜索');
  test('search_code 找到结果', async () => {
    const r = await tools.execute('search_code', { dir: 'src', pattern: 'secret', include: '*.js' });
    assert.strictEqual(r.ok, true);
    assert.ok(r.matches.some((m) => m.includes('a.js:1')));
  });
  test('search_code 拒绝超长 pattern', async () => {
    const r = await tools.execute('search_code', { dir: 'src', pattern: 'a'.repeat(300) });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('search_code 拒绝无效正则', async () => {
    const r = await tools.execute('search_code', { dir: 'src', pattern: '[' });
    assert.strictEqual(r.ok, false);
  });
  test('search_code 拒绝越界目录', async () => {
    const r = await tools.execute('search_code', { dir: outside, pattern: 'x' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
  });
  test('search_code 搜 .env 时只给字段名，不泄露 value', async () => {
    const r = await tools.execute('search_code', { dir: '.', pattern: 'LLM_API_KEY', include: '*' });
    assert.strictEqual(r.ok, true);
    assert.ok(r.matches.length > 0, '应能搜到配置项存在');
    const hit = r.matches.find((m) => m.includes('.env'));
    assert.ok(hit, '应包含 .env 的匹配');
    assert.ok(!hit.includes('sk-real-'), '不能泄露密钥值');
  });

  console.log('资源上限');
  test('输出超长被截断', async () => {
    const smallPolicy = loadPolicy({ workspaceRoot: workspace, maxOutputChars: 20 });
    const t = new ToolRegistry(smallPolicy);
    const r = await t.execute('exec_command', {
      command: 'node', args: ['big.js'],
    });
    assert.strictEqual(r.ok, true);
    assert.ok(r.output.length <= 20);
    assert.strictEqual(r.truncated, true);
  });

  console.log('发布配置');
  test('.gitignore 忽略本地凭据与数据库', () => {
    const gi = fs.readFileSync(path.join(__dirname, '.gitignore'), 'utf8');
    for (const rule of ['.astronomos/mcp.json', '.astronomos/credentials.json', '**/.env',
      '**/.env.*', '*.db', '*.sqlite', '*.pem']) {
      assert.ok(gi.includes(rule), `缺少忽略规则：${rule}`);
    }
  });
  test('打包白名单排除敏感文件', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    const files = pkg.build.files;
    for (const rule of ['!**/.env', '!**/.env.*', '!**/data/**', '!**/*.db',
      '!**/credentials*', '!**/*.pem', '!**/*.key']) {
      assert.ok(files.includes(rule), `缺少打包排除规则：${rule}`);
    }
    assert.ok(files.some((f) => f.startsWith('src/') && !f.startsWith('!')), '源码仍需在白名单里');
  });

  // ---- 顺序执行，保证输出可读 ----
  let pass = 0;
  let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
  }

  try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* ignore */ }

  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main();
