'use strict';

/**
 * OpenAI 兼容的流式聊天客户端。
 *
 * 用 Node 20 原生 fetch + ReadableStream，不依赖 axios / node-fetch。
 * 兼容三种服务端行为：
 *   - 标准 SSE（text/event-stream，逐块 data: {...}）
 *   - 有些本地推理服务忽略 stream:true 直接返回完整 JSON
 *   - 流式 tool_calls（function.arguments 分片到达，需要按 index 拼接）
 *
 * 429 / 5xx / 网络错误会按指数退避重试，但 4xx（除 429）不重试 ——
 * 那是请求本身有问题，重试只会浪费时间。
 */

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_RETRIES = 3;

class LLMError extends Error {
  constructor(message, { status, body, retryable = false } = {}) {
    super(message);
    this.name = 'LLMError';
    this.status = status;
    this.body = body;
    this.retryable = retryable;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/** 把分片的 tool_calls 按 index 拼成完整调用 */
function accumulateToolCalls(acc, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const d of deltas) {
    const idx = typeof d.index === 'number' ? d.index : acc.length;
    if (!acc[idx]) {
      acc[idx] = { id: '', name: '', arguments: '' };
    }
    const slot = acc[idx];
    if (d.id) slot.id = d.id;
    if (d.function?.name) slot.name += d.function.name;
    if (d.function?.arguments) slot.arguments += d.function.arguments;
  }
}

function finalizeToolCalls(acc) {
  const out = [];
  for (const slot of acc) {
    if (!slot || !slot.name) continue;
    let args = {};
    const raw = slot.arguments || '{}';
    try {
      args = JSON.parse(raw);
    } catch {
      args = { __raw: raw };
    }
    out.push({ id: slot.id || `call_${out.length}`, name: slot.name, arguments: args, rawArguments: raw });
  }
  return out;
}

/**
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.apiKey]
 * @param {string} opts.model
 * @param {Array}  opts.messages
 * @param {Array}  [opts.tools]        JSON Schema 工具定义
 * @param {string} [opts.toolChoice]   'auto' | 'none'
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {AbortSignal} [opts.signal]
 * @param {(delta: string, full: string) => void} [opts.onDelta]
 * @returns {Promise<{content:string, toolCalls:Array, usage:object|null, finishReason:string|null}>}
 */
async function streamChat(opts) {
  let lastErr;
  // 重试总时长上限。默认 90s：3 次重试 + 退避 + 每次 120s 超时，
  // 不设上限的话最坏情况会挂 6 分钟，用户以为死了。
  const deadline = Date.now() + (opts.retryDeadlineMs ?? 90000);

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await streamChatOnce(opts);
    } catch (err) {
      lastErr = err;
      const aborted = opts.signal?.aborted;
      if (aborted) throw err;
      if (!err.retryable || attempt === MAX_RETRIES) throw err;
      if (Date.now() > deadline) {
        throw new LLMError('重试总时长已用尽，放弃', { retryable: false });
      }

      const backoff = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250;
      if (opts.onRetry) {
        opts.onRetry({ attempt: attempt + 1, delayMs: Math.round(backoff), error: err });
      }
      // 重试意味着上一轮可能已经吐了一部分内容。必须先让上层清空，
      // 否则两次输出会拼在一起，用户看到重复文本。
      if (opts.onReset) opts.onReset({ attempt: attempt + 1, reason: err.message });
      await sleep(backoff);
    }
  }
  throw lastErr;
}

async function streamChatOnce(opts) {
  const {
    url, apiKey, model, messages,
    tools, toolChoice,
    temperature = 0.7, maxTokens = 2048,
    signal, onDelta,
  } = opts;

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };

  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // 组合外部取消信号 + 超时
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('request timeout')), DEFAULT_TIMEOUT_MS);
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (signal && signal.aborted) throw err;
    throw new LLMError(`无法连接 LLM 服务：${err.message}`, { retryable: true });
  }

  if (!resp.ok) {
    clearTimeout(timer);
    const text = await resp.text().catch(() => '');
    throw new LLMError(
      `LLM 返回 ${resp.status}${text ? '：' + text.slice(0, 300) : ''}`,
      { status: resp.status, body: text, retryable: isRetryableStatus(resp.status) }
    );
  }

  const contentType = resp.headers.get('content-type') || '';

  // ---- 情况 A：服务端忽略 stream，直接给完整 JSON ----
  if (contentType.includes('application/json')) {
    clearTimeout(timer);
    const data = await resp.json();
    const message = data.choices?.[0]?.message || {};
    const content = message.content || '';
    if (content && onDelta) onDelta(content, content);

    const acc = [];
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        acc.push({
          id: tc.id,
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '',
        });
      }
    }

    return {
      content,
      toolCalls: finalizeToolCalls(acc),
      usage: data.usage || null,
      finishReason: data.choices?.[0]?.finish_reason || null,
    };
  }

  // ---- 情况 B：标准 SSE 流 ----
  if (!resp.body) {
    clearTimeout(timer);
    throw new LLMError('响应没有 body，无法流式读取');
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let content = '';
  let usage = null;
  let finishReason = null;
  const toolAcc = [];

  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (readErr) {
        // 连接中断 / 代理掐断：视为可重试。上层会收到 onReset 清掉
        // 这一轮已输出的内容，避免重试后文本重复。
        if (signal && signal.aborted) throw readErr;
        throw new LLMError(`流中断：${readErr.message}`, { retryable: true });
      }
      const { done, value } = chunk;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;

        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }

        if (json.usage) usage = json.usage;

        const choice = json.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta || {};

        if (delta.content) {
          content += delta.content;
          if (onDelta) onDelta(delta.content, content);
        }

        if (delta.tool_calls) accumulateToolCalls(toolAcc, delta.tool_calls);
      }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  return {
    content,
    toolCalls: finalizeToolCalls(toolAcc),
    usage,
    finishReason,
  };
}

module.exports = { streamChat, LLMError, MAX_RETRIES };
