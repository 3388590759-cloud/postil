// 批注锚点（F4.4）：在阅读视图的文字上创建锚点、文档变化后重新定位。
// - 锚点参考 W3C Web Annotation 的 TextQuoteSelector：原文片段（quote）+ 前后文（prefix / suffix），
//   再加上源码行号、所属标题、块指纹，图表元素另记元素信息。quote 等是阅读视图里看到的文字（不含 Markdown 标记）
// - 重新定位的顺序：① 原文 + 前后文完全一致 ② 只匹配原文（多处时取前后文最像、离原位置最近的）
//   ③ 模糊匹配（编辑距离，相似度 ≥ 0.75，优先离原位置近的）④ 按块指纹或所属标题定位到块 ⑤ 失去定位
// - 文字索引只看正文：跳过图表（画没画出来会改变文字）、公式的 MathML、代码行号等，块与块之间补一个换行
import { t as uiText } from './i18n.js';
import { textWalker, hash } from './util.js';

/** 不参与批注定位的元素：和页内查找一致，另外整张图表都跳过（图表懒渲染，画没画出来文字不同） */
export const SKIP = '.mermaid-block, .katex-mathml, .ln, .code-head, .doc-gate, .callout-title .ct-en, .cmt-ins, #views > .doc.is-welcome .welcome-actions, script, style';
const BLOCKISH = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, dt, dd, blockquote, figcaption, summary, div, table, tr, ul, ol, details, section, article';
const HEADING = 'h1, h2, h3, h4, h5, h6';
/** 前后文的长度 */
const CTX = 32;
/** 一条批注最多引用的文字 */
export const QUOTE_MAX = 2000;
/** 整块批注记下块开头的这么多字（显示用，也用于块指纹对不上时找块） */
const BLOCK_QUOTE = 160;
/** 模糊匹配的相似度下限（PRD F4.4） */
export const FUZZY_MIN = 0.75;
/** 模糊匹配全文搜索的计算量上限（文字长度 × 原文长度），超过只在原位置附近找 */
const FUZZY_BUDGET = 24e6;
const FUZZY_WINDOW = 4000;

export const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** 阅读视图正文的文字索引：文字节点拼成一个字符串，块与块之间补一个换行；偏移和 DOM 位置互相换算 */
export class TextIndex {
  constructor(root) {
    this.root = root;
    this.nodes = [];
    this.starts = [];
    /** 每个文字节点最内层的 [data-line] 块 */
    this.lineEls = [];
    const parts = [];
    let len = 0, prevBlock = null;
    const w = textWalker(root, SKIP);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!n.data) continue;
      const pe = n.parentElement;
      const blk = pe && pe.closest(BLOCKISH);
      if (blk !== prevBlock && len && parts[parts.length - 1].slice(-1) !== '\n') { parts.push('\n'); len++; }
      prevBlock = blk;
      this.nodes.push(n);
      this.starts.push(len);
      this.lineEls.push(pe && pe.closest('[data-line]'));
      parts.push(n.data);
      len += n.data.length;
    }
    this.text = parts.join('');
    this.pos = new Map(this.nodes.map((n, i) => [n, i]));
    this._blocks = null;
  }

  /** 文字偏移 → [节点, 节点内偏移]。end 为真时，正好落在两个节点之间的偏移算前一个节点的末尾 */
  point(pos, end = false) {
    const s = this.starts;
    if (!s.length) return [this.root, 0];
    let lo = 0, hi = s.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (end ? s[m] < pos : s[m] <= pos) lo = m + 1; else hi = m;
    }
    const i = Math.max(0, lo - 1);
    const n = this.nodes[i];
    return [n, Math.max(0, Math.min(n.data.length, pos - s[i]))];
  }

  range(a, b) {
    const r = document.createRange();
    const [sn, so] = this.point(a, false);
    const [en, eo] = this.point(b, true);
    r.setStart(sn, so);
    r.setEnd(en, eo);
    return r;
  }

  /** DOM 边界 → 文字偏移；边界落在跳过的元素里时取它后面（start）或前面（end）最近的文字 */
  offsetOf(container, offset, end = false) {
    const i = this.pos.get(container);
    if (i != null) return this.starts[i] + Math.max(0, Math.min(container.data.length, offset));
    const b = document.createRange();
    try { b.setStart(container, offset); } catch { return null; }
    const nodes = this.nodes;
    if (!nodes.length) return null;
    // 文字节点按文档顺序排列：二分找第一个在边界之后的
    let lo = 0, hi = nodes.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (b.comparePoint(nodes[m], 0) < 0) lo = m + 1; else hi = m;
    }
    if (!end) return lo < nodes.length ? this.starts[lo] : this.text.length;
    const k = lo - 1;
    return k < 0 ? 0 : this.starts[k] + nodes[k].data.length;
  }

  /** 偏移所在的最内层 [data-line] 块：{ el, line（从 0 开始）, end（不含）} */
  lineAt(pos) {
    const [n] = this.point(pos, false);
    const i = this.pos.get(n);
    const el = i == null ? null : this.lineEls[i];
    if (!el) return null;
    const line = Number(el.getAttribute('data-line'));
    const end = Number(el.getAttribute('data-line-end'));
    return { el, line, end: end > line ? end : line + 1 };
  }

  /** 正文的顶层块（.content 的子元素）和各自的文字范围 */
  blocks() {
    if (this._blocks) return this._blocks;
    const out = [];
    const top = (n) => { let e = n.parentElement; while (e && e.parentElement !== this.root) e = e.parentElement; return e; };
    let cur = null;
    this.nodes.forEach((n, i) => {
      const t = top(n);
      if (!t) return;
      if (!cur || cur.el !== t) { cur = { el: t, a: this.starts[i], b: this.starts[i] + n.data.length }; out.push(cur); }
      else cur.b = this.starts[i] + n.data.length;
    });
    this._blocks = out;
    return out;
  }

  /** 源码行（从 0 开始）大致对应的文字偏移：起始行不超过它的最后一个块的开头 */
  offsetForLine(line) {
    let best = 0, bestLine = -1;
    for (let i = 0; i < this.nodes.length; i++) {
      const el = this.lineEls[i];
      if (!el) continue;
      const l = Number(el.getAttribute('data-line'));
      if (l <= line && l >= bestLine) { if (l > bestLine) { bestLine = l; best = this.starts[i]; } }
      else if (l > line) break;
    }
    return best;
  }

  /** 偏移前面最近的标题的文字 */
  headingBefore(pos) {
    const [n] = this.point(pos, false);
    const hs = this.root.querySelectorAll(HEADING);
    let last = null;
    for (const h of hs) {
      if (h.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING || h.contains(n)) last = h; else break;
    }
    return last ? norm(textOf(this, last)) : null;
  }
}

