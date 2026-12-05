'use strict';

/**
 * 图标变体。单一事实来源：构建脚本和渲染进程都从这里取。
 *
 * 每个变体 = 一条 16×16 视口里的 glyph 路径 + 一套配色。
 * 外层那个圆角方块由渲染管线统一套上，所以加一个新图标只要在这里加一条，
 * 构建脚本、设置面板、运行时切换都会自动跟上。
 *
 * 设计约束：16px 下要能认出来，所以只用最少的线条，细节一多就糊成一团。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ICON_VARIANTS = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  // 默认配色：深空底 + 星光金，和默认主题同一套
  const DEEP = {
    fg: '#E3B341',
    bg: 'radial-gradient(125% 125% at 28% 18%, #23355A 0%, #16233C 32%, #0B1220 66%, #060A12 100%)',
    glow: 'rgba(227,179,65,.50)',
  };
  // 冷白配色：深灰蓝底 + 冷白细线。底色不能用纯黑，会显得比图标本身还重。
  // 线条也不能发光——对比过 Electron 默认图标，它的线是锐利的，带光晕就糊了。
  const COLD = {
    fg: '#D8ECF6',
    bg: 'radial-gradient(125% 125% at 30% 22%, #343B49 0%, #272C37 42%, #1C2028 100%)',
    glow: 'rgba(216,236,246,0)',
    blur: 0,
    radius: '50%',
    size: 186,
  };

  return {
    trails: {
      ...COLD,
      name: '星轨',
      hint: '三轨道与节点',
      // 三条椭圆互成 60° 绕中心，整体倾斜 18° 打破对称。
      // 三个节点落在椭圆的长轴端点上（之前随手填的坐标是浮空的），而且用实心。
      // 试过画成「在节点处收尾的弧」，弧线方向算反会变成乱线，不如完整椭圆干净。
      // 线条粗细对着 Electron 默认图标调：它的线大约是图标宽度的 2%。
      glyph: `<g transform="rotate(-18 8 8)">
          <g fill="none" stroke="currentColor" stroke-width="0.5" stroke-linecap="round">
            <ellipse cx="8" cy="8" rx="6.5" ry="2.65"/>
            <ellipse cx="8" cy="8" rx="6.5" ry="2.65" transform="rotate(60 8 8)"/>
            <ellipse cx="8" cy="8" rx="6.5" ry="2.65" transform="rotate(120 8 8)"/>
          </g>
          <g fill="currentColor">
            <circle cx="1.5" cy="8" r="0.88"/>
            <circle cx="11.25" cy="13.63" r="0.88"/>
            <circle cx="11.25" cy="2.37" r="0.88"/>
          </g>
        </g>
        <circle cx="8" cy="8" r="0.7" fill="currentColor"/>`,
      simpleGlyph: `<ellipse cx="8" cy="8" rx="6.4" ry="3.3" fill="none"
          stroke="currentColor" stroke-width="0.9" transform="rotate(-28 8 8)"/>
        <circle cx="8" cy="8" r="1.1" fill="currentColor"/>`,
    },
    star: {
      ...DEEP,
      name: '星光',
      hint: '四角星',
      glyph: '<path d="M8 1.1l1.95 5.25 5.25 1.95-5.25 1.95L8 15.5l-1.95-5.25L.8 8.3l5.25-1.95z" fill="currentColor"/>',
    },
    armillary: {
      ...DEEP,
      name: '浑仪',
      hint: '三层浑环',
      glyph: `<circle cx="8" cy="8" r="6.05" fill="none" stroke="currentColor" stroke-width="1.15"/>
        <ellipse cx="8" cy="8" rx="6.05" ry="2.5" fill="none" stroke="currentColor" stroke-width="1" transform="rotate(-24 8 8)"/>
        <ellipse cx="8" cy="8" rx="2.5" ry="6.05" fill="none" stroke="currentColor" stroke-width="1" transform="rotate(-24 8 8)"/>
        <circle cx="8" cy="8" r="1" fill="currentColor"/>`,
    },
    astrolabe: {
      ...DEEP,
      name: '星盘',
      hint: '环与照准线',
      // 照准线不能顶到外环，否则整张图会被读成"禁止"标志
      glyph: `<circle cx="8" cy="8" r="6.15" fill="none" stroke="currentColor" stroke-width="1.25"/>
        <circle cx="8" cy="8" r="3.5" fill="none" stroke="currentColor" stroke-width="0.8" opacity=".55"/>
        <path d="M8 3.9v8.2M3.9 8h8.2" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/>
        <circle cx="8" cy="8" r="1.15" fill="currentColor"/>`,
    },
    orbit: {
      ...DEEP,
      name: '轨道',
      hint: '行星与轨道',
      // 轨道要压扁、卫星要偏到右侧，否则"大圆 + 椭圆"会被读成一只眼睛
      glyph: `<ellipse cx="8" cy="8" rx="6.8" ry="2.4" fill="none" stroke="currentColor" stroke-width="1.15" transform="rotate(-25 8 8)"/>
        <circle cx="8" cy="8" r="1.8" fill="currentColor"/>
        <circle cx="13.85" cy="6.6" r="0.95" fill="currentColor"/>`,
    },
  };
}));
