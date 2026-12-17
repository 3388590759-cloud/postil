// Postil 窗口入口：启动、快捷键、状态栏、菜单、来自 Rust 的事件
import { invoke, on, report, label } from './ipc.js';
import { $, basename, el, toast, fmtInt, pathKey } from './util.js';
import { TabManager } from './tabs.js';
import {
  appearance, onAppearance, forceScheme, THEMES, SCHEMES, WIDTH_PRESETS, WIDTH_MIN, WIDTH_MAX, WIDTH_DEFAULT, themeLabel, schemeLabel,
  customCssError, refreshCustomCss,
} from './appearance.js';
import { showMenu, closeMenu, menuOpen } from './menu.js';
import { Sidebar } from './sidebar.js';
import { FindBar } from './find.js';
import { lightboxKey, lightboxCommand, lightboxOpen, lightboxState, closeLightbox, copyImage, useClipboard } from './lightbox.js';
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
import { diagramTargets } from './chart-elements.js';
import { reviewMenu, openReview, templateDialog, storageMenu } from './handoff.js';
import { runAi, manageTemplates } from './ai_cli.js';
import { reviewChanges } from './ai-review.js';
import { showWorkspace } from './workspace.js';
import { msg, fail } from './review-tools.js';
import { useReveal } from './filetree.js';
import {
  copyRich, platformNames, readingSelection, platformCopyScope,
  exportFigure, buildExportHtml, exportHtml, exportPackage, exportLongImage, exportPdf, exportDocx, printDocument,
  useExportClipboard, usePrint, exportState,
} from './export.js';
import { shortcutsDialog, aiSetupDialog, aboutDialog, helpMenu } from './help.js';
import { checkForUpdate, offerUpdate, showCrashReport } from './updates.js';
import { agentNamesSig } from './cards.js';
import { handleMcpRequest, buildReaderContext } from './mcp_bridge.js';
import { showHealth } from './health.js';
import { ReadingView, readingAvailable } from './reading.js';
import { ReadingSpeech } from './reading-speech.js';
import { refreshMermaidPalette } from './mermaid.js';
import { bindingIssues, bindings, commands, matchesShortcut, shortcutFor, shortcutHint } from './shortcuts.js';
import { settingsPanel } from './settings-panel.js';
import { commandPalette } from './palette.js';
import { layoutOptions } from './export-layout.js';
import { diagnosticText, getLanguage, t as uiText } from './i18n.js';

const foundFiles = new Map();
let noticePath = null;
let noticeTimer = 0;
const MODE_NAMES = { get read() { return uiText("main.reading"); }, get source() { return uiText("docview.source"); }, get split() { return uiText("main.split"); } };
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
    title: uiText("main.text-width"), message: uiText("main.the-text-has-the-maximum-width-in", WIDTH_MIN, WIDTH_MAX, WIDTH_DEFAULT),
    input: {
      value: String(appearance.width),
      validate: (s) => {
        const n = Number(s.trim());
        return /^\d+$/.test(s.trim()) && n >= WIDTH_MIN && n <= WIDTH_MAX ? '' : uiText("main.enter-the-integer-number-between-1-and", WIDTH_MIN, WIDTH_MAX);
      },
    },
    buttons: [{ id: 'ok', label: uiText("dialog.ok"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
  });
  if (r.id === 'ok') setAppearance({ contentWidth: Number(r.value.trim()) }, uiText("main.document-width-1-px", Number(r.value.trim())));
}

async function fontDialog() {
  const body = el('div', 'appearance-fonts');
  const choices = el('datalist', '', { id: 'appearance-font-choices' });
  for (const family of ['Inter', 'Source Serif 4', 'JetBrains Mono']) {
    choices.append(el('option', '', { value: family }));
  }
  body.append(choices);
  const fields = [['bodyFont', uiText("main.body-font")], ['headingFont', uiText("main.heading-font")], ['codeFont', uiText("main.code-font")]].map(([key, text]) => {
    const label = el('label', 'appearance-font-field', { text });
    const input = el('input', 'dlg-input', {
      type: 'text', list: choices.id, placeholder: uiText("main.use-theme-default"), autocomplete: 'off', spellcheck: 'false', maxlength: '120',
    });
    const initial = settings.appearance[key];
    input.value = initial;
    label.append(input);
    body.append(label);
    return { key, input, initial };
  });
  const action = await choose({
    kind: 'appearance-fonts', title: uiText("main.fonts"),
    message: uiText("main.you-can-use-an-inline-font-or"), body,
    buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'ok', label: uiText("ai_cli.save"), primary: true }],
  });
  if (action !== 'ok') return;
  const patch = {};
  for (const { key, input, initial } of fields) {
    const value = input.value.trim();
    if (value !== initial) patch[key] = value;
  }
  if (Object.keys(patch).length) await setAppearance(patch, uiText("main.font-settings-saved"));
}

async function customCssDialog() {
  const path = settings.appearance.customCss;
  const result = await ask({
    kind: 'custom-css', title: uiText("main.custom-css"),
    message: uiText("main.specifies-a-utf-8-css-file-the"),
    detail: customCssError(),
    input: {
      value: path, placeholder: uiText("main.file-path-e-g-theye-cs"),
      validate: async value => {
        try { await setSettings({ appearance: { customCss: value.trim() } }); return ''; }
        catch (e) { return String(e); }
      },
    },
    buttons: [
      { id: 'clear', label: uiText("main.disable"), disabled: !path }, { id: 'browse', label: uiText("main.select-file") },
      { id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'ok', label: uiText("ai_cli.save"), primary: true },
    ],
  });
  if (result.id === 'clear') await setAppearance({ customCss: '' }, uiText("main.custom-css-disabled"));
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
    { title: uiText("main.theme") },
    ...THEMES.map((t) => ({ label: t.label, note: t.note || '', checked: a.theme === t.id, action: () => setAppearance({ theme: t.id }, uiText("main.theme-1", t.label)) })),
    { sep: true },
    { title: uiText("main.light-or-dark") },
    ...SCHEMES.map((x) => ({
      label: x.label, note: x.id === 'system' && a.pref === 'system' ? uiText("main.current-1", a.scheme === 'dark' ? uiText("appearance.dark") : uiText("appearance.light")) : '',
      checked: a.pref === x.id, action: () => setAppearance({ scheme: x.id }, x.id === 'system' ? uiText("main.follow-the-light-and-dark-system-1", sysDark ? uiText("appearance.dark") : uiText("appearance.light")) : uiText("comments.switched-to-1", x.label)),
    })),
    { sep: true },
    { title: uiText("main.text-width") },
    ...WIDTH_PRESETS.map((w) => ({ label: `${w.label}（${w.width}px）`, checked: a.width === w.width, action: () => setAppearance({ contentWidth: w.width }) })),
    { label: uiText("main.custom"), note: preset ? '' : `${a.width}px`, checked: !preset, action: () => widthDialog() },
    { sep: true },
    { label: uiText("main.freeze-first-table-column"), note: uiText("main.scrolling-horizontally-on-wide-tables"), checked: a.freeze, action: () => setAppearance({ freezeFirstColumn: !a.freeze }) },
    { sep: true },
    { label: uiText("main.fonts-2"), action: fontDialog },
    { label: uiText("main.custom-css-2"), note: customCssError() ? uiText("main.file-read-failed") : (settings.appearance.customCss ? uiText("main.set") : uiText("ai_cli.close")), action: customCssDialog },
  ], at, opts);
}

