import { settings } from './settings.js';
import { getLanguage, t as uiText } from './i18n.js';

// id、名称、默认键位和作用范围共同用于菜单、设置和快捷键分发。
const translatedGroups = () => [
  [uiText("shortcuts.files-windows"), [
    ['open', uiText("main.open-file"), 'Ctrl+O'], ['openFolder', uiText("filetree.open-folder"), 'Ctrl+Shift+O'],
    ['closeWorkspace', uiText("filetree.close-workspace")], ['newTab', uiText("main.new-tab"), 'Ctrl+N'],
    ['newWindow', uiText("main.new-window"), 'Ctrl+Shift+N'], ['closeTab', uiText("shortcuts.close-tab"), 'Ctrl+W Ctrl+F4'],
    ['reopen', uiText("main.reopen-closed-tab"), 'Ctrl+Shift+T'],
    ['nextTab', uiText("shortcuts.next-tab"), 'Ctrl+Tab Ctrl+PageDown'],
    ['prevTab', uiText("shortcuts.previous-tab"), 'Ctrl+Shift+Tab Ctrl+PageUp'],
    ['moveTabLeft', uiText('tabs.move-left')], ['moveTabRight', uiText('tabs.move-right')],
    ['moveTabToWindow', uiText('tabs.move-existing')],
    ...Array.from({ length: 9 }, (_, i) => [
      'tab' + (i + 1), i === 8 ? uiText("shortcuts.last-tab") : uiText("shortcuts.switch-to-tab-1", i + 1), 'Ctrl+' + (i + 1),
    ]),
    ['save', uiText("ai_cli.save"), 'Ctrl+S'], ['saveAs', uiText("docview.save-as"), 'Ctrl+Shift+S'], ['reload', uiText("main.reload")],
  ]],
  [uiText("shortcuts.reading-and-navigation"), [
    ['toggleSource', uiText("shortcuts.toggle-reading-source"), 'Ctrl+E'], ['readMode', uiText("shortcuts.reading-mode")], ['sourceMode', uiText("shortcuts.source-mode")],
    ['split', uiText("shortcuts.toggle-split-view"), 'Ctrl+\\'], ['sidebar', uiText("shortcuts.toggle-sidebar"), 'Ctrl+B', 'read'],
    ['toc', uiText("shortcuts.document-outline")], ['fileTree', uiText("filetree.folder-tree")], ['recentFiles', uiText("main.recent-files")],
    ['back', uiText("shortcuts.back"), 'Alt+Left'], ['forward', uiText("shortcuts.forward"), 'Alt+Right'],
    ['find', uiText("main.find"), 'Ctrl+F'], ['findNext', uiText("shortcuts.next-match"), 'F3'],
    ['findPrev', uiText("shortcuts.previous-match"), 'Shift+F3'],
    ['nextChange', uiText("shortcuts.next-change"), 'N', 'read'], ['prevChange', uiText("shortcuts.previous-change"), 'Shift+N', 'read'],
    ['autoReload', uiText("main.autoreload")], ['notices', uiText("shortcuts.new-file-notifications")],
    ['zoomIn', uiText("shortcuts.zoom-in"), 'Ctrl+= Ctrl+Shift+= Ctrl+NumpadAdd'], ['zoomOut', uiText("shortcuts.zoom-out"), 'Ctrl+- Ctrl+NumpadSubtract'],
    ['zoomReset', uiText("shortcuts.reset-document-zoom"), 'Ctrl+0 Ctrl+Numpad0'],
    ['present', uiText("main.presentation-mode"), 'F5'], ['focus', uiText("main.focus-mode"), 'F11'],
    ['slidePrev', uiText("shortcuts.previous-slide"), 'Left Up', 'present'], ['slideNext', uiText("shortcuts.next-slide"), 'Right Down', 'present'],
    ['slideNotes', uiText("shortcuts.toggle-presenter-notes"), 'N', 'present'], ['leaveReading', uiText("shortcuts.exit-reading-mode"), 'Escape', 'reading'],
    ['speech', uiText("main.speak-full-text")], ['speechSelection', uiText("main.speak-selection")], ['speechStop', uiText("main.stop-speaking")],
  ]],
  [uiText("shortcuts.source-editor"), [
    ['replace', uiText("main.replace"), 'Ctrl+H', 'editor'], ['gotoLine', uiText("main.go-to-line-2"), 'Ctrl+G'],
    ['undo', uiText("comments.undo"), 'Ctrl+Z', 'editor'], ['redo', uiText("main.redo"), 'Ctrl+Y Ctrl+Shift+Z', 'editor'],
    ['bold', uiText("shortcuts.bold"), 'Ctrl+B', 'editor'], ['italic', uiText("shortcuts.italic"), 'Ctrl+I', 'editor'],
    ['link', uiText("shortcuts.insert-link"), 'Ctrl+K', 'editor'], ['formatTable', uiText("editor-tools.alignment-table"), '', 'editor'],
    ['selectOccurrence', uiText("shortcuts.select-next-occurrence"), 'Ctrl+D', 'editor'],
    ['moveLineUp', uiText("shortcuts.move-line-up"), 'Alt+Up', 'editor'], ['moveLineDown', uiText("shortcuts.move-line-down"), 'Alt+Down', 'editor'],
    ['copyLineUp', uiText("shortcuts.copy-line-up"), 'Alt+Shift+Up', 'editor'], ['copyLineDown', uiText("shortcuts.copy-line-down"), 'Alt+Shift+Down', 'editor'],
    ['addCursorAbove', uiText("shortcuts.add-cursor-above"), 'Ctrl+Alt+Up', 'editor'], ['addCursorBelow', uiText("shortcuts.add-cursor-below"), 'Ctrl+Alt+Down', 'editor'],
    ['indent', uiText("shortcuts.indent"), 'Tab Ctrl+]', 'editor'], ['outdent', uiText("shortcuts.outdent"), 'Shift+Tab Ctrl+[', 'editor'],
    ['indentSelection', uiText("shortcuts.reindent-selection"), 'Ctrl+Alt+\\', 'editor'],
    ['insertLineBreak', uiText("shortcuts.continue-a-list-or-quote-or-insert"), 'Enter Shift+Enter', 'editor'],
    ['insertBlankLine', uiText("shortcuts.insert-line-below"), 'Ctrl+Enter', 'editor'],
    ['deleteLine', uiText("shortcuts.delete-line"), 'Ctrl+Shift+K', 'editor'],
    ['selectLine', uiText("shortcuts.select-current-line"), 'Alt+L', 'editor'], ['matchingBracket', uiText("shortcuts.go-to-matching-bracket"), 'Ctrl+Shift+\\', 'editor'],
    ['toggleComment', uiText("shortcuts.toggle-line-comments"), 'Ctrl+/', 'editor'], ['toggleBlockComment', uiText("shortcuts.toggle-block-comments"), 'Alt+A', 'editor'],
    ['undoSelection', uiText("shortcuts.undo-selection-change"), 'Ctrl+U', 'editor'], ['redoSelection', uiText("shortcuts.redo-selection-change"), 'Ctrl+Shift+U', 'editor'],
    ['tabFocus', uiText("shortcuts.toggle-tab-focus-mode"), 'Ctrl+M', 'editor'],
    ['findCase', uiText("shortcuts.case-sensitive"), 'Alt+C', 'find'], ['findRegex', uiText("shortcuts.regular-expression"), 'Alt+R', 'find'],
    ['findEnter', uiText("shortcuts.find-next-from-search-box"), 'Enter', 'findText'], ['findShiftEnter', uiText("shortcuts.find-previous-from-search-box"), 'Shift+Enter', 'findText'],
    ['replaceOne', uiText("shortcuts.replace-the-current-match"), 'Enter', 'replaceText'],
    ['replaceAll', uiText("shortcuts.replace-all"), 'Ctrl+Alt+Enter', 'replaceText'],
    ['wordWrap', uiText("main.word-wrap")], ['formatToolbar', uiText("main.formatting-toolbar")], ['vim', uiText("main.vim-key-bindings")],
    ['mergeNext', uiText("shortcuts.merge-next"), 'Alt+Down', 'merge'], ['mergePrev', uiText("shortcuts.merge-previous"), 'Alt+Up', 'merge'],
    ['mergeFinish', uiText("shortcuts.finish-merge"), 'Ctrl+Enter', 'merge'],
  ]],
  [uiText("shortcuts.comments-ai"), [
    ['newComment', uiText("composer.add-comment"), 'Ctrl+Alt+M'], ['suggestion', uiText("main.suggested-changes")], ['question', uiText("main.question")],
    ['docComment', uiText("main.add-document-comment")], ['rail', uiText("main.comments-panel")], ['commentList', uiText("commentlist.comment-list")],
    ['nextComment', uiText("shortcuts.next-comment"), 'Alt+Down', 'read'], ['prevComment', uiText("shortcuts.previous-comment"), 'Alt+Up', 'read'],
    ['undoComment', uiText("shortcuts.undo-the-comment-operation"), 'Ctrl+Z', 'read'],
    ['replyComment', uiText("shortcuts.reply-to-comment"), 'R', 'card'], ['resolveComment', uiText("shortcuts.resolve-or-reopen-comment"), 'E', 'card'],
    ['deleteComment', uiText("shortcuts.delete-comment"), 'Delete', 'card'], ['submitComment', uiText("shortcuts.submit-comment-or-reply"), 'Ctrl+Enter', 'compose'],
    ['showResolved', uiText("main.show-resolved-comments")], ['resolveAll', uiText("comments.solve-all")],
    ['deleteResolved', uiText("shortcuts.remove-all-resolved-comments")], ['commentStorage', uiText("commentlist.storage-mode")],
    ['exportComments', uiText('comment-report.export-all')],
    ['commentHistory', uiText("shortcuts.inline-comment-history")], ['author', uiText("main.author-name")], ['copyPrompt', uiText("commentlist.copy-as-prompt"), 'Ctrl+Shift+C'],
    ['writeReview', uiText("shortcuts.create-or-update-review-file")], ['openReview', uiText("handoff.open-review-file")],
    ['runAi', uiText("main.run-ai-tool")], ['aiTemplates', uiText("main.ai-command-line-template")], ['aiSetup', uiText("main.set-up-ai-tools-mcp")],
    ['promptTemplate', uiText("commentlist.prompt-template")], ['health', uiText("main.check-document")],
  ]],
  [uiText("shortcuts.export-print"), [
    ['copyRich', uiText("main.copy-as-rich-text")], ['copySectionImage', uiText("main.copy-current-section-as-long-image")],
    ['copyLongImage', uiText("main.copy-document-as-long-image"), 'Ctrl+Shift+I'], ['copyPlatform', uiText("main.copy-to-platform")],
    ['exportHtml', uiText("main.export-html")], ['exportDocx', uiText("main.export-word-document")],
    ['exportPdf', uiText("main.export-pdf")], ['exportPng', uiText("shortcuts.export-long-image")], ['print', uiText("main.print"), 'Ctrl+P'],
    ['pdfSettings', uiText('export-layout.pdf-export-settings')], ['wordTemplate', uiText('settings-panel.select-word-template')],
    ['lightboxFit', uiText("shortcuts.fit-image-to-window"), '0 Numpad0', 'lightbox'], ['lightboxActual', uiText("shortcuts.actual-image-size"), '1 Numpad1', 'lightbox'],
    ['lightboxZoomIn', uiText("shortcuts.magnify-pictures"), '= Shift+= NumpadAdd', 'lightbox'], ['lightboxZoomOut', uiText("shortcuts.zoom-out-pictures"), '- Shift+- NumpadSubtract', 'lightbox'],
    ['lightboxSource', uiText("shortcuts.go-to-image-source"), 'S Shift+S', 'lightbox'],
    ['lightboxLeft', uiText("shortcuts.pan-image-left"), 'Left', 'lightbox'], ['lightboxRight', uiText("shortcuts.pan-image-right"), 'Right', 'lightbox'],
    ['lightboxUp', uiText("shortcuts.pan-image-up"), 'Up', 'lightbox'], ['lightboxDown', uiText("shortcuts.pan-image-down"), 'Down', 'lightbox'],
    ['lightboxCopy', uiText("shortcuts.copy-image"), 'Ctrl+C', 'lightbox'], ['lightboxClose', uiText("shortcuts.close-image-viewer"), 'Escape', 'lightbox'],
  ]],
  [uiText("shortcuts.settings-help"), [
    ['openSettings', uiText("main.settings"), 'Ctrl+,'], ['openSettingsFile', uiText("shortcuts.open-settings-file-settings-json"), 'Ctrl+Shift+,'],
    ['keySettings', uiText("shortcuts.customize-shortcuts")], ['appearance', uiText("main.appearance")], ['palette', uiText("main.command-palette"), 'Ctrl+Shift+P'],
    ['customCss', uiText('shortcuts.choose-custom-css')],
    ['fileTypes', uiText("help.set-as-default-app")], ['plantuml', uiText("main.plantuml-render")],
    ['help', uiText("main.help")], ['shortcuts', uiText("help.keyboard-shortcuts"), 'F1'], ['welcome', uiText("shortcuts.open-welcome-guide")],
    ['resetWelcome', uiText("help.reset-welcome-guide")], ['openDataDir', uiText("help.open-data-folder")], ['log', uiText("settings-panel.open-log")],
    ['checkUpdate', uiText('update.check')], ['releases', uiText("settings-panel.view-releases")],
    ['crashReport', uiText('update.crash-report')], ['devtools', uiText("settings-panel.open-developer-tools")], ['about', uiText("help.about-postil")],
  ]],
];