/** 元素在索引里的文字 */
export function textOf(idx, el) {
  const r = document.createRange();
  r.selectNodeContents(el);
  const a = idx.offsetOf(r.startContainer, r.startOffset, false);
  const b = idx.offsetOf(r.endContainer, r.endOffset, true);
  return a == null || b == null || b <= a ? '' : idx.text.slice(a, b);
}

/** 顶层块：.content 的直接子元素 */
export function topBlock(root, el) {
  let e = el && (el.nodeType === 1 ? el : el.parentElement);
  while (e && e.parentElement !== root) e = e.parentElement;
  return e && e.parentElement === root ? e : null;
}

/** 块的源码行（从 0 开始）：自己或里面第一个带 data-line 的元素 */
export function blockLines(el) {
  const l = el.matches('[data-line]') ? el : el.querySelector('[data-line]');
  if (!l) return null;
  const line = Number(l.getAttribute('data-line'));
  const end = Number(l.getAttribute('data-line-end'));
  return { line, end: end > line ? end : line + 1 };
}

/** 块的指纹：图表按源码的哈希，其他按看得到的文字 */
export function blockHash(idx, el) {
  if (el.classList.contains('mermaid-block')) return 'mm-' + (el.dataset.hash || '');
  return hash(norm(textOf(idx, el)));
}

/** 精确到行：在块的源码行里找原文开头 / 结尾的一小段，找到唯一的一行就用它 */
function refineLine(src, from, to, probe, last) {
  if (!src || !probe) return null;
  for (const n of [12, 6, 3]) {
    const p = last ? probe.slice(-n) : probe.slice(0, n);
    if (p.trim().length < Math.min(n, 3)) continue;
    let hit = -1, hits = 0;
    for (let i = from; i < to && i < src.length; i++) {
      if (src[i].includes(p)) { hits++; hit = i; if (hits > 1) break; }
    }
    if (hits === 1) return hit;
  }
  return null;
}

