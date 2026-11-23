// Postil 窗口入口：启动、快捷键、状态栏、菜单、来自 Rust 的事件
import { invoke, on, report, label } from './ipc.js';
import { $, basename, toast, fmtInt } from './util.js';
import { TabManager } from './tabs.js';
import { appearance } from './docview.js';
import { showMenu, closeMenu } from './menu.js';
import { Sidebar } from './sidebar.js';
import { FindBar } from './find.js';
import { lightboxKey, lightboxOpen, lightboxState, closeLightbox, copyImage, useClipboard } from './lightbox.js';
import { ask, choose, dialogOpen, dialogState, answerDialog } from './dialog.js';
import { settings, applySettings, onSettings, setSettings } from './settings.js';
import { loadEditor } from './editor.js';
import { saveView, ENCODE_TARGETS } from './save.js';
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
  onCursor: (v) => updatePos(v),
  onEdited: (v) => find.edited(v),
  extraState: () => ({ side: sidebar.prefs() }),
});
const sidebar = new Sidebar($('#sidebar'), {
  onLayout: () => updateChrome(mgr.active()),
  onChange: () => mgr.changed(true),
});
const find = new FindBar(() => activeView());

onSettings(() => {
  for (const t of mgr.tabs) if (t.view) t.view.applySettings();
});

let lastTitle = '';
function updateChrome(t) {
  const tab = t || null;
  const view = tab && tab.view;
  const d = view && view.data;
  // 标题：未保存时前面加圆点
  let title = 'Postil';
  if (tab && tab.path) title = `${view && view.dirty ? '● ' : ''}${basename(tab.path)} - Postil`;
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
  $('#sb-enc').title = d && d.lossy ? '有无法解码的字节，可能选错了编码。点击以其他编码重新打开' : '编码：点击以其他编码重新打开，或转换编码后保存';
  const eol = d ? (view.eolOverride || d.eol) : '';
  $('#sb-eol').textContent = eol + (d && view.eolOverride ? ' *' : '');
  $('#sb-eol').title = d && view.eolOverride ? `换行符：已转换为 ${view.eolOverride}，保存后生效` : '换行符：点击转换';
  $('#sb-ro').textContent = d && d.readonly ? '只读' : '';
  $('#sb-mode').textContent = mode ? MODE_NAMES[mode] : '';
  const s = view && view.stats;
  $('#sb-words').textContent = !s ? '' : s.lines != null ? `${fmtInt(s.lines)} 行` : `${fmtInt(s.chars)} 字 · 约 ${s.minutes} 分钟`;
  $('#sb-zoom').textContent = d ? Math.round((tab.zoom || 1) * 100) + '%' : '';
  updatePos(view);
}

/** 源码、分屏模式下显示光标所在的行和列 */
let posRaf = 0;
function updatePos(view) {
  if (posRaf) return;
  posRaf = requestAnimationFrame(() => {
    posRaf = 0;
    const v = activeView();
    const box = $('#sb-pos');
    if (!v || !v.editor || v.tab.mode === 'read') { box.textContent = ''; return; }
    const c = v.editor.cursor();
    box.textContent = `行 ${fmtInt(c.line + 1)}，列 ${c.col + 1}` + (c.selected ? `（已选 ${fmtInt(c.selected)}）` : '');
  });
}

// ---------- 命令 ----------
function activeView() {
  const t = mgr.active();
  return t && t.view ? t.view : null;
}

