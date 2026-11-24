// 批注（F4）：每个文档视图一个 Comments——读写旁路批注文件、在阅读视图里定位、增删改、会话内撤销。
// - 存储在 Rust（comments.rs）：每次修改都是“操作”（新建、回复、改字段、删除），Rust 加锁后作用在磁盘上最新的版本上，
//   所以应用、AI（MCP）、别人同时改同一个批注文件也不会互相覆盖
// - 批注文件被其他程序改了：Rust 监视到后通知（postil://comments），这里按文件指纹判断有没有变化，有就重新定位、重画
// - 定位（anchor.js）在每次渲染之后做：文字批注用 CSS Custom Highlight 标出来（不改动文档 DOM），
//   整块和图表元素加类名，修改建议在原文后面插一个没有文字的占位元素显示新文字
import { invoke, log } from './ipc.js';
import { toast } from './util.js';
import { settings } from './settings.js';
import { TextIndex, locate, anchorFromRange, anchorFromBlock, anchorFromCell, anchorFromDiagram, topBlock, blockLines, sourceSpan } from './anchor.js';
import { Rail } from './rail.js';

export const KINDS = { comment: '评论', suggestion: '修改建议', question: '提问' };
export const PRIORITIES = { must: '必改', should: '建议', could: '可选' };

/** 窗口级的批注界面状态（批注栏、批注列表共用） */
export const ui = {
  /** 显示哪些批注：open 待处理 · resolved 已解决 · all 全部 */
  status: 'open',
  /** 右侧批注栏是否打开（按窗口记住，见 sidebar 的 prefs） */
  railOpen: true,
  /** 系统用户名（作者名的默认值） */
  user: '',
};

const subs = new Set();
/** 订阅批注变化（状态栏、侧栏的批注列表）；fn(view) */
export function onComments(fn) { subs.add(fn); return () => subs.delete(fn); }
export function emitComments(view) { for (const f of subs) { try { f(view); } catch (e) { console.error(e); } } }

export function authorName() {
  return (settings.comments && settings.comments.author) || ui.user || '我';
}
const human = () => ({ name: authorName(), kind: 'human' });

