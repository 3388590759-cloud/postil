// 批注（F4）：每个文档视图一个 Comments——读写旁路批注文件、在阅读视图里定位、增删改、会话内撤销。
// - 存储在 Rust（comments.rs）：每次修改都是“操作”（新建、回复、改字段、删除），Rust 加锁后作用在磁盘上最新的版本上，
//   所以应用、AI（MCP）、别人同时改同一个批注文件也不会互相覆盖
// - 批注文件被其他程序改了：Rust 监视到后通知（postil://comments），这里按文件指纹判断有没有变化，有就重新定位、重画
// - 定位（anchor.js）在每次渲染之后做：文字批注用 CSS Custom Highlight 标出来（不改动文档 DOM），
//   整块和图表元素加类名，修改建议在原文后面插一个没有文字的占位元素显示新文字
import { invoke, log } from './ipc.js';
import { el, toast, basename } from './util.js';
import { settings } from './settings.js';
import { answerDialog, ask, choose } from './dialog.js';
import { saveView } from './save.js';
import { parseMarkdown, chartKind } from './render.js';
import {
  TextIndex, locate, anchorFromRange, anchorFromBlock, anchorFromCell, anchorFromDiagram, topBlock, blockLines, sourceSpan, touchesEmbed,
  rangeWhere, blockWhere, blockKind, lineOfId, norm, textOf,
} from './anchor.js';
import { Rail } from './rail.js';
import { targetLabel } from './cards.js';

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

/** 写文字到剪贴板；测试换成内存出口（useTextClipboard），不碰系统剪贴板 */
let clipImpl = null;
export function useTextClipboard(impl) { clipImpl = impl || null; }
export const writeClip = (text) => (clipImpl || navigator.clipboard).writeText(text);

/** 审阅文件的文件名：报告.md → 报告.review.md（和 Rust 的 review::review_path 一致） */
export function reviewPathOf(path) {
  const p = String(path || '');
  return /\.md$/i.test(basename(p)) && basename(p).length > 3 ? p.slice(0, -3) + '.review.md' : p + '.review.md';
}
export const isReviewPath = (p) => /\.review\.md$/i.test(basename(p)) && basename(p).length > '.review.md'.length;

export function authorName() {
  return (settings.comments && settings.comments.author) || ui.user || '我';
}
const human = () => ({ name: authorName(), kind: 'human' });

