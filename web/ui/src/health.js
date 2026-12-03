import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { el, toast } from './util.js';
import { choose, answerDialog } from './dialog.js';
import { parseMarkdown } from './render.js';
import { writeClip } from './comments.js';

const source = view => view.text().replace(/\r\n?/g, '\n');

/** 体检以打开时的快照为准，包括还没保存的编辑。关闭后丢弃异步结果。 */
export async function showHealth(view) {
  if (!view?.data) return;
  const path = view.tab.path, text = source(view);
  const body = el('div', 'health-list');
  const status = el('p', '', { text: uiText("health.verifying"), role: 'status' });
  body.append(status);
  const dialog = choose({ title: uiText("health.document-medical-examination"), kind: 'health', message: path, wide: true, body,
    buttons: [{ id: 'close', label: uiText("ai_cli.close") }], cancel: 'close' });
  let selected = null;
  async function inspect() {
    const report = await invoke('document_health', { path, text, workspace: view.hooks.workspace() });
    status.textContent = report.issues.length
      ? report.summary.errors + uiText("health.a-mistake") + report.summary.warnings + uiText("health.a-warning")
      : uiText("health.validation-approved-no-problems-detected");
    for (const issue of report.issues) {
      const row = el('div', 'health-item');
      const btn = el('button', 'health-location', { type: 'button',
        text: uiText("export.i-don-t-think-so") + issue.line + uiText("format-preview.rows-separator") + (issue.severity === 'error' ? uiText("health.error") : uiText("health.warning")) });
      btn.addEventListener('click', () => { selected = issue; answerDialog('locate'); });
      row.append(btn, el('pre', '', { text: issue.message }));
      if (issue.fixSuggestion) {
        const details = el('details');
        details.append(el('summary', '', { text: uiText("health.view-recommendations-for-repair") }), el('pre', '', { text: issue.fixSuggestion }));
        row.append(details);
      }
      body.append(row);
    }
  }
  inspect().catch(e => { status.textContent = uiText("health.could-not-complete-the-medical-examination") + String(e); });
  if (await dialog === 'locate' && selected) {
    if (!view.visible() || view.disposed || view.tab.path !== path || source(view) !== text) {
      toast(uiText("health.document-changed-please-recheck"));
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
    await writeClip(view.tab.path + uiText("health.paragraph") + (line + 1) + uiText("health.okay") + issue.message + '\n\n' + before);
    toast(uiText("health.copied-chart-source-and-error-message"));
    return;
  }
  const body = el('div', 'repair-diff');
  const original = before.split('\n'), fixed = issue.fixed.split('\n');
  original.forEach((old, i) => {
    if (old === fixed[i]) return;
    body.append(el('div', 'repair-line', { text: uiText("export.i-don-t-think-so") + (start + i + 1) + uiText("format-preview.okay") }),
      el('pre', 'repair-old', { text: '− ' + old }), el('pre', 'repair-new', { text: '+ ' + fixed[i] }));
  });
  const path = view.tab.path, snapshot = source(view);
  const apply = await choose({ title: uiText("health.mermaid-auto-fixes"), kind: 'mermaid-fix', wide: true, body,
    message: view.data.readonly ? uiText("health.current-document-is-read-only") : view.dirty ? uiText("health.the-repairs-will-be-added-to-the") : uiText("health.saves-the-document-when-you-return"),
    buttons: [{ id: 'apply', label: uiText("health.write-back-source"), disabled: view.data.readonly }, { id: 'cancel', label: uiText("ai_cli.close"), primary: true }] });
  if (apply !== 'apply') return;
  const ed = await view.ensureEditor();
  if (!ed || !view.visible() || view.disposed || view.data.readonly || view.tab.path !== path || ed.text() !== snapshot ||
      !view.content.contains(block) || block.querySelector('.mermaid-src')?.textContent !== before) {
    toast(uiText("health.the-chart-has-changed-please-re-examine")); return;
  }
  const changes = sourceEdits(view, ed, start, before, issue.fixed);
  if (!changes?.length) { toast(uiText("health.chart-position-changed-please-re-examine-the")); return; }
  const dirty = view.dirty;
  ed.applyChanges(changes);
  if (!dirty) await view.save();
  else toast(uiText("health.the-restoration-has-been-added-to-the"));
}
