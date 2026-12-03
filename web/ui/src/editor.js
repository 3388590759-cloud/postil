// 源码编辑器（F3-02）：CodeMirror 6 的封装，每个文档视图一个。
// - CodeMirror 按需加载（vendor/cm/editor.js，ES 模块 + 代码分割）；代码块里各语言的解析器用到才加载
// - Markdown 语法高亮（代码块按语言高亮、front matter 按 YAML）、行号、自动换行开关、撤销重做、括号匹配、中文输入法
// - 编辑器内部的换行统一是 \n。记下自上次保存以来的全部改动（ChangeSet），保存时没改动的地方逐字取原文，
//   原来的换行符（CRLF / LF / 混合）原样保留，只有改动的地方用文件的换行符（PRD 原则 2：不改写源码）
// - 查找替换由应用的查找栏驱动（find.js），这里提供 CodeMirror 搜索的接口；匹配高亮用 CodeMirror 自己的
import { t as uiText } from './i18n.js';
import { log } from './ipc.js';
import { toast } from './util.js';
import { settings } from './settings.js';
import { bindings, conflicting, keyboardChord } from './shortcuts.js';

let CM = null;
let loading = null;
/** 主题、高亮样式等，加载 CodeMirror 后建一次 */
let K = null;

export function loadEditor() {
  if (!loading) {
    loading = import('../vendor/cm/editor.js').then((m) => { CM = m; K = build(m); return m; }, (e) => { loading = null; throw e; });
  }
  return loading;
}

export const editorLoaded = () => !!CM;

const EOLS = { CRLF: '\r\n', LF: '\n', CR: '\r' };
export const eolString = (name) => EOLS[name] || '\n';

/** 混合换行的文件里，新输入的行用出现最多的那种换行 */
export function dominantEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const cr = (text.match(/\r(?!\n)/g) || []).length;
  const lf = (text.match(/(^|[^\r])\n/g) || []).length;
  if (crlf >= lf && crlf >= cr) return crlf ? 'CRLF' : 'LF';
  return lf >= cr ? 'LF' : 'CR';
}

/** 代码字号（与只读源码视图一致），乘以缩放比例 */
const FONT_PX = 13;
/** 查找时计数的上限（与阅读视图的查找一致） */
const FIND_LIMIT = 10000;

const editorCommands = {
  undo: 'undo', redo: 'redo', selectOccurrence: 'selectNextOccurrence', moveLineUp: 'moveLineUp', moveLineDown: 'moveLineDown',
  copyLineUp: 'copyLineUp', copyLineDown: 'copyLineDown', addCursorAbove: 'addCursorAbove', addCursorBelow: 'addCursorBelow',
  indentSelection: 'indentSelection', deleteLine: 'deleteLine', selectLine: 'selectLine', matchingBracket: 'cursorMatchingBracket',
  toggleComment: 'toggleComment', toggleBlockComment: 'toggleBlockComment', tabFocus: 'toggleTabFocusMode',
  insertBlankLine: 'insertBlankLine', insertLineBreak: 'insertNewlineAndIndent', undoSelection: 'undoSelection', redoSelection: 'redoSelection',
};
const formatCommands = ['bold', 'italic', 'link', 'formatTable'];
const cmKey = key => key.split('+').map((part, i, parts) => {
  if (i < parts.length - 1) return part === 'Ctrl' ? 'Mod' : part;
  if (['Up', 'Down', 'Left', 'Right'].includes(part)) return 'Arrow' + part;
  return part === 'Space' ? 'Space' : part.length === 1 ? part.toLowerCase() : part;
}).join('-');

