// 右侧批注栏（F4-02、F4-03）：每个文档视图一个，放在阅读视图的滚动容器里，跟正文一起滚动。
// - 顶部是“全文意见”区（以及失去定位的批注），下面的卡片和正文里的批注位置对齐；卡片重叠时依次往下排，
//   激活的卡片对齐自己的位置，其余的向上、向下让开
// - 正文里的标记：文字批注用 CSS Custom Highlight（不改动文档 DOM）；整块、表格单元格、图表元素加类名；
//   修改建议在原文后面插一个没有文字的占位元素，用 ::after 显示新文字（不进字数统计、查找和复制）
// - 窗口宽度小于 1100px、或阅读视图太窄（分屏）时批注栏收起，批注改在左侧栏的“批注”面板里看
import { t as uiText } from './i18n.js';
import { shortcutHint } from './shortcuts.js';
import { el } from './util.js';
import { showMenu } from './menu.js';
import { ui } from './comments.js';
import { cardEl, bindCards, agentNamesSig } from './cards.js';
import { findDiagramTarget } from './chart-elements.js';
import { aiBar, onAiBar, reviewMenu, storageMenu } from './handoff.js';

export const RAIL_W = 300;
/** 窗口宽度小于这个值时批注栏收起（PRD F4-02） */
export const WIDE_MIN = 1100;
/** 放下批注栏后正文至少要有这么宽 */
const CONTENT_MIN = 440;
const GAP = 8;
const HL = !!(window.CSS && CSS.highlights && window.Highlight);
const HL_NAMES = ['postil-cmt', 'postil-cmt-on', 'postil-cmt-del', 'postil-cmt-done', 'postil-cmt-draft'];
const exporting = () => document.documentElement.classList.contains('export-prepare');

/** 清掉正文里的批注高亮（当前标签不是文档时） */
export function clearPaint() {
  if (HL) for (const n of HL_NAMES) CSS.highlights.delete(n);
}

/** 新建批注时浮出的输入框（composer.js）登记在这里，批注栏据此画出待批注的位置 */
export const drafts = { view: null, range: null, el: null };

export class Rail {
  constructor(cm) {
    this.cm = cm;
    this.v = cm.v;
    this.el = el('aside', 'rail', { 'aria-label': uiText("main.comments-panel") });
    this.head = el('div', 'rail-head');
    // 交给 AI：复制为提示词、审阅文件（F5.1 ①②）
    this.ai = aiBar();
    this.ai.addEventListener('click', (e) => onAiBar(e, this.cm));
    // 原文模式：AI 修改文件时删掉的批注历史入口（F4.3）
    this.histBar = el('div', 'cmt-history-bar');
    this.histBar.hidden = true;
    this.histBar.addEventListener('click', (e) => { if (e.target.closest('[data-act="history"]')) this.cm.openHistory(); });
    this.docBox = el('div', 'rail-doc');
    this.cardsBox = el('div', 'rail-cards');
    this.el.append(this.head, this.ai, this.histBar, this.docBox, this.cardsBox);
    this.v.read.append(this.el);
    this.on = false;
    /** id → { el, sig } */
    this.cards = new Map();
    this.marked = [];
    this.inserted = [];
    this.layoutRaf = 0;
    this.ro = new ResizeObserver(() => this.resized());
    this.ro.observe(this.v.content);
    this.ro.observe(this.docBox);
    this.ro.observe(this.histBar);
    // 窗口、侧栏、分屏改变了阅读视图的宽度：重新判断放不放得下批注栏
    this.ro.observe(this.v.read, { box: 'border-box' });
    // 输入回复时卡片变高：重新排版
    this.el.addEventListener('input', () => this.layoutSoon());
    this.head.addEventListener('click', (e) => this.onHead(e));
    bindCards(this.el, () => this.cm);
  }

  drafting() { return drafts.view === this.v; }

  /** 窗口和阅读视图够宽，放得下批注栏 */
  wide() {
    return window.innerWidth >= WIDE_MIN && this.v.read.clientWidth >= RAIL_W + CONTENT_MIN;
  }

  shouldShow() {
    const v = this.v, cm = this.cm;
    // 后台标签量不出宽度：保持原样，切回来时再判断
    if (!v.visible()) return this.on;
    if (!v.data || v.gated || v.error || v.tab.mode === 'source' || !ui.railOpen) return false;
    // 先看有没有要显示的批注（或已移除的原文批注历史），最后才量宽度（量宽度会强制排版）
    if (!cm.error && !cm.list.some((c) => cm.shown(c)) && !cm.history.length) return false;
    return this.wide();
  }

