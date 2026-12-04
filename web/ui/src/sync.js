// 分屏同步（F3-03，迁移 MdReader 的 sync.js 并改为双向）：
// - 双向同步滚动：两边按“视口顶部对应的源码行”对齐。源码一侧用编辑器的行块位置，预览一侧用 LineMap
//   （data-line 块的位置缓存 + 二分查找）。只由用户最近操作的那一侧带动另一侧，被带动的一侧滚动时不反过来带动，不会来回抖
// - 光标所在的块在预览里淡色高亮
// - 点击预览把光标移到对应的源码行（docview.js 的 onClick 调用 DocView.clickToSource）

const DRIVE_EVENTS = ['wheel', 'pointerdown', 'keydown', 'touchstart'];

export class SplitSync {
  constructor(view) {
    this.v = view;
    /** 'src' | 'read'：最近一次用户操作的是哪一侧，只由它带动另一侧 */
    this.driver = null;
    this.raf = 0;
    this.curRaf = 0;
    /** 预览里正在高亮的块 */
    this.curEl = null;
    this.cursorHadClass = false;
    for (const ev of DRIVE_EVENTS) {
      view.read.addEventListener(ev, () => { this.driver = 'read'; }, { passive: true });
      // 编辑器的滚动容器在 .pane-source 里面，scroll 事件不冒泡，用捕获阶段收
      view.src.addEventListener(ev, () => { this.driver = 'src'; }, { passive: true, capture: true });
    }
    view.read.addEventListener('scroll', () => this.onScroll('read'), { passive: true });
    view.src.addEventListener('scroll', () => this.onScroll('src'), { passive: true, capture: true });
  }

  /** 现在是否在分屏同步 */
  on() {
    const v = this.v;
    return v.tab.mode === 'split' && !!v.editor && !!v.data && !v.error && v.visible();
  }

  onScroll(side) {
    if (side !== this.driver || this.raf || !this.on()) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.follow(side);
    });
  }

  /** 让另一侧跟上 side 这一侧 */
  follow(side) {
    if (!this.on()) return;
    const v = this.v;
    if (side === 'src') {
      if (!v.gated) v.map.scrollToLine(v.editor.topLine());
    } else {
      v.editor.scrollToLine(v.map.currentLine());
    }
  }

  /** 预览重新渲染、图表画好之后：不是预览在带动时，按源码重新对齐预览 */
  realign() {
    if (this.on() && this.driver !== 'read') this.follow('src');
    this.cursorMoved();
  }

  // ---------- 光标所在块的高亮 ----------
  cursorMoved() {
    if (this.curRaf) return;
    this.curRaf = requestAnimationFrame(() => {
      this.curRaf = 0;
      this.paintCursor();
    });
  }

  paintCursor() {
    const v = this.v;
    let el = null;
    // 非 Markdown 文件整篇是一个代码块或一张图，高亮整块没有意义
    if (this.on() && !v.gated && v.data.kind === 'markdown') el = this.blockAt(v.editor.cursor().line);
    if (el === this.curEl) return;
    this.clearCursor();
    if (el) {
      this.cursorHadClass = el.hasAttribute('class');
      el.classList.add('cursor-block');
      this.curEl = el;
    }
  }

  clearCursor() {
    if (this.curEl) {
      this.curEl.classList.remove('cursor-block');
      if (!this.cursorHadClass && this.curEl.getAttribute('class') === '') this.curEl.removeAttribute('class');
    }
    this.curEl = null;
  }

  /** 包含第 line 行的最内层块；落在块与块之间的空行上时没有 */
  blockAt(line) {
    const map = this.v.map;
    const list = map.list();
    // 按行号排序、同一行父元素在前：从最后一个起始行 <= line 的块往前找，先遇到的包含块就是最内层的
    for (let i = map.lastAtOrBefore(line), k = 0; i >= 0 && k < 400; i--, k++) {
      const e = list[i];
      if (line < (e.end ?? e.line + 1)) return e.el;
    }
    return null;
  }
}
