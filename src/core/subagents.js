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

class SubAgentManager extends EventEmitter {
  constructor({ sessionId, factory, maxConcurrent = 4, maxTotal = 24 } = {}) {
    super();
    this.sessionId = sessionId;
    this.factory = factory;
    this.maxConcurrent = maxConcurrent;
    this.maxTotal = maxTotal;
    this.seq = 0;
    this.entries = [];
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
      progress: e.progress || '',
    };
  }

  list() { return this.entries.map((e) => this.summary(e)); }

  get(id) { return this.entries.find((e) => e.id === id) || null; }

  runningCount() {
    return this.entries.filter((e) => e.status === 'running').length;
  }

  _findStep(e, name) {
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
    this.emit('update', this.summary(e));
  }

  _bind(entry, agent) {
    agent.on('thinking', (p) => {
      entry.progress = String(p?.text || '').slice(0, 160);
      this.emit('update', this.summary(entry));
    });
    agent.on('tool:start', (p) => {
      this._pushStep(entry, {
        kind: 'tool',
        name: p?.name || 'tool',
        status: 'running',
        text: compactArgs(p?.args),
      });
    });
    agent.on('tool:end', (p) => {
      const step = this._findStep(entry, p?.name);
      if (step) {
        step.status = p?.ok === false ? 'error' : 'ok';
        step.duration = p?.duration ?? 0;
        this.emit('update', this.summary(entry));
      }
    });
    agent.on('assistant:delta', (p) => {
      entry.progress = String(p?.text || '').slice(0, 160);
      this.emit('update', this.summary(entry));
    });
    agent.on('error', (p) => {
      entry.error = String(p?.message || '未知错误');
    });
  }

  /**
   * 派一个子任务。
   * @param {{task:string, label?:string}} params
   * @param {AbortSignal} [parentSignal] 父 Agent 被取消时连带取消子代理
   */
  async spawn(params = {}, parentSignal) {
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
      if (idx >= 0) this.entries.splice(idx, 1);
      else return { ok: false, error: `子代理已达上限（${this.maxTotal}）` };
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
      agent: null,
    };
    this.entries.push(entry);
    this.emit('spawn', this.summary(entry));

    const onParentAbort = () => entry.agent?.abort();
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      // factory 由 main.js 注入，负责按父会话的配置造一个子 Agent
      const agent = await this.factory({ sessionId: `${this.sessionId}:sub-${id}`, id, task });
      entry.agent = agent;
      if (parentSignal?.aborted) agent.abort();
      this._bind(entry, agent);

      const result = await agent.run(task);
      entry.result = String(result?.text || '').trim();
      entry.status = 'done';
    } catch (err) {
      entry.error = String(err?.message || err);
      entry.status = entry.error === 'aborted' ? 'aborted' : 'error';
    } finally {
      entry.endedAt = Date.now();
      parentSignal?.removeEventListener?.('abort', onParentAbort);
      this.emit('done', this.summary(entry));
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

  abortAll() {
    for (const e of this.entries) {
      if (e.status === 'running') e.agent?.abort();
    }
  }

  async closeAll() {
    this.abortAll();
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

module.exports = { SubAgentManager };
