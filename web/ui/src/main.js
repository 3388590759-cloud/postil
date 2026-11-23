// Postil 窗口入口：启动、快捷键、状态栏、菜单、来自 Rust 的事件
import { invoke, on, report, label } from './ipc.js';
import { $, basename, toast, fmtInt } from './util.js';
import { TabManager } from './tabs.js';
import { appearance } from './docview.js';
import { showMenu, closeMenu } from './menu.js';
import { Sidebar } from './sidebar.js';
import { FindBar } from './find.js';
import { lightboxKey, lightboxOpen, lightboxState, closeLightbox, copyImage, useClipboard } from './lightbox.js';
import { VERSION } from './version.js';

const MODE_NAMES = { read: '阅读', source: '源码', split: '分屏' };
let init = null;
let readyResolve;
const ready = new Promise((r) => { readyResolve = r; });

// ---------- 外观：跟随系统明暗 ----------
const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
function applyScheme() {
  appearance.scheme = darkMq.matches ? 'dark' : 'light';
  document.documentElement.dataset.scheme = appearance.scheme;
  document.documentElement.dataset.theme = appearance.theme;
}
applyScheme();
darkMq.addEventListener('change', () => {
  applyScheme();
  for (const t of mgr.tabs) if (t.view && t.view.data) t.view.rerenderDiagrams();
});

// ---------- 标签、侧栏、查找、状态栏 ----------
const mgr = new TabManager({
  tabsEl: $('#tabs'),
  viewsEl: $('#views'),
  onActive: (t) => { updateChrome(t); sidebar.setView(t && t.view); find.retarget(); },
  onCommand: (name) => runCommand(name),
  onRendered: () => { sidebar.refresh(); find.retarget(); },
  extraState: () => ({ side: sidebar.prefs() }),
});
const sidebar = new Sidebar($('#sidebar'), {
  onLayout: () => updateChrome(mgr.active()),
  onChange: () => mgr.changed(true),
});
const find = new FindBar(() => activeView());

let lastTitle = '';
function updateChrome(t) {
  const tab = t || null;
  const view = tab && tab.view;
  const d = view && view.data;
  // 标题
  let title = 'Postil';
  if (tab && tab.path) title = `${basename(tab.path)} - Postil`;
  else if (mgr.workspace) title = `${basename(mgr.workspace)} - Postil`;
  if (title !== lastTitle) { lastTitle = title; document.title = title; invoke('set_title', { title }).catch(() => {}); }
  $('#side-btn').classList.toggle('on', sidebar.shown());
  // 模式按钮
  const mode = tab && tab.path ? tab.mode : null;
  for (const b of document.querySelectorAll('#modes button')) {
    b.classList.toggle('on', b.dataset.mode === mode);
    b.disabled = !mode;
  }
  // 状态栏
  const sb = $('#statusbar');
  sb.classList.toggle('empty', !d);
  $('#sb-enc').textContent = d ? d.encoding + (d.bom ? ' BOM' : '') + (d.lossy ? ' ⚠' : '') : '';
  $('#sb-enc').title = d && d.lossy ? '有无法解码的字节，可能选错了编码。点击以其他编码重新打开' : '编码：点击以其他编码重新打开';
  $('#sb-eol').textContent = d ? d.eol : '';
  $('#sb-mode').textContent = mode ? MODE_NAMES[mode] : '';
  const s = view && view.stats;
  $('#sb-words').textContent = !s ? '' : s.lines != null ? `${fmtInt(s.lines)} 行` : `${fmtInt(s.chars)} 字 · 约 ${s.minutes} 分钟`;
  $('#sb-zoom').textContent = d ? Math.round((tab.zoom || 1) * 100) + '%' : '';
}

// ---------- 命令 ----------
function activeView() {
  const t = mgr.active();
  return t && t.view ? t.view : null;
}

function setMode(mode) {
  const v = activeView();
  if (v) v.setMode(mode);
}

function zoomBy(d) {
  const v = activeView();
  if (v) v.setZoom(d === 0 ? 1 : (v.tab.zoom || 1) + d);
}

async function reopenClosed() {
  try {
    const r = await invoke('reopen_closed');
    if (!r) { toast('没有最近关闭的标签'); return; }
    if (r.tab) mgr.add([r.tab], { index: r.index });
  } catch (e) { toast(String(e), { error: true }); }
}

