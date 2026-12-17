// 导出与分发（PRD F8-01）：
// 1. 复制为富文本（Word / WPS / 邮件）：支持选中内容或全文，Mermaid 与 KaTeX 转 2 倍 PNG，本地图片内联为 data URI，写入 CF_HTML + CF_UNICODETEXT
// 2. 复制为长图（当前章节 / 全文，Ctrl+Shift+I）与导出长图 PNG：WebView2 CDP 固定 960px 视口分片高清截取 + Rust 拼接，写入 CF_DIB + PNG 或文件
// 3. 导出单文件 HTML：内联样式、KaTeX woff2 字体、本地图片、静态目录与离线看大图脚本
// 4. 导出 PDF（带书签）：WebView2 CDP Page.printToPDF（A4、页眉标题、页脚页码、文档书签）
// 5. 打印（Ctrl+P）：浅色准备 + 全篇图表渲染 + print.css 分页打印
// 所有导出默认不包含批注标记、批注栏、查找高亮、光标块及界面元素（PRD F8-11）
import { invoke, log } from './ipc.js';
import { getLanguage, t as uiText } from './i18n.js';
import { el, esc, basename, dirname, isUnder, nextFrame, toast, textWalker } from './util.js';
import { msg } from './review-tools.js';
import { applyAppearance, enableCustomCss, fontOverridesCss } from './appearance.js';
import { renderMermaidBlocks, mermaidIdle, renderMermaidVector } from './mermaid.js';
import { clearPaint as clearCommentPaint } from './rail.js';
import { exportDocumentLinks } from './wiki.js';
import { renderDocument } from './render.js';
import { wordBlocks, wordOptions } from './docx.js';
import { platformNames, preparePaste, preserveListStarts, finishPaste, tableFigure, tableTsv } from './export-platform.js';
import { standaloneChart, withDiagramFallback } from './export-svg.js';
import { choose } from './dialog.js';
import { coverMetadata, pdfFrontPages, imageSegments, imageMarks, layoutOptions, layoutSettings, PRODUCT_CREDIT } from './export-layout.js';
import { commentAppendix } from './comment-report.js';
export { platformNames };

const { htmlToImage } = window.PostilV;

const HL = !!(window.CSS && CSS.highlights && window.Highlight);
const HEADING_TEXT_SKIP = '.katex-mathml, .footnote-ref';
const IMAGE_WAIT_MS = 5000;
const CANVAS_SIDE = 16384;
const CANVAS_AREA = 40e6;
/** 粘贴到 Word / WPS 时图片与图表的最大展示宽度（避免撑破 A4 页宽） */
const RICH_IMG_MAX_W = 680;

let busy = false;
let lastExport = null;
/** 测试钩子：替换剪贴板写入 / 浏览器打印，默认 null（走真实系统剪贴板与 window.print） */
let clipHook = null;
let printHook = null;

export function useExportClipboard(impl) { clipHook = impl || null; }
export function usePrint(impl) { printHook = impl || null; }
export const exportState = () => ({ busy, last: lastExport });

// ---------- 通用工具 ----------
function headingText(h) {
  const parts = [];
  const w = textWalker(h, HEADING_TEXT_SKIP);
  for (let n = w.nextNode(); n; n = w.nextNode()) parts.push(n.data);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** 文档标题：优先首个 H1，否则文件名去扩展名 */
export function docTitle(v) {
  const h1 = v && v.content ? v.content.querySelector('h1') : null;
  const fromH1 = h1 ? headingText(h1) : '';
  if (fromH1) return fromH1;
  const base = basename(v && v.tab ? v.tab.path : '');
  const stem = base.replace(/\.[^.]+$/, '');
  return stem || 'Markdown';
}

function checkExportable(v) {
  if (!v || !v.data) {
    toast(uiText("export.no-document-to-export"));
    return false;
  }
  if (v.data.paged) {
    toast(uiText("export.segment-logs-for-viewing-only"));
    return false;
  }
  if (v.gated) {
    toast(uiText("export.this-document-has-not-yet-been-rendered"), { ms: 3500 });
    return false;
  }
  if (busy) {
    toast(uiText("export.exporting-please-wait"), { ms: 1600 });
    return false;
  }
  return true;
}

function revealToast(msg, path) {
  toast(msg, {
    action: {
      label: uiText("export.synchronising-folder"),
      run: () => invoke('reveal_path', { path }).catch((e) => toast(String(e), { error: true })),
    },
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error || new Error(uiText("export.failed-to-read-data")));
    fr.readAsDataURL(blob);
  });
}

const EXT_MIME = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

