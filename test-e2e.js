'use strict';

/**
 * 端到端冒烟测试：起一个本地假 LLM，跑完整的 CLI 流程。
 * 验证：SSE 流式接收 → 工具调用被剥离执行 → 结果回灌 → 最终回答。
 *
 * 运行：node test-e2e.js
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const tmpDataDir = path.join(os.tmpdir(), `astronomos-e2e-${process.pid}`);

const TOOL_RESPONSE = 'TOOL: exec_command\nPARAMS: {"command":"node","args":["-e","console.log(42)"]}';
const FINAL_RESPONSE = '执行完成，结果是 **42**。\n\n验证通过。';

function sse(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunks = text.match(/[\s\S]{1,7}/g) || [];
  let i = 0;
  const timer = setInterval(() => {
    if (i >= chunks.length) {
      clearInterval(timer);
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const payload = JSON.stringify({ choices: [{ delta: { content: chunks[i++] } }] });
    res.write(`data: ${payload}\n\n`);
  }, 2);
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    const sawToolResult = (parsed.messages || []).some(
      (m) => String(m.content || '').includes('[TOOL RESULT')
    );
    sse(res, sawToolResult ? FINAL_RESPONSE : TOOL_RESPONSE);
  });
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const cliPath = path.join(__dirname, 'src', 'cli.js');

  const child = spawn(process.execPath, [cliPath, '--plain', '--theme', 'dark'], {
    cwd: __dirname,
    env: {
      ...process.env,
      LLM_URL: `http://127.0.0.1:${port}/v1/chat/completions`,
      LLM_MODEL: 'mock-model',
      AGENT_DATA_DIR: tmpDataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });

  child.stdin.end('跑一下测试\n');

  const timer = setTimeout(() => {
    child.kill();
    server.close();
    console.error('超时。输出：\n' + out + '\n错误：\n' + err);
    process.exit(1);
  }, 15000);

  child.on('exit', () => {
    clearTimeout(timer);
    server.close();
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }

    try {
      assert.ok(out.includes('exec_command'), '应该显示工具名');
      assert.ok(out.includes('42'), '工具输出应该回灌');
      assert.ok(out.includes('验证通过'), '应该显示最终回答');
      assert.ok(!out.includes('TOOL:'), '工具协议不应泄漏到界面');
      console.log('  ✓ SSE 流式 + 工具调用 + 结果回灌 + 最终回答');
      console.log('\n--- CLI 输出 ---\n' + out);
    } catch (e) {
      console.error('  ✗ ' + e.message);
      console.error(out);
      console.error(err);
      process.exitCode = 1;
    }
  });
});
