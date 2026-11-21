// 一个标签对应一个文档视图：读取、渲染、三种模式、阅读位置、缩放、字数统计、链接
import { invoke } from './ipc.js';
import { el, esc, dirname, debounce, toast } from './util.js';
import { renderDocument, toLocalPath, splitHash, slugify } from './render.js';
import { renderMermaid } from './mermaid.js';
import { LineMap } from './linemap.js';

const DOC_EXT = /\.(md|markdown|mdown|mkd|mkdn|mdx|mmd|mermaid|dot|gv|csv|tsv|json|ya?ml|log|txt)$/i;
export const isDocPath = (p) => DOC_EXT.test(String(p).split(/[?#]/)[0]);

export const appearance = { theme: 'report', scheme: 'light' };

const CJK_RE = /[㐀-鿿豈-﫿\u{20000}-\u{2fa1f}]/gu;
const WORD_RE = /[A-Za-z0-9À-ɏ]+(?:['’.\-][A-Za-z0-9À-ɏ]+)*/g;

export class DocView {
  /**
   * @param tab   标签状态对象（由 TabManager 持有，这里直接读写 mode / line / zoom / encoding / jump）
   * @param hooks { changed(view, structural), status(view) }
   */
  constructor(tab, hooks) {
    this.tab = tab;
    this.hooks = hooks;
    this.el = el('section', 'doc');
    this.src = el('div', 'pane pane-source', { tabindex: '-1' });
    this.srcBox = el('div', 'source');
    this.src.append(this.srcBox);
    this.read = el('div', 'pane pane-read', { tabindex: '-1' });
    this.content = el('article', 'content');
    this.read.append(this.content);
    this.el.append(this.src, this.read);
    this.map = new LineMap(this.read, this.content);
    this.data = null;
    this.error = null;
    this.loading = null;
    this.srcBuilt = false;
    this.userTouched = false;
    this.targetLine = 0;
    this.stats = null;
    this.saved = null;
    this.applyMode();
    this.applyZoom();

    const touch = () => { this.userTouched = true; };
    for (const p of [this.read, this.src]) {
      p.addEventListener('wheel', touch, { passive: true });
      p.addEventListener('pointerdown', touch);
      p.addEventListener('keydown', touch);
      p.addEventListener('scroll', () => this.saveLine(), { passive: true });
    }
    this.content.addEventListener('click', (e) => this.onClick(e));
    this.saveLine = debounce(() => {
      if (!this.data || !this.visible()) return;
      this.tab.line = this.currentLine();
      this.hooks.changed(this, false);
    }, 250);
  }

  visible() { return this.el.classList.contains('active'); }

  ensureLoaded() {
    if (!this.loading) this.loading = this.load();
    return this.loading;
  }

  async load() {
    const t0 = performance.now();
    try {
      this.data = await invoke('read_doc', { path: this.tab.path, encoding: this.tab.encoding || null });
      this.error = null;
    } catch (e) {
      this.data = null;
      this.error = String(e);
    }
    this.render();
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

  render() {
    this.map.invalidate();
    this.srcBuilt = false;
    if (this.error) {
      this.el.dataset.kind = 'error';
      this.content.innerHTML = `<div class="doc-error"><h2>无法打开这个文件</h2><p>${esc(this.error)}</p><p class="doc-error-path">${esc(this.tab.path)}</p></div>`;
      this.srcBox.textContent = '';
      this.stats = null;
      return;
    }
    const d = this.data;
    this.el.dataset.kind = d.kind;
    this.content.innerHTML = renderDocument(d.text, { kind: d.kind, lang: d.lang, baseDir: dirname(d.path) });
    this.markTables();
    if (this.tab.mode !== 'read') this.buildSource();
    this.computeStats();
    // 命令行 文件:行号（从 1 开始）优先于记住的阅读位置
    let flash = false;
    if (this.tab.jump != null) {
      this.tab.line = Math.max(0, this.tab.jump - 1);
      this.tab.jump = null;
      flash = true;
    }
    // 跨文档链接 a.md#节：定位到锚点所在的块，后面图表绘制完成后的重新定位也按这一行
    if (this.tab.anchor) {
      const a = this.findAnchor(this.tab.anchor);
      this.tab.anchor = null;
      const ln = a && Number(a.closest('[data-line]')?.getAttribute('data-line'));
      if (Number.isFinite(ln)) this.tab.line = ln;
    }
    this.targetLine = this.tab.line || 0;
    this.userTouched = false;
    if (this.visible()) this.scrollToLine(this.targetLine);
    if (flash) setTimeout(() => this.map.flashLine(this.targetLine), 60);
    renderMermaid(this.content, appearance.theme, appearance.scheme).then(() => {
      this.map.invalidate();
      this.markTables();
      // 图表绘制完成后高度变化：用户还没动过就重新定位一次
      if (!this.userTouched && this.visible()) this.scrollToLine(this.targetLine);
    });
  }

  rerenderDiagrams() {
    if (!this.data) return;
    renderMermaid(this.content, appearance.theme, appearance.scheme).then(() => this.map.invalidate());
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
    const n = text.split('\n').length;
    const ln = el('div', 'ln', { 'aria-hidden': 'true' });
    ln.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
    const code = el('pre', 'code');
    code.textContent = text;
    this.srcBox.replaceChildren(ln, code);
    this.srcLines = n;
    this.srcBuilt = true;
  }

  srcMetrics() {
    const ln = this.srcBox.firstElementChild;
    if (!ln) return { lh: 20, top: 0 };
    const r = ln.getBoundingClientRect();
    const top = r.top - this.src.getBoundingClientRect().top + this.src.scrollTop;
    return { lh: r.height / Math.max(1, this.srcLines) || 20, top };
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

  scrollToLine(line) {
    if (this.tab.mode !== 'source') this.map.scrollToLine(line);
    if (this.tab.mode !== 'read') {
      const { lh, top } = this.srcMetrics();
      this.src.scrollTo({ top: Math.max(0, top + line * lh - 8), behavior: 'instant' });
    }
  }

  /** 切换标签时：隐藏前记住像素位置，显示后原样恢复 */
  beforeHide() {
    if (this.data) this.tab.line = this.currentLine();
    this.saved = { read: this.read.scrollTop, src: this.src.scrollTop };
  }

  afterShow() {
    this.map.invalidate();
    if (this.saved) {
      this.read.scrollTop = this.saved.read;
      this.src.scrollTop = this.saved.src;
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
    this.targetLine = line;
    this.scrollToLine(line);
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
    this.hooks.changed(this, true);
    this.hooks.status(this);
  }

  // ---------- 统计 ----------
  computeStats() {
    const d = this.data;
    if (!d) { this.stats = null; return; }
    if (d.kind !== 'markdown') {
      this.stats = { lines: d.text.split(/\r\n|\r|\n/).length };
      return;
    }
    const c = this.content.cloneNode(true);
    for (const x of c.querySelectorAll('.katex-mathml, .mermaid-src, .ln, .code-head, .front-matter')) x.remove();
    const text = c.textContent || '';
    const cjk = (text.match(CJK_RE) || []).length;
    const words = (text.replace(CJK_RE, ' ').match(WORD_RE) || []).length;
    this.stats = { chars: cjk + words, minutes: Math.max(1, Math.round(cjk / 400 + words / 200)) };
  }

  // ---------- 链接与按钮 ----------
  onClick(e) {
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
    if (!a || !this.content.contains(a)) return;
    e.preventDefault();
    const href = (a.getAttribute('href') || '').trim();
    if (!href) return;
    if (href.startsWith('#')) { this.scrollToAnchor(href.slice(1)); return; }
    if (/^(https?:|mailto:)/i.test(href)) {
      invoke('open_external', { url: href }).catch((err) => toast(String(err), { error: true }));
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
    this.userTouched = true;
    this.read.scrollTo({ top: Math.max(0, this.map.top(target) - 12), behavior: 'smooth' });
  }

  dispose() {
    this.saveLine.cancel();
    this.el.remove();
  }
}
