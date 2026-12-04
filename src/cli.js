#!/usr/bin/env node
'use strict';

/**
 * Astronomos CLI 入口。
 *
 * 用法：
 *   npm start
 *   node src/cli.js --theme nord
 *   LLM_URL=... LLM_API_KEY=... npm start
 */

const path = require('path');
const os = require('os');
const config = require('./config/defaults');
const { Agent } = require('./core/agent');
const { App } = require('./ui/app');
const { PlainUI } = require('./ui/plain');
const { listThemes } = require('./ui/theme');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--plain') out.plain = true;
    else if (a === '--fresh') out.fresh = true;
    else if (a === '--no-color') out.noColor = true;
    else if (a === '--theme' || a === '-t') out.theme = argv[++i];
    else if (a === '--model' || a === '-m') out.model = argv[++i];
    else if (a === '--url') out.url = argv[++i];
    else if (a === '--key') out.key = argv[++i];
    else if (a === '--access') out.access = argv[++i];
    else if (a === '--full-access') out.access = 'full';
    else if (a === '--shell') out.shell = true;
    else if (a === '--no-shell') out.shell = false;
    else if (a === '--workspace' || a === '-C') out.workspace = argv[++i];
    else if (a.startsWith('--theme=')) out.theme = a.slice(8);
    else if (a.startsWith('--model=')) out.model = a.slice(8);
    else if (a.startsWith('--access=')) out.access = a.slice(9);
    else if (a.startsWith('--workspace=')) out.workspace = a.slice(12);
    else out._.push(a);
  }
  return out;
}

function printHelp() {
  process.stdout.write(`
astronomos — 终端 Agent

用法:
  astronomos [选项]

选项:
  -t, --theme <名称>    主题：${listThemes().join(' / ')}
  -m, --model <名称>    覆盖模型
      --url <地址>      OpenAI 兼容端点
      --key <密钥>      API Key（不建议，优先用环境变量）
  -C, --workspace <目录> 工作区根目录（默认当前目录）
      --access <模式>   权限：workspace（仅工作区）/ full（完全访问）
      --full-access     等价于 --access full
      --shell           开启 shell 模式（可用管道/重定向，风险高）
      --no-shell        关闭 shell 模式（默认）
      --plain           强制使用非交互模式
      --no-color        禁用颜色
  -h, --help            显示帮助

环境变量:
  LLM_URL, LLM_API_KEY, LLM_MODEL
  AGENT_THEME, AGENT_MAX_ITERATIONS, AGENT_DATA_DIR
  AGENT_WORKSPACE, AGENT_ALLOW_OUTSIDE

快捷键:
  Enter 发送        Ctrl+C 中断 / 退出
  ↑ ↓ 历史命令     PgUp/PgDn 翻对话
  Ctrl+A/E 行首行尾 Ctrl+U/K 删除到行首/行尾
  / 打开面板（搜命令与技能）   @路径 附带文件
  /help 查看命令
`);
}

function shortenCwd() {
  const cwd = process.cwd();
  const home = os.homedir();
  if (cwd.startsWith(home)) return '~' + cwd.slice(home.length).replace(/\\/g, '/');
  return cwd.replace(/\\/g, '/');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  const cfg = {
    ...config,
    ...(args.model ? { model: args.model } : {}),
    ...(args.url ? { llmUrl: args.url } : {}),
    ...(args.key ? { llmApiKey: args.key } : {}),
    ...(args.workspace ? { workspaceRoot: path.resolve(args.workspace) } : {}),
  };

  const theme = args.theme || cfg.ui.theme;
  const agent = new Agent({ config: cfg });

  // --access full 在启动时就切到完全访问；不带参数则保持仅工作区
  if (args.access) {
    const want = /^(full|all)$/i.test(args.access) ? 'full'
      : /^(workspace|ws)$/i.test(args.access) ? 'workspace'
        : null;
    if (!want) {
      process.stderr.write(`未知权限模式：${args.access}（可选 full / workspace）\n`);
      process.exit(2);
    }
    agent.setPermissionMode(want);
  }

  // --shell 显式开启 shell 模式；--no-shell 显式关闭。
  // 不传时沿用 AGENT_ALLOW_SHELL 的默认值（关闭）。
  if (args.shell !== undefined) agent.setShellMode(args.shell);

  // 显式 --url / --key 要真的生效，不能被用户级 provider 配置盖掉。
  // --model 写进会话状态而不是硬覆盖，用户随后 /model 切换才不会被它压住。
  if (args.url || args.key !== undefined) {
    agent.connectionOverride = { url: args.url, apiKey: args.key };
  }
  if (args.model) agent.modelName = args.model;

  // 恢复上次对话。--fresh 可跳过。
  if (!args.fresh) {
    const { restored, dropped } = agent.restoreSession();
    if (restored > 0) {
      process.stdout.write(
        `已恢复上次对话（${restored} 条消息` +
        (dropped ? `，丢弃 ${dropped} 条无效` : '') +
        '）。输入新指令继续，或 /reset 清空。\n'
      );
    }
  }

  const uiOptions = {
    agent,
    theme,
    config: cfg,
    model: cfg.model,
    header: {
      title: cfg.ui.title,
      model: cfg.model,
      cwd: shortenCwd(),
    },
  };

  const interactive = !args.plain && process.stdin.isTTY && process.stdout.isTTY;
  if (interactive) {
    new App(uiOptions).start();
  } else {
    new PlainUI(uiOptions).start();
  }
}

main();
