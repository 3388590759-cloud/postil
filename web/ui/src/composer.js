// 新建批注（F4-01、F4-03、F4-07）：
// - 划选浮动工具栏：阅读视图里选中文字后 150ms 浮出“批注、提问、建议修改、复制”；离开选区、Esc、点空白处消失
// - 块级元素悬停时左侧出现 💬 按钮：批注整段、整个表格、整张图、整个代码块
// - Ctrl+Alt+M：对当前选区或光标所在的块新建批注（源码模式按编辑器光标所在的行）
// - 新建批注的输入框浮在批注对象旁边：类型（批注 / 建议修改 / 提问）、优先级、意见；修改建议另填替换文字。
//   Ctrl+Enter 提交，Esc 取消
import { t as uiText } from './i18n.js';
import { el, toast } from './util.js';
import { drafts } from './rail.js';
import { topBlock, blockLines } from './anchor.js';
import { diagramAt } from './chart-elements.js';
import { autosize, targetLabel } from './cards.js';
import { settings } from './settings.js';
import { matchesShortcut, shortcutHint } from './shortcuts.js';

const SHOW_DELAY = 150;
/** 可以整块批注的顶层块（分隔线、大文档提示不行） */
const NO_BLOCK = 'hr, .doc-gate, .doc-error';
const TOOLS = [
  { kind: 'comment', get label() { return uiText("composer.comments"); }, command: 'newComment' },
  { kind: 'question', get label() { return uiText("comments.question"); } },
  { kind: 'suggestion', get label() { return uiText("composer.suggested-changes"); } },
  { kind: 'copy', get label() { return uiText("ai_setup.copy"); } },
];
const PLACEHOLDER = {
  get comment() { return uiText("composer.write-your-opinion"); },
  get question() { return uiText("composer.what-do-you-want-to-know"); },
  get suggestion() { return uiText("composer.justification-may-not"); },
};

/** 源码行（从 0 开始）所在的顶层块 */
export function blockForLine(v, line) {
  let best = null;
  for (const b of v.content.children) {
    const l = blockLines(b);
    if (!l || b.matches(NO_BLOCK)) continue;
    if (l.line <= line) best = b;
    if (l.line <= line && line < l.end) return b;
    if (l.line > line) break;
  }
  return best;
}

/** 表格单元格、Mermaid 节点或连线：右键和 Ctrl+Alt+M 用 */
export function elementAt(v, target) {
  if (!target || !v.content.contains(target) || target.closest('.wiki-note, .front-matter')) return null;
  const cell = target.closest('td, th');
  if (cell && cell.closest('table') && v.content.contains(cell)) return { kind: 'cell', el: cell };
  const blk = target.closest('.mermaid-block');
  return blk ? diagramAt(blk, target) : null;
}

export class Composer {
  /**
   * @param getView  () => 当前标签的 DocView
   * @param reveal   (view) => 批注栏收起时，打开左侧栏的批注列表
   */
  constructor({ getView, reveal }) {
    this.getView = getView;
    this.reveal = reveal || (() => {});
    this.tools = el('div', 'cmt-tools', { role: 'toolbar', 'aria-label': uiText("composer.note-selected-text") });
    for (const t of TOOLS) {
      const key = shortcutHint(t.command);
      this.tools.append(el('button', 'cmt-tool', { type: 'button', 'data-kind': t.kind, text: t.label, title: key ? `${t.label} (${key})` : t.label }));
    }
    this.blockBtn = el('button', 'cmt-blockbtn', { type: 'button', 'aria-label': uiText("composer.note-this-block") });
    this.blockBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 16h-8l-4.5 3.5V16H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 5z"/><path d="M12 8v5M9.5 10.5h5"/></svg>';
    this.box = el('div', 'cmt-composer', { role: 'dialog', 'aria-label': uiText("composer.add-comment") });
    this.tools.hidden = true;
    this.blockBtn.hidden = true;
    this.box.hidden = true;
    document.body.append(this.tools, this.blockBtn, this.box);
    /** 正在新建：{ view, target, kind, priority } */
    this.cur = null;
    this.selTimer = 0;
    this.dragging = false;
    this.hoverBlock = null;
    this.hoverRaf = 0;
    /** 最近点过的块（Ctrl+Alt+M 没有选区时用） */
    this.lastBlock = null;

    // 按下按钮时不要让选区消失
    this.tools.addEventListener('mousedown', (e) => e.preventDefault());
    this.tools.addEventListener('click', (e) => {
      const b = e.target.closest('[data-kind]');
      if (b) this.fromSelection(b.dataset.kind);
    });
    this.blockBtn.addEventListener('mousedown', (e) => e.preventDefault());
    this.blockBtn.addEventListener('click', () => {
      const v = this.getView();
      const blk = this.hoverBlock;
      this.blockBtn.hidden = true;
      if (v && blk && blk.isConnected) this.open(v, this.targetFor(v, { block: blk }), 'comment');
    });
    document.addEventListener('selectionchange', () => this.onSelection());
    document.addEventListener('pointerdown', (e) => this.onPointerDown(e), true);
    document.addEventListener('pointerup', () => { if (this.dragging) { this.dragging = false; this.onSelection(); } }, true);
    const views = document.getElementById('views');
    views.addEventListener('mousemove', (e) => this.onMove(e));
    views.addEventListener('mouseleave', (e) => { if (!this.blockBtn.contains(e.relatedTarget)) this.blockBtn.hidden = true; });
    views.addEventListener('scroll', () => this.onScroll(), { capture: true, passive: true });
    window.addEventListener('resize', () => { this.hideTools(); this.place(); });
    this.box.addEventListener('keydown', (e) => this.onKey(e));
    this.box.addEventListener('click', (e) => this.onBoxClick(e));
    this.box.addEventListener('input', (e) => { if (e.target.matches('textarea')) { autosize(e.target); this.err(''); } });
  }

