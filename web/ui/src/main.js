// Postil 窗口入口：启动、快捷键、状态栏、菜单、来自 Rust 的事件
import { invoke, on, report, label } from './ipc.js';
import { $, basename, el, toast, fmtInt, pathKey } from './util.js';
import { TabManager } from './tabs.js';
import {
  appearance, onAppearance, forceScheme, THEMES, SCHEMES, WIDTH_PRESETS, WIDTH_MIN, WIDTH_MAX, WIDTH_DEFAULT, themeLabel, schemeLabel,
  customCssError, refreshCustomCss,
} from './appearance.js';
import { showMenu, closeMenu } from './menu.js';
import { Sidebar } from './sidebar.js';
import { FindBar } from './find.js';
import { lightboxKey, lightboxOpen, lightboxState, closeLightbox, copyImage, useClipboard } from './lightbox.js';
import { ask, choose, dialogOpen, dialogState, answerDialog } from './dialog.js';
import { mergeOpen, mergeState, mergeAct, notifyMergeDiskChanged } from './merge.js';
import { settings, refreshSettings, onSettings, setSettings } from './settings.js';
import { pasteIntoEditor } from './editor-tools.js';
import { configurePlantuml, clearPlantImages } from './charts.js';
import { loadEditor } from './editor.js';
import { saveView, ENCODE_TARGETS } from './save.js';
import { VERSION } from './version.js';
import { ui as cmtUi, onComments, authorName, useTextClipboard } from './comments.js';
import { clearPaint, setStatus, onStatus, WIDE_MIN } from './rail.js';
import { Composer, elementAt } from './composer.js';
import { reviewMenu, openReview, templateDialog, storageMenu } from './handoff.js';
import { runAi, manageTemplates } from './ai_cli.js';
import { useReveal } from './filetree.js';
import {
  copyRich, platformNames, readingSelection, platformCopyScope,
  exportFigure, buildExportHtml, exportHtml, exportLongImage, exportPdf, exportDocx, printDocument,
  useExportClipboard, usePrint, exportState,
} from './export.js';
import { shortcutsDialog, aiSetupDialog, aboutDialog, helpMenu } from './help.js';
import { agentNamesSig } from './cards.js';
import { handleMcpRequest, buildReaderContext } from './mcp_bridge.js';
import { showHealth } from './health.js';
import { ReadingView, readingAvailable } from './reading.js';
import { ReadingSpeech } from './reading-speech.js';
import { refreshMermaidPalette } from './mermaid.js';

const foundFiles = new Map();
let noticePath = null;
let noticeTimer = 0;
const MODE_NAMES = { read: '阅读', source: '源码', split: '分屏' };
let init = null;
const reading = new ReadingView(() => sidebar.updateVisited());
const speech = new ReadingSpeech();
let readyResolve;
const ready = new Promise((r) => { readyResolve = r; });

// ---------- 标签、侧栏、查找、状态栏 ----------
const mgr = new TabManager({
  tabsEl: $('#tabs'),
  viewsEl: $('#views'),
  onActive: (t) => {
    if (t?.path && foundFiles.delete(pathKey(t.path))) {
      if (pathKey(noticePath) === pathKey(t.path)) $('#follow-notice').hidden = true;
      noticeCount();
    }
    updateChrome(t);
    sidebar.setView(t && t.view);
    reading.setView(t?.view || null);
    speech.retarget(t?.view);
    find.retarget();
    composer.retarget();
    if (!(t && t.view)) clearPaint();
  },
  onCommand: (name) => runCommand(name),
  onRendered: (view) => { reading.rendered(view); speech.retarget(view); sidebar.refresh(); find.retarget(); },
  onCursor: (v) => updatePos(v),
  onEdited: (v) => find.edited(v),
  extraState: () => ({ side: sidebar.prefs() }),
  onWorkspace: (ws, how) => {
    sidebar.ftree.workspaceChanged();
    // 打开了文件夹（对话框、拖进窗口、命令行）：切到文件面板看它的文件
    if (ws && how === 'open') sidebar.showPanel('files', { remember: false });
  },
});
const sidebar = new Sidebar($('#sidebar'), {
  onLayout: () => updateChrome(mgr.active()),
  onChange: () => mgr.changed(true),
  getView: () => activeView(),
  compose: (v, how, rect) => compose(v, how, rect),
  // 文件夹树（F9-02）
  files: {
    getWorkspace: () => mgr.workspace,
    getActive: () => { const t = mgr.active(); return t && t.path ? t.path : null; },
    getActiveData: () => mgr.active()?.view?.data,
    getOpen: () => mgr.tabs.filter((t) => t.path).map((t) => t.path),
    openFile: (p) => mgr.openFile(p),
    openRecent: (p) => mgr.openRecent(p),
    openWindow: (p) => invoke('open_paths', { items: [{ path: p }], newWindow: true }).catch((e) => toast(String(e), { error: true })),
    setWorkspace: (p) => setWorkspace(p),
    openFolder: () => runCommand('openFolder'),
  },
});

// ---------- 外观（F12） ----------
let lastPaletteKey;
onAppearance((c) => {
  if (document.documentElement.classList.contains('export-prepare')) return;
  let redraw = c.diagrams;
  if (c.diagrams || c.palette) {
    const key = refreshMermaidPalette();
    redraw ||= key !== lastPaletteKey;
    lastPaletteKey = key;
  }
  if (!redraw && !c.layout) return;
  if (redraw) reading.refreshAppearance();
  for (const t of mgr.tabs) {
    if (!t.view || !t.view.data) continue;
    // 主题或明暗变了：Mermaid 图按新配色重画（视口附近的马上画，其余进入视口时再画）
    if (redraw) t.view.rerenderDiagrams();
    if (c.editorFont) t.view.editor?.view.requestMeasure();
    if (c.layout && t.view.visible()) {
      t.view.map.invalidate();
      t.view.markLayout();
    }
  }
});

function setAppearance(patch, msg) {
  return setSettings({ appearance: patch }).then(() => { if (msg) toast(msg, { ms: 1600 }); }, (e) => toast(String(e), { error: true }));
}

