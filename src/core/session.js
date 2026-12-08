'use strict';

/**
 * 一个并发任务的完整状态。
 *
 * 设计要点：Agent 实例、对话历史、abort 控制器、UI 块都属于会话，
 * 会话之间不共享可变状态。工具策略（权限模式 / shell 模式）也随
 * Agent 走，所以一个会话切到完全访问不会影响另一个。
 */

const path = require('path');
const fs = require('fs');
const { Agent } = require('./agent');

let seq = 0;

class Session {
  constructor({ id, title, agent, baseDir = './data' }) {
    this.id = id || ++seq;
    this.title = title || `会话 ${this.id}`;
    this.agent = agent;
    this.baseDir = baseDir;
    this.createdAt = Date.now();

    this.blocks = [];
    this.busy = false;
    this.currentAssistant = null;
    this.toolBlocks = new Map();

    this.startedAt = 0;
    this.tokenChars = 0;
    this.msgCount = 0;
    this.lastUsage = null;
    this.contextTokens = 0;
    this.contextBudget = 0;
    this.contextRatio = 0;
    this.compactWarned = false;
    this.lastCompact = null;

    this.scroll = 0;
    this.stickToBottom = true;
    this.currentGroup = null;
    // 待发送附件属于会话：切走再切回来不该把文件带到别的任务
    this.attachments = [];
  }

  setTitleFrom(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    this.title = clean ? (clean.length > 16 ? clean.slice(0, 15) + '…' : clean) : this.title;
  }
}

/**
 * 新会话用独立的 memoryDir，避免几个 Agent 同时写同一个 conversation.json。
 * 第一个会话沿用原 dataDir，保持旧对话可恢复。
 */
function createSession(config, { first = false, providers = null } = {}) {
  const id = ++seq;
  const baseDir = config.memoryDir || './data';
  const memoryDir = first ? baseDir : path.join(baseDir, 'sessions', String(id));

  if (!first) {
    try { fs.mkdirSync(memoryDir, { recursive: true }); } catch { /* ignore */ }
  }

  // sessionId 必须显式给：不给的话每个 Agent 都回退到 'default'，
  // CLI 里所有会话共用同一个快照目录，A 的 /undo 会回退 B 刚写的文件。
  const agent = new Agent({
    config: { ...config, memoryDir, sessionId: String(id) },
    providers,
  });
  return new Session({ id, agent, baseDir });
}

module.exports = { Session, createSession };