  refreshCopy() {
    this.tools.setAttribute('aria-label', uiText("composer.note-selected-text"));
    this.blockBtn.setAttribute('aria-label', uiText("composer.note-this-block"));
    this.box.setAttribute('aria-label', uiText("composer.add-comment"));
    this.refreshHints();
  }

  refreshHints() {
    for (const t of TOOLS) {
      const button = this.tools.querySelector(`[data-kind="${t.kind}"]`);
      const hint = shortcutHint(t.command);
      button.textContent = t.label;
      button.title = hint ? `${t.label} (${hint})` : t.label;
    }
    const hint = shortcutHint('newComment');
    this.blockBtn.title = uiText("composer.note-this-block") + (hint ? ` (${hint})` : '');
  }

  isOpen() { return !this.box.hidden; }

  // ---------- 划选浮动工具栏 ----------
  selectionIn(v) {
    const sel = window.getSelection();
    if (!v || !v.data || v.gated || v.tab.mode === 'source' || !sel || sel.isCollapsed || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!v.content.contains(r.commonAncestorContainer)) return null;
    if (!String(sel).trim()) return null;
    return r;
  }

  onSelection() {
    clearTimeout(this.selTimer);
    this.selTimer = setTimeout(() => {
      const v = this.getView();
      const r = this.dragging || this.isOpen() ? null : this.selectionIn(v);
      if (!r) { this.hideTools(); return; }
      this.showTools(r);
    }, SHOW_DELAY);
  }

  showTools(range) {
    const rects = range.getClientRects();
    const rect = rects.length ? rects[0] : range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { this.hideTools(); return; }
    const t = this.tools;
    t.hidden = false;
    const w = t.offsetWidth, h = t.offsetHeight;
    const views = document.getElementById('views').getBoundingClientRect();
    let y = rect.top - h - 8;
    if (y < views.top + 4) {
      const last = rects.length ? rects[rects.length - 1] : rect;
      y = last.bottom + 8;
    }
    const x = Math.max(views.left + 4, Math.min(rect.left, views.right - w - 8));
    t.style.left = Math.round(x) + 'px';
    t.style.top = Math.round(Math.min(y, innerHeight - h - 4)) + 'px';
  }

  hideTools() {
    clearTimeout(this.selTimer);
    this.tools.hidden = true;
  }

  onPointerDown(e) {
    if (this.tools.contains(e.target) || this.blockBtn.contains(e.target) || this.box.contains(e.target)) return;
    const v = this.getView();
    if (v && v.content.contains(e.target)) {
      this.dragging = e.button === 0;
      this.hideTools();
      const blk = topBlock(v.content, e.target);
      this.lastBlock = blk && !blk.matches(NO_BLOCK) ? { view: v, el: blk } : null;
    }
  }

  onScroll() {
    this.hideTools();
    this.blockBtn.hidden = true;
    if (this.isOpen()) this.place();
  }

