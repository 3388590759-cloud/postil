// 工作区双链与文档嵌入。每次渲染单独解析，过期的异步结果不再写入视图。
import { t as uiText } from './i18n.js';
import { invoke, fileSrc } from './ipc.js';
import { basename, dirname, pathKey } from './util.js';
import { documentAnchor, renderMarkdown, splitHash, splitHref, toLocalPath } from './render.js';
import { settings } from './settings.js';

const selector = '[data-wiki-link], [data-wiki-embed]';
const heading = 'h1,h2,h3,h4,h5,h6';
const refOf = node => node.dataset.wikiLink ?? node.dataset.wikiEmbed;
const linkSources = new WeakMap();
const foldKeys = new WeakMap();
const maxExpandedChars = 16 * 1024 * 1024;

export function rememberWikiFolds(view) {
  if (!view.wikiFolds) return;
  for (const d of view.content.querySelectorAll('.wiki-note details')) {
    const key = foldKeys.get(d);
    if (key) view.wikiFolds.set(key, { open: d.open, initial: d.dataset.default });
  }
}

function restoreFolds(fragment, instance, view) {
  const counts = new Map();
  for (const d of fragment.querySelectorAll('details')) {
    const title = JSON.stringify([d.parentElement?.dataset.callout, d.querySelector(':scope > summary')?.textContent]);
    const n = counts.get(title) || 0;
    counts.set(title, n + 1);
    const key = JSON.stringify([instance, title, n]);
    foldKeys.set(d, key);
    const old = view.wikiFolds.get(key);
    if (old && old.initial === d.dataset.default) d.open = old.open;
  }
}

