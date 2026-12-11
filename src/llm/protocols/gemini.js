'use strict';

/**
 * Google Gemini generateContent。
 *
 * 差异：
 *   - model 和 key 走 URL（.../models/<id>:streamGenerateContent?alt=sse&key=...）
 *   - role 用 user / model，不是 assistant
 *   - 工具声明在 tools[].functionDeclarations
 *   - 流式响应是 {candidates:[{content:{parts:[...]}}]} 的 JSON 分片
 */

function joinUrl(base, model, apiKey) {
  const root = String(base || '').replace(/\/+$/, '');
  let url = `${root}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  if (apiKey) url += `&key=${encodeURIComponent(apiKey)}`;
  return url;
}

function cleanSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const out = { ...schema };
  delete out.$schema;
  delete out.additionalProperties;
  return out;
}

function convertMessages(messages) {
  const contents = [];
  let system = '';

  for (const m of messages || []) {
    if (m.role === 'system') {
      system += (system ? '\n\n' : '') + String(m.content || '');
      continue;
    }
    if (m.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: m.toolName || 'tool',
            response: { result: String(m.content || '') },
          },
        }],
      });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments || {} } });
      }
      contents.push({ role: 'model', parts });
      continue;
    }
    contents.push({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }],
    });
  }
  return { system, contents };
}

function buildRequest({
  url, apiKey, model, messages, tools, toolChoice,
  temperature = 0.7, maxTokens = 2048, headers = {},
}) {
  const converted = convertMessages(messages);
  const body = {
    contents: converted.contents,
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
    },
  };
  if (converted.system) body.systemInstruction = { parts: [{ text: converted.system }] };

  if (Array.isArray(tools) && tools.length && toolChoice !== 'none') {
    body.tools = [{
      functionDeclarations: tools.map((t) => {
        const fn = t.function || t;
        return {
          name: fn.name,
          description: fn.description || '',
          parameters: cleanSchema(fn.parameters),
        };
      }),
    }];
  }

  const h = { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers };
  // Gemini 的 key 在 query string，不放 header
  return { url: joinUrl(url, model, apiKey), headers: h, body };
}

function parseParts(parts, emit, emitReasoning) {
  let content = '';
  let reasoning = '';
  const calls = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (part.text) {
      // Gemini 2.5 thinking 的片段带 thought:true，不能混进正文
      if (part.thought) {
        reasoning += part.text;
        if (emitReasoning) emitReasoning(part.text);
      } else {
        content += part.text;
        if (emit) emit(part.text);
      }
    }
    if (part.functionCall) {
      let args = {};
      try {
        args = part.functionCall.args && typeof part.functionCall.args === 'object'
          ? part.functionCall.args
          : JSON.parse(part.functionCall.args || '{}');
      } catch { args = {}; }
      calls.push({
        id: part.functionCall.id || `call_${calls.length}`,
        name: part.functionCall.name,
        arguments: args,
      });
    }
  }
  return { content, reasoning, calls };
}

function parseJson(data, emit, emitReasoning) {
  const candidate = data.candidates?.[0] || {};
  const parsed = parseParts(candidate.content?.parts, emit, emitReasoning);
  return {
    content: parsed.content,
    reasoning: parsed.reasoning,
    toolCalls: parsed.calls,
    usage: data.usageMetadata || null,
    finishReason: candidate.finishReason || null,
  };
}

function createParser(emit, emitReasoning) {
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  const calls = [];
  let seq = 0;

  return {
    onEvent(json) {
      if (json.usageMetadata) usage = json.usageMetadata;
      const candidate = json.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason) finishReason = candidate.finishReason;

      const parts = candidate.content?.parts || [];
      for (const part of parts) {
        if (part.text) {
          if (part.thought) {
            reasoning += part.text;
            if (emitReasoning) emitReasoning(part.text);
          } else {
            content += part.text;
            if (emit) emit(part.text);
          }
        }
        if (part.functionCall) {
          let args = {};
          try {
            args = part.functionCall.args && typeof part.functionCall.args === 'object'
              ? part.functionCall.args
              : JSON.parse(part.functionCall.args || '{}');
          } catch { args = {}; }
          calls.push({
            id: part.functionCall.id || `call_${seq++}`,
            name: part.functionCall.name,
            arguments: args,
          });
        }
      }
    },
    finish() {
      return { content, reasoning, toolCalls: calls, usage, finishReason };
    },
  };
}

module.exports = { name: 'gemini', buildRequest, parseJson, createParser };