let lastLanguage, localized;
function labels() {
  const language = getLanguage();
  if (language !== lastLanguage) {
    localized = translatedGroups();
    lastLanguage = language;
  }
  return localized;
}

export const shortcutGroups = labels().map(([, entries], i) => ({
  get label() { return labels()[i][0]; },
  commands: entries.map(([id, , keys = '', scope = 'app'], j) => ({
    id, scope, defaults: keys ? keys.split(' ') : [],
    get title() { return labels()[i][1][j][1]; },
  })),
}));
export const commands = shortcutGroups.flatMap(group => group.commands);
const byId = new Map(commands.map(command => [command.id, command]));

export const presets = {
  postil: {},
  notepadpp: { saveAs: ['Ctrl+Alt+S'], closeTab: ['Ctrl+W'], gotoLine: ['Ctrl+G'], focus: ['F12'], present: ['F11'] },
  vscode: { palette: ['Ctrl+Shift+P', 'F1'], shortcuts: [], split: ['Ctrl+\\'], wordWrap: ['Alt+Z'] },
  typora: { toggleSource: ['Ctrl+/'], toggleComment: ['Ctrl+Alt+/'], sidebar: ['Ctrl+Shift+L'], focus: ['F8'],
    zoomIn: ['Ctrl+Shift+='], zoomOut: ['Ctrl+Shift+-'], zoomReset: ['Ctrl+Shift+0'] },
};

