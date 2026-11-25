// AI 跟随（F6-02）：静默自动重载时按“锚点块”保持阅读位置（不按像素、也不按原始行号）。
// - 阅读视图：重载前记下视口顶部处的最内层内容块（id / data-key / 指纹 / 正文片段 / 前后块上下文 / 距视口顶部的偏移）
//   以及紧邻的备用块和所属标题；morphdom 更新后按 唯一键 → 精确指纹（上下文消歧）→ 双字组相似度 → 备用块 → 所属标题 的顺序找回，
//   把该块放回原来的屏幕纵向位置。即使 AI 在视口上方插入或删除了大量段落、表格或图表，用户正在看的那一段也纹丝不动。
// - 源码视图：记下视口顶部行的文本和前后行上下文，替换文本后按内容找回同一行，避免顶部增删行造成跳动。
import { hash, visibleText } from './util.js';

const SKIP_TEXT = '.ln, .code-head, .katex-mathml, .callout-title .ct-en, .cmt-ins, .mermaid-svg, script, style';
const HEADING = 'h1, h2, h3, h4, h5, h6';
const FUZZY_MIN = 0.45;
const TEXT_MAX = 240;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function blockClass(el) {
  const cl = el.classList;
  if (cl.contains('mermaid-block')) return 'mermaid-block';
  if (cl.contains('code-block')) return 'code-block';
  if (cl.contains('math-block')) return 'math-block';
  if (cl.contains('front-matter')) return 'front-matter';
  return '';
}

function blockText(el) {
  if (el.classList.contains('mermaid-block')) {
    return norm(el.querySelector('.mermaid-src')?.textContent || '');
  }
  return norm(visibleText(el, SKIP_TEXT));
}

function blockFp(el, text) {
  if (el.classList.contains('mermaid-block')) return 'mm-' + (el.dataset.hash || hash(text));
  return hash(text);
}

/** 正文里所有最内层的 [data-line] 块（跳过包含子块的列表、引用、整张表，避免长列表/长表格内增删行时定位粗粒度） */
function leafBlocks(content) {
  const all = Array.from(content.querySelectorAll('[data-line]')).filter((e) => !e.closest('.mermaid-src'));
  const parents = new Set();
  for (const e of all) {
    const p = e.parentElement && e.parentElement.closest('[data-line]');
    if (p && content.contains(p)) parents.add(p);
  }
  return all.filter((e) => !parents.has(e));
}

function visibleLeaves(content) {
  const out = [];
  for (const el of leafBlocks(content)) {
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width && !el.getClientRects().length) continue;
    out.push({ el, r });
  }
  return out;
}

