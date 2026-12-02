'use strict';

/**
 * Agent 核心 —— 事件驱动 + 流式 + 原生 function calling。
 *
 * v1.2 的四个变化：
 *   1. 优先走原生 tools / tool_calls；服务端不支持时自动降级到文本协议
 *   2. 上下文按 token 预算压缩，而不是粗暴 slice
 *   3. 编辑走 edit_file（SEARCH/REPLACE），write_file 只用于新建
 *   4. LLM 调用失败有退避重试（在 llm.js 里）
 *
 * 事件契约（UI 层只依赖这些）：
 *   'iteration'       { n, max }
 *   'assistant:start' {}
 *   'assistant:delta' { delta, text }
 *   'assistant:end'   { text, hasToolCalls }
 *   'tool:start'      { id, name, args }
 *   'tool:end'        { id, name, ok, duration, result, preview }
 *   'compaction'      { before, after, dropped }
 *   'context'         { tokens, budget, ratio }
 *   'retry'           { attempt, delayMs, error }
 *   'error'           { message }
 *   'done'            { reason }
 */

const { EventEmitter } = require('events');
const config = require('../config/defaults');
const { MemoryManager } = require('../memory/memory');
const { ToolRegistry } = require('../tools/registry');
const { streamChat, LLMError } = require('./llm');
const { estimateMessages, estimateTokens } = require('./tokens');
const { compactHistory, shouldCompact } = require('./compaction');
const { COMPACTION_SYSTEM_PROMPT } = require('../prompts/compaction');
const { buildSystemPrompt } = require('../prompts/system');

// ---------------------------------------------------------------- 文本协议（降级用）

