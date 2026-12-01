import { EditorSelection } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { eastAsianWidth } from 'get-east-asian-width';

// 只插入两侧的标记，选区中的原始换行继续由保存模块逐字保留。
function surround(range, before, after, placeholder = '', selectTail = false) {
  const { from, to } = range;
  const fill = range.empty ? placeholder : '';
  const changes = range.empty ? { from, insert: before + fill + after }
    : [{ from, insert: before }, { from: to, insert: after }];
  const start = from + before.length;
  const end = to + before.length + fill.length;
  const selection = selectTail && !range.empty
    ? EditorSelection.range(end + 2, end + after.length - 1)
    : EditorSelection.range(start, end);
  return { changes, range: selection };
}

function prefixLines(view, heading) {
  const { state } = view;
  const lines = new Set();
  for (const r of state.selection.ranges) {
    const last = state.doc.lineAt(Math.max(r.from, r.to - 1)).number;
    for (let i = state.doc.lineAt(r.from).number; i <= last; i++) lines.add(i);
  }
  const changes = [];
  for (const n of lines) {
    const line = state.doc.line(n);
    const indent = /^\s*/.exec(line.text)[0].length;
    const mark = heading ? /^#{1,6}(?:\s+|$)/ : /^(?:[-+*]|\d+[.)])\s+/;
    const old = mark.exec(line.text.slice(indent))?.[0] || '';
    const insert = heading ? (old === heading ? '' : heading) : (old ? '' : '- ');
    changes.push({ from: line.from + indent, to: line.from + indent + old.length, insert });
  }
  view.dispatch({ changes, userEvent: 'input.format', scrollIntoView: true });
}

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Markdown 列表的下一层从父项正文开始。两位序号的“10. ”占四列。
// 行级操作同时移动该项的后续段落和子列表，引用前缀保留在原位。
function listInfo(state, node) {
  const mark = node?.getChild('ListMark');
  if (!mark) return null;
  const line = state.doc.lineAt(mark.from);
  const prefix = state.sliceDoc(line.from, mark.from);
  const indent = / *$/.exec(prefix)[0].length;
  const marker = state.sliceDoc(mark.from, mark.to);
  const gap = /^ */.exec(state.sliceDoc(mark.to, line.to))[0].length;
  const quoteDepth = (prefix.match(/>/g) || []).length;
  return { node, mark, line, marker, indent, quoteDepth, body: indent + marker.length + (gap > 0 && gap <= 4 ? gap : 1) };
}

export function indentList(view, outdent) {
  const { state } = view;
  if (state.readOnly) return false;
  const items = [];
  let lastLine = 0;
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(Math.max(range.from, range.to - 1)).number;
    const tree = ensureSyntaxTree(state, state.doc.line(last).to, 50);
    for (let n = Math.max(first, lastLine + 1); n <= last; n++) {
      const line = state.doc.line(n);
      const prefix = /^(?: *> ?)* */.exec(line.text)[0];
      let node = tree?.resolveInner(line.from + prefix.length + (line.length > prefix.length ? 1 : 0), -1);
      while (node && node.name !== 'ListItem') node = node.parent;
      const item = listInfo(state, node);
      if (!item || item.line.number !== n) return false;
      items.push(item);
      lastLine = state.doc.lineAt(node.to).number;
      n = lastLine;
    }
  }
  if (!items.length) return false;
  const changes = [];
  let previous, newNumber;
  for (const item of items) {
    let sibling = item.node.prevSibling;
    while (sibling && sibling.name !== 'ListItem') sibling = sibling.prevSibling;
    const prev = listInfo(state, sibling);
    const parent = listInfo(state, item.node.parent?.parent);
    const grouped = !!prev && prev.mark.from === previous?.mark.from;
    const target = outdent ? (parent?.indent ?? 0)
      : (grouped ? previous.target : (prev?.body ?? item.body));
    const delta = target - item.indent;
    if (outdent ? delta >= 0 : delta <= 0) return false;
    const last = state.doc.lineAt(item.node.to).number;
    for (let n = item.line.number; n <= last; n++) {
      const line = state.doc.line(n);
      let offset = 0;
      for (let depth = 0; depth < item.quoteDepth; depth++) {
        const quote = /^ *> ?/.exec(line.text.slice(offset));
        if (!quote) break;
        offset += quote[0].length;
      }
      const from = line.from + offset;
      if (from === line.to) continue;
      const available = /^ */.exec(line.text.slice(offset))[0].length;
      changes.push(delta > 0 ? { from, insert: ' '.repeat(delta) } : { from, to: from + Math.min(-delta, available) });
    }
    if (/^\d/.test(item.marker)) {
      if (grouped) newNumber++;
      else if (outdent && parent && /^\d/.test(parent.marker)) newNumber = parseInt(parent.marker, 10) + 1;
      else newNumber = 1;
      const marker = String(newNumber) + item.marker.at(-1);
      if (marker !== item.marker) changes.push({ from: item.mark.from, to: item.mark.to, insert: marker });
    }
    previous = { ...item, target };
  }
  changes.sort((a, b) => a.from - b.from);
  view.dispatch({ changes, userEvent: 'input.indent', scrollIntoView: true });
  return true;
}

