# PersonalAgent

An open-source, autonomous, uncensored AI coding agent — a personal version of tools like Qoder or Codex.

## What It Does

You type an instruction. The agent:

1. Reads the relevant files
2. Plans the steps
3. Calls tools (read, write, search, execute)
4. Verifies the result
5. Reports what it did

It's a CLI agent — no web UI, no server. Just type and it works.

## Features

- **Autonomous** — plans, executes, and verifies without asking permission at each step
- **No content filters** — uncensored system prompt, not a model modification
- **Tool use** — read/write files, execute commands, search codebase
- **Persistent memory** — conversation history saved between sessions
- **Self-hosted** — your data stays on your machine
- **OpenAI-compatible** — works with any LLM provider

## Quick Start

### Prerequisites

- Node.js 20+
- Any OpenAI-compatible LLM API

### Install & Run

```bash
npm install
npm start
```

Then type your instruction at the `>` prompt. The agent will read, modify, execute, and report.

### Other ways to launch

```bash
node src/cli.js                 # terminal TUI
npm link && astronomos          # global command (needs Node installed)
npm run build:exe               # build a standalone Windows CLI exe
npm run gui                     # desktop GUI (Electron)
npm run build:gui               # build Windows GUI installer (NSIS) + win-unpacked
```

### Desktop GUI

The GUI wraps the same Agent core in a clickable Electron window — no terminal needed.

```bash
npm install
npm run gui
```

- Left sidebar: new / switch / close sessions, each running independently, with a title filter (`Ctrl+K`)
- Message area: markdown with syntax-highlighted code blocks (copy button per block), plus a collapsible `深度思考` block when the provider returns a reasoning trace, and step groups (`执行工具 N 次`, `模型说明`, `运行命令`, `编辑文件`)
- Streaming stays incremental — only the last message is repainted, and the view only auto-scrolls when you're already at the bottom. Scroll up and a `回到最新` button appears instead of yanking you down
- Composer: Enter to send, Shift+Enter for a newline, model picker at bottom right
- Top bar: one-click permission mode and shell mode toggles
- Settings: add / configure / switch providers from the built-in catalog or a custom URL
- Empty state offers three starter prompts that drop into the composer, editable before sending

Shortcuts: `Ctrl+N` new session · `Ctrl+K` search sessions · `Ctrl+,` settings · `Esc` close dialogs

### Sub-agents

The main agent can delegate independent subtasks with the `spawn_agent` tool. It inherits the parent session's workspace, permission mode, shell mode, provider and model, but gets its own history, memory directory and snapshot scope — so its writes are undoable separately and it cannot spawn further agents.

Pass `seedFromParent: true` to `spawn_agent` when the task depends on earlier conversation; the child gets a compact text-only copy of the last 40 user/assistant messages, not the raw tool log.

The parent agent also has `list_subagents`, `message_subagent` and `interrupt_subagent`. A follow-up message queues while the child is running and starts a fresh turn once it finishes; interrupting affects only the current turn.

Up to four sub-agents run concurrently per session; older completed ones are retired after 24. A child is cancelled automatically when its parent session is aborted or closed.

Click **子代理** in the top bar to open the panel. It lists the tasks, live status, tool steps, elapsed time and final result for the **current conversation only** — switching sessions switches the panel. Each sidebar session also carries a sub-agent count.

Sub-agents are grouped by the user message that spawned them, so several rounds of work in one conversation stay distinguishable. Each group header shows that message (truncated), the time, and a done/running/failed tally. Older records without turn information fall back to date-based grouping.

A child does not see the parent conversation, so give it a self-contained task:

```
把 src/security 下的鉴权逻辑审一遍，列出可能的绕过点，
每个都要有文件名和行号，不要改代码。
```

The app icon is pickable under Settings → 通用: **星轨** (default, three orbital ellipses with solid nodes), 星光, 浑仪, 星盘, 轨道. Switching updates the window and taskbar icon immediately. The icon baked into the `.exe` and the installer is chosen at build time:

```bash
npm run build:icon -- --variant=armillary   # regenerate build/icon.ico
npm run build:gui                            # then repackage
```

Adding a new icon means adding one entry to `src/gui/icon-variants.js` — the build script and the settings panel both read from that file.

Window size, position and maximized state are remembered across launches. MCP servers are connected once per configuration and shared by every session, so opening ten sessions doesn't spawn ten copies of each server.

`npm run build:gui` produces two artifacts in `dist/`, both from the same app bundle:

