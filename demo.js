'use strict';

/**
 * 无终端快照：构造一段假对话，调用纯渲染函数，把 ANSI 去掉后打印。
 * 运行：node demo.js
 */

const A = require('./src/ui/ansi');
const { render } = require('./src/ui/layout');
const { resolveTheme, listThemes } = require('./src/ui/theme');

const name = process.argv[2] || 'dark';
const t = resolveTheme(name);
const cols = Number(process.argv[3]) || 100;
const rows = Number(process.argv[4]) || 32;

const state = {
  theme: t,
  frame: 3,
  header: {
    title: 'astronomos',
    model: 'qwen2.5:7b',
    cwd: '~/work/Astronomos',
    right: t.name,
  },
  status: { left: 'qwen2.5:7b · 8.4s · ~210 tok', right: 'Enter 发送 · /help' },
  input: { value: '帮我加一个流式输出测试', cursor: 11 },
  scroll: 0,
  blocks: [
    { type: 'info', text: '输入指令开始。Agent 会自己读文件、跑命令、验证结果。' },
    {
      type: 'user',
      text: '检查 src/core/agent.js 里的工具调用解析，顺手修一下多行 JSON 的问题',
    },
    {
      type: 'assistant',
      label: 'astronomos',
      streaming: false,
      text: [
        '我先看一下当前实现，然后针对 **PARAMS** 的多行情况加一个容错解析。',
        '',
        '核心改动：',
        '1. 提取第一个平衡的 `{...}`',
        '2. 兼容单引号写法',
        '',
        '```js',
        'const parsed = tryParseJson(jsonStr);',
        'if (!parsed) return { raw: jsonStr };',
        '```',
        '',
        '这样模型把 JSON 格式化成多行时也不会挂。',
      ].join('\n'),
    },
    {
      type: 'tool',
      name: 'read_file',
      argsText: 'src/core/agent.js',
      status: 'ok',
      duration: 12,
      preview: '7693 字符',
    },
    {
      type: 'tool',
      name: 'exec_command',
      argsText: 'npm test',
      status: 'ok',
      duration: 1240,
      preview: '5 passed, 0 failed',
    },
    {
      type: 'tool',
      name: 'write_file',
      argsText: 'src/core/agent.js',
      status: 'running',
      duration: null,
      preview: '',
    },
    {
      type: 'assistant',
      label: 'astronomos',
      streaming: true,
      text: '我已经改好了。正在跑最后一轮验证，确认流式输出和工具调用不会互相干扰……',
    },
  ],
};

const { lines, cursor } = render(state, cols, rows);

process.stdout.write(`主题=${t.name} 尺寸=${cols}x${rows} 行数=${lines.length} 光标=(${cursor.row},${cursor.col})\n`);
process.stdout.write('┌' + '─'.repeat(cols - 2) + '┐\n');
for (const line of lines) {
  process.stdout.write('│' + A.stripAnsi(line).slice(0, cols) + '│\n');
}
process.stdout.write('└' + '─'.repeat(cols - 2) + '┘\n');
process.stdout.write(`可用主题：${listThemes().join(', ')}\n`);
