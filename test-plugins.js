'use strict';

/**
 * 插件系统测试：node test-plugins.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadAll, loadToolPlugins, loadSkills, parseFrontmatter } = require('./src/plugins/loader');
const { Agent } = require('./src/core/agent');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

async function main() {
  console.log('插件加载器');

  test('无插件目录时静默返回空', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-no-plug-'));
    const r = loadAll(dir);
    assert.strictEqual(r.counts.tools, 0);
    assert.strictEqual(r.counts.skills, 0);
    assert.strictEqual(r.errors.length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('加载工具插件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-plug-'));
    const toolsDir = path.join(dir, '.astronomos', 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(path.join(toolsDir, 'echo.js'), `
module.exports = {
  name: 'echo',
  description: 'Echo text back',
  schema: { type: 'function', function: { name: 'echo', description: 'Echo', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } },
  execute: async (p) => ({ ok: true, echo: p.text }),
};
`, 'utf-8');

    const r = loadAll(dir);
    assert.strictEqual(r.counts.tools, 1);
    assert.strictEqual(r.tools[0].name, 'echo');
    assert.strictEqual(typeof r.tools[0].execute, 'function');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('加载技能', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-skill-'));
    const skillDir = path.join(dir, '.astronomos', 'skills', 'my-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'skill.md'), `---
name: my-skill
description: Test skill
tools: read_file, search_code
---

You are now in test mode.`, 'utf-8');

    const r = loadAll(dir);
    assert.strictEqual(r.counts.skills, 1);
    assert.strictEqual(r.skills[0].name, 'my-skill');
    assert.strictEqual(r.skills[0].description, 'Test skill');
    assert.deepStrictEqual(r.skills[0].tools, ['read_file', 'search_code']);
    assert.ok(r.skills[0].prompt.includes('test mode'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('技能无 frontmatter 时正文为 prompt', () => {
    const { fm, body } = parseFrontmatter('Just plain text\nwith no header');
    assert.strictEqual(fm.name, undefined);
    assert.strictEqual(body, 'Just plain text\nwith no header');
  });

  test('坏插件文件不崩溃其他插件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-bad-plug-'));
    const toolsDir = path.join(dir, '.astronomos', 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    // 坏文件
    fs.writeFileSync(path.join(toolsDir, 'bad.js'), 'throw new Error("boom")', 'utf-8');
    // 好文件
    fs.writeFileSync(path.join(toolsDir, 'good.js'), `
module.exports = { name: 'good', description: 'ok', execute: async () => ({ ok: true }) };
`, 'utf-8');

    const r = loadAll(dir);
    assert.strictEqual(r.counts.tools, 1, '好插件应加载');
    assert.strictEqual(r.tools[0].name, 'good');
    assert.ok(r.errors.length >= 1, '坏插件应报错');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log('Agent 集成');

  test('Agent 启动时加载插件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-agent-plug-'));
    const toolsDir = path.join(dir, '.astronomos', 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(path.join(toolsDir, 'test-tool.js'), `
module.exports = { name: 'test_tool', description: 'test', execute: async () => ({ ok: true }) };
`, 'utf-8');

    const agent = new Agent({
      config: { llmUrl: 'http://127.0.0.1:1/v1', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: false, workspaceRoot: dir },
    });
    assert.ok(agent.tools.listTools().includes('test_tool'), '插件工具应注册到 registry');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('技能激活后进入 buildMessages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-skill-msg-'));
    const skillDir = path.join(dir, '.astronomos', 'skills', 'review');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'skill.md'), `---
name: review
description: Code review
---

You are in code review mode.`, 'utf-8');

    const agent = new Agent({
      config: { llmUrl: 'http://127.0.0.1:1/v1', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: false, workspaceRoot: dir },
    });
    assert.strictEqual(agent.skills.length, 1);

    const activated = agent.activateSkill('review');
    assert.strictEqual(activated, true);

    const msgs = agent.buildMessages('test');
    assert.ok(msgs[0].content.includes('code review mode'), '系统提示词应包含技能内容');
    assert.ok(msgs[0].content.includes('Active Skill: review'));

    agent.deactivateSkill('review');
    const msgs2 = agent.buildMessages('test');
    assert.ok(!msgs2[0].content.includes('code review mode'), '停用后不应包含技能内容');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('加载 examples.md 并注入 prompt', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-ex-'));
    const skillDir = path.join(dir, '.astronomos', 'skills', 'demo');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'skill.md'), '---\nname: demo\ndescription: Test\n---\n\nMain prompt.', 'utf-8');
    fs.writeFileSync(path.join(skillDir, 'examples.md'), 'Example 1\nExample 2', 'utf-8');

    const r = loadAll(dir);
    assert.strictEqual(r.counts.skills, 1);
    assert.ok(r.skills[0].prompt.includes('Main prompt.'));
    assert.ok(r.skills[0].prompt.includes('## Examples'));
    assert.ok(r.skills[0].prompt.includes('Example 1'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('无 examples.md 时 prompt 不含 Examples', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-noex-'));
    const skillDir = path.join(dir, '.astronomos', 'skills', 'demo');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'skill.md'), '---\nname: demo\ndescription: Test\n---\n\nMain prompt.', 'utf-8');

    const r = loadAll(dir);
    assert.ok(!r.skills[0].prompt.includes('## Examples'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('工具白名单：激活技能后只返回白名单内的工具', () => {
    const agent = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: true, workspaceRoot: os.tmpdir() },
    });
    agent.skills = [
      { name: 'review', description: 'review', prompt: 'review mode', tools: ['read_file', 'search_code'] },
    ];
    agent.activeSkills.add('review');

    const schemas = agent._getFilteredToolSchemas();
    const names = schemas.map((s) => s.function.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('search_code'));
    assert.ok(!names.includes('exec_command'), 'exec_command 不应在白名单内');
    assert.ok(!names.includes('write_file'), 'write_file 不应在白名单内');
  });

  test('无白名单的技能不限制工具', () => {
    const agent = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: true, workspaceRoot: os.tmpdir() },
    });
    agent.skills = [
      { name: 'review', description: 'review', prompt: 'review mode', tools: null },
    ];
    agent.activeSkills.add('review');

    const schemas = agent._getFilteredToolSchemas();
    const names = schemas.map((s) => s.function.name);
    assert.ok(names.includes('exec_command'), '无白名单时应包含所有工具');
  });

  test('自动触发：用户消息匹配 description 关键词', () => {
    const agent = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: false, workspaceRoot: os.tmpdir() },
    });
    agent.skills = [
      { name: 'review', description: 'Systematic code review', prompt: 'review mode' },
      { name: 'audit', description: 'Security audit and vulnerability scan', prompt: 'audit mode' },
    ];

    agent._autoTriggerSkills('please review this code');
    assert.ok(agent.activeSkills.has('review'), 'review 应被自动激活');
    assert.ok(!agent.activeSkills.has('audit'), 'audit 不应被激活');

    agent._autoTriggerSkills('run a security audit on this');
    assert.ok(agent.activeSkills.has('audit'), 'audit 应被自动激活');
  });

  test('已激活的技能不重复触发', () => {
    const agent = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: false, workspaceRoot: os.tmpdir() },
    });
    agent.skills = [{ name: 'review', description: 'Code review', prompt: 'review' }];
    agent.activeSkills.add('review');
    agent._autoTriggerSkills('review this code again');
    assert.strictEqual(agent.activeSkills.size, 1, '不应重复添加');
  });

  test('列出技能含激活状态', () => {
    const agent = new Agent({
      config: { llmUrl: 'x', model: 'x', memoryDir: os.tmpdir(), enableNativeTools: false, workspaceRoot: os.tmpdir() },
    });
    agent.skills = [{ name: 's1', description: 'test', prompt: 'x' }];
    const list = agent.listSkills();
    assert.strictEqual(list[0].active, false);
    agent.activateSkill('s1');
    assert.strictEqual(agent.listSkills()[0].active, true);
  });

  // ----------------------------------------------------------------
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
