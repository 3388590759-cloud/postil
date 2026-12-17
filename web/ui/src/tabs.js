// 标签管理（F1-01、F1-03）：标签栏、切换、关闭与重新打开、拖动排序、拖出成新窗口 / 合并到别的窗口；
// 未保存的标签显示圆点，关闭前询问保存（F3-04），拖到别的窗口时未保存的内容跟着走
import { t as uiText } from './i18n.js';
import { shortcutHint } from './shortcuts.js';
import { invoke, log } from './ipc.js';
import { el, basename, toast } from './util.js';
import { DocView } from './docview.js';
import { StartPage } from './startpage.js';
import { showMenu } from './menu.js';
import { choose } from './dialog.js';
import { confirmClose } from './save.js';

const KNOWN = new Set(['id', 'path', 'mode', 'line', 'zoom', 'encoding', 'logPage', 'jump', 'seen', 'mcpHeading', 'mcpCommentId']);
let seq = 0;
const newId = () => 't' + Date.now().toString(36) + (++seq).toString(36);
const key = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();

export class TabManager {
  constructor({ tabsEl, viewsEl, onActive, onCommand, onRendered, extraState, onCursor, onEdited, onWorkspace }) {
    this.tabsEl = tabsEl;
    this.viewsEl = viewsEl;
    this.onActive = onActive;
    this.onCommand = onCommand;
    this.onRendered = onRendered || (() => {});
    /** 和标签一起上报的窗口级状态（侧栏等） */
    this.extraState = extraState || (() => ({}));
    this.onCursor = onCursor || (() => {});
    this.onEdited = onEdited || (() => {});
    /** 工作区变了：(工作区, how)；how = open（打开了文件夹）| set（文件夹树里设置、关闭） */
    this.onWorkspace = onWorkspace || (() => {});
    /** 上一次报给 Rust 的“本窗口有未保存的修改” */
    this.dirtyReported = false;
    this.tabs = [];
    this.activeId = null;
    this.workspace = null;
    this.replaceStart = null;
    this.start = new StartPage(this);
    viewsEl.append(this.start.el);
    this.hooks = {
      changed: (view, structural) => this.changed(structural),
      status: (view) => {
        view.tab.el.classList.toggle('follow-pending', ['pending', 'modified'].includes(view.externalState));
        if (view.tab.id === this.activeId) this.onActive(this.active());
      },
      openDoc: (path, anchor) => this.openDoc(path, anchor),
      workspace: () => this.workspace,
      watchEmbeds: () => this.reportNow(true),
      rendered: (view) => { if (view.tab.id === this.activeId) this.onRendered(view); },
      dirty: (view) => this.onDirty(view),
      renamed: (view) => this.onRenamed(view),
      cursor: (view) => { if (view.tab.id === this.activeId) this.onCursor(view); },
      edited: (view) => { if (view.tab.id === this.activeId) this.onEdited(view); },
    };
    /** 跨文档链接首次打开目标文件时要定位的锚点：{ key, anchor }，目标标签加入时取走 */
    this.pendingAnchor = null;
    this.reportTimer = 0;
    this.reportQueued = false;
    tabsEl.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { tabsEl.scrollLeft += e.deltaY; e.preventDefault(); }
    }, { passive: false });
    tabsEl.addEventListener('dblclick', (e) => { if (e.target === tabsEl) this.newTab(); });
    tabsEl.addEventListener('keydown', (e) => this.tabKey(e));
    // 仅在标签栏收窄时重新定位，不干预用户横向滚动查看其他标签。
    let width = tabsEl.clientWidth;
    new ResizeObserver(() => {
      const next = tabsEl.clientWidth;
      if (next && next < width) this.active()?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      width = next;
    }).observe(tabsEl);
  }

  cmd(name) { this.onCommand(name); }

  refreshCopy() {
    for (const tab of this.tabs) {
      const text = tab.path ? basename(tab.path) : uiText("tabs.new-tab");
      tab.el.querySelector('.tab-title').textContent = text;
      tab.el.setAttribute('aria-label', text);
      tab.el.title = tab.path || text;
      const close = tab.el.querySelector('.tab-close');
      close.setAttribute('aria-label', uiText("ai_cli.close"));
    }
    if (this.start.el.isConnected) this.start.refresh();
    this.refreshShortcutHints();
  }

  refreshShortcutHints() {
    for (const tab of this.tabs) tab.el.querySelector('.tab-close').title = shortcutHint('closeTab');
  }

  active() { return this.tabs.find((t) => t.id === this.activeId) || null; }

  byPath(path) { const k = key(path); return this.tabs.find((t) => t.path && key(t.path) === k) || null; }

  // ---------- 状态上报 ----------
  serialize(t) {
    const line = t.view && t.id === this.activeId && t.view.data ? t.view.currentLine() : t.line;
    const mode = t.view?.modeBeforeFocus ?? t.mode;
    const out = { ...t.extra, id: t.id, path: t.path, mode, line: Math.round(line * 100) / 100, zoom: t.zoom };
    if (t.encoding) out.encoding = t.encoding;
    if (t.logPage != null) out.logPage = t.logPage;
    if (t.seen) out.seen = t.seen;
    return out;
  }

  snapshot() {
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    const embeds = [...new Set(this.tabs.flatMap(t => [...(t.view?.wikiPaths || [])]))];
    return { tabs: this.tabs.map((t) => this.serialize(t)), active: i < 0 ? null : i, workspace: this.workspace, embeds, ...this.extraState() };
  }

  /** structural：标签增删、切换、模式变化，马上上报；滚动只做延迟上报 */
  changed(structural) {
    if (structural) {
      if (this.reportQueued) return;
      this.reportQueued = true;
      queueMicrotask(() => { this.reportQueued = false; this.reportNow(); });
    } else {
      clearTimeout(this.reportTimer);
      this.reportTimer = setTimeout(() => this.reportNow(), 300);
    }
  }

  reportNow(requireAck = false) {
    clearTimeout(this.reportTimer);
    const pending = invoke('report_window', { state: this.snapshot() });
    return requireAck ? pending : pending.catch(() => {});
  }

  // ---------- 增删 ----------
  make(state) {
    const t = {
      id: state.id || newId(),
      path: state.path || null,
      mode: ['read', 'source', 'split'].includes(state.mode) ? state.mode : 'read',
      line: Number(state.line) || 0,
      zoom: Number(state.zoom) || 1,
      encoding: state.encoding || null,
      logPage: Number.isSafeInteger(state.logPage) ? Math.max(-1, state.logPage) : null,
      jump: state.jump ?? null,
      seen: state.seen || (state.path ? Date.now() : 0),
      // 打开后要定位的锚点（跨文档链接 a.md#节），以及 MCP open_document 的标题 / 批注定位（仅在内存里，不上报）
      anchor: null,
      mcpHeading: state.mcpHeading || null,
      mcpCommentId: state.mcpCommentId || null,
      extra: {},
    };
    for (const [k, v] of Object.entries(state)) if (!KNOWN.has(k)) t.extra[k] = v;
    if (this.tabs.some((x) => x.id === t.id)) t.id = newId();
    const pa = this.pendingAnchor;
    if (pa && t.path && key(t.path) === pa.key) {
      t.anchor = pa.anchor;
      this.pendingAnchor = null;
    }
    t.el = this.tabEl(t);
    if (t.path) {
      t.view = new DocView(t, this.hooks);
      this.viewsEl.append(t.view.el);
    }
    return t;
  }

  /**
   * 加入一组标签；已经打开的同一文件只切过去（并处理跳转行）
   * @returns 最后一个加入或命中的标签
   */
  add(states, { index = null, activate = true, activeIndex = null } = {}) {
    let last = null;
    let at = index == null ? this.tabs.length : Math.max(0, Math.min(index, this.tabs.length));
    const added = [];
    for (const s of states) {
      const hit = s.path ? this.byPath(s.path) : null;
      if (hit) {
        if (s.mode && ['read', 'source', 'split'].includes(s.mode) && hit.view) hit.view.setMode(s.mode);
        if (s.jump != null) this.jumpTo(hit, s.jump);
        if (s.mcpHeading) {
          if (hit.view && hit.view.data) hit.view.jumpToHeading(s.mcpHeading);
          else hit.mcpHeading = s.mcpHeading;
        }
        if (s.mcpCommentId) {
          if (hit.view && hit.view.data) hit.view.jumpToComment(s.mcpCommentId);
          else hit.mcpCommentId = s.mcpCommentId;
        }
        last = hit;
        continue;
      }
      const t = this.make(s);
      this.tabs.splice(at, 0, t);
      this.tabsEl.insertBefore(t.el, this.tabsEl.children[at] || null);
      at++;
      added.push(t);
      last = t;
    }
    if (activeIndex != null && this.tabs[activeIndex]) this.activate(this.tabs[activeIndex].id);
    else if (activate && last) this.activate(last.id);
    this.changed(true);
    return last;
  }

  jumpTo(t, jump) {
    t.jump = jump;
    if (t.view && t.view.data) {
      t.line = Math.max(0, jump - 1);
      t.jump = null;
      if (t.id === this.activeId) {
        t.view.scrollToLine(t.line);
        t.view.map.flashLine(t.line);
      } else {
        t.view.hidePos = null;
      }
    }
  }

  newTab() {
    const t = this.add([{ path: null }]);
    return t;
  }

  /**
   * 关闭标签；有未保存的修改时先询问（ask = false：已经处理过，例如标签移到了别的窗口）。
   * 返回是否关掉了
   */
  async close(id, { record = true, ask = true } = {}) {
    let t = this.tabs.find((x) => x.id === id);
    if (!t || (ask && t.moving)) return false;
    if (ask && t.view && (t.view.dirty || t.view.pendingPaste || t.view.cmts.pendingReopen.length)) {
      this.activate(t.id);
      if (!(await confirmClose([t.view]))) return false;
    }
    const i = this.tabs.indexOf(t);
    if (i < 0) return false;
    if (record && t.path) {
      invoke('push_closed', { tab: this.serialize(t), index: i }).catch(() => {});
    }
    const wasActive = t.id === this.activeId;
    const focus = document.activeElement;
    const restoreFocus = t.el.contains(focus) || t.view?.el.contains(focus);
    this.tabs.splice(i, 1);
    t.el.remove();
    if (t.view) t.view.dispose();
    if (wasActive) {
      this.activeId = null;
      const next = this.tabs[i] || this.tabs[i - 1];
      if (next) this.activate(next.id);
      else this.showStart();
    }
    if (restoreFocus) (this.active()?.el || document.getElementById('tab-new'))?.focus({ preventScroll: true });
    this.changed(true);
    this.reportDirty();
    return true;
  }

  /** 依次关闭；某个未保存的标签选了“取消”就停下 */
  async closeMany(list) {
    for (const t of list) if (!(await this.close(t.id))) return false;
    return true;
  }

  closeOthers(id) { return this.closeMany(this.tabs.filter((t) => t.id !== id)); }

  closeRight(id) {
    const i = this.tabs.findIndex((t) => t.id === id);
    return this.closeMany(this.tabs.slice(i + 1));
  }

  closeActiveOrWindow() {
    const t = this.active();
    if (t) this.close(t.id);
    else invoke('close_window', { merged: false });
  }

  // ---------- 未保存的修改（F3-04） ----------
  onDirty(view) {
    const t = view.tab;
    if (t.el) {
      t.el.classList.toggle('dirty', view.dirty);
      t.el.title = (t.path || uiText("tabs.new-tab")) + (view.dirty ? uiText("tabs.unsaved") : '');
    }
    if (t.id === this.activeId) this.onActive(t);
    this.reportDirty();
  }

  anyDirty() { return this.tabs.some((t) => t.moving || (t.view && (t.view.dirty || t.view.pendingPaste || t.view.cmts.pendingReopen.length))); }

  /** 告诉 Rust 本窗口有没有未保存的修改：有的话关窗时先拦下来交给页面询问 */
  reportDirty() {
    const d = this.anyDirty();
    if (d === this.dirtyReported) return;
    this.dirtyReported = d;
    invoke('set_dirty', { dirty: d }).catch(() => {});
  }

  /** Rust 拦下了关窗（有未保存的修改）：询问后再关 */
  async confirmCloseWindow() {
    if (this.tabs.some(t => t.moving)) { toast(uiText('tabs.move-in-progress')); return false; }
    const dirty = this.tabs.filter((t) => t.view && t.view.dirty);
    if (dirty.length === 1) this.activate(dirty[0].id);
    // 全部交进去：选“保存”后，保存期间在其他标签里的新输入也要存完再关
    if (!(await confirmClose(this.tabs.map((t) => t.view)))) return false;
    this.reportDirty();
    await invoke('close_window', { merged: false, force: true });
    return true;
  }

  /** 另存为之后标签换了文件 */
  onRenamed(view) {
    const t = view.tab;
    if (t.id === this.activeId) t.seen = Date.now();
    t.el.querySelector('.tab-title').textContent = basename(t.path);
    t.el.title = t.path + (view.dirty ? uiText("tabs.unsaved") : '');
    if (t.id === this.activeId) this.onActive(t);
    this.changed(true);
  }

  move(id, to) {
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = this.tabs.splice(i, 1);
    to = Math.max(0, Math.min(to, this.tabs.length));
    this.tabs.splice(to, 0, t);
    this.tabsEl.replaceChildren(...this.tabs.map((x) => x.el));
    this.changed(true);
  }

  canShiftTab(t, by) {
    const i = this.tabs.indexOf(t);
    return i >= 0 && !t.moving && i + by >= 0 && i + by < this.tabs.length;
  }

  shiftTab(t, by, focus = true) {
    if (!this.canShiftTab(t, by)) return;
    this.move(t.id, this.tabs.indexOf(t) + by);
    if (focus) t.el.focus({ preventScroll: true });
  }

  canMoveToWindow(t) { return !!t?.path && !t.moving && this.tabs.includes(t); }

  // ---------- 切换 ----------
  activate(id) {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) return;
    const prev = this.active();
    const same = prev === t;
    if (prev && !same && prev.view) prev.view.beforeHide();
    this.activeId = id;
    t.seen = Date.now();
    for (const x of this.tabs) {
      const on = x === t;
      x.el.classList.toggle('active', on);
      x.el.setAttribute('aria-selected', on ? 'true' : 'false');
      x.el.tabIndex = on ? 0 : -1;
      x.el.querySelector('.tab-close').tabIndex = on ? 0 : -1;
      if (x.view) x.view.el.classList.toggle('active', on);
    }
    this.start.el.classList.toggle('active', !t.view);
    if (t.view) {
      // 已经是当前标签：页面没被隐藏过，不回放上次隐藏时记下的像素位置（否则会盖掉刚做的跳转）
      if (!same) t.view.afterShow();
      if (!t.view.loading) t.view.ensureLoaded();
    } else {
      this.start.refresh();
    }
    t.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.onActive(t);
    this.changed(true);
  }

  showStart() {
    for (const x of this.tabs) x.view && x.view.el.classList.remove('active');
    this.start.el.classList.add('active');
    this.start.refresh();
    this.onActive(null);
  }

  step(d) {
    if (!this.tabs.length) return;
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    const n = this.tabs.length;
    this.activate(this.tabs[((i < 0 ? 0 : i) + d + n) % n].id);
  }

  nth(i) {
    const t = i < 0 ? this.tabs[this.tabs.length - 1] : this.tabs[i];
    if (t) this.activate(t.id);
  }

  // ---------- 来自 Rust 的事件 ----------
  handleOpen({ tabs, workspace }) {
    if (workspace) this.setWorkspace(workspace, 'open');
    if (tabs && tabs.length) {
      const replace = this.replaceStart;
      this.replaceStart = null;
      this.add(tabs);
      const st = replace && this.tabs.find((t) => t.id === replace);
      if (st && !st.path) this.close(st.id, { record: false });
    } else if (workspace && !this.active()?.path) {
      this.start.refresh();
    }
  }

  activatePath(path, jump, { heading = null, commentId = null, mode = null } = {}) {
    const t = this.byPath(path);
    if (!t) return;
    if (mode && ['read', 'source', 'split'].includes(mode)) {
      if (t.view && t.view.data) t.view.setMode(mode);
      else t.mode = mode;
    }
    if (jump != null) this.jumpTo(t, jump);
    if (heading && !(t.view && t.view.data)) t.mcpHeading = heading;
    if (commentId && !(t.view && t.view.data)) t.mcpCommentId = commentId;
    this.activate(t.id);
    if (heading && t.view && t.view.data) t.view.jumpToHeading(heading);
    if (commentId && t.view && t.view.data) t.view.jumpToComment(commentId);
  }

  adopt({ tab, clientX }) {
    const others = this.tabs;
    let i = 0;
    for (const o of others) {
      const r = o.el.getBoundingClientRect();
      if (clientX > r.left + r.width / 2) i++;
    }
    tab.id = '';
    this.add([tab], { index: i });
  }

  async acceptTab(tab, reply) {
    if (this.byPath(tab.path) || this.tabs.some(t => t.id === tab.id)) return reply('duplicate');
    const comments = tab.moveComments;
    delete tab.moveComments;
    const added = this.add([tab]);
    const v = added.view;
    let accepted = false;
    added.moving = true;
    v.el.inert = true;
    this.reportDirty();
    try {
      await v.ensureLoaded();
      const restored = await v.checkingBackup;
      if (!v.data || v.disposed || (tab.draftFrom && !restored)) return await reply('failed');
      if (comments) {
        v.cmts.pendingReopen = comments.pending;
        v.stagedReopens = comments.staged;
        v.updateDirty();
      }
      await this.reportNow(true);
      accepted = await reply('moved');
    } catch {
      await reply('failed').catch(() => {});
    } finally {
      added.moving = false;
      v.el.inert = false;
      if (accepted) {
        if (this.active() === added) added.el.focus({ preventScroll: true });
      } else {
        await v.writingBackup?.catch(() => {});
        await v.discard({ keepComments: true });
        await this.close(added.id, { record: false, ask: false });
      }
      this.reportDirty();
    }
  }

  setWorkspace(ws, how = 'set') {
    const previous = this.workspace;
    this.workspace = ws || null;
    if (previous !== this.workspace) {
      for (const t of this.tabs) if (t.view?.wikiReady) t.view.update();
    }
    this.start.dir = this.workspace;
    this.changed(true);
    this.onWorkspace(this.workspace, how);
    this.onActive(this.active());
    if (!this.active()?.path) this.start.refresh();
  }

  /** 文档里的链接打开另一份文档；anchor 是 # 后面的部分（可以为空） */
  openDoc(path, anchor) {
    const hit = this.byPath(path);
    if (hit) {
      if (anchor && !hit.view.data) hit.anchor = anchor;
      this.activate(hit.id);
      if (anchor && hit.view.data) hit.view.scrollToAnchor(anchor);
      return;
    }
    // 窗口内发起的打开一定在本窗口完成，目标标签加入时（make）取走锚点
    this.pendingAnchor = anchor ? { key: key(path), anchor } : null;
    invoke('open_paths', { items: [{ path }], newWindow: false }).catch((e) => {
      this.pendingAnchor = null;
      toast(String(e), { error: true });
    });
  }

  /** 文件夹树里打开文件：已经打开的切过去；当前是新标签页时用它打开 */
  openFile(path) {
    const hit = this.byPath(path);
    if (hit) { this.activate(hit.id); return; }
    this.openFromStart(path);
  }

  openFromStart(path) {
    const t = this.active();
    this.replaceStart = t && !t.path ? t.id : null;
    invoke('open_paths', { items: [{ path }], newWindow: false }).catch((e) => toast(String(e), { error: true }));
  }

  async openRecent(path, { fromStart = false } = {}) {
    const blank = this.active();
    try {
      const state = await invoke('recent_tab', { path });
      const hit = this.byPath(path);
      if (hit) this.activate(hit.id);
      else this.add([state]);
      if (blank && !blank.path && (!hit || fromStart)) this.close(blank.id, { record: false });
      return true;
    } catch (error) {
      toast(String(error), { error: true });
      if (!this.active()?.view) this.start.refreshRecent();
      return false;
    }
  }

  // ---------- 标签元素 ----------
  tabEl(t) {
    const e = el('div', 'tab', { role: 'tab', 'data-id': t.id, tabindex: '-1', 'aria-label': t.path ? basename(t.path) : uiText("tabs.new-tab") });
    const title = el('span', 'tab-title');
    const close = el('button', 'tab-close', { type: 'button', title: shortcutHint('closeTab'), 'aria-label': uiText("ai_cli.close"), tabindex: '-1' });
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
    e.append(title, close);
    title.textContent = t.path ? basename(t.path) : uiText("tabs.new-tab");
    e.title = t.path || uiText("tabs.new-tab");
    close.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    close.addEventListener('click', (ev) => { ev.stopPropagation(); this.close(t.id); });
    e.addEventListener('pointerdown', (ev) => this.onPointer(ev, t));
    e.addEventListener('mousedown', (ev) => { if (ev.button === 1) ev.preventDefault(); });
    e.addEventListener('auxclick', (ev) => { if (ev.button === 1) { ev.preventDefault(); this.close(t.id); } });
    e.addEventListener('contextmenu', (ev) => { ev.preventDefault(); ev.stopPropagation(); this.tabMenu(t, ev); });
    return e;
  }

  tabKey(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const tab = e.target.closest('.tab');
    if (!tab) return;
    const index = this.tabs.findIndex(t => t.id === tab.dataset.id);
    if (index < 0) return;
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      this.tabMenu(this.tabs[index], null);
      return;
    }
    if (e.target !== tab) return;
    let next = index;
    if (e.key === 'ArrowRight') next = (index + 1) % this.tabs.length;
    else if (e.key === 'ArrowLeft') next = (index + this.tabs.length - 1) % this.tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = this.tabs.length - 1;
    else if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    this.activate(this.tabs[next].id);
    this.tabs[next].el.focus();
  }

  tabMenu(t, ev) {
    const i = this.tabs.indexOf(t);
    showMenu([
      { label: uiText("ai_cli.close"), kbd: shortcutHint('closeTab'), action: () => this.close(t.id) },
      { label: uiText("tabs.close-other-tabs"), disabled: this.tabs.length < 2, action: () => this.closeOthers(t.id) },
      { label: uiText("tabs.close-right-tab"), disabled: i === this.tabs.length - 1, action: () => this.closeRight(t.id) },
      { sep: true },
      { label: uiText('tabs.move-left'), disabled: !this.canShiftTab(t, -1), action: () => this.shiftTab(t, -1, !ev) },
      { label: uiText('tabs.move-right'), disabled: !this.canShiftTab(t, 1), action: () => this.shiftTab(t, 1, !ev) },
      { label: uiText('tabs.move-existing'), disabled: !this.canMoveToWindow(t), action: () => this.chooseTabWindow(t) },
      { label: uiText("tabs.move-to-new-window"), disabled: this.tabs.length < 2 || t.moving, action: () => this.toNewWindow(t) },
      { sep: true },
      { label: uiText("filetree.copy-path"), disabled: !t.path, action: () => navigator.clipboard.writeText(t.path).then(() => toast(uiText("format-preview.copied-path"))) },
      { label: uiText("filetree.show-in-resource-manager"), disabled: !t.path, action: () => invoke('reveal_path', { path: t.path }).catch((e) => toast(String(e), { error: true })) },
    ], ev ? { x: ev.clientX, y: ev.clientY } : t.el, { focus: !ev });
  }

  async toNewWindow(t) {
    if (this.tabs.length < 2) return;
    await this.detach(t, null, true);
  }

  async chooseTabWindow(t) {
    if (!this.canMoveToWindow(t)) return;
    try {
      const targets = await invoke('tab_targets');
      if (!this.canMoveToWindow(t)) return;
      if (!targets.length) { toast(uiText('tabs.no-target-window')); return; }
      const title = uiText('tabs.move-existing');
      const select = el('select', 'setting-input', { 'aria-label': title });
      for (const target of targets) {
        const number = uiText('tabs.window-number', target.number);
        select.append(el('option', '', { value: target.label, text: target.title ? `${target.title} · ${number}` : number }));
      }
      const action = await choose({ title, kind: 'move-tab', body: select, focus: 'select', cancel: 'cancel',
        buttons: [{ id: 'cancel', label: uiText('ai_cli.cancel') }, { id: 'move', label: uiText('tabs.confirm-move'), primary: true }] });
      if (action === 'move') await this.moveToWindow(t, select.value);
    } catch (error) {
      toast(String(error), { error: true });
    }
  }

  async moveToWindow(t, target) {
    const v = t.view;
    if (!v || t.moving || !this.tabs.includes(t)) return;
    t.moving = true;
    const inert = v.el.inert;
    v.el.inert = true;
    this.reportDirty();
    let draftId, handedOff = false;
    try {
      while (v.pendingPaste) await v.pendingPaste;
      await v.ensureLoaded();
      await v.checkingBackup;
      if (v.saving || v.pendingBackup) throw new Error(uiText('tabs.finish-saving-before-moving'));
      const state = this.serialize(t);
      state.id = crypto.randomUUID();
      const version = v.editor?.version;
      const eol = v.eolOverride;
      const dirty = v.dirty;
      if (dirty) {
        const err = await v.writeBackup();
        if (err) throw new Error(err);
        draftId = state.draftFrom = state.id;
        await invoke('backup_write', { backup: { ...v.backupData(), id: draftId } });
      }
      state.moveComments = { pending: v.cmts.pendingReopen, staged: v.stagedReopens };
      const result = await invoke('tab_drop', { tab: state, last: this.tabs.length === 1, target });
      if (result.action !== 'moved') return;
      handedOff = true;
      // 若已有保存或外部重载与交接交错，源窗口的新内容仍有自己的标签和备份。
      if (!this.tabs.includes(t) || t.path !== state.path || (version != null && v.editor?.version !== version) ||
          v.eolOverride !== eol || (!dirty && v.dirty)) {
        toast(uiText('tabs.source-changed-during-move'));
        return;
      }
      await this.finishDetach(t);
    } catch (error) {
      toast(String(error), { error: true });
    } finally {
      t.moving = false;
      v.el.inert = inert;
      if (draftId && !handedOff) await invoke('backup_remove', { id: draftId }).catch(() => {});
      if (this.active() === t && document.activeElement === document.body) t.el.focus({ preventScroll: true });
      this.reportDirty();
    }
  }

  async finishDetach(t) {
    if (t.view) await t.view.discard({ keepComments: true });
    await this.close(t.id, { record: false, ask: false });
    if (!this.tabs.length) invoke('close_window', { merged: true });
  }

  // ---------- 拖动 ----------
  onPointer(ev, t) {
    if (ev.button !== 0) return;
    this.activate(t.id);
    const tabEl = t.el;
    const sx = ev.clientX, sy = ev.clientY;
    let mode = null;
    let target = this.tabs.indexOf(t);
    const ghost = document.getElementById('tab-ghost');
    try { tabEl.setPointerCapture(ev.pointerId); } catch { /* 已释放 */ }

    const move = (e) => {
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!mode && Math.hypot(dx, dy) < 6) return;
      const bar = this.tabsEl.getBoundingClientRect();
      const inBand = e.clientY > bar.top - 30 && e.clientY < bar.bottom + 30 && e.clientX >= 0 && e.clientX <= innerWidth;
      if (inBand) {
        if (mode !== 'reorder') {
          mode = 'reorder';
          document.body.classList.remove('tab-detaching');
          ghost.hidden = true;
          tabEl.classList.add('dragging');
        }
        tabEl.style.setProperty('--dx', dx + 'px');
        target = 0;
        for (const o of this.tabs) {
          if (o === t) continue;
          const orect = o.el.getBoundingClientRect();
          if (e.clientX > orect.left + orect.width / 2) target++;
        }
      } else {
        if (mode !== 'detach') {
          mode = 'detach';
          tabEl.style.removeProperty('--dx');
          tabEl.classList.add('dragging');
          document.body.classList.add('tab-detaching');
          ghost.textContent = t.path ? basename(t.path) : uiText("tabs.new-tab");
          ghost.hidden = false;
        }
        ghost.style.transform = `translate(${e.clientX + 14}px, ${e.clientY + 10}px)`;
      }
    };
    const cleanup = () => {
      tabEl.removeEventListener('pointermove', move);
      tabEl.removeEventListener('pointerup', up);
      tabEl.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', esc, true);
      tabEl.classList.remove('dragging');
      tabEl.style.removeProperty('--dx');
      document.body.classList.remove('tab-detaching');
      ghost.hidden = true;
    };
    const up = () => {
      cleanup();
      if (mode === 'reorder') this.move(t.id, target);
      else if (mode === 'detach') this.detach(t);
    };
    const cancel = () => { cleanup(); };
    const esc = (e) => { if (e.key === 'Escape') { e.preventDefault(); mode = null; cleanup(); } };
    tabEl.addEventListener('pointermove', move);
    tabEl.addEventListener('pointerup', up);
    tabEl.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', esc, true);
  }

  /**
   * 把标签交给 Rust：落在别的 Postil 窗口上就并过去，落在空白处就新建窗口
   * @param cursor [x, y] 屏幕物理像素；不传时 Rust 读取当前光标位置
   */
  async detach(t, cursor = null, forceNew = false) {
    if (t.moving) return { action: 'none' };
    if (!t.path) { if (this.tabs.length > 1) this.close(t.id, { record: false }); return { action: 'none' }; }
    while (t.view?.pendingPaste) await t.view.pendingPaste;
    const last = this.tabs.length === 1;
    const state = this.serialize(t);
    // 未保存的内容跟着标签走：先写进备份，接收的窗口按原标签 id 取回（F3-05 的备份机制）。
    // 窗口里只剩这一个标签时也要写：落在别的窗口上同样会移走。写不成就不移，免得源标签关了、内容没跟过去
    if (t.view && t.view.dirty) {
      t.view.backupVer = null;
      const err = await t.view.writeBackup();
      if (err) {
        toast(uiText("tabs.label-not-moved-unsaved-changes-could-not", err), { error: true, ms: 6000 });
        return { action: 'none', error: err };
      }
      state.draftFrom = t.id;
    }
    let r;
    try {
      r = await invoke('tab_drop', { tab: state, last, cursor, newWindow: forceNew });
    } catch (e) {
      log('error', uiText("tabs.draging-out-tag-failed-1", e));
      toast(String(e), { error: true });
      return { action: 'none', error: String(e) };
    }
    if (r.action === 'moved') {
      // 备份已经交给新标签，这里不删；修改并未放弃，不重开已应用的建议
      if (t.view) t.view.hasBackup = false;
      await this.finishDetach(t);
    }
    return r;
  }
}