  setOn(on) {
    if (on === this.on) return;
    const v = this.v;
    // 批注栏占掉宽度后正文重新排版：保持视口顶部的行不变
    const line = v.data && v.visible() && v.tab.mode !== 'source' ? v.map.currentLine() : null;
    this.on = on;
    v.el.classList.toggle('rail-on', on);
    v.map.invalidate();
    if (line != null) v.map.scrollToLine(line);
  }

  /** 批注、激活、模式、窗口宽度变了：重画卡片、正文里的标记和高亮，重新排版 */
  update({ focus = false } = {}) {
    if (this.v.disposed) return;
    this.setOn(this.shouldShow());
    this.mark();
    this.paint();
    if (this.on) {
      this.renderHead();
      this.renderCards();
      this.layout();
      if (focus) this.focusCard(this.cm.active);
    }
  }

  // ---------- 卡片 ----------
  renderHead() {
    const cm = this.cm;
    const n = cm.counts();
    const parts = [
      el('span', 'rail-title', { text: uiText("composer.comments") }),
      el('span', 'rail-count', { text: n.open ? uiText("rail.1-to-be-processed", n.open) : n.total ? uiText("rail.all-solved") : '' }),
    ];
    if (cm.storage === 'inline') {
      parts.push(el('button', 'cmt-storage-chip', {
        type: 'button', 'data-act': 'storage', text: uiText("commentlist.original"),
        title: uiText("commentlist.current-document-using-original-language-html-comment"),
      }));
    }
    parts.push(
      el('span', 'rail-fill'),
      el('button', 'rail-btn', { type: 'button', 'data-act': 'doc-add', text: uiText("commentlist.full-comments"), title: uiText("commentlist.add-comments-for-full-text") }),
      el('button', 'rail-btn icon', { type: 'button', 'data-act': 'menu', title: uiText("cards.more"), 'aria-label': uiText("cards.more"), text: '⋯' }),
      el('button', 'rail-btn icon', { type: 'button', 'data-act': 'hide', title: uiText("rail.close-the-comment-bar"), 'aria-label': uiText("rail.close-the-comment-bar"), text: '✕' }),
    );
    this.head.replaceChildren(...parts);
    // 有待处理的批注才显示“交给 AI”（显示与否不影响卡片和正文的对齐：卡片按自己的容器位置排）
    this.ai.hidden = !!cm.error || !n.open;
    const hn = cm.history.length;
    this.histBar.hidden = !!cm.error || !hn;
    if (!this.histBar.hidden) {
      this.histBar.replaceChildren(
        el('span', 'cmt-hist-text', { text: uiText("commentlist.ai-removed-1-notes", hn) }),
        el('button', 'cmt-hist-btn', { type: 'button', 'data-act': 'history', text: uiText("commentlist.view-history") }),
      );
    }
  }

  onHead(e) {
    const a = e.target.closest('[data-act]');
    if (!a) return;
    const act = a.dataset.act;
    if (act === 'doc-add') this.v.hooks.compose && this.v.hooks.compose(this.v, { document: true }, a.getBoundingClientRect());
    else if (act === 'storage') storageMenu(this.cm, a.getBoundingClientRect());
    else if (act === 'hide') this.v.hooks.railToggle && this.v.hooks.railToggle(false);
    else if (act === 'menu') this.menu(a);
  }

  menu(btn) {
    const cm = this.cm;
    const n = cm.counts();
    const r = btn.getBoundingClientRect();
    const pos = { x: r.right - 220, y: r.bottom + 4 };
    const items = [
      { label: uiText("main.show-resolved-comments"), checked: ui.status !== 'open', action: () => setStatus(ui.status === 'open' ? 'all' : 'open') },
      { sep: true },
      { label: uiText("commentlist.solve-all-1", n.open), disabled: !n.open, action: () => cm.resolveAll() },
      { label: uiText("commentlist.remove-all-resolved-comments-1", n.resolved), disabled: !n.resolved, action: () => cm.deleteResolved() },
      { label: uiText('comment-report.export-all'), disabled: !n.total, action: () => cm.exportAll() },
      { sep: true },
      { label: uiText("commentlist.copy-as-prompt"), kbd: shortcutHint('copyPrompt'), disabled: !n.open, action: () => cm.copyPrompt() },
      { label: uiText("commentlist.reviewing-documents"), action: () => reviewMenu(cm, pos) },
      { sep: true },
      { label: uiText("commentlist.storage-mode"), note: cm.storage === 'inline' ? uiText("commentlist.inline-comments") : uiText("commentlist.sidecar-file"), action: () => storageMenu(cm, pos) },
    ];
    if (cm.history.length) {
      items.push({ label: uiText("commentlist.inline-comment-history-1", cm.history.length), action: () => cm.openHistory() });
    }
    items.push(
      { sep: true },
      { label: uiText("rail.close-the-comment-bar"), action: () => this.v.hooks.railToggle && this.v.hooks.railToggle(false) },
    );
    showMenu(items, pos);
  }

