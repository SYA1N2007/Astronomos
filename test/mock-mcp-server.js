'use strict';

// Minimal MCP server for testing. Responds to initialize, tools/list, tools/call.
// Usage: node mock-mcp-server.js

const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === 'initialize') {
    const resp = {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock', version: '1.0.0' },
      },
    };
    process.stdout.write(JSON.stringify(resp) + '\n');
    return;
  }

  if (msg.method === 'notifications/initialized') {
    // No response
    return;
  }

  if (msg.method === 'tools/list') {
    const resp = {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo',
            description: 'Echo text back',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
          {
            name: 'add',
            description: 'Add two numbers',
            inputSchema: {
              type: 'object',
              properties: {
                a: { type: 'number' },
                b: { type: 'number' },
              },
              required: ['a', 'b'],
            },
          },
        ],
      },
    };
    process.stdout.write(JSON.stringify(resp) + '\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    let result;
    if (name === 'echo') {
      result = { content: [{ type: 'text', text: args.text || '' }] };
    } else if (name === 'add') {
      const sum = (args.a || 0) + (args.b || 0);
      result = { content: [{ type: 'text', text: String(sum) }] };
    } else {
      result = { content: [{ type: 'text', text: 'unknown tool' }], isError: true };
    }
    const resp = { jsonrpc: '2.0', id: msg.id, result };
    process.stdout.write(JSON.stringify(resp) + '\n');
    return;
  }
});

rl.on('close', () => { process.exit(0); });