function columns(text) {
  let width = 0;
  for (const { segment } of segments.segment(text)) {
    if (/^\p{Mark}+$/u.test(segment)) continue;
    width += /[\p{Emoji_Presentation}\uFE0F]/u.test(segment) ? 2 : eastAsianWidth(segment.codePointAt(0));
  }
  return width;
}

function cells(line) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue; }
    if (line[i] === '|') { parts.push(line.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(line.slice(start).trim());
  if (start && parts[0] === '') parts.shift();
  if (start && parts.at(-1) === '') parts.pop();
  return parts;
}

function formatTable(view) {
  const { state } = view;
  const pos = state.selection.main.head;
  const tree = ensureSyntaxTree(state, state.doc.lineAt(pos).to, 100);
  let table;
  for (const side of [1, -1]) {
    for (let node = tree?.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Table') { table = node; break; }
    }
    if (table) break;
  }
  if (!table) return false;
  const rows = [];
  for (let node = table.firstChild; node; node = node.nextSibling) {
    if (['TableHeader', 'TableDelimiter', 'TableRow'].includes(node.name)) {
      rows.push({ from: node.from, to: node.to, cells: cells(state.sliceDoc(node.from, node.to)) });
    }
  }
  const alignment = rows[1]?.cells;
  if (!alignment?.length || alignment.some(c => !/^:?-+:?$/.test(c))) return false;
  const widths = alignment.map(c => 3 + Number(c.startsWith(':')) + Number(c.endsWith(':')));
  for (const row of rows) {
    if (row === rows[1]) continue;
    row.cells.forEach((c, i) => { widths[i] = Math.max(widths[i] || 0, columns(c)); });
  }
  const changes = [];
  rows.forEach((row, index) => {
    // 保留超出表头列数的单元格及其原有语义。
    const count = Math.max(row.cells.length, alignment.length);
    const padded = [];
    for (let i = 0; i < count; i++) {
      const c = row.cells[i] || '';
      if (index === 1) {
        const left = c.startsWith(':') ? ':' : '', right = c.endsWith(':') ? ':' : '';
        padded.push(left + '-'.repeat(widths[i] - left.length - right.length) + right);
      } else padded.push(c + ' '.repeat(widths[i] - columns(c)));
    }
    const insert = '| ' + padded.join(' | ') + ' |';
    if (insert !== state.sliceDoc(row.from, row.to)) changes.push({ from: row.from, to: row.to, insert });
  });
  if (changes.length) view.dispatch({ changes, userEvent: 'input.format' });
  return true;
}

export function markdownAction(view, action) {
  const { state } = view;
  if (state.readOnly) return false;
  if (action === 'formatTable') return formatTable(view);
  if (/^h[1-6]$/.test(action) || action === 'list') {
    prefixLines(view, action === 'list' ? '' : '#'.repeat(Number(action[1])) + ' ');
    return true;
  }
  view.dispatch(state.changeByRange(range => {
    if (action === 'bold' || action === 'italic') {
      const marker = action === 'bold' ? '**' : '*';
      const left = state.sliceDoc(state.doc.lineAt(range.from).from, range.from).match(/\*+$/)?.[0].length || 0;
      const right = state.sliceDoc(range.to, state.doc.lineAt(range.to).to).match(/^\*+/)?.[0].length || 0;
      const remove = action === 'bold' ? left >= 2 && right >= 2 : left % 2 && right % 2;
      if (remove) {
        const n = marker.length;
        return { changes: [{ from: range.from - n, to: range.from }, { from: range.to, to: range.to + n }],
          range: EditorSelection.range(range.anchor - n, range.head - n) };
      }
      return surround(range, marker, marker);
    }
    if (action === 'link') return surround(range, '[', '](https://)', '链接文字', true);
    const line = state.doc.lineAt(range.from);
    const lead = range.from === line.from ? '' : '\n';
    const tail = range.to === state.doc.lineAt(range.to).to ? '' : '\n';
    if (action === 'table') {
      // 表格插到选区之前，保留原文。
      const insert = lead + '| 列名 | 列名 |\n| --- | --- |\n| 内容 | 内容 |\n';
      const start = range.from + lead.length + 2;
      return { changes: { from: range.from, insert }, range: EditorSelection.range(start, start + 2) };
    }
    const mermaid = action === 'mermaid';
    const ticks = state.sliceDoc(range.from, range.to).match(/\x60+/g) || [];
    const fence = '\x60'.repeat(ticks.reduce((n, run) => Math.max(n, run.length + 1), 3));
    return surround(range, lead + fence + (mermaid ? 'mermaid\n' : '\n'), '\n' + fence + tail,
      mermaid ? 'flowchart LR\n  A --> B' : '');
  }), { userEvent: 'input.format', scrollIntoView: true });
  return true;
}
