'use strict';

/**
 * OpenAI 兼容的流式聊天客户端。
 *
 * 用 Node 20 原生 fetch + ReadableStream，不依赖 axios / node-fetch。
 * 同时兼容两种服务端行为：
 *   - 标准 SSE（text/event-stream，逐块 data: {...}）
 *   - 有些本地推理服务会忽略 stream:true 直接返回完整 JSON —— 也能兜住
 */

const DEFAULT_TIMEOUT_MS = 120000;

class LLMError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'LLMError';
    this.status = status;
    this.body = body;
  }
}

/**
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.apiKey]
 * @param {string} opts.model
 * @param {Array}  opts.messages
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {AbortSignal} [opts.signal]
 * @param {(delta: string, full: string) => void} [opts.onDelta]
 * @returns {Promise<{ content: string, usage: object|null, finishReason: string|null }>}
 */
async function streamChat(opts) {
  const {
    url, apiKey, model, messages,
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
    if (ctrl.signal.aborted && signal && signal.aborted) throw err;
    throw new LLMError(`无法连接 LLM 服务：${err.message}`, {});
  }

  if (!resp.ok) {
    clearTimeout(timer);
    const text = await resp.text().catch(() => '');
    throw new LLMError(
      `LLM 返回 ${resp.status}${text ? '：' + text.slice(0, 300) : ''}`,
      { status: resp.status, body: text }
    );
  }

  const contentType = resp.headers.get('content-type') || '';

  // ---- 情况 A：服务端忽略了 stream，直接给完整 JSON ----
  if (contentType.includes('application/json')) {
    clearTimeout(timer);
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || '';
    if (content && onDelta) onDelta(content, content);
    return {
      content,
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

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // 按行切，最后一段可能不完整，留在 buffer 里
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
          continue; // 半个 JSON，跳过
        }

        if (json.usage) usage = json.usage;

        const choice = json.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta?.content;
        if (delta) {
          content += delta;
          if (onDelta) onDelta(delta, content);
        }
      }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  return { content, usage, finishReason };
}

module.exports = { streamChat, LLMError };