/** 键盘操作对象是源码编辑器：源码模式，或分屏时焦点在编辑器里 */
function sourceContext(v) {
  if (!v || !v.data) return false;
  if (v.tab.mode === 'source') return true;
  return v.tab.mode === 'split' && !!v.editor && v.editor.hasFocus();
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

/** Ctrl+F / Ctrl+H：源码一侧查源码（可以替换），否则查阅读视图 */
async function openFind(replace) {
  const v = activeView();
  if (!v || !v.data) return;
  const src = sourceContext(v);
  if (src && !v.editor) await v.ensureEditor();
  find.open({ editor: src && !!v.editor, replace: replace && src });
}

/** Ctrl+G：转到行（源码一侧） */
async function gotoLine() {
  const v = activeView();
  if (!v || !v.data) return;
  if (v.tab.mode === 'read') v.setMode('source');
  const ed = await v.ensureEditor();
  if (!ed) return;
  const c = ed.cursor();
  const r = await ask({
    title: '转到行', message: `输入行号（1–${fmtInt(c.lines)}），也可以写成“行:列”。`,
    input: {
      value: String(c.line + 1),
      validate: (s) => (/^\s*\d+\s*([:：,，]\s*\d+\s*)?$/.test(s) ? '' : '请输入数字，例如 120 或 120:5'),
    },
    buttons: [{ id: 'go', label: '转到', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
  });
  if (r.id !== 'go') return;
  const [ln, col] = r.value.split(/[:：,，]/).map((x) => Number(x.trim()));
  ed.setCursor(Math.max(1, ln) - 1, Math.max(1, col || 1) - 1, { scroll: 'third', flash: true, focus: true });
}

function save(opts) {
  const v = activeView();
  if (!v || !v.data) return null;
  return saveView(v, opts);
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
    case 'find': return openFind(false);
    case 'replace': return openFind(true);
    case 'gotoLine': return gotoLine();
    case 'save': return save();
    case 'saveAs': return save({ as: true });
    case 'sidebar': return sidebar.toggle();
    case 'wordWrap': return setSettings({ editor: { wordWrap: !settings.editor.wordWrap } }).catch((e) => toast(String(e), { error: true }));
    default: return null;
  }
}

function setAutoSave(mode) {
  setSettings({ editor: { autoSave: mode } }).then(() => {
    toast(mode === 'off' ? '已关闭自动保存' : mode === 'afterDelay' ? `停止输入 ${settings.editor.autoSaveDelay / 1000} 秒后自动保存` : '窗口失去焦点时自动保存');
  }, (e) => toast(String(e), { error: true }));
}

function mainMenu() {
  const v = activeView();
  const doc = !!(v && v.data);
  const src = doc && v.tab.mode !== 'read';
  const auto = settings.editor.autoSave;
  showMenu([
    { label: '打开文件…', kbd: 'Ctrl+O', action: () => runCommand('open') },
    { label: '打开文件夹…', kbd: 'Ctrl+Shift+O', action: () => runCommand('openFolder') },
    { label: '新建标签', kbd: 'Ctrl+N', action: () => runCommand('newTab') },
    { label: '新建窗口', kbd: 'Ctrl+Shift+N', action: () => runCommand('newWindow') },
    { label: '重新打开关闭的标签', kbd: 'Ctrl+Shift+T', action: () => runCommand('reopen') },
    { sep: true },
    { label: '保存', kbd: 'Ctrl+S', disabled: !doc, action: () => runCommand('save') },
    { label: '另存为…', kbd: 'Ctrl+Shift+S', disabled: !doc, action: () => runCommand('saveAs') },
    { sep: true },
    { label: '查找…', kbd: 'Ctrl+F', disabled: !doc, action: () => runCommand('find') },
    { label: '替换…', kbd: 'Ctrl+H', disabled: !src || v.data.readonly, action: () => { if (v.tab.mode === 'split') v.editor && v.editor.focus(); runCommand('replace'); } },
    { label: '转到行…', kbd: 'Ctrl+G', disabled: !doc, action: () => runCommand('gotoLine') },
    { label: sidebar.shown() ? '收起侧栏' : '显示侧栏', kbd: 'Ctrl+B', action: () => runCommand('sidebar') },
    { sep: true },
    { title: '编辑器' },
    { label: '自动换行', checked: settings.editor.wordWrap, action: () => runCommand('wordWrap') },
    { label: '自动保存：关闭', checked: auto === 'off', action: () => setAutoSave('off') },
    { label: `自动保存：停止输入 ${settings.editor.autoSaveDelay / 1000} 秒后`, checked: auto === 'afterDelay', action: () => setAutoSave('afterDelay') },
    { label: '自动保存：窗口失去焦点时', checked: auto === 'onBlur', action: () => setAutoSave('onBlur') },
    { sep: true },
    { label: '设为默认打开方式…', action: () => runCommand('fileTypes') },
    { sep: true },
    { label: '关于 Postil', action: () => runCommand('about') },
  ], $('#menu-btn'), { align: 'right' });
}

/** 换编码重新解码：有未保存的修改时先确认（重新解码会丢掉它们） */
async function redecode(v, name) {
  if (v.dirty) {
    const r = await choose({
      title: '重新解码会丢弃未保存的修改',
      message: `“${basename(v.tab.path)}”有未保存的修改。以其他编码重新打开会按新编码重新读取磁盘上的文件，这些修改会丢失。`,
      detail: '只想改变保存时用的编码，请用下面的“转换编码并保存”。',
      buttons: [{ id: 'go', label: '丢弃修改并重新打开', danger: true }, { id: 'cancel', label: '取消', primary: true }], cancel: 'cancel',
    });
    if (r !== 'go') return;
    v.discard();
  }
  v.reload(name);
}

async function encodingMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  let list = [];
  try { list = await invoke('encodings'); } catch { /* 忽略 */ }
  const d = v.data;
  const r = $('#sb-enc').getBoundingClientRect();
  showMenu([
    { title: '以其他编码重新打开（重新解码）' },
    ...list.map((name) => ({ label: name, checked: d.encoding === name, action: () => redecode(v, name) })),
    { label: '自动识别', checked: !v.tab.encoding, action: () => redecode(v, null) },
    { sep: true },
    { title: '转换编码并保存' },
    ...ENCODE_TARGETS.map((t) => ({
      label: t.label, checked: d.encoding === t.encoding && !!d.bom === t.bom, disabled: d.readonly,
      action: () => saveView(v, { encoding: t.encoding, bom: t.bom }),
    })),
  ], { x: r.left, y: r.top - 4 });
}

function eolMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  const d = v.data;
  const cur = v.eolOverride || d.eol;
  const r = $('#sb-eol').getBoundingClientRect();
  showMenu([
    { title: d.eol === 'Mixed' ? '文件里混用了多种换行符' : `文件的换行符：${d.eol}` },
    { label: 'CRLF（Windows）', checked: cur === 'CRLF', disabled: d.readonly, action: () => v.setEol('CRLF') },
    { label: 'LF（Unix / macOS）', checked: cur === 'LF', disabled: d.readonly, action: () => v.setEol('LF') },
    { sep: true },
    { title: '转换后保存时整篇改用新的换行符' },
  ], { x: r.left, y: r.top - 4 });
}

