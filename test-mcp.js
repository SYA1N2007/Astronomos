'use strict';

// MCP client tests: node test-mcp.js

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const { MCPClient } = require('./src/plugins/mcp');
const { Agent } = require('./src/core/agent');
const os = require('os');

const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

const MOCK_SERVER = path.join(__dirname, 'test', 'mock-mcp-server.js');

async function main() {
  console.log('MCP Client');

  test('connect and list tools', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 5000,
    });
    const tools = await client.connect();
    assert.ok(tools.length >= 2, `expected >= 2 tools, got ${tools.length}`);
    assert.ok(tools.some((t) => t.name === 'echo'));
    assert.ok(tools.some((t) => t.name === 'add'));
    await client.close();
  });

  test('call echo tool', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 5000,
    });
    await client.connect();
    const result = await client.callTool('echo', { text: 'hello world' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.content, 'hello world');
    await client.close();
  });

  test('call add tool', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 5000,
    });
    await client.connect();
    const result = await client.callTool('add', { a: 3, b: 4 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.content, '7');
    await client.close();
  });

  test('call unknown tool returns isError', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 5000,
    });
    await client.connect();
    const result = await client.callTool('nonexistent', {});
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'unknown tool');
    await client.close();
  });

  test('double connect returns cached tools', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 5000,
    });
    const tools1 = await client.connect();
    const tools2 = await client.connect();
    assert.strictEqual(tools1, tools2, 'should return same array');
    await client.close();
  });

  test('close rejects pending requests', async () => {
    const client = new MCPClient({
      command: process.execPath,
      args: [MOCK_SERVER],
      timeoutMs: 50000, // long timeout
    });
    await client.connect();
    // Send a request, then close before it responds
    const p = client._request('tools/call', { name: 'echo', arguments: { text: 'x' } });
    await client.close();
    await assert.rejects(p, /closed/);
  });

  console.log('Agent MCP Integration');

  test('Agent loads MCP tools from config', async () => {
    const agent = new Agent({
      config: {
        llmUrl: 'http://127.0.0.1:1/v1',
        model: 'x',
        memoryDir: os.tmpdir(),
        enableNativeTools: true,
        workspaceRoot: os.tmpdir(),
        mcpServers: [
          { command: process.execPath, args: [MOCK_SERVER], timeoutMs: 5000 },
        ],
      },
    });
    // Wait for async _loadMCP to complete
    await new Promise((r) => setTimeout(r, 500));
    const toolNames = agent.tools.listTools();
    assert.ok(toolNames.includes('echo'), 'echo should be registered');
    assert.ok(toolNames.includes('add'), 'add should be registered');
    const schemaNames = agent.tools.getToolSchemas().map((s) => s.function.name);
    assert.ok(schemaNames.includes('echo'), 'MCP tool must be visible to the model via schema');
    assert.ok(schemaNames.includes('add'), 'MCP tool must be visible to the model via schema');
    await agent.closeMCP();
  });

  test('MCP tool execute returns result', async () => {
    const agent = new Agent({
      config: {
        llmUrl: 'http://127.0.0.1:1/v1',
        model: 'x',
        memoryDir: os.tmpdir(),
        enableNativeTools: true,
        workspaceRoot: os.tmpdir(),
        mcpServers: [
          { command: process.execPath, args: [MOCK_SERVER], timeoutMs: 5000 },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 500));

    const result = await agent.tools.execute('echo', { text: 'from agent' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.content, 'from agent');

    await agent.closeMCP();
  });

  // ----------------------------------------------------------------
  let pass = 0;
  let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); pass++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main();
