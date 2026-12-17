import { invoke } from './ipc.js';
import { answerDialog, choose } from './dialog.js';
import { el, sleep, toast } from './util.js';
import { KINDS, PRIORITIES } from './comments.js';
import { msg, button, closeButton, readDisk } from './review-tools.js';
import { scanReferences, referencePanel } from './references.js';

function selector(items, label) {
  const node = el('select', '', { 'aria-label': label });
  node.append(new Option(label, ''));
  for (const [value, name] of items) node.append(new Option(name, value));
  return node;
}

async function openView(mgr, path) {
  mgr.openFile(path);
  for (let i = 0; i < 160; i++) {
    const view = mgr.byPath(path)?.view;
    if (view?.error) break;
    if (view?.data && view.cmts.loaded && view.visible()) return view;
    await sleep(50);
  }
  throw Error(msg('not-open'));
}

async function openNote(mgr, { path, comment }, recover) {
  const v = await openView(mgr, path), cm = v.cmts;
  if (v.tab.mode === 'source') v.setMode('read');
  if (v.stale || v.editTimer || v.refreshSoon.pending()) v.update();
  cm.relocate();
  const current = cm.byId(comment.id);
  if (!current || JSON.stringify(current.anchor) !== JSON.stringify(comment.anchor)) throw Error(msg('recheck'));
  cm.activate(comment.id, { focus: true });
  if (!recover || cm.loc.has(comment.id)) return;
  const index = cm.index(), version = v.text(), quote = current.anchor?.quote || '';
  const body = el('div', 'review-list');
  const search = el('input', 'dlg-input', { type: 'search', placeholder: msg('search'), 'aria-label': msg('search') });
  const list = el('div', 'review-candidates');
  body.append(el('strong', '', { text: msg('quote') }), el('blockquote', '', { text: quote }),
    el('p', '', { text: msg('candidate') }), search, list);
  const pairs = new Set(Array.from(quote.slice(0, 256), (_, i) => quote.slice(i, i + 2)));
  const candidates = [];
  for (const match of index.text.matchAll(/[^\n]+/g)) {
    const text = match[0].trim();
    if (!text) continue;
    const pos = match.index + match[0].indexOf(text), line = (index.lineAt(pos)?.line ?? 0) + 1;
    const overlap = [...pairs].filter(s => text.includes(s)).length;
    const distance = Math.abs(line - (current.anchor?.line || 1));
    candidates.push({ text, line, pos, score: overlap / Math.max(1, pairs.size) + 0.2 / (1 + distance) });
  }
  candidates.sort((a, b) => b.score - a.score);
  let selected;
  function draw() {
    list.replaceChildren();
    selected = null;
    const filter = search.value.toLowerCase().trim();
    for (const c of candidates.filter(c => c.text.toLowerCase().includes(filter)).slice(0, 24)) {
      const row = el('label');
      const radio = el('input', '', { type: 'radio', name: 'candidate' });
      radio.onchange = () => { selected = c; };
      row.append(radio, el('span', '', { text: msg('line', c.line) + ' · ' + c.text }));
      list.append(row);
    }
    if (!list.childElementCount) list.append(el('p', '', { text: msg('no-items') }));
  }
  search.oninput = draw;
  draw();
  const action = await choose({ title: msg('find'), kind: 'rebind', wide: true, body, cancel: 'close',
    buttons: [closeButton(), { id: 'bind', label: msg('bind'), primary: true }] });
  if (action !== 'bind') return;
  if (v.disposed || !v.visible() || version !== v.text() || cm.index() !== index || cm.byId(current.id) !== current) throw Error(msg('recheck'));
  if (!selected) throw Error(msg('no-location'));
  const result = cm.anchorForRange(index.range(selected.pos, selected.pos + selected.text.length));
  if (!result?.anchor) throw Error(result?.error || msg('no-location'));
  if (await cm.reanchor(current.id, result.anchor, 'range')) {
    cm.relocate();
    cm.activate(current.id);
    toast(msg('bound'));
  }
}

async function collectNotes(doc, view, notes) {
  const comments = view?.cmts.loaded ? view.cmts.list : doc.comments;
  if (!comments.length) return;
  const lines = view?.cmts.loaded ? await view.cmts.currentLines(comments, true) :
    await invoke('comment_source_lines', { path: doc.path, text: doc.text, comments });
  for (const comment of comments) {
    const open = comment.status !== 'resolved';
    const line = lines[comment.id], flags = new Set([open ? 'open' : 'resolved']);
    if (open && comment.priority === 'must') flags.add('must');
    if (open && comment.kind === 'question' && (comment.thread?.length || 0) <= 1) flags.add('answer');
    if (comment.scope !== 'document' && !line) flags.add('lost');
    notes.push({ path: doc.path, comment, flags, line, dirty: view?.dirty });
  }
}

