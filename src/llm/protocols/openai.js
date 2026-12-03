'use strict';

/** OpenAI Chat Completions —— 默认协议，兼容绝大多数网关 */

function buildRequest({
  url, apiKey, model, messages, tools, toolChoice,
  temperature = 0.7, maxTokens = 2048, headers = {},
}) {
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

  const h = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...headers,
  };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return { url, headers: h, body };
}

function parseJson(data, emit) {
  const message = data.choices?.[0]?.message || {};
  const content = message.content || '';
  if (content && emit) emit(content);

  const acc = [];
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      acc.push({ id: tc.id, name: tc.function?.name || '', arguments: tc.function?.arguments || '' });
    }
  }
  return {
    content,
    toolCalls: acc,
    usage: data.usage || null,
    finishReason: data.choices?.[0]?.finish_reason || null,
  };
}

function createParser(emit) {
  let content = '';
  let usage = null;
  let finishReason = null;
  const toolAcc = [];

  return {
    onEvent(json) {
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta || {};
      if (delta.content) {
        content += delta.content;
        if (emit) emit(delta.content);
      }
      if (delta.tool_calls) {
        for (const d of delta.tool_calls) {
          const idx = typeof d.index === 'number' ? d.index : toolAcc.length;
          if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', arguments: '' };
          const slot = toolAcc[idx];
          if (d.id) slot.id = d.id;
          if (d.function?.name) slot.name += d.function.name;
          if (d.function?.arguments) slot.arguments += d.function.arguments;
        }
      }
    },
    finish() {
      return { content, toolCalls: toolAcc.filter((t) => t && t.name), usage, finishReason };
    },
  };
}

module.exports = { name: 'openai-chat', buildRequest, parseJson, createParser };