function common(idx, a, b, el, srcLines) {
  const s = idx.lineAt(a), e = idx.lineAt(Math.max(a, b - 1));
  const blk = topBlock(idx.root, el || (s && s.el));
  const quote = idx.text.slice(a, b);
  let line = s ? s.line : (blk && blockLines(blk) ? blockLines(blk).line : 0);
  let endLine = e ? e.end - 1 : line;
  if (s) { const r = refineLine(srcLines, s.line, s.end, quote.split('\n')[0], false); if (r != null) line = r; }
  if (e) { const r = refineLine(srcLines, e.line, e.end, quote.split('\n').pop(), true); if (r != null) endLine = r; }
  return {
    line: line + 1, endLine: Math.max(line, endLine) + 1,
    heading: idx.headingBefore(a), blockHash: blk ? blockHash(idx, blk) : null,
  };
}

// ---------- 交给 AI（F5.1）：批注现在的位置 ----------

/** 文字范围现在所在的源码行（从 1 开始，精确到原文所在的行）和所属标题 */
export function rangeWhere(idx, a, b, srcLines) {
  const w = common(idx, a, b, null, srcLines);
  return { line: w.line, endLine: w.endLine, heading: w.heading };
}

/** 块现在所在的源码行（从 1 开始）和所属标题 */
export function blockWhere(idx, el) {
  const l = blockLines(el);
  const first = idx.blocks().find((b) => b.el === el);
  return {
    line: l ? l.line + 1 : null, endLine: l ? l.end : null,
    heading: first ? idx.headingBefore(first.a) : headingAbove(idx.root, el),
  };
}

/** 块是什么：整段、表格、代码块、图表…… */
export function blockKind(el) {
  if (!el || el.nodeType !== 1) return uiText("anchor.whole-block");
  if (el.matches('.mermaid-block')) return uiText("anchor.diagram");
  if (el.matches('table, .table-wrap') || el.querySelector(':scope > table')) return uiText("anchor.table");
  if (el.matches('.code-block, pre')) return uiText("anchor.code-block");
  if (el.matches('.math-block')) return uiText("anchor.formula");
  if (el.matches('ul, ol')) return uiText("anchor.list");
  if (el.matches('blockquote, .callout')) return uiText("anchor.references");
  if (el.matches(HEADING)) return uiText("anchor.title");
  if (el.matches('p')) return uiText("anchor.the-whole-paragraph");
  return uiText("anchor.whole-block");
}

/** 源码 [from, to) 行里第一处出现图表元素 id 的行（从 0 开始） */
export function lineOfId(lines, from, to, id) {
  if (!id) return null;
  const re = new RegExp(`(^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`);
  for (let i = Math.max(0, from); i < Math.min(lines.length, to); i++) if (re.test(lines[i])) return i;
  return null;
}

/**
 * 选区 → 文字批注的锚点；选区里没有正文文字时返回 null，太长时返回 { error }
 * @param srcLines 源码按行切开（用来把行号精确到原文所在的行，可以不给）
 */
export function anchorFromRange(idx, range, srcLines) {
  let a = idx.offsetOf(range.startContainer, range.startOffset, false);
  let b = idx.offsetOf(range.endContainer, range.endOffset, true);
  if (a == null || b == null) return null;
  const t = idx.text;
  while (a < b && /\s/.test(t[a])) a++;
  while (b > a && /\s/.test(t[b - 1])) b--;
  if (b <= a) return null;
  if (b - a > QUOTE_MAX) return { error: uiText("anchor.the-selected-text-is-too-long-1", b - a, QUOTE_MAX) };
  return {
    a, b,
    anchor: {
      quote: t.slice(a, b), prefix: t.slice(Math.max(0, a - CTX), a), suffix: t.slice(b, b + CTX),
      ...common(idx, a, b, null, srcLines), element: null,
      ...(idx.root.querySelector('[data-wiki-embed]') ? { embedded: touchesEmbed(idx.root, range) } : {}),
    },
  };
}

export function touchesEmbed(root, range) {
  return !!range && [...root.querySelectorAll('[data-wiki-embed]')].some(node => range.intersectsNode(node));
}

/** 整块（段落、表格、图表、代码块、列表、引用）→ 锚点 */
export function anchorFromBlock(idx, el) {
  const lines = blockLines(el) || { line: 0, end: 1 };
  let quote = '';
  if (el.classList.contains('mermaid-block')) {
    quote = norm((el.querySelector('.mermaid-src')?.textContent || '').split('\n').find((l) => l.trim()) || '');
  } else {
    quote = norm(textOf(idx, el)).slice(0, BLOCK_QUOTE);
  }
  const first = idx.blocks().find((b) => b.el === el);
  return {
    quote, prefix: '', suffix: '', line: lines.line + 1, endLine: lines.end,
    heading: first ? idx.headingBefore(first.a) : headingAbove(idx.root, el), blockHash: blockHash(idx, el), element: null,
  };
}

