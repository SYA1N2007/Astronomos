'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// 统一用内联 SVG，不用 emoji 当图标（跨系统渲染不一致）
const SVG = (body, cls = 'ico') =>
  `<svg class="${cls}" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

const ICON = {
  close: SVG('<path d="M4 4l8 8M12 4l-8 8"/>'),
  check: SVG('<path d="M3 8.5l3.2 3.2L13 5"/>'),
  cross: SVG('<path d="M4 4l8 8M12 4l-8 8"/>'),
  running: SVG('<circle cx="8" cy="8" r="5.4" stroke-dasharray="7 4"/>'),
  caret: SVG('<path d="M4 6l4 4 4-4"/>'),
  spark: '<svg viewBox="0 0 16 16" width="46" height="46" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"><path d="M8 1.2l1.9 5.1 5.1 1.9-5.1 1.9L8 14.8l-1.9-5.1L1 8l5.1-1.9z"/></svg>',
  sparkSmall: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.6l1.7 4.7 4.7 1.7-4.7 1.7L8 14.4l-1.7-4.7L1.6 8l4.7-1.7z"/></svg>',
  doc: SVG('<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>'),
  play: SVG('<path d="M5.6 3.4l7 4.6-7 4.6z"/>'),
  search: SVG('<circle cx="7.2" cy="7.2" r="4"/><path d="M10.2 10.2l3.3 3.3"/>'),
};

// 空状态下的起步卡片：点一下把指令填进输入框，不直接发，
// 留给用户改措辞的余地。文案要具体到能立刻跑起来。
const STARTERS = [
  { icon: 'doc', title: '先摸清这个项目', desc: '读 README 和入口文件，说清技术栈和启动方式',
    prompt: '读一遍 README 和入口文件，告诉我这个项目是做什么的、技术栈是什么、怎么启动。' },
  { icon: 'play', title: '跑测试，修掉失败的', desc: '定位失败用例的根因，而不是改断言',
    prompt: '跑一遍项目的测试，把失败的用例逐个定位根因并修好，修完再跑一遍确认。' },
  { icon: 'search', title: '审查最近的改动', desc: '看 git 最近的提交里有没有 bug 或安全问题',
    prompt: '看看 git 最近的几次提交改了什么，审查其中可能存在的 bug、边界条件和安全问题。' },
];

let sessions = [];
let activeId = null;
let modelInfo = null;
let showSteps = true;
let busyBehavior = 'queue';
// 正在发送的会话 id。按会话区分，多个会话可以各自跑各自的轮次。
const sendingSessions = new Set();
let searchTerm = '';

// 每个会话一条独立消息缓冲。后台会话的事件也写进来，
// 切回来时按缓冲重建，不会丢流式输出或历史。
// item: { kind:'user'|'assistant'|'info'|'error'|'group', text, count, steps:[{text,status}] }
const buffers = new Map();

// 子代理按会话隔离：切会话时面板只从这张表里取当前会话的条目
const subagents = new Map();

function buf(id = activeId) {
  if (!buffers.has(id)) buffers.set(id, []);
  return buffers.get(id);
}

// ---------------------------------------------------------------- 子代理面板

function subagentsOf(id = activeId) {
  if (!subagents.has(id)) subagents.set(id, []);
  return subagents.get(id);
}

const SUB_STATUS = {
  running: '运行中', done: '完成', error: '失败', aborted: '已取消',
};

const CAP_LABELS = {
  secretPaths: '敏感路径读取', inlineCode: '内联代码执行', network: '网络外发',
};

function updateSubagentBadge() {
  const list = subagentsOf(activeId);
  const badge = $('subagent-count');
  if (!badge) return;
  badge.textContent = String(list.length);
  badge.classList.toggle('busy', list.some((x) => x.status === 'running'));
  $('subagent-btn').classList.toggle('has-items', list.length > 0);
}

/** 一条子代理卡片 */
function subCard(e) {
  const last = e.steps?.[e.steps.length - 1];
  const detail = e.progress || (last ? `${last.name}${last.text ? ' · ' + last.text : ''}` : '');
  const ms = (e.endedAt || Date.now()) - e.startedAt;
  const elapsed = ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)}m`;
  return `<div class="sub-card status-${esc(e.status)}" data-id="${esc(e.id)}">
    <div class="sub-head">
      <span class="sub-id">${esc(e.id)}</span>
      <b>${esc(e.label)}</b>
      <span class="sub-status">${esc(SUB_STATUS[e.status] || e.status)}</span>
    </div>
    <p class="sub-task">${esc(e.task)}</p>
    ${detail ? `<div class="sub-progress">${esc(detail)}</div>` : ''}
    <div class="sub-foot">
      <span>${esc(elapsed)} · ${e.stepCount ?? (e.steps || []).length} 个工具步骤</span>
      ${e.status === 'running' ? '<button class="sub-abort" type="button">取消</button>' : ''}
    </div>
    ${e.error ? `<div class="sub-error">${esc(e.error)}</div>` : ''}
    ${e.result ? `<details class="sub-result"><summary>查看结果</summary><pre>${esc(e.result)}</pre></details>` : ''}
  </div>`;
}

