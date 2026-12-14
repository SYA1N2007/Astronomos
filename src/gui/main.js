'use strict';

/**
 * Electron 主进程：把 Agent 核心包成可点击的桌面应用。
 * LLM / 工具 / 会话逻辑都在主进程，渲染进程只负责画界面。
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, Menu, screen, nativeImage } = require('electron');

const { Agent } = require('../core/agent');
const { MessageQueue } = require('../core/message-queue');
const { SubAgentManager, seedHistory } = require('../core/subagents');
const { ProviderStore } = require('../providers/store');
const { CATALOG } = require('../providers/catalog');
const { GuiSessionStore } = require('./session-store');

const store = new ProviderStore();
const sessions = new Map();
let win = null;

// app.getPath('userData') 在 ready 之前拿到的是 ...\Electron（默认名），
// 会把设置和会话写到错误目录。所以这些都延迟到 ready 之后再解析。
let sessionStore = null;
let settingsFile = null;

function userData() { return app.getPath('userData'); }
function settingsPath() {
  if (!settingsFile) settingsFile = path.join(userData(), 'settings.json');
  return settingsFile;
}

// ---------------------------------------------------------------- 设置

function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf-8')) || {}; }
  catch { return {}; }
}
function writeSettings(next) {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), 'utf-8');
  } catch { /* 设置写不进去不致命 */ }
}
let appSettings = {
  autoApprove: false, theme: 'starlight', icon: 'trails',
  showSteps: true, busyBehavior: 'queue',
};

// ---------------------------------------------------------------- 图标

const ICON_VARIANTS = require('./icon-variants');

/** 某个变体在磁盘上的 128px PNG；没有就退回星光那张 */
function iconPathFor(name) {
  const dir = path.join(__dirname, '..', '..', 'build', 'icons');
  const wanted = path.join(dir, `${name}.png`);
  if (fs.existsSync(wanted)) return wanted;
  const fallback = path.join(dir, 'star.png');
  return fs.existsSync(fallback) ? fallback : null;
}

/**
 * 换窗口图标。注意这只影响运行中的窗口和任务栏按钮，
 * exe 文件本身和安装包的图标是构建时用 build/icon.ico 烧进去的，
 * 要换得跑 `npm run build:icon -- --variant=xxx` 再重新打包。
 */
function applyIcon(name) {
  if (!win || win.isDestroyed()) return;
  const p = iconPathFor(name || appSettings.icon);
  if (!p) return;
  try {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) win.setIcon(img);
  } catch { /* 换不动就算了，别影响主流程 */ }
}

// 原生标题栏跟着主题走，否则白天模式配黑标题栏、夜间配白标题栏都很割裂
function applyNativeTheme(theme) {
  nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
}

// 自绘标题栏时，窗口按钮由系统绘制在这条色带上，颜色必须跟主题一致
const TITLEBAR_COLORS = {
  starlight: { color: '#0B1220', symbolColor: '#E8EEF9' },
  'starlight-blue': { color: '#08101D', symbolColor: '#E6F0FA' },
  night: { color: '#141418', symbolColor: '#E2E2E8' },
  light: { color: '#FFFFFF', symbolColor: '#1B2230' },
};

function applyTitleBar(theme) {
  if (!win || win.isDestroyed()) return;
  const c = TITLEBAR_COLORS[theme] || TITLEBAR_COLORS.starlight;
  try {
    win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor, height: 38 });
  } catch { /* 旧平台不支持就保持默认 */ }
}

// ---------------------------------------------------------------- 窗口状态

const DEFAULT_BOUNDS = { width: 1180, height: 780 };

/** 保存的坐标可能来自已经拔掉的显示器，落在屏幕外就退回默认值 */
function safeBounds(saved) {
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) {
    return { ...DEFAULT_BOUNDS };
  }
  const width = Math.max(860, Math.round(saved.width));
  const height = Math.max(560, Math.round(saved.height));
  if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return { width, height };

  // 只要窗口标题栏还能落在某块屏幕里就认为可用
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return saved.x + width > a.x + 40 && saved.x < a.x + a.width - 40
        && saved.y + 40 > a.y && saved.y < a.y + a.height - 40;
  });
  return visible
    ? { x: Math.round(saved.x), y: Math.round(saved.y), width, height }
    : { width, height };
}

