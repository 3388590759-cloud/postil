#!/usr/bin/env node
// 从 web/package.json 锁定版本的 npm 包生成 web/ui/vendor/（不入 git）。
// 用法：node tools/fetch-vendor.mjs
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');
const nm = path.join(web, 'node_modules');
const out = path.join(web, 'ui', 'vendor');

if (!fs.existsSync(nm)) {
  console.log('安装依赖：npm ci');
  execSync('npm ci --no-audit --no-fund', { cwd: web, stdio: 'inherit' });
}
const require = createRequire(path.join(web, 'package.json'));
const esbuild = require('esbuild');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

esbuild.buildSync({
  entryPoints: [path.join(web, 'vendor-src', 'entry.mjs')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome110', 'safari16'],
  charset: 'utf8',
  legalComments: 'none',
  outfile: path.join(out, 'postil-vendor.js'),
  absWorkingDir: web,
});

// Mermaid（按需加载）
fs.copyFileSync(path.join(nm, 'mermaid', 'dist', 'mermaid.min.js'), path.join(out, 'mermaid.min.js'));

// KaTeX：样式 + woff2 字体（浏览器优先用 woff2，其他格式不会被请求）
const kOut = path.join(out, 'katex');
fs.mkdirSync(path.join(kOut, 'fonts'), { recursive: true });
let css = fs.readFileSync(path.join(nm, 'katex', 'dist', 'katex.min.css'), 'utf8');
css = css.replace(/,\s*url\(fonts\/[^)]+\.(woff|ttf)\)\s*format\("(woff|truetype)"\)/g, '');
fs.writeFileSync(path.join(kOut, 'katex.min.css'), css);
for (const f of fs.readdirSync(path.join(nm, 'katex', 'dist', 'fonts'))) {
  if (f.endsWith('.woff2')) fs.copyFileSync(path.join(nm, 'katex', 'dist', 'fonts', f), path.join(kOut, 'fonts', f));
}

// 第三方许可证随包发布
const lic = path.join(out, 'LICENSES');
fs.mkdirSync(lic, { recursive: true });
const pkgs = ['markdown-it', 'markdown-it-cjk-friendly', 'markdown-it-anchor', 'markdown-it-task-lists', 'markdown-it-footnote',
  'markdown-it-front-matter', '@vscode/markdown-it-katex', 'katex', 'mermaid', 'highlight.js', 'dompurify', 'morphdom'];
for (const p of pkgs) {
  const dir = path.join(nm, p);
  const f = fs.readdirSync(dir).find((n) => /^(UN)?(LICEN[CS]E|COPYING)/i.test(n));
  const ver = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  const name = p.replace(/[@/]/g, '_').replace(/^_+|_+$/g, '');
  if (f) fs.copyFileSync(path.join(dir, f), path.join(lic, `${name}-${ver}.txt`));
  else console.warn(`警告：${p} 没有许可证文件`);
}

let total = 0, count = 0;
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else { total += fs.statSync(p).size; count++; }
  }
})(out);
console.log(`vendor：${count} 个文件，共 ${(total / 1024 / 1024).toFixed(2)} MB`);
