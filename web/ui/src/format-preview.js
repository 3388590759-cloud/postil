import { getLanguage, t as uiText } from './i18n.js';
import { debounce, el, extname, fmtInt, toast } from './util.js';
import { loadEditor } from './editor.js';

export function extraFormat(path) {
  const ext = extname(path);
  if (ext === 'csv' || ext === 'tsv') return 'table';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml') return 'tree';
  if (ext === 'html') return 'html';
  return null;
}

function button(text, click, cls = 'format-view-btn') {
  const node = el('button', cls, { type: 'button', text });
  node.addEventListener('click', click);
  return node;
}

function search(placeholder) {
  return el('input', 'format-view-search', { type: 'search', placeholder, 'aria-label': placeholder });
}

function showError(parent, view, message, line, col = 1) {
  parent.replaceChildren(el('p', 'format-view-error', { text: message }),
    button(uiText("format-preview.position-to-no") + line + uiText("format-preview.okay"), () => view.revealSource(line - 1, col - 1)));
}

const ROW = 28;
const BUFFER_ROWS = 8;
const delimiterNames = () => ({
  ',': uiText("format-preview.comma"), '\t': uiText("format-preview.tabs"),
  ';': uiText("format-preview.semicolon"), '|': uiText("format-preview.vertical-lines"),
});