async function fileTypesMenu() {
  let st = null;
  try { st = await invoke('file_types', { action: 'status' }); } catch { /* 忽略 */ }
  if (!st || !st.supported) { toast('文件关联目前只支持 Windows'); return; }
  const run = async (action, done) => {
    try {
      const r = await invoke('file_types', { action });
      toast(done(r));
    } catch (e) { toast(String(e), { error: true }); }
  };
  if (!st.registered || st.stale) {
    await run('register', () => '已注册。请在打开的“默认应用”设置里，把 .md 等类型设为用 Postil 打开');
  } else {
    showMenu([
      { title: '已注册到“打开方式”' },
      { label: '打开系统默认应用设置', action: () => run('settings', () => '请在设置里把 .md 等类型设为用 Postil 打开') },
      { label: '重新注册', action: () => run('register', () => '已重新注册') },
      { label: '取消文件关联', action: () => run('unregister', () => '已取消文件关联') },
    ], $('#menu-btn'), { align: 'right' });
  }
}

function runCommand(name) {
  switch (name) {
    case 'open': return invoke('pick_and_open', { folder: false }).catch((e) => toast(String(e), { error: true }));
    case 'openFolder': return invoke('pick_and_open', { folder: true }).catch((e) => toast(String(e), { error: true }));
    case 'newTab': return mgr.newTab();
    case 'newWindow': return invoke('new_window').catch((e) => toast(String(e), { error: true }));
    case 'closeTab': return mgr.closeActiveOrWindow();
    case 'reopen': return reopenClosed();
    case 'fileTypes': return fileTypesMenu();
    case 'about': return toast(`Postil ${VERSION} · 数据目录：${init ? init.dataDir : ''}${init && init.portable ? '（便携模式）' : ''}`, { ms: 6000 });
    case 'find': return activeView() && activeView().data ? find.open() : null;
    case 'sidebar': return sidebar.toggle();
    default: return null;
  }
}

function mainMenu() {
  showMenu([
    { label: '打开文件…', kbd: 'Ctrl+O', action: () => runCommand('open') },
    { label: '打开文件夹…', kbd: 'Ctrl+Shift+O', action: () => runCommand('openFolder') },
    { label: '新建标签', kbd: 'Ctrl+N', action: () => runCommand('newTab') },
    { label: '新建窗口', kbd: 'Ctrl+Shift+N', action: () => runCommand('newWindow') },
    { label: '重新打开关闭的标签', kbd: 'Ctrl+Shift+T', action: () => runCommand('reopen') },
    { sep: true },
    { label: '查找…', kbd: 'Ctrl+F', disabled: !(activeView() && activeView().data), action: () => runCommand('find') },
    { label: sidebar.shown() ? '收起侧栏' : '显示侧栏', kbd: 'Ctrl+B', action: () => runCommand('sidebar') },
    { sep: true },
    { label: '设为默认打开方式…', action: () => runCommand('fileTypes') },
    { sep: true },
    { label: '关于 Postil', action: () => runCommand('about') },
  ], $('#menu-btn'), { align: 'right' });
}

async function encodingMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  let list = [];
  try { list = await invoke('encodings'); } catch { /* 忽略 */ }
  showMenu([
    { title: '以其他编码重新打开' },
    ...list.map((name) => ({ label: name, checked: v.data.encoding === name, action: () => v.reload(name) })),
    { sep: true },
    { label: '自动识别', checked: !v.tab.encoding, action: () => v.reload(null) },
  ], { x: $('#sb-enc').getBoundingClientRect().left, y: $('#sb-enc').getBoundingClientRect().top - 4 });
}

function eolMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  showMenu([
    { title: `当前：${v.data.eol}` },
    { label: 'CRLF（Windows）', checked: v.data.eol === 'CRLF', disabled: true },
    { label: 'LF（Unix / macOS）', checked: v.data.eol === 'LF', disabled: true },
    { sep: true },
    { title: '转换换行符需要源码编辑，随编辑功能提供' },
  ], { x: $('#sb-eol').getBoundingClientRect().left, y: $('#sb-eol').getBoundingClientRect().top - 4 });
}

// ---------- 快捷键 ----------
/** Ctrl+B：阅读模式下开关侧栏；源码编辑器里留给“加粗”（F3，PRD §9.3） */
function sidebarKey() {
  const v = activeView();
  const inSource = document.activeElement && document.activeElement.closest && document.activeElement.closest('.pane-source');
  if (v && (v.tab.mode === 'source' || inSource)) return;
  sidebar.toggle();
}