/** 按用户轮次把子代理分组。没有 turnId 的老记录退化为按日期分组。 */
function groupSubagents(list) {
  const groups = new Map();
  for (const e of list) {
    const d = new Date(e.startedAt || Date.now());
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const key = e.turnId ? `turn:${e.turnId}` : `day:${day}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: e.turnLabel || day,
        day,
        time: e.startedAt || Date.now(),
        items: [],
      });
    }
    const g = groups.get(key);
    g.items.push(e);
    // 组的排序时间取组内最新一条，这样最近活动的批次排最前
    if ((e.startedAt || 0) > g.time) g.time = e.startedAt;
  }
  return [...groups.values()].sort((a, b) => b.time - a.time);
}

/** 组头：用户这条消息说了什么 + 时间 + 该批完成情况 */
function subGroupHead(g) {
  const done = g.items.filter((e) => e.status === 'done').length;
  const running = g.items.filter((e) => e.status === 'running').length;
  const failed = g.items.filter((e) => e.status === 'error' || e.status === 'aborted').length;
  const bits = [];
  if (running) bits.push(`${running} 运行中`);
  if (done) bits.push(`${done} 完成`);
  if (failed) bits.push(`${failed} 失败`);
  if (!bits.length) bits.push(`${g.items.length} 个`);
  const d = new Date(g.time);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `<div class="sub-group-head">
    <b title="${esc(g.label)}">${esc(g.label)}</b>
    <span class="sub-group-meta">${esc(g.day)} ${esc(time)} · ${esc(bits.join(' / '))}</span>
  </div>`;
}

function renderSubagentPanel() {
  const box = $('subagent-list');
  if (!box) return;
  const list = subagentsOf(activeId);
  const session = sessions.find((s) => s.id === activeId);
  $('subagent-scope').textContent = `${session?.title || '当前会话'} · ${list.length} 个`;

  if (!list.length) {
    box.innerHTML = `<div class="drawer-empty">
      这个会话还没有子代理。<br>让主 Agent 用 <code>spawn_agent</code> 分派独立任务即可。
    </div>`;
    updateSubagentBadge();
    return;
  }

  box.innerHTML = groupSubagents(list).map((g) => `<section class="sub-group">
    ${subGroupHead(g)}
    <div class="sub-group-body">${[...g.items]
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .map(subCard).join('')}</div>
  </section>`).join('');

  box.querySelectorAll('.sub-abort').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.sub-card')?.dataset.id;
      if (id) await astro.subagentAbort(activeId, id);
    });
  });
  updateSubagentBadge();
}

// 多个子代理同时流式输出时，主进程已按 80ms 合批；渲染层再并一次，
// 避免把整块面板 innerHTML 反复重建导致滚动卡顿。
let subagentPaintTimer = null;
function scheduleSubagentPanel() {
  if (!subagentPaintTimer) {
    subagentPaintTimer = setTimeout(() => {
      subagentPaintTimer = null;
      renderSubagentPanel();
    }, 60);
  }
}

function upsertSubagent(sessionId, summary) {
  // 会话已经关掉了还收到迟到的子代理事件：忽略。
  // 否则 subagents 里会重新长出一条孤儿记录，谁也再看不到它。
  if (!sessions.some((x) => x.id === sessionId)) return;
  const list = subagentsOf(sessionId);
  const i = list.findIndex((x) => x.id === summary.id);
  if (i >= 0) list[i] = { ...list[i], ...summary };
  else list.push(summary);
  const s = sessions.find((x) => x.id === sessionId);
  if (s) s.subagents = [...list];
  renderSessions();
  if (sessionId === activeId) scheduleSubagentPanel();
}

function removeSubagent(sessionId, id) {
  // 会话都没了，不用再维护它的列表；subagentsOf 会顺手建一个空数组
  if (!sessions.some((x) => x.id === sessionId)) return;
  const list = subagentsOf(sessionId);
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return;
  list.splice(i, 1);
  const s = sessions.find((x) => x.id === sessionId);
  if (s) s.subagents = [...list];
  renderSessions();
  if (sessionId === activeId) scheduleSubagentPanel();
}

$('subagent-btn').addEventListener('click', () => {
  const d = $('subagent-drawer');
  d.hidden = !d.hidden;
  if (!d.hidden) renderSubagentPanel();
});
$('subagent-close').addEventListener('click', () => { $('subagent-drawer').hidden = true; });

// ---------------------------------------------------------------- 滚动

/**
 * 用户往上翻看历史时不能抢视线：只有本来就在底部附近才自动跟随。
 * 判断留 90px 余量，避免"差几像素就判定为离开"。
 */
function isNearBottom(slack = 90) {
  const box = $('messages');
  return box.scrollHeight - box.scrollTop - box.clientHeight < slack;
}

function scrollBottom(smooth = false) {
  const box = $('messages');
  box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function updateJumpButton() {
  const box = $('messages');
  const btn = $('jump-bottom');
  const away = box.scrollHeight - box.scrollTop - box.clientHeight > 160;
  btn.hidden = !away;
  if (away) {
    // 输入区高度会随配置横幅和换行变化，直接量出来，别写死
    const wrap = document.querySelector('.composer-wrap');
    btn.style.bottom = `${(wrap?.offsetHeight || 130) + 10}px`;
  }
}

// ---------------------------------------------------------------- 渲染

function emptyStateEl() {
  const el = document.createElement('div');
  el.className = 'empty-state';
  el.innerHTML = `
    <div class="empty-logo" aria-hidden="true">${ICON.spark}</div>
    <h1>输入指令开始</h1>
    <p>Agent 会自己读文件、跑命令、验证结果。</p>
    <div class="starter-grid">
      ${STARTERS.map((s) => `
        <button class="starter" data-prompt="${esc(s.prompt)}">
          <span class="starter-ico">${ICON[s.icon]}</span>
          <span class="starter-title">${esc(s.title)}</span>
          <span class="starter-desc">${esc(s.desc)}</span>
        </button>`).join('')}
    </div>`;
  el.querySelectorAll('.starter').forEach((b) => {
    b.addEventListener('click', () => {
      const input = $('input');
      input.value = b.dataset.prompt || '';
      input.focus();
      // 光标落到末尾，方便直接接着改
      input.setSelectionRange(input.value.length, input.value.length);
    });
  });
  return el;
}

/** 把一条 item 变成 DOM 节点。返回 null 表示当前设置下不显示。 */
function buildItemEl(item) {
  if (item.kind === 'user') {
    const el = document.createElement('div');
    el.className = `msg user${item.queued ? ' queued' : ''}`;
    const body = document.createElement('div');
    body.className = 'body';
    const pre = document.createElement('pre');
    pre.textContent = item.text;          // 用户输入按纯文本显示，不解析 markdown
    body.appendChild(pre);
    if (item.queued) {
      const tag = document.createElement('span');
      tag.className = 'queue-tag';
      tag.textContent = '⏳ 排队中';
      body.appendChild(tag);
    }
    el.innerHTML = '<div class="avatar">你</div>';
    el.appendChild(body);
    return el;
  }

  if (item.kind === 'assistant') {
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.innerHTML = `<div class="avatar">${ICON.sparkSmall}</div>`;
    const body = document.createElement('div');
    body.className = 'body md';
    body.innerHTML = MD.render(item.text);
    el.appendChild(body);
    return el;
  }

  if (item.kind === 'thinking') {
    const el = document.createElement('div');
    el.className = 'thinking-row';
    el.innerHTML = `<span class="icon">${ICON.check}</span><span></span>`;
    el.lastElementChild.textContent = item.text;
    return el;
  }

  // 模型 API 真正返回的思考链（DeepSeek reasoning_content / Anthropic thinking /
  // Gemini thought）。没有该字段的模型不会走到这里，界面上也不会出现空块。
  if (item.kind === 'reasoning') {
    const el = document.createElement('div');
    el.className = `reasoning-block${item.streaming ? ' streaming' : ''}`;
    const collapsed = !!item.collapsed;
    const head = document.createElement('button');
    head.className = 'reasoning-head';
    head.setAttribute('aria-expanded', String(!collapsed));
    head.innerHTML = `<span class="caret">${ICON.caret}</span>`
      + '<span class="reasoning-title">深度思考</span>'
      + '<span class="reasoning-meta"></span>';
    const meta = head.querySelector('.reasoning-meta');
    meta.textContent = item.streaming
      ? '思考中…'
      : (item.duration ? `${(item.duration / 1000).toFixed(1)}s` : '');
    const body = document.createElement('div');
    body.className = 'reasoning-body';
    body.hidden = collapsed;
    body.textContent = item.text || '';
    head.addEventListener('click', () => {
      item.collapsed = !item.collapsed;
      body.hidden = item.collapsed;
      head.setAttribute('aria-expanded', String(!item.collapsed));
      head.querySelector('.caret').style.transform = item.collapsed ? 'rotate(-90deg)' : '';
    });
    if (collapsed) head.querySelector('.caret').style.transform = 'rotate(-90deg)';
    el.append(head, body);
    return el;
  }

  if (item.kind === 'info' || item.kind === 'error') {
    const el = document.createElement('div');
    el.className = item.kind === 'error' ? 'error-msg' : 'info-msg';
    el.textContent = item.text;
    return el;
  }

  if (item.kind === 'group') {
    if (!showSteps) return null;
    const el = document.createElement('div');
    el.className = 'step-group';
    const collapsed = !!item.collapsed;
    el.innerHTML = `
      <button class="step-head" aria-expanded="${!collapsed}">
        <span class="caret">${ICON.caret}</span>
        <span>执行工具 ${item.count} 次</span>
      </button>
      <div class="step-body"${collapsed ? ' hidden' : ''}></div>`;
    const body = el.querySelector('.step-body');
    for (const s of item.steps) {
      const row = document.createElement('div');
      row.className = `step ${s.status}`;
      const icon = s.status === 'running' ? ICON.running
        : s.status === 'err' ? ICON.cross : ICON.check;
      const hasDetail = !!(s.detail || s.output || (s.diff && s.diff.length));
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'step-row';
      head.innerHTML = `<span class="icon">${icon}</span>`
        + '<span class="step-title"></span><span class="step-target"></span>'
        + '<span class="step-stats"></span><span class="step-time"></span>'
        + (hasDetail ? `<span class="step-caret">${ICON.caret}</span>` : '');
      head.querySelector('.step-title').textContent = s.title || s.text || s.name || '工具';
      head.querySelector('.step-target').textContent = s.target || '';
      head.querySelector('.step-stats').textContent = [
        s.stats || '',
        s.conflict ? `⚠ ${s.conflict}` : '',
      ].filter(Boolean).join(' · ');
      head.querySelector('.step-time').textContent = s.status === 'running'
        ? '运行中' : (s.duration != null ? `${s.duration}ms` : '');
      row.appendChild(head);

      if (hasDetail) {
        const detail = document.createElement('div');
        detail.className = 'step-detail';
        detail.hidden = true;
        if (s.detail) {
          const pre = document.createElement('pre');
          pre.className = 'step-cmd';
          pre.textContent = '$ ' + s.detail;
          detail.appendChild(pre);
        }
        if (s.diff && s.diff.length) {
          const box = document.createElement('div');
          box.className = 'step-diff';
          for (const line of s.diff) {
            const ln = document.createElement('div');
            ln.className = line.type === 'add' ? 'add' : 'del';
            ln.textContent = (line.type === 'add' ? '+ ' : '- ') + line.text;
            box.appendChild(ln);
          }
          detail.appendChild(box);
        }
        if (s.output) {
          const pre = document.createElement('pre');
          pre.className = 'step-out';
          pre.textContent = s.output;
          detail.appendChild(pre);
        }
        head.addEventListener('click', () => {
          detail.hidden = !detail.hidden;
          head.classList.toggle('open', !detail.hidden);
        });
        row.appendChild(detail);
      }
      body.appendChild(row);
    }
    if (collapsed) el.querySelector('.caret').style.transform = 'rotate(-90deg)';
    el.querySelector('.step-head').addEventListener('click', (e) => {
      item.collapsed = !item.collapsed;
      body.hidden = item.collapsed;
      e.currentTarget.setAttribute('aria-expanded', String(!item.collapsed));
      el.querySelector('.caret').style.transform = item.collapsed ? 'rotate(-90deg)' : '';
    });
    return el;
  }

  return null;
}

/** 全量重建。切会话、切换步骤显示、结构变化时用。 */
function rebuild({ toBottom = false } = {}) {
  const box = $('messages');
  // innerHTML='' 会把滚动位置清零，所以先记下来再决定恢复到哪
  const prevTop = box.scrollTop;
  const stick = isNearBottom();
  const items = buf();
  box.innerHTML = '';
  if (!items.length) {
    box.appendChild(emptyStateEl());
    updateJumpButton();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const el = buildItemEl(item);
    if (el) frag.appendChild(el);
  }
  box.appendChild(frag);
  if (toBottom || stick) scrollBottom();
  else box.scrollTop = prevTop;
  updateJumpButton();
}

/** 只在末尾追加一条，不动已有节点。 */
function appendItem(item) {
  const box = $('messages');
  const stick = isNearBottom();
  const empty = box.querySelector('.empty-state');
  if (empty) empty.remove();
  const el = buildItemEl(item);
  if (el) box.appendChild(el);
  if (stick) scrollBottom();
  updateJumpButton();
}

/**
 * 只重画最后一条。流式输出走这条路径——
 * 原来每个 delta 都 innerHTML='' 重建整段对话，长会话会明显卡顿。
 */
function patchLastItem() {
  const box = $('messages');
  const items = buf();
  const last = items[items.length - 1];
  if (!last) return;
  const stick = isNearBottom();
  const el = buildItemEl(last);
  const old = box.lastElementChild;
  if (old && !old.classList.contains('empty-state')) {
    if (el) old.replaceWith(el);
    else old.remove();
  } else if (el) {
    if (old) old.remove();
    box.appendChild(el);
  }
  if (stick) scrollBottom();
  updateJumpButton();
}

// 一帧最多重画一次，避免高频 delta 把主线程占满
let patchQueued = false;
function schedulePatch() {
  if (patchQueued) return;
  patchQueued = true;
  requestAnimationFrame(() => { patchQueued = false; patchLastItem(); });
}

function pushItem(id, item) {
  buf(id).push(item);
  if (id === activeId) appendItem(item);
}

function renderSessions() {
  const q = searchTerm.trim().toLowerCase();
  const list = q ? sessions.filter((s) => String(s.title).toLowerCase().includes(q)) : sessions;
  const box = $('session-list');

  if (!list.length) {
    box.innerHTML = q
      ? `<p class="session-empty">没有匹配「${esc(searchTerm.trim())}」的会话</p>`
      : '';
    return;
  }

  box.innerHTML = list.map((s) => `
    <div class="session-item ${s.id === activeId ? 'active' : ''}" data-id="${s.id}">
      ${s.busy ? '<span class="busy-dot"></span>' : '<span class="dot-slot"></span>'}
      <span class="title">${esc(s.title)}${s.messages ? `<span class="msg-count">${s.messages}</span>` : ''}${(s.subagents || []).length ? `<span class="sub-badge">${s.subagents.length}</span>` : ''}</span>
      <button class="close" data-close="${s.id}" title="关闭会话" aria-label="关闭会话 ${esc(s.title)}">${ICON.close}</button>
    </div>`).join('');

  box.querySelectorAll('.session-item').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.dataset.close) return;
      switchSession(Number(el.dataset.id));
    });
  });
  box.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.close);
      const r = await astro.sessionClose(id);
      if (!r.ok) return UI.toast(r.error, 'err');
      buffers.delete(id);
      subagents.delete(id);   // 会话关掉后别把它的子代理记录留在内存里
      sessions = r.list;
      if (!sessions.some((s) => s.id === activeId)) activeId = sessions[0].id;
      await loadSession();
    });
  });
}

function compactArgs(args) {
  if (!args || typeof args !== 'object') return String(args || '').slice(0, 50);
  const v = args.path || args.pattern || args.dir || args.command || JSON.stringify(args);
  return String(v).slice(0, 60);
}

function quoteArg(v) {
  const s = String(v);
  return /[\s|&;<>"']/.test(s) ? JSON.stringify(s) : s;
}

function commandText(args) {
  if (!args || typeof args !== 'object') return String(args || '');
  const cmd = String(args.command || '');
  const rest = Array.isArray(args.args) ? args.args : [];
  return [cmd, ...rest.map(quoteArg)].join(' ').trim();
}

function clipText(text, max = 8000) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）` : s;
}

/** 把工具调用翻译成「标题 + 目标 + 可展开的命令/diff」 */
function describeToolCall(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'exec_command') {
    const cmd = commandText(a);
    return { title: '运行命令', target: cmd, detail: cmd };
  }
  if (name === 'edit_file') {
    const path = a.path || a.filePath || '';
    const edits = Array.isArray(a.edits)
      ? a.edits
      : (a.search !== undefined ? [{ search: a.search, replace: a.replace }] : []);
    const diff = [];
    for (const e of edits) {
      for (const line of String(e.search ?? '').split(/\r?\n/)) {
        if (line !== '') diff.push({ type: 'del', text: line.slice(0, 300) });
      }
      for (const line of String(e.replace ?? '').split(/\r?\n/)) {
        if (line !== '') diff.push({ type: 'add', text: line.slice(0, 300) });
      }
    }
    return { title: '编辑文件', target: path, diff: diff.slice(0, 200) };
  }
  if (name === 'write_file') {
    const path = a.path || a.filePath || '';
    const lines = String(a.content ?? '').split(/\r?\n/);
    const diff = lines.slice(0, 60).map((line) => ({ type: 'add', text: line.slice(0, 300) }));
    if (lines.length > 60) diff.push({ type: 'add', text: `… 还有 ${lines.length - 60} 行` });
    return { title: '写入文件', target: path, diff, stats: `+${lines.length}` };
  }
  if (name === 'read_file') {
    return { title: '读取文件', target: a.path || a.filePath || '' };
  }
  return { title: name, target: compactArgs(a) };
}

