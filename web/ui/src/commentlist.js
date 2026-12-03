// 左侧栏的“批注”面板（F4-05）：当前文档的全部批注，按状态、类型、优先级、作者筛选，按位置或时间排序；
// 分组：全文意见、正文里的批注、失去定位。批注栏收起时（窗口窄于 1100px、分屏、源码模式），这里的卡片可以展开回复、解决、删除
import { t as uiText } from './i18n.js';
import { shortcutHint } from './shortcuts.js';
import { el } from './util.js';
import { showMenu } from './menu.js';
import { ui, KINDS, PRIORITIES } from './comments.js';
import { setStatus } from './rail.js';
import { cardEl, bindCards } from './cards.js';
import { aiBar, onAiBar, reviewMenu, templateDialog, storageMenu } from './handoff.js';

const STATUS = { get open() { return uiText("commentlist.pending"); }, get resolved() { return uiText("cards.solved"); }, get all() { return uiText("commentlist.all-status"); } };

/** 批注创建时刻（UTC 毫秒，无法解析时为 -Infinity，排在最后） */
function timeMs(c) {
  const s = c.createdAt || (c.thread && c.thread[0] && c.thread[0].at) || '';
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

export class CommentList {
  /**
   * @param box      面板容器
   * @param getView  () => 当前标签的 DocView
   * @param compose  (view, how, rect) => 新建批注（全文意见）
   */
  constructor(box, { getView, compose }) {
    this.box = box;
    this.getView = getView;
    this.compose = compose;
    this.filter = { kind: 'all', priority: 'all', author: 'all', sort: 'pos' };
    this.bar = el('div', 'cl-bar');
    // 交给 AI：复制为提示词、审阅文件（F5.1 ①②）
    this.ai = aiBar();
    this.ai.classList.add('cl-ai');
    this.ai.addEventListener('click', (e) => onAiBar(e, this.cm()));
    // 原文模式：AI 修改文件时删掉的批注历史入口（F4.3）
    this.histBar = el('div', 'cmt-history-bar cl-hist');
    this.histBar.hidden = true;
    this.histBar.addEventListener('click', (e) => {
      if (e.target.closest('[data-act="history"]')) { const c = this.cm(); if (c) c.openHistory(); }
    });
    this.list = el('div', 'cl-list', { role: 'list', 'aria-label': uiText("commentlist.comment-list") });
    this.box.append(this.bar, this.ai, this.histBar, this.list);
    this.bar.addEventListener('click', (e) => this.onBar(e));
    bindCards(this.list, () => { const v = this.getView(); return v ? v.cmts : null; });
    this.list.addEventListener('click', (e) => {
      const add = e.target.closest('[data-act="doc-add"]');
      if (add) { const v = this.getView(); if (v) this.compose(v, { document: true }, add.getBoundingClientRect()); }
    });
  }

  cm() { const v = this.getView(); return v && v.data ? v.cmts : null; }

  matches(c) {
    const f = this.filter;
    if (f.kind !== 'all' && c.kind !== f.kind) return false;
    if (f.priority !== 'all' && (c.priority || 'none') !== f.priority) return false;
    if (f.author !== 'all' && ((c.thread && c.thread[0] && c.thread[0].author && c.thread[0].author.name) || '') !== f.author) return false;
    return true;
  }

  render() {
    const cm = this.cm();
    this.renderBar(cm);
    this.ai.hidden = !cm || !!cm.error || !cm.counts().open;
    const hn = cm && !cm.error ? cm.history.length : 0;
    this.histBar.hidden = !hn;
    if (hn) {
      this.histBar.replaceChildren(
        el('span', 'cmt-hist-text', { text: uiText("commentlist.ai-removed-1-notes", hn) }),
        el('button', 'cmt-hist-btn', { type: 'button', 'data-act': 'history', text: uiText("commentlist.view-history") }),
      );
    }
    if (!cm) { this.list.replaceChildren(el('div', 'toc-empty', { text: uiText("commentlist.when-the-document-is-opened-this-shows") })); return; }
    if (cm.error) {
      this.list.replaceChildren(el('div', 'cl-error', { text: uiText("commentlist.comment-file-not-read-1", cm.error) }));
      return;
    }
    const all = cm.list.filter((c) => cm.shown(c) && this.matches(c));
    const doc = all.filter((c) => c.scope === 'document');
    const lost = all.filter((c) => c.scope !== 'document' && !cm.loc.has(c.id));
    let placed = all.filter((c) => c.scope !== 'document' && cm.loc.has(c.id));
    if (this.filter.sort === 'pos') {
      const order = new Map(cm.ordered().map((c, i) => [c.id, i]));
      placed = placed.slice().sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    } else {
      placed = placed.slice().sort((a, b) => {
        const tb = timeMs(b), ta = timeMs(a);
        return tb !== ta ? (tb > ta ? 1 : -1) : String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });
    }
    // 激活的卡片展开（全部回复、回复、解决、删除）
    const card = (c) => cardEl(cm, c, { variant: 'list', active: c.id === cm.active });
    const out = [];
    const group = (title, items, cls = '') => {
      if (!items.length) return;
      out.push(el('div', 'cl-group' + cls, { text: `${title}（${items.length}）` }), ...items.map(card));
    };
    group(uiText("cards.document-comment"), doc);
    group(this.filter.sort === 'pos' ? uiText("commentlist.text") : uiText("commentlist.text-update"), placed);
    group(cm.v.gated ? uiText("commentlist.the-big-document-has-not-been-rendered") : uiText("commentlist.we-lost-our-location"), lost, cm.v.gated ? '' : ' lost');
    if (!out.length) {
      const n = cm.counts();
      const msg = !cm.list.length ? uiText("commentlist.this-document-does-not-have-an-comment")
        : n.open === 0 && ui.status === 'open' ? uiText("commentlist.comments-have-been-resolved") : uiText("commentlist.no-comments-eligible-for-the-filter");
      out.push(el('div', 'toc-empty', { text: msg }));
    }
    // 重画后焦点放回原来的卡片或输入框（回复写到一半、键盘操作卡片）
    const a = document.activeElement;
    const fc = a && this.list.contains(a) ? a.closest('.cmt-card') : null;
    const focused = fc ? { id: fc.dataset.id, ta: a.matches('textarea'), s: a.selectionStart, e: a.selectionEnd } : null;
    this.list.replaceChildren(...out);
    if (focused) {
      const card = this.list.querySelector(`.cmt-card[data-id="${CSS.escape(focused.id)}"]`);
      const t2 = card && focused.ta ? card.querySelector('.cmt-input') : null;
      if (t2) { t2.focus({ preventScroll: true }); t2.setSelectionRange(focused.s, focused.e); }
      else if (card) card.focus({ preventScroll: true });
    }
    const act = cm.active && this.list.querySelector(`.cmt-card[data-id="${CSS.escape(cm.active)}"]`);
    if (act) scrollInto(this.list, act);
  }

  renderBar(cm) {
    const f = this.filter;
    const parts = [STATUS[ui.status]];
    if (f.kind !== 'all') parts.push(KINDS[f.kind]);
    if (f.priority !== 'all') parts.push(f.priority === 'none' ? uiText("commentlist.no-priority-set") : PRIORITIES[f.priority]);
    if (f.author !== 'all') parts.push(f.author);
    const filtered = ui.status !== 'open' || f.kind !== 'all' || f.priority !== 'all' || f.author !== 'all';
    const partsEl = [
      el('button', 'cl-btn' + (filtered ? ' on' : ''), { type: 'button', 'data-act': 'filter', text: parts.join(' · ') + ' ▾', title: uiText("commentlist.filter") }),
      el('button', 'cl-btn', { type: 'button', 'data-act': 'sort', text: f.sort === 'pos' ? uiText("commentlist.press-location") : uiText("commentlist.by-time"), title: uiText("commentlist.sort-by-location-by-time") }),
    ];
    if (cm && cm.storage === 'inline') {
      partsEl.push(el('button', 'cmt-storage-chip', {
        type: 'button', 'data-act': 'storage', text: uiText("commentlist.original"),
        title: uiText("commentlist.current-document-using-original-language-html-comment"),
      }));
    }
    partsEl.push(
      el('span', 'side-fill'),
      el('button', 'cl-btn', { type: 'button', 'data-act': 'doc-add', text: uiText("commentlist.full-comments"), title: uiText("commentlist.add-comments-for-full-text"), disabled: cm ? null : '' }),
      el('button', 'cl-btn icon', { type: 'button', 'data-act': 'more', text: '⋯', title: uiText("cards.more"), disabled: cm ? null : '' }),
    );
    this.bar.replaceChildren(...partsEl);
  }

  onBar(e) {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const cm = this.cm();
    const r = b.getBoundingClientRect();
    const at = { x: r.left, y: r.bottom + 4 };
    const f = this.filter;
    const set = (k, v) => { f[k] = v; this.render(); };
    switch (b.dataset.act) {
      case 'filter': {
        const authors = cm ? [...new Set(cm.list.map((c) => (c.thread && c.thread[0] && c.thread[0].author && c.thread[0].author.name) || '').filter(Boolean))] : [];
        showMenu([
          { title: uiText("commentlist.status") },
          ...Object.entries(STATUS).map(([k, label]) => ({ label, checked: ui.status === k, action: () => setStatus(k) })),
          { title: uiText("cards.type") },
          { label: uiText("commentlist.all-types"), checked: f.kind === 'all', action: () => set('kind', 'all') },
          ...Object.entries(KINDS).map(([k, label]) => ({ label, checked: f.kind === k, action: () => set('kind', k) })),
          { title: uiText("cards.priority") },
          { label: uiText("commentlist.all-prioritys"), checked: f.priority === 'all', action: () => set('priority', 'all') },
          ...Object.entries(PRIORITIES).map(([k, label]) => ({ label, checked: f.priority === k, action: () => set('priority', k) })),
          { label: uiText("commentlist.no-priority-set"), checked: f.priority === 'none', action: () => set('priority', 'none') },
          { title: uiText("commentlist.author") },
          { label: uiText("commentlist.all-authors"), checked: f.author === 'all', action: () => set('author', 'all') },
          ...authors.map((a) => ({ label: a, checked: f.author === a, action: () => set('author', a) })),
        ], at);
        return;
      }
      case 'sort': set('sort', f.sort === 'pos' ? 'time' : 'pos'); return;
      case 'storage': if (cm) storageMenu(cm, at); return;
      case 'doc-add': { const v = this.getView(); if (v) this.compose(v, { document: true }, r); return; }
      case 'more': {
        if (!cm) return;
        const n = cm.counts();
        const items = [
          { label: uiText("commentlist.solve-all-1", n.open), disabled: !n.open, action: () => cm.resolveAll() },
          { label: uiText("commentlist.remove-all-resolved-comments-1", n.resolved), disabled: !n.resolved, action: () => cm.deleteResolved() },
          { label: uiText('comment-report.export-all'), disabled: !n.total, action: () => cm.exportAll() },
          { sep: true },
          { label: uiText("commentlist.copy-as-prompt"), kbd: shortcutHint('copyPrompt'), disabled: !n.open, action: () => cm.copyPrompt() },
          { label: uiText("commentlist.reviewing-documents"), action: () => reviewMenu(cm, at) },
          { label: uiText("commentlist.prompt-template"), action: () => templateDialog() },
          { sep: true },
          { label: uiText("commentlist.storage-mode"), note: cm.storage === 'inline' ? uiText("commentlist.inline-comments") : uiText("commentlist.sidecar-file"), action: () => storageMenu(cm, at) },
        ];
        if (cm.history.length) {
          items.push({ label: uiText("commentlist.inline-comment-history-1", cm.history.length), action: () => cm.openHistory() });
        }
        showMenu(items, at);
        return;
      }
      default:
    }
  }

  state() {
    return {
      filter: { status: ui.status, ...this.filter },
      items: [...this.list.querySelectorAll('.cmt-card')].map((c) => c.dataset.id),
      groups: [...this.list.querySelectorAll('.cl-group')].map((g) => g.textContent),
    };
  }
}

function scrollInto(box, e) {
  const top = e.offsetTop - box.offsetTop, h = e.offsetHeight;
  if (top < box.scrollTop) box.scrollTop = Math.max(0, top - 8);
  else if (top + h > box.scrollTop + box.clientHeight) box.scrollTop = top + h - box.clientHeight + 8;
}