  // ---------- 块级元素的 💬 按钮 ----------
  onMove(e) {
    if (this.hoverRaf) return;
    const x = e.clientX, y = e.clientY, target = e.target;
    this.hoverRaf = requestAnimationFrame(() => {
      this.hoverRaf = 0;
      const v = this.getView();
      if (!v || !v.data || v.gated || v.tab.mode === 'source' || this.dragging || this.isOpen() || !v.read.contains(target)) {
        if (!this.blockBtn.contains(target)) this.blockBtn.hidden = true;
        return;
      }
      let blk = topBlock(v.content, target);
      // 指针在块左边的空白里（往按钮去的路上）：沿用刚才的块
      if (!blk && this.hoverBlock && this.hoverBlock.isConnected) {
        const r = this.hoverBlock.getBoundingClientRect();
        if (y >= r.top && y <= r.bottom && x < r.left) blk = this.hoverBlock;
      }
      if (!blk || blk.matches(NO_BLOCK) || !blockLines(blk)) { this.blockBtn.hidden = true; this.hoverBlock = null; return; }
      this.hoverBlock = blk;
      const r = blk.getBoundingClientRect();
      const pr = v.read.getBoundingClientRect();
      const b = this.blockBtn;
      b.hidden = false;
      b.style.left = Math.round(Math.max(pr.left + 2, r.left - 30)) + 'px';
      b.style.top = Math.round(Math.max(pr.top + 2, Math.min(r.top, pr.bottom - 26))) + 'px';
    });
  }

  // ---------- 批注对象 ----------
  /**
   * 批注对象 → { scope, anchor, range?, el?, rect }；没有可以批注的内容时返回 null（已提示）
   * @param how { range } | { block } | { element: elementAt 的结果 } | { document: true }
   */
  targetFor(v, how) {
    const cm = v.cmts;
    if (how.document) return { scope: 'document', anchor: null };
    if (how.range) {
      const r = cm.anchorForRange(how.range);
      if (!r) { toast(uiText("composer.there-is-no-body-text-to-comment")); return null; }
      if (r.error) { toast(r.error, { error: true, ms: 5000 }); return null; }
      return { scope: 'range', anchor: r.anchor, range: cm.index().range(r.a, r.b) };
    }
    if (how.block) return { scope: 'block', anchor: cm.anchorForBlock(how.block), el: how.block };
    if (how.element) {
      const x = how.element;
      if (x.kind === 'cell') return { scope: 'element', anchor: cm.anchorForCell(x.el), el: x.el };
      return { scope: 'element', anchor: cm.anchorForDiagram(x.block, x.element), el: x.el };
    }
    return null;
  }

  /** 浮动工具栏上的按钮 */
  fromSelection(kind) {
    const v = this.getView();
    const range = this.selectionIn(v);
    this.hideTools();
    if (!range) return;
    if (kind === 'copy') {
      const text = String(window.getSelection());
      navigator.clipboard.writeText(text).then(() => toast(uiText("comments.copied"), { ms: 1200 }), () => toast(uiText("ai_setup.copy-failed"), { error: true }));
      return;
    }
    const t = this.targetFor(v, { range });
    if (t) this.open(v, t, kind);
  }

  /** Ctrl+Alt+M：有选区批注选中的文字，否则批注光标所在（最近点过）的块 */
  shortcut(v, kind = 'comment') {
    if (!v || !v.data || v.gated) return;
    const range = this.selectionIn(v);
    if (range) { const t = this.targetFor(v, { range }); if (t) this.open(v, t, kind); return; }
    let blk = null;
    const src = v.editor && (v.tab.mode === 'source' || (v.tab.mode === 'split' && v.editor.hasFocus()));
    if (src) blk = blockForLine(v, v.editor.cursor().line);
    else if (this.lastBlock && this.lastBlock.view === v && this.lastBlock.el.isConnected) blk = this.lastBlock.el;
    else blk = blockForLine(v, Math.floor(v.currentLine()));
    if (!blk) { toast(uiText("composer.there-s-nothing-here-to-comment-on")); return; }
    const t = this.targetFor(v, { block: blk });
    if (t) this.open(v, t, kind, src ? v.editor.cursorRect() : null);
  }

  // ---------- 输入框 ----------
  /**
   * @param target targetFor 的结果
   * @param at     输入框要靠近的矩形（不给时按批注对象的位置）
   */
  open(v, target, kind = 'comment', at = null) {
    const cm = v.cmts;
    if (cm.error) { toast(uiText("composer.comment-file-is-misformatted-and-cannot-be"), { error: true, ms: 5000 }); return; }
    if (cm.readonly) { toast(uiText("comments.the-comment-file-is-written-by-an"), { error: true, ms: 5000 }); return; }
    if (!v.tab.path) return;
    if (target.scope !== 'range' && kind === 'suggestion') kind = 'comment';
    this.close();
    this.hideTools();
    this.blockBtn.hidden = true;
    window.getSelection()?.removeAllRanges();
    this.cur = { view: v, target, kind, priority: settings.comments.defaultPriority || null, at, baseHash: v.baseHash,
      returnFocus: v.content.contains(document.activeElement) ? document.activeElement : null };
    drafts.view = v;
    drafts.range = target.range || null;
    drafts.el = target.el || null;
    cm.rail.update();
    this.render();
    this.box.hidden = false;
    this.place();
    const f = this.box.querySelector(kind === 'suggestion' ? '.cc-replace' : '.cc-body');
    f.focus();
    if (kind === 'suggestion') f.select();
  }

