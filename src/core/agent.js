'use strict';

/**
 * Agent 核心 —— 事件驱动 + 流式。
 *
 * 相比原版的变化：
 *   1. 不再是「console.log 满天飞」，而是继承 EventEmitter，UI 层订阅事件
 *   2. LLM 调用改为流式，逐 delta 抛事件
 *   3. 流式过程中实时识别 TOOL: 文本协议，把工具调用从正文里剥离出来
 *   4. 支持 AbortSignal 取消（Ctrl+C 能真正打断正在跑的请求）
 *
 * 事件契约（UI 层只依赖这些）：
 *   'iteration'       { n, max }
 *   'assistant:start' {}
 *   'assistant:delta' { delta, text }
 *   'assistant:end'   { text, hasToolCalls }
 *   'tool:start'      { id, name, args }
 *   'tool:end'        { id, name, ok, duration, result, preview }
 *   'error'           { message }
 *   'done'            { reason }
 */

const { EventEmitter } = require('events');
const config = require('../config/defaults');
const { MemoryManager } = require('../memory/memory');
const { ToolRegistry } = require('../tools/registry');
const { streamChat } = require('./llm');
const SYSTEM_PROMPT = require('./system-prompt');

// ---------------------------------------------------------------- 工具调用解析

function tryParseJson(str) {
  try { return JSON.parse(str); } catch { /* fallthrough */ }

  // 退路 1：从里面抠出第一个平衡的 {...}
  const start = str.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < str.length; i++) {
      const c = str[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(str.slice(start, i + 1)); } catch { /* continue */ }
          break;
        }
      }
    }
  }

  // 退路 2：单引号 JSON
  try { return JSON.parse(str.replace(/'/g, '"')); } catch { /* ignore */ }
  return null;
}

/**
 * 解析 TOOL:/PARAMS: 文本协议。
 * 兼容模型把 JSON 写成多行、带 markdown 围栏、用 --- 分隔等情况。
 */
function parseToolCalls(text) {
  if (!text) return [];

  const blocks = String(text).split(/\n\s*-{3,}\s*\n/);
  const calls = [];

  for (const block of blocks) {
    const m = /TOOL:\s*([A-Za-z0-9_.\-]+)/.exec(block);
    if (!m) continue;

    const name = m[1].trim();
    let params = {};

    const pIdx = block.search(/PARAMS\s*:/);
    if (pIdx >= 0) {
      let jsonStr = block.slice(pIdx).replace(/^PARAMS\s*:/, '').trim();
      // 去掉尾部围栏
      jsonStr = jsonStr.replace(/```\s*$/g, '').trim();
      const parsed = tryParseJson(jsonStr);
      params = parsed && typeof parsed === 'object' ? parsed : { raw: jsonStr };
    }

    calls.push({ name, params });
  }

  return calls;
}

// ---------------------------------------------------------------- 流式路由

/**
 * 决定流式文本该进正文，还是该被当成工具调用吃掉。
 *
 * 状态机：
 *   undecided → 看开头几个字符像不像 TOOL:
 *   text      → 逐字输出，但留意正文中间突然出现的 ---\nTOOL:
 *   tool      → 整段缓存，结束后统一解析
 */
class StreamRouter {
  constructor(onText) {
    this.onText = onText;
    this.buffer = '';
    this.emitted = 0;
    this.mode = 'undecided';
  }

  push(delta) {
    this.buffer += delta;
    this._evaluate();
  }

  _evaluate() {
    if (this.mode === 'undecided') {
      const head = this.buffer.replace(/^\s+/, '');
      if (head.length === 0) return;

      if (head.startsWith('TOOL:')) {
        this.mode = 'tool';
        return;
      }
      // 可能是 "TOO"、"TOOL" 这种还没收全的前缀
      if (head.length < 5 && 'TOOL:'.startsWith(head)) return;

      this.mode = 'text';
    }

    if (this.mode === 'text') {
      // 正文里出现工具块 → 从那里切开
      const marker = /\n\s*-{3,}\s*\n\s*TOOL:|^\s*TOOL:/m;
      const rest = this.buffer.slice(this.emitted);
      const hit = marker.exec(rest);
      if (hit) {
        const cut = this.emitted + hit.index;
        if (cut > this.emitted) {
          const piece = this.buffer.slice(this.emitted, cut);
          this.emitted = cut;
          this.onText(piece);
        }
        this.mode = 'tool';
        return;
      }

      // 保留 10 个字符的尾巴，防止把半个 "---\nTOOL:" 提前吐出去
      const safe = this.buffer.length - 10;
      if (safe > this.emitted) {
        const piece = this.buffer.slice(this.emitted, safe);
        this.emitted = safe;
        this.onText(piece);
      }
    }
  }

  finish() {
    if (this.mode === 'text' && this.buffer.length > this.emitted) {
      const piece = this.buffer.slice(this.emitted);
      this.emitted = this.buffer.length;
      this.onText(piece);
    }
    return {
      mode: this.mode,
      text: this.mode === 'tool' ? '' : this.buffer,
      toolCalls: this.mode === 'tool' ? parseToolCalls(this.buffer) : [],
      raw: this.buffer,
    };
  }
}

// ---------------------------------------------------------------- Agent

class Agent extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = { ...config, ...(options.config || {}) };
    this.memory = new MemoryManager(this.config.memoryDir || './data');
    this.tools = new ToolRegistry();
    this.history = [];
    this.abortCtrl = null;
    this.busy = false;
    this.toolSeq = 0;
  }

  abort() {
    if (this.abortCtrl) this.abortCtrl.abort();
  }

  reset() {
    this.history.length = 0;
  }

  buildMessages(userInput) {
    const msgs = [{ role: 'system', content: SYSTEM_PROMPT }];

    // 上下文裁剪：保留最近 N 条，避免超长
    const max = this.config.maxContextMessages || 50;
    const trimmed = this.history.length > max
      ? this.history.slice(-max)
      : this.history;

    for (const m of trimmed) {
      if (m.role === 'tool') {
        // 工具结果以 user 身份回灌，兼容不支持 tool role 的模型
        msgs.push({
          role: 'user',
          content: `[TOOL RESULT: ${m.toolName || 'tool'}]\n${m.content}`,
        });
      } else {
        msgs.push({ role: m.role, content: m.content });
      }
    }

    msgs.push({ role: 'user', content: userInput });
    return msgs;
  }

  /**
   * 跑一轮完整任务。
   * @param {string} userInput
   */
  async run(userInput) {
    if (this.busy) throw new Error('Agent is busy');
    this.busy = true;
    this.abortCtrl = new AbortController();

    const maxIter = this.config.maxIterations || 20;
    let finalText = '';
    let reason = 'completed';

    this.history.push({ role: 'user', content: userInput });

    try {
      for (let iteration = 1; iteration <= maxIter; iteration++) {
        if (this.abortCtrl.signal.aborted) { reason = 'aborted'; break; }

        this.emit('iteration', { n: iteration, max: maxIter });
        this.emit('assistant:start');

        let fullText = '';
        const router = new StreamRouter((piece) => {
          this.emit('assistant:delta', { delta: piece, text: fullText + piece });
        });

        try {
          const result = await streamChat({
            url: this.config.llmUrl,
            apiKey: this.config.llmApiKey,
            model: this.config.model,
            messages: this.buildMessages(userInput),
            temperature: this.config.temperature,
            maxTokens: this.config.maxTokens,
            signal: this.abortCtrl.signal,
            onDelta: (delta, acc) => {
              fullText = acc;
              router.push(delta);
            },
          });
          if (result.content && !fullText) fullText = result.content;
          if (result.usage) this.emit('usage', result.usage);
        } catch (err) {
          this.emit('error', { message: err.message });
          reason = 'error';
          break;
        }

        const outcome = router.finish();
        const text = outcome.text || '';

        this.emit('assistant:end', {
          text,
          hasToolCalls: outcome.toolCalls.length > 0,
        });

        if (!outcome.toolCalls.length) {
          finalText = text;
          this.history.push({ role: 'assistant', content: text });
          break;
        }

        // 有工具调用 → 记录模型这一段（含协议文本），再逐个执行
        this.history.push({ role: 'assistant', content: outcome.raw });

        for (const call of outcome.toolCalls) {
          if (this.abortCtrl.signal.aborted) { reason = 'aborted'; break; }

          const id = ++this.toolSeq;
          this.emit('tool:start', { id, name: call.name, args: call.params });

          const started = Date.now();
          const result = await this.tools.execute(call.name, call.params);
          const duration = Date.now() - started;

          this.emit('tool:end', {
            id,
            name: call.name,
            ok: result.ok !== false,
            duration,
            result,
            preview: summarizeResult(result),
          });

          this.history.push({
            role: 'tool',
            toolName: call.name,
            content: JSON.stringify(result).slice(0, 4000),
          });
        }

        if (iteration === maxIter) {
          reason = 'max_iterations';
          this.emit('info', { text: `达到最大迭代次数 (${maxIter})，任务可能未完成` });
        }
      }
    } catch (err) {
      this.emit('error', { message: err.message });
      reason = 'error';
    } finally {
      this.busy = false;
      this.abortCtrl = null;
      try {
        this.memory.saveConversation(this.history);
      } catch { /* ignore */ }
      this.emit('done', { reason, text: finalText });
    }
  }
}

/** 给 UI 用的一行结果摘要 */
function summarizeResult(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.ok === false) return String(result.error || 'failed').slice(0, 120);
  if (typeof result.output === 'string') {
    const firstLine = result.output.trim().split('\n')[0] || '';
    return firstLine.slice(0, 120);
  }
  if (Array.isArray(result.items)) return `${result.items.length} 项`;
  if (Array.isArray(result.matches)) return `${result.matches.length} 处匹配`;
  if (typeof result.content === 'string') {
    return `${result.content.length} 字符`;
  }
  return 'ok';
}

module.exports = { Agent, parseToolCalls, StreamRouter, summarizeResult };