let saveBoundsTimer = null;
function rememberBounds() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  const maximized = win.isMaximized();
  // 最大化时 getContentBounds 给的是铺满屏幕的尺寸，不是"还原后"的尺寸，
  // 所以这时候保留上一次存下来的值，别把正常尺寸覆盖成屏幕尺寸。
  const b = maximized ? appSettings.window?.bounds : win.getContentBounds();
  if (!b) return;
  appSettings = { ...appSettings, window: { bounds: b, maximized } };
  writeSettings(appSettings);
}
function rememberBoundsSoon() {
  clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(rememberBounds, 400);
}

// 等待用户确认的写入请求：id -> resolve
const pendingApprovals = new Map();
let approvalSeq = 0;

function emit(type, sessionId, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('agent:event', { type, sessionId, payload: payload || {} });
  }
}

/** 敏感能力 ask 档的确认框。一次一议，绝不记住授权。 */
async function confirmCap({ cap, label, detail }) {
  if (!win || win.isDestroyed()) return false;
  const lines = [
    `请求能力：${label}`,
    detail?.path ? `目标：${detail.path}` : '',
    detail?.command ? `命令：${detail.command}` : '',
    '',
    '这只授权这一次操作，不改变设置里的默认值。',
  ].filter(Boolean).join('\n');
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['拒绝', '仅这次允许'],
    defaultId: 0,
    cancelId: 0,
    title: '敏感能力授权',
    message: `${label} 当前被安全策略拦截`,
    detail: lines,
  });
  return r.response === 1;
}

function bind(sessionId, agent) {
  const updated = () => {
    const rec = sessions.get(sessionId);
    emit('session:updated', sessionId, { title: rec?.title || '', busy: !!rec?.busy });
  };
  for (const type of [
    'assistant:start', 'assistant:delta', 'assistant:end', 'assistant:rewrite',
    'thinking', 'reasoning:delta', 'reasoning:end', 'reasoning:rewrite',
    'tools:batch', 'tool:start', 'tool:end',
    'permission', 'shellmode', 'caps', 'modelchange', 'info', 'error', 'retry',
    'context', 'compaction',
  ]) {
    agent.on(type, (p) => emit(type, sessionId, p || {}));
  }
  agent.on('done', (p) => {
    const rec = sessions.get(sessionId);
    if (rec) rec.busy = false;
    emit('done', sessionId, p || {});
    updated();
  });
}

/** 写盘前确认。父子会话共用同一个函数，否则子代理会绕过 diff 确认直接写文件。 */
function makeWriteGuard(sessionId, title) {
  return async (req) => {
    if (appSettings.autoApprove) return true;
    if (!win || win.isDestroyed()) return true;   // 没有界面时不要卡死
    const id = ++approvalSeq;
    return await new Promise((resolve) => {
      pendingApprovals.set(id, resolve);
      emit('approval:request', sessionId, {
        id,
        title,
        tool: req.tool,
        path: req.path,
        diff: req.diff,
        conflict: req.conflict,
      });
      // 五分钟没人理就当拒绝，避免 agent 永久挂住
      setTimeout(() => {
        if (pendingApprovals.delete(id)) resolve(false);
      }, 5 * 60 * 1000);
    });
  };
}

/** 任意工具的「允许一次」审批；复用写入审批的弹窗队列，不另起一套 UI。 */
function makeToolApprovalGuard(sessionId, title) {
  return async (req) => {
    if (appSettings.autoApprove) return true;
    if (!win || win.isDestroyed()) return true;
    const id = ++approvalSeq;
    return await new Promise((resolve) => {
      pendingApprovals.set(id, resolve);
      emit('approval:request', sessionId, {
        id,
        title,
        kind: 'tool',
        tool: req.tool,
        path: `${req.tool} · 工具执行`,
        diff: {
          text: JSON.stringify(req.args || {}, null, 2).slice(0, 4000),
        },
      });
      setTimeout(() => {
        if (pendingApprovals.delete(id)) resolve(false);
      }, 5 * 60 * 1000);
    });
  };
}

/**
 * 给某个会话造一个子 Agent。子代理不递归：新 Agent 上没有注册 spawn_agent。
 * 它继承父会话的工作区、权限、shell、provider 和 model，
 * 但有自己的 history / memoryDir / 快照 sessionId，所以撤销不会串到父会话。
 */