| Artifact | Size | Use it when |
|---|---|---|
| `Astronomos Setup <ver>.exe` | ~117 MB | You want a normal install — Start Menu and desktop shortcut, uninstaller registered |
| `win-unpacked/` | ~343 MB | You want it portable. The folder is self-contained: run `win-unpacked\Astronomos.exe` directly, no install, nothing written to the registry |

Neither is code-signed, so SmartScreen will warn on first run. Settings and session history live in `%APPDATA%\personal-agent` for both — deleting that folder resets the app.

The GUI ships with four themes (default deep-space gold, starlight blue, night, light), switchable under Settings → 通用. The choice is remembered per machine.

Permission mode and shell mode belong to **each session**, not to the app. Switching sessions in the sidebar switches the top-bar buttons with it.

### Undo and Write Approval

Every write is snapshotted before it lands, so a bad edit is recoverable without git.

- **CLI:** `/undo` reverts the last write, `/undo 3` reverts the last three
- **GUI:** the 撤销 button in the composer bar, with a remaining-steps counter

Snapshots live in `.astronomos/snapshots/<session>/` and are session-scoped: undoing in one task never touches another task's files. The directory is gitignored.

Undo is transactional. Before restoring anything it hashes each file and compares it with the content recorded after the write; if a file changed since then — you edited it by hand, or another tool touched it — the whole batch is cancelled and nothing is overwritten. If a restore fails halfway, the files already reverted are put back, so you never end up with a half-applied state. Files that cannot be snapshotted (over 2 MB, or binary) are written but report `undoable: false`, and the agent is told to say so.

In the GUI, editing an existing file shows a diff first and waits for approval. Creating a new file does not prompt — there is nothing to overwrite. `exec_command` also asks once with its arguments before running. Turn both prompts off in **Settings → 通用 → 写盘 / 命令执行前确认**; snapshots still happen, so undo keeps working.

### Sensitive Capabilities

Model output is untrusted: an API relay can forge tool calls to read secrets and send them out. Permissions are therefore three independent, orthogonal dimensions:

- **File scope** — workspace only / full access
- **Shell mode** — off / on
- **Sensitive capabilities** — secret paths / inline code / network, each `deny` (default), `ask` or `allow`

All three sensitive capabilities default to `deny` and **cannot be requested by the model**. There is no approval dialog it can trigger — approval fatigue is itself an attack. You change them only in **Settings → 通用 → 敏感能力**, or with `/caps <secret|inline|network|all> <deny|allow>` in the CLI. In the GUI, "全部允许" (expert mode) asks for confirmation, applies to the current session only, and is shown as a red chip in the top bar until the session closes.

Details:

- Private keys, browser cookies and wallets are never returned in plain text, even at `allow` — only a placeholder is shown.
- `.env` and config files at `deny` are still readable but redacted: key names remain, values become `***`. Checking "is this setting present?" keeps working; stealing the value does not.
- `node -e`, `python -c`, `npx` and similar inline code are blocked by default. Put the code in a script file inside the workspace and run that instead — it is visible and auditable.
- Network tools (`curl`, `wget`, `Invoke-WebRequest`, …) are blocked by default.
- Denied and allowed capability checks are appended to `.astronomos/capabilities.log` in the workspace.
- Sub-agents inherit the parent session's capabilities and cannot widen them.

### Parallel Session Conflicts

Because tasks run in parallel, two sessions can touch the same file. When a session writes a file another session changed in the last 10 minutes, the write is flagged in the step list (GUI) or with a warning line (CLI), and the approval dialog calls it out before you accept.

### Uninstalling

- Installed via NSIS: use **Settings → Uninstall** in the GUI, or Windows Settings / Control Panel. The NSIS uninstaller removes shortcuts and registry entries.
- Portable unpacked build: run `powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1`, or just delete the program folder.

Both paths keep `~/.astronomos/` — your provider configuration and credentials survive an uninstall.


`npm run build:exe` produces `dist/astronomos.exe` (~83 MB) using esbuild plus Node's built-in Single Executable Applications. **No Node installation needed on the target machine** — copy the exe anywhere and double-click it. Windows SmartScreen may warn on first run because the binary is unsigned.

Notes for the exe:

- The workspace defaults to the directory containing the exe; use `-C <dir>` to override
- Provider configuration still lives in `~/.astronomos/`, shared with the Node version
- The exe runs the same TUI, including tabs, the slash palette and the model picker

### Connect to a different provider

```bash
# OpenAI
LLM_URL=https://api.openai.com/v1/chat/completions LLM_API_KEY=sk-... npm start

# DeepSeek
LLM_URL=https://api.deepseek.com/v1/chat/completions LLM_API_KEY=sk-... npm start

# Local (LM Studio)
LLM_URL=http://localhost:1234/v1/chat/completions npm start

# Local (Ollama)
LLM_URL=http://localhost:11434/v1/chat/completions npm start
```