class TablePreview {
  constructor(view) {
    this.view = view;
    this.root = el('div', 'format-view format-table');
    this.search = search(uiText("format-preview.filter-tables"));
    this.column = el('select', '', { 'aria-label': uiText("format-preview.filter-columns") });
    this.delimiterChoice = el('select', '', { 'aria-label': uiText("format-preview.separator"), title: uiText("format-preview.separator") });
    this.delimiterChoice.append(el('option', '', { value: '', text: uiText("format-preview.auto-separator") }));
    for (const [value, text] of Object.entries(delimiterNames())) {
      this.delimiterChoice.append(el('option', '', { value, text }));
    }
    this.headerChoice = el('input', '', { type: 'checkbox' });
    this.headerChoice.checked = true;
    const headerLabel = el('label', 'format-view-check');
    headerLabel.append(this.headerChoice, uiText("format-preview.first-line-header"));
    this.info = el('span', 'format-view-info', { role: 'status' });
    this.scroller = el('div', 'f10-grid-scroll', { tabindex: '0', 'aria-label': uiText("anchor.table") });
    this.grid = el('div', 'f10-grid', { role: 'table' });
    this.header = el('div', 'f10-grid-head f10-grid-row', { role: 'row' });
    this.body = el('div', 'f10-grid-body', { role: 'rowgroup' });
    this.slice = el('div', 'f10-grid-slice', { role: 'presentation' });
    this.error = el('div', 'format-view-error');
    this.error.hidden = true;
    this.body.append(this.slice);
    this.grid.append(this.header, this.body);
    this.scroller.append(this.grid);
    const bar = el('div', 'format-view-bar');
    bar.append(this.search, this.column, this.delimiterChoice, headerLabel, this.info);
    this.root.append(bar, this.scroller, this.error);
    this.worker = new Worker(new URL('./delimited_worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => this.receive(data);
    this.worker.onerror = () => this.failed(uiText("format-preview.the-table-resolution-process-cannot-be-run"));
    this.resize = new ResizeObserver(() => this.queueRows());
    this.resize.observe(this.scroller);
    this.scroller.addEventListener('scroll', () => this.queueRows(), { passive: true });
    this.filterSoon = debounce(() => this.filter(), 100);
    this.search.addEventListener('input', this.filterSoon);
    this.column.addEventListener('change', () => this.filter());
    for (const option of [this.delimiterChoice, this.headerChoice]) {
      option.addEventListener('change', () => {
        this.scroller.scrollTop = 0;
        this.parse();
      });
    }
    this.revision = this.seq = this.count = this.raf = 0;
    this.sort = -1;
  }

  update(text, path) {
    if (this.text === text && this.path === path) return;
    this.text = text;
    this.path = path;
    this.parse();
  }

  parse() {
    this.ready = false;
    this.info.textContent = uiText("format-preview.parsing");
    this.error.hidden = true;
    this.scroller.hidden = false;
    this.worker.postMessage({
      type: 'parse', revision: ++this.revision, text: this.text, locale: getLanguage(),
      preferred: extname(this.path) === 'tsv' ? '\t' : ',',
      delimiter: this.delimiterChoice.value, header: this.headerChoice.checked,
    });
  }

  receive(data) {
    if (data.revision !== this.revision) return;
    if (data.type === 'error') { this.failed(data.message, data.line); return; }
    if (data.type === 'parse') {
      this.ready = true;
      this.total = data.total;
      this.delimiter = data.delimiter;
      const column = this.column.value;
      this.column.replaceChildren(el('option', '', { value: '-1', text: uiText("format-preview.all-columns") }));
      this.columns = Array.from({ length: data.columns }, (_, i) => data.headers[i] || uiText("format-preview.columns") + (i + 1));
      this.grid.style.setProperty('--f10-columns', String(Math.max(1, data.columns)));
      this.grid.setAttribute('aria-colcount', data.columns);
      for (const [i, title] of this.columns.entries()) this.column.append(el('option', '', { value: i, text: title }));
      this.column.value = Number(column) < data.columns && column !== '' ? column : '-1';
      if (this.sort >= data.columns) this.sort = -1;
      this.header.replaceChildren(...this.columns.map((name, col) => {
        const cell = el('div', 'f10-grid-cell', { role: 'columnheader' });
        cell.append(button(name, () => {
          this.descending = this.sort === col ? !this.descending : false;
          this.sort = col;
          this.sortState();
          this.filter();
        }, 'f10-sort'));
        cell.firstChild.setAttribute('aria-label', name);
        cell.firstChild.title = name;
        return cell;
      }));
      this.sortState();
      this.filter(false);
      return;
    }
    if (data.seq !== this.seq) return;
    if (data.type === 'filter') {
      this.count = data.count;
      this.info.textContent = (this.count !== this.total ? fmtInt(this.count) + ' / ' : '') +
        fmtInt(this.total) + uiText("format-preview.rows-separator") + delimiterNames()[this.delimiter];
      this.grid.setAttribute('aria-rowcount', this.count + 1);
      this.body.style.height = this.count * ROW + 'px';
      this.slice.replaceChildren();
      this.range = null;
      this.paint();
    } else if (data.type === 'rows' && data.start === this.range?.[0]) {
      this.slice.style.transform = 'translateY(' + data.start * ROW + 'px)';
      this.slice.replaceChildren(...data.values.map((cells, row) => {
        const item = el('div', 'f10-grid-row', { role: 'row', 'aria-rowindex': data.start + row + 2 });
        for (let col = 0; col < this.columns.length; col++) {
          const text = cells[col] ?? '';
          item.append(el('div', 'f10-grid-cell', { role: 'cell', text, title: text }));
        }
        return item;
      }));
    }
  }

  failed(message, line) {
    this.ready = false;
    this.scroller.hidden = true;
    this.error.hidden = false;
    this.info.textContent = '';
    if (line) showError(this.error, this.view, message, line);
    else this.error.textContent = message;
  }

  sortState() {
    [...this.header.children].forEach((col, i) => {
      if (i === this.sort) col.setAttribute('aria-sort', this.descending ? 'descending' : 'ascending');
      else col.removeAttribute('aria-sort');
    });
  }

  filter(reset = true) {
    if (!this.ready) return;
    if (reset) this.scroller.scrollTop = 0;
    this.worker.postMessage({ type: 'filter', seq: ++this.seq, revision: this.revision,
      query: this.search.value.trim().toLowerCase(), column: Number(this.column.value),
      sort: this.sort, descending: this.descending });
  }

  queueRows() {
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); });
  }

  paint() {
    if (!this.ready || !this.scroller.clientHeight) return;
    const start = Math.max(0, Math.floor(this.scroller.scrollTop / ROW) - BUFFER_ROWS);
    const end = Math.min(this.count, start + Math.ceil(this.scroller.clientHeight / ROW) + BUFFER_ROWS * 2);
    if (this.range?.[0] === start && this.range[1] === end) return;
    this.range = [start, end];
    this.worker.postMessage({ type: 'rows', seq: this.seq, revision: this.revision, start, end });
  }

  dispose() {
    this.worker.terminate();
    this.resize.disconnect();
    this.filterSoon.cancel();
    cancelAnimationFrame(this.raf);
  }
}

class RawNumber {
  constructor(source) { this.source = source; }
}