  renderCards() {
    const cm = this.cm;
    const docCards = [];
    const lost = [];
    const keep = new Set();
    if (cm.error) {
      const e = el('div', 'rail-error');
      e.append(el('b', '', { text: uiText("rail.comment-file-cannot-be-read") }), el('div', '', { text: cm.error }), el('div', 'rail-error-tip', { text: uiText("rail.the-comment-cannot-be-added-or-modified") }));
      this.docBox.replaceChildren(e);
      this.cardsBox.replaceChildren();
      this.cards.clear();
      return;
    }
    const positioned = [];
    for (const c of cm.list) {
      if (!cm.shown(c)) continue;
      const card = this.card(c);
      keep.add(c.id);
      if (c.scope === 'document') docCards.push(card);
      else if (!cm.loc.has(c.id)) lost.push(card);
      else positioned.push(card);
    }
    for (const [id, rec] of this.cards) if (!keep.has(id)) { rec.el.remove(); this.cards.delete(id); }
    const want = [];
    if (docCards.length) want.push({ cls: 'rail-sec', title: uiText("rail.full-views-1", docCards.length), cards: docCards });
    if (lost.length) want.push({ cls: 'rail-sec lost', title: uiText("rail.lost-location-1", lost.length), cards: lost });
    // 结构没变就不动，免得打断正在输入的回复
    const cur = [...this.docBox.children];
    const same = want.length === cur.length && want.every((w, i) => cur[i].className === w.cls && cur[i].firstChild.textContent === w.title &&
      cur[i].childNodes.length === w.cards.length + 1 && w.cards.every((c, j) => cur[i].childNodes[j + 1] === c));
    if (!same) {
      this.docBox.replaceChildren(...want.map((w) => {
        const sec = el('section', w.cls);
        sec.append(el('div', 'rail-sec-title', { text: w.title, title: w.cls.includes('lost') ? uiText("rail.original-text-not-found-can-be-reassigned") : '' }), ...w.cards);
        return sec;
      }));
    }
    for (const card of positioned) if (card.parentNode !== this.cardsBox) this.cardsBox.append(card);
  }

  /** 一张卡片；内容没变就沿用原来的元素（保留输入框里的文字和焦点） */
  card(c) {
    const cm = this.cm;
    const r = cm.loc.get(c.id);
    const ed = cm.editing && cm.editing.id === c.id ? `${cm.editing.mode}:${cm.editing.mid || ''}` : '';
    const sig = JSON.stringify([c, ed, r ? r.exact : null, !!r, agentNamesSig()]);
    const old = this.cards.get(c.id);
    // 激活只切换类名，不重画（保留焦点，点击不会落空）
    if (old && old.sig === sig) { old.el.classList.toggle('active', c.id === cm.active); return old.el; }
    const node = cardEl(cm, c, { variant: 'rail', active: c.id === cm.active });
    if (old) {
      if (old.el.parentNode) old.el.replaceWith(node);
      node.style.transform = old.el.style.transform;
    }
    this.cards.set(c.id, { el: node, sig });
    return node;
  }

  focusCard(id) {
    if (!id) return;
    const rec = this.cards.get(id);
    if (rec && rec.el.isConnected && !rec.el.contains(document.activeElement)) rec.el.focus({ preventScroll: true });
  }

  /** 解决、删除之后焦点交给哪一张（按位置的下一张，没有就上一张） */
  neighbor(id) {
    const list = this.cm.ordered().map((c) => c.id);
    const i = list.indexOf(id);
    if (i < 0) return null;
    return list[i + 1] || list[i - 1] || null;
  }

  // ---------- 和正文对齐 ----------
  /** 批注在正文里的位置（客户区纵坐标）；看不见时返回 null */
  anchorClientTop(id) {
    const r = this.cm.loc.get(id);
    if (!r) return null;
    if (r.range) {
      const rects = r.range.getClientRects();
      for (const q of rects) if (q.width || q.height) return q.top;
      const b = r.range.startContainer.parentElement;
      return b ? visibleTop(b) : null;
    }
    const t = r.target || r.el;
    return t && t.isConnected ? visibleTop(t) : null;
  }

  resized() {
    if (this.v.disposed || !this.v.visible() || !this.v.data || exporting()) return;
    if (this.shouldShow() !== this.on) this.update();
    else this.layoutSoon();
  }

