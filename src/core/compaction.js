'use strict';

/**
 * 上下文压缩（compaction）。
 *
 * 原版是 history.slice(-50)，直接把开头切掉 —— 而被切掉的恰好是任务目标和
 * 最初约束。长任务跑到后面 agent 就会忘记"别动这个文件"这类设定。
 *
 * 这里的做法：
 *   1. 第一条用户消息（原始目标）永远逐字保留，不参与摘要
 *   2. 中间部分交给模型摘要成结构化要点（目标/约束/已改文件/待办）
 *   3. 最近 N 条消息逐字保留，保证短期连贯
 *
 * 摘要是可注入的，方便测试时不依赖真实 LLM。
 */

const { estimateMessages } = require('./tokens');
const { COMPACTION_SYSTEM_PROMPT } = require('../prompts/compaction');

const DEFAULT_KEEP_RECENT = 6;

// 兼容旧引用名；提示词本体在 src/prompts/compaction.js
const COMPACT_SYSTEM = COMPACTION_SYSTEM_PROMPT;

/**
 * 判断是否需要压缩。
 * @param {Array} history
 * @param {object} opts
 * @param {number} opts.maxTokens     上下文预算
 * @param {number} [opts.threshold]   触发的比例，默认 0.75
 * @param {number} [opts.reserve]     给回复预留的 token，默认 2048
 */
function shouldCompact(history, opts = {}) {
  const { maxTokens, threshold = 0.75, reserve = 2048 } = opts;
  if (!maxTokens) return false;
  const used = estimateMessages(history);
  return used > (maxTokens - reserve) * threshold;
}

/** 把中间消息渲染成纯文本，供摘要使用 */
function renderForSummary(messages) {
  const parts = [];
  for (const m of messages) {
    const role = m.role === 'tool'
      ? `tool:${m.toolName || 'tool'}`
      : m.role;
    let body = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    // 单条过长时截断，避免摘要请求本身爆掉
    if (body.length > 4000) body = body.slice(0, 4000) + '\n...[truncated]';
    parts.push(`[${role}]\n${body}`);
  }
  return parts.join('\n\n');
}

/**
 * 从尾部取最近 N 条，保证不以孤立的 tool 结果开头。
 */
function takeRecent(history, keepRecent) {
  let start = Math.max(0, history.length - keepRecent);

  // 不能从孤立的 tool 结果开始 —— 原生 API 要求 tool 消息前面有对应的
  // assistant(tool_calls)。往前找到发起它的 assistant 消息。
  if (history[start]?.role === 'tool') {
    const id = history[start].toolCallId;
    for (let i = start - 1; i >= 0; i--) {
      const m = history[i];
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)
        && m.toolCalls.some((tc) => tc.id === id)) {
        start = i;
        break;
      }
    }
  }

  // 反过来：如果起点是带 toolCalls 的 assistant，但它的 tool 结果落在被压缩的
  // 那一侧，就要把这一段整体后移，避免产生没有结果的悬空调用。
  if (history[start]?.role === 'assistant' && Array.isArray(history[start].toolCalls)
    && history[start].toolCalls.length) {
    const ids = new Set(history[start].toolCalls.map((tc) => tc.id));
    const following = history.slice(start + 1).filter((m) => m.role === 'tool');
    const covered = following.filter((m) => ids.has(m.toolCallId));
    if (covered.length < history[start].toolCalls.length) {
      start = Math.min(history.length, start + 1 + following.length);
    }
  }

  return { recent: history.slice(start), start };
}

/**
 * @param {object} opts
 * @param {Array}  opts.history
 * @param {number} [opts.keepRecent]
 * @param {(text: string) => Promise<string>} opts.summarize  注入的摘要函数
 * @returns {Promise<{ history: Array, compacted: boolean, dropped: number, summary: string }>}
 */
async function compactHistory(opts) {
  const {
    history,
    keepRecent = DEFAULT_KEEP_RECENT,
    summarize,
  } = opts;

  if (!Array.isArray(history) || history.length <= keepRecent + 2) {
    return { history, compacted: false, dropped: 0, summary: '' };
  }

  // 1) 原始目标：第一条 user 消息，逐字保留
  const firstUserIdx = history.findIndex((m) => m.role === 'user');
  const goal = firstUserIdx >= 0 ? history[firstUserIdx] : null;
  const goalIdx = firstUserIdx >= 0 ? firstUserIdx : 0;

  // 2) 最近若干条
  const { recent, start } = takeRecent(history, keepRecent);

  // 3) 中间需要摘要的部分（排除已被 goal / recent 覆盖的）
  const middle = history.slice(goalIdx + 1, start);
  if (middle.length === 0) {
    return { history, compacted: false, dropped: 0, summary: '' };
  }

  const text = renderForSummary(middle);
  let summary = '';
  try {
    summary = await summarize(text);
  } catch (err) {
    // 摘要失败不能中断任务 —— 退化为保留最近消息
    return {
      history: [goal, ...recent].filter(Boolean),
      compacted: true,
      dropped: middle.length,
      summary: '',
      error: err.message,
    };
  }

  const summaryMsg = {
    role: 'user',
    content: `[CONTEXT SUMMARY — earlier turns were compacted]\n${summary.trim()}`,
  };

  const next = [];
  if (goal) next.push(goal);
  next.push(summaryMsg);
  for (const m of recent) next.push(m);

  return {
    history: next,
    compacted: true,
    dropped: middle.length,
    summary,
  };
}

module.exports = {
  compactHistory,
  shouldCompact,
  takeRecent,
  renderForSummary,
  COMPACT_SYSTEM,
  DEFAULT_KEEP_RECENT,
};
