'use strict';

/**
 * 系统提示词组装。
 *
 * 设计原则：src/core/system-prompt.js 是用户自己的文件，一个字都不改。
 * 这里只在运行时按模式做字符串替换：
 *   - 原生 function calling：把 TOOL:/PARAMS: 文本协议段换成原生调用说明
 *   - 文本协议降级：保留原文，但把工具清单更新为当前已注册的工具（含 edit_file）
 *
 * 这样用户改自己的提示词不受影响，我们也不需要维护两份副本。
 */

const SYSTEM_PROMPT = require('../core/system-prompt');
const { describeToolsForPrompt } = require('../tools/schemas');

// v1.1 的文本协议段（从 "**Tool Use Protocol**" 到 "**Available Tools**" 之前）
const TEXT_PROTOCOL_RE = /\*\*Tool Use Protocol\*\*[\s\S]*?(?=\*\*Available Tools\*\*)/;
// 工具清单段
const AVAILABLE_TOOLS_RE = /\*\*Available Tools\*\*[\s\S]*?(?=\n---\n)/;

const NATIVE_TOOL_PROTOCOL = `**Tool Use Protocol**

Tools are provided through the API's native function-calling interface. Call them by emitting tool calls — do **not** write TOOL: or PARAMS: text in your message.

Rules:
- Use \`edit_file\` for changes to existing files, \`write_file\` only for brand-new files.
- After a tool call returns, treat the result as ground truth and decide the next step.
- When the task is complete, reply in plain text with no tool calls.

---

`;

/**
 * @param {object} opts
 * @param {boolean} opts.nativeTools
 * @returns {string}
 */
function buildSystemPrompt(opts = {}) {
  const { nativeTools = true, schemas } = opts;
  let prompt = String(SYSTEM_PROMPT);

  if (nativeTools) {
    prompt = prompt.replace(TEXT_PROTOCOL_RE, NATIVE_TOOL_PROTOCOL);
    // 原生模式下工具清单由 schema 提供，去掉硬编码列表避免冲突
    prompt = prompt.replace(AVAILABLE_TOOLS_RE, '**Available Tools**\n\nSee the tool definitions provided by the API.\n');
  } else {
    // 文本模式：工具清单换成 schema 生成的版本，保证包含 edit_file 和动态插件
    const described = describeToolsForPrompt(schemas);
    prompt = prompt.replace(AVAILABLE_TOOLS_RE, `**Available Tools**\n\n${described}\n`);
  }

  return prompt;
}

module.exports = { buildSystemPrompt, SYSTEM_PROMPT };
