import { t as uiText } from './i18n.js';
import { el, toast } from './util.js';
import { invoke } from './ipc.js';
import { shortcutHint } from './shortcuts.js';

const actions = () => [
  ['bold', uiText("editor-tools.bold")], ['list', uiText("anchor.list"), uiText("editor-tools.list-of-bullets")],
  ['table', uiText("anchor.table"), uiText("editor-tools.insert-table")], ['formatTable', uiText("editor-tools.alignment-table"), uiText("editor-tools.alignment-of-vertical-lines-to-the-current")],
  ['link', uiText("editor-tools.link")], ['image', uiText("editor-tools.pictures"), uiText("editor-tools.insert-pictures-from-files")],
  ['code', uiText("anchor.code-block"), uiText("editor-tools.insert-a-code-block")], ['mermaid', 'Mermaid', uiText("editor-tools.insert-mermaid-flowchart-template")],
];

export function formatToolbar(doc) {
  const bar = el('div', 'format-toolbar', { role: 'toolbar', 'aria-label': uiText("editor-tools.markdown-format") });
  const heading = el('select', '', { 'aria-label': uiText("editor-tools.title-level"), title: uiText("editor-tools.set-or-remove-the-title") });
  heading.append(el('option', '', { value: '', text: uiText("anchor.title") }));
  for (let i = 1; i <= 6; i++) heading.append(el('option', '', { value: 'h' + i, text: i + uiText("editor-tools.level-title") }));
  heading.addEventListener('change', () => {
    if (heading.value) doc.format(heading.value);
    heading.value = '';
  });
  bar.append(heading);
  for (const [id, label, title] of actions()) {
    const button = el('button', '', { type: 'button', text: label, title: title || label, 'data-action': id });
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', () => {
      if (id !== 'image') { doc.format(id); return; }
      const input = el('input', '', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/avif' });
      input.addEventListener('change', () => {
        if (input.files.length) pasteIntoEditor(doc, [...input.files]);
      });
      input.click();
    });
    bar.append(button);
  }
  updateFormatHints(bar);
  return bar;
}

export function updateFormatHints(toolbar) {
  for (const id of ['bold', 'link']) {
    const button = toolbar.querySelector(`[data-action="${id}"]`);
    const key = shortcutHint(id);
    button.title = key ? `${button.textContent} (${key})` : button.textContent;
  }
}

function readBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// 右键粘贴和键盘粘贴共用图片保存流程。系统剪贴板的读取也可能需要等待。
async function readClipboard(markdown) {
  if (markdown && navigator.clipboard.read) {
    try {
      const items = await navigator.clipboard.read();
      const images = [];
      for (const item of items) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) images.push(await item.getType(type));
      }
      if (images.length) return images;
    } catch { /* WebView 可能仅允许读取文本 */ }
  }
  return navigator.clipboard.readText();
}

export function pasteIntoEditor(doc, files = null) {
  const ed = doc.editor, path = doc.tab.path;
  if (!ed || ed.cfg.readOnly || !path) return;
  const marks = ed.view.state.selection.ranges.map(r => ed.trackRange(r.from, r.to, { paste: true }));
  // 在用户手势内读取剪贴板，按该文档发起操作的先后顺序落盘和插入。
  const ready = Promise.allSettled([doc.pendingPaste, files ?? readClipboard(ed.cfg.kind === 'markdown')]);
  const task = ready.then(([, content]) => {
    if (content.status === 'rejected') throw content.reason;
    return insertContent(doc, ed, path, marks, content.value);
  }).catch(e => toast(String(e), { error: true, ms: 7000 })).finally(() => {
    for (const m of marks) m.release();
    if (doc.pendingPaste === task) {
      doc.pendingPaste = null;
      doc.hooks.dirty(doc);
    }
  });
  doc.pendingPaste = task;
  doc.hooks.dirty(doc);
  return task;
}

async function insertContent(doc, ed, path, marks, content) {
  const links = [];
  try {
    for (const file of typeof content === 'string' ? [] : content) {
      const image = new Image();
      image.src = URL.createObjectURL(file);
      try { await image.decode(); }
      catch { throw new Error(uiText("editor-tools.unsupported-picture-format-or-image-is-corrupted")); }
      finally { URL.revokeObjectURL(image.src); }
      const encoded = await readBase64(file);
      const relative = await invoke('save_editor_image', { path, encoded });
      const url = relative.split('/').map(s => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
      links.push(uiText("editor-tools.photo") + url + ')');
    }
    if (doc.disposed || path !== doc.tab.path || ed.cfg.readOnly || marks.some(m => m.touched)) {
      toast(uiText("editor-tools.existing-insertion-position-changed") + (links.length ? uiText("editor-tools.picture-saved") + links.join(' ') : uiText("editor-tools.please-re-paste")), { ms: 7000 });
      return;
    }
    const insert = typeof content === 'string' ? content : links.join('\n');
    if (!insert) return;
    const lines = typeof content === 'string' ? content.split(/\r\n?|\n/) : [];
    ed.pasteRanges(marks, lines.length === marks.length ? lines : marks.map(() => insert));
  } catch (e) {
    toast(String(e) + (links.length ? uiText("editor-tools.saved") + links.join(' ') : ''), { error: true, ms: 7000 });
  }
}
