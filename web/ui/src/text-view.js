import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { settings } from './settings.js';
import { el, extname, fmtInt, toast } from './util.js';

export function textFormat(path) {
  const ext = extname(path);
  return ext === 'txt' || ext === 'log' ? ext : null;
}

export class TextControls {
  constructor(view, type) {
    this.view = view;
    this.type = type;
    this.page = view.tab.logPage === -1 ? null : view.tab.logPage ?? 0;
    this.follow = false;
    this.locked = false;
    this.generation = 0;
    this.bar = el('div', 'format-view-bar f10-text-bar');
    this.readOnly = this.button(uiText("main.read-only"), () => {
      this.locked = !this.locked;
      this.sync();
    });
    if (type === 'log') {
      this.prev = this.button(uiText("text-view.previous"), () => this.openPage((this.result?.index ?? 0) - 1));
      this.next = this.button(uiText("text-view.next-one"), () => this.openPage((this.result?.index ?? 0) + 1));
      this.jump = el('input', 'f10-log-jump', { type: 'number', min: '1', placeholder: uiText("text-view.block-number"), 'aria-label': uiText("text-view.block-number-jump-back-in-the-car") });
      this.jump.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || !this.result || !this.jump.value) return;
        e.preventDefault();
        const index = Math.floor(Number(this.jump.value)) - 1;
        this.openPage(Math.max(0, Math.min(this.result.pages - 1, index)));
      });
      this.bar.append(this.jump);
      this.end = this.button(uiText("text-view.to-the-end"), () => this.goEnd());
      this.tail = this.button(uiText("text-view.follow-the-end"), () => this.setFollow(!this.follow));
      this.status = el('span', 'format-view-info', { role: 'status' });
      this.bar.append(this.status);
    }
    view.src.prepend(this.bar);
  }

  button(text, action) {
    const b = el('button', 'format-view-btn', { type: 'button', text });
    b.addEventListener('click', action);
    this.bar.append(b);
    return b;
  }

  get readonly() { return this.locked || this.follow; }

  sync() {
    const v = this.view;
    const paged = !!v.data?.paged;
    this.readOnly.setAttribute('aria-pressed', String(v.isReadonly()));
    this.readOnly.disabled = paged || v.dirty || this.follow;
    if (this.type === 'log') {
      this.prev.hidden = this.next.hidden = this.jump.hidden = !paged;
      this.prev.disabled = this.follow || !this.result || this.result.index === 0;
      this.next.disabled = this.follow || !this.result || this.result.index + 1 >= this.result.pages;
      this.jump.disabled = this.follow || !this.result;
      this.tail.disabled = v.dirty;
      this.tail.setAttribute('aria-pressed', String(this.follow));
    }
    v.editor?.setReadOnly(v.isReadonly());
    v.hooks.status(v);
  }

  reset() {
    this.generation++;
    this.pending = null;
    this.result = null;
    if (!this.view.data?.paged) this.page = 0;
    this.sync();
    if (this.status) this.status.textContent = this.view.data?.paged ? uiText("text-view.reading-log") : '';
  }

  setFollow(value) {
    this.follow = value;
    clearInterval(this.timer);
    this.generation++;
    this.pending = null;
    this.sync();
    if (!value) return;
    this.goEnd();
    this.timer = setInterval(() => {
      if (!this.view.visible()) return;
      if (this.view.data?.paged) this.reload();
      else if (!this.view.data || !this.view.dirty) this.view.checkExternal({ force: true, reason: 'log-tail' });
    }, 1200);
  }

  async goEnd() {
    const v = this.view;
    if (v.data?.paged) return this.openPage(null, true);
    if (!v.dirty) await v.checkExternal({ force: true, reason: 'log-tail' });
    if (!v.disposed) {
      if (v.data?.paged) return this.openPage(null, true);
      this.scrollEnd();
    }
  }

  scrollEnd() {
    const ed = this.view.editor;
    if (ed) ed.setCursor(ed.doc.lines - 1, ed.doc.line(ed.doc.lines).length, { scroll: 'end', focus: false });
  }

  openPage(page, atEnd = false) {
    this.page = page;
    return this.readPage(atEnd, true);
  }

  reload({ automatic = false } = {}) {
    if (this.follow) this.page = null;
    return this.readPage(this.follow, false, automatic);
  }

  readPage(atEnd, navigate, automatic = false) {
    const v = this.view, d = v.data;
    if (!d?.paged || !v.editor) return Promise.resolve(false);
    if (this.pending && !navigate && (automatic || !this.pendingAutomatic)) return this.pending;
    const generation = ++this.generation;
    const current = () => {
      if (v.disposed || v.data !== d || generation !== this.generation) return false;
      if (!automatic || settings.follow?.autoReload !== false) return true;
      v.checkExternal({ reason: 'watch' });
      return false;
    };
    const encoding = v.tab.encoding || null;
    const p = invoke('read_log_page', { path: d.path, encoding, page: this.page }).then(async page => {
      if (!current()) return false;
      if (!page.paged) {
        const doc = await invoke('read_doc', { path: d.path, encoding });
        if (!current()) return false;
        // The file may have grown back across the threshold during the read.
        // applyExternalDoc then starts a fresh page read.
        v.applyExternalDoc(doc);
        if (atEnd && !doc.paged) this.scrollEnd();
        return true;
      }
      if (this.page != null) this.page = page.index;
      const changed = !this.result || this.result.start !== page.start || this.result.text !== page.text;
      if (changed) v.editor.reset(page.text, { preserveScroll: !navigate, keepSelection: !navigate });
      if (!this.result && !navigate && !atEnd) v.editor.scrollToLine(v.targetLine);
      if (atEnd && (navigate || changed || this.status.dataset.error)) this.scrollEnd();
      this.result = page;
      d.size = page.size;
      d.mtime = page.mtime;
      d.hash = page.hash;
      d.lossy = page.lossy;
      d.encoding = page.encoding;
      d.bom = page.bom;
      this.jump.max = page.pages;
      this.jump.value = this.page == null ? '' : page.index + 1;
      v.clearExternalState();
      delete this.status.dataset.error;
      const block = this.page == null ? uiText("text-view.end-of-document") : uiText("export.i-don-t-think-so") + fmtInt(page.index + 1) + ' / ' + fmtInt(page.pages) + uiText("text-view.blocks");
      const size = (page.size / 1024 / 1024).toFixed(1) + ' MB';
      this.status.textContent = block + ' · ' + size;
      const logPage = this.page ?? -1;
      if (v.tab.logPage !== logPage) {
        v.tab.logPage = logPage;
        v.hooks.changed(v, true);
      }
      this.sync();
      return changed;
    }).catch(error => {
      if (!current()) return false;
      const message = String(error);
      v.externalState = message === '文件不存在' ? 'deleted' : 'error';
      v.externalErr = message;
      this.status.dataset.error = '1';
      this.status.textContent = message;
      v.hooks.status(v);
      if (navigate) toast(message, { error: true });
      return false;
    }).finally(() => {
      if (this.pending === p) this.pending = null;
    });
    this.pending = p;
    this.pendingAutomatic = automatic;
    return p;
  }

  dispose() {
    this.generation++;
    clearInterval(this.timer);
    this.bar.remove();
  }
}
