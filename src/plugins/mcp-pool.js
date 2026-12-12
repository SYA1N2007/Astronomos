'use strict';

/**
 * MCP 连接池。
 *
 * 之前每个 Agent 实例都会在构造时把 mcp.json 里的每个 server 各 spawn 一次，
 * 而 GUI 启动时会给磁盘上每个会话都建一个 Agent —— 10 个会话 × 2 个 server
 * 就是 20 个进程，纯属浪费。
 *
 * 这里按「server 配置」做全局共享：同样的 command/args/env 只连一次，
 * 多个 Agent 共用同一个 client；引用计数归零才真正关闭。
 */

const { MCPClient } = require('./mcp');

/** 同一份配置生成的 key 必须稳定，所以字段顺序固定、缺省值补齐 */
function keyOf(srv) {
  // env 的键顺序不该影响身份，排一下序，否则同样的 server 会被当成两个
  const env = srv.env && typeof srv.env === 'object'
    ? Object.keys(srv.env).sort().map((k) => [k, String(srv.env[k])])
    : [];
  return JSON.stringify([
    String(srv.command || ''),
    Array.isArray(srv.args) ? srv.args.map(String) : [],
    env,
  ]);
}

const entries = new Map();   // key -> { client, refs, ready }

/**
 * 取一个已连接的 client。同一份配置重复调用只会 spawn 一次。
 * @returns {Promise<{key:string, client:object, tools:Array}>}
 */
async function acquire(srv) {
  const key = keyOf(srv);
  let entry = entries.get(key);

  if (!entry) {
    const client = new MCPClient({
      command: srv.command,
      args: srv.args || [],
      env: srv.env,
      timeoutMs: srv.timeoutMs || 30000,
    });
    entry = { client, refs: 0, ready: null };
    entry.ready = client.connect();
    entries.set(key, entry);
    // 连不上就别赖在池里，也别把 spawn 出来的子进程留在后台。
    // 不 close 的话每次重试都会多一个僵死的 server + readline 监听。
    entry.ready.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
      client.close().catch(() => {});
    });
  }

  await entry.ready;
  entry.refs += 1;
  return { key, client: entry.client, tools: entry.client.tools || [] };
}

/** 引用计数减一，归零时关闭并移出池子 */
function release(key) {
  const entry = entries.get(key);
  if (!entry) return false;
  entry.refs -= 1;
  if (entry.refs > 0) return false;
  entries.delete(key);
  try { entry.client.close(); } catch { /* 关不掉也不该阻塞退出 */ }
  return true;
}

/** 退出时兜底：不管引用计数，全部关掉 */
async function closeAll() {
  const all = [...entries.values()];
  entries.clear();
  for (const e of all) {
    try { await e.client.close(); } catch { /* ignore */ }
  }
}

/** 调试用：当前池子里有几个连接、各自被多少会话引用 */
function stats() {
  return [...entries.entries()].map(([key, e]) => ({ key, refs: e.refs }));
}

module.exports = { acquire, release, closeAll, stats, keyOf };