function headingAbove(root, el) {
  let last = null;
  for (const h of root.querySelectorAll(HEADING)) {
    if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) last = h; else break;
  }
  return last ? norm(last.textContent) : null;
}

/** 表格单元格 → 锚点 */
export function anchorFromCell(idx, td) {
  const table = td.closest('table');
  const blk = table.closest('.table-wrap') || table;
  const tr = td.parentElement;
  const row = Array.prototype.indexOf.call(table.rows, tr);
  const col = Array.prototype.indexOf.call(tr.cells, td);
  const base = anchorFromBlock(idx, blk);
  const text = norm(textOf(idx, td));
  return { ...base, quote: text.slice(0, BLOCK_QUOTE), element: { type: 'table-cell', row, col, text } };
}

/**
 * Mermaid 元素在源码里的 id：连线带 data-id（L_起点_终点_序号）；节点只有 DOM id，
 * 形如 postil-mm-3-flowchart-A-0（状态图 state-、类图 classId-、ER 图 entity-），取中间那段
 */
export function mermaidId(e) {
  const d = e.getAttribute('data-id');
  if (d) return d;
  const m = /(?:^|-)(?:flowchart|state|classId|entity|node)-(.+)-\d+$/.exec(e.id || '');
  return m ? m[1] : null;
}

/** Mermaid 节点或连线 → 锚点 */
export function anchorFromDiagram(idx, blockEl, element) {
  const base = anchorFromBlock(idx, blockEl);
  return { ...base, quote: element.text || '', element };
}

// ---------- 重新定位 ----------

/** 找包含源码第 expLine 行（从 0 开始）的顶层正文块（原文模式下 HTML 注释紧贴其后一块） */
function blockAtLine(idx, expLine) {
  let exact = null, contain = null;
  for (const child of idx.root.children) {
    const l = blockLines(child);
    if (!l) continue;
    if (l.line === expLine) { exact = child; break; }
    if (!contain && expLine >= l.line && expLine < l.end) contain = child;
  }
  return exact || contain;
}

/** 元素批注是否匹配该顶层块类型 */
function matchesElementBlock(blk, elSpec) {
  if (!blk || !elSpec) return !!blk;
  if (elSpec.type === 'table-cell') return blk.matches('table, .table-wrap') || !!blk.querySelector('table');
  const kind = elSpec.type?.split('-')[0];
  return blk.matches('.mermaid-block') && (blk.dataset.chart || 'mermaid') === kind;
}

/**
 * 在当前文字里找锚点。返回：
 * - 文字：{ a, b, exact, how }（how：exact 原文和前后文一致 · quote 只有原文一致 · fuzzy 模糊匹配）
 * - 块：{ el, exact, how: 'inline' | 'block' | 'hash' | 'heading' }
 * - 找不到：null（失去定位）
 * exact = false 表示原文已经变了（“原文已变化，可能已处理”）
 * @param opts.inline 原文模式（HTML 注释）：注释本身紧挨在所属顶层块前一行，先在紧跟的那一块里精准查找
 */