  render() {
    const c = this.cur;
    const t = c.target;
    const box = this.box;
    const quote = t.scope === 'document' ? uiText("cards.document-comment") : (t.anchor && (t.anchor.element ? labelOf(t.anchor) : t.anchor.quote)) || '';
    box.replaceChildren();
    const head = el('div', 'cc-head');
    const kinds = el('div', 'seg cc-kinds');
    for (const [k, label] of [['comment', uiText("composer.comments")], ['suggestion', uiText("composer.suggested-changes")], ['question', uiText("comments.question")]]) {
      const b = el('button', k === c.kind ? 'on' : '', { type: 'button', 'data-kind': k, text: label });
      if (k === 'suggestion' && t.scope !== 'range') { b.disabled = true; b.title = uiText("composer.only-selected-text-can-be-suggested-for"); }
      kinds.append(b);
    }
    const prio = el('div', 'cc-prio');
    for (const [k, label] of [['must', uiText("comments.required")], ['should', uiText("comments.suggested")], ['could', uiText("comments.optional")]]) {
      prio.append(el('button', `cc-p p-${k}${c.priority === k ? ' on' : ''}`, { type: 'button', 'data-prio': k, text: label, title: uiText("composer.priority-1-telecut-again", label) }));
    }
    head.append(kinds, prio);
    box.append(head);
    box.append(el('div', 'cc-quote' + (t.scope === 'document' ? ' whole' : ''), { text: quote, title: quote }));
    if (c.kind === 'suggestion') {
      box.append(el('div', 'cc-label', { text: uiText("cards.was-replaced-by") }));
      const rep = el('textarea', 'cc-replace', { rows: '2', spellcheck: 'false', 'aria-label': uiText("composer.replace-with") });
      rep.value = c.replace ?? (t.anchor ? t.anchor.quote : '');
      box.append(rep);
    }
    const body = el('textarea', 'cc-body', { rows: '3', spellcheck: 'false', placeholder: PLACEHOLDER[c.kind], 'aria-label': uiText("composer.observations") });
    body.value = c.body || '';
    box.append(body);
    const foot = el('div', 'cc-foot');
    const submitKey = shortcutHint('submitComment');
    const hint = submitKey ? uiText("composer.ctrl-enter-commit-esc-cancel", submitKey) : uiText("composer.esc-cancels");
    foot.append(el('span', 'cc-err'), el('span', 'cmt-hint', { text: hint }),
      el('button', 'cmt-btn', { type: 'button', 'data-act': 'cancel', text: uiText("ai_cli.cancel") }),
      el('button', 'cmt-btn primary', { type: 'button', 'data-act': 'submit', text: uiText("composer.submit") }));
    box.append(foot);
    for (const ta of box.querySelectorAll('textarea')) requestAnimationFrame(() => autosize(ta));
  }

  /** 输入框放在批注对象下面（放不下就放上面），始终在窗口里 */
  place() {
    const c = this.cur;
    if (!c || this.box.hidden || document.documentElement.classList.contains('export-prepare')) return;
    const t = c.target;
    let rect = c.at;
    if (!rect) {
      if (t.range) { const rs = t.range.getClientRects(); rect = rs.length ? rs[rs.length - 1] : t.range.getBoundingClientRect(); }
      else if (t.el && t.el.isConnected) rect = t.el.getBoundingClientRect();
    }
    const box = this.box;
    const w = box.offsetWidth, h = box.offsetHeight;
    const views = document.getElementById('views').getBoundingClientRect();
    let x, y;
    if (rect && (rect.width || rect.height) && rect.bottom > views.top && rect.top < views.bottom) {
      x = rect.left;
      y = rect.bottom + 8;
      if (y + h > views.bottom - 4) y = Math.max(views.top + 4, rect.top - h - 8);
    } else {
      x = views.left + (views.width - w) / 2;
      y = views.top + 60;
    }
    x = Math.max(views.left + 6, Math.min(x, views.right - w - 10));
    y = Math.max(views.top + 4, Math.min(y, innerHeight - h - 6));
    box.style.left = Math.round(x) + 'px';
    box.style.top = Math.round(y) + 'px';
  }

