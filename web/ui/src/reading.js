import { t as uiText } from './i18n.js';
import { appearance } from './appearance.js';
import { invoke } from './ipc.js';
import { renderMermaidBlocks } from './mermaid.js';
import { parseMarkdown, slugify } from './render.js';
import { el, hash, nextFrame, openDetails, pathKey, toast } from './util.js';
import { shortcutFor } from './shortcuts.js';

const HEADINGS = ':scope > :is(h1,h2,h3,h4)';
const FOCUS_BLOCKS = 'p,li,h1,h2,h3,h4,h5,h6,pre,table,summary,.mermaid-block,.math-block';

export function readingAvailable(view) {
  return !!(view?.data?.kind === 'markdown' && !view.gated && !view.error);
}

function repeatedKeys(keys) {
  const seen = new Set(), repeated = new Set();
  for (const key of keys) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

function sectionKeys(view) {
  const headings = [...view.content.querySelectorAll(HEADINGS)];
  if (!headings.length) return new Map();
  const text = view.text();
  const lines = text.split(/\r\n?|\n/);
  const signatures = headings.map((h, i) => {
    const start = Number(h.dataset.line);
    const next = Number(headings[i + 1]?.dataset.line);
    const end = Number.isInteger(next) ? Math.max(start + 1, next) : lines.length;
    const source = Number.isInteger(start) ? lines.slice(start, end).join('\n').trimEnd() : '';
    return JSON.stringify([h.localName, h.textContent.trim(), source.length, hash(source)]);
  });
  const repeated = repeatedKeys(signatures);
  const revision = repeated.size ? hash(text) : null;
  return new Map(headings.map((h, i) => {
    const key = signatures[i];
    // 完全相同的章节只在同一修订内按顺序区分。
    return [h, repeated.has(key) ? JSON.stringify([key, revision, i]) : key];
  }));
}

function savedSections(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return Array.isArray(value) ? new Set(value) : null;
  } catch { return null; }
}

function storeSections(key, sections) {
  try { localStorage.setItem(key, JSON.stringify([...sections])); } catch { /* 存储不可用时保留本次记录 */ }
}

function migrateSections(key, view) {
  const sections = new Set();
  const legacy = savedSections('postil:read-sections:' + pathKey(view.tab.path));
  if (!legacy) return sections;
  const headings = [...view.content.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const oldId = (h) => h.id || h.textContent.trim();
  const duplicates = repeatedKeys(headings.map(oldId));
  const names = repeatedKeys(headings.map(h => slugify(h.textContent)));
  for (const [heading, id] of view.readSectionKeys) {
    const old = oldId(heading);
    if (legacy.has(old) && !duplicates.has(old) && !names.has(slugify(heading.textContent))) sections.add(id);
  }
  storeSections(key, sections);
  return sections;
}

function speakerNotes(text) {
  const note = /^\s*<!--\s*note\s*:\s*([\s\S]*?)-->\s*$/i;
  const notes = [];
  for (const token of parseMarkdown(text)) {
    if (!token.map) continue;
    const line = token.map[0];
    if (token.type === 'html_block') {
      const match = token.content.match(note);
      if (match?.[1]) notes.push({ line, text: match[1].trim() });
    }
    for (const child of token.children || []) {
      if (child.type !== 'html_inline') continue;
      const match = child.content.match(note);
      if (match?.[1]) notes.push({ line: line + (child.postilLineOffset || 0), text: match[1].trim() });
    }
  }
  return notes;
}

function slidesFor(view) {
  const slides = [];
  let nodes = [], start = 0;
  for (const node of view.content.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && !node.textContent.trim()) continue;
    const tag = node.nodeName;
    const divider = tag === 'HR' && node.hasAttribute('data-line');
    if ((tag === 'H2' || divider) && nodes.length) {
      slides.push({ nodes, start, notes: [] });
      nodes = [];
      start = Number(node.dataset.line);
    }
    if (!divider) nodes.push(node);
  }
  if (nodes.length) slides.push({ nodes, start, notes: [] });
  let index = 0;
  for (const note of speakerNotes(view.text())) {
    while (slides[index + 1]?.start <= note.line) index++;
    slides[index]?.notes.push(note.text);
  }
  return slides;
}