// ---------- 快捷键 ----------
/** Ctrl+B：阅读模式下开关侧栏；源码编辑器里留给“加粗”（F3-08，PRD §9.3） */
function sidebarKey() {
  if (sourceContext(activeView())) return;
  sidebar.toggle();
}

/** 浏览器自带、会让页面跳走或丢状态的快捷键（含浏览器自带的查找 F3、Ctrl+G） */
function browserKey(e) {
  const ctrl = e.ctrlKey || e.metaKey;
  return e.key === 'F5' || e.key === 'F3' || e.key === 'F7' || e.key === 'BrowserBack' || e.key === 'BrowserForward' ||
    (ctrl && ['KeyR', 'KeyS', 'KeyU', 'KeyF', 'KeyG', 'KeyJ', 'KeyH', 'KeyL', 'KeyD', 'KeyB'].includes(e.code)) ||
    (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'));
}

// 捕获阶段：应用级快捷键，焦点在哪里都生效。处理过的按键不再交给编辑器
window.addEventListener('keydown', (e) => {
  // 输入法正在组字、对话框开着：都不处理
  if (e.isComposing || e.keyCode === 229 || dialogOpen()) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const code = e.code;
  // 看大图时按键先给灯箱
  if (lightboxOpen()) {
    if (lightboxKey(e)) { e.preventDefault(); e.stopPropagation(); return; }
    if (!ctrl) { if (browserKey(e)) e.preventDefault(); return; }
  }
  const v = activeView();
  const stop = () => { e.preventDefault(); e.stopPropagation(); closeMenu(); };
  if (e.key === 'F3' && !ctrl) { stop(); find.step(e.shiftKey ? -1 : 1, { editor: sourceContext(v) }); return; }
  if (e.altKey && !ctrl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    stop();
    if (v) { if (e.key === 'ArrowLeft') v.goBack(); else v.goForward(); }
    return;
  }
  if (e.key === 'Escape' && find.isOpen()) { stop(); find.close(); return; }
  if (e.key === 'Escape' && sidebar.closeFloat()) { stop(); return; }
  if (!ctrl) return;
  const shift = e.shiftKey;
  let handled = true;
  if (code === 'KeyS') runCommand(shift ? 'saveAs' : 'save');
  else if (code === 'KeyF' && !shift) runCommand('find');
  else if (code === 'KeyH' && !shift) { if (sourceContext(v)) runCommand('replace'); }
  else if (code === 'KeyG' && !shift) runCommand('gotoLine');
  else if (code === 'KeyB' && !shift) sidebarKey();
  else if (code === 'KeyO') runCommand(shift ? 'openFolder' : 'open');
  else if (code === 'KeyN') runCommand(shift ? 'newWindow' : 'newTab');
  else if (code === 'KeyW' || e.key === 'F4') runCommand('closeTab');
  else if (code === 'KeyT' && shift) runCommand('reopen');
  else if (code === 'Tab' || code === 'PageDown' || code === 'PageUp') mgr.step(code === 'PageUp' || (code === 'Tab' && shift) ? -1 : 1);
  else if (/^Digit[1-9]$/.test(code) && !shift) mgr.nth(code === 'Digit9' ? -1 : Number(code.slice(5)) - 1);
  else if (code === 'KeyE' && !shift) { if (v) setMode(v.tab.mode === 'read' ? 'source' : 'read'); }
  else if (code === 'Backslash') { if (v) setMode(v.tab.mode === 'split' ? 'read' : 'split'); }
  else if (code === 'Equal' || code === 'NumpadAdd') zoomBy(0.1);
  else if (code === 'Minus' || code === 'NumpadSubtract') zoomBy(-0.1);
  else if (code === 'Digit0' || code === 'Numpad0') zoomBy(0);
  else handled = false;
  if (handled) stop();
}, true);

// 冒泡阶段：编辑器没处理的浏览器默认快捷键一律屏蔽（编辑器处理过的按键它自己已经阻止了默认行为）
window.addEventListener('keydown', (e) => {
  if (!e.defaultPrevented && browserKey(e)) e.preventDefault();
});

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

// 自动保存（窗口失去焦点时）
window.addEventListener('blur', () => {
  if (settings.editor.autoSave !== 'onBlur' || dialogOpen()) return;
  for (const t of mgr.tabs) if (t.view && t.view.dirty) saveView(t.view, { auto: true });
});

/** 源码编辑器里的右键菜单 */
function editorMenu(v, e) {
  const ed = v.editor;
  const ro = v.data.readonly;
  const sel = ed.selectedText();
  const line = ed.cursor().line;
  showMenu([
    { label: '撤销', kbd: 'Ctrl+Z', disabled: ro || !ed.canUndo(), action: () => ed.undo() },
    { label: '重做', kbd: 'Ctrl+Y', disabled: ro || !ed.canRedo(), action: () => ed.redo() },
    { sep: true },
    { label: '剪切', kbd: 'Ctrl+X', disabled: ro || !sel, action: () => navigator.clipboard.writeText(sel).then(() => ed.replaceSelection('', 'delete.cut')) },
    { label: '复制', kbd: 'Ctrl+C', disabled: !sel, action: () => navigator.clipboard.writeText(sel) },
    {
      label: '粘贴', kbd: 'Ctrl+V', disabled: ro,
      action: () => navigator.clipboard.readText().then((t) => ed.replaceSelection(t), () => toast('无法读取剪贴板，请用 Ctrl+V 粘贴')),
    },
    { label: '全选', kbd: 'Ctrl+A', action: () => ed.selectAll() },
    { sep: true },
    { label: '查找…', kbd: 'Ctrl+F', action: () => { ed.focus(); runCommand('find'); } },
    { label: '替换…', kbd: 'Ctrl+H', disabled: ro, action: () => { ed.focus(); runCommand('replace'); } },
    { label: '转到行…', kbd: 'Ctrl+G', action: () => runCommand('gotoLine') },
    { sep: true },
    {
      label: `在阅读视图中查看（第 ${line + 1} 行）`, disabled: v.gated,
      action: () => { if (v.tab.mode === 'source') v.setMode('read'); v.scrollToLine(Math.max(0, line - 2)); setTimeout(() => v.map.flashLine(line), 60); },
    },
  ], { x: e.clientX, y: e.clientY });
}

// 自己的右键菜单：复制；在阅读视图的块上可以跳到源码对应行；编辑器里是编辑菜单
window.addEventListener('contextmenu', (e) => {
  if (e.target.closest('input, textarea')) return;
  e.preventDefault();
  const v = activeView();
  if (v && v.editor && v.src.contains(e.target) && e.target.closest('.cm-editor')) { editorMenu(v, e); return; }
  const sel = String(window.getSelection() || '');
  const items = [];
  if (sel) items.push({ label: '复制', kbd: 'Ctrl+C', action: () => navigator.clipboard.writeText(sel) });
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
$('#sb-pos').addEventListener('click', () => runCommand('gotoLine'));

// ---------- 来自 Rust 的事件 ----------
function dropOverlay(state) {
  $('#drop-overlay').hidden = state !== 'enter';
}

/** 别的窗口保存了同一文件：这里没有未保存修改的标签重新读取，内容保持一致 */
function docSaved({ path }) {
  const key = String(path).replace(/\//g, '\\').toLowerCase();
  for (const t of mgr.tabs) {
    if (!t.view || !t.view.data || t.view.dirty || t.view.saving) continue;
    if (String(t.path).replace(/\//g, '\\').toLowerCase() === key) t.view.reload(t.encoding);
  }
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
    on('postil://close-request', async () => { await ready; mgr.confirmCloseWindow(); }),
    on('postil://settings', (p) => applySettings(p)),
    on('postil://doc-saved', async (p) => { await ready; docSaved(p); }),
  ]);
  init = await invoke('init_window');
  applySettings(init.settings);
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
  // 空闲时预先加载编辑器，第一次切到源码时不用等
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 800));
  idle(() => loadEditor().catch((e) => report(e)), { timeout: 3000 });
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
    const cur = v ? v.cursorInfo() : null;
    return {
      id: t.id, path: t.path, mode: t.mode, zoom: t.zoom, line: v && v.data ? v.currentLine() : t.line,
      loaded: !!(v && v.data), error: v ? v.error : null, encoding: v && v.data ? v.data.encoding : null, bom: v && v.data ? v.data.bom : null,
      eol: v && v.data ? v.data.eol : null, lossy: v && v.data ? v.data.lossy : null, kind: v && v.data ? v.data.kind : null,
      stats: v ? v.stats : null, loadMs: v ? v.loadMs : null, loadedAt: v ? v.loadedAt : null,
      h1: v ? (v.content.querySelector('h1')?.textContent || null) : null,
      renderMs: v ? v.renderMs : null, renderSeq: v ? v.renderSeq : null, gated: v ? v.gated : null,
      srcCursor: cur ? cur.line : null, srcCol: cur ? cur.col : null, size: v && v.data ? v.data.size : null,
      editor: !!(v && v.editor), dirty: !!(v && v.dirty), eolOverride: v ? v.eolOverride : null, hash: v && v.data ? v.data.hash : null,
    };
  },
  /** 当前标签的编辑器状态 */
  editor: () => {
    const v = activeView();
    const ed = v && v.editor;
    if (!ed) return null;
    return {
      text: ed.text(), cursor: ed.cursor(), dirty: v.dirty, version: ed.version, focus: ed.hasFocus(), topLine: ed.topLine(),
      wrap: ed.cfg.wrap, readOnly: ed.cfg.readOnly, find: ed.findOpen(), lines: ed.doc.lines,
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
  dialog: () => dialogState(),
  answer: (id, value) => answerDialog(id, value),
  settings: () => settings,
  setSettings,
  save: (opts) => save(opts),
  redecode: (name) => { const v = activeView(); return v ? redecode(v, name) : null; },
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
