// Markdown → 安全 HTML：markdown-it 插件链 + 源码行号 + 提示卡片 + 中文换行 + DOMPurify
import { t as uiText } from './i18n.js';
import { settings } from './settings.js';
// 从 MdReader 0.2 迁移；本地资源改走 Tauri 的 asset 协议，链接点击由 docview.js 统一处理
import { esc, hash } from './util.js';
import { useExtensions } from './markdown_extensions.js';
import { fileSrc } from './ipc.js';

const { MarkdownIt, anchor, taskLists, footnote, frontMatter, cjkFriendly, katexPlugin, katex, hljs, DOMPurify } = window.PostilV;

// ---------- 路径 ----------
const ABS_WIN = /^[a-zA-Z]:[\\/]/;
const UNC = /^(\\\\|\/\/)[^\\/]/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** 把相对路径拼到目录上，处理 . 和 ..；分隔符跟随 base */
export function joinPath(base, rel) {
  const win = /\\/.test(base) || ABS_WIN.test(base);
  const sep = win ? '\\' : '/';
  const isUnc = UNC.test(base);
  const parts = String(base || '').split(/[\\/]/).filter((p, i) => p !== '' || i === 0);
  for (const seg of String(rel).split(/[\\/]/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (parts.length > (isUnc ? 3 : 1)) parts.pop(); continue; }
    parts.push(seg);
  }
  let out = parts.join(sep);
  if (isUnc && !out.startsWith(sep + sep)) out = sep + sep + out.replace(/^[\\/]+/, '');
  if (!win && !out.startsWith('/')) out = '/' + out;
  return out;
}