  layoutSoon() {
    if (!this.on || this.layoutRaf) return;
    this.layoutRaf = requestAnimationFrame(() => { this.layoutRaf = 0; this.layout(); });
  }

  layout() {
    if (!this.on) return;
    const sc = this.v.read;
    const sr = sc.getBoundingClientRect();
    if (!sr.height) return;
    const boxTop = this.cardsBox.getBoundingClientRect().top;
    const items = [];
    for (const [id, rec] of this.cards) {
      if (rec.el.parentNode !== this.cardsBox) continue;
      const y = this.anchorClientTop(id);
      if (y == null) { rec.el.style.visibility = 'hidden'; continue; }
      rec.el.style.visibility = '';
      items.push({ id, el: rec.el, want: y - boxTop - 2, h: rec.el.offsetHeight });
    }
    items.sort((a, b) => a.want - b.want);
    const k = items.findIndex((it) => it.id === this.cm.active);
    // 激活的卡片对齐自己的位置；它前面的往上让，后面的往下排
    const place = (from) => {
      let bottom = -Infinity;
      for (let i = from; i < items.length; i++) {
        const it = items[i];
        it.top = Math.max(it.want, bottom + GAP, 0);
        bottom = it.top + it.h;
      }
    };
    if (k >= 0) {
      items[k].top = Math.max(0, items[k].want);
      let top = items[k].top;
      for (let i = k - 1; i >= 0; i--) {
        const it = items[i];
        it.top = Math.min(it.want, top - GAP - it.h);
        top = it.top;
      }
      if (items[0].top < 0) {
        // 上面放不下：前面的卡片从顶上紧挨着排，激活的卡片尽量靠近自己的位置
        let t = 0;
        for (let i = 0; i < k; i++) { items[i].top = t; t += items[i].h + GAP; }
        items[k].top = Math.max(items[k].want, t);
      }
      let bottom = items[k].top + items[k].h;
      for (let i = k + 1; i < items.length; i++) {
        const it = items[i];
        it.top = Math.max(it.want, bottom + GAP);
        bottom = it.top + it.h;
      }
    } else {
      place(0);
    }
    let max = 0;
    for (const it of items) {
      it.el.style.transform = `translateY(${Math.round(it.top)}px)`;
      max = Math.max(max, it.top + it.h);
    }
    this.cardsBox.style.height = Math.ceil(max + 24) + 'px';
  }

  // ---------- 正文里的标记 ----------
  /** 图表元素批注：Mermaid 节点、连线（画出来之后才有），表格单元格 */
  elementTarget(c, r) {
    const e = c.anchor && c.anchor.element;
    if (!e || !r.el) return null;
    if (e.type === 'table-cell') {
      const table = r.el.matches('table') ? r.el : r.el.querySelector('table');
      if (!table) return null;
      const cell = table.rows[e.row] && table.rows[e.row].cells[e.col];
      const same = (td) => td && normText(td) === normText({ textContent: e.text || '' });
      if (same(cell)) return cell;
      // 行列变了：按文字找（唯一的一个）
      const hits = [...table.querySelectorAll('td, th')].filter(same);
      if (hits.length === 1) return hits[0];
      r.exact = false;
      return cell || null;
    }
    const target = findDiagramTarget(r.el, e, r);
    // 近邻同类图只是候选。绘制完成后仍无此元素，则不把整张候选图当作定位结果。
    r.missing = !target && r.how === 'block' && !!r.el.querySelector('.mermaid-svg > svg');
    return target;
  }

  /** 图表画好之后：补上图表元素的标记，重新对齐 */
  diagramsDrawn() {
    const cm = this.cm;
    let any = false;
    for (const c of cm.list) {
      if (c.scope !== 'element') continue;
      const r = cm.loc.get(c.id);
      if (r && r.el && r.el.classList.contains('mermaid-block') && !(r.target && r.target.isConnected)) {
        r.target = this.elementTarget(c, r);
        if (r.missing) cm.loc.delete(c.id);
        any = true;
      }
    }
    if (any) this.update();
    else this.layoutSoon();
  }

  unmark() {
    for (const e of this.marked) e.classList.remove('cmt-block', 'cmt-cell', 'cmt-el', 'cmt-on', 'cmt-done');
    this.marked = [];
    if (this.inserted.length) {
      const parents = new Set();
      for (const s of this.inserted) { if (s.parentNode) parents.add(s.parentNode); s.remove(); }
      for (const p of parents) p.normalize();
      this.inserted = [];
      this.cm.idx = null;
    }
  }

