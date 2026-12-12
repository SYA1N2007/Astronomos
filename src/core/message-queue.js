'use strict';

/**
 * 每个会话一条 FIFO 消息队列。
 *
 * 用途：当前 run 正在执行时，用户可以选择「排队发送」而不是被直接拒绝。
 * 队列只保存还没开始的消息；正在跑的那条不在队列里。
 */

class MessageQueue {
  constructor() {
    this.items = [];
    this.seq = 0;
  }

  enqueue(text) {
    const id = `q${++this.seq}`;
    this.items.push({
      id,
      text: String(text),
      enqueuedAt: Date.now(),
    });
    return { id, position: this.items.length };
  }

  size() { return this.items.length; }

  list() {
    return this.items.map((x) => ({ ...x }));
  }

  peek() {
    return this.items[0] ? { ...this.items[0] } : null;
  }

  shift() {
    const item = this.items.shift();
    return item ? { ...item } : null;
  }

  cancel(id) {
    const idx = this.items.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    return true;
  }

  clear() {
    const n = this.items.length;
    this.items = [];
    return n;
  }
}

module.exports = { MessageQueue };
