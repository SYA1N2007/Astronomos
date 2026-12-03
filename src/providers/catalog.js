'use strict';

/**
 * 内置模型提供商目录。
 *
 * 只存「已知端点 + 协议 + 常见模型」，不存密钥。用户添加内置 provider 时
 * 只需要填 API key（或写 env:VAR 引用），比从零填 URL 省事。
 *
 * 协议值：
 *   openai-chat   OpenAI Chat Completions（含所有兼容网关）
 *   anthropic     Anthropic Messages API
 *   gemini        Google Gemini generateContent
 */

const CATALOG = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-chat',
    url: 'https://api.deepseek.com/v1/chat/completions',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai-chat',
    url: 'https://api.openai.com/v1/chat/completions',
    keyEnv: 'OPENAI_API_KEY',
    models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o3-mini'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    protocol: 'anthropic',
    url: 'https://api.anthropic.com/v1/messages',
    keyEnv: 'ANTHROPIC_API_KEY',
    models: ['claude-sonnet-4-5', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    protocol: 'openai-chat',
    url: 'https://api.moonshot.cn/v1/chat/completions',
    keyEnv: 'MOONSHOT_API_KEY',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
  },
  {
    id: 'groq',
    name: 'Groq',
    protocol: 'openai-chat',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    keyEnv: 'GROQ_API_KEY',
    models: ['llama-3.3-70b-versatile', 'mixtral-8x7b-32768'],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    protocol: 'openai-chat',
    url: 'https://api.mistral.ai/v1/chat/completions',
    keyEnv: 'MISTRAL_API_KEY',
    models: ['mistral-large-latest', 'mistral-small-latest'],
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    protocol: 'openai-chat',
    url: 'https://api.siliconflow.cn/v1/chat/completions',
    keyEnv: 'SILICONFLOW_API_KEY',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    protocol: 'openai-chat',
    url: 'https://api.minimax.chat/v1/chat/completions',
    keyEnv: 'MINIMAX_API_KEY',
    models: ['MiniMax-Text-01', 'abab6.5s-chat'],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta',
    keyEnv: 'GEMINI_API_KEY',
    models: ['gemini-2.0-flash', 'gemini-1.5-pro'],
  },
  {
    id: 'ollama-local',
    name: 'Ollama (local)',
    protocol: 'openai-chat',
    url: 'http://localhost:11434/v1/chat/completions',
    keyEnv: '',
    models: ['qwen2.5:7b', 'llama3.2', 'deepseek-r1'],
  },
  {
    id: 'lmstudio-local',
    name: 'LM Studio (local)',
    protocol: 'openai-chat',
    url: 'http://localhost:1234/v1/chat/completions',
    keyEnv: '',
    models: [],
  },
];

const PROTOCOLS = ['openai-chat', 'anthropic', 'gemini'];

function getCatalogEntry(id) {
  return CATALOG.find((p) => p.id === id) || null;
}

/** 从内置目录里挑一个，返回可直接保存的 provider 配置（不含密钥） */
function fromCatalog(id, overrides = {}) {
  const entry = getCatalogEntry(id);
  if (!entry) throw new Error(`内置目录里没有：${id}`);
  return {
    id: entry.id,
    name: entry.name,
    protocol: entry.protocol,
    url: entry.url,
    keyEnv: entry.keyEnv || '',
    key: '',
    headers: {},
    models: [...entry.models],
    ...overrides,
  };
}

module.exports = { CATALOG, PROTOCOLS, getCatalogEntry, fromCatalog };
