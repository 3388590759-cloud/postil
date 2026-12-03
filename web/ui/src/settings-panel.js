import { t as uiText } from './i18n.js';
import { ask, answerDialog } from './dialog.js';
import { settings, setSettings, onSettings } from './settings.js';
import { THEMES, SCHEMES } from './appearance.js';
import { bindings, conflicting, formatChord, keyboardChord, normalizeChord, shortcutGroups, validBinding } from './shortcuts.js';
import { el } from './util.js';

const choices = (...pairs) => Object.fromEntries(pairs);
const action = (id, title) => ({ id, title, kind: 'action' });
const field = (id, title, kind, options = null, detail = '') => ({ id, title, kind, options, detail });

function settingGroups(portable) {
  return [
    ['general', uiText("settings-panel.general"), [
      field('general.language', uiText("settings-panel.display-language"), 'select', choices(['system', uiText("appearance.follow-system")], ['zh-CN', uiText("settings-panel.label")], ['en', 'English'])),
      field('general.startup', uiText("settings-panel.on-startup"), 'select', choices(['restore', uiText("settings-panel.restore-last-session")], ['start', uiText("settings-panel.show-start-page")])),
      field('general.updateCheck', uiText('update.preference'), 'select',
        choices(['automatic', uiText('update.automatic')], ['manual', uiText('update.manual')], ['off', uiText('update.off')])),
      field('general.updateGitHubLogin', uiText('update.github-login-setting'), 'check', null, uiText('update.github-login-detail')),
      field('general.updateGitHubCliPath', uiText('update.github-cli-path'), 'text', null, uiText('update.github-cli-path-detail')),
      field('general.updateGiteeMirror', uiText('update.gitee-mirror'), 'text', null, uiText('update.gitee-mirror-detail')),
      action('checkUpdate', uiText('update.check')),
      action('fileTypes', uiText("help.set-as-default-app")), action('releases', uiText("settings-panel.view-releases")),
    ]],
    ['appearance', uiText("settings-panel.appearance"), [
      field('appearance.theme', uiText("main.theme"), 'select', Object.fromEntries(THEMES.map(({ id, label }) => [id, label]))),
      field('appearance.scheme', uiText("settings-panel.color-mode"), 'select', Object.fromEntries(SCHEMES.map(({ id, label }) => [id, label]))),
      field('appearance.contentWidth', uiText("settings-panel.maximum-document-width-px"), 'number', [560, 1600]),
      field('appearance.documentScale', uiText("settings-panel.document-text-size"), 'number', [80, 160], uiText("settings-panel.applies-to-all-documents-use-document-zoom")),
      field('appearance.uiScale', uiText("settings-panel.interface-text-size"), 'number', [100, 200], uiText("settings-panel.scales-menus-sidebars-and-dialogs")),
      field('appearance.bodyFont', uiText("main.body-font"), 'text'), field('appearance.headingFont', uiText("main.heading-font"), 'text'),
      field('appearance.codeFont', uiText("main.code-font"), 'text'),
      field('appearance.freezeFirstColumn', uiText("settings-panel.keep-the-first-column-visible-in-wide"), 'check'),
      field('appearance.customCss', uiText("settings-panel.custom-css-file"), 'text'), action('customCss', uiText("settings-panel.choose-custom-css")),
    ]],
    ['editor', uiText("main.editor"), [
      field('editor.autoSave', uiText("settings-panel.autosave"), 'select', choices(['off', uiText("ai_cli.close")], ['afterDelay', uiText("settings-panel.after-a-pause-in-typing")], ['onBlur', uiText("settings-panel.when-the-window-loses-focus")])),
      field('editor.autoSaveDelay', uiText("settings-panel.autosave-delay-ms"), 'number', [200, 60000]),
      field('editor.vim', uiText("main.vim-key-bindings"), 'check'), field('editor.indentSize', uiText("settings-panel.indent-width"), 'number', [1, 8]),
      field('editor.indentStyle', uiText("settings-panel.indent-using"), 'select', choices(['spaces', uiText("settings-panel.spaces")], ['tabs', uiText("format-preview.tabs")])),
      field('editor.wordWrap', uiText("main.word-wrap"), 'check'), field('editor.formatToolbar', uiText("main.formatting-toolbar"), 'check'),
      field('editor.imageDirectory', uiText("main.paste-picture-directory-2"), 'text', null, uiText("settings-panel.relative-to-the-folder-of-the-current")),
    ]],
    ['comments', uiText("composer.comments"), [
      field('comments.storage', uiText("settings-panel.default-storage-mode"), 'select', choices(['sidecar', uiText("commentlist.sidecar-file")], ['inline', uiText("commentlist.inline-comments")])),
      field('comments.author', uiText("settings-panel.author-name"), 'text', null, uiText("settings-panel.leave-blank-to-use-your-system-username")),
      field('comments.defaultPriority', uiText("settings-panel.default-priority"), 'select', choices(['', uiText("settings-panel.no-priority")], ['must', uiText("comments.required")], ['should', uiText("comments.suggested")], ['nice', uiText("comments.optional")])),
      action('promptTemplate', uiText("commentlist.prompt-template")),
    ]],
    ['ai', uiText("ai_cli.ai-tools"), [
      action('aiSetup', uiText("settings-panel.set-up-mcp")), action('aiTemplates', uiText("settings-panel.command-templates")),
      field('ai.confirmCli', uiText("settings-panel.confirm-before-running-commands"), 'select', choices(['remembered', uiText("settings-panel.allow-remembering-approval-per-tool-and-workspace")], ['always', uiText("settings-panel.always-ask")])),
      field('ai.promptMcpHint', uiText("settings-panel.include-an-mcp-instruction-in-prompts"), 'select', choices(['auto', uiText("settings-panel.when-mcp-is-configured")], ['always', uiText("settings-panel.always-on")], ['never', uiText("ai_cli.close")])),
    ]],
    ['follow', uiText("settings-panel.follow"), [
      field('follow.autoReload', uiText("main.autoreload"), 'check'),
      field('follow.discovery', uiText("settings-panel.new-file-watch-scope"), 'select', choices(['workspace', uiText("settings-panel.document-folders-and-workspace")], ['directory', uiText("settings-panel.document-folders")], ['off', uiText("ai_cli.close")])),
      field('follow.newFile', uiText("settings-panel.when-a-new-file-is-detected"), 'select', choices(['notify', uiText("settings-panel.show-a-notification")], ['background', uiText("settings-panel.open-in-the-background")], ['recent', uiText("settings-panel.add-to-recent-files")])),
      field('follow.highlight', uiText("settings-panel.highlight-changes"), 'check'), field('follow.jumpToFirst', uiText("settings-panel.jump-to-first-change"), 'check'),
      field('follow.snapshotCount', uiText("settings-panel.maximum-snapshots-per-document"), 'number', [1, 1000]),
      field('follow.snapshotDays', uiText("settings-panel.snapshot-retention-days"), 'number', [1, 3650]),
    ]],
    ['export', uiText("settings-panel.export"), [
      field('export.wordStyle', uiText("docx.word-style"), 'select', choices(['simple', uiText("docx.short")], ['formal', uiText("docx.formal")], ['custom', uiText("ai_cli.custom-templates")])),
      field('export.wordTemplate', uiText("settings-panel.word-template-path"), 'text'), action('wordTemplate', uiText("settings-panel.select-word-template")),
      field('export.wordMath', uiText("settings-panel.word-equations"), 'select', choices(['image', uiText("editor-tools.pictures")], ['office', uiText("settings-panel.office-equations")])),
      field('export.pdfCover', uiText("settings-panel.pdf-cover"), 'check'), field('export.pdfToc', uiText("settings-panel.pdf-table-of-contents"), 'check'),
      field('export.pdfHeader', uiText("settings-panel.pdf-header"), 'text'), field('export.pdfFooter', uiText("settings-panel.pdf-footer"), 'text'),
      action('pdfSettings', uiText("export-layout.pdf-export-settings")),
      field('export.pdfLogoPosition', uiText("settings-panel.pdf-logo-position"), 'select', choices(['header', uiText("export-layout.header")], ['footer', uiText("settings-panel.footer")])),
      field('export.watermark', uiText("settings-panel.watermark-text"), 'text'),
      field('export.imageSegmentHeight', uiText("settings-panel.image-segment-height-px"), 'number', [600, 16000]),
      field('export.attribution', uiText("settings-panel.add-postil-attribution"), 'check'),
    ]],
    ['privacy', uiText("settings-panel.privacy-security"), [
      field('privacy.remoteImages', uiText("settings-panel.load-remote-images"), 'check'),
      field('privacy.externalLinks', uiText("settings-panel.external-links-in-documents"), 'select', choices(['direct', uiText("settings-panel.open-in-the-system-app")], ['confirm', uiText("settings-panel.ask-before-opening")], ['block', uiText("settings-panel.block-external-links")])),
      action('plantuml', uiText("settings-panel.plantuml-server-and-local-rendering")),
    ]],
    ['keys', uiText("settings-panel.keyboard-shortcuts"), []],
    ['advanced', uiText("settings-panel.advanced"), [
      { id: 'portable', title: uiText("help.run-mode"), kind: 'value', detail: portable ? uiText("settings-panel.portable-mode-data-stored-next-to-the") : uiText("settings-panel.standard-mode-data-stored-in-the-user") },
      action('openDataDir', uiText("help.open-data-folder")), action('log', uiText("settings-panel.open-log")),
      action('crashReport', uiText('update.crash-report')),
      field('advanced.devtools', uiText("settings-panel.enable-developer-tools"), 'check'), action('devtools', uiText("settings-panel.open-developer-tools")),
    ]],
  ];
}