  mark() {
    this.unmark();
    const cm = this.cm, v = this.v;
    if (!v.data || v.gated) return;
    const add = (e, cls, on, done) => {
      e.classList.add(cls);
      if (on) e.classList.add('cmt-on');
      if (done) e.classList.add('cmt-done');
      this.marked.push(e);
    };
    for (const c of cm.list) {
      if (!cm.shown(c)) continue;
      const r = cm.loc.get(c.id);
      if (!r) continue;
      const on = c.id === cm.active, done = c.status === 'resolved';
      if (r.target) add(r.target, r.target.matches('td, th') ? 'cmt-cell' : 'cmt-el', on, done);
      else if (!r.range && r.el) add(r.el, 'cmt-block', on, done);
      if (r.range && c.kind === 'suggestion' && c.suggestion && c.status !== 'resolved') this.insertPreview(c, r);
    }
    if (drafts.view === v && drafts.el) add(drafts.el, drafts.el.matches('td, th') ? 'cmt-cell' : drafts.el.closest('svg') ? 'cmt-el' : 'cmt-block', true, false);
    if (this.inserted.length) cm.idx = null;
  }

  /** 修改建议：原文后面插一个占位元素显示新文字 */
  insertPreview(c, r) {
    const range = r.range;
    let node = range.endContainer, off = range.endOffset;
    if (node.nodeType !== 3 || !node.parentNode) return;
    if (off < node.data.length) node.splitText(off);
    const span = el('span', 'cmt-ins', { 'data-id': c.id, 'data-text': c.suggestion.replace || '', 'aria-hidden': 'true' });
    node.parentNode.insertBefore(span, node.nextSibling);
    this.inserted.push(span);
  }

  /** 正文里的高亮（CSS Custom Highlight，一个窗口共用一套，只画当前标签的） */
  paint() {
    if (!HL || !this.v.visible() || exporting()) return;
    const cm = this.cm;
    const sets = { 'postil-cmt': [], 'postil-cmt-on': [], 'postil-cmt-del': [], 'postil-cmt-done': [], 'postil-cmt-draft': [] };
    if (this.v.tab.mode !== 'source' && this.v.data && !this.v.gated) {
      for (const c of cm.list) {
        if (!cm.shown(c)) continue;
        const r = cm.loc.get(c.id);
        if (!r || !r.range) continue;
        if (c.status === 'resolved') sets['postil-cmt-done'].push(r.range);
        else sets[c.id === cm.active ? 'postil-cmt-on' : 'postil-cmt'].push(r.range);
        if (c.kind === 'suggestion' && c.suggestion && c.status !== 'resolved') sets['postil-cmt-del'].push(r.range);
      }
      if (drafts.view === this.v && drafts.range) sets['postil-cmt-draft'].push(drafts.range);
    }
    const prio = { 'postil-cmt': 1, 'postil-cmt-done': 1, 'postil-cmt-on': 2, 'postil-cmt-del': 3, 'postil-cmt-draft': 4 };
    for (const [name, list] of Object.entries(sets)) {
      if (!list.length) { CSS.highlights.delete(name); continue; }
      const h = new Highlight(...list);
      h.priority = prio[name];
      CSS.highlights.set(name, h);
    }
  }

  hidden() {
    cancelAnimationFrame(this.layoutRaf);
    this.layoutRaf = 0;
  }

  state() {
    const out = [];
    for (const [id, rec] of this.cards) {
      const r = rec.el.getBoundingClientRect();
      out.push({ id, top: r.top, bottom: r.bottom, anchorTop: this.anchorClientTop(id), inDoc: this.docBox.contains(rec.el), visible: !!rec.el.offsetParent && rec.el.style.visibility !== 'hidden' });
    }
    return { on: this.on, wide: this.v.visible() ? this.wide() : null, boxTop: this.cardsBox.getBoundingClientRect().top, gap: GAP, cards: out };
  }

  dispose() {
    cancelAnimationFrame(this.layoutRaf);
    this.ro.disconnect();
    this.unmark();
  }
}

function normText(e) { return String(e.textContent || '').replace(/\s+/g, ' ').trim(); }

/** 元素的纵坐标；在折叠的 details 里时取 details 的位置 */
function visibleTop(e) {
  const r = e.getBoundingClientRect();
  if (r.width || r.height) return r.top;
  const d = e.closest('details:not([open])');
  return d ? d.getBoundingClientRect().top : null;
}

/** 批注的状态筛选（批注栏和列表共用）：open 待处理 · resolved 已解决 · all 全部 */
export function setStatus(s) {
  ui.status = s;
  for (const f of statusSubs) f(s);
}
const statusSubs = new Set();
export function onStatus(fn) { statusSubs.add(fn); }