const modifiers = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const punctuation = {
  Backslash: '\\', Equal: '=', Minus: '-', Comma: ',', Period: '.', Slash: '/',
  BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Backquote: '`',
};
const useCommand = globalThis.navigator?.platform.startsWith('Mac');
const named = ['Left', 'Right', 'Up', 'Down', 'Tab', 'Enter', 'Escape', 'Backspace', 'Delete',
  'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'Space', 'ContextMenu', 'NumpadAdd', 'NumpadSubtract', 'Numpad0', 'Numpad1'];
const supported = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/;

function physicalKey(e) {
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
  return punctuation[e.code] || (e.code === 'Space' ? 'Space' : e.code?.replace(/^Arrow/, '')) || '';
}

export function keyboardChord(e) {
  if (e.isComposing || e.keyCode === 229 || e.getModifierState?.('AltGraph')) return '';
  const key = physicalKey(e);
  if (!(supported.test(key) || named.includes(key) || Object.values(punctuation).includes(key))) return '';
  return [(useCommand ? e.metaKey : e.ctrlKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift',
    (useCommand ? e.ctrlKey : e.metaKey) && 'Meta', key].filter(Boolean).join('+');
}

export function normalizeChord(input) {
  if (typeof input !== 'string') return '';
  const parts = input.trim().split('+').map(s => s.trim());
  const raw = parts.pop();
  const key = [...named, ...Object.values(punctuation)].find(k => k.toLowerCase() === raw.toLowerCase()) || raw.toUpperCase();
  const mods = parts.map(p => modifiers.find(m => m.toLowerCase() === p.toLowerCase()));
  if (mods.includes(undefined) || new Set(mods).size !== mods.length) return '';
  if (!(supported.test(key) || named.includes(key) || Object.values(punctuation).includes(key))) return '';
  return [...modifiers.filter(m => mods.includes(m)), key].join('+');
}

function permitted(command, key) {
  if (!key || ['Alt+F4', 'Alt+Tab', 'Alt+Shift+Tab', 'Ctrl+Shift+Escape'].includes(key)) return false;
  if (key === 'Tab' || key === 'Shift+Tab') return command.id === 'indent' || command.id === 'outdent';
  if (key === 'Escape') return command.id === 'leaveReading' || command.id === 'lightboxClose';
  if (key.includes('+') && !key.startsWith('Shift+')) return true;
  if (/^(Shift\+)?F\d+$/.test(key)) return true;
  if (['app', 'editor', 'find', 'findText', 'replaceText', 'compose'].includes(command.scope)) return command.defaults.includes(key);
  return true;
}

export function bindings(id, config = settings.keys) {
  const command = byId.get(id);
  if (!command) return [];
  const custom = config?.bindings?.[id];
  if (Array.isArray(custom)) {
    const keys = [...new Set(custom.map(normalizeChord))];
    if (keys.every(key => permitted(command, key))) return keys;
  }
  return (Object.hasOwn(presets, config?.preset) && presets[config.preset][id]) || command.defaults;
}

const isolated = new Set(['present', 'reading', 'merge', 'lightbox']);
const exclusive = new Set(['editor', 'read', 'findText', 'replaceText', 'card', 'compose']);
function overlap(a, b) {
  if (a === b) return true;
  if (isolated.has(a) || isolated.has(b)) {
    return [a, b].includes('present') && [a, b].includes('reading');
  }
  return !(exclusive.has(a) && exclusive.has(b));
}

export function conflicting(id, chord, config = settings.keys) {
  const command = byId.get(id);
  if (!command || !permitted(command, normalizeChord(chord))) return null;
  return commands.find(other => other.id !== id && overlap(other.scope, command.scope) && bindings(other.id, config).includes(chord));
}

export function validBinding(id, chord) {
  const command = byId.get(id);
  return !!command && permitted(command, normalizeChord(chord));
}

export function bindingIssues(config = settings.keys) {
  const bad = [];
  for (const command of commands) {
    const custom = config.bindings?.[command.id];
    if (Array.isArray(custom) && custom.some(key => !validBinding(command.id, key))) bad.push(command.title);
    for (const key of bindings(command.id, config)) {
      const other = conflicting(command.id, key, config);
      if (other && command.id < other.id) bad.push(`${formatChord(key)}: ${command.title} / ${other.title}`);
    }
  }
  return bad;
}

let indexedConfig;
let index = new Map();
export function shortcutFor(e, scopes) {
  const chord = keyboardChord(e);
  if (!chord) return null;
  if (indexedConfig !== settings.keys) {
    indexedConfig = settings.keys;
    index = new Map();
    for (const command of commands) {
      for (const key of bindings(command.id)) {
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(command);
      }
    }
  }
  const matches = index.get(chord)?.filter(command => scopes.includes(command.scope));
  return matches?.length === 1 ? matches[0].id : null;
}

export function matchesShortcut(id, e) {
  return bindings(id).includes(keyboardChord(e)) && !conflicting(id, keyboardChord(e));
}

const symbols = { Left: '←', Right: '→', Up: '↑', Down: '↓', Escape: 'Esc' };
export const formatChord = key => key.split('+').map(k => (useCommand && k === 'Ctrl') ? 'Cmd' : symbols[k] || k).join('+');
export const shortcutHint = id => bindings(id).map(formatChord).join(' / ');
