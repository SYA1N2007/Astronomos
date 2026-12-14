'use strict';

/**
 * 子代理管理器 —— 一个会话一个实例。
 *
 * 父 Agent 通过 spawn_agent 工具把独立子任务派给子 Agent。子 Agent 不递归，
 * 它们共用工作区和模型配置，但各自有独立的 history / 快照 / memoryDir / 事件。
 *
 * 这个管理器只做三件事：
 *   1. 限额与生命周期（并发数、总数、取消、清理）
 *   2. 把子 Agent 的事件压成一份可展示的状态（给 GUI 用）
 *   3. 把最终结果作为工具返回值交给父 Agent 继续推理
 *
 * 事件（main.js 会按 sessionId 转发给 renderer）：
 *   'spawn'   { id, label, task, status }
 *   'update'  { ...summary }
 *   'done'    { ...summary }
 */
const { EventEmitter } = require('events');
const { MessageQueue } = require('./message-queue');

class SubAgentManager extends EventEmitter {
  constructor({ sessionId, factory, maxConcurrent = 4, maxTotal = 24 } = {}) {
    super();
    this.sessionId = sessionId;
    this.factory = factory;
    this.maxConcurrent = maxConcurrent;
    this.maxTotal = maxTotal;
    this.seq = 0;
    this.entries = [];
    this.closed = false;
    // 流式增量每秒可能几十条，面板不需要这么密。按 id 合并后 80ms  flush 一次，
    // 每个子代理都能保住自己的最新状态，不会互相覆盖。
    this._pending = new Map();
    this._updateTimer = null;
    this._lastUpdateAt = 0;
  }

  /** 合并高频事件，避免把整条 IPC 通道和侧栏 DOM 刷爆 */
  _emitUpdate(entry) {
    // closeAll 之后迟到的 thinking/tool:end 不该再重建定时器
    if (this.closed) return;
    this._pending.set(entry.id, entry);
    if (this._updateTimer) return;
    const wait = Math.max(0, 80 - (Date.now() - this._lastUpdateAt));
    this._updateTimer = setTimeout(() => {
      this._updateTimer = null;
      this._lastUpdateAt = Date.now();
      const pending = [...this._pending.values()];
      this._pending.clear();
      for (const e of pending) this.emit('update', this.summary(e));
    }, wait);
  }

  /** 只给展示层看的摘要，不暴露 Agent 实例 */
  summary(e) {
    return {
      id: e.id,
      label: e.label,
      task: e.task,
      status: e.status,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      result: e.result || '',
      error: e.error || '',
      steps: e.steps.slice(-12),
      stepCount: e.steps.length,
      progress: e.progress || '',
      turnId: e.turnId || '',
      turnLabel: e.turnLabel || '',
    };
  }

  list() { return this.entries.map((e) => this.summary(e)); }

  get(id) { return this.entries.find((e) => e.id === id) || null; }

  runningCount() {
    return this.entries.filter((e) => e.status === 'running').length;
  }

  _findStep(e, name, id) {
    // 同一轮里可能并发两个同名工具（比如两条 exec_command）。
    // 只按名字找会把结果记到另一条上：失败的那个看起来成功。
    if (id != null) {
      const byId = e.steps.find((s) => s.id === id && s.status === 'running');
      if (byId) return byId;
    }
    for (let i = e.steps.length - 1; i >= 0; i--) {
      if (e.steps[i].kind === 'tool' && e.steps[i].name === name && e.steps[i].status === 'running') {
        return e.steps[i];
      }
    }
    return null;
  }

  _pushStep(e, step) {
    e.steps.push(step);
    if (e.steps.length > 40) e.steps.splice(0, e.steps.length - 40);
    this._emitUpdate(e);
  }

