// 一个标签对应一个文档视图：读取、渲染（含增量渲染）、三种模式、阅读位置、缩放、字数统计、
// 链接、双击跳源码、图表懒渲染与看大图、大文档保护；
// 源码编辑（F3）：编辑器按需创建，未保存状态、保存、编码与换行转换、崩溃恢复备份、分屏同步；
// 批注（F4）：每个视图一个 Comments（comments.js），批注栏放在阅读视图里
import { diagnosticText, t as uiText } from './i18n.js';
import { invoke, log } from './ipc.js';
import { el, esc, basename, dirname, debounce, toast, visibleText, linkTip, openDetails } from './util.js';
import { documentAnchor, markdownHeadings, renderDocument, updatePlainTableRows, toLocalPath, splitHref, slugify } from './render.js';
import { renderMermaidBlocks, diagramActions, preloadMermaid } from './mermaid.js';
import { elementAt } from './composer.js';
import { diagramAction } from './health.js';
import { LineMap, flash } from './linemap.js';
import { openLightbox, closeLightboxOf, refreshLightbox } from './lightbox.js';
import { SourceEditor, loadEditor, dominantEol } from './editor.js';
import { formatToolbar, pasteIntoEditor, updateFormatHints } from './editor-tools.js';
import { SplitSync } from './sync.js';
import { saveView } from './save.js';
import { settings } from './settings.js';
import { Comments } from './comments.js';
import { choose } from './dialog.js';
import { captureAnchor, restoreAnchor, captureSourceAnchor, restoreSourceAnchor } from './follow.js';
import { ChangeMarks } from './changes.js';
import { appearance } from './appearance.js';
import { populateWiki, rememberWikiFolds, wikiDestination } from './wiki.js';
import { createFormatPreview, extraFormat } from './format-preview.js';
import { textFormat, TextControls } from './text-view.js';

const { morphdom } = window.PostilV;

const DOC_EXT = /\.(md|markdown|mdown|mkd|mkdn|mdx|mmd|mermaid|dot|gv|csv|tsv|json|ya?ml|log|txt|html)$/i;
export const isDocPath = (p) => DOC_EXT.test(String(p));

/** 显示高度超过阅读区高度的这个比例的图表，提示点击看大图（F12-04） */
const TALL_DIAGRAM = 0.7;
/** 比正文宽、缩小到自然尺寸的这个比例以下的图表，同样提示点击看大图 */
const SMALL_DIAGRAM = 0.6;

/** 宽表格的滚动阴影（F12-03）：左边 / 右边还有内容时显示 */
function tableShadow(w) {
  const max = w.scrollWidth - w.clientWidth;
  w.classList.toggle('sh-l', w.scrollLeft > 1);
  w.classList.toggle('sh-r', w.scrollLeft < max - 1);
}

/** 超过这个大小（字节）的文档先提示，不直接渲染（F2-14） */
export const LARGE_DOC = 5 * 1024 * 1024;
/** 文本变化后，停止变化这么久再刷新阅读视图（F2-01） */
export const REFRESH_MS = 300;
/** 有未保存的修改时，每隔这么久备份一次（F3-05） */
export const BACKUP_MS = 10000;
/** 只看源码时，超过这个长度的文档不在输入时刷新（看不见的）阅读视图，切回阅读或分屏时再刷新 */
const DEFER_HIDDEN_RENDER = 512 * 1024;

