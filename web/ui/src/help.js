// F13（0.5 范围）：帮助菜单、快捷键一览（PRD §9.3）、配置 AI 工具引导（欢迎文档按钮）、关于 Postil 与一页纸隐私说明（PRD §6.4）
import { t as uiText } from './i18n.js';
import { el } from './util.js';
import { ask } from './dialog.js';
import { showMenu } from './menu.js';
import { VERSION } from './version.js';
import { bindings, formatChord, shortcutGroups, shortcutHint } from './shortcuts.js';
export { aiSetupDialog } from './ai_setup.js';

/** 打开「快捷键一览」对话框（F1 / 帮助菜单） */
export async function shortcutsDialog() {
  const wrap = el('div', 'sc-wrap');
  const grid = el('div', 'sc-grid');
  for (const g of shortcutGroups) {
    const sec = el('section', 'sc-sec');
    sec.append(el('h3', 'sc-title', { text: g.label }));
    const list = el('ul', 'sc-list');
    for (const command of g.commands) {
      const keys = bindings(command.id).map(formatChord);
      if (!keys.length) continue;
      const li = el('li', 'sc-row');
      li.append(el('span', 'sc-name', { text: command.title }));
      const ks = el('span', 'sc-keys');
      keys.forEach((k, i) => {
        if (i > 0) ks.append(el('span', 'sc-sep', { text: '/' }));
        ks.append(el('kbd', 'sc-kbd', { text: k }));
      });
      li.append(ks);
      list.append(li);
    }
    sec.append(list);
    grid.append(sec);
  }
  const foot = el('div', 'sc-note');
  foot.append(
    el('p', '', { text: uiText("help.you-can-select-preset-add-or-remove") }),
    el('p', '', { text: uiText("help.in-the-source-editor-you-can-press") }),
  );
  wrap.append(grid, foot);
  await ask({
    kind: 'shortcuts',
    title: uiText("help.keyboard-shortcuts"),
    wide: true,
    body: wrap,
    buttons: [{ id: 'ok', label: uiText("ai_cli.close"), primary: true }],
    cancel: 'ok',
  });
}

/** 关于 Postil 与一页纸隐私说明（PRD §6.4） */
export async function aboutDialog({ dataDir = '', portable = false, onOpenDataDir, onOpenWelcome, onOpenSettings } = {}) {
  const wrap = el('div', 'about-wrap');
  const hero = el('div', 'about-hero');
  const mark = el('div', 'about-mark', { 'aria-hidden': 'true' });
  mark.innerHTML = '<svg viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="14" fill="#1e4b85"/><rect x="13" y="11" width="29" height="42" rx="5" fill="#ffffff"/><rect x="18" y="19" width="21" height="3.2" rx="1.6" fill="#c3ccd8"/><rect x="18" y="26" width="17" height="3.2" rx="1.6" fill="#f7b933"/><rect x="18" y="33" width="21" height="3.2" rx="1.6" fill="#c3ccd8"/><rect x="18" y="40" width="15" height="3.2" rx="1.6" fill="#c3ccd8"/><path d="M39 21h15a4 4 0 0 1 4 4v11a4 4 0 0 1-4 4H45l-6 5.5V40h0a4 4 0 0 1-4-4V25a4 4 0 0 1 4-4z" fill="#f7b933"/><rect x="41" y="27" width="11" height="2.8" rx="1.4" fill="#6b3e00"/><rect x="41" y="32.5" width="8" height="2.8" rx="1.4" fill="#6b3e00"/></svg>';
  const info = el('div', 'about-info');
  info.append(
    el('div', 'about-name', { text: `Postil v${VERSION}` }),
    el('div', 'about-tag', { text: uiText("help.read-review-revise-and-share-ai-written") }),
  );
  hero.append(mark, info);

  const meta = el('dl', 'about-meta');
  const rows = [
    [uiText("help.open-source-license"), uiText("help.gpl-3-0-only-third-party-licence")],
    [uiText("help.run-mode"), portable ? uiText("help.portable-mode-data-saved-next-to-the") : uiText("help.standard-mode-data-saved-in-current-user")],
    [uiText("help.data-folder"), dataDir || '—', true],
  ];
  for (const [k, v, isPath] of rows) {
    meta.append(el('dt', '', { text: k }), el('dd', isPath ? 'about-path' : '', { text: v }));
  }

  const priv = el('section', 'about-privacy');
  priv.append(el('h3', '', { text: uiText("help.privacy") }));
  const ul = el('ul', '');
  for (const line of [
    uiText("help.privacy-no-data"),
    uiText("help.graphviz-think-guide-and-echarts-draw-on"),
    uiText("help.when-using-let-ai-process-the-review"),
    uiText("help.full-local-storage-the-document-is-normal"),
    uiText("help.when-a-document-contains-http-or-https"),
    uiText("help.local-resource-security"),
    uiText('update.privacy'),
    uiText('update.crash-description'),
  ]) {
    ul.append(el('li', '', { text: line }));
  }
  priv.append(ul);
  wrap.append(hero, meta, priv);

  const r = await ask({
    kind: 'about',
    title: uiText("help.about-postil"),
    wide: true,
    body: wrap,
    buttons: [
      { id: 'data', label: uiText("help.open-data-folder") },
      { id: 'settings', label: uiText("help.set-file") },
      { id: 'welcome', label: uiText("help.welcome-guide") },
      { id: 'ok', label: uiText("ai_cli.close"), primary: true },
    ],
    cancel: 'ok',
  });
  if (r.id === 'data' && onOpenDataDir) onOpenDataDir();
  else if (r.id === 'settings' && onOpenSettings) onOpenSettings();
  else if (r.id === 'welcome' && onOpenWelcome) onOpenWelcome();
  return r.id;
}

/** 帮助子菜单（主菜单 ⋯ → 帮助…，PRD F13-01） */
export function helpMenu(at, opts, { portable = false, onWelcome, onResetWelcome, onShortcuts, onAiSetup, onFileTypes, onOpenSettings, onOpenDataDir, onAbout, onCheckUpdate, onCrashReport } = {}) {
  showMenu([
    { title: uiText("help.introduction-and-guidance") },
    { label: uiText("help.welcome-guide"), note: uiText("help.function-presentation"), action: onWelcome },
    { label: uiText("help.reset-welcome-guide"), note: uiText("help.restore-example-comment"), action: onResetWelcome },
    { sep: true },
    { label: uiText("help.keyboard-shortcuts-2"), kbd: shortcutHint('shortcuts'), action: onShortcuts },
    { label: uiText("help.configure-ai-tools"), action: onAiSetup },
    { label: uiText("help.set-as-default-app"), action: onFileTypes },
    { sep: true },
    { title: uiText("help.settings-and-data") },
    { label: uiText("help.open-settings-file"), kbd: shortcutHint('openSettingsFile'), note: 'settings.json', action: onOpenSettings },
    { label: uiText("help.open-data-folder"), note: portable ? uiText("help.portable-mode") : '', action: onOpenDataDir },
    { sep: true },
    { label: uiText('update.check'), action: onCheckUpdate },
    { label: uiText('update.crash-report'), action: onCrashReport },
    { label: uiText("help.about-postil-and-the-privacy-note"), note: `v${VERSION}`, action: onAbout },
  ], at, opts);
}