  keep() {
    const c = this.cur;
    if (!c) return;
    const body = this.box.querySelector('.cc-body');
    const rep = this.box.querySelector('.cc-replace');
    if (body) c.body = body.value;
    if (rep) c.replace = rep.value;
  }

  onBoxClick(e) {
    const c = this.cur;
    if (!c) return;
    const k = e.target.closest('[data-kind]');
    if (k && !k.disabled) { this.keep(); c.kind = k.dataset.kind; this.render(); this.place(); this.box.querySelector(c.kind === 'suggestion' ? '.cc-replace' : '.cc-body').focus(); return; }
    const p = e.target.closest('[data-prio]');
    if (p) { this.keep(); c.priority = c.priority === p.dataset.prio ? null : p.dataset.prio; this.render(); this.box.querySelector('.cc-body').focus(); return; }
    const a = e.target.closest('[data-act]');
    if (a && a.dataset.act === 'cancel') this.close();
    else if (a && a.dataset.act === 'submit') this.submit();
  }

  onKey(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
    if (matchesShortcut('submitComment', e)) { e.preventDefault(); e.stopPropagation(); this.submit(); return; }
    // 输入框里的按键不交给应用的快捷键（Ctrl+B 等）
    e.stopPropagation();
  }

  err(msg) {
    const e = this.box.querySelector('.cc-err');
    if (e) e.textContent = msg;
  }

  async submit() {
    const c = this.cur;
    if (!c || this.submitting) return;
    this.keep();
    const t = c.target;
    const body = (c.body || '').trim();
    const replace = c.kind === 'suggestion' ? (c.replace ?? (t.anchor ? t.anchor.quote : '')) : null;
    if (c.kind !== 'suggestion' && !body) { this.err(uiText("composer.please-write-your-opinion")); this.box.querySelector('.cc-body').focus(); return; }
    if (c.kind === 'suggestion' && t.anchor && replace === t.anchor.quote) { this.err(uiText("composer.replace-text-with-original")); this.box.querySelector('.cc-replace').focus(); return; }
    const v = c.view;
    this.submitting = true;
    let id = null;
    try {
      id = await v.cmts.add({ scope: t.scope, kind: c.kind, priority: c.priority, body, anchor: t.anchor, replace, baseHash: c.baseHash });
    } finally {
      this.submitting = false;
    }
    if (!id) return;
    this.close();
    if (!v.cmts.rail.on) this.reveal(v);
  }

  /** 收起输入框（不提交） */
  close() {
    const c = this.cur;
    const restore = this.box.contains(document.activeElement);
    this.cur = null;
    this.box.hidden = true;
    if (drafts.view) {
      const v = drafts.view;
      drafts.view = null;
      drafts.range = null;
      drafts.el = null;
      if (!v.disposed) v.cmts.rail.update();
    }
    if (c && !c.view.disposed && restore) {
      const fallback = c.view.tab.mode === 'source' && c.view.editor ? c.view.editor : c.view.read;
      (c.returnFocus?.isConnected && c.view.visible() ? c.returnFocus : fallback).focus({ preventScroll: true });
    }
  }

  /** 切换了标签：收起属于别的标签的工具栏和输入框 */
  retarget() {
    const v = this.getView();
    this.hideTools();
    this.blockBtn.hidden = true;
    if (this.cur && this.cur.view !== v) this.close();
  }

  state() {
    return {
      tools: !this.tools.hidden, blockBtn: !this.blockBtn.hidden, open: this.isOpen(),
      kind: this.cur ? this.cur.kind : null, scope: this.cur ? this.cur.target.scope : null, priority: this.cur ? this.cur.priority : null,
      quote: this.cur && this.cur.target.anchor ? this.cur.target.anchor.quote : null, error: this.box.querySelector('.cc-err')?.textContent || '',
    };
  }
}

function labelOf(an) {
  const e = an.element;
  if (e.type === 'table-cell') return uiText("composer.1-column-2-3", e.row === 0 ? uiText("composer.header") : uiText("cards.line-1", e.row), e.col + 1, e.text || '');
  if (e.type === 'mermaid-node') return uiText("composer.node-1-2", e.id, e.text || '');
  if (e.type === 'mermaid-edge') return uiText("composer.1-2", e.id, e.text ? '：' + e.text : '');
  return `${targetLabel({ anchor: an })} · ${e.text || e.id}`;
}