const CJK_RE = /[㐀-鿿豈-﫿\u{20000}-\u{2fa1f}]/gu;
const WORD_RE = /[A-Za-z0-9À-ɏ]+(?:['’.\-][A-Za-z0-9À-ɏ]+)*/g;
// 提示卡片的英文标题只在卡片标题里隐藏（主题 .callout-title .ct-en），正文里同名的元素照常统计
const STATS_SKIP = '.katex-mathml, .mermaid-src, .mermaid-action, .ln, .code-head, .front-matter, .callout-title .ct-en, #views > .doc.is-welcome .welcome-actions';
/** 锚点跳转后闪一下的块：标题、段落、列表项（脚注）、表格行等 */
const FLASH_BLOCK = 'h1, h2, h3, h4, h5, h6, p, li, tr, dt, dd, blockquote, pre, .code-block, .mermaid-block, .math-block, figure';
/** 分屏时点击这些元素不跳源码（它们有自己的点击行为） */
const NO_CLICK_JUMP = 'a, button, input, summary, label, img, .mermaid-block, .doc-gate, .code-copy, #views > .doc.is-welcome .welcome-actions';
const ABS_LOCAL = /^([a-zA-Z]:[\\/]|\\\\|\/\/)/;
const URI_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;

const fmtMB = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
const fmtTime = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 按扩展名推断文档类型、高亮语言和只读（与 Rust 的 docs::kind_of 一致）：文件已经不在、另存为换了扩展名时用 */
function kindOfPath(p) {
  const ext = String(p).split('.').pop().toLowerCase();
  const readonly = ext === 'mdx';
  if (['mmd', 'mermaid'].includes(ext)) return { kind: 'mermaid', lang: '', readonly };
  const code = { dot: 'dot', gv: 'dot', csv: 'plaintext', tsv: 'plaintext', json: 'json', yaml: 'yaml', yml: 'yaml', log: 'plaintext', txt: 'plaintext', html: 'html' };
  return code[ext] ? { kind: 'code', lang: code[ext], readonly } : { kind: 'markdown', lang: '', readonly };
}

/** 增量渲染时保留没变的节点：画好的 Mermaid 图（连同“点击查看大图”标记）、展开的 details、表格的横向滚动和阴影标记 */
function keepNode(from, to) {
  if (from.nodeType !== 1) return true;
  const cl = from.classList;
  if (cl.contains('mermaid-block') && from.dataset.rendered && from.dataset.chart === to.dataset.chart && from.dataset.hash === to.dataset.hash &&
      from.querySelector('.mermaid-src')?.textContent === to.querySelector('.mermaid-src')?.textContent) {
    for (const a of ['data-line', 'data-line-end']) {
      const v = to.getAttribute(a);
      if (v == null) from.removeAttribute(a); else if (from.getAttribute(a) !== v) from.setAttribute(a, v);
    }
    return false;
  }
  if (cl.contains('table-wrap')) for (const c of ['scroll', 'frozen', 'sh-l', 'sh-r']) if (cl.contains(c)) to.classList.add(c);
  if (from.tagName === 'DETAILS' && from.dataset.default === to.dataset.default &&
      from.parentElement?.dataset.callout === to.parentElement?.dataset.callout) to.toggleAttribute('open', from.open);
  return !from.isEqualNode(to);
}

const nodeKey = (n) => (n.getAttribute && (n.getAttribute('data-key') || n.id)) || undefined;

function plainPreviewBlock(node) {
  if (node.nodeType === Node.TEXT_NODE) return !node.data.trim();
  if (node.nodeType !== Node.ELEMENT_NODE || !node.hasAttribute('data-line') || nodeKey(node)) return false;
  if (node.tagName === 'P') return node.childElementCount === 0;
  return (node.tagName === 'UL' || node.tagName === 'OL') && [...node.children].every(
    (item) => item.tagName === 'LI' && item.childElementCount === 0 && !nodeKey(item),
  );
}

// 连续输入时只解析空行之间的普通段落和紧凑列表。用旧片段校验边界，嵌套、跨块语法等仍走整篇解析。
function patchParagraph(content, before, after, baseDir) {
  if (!before || before.length < 16384 || before.includes('<')) return false;
  const a = before.split(/\r\n?|\n/), b = after.split(/\r\n?|\n/);
  if (a.length !== b.length) return false;
  let start = 0, end = a.length;
  while (start < end && a[start] === b[start]) start++;
  if (start === end) return false;
  while (a[end - 1] === b[end - 1]) end--;
  while (start && a[start - 1]) start--;
  while (end < a.length && a[end]) end++;
  if (end - start > 32) return false;
  const plain = /^(?:- )?[\p{L}\p{N}][\p{L}\p{N} ,，。！？、-]+$/u;
  for (let i = start; i < end; i++) if (!plain.test(a[i]) || !plain.test(b[i])) return false;
  const first = content.querySelector(`:scope > [data-line="${start}"]`);
  if (!first) return false;
  // Markdown 列表的行号区间包含末尾的空行，丢掉它会让旧节点校验失败。
  let boundary = end;
  while (boundary < a.length && !a[boundary]) boundary++;
  function fragment(lines) {
    const text = lines.slice(start, boundary).join('\n') + (boundary < lines.length ? '\n' : '');
    const result = renderDocument(text, { kind: 'markdown', baseDir, fragment: true });
    for (const node of result.querySelectorAll('[data-line]')) {
      node.dataset.line = Number(node.dataset.line) + start;
      if (node.dataset.lineEnd) node.dataset.lineEnd = Number(node.dataset.lineEnd) + start;
    }
    return result;
  }
  const old = fragment(a), next = fragment(b);
  const range = document.createRange();
  range.setStartBefore(first);
  let cur = first;
  for (const node of old.childNodes) {
    if (!cur?.isEqualNode(node) || !plainPreviewBlock(node) || cur.contains(document.activeElement)) return false;
    if (!window.getSelection().isCollapsed && window.getSelection().containsNode(cur, true)) return false;
    range.setEndAfter(cur);
    cur = cur.nextSibling;
  }
  if (![...next.childNodes].every(plainPreviewBlock)) return false;
  range.deleteContents();
  range.insertNode(next);
  return true;
}

// 列表和段落相互转换时，morphdom 会跨过相邻章节去寻找同标签节点。局部替换无交互状态的块，保留前后的原节点。
function updatePlainPreviewBlocks(content, box) {
  if (content.childElementCount === box.childElementCount) return false;
  const current = [...content.childNodes];
  const next = [...box.childNodes];
  let start = 0, currentEnd = current.length, nextEnd = next.length;
  while (start < currentEnd && start < nextEnd && current[start].isEqualNode(next[start])) start++;
  while (currentEnd > start && nextEnd > start && current[currentEnd - 1].isEqualNode(next[nextEnd - 1])) {
    currentEnd--;
    nextEnd--;
  }
  if (currentEnd === current.length) return false;
  const oldBlocks = current.slice(start, currentEnd);
  const newBlocks = next.slice(start, nextEnd);
  if (!oldBlocks.every(plainPreviewBlock) || !newBlocks.every(plainPreviewBlock)) return false;
  if (oldBlocks.some((node) => node.contains(document.activeElement))) return false;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && oldBlocks.some((node) => selection.containsNode(node, true))) return false;
  const replacement = document.createDocumentFragment();
  for (const node of newBlocks) replacement.append(node);
  for (const node of oldBlocks) node.remove();
  content.insertBefore(replacement, current[currentEnd] ?? null);
  return true;
}

export class DocView {
  /**
   * @param tab   标签状态对象（由 TabManager 持有，这里直接读写 mode / line / zoom / encoding / jump）
   * @param hooks { changed(view, structural), status(view), openDoc(path, anchor), rendered(view),
   *                dirty(view), renamed(view), cursor(view), edited(view),
   *                compose(view, how, rect), railToggle(on), showComments(view) }
   */
  constructor(tab, hooks) {
    this.tab = tab;
    this.hooks = hooks;
    this.el = el('section', 'doc');
    // 源码编辑器（CodeMirror）挂在这里，第一次进入源码或分屏时才创建
    this.src = el('div', 'pane pane-source', { tabindex: '-1' });
    this.srcMsg = el('div', 'src-msg', { text: uiText("docview.opening-editor") });
    this.src.append(this.srcMsg);
    this.src.addEventListener('postil-vim-save', () => this.save());
    this.src.addEventListener('paste', e => {
      if (!this.editor?.view.contentDOM.contains(e.target) || this.data.kind !== 'markdown' || this.data.readonly) return;
      const files = Array.from(e.clipboardData?.files || []).filter(f => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      pasteIntoEditor(this, files);
    }, true);
    this.read = el('div', 'pane pane-read', { tabindex: '0', 'aria-label': uiText("docview.document-reading-area") });
    this.content = el('article', 'content');
    this.read.append(this.content);
    // 恢复未保存内容等提示，浮在文档顶部
    this.banner = el('div', 'doc-banner', { role: 'alert' });
    this.banner.hidden = true;
    this.el.append(this.src, this.read, this.banner);
    this.marks = new ChangeMarks(this);
    this.map = new LineMap(this.read, this.content);
    this.data = null;
    this.error = null;
    this.loading = null;
    /** 源码编辑器（SourceEditor），按需创建 */
    this.editor = null;
    this.editorP = null;
    /** 编辑器创建好之前请求的光标位置（双击跳源码）：{ line, col } */
    this.pendingReveal = null;
    /** 有未保存的修改（内容变了，或换行符转换了还没保存） */
    this.dirty = false;
    /** 用户转换了换行符、还没保存：CRLF | LF */
    this.eolOverride = null;
    /** 编辑所基于的磁盘版本的指纹与原文：保存时比对磁盘指纹，冲突时作为三方合并基准（F3-04、F3-07） */
    this.baseHash = null;
    this.baseText = null;
    this.stagedReopens = null;
    /** 正在进行的保存（save.js） */
    this.saving = null;
    /** 自动保存遇到冲突或错误后暂停，手动保存成功后恢复 */
    this.autoPaused = false;
    /** 正在询问关闭（保存 / 不保存 / 取消）：期间不自动保存 */
    this.closing = false;
    this.autoTimer = 0;
    this.editTimer = 0;
    this.backupTimer = 0;
    this.backupVer = null;
    this.hasBackup = false;
    /** 阅读视图落后于当前内容（只看源码时没刷新） */
    this.stale = false;
    this.disposed = false;
    this.userTouched = false;
    this.targetLine = 0;
    this.stats = null;
    /** 切走标签前的位置，切回来时恢复 */
    this.hidePos = null;
    /** 切走标签前捕获的锚点块与源码行：后台自动重载后切回时按锚点恢复位置（F6-02） */
    this.hideAnchor = null;
    this.hideSrcAnchor = null;
    this.pendingAnchorRestore = false;
    /** 自动重载后暂存的锚点块：懒渲染的 Mermaid 图随后撑开高度时仍保持位置，用户滚动后清除 */
    this.reloadAnchor = null;
    /** 顶部提示条当前类型：backup（崩溃恢复，优先级更高） | external（外部修改 / 删除） */
    this.bannerKind = null;
    /** 外部文件状态（F6）：null 正常 · modified 有未保存修改且磁盘已变 · deleted 文件已删 · pending 自动重载已暂停且磁盘有更新 · error 读取受阻 */
    this.externalState = null;
    this.externalHash = null;
    this.externalErr = null;
    this.externalDismissed = null;
    /** 外部检查串行队列与序号，防并发乱序 */
    this.reloading = false;
    this.reloadQueued = null;
    this.reloadSeq = 0;
    this.reloadCount = 0;
    this.reloadedAt = null;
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
    this.updateWelcomeClass();

    // 图表懒渲染：进入视口上下一屏范围内才画（F2-14）
    this.near = new Set();
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) this.near.add(en.target); else this.near.delete(en.target);
      }
      this.drawNear();
    }, { root: this.read, rootMargin: '100% 0px' });

    const touch = () => { this.userTouched = true; this.reloadAnchor = null; clearTimeout(this.lbTimer); };
    for (const p of [this.read, this.src]) {
      // 编辑器的滚动容器在 .pane-source 里面，滚动事件不冒泡，源码一侧用捕获阶段收
      const capture = p === this.src;
      p.addEventListener('wheel', touch, { passive: true, capture });
      p.addEventListener('pointerdown', touch, { capture });
      p.addEventListener('keydown', touch, { capture });
      p.addEventListener('scroll', () => this.saveLine(), { passive: true, capture });
    }
    // 宽表格在容器里横向滚动：滚动事件不冒泡，用捕获阶段收，更新两侧的滚动阴影（F12-03）
    this.content.addEventListener('scroll', (e) => {
      const w = e.target;
      if (w.classList && w.classList.contains('table-wrap')) tableShadow(w);
    }, { passive: true, capture: true });
    // 正文或阅读区的大小变了（窗口、批注栏、分屏、缩放、切回这个标签）：重新判断宽表格和高图表。
    // 放到下一帧做，避免在 ResizeObserver 回调里改布局引起循环通知
    this.layoutRaf = 0;
    this.ro = new ResizeObserver(() => {
      if (this.layoutRaf || this.disposed) return;
      this.layoutRaf = requestAnimationFrame(() => { this.layoutRaf = 0; if (!this.disposed) this.markLayout(); });
    });
    this.ro.observe(this.content);
    this.ro.observe(this.read);
    this.content.addEventListener('click', (e) => this.onClick(e));
    this.content.addEventListener('keydown', (e) => this.onReaderKey(e));
    this.content.addEventListener('dblclick', (e) => this.onDblClick(e));
    this.content.addEventListener('mouseover', (e) => this.onHover(e));
    this.content.addEventListener('mouseout', (e) => { if (e.target.closest('a[href]')) linkTip(null); });
    this.banner.addEventListener('click', (e) => this.onBanner(e));
    this.saveLine = debounce(() => {
      if (!this.data || !this.visible()) return;
      this.tab.line = this.currentLine();
      this.hooks.changed(this, false);
    }, 250);
    this.refreshSoon = debounce(() => this.update(), REFRESH_MS);
    this.sync = new SplitSync(this);
    this.cmts = new Comments(this);
  }

  visible() { return this.el.classList.contains('active'); }

  /** 是否是内置欢迎文档（F13-01）：只有它允许激活文末动作按钮 */
  isWelcome() { return !!(this.tab.path && this.hooks.isWelcome && this.hooks.isWelcome(this.tab.path)); }

  updateWelcomeClass() { this.el.classList.toggle('is-welcome', this.isWelcome()); }

  /** 程序发起的跳转（目录、查找、锚点）：之后图表绘制完成时不再按旧行号重新定位 */
  touch() { this.userTouched = true; this.reloadAnchor = null; }

  ensureLoaded() {
    if (!this.loading) this.loading = this.load();
    return this.loading;
  }

  async load() {
    this.reloadSeq++;
    const t0 = performance.now();
    const had = !!this.data && !this.error;
    const first = !this.data && !this.error;
    try {
      this.data = await invoke('read_doc', { path: this.tab.path, encoding: this.tab.encoding || null });
      this.error = null;
    } catch (e) {
      this.data = null;
      this.error = String(e);
    }
    if (this.disposed) return;
    this.updateTextControls();
    if (this.data) {
      this.baseHash = this.data.hash;
      this.baseText = this.data.text;
      this.stagedReopens = null;
      this.eolOverride = null;
      this.clearExternalState();
      // 重新读取（换编码重新解码、别的窗口保存了同一文件）：编辑器内容整体换成新读到的
      if (this.editor) {
        this.editor.setReadOnly(this.isReadonly());
        this.editor.reset(this.data.text);
        if (this.data.paged) this.textControls.reload();
      }
      this.updateDirty();
    }
    // 已经显示过的文档（换编码重新读取）走增量渲染，保留阅读位置和画好的图
    if (had && this.data && !this.data.paged) this.update(); else this.render();
    let cmtsP = null;
    if (this.data && !this.data.paged) cmtsP = this.cmts.load();
    this.loadMs = performance.now() - t0;
    this.loadedAt = Date.now();
    this.el.dataset.loaded = '1';
    this.hooks.status(this);
    if (this.data && this.tab.mcpCommentId) {
      const cid = this.tab.mcpCommentId;
      this.tab.mcpCommentId = null;
      Promise.resolve(cmtsP).then(() => { if (!this.disposed) this.jumpToComment(cid); });
    }
    if (this.data) this.marks.apply(this.data.changes, true);
    if (first) this.checkingBackup = this.checkBackup();
  }

  /** 以指定编码重新读取（状态栏切换编码） */
  async reload(encoding) {
    if (this.data && this.visible()) this.tab.line = this.currentLine();
    this.tab.encoding = encoding || null;
    this.loading = this.load();
    await this.loading;
    this.hooks.changed(this, true);
  }

  /** 当前内容：编辑器里的（换行为 \n），没打开过编辑器就是读到的原文 */
  text() {
    return this.editor ? this.editor.text() : (this.data ? this.data.text : '');
  }

  /**
   * 内容被整体换掉（外部直接替换或测试驱动）：作为新的基准，停止变化 REFRESH_MS 后增量刷新阅读视图（F2-01）。
   * 只比对、替换变化的节点，阅读位置和没变的图表保持不动。用户自己的编辑走编辑器，不经过这里
   */
  setText(text) {
    if (!this.data) return;
    this.data.text = String(text);
    if (this.editor) {
      // 不是用户的编辑：不走输入时的刷新、备份和自动保存
      this.external = true;
      try { this.editor.replaceText(this.data.text, { history: false }); } finally { this.external = false; }
      this.editor.markSaved();
      this.updateDirty();
    }
    this.refreshSoon();
  }

  // ---------- AI 跟随：外部变化检查与静默自动重载（F6-01、F6-02） ----------
  clearExternalState() {
    this.externalState = null;
    this.externalHash = null;
    this.externalErr = null;
    this.externalDismissed = null;
    this.hideExternalBanner();
  }

  /**
   * 检查磁盘上的文件有没有被外部修改或删除（由文件监视、窗口重新获得焦点、恢复自动重载或手动重载触发）。
   * - 无未保存修改且开启自动重载（或 force = true）：静默增量重载，按锚点块保持阅读位置（F6-02）
   * - 有未保存修改：绝不覆盖用户输入，记录外部状态并显示非阻塞提示条
   * - 文件被删除：保留屏幕上的当前内容，状态栏与提示条标出“文件已删除”；文件重建后自动恢复
   * @param force   手动重载：自动重载暂停时也重载。不表示可以覆盖输入
   * @param discard 用户已确认丢弃发起时的未保存修改：读到磁盘正文之后才丢弃，读不到时草稿保留
   * @param ver     发起时的编辑器版本：排队、等保存落盘后再执行时原样带上，之后的输入不算在确认丢弃的范围内
   */
  async checkExternal({ force = false, discard = false, reason = 'watch', ver = null } = {}) {
    if (this.disposed || !this.tab.path) return false;
    // 后台标签还没做过首次加载：等切过去时 ensureLoaded 直接读最新版
    if (!this.data && !this.error) return false;
    if (this.textControls?.follow && !this.dirty) force = true;
    const autoOn = settings.follow?.autoReload !== false;
    if (this.data?.paged && (force || autoOn)) {
      return this.textControls.reload({ automatic: !force });
    }
    const ver0 = ver ?? (this.editor ? this.editor.version : 0);
    const req = { force, discard, reason, ver: ver0 };
    // 本窗口正在保存：等保存落盘后再核对，避免把自己的 ReplaceFileW 误判成外部修改
    if (this.saving) {
      this.saving.finally(() => { if (!this.disposed) this.checkExternal(req); });
      return false;
    }
    if (this.reloading) {
      const q = this.reloadQueued;
      this.reloadQueued = q ? { reason, force: q.force || force, discard: q.discard || discard, ver: Math.min(q.ver, ver0) } : req;
      return false;
    }
    this.reloading = true;
    const mySeq = ++this.reloadSeq;
    const path = this.tab.path;
    const canReload = force || (!this.dirty && autoOn);
    const checkedData = this.data;
    // 丢弃本地修改时不带指纹：磁盘没变也要读回全文，才能把编辑器恢复成磁盘内容
    const displayedText = this.baseText;
    const expectHash = discard || !this.data ? null : (this.dirty ? this.baseHash : this.data.hash);
    let updated = false;
    try {
      const res = await invoke('check_doc', {
        path,
        expectHash,
        encoding: this.tab.encoding || null,
        includeDoc: canReload,
        displayedHash: this.data?.hash,
        logPaging: true,
      });
      const changes = res.doc?.changes;
      if (res.doc && !res.doc.paged && displayedText != null && (!changes || changes.needsBase ||
          (res.doc.hash !== this.data?.hash && (!changes.baseTextHash || changes.baseTextHash !== this.data?.changes?.textHash)))) {
        res.doc.changes = { ...changes, edits: await invoke('follow_diff', { before: displayedText, after: res.doc.text }) };
      }
      if (this.disposed || this.tab.path !== path || mySeq !== this.reloadSeq) return false;
      if (checkedData?.paged && (this.data !== checkedData || checkedData.hash !== expectHash)) return false;
      // 读取期间用户开始保存：放弃本轮结果，保存完成后再核对
      if (this.saving) {
        this.reloadQueued = req;
        return false;
      }
      // 发起读取之后又有输入：这些输入不在确认丢弃的范围内，不能被磁盘内容覆盖
      const typed = (this.editor ? this.editor.version : 0) !== ver0;
      if (res.status === 'unchanged') {
        if (reason === 'manual' && !this.dirty) await this.hooks.settingsReloaded?.(path, reason);
        if (this.externalState) {
          this.clearExternalState();
          this.hooks.status(this);
        }
        return false;
      }
      if (res.status === 'deleted') {
        this.externalState = 'deleted';
        this.externalHash = null;
        this.externalErr = null;
        if (this.externalDismissed !== 'deleted') this.showExternalBanner();
        this.hooks.status(this);
        // 要丢弃的修改还没丢：文件不在了，草稿和备份都留着，保存时可以重新创建
        if (discard) toast(uiText("docview.this-file-is-no-longer-available-on"), { error: true, ms: 5000 });
        return false;
      }
      if (res.status === 'changed') {
        // 关键竞态保护：有未保存修改时，只有用户确认丢弃、且确认之后没有新输入才替换；
        // check_doc 异步等待期间用户开始打字（手动重载也一样）或暂停了自动重载，绝不覆盖
        const nowAuto = !settings.follow || settings.follow.autoReload !== false;
        if (this.dirty && (!discard || typed)) {
          this.externalState = 'modified';
          this.externalHash = res.hash || null;
          this.externalErr = null;
          if (!this.externalDismissed || this.externalDismissed !== this.externalHash) this.showExternalBanner();
          this.hooks.status(this);
          if (force) toast(uiText("docview.new-input-during-reloading-retained-not-reloaded"), { ms: 4000 });
          return false;
        }
        if (!force && !nowAuto) {
          this.externalState = 'pending';
          this.externalHash = res.hash || null;
          this.externalErr = null;
          // 能走到这里说明没有未保存修改、磁盘上也有可读的新版本：删除和冲突提示都已失效
          this.hideExternalBanner();
          this.hooks.status(this);
          return false;
        }
        if (res.doc) {
          this.applyExternalDoc(res.doc, { detectRemoved: reason !== 'peer-save' && reason !== 'welcome-reset' });
          updated = true;
          if (reason === 'manual') await this.hooks.settingsReloaded?.(path, reason);
          // 编辑器已换成磁盘内容、备份已删：剩下重开本轮已应用但没落盘的修改建议
          if (discard) await this.discard();
        } else {
          // 理论上 includeDoc=false 仅用于 dirty/paused；若状态刚变回可重载，补读一次
          this.reloadQueued = req;
        }
      }
    } catch (e) {
      if (this.disposed || this.tab.path !== path || mySeq !== this.reloadSeq) return false;
      const msg = String(e);
      log('error', uiText("docview.could-not-reload-the-file-1-2", path, msg));
      // 保留当前显示的正文，不清空成错误页
      if (this.data) {
        this.externalState = 'error';
        this.externalErr = msg;
        this.hooks.status(this);
      }
      if (force) toast(uiText("docview.reloading-failed-1", msg), { error: true, ms: 5000 });
    } finally {
      this.reloading = false;
      const next = this.reloadQueued;
      this.reloadQueued = null;
      if (next && !this.disposed) this.checkExternal(next);
    }
    return updated;
  }

  /** 应用外部新版本：无未保存修改时静默增量更新，按锚点块保持阅读位置（F6-02） */
  applyExternalDoc(doc, { detectRemoved = true } = {}) {
    const hadData = !!this.data && !this.error;
    const wasPaged = !!this.data?.paged;
    const previous = hadData && !this.dirty && !this.editor && !this.stale ? this.baseText : null;
    const vis = this.visible();
    // 传入新全文：视口顶部块在改动范围之外时按行号换算找回，不必遍历全部正文块
    const anchor = vis && hadData && this.tab.mode !== 'source' && !this.gated ? captureAnchor(this, doc.text) : null;
    const srcAnchor = vis && this.editor && this.tab.mode !== 'read' ? captureSourceAnchor(this.editor) : null;

    this.clearExternalState();
    this.data = doc;
    this.error = null;
    this.baseHash = doc.hash;
    this.baseText = doc.text;
    this.stagedReopens = null;
    this.eolOverride = null;
    // 编辑基准已和磁盘一致：冲突时暂停的自动保存恢复
    this.autoPaused = false;
    if (wasPaged || doc.paged) this.updateTextControls();
    if (doc.paged) {
      this.editor?.reset('');
      this.render();
      if (this.editor) this.textControls.reload();
      this.updateDirty();
      this.hooks.status(this);
      return;
    }

    if (this.editor) {
      // 外部重载清空旧版本的撤销历史，避免按 Ctrl+Z 把弃用或重写前的编辑混回新内容；光标和选区留在原来那段文字上
      this.editor.cfg.kind = doc.kind;
      this.editor.cfg.lang = doc.lang;
      this.editor.cfg.readOnly = this.isReadonly();
      this.editor.reset(doc.text, { preserveScroll: false, keepSelection: true });
      if (this.textControls?.follow) this.textControls.scrollEnd();
      else if (srcAnchor) restoreSourceAnchor(this.editor, srcAnchor);
      this.updateDirty();
      this.hooks.cursor && this.hooks.cursor(this);
    }

    if (!hadData) {
      this.render();
      this.cmts.load({ detectRemoved });
    } else if (this.gated && doc.size <= LARGE_DOC) {
      this.gated = false;
      this.render();
    } else if (!this.gated && doc.size > LARGE_DOC && !this.forceRender) {
      this.render();
    } else if (this.gated) {
      this.content.replaceChildren(this.gateEl());
      this.computeStats();
      this.stale = false;
    } else if (this.tab.mode === 'source' && doc.text.length > DEFER_HIDDEN_RENDER) {
      this.stale = true;
      this.computeStats();
      this.hooks.rendered && this.hooks.rendered(this);
    } else {
      this.update({ anchor, previous });
    }

    // 原文模式（或外部新写入了 @postil 注释）：重新加载原文批注并检测 AI 删除的注释
    if (hadData && (this.cmts.storage === 'inline' || /@postil/i.test(doc.text))) {
      this.cmts.load({ detectRemoved });
    }

    if (!vis) {
      // 后台标签重载后，旧的像素滚动位置失效，切回时改按 beforeHide 捕获的锚点恢复
      this.hidePos = null;
      this.pendingAnchorRestore = true;
    }
    this.marks.apply(doc.changes);
    this.reloadCount++;
    this.reloadedAt = Date.now();
    this.el.dataset.loaded = '1';
    this.hooks.status(this);
  }

  /** 原文模式批注写入磁盘后同步文档状态（不进入未保存、保留阅读/源码位置、不触发文件树误标“改”） */
  syncInlineDoc(doc) {
    if (!doc || this.disposed) return;
    const vis = this.visible();
    const anchor = vis && this.data && this.tab.mode !== 'source' && !this.gated ? captureAnchor(this, doc.text) : null;
    const srcAnchor = vis && this.editor && this.tab.mode !== 'read' ? captureSourceAnchor(this.editor) : null;
    if (this.editor) {
      this.external = true;
      try {
        if (!this.editor.acceptInlineSave(doc.text)) {
          this.checkExternal({ reason: 'inline-save' });
          return;
        }
        if (srcAnchor) restoreSourceAnchor(this.editor, srcAnchor);
      } finally {
        this.external = false;
      }
      this.updateDirty();
      this.hooks.cursor && this.hooks.cursor(this);
    }
    this.marks.clear();
    this.data = doc;
    this.error = null;
    this.baseHash = doc.hash;
    this.baseText = doc.text;
    this.eolOverride = null;
    this.reloadSeq++;
    this.clearExternalState();
    if (!this.gated && !(this.tab.mode === 'source' && doc.text.length > DEFER_HIDDEN_RENDER)) {
      this.update({ anchor });
    } else if (this.tab.mode === 'source' && doc.text.length > DEFER_HIDDEN_RENDER) {
      this.stale = true;
      this.computeStats();
    }
    window.dispatchEvent(new CustomEvent('postil:saved', { detail: { path: doc.path, mtime: doc.mtime, size: doc.size } }));
    this.hooks.status(this);
  }

  showExternalBanner() {
    // 崩溃恢复提示条优先级更高，不覆盖它
    if (this.pendingBackup) return;
    const name = basename(this.tab.path);
    if (this.externalState === 'modified') {
      this.showBanner(
        uiText("docview.1-has-been-modified-by-another-program", name),
        [
          { act: 'save', label: uiText("docview.compare-merge") },
          { act: 'reload', label: uiText("docview.unmodify-reload") },
          { act: 'dismiss', label: uiText("docview.ignore") },
        ],
        'external',
      );
    } else if (this.externalState === 'deleted') {
      this.showBanner(
        this.dirty
          ? uiText("docview.1-has-been-deleted-or-removed-externally", name)
          : uiText("docview.1-has-been-deleted-or-removed-from", name),
        [
          this.dirty ? { act: 'save', label: uiText("docview.save-processes") } : { act: 'saveas', label: uiText("docview.save-as") },
          { act: 'dismiss', label: uiText("docview.ignore") },
        ],
        'external',
      );
    }
  }

  hideExternalBanner() {
    if (this.bannerKind === 'external') {
      this.banner.hidden = true;
      this.bannerKind = null;
    }
  }

  // ---------- 渲染 ----------
  clearFormatPreview() {
    this.formatPreview?.dispose();
    this.formatPreview = null;
    delete this.content.dataset.format;
  }

  renderFormat(type) {
    if (this.content.dataset.format !== type) {
      this.clearFormatPreview();
      this.content.dataset.format = type;
      this.formatPreview = createFormatPreview(type, this);
    }
    if (this.formatPreview.root.parentNode !== this.content) this.content.replaceChildren(this.formatPreview.root);
    this.formatPreview.update(this.text(), this.data.path);
  }

  /** 首次渲染：整篇替换，然后按记住的行号 / 命令行行号 / 跨文档锚点定位 */
  render() {
    rememberWikiFolds(this);
    this.cancelRefresh();
    this.map.invalidate();
    this.sync.clearCursor();
    this.cmts.beforeMorph();
    if (this.error) {
      this.clearFormatPreview();
      this.el.dataset.kind = 'error';
      this.content.innerHTML = uiText("docview.could-not-open-this-file-1-2", esc(diagnosticText(this.error)), esc(this.tab.path));
      const replacement = this.hooks.portableReplacement?.(this);
      if (replacement) {
        const btn = el('button', 'doc-banner-btn', { type: 'button', text: uiText("docview.opens-the-current-portable-package") + replacement.target });
        btn.addEventListener('click', replacement.open);
        this.content.firstElementChild.append(btn);
      }
      this.srcMsg.textContent = uiText("docview.could-not-open-this-file");
      this.stats = null;
      this.afterContent();
      return;
    }
    const d = this.data;
    this.el.dataset.kind = d.kind;
    this.updateToolbar();
    const format = extraFormat(d.path);
    this.gated = !d.paged && format !== 'table' && d.size > LARGE_DOC && !this.forceRender;
    const t0 = performance.now();
    if (format && !this.gated) this.renderFormat(format);
    else {
      this.clearFormatPreview();
      if (d.paged) this.content.replaceChildren();
      else if (this.gated) this.content.replaceChildren(this.gateEl());
      else this.content.replaceChildren(renderDocument(this.text(), { kind: d.kind, lang: d.lang, baseDir: dirname(d.path), fragment: true }));
    }
    this.stale = false;
    this.renderMs = performance.now() - t0;
    if (window.__postil.bootMs == null && !this.el.dataset.loaded && this.visible() &&
        this.tab.mode === 'read' && !this.tab.line && this.tab.jump == null &&
        !this.tab.anchor && !this.tab.mcpHeading && !this.tab.mcpCommentId) {
      const diagram = this.content.querySelector('.mermaid-block[data-line]:not([data-chart])');
      // 源码行只用于快速判断开头是否有图，避免为预载同步测量布局。
      if (diagram && Number(diagram.dataset.line) <= 24 && !diagram.closest('details:not([open])')) preloadMermaid();
    }
    this.afterContent();
    this.refreshCost = performance.now() - t0;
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
      if (!anchorEl && this.visible() && !this.gated) toast(uiText("docview.no-anchor-found") + this.tab.anchor);
      this.tab.anchor = null;
      // 先展开折叠块，行号定位才量得到位置
      if (anchorEl && openDetails(anchorEl)) this.map.invalidate();
      const ln = anchorEl && Number(anchorEl.closest('[data-line]')?.getAttribute('data-line'));
      if (Number.isFinite(ln)) this.tab.line = ln;
    } else if (this.tab.mcpHeading) {
      const h = this.tab.mcpHeading;
      this.tab.mcpHeading = null;
      anchorEl = this.findHeadingEl(h);
      if (anchorEl) {
        if (openDetails(anchorEl)) this.map.invalidate();
        const ln = Number(anchorEl.closest('[data-line]')?.getAttribute('data-line'));
        if (Number.isFinite(ln)) this.tab.line = ln;
      } else {
        const srcLn = this.findHeadingLine(h);
        if (srcLn != null) this.tab.line = srcLn;
      }
    }
    this.targetLine = this.tab.line || 0;
    this.userTouched = false;
    if (this.visible()) this.scrollToLine(this.targetLine);
    if (this.tab.mode !== 'read') this.ensureEditor();
    if (flashIt) setTimeout(() => { if (this.tab.mode !== 'source') this.map.flashLine(this.targetLine); if (this.editor && this.tab.mode !== 'read') this.editor.flashLine(this.targetLine); }, 60);
    if (anchorEl && this.visible()) setTimeout(() => this.flashAnchor(anchorEl), 60);
  }

  /** 增量渲染：新内容和页面逐节点比对（morphdom），只改变化的部分；anchor 存在时按锚点块保持阅读位置（F6-02） */
  update({ anchor = null, previous = null, splitEdit = false } = {}) {
    rememberWikiFolds(this);
    this.cancelRefresh();
    if (!this.data || this.error) { this.render(); return; }
    // 大文档没有渲染：只更新字数统计，不要因为编辑重新定位
    if (this.gated) { this.computeStats(); this.stale = false; return; }
    if (!this.content.firstChild) { this.render(); return; }
    const d = this.data;
    const format = extraFormat(d.path);
    const t0 = performance.now();
    // 光标所在块的高亮类、批注的标记不参与比对，渲染完再加回来
    this.sync.clearCursor();
    this.cmts.beforeMorph();
    if (format) this.renderFormat(format);
    else if (d.kind !== 'markdown' || this.wikiReady ||
      !(updatePlainTableRows(this.content, previous ?? (splitEdit ? this.previewText : null), this.text(), this.tab.line)
        || (splitEdit && patchParagraph(this.content, this.previewText, this.text(), dirname(d.path))))) {
      this.clearFormatPreview();
      const box = document.createElement('article');
      box.append(renderDocument(this.text(), { kind: d.kind, lang: d.lang, baseDir: dirname(d.path), fragment: true }));
      if (!splitEdit || !updatePlainPreviewBlocks(this.content, box)) {
        morphdom(this.content, box, { childrenOnly: true, getNodeKey: nodeKey, onBeforeElUpdated: keepNode });
      }
    }
    this.stale = false;
    this.renderMs = performance.now() - t0;
    this.afterContent();
    if (anchor) {
      restoreAnchor(this, anchor);
      this.tab.line = this.currentLine();
      this.targetLine = this.tab.line;
      this.reloadAnchor = anchor;
      this.userTouched = true;
      this.sync.cursorMoved();
      this.hooks.changed(this, false);
    } else {
      this.sync.realign();
    }
    // 一次刷新的全部耗时（含字数统计、目录），输入时据此缩短等待
    this.refreshCost = performance.now() - t0;
  }

  afterContent() {
    this.previewText = this.data?.kind === 'markdown' && !this.gated ? this.text() : null;
    clearTimeout(this.wikiTimer);
    this.wikiPending = false;
    this.map.invalidate();
    this.markLayout();
    for (const node of this.content.querySelectorAll('img, .mermaid-block, table')) {
      // Figures and tables need a focusable target for opening or annotating them by keyboard.
      if (node.closest('a,button') || node.closest('.chart-hits')) continue;
      node.tabIndex = 0;
      if (!node.hasAttribute('aria-label')) {
        node.setAttribute('aria-label', node.getAttribute('alt') || (node.matches('table') ? uiText("docview.table-press-enter-for-actions") : uiText("docview.image-or-diagram-press-enter-to-view")));
      }
    }
    this.watchDiagrams();
    this.computeStats();
    this.renderSeq++;
    if (!this.gated && !this.error && this.data?.kind === 'markdown' && this.text().includes('[[')) {
      this.wikiReady = populateWiki(this, this.renderSeq);
    } else {
      this.wikiReady = null;
      this.wikiFolds = null;
      this.wikiSnapshot = null;
      this.wikiRefs = null;
      if (this.wikiPaths?.size) { this.wikiPaths.clear(); this.hooks.changed(this, false); }
    }
    this.cmts.rendered();
    if (this.marks.items.length && !this.reloading) this.marks.paint();
    if (this.dirty && this.data && (this.cmts.storage === 'inline' || /@postil/i.test(this.text()))) {
      this.cmts.syncLiveDraft();
    }
    this.hooks.rendered && this.hooks.rendered(this);
  }

  gateEl() {
    const box = el('div', 'doc-gate');
    box.innerHTML = uiText("docview.large-document-this-file-is-1-above", esc(fmtMB(this.data.size)), fmtMB(LARGE_DOC)) +
      uiText("docview.open-source-render-anyway");
    return box;
  }

  // ---------- 图表 ----------
  watchDiagrams() {
    this.io.disconnect();
    this.near.clear();
    for (const b of this.content.querySelectorAll('.mermaid-block')) this.io.observe(b);
  }

  diagramsChanged(blocks) {
    if (!blocks.length || this.disposed || document.documentElement.classList.contains('export-prepare')) return;
    refreshLightbox(this, blocks);
    this.hooks.diagramTextChanged?.(this);
  }

  drawNear() {
    if (!this.near.size || document.documentElement.classList.contains('export-prepare')) return;
    renderMermaidBlocks(this.near, appearance.theme, appearance.scheme).then((changed) => {
      if (this.disposed) return;
      this.diagramsChanged(changed);
      this.map.invalidate();
      this.markLayout();
      // 图表绘制完成后高度变化：外部自动重载后按锚点块保持位置；首次打开用户还没动过时按行号重新定位
      if (this.reloadAnchor && this.visible() && this.tab.mode !== 'source') {
        restoreAnchor(this, this.reloadAnchor);
        this.tab.line = this.currentLine();
        this.targetLine = this.tab.line;
      } else if (!this.userTouched && this.visible() && this.tab.mode !== 'source') this.map.scrollToLine(this.targetLine);
      else this.sync.realign();
      if (!this.disposed) this.cmts.rail.diagramsDrawn();
    });
  }

  /** 主题或明暗切换后重画：视口附近的马上画，其余的进入视口时再画 */
  rerenderDiagrams() {
    if (this.data) this.drawNear();
  }

  /** 按当前主题和明暗把全部图画完（视觉回归截图用） */
  async drawAllDiagrams() {
    const changed = await renderMermaidBlocks(this.content.querySelectorAll('.mermaid-block'), appearance.theme, appearance.scheme);
    this.diagramsChanged(changed);
    if (this.disposed) return false;
    this.cmts.rail.diagramsDrawn();
    this.map.invalidate();
    this.markLayout();
    return true;
  }

  /** 宽表格和高图表的标记（排版或可用宽度变化后调用） */
  markLayout() {
    this.markTables();
    this.markDiagrams();
  }

  /**
   * 宽表格（F12-03）：表格最窄也放不下时容器横向滚动（scroll），并按滚动位置显示两侧阴影。
   * 不滚动和滚动两种排法下表格的宽度都是 max(最窄宽度, min(自然宽度, 容器宽度))，所以判断结果一致、不会来回切换。
   * 看不见（后台标签）时量不出宽度，等再显示时 ResizeObserver 触发重新判断。
   * 没有表格时不读任何尺寸（读尺寸会强制整篇同步排版，大文档每次刷新都要多付这一次）
   */
  markTables() {
    const wraps = this.content.querySelectorAll('.table-wrap');
    if (!wraps.length || !this.content.clientWidth) return;
    for (const w of wraps) {
      const t = w.querySelector(':scope > table');
      const wide = !!t && t.offsetWidth > w.clientWidth + 1;
      w.classList.toggle('scroll', wide);
      const first = wide && appearance.freeze && t.rows[0]?.cells[0];
      w.classList.toggle('frozen', !!first && w.clientWidth - first.offsetWidth > 40 &&
        !t.querySelector('[rowspan]:not([rowspan="1"]), :is(th,td):first-child[colspan]:not([colspan="1"])'));
      if (wide) tableShadow(w);
      else w.classList.remove('sh-l', 'sh-r');
    }
  }

  /**
   * 需要看大图的 Mermaid 图（F12-04）：显示高度超过阅读区的 70%，或者比正文宽、缩小到不足自然尺寸的 60%（字小于约 8px）。
   * 标出来，CSS 在右上角提示“点击查看大图”
   */
  markDiagrams() {
    const blocks = this.content.querySelectorAll('.mermaid-block');
    if (!blocks.length) return;
    const vh = this.read.clientHeight;
    if (!vh) return;
    for (const b of blocks) {
      const svg = b.dataset.rendered ? b.querySelector('.mermaid-svg svg') : null;
      let big = false;
      if (svg) {
        const r = svg.getBoundingClientRect();
        const natural = parseFloat(svg.getAttribute('width')) || 0;
        // 正文的 zoom 也算进来：r 是缩放后的大小，自然宽度要乘上同样的缩放比例再比
        const zoom = this.documentZoom();
        big = r.height > vh * TALL_DIAGRAM || (natural > 0 && r.width < natural * zoom * SMALL_DIAGRAM);
      }
      b.classList.toggle('mm-tall', big);
    }
  }

  // ---------- 源码编辑器（F3-02） ----------
  /** 创建（或等到）这个文档的编辑器；文件打不开时返回 null */
  ensureEditor() {
    if (this.editor) return Promise.resolve(this.editor);
    if (!this.editorP) {
      this.editorP = (async () => {
        await this.ensureLoaded();
        await loadEditor();
        // 文件打不开：不缓存这次结果，之后按备份重建了文档（文件已被删除时恢复）还能再建编辑器
        if (this.disposed || !this.data) { this.editorP = null; return null; }
        if (!this.editor) this.createEditor();
        return this.editor;
      })().catch((e) => {
        this.editorP = null;
        log('error', uiText("docview.could-not-load-the-editor-1", (e && e.stack) || e));
        this.srcMsg.textContent = uiText("docview.editor-loading-failed");
        return null;
      });
    }
    return this.editorP;
  }

  createEditor() {
    const d = this.data;
    this.srcMsg.hidden = true;
    this.editor = new SourceEditor({
      parent: this.src,
      text: d.text,
      kind: d.kind,
      lang: d.lang,
      readOnly: this.isReadonly(),
      wrap: settings.editor.wordWrap,
      vim: settings.editor.vim,
      zoom: this.documentZoom(),
      hooks: {
        change: () => this.onEdited(),
        cursor: () => { this.sync.cursorMoved(); this.hooks.cursor && this.hooks.cursor(this); },
      },
    });
    this.cmts.scheduleSourceMarkers();
    this.updateToolbar();
    if (d.paged) this.textControls.reload();
    if (this.tab.mode !== 'read' && this.visible()) {
      const r = this.pendingReveal;
      this.pendingReveal = null;
      if (r) this.editor.setCursor(r.line, r.col, { scroll: 'third', flash: true, focus: true });
      else this.editor.scrollToLine(this.targetLine);
    }
    this.hooks.status(this);
  }

  /** 编辑器里的内容变了 */
  onEdited() {
    if (this.external) { this.hooks.edited && this.hooks.edited(this); return; }
    this.updateDirty();
    // 只看源码时阅读视图看不见：大文档先不刷新，切回阅读或分屏时再刷新
    if (this.tab.mode === 'source' && this.editor.doc.length > DEFER_HIDDEN_RENDER) { this.stale = true; this.cancelRefresh(); }
    else this.editRefresh();
    this.cmts.scheduleSourceMarkers();
    if (this.dirty) this.scheduleBackup();
    if (this.dirty && settings.editor.autoSave === 'afterDelay') this.autoSaveSoon();
    this.hooks.edited && this.hooks.edited(this);
  }

  /**
   * 按最近一次刷新耗时调整等待。分屏还要同步滚动和重算布局，留足其耗时波动的余量。
   * 80 ms 的静默窗口仍会合并连续输入。
   */
  editRefresh() {
    this.refreshSoon.cancel();
    clearTimeout(this.editTimer);
    const wait = this.tab.mode === 'split' ? 80 :
      Math.max(80, REFRESH_MS - Math.ceil((this.refreshCost || 0) * 1.25) - 50);
    this.editTimer = setTimeout(() => {
      this.editTimer = 0;
      this.update({ splitEdit: this.tab.mode === 'split' && this.data?.kind === 'markdown' });
    }, wait);
  }

  cancelRefresh() {
    this.refreshSoon.cancel();
    clearTimeout(this.editTimer);
    this.editTimer = 0;
  }

  updateDirty() {
    // 文件已被删除、按备份重建的文档（data.hash 为 null）：重新创建之前一直算未保存
    const d = this.stagedReopens != null || !!(this.editor && (this.editor.isDirty() || (this.editor.rawBase != null && this.outputText(true) !== this.baseText))) || !!this.eolOverride || (!!this.data && this.data.hash == null);
    if (d === this.dirty) return;
    this.dirty = d;
    this.textControls?.sync();
    this.marks.paint();
    if (!d) this.dropBackup();
    this.hooks.dirty && this.hooks.dirty(this);
    // 撤销全部修改回到干净状态后，如果之前记录过外部修改，立刻重新核对：
    // 开启自动重载时同步到磁盘最新版本，暂停时转为“有外部更新”（不重载）
    if (!d && this.externalState === 'modified') {
      queueMicrotask(() => { if (!this.disposed && !this.dirty && this.externalState === 'modified') this.checkExternal({ reason: 'clean' }); });
    }
    // 撤销全部修改回到干净状态后，原文模式若曾修改过内存草稿则重新与磁盘同步
    if (!d && !this.saving && this.data && this.cmts.storage === 'inline' && this.cmts.hash === null) {
      queueMicrotask(() => {
        if (!this.disposed && !this.dirty && !this.saving && this.cmts.storage === 'inline' && this.cmts.hash === null) {
          this.cmts.load({ detectRemoved: true });
        }
      });
    }
  }

  /** 编辑器设置变了（自动换行） */
  applySettings() {
    if (this.editor) this.editor.setWrap(settings.editor.wordWrap);
    this.editor?.setVim(settings.editor.vim);
    this.editor?.applyPreferences();
    if (this.appliedZoom !== this.documentZoom()) {
      const line = this.data ? this.currentLine() : 0;
      this.applyZoom();
      this.editor?.setZoom(this.documentZoom());
      this.map.invalidate();
      if (this.data) this.scrollToLine(line);
    }
    this.el.classList.toggle('hide-changes', !settings.follow.highlight);
    this.updateToolbar();
    if (settings.editor.autoSave !== 'afterDelay') clearTimeout(this.autoTimer);
  }

  refreshCopy({ languageChanged }) {
    if (languageChanged) {
      this.read.setAttribute('aria-label', uiText("docview.document-reading-area"));
      this.editor?.view.contentDOM.setAttribute('aria-label', uiText("docview.source"));
      this.toolbar?.remove();
      this.toolbar = null;
      this.updateToolbar();
    }
    if (this.error || (languageChanged && this.gated)) this.render();
    else if (this.data && !this.gated) this.update();
  }

  updateToolbar() {
    const show = this.editor && settings.editor.formatToolbar && this.data?.kind === 'markdown' && !this.data.readonly;
    if (show && !this.toolbar) {
      this.toolbar = formatToolbar(this);
      this.src.prepend(this.toolbar);
    }
    if (this.toolbar) {
      this.toolbar.hidden = !show;
      updateFormatHints(this.toolbar);
    }
  }

  isReadonly() { return !!(this.data?.readonly || this.textControls?.readonly); }

  updateTextControls() {
    const type = this.data && textFormat(this.data.path);
    if (type !== this.textControls?.type) {
      this.textControls?.dispose();
      this.textControls = type ? new TextControls(this, type) : null;
    }
    if (this.data?.paged && this.tab.mode !== 'source') {
      this.tab.mode = 'source';
      this.applyMode();
      this.hooks.changed(this, true);
    }
    if (this.data && !this.data.paged) this.tab.logPage = null;
    this.textControls?.reset();
  }

  format(action) {
    if (!this.editor || this.editor.cfg.readOnly || this.editor.cfg.kind !== 'markdown') return;
    if (!this.editor.format(action) && action === 'formatTable') toast(uiText("docview.please-place-the-cursor-at-markdown-cogre"));
    this.editor.focus();
  }

  // ---------- 保存（F3-04、F3-06） ----------
  save(opts) { return saveView(this, opts); }

  autoSaveSoon() {
    clearTimeout(this.autoTimer);
    this.autoTimer = setTimeout(() => { if (this.dirty) saveView(this, { auto: true }); }, settings.editor.autoSaveDelay || 1000);
  }

  /** 关闭询问期间暂停自动保存（“不保存”要保留发起关闭时的磁盘内容）；取消后按设置恢复 */
  holdAutoSave(on) {
    this.closing = on;
    clearTimeout(this.autoTimer);
    if (!on && this.dirty && settings.editor.autoSave === 'afterDelay') this.autoSaveSoon();
  }

  beginSave() { if (this.editor) this.editor.beginSave(); }
  endSave(ok) { if (this.editor) this.editor.endSave(ok); }

  /**
   * 要写进文件的全文：没改动的地方保留原来的换行符（混合换行的文件新输入的行用出现最多的那种）。
   * live：保存进行中时也取当前内容（备份用），否则取保存开始那一刻的
   */
  outputText(live = false) {
    const d = this.data;
    if (!this.editor) return d.text;
    const eol = this.editor.rawBase != null ? dominantEol(this.editor.rawBase) : d.eol === 'Mixed' ? dominantEol(d.text) : d.eol;
    return this.editor.rawText(d.text, eol, this.eolOverride, live);
  }

  /** 保存成功（save.js 调用）：写出的内容成为新的基准 */
  saved(res, { text, path, merged = false, reopens = [] }) {
    const d = this.data;
    const renamed = path !== this.tab.path;
    const oldPath = this.tab.path;
    d.text = text;
    d.hash = res.hash;
    d.mtime = res.mtime;
    d.size = res.size;
    d.encoding = res.encoding;
    d.bom = res.bom;
    d.lossy = false;
    if (this.eolOverride) d.eol = this.eolOverride;
    this.eolOverride = null;
    this.marks.clear();
    this.baseHash = res.hash;
    this.baseText = text;
    this.autoPaused = false;
    this.reloadSeq++;
    this.clearExternalState();
    this.endSave(true);
    // 编码转换后，按文件记住的“手动指定编码”跟着改，下次打开不会按旧编码解码
    if (this.tab.encoding && this.tab.encoding !== res.encoding) this.tab.encoding = res.encoding;
    this.updateDirty();
    if (renamed) {
      this.tab.path = path;
      d.path = path;
      this.updateWelcomeClass();
      // 换了扩展名：类型、高亮语言、只读按新文件重新确定，和重新打开这个文件一致
      Object.assign(d, kindOfPath(path));
      this.logDraft = false;
      this.updateTextControls();
      this.el.dataset.kind = d.kind;
      this.updateToolbar();
      if (this.editor) {
        this.editor.setLanguage(d.kind, d.lang);
        this.editor.setReadOnly(this.isReadonly());
      }
      this.hooks.renamed && this.hooks.renamed(this);
      // 批注跟到新文件（新文件已经有批注时不动）
      return this.cmts.renamed(oldPath, reopens).finally(() => { this.update(); this.hooks.status(this); });
    } else if (!merged) {
      // 原文件已保存：本轮应用过的建议已落盘，不再需要在放弃时重开
      this.cmts.clearApplied();
    }
    // 本窗口主动保存正文（save_doc 已同步更新原文批注基线，这里等批注快照刷新完再结束保存）
    if (!renamed && (this.cmts.storage === 'inline' || /@postil/i.test(text))) {
      return this.cmts.load({ detectRemoved: true }).finally(() => { this.hooks.status(this); });
    }
    this.hooks.status(this);
  }

  /** 合并完成后已写入磁盘（save.js 调用）：把合并结果同步进编辑器（保留撤销历史，以便误选时撤销）并更新基准 */
  async savedMerged(res, { text, path, reopens }) {
    const renamed = this.tab.path !== path;
    if (!renamed) {
      this.cmts.pendingReopen.push(...reopens);
      this.cmts.clearApplied();
    }
    await this.saved(res, { text, path, merged: true, reopens });
    if (this.data) {
      const hasCrLf = /\r\n/.test(text);
      const hasLf = /(^|[^\r])\n/.test(text);
      const hasCr = /\r(?!\n)/.test(text);
      const kinds = (hasCrLf ? 1 : 0) + (hasLf ? 1 : 0) + (hasCr ? 1 : 0);
      if (kinds > 1) this.data.eol = 'Mixed';
      else if (hasCrLf) this.data.eol = 'CRLF';
      else if (hasLf) this.data.eol = 'LF';
      else if (hasCr) this.data.eol = 'CR';
    }
    this.update();
    this.hooks.status(this);
  }

  /** 转换换行符（状态栏）：记为未保存的修改，保存时整篇按新的换行符写出 */
  async setEol(eol) {
    if (!this.data || this.isReadonly()) return;
    const ed = await this.ensureEditor();
    if (!ed) return;
    this.eolOverride = eol === this.data.eol ? null : eol;
    this.updateDirty();
    if (this.dirty) this.scheduleBackup();
    // 只转换换行符也算编辑：“停顿后自动保存”照常触发
    if (this.dirty && settings.editor.autoSave === 'afterDelay') this.autoSaveSoon();
    this.hooks.status(this);
  }

  /** 关闭时选了“不保存”或丢弃修改：丢掉备份、重开本轮未落盘的已应用建议，不再算未保存 */
  async discard({ keepComments = false } = {}) {
    this.stagedReopens = null;
    clearTimeout(this.autoTimer);
    this.dropBackup();
    this.eolOverride = null;
    if (!keepComments) await this.cmts.discardApplied();
    if (!this.dirty) return;
    this.dirty = false;
    this.hooks.dirty && this.hooks.dirty(this);
  }

  // ---------- 崩溃恢复（F3-05） ----------
  scheduleBackup() {
    if (this.backupTimer) return;
    this.backupTimer = setTimeout(() => { this.backupTimer = 0; this.writeBackup(); }, BACKUP_MS);
  }

  /**
   * 把未保存的内容写进数据目录的备份；内容没变就不重复写。
   * 返回写不成的原因，成功或不需要写时返回 null（标签拖到别的窗口前据此决定能不能移交）
   */
  async writeBackup() {
    if (!this.dirty || !this.editor || !this.data) return null;
    // 恢复提示还没处理：备份文件里是上次异常退出留下的内容，不能被新的输入覆盖
    if (this.pendingBackup) return uiText("docview.the-recovery-hint-for-this-label-to");
    const ver = `${this.editor.version}:${this.eolOverride || ''}`;
    if (ver === this.backupVer) return null;
    this.backupVer = ver;
    try {
      this.writingBackup = invoke('backup_write', { backup: this.backupData() });
      await this.writingBackup;
      this.hasBackup = true;
    } catch (e) {
      this.backupVer = null;
      // 备份文件写不进去时 Rust 的消息已带“写备份失败：”
      const msg = String(e);
      log('error', msg.startsWith('写备份失败') ? msg : uiText("docview.writing-backup-failed-1", msg));
      return msg;
    }
    if (!this.dirty) this.dropBackup();
    return null;
  }

  /**
   * 备份的内容。除了全文，还记下编辑器相对上次保存版本的改动（文件没变时按它重放，没改过的地方连同换行符原样保留），
   * 以及源文件的编码、BOM、换行符和按原换行符还原的全文（源文件被删除后按它重建）
   */
  backupData() {
    const d = this.data;
    const text = this.editor.text();
    const raw = this.outputText(true);
    const baseRaw = this.baseText != null && this.baseText.length <= 2 * 1024 * 1024 ? this.baseText : undefined;
    return {
      id: this.tab.id, path: this.tab.path, text, eol: this.eolOverride, base: this.baseHash,
      changes: this.editor.rawBase == null && this.editor.changes ? this.editor.changes.toJSON() : null,
      file: { encoding: d.encoding, bom: d.bom, eol: d.eol, raw: raw === text ? undefined : raw, baseRaw },
    };
  }

  dropBackup() {
    clearTimeout(this.backupTimer);
    this.backupTimer = 0;
    this.backupVer = null;
    if (this.hasBackup) {
      this.hasBackup = false;
      invoke('backup_remove', { id: this.tab.id }).catch(() => {});
    }
  }

  async clearWelcomeBackup() {
    await this.checkingBackup;
    this.backupEpoch = (this.backupEpoch || 0) + 1;
    await this.writingBackup?.catch(() => {});
    const ids = new Set([this.tab.id, this.pendingBackup?.id].filter(Boolean));
    for (const id of ids) await invoke('backup_remove', { id });
    this.hasBackup = false;
    this.backupVer = null;
    this.pendingBackup = null;
    if (this.bannerKind === 'backup') {
      this.bannerKind = null;
      this.banner.hidden = true;
      this.banner.replaceChildren();
    }
  }

  /** 打开后找有没有异常退出留下的未保存内容 */
  async checkBackup() {
    const epoch = this.backupEpoch;
    // 打不开的文件只在“文件不存在”时找备份（文件被删了，未保存的内容还能恢复）
    if (!this.data && this.error !== '文件不存在') return;
    const from = this.tab.extra && this.tab.extra.draftFrom;
    if (from) { delete this.tab.extra.draftFrom; this.hooks.changed(this, true); }
    let b = null;
    try { b = await invoke('backup_find', { id: this.tab.id, path: this.tab.path, from: from || null }); } catch { /* 没有 */ }
    if (!b || this.disposed || this.backupEpoch !== epoch) return;
    // 标签从别的窗口拖过来：随它转来的未保存内容直接接上
    if (from && b.id === from) return this.applyBackup(b);
    this.pendingBackup = b;
    this.showBanner(this.data
      ? uiText("docview.this-file-has-unsaved-changes-1-at", fmtTime(b.at))
      : uiText("docview.the-file-is-no-longer-available-last", fmtTime(b.at)),
    [{ act: 'restore', label: uiText("docview.reset") }, { act: 'drop', label: uiText("docview.discard") }]);
  }

  /** 把备份的内容放进编辑器（可以撤销），记为未保存 */
  async applyBackup(b) {
    if (this.data?.paged) {
      // A draft made before the file grew can be recovered into an editable
      // buffer and saved separately, without writing a partial log to disk.
      this.logDraft = true;
      this.data = null;
      this.textControls.dispose();
      this.textControls = null;
      this.editor?.destroy();
      this.editor = this.editorP = null;
      this.srcMsg.hidden = false;
      delete this.pendingReveal;
    }
    if (!this.data) {
      // 文件已经不在：按备份新建一份内存里的文档，保存时提示重新创建或另存为。
      // 原文（含各处的换行符）、编码、BOM 按备份里记下的源文件信息；V0.3.0 的备份没有这些，按原来的方式从空文档开始
      const f = b.file;
      this.data = {
        path: this.tab.path, text: f ? (f.raw ?? b.text) : '', encoding: (f && f.encoding) || 'UTF-8', bom: !!(f && f.bom),
        lossy: false, eol: (f && f.eol) || b.eol || 'CRLF', size: 0, mtime: 0, ...kindOfPath(this.tab.path), hash: null,
      };
      this.error = null;
      this.baseHash = b.base || 'missing';
      this.baseText = f && typeof f.baseRaw === 'string' ? f.baseRaw : null;
      this.content.replaceChildren();
      this.updateTextControls();
    }
    const ed = await this.ensureEditor();
    if (!ed || this.disposed) return;
    // 磁盘上还是备份所基于的版本：重放记下的改动，没改过的地方连同换行符原样保留；否则整段换成备份的内容
    if (!(b.changes && b.base === this.data.hash && ed.restoreChanges(b.changes, b.text))) {
      ed.replaceText(b.text);
      if (b.file) ed.useDraftRaw(b.file.raw ?? b.text);
    }
    if (b.eol && b.eol !== this.data.eol) this.eolOverride = b.eol;
    // 磁盘上的文件在那之后又被改过：保存时按冲突合并处理，不会悄悄覆盖；备份里有原基准就保留供三方合并
    if (b.base && b.base !== this.data.hash) {
      this.baseHash = b.base;
      this.baseText = b.file && typeof b.file.baseRaw === 'string' ? b.file.baseRaw : null;
    }
    this.updateDirty();
    this.update();
    if (b.id !== this.tab.id) invoke('backup_remove', { id: b.id }).catch(() => {});
    else this.hasBackup = true;
    this.backupVer = null;
    this.writeBackup();
    this.hooks.status(this);
    return true;
  }

  showBanner(msg, acts, kind = 'backup') {
    this.bannerKind = kind;
    this.banner.replaceChildren(el('span', 'doc-banner-msg', { text: msg }));
    for (const a of acts) this.banner.append(el('button', 'doc-banner-btn', { type: 'button', 'data-act': a.act, text: a.label }));
    this.banner.hidden = false;
  }

  async onBanner(e) {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (this.bannerKind === 'external') {
      if (act === 'dismiss') {
        this.externalDismissed = this.externalHash || this.externalState;
        this.hideExternalBanner();
        return;
      }
      if (act === 'save') {
        this.hideExternalBanner();
        const ok = await saveView(this);
        if (!ok && !this.disposed && (this.externalState === 'modified' || this.externalState === 'deleted')) this.showExternalBanner();
        return;
      }
      if (act === 'saveas') {
        this.hideExternalBanner();
        await saveView(this, { as: true });
        return;
      }
      if (act === 'reload') {
        let discard = false;
        if (this.dirty) {
          const r = await choose({
            title: uiText("docview.unmodify-and-reload"),
            message: uiText("docview.1-has-unsaved-changes-reloading-will-discard", basename(this.tab.path)),
            buttons: [{ id: 'go', label: uiText("docview.discard-changes-and-reload"), danger: true }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }],
            cancel: 'cancel',
          });
          if (r !== 'go' || this.disposed) return;
          discard = true;
        }
        this.hideExternalBanner();
        // 读到磁盘正文之后才丢弃：文件不在或读不出时草稿保留、仍可保存
        await this.checkExternal({ force: true, discard, reason: 'manual' });
      }
      return;
    }
    const b = this.pendingBackup;
    if (!b) return;
    this.banner.hidden = true;
    this.bannerKind = null;
    this.pendingBackup = null;
    if (act === 'restore') {
      await this.applyBackup(b);
      toast(uiText("docview.restored-unsaved-changes"));
    } else {
      // 等旧备份删掉再补写：提示期间的输入没进备份（删除晚到会删掉刚写的新备份）
      await invoke('backup_remove', { id: b.id }).catch(() => {});
      if (this.dirty && !this.disposed) { this.backupVer = null; this.writeBackup(); }
    }
    if (!this.disposed && (this.externalState === 'modified' || this.externalState === 'deleted')) this.showExternalBanner();
  }

  // ---------- 源码视图的光标与滚动 ----------
  /** 编辑器里光标所在的行和列（从 0 开始）；编辑器还没建好时是请求的位置 */
  cursorInfo() {
    if (this.editor) return this.editor.cursor();
    return this.pendingReveal ? { line: this.pendingReveal.line, col: this.pendingReveal.col } : null;
  }

  scrollSourceTo(line) {
    if (this.editor) this.editor.scrollToLine(line);
  }

  /** 双击跳源码（F2-02）：切到源码（分屏时留在分屏），光标放到第 line 行第 col 列，这一行滚到视口上部并闪一下 */
  async revealSource(line, col = 0) {
    if (!this.data) return;
    if (this.tab.mode === 'read') this.setMode('source');
    this.userTouched = true;
    if (!this.editor) {
      this.pendingReveal = { line: Math.max(0, Math.floor(line)), col: Math.max(0, col | 0) };
      await this.ensureEditor();
      return;
    }
    this.editor.setCursor(line, col, { scroll: 'third', flash: true, focus: true });
    this.saveLine();
  }

  /** 分屏时单击预览：光标移到对应的源码行（F3-03） */
  clickToSource(e) {
    if (this.tab.mode !== 'split' || !this.editor || this.gated || e.detail !== 1) return;
    if (e.target.closest(NO_CLICK_JUMP)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && String(sel)) return;
    const blk = e.target.closest('[data-line]');
    if (!blk || !this.content.contains(blk)) return;
    this.editor.setCursor(this.lineAt(blk, e.clientY), 0, { scroll: 'nearest', flash: true, focus: true });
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
    if (this.tab.mode === 'source') return this.editor ? this.editor.topLine() : (this.tab.line || 0);
    return this.map.currentLine();
  }

  /** 按源码行号定位（会话恢复、命令行行号、模式切换）；图表绘制完成后的重新定位也按这一行 */
  scrollToLine(line, behavior = 'instant') {
    this.targetLine = line;
    if (this.tab.mode !== 'source') this.map.scrollToLine(line, behavior);
    if (this.tab.mode !== 'read') this.scrollSourceTo(line);
  }

  /** 跳到页面里的某个元素（目录、锚点、查找）：折叠的 details 先展开；分屏时源码一起跳 */
  goToElement(target, { smooth = true, offset = 12 } = {}) {
    this.touch();
    openDetails(target);
    const behavior = smooth ? 'smooth' : 'instant';
    if (this.tab.mode !== 'source') this.read.scrollTo({ top: Math.max(0, this.map.top(target) - offset), behavior });
    if (this.tab.mode !== 'read') {
      const ln = Number(target.closest('[data-line]')?.getAttribute('data-line'));
      if (Number.isFinite(ln)) this.scrollSourceTo(ln);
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

  /** 切换标签时：隐藏前记住位置和锚点块，显示后原样恢复（后台被外部修改过则按锚点恢复） */
  beforeHide() {
    if (this.data && !this.dirty) this.marks.remember();
    this.marks.detach(true);
    // 切走标签：还没弹出的大图不再弹出，已经打开的一起关闭
    clearTimeout(this.lbTimer);
    closeLightboxOf(this);
    if (this.data) this.tab.line = this.currentLine();
    this.hidePos = { read: this.read.scrollTop, src: this.editor && this.tab.mode !== 'read' ? this.editor.topLine() : null };
    this.hideAnchor = this.tab.mode !== 'source' ? captureAnchor(this) : null;
    this.hideSrcAnchor = this.editor && this.tab.mode !== 'read' ? captureSourceAnchor(this.editor) : null;
    linkTip(null);
    this.cmts.hidden();
  }

  afterShow() {
    this.map.invalidate();
    if (this.pendingAnchorRestore) {
      this.pendingAnchorRestore = false;
      if (this.tab.mode !== 'source' && this.stale) this.update();
      if (this.tab.mode !== 'source' && this.hideAnchor) {
        restoreAnchor(this, this.hideAnchor);
        this.tab.line = this.currentLine();
        this.targetLine = this.tab.line;
        this.reloadAnchor = this.hideAnchor;
        this.userTouched = true;
      } else if (this.data) {
        this.scrollToLine(this.tab.line || 0);
      }
      if (this.editor && this.tab.mode !== 'read' && this.hideSrcAnchor) {
        restoreSourceAnchor(this.editor, this.hideSrcAnchor);
      }
      this.hideAnchor = null;
      this.hideSrcAnchor = null;
      this.hidePos = null;
    } else if (this.hidePos) {
      this.read.scrollTop = this.hidePos.read;
      if (this.editor && this.hidePos.src != null) this.editor.scrollToLine(this.hidePos.src);
      this.targetLine = this.tab.line || 0;
    } else if (this.data) {
      this.scrollToLine(this.tab.line || 0);
    }
    this.sync.cursorMoved();
    // 后台时窗口宽度可能变了：重新判断批注栏，重画高亮（一个窗口共用一套）
    this.cmts.shownAgain();
    this.marks.paint();
    this.marks.jumpIfVisible();
    if (this.textControls?.follow) this.textControls.goEnd();
    if (this.data && !this.dirty && !document.hidden) this.marks.remember();
  }

  // ---------- 模式与缩放 ----------
  applyMode() { this.el.dataset.mode = this.tab.mode; this.marks.paint(); }

  setMode(mode) {
    if (this.data?.paged && mode !== 'source') return;
    if (mode === this.tab.mode) return;
    const line = this.currentLine();
    this.tab.mode = mode;
    this.applyMode();
    this.map.invalidate();
    // 源码模式不显示批注栏；阅读、分屏按宽度判断
    this.cmts.rail.update();
    this.tab.line = line;
    // 只看源码时没刷新的阅读视图，现在要看了
    if (mode !== 'source' && this.stale) this.update();
    this.scrollToLine(line);
    if (mode !== 'read' && !this.editor) this.ensureEditor();
    this.cmts.scheduleSourceMarkers();
    // 切到源码后直接可以打字：焦点交给这个标签的编辑器，首次切换等它建好
    if (mode === 'source') this.ensureEditor().then((ed) => { if (ed && this.tab.mode === 'source' && this.visible()) ed.focus(); });
    this.sync.driver = null;
    this.sync.cursorMoved();
    this.hooks.changed(this, true);
    this.hooks.status(this);
  }

  documentZoom() { return (this.tab.zoom || 1) * (settings.appearance.documentScale || 100) / 100; }

  applyZoom() {
    this.appliedZoom = this.documentZoom();
    this.el.style.setProperty('--zoom', String(this.appliedZoom));
  }

  setZoom(z) {
    z = Math.round(Math.min(3, Math.max(0.5, z)) * 10) / 10;
    if (z === this.tab.zoom) return;
    const line = this.currentLine();
    this.tab.zoom = z;
    this.applyZoom();
    if (this.editor) this.editor.setZoom(this.documentZoom());
    this.map.invalidate();
    this.scrollToLine(line);
    this.hooks.changed(this, true);
    this.hooks.status(this);
  }

  // ---------- 统计 ----------
  computeStats() {
    const d = this.data;
    if (!d || d.paged) { this.stats = null; return; }
    if (d.kind !== 'markdown') {
      const t = this.text();
      let n = 1;
      for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) n++;
      this.stats = { lines: n };
      return;
    }
    // 没渲染的大文档、只看源码时还没刷新的阅读视图（stale）：按源码粗略统计
    // 普通长表没有需要略过的元素，直接取正文，避免逐格跨 JS/DOM 边界遍历几万次。
    const text = this.gated || this.stale ? this.text() :
      this.content.querySelector(STATS_SKIP) ? visibleText(this.content, STATS_SKIP) : this.content.textContent;
    const cjk = (text.match(CJK_RE) || []).length;
    const words = (text.replace(CJK_RE, ' ').match(WORD_RE) || []).length;
    this.stats = { chars: cjk + words, minutes: Math.max(1, Math.round(cjk / 400 + words / 200)) };
  }

  onReaderKey(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const menu = e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
    if (!menu && e.key !== 'Enter' && e.key !== ' ') return;
    const figure = e.target;
    if (!figure.matches('img, .mermaid-block, .plantuml-page, table') || !this.content.contains(figure)) return;
    e.preventDefault();
    e.stopPropagation();
    if (menu || figure.matches('table')) {
      const bounds = figure.getBoundingClientRect();
      figure.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: bounds.left, clientY: bounds.top }));
      return;
    }
    const line = this.lineOfFigure(figure);
    openLightbox(figure, line == null ? { owner: this } : { owner: this, onSource: () => this.revealSource(line) });
  }

  // ---------- 链接、按钮、图片和图表 ----------
  onClick(e) {
    clearTimeout(this.lbTimer);
    const button = e.target.closest('.mermaid-action');
    const action = diagramActions.get(button);
    if (action && this.content.contains(button)) {
      if (button.closest('.wiki-note')) return;
      diagramAction(this, button, action).catch(err => toast(String(err), { error: true }));
      return;
    }
    const wact = e.target.closest('[data-welcome-act]');
    if (wact && this.content.contains(wact)) {
      if (this.isWelcome()) this.hooks.welcomeAction && this.hooks.welcomeAction(wact.dataset.welcomeAct, wact);
      return;
    }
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
        copy.textContent = uiText("comments.copied");
        setTimeout(() => { copy.textContent = uiText("ai_setup.copy"); }, 1200);
      }, () => toast(uiText("ai_setup.copy-failed"), { error: true }));
      return;
    }
    const a = e.target.closest('a');
    if (a && this.content.contains(a)) {
      e.preventDefault();
      if (a.hasAttribute('data-wiki-link') && this.wikiReady) {
        this.wikiReady.then(() => wikiDestination(this, a)).then(href => {
          if (!this.content.contains(a) || this.disposed || !this.visible()) return;
          a.classList.remove('wiki-missing');
          a.setAttribute('href', href);
          a.title = a.dataset.wikiLink;
          this.followLink(href);
        }).catch(error => { if (this.visible()) toast(error.message || String(error)); });
        return;
      }
      this.followLink((a.getAttribute('href') || '').trim());
      return;
    }
    // 点在批注标记上：激活它的卡片（批注栏收起时在左侧栏的批注列表里）；点别处取消激活
    const element = e.detail === 1 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey &&
      !e.target.closest('button, input, summary, label, img') && window.getSelection()?.isCollapsed
      ? elementAt(this, e.target) : null;
    if (e.detail === 1 && this.onCommentClick(e, element)) return;
    if (element && this.tab.path) {
      this.lbTimer = setTimeout(() => {
        if (this.visible() && !this.disposed && this.tab.mode !== 'source' && this.content.contains(element.el) &&
            window.getSelection()?.isCollapsed) this.hooks.composeElement(this, element);
      }, 240);
      return;
    }
    // 看大图（F2-05）：稍等一下再打开，双击（跳源码）时不打开
    const zoomable = e.target.closest('.plantuml-page, img, .mermaid-block');
    if (zoomable && this.content.contains(zoomable) && !e.target.closest('.mermaid-error')) {
      if (!window.getSelection()?.isCollapsed) return;
      clearTimeout(this.lbTimer);
      if (e.detail > 1) return;
      if (zoomable.matches('.mermaid-block') && !zoomable.querySelector('.mermaid-svg svg')) return;
      this.lbTimer = setTimeout(() => {
        const line = this.lineOfFigure(zoomable);
        openLightbox(zoomable, line == null ? { owner: this } : { owner: this, onSource: () => this.revealSource(line) });
      }, 220);
      return;
    }
    this.clickToSource(e);
  }

  /** 返回 true：点的是图表里有批注的元素，不再打开看大图 */
  onCommentClick(e, element) {
    const cm = this.cmts;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && String(sel)) return false;
    let hit = cm.hitTest(e);
    if (element && !cm.loc.get(hit)?.range) {
      // 标签与线段可能有不同的 DOM 节点。整块上的批注仍允许点进其中的元素。
      hit = cm.list.find(c => cm.shown(c) && cm.loc.get(c.id)?.target === element.el)?.id;
    }
    if (hit) {
      cm.activate(hit, { scroll: false });
      if (!cm.rail.on) this.hooks.showComments && this.hooks.showComments(this);
      return !!element || !!e.target.closest('.mermaid-block .cmt-el');
    }
    if (cm.active) cm.activate(null, { scroll: false });
    return false;
  }

  followLink(href) {
    if (!href) return;
    if (href.startsWith('#')) {
      this.pushHistory();
      this.scrollToAnchor(href.slice(1));
      return;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      invoke('open_uri', { url: href }).catch((err) => toast(String(err), { error: true }));
      return;
    }
    // 自定义协议（vscode:、obsidian: 等）：确认后交给系统里注册的程序（§6.3）
    const sch = URI_SCHEME.exec(href);
    if (sch && !ABS_LOCAL.test(href) && sch[1].toLowerCase() !== 'file') {
      invoke('open_uri', { url: href }).catch((err) => toast(String(err), { error: true }));
      return;
    }
    const { path, fragment } = splitHref(href);
    const local = toLocalPath(path, dirname(this.tab.path));
    if (!local) { toast(uiText("docview.unsupported-links") + href, { error: true }); return; }
    if (isDocPath(local)) {
      this.hooks.openDoc(local, fragment);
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
    if (href.startsWith('#')) tip = uiText("docview.page") + tip;
    else if (!/^(https?:|mailto:)/i.test(href) && !(URI_SCHEME.test(href) && !ABS_LOCAL.test(href))) {
      const { path, query, fragment } = splitHref(href);
      const local = toLocalPath(path, dirname(this.tab.path));
      if (local) tip = local + query + (fragment ? '#' + fragment : '');
    }
    linkTip(tip);
  }

  /** 按 id 或 name 找锚点，兼容百分号编码和 GitHub 风格的 slug */
  findAnchor(id, root = this.content) {
    let raw = id;
    try { raw = decodeURIComponent(id); } catch { /* 保留原样 */ }
    return documentAnchor(root, raw);
  }

  scrollToAnchor(id) {
    const target = this.findAnchor(id);
    if (!target) {
      let raw = id;
      try { raw = decodeURIComponent(id); } catch { /* 保留原样 */ }
      toast(uiText("docview.no-anchor-found") + raw);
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

  /** 按标题文字或 slug 查找渲染后的标题元素（MCP open_document 的 heading 参数） */
  findHeadingEl(heading) {
    const raw = String(heading || '').trim();
    if (!raw) return null;
    const low = raw.toLowerCase();
    const slug = slugify(raw);
    const hs = [...this.content.querySelectorAll('h1, h2, h3, h4, h5, h6')];
    return hs.find((h) => h.textContent.trim() === raw)
      || hs.find((h) => h.textContent.trim().toLowerCase() === low)
      || hs.find((h) => slugify(h.textContent.trim()) === slug)
      || this.findAnchor(raw);
  }

  /** 在源码中按标题文字查找 0 基行号（源码模式或未渲染大文档时回退） */
  findHeadingLine(heading) {
    const raw = String(heading || '').trim();
    if (!raw || !this.data) return null;
    const low = raw.toLowerCase();
    const slug = slugify(raw);
    const hit = markdownHeadings(this.text()).find(h => h.text === raw || h.text.toLowerCase() === low || h.slug === raw || slugify(h.text) === slug);
    return hit ? hit.line - 1 : null;
  }

  /** 跳转到指定标题（MCP open_document） */
  jumpToHeading(heading) {
    const target = !this.gated ? this.findHeadingEl(heading) : null;
    if (target) {
      this.goToElement(target, { smooth: false });
      this.flashAnchor(target);
      return true;
    }
    const ln = this.findHeadingLine(heading);
    if (ln != null) {
      this.touch();
      this.scrollToLine(ln, 'instant');
      if (this.tab.mode !== 'source') this.map.flashLine(ln);
      if (this.editor && this.tab.mode !== 'read') this.editor.flashLine(ln);
      return true;
    }
    return false;
  }

  /** 定位并高亮指定批注卡片（MCP open_document 的 comment_id 参数） */
  async jumpToComment(commentId) {
    if (!commentId || this.disposed) return false;
    await this.cmts.busy;
    if (this.disposed) return false;
    if (!this.cmts.loaded || !this.cmts.byId(commentId)) {
      await this.cmts.load({ detectRemoved: false });
    }
    if (this.disposed) return false;
    const c = this.cmts.byId(commentId);
    if (!c) return false;
    if (c.status === 'resolved' && !this.cmts.shown(c)) {
      this.hooks.showAllComments && this.hooks.showAllComments();
    }
    this.cmts.activate(commentId, { scroll: true, focus: true });
    if (!this.cmts.rail.on) {
      this.hooks.showComments && this.hooks.showComments(this);
    }
    return true;
  }

  dispose() {
    this.clearFormatPreview();
    this.textControls?.dispose();
    clearTimeout(this.wikiTimer);
    this.marks.dispose();
    this.disposed = true;
    this.reloadSeq++;
    this.reloadQueued = null;
    this.reloadAnchor = null;
    this.saveLine.cancel();
    this.cancelRefresh();
    clearTimeout(this.lbTimer);
    clearTimeout(this.autoTimer);
    clearTimeout(this.backupTimer);
    closeLightboxOf(this);
    this.io.disconnect();
    this.ro.disconnect();
    cancelAnimationFrame(this.layoutRaf);
    this.map.dispose();
    this.cmts.dispose();
    if (this.editor) this.editor.destroy();
    this.editor = null;
    this.el.remove();
  }
}
