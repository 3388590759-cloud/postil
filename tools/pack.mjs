#!/usr/bin/env node
// Windows 交付打包（需要先运行 node tools/build.mjs）
// zip 里是一个 Postil/ 文件夹：postil.exe、portable 标记（数据写在 exe 旁的 data\）、
// 许可证 LICENSE.txt、第三方许可证 THIRD-PARTY-NOTICES.txt、README.txt（zip 里的文件名都用 ASCII，避免解压后乱码）。
// NSIS 安装包使用同一个 EXE 和同一份许可证，并在需要时运行 Microsoft WebView2 引导程序。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kv = {};
for (const line of fs.readFileSync(path.join(root, 'VERSION'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([^#=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
  if (m) kv[m[1]] = m[2];
}
const version = kv.version;
const product = kv.product || 'Postil';
if (process.platform !== 'win32') throw new Error('目前只打包 Windows x64');

const exe = path.join(root, 'host', 'target', 'release', 'postil.exe');
if (!fs.existsSync(exe)) throw new Error('找不到 host/target/release/postil.exe，先运行 node tools/build.mjs');
// 确认 exe 就是当前版本
const out = execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
if (out !== `Postil ${version}`) throw new Error(`exe 版本是「${out}」，VERSION 是 ${version}；先重新构建`);

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'postil-pack-'));
const dir = path.join(stage, product);
fs.mkdirSync(dir);
fs.copyFileSync(exe, path.join(dir, 'postil.exe'));
fs.writeFileSync(path.join(dir, 'portable'), '');
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dir, 'LICENSE.txt'));
fs.writeFileSync(path.join(dir, 'THIRD-PARTY-NOTICES.txt'), thirdPartyNotices());
fs.writeFileSync(path.join(dir, 'README.txt'), '\uFEFF' + [
  `Postil ${version}（Windows x64 便携版）`,
  '',
  '运行：双击 postil.exe。需要 Microsoft Edge WebView2 Runtime（Windows 11 自带；Windows 10 若打不开，请从微软官网安装）。',
  '数据：会话、阅读记录、设置和未保存内容的备份保存在本文件夹的 data\\ 里。删掉 portable 文件后改存到 %APPDATA%\\Postil。',
  '更新：帮助 → 检查更新。手动更新请退出 Postil，解压新版文件覆盖原目录，保留 portable 标记和 data\\。',
  '如出现 Windows SmartScreen 提示，从正式发布页核对包的 SHA-256 后，选择「更多信息 → 仍要运行」。',
  '打开方式：菜单 ⋯ → 设为默认打开方式；或在命令行运行 postil.exe --register-file-types。移动文件夹后需要重新注册。',
  '命令行：postil.exe --help',
  '',
  '许可证：GPL-3.0（LICENSE.txt）；第三方组件的许可证见 THIRD-PARTY-NOTICES.txt。',
  '',
].join('\r\n'));

const rel = path.join(root, 'release');
fs.mkdirSync(rel, { recursive: true });
const zip = path.join(rel, `${product}-Portable_V${version}.zip`);
const setup = path.join(rel, `${product}-Setup_V${version}.exe`);
const pluginZip = path.join(rel, `${product}-Claude-Code_V${version}.zip`);
try {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, ['-a', '-c', '-f', zip, '-C', stage, product], { stdio: 'inherit' });
  buildInstaller(setup, dir);
  const plugin = path.join(stage, 'claude-plugin');
  const pluginFiles = ['.claude-plugin/plugin.json', '.mcp.json', 'README.md', 'skills/postil-review/SKILL.md'];
  const configuredPlugin = path.join(root, 'tools', 'claude-plugin');
  for (const name of pluginFiles) {
    const destination = path.join(plugin, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(configuredPlugin, name), destination);
  }
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(plugin, 'LICENSE.txt'));
  execFileSync(tar, ['-a', '-c', '-f', pluginZip, '-C', plugin, ...pluginFiles, 'LICENSE.txt'], { stdio: 'inherit' });
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
for (const file of [zip, setup, pluginZip]) {
  console.log(`${path.relative(root, file)}（${(fs.statSync(file).size / 1024 / 1024).toFixed(1)} MiB）`);
}