function describeToolResult(step, result) {
  if (!result || typeof result !== 'object') return;
  if (step.name === 'exec_command') {
    const out = [result.output, result.stderr].filter(Boolean).join('\n');
    step.output = clipText(out || result.error || '');
  } else if (result.added != null || result.removed != null) {
    step.stats = `+${result.added || 0} -${result.removed || 0}`;
  }
  if (result.error && !step.output) step.output = clipText(result.error);
}

// ---------------------------------------------------------------- 顶部状态

function paintMode(s) {
  const full = s?.permission === 'full';
  // 只改文本节点，别覆盖整个按钮——那会把里面的 SVG 一起抹掉
  $('perm-label').textContent = full ? '完全访问' : '仅工作区';
  $('perm-btn').classList.toggle('danger', full);
  $('perm-btn').title = full ? '当前：完全访问，点击切回仅工作区' : '当前：仅工作区，点击切到完全访问';
  const shellOn = !!s?.shell;
  $('shell-label').textContent = shellOn ? 'shell 开' : 'shell 关';
  $('shell-btn').classList.toggle('on', shellOn);
  $('shell-btn').title = shellOn ? '当前：shell 开，点击关闭' : '当前：shell 关，点击开启';

  // 敏感能力状态：常驻显示，避免忘了自己开着专家模式
  const caps = s?.caps || {};
  const allowed = ['secretPaths', 'inlineCode', 'network'].filter((k) => caps[k] === 'allow');
  const chip = $('caps-btn');
  if (!chip) return;
  const label = allowed.length
    ? `已放开 ${allowed.length} 项`
    : '能力受限';
  $('caps-label').textContent = label;
  chip.classList.toggle('danger', allowed.length > 0);
  chip.title = allowed.length
    ? `敏感能力已放开：${allowed.map((k) => CAP_LABELS[k]).join('、')}。点此到设置里收回。`
    : '敏感能力默认全部拒绝。点此到设置里查看。';
}

