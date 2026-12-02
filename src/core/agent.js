const readline = require('readline');

const config = require('../config/defaults');
const { MemoryManager } = require('../memory/memory');
const { ToolRegistry } = require('../tools/registry');
const SYSTEM_PROMPT = require('./system-prompt');

// ---- Agent State ----
const memory = new MemoryManager(config.memoryDir || './data');
const tools = new ToolRegistry();
const conversationHistory = [];

// 工具统一由 ToolRegistry 提供（含路径沙箱、命令白名单、无 shell 执行）。
// 不要再在这里 registerTool 同名工具 —— 那会覆盖掉加固实现。

// ---- Agent Loop ----

async function agentLoop(userInput) {
  conversationHistory.push({ role: 'user', content: userInput });

  const maxIterations = config.maxIterations || 20;
  let iteration = 0;

  while (iteration < maxIterations) {
    iteration++;

    // Build messages for LLM
    const messages = buildMessages();

    // Call LLM
    const response = await callLLM(messages);
    if (!response.content) {
      console.log('\n[Agent] No response from LLM.');
      break;
    }

    // Check if LLM wants to use tools
    const toolCalls = parseToolCalls(response);

    if (toolCalls.length === 0) {
      // No tool calls — LLM is done, print final response
      console.log('\n' + response.content);
      conversationHistory.push({ role: 'assistant', content: response.content });
      break;
    }

    // Execute tool calls
    console.log(`\n[Agent] Iteration ${iteration}: executing ${toolCalls.length} tool call(s)...`);
    for (const call of toolCalls) {
      console.log(`  → ${call.name}(${JSON.stringify(call.params).slice(0, 100)})`);
      const result = await tools.execute(call.name, call.params);
      const resultStr = JSON.stringify(result).slice(0, 500);
      console.log(`    ✓ ${result.ok ? 'OK' : 'ERR'}: ${resultStr.slice(0, 200)}`);

      // Feed result back to LLM
      conversationHistory.push({
        role: 'tool',
        content: resultStr,
        toolName: call.name
      });
    }
  }

  if (iteration >= maxIterations) {
    console.log(`\n[Agent] Reached max iterations (${maxIterations}). Task may be incomplete.`);
  }

  // Save conversation
  memory.saveConversation(conversationHistory);
}

function buildMessages() {
  const msgs = [{ role: 'system', content: SYSTEM_PROMPT }];

  // Include conversation history (excluding system message)
  for (const m of conversationHistory) {
    msgs.push({ role: m.role, content: m.content });
  }

  return msgs;
}

async function callLLM(messages) {
  const body = {
    model: config.model,
    messages,
    temperature: config.temperature,
    max_tokens: config.maxTokens
  };

  const headers = { 'Content-Type': 'application/json' };
  if (config.llmApiKey) headers['Authorization'] = `Bearer ${config.llmApiKey}`;

  try {
    const resp = await fetch(config.llmUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`LLM API error: ${resp.status} ${errText.slice(0, 200)}`);
    }

    const data = await resp.json();
    return { content: data.choices?.[0]?.message?.content || '', raw: data };
  } catch (err) {
    console.error('\n[Agent] LLM call failed:', err.message);
    return { content: '', raw: null };
  }
}

// ---- Tool Call Parsing ----
// LLM outputs tool calls in a structured format:
//   TOOL: tool_name
//   PARAMS: {json}
// Multiple tool calls can be separated by ---

function parseToolCalls(response) {
  const content = response.content || '';
  const calls = [];

  // Split by --- separator
  const blocks = content.split(/\n---\n/);

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed.startsWith('TOOL:')) continue;

    const lines = trimmed.split('\n');
    const toolLine = lines[0];
    const name = toolLine.replace(/^TOOL:\s*/, '').trim();

    // Find PARAMS line
    let params = {};
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('PARAMS:')) {
        const jsonStr = line.replace(/^PARAMS:\s*/, '').trim();
        try {
          params = JSON.parse(jsonStr);
        } catch (e) {
          params = { raw: jsonStr };
        }
        break;
      }
    }

    calls.push({ name, params });
  }

  return calls;
}

// ---- CLI ----

function startCLI() {
  console.log('');
  console.log('  PersonalAgent — uncensored autonomous agent');
  console.log('  Type your instruction. Agent will read, modify, execute, and verify.');
  console.log('  Type "exit" or "quit" to leave.');
  console.log('');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true
  });

  const prompt = () => {
    rl.question('> ', async (input) => {
      const trimmed = input.trim();
      if (!trimmed) {
        prompt();
        return;
      }
      if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit') {
        console.log('Goodbye.');
        rl.close();
        return;
      }

      // Reset for new task
      conversationHistory.length = 0;

      try {
        await agentLoop(trimmed);
      } catch (err) {
        console.error('\n[Agent] Error:', err.message);
      }

      prompt();
    });
  };

  prompt();
}

// ---- Startup ----

startCLI();