  _bind(entry, agent) {
    agent.on('thinking', (p) => {
      entry.progress = String(p?.text || '').slice(0, 160);
      this._emitUpdate(entry);
    });
    agent.on('tool:start', (p) => {
      this._pushStep(entry, {
        kind: 'tool',
        id: p?.id,
        name: p?.name || 'tool',
        status: 'running',
        text: compactArgs(p?.args),
      });
    });
    agent.on('tool:end', (p) => {
      const step = this._findStep(entry, p?.name, p?.id);
      if (step) {
        step.status = p?.ok === false ? 'error' : 'ok';
        step.duration = p?.duration ?? 0;
        this._emitUpdate(entry);
      }
    });
    agent.on('assistant:delta', (p) => {
      entry.progress = String(p?.text || '').slice(0, 160);
      this._emitUpdate(entry);
    });
    agent.on('error', (p) => {
      entry.error = String(p?.message || '未知错误');
    });
  }

  /** run() 正常返回不等于成功：取消和迭代上限也要如实记下来 */
  _applyResult(entry, result, err) {
    if (err) {
      entry.error = String(err?.message || err);
      entry.status = entry.error === 'aborted' ? 'aborted' : 'error';
      return;
    }
    entry.result = String(result?.text || '').trim();
    const reason = result?.reason || 'completed';
    if (reason === 'aborted' || entry.abortRequested) {
      entry.status = 'aborted';
    } else if (reason === 'error') {
      entry.status = 'error';
      if (!entry.error) entry.error = '子代理执行出错';
    } else if (reason === 'max_iterations') {
      entry.status = 'error';
      if (!entry.error) entry.error = '达到最大迭代次数，任务可能未完成';
    } else {
      entry.status = 'done';
    }
  }

  /** 一条子代理任务结束：发事件，然后按顺序消费排队的后续消息 */
  async _finishTurn(entry) {
    entry.endedAt = Date.now();
    entry.running = false;
    this._pending.delete(entry.id);
    this.emit('done', this.summary(entry));
    await this._drain(entry);
  }

  async _drain(entry) {
    if (this.closed) return;
    while (!entry.running && entry.queue.size() > 0) {
      const job = entry.queue.shift();
      await this._followUpTurn(entry, job.text);
    }
  }

  /** 给已经存在的子代理追加一轮；运行中的请求会先排队 */
  async _followUpTurn(entry, text) {
    if (!entry.agent) return;
    entry.running = true;
    entry.status = 'running';
    entry.startedAt = Date.now();
    entry.endedAt = null;
    entry.result = '';
    entry.error = '';
    entry.abortRequested = false;
    this._emitUpdate(entry);
    try {
      const result = await entry.agent.run(text);
      this._applyResult(entry, result);
    } catch (err) {
      this._applyResult(entry, null, err);
    } finally {
      await this._finishTurn(entry);
    }
  }

  /**
   * 给子代理发后续消息。
   * @returns {{ok:boolean,id:string,queued:boolean,status:string,error?:string}}
   */
  message(id, text) {
    const entry = this.get(id);
    if (!entry || !entry.agent) return { ok: false, error: '子代理不存在' };
    const value = String(text || '').trim();
    if (!value) return { ok: false, error: '消息不能为空' };
    if (entry.running || entry.status === 'running') {
      const q = entry.queue.enqueue(value);
      this._emitUpdate(entry);
      return { ok: true, id, queued: true, position: q.position, status: 'running' };
    }
    this._followUpTurn(entry, value).catch(() => {});
    return { ok: true, id, queued: false, status: 'running' };
  }

  listForModel() {
    return this.entries.map((e) => ({
      id: e.id,
      label: e.label,
      status: e.status,
      progress: e.progress || '',
      queued: e.queue.size(),
    }));
  }