const ALIAS_SEARCH_LIMIT = 50000;

function compound(value) {
  return value !== null && typeof value === 'object' && !(value instanceof RawNumber) && !(value instanceof Date);
}

function scalar(value) {
  if (value instanceof RawNumber) return value.source;
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function childPath(path, key, array) {
  if (array) return path + '[' + key + ']';
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return path + '.' + key;
  return path + '[' + JSON.stringify(key) + ']';
}

function treeEntries(value, path) {
  if (value instanceof Map || value instanceof Set) {
    const pairs = value instanceof Map ? value : Array.from(value, key => [key, null]);
    return Array.from(pairs, ([key, child], index) => typeof key === 'string'
      ? { key, path: childPath(path, key, false), value: child }
      : { key: window.PostilV.yamlKeyLabel(key), path: path + '[key#' + (index + 1) + ']', value: child });
  }
  const array = Array.isArray(value);
  return Object.entries(value).map(([key, child]) => ({ key, path: childPath(path, key, array), value: child }));
}

function hasAncestor(value, parent) {
  for (let p = parent; p; p = p.parent) {
    if (p.value === value) return true;
  }
  return false;
}

function pathContainsQuery(path, query) {
  const lower = path.toLowerCase();
  return query === lower || query.startsWith(lower + '.') || query.startsWith(lower + '[');
}

async function syntaxLocation(error, text) {
  if (error.linePos?.[0]) return [error.linePos[0].line, error.linePos[0].col];
  if (error.mark) return [error.mark.line + 1, error.mark.column + 1];
  const m = /\(line (\d+) column (\d+)\)/.exec(error.message);
  if (m) return [+m[1], +m[2]];
  // Some WebView versions omit the marker for malformed literals and unexpected EOF.
  let offset = text.length;
  if (!/end of (?:JSON|input)/i.test(error.message)) {
    const editor = await loadEditor();
    editor.json().language.parser.parse(text).iterate({ enter(node) {
      if (node.type.isError) offset = Math.min(offset, node.from);
    } });
  }
  const lines = text.slice(0, offset).split(/\r\n?|\n/);
  return [lines.length, lines.at(-1).length + 1];
}

class TreePreview {
  constructor(view) {
    this.view = view;
    this.root = el('div', 'format-view format-tree');
    this.search = search(uiText("format-preview.search-keyname-path-or-value"));
    this.info = el('span', 'format-view-info', { role: 'status' });
    this.body = el('div', 'f10-tree');
    this.open = new Set(['$']);
    this.valid = false;
    const bar = el('div', 'format-view-bar');
    bar.append(this.search, this.info);
    this.root.append(bar, this.body);
    this.searchSoon = debounce(() => this.render(), 130);
    this.search.addEventListener('input', this.searchSoon);
  }

  async update(text, path) {
    if (this.text === text && this.path === path) return;
    this.text = text;
    this.path = path;
    this.valid = false;
    try {
      if (extname(path) === 'json') {
        this.value = JSON.parse(text, (_, value, token) =>
          typeof value === 'number' && token?.source ? new RawNumber(token.source) : value);
      } else {
        const docs = window.PostilV.loadYamlDocuments(text);
        this.value = docs.length === 1 ? docs[0] : docs;
      }
      this.valid = true;
      this.render();
    } catch (error) {
      this.valid = false;
      this.info.textContent = uiText("format-preview.syntax-error");
      const [line, col] = await syntaxLocation(error, text).catch(() => [1, 1]);
      if (this.text === text && this.path === path && !this.valid) {
        showError(this.body, this.view, error.reason || error.message, line, col);
      }
    }
  }

  render() {
    if (!this.valid) return;
    const query = this.search.value.trim().toLowerCase();
    const matched = new Set();
    const branches = new Set();
    const root = { value: this.value, path: '$', key: '$', parent: null };
    let limited = false;
    if (query) {
      const visited = new WeakSet();
      let budget = ALIAS_SEARCH_LIMIT;
      const todo = [root];
      while (todo.length) {
        const node = todo.pop();
        const { value, path, key } = node;
        const branch = compound(value);
        if (key.toLowerCase().includes(query) || path.toLowerCase().includes(query) ||
          (!branch && scalar(value).toLowerCase().includes(query))) {
          matched.add(path);
          for (let p = node.parent; p && !branches.has(p.path); p = p.parent) branches.add(p.path);
        }
        if (!branch || hasAncestor(value, node.parent)) continue;
        if (visited.has(value) && budget === 0 && !pathContainsQuery(path, query)) {
          limited = true;
          continue;
        }
        let children = treeEntries(value, path);
        if (visited.has(value)) {
          if (children.length > budget) {
            limited = true;
            budget = 0;
            children = children.filter(child => pathContainsQuery(child.path, query));
          } else {
            budget -= children.length;
          }
        } else {
          visited.add(value);
        }
        for (const child of children.reverse()) {
          todo.push({ ...child, parent: node });
        }
      }
    }
    this.info.textContent = query ? fmtInt(matched.size) + uiText("format-preview.a-match") + (limited ? uiText("format-preview.some-aliases-are-not-expanded-and-complete") : '') : '';
    this.body.replaceChildren();
    if (query && !matched.size) return;
    this.body.append(this.node(root, !!query, matched, branches));
  }

  node(node, filtered, matches, branches) {
    const { value, key, path, parent } = node;
    const array = Array.isArray(value);
    const branch = compound(value);
    const cyclic = branch && hasAncestor(value, parent);
    const items = branch && !cyclic ? treeEntries(value, path) : null;
    const row = el(items?.length ? 'summary' : 'div', 'f10-tree-row' + (matches.has(path) ? ' f10-tree-match' : ''));
    row.append(el('span', 'f10-tree-key', { text: key }),
      el('span', items ? 'f10-tree-count' : 'f10-tree-value', {
        text: items ? (array ? '[' + items.length + ']' : '{' + items.length + '}') : cyclic ? uiText("format-preview.loop-reference") : scalar(value),
      }));
    const copy = button(uiText("filetree.copy-path"), e => {
      e.preventDefault();
      navigator.clipboard.writeText(path).then(() => toast(uiText("format-preview.copied-path")), () => toast(uiText("ai_setup.copy-failed"), { error: true }));
    });
    copy.title = path;
    row.append(copy);
    if (!items?.length) return row;
    const details = el('details', 'f10-tree-branch');
    details.append(row);
    const visible = filtered ? items.filter(child => matches.has(child.path) || branches.has(child.path)) : items;
    const add = () => {
      const list = el('div', 'f10-tree-children');
      let i = 0;
      const more = button(uiText("format-preview.show-more"), () => append());
      const append = () => {
        const end = Math.min(i + 200, visible.length);
        const part = document.createDocumentFragment();
        for (; i < end; i++) {
          part.append(this.node({ ...visible[i], parent: node }, filtered, matches, branches));
        }
        more.remove();
        list.append(part);
        if (i < visible.length) list.append(more);
      };
      append();
      details.append(list);
    };
    details.open = filtered ? branches.has(path) : this.open.has(path);
    if (details.open) add();
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1) add();
      if (!filtered) {
        if (details.open) this.open.add(path);
        else this.open.delete(path);
      }
    });
    return details;
  }

  dispose() { this.searchSoon.cancel(); }
}

