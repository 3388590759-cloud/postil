// 左侧栏（F9-01）：文档目录、文件夹树、当前文档的批注和最近文件。
// 开关、宽度和当前面板按窗口记住（F9-04，存在会话里）；新窗口沿用最近一次的设置。
// 窗口很窄时侧栏浮在正文上面，点目录项、树里的文件或点别处就收起，不挤占正文。
import { t as uiText } from './i18n.js';
import { el, textWalker } from './util.js';
import { CommentList } from './commentlist.js';
import { FileTree } from './filetree.js';
import { RecentFiles } from './recent.js';
import { ui } from './comments.js';

const KEY = 'postil.sidebar';
const MIN_W = 160, MAX_W = 520, DEF_W = 248;
/** 窗口宽度小于这个值时侧栏改为浮层 */
export const FLOAT_BELOW = 760;
/** 目录显示到第几级标题（与 MdReader 一致） */
const MAX_LEVEL = 4;
const HEADINGS = ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6';
const TEXT_SKIP = '.katex-mathml, .footnote-ref';
const clampW = (w) => Math.round(Math.max(MIN_W, Math.min(MAX_W, Number(w) || DEF_W)));

const ICON = {
  expand: '<svg viewBox="0 0 24 24"><path d="M7 9l5-5 5 5M7 15l5 5 5-5"/></svg>',
  collapse: '<svg viewBox="0 0 24 24"><path d="M7 4l5 5 5-5M7 20l5-5 5 5"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
  locate: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="1.6"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>',
  toc: '<svg viewBox="0 0 24 24"><path d="M9.5 6.5H20M9.5 12H20M9.5 17.5H20M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"/></svg>',
  recent: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3.5 2"/></svg>',
  files: '<svg viewBox="0 0 24 24"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.3l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v7.8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  comments: '<svg viewBox="0 0 24 24"><path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 16h-8l-4.5 3.5V16H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 5z"/></svg>',
};

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; }
}