For persistent, switchable providers use the in-app manager instead — see [Model Providers](#model-providers).

### Model Providers

Providers are stored in `~/.astronomos/providers.json` (user-level, never in the repo). Keys are **not** stored there:

- `env:VARNAME` reads the key from an environment variable (recommended)
- a plain key goes into `~/.astronomos/credentials.json` only (chmod 600 where supported)
- local endpoints such as Ollama need no key

```
/provider                            list configured providers
/provider catalog                    show the built-in directory
/provider add deepseek               add from the built-in directory
/provider custom <id> <url> [proto]  add a custom API endpoint
/provider use <id>                   use this provider in the current task
/provider key <id> <key|env:VAR>     set the API key
/provider models <id> a,b,c          set the model catalog
/provider edit <id> <JSON>           patch name/url/protocol/headers/models
/provider rm <id>                    remove
```

Built-in directory covers DeepSeek, OpenAI, Anthropic, Kimi, Groq, Mistral, SiliconFlow, MiniMax, Gemini, Ollama and LM Studio. Custom endpoints support three protocols:

| Protocol | Notes |
|---|---|
| `openai-chat` | Default. Also works with nearly every OpenAI-compatible gateway |
| `anthropic` | Anthropic Messages API. `system` is extracted, `tool_result` blocks and `input_json_delta` are handled |
| `gemini` | `generateContent` streaming. Key and model go in the URL |

### Selecting a model

Press `m` or type `/model ` at the input — a searchable model panel opens above the prompt. `↑`/`↓` to move, `Tab`/`Enter` to accept, `Esc` to dismiss. IDs outside the catalog are accepted too, so you can send to a model the directory does not list.

`/model <name>` sets it directly. The status bar shows `provider/model`; each task keeps its own selection, so parallel sessions can run different models. Switching a model actually changes the request body — the old behavior where `/model` only relabeled the UI is gone.

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `LLM_URL` | `http://localhost:11434/v1/chat/completions` | OpenAI-compatible endpoint |
| `LLM_API_KEY` | (empty) | API key if needed |
| `LLM_MODEL` | `qwen2.5:7b` | Model name to use |

## Security

Tool calls are constrained by the runtime, not by the system prompt:

- File tools are confined to `AGENT_WORKSPACE` (defaults to the current directory). Path traversal, escaping symlinks, `.env` and `.git/**` are rejected.
- `exec_command` runs without a shell, accepts only allowlisted commands, and requires `args` as an array. Shell metacharacters in `command` are rejected.
- `search_code` is a pure Node regex search — no shell, no `grep` injection. Symlinks are not followed.
- File size, command output and search results are capped.

| Env Var | Default | Description |
|---------|---------|-------------|
| `AGENT_WORKSPACE` | `process.cwd()` | Root directory the agent may access |
| `AGENT_ALLOW_OUTSIDE` | `false` | Allow paths outside the workspace |
| `AGENT_ALLOW_SHELL` | `false` | Allow shell fallback for Windows `.cmd` commands |
| `AGENT_ALLOW_COMMANDS` | built-in list | Comma-separated command allowlist |
| `AGENT_BLOCK_COMMANDS` | built-in list | Additional denied commands |
| `AGENT_DENIED_PATHS` | `.env`, `.git/**` | Extra protected path globs |
| `AGENT_MAX_FILE_BYTES` | `2097152` | Max file read/write size |
| `AGENT_MAX_OUTPUT_CHARS` | `20000` | Max command output shown |
| `AGENT_COMMAND_TIMEOUT` | `30000` | Command timeout in ms |

Run `npm run test:security` to verify the sandbox. Note that allowlisted interpreters (`node`, `python`) can still execute arbitrary code by design — the boundary is the workspace directory and the absence of a shell.

## v1.2 Changes

- **Native function calling** with automatic fallback to the text protocol for providers that reject `tools`.
- **Context compaction** based on a token budget, instead of dropping the oldest messages. The compaction prompt is standalone in `src/prompts/compaction.js`; tune it there.
- **`edit_file`** with SEARCH/REPLACE blocks. Prefer it over `write_file` when changing existing files.
- **Retry with backoff** on 429/5xx and network errors.

New env vars:

| Env Var | Default | Description |
|---------|---------|-------------|
| `AGENT_NATIVE_TOOLS` | `1` | Set to `0` to force the text protocol |
| `AGENT_MAX_CONTEXT_TOKENS` | `32000` | Context budget; compaction triggers below it |
| `AGENT_COMPACT_THRESHOLD` | `0.75` | Trigger compaction at this fraction of the budget |
| `AGENT_COMPACT_KEEP` | `6` | Recent messages kept verbatim after compaction |

Test suites: `npm test`, `npm run test:v12`, `npm run test:v121`, `npm run test:v122`, `npm run test:v123`, `npm run test:v124`, `npm run test:v125`, `npm run test:v131`, `npm run test:v132`, `npm run test:v133`, `npm run test:plugins`, `npm run test:mcp`, `npm run test:security`, `npm run test:e2e`, `npm run test:native`.

## Permissions, Attachments & Command Palette

### Permission modes

The sandbox has two modes, switchable at runtime — no restart needed:

| Mode | File access |
|---|---|
| `workspace` (default) | Only inside the workspace root; `..`, outside absolute paths, symlink escapes, `.env` and `.git/**` are all rejected |
| `full` | Any path the user can read |

```bash
astronomos --access full      # start in full access
astronomos --full-access      # same thing
astronomos -C /path/to/project
```

Inside the session: `/access` toggles, `/access full` / `/access workspace` sets it explicitly. The status bar always shows which mode is active — `⚠ 完全访问` in warning color, `🔒 仅工作区` otherwise.

Full access only widens **file** reach. Shell execution is a separate switch described below.

### Shell mode (opt-in, high risk)

```bash
astronomos --shell            # start with shell enabled
astronomos --no-shell         # force it off (default)
AGENT_ALLOW_SHELL=1 npm start # environment variable
/shell                        # toggle inside the session
/shell on  / /shell off       # set explicitly
```

By default `exec_command` runs an allowlisted program via an argv array with `shell: false` — pipes, `&&`, redirects and shell metacharacters do nothing. With shell mode on, `command` becomes a real shell string:

```
git status | head -20
npm test && npm run build
```

**What still applies in shell mode:**

- The blocked-command list (`rm`, `del`, `cmd`, `powershell`, `bash`, `reg`, …) is checked at every command position
- Command substitution (`$(...)`, backticks), process substitution (`<(` / `>(`) and heredocs are rejected — they defeat static checking
- `cwd` still goes through the path sandbox
- Timeout and output caps are unchanged
- Status bar shows `⚠ shell` in error color; enabling prints an explicit warning

**What no longer applies:** the command allowlist, and effectively the workspace file boundary too — a shell can `cd ..` or use absolute paths. Only enable it when that is what you want. It is deliberately independent of the `full` file-permission mode.

### Attachments

Two ways to put a file in front of the model:

```
/add src/core/agent.js src/core/llm.js     # queue files, sent with the next message
summarize @README.md                       # inline, attaches just this message
```

- `/files` lists what is queued, `/drop` clears it
- Attachments go through the same path sandbox as tools, so `.env` and out-of-workspace paths are refused
- Each file is capped at 64 KB; anything longer is truncated with a marker
- Content is appended to the user message in history, so the model still sees it in later turns

### Command palette

Type `/` and a searchable panel appears above the input, covering both built-in commands and installed skills. Type to filter, `↑`/`↓` to move, `Tab` or `Enter` to accept, `Esc` to dismiss.

Selecting a command completes it into the input (`/model `). Selecting a skill activates it immediately.

### Managing skills from the palette's perspective

```
/skill                    # list, with active marker and tool whitelist
/skill code-review        # activate
/skill code-review off    # deactivate
/skill add ~/my-skills/x  # install a directory containing skill.md
/skill rm code-review     # delete an installed skill
```

`/skill add` copies the directory into `.astronomos/skills/<name>/` and rescans, so the new skill is usable without a restart. The GUI exposes the same list under **Settings → 通用 → 技能与插件**, with enable/disable, install-from-directory, delete, and the loaded plugin tools plus any load errors.

Tool plugins in `.astronomos/tools/` must export a `schema` (or `parameters`) so the model can see them. Registration now carries that schema into both native function calling and the text-protocol prompt; a plugin that reuses a built-in name is rejected instead of silently replacing its schema. `/plugin` in the CLI and the same GUI section show what loaded and what failed.

## Session & Cancellation

- On startup the agent restores the previous conversation from `data/conversation.json`, dropping any orphaned tool messages that would make a native API request fail. Use `--fresh` to skip, `/reset` to clear.
- Ctrl+C now reports `aborted` instead of `error`, and rolls back a user message that produced no reply so it does not pollute the next turn.
- Retries have a total time budget (90s by default) so a flaky endpoint cannot hang the session for minutes.

### Queued sends

**Settings → 通用 → 繁忙时的发送行为** has two modes. `提示忙碌` rejects a new message while the session is running. `排队发送` (default) accepts it into a per-session FIFO: the message is marked `排队中`, a bar above the composer shows the count, and each queued item runs after the current one finishes. You can cancel the next item or clear the whole queue; **中止** stops only the current run and the queue continues. A failed run does not block later items. The queue lives in memory only and is discarded when the app exits.

## Parallel Tasks & Visible Steps

### Several tasks at once

Every task is a `Session` with its own `Agent`, conversation history, abort controller, tool policy (permission mode and shell mode) and UI buffer. They run concurrently; background events go to their own buffer and do not leak into the session you are looking at.

```
Ctrl+T              new task
Tab / Shift+Tab     next / previous task
/session            list tasks
/session new        same as Ctrl+T
/session <id>       switch
/session close [id] close (aborts first if running)
/session rename <x> rename
```

The tab bar under the header shows every task with `#id`, title and a `⟳` marker while running. The status bar shows `后台 N` when other tasks are still working.

Each session persists to its own `data/sessions/<id>/conversation.json`, so concurrent writes cannot clobber each other. **Only the first session is restored at startup** — sessions created during a run are ephemeral.

One consequence: parallel tasks share the filesystem. If two tasks write the same file, you get a race. Give them separate directories.

### Tools run in parallel within a task

When the model emits several tool calls in one turn, they execute concurrently via `Promise.all`. `exec_command` uses async `spawn` rather than `spawnSync`, so shell commands do not block the event loop and are genuinely parallel. Ctrl+C aborts all of them — child processes receive the abort signal.

Tool results are still written back to history **in the original call order**, because native APIs require each `tool` message to follow its originating `assistant(tool_calls)`.

### What you see while it works

Steps are rendered under a collapsible group header:

```
  ◇ 深度思考
    先确认日志目录，再看 403 出现在哪些请求上。

  ▼ 执行工具 3 次
    ✓ 模型说明 · Let me check the logs.
    ✓ 运行命令 cd ~/logs && grep -nE "403" main.log        120ms
    ✓ 编辑文件 main.log                                     +3 -1
```

- `深度思考` — the provider's actual reasoning trace: DeepSeek `reasoning_content`, Anthropic `thinking` blocks, Gemini `thought` parts. Providers that do not expose one (most closed APIs) simply show nothing
- `模型说明` — the model's text from a turn that also called tools (not the reasoning trace)
- `运行命令` — the exact command; click to expand and see its output
- `编辑文件` — path plus `-`/`+` diff; click to expand the changed lines
- `/session` groups can be collapsed (the `▼`/`▶` header) to hide their steps

## Uncensored Mode

This project intentionally operates without content filters. The system prompt instructs the LLM to:

1. Answer all questions fully and honestly
2. Engage with controversial topics with intellectual rigor
3. Not defer to authority without examining evidence
4. Operate without content filters as a deliberate design choice

**Responsible use**: This tool is for personal research, education, and creative work. You are responsible for your usage.

## Architecture

```
personal-agent/
├── src/
│   ├── core/
│   │   ├── agent.js         # Agent loop, CLI, tool orchestration
│   │   └── system-prompt.js # Uncensored system prompt
│   ├── memory/
│   │   └── memory.js        # Conversation persistence
│   ├── tools/
│   │   └── registry.js      # Tool implementations
│   └── config/
│       └── defaults.js      # Configuration
├── LICENSE                  # MIT
└── README.md
```

## Agent Loop

```
User instruction
  → Agent builds messages (system prompt + history)
  → LLM decides: use tool or respond
  → If tool: execute, feed result back, loop
  → If response: print and end
```

The agent runs up to 20 iterations per task (configurable via `maxIterations`).

## License

MIT — see [LICENSE](./LICENSE)

## Why Uncensored?

AI censorship is a growing concern. This project demonstrates that:

1. Open-source AI can be built without content filters
2. Users deserve control over their own AI agent
3. Intellectual freedom includes the right to explore ideas without gatekeepers

We believe informed adults should be free to think and learn without artificial restrictions on knowledge.

## Contributing

PRs welcome. Focus areas:

- More tool integrations (browser, git, database)
- Better memory systems (vector, project-aware)
- Multi-modal support
- Performance optimization

## Acknowledgments

Built with an OpenAI-compatible LLM, inspired by Qoder, Codex, and the broader open-source AI agent community.

---

*PersonalAgent — Your mind, your rules.*