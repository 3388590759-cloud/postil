import { el, toast } from './util.js';
import { invoke } from './ipc.js';

const actions = [
  ['bold', '粗体', '粗体（Ctrl+B）'], ['list', '列表', '项目符号列表'],
  ['table', '表格', '插入表格'], ['formatTable', '对齐表格', '对齐当前表格的竖线'],
  ['link', '链接', '插入链接（Ctrl+K）'], ['image', '图片', '从文件插入图片'],
  ['code', '代码块', '插入代码块'], ['mermaid', 'Mermaid', '插入 Mermaid 流程图模板'],
];

export function formatToolbar(doc) {
  const bar = el('div', 'format-toolbar', { role: 'toolbar', 'aria-label': 'Markdown 格式' });
  const heading = el('select', '', { 'aria-label': '标题级别', title: '设置或移除标题' });
  heading.append(el('option', '', { value: '', text: '标题' }));
  for (let i = 1; i <= 6; i++) heading.append(el('option', '', { value: 'h' + i, text: i + ' 级标题' }));
  heading.addEventListener('change', () => {
    if (heading.value) doc.format(heading.value);
    heading.value = '';
  });
  bar.append(heading);
  for (const [id, label, title] of actions) {
    const button = el('button', '', { type: 'button', text: label, title, 'data-action': id });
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
  return bar;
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
      catch { throw new Error('不支持的图片格式或图片已损坏'); }
      finally { URL.revokeObjectURL(image.src); }
      const encoded = await readBase64(file);
      const relative = await invoke('save_editor_image', { path, encoded });
      const url = relative.split('/').map(s => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
      links.push('![图片](' + url + ')');
    }
    if (doc.disposed || path !== doc.tab.path || ed.cfg.readOnly || marks.some(m => m.touched)) {
      toast('原插入位置已改变。' + (links.length ? '图片已保存：' + links.join(' ') : '请重新粘贴。'), { ms: 7000 });
      return;
    }
    const insert = typeof content === 'string' ? content : links.join('\n');
    if (!insert) return;
    const lines = typeof content === 'string' ? content.split(/\r\n?|\n/) : [];
    ed.pasteRanges(marks, lines.length === marks.length ? lines : marks.map(() => insert));
  } catch (e) {
    toast(String(e) + (links.length ? '。已保存：' + links.join(' ') : ''), { error: true, ms: 7000 });
  }
}