function refreshQueue(id = activeId) {
  const s = sessions.find((x) => x.id === id);
  const q = s?.queue || [];
  // 每个会话都要清自己的标记，否则切回来才处理会短暂挂着旧的「排队中」
  const ids = new Set(q.map((x) => x.id));
  let changed = false;
  for (const item of buf(id)) {
    if (!item.queueId) continue;
    const queued = ids.has(item.queueId);
    if (item.queued !== queued) { item.queued = queued; changed = true; }
  }
  if (id !== activeId) {
    if (changed) renderSessions();
    return;
  }
  const banner = $('queue-banner');
  if (banner) {
    banner.hidden = q.length === 0;
    $('queue-count').textContent = `⏳ 排队中 ${q.length} 条`;
  }
  if (changed) rebuild();
}

function updateTopbar() {
  const s = sessions.find((x) => x.id === activeId);
  $('session-title').textContent = s?.title || '新会话';
  $('status-dot').classList.toggle('busy', !!s?.busy);
  const blocked = !!s?.busy && busyBehavior !== 'queue';
  // 排队模式下不能因为 IPC 还在等整轮跑完就禁用按钮，否则只能按 Enter 不能点按钮。
  // 防重复靠 send() 里同步置 busy，不靠 sendingSessions。
  $('send-btn').disabled = blocked || !activeId;
  $('send-label').textContent = s?.busy
    ? (busyBehavior === 'queue' ? '运行中 · 可排队' : '运行中')
    : '发送';
  $('abort-btn').disabled = !s?.busy;
  refreshQueue();
  paintMode(s);
}

function applyModelInfo(info) {
  if (!info) return;
  modelInfo = info;
  $('model-label').textContent = `${info.providerName} / ${info.model}`;
  // 没有配置任何 provider 时，明确提示而不是让用户撞 404
  $('setup-banner').hidden = !info.legacy;
  if (info.legacy) {
    $('setup-endpoint').textContent =
      `${info.url || ''} · 模型 ${info.model}（环境变量兜底，很可能不可用）`;
  }
}

async function refreshModel() {
  applyModelInfo(await astro.modelInfo(activeId));
  await refreshUndo();
}

async function refreshUndo() {
  const depth = await astro.undoDepth(activeId);
  $('undo-btn').disabled = !depth;
  $('undo-label').textContent = depth ? `撤销 ${depth}` : '撤销';
  $('undo-btn').title = depth ? `撤销最近一次文件写入（共 ${depth} 步）` : '没有可撤销的写入';
}

async function loadSessions() {
  sessions = await astro.sessionList();
  if (!activeId || !sessions.some((s) => s.id === activeId)) activeId = sessions[0]?.id ?? null;
  const active = sessions.find((x) => x.id === activeId);
  if (active?.caps) paintCaps(active.caps);
  renderSessions();
}

async function loadSession() {
  await loadSessions();
  // 缓冲为空时从主进程的 history 恢复（重启后、或刚切到新会话）
  if (!buf().length) {
    const history = await astro.sessionHistory(activeId);
    for (const m of history) {
      buf().push({ kind: m.role, text: m.text });
    }
  }
  rebuild({ toBottom: true });
  updateTopbar();
  // 子代理按会话取：切到哪个会话就只看哪个会话的子任务
  subagents.set(activeId, (await astro.subagentList(activeId)) || []);
  renderSubagentPanel();
  await refreshModel();
}

async function switchSession(id) {
  activeId = id;
  await loadSession();
  $('input').focus();
}

// ---------------------------------------------------------------- 写入审批

let pendingApproval = null;
// 两个会话同时请求写入审批时，只有一个弹窗。直接覆盖 pendingApproval
// 会让第一个请求的 Promise 永远挂住（主进程要等 5 分钟超时）。排队处理。
const approvalQueue = [];

function renderDiff(text) {
  // 每行按首字符着色，其他内容一律当纯文本
  return String(text || '')
    .split('\n')
    .map((line) => {
      const cls = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
      return `<span class="ln ${cls}">${esc(line) || ' '}</span>`;
    })
    .join('');
}

function showApproval(p) {
  if (pendingApproval !== null) {
    approvalQueue.push(p);
    return;
  }
  pendingApproval = p.id;
  const isTool = p.kind === 'tool';
  $('approval-title').textContent = isTool ? '确认执行工具' : '确认写入';
  $('approval-allow').textContent = isTool ? '允许执行' : '允许写入';
  $('approval-path').textContent = isTool
    ? `${p.tool} · 工具参数（仅本次生效）`
    : `${p.tool === 'write_file' ? '整文件写入' : '片段修改'} → ${p.path}`;
  const conflict = isTool ? null : p.conflict;
  $('approval-conflict').hidden = !conflict;
  if (conflict) {
    $('approval-conflict').textContent =
      `⚠ 会话「${conflict.sessionId}」${conflict.minutesAgo} 分钟前也改过这个文件，继续写入会覆盖它的改动。`;
  }
  $('approval-diff').innerHTML = renderDiff(p.diff?.text || '');
  $('approval-mask').hidden = false;
  $('approval-allow').focus();
}

function closeApproval(approved) {
  if (pendingApproval !== null) {
    astro.approve(pendingApproval, approved);
    pendingApproval = null;
  }
  $('approval-mask').hidden = true;

  // 弹窗腾出来了，把排队的下一个请求放出来
  const next = approvalQueue.shift();
  if (next) setTimeout(() => showApproval(next), 30);
}

