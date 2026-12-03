import { invoke } from './ipc.js';
import { el } from './util.js';
import { getLanguage, t as uiText } from './i18n.js';

const groups = () => [
  ['opened', uiText("recent.recently-opened"), uiText("recent.file-not-opened-yet")],
  ['modified', uiText("recent.recently-modified"), uiText("recent.no-file-changes-recorded-yet")],
];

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
      const lists = await Promise.all(groups().map(([group]) => invoke('recent_files', { group, limit: 50 })));
      if (this.active) this.render(lists);
    } catch (error) {
      if (this.active) this.box.replaceChildren(el('p', 'recent-empty', { role: 'status', text: uiText("recent.load-failed") + String(error) }));
    } finally {
      this.loading = false;
      if (this.pending) { this.pending = false; this.refresh(); }
    }
  }

  render(lists) {
    this.lists = lists;
    const locale = getLanguage();
    const dateFormat = new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    const focused = this.box.contains(document.activeElement) ? document.activeElement : null;
    this.box.querySelector('[role="status"]')?.remove();
    groups().forEach(([group, title, empty], i) => {
      let section = this.box.querySelector(`[data-group="${group}"]`);
      if (!section) {
        section = el('section', 'recent-section', { 'aria-label': title, 'data-group': group });
        section.append(el('h2', 'recent-heading', { text: title }), el('p', 'recent-empty', { text: empty }));
        this.box.append(section);
      }
      const placeholder = section.querySelector('.recent-empty');
      section.setAttribute('aria-label', title);
      section.querySelector('.recent-heading').textContent = title;
      placeholder.textContent = empty;
      placeholder.hidden = !!lists[i].length;
      const rows = new Map([...section.querySelectorAll('button')].map(row => [row.dataset.path, row]));
      const keep = new Set(lists[i].map(item => item.path));
      for (const [key, row] of rows) if (!keep.has(key)) row.remove();
      let previous = placeholder;
      for (const { path, name, dir, at } of lists[i]) {
        let row = rows.get(path);
        if (!row) {
          row = el('button', 'recent-file', { type: 'button', 'data-path': path, title: path });
          row.append(el('span', 'recent-name', { text: name }), el('time', 'recent-time'), el('span', 'recent-dir', { text: dir }));
        }
        if (row.dataset.at !== String(at) || row.dataset.locale !== locale) {
          row.dataset.at = String(at);
          row.dataset.locale = locale;
          const date = new Date(at);
          const time = row.querySelector('time');
          time.dateTime = date.toISOString();
          time.title = date.toLocaleString(locale);
          time.textContent = dateFormat.format(date);
        }
        if (row !== previous.nextElementSibling) previous.after(row);
        previous = row;
      }
    });
    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  }

  refreshCopy() {
    if (this.lists) this.render(this.lists);
  }
}