function buildInstaller(output, payload) {
  const bootstrapper = path.join(root, 'host', 'target', 'installer', 'MicrosoftEdgeWebView2Setup.exe');
  fs.mkdirSync(path.dirname(bootstrapper), { recursive: true });
  const prepare = `
    $ErrorActionPreference = 'Stop'
    $bootstrapper = $env:POSTIL_BUNDLE_BOOTSTRAPPER
    if (!(Test-Path -LiteralPath $bootstrapper)) {
      $download = $bootstrapper + '.download.exe'
      Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $download
      Move-Item -LiteralPath $download -Destination $bootstrapper
    }
    $sig = Get-AuthenticodeSignature -LiteralPath $bootstrapper
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation(?:,|$)') {
      throw 'WebView2 bootstrapper Authenticode validation failed.'
    }
  `;
  const windowsPowerShell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const shellEnv = { ...process.env, POSTIL_BUNDLE_BOOTSTRAPPER: bootstrapper };
  // Let Windows PowerShell load its own security module when launched from PowerShell 7.
  for (const name of Object.keys(shellEnv)) {
    if (name.toLowerCase() === 'psmodulepath') delete shellEnv[name];
  }
  execFileSync(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command', prepare], {
    env: shellEnv,
    stdio: 'inherit',
  });
  const systemNsis = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS', 'makensis.exe');
  const makensis = process.env.NSIS_PATH ? path.join(process.env.NSIS_PATH, 'makensis.exe') :
    fs.existsSync(systemNsis) ? systemNsis : 'makensis.exe';
  execFileSync(makensis, [
    '/INPUTCHARSET', 'UTF8',
    `/DPOSTIL_VERSION=${version}`, `/DPOSTIL_OUTPUT=${output}`,
    `/DPOSTIL_ICON=${path.join(root, 'host', 'icons', 'icon.ico')}`,
    `/DPOSTIL_PAYLOAD=${payload}`, `/DWEBVIEW_SETUP=${bootstrapper}`,
    path.join(root, 'tools', 'postil-setup.nsi'),
  ], { stdio: 'inherit' });
}

/** 运行时用到的全部第三方组件（前端 npm 包 + Rust crate）的许可证全文 */
function thirdPartyNotices() {
  const parts = [`Postil ${version} 使用的第三方组件及其许可证`, '='.repeat(60), ''];
  // 前端：tools/fetch-vendor.mjs 已把许可证收集到 web/ui/vendor/LICENSES
  const lic = path.join(root, 'web', 'ui', 'vendor', 'LICENSES');
  for (const f of fs.readdirSync(lic).sort()) {
    parts.push(`---- npm：${f.replace(/\.txt$/, '')} ----`, '', fs.readFileSync(path.join(lic, f), 'utf8').trim(), '');
  }
  const fonts = path.join(root, 'web', 'ui', 'fonts');
  for (const name of fs.readdirSync(fonts).filter(f => f.endsWith('-OFL.txt')).sort()) {
    parts.push(`---- 字体：${name.replace(/-OFL\.txt$/, '')}（SIL OFL 1.1） ----`, '',
      fs.readFileSync(path.join(fonts, name), 'utf8').trim(), '');
  }
  // Rust：编译进 exe 的依赖（不含仅构建期使用的 build-dependencies）
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc'],
    { cwd: path.join(root, 'host'), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
  const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const stack = [meta.resolve.root];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id).deps) {
      if (d.dep_kinds.some((k) => k.kind === null || k.kind === 'normal')) stack.push(d.pkg);
    }
  }
  seen.delete(meta.resolve.root);
  const list = [...seen].map((id) => pkgs.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  for (const p of list) {
    const dir = path.dirname(p.manifest_path);
    const files = fs.readdirSync(dir).filter((n) => /^(LICEN[CS]E|COPYING|NOTICE|UNLICENSE)/i.test(n)).sort();
    parts.push(`---- crate：${p.name} ${p.version}（${p.license || p.license_file || '未声明'}）${p.repository ? ' ' + p.repository : ''} ----`, '');
    for (const f of files) {
      const full = path.join(dir, f);
      if (fs.statSync(full).isFile()) parts.push(fs.readFileSync(full, 'utf8').trim(), '');
    }
    if (!files.length) parts.push(`（crate 未附带许可证文件，许可证：${p.license || '未声明'}）`, '');
  }
  console.log(`第三方许可证：npm ${fs.readdirSync(lic).length} 个，Rust crate ${list.length} 个`);
  return parts.join('\r\n');
}
