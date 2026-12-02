'use strict';

/**
 * 主题。每个主题就是一组语义化颜色 token。
 * 想加新主题：往 THEMES 里加一个对象即可，其余代码不用动。
 *
 * 切换方式：
 *   AGENT_THEME=nord npm start
 *   或在 config 里改 ui.theme
 */

const THEMES = {
  // 默认暗色：接近 Tokyo Night / Codex 的观感
  dark: {
    name: 'dark',
    bg: '#0b0d10',
    panel: '#0f1318',
    fg: '#c9d1d9',
    fgStrong: '#e6edf3',
    muted: '#6e7681',
    faint: '#3d444d',
    border: '#232a33',
    accent: '#7aa2f7',
    accent2: '#bb9af7',
    user: '#7dcfff',
    agent: '#7aa2f7',
    tool: '#5eead4',
    ok: '#9ece6a',
    err: '#f7768e',
    warn: '#e0af68',
    code: '#a9b1d6',
    codeBg: '#161b22',
    selection: '#1f2937',
  },

  // 亮色
  light: {
    name: 'light',
    bg: '#fbfbfd',
    panel: '#f4f6f8',
    fg: '#24292f',
    fgStrong: '#0d1117',
    muted: '#6e7781',
    faint: '#afb8c1',
    border: '#d8dee4',
    accent: '#0969da',
    accent2: '#8250df',
    user: '#0550ae',
    agent: '#0969da',
    tool: '#0d7d6c',
    ok: '#1a7f37',
    err: '#cf222e',
    warn: '#9a6700',
    code: '#24292f',
    codeBg: '#f0f2f5',
    selection: '#eaeef2',
  },

  // Nord：低饱和冷色，长时间看不累
  nord: {
    name: 'nord',
    bg: '#2e3440',
    panel: '#333a47',
    fg: '#d8dee9',
    fgStrong: '#eceff4',
    muted: '#7b8699',
    faint: '#4c566a',
    border: '#434c5e',
    accent: '#88c0d0',
    accent2: '#b48ead',
    user: '#81a1c1',
    agent: '#88c0d0',
    tool: '#8fbcbb',
    ok: '#a3be8c',
    err: '#bf616a',
    warn: '#ebcb8b',
    code: '#d8dee9',
    codeBg: '#3b4252',
    selection: '#3b4252',
  },

  // 高对比：弱视/投影场景
  contrast: {
    name: 'contrast',
    bg: '#000000',
    panel: '#0a0a0a',
    fg: '#ffffff',
    fgStrong: '#ffffff',
    muted: '#b0b0b0',
    faint: '#606060',
    border: '#4a4a4a',
    accent: '#4da3ff',
    accent2: '#d08bff',
    user: '#5ad2ff',
    agent: '#4da3ff',
    tool: '#2ee6c8',
    ok: '#3ddc84',
    err: '#ff5f5f',
    warn: '#ffcc00',
    code: '#ffffff',
    codeBg: '#141414',
    selection: '#262626',
  },
};

const ALIASES = {
  '': 'dark', default: 'dark', night: 'dark', tokyonight: 'dark',
  day: 'light', bright: 'light',
  hc: 'contrast', 'high-contrast': 'contrast',
};

function resolveTheme(name) {
  const key = String(name || '').trim().toLowerCase();
  if (THEMES[key]) return THEMES[key];
  const alias = ALIASES[key];
  if (alias && THEMES[alias]) return THEMES[alias];
  return THEMES.dark;
}

function listThemes() {
  return Object.keys(THEMES);
}

module.exports = { THEMES, resolveTheme, listThemes };