function build(m) {
  m.Vim.defineEx('write', 'w', (cm, params) => {
    if (params.line != null || params.argString?.trim()) {
      toast(uiText("editor.the-vim-saving-command-with-file-name"), { error: true });
      return;
    }
    cm.cm6.dom.dispatchEvent(new Event('postil-vim-save', { bubbles: true }));
  });
  const { EditorView, HighlightStyle, tags: t, StateEffect, StateField, Decoration } = m;
  const theme = EditorView.theme({
    '&': { height: '100%', backgroundColor: 'var(--code-bg)', color: 'var(--code-fg)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6', overflow: 'auto' },
    '.cm-content': { padding: '16px 0', caretColor: 'var(--accent)' },
    '.cm-line': { padding: '0 24px 0 12px' },
    '.cm-gutters': { backgroundColor: 'var(--code-bg)', color: 'var(--muted)', border: 'none', paddingLeft: '8px' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 8px', minWidth: '28px', opacity: '.6' },
    '.cm-comment-mark': { color: 'var(--accent)', paddingInline: '3px', cursor: 'help', fontWeight: 'bold' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg)' },
    '.cm-activeLineGutter.cm-gutterElement': { opacity: '1' },
    '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent-soft) 75%, transparent)' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--selection) !important' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-soft)', outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)' },
    '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--c-danger-bg)' },
    '.cm-searchMatch': { backgroundColor: 'var(--find-bg)', borderRadius: '2px' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--find-cur-bg)', color: '#000' },
    // 查找栏是应用自己的（find.js），CodeMirror 的面板只是个看不见的占位，用来打开匹配高亮
    '.cm-panels-top': { display: 'none' },
    '.cm-panels-bottom': { backgroundColor: 'var(--code-bg)', color: 'var(--fg)', borderColor: 'var(--border)' },
    '.cm-vim-panel input': { color: 'var(--fg)' },
    '.cm-specialChar': { color: 'var(--c-danger)' },
    '.cm-flash': { animation: 'srcFlash 1.6s ease' },
  });
  const highlight = HighlightStyle.define([
    { tag: t.heading, fontWeight: '700', color: 'var(--heading)' },
    { tag: t.strong, fontWeight: '700', color: 'var(--strong)' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--muted)' },
    { tag: [t.link, t.url], color: 'var(--link)' },
    { tag: t.monospace, color: 'var(--ic-fg)' },
    { tag: t.quote, color: 'var(--quote-fg)' },
    // Markdown 的标记符号：# * ` > - 等
    { tag: [t.processingInstruction, t.contentSeparator], color: 'var(--muted)' },
    { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier, t.self], color: 'var(--hl-keyword)' },
    { tag: [t.string, t.special(t.string), t.regexp, t.character, t.escape], color: 'var(--hl-string)' },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--hl-comment)', fontStyle: 'italic' },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom, t.unit, t.literal], color: 'var(--hl-number)' },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.macroName], color: 'var(--hl-title)' },
    { tag: [t.typeName, t.className, t.namespace, t.standard(t.variableName), t.standard(t.tagName)], color: 'var(--hl-type)' },
    { tag: [t.propertyName, t.attributeName, t.labelName, t.special(t.variableName)], color: 'var(--hl-attr)' },
    { tag: [t.tagName, t.angleBracket, t.meta, t.documentMeta, t.annotation], color: 'var(--hl-meta)' },
    { tag: t.deleted, color: 'var(--hl-deletion)' },
    { tag: t.inserted, color: 'var(--hl-meta)' },
    { tag: t.invalid, color: 'var(--c-danger)' },
  ]);
  // 跳转到的行闪一下（双击跳源码、点击预览跳到源码）
  const flashEffect = StateEffect.define();
  const flashField = StateField.define({
    create: () => Decoration.none,
    update(deco, tr) {
      deco = deco.map(tr.changes);
      for (const e of tr.effects) {
        if (e.is(flashEffect)) deco = e.value == null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-flash' }).range(e.value)]);
      }
      return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const commentEffect = StateEffect.define();
  const commentField = StateField.define({
    create: () => m.RangeSet.empty,
    update(markers, tr) {
      const replace = tr.effects.find(effect => effect.is(commentEffect));
      return replace ? replace.value : markers.map(tr.changes);
    },
  });
  class CommentMarker extends m.GutterMarker {
    constructor(notes) {
      super();
      this.count = notes.length;
      this.title = notes.join('\n');
    }
    eq(other) { return this.count === other.count && this.title === other.title; }
    toDOM() {
      const marker = document.createElement('span');
      marker.className = 'cm-comment-mark';
      marker.textContent = this.count === 1 ? '●' : String(this.count);
      marker.title = this.title;
      marker.setAttribute('aria-label', this.title);
      return marker;
    }
  }
  return { theme, highlight, flashEffect, flashField, commentEffect, commentField, CommentMarker };
}

function zoomTheme(z) {
  return CM.EditorView.theme({ '&': { fontSize: `${Math.round(FONT_PX * (z || 1) * 100) / 100}px` } });
}

/** 两段文字公共前后缀之间的差异（to 是旧文里的位置）：替换文字、外部重载时映射选区都用它 */
function diffRange(cur, next) {
  const n = Math.min(cur.length, next.length);
  let a = 0;
  while (a < n && cur.charCodeAt(a) === next.charCodeAt(a)) a++;
  let b = 0;
  while (b < n - a && cur.charCodeAt(cur.length - 1 - b) === next.charCodeAt(next.length - 1 - b)) b++;
  return { from: a, to: cur.length - b, insert: next.slice(a, next.length - b) };
}

function languageFor(kind, lang) {
  if (kind === 'markdown') {
    // 代码块按语言高亮（@codemirror/language-data 按需加载各语言）；开头的 front matter 按 YAML 高亮
    return CM.yamlFrontmatter({ content: CM.markdown({ base: CM.markdownLanguage, codeLanguages: CM.languages, addKeymap: false }) });
  }
  if (lang === 'json') return CM.json();
  if (lang === 'yaml') return CM.yaml();
  return [];
}

export class SourceEditor {
  /**
   * @param o.parent    挂载的元素
   * @param o.text      初始内容（原文，换行符随意）
   * @param o.kind      markdown | mermaid | code
   * @param o.lang      kind = code 时的语言
   * @param o.readOnly  只读（如 .mdx）
   * @param o.wrap      自动换行
   * @param o.zoom      缩放比例
   * @param o.hooks     { change(ed), cursor(ed), focus(ed, has) }
   */
  constructor(o) {
    this.hooks = o.hooks || {};
    this.cfg = { kind: o.kind, lang: o.lang, readOnly: !!o.readOnly, wrap: !!o.wrap, zoom: o.zoom || 1, vim: !!o.vim };
    this.vimC = new CM.Compartment();
    this.wrapC = new CM.Compartment();
    this.roC = new CM.Compartment();
    this.zoomC = new CM.Compartment();
    this.langC = new CM.Compartment();
    this.keyC = new CM.Compartment();
    this.indentC = new CM.Compartment();
    /** 文档每变一次加一 */
    this.version = 0;
    this.flashT = 0;
    this.textVer = -1;
    this.textCache = '';
    this.dirtyVer = -1;
    this.dirtyVal = false;
    /** 保存进行中：保存开始时的文档和之后的改动（保存期间继续输入时，这些改动在保存后仍算未保存） */
    this.pending = null;
    /** 跟踪中的替换区间（应用修改建议后供撤销定位） */
    this.marks = new Set();
    /** 区分用户手动滚动与 CodeMirror 自身重测导致的 scrollTop 微调 */
    this.scrollGen = 0;
    this.userScrollSeq = 0;
    this.view = new CM.EditorView({ parent: o.parent, state: this.makeState(o.text) });
    const bump = () => { this.userScrollSeq++; };
    for (const ev of ['wheel', 'pointerdown', 'keydown', 'touchstart']) {
      this.view.scrollDOM.addEventListener(ev, bump, { passive: true });
    }
    this.markSaved();
  }

  /** selection：外部重载后映射到新文档的选区（可选） */
  makeState(text, selection) {
    const c = CM;
    const ext = [
      this.vimC.of(this.vimExtension()),
      c.lineNumbers(), c.highlightActiveLineGutter(), c.highlightSpecialChars(), c.history(), c.drawSelection(), c.dropCursor(),
      c.EditorState.allowMultipleSelections.of(true), c.indentOnInput(), c.syntaxHighlighting(K.highlight), c.bracketMatching(),
      c.rectangularSelection(), c.crosshairCursor(), c.highlightActiveLine(), c.scrollPastEnd(),
      this.keyC.of(this.editKeymap()),
      this.indentC.of(this.indentation()),
      c.search({ top: true, createPanel: () => ({ dom: document.createElement('div'), top: true }), scrollToMatch: (r) => c.EditorView.scrollIntoView(r, { y: 'center' }) }),
      K.flashField, K.commentField,
      c.gutter({ class: 'cm-comment-gutter', markers: view => view.state.field(K.commentField) }),
      this.wrapC.of(this.cfg.wrap ? c.EditorView.lineWrapping : []),
      this.roC.of(c.EditorState.readOnly.of(this.cfg.readOnly)),
      this.zoomC.of(zoomTheme(this.cfg.zoom)),
      this.langC.of(languageFor(this.cfg.kind, this.cfg.lang)),
      K.theme,
      c.EditorView.contentAttributes.of({ 'aria-label': uiText("docview.source") }),
      c.EditorView.updateListener.of((u) => this.onUpdate(u)),
    ];
    return c.EditorState.create({ doc: String(text ?? ''), selection, extensions: ext });
  }

  indentation() {
    const { indentSize, indentStyle } = settings.editor;
    const size = indentSize || 4;
    return [CM.EditorState.tabSize.of(indentStyle === 'tabs' ? size : 4), CM.indentUnit.of(indentStyle === 'tabs' ? '\t' : ' '.repeat(indentSize || 2))];
  }

  editKeymap() {
    const ids = [...Object.keys(editorCommands), ...formatCommands, 'indent', 'outdent'];
    const keys = ids.map(id => bindings(id).filter(key => !conflicting(id, key)));
    this.keySignature = JSON.stringify(keys);
    const stockHandlers = new Set([...Object.values(editorCommands).map(id => CM[id]), CM.indentMore, CM.indentLess, CM.selectParentSyntax]);
    const configured = [];
    const numpad = new Map();
    ids.forEach((id, i) => {
      for (const key of keys[i]) {
        const run = () => this.command(id, key);
        if (key.split('+').at(-1).startsWith('Numpad')) numpad.set(key, run);
        else configured.push({ key: cmKey(key), run });
      }
    });
    const backspace = { key: 'Backspace', run: () => this.cfg.kind === 'markdown' && CM.deleteMarkupBackward(this.view) };
    return [
      CM.Prec.highest(CM.EditorView.domEventHandlers({
        keydown: event => !!event.code?.startsWith('Numpad') && (numpad.get(keyboardChord(event))?.() ?? false),
      })),
      CM.keymap.of([...configured, backspace, ...CM.defaultKeymap, ...CM.historyKeymap].filter(entry => !stockHandlers.has(entry.run))),
    ];
  }

  applyPreferences() {
    const effects = [];
    const indentation = `${settings.editor.indentSize}/${settings.editor.indentStyle}`;
    if (this.indentSignature !== indentation) {
      this.indentSignature = indentation;
      effects.push(this.indentC.reconfigure(this.indentation()));
    }
    const previous = this.keySignature;
    const map = this.editKeymap();
    if (previous !== this.keySignature) effects.push(this.keyC.reconfigure(map));
    if (effects.length) this.view.dispatch({ effects });
  }

  command(id, key = '') {
    if (formatCommands.includes(id)) {
      return this.format(id) || (id === 'italic' && this.cfg.kind !== 'markdown' && CM.selectParentSyntax(this.view));
    }
    if (id === 'indent' || id === 'outdent') {
      const outdent = id === 'outdent';
      if ((!key || key.endsWith('Tab')) && this.cfg.kind === 'markdown' && CM.indentList(this.view, outdent)) return true;
      return (outdent ? CM.indentLess : CM.indentMore)(this.view);
    }
    if (id === 'insertLineBreak' && key !== 'Shift+Enter' && this.cfg.kind === 'markdown' && CM.insertNewlineContinueMarkup(this.view)) return true;
    return editorCommands[id] ? CM[editorCommands[id]](this.view) : false;
  }

  setCommentMarkers(rows) {
    const { doc } = this.view.state;
    const ranges = rows.filter(([line]) => line > 0 && line <= doc.lines)
      .map(([line, notes]) => new K.CommentMarker(notes).range(doc.line(line).from));
    const old = this.view.state.field(K.commentField);
    const next = CM.RangeSet.of(ranges, true);
    if (!CM.RangeSet.eq([old], [next])) this.view.dispatch({ effects: K.commentEffect.of(next) });
  }

  onUpdate(u) {
    if (u.docChanged) {
      for (const tr of u.transactions) {
        if (!tr.docChanged) continue;
        try {
          if (this.changes) this.changes = this.changes.compose(tr.changes);
        } catch (e) {
          // 不应发生；万一对不上，保存时整篇按文件的换行符输出（内容不会错）
          log('error', uiText("editor.the-editor-s-change-record-does-not", e));
          this.changes = null;
        }
        if (this.pending) {
          try { this.pending.after = this.pending.after.compose(tr.changes); } catch { this.pending.after = null; }
        }
        if (this.marks.size) {
          for (const m of this.marks) {
            if (m.touched) continue;
            const priorPaste = m.paste && tr.isUserEvent('input.paste.postil');
            tr.changes.iterChangedRanges((fromA, toA) => {
              if (priorPaste && fromA === m.from && toA === m.to) {
                // 同一选区发起的下一次粘贴接在上次插入内容之后。
                m.from = m.to;
              } else if (m.paste ? fromA < m.to && toA > m.from : fromA <= m.to && toA >= m.from) m.touched = true;
            });
            if (!m.touched) {
              const emptyPaste = m.paste && m.from === m.to;
              m.from = tr.changes.mapPos(m.from, emptyPaste && !priorPaste ? -1 : 1);
              m.to = emptyPaste ? m.from : tr.changes.mapPos(m.to, -1);
            }
          }
        }
      }
      this.version++;
      this.hooks.change && this.hooks.change(this);
    }
    if (u.selectionSet || u.docChanged) this.hooks.cursor && this.hooks.cursor(this);
    if (u.focusChanged) this.hooks.focus && this.hooks.focus(this, u.view.hasFocus);
  }

  get doc() { return this.view.state.doc; }

  /** 当前全文（换行为 \n） */
  text() {
    if (this.textVer !== this.version) {
      this.textCache = this.doc.toString();
      this.textVer = this.version;
    }
    return this.textCache;
  }

  /** 和上次保存（或打开）时的内容不同 */
  isDirty() {
    if (this.dirtyVer !== this.version) {
      const d = this.doc;
      this.dirtyVal = d.length !== this.base.length || !d.eq(this.base);
      this.dirtyVer = this.version;
    }
    return this.dirtyVal;
  }

  /** 当前内容作为新的基准（打开、保存成功后） */
  markSaved() {
    this.rawBase = null;
    this.base = this.doc;
    this.changes = CM.ChangeSet.empty(this.base.length);
    this.dirtyVer = -1;
  }

  // 草稿可自带逐行换行。它是还原原文的起点，脏状态仍与磁盘基准比较。
  useDraftRaw(raw, diskText = null) {
    if (diskText != null) {
      this.base = this.view.state.toText(diskText.replace(/\r\n?/g, '\n'));
      this.dirtyVer = -1;
    }
    this.rawBase = raw;
    this.changes = CM.ChangeSet.empty(this.doc.length);
  }

  /** 保存开始：记下这一刻的文档；之后的输入单独记，保存成功后仍算未保存 */
  beginSave() {
    this.pending = { doc: this.doc, rawBase: this.rawBase, changes: this.changes, after: CM.ChangeSet.empty(this.doc.length) };
  }

  endSave(ok) {
    const p = this.pending;
    this.pending = null;
    if (!ok || !p) return;
    this.rawBase = null;
    this.base = p.doc;
    this.changes = p.after;
    this.dirtyVer = -1;
  }

  /**
   * 要写进文件的全文。没改动的地方逐字取 baseRaw（上次保存或打开时文件里的原文），每一处原来的换行符都保留；
   * 改动的地方换行用 eol。override：用户转换过换行符时整篇按它输出。
   * 保存进行中时按保存开始那一刻的文档输出；live 为 true 时（备份）取当前的
   */
  rawText(baseRaw, eol, override, live = false) {
    const snap = this.pending && !live;
    const doc = snap ? this.pending.doc : this.doc;
    const changes = snap ? this.pending.changes : this.changes;
    baseRaw = (snap ? this.pending.rawBase : this.rawBase) ?? baseRaw;
    const sep = eolString(eol);
    if (override) return doc.sliceString(0, doc.length, eolString(override));
    if (!changes) return doc.sliceString(0, doc.length, sep);
    // 原文里每个 CRLF 在“换行统一为 \n 的文本”里的位置：把编辑器里的位置换算成原文里的位置
    const crlf = [];
    const re = /\r\n/g;
    for (let m = re.exec(baseRaw); m; m = re.exec(baseRaw)) crlf.push(m.index - crlf.length);
    const raw = (p) => {
      let lo = 0, hi = crlf.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (crlf[mid] < p) lo = mid + 1; else hi = mid; }
      return p + lo;
    };
    const out = [];
    let a = 0;
    changes.iterChanges((fromA, toA, fromB, toB, ins) => {
      out.push(baseRaw.slice(raw(a), raw(fromA)), ins.sliceString(0, ins.length, sep));
      a = toA;
    });
    out.push(baseRaw.slice(raw(a)));
    const text = out.join('');
    // 核对：还原出的全文统一换行后必须和编辑器里的一致；万一不一致，整篇按文件的换行符输出（内容不会错）
    if (text.replace(/\r\n?/g, '\n') !== doc.toString()) {
      log('error', uiText("editor.revert-line-breaks-as-originals-failed-to"));
      return doc.sliceString(0, doc.length, sep);
    }
    return text;
  }

  /** 将磁盘批注变更映射到当前草稿；CodeMirror 同时映射已有撤销操作。 */
  acceptInlineSave(raw) {
    const next = this.view.state.toText(raw.replace(/\r\n?/g, '\n'));
    if (this.base.eq(next)) return true;
    const disk = CM.ChangeSet.of(diffRange(this.base.toString(), next.toString()), this.base.length);
    const local = this.changes || CM.ChangeSet.of(diffRange(this.base.toString(), this.text()), this.base.length);
    // 同一段同时被双方替换时，保留完整本地草稿，让原有外部修改/合并流程处理。
    let overlaps = false;
    disk.iterChangedRanges((a, b) => local.iterChangedRanges((x, y) => {
      if (x < b && y > a || a === b && x < a && a < y) overlaps = true;
    }));
    if (overlaps) return false;
    const after = local.map(disk, true);
    this.view.dispatch({ changes: disk.map(local), annotations: CM.Transaction.addToHistory.of(false) });
    this.base = next;
    this.rawBase = null;
    this.changes = after;
    this.dirtyVer = -1;
    return true;
  }

  /** 整篇换成 text（只替换实际不同的中间一段，前后没变的部分和那里的换行符保持不动）。history：能否撤销 */
  replaceText(text, { history = true } = {}) {
    const next = String(text).replace(/\r\n?/g, '\n');
    const cur = this.text();
    if (cur === next) return false;
    this.view.dispatch({
      changes: diffRange(cur, next),
      annotations: history ? [] : [CM.Transaction.addToHistory.of(false)],
      userEvent: 'input.replace',
    });
    return true;
  }

  /**
   * 崩溃恢复、标签换窗口：重放备份里记下的改动（ChangeSet 的 JSON，相对上次保存的版本），
   * 改动记录照旧，保存时没改过的地方连同换行符原样保留。结果必须等于 text，对不上返回 false（调用方改为整段替换）
   */
  restoreChanges(json, text) {
    let cs;
    try { cs = CM.ChangeSet.fromJSON(json); } catch { return false; }
    if (cs.length !== this.base.length) return false;
    if (cs.apply(this.base).toString() !== String(text).replace(/\r\n?/g, '\n')) return false;
    // 恢复前又输入过：先回到上次保存的版本（可以撤销）
    if (this.isDirty()) this.replaceText(this.base.toString());
    this.view.dispatch({ changes: cs, userEvent: 'input.replace' });
    return true;
  }

  /**
   * 重新读取文件后（换编码重新解码、外部自动重载）：内容整体换掉，清空旧版本撤销记录，作为新的基准。
   * keepSelection：光标和选区按新旧全文的公共前后缀映射到新文档，留在原来那段文字上（改动区间内的落到改动处）
   */
  reset(text, { preserveScroll = true, keepSelection = false } = {}) {
    for (const m of this.marks) m.touched = true;
    this.marks.clear();
    const top = preserveScroll ? this.topLine() : 0;
    let selection;
    if (keepSelection) {
      const cur = this.text();
      const next = String(text ?? '').replace(/\r\n?/g, '\n');
      selection = this.view.state.selection.map(CM.ChangeSet.of(diffRange(cur, next), cur.length));
    }
    this.scrollGen++;
    this.view.setState(this.makeState(text, selection));
    this.version++;
    this.markSaved();
    if (preserveScroll) this.scrollToLine(top);
  }

  // ---------- 光标与滚动（行号从 0 开始） ----------
  cursor() {
    const s = this.view.state;
    const h = s.selection.main.head;
    const l = s.doc.lineAt(h);
    return { line: l.number - 1, col: h - l.from, selected: s.selection.ranges.reduce((n, r) => n + r.to - r.from, 0), lines: s.doc.lines };
  }

  /**
   * 光标放到第 line 行第 col 列。scroll：third 让这一行停在视口上部 1/3 处（双击跳源码），nearest 只在看不见时滚动；
   * flash：这一行闪一下
   */
  setCursor(line, col = 0, { scroll = 'third', flash = false, focus = true } = {}) {
    const v = this.view;
    const doc = v.state.doc;
    const l = doc.line(Math.max(1, Math.min(doc.lines, Math.floor(line) + 1)));
    const pos = l.from + Math.max(0, Math.min(col | 0, l.length));
    const effects = [];
    if (scroll) this.scrollGen++;
    if (scroll === 'third') effects.push(CM.EditorView.scrollIntoView(pos, { y: 'start', yMargin: Math.round(v.scrollDOM.clientHeight / 3) }));
    else if (scroll === 'nearest') effects.push(CM.EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 48 }));
    else if (scroll === 'end') effects.push(CM.EditorView.scrollIntoView(pos, { y: 'end' }));
    if (flash) effects.push(K.flashEffect.of(l.from));
    v.dispatch({ selection: { anchor: pos }, effects, userEvent: 'select' });
    if (focus) v.focus();
    if (flash) {
      clearTimeout(this.flashT);
      this.flashT = setTimeout(() => { if (this.view) this.view.dispatch({ effects: K.flashEffect.of(null) }); }, 1700);
    }
  }

  /** 视口顶部对应的源码行（从 0 开始，带小数：自动换行时一行很高，按在行内的比例） */
  topLine() {
    const v = this.view;
    const r = v.scrollDOM.getBoundingClientRect();
    if (!r.height) return this.lastTop || 0;
    const h = r.top - v.documentTop;
    if (h <= 0) return 0;
    const b = v.lineBlockAtHeight(h);
    const n = v.state.doc.lineAt(b.from).number - 1;
    return n + Math.max(0, Math.min(0.999, (h - b.top) / Math.max(1, b.height)));
  }

  /** 视口底部对应的源码行（从 0 开始，供 MCP get_reader_context 计算可见行范围） */
  bottomLine() {
    const v = this.view;
    const r = v.scrollDOM.getBoundingClientRect();
    if (!r.height) return this.lastTop || 0;
    const h = Math.max(0, r.bottom - v.documentTop - 2);
    const b = v.lineBlockAtHeight(h);
    return v.state.doc.lineAt(b.from).number - 1;
  }

  /**
   * 滚到第 line 行（可以带小数）在视口顶部。行高在 setState 后或远处未测量行（自动换行时）最初只是估算，
   * settle 时通过 CodeMirror 的 requestMeasure 在真实测量完成后校正，用户交互后立即停止
   */
  scrollToLine(line, { settle = true } = {}) {
    const v = this.view;
    const sd = v.scrollDOM;
    const r = sd.getBoundingClientRect();
    this.lastTop = Math.max(0, line);
    if (!r.height) return;
    const doc = v.state.doc;
    const n = Math.max(0, Math.min(doc.lines - 1, Math.floor(line)));
    const f = line >= doc.lines ? 0 : Math.max(0, Math.min(0.999, line - n));
    const gen = ++this.scrollGen;
    const userSeq = this.userScrollSeq;
    const computeY = () => {
      const curDoc = v.state.doc;
      const ln = Math.max(0, Math.min(curDoc.lines - 1, n));
      const b = v.lineBlockAt(curDoc.line(ln + 1).from);
      const docTop = v.documentTop - sd.getBoundingClientRect().top + sd.scrollTop;
      return Math.max(0, docTop + b.top + f * b.height);
    };
    sd.scrollTop = computeY();
    if (!settle) return;
    const adjust = (left) => {
      if (!this.view || this.scrollGen !== gen || this.userScrollSeq !== userSeq) return;
      v.requestMeasure({
        read: () => computeY(),
        write: (y) => {
          if (!this.view || this.scrollGen !== gen || this.userScrollSeq !== userSeq) return;
          const diff = Math.abs(sd.scrollTop - y);
          if (diff > 0.5) sd.scrollTop = y;
          if (left > 1) requestAnimationFrame(() => adjust(left - 1));
        },
      });
    };
    requestAnimationFrame(() => adjust(2));
  }

  get scrollTop() { return this.view.scrollDOM.scrollTop; }

  focus() { this.view.focus(); }
  /** 焦点在编辑器里（只看页面内的焦点：窗口不在前台时 CodeMirror 的 hasFocus 恒为 false） */
  hasFocus() {
    const a = document.activeElement;
    return !!a && this.view.dom.contains(a);
  }

  flashLine(line) { this.setCursor(line, 0, { scroll: false, flash: true, focus: false }); }

  // ---------- 设置 ----------
  setWrap(on) {
    if (this.cfg.wrap === !!on) return;
    this.cfg.wrap = !!on;
    const top = this.topLine();
    this.view.dispatch({ effects: this.wrapC.reconfigure(on ? CM.EditorView.lineWrapping : []) });
    this.scrollToLine(top);
  }

  setReadOnly(on) {
    if (this.cfg.readOnly === !!on) return;
    this.cfg.readOnly = !!on;
    this.view.dispatch({ effects: [this.roC.reconfigure(CM.EditorState.readOnly.of(!!on)), this.vimC.reconfigure(this.vimExtension())] });
  }

  vimExtension() { return this.cfg.vim && !this.cfg.readOnly ? CM.vim({ status: true }) : []; }

  setVim(on) {
    if (this.cfg.vim === !!on) return;
    this.cfg.vim = !!on;
    this.view.dispatch({ effects: this.vimC.reconfigure(this.vimExtension()) });
  }

  format(action) {
    return this.cfg.kind === 'markdown' && CM.markdownAction(this.view, action);
  }

  /** 另存为换了扩展名：按新的文档类型和语言高亮 */
  setLanguage(kind, lang) {
    if (this.cfg.kind === kind && this.cfg.lang === lang) return;
    Object.assign(this.cfg, { kind, lang });
    this.view.dispatch({ effects: this.langC.reconfigure(languageFor(kind, lang)) });
  }

  setZoom(z) {
    if (this.cfg.zoom === z) return;
    this.cfg.zoom = z;
    this.view.dispatch({ effects: this.zoomC.reconfigure(zoomTheme(z)) });
  }

  // ---------- 编辑命令（右键菜单） ----------
  selectedText() {
    const s = this.view.state;
    return s.selection.ranges.map((r) => s.sliceDoc(r.from, r.to)).join(s.lineBreak);
  }

  replaceSelection(text, userEvent = 'input.paste') {
    if (this.cfg.readOnly) return;
    this.scrollGen++;
    this.view.dispatch(this.view.state.replaceSelection(String(text)), { userEvent, scrollIntoView: true });
  }

  pasteRanges(marks, inserts) {
    const state = this.view.state;
    const changes = marks.map(({ from, to }, i) => ({ from, to, insert: inserts[i] }));
    const selection = state.selection;
    if (selection.ranges.length === marks.length && selection.ranges.every((r, i) => r.from === marks[i].from && r.to === marks[i].to)) {
      let i = 0;
      const edit = state.changeByRange(r => {
        const change = changes[i++];
        return { changes: change, range: CM.EditorSelection.cursor(r.from + state.toText(change.insert).length) };
      });
      this.view.dispatch(edit, { userEvent: 'input.paste.postil', scrollIntoView: true });
    } else {
      this.view.dispatch({ changes, userEvent: 'input.paste.postil' });
    }
  }

  /** 把 from–to（编辑器里的位置，换行为 \n）换成 insert：应用修改建议（F4-04），可以用 Ctrl+Z 撤销 */
  applyChange(from, to, insert) {
    if (this.cfg.readOnly) return false;
    const len = this.view.state.doc.length;
    from = Math.max(0, Math.min(len, from));
    to = Math.max(from, Math.min(len, to));
    return this.applyChanges([{ from, to, insert: String(insert).replace(/\r\n?/g, '\n') }]);
  }

  /** 一次源码操作，共用一个撤销步骤。 */
  applyChanges(changes) {
    if (this.cfg.readOnly) return false;
    this.view.dispatch({ changes, userEvent: 'input.replace' });
    return true;
  }

  /** 跟踪文档里的一段范围（应用修改建议后的替换区间）：区间外的编辑自动平移，触及区间本身则置 touched */
  trackRange(from, to, { paste = false } = {}) {
    const m = { from, to, paste, touched: false, release: () => this.marks.delete(m) };
    this.marks.add(m);
    return m;
  }

  /** 光标在屏幕上的位置（新建批注的输入框靠着它）；看不见时返回 null */
  cursorRect() {
    const r = this.view.coordsAtPos(this.view.state.selection.main.head);
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: Math.max(1, r.right - r.left), height: r.bottom - r.top } : null;
  }

  undo() { return CM.undo(this.view); }
  redo() { return CM.redo(this.view); }
  canUndo() { return CM.undoDepth(this.view.state) > 0; }
  canRedo() { return CM.redoDepth(this.view.state) > 0; }
  selectAll() { CM.selectAll(this.view); this.view.focus(); }

  // ---------- 查找替换（由应用的查找栏驱动） ----------
  /** 设定查找条件并打开匹配高亮；返回条件是否有效（正则写错时无效） */
  setFind({ search, caseSensitive = false, regexp = false, replace = '' }) {
    const q = new CM.SearchQuery({ search: search || '', caseSensitive, regexp, literal: !regexp, replace });
    if (!CM.searchPanelOpen(this.view.state)) CM.openSearchPanel(this.view);
    this.view.dispatch({ effects: CM.setSearchQuery.of(q) });
    return q.valid;
  }

  /** 选中 pos 处或之后的第一个匹配（到末尾就从头找），滚到视口中部 */
  findFrom(pos) {
    const s = this.view.state;
    const q = CM.getSearchQuery(s);
    if (!q.valid || !q.search) return false;
    let r = q.getCursor(s, pos).next();
    if (r.done) r = q.getCursor(s, 0).next();
    if (r.done) return false;
    this.scrollGen++;
    this.view.dispatch({ selection: { anchor: r.value.from, head: r.value.to }, effects: CM.EditorView.scrollIntoView(r.value.from, { y: 'center' }), userEvent: 'select.search' });
    return true;
  }

  /** 视口顶部那一行的开头：查找从正在看的位置开始 */
  viewportStart() {
    const v = this.view;
    const h = v.scrollDOM.getBoundingClientRect().top - v.documentTop;
    return h <= 0 ? 0 : v.lineBlockAtHeight(h).from;
  }

  findStep(dir) {
    this.scrollGen++;
    return dir < 0 ? CM.findPrevious(this.view) : CM.findNext(this.view);
  }

  /** 匹配数（最多 FIND_LIMIT）和当前选中的是第几个 */
  matchInfo() {
    const s = this.view.state;
    const q = CM.getSearchQuery(s);
    if (!q.search) return { count: 0, index: -1, capped: false, valid: true, current: null };
    if (!q.valid) return { count: 0, index: -1, capped: false, valid: false, current: null };
    const sel = s.selection.main;
    const cur = q.getCursor(s);
    let count = 0, index = -1, capped = false;
    for (let r = cur.next(); !r.done; r = cur.next()) {
      if (count >= FIND_LIMIT) { capped = true; break; }
      if (r.value.from === sel.from && r.value.to === sel.to) index = count;
      count++;
    }
    return { count, index, capped, valid: true, current: index >= 0 ? s.sliceDoc(sel.from, sel.to) : null };
  }

  replaceOne() { return !this.cfg.readOnly && CM.replaceNext(this.view); }

  /** 全部替换，返回实际替换的处数（不受查找计数上限 FIND_LIMIT 限制） */
  replaceAll() {
    if (this.cfg.readOnly) return 0;
    const s = this.view.state;
    const q = CM.getSearchQuery(s);
    if (!q.search || !q.valid) return 0;
    let n = 0;
    for (const cur = q.getCursor(s); !cur.next().done;) n++;
    CM.replaceAll(this.view);
    return n;
  }

  closeFind() {
    if (CM.searchPanelOpen(this.view.state)) CM.closeSearchPanel(this.view);
  }

  findOpen() { return CM.searchPanelOpen(this.view.state); }

  destroy() {
    for (const m of this.marks) m.touched = true;
    this.marks.clear();
    clearTimeout(this.flashT);
    this.view.destroy();
    this.view = null;
  }
}