export function fileHref(path, host) {
  const target = path.replace(/\\/g, '/').split('/');
  const base = dirname(host).replace(/\\/g, '/').split('/');
  let i = 0;
  while (i < base.length && i < target.length && base[i].toLowerCase() === target[i].toLowerCase()) i++;
  // 同盘（UNC 为同共享）就写相对地址。随文档目录一起分发的 HTML 可以继续打开相邻文件。
  if (i && (!path.startsWith('\\\\') || i >= 4)) {
    return './' + '../'.repeat(base.length - i) + target.slice(i).map(encodeURIComponent).join('/');
  }
  return encodeURI(path.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

// HTML 使用克隆的正文，PDF 使用实际打印区域，导出结束后需恢复原属性。
export function exportDocumentLinks(content, source, output, pdf = false, attachments = null) {
  const undo = [];
  let relativeLinkId;
  function set(node, name, value) {
    const before = node.getAttribute(name);
    if (before === value) return;
    if (pdf) undo.push(() => {
      if (node.getAttribute(name) !== value) return;
      if (before === null) node.removeAttribute(name);
      else node.setAttribute(name, before);
    });
    node.setAttribute(name, value);
  }
  for (const link of content.querySelectorAll('a[href]')) {
    if (link.closest('svg') || link.classList.contains('wiki-missing')) continue;
    const { path: p, query, fragment } = splitHref(link.getAttribute('href'));
    if (p.startsWith('//') || (!p && !link.hasAttribute('data-wiki-link'))) continue;
    const path = p ? toLocalPath(p, dirname(source)) : source;
    if (!path) continue;
    if (!query && fragment && pathKey(path) === pathKey(source)) {
      let raw = fragment;
      try { raw = decodeURIComponent(fragment); } catch { /* 原文 */ }
      const target = documentAnchor(content, raw);
      if (target) {
        if (!target.id) set(target, 'id', 'postil-anchor-' + crypto.randomUUID());
        set(link, 'href', '#' + encodeURIComponent(target.id));
        continue;
      }
    }
    if (p) {
      let href = fileHref(path, output || source);
      if (attachments) {
        const key = pathKey(path);
        if (key === pathKey(source)) href = './index.html';
        else {
          if (!attachments.has(key)) attachments.set(key, { path, index: attachments.size + 1 });
          href = './files/' + attachments.get(key).index + '-' + encodeURIComponent(basename(attachments.get(key).path));
        }
      }
      if (/^[a-z]:\//i.test(href)) href = 'file:///' + href;
      else if (href.startsWith('//')) href = 'file:' + href;
      else if (pdf && href.startsWith('./')) {
        // WebView2 会把相对链接补成 tauri.localhost，使用一次性的协议前缀保留相对路径。
        relativeLinkId ??= crypto.randomUUID();
        href = 'postil-' + relativeLinkId + ':' + href;
      }
      set(link, 'href', href + query + (fragment ? '#' + fragment : ''));
    }
  }
  return { relativeLinkId, restore: () => undo.forEach(fn => fn()) };
}

function fragmentOf(dom, part) {
  if (!part) return dom;
  const target = documentAnchor(dom, part);
  if (!target) throw new Error(uiText("wiki.snippet-not-found") + part);
  if (part.startsWith('^') || !target.matches(heading)) {
    const block = document.createDocumentFragment();
    block.append(target);
    return block;
  }
  const range = document.createRange();
  range.selectNodeContents(dom);
  range.setStartBefore(target);
  for (const next of dom.querySelectorAll(heading)) {
    if ((target.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) && next.tagName <= target.tagName) {
      range.setEndBefore(next);
      break;
    }
  }
  return range.cloneContents();
}

// 外部文档的锚点及源码行号属于被引用的文件。它的标题不进入宿主大纲，普通相对链接仍从原目录打开。
function localize(fragment, path, host) {
  // 独立命名同一 SVG 内的定义及引用，重复嵌入也不会与宿主串色。
  for (const svg of fragment.querySelectorAll('svg')) {
    if (svg.parentElement?.closest('svg')) continue;
    const ids = new Map();
    for (const el of [svg, ...svg.querySelectorAll('[id]')]) {
      if (el.id) ids.set(el.id, 'postil-svg-' + crypto.randomUUID());
    }
    if (!ids.size) continue;
    for (const el of [svg, ...svg.querySelectorAll('*')]) {
      if (el.id) el.id = ids.get(el.id);
      for (const attr of el.attributes) {
        if (attr.localName === 'href' && attr.value.startsWith('#') && ids.has(attr.value.slice(1))) {
          attr.value = '#' + ids.get(attr.value.slice(1));
        } else if (attr.value.includes('url(')) {
          attr.value = attr.value.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g,
            (url, quote, id) => ids.has(id) ? 'url(#' + ids.get(id) + ')' : url);
        } else if (['aria-labelledby', 'aria-describedby'].includes(attr.name)) {
          attr.value = attr.value.split(/\s+/).map(id => ids.get(id) || id).join(' ');
        }
      }
    }
  }
  for (const link of fragment.querySelectorAll('a[href]:not([data-wiki-link])')) {
    if (link.closest('svg')) continue;
    const href = link.getAttribute('href');
    const { path: p, query, fragment: h } = splitHref(href);
    const local = p ? toLocalPath(p, dirname(path)) : path;
    if (local) link.setAttribute('href', fileHref(local, host) + query + (h ? '#' + h : ''));
  }
  for (const h of fragment.querySelectorAll(heading)) {
    const el = document.createElement('div');
    el.className = 'wiki-heading';
    el.setAttribute('role', 'heading');
    el.setAttribute('aria-level', h.tagName[1]);
    el.append(...h.childNodes);
    h.replaceWith(el);
  }
  for (const el of fragment.querySelectorAll('[id],[name],[data-line],[data-src-line],[data-key],[data-act],[data-welcome-act]')) {
    if (!el.closest('svg')) el.removeAttribute('id');
    for (const attr of ['name', 'data-line', 'data-line-end', 'data-src-line', 'data-key', 'data-act', 'data-welcome-act']) el.removeAttribute(attr);
  }
}

function problem(node, message) {
  node.title = message;
  if (node.hasAttribute('data-wiki-link')) {
    node.classList.add('wiki-missing');
  } else {
    node.classList.add('wiki-error');
    node.textContent = refOf(node) + '（' + message + '）';
  }
}

// 目标可能在阅读期间才被创建、重命名或变得重名。点击时再按当前工作区核实一次。
export async function wikiDestination(view, node) {
  const context = linkSources.get(node);
  if (!context) throw new Error(node.title || uiText("wiki.could-not-parse-the-double-chain"));
  const [name, part] = splitHash(refOf(node));
  const hit = name ? (await invoke('wiki_resolve', { ...context, names: [name] }))[name] : { path: context.source };
  if (!hit?.path) throw new Error(hit?.error || uiText("wiki.file-not-found"));
  const anchor = part ? '#' + encodeURIComponent(part) : '';
  return anchor && pathKey(hit.path) === pathKey(view.tab.path) ? anchor : fileHref(hit.path, view.tab.path) + anchor;
}

export async function populateWiki(view, sequence, snapshotOnly = false) {
  const source = view.tab.path, workspace = view.hooks.workspace();
  const root = workspace || dirname(source).replace(/^([a-z]:)$/i, '$1\\');
  const current = () => !view.disposed && sequence === view.renderSeq;
  const reads = new Map(), watchRefs = new Map();
  const lookups = new Map();
  // 分屏编辑会重绘宿主。暂停期间沿用已显示的引用快照，手动重载可显式清除。
  const previous = view.wikiSnapshot;
  const paused = settings.follow?.autoReload === false && previous?.source === source &&
    previous.root === root && previous.workspace === workspace ? previous : null;
  view.wikiFolds ??= new Map();
  let expanded = 0, expandedChars = 0;
  const hostText = view.text();
  async function populate(parent, path, ancestors, instance) {
    const nodes = [...parent.querySelectorAll(selector)];
    if (!nodes.length || !current()) return;
    const context = { root, source: path, search: !!workspace };
    for (const node of nodes) if (node.hasAttribute('data-wiki-link')) linkSources.set(node, context);
    const names = [...new Set(nodes.map(n => splitHash(refOf(n))[0]).filter(Boolean))];
    let targets;
    try {
      const args = { ...context, names };
      const group = JSON.stringify(args);
      if (names.length && !lookups.has(group)) {
        const result = paused?.lookups.get(group) || await invoke('wiki_lookup', args);
        if (paused && !paused.lookups.has(group)) {
          for (const old of paused.lookups.values()) {
            if (old.args.source !== path) continue;
            for (const name of names) if (Object.hasOwn(old.targets, name)) result.targets[name] = old.targets[name];
          }
        }
        lookups.set(group, { args, ...result });
      }
      targets = lookups.get(group)?.targets || {};
      if (!current()) return;
      // 先让后端确认新增依赖已登记，再读取首次快照。
      view.wikiPaths ??= new Set();
      let added = false;
      for (const node of nodes.filter(n => n.hasAttribute('data-wiki-embed'))) {
        const hit = targets[splitHash(refOf(node))[0]];
        if (hit?.path && pathKey(hit.path) !== pathKey(source) && !view.wikiPaths.has(hit.path)) {
          view.wikiPaths.add(hit.path);
          added = true;
        }
      }
      if (added) {
        await view.hooks.watchEmbeds();
        const images = names.filter(n => targets[n]?.image);
        if (images.length) Object.assign(targets, await invoke('wiki_resolve', { ...context, names: images }));
      }
    } catch (error) {
      if (current()) nodes.forEach(n => problem(n, String(error)));
      return;
    }
    const occurrences = new Map();
    for (const node of nodes) {
      if (!current()) return;
      const [name, part] = splitHash(refOf(node));
      const watchKey = JSON.stringify([root, path, name]);
      const hit = name ? targets[name] : { path };
      if (!hit?.path) {
        problem(node, hit?.error || uiText("wiki.file-not-found"));
        // 已显示的文件被外部删除后，继续监听它重新出现。
        if (view.wikiRefs?.has(watchKey)) watchRefs.set(watchKey, view.wikiRefs.get(watchKey));
        continue;
      }
      const href = fileHref(hit.path, source) + (part ? '#' + encodeURIComponent(part) : '');
      if (node.hasAttribute('data-wiki-link')) {
        node.setAttribute('href', part && pathKey(hit.path) === pathKey(source) ? '#' + encodeURIComponent(part) : href);
        node.title = refOf(node);
        continue;
      }
      if (hit.image) {
        watchRefs.set(watchKey, hit.path);
        const img = document.createElement('img');
        const alias = node.dataset.wikiAlias || '';
        const size = /^([1-9]\d{0,4})(?:x([1-9]\d{0,4}))?$/i.exec(alias);
        if (size) {
          img.width = Number(size[1]);
          if (size[2]) { img.height = Number(size[2]); img.style.aspectRatio = size[1] + ' / ' + size[2]; }
        }
        img.alt = size || !alias ? basename(hit.path) : alias;
        const src = fileSrc(hit.path) + '?v=' + hit.revision;
        if (view.hooks.authorizeImages) {
          await view.hooks.authorizeImages([src]);
          if (!current()) return;
        }
        img.src = src;
        if (node.dataset.srcLine) img.dataset.srcLine = node.dataset.srcLine;
        node.replaceChildren(img);
        continue;
      }
      const key = pathKey(hit.path);
      const identity = key + '#' + part;
      if (ancestors.has(identity)) { problem(node, uiText("wiki.loop-dock")); continue; }
      if (ancestors.size > 8 || ++expanded > 128) { problem(node, uiText("wiki.number-of-embedded-layers-or-quantities-above")); continue; }
      try {
        if (expandedChars > maxExpandedChars) throw new Error(uiText("wiki.the-total-content-embedded-exceeds-the-maximum"));
        let text;
        if (key === pathKey(source)) text = hostText;
        else {
          watchRefs.set(watchKey, hit.path);
          if (!reads.has(key)) reads.set(key, paused?.reads.get(key) || invoke('wiki_read', { root, path: hit.path }));
          text = await reads.get(key);
        }
        if (!current()) return;
        expandedChars += text.length;
        if (expandedChars > maxExpandedChars) throw new Error(uiText("wiki.the-total-content-embedded-exceeds-the-maximum"));
        const fragment = fragmentOf(renderMarkdown(text, dirname(hit.path), true), part);
        localize(fragment, hit.path, source);
        if (view.hooks.authorizeImages) {
          await view.hooks.authorizeImages([...fragment.querySelectorAll('img[src]')].map(img => img.getAttribute('src')));
          if (!current()) return;
        }
        const chain = new Set(ancestors).add(identity);
        const count = occurrences.get(identity) || 0;
        occurrences.set(identity, count + 1);
        const child = [...instance, [identity, count]];
        restoreFolds(fragment, child, view);
        await populate(fragment, hit.path, chain, child);
        if (!current()) return;
        node.classList.add('wiki-note');
        node.replaceChildren(fragment);
      } catch (error) {
        if (current()) problem(node, error.message || String(error));
      }
    }
  }
  await populate(view.content, source, new Set([pathKey(source) + '#']), [pathKey(source)]);
  if (!current()) return;
  if (snapshotOnly) return;
  view.wikiRefs = watchRefs;
  view.wikiSnapshot = { source, root, workspace, lookups, reads };
  view.wikiPaths = new Set(watchRefs.values());
  const liveFolds = new Set([...view.content.querySelectorAll('.wiki-note details')].map(d => foldKeys.get(d)));
  for (const key of view.wikiFolds.keys()) if (!liveFolds.has(key)) view.wikiFolds.delete(key);
  view.hooks.changed(view, false);
  // 只对正在阅读的文档核对目录时间，变化时才重新解析名称。一次只运行一轮。
  async function checkNames() {
    if (!current()) return;
    try {
      if (view.visible() && settings.follow?.autoReload !== false) {
        const known = Object.assign({}, ...Array.from(lookups.values(), group => group.directories));
        const changed = await invoke('wiki_changed_dirs', { root, known });
        for (const lookup of lookups.values()) {
          if (!current() || settings.follow?.autoReload === false) break;
          if (!changed.some(dir => Object.hasOwn(lookup.directories, dir))) continue;
          const next = await invoke('wiki_lookup', lookup.args);
          if (!current() || settings.follow?.autoReload === false) break;
          if (lookup.args.names.some(n => next.targets[n]?.path !== lookup.targets[n]?.path ||
              next.targets[n]?.error !== lookup.targets[n]?.error)) {
            view.update();
            return;
          }
          lookup.directories = next.directories;
        }
      }
    } catch { /* 目录暂时离线，下轮继续检查 */ }
    if (current()) view.wikiTimer = setTimeout(checkNames, 1500);
  }
  if (lookups.size) view.wikiTimer = setTimeout(checkNames, 1500);
  view.map.invalidate();
  view.markLayout();
  view.watchDiagrams();
  view.computeStats();
  view.cmts.rendered();
  view.hooks.rendered(view);
  if (view.visible() && !view.userTouched && view.tab.mode !== 'source') view.map.scrollToLine(view.targetLine);
}