function button(text, action, label = text) {
  const b = el('button', 'reading-button', { type: 'button', text, 'aria-label': label });
  b.addEventListener('click', action);
  return b;
}

export class ReadingView {
  constructor(onSections) {
    this.onSections = onSections;
    this.view = null;
    this.mode = null;
    this.frame = 0;
    this.schedule = () => {
      if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); });
    };
    this.pointer = (e) => {
      if (this.mode !== 'focus') return;
      const block = e.target.closest(FOCUS_BLOCKS);
      if (block && this.view.content.contains(block)) this.focusBlock(block);
    };
    this.scroll = () => { this.pinned = null; this.schedule(); };
    this.resize = new ResizeObserver(this.schedule);
    this.progress = el('div', 'reading-progress', {
      role: 'progressbar', 'aria-label': uiText("reading.reading-progress"), 'aria-valuemin': '0', 'aria-valuemax': '100',
    });
    this.progress.hidden = true;
    document.body.append(this.progress);
    window.addEventListener('storage', (e) => {
      if (!e.key || this.sectionKey !== e.key) return;
      this.view.readSections = savedSections(e.key) || new Set();
      this.onSections();
    });
  }

  available() { return readingAvailable(this.view); }

  setView(view) {
    if (this.view !== view) {
      if (this.mode) this.exit();
      this.view?.read.removeEventListener('scroll', this.scroll);
      this.view?.content.removeEventListener('pointerdown', this.pointer);
      this.resize.disconnect();
      this.watchSections(null);
      this.view = view;
      this.sectionKey = null;
      if (view) {
        view.read.addEventListener('scroll', this.scroll, { passive: true });
        view.content.addEventListener('pointerdown', this.pointer);
        this.resize.observe(view.read);
        this.resize.observe(view.content);
      }
    }
    if (this.mode === 'focus' && (!this.available() || view.tab.mode !== 'read')) this.exit();
    this.observeSections();
    this.schedule();
  }

  observeSections() {
    const v = this.view;
    const key = this.available() ? 'postil:read-sections-v2:' + pathKey(v.tab.path) : null;
    const changedFile = this.sectionKey !== key;
    const changed = changedFile || this.sectionSeq !== v?.renderSeq;
    if (changed) {
      this.sectionKey = key;
      this.sectionSeq = v?.renderSeq;
      if (v) {
        v.readSectionKeys = key ? sectionKeys(v) : null;
        if (changedFile) v.readSections = key ? savedSections(key) ?? migrateSections(key, v) : null;
        this.onSections();
      }
    }
    if (this.mode === 'present') return;
    const root = key && v.tab.mode !== 'source' ? v.read : null;
    if (changed || root !== this.sectionRoot) this.watchSections(root, v?.readSectionKeys);
  }

  watchSections(root, keys) {
    this.sections?.disconnect();
    this.sections = null;
    this.sectionRoot = root;
    if (!root || !keys?.size) return;
    const v = this.view, key = this.sectionKey;
    const observer = new IntersectionObserver((entries) => {
      if (this.sections !== observer) return;
      const now = entries.filter(e => e.isIntersecting && e.intersectionRect.height > 0)
        .map(e => keys.get(e.target)).filter(k => !v.readSections.has(k));
      if (!now.length) return;
      for (const k of savedSections(key) || []) v.readSections.add(k);
      for (const k of now) v.readSections.add(k);
      storeSections(key, v.readSections);
      this.onSections();
    }, { root });
    this.sections = observer;
    for (const h of keys.keys()) observer.observe(h);
  }

  rendered(view) {
    this.setView(view);
    if (this.mode === 'present') this.rebuildSlides();
  }

  update() {
    const v = this.view;
    this.progress.hidden = !this.available() || v.tab.mode === 'source' || !!this.mode;
    if (!this.progress.hidden) {
      const { content, read } = v;
      const end = content.getBoundingClientRect().bottom - read.getBoundingClientRect().top + read.scrollTop
        - parseFloat(getComputedStyle(content).paddingBottom) * (content.currentCSSZoom || v.tab.zoom || 1);
      const max = end - read.clientHeight;
      const progress = max <= 1 ? 1 : Math.max(0, Math.min(1, read.scrollTop / max));
      this.progress.style.setProperty('--reading-progress', progress);
      this.progress.setAttribute('aria-valuenow', Math.round(progress * 100));
    }
    if (this.mode !== 'focus') return;
    if (this.pinned && v.content.contains(this.pinned)) {
      this.focusBlock(this.pinned);
      return;
    }
    const { read, map } = v;
    const top = read.scrollTop;
    const line = map.yToLine(top + read.clientHeight * 0.35);
    const block = map.elementForLine(line)?.closest(FOCUS_BLOCKS);
    const visible = block && map.top(block) + block.getBoundingClientRect().height > top;
    this.focusBlock(visible ? block : map.elementForLine(map.yToLine(top + 2))?.closest(FOCUS_BLOCKS), false);
  }

  focusBlock(block, pin = true) {
    if (pin) this.pinned = block;
    if (block !== this.currentBlock) {
      this.currentBlock?.classList.remove('reading-focus-current');
      this.currentBlock = block;
    }
    block?.classList.add('reading-focus-current');
  }

  async toggle(mode) {
    if (this.transition) return;
    if (this.mode) {
      const same = this.mode === mode;
      await this.exit();
      if (same) return;
    }
    const v = this.view;
    if (!this.available()) { toast(uiText("reading.open-and-render-the-markdown-document-first")); return; }
    if (v.stale) v.update();
    const slides = mode === 'present' ? slidesFor(v) : [];
    if (mode === 'present' && !slides.length) { toast(uiText("reading.document-does-not-have-a-demonstrationable-body")); return; }
    const position = mode === 'present' && v.tab.mode !== 'source' ? { top: v.read.scrollTop, seq: v.renderSeq } : null;
    if (position) v.userTouched = true;
    this.transition = true;
    try {
      this.wasFullscreen = await invoke('reading_fullscreen', { fullscreen: true });
      if (v !== this.view || !this.available()) {
        if (!this.wasFullscreen) await invoke('reading_fullscreen', { fullscreen: false });
        return;
      }
      this.returnFocus = document.activeElement;
      this.mode = mode;
      document.body.classList.add(`reading-${mode}`);
      if (mode === 'present') {
        this.position = position;
        this.showPresentation(slides);
      }
      else {
        v.modeBeforeFocus = v.tab.mode;
        if (v.tab.mode !== 'read') v.setMode('read');
        v.read.focus({ preventScroll: true });
      }
      this.update();
    } catch (e) {
      toast(uiText("reading.unable-to-access-full-screen-1", e), { error: true });
    } finally {
      this.transition = false;
    }
  }

  async exit() {
    const mode = this.mode;
    if (!mode) return;
    const view = this.view;
    const position = this.position;
    this.position = null;
    this.mode = null;
    this.transition = true;
    document.body.classList.remove(`reading-${mode}`);
    this.layer?.remove();
    this.layer = null;
    this.slides = null;
    this.focusBlock(null);
    for (const node of this.inert || []) node.inert = false;
    this.inert = null;
    if (mode === 'focus' && view) {
      const previous = view.modeBeforeFocus;
      view.modeBeforeFocus = null;
      if (previous && !view.disposed && view.tab.mode === 'read') view.setMode(previous);
    }
    this.observeSections();
    this.schedule();
    this.returnFocus?.focus({ preventScroll: true });
    try {
      if (!this.wasFullscreen) await invoke('reading_fullscreen', { fullscreen: false });
      if (position) {
        await nextFrame();
        if (view === this.view && view.renderSeq === position.seq) view.read.scrollTop = position.top;
      }
    } catch (e) {
      toast(uiText("reading.cannot-restore-window-1", e), { error: true });
    } finally {
      this.transition = false;
    }
  }

  showPresentation(slides) {
    this.slides = slides;
    this.index = 0;
    this.showNotes = false;
    const layer = el('section', 'reading-presentation', { role: 'dialog', 'aria-modal': 'true', 'aria-label': uiText("main.presentation-mode") });
    this.layer = layer;
    this.slide = el('article', 'content reading-slide', { tabindex: '0', 'aria-label': uiText("reading.current-slide") });
    this.notes = el('aside', 'reading-notes', { 'aria-label': uiText("reading.remarks-by-presenters") });
    this.counter = el('span', 'reading-page-count', { 'aria-live': 'polite' });
    this.prev = button('‹', () => this.step(-1), uiText("reading.previous-page"));
    this.next = button('›', () => this.step(1), uiText("reading.next-page"));
    this.noteButton = button(uiText("reading.remarks-by-presenters"), () => this.toggleNotes());
    const controls = el('footer', 'reading-slide-controls');
    controls.append(this.prev, this.counter, this.next, this.noteButton, button(uiText("reading.quit-presentation"), () => this.exit()));
    layer.append(this.slide, this.notes, controls);
    this.inert = [...document.body.children].filter(n => !n.inert && !n.matches('script,style'));
    for (const node of this.inert) node.inert = true;
    document.body.append(layer);
    this.slide.addEventListener('click', (e) => {
      const link = e.target.closest('a[href]');
      if (!link) return;
      e.preventDefault();
      const href = link.getAttribute('href').trim();
      if (href.startsWith('#') && href.length > 1) this.slideAnchor(href.slice(1));
    });
    this.paintSlide();
    this.slide.focus();
  }

  slideAnchor(fragment) {
    const target = this.view.findAnchor(fragment);
    if (!target) return;
    const page = this.slides.findIndex(slide => slide.nodes.some(node => node.contains(target)));
    if (page < 0) return;
    if (page !== this.index) {
      this.index = page;
      this.paintSlide();
      this.slide.focus({ preventScroll: true });
    }
    const name = target.id || target.getAttribute('name');
    const clone = this.view.findAnchor(name ? encodeURIComponent(name) : fragment, this.slide);
    if (!clone) return;
    openDetails(clone);
    clone.scrollIntoView({ block: 'nearest' });
  }

  rebuildSlides() {
    const slides = slidesFor(this.view);
    if (!slides.length) { this.exit(); return; }
    this.slides = slides;
    this.index = Math.min(this.index, slides.length - 1);
    this.paintSlide(this.slide.scrollTop);
  }

  step(delta) {
    const next = Math.max(0, Math.min(this.index + delta, this.slides.length - 1));
    if (next === this.index) return;
    this.index = next;
    this.paintSlide();
  }

  paintSlide(top = 0) {
    const { nodes, notes } = this.slides[this.index];
    const content = document.createDocumentFragment();
    const keys = new Map();
    for (const node of nodes) {
      const clone = node.cloneNode(true);
      content.append(clone);
      const key = this.view.readSectionKeys?.get(node);
      if (key) keys.set(clone, key);
    }
    this.slide.replaceChildren(content);
    this.slide.querySelectorAll('.cmt-ins,.chart-hits').forEach(n => n.remove());
    this.slide.scrollTop = top;
    this.notes.textContent = notes.join('\n\n');
    this.notes.hidden = !this.showNotes || !notes.length;
    this.noteButton.disabled = !notes.length;
    this.noteButton.setAttribute('aria-pressed', String(this.showNotes && notes.length > 0));
    this.counter.textContent = `${this.index + 1} / ${this.slides.length}`;
    this.prev.disabled = this.index === 0;
    this.next.disabled = this.index === this.slides.length - 1;
    this.watchSections(this.slide, keys);
    this.refreshAppearance();
  }

  refreshAppearance() {
    if (this.slide) renderMermaidBlocks(this.slide.querySelectorAll('.mermaid-block'), appearance.theme, appearance.scheme);
  }

  toggleNotes() {
    if (this.noteButton.disabled) return;
    this.showNotes = !this.showNotes;
    this.notes.hidden = !this.showNotes;
    this.noteButton.setAttribute('aria-pressed', String(this.showNotes));
  }

  key(e) {
    if (!this.mode) return false;
    return this.command(shortcutFor(e, ['reading', this.mode]));
  }

  command(action) {
    if (action === 'leaveReading') this.exit();
    else if (action === 'slidePrev') this.step(-1);
    else if (action === 'slideNext') this.step(1);
    else if (action === 'slideNotes') this.toggleNotes();
    else return false;
    return true;
  }
}
