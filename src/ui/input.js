'use strict';

/**
 * 单行输入编辑器（raw mode）。
 *
 * 借用 Node 内置的 readline.emitKeypressEvents 来解析按键 —— 它会替我们
 * 处理 Windows / POSIX 的转义序列差异，比手写解析可靠得多。
 *
 * 支持：左右移动、Home/End、Backspace/Delete、Ctrl+A/E/U/K/W、
 *       上下翻历史、多字符粘贴。
 */

const { EventEmitter } = require('events');

class LineEditor extends EventEmitter {
  constructor() {
    super();
    this.value = '';
    this.cursor = 0;        // 代码单元索引
    this.history = [];
    this.historyIndex = -1; // -1 = 不在浏览历史
    this.draft = '';        // 浏览历史前的草稿
  }

  // ---- 光标按码点移动，避免 emoji 被劈开 ----
  _prevIndex(str, i) {
    if (i <= 0) return 0;
    const c = str.charCodeAt(i - 1);
    if (c >= 0xdc00 && c <= 0xdfff && i >= 2) return i - 2;
    return i - 1;
  }

  _nextIndex(str, i) {
    if (i >= str.length) return str.length;
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) return i + 2;
    return i + 1;
  }

  setValue(v) {
    this.value = v;
    this.cursor = v.length;
    this.emit('change');
  }

  clear() {
    this.value = '';
    this.cursor = 0;
    this.historyIndex = -1;
    this.emit('change');
  }

  _insert(text) {
    const before = this.value.slice(0, this.cursor);
    const after = this.value.slice(this.cursor);
    this.value = before + text + after;
    this.cursor += text.length;
    this.emit('change');
  }

  _backspace() {
    if (this.cursor === 0) return;
    const p = this._prevIndex(this.value, this.cursor);
    this.value = this.value.slice(0, p) + this.value.slice(this.cursor);
    this.cursor = p;
    this.emit('change');
  }

  _delete() {
    if (this.cursor >= this.value.length) return;
    const n = this._nextIndex(this.value, this.cursor);
    this.value = this.value.slice(0, this.cursor) + this.value.slice(n);
    this.emit('change');
  }

  _deleteWord() {
    // 从光标往前删到上一个空格/行首
    let i = this.cursor;
    while (i > 0 && this.value[i - 1] === ' ') i--;
    while (i > 0 && this.value[i - 1] !== ' ') i--;
    this.value = this.value.slice(0, i) + this.value.slice(this.cursor);
    this.cursor = i;
    this.emit('change');
  }

  _historyPrev() {
    if (!this.history.length) return;
    if (this.historyIndex === -1) {
      this.draft = this.value;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex--;
    } else {
      return;
    }
    this.value = this.history[this.historyIndex];
    this.cursor = this.value.length;
    this.emit('change');
  }

  _historyNext() {
    if (this.historyIndex === -1) return;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      this.value = this.history[this.historyIndex];
    } else {
      this.historyIndex = -1;
      this.value = this.draft;
    }
    this.cursor = this.value.length;
    this.emit('change');
  }

  _submit() {
    const text = this.value.trim();
    if (!text) { this.emit('change'); return; }
    if (this.history[this.history.length - 1] !== text) {
      this.history.push(text);
      if (this.history.length > 200) this.history.shift();
    }
    this.value = '';
    this.cursor = 0;
    this.historyIndex = -1;
    this.draft = '';
    this.emit('submit', text);
  }

  /** 处理一次 keypress */
  handleKey(str, key) {
    if (!key) return;

    // Ctrl 组合
    if (key.ctrl) {
      switch (key.name) {
        case 'c':
          if (this.value) { this.clear(); this.emit('interrupt'); }
          else this.emit('exit');
          return;
        case 'd':
          if (!this.value) { this.emit('exit'); return; }
          this._delete();
          return;
        case 'a': this.cursor = 0; this.emit('change'); return;
        case 'e': this.cursor = this.value.length; this.emit('change'); return;
        case 'u':
          this.value = this.value.slice(this.cursor);
          this.cursor = 0;
          this.emit('change'); return;
        case 'k':
          this.value = this.value.slice(0, this.cursor);
          this.emit('change'); return;
        case 'w': this._deleteWord(); return;
        case 'l': this.emit('redraw'); return;
        case 'p': this._historyPrev(); return;
        case 'n': this._historyNext(); return;
        default: return;
      }
    }

    switch (key.name) {
      case 'return':
      case 'enter':
        this._submit(); return;
      case 'backspace': this._backspace(); return;
      case 'delete': this._delete(); return;
      case 'left': this.cursor = this._prevIndex(this.value, this.cursor); this.emit('change'); return;
      case 'right': this.cursor = this._nextIndex(this.value, this.cursor); this.emit('change'); return;
      case 'home': this.cursor = 0; this.emit('change'); return;
      case 'end': this.cursor = this.value.length; this.emit('change'); return;
      case 'up': this._historyPrev(); return;
      case 'down': this._historyNext(); return;
      case 'pageup': this.emit('scroll', -5); return;
      case 'pagedown': this.emit('scroll', 5); return;
      case 'escape': return;
      case 'tab': return;
      default: break;
    }

    // 可打印字符 / 粘贴（str 可能一次多个字符）
    if (str && !key.ctrl && !key.meta) {
      // 过滤控制字符
      const clean = str.replace(/[\x00-\x1f\x7f]/g, '');
      if (clean) this._insert(clean);
    }
  }
}

module.exports = { LineEditor };