function notePanel(ctx, notes) {
  const { select, name, open } = ctx;
  const states = ['open', 'must', 'answer', 'lost', 'resolved'];
  const count = key => notes.filter(n => n.flags.has(key)).length;
  const status = select(states.map(k => [k, msg(k) + ' ' + count(k)]), msg('all-status'));
  status.value = 'open';
  const priority = select(Object.entries(PRIORITIES), msg('all-prio'));
  return (rows, list) => {
    for (const note of rows) {
      const { comment: c, path, flags, line } = note;
      if ((status.value && !flags.has(status.value)) || (priority.value && c.priority !== priority.value)) continue;
      const row = el('section', 'health-item');
      const head = el('div', 'review-controls');
      const label = [name(path), line && msg('line', line), PRIORITIES[c.priority], KINDS[c.kind],
        ...[...flags].filter(f => f !== 'must').map(k => msg(k)), note.dirty && msg('dirty')].filter(Boolean).join(' · ');
      head.append(button(msg('jump'), () => open(mgr => openNote(mgr, note, false))));
      if (flags.has('lost')) head.append(button(msg('find'), () => open(mgr => openNote(mgr, note, true)), 'primary'));
      row.append(el('strong', '', { text: label }), el('p', '', { text: c.thread?.[0]?.body || '' }));
      if (c.anchor?.quote) row.append(el('blockquote', '', { text: c.anchor.quote }));
      row.append(head);
      list.append(row);
    }
  };
}

export async function showWorkspace(mgr, kind) {
  const root = mgr.workspace;
  if (!root) return toast(msg('need-root'));
  const body = el('div', 'review-list');
  const progress = el('p', '', { role: 'status', text: msg('scanning', 0, '…') });
  body.append(progress);
  const dialog = choose({ title: msg(kind), kind, body, wide: true, message: root, buttons: [closeButton()], cancel: 'close' });
  let closed = false, action;
  const open = run => { action = run; answerDialog('open'); };
  const name = path => path.slice(root.replace(/[\\/]+$/, '').length + 1);
  const scan = async () => {
    const [files, problems] = await invoke('workspace_files', { root });
    const todo = kind === 'todos';
    const docs = files.filter(path => /\.(md|mdx|markdown|mkdn?|mdown)$/i.test(path) ||
      (todo && /\.(mmd|mermaid|dot|gv|csv|tsv|json|ya?ml|log|txt|html)$/i.test(path)));
    const rows = [], anchors = new Map();
    for (const [i, path] of docs.entries()) {
      if (closed) return;
      if (mgr.workspace !== root) throw Error(msg('recheck'));
      progress.textContent = msg('scanning', i + 1, docs.length);
      try {
        const view = mgr.byPath(path)?.view;
        const doc = await readDisk(path, root, todo, view?.tab.encoding);
        if (todo) await collectNotes(doc, view, rows);
        else await scanReferences(root, doc, rows, anchors);
      } catch (e) { problems.push(name(path) + ' · ' + String(e)); }
    }
    if (closed) return;
    if (problems.length) {
      const errors = el('details', 'review-warning');
      errors.append(el('summary', '', { text: msg('problems', problems.length) }), el('pre', '', { text: problems.join('\n') }));
      body.append(errors);
    }
    const controls = el('div', 'review-controls'), list = el('div', 'review-rows');
    function select(items, label) {
      const field = selector(items, label);
      field.onchange = draw;
      controls.append(field);
      return field;
    }
    const file = select([...new Set(rows.map(r => r.path))].map(p => [p, name(p)]), msg('all-files'));
    const ctx = { mgr, name, body, select, root, open, openView };
    body.append(controls);
    const panel = todo ? notePanel(ctx, rows) : referencePanel(ctx, rows, files, anchors);
    function draw() {
      list.replaceChildren();
      panel(rows.filter(r => !file.value || r.path === file.value), list);
      progress.textContent = msg('scanning', docs.length, docs.length) + ' · ' + msg('total', list.childElementCount);
      if (!list.childElementCount) list.append(el('p', '', { text: msg('no-items') }));
    }
    body.append(list);
    draw();
  };
  scan().catch(e => { progress.textContent = String(e); });
  const result = await dialog;
  closed = true;
  if (result === 'open' && action && mgr.workspace === root) await action(mgr);
}