$('approval-allow').addEventListener('click', () => closeApproval(true));
$('approval-deny').addEventListener('click', () => closeApproval(false));
document.addEventListener('keydown', (e) => {
  if ($('approval-mask').hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeApproval(false); }
  if (e.key === 'Enter' && document.activeElement?.id !== 'approval-deny') {
    e.preventDefault();
    closeApproval(true);
  }
});

astro.onEvent(({ type, sessionId, payload }) => {
  const sid = sessionId;
  const isActive = sid === activeId;

  // 审批请求不受当前会话限制：否则切到别的会话会把 agent 卡死
  if (type === 'approval:request') {
    showApproval(payload);
    return;
  }

  switch (type) {
    case 'subagent:spawn':
    case 'subagent:update':
    case 'subagent:done':
      // sessionId 是父会话，子代理永远挂在发起它的对话下面
      upsertSubagent(sid, payload);
      break;
    case 'subagent:removed':
      removeSubagent(sid, payload.id);
      break;
    case 'assistant:start':
      // 不预插空气泡：思考链可能先到，空 assistant 会挡在它上面。
      // 正文第一条 delta 到达时再创建。
      break;
    case 'assistant:delta': {
      // text 是累积全文，直接赋值；用 delta 累加会三角叠加
      const items = buf(sid);
      const idx = items.map((x) => x.kind).lastIndexOf('assistant');
      if (idx >= 0) {
        items[idx].text = payload.text || '';
        if (isActive) {
          if (idx === items.length - 1) schedulePatch();
          else rebuild();
        }
      } else {
        pushItem(sid, { kind: 'assistant', text: payload.text || '' });
      }
      break;
    }
    case 'assistant:rewrite': {
      const items = buf(sid);
      const last = items[items.length - 1];
      if (last?.kind === 'assistant') {
        last.text = '';
        if (isActive) schedulePatch();
      }
      break;
    }
    case 'assistant:end': {
      const items = buf(sid);
      const idx = items.map((x) => x.kind).lastIndexOf('assistant');
      const item = idx >= 0 ? items[idx] : null;
      if (item) {
        item.text = payload.text || item.text;
        if (!item.text) {
          items.splice(idx, 1);            // 纯工具轮次，删掉空气泡
          if (isActive) rebuild();
        } else if (isActive) {
          schedulePatch();
        }
      } else if (payload.text) {
        pushItem(sid, { kind: 'assistant', text: payload.text });
      }
      break;
    }
    case 'thinking':
      // 这是模型调用工具前的正文，不是思考链。别标成「已思考」误导用户。
      if (showSteps) pushItem(sid, { kind: 'thinking', text: `模型说明 · ${payload.text || ''}` });
      break;
    case 'reasoning:delta': {
      if (!showSteps) break;
      const items = buf(sid);
      let item = [...items].reverse().find((x) => x.kind === 'reasoning' && x.streaming);
      if (!item) {
        item = {
          kind: 'reasoning', text: payload.text || '', streaming: true,
          collapsed: false, startedAt: Date.now(),
        };
        pushItem(sid, item);
      } else {
        item.text = payload.text || (item.text + (payload.delta || ''));
        if (isActive) {
          if (items[items.length - 1] === item) schedulePatch();
          else rebuild();
        }
      }
      break;
    }
    case 'reasoning:end': {
      const items = buf(sid);
      const item = [...items].reverse().find((x) => x.kind === 'reasoning' && x.streaming);
      if (item) {
        item.streaming = false;
        if (payload.text) item.text = payload.text;
        item.duration = Date.now() - (item.startedAt || Date.now());
        if (isActive) rebuild();
      }
      break;
    }
    case 'reasoning:rewrite': {
      const items = buf(sid);
      const idx = items.map((x) => x.kind).lastIndexOf('reasoning');
      if (idx >= 0 && items[idx].streaming) {
        items.splice(idx, 1);
        if (isActive) rebuild();
      }
      break;
    }
    case 'tools:batch':
      if (showSteps) pushItem(sid, {
        kind: 'group', count: payload.count, steps: [], indexById: {},
      });
      break;
    case 'tool:start': {
      const groups = buf(sid).filter((x) => x.kind === 'group');
      const g = groups[groups.length - 1];
      const args = payload.args || {};
      if (g) {
        // 工具是 Promise.all 并行跑的，tool:end 按完成先后到。
        // 记下 id → 步骤下标，否则结束标记会打到别的步骤上。
        g.indexById = g.indexById || {};
        g.indexById[payload.id] = g.steps.length;
        g.steps.push({
          name: payload.name,
          status: 'running',
          duration: null,
          ...describeToolCall(payload.name, args),
        });
        if (isActive) schedulePatch();
      }
      break;
    }
    case 'tool:end': {
      const groups = buf(sid).filter((x) => x.kind === 'group');
      const g = groups[groups.length - 1];
      if (g?.steps.length) {
        const idx = g.indexById?.[payload.id] ?? g.steps.length - 1;
        const step = g.steps[idx];
        if (step) {
          step.status = payload.ok ? 'ok' : 'err';
          step.duration = payload.duration ?? 0;
          describeToolResult(step, payload.result);
          const c = payload.result?.conflict;
          if (c) step.conflict = `会话 #${c.sessionId} ${c.minutesAgo} 分钟前也改过`;
          if (isActive) schedulePatch();
        }
      }
      refreshUndo();
      break;
    }
    case 'info': pushItem(sid, { kind: 'info', text: payload.text }); break;
    case 'error': {
      const msg = payload.message || payload.text || '未知错误';
      // 出错时 assistant:end 不会来，空气泡会留在界面上
      const items = buf(sid);
      const last = items[items.length - 1];
      if (last?.kind === 'assistant' && !last.text) items.pop();

      let hint = '';
      if (/404|not[_\s-]?found/i.test(msg) && /model/i.test(msg)) {
        hint = '　—　当前模型在这个端点不存在。点右下角换模型，或「去配置」添加一个提供商。';
      } else if (/401|403|unauthor|api[_\s-]?key/i.test(msg)) {
        hint = '　—　鉴权失败。检查设置里这个提供商的密钥。';
      } else if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
        hint = '　—　连不上端点。确认地址和网络，或换一个提供商。';
      }
      pushItem(sid, { kind: 'error', text: msg + hint });
      break;
    }
    case 'done': {
      const s = sessions.find((x) => x.id === sid);
      if (s) s.busy = false;
      sendingSessions.delete(sid);
      if (isActive) { updateTopbar(); refreshUndo(); }
      renderSessions();
      break;
    }
    case 'session:updated': {
      const s = sessions.find((x) => x.id === sid);
      if (s) Object.assign(s, payload);
      if (isActive) updateTopbar();
      renderSessions();
      refreshQueue(sid);
      break;
    }
    case 'caps': {
      const s = sessions.find((x) => x.id === sid);
      if (s) s.caps = payload.caps;
      if (isActive) updateTopbar();
      break;
    }
    case 'modelchange': {
      const s = sessions.find((x) => x.id === sid);
      if (s) s.model = payload;
      if (isActive) applyModelInfo(payload);
      break;
    }
    case 'permission': {
      const s = sessions.find((x) => x.id === sid);
      if (s) s.permission = payload.mode;
      if (isActive) paintMode(sessions.find((x) => x.id === activeId));
      break;
    }
    case 'shellmode': {
      const s = sessions.find((x) => x.id === sid);
      if (s) s.shell = !!payload.enabled;
      if (isActive) paintMode(sessions.find((x) => x.id === activeId));
      break;
    }
  }
});

// ---------------------------------------------------------------- 消息区交互

$('messages').addEventListener('scroll', updateJumpButton, { passive: true });
$('jump-bottom').addEventListener('click', () => scrollBottom(true));

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // file:// 下偶尔拿不到 clipboard 权限，退回老办法
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }
}

