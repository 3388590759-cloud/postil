// AI 跟随（F6-02）：静默自动重载时按“锚点块”保持阅读位置（不按像素、也不按原始行号）。
// - 阅读视图：重载前记下视口顶部处的最内层内容块（data-key / 指纹 / 正文片段 / 前后块上下文 / 距视口顶部的偏移，
//   落在代码块内部时还有是第几行代码）以及紧邻的备用块和所属标题。
//   找回时先按新旧全文的公共前后缀换算行号（lineShift）：外部改动通常只有一处，改动范围以外的块直接按新行号取，
//   不用遍历全部正文块；落在改动范围内时再按 唯一键 → 精确指纹（上下文消歧）→ 双字组相似度 → 备用块 → 所属标题 的顺序找回，
//   把该块放回原来的屏幕纵向位置。标题和脚注的 id 按出现次序编号、前面增删同名标题后会变，不作为匹配依据。
// - 源码视图：记下视口顶部行的文本和前后行上下文，替换文本后按内容找回同一行（顶行被改写时按上下两行），避免顶部增删行造成跳动。
import { hash, visibleText } from './util.js';

const SKIP_TEXT = '.ln, .code-head, .katex-mathml, .callout-title .ct-en, .cmt-ins, .mermaid-svg, script, style';
const HEADING = 'h1, h2, h3, h4, h5, h6';
const FUZZY_MIN = 0.45;
const TEXT_MAX = 240;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** s[from, to) 里的换行个数 */
function countNl(s, from = 0, to = s.length) {
  let n = 0;
  for (let i = s.indexOf('\n', from); i >= 0 && i < to; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

/**
 * 新旧全文按整行比较公共前缀和后缀：旧文第 [0, head) 行与新文同号的行相同，旧文第 tail 行起与新文第 tail + delta 行起相同，
 * 两者之间是改动范围。外部改动通常只有一处，范围以外的行号可以直接换算。按 \n 计行，CRLF 与渲染时的行号一致
 */
export function lineShift(a, b) {
  a = String(a ?? '');
  b = String(b ?? '');
  if (a === b) return { head: Infinity, tail: Infinity, delta: 0 };
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  let j = 0;
  while (j < n - i && a.charCodeAt(a.length - 1 - j) === b.charCodeAt(b.length - 1 - j)) j++;
  // 整行落在公共前缀里才算相同；旧文整篇是新文的开头、且新文在这里换行时，旧文最后一行也相同
  let head = countNl(a, 0, i);
  if (i === a.length && (i === b.length || b.charCodeAt(i) === 10)) head++;
  // 公共后缀里第一个换行之后的行，连同它前面的换行都落在后缀里，才算完整相同；
  // 旧文整篇落在后缀里、新文在它前面换行时，从第 0 行起都相同
  const s = a.length - j;
  let tail;
  if (s === 0 && (j === b.length || b.charCodeAt(b.length - j - 1) === 10)) tail = 0;
  else {
    const p = a.indexOf('\n', s);
    tail = p < 0 ? Infinity : countNl(a, 0, p) + 1;
  }
  return { head, tail, delta: countNl(b) - countNl(a) };
}

/** 旧文第 line 行在新文里的行号；落在改动范围内时返回 -1 */
export function mapLine(s, line) {
  if (!s || !(line >= 0)) return -1;
  if (line < s.head) return line;
  if (line >= s.tail) return line + s.delta;
  return -1;
}

/** 非 Markdown 文件整篇包一层代码围栏渲染（render.js renderDocument）：data-line 比文档行号多 1 */
const fenceOffset = (view) => (view.data && view.data.kind !== 'markdown' ? 1 : 0);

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

/** 视口顶部落在代码块内部（块顶在视口上方）：是第几行代码、在这一行里的比例。代码块不换行、行高固定 */
function codeLineAt(el, sr) {
  const pre = el.querySelector('pre');
  if (!pre) return null;
  const cs = getComputedStyle(pre);
  const lh = parseFloat(cs.lineHeight);
  const y = sr.top - pre.getBoundingClientRect().top - (parseFloat(cs.paddingTop) || 0);
  if (!(lh > 0) || y < 0) return null;
  return { idx: Math.floor(y / lh), frac: (y % lh) / lh };
}

/**
 * fo：data-line 与文档行号之差（fenceOffset）。light：块在改动范围之外、恢复时按行号直接取，
 * 不扫描前面的同类块算出现序号、也不取前后文（几千行的表格里这两步最费时）
 */
function describe(items, idx, sr, fo = 0, light = false) {
  const { el, r } = items[idx];
  const tag = el.tagName;
  const cls = blockClass(el);
  const key = el.getAttribute('data-key') || null;
  const line = Number(el.getAttribute('data-line')) || 0;
  const code = cls === 'code-block' && r.top < sr.top ? codeLineAt(el, sr) : null;
  // 视口顶部那一行的文档行号：代码块内部是那一行代码，否则是块的起始行
  const docLine = code ? line - fo + 1 + code.idx : line - fo;
  const base = { tag, cls, key, line, docLine, code, offset: r.top - sr.top, height: r.height,
    ratio: r.height > 1 ? Math.max(0, Math.min(1, (sr.top - r.top) / r.height)) : 0 };
  if (light) return base;
  const text = blockText(el);
  const fp = blockFp(el, text);
  // 已经有唯一 key 时不必扫描前面的同类块
  let occ = 0;
  if (!key) {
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
    ...base,
    fp,
    text: text.slice(0, TEXT_MAX),
    prevText: idx > 0 ? blockText(items[idx - 1].el).slice(0, 120) : '',
    nextText: idx + 1 < items.length ? blockText(items[idx + 1].el).slice(0, 120) : '',
    occ,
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

// 表格批量改值时，公共前后缀之间仍可能有几千个位置不变的行。
// 只有首列唯一、原位置不变且其余改动也都是同结构的表格行，才省去整表指纹比对。
function stableTableRow(before, after, line) {
  const a = before.split(/\r\n?|\n/), b = after.split(/\r\n?|\n/);
  const row = /^\|[\p{L}\p{N} |]*\|$/u;
  const key = a[line]?.match(/^\|([^|]+)\|/)?.[0];
  if (!key || !key.slice(1, -1).trim() || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (i !== line && (a[i].startsWith(key) || b[i].startsWith(key))) return false;
    if (a[i] === b[i]) continue;
    if (!row.test(a[i]) || !row.test(b[i])) return false;
    const old = a[i].split('|'), next = b[i].split('|');
    if (old.length !== next.length || old[1] !== next[1]) return false;
  }
  return true;
}

/**
 * 捕获当前阅读视图视口顶部的锚点块（以及紧邻的备用块和所属标题）。
 * next：即将载入的新全文（外部重载时传入）。视口顶部那一行不在改动范围内时只记必要字段（slim），恢复时按行号换算直接取块；
 * 不传时（切走标签）完整捕获并记下当时的全文 base，恢复时再按那时的全文换算
 */
export function captureAnchor(view, next = null) {
  if (!view || !view.data || view.error || view.gated || !view.content.firstChild) return null;
  const scroller = view.read;
  const sr = scroller.getBoundingClientRect();
  if (!sr.height) return null;
  if (scroller.scrollTop <= 2) return { atTop: true, fallbackLine: 0 };
  const fo = fenceOffset(view);
  const base = view.data.text;
  const items = visibleLeaves(view.content);
  if (!items.length) return { atTop: false, primary: null, backups: [], heading: null, fallbackLine: view.currentLine(), base, fo };
  let idx = items.findIndex(({ r }) => r.bottom > sr.top + 2);
  if (idx < 0) idx = items.length - 1;
  const shift = next == null ? null : lineShift(base, next);
  if (shift) {
    const p = describe(items, idx, sr, fo, true);
    if (p.tag === 'TR' && !shift.delta && mapLine(shift, p.docLine) < 0 && stableTableRow(base, next, p.docLine)) {
      return { atTop: false, primary: p, fallbackLine: p.line, shift: { head: Infinity }, fo, slim: true };
    }
    if (mapLine(shift, p.docLine) >= 0) return { atTop: false, primary: p, backups: [], heading: null, fallbackLine: view.currentLine(), shift, fo, slim: true };
  }
  const primary = describe(items, idx, sr, fo);
  const backups = [];
  for (const j of [idx + 1, idx + 2, idx - 1]) {
    if (j >= 0 && j < items.length) backups.push(describe(items, j, sr, fo));
  }
  return {
    atTop: false,
    primary,
    backups,
    heading: headingAbove(view.content, items[idx].el),
    fallbackLine: view.currentLine(),
    base,
    shift,
    fo,
  };
}

/** 在新渲染的叶子块列表里查找与 item 对应的块 */
function findBlock(cands, item) {
  if (!item || !cands.length) return null;
  // 1. Mermaid 的 key（源码哈希 + 第几次出现）。标题、脚注的 id 按出现次序编号，前面增删同名标题后会指向另一个，不用
  if (item.key) {
    const hit = cands.find((c) => c.key === item.key);
    if (hit) return hit;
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

/** 视口顶部原本是代码块里的某一行（at 为它在新文里的 data-line 坐标）：放回新代码块里的同一行 */
function placeCode(view, p, at) {
  const blk = view.map.elementForLine(at)?.closest('.code-block');
  if (!blk || !view.content.contains(blk)) return false;
  const start = Number(blk.getAttribute('data-line'));
  const end = Number(blk.getAttribute('data-line-end'));
  const pre = blk.querySelector('pre');
  if (!pre) return false;
  const cs = getComputedStyle(pre);
  const lh = parseFloat(cs.lineHeight);
  const i = at - start - 1;
  if (!(lh > 0) || i < 0 || (end > start && at >= end)) return false;
  view.read.scrollTop = Math.max(0, view.map.top(pre) + (parseFloat(cs.paddingTop) || 0) + (i + p.code.frac) * lh);
  return true;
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

  const p = anchor.primary;
  const fo = anchor.fo || 0;
  // 1. 行号换算：锚点在改动范围之外时直接按新行号取块（大文档无需遍历全部块）。放在 key 之前：Mermaid 的 key 也含出现次序
  let sh = anchor.shift;
  if (!sh && anchor.base != null && view.data) sh = anchor.shift = lineShift(anchor.base, view.data.text);
  const at = p && sh ? mapLine(sh, p.docLine) : -1;
  if (at >= 0) {
    if (p.code) {
      if (placeCode(view, p, at + fo)) return true;
    } else {
      // 新行号上同类型的叶子块：指纹不同只说明块的后半段改了，起始行仍是原来那一行
      for (const e of view.content.querySelectorAll(`[data-line="${at + fo}"]`)) {
        if (e.tagName !== p.tag || blockClass(e) !== p.cls || e.closest('.mermaid-src') || e.querySelector('[data-line]')) continue;
        if (e.getBoundingClientRect().height || e.getClientRects().length) return placeEl(e, p);
      }
      if (anchor.slim) {
        view.read.scrollTop = Math.max(0, view.map.lineToY(at + fo) - Math.max(0, p.offset));
        return true;
      }
    }
  }
  if (anchor.slim) {
    view.map.scrollToLine(at >= 0 ? at + fo : (anchor.fallbackLine || 0));
    return false;
  }

  // 2. 快路径：primary 有唯一的 data-key 时直接定位
  if (p && p.key) {
    const hit = view.content.querySelector(`[data-key="${CSS.escape(p.key)}"]`);
    if (hit && (hit.getBoundingClientRect().height || hit.getClientRects().length)) return placeEl(hit, p);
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
  // 回退：按所属标题 + 相对行偏移。标题按文字找，同名的取行号离原标题（换算后）最近的
  if (anchor.heading) {
    const want = anchor.heading.line;
    const mapped = sh ? mapLine(sh, want - fo) : -1;
    const near = mapped >= 0 ? mapped + fo : want;
    let h = null;
    let dist = Infinity;
    for (const x of view.content.querySelectorAll(HEADING)) {
      if (norm(visibleText(x, SKIP_TEXT)).slice(0, TEXT_MAX) !== anchor.heading.text) continue;
      const d = Math.abs((Number(x.getAttribute('data-line')) || 0) - near);
      if (d < dist) { dist = d; h = x; }
    }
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
  // 前后两行至少有一行不是空行，只靠上下文时才有分辨力
  const ctx = !!(anchor.prev || anchor.next);
  // 顺序取行、三行滑动窗口：每行只取一次文字
  let prevT = lo > 1 ? doc.line(lo - 1).text : null;
  const it = doc.iterLines(lo, Math.min(maxLines, hi + 1) + 1);
  it.next();
  let cur = it.done ? null : it.value;
  for (let n = lo; n <= hi && cur !== null; n++) {
    it.next();
    const nextT = it.done ? null : it.value;
    const same = cur === anchor.text;
    const pm = anchor.prev !== null && prevT === anchor.prev;
    const nm = anchor.next !== null && nextT === anchor.next;
    prevT = cur;
    cur = nextT;
    // 顶行本身被改写（同时上方增删了行）：前后两行都还在，也算同一行
    if (!same && !(ctx && pm && nm)) continue;
    // 空行只靠上下文匹配，避免跳到任意空行
    if (same && !anchor.text && !pm && !nm) continue;
    let score = (same ? 4 : 0) + (pm ? 3 : 0) + (nm ? 3 : 0);
    score -= Math.min(2, Math.abs(n - 1 - anchor.line) / 500);
    if (score > bestScore) {
      bestScore = score;
      best = n - 1;
    }
  }
  const target = best >= 0 ? best : Math.max(0, Math.min(maxLines - 1, anchor.line));
  editor.scrollToLine(target + anchor.frac, { settle: true });
}
