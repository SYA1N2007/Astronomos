'use strict';

// Local plugin loader.
// Scans two directories:
//   .astronomos/tools/*.js     -> tool plugins
//   .astronomos/skills/*/skill.md -> skill prompts
//
// Design principles:
//   - No network, pure local files
//   - One bad plugin does not crash the agent
//   - Tool plugins follow the same interface as built-in tools (name / schema / execute)
//   - Skills are "domain knowledge packs" -- a prompt + optional tool whitelist

const fs = require('fs');
const path = require('path');

const PLUGIN_DIR = '.astronomos';
const TOOLS_SUBDIR = 'tools';
const SKILLS_SUBDIR = 'skills';

// ---------------------------------------------------------------- 工具插件

/**
 * 加载单个工具插件文件。
 * @param {string} filePath
 * @returns {{name:string, schema:object, execute:Function}|null}
 */
function loadToolPlugin(filePath) {
  let mod;
  try {
    mod = require(filePath);
  } catch (err) {
    return { error: `加载失败：${err.message}`, file: filePath };
  }

  if (!mod || typeof mod !== 'object') {
    return { error: '导出必须是对象', file: filePath };
  }
  if (typeof mod.name !== 'string' || !mod.name) {
    return { error: '缺少 name 字段', file: filePath };
  }
  if (typeof mod.execute !== 'function') {
    return { error: '缺少 execute 函数', file: filePath };
  }
  if (!mod.schema && !mod.description) {
    return { error: '缺少 schema 或 description', file: filePath };
  }

  // 规范化 schema：兼容 { type, function } 和 { parameters } 两种格式
  const schema = mod.schema || {
    type: 'function',
    function: {
      name: mod.name,
      description: mod.description || '',
      parameters: mod.parameters || { type: 'object', properties: {}, additionalProperties: false },
    },
  };

  // 如果 schema 已是 { type, function } 格式，直接用
  // 否则包装成标准格式
  const normalizedSchema = schema.type === 'function' && schema.function
    ? schema
    : {
        type: 'function',
        function: {
          name: mod.name,
          description: mod.description || schema.description || '',
          parameters: schema.parameters || schema.function?.parameters || { type: 'object', properties: {}, additionalProperties: false },
        },
      };

  return {
    name: mod.name,
    schema: normalizedSchema,
    execute: mod.execute,
    description: mod.description || '',
  };
}

/**
 * 扫描 .astronomos/tools/ 目录，加载所有 .js 文件。
 * @param {string} workspaceRoot
 * @returns {{loaded: Array, errors: Array}}
 */
function loadToolPlugins(workspaceRoot) {
  const dir = path.join(workspaceRoot, PLUGIN_DIR, TOOLS_SUBDIR);
  const result = { loaded: [], errors: [] };

  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  } catch {
    return result; // 目录不存在，静默返回
  }

  for (const file of files) {
    const filePath = path.join(dir, file);
    const plugin = loadToolPlugin(filePath);
    if (plugin.error) {
      result.errors.push(plugin);
    } else {
      result.loaded.push(plugin);
    }
  }

  return result;
}

// ---------------------------------------------------------------- 技能

/**
 * 解析 skill.md 的 YAML frontmatter（简化版，不依赖 yaml 库）。
 * 格式：
 *   ---
 *   name: my-skill
 *   description: When to use
 *   tools: read_file, search_code
 *   ---
 *   [正文]
 */
function parseFrontmatter(content) {
  const fm = {};
  let body = content;

  const match = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/.exec(content);
  if (!match) {
    // 没有 frontmatter，整段是正文
    body = content.trim();
    return { fm, body };
  }

  const header = match[1];
  body = match[2].trim();

  for (const line of header.split('\n')) {
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    // 去引号
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fm[key] = value;
  }

  return { fm, body };
}

/**
 * 扫描 .astronomos/skills/ 目录。
 * @param {string} workspaceRoot
 * @returns {{loaded: Array, errors: Array}}
 */
function loadSkills(workspaceRoot) {
  const dir = path.join(workspaceRoot, PLUGIN_DIR, SKILLS_SUBDIR);
  const result = { loaded: [], errors: [] };
  const seen = new Map();   // name -> dir，重名会让 /skill <name> 变成随机命中

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const skillDir = path.join(dir, entry.name);
    const skillFile = path.join(skillDir, 'skill.md');

    let content;
    try {
      content = fs.readFileSync(skillFile, 'utf-8');
    } catch {
      result.errors.push({ error: '缺少 skill.md', dir: skillDir });
      continue;
    }

    const { fm, body } = parseFrontmatter(content);
    if (!body.trim()) {
      result.errors.push({ error: 'skill.md 正文为空', dir: skillDir });
      continue;
    }

    // Load examples.md if present
    let examples = '';
    const examplesFile = path.join(skillDir, 'examples.md');
    try {
      examples = fs.readFileSync(examplesFile, 'utf-8').trim();
    } catch { /* no examples file */ }

    // Append examples to prompt if present
    const fullPrompt = examples
      ? body.trim() + '\n\n## Examples\n' + examples
      : body.trim();

    const name = fm.name || entry.name;
    if (!name || !String(name).trim()) {
      result.errors.push({ error: '技能名为空', dir: skillDir });
      continue;
    }
    const key = String(name).toLowerCase();
    if (seen.has(key)) {
      result.errors.push({
        error: `技能重名：${name}（已跳过 ${skillDir}，与 ${seen.get(key)} 冲突）`,
        dir: skillDir,
      });
      continue;
    }
    seen.set(key, skillDir);

    result.loaded.push({
      name,
      description: fm.description || '',
      tools: fm.tools ? fm.tools.split(',').map((s) => s.trim()).filter(Boolean) : null,
      prompt: fullPrompt,
      dir: skillDir,
    });
  }

  return result;
}

// ---------------------------------------------------------------- 汇总

/**
 * 加载所有插件。
 * @param {string} workspaceRoot
 * @returns {{tools: Array, skills: Array, errors: Array, counts: {tools:number, skills:number}}}
 */
function loadAll(workspaceRoot) {
  const toolResult = loadToolPlugins(workspaceRoot);
  const skillResult = loadSkills(workspaceRoot);

  return {
    tools: toolResult.loaded,
    skills: skillResult.loaded,
    errors: [...toolResult.errors, ...skillResult.errors],
    counts: {
      tools: toolResult.loaded.length,
      skills: skillResult.loaded.length,
    },
  };
}

module.exports = { loadAll, loadToolPlugins, loadSkills, parseFrontmatter };
