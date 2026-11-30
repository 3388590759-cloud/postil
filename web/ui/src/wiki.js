// 工作区双链与文档嵌入。每次渲染单独解析，过期的异步结果不再写入视图。
import { invoke, fileSrc } from './ipc.js';
import { basename, dirname, pathKey } from './util.js';
import { documentAnchor, renderMarkdown, splitHash, toLocalPath } from './render.js';

const selector = '[data-wiki-link], [data-wiki-embed]';
const heading = 'h1,h2,h3,h4,h5,h6';
const refOf = node => node.dataset.wikiLink ?? node.dataset.wikiEmbed;
const linkSources = new WeakMap();
function fileHref(path, host) {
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

function fragmentOf(dom, part) {
  if (!part) return dom;
  const target = documentAnchor(dom, part);
  if (!target) throw new Error('找不到片段 ' + part);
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
  for (const link of fragment.querySelectorAll('a[href]:not([data-wiki-link])')) {
    const href = link.getAttribute('href');
    const [p, h] = splitHash(href);
    const local = p ? toLocalPath(p, dirname(path)) : path;
    if (local) link.setAttribute('href', fileHref(local, host) + (h ? '#' + h : ''));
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
    for (const attr of ['id', 'name', 'data-line', 'data-line-end', 'data-src-line', 'data-key', 'data-act', 'data-welcome-act']) el.removeAttribute(attr);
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
  if (!context) throw new Error(node.title || '无法解析双链');
  const [name, part] = splitHash(refOf(node));
  const hit = name ? (await invoke('wiki_resolve', { ...context, names: [name] }))[name] : { path: context.source };
  if (!hit?.path) throw new Error(hit?.error || '文件不存在');
  const anchor = part ? '#' + encodeURIComponent(part) : '';
  return anchor && pathKey(hit.path) === pathKey(view.tab.path) ? anchor : fileHref(hit.path, view.tab.path) + anchor;
}

export async function populateWiki(view, sequence) {
  const source = view.tab.path, workspace = view.hooks.workspace();
  const root = workspace || dirname(source).replace(/^([a-z]:)$/i, '$1\\');
  const current = () => !view.disposed && sequence === view.renderSeq;
  const reads = new Map(), watchRefs = new Map();
  let expanded = 0, expandedChars = 0;
  const hostText = view.text();
  async function populate(parent, path, ancestors) {
    const nodes = [...parent.querySelectorAll(selector)];
    if (!nodes.length || !current()) return;
    const context = { root, source: path, search: !!workspace };
    for (const node of nodes) if (node.hasAttribute('data-wiki-link')) linkSources.set(node, context);
    const names = [...new Set(nodes.map(n => splitHash(refOf(n))[0]).filter(Boolean))];
    let targets;
    try {
      targets = names.length ? await invoke('wiki_resolve', { ...context, names }) : {};
    } catch (error) {
      if (current()) nodes.forEach(n => problem(n, String(error)));
      return;
    }
    for (const node of nodes) {
      if (!current()) return;
      const [name, part] = splitHash(refOf(node));
      const watchKey = JSON.stringify([root, path, name]);
      const hit = name ? targets[name] : { path };
      if (!hit?.path) {
        problem(node, hit?.error || '文件不存在');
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
        img.src = fileSrc(hit.path) + '?v=' + hit.revision;
        if (node.dataset.srcLine) img.dataset.srcLine = node.dataset.srcLine;
        node.replaceChildren(img);
        continue;
      }
      const key = pathKey(hit.path);
      const identity = key + '#' + part;
      if (ancestors.has(identity)) { problem(node, '循环嵌入'); continue; }
      if (ancestors.size > 8 || ++expanded > 128) { problem(node, '嵌入层数或数量超过上限'); continue; }
      try {
        let text;
        if (key === pathKey(source)) text = hostText;
        else {
          watchRefs.set(watchKey, hit.path);
          if (!reads.has(key)) reads.set(key, invoke('wiki_read', { root, path: hit.path }));
          text = await reads.get(key);
        }
        if (!current()) return;
        expandedChars += text.length;
        if (expandedChars > 16 * 1024 * 1024) throw new Error('嵌入内容总量超过上限，请直接打开阅读');
        const fragment = fragmentOf(renderMarkdown(text, dirname(hit.path), true), part);
        localize(fragment, hit.path, source);
        const chain = new Set(ancestors).add(identity);
        await populate(fragment, hit.path, chain);
        if (!current()) return;
        node.classList.add('wiki-note');
        node.replaceChildren(fragment);
      } catch (error) {
        if (current()) problem(node, error.message || String(error));
      }
    }
  }
  await populate(view.content, source, new Set([pathKey(source) + '#']));
  if (!current()) return;
  view.wikiRefs = watchRefs;
  view.wikiPaths = new Set(watchRefs.values());
  view.hooks.changed(view, false);
  view.map.invalidate();
  view.markLayout();
  view.watchDiagrams();
  view.computeStats();
  view.cmts.rendered();
  view.hooks.rendered(view);
  if (view.visible() && !view.userTouched && view.tab.mode !== 'source') view.map.scrollToLine(view.targetLine);
}
