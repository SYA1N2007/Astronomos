const config = require('../config/defaults');

class MemoryManager {
  constructor(dataDir) {
    this.dataDir = dataDir || './data';
    this._ensureDir();
    this.shortTerm = new Map();   // sessionId -> Array<{role, content, ts}>
    this.longTerm = new Map();    // keyword -> Array<{content, ts, relevance}>
    this.loadShortTerm();
  }

  _ensureDir() {
    try {
      const fs = require('fs');
      const path = require('path');
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (e) { /* ignore */ }
  }

  loadShortTerm() {
    try {
      const fs = require('fs');
      const path = require('path');
      const file = path.join(this.dataDir, 'shortterm.json');
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
        for (const [k, v] of Object.entries(data)) {
          this.shortTerm.set(k, v);
        }
      }
    } catch (e) { /* ignore */ }
  }

  saveShortTerm() {
    try {
      const fs = require('fs');
      const path = require('path');
      fs.writeFileSync(path.join(this.dataDir, 'shortterm.json'),
        JSON.stringify(Object.fromEntries(this.shortTerm), null, 2));
    } catch (e) { /* ignore */ }
  }

  addMessage(sessionId, role, content) {
    if (!this.shortTerm.has(sessionId)) {
      this.shortTerm.set(sessionId, []);
    }
    this.shortTerm.get(sessionId).push({
      role,
      content,
      ts: new Date().toISOString()
    });
    // Keep last 100 messages per session
    if (this.shortTerm.get(sessionId).length > 100) {
      this.shortTerm.get(sessionId) = this.shortTerm.get(sessionId).slice(-100);
    }
    this.saveShortTerm();
  }

  getShortTerm(sessionId, maxMessages = 50) {
    const msgs = this.shortTerm.get(sessionId) || [];
    return msgs.slice(-maxMessages);
  }

  addLongTerm(topic, content, relevance = 1.0) {
    if (!this.longTerm.has(topic)) {
      this.longTerm.set(topic, []);
    }
    this.longTerm.get(topic).push({
      content,
      ts: new Date().toISOString(),
      relevance
    });
  }

  searchLongTerm(query, maxResults = 5) {
    const results = [];
    for (const [topic, entries] of this.longTerm.entries()) {
      if (topic.includes(query) || query.includes(topic)) {
        for (const e of entries) {
          results.push({ topic, ...e });
        }
      }
      if (results.length >= maxResults * 3) break;
    }
    return results.slice(0, maxResults);
  }

  clearSession(sessionId) {
    this.shortTerm.delete(sessionId);
    this.saveShortTerm();
  }

  clearAll() {
    this.shortTerm.clear();
    this.saveShortTerm();
  }

  saveConversation(messages) {
    try {
      const fs = require('fs');
      const path = require('path');
      const file = path.join(this.dataDir, 'conversation.json');
      fs.writeFileSync(file, JSON.stringify(messages, null, 2));
    } catch (e) { /* ignore */ }
  }
}

module.exports = { MemoryManager };