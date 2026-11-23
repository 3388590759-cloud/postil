// 一个标签对应一个文档视图：读取、渲染（含增量渲染）、三种模式、阅读位置、缩放、字数统计、
// 链接、双击跳源码、图表懒渲染与看大图、大文档保护
import { invoke } from './ipc.js';
import { el, esc, dirname, debounce, toast, visibleText, linkTip } from './util.js';
import { renderDocument, toLocalPath, splitHash, slugify } from './render.js';
import { renderMermaidBlocks } from './mermaid.js';
import { LineMap, flash } from './linemap.js';
import { openLightbox, closeLightboxOf } from './lightbox.js';

const { morphdom } = window.PostilV;

const DOC_EXT = /\.(md|markdown|mdown|mkd|mkdn|mdx|mmd|mermaid|dot|gv|csv|tsv|json|ya?ml|log|txt)$/i;
export const isDocPath = (p) => DOC_EXT.test(String(p).split(/[?#]/)[0]);

export const appearance = { theme: 'report', scheme: 'light' };

/** 超过这个大小（字节）的文档先提示，不直接渲染（F2-14） */
export const LARGE_DOC = 5 * 1024 * 1024;
/** 文本变化后，停止变化这么久再刷新阅读视图（F2-01） */
export const REFRESH_MS = 300;

const CJK_RE = /[㐀-鿿豈-﫿\u{20000}-\u{2fa1f}]/gu;
const WORD_RE = /[A-Za-z0-9À-ɏ]+(?:['’.\-][A-Za-z0-9À-ɏ]+)*/g;
// 提示卡片的英文标题只在卡片标题里隐藏（主题 .callout-title .ct-en），正文里同名的元素照常统计
const STATS_SKIP = '.katex-mathml, .mermaid-src, .ln, .code-head, .front-matter, .callout-title .ct-en';
/** 锚点跳转后闪一下的块：标题、段落、列表项（脚注）、表格行等 */
const FLASH_BLOCK = 'h1, h2, h3, h4, h5, h6, p, li, tr, dt, dd, blockquote, pre, .code-block, .mermaid-block, .math-block, figure';
const ABS_LOCAL = /^([a-zA-Z]:[\\/]|\\\\|\/\/)/;
const URI_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;

const fmtMB = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';

/** 增量渲染时保留没变的节点：画好的 Mermaid 图、展开的 details、表格的横向滚动标记 */
function keepNode(from, to) {
  if (from.nodeType !== 1) return true;
  const cl = from.classList;
  if (cl.contains('mermaid-block') && from.dataset.rendered && from.dataset.hash === to.dataset.hash) {
    for (const a of ['data-line', 'data-line-end']) {
      const v = to.getAttribute(a);
      if (v == null) from.removeAttribute(a); else if (from.getAttribute(a) !== v) from.setAttribute(a, v);
    }
    return false;
  }
  if (cl.contains('table-wrap') && cl.contains('scroll')) to.classList.add('scroll');
  if (from.tagName === 'DETAILS') to.toggleAttribute('open', from.open);
  return !from.isEqualNode(to);
}

const nodeKey = (n) => (n.getAttribute && (n.getAttribute('data-key') || n.id)) || undefined;

/** 展开包住 el 的所有折叠 details；返回是否展开了 */
function openDetails(el) {
  let n = 0;
  for (let d = el.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) { d.open = true; n++; }
  return n > 0;
}

export class DocView {
  /**
   * @param tab   标签状态对象（由 TabManager 持有，这里直接读写 mode / line / zoom / encoding / jump）
   * @param hooks { changed(view, structural), status(view), openDoc(path, anchor), rendered(view) }
   */
  constructor(tab, hooks) {
    this.tab = tab;
    this.hooks = hooks;
    this.el = el('section', 'doc');
    this.src = el('div', 'pane pane-source', { tabindex: '-1' });
    this.srcBox = el('div', 'source');
    this.srcHl = el('div', 'src-hl', { 'aria-hidden': 'true' });
    this.srcHl.hidden = true;
    // 源码视图目前只读，光标是画出来的（F3 换成 CodeMirror 的真光标，接口仍是 revealSource）
    this.srcCaret = el('div', 'src-caret', { 'aria-hidden': 'true' });
    this.srcCaret.hidden = true;
    this.src.append(this.srcBox, this.srcHl, this.srcCaret);
    this.read = el('div', 'pane pane-read', { tabindex: '-1' });
    this.content = el('article', 'content');
    this.read.append(this.content);
    this.el.append(this.src, this.read);
    this.map = new LineMap(this.read, this.content);
    this.data = null;
    this.error = null;
    this.loading = null;
    this.srcBuilt = false;
    this.srcStarts = null;
    /** 源码视图里光标所在的行和列（从 0 开始；双击跳源码的落点，或在源码里点击的位置） */
    this.srcCursor = null;
    this.srcCol = 0;
    this.userTouched = false;
    this.targetLine = 0;
    this.stats = null;
    this.saved = null;
    /** 超过 LARGE_DOC 时先不渲染；用户点“仍然渲染”后置 true */
    this.gated = false;
    this.forceRender = false;
    /** 每次阅读视图内容变化加一（目录、查找据此刷新） */
    this.renderSeq = 0;
    /** 站内跳转前的阅读位置（Alt+← / Alt+→） */
    this.back = [];
    this.fwd = [];
    this.lbTimer = 0;
    this.applyMode();
    this.applyZoom();

    // 图表懒渲染：进入视口上下一屏范围内才画（F2-14）
    this.near = new Set();
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) this.near.add(en.target); else this.near.delete(en.target);
      }
      this.drawNear();
    }, { root: this.read, rootMargin: '100% 0px' });

    const touch = () => { this.userTouched = true; };
    for (const p of [this.read, this.src]) {
      p.addEventListener('wheel', touch, { passive: true });
      p.addEventListener('pointerdown', touch);
      p.addEventListener('keydown', touch);
      p.addEventListener('scroll', () => this.saveLine(), { passive: true });
    }
    this.content.addEventListener('click', (e) => this.onClick(e));
    this.content.addEventListener('dblclick', (e) => this.onDblClick(e));
    this.content.addEventListener('mouseover', (e) => this.onHover(e));
    this.content.addEventListener('mouseout', (e) => { if (e.target.closest('a[href]')) linkTip(null); });
    this.src.addEventListener('click', (e) => this.onSourceClick(e));
    this.saveLine = debounce(() => {
      if (!this.data || !this.visible()) return;
      this.tab.line = this.currentLine();
      this.hooks.changed(this, false);
    }, 250);
    this.refreshSoon = debounce(() => this.update(), REFRESH_MS);
  }

  visible() { return this.el.classList.contains('active'); }

  /** 程序发起的跳转（目录、查找、锚点）：之后图表绘制完成时不再按旧行号重新定位 */
  touch() { this.userTouched = true; }

  ensureLoaded() {
    if (!this.loading) this.loading = this.load();
    return this.loading;
  }

  async load() {
    const t0 = performance.now();
    const had = !!this.data && !this.error;
    try {
      this.data = await invoke('read_doc', { path: this.tab.path, encoding: this.tab.encoding || null });
      this.error = null;
    } catch (e) {
      this.data = null;
      this.error = String(e);
    }
    // 已经显示过的文档（换编码重新读取）走增量渲染，保留阅读位置和画好的图
    if (had && this.data) this.update(); else this.render();
    this.loadMs = performance.now() - t0;
    this.loadedAt = Date.now();
    this.el.dataset.loaded = '1';
    this.hooks.status(this);
  }

  /** 以指定编码重新读取（状态栏切换编码） */
  async reload(encoding) {
    if (this.data && this.visible()) this.tab.line = this.currentLine();
    this.tab.encoding = encoding || null;
    this.loading = this.load();
    await this.loading;
    this.hooks.changed(this, true);
  }

  /**
   * 文本变了（F3 的编辑、F6 的外部修改）：停止变化 REFRESH_MS 后增量刷新阅读视图（F2-01）。
   * 只比对、替换变化的节点，阅读位置和没变的图表保持不动
   */
  setText(text) {
    if (!this.data) return;
    this.data.text = String(text);
    this.srcBuilt = false;
    this.refreshSoon();
  }

  // ---------- 渲染 ----------
  /** 首次渲染：整篇替换，然后按记住的行号 / 命令行行号 / 跨文档锚点定位 */
  render() {
    this.refreshSoon.cancel();
    this.map.invalidate();
    this.srcBuilt = false;
    this.hideSrcCursor();
    if (this.error) {
      this.el.dataset.kind = 'error';
      this.content.innerHTML = `<div class="doc-error"><h2>无法打开这个文件</h2><p>${esc(this.error)}</p><p class="doc-error-path">${esc(this.tab.path)}</p></div>`;
      this.srcBox.textContent = '';
      this.stats = null;
      this.afterContent();
      return;
    }
    const d = this.data;
    this.el.dataset.kind = d.kind;
    this.gated = d.size > LARGE_DOC && !this.forceRender;
    const t0 = performance.now();
    if (this.gated) this.content.replaceChildren(this.gateEl());
    else this.content.replaceChildren(renderDocument(d.text, { kind: d.kind, lang: d.lang, baseDir: dirname(d.path), fragment: true }));
    this.renderMs = performance.now() - t0;
    this.afterContent();
    if (this.tab.mode !== 'read') this.buildSource();
    // 命令行 文件:行号（从 1 开始）优先于记住的阅读位置
    let flashIt = false;
    if (this.tab.jump != null) {
      this.tab.line = Math.max(0, this.tab.jump - 1);
      this.tab.jump = null;
      flashIt = true;
    }
    // 跨文档链接 a.md#节：定位到锚点所在的块，后面图表绘制完成后的重新定位也按这一行。
    // 和已打开的文档点锚点一样：先展开外层折叠块，到位后闪一下
    let anchorEl = null;
    if (this.tab.anchor) {
      anchorEl = this.findAnchor(this.tab.anchor);
      this.tab.anchor = null;
      // 先展开折叠块，行号定位才量得到位置
      if (anchorEl && openDetails(anchorEl)) this.map.invalidate();
      const ln = anchorEl && Number(anchorEl.closest('[data-line]')?.getAttribute('data-line'));
      if (Number.isFinite(ln)) this.tab.line = ln;
    }
    this.targetLine = this.tab.line || 0;
    this.userTouched = false;
    if (this.visible()) this.scrollToLine(this.targetLine);
    if (flashIt) setTimeout(() => this.map.flashLine(this.targetLine), 60);
    if (anchorEl && this.visible()) setTimeout(() => this.flashAnchor(anchorEl), 60);
  }

  /** 增量渲染：新内容和页面逐节点比对（morphdom），只改变化的部分 */
  update() {
    this.refreshSoon.cancel();
    if (!this.data || this.error || this.gated || !this.content.firstChild) { this.render(); return; }
    const d = this.data;
    const t0 = performance.now();
    const box = document.createElement('article');
    box.append(renderDocument(d.text, { kind: d.kind, lang: d.lang, baseDir: dirname(d.path), fragment: true }));
    morphdom(this.content, box, { childrenOnly: true, getNodeKey: nodeKey, onBeforeElUpdated: keepNode });
    this.renderMs = performance.now() - t0;
    this.srcBuilt = false;
    this.hideSrcCursor();
    if (this.tab.mode !== 'read') this.buildSource();
    this.afterContent();
  }

  afterContent() {
    this.map.invalidate();
    this.markTables();
    this.watchDiagrams();
    this.computeStats();
    this.renderSeq++;
    this.hooks.rendered && this.hooks.rendered(this);
  }

  gateEl() {
    const box = el('div', 'doc-gate');
    box.innerHTML = `<h2>这份文档比较大</h2><p>文件有 ${esc(fmtMB(this.data.size))}，超过 ${fmtMB(LARGE_DOC)}。完整渲染可能要几秒，阅读时也可能卡顿。</p>` +
      '<div class="doc-gate-acts"><button type="button" class="start-btn" data-act="source">只看源码</button><button type="button" class="start-btn" data-act="render">仍然渲染</button></div>';
    return box;
  }

  // ---------- 图表 ----------
  watchDiagrams() {
    this.io.disconnect();
    this.near.clear();
    for (const b of this.content.querySelectorAll('.mermaid-block')) this.io.observe(b);
  }

  drawNear() {
    if (!this.near.size) return;
    renderMermaidBlocks(this.near, appearance.theme, appearance.scheme).then(() => {
      this.map.invalidate();
      this.markTables();
      // 图表绘制完成后高度变化：用户还没动过就按行号重新定位一次
      if (!this.userTouched && this.visible() && this.tab.mode !== 'source') this.map.scrollToLine(this.targetLine);
    });
  }

  /** 明暗切换后重画：视口附近的马上画，其余的进入视口时再画 */
  rerenderDiagrams() {
    if (this.data) this.drawNear();
  }

  markTables() {
    for (const w of this.content.querySelectorAll('.table-wrap')) {
      const t = w.firstElementChild;
      w.classList.toggle('scroll', !!t && t.scrollWidth > w.clientWidth + 1);
    }
  }

  // ---------- 源码视图（只读占位，F3 换成 CodeMirror 6） ----------
  buildSource() {
    if (this.srcBuilt || !this.data) return;
    const text = this.data.text.replace(/\r\n?/g, '\n');
    let n = 1;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
    const ln = el('div', 'ln', { 'aria-hidden': 'true' });
    ln.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
    const code = el('pre', 'code');
    code.textContent = text;
    this.srcBox.replaceChildren(ln, code);
    this.srcLines = n;
    this.srcStarts = null;
    this.srcBuilt = true;
  }

  /** 源码视图的行高、第一行顶部、正文起点的横坐标（都是源码滚动容器里的坐标） */
  srcMetrics() {
    const ln = this.srcBox.firstElementChild;
    const code = this.srcBox.querySelector('.code');
    if (!ln || !code) return { lh: 20, top: 0, left: 0 };
    const pr = this.src.getBoundingClientRect();
    const r = ln.getBoundingClientRect();
    const top = r.top - pr.top + this.src.scrollTop;
    const pad = (parseFloat(getComputedStyle(code).paddingLeft) || 0) * (this.tab.zoom || 1);
    const left = code.getBoundingClientRect().left - pr.left + this.src.scrollLeft + pad;
    return { lh: r.height / Math.max(1, this.srcLines) || 20, top, left };
  }

  /** 每一行在源码文本里的起始偏移 */
  lineStarts() {
    const tn = this.srcBox.querySelector('.code')?.firstChild;
    if (!tn) return [0];
    if (!this.srcStarts) {
      const s = [0];
      const t = tn.data;
      for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) s.push(i + 1);
      this.srcStarts = s;
    }
    return this.srcStarts;
  }

  /** 源码第 line 行（从 0 开始）在源码滚动容器里的位置 { top, h, x }；x 是第 col 个字符前面的横坐标 */
  srcLineBox(line, col = 0) {
    const tn = this.srcBox.querySelector('.code')?.firstChild;
    const { lh, top, left } = this.srcMetrics();
    line = Math.max(0, Math.min(Math.floor(line), (this.srcLines || 1) - 1));
    const fallback = { top: top + line * lh, h: lh, x: left };
    if (!tn) return fallback;
    const starts = this.lineStarts();
    const a = starts[line] ?? 0;
    // 行尾（不含换行符）
    const b = line + 1 < starts.length ? starts[line + 1] - 1 : tn.length;
    if (b <= a) return fallback;
    const c = Math.max(0, Math.min(col, b - a));
    // 直接量插入点（折叠的 Range）：字符矩形的左边只在从左到右的文字里是“字符前”，
    // 希伯来文、阿拉伯文等从右向左的文字正好相反
    const r = document.createRange();
    r.setStart(tn, a + c);
    r.collapse(true);
    let rect = r.getClientRects()[0];
    let x;
    if (rect && rect.height) {
      x = rect.left;
    } else {
      // 量不到插入点时按字符矩形估算（只对从左到右的文字准确）
      if (c < b - a) { r.setStart(tn, a + c); r.setEnd(tn, a + c + 1); }
      else { r.setStart(tn, b - 1); r.setEnd(tn, b); }
      rect = r.getClientRects()[0];
      if (!rect || !rect.height) return fallback;
      x = c < b - a ? rect.left : rect.right;
    }
    const pr = this.src.getBoundingClientRect();
    return { top: rect.top - pr.top + this.src.scrollTop, h: rect.height, x: x - pr.left + this.src.scrollLeft };
  }

  scrollSourceTo(line, behavior = 'instant') {
    const { lh, top } = this.srcMetrics();
    this.src.scrollTo({ top: Math.max(0, top + line * lh - 8), behavior });
  }

  /** 双击跳源码（F2-02）：切到源码（分屏时留在分屏），光标放到第 line 行行首，这一行滚到视口上部并闪一下 */
  revealSource(line, col = 0) {
    if (!this.data) return;
    if (this.tab.mode === 'read') this.setMode('source');
    this.buildSource();
    this.srcCursor = Math.max(0, Math.min(Math.floor(line), (this.srcLines || 1) - 1));
    this.srcCol = Math.max(0, col | 0);
    const box = this.placeSrcCursor();
    this.userTouched = true;
    // 横向滚过头时，让光标露出来
    let left = this.src.scrollLeft;
    if (box.x < left + 8 || box.x > left + this.src.clientWidth - 24) left = Math.max(0, box.x - 48);
    this.src.scrollTo({ top: Math.max(0, box.top - this.src.clientHeight / 3), left, behavior: 'instant' });
    flash(this.srcHl);
    this.src.focus({ preventScroll: true });
    this.saveLine();
  }

  /** 画出源码视图的当前行底色和光标 */
  placeSrcCursor() {
    const box = this.srcLineBox(this.srcCursor, this.srcCol);
    const s = this.srcHl.style;
    s.top = box.top + 'px';
    s.height = box.h + 'px';
    s.width = Math.max(this.src.clientWidth, this.srcBox.scrollWidth) + 'px';
    this.srcHl.hidden = false;
    const c = this.srcCaret;
    c.style.top = box.top + 'px';
    c.style.height = box.h + 'px';
    c.style.left = box.x + 'px';
    c.hidden = false;
    // 每次移动后重新开始闪烁，移动时光标保持可见
    c.classList.remove('blink');
    void c.offsetWidth;
    c.classList.add('blink');
    return box;
  }

  hideSrcCursor() {
    this.srcCursor = null;
    this.srcHl.hidden = true;
    this.srcCaret.hidden = true;
  }

  /** 在源码视图里单击：光标移到点中的字符前（拖选文字时不动） */
  onSourceClick(e) {
    if (e.button !== 0 || !this.srcBuilt || !this.data) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && String(sel)) return;
    const tn = this.srcBox.querySelector('.code')?.firstChild;
    if (!tn) return;
    const r = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
    let line, col = 0;
    if (r && r.startContainer === tn) {
      const starts = this.lineStarts();
      const off = r.startOffset;
      let lo = 0, hi = starts.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] <= off) lo = m + 1; else hi = m; }
      line = lo - 1;
      col = off - starts[line];
    } else {
      // 点在行号或空白处：按纵坐标取行，光标放行首
      const { lh, top } = this.srcMetrics();
      const y = e.clientY - this.src.getBoundingClientRect().top + this.src.scrollTop;
      line = Math.max(0, Math.min((this.srcLines || 1) - 1, Math.floor((y - top) / lh)));
    }
    this.srcCursor = line;
    this.srcCol = col;
    this.placeSrcCursor();
  }

  /** 块元素里点中的位置对应的源码行：代码块按行精确换算，其他块按纵向比例在起止行之间估算 */
  lineAt(blk, y) {
    const a = Number(blk.getAttribute('data-line'));
    // 非 Markdown 文件整篇包在一个围栏代码块里渲染，比源码多出开头那一行
    const off = this.data.kind === 'markdown' ? 0 : -1;
    const code = blk.classList.contains('code-block') ? blk.querySelector('.code-body code') : null;
    let line = a;
    if (code) {
      const n = (code.textContent.match(/\n/g) || []).length + 1;
      const r = code.getBoundingClientRect();
      const i = Math.floor((y - r.top) / Math.max(1, r.height / n));
      line = a + 1 + Math.max(0, Math.min(n - 1, i));
    } else {
      const end = Number(blk.getAttribute('data-line-end'));
      if (end > a + 1) {
        const r = blk.getBoundingClientRect();
        const f = Math.max(0, Math.min(0.999, (y - r.top) / Math.max(1, r.height)));
        line = a + Math.floor(f * (end - a));
      }
    }
    return Math.max(0, line + off);
  }

  /**
   * 图片或图表在源码里的行：图表取代码第一行；图片取渲染时记下的源码行（render.js 的 imgLines），
   * 没有记下的按它在所在块里的纵向位置估算
   */
  lineOfFigure(fig) {
    if (!this.data || this.gated) return null;
    // 分行写的并排图片、HTML 块里的图片各自定位
    const own = fig.getAttribute('data-src-line');
    if (own != null && this.content.contains(fig)) return Number(own);
    const blk = fig.matches('[data-line]') ? fig : fig.closest('[data-line]');
    if (!blk || !this.content.contains(blk)) return null;
    if (blk.classList.contains('mermaid-block')) {
      const off = this.data.kind === 'markdown' ? 1 : 0;
      return Math.max(0, Number(blk.getAttribute('data-line')) + off);
    }
    const r = fig.getBoundingClientRect();
    return this.lineAt(blk, r.top + r.height / 2);
  }

  // ---------- 位置 ----------
  currentLine() {
    if (!this.data) return this.tab.line || 0;
    if (this.tab.mode === 'source') {
      const { lh, top } = this.srcMetrics();
      return Math.max(0, (this.src.scrollTop - top) / lh);
    }
    return this.map.currentLine();
  }

  /** 按源码行号定位（会话恢复、命令行行号、模式切换）；图表绘制完成后的重新定位也按这一行 */
  scrollToLine(line, behavior = 'instant') {
    this.targetLine = line;
    if (this.tab.mode !== 'source') this.map.scrollToLine(line, behavior);
    if (this.tab.mode !== 'read') this.scrollSourceTo(line, behavior);
  }

  /** 跳到页面里的某个元素（目录、锚点、查找）：折叠的 details 先展开；分屏时源码一起跳 */
  goToElement(target, { smooth = true, offset = 12 } = {}) {
    this.touch();
    openDetails(target);
    const behavior = smooth ? 'smooth' : 'instant';
    if (this.tab.mode !== 'source') this.read.scrollTo({ top: Math.max(0, this.map.top(target) - offset), behavior });
    if (this.tab.mode !== 'read') {
      const ln = Number(target.closest('[data-line]')?.getAttribute('data-line'));
      if (Number.isFinite(ln)) this.scrollSourceTo(ln, behavior);
    }
  }

  // ---------- 站内跳转的前进后退（Alt+← / Alt+→、鼠标侧键） ----------
  pushHistory() {
    if (!this.data) return;
    const line = this.currentLine();
    const last = this.back[this.back.length - 1];
    if (last == null || Math.abs(last - line) > 0.5) this.back.push(line);
    if (this.back.length > 50) this.back.shift();
    this.fwd = [];
  }

  goBack() { return this.stepHistory(this.back, this.fwd); }
  goForward() { return this.stepHistory(this.fwd, this.back); }

  stepHistory(from, to) {
    if (!this.data || !from.length) return false;
    to.push(this.currentLine());
    this.touch();
    this.scrollToLine(from.pop(), 'smooth');
    return true;
  }

  /** 切换标签时：隐藏前记住像素位置，显示后原样恢复 */
  beforeHide() {
    // 切走标签：还没弹出的大图不再弹出，已经打开的一起关闭
    clearTimeout(this.lbTimer);
    closeLightboxOf(this);
    if (this.data) this.tab.line = this.currentLine();
    this.saved = { read: this.read.scrollTop, src: this.src.scrollTop };
    linkTip(null);
  }

  afterShow() {
    this.map.invalidate();
    if (this.saved) {
      this.read.scrollTop = this.saved.read;
      this.src.scrollTop = this.saved.src;
      this.targetLine = this.tab.line || 0;
    } else if (this.data) {
      this.scrollToLine(this.tab.line || 0);
    }
  }

  // ---------- 模式与缩放 ----------
  applyMode() { this.el.dataset.mode = this.tab.mode; }

  setMode(mode) {
    if (mode === this.tab.mode) return;
    const line = this.currentLine();
    this.tab.mode = mode;
    if (mode !== 'read') this.buildSource();
    this.applyMode();
    this.map.invalidate();
    this.tab.line = line;
    this.scrollToLine(line);
    if (this.srcCursor != null && mode !== 'read') this.placeSrcCursor();
    this.hooks.changed(this, true);
    this.hooks.status(this);
  }

  applyZoom() { this.el.style.setProperty('--zoom', String(this.tab.zoom || 1)); }

  setZoom(z) {
    z = Math.round(Math.min(3, Math.max(0.5, z)) * 10) / 10;
    if (z === this.tab.zoom) return;
    const line = this.currentLine();
    this.tab.zoom = z;
    this.applyZoom();
    this.map.invalidate();
    this.scrollToLine(line);
    if (this.srcCursor != null && this.tab.mode !== 'read') this.placeSrcCursor();
    this.hooks.changed(this, true);
    this.hooks.status(this);
  }

  // ---------- 统计 ----------
  computeStats() {
    const d = this.data;
    if (!d) { this.stats = null; return; }
    if (d.kind !== 'markdown') {
      let n = 1;
      for (let i = d.text.indexOf('\n'); i >= 0; i = d.text.indexOf('\n', i + 1)) n++;
      this.stats = { lines: n };
      return;
    }
    // 没渲染的大文档按源码粗略统计
    const text = this.gated ? d.text : visibleText(this.content, STATS_SKIP);
    const cjk = (text.match(CJK_RE) || []).length;
    const words = (text.replace(CJK_RE, ' ').match(WORD_RE) || []).length;
    this.stats = { chars: cjk + words, minutes: Math.max(1, Math.round(cjk / 400 + words / 200)) };
  }

  // ---------- 链接、按钮、图片和图表 ----------
  onClick(e) {
    const act = e.target.closest('[data-act]');
    if (act && this.content.contains(act)) {
      if (act.dataset.act === 'source') this.setMode('source');
      else if (act.dataset.act === 'render') { this.forceRender = true; this.render(); this.hooks.status(this); }
      return;
    }
    const copy = e.target.closest('.code-copy');
    if (copy) {
      const code = copy.closest('.code-block')?.querySelector('pre code');
      navigator.clipboard.writeText(code ? code.textContent : '').then(() => {
        copy.textContent = '已复制';
        setTimeout(() => { copy.textContent = '复制'; }, 1200);
      }, () => toast('复制失败', { error: true }));
      return;
    }
    const a = e.target.closest('a');
    if (a && this.content.contains(a)) {
      e.preventDefault();
      this.followLink((a.getAttribute('href') || '').trim());
      return;
    }
    // 看大图（F2-05）：稍等一下再打开，双击（跳源码）时不打开
    const zoomable = e.target.closest('img, .mermaid-block');
    if (zoomable && this.content.contains(zoomable) && !e.target.closest('.mermaid-error')) {
      clearTimeout(this.lbTimer);
      if (e.detail > 1) return;
      if (zoomable.matches('.mermaid-block') && !zoomable.querySelector('.mermaid-svg svg')) return;
      this.lbTimer = setTimeout(() => {
        const line = this.lineOfFigure(zoomable);
        openLightbox(zoomable, line == null ? { owner: this } : { owner: this, onSource: () => this.revealSource(line) });
      }, 220);
    }
  }

  followLink(href) {
    if (!href) return;
    if (href.startsWith('#')) {
      this.pushHistory();
      this.scrollToAnchor(href.slice(1));
      return;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      invoke('open_external', { url: href }).catch((err) => toast(String(err), { error: true }));
      return;
    }
    // 自定义协议（vscode:、obsidian: 等）：确认后交给系统里注册的程序（§6.3）
    const sch = URI_SCHEME.exec(href);
    if (sch && !ABS_LOCAL.test(href) && sch[1].toLowerCase() !== 'file') {
      invoke('open_uri', { url: href }).catch((err) => toast(String(err), { error: true }));
      return;
    }
    const [p, h] = splitHash(href);
    const local = toLocalPath(p, dirname(this.tab.path));
    if (!local) { toast('不支持的链接：' + href, { error: true }); return; }
    if (isDocPath(local)) {
      this.hooks.openDoc(local, h);
    } else {
      invoke('open_local', { path: local }).catch((err) => toast(String(err), { error: true }));
    }
  }

  onDblClick(e) {
    if (!this.data || this.gated) return;
    if (e.target.closest('a, button, input, summary, .doc-gate')) return;
    clearTimeout(this.lbTimer);
    const blk = e.target.closest('[data-line]');
    if (!blk || !this.content.contains(blk)) return;
    const line = this.lineAt(blk, e.clientY);
    window.getSelection()?.removeAllRanges();
    this.revealSource(line);
  }

  /** 鼠标停在链接上时，在左下角显示链接去向（像浏览器的状态栏） */
  onHover(e) {
    const a = e.target.closest('a[href]');
    if (!a || !this.content.contains(a)) return;
    const href = a.getAttribute('href').trim();
    let tip = href;
    try { tip = decodeURI(href); } catch { /* 保留原样 */ }
    if (href.startsWith('#')) tip = '本页 · ' + tip;
    else if (!/^(https?:|mailto:)/i.test(href) && !(URI_SCHEME.test(href) && !ABS_LOCAL.test(href))) {
      const local = toLocalPath(splitHash(href)[0], dirname(this.tab.path));
      if (local) tip = local + (splitHash(href)[1] ? '#' + splitHash(href)[1] : '');
    }
    linkTip(tip);
  }

  /** 按 id 或 name 找锚点，兼容百分号编码和 GitHub 风格的 slug */
  findAnchor(id) {
    let raw = id;
    try { raw = decodeURIComponent(id); } catch { /* 保留原样 */ }
    const q = (v) => this.content.querySelector(`[id="${CSS.escape(v)}"]`) || this.content.querySelector(`[name="${CSS.escape(v)}"]`);
    return q(raw) || q(slugify(raw));
  }

  scrollToAnchor(id) {
    const target = this.findAnchor(id);
    if (!target) {
      let raw = id;
      try { raw = decodeURIComponent(id); } catch { /* 保留原样 */ }
      toast('找不到锚点：' + raw);
      return;
    }
    this.goToElement(target);
    this.flashAnchor(target);
  }

  /** 锚点跳到的块闪一下，免得找不到（脚注、表格里的锚点尤其需要） */
  flashAnchor(target) {
    const blk = target.closest(FLASH_BLOCK) || target;
    if (this.tab.mode !== 'source' && this.content.contains(blk)) flash(blk);
  }

  dispose() {
    this.saveLine.cancel();
    this.refreshSoon.cancel();
    clearTimeout(this.lbTimer);
    closeLightboxOf(this);
    this.io.disconnect();
    this.map.dispose();
    this.el.remove();
  }
}
