#!/usr/bin/env node
// 构建 Postil：按根目录 VERSION 同步版本号 → 准备前端第三方库 → cargo build
// 用法：
//   node tools/build.mjs            发布构建，产物 host/target/release/postil.exe
//   node tools/build.mjs --debug    调试构建（带控制台窗口）
//   node tools/build.mjs --check    只检查各处版本号是否一致，不构建
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

const verText = fs.readFileSync(path.join(root, 'VERSION'), 'utf8');
const m = /^\s*version\s*=\s*(\S+)\s*$/m.exec(verText);
if (!m) throw new Error('VERSION 里没有 version = x.y.z');
const version = m[1];

// 需要同步版本号的文件：[相对路径, 匹配版本号的正则（第 1 组是版本号）]
const targets = [
  ['host/Cargo.toml', /^(?:version\s*=\s*")([^"]+)(?:")/m],
  ['host/tauri.conf.json', /"version"\s*:\s*"([^"]+)"/],
  ['web/package.json', /"version"\s*:\s*"([^"]+)"/],
  ['web/ui/src/version.js', /VERSION\s*=\s*'([^']+)'/],
  ['tools/claude-plugin/.claude-plugin/plugin.json', /"version"\s*:\s*"([^"]+)"/],
];

let mismatch = 0;
for (const [rel, re] of targets) {
  const file = path.join(root, rel);
  const text = fs.readFileSync(file, 'utf8');
  const hit = re.exec(text);
  if (!hit) throw new Error(`${rel} 里找不到版本号`);
  if (hit[1] === version) continue;
  if (args.has('--check')) {
    console.error(`版本不一致：${rel} 是 ${hit[1]}，VERSION 是 ${version}`);
    mismatch++;
    continue;
  }
  const start = hit.index + hit[0].indexOf(hit[1]);
  fs.writeFileSync(file, text.slice(0, start) + version + text.slice(start + hit[1].length));
  console.log(`已同步 ${rel}：${hit[1]} → ${version}`);
}
// package-lock.json 顶层和 packages[""] 各有一处版本号，按 npm 的格式整体重写
{
  const rel = 'web/package-lock.json';
  const file = path.join(root, rel);
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cur = [lock.version, lock.packages?.['']?.version];
  if (cur.some((v) => v !== version)) {
    if (args.has('--check')) {
      console.error(`版本不一致：${rel} 是 ${cur.join(' / ')}，VERSION 是 ${version}`);
      mismatch++;
    } else {
      lock.version = version;
      if (lock.packages?.['']) lock.packages[''].version = version;
      fs.writeFileSync(file, JSON.stringify(lock, null, 2) + '\n');
      console.log(`已同步 ${rel}：${cur[0]} → ${version}`);
    }
  }
}

if (args.has('--check')) {
  if (mismatch) process.exit(1);
  console.log(`版本号一致：${version}`);
  process.exit(0);
}

// 第三方库缺任何一部分（包括后来加入的编辑器 cm/）就重新生成
const vendor = path.join(root, 'web', 'ui', 'vendor');
const chartWorker = path.join(vendor, 'charts', 'worker.js');
if (!['postil-vendor.js', 'mermaid.min.js', 'cm/editor.js', 'charts/worker.js', 'charts/ready', 'LICENSES/markdown-it-mark-4.0.0.txt'].every((f) => fs.existsSync(path.join(vendor, f))) ||
    fs.statSync(path.join(vendor, 'postil-vendor.js')).mtimeMs < fs.statSync(path.join(root, 'web/vendor-src/entry.mjs')).mtimeMs ||
    fs.statSync(chartWorker).mtimeMs < fs.statSync(path.join(root, 'web/vendor-src/charts.mjs')).mtimeMs ||
    ['editor.mjs', 'editor-actions.mjs'].some(name => fs.statSync(path.join(vendor, 'cm/editor.js')).mtimeMs <
      fs.statSync(path.join(root, 'web/vendor-src', name)).mtimeMs) ||
    !fs.existsSync(path.join(vendor, 'LICENSES', 'replit_codemirror-vim-6.4.0.txt'))) {
  execSync('node tools/fetch-vendor.mjs', { cwd: root, stdio: 'inherit' });
}

const release = !args.has('--debug');
execSync(`cargo build ${release ? '--release' : ''}`, { cwd: path.join(root, 'host'), stdio: 'inherit' });
const exe = path.join(root, 'host', 'target', release ? 'release' : 'debug', process.platform === 'win32' ? 'postil.exe' : 'postil');
const size = fs.statSync(exe).size;
console.log(`\nPostil ${version}：${path.relative(root, exe)}（${(size / 1024 / 1024).toFixed(1)} MB）`);