/** 带时区的本地时间：2026-11-20T10:30:00+08:00 */
export function nowIso(d = new Date()) {
  const p = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${off >= 0 ? '+' : '-'}${p(off / 60)}:${p(off % 60)}`;
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 批注和回复的 id：前缀 + 10 位时间 + 4 位随机（Crockford Base32，按时间排序） */
export function newId(prefix) {
  let t = Date.now(), s = '';
  for (let i = 0; i < 10; i++) { s = B32[t % 32] + s; t = Math.floor(t / 32); }
  for (const x of crypto.getRandomValues(new Uint8Array(4))) s += B32[x % 32];
  return prefix + s;
}

export class Comments {
  constructor(view) {
    this.v = view;
    /** 批注文件里的批注 */
    this.list = [];
    this.hash = null;
    /** 批注文件读不出来（格式有误）：只显示错误，不允许修改，免得覆盖 */
    this.error = null;
    this.readonly = false;
    this.loaded = false;
    /** 定位结果：id → { a, b, range, exact, how } 或 { el, exact, how }；失去定位的没有 */
    this.loc = new Map();
    this.active = null;
    this.undoStack = [];
    this.idx = null;
    this.idxSeq = -1;
    this.reqSeq = 0;
    this.accepted = 0;
    this.busy = Promise.resolve();
    this.relocRaf = 0;
    this.rail = new Rail(this);
  }

  get path() { return this.v.tab.path; }

  byId(id) { return this.list.find((c) => c.id === id) || null; }

  /** 当前是否显示这条（已解决的默认隐藏） */
  shown(c) { return c.status === 'resolved' ? ui.status !== 'open' : ui.status !== 'resolved'; }

  counts() {
    let open = 0, resolved = 0, lost = 0;
    for (const c of this.list) {
      if (c.status === 'resolved') resolved++; else open++;
      // 大文档还没渲染时没有定位，不算失去定位
      if (c.status !== 'resolved' && c.scope !== 'document' && !this.loc.has(c.id) && !this.v.gated) lost++;
    }
    return { open, resolved, total: this.list.length, lost };
  }

  // ---------- 读写 ----------
  async load() {
    const path = this.path;
    if (!path) return;
    const my = ++this.reqSeq;
    let s;
    try {
      s = await invoke('comments_load', { path });
    } catch (e) {
      if (path !== this.path || this.v.disposed || my < this.accepted) return;
      this.accepted = my;
      this.error = String(e);
      this.loaded = true;
      this.list = [];
      this.hash = null;
      this.afterChange();
      return;
    }
    if (path !== this.path || this.v.disposed || my < this.accepted) return;
    this.accepted = my;
    const was = this.error;
    this.error = null;
    this.readonly = !!s.readonly;
    this.loaded = true;
    if (s.hash === this.hash && !was) return;
    this.setSnapshot(s);
  }

  setSnapshot(s) {
    this.hash = s.hash;
    this.list = s.comments || [];
    if (this.active && !this.byId(this.active)) this.active = null;
    this.relocate();
  }

  /** 执行一组操作（按顺序排队）；返回 Rust 的结果，失败时返回 null（已提示） */
  apply(ops, { quiet = false } = {}) {
    const run = async () => {
      if (this.error) { toast('批注文件格式有误，为免覆盖它，暂时不能修改批注', { error: true, ms: 5000 }); return null; }
      if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，这个版本只能查看', { error: true, ms: 5000 }); return null; }
      const path = this.path;
      const my = ++this.reqSeq;
      try {
        const s = await invoke('comments_apply', { path, ops });
        if (path === this.path && !this.v.disposed && my > this.accepted) {
          this.accepted = my;
          this.setSnapshot(s);
        }
        if (s.missing && s.missing.length && !quiet) toast('这条批注已经被删除了（可能是别人或 AI 删的）');
        return s;
      } catch (e) {
        log('error', `修改批注失败：${e}`);
        toast(`批注没有保存：${e}`, { error: true, ms: 6000 });
        this.load();
        return null;
      }
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => {});
    return p;
  }

  // ---------- 定位 ----------
  /** 当前阅读视图的文字索引（每次渲染后重建） */
  index() {
    const v = this.v;
    if (!this.idx || this.idxSeq !== v.renderSeq) {
      this.idx = new TextIndex(v.content);
      this.idxSeq = v.renderSeq;
    }
    return this.idx;
  }

  /** 阅读视图重新渲染之后：下一帧重新定位（不拖慢输入后的预览刷新） */
  rendered() {
    this.idx = null;
    // 没有批注的文档什么都不做（不量宽度，不强制排版，输入后的预览刷新不受影响）
    if (!this.list.length && !this.rail.drafting()) { if (this.rail.on) this.rail.update(); return; }
    cancelAnimationFrame(this.relocRaf);
    this.relocRaf = requestAnimationFrame(() => { this.relocRaf = 0; this.relocate(); });
  }

  /** 增量渲染前：摘掉加在正文里的类名和占位元素，不参与比对 */
  beforeMorph() { this.rail.unmark(); }

  relocate() {
    cancelAnimationFrame(this.relocRaf);
    this.relocRaf = 0;
    const v = this.v;
    this.rail.unmark();
    this.loc.clear();
    if (v.data && !v.gated && !v.error && this.list.some((c) => c.scope !== 'document')) {
      const idx = this.index();
      for (const c of this.list) {
        if (c.scope === 'document') continue;
        let r = null;
        try { r = locate(idx, c); } catch (e) { log('error', `定位批注 ${c.id} 失败：${e}`); }
        if (!r) continue;
        if (r.a != null) r.range = idx.range(r.a, r.b);
        if (c.scope === 'element' && r.el) r.target = this.rail.elementTarget(c, r);
        this.loc.set(c.id, r);
      }
    }
    this.afterChange();
  }

  afterChange() {
    this.rail.update();
    emitComments(this.v);
  }

  // ---------- 新建 ----------
  srcLines() { return this.v.text().split('\n'); }

  anchorForRange(range) {
    if (!this.v.content.contains(range.commonAncestorContainer)) return null;
    return anchorFromRange(this.index(), range, this.srcLines());
  }

  anchorForBlock(el) { return anchorFromBlock(this.index(), el); }
  anchorForCell(td) { return anchorFromCell(this.index(), td); }
  anchorForDiagram(blockEl, element) { return anchorFromDiagram(this.index(), blockEl, element); }

  /** 新建批注；返回新批注的 id，失败返回 null */
  async add({ scope, kind = 'comment', priority = null, body = '', anchor = null, replace = null }) {
    const at = nowIso();
    const c = {
      id: newId('c_'), kind, priority: priority || null, status: 'open', scope, anchor: scope === 'document' ? null : anchor,
      suggestion: kind === 'suggestion' ? { replace: replace ?? '' } : null, resolution: null,
      thread: [{ id: newId('m_'), author: human(), at, body: String(body || '') }],
      createdAt: at, updatedAt: at,
    };
    const s = await this.apply([{ op: 'upsert', comment: c }]);
    if (!s) return null;
    this.activate(c.id, { scroll: false });
    return c.id;
  }

  // ---------- 修改 ----------
  reply(id, body) {
    return this.apply([{ op: 'reply', id, message: { id: newId('m_'), author: human(), at: nowIso(), body: String(body) } }]);
  }

  edit(id, mid, body) {
    return this.apply([{ op: 'edit', id, mid, body: String(body), at: nowIso() }]);
  }

  patch(id, set) { return this.apply([{ op: 'patch', id, set, at: nowIso() }]); }

  /** 解决（可附处理说明）；会话内可以撤销 */
  async resolve(id, note = '', { undo = true } = {}) {
    const c = this.byId(id);
    if (!c || c.status === 'resolved') return false;
    const at = nowIso();
    const res = { by: human(), at };
    if (note) res.note = note;
    const s = await this.patch(id, { status: 'resolved', resolution: res });
    if (!s) return false;
    if (this.active === id && ui.status === 'open') this.active = null;
    if (undo) this.pushUndo('解决', () => this.reopen(id), '已解决');
    return true;
  }

  async reopen(id) {
    const c = this.byId(id);
    if (!c || c.status !== 'resolved') return false;
    return !!(await this.patch(id, { status: 'open', resolution: null }));
  }

  /** 删除（从批注文件里移除）；会话内可以撤销 */
  async remove(id) {
    const c = this.byId(id);
    if (!c) return false;
    const copy = JSON.parse(JSON.stringify(c));
    const s = await this.apply([{ op: 'delete', id }]);
    if (!s) return false;
    if (this.active === id) this.active = null;
    this.pushUndo('删除', () => this.restore([copy]), '已删除批注');
    this.rail.update();
    return true;
  }

  /** 撤销删除：整条写回（批注文件里有同 id 的更新版本时以新的为准） */
  async restore(list) {
    const s = await this.apply(list.map((comment) => ({ op: 'upsert', comment })));
    return !!s;
  }

  /** 失去定位、或想换个位置：改成新的锚点 */
  async reanchor(id, anchor, scope) {
    return !!(await this.patch(id, { anchor, scope }));
  }

  /** 全部解决（当前显示的待处理批注） */
  async resolveAll() {
    const open = this.list.filter((c) => c.status !== 'resolved');
    if (!open.length) return 0;
    const at = nowIso();
    const s = await this.apply(open.map((c) => ({ op: 'patch', id: c.id, set: { status: 'resolved', resolution: { by: human(), at } }, at })));
    if (!s) return 0;
    const ids = open.map((c) => c.id);
    this.pushUndo('全部解决', () => this.apply(ids.map((id) => ({ op: 'patch', id, set: { status: 'open', resolution: null }, at: nowIso() }))), `已解决 ${ids.length} 条批注`);
    return ids.length;
  }

  /** 删除所有已解决的批注 */
  async deleteResolved() {
    const done = this.list.filter((c) => c.status === 'resolved');
    if (!done.length) return 0;
    const copy = JSON.parse(JSON.stringify(done));
    const s = await this.apply(done.map((c) => ({ op: 'delete', id: c.id })));
    if (!s) return 0;
    this.pushUndo('删除已解决的批注', () => this.restore(copy), `已删除 ${done.length} 条已解决的批注`);
    return done.length;
  }

  // ---------- 会话内撤销（Ctrl+Z） ----------
  pushUndo(label, run, msg) {
    const entry = { label, run };
    this.undoStack.push(entry);
    if (this.undoStack.length > 50) this.undoStack.shift();
    if (msg) toast(msg, { action: { label: '撤销', run: () => this.undo(entry) } });
  }

  canUndo() { return this.undoStack.length > 0; }

  /** 撤销最近一次（或指定的）批注操作 */
  async undo(entry) {
    const i = entry ? this.undoStack.indexOf(entry) : this.undoStack.length - 1;
    if (i < 0) return false;
    const [e] = this.undoStack.splice(i, 1);
    await e.run();
    toast(`已撤销：${e.label}`, { ms: 1600 });
    return true;
  }

  // ---------- 修改建议（F4-04） ----------
  /** 应用修改建议：改源码（进入未保存状态，可以撤销），批注标为已解决 */
  async applySuggestion(id) {
    const c = this.byId(id);
    const v = this.v;
    if (!c || c.kind !== 'suggestion' || !c.suggestion) return false;
    if (!v.data || v.data.readonly) { toast('这种文件只能查看，不能应用修改建议'); return false; }
    const r = this.loc.get(id);
    if (!r || r.a == null) { toast('找不到这条建议对应的原文，无法自动应用。可以在源码里手动修改', { error: true, ms: 5000 }); return false; }
    const idx = this.index();
    const quote = idx.text.slice(r.a, r.b);
    const s = idx.lineAt(r.a), e = idx.lineAt(Math.max(r.a, r.b - 1));
    const ed = await v.ensureEditor();
    if (!ed) return false;
    const from = s ? s.line : 0;
    const to = e ? e.end : from + 1;
    const span = sourceSpan(ed.text(), from, to, quote);
    if (span.error) { toast(`无法自动应用：${span.error}。可以在源码里手动修改`, { error: true, ms: 6000 }); return false; }
    const insert = c.suggestion.replace ?? '';
    const old = ed.text().slice(span.from, span.to);
    ed.applyChange(span.from, span.to, insert);
    const ok = await this.resolve(id, '已应用修改建议', { undo: false });
    this.pushUndo('应用修改建议', async () => {
      // 应用之后又改过这里就不动文字，只重新打开批注
      if (v.editor && v.editor.text().slice(span.from, span.from + insert.length) === insert) v.editor.applyChange(span.from, span.from + insert.length, old);
      else toast('原文在应用之后又改过，文字没有恢复', { ms: 4000 });
      if (ok) await this.reopen(id);
    }, '已应用修改建议（文档未保存）');
    return true;
  }

  // ---------- 选中、跳转 ----------
  /** 激活一条批注：批注栏里突出它的卡片、正文里加深它的标记；scroll：正文滚到它的位置 */
  activate(id, { scroll = true, focus = false } = {}) {
    if (id && !this.byId(id)) return;
    this.active = id || null;
    this.rail.update({ focus });
    if (scroll && id) this.reveal(id);
    emitComments(this.v);
  }

  /** 正文滚到批注的位置（分屏时源码一起跳） */
  reveal(id) {
    const v = this.v;
    const c = this.byId(id);
    if (!c) return;
    const r = this.loc.get(id);
    if (!r) return;
    v.touch();
    let target = r.el || r.target;
    let top;
    if (r.range) {
      const rect = r.range.getClientRects()[0] || r.range.getBoundingClientRect();
      if (!rect) return;
      target = r.range.startContainer.parentElement;
      top = rect.top - v.read.getBoundingClientRect().top + v.read.scrollTop;
    }
    if (v.tab.mode !== 'source' && target) {
      if (top == null) top = (r.target || target).getBoundingClientRect().top - v.read.getBoundingClientRect().top + v.read.scrollTop;
      const pr = v.read.getBoundingClientRect();
      const y = top - v.read.scrollTop;
      if (y < 40 || y > pr.height - 80) v.read.scrollTo({ top: Math.max(0, top - pr.height / 3), behavior: 'smooth' });
    }
    if (v.tab.mode !== 'read') {
      const ln = Math.max(0, ((c.anchor && c.anchor.line) || 1) - 1);
      const s = r.a != null ? this.index().lineAt(r.a) : null;
      v.scrollSourceTo(s ? s.line : ln);
    }
  }

  /** 按位置排序的、当前显示的、定位到了的批注 */
  ordered() {
    const out = [];
    for (const c of this.list) {
      if (!this.shown(c) || c.scope === 'document') continue;
      const r = this.loc.get(c.id);
      if (!r) continue;
      out.push({ c, key: r.a != null ? r.a : this.blockOffset(r) });
    }
    out.sort((x, y) => x.key - y.key);
    return out.map((x) => x.c);
  }

  blockOffset(r) {
    const el = r.el ? topBlock(this.v.content, r.el) || r.el : null;
    const b = el && this.index().blocks().find((x) => x.el === el);
    if (b) return b.a;
    // 没有文字的块（图表）：取它前面最近的文字块
    let best = 0;
    for (const x of this.index().blocks()) if (el && x.el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) best = x.b;
    return best;
  }

  /** Alt+↓ / Alt+↑：下一条 / 上一条批注 */
  step(dir) {
    const list = this.ordered();
    if (!list.length) { toast('没有定位到正文里的批注'); return; }
    let i = list.findIndex((c) => c.id === this.active);
    if (i < 0) {
      // 从视口顶部开始
      const top = this.v.read.getBoundingClientRect().top;
      i = list.findIndex((c) => this.rail.anchorClientTop(c.id) >= top + 4);
      if (i < 0) i = dir > 0 ? 0 : list.length - 1;
      else if (dir < 0) i = Math.max(0, i - 1);
    } else {
      i = (i + dir + list.length) % list.length;
    }
    this.activate(list[i].id, { scroll: true });
  }

  /** 阅读视图里点了一下：点在批注标记上就激活它 */
  hitTest(e) {
    if (!this.list.length || this.v.tab.mode === 'source') return null;
    const t = e.target;
    const mark = t.closest && t.closest('.cmt-cell, .cmt-el, .cmt-block');
    let pt = null;
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(e.clientX, e.clientY);
      if (p) pt = [p.offsetNode, p.offset];
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(e.clientX, e.clientY);
      if (r) pt = [r.startContainer, r.startOffset];
    }
    let best = null, bestLen = Infinity;
    for (const c of this.list) {
      if (!this.shown(c)) continue;
      const r = this.loc.get(c.id);
      if (!r) continue;
      if (r.range && pt) {
        try {
          if (r.range.isPointInRange(pt[0], pt[1]) && r.b - r.a < bestLen) {
            // 点在行尾空白处时 caret 也会落在范围边上：再核对一下点击位置在不在范围的矩形里
            const inRect = [...r.range.getClientRects()].some((q) => e.clientX >= q.left - 1 && e.clientX <= q.right + 1 && e.clientY >= q.top - 1 && e.clientY <= q.bottom + 1);
            if (inRect) { best = c.id; bestLen = r.b - r.a; }
          }
        } catch { /* 节点已不在 */ }
      } else if (mark && (r.target === mark || (!r.target && r.el === mark))) {
        if (!best) best = c.id;
      }
    }
    return best;
  }

  /** 另存为之后：批注复制到新文件（新文件已经有批注时不动），之后跟着新文件 */
  async renamed(from) {
    if (from && this.list.length) {
      try {
        const n = await invoke('comments_copy', { from, to: this.path });
        if (n) toast(`已把 ${n} 条批注复制到新文件`, { ms: 2500 });
      } catch (e) { log('error', `复制批注失败：${e}`); }
    }
    this.hash = null;
    this.list = [];
    this.undoStack = [];
    await this.load();
  }

  /** 测试与诊断 */
  state() {
    const out = this.list.map((c) => {
      const r = this.loc.get(c.id);
      // 定位到的源码行（从 0 开始）：文字取所在块，块取块的开头
      let at = null;
      if (r && r.a != null) { const l = this.index().lineAt(r.a); at = l ? l.line : null; }
      else if (r && r.el) { const l = blockLines(r.el); at = l ? l.line : null; }
      return {
        at,
        id: c.id, kind: c.kind, priority: c.priority, status: c.status, scope: c.scope, quote: c.anchor ? c.anchor.quote : null,
        body: c.thread && c.thread[0] ? c.thread[0].body : '', replies: c.thread ? c.thread.length - 1 : 0,
        located: !!r, exact: r ? r.exact : null, how: r ? r.how : null, text: r && r.range ? r.range.toString() : null,
      };
    });
    return { path: this.path, hash: this.hash, error: this.error, readonly: this.readonly, active: this.active, comments: out, counts: this.counts(), rail: this.rail.state() };
  }

  hidden() { this.rail.hidden(); }
  shownAgain() { this.rail.update(); }

  dispose() {
    cancelAnimationFrame(this.relocRaf);
    this.rail.dispose();
  }
}
