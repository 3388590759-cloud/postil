import { invoke } from './ipc.js';
import { basename, dirname, el, isUnder, pathKey, toast } from './util.js';
import { parseMarkdown, slugify, splitHref, toLocalPath } from './render.js';
import { documentAnchors } from './validation.js';
import { fileHref } from './wiki.js';
import { choose } from './dialog.js';
import { button, closeButton, linesOf, msg, readDisk, writeDisk } from './review-tools.js';

let undo;
const decoded = s => { try { return decodeURIComponent(s); } catch { return s; } };
const markdown = p => /\.(md|mdx|markdown|mkdn?|mdown)$/i.test(p);
const hasAnchor = (ids, id) => !id || !ids || ids.has(decoded(id)) || ids.has(decoded(id).split('#').map(slugify).join('#'));

// 只接受解析器实际识别的目标。在对应源码行内定位，保留原始转义、标题、别名和行尾。
// 同行有无法唯一匹配的同名片段时仅报告，不做猜测性替换。
function sourceLinks(doc, anchors) {
  const env = {}, tokens = parseMarkdown(doc.text, env);
  anchors.set(pathKey(doc.path), new Set(documentAnchors(tokens)));
  const lines = linesOf(doc.text), byLine = new Map(), links = [];
  function htmlLinks(html, line) {
    if (!/<(?:a|img)\s/i.test(html) || /^\s*<(?:pre|code|script|style)\b/i.test(html)) return;
    const clean = html.replace(/<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code>/gi, s => s.replace(/[^\n]/g, ' '));
    for (const m of clean.matchAll(/<(a|img)\b[^>]*?\s(href|src)\s*=\s*(["'])([^"'\r\n]+)\3/gi)) {
      const image = /^img$/i.test(m[1]);
      if (image !== /^src$/i.test(m[2]) || /^(?:[a-z]+:|\/\/)/i.test(m[4])) continue;
      const at = line + (clean.slice(0, m.index + m[0].length).match(/\n/g) || []).length;
      const source = lines[at] || '', raw = m[4], from = source.indexOf(raw);
      add(at, from === source.lastIndexOf(raw) ? from : -1, raw, false, image);
    }
  }
  for (const t of tokens) {
    if (t.type === 'html_block' && t.map) htmlLinks(t.content, t.map[0]);
    if (t.type !== 'inline') continue;
    for (const c of t.children || []) {
      if (c.type === 'html_inline') htmlLinks(c.content, c.meta?.sourceLine ?? t.map?.[0] ?? 0);
      const wiki = c.attrGet('data-wiki-link') ?? c.attrGet('data-wiki-embed');
      const image = c.type === 'image';
      if (!wiki && !image && c.type !== 'link_open') continue;
      const target = wiki || c.attrGet(image ? 'src' : 'href');
      if (!target || target.startsWith('//') || /^(?!file:|[a-z]:[\\/])[a-z][\w+.-]*:/i.test(target)) continue;
      const line = Number(c.attrGet('data-src-line') ?? c.meta?.sourceLine ?? t.map?.[0] ?? 0);
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push({ wiki: !!wiki, image, target });
    }
  }
  const definitions = new Set(Object.values(env.references || {}).map(r => decoded(r.href)));
  const usedDefinitions = new Set();
  function add(line, from, raw, wiki, image) {
    const { path: name, query, fragment } = splitHref(raw);
    links.push({ path: doc.path, hash: doc.hash, line, from, raw, wiki, image, name, query, fragment });
  }
  for (const [line, refs] of byLine) {
    const text = (lines[line] || '').replace(/(`+).*?\1|<!--.*?-->/g, m => ' '.repeat(m.length));
    const groups = new Map();
    for (const ref of refs) {
      const key = Number(ref.wiki) + decoded(ref.target);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ref);
    }
    for (const group of groups.values()) {
      const { wiki, image, target } = group[0];
      const hits = [];
      const re = wiki ? /\[\[\s*([^\]|\n]+?)(?=\s*(?:\||\]\]))/g :
        /\]\(\s*(?:<([^>\r\n]+)>|((?:\\.|[^\s()\\]|\([^()\r\n]*\))+))/g;
      for (const m of text.matchAll(re)) {
        const raw = m[1] || m[2];
        if (decoded(raw) === decoded(target)) hits.push([m.index + m[0].lastIndexOf(raw), raw]);
      }
      if (hits.length === group.length) hits.forEach(([at, raw], i) => add(line, at, raw, wiki, group[i].image));
      else if (!wiki && !hits.length && definitions.has(decoded(target))) usedDefinitions.add(decoded(target));
      else add(line, -1, target, wiki, image);
    }
  }
  if (usedDefinitions.size) {
    const literal = new Set();
    for (const t of tokens) if (t.map && ['code_block', 'fence', 'html_block'].includes(t.type)) {
      for (let i = t.map[0]; i < t.map[1]; i++) literal.add(i);
    }
    for (const [i, line] of lines.entries()) {
      if (literal.has(i)) continue;
      const m = /^ {0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
      const raw = m && (m[1] || m[2]);
      if (raw && usedDefinitions.has(decoded(raw))) add(i, m[0].lastIndexOf(raw), raw, false, false);
    }
  }
  return links;
}

export async function scanReferences(root, doc, rows, anchors) {
  const links = sourceLinks(doc, anchors);
  const names = [...new Set(links.filter(r => r.wiki && r.name).map(r => r.name))];
  const hits = names.length ? await invoke('wiki_resolve', { root, source: doc.path, names, search: true }) : {};
  for (const ref of links) {
    const hit = ref.wiki && hits[ref.name];
    let name = ref.name;
    if (ref.wiki && name && !markdown(name) && !/\.(png|jpe?g|gif|svg|webp|bmp|avif|ico)$/i.test(name)) name += '.md';
    ref.dest = !name ? doc.path : hit?.path || toLocalPath(name, dirname(doc.path));
    if (!ref.dest) continue;
    ref.key = pathKey(ref.dest);
    ref.missing = ref.wiki && !!name && !hit?.path;
    ref.image ||= !!hit?.image;
    rows.push(ref);
  }
}

function replace(ref, target, anchor) {
  let name = fileHref(target, ref.path);
  if (ref.wiki) name = decoded(name).replace(/^\.\//, '');
  else name = decoded(name).replace(/[\s%#?()[\]<>"'`]/g,
    c => c.charCodeAt(0) > 127 ? encodeURIComponent(c) : '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));
  if (!ref.name && pathKey(ref.path) === pathKey(target)) name = '';
  const hash = anchor ? (ref.wiki ? anchor : encodeURIComponent(anchor)) : ref.fragment;
  return name + ref.query + (hash ? '#' + hash : '');
}

async function commit(ctx, plans, isUndo = false) {
  const { mgr, root } = ctx;
  const checked = [];
  for (const p of plans) {
    const view = mgr.byPath(p.path)?.view;
    const doc = await readDisk(p.path, root, false, view?.tab.encoding);
    if (view?.dirty || view?.saving || doc.hash !== p.hash || doc.lossy || doc.readonly || mgr.workspace !== root) {
      throw Error(msg('changed') + ' · ' + p.path);
    }
    checked.push([p, doc]);
  }
  const saved = [];
  try {
    for (const [p, doc] of checked) {
      if (mgr.workspace !== root) throw Error(msg('recheck'));
      const hash = await writeDisk(doc, p.text, mgr.byPath(p.path)?.view);
      saved.push({ path: p.path, hash, text: doc.text });
    }
  } finally {
    // 中途有外部写入时，已完成部分仍能独立撤销。
    if (isUndo) undo.plans.splice(0, saved.length);
    else if (saved.length) undo = { root, plans: saved };
  }
  toast(msg('written', saved.length));
}

async function repair(ctx, matches, files, anchors) {
  const { name, mgr, root } = ctx;
  const first = matches[0], body = el('div', 'review-list');
  const target = el('select', '', { 'aria-label': msg('new-target') });
  target.append(new Option(msg('primary'), ''));
  for (const file of files) target.append(new Option(name(file), file));
  const candidates = files.filter(p => basename(p).toLowerCase() === basename(first.dest).toLowerCase());
  if (first.badAnchor) target.value = first.dest;
  else if (candidates.length === 1 && first.missing) target.value = candidates[0];
  const anchor = el('select', '', { 'aria-label': msg('anchor') });
  const status = el('p', 'review-warning', { role: 'status' });
  const list = el('div', 'review-plan');
  body.append(el('p', '', { text: msg('new-target') }), target, anchor, status, list, el('p', '', { text: msg('unchanged') }));
  const docs = new Map();
  for (const ref of matches) {
    if (docs.has(ref.path)) continue;
    const v = mgr.byPath(ref.path)?.view;
    const doc = await readDisk(ref.path, root, false, v?.tab.encoding);
    if (doc.hash !== ref.hash) throw Error(msg('recheck'));
    docs.set(ref.path, doc);
  }
  let plans = [];
  function preview() {
    plans = [];
    list.replaceChildren();
    status.textContent = '';
    if (!target.value) return;
    const ids = anchors.get(pathKey(target.value));
    for (const doc of docs.values()) {
      const lines = linesOf(doc.text), row = el('section', 'health-item');
      const tick = el('input', '', { type: 'checkbox' });
      const label = el('label');
      const dirty = mgr.byPath(doc.path)?.view?.dirty;
      tick.disabled = !!(dirty || doc.readonly || doc.lossy);
      tick.checked = !tick.disabled;
      label.append(tick, document.createTextNode(name(doc.path) + (dirty ? ' · ' + msg('dirty') : '')));
      row.append(label);
      const changes = matches.filter(r => r.path === doc.path).sort((a,b) => b.line - a.line || b.from - a.from);
      for (const r of changes) {
        const selectedAnchor = decoded(r.fragment) === decoded(first.fragment) ? anchor.value : '';
        const value = replace(r, target.value, selectedAnchor);
        if (value === r.raw) continue;
        if (r.from < 0 || lines[r.line].slice(r.from, r.from + r.raw.length) !== r.raw ||
            (r.wiki && (!ids && !/\.(png|jpe?g|gif|svg|webp|bmp|avif|ico)$/i.test(target.value) || /[#|\]]/.test(name(target.value))))) {
          status.textContent = msg('not-supported');
          tick.disabled = true;
          tick.checked = false;
          continue;
        }
        if (r.fragment && !hasAnchor(ids, selectedAnchor || r.fragment)) {
          status.textContent = msg('invalid-anchor');
          tick.disabled = true;
          tick.checked = false;
        }
        const line = lines[r.line];
        lines[r.line] = line.slice(0, r.from) + value + line.slice(r.from + r.raw.length);
        const change = el('pre');
        change.append(msg('line', r.line + 1) + '  ', el('del', '', { text: r.raw }), ' → ', el('ins', '', { text: value }));
        row.append(change);
      }
      if (row.childElementCount > 1) {
        list.append(row);
        plans.push({ tick, path: doc.path, hash: doc.hash, text: lines.join('') });
      }
    }
    if (!plans.length && !status.textContent) status.textContent = msg('no-repair');
  }
  target.onchange = () => {
    anchor.replaceChildren(new Option(msg('keep'), ''));
    const ids = anchors.get(pathKey(target.value));
    anchor.hidden = !first.fragment || !ids?.size;
    if (!anchor.hidden) for (const id of ids) anchor.append(new Option('#' + id, id));
    preview();
  };
  target.onchange();
  anchor.onchange = preview;
  const result = await choose({ kind: 'repair', title: msg('preview'), message: name(first.dest), body, wide: true,
    buttons: [closeButton(), { id: 'apply', label: msg('apply'), primary: true }], cancel: 'close' });
  if (result !== 'apply') return;
  const selected = plans.filter(p => p.tick.checked && !p.tick.disabled);
  if (!selected.length) throw Error(msg('no-repair'));
  const [current] = await invoke('workspace_files', { root });
  if (!current.includes(target.value)) throw Error(msg('recheck'));
  if (markdown(target.value)) {
    const doc = await readDisk(target.value, root);
    const ids = anchors.get(pathKey(target.value));
    if (!ids || JSON.stringify(documentAnchors(parseMarkdown(doc.text))) !== JSON.stringify([...ids])) throw Error(msg('recheck'));
  }
  await commit(ctx, selected);
}

export function referencePanel(ctx, rows, files, anchors) {
  const { body, select, name, root, open, openView } = ctx;
  const byPath = new Map(files.map(p => [pathKey(p), p]));
  for (const r of rows) {
    r.dest = byPath.get(r.key) || r.dest;
    r.missing ||= !byPath.has(r.key);
    r.badAnchor = !r.missing && !hasAnchor(anchors.get(r.key), r.fragment);
    r.state = !isUnder(r.dest, root) ? 'outside-ref' : r.missing || r.badAnchor ? 'broken' : 'good';
  }
  const state = select(['broken','good','outside-ref'].map(k => [k, msg(k)]), msg('all-links'));
  const type = select(['link','image','wiki','anchor'].map(k => [k, msg(k)]), msg('all-types'));
  body.append(el('p', '', { text: msg('refs-note') }));
  if (undo?.root === root && undo.plans.length) {
    body.append(button(msg('undo'), () => open(async () => {
      const choice = await choose({ title: msg('undo-title'), detail: undo.plans.map(p => name(p.path)).join('\n'),
        buttons: [closeButton(), { id: 'undo', label: msg('undo'), danger: true }], cancel: 'close' });
      if (choice === 'undo') await commit(ctx, undo.plans, true);
    }), 'danger'));
  }
  return (visible, list) => {
    for (const r of visible) {
      const types = [r.wiki ? 'wiki' : r.image ? 'image' : 'link'];
      if (r.image && r.wiki) types.push('image');
      if (r.fragment) types.push('anchor');
      if ((state.value && r.state !== state.value) || (type.value && !types.includes(type.value))) continue;
      const row = el('section', 'health-item');
      row.append(el('strong', r.state === 'good' ? '' : 'review-warning', { text: [msg(r.state), ...types.map(k => msg(k)), name(r.path), msg('line', r.line + 1)].join(' · ') }),
        el('pre', '', { text: r.raw }), button(msg('jump'), () => open(async mgr => (await openView(mgr, r.path)).revealSource(r.line))));
      if (r.from >= 0 && r.state !== 'outside-ref') row.append(button(msg('repair'), () => open(() => repair(ctx,
        rows.filter(x => x.key === r.key && (!r.badAnchor || decoded(x.fragment) === decoded(r.fragment))), files, anchors))));
      else if (r.from < 0) row.append(el('small', '', { text: msg('not-supported') }));
      list.append(row);
    }
  };
}
