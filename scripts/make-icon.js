'use strict';

/**
 * 生成应用图标。
 *
 * 用 Electron 自己渲染 256×256 的 PNG（透明底），再用 nativeImage 缩出
 * 16/24/32/48/64/128/256 七个尺寸，最后打包成 ICO。
 * 之所以不手写光栅化：图标有渐变和发光，用浏览器渲染既省事又好看。
 *
 * 产出：
 *   build/icon.ico          —— 烧进 exe 和安装包的那一个（用 --variant 选）
 *   build/icon.png          —— 同一张图的 256 版本，文档/非 Windows 用
 *   build/icons/<v>.png     —— 所有变体的 128 版本，运行时 setIcon 用
 *
 * 用法：
 *   npx electron scripts/make-icon.js
 *   npx electron scripts/make-icon.js --variant=astrolabe
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, nativeImage } = require('electron');

const VARIANTS = require(path.join(__dirname, '..', 'src', 'gui', 'icon-variants.js'));

const OUT_DIR = path.join(__dirname, '..', 'build');
const ICONS_DIR = path.join(OUT_DIR, 'icons');
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const RUNTIME_SIZE = 128;

const arg = process.argv.find((a) => a.startsWith('--variant='));
const CHOSEN = arg ? arg.split('=')[1] : 'trails';
if (!VARIANTS[CHOSEN]) {
  console.error(`未知图标变体：${CHOSEN}（可选：${Object.keys(VARIANTS).join(' / ')}）`);
  process.exit(1);
}

/** 一块 256×256 的图标瓦片。simple=true 用给小尺寸的简化版（无发光、线条更粗）。 */
function tile(variant, simple = false) {
  const v = VARIANTS[variant];
  const glyph = simple && v.simpleGlyph ? v.simpleGlyph : v.glyph;
  const filter = simple ? 'none' : `drop-shadow(0 0 ${v.blur || 14}px ${v.glow})`;
  return `<div class="tile">
    <div class="bg" style="background:${v.bg};border-radius:${v.radius || '58px'}">
      <svg width="${v.size || 164}" height="${v.size || 164}" viewBox="0 0 16 16" style="color:${v.fg};filter:${filter}">${glyph}</svg>
    </div>
  </div>`;
}

/** 把所有瓦片拼成一张网格页。只导航一次，避免反复加载隐藏窗口触发 Chromium 的 viz 错误。 */
function sheet(tiles, cols) {
  const rows = Math.ceil(tiles.length / cols);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: transparent; overflow: hidden; }
  .sheet { display: grid; grid-template-columns: repeat(${cols}, 256px); }
  .tile { width: 256px; height: 256px; position: relative; }
  .bg {
    position: absolute; inset: 0; border-radius: 58px;
    display: flex; align-items: center; justify-content: center;
    box-shadow: inset 0 2px 10px rgba(255,255,255,.10);
  }
</style></head><body><div class="sheet">${tiles.join('')}</div></body></html>`
  + `<!-- ${rows} rows -->`;
}

/** 把若干 PNG buffer 打成 ICO（Vista 起支持内嵌 PNG，不用 BMP 那套老格式） */
function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);      // reserved
  header.writeUInt16LE(1, 2);      // type = icon
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  entries.forEach((e, i) => {
    const p = i * 16;
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p + 0);  // 0 表示 256
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p + 1);
    dir.writeUInt8(0, p + 2);        // 调色板数
    dir.writeUInt8(0, p + 3);        // reserved
    dir.writeUInt16LE(1, p + 4);     // color planes
    dir.writeUInt16LE(32, p + 6);    // bits per pixel
    dir.writeUInt32LE(e.png.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += e.png.length;
  });

  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

app.whenReady().then(async () => {
  fs.mkdirSync(ICONS_DIR, { recursive: true });

  // 所有图块排进一张页面，只加载一次，再按矩形逐个截出来。
  // 之前每个变体单独 loadURL，加载到第六次左右 Chromium 就会抛 UnknownVizError。
  const jobs = [];
  for (const name of Object.keys(VARIANTS)) {
    jobs.push({ name, simple: false });
    if (VARIANTS[name].simpleGlyph) jobs.push({ name, simple: true });
  }

  const COLS = 3;
  const rows = Math.ceil(jobs.length / COLS);
  const win = new BrowserWindow({
    width: COLS * 256, height: rows * 256, show: false, frame: false,
    transparent: true, backgroundColor: '#00000000',
    webPreferences: { offscreen: false },
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    sheet(jobs.map((j) => tile(j.name, j.simple)), COLS),
  ));
  // 等一帧，确保渐变和阴影都画完了
  await new Promise((r) => setTimeout(r, 500));

  const rendered = {};
  const simple = {};
  for (let i = 0; i < jobs.length; i++) {
    const { name, simple: isSimple } = jobs[i];
    const rect = { x: (i % COLS) * 256, y: Math.floor(i / COLS) * 256, width: 256, height: 256 };
    const shot = await win.webContents.capturePage(rect);
    const img = nativeImage.createFromBuffer(shot.toPNG());
    if (img.isEmpty()) throw new Error(`变体 ${name}${isSimple ? '（简化版）' : ''} 渲染结果为空`);
    if (isSimple) simple[name] = img;
    else rendered[name] = img;
  }
  win.destroy();

  for (const name of Object.keys(VARIANTS)) {
    // 运行时 setIcon 用的小图，128 对任务栏足够，体积只有 256 的三分之一
    fs.writeFileSync(
      path.join(ICONS_DIR, `${name}.png`),
      rendered[name].resize({ width: RUNTIME_SIZE, height: RUNTIME_SIZE, quality: 'best' }).toPNG(),
    );
  }

  const base = rendered[CHOSEN];
  fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), base.toPNG());
  // 小尺寸优先用简化版，否则 16px 下三条轨道会糊成一团白斑
  const smallBase = simple[CHOSEN] || base;
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(
    SIZES.map((size) => ({
      size,
      png: (size <= 24 ? smallBase : base)
        .resize({ width: size, height: size, quality: 'best' }).toPNG(),
    })),
  ));

  console.log(`变体：${Object.keys(VARIANTS).join(' / ')}（本次选中 ${CHOSEN} = ${VARIANTS[CHOSEN].name}）`);
  console.log(`build/icon.ico   ${SIZES.join('/')}`);
  console.log(`build/icons/     ${Object.keys(VARIANTS).length} 个 ${RUNTIME_SIZE}px PNG`);

  app.quit();
}).catch((err) => {
  console.error('生成图标失败：', err && err.stack || err);
  app.exit(1);
});