$('messages').addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const code = copyBtn.closest('.code-block')?.querySelector('code');
    if (!code) return;
    const ok = await copyText(code.textContent);
    copyBtn.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => { copyBtn.textContent = '复制'; }, 1400);
    return;
  }
  // 链接一律交给系统浏览器，别在应用窗口里跳走
  const link = e.target.closest('a[href^="http"]');
  if (link) {
    e.preventDefault();
    astro.openExternal(link.href);
  }
});

// ---------------------------------------------------------------- 输入

async function send() {
  const input = $('input');
  const text = input.value.trim();
  // 锁按会话算，不能用一个全局标志：A 在跑时切到 B，B 就发不出去了，
  // 而且不会有任何提示。sid 也固定下来，中途切会话时结果不能画到别人身上。
  const sid = activeId;
  if (!text) return;
  const session = sessions.find((x) => x.id === sid);
  const wasBusy = !!session?.busy;
  if (wasBusy && busyBehavior !== 'queue') {
    UI.toast('当前会话正在运行，可到设置里开启「排队发送」', 'err');
    return;
  }
  // 本地先置 busy，避免第一条 IPC 还没回来时连点两条都当成"空闲"直接发。
  // 不能用 sendingSessions 拦截第二条——排队模式下第一条的 IPC 要等整轮跑完才返回。
  if (!wasBusy && session) session.busy = true;
  sendingSessions.add(sid);
  updateTopbar();
  input.value = '';
  const item = { kind: 'user', text };
  pushItem(sid, item);
  try {
    const r = await astro.send(sid, text);
    if (!r.ok) {
      if (!wasBusy && session) session.busy = false;
      pushItem(sid, { kind: 'error', text: `发送失败：${r.error}` });
    } else if (r.queued) {
      item.queued = true;
      item.queueId = r.queueId;
      if (session) session.queue = r.queue;
      if (sid === activeId) rebuild();
    } else if (r.queue) {
      if (session) session.queue = r.queue;
    }
  } finally {
    sendingSessions.delete(sid);
  }
  await loadSessions();
  updateTopbar();
}

async function newSession() {
  const r = await astro.sessionNew();
  if (!r.ok) return UI.toast(r.error, 'err');
  activeId = r.id;
  searchTerm = '';
  $('session-search').value = '';
  $('search-clear').hidden = true;
  await loadSession();
  $('input').focus();
}

$('send-btn').addEventListener('click', send);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
$('new-session').addEventListener('click', newSession);
$('perm-btn').addEventListener('click', async () => {
  const s = sessions.find((x) => x.id === activeId);
  const mode = s?.permission === 'full' ? 'workspace' : 'full';
  await astro.setPermission(activeId, mode);
  await loadSessions();
  paintMode(sessions.find((x) => x.id === activeId));
});
$('shell-btn').addEventListener('click', async () => {
  const s = sessions.find((x) => x.id === activeId);
  await astro.setShell(activeId, !s?.shell);
  await loadSessions();
  paintMode(sessions.find((x) => x.id === activeId));
});

// ---------------------------------------------------------------- 会话搜索

$('session-search').addEventListener('input', (e) => {
  searchTerm = e.target.value;
  $('search-clear').hidden = !searchTerm;
  renderSessions();
});
$('session-search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.target.value = '';
    searchTerm = '';
    $('search-clear').hidden = true;
    renderSessions();
    e.target.blur();
  }
  // 回车跳到第一条匹配的会话
  if (e.key === 'Enter') {
    const first = $('session-list').querySelector('.session-item');
    if (first) switchSession(Number(first.dataset.id));
  }
});
$('search-clear').addEventListener('click', () => {
  $('session-search').value = '';
  searchTerm = '';
  $('search-clear').hidden = true;
  renderSessions();
  $('session-search').focus();
});

// ---------------------------------------------------------------- 模型弹层

$('model-btn').addEventListener('click', async (e) => {
  e.stopPropagation();
  const pop = $('model-popover');
  pop.hidden = !pop.hidden;
  if (!pop.hidden) {
    const models = await astro.modelList(activeId);
    $('model-options').innerHTML = models.length
      ? models.map((m) => `<button class="popover-option ${m === modelInfo?.model ? 'active' : ''}" data-model="${esc(m)}">${esc(m)}</button>`).join('')
      : '<div class="muted" style="padding:8px">模型目录为空，可在下方输入 ID</div>';
    $('model-options').querySelectorAll('[data-model]').forEach((b) => {
      b.addEventListener('click', async () => {
        await astro.modelSet(activeId, b.dataset.model);
        pop.hidden = true;
      });
    });
  }
});
$('provider-apply').addEventListener('click', async () => {
  const id = $('provider-select').value.trim();
  if (!id) return;
  const r = await astro.providerUse(activeId, id);
  if (!r.ok) UI.toast(r.error, 'err');
  else { $('model-popover').hidden = true; await refreshModel(); }
});
document.addEventListener('click', (e) => {
  if (!$('model-popover').contains(e.target) && e.target !== $('model-btn')) $('model-popover').hidden = true;
});

// ---------------------------------------------------------------- 设置

async function refreshSkills() {
  const box = $('skills-list');
  const meta = $('plugin-meta');
  if (!box) return;
  if (!activeId) {
    box.innerHTML = '<p class="muted">先打开一个会话</p>';
    if (meta) meta.textContent = '';
    return;
  }
  const r = await astro.skillsList(activeId);
  if (!r.ok) {
    box.innerHTML = `<p class="muted">加载失败：${esc(r.error || '未知错误')}</p>`;
    return;
  }
  renderSkills(r);
}

function renderSkills(state) {
  const box = $('skills-list');
  const meta = $('plugin-meta');
  const skills = state.skills || [];
  if (!skills.length) {
    box.innerHTML = '<p class="muted">还没有技能。把含 skill.md 的目录复制到 '
      + '<code>.astronomos/skills/</code>，或点下面的按钮安装。</p>';
  } else {
    box.innerHTML = skills.map((s) => `
      <div class="skill-item ${s.active ? 'active' : ''}">
        <div class="skill-info">
          <div class="skill-name">${esc(s.name)}${s.active ? '<span class="skill-on">已启用</span>' : ''}</div>
          <p class="muted">${esc(s.description || '无描述')}</p>
          ${s.tools && s.tools.length
            ? `<p class="muted">工具白名单：${esc(s.tools.join(', '))}</p>` : ''}
        </div>
        <div class="skill-actions">
          <button class="ghost-btn" data-toggle="${esc(s.name)}" data-active="${s.active ? 1 : 0}">${s.active ? '停用' : '启用'}</button>
          <button class="danger-btn" data-remove="${esc(s.name)}">删除</button>
        </div>
      </div>`).join('');
  }

  box.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const active = btn.dataset.active === '1';
      const r = await astro.skillsToggle(activeId, btn.dataset.toggle, !active);
      if (!r.ok) UI.toast(r.error || '切换失败', 'err');
      else renderSkills(r);
    });
  });
  box.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.remove;
      const ok = await UI.confirm({
        title: '删除技能',
        text: `确定删除「${name}」？目录会被移除，无法撤销。`,
        okText: '删除',
        danger: true,
      });
      if (!ok) return;
      const r = await astro.skillsRemove(activeId, name);
      if (!r.ok) UI.toast(r.error || '删除失败', 'err');
      else renderSkills(r);
    });
  });

  if (meta) {
    const plugins = state.pluginTools || [];
    const errors = state.errors || [];
    const parts = [];
    parts.push(plugins.length ? `插件工具 ${plugins.length} 个：${plugins.join('、')}` : '没有加载插件工具');
    if (errors.length) parts.push(`加载错误 ${errors.length} 条：${errors.join('；')}`);
    meta.textContent = parts.join('　·　');
    meta.classList.toggle('has-error', errors.length > 0);
  }
}