/** 交给 AI 的一句话：按审阅文件修改文档 */
export const handOffLine = (review, doc) => `请按审阅文件 ${review} 修改 ${doc}：逐条处理，处理完一条就把它的 [ ] 改成 [x]，并在下面写一行“处理说明：…”。`;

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
    /** 存储模式（F4.3）：sidecar 旁路文件 · inline 原文 HTML 注释 */
    this.storage = 'sidecar';
    this.storageExplicit = false;
    this.inlineConfirmed = false;
    this.canInline = false;
    /** 被 AI/外部修改文件时移除的原文批注本地历史 */
    this.history = [];
    this.historySig = '[]';
    this.draftSeq = 0;
    /** 定位结果：id → { a, b, range, exact, how } 或 { el, exact, how }；失去定位的没有 */
    this.loc = new Map();
    this.active = null;
    this.undoStack = [];
    /** 本轮未保存前已应用的修改建议（id → resolution.at）：放弃保存时据此重开 */
    this.applied = new Map();
    this.pendingReopen = [];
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
  /** 读取批注（旁路文件或原文 HTML 注释；与 apply 串行排队，避免监视触发的旧快照覆盖刚落盘的修改） */
  load({ detectRemoved = true } = {}) {
    const run = async () => {
      const path = this.path;
      if (!path || this.v.disposed) return;
      const my = ++this.reqSeq;
      let s;
      try {
        s = await invoke('comments_load', { path, detectRemoved });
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
      const wasLoaded = this.loaded;
      this.loaded = true;
      const nextStorage = s.storage || 'sidecar';
      const nextExplicit = !!s.storageExplicit;
      const nextConfirmed = !!s.inlineConfirmed;
      const nextCanInline = !!s.canInline;
      const nextHistory = s.history || [];
      const nextHistSig = JSON.stringify(nextHistory);
      const metaChanged = this.storage !== nextStorage || this.storageExplicit !== nextExplicit
        || this.inlineConfirmed !== nextConfirmed || this.canInline !== nextCanInline || this.historySig !== nextHistSig;
      // 原文模式且当前编辑器有未保存修改时，只更新元数据与历史，不拿磁盘旧批注覆盖草稿里的实时解析结果
      if (this.v.dirty && nextStorage === 'inline' && wasLoaded) {
        this.storage = nextStorage;
        this.storageExplicit = nextExplicit;
        this.inlineConfirmed = nextConfirmed;
        this.canInline = nextCanInline;
        this.history = nextHistory;
        this.historySig = nextHistSig;
        if (metaChanged) this.afterChange();
        return;
      }
      if (s.newlyRemoved && s.newlyRemoved.length) {
        const n = s.newlyRemoved.length;
        toast(`AI 修改文件时移除了 ${n} 条原文批注，已视为已处理并记入本地历史`, {
          ms: 6000,
          action: { label: '查看历史', run: () => this.openHistory() },
        });
      }
      if (s.hash === this.hash && !was && !metaChanged) return;
      this.setSnapshot(s);
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => {});
    return p;
  }

  setSnapshot(s) {
    this.hash = s.hash;
    this.list = s.comments || [];
    if (s.storage) this.storage = s.storage;
    if (s.storageExplicit !== undefined) this.storageExplicit = !!s.storageExplicit;
    if (s.inlineConfirmed !== undefined) this.inlineConfirmed = !!s.inlineConfirmed;
    if (s.canInline !== undefined) this.canInline = !!s.canInline;
    this.history = s.history || [];
    this.historySig = JSON.stringify(this.history);
    if (this.active && !this.byId(this.active)) this.active = null;
    this.relocate();
  }

  /** 原文模式（或源码中手写 @postil）未保存编辑时：实时解析内存文本中的 HTML 注释，不碰磁盘和历史 */
  async syncLiveDraft() {
    const v = this.v;
    if (!v.data || !v.dirty || v.disposed) return;
    if (this.storage !== 'inline' && !/@postil/i.test(v.text())) return;
    const seq = ++this.draftSeq;
    const txt = v.text();
    let parsed;
    try {
      parsed = await invoke('comments_parse_inline', { text: txt });
    } catch {
      return;
    }
    if (seq !== this.draftSeq || v.disposed || !v.dirty || v.text() !== txt) return;
    if (this.storage !== 'inline' && !this.storageExplicit && parsed.length && this.canInline && !this.list.length) {
      this.storage = 'inline';
    }
    if (this.storage !== 'inline') return;
    if (JSON.stringify(parsed) === JSON.stringify(this.list)) return;
    this.hash = null;
    this.list = parsed;
    if (this.active && !this.byId(this.active)) this.active = null;
    this.relocate();
  }

  /** 原文模式首次写入确认（PRD §6.2：原文模式的批注写入要单独确认）；返回 'ok' | 'confirm' | 'sidecar' | 'cancel' */
  async confirmInlineWrite() {
    if (this.storage !== 'inline' || this.inlineConfirmed) return 'ok';
    const r = await choose({
      kind: 'inline-confirm',
      title: '批注将直接写入 Markdown 原文',
      message: `“${basename(this.path)}”当前使用原文模式。继续操作会以 <!-- @postil ... --> HTML 注释的形式修改这份 Markdown 文件。`,
      detail: '原文件的编码、BOM、换行符及未改动行会逐字节保留；HTML 注释在 GitHub、Typora、阅读视图与导出中默认不可见。确认后这份文档不再重复询问；你也可以改用旁路存储；已有原文批注时会另行确认迁移。',
      buttons: [
        { id: 'confirm', label: '确认写入原文', primary: true },
        { id: 'sidecar', label: '改为旁路存储' },
        { id: 'cancel', label: '取消' },
      ],
      cancel: 'cancel',
    });
    if (r === 'cancel' || this.v.disposed) return 'cancel';
    if (r === 'sidecar') {
      try {
        if (this.list.length) {
          if (!(await this.switchStorage('sidecar'))) return 'cancel';
        } else {
          await invoke('comments_set_file_storage', { path: this.path, mode: 'sidecar', confirmed: false });
          this.storage = 'sidecar';
          this.storageExplicit = true;
          this.inlineConfirmed = false;
          this.afterChange();
        }
        toast('已改为旁路存储（保存在 .postil/）', { ms: 2600 });
      } catch (e) {
        toast(`切换为旁路存储失败：${e}`, { error: true, ms: 5000 });
        return 'cancel';
      }
      return 'sidecar';
    }
    return 'confirm';
  }

  /** 执行一组操作（按顺序排队）；返回 Rust 的结果，失败时返回 null（已提示） */
  async apply(ops, { quiet = false, restoreAnchor = false, baseHash = this.v.baseHash } = {}) {
    if (this.error) { toast('批注文件格式有误，为免覆盖它，暂时不能修改批注', { error: true, ms: 5000 }); return null; }
    if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，这个版本只能查看', { error: true, ms: 5000 }); return null; }
    let needConfirm = false;
    if (this.storage === 'inline' && !this.inlineConfirmed) {
      const c = await this.confirmInlineWrite();
      if (c === 'cancel') return null;
      if (c === 'confirm') needConfirm = true;
    }
    const run = async () => {
      if (this.error) { toast('批注文件格式有误，为免覆盖它，暂时不能修改批注', { error: true, ms: 5000 }); return null; }
      if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，这个版本只能查看', { error: true, ms: 5000 }); return null; }
      const path = this.path;
      const my = ++this.reqSeq;
      // 原文模式且编辑器有未保存修改：把批注改动作用在内存草稿上，随 Ctrl+S 一起落盘，避免冲突和强制保存
      if (this.storage === 'inline' && this.v.dirty) {
        try {
          if (needConfirm) {
            await invoke('comments_set_file_storage', { path, mode: null, confirmed: true });
            this.inlineConfirmed = true;
          }
          const ed = await this.v.ensureEditor();
          if (!ed || this.v.disposed) return null;
          let r;
          for (let attempt = 0; attempt < 3; attempt++) {
            const version = ed.version;
            r = await invoke('comments_inline_draft', { text: ed.text(), ops, restoreAnchor });
            if (ed.version === version) break;
            r = null;
          }
          if (!r) throw new Error('草稿正在变化，请保留当前输入并重试');
          if (path === this.path && !this.v.disposed) {
            this.accepted = my;
            if (r.changed) ed.replaceText(r.text, { history: true });
            this.hash = null;
            this.list = r.comments || [];
            if (this.active && !this.byId(this.active)) this.active = null;
            this.relocate();
          }
          if (r.missing && r.missing.length && !quiet) toast('这条批注已经被删除了（可能是别人或 AI 删的）');
          return r;
        } catch (e) {
          log('error', `修改原文批注草稿失败：${e}`);
          toast(`批注没有修改：${e}`, { error: true, ms: 6000 });
          return null;
        }
      }
      try {
        const s = await invoke('comments_apply', {
          path,
          ops,
          expectHash: this.storage === 'inline' ? baseHash : null,
          confirmInline: needConfirm ? true : null,
          encoding: this.v.tab.encoding || null,
        });
        if (path === this.path && !this.v.disposed && my > this.accepted) {
          this.accepted = my;
          if (s.doc) this.v.syncInlineDoc(s.doc);
          this.setSnapshot(s);
        }
        if (s.missing && s.missing.length && !quiet) toast('这条批注已经被删除了（可能是别人或 AI 删的）');
        return s;
      } catch (e) {
        log('error', `修改批注失败：${e}`);
        toast(`批注没有保存：${e}`, { error: true, ms: 6000 });
        this.load({ detectRemoved: true });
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
    if (!this.list.length && !this.history.length && !this.rail.drafting()) { if (this.rail.on) this.rail.update(); return; }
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
      const inline = this.storage === 'inline';
      for (const c of this.list) {
        if (c.scope === 'document') continue;
        let r = null;
        try { r = locate(idx, c, { inline }); } catch (e) { log('error', `定位批注 ${c.id} 失败：${e}`); }
        if (!r) continue;
        if (r.a != null) r.range = idx.range(r.a, r.b);
        if (c.scope === 'element' && r.el) r.target = this.rail.elementTarget(c, r);
        if (!r.missing) this.loc.set(c.id, r);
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
  async add({ scope, kind = 'comment', priority = null, body = '', anchor = null, replace = null, baseHash = this.v.baseHash }) {
    const at = nowIso();
    const c = {
      id: newId('c_'), kind, priority: priority || null, status: 'open', scope, anchor: scope === 'document' ? null : anchor,
      suggestion: kind === 'suggestion' ? { replace: replace ?? '' } : null, resolution: null,
      thread: [{ id: newId('m_'), author: human(), at, body: String(body || '') }],
      createdAt: at, updatedAt: at,
    };
    const s = await this.apply([{ op: 'upsert', comment: c }], { baseHash });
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
  async resolve(id, note = '', { undo = true, at = nowIso() } = {}) {
    const c = this.byId(id);
    if (!c || c.status === 'resolved') return false;
    const res = { by: human(), at };
    if (note) res.note = note;
    const s = await this.patch(id, { status: 'resolved', resolution: res });
    if (!s || (s.missing && s.missing.includes(id))) return false;
    if (this.active === id && ui.status === 'open') this.active = null;
    if (undo) {
      this.pushUndo('解决', async () => {
        const cur = this.byId(id);
        if (!this.error && !this.readonly && (!cur || cur.status !== 'resolved')) return 'quiet';
        return this.reopen(id);
      }, '已解决');
    }
    return true;
  }

  async reopen(id) {
    if (this.error || this.readonly) return !!(await this.patch(id, { status: 'open', resolution: null }));
    const c = this.byId(id);
    if (!c || c.status !== 'resolved') return false;
    const s = await this.patch(id, { status: 'open', resolution: null });
    if (s) this.forgetApplied(id);
    return !!s;
  }

  forgetApplied(id) {
    this.applied.get(id)?.mark.release();
    this.applied.delete(id);
  }

  clearApplied() {
    for (const entry of this.applied.values()) entry.mark.release();
    this.applied.clear();
  }

  appliedSnapshot() {
    return Array.from(this.applied, ([id, entry]) => ({ id, ...entry, mark: { ...entry.mark } }));
  }

  mergeReopens(keeps, snapshot) {
    const ops = [];
    for (const { id, at, mark, replacement } of snapshot) {
      if (!keeps(mark, replacement)) ops.push({ op: 'reopenApplied', id, resolvedAt: at, at: nowIso() });
    }
    return ops;
  }

  async syncReopens() {
    if (!this.pendingReopen.length) return true;
    const snapshot = this.pendingReopen.slice();
    if (!(await this.apply(snapshot, { quiet: true }))) {
      this.v.hooks.dirty(this.v);
      toast('正文已保存，批注待同步。恢复可写后请再次保存。', { error: true, ms: 5000 });
      return false;
    }
    this.pendingReopen = this.pendingReopen.filter((op) => !snapshot.includes(op));
    this.v.hooks.dirty(this.v);
    return true;
  }

  /** 放弃未保存的文档修改时，把本轮尚未落盘的“已应用修改建议”重新打开 */
  async discardApplied() {
    if (!this.applied.size) return;
    await this.busy;
    const ops = [];
    const at = nowIso();
    for (const [id, { at: resAt }] of this.applied) {
      const c = this.byId(id);
      if (c && c.status === 'resolved' && c.resolution && c.resolution.at === resAt) {
        ops.push({ op: 'reopenApplied', id, resolvedAt: resAt, at });
      }
    }
    this.clearApplied();
    if (ops.length) await this.apply(ops, { quiet: true });
  }

  /** 删除（从批注文件里移除）；会话内可以撤销（用锁内实际删除的最新版本恢复） */
  async remove(id) {
    const c = this.byId(id);
    if (!c) return false;
    const s = await this.apply([{ op: 'delete', id }]);
    if (!s) return false;
    if (this.active === id) this.active = null;
    const removed = s.deleted || [];
    if (removed.length) this.pushUndo('删除', () => this.restore(removed), '已删除批注');
    this.rail.update();
    return removed.length > 0;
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
    this.pushUndo('全部解决', async () => !!(await this.apply(ids.map((id) => ({ op: 'patch', id, set: { status: 'open', resolution: null }, at: nowIso() })))), `已解决 ${ids.length} 条批注`);
    return ids.length;
  }

  /** 删除所有已解决的批注：锁内复查状态仍为 resolved 才删，用实际删除的最新版本作为撤销依据 */
  async deleteResolved() {
    const done = this.list.filter((c) => c.status === 'resolved');
    if (!done.length) return 0;
    const s = await this.apply(done.map((c) => ({ op: 'delete', id: c.id, ifStatus: 'resolved' })));
    if (!s) return 0;
    const removed = s.deleted || [];
    if (!removed.length) {
      toast('没有可删除的已解决批注（可能已被重新打开或删除）', { ms: 3000 });
      return 0;
    }
    this.pushUndo('删除已解决的批注', () => this.restore(removed), `已删除 ${removed.length} 条已解决的批注`);
    return removed.length;
  }

  // ---------- 会话内撤销（Ctrl+Z） ----------
  pushUndo(label, run, msg, dispose = null) {
    const entry = { label, run, dispose, running: false };
    this.undoStack.push(entry);
    if (this.undoStack.length > 50) {
      const drop = this.undoStack.shift();
      if (drop && drop.dispose) drop.dispose();
    }
    if (msg) toast(msg, { action: { label: '撤销', run: () => this.undo(entry) } });
  }

  clearHistory() {
    this.undoStack.splice(0).forEach((entry) => entry.dispose?.());
    this.clearApplied();
  }

  canUndo() { return this.undoStack.length > 0; }

  /** 撤销最近一次（或指定的）批注操作；写入失败时保留记录，恢复可写后仍可重试 */
  async undo(entry) {
    const i = entry ? this.undoStack.indexOf(entry) : this.undoStack.length - 1;
    if (i < 0) return false;
    const e = this.undoStack[i];
    if (e.running) return false;
    e.running = true;
    let ok;
    try { ok = await e.run(); } finally { e.running = false; }
    if (!ok) return false;
    const j = this.undoStack.indexOf(e);
    if (j >= 0) this.undoStack.splice(j, 1);
    if (ok !== 'quiet') toast(`已撤销：${e.label}`, { ms: 1600 });
    return true;
  }

  // ---------- 修改建议（F4-04） ----------
  /** 应用修改建议：旁路模式先提交旁路解决再改源码；原文模式在同一编辑器草稿里替换文字并标记已解决（进入未保存状态，不自动落盘，可撤销） */
  async applySuggestion(id) {
    const c = this.byId(id);
    const v = this.v;
    if (!c || c.kind !== 'suggestion' || !c.suggestion || c.status === 'resolved') return false;
    if (!v.data || v.data.readonly) { toast('这种文件只能查看，不能应用修改建议'); return false; }
    if (this.error) { toast('批注文件格式有误，为免覆盖它，暂时不能修改批注', { error: true, ms: 5000 }); return false; }
    if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，这个版本只能查看', { error: true, ms: 5000 }); return false; }
    if (v.wikiReady) await v.wikiReady;
    const ed = await v.ensureEditor();
    if (!ed || v.disposed) return false;
    if (v.stale || v.editTimer || v.refreshSoon.pending()) v.update();
    if (v.wikiReady) await v.wikiReady;
    if (this.relocRaf || this.idxSeq !== v.renderSeq) this.relocate();
    const r = this.loc.get(id);
    if (!r || (r.a == null && !r.chartSource)) { toast('找不到这条建议对应的原文，无法自动应用。可以在源码里手动修改', { error: true, ms: 5000 }); return false; }
    const idx = this.index();
    const chart = r.chartSource;
    const quote = chart ? c.anchor.quote : idx.text.slice(r.a, r.b);
    // 旧批注没有来源标记。若原定位行含嵌入，不能凭重新匹配到的同名文字写回。
    const original = c.anchor;
    const legacyMixed = original?.embedded == null && original?.line &&
      [...v.content.querySelectorAll('[data-wiki-embed]')].some(node => {
        const block = node.closest('[data-line]');
        if (!block) return false;
        const line = Number(block.dataset.line) + 1;
        const end = Number(block.dataset.lineEnd) || line;
        return line <= (original.endLine || original.line) && end >= original.line;
      });
    if (original?.embedded || legacyMixed || touchesEmbed(v.content, r.range)) {
      toast('建议涉及嵌入内容，请打开原笔记核对并修改', { error: true });
      return false;
    }
    if (!chart && c.thread?.[0]?.author?.client && (r.exact === false || c.anchor?.quote !== quote)) {
      toast('建议原文已变化，请重新选择目标文字后应用', { error: true }); return false;
    }
    let span;
    if (chart) {
      const body = chart.code.replace(/\n$/, '');
      const offset = body.indexOf(quote);
      const fence = parseMarkdown(ed.text()).find(t => t.type === 'fence' && t.map[0] === chart.line);
      if (!fence || chartKind(fence.info) !== chart.el.dataset.chart || fence.map[1] !== chart.end || fence.content !== chart.code) {
        toast('图表源码已变化，请重新核对建议', { error: true }); return false;
      }
      const start = ed.doc.line(Math.min(chart.line + 2, ed.doc.lines)).from;
      const end = ed.doc.line(Math.min(chart.end - 1, ed.doc.lines)).to;
      if (offset < 0 || body.indexOf(quote, offset + 1) >= 0 || ed.doc.sliceString(start, end) !== body) {
        toast('旧图表建议的位置有歧义，请在源码中核对', { error: true }); return false;
      }
      span = { from: start + offset, to: start + offset + quote.length };
    } else {
      const s = idx.lineAt(r.a), e = idx.lineAt(Math.max(r.a, r.b - 1));
      span = sourceSpan(ed.text(), s?.line ?? 0, e?.end ?? (s?.line ?? 0) + 1, quote);
    }
    if (span.error) { toast(`无法自动应用：${span.error}。可以在源码里手动修改`, { error: true, ms: 6000 }); return false; }
    const insert = String(c.suggestion.replace ?? '').replace(/\r\n?/g, '\n');
    if (this.storage === 'sidecar' && c.thread?.[0]?.author?.client && c.anchor?.line) {
      const currentLine = ed.doc.lineAt(span.from).number;
      if (currentLine < c.anchor.line || currentLine > (c.anchor.endLine || c.anchor.line)) {
        toast('建议位置已变化，请重新指定位置后再应用', { error: true }); return false;
      }
    }
    const old = ed.text().slice(span.from, span.to);
    const ver0 = ed.version;
    const at = nowIso();
    // 原文模式：在编辑器草稿中合并“正文替换 + 注释标记 resolved”，单步可撤销、不自动落盘、放弃修改不留残留
    if (this.storage === 'inline') {
      let needConfirm = false;
      if (!this.inlineConfirmed) {
        const cf = await this.confirmInlineWrite();
        if (cf === 'cancel') return false;
        if (cf === 'confirm') needConfirm = true;
      }
      if (this.storage === 'inline') {
        const src0 = ed.text();
        if (v.disposed || v.editor !== ed || ed.version !== ver0 || src0.slice(span.from, span.to) !== old) {
          toast('正文在应用期间发生了变化，请重试', { error: true, ms: 4000 });
          return false;
        }
        const src1 = src0.slice(0, span.from) + insert + src0.slice(span.to);
        let draft;
        try {
          if (needConfirm) {
            await invoke('comments_set_file_storage', { path: this.path, mode: null, confirmed: true });
            this.inlineConfirmed = true;
          }
          draft = await invoke('comments_inline_draft', {
            text: src1,
            ops: [{ op: 'patch', id, set: { status: 'resolved', resolution: { by: human(), at, note: '已应用修改建议' } }, at }],
          });
        } catch (err) {
          toast(`应用修改建议失败：${err}`, { error: true, ms: 5000 });
          return false;
        }
        if (v.disposed || v.editor !== ed || ed.version !== ver0) {
          toast('正文在应用期间发生了变化，请重试', { error: true, ms: 4000 });
          return false;
        }
        ed.replaceText(draft.text, { history: true });
        const verAfter = ed.version;
        const shift = draft.text.length - src1.length;
        const mark = ed.trackRange(Math.max(0, span.from + shift), Math.max(0, span.from + shift + insert.length));
        this.hash = null;
        this.list = draft.comments || [];
        if (this.active === id && ui.status === 'open') this.active = null;
        this.relocate();
        this.pushUndo('应用修改建议', async () => {
          if (v.editor === ed && ed.version === verAfter && ed.canUndo()) {
            ed.undo();
            mark.release();
            if (v.dirty) await this.syncLiveDraft();
            else await this.load({ detectRemoved: true });
            return true;
          }
          const cur = this.byId(id);
          if (cur && cur.status === 'resolved') {
            if (!(await this.reopen(id))) return false;
          }
          if (v.editor === ed && !mark.touched && mark.to - mark.from === insert.length && ed.text().slice(mark.from, mark.to) === insert) {
            ed.applyChange(mark.from, mark.to, old);
            mark.release();
            return true;
          }
          mark.release();
          toast('原文在应用之后又改过，文字没有恢复', { ms: 4000 });
          return 'quiet';
        }, '已应用修改建议（文档未保存）', () => mark.release());
        return true;
      }
    }
    const ok = await this.resolve(id, '已应用修改建议', { undo: false, at });
    if (!ok) return false;
    if (v.disposed || v.editor !== ed || ed.version !== ver0 || ed.text().slice(span.from, span.to) !== old || !ed.applyChange(span.from, span.to, insert)) {
      if (!v.disposed) await this.reopen(id);
      toast('正文在应用期间发生了变化，请重试', { error: true, ms: 4000 });
      return false;
    }
    const mark = ed.trackRange(span.from, span.from + insert.length);
    this.forgetApplied(id);
    this.applied.set(id, { at, mark: ed.trackRange(span.from, span.from + insert.length), replacement: insert });
    this.pushUndo('应用修改建议', async () => {
      const cur = this.byId(id);
      if (this.error || this.readonly || (cur && cur.status === 'resolved')) {
        if (!(await this.reopen(id))) return false;
      } else {
        this.forgetApplied(id);
      }
      if (v.editor === ed && !mark.touched && mark.to - mark.from === insert.length && ed.text().slice(mark.from, mark.to) === insert) {
        ed.applyChange(mark.from, mark.to, old);
        mark.release();
        return true;
      }
      mark.release();
      toast('原文在应用之后又改过，文字没有恢复', { ms: 4000 });
      return 'quiet';
    }, '已应用修改建议（文档未保存）', () => mark.release());
    return true;
  }

  // ---------- 存储模式切换与原文批注历史（PRD F4.3） ----------
  /** 切换单个文档的批注存储模式（sidecar ⇄ inline），自动迁移已有批注 */
  async switchStorage(target) {
    const v = this.v;
    if (!v.data || v.disposed) return false;
    if (target === 'inline' && !this.canInline) {
      toast('只有可编辑的 Markdown 文件支持原文模式（HTML 注释）', { error: true, ms: 4000 });
      return false;
    }
    if (this.error) { toast(`批注无法读取：${this.error}`, { error: true, ms: 5000 }); return false; }
    if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，不能切换存储模式', { error: true, ms: 5000 }); return false; }
    if (this.storage === target && this.storageExplicit) {
      toast(target === 'inline' ? '当前文档已使用原文模式（HTML 注释）' : '当前文档已使用旁路文件模式（.postil）', { ms: 1800 });
      return true;
    }
    if (v.dirty) {
      const r = await choose({
        kind: 'storage-save',
        title: '切换存储模式前需要先保存文档',
        message: `“${basename(this.path)}”有未保存的修改。保存后再切换批注存储模式，才能保证迁移位置准确。`,
        buttons: [{ id: 'save', label: '保存并切换', primary: true }, { id: 'cancel', label: '取消' }],
        cancel: 'cancel',
      });
      if (r !== 'save' || v.disposed) return false;
      if (!(await saveView(v)) || v.dirty) return false;
    }
    const name = basename(this.path);
    const n = this.list.length;
    if (target === 'inline') {
      const r = await choose({
        kind: 'storage-switch',
        title: '切换为原文模式（HTML 注释）？',
        message: n > 0
          ? `将把“${name}”的 ${n} 条旁路批注迁移为 <!-- @postil ... --> HTML 注释写入 Markdown 原文，随后删除原旁路文件。`
          : `“${name}”之后的批注将以 <!-- @postil ... --> HTML 注释直接写入 Markdown 原文，不在同目录创建 .postil 文件夹。`,
        detail: '原文件的编码、BOM、换行符及未改动行会逐字节保留；HTML 注释在 GitHub、Typora、阅读视图与导出中默认不可见。',
        buttons: [{ id: 'go', label: n > 0 ? '迁移并切换' : '确认切换', primary: true }, { id: 'cancel', label: '取消' }],
        cancel: 'cancel',
      });
      if (r !== 'go' || v.disposed) return false;
    } else if (this.storage === 'inline' || n > 0) {
      const r = await choose({
        kind: 'storage-switch',
        title: '切换为旁路文件模式（.postil）？',
        message: n > 0
          ? `将把“${name}”中的 ${n} 条原文批注注释迁移到 .postil 旁路文件，并从 Markdown 原文中移除这些 HTML 注释。`
          : `“${name}”之后的批注将保存在同目录的 .postil 旁路文件中，不再改动 Markdown 原文。`,
        detail: '原文件的编码、BOM、换行符及未改动行会逐字节保留。',
        buttons: [{ id: 'go', label: n > 0 ? '迁移并切换' : '确认切换', primary: true }, { id: 'cancel', label: '取消' }],
        cancel: 'cancel',
      });
      if (r !== 'go' || v.disposed) return false;
    }
    const locs = target === 'inline' ? this.aiLocs() : {};
    const run = async () => {
      const path = this.path;
      const my = ++this.reqSeq;
      try {
        const res = await invoke('comments_switch_storage', { path, mode: target, locs, encoding: v.tab.encoding || null });
        if (path === this.path && !v.disposed) {
          this.accepted = my;
          if (res.doc) v.syncInlineDoc(res.doc);
          this.clearHistory();
          this.setSnapshot(res.snapshot);
        }
        const modeLabel = target === 'inline' ? '原文模式（HTML 注释）' : '旁路文件模式（.postil）';
        toast(res.migrated ? `已切换为${modeLabel}，迁移了 ${res.migrated} 条批注` : `已切换为${modeLabel}`, { ms: 2800 });
        return true;
      } catch (e) {
        log('error', `切换批注存储模式失败：${e}`);
        toast(`切换存储模式失败：${e}`, { error: true, ms: 6000 });
        this.load({ detectRemoved: true });
        return false;
      }
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => {});
    return p;
  }

  /** 从本地历史恢复一条被 AI/外部删掉的原文批注 */
  async restoreHistory(id) {
    const v = this.v;
    if (!v.data || v.disposed) return false;
    const entry = this.history.find((h) => h.id === id);
    if (!entry) return false;
    if (this.storage === 'inline' && v.dirty) {
      const c = { ...entry.comment, updatedAt: nowIso() };
      const s = await this.apply([{ op: 'upsert', comment: c }], { restoreAnchor: true });
      if (!s) return false;
      // 草稿保存成功后由磁盘快照清除已恢复的历史。
      this.activate(c.id, { scroll: true });
      toast('已恢复批注到当前草稿（文档未保存）', { ms: 2400 });
      return true;
    }
    if (this.storage === 'inline' && !this.inlineConfirmed) {
      const choice = await this.confirmInlineWrite();
      if (choice === 'cancel') return false;
      if (choice === 'confirm') {
        await invoke('comments_set_file_storage', { path: this.path, mode: null, confirmed: true });
        this.inlineConfirmed = true;
      }
    }
    const run = async () => {
      const path = this.path;
      const my = ++this.reqSeq;
      try {
        const res = await invoke('comments_history_restore', { path, id, encoding: v.tab.encoding || null });
        if (path === this.path && !v.disposed) {
          this.accepted = my;
          if (res.doc) v.syncInlineDoc(res.doc);
          this.setSnapshot(res);
          this.activate(id, { scroll: true });
        }
        toast('已将批注恢复到文档', { ms: 2200 });
        return true;
      } catch (e) {
        log('error', `恢复历史批注失败：${e}`);
        toast(`恢复失败：${e}`, { error: true, ms: 5000 });
        return false;
      }
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => {});
    return p;
  }

  /** 清除单条（传 id）或全部（不传 id）原文批注历史记录 */
  async dismissHistory(id = null, { quiet = false } = {}) {
    const path = this.path;
    if (!path || this.v.disposed) return false;
    try {
      const h = await invoke('comments_history_dismiss', { path, id: id || null });
      if (path === this.path && !this.v.disposed) {
        this.history = h || [];
        this.historySig = JSON.stringify(this.history);
        this.afterChange();
      }
      if (!quiet) toast(id ? '已清除这条历史记录' : '已清空原文批注历史', { ms: 1600 });
      return true;
    } catch (e) {
      toast(`清除历史失败：${e}`, { error: true, ms: 4000 });
      return false;
    }
  }

  /** 打开“已处理的原文批注历史”对话框（查看并支持单条恢复或清除） */
  async openHistory() {
    if (!this.history.length) {
      toast('当前文档没有已移除的原文批注历史');
      return;
    }
    const wrap = el('div', 'ih-wrap');
    const lead = el('p', 'ih-lead', {
      text: '以下原文批注在 AI 或外部工具修改文档时被删掉，Postil 已将其视为“已处理”并保存在本机历史里，可随时查看或恢复到文档。',
    });
    const listEl = el('div', 'ih-list');
    const renderItems = () => {
      listEl.replaceChildren();
      if (!this.history.length) {
        listEl.append(el('div', 'ih-empty', { text: '历史记录已清空。' }));
        return;
      }
      for (const h of this.history) {
        const c = h.comment || {};
        const first = c.thread && c.thread[0];
        const item = el('div', 'ih-item', { 'data-id': h.id });
        const head = el('div', 'ih-head');
        const kindLabel = KINDS[c.kind] || '评论';
        head.append(el('span', `ih-kind k-${c.kind || 'comment'}`, { text: kindLabel }));
        if (c.priority && PRIORITIES[c.priority]) head.append(el('span', `ih-prio p-${c.priority}`, { text: PRIORITIES[c.priority] }));
        if (first && first.author && first.author.name) head.append(el('span', 'ih-author', { text: first.author.name }));
        head.append(el('span', 'ih-time', { text: `移除于 ${fmtHistTime(h.removedAt)}` }));
        item.append(head);
        if (c.anchor && c.anchor.quote) item.append(el('div', 'ih-quote', { text: c.anchor.quote }));
        if (first && first.body) item.append(el('div', 'ih-body', { text: first.body }));
        if (c.thread && c.thread.length > 1) {
          const replies = el('div', 'ih-replies');
          for (const m of c.thread.slice(1)) {
            const who = (m.author && m.author.name) || '外部';
            replies.append(el('div', 'ih-reply', { text: `${who}：${m.body || ''}` }));
          }
          item.append(replies);
        }
        const acts = el('div', 'ih-acts');
        const btnRestore = el('button', 'cmt-btn primary', { type: 'button', 'data-hist-act': 'restore', 'data-id': h.id, text: '恢复到文档' });
        const btnDismiss = el('button', 'cmt-btn', { type: 'button', 'data-hist-act': 'dismiss', 'data-id': h.id, text: '清除' });
        acts.append(btnRestore, btnDismiss);
        item.append(acts);
        listEl.append(item);
      }
    };
    renderItems();
    listEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-hist-act]');
      if (!btn || btn.disabled) return;
      const hid = btn.dataset.id;
      btn.disabled = true;
      if (btn.dataset.histAct === 'restore') {
        // 首次写原文还会弹确认框，先关闭历史框，让确认框可以立即显示。
        if (this.storage === 'inline' && !this.inlineConfirmed) answerDialog('ok');
        await this.restoreHistory(hid);
      }
      else if (btn.dataset.histAct === 'dismiss') await this.dismissHistory(hid);
      renderItems();
    });
    wrap.append(lead, listEl);
    const r = await ask({
      kind: 'inline-history',
      title: `已处理的原文批注历史（${basename(this.path)}）`,
      wide: true,
      body: wrap,
      buttons: [
        { id: 'clear', label: '清空全部', danger: true },
        { id: 'ok', label: '关闭', primary: true },
      ],
      cancel: 'ok',
    });
    if (r.id === 'clear' && this.history.length) await this.dismissHistory(null);
  }

  // ---------- 交给 AI（F5.1 ① 复制为提示词、② 审阅文件） ----------
  /**
   * 每条待处理批注现在的位置：源码行号（从 1 开始）、所属标题、原文（能对回源码时取源码，AI 可以直接搜到）、对象、
   * 原文是否变了 / 找不到了。Rust 据此生成提示词和审阅文件；大文档没渲染时不给，Rust 按锚点在磁盘上的文本里找
   */
  aiLocs() {
    const v = this.v;
    const out = {};
    if (!v.data || v.gated || v.error) return out;
    // 阅读视图要和现在的文字一致：刚输入过还在等刷新、只看源码时大文档没刷新的，先刷新；重新定位也不等下一帧
    if (v.stale || v.editTimer || v.refreshSoon.pending()) v.update();
    if (v.gated || !v.content.firstChild) return out;
    if (this.relocRaf || this.idxSeq !== v.renderSeq) this.relocate();
    const idx = this.index();
    const src = v.text();
    const lines = src.split('\n');
    for (const c of this.list) {
      if (c.status === 'resolved' || c.scope === 'document') continue;
      const r = this.loc.get(c.id);
      if (!r) { out[c.id] = { lost: true }; continue; }
      const changed = r.exact === false;
      if (r.a != null) {
        const shown = idx.text.slice(r.a, r.b);
        let quote = shown;
        const s = idx.lineAt(r.a), e = idx.lineAt(Math.max(r.a, r.b - 1));
        if (s && e) {
          const span = sourceSpan(src, s.line, e.end, shown);
          if (!span.error && span.to > span.from) quote = src.slice(span.from, span.to);
        }
        out[c.id] = { ...rangeWhere(idx, r.a, r.b, lines), quote, changed };
        continue;
      }
      if (!r.el) continue;
      // 尚未绘制的近邻图没有通过元素核对。让磁盘定位器核实当前源码。
      if (c.scope === 'element' && r.how === 'block' && r.el.matches('.mermaid-block') && !r.target) continue;
      const w = blockWhere(idx, r.el);
      const loc = { ...w, changed };
      const el = c.anchor && c.anchor.element;
      if (c.scope === 'element') {
        loc.target = targetLabel(c);
        const t = r.target && r.target.isConnected ? r.target : this.rail.elementTarget(c, { ...r });
        if (t && t.matches('td, th')) {
          // 表格的每一行在源码里是一行：表头在第一行，分隔行之后每行一行
          const tr = t.closest('tr');
          const own = tr && tr.getAttribute('data-line');
          const row = tr ? tr.rowIndex : el && el.row;
          const ln = own != null ? Number(own) + 1 : w.line != null && row != null ? w.line + (row === 0 ? 0 : row + 1) : null;
          if (ln) { loc.line = ln; loc.endLine = ln; }
          loc.quote = norm(t.textContent);
          // 对象按现在的单元格说：单元格挪了行列，不能再用批注时记的
          if (tr) loc.target = targetLabel({ anchor: { element: { type: 'table-cell', row: tr.rowIndex, col: t.cellIndex } } });
        } else if (el && el.type === 'mermaid-node' && w.line) {
          const k = lineOfId(lines, w.line - 1, w.endLine || w.line, el.id);
          if (k != null) { loc.line = k + 1; loc.endLine = k + 1; }
        }
      } else if (c.scope === 'block') {
        loc.target = blockKind(r.el);
        if (!r.el.matches('.mermaid-block')) {
          const t = norm(textOf(idx, r.el));
          loc.quote = t.length > 100 ? t.slice(0, 100) + '…' : t;
        }
      } else {
        // 文字批注的原文找不到了，只定位到所在的块：位置用块的，原文用批注时的
        loc.changed = true;
      }
      out[c.id] = loc;
    }
    return out;
  }

  /** 交给 AI 之前：文档有未保存的修改时先问（AI 读的是磁盘上的文件，行号和原文要对得上） */
  async readyForAi(what) {
    const v = this.v;
    if (!v.dirty) return true;
    const r = await choose({
      title: '文档有未保存的修改',
      message: `AI 读的是磁盘上的“${basename(this.path)}”。先保存，${what}里的行号和原文才和 AI 看到的一致。`,
      buttons: [{ id: 'save', label: '保存后继续', primary: true }, { id: 'go', label: '不保存，继续' }, { id: 'cancel', label: '取消' }],
      cancel: 'cancel',
    });
    if (r === 'cancel' || v.disposed) return false;
    if (r === 'save') return !!(await saveView(v)) && !v.dirty;
    return true;
  }

  canHandOff() {
    if (!this.v.data) return false;
    if (this.error) { toast(`批注文件无法读取：${this.error}`, { error: true, ms: 5000 }); return false; }
    if (!this.list.some((c) => c.status !== 'resolved')) { toast('没有待处理的批注'); return false; }
    return true;
  }

  /** 复制为提示词（Ctrl+Shift+C）：待处理的批注按优先级整理成修改意见清单，复制到剪贴板 */
  async copyPrompt() {
    if (!this.canHandOff() || !(await this.readyForAi('提示词'))) return null;
    let r;
    try {
      r = await invoke('review_prompt', { path: this.path, locs: this.aiLocs() });
    } catch (e) {
      toast(`生成提示词失败：${e}`, { error: true, ms: 5000 });
      return null;
    }
    if (!r.count) { toast('没有待处理的批注'); return r; }
    try {
      await writeClip(r.text);
    } catch (e) {
      log('error', `复制提示词失败：${e}`);
      toast('复制到剪贴板失败，请再试一次', { error: true });
      return null;
    }
    if (r.templateError) toast(`提示词模板有误，这次用了默认模板：${r.templateError}`, { error: true, ms: 7000 });
    else toast(`已复制提示词（${r.count} 条批注），粘贴给 AI 即可`, { ms: 3000 });
    return r;
  }

  /** 生成审阅文件 <文件名>.review.md：已有的先把 AI 的进度同步回来，再按现在待处理的批注更新 */
  async writeReview({ force = false, asked = false } = {}) {
    if (isReviewPath(this.path)) { toast('这是审阅文件本身，不能再为它生成审阅文件'); return null; }
    if (this.readonly) { toast('批注文件是更新版本的 Postil 写的，这个版本只能查看', { error: true, ms: 5000 }); return null; }
    if (!this.canHandOff() || (!asked && !(await this.readyForAi('审阅文件')))) return null;
    let w;
    try {
      w = await invoke('review_write', { path: this.path, locs: this.aiLocs(), force });
    } catch (e) {
      toast(`生成审阅文件失败：${e}`, { error: true, ms: 6000 });
      return null;
    }
    if (w.status === 'foreign') {
      const r = await choose({
        title: '同名文件已经存在',
        message: `“${basename(w.path)}”不是这个版本的 Postil 能更新的审阅文件（可能不是 Postil 生成的，或由更新版本生成）。覆盖它吗？`,
        buttons: [{ id: 'overwrite', label: '覆盖', danger: true }, { id: 'cancel', label: '取消', primary: true }],
        cancel: 'cancel',
      });
      return r === 'overwrite' ? this.writeReview({ force: true, asked: true }) : null;
    }
    if (w.status === 'empty') { toast('没有待处理的批注了（AI 可能已经处理完）'); this.load(); return w; }
    const name = basename(w.path);
    const done = w.synced && w.synced.resolved ? `，先同步了 AI 已处理的 ${w.synced.resolved} 条` : '';
    toast(`已生成 ${name}（${w.count} 条${done}）。对 AI 说“按 ${name} 修改”`, {
      ms: 8000,
      action: { label: '复制这句话', run: () => writeClip(handOffLine(w.path, this.path)).then(() => toast('已复制', { ms: 1200 }), () => toast('复制失败', { error: true })) },
    });
    return w;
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

  /** 另存为之后：旁路模式复制批注到新文件；原文模式批注已随正文保存，登记新路径为原文模式 */
  async renamed(from, mergedReopens = []) {
    const applied = new Map(this.applied);
    this.clearApplied();
    if (this.storage === 'inline') {
      await invoke('comments_renamed_inline', { path: this.path }).catch((e) => log('error', `登记原文批注路径失败：${e}`));
      this.hash = null;
      this.list = [];
      this.history = [];
      this.historySig = '[]';
      this.undoStack.splice(0).forEach((e) => e.dispose && e.dispose());
      await this.load({ detectRemoved: false });
      return;
    }
    if (from && this.list.length) {
      try {
        const n = await invoke('comments_copy', { from, to: this.path });
        if (n && mergedReopens.length) this.pendingReopen.push(...mergedReopens);
        if (n) toast(`已把 ${n} 条批注复制到新文件`, { ms: 2500 });
      } catch (e) {
        log('error', `复制批注失败：${e}`);
        toast(`复制批注失败：${e}`, { error: true, ms: 5000 });
      }
      if (applied.size) {
        const at = nowIso();
        const ops = [];
        for (const [id, { at: resAt }] of applied) {
          const c = this.byId(id);
          if (c && c.status === 'resolved' && c.resolution && c.resolution.at === resAt) {
            ops.push({ op: 'reopenApplied', id, resolvedAt: resAt, at });
          }
        }
        if (ops.length) await invoke('comments_apply', { path: from, ops }).catch((e) => log('error', `恢复原文件批注状态失败：${e}`));
      }
    }
    this.hash = null;
    this.list = [];
    this.undoStack.splice(0).forEach((e) => e.dispose && e.dispose());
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
    return {
      path: this.path, hash: this.hash, error: this.error, readonly: this.readonly, active: this.active,
      storage: this.storage, storageExplicit: this.storageExplicit, inlineConfirmed: this.inlineConfirmed,
      canInline: this.canInline, history: this.history,
      comments: out, counts: this.counts(), rail: this.rail.state(),
    };
  }

  hidden() { this.rail.hidden(); }
  shownAgain() { this.rail.update(); }

  dispose() {
    cancelAnimationFrame(this.relocRaf);
    this.undoStack.splice(0).forEach((e) => e.dispose && e.dispose());
    this.rail.dispose();
  }
}

function fmtHistTime(iso) {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(String(iso));
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}` : String(iso);
}