/** 设置或关闭本窗口的工作区；返回新的工作区（关闭时为 null），失败时为 undefined */
async function setWorkspace(path) {
  try {
    const ws = await invoke('set_workspace', { path: path || null });
    mgr.setWorkspace(ws || null, 'set');
    toast(ws ? uiText("main.established-as-a-workspace-1", basename(ws.replace(/[\\/]+$/, '')) || ws) : uiText("main.workspace-closed"), { ms: 1800 });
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
  if (v.data.paged) { toast(uiText("export.segment-logs-for-viewing-only")); return; }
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
  const language = path.endsWith('\\data\\welcome\\welcome to postil.md') ? 'en' : 'zh-CN';
  if (path.endsWith('\\data\\welcome\\欢迎使用 postil.md') || language === 'en') target = welcomePath(language);
  else if (path.endsWith('\\data\\settings.json')) target = init.settingsPath;
  if (!target || pathKey(target) === pathKey(view.tab.path)) return null;
  return { target, open: async () => {
    const opened = isWelcomePath(target) ? await openWelcome({ language }) : await openSettingsFile();
    if (opened && !view.dirty && !view.pendingBackup) await mgr.close(view.tab.id, { record: false });
  } };
};

function isWelcomePath(p) {
  return !!p && !!init?.welcomePaths.some(path => pathKey(path) === pathKey(p));
}

function welcomePath(language = getLanguage()) {
  return init?.welcomePaths[language === 'en' ? 1 : 0] || '';
}

mgr.hooks.settingsReloaded = async (p, reason) => {
  if (!isSettingsPath(p)) return;
  try {
    const r = await invoke('reload_settings');
    if (r.warning || r.changed || reason === 'manual') {
      toast(diagnosticText(r.warning) || uiText("main.settings-reloaded-from-disk"), { error: !!r.warning, ms: r.warning ? 5000 : 2400 });
    }
  } catch (e) { toast(uiText("main.1-still-using-previous-settings", diagnosticText(e)), { error: true, ms: 5000 }); }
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
  if (v.tab.mode === 'source') toast(uiText("main.source-mode-does-not-show-the-comment"));
  else if (!v.cmts.list.length && !v.cmts.history.length) toast(uiText("main.this-document-does-not-have-an-comment"), { ms: 3500 });
  else if (!v.cmts.rail.on) {
    toast(window.innerWidth < WIDE_MIN ? uiText("main.use-the-comments-tab-in-the-sidebar", WIDE_MIN) : uiText("main.it-s-too-narrow-for-the-comment"), { ms: 3500 });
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
  b.textContent = n && n.open ? uiText("main.1-comments", fmtInt(n.open)) : '';
  b.title = n && n.lost ? uiText("main.comments-to-be-processed-where-1-lost", n.lost) : uiText("main.open-comments-tooltip");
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
    b.title = uiText("main.ai-follow-status");
    return;
  }
  const st = view.externalState;
  const on = !settings.follow || settings.follow.autoReload !== false;
  const mode = watchModeOf(view.tab.path);
  if (st === 'deleted') {
    b.textContent = uiText("main.file-deleted");
    b.classList.add('sb-warn');
    b.title = uiText("main.files-on-disk-have-been-removed-or");
  } else if (st === 'modified') {
    b.textContent = uiText("main.modified-outside-postil");
    b.classList.add('sb-warn');
    b.title = uiText("main.files-on-disk-have-been-externally-modified");
  } else if (st === 'error') {
    b.textContent = uiText("main.access-is-blocked");
    b.classList.add('sb-warn');
    b.title = uiText("main.could-not-read-the-file-after-an", view.externalErr || uiText("main.file-occupied"));
  } else if (!on) {
    b.textContent = st === 'pending' ? uiText("main.external-update") : uiText("main.watching-paused");
    if (st === 'pending') b.classList.add('sb-info');
    b.title = st === 'pending' ? uiText("main.auto-reload-has-been-suspended-and-files") : uiText("main.auto-reload-has-been-suspended-click-to");
  } else if (mode === 'poll') {
    b.textContent = uiText("main.polling-for-changes");
    b.classList.add('sb-follow-on');
    b.title = uiText("main.ai-following-rolling-mode-for-web-disks");
  } else if (mode === 'off') {
    b.textContent = uiText("main.not-monitored");
    b.title = uiText("main.the-folder-in-which-the-file-is");
  } else {
    b.textContent = uiText("main.following-changes");
    b.classList.add('sb-follow-on');
    b.title = uiText("main.ai-following-surveillance-parent-directory-external-modification");
  }
}

function toggleAutoReload() {
  const next = !(settings.follow && settings.follow.autoReload !== false);
  return setSettings({ follow: { autoReload: next } }).then(() => {
    toast(next ? uiText("main.auto-reload-resumed") : uiText("main.suspended-auto-reload"), { ms: 1800 });
  }, (e) => toast(String(e), { error: true }));
}

async function manualReload(v) {
  if (!v || !v.tab.path) return false;
  let discard = false;
  if (v.dirty) {
    const r = await choose({
      title: uiText("docview.unmodify-and-reload"),
      message: uiText("docview.1-has-unsaved-changes-reloading-will-discard", basename(v.tab.path)),
      buttons: [{ id: 'go', label: uiText("docview.discard-changes-and-reload"), danger: true }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }],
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
  if (changed) toast(uiText("main.reloaded"), { ms: 1400 });
  else if (!v.externalState) toast(uiText("main.already-up-to-date"), { ms: 1400 });
  return changed;
}


function noticeCount() {
  $('#sb-notices').textContent = foundFiles.size ? uiText("main.new-file") + foundFiles.size : '';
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
    card.querySelector('span').textContent = uiText("main.add") + basename(path) + ' ·';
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
    { label: uiText("main.refresh-and-go-to-first-change"), checked: settings.follow.jumpToFirst,
      action: () => setSettings({ follow: { jumpToFirst: !settings.follow.jumpToFirst } }).catch(report) },
    { title: uiText("main.when-new-markdown-files-are-found") },
    ...[['notify', uiText("main.notify-with-an-open-button")], ['background', uiText("main.open-in-a-background-tab")], ['recent', uiText("main.only-in-recent-documents")]].map(([id, label]) => ({
      label, checked: settings.follow.newFile === id, action: () => setSettings({ follow: { newFile: id } }).catch(report),
    })),
  ];
}

function followMenu() {
  const v = activeView();
  if (!v || !v.data) return;
  const mode = watchModeOf(v.tab.path);
  const on = !settings.follow || settings.follow.autoReload !== false;
  const modeDesc = mode === 'poll' ? uiText("main.polling-network-drive-fallback") : mode === 'off' ? uiText("main.not-monitored-folder-not-available") : uiText("main.watching-parent-folder-200-ms-debounce");
  let title = uiText("main.ai-follow-1", modeDesc);
  if (v.externalState === 'deleted') title = uiText("main.file-has-been-deleted-or-removed-externally");
  else if (v.externalState === 'modified') title = uiText("main.file-has-been-externally-modified-you-have");
  else if (v.externalState === 'error') title = uiText("main.access-blocked-1", v.externalErr || uiText("main.file-occupied"));
  else if (!on) title = v.externalState === 'pending' ? uiText("main.auto-reload-suspended-update-on-disk") : uiText("main.auto-reload-suspended");
  const r = $('#sb-follow').getBoundingClientRect();
  const items = [
    { title },
    { label: uiText("main.autoreload"), checked: on, action: () => toggleAutoReload() },
    { label: uiText("main.reload-now"), action: () => manualReload(v) },
    ...followOptions(),
  ];
  if (v.dirty && (v.externalState === 'modified' || v.externalState === 'deleted')) {
    items.push({ sep: true }, { label: v.externalState === 'modified' ? uiText("main.compare-and-merge-conflicts") : uiText("main.save-and-handle-conflicts"), action: () => saveView(v) });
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
  if (s.resolved) parts.push(uiText("main.1-article-solved", s.resolved));
  if (s.replied) parts.push(uiText("main.1-treatment-note-written", s.replied));
  if (parts.length) toast(uiText("main.ai-through-review-of-documents-1", parts.join('，')), { ms: 4000 });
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
    title: uiText("main.author-name-of-the-comment"), message: uiText("main.new-note-and-reply-to-this-name") + (cmtUi.user ? `（${cmtUi.user}）` : '') + '。',
    input: { value: (settings.comments && settings.comments.author) || '', placeholder: cmtUi.user || '', validate: (s) => (s.trim().length > 40 ? uiText("main.maximum-40-words") : '') },
    buttons: [{ id: 'ok', label: uiText("dialog.ok"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
  });
  if (r.id !== 'ok') return;
  try {
    await setSettings({ comments: { author: r.value.trim() } });
    toast(uiText("main.author-1", authorName()), { ms: 1600 });
  } catch (e) { toast(String(e), { error: true }); }
}

/** Ctrl+Alt+M：新建批注 */
function newComment(kind = 'comment') {
  const v = activeView();
  if (!v || !v.data) return;
  if (v.gated) { toast(uiText("main.the-big-document-has-not-been-rendered")); return; }
  composer.shortcut(v, kind);
}

let lastPlantuml = JSON.stringify(settings.plantuml);
let remoteImages = settings.privacy.remoteImages;
let lastLanguage = getLanguage(), lastKeys;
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
  const imagesChanged = remoteImages !== settings.privacy.remoteImages;
  remoteImages = settings.privacy.remoteImages;
  const languageChanged = lastLanguage !== getLanguage();
  lastLanguage = getLanguage();
  for (const t of mgr.tabs) {
    if (!t.view) continue;
    t.view.applySettings();
    if (imagesChanged || languageChanged) {
      closeLightbox();
      t.view.refreshCopy({ languageChanged });
    }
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
  const keys = JSON.stringify(settings.keys);
  const keysChanged = lastKeys !== keys;
  lastKeys = keys;
  if (languageChanged || keysChanged) {
    mgr.refreshShortcutHints();
    composer.refreshHints();
    refreshShortcutTitles();
  }
  if (keysChanged) {
    const issues = bindingIssues();
    if (issues.length) toast(uiText("main.shortcut-conflict-or-invalid-configuration-1", issues.slice(0, 4).join(' · ')), { error: true, ms: 6500 });
  }
  if (languageChanged) {
    sidebar.refreshCopy();
    mgr.refreshCopy();
    composer.refreshCopy();
  }
  updateChrome(mgr.active());
});

function refreshShortcutTitles() {
  for (const node of document.querySelectorAll('[data-shortcut]')) {
    const command = node.dataset.shortcut;
    if (node.closest('.doc, .content')) continue;
    const title = node.dataset.copyTitle ? uiText(node.dataset.copyTitle) : node.getAttribute('aria-label') || node.title;
    const hint = shortcutHint(command);
    node.title = hint ? `${title} (${hint})` : title;
    const keys = bindings(command).map(key => key.replaceAll('Ctrl+', 'Control+').replace(/\b(Up|Down|Left|Right)$/, 'Arrow$1'));
    if (keys.length) node.setAttribute('aria-keyshortcuts', keys.join(' '));
    else node.removeAttribute('aria-keyshortcuts');
  }
}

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
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    b.disabled = !mode || (!!d?.paged && b.dataset.mode !== 'source');
  }
  // 状态栏
  const sb = $('#statusbar');
  sb.classList.toggle('empty', !d);
  $('#sb-enc').textContent = d ? d.encoding + (d.bom ? ' BOM' : '') + (d.lossy ? ' ⚠' : '') : '';
  $('#sb-enc').title = d && d.lossy ? uiText("main.there-are-bytes-that-cannot-be-decoded") : uiText("main.encoding-reopen-with-another-encoding-by-clicking");
  const eol = d ? (view.eolOverride || d.eol) : '';
  $('#sb-eol').textContent = eol + (d && view.eolOverride ? ' *' : '');
  $('#sb-eol').title = d && view.eolOverride ? uiText("main.line-break-converted-to-1-effective-after", view.eolOverride) : uiText("main.line-break-click-to-convert");
  $('#sb-ro').textContent = view?.isReadonly() ? uiText("main.read-only") : '';
  $('#sb-mode').textContent = mode ? MODE_NAMES[mode] : '';
  const s = view && view.stats;
  $('#sb-words').textContent = !s ? '' : s.lines != null ? uiText("main.1-lines", fmtInt(s.lines)) : uiText("main.1-words-about-2-min", fmtInt(s.chars), s.minutes);
  $('#sb-zoom').textContent = d ? Math.round((tab.zoom || 1) * 100) + '%' : '';
  $('#cmt-btn').disabled = !d || !!d.paged;
  $('#cmt-btn').setAttribute('aria-pressed', String(!!d && cmtUi.railOpen));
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
    box.textContent = uiText("main.1-2-column-3", v.data?.paged ? uiText("main.line-in-chunk") : uiText("main.line"), fmtInt(c.line + 1), c.col + 1) + (c.selected ? uiText("main.1-selected", fmtInt(c.selected)) : '');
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
    if (!r) { toast(uiText("main.no-recently-closed-tags")); return; }
    if (r.tab) mgr.add([r.tab], { index: r.index });
  } catch (e) { toast(String(e), { error: true }); }
}