const presets = { postil: 'Postil', notepadpp: 'Notepad++', vscode: 'VS Code', typora: 'Typora' };
const get = id => id.split('.').reduce((value, key) => value?.[key], settings);

export async function settingsPanel(run, { group = 'general', portable = false } = {}) {
  const root = el('div', 'f13-settings');
  const search = el('input', 'f13-search', { type: 'search', placeholder: uiText("settings-panel.search-settings"), 'aria-label': uiText("settings-panel.search-settings-2"),
    spellcheck: 'false', autocomplete: 'off' });
  const frame = el('div', 'f13-frame');
  const navigation = el('nav', 'f13-nav', { 'aria-label': uiText("settings-panel.settings-categories") });
  const pane = el('div', 'f13-pane', { role: 'region', 'aria-label': uiText("settings-panel.settings"), tabindex: '0' });
  const status = el('div', 'f13-status', { role: 'status' });
  frame.append(navigation, pane);
  root.append(search, frame, status);
  let pendingAction, capture = null, updating = false;
  let controls = new Map();
  let keyRefresh = [];
  const message = (msg, error = false) => {
    status.textContent = msg;
    status.classList.toggle('error', error);
  };
  const matches = (query, ...text) => query.every(part => text.join(' ').toLowerCase().includes(part));

  async function save(section, values) {
    updating = true;
    try {
      await setSettings({ [section]: values });
      message(uiText("save.saved"));
      return true;
    } catch (e) {
      message(String(e), true);
      return false;
    } finally {
      updating = false;
      syncControls(true);
    }
  }

  function setting(row) {
    const container = el('div', 'f13-row');
    const id = 'setting-' + row.id.replace('.', '-');
    const title = el(row.kind === 'action' || row.kind === 'value' ? 'span' : 'label', 'f13-field-label',
      { text: row.title, for: id });
    const heading = el('div', 'f13-field-heading');
    heading.append(title);
    if (row.detail) heading.append(el('small', 'f13-muted', { id: id + '-detail', text: row.detail }));
    if (row.kind === 'value') { container.append(heading); return container; }
    if (row.kind === 'action') {
      const b = el('button', 'dlg-btn', { type: 'button', text: row.title });
      b.addEventListener('click', () => {
        pendingAction = row.id;
        answerDialog('run');
      });
      container.append(b);
      if (row.id === 'devtools') controls.set('advanced.devtools.action', () => { b.disabled = !settings.advanced.devtools; });
      return container;
    }
    const attrs = { id, 'aria-describedby': row.detail ? id + '-detail' : null };
    let control;
    if (row.kind === 'select') {
      control = el('select', 'f13-control', attrs);
      for (const [value, label] of Object.entries(row.options)) control.append(el('option', '', { value, text: label }));
    } else {
      const type = row.kind === 'check' ? 'checkbox' : row.kind;
      control = el('input', type === 'checkbox' ? 'f13-check' : 'f13-control',
        { ...attrs, type, spellcheck: 'false', autocomplete: 'off' });
      if (type === 'number') [control.min, control.max] = row.options;
    }
    const update = force => {
      if (!force && document.activeElement === control && ['text', 'number'].includes(row.kind)) return;
      const value = get(row.id);
      if (row.id === 'export.pdfFooter') control.placeholder = value == null
        ? uiText('export-layout.default-page-number') : '';
      if (row.kind === 'check') control.checked = !!value;
      else {
        const text = String(value ?? '');
        if (row.kind === 'select' && ![...control.options].some(item => item.value === text)) {
          control.append(el('option', '', { value: text, text }));
        }
        if (control.value !== text) control.value = text;
      }
    };
    controls.set(row.id, update);
    control.addEventListener('change', async () => {
      if (row.kind === 'number' && (!control.value || !control.validity.valid)) {
        update(true);
        message(uiText("settings-panel.enter-a-whole-number-from-1-to", row.options[0], row.options[1]), true);
        return;
      }
      const value = row.kind === 'check' ? control.checked : row.kind === 'number' ? Number(control.value) : control.value.trim();
      const [section, key] = row.id.split('.');
      await save(section, { [key]: value });
    });
    container.append(heading, control);
    return container;
  }

  function keyRow(command) {
    const row = el('div', 'f13-row f13-key-row', { 'data-command': command.id });
    const keys = el('div', 'f13-key-list', { 'aria-label': command.title });
    const add = el('button', 'dlg-btn', { type: 'button', text: uiText("settings-panel.add"), 'aria-label': uiText("settings-panel.add-shortcut-for-1", command.title) });
    const reset = el('button', 'dlg-btn', { type: 'button', text: uiText("docview.reset"), 'aria-label': uiText("settings-panel.reset-shortcuts-for-1", command.title) });
    const sync = () => {
      const current = bindings(command.id);
      keys.replaceChildren(...current.map(key => {
        const wrap = el('span', 'f13-key');
        const conflict = conflicting(command.id, key);
        const remove = el('button', 'f13-key-remove', { type: 'button', text: '×',
          'aria-label': uiText("settings-panel.remove-2-from-1", command.title, formatChord(key)) });
        remove.addEventListener('click', async () => {
          await save('keys', { bindings: { [command.id]: bindings(command.id).filter(k => k !== key) } });
          add.focus();
        });
        const badge = el('kbd', 'sc-kbd', { text: formatChord(key), title: conflict ? uiText("settings-panel.conflicts-with-1", conflict.title) : '' });
        wrap.classList.toggle('has-conflict', !!conflict);
        wrap.append(badge, remove);
        return wrap;
      }));
      if (!current.length) keys.append(el('span', 'f13-muted', { text: uiText("settings-panel.unassigned") }));
      reset.disabled = settings.keys?.bindings?.[command.id] == null;
    };
    keyRefresh.push(sync);
    add.addEventListener('click', () => {
      capture = { command, button: add };
      message(uiText("settings-panel.press-a-shortcut-for-1-or-press", command.title));
      add.focus();
    });
    reset.addEventListener('click', async () => {
      await save('keys', { bindings: { [command.id]: null } });
      add.focus();
    });
    const entry = el('div', 'f13-key-actions');
    entry.append(keys, add, reset);
    row.append(el('span', '', { text: command.title }), entry);
    return row;
  }

  function shortcutSettings(query) {
    const wrap = el('div', 'f13-section', { 'data-group': 'keys' });
    wrap.append(el('h3', '', { text: uiText("settings-panel.keyboard-shortcuts") }));
    const presetField = field('keys.preset', uiText("settings-panel.shortcut-preset"), 'select', presets, uiText("settings-panel.custom-shortcuts-override-the-preset-you-can"));
    const showPreset = matches(query, presetField.id, presetField.title, presetField.detail, ...Object.values(presets));
    if (showPreset) wrap.append(setting(presetField));
    let count = 0;
    for (const list of shortcutGroups) {
      const entries = list.commands.filter(cmd => matches(query, list.label, cmd.title, cmd.id, bindings(cmd.id).join(' ')));
      if (!entries.length) continue;
      count += entries.length;
      wrap.append(el('h4', 'f13-key-heading', { text: list.label }), ...entries.map(keyRow));
    }
    if (!count && !showPreset) return null;
    return wrap;
  }

  function syncControls(force = false) {
    for (const update of controls.values()) update(force);
    const prev = document.activeElement;
    const row = prev?.closest('.f13-key-row');
    for (const update of keyRefresh) update();
    if (row?.isConnected && !prev.isConnected) row.querySelector('.dlg-btn')?.focus();
  }

  function render() {
    capture = null;
    controls = new Map();
    keyRefresh = [];
    const query = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const groups = settingGroups(portable);
    navigation.replaceChildren(...groups.map(([id, title]) => {
      const b = el('button', 'f13-nav-btn', { type: 'button', text: title });
      if (id === group && !query.length) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => {
        group = id;
        search.value = '';
        render();
        navigation.querySelector('[aria-current]')?.focus();
      });
      return b;
    }));
    const sections = [];
    for (const [id, title, rows] of groups) {
      if (!query.length && id !== group) continue;
      if (id === 'keys') {
        const keys = shortcutSettings(query.every(part => title.toLowerCase().includes(part)) ? [] : query);
        if (keys) sections.push(keys);
        continue;
      }
      const shown = rows.filter(row => matches(query, title, row.title, row.id, row.detail || '', ...Object.values(row.options || {})));
      if (!shown.length) continue;
      const section = el('section', 'f13-section', { 'data-group': id });
      section.append(el('h3', '', { text: title }), ...shown.map(setting));
      sections.push(section);
    }
    pane.replaceChildren(...sections);
    if (!sections.length) pane.append(el('p', 'f13-muted', { text: uiText("settings-panel.no-matching-settings") }));
    pane.scrollTop = 0;
    syncControls(true);
  }

  function onKey(e) {
    if (!capture) return false;
    const { command, button } = capture;
    if (e.target !== button || e.key === 'Tab') { capture = null; message(''); return false; }
    if (e.key === 'Escape') { capture = null; message(''); return true; }
    const key = normalizeChord(keyboardChord(e));
    if (!key) return true;
    if (!validBinding(command.id, key)) { message(uiText("settings-panel.this-key-combination-is-reserved-for-system"), true); return true; }
    const current = bindings(command.id);
    const conflict = conflicting(command.id, key);
    if (conflict || current.includes(key)) {
      message(conflict ? uiText("settings-panel.1-is-already-assigned-to-2", formatChord(key), conflict.title) : uiText("settings-panel.this-command-already-uses-that-shortcut"), true);
      return true;
    }
    capture = null;
    void save('keys', { bindings: { [command.id]: [...current, key] } });
    return true;
  }

  search.addEventListener('input', render);
  render();
  let language = document.documentElement.lang;
  const off = onSettings(() => {
    if (language !== document.documentElement.lang) {
      language = document.documentElement.lang;
      render();
      const box = root.closest('.dlg');
      if (box) {
        box.setAttribute('aria-label', uiText("settings-panel.settings-2"));
        box.querySelector('.dlg-title').textContent = uiText("settings-panel.settings-2");
        box.querySelector('.dlg-btns [data-id="json"]').textContent = uiText("settings-panel.open-settings-json");
        box.querySelector('.dlg-btns [data-id="close"]').textContent = uiText("ai_cli.close");
        search.setAttribute('aria-label', uiText("settings-panel.search-settings-2"));
        search.placeholder = uiText("settings-panel.search-settings");
        navigation.setAttribute('aria-label', uiText("settings-panel.settings-categories"));
        pane.setAttribute('aria-label', uiText("settings-panel.settings"));
      }
      search.focus();
    } else if (!updating) syncControls();
  });
  try {
    const result = await ask({ kind: 'settings', title: uiText("settings-panel.settings-2"), wide: true, body: root, focus: '.f13-search', onKey, cancel: 'close',
      buttons: [{ id: 'json', label: uiText("settings-panel.open-settings-json") }, { id: 'close', label: uiText("ai_cli.close"), primary: true }] });
    if (result.id === 'json') return run('openSettingsFile');
    if (result.id === 'run' && pendingAction) return run(pendingAction);
  } finally { off(); }
}
