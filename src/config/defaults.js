'use strict';

/**
 * 配置。全部从环境变量读取，保持与原版兼容。
 * 新增的 UI_* 变量是可选的，不设也能跑。
 */

const config = {
  // OpenAI-compatible endpoint
  llmUrl: process.env.LLM_URL || 'http://localhost:11434/v1/chat/completions',
  llmApiKey: process.env.LLM_API_KEY || '',
  model: process.env.LLM_MODEL || 'qwen2.5:7b',
  temperature: Number(process.env.LLM_TEMPERATURE) || 0.7,
  maxTokens: Number(process.env.LLM_MAX_TOKENS) || 2048,

  // Agent 行为
  maxIterations: Number(process.env.AGENT_MAX_ITERATIONS) || 20,
  toolExecutionTimeoutMs: Number(process.env.AGENT_TOOL_TIMEOUT) || 30000,

  // 原生 function calling。设 AGENT_NATIVE_TOOLS=0 可强制走文本协议
  enableNativeTools: process.env.AGENT_NATIVE_TOOLS !== '0',

  // 上下文预算（token）。超阈值时压缩历史，而不是直接截断
  maxContextTokens: Number(process.env.AGENT_MAX_CONTEXT_TOKENS) || 32000,
  compactThreshold: Number(process.env.AGENT_COMPACT_THRESHOLD) || 0.75,
  compactKeepRecent: Number(process.env.AGENT_COMPACT_KEEP) || 6,

  // 记忆持久化目录
  memoryDir: process.env.AGENT_DATA_DIR || './data',

  // UI
  ui: {
    theme: process.env.AGENT_THEME || 'dark',
    title: process.env.AGENT_TITLE || 'astronomos',
  },
};

module.exports = config;
