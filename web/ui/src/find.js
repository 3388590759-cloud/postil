// 页内查找（F2-04）：Ctrl+F 打开，区分大小写、正则；Enter / F3 下一个，Shift+Enter / Shift+F3 上一个。
// 匹配用 CSS Custom Highlight API 标出来，不改动文档 DOM（不影响增量渲染、行号映射和复制）。
// 阅读、分屏模式查阅读视图，源码模式查源码
import { $, textWalker } from './util.js';

// .callout-title .ct-en：提示卡片的英文标题，主题里隐藏着，不能算匹配（否则计数里有看不见的结果）。
// 范围与主题一致：正文里同名、看得见的元素照常查找
const SKIP = '.mermaid-src, .katex-mathml, .ln, .code-head, .doc-gate, .callout-title .ct-en, script, style';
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
    this.opts = { caseSensitive: false, regex: false };
    this.query = '';
    this.ranges = [];
    this.idx = -1;
    this.view = null;
    this.root = null;
    this.seq = -1;
    this.error = '';
    this.timer = 0;

    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.search({ keep: false }), 120);
    });
    this.input.addEventListener('keydown', (e) => {
      // 查找词刚改过、还没来得及查：这次 Enter 只是查出来并停在第一个
      if (e.key === 'Enter') { e.preventDefault(); if (!this.flushInput()) this.step(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); this.close(); }
      else if (e.altKey && (e.code === 'KeyC' || e.code === 'KeyR')) { e.preventDefault(); this.toggle(e.code === 'KeyC' ? 'caseSensitive' : 'regex'); }
    });
    this.caseBtn.addEventListener('click', () => this.toggle('caseSensitive'));
    this.reBtn.addEventListener('click', () => this.toggle('regex'));
    $('#find-prev').addEventListener('click', () => { if (!this.flushInput()) this.step(-1); });
    $('#find-next').addEventListener('click', () => { if (!this.flushInput()) this.step(1); });
    $('#find-close').addEventListener('click', () => this.close());
  }

  isOpen() { return !this.box.hidden; }

  open() {
    const sel = String(window.getSelection() || '').trim();
    // 页面里选中了一小段文字：直接拿来查
    if (sel && sel.length <= 200 && !sel.includes('\n') && !this.box.contains(document.activeElement)) {
      this.input.value = this.opts.regex ? sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : sel;
    }
    this.box.hidden = false;
    this.input.focus();
    this.input.select();
    this.search({ keep: false });
  }

  close() {
    if (this.box.hidden) return;
    this.box.hidden = true;
    this.clear();
    const v = this.getView();
    if (v) (v.tab.mode === 'source' ? v.src : v.read).focus({ preventScroll: true });
  }

  /** F3 / Shift+F3：查找栏关着时打开并沿用上次的查找词 */
  step(dir) {
    if (this.box.hidden) {
      if (!this.input.value) { this.open(); return; }
      this.box.hidden = false;
      this.search({ keep: false });
      return;
    }
    this.retarget();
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
    const root = this.rootOf(v);
    if (v !== this.view || root !== this.root || (v && v.renderSeq !== this.seq)) {
      this.search({ keep: v === this.view && root === this.root });
    }
  }

  rootOf(v) {
    if (!v || !v.data) return null;
    if (v.tab.mode === 'source') { v.buildSource(); return v.srcBox; }
    return v.content;
  }

  pane(v) { return v.tab.mode === 'source' ? v.src : v.read; }

  clear() {
    this.ranges = [];
    this.idx = -1;
    if (HL) { CSS.highlights.delete('postil-find'); CSS.highlights.delete('postil-find-cur'); }
  }

  pattern() {
    const q = this.input.value;
    if (!q) return null;
    const flags = 'gm' + (this.opts.caseSensitive ? '' : 'i');
    try {
      return new RegExp(this.opts.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch (e) {
      this.error = '正则有误';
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
    this.root = this.rootOf(v);
    this.seq = v ? v.renderSeq : -1;
    const re = this.pattern();
    if (!v || !this.root || !re) { this.paint(); return; }

    // 文字节点拼成一个字符串，匹配结果再映射回节点和偏移；匹配可以跨越行内元素（粗体、链接）
    const nodes = [], starts = [], parts = [];
    let len = 0;
    const w = textWalker(this.root, SKIP);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      nodes.push(n); starts.push(len); parts.push(n.data); len += n.data.length;
    }
    const text = parts.join('');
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
    let m;
    this.capped = false;
    while ((m = re.exec(text))) {
      if (!m[0].length) { re.lastIndex++; continue; }
      if (this.ranges.length >= LIMIT) { this.capped = true; break; }
      const r = document.createRange();
      const [sn, so] = at(m.index, false);
      const [en, eo] = at(m.index + m[0].length, true);
      r.setStart(sn, so);
      r.setEnd(en, eo);
      this.ranges.push(r);
    }
    if (HL && this.ranges.length) CSS.highlights.set('postil-find', new Highlight(...this.ranges));
    if (!this.ranges.length) { this.paint(); return; }
    this.idx = prev >= 0 ? Math.min(prev, this.ranges.length - 1) : this.firstInView(v);
    this.showCurrent(!keep);
  }

  /** 从视口顶部往下的第一个匹配（没有就从头开始），这样查找从正在读的位置开始 */
  firstInView(v) {
    const top = this.pane(v).getBoundingClientRect().top;
    let lo = 0, hi = this.ranges.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const r = this.ranges[m].getBoundingClientRect();
      // 隐藏的（折叠的 details 里）没有位置，按在后面算
      if (r.height && r.bottom < top) lo = m + 1; else hi = m;
    }
    return lo < this.ranges.length ? lo : 0;
  }

  showCurrent(reveal) {
    const r = this.ranges[this.idx];
    if (HL) {
      if (r) CSS.highlights.set('postil-find-cur', new Highlight(r));
      else CSS.highlights.delete('postil-find-cur');
    }
    this.paint();
    if (r && reveal) this.reveal(r);
  }

  reveal(range) {
    const v = this.view;
    if (!v) return;
    const pane = this.pane(v);
    // 匹配在折叠的 details 里：先展开
    let node = range.startContainer.parentElement;
    for (let d = node && node.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) d.open = true;
    let rect = range.getBoundingClientRect();
    if (!rect.height && !rect.width) return;
    v.touch();
    const pr = pane.getBoundingClientRect();
    if (rect.top < pr.top + 40 || rect.bottom > pr.bottom - 40) {
      pane.scrollTop += rect.top - pr.top - pane.clientHeight * 0.35;
      rect = range.getBoundingClientRect();
    }
    // 横向：代码块、宽表格、公式等自己横向滚动的容器
    for (let e = node; e && e !== pane; e = e.parentElement) {
      if (e.scrollWidth <= e.clientWidth + 1) continue;
      const er = e.getBoundingClientRect();
      if (rect.left < er.left + 20 || rect.right > er.right - 20) e.scrollLeft += rect.left - er.left - e.clientWidth / 3;
      break;
    }
    if (pane.scrollWidth > pane.clientWidth + 1 && (rect.left < pr.left || rect.right > pr.right)) {
      pane.scrollLeft += rect.left - pr.left - pane.clientWidth / 3;
    }
  }

  paint() {
    const n = this.ranges.length;
    let t = '';
    if (this.error) t = this.error;
    else if (this.input.value && !n) t = '无结果';
    else if (n) t = `${this.idx + 1}/${n}${this.capped ? '+' : ''}`;
    this.count.textContent = t;
    this.box.classList.toggle('none', !!this.input.value && !n);
  }

  /** 测试与诊断 */
  state() {
    return {
      open: this.isOpen(), query: this.input.value, count: this.ranges.length, index: this.idx,
      label: this.count.textContent, current: this.ranges[this.idx] ? this.ranges[this.idx].toString() : null, ...this.opts,
    };
  }
}