  /**
   * 派一个子任务。
   * @param {{task:string, label?:string}} params
   * @param {AbortSignal} [parentSignal] 父 Agent 被取消时连带取消子代理
   */
  async spawn(params = {}, parentSignal, turn) {
    const task = String(params.task || '').trim();
    if (!task) return { ok: false, error: '子代理需要一个明确的任务描述' };
    if (this.runningCount() >= this.maxConcurrent) {
      return {
        ok: false,
        retryable: true,
        error: `同时运行的子代理已达上限（${this.maxConcurrent}）。等现有子代理完成后再试。`,
      };
    }

    // 总数满了就淘汰最早已完成的一条，而不是永久拒绝新任务
    if (this.entries.length >= this.maxTotal) {
      const idx = this.entries.findIndex((e) => e.status !== 'running');
      if (idx >= 0) {
        const [removed] = this.entries.splice(idx, 1);
        // 已从池子里移除的 agent 也要归还 MCP 连接，否则是静默泄漏
        Promise.resolve(removed.agent?.closeMCP?.()).catch(() => {});
        removed.agent = null;
        // 不通知的话界面上会永远留着这条已经被淘汰的卡片
        this.emit('removed', { id: removed.id });
      } else return { ok: false, error: `子代理已达上限（${this.maxTotal}）` };
    }

    const id = `s${++this.seq}`;
    const label = String(params.label || task).replace(/\s+/g, ' ').slice(0, 26);
    const entry = {
      id,
      label,
      task,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      result: '',
      error: '',
      steps: [],
      progress: '',
      queue: new MessageQueue(),
      running: true,
      agent: null,
      // 轮次信息来自父 Agent 当前这条用户消息；没有就留空，
      // 界面会退化为按日期分组（兼容旧会话和测试里的直接调用）。
      turnId: String(turn?.id || ''),
      turnLabel: String(turn?.label || ''),
    };
    this.entries.push(entry);
    this.emit('spawn', this.summary(entry));

    const onParentAbort = () => {
      entry.abortRequested = true;
      entry.agent?.abort();
    };
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      // factory 由 main.js 注入，负责按父会话的配置造一个子 Agent
      const agent = await this.factory({
        sessionId: `${this.sessionId}:sub-${id}`,
        id,
        task,
        seedFromParent: !!params.seedFromParent,
      });
      entry.agent = agent;
      // factory 还没返回时就收到取消请求的情况
      if (parentSignal?.aborted || entry.abortRequested) agent.abort();
      this._bind(entry, agent);

      const result = await agent.run(task);
      this._applyResult(entry, result);
    } catch (err) {
      this._applyResult(entry, null, err);
    } finally {
      parentSignal?.removeEventListener?.('abort', onParentAbort);
      await this._finishTurn(entry);
    }

    return {
      ok: entry.status === 'done',
      id,
      status: entry.status,
      label: entry.label,
      result: entry.result,
      error: entry.error,
      durationMs: entry.endedAt - entry.startedAt,
    };
  }

  /**
   * 取消单个子代理。返回是否真的发出了取消。
   * 和 abortAll 一样要留 abortRequested：factory 还没返回时 e.agent 是空的，
   * 只调 e.agent?.abort() 会静默丢掉这次取消，子代理照样跑完。
   */
  abort(id) {
    const e = this.entries.find((x) => x.id === id);
    if (!e || e.status !== 'running') return false;
    e.abortRequested = true;
    e.agent?.abort();
    return true;
  }

  abortAll() {
    for (const e of this.entries) {
      if (e.status !== 'running') continue;
      // factory 可能还没返回，此时 e.agent 为空；留个标记让它返回后立刻 abort
      e.abortRequested = true;
      e.agent?.abort();
    }
  }

  async closeAll() {
    this.closed = true;
    this.abortAll();
    if (this._updateTimer) {
      clearTimeout(this._updateTimer);
      this._updateTimer = null;
    }
    this._pending.clear();
    for (const e of this.entries) {
      try { await e.agent?.closeMCP?.(); } catch { /* ignore */ }
      e.agent = null;
    }
  }
}

function compactArgs(args) {
  if (!args || typeof args !== 'object') return String(args || '').slice(0, 50);
  const v = args.path || args.pattern || args.dir || args.command || JSON.stringify(args);
  return String(v).slice(0, 60);
}

/** 给 history-seeded 子代理用的紧凑副本：只要文本对话，去掉工具噪音 */
function seedHistory(history, limit = 40) {
  return (Array.isArray(history) ? history : [])
    .filter((m) => m
      && (m.role === 'user' || m.role === 'assistant')
      && typeof m.content === 'string'
      && m.content.trim())
    .slice(-limit)
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 8000) }));
}

module.exports = { SubAgentManager, seedHistory };