function headingText(h) {
  const parts = [];
  const w = textWalker(h, TEXT_SKIP);
  for (let n = w.nextNode(); n; n = w.nextNode()) parts.push(n.data);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** [面板, 标签上的字, 提示] */
const tabsCopy = () => [['toc', uiText("export-layout.outline"), uiText("sidebar.outline-document-headings")], ['files', uiText("sidebar.files"), uiText("sidebar.files-folder-tree")], ['comments', uiText("composer.comments"), uiText("sidebar.comments-document-comments")], ['recent', uiText("sidebar.recent"), uiText("main.recent-files")]];
const PANELS = tabsCopy().map(([panel]) => panel);
/** 头部按钮：[动作, 提示, 只在哪个面板显示] */
const actionsCopy = () => [['expand', uiText("sidebar.expand-all"), 'toc'], ['collapse', uiText("filetree.collapse-all"), 'toc'], ['locate', uiText("filetree.reveal-current-file"), 'files'], ['ft-collapse', uiText("filetree.collapse-all"), 'files'], ['close', uiText("main.hide-sidebar"), '']];

export class Sidebar {
  /**
   * @param o.onLayout  侧栏显示、宽度变了
   * @param o.onChange  开关、宽度、面板被用户改变（上报给 Rust，按窗口保存）
   * @param o.getView   () => 当前标签的 DocView（批注面板用）
   * @param o.compose   (view, how, rect) => 新建批注
   * @param o.files     文件夹树的回调（见 FileTree）
   */
  constructor(root, { onLayout, onChange, getView, compose, files } = {}) {
    this.el = root;
    this.onLayout = onLayout || (() => {});
    /** 开关或宽度被用户改变（上报给 Rust，按窗口保存） */
    this.onChange = onChange || (() => {});
    const p = loadPrefs();
    /** 停靠时是否打开（按窗口记住）；浮层模式下的打开是临时的，见 floatOpen */
    this.open = typeof p.open === 'boolean' ? p.open : true;
    this.width = clampW(p.width);
    this.panel = PANELS.includes(p.panel) ? p.panel : 'toc';
    /** 右侧批注栏是否打开（也按窗口记住，和侧栏一起存） */
    ui.railOpen = p.rail !== false;
    this.floating = window.innerWidth < FLOAT_BELOW;
    this.floatOpen = false;

    const head = el('div', 'side-head');
    const tabs = el('div', 'side-tabs', { role: 'tablist', 'aria-label': uiText("sidebar.sidebar-panels") });
    this.tabBtns = {};
    for (const [panel, label, title] of tabsCopy()) {
      const b = el('button', 'side-tab', { type: 'button', role: 'tab', 'data-panel': panel, title, 'aria-label': label });
      const ico = el('span', 'side-ico');
      ico.innerHTML = ICON[panel];
      b.append(ico, el('span', 'side-tab-label', { text: label }), el('span', 'side-badge'));
      if (panel === 'files') b.append(el('span', 'side-dot', { title: uiText("sidebar.files-were-added-or-changed") }));
      b.addEventListener('click', () => this.setPanel(panel, true));
      tabs.append(b);
      this.tabBtns[panel] = b;
    }
    head.append(tabs, el('span', 'side-fill'));
    for (const [act, title, panel] of actionsCopy()) {
      const b = el('button', 'icon-btn', { type: 'button', title, 'aria-label': title, 'data-act': act, 'data-for': panel });
      b.innerHTML = ICON[act === 'ft-collapse' ? 'collapse' : act];
      b.addEventListener('click', () => this.command(act));
      head.append(b);
    }
    this.toc = el('div', 'toc', { role: 'tree', 'aria-label': uiText("shortcuts.document-outline") });
    this.toc.addEventListener('click', (e) => this.onClick(e));
    this.toc.addEventListener('keydown', (e) => this.onKey(e));
    this.cbox = el('div', 'cmt-panel', { role: 'tabpanel', 'aria-label': uiText("composer.comments") });
    this.clist = new CommentList(this.cbox, { getView: getView || (() => this.view), compose: compose || (() => {}) });
    this.fbox = el('div', 'ft-panel', { role: 'tabpanel', 'aria-label': uiText("sidebar.files") });
    const fo = files || {};
    this.rbox = el('div', 'recent-panel', { role: 'tabpanel', 'aria-label': uiText("main.recent-files") });
    this.recent = new RecentFiles(this.rbox, async (path) => {
      if (await fo.openRecent(path)) {
        if (this.floating) this.closeFloat();
      } else this.recent.refresh();
    });
    this.ftree = new FileTree(this.fbox, {
      getWorkspace: fo.getWorkspace || (() => null),
      getActive: fo.getActive || (() => null),
      getActiveData: fo.getActiveData,
      getOpen: fo.getOpen || (() => []),
      openFile: fo.openFile || (() => {}),
      openWindow: fo.openWindow || (() => {}),
      setWorkspace: fo.setWorkspace || (async () => undefined),
      openFolder: fo.openFolder || (() => {}),
      onMarks: (n) => this.tabBtns.files.classList.toggle('has-dot', n > 0),
      afterOpen: () => { if (this.floating) this.closeFloat(); },
    });
    const grip = el('div', 'side-resizer', { title: uiText("sidebar.resize-sidebar"), role: 'separator', tabindex: '0',
      'aria-label': uiText("sidebar.sidebar-width"), 'aria-orientation': 'vertical' });
    grip.addEventListener('pointerdown', (e) => this.resize(e));
    grip.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      this.width = clampW(this.width + (e.key === 'ArrowLeft' ? -16 : 16));
      grip.setAttribute('aria-valuenow', String(this.width));
      this.apply();
      this.save();
      this.onLayout();
    });
    this.el.append(head, this.toc, this.fbox, this.cbox, this.rbox, grip);
    this.applyPanel();

    this.view = null;
    /** [{ el, level, depth, text, line, key, parent, kids }] */
    this.items = [];
    this.rows = new Map();
    this.tops = [];
    this.epoch = -1;
    this.seq = -1;
    this.cur = -1;
    /** 点了目录项之后固定高亮它，直到用户自己滚动（最后几节滚不到顶部时也能高亮） */
    this.pin = null;
    this.raf = 0;
    this.onScroll = () => this.schedule();
    this.onUser = () => { if (this.pin != null) { this.pin = null; this.schedule(); } };
    window.addEventListener('resize', () => this.checkWidth());
    // 浮层打开时点侧栏以外的地方就收起
    document.addEventListener('pointerdown', (e) => {
      if (this.floating && this.floatOpen && !this.el.contains(e.target) && !e.target.closest('#side-btn, .menu')) this.closeFloat();
    }, true);
    this.apply();
  }

  // ---------- 开关与宽度 ----------
  /** 侧栏现在是否显示 */
  shown() { return this.floating ? this.floatOpen : this.open; }

  apply() {
    this.el.hidden = !this.shown();
    this.el.parentElement?.classList.toggle('side-float', this.floating);
    document.documentElement.style.setProperty('--side-w', this.width + 'px');
    this.syncFilePanels();
  }

  /** 文件夹树只在侧栏显示着时列出和监视 */
  syncFilePanels() {
    if (this.ftree) this.ftree.setActive(this.shown(), this.shown() && this.panel === 'files');
    this.recent.setActive(this.shown() && this.panel === 'recent');
  }

  /** 本窗口的侧栏状态，随会话保存（F9-04） */
  prefs() { return { open: this.open, width: this.width, panel: this.panel, rail: ui.railOpen }; }

  /** 打开、收起右侧批注栏（用户操作，记住） */
  setRail(on) {
    if (ui.railOpen === on) return;
    ui.railOpen = on;
    this.save();
  }

  refreshCopy() {
    this.el.querySelector('.side-tabs').setAttribute('aria-label', uiText("sidebar.sidebar-panels"));
    for (const [panel, label, title] of tabsCopy()) {
      const button = this.tabBtns[panel];
      button.title = title;
      button.setAttribute('aria-label', label);
      button.querySelector('.side-tab-label').textContent = label;
    }
    for (const [act, title] of actionsCopy()) {
      const button = this.el.querySelector(`[data-act="${act}"]`);
      button.title = title;
      button.setAttribute('aria-label', title);
    }
    this.toc.setAttribute('aria-label', uiText("shortcuts.document-outline"));
    this.cbox.setAttribute('aria-label', uiText("composer.comments"));
    this.fbox.setAttribute('aria-label', uiText("sidebar.files"));
    this.rbox.setAttribute('aria-label', uiText("main.recent-files"));
    this.el.querySelector('.side-dot').title = uiText("sidebar.files-were-added-or-changed");
    const grip = this.el.querySelector('.side-resizer');
    grip.setAttribute('aria-label', uiText("sidebar.sidebar-width"));
    grip.title = uiText("sidebar.resize-sidebar");
    this.ftree.render();
    this.recent.refreshCopy();
    this.seq = -1;
    this.refresh();
  }

  // ---------- 面板 ----------
  applyPanel() {
    this.toc.hidden = this.panel !== 'toc';
    this.fbox.hidden = this.panel !== 'files';
    this.cbox.hidden = this.panel !== 'comments';
    this.rbox.hidden = this.panel !== 'recent';
    for (const [p, b] of Object.entries(this.tabBtns)) {
      b.classList.toggle('on', p === this.panel);
      b.setAttribute('aria-selected', p === this.panel ? 'true' : 'false');
    }
    for (const b of this.el.querySelectorAll('.side-head [data-for]')) b.hidden = !!b.dataset.for && b.dataset.for !== this.panel;
    this.syncFilePanels();
  }

  /** 切换面板；user：用户点的（记住） */
  setPanel(panel, user = false) {
    if (!PANELS.includes(panel)) return;
    if (panel !== this.panel) {
      this.panel = panel;
      this.applyPanel();
      this.seq = -1;
      this.refresh();
      if (user) this.save();
    }
  }

  /**
   * 打开侧栏并切到某个面板（点状态栏的批注数、批注栏收起时点了正文里的批注、打开了文件夹）。
   * remember = false：只记在本窗口（随会话上报），不改新窗口沿用的“最近一次的设置”
   */
  showPanel(panel, { remember = true } = {}) {
    if (!remember) {
      if (PANELS.includes(panel) && panel !== this.panel) { this.panel = panel; this.seq = -1; this.applyPanel(); }
      if (this.floating) this.toggle(true);
      else if (!this.open) { this.open = true; this.apply(); this.onLayout(); }
      this.onChange();
      this.refresh();
      return;
    }
    this.setPanel(panel, true);
    if (!this.shown()) this.toggle(true);
    else this.refresh();
  }

  /** 批注面板标签上的数字 */
  setBadge(n) {
    const b = this.tabBtns.comments.querySelector('.side-badge');
    b.textContent = n ? String(n) : '';
  }

  /** 窗口启动时恢复会话里记住的状态（不覆盖“最近一次的设置”） */
  restore(side) {
    if (!side) return;
    if (typeof side.open === 'boolean') this.open = side.open;
    if (side.width) this.width = clampW(side.width);
    if (PANELS.includes(side.panel)) { this.panel = side.panel; this.applyPanel(); }
    if (typeof side.rail === 'boolean') ui.railOpen = side.rail;
    this.apply();
    this.refresh();
    this.onLayout();
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.prefs())); } catch { /* 忽略 */ }
    this.onChange();
  }

  toggle(force) {
    if (this.floating) {
      const open = typeof force === 'boolean' ? force : !this.floatOpen;
      if (open === this.floatOpen) return;
      this.floatOpen = open;
      this.apply();
      if (open) this.refresh();
      this.onLayout();
      return;
    }
    const open = typeof force === 'boolean' ? force : !this.open;
    if (open === this.open) return;
    this.open = open;
    this.apply();
    this.save();
    if (open) this.refresh();
    this.onLayout();
  }

  /** 收起浮层；返回是否收起了（Esc 用） */
  closeFloat() {
    if (!this.floating || !this.floatOpen) return false;
    this.toggle(false);
    return true;
  }

  checkWidth() {
    const f = window.innerWidth < FLOAT_BELOW;
    if (f === this.floating) return;
    this.floating = f;
    this.floatOpen = false;
    this.apply();
    if (this.shown()) this.refresh();
    this.onLayout();
  }

  resize(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget;
    const left = this.el.getBoundingClientRect().left;
    try { grip.setPointerCapture(e.pointerId); } catch { /* 已释放 */ }
    document.body.classList.add('side-resizing');
    const move = (ev) => {
      this.width = clampW(ev.clientX - left);
      this.apply();
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      document.body.classList.remove('side-resizing');
      this.save();
      this.onLayout();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  command(act) {
    if (act === 'close') { this.toggle(false); return; }
    if (act === 'locate') { this.ftree.locate(); return; }
    if (act === 'ft-collapse') { this.ftree.collapseAll(); return; }
    const v = this.view;
    if (!v) return;
    const folded = this.folded();
    folded.clear();
    if (act === 'collapse') for (const it of this.items) if (it.kids) folded.add(it.key);
    this.renderList();
  }

  // ---------- 跟随当前标签 ----------
  setView(view) {
    view = view || null;
    if (view !== this.view) {
      this.detach();
      this.view = view;
      this.pin = null;
      this.seq = -1;
      if (view) {
        for (const p of [view.read, view.src]) {
          // 源码编辑器的滚动容器在 .pane-source 里面，scroll 事件不冒泡，用捕获阶段收
          const capture = p === view.src;
          p.addEventListener('scroll', this.onScroll, { passive: true, capture });
          for (const ev of ['wheel', 'pointerdown', 'keydown']) p.addEventListener(ev, this.onUser, { passive: true, capture });
        }
      }
    }
    this.ftree.activeChanged();
    this.refresh();
  }

  detach() {
    const v = this.view;
    if (!v) return;
    for (const p of [v.read, v.src]) {
      const capture = p === v.src;
      p.removeEventListener('scroll', this.onScroll, { capture });
      for (const ev of ['wheel', 'pointerdown', 'keydown']) p.removeEventListener(ev, this.onUser, { capture });
    }
  }

  /** 文档内容变化（首次渲染、增量渲染）或切换了标签、模式之后调用 */
  refresh() {
    if (!this.shown()) return;
    if (this.panel === 'comments') { this.clist.render(); return; }
    if (this.panel !== 'toc') return;
    const v = this.view;
    const seq = v ? v.renderSeq : -1;
    if (seq !== this.seq || !v) {
      const previous = this.seq < 0 ? [] : this.items;
      this.seq = seq;
      this.collect();
      const sameRows = this.items.length > 0 && this.items.length === previous.length &&
        this.items.every((item, i) => {
          const old = previous[i];
          return item.el === old.el && item.text === old.text && item.key === old.key &&
            item.depth === old.depth && item.parent === old.parent && item.kids === old.kids;
        });
      if (!sameRows) this.renderList();
    }
    this.updateCurrent();
  }

  folded() {
    const v = this.view;
    if (!v) return new Set();
    if (!v.tocFolded) v.tocFolded = new Set();
    return v.tocFolded;
  }

  collect() {
    const v = this.view;
    this.items = [];
    this.epoch = -1;
    if (!v || !v.data || v.gated) return;
    let hs = Array.from(v.content.querySelectorAll(HEADINGS)).filter((h) => Number(h.tagName[1]) <= MAX_LEVEL);
    // 开头唯一的一级标题是文档标题，不进目录（与 MdReader 一致）
    const h1 = hs.filter((h) => h.tagName === 'H1');
    if (h1.length === 1 && hs.length > 1 && hs[0] === h1[0]) hs = hs.slice(1);
    let min = 6;
    for (const h of hs) min = Math.min(min, Number(h.tagName[1]));
    const stack = [];
    hs.forEach((h, i) => {
      const level = Number(h.tagName[1]);
      while (stack.length && this.items[stack[stack.length - 1]].level >= level) stack.pop();
      const parent = stack.length ? stack[stack.length - 1] : -1;
      if (parent >= 0) this.items[parent].kids = true;
      const line = Number(h.getAttribute('data-line'));
      this.items.push({
        el: h, level, depth: Math.min(stack.length, level - min), text: headingText(h) || uiText("export-layout.untitled-text"),
        line: Number.isFinite(line) ? line : null, key: h.id || 'i' + i, parent, kids: false,
      });
      stack.push(i);
    });
  }

  hiddenByFold(i) {
    const folded = this.folded();
    for (let p = this.items[i].parent; p >= 0; p = this.items[p].parent) if (folded.has(this.items[p].key)) return p;
    return -1;
  }

  renderList() {
    const box = this.toc;
    const v = this.view;
    this.rows.clear();
    this.cur = -1;
    let empty = '';
    if (!v || (!v.data && !v.error)) empty = uiText("sidebar.when-the-document-is-opened-this-shows");
    else if (v.error) empty = '';
    else if (v.gated) empty = uiText("sidebar.large-document-display-directory-after-rendering");
    else if (!this.items.length) empty = uiText("sidebar.this-document-has-no-title");
    if (empty || !this.items.length) {
      box.replaceChildren(...(empty ? [el('div', 'toc-empty', { text: empty })] : []));
      return;
    }
    const folded = this.folded();
    const frag = document.createDocumentFragment();
    this.items.forEach((it, i) => {
      if (this.hiddenByFold(i) >= 0) return;
      const row = el('div', 'toc-item', { role: 'treeitem', 'data-i': String(i), 'aria-level': String(it.depth + 1), title: it.text,
        tabindex: this.rows.size === 0 ? '0' : '-1' });
      row.style.setProperty('--depth', String(it.depth));
      const tw = el('span', 'toc-tw');
      if (it.kids) {
        const f = folded.has(it.key);
        row.classList.add('has-kids');
        row.classList.toggle('folded', f);
        row.setAttribute('aria-expanded', f ? 'false' : 'true');
        tw.title = f ? uiText("filetree.expand") : uiText("filetree.collapse");
      }
      row.append(tw, el('span', 'toc-text', { text: it.text }));
      this.rows.set(i, row);
      frag.append(row);
    });
    box.replaceChildren(frag);
    this.updateVisited();
  }

  updateVisited() {
    const { readSections, readSectionKeys } = this.view || {};
    for (const [i, row] of this.rows) {
      const item = this.items[i];
      const read = !!readSections?.has(readSectionKeys?.get(item.el));
      row.classList.toggle('toc-visited', read);
      const label = read ? uiText("sidebar.1-read", item.text) : item.text;
      if (row.getAttribute('aria-label') !== label) row.setAttribute('aria-label', label);
      if (row.title !== label) row.title = label;
    }
  }

  onClick(e) {
    const row = e.target.closest('.toc-item');
    if (!row) return;
    const i = Number(row.dataset.i);
    const it = this.items[i];
    if (!it) return;
    if (e.target.closest('.toc-tw') && it.kids) {
      const folded = this.folded();
      if (folded.has(it.key)) folded.delete(it.key); else folded.add(it.key);
      this.renderList();
      this.updateCurrent();
      return;
    }
    this.go(i);
  }

  onKey(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const row = e.target.closest('.toc-item');
    if (!row) return;
    const rows = [...this.rows.keys()];
    const id = Number(row.dataset.i);
    const item = this.items[id];
    let next = id;
    const pos = rows.indexOf(id);
    if (e.key === 'ArrowDown') next = rows[pos + 1] ?? id;
    else if (e.key === 'ArrowUp') next = rows[pos - 1] ?? id;
    else if (e.key === 'Home') next = rows[0];
    else if (e.key === 'End') next = rows.at(-1);
    else if (e.key === 'Enter' || e.key === ' ') this.go(id);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const folded = this.folded();
      const collapse = e.key === 'ArrowLeft';
      if (item.kids && folded.has(item.key) !== collapse) {
        if (collapse) folded.add(item.key); else folded.delete(item.key);
        this.renderList();
        this.updateCurrent();
      } else if (collapse && item.parent != null && this.rows.has(item.parent)) next = item.parent;
      else if (!collapse && item.kids && !folded.has(item.key)) next = rows[pos + 1] ?? id;
    } else return;
    e.preventDefault();
    for (const [i, el] of this.rows) el.tabIndex = i === next ? 0 : -1;
    this.rows.get(next)?.focus();
  }

  go(i) {
    const v = this.view;
    const it = this.items[i];
    if (!v || !it || !it.el.isConnected) return;
    v.pushHistory();
    this.pin = i;
    this.setCurrent(i);
    v.goToElement(it.el);
    if (this.floating) this.closeFloat();
  }

  /** 批注变了（当前标签的）：批注面板开着就重画 */
  commentsChanged() {
    if (this.shown() && this.panel === 'comments') this.clist.render();
  }

  // ---------- 当前章节 ----------
  schedule() {
    if (this.raf || !this.shown()) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.updateCurrent(); });
  }

  /** 视口上部 1/3 处以上最后一个标题就是当前章节；滚到底时放宽到 60%（最后几节短、滚不到上部） */
  currentIndex() {
    const v = this.view;
    const items = this.items;
    if (!v || !v.data || !items.length || !v.visible()) return -1;
    if (this.pin != null) return this.pin;
    let lo = 0, hi = items.length;
    if (v.tab.mode === 'source') {
      const line = v.currentLine() + 1;
      // 源码模式按行号：没有行号的（HTML 写的标题）跳过
      let best = -1;
      for (let i = 0; i < items.length; i++) {
        if (items[i].line == null) continue;
        if (items[i].line <= line) best = i; else break;
      }
      return best;
    }
    const p = v.read;
    if (this.epoch !== v.map.epoch) {
      // 同一版布局按需缓存二分访问到的标题，预览刷新时不必测量整份目录。
      this.tops = [];
      this.epoch = v.map.epoch;
    }
    const atEnd = p.scrollTop + p.clientHeight >= p.scrollHeight - 4;
    const y = p.scrollTop + p.clientHeight * (atEnd ? 0.6 : 1 / 3);
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const top = this.tops[m] ??= v.map.top(items[m].el);
      if (top <= y) lo = m + 1; else hi = m;
    }
    return lo - 1;
  }

  updateCurrent() {
    if (!this.shown() || this.panel !== 'toc') return;
    this.setCurrent(this.currentIndex());
  }

  setCurrent(i) {
    // 当前章节被折叠起来了：高亮折叠它的那一项
    const shown = i >= 0 && this.hiddenByFold(i) >= 0 ? this.hiddenByFold(i) : i;
    if (shown === this.cur && this.rows.get(shown)?.classList.contains('current')) return;
    this.rows.get(this.cur)?.classList.remove('current');
    this.cur = shown;
    const row = this.rows.get(shown);
    if (!row) return;
    row.classList.add('current');
    // 只滚动目录自己，不用 scrollIntoView（会连带滚动外层的 overflow:hidden 容器）
    const box = this.toc;
    const top = row.offsetTop, h = row.offsetHeight;
    if (top < box.scrollTop + 4) box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    else if (top + h > box.scrollTop + box.clientHeight - 4) box.scrollTop = top - box.clientHeight * 2 / 3;
  }

  /** 测试与诊断 */
  state() {
    return {
      open: this.open, width: this.width, floating: this.floating, visible: this.shown(), panel: this.panel,
      comments: this.panel === 'comments' ? this.clist.state() : null,
      files: this.ftree.state(),
      items: this.items.map((it) => ({ text: it.text, level: it.level, depth: it.depth, line: it.line, kids: it.kids })),
      shown: this.rows.size, current: this.cur, currentText: this.items[this.cur]?.text ?? null,
    };
  }
}
