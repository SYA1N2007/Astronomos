'use strict';

/**
 * GUI 会话元数据。
 *
 * Agent 自己把 conversation.json 写到各自的 memoryDir，但「有哪些会话、
 * 各自叫什么、用哪个目录」这件事没人管。这个文件补上那一层，应用启动时
 * 才能把所有会话连同历史一起恢复回来。
 *
 * 存到 app.getPath('userData')/sessions.json，不进项目仓库。
 */

const fs = require('fs');
const path = require('path');

class GuiSessionStore {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'sessions.json');
    this.dataDir = path.join(userDataDir, 'data');
    this.data = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      if (Array.isArray(raw.sessions)) {
        return {
          version: 1,
          nextId: raw.nextId || 1,
          activeId: raw.activeId || null,
          sessions: raw.sessions,
        };
      }
    } catch { /* 首次启动或文件损坏 */ }
    return { version: 1, nextId: 1, activeId: null, sessions: [] };
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2) + '\n', 'utf-8');
  }

  list() {
    return this.data.sessions;
  }

  get(id) {
    return this.data.sessions.find((s) => s.id === id) || null;
  }

  getActiveId() {
    return this.data.activeId;
  }

  setActive(id) {
    this.data.activeId = id;
    this.save();
  }

  /** 新会话：分配 id 和独立 memoryDir */
  create(title = '新会话') {
    const id = this.data.nextId++;
    const entry = {
      id,
      title,
      memoryDir: path.join(this.dataDir, 'sessions', String(id)),
      createdAt: Date.now(),
    };
    fs.mkdirSync(entry.memoryDir, { recursive: true });
    this.data.sessions.push(entry);
    this.data.activeId = id;
    this.save();
    return entry;
  }

  /** 第一个会话兼容旧版：用根 data 目录，能读到以前 CLI 的历史 */
  ensureFirst() {
    if (this.data.sessions.length) return null;
    const entry = {
      id: this.data.nextId++,
      title: '新会话',
      memoryDir: this.dataDir,
      createdAt: Date.now(),
      legacy: true,
    };
    fs.mkdirSync(entry.memoryDir, { recursive: true });
    this.data.sessions.push(entry);
    this.data.activeId = entry.id;
    this.save();
    return entry;
  }

  rename(id, title) {
    const entry = this.get(id);
    if (!entry) return false;
    entry.title = String(title || entry.title).slice(0, 40);
    this.save();
    return true;
  }

  /**
   * 移除会话元数据。历史文件保留，万一误删还能从 data/sessions/<id> 找回。
   */
  remove(id) {
    const idx = this.data.sessions.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.data.sessions.splice(idx, 1);
    if (this.data.activeId === id) {
      this.data.activeId = this.data.sessions[0]?.id || null;
    }
    this.save();
    return true;
  }
}

module.exports = { GuiSessionStore };
