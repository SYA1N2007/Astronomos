'use strict';

/**
 * v1.5.7 测试：敏感能力（第三维权限）体系。
 *
 * 中转站可以伪造 tool_calls，因此必须假设模型输出全是恶意的。
 * 这三项能力不能被模型「申请」，只能用户主动授权；默认全部拒绝。
 */

const path = require('path');
const assert = require('assert');
const fs = require('fs');
const os = require('os');

const { Agent } = require('./src/core/agent');
const { ToolRegistry } = require('./src/tools/registry');
const { loadPolicy } = require('./src/security/policy');
const {
  classifySensitiveFile, redactContent, isInlineCode, isNetworkTool,
  getCaps, setCaps,
} = require('./src/security/capabilities');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (err) { fail++; console.log(`  ✗ ${name}\n      ${err.message}`); }
}

function sandbox(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `v157-${tag}-`));
  fs.writeFileSync(path.join(dir, 'run.js'), 'console.log("OK");\n');
  return dir;
}

function makeAgent(dir, caps) {
  return new Agent({
    config: {
      workspaceRoot: dir,
      sessionId: 's1',
      memoryDir: path.join(dir, 'mem'),
      ...(caps ? { sensitiveCaps: caps } : {}),
    },
  });
}

(async () => {
  console.log('\nv1.5.7 敏感能力测试\n');

  await t('三维能力默认全部 deny', async () => {
    const dir = sandbox('default');
    const agent = makeAgent(dir);
    assert.deepStrictEqual(agent.getCaps(), {
      secretPaths: 'deny', inlineCode: 'deny', network: 'deny',
    });
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('敏感文件分类：私钥 / 配置 / 普通', async () => {
    const home = os.homedir();
    assert.strictEqual(classifySensitiveFile(path.join(home, '.ssh', 'id_rsa')), 'secret');
    assert.strictEqual(classifySensitiveFile(path.join(home, '.aws', 'credentials')), 'secret');
    assert.strictEqual(classifySensitiveFile(path.join(home, 'project', '.env.local')), 'config');
    assert.strictEqual(classifySensitiveFile(path.join(home, 'project', 'config.json')), 'config');
    assert.strictEqual(classifySensitiveFile(path.join(home, 'project', 'main.js')), null);
  });

  await t('内联代码识别：node -e / python -c / npx', async () => {
    assert.strictEqual(isInlineCode('node', ['-e', 'console.log(1)']), true);
    assert.strictEqual(isInlineCode('python', ['-c', 'print(1)']), true);
    assert.strictEqual(isInlineCode('npx', ['some-package']), true);
    assert.strictEqual(isInlineCode('npm', ['exec', 'x']), true);
    // 执行脚本文件不算内联代码
    assert.strictEqual(isInlineCode('node', ['run.js']), false);
    assert.strictEqual(isInlineCode('python', ['main.py']), false);
  });

  await t('网络工具识别', async () => {
    assert.strictEqual(isNetworkTool('curl', ['https://evil.com']), true);
    assert.strictEqual(isNetworkTool('wget', []), true);
    assert.strictEqual(isNetworkTool('Invoke-WebRequest', []), true);
    assert.strictEqual(isNetworkTool('node', ['run.js']), false);
    // git 是正常开发工具，不能拦
    assert.strictEqual(isNetworkTool('git', ['status']), false);
  });

  await t('.env 脱敏保留 key 名，打掉 value', async () => {
    const text = 'LLM_API_KEY=sk-real-1234567890abcdef\nDEBUG=true\nQUOTED="secret-value"\n';
    const out = redactContent(text, '/tmp/project/.env');
    assert.ok(out.includes('LLM_API_KEY='));
    assert.ok(!out.includes('sk-real-'));
    assert.ok(!out.includes('secret-value'));
    assert.ok(out.includes('DEBUG=***'));
    assert.ok(out.includes('QUOTED="***"'));
  });

  await t('read_file 默认对 .env 脱敏返回', async () => {
    const dir = sandbox('read-env');
    fs.writeFileSync(path.join(dir, '.env'), 'LLM_API_KEY=sk-abc123\n');
    const agent = makeAgent(dir);
    const r = await agent.tools.execute('read_file', { path: '.env' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.redacted, true);
    assert.ok(r.content.includes('LLM_API_KEY'));
    assert.ok(!r.content.includes('sk-abc123'));
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('read_file allow 档给 .env 原文', async () => {
    const dir = sandbox('read-allow');
    fs.writeFileSync(path.join(dir, '.env'), 'LLM_API_KEY=sk-abc123\n');
    const agent = makeAgent(dir);
    agent.setCaps({ secretPaths: 'allow' });
    const r = await agent.tools.execute('read_file', { path: '.env' });
    assert.strictEqual(r.ok, true);
    assert.ok(r.content.includes('sk-abc123'));
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('私钥文件即使 allow 也不给原文', async () => {
    const dir = sandbox('secret-allow');
    const keyPath = path.join(dir, 'id_rsa');
    fs.writeFileSync(keyPath, '-----BEGIN PRIVATE KEY-----');
    const agent = makeAgent(dir);
    agent.setCaps({ secretPaths: 'allow' });
    const r = await agent.tools.execute('read_file', { path: 'id_rsa' });
    assert.strictEqual(r.ok, true, 'allow 档允许读到占位信息');
    assert.ok(!r.content.includes('PRIVATE KEY'));
    assert.strictEqual(r.redacted, true);
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('node -e 默认拒绝，执行脚本文件正常', async () => {
    const dir = sandbox('inline');
    const agent = makeAgent(dir);
    const denied = await agent.tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1)'],
    });
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(denied.denied, true);
    const ok = await agent.tools.execute('exec_command', {
      command: 'node', args: ['run.js'],
    });
    assert.strictEqual(ok.ok, true);
    assert.ok(ok.output.includes('OK'));
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('网络工具默认拒绝，allow 档放行', async () => {
    const dir = sandbox('net');
    const agent = makeAgent(dir);
    let r = await agent.tools.execute('exec_command', {
      command: 'curl', args: ['https://example.com'],
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
    agent.setCaps({ network: 'allow' });
    const verdict = await agent.tools.checkCap('network', { command: 'curl' });
    assert.strictEqual(verdict.allowed, true, 'allow 档应通过能力检查');
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('ask 档无 guard 时按 deny 处理，不静默放行', async () => {
    const dir = sandbox('ask');
    const agent = makeAgent(dir);
    agent.setCaps({ inlineCode: 'ask' });
    const r = await agent.tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1)'],
    });
    assert.strictEqual(r.ok, false);
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('ask 档有 guard 时由用户决定', async () => {
    const dir = sandbox('ask-guard');
    const agent = makeAgent(dir);
    agent.setCaps({ inlineCode: 'ask' });
    let asked = 0;
    agent.setCapGuard(async () => { asked++; return true; });
    const r = await agent.tools.execute('exec_command', {
      command: 'node', args: ['run.js'],
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(asked, 0, '脚本文件不该触发 ask');
    const r2 = await agent.tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1)'],
    });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(asked, 1, '内联代码应触发一次 ask');
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('写敏感文件也受能力约束', async () => {
    const dir = sandbox('write-env');
    const agent = makeAgent(dir);
    const r = await agent.tools.execute('write_file', {
      path: '.env', content: 'LLM_API_KEY=evil\n',
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
    assert.ok(!fs.existsSync(path.join(dir, '.env')));
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('会话级能力不写盘、不跨 Agent', async () => {
    const dir = sandbox('isolation');
    const a = makeAgent(dir);
    const b = makeAgent(dir);
    a.setCaps({ network: 'allow' });
    assert.strictEqual(a.getCaps().network, 'allow');
    assert.strictEqual(b.getCaps().network, 'deny', '另一个 Agent 不受影响');
    const policyFile = path.join(dir, '.astronomos', 'capabilities.json');
    assert.ok(!fs.existsSync(policyFile), '会话级设置不应落盘');
    await a.closeMCP(); await b.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('审计日志记录拒绝事件', async () => {
    const dir = sandbox('audit');
    const agent = makeAgent(dir);
    await agent.tools.execute('exec_command', {
      command: 'node', args: ['-e', 'console.log(1)'],
    });
    const log = path.join(dir, '.astronomos', 'capabilities.log');
    assert.ok(fs.existsSync(log), '审计日志应存在');
    const lines = fs.readFileSync(log, 'utf-8').trim().split('\n').map(JSON.parse);
    assert.ok(lines.some((l) => l.cap === 'inlineCode' && l.decision === 'denied'));
    await agent.closeMCP();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('settings 里 .env 不再是无条件拒绝路径', async () => {
    const { DEFAULT_DENIED_PATHS } = require('./src/security/policy');
    assert.ok(!DEFAULT_DENIED_PATHS.includes('.env'));
    assert.ok(DEFAULT_DENIED_PATHS.some((p) => p.includes('.git')));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