function mimeFromUrl(url) {
  const clean = String(url || '').split(/[?#]/)[0];
  const m = /\.([a-z0-9]+)$/i.exec(clean);
  return m ? (EXT_MIME[m[1].toLowerCase()] || '') : '';
}

async function urlToDataUrl(url, cache, forceMime = '') {
  const key = forceMime ? `${forceMime}|${url}` : url;
  if (cache && cache.has(key)) return cache.get(key);
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  let blob = await r.blob();
  if (!blob.size) throw new Error(uiText("export.resource-content-is-empty"));
  const want = forceMime || mimeFromUrl(url);
  if (want && (!blob.type || blob.type === 'application/octet-stream' || (want === 'font/woff2' && blob.type !== 'font/woff2'))) {
    blob = new Blob([await blob.arrayBuffer()], { type: want });
  }
  const data = await blobToDataUrl(blob);
  if (cache) cache.set(key, data);
  return data;
}

async function fetchText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(uiText("export.reading-resource-failed-1-http-2", url, r.status));
  return r.text();
}

const exportedFontData = new Map();

/** 单文件 HTML 自带当前字体栈引用的内置字体。系统字体仍由接收端自行回落。 */
async function inlineReadingFonts() {
  const root = getComputedStyle(document.documentElement);
  const families = ['--font-body', '--font-heading', '--font-mono']
    .flatMap(prop => root.getPropertyValue(prop).split(','))
    .map(name => name.trim().replace(/^["']|["']$/g, '').toLowerCase());
  const css = await fetchText('themes/fonts.css');
  const faces = css.match(/@font-face\s*\{[^}]+\}/g) || [];
  const selected = faces.filter(face => {
    const name = /font-family:\s*([^;]+);/.exec(face)[1].replace(/^["']|["']$/g, '');
    return families.includes(name.toLowerCase());
  });
  const inlined = await Promise.all(selected.map(async face => {
    const src = /url\(\.\.\/(fonts\/[\w.-]+\.woff2)\)/.exec(face);
    const data = await urlToDataUrl(src[1], exportedFontData, 'font/woff2');
    return face.replace(src[0], `url(${data})`);
  }));
  return inlined.join('\n');
}

/** 属于本机资源（离线 HTML 和 Word 剪贴板无法访问 asset.localhost / blob:） */
function isLocalAssetUrl(src) {
  if (!src || /^data:/i.test(src)) return false;
  if (/^(https?:\/\/asset\.localhost\/|asset:|blob:)/i.test(src)) return true;
  return !/^(https?:|mailto:|tel:)/i.test(src);
}

/** 等待正文里所有未完成的图片加载或报错，带超时避免死链卡死导出 */
function waitForImages(root, timeoutMs = IMAGE_WAIT_MS) {
  const imgs = Array.from(root.querySelectorAll('img')).filter((im) => !im.complete);
  if (!imgs.length) return Promise.resolve();
  return new Promise((resolve) => {
    let left = imgs.length;
    const done = () => {
      left--;
      if (left <= 0) { clearTimeout(timer); resolve(); }
    };
    const timer = setTimeout(resolve, timeoutMs);
    for (const im of imgs) {
      im.addEventListener('load', done, { once: true });
      im.addEventListener('error', done, { once: true });
    }
  });
}

function loadImage(url, cors = false) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    if (cors) im.crossOrigin = 'anonymous';
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error(uiText("export.failed-to-load-the-picture")));
    im.src = url;
  });
}

/** 生成独立的图表副本，保留 Markdown 内联 SVG 的实际视口和继承样式。 */
function diagramSvg(svg, generated = !!svg.closest('.mermaid-block')) {
  const vb = svg.viewBox && svg.viewBox.baseVal;
  const r = svg.getBoundingClientRect();
  const css = generated ? null : getComputedStyle(svg);
  const width = css?.width.endsWith('px') ? parseFloat(css.width) : r.width;
  const height = css?.height.endsWith('px') ? parseFloat(css.height) : r.height;
  const w = Math.max(1, (generated ? vb?.width : width) || vb?.width || svg.width?.baseVal.value || r.width || 1);
  const h = Math.max(1, (generated ? vb?.height : height) || vb?.height || svg.height?.baseVal.value || r.height || 1);
  const clone = svg.cloneNode(true);
  clone.querySelectorAll('.chart-hits,.cmt-ins').forEach(n => n.remove());
  for (const el of [clone, ...clone.querySelectorAll('*')]) {
    for (const name of el.getAttributeNames()) {
      if (name.startsWith('data-')) el.removeAttribute(name);
    }
    el.classList.remove('cmt-el', 'cmt-on', 'cmt-done', 'cmt-block');
  }
  if (generated) clone.removeAttribute('style');
  else {
    for (const prop of ['width', 'height', 'max-width', 'max-height', 'min-width', 'min-height']) clone.style.removeProperty(prop);
    for (const prop of ['color', 'fill', 'stroke', 'font-family', 'font-size', 'font-style', 'font-weight']) {
      const value = css.getPropertyValue(prop);
      if (value && !/\burl\(/i.test(value)) clone.style.setProperty(prop, value);
    }
  }
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  return { xml: new XMLSerializer().serializeToString(clone), w, h };
}

function figurePng({ xml, w, h }) {
  return rasterizeDataUrlToPng('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml), w, h);
}

async function svgToPngDataUrl(svg) {
  const figure = diagramSvg(svg);
  return { ...figure, dataUrl: await figurePng(figure) };
}

/** SVG 图片 data URL → PNG data URL（供 Word / WPS 粘贴） */
async function rasterizeDataUrlToPng(dataUrl, w, h) {
  const img = await loadImage(dataUrl, false);
  const nw = Math.max(1, Math.round(w || img.naturalWidth || 100));
  const nh = Math.max(1, Math.round(h || img.naturalHeight || 100));
  const scale = Math.min(2, CANVAS_SIDE / nw, CANVAS_SIDE / nh, Math.sqrt(CANVAS_AREA / (nw * nh)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(nw * scale));
  canvas.height = Math.max(1, Math.round(nh * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

// ---------- KaTeX 内联字体 CSS（单文件 HTML 与富文本公式截图共用，缓存一次） ----------
let katexFullCssPromise = null;
let katexFontFacePromise = null;

function inlineKatexCss() {
  if (!katexFullCssPromise) {
    katexFullCssPromise = (async () => {
      let css = await fetchText('vendor/katex/katex.min.css');
      css = css.replace(/,\s*url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, '');
      const urls = Array.from(new Set(Array.from(css.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g), (m) => m[1])));
      const cache = new Map();
      for (const u of urls) {
        try {
          const data = await urlToDataUrl('vendor/katex/' + u, cache, 'font/woff2');
          css = css.split(`url(${u})`).join(`url(${data})`);
        } catch { /* 字体缺失时退回系统字体 */ }
      }
      return css;
    })().catch((e) => { katexFullCssPromise = null; throw e; });
  }
  return katexFullCssPromise;
}

function katexFontFaceCss() {
  if (!katexFontFacePromise) {
    katexFontFacePromise = inlineKatexCss().then((css) => {
      const faces = css.match(/@font-face\{[^}]*\}/g);
      return faces ? faces.join('\n') : css;
    }).catch((e) => { katexFontFacePromise = null; throw e; });
  }
  return katexFontFacePromise;
}

/** 本地图片无法读取时的安全占位（不泄露 asset.localhost 或本机绝对路径） */
function missingImageEl(img, inline = false) {
  const alt = (img.getAttribute('alt') || '').trim();
  const span = document.createElement('span');
  span.textContent = alt ? uiText("export.page-missing-1", alt) : uiText("export.pictures-missing");
  if (inline) {
    span.setAttribute('style', 'display:inline-block;padding:2px 8px;border:1px dashed #c62828;border-radius:4px;color:#c62828;background:#fdeeee;font-size:13px');
  } else {
    span.className = 'img-missing';
  }
  return span;
}

// ---------- 通用：导出前准备（浅色、全篇图表、清除高亮与界面浮层） ----------
async function prepareForExport(v, hooks = {}, range = null, useCustomCss = true) {
  const docEl = document.documentElement;
  const theme = docEl.dataset.theme || 'postil';
  const origTitle = document.title;
  const origReadTop = v.read.scrollTop;
  const origReadLeft = v.read.scrollLeft;
  const origWinY = window.scrollY;
  const prevFocus = document.activeElement;

  // 暂存并清除正文内的普通文字选区，避免选区蓝底进长图或打印
  const sel = window.getSelection();
  let savedSel = null;
  if (sel && !sel.isCollapsed && sel.rangeCount && v.content.contains(sel.getRangeAt(0).commonAncestorContainer)) {
    savedSel = { an: sel.anchorNode, ao: sel.anchorOffset, fn: sel.focusNode, fo: sel.focusOffset };
    sel.removeAllRanges();
  }

  hooks.closeOverlays && hooks.closeOverlays();

  // 把源码编辑还没来得及防抖刷新的修改先落进阅读视图
  if (v.stale || v.editTimer || (v.refreshSoon && v.refreshSoon.pending && v.refreshSoon.pending())) {
    v.update();
  }
  while (v.wikiReady) {
    const pending = v.wikiReady;
    await pending;
    if (pending === v.wikiReady) break;
  }

  // Interactive data views may hold only a few visible rows or a sandbox.
  // Whole-document exports use the complete source, as before.
  const preview = !range && v.formatPreview?.root;
  let source;
  if (preview?.parentNode === v.content) {
    source = el('div', 'format-export-source');
    source.append(renderDocument(v.text(), { kind: v.data.kind, lang: v.data.lang, fragment: true }));
    preview.replaceWith(source);
  }

  // 清除所有 CSS Custom Highlight（查找与批注，导出默认不带批注，PRD F8-11）
  clearCommentPaint();
  if (HL) {
    CSS.highlights.delete('postil-find');
    CSS.highlights.delete('postil-find-cur');
  }

  // 锁定到发起导出时的文档视图：准备期间切到别的标签也不混入另一份文档
  v.marks.detach(true);
  v.el.classList.add('export-target');
  docEl.classList.add('export-prepare');
  if (!useCustomCss) enableCustomCss(false);
  docEl.dataset.theme = theme;
  docEl.dataset.scheme = 'light';

  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;
    if (source?.parentNode === v.content && v.formatPreview?.root === preview) {
      source.replaceWith(preview);
    }
    v.el.classList.remove('export-target');
    docEl.classList.remove('export-capture', 'export-prepare');
    if (hooks.restoreTitle) hooks.restoreTitle();
    else document.title = origTitle;
    if (!useCustomCss) enableCustomCss(true);
    applyAppearance();
    if (!v.disposed) {
      if (v.visible()) {
        v.read.scrollTop = origReadTop;
        v.read.scrollLeft = origReadLeft;
        window.scrollTo({ top: origWinY, behavior: 'instant' });
      } else if (v.hidePos) {
        v.hidePos.read = origReadTop;
      }
      v.map.invalidate();
      v.marks.paint();
      v.cmts.rail.update();
    }
    const cur = hooks.activeView && hooks.activeView();
    const visible = cur || v;
    // 捕获长图时视口会变宽、变高。按恢复后的阅读视口重新观察，避免用导出布局的可见范围发起请求。
    if (!visible.disposed && visible.visible()) visible.watchDiagrams();
    if (cur && cur !== v && !cur.disposed) cur.cmts.rail.update();
    hooks.restoreFind && hooks.restoreFind();
    if (savedSel && !v.disposed && v.visible() && savedSel.an.isConnected && savedSel.fn.isConnected) {
      const s = window.getSelection();
      if (s && s.isCollapsed) {
        try { s.setBaseAndExtent(savedSel.an, savedSel.ao, savedSel.fn, savedSel.fo); } catch { /* 节点已变 */ }
      }
    }
    hooks.restoreOverlays && hooks.restoreOverlays(prevFocus);
  };

  try {
    const diagrams = [...v.content.querySelectorAll('.mermaid-block')];
    await renderMermaidBlocks(range ? diagrams.filter(b => range.intersectsNode(b)) : diagrams, theme, 'light', true);
    if (v.disposed) return restore;
    await mermaidIdle();
    if (v.disposed) return restore;
    await waitForImages(v.content);
    if (v.disposed) return restore;
    await document.fonts.ready;
    await nextFrame();
    return restore;
  } catch (e) {
    await restore();
    throw e;
  }
}

// ---------- 当前所在章节（复制当前章节为长图） ----------
export function currentSection(v) {
  if (!v || !v.content) return null;
  const all = Array.from(v.content.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  if (!all.length) return null;
  let cur = null;
  if (v.tab.mode === 'source') {
    const line = v.currentLine();
    for (const h of all) {
      const ln = Number(h.getAttribute('data-line'));
      if (Number.isFinite(ln) && ln <= line) cur = h;
      else if (Number.isFinite(ln)) break;
    }
  } else {
    const top = v.read.getBoundingClientRect().top + 120;
    for (const h of all) {
      if (h.getBoundingClientRect().top <= top) cur = h;
      else break;
    }
  }
  if (!cur) cur = all[0];
  const lvl = Number(cur.tagName[1]);
  const idx = all.indexOf(cur);
  let end = null;
  for (let i = idx + 1; i < all.length; i++) {
    if (Number(all[i].tagName[1]) <= lvl) { end = all[i]; break; }
  }
  return { start: cur, end, title: headingText(cur) };
}

// =========================================================================
// 1. 复制为富文本（Word / WPS / 邮件）
// =========================================================================
const STYLE_PROPS = [
  'color', 'background-color', 'font-weight', 'font-style', 'font-size', 'font-family', 'text-decoration-line',
  'text-align', 'line-height', 'vertical-align', 'white-space',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-bottom',
];
const BORDER_SIDES = ['top', 'right', 'bottom', 'left'];
const TABLE_SIZE_PROPS = [...STYLE_PROPS, 'box-sizing', 'width', 'min-width', 'max-width', 'height'];
const TABLE_STYLE_PROPS = [...TABLE_SIZE_PROPS, 'table-layout', 'border-collapse', 'border-spacing'];
const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR', 'DIV']);
/** 选区落在这些行内格式或代码祖先内部时，cloneContents 不含它们，需要浅拷贝补包回外层 */
const RICH_ANCESTORS = new Set(['STRONG', 'B', 'EM', 'I', 'A', 'CODE', 'DEL', 'S', 'U', 'MARK', 'SUP', 'SUB', 'KBD', 'PRE']);
const PLATFORM_ANCESTORS = 'h1,h2,h3,h4,h5,h6,table,thead,tbody,tfoot,tr,td,th,blockquote,ul,ol,li';

function inlineStyle(el, live, preserveTable = false) {
  const cs = getComputedStyle(live);
  const parts = [];
  let properties = STYLE_PROPS;
  if (preserveTable) {
    if (el.matches('table')) properties = TABLE_STYLE_PROPS;
    else if (el.matches('th,td,col,colgroup')) properties = TABLE_SIZE_PROPS;
  }
  for (const p of properties) {
    const v = cs.getPropertyValue(p);
    if (!v) continue;
    if (p === 'background-color' && (v === 'rgba(0, 0, 0, 0)' || v === 'transparent')) continue;
    if ((p.startsWith('margin') || p.startsWith('padding')) && v === '0px') continue;
    if ((p === 'margin-top' || p === 'margin-bottom') && !BLOCK_TAGS.has(el.tagName)) continue;
    if (p === 'white-space' && v === 'normal') continue;
    if (p === 'vertical-align' && v === 'baseline') continue;
    if (p === 'text-decoration-line' && v === 'none') continue;
    parts.push(`${p}:${v}`);
  }
  for (const s of BORDER_SIDES) {
    const w = cs.getPropertyValue(`border-${s}-width`);
    if (w && w !== '0px' && cs.getPropertyValue(`border-${s}-style`) !== 'none') {
      parts.push(`border-${s}:${w} ${cs.getPropertyValue(`border-${s}-style`)} ${cs.getPropertyValue(`border-${s}-color`)}`);
    }
  }
  if (parts.length) el.setAttribute('style', parts.join(';'));
  else el.removeAttribute('style');
}

function texOf(katexEl) {
  return katexEl.getAttribute('data-tex')
    || katexEl.closest('[data-tex]')?.getAttribute('data-tex')
    || katexEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    || '';
}

async function mathPng(k, fontCss) {
  const r = k.getBoundingClientRect();
  const width = Math.max(1, Math.ceil(r.width)+2);
  const height = Math.max(1, Math.ceil(r.height)+2);
  const data = await htmlToImage.toPng(k, {
    width, height, pixelRatio:2, fontEmbedCSS:fontCss,
    style:{display:'inline-block',margin:'0'},
  });
  if (!data?.startsWith('data:image/png;base64,') || data.length<64) throw new Error(uiText("export.formula-image-is-empty"));
  return {type:'image',data,width,height,alt:texOf(k)};
}

export async function buildWordBlocks(content, mode, welcome=false) {
  // 折叠的标注框也属于正文，须先展开才能测量其中的公式。
  const closed = [...content.querySelectorAll('details:not([open])')];
  closed.forEach(d => { d.open=true; });
  const lazy = [...content.querySelectorAll('img[loading="lazy" i]')];
  lazy.forEach(img => { img.loading='eager'; });
  const cache = new Map();
  try {
    await waitForImages(content);
    await document.fonts.ready;
    const blocks = await wordBlocks(content,mode,{
      math: async k => mathPng(k,await katexFontFaceCss()),
      chart: async svg => {
        const {dataUrl,w,h}=await svgToPngDataUrl(svg);
        return {type:'image',data:dataUrl,width:w,height:h,alt:uiText("anchor.diagram")};
      },
      image: async img => {
        try {
          if (!img.complete || !img.naturalWidth) throw Error();
          const src=img.currentSrc || img.src;
          const r=img.getBoundingClientRect();
          const width=r.width || img.naturalWidth, height=r.height || img.naturalHeight;
          let data;
          if (isLocalAssetUrl(src) || src.startsWith('data:')) {
            const raw=src.startsWith('data:') ? src : await urlToDataUrl(src,cache);
            data=raw.startsWith('data:image/png;base64,') ? raw : await rasterizeDataUrlToPng(raw,img.naturalWidth,img.naturalHeight);
          } else {
            // 复用已显示的远程图片，遵从浏览器同源规则。
            const canvas=document.createElement('canvas');
            canvas.width=img.naturalWidth; canvas.height=img.naturalHeight;
            canvas.getContext('2d').drawImage(img,0,0);
            data=canvas.toDataURL('image/png');
          }
          return {type:'image',data,width,height,alt:img.alt};
        } catch { return {type:'text',text:missingImageEl(img).textContent}; }
      },
    },welcome);
    if (layoutSettings().attribution) blocks.push({ type: 'attribution', text: PRODUCT_CREDIT });
    return blocks;
  } finally {
    lazy.forEach(img => { img.loading='lazy'; });
    closed.forEach(d=>{d.open=false;});
  }
}

export async function exportDocx(v, options=null, hooks={}) {
  if (!checkExportable(v)) return null;
  busy=true;
  let restore;
  try {
    const opts=options || await wordOptions();
    if (!opts || v.disposed) return null;
    const path=opts.path || await invoke('export_save_dialog',{kind:'docx',path:v.tab.path});
    if (!path || v.disposed) return null;
    if (!(await inspectExport(v, path, opts.template, !opts.path))) return null;
    restore=await prepareForExport(v,hooks);
    if (v.disposed) return null;
    const blocks=await buildWordBlocks(v.content,opts.math,v.isWelcome());
    if (v.disposed) return null;
    const bytes=await invoke('write_docx',{path,source:v.tab.path,formal:!!opts.formal,template:opts.template||null,blocks});
    lastExport={kind:'docx',path,bytes,at:Date.now()};
    revealToast(uiText("export.exported-word-document")+basename(path),path);
    return {path,bytes};
  } catch(e) {
    toast(uiText("export.export-word-failed")+(e.message||e),{error:true,ms:5000});
    return null;
  } finally {
    try { if (restore) await restore(); } finally { busy=false; }
  }
}

async function richFragment(v, range, profile, { element = null, withFigureImages = false } = {}) {
  const content = v.content;
  if (range && (range.collapsed || !content.contains(range.commonAncestorContainer))) {
    throw new Error(uiText("export.selection-changed-please-reselect-and-copy"));
  }
  const scope = element || (range ? range.commonAncestorContainer : content);
  const root = scope.nodeType === 1 ? scope : scope.parentElement;
  const live = [root, ...root.querySelectorAll('*')];
  for (let p = root.parentElement; p && p !== content && content.contains(p); p = p.parentElement) live.push(p);
  const closed = profile ? live.filter(n => n.matches('details:not([open]):not(.front-matter)')) : [];
  try {
    closed.forEach(n => { n.open = true; });
    live.forEach((n, i) => n.setAttribute('data-rid', String(i)));

    const box = document.createElement('div');
    if (element) {
      box.append(element.cloneNode(true));
    } else if (range) {
      box.appendChild(range.cloneContents());
      let anc = range.commonAncestorContainer;
      if (anc.nodeType !== 1) anc = anc.parentElement;
      const wraps = [];
      for (let p = anc; p && p !== content && content.contains(p); p = p.parentElement) {
        if (RICH_ANCESTORS.has(p.tagName) || (p.tagName === 'SPAN' && p.closest('pre')) ||
            (profile && p.matches(PLATFORM_ANCESTORS))) wraps.push(p);
      }
      if (wraps.length) {
        const frag = document.createDocumentFragment();
        while (box.firstChild) frag.appendChild(box.firstChild);
        let inner = frag;
        for (const p of wraps) {
          const w = p.cloneNode(false);
          w.appendChild(inner);
          inner = w;
        }
        box.appendChild(inner);
      }
    } else {
      box.append(...Array.from(content.cloneNode(true).childNodes));
    }
    const L = (n) => {
      const id = n && n.getAttribute && n.getAttribute('data-rid');
      return id != null ? live[Number(id)] : null;
    };
    if (profile) {
      preparePaste(box, L);
      if (range && !element) preserveListStarts(box, L);
    }

    // Mermaid 图表 → 2 倍白底 PNG
    for (const node of Array.from(box.querySelectorAll('.mermaid-block'))) {
      const l = L(node);
      const figures = l?.querySelectorAll('.mermaid-svg > svg');
      if (!figures?.length) {
        if (profile) {
          const pre = document.createElement('pre');
          pre.textContent = l?.querySelector('.mermaid-src')?.textContent || node.textContent;
          node.replaceWith(pre);
          continue;
        }
        // 语法错误保留提示文字，避免悄悄丢失
        if (!node.querySelector('.mermaid-error')) node.remove();
        continue;
      }
      const images = [];
      for (const svg of figures) {
        const { dataUrl, w: natW, h: natH } = await svgToPngDataUrl(svg);
        const r = svg.getBoundingClientRect();
        const rawW = r.width > 0 ? r.width : natW;
        const rawH = r.height > 0 ? r.height : natH;
        const w = Math.min(RICH_IMG_MAX_W, Math.round(rawW));
        const h = Math.max(1, Math.round(rawH * (w / Math.max(1, rawW))));
        const p = document.createElement('p');
        p.setAttribute('style', 'text-align:center;margin:12px 0');
        p.innerHTML = `<img src="${dataUrl}" width="${w}" height="${h}" alt="${esc(figureAlt())}">`;
        images.push(p);
      }
      node.replaceWith(...images);
    }
    if (profile) {
      for (const svg of box.querySelectorAll('svg')) {
        if (svg.closest('.katex') || !box.contains(svg) || !L(svg)) continue;
        const { dataUrl, w, h } = await svgToPngDataUrl(L(svg));
        const img = document.createElement('img');
        img.src = dataUrl; img.width = Math.round(w); img.height = Math.round(h);
        img.alt = uiText("anchor.diagram");
        svg.replaceWith(img);
      }
    }

    // KaTeX 公式 → 2 倍 PNG（带内联 KaTeX 字体；行内公式必须显式传宽高并设 inline-block，否则 scrollWidth 为 0 会得到空画布）
    const katexNodes = Array.from(box.querySelectorAll('.katex'));
    let fontCss = '';
    if (katexNodes.length) {
      try { fontCss = await katexFontFaceCss(); } catch { fontCss = ''; }
    }
    for (const node of katexNodes) {
      if (!box.contains(node)) continue;
      const l = L(node);
      if (!l) continue;
      const r = l.getBoundingClientRect();
      const display = !!l.closest('.katex-display');
      const holder = node.closest('.katex-display') || node.closest('.math-inline') || node;
      const tex = texOf(l);
      try {
        const {data:url} = await mathPng(l,fontCss);
        const img = document.createElement('img');
        img.src = url;
        img.width = Math.max(1, Math.round(r.width));
        img.height = Math.max(1, Math.round(r.height));
        img.alt = tex;
        img.setAttribute('data-postil-math', '1');
        img.setAttribute('style', display ? 'display:block;margin:6px auto' : 'vertical-align:middle');
        holder.replaceWith(img);
      } catch {
        // 个别公式截图失败时退回 TeX 原文，不中断整篇复制
        if (tex) holder.replaceWith(document.createTextNode(display ? `$$${tex}$$` : `$${tex}$`));
      }
    }

    // 本地图片 → data URI（SVG 转 PNG 以兼容 Word / WPS）
    const imgCache = new Map();
    for (const img of Array.from(box.querySelectorAll('img'))) {
      const l = L(img);
      const src = (withFigureImages && l?.currentSrc) || img.getAttribute('src') || '';
      const inlineSvg = profile && /^data:image\/svg\+xml/i.test(src);
      const local = isLocalAssetUrl(src);
      const remote = withFigureImages && !local && /^https?:/i.test(src);
      if (!inlineSvg && !local && !remote) continue;
      try {
        let dataUrl = src;
        if (remote) {
          if (!l?.complete || !l.naturalWidth) throw new Error(uiText("export.image-not-loaded"));
          if (!imgCache.has(src)) imgCache.set(src, await invoke('export_loaded_image', { url: src }));
          dataUrl = imgCache.get(src);
        } else if (local) {
          dataUrl = await urlToDataUrl(src, imgCache);
        }
        const r = l ? l.getBoundingClientRect() : null;
        const natW = (l && l.naturalWidth) || (r && r.width) || 0;
        const natH = (l && l.naturalHeight) || (r && r.height) || 0;
        if (/^data:image\/svg\+xml/i.test(dataUrl)) {
          dataUrl = await rasterizeDataUrlToPng(dataUrl, natW, natH);
        }
        img.setAttribute('src', dataUrl);
        if (natW > 0 && natH > 0) {
          const dispW = Math.min(RICH_IMG_MAX_W, Math.round((r && r.width) || natW));
          const dispH = Math.max(1, Math.round(natH * (dispW / natW)));
          img.setAttribute('width', String(dispW));
          img.setAttribute('height', String(dispH));
        }
      } catch {
        // 读取失败替换为安全缺图占位，不保留 asset.localhost 或本机绝对路径
        img.replaceWith(missingImageEl(img, true));
      }
    }

    // 代码块：先拆掉 .code-block 外壳（去掉头部与行号），再统一为全部 pre（含选区落在代码块内补包出的 pre）内联背景与高亮
    for (const cb of Array.from(box.querySelectorAll('.code-block'))) {
      const pre = cb.querySelector('pre');
      if (pre) cb.replaceWith(pre);
      else cb.remove();
    }
    for (const pre of Array.from(box.querySelectorAll('pre'))) {
      const l = L(pre);
      if (l) inlineStyle(pre, l);
      const cb = l?.closest('.code-block');
      pre.style.background = getComputedStyle(cb || l || pre).backgroundColor;
      pre.style.padding = '10px 14px';
      pre.style.whiteSpace = 'pre-wrap';
      pre.querySelectorAll('[data-rid]').forEach((n) => {
        const ln = L(n);
        if (ln) inlineStyle(n, ln);
      });
    }

    // 去掉交互按钮、代码头部、源码备份、行号、MathML、front matter 和批注占位
    box.querySelectorAll('.mermaid-src, .mermaid-action, .code-head, .code-copy, .ln, .katex-mathml, .footnote-backref, details.front-matter, .cmt-ins, .doc-gate').forEach((n) => n.remove());
    if (v.isWelcome()) box.querySelectorAll('.welcome-actions').forEach((n) => n.remove());
    for (const n of Array.from(box.querySelectorAll('.ct-zh, .ct-en'))) {
      const l = L(n);
      if (!l || getComputedStyle(l).display === 'none') n.remove();
    }
    for (const tw of Array.from(box.querySelectorAll('.table-wrap'))) {
      tw.replaceWith(...Array.from(tw.childNodes));
    }

    // 其余元素内联计算样式
    for (const el of Array.from(box.querySelectorAll('[data-rid]'))) {
      if (el.closest('pre') && el.tagName !== 'PRE') continue;
      const l = L(el);
      if (l && el.tagName !== 'PRE') inlineStyle(el, l, profile === 'figure');
    }
    for (const t of box.querySelectorAll('table')) {
      if (profile === 'figure') continue;
      t.style.borderCollapse = 'collapse';
      t.setAttribute('border', '1');
      t.setAttribute('cellpadding', '6');
    }
    for (const a of box.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (!/^(https?:|mailto:)/i.test(href)) a.removeAttribute('href');
    }
    if (profile) finishPaste(box, profile);
    // 纯文本回退（先于剥离 data-postil-math 生成，区分公式图片与普通图片）
    const holder = document.createElement('div');
    holder.setAttribute('style', 'position:fixed;left:-99999px;top:0;width:900px;white-space:normal');
    holder.innerHTML = box.innerHTML;
    holder.querySelectorAll('img').forEach((img) => {
      const alt = img.getAttribute('alt') || '';
      const isMath = img.hasAttribute('data-postil-math');
      const label = isMath && alt ? `$${alt}$` : alt && alt !== figureAlt() ? uiText("export.photo-1", alt) : uiText("export.chart");
      img.replaceWith(document.createTextNode(label));
    });
    document.body.appendChild(holder);
    const text = holder.innerText;
    holder.remove();

    for (const el of [box, ...box.querySelectorAll('*')]) {
      for (const at of Array.from(el.attributes)) {
        if (profile && el.matches('pre > code') && at.name === 'class' && /^language-[\w+-]+$/.test(at.value)) continue;
        if (at.name.startsWith('data-') || at.name === 'class' || at.name === 'id' || at.name === 'aria-hidden') {
          el.removeAttribute(at.name);
        }
      }
    }

    const baseNode = range && range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer
      : range && range.commonAncestorContainer.parentElement ? range.commonAncestorContainer.parentElement : content;
    const bodyCs = getComputedStyle(content);
    const plainWrap = !!(range && box.children.length === 0);
    const wrapCs = plainWrap ? getComputedStyle(baseNode) : bodyCs;
    const extraWeight = plainWrap && wrapCs.fontWeight && wrapCs.fontWeight !== bodyCs.fontWeight ? `;font-weight:${wrapCs.fontWeight}` : '';
    const extraStyle = plainWrap && wrapCs.fontStyle && wrapCs.fontStyle !== 'normal' ? `;font-style:${wrapCs.fontStyle}` : '';
    const wrapper = document.createElement(profile === 'wechat' ? 'section' : 'div');
    wrapper.style.cssText = `font-family:${wrapCs.fontFamily};font-size:${wrapCs.fontSize};line-height:${bodyCs.lineHeight};color:${wrapCs.color}${extraWeight}${extraStyle}`;
    wrapper.append(...Array.from(box.childNodes));
    return { html: wrapper.outerHTML, text, wrapper };
  } finally {
    live.forEach(n => n.removeAttribute('data-rid'));
    closed.forEach(n => { n.open = false; });
  }
}

export function readingSelection(v) {
  if (!v?.data || v.tab.mode === 'source') return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  return v.content.contains(range.commonAncestorContainer) ? range : null;
}

export function platformCopyScope(v) {
  if (!v?.data) return null;
  const scope = { path: v.tab.path, mode: v.tab.mode };
  const range = readingSelection(v);
  if (range) {
    const boundaries = [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
    return { ...scope, range: range.cloneRange(), boundaries, revision: v.renderSeq };
  }
  const editor = v.tab.mode === 'split' && v.editor?.hasFocus() ? v.editor : null;
  const source = editor?.view.state.selection.ranges.some(range => !range.empty) ? editor.selectedText() : '';
  return source ? { ...scope, source, editor, version: editor.version } : scope;
}

function checkCopyScope(v, scope) {
  if (!scope) return;
  const changed = () => new Error(uiText("export.selection-or-document-has-changed-please-reselect"));
  if (v.disposed || scope.path !== v.tab.path || scope.mode !== v.tab.mode) throw changed();
  if (scope.source && (scope.editor !== v.editor || scope.version !== v.editor.version)) throw changed();
  const range = scope.range;
  if (range) {
    const [start, startOffset, end, endOffset] = scope.boundaries;
    if (scope.revision !== v.renderSeq || range.collapsed || !v.content.contains(range.commonAncestorContainer) ||
        range.startContainer !== start || range.startOffset !== startOffset ||
        range.endContainer !== end || range.endOffset !== endOffset) throw changed();
  }
}

export async function copyRich(v, hooks = {}, profile = null, scope = null) {
  if (!checkExportable(v)) return null;
  const range = scope ? scope.range : readingSelection(v)?.cloneRange();
  const selection = !!(range || scope?.source);
  busy = true;
  let restore = null;
  try {
    checkCopyScope(v, scope);
    let html, text;
    if (scope?.source) {
      const box = document.createElement('div');
      box.style.whiteSpace = 'pre-wrap';
      box.textContent = scope.source;
      html = box.outerHTML;
      text = scope.source;
    } else {
      restore = await prepareForExport(v, hooks, range);
      checkCopyScope(v, scope);
      if (v.disposed) return null;
      ({ html, text } = await richFragment(v, range, profile));
      checkCopyScope(v, scope);
    }
    if (v.disposed) return null;
    if (clipHook) {
      await clipHook({ kind: 'rich', profile, selection, html, text });
    } else {
      await invoke('export_clipboard_rich', { html, text });
    }

    lastExport = { kind: 'rich', selection, htmlLen: html.length, textLen: text.length, at: Date.now() };
    toast(profile ? uiText("export.copied-1-to-paste-to-2", selection ? uiText("export.selection") : uiText("export.full-text"), platformNames[profile]) :
      selection ? uiText("export.other-organiser") : uiText("export.copied-full-text-as-rich-text-to"));
    return { html, text, selection };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', uiText("export.failed-to-copy-rich-text-1", msg));
    toast(uiText("export.copying-to-rich-text-failed-1", msg), { error: true, ms: 4000 });
    return null;
  } finally {
    try { await restore?.(); } finally { busy = false; }
  }
}

/** 右键导出始终绑定当时的对象，切换标签、外部重载或取消保存时不会改写其他图表。 */
function creditedFigure({ xml, w, h }) {
  const artwork = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
  const ns = 'http://www.w3.org/2000/svg';
  const outer = document.createElementNS(ns, 'svg');
  const fontSize = Math.min(10, w / 9);
  const height = Math.ceil(h + fontSize + 8);
  outer.setAttribute('width', w);
  outer.setAttribute('height', height);
  outer.setAttribute('viewBox', `0 0 ${w} ${height}`);
  artwork.setAttribute('width', w);
  artwork.setAttribute('height', h);
  const caption = document.createElementNS(ns, 'text');
  caption.setAttribute('x', w - 2);
  caption.setAttribute('y', h + fontSize + 3);
  caption.setAttribute('text-anchor', 'end');
  caption.setAttribute('font-family', 'sans-serif');
  caption.setAttribute('font-size', fontSize);
  caption.setAttribute('fill', '#64748b');
  caption.textContent = PRODUCT_CREDIT;
  outer.append(document.importNode(artwork, true), caption);
  return { xml: new XMLSerializer().serializeToString(outer), w, h: height };
}

export async function exportFigure(v, node, format, save, revision, hooks = {}) {
  if (!checkExportable(v)) return;
  const table = node.matches('table');
  const page = node.dataset.chartPage;
  const block = page ? node.closest('.mermaid-block') : node;
  const label = table ? uiText("anchor.table") : uiText("anchor.diagram");
  const current = () => {
    if (v.disposed || revision !== v.renderSeq || !v.content.contains(block)) throw new Error(label + uiText("export.changed-re-select"));
  };
  busy = true;
  let restore, stage;
  try {
    current();
    const line = node.closest('[data-line]')?.dataset.line;
    const suffix = '-' + label + (line == null ? '' : '-L' + (Number(line) + 1)) + (page ? '-P' + page : '');
    const path = save ? await invoke('export_save_dialog', { kind: 'figure-' + format, path: v.tab.path, suffix }) : null;
    if (save && !path) return;
    current();
    const range = document.createRange();
    range.selectNode(block);
    restore = await prepareForExport(v, hooks, range);
    current();
    let figure, data;
    if (table) {
      const { wrapper } = await richFragment(v, range, 'figure', { element: node, withFigureImages: format !== 'tsv' });
      const copy = wrapper.querySelector('table');
      if (!copy) throw new Error(uiText("export-platform.table-has-no-exportable-contents"));
      for (const img of copy.querySelectorAll('img')) {
        if (format === 'tsv') img.replaceWith(img.alt || uiText("export.pictures"));
        else if (!img.src.startsWith('data:image/')) img.replaceWith(missingImageEl(img, true));
      }
      const width = node.getBoundingClientRect().width;
      copy.style.boxSizing = 'border-box';
      copy.style.width = width + 'px';
      stage = wrapper;
      stage.style.cssText += `;position:fixed;left:-100000px;top:0;pointer-events:none;width:${width}px`;
      document.body.append(stage);
      if (format === 'tsv') data = tableTsv(copy);
      else {
        await waitForImages(copy);
        figure = await tableFigure(copy, figurePng, format === 'svg');
      }
    } else {
      const svg = page ? block.querySelector('.plantuml-page[data-chart-page="' + page + '"]') :
        node.matches('svg') ? node : node.querySelector(':scope > .mermaid-svg > svg');
      if (!svg) throw new Error(uiText("export.charts-have-not-been-drawn-successfully-check"));
      if (format === 'svg' && block.dataset.chart && block.matches('.mermaid-block')) {
        figure = standaloneChart(svg, block.dataset.chart);
      } else {
        figure = diagramSvg(svg);
        if (format === 'svg' && node.matches('.mermaid-block') && svg.querySelector('foreignObject')) {
          const ds = document.documentElement.dataset;
          const vector = await renderMermaidVector(node, ds.theme || 'postil', ds.scheme || 'light').catch(() => null);
          if (vector?.localName === 'svg' && !vector.querySelector('foreignObject')) figure = diagramSvg(vector, true);
          else figure = await withDiagramFallback(figure, figurePng);
        }
      }
    }
    if (figure && path && layoutSettings().attribution) figure = creditedFigure(figure);
    if (format === 'svg') data = figure.xml;
    if (format === 'png') data = (await figurePng(figure)).split(',')[1];
    current();
    if (!path && clipHook) await clipHook({ kind: format, data });
    else await invoke('export_figure', { source: v.tab.path, path, format, data });
    lastExport = { kind: format, path, at: Date.now() };
    if (path) revealToast(uiText("export.saved-1-2", label, basename(path)), path);
    else toast(uiText("export.copied-1-as-2", label, format.toUpperCase()));
  } catch (e) {
    toast(uiText("export.export-of-1-failed-2", label, e.message || e), { error: true, ms: 4500 });
  } finally {
    stage?.remove();
    try { await restore?.(); } finally { busy = false; }
  }
}

// =========================================================================
// 2. 导出单文件 HTML（自带样式、目录、图表与离线看大图）
// =========================================================================
// 单文件导出使用类名，避免与正文标题 ID 冲突。
const EXPORT_HTML_EXTRA_CSS = `
body.exported { display: block; height: auto; overflow: auto; }
.content > .export-attribution { margin-block-start: 2em; color: var(--muted); font-size: .85em; }
body.exported > .postil-main { margin-left: 0; min-height: 100vh; }
body.exported > .postil-toc {
  position: fixed; left: 0; top: 0; bottom: 0; width: 256px; z-index: 40; display: none; flex-direction: column;
  background: var(--toc-bg); border-right: 1px solid var(--border); font-size: 13px; line-height: 1.45;
}
body.exported > .postil-toc .toc-head { padding: 14px 16px 8px; font-weight: 700; color: var(--heading); font-size: 13.5px; }
body.exported > .postil-toc .toc-body { flex: 1; overflow: auto; padding: 0 8px 28px 6px; }
body.exported > .postil-toc .toc-item { border-radius: 6px; color: var(--fg); }
body.exported > .postil-toc .toc-item:hover { background: var(--hover); }
body.exported > .postil-toc .toc-item a { color: inherit; text-decoration: none; display: block; padding: 4px 8px; overflow-wrap: anywhere; }
body.exported > .postil-toc .toc-item.lvl-1, body.exported > .postil-toc .toc-item.lvl-2 { font-weight: 600; }
@media (min-width: 1000px) {
  body.exported.has-toc > .postil-toc { display: flex; }
  body.exported.has-toc > .postil-main { margin-left: 256px; }
}
body.exported .content { padding: 40px var(--gutter) 12vh; }
body.exported .img-missing { display: inline-block; padding: 2px 8px; border: 1px dashed var(--c-danger); border-radius: 4px; color: var(--c-danger); background: var(--c-danger-bg); font-size: .9em; }
body > .postil-lightbox { position: fixed; inset: 0; z-index: 100; background: var(--lb-bg); }
body > .postil-lightbox .lb-stage { position: absolute; inset: 0; overflow: hidden; cursor: grab; }
body > .postil-lightbox .lb-content { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
body > .postil-lightbox .lb-content svg, body > .postil-lightbox .lb-content img { display: block; max-width: none !important; }
body > .postil-lightbox .lb-hint { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); font-size: 12px; color: var(--muted); background: var(--ui-bg); padding: 4px 12px; border-radius: 20px; pointer-events: none; }
`.trim();

const figureAlt = () => uiText("anchor.diagram");
const exportScript = () => `(function(){
var lb=null,s=1,x=0,y=0,d=null;
function ap(c){c.style.transform='translate('+x+'px,'+y+'px) scale('+s+')';}
function close(){if(lb){lb.remove();lb=null;}}
function open(e){
  var t=e.target.closest('.plantuml-page,.mermaid-block,.content img');if(!t||lb||e.target.closest('a'))return;
  var src=t.matches('img,.plantuml-page')?t:t.querySelector('svg');if(!src)return;
  var r=src.getBoundingClientRect(),w=r.width,h=r.height;if(!w||!h)return;
  lb=document.createElement('div');lb.className='postil-lightbox';lb.innerHTML='<div class="lb-stage"><div class="lb-content"></div></div><div class="lb-hint"></div>';
  lb.querySelector('.lb-hint').textContent=${JSON.stringify(uiText("export.roller-zoom-drag-horizontal-click-on-space")).replaceAll('<', '\\u003c')};
  var c=lb.querySelector('.lb-content'),k=src.cloneNode(true);k.removeAttribute('style');k.setAttribute('width',w);k.setAttribute('height',h);c.appendChild(k);
  document.body.appendChild(lb);s=Math.min((innerWidth-80)/w,(innerHeight-80)/h,4);x=(innerWidth-w*s)/2;y=(innerHeight-h*s)/2;ap(c);
  var st=lb.querySelector('.lb-stage');
  st.addEventListener('wheel',function(ev){ev.preventDefault();var f=ev.deltaY<0?1.15:1/1.15,n=Math.max(.05,Math.min(20,s*f));x=ev.clientX-(ev.clientX-x)*(n/s);y=ev.clientY-(ev.clientY-y)*(n/s);s=n;ap(c);},{passive:false});
  st.addEventListener('mousedown',function(ev){d={x:ev.clientX,y:ev.clientY,tx:x,ty:y,m:false};});
  st.addEventListener('mousemove',function(ev){if(!d)return;d.m=true;x=d.tx+ev.clientX-d.x;y=d.ty+ev.clientY-d.y;ap(c);});
  st.addEventListener('mouseup',function(ev){var moved=d&&d.m;d=null;if(!moved&&ev.target===st)close();});
}
document.addEventListener('click',open);
document.addEventListener('keydown',function(e){if(e.key==='Escape')close();else if(!lb&&(e.key==='Enter'||e.key===' ')&&e.target.matches('.plantuml-page')){e.preventDefault();open(e);}});
function sh(w){var m=w.scrollWidth-w.clientWidth;w.classList.toggle('sh-l',w.scrollLeft>1);w.classList.toggle('sh-r',w.scrollLeft<m-1);}
function mark(){document.querySelectorAll('.content .table-wrap').forEach(function(w){var t=w.querySelector(':scope>table'),wide=!!t&&t.offsetWidth>w.clientWidth+1;w.classList.toggle('scroll',wide);if(wide)sh(w);else w.classList.remove('sh-l','sh-r');});}
mark();addEventListener('resize',mark);
document.addEventListener('scroll',function(e){var w=e.target;if(w&&w.classList&&w.classList.contains('table-wrap'))sh(w);},true);
})();`;

function staticToc(content) {
  let hs = Array.from(content.querySelectorAll(':scope > h1, :scope > h2, :scope > h3, :scope > h4'))
    .filter((h) => h.id);
  const h1 = hs.filter((h) => h.tagName === 'H1');
  if (h1.length === 1 && hs.length > 1 && hs[0] === h1[0]) hs = hs.slice(1);
  if (!hs.length) return '';
  const min = Math.min(...hs.map((h) => Number(h.tagName[1])));
  return hs.map((h) => {
    const lvl = Number(h.tagName[1]);
    return `<div class="toc-item lvl-${lvl}" style="padding-left:${(lvl - min) * 14 + 4}px"><a href="#${esc(h.id)}">${esc(headingText(h) || uiText("export-layout.untitled-text"))}</a></div>`;
  }).join('\n');
}

function safeStyleText(css) {
  return String(css || '').replace(/<\/style/gi, '<\\/style');
}

export async function buildExportHtml(v, hooks = {}, output = null, attachments = null) {
  const restore = await prepareForExport(v, hooks, null, false);
  try {
    return await serializeExportHtml(v, output, attachments);
  } finally {
    await restore();
  }
}

async function serializeExportHtml(v, output, attachments) {
  if (v.disposed) return null;
  const theme = document.documentElement.dataset.theme;
  const fontOverrides = fontOverridesCss();
  const [base, themeCss, printCss, readingFonts] = await Promise.all([
    fetchText('themes/base.css'),
    fetchText(`themes/${theme}.css`),
    fetchText('themes/print.css'),
    inlineReadingFonts(),
  ]);
  if (v.disposed) return null;
  const clone = v.content.cloneNode(true);
  exportDocumentLinks(clone, v.tab.path, output, false, attachments);
  for (const block of clone.querySelectorAll('.mermaid-block')) {
    const result = block.querySelector(':scope > .mermaid-svg');
    if (block.dataset.rendered !== theme + '|light' || !result?.querySelector(':scope > svg, :scope > .mermaid-syntax, :scope > .chart-fallback')) {
      throw new Error(uiText("export.i-don-t-think-so") + (Number(block.dataset.line || 0) + 1) + uiText("export.line-chart-not-yet-completed"));
    }
  }
  clone.querySelectorAll('.chart-hits, .code-copy, .mermaid-src, .mermaid-action, .cmt-ins, .doc-gate').forEach((n) => n.remove());
  if (v.isWelcome()) clone.querySelectorAll('.welcome-actions').forEach((n) => n.remove());
  clone.querySelectorAll('.cursor-block, .postil-flash, .cmt-block, .cmt-cell, .cmt-el, .cmt-on, .cmt-done, .sh-l, .sh-r, .mm-tall').forEach((n) => {
    n.classList.remove('cursor-block', 'postil-flash', 'cmt-block', 'cmt-cell', 'cmt-el', 'cmt-on', 'cmt-done', 'sh-l', 'sh-r', 'mm-tall');
  });
  const imgCache = new Map();
  for (const img of Array.from(clone.querySelectorAll('img'))) {
    const src = img.getAttribute('src') || '';
    if (!isLocalAssetUrl(src)) continue;
    try {
      img.setAttribute('src', await urlToDataUrl(src, imgCache));
    } catch {
      if (attachments) throw Error(msg('missing'));
      // 读取失败替换为安全缺图占位，不保留 asset.localhost 或本机绝对路径
      img.replaceWith(missingImageEl(img, false));
    }
  }
  const katexCss = clone.querySelector('.katex') ? await inlineKatexCss() : '';
  if (layoutSettings().attribution) clone.append(el('footer', 'export-attribution', { text: PRODUCT_CREDIT }));
  const title = docTitle(v);
  const toc = staticToc(v.content);
  return '<!doctype html>\n' +
    `<html lang="${getLanguage()}" data-theme="${esc(theme)}" data-scheme="light">\n<head>\n<meta charset="utf-8">\n` +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<meta name="generator" content="Postil">\n<title>${esc(title)}</title>\n` +
    `<style>\n${[katexCss, readingFonts, base, themeCss, fontOverrides, EXPORT_HTML_EXTRA_CSS, printCss].map(safeStyleText).join('\n')}\n</style>\n</head>\n` +
    `<body class="exported${toc ? ' has-toc' : ''}">\n` +
    (toc ? `<nav class="postil-toc" aria-label="${esc(uiText("export-layout.outline"))}"><div class="toc-head">${esc(uiText("export-layout.outline"))}</div><div class="toc-body">\n${toc}\n</div></nav>\n` : '') +
    `<main class="postil-main"><article class="content">\n${clone.innerHTML}\n</article></main>\n` +
    `<script>${exportScript()}</script>\n</body>\n</html>\n`;
}

async function inspectExport(v, target, template = null, interactive = true) {
  if (v.stale || v.editTimer || v.refreshSoon?.pending()) v.update();
  if (v.wikiReady) await v.wikiReady;
  const source = v.tab.path, text = v.text(), workspace = v.hooks.workspace();
  const root = workspace && isUnder(source, workspace) ? workspace : dirname(source).replace(/^([a-z]:)$/i, '$1\\');
  const attachments = new Map(), warnings = [], errors = [];
  exportDocumentLinks(v.content.cloneNode(true), source, source, false, attachments);
  const files = Array.from(attachments.values(), entry => entry.path);
  const protectedPaths = [source, template, ...files].filter(Boolean);
  for (const img of v.content.querySelectorAll('img[src]')) {
    const url = img.getAttribute('src');
    const local = /^(?:https?:\/\/asset\.localhost\/|asset:\/\/localhost\/)([^?#]+)/i.exec(url);
    if (local) {
      try { protectedPaths.push(decodeURIComponent(local[1])); } catch { /* 无效编码由文档检查提示 */ }
    } else if (/^(?:https?:)?\/\//i.test(url)) warnings.push(msg('remote') + ' · ' + url);
  }
  if (target) {
    const [exists, conflicts] = await invoke('export_conflicts', { target, protected: protectedPaths });
    if (conflicts.length) errors.push(msg('blocked') + ' · ' + conflicts.join(', '));
    else if (exists) warnings.push(msg('overwrite') + ' · ' + target);
    if (!interactive) {
      if (errors.length) throw Error(errors[0]);
      return true;
    }
  } else {
    for (const file of files) if (!isUnder(file, root)) errors.push(msg('outside') + ' · ' + file);
  }
  if (!v.cmts.loaded) await v.cmts.load({ detectRemoved: false });
  if (v.cmts.error) warnings.push(msg('check-failed') + ' · ' + v.cmts.error);
  for (const c of v.cmts.list) {
    if (c.status !== 'resolved' && c.priority === 'must') warnings.push(msg('required') + ' · ' + (c.thread?.[0]?.body || c.id));
  }
  const report = await invoke('document_health', { path: source, text, workspace });
  for (const issue of report.issues) {
    if (!['missing-image', 'broken-link'].includes(issue.type)) continue;
    (target ? warnings : errors).push(msg('line', issue.line) + ' · ' + issue.message);
  }
  const body = el('div', 'review-list');
  for (const warning of [...errors, ...warnings]) body.append(el('p', 'review-warning', { text: warning }));
  const valid = () => !v.disposed && v.tab.path === source && v.text() === text && v.hooks.workspace() === workspace;
  if (target) {
    if (errors.length || warnings.length) {
      const buttons = [{ id: 'cancel', label: uiText('ai_cli.cancel'), primary: true }];
      if (!errors.length) buttons.push({ id: 'continue', label: msg('export-go') });
      const choice = await choose({ kind: 'preflight', title: msg('preflight'), body, wide: true, buttons, cancel: 'cancel' });
      if (choice !== 'continue' || errors.length) return false;
    }
    if (!valid()) throw Error(msg('changed'));
    return true;
  }
  const folder = el('input', 'dlg-input', { type: 'text', 'aria-label': msg('folder') });
  folder.value = source.replace(/\.[^\\/.]+$/, '') + '-offline';
  body.append(el('p', '', { text: msg('package-note') }), el('strong', '', { text: msg('attachments', files.length) }));
  for (const file of files) body.append(el('div', '', { text: file }));
  const alert = el('p', 'review-warning', { role: 'alert' });
  folder.oninput = () => { alert.textContent = ''; };
  body.append(el('p', '', { text: msg('folder') }), folder, alert);
  const buttons = [{ id: 'cancel', label: uiText('ai_cli.cancel') }];
  if (!errors.length) buttons.push({ id: 'package', label: msg('package'), primary: true });
  for (;;) {
    const choice = await choose({ kind: 'delivery', title: msg('preflight'), body, wide: true, buttons, cancel: 'cancel' });
    if (choice !== 'package' || errors.length) return null;
    const dest = folder.value.trim();
    if (!/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(dest)) { alert.textContent = msg('empty-folder'); continue; }
    const [exists] = await invoke('export_conflicts', { target: dest, protected: [] });
    if (exists) { alert.textContent = msg('folder-exists'); continue; }
    if (!valid()) throw Error(msg('changed'));
    return { root, folder: dest, files, valid };
  }
}

export async function exportPackage(v, hooks) {
  if (!checkExportable(v)) return null;
  busy = true;
  try {
    const plan = await inspectExport(v, null);
    if (!plan) return null;
    const { root, folder, files, valid } = plan;
    const actual = new Map();
    const html = await buildExportHtml(v, hooks, null, actual);
    if (!html || !valid() || actual.size !== files.length || Array.from(actual.values()).some((a, i) => a.path !== files[i])) throw Error(msg('changed'));
    await invoke('export_package', { root, folder, files, html });
    const path = folder + '/index.html';
    lastExport = { kind: 'package', path, at: Date.now() };
    revealToast(msg('package-ready'), path);
    return lastExport;
  } finally { busy = false; }
}

export async function exportHtml(v, { path = null } = {}, hooks = {}) {
  if (!checkExportable(v)) return null;
  busy = true;
  try {
    let target = path;
    if (!target) {
      target = await invoke('export_save_dialog', { kind: 'html', path: v.tab.path, suffix: '' });
      if (!target || v.disposed) return null;
    }
    if (!(await inspectExport(v, target, null, !path))) return null;
    toast(uiText("export.exporting-html"), { ms: 6000 });
    const html = await buildExportHtml(v, hooks, target);
    if (!html || v.disposed) {
      if (v.disposed) toast(uiText("export.original-document-closed-export-html-canceled"));
      return null;
    }
    const bytes = await invoke('export_write_html', { source: v.tab.path || '', path: target, html });
    lastExport = { kind: 'html', path: target, bytes, at: Date.now() };
    revealToast(uiText("export.exported-html-1", basename(target)), target);
    return { path: target, bytes };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', uiText("export.export-html-failed-1", msg));
    toast(uiText("export.export-html-failed-1", msg), { error: true, ms: 4500 });
    return null;
  } finally {
    busy = false;
  }
}

// =========================================================================
// 3. 复制为长图 / 导出长图 PNG（WebView2 CDP 分片高清截取 + Rust 拼接）
// =========================================================================
function longImageBounds(content, sec) {
  const cr = content.getBoundingClientRect();
  const sy = window.scrollY;
  let y0 = cr.top + sy;
  let y1 = cr.bottom + sy;
  if (sec && sec.start && sec.start.isConnected) {
    y0 = sec.start.getBoundingClientRect().top + sy - 28;
    if (sec.end && sec.end.isConnected) {
      y1 = sec.end.getBoundingClientRect().top + sy - 12;
    } else {
      const last = content.lastElementChild;
      y1 = (last ? last.getBoundingClientRect().bottom + sy : y1) + 36;
    }
  }
  y0 = Math.max(0, Math.floor(y0));
  // 兜底：若区域内仍有不可折行的超宽元素（如超长公式）超出容器右边界，按实际溢出宽度外扩截取矩形
  let right = cr.right;
  for (const ch of content.children) {
    const r = ch.getBoundingClientRect();
    if (r.bottom + sy < y0 || r.top + sy > y1) continue;
    const edge = Math.max(r.right, r.left + ch.scrollWidth);
    if (edge > right + 1) right = edge;
  }
  const padR = right > cr.right + 1 ? 32 : 0;
  return {
    x: Math.max(0, Math.floor(cr.left)),
    y: y0,
    width: Math.ceil(right - cr.left + padR),
    height: Math.max(1, Math.ceil(y1 - y0)),
  };
}

export async function exportLongImage(v, { scope = 'all', dest = 'clipboard', path = null, configure = false } = {}, hooks = {}) {
  if (!checkExportable(v)) return null;
  busy = true;
  let restore = null;
  let metricsSet = false;
  let marks = null;
  let batchObserver = null;
  try {
    const prefs = configure ? await layoutOptions('image') : layoutSettings();
    if (!prefs || v.disposed) return null;
    let target = path;
    if (dest === 'file' && !target) {
      target = await invoke('export_save_dialog', {
        kind: 'png',
        path: v.tab.path,
        suffix: scope === 'section' ? uiText("export.the-chapter") : '',
      });
      if (!target || v.disposed) return null;
    }
    if (dest === 'file' && !(await inspectExport(v, target, null, !path))) return null;
    // 切换布局前先记下当前章节（源码模式下若预览过期先刷新，确保标题节点存在）
    if (scope === 'section' && v.tab.mode === 'source' && (v.stale || v.editTimer || (v.refreshSoon && v.refreshSoon.pending && v.refreshSoon.pending()))) {
      v.update();
    }
    const sec = scope === 'section' ? currentSection(v) : null;
    let sectionRange = null;
    if (sec) {
      sectionRange = document.createRange();
      sectionRange.selectNodeContents(v.content);
      sectionRange.setStartBefore(sec.start);
      if (sec.end) sectionRange.setEndBefore(sec.end);
    }
    toast(uiText("export.making-a-growth-map"), { ms: 10000 });
    restore = await prepareForExport(v, hooks, sectionRange);
    if (sec && (!sec.start.isConnected || (sec.end && !sec.end.isConnected))) {
      throw new Error(uiText("export.chapter-changed-please-re-export"));
    }
    if (v.disposed) { toast(uiText("export.original-document-closed-raw-growth-map-cancelled")); return null; }
    await invoke('export_capture_begin', { width: 960, height: 1000 });
    metricsSet = true;
    document.documentElement.classList.add('export-capture');
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await nextFrame();
    await nextFrame();
    await document.fonts.ready;
    await nextFrame();
    if (v.disposed) { toast(uiText("export.original-document-closed-raw-growth-map-cancelled")); return null; }

    const content = v.content;
    const rect = longImageBounds(content, sec);
    const rects = imageSegments(rect, content.children, window.scrollY, prefs.imageSegmentHeight);
    if (rects.length > 1 && dest === 'clipboard') {
      await invoke('export_capture_end');
      metricsSet = false;
      await restore();
      restore = null;
      const id = await choose({
        title: uiText("export.long-chart-needs-a-segment"), kind: 'image-segments',
        message: uiText("export.this-content-will-be-divided-into-1", rects.length),
        buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'save', label: uiText("export.save-segments"), primary: true }],
      });
      if (id !== 'save' || v.disposed) return null;
      busy = false;
      return await exportLongImage(v, { scope, dest: 'file' }, hooks);
    }
    let batchId;
    if (rects.length > 1) {
      batchId = crypto.randomUUID();
      v.el.dataset.imageExportBatch = batchId;
      batchObserver = new MutationObserver(() => { delete v.el.dataset.imageExportBatch; });
      batchObserver.observe(content, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    marks = imageMarks(rects, prefs);
    if (marks) await nextFrame();
    if (v.disposed) return null;
    const rustDest = dest === 'clipboard' && clipHook ? 'memory' : dest;
    const res = rects.length > 1
      ? await invoke('export_capture_segments', { rects, path: target, batchId })
      : await invoke('export_capture_finish', { rect, dest: rustDest, path: target, source: v.tab.path || '' });
    marks?.remove();

    // 先恢复视口和页面，再出提示
    await invoke('export_capture_end').catch(() => {});
    metricsSet = false;
    await restore();
    restore = null;

    if (res.parts) {
      lastExport = { kind: 'png', scope, section: sec?.title ?? null, path: res.folder, parts: res.parts, at: Date.now() };
      revealToast(uiText("export.exported-1-long-image-2", res.parts.length, basename(res.folder)), res.files[0]);
      return { ...res, path: res.folder, scope, section: sec?.title ?? null };
    }
    if (dest === 'clipboard' && clipHook) {
      await clipHook({ kind: 'image', scope, section: sec ? sec.title : null, ...res });
    }
    lastExport = {
      kind: dest === 'file' ? 'png' : 'image',
      scope,
      section: sec ? sec.title : null,
      path: target,
      width: res.width,
      height: res.height,
      bytes: res.bytes,
      tiles: res.tiles,
      scale: res.scale,
      at: Date.now(),
    };
    const dim = `${res.width} × ${res.height}`;
    if (dest === 'file') {
      revealToast(uiText("export.exported-long-image-1-2", dim, basename(target)), target);
    } else {
      const label = scope === 'section' && sec ? uiText("export.current-chapter") : uiText("export.full-text");
      toast(uiText("export.copied-1-long-diagram-2-which-can", label, dim));
    }
    return { ...res, path: target, scope, section: sec ? sec.title : null };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', uiText("export.1", msg));
    toast(uiText("export.1", msg), { error: true, ms: 4500 });
    return null;
  } finally {
    if (batchObserver) {
      batchObserver.disconnect();
      delete v.el.dataset.imageExportBatch;
    }
    marks?.remove();
    if (metricsSet) await invoke('export_capture_end').catch(() => {});
    if (restore) await restore();
    busy = false;
  }
}

// =========================================================================
// 4. 导出 PDF（带书签，WebView2 CDP Page.printToPDF）
// =========================================================================
async function writePdfDocument(v, path, prefs, printNodes, appendix = null) {
  const meta = coverMetadata(v.content);
  const title = meta.title || docTitle(v);
  document.title = title;
  pdfFrontPages(v.content, prefs, title, meta, headingText, printNodes);
  if (appendix) {
    v.content.append(appendix);
    printNodes.push(appendix);
  }
  await nextFrame();
  if (v.disposed) return null;
  const links = exportDocumentLinks(v.content, v.tab.path, path, true);
  try {
    return await invoke('export_pdf', { path, source: v.tab.path || '', layout: {
      title, header: prefs.pdfHeader, footer: prefs.pdfFooter, relativeLinkId: links.relativeLinkId,
      logo: prefs.pdfLogo, logoPosition: prefs.pdfLogoPosition, attribution: prefs.attribution,
    } });
  } finally {
    links.restore();
  }
}

export async function exportPdf(v, { path = null, configure = false } = {}, hooks = {}) {
  if (!checkExportable(v)) return null;
  busy = true;
  let restore = null;
  const printNodes = [];
  try {
    const prefs = configure ? await layoutOptions('pdf') : layoutSettings();
    if (!prefs || v.disposed) return null;
    let target = path;
    if (!target) {
      target = await invoke('export_save_dialog', { kind: 'pdf', path: v.tab.path, suffix: '' });
      if (!target || v.disposed) return null;
    }
    if (!(await inspectExport(v, target, null, !path))) return null;
    toast(uiText("export.generating-pdf"), { ms: 10000 });
    restore = await prepareForExport(v, hooks);
    if (v.disposed) { toast(uiText("export.original-document-closed-export-of-pdf-canceled")); return null; }
    const appendix = prefs.includeComments ? commentAppendix(await v.cmts.reportRows()) : null;
    if (v.disposed) return null;
    const res = await writePdfDocument(v, target, prefs, printNodes, appendix);
    if (!res) { toast(uiText("export.original-document-closed-export-of-pdf-canceled")); return null; }
    printNodes.forEach((node) => node.remove());
    await restore();
    restore = null;
    lastExport = { kind: 'pdf', path: target, bytes: res.bytes, outline: res.outline, at: Date.now() };
    revealToast(uiText("export.exported-pdf-1", basename(target)), target);
    return { path: target, ...res };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', uiText("export.export-of-pdf-failed-1", msg));
    toast(uiText("export.export-of-pdf-failed-1", msg), { error: true, ms: 4500 });
    return null;
  } finally {
    printNodes.forEach((node) => node.remove());
    if (restore) await restore();
    busy = false;
  }
}

/** 命令行隐窗只渲染指定文档，复用桌面排版与写出函数。 */
export async function exportSnapshot(content, source, path, format) {
  const v = { content, tab: { path: source }, isWelcome: () => false };
  const prefs = layoutSettings();
  for (const img of content.querySelectorAll('img[loading="lazy" i]')) img.loading = 'eager';
  await waitForImages(content);
  await document.fonts.ready;
  if (format === 'html') {
    const html = await serializeExportHtml(v, path);
    await invoke('export_write_html', { source, path, html });
    return path;
  }
  if (format === 'pdf') {
    await writePdfDocument(v, path, prefs, []);
    return path;
  }

  await invoke('export_capture_begin', { width: 960, height: 1000 });
  const root = document.documentElement;
  const doc = content.closest('.export-target');
  let marks;
  try {
    root.classList.add('export-capture');
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await nextFrame();
    await nextFrame();
    const rect = longImageBounds(content, null);
    const rects = imageSegments(rect, content.children, window.scrollY, prefs.imageSegmentHeight);
    marks = imageMarks(rects, prefs);
    if (marks) await nextFrame();
    if (rects.length > 1) {
      const batchId = crypto.randomUUID();
      doc.dataset.imageExportBatch = batchId;
      const result = await invoke('export_capture_segments', { rects, path, batchId });
      return result.folder;
    }
    await invoke('export_capture_finish', { rect, dest: 'file', path, source });
    return path;
  } finally {
    marks?.remove();
    delete doc.dataset.imageExportBatch;
    root.classList.remove('export-capture');
    await invoke('export_capture_end').catch(() => {});
  }
}

// =========================================================================
// 5. 打印（Ctrl+P）
// =========================================================================
export async function printDocument(v, hooks = {}) {
  if (!checkExportable(v)) return false;
  busy = true;
  let restore = null;
  try {
    restore = await prepareForExport(v, hooks);
    if (v.disposed) return false;
    const title = docTitle(v);
    document.title = title;
    await nextFrame();
    if (v.disposed) return false;
    if (printHook) {
      await printHook({ title, view: v });
    } else {
      // 等 afterprint 触发后再恢复浅色与界面状态，兼容同步与异步的 WebView2 打印对话框
      const afterPrint = new Promise((resolve) => {
        window.addEventListener('afterprint', () => resolve(), { once: true });
      });
      window.print();
      await afterPrint;
    }
    lastExport = { kind: 'print', title, at: Date.now() };
    return true;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', uiText("export.print-failed-1", msg));
    toast(uiText("export.print-failed-1", msg), { error: true, ms: 4000 });
    return false;
  } finally {
    if (restore) await restore();
    busy = false;
  }
}
