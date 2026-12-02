'use strict';

/**
 * 原生 function calling 端到端测试：node test-native-e2e.js
 *
 * 用本地假 LLM 返回 OpenAI 格式的流式 tool_calls，验证：
 *   SSE 分片 arguments → 拼成完整调用 → 执行工具 → 回灌 tool 消息 → 最终回答
 *
 * 同时验证降级路径：服务端返回 400 时自动切文本协议。
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const tmpDataDir = path.join(os.tmpdir(), `astronomos-native-${process.pid}`);

function sse(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let i = 0;
  const timer = setInterval(() => {
    if (i >= events.length) {
      clearInterval(timer);
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify(events[i++])}\n\n`);
  }, 2);
}

let rejectCount = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/reject-tools') {
    rejectCount++;
    if (rejectCount === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tools are not supported' } }));
      return;
    }
    // 第二次请求（降级后，不带 tools）正常响应
    req.url = '/v1/chat/completions';
  }

  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    const usedTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
    const sawToolResult = (parsed.messages || []).some((m) => m.role === 'tool');

    if (!usedTools) {
      // 降级路径：文本协议。第一次给工具调用，之后给最终回答
      const sawToolResult = (parsed.messages || []).some(
        (m) => String(m.content || '').includes('[TOOL RESULT')
      );
      if (sawToolResult) {
        sse(res, [{ choices: [{ delta: { content: '降级调用验证通过。' } }] }]);
      } else {
        sse(res, [
          { choices: [{ delta: { content: 'TOOL: exec_command\n' } }] },
          { choices: [{ delta: { content: 'PARAMS: {"command":"node","args":["-e","console.log(99)"]}' } }] },
        ]);
      }
      return;
    }

    if (sawToolResult) {
      sse(res, [{ choices: [{ delta: { content: '原生调用验证通过。' } }] }]);
      return;
    }

    // 原生 tool_calls：故意把 arguments 拆成多片
    const calls = [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'exec_com', arguments: '' } },
      { index: 0, function: { name: 'mand', arguments: '{"command":"node",' } },
      { index: 0, function: { arguments: '"args":["-e","console.log(99)"]}' } },
    ];
    sse(res, calls.map((c) => ({ choices: [{ delta: { tool_calls: [c] } }] })));
  });
});

function runCli(script, label) {
  return new Promise((resolve) => {
    const port = server.address().port;
    const child = spawn(process.execPath, [path.join(__dirname, 'src', 'cli.js'), '--plain'], {
      cwd: __dirname,
      env: {
        ...process.env,
        LLM_URL: `http://127.0.0.1:${port}${script}`,
        LLM_MODEL: 'mock-native',
        AGENT_DATA_DIR: tmpDataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });

    const timer = setTimeout(() => {
      child.kill();
      resolve({ out, err, label, timeout: true });
    }, 15000);

    child.on('exit', () => {
      clearTimeout(timer);
      resolve({ out, err, label, timeout: false });
    });

    child.stdin.end('跑个测试\n');
  });
}

server.listen(0, '127.0.0.1', async () => {
  try {
    const native = await runCli('/v1/chat/completions', 'native');
    console.log('=== 原生模式 ===');
    console.log(native.out);
    assert.ok(!native.timeout, '原生模式超时');
    assert.ok(native.out.includes('exec_command'), '应显示工具名（arguments 分片需正确拼接）');
    assert.ok(native.out.includes('99'), '工具输出应回灌');
    assert.ok(native.out.includes('原生调用验证通过'), '应有最终回答');
    assert.ok(!native.out.includes('tool_calls'), '协议不应泄漏到界面');

    const fallback = await runCli('/reject-tools', 'fallback');
    console.log('=== 降级模式 ===');
    console.log(fallback.out);
    assert.ok(!fallback.timeout, '降级模式超时');
    assert.ok(fallback.out.includes('99'), '降级后工具仍应执行');

    console.log('  ✓ 原生 tool_calls 分片拼接 + 工具执行 + 结果回灌');
    console.log('  ✓ 不支持 tools 时自动降级为文本协议');
  } catch (e) {
    console.error('  ✗ ' + e.message);
    process.exitCode = 1;
  } finally {
    server.close();
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
