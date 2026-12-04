'use strict';

/**
 * 把 CLI 打成单个 Windows exe：astronomos.exe
 *
 * 两步：
 *   1. esbuild 把所有源码内联成一个 CommonJS 文件（SEA 只打包入口，
 *      不打包依赖，所以必须先 bundle）
 *   2. Node 22 的 Single Executable Applications 生成 blob，
 *      再用 postject 注入 node.exe
 *
 * 用法：npm run build:exe
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const bundle = path.join(dist, 'bundle.cjs');
const blob = path.join(dist, 'sea-prep.blob');
const config = path.join(dist, 'sea-config.json');
const exe = path.join(dist, 'astronomos.exe');

const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
}

fs.mkdirSync(dist, { recursive: true });

console.log('[1/4] esbuild: 内联源码');
const esbuild = path.join(root, 'node_modules', '.bin', 'esbuild');
run(esbuild, [
  path.join(root, 'src', 'cli.js'),
  '--bundle',
  '--platform=node',
  '--target=node22',
  '--format=cjs',
  `--outfile=${bundle}`,
  '--log-level=warning',
]);

console.log('[2/4] 生成 SEA blob');
fs.writeFileSync(config, JSON.stringify({
  main: path.relative(root, bundle).replace(/\\/g, '/'),
  output: path.relative(root, blob).replace(/\\/g, '/'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: true,
}, null, 2) + '\n');
run(process.execPath, ['--experimental-sea-config', path.relative(root, config)]);

console.log('[3/4] 复制 node.exe 并注入 blob');
fs.copyFileSync(process.execPath, exe);
const postject = path.join(root, 'node_modules', '.bin', 'postject');
run(postject, [
  exe, 'NODE_SEA_BLOB', blob,
  '--sentinel-fuse', FUSE,
]);

console.log(`[4/4] 完成：${exe}`);
console.log(`     ${(fs.statSync(exe).size / 1024 / 1024).toFixed(1)} MB`);
console.log('');
console.log('把 dist/astronomos.exe 放到任意目录，双击即可打开 TUI。');
console.log('配置仍写在 ~/.astronomos/，工作区默认是 exe 所在目录。');