function tryParseJson(str) {
  try { return JSON.parse(str); } catch { /* fallthrough */ }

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

  try { return JSON.parse(str.replace(/'/g, '"')); } catch { /* ignore */ }
  return null;
}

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
      jsonStr = jsonStr.replace(/```\s*$/g, '').trim();
      const parsed = tryParseJson(jsonStr);
      params = parsed && typeof parsed === 'object' ? parsed : { raw: jsonStr };
    }

    // params 是 v1.1 的字段名，arguments 对齐原生 function calling。
    // 两个都给，避免破坏已有的调用方和测试。
    calls.push({ name, params, arguments: params });
  }

  return calls;
}

/**
 * 流式文本路由：决定这段 delta 是正文还是工具协议。
 * 只在降级模式（或原生调用返回空）时使用。
 */
class StreamRouter {
  constructor(onText) {
    this.onText = onText;
    this.buffer = '';
    this.emitted = 0;
    this.mode = 'undecided';
  }

  /** 降级重试前清空已积累的状态 */
  reset() {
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
      if (head.length < 5 && 'TOOL:'.startsWith(head)) return;

      this.mode = 'text';
    }

    if (this.mode === 'text') {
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

    // 原生工具调用是否可用。首次判定不支持后永久降级为文本协议。
    this.nativeTools = this.config.enableNativeTools !== false;
    this.lastContextTokens = 0;
  }

  /**
   * 从上次的 conversation.json 恢复对话历史。
   *
   * 原版 saveConversation 只写不读，等于白存。恢复时要校验结构：
   *   - 每条消息必须有 role 和 content
   *   - tool 消息的 toolCallId 必须能在前面的 assistant(toolCalls) 里找到，
   *     否则原生 API 会拒绝整段请求
   * 校验失败的条目直接丢弃，宁可少恢复也不要发一个必失败的请求。
   *
   * @returns {{restored:number, dropped:number}}
   */
  restoreSession() {
    const dir = this.config.memoryDir || './data';
    const file = require('path').join(dir, 'conversation.json');
    let raw;
    try {
      raw = require('fs').readFileSync(file, 'utf-8');
    } catch {
      return { restored: 0, dropped: 0 };
    }

    let messages;
    try {
      messages = JSON.parse(raw);
    } catch {
      return { restored: 0, dropped: 0 };
    }
    if (!Array.isArray(messages)) return { restored: 0, dropped: 0 };

    const seenCallIds = new Set();
    const history = [];
    let dropped = 0;

    for (const m of messages) {
      if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
        dropped++;
        continue;
      }

      if (m.role === 'tool') {
        // 悬空的 tool 结果：原生 API 会 400，直接丢弃
        if (!m.toolCallId || !seenCallIds.has(m.toolCallId)) {
          dropped++;
          continue;
        }
      }

      if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
        for (const tc of m.toolCalls) {
          if (tc && tc.id) seenCallIds.add(tc.id);
        }
      }

      history.push({
        role: m.role,
        content: m.content,
        ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
        ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
        ...(m.toolName ? { toolName: m.toolName } : {}),
      });
    }

    this.history = history;
    this.toolSeq = history.filter((m) => m.role === 'tool').length;
    return { restored: history.length, dropped };
  }

  /**
   * emit 'error' 的安全包装。
   * EventEmitter 对 error 事件特殊处理：没有监听器时会直接 throw。
   * 作为库，不能要求调用方必须监听 error 才能不崩。
   */
  _emitError(payload) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', payload);
    } else {
      // 没人监听就降级为普通事件，并把错误写进历史，避免静默丢失
      this.emit('info', { text: payload.message });
      this.history.push({
        role: 'assistant',
        content: `[error] ${payload.message}`,
      });
    }
  }

  abort() {
    if (this.abortCtrl) this.abortCtrl.abort();
  }

  reset() {
    this.history.length = 0;
  }

  /** 把历史转成 messages 数组；按当前模式选择 tool 消息格式 */
  buildMessages(userInput) {
    const msgs = [{ role: 'system', content: buildSystemPrompt({ nativeTools: this.nativeTools }) }];
    const native = this.nativeTools;

    for (const m of this.history) {
      if (m.role === 'tool') {
        if (native && m.toolCallId) {
          msgs.push({
            role: 'tool',
            tool_call_id: m.toolCallId,
            content: m.content,
          });
        } else {
          msgs.push({
            role: 'user',
            content: `[TOOL RESULT: ${m.toolName || 'tool'}]\n${m.content}`,
          });
        }
        continue;
      }

      if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length && native) {
        msgs.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
          })),
        });
        continue;
      }

      msgs.push({ role: m.role, content: m.content });
    }

    if (userInput) msgs.push({ role: 'user', content: userInput });
    return msgs;
  }

  /** 超预算时压缩上下文 */
  async maybeCompact() {
    const budget = this.config.maxContextTokens;
    if (!budget) return;

    const probe = this.buildMessages('');
    const tokens = estimateMessages(probe);

    if (!shouldCompact(probe, {
      maxTokens: budget,
      threshold: this.config.compactThreshold,
      reserve: this.config.maxTokens,
    })) {
      return;
    }

    const result = await compactHistory({
      history: this.history,
      keepRecent: this.config.compactKeepRecent,
      summarize: async (text) => {
        const r = await streamChat({
          url: this.config.llmUrl,
          apiKey: this.config.llmApiKey,
          model: this.config.model,
          messages: [
            { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
          temperature: 0.2,
          maxTokens: 800,
          signal: this.abortCtrl?.signal,
        });
        return r.content || '';
      },
    });

    if (result.compacted) {
      this.history = result.history;
      const after = estimateMessages(this.buildMessages(''));
      this.emit('compaction', { before: tokens, after, dropped: result.dropped });
    }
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

        await this.maybeCompact();

        this.lastContextTokens = estimateMessages(this.buildMessages(''));
        this.emit('context', {
          tokens: this.lastContextTokens,
          budget: this.config.maxContextTokens,
          ratio: this.config.maxContextTokens
            ? this.lastContextTokens / this.config.maxContextTokens
            : 0,
        });

        this.emit('iteration', { n: iteration, max: maxIter });
        this.emit('assistant:start');

        let fullText = '';
        const router = new StreamRouter((piece) => {
          this.emit('assistant:delta', { delta: piece, text: fullText + piece });
        });

        let nativeCalls = [];
        let llmUsage = null;
        try {
          const result = await this._callLLM({
            messages: this.buildMessages(''),
            router,
            onText: (d, acc) => { fullText = acc; },
          });
          nativeCalls = result.toolCalls || [];
          llmUsage = result.usage || null;
          if (result.content && !fullText) fullText = result.content;
          if (result.usage) this.emit('usage', result.usage);
        } catch (err) {
          // abort 会让 fetch 抛 AbortError。要识别成 'aborted' 而不是 'error'，
          // 否则 UI 显示"出错"而不是"已取消"。
          if (this.abortCtrl?.signal.aborted) {
            reason = 'aborted';
            this.emit('info', { text: '已取消' });
          } else {
            this._emitError({ message: err.message });
            reason = 'error';
          }
          break;
        }

        const outcome = router.finish();
        const text = outcome.text || '';

        // 原生调用优先；没有原生调用时看文本协议是否命中
        const calls = nativeCalls.length
          ? nativeCalls.map((c) => ({ name: c.name, arguments: c.arguments, id: c.id }))
          : outcome.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments }));

        this.emit('assistant:end', {
          text,
          hasToolCalls: calls.length > 0,
          usage: llmUsage,
        });

        if (!calls.length) {
          finalText = text;
          this.history.push({ role: 'assistant', content: text });
          break;
        }

        this.history.push({
          role: 'assistant',
          content: text,
          ...(nativeCalls.length ? { toolCalls: nativeCalls } : {}),
        });

        for (const call of calls) {
          if (this.abortCtrl.signal.aborted) { reason = 'aborted'; break; }

          const id = ++this.toolSeq;
          this.emit('tool:start', { id, name: call.name, args: call.arguments });

          const started = Date.now();
          const toolResult = await this.tools.execute(call.name, call.arguments);
          const duration = Date.now() - started;

          this.emit('tool:end', {
            id,
            name: call.name,
            ok: toolResult.ok !== false,
            duration,
            result: toolResult,
            preview: summarizeResult(toolResult),
          });

          this.history.push({
            role: 'tool',
            toolName: call.name,
            toolCallId: call.id,
            content: JSON.stringify(toolResult).slice(0, 4000),
          });
        }

        if (iteration === maxIter) {
          reason = 'max_iterations';
          this.emit('info', { text: `达到最大迭代次数 (${maxIter})，任务可能未完成` });
        }
      }
    } catch (err) {
      if (this.abortCtrl?.signal.aborted) {
        reason = 'aborted';
      } else {
        this._emitError({ message: err.message });
        reason = 'error';
      }
    } finally {
      this.busy = false;
      this.abortCtrl = null;

      // 任务没完成且这一轮一条回复都没产生时，丢掉刚 push 的 user 消息。
      // 否则历史里会留下"问了但没人答"的孤立消息，污染下一轮上下文。
      if (reason !== 'completed' && reason !== 'max_iterations'
        && this.history.length === 1 && this.history[0].role === 'user'
        && this.history[0].content === userInput) {
        this.history.pop();
      }

      try {
        this.memory.saveConversation(this.history);
      } catch { /* ignore */ }
      this.emit('done', { reason, text: finalText });
    }
  }

  /**
   * 调 LLM。原生工具模式失败且判定为"不支持 tools"时，自动降级重试一次。
   */
  async _callLLM({ messages, router, onText }) {
    const tools = this.nativeTools ? this.tools.getToolSchemas() : undefined;

    const attempt = (useTools) => streamChat({
      url: this.config.llmUrl,
      apiKey: this.config.llmApiKey,
      model: this.config.model,
      messages,
      tools: useTools ? tools : undefined,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
      signal: this.abortCtrl.signal,
      onDelta: (delta, acc) => {
        onText(delta, acc);
        router.push(delta);
      },
      onRetry: (info) => this.emit('retry', info),
      onReset: () => {
        // 重试前丢弃这一轮已经解析/显示的内容
        router.reset();
        if (onText) onText('', '');
        this.emit('assistant:rewrite', {});
      },
    });

    try {
      return await attempt(true);
    } catch (err) {
      if (!this.nativeTools) throw err;

      const status = err instanceof LLMError ? err.status : undefined;
      const msg = String(err.message || '');

      // 只有明确提到 tools/tool_calls/function calling 的 4xx 才视为"不支持原生工具"。
      // 不能用泛泛的 /tool|function/ —— API key 报错里的 "function access" 会误命中，
      // 那会导致错误地被降级，掩盖真正的认证问题。
      const toolRejected = status === 400 || status === 404 || status === 422;
      const mentionsTools = /\btools?\b|tool_calls|function[_ -]?call/i.test(msg);
      const unsupported = toolRejected && mentionsTools;

      if (!unsupported) throw err;

      this.nativeTools = false;
      this.emit('info', { text: '该服务端不支持原生工具调用，已降级为文本协议' });

      // 第一次尝试可能已经往 router 写了一半内容；不重置的话降级重试
      // 会把两份输出拼在一起。同时回滚这一轮已 emit 的文本。
      router.reset();
      if (onText) onText('', '');
      this.emit('assistant:rewrite', {});

      return attempt(false);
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
  if (typeof result.applied === 'number') {
    return `改动 ${result.applied} 处 (+${result.added} -${result.removed})`;
  }
  if (typeof result.content === 'string') return `${result.content.length} 字符`;
  return 'ok';
}

module.exports = {
  Agent, parseToolCalls, StreamRouter, summarizeResult,
  estimateTokens, estimateMessages,
};