window.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  const code = e.code;
  // 屏蔽会让页面跳走或丢状态的浏览器默认快捷键（含浏览器自带的查找 F3、Ctrl+G）
  if (e.key === 'F5' || e.key === 'F3' || e.key === 'BrowserBack' || e.key === 'BrowserForward' ||
      (ctrl && ['KeyR', 'KeyS', 'KeyU', 'KeyF', 'KeyG', 'KeyJ', 'KeyH', 'KeyL', 'KeyD', 'KeyB'].includes(code)) ||
      (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
    e.preventDefault();
  }
  // 看大图时按键先给灯箱
  if (lightboxOpen()) {
    if (lightboxKey(e)) { e.preventDefault(); e.stopPropagation(); return; }
    if (!ctrl) return;
  }
  if (e.key === 'F3') { find.step(e.shiftKey ? -1 : 1); e.stopPropagation(); return; }
  if (e.altKey && !ctrl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const v = activeView();
    if (v) { if (e.key === 'ArrowLeft') v.goBack(); else v.goForward(); }
    return;
  }
  if (e.key === 'Escape' && find.isOpen()) { find.close(); return; }
  if (e.key === 'Escape' && sidebar.closeFloat()) return;
  if (!ctrl) return;
  const shift = e.shiftKey;
  let handled = true;
  if (code === 'KeyF' && !shift) runCommand('find');
  else if (code === 'KeyB' && !shift) sidebarKey();
  else if (code === 'KeyO') runCommand(shift ? 'openFolder' : 'open');
  else if (code === 'KeyN') runCommand(shift ? 'newWindow' : 'newTab');
  else if (code === 'KeyW' || e.key === 'F4') runCommand('closeTab');
  else if (code === 'KeyT' && shift) runCommand('reopen');
  else if (code === 'Tab' || code === 'PageDown' || code === 'PageUp') mgr.step(code === 'PageUp' || (code === 'Tab' && shift) ? -1 : 1);
  else if (/^Digit[1-9]$/.test(code) && !shift) mgr.nth(code === 'Digit9' ? -1 : Number(code.slice(5)) - 1);
  else if (code === 'KeyE' && !shift) { const v = activeView(); if (v) setMode(v.tab.mode === 'read' ? 'source' : 'read'); }
  else if (code === 'Backslash') { const v = activeView(); if (v) setMode(v.tab.mode === 'split' ? 'read' : 'split'); }
  else if (code === 'Equal' || code === 'NumpadAdd') zoomBy(0.1);
  else if (code === 'Minus' || code === 'NumpadSubtract') zoomBy(-0.1);
  else if (code === 'Digit0' || code === 'Numpad0') zoomBy(0);
  else handled = false;
  if (handled) { e.preventDefault(); e.stopPropagation(); closeMenu(); }
}, true);

$('#views').addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  zoomBy(e.deltaY < 0 ? 0.1 : -0.1);
}, { passive: false });

// 鼠标侧键：站内跳转的后退 / 前进
window.addEventListener('mouseup', (e) => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  const v = activeView();
  if (v) { if (e.button === 3) v.goBack(); else v.goForward(); }
});

// 窗口宽度变化：重新判断宽表格要不要横向滚动
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { const v = activeView(); if (v && v.data) v.markTables(); }, 150);
});

// 自己的右键菜单：复制；在阅读视图的块上可以跳到源码对应行
window.addEventListener('contextmenu', (e) => {
  if (e.target.closest('input, textarea')) return;
  e.preventDefault();
  const sel = String(window.getSelection() || '');
  const items = [];
  if (sel) items.push({ label: '复制', kbd: 'Ctrl+C', action: () => navigator.clipboard.writeText(sel) });
  const v = activeView();
  const blk = v && v.data && !v.gated && v.content.contains(e.target) && e.target.closest('[data-line]');
  if (blk) {
    const line = v.lineAt(blk, e.clientY);
    items.push({ label: `在源码中查看（第 ${line + 1} 行）`, note: '双击', action: () => v.revealSource(line) });
  }
  if (v && v.data) items.push({ label: '查找…', kbd: 'Ctrl+F', action: () => runCommand('find') });
  if (!items.length) return;
  showMenu(items, { x: e.clientX, y: e.clientY });
});