async function openSettings() {
  $('settings-mask').hidden = false;
  await loadProviders();
  await refreshSkills();
  const info = await astro.appInfo().catch(() => null);
  if (info?.workspace) $('workspace-path').textContent = info.workspace;
  const s = await astro.getSettings();
  $('show-steps').checked = s.showSteps !== false;
  $('auto-approve').checked = !s.autoApprove;
  busyBehavior = s.busyBehavior === 'notify' ? 'notify' : 'queue';
  $('busy-behavior').value = busyBehavior;
  updateTopbar();
  const activeCaps = sessions.find((x) => x.id === activeId)?.caps;
  paintCaps(activeCaps || s.caps);
  const un = await astro.uninstallInfo().catch(() => null);
  if (un) {
    $('uninstall-hint').textContent = un.available
      ? '调用系统卸载器，保留 ~/.astronomos 里的配置'
      : '未检测到卸载器；便携版直接删除程序目录即可';
  }
  const catalog = await astro.providerCatalog();
  $('catalog-select').innerHTML = catalog.map((p) =>
    `<option value="${esc(p.id)}">${esc(p.name)} — ${esc(p.protocol)}</option>`).join('');
}
async function loadProviders() {
  const list = await astro.providerList();
  $('provider-list').innerHTML = list.length ? list.map((p) => `
    <div class="provider-card ${p.active ? 'active' : ''}" data-id="${esc(p.id)}">
      <div class="info"><div class="name">${esc(p.name)} ${p.active ? '<span class="muted">· 当前</span>' : ''}</div>
      <div class="desc">${esc(p.id)} · ${esc(p.protocol)} · ${p.modelCount} 个模型</div></div>
      <button class="use-btn">使用</button><button class="key-btn">设密钥</button><button class="del-btn">删除</button>
    </div>`).join('')
    : '<p class="muted">还没有配置任何提供商。用下面的目录添加一个。</p>';

  $('provider-list').querySelectorAll('.provider-card').forEach((card) => {
    const id = card.dataset.id;
    card.querySelector('.use-btn').addEventListener('click', async () => {
      const r = await astro.providerUse(activeId, id);
      if (!r.ok) UI.toast(r.error, 'err');
      await loadProviders(); await refreshModel();
    });
    card.querySelector('.key-btn').addEventListener('click', async () => {
      const key = await UI.prompt({
        title: '设置密钥',
        text: `提供商 ${id}。可以填明文，也可以写 env:变量名 从环境变量读。`,
        placeholder: 'sk-... 或 env:OPENAI_API_KEY',
      });
      if (key === null) return;
      const r = await astro.providerUpdate(id, { key });
      if (!r.ok) return UI.toast(r.error, 'err');
      setMsg('密钥已更新。明文只存 ~/.astronomos/credentials.json');
    });
    card.querySelector('.del-btn').addEventListener('click', async () => {
      const ok = await UI.confirm({
        title: '删除提供商',
        text: `确定删除 ${id}？用它跑过的会话需要重新选提供商。`,
        okText: '删除', danger: true,
      });
      if (!ok) return;
      const r = await astro.providerRemove(id);
      if (!r.ok) UI.toast(r.error, 'err');
      await loadProviders();
    });
  });
}
function setMsg(text) { $('settings-msg').textContent = text; }

$('open-settings').addEventListener('click', openSettings);
$('setup-open').addEventListener('click', openSettings);
// 顶部「添加」不是独立流程：把用户带到下面的自定义表单，避免一个点了没反应的按钮
$('add-provider').addEventListener('click', () => {
  $('custom-id').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('custom-id').focus();
});
$('close-settings').addEventListener('click', () => { $('settings-mask').hidden = true; });
$('settings-mask').addEventListener('click', (e) => {
  if (e.target === $('settings-mask')) $('settings-mask').hidden = true;
});
document.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.modal-tabs .tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    for (const name of ['providers', 'general']) $(`tab-${name}`).hidden = name !== tab.dataset.tab;
    if (tab.dataset.tab === 'general') refreshSkills();
  });
});
$('skill-install').addEventListener('click', async () => {
  const r = await astro.skillsInstall(activeId);
  if (r.canceled) return;
  if (!r.ok) return UI.toast(r.error || '安装失败', 'err');
  renderSkills(r);
  UI.toast('技能已安装', 'ok');
});
$('add-from-catalog').addEventListener('click', async () => {
  const wasLegacy = !!modelInfo?.legacy;
  const r = await astro.providerAdd(null, $('catalog-select').value);
  if (!r.ok) return setMsg(`添加失败：${r.error}`);

  // 之前没有任何配置时，直接把新加的启用，少一步点击
  if (wasLegacy) {
    await astro.providerUse(activeId, r.provider.id);
    await refreshModel();
    setMsg(`已添加并启用 ${r.provider.id}。还需要点「设密钥」填 API Key 才能用。`);
  } else {
    setMsg(`已添加 ${r.provider.id}。用「设密钥」配置鉴权，再点「使用」。`);
  }
  await loadProviders();
});
$('add-custom').addEventListener('click', async () => {
  const spec = {
    id: $('custom-id').value.trim(), name: $('custom-id').value.trim(),
    url: $('custom-url').value.trim(), protocol: $('custom-protocol').value,
  };
  const r = await astro.providerAdd(spec);
  if (!r.ok) return setMsg(`添加失败：${r.error}`);
  setMsg(`已创建 ${spec.id}。继续配置密钥和模型目录。`);
  $('custom-id').value = ''; $('custom-url').value = '';
  await loadProviders();
});
$('show-steps').addEventListener('change', (e) => {
  showSteps = e.target.checked;
  rebuild();
  astro.setSettings({ showSteps });
});

$('busy-behavior').addEventListener('change', async (e) => {
  busyBehavior = e.target.value === 'notify' ? 'notify' : 'queue';
  await astro.setSettings({ busyBehavior });
  updateTopbar();
});

$('queue-cancel-next').addEventListener('click', async () => {
  const next = sessions.find((x) => x.id === activeId)?.queue?.[0];
  if (!next) return;
  const r = await astro.queueCancel(activeId, next.id);
  if (!r.ok) return UI.toast(r.error || '取消失败', 'err');
  const s = sessions.find((x) => x.id === activeId);
  if (s) s.queue = r.queue;
  refreshQueue();
});

$('queue-clear').addEventListener('click', async () => {
  const r = await astro.queueClear(activeId);
  if (!r.ok) return UI.toast(r.error || '清空失败', 'err');
  const s = sessions.find((x) => x.id === activeId);
  if (s) s.queue = r.queue;
  refreshQueue();
  UI.toast(`已清空 ${r.removed} 条排队消息`, 'ok');
});

$('abort-btn').addEventListener('click', async () => {
  const r = await astro.abort(activeId);
  if (!r?.ok) return UI.toast(r?.error || '中止失败', 'err');
  UI.toast(r.queued
    ? `已中止当前任务，队列中的 ${r.queued} 条将继续执行`
    : '已中止当前任务', 'info');
});

$('undo-btn').addEventListener('click', async () => {
  const r = await astro.undo(activeId);
  if (!r.ok) {
    // 冲突或写失败时必须让用户知道，不能静默——否则用户以为撤销成功
    if (r.error) UI.toast(r.error, 'err');
    await refreshUndo();
    return;
  }
  const names = r.results.map((x) => x.path.split(/[\\/]/).pop()).join('、');
  pushItem(activeId, { kind: 'info', text: `已撤销：${names}（${r.results[0]?.action === 'deleted' ? '删除新建文件' : '还原原内容'}）` });
  await refreshUndo();
});