async function widthDialog() {
  const r = await ask({
    title: '正文宽度', message: `正文最大宽度，单位像素（${WIDTH_MIN}–${WIDTH_MAX}，默认 ${WIDTH_DEFAULT}）。窗口比它窄时正文跟着窗口变窄。`,
    input: {
      value: String(appearance.width),
      validate: (s) => {
        const n = Number(s.trim());
        return /^\d+$/.test(s.trim()) && n >= WIDTH_MIN && n <= WIDTH_MAX ? '' : `请输入 ${WIDTH_MIN} 到 ${WIDTH_MAX} 之间的整数`;
      },
    },
    buttons: [{ id: 'ok', label: '确定', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
  });
  if (r.id === 'ok') setAppearance({ contentWidth: Number(r.value.trim()) }, `正文宽度：${Number(r.value.trim())}px`);
}

async function fontDialog() {
  const body = el('div', 'appearance-fonts');
  const choices = el('datalist', '', { id: 'appearance-font-choices' });
  for (const family of ['Inter', 'Source Serif 4', 'JetBrains Mono']) {
    choices.append(el('option', '', { value: family }));
  }
  body.append(choices);
  const fields = [['bodyFont', '正文字体'], ['headingFont', '标题字体'], ['codeFont', '代码字体']].map(([key, text]) => {
    const label = el('label', 'appearance-font-field', { text });
    const input = el('input', 'dlg-input', {
      type: 'text', list: choices.id, placeholder: '跟随主题', autocomplete: 'off', spellcheck: 'false', maxlength: '120',
    });
    const initial = settings.appearance[key];
    input.value = initial;
    label.append(input);
    body.append(label);
    return { key, input, initial };
  });
  const action = await choose({
    kind: 'appearance-fonts', title: '字体',
    message: '可使用内置字体或输入本机字体名称。留空时跟随主题。', body,
    buttons: [{ id: 'cancel', label: '取消' }, { id: 'ok', label: '保存', primary: true }],
  });
  if (action !== 'ok') return;
  const patch = {};
  for (const { key, input, initial } of fields) {
    const value = input.value.trim();
    if (value !== initial) patch[key] = value;
  }
  if (Object.keys(patch).length) await setAppearance(patch, '字体设置已保存');
}

async function customCssDialog() {
  const path = settings.appearance.customCss;
  const result = await ask({
    kind: 'custom-css', title: '自定义 CSS',
    message: '指定一个 UTF-8 CSS 文件。保存该文件后，样式会自动刷新。相对路径以 Postil 数据目录为起点。',
    detail: customCssError(),
    input: {
      value: path, placeholder: '文件路径，例如 theme.css',
      validate: async value => {
        try { await setSettings({ appearance: { customCss: value.trim() } }); return ''; }
        catch (e) { return String(e); }
      },
    },
    buttons: [
      { id: 'clear', label: '停用', disabled: !path }, { id: 'browse', label: '选择文件…' },
      { id: 'cancel', label: '取消' }, { id: 'ok', label: '保存', primary: true },
    ],
  });
  if (result.id === 'clear') await setAppearance({ customCss: '' }, '已停用自定义 CSS');
  if (result.id === 'browse') {
    try {
      const picked = await invoke('pick_custom_css');
      if (picked) await setAppearance({ customCss: picked });
    } catch (e) { toast(String(e), { error: true }); }
  }
}

function appearanceMenu(at = $('#menu-btn'), opts = { align: 'right' }) {
  const a = appearance;
  const preset = WIDTH_PRESETS.some((w) => w.width === a.width);
  const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  showMenu([
    { title: '主题' },
    ...THEMES.map((t) => ({ label: t.label, note: t.note || '', checked: a.theme === t.id, action: () => setAppearance({ theme: t.id }, `主题：${t.label}`) })),
    { sep: true },
    { title: '明暗' },
    ...SCHEMES.map((x) => ({
      label: x.label, note: x.id === 'system' && a.pref === 'system' ? `现在是${a.scheme === 'dark' ? '暗色' : '亮色'}` : '',
      checked: a.pref === x.id, action: () => setAppearance({ scheme: x.id }, x.id === 'system' ? `明暗跟随系统（${sysDark ? '暗色' : '亮色'}）` : `已切换为${x.label}`),
    })),
    { sep: true },
    { title: '正文宽度' },
    ...WIDTH_PRESETS.map((w) => ({ label: `${w.label}（${w.width}px）`, checked: a.width === w.width, action: () => setAppearance({ contentWidth: w.width }) })),
    { label: '自定义…', note: preset ? '' : `${a.width}px`, checked: !preset, action: () => widthDialog() },
    { sep: true },
    { label: '冻结表格首列', note: '宽表格横向滚动时', checked: a.freeze, action: () => setAppearance({ freezeFirstColumn: !a.freeze }) },
    { sep: true },
    { label: '字体…', action: fontDialog },
    { label: '自定义 CSS…', note: customCssError() ? '读取失败' : (settings.appearance.customCss ? '已设置' : '关闭'), action: customCssDialog },
  ], at, opts);
}

/** 设置或关闭本窗口的工作区；返回新的工作区（关闭时为 null），失败时为 undefined */
async function setWorkspace(path) {
  try {
    const ws = await invoke('set_workspace', { path: path || null });
    mgr.setWorkspace(ws || null, 'set');
    toast(ws ? `已设为工作区：${basename(ws.replace(/[\\/]+$/, '')) || ws}` : '已关闭工作区', { ms: 1800 });
    return ws || null;
  } catch (e) {
    toast(String(e), { error: true });
    return undefined;
  }
}
const find = new FindBar(() => activeView());
function refreshDiagramFind(view) {
  if (!view || view !== activeView() || find.view !== view || !find.isOpen() || find.target !== 'doc' || !find.query) return false;
  find.search({ keep: true });
  return true;
}
mgr.hooks.diagramTextChanged = refreshDiagramFind;

// ---------- 批注（F4） ----------
const composer = new Composer({ getView: () => activeView(), reveal: (v) => { if (v === activeView()) sidebar.showPanel('comments'); } });

/** 新建批注：how = { document } | { block } | { range } | { element } */
function compose(v, how, rect = null, kind = 'comment') {
  if (!v || !v.data) return;
  if (v.data.paged) { toast('分块日志仅供查看'); return; }
  const t = composer.targetFor(v, how);
  if (t) composer.open(v, t, kind, rect);
}

mgr.hooks.composeElement = (v, element) => {
  if (composer.isOpen()) return;
  compose(v, { element });
};
mgr.hooks.compose = (v, how, rect) => compose(v, how, rect);
mgr.hooks.railToggle = (on) => setRail(on);
mgr.hooks.showComments = (v) => { if (v === activeView()) sidebar.showPanel('comments'); };
mgr.hooks.showAllComments = () => setStatus('all');
mgr.hooks.isWelcome = (p) => isWelcomePath(p);
mgr.hooks.welcomeAction = (act, anchorEl) => handleWelcomeAction(act, anchorEl);

// 旧便携会话未记录数据根。仅在用户点选后换掉缺失的旧标签。
mgr.hooks.portableReplacement = (view) => {
  if (!init?.portable || view.error !== '文件不存在') return null;
  const path = pathKey(view.tab.path).replaceAll('/', '\\');
  let target = null;
  if (path.endsWith('\\data\\welcome\\欢迎使用 postil.md')) target = init.welcomePath;
  else if (path.endsWith('\\data\\settings.json')) target = init.settingsPath;
  if (!target || pathKey(target) === pathKey(view.tab.path)) return null;
  return { target, open: async () => {
    const opened = isWelcomePath(target) ? await openWelcome() : await openSettingsFile();
    if (opened && !view.dirty && !view.pendingBackup) await mgr.close(view.tab.id, { record: false });
  } };
};

function isWelcomePath(p) {
  return !!(init && init.welcomePath && p && pathKey(p) === pathKey(init.welcomePath));
}

mgr.hooks.settingsReloaded = async (p, reason) => {
  if (!isSettingsPath(p)) return;
  try {
    const r = await invoke('reload_settings');
    if (r.warning || r.changed || reason === 'manual') {
      toast(r.warning || '设置已从磁盘重新加载', { error: !!r.warning, ms: r.warning ? 5000 : 2400 });
    }
  } catch (e) { toast(`${e}，仍使用之前的设置`, { error: true, ms: 5000 }); }
};

function isSettingsPath(p) {
  return !!(init && init.settingsPath && p && pathKey(p) === pathKey(init.settingsPath));
}

/** 打开、收起右侧批注栏（按窗口记住） */
function setRail(on) {
  sidebar.setRail(on);
  for (const t of mgr.tabs) if (t.view) t.view.cmts.rail.update();
  updateChrome(mgr.active());
  const v = activeView();
  if (!on || !v || !v.data) return;
  if (v.tab.mode === 'source') toast('源码模式不显示批注栏，批注在左侧栏的批注列表里');
  else if (!v.cmts.list.length && !v.cmts.history.length) toast('这份文档还没有批注。选中文字后点“批注”，或按 Ctrl+Alt+M', { ms: 3500 });
  else if (!v.cmts.rail.on) {
    toast(window.innerWidth < WIDE_MIN ? `窗口宽度小于 ${WIDE_MIN}px，批注收在左侧栏的批注列表里` : '这里太窄放不下批注栏，批注在左侧栏的批注列表里', { ms: 3500 });
    sidebar.showPanel('comments');
  }
}

/** 批注的显示范围变了（待处理 / 已解决 / 全部）：所有标签的批注栏和列表一起重画 */
onStatus(() => {
  for (const t of mgr.tabs) if (t.view && t.view.data) t.view.cmts.relocate();
  sidebar.commentsChanged();
});

onComments((v) => {
  if (v !== activeView()) return;
  updateCmtCount(v);
  sidebar.commentsChanged();
});

function updateCmtCount(v) {
  const b = $('#sb-cmt');
  const n = v && v.data ? v.cmts.counts() : null;
  b.textContent = n && n.open ? `${fmtInt(n.open)} 条批注` : '';
  b.title = n && n.lost ? `待处理的批注，其中 ${n.lost} 条失去定位：点击打开批注列表` : '待处理的批注：点击打开批注列表';
  sidebar.setBadge(n ? n.open : 0);
  $('#cmt-btn').classList.toggle('on', cmtUi.railOpen);
  $('#cmt-btn').classList.toggle('has', !!(n && n.open));
}

// ---------- AI 跟随（F6） ----------
/** 每个已打开文档的监视方式：pathKey → native | poll | off */
const watchModes = new Map();
let lastAutoReload = true;
let lastCommentStorage = 'sidecar';
let lastAgentNames = '{}';

function watchModeOf(path) {
  return path ? (watchModes.get(pathKey(path)) || null) : null;
}

function applyWatchModes(modes) {
  watchModes.clear();
  if (modes && typeof modes === 'object') {
    for (const [k, v] of Object.entries(modes)) watchModes.set(pathKey(k), v);
  }
  updateFollowStatus(activeView());
}

/** 磁盘上的文档发生了外部变化（Rust 200ms 防抖或轮询上报）：逐个匹配的标签检查并按需静默重载 */
function docsChanged({ paths, welcomeReset }) {
  for (const p of paths || []) notifyMergeDiskChanged(p);
  const keys = new Set((paths || []).map(pathKey));
  for (const t of mgr.tabs) {
    const view = t.view;
    const embedChanged = view?.wikiPaths?.size && [...view.wikiPaths].some(p => keys.has(pathKey(p)));
    if (embedChanged) view.wikiPending = true;
    const refreshEmbed = () => {
      if (!view?.disposed && view?.wikiPending && settings.follow?.autoReload !== false) {
        view.wikiPending = false;
        view.update();
      }
    };
    if (!keys.has(pathKey(t.path))) { if (embedChanged) refreshEmbed(); continue; }
    if (!t.view || !t.path || !keys.has(pathKey(t.path))) continue;
    if (welcomeReset && t.view.isWelcome()) t.view.cmts.clearHistory();
    if (!t.view.data && !t.view.visible()) t.el.classList.add('follow-unread');
    const seq = view.renderSeq;
    view.checkExternal({ reason: 'watch' }).then(() => {
      if (embedChanged && view.renderSeq === seq) refreshEmbed();
    });
  }
}

function updateFollowStatus(view) {
  const b = $('#sb-follow');
  if (!b) return;
  b.classList.remove('sb-follow-on', 'sb-warn', 'sb-info');
  if (!view || !view.data) {
    b.textContent = '';
    b.title = 'AI 跟随状态';
    return;
  }
  const st = view.externalState;
  const on = !settings.follow || settings.follow.autoReload !== false;
  const mode = watchModeOf(view.tab.path);
  if (st === 'deleted') {
    b.textContent = '文件已删除';
    b.classList.add('sb-warn');
    b.title = '磁盘上的文件已被外部删除或移走：点击查看操作';
  } else if (st === 'modified') {
    b.textContent = '外部已修改';
    b.classList.add('sb-warn');
    b.title = '磁盘上的文件已被外部修改，当前有未保存的修改：点击处理或重载';
  } else if (st === 'error') {
    b.textContent = '读取受阻';
    b.classList.add('sb-warn');
    b.title = `外部修改后读取失败（${view.externalErr || '文件被占用'}）：点击重试`;
  } else if (!on) {
    b.textContent = st === 'pending' ? '有外部更新' : '跟随已暂停';
    if (st === 'pending') b.classList.add('sb-info');
    b.title = st === 'pending' ? '自动重载已暂停，磁盘上的文件已有更新：点击重载或恢复' : '自动重载已暂停：点击恢复或立即重载';
  } else if (mode === 'poll') {
    b.textContent = '轮询跟随';
    b.classList.add('sb-follow-on');
    b.title = 'AI 跟随中（轮询模式，用于网络盘或系统监视回退）：点击管理';
  } else if (mode === 'off') {
    b.textContent = '未监视';
    b.title = '当前无法监视该文件所在的文件夹：点击手动重载';
  } else {
    b.textContent = '跟随中';
    b.classList.add('sb-follow-on');
    b.title = 'AI 跟随中（监视父目录，外部修改自动重载）：点击暂停或立即重载';
  }
}

function toggleAutoReload() {
  const next = !(settings.follow && settings.follow.autoReload !== false);
  return setSettings({ follow: { autoReload: next } }).then(() => {
    toast(next ? '已恢复自动重载' : '已暂停自动重载', { ms: 1800 });
  }, (e) => toast(String(e), { error: true }));
}

async function manualReload(v) {
  if (!v || !v.tab.path) return false;
  let discard = false;
  if (v.dirty) {
    const r = await choose({
      title: '放弃修改并重新加载？',
      message: `“${basename(v.tab.path)}”有未保存的修改。重新加载会丢弃这些修改，改用磁盘上的最新版本。`,
      buttons: [{ id: 'go', label: '丢弃修改并重载', danger: true }, { id: 'cancel', label: '取消', primary: true }],
      cancel: 'cancel',
    });
    if (r !== 'go' || v.disposed) return false;
    // 读到磁盘正文之后才丢弃：文件不在或读不出时草稿保留、仍可保存
    discard = true;
  }
  v.wikiSnapshot = null;
  const changed = await v.checkExternal({ force: true, discard, reason: 'manual' });
  if (!v.disposed && !changed && v.wikiReady) { v.update(); await v.wikiReady; }
  if (isSettingsPath(v.tab.path)) return changed;
  if (changed) toast('已重新加载', { ms: 1400 });
  else if (!v.externalState) toast('已是最新版本', { ms: 1400 });
  return changed;
}


function noticeCount() {
  $('#sb-notices').textContent = foundFiles.size ? '新文件 · ' + foundFiles.size : '';
  if ($('#menu:not([hidden])[data-anchor="sb-notices"]')) {
    if (foundFiles.size) showNotices();
    else closeMenu();
  }
}

function openNotice(path) {
  if (!path || !foundFiles.delete(pathKey(path))) return;
  if (noticePath === path) $('#follow-notice').hidden = true;
  noticeCount();
  mgr.openFile(path);
}

function removeNotices(paths) {
  for (const path of paths) {
    foundFiles.delete(pathKey(path));
    if (noticePath && pathKey(noticePath) === pathKey(path)) {
      clearTimeout(noticeTimer);
      noticePath = null;
      $('#follow-notice').hidden = true;
    }
  }
  noticeCount();
}

function newFiles(paths) {
  if (!mgr.active()?.view) mgr.start.refresh();
  for (const path of paths) {
    if (mgr.byPath(path) || settings.follow.newFile === 'recent') continue;
    if (settings.follow.newFile === 'background') {
      const tab = mgr.add([{ path }], { activate: false });
      tab.el.classList.add('follow-unread');
      continue;
    }
    const key = pathKey(path);
    if (foundFiles.has(key)) continue;
    foundFiles.set(key, path);
    noticePath = path;
    const card = $('#follow-notice');
    card.querySelector('span').textContent = '新增 ' + basename(path) + ' ·';
    card.title = path;
    card.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { card.hidden = true; }, 8000);
  }
  noticeCount();
}

$('#follow-notice button').onclick = () => openNotice(noticePath);
function showNotices() {
  showMenu([...foundFiles.values()].reverse().map(path => ({
    label: basename(path), note: path, action: () => openNotice(path),
  })), $('#sb-notices'));
}
$('#sb-notices').onclick = showNotices;

function followOptions() {
  return [
    { label: '刷新后跳到第一处改动', checked: settings.follow.jumpToFirst,
      action: () => setSettings({ follow: { jumpToFirst: !settings.follow.jumpToFirst } }).catch(report) },
    { title: '发现新的 Markdown 文件时' },
    ...[['notify', '提示并提供打开按钮'], ['background', '自动在后台打开'], ['recent', '只出现在最近文件里']].map(([id, label]) => ({
      label, checked: settings.follow.newFile === id, action: () => setSettings({ follow: { newFile: id } }).catch(report),
    })),
  ];
}

function followMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  const mode = watchModeOf(v.tab.path);
  const on = !settings.follow || settings.follow.autoReload !== false;
  const modeDesc = mode === 'poll' ? '轮询监视（网络盘 / 回退）' : mode === 'off' ? '未监视（目录不可用）' : '父目录监视（200ms 防抖）';
  let title = `AI 跟随：${modeDesc}`;
  if (v.externalState === 'deleted') title = '文件已被外部删除或移走';
  else if (v.externalState === 'modified') title = '文件已被外部修改（你有未保存的修改）';
  else if (v.externalState === 'error') title = `读取受阻：${v.externalErr || '文件被占用'}`;
  else if (!on) title = v.externalState === 'pending' ? '自动重载已暂停（磁盘上有更新）' : '自动重载已暂停';
  const r = $('#sb-follow').getBoundingClientRect();
  const items = [
    { title },
    { label: '自动重载', checked: on, action: () => toggleAutoReload() },
    { label: '立即重新加载', action: () => manualReload(v) },
    ...followOptions(),
  ];
  if (v.dirty && (v.externalState === 'modified' || v.externalState === 'deleted')) {
    items.push({ sep: true }, { label: v.externalState === 'modified' ? '对比并合并冲突…' : '保存并处理冲突…', action: () => saveView(v) });
  }
  showMenu(items, { x: r.left, y: r.top - 4 });
}