function headingAbove(content, el) {
  let last = null;
  for (const h of content.querySelectorAll(HEADING)) {
    if (h === el || (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) last = h;
    else break;
  }
  if (!last) return null;
  return {
    id: last.id || null,
    text: norm(visibleText(last, SKIP_TEXT)).slice(0, TEXT_MAX),
    line: Number(last.getAttribute('data-line')) || 0,
  };
}

function describe(items, idx, sr) {
  const { el, r } = items[idx];
  const tag = el.tagName;
  const cls = blockClass(el);
  const id = el.id || null;
  const key = el.getAttribute('data-key') || null;
  const text = blockText(el);
  const fp = blockFp(el, text);
  // 已经有唯一 key 或 id 时不必扫描前面的同类块
  let occ = 0;
  if (!key && !id) {
    for (let i = 0; i < idx; i++) {
      const o = items[i].el;
      if (o.tagName !== tag || blockClass(o) !== cls) continue;
      if (cls === 'mermaid-block') {
        if ('mm-' + (o.dataset.hash || '') === fp) occ++;
      } else if (blockFp(o, blockText(o)) === fp) {
        occ++;
      }
    }
  }
  return {
    tag,
    cls,
    id,
    key,
    fp,
    text: text.slice(0, TEXT_MAX),
    prevText: idx > 0 ? blockText(items[idx - 1].el).slice(0, 120) : '',
    nextText: idx + 1 < items.length ? blockText(items[idx + 1].el).slice(0, 120) : '',
    line: Number(el.getAttribute('data-line')) || 0,
    occ,
    offset: r.top - sr.top,
    height: r.height,
    ratio: r.height > 1 ? Math.max(0, Math.min(1, (sr.top - r.top) / r.height)) : 0,
  };
}

/** 双字组 Dice 相似度（兼顾中英文，适合检测被 AI 局部改写后的同一段落） */
function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bag = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    bag.set(g, (bag.get(g) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = bag.get(g);
    if (n) {
      inter++;
      if (n === 1) bag.delete(g); else bag.set(g, n - 1);
    }
  }
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

/** 捕获当前阅读视图视口顶部的锚点块（以及紧邻的备用块和所属标题） */
export function captureAnchor(view) {
  if (!view || !view.data || view.error || view.gated || !view.content.firstChild) return null;
  const scroller = view.read;
  const sr = scroller.getBoundingClientRect();
  if (!sr.height) return null;
  if (scroller.scrollTop <= 2) return { atTop: true, fallbackLine: 0 };
  const items = visibleLeaves(view.content);
  if (!items.length) return { atTop: false, primary: null, backups: [], heading: null, fallbackLine: view.currentLine() };
  let idx = items.findIndex(({ r }) => r.bottom > sr.top + 2);
  if (idx < 0) idx = items.length - 1;
  const primary = describe(items, idx, sr);
  const backups = [];
  for (const j of [idx + 1, idx + 2, idx - 1]) {
    if (j >= 0 && j < items.length) backups.push(describe(items, j, sr));
  }
  return {
    atTop: false,
    primary,
    backups,
    heading: headingAbove(view.content, items[idx].el),
    fallbackLine: view.currentLine(),
  };
}

/** 在新渲染的叶子块列表里查找与 item 对应的块 */
function findBlock(cands, item) {
  if (!item || !cands.length) return null;
  // 1. 唯一 key（Mermaid）或标题 id
  if (item.key) {
    const hit = cands.find((c) => c.key === item.key);
    if (hit) return hit;
  }
  if (item.id) {
    const hits = cands.filter((c) => c.id === item.id);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return pickBest(hits, cands, item);
  }
  // 2. 同类型 + 完全相同的指纹（重复块按前后文、出现序号、行号距离消歧）
  const exact = cands.filter((c) => c.tag === item.tag && c.cls === item.cls && c.fp === item.fp);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return pickBest(exact, cands, item);
  // 3. 锚点块本身被 AI 局部改写：同类型内按双字组相似度找最像的块
  if (item.text.length >= 6 && item.cls !== 'mermaid-block') {
    let best = null;
    let bestScore = FUZZY_MIN;
    for (const c of cands) {
      if (c.tag !== item.tag || c.cls !== item.cls) continue;
      if (!c.text || c.text.length < 4) continue;
      const sim = dice(item.text, c.text);
      if (sim < FUZZY_MIN) continue;
      // 相似度为主，上下文和行号距离做轻微加权打破平局
      let bonus = 0;
      if (item.prevText && c.prevText === item.prevText) bonus += 0.08;
      if (item.nextText && c.nextText === item.nextText) bonus += 0.08;
      const distPenalty = Math.min(0.05, Math.abs(c.line - item.line) / 2000);
      const score = sim + bonus - distPenalty;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (best) return best;
  }
  return null;
}

function pickBest(hits, cands, item) {
  let best = hits[0];
  let bestScore = -Infinity;
  for (let k = 0; k < hits.length; k++) {
    const c = hits[k];
    let score = 0;
    if (item.prevText && c.prevText === item.prevText) score += 4;
    if (item.nextText && c.nextText === item.nextText) score += 4;
    if (k === item.occ) score += 1.5;
    score -= Math.min(2, Math.abs(c.line - item.line) / 200);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/** 按捕获的锚点恢复阅读视图的滚动位置；返回是否命中了锚点块 */
export function restoreAnchor(view, anchor) {
  if (!view || !anchor) return false;
  if (anchor.atTop) {
    view.read.scrollTop = 0;
    return true;
  }
  const sr = view.read.getBoundingClientRect();
  if (!sr.height) return false;

  const placeEl = (el, item) => {
    const top = view.map.top(el);
    let target;
    if (item.offset >= 0) {
      target = top - item.offset;
    } else {
      const h = el.getBoundingClientRect().height;
      const past = -item.offset;
      const changed = item.height > 1 && Math.abs(h - item.height) > Math.max(40, item.height * 0.4);
      const inside = changed ? item.ratio * h : Math.min(past, Math.max(0, h - 1));
      target = top + inside;
    }
    view.read.scrollTop = Math.max(0, target);
    return true;
  };

  // 快路径：primary 有唯一的 data-key 或 id 时直接定位，大文档无需遍历全部块
  const p = anchor.primary;
  if (p && p.key) {
    const hit = view.content.querySelector(`[data-key="${CSS.escape(p.key)}"]`);
    if (hit && (hit.getBoundingClientRect().height || hit.getClientRects().length)) return placeEl(hit, p);
  }
  if (p && p.id) {
    const hits = view.content.querySelectorAll(`[id="${CSS.escape(p.id)}"]`);
    if (hits.length === 1 && (hits[0].getBoundingClientRect().height || hits[0].getClientRects().length)) return placeEl(hits[0], p);
  }

  const leaves = visibleLeaves(view.content);
  if (!leaves.length) return false;
  // 按需计算每块的规范化文字，避免在大文档上提前全量建 TreeWalker
  const textCache = new Array(leaves.length);
  const textAt = (i) => {
    if (i < 0 || i >= leaves.length) return '';
    if (textCache[i] === undefined) textCache[i] = blockText(leaves[i].el);
    return textCache[i];
  };
  const cands = leaves.map(({ el }, i) => ({
    i,
    el,
    tag: el.tagName,
    cls: blockClass(el),
    id: el.id || null,
    key: el.getAttribute('data-key') || null,
    line: Number(el.getAttribute('data-line')) || 0,
    get text() { return textAt(i).slice(0, TEXT_MAX); },
    get fp() { return blockFp(el, textAt(i)); },
    get prevText() { return i > 0 ? textAt(i - 1).slice(0, 120) : ''; },
    get nextText() { return i + 1 < leaves.length ? textAt(i + 1).slice(0, 120) : ''; },
  }));

  if (p) {
    const hit = findBlock(cands, p);
    if (hit) return placeEl(hit.el, p);
  }
  for (const b of anchor.backups || []) {
    const hit = findBlock(cands, b);
    if (hit) return placeEl(hit.el, b);
  }
  // 回退：按所属标题 + 相对行偏移
  if (anchor.heading) {
    const hs = Array.from(view.content.querySelectorAll(HEADING));
    const h = (anchor.heading.id && hs.find((x) => x.id === anchor.heading.id))
      || hs.find((x) => norm(visibleText(x, SKIP_TEXT)).slice(0, TEXT_MAX) === anchor.heading.text);
    if (h) {
      const hl = Number(h.getAttribute('data-line')) || 0;
      const delta = Math.max(0, (anchor.fallbackLine || 0) - anchor.heading.line);
      view.map.scrollToLine(hl + delta);
      return true;
    }
  }
  view.map.scrollToLine(anchor.fallbackLine || 0);
  return false;
}

/** 捕获源码编辑器视口顶部行的内容锚点 */
export function captureSourceAnchor(editor) {
  if (!editor || !editor.view) return null;
  if (editor.scrollTop <= 2) return { atTop: true };
  const top = editor.topLine();
  const line = Math.floor(top);
  const frac = Math.max(0, Math.min(0.999, top - line));
  const doc = editor.doc;
  const n = Math.max(1, Math.min(doc.lines, line + 1));
  return {
    atTop: false,
    line,
    frac,
    text: doc.line(n).text,
    prev: n > 1 ? doc.line(n - 1).text : null,
    next: n < doc.lines ? doc.line(n + 1).text : null,
  };
}

/** 按内容锚点恢复源码编辑器的滚动位置 */
export function restoreSourceAnchor(editor, anchor) {
  if (!editor || !editor.view || !anchor) return;
  if (anchor.atTop) {
    editor.scrollToLine(0, { settle: false });
    return;
  }
  const doc = editor.doc;
  const maxLines = doc.lines;
  // 超过 50,000 行时只搜原行号前后 4000 行，避免大日志线性扫太久
  const lo = maxLines > 50000 ? Math.max(1, anchor.line + 1 - 4000) : 1;
  const hi = maxLines > 50000 ? Math.min(maxLines, anchor.line + 1 + 4000) : maxLines;
  let best = -1;
  let bestScore = -Infinity;
  for (let n = lo; n <= hi; n++) {
    if (doc.line(n).text !== anchor.text) continue;
    let score = 0;
    if (anchor.prev !== null && n > 1 && doc.line(n - 1).text === anchor.prev) score += 3;
    if (anchor.next !== null && n < maxLines && doc.line(n + 1).text === anchor.next) score += 3;
    // 空行只靠上下文匹配，避免跳到任意空行
    if (!anchor.text && score === 0) continue;
    score -= Math.min(2, Math.abs(n - 1 - anchor.line) / 500);
    if (score > bestScore) {
      bestScore = score;
      best = n - 1;
    }
  }
  const target = best >= 0 ? best : Math.max(0, Math.min(maxLines - 1, anchor.line));
  editor.scrollToLine(target + anchor.frac, { settle: true });
}
