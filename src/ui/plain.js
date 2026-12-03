'use strict';

/**
 * 非交互 / 管道模式。
 * 当 stdout 不是 TTY（重定向到文件、CI、IDE 内置终端不支持 raw mode）时，
 * 退回最简单的顺序打印，保证功能可用而不是崩掉。
 */

const A = require('./ansi');
const { resolveTheme } = require('./theme');

class PlainUI {
  constructor({ agent, theme, model }) {
    this.agent = agent;
    this.theme = resolveTheme(theme);
    this.model = model;
    this.inStream = false;
    this._bind();
  }

  start() {
    const t = this.theme;
    process.stdout.write(A.fg(t.accent) + A.bold + 'astronomos' + A.reset + '\n');
    process.stdout.write(A.fg(t.muted) + '非交互模式。输入指令，Ctrl+D / exit 退出。\n' + A.reset);

    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    rl.on('line', async (line) => {
      const text = line.trim();
      if (!text) return;
      if (text === 'exit' || text === 'quit') { rl.close(); return; }
      if (text.startsWith('/theme ')) {
        this.theme = resolveTheme(text.slice(7));
        process.stdout.write(`主题：${this.theme.name}\n`);
        return;
      }
      if (text.startsWith('/')) { process.stdout.write('/help 在非交互模式下不可用\n'); return; }

      try {
        await this.agent.run(text);
      } catch (err) {
        process.stdout.write(A.fg(this.theme.err) + err.message + A.reset + '\n');
      }
      process.stdout.write('\n');
    });

    // 不在这里 process.exit()：stdin 关闭时 Agent 可能还在跑，
    // 强退会掐断正在进行的 fetch。让事件循环自然结束即可。
    rl.on('close', () => { /* noop */ });
  }

  _bind() {
    const a = this.agent;
    const t = this.theme;

    a.on('iteration', ({ n, max }) => {
      process.stdout.write(A.fg(t.faint) + `\n[${n}/${max}]\n` + A.reset);
    });

    a.on('assistant:delta', ({ delta }) => {
      if (!this.inStream) {
        process.stdout.write(A.fg(t.agent) + A.bold + 'astronomos' + A.reset + '\n');
        this.inStream = true;
      }
      process.stdout.write(delta);
    });

    a.on('assistant:end', () => {
      if (this.inStream) {
        process.stdout.write('\n');
        this.inStream = false;
      }
    });

    a.on('tool:start', ({ name, args }) => {
      if (this.inStream) { process.stdout.write('\n'); this.inStream = false; }
      let argText = '';
      try { argText = JSON.stringify(args); } catch { /* ignore */ }
      process.stdout.write(A.fg(t.tool) + `  ⚙ ${name}` + A.reset
        + A.fg(t.muted) + ` ${argText.slice(0, 80)}` + A.reset + '\n');
    });

    a.on('tool:end', ({ ok, duration, preview }) => {
      const color = ok ? t.ok : t.err;
      process.stdout.write(A.fg(color) + `    ${ok ? '✓' : '✖'} ${duration}ms ${preview || ''}` + A.reset + '\n');
    });

    a.on('error', ({ message }) => {
      process.stdout.write(A.fg(t.err) + `  ✖ ${message}` + A.reset + '\n');
    });

    a.on('info', ({ text }) => {
      process.stdout.write(A.fg(t.muted) + `  · ${text}` + A.reset + '\n');
    });

    a.on('compaction', ({ before, after, dropped }) => {
      process.stdout.write(A.fg(t.muted)
        + `  · 上下文压缩 ${before} → ${after} token（合并 ${dropped} 条）` + A.reset + '\n');
    });

    a.on('retry', ({ attempt, delayMs }) => {
      process.stdout.write(A.fg(t.warn)
        + `  · 第 ${attempt} 次重试，等待 ${delayMs}ms` + A.reset + '\n');
    });

    a.on('permission', ({ label, mode }) => {
      const color = mode === 'full' ? t.warn : t.muted;
      process.stdout.write(A.fg(color) + `  · 权限模式：${label}` + A.reset + '\n');
    });

    a.on('shellmode', ({ enabled }) => {
      const color = enabled ? t.err : t.muted;
      process.stdout.write(A.fg(color)
        + `  · shell 模式：${enabled ? '开启（工作区文件边界同时失效）' : '关闭'}` + A.reset + '\n');
    });

    a.on('assistant:rewrite', () => {
      if (this.inStream) {
        process.stdout.write('\n');
        this.inStream = false;
      }
    });

    a.on('done', ({ reason }) => {
      if (reason !== 'completed') {
        process.stdout.write(A.fg(t.muted) + `[${reason}]\n` + A.reset);
      }
    });
  }
}

module.exports = { PlainUI };