export function locate(idx, c, opts = {}) {
  const an = c.anchor || {};
  const scope = c.scope || 'range';
  if (scope === 'document') return null;
  const expLine = an.line != null ? Math.max(0, an.line - 1) : null;
  const attached = opts.inline && expLine != null ? blockAtLine(idx, expLine) : null;
  if (scope === 'range' && c.kind === 'suggestion' && an.quote) {
    // V0.7.9 的扩展围栏曾是普通代码块。必须在全文同词重定位之前辨认它。
    idx.chartSources ??= [...idx.root.querySelectorAll('.mermaid-block[data-chart][data-line]')].map(el => {
      const code = el.querySelector(':scope > .mermaid-src')?.textContent || '';
      return { el, code, fingerprint: hash(norm(code)), ...blockLines(el) };
    });
    const original = idx.chartSources.find(b => expLine != null && b.line <= expLine && expLine < b.end);
    const matches = idx.chartSources.filter(b => b.fingerprint === an.blockHash && b.code.includes(an.quote));
    if (matches.length && idx.blocks().some(b => hash(norm(idx.text.slice(b.a, b.b))) === an.blockHash)) return null;
    const chart = original || (matches.length === 1 && matches[0]);
    if (chart) return { el: chart.el, exact: false, how: 'block',
      chartSource: matches.length === 1 && matches[0] === chart ? chart : null };
    if (matches.length > 1) return null;
  }
  if (opts.inline && scope === 'element' && an.element && an.element.type !== 'table-cell') {
    if (!attached) return null;
    const charts = attached.matches('.mermaid-block') ? [attached] : attached.querySelectorAll('.mermaid-block');
    const chart = [...charts].find(el => !el.closest('.wiki-note') && matchesElementBlock(el, an.element) &&
      blockLines(el)?.line === expLine);
    return chart ? { el: chart, exact: !an.blockHash || blockHash(idx, chart) === an.blockHash, how: 'inline' } : null;
  }
  if (scope === 'block' || scope === 'element') {
    if (attached && (scope === 'block' || (matchesElementBlock(attached, an.element) &&
        !(an.element?.type === 'table-cell' && attached.querySelectorAll('table').length > 1)))) {
      return { el: attached, exact: true, how: 'inline' };
    }
    const blk = locateBlock(idx, an, scope === 'element' ? an.element : null);
    if (blk && (scope !== 'element' || matchesElementBlock(blk.el, an.element))) return blk;
    return attached && scope !== 'element' ? { el: attached, exact: false, how: 'block' } : null;
  }
  const q = an.quote || '';
  if (!q) {
    if (attached) return { el: attached, exact: true, how: 'inline' };
    return locateBlock(idx, an);
  }
  // 原文模式：先在注释紧跟的那一块内精确/模糊匹配，避免文档他处重复片段抢走定位
  if (attached) {
    const tb = idx.blocks().find((b) => b.el === attached);
    if (tb) {
      const seg = idx.text.slice(tb.a, tb.b);
      let hit = -1, bestScore = -1;
      for (let at = seg.indexOf(q); at >= 0; at = seg.indexOf(q, at + 1)) {
        const start = tb.a + at, end = start + q.length;
        const prefix = an.prefix || '', suffix = an.suffix || '';
        let p = 0, s = 0;
        while (p < prefix.length && idx.text[start - p - 1] === prefix[prefix.length - p - 1]) p++;
        while (s < suffix.length && idx.text[end + s] === suffix[s]) s++;
        if (p + s > bestScore) { bestScore = p + s; hit = at; }
        if (p === prefix.length && s === suffix.length) break;
      }
      if (hit >= 0) return { a: tb.a + hit, b: tb.a + hit + q.length, exact: true, how: 'exact' };
      const fb = fuzzyFind(seg, q, 0);
      if (fb) return { a: tb.a + fb.a, b: tb.a + fb.b, exact: false, how: 'fuzzy', sim: fb.sim };
    }
  }
  const t = idx.text;
  const expected = Math.max(0, Math.min(t.length, idx.offsetForLine(Math.max(0, (an.line || 1) - 1))));
  const p = an.prefix || '', s = an.suffix || '';
  let best = null;
  // 从 expected 向两侧按距离非递减交替搜索：去掉 1,000 次截断，且命中前后文全匹配立即结束
  let r = t.indexOf(q, expected);
  let l = expected > 0 ? t.lastIndexOf(q, expected - 1) : -1;
  while (l >= 0 || r >= 0) {
    let i;
    if (r < 0 || (l >= 0 && expected - l <= r - expected)) {
      i = l;
      l = l > 0 ? t.lastIndexOf(q, l - 1) : -1;
    } else {
      i = r;
      r = t.indexOf(q, r + 1);
    }
    let k = 0;
    for (let m = 1; m <= p.length && i - m >= 0 && t[i - m] === p[p.length - m]; m++) k++;
    let j = 0;
    for (let m = 0; m < s.length && i + q.length + m < t.length && t[i + q.length + m] === s[m]; m++) j++;
    const fullP = k === p.length, fullS = j === s.length;
    const ctx = (p.length ? (fullP ? 1 : 0) + k / (4 * p.length) : 0)
      + (s.length ? (fullS ? 1 : 0) + j / (4 * s.length) : 0);
    const d = Math.abs(i - expected);
    if (!best || ctx > best.ctx + 1e-9 || (Math.abs(ctx - best.ctx) <= 1e-9 && d < best.d)) {
      best = { a: i, b: i + q.length, ctx, d, full: fullP && fullS };
    }
    if (fullP && fullS) break;
  }
  // 行号和图块内容同时改变时，仅凭正文的同名词不足以恢复旧建议。
  if (c.kind === 'suggestion' && an.blockHash && idx.chartSources?.some(chart => chart.code.includes(q)) && !best?.full) {
    const target = best && topBlock(idx.root, idx.point(best.a)[0]);
    if (!target || blockHash(idx, target) !== an.blockHash) return null;
  }
  if (best) return { a: best.a, b: best.b, exact: true, how: best.full ? 'exact' : 'quote' };
  const f = fuzzyFind(t, q, expected);
  if (f) return { a: f.a, b: f.b, exact: false, how: 'fuzzy', sim: f.sim };
  if (attached) return { el: attached, exact: false, how: 'block' };
  const blk = locateBlock(idx, an);
  return blk ? { ...blk, exact: false } : null;
}

