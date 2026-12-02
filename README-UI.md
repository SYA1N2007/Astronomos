# Astronomos 终端 TUI 接入说明

这是一套给现有 `SYA1N2007/Astronomos` 用的**纯终端前端**。零依赖、纯 CommonJS、Node.js 20+。

## 技术选型

| 方案 | 结论 |
|---|---|
| **自绘 ANSI + readline** | ✅ 采用 |
| ink / React | ❌ ink 4+ 是纯 ESM，跟你的 CommonJS 冲突；ink 3 太老 |
| blessed | ❌ 已停止维护，Windows 行为不一致 |
| web 界面 | ❌ 你明确要求不要网页 |

三个直接收益：**零 npm 依赖**、**无构建步骤**、**Node 20 原生 fetch 就能流式**。

## 文件对照

新目录 `astronomos/` 可以直接复制进你的仓库。标记如下：

```
src/
├── cli.js                  ★ 新：入口（原 agent.js 自启逻辑搬到这里）
├── config/defaults.js      ✎ 改：新增 AGENT_THEME / UI 配置
├── core/
│   ├── agent.js            ✎ 重写：改为 EventEmitter + 流式
│   ├── llm.js              ★ 新：SSE 流式客户端（替代原 callLLM）
│   ├── system-prompt.js    = 未改（保留你的原提示词）
│   ├── registry.js         ✎ 小修：write_file 用 path.dirname 兼容 Windows
│   └── memory.js           = 未改
└── ui/
    ├── ansi.js             ★ 新：颜色 / CJK 宽度 / 折行
    ├── theme.js            ★ 新：4 套主题
    ├── markdown.js         ★ 新：终端 Markdown 渲染
    ├── layout.js           ★ 新：纯函数布局渲染
    ├── input.js            ★ 新：raw mode 输入编辑器
    ├── app.js              ★ 新：TUI 主控
    └── plain.js            ★ 新：非 TTY 降级
demo.js                     ★ 新：无终端快照预览
test.js / test-e2e.js       ★ 新：测试
```

`package.json` 的 `main` 和 `bin` 改为 `src/cli.js`，`scripts.start` 同样改掉。

## 运行

```bash
npm start                          # 暗色默认主题
AGENT_THEME=nord npm start         # 换主题
node src/cli.js --theme light      # 命令行指定
node src/cli.js --plain            # 非交互模式（管道/CI）
node src/cli.js --help
```

主题：`dark`（默认）、`light`、`nord`、`contrast`，运行时用 `/theme nord` 也能切。

## 交互

| 按键 | 作用 |
|---|---|
| `Enter` | 发送 |
| `Ctrl+C` | 运行时中断请求；空闲时退出 |
| `↑ / ↓` | 历史输入 |
| `PgUp / PgDn` | 翻对话历史 |
| `Ctrl+A / E` | 行首 / 行尾 |
| `Ctrl+U / K` | 删到行首 / 行尾 |
| `Ctrl+L` | 重绘 |
| `/help` | 命令列表 |
| `/theme <名称>` | 切主题 |
| `/clear` | 清屏 |
| `/reset` | 清空对话上下文 |

## 实现要点

**1. 流式输出**
`src/core/llm.js` 用 `fetch` 读 `response.body.getReader()`，按 SSE 的 `data:` 行解析 `choices[0].delta.content`，每个 delta 触发 `assistant:delta` 事件，UI 16ms 节流后整帧重绘。所以是真正的逐字显示，不是假装打字机。

**2. 工具调用从流里剥离**
你的协议是文本 `TOOL: / PARAMS:`，流式输出时它会一段段冒出来。`StreamRouter` 是个三态机：

```
undecided → 开头像 TOOL: ? → tool 模式（整段缓存）
          → 否则 → text 模式（逐字输出，但留意正文中间的 ---\nTOOL:）
```

这样工具调用不会以原始文本刷屏，同时普通回复保持实时流式。

**3. 中文宽度**
所有排版用 `stringWidth()` 按显示列算，中文/emoji 算 2 列，组合字符算 0 列。你直接用 `str.length` 做终端排版的话，中文界面必然错位——这是自绘 TUI 最常见的坑。

**4. 流式过程中的取消**
`Ctrl+C` 通过 `AbortSignal` 真正中断 `fetch`，不只是界面上假装停止。

## 已知限制

- 输入框是单行（超长会折行显示，但逻辑上仍是一条消息）。
- `layout.js` 的滚动上限是估算值，极长回复时 PgUp 可能略不精确。
- 工具参数里的 `content` 字段（写文件）在界面上只显示路径，不显示全文，避免刷屏。
- Windows 下建议用 **Windows Terminal**；老版 conhost 的 24 位色支持不完整。

## 验证

```bash
npm test          # 15 项：CJK 宽度、折行、Markdown、工具解析、流路由、布局
node test-e2e.js  # 起假 LLM，验证完整闭环
node demo.js      # 看界面快照（不需要终端）
```
