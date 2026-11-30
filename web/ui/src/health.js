import { invoke } from './ipc.js';
import { el, toast } from './util.js';
import { choose, answerDialog } from './dialog.js';
import { parseMarkdown } from './render.js';
import { validateRenderInMemory } from './validation.js';
import { writeClip } from './comments.js';

const source = view => view.text().replace(/\r\n?/g, '\n');

/** 体检以打开时的快照为准，包括还没保存的编辑。关闭后丢弃异步结果。 */
export async function showHealth(view) {
  if (!view?.data) return;
  const path = view.tab.path, text = source(view);
  const body = el('div', 'health-list');
  const status = el('p', '', { text: '正在校验…', role: 'status' });
  body.append(status);
  const dialog = choose({ title: '文档体检', kind: 'health', message: path, wide: true, body,
    buttons: [{ id: 'close', label: '关闭' }], cancel: 'close' });
  let selected = null;
  async function inspect() {
    const rendered = await validateRenderInMemory(path, text);
    if (!rendered.checked) throw Error(rendered.error || '渲染校验未完成');
    const report = await invoke('document_health', { path, text, rendered });
    status.textContent = report.issues.length
      ? report.summary.errors + ' 个错误，' + report.summary.warnings + ' 个警告'
      : '校验通过，未发现问题。';
    for (const issue of report.issues) {
      const row = el('div', 'health-item');
      const btn = el('button', 'health-location', { type: 'button',
        text: '第 ' + issue.line + ' 行 · ' + (issue.severity === 'error' ? '错误' : '警告') });
      btn.addEventListener('click', () => { selected = issue; answerDialog('locate'); });
      row.append(btn, el('pre', '', { text: issue.message }));
      if (issue.fixSuggestion) {
        const details = el('details');
        details.append(el('summary', '', { text: '查看修复建议' }), el('pre', '', { text: issue.fixSuggestion }));
        row.append(details);
      }
      body.append(row);
    }
  }
  inspect().catch(e => { status.textContent = '无法完成体检：' + String(e); });
  if (await dialog === 'locate' && selected) {
    if (!view.visible() || view.disposed || view.tab.path !== path || source(view) !== text) {
      toast('文档已变化，请重新体检');
      return;
    }
    await view.revealSource(selected.line - 1);
  }
}

// 围栏内的逻辑行可能来自引用或列表，markdown-it 已剥掉前缀。
// 只替换变化行里的标签文字，保留原始前缀、围栏及每一行的换行符。
function sourceEdits(view, ed, first, before, after) {
  const standalone = view.data.kind === 'mermaid';
  if (standalone) {
    if (before !== ed.text() + '\n') return null; // renderDocument 为外层虚拟围栏追加一个换行
  } else {
    const token = parseMarkdown(ed.text()).find(t => t.type === 'fence' && t.map[0] === first - 1);
    if (!token || token.content !== before || token.info.trim().split(/\s+/)[0].toLowerCase() !== 'mermaid') return null;
  }
  const lines = before.split('\n'), fixed = after.split('\n'), changes = [];
  if (lines.length !== fixed.length) return null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === fixed[i]) continue;
    if (first + i >= ed.doc.lines) return null;
    const line = ed.doc.line(first + i + 1);
    // Markdown 的容器缩进可把半个 tab 展开为空格，只用其后的原文核对位置。
    const old = lines[i].trimStart(), replacement = fixed[i].trimStart();
    if (!old || !line.text.endsWith(old)) return null;
    changes.push({ from: line.to - old.length, to: line.to, insert: replacement });
  }
  return changes;
}

export async function diagramAction(view, button, { kind, issue }) {
  const block = button.closest('.mermaid-block');
  const before = block.querySelector('.mermaid-src').textContent;
  const start = view.data.kind === 'mermaid' ? 0 : Number(block.dataset.line) + 1;
  const line = start + issue.offset;
  if (kind === 'source') return view.revealSource(line);
  if (kind === 'copy') {
    await writeClip(view.tab.path + ' · 第 ' + (line + 1) + ' 行\n' + issue.message + '\n\n' + before);
    toast('已复制图表源码与错误信息');
    return;
  }
  const body = el('div', 'repair-diff');
  const original = before.split('\n'), fixed = issue.fixed.split('\n');
  original.forEach((old, i) => {
    if (old === fixed[i]) return;
    body.append(el('div', 'repair-line', { text: '第 ' + (start + i + 1) + ' 行' }),
      el('pre', 'repair-old', { text: '− ' + old }), el('pre', 'repair-new', { text: '+ ' + fixed[i] }));
  });
  const path = view.tab.path, snapshot = source(view);
  const apply = await choose({ title: 'Mermaid 自动修复', kind: 'mermaid-fix', wide: true, body,
    message: view.data.readonly ? '当前文档只读。' : view.dirty ? '修复将加入当前草稿，可一起保存。' : '写回后将保存此文档。',
    buttons: [{ id: 'apply', label: '写回源码', disabled: view.data.readonly }, { id: 'cancel', label: '关闭', primary: true }] });
  if (apply !== 'apply') return;
  const ed = await view.ensureEditor();
  if (!ed || !view.visible() || view.disposed || view.data.readonly || view.tab.path !== path || ed.text() !== snapshot ||
      !view.content.contains(block) || block.querySelector('.mermaid-src')?.textContent !== before) {
    toast('图表已变化，请重新查看差异'); return;
  }
  const changes = sourceEdits(view, ed, start, before, issue.fixed);
  if (!changes?.length) { toast('图表位置已变化，请重新查看差异'); return; }
  const dirty = view.dirty;
  ed.applyChanges(changes);
  if (!dirty) await view.save();
  else toast('修复已加入草稿');
}