/** 按块定位：块指纹 → 块开头的文字（模糊）→ 所属标题 */
function locateBlock(idx, an, element = null) {
  const root = idx.root;
  const expLine = Math.max(0, (an.line || 1) - 1);
  const near = (els) => {
    let best = null, bd = Infinity;
    for (const el of els) {
      if (el.closest('.wiki-note') || (element && !matchesElementBlock(el, element))) continue;
      const l = blockLines(el);
      const d = l ? Math.abs(l.line - expLine) : 1e9;
      if (d < bd) { bd = d; best = el; }
    }
    return best;
  };
  const h = an.blockHash;
  if (element?.type === 'table-cell') {
    const tables = [...root.querySelectorAll('table')].filter(t => !t.closest('.wiki-note, .front-matter'));
    const block = t => t.closest('.table-wrap') || t;
    const here = tables.filter(t => headingAbove(root, t) === (an.heading || null)).map(block);
    const same = h && near(here.filter(el => blockHash(idx, el) === h));
    if (same) return { el: same, exact: true, how: 'hash' };
    const el = near(here);
    if (el && Math.abs((blockLines(el)?.line ?? Infinity) - expLine) <= 40) {
      return { el, exact: false, how: 'block' };
    }
    const moved = h && tables.map(block).filter(el => blockHash(idx, el) === h);
    return moved?.length === 1 ? { el: moved[0], exact: true, how: 'hash' } : null;
  }
  if (h && h.startsWith('mm-')) {
    const hit = near(root.querySelectorAll(`.mermaid-block[data-hash="${CSS.escape(h.slice(3))}"]`));
    if (hit) return { el: hit, exact: true, how: 'hash' };
    // 图改过了：同一标题下离原位置最近的图
    const all = [...root.querySelectorAll('.mermaid-block')].filter((el) => !an.heading || headingAbove(root, el) === an.heading);
    const cand = near(all);
    if (cand) {
      const l = blockLines(cand);
      if (l && Math.abs(l.line - expLine) <= 40) return { el: cand, exact: false, how: 'block' };
    }
  } else if (h) {
    const hits = idx.blocks().filter((b) => hash(norm(idx.text.slice(b.a, b.b))) === h).map((b) => b.el);
    const hit = near(hits);
    if (hit) return { el: hit, exact: true, how: 'hash' };
  }
  const q = norm(an.quote || '').slice(0, BLOCK_QUOTE);
  if (q.length >= 4 && !(h && h.startsWith('mm-'))) {
    const f = fuzzyFind(idx.text, q, idx.offsetForLine(expLine));
    if (f) {
      const b = idx.blocks().find((x) => f.a >= x.a && f.a < x.b);
      if (b) return { el: b.el, exact: false, how: 'block' };
    }
  }
  if (an.heading) {
    const hd = [...root.querySelectorAll(HEADING)].filter((x) => norm(x.textContent) === an.heading);
    const hit = near(hd);
    if (hit) return { el: topBlock(root, hit) || hit, exact: false, how: 'heading' };
  }
  return null;
}

/**
 * 模糊匹配：在 text 里找和 pat 编辑距离最小的一段（Sellers 算法），相似度 = 1 − 距离 / 原文长度，至少 FUZZY_MIN。
 * 先在原位置附近找；找不到、而且计算量不大时再找全文。相似度差不多时优先离原位置近的
 */
