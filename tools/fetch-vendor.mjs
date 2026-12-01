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

/** 依赖目录不存在，或某个直接依赖没装、版本和锁文件对不上（例如从旧版本的构建目录升级，旧 node_modules 里没有新增的 CodeMirror） */
function depsStale() {
  if (!fs.existsSync(nm)) return true;
  const pkg = JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(web, 'package-lock.json'), 'utf8')).packages || {};
  return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((n) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(nm, n, 'package.json'), 'utf8')).version !== lock[`node_modules/${n}`]?.version;
    } catch {
      return true;
    }
  });
}

if (depsStale()) {
  console.log('安装依赖：npm ci');
  execSync('npm ci --no-audit --no-fund', { cwd: web, stdio: 'inherit' });
}
const require = createRequire(path.join(web, 'package.json'));
const esbuild = require('esbuild');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const { metafile } = esbuild.buildSync({
  entryPoints: [path.join(web, 'vendor-src', 'entry.mjs')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome110', 'safari16'],
  charset: 'utf8',
  legalComments: 'none',
  outfile: path.join(out, 'postil-vendor.js'),
  absWorkingDir: web,
  metafile: true,
});

// 源码编辑器 CodeMirror 6（按需加载）：ES 模块 + 代码分割，代码块里各语言的解析器各自一个分块，用到才加载
const editor = esbuild.buildSync({
  entryPoints: [path.join(web, 'vendor-src', 'editor.mjs')],
  bundle: true,
  minify: true,
  format: 'esm',
  splitting: true,
  target: ['chrome110', 'safari16'],
  charset: 'utf8',
  legalComments: 'none',
  outdir: path.join(out, 'cm'),
  entryNames: 'editor',
  chunkNames: 'chunks/[name]-[hash]',
  absWorkingDir: web,
  metafile: true,
});

// Mermaid（按需加载）
const charts = esbuild.buildSync({
  entryPoints: [path.join(web, 'vendor-src', 'charts.mjs')], bundle: true, minify: true,
  format: 'esm', splitting: true, conditions: ['worker'], target: ['chrome110', 'safari16'],
  define: { 'process.env.NODE_ENV': '"production"' }, charset: 'utf8', legalComments: 'none',
  outdir: path.join(out, 'charts'), entryNames: 'worker', chunkNames: '[name]-[hash]',
  absWorkingDir: web, metafile: true,
});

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

// 第三方许可证随包发布：按实际打进 vendor 的包收集，不维护手写清单。
// 来源：postil-vendor.js 和 cm/（编辑器）的 esbuild 输入；mermaid.min.js 是预编译包，自带的依赖从它的 source map 里取。
// 找不到包或许可证文件就报错退出，升级依赖时不会悄悄漏掉声明
const lic = path.join(out, 'LICENSES');
fs.mkdirSync(lic, { recursive: true });
const pkgDirs = new Set();
const problems = [];
// 路径里最深一层 node_modules/<包>：[包目录, 包名]（scoped 包取两段）
const pkgOf = (p) => {
  const m = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(p.split(path.sep).join('/'));
  return m ? [m[1], m[2]] : [null, null];
};
for (const f of [...Object.keys(metafile.inputs), ...Object.keys(editor.metafile.inputs), ...Object.keys(charts.metafile.inputs)]) {
  const [dir] = pkgOf(f);
  if (dir) pkgDirs.add(path.resolve(web, dir));
}
pkgDirs.add(path.join(nm, 'mermaid'));
const map = JSON.parse(fs.readFileSync(path.join(nm, 'mermaid', 'dist', 'mermaid.min.js.map'), 'utf8'));
const mermaidPkgs = new Set();
for (const src of map.sources) {
  if (/^(\.\.\/)+parser\//.test(src)) mermaidPkgs.add('@mermaid-js/parser'); // mermaid 仓库里的兄弟包
  const [, name] = pkgOf(src);
  if (name) mermaidPkgs.add(name);
}
for (const name of mermaidPkgs) {
  const dir = [path.join(nm, 'mermaid', 'node_modules', name), path.join(nm, name)]
    .find((d) => fs.existsSync(path.join(d, 'package.json')));
  if (dir) pkgDirs.add(dir);
  else problems.push(`${name}：mermaid.min.js 打包了它，但本地没有安装（在 web/package.json 的 devDependencies 里按同版本补上）`);
}
for (const dir of [...pkgDirs].sort()) {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const names = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isFile());
  const files = names.filter((n) => /^(UN)?(LICEN[CS]E|COPYING|NOTICE)/i.test(n)).sort();
  let text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
  if (name === '@viz-js/viz') {
    text = fs.readFileSync(path.join(web, 'vendor-src', 'licenses', 'viz-js.txt'), 'utf8');
  } else if (!files.length) {
    // 少数包（如 fastdom）只在 README 的 License 一节里写许可证全文
    const readme = names.find((n) => /^readme(\.|$)/i.test(n));
    const sec = readme && /^(?:#{1,6}\s*licen[cs]e\s*$|licen[cs]e\r?\n=+\s*$)([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/im.exec(fs.readFileSync(path.join(dir, readme), 'utf8'));
    if (sec && /copyright/i.test(sec[1])) text = `（摘自 ${name} 的 ${readme}）\n\n${sec[1].trim()}`;
    else { problems.push(`${name}：没有许可证文件`); continue; }
  }
  const base = name.replace(/[@/]/g, '_').replace(/^_+|_+$/g, '');
  fs.writeFileSync(path.join(lic, `${base}-${version}.txt`), text + '\n');
}
if (problems.length) {
  console.error('第三方许可证收集失败：\n  ' + problems.join('\n  '));
  process.exit(1);
}
console.log(`第三方许可证：${fs.readdirSync(lic).length} 个 npm 包（postil-vendor.js ${Object.keys(metafile.inputs).length} 个输入文件，` +
  `编辑器 ${Object.keys(editor.metafile.inputs).length} 个输入文件，mermaid.min.js 含 ${mermaidPkgs.size} 个依赖包）`);

let total = 0, count = 0;
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else { total += fs.statSync(p).size; count++; }
  }
})(out);
console.log(`vendor：${count} 个文件，共 ${(total / 1024 / 1024).toFixed(2)} MB`);
fs.writeFileSync(path.join(out, 'charts', 'ready'), '1\n');
