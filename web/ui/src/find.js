// 页内查找（F2-04）与源码的查找替换（F3-02）：一个查找栏，两种对象。
// - 阅读视图：Ctrl+F 打开，区分大小写、正则；Enter / F3 下一个，Shift+Enter / Shift+F3 上一个。
//   匹配用 CSS Custom Highlight API 标出来，不改动文档 DOM（不影响增量渲染、行号映射和复制）
// - 源码编辑器（源码模式，或分屏时焦点在编辑器里）：用 CodeMirror 的搜索，可以展开替换行（Ctrl+H），
//   支持正则替换（$1 引用分组）；匹配高亮由编辑器画
import { t as uiText } from './i18n.js';
import { $, textWalker, toast } from './util.js';
import { shortcutFor } from './shortcuts.js';

// .callout-title .ct-en：提示卡片的英文标题，主题里隐藏着，不能算匹配（否则计数里有看不见的结果）。
// 范围与主题一致：正文里同名、看得见的元素照常查找
const SKIP = '.mermaid-src, .mermaid-action, .katex-mathml, .ln, .code-head, .doc-gate, .callout-title .ct-en, #views > .doc.is-welcome .welcome-actions, script, style';
const LIMIT = 10000;
const HL = !!(window.CSS && CSS.highlights && window.Highlight);

