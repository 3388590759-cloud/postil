import { invoke } from './ipc.js';
import { choose } from './dialog.js';
import { el, basename, dirname, toast } from './util.js';
import { parseMarkdown, renderDocument, chartKind } from './render.js';
import { renderMermaidBlocks } from './mermaid.js';
import { appearance } from './appearance.js';
import { button, closeButton, fail, linesOf, msg, readDisk, writeDisk } from './review-tools.js';

// 每个标签只持有最近一次交办的原文。命令行任务在退出时固定结果，外部工具在首次复核时固定。
export async function beginReview(cm, running = false) {
  const v = cm.v, path = cm.path;
  const before = await readDisk(path, null, true, v.tab.encoding);
  if (v.disposed || cm.path !== path) throw Error(msg('changed'));
  const locs = !v.dirty && before.hash === v.data.hash ? cm.aiLocs() : {};
  const notes = before.comments.filter(c => c.status !== 'resolved').map(c => ({
    id: c.id, body: c.thread?.[0]?.body || '', quote: c.anchor?.quote || '',
    line: locs[c.id]?.line || c.anchor?.line, end: locs[c.id]?.endLine || c.anchor?.endLine,
  }));
  return { before, notes, running, external: !running };
}

function diagrams(doc) {
  if (doc.kind === 'mermaid') return [{ map: [0, Infinity], text: doc.text }];
  if (doc.kind !== 'markdown' || !/(?:```|~~~)/.test(doc.text)) return [];
  const lines = linesOf(doc.text);
  return parseMarkdown(doc.text).filter(t => t.type === 'fence' && t.map &&
    (/^mermaid\b/i.test(t.info.trim()) || chartKind(t.info))).map(t => ({ map: t.map, text: lines.slice(...t.map).join('') }));
}

export async function finishReview(session) {
  const { before } = session;
  const after = await readDisk(before.path, null, false, before.encoding);
  // 原有行差异忽略行尾。末行没有换行时用标记区分，确保追加/撤回后原件逐字一致。
  const eof = text => text && !/[\r\n]$/.test(text) ? text + '\0' : text;
  const changes = await invoke('follow_diff', { before: eof(before.text), after: eof(after.text) });
  const a = linesOf(before.text), b = linesOf(after.text);
  const oldCharts = diagrams(before), newCharts = diagrams(after);
  const chart = (list, i) => list.find(t => t.map[0] <= i && i < t.map[1])?.text;
  const items = [];
  for (const e of changes) {
    const n = e.baseEnd - e.baseStart;
    const count = n && n === e.sideEnd - e.sideStart && !chart(oldCharts, e.baseStart) ? n : 1;
    for (let j = 0; j < count; j++) {
      const from = e.baseStart + j, to = count === 1 ? e.baseEnd : from + 1;
      const start = e.sideStart + j, end = count === 1 ? e.sideEnd : start + 1;
      const notes = session.notes.filter(c => !c.line || (c.line <= Math.max(to, from + 1) && (c.end || c.line) > from));
      items.push({ start, old: a.slice(from, to), next: b.slice(start, end), notes, status: 'pending',
        charts: [chart(oldCharts, from), chart(newCharts, start)] });
    }
  }
  Object.assign(session, { after, items, running: false });
  return items.length;
}

// 把已撤回的区域先反映到预期版本，再根据交办结束以来的人工修改换算当前行号。
// 重叠、删除位置有二义性、未保存、编码损失或最终保存时磁盘变化均拒绝覆盖。
async function reverse(view, session, item) {
  const { after, items } = session;
  const expected = linesOf(after.text);
  let start = item.start;
  for (const other of items.slice().reverse()) {
    if (other.status !== 'reverted') continue;
    expected.splice(other.start, other.next.length, ...other.old);
    if (other.start < item.start) start += other.old.length - other.next.length;
  }
  const redo = item.status === 'reverted';
  const cut = redo ? item.old : item.next, insert = redo ? item.next : item.old;
  const disk = await readDisk(after.path, null, false, after.encoding);
  let at = start;
  if (disk.text !== expected.join('')) {
    const edits = await invoke('follow_diff', { before: expected.join(''), after: disk.text });
    for (const e of edits) {
      if (e.baseEnd <= start && (cut.length || e.baseStart < start)) {
        at += e.sideEnd - e.sideStart - e.baseEnd + e.baseStart;
      } else if (e.baseStart < start + cut.length || (!cut.length && e.baseStart === start)) throw Error(msg('ai-conflict'));
    }
  }
  const lines = linesOf(disk.text);
  if (lines.slice(at, at + cut.length).join('') !== cut.join('') ||
      (insert.length && at > 0 && !/[\r\n]$/.test(lines[at - 1])) ||
      (insert.length && at + cut.length < lines.length && !/[\r\n]$/.test(insert.at(-1)))) throw Error(msg('ai-conflict'));
  lines.splice(at, cut.length, ...insert);
  if (session.before.lossy || after.lossy || session !== view.aiReview) throw Error(msg('changed'));
  await writeDisk(disk, lines.join(''), view);
  item.status = redo ? 'pending' : 'reverted';
}

function comparison(item, doc) {
  const box = el('div', 'review-pair');
  const a = item.old.join(''), b = item.next.join('');
  const cells = s => /^\|[^\\\r\n]+\|$/.test(s.trim()) ? s.trim().slice(1, -1).split('|') : null;
  const table = cells(a) && cells(b) && cells(a).length === cells(b).length;
  for (const [i, value] of [a, b].entries()) {
    const col = el('div', 'review-side');
    col.append(el('small', '', { text: msg(i ? 'after' : 'before') }));
    const tag = i ? 'ins' : 'del';
    if (table) {
      const tr = el('tr'), t = el('table'), other = cells(i ? a : b);
      cells(value).forEach((cell, j) => {
        const td = el('td');
        td.append(el(cell === other[j] ? 'span' : tag, '', { text: cell }));
        tr.append(td);
      });
      t.append(tr);
      col.append(t);
    } else if (item.charts[i]) {
      const fragment = renderDocument(item.charts[i], { kind: doc.kind, lang: doc.lang, baseDir: dirname(doc.path), fragment: true });
      const chart = fragment.querySelector('.mermaid-block');
      if (chart) col.append(chart);
    }
    const code = el('pre');
    code.append(el(tag, '', { text: value || '∅' }));
    if (table || col.querySelector('.mermaid-block')) {
      const details = el('details');
      details.append(el('summary', '', { text: msg('source') }), code);
      col.append(details);
    } else col.append(code);
    box.append(col);
  }
  return box;
}

export async function reviewChanges(view) {
  const session = view?.aiReview?.before.path === view?.tab.path ? view?.aiReview : null;
  if (!session || session.running) return toast(msg(session ? 'running' : 'ai-none'));
  if (!session.after) await finishReview(session);
  if (!session.items.length) {
    if (session.external) session.after = null;
    return toast(msg('ai-empty'));
  }
  const body = el('div', 'review-list');
  if (session.external) body.append(el('p', '', { text: msg('external') }));
  const picker = el('select', '', { 'aria-label': msg('ai') });
  picker.append(new Option(msg('ai-note', session.items.length), ''));
  for (const note of session.notes) picker.append(new Option(note.body.slice(0, 65) || note.quote, note.id));
  const list = el('div');
  body.append(picker, list);
  let writing = false;
  function show() {
    list.replaceChildren();
    for (const item of session.items) {
      if (picker.value && !item.notes.some(c => c.id === picker.value)) continue;
      const row = el('section', 'health-item');
      const actions = el('div', 'review-controls');
      function paint() {
        const state = el('strong', '', { text: msg('line', item.start + 1) + ' · ' + msg(item.status) });
        actions.replaceChildren(state);
        if (item.status !== 'reverted') actions.append(button(msg(item.status === 'accepted' ? 'reset' : 'accept'), () => {
          if (writing) return;
          item.status = item.status === 'accepted' ? 'pending' : 'accepted';
          paint();
        }));
        actions.append(button(msg(item.status === 'reverted' ? 'redo' : 'revert'), async () => {
          if (writing) return;
          writing = true;
          try { await reverse(view, session, item); paint(); }
          catch (e) { actions.append(el('span', 'review-warning', { text: String(e) })); }
          finally { writing = false; }
        }, 'danger'));
      }
      paint();
      row.append(actions);
      for (const note of item.notes) row.append(el('p', '', { text: [note.quote, note.body].filter(Boolean).join(' · ') }));
      row.append(comparison(item, session.after));
      list.append(row);
    }
    if (!list.childElementCount) list.append(el('p', '', { text: msg('ai-empty') }));
    requestAnimationFrame(() => renderMermaidBlocks(list.querySelectorAll('.mermaid-block'), appearance.theme, appearance.scheme).catch(fail));
  }
  picker.onchange = show;
  show();
  await choose({ kind: 'ai-review', title: msg('ai') + ' · ' + basename(session.after.path), wide: true,
    body, buttons: [closeButton()], cancel: 'close' });
}
