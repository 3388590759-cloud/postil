import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { readingAvailable } from './reading.js';
import { el, sleep, textWalker, toast } from './util.js';

const SKIP = '[hidden],[aria-hidden="true"],button,svg,style,.code-head,.cmt-ins,.footnote-ref,.footnote-backref,.katex-mathml';
const TEXT_BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,td,th,pre,summary,div,blockquote';
const RATES = [[-5, '0.6×'], [-3, '0.8×'], [0, '1.0×'], [2, '1.2×'], [4, '1.5×'], [6, '1.8×']];
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'sentence' });

function* blockSentences(parts) {
  const full = parts.map(part => part.text).join('');
  let first = 0, last = 0;
  for (const { segment, index } of segmenter.segment(full)) {
    const text = segment.trim();
    if (!text) continue;
    const start = index + segment.length - segment.trimStart().length;
    const end = start + text.length;
    while (parts[first].end <= start) first++;
    last = Math.max(first, last);
    while (parts[last].end < end) last++;
    const a = parts[first], b = parts[last];
    const range = new Range();
    range.setStart(a.node, a.offset + start - a.start);
    range.setEnd(b.node, b.offset + end - b.start);
    yield { text, range };
  }
}

function* sentences(root, selection) {
  const walker = textWalker(root, SKIP, 'br');
  let previous = null, parts = [], size = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (selection && !selection.intersectsNode(node)) continue;
    if (node.nodeName === 'BR') {
      yield* blockSentences(parts);
      parts = [];
      size = 0;
      previous = null;
      continue;
    }
    const block = node.parentElement.closest(TEXT_BLOCK) || root;
    if (block !== previous && node.data.trim()) {
      yield* blockSentences(parts);
      parts = [];
      size = 0;
      previous = block;
    }
    if (block !== previous) continue;
    const offset = selection?.startContainer === node ? selection.startOffset : 0;
    const limit = selection?.endContainer === node ? selection.endOffset : node.data.length;
    const text = node.data.slice(offset, limit);
    if (text) {
      parts.push({ node, text, offset, start: size, end: size + text.length });
      size += text.length;
    }
  }
  yield* blockSentences(parts);
}

function* speechChunks(text) {
  while (text.length > 600) {
    let end = text.lastIndexOf(' ', 600);
    if (end < 300) end = /[\uD800-\uDBFF]/.test(text[599]) ? 599 : 600;
    yield text.slice(0, end);
    text = text.slice(end).trimStart();
  }
  if (text) yield text;
}

export class ReadingSpeech {
  constructor() {
    this.bar = el('div', 'reading-speech', { role: 'group', 'aria-label': uiText("reading-speech.speech-control") });
    this.status = el('span', '', { role: 'status' });
    this.rate = el('select', '', { 'aria-label': uiText("reading-speech.speech-speed") });
    for (const [value, text] of RATES) this.rate.append(el('option', '', { value, text }));
    this.rate.value = '0';
    try {
      const stored = localStorage.getItem('postil:reading-rate');
      if (RATES.some(([r]) => String(r) === stored)) this.rate.value = stored;
    } catch { /* 系统禁止本地存储时仍可临时调整 */ }
    this.rate.addEventListener('change', () => {
      try { localStorage.setItem('postil:reading-rate', this.rate.value); } catch { /* 忽略 */ }
    });
    const stop = el('button', 'reading-button', { type: 'button', text: uiText("main.stop-speaking") });
    stop.addEventListener('click', () => this.stop());
    this.bar.append(this.status, this.rate, stop);
    this.bar.hidden = true;
    document.body.append(this.bar);
  }

  get active() { return !!this.session; }

  retarget(view) {
    const s = this.session;
    if (s && (s.view !== view || s.sequence !== view.renderSeq || view.tab.mode === 'source')) this.stop();
  }

  async start(view, range = null) {
    if (!readingAvailable(view) || view.tab.mode === 'source') return;
    if (range && (range.collapsed || !view.content.contains(range.commonAncestorContainer))) return;
    if (range) window.getSelection()?.removeAllRanges();
    this.stop();
    const session = { view, sequence: view.renderSeq, native: this.platform === 'windows' };
    this.session = session;
    this.status.textContent = range ? uiText("main.speak-selection") : uiText("main.speak-full-text");
    this.bar.hidden = false;
    try {
      await this.pendingStop;
      let hasText = false;
      for (const sentence of sentences(view.content, range)) {
        if (this.session !== session) return;
        hasText = true;
        this.paint(view, sentence.range);
        for (const chunk of speechChunks(sentence.text)) {
          if (this.session !== session) return;
          await this.speak(session, chunk);
        }
      }
      if (!hasText && this.session === session) toast(uiText("reading-speech.no-text-to-read"));
    } catch (e) {
      if (this.session === session) toast(String(e), { error: true });
    } finally {
      if (this.session === session) this.stop();
    }
  }

  async speak(session, text) {
    const rate = Number(this.rate.value);
    const chinese = /\p{Script=Han}/u.test(text);
    if (session.native) {
      await invoke('reading_speech', { request: { action: 'speak', text, rate, chinese } });
      while (this.session === session) {
        await sleep(100);
        if (this.session !== session || await invoke('reading_speech', { request: { action: 'done' } })) return;
      }
      return;
    }
    const synth = window.speechSynthesis;
    const voices = synth?.getVoices().filter(v => v.localService) || [];
    const voice = voices.find(v => v.lang.toLowerCase().startsWith(chinese ? 'zh' : 'en')) || voices.find(v => v.default) || voices[0];
    if (!voice) throw new Error(uiText("reading-speech.no-offline-speaking-voice-available-in-the"));
    await new Promise((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = parseFloat(RATES.find(([value]) => rate === value)[1]);
      session.cancel = resolve;
      utterance.onend = resolve;
      utterance.onerror = () => reject(new Error(uiText("reading-speech.system-speak-failed")));
      synth.speak(utterance);
    });
    session.cancel = null;
  }

  paint(view, range) {
    const parent = range.startContainer.parentElement;
    for (let node = parent; node && node !== view.content; node = node.parentElement) {
      if (node.matches('details:not([open])') && !node.querySelector(':scope > summary')?.contains(parent)) node.open = true;
    }
    if (globalThis.Highlight && CSS.highlights) {
      const highlight = new Highlight(range);
      highlight.priority = 10;
      CSS.highlights.set('postil-reading-sentence', highlight);
    } else {
      this.block?.classList.remove('reading-speaking-block');
      this.block = parent.closest(TEXT_BLOCK);
      this.block?.classList.add('reading-speaking-block');
    }
    const viewport = view.read.getBoundingClientRect();
    const box = range.getClientRects()[0];
    if (box && (box.top < viewport.top + 12 || box.bottom > viewport.bottom - 64)) {
      view.read.scrollTop += box.top - viewport.top - view.read.clientHeight / 3;
    }
  }

  stop() {
    const s = this.session;
    if (!s) return;
    this.session = null;
    this.bar.hidden = true;
    CSS.highlights?.delete('postil-reading-sentence');
    this.block?.classList.remove('reading-speaking-block');
    this.block = null;
    if (s.native) this.pendingStop = invoke('reading_speech', { request: { action: 'stop' } }).catch(() => {});
    else { s.cancel?.(); window.speechSynthesis?.cancel(); }
  }
}