/** 文档里的本地引用（相对 / 绝对 / file:）→ 绝对路径；不是本地路径返回 null */
export function toLocalPath(ref, baseDir) {
  if (!ref) return null;
  let s = String(ref).trim();
  if (s.startsWith('#')) return null;
  if (/^file:/i.test(s)) {
    s = safeDecode(s.replace(/^file:\/*/i, ''));
    if (/^[a-zA-Z]:/.test(s)) return s.replace(/\//g, '\\');
    return /^\//.test(ref.replace(/^file:\/\//i, '')) && !/^[a-zA-Z]:/.test(s) ? '/' + s : '\\\\' + s.replace(/\//g, '\\');
  }
  s = safeDecode(s);
  if (ABS_WIN.test(s)) return s.replace(/\//g, '\\');
  if (UNC.test(s)) return s.replace(/\//g, '\\');
  if (s.startsWith('/') && !/\\/.test(baseDir || '')) return s;
  if (SCHEME.test(s)) return null;
  if (!baseDir) return null;
  return joinPath(baseDir, s);
}

export function splitHash(ref) {
  const i = ref.indexOf('#');
  return i < 0 ? [ref, ''] : [ref.slice(0, i), ref.slice(i + 1)];
}

// 在解码之前分隔 URL，避免把文件名中的 %23、%25 当成分隔符。
export function splitHref(ref) {
  const [p, fragment] = splitHash(ref);
  const i = p.indexOf('?');
  return { path: i < 0 ? p : p.slice(0, i), query: i < 0 ? '' : p.slice(i), fragment };
}

function resourceUrl(src, baseDir) {
  if (!src) return src;
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  const local = toLocalPath(splitHref(src).path, baseDir);
  return local ? fileSrc(local) : src;
}

// ---------- slug（兼容 GitHub 中文锚点） ----------
export function slugify(s) {
  return String(s).trim().toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** 普通锚点、Obsidian 块和层级标题。嵌入片段和点击跳转使用同一目标。 */
export function documentAnchor(root, raw) {
  const byId = id => root.querySelector('[id="' + CSS.escape(id) + '"], [name="' + CSS.escape(id) + '"]');
  let hit = byId(raw);
  if (raw.startsWith('^')) return hit?.hasAttribute('data-previous-block') ? hit.previousElementSibling || hit : hit;
  if (hit) return hit;
  if (!raw.includes('#')) return byId(slugify(raw));
  const levels = raw.split('#').map(slugify);
  const ancestry = [];
  for (const h of root.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    while (ancestry.length && ancestry.at(-1).tagName >= h.tagName) ancestry.pop();
    ancestry.push(h);
    const chain = ancestry.slice(-levels.length);
    if (chain.length === levels.length && chain.every((el, i) => el.id === levels[i] || slugify(el.textContent) === levels[i])) return h;
  }
  return byId(slugify(raw));
}

// ---------- 自定义规则 ----------
const CJK = /[⺀-⿿　-〿぀-ヿ㄀-ㄯ㈀-鿿가-힯豈-﫿︰-﹏＀-￯]/;

function cjkSoftBreak(state) {
  for (const tok of state.tokens) {
    if (tok.type !== 'inline' || !tok.children) continue;
    const ch = tok.children;
    for (let i = 0; i < ch.length; i++) {
      if (ch[i].type !== 'softbreak') continue;
      let a = '', b = '';
      for (let j = i - 1; j >= 0; j--) { if (ch[j].content) { a = ch[j].content.slice(-1); break; } if (ch[j].type === 'softbreak') break; }
      for (let j = i + 1; j < ch.length; j++) { if (ch[j].content) { b = ch[j].content[0]; break; } if (ch[j].type === 'softbreak') break; }
      if (CJK.test(a) && CJK.test(b)) {
        ch[i].type = 'text';
        ch[i].content = '';
      }
    }
  }
}

const EMOJI_CALLOUTS = [
  [/^(⚠️|⚠)/u, 'warn'],
  [/^💡/u, 'tip'],
  [/^(❗|‼️|‼|🚫|⛔|❌|🔴|🛑)/u, 'danger'],
  [/^(✅|✔️|✔|🟢)/u, 'success'],
  [/^(ℹ️|ℹ|📌|📝|🔎|🔍|📎)/u, 'note'],
  [/^(🔥|⭐|🌟|📢)/u, 'important'],
];

function calloutRule(state) {
  const toks = state.tokens;
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].type !== 'blockquote_open') continue;
    const p = toks[i + 1], inl = toks[i + 2];
    if (!p || p.type !== 'paragraph_open' || !inl || inl.type !== 'inline') continue;
    const txt = inl.content.replace(/^(\*\*|__)/, '').trimStart();
    for (const [re, kind] of EMOJI_CALLOUTS) {
      if (re.test(txt)) { toks[i].attrJoin('class', `callout callout-${kind}`); break; }
    }
  }
}

// 块级元素带源码行号：data-line 起始行，data-line-end 结束行（不含）。
// 用于阅读位置、双击跳源码（F2-02）、目录在源码模式下的定位
function lineAttrs(state) {
  for (const t of state.tokens) {
    if (t.map && t.block && t.nesting >= 0 && t.type !== 'inline') {
      t.attrSet('data-line', String(t.map[0]));
      if (t.map[1] > t.map[0] + 1) t.attrSet('data-line-end', String(t.map[1]));
    }
  }
}

// 图片单独记源码行（data-src-line，看大图的“定位源码”用）。块级的 data-line 只到段落：
// 分行写的并排图片、HTML 块里的 <img>（HTML 块原样输出，块上的 data-line 不会出现在页面里）靠它区分。
// 不用 data-line：行号映射、目录、双击都按 [data-line] 取块，图片带上会改变阅读位置的换算。
// 必须排在提示卡片规则（会删掉开头的 [!NOTE] 和换行）和中文换行规则（会把软换行改成空文字）前面
function markHtmlImgs(html, line) {
  return html.replace(/<img\b|\n/gi, (m) => {
    if (m === '\n') { line++; return m; }
    return `${m} data-src-line="${line}"`;
  });
}

function imgLines(state) {
  let row = null;
  const footnoteLines = new Map();
  let footnoteLine;
  for (const t of state.tokens) {
    if (t.type === 'tr_open') row = t.map;
    if (t.type === 'tr_close') row = null;
    if (t.type === 'footnote_open') footnoteLine = footnoteLines.get(t.meta.id);
    if (t.type === 'footnote_close') footnoteLine = undefined;
    const map = t.map || row || (footnoteLine == null ? null : [footnoteLine]);
    if (!map) continue;
    if (t.type === 'html_block') { t.content = markHtmlImgs(t.content, t.map[0]); continue; }
    if (t.type !== 'inline' || !t.children) continue;
    let ln = map[0];
    for (const c of t.children) {
      if (c.postilLineOffset != null) ln = map[0] + c.postilLineOffset;
      if (c.type === 'footnote_ref' && c.meta.label == null) footnoteLines.set(c.meta.id, ln);
      if (c.type === 'softbreak' || c.type === 'hardbreak') ln++;
      else if (c.type === 'math_inline' || c.type === 'math_block') {
        c.meta = { ...c.meta, sourceLine: ln };
        ln += (c.content.match(/\n/g) || []).length;
      }
      else if (c.type === 'image' || c.type === 'wiki_embed_open') c.attrSet('data-src-line', String(ln));
      else if (c.type === 'link_open') c.meta = { ...c.meta, sourceLine: ln };
      else if (c.type === 'html_inline') {
        c.meta = { ...c.meta, sourceLine: ln };
        c.content = markHtmlImgs(c.content, ln);
        ln += (c.content.match(/\n/g) || []).length;
      }
    }
  }
}

// 表格单元格（F12-03）：表格标 cells，单元格默认不折行；长内容（显示宽度超过 CELL_SHORT 个半角字，汉字算两个）标 wr，
// 可以折行、保留最小宽度。列很多时表格宁可在容器里横向滚动，也不把中文挤成一字一行（中文在任意两个字之间都能折行，
// 表格会被压到每列一个字宽）。只给长内容加属性：几千行的表格每格都带属性，渲染和净化要多花三成时间
const CELL_SHORT = 20;

function cellUnits(src) {
  // 链接和图片只算文字，去掉强调、代码和 HTML 标记
  const s = String(src).replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '').replace(/[`*_~]/g, '');
  let n = 0;
  for (const ch of s) {
    n += ch.codePointAt(0) >= 0x1100 ? 2 : 1;
    if (n > CELL_SHORT) break;
  }
  return n;
}

/** 长内容：不超过 CELL_SHORT / 2 个字的一定是短内容（每个字最多算 2），不用细算 */
function cellLong(src) {
  return src.length > CELL_SHORT / 2 && cellUnits(src) > CELL_SHORT;
}

// 外部写入只改动普通表格单元格时，按现有行映射更新文本，保留其余行和阅读位置。
// 带 Markdown 语法、HTML、增删行、列数变化或已有 DOM 与原文不符，交还完整渲染器。
export function updatePlainTableRows(content, before, after, visibleLine = 0) {
  if (!before || !before.includes('|') || before.includes('<')) return false;
  const old = before.split(/\r\n?|\n/), next = after.split(/\r\n?|\n/);
  if (old.length !== next.length) return false;
  const edits = [], changed = [];
  const literalRow = /^\|[\p{L}\p{N} |]*\|$/u;
  for (let i = 0; i < old.length; i++) {
    if (old[i] === next[i]) continue;
    if (!literalRow.test(old[i]) || !literalRow.test(next[i])) return false;
    changed.push(i);
  }
  // 大批量更新一次索引全表，先处理视口附近的行。全部校验后在同一帧提交，避免部分刷新。
  const rows = new Map();
  if (changed.length > 3) {
    for (const row of content.querySelectorAll('table.cells > tbody > tr[data-line]')) rows.set(Number(row.dataset.line), row);
    changed.sort((a, b) => Math.abs(a - visibleLine) - Math.abs(b - visibleLine));
  }
  for (const i of changed) {
    const row = rows.size ? rows.get(i) : content.querySelector(`table.cells > tbody > tr[data-line="${i}"]`);
    if (!row) return false;
    const a = old[i].slice(1,-1).split('|'), b = next[i].slice(1,-1).split('|');
    if (a.length !== b.length || a.length !== row.cells.length) return false;
    for (let col = 0; col < a.length; col++) {
      if (a[col] === b[col]) continue;
      const cell = row.cells[col];
      if (cell.childElementCount || cell.textContent !== a[col].trim()) return false;
      edits.push([cell, b[col].trim()]);
    }
  }
  if (!edits.length) return false;
  for (const [cell, text] of edits) {
    cell.textContent = text;
    cell.classList.toggle('wr', cellLong(text));
  }
  return true;
}

function tableCells(state) {
  const toks = state.tokens;
  for (let i = 0; i + 1 < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'table_open') t.attrJoin('class', 'cells');
    else if ((t.type === 'td_open' || t.type === 'th_open') && toks[i + 1].type === 'inline' && cellLong(toks[i + 1].content)) {
      t.attrJoin('class', 'wr');
    }
  }
}

// 超过这个长度的代码块不做语法高亮（整篇几 MB 的 JSON、日志也是一个代码块，高亮会卡住页面）
const HIGHLIGHT_MAX = 300000;

// 与随包的 VS Code Markdown 数学插件相同：行内的对齐环境使用展示模式。
export function inlineMathInput(content) {
  const wrapped = content.length > 2 && content.startsWith('`') && content.endsWith('`');
  const tex = wrapped ? content.slice(1, -1) : content;
  return { tex, display: /\\begin\{(?:align|equation|gather|cd|alignat)\}/i.test(tex) };
}

function renderKatex(tex, display = true) {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
  } catch (e) {
    return `<span class="math-error">${esc(e.message)}</span>`;
  }
}

export function isMathFence(lang, code) {
  return lang === 'math' || lang === 'katex' || (lang === 'tex' && /\\\w/.test(code));
}

const chartKinds = new Map(Object.entries({ dot: 'dot', graphviz: 'dot', markmap: 'markmap',
  echarts: 'echarts', plantuml: 'plantuml', puml: 'plantuml' }));

export function chartKind(info) {
  return chartKinds.get(info.trim().split(/\s+/)[0].toLowerCase());
}

function fenceRenderer(tokens, idx, options, env) {
  const t = tokens[idx];
  const info = (t.info || '').trim();
  const lang = (info.split(/\s+/)[0] || '').toLowerCase();
  const line = t.map ? t.map[0] : 0;
  // 结束行（不含）：最后一个块里的阅读位置按真实行数换算（linemap.js）
  const end = t.map ? t.map[1] : line + 1;
  let code = t.content;
  const kind = env.chartFences !== false && chartKind(lang);
  if (lang === 'mermaid' || kind) {
    // data-key：增量渲染时按“源码哈希 + 第几次出现”配对，前面插入新图时后面画好的图不用重画
    const h = kind ? hash(kind + '\n' + code) : hash(code);
    const seen = env.postilMm || (env.postilMm = new Map());
    const k = seen.get(h) || 0;
    seen.set(h, k + 1);
    const type = kind ? ' data-chart="' + kind + '"' : '';
    return `<div class="mermaid-block"${type} data-line="${line}" data-line-end="${end}" data-hash="${h}" data-key="mm-${h}-${k}"><span class="mermaid-src" hidden>${esc(code)}</span><div class="mermaid-svg"></div></div>\n`;
  }
  if (isMathFence(lang, code)) {
    return `<div class="math-block" data-line="${line}" data-line-end="${end}" data-tex="${esc(code.trim())}">${renderKatex(code)}</div>\n`;
  }
  if (code.endsWith('\n')) code = code.slice(0, -1);
  let html;
  if (lang && lang !== 'plaintext' && code.length <= HIGHLIGHT_MAX && hljs.getLanguage(lang)) {
    try { html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; } catch { html = esc(code); }
  } else {
    html = esc(code);
  }
  const n = code.split('\n').length;
  const ln = n > 1 ? `<div class="ln" aria-hidden="true">${Array.from({ length: n }, (_, i) => i + 1).join('\n')}</div>` : '';
  const label = lang || 'text';
  return uiText("render.3-copy", line, end, esc(label)) +
    `<div class="code-body">${ln}<pre><code class="hljs${lang ? ' language-' + esc(lang) : ''}">${html}</code></pre></div></div>\n`;
}

// HTML token 可包含多个顶层元素，也可只打开一个跨 token 的容器。
// 用惰性 template 确定真实元素的位置，仅回填原串中的属性，保留原有的标签配对。
function htmlBlockLines(tokens, idx) {
  const { content, map } = tokens[idx];
  if (!map) return content;
  let marker = 'data-postil-position';
  const lower = content.toLowerCase();
  while (lower.includes(marker)) marker += 'x';
  const positions = [];
  let line = map[0];
  const probe = content.replace(/\n|<[a-z][\w:-]*(?=[\s/>])/gi, (part, offset) => {
    if (part === '\n') { line++; return part; }
    positions.push({ offset: offset + part.length, line });
    return part + ' ' + marker + '=' + (positions.length - 1) + ' ';
  });
  if (!positions.length) return content;
  const template = document.createElement('template');
  template.innerHTML = probe;
  const roots = Array.from(template.content.children)
    .filter(node => node.hasAttribute(marker))
    .map(node => positions[Number(node.getAttribute(marker))])
    .sort((a, b) => a.offset - b.offset);
  let start = 0;
  const parts = [];
  for (let i = 0; i < roots.length; i++) {
    const pos = roots[i];
    const end = Math.max(pos.line + 1, roots[i + 1]?.line ?? map[1]);
    parts.push(content.slice(start, pos.offset), ' data-line="' + pos.line + '" data-line-end="' + end + '"');
    start = pos.offset;
  }
  parts.push(content.slice(start));
  return parts.join('');
}

function createMd() {
  const md = new MarkdownIt({ html: true, linkify: true, typographer: false });
  // 记录解析器实际读到的位置。代码跨度中的换行随后会被规范为空格，
  // 行内脚注的子 token 会被脚注插件移至文末，两者都无法从最终文字反推行号。
  const located = new Set(['html_inline','link_open','image','wiki_embed_open','footnote_ref']);
  md.inline.State = class extends md.inline.State {
    push(type, tag, nesting) {
      const token = super.push(type, tag, nesting);
      if (located.has(type)) {
        this.nextLineBreak ??= this.src.indexOf('\n');
        this.sourceLineOffset ??= 0;
        while (this.nextLineBreak >= 0 && this.nextLineBreak < this.pos) {
          this.sourceLineOffset++;
          this.nextLineBreak = this.src.indexOf('\n', this.nextLineBreak + 1);
        }
        token.postilLineOffset = this.sourceLineOffset;
      }
      return token;
    }
  };
  const origValidate = md.validateLink.bind(md);
  md.validateLink = (url) => /^file:/i.test(url.trim()) || origValidate(url);

  md.use(cjkFriendly);
  md.use(frontMatter, () => {});
  md.use(katexPlugin, { katex, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
  md.use(useExtensions);
  md.use(anchor, { slugify, tabIndex: false });
  md.use(taskLists, { label: true });
  md.use(footnote);
  md.core.ruler.push('postil_img_lines', imgLines);
  md.core.ruler.push('postil_callout', calloutRule);
  md.core.ruler.push('postil_cjk_break', cjkSoftBreak);
  md.core.ruler.push('postil_lines', lineAttrs);
  md.core.ruler.push('postil_table_cells', tableCells);

  const r = md.renderer.rules;
  r.html_block = htmlBlockLines;
  r.fence = fenceRenderer;
  r.math_inline = (tokens, idx) => {
    const content = tokens[idx].content;
    const { tex, display } = inlineMathInput(content);
    return `<span class="math-inline" data-tex="${esc(content.trim())}">${renderKatex(tex, display)}</span>`;
  };
  r.math_block = (tokens, idx) => {
    const t = tokens[idx];
    const [a, b] = t.map || [0, 1];
    return `<div class="math-block" data-line="${a}" data-line-end="${b}" data-tex="${esc(t.content.trim())}">${renderKatex(t.content)}</div>\n`;
  };
  r.table_open = (tokens, idx, o, env, self) => '<div class="table-wrap">' + self.renderToken(tokens, idx, o);
  r.table_close = (tokens, idx, o, env, self) => self.renderToken(tokens, idx, o) + '</div>\n';
  r.front_matter = (tokens, idx) => {
    const t = tokens[idx];
    return uiText("render.document-information", esc(t.meta || ''));
  };
  return md;
}

// ---------- 净化 ----------
let sanitizeBase = '';
const inlineLayout = new Set([
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
  'top', 'right', 'bottom', 'left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'vertical-align',
  'font-size', 'line-height', 'border-top-width', 'border-bottom-width', 'letter-spacing',
]);
const parsedLayout = document.createElement('span').style;
function localLayoutStyle(text) {
  parsedLayout.cssText = text;
  const declarations = [];
  for (let i = 0; i < parsedLayout.length; i++) {
    const name = parsedLayout.item(i);
    const value = parsedLayout.getPropertyValue(name);
    if (inlineLayout.has(name) && !/[()\\]/.test(value)) declarations.push(`${name}: ${value}`);
  }
  parsedLayout.cssText = '';
  return declarations.join('; ');
}

DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  const name = data.attrName;
  if (!settings.privacy?.remoteImages) {
    const remote = /(?:^|[\s,])(?:https?:)?\/\/(?!asset\.localhost\/)/i.test(data.attrValue.trim());
    if ((['src', 'srcset', 'poster', 'background'].includes(name) || (node.nodeName.toLowerCase() === 'image' && name.endsWith('href'))) &&
        remote) data.keepAttr = false;
    if (name === 'style') {
      data.attrValue = localLayoutStyle(data.attrValue);
      data.keepAttr = !!data.attrValue;
    }
  }
  if (data.keepAttr && node.nodeName === 'IMG' && name === 'src') data.attrValue = resourceUrl(data.attrValue, sanitizeBase);
  // 链接一律由页面拦截处理，不允许在新窗口打开
  if (node.nodeName === 'A' && data.attrName === 'target') data.keepAttr = false;
});

const PURIFY = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  ADD_ATTR: ['aria-hidden', 'encoding', 'loading', 'open'],
  FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'frame', 'frameset', 'script'],
  ALLOW_DATA_ATTR: true,
  // 链接保留 file: 和自定义协议（vscode:、obsidian: 等），只去掉脚本类。页面不会真的跳过去：
  // 点击一律由 docview.js 拦截，自定义协议要用户确认、危险协议直接拒绝（Rust 的 open_uri），顶层导航也被 Rust 拦截。
  // 图片的 data: 由 DOMPurify 单独放行，其他协议的图片被 CSP 挡住
  ALLOWED_URI_REGEXP: /^(?!(?:javascript|vbscript|data|blob):)/i,
};

const PURIFY_FRAGMENT = { ...PURIFY, RETURN_DOM_FRAGMENT: true };

let md = null;

export function parseMarkdown(text, env = {}) {
  if (!md) md = createMd();
  return md.parse(String(text || ''), env);
}

export function markdownHeadings(text) {
  const tokens = parseMarkdown(text);
  return tokens.flatMap((t, i) => t.type === 'heading_open' && t.map
    ? [{ level: Number(t.tag.slice(1)), line: t.map[0] + 1, text: tokens[i + 1].content, slug: t.attrGet('id') }]
    : []);
}

/** @param fragment true 时返回 DocumentFragment（直接插入或拿去做增量比对，省一次 HTML 解析） */
export function renderMarkdown(text, baseDir, fragment = false, chartFences = true) {
  if (!md) md = createMd();
  sanitizeBase = baseDir || '';
  const raw = md.render(String(text || ''), { chartFences });
  if (!/<table[\s>]/i.test(text)) return DOMPurify.sanitize(raw, fragment ? PURIFY_FRAGMENT : PURIFY);
  const content = DOMPurify.sanitize(raw, PURIFY_FRAGMENT);
  for (const table of content.querySelectorAll('table')) {
    if (table.parentElement?.matches('.table-wrap') || table.parentElement?.closest('table')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.replaceWith(wrap);
    wrap.append(table);
  }
  if (fragment) return content;
  const box = document.createElement('div');
  box.append(content);
  return box.innerHTML;
}

/** 文档图和源码使用与 Markdown 围栏一致的渲染器。 */
export function renderDocument(text, { kind, lang, baseDir, fragment = false }) {
  if (kind === 'markdown') return renderMarkdown(text, baseDir, fragment);
  const body = String(text || '').replace(/\r\n?/g, '\n');
  // 不用 Math.max(...数组)：几 MB 的日志里反引号多时会超出参数个数上限
  let longest = 2;
  for (const m of body.matchAll(/`{3,}/g)) if (m[0].length > longest) longest = m[0].length;
  const fence = '`'.repeat(longest + 1);
  const chart = kind === 'mermaid' || lang === 'dot';
  const info = kind === 'mermaid' ? 'mermaid' : (lang || 'text');
  return renderMarkdown(`${fence}${info}\n${body}\n${fence}\n`, baseDir, fragment, chart);
}