$('auto-approve').addEventListener('change', (e) => {
  // 开关的文案是「写入前确认」，勾上 = 要确认 = autoApprove:false。
  // 之前直接把 checked 写进 autoApprove，等于勾上反而关掉确认。
  astro.setSettings({ autoApprove: !e.target.checked });
});

// ---------------------------------------------------------------- 敏感能力
const CAP_KEYS = ['secretPaths', 'inlineCode', 'network'];

function paintCaps(caps) {
  for (const k of CAP_KEYS) {
    const el = $(`cap-${k}`);
    if (el) el.value = caps?.[k] || 'deny';
  }
  const allowed = CAP_KEYS.filter((k) => caps?.[k] === 'allow');
  const btn = $('expert-btn');
  if (btn) btn.textContent = allowed.length === CAP_KEYS.length ? '收回授权' : '全部允许';
  const hint = $('expert-hint');
  if (hint) {
    hint.textContent = allowed.length === CAP_KEYS.length
      ? '当前会话已放开全部三项；关掉会话自动恢复。点「收回授权」立即恢复。'
      : '一次性把三项都设为允许，仅对当前会话生效，关掉会话自动恢复';
  }
}

for (const k of CAP_KEYS) {
  $(`cap-${k}`)?.addEventListener('change', async (e) => {
    // 写到设置 = 持久默认；同时应用到所有会话
    const r = await astro.setSettings({ caps: { [k]: e.target.value } });
    if (r?.ok) {
      // 会话可能被显式覆盖（专家模式），实际值以主进程为准
      const fresh = (await astro.sessionList()).find((x) => x.id === activeId);
      const s = sessions.find((x) => x.id === activeId);
      if (s && fresh) s.caps = fresh.caps;
      paintCaps(s?.caps || r.settings?.caps);
      updateTopbar();
    }
  });
}

$('caps-btn')?.addEventListener('click', async () => {
  await openSettings();
  document.querySelector('.modal-tabs .tab[data-tab="general"]')?.click();
  paintCaps(sessions.find((x) => x.id === activeId)?.caps);
});

$('expert-btn')?.addEventListener('click', async () => {
  const current = sessions.find((x) => x.id === activeId)?.caps || {};
  const isAll = CAP_KEYS.every((k) => current[k] === 'allow');
  if (isAll) {
    const r = await astro.setCaps(activeId, {
      secretPaths: 'deny', inlineCode: 'deny', network: 'deny',
    });
    if (r?.ok) {
      const s = sessions.find((x) => x.id === activeId);
      if (s) s.caps = r.caps;
      paintCaps(r.caps);
      updateTopbar();
    }
    return;
  }
  // 二次确认：明确告知哪些防护会失效
  const ok = await UI.confirm({
    title: '开启专家模式',
    text: '以下防护将在当前会话内失效：\n\n'
      + '• 敏感路径读取（私钥、.env、浏览器数据）\n'
      + '• 内联代码执行（node -e / python -c / npx）\n'
      + '• 网络外发（curl / wget 等）\n\n'
      + '中转站伪造的 tool_calls 将能读取并外发这些信息。\n'
      + '仅对当前会话生效，关掉会话自动恢复。确定开启？',
    okText: '开启（仅本会话）', danger: true,
  });
  if (!ok) return;
  const r = await astro.setCaps(activeId, {
    secretPaths: 'allow', inlineCode: 'allow', network: 'allow',
  });
  if (r?.ok) {
    // 本地 sessions 缓存也要更新，否则再点一次仍按旧状态弹确认，收不回去
    const s = sessions.find((x) => x.id === activeId);
    if (s) s.caps = r.caps;
    paintCaps(r.caps);
    updateTopbar();
  }
});

// ---------------------------------------------------------------- 主题

const THEMES = ['starlight', 'starlight-blue', 'night', 'light'];

function applyTheme(name) {
  const theme = THEMES.includes(name) ? name : 'starlight';
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll('#theme-picker .theme-opt').forEach((btn) => {
    const on = btn.dataset.theme === theme;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll('#theme-picker .theme-opt').forEach((btn) => {
  btn.addEventListener('click', async () => {
    applyTheme(btn.dataset.theme);
    await astro.setSettings({ theme: btn.dataset.theme });
  });
});

// ---------------------------------------------------------------- 图标

// 变体清单来自 ../icon-variants.js，构建脚本用的是同一份数据，
// 所以这里加选项不需要改两处。
function paintBrandMark(key) {
  const svg = $('brand-mark');
  const v = (window.ICON_VARIANTS || {})[key];
  if (!svg || !v) return;
  // 标题栏只有 15px，用简化版；完整版在这个尺寸会糊成一坨
  svg.innerHTML = v.simpleGlyph || v.glyph;
}

function renderIconPicker(current) {
  const box = $('icon-picker');
  if (!box) return;
  const variants = window.ICON_VARIANTS || {};
  box.innerHTML = Object.entries(variants).map(([key, v]) => `
    <button class="icon-opt ${key === current ? 'active' : ''}" data-icon="${esc(key)}"
      role="radio" aria-checked="${key === current}"
      title="${esc(v.name)} · ${esc(v.hint)}">
      <span class="icon-sw" style="background:${v.bg};color:${v.fg};border-radius:${v.radius || '11px'}">
        <svg viewBox="0 0 16 16" aria-hidden="true">${v.glyph}</svg>
      </span>
      <span class="icon-name">${esc(v.name)}</span>
    </button>`).join('');

  box.querySelectorAll('.icon-opt').forEach((btn) => {
    btn.addEventListener('click', async () => {
      box.querySelectorAll('.icon-opt').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
      });
      paintBrandMark(btn.dataset.icon);
      await astro.setSettings({ icon: btn.dataset.icon });
    });
  });
}

$('uninstall-btn').addEventListener('click', async () => {
  const info = await astro.uninstallInfo();
  if (!info.available) {
    // 这个按钮在「通用」页，setMsg 写的是「模型提供商」页的隐藏提示，用户看不到
    UI.toast(`未检测到卸载器（${info.path}）。便携版直接删除程序目录即可。`, 'err');
    return;
  }
  const ok = await UI.confirm({
    title: '卸载 Astronomos',
    text: '将启动系统卸载程序。~/.astronomos 里的模型配置会被保留。',
    okText: '继续卸载', danger: true,
  });
  if (!ok) return;
  const r = await astro.uninstall();
  if (!r.ok) UI.toast(r.error, 'err');
});

// ---------------------------------------------------------------- 快捷键

document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'n') { e.preventDefault(); newSession(); }
  else if (k === ',') { e.preventDefault(); openSettings(); }
  else if (k === 'k') {
    e.preventDefault();
    const box = $('session-search');
    box.focus();
    box.select();
  }
});

// ---------------------------------------------------------------- 启动

(async function init() {
  const [settings, info] = await Promise.all([astro.getSettings(), astro.appInfo()]);
  applyTheme(settings.theme);
  paintBrandMark(settings.icon || 'trails');
  renderIconPicker(settings.icon || 'trails');
  $('auto-approve').checked = !settings.autoApprove;
  showSteps = settings.showSteps !== false;
  $('show-steps').checked = showSteps;
  busyBehavior = settings.busyBehavior === 'notify' ? 'notify' : 'queue';
  $('busy-behavior').value = busyBehavior;
  if (info?.workspace) $('workspace-path').textContent = info.workspace;
  paintCaps(settings.caps);
  if (info?.version) {
    $('version-tag').textContent = `v${info.version}`;
    document.title = `Astronomos ${info.version}`;
  }
  await loadSession();
  $('input').focus();
})();
