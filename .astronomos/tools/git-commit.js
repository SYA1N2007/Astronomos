'use strict';

/**
 * 示例工具插件：git 提交。
 *
 * 插件接口：
 *   name      — 工具名
 *   description — 描述（会进 schema）
 *   schema    — OpenAI function calling 格式（或简单格式，loader 会规范化）
 *   execute   — 异步执行函数，接收 (params, ctx)
 *
 * ctx 包含：
 *   policy.workspaceRoot — 工作区根目录
 *   policy — 完整策略对象
 */

const { execFile } = require('child_process');

module.exports = {
  name: 'git_commit',
  description: 'Stage and commit all changes with a given message. Only use when the user explicitly asks to commit.',
  schema: {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Stage and commit all changes with a given message.',
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'Commit message.',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
    },
  },
  execute: async (params) => {
    return new Promise((resolve) => {
      execFile('git', ['add', '-A'], { cwd: process.cwd() }, (err) => {
        if (err) {
          resolve({ ok: false, error: `git add 失败：${err.message}` });
          return;
        }
        execFile('git', ['commit', '-m', params.message || 'update'], { cwd: process.cwd() }, (err2) => {
          if (err2) {
            resolve({ ok: false, error: `git commit 失败：${err2.message}` });
            return;
          }
          resolve({ ok: true, message: params.message || 'update' });
        });
      });
    });
  },
};
