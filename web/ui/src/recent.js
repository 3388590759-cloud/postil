import { invoke } from './ipc.js';
import { el } from './util.js';

const GROUPS = [
  ['opened', '最近打开', '还没有打开过文件'],
  ['modified', '最近被修改', '还没有记录到文件修改'],
];
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

export class RecentFiles {
  constructor(box, openFile) {
    this.box = box;
    this.active = false;
    this.loading = false;
    this.pending = false;
    this.box.addEventListener('click', (event) => {
      const row = event.target.closest('button[data-path]');
      if (row) openFile(row.dataset.path);
    });
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    if (active) this.refresh();
  }

  async refresh() {
    if (!this.active) return;
    if (this.loading) { this.pending = true; return; }
    this.loading = true;
    try {
      const lists = await Promise.all(GROUPS.map(([group]) => invoke('recent_files', { group, limit: 50 })));
      if (this.active) this.render(lists);
    } catch (error) {
      if (this.active) this.box.replaceChildren(el('p', 'recent-empty', { role: 'status', text: '读取最近文件失败：' + String(error) }));
    } finally {
      this.loading = false;
      if (this.pending) { this.pending = false; this.refresh(); }
    }
  }

  render(lists) {
    const focused = this.box.contains(document.activeElement) ? document.activeElement : null;
    const frag = document.createDocumentFragment();
    let nextFocus;
    GROUPS.forEach(([group, title, empty], i) => {
      const section = el('section', 'recent-section', { 'aria-label': title, 'data-group': group });
      section.append(el('h2', 'recent-heading', { text: title }));
      if (!lists[i].length) section.append(el('p', 'recent-empty', { text: empty }));
      for (const { path, name, dir, at } of lists[i]) {
        const date = new Date(at);
        const row = el('button', 'recent-file', { type: 'button', 'data-path': path, title: path });
        row.append(el('span', 'recent-name', { text: name }),
          el('time', 'recent-time', { datetime: date.toISOString(), title: date.toLocaleString(), text: dateFormat.format(date) }),
          el('span', 'recent-dir', { text: dir }));
        section.append(row);
        if (focused?.dataset.path === path && focused.closest('section')?.dataset.group === group) nextFocus = row;
      }
      frag.append(section);
    });
    this.box.replaceChildren(frag);
    nextFocus?.focus({ preventScroll: true });
  }
}
