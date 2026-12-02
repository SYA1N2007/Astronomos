const config = {
  // OpenAI-compatible endpoint — works with OpenAI, DeepSeek, Moonshot, Azure OpenAI, LM Studio, Ollama, vLLM, etc.
  llmUrl: process.env.LLM_URL || 'http://localhost:11434/v1/chat/completions',
  llmApiKey: process.env.LLM_API_KEY || '',

  // Model name (passed per-request, override via env or API)
  model: process.env.LLM_MODEL || 'qwen2.5:7b',
  temperature: 0.7,
  maxTokens: 2048,

  // Memory
  memoryDir: './data',

  // Agent behavior
  maxIterations: 20,
  maxContextMessages: 50,
  toolExecutionTimeoutMs: 30000
};

module.exports = config;