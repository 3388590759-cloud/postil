// 源码行号 ⇄ 页面位置映射（从 MdReader 0.2 的 sync.js 迁移，改为按标签的滚动容器计算）
// 用于记住阅读位置、恢复位置、命令行 文件:行号 跳转、目录高亮当前章节。
// 各块的位置按“布局版本”缓存：内容尺寸变化（窗口宽度、缩放、图表绘制完成、图片加载、折叠展开）时
// ResizeObserver 让缓存失效。查询用二分查找，几 MB 的文档滚动时也不用逐个测量几万个元素（F2-14）
export class LineMap {
  constructor(scroller, content) {
    this.scroller = scroller;
    this.content = content;
    this.entries = null;
    this.byTop = null;
    /** 布局版本：每次失效加一，目录等按它判断自己缓存的位置是否过期 */
    this.epoch = 0;
    this.ro = new ResizeObserver(() => this.invalidate());
    this.ro.observe(content);
  }

  invalidate() {
    this.entries = null;
    this.byTop = null;
    this.epoch++;
  }

  /** 按行号排序的块：{ line, end, el, top, h }，top 是相对滚动内容顶部的位置 */
  list() {
    if (this.entries) return this.entries;
    const out = [];
    const sr = this.scroller.getBoundingClientRect();
    // 滚动容器被隐藏（源码模式、后台标签）时量不出位置，不缓存
    if (!sr.height) return out;
    const base = sr.top - this.scroller.scrollTop;
    for (const el of this.content.querySelectorAll('[data-line]')) {
      if (el.closest('.mermaid-src')) continue;
      const r = el.getBoundingClientRect();
      if (!r.height && !r.width && !el.getClientRects().length) continue;
      const line = Number(el.getAttribute('data-line'));
      // data-line-end：块的结束行（不含）
      const end = Number(el.getAttribute('data-line-end'));
      if (Number.isFinite(line)) out.push({ line, end: end > line ? end : null, el, top: r.top - base, h: r.height });
    }
    // 稳定排序：同一行上父元素在前、子元素在后（查找时取最内层）
    out.sort((a, b) => a.line - b.line);
    this.entries = out;
    this.byTop = out.slice().sort((a, b) => a.top - b.top || a.line - b.line);
    return out;
  }

  /** 任意元素相对滚动内容顶部的位置（实时测量） */
  top(el) {
    return el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top + this.scroller.scrollTop;
  }

  /** 按行号排序的列表里最后一个 line <= target 的下标 */
  lastAtOrBefore(target) {
    const l = this.list();
    let lo = 0, hi = l.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (l[m].line <= target) lo = m + 1; else hi = m;
    }
    return lo - 1;
  }

  lineToY(line) {
    const l = this.list();
    // 第 0 行就是文档最顶上（含版心上边距），不是第一个块的顶部
    if (!l.length || line <= 0.001) return 0;
    const i = this.lastAtOrBefore(line);
    if (i < 0) return 0;
    const prev = l[i], next = l[i + 1];
    const py = prev.top;
    if (!next) {
      if (prev.end) return py + prev.h * Math.min(1, (line - prev.line) / (prev.end - prev.line));
      return py + Math.min(prev.h, Math.max(0, line - prev.line) * 24);
    }
    let ny = next.top;
    if (ny <= py) ny = py + prev.h;
    return py + (ny - py) * (line - prev.line) / Math.max(1, next.line - prev.line);
  }

  yToLine(y) {
    this.list();
    const bt = this.byTop;
    if (!bt || !bt.length) return 0;
    // prev：top <= y 的块里最靠下的（同一高度取行号最大的）；next：top > y 的第一个
    let lo = 0, hi = bt.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (bt[m].top <= y + 1) lo = m + 1; else hi = m;
    }
    if (lo === 0) return 0;
    const prev = bt[lo - 1], next = bt[lo];
    if (!next || next.line <= prev.line) {
      // 后面没有块了：知道块有几行就按比例换算，否则只在块内给出不到 1 行的偏移
      const f = Math.min(1, (y - prev.top) / (prev.h || 1));
      return prev.end ? prev.line + (prev.end - prev.line) * f : prev.line + Math.min(0.999, f);
    }
    return prev.line + (next.line - prev.line) * (y - prev.top) / Math.max(1, next.top - prev.top);
  }

  elementForLine(line) {
    const i = this.lastAtOrBefore(line);
    return i < 0 ? null : this.list()[i].el;
  }

  currentLine() {
    return this.yToLine(this.scroller.scrollTop + 2);
  }

  scrollToLine(line, behavior = 'instant') {
    this.scroller.scrollTo({ top: Math.max(0, this.lineToY(line)), behavior });
  }

  flashLine(line) {
    const el = this.elementForLine(line);
    if (el) flash(el);
  }

  dispose() {
    this.ro.disconnect();
  }
}

export function flash(el) {
  el.classList.remove('postil-flash');
  void el.offsetWidth;
  el.classList.add('postil-flash');
  setTimeout(() => el.classList.remove('postil-flash'), 1700);
}
