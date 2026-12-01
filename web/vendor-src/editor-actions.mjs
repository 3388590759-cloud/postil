import { EditorSelection } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { eastAsianWidth } from 'get-east-asian-width';

// 只插入两侧的标记，选区中的原始换行继续由保存模块逐字保留。
function surround(range, before, after, placeholder = '') {
  const { from, to } = range;
  const fill = range.empty ? placeholder : '';
  const changes = range.empty ? { from, insert: before + fill + after }
    : [{ from, insert: before }, { from: to, insert: after }];
  const start = from + before.length;
  const end = to + before.length + fill.length;
  return { changes, range: EditorSelection.range(start, end) };
}

function insertLink(state, range) {
  if (range.empty) return surround(range, '[', '](https://)', '链接文字');
  const changes = [{ from: range.from, insert: '[' }];
  for (const match of state.sliceDoc(range.from, range.to).matchAll(/[[\]\\]/g)) {
    changes.push({ from: range.from + match.index, insert: '\\' });
  }
  const urlStart = range.to + changes.length + 2;
  changes.push({ from: range.to, insert: '](https://)' });
  return { changes, range: EditorSelection.range(urlStart, urlStart + 'https://'.length) };
}

function emphasis(state, range, marker) {
  const size = marker.length;
  function marked(from, to) {
    const left = state.sliceDoc(state.doc.lineAt(from).from, from).match(/\*+$/)?.[0].length || 0;
    const right = state.sliceDoc(to, state.doc.lineAt(to).to).match(/^\*+/)?.[0].length || 0;
    return size === 2 ? left >= 2 && right >= 2 : left % 2 && right % 2;
  }
  const spans = [];
  const source = state.sliceDoc(range.from, range.to);
  let offset = 0;
  for (const part of source.split(/(\n[^\S\n]*\n)/)) {
    const value = part.trim();
    if (value) {
      const from = range.from + offset + part.indexOf(value);
      spans.push({ from, to: from + value.length });
    }
    offset += part.length;
  }
  if (range.empty) spans.push({ from: range.from, to: range.to });
  if (!spans.length) return { range };
  // 多段格式化后选中包含标记的整个范围，下一次可整段切换回来。
  for (const span of spans) {
    if (spans.length > 1 && span.to - span.from > 2 * size &&
        state.sliceDoc(span.from, span.from + size) === marker && state.sliceDoc(span.to - size, span.to) === marker) {
      span.from += size;
      span.to -= size;
    }
    span.marked = marked(span.from, span.to);
  }
  const remove = spans.every(span => span.marked);
  const changes = [];
  let shift = 0, anchor, head;
  for (const span of spans) {
    const { from, to } = span;
    if (remove) {
      changes.push({ from: from - size, to: from }, { from: to, to: to + size });
      anchor ??= from + shift - size;
      head = to + shift - size;
      shift -= 2 * size;
    } else if (!span.marked) {
      changes.push({ from, insert: marker }, { from: to, insert: marker });
      anchor ??= from + shift + (spans.length === 1 ? size : 0);
      shift += 2 * size;
      head = to + shift - (spans.length === 1 ? size : 0);
    } else {
      anchor ??= from + shift - size;
      head = to + shift + size;
    }
  }
  return { changes, range: range.anchor > range.head ? EditorSelection.range(head, anchor) : EditorSelection.range(anchor, head) };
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
    const indent = (heading ? /^ {0,3}/ : /^\s*/).exec(line.text)[0].length;
    const mark = heading ? /^#{1,6}(?:[ \t]|$)/ : /^(?:[-+*]|\d+[.)])\s+/;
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
  const numbers = new Map();
  const promoted = new Map();
  const selected = new Set(items.map(item => item.mark.from));
  const shifts = new Map();
  function contentStart(line, depth) {
    let offset = 0;
    for (let i = 0; i < depth; i++) {
      const quote = /^ *> ?/.exec(line.text.slice(offset));
      if (!quote) break;
      offset += quote[0].length;
    }
    return offset;
  }
  function shiftLines(item, delta, skipFirst = false) {
    if (!delta) return;
    for (let n = item.line.number + Number(skipFirst); n <= state.doc.lineAt(item.node.to).number; n++) {
      const line = state.doc.line(n);
      const offset = contentStart(line, item.quoteDepth);
      if (offset < line.length) {
        const from = line.from + offset;
        shifts.set(from, (shifts.get(from) || 0) + delta);
      }
    }
  }
  function numberItem(item, number) {
    numbers.set(item.mark.from, { item, number });
  }
  let previous, newNumber;
  for (const item of items) {
    let sibling = item.node.prevSibling;
    while (sibling && sibling.name !== 'ListItem') sibling = sibling.prevSibling;
    const prev = listInfo(state, sibling);
    const parent = listInfo(state, item.node.parent?.parent);
    const grouped = !!prev && prev.mark.from === previous?.mark.from;
    if (!outdent && !prev) return true;
    const target = outdent ? (parent?.indent ?? 0)
      : (grouped ? previous.target : (prev?.body ?? item.body));
    const delta = target - item.indent;
    if (outdent ? delta >= 0 : delta <= 0) return false;
    shiftLines(item, delta);
    if (/^\d/.test(item.marker)) {
      if (outdent && parent && /^\d/.test(parent.marker)) {
        const count = (promoted.get(parent.mark.from) || 0) + 1;
        promoted.set(parent.mark.from, count);
        newNumber = (numbers.get(parent.mark.from)?.number ?? parseInt(parent.marker, 10)) + count;
        let next = newNumber;
        for (let node = parent.node.nextSibling; node; node = node.nextSibling) {
          const outer = listInfo(state, node);
          if (outer) numberItem(outer, ++next);
        }
      } else if (grouped) newNumber++;
      else newNumber = 1;
      numberItem(item, newNumber);
      if (outdent && parent) {
        // 保留源码顺序：后续同层项成为提升项的子项。子列表须以 1 开始才可打断段落。
        const childList = item.node.lastChild;
        const lastChild = childList?.name === 'OrderedList' ? listInfo(state, childList.lastChild) : null;
        let childNumber = lastChild ? parseInt(lastChild.marker, 10) : 0;
        const body = target + String(newNumber).length + 1 + item.body - item.indent - item.marker.length;
        for (let node = item.node.nextSibling; node; node = node.nextSibling) {
          const child = listInfo(state, node);
          if (!child) continue;
          if (selected.has(child.mark.from)) break;
          shiftLines(child, body - child.indent);
          numberItem(child, ++childNumber);
        }
      }
    }
    previous = { ...item, target };
  }
  for (const { item, number } of numbers.values()) {
    const marker = String(number) + item.marker.at(-1);
    if (marker === item.marker) continue;
    changes.push({ from: item.mark.from, to: item.mark.to, insert: marker });
    const growth = marker.length - item.marker.length;
    if (!selected.has(item.mark.from)) shiftLines(item, growth, true);
    else if (growth > 0) {
      // 提升到两位序号时，原有子列表要达到新的正文起始列。已有额外缩进可以抵扣。
      const body = item.mark.from - item.line.from - contentStart(item.line, item.quoteDepth) + item.body - item.indent;
      let extra = growth;
      for (let n = item.line.number + 1; n <= state.doc.lineAt(item.node.to).number; n++) {
        const line = state.doc.line(n);
        const indent = /^( *)\S/.exec(line.text.slice(contentStart(line, item.quoteDepth)));
        if (indent && indent[1].length >= body) extra = Math.min(extra, indent[1].length - body);
      }
      shiftLines(item, growth - extra, true);
    }
  }
  for (const [from, delta] of shifts) {
    const available = /^ */.exec(state.sliceDoc(from, state.doc.lineAt(from).to))[0].length;
    if (delta > 0) changes.push({ from, insert: ' '.repeat(delta) });
    if (delta < 0) changes.push({ from, to: from + Math.min(-delta, available) });
  }
  changes.sort((a, b) => a.from - b.from || (a.to ?? a.from) - (b.to ?? b.from));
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
    // 与阅读器 markdown-it 的 escapedSplit 一致，同时原样保留单元格源码。
    if (line[i] === '|' && line[i - 1] !== '\\') { parts.push(line.slice(start, i).trim()); start = i + 1; }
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
    if (action === 'bold' || action === 'italic') return emphasis(state, range, action === 'bold' ? '**' : '*');
    if (action === 'link') return insertLink(state, range);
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
