import { appearance } from './appearance.js';
import { invoke } from './ipc.js';
import { renderMermaidBlocks } from './mermaid.js';
import { parseMarkdown } from './render.js';
import { el, nextFrame, pathKey, toast } from './util.js';

const HEADINGS = ':scope > :is(h1,h2,h3,h4)';
const FOCUS_BLOCKS = 'p,li,h1,h2,h3,h4,h5,h6,pre,table,summary,.mermaid-block,.math-block';

export function readingAvailable(view) {
  return !!(view?.data?.kind === 'markdown' && !view.gated && !view.error);
}

export function readingSectionKey(heading) {
  return heading.id || heading.textContent.trim();
}

function savedSections(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { return new Set(); }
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
      role: 'progressbar', 'aria-label': '阅读进度', 'aria-valuemin': '0', 'aria-valuemax': '100',
    });
    this.progress.hidden = true;
    document.body.append(this.progress);
    window.addEventListener('storage', (e) => {
      if (!this.view || this.sectionStore() !== e.key) return;
      this.view.readSections = savedSections(e.key);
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
      this.sections?.disconnect();
      this.view = view;
      this.sectionObserverKey = null;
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

  sectionStore() { return `postil:read-sections:${pathKey(this.view.tab.path)}`; }

  observeSections() {
    const v = this.view;
    const key = this.available() ? this.sectionStore() : null;
    const observe = !!key && v.tab.mode !== 'source' && this.mode !== 'present';
    if (key === this.sectionObserverKey && this.sectionSeq === v?.renderSeq && observe === this.observing) return;
    this.sections?.disconnect();
    this.sectionObserverKey = key;
    this.sectionSeq = v?.renderSeq;
    this.observing = observe;
    if (!key) return;
    v.readSections = savedSections(key);
    this.onSections();
    if (!observe) return;
    const observer = new IntersectionObserver((entries) => {
      if (this.sections !== observer || this.view !== v || v.tab.mode === 'source' || this.mode === 'present') return;
      const now = entries.filter(e => e.isIntersecting && e.intersectionRect.height > 0)
        .map(e => readingSectionKey(e.target)).filter(k => k && !v.readSections.has(k));
      if (!now.length) return;
      for (const k of savedSections(key)) v.readSections.add(k);
      for (const k of now) v.readSections.add(k);
      try { localStorage.setItem(key, JSON.stringify([...v.readSections])); } catch { /* 存储不可用时仍保留本次记录 */ }
      this.onSections();
    }, { root: v.read });
    this.sections = observer;
    for (const h of v.content.querySelectorAll(HEADINGS)) observer.observe(h);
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
    if (this.pinned && v.content.contains(this.pinned)) return;
    const { read, map } = v;
    const top = read.scrollTop;
    const line = map.yToLine(top + read.clientHeight * 0.35);
    const block = map.elementForLine(line)?.closest(FOCUS_BLOCKS);
    const visible = block && map.top(block) + block.getBoundingClientRect().height > top;
    this.focusBlock(visible ? block : map.elementForLine(map.yToLine(top + 2))?.closest(FOCUS_BLOCKS), false);
  }

  focusBlock(block, pin = true) {
    if (pin) this.pinned = block;
    if (block === this.currentBlock) return;
    this.currentBlock?.classList.remove('reading-focus-current');
    this.currentBlock = block;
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
    if (!this.available()) { toast('请先打开并渲染 Markdown 文档'); return; }
    if (v.stale) v.update();
    const slides = mode === 'present' ? slidesFor(v) : [];
    if (mode === 'present' && !slides.length) { toast('文档没有可演示的正文'); return; }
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
        this.observeSections();
        this.showPresentation(slides);
      }
      else {
        this.previousMode = v.tab.mode;
        if (v.tab.mode !== 'read') v.setMode('read');
        v.read.focus({ preventScroll: true });
      }
      this.update();
    } catch (e) {
      toast(`无法进入全屏：${e}`, { error: true });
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
    if (mode === 'focus' && view?.tab.mode === 'read' && this.previousMode !== 'read') view.setMode(this.previousMode);
    this.previousMode = null;
    this.sectionObserverKey = null;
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
      toast(`无法恢复窗口：${e}`, { error: true });
    } finally {
      this.transition = false;
    }
  }

  showPresentation(slides) {
    this.slides = slides;
    this.index = 0;
    this.showNotes = false;
    const layer = el('section', 'reading-presentation', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '演示模式' });
    this.layer = layer;
    this.slide = el('article', 'content reading-slide', { tabindex: '0', 'aria-label': '当前幻灯片' });
    this.notes = el('aside', 'reading-notes', { 'aria-label': '演讲者备注' });
    this.counter = el('span', 'reading-page-count', { 'aria-live': 'polite' });
    this.prev = button('‹', () => this.step(-1), '上一页');
    this.next = button('›', () => this.step(1), '下一页');
    this.noteButton = button('演讲者备注', () => this.toggleNotes());
    const controls = el('footer', 'reading-slide-controls');
    controls.append(this.prev, this.counter, this.next, this.noteButton, button('退出演示', () => this.exit()));
    layer.append(this.slide, this.notes, controls);
    this.inert = [...document.body.children].filter(n => !n.inert && !n.matches('script,style'));
    for (const node of this.inert) node.inert = true;
    document.body.append(layer);
    this.slide.addEventListener('click', (e) => {
      const link = e.target.closest('a[href]');
      if (!link) return;
      e.preventDefault();
      const hash = link.hash.slice(1);
      if (link.getAttribute('href').startsWith('#') && hash) {
        const target = [...this.slide.querySelectorAll('[id]')].find(n => n.id === hash || encodeURIComponent(n.id) === hash);
        target?.scrollIntoView({ block: 'nearest' });
      }
    });
    this.paintSlide();
    this.slide.focus();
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
    for (const node of nodes) content.append(node.cloneNode(true));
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
    renderMermaidBlocks(this.slide.querySelectorAll('.mermaid-block:not([data-rendered])'), appearance.theme, appearance.scheme);
  }

  toggleNotes() {
    if (this.noteButton.disabled) return;
    this.showNotes = !this.showNotes;
    this.notes.hidden = !this.showNotes;
    this.noteButton.setAttribute('aria-pressed', String(this.showNotes));
  }

  key(e) {
    if (!this.mode) return false;
    if (e.key === 'Escape' || (this.mode === 'focus' && e.key === 'F11')) this.exit();
    else if (this.mode === 'present' && ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(e.key)) {
      this.step(['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 1);
    } else if (this.mode === 'present' && e.code === 'KeyN' && !e.ctrlKey && !e.altKey && !e.metaKey) this.toggleNotes();
    else return false;
    return true;
  }
}