function makeSubAgent(parentId, childId, task, opts = {}) {
  const parent = sessions.get(parentId)?.agent;
  const memDir = path.join(userData(), 'data', 'subagents', `${parentId}-${childId}`);
  fs.mkdirSync(memDir, { recursive: true });

  const agent = new Agent({
    providers: store,
    config: {
      memoryDir: memDir,
      workspaceRoot: process.cwd(),
      enableNativeTools: true,
      maxContextTokens: 16000,
      sessionId: `${parentId}:sub-${childId}`,
      approvalTools: ['exec_command'],
    },
  });

  if (parent) {
    agent.setPermissionMode(parent.getPermissionMode());
    agent.setShellMode(parent.getShellMode());
    // 敏感能力必须继承，否则子代理会从这里绕过父会话的授权边界
    agent.setCaps(parent.getCaps());
    agent.setCapGuard((req) => confirmCap(req));
    const info = parent.getModelInfo();
    try { agent.useProvider(info.providerId); agent.useModel(info.model); } catch { /* 用默认模型 */ }
    if (opts.seedFromParent) {
      agent.history.push(...seedHistory(parent.history));
    }
  }

  // 写入审批沿用父会话的设置，弹窗也挂在父会话上（子代理没有自己的窗口）
  const childTitle = `子代理 ${childId} · ${String(task).replace(/\s+/g, ' ').slice(0, 20)}`;
  agent.setWriteGuard(makeWriteGuard(parentId, childTitle));
  agent.setApprovalGuard(makeToolApprovalGuard(parentId, childTitle));

  return agent;
}

/** 子代理事件转发给渲染进程；sessionId 始终是父会话，面板按会话隔离 */
function bindSubagents(sessionId, manager) {
  for (const type of ['spawn', 'update', 'done', 'removed']) {
    manager.on(type, (p) => emit(`subagent:${type}`, sessionId, p || {}));
  }
}

/** 用一条元数据启动会话，并从它的 memoryDir 恢复历史 */
function bootSession(entry) {
  const agent = new Agent({
    providers: store,
    config: {
      memoryDir: entry.memoryDir,
      // 不传的话所有会话都落到 'default' 快照栈，
      // A 会话的 /undo 会还原 B 会话刚改过的文件。
      sessionId: String(entry.id),
      workspaceRoot: process.cwd(),
      enableNativeTools: true,
      maxContextTokens: 32000,
      approvalTools: ['exec_command'],
    },
  });
  // 写盘前确认：默认开启，可在设置里关掉（关掉后仍会留快照，/undo 依然可用）
  agent.setWriteGuard(makeWriteGuard(entry.id, entry.title));
  agent.setApprovalGuard(makeToolApprovalGuard(entry.id, entry.title));

  // 敏感能力：默认取设置里的值（用户主动配置），会话级覆盖；ask 档走原生确认框。
  agent.setCaps(appSettings.caps || {});
  agent.setCapGuard((req) => confirmCap(req));

  const restored = agent.restoreSession();

  // 一个会话一个子代理管理器。工具闭包捕获这个 manager，
  // 所以父 Agent 调用 spawn_agent 时落进的就是本会话的池子。
  const manager = new SubAgentManager({
    sessionId: entry.id,
    factory: ({ id, task, seedFromParent }) => makeSubAgent(entry.id, id, task, { seedFromParent }),
    maxConcurrent: 4,
    maxTotal: 24,
  });
  agent.tools.registerTool('spawn_agent', (params, ctx) =>
    manager.spawn(params, ctx?.signal, ctx?.turn));
  // 模型也能查看、追加、打断子任务；面板和工具看到的是同一份状态。
  agent.tools.registerTool('list_subagents', async () => ({
    ok: true,
    agents: manager.listForModel(),
  }));
  agent.tools.registerTool('message_subagent', async (p) =>
    manager.message(p?.id, p?.message));
  agent.tools.registerTool('interrupt_subagent', async (p) => {
    const ok = manager.abort(p?.id);
    return { ok, error: ok ? undefined : '子代理不存在或已经结束' };
  });
  bindSubagents(entry.id, manager);

  sessions.set(entry.id, {
    id: entry.id,
    agent,
    manager,
    title: entry.title,
    busy: false,
    queue: new MessageQueue(),
    sessionCapsOverride: false,
    restored: restored.restored,
  });
  bind(entry.id, agent);
  return entry.id;
}

