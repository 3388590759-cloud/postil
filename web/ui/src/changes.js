// 把共享行差异映射到已经渲染的块。跟随数据保留在标签中，不改动源码。
import { el } from './util.js';
import { invoke, report } from './ipc.js';
import { settings } from './settings.js';

function mapped(line, edits) {
  let delta = 0;
  for (const e of edits) {
    if (line < e.baseStart) break;
    if (line < e.baseEnd) return null;
    delta = e.sideEnd - e.baseEnd;
  }
  return line + delta;
}

export class ChangeMarks {
  constructor(view) {
    this.view = view;
    this.items = [];
    this.nodes = new Map();
    this.timers = new Map();
    this.index = -1;
    this.banner = el('div', 'doc-banner follow-summary', { role: 'status' });
    this.caption = el('span', 'doc-banner-msg');
    const next = el('button', 'doc-banner-btn', { type: 'button', text: '逐个查看' });
    next.onclick = () => this.step(1);
    this.banner.append(this.caption, next);
    this.banner.hidden = true;
    view.el.append(this.banner);
    this.observer = new IntersectionObserver(entries => {
      for (const e of entries) {
        this.cancel(e.target);
        const items = this.nodes.get(e.target);
        if (!items) continue;
        if (e.isIntersecting && e.intersectionRect.height > 0 && this.canRead() && !e.target.closest('details:not([open])')) {
          const now = performance.now();
          for (const item of items) item.entered ??= now;
          this.schedule(e.target, items);
        } else {
          for (const item of items) item.entered = null;
        }
      }
    }, { root: view.read });
    this.onToggle = () => {
      if (this.items.length) this.paint();
    };
    view.content.addEventListener('toggle', this.onToggle, true);
    this.visibility = () => {
      this.paint();
      if (!document.hidden && view.visible() && view.data && !view.dirty) this.remember();
    };
    document.addEventListener('visibilitychange', this.visibility);
  }

  canRead() {
    const v = this.view;
    return !document.documentElement.classList.contains('export-prepare') && !document.hidden && v.visible() && !v.dirty && !v.gated && v.tab.mode !== 'source';
  }

  cancel(node) { clearTimeout(this.timers.get(node)); this.timers.delete(node); }

  schedule(node, items) {
    const delay = Math.max(0, Math.ceil(Math.min(...items.map(i => i.entered + 1500)) - performance.now()));
    this.timers.set(node, setTimeout(() => this.seen(node), delay));
  }

  detach(reset = false) {
    if (reset) for (const item of this.items) item.entered = null;
    this.observer.disconnect();
    this.observer.takeRecords();
    for (const node of this.nodes.keys()) {
      this.cancel(node);
      delete node.dataset.followKind;
      delete node.dataset.followSeen;
    }
    this.nodes.clear();
  }

  apply(changes, opening = false) {
    const edits = changes?.edits || [];
    const v = this.view;
    const old = opening ? changes?.pending || [] : this.items;
    this.items = [];
    if (old.length) {
      for (const item of old.filter(i => !i.seen)) {
        const line = mapped(item.line, edits);
        if (line !== null) this.items.push({ ...item, line, end: (mapped(item.end - 1, edits) ?? line) + 1 });
      }
    }
    for (const e of edits) {
      const kind = e.sideStart === e.sideEnd ? 'delete' : e.baseStart === e.baseEnd ? 'add' : 'modify';
      this.items.push({ line: e.sideStart, end: Math.max(e.sideEnd, e.sideStart + 1), kind });
    }
    this.items.sort((a,b) => a.line - b.line);
    this.since = opening ? changes?.since : this.since;
    this.index = -1;
    this.paint();
    if (edits.length && !opening && settings.follow.jumpToFirst) {
      this.jumpLine = edits[0].sideStart;
      this.jumpIfVisible();
    }
    if (v.visible() && !document.hidden && !v.dirty) this.remember();
  }

  jumpIfVisible() {
    if (this.jumpLine == null || !this.view.visible()) return;
    const line = this.jumpLine;
    this.jumpLine = null;
    this.index = this.items.findIndex(i => i.line >= line);
    this.jump(this.items[this.index] || { line });
  }

