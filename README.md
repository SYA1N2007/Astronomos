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

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `LLM_URL` | `http://localhost:11434/v1/chat/completions` | OpenAI-compatible endpoint |
| `LLM_API_KEY` | (empty) | API key if needed |
| `LLM_MODEL` | `qwen2.5:7b` | Model name to use |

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