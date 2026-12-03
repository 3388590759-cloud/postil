// 左侧栏的“文件”面板（F9-02）：工作区或当前文档所在文件夹的文件夹树。
// - 根：窗口有工作区时是工作区，否则是当前文档所在的文件夹（切到同一个根下面的其他文档时根不动，
//   切到根外面的文档才换）；当前文档不在工作区里时可以在工作区和它所在的文件夹之间切换
// - 只列子文件夹和受支持的文件（Rust tree_list），展开时才列下一层；切换标签时展开到当前文件并高亮
// - 新增或修改的文件有标记（只在内存里，按窗口）：
//   · 列出过、用户知道的版本（基线）之后修改时间或大小发生变化 → “改”
//   · 第一次见到的：在本窗口启动（或“全部标为已看”）之后创建的 → “新”，之后修改过的 → “改”，其余记为基线
//   · 在本窗口切到它的标签、正看着它、由本窗口保存的版本都算看过，标记清除；新出现的文件夹展开后不再标“新”
//   · 折叠着的文件夹里有标记，或者它在上次列出之后（且在起点之后）有增删改名（文件夹的修改时间变了）时，后面显示一个圆点
// - 侧栏开着、文件面板用过时，Rust 监视根和展开着的文件夹（tree_watch），有变化时（postil://tree-changed）
//   重新列出；切到这个面板、窗口回到前台、展开文件夹时也重新列出
// - 右键：打开、在新窗口中打开、设为工作区、在资源管理器中显示、复制路径、复制相对路径；根还有关闭工作区、全部折叠等
import { t as uiText } from './i18n.js';
import { shortcutHint } from './shortcuts.js';
import { invoke } from './ipc.js';
import { el, basename, dirname, pathKey, isUnder, relPath, toast } from './util.js';
import { showMenu } from './menu.js';
import { writeClip } from './comments.js';

const ICON = {
  folder: '<svg viewBox="0 0 24 24"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.3l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v7.8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  md: '<svg viewBox="0 0 24 24"><path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3.5V8h4.5M8.5 12.5h7M8.5 15.5h5"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3.5V8h4.5"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/></svg>',
};
const MD = /\.(md|markdown|mdown|mkd|mkdn|mdx)$/i;
const MARK_TEXT = { get new() { return uiText("filetree.new"); }, get mod() { return uiText("filetree.change"); } };
const MARK_TITLE = {
  get new() { return uiText("filetree.add-when-this-window-is-opened-cleaned"); },
  get mod() { return uiText("filetree.modified-modified-since-last-read-cleaned-after"); },
  get inner() { return uiText("filetree.there-are-new-or-modified-files"); },
};

/** 上一级文件夹；盘符根保留反斜杠（“D:” 是盘上的当前目录，不是根） */
export function parentDir(p) {
  const d = dirname(p);
  return /^[A-Za-z]:$/.test(d) ? d + '\\' : d;
}

/** 在资源管理器中显示；测试换成记录调用（useReveal），不弹出资源管理器 */
let revealImpl = null;
export function useReveal(fn) { revealImpl = fn || null; }

export class FileTree {
  /**
   * @param box 面板容器
   * @param o.getWorkspace () => 本窗口的工作区路径或 null
   * @param o.getActive    () => 当前标签的文件路径或 null
   * @param o.getOpen      () => 本窗口打开着的文件路径
   * @param o.openFile     (path) => 在本窗口打开（已经打开的切过去）
   * @param o.openWindow   (path) => 在新窗口中打开
   * @param o.setWorkspace (path | null) => Promise：设为工作区 / 关闭工作区
   * @param o.openFolder   () => 选择文件夹作为工作区
   * @param o.onMarks      (n) => 标记数变了（侧栏标签上的圆点）
   * @param o.afterOpen    () => 从树里打开了文件（浮层侧栏收起）
   */
  constructor(box, o) {
    this.box = box;
    this.o = o;
    /** 这个时刻之后创建、修改的、没见过的文件才标记 */
    this.since = Date.now();
    /** 文件夹键 → { path, entries, more, error } */
    this.cache = new Map();
    this.loading = new Map();
    this.again = new Set();
    this.expanded = new Set();
    /** 文件键 → 用户知道的版本的修改时间和字节数（文件夹为 null） */
    this.base = new Map();
    /** 键 → 'new' | 'mod' */
    this.marks = new Map();
    /** 文件夹键 → 最近一次列出它的时刻（之后它的修改时间变了，说明里面有增删改名） */
    this.listedAt = new Map();
    /** 当前文档不在工作区里时显示哪个：workspace | file */
    this.scope = 'workspace';
    this.root = null;
    /** 上一次完整同步完（列出并画好）的根；中途被新的同步打断时，新的同步据此知道还要重画 */
    this.syncedKey = undefined;
    /** 键盘焦点 / 最后点过的行 */
    this.sel = null;
    /** 上次展开到的当前文件（切换标签时展开到它） */
    this.lastActive = null;
    /** 上次记为看过的当前文件 */
    this.seenActive = null;
    /** 侧栏开着、文件面板用过：列出并监视 */
    this.active = false;
    this.started = false;
    this.wantScroll = false;
    this.limited = 0;
    this.watchSig = '';
    this.seq = 0;
    /** 画出来的行：[{ e, depth, parent }] */
    this.flat = [];
    this.badge = -1;

    this.head = el('div', 'ft-head');
    this.list = el('div', 'ft-list', { role: 'tree', 'aria-label': uiText("filetree.folder-tree"), tabindex: '0' });
    box.append(this.head, this.list);
    this.list.addEventListener('click', (e) => this.onClick(e));
    this.list.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const x = this.itemAt(e.target);
      if (x && !x.e.dir) { e.preventDefault(); this.o.openWindow(x.e.path); }
    });
    this.list.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    this.list.addEventListener('contextmenu', (e) => this.onMenu(e));
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.head.addEventListener('click', (e) => this.onHead(e));
    this.head.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.root) this.rootMenu({ x: e.clientX, y: e.clientY });
    });
    // 本窗口保存的版本不算外部修改
    window.addEventListener('postil:saved', (e) => this.ownSave(e.detail || {}));
  }

  // ---------- 根、开关 ----------
  computeRoot() {
    const ws = this.o.getWorkspace();
    const ap = this.o.getActive();
    const fdir = ap ? parentDir(ap) : '';
    let kind = null;
    if (ws && (!fdir || isUnder(ap, ws) || this.scope === 'workspace')) kind = 'workspace';
    else if (fdir) kind = 'file';
    if (!kind) return null;
    // 没有工作区时：当前文档还在原来的根下面（例如从树里点开了子文件夹里的文件），根不动
    const cur = this.root;
    if (kind === 'file' && cur && cur.kind === 'file' && isUnder(ap, cur.path)) return cur;
    const path = kind === 'workspace' ? ws : fdir;
    return { kind, path, key: pathKey(path) };
  }

  /** 侧栏开关、切换面板时调用：侧栏显示着、文件面板用过时列出并监视（切到别的面板也继续，标签上的圆点跟着更新） */
  setActive(sidebarShown, filesShown) {
    if (filesShown) this.started = true;
    const on = !!sidebarShown && this.started;
    if (on === this.active) {
      if (filesShown) this.scrollPending();
      return;
    }
    this.active = on;
    if (on) this.sync({ refresh: true });
    else { this.seq++; this.watch(); }
  }

  /** 当前标签变了（或者它换了文件）：看过的清掉标记；树开着时换根、展开到它 */
  activeChanged() {
    const ap = this.o.getActive();
    const ak = ap ? pathKey(ap) : null;
    if (ak && (ak !== this.seenActive || !this.base.has(ak))) {
      const doc = this.o.getActiveData?.();
      const version = doc && pathKey(doc.path) === ak ? doc : this.entryOf(ak);
      if (version) this.know(ak, version);
    }
    this.seenActive = ak;
    // 树没显示时不动：再显示时（lastActive 没跟着变）展开到当前文件
    if (this.active) this.sync();
  }

  /** 工作区变了 */
  workspaceChanged() {
    this.scope = 'workspace';
    if (this.active) this.sync({ reveal: true });
  }

  /** 重新确定根，列出并画出来；refresh：已经列出过的也重新列出；reveal：展开到当前文件 */
  async sync({ refresh = false, reveal = false } = {}) {
    if (!this.active) return;
    const seq = ++this.seq;
    const r = this.computeRoot();
    const changed = (r?.key ?? null) !== this.syncedKey;
    const kindChanged = r?.kind !== this.syncedKind;
    const ak = pathKey(this.o.getActive()) || null;
    const target = JSON.stringify([r?.key, r?.kind, ak]);
    if (reveal) this.pendingReveal = target;
    this.root = r;
    if (!r) {
      this.syncedKey = null;
      this.syncedKind = null;
      this.pendingReveal = null;
      this.render();
      this.watch();
      return;
    }
    if (changed || refresh) {
      if (changed) this.render();
      await Promise.all(this.visibleDirs().map(([k, p]) => this.load(k, p, true)));
    } else {
      await this.load(r.key, r.path);
    }
    if (seq !== this.seq || !this.active) return;
    let result;
    if (this.pendingReveal === target || changed || ak !== this.lastActive) {
      result = await this.reveal(r, this.o.getActive(), seq);
      if (seq !== this.seq || !this.active) return;
      this.lastActive = ak;
      this.pendingReveal = null;
    } else if (!refresh && !kindChanged) {
      this.paintOpened();
      return;
    }
    this.syncedKey = r.key;
    this.syncedKind = r.kind;
    this.render();
    this.watch();
    return result;
  }

  paintOpened() {
    const opened = new Set((this.o.getOpen() || []).map(pathKey));
    for (const row of this.list.querySelectorAll('.ft-row')) {
      const x = this.flat[Number(row.dataset.i)];
      if (x) row.classList.toggle('opened', opened.has(x.e.key));
    }
  }

  /** 重新列出看得到的文件夹（窗口回到前台、菜单里的刷新） */
  refresh() { return this.sync({ refresh: true }); }

  /** Rust 报告这些文件夹有变化 */
  onChanged(dirs, limited) {
    if (Number.isInteger(limited) && limited !== this.limited) {
      this.limited = limited;
      if (this.active) this.render();
    }
    if (!this.active || !this.root) return;
    const keys = new Set((dirs || []).map(pathKey));
    const tasks = this.visibleDirs().filter(([k]) => keys.has(k)).map(([k, p]) => this.load(k, p, true));
    if (!tasks.length) return;
    Promise.all(tasks).then(() => { this.render(); this.watch(); });
  }

  /** 根和展开着、看得到的文件夹：[[键, 路径]] */
  visibleDirs() {
    const out = [];
    if (!this.root) return out;
    const walk = (k, path, poll = false) => {
      out.push([k, path, poll]);
      const c = this.cache.get(k);
      if (!c || !c.entries) return;
      for (const e of c.entries) if (e.dir && this.expanded.has(e.key)) walk(e.key, e.path, poll || e.linkDir);
    };
    walk(this.root.key, this.root.path);
    return out;
  }

  /** 告诉 Rust 要监视哪些文件夹（没变就不发） */
  watch() {
    const on = this.active && this.root;
    const root = on ? this.root.path : null;
    const visible = on ? this.visibleDirs() : [];
    const dirs = visible.map(([, p]) => p);
    const pollDirs = visible.filter(([, , poll]) => poll).map(([, p]) => p);
    const sig = JSON.stringify([root, dirs, pollDirs]);
    if (!on) this.limited = 0;
    if (sig === this.watchSig) return;
    this.watchSig = sig;
    invoke('tree_watch', { root, dirs, pollDirs }).catch(() => {});
  }

  // ---------- 列出、标记 ----------
  load(k, path, force = false, acknowledge = false) {
    if (this.loading.has(k)) {
      // 清除操作必须用自己发起的读取建立基线，不能使用点击前的在途快照。
      if (acknowledge) return this.loading.get(k).then(() => this.cache.has(k) && this.load(k, path, true, true));
      if (force) this.again.add(k);
      return this.loading.get(k);
    }
    if (!force && this.cache.has(k)) return Promise.resolve();
    const t0 = Date.now();
    const p = invoke('tree_list', { path })
      .then((l) => {
        if (this.loading.get(k) !== p) return;
        this.listedAt.set(k, t0);
        this.ingest(k, path, l);
        if (acknowledge) for (const e of l.entries) this.know(e.key, e);
      }, (e) => {
        if (this.loading.get(k) !== p) return;
        const prev = this.cache.get(k);
        this.cache.set(k, { ...prev, path, more: prev?.more || 0, error: String(e) });
      })
      .finally(() => {
        if (this.loading.get(k) !== p) return;
        this.loading.delete(k);
        if (this.again.delete(k)) return this.load(k, path, true);
        return null;
      });
    this.loading.set(k, p);
    return p;
  }

  ingest(k, path, l) {
    const ap = this.o.getActive();
    const ak = ap ? pathKey(ap) : null;
    const prev = this.cache.get(k);
    const was = new Set((prev?.entries || []).map((e) => e.key));
    const now = new Set();
    const completeBefore = prev?.entries && !prev.error && !prev.more;
    for (const e of l.entries) {
      e.key = pathKey(e.path);
      now.add(e.key);
      this.mark(e, e.key === ak, completeBefore && !was.has(e.key));
    }
    if (!l.more && prev?.entries) {
      for (const e of prev.entries) if (!now.has(e.key)) this.forget(e.key, e.dir);
    }
    this.cache.set(k, { path, entries: l.entries, more: l.more || 0, error: null });
    const restored = l.entries.filter((e) => e.dir && this.expanded.has(e.key) && !this.cache.has(e.key));
    if (restored.length) {
      Promise.all(restored.map((e) => this.load(e.key, e.path))).then(() => {
        if (this.active) { this.render(); this.watch(); }
      });
    }
  }

  mark(e, seen, added) {
    const k = e.key;
    if (seen && !e.dir) { this.know(k, e); return; }
    const known = this.base.get(k);
    if (added && known && known.mtime === e.mtime && known.size === e.size) {
      this.know(k, e); // 本窗口保存或打开的版本先于父目录通知到达
    } else if (added || this.marks.get(k) === 'new') {
      this.marks.set(k, 'new');
    } else if (this.base.has(k)) {
      const base = this.base.get(k);
      if (!e.dir && (!base || e.mtime !== base.mtime || e.size !== base.size)) this.marks.set(k, 'mod');
      else this.marks.delete(k);
    } else if (e.created > this.since) this.marks.set(k, 'new');
    else if (!e.dir && e.mtime > this.since) this.marks.set(k, 'mod');
    else this.know(k, e);
  }

  know(k, e) {
    this.base.set(k, e.dir ? null : { mtime: e.mtime, size: e.size });
    this.marks.delete(k);
  }

  /** 删除后保留展开意图。使正在返回的旧目录读取失效。 */
  forget(k, dir) {
    for (const map of [this.base, this.marks, this.cache, this.listedAt, this.loading, this.again]) {
      map.delete(k);
      if (dir) for (const key of map.keys()) if (isUnder(key, k)) map.delete(key);
    }
  }

  ownSave({ path, mtime, size }) {
    if (!path) return;
    const k = pathKey(path);
    this.know(k, { mtime, size });
    const parent = pathKey(parentDir(path));
    const cached = this.entryOf(k);
    if (cached) Object.assign(cached, { mtime, size });
    if (this.loading.delete(parent)) {
      this.again.delete(parent);
      this.load(parent, parentDir(path), true).then(() => {
        if (this.active) this.render();
      });
    }
    if (this.active) this.render();
  }

  /** 每个已缓存目录在本次成功取样时清除。后续事件照常参与比较。 */
  async clearMarks() {
    if (this.clearing) return;
    this.clearing = true;
    this.since = Date.now();
    const pending = [...this.cache].map(([k, c]) => [k, c.path]);
    let failures = 0;
    const worker = async () => {
      while (pending.length) {
        const [k, path] = pending.pop();
        if (!this.cache.has(k)) continue;
        await this.load(k, path, true, true);
        if (this.cache.get(k)?.error) failures++;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
      if (failures) toast(uiText("filetree.partial-directory-reading-failed-still-remaining-to"), { error: true });
    } finally {
      this.clearing = false;
      this.render();
    }
  }

  entryOf(k) {
    const c = this.cache.get(pathKey(parentDir(k)));
    return c && c.entries ? c.entries.find((e) => e.key === k) || null : null;
  }

  // ---------- 展开、定位 ----------
  /** 展开到当前文件（从根开始逐级列出），选中它，画出来后滚到它 */
  async reveal(r, ap, seq) {
    if (!r || !ap || !isUnder(ap, r.path)) return;
    const chain = [];
    for (let d = parentDir(ap); d && isUnder(d, r.path); d = parentDir(d)) chain.unshift(d);
    let parent = r.key;
    let parentPath = r.path;
    const opened = [];
    for (const path of [...chain, ap]) {
      const k = pathKey(path);
      if (seq !== this.seq || !this.active) return;
      let c = this.cache.get(parent);
      if (!c?.entries?.some((e) => e.key === k)) {
        // 打开文件的请求可能先于监视通知：先核对父目录再判断截断或缺项。
        await this.load(parent, parentPath, true);
        if (seq !== this.seq || !this.active) return;
        c = this.cache.get(parent);
      }
      if (c?.error) return c.error;
      if (!c?.entries?.some((e) => e.key === k)) {
        return c?.more ? uiText("filetree.this-directory-shows-only-the-previous-2000") : uiText("filetree.the-current-file-is-not-shown-in");
      }
      if (k === pathKey(ap)) break;
      opened.push(k);
      await this.load(k, path, !this.expanded.has(k));
      parent = k;
      parentPath = path;
    }
    if (seq !== this.seq || !this.active) return;
    for (const k of opened) { this.expanded.add(k); this.seeDir(k); }
    this.sel = pathKey(ap);
    this.wantScroll = true;
  }

  /** 新出现的文件夹展开后不再标“新” */
  seeDir(k) {
    if (this.marks.get(k) === 'new') this.marks.delete(k);
    this.base.set(k, null);
  }

  async toggle(e) {
    const k = e.key;
    this.sel = k;
    if (this.expanded.has(k)) {
      this.expanded.delete(k);
      this.render();
    } else {
      this.expanded.add(k);
      this.seeDir(k);
      // 先用上次列出的画出来，再重新列出（折叠期间不监视，可能已经变了）
      this.render();
      await this.load(k, e.path, true);
      this.render();
    }
    this.watch();
  }

  collapseAll() {
    this.expanded.clear();
    this.render();
    this.watch();
  }

  /** 定位当前文件：不在当前的根下面时先切到它所在的文件夹 */
  async locate() {
    const ap = this.o.getActive();
    if (!ap) { toast(uiText("filetree.no-file-currently-open")); return; }
    if (this.root && !isUnder(ap, this.root.path)) this.scope = 'file';
    const reason = await this.sync({ reveal: true });
    if (reason) toast(reason);
    this.scrollPending();
    this.list.focus({ preventScroll: true });
  }

  setScope(s) {
    if (s === this.scope && this.root && this.root.kind === s) return;
    this.scope = s;
    this.sync({ reveal: true });
  }

  // ---------- 画 ----------
  render() {
    this.renderHead();
    const r = this.root;
    const ap = this.o.getActive();
    const ak = ap ? pathKey(ap) : null;
    if (!r) {
      this.flat = [];
      this.sel = null;
      this.list.removeAttribute('aria-activedescendant');
      const box = el('div', 'ft-empty');
      box.append(
        el('p', '', { text: uiText("filetree.no-workspace-no-document-opened") }),
        el('p', '', { text: uiText("filetree.opens-the-folder-ctrl-shift-o-or") }),
      );
      const b = el('button', 'cl-btn ft-open', { type: 'button', text: uiText("filetree.open-folder"), 'data-act': 'open-folder' });
      box.append(b);
      this.list.replaceChildren(box);
      this.updateBadge();
      return;
    }
    // 有标记的项的上级文件夹（折叠着时后面显示圆点）
    const inner = new Set();
    for (const m of this.marks.keys()) {
      if (!isUnder(m, r.path)) continue;
      for (let d = pathKey(parentDir(m)); d && d !== r.key && d.length > r.key.length; d = pathKey(parentDir(d))) {
        if (inner.has(d)) break;
        inner.add(d);
      }
    }
    const opened = new Set((this.o.getOpen() || []).map(pathKey));
    const frag = document.createDocumentFragment();
    const flat = [];
    let touched = 0;
    const walk = (k, depth) => {
      const c = this.cache.get(k);
      if (!c) { frag.append(this.note(uiText("filetree.reading"), depth)); return; }
      if (c.error) { frag.append(this.note(uiText("filetree.could-not-read-1", c.error), depth, 'err')); return; }
      if (!c.entries.length) frag.append(this.note(uiText("filetree.no-supported-file"), depth));
      for (const e of c.entries) {
        const open = e.dir && this.expanded.has(e.key);
        // 折叠着的文件夹：里面有标记，或者上次列出（没列过就是起点）之后里面有增删改名
        const grew = e.dir && !open && e.mtime > this.since && e.mtime > (this.listedAt.get(e.key) || 0);
        if (grew && !inner.has(e.key) && !this.marks.has(e.key)) touched++;
        const mark = this.marks.get(e.key) || (!open && (inner.has(e.key) || grew) ? 'inner' : '');
        frag.append(this.row(e, flat.length, depth, { current: e.key === ak, opened: opened.has(e.key), open, mark }));
        flat.push({ e, depth, parent: k, mark });
        if (open) walk(e.key, depth + 1);
      }
      if (c.more) frag.append(this.note(uiText("filetree.and-1-items-are-not-listed", c.more), depth));
    };
    if (this.limited) frag.append(this.note(uiText("filetree.there-are-1-directories-that-need-to", this.limited), 0));
    walk(r.key, 0);
    this.flat = flat;
    this.list.replaceChildren(frag);
    let selected = this.sel;
    let index = -1;
    while (selected && isUnder(selected, r.path)) {
      index = flat.findIndex((x) => x.e.key === selected);
      if (index >= 0) break;
      selected = pathKey(parentDir(selected));
    }
    this.sel = index >= 0 ? selected : null;
    if (this.sel) {
      const row = this.list.querySelector(`[data-i="${index}"]`);
      row.classList.add('sel');
      this.list.setAttribute('aria-activedescendant', row.id);
    } else this.list.removeAttribute('aria-activedescendant');
    this.scrollPending();
    this.updateBadge(touched);
  }

  renderHead() {
    const r = this.root;
    if (!r) { this.head.hidden = true; this.head.replaceChildren(); return; }
    this.head.hidden = false;
    const row = el('div', 'ft-root', { title: r.path });
    const ico = el('span', 'ft-ico');
    ico.innerHTML = ICON.folder;
    const more = el('button', 'icon-btn ft-more', { type: 'button', title: uiText("cards.more"), 'aria-label': uiText("cards.more"), 'data-act': 'root-menu' });
    more.innerHTML = ICON.more;
    row.append(
      ico,
      el('span', 'ft-root-name', { text: basename(r.path.replace(/[\\/]+$/, '')) || r.path }),
      el('span', 'ft-chip', { text: r.kind === 'workspace' ? uiText("filetree.workspace") : uiText("filetree.synchronising-folder") }),
      el('span', 'side-fill'),
      more,
    );
    const parts = [row];
    // 当前文档不在工作区里：可以在工作区和它所在的文件夹之间切换
    const ws = this.o.getWorkspace();
    const ap = this.o.getActive();
    if (ws && ap && !isUnder(ap, ws)) {
      const seg = el('div', 'seg ft-scope', { role: 'group', 'aria-label': uiText("filetree.show-folder-tree") });
      for (const [id, label, title] of [['workspace', uiText("filetree.workspace"), ws], ['file', uiText("filetree.current-file-location"), parentDir(ap)]]) {
        const b = el('button', r.kind === id ? 'on' : '', { type: 'button', 'data-scope': id, text: label, title });
        seg.append(b);
      }
      parts.push(seg);
    }
    this.head.replaceChildren(...parts);
  }

  row(e, i, depth, st) {
    const cls = ['ft-row'];
    if (e.dir) cls.push('dir');
    if (st.open) cls.push('open');
    if (st.current) cls.push('current');
    if (st.opened) cls.push('opened');
    if (e.key === this.sel) cls.push('sel');
    const row = el('div', cls.join(' '), { role: 'treeitem', 'data-i': String(i), 'aria-level': String(depth + 1), title: e.path, id: 'ft-' + i });
    row.style.setProperty('--depth', String(depth));
    if (e.dir) row.setAttribute('aria-expanded', st.open ? 'true' : 'false');
    if (st.current) row.setAttribute('aria-current', 'true');
    const ico = el('span', 'ft-ico');
    ico.innerHTML = e.dir ? ICON.folder : MD.test(e.name) ? ICON.md : ICON.file;
    row.append(el('span', 'ft-tw'), ico, el('span', 'ft-name', { text: e.name }));
    const m = st.mark;
    row.dataset.mark = m;
    if (m) row.append(el('span', 'ft-mark ' + m, { text: MARK_TEXT[m] || '', title: MARK_TITLE[m] }));
    return row;
  }

  note(text, depth, cls = '') {
    const n = el('div', 'ft-note' + (cls ? ' ' + cls : ''), { text });
    n.style.setProperty('--depth', String(depth));
    return n;
  }

  updateBadge(extra = 0) {
    let n = extra;
    const r = this.root;
    if (r) for (const k of this.marks.keys()) if (isUnder(k, r.path)) n++;
    if (n !== this.badge) {
      this.badge = n;
      if (this.o.onMarks) this.o.onMarks(n);
    }
  }

  /** 只滚动树自己（不用 scrollIntoView，会连带滚动外层容器）；面板没显示时等显示后再滚 */
  scrollPending() {
    if (!this.wantScroll || !this.list.offsetParent) return;
    const row = this.list.querySelector('.ft-row.sel') || this.list.querySelector('.ft-row.current');
    this.wantScroll = false;
    if (row) this.scrollTo(row);
  }

  scrollTo(row) {
    const box = this.list;
    const top = row.offsetTop, h = row.offsetHeight;
    if (top < box.scrollTop + 4) box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    else if (top + h > box.scrollTop + box.clientHeight - 4) box.scrollTop = top - box.clientHeight * 2 / 3;
  }

  paintSel() {
    for (const r of this.list.querySelectorAll('.ft-row.sel')) r.classList.remove('sel');
    const i = this.flat.findIndex((x) => x.e.key === this.sel);
    const row = i >= 0 ? this.list.querySelector(`.ft-row[data-i="${i}"]`) : null;
    if (row) {
      row.classList.add('sel');
      this.list.setAttribute('aria-activedescendant', row.id);
      this.scrollTo(row);
    }
  }

  // ---------- 交互 ----------
  itemAt(target) {
    const row = target.closest && target.closest('.ft-row');
    return row ? this.flat[Number(row.dataset.i)] || null : null;
  }

  onClick(ev) {
    if (ev.target.closest('[data-act="open-folder"]')) { this.o.openFolder(); return; }
    const x = this.itemAt(ev.target);
    if (!x) return;
    if (x.e.dir) this.toggle(x.e);
    else this.open(x.e);
  }

  open(e) {
    this.sel = e.key;
    this.know(e.key, e);
    this.o.openFile(e.path);
    if (this.o.afterOpen) this.o.afterOpen();
  }

  onHead(ev) {
    const s = ev.target.closest('[data-scope]');
    if (s) { this.setScope(s.dataset.scope); return; }
    const m = ev.target.closest('[data-act="root-menu"]');
    if (m) {
      const r = m.getBoundingClientRect();
      this.rootMenu({ x: r.left, y: r.bottom + 4 });
    }
  }

  onMenu(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (!this.root) return;
    let x = this.itemAt(ev.target);
    // 键盘的菜单键：对着选中的行
    if (!x && this.sel) x = this.flat.find((f) => f.e.key === this.sel) || null;
    if (!x) { this.rootMenu({ x: ev.clientX, y: ev.clientY }); return; }
    this.sel = x.e.key;
    this.paintSel();
    let at = { x: ev.clientX, y: ev.clientY };
    if (!ev.clientX && !ev.clientY) {
      const row = this.list.querySelector('.ft-row.sel');
      if (row) { const r = row.getBoundingClientRect(); at = { x: r.left + 24, y: r.bottom }; }
    }
    this.rowMenu(x.e, at);
  }

  rowMenu(e, at) {
    const ws = this.o.getWorkspace();
    const wsKey = ws ? pathKey(ws) : null;
    const rel = relPath(e.path, this.root.path);
    const items = [];
    if (e.dir) {
      items.push(
        { label: this.expanded.has(e.key) ? uiText("filetree.collapse") : uiText("filetree.expand"), action: () => this.toggle(e) },
        { label: uiText("filetree.set-as-workspace"), disabled: wsKey === e.key, action: () => this.setWorkspace(e.path) },
      );
    } else {
      const dir = parentDir(e.path);
      items.push(
        { label: uiText("filetree.open"), action: () => this.open(e) },
        { label: uiText("filetree.open-in-new-window"), note: uiText("filetree.middle-mouse"), action: () => this.o.openWindow(e.path) },
        { label: uiText("filetree.set-the-folder-to-workspace"), disabled: wsKey === pathKey(dir), action: () => this.setWorkspace(dir) },
      );
    }
    items.push(
      { sep: true },
      { label: uiText("filetree.show-in-resource-manager"), action: () => this.revealPath(e.path) },
      { label: uiText("filetree.copy-path"), action: () => this.copy(e.path, uiText("filetree.path")) },
      { label: uiText("filetree.copy-relative-path"), disabled: !rel, action: () => this.copy(rel, uiText("filetree.relative-path")) },
    );
    showMenu(items, at);
  }

  rootMenu(at) {
    const r = this.root;
    const ap = this.o.getActive();
    const n = this.badge > 0 ? this.badge : 0;
    const up = parentDir(r.path.replace(/[\\/]+$/, ''));
    const items = [];
    if (r.kind === 'workspace') items.push({ label: uiText("filetree.close-workspace"), action: () => this.setWorkspace(null) });
    else items.push({ label: uiText("filetree.set-as-workspace"), action: () => this.setWorkspace(r.path) });
    if (up && pathKey(up) !== r.key) items.push({ label: uiText("filetree.set-the-upper-level-folder-to-workspace"), note: basename(up.replace(/[\\/]+$/, '')) || up, action: () => this.setWorkspace(up) });
    items.push(
      { label: uiText("filetree.open-folder"), kbd: shortcutHint('openFolder'), action: () => this.o.openFolder() },
      { sep: true },
      { label: uiText("filetree.reveal-current-file"), disabled: !ap, action: () => this.locate() },
      { label: uiText("filetree.collapse-all"), disabled: !this.expanded.size, action: () => this.collapseAll() },
      { label: uiText("filetree.refresh"), action: () => this.refresh() },
      { label: uiText("filetree.mark-all-as-read-1", n ? `（${n}）` : ''), disabled: !n, action: () => this.clearMarks() },
      { sep: true },
      { label: uiText("filetree.show-in-resource-manager"), action: () => this.revealPath(r.path) },
      { label: uiText("filetree.copy-path"), action: () => this.copy(r.path, uiText("filetree.path")) },
    );
    showMenu(items, at);
  }

  async setWorkspace(path) {
    const ws = await this.o.setWorkspace(path);
    if (ws === undefined) return;
    this.scope = 'workspace';
  }

  revealPath(path) {
    if (revealImpl) { revealImpl(path); return; }
    invoke('reveal_path', { path }).catch((e) => toast(String(e), { error: true }));
  }

  copy(text, what) {
    Promise.resolve(writeClip(text)).then(() => toast(uiText("filetree.copied-1-2", what, text), { ms: 2200 }), (e) => toast(uiText("filetree.copying-failed-1", e), { error: true }));
  }

  onKey(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
    const flat = this.flat;
    if (!flat.length) return;
    const i = flat.findIndex((x) => x.e.key === this.sel);
    const cur = i >= 0 ? flat[i] : null;
    const go = (j) => {
      this.sel = flat[Math.max(0, Math.min(flat.length - 1, j))].e.key;
      this.paintSel();
    };
    switch (ev.key) {
      case 'ArrowDown': go(i < 0 ? 0 : i + 1); break;
      case 'ArrowUp': go(i < 0 ? 0 : i - 1); break;
      case 'Home': go(0); break;
      case 'End': go(flat.length - 1); break;
      case 'ArrowRight':
        if (cur && cur.e.dir) {
          if (!this.expanded.has(cur.e.key)) this.toggle(cur.e);
          else if (flat[i + 1] && flat[i + 1].parent === cur.e.key) go(i + 1);
        }
        break;
      case 'ArrowLeft':
        if (cur) {
          if (cur.e.dir && this.expanded.has(cur.e.key)) this.toggle(cur.e);
          else { const p = flat.findIndex((x) => x.e.key === cur.parent); if (p >= 0) go(p); }
        }
        break;
      case 'Enter':
      case ' ':
        if (cur) { if (cur.e.dir) this.toggle(cur.e); else this.open(cur.e); }
        break;
      default:
        return;
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  /** 测试与诊断 */
  state() {
    const ap = this.o.getActive();
    const ak = ap ? pathKey(ap) : null;
    return {
      active: this.active, started: this.started, scope: this.scope,
      root: this.root ? { kind: this.root.kind, path: this.root.path } : null,
      rows: this.flat.map((x) => ({
        name: x.e.name, path: x.e.path, dir: x.e.dir, depth: x.depth, open: x.e.dir && this.expanded.has(x.e.key),
        mark: x.mark, current: x.e.key === ak,
      })),
      notes: [...this.list.querySelectorAll('.ft-note')].map((n) => n.textContent),
      marks: this.badge, expanded: this.expanded.size, loading: this.loading.size, sel: this.sel,
      scopeSwitch: !!this.head.querySelector('.ft-scope'),
    };
  }
}
