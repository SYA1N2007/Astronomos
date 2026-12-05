'use strict';

/**
 * 斜杠面板 —— 输入 `/` 后浮在输入框上方的可搜索列表。
 *
 * 对应 WorkBuddy 的「/ 调用技能与指令」：一个框里同时搜命令和技能，
 * 上下键选，Tab/Enter 确认。
 *
 * 这里只有纯函数：给 entries 和 query，返回过滤结果和渲染行。
 * 状态（当前选中项）放在 app.js 里，便于测试时直接构造。
 */

const A = require('./ansi');

/** 内置命令。usage 只影响插入输入框的内容。 */
const COMMANDS = [
  { name: 'access', desc: '权限模式：仅工作区 / 完全访问' },
  { name: 'shell', desc: 'shell 模式开关：允许管道 / 重定向' },
  { name: 'steps', desc: '折叠 / 展开工具步骤分组' },
  { name: 'provider', desc: '模型提供商：列表 / 添加 / 切换 / 删除' },
  { name: 'undo', desc: '撤销本会话最近的文件写入' },
  { name: 'add', desc: '添加文件到上下文', usage: '<路径>' },
  { name: 'files', desc: '查看已添加的附件' },
  { name: 'drop', desc: '清除所有附件' },
  { name: 'skill', desc: '技能：激活 / 停用 / 添加 / 删除', usage: '[名称 | add <路径> | rm <名称>]' },
  { name: 'model', desc: '切换模型', usage: '<名称>' },
  { name: 'theme', desc: '切换主题', usage: '[名称]' },
  { name: 'clear', desc: '清屏' },
  { name: 'reset', desc: '重置上下文' },
  { name: 'help', desc: '命令列表' },
  { name: 'exit', desc: '退出' },
];

/**
 * 命令 + 技能合成一份候选列表。
 * @param {Array<{name:string, description?:string, active?:boolean}>} skills
 */
function buildEntries(skills = []) {
  const cmds = COMMANDS.map((c) => ({
    kind: 'command',
    name: c.name,
    desc: c.desc,
    insert: '/' + c.name + (c.usage ? ' ' : ''),
    label: '/' + c.name,
  }));

  const sk = skills.map((s) => ({
    kind: 'skill',
    name: s.name,
    desc: s.description || '',
    insert: `/skill ${s.name}`,
    label: s.name,
    active: !!s.active,
  }));

  // 命令在前，技能在后；技能保持加载顺序
  return cmds.concat(sk);
}

/**
 * 输入是否处于「面板态」：`/` 开头且尚未打空格。
 * `/model ` 之后就不再弹面板，避免干扰参数输入。
 */
function paletteQuery(value) {
  if (typeof value !== 'string') return null;
  const m = /^\/([^\s]*)$/.exec(value);
  return m ? m[1] : null;
}

/**
 * `/model <query>` 打开模型候选面板。
 * 和斜杠命令面板互斥：一旦打了空格就进入模型模式。
 */
function modelPickerQuery(value) {
  if (typeof value !== 'string') return null;
  const m = /^\/model\s+(.*)$/.exec(value);
  return m ? m[1] : null;
}

/** 把模型目录变成面板候选；目录外的输入也作为一个可选项 */
function buildModelEntries(models, query = '') {
  const names = Array.isArray(models) ? models.slice() : [];
  if (query && !names.some((n) => n.toLowerCase() === query.toLowerCase())) {
    names.unshift(query);
  }
  return names.map((name, i) => ({
    kind: 'model',
    name,
    desc: i === 0 && query && name.toLowerCase() === query.toLowerCase()
      ? '使用这个模型 ID'
      : '模型目录',
    insert: `/model ${name}`,
    label: name,
  }));
}

/** 子串匹配，名称优先于描述 */
function filterEntries(entries, query) {
  const q = String(query || '').toLowerCase();
  if (!q) return entries;

  const byName = [];
  const byDesc = [];
  for (const e of entries) {
    const n = e.name.toLowerCase();
    if (n.includes(q)) { byName.push(e); continue; }
    if (e.desc && e.desc.toLowerCase().includes(q)) byDesc.push(e);
  }
  // 前缀命中的排最前，便于 `/re` 直达 reset
  byName.sort((a, b) => {
    const ap = a.name.toLowerCase().startsWith(q) ? 0 : 1;
    const bp = b.name.toLowerCase().startsWith(q) ? 0 : 1;
    return ap - bp;
  });
  return byName.concat(byDesc);
}

/**
 * 渲染成终端行。宽度不够时截断描述，不折行——面板保持固定高度。
 * @returns {string[]}
 */
function renderPalette(entries, index, t, width, maxRows = 6) {
  if (!entries.length) return [];

  // 选中项始终可见：以它为中心开一个窗口
  const rows = Math.min(maxRows, entries.length);
  let start = 0;
  if (entries.length > rows) {
    start = Math.max(0, Math.min(index - Math.floor(rows / 2), entries.length - rows));
  }
  const visible = entries.slice(start, start + rows);

  const out = [];
  visible.forEach((e, i) => {
    const realIdx = start + i;
    const selected = realIdx === index;
    const marker = selected ? '▸ ' : '  ';
    const tag = e.kind === 'skill' ? (e.active ? '● ' : '○ ') : '  ';
    const left = marker + tag + e.label;
    const descW = Math.max(4, width - A.stringWidth(left) - 3);
    const desc = e.desc
      ? (A.stringWidth(e.desc) > descW ? A.truncate(e.desc, descW) : e.desc)
      : '';

    if (selected) {
      const line = A.bg(t.panel) + A.fg(t.accent) + left + A.reset
        + A.bg(t.panel) + ' ' + A.fg(t.fgStrong) + desc + A.reset;
      out.push(A.padEnd(line, width));
    } else {
      out.push(' ' + A.fg(t.fgStrong) + left + A.reset
        + ' ' + A.fg(t.muted) + A.dim + desc + A.reset);
    }
  });

  // 底部提示：还有多少没显示
  if (entries.length > rows) {
    const more = entries.length - rows;
    out.push('  ' + A.fg(t.faint) + A.dim + `… 还有 ${more} 项，继续输入以缩小范围` + A.reset);
  }
  return out;
}

module.exports = {
  COMMANDS,
  buildEntries,
  paletteQuery,
  modelPickerQuery,
  buildModelEntries,
  filterEntries,
  renderPalette,
};