export function fuzzyFind(text, pat, expected = 0) {
  const m = pat.length;
  if (m < 4 || !text.length) return null;
  const maxErr = Math.floor(m * (1 - FUZZY_MIN));
  const n = text.length;
  const lo = Math.max(0, expected - FUZZY_WINDOW - m), hi = Math.min(n, expected + FUZZY_WINDOW + 2 * m);
  let r = sellers(text, pat, lo, hi, maxErr, expected);
  if (!r && (lo > 0 || hi < n) && n * m <= FUZZY_BUDGET) r = sellers(text, pat, 0, n, maxErr, expected);
  return r;
}

function sellers(text, pat, from, to, maxErr, expected) {
  const m = pat.length;
  let prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
  let pst = new Int32Array(m + 1), cst = new Int32Array(m + 1);
  const pc = new Int32Array(m);
  for (let i = 0; i < m; i++) pc[i] = pat.charCodeAt(i);
  for (let i = 0; i <= m; i++) { prev[i] = i; pst[i] = from; }
  let best = null;
  for (let j = from; j < to; j++) {
    const c = text.charCodeAt(j);
    cur[0] = 0; cst[0] = j + 1;
    for (let i = 1; i <= m; i++) {
      let d = prev[i - 1] + (pc[i - 1] === c ? 0 : 1), st = pst[i - 1];
      const up = cur[i - 1] + 1;
      if (up < d) { d = up; st = cst[i - 1]; }
      const left = prev[i] + 1;
      if (left < d) { d = left; st = pst[i]; }
      cur[i] = d; cst[i] = st;
    }
    const cost = cur[m];
    if (cost <= maxErr) {
      const a = cst[m];
      // 相似度为主，离原位置的远近为辅（每 1000 字相当于 0.05 的相似度）
      const score = cost / m + Math.abs(a - expected) / 20000;
      if (!best || score < best.score) best = { a, b: j + 1, cost, score };
    }
    let t = prev; prev = cur; cur = t;
    t = pst; pst = cst; cst = t;
  }
  if (!best) return null;
  // 去掉两端多带进来的空白
  let { a, b } = best;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  return { a, b, sim: 1 - best.cost / m };
}

// ---------- 修改建议：阅读视图里的文字 → 源码里的位置（F4-04） ----------

/** 从 s[open] === '(' 开始找匹配的 ')'（支持嵌套括号，不跨行）；找不到返回 -1 */
function closeParen(s, open) {
  let depth = 0;
  for (let j = open; j < s.length && s[j] !== '\n'; j++) {
    if (s[j] === '(') depth++;
    else if (s[j] === ')' && --depth === 0) return j;
  }
  return -1;
}

/**
 * 去掉 Markdown 行内标记和空白后的“骨架”文字，并记下骨架里每个字在原文里的位置，以及链接地址、HTML 标签等不可见区间。
 * 去掉的：空白、* _ ` ~ 等强调标记、行首的 # > 列表标记和任务框、图片和链接的 (地址)、HTML 标签、转义用的反斜杠
 */
