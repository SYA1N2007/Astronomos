'use strict';

/**
 * Anthropic Messages API。
 *
 * 和 OpenAI 的几个关键差异：
 *   - system 消息单独放 `system` 字段，不在 messages 数组里
 *   - tool 定义用 input_schema（JSON Schema 本体）
 *   - tool 结果作为 user 消息里的 tool_result content block
 *   - SSE 有 event: 行，工具参数是 input_json_delta 分片
 */

function convertMessages(messages) {
  let system = '';
  const out = [];

  for (const m of messages || []) {
    if (m.role === 'system') {
      system += (system ? '\n\n' : '') + String(m.content || '');
      continue;
    }
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.toolCallId || '',
          content: String(m.content || ''),
        }],
      });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: tc.arguments || {},
        });
      }
      out.push({ role: 'assistant', content });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' });
  }

  return { system, messages: out };
}

function buildRequest({
  url, apiKey, model, messages, tools, toolChoice,
  temperature = 0.7, maxTokens = 2048, headers = {},
}) {
  const converted = convertMessages(messages);
  const body = {
    model,
    max_tokens: maxTokens,
    temperature,
    stream: true,
  };
  if (converted.system) body.system = converted.system;
  body.messages = converted.messages;

  if (Array.isArray(tools) && tools.length) {
    body.tools = tools.map((t) => {
      const fn = t.function || t;
      return {
        name: fn.name,
        description: fn.description || '',
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    });
    if (toolChoice === 'none') body.tool_choice = { type: 'none' };
    else if (toolChoice && toolChoice !== 'auto' && typeof toolChoice === 'object') body.tool_choice = toolChoice;
    else body.tool_choice = { type: 'auto' };
  }

  const h = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
    ...headers,
  };
  if (apiKey) h['x-api-key'] = apiKey;
  return { url, headers: h, body };
}

function toolCallsFromContent(content) {
  const out = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block.type !== 'tool_use') continue;
    let args = {};
    try { args = block.input && typeof block.input === 'object' ? block.input : JSON.parse(block.input || '{}'); }
    catch { args = {}; }
    out.push({ id: block.id, name: block.name, arguments: args });
  }
  return out;
}

function parseJson(data, emit, emitReasoning) {
  const blocks = Array.isArray(data.content) ? data.content : [];
  const content = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
  // 开启 extended thinking 时，思考内容在 type=thinking 的 block 里
  const reasoning = blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking || '').join('');
  if (content && emit) emit(content);
  if (reasoning && emitReasoning) emitReasoning(reasoning);
  return {
    content,
    reasoning,
    toolCalls: toolCallsFromContent(blocks),
    usage: data.usage || null,
    finishReason: data.stop_reason || null,
  };
}

function createParser(emit, emitReasoning) {
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  const toolAcc = [];

  return {
    onEvent(json, eventName) {
      const type = eventName || json.type;
      if (type === 'message_start' && json.message?.usage) {
        usage = json.message.usage;
      }
      if (type === 'content_block_start') {
        const block = json.content_block || {};
        if (block.type === 'thinking' && block.thinking) {
          reasoning += block.thinking;
          if (emitReasoning) emitReasoning(block.thinking);
        }
        if (block.type === 'tool_use') {
          // Anthropic 在 start 事件里通常给空 input {}，真正的参数随后由
          // input_json_delta 分片送达。把空对象序列化成 "{}" 会和后续分片
          // 拼成 "{}{...}"，导致 JSON 解析失败。
          const input = block.input && Object.keys(block.input).length
            ? JSON.stringify(block.input)
            : '';
          toolAcc[json.index || 0] = {
            id: block.id || '',
            name: block.name || '',
            arguments: input,
          };
        }
      }
      if (type === 'content_block_delta') {
        const delta = json.delta || {};
        if (delta.type === 'thinking_delta' && delta.thinking) {
          reasoning += delta.thinking;
          if (emitReasoning) emitReasoning(delta.thinking);
        }
        if (delta.type === 'text_delta' && delta.text) {
          content += delta.text;
          if (emit) emit(delta.text);
        }
        if (delta.type === 'input_json_delta' && delta.partial_json) {
          const idx = json.index || 0;
          if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', arguments: '' };
          toolAcc[idx].arguments += delta.partial_json;
        }
      }
      if (type === 'message_delta') {
        if (json.usage) usage = { ...(usage || {}), ...json.usage };
        if (json.delta?.stop_reason) finishReason = json.delta.stop_reason;
      }
    },
    finish() {
      const calls = toolAcc.filter((t) => t && t.name).map((t) => {
        let args = {};
        try { args = JSON.parse(t.arguments || '{}'); } catch { args = { __raw: t.arguments }; }
        return { id: t.id, name: t.name, arguments: args };
      });
      return { content, reasoning, toolCalls: calls, usage, finishReason };
    },
  };
}

module.exports = { name: 'anthropic', buildRequest, parseJson, createParser };
