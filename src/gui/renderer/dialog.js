'use strict';

/**
 * 页内提示与对话框。
 *
 * 原生 alert/confirm/prompt 会弹出系统窗口，和整套自绘界面格格不入，
 * 而且阻塞渲染进程。这里用同一套 modal 样式做替代：
 *   UI.toast(msg, 'ok' | 'err' | 'info')
 *   await UI.confirm({ title, text, okText, danger })
 *   await UI.prompt({ title, text, value, placeholder })
 */
const UI = (() => {
  const $ = (id) => document.getElementById(id);

  const ICON = {
    ok: '<svg class="ico ico-sm" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"/></svg>',
    err: '<svg class="ico ico-sm" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    info: '<svg class="ico ico-sm" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7.4v3.4M8 5.4v.6"/></svg>',
  };

  // ---------------------------------------------------------------- toast

  let seq = 0;
  function toast(message, kind = 'info', ms = 3600) {
    const stack = $('toast-stack');
    if (!stack) return;
    const el = document.createElement('div');
    const id = ++seq;
    el.className = `toast ${kind}`;
    el.dataset.id = String(id);
    el.innerHTML = `<span class="toast-ico">${ICON[kind] || ICON.info}</span>
      <span class="toast-text"></span>
      <button class="toast-close" aria-label="关闭">${ICON.err}</button>`;
    // 文案走 textContent，避免把错误信息里的尖括号当标签
    el.querySelector('.toast-text').textContent = String(message ?? '');
    el.querySelector('.toast-close').addEventListener('click', () => dismiss(el));
    stack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('in'));
    const timer = setTimeout(() => dismiss(el), ms);
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    return el;
  }

  function dismiss(el) {
    if (!el || el.dataset.gone) return;
    el.dataset.gone = '1';
    el.classList.remove('in');
    setTimeout(() => el.remove(), 200);
  }

  // ---------------------------------------------------------------- 对话框

  let resolver = null;
  let mode = 'confirm';

  function open(opts) {
    // 连点「删除」之类的按钮会开两次对话框；如果直接覆盖 resolver，
    // 第一个 Promise 永远没人 resolve，调用方就卡在那儿了。
    if (resolver) {
      const old = resolver;
      resolver = null;
      old(mode === 'prompt' ? null : false);
    }
    mode = opts.input ? 'prompt' : 'confirm';
    $('dialog-title').textContent = opts.title || (mode === 'prompt' ? '输入' : '确认');
    $('dialog-text').textContent = opts.text || '';
    $('dialog-text').hidden = !opts.text;

    const input = $('dialog-input');
    input.hidden = !opts.input;
    input.value = opts.value ?? '';
    input.placeholder = opts.placeholder || '';

    const ok = $('dialog-ok');
    ok.textContent = opts.okText || (mode === 'prompt' ? '确定' : '确定');
    ok.classList.toggle('danger-solid', !!opts.danger);
    $('dialog-cancel').textContent = opts.cancelText || '取消';
    $('dialog-cancel').hidden = opts.cancelable === false;

    $('dialog-mask').hidden = false;
    // 让 Esc/Enter 只作用于对话框
    (opts.input ? input : ok).focus();
    if (opts.input) input.select();

    return new Promise((resolve) => { resolver = resolve; });
  }

  function close(result) {
    if (resolver) { const r = resolver; resolver = null; r(result); }
    $('dialog-mask').hidden = true;
  }

  function confirmDialog(opts = {}) {
    return open({ ...opts, input: false }).then((v) => v === true);
  }

  function promptDialog(opts = {}) {
    return open({ ...opts, input: true }).then((v) => (typeof v === 'string' ? v : null));
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('dialog-ok').addEventListener('click', () => {
      close(mode === 'prompt' ? $('dialog-input').value : true);
    });
    $('dialog-cancel').addEventListener('click', () => close(mode === 'prompt' ? null : false));
    $('dialog-mask').addEventListener('click', (e) => {
      if (e.target === $('dialog-mask')) close(mode === 'prompt' ? null : false);
    });
    document.addEventListener('keydown', (e) => {
      if ($('dialog-mask').hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); close(mode === 'prompt' ? null : false); }
      if (e.key === 'Enter') { e.preventDefault(); close(mode === 'prompt' ? $('dialog-input').value : true); }
    }, true);
  });

  return { toast, confirm: confirmDialog, prompt: promptDialog };
})();