  // 每个不同起始行取最内层块；连续新增的多个段落各自计时与跳转。
  paint() {
    this.detach(!this.canRead());
    const v = this.view;
    if (this.items.length && !v.stale && !v.gated && !v.dirty) {
      const blocks = [];
      const offset = v.data?.kind === 'markdown' ? 0 : 1;
      for (const node of v.content.querySelectorAll('[data-line]')) {
        const line = Number(node.dataset.line) - offset;
        if (blocks.length && blocks[blocks.length - 1].line === line) blocks.pop();
        blocks.push({ line, node });
      }
      // 渲染插件可能将脚注移到文末。
      blocks.sort((a,b) => a.line - b.line);
      const next = [];
      const byNode = new Map();
      for (const item of this.items) {
        let lo = 0, hi = blocks.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (blocks[mid].line <= item.line) lo = mid + 1; else hi = mid;
        }
        let start = Math.max(0, lo - 1);
        if (lo < blocks.length && blocks[lo].line < item.end && blocks[start].line < item.line
          && !(Number(blocks[start].node.dataset.lineEnd) - offset > item.line)) start = lo;
        if (item.kind === 'delete' && lo < blocks.length && blocks[start].line < item.line &&
            !(Number(blocks[start].node.dataset.lineEnd) - offset > item.line)) start = lo;
        for (let i = start; i === start || (i < blocks.length && blocks[i].line < item.end); i++) {
          const b = blocks[i];
          const block = b?.node || v.content;
          const node = block.matches('details.front-matter') ? block.querySelector('pre') || block : block;
          const key = item.kind === 'delete' ? 'delete' : 'text';
          let group = byNode.get(node);
          if (!group) { group = {}; byNode.set(node, group); }
          if (group[key]) { group[key].seen &&= !!item.seen; continue; }
          const blockEnd = (Number(b?.node.dataset.lineEnd) || (b?.line ?? 0) + offset + 1) - offset;
          let kind = item.kind;
          if (kind === 'add' && b && (b.line < item.line || blockEnd > item.end)) kind = 'modify';
          if (kind === 'delete' && b && b.line < item.line && item.line < blockEnd) kind = 'modify';
          const part = { ...item, kind, line: Math.max(item.line, b?.line ?? 0), end: Math.min(item.end, blocks[i+1]?.line ?? item.end), node };
          part.end = Math.max(part.line + 1, part.end);
          group[key] = part;
          next.push(part);
          if (item.kind === 'delete') break;
        }
      }
      this.items = next;
      for (const [node, group] of byNode) {
        const unread = Object.values(group).filter(i => !i.seen);
        if (!unread.length) continue;
        node.dataset.followKind = unread.map(i => i.kind).join(' ');
        this.nodes.set(node, unread);
        if (node.closest('details:not([open])')) {
          for (const item of unread) item.entered = null;
        }
        if (this.canRead()) this.observer.observe(node);
      }
    }
    this.status();
  }

  seen(node) {
    this.cancel(node);
    if (!this.canRead() || !node.isConnected || node.closest('details:not([open])')) return;
    const r = node.getBoundingClientRect(), pane = this.view.read.getBoundingClientRect();
    if (r.bottom <= pane.top || r.top >= pane.bottom || !r.height) return;
    const items = this.nodes.get(node) || [];
    const now = performance.now();
    for (const i of items) if (now - i.entered >= 1500) i.seen = true;
    const pending = items.filter(i => !i.seen);
    if (pending.length) { this.schedule(node, pending); return; }
    this.observer.unobserve(node);
    node.dataset.followSeen = 'true';
    this.status();
    if (this.items.every(i => i.seen)) this.since = null;
    this.remember();
  }

  remember() {
    const v = this.view;
    if (!v.baseHash || !this.canRead()) return;
    const pending = this.items.filter(i => !i.seen).map(({ line, end, kind }) => ({ line, end, kind }));
    this.progress = { path: v.tab.path, hash: v.baseHash, pending };
    if (!this.writing) this.writing = this.flushProgress();
  }

  async flushProgress() {
    // 同一屏多个区段同时读完时，合并等待中的回执，并保持不同版本的落盘顺序。
    while (this.progress) {
      const args = this.progress;
      this.progress = null;
      await invoke('follow_read', args).catch(report);
    }
    this.writing = null;
  }

  status() {
    const count = this.items.filter(i => !i.seen).length;
    this.view.tab.el?.classList.toggle('follow-unread', count > 0);
    this.banner.hidden = !(count && this.since) || this.view.dirty;
    if (!this.banner.hidden) {
      const d = new Date(this.since);
      const pad = n => String(n).padStart(2, '0');
      this.caption.textContent = `自 ${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} 以来有 ${count} 处改动`;
    }
  }

  jump(item) {
    if (item.node?.isConnected && this.view.tab.mode !== 'source') this.view.goToElement(item.node, { smooth: false });
    else { this.view.touch(); this.view.scrollToLine(item.line); }
  }

  step(dir) {
    if (!this.items.length || this.view.dirty) return false;
    const n = this.items.length;
    this.index = this.index < 0 ? (dir > 0 ? 0 : n-1) : (this.index + dir + n) % n;
    this.jump(this.items[this.index]);
    return true;
  }

  clear() {
    this.items = [];
    this.since = this.jumpLine = null;
    this.paint();
  }

  dispose() {
    this.detach();
    this.view.content.removeEventListener('toggle', this.onToggle, true);
    document.removeEventListener('visibilitychange', this.visibility);
  }
}