let htmlSanitizer;
class HtmlPreview {
  constructor() {
    this.root = el('div', 'format-view format-html');
    this.frame = el('iframe', '', { title: uiText("format-preview.separate-html-preview"), sandbox: '', referrerpolicy: 'no-referrer' });
    this.root.append(this.frame);
  }

  update(text) {
    if (text === this.text) return;
    this.text = text;
    htmlSanitizer ??= window.PostilV.DOMPurify(window);
    const doc = htmlSanitizer.sanitize(text, {
      WHOLE_DOCUMENT: true, RETURN_DOM: true,
      USE_PROFILES: { html: true, svg: true, mathMl: true },
      FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'meta', 'base', 'link', 'form', 'template'],
      FORBID_ATTR: ['href', 'xlink:href', 'action', 'formaction', 'target', 'srcdoc', 'ping', 'autofocus'],
    });
    const head = doc.querySelector('head');
    const csp = el('meta', '', { 'http-equiv': 'Content-Security-Policy',
      content: "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" });
    head.prepend(csp);
    this.frame.srcdoc = '<!doctype html>' + doc.outerHTML;
  }

  dispose() { this.frame.remove(); }
}

export function createFormatPreview(type, view) {
  if (type === 'table') return new TablePreview(view);
  if (type === 'tree') return new TreePreview(view);
  return new HtmlPreview();
}
