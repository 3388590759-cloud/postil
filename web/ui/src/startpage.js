// 起始页：没有标签或“新标签页”时显示。打开文件、最近打开、工作区里的文件
import { invoke } from './ipc.js';
import { el, basename, toast } from './util.js';
import { VERSION } from './version.js';

export class StartPage {
  constructor(mgr) {
    this.mgr = mgr;
    this.el = el('section', 'doc start');
    this.dir = null;
    this.seq = 0;
    this.recent = [];
    this.recentSeq = 0;
  }

  async refresh() {
    const seq = ++this.seq;
    const ws = this.mgr.workspace;
    if (!ws) this.dir = null;
    else if (!this.dir || !this.dir.toLowerCase().startsWith(ws.toLowerCase())) this.dir = ws;
    const [, entries] = await Promise.all([
      this.refreshRecent(),
      this.dir ? invoke('list_dir', { path: this.dir }).catch((e) => ({ error: String(e) })) : Promise.resolve(null),
    ]);
    if (seq !== this.seq) return;
    this.render(entries);
  }

  async refreshRecent() {
    const seq = ++this.recentSeq;
    const rows = await invoke('recent_files', { group: 'opened', limit: 12 }).catch(() => null);
    if (seq !== this.recentSeq || !rows) return;
    if (rows.length === this.recent.length && rows.every((r, i) => r.path === this.recent[i].path)) return;
    this.recent = rows;
    if (this.recentList) this.renderRecent();
  }

  renderRecent() {
    const list = this.recentList;
    list.replaceChildren();
    if (!this.recent.length) list.append(el('li', 'start-empty', { text: '还没有打开过文件。把 .md 文件拖进窗口也可以打开。' }));
    for (const r of this.recent) list.append(this.item(r.name, r.dir, () => this.mgr.openRecent(r.path, { fromStart: true }), false, r.path));
  }

  render(entries) {
    const box = el('div', 'start-inner');
    const head = el('div', 'start-head');
    head.append(el('h1', '', { text: 'Postil' }), el('span', 'start-ver', { text: 'v' + VERSION }));
    box.append(head, el('p', 'start-sub', { text: 'AI 写的 Markdown，在这里读、批、改、发。' }));

    const acts = el('div', 'start-actions');
    acts.append(
      this.button('打开文件…', 'Ctrl+O', () => this.mgr.cmd('open')),
      this.button('打开文件夹…', 'Ctrl+Shift+O', () => this.mgr.cmd('openFolder')),
      this.button('新建窗口', 'Ctrl+Shift+N', () => this.mgr.cmd('newWindow')),
      this.button('欢迎文档', '演示', () => this.mgr.cmd('welcome')),
    );
    box.append(acts);

    if (entries) {
      const sec = el('div', 'start-sec');
      const ws = this.mgr.workspace;
      const title = el('h2', '', { text: '工作区 · ' + basename(ws) });
      title.title = ws;
      sec.append(title);
      const list = el('ul', 'start-list');
      if (this.dir && ws && this.dir.length > ws.length) {
        list.append(this.item('..', '上一级', () => { this.dir = this.dir.replace(/[\\/][^\\/]+[\\/]?$/, ''); this.refresh(); }, true));
      }
      if (entries.error) list.append(el('li', 'start-empty', { text: entries.error }));
      else if (!entries.length) list.append(el('li', 'start-empty', { text: '这个文件夹里没有受支持的文件' }));
      else for (const e of entries) {
        list.append(this.item(e.name, '', () => {
          if (e.dir) { this.dir = e.path; this.refresh(); } else this.mgr.openFromStart(e.path);
        }, e.dir, e.path));
      }
      sec.append(list);
      box.append(sec);
    }

    const sec = el('div', 'start-sec');
    sec.append(el('h2', '', { text: '最近打开' }));
    this.recentList = el('ul', 'start-list');
    this.renderRecent();
    sec.append(this.recentList);
    box.append(sec);
    this.el.replaceChildren(box);
  }

  button(label, kbd, fn) {
    const b = el('button', 'start-btn', { type: 'button' });
    b.append(el('span', '', { text: label }), el('kbd', '', { text: kbd }));
    b.addEventListener('click', () => { try { fn(); } catch (e) { toast(String(e), { error: true }); } });
    return b;
  }

  item(name, sub, fn, dir, title) {
    const li = el('li', 'start-item' + (dir ? ' dir' : ''));
    li.append(el('span', 'start-name', { text: name }));
    if (sub) li.append(el('span', 'start-dir', { text: sub }));
    if (title) li.title = title;
    li.addEventListener('click', fn);
    return li;
  }
}
