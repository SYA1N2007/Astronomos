'use strict';

/**
 * 工具的 JSON Schema 定义。
 *
 * 原生 function calling 用这份 schema 约束模型输出；
 * 文本协议降级模式下，schema 里的 description 也会拼进系统提示词，
 * 让模型知道每个参数是什么类型、是否必填。
 *
 * 原则：描述要写"什么时候用"，不只是"是什么"。模型选错工具大多是因为
 * 描述里没说清适用场景。
 */

const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the workspace. Use this before editing a file. Returns the full content, or an error if the file is missing, too large, or outside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path relative to the workspace root. Forward or back slashes both work.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact snippets in an existing file. Prefer this over write_file for any change to an existing file: it only sends the changed region, so it is safer and cheaper. Each search string must match exactly one place in the file. Include enough surrounding context to make it unique. If the result has undoable:false, tell the user this edit cannot be undone and why (undoReason).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path of the file to edit, relative to the workspace root.',
          },
          edits: {
            type: 'array',
            description: 'One or more search/replace pairs, applied in order.',
            items: {
              type: 'object',
              properties: {
                search: {
                  type: 'string',
                  description: 'Exact text to find, including indentation and line breaks. Must be unique in the file.',
                },
                replace: {
                  type: 'string',
                  description: 'Text that replaces the matched region. Use an empty string to delete.',
                },
              },
              required: ['search', 'replace'],
              additionalProperties: false,
            },
          },
        },
        required: ['path', 'edits'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new file, or overwrite an existing one entirely. Only use this for brand-new files; for edits to existing files use edit_file instead. If the result has undoable:false, tell the user this write cannot be undone and why (undoReason).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the workspace root.' },
          content: { type: 'string', description: 'Full file content to write.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List entries in a directory. Use this to discover project structure before guessing file paths.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path relative to the workspace root. Defaults to the root.' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'exec_command',
      description: 'Run a command. Default mode uses an allowlist with no shell: pass a program name and args array (shell syntax is NOT supported). When the user has enabled shell mode, command may be a full shell string with pipes and redirects.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Program name only in default mode, e.g. "node", "git", "npm". In shell mode this may be a full command string such as "git status | head -20".' },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Arguments as separate array items, e.g. ["--version"] or ["test", "-v"].',
          },
          cwd: { type: 'string', description: 'Working directory relative to the workspace root. Defaults to the root.' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search file contents with a regular expression. Use this to find where a symbol is defined or used across the project.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Directory to search, relative to the workspace root.' },
          pattern: { type: 'string', description: 'JavaScript regular expression source, e.g. "function\\s+\\w+".' },
          include: { type: 'string', description: 'Glob to include, e.g. "*.js" or "**/*.ts". Defaults to all files.' },
          exclude: { type: 'string', description: 'Glob to exclude, e.g. "*.min.js".' },
        },
        required: ['dir', 'pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spawn_agent',
      description: 'Delegate an independent, well-scoped subtask to a child agent and wait for its result. Use it when a task can be parallelized or when a separate context helps: e.g. audit one module while you work on another, research a library, or verify a change. The child inherits your workspace, permissions, provider and model; it cannot spawn further agents. Give it a self-contained task with concrete goals and expected output — it does not see your conversation. Returns {ok, id, status, result, durationMs}.',
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'Full self-contained instructions for the child agent. Include what to inspect/change and what to report back.',
          },
          label: {
            type: 'string',
            description: 'Short label shown in the sub-agent panel, e.g. "审查鉴权模块". Defaults to a truncated task.',
          },
          seedFromParent: {
            type: 'boolean',
            description: 'Seed the child with a compact copy of this session\'s user/assistant history before running the task. Use when the task depends on prior conversation.',
          },
        },
        required: ['task'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_subagents',
      description: 'List sub-agents created in this session with their id, label, status and latest progress. Use before message/interrupt when you do not know the id.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'message_subagent',
      description: 'Send a follow-up message to an existing sub-agent. If it is still running the message is queued for its next turn; if it has finished the agent continues with a new turn. Returns {ok, id, status, queued}.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Sub-agent id from list_subagents.' },
          message: { type: 'string', description: 'Follow-up instruction for the child agent.' },
        },
        required: ['id', 'message'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'interrupt_subagent',
      description: 'Interrupt a running sub-agent. Cancellation is cooperative: queued follow-ups are not dropped.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Sub-agent id from list_subagents.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
];

/** 文本协议模式下，把 schema 渲染成提示词里的人类可读描述 */
function describeToolsForPrompt(schemas = TOOL_SCHEMAS) {
  return schemas.map((s) => {
    const fn = s.function;
    const props = fn.parameters?.properties || {};
    const required = new Set(fn.parameters?.required || []);
    const params = Object.entries(props).map(([key, def]) => {
      const mark = required.has(key) ? '' : '?';
      const type = def.type === 'array' ? 'array' : (def.type || 'any');
      return `  - ${key}${mark} (${type}): ${def.description || ''}`;
    }).join('\n');
    return `- \`${fn.name}\` — ${fn.description}\n${params}`;
  }).join('\n\n');
}

module.exports = { TOOL_SCHEMAS, describeToolsForPrompt };
