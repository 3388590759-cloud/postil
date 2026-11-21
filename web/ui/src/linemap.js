// 源码行号 ⇄ 页面位置映射（从 MdReader 0.2 的 sync.js 迁移，改为按标签的滚动容器计算）
// 用于记住阅读位置、恢复位置、命令行 文件:行号 跳转
export class LineMap {
  constructor(scroller, content) {
    this.scroller = scroller;
    this.content = content;
    this.entries = null;
  }

  invalidate() { this.entries = null; }

  list() {
    if (this.entries) return this.entries;
    const out = [];
    for (const el of this.content.querySelectorAll('[data-line]')) {
      if (el.closest('.mermaid-src')) continue;
      if (!el.getClientRects().length) continue;
      const line = Number(el.getAttribute('data-line'));
      // data-line-end：块的结束行（不含），目前只有代码块带；整篇日志、JSON 等也是一个代码块
      const end = Number(el.getAttribute('data-line-end'));
      if (Number.isFinite(line)) out.push({ line, end: end > line ? end : null, el });
    }
    out.sort((a, b) => a.line - b.line);
    this.entries = out;
    return out;
  }

  top(el) {
    return el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top + this.scroller.scrollTop;
  }

  lineToY(line) {
    const l = this.list();
    // 第 0 行就是文档最顶上（含版心上边距），不是第一个块的顶部
    if (!l.length || line <= 0.001) return 0;
    let prev = null, next = null;
    for (const e of l) {
      if (e.line <= line) prev = e;
      else { next = e; break; }
    }
    if (!prev) return 0;
    const py = this.top(prev.el);
    if (!next) {
      const h = prev.el.getBoundingClientRect().height;
      if (prev.end) return py + h * Math.min(1, (line - prev.line) / (prev.end - prev.line));
      return py + Math.min(h, Math.max(0, line - prev.line) * 24);
    }
    let ny = this.top(next.el);
    if (ny <= py) ny = py + prev.el.getBoundingClientRect().height;
    return py + (ny - py) * (line - prev.line) / Math.max(1, next.line - prev.line);
  }

  yToLine(y) {
    const l = this.list();
    if (!l.length) return 0;
    let prev = null, prevTop = -Infinity, next = null, nextTop = Infinity;
    for (const e of l) {
      const t = this.top(e.el);
      if (t <= y + 1) {
        if (t > prevTop || (t === prevTop && e.line > prev.line)) { prev = e; prevTop = t; }
      } else if (t < nextTop) { next = e; nextTop = t; }
    }
    if (!prev) return 0;
    if (!next || next.line <= prev.line) {
      // 后面没有块了：知道块有几行就按比例换算，否则只在块内给出不到 1 行的偏移
      const h = prev.el.getBoundingClientRect().height || 1;
      const f = Math.min(1, (y - prevTop) / h);
      return prev.end ? prev.line + (prev.end - prev.line) * f : prev.line + Math.min(0.999, f);
    }
    return prev.line + (next.line - prev.line) * (y - prevTop) / Math.max(1, nextTop - prevTop);
  }

  elementForLine(line) {
    let best = null;
    for (const e of this.list()) {
      if (e.line <= line) best = e.el;
      else break;
    }
    return best;
  }

  currentLine() {
    return this.yToLine(this.scroller.scrollTop + 2);
  }

  scrollToLine(line) {
    this.scroller.scrollTo({ top: Math.max(0, this.lineToY(line)), behavior: 'instant' });
  }

  flashLine(line) {
    const el = this.elementForLine(line);
    if (!el) return;
    el.classList.remove('postil-flash');
    void el.offsetWidth;
    el.classList.add('postil-flash');
    setTimeout(() => el.classList.remove('postil-flash'), 1700);
  }
}