/** 别的窗口、AI 或其他程序改了批注文件：对应的标签重新读取 */
function commentsChanged({ paths }) {
  const keys = new Set((paths || []).map(pathKey));
  for (const t of mgr.tabs) if (t.view && t.view.data && keys.has(pathKey(t.path))) t.view.cmts.load();
}

/** AI 通过审阅文件处理了批注（F5.1 ②）：当前标签是这份文档时提示一下（批注栏由 postil://comments 刷新） */
function reviewSynced(s) {
  const v = activeView();
  if (!v || !v.data || pathKey(v.tab.path) !== pathKey(s.path)) return;
  const parts = [];
  if (s.resolved) parts.push(`解决了 ${s.resolved} 条`);
  if (s.replied) parts.push(`写了 ${s.replied} 条处理说明`);
  if (parts.length) toast(`AI 通过审阅文件${parts.join('，')}`, { ms: 4000 });
}

function copyPrompt() {
  const v = activeView();
  if (!v || !v.data) return null;
  return v.cmts.copyPrompt();
}

function writeReview() {
  const v = activeView();
  if (!v || !v.data) return null;
  return v.cmts.writeReview();
}

async function authorDialog() {
  const r = await ask({
    title: '批注的作者名', message: '新建的批注和回复都署这个名字。留空则用系统用户名' + (cmtUi.user ? `（${cmtUi.user}）` : '') + '。',
    input: { value: (settings.comments && settings.comments.author) || '', placeholder: cmtUi.user || '', validate: (s) => (s.trim().length > 40 ? '最多 40 个字' : '') },
    buttons: [{ id: 'ok', label: '确定', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
  });
  if (r.id !== 'ok') return;
  try {
    await setSettings({ comments: { author: r.value.trim() } });
    toast(`作者名：${authorName()}`, { ms: 1600 });
  } catch (e) { toast(String(e), { error: true }); }
}

/** Ctrl+Alt+M：新建批注 */
function newComment() {
  const v = activeView();
  if (!v || !v.data) return;
  if (v.gated) { toast('大文档还没有渲染，不能添加批注'); return; }
  composer.shortcut(v);
}

let lastPlantuml = JSON.stringify(settings.plantuml);
onSettings(() => {
  const nextPlantuml = JSON.stringify(settings.plantuml);
  const plantChanged = nextPlantuml !== lastPlantuml;
  if (plantChanged) clearPlantImages();
  lastPlantuml = nextPlantuml;
  const autoNow = !settings.follow || settings.follow.autoReload !== false;
  const resumed = !lastAutoReload && autoNow;
  lastAutoReload = autoNow;
  const storageNow = (settings.comments && settings.comments.storage) || 'sidecar';
  const storageChanged = storageNow !== lastCommentStorage;
  lastCommentStorage = storageNow;
  const agentNamesNow = agentNamesSig();
  const agentNamesChanged = agentNamesNow !== lastAgentNames;
  lastAgentNames = agentNamesNow;
  for (const t of mgr.tabs) {
    if (!t.view) continue;
    t.view.applySettings();
    if (plantChanged) {
      for (const block of t.view.content.querySelectorAll('[data-chart="plantuml"]')) {
        delete block.dataset.rendered;
        block.querySelector(':scope > .mermaid-svg')?.replaceChildren();
      }
      t.view.rerenderDiagrams();
    }
    if (resumed && t.view.wikiReady) t.view.update();
    if (resumed && !t.view.dirty && (t.view.data || t.view.error)) t.view.checkExternal({ reason: 'resume' });
    if (storageChanged && t.view.data && !t.view.dirty) t.view.cmts.load({ detectRemoved: true });
    if (agentNamesChanged && t.view.data) t.view.cmts.rail.update();
  }
  if (agentNamesChanged) sidebar.commentsChanged();
  updateChrome(mgr.active());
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
  if (title !== lastTitle) {
    lastTitle = title;
    // 导出期间保留导出目标的 document.title（供 PDF 页眉使用），结束时再同步回当前标签
    if (!document.documentElement.classList.contains('export-prepare')) document.title = title;
    invoke('set_title', { title }).catch(() => {});
  }
  $('#side-btn').classList.toggle('on', sidebar.shown());
  // 模式按钮
  const mode = tab && tab.path ? tab.mode : null;
  for (const b of document.querySelectorAll('#modes button')) {
    b.classList.toggle('on', b.dataset.mode === mode);
    b.disabled = !mode || (!!d?.paged && b.dataset.mode !== 'source');
  }
  // 状态栏
  const sb = $('#statusbar');
  sb.classList.toggle('empty', !d);
  $('#sb-enc').textContent = d ? d.encoding + (d.bom ? ' BOM' : '') + (d.lossy ? ' ⚠' : '') : '';
  $('#sb-enc').title = d && d.lossy ? '有无法解码的字节，可能选错了编码。点击以其他编码重新打开' : '编码：点击以其他编码重新打开，或转换编码后保存';
  const eol = d ? (view.eolOverride || d.eol) : '';
  $('#sb-eol').textContent = eol + (d && view.eolOverride ? ' *' : '');
  $('#sb-eol').title = d && view.eolOverride ? `换行符：已转换为 ${view.eolOverride}，保存后生效` : '换行符：点击转换';
  $('#sb-ro').textContent = view?.isReadonly() ? '只读' : '';
  $('#sb-mode').textContent = mode ? MODE_NAMES[mode] : '';
  const s = view && view.stats;
  $('#sb-words').textContent = !s ? '' : s.lines != null ? `${fmtInt(s.lines)} 行` : `${fmtInt(s.chars)} 字 · 约 ${s.minutes} 分钟`;
  $('#sb-zoom').textContent = d ? Math.round((tab.zoom || 1) * 100) + '%' : '';
  $('#cmt-btn').disabled = !d || !!d.paged;
  $('#export-btn').disabled = !d || !!d.paged;
  updateFollowStatus(view);
  updateCmtCount(view);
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
    box.textContent = `${v.data?.paged ? '块内行' : '行'} ${fmtInt(c.line + 1)}，列 ${c.col + 1}` + (c.selected ? `（已选 ${fmtInt(c.selected)}）` : '');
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

async function fileTypesMenu(at = $('#menu-btn'), opts = { align: 'right' }) {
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
    ], at, opts);
  }
}

// ---------- 欢迎文档、帮助与关于（F13 0.5 范围） ----------
async function openWelcome({ reset = false } = {}) {
  const openTab = init && init.welcomePath ? mgr.byPath(init.welcomePath) : null;
  if (reset) {
    let diskReset = false;
    if (openTab && openTab.view) openTab.view.holdAutoSave(true);
    try {
      const info = await invoke('review_info', { path: init.welcomePath });
      const deleting = info.exists && info.ours;
      const r = await choose({
        title: '重置欢迎文档？',
        message: '将恢复内置的《欢迎使用 Postil.md》原文和两条示例批注，你对欢迎文档的修改会被覆盖。'
          + (deleting ? `同时将删除《${basename(info.path)}》，其中的手写笔记也会删除。` : ''),
        buttons: [{ id: 'reset', label: '重置并打开', danger: true }, { id: 'cancel', label: '取消', primary: true }],
        cancel: 'cancel',
      });
      if (r !== 'reset') return null;
      const view = openTab?.view;
      const version = view?.editor?.version ?? 0;
      if (view) {
        clearTimeout(view.backupTimer);
        view.backupTimer = 0;
        await Promise.all([view.saving, view.writingBackup?.catch(() => {}), view.cmts.busy, view.checkingBackup]);
      }
      const cur = mgr.active();
      if (cur && !cur.path) mgr.replaceStart = cur.id;
      const res = await invoke('open_welcome', { reset: true, expectedReview: deleting ? info.fingerprint : null });
      diskReset = true;
      const t = mgr.byPath(res.path);
      if (t && t.view) {
        t.view.cmts.clearHistory();
        const keepInput = t.view.dirty && (t.view.editor?.version ?? 0) !== version;
        if (!keepInput) await t.view.clearWelcomeBackup();
        await t.view.checkExternal({ force: true, discard: !keepInput, reason: 'welcome-reset', ver: version });
        await t.view.cmts.load();
      }
      toast('已重置欢迎文档与示例批注', { ms: 2200 });
      return res;
    } catch (e) {
      mgr.replaceStart = null;
      const status = diskReset ? '原文与示例批注已恢复，清理当前标签失败，请重试' : '重置欢迎文档失败';
      toast(`${status}：${e}`, { error: true, ms: 5000 });
      return null;
    } finally {
      if (openTab?.view && !openTab.view.disposed) {
        openTab.view.holdAutoSave(false);
        if (openTab.view.dirty) openTab.view.scheduleBackup();
      }
    }
  }
  const cur = mgr.active();
  if (cur && !cur.path) mgr.replaceStart = cur.id;
  try {
    return await invoke('open_welcome', { reset: false });
  } catch (e) {
    mgr.replaceStart = null;
    toast(`打开欢迎文档失败：${e}`, { error: true, ms: 5000 });
    return null;
  }
}

async function openSettingsFile() {
  const cur = mgr.active();
  if (cur && !cur.path) mgr.replaceStart = cur.id;
  try {
    return await invoke('open_settings_file');
  } catch (e) {
    mgr.replaceStart = null;
    toast(`打开设置文件失败：${e}`, { error: true, ms: 5000 });
    return null;
  }
}

function openDataDir() {
  return invoke('open_data_dir').catch((e) => toast(`打开数据目录失败：${e}`, { error: true }));
}

function openAiSetup() {
  const v = activeView();
  const canCopyPrompt = !!(v && v.data && !v.cmts.error && v.cmts.counts().open > 0);
  return aiSetupDialog({
    canCopyPrompt,
    onCopyPrompt: () => runCommand('copyPrompt'),
    onPromptTemplate: () => runCommand('promptTemplate'),
  });
}

function openAbout() {
  return aboutDialog({
    dataDir: init ? init.dataDir : '',
    portable: !!(init && init.portable),
    onOpenDataDir: () => runCommand('openDataDir'),
    onOpenWelcome: () => runCommand('welcome'),
    onOpenSettings: () => runCommand('openSettings'),
  });
}

function openHelpMenu(at = $('#menu-btn'), opts = { align: 'right' }) {
  helpMenu(at, opts, {
    portable: !!(init && init.portable),
    onWelcome: () => runCommand('welcome'),
    onResetWelcome: () => runCommand('resetWelcome'),
    onShortcuts: () => runCommand('shortcuts'),
    onAiSetup: () => runCommand('aiSetup'),
    onFileTypes: () => runCommand('fileTypes'),
    onOpenSettings: () => runCommand('openSettings'),
    onOpenDataDir: () => runCommand('openDataDir'),
    onAbout: () => runCommand('about'),
  });
}

function handleWelcomeAction(act, anchorEl) {
  if (act === 'setup-ai') openAiSetup();
  else if (act === 'set-default') fileTypesMenu(anchorEl || $('#menu-btn'), anchorEl ? { align: 'left' } : { align: 'right' });
}

/** Ctrl+F / Ctrl+H：源码一侧查源码（可以替换），否则查阅读视图 */
async function openFind(replace) {
  const v = activeView();
  if (!v || !v.data) return;
  const src = sourceContext(v);
  if (!src && !replace && v.formatPreview?.search) {
    v.formatPreview.search.focus();
    v.formatPreview.search.select();
    return;
  }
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

// ---------- 导出与打印（F8-01） ----------
const exportHooks = {
  closeOverlays: () => { closeMenu(); closeLightbox(); composer.hideTools(); },
  restoreOverlays: (prevFocus) => {
    if (composer.isOpen()) {
      composer.place();
      if (prevFocus && composer.box.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
    }
  },
  restoreTitle: () => { if (lastTitle) document.title = lastTitle; },
  restoreFind: () => { if (!refreshDiagramFind(activeView())) find.repaint(); },
  activeView: () => activeView(),
};

function exportMenu(at = $('#export-btn'), opts = { align: 'right' }, v = activeView(), scope = platformCopyScope(v)) {
  const doc = !!(v && v.data);
  showMenu([
    { label: scope?.range ? '复制选中内容为富文本' : '复制为富文本', note: 'Word / WPS', disabled: !doc, action: () => runCommand('copyRich') },
    { label: '复制到平台…', note: scope?.range || scope?.source ? '选中内容' : '全文', disabled: !doc, action: () => platformMenu(v, scope, at, opts) },
    { label: '复制当前章节为长图', note: '可粘贴到微信', disabled: !doc, action: () => runCommand('copySectionImage') },
    { label: '复制全文为长图', kbd: 'Ctrl+Shift+I', disabled: !doc, action: () => runCommand('copyLongImage') },
    { sep: true },
    { label: '导出 HTML…', note: '单文件离线可看', disabled: !doc, action: () => runCommand('exportHtml') },
    { label: '导出 Word 文档…', note: '可套用模板', disabled: !doc, action: () => runCommand('exportDocx') },
    { label: '导出 PDF…', note: '带书签', disabled: !doc, action: () => runCommand('exportPdf') },
    { label: '导出长图 PNG…', disabled: !doc, action: () => runCommand('exportPng') },
    { sep: true },
    { label: '打印…', kbd: 'Ctrl+P', disabled: !doc, action: () => runCommand('print') },
  ], at, opts);
}

function platformMenu(v, scope, at, opts) {
  showMenu(Object.entries(platformNames).map(([id, name]) => ({
    label: name, action: () => copyRich(v, exportHooks, id, scope),
  })), at, opts);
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
    case 'welcome': return openWelcome({ reset: false });
    case 'resetWelcome': return openWelcome({ reset: true });
    case 'shortcuts': return shortcutsDialog();
    case 'aiSetup': return openAiSetup();
    case 'openSettings': return openSettingsFile();
    case 'openDataDir': return openDataDir();
    case 'help': return openHelpMenu();
    case 'about': return openAbout();
    case 'find': return openFind(false);
    case 'replace': return openFind(true);
    case 'gotoLine': return gotoLine();
    case 'save': return save();
    case 'saveAs': return save({ as: true });
    case 'reload': { const v = activeView(); return v ? manualReload(v) : null; }
    case 'health': return showHealth(activeView());
    case 'present': return openReadingMode('present');
    case 'focus': return openReadingMode('focus');
    case 'autoReload': return toggleAutoReload();
    case 'sidebar': return sidebar.toggle();
    case 'fileTree': return sidebar.showPanel('files');
    case 'recentFiles': return sidebar.showPanel('recent');
    case 'closeWorkspace': return setWorkspace(null);
    case 'wordWrap': return setSettings({ editor: { wordWrap: !settings.editor.wordWrap } }).catch((e) => toast(String(e), { error: true }));
    case 'newComment': return newComment();
    case 'docComment': { const v = activeView(); return v ? compose(v, { document: true }) : null; }
    case 'rail': return setRail(!cmtUi.railOpen);
    case 'commentList': return sidebar.showPanel('comments');
    case 'commentStorage': { const v = activeView(); return storageMenu(v && v.data ? v.cmts : null, $('#menu-btn'), { align: 'right' }); }
    case 'commentHistory': { const v = activeView(); return v && v.data ? v.cmts.openHistory() : null; }
    case 'author': return authorDialog();
    case 'copyPrompt': return copyPrompt();
    case 'writeReview': return writeReview();
    case 'openReview': { const v = activeView(); return v && v.data ? openReview(v.cmts) : null; }
    case 'promptTemplate': return templateDialog();
    case 'copyRich': return copyRich(activeView(), exportHooks);
    case 'copySectionImage': return exportLongImage(activeView(), { scope: 'section', dest: 'clipboard' }, exportHooks);
    case 'copyLongImage': return exportLongImage(activeView(), { scope: 'all', dest: 'clipboard' }, exportHooks);
    case 'exportHtml': return exportHtml(activeView(), {}, exportHooks);
    case 'exportDocx': return exportDocx(activeView(), null, exportHooks);
    case 'exportPdf': return exportPdf(activeView(), { configure: true }, exportHooks);
    case 'exportPng': return exportLongImage(activeView(), { scope: 'all', dest: 'file', configure: true }, exportHooks);
    case 'print': return printDocument(activeView(), exportHooks);
    case 'appearance': return appearanceMenu();
    default: return null;
  }
}

function openReadingMode(mode) {
  if (reading.available()) {
    find.close();
    composer.close();
    composer.hideTools();
    speech.stop();
  }
  return reading.toggle(mode);
}

function setAutoSave(mode) {
  setSettings({ editor: { autoSave: mode } }).then(() => {
    toast(mode === 'off' ? '已关闭自动保存' : mode === 'afterDelay' ? `停止输入 ${settings.editor.autoSaveDelay / 1000} 秒后自动保存` : '窗口失去焦点时自动保存');
  }, (e) => toast(String(e), { error: true }));
}

function mainMenu() {
  const v = activeView();
  const doc = !!(v && v.data);
  const canRead = readingAvailable(v) && v.tab.mode !== 'source';
  const selection = canRead && readingSelection(v)?.cloneRange();
  const scope = platformCopyScope(v);
  const src = doc && v.tab.mode !== 'read';
  const auto = settings.editor.autoSave;
  const n = doc ? v.cmts.counts() : null;
  showMenu([
    { label: '打开文件…', kbd: 'Ctrl+O', action: () => runCommand('open') },
    { label: '打开文件夹…', kbd: 'Ctrl+Shift+O', note: '设为工作区', action: () => runCommand('openFolder') },
    { label: '关闭工作区', note: mgr.workspace ? basename(mgr.workspace.replace(/[\\/]+$/, '')) : '', disabled: !mgr.workspace, action: () => runCommand('closeWorkspace') },
    { label: '新建标签', kbd: 'Ctrl+N', action: () => runCommand('newTab') },
    { label: '新建窗口', kbd: 'Ctrl+Shift+N', action: () => runCommand('newWindow') },
    { label: '重新打开关闭的标签', kbd: 'Ctrl+Shift+T', action: () => runCommand('reopen') },
    { sep: true },
    { label: '保存', kbd: 'Ctrl+S', disabled: !doc, action: () => runCommand('save') },
    { label: '另存为…', kbd: 'Ctrl+Shift+S', disabled: !doc, action: () => runCommand('saveAs') },
    { label: '重新加载', disabled: !doc, action: () => runCommand('reload') },
    { label: '文档体检…', disabled: !doc, action: () => runCommand('health') },
    { label: '导出与打印…', disabled: !doc, action: () => exportMenu($('#menu-btn'), { align: 'right' }, v, scope) },
    { label: '打印…', kbd: 'Ctrl+P', disabled: !doc, action: () => runCommand('print') },
    { sep: true },
    { label: '查找…', kbd: 'Ctrl+F', disabled: !doc, action: () => runCommand('find') },
    { label: '替换…', kbd: 'Ctrl+H', disabled: !src || v.isReadonly(), action: () => { if (v.tab.mode === 'split') v.editor && v.editor.focus(); runCommand('replace'); } },
    { label: '转到行…', kbd: 'Ctrl+G', disabled: !doc, action: () => runCommand('gotoLine') },
    { label: sidebar.shown() ? '收起侧栏' : '显示侧栏', kbd: 'Ctrl+B', action: () => runCommand('sidebar') },
    { label: '文件夹树', action: () => runCommand('fileTree') },
    { label: '最近文件', action: () => runCommand('recentFiles') },
    { label: '外观…', note: `${themeLabel()} · ${schemeLabel()}`, action: () => runCommand('appearance') },
    { label: '演示模式', kbd: 'F5', disabled: !readingAvailable(v), action: () => runCommand('present') },
    { label: '专注模式', kbd: 'F11', disabled: !readingAvailable(v), action: () => runCommand('focus') },
    { label: '朗读全文', disabled: !canRead, action: () => speech.start(v) },
    ...(selection ? [{ label: '朗读选中内容', action: () => speech.start(v, selection) }] : []),
    ...(speech.active ? [{ label: '停止朗读', action: () => speech.stop() }] : []),
    { sep: true },
    { title: '批注' },
    { label: '新建批注', kbd: 'Ctrl+Alt+M', disabled: !doc, action: () => runCommand('newComment') },
    { label: '添加全文意见…', disabled: !doc, action: () => runCommand('docComment') },
    { label: '批注栏', checked: cmtUi.railOpen, action: () => runCommand('rail') },
    { label: '批注列表', action: () => runCommand('commentList') },
    { label: '显示已解决的批注', checked: cmtUi.status !== 'open', action: () => setStatus(cmtUi.status === 'open' ? 'all' : 'open') },
    { label: `全部解决${n && n.open ? `（${n.open}）` : ''}`, disabled: !n || !n.open, action: () => v.cmts.resolveAll() },
    { label: `删除所有已解决的批注${n && n.resolved ? `（${n.resolved}）` : ''}`, disabled: !n || !n.resolved, action: () => v.cmts.deleteResolved() },
    {
      label: '存储模式…',
      note: doc ? (v.cmts.storage === 'inline' ? '原文注释' : '旁路文件') : ((settings.comments && settings.comments.storage) === 'inline' ? '默认：原文注释' : '默认：旁路文件'),
      action: () => runCommand('commentStorage'),
    },
    ...(doc && v.cmts.history.length ? [{ label: `已处理的原文批注历史（${v.cmts.history.length}）…`, action: () => runCommand('commentHistory') }] : []),
    { label: '作者名…', note: authorName(), action: () => runCommand('author') },
    { sep: true },
    { title: '交给 AI' },
    { label: '让 AI 处理…', disabled: !n?.open, action: () => runAi(v.cmts) },
    { label: 'AI 命令行模板…', action: manageTemplates },
    { label: '复制为提示词', kbd: 'Ctrl+Shift+C', disabled: !n || !n.open, action: () => runCommand('copyPrompt') },
    { label: '审阅文件…', disabled: !doc, action: () => { const r = $('#menu-btn').getBoundingClientRect(); reviewMenu(v.cmts, { x: r.right - 240, y: r.bottom + 4 }); } },
    { label: '提示词模板…', action: () => runCommand('promptTemplate') },
    { label: '配置 AI 工具（MCP）…', action: () => runCommand('aiSetup') },
    { sep: true },
    { title: '编辑器' },
    { label: '自动换行', checked: settings.editor.wordWrap, action: () => runCommand('wordWrap') },
    { label: '格式工具栏', checked: settings.editor.formatToolbar, action: () => setSettings({ editor: { formatToolbar: !settings.editor.formatToolbar } }).catch(e => toast(String(e), { error: true })) },
    { label: 'Vim 键位', checked: settings.editor.vim, action: () => setSettings({ editor: { vim: !settings.editor.vim } }).catch(e => toast(String(e), { error: true })) },
    { label: '粘贴图片目录…', action: async () => {
      const r = await ask({ title: '粘贴图片目录', message: '相对于当前 Markdown 文档，可使用多级目录。',
        input: { value: settings.editor.imageDirectory }, buttons: [{ id: 'ok', label: '保存', primary: true }, { id: 'cancel', label: '取消' }] });
      if (r.id === 'ok') await setSettings({ editor: { imageDirectory: r.value.trim() } }).catch(e => toast(String(e), { error: true }));
    } },
    { label: '自动保存：关闭', checked: auto === 'off', action: () => setAutoSave('off') },
    { label: `自动保存：停止输入 ${settings.editor.autoSaveDelay / 1000} 秒后`, checked: auto === 'afterDelay', action: () => setAutoSave('afterDelay') },
    { label: '自动保存：窗口失去焦点时', checked: auto === 'onBlur', action: () => setAutoSave('onBlur') },
    { sep: true },
    { title: 'AI 跟随' },
    { label: '自动重载', checked: !settings.follow || settings.follow.autoReload !== false, action: () => runCommand('autoReload') },
    { sep: true },
    { label: '设为默认打开方式…', action: () => runCommand('fileTypes') },
    { label: 'PlantUML 渲染…', action: () => configurePlantuml().catch(e => toast(String(e), { error: true })) },
    { label: '帮助…', note: '欢迎文档 · 快捷键', action: () => runCommand('help') },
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
    await v.discard();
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
      label: t.label, checked: d.encoding === t.encoding && !!d.bom === t.bom, disabled: v.isReadonly(),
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
    { label: 'CRLF（Windows）', checked: cur === 'CRLF', disabled: v.isReadonly(), action: () => v.setEol('CRLF') },
    { label: 'LF（Unix / macOS）', checked: cur === 'LF', disabled: v.isReadonly(), action: () => v.setEol('LF') },
    { sep: true },
    { title: '转换后保存时整篇改用新的换行符' },
  ], { x: r.left, y: r.top - 4 });
}

// ---------- 快捷键 ----------
/** 浏览器自带、会让页面跳走或丢状态的快捷键（含浏览器自带的查找 F3、Ctrl+G、帮助 F1） */
function browserKey(e) {
  const ctrl = e.ctrlKey || e.metaKey;
  return e.key === 'F1' || e.key === 'F5' || e.key === 'F11' || e.key === 'F3' || e.key === 'F7' || e.key === 'BrowserBack' || e.key === 'BrowserForward' ||
    (ctrl && ['KeyR', 'KeyS', 'KeyU', 'KeyF', 'KeyG', 'KeyJ', 'KeyH', 'KeyL', 'KeyD', 'KeyB', 'KeyP'].includes(e.code)) ||
    (ctrl && e.shiftKey && e.code === 'KeyI') ||
    (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'));
}

// 捕获阶段：应用级快捷键，焦点在哪里都生效。处理过的按键不再交给编辑器
window.addEventListener('keydown', (e) => {
  // 输入法正在组字、对话框或冲突合并视图开着：都不处理
  if (e.isComposing || e.keyCode === 229 || dialogOpen() || mergeOpen()) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const code = e.code;
  // 看大图时按键先给灯箱
  if (lightboxOpen()) {
    if (lightboxKey(e)) { e.preventDefault(); e.stopPropagation(); return; }
    if (!ctrl) { if (browserKey(e)) e.preventDefault(); return; }
  }
  const v = activeView();
  const stop = () => { e.preventDefault(); e.stopPropagation(); closeMenu(); };
  if (reading.key(e)) { stop(); return; }
  if (reading.mode === 'present') return;
  if (!ctrl && !e.altKey && !e.shiftKey && (e.key === 'F5' || e.key === 'F11')) {
    stop();
    if (!e.repeat) runCommand(e.key === 'F5' ? 'present' : 'focus');
    return;
  }
  if (reading.mode === 'focus') return;
  // 批注的输入框（新建、回复）自己处理 Esc 和 Ctrl+Enter
  const inCmt = e.target.closest && e.target.closest('.cmt-composer, .cmt-editor');
  if (inCmt && (e.key === 'Escape' || (e.key === 'Enter' && ctrl))) return;
  if (e.key === 'Escape' && composer.isOpen()) { stop(); composer.close(); return; }
  if (e.key === 'F1' && !ctrl && !e.altKey && !e.shiftKey) { stop(); runCommand('shortcuts'); return; }
  if (e.key === 'F3' && !ctrl) { stop(); find.step(e.shiftKey ? -1 : 1, { editor: sourceContext(v) }); return; }
  if (e.altKey && !ctrl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    stop();
    if (v) { if (e.key === 'ArrowLeft') v.goBack(); else v.goForward(); }
    return;
  }
  if (!ctrl && !e.altKey && code === 'KeyN' && v && v.tab.mode !== 'source' && !e.target.closest?.('input, textarea, [contenteditable="true"], .cm-editor') && v.marks.step(e.shiftKey ? -1 : 1)) {
    stop(); return;
  }
  // Alt+↓ / Alt+↑：下一条 / 上一条批注（源码编辑器里留给“移动行”）
  if (e.altKey && !ctrl && !e.shiftKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && v && v.data && !sourceContext(v) && !(e.target.closest && e.target.closest('input, textarea'))) {
    stop();
    v.cmts.step(e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (e.key === 'Escape' && find.isOpen()) { stop(); find.close(); return; }
  if (e.key === 'Escape' && sidebar.closeFloat()) { stop(); return; }
  if (!ctrl) return;
  if (code === 'KeyM' && e.altKey && !e.shiftKey) { stop(); runCommand('newComment'); return; }
  // Ctrl+Z：焦点不在编辑器和输入框里时撤销批注操作（解决、删除、应用修改建议）
  if (code === 'KeyZ' && !e.shiftKey && !e.altKey && v && v.cmts.canUndo() && !sourceContext(v) && !(e.target.closest && e.target.closest('input, textarea, .cm-editor'))) {
    stop();
    v.cmts.undo();
    return;
  }
  const shift = e.shiftKey;
  let handled = true;
  // Ctrl+Shift+C：复制为提示词（PRD §9.3）；Ctrl+C 照常复制
  if (code === 'KeyC') { if (shift && !e.altKey) { stop(); runCommand('copyPrompt'); } return; }
  if (code === 'KeyI' && shift && !e.altKey) runCommand('copyLongImage');
  else if (code === 'KeyP' && !shift && !e.altKey) runCommand('print');
  else if (code === 'KeyS') runCommand(shift ? 'saveAs' : 'save');
  else if (code === 'KeyF' && !shift && !e.altKey) runCommand('find');
  else if (code === 'KeyH' && !shift && !e.altKey) { if (sourceContext(v)) runCommand('replace'); }
  else if (code === 'KeyG' && !shift && !e.altKey) runCommand('gotoLine');
  else if (code === 'KeyB' && !shift && !e.altKey && !sourceContext(v) && !e.target.closest?.('input, textarea, [contenteditable="true"]')) sidebar.toggle();
  else if (code === 'KeyO' && !e.altKey) runCommand(shift ? 'openFolder' : 'open');
  else if (code === 'KeyN' && !e.altKey) runCommand(shift ? 'newWindow' : 'newTab');
  else if ((code === 'KeyW' || e.key === 'F4') && !e.altKey) runCommand('closeTab');
  else if (code === 'KeyT' && shift && !e.altKey) runCommand('reopen');
  else if (code === 'Tab' || code === 'PageDown' || code === 'PageUp') mgr.step(code === 'PageUp' || (code === 'Tab' && shift) ? -1 : 1);
  else if (/^Digit[1-9]$/.test(code) && !shift && !e.altKey) mgr.nth(code === 'Digit9' ? -1 : Number(code.slice(5)) - 1);
  else if (code === 'KeyE' && !shift && !e.altKey) { if (v) setMode(v.tab.mode === 'read' ? 'source' : 'read'); }
  else if (code === 'Backslash' && !shift && !e.altKey) { if (v) setMode(v.tab.mode === 'split' ? 'read' : 'split'); }
  else if (code === 'Equal' || code === 'NumpadAdd') zoomBy(0.1);
  else if (code === 'Minus' || code === 'NumpadSubtract') zoomBy(-0.1);
  else if (code === 'Digit0' || code === 'Numpad0') zoomBy(0);
  else if (code === 'Comma' && !shift && !e.altKey) runCommand('openSettings');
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

// 自动保存（窗口失去焦点时）
window.addEventListener('blur', () => {
  if (settings.editor.autoSave !== 'onBlur' || dialogOpen() || mergeOpen()) return;
  for (const t of mgr.tabs) if (t.view && t.view.dirty) saveView(t.view, { auto: true });
});

/** 源码编辑器里的右键菜单 */
function editorMenu(v, e) {
  const ed = v.editor;
  const ro = v.isReadonly();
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
      action: () => pasteIntoEditor(v),
    },
    { label: '全选', kbd: 'Ctrl+A', action: () => ed.selectAll() },
    ...(v.data.kind === 'markdown' && !ro ? [{ label: '对齐表格', action: () => v.format('formatTable') }] : []),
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
  if (reading.mode) return;
  const v = activeView();
  if (v && v.editor && v.src.contains(e.target) && e.target.closest('.cm-editor')) { editorMenu(v, e); return; }
  const sel = String(window.getSelection() || '');
  const items = [];
  if (sel) items.push({ label: '复制', kbd: 'Ctrl+C', action: () => navigator.clipboard.writeText(sel) });
  const inDoc = v && v.data && !v.gated && v.content.contains(e.target);
  if (inDoc) {
    const scope = platformCopyScope(v);
    if (readingAvailable(v) && scope.range) items.push({ label: '朗读选中内容', action: () => speech.start(v, scope.range) });
    items.push({ label: scope.range ? '复制选中内容为富文本' : '复制全文为富文本', action: () => runCommand('copyRich') });
    const point = { x: e.clientX, y: e.clientY };
    items.push({ label: '复制到平台…', action: () => platformMenu(v, scope, point) });
    let svg = e.target.closest('svg:not(.katex svg)');
    for (let outer = svg?.parentElement?.closest('svg'); outer; outer = svg.parentElement?.closest('svg')) svg = outer;
    const figure = e.target.closest('.mermaid-block') || svg || e.target.closest('table');
    if (figure) {
      const table = figure.matches('table');
      const subject = table ? '表格' : '图表';
      const revision = v.renderSeq;
      const output = (format, save = false) => exportFigure(v, figure, format, save, revision, exportHooks);
      for (const format of ['png', 'svg']) {
        items.push({ label: `复制${subject}为 ${format.toUpperCase()}`, action: () => output(format) },
          { label: `${subject}另存为 ${format.toUpperCase()}…`, action: () => output(format, true) });
      }
      if (table) items.push({ label: '复制表格为 TSV', action: () => output('tsv') });
    }
  }
  const blk = inDoc && e.target.closest('[data-line]');
  if (blk) {
    const line = v.lineAt(blk, e.clientY);
    items.push({ label: `在源码中查看（第 ${line + 1} 行）`, note: '双击', action: () => v.revealSource(line) });
  }
  if (inDoc) {
    const at = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 1, height: 1 };
    const range = composer.selectionIn(v);
    const x = elementAt(v, e.target);
    const top = topBlockOf(v, e.target);
    items.push({ sep: true });
    if (range) {
      const r = range.cloneRange();
      items.push({ label: '批注选中的文字', kbd: 'Ctrl+Alt+M', action: () => compose(v, { range: r }) });
      items.push({ label: '建议修改…', action: () => compose(v, { range: r }, null, 'suggestion') });
      items.push({ label: '提问…', action: () => compose(v, { range: r }, null, 'question') });
    }
    if (x) items.push({ label: x.kind === 'cell' ? '批注这个单元格' : x.kind === 'node' ? '批注这个节点' : x.kind === 'edge' ? '批注这条连线' : x.kind === 'data' ? '批注这个数据项' : '批注这个标签', action: () => compose(v, { element: x }, at) });
    if (top) items.push({ label: '批注这一块', action: () => compose(v, { block: top }) });
    items.push({ label: '添加全文意见…', action: () => compose(v, { document: true }, at) });
    items.push(
      { sep: true },
      { label: '复制当前章节为长图', action: () => runCommand('copySectionImage') },
      { label: '复制全文为长图', kbd: 'Ctrl+Shift+I', action: () => runCommand('copyLongImage') },
      { label: '导出 HTML…', action: () => runCommand('exportHtml') },
      { label: '导出 Word 文档…', action: () => runCommand('exportDocx') },
      { label: '导出 PDF…', action: () => runCommand('exportPdf') },
      { label: '打印…', kbd: 'Ctrl+P', action: () => runCommand('print') },
    );
  }
  if (v && v.data) items.push({ sep: true }, { label: '查找…', kbd: 'Ctrl+F', action: () => runCommand('find') });
  if (!items.length) return;
  showMenu(items, { x: e.clientX, y: e.clientY });
});

/** 右键所在的顶层块（可以整块批注的） */
function topBlockOf(v, target) {
  let b = target;
  while (b && b.parentElement !== v.content) b = b.parentElement;
  return b && b.matches('[data-line]') && !b.matches('hr') ? b : null;
}

// ---------- 界面按钮 ----------
// 鼠标按下时浏览器会清除正文选区；导出按钮及其两级菜单须能沿用原选区。
document.addEventListener('mousedown', e => {
  if (e.button !== 0 || !e.target.closest('#export-btn,#menu-btn,body > #menu')) return;
  const v = activeView();
  const editor = v?.tab.mode === 'split' ? v.editor : null;
  if (readingSelection(v) || (editor?.hasFocus() && editor.view.state.selection.ranges.some(range => !range.empty))) e.preventDefault();
});
$('#tab-new').addEventListener('click', () => runCommand('newTab'));
$('#side-btn').addEventListener('click', () => runCommand('sidebar'));
$('#menu-btn').addEventListener('click', mainMenu);
$('#export-btn').addEventListener('click', () => exportMenu($('#export-btn'), { align: 'right' }));
for (const b of document.querySelectorAll('#modes button')) b.addEventListener('click', () => setMode(b.dataset.mode));
$('#sb-mode').addEventListener('click', () => { const v = activeView(); if (v) setMode(v.tab.mode === 'read' ? 'source' : 'read'); });
$('#sb-zoom').addEventListener('click', () => zoomBy(0));
$('#sb-enc').addEventListener('click', encodingMenu);
$('#sb-eol').addEventListener('click', eolMenu);
$('#sb-pos').addEventListener('click', () => runCommand('gotoLine'));
$('#sb-follow').addEventListener('click', followMenu);
$('#sb-cmt').addEventListener('click', () => runCommand('commentList'));
$('#cmt-btn').addEventListener('click', () => runCommand('rail'));
// 回到窗口时重新核对当前文档及批注、文件夹树（网盘同步、网络盘或系统监视漏掉的变化）
window.addEventListener('focus', () => {
  if (sidebar.ftree.active) sidebar.ftree.refresh();
  sidebar.recent.refresh();
  const v = activeView();
  if (!v) return;
  if (v.data) v.cmts.load();
  if (v.data || v.error) v.checkExternal({ reason: 'focus' });
});

// ---------- 来自 Rust 的事件 ----------
function dropOverlay(state) {
  $('#drop-overlay').hidden = state !== 'enter';
}

/** 别的窗口保存了同一文件：这里没有未保存修改的标签按锚点块静默重载，有未保存修改的标出外部已修改 */
function docSaved({ path }) {
  notifyMergeDiskChanged(path);
  const key = pathKey(path);
  for (const t of mgr.tabs) {
    if (!t.view || !t.view.data || t.view.saving) continue;
    if (pathKey(t.path) === key) t.view.checkExternal({ reason: 'peer-save' });
  }
}

async function boot() {
  const t0 = performance.now();
  // 先注册监听再领取初始状态，避免漏掉就绪前后的打开请求
  await Promise.all([
    on('postil://open', async (p) => { await ready; mgr.handleOpen(p); }),
    on('postil://activate', async (p) => { await ready; mgr.activatePath(p.path, p.jump, { heading: p.heading || null, commentId: p.commentId || null, mode: p.mode || null }); }),
    on('postil://adopt-tab', async (p) => { await ready; mgr.adopt(p); }),
    on('postil://drag', (p) => dropOverlay(p.state)),
    on('postil://toast', (p) => toast(p.msg, { error: !!p.error })),
    on('postil://close-request', async () => {
      await ready;
      if (mergeOpen()) { toast('请先完成或取消当前的冲突合并', { ms: 2600 }); return; }
      mgr.confirmCloseWindow();
    }),
    on('postil://settings', refreshSettings),
    on('postil://custom-css', refreshCustomCss),
    on('postil://doc-saved', async (p) => { await ready; docSaved(p); }),
    on('postil://new-files', async (paths) => { await ready; newFiles(paths); }),
    on('postil://recent-changed', async () => {
      await ready;
      sidebar.recent.refresh();
      if (!mgr.active()?.view) mgr.start.refreshRecent();
    }),
    on('postil://removed-files', async (paths) => { await ready; removeNotices(paths); }),
    on('postil://docs-changed', async (p) => { await ready; docsChanged(p); }),
    on('postil://watch-status', async (p) => { await ready; applyWatchModes(p && p.modes); }),
    on('postil://comments', async (p) => { await ready; commentsChanged(p); }),
    on('postil://review', async (p) => { await ready; reviewSynced(p); }),
    on('postil://tree-changed', async (p) => { await ready; sidebar.ftree.onChanged(p?.dirs, p?.limits?.[label]); }),
    on('postil://mcp-request', async (p) => { await ready; handleMcpRequest(p, { mgr, activeView }); }),
  ]);
  init = await invoke('init_window');
  speech.platform = init.platform;
  cmtUi.user = init.user || '';
  applyWatchModes(init.watchStatus);
  await refreshSettings();
  lastAutoReload = !settings.follow || settings.follow.autoReload !== false;
  lastCommentStorage = (settings.comments && settings.comments.storage) || 'sidecar';
  lastAgentNames = agentNamesSig();
  mgr.workspace = init.workspace || null;
  sidebar.restore(init.side);
  // 打开文件夹得到的新窗口（还没有自己的侧栏设置）：先看文件面板
  if (mgr.workspace && (init.openWorkspaceOnReady || (!init.side && !init.tabs.length))) sidebar.showPanel('files', { remember: false });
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
      reloadCount: v ? v.reloadCount : 0, reloadedAt: v ? v.reloadedAt : null, externalState: v ? v.externalState : null,
      watchMode: t.path ? watchModeOf(t.path) : null,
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
  /** 文件夹树（F9-02） */
  fileTree: () => sidebar.ftree.state(),
  ftree: sidebar.ftree,
  useReveal,
  setWorkspace: (p) => setWorkspace(p),
  toggleSidebar: (open) => sidebar.toggle(open),
  find: () => find.state(),
  findBar: find,
  lightbox: () => lightboxState(),
  closeLightbox,
  copyImage,
  useClipboard,
  dialog: () => dialogState(),
  answer: (id, value) => answerDialog(id, value),
  merge: () => mergeState(),
  mergeAct: (cmd, arg) => mergeAct(cmd, arg),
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
  /** 当前标签的批注 */
  comments: () => { const v = activeView(); return v ? v.cmts.state() : null; },
  cm: () => { const v = activeView(); return v ? v.cmts : null; },
  composer,
  composerState: () => composer.state(),
  compose: (how, kind) => compose(activeView(), how, null, kind),
  setCommentStatus: (s) => setStatus(s),
  switchCommentStorage: (mode) => { const v = activeView(); return v && v.data ? v.cmts.switchStorage(mode) : null; },
  openCommentHistory: () => { const v = activeView(); return v && v.data ? v.cmts.openHistory() : null; },
  setRail,
  commentUi: () => ({ ...cmtUi }),
  /** 交给 AI：文字剪贴板换成内存出口（测试用，null 恢复系统剪贴板） */
  useTextClipboard,
  /** AI 跟随诊断与控制（F6） */
  watchModes: () => Object.fromEntries(watchModes),
  reload: () => { const v = activeView(); return v ? manualReload(v) : null; },
  checkExternal: (opts) => { const v = activeView(); return v ? v.checkExternal(opts) : null; },
  /** 导出与打印（F8-01） */
  exportState,
  useExportClipboard,
  usePrint,
  exportRich: () => copyRich(activeView(), exportHooks),
  exportHtml: (path) => exportHtml(activeView(), { path }, exportHooks),
  buildExportHtml: () => { const v = activeView(); return v && v.data && !v.gated ? buildExportHtml(v, exportHooks) : null; },
  exportLongImage: (opts) => exportLongImage(activeView(), opts, exportHooks),
  exportDocx: (opts) => exportDocx(activeView(), opts, exportHooks),
  exportPdf: (path) => exportPdf(activeView(), { path }, exportHooks),
  printDoc: () => printDocument(activeView(), exportHooks),
  /** 测试用：不改设置、强制亮色或暗色（null 恢复按设置） */
  setSchemeForTest: (scheme) => forceScheme(scheme),
  /** 外观（F12） */
  appearance: () => ({ ...appearance }),
  /** 测试用：当前标签的阅读视图，按当前主题和明暗把全部 Mermaid 图画完 */
  drawAllDiagrams: () => { const v = activeView(); return v && v.data ? v.drawAllDiagrams() : null; },
  /** F13 路径与设置重载诊断 */
  paths: () => ({ welcome: init?.welcomePath || '', settings: init?.settingsPath || '', dataDir: init?.dataDir || '', portable: !!(init && init.portable) }),
  reloadSettings: () => invoke('reload_settings'),
  /** F5 MCP 诊断辅助 */
  readerContext: () => buildReaderContext(mgr, activeView()),
  aiMcpStatus: () => invoke('ai_mcp_status'),
};

boot().catch((e) => {
  report(e);
  invoke('show_window').catch(() => {});
});