async function fileTypesMenu(at = $('#menu-btn'), opts = { align: 'right' }) {
  let st = null;
  try { st = await invoke('file_types', { action: 'status' }); } catch { /* 忽略 */ }
  if (!st || !st.supported) { toast(uiText("main.file-associations-are-available-on-windows")); return; }
  const run = async (action, done) => {
    try {
      const r = await invoke('file_types', { action });
      toast(done(r));
    } catch (e) { toast(String(e), { error: true }); }
  };
  if (!st.registered || st.stale) {
    await run('register', () => uiText("main.registered-please-open-the-md-type-with"));
  } else {
    showMenu([
      { title: uiText("main.registered-to-open-with") },
      { label: uiText("main.open-default-apps"), action: () => run('settings', () => uiText("main.please-set-the-md-type-in-the")) },
      ...(!st.machine ? [
        { label: uiText("main.re-registration"), action: () => run('register', () => uiText("main.re-registered")) },
        { label: uiText("main.remove-file-associations"), action: () => run('unregister', () => uiText("main.file-associations-removed")) },
      ] : []),
    ], at, opts);
  }
}

// ---------- 欢迎文档、帮助与关于（F13 0.5 范围） ----------
async function openWelcome({ reset = false, language = getLanguage() } = {}) {
  const path = welcomePath(language);
  const openTab = mgr.byPath(path);
  if (reset) {
    let diskReset = false;
    if (openTab && openTab.view) openTab.view.holdAutoSave(true);
    try {
      const info = await invoke('review_info', { path });
      const deleting = info.exists && info.ours;
      const r = await choose({
        title: uiText("main.confirm-reset-welcome"),
        message: uiText("main.the-built-in-welcome-to-postil-md")
          + (deleting ? uiText("main.also-1-will-be-deleted-and-the", basename(info.path)) : ''),
        buttons: [{ id: 'reset', label: uiText("main.reset-and-open"), danger: true }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }],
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
      const res = await invoke('open_welcome', { reset: true, language, expectedReview: deleting ? info.fingerprint : null });
      diskReset = true;
      const t = mgr.byPath(res.path);
      if (t && t.view) {
        t.view.cmts.clearHistory();
        const keepInput = t.view.dirty && (t.view.editor?.version ?? 0) !== version;
        if (!keepInput) await t.view.clearWelcomeBackup();
        await t.view.checkExternal({ force: true, discard: !keepInput, reason: 'welcome-reset', ver: version });
        await t.view.cmts.load();
      }
      toast(uiText("main.welcome-reset"), { ms: 2200 });
      return res;
    } catch (e) {
      mgr.replaceStart = null;
      const status = diskReset ? uiText("main.reset-welcome-tab-failed") : uiText("main.reset-welcome-failed");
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
    return await invoke('open_welcome', { reset: false, language });
  } catch (e) {
    mgr.replaceStart = null;
    toast(uiText("main.failed-to-open-welcome-document-1", e), { error: true, ms: 5000 });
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
    toast(uiText("main.failed-to-open-settings-file-1", e), { error: true, ms: 5000 });
    return null;
  }
}

function openDataDir() {
  return invoke('open_data_dir').catch((e) => toast(uiText("main.failed-to-open-data-directory-1", e), { error: true }));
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
  onOpenSettings: () => runCommand('openSettingsFile'),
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
    onOpenSettings: () => runCommand('openSettingsFile'),
    onOpenDataDir: () => runCommand('openDataDir'),
    onAbout: () => runCommand('about'),
    onCheckUpdate: () => runCommand('checkUpdate'),
    onCrashReport: () => runCommand('crashReport'),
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
    title: uiText("main.go-to-line"), message: uiText("main.enter-a-line-number-1-1-which", fmtInt(c.lines)),
    input: {
      value: String(c.line + 1),
      validate: (s) => (/^\s*\d+\s*([:：,，]\s*\d+\s*)?$/.test(s) ? '' : uiText("main.enter-a-number-e-g-120-or")),
    },
    buttons: [{ id: 'go', label: uiText("main.go-to"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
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
    { label: scope?.range ? uiText("main.copy-selection-as-rich-text") : uiText("main.copy-as-rich-text"), note: 'Word / WPS', disabled: !doc, action: () => runCommand('copyRich') },
    { label: uiText("main.copy-to-platform"), note: scope?.range || scope?.source ? uiText("export.selection") : uiText("export.full-text"), disabled: !doc, action: () => platformMenu(v, scope, at, opts) },
    { label: uiText("main.copy-current-section-as-long-image"), note: uiText("main.pasted-to-wi-fi"), disabled: !doc, action: () => runCommand('copySectionImage') },
    { label: uiText("main.copy-document-as-long-image"), kbd: shortcutHint('copyLongImage'), disabled: !doc, action: () => runCommand('copyLongImage') },
    { sep: true },
    { label: uiText("main.export-html"), note: uiText("main.single-file-offline"), disabled: !doc, action: () => runCommand('exportHtml') },
    { label: msg('offline'), disabled: !doc, action: () => runCommand('exportPackage') },
    { label: uiText("main.export-word-document"), note: uiText("main.templates-available"), disabled: !doc, action: () => runCommand('exportDocx') },
    { label: uiText("main.export-pdf"), note: uiText("main.bookmarks"), disabled: !doc, action: () => runCommand('exportPdf') },
    { label: uiText("main.export-long-image-png"), disabled: !doc, action: () => runCommand('exportPng') },
    { sep: true },
    { label: uiText("main.print"), kbd: shortcutHint('print'), disabled: !doc, action: () => runCommand('print') },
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
    case 'openSettings': return settingsPanel(runCommand, { portable: init?.portable });
    case 'openSettingsFile': return openSettingsFile();
    case 'keySettings': return settingsPanel(runCommand, { group: 'keys', portable: init?.portable });
    case 'palette': {
      const origin = document.activeElement;
      return commandPalette(runCommand, command => commandAvailable(command, false, origin));
    }
    case 'openDataDir': return openDataDir();
    case 'log': return openLog();
    case 'checkUpdate': return checkForUpdate();
    case 'crashReport': return showCrashReport();
    case 'releases': return invoke('open_external', { url: 'https://github.com/3388590759-cloud/postil/releases' }).catch(e => toast(String(e), { error: true }));
    case 'devtools': return invoke('open_devtools').catch(e => toast(String(e), { error: true }));
    case 'help': return openHelpMenu();
    case 'about': return openAbout();
    case 'find': return openFind(false);
    case 'replace': {
      const v = activeView();
      if (v?.tab.mode === 'split') v.editor?.focus();
      return openFind(true);
    }
    case 'findNext': return find.step(1, { editor: sourceContext(activeView()) });
    case 'findPrev': return find.step(-1, { editor: sourceContext(activeView()) });
    case 'findCase': return find.toggle('caseSensitive');
    case 'findRegex': return find.toggle('regex');
    case 'replaceOne': return find.replaceOne();
    case 'replaceAll': return find.replaceAll();
    case 'findEnter': return !find.flushInput() && find.step(1);
    case 'findShiftEnter': return !find.flushInput() && find.step(-1);
    case 'gotoLine': return gotoLine();
    case 'save': return save();
    case 'saveAs': return save({ as: true });
    case 'reload': { const v = activeView(); return v ? manualReload(v) : null; }
    case 'health': return showHealth(activeView());
    case 'present': return openReadingMode('present');
    case 'focus': return openReadingMode('focus');
    case 'autoReload': return toggleAutoReload();
    case 'sidebar': return sidebar.toggle();
    case 'toc': return sidebar.showPanel('toc');
    case 'fileTree': return sidebar.showPanel('files');
    case 'recentFiles': return sidebar.showPanel('recent');
    case 'closeWorkspace': return setWorkspace(null);
    case 'wordWrap': return setSettings({ editor: { wordWrap: !settings.editor.wordWrap } }).catch((e) => toast(String(e), { error: true }));
    case 'formatToolbar': return setSettings({ editor: { formatToolbar: !settings.editor.formatToolbar } }).catch(e => toast(String(e), { error: true }));
    case 'vim': return setSettings({ editor: { vim: !settings.editor.vim } }).catch(e => toast(String(e), { error: true }));
    case 'newComment': return newComment();
    case 'suggestion': return newComment('suggestion');
    case 'question': return newComment('question');
    case 'docComment': { const v = activeView(); return v ? compose(v, { document: true }) : null; }
    case 'rail': return setRail(!cmtUi.railOpen);
    case 'commentList': return sidebar.showPanel('comments');
    case 'reviewChanges': return reviewChanges(activeView()).catch(fail);
    case 'workspaceTodos': return showWorkspace(mgr, 'todos').catch(fail);
    case 'workspaceRefs': return showWorkspace(mgr, 'refs').catch(fail);
    case 'commentStorage': { const v = activeView(); return storageMenu(v && v.data ? v.cmts : null, $('#menu-btn'), { align: 'right' }); }
    case 'commentHistory': { const v = activeView(); return v && v.data ? v.cmts.openHistory() : null; }
    case 'author': return authorDialog();
    case 'copyPrompt': return copyPrompt();
    case 'writeReview': return writeReview();
    case 'openReview': { const v = activeView(); return v && v.data ? openReview(v.cmts) : null; }
    case 'promptTemplate': return templateDialog();
    case 'runAi': return runAi(activeView()?.cmts);
    case 'aiTemplates': return manageTemplates();
    case 'showResolved': return setStatus(cmtUi.status === 'open' ? 'all' : 'open');
    case 'resolveAll': return activeView()?.cmts.resolveAll();
    case 'deleteResolved': return activeView()?.cmts.deleteResolved();
    case 'exportComments': return activeView()?.cmts.exportAll();
    case 'nextComment': return activeView()?.cmts.step(1);
    case 'prevComment': return activeView()?.cmts.step(-1);
    case 'undoComment': return activeView()?.cmts.undo();
    case 'copyRich': return copyRich(activeView(), exportHooks);
    case 'copySectionImage': return exportLongImage(activeView(), { scope: 'section', dest: 'clipboard' }, exportHooks);
    case 'copyLongImage': return exportLongImage(activeView(), { scope: 'all', dest: 'clipboard' }, exportHooks);
    case 'exportHtml': return exportHtml(activeView(), {}, exportHooks);
    case 'exportPackage': return exportPackage(activeView(), exportHooks).catch(fail);
    case 'exportDocx': return exportDocx(activeView(), null, exportHooks);
    case 'exportPdf': return exportPdf(activeView(), { configure: true }, exportHooks);
    case 'exportPng': return exportLongImage(activeView(), { scope: 'all', dest: 'file', configure: true }, exportHooks);
    case 'print': return printDocument(activeView(), exportHooks);
    case 'appearance': return appearanceMenu();
    case 'customCss': return customCssDialog();
    case 'plantuml': return configurePlantuml().catch(e => toast(String(e), { error: true }));
    case 'wordTemplate': return pickWordTemplate();
    case 'pdfSettings': return layoutOptions('pdf', { settingsOnly: true });
    case 'nextTab': return mgr.step(1);
    case 'prevTab': return mgr.step(-1);
    case 'moveTabLeft': return mgr.shiftTab(mgr.active(), -1);
    case 'moveTabRight': return mgr.shiftTab(mgr.active(), 1);
    case 'moveTabToWindow': return mgr.chooseTabWindow(mgr.active());
    case 'toggleSource': return setMode(activeView()?.tab.mode === 'read' ? 'source' : 'read');
    case 'sourceMode': return setMode('source');
    case 'readMode': return setMode('read');
    case 'split': return setMode(activeView()?.tab.mode === 'split' ? 'read' : 'split');
    case 'back': return activeView()?.goBack();
    case 'forward': return activeView()?.goForward();
    case 'nextChange': return activeView()?.marks.step(1);
    case 'prevChange': return activeView()?.marks.step(-1);
    case 'notices': return showNotices();
    case 'zoomIn': return zoomBy(.1);
    case 'zoomOut': return zoomBy(-.1);
    case 'zoomReset': return zoomBy(0);
    case 'speech': return speech.start(activeView());
    case 'speechSelection': return speech.start(activeView(), readingSelection(activeView())?.cloneRange());
    case 'speechStop': return speech.stop();
    case 'copyPlatform': return platformMenu(activeView(), platformCopyScope(activeView()), $('#export-btn'));
    case 'mergeNext': return document.querySelector('.mg-nav [data-nav="next"]')?.click();
    case 'mergePrev': return document.querySelector('.mg-nav [data-nav="prev"]')?.click();
    case 'mergeFinish': return mergeAct('finish');
    case 'submitComment': return composer.isOpen() ? composer.submit() : document.activeElement.closest('.cmt-card')?.querySelector('[data-act="send"]')?.click();
    case 'replyComment': return document.activeElement.closest('.cmt-card')?.querySelector('[data-act="reply"]')?.click();
    case 'resolveComment': return document.activeElement.closest('.cmt-card')?.querySelector('[data-act="resolve"],[data-act="reopen"]')?.click();
    case 'deleteComment': return document.activeElement.closest('.cmt-card')?.querySelector('[data-act="delete"]')?.click();
    default:
      if (/^tab[1-9]$/.test(name)) return mgr.nth(name === 'tab9' ? -1 : Number(name.at(-1)) - 1);
      if (commandScopes.get(name) === 'lightbox') return lightboxCommand(name);
      if (commandScopes.get(name) === 'reading' || commandScopes.get(name) === 'present') return reading.command(name);
      return activeView()?.editor?.command(name);
  }
}

async function openLog() {
  const path = init?.logPath;
  if (path) await mgr.openFile(path);
}

async function pickWordTemplate() {
  try {
    const path = await invoke('pick_word_template');
    if (path) await setSettings({ export: { wordStyle: 'custom', wordTemplate: path } });
  } catch (e) { toast(String(e), { error: true }); }
}

const documentCommands = new Set([
  'save', 'saveAs', 'reload', 'toggleSource', 'readMode', 'sourceMode', 'split', 'back', 'forward',
  'find', 'findNext', 'findPrev', 'gotoLine', 'nextChange', 'prevChange',
  'zoomIn', 'zoomOut', 'zoomReset', 'health', 'newComment', 'suggestion', 'question', 'docComment',
  'rail', 'nextComment', 'prevComment', 'undoComment', 'commentHistory', 'writeReview', 'openReview',
  'copyRich', 'copySectionImage', 'copyLongImage', 'copyPlatform', 'exportHtml', 'exportDocx', 'exportPdf', 'exportPng', 'print',
]);
const localScopes = new Set(['present', 'reading', 'lightbox', 'merge']);
const commandScopes = new Map(commands.map(command => [command.id, command.scope]));
function commandAvailable(name, ignoreLightbox = false, focus = document.activeElement) {
  const v = activeView();
  if (documentCommands.has(name) && (!v?.data || (v.data.paged && ['newComment', 'print', 'exportHtml', 'exportDocx', 'exportPdf', 'exportPng', 'copyLongImage'].includes(name)))) return false;
  const scope = commandScopes.get(name);
  if (!ignoreLightbox && lightboxOpen()) return scope === 'lightbox' && (name !== 'lightboxSource' || lightboxState()?.source);
  if (reading.mode) return scope === 'reading' || (reading.mode === 'present' && scope === 'present') || ['present', 'focus'].includes(name);
  if (mergeOpen()) return scope === 'merge';
  if (localScopes.has(scope) || name === 'palette') return false;
  if (scope === 'card') return !!focus?.closest('.cmt-card');
  if (scope === 'compose') return composer.isOpen() || !!focus?.closest('.cmt-editor');
  if (scope === 'findText') return find.isOpen();
  if (scope === 'replaceText') return find.isOpen() && find.replaceOn;
  if (scope === 'editor' && (!v?.editor || v.tab.mode === 'read' || (v.isReadonly() && !['selectOccurrence', 'tabFocus'].includes(name)))) return false;
  if (scope === 'find' && !find.isOpen()) return false;
  if (['copyPrompt', 'runAi', 'resolveAll'].includes(name)) return !!v?.cmts.counts().open;
  if (name === 'deleteResolved') return !!v?.cmts.counts().resolved;
  if (name === 'exportComments') return !!v?.cmts.counts().total;
  if (name === 'closeWorkspace') return !!mgr.workspace;
  if (name === 'moveTabLeft') return mgr.canShiftTab(mgr.active(), -1);
  if (name === 'moveTabRight') return mgr.canShiftTab(mgr.active(), 1);
  if (name === 'moveTabToWindow') return mgr.canMoveToWindow(mgr.active());
  if (name === 'devtools') return !!settings.advanced.devtools;
  if (name === 'present' || name === 'focus') return readingAvailable(v);
  if (name === 'speech' || name === 'speechSelection') return readingAvailable(v) && v.tab.mode !== 'source' && (name === 'speech' || !!readingSelection(v));
  if (name === 'speechStop') return !!speech.active;
  return true;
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
    toast(mode === 'off' ? uiText("main.autosave-closed") : mode === 'afterDelay' ? uiText("main.stop-entering-1-seconds-to-save-automatically", settings.editor.autoSaveDelay / 1000) : uiText("main.autosave-windows-when-they-lose-focus"));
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
    { label: uiText("main.open-file"), kbd: shortcutHint('open'), action: () => runCommand('open') },
    { label: uiText("filetree.open-folder"), kbd: shortcutHint('openFolder'), note: uiText("filetree.set-as-workspace"), action: () => runCommand('openFolder') },
    { label: msg('todos'), disabled: !mgr.workspace, action: () => runCommand('workspaceTodos') },
    { label: msg('refs'), disabled: !mgr.workspace, action: () => runCommand('workspaceRefs') },
    { label: uiText("filetree.close-workspace"), note: mgr.workspace ? basename(mgr.workspace.replace(/[\\/]+$/, '')) : '', disabled: !mgr.workspace, action: () => runCommand('closeWorkspace') },
    { label: uiText("main.new-tab"), kbd: shortcutHint('newTab'), action: () => runCommand('newTab') },
    { label: uiText("main.new-window"), kbd: shortcutHint('newWindow'), action: () => runCommand('newWindow') },
    { label: uiText("main.reopen-closed-tab"), kbd: shortcutHint('reopen'), action: () => runCommand('reopen') },
    { sep: true },
    { label: uiText("ai_cli.save"), kbd: shortcutHint('save'), disabled: !doc, action: () => runCommand('save') },
    { label: uiText("docview.save-as"), kbd: shortcutHint('saveAs'), disabled: !doc, action: () => runCommand('saveAs') },
    { label: uiText("main.reload"), disabled: !doc, action: () => runCommand('reload') },
    { label: uiText("main.check-document"), disabled: !doc, action: () => runCommand('health') },
    { label: uiText("main.export-and-print"), disabled: !doc, action: () => exportMenu($('#menu-btn'), { align: 'right' }, v, scope) },
    { label: uiText("main.print"), kbd: shortcutHint('print'), disabled: !doc, action: () => runCommand('print') },
    { sep: true },
    { label: uiText("main.find"), kbd: shortcutHint('find'), disabled: !doc, action: () => runCommand('find') },
    { label: uiText("main.replace"), kbd: shortcutHint('replace'), disabled: !src || v.isReadonly(), action: () => { if (v.tab.mode === 'split') v.editor && v.editor.focus(); runCommand('replace'); } },
    { label: uiText("main.go-to-line-2"), kbd: shortcutHint('gotoLine'), disabled: !doc, action: () => runCommand('gotoLine') },
    { label: sidebar.shown() ? uiText("main.hide-sidebar") : uiText("main.show-sidebar"), kbd: shortcutHint('sidebar'), action: () => runCommand('sidebar') },
    { label: uiText("filetree.folder-tree"), action: () => runCommand('fileTree') },
    { label: uiText("main.recent-files"), action: () => runCommand('recentFiles') },
    { label: uiText("main.appearance"), note: `${themeLabel()} · ${schemeLabel()}`, action: () => runCommand('appearance') },
    { label: uiText("main.presentation-mode"), kbd: shortcutHint('present'), disabled: !readingAvailable(v), action: () => runCommand('present') },
    { label: uiText("main.focus-mode"), kbd: shortcutHint('focus'), disabled: !readingAvailable(v), action: () => runCommand('focus') },
    { label: uiText("main.speak-full-text"), disabled: !canRead, action: () => speech.start(v) },
    ...(selection ? [{ label: uiText("main.speak-selection"), action: () => speech.start(v, selection) }] : []),
    ...(speech.active ? [{ label: uiText("main.stop-speaking"), action: () => speech.stop() }] : []),
    { sep: true },
    { title: uiText("composer.comments") },
    { label: uiText("composer.add-comment"), kbd: shortcutHint('newComment'), disabled: !doc, action: () => runCommand('newComment') },
    { label: uiText("main.add-document-comment"), disabled: !doc, action: () => runCommand('docComment') },
    { label: uiText("main.comments-panel"), checked: cmtUi.railOpen, action: () => runCommand('rail') },
    { label: uiText("commentlist.comment-list"), action: () => runCommand('commentList') },
    { label: msg('ai'), disabled: !doc, action: () => runCommand('reviewChanges') },
    { label: uiText("main.show-resolved-comments"), checked: cmtUi.status !== 'open', action: () => setStatus(cmtUi.status === 'open' ? 'all' : 'open') },
    { label: uiText("main.resolve-all-1", n && n.open ? `（${n.open}）` : ''), disabled: !n || !n.open, action: () => v.cmts.resolveAll() },
    { label: uiText("main.remove-all-settled-comments-1", n && n.resolved ? `（${n.resolved}）` : ''), disabled: !n || !n.resolved, action: () => v.cmts.deleteResolved() },
    { label: uiText('comment-report.export-all'), disabled: !n?.total, action: () => runCommand('exportComments') },
    {
      label: uiText("commentlist.storage-mode"),
      note: doc ? (v.cmts.storage === 'inline' ? uiText("commentlist.inline-comments") : uiText("commentlist.sidecar-file")) : ((settings.comments && settings.comments.storage) === 'inline' ? uiText("main.default-original-comment") : uiText("main.default-sideline-file")),
      action: () => runCommand('commentStorage'),
    },
    ...(doc && v.cmts.history.length ? [{ label: uiText("commentlist.inline-comment-history-1", v.cmts.history.length), action: () => runCommand('commentHistory') }] : []),
    { label: uiText("main.author-name"), note: authorName(), action: () => runCommand('author') },
    { sep: true },
    { title: uiText("main.give-it-to-ai") },
    { label: uiText("main.run-ai-tool"), disabled: !n?.open, action: () => runAi(v.cmts) },
    { label: uiText("main.ai-command-line-template"), action: manageTemplates },
    { label: uiText("commentlist.copy-as-prompt"), kbd: shortcutHint('copyPrompt'), disabled: !n || !n.open, action: () => runCommand('copyPrompt') },
    { label: uiText("commentlist.reviewing-documents"), disabled: !doc, action: () => { const r = $('#menu-btn').getBoundingClientRect(); reviewMenu(v.cmts, { x: r.right - 240, y: r.bottom + 4 }); } },
    { label: uiText("commentlist.prompt-template"), action: () => runCommand('promptTemplate') },
    { label: uiText("main.set-up-ai-tools-mcp"), action: () => runCommand('aiSetup') },
    { sep: true },
    { title: uiText("main.editor") },
    { label: uiText("main.word-wrap"), checked: settings.editor.wordWrap, action: () => runCommand('wordWrap') },
    { label: uiText("main.formatting-toolbar"), checked: settings.editor.formatToolbar, action: () => setSettings({ editor: { formatToolbar: !settings.editor.formatToolbar } }).catch(e => toast(String(e), { error: true })) },
    { label: uiText("main.vim-key-bindings"), checked: settings.editor.vim, action: () => setSettings({ editor: { vim: !settings.editor.vim } }).catch(e => toast(String(e), { error: true })) },
    { label: uiText("main.paste-picture-directory"), action: async () => {
      const r = await ask({ title: uiText("main.paste-picture-directory-2"), message: uiText("main.multiple-directories-can-be-used-relative-to"),
        input: { value: settings.editor.imageDirectory }, buttons: [{ id: 'ok', label: uiText("ai_cli.save"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }] });
      if (r.id === 'ok') await setSettings({ editor: { imageDirectory: r.value.trim() } }).catch(e => toast(String(e), { error: true }));
    } },
    { label: uiText("main.autosave-off"), checked: auto === 'off', action: () => setAutoSave('off') },
    { label: uiText("main.autosave-stop-entering-1-seconds", settings.editor.autoSaveDelay / 1000), checked: auto === 'afterDelay', action: () => setAutoSave('afterDelay') },
    { label: uiText("main.autosave-when-the-window-loses-focus"), checked: auto === 'onBlur', action: () => setAutoSave('onBlur') },
    { sep: true },
    { title: uiText("main.ai-follow") },
    { label: uiText("main.autoreload"), checked: !settings.follow || settings.follow.autoReload !== false, action: () => runCommand('autoReload') },
    { sep: true },
    { label: uiText("help.set-as-default-app"), action: () => runCommand('fileTypes') },
    { label: uiText("main.plantuml-render"), action: () => runCommand('plantuml') },
    { label: uiText("main.settings"), kbd: shortcutHint('openSettings'), action: () => runCommand('openSettings') },
    { label: uiText("main.command-palette"), kbd: shortcutHint('palette'), action: () => runCommand('palette') },
    { label: uiText("main.help"), note: uiText("main.welcome-to-the-document-shortcut"), action: () => runCommand('help') },
    { sep: true },
    { label: uiText("help.about-postil"), action: () => runCommand('about') },
  ], $('#menu-btn'), { align: 'right' });
}

/** 换编码重新解码：有未保存的修改时先确认（重新解码会丢掉它们） */
async function redecode(v, name) {
  if (v.dirty) {
    const r = await choose({
      title: uiText("main.redecode-confirm"),
      message: uiText("main.1-has-unsaved-changes-reopening-the-files", basename(v.tab.path)),
      detail: uiText("main.convert-save-tooltip"),
      buttons: [{ id: 'go', label: uiText("main.discard-changes-and-reopen"), danger: true }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }], cancel: 'cancel',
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
    { title: uiText("main.reopen-with-other-codes-recoded") },
    ...list.map((name) => ({ label: name, checked: d.encoding === name, action: () => redecode(v, name) })),
    { label: uiText("main.automatic-recognition"), checked: !v.tab.encoding, action: () => redecode(v, null) },
    { sep: true },
    { title: uiText("main.convert-encoding-and-save") },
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
    { title: d.eol === 'Mixed' ? uiText("main.multiple-line-breaks-are-used-in-the") : uiText("main.line-breaks-for-files-1", d.eol) },
    { label: 'CRLF（Windows）', checked: cur === 'CRLF', disabled: v.isReadonly(), action: () => v.setEol('CRLF') },
    { label: 'LF（Unix / macOS）', checked: cur === 'LF', disabled: v.isReadonly(), action: () => v.setEol('LF') },
    { sep: true },
    { title: uiText("main.change-whole-text-to-a-new-line") },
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

const tabSwitchCommands = new Set(['nextTab', 'prevTab', ...Array.from({ length: 9 }, (_, i) => `tab${i + 1}`)]);

// 捕获阶段：应用级快捷键，焦点在哪里都生效。处理过的按键不再交给编辑器
window.addEventListener('keydown', (e) => {
  if (document.body.inert) { e.preventDefault(); e.stopPropagation(); return; }
  // 输入法正在组字、对话框或冲突合并视图开着：都不处理
  if (e.isComposing || e.keyCode === 229 || dialogOpen() || e.defaultPrevented) return;
  if (menuOpen() && ['Escape', 'Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const stop = () => { e.preventDefault(); e.stopPropagation(); closeMenu(); };
  const global = shortcutFor(e, ['app']);
  if (mergeOpen()) {
    if (global === 'palette' && !e.repeat) { stop(); runCommand(global); }
    return;
  }
  if (e.target.closest?.('.cmt-composer, .cmt-editor') &&
      (e.key === 'Escape' || matchesShortcut('submitComment', e))) return;
  const inLightbox = lightboxOpen();
  if (inLightbox) {
    if (lightboxKey(e)) { stop(); return; }
    // 优先处理灯箱操作，保留切换标签和已有 Ctrl/Cmd 窗口操作。
    if (global === 'palette') { stop(); if (!e.repeat) runCommand(global); return; }
    if (!e.ctrlKey && !e.metaKey && !tabSwitchCommands.has(global)) return;
  }
  if (reading.key(e)) { stop(); return; }
  if (reading.mode) {
    if (['palette', 'present', 'focus'].includes(global) && !e.repeat) { stop(); runCommand(global); }
    return;
  }
  if (e.key === 'Escape') {
    if (composer.isOpen()) { stop(); composer.close(); return; }
    if (find.isOpen()) { stop(); find.close(); return; }
    if (sidebar.closeFloat()) { stop(); return; }
  }
  const scopes = ['app'];
  const v = activeView();
  const field = e.target.closest?.('input,textarea,select,[contenteditable="true"]');
  if (e.target.closest?.('#findbar')) scopes.push('find');
  if (sourceContext(v) && (!field || v.editor?.hasFocus())) scopes.push('editor');
  else if (!field && !e.target.closest?.('.cmt-card')) scopes.push('read');
  const command = shortcutFor(e, scopes);
  if (!command) return;
  // CodeMirror 处理其编辑命令，兼容 Vim 和 Tab 焦点导航。
  if (commandScopes.get(command) === 'editor' && command !== 'replace' &&
      (v?.editor?.hasFocus() || ['indent', 'outdent', 'insertLineBreak'].includes(command))) return;
  if ((command === 'nextChange' || command === 'prevChange') && !v?.marks.items.length) return;
  if (command === 'undoComment' && !v?.cmts.canUndo()) return;
  if (!commandAvailable(command, inLightbox) && command !== 'palette') return;
  stop();
  if (!e.repeat || ['findNext', 'findPrev', 'nextTab', 'prevTab', 'zoomIn', 'zoomOut'].includes(command)) runCommand(command);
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
    { label: uiText("comments.undo"), kbd: shortcutHint('undo'), disabled: ro || !ed.canUndo(), action: () => ed.undo() },
    { label: uiText("main.redo"), kbd: shortcutHint('redo'), disabled: ro || !ed.canRedo(), action: () => ed.redo() },
    { sep: true },
    { label: uiText("main.cut"), kbd: 'Ctrl+X', disabled: ro || !sel, action: () => navigator.clipboard.writeText(sel).then(() => ed.replaceSelection('', 'delete.cut')) },
    { label: uiText("ai_setup.copy"), kbd: 'Ctrl+C', disabled: !sel, action: () => navigator.clipboard.writeText(sel) },
    {
      label: uiText("main.paste"), kbd: 'Ctrl+V', disabled: ro,
      action: () => pasteIntoEditor(v),
    },
    { label: uiText("main.select-all"), kbd: 'Ctrl+A', action: () => ed.selectAll() },
    ...(v.data.kind === 'markdown' && !ro ? [{ label: uiText("editor-tools.alignment-table"), action: () => v.format('formatTable') }] : []),
    { sep: true },
    { label: uiText("main.find"), kbd: shortcutHint('find'), action: () => { ed.focus(); runCommand('find'); } },
    { label: uiText("main.replace"), kbd: shortcutHint('replace'), disabled: ro, action: () => { ed.focus(); runCommand('replace'); } },
    { label: uiText("main.go-to-line-2"), kbd: shortcutHint('gotoLine'), action: () => runCommand('gotoLine') },
    { sep: true },
    {
      label: uiText("main.view-in-reading-view-line-1", line + 1), disabled: v.gated,
      action: () => { if (v.tab.mode === 'source') v.setMode('read'); v.scrollToLine(Math.max(0, line - 2)); setTimeout(() => v.map.flashLine(line), 60); },
    },
  ], { x: e.clientX, y: e.clientY });
}

// 自己的右键菜单：复制；在阅读视图的块上可以跳到源码对应行；编辑器里是编辑菜单
window.addEventListener('contextmenu', (e) => {
  if (e.target.closest('input, textarea')) return;
  e.preventDefault();
  if (reading.mode || e.target.closest('#menu')) return;
  const v = activeView();
  if (v && v.editor && v.src.contains(e.target) && e.target.closest('.cm-editor')) { editorMenu(v, e); return; }
  const sel = String(window.getSelection() || '');
  const items = [];
  const keyboard = e.detail === 0 && e.target === document.activeElement;
  const bounds = e.target.getBoundingClientRect();
  const point = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: bounds.left, y: bounds.bottom };
  if (sel) items.push({ label: uiText("ai_setup.copy"), kbd: 'Ctrl+C', action: () => navigator.clipboard.writeText(sel) });
  const inDoc = v && v.data && !v.gated && v.content.contains(e.target);
  if (inDoc) {
    const scope = platformCopyScope(v);
    if (readingAvailable(v) && scope.range) items.push({ label: uiText("main.speak-selection"), action: () => speech.start(v, scope.range) });
    items.push({ label: scope.range ? uiText("main.copy-selection-as-rich-text") : uiText("main.copy-the-full-text-as-rich"), action: () => runCommand('copyRich') });
    items.push({ label: uiText("main.copy-to-platform"), action: () => platformMenu(v, scope, point) });
    let svg = e.target.closest('svg:not(.katex svg)');
    for (let outer = svg?.parentElement?.closest('svg'); outer; outer = svg.parentElement?.closest('svg')) svg = outer;
    const page = e.target.closest('.plantuml-page');
    const figure = page || e.target.closest('.mermaid-block') || svg || e.target.closest('table');
    if (figure) {
      const table = figure.matches('table');
      const subject = table ? uiText("anchor.table") : uiText("anchor.diagram");
      const revision = v.renderSeq;
      const output = (format, save = false) => exportFigure(v, figure, format, save, revision, exportHooks);
      for (const format of ['png', 'svg']) {
        items.push({ label: uiText("main.copy-1-as-2", subject, format.toUpperCase()), action: () => output(format) },
          { label: uiText("main.save-1-as-2", subject, format.toUpperCase()), action: () => output(format, true) });
      }
      if (table) items.push({ label: uiText("main.copy-table-as-tsv"), action: () => output('tsv') });
      const diagram = figure.closest('.mermaid-block');
      const targets = table ? [...figure.querySelectorAll('td,th')].map(cell => elementAt(v, cell)).filter(Boolean)
        : diagram ? diagramTargets(diagram, page || undefined) : [];
      if (targets.length) items.push({ label: uiText("main.select-comment-object"), action: () => showMenu(targets.map((target, i) => ({
        label: target.element?.text || target.el.textContent.trim() || uiText("main.elements-1", i + 1),
        action: () => compose(v, { element: target }),
      })), point, { focus: keyboard }) });
    }
  }
  const blk = inDoc && e.target.closest('[data-line]');
  if (blk) {
    const line = v.lineAt(blk, e.clientY);
    items.push({ label: uiText("main.view-in-source-code-line-1", line + 1), note: uiText("main.double-click"), action: () => v.revealSource(line) });
  }
  if (inDoc) {
    const at = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 1, height: 1 };
    const range = composer.selectionIn(v);
    const x = elementAt(v, e.target);
    const top = topBlockOf(v, e.target);
    items.push({ sep: true });
    if (range) {
      const r = range.cloneRange();
      items.push({ label: uiText("composer.note-selected-text"), kbd: shortcutHint('newComment'), action: () => compose(v, { range: r }) });
      items.push({ label: uiText("main.suggested-changes"), action: () => compose(v, { range: r }, null, 'suggestion') });
      items.push({ label: uiText("main.question"), action: () => compose(v, { range: r }, null, 'question') });
    }
    if (x) items.push({ label: x.kind === 'cell' ? uiText("main.note-this-cell") : x.kind === 'node' ? uiText("main.note-this-node") : x.kind === 'edge' ? uiText("main.note-this-connection") : x.kind === 'data' ? uiText("main.annotate-this-data-entry") : uiText("main.comment-this-label"), action: () => compose(v, { element: x }, at) });
    if (top) items.push({ label: uiText("composer.note-this-block"), action: () => compose(v, { block: top }) });
    items.push({ label: uiText("main.add-document-comment"), action: () => compose(v, { document: true }, at) });
    items.push(
      { sep: true },
      { label: uiText("main.copy-current-section-as-long-image"), action: () => runCommand('copySectionImage') },
      { label: uiText("main.copy-document-as-long-image"), kbd: shortcutHint('copyLongImage'), action: () => runCommand('copyLongImage') },
      { label: uiText("main.export-html"), action: () => runCommand('exportHtml') },
      { label: uiText("main.export-word-document"), action: () => runCommand('exportDocx') },
      { label: uiText("main.export-pdf"), action: () => runCommand('exportPdf') },
      { label: uiText("main.print"), kbd: shortcutHint('print'), action: () => runCommand('print') },
    );
  }
  if (v && v.data) items.push({ sep: true }, { label: uiText("main.find"), kbd: shortcutHint('find'), action: () => runCommand('find') });
  if (!items.length) return;
  showMenu(items, point, { focus: keyboard });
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
  let cancelledUpdate = 0;
  let frozenUpdate = 0;
  function unfreezeUpdate() {
    frozenUpdate = 0;
    document.body.inert = false;
  }
  // 先注册监听再领取初始状态，避免漏掉就绪前后的打开请求
  await Promise.all([
    on('postil://open', async (p) => { await ready; mgr.handleOpen(p); }),
    on('postil://activate', async (p) => { await ready; mgr.activatePath(p.path, p.jump, { heading: p.heading || null, commentId: p.commentId || null, mode: p.mode || null }); }),
    on('postil://adopt-tab', async (p) => { await ready; mgr.adopt(p); }),
    on('postil://drag', (p) => dropOverlay(p.state)),
    on('postil://toast', (p) => toast(p.msg, { error: !!p.error })),
    on('postil://close-request', async () => {
      await ready;
      if (mergeOpen()) { toast(uiText("main.please-complete-or-cancel-the-current-conflict"), { ms: 2600 }); return; }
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
    on('postil://mcp-request', async (p) => {
      await ready;
      if (p.kind === 'adoptTab') {
        await mgr.acceptTab(p.tab, result => invoke('mcp_reply', { id: p.id, result }));
        return;
      }
      if (p.kind !== 'prepareUpdate') {
        handleMcpRequest(p, { mgr, activeView });
        return;
      }
      let accepted = false;
      if (p.attempt > cancelledUpdate && p.attempt > frozenUpdate &&
          !mergeOpen() && !dialogOpen() && !composer.isOpen() && !document.querySelector('.cmt-editor') &&
          !mgr.tabs.some(t => t.moving || t.view?.dirty || t.view?.saving || t.view?.pendingBackup)) {
        frozenUpdate = p.attempt;
        document.body.inert = true;
        try {
          await mgr.reportNow(true);
          accepted = frozenUpdate === p.attempt;
        } catch {
          if (frozenUpdate === p.attempt) unfreezeUpdate();
        }
      }
      await invoke('mcp_reply', { id: p.id, result: accepted });
    }),
    on('postil://update-available', async (offer) => { await ready; await offerUpdate(offer, true); }),
    on('postil://update-aborted', (attempt) => {
      cancelledUpdate = Math.max(cancelledUpdate, attempt);
      if (frozenUpdate && frozenUpdate <= cancelledUpdate) unfreezeUpdate();
    }),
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
  // 先准备首屏布局，再显示原生窗口；窗口显示后才绘制正文，避免先给隐藏窗口分配瓦片。
  const v = activeView();
  if (v) await Promise.race([v.loading, new Promise((r) => setTimeout(r, 1500))]);
  await new Promise((r) => requestAnimationFrame(() => r()));
  await invoke('show_window');
  document.documentElement.removeAttribute('data-initial-paint');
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
  paths: () => ({ welcome: welcomePath(), settings: init?.settingsPath || '', dataDir: init?.dataDir || '', portable: !!(init && init.portable) }),
  reloadSettings: () => invoke('reload_settings'),
  /** F5 MCP 诊断辅助 */
  readerContext: () => buildReaderContext(mgr, activeView()),
  aiMcpStatus: () => invoke('ai_mcp_status'),
};

boot().catch((e) => {
  document.documentElement.removeAttribute('data-initial-paint');
  report(e);
  invoke('show_window').catch(() => {});
});