export function skeleton(s, withMap = true) {
  const out = [];
  const map = withMap ? [] : null;
  const hidden = withMap ? [] : null;
  const push = (ch, i) => { out.push(ch); if (map) map.push(i); };
  let lineStart = true;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\n') { lineStart = true; continue; }
    if (lineStart) {
      // 行首的块标记：缩进、引用、标题、列表、任务框、表格竖线
      const m = /^[ \t]*(?:>[ \t]?)*(?:#{1,6}[ \t]+|[-+*][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+(?:\[[ xX]\][ \t]+)?)?/.exec(s.slice(i, i + 64));
      lineStart = false;
      if (m && m[0].length) { if (hidden) hidden.push([i, i + m[0].length]); i += m[0].length - 1; continue; }
    }
    if (/\s/.test(ch) || '*_`~|'.includes(ch)) continue;
    if (ch === '\\' && i + 1 < s.length && /[!-/:-@[-`{-~]/.test(s[i + 1])) { push(s[i + 1], i + 1); i++; continue; }
    if (ch === '<') {
      const t = /^<\/?[A-Za-z][^<>]{0,200}>/.exec(s.slice(i, i + 220));
      if (t) { if (hidden) hidden.push([i, i + t[0].length]); i += t[0].length - 1; continue; }
    }
    if (ch === '!' && s[i + 1] === '[') {
      // 图片在阅读视图里没有正文文字节点
      const rb = s.indexOf(']', i + 2);
      if (rb >= 0 && !s.slice(i + 2, rb).includes('\n') && s[rb + 1] === '(') {
        const cp = closeParen(s, rb + 1);
        if (cp >= 0) { if (hidden) hidden.push([i, cp + 1]); i = cp; continue; }
      }
      continue;
    }
    if (ch === ']' && s[i + 1] === '(') {
      // 链接的地址不显示在阅读视图里
      const j = closeParen(s, i + 1);
      if (j >= 0) { if (hidden) hidden.push([i + 1, j + 1]); i = j; continue; }
    }
    if (ch === '[' || ch === ']') continue;
    push(ch, i);
  }
  return { text: out.join(''), map, hidden };
}

/** 返回一段源码中未成对的 Markdown 标记集合（强调、行内代码、删除线、方括号）；空集合表示成对平衡 */
function unbal(s) {
  const strip = s.replace(/\\[*_`~[\]]/g, '');
  const bad = new Set();
  const check = (ch, r) => {
    if (!r) return;
    const total = r.reduce((n, x) => n + x.length, 0);
    if (r.length % 2 || total % 2) bad.add(ch);
  };
  check('*', strip.match(/\*+/g));
  check('`', strip.match(/`+/g));
  check('~', strip.match(/~+/g));
  // 词中间的下划线（file_name）不是强调标记
  check('_', strip.match(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g));
  const lb = (strip.match(/\[/g) || []).length;
  const rb = (strip.match(/\]/g) || []).length;
  if (lb > rb) bad.add(']');
  if (rb > lb) bad.add('[');
  return bad;
}

/**
 * 在源码的 [fromLine, toLine) 行里找阅读视图里的一段文字 quote，返回要替换的源码范围 { from, to }，
 * 找不到或者不安全（有多处、切开了格式标记）时返回 { error }。
 * 先按“骨架”（去掉标记和不可见语法）定位可见文字，再尽量取原串，最后按实际失衡的标记定向外扩
 */
export function sourceSpan(src, fromLine, toLine, quote) {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
  const a = starts[Math.max(0, Math.min(fromLine, starts.length - 1))];
  const b = toLine < starts.length ? starts[toLine] : src.length;
  const seg = src.slice(a, b);
  const sk = skeleton(seg);
  const inHidden = (x, y) => sk.hidden.some(([hs, he]) => x < he && y > hs);
  const q = skeleton(quote, false).text;
  if (!q) {
    let hit = -1;
    for (let i = seg.indexOf(quote); i >= 0; i = seg.indexOf(quote, i + 1)) {
      if (inHidden(i, i + quote.length)) continue;
      if (hit >= 0) return { error: uiText("anchor.there-s-more-than-one-place-here") };
      hit = i;
    }
    return hit >= 0 ? { from: a + hit, to: a + hit + quote.length } : { error: uiText("anchor.original-language-not-found") };
  }
  const k = sk.text.indexOf(q);
  if (k < 0) return { error: uiText("anchor.the-text-could-not-be-found-in") };
  if (sk.text.indexOf(q, k + 1) >= 0) return { error: uiText("anchor.there-s-more-than-one-place-here") };
  let from = sk.map[k], to = sk.map[k + q.length - 1] + 1;
  if (!unbal(quote).size) {
    for (let i = seg.indexOf(quote, Math.max(0, from - quote.length)); i >= 0 && i <= from; i = seg.indexOf(quote, i + 1)) {
      const end = i + quote.length;
      if (end >= to && !inHidden(i, end) && skeleton(seg.slice(i, end), false).text === q) {
        return { from: a + i, to: a + end };
      }
    }
  }
  // 只补实际失衡的标记，不吞掉未失衡的 ](地址)
  for (let n = 0; n < 12; n++) {
    let bad = unbal(seg.slice(from, to));
    if (!bad.size) break;
    let grew = false;
    const after = seg[to];
    if (after && '*_`~'.includes(after) && bad.has(after)) { to++; grew = true; }
    else if (after === ']' && seg[to + 1] === '(' && bad.has(']')) {
      const e = closeParen(seg, to + 1);
      if (e >= 0) { to = e + 1; grew = true; }
    }
    bad = unbal(seg.slice(from, to));
    if (!bad.size) break;
    const before = seg[from - 1];
    if (before && '*_`~['.includes(before) && bad.has(before)) { from--; grew = true; }
    if (!grew) break;
  }
  if (unbal(seg.slice(from, to)).size) return { error: uiText("anchor.this-text-crosses-the-format-tags-bold") };
  // 核对：替换范围去掉标记后必须正好是这段文字
  if (skeleton(seg.slice(from, to), false).text !== q) return { error: uiText("anchor.could-not-determine-the-range-in-the") };
  return { from: a + from, to: a + to };
}
