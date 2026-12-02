'use strict';

// MCP client over stdio (JSON-RPC 2.0). No external dependencies.
// Spawns a child process, speaks JSON-RPC on its stdin/stdout.

const { spawn } = require('child_process');
const readline = require('readline');

/**
 * Connect to one MCP server.
 * @param {object} opts
 * @param {string} opts.command       - Executable to spawn (e.g. "npx")
 * @param {string[]} opts.args        - Arguments (e.g. ["@modelcontextprotocol/server-git"])
 * @param {object} [opts.env]         - Extra env vars for the child
 * @param {number} [opts.timeoutMs]   - Per-request timeout (default 30000)
 * @param {number} [opts.idleTimeout] - Kill server after this many ms idle (default 300000)
 */
class MCPClient {
  constructor(opts) {
    this.command = opts.command;
    this.args = opts.args || [];
    this.env = { ...process.env, ...(opts.env || {}) };
    this.timeoutMs = opts.timeoutMs || 30000;
    this.idleTimeout = opts.idleTimeout || 300000;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();   // id -> { resolve, reject, timer }
    this.ready = false;
    this.tools = [];
    this._idleTimer = null;
    this._closed = false;
  }

  /** Connect: spawn, initialize, list tools. Resolves when ready. */
  async connect() {
    if (this.ready) return this.tools;
    if (this._closed) throw new Error('MCP client is closed');

    this.proc = spawn(this.command, this.args, {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this._setupStdout();
    this._setupStderr();

    // Initialize
    const initResult = await this._request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'astronomos', version: '1.0.0' },
    });

    // Send initialized notification (no response expected)
    this._notify('notifications/initialized');

    // List tools
    const listResult = await this._request('tools/list', {});
    this.tools = (listResult.tools || []).map((t) => ({
      name: t.name,
      description: t.description || '',
      schema: t.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
      _mcpClient: this,
    }));

    this.ready = true;
    this._resetIdleTimer();
    return this.tools;
  }

  /** Call an MCP tool. Returns { ok, content, error }. */
  async callTool(name, args) {
    if (!this.ready) throw new Error('MCP server not connected');
    this._resetIdleTimer();

    const result = await this._request('tools/call', { name, arguments: args });
    // MCP tool result: { content: [{type:'text', text:'...'}], isError?: bool }
    const isError = result.isError === true;
    const text = (result.content || [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');

    return {
      ok: !isError,
      content: text,
      error: isError ? text : undefined,
      raw: result,
    };
  }

  /** Close the connection, kill the process. */
  async close() {
    this._closed = true;
    if (this._idleTimer) clearTimeout(this._idleTimer);
    if (this.proc) {
      this.proc.kill('SIGTERM');
      // Force kill after 2s if still alive
      setTimeout(() => {
        if (this.proc && !this.proc.killed) {
          this.proc.kill('SIGKILL');
        }
      }, 2000).unref();
    }
    // Reject all pending requests
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP server closed'));
    }
    this.pending.clear();
  }

  // ------------------------------------------------------------ internals

  _setupStdout() {
    const rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });
    rl.on('line', (line) => {
      this._onMessage(line);
    });
    rl.on('close', () => {
      this._onClose();
    });
  }

  _setupStderr() {
    this.proc.stderr.on('data', (buf) => {
      // Forward stderr to our stderr for debugging
      process.stderr.write(`[mcp:${this.command}] ${buf}`);
    });
  }

  _onMessage(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // ignore non-JSON lines
    }

    // Response to a request we sent
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);

      if (msg.error) {
        p.reject(new Error(msg.error.message || 'MCP error'));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // Notification from server (no id) — currently no handling needed
  }

  _onClose() {
    this.ready = false;
    this._closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP server process exited'));
    }
    this.pending.clear();
  }

  _request(method, params) {
    return new Promise((resolve, reject) => {
      if (this._closed || !this.proc) {
        reject(new Error('MCP client is closed'));
        return;
      }

      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.proc.stdin.write(msg);
    });
  }

  _notify(method, params) {
    if (this._closed || !this.proc) return;
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.proc.stdin.write(msg);
  }

  _resetIdleTimer() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this.close();
    }, this.idleTimeout);
    if (this._idleTimer.unref) this._idleTimer.unref();
  }
}

module.exports = { MCPClient };