export class FindBar {
  /** @param getView () => 当前标签的 DocView 或 null */
  constructor(getView) {
    this.getView = getView;
    this.box = $('#findbar');
    this.input = $('#find-input');
    this.count = $('#find-count');
    this.caseBtn = $('#find-case');
    this.reBtn = $('#find-regex');
    this.expandBtn = $('#find-expand');
    this.replaceRow = $('#replace-row');
    this.replaceInput = $('#replace-input');
    this.opts = { caseSensitive: false, regex: false };
    this.query = '';
    /** 'doc'：阅读视图；'editor'：源码编辑器 */
    this.target = 'doc';
    this.replaceOn = false;
    this.ranges = [];
    this.idx = -1;
    this.capped = false;
    /** 编辑器一侧的匹配数 */
    this.ecount = 0;
    this.view = null;
    /** 打开了编辑器搜索的那个视图（切走时要关掉它的高亮） */
    this.edView = null;
    this.root = null;
    this.seq = -1;
    this.error = '';
    this.timer = 0;
    this.countTimer = 0;

    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.search({ keep: false }), 120);
    });
    this.input.addEventListener('keydown', (e) => {
      const action = shortcutFor(e, ['findText']);
      // 查找词刚改过、还没来得及查：这次 Enter 只是查出来并停在第一个
      if (action) { e.preventDefault(); if (!this.flushInput()) this.step(action === 'findShiftEnter' ? -1 : 1); }
    });
    this.replaceInput.addEventListener('keydown', (e) => {
      const action = shortcutFor(e, ['replaceText']);
      if (action) { e.preventDefault(); if (action === 'replaceAll') this.replaceAll(); else this.replaceOne(); }
    });
    this.caseBtn.addEventListener('click', () => this.toggle('caseSensitive'));
    this.reBtn.addEventListener('click', () => this.toggle('regex'));
    this.expandBtn.addEventListener('click', () => { this.showReplace(!this.replaceOn); (this.replaceOn ? this.replaceInput : this.input).focus(); });
    $('#find-prev').addEventListener('click', () => { if (!this.flushInput()) this.step(-1); });
    $('#find-next').addEventListener('click', () => { if (!this.flushInput()) this.step(1); });
    $('#find-close').addEventListener('click', () => this.close());
    $('#replace-one').addEventListener('click', () => this.replaceOne());
    $('#replace-all').addEventListener('click', () => this.replaceAll());
  }

  isOpen() { return !this.box.hidden; }

  /**
   * @param o.editor  查源码编辑器（源码模式，或分屏时焦点在编辑器里）
   * @param o.replace 同时展开替换行（只对源码编辑器）
   */
  open({ editor = false, replace = false } = {}) {
    const v = this.getView();
    const target = editor && v && v.editor ? 'editor' : 'doc';
    // 选中了一小段文字：直接拿来查
    const sel = (target === 'editor' ? v.editor.selectedText() : String(window.getSelection() || '')).trim();
    if (sel && sel.length <= 200 && !sel.includes('\n') && !this.box.contains(document.activeElement)) {
      this.input.value = this.opts.regex ? sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : sel;
    }
    const was = this.isOpen() && this.view === v && this.target === target;
    this.box.hidden = false;
    this.target = target;
    this.applyTarget();
    if (replace && this.canReplace()) this.showReplace(true);
    const f = replace && this.replaceOn && this.input.value ? this.replaceInput : this.input;
    f.focus();
    f.select();
    // 已经开着、对象没变：不重新查，免得跳走
    if (!was) this.search({ keep: false });
  }

  close() {
    if (this.box.hidden) return;
    this.box.hidden = true;
    const ed = this.target === 'editor';
    this.clear();
    this.showReplace(false);
    const v = this.getView();
    if (!v) return;
    if (ed && v.editor) v.editor.focus();
    else (v.tab.mode === 'source' ? v.src : v.read).focus({ preventScroll: true });
  }

  canReplace() {
    const v = this.getView();
    return this.target === 'editor' && !!(v && v.editor && v.data && !v.isReadonly());
  }

  showReplace(on) {
    this.replaceOn = !!on && this.canReplace();
    this.replaceRow.hidden = !this.replaceOn;
    this.expandBtn.classList.toggle('on', this.replaceOn);
    this.expandBtn.setAttribute('aria-expanded', String(this.replaceOn));
  }

  applyTarget() {
    this.box.classList.toggle('editor', this.target === 'editor');
    this.expandBtn.hidden = !this.canReplace();
    if (!this.canReplace()) this.showReplace(false);
    this.input.placeholder = this.target === 'editor' ? uiText("find.find-in-source") : uiText("find.find");
  }

  /** 现在应该查哪一边：源码模式查编辑器，阅读模式查阅读视图，分屏时沿用打开时的选择 */
  targetFor(v) {
    if (!v || !v.data) return 'doc';
    if (v.tab.mode === 'source') return 'editor';
    if (v.tab.mode === 'read') return 'doc';
    return v === this.view ? this.target : 'doc';
  }

  /** F3 / Shift+F3：查找栏关着时打开并沿用上次的查找词 */
  step(dir, { editor = null } = {}) {
    if (this.box.hidden) {
      if (!this.input.value) { this.open({ editor: !!editor }); return; }
      const v = this.getView();
      this.box.hidden = false;
      this.target = editor && v && v.editor ? 'editor' : 'doc';
      this.applyTarget();
      this.search({ keep: false });
      return;
    }
    this.retarget();
    if (this.target === 'editor') {
      const ed = this.view && this.view.editor;
      if (ed && this.query) { ed.findStep(dir); this.refreshEditor(); }
      return;
    }
    if (!this.ranges.length) return;
    const n = this.ranges.length;
    this.idx = this.idx < 0 ? (dir > 0 ? 0 : n - 1) : (this.idx + dir + n) % n;
    this.showCurrent(true);
  }

  toggle(k) {
    this.opts[k] = !this.opts[k];
    this.caseBtn.classList.toggle('on', this.opts.caseSensitive);
    this.reBtn.classList.toggle('on', this.opts.regex);
    this.caseBtn.setAttribute('aria-pressed', String(this.opts.caseSensitive));
    this.reBtn.setAttribute('aria-pressed', String(this.opts.regex));
    this.search({ keep: false });
  }

  /** 输入防抖还没到点就立即查；返回 true 表示刚刚重新查过 */
  flushInput() {
    if (!this.timer) return false;
    clearTimeout(this.timer);
    this.timer = 0;
    if (this.input.value === this.query) return false;
    this.search({ keep: false });
    return true;
  }

  /** 切换了标签、模式，或者文档重新渲染了：查找栏开着就在新内容里重新查，尽量停在原来的位置附近 */
  retarget() {
    if (this.box.hidden) return;
    const v = this.getView();
    const target = this.targetFor(v);
    if (v !== this.view || target !== this.target) {
      const keep = v === this.view;
      this.target = target;
      this.applyTarget();
      this.search({ keep });
      return;
    }
    if (target === 'doc' && (this.rootOf(v) !== this.root || (v && v.renderSeq !== this.seq))) this.search({ keep: true });
    if (target === 'editor' && v && v.editor && this.query && !v.editor.findOpen()) this.search({ keep: true });
  }

  /** 编辑器里的内容变了：重新计数（高亮由编辑器自己更新） */
  edited(v) {
    if (this.box.hidden || this.target !== 'editor' || v !== this.view) return;
    clearTimeout(this.countTimer);
    this.countTimer = setTimeout(() => this.refreshEditor(), 150);
  }

  rootOf(v) {
    if (!v || !v.data) return null;
    return v.content;
  }

  pane(v) { return v.read; }

  clear() {
    this.currentChart?.classList.remove('chart-find-current');
    this.currentChart = null;
    this.ranges = [];
    this.idx = -1;
    this.ecount = 0;
    if (HL) { CSS.highlights.delete('postil-find'); CSS.highlights.delete('postil-find-cur'); }
    if (this.edView && this.edView.editor) this.edView.editor.closeFind();
    this.edView = null;
  }

  /** 导出或打印结束后恢复查找高亮（不重新搜索、不滚动页面） */
  repaint() {
    if (!HL || this.box.hidden || this.target !== 'doc') return;
    if (this.ranges.length) CSS.highlights.set('postil-find', new Highlight(...this.ranges));
    if (this.ranges[this.idx]) CSS.highlights.set('postil-find-cur', new Highlight(this.ranges[this.idx]));
  }

  pattern() {
    const q = this.input.value;
    if (!q) return null;
    const flags = 'gm' + (this.opts.caseSensitive ? '' : 'i');
    try {
      return new RegExp(this.opts.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch (e) {
      this.error = uiText("find.there-s-been-a-mistake");
      return null;
    }
  }

  search({ keep }) {
    this.timer = 0;
    const prev = keep && this.idx >= 0 ? this.idx : -1;
    this.clear();
    this.error = '';
    this.query = this.input.value;
    const v = this.getView();
    this.view = v;
    if (this.target === 'editor') { this.searchEditor(v, keep); return; }
    this.root = this.rootOf(v);
    this.seq = v ? v.renderSeq : -1;
    const re = this.pattern();
    if (!v || !this.root || !re) { this.paint(); return; }

    // 粗体和链接内外的文字可连续匹配，换行和图片两侧分别查找。
    const nodes = [], starts = [], parts = [], sections = [];
    let len = 0;
    const w = textWalker(this.root, SKIP, 'br,img');
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        if (parts.length) sections.push(parts.join(''));
        parts.length = 0;
        continue;
      }
      nodes.push(n); starts.push(len); parts.push(n.data); len += n.data.length;
    }
    if (parts.length) sections.push(parts.join(''));
    const at = (pos, end) => {
      // 最后一个 start <= pos 的节点（end 为真时取 start < pos，让区间结尾落在前一个节点末尾）
      let lo = 0, hi = starts.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (end ? starts[m] < pos : starts[m] <= pos) lo = m + 1; else hi = m;
      }
      const i = Math.max(0, lo - 1);
      return [nodes[i], pos - starts[i]];
    };
    let offset = 0;
    this.capped = false;
    for (const text of sections) {
      for (const m of text.matchAll(re)) {
        if (!m[0].length) continue;
        if (this.ranges.length >= LIMIT) { this.capped = true; break; }
        const r = document.createRange();
        const [sn, so] = at(offset + m.index, false);
        const [en, eo] = at(offset + m.index + m[0].length, true);
        r.setStart(sn, so);
        r.setEnd(en, eo);
        this.ranges.push(r);
      }
      if (this.capped) break;
      offset += text.length;
    }
    if (HL && this.ranges.length) CSS.highlights.set('postil-find', new Highlight(...this.ranges));
    if (!this.ranges.length) { this.paint(); return; }
    this.idx = prev >= 0 ? Math.min(prev, this.ranges.length - 1) : this.firstInView(v);
    this.showCurrent(!keep);
  }

  searchEditor(v, keep) {
    this.root = null;
    this.seq = -1;
    const ed = v && v.editor;
    if (!ed) {
      // 编辑器还在加载：建好后再查
      if (v && v.data) v.ensureEditor().then(() => { if (!this.box.hidden && this.view === v && this.target === 'editor' && v.editor) this.search({ keep: false }); });
      this.paint();
      return;
    }
    this.edView = v;
    const valid = ed.setFind({ search: this.query, caseSensitive: this.opts.caseSensitive, regexp: this.opts.regex, replace: this.replaceInput.value });
    if (this.query && !valid) this.error = uiText("find.there-s-been-a-mistake");
    // 从正在看的位置开始
    if (this.query && valid && !keep) ed.findFrom(ed.viewportStart());
    this.refreshEditor();
  }

  refreshEditor() {
    clearTimeout(this.countTimer);
    const ed = this.target === 'editor' && this.view && this.view.editor;
    if (ed) {
      const info = ed.matchInfo();
      this.ecount = info.count;
      this.idx = info.index;
      this.capped = info.capped;
      this.ecurrent = info.current;
      if (!info.valid && this.query) this.error = uiText("find.there-s-been-a-mistake");
    }
    this.paint();
  }

  replaceOne() {
    if (!this.canReplace() || !this.input.value) return;
    const ed = this.view.editor;
    this.flushInput();
    ed.setFind({ search: this.input.value, caseSensitive: this.opts.caseSensitive, regexp: this.opts.regex, replace: this.replaceInput.value });
    ed.replaceOne();
    this.refreshEditor();
  }

  replaceAll() {
    if (!this.canReplace() || !this.input.value) return;
    const ed = this.view.editor;
    this.flushInput();
    ed.setFind({ search: this.input.value, caseSensitive: this.opts.caseSensitive, regexp: this.opts.regex, replace: this.replaceInput.value });
    const n = ed.replaceAll();
    this.refreshEditor();
    toast(n ? uiText("find.replaced-1", n) : uiText("find.no-replaceable-contents"), { ms: 1600 });
  }

  /** 从视口顶部往下的第一个匹配（没有就从头开始），这样查找从正在读的位置开始 */
  firstInView(v) {
    const top = this.pane(v).getBoundingClientRect().top;
    let lo = 0, hi = this.ranges.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const r = this.matchRect(this.ranges[m]);
      // 隐藏的（折叠的 details 里）没有位置，按在后面算
      if (r.height && r.bottom < top) lo = m + 1; else hi = m;
    }
    return lo < this.ranges.length ? lo : 0;
  }

  showCurrent(reveal) {
    const r = this.ranges[this.idx];
    this.currentChart?.classList.remove('chart-find-current');
    this.currentChart = r?.startContainer.parentElement?.closest('.chart-labels')?.closest('.mermaid-block');
    this.currentChart?.classList.add('chart-find-current');
    if (HL) {
      if (r) CSS.highlights.set('postil-find-cur', new Highlight(r));
      else CSS.highlights.delete('postil-find-cur');
    }
    this.paint();
    if (r && reveal) this.reveal(r);
  }

  matchRect(range) {
    const chart = range.startContainer.parentElement?.closest('.chart-labels')?.closest('.mermaid-block');
    return (chart || range).getBoundingClientRect();
  }

  reveal(range) {
    const v = this.view;
    if (!v) return;
    const pane = this.pane(v);
    // 匹配在折叠的 details 里：先展开
    let node = range.startContainer.parentElement;
    for (let d = node && node.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) d.open = true;
    let rect = this.matchRect(range);
    if (!rect.height && !rect.width) return;
    v.touch();
    const pr = pane.getBoundingClientRect();
    if (rect.top < pr.top + 40 || rect.bottom > pr.bottom - 40) {
      pane.scrollTop += rect.top - pr.top - pane.clientHeight * 0.35;
      rect = this.matchRect(range);
    }
    // 横向：代码块、宽表格、公式等自己横向滚动的容器
    for (let e = node; e && e !== pane; e = e.parentElement) {
      if (e.scrollWidth <= e.clientWidth + 1) continue;
      const er = e.getBoundingClientRect();
      const cell = node.closest('td, th');
      let left = er.left;
      if (e.classList.contains('frozen') && cell?.cellIndex > 0 && cell.closest('.table-wrap') === e) {
        const pinned = cell.parentElement.cells[0];
        left = Math.max(left, pinned.getBoundingClientRect().right);
      }
      if (rect.left < left + 20 || rect.right > er.right - 20) {
        const scale = er.width / e.offsetWidth || 1;
        const space = er.right - left;
        const inset = Math.max(0, Math.min(space / 3, space - rect.width - 1));
        e.scrollLeft += (rect.left - left - inset) / scale;
      }
      break;
    }
    if (pane.scrollWidth > pane.clientWidth + 1 && (rect.left < pr.left || rect.right > pr.right)) {
      pane.scrollLeft += rect.left - pr.left - pane.clientWidth / 3;
    }
  }

  matches() { return this.target === 'editor' ? this.ecount : this.ranges.length; }

  paint() {
    const n = this.matches();
    let t = '';
    if (this.error) t = this.error;
    else if (this.input.value && !n) t = uiText("find.no-result");
    else if (n) t = `${this.idx >= 0 ? this.idx + 1 : '?'}/${n}${this.capped ? '+' : ''}`;
    this.count.textContent = t;
    this.box.classList.toggle('none', !!this.input.value && !n);
  }

  /** 测试与诊断 */
  state() {
    const ed = this.target === 'editor';
    return {
      open: this.isOpen(), query: this.input.value, count: this.matches(), index: this.idx, target: this.target, replace: this.replaceOn,
      label: this.count.textContent,
      current: ed ? (this.ecurrent ?? null) : (this.ranges[this.idx] ? this.ranges[this.idx].toString() : null), ...this.opts,
    };
  }
}