function createSession() {
  return bootSession(sessionStore.create());
}

/** 启动时把磁盘上的会话全部拉起来 */
function restoreAllSessions() {
  sessionStore.ensureFirst();
  for (const entry of sessionStore.list()) bootSession(entry);
}

function sessionList() {
  // 权限和 shell 是 Agent 实例级的，也就是每会话独立。
  // 这里必须一并返回，否则界面切换会话时会沿用上一个会话的按钮状态。
  return [...sessions.values()].map((s) => ({
    id: s.id,
    title: s.title,
    busy: s.busy,
    queue: s.queue.list(),
    messages: s.agent.history.length,
    model: s.agent.getModelInfo(),
    permission: s.agent.getPermissionMode(),
    shell: !!s.agent.getShellMode(),
    caps: s.agent.getCaps(),
    subagents: s.manager.list(),
  }));
}

function registerIpc() {
  ipcMain.handle('session:list', () => sessionList());
  // GUI 切回会话时重建消息区用。只给展示需要的字段，不暴露整个内部状态。
  ipcMain.handle('session:history', (_e, id) => {
    const rec = sessions.get(id);
    if (!rec) return [];
    return rec.agent.history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, text: String(m.content || '') }))
      .filter((m) => m.text.trim());
  });
  ipcMain.handle('session:new', () => {
    const id = createSession();
    return { ok: true, id, list: sessionList() };
  });
  ipcMain.handle('session:close', (_e, id) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    if (sessions.size <= 1) return { ok: false, error: '至少保留一个会话' };
    if (rec.busy) rec.agent.abort();
    rec.queue.clear();
    // 先解绑再关闭：closeAll 是异步的，期间子代理仍会 emit done，
    // 那些迟到事件会被转发到渲染进程，在已删除的会话下面重建孤儿记录。
    rec.manager?.removeAllListeners();
    rec.manager?.abortAll();
    rec.manager?.closeAll().catch(() => {});
    // bind() 在 agent 上挂了十几个转发监听；不解绑的话中止/迟到事件
    // 仍会发到已删除的 sessionId，渲染层会重建孤儿 buffer。
    rec.agent.removeAllListeners();
    rec.agent.closeMCP?.().catch(() => {});
    sessions.delete(id);
    sessionStore.remove(id);
    return { ok: true, list: sessionList() };
  });
  ipcMain.handle('session:rename', (_e, { id, title }) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false };
    rec.title = String(title || rec.title).slice(0, 40);
    sessionStore.rename(id, rec.title);
    return { ok: true, list: sessionList() };
  });

  function emitQueue(rec) {
    emit('session:updated', rec.id, {
      title: rec.title,
      busy: rec.busy,
      queue: rec.queue.list(),
    });
  }

  /** 真正跑一条消息；一条任务的状态不会外泄到下一条 */
  async function runMessage(rec, text) {
    if (rec.title === '新会话') {
      rec.title = String(text).replace(/\s+/g, ' ').trim().slice(0, 22);
      sessionStore.rename(rec.id, rec.title);
    }
    rec.busy = true;
    emitQueue(rec);
    try {
      await rec.agent.run(String(text));
      return { ok: true };
    } catch (err) {
      emit('error', rec.id, { message: err.message });
      return { ok: false, error: err.message };
    } finally {
      rec.busy = false;
      emitQueue(rec);
    }
  }

  /** 当前任务结束后按顺序消费队列；失败不阻断后面的消息 */
  async function drainQueue(rec) {
    while (!rec.busy && rec.queue.size() > 0) {
      const job = rec.queue.shift();
      emitQueue(rec);
      await runMessage(rec, job.text);
    }
  }

  ipcMain.handle('message:send', async (_e, { id, text }) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    const value = String(text || '');
    if (!value.trim()) return { ok: false, error: '空消息' };

    if (rec.busy) {
      if (appSettings.busyBehavior !== 'queue') {
        return { ok: false, error: '这个会话正在运行' };
      }
      const queued = rec.queue.enqueue(value);
      emitQueue(rec);
      return {
        ok: true, queued: true, queueId: queued.id,
        position: queued.position, queue: rec.queue.list(),
      };
    }

    const result = await runMessage(rec, value);
    // 运行期间可能有新消息入队，跑完立刻接着处理
    await drainQueue(rec);
    return { ...result, queue: rec.queue.list() };
  });

  ipcMain.handle('message:queue', (_e, id) => {
    const rec = sessions.get(id);
    return rec ? rec.queue.list() : [];
  });

  ipcMain.handle('message:queue-cancel', (_e, { id, queueId }) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    const removed = rec.queue.cancel(queueId);
    if (removed) emitQueue(rec);
    return { ok: removed, queue: rec.queue.list() };
  });

  ipcMain.handle('message:queue-clear', (_e, id) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    const removed = rec.queue.clear();
    if (removed) emitQueue(rec);
    return { ok: true, removed, queue: rec.queue.list() };
  });

  ipcMain.handle('message:abort', (_e, id) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    // 只中止当前这一条；队列保留，用户可以继续取消或清空
    if (rec.busy) rec.agent.abort();
    rec.manager?.abortAll();
    return { ok: true, queued: rec.queue.size() };
  });

  ipcMain.handle('subagent:list', (_e, id) => sessions.get(id)?.manager?.list() || []);
  ipcMain.handle('subagent:abort', (_e, { id, subId }) => {
    const manager = sessions.get(id)?.manager;
    if (!manager?.get(subId)) return { ok: false, error: '子代理不存在' };
    return manager.abort(subId)
      ? { ok: true }
      : { ok: false, error: '子代理已经结束' };
  });

  ipcMain.handle('model:info', (_e, id) => sessions.get(id)?.agent.getModelInfo() || null);
  ipcMain.handle('model:models', (_e, id) => sessions.get(id)?.agent.listModels() || []);
  ipcMain.handle('model:set', (_e, { id, model }) => {
    try { sessions.get(id)?.agent.useModel(model); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('provider:use', (_e, { id, providerId }) => {
    try {
      // 没有会话时也要记住选择，否则新建会话会退回旧的默认提供商
      store.setActive(providerId);
      sessions.get(id)?.agent.useProvider(providerId);
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('provider:list', () => store.list());
  ipcMain.handle('provider:catalog', () => CATALOG);
  ipcMain.handle('provider:add', (_e, { spec, catalogId }) => {
    try { return { ok: true, provider: store.add(spec || {}, { catalog: catalogId }) }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('provider:update', (_e, { id, patch }) => {
    try { return { ok: true, provider: store.update(id, patch) }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('provider:remove', (_e, id) => {
    try {
      for (const s of sessions.values()) {
        if (s.agent.providerId === id) {
          s.agent.providerId = null;
          s.agent.modelName = s.agent.config.model;
          s.agent.nativeTools = s.agent.config.enableNativeTools !== false;
          s.agent.emit('modelchange', s.agent.getModelInfo());
        }
      }
      return { ok: true, removed: store.remove(id) };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('agent:permission', (_e, { id, mode }) => {
    try { sessions.get(id)?.agent.setPermissionMode(mode); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('agent:shell', (_e, { id, enabled }) => {
    try { sessions.get(id)?.agent.setShellMode(!!enabled); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  });

  // ---------------------------------------------------------------- 技能与插件
  function skillState(id) {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    const agent = rec.agent;
    return {
      ok: true,
      skills: agent.listSkills(),
      tools: agent.tools.listTools(),
      pluginTools: agent.pluginToolNames || [],
      errors: agent.pluginErrors || [],
    };
  }

  function reloadAllSkills() {
    for (const rec of sessions.values()) {
      try { rec.agent._reloadSkills?.(); } catch { /* 单个会话失败不影响其他 */ }
    }
  }

  ipcMain.handle('skills:list', (_e, { id }) => skillState(id));

  ipcMain.handle('skills:toggle', (_e, { id, name, active }) => {
    const agent = sessions.get(id)?.agent;
    if (!agent) return { ok: false, error: '会话不存在' };
    const changed = active ? agent.activateSkill(name) : agent.deactivateSkill(name);
    if (!changed) return { ok: false, error: `没有这个技能：${name}` };
    return skillState(id);
  });

  ipcMain.handle('skills:install', async (_e, { id }) => {
    const agent = sessions.get(id)?.agent;
    if (!agent) return { ok: false, error: '会话不存在' };
    const picked = await dialog.showOpenDialog(win, {
      title: '选择技能目录（目录里要有 skill.md）',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
    try {
      agent.installSkill(picked.filePaths[0]);
      reloadAllSkills();
      return skillState(id);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('skills:remove', (_e, { id, name }) => {
    const agent = sessions.get(id)?.agent;
    if (!agent) return { ok: false, error: '会话不存在' };
    try {
      agent.removeSkill(name);
      reloadAllSkills();
      return skillState(id);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // 会话级敏感能力：不写盘，关掉会话就没了。
  ipcMain.handle('agent:caps', (_e, { id, caps }) => {
    try {
      const rec = sessions.get(id);
      if (!rec) return { ok: false, error: '会话不存在' };
      const result = rec.agent.setCaps(caps || {});
      // 会话级显式覆盖：之后改全局默认不能把专家模式冲掉
      rec.sessionCapsOverride = true;
      return { ok: true, caps: result };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // 渲染层可以主动请求授权确认（例如测试或设置预览）；
  // 工具执行时的 ask 档直接走 confirmCap，不经过渲染层，避免被模型伪造。
  ipcMain.handle('cap:confirm', async (_e, req) => confirmCap(req || {}));
  ipcMain.handle('app:open-external', (_e, url) => shell.openExternal(url));
  // 版本号只有一个来源：package.json。界面上的 vX.Y.Z 从这里取，不再手写
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    name: app.getName(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    workspace: process.cwd(),
  }));

  // ---------------------------------------------------------- 撤销 / 审批 / 设置
  ipcMain.handle('agent:undo', (_e, id) => {
    const rec = sessions.get(id);
    if (!rec) return { ok: false, error: '会话不存在' };
    const r = rec.agent.undo(1);
    return {
      ok: r.undone > 0,
      ...(r.blocked ? { error: r.reason || '文件已被改动，撤销取消' } : {}),
      ...(r.failed ? { error: r.reason || '撤销失败，已恢复到撤销前状态' } : {}),
      ...r,
    };
  });
  ipcMain.handle('agent:undo-depth', (_e, id) => sessions.get(id)?.agent.undoDepth() ?? 0);

  ipcMain.handle('approval:respond', (_e, { id, approved }) => {
    const resolve = pendingApprovals.get(id);
    if (resolve) {
      pendingApprovals.delete(id);
      resolve(!!approved);
    }
    return { ok: true };
  });

  ipcMain.handle('settings:get', () => ({
    autoApprove: !!appSettings.autoApprove,
    theme: appSettings.theme || 'starlight',
    icon: appSettings.icon || 'trails',
    showSteps: appSettings.showSteps !== false,
    busyBehavior: appSettings.busyBehavior === 'notify' ? 'notify' : 'queue',
    caps: {
      secretPaths: appSettings.caps?.secretPaths || 'deny',
      inlineCode: appSettings.caps?.inlineCode || 'deny',
      network: appSettings.caps?.network || 'deny',
    },
  }));
  ipcMain.handle('settings:set', (_e, patch) => {
    // caps 必须深合并：只改一项时浅合并会把另外两项的持久默认值冲成 undefined
    if (patch && patch.caps) {
      patch = { ...patch, caps: { ...(appSettings.caps || {}), ...patch.caps } };
    }
    appSettings = { ...appSettings, ...patch };
    writeSettings(appSettings);
    // 设置里的敏感能力是"默认档"，只应用到没有会话级覆盖的会话。
    if (patch && patch.caps) {
      for (const s of sessions.values()) {
        if (!s.sessionCapsOverride) s.agent.setCaps(patch.caps);
      }
    }
    if (patch && patch.theme) {
      applyNativeTheme(patch.theme);
      applyTitleBar(patch.theme);
    }
    if (patch && patch.icon) applyIcon(patch.icon);
    return { ok: true, settings: appSettings };
  });

  // ---------------------------------------------------------- 卸载
  // NSIS 安装本身会注册卸载器；这个入口给用户一个明确的「卸载」按钮。
  // 只读查询 + 调用，不在这里直接删文件，避免误删。
  const findUninstaller = () => {
    const dir = path.dirname(process.execPath);
    const candidates = [
      path.join(dir, 'Uninstall Astronomos.exe'),
      path.join(dir, 'uninstall.exe'),
      path.join(dir, 'Uninstall.exe'),
    ];
    return candidates.find((p) => fs.existsSync(p)) || candidates[0];
  };
  ipcMain.handle('app:uninstall-info', () => {
    const uninstaller = findUninstaller();
    return { available: fs.existsSync(uninstaller), path: uninstaller };
  });
  ipcMain.handle('app:uninstall', () => {
    const uninstaller = findUninstaller();
    if (!fs.existsSync(uninstaller)) {
      return { ok: false, error: `找不到卸载器：${uninstaller}。便携版直接删除程序目录即可。` };
    }
    // 不加 /S：让用户走 NSIS 自己的确认流程，避免误删
    require('child_process').spawn(uninstaller, [], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
  });
}

function createWindow() {
  const bar = TITLEBAR_COLORS[appSettings.theme] || TITLEBAR_COLORS.starlight;
  const saved = appSettings.window || {};
  const bounds = safeBounds(saved.bounds);
  // 打包后 exe 已经带图标；开发态要显式指定，否则任务栏是 Electron 默认的原子图
  const iconPath = iconPathFor(appSettings.icon);

  win = new BrowserWindow({
    ...bounds,
    minWidth: 860, minHeight: 560,
    backgroundColor: bar.color, title: 'Astronomos',
    ...(iconPath ? { icon: iconPath } : {}),
    // 隐藏系统标题栏，改用页面内的自绘条；窗口按钮仍由系统绘制在右侧
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: bar.color, symbolColor: bar.symbolColor, height: 38 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
      // 不加载拼写词典：输入框是任务指令/代码，拼写检查没有价值还拖慢启动。
      spellcheck: false,
    },
  });
  if (saved.maximized) {
    win.maximize();
  } else {
    // 构造器里的 width/height 会按窗口边框重算一遍，实测每启动一次长 2px。
    // setContentBounds 是幂等的，用它把尺寸精确钉回去（四个字段必须齐全）。
    const cur = win.getContentBounds();
    win.setContentBounds({
      x: Number.isFinite(bounds.x) ? Math.round(bounds.x) : cur.x,
      y: Number.isFinite(bounds.y) ? Math.round(bounds.y) : cur.y,
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
  }
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
  win.on('resize', rememberBoundsSoon);
  win.on('move', rememberBoundsSoon);
  win.on('close', rememberBounds);

  // 开发自检：ASTRO_CAPTURE=<png 路径> 启动会把界面截图存下来再退出。
  // ASTRO_CAPTURE_JS 可以在截图前执行一段脚本，用来把界面切到某个状态（比如打开设置面板）。
  if (process.env.ASTRO_CAPTURE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.ASTRO_CAPTURE_JS) {
            await win.webContents.executeJavaScript(process.env.ASTRO_CAPTURE_JS);
            await new Promise((r) => setTimeout(r, 400));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.ASTRO_CAPTURE, img.toPNG());
        } catch { /* 无显示环境下截不到就算了 */ }
        app.quit();
      }, 1500);
    });
  }
}

app.whenReady().then(() => {
  // 默认的 File/Edit/View/Window 菜单对这个应用没用，去掉
  Menu.setApplicationMenu(null);

  // ready 之后路径才是应用自己的目录
  appSettings = { autoApprove: false, theme: 'starlight', icon: 'trails', ...readSettings() };
  sessionStore = new GuiSessionStore(userData());

  applyNativeTheme(appSettings.theme);
  registerIpc();
  restoreAllSessions();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => {
  // 起不来就别留个没窗口的后台进程吊在那儿，用户会以为双击没反应
  console.error('启动失败：', err);
  try {
    dialog.showErrorBox('Astronomos 启动失败', String(err && err.stack || err));
  } catch { /* 连对话框都弹不出来就只能退出 */ }
  app.exit(1);
});

app.on('window-all-closed', () => {
  for (const s of sessions.values()) {
    s.agent.closeMCP?.().catch(() => {});
    s.manager?.closeAll().catch(() => {});
  }
  // 会话都归还引用后池子应该已经空了，这里再兜一次底，别留下孤儿进程
  require('../plugins/mcp-pool').closeAll().catch(() => {});
  if (process.platform !== 'darwin') app.quit();
});