// ---------- 界面按钮 ----------
$('#tab-new').addEventListener('click', () => runCommand('newTab'));
$('#side-btn').addEventListener('click', () => runCommand('sidebar'));
$('#menu-btn').addEventListener('click', mainMenu);
for (const b of document.querySelectorAll('#modes button')) b.addEventListener('click', () => setMode(b.dataset.mode));
$('#sb-mode').addEventListener('click', () => { const v = activeView(); if (v) setMode(v.tab.mode === 'read' ? 'source' : 'read'); });
$('#sb-zoom').addEventListener('click', () => zoomBy(0));
$('#sb-enc').addEventListener('click', encodingMenu);
$('#sb-eol').addEventListener('click', eolMenu);

// ---------- 来自 Rust 的事件 ----------
function dropOverlay(state) {
  $('#drop-overlay').hidden = state !== 'enter';
}

async function boot() {
  const t0 = performance.now();
  // 先注册监听再领取初始状态，避免漏掉就绪前后的打开请求
  await Promise.all([
    on('postil://open', async (p) => { await ready; mgr.handleOpen(p); }),
    on('postil://activate', async (p) => { await ready; mgr.activatePath(p.path, p.jump); }),
    on('postil://adopt-tab', async (p) => { await ready; mgr.adopt(p); }),
    on('postil://drag', (p) => dropOverlay(p.state)),
    on('postil://toast', (p) => toast(p.msg, { error: !!p.error })),
  ]);
  init = await invoke('init_window');
  mgr.workspace = init.workspace || null;
  sidebar.restore(init.side);
  if (init.tabs.length) {
    mgr.add(init.tabs, { activeIndex: init.active ?? init.tabs.length - 1, activate: true });
  } else {
    mgr.showStart();
    // 没有标签的窗口（只有工作区或全空）也上报一次，把启动时实际采用的侧栏设置记进本窗口的会话
    mgr.changed(true);
  }
  readyResolve();
  // 首屏渲染好再显示窗口，避免白屏闪烁；最多等 1.5 秒
  const v = activeView();
  if (v) await Promise.race([v.loading, new Promise((r) => setTimeout(r, 1500))]);
  await new Promise((r) => requestAnimationFrame(() => r()));
  await invoke('show_window');
  window.__postil.bootMs = performance.now() - t0;
}

// 测试与诊断入口
window.__postil = {
  label,
  ready,
  mgr,
  snapshot: () => mgr.snapshot(),
  active: () => {
    const t = mgr.active();
    if (!t) return null;
    const v = t.view;
    return {
      id: t.id, path: t.path, mode: t.mode, zoom: t.zoom, line: v && v.data ? v.currentLine() : t.line,
      loaded: !!(v && v.data), error: v ? v.error : null, encoding: v && v.data ? v.data.encoding : null,
      eol: v && v.data ? v.data.eol : null, lossy: v && v.data ? v.data.lossy : null, kind: v && v.data ? v.data.kind : null,
      stats: v ? v.stats : null, loadMs: v ? v.loadMs : null, loadedAt: v ? v.loadedAt : null,
      h1: v ? (v.content.querySelector('h1')?.textContent || null) : null,
      renderMs: v ? v.renderMs : null, renderSeq: v ? v.renderSeq : null, gated: v ? v.gated : null,
      srcCursor: v ? v.srcCursor : null, srcCol: v ? v.srcCol : null, size: v && v.data ? v.data.size : null,
      srcCaret: v && !v.srcCaret.hidden ? { top: parseFloat(v.srcCaret.style.top), left: parseFloat(v.srcCaret.style.left), h: parseFloat(v.srcCaret.style.height) } : null,
    };
  },
  sidebar: () => sidebar.state(),
  toggleSidebar: (open) => sidebar.toggle(open),
  find: () => find.state(),
  findBar: find,
  lightbox: () => lightboxState(),
  closeLightbox,
  copyImage,
  useClipboard,
  status: () => Array.from(document.querySelectorAll('#statusbar .sb-item')).map((x) => x.textContent).filter(Boolean),
  detach: (id, x, y) => mgr.detach(mgr.tabs.find((t) => t.id === id), [x, y]),
  move: (id, to) => mgr.move(id, to),
  close: (id) => mgr.close(id),
  run: (name) => runCommand(name),
  setMode,
  zoomBy,
};

boot().catch((e) => {
  report(e);
  invoke('show_window').catch(() => {});
});
