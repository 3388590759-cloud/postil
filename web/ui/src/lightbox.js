// 看大图（F2-05）：点击图片或 Mermaid 图打开；滚轮以光标为中心缩放，拖动平移，
// 双击在“适应窗口”和“原始大小”之间切换；Esc、点击空白处或 × 关闭。
// 工具栏另有“定位源码”（跳到这张图在源码里的位置）和“复制图片”（PNG，可以直接粘贴到微信、Word）
import { getLanguage, t as uiText } from './i18n.js';
import { el, toast } from './util.js';
import { shortcutFor, shortcutHint } from './shortcuts.js';

const MIN = 0.05, MAX = 16;
/** 复制图片时画布的上限：单边和总像素（WebView 的画布超过上限会直接变空白） */
const CANVAS_SIDE = 16384, CANVAS_AREA = 40e6;
let box = null, stage = null, item = null, pct = null, srcBtn = null, copyBtn = null;
let st = null;
let lastFocus = null;
/** 打开时的原始元素和“定位源码”的回调 */
let origin = null, onSource = null;
/** 打开大图的文档视图：它被切走或关闭时，大图一起关闭 */
let owner = null;
let lastCopy = null;
/** 复制序号：只有最后发起的那次复制可以写剪贴板、出提示 */
let copySeq = 0;
/** 剪贴板出口：默认系统剪贴板；测试换成内存出口，不碰测试机用户的剪贴板 */
let clip = null;

function build() {
  const language = getLanguage();
  if (box?.lang === language) return;
  box?.remove();
  box = el('div', 'lightbox', { lang: language, role: 'dialog', 'aria-modal': 'true', 'aria-label': uiText("lightbox.view-large-charts"), tabindex: '-1' });
  box.hidden = true;
  stage = el('div', 'lb-stage');
  item = el('div', 'lb-item');
  stage.append(item);
  const bar = el('div', 'lb-bar');
  const btn = (command, label, title) => {
    const b = el('button', 'lb-btn', { type: 'button', 'data-command': command, 'aria-label': title, text: label });
    b.addEventListener('click', (e) => { e.stopPropagation(); lightboxCommand(command); });
    return b;
  };
  pct = el('span', 'lb-pct');
  srcBtn = btn('lightboxSource', uiText("lightbox.position-source"), uiText("lightbox.view-in-source"));
  copyBtn = btn('lightboxCopy', uiText("lightbox.copy-image"), uiText("lightbox.copying-as-png-picture"));
  bar.append(
    btn('lightboxZoomOut', '−', uiText("lightbox.zoom-out")),
    pct,
    btn('lightboxZoomIn', '+', uiText("lightbox.zoom-in")),
    btn('lightboxFit', uiText("lightbox.adaptation"), uiText("lightbox.adapt-to-window")),
    btn('lightboxActual', '1:1', uiText("lightbox.original-size")),
    el('span', 'lb-sep'),
    srcBtn,
    copyBtn,
    el('span', 'lb-sep'),
    btn('lightboxClose', '×', uiText("ai_cli.close")),
  );
  const hint = el('div', 'lb-hint', { text: uiText("lightbox.roller-zoom-direction-keys-or-drag-and") });
  box.append(stage, bar, hint);
  document.body.append(box);

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const f = Math.exp(-Math.max(-300, Math.min(300, e.deltaY)) * 0.0018);
    zoomAt(st.s * f, e.clientX, e.clientY);
  }, { passive: false });
  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('dblclick', (e) => {
    const fitS = fitScale();
    if (Math.abs(st.s - fitS) < 0.01) zoomAt(1, e.clientX, e.clientY); else fit();
  });
}

function onDown(e) {
  if (e.button !== 0) return;
  const sx = e.clientX, sy = e.clientY, ox = st.x, oy = st.y;
  let moved = false;
  const onItem = item.contains(e.target);
  try { stage.setPointerCapture(e.pointerId); } catch { /* 已释放 */ }
  const move = (ev) => {
    const dx = ev.clientX - sx, dy = ev.clientY - sy;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    stage.classList.add('dragging');
    st.x = ox + dx; st.y = oy + dy;
    apply();
  };
  const up = () => {
    stage.removeEventListener('pointermove', move);
    stage.removeEventListener('pointerup', up);
    stage.removeEventListener('pointercancel', up);
    stage.classList.remove('dragging');
    // 在图外的空白处单击（没有拖动）就关闭
    if (!moved && !onItem) closeLightbox();
  };
  stage.addEventListener('pointermove', move);
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
}

function apply() {
  item.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.s})`;
  pct.textContent = Math.round(st.s * 100) + '%';
}

function area() {
  const r = stage.getBoundingClientRect();
  return { w: r.width, h: r.height, left: r.left, top: r.top };
}

function fitScale() {
  const a = area();
  const s = Math.min((a.w - 64) / st.w, (a.h - 96) / st.h);
  // 位图最多按原始大小显示；矢量图可以放大到 2 倍，方便看清小字
  return Math.max(MIN, Math.min(st.vector ? 2 : 1, s));
}

function center(s) {
  const a = area();
  st.s = s;
  st.x = (a.w - st.w * s) / 2;
  st.y = (a.h - 40 - st.h * s) / 2;
  apply();
}

function fit() { center(fitScale()); }
function actual() { center(1); }

function zoomAt(s, cx, cy) {
  s = Math.max(MIN, Math.min(MAX, s));
  const a = area();
  const px = cx - a.left, py = cy - a.top;
  // 光标下的那一点缩放前后保持不动
  st.x = px - (px - st.x) * (s / st.s);
  st.y = py - (py - st.y) * (s / st.s);
  st.s = s;
  apply();
}

function zoomBy(f) {
  const a = area();
  zoomAt(st.s * f, a.left + a.w / 2, a.top + a.h / 2);
}

function cloneDiagram(svg) {
  const vb = svg.viewBox && svg.viewBox.baseVal;
  const r = svg.getBoundingClientRect();
  const w = vb && vb.width ? vb.width : r.width;
  const h = vb && vb.height ? vb.height : r.height;
  const node = svg.cloneNode(true);
  node.querySelector('.chart-hits')?.remove();
  node.removeAttribute('style');
  node.removeAttribute('tabindex');
  node.setAttribute('width', String(w));
  node.setAttribute('height', String(h));
  return { node, w, h };
}

function diagramSvg(src) {
  return src.matches('.plantuml-page') ? src : src.querySelector('.mermaid-svg svg');
}

export function refreshLightbox(view, changed) {
  if (!st?.vector || owner !== view || !changed.includes(st.block)) return;
  const svg = st.page ? st.block.querySelector('.plantuml-page[data-chart-page="' + st.page + '"]') : diagramSvg(st.block);
  if (!svg) { closeLightbox(); return; }
  if (st.page) {
    if (lastFocus === origin) lastFocus = svg;
    origin = svg;
  }
  const { node, w, h } = cloneDiagram(svg);
  item.replaceChildren(node);
  item.style.width = w + 'px';
  item.style.height = h + 'px';
  st.w = w;
  st.h = h;
}

/**
 * 打开：img、图表块或 PlantUML 分页图中的一页
 * @param opts.onSource 点“定位源码”时调用（灯箱先关闭）；不传则不显示这个按钮
 * @param opts.owner    打开大图的文档视图，见 closeLightboxOf
 */
export function openLightbox(src, opts = {}) {
  build();
  let node, w, h, vector = false;
  if (src.tagName === 'IMG') {
    if (!src.naturalWidth) {
      if (!src.complete) src.addEventListener('load', () => openLightbox(src, opts), { once: true });
      return;
    }
    node = el('img', 'lb-img', { src: src.currentSrc || src.src, alt: src.alt || '', draggable: 'false' });
    w = src.naturalWidth; h = src.naturalHeight;
  } else {
    const svg = diagramSvg(src);
    if (!svg) return;
    ({ node, w, h } = cloneDiagram(svg));
    vector = true;
  }
  item.replaceChildren(node);
  item.classList.toggle('vector', vector);
  item.style.width = w + 'px';
  item.style.height = h + 'px';
  st = { x: 0, y: 0, s: 1, w, h, vector, block: src.closest('.mermaid-block'), page: src.dataset.chartPage };
  origin = src;
  owner = opts.owner || null;
  onSource = typeof opts.onSource === 'function' ? opts.onSource : null;
  srcBtn.hidden = !onSource;
  copyBtn.textContent = uiText("lightbox.copy-image");
  for (const button of box.querySelectorAll('button[data-command]')) {
    const key = shortcutHint(button.dataset.command);
    button.title = button.getAttribute('aria-label') + (key ? ` (${key})` : '');
  }
  lastFocus = document.activeElement;
  box.hidden = false;
  fit();
  box.focus?.();
}

export function closeLightbox() {
  if (!box || box.hidden) return;
  box.hidden = true;
  item.replaceChildren();
  st = null;
  origin = null;
  owner = null;
  onSource = null;
  if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
}

/** 文档视图被切走或关闭时调用：大图是它打开的就一起关闭，“定位源码”不会改到看不见的文档 */
export function closeLightboxOf(view) {
  if (view && view === owner) closeLightbox();
}

/** 换剪贴板出口（测试用）；传 null 恢复系统剪贴板 */
export function useClipboard(impl) { clip = impl || null; }

export const lightboxOpen = () => !!box && !box.hidden;

function gotoSource() {
  const fn = onSource;
  if (!fn) return;
  closeLightbox();
  fn();
}

function loadImage(url, cors) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (cors) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(uiText("export.failed-to-load-the-picture")));
    img.src = url;
  });
}

/** 图表或图片 → PNG。矢量图按 2 倍分辨率输出（粘贴到 Word、微信后放大也清楚），底色用图表背景色 */
async function toPng(src) {
  let w, h, url, cors = false, bg = null, vector = false;
  if (src.tagName === 'IMG') {
    w = src.naturalWidth; h = src.naturalHeight;
    url = src.currentSrc || src.src;
    // 本地图片走 asset 协议，跟页面不同源：要带 CORS 请求，画布才能导出
    cors = !/^(data|blob):/i.test(url);
  } else {
    const svg = diagramSvg(src);
    if (!svg) throw new Error(uiText("lightbox.the-chart-s-not-ready-yet"));
    const vb = svg.viewBox && svg.viewBox.baseVal;
    const r = svg.getBoundingClientRect();
    w = vb && vb.width ? vb.width : r.width;
    h = vb && vb.height ? vb.height : r.height;
    const { node: clone } = cloneDiagram(svg);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    // 用 data: 地址而不是 blob:：带 foreignObject（Mermaid 的 HTML 标签）的 SVG 从 blob: 载入会污染画布，导不出 PNG
    url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
    vector = true;
    bg = getComputedStyle(src).getPropertyValue('--diagram-bg').trim() || getComputedStyle(document.body).backgroundColor;
  }
  const img = await loadImage(url, cors).catch((e) => {
    // 网络图片不允许跨域读取时，带 CORS 的请求会直接失败
    if (cors && /^https?:/i.test(url) && !/^https?:\/\/asset\.localhost\//i.test(url)) e.name = 'SecurityError';
    throw e;
  });
  const scale = Math.min(vector ? 2 : 1, CANVAS_SIDE / w, CANVAS_SIDE / h, Math.sqrt(CANVAS_AREA / (w * h)));
  const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, cw, ch); }
  ctx.drawImage(img, 0, 0, cw, ch);
  const blob = await new Promise((resolve, reject) => {
    try { canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(uiText("lightbox.it-s-too-big")))), 'image/png'); } catch (e) { reject(e); }
  });
  return { blob, w: cw, h: ch };
}

/**
 * 把当前看的图复制为 PNG；成功返回 { w, h, bytes }，失败返回 null（已提示原因）。
 * 连续复制时只有最后一次生效：较早的那次被取代后不写剪贴板、不出提示，也返回 null
 */
export async function copyImage(src = origin) {
  if (!src) return null;
  const seq = ++copySeq;
  const stale = () => seq !== copySeq;
  try {
    const { blob, w, h } = await toPng(src);
    // 生成 PNG 期间又发起了新的复制：这次作废。剪贴板按调用顺序写入，旧的不会再盖掉新的
    if (stale()) return null;
    await (clip || navigator.clipboard).write([new ClipboardItem({ 'image/png': blob })]);
    if (stale()) return null;
    lastCopy = { w, h, bytes: blob.size, at: Date.now() };
    if (copyBtn && src === origin) {
      const copied = uiText("comments.copied");
      copyBtn.textContent = copied;
      setTimeout(() => { if (copyBtn && copyBtn.textContent === copied) copyBtn.textContent = uiText("lightbox.copy-image"); }, 1400);
    }
    toast(uiText("lightbox.photos-copied-1-x-2", w, h));
    return lastCopy;
  } catch (e) {
    if (stale()) return null;
    const msg = e && e.name === 'SecurityError'
      ? uiText("lightbox.this-picture-comes-from-the-internet-it")
      : uiText("lightbox.copy-failed") + ((e && e.message) || e);
    toast(msg, { error: true });
    return null;
  }
}

/** 灯箱打开时由全局快捷键处理调用；返回 true 表示已处理 */
export function lightboxKey(e) {
  if (!lightboxOpen()) return false;
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const controls = [...box.querySelectorAll('button:not([hidden]):not(:disabled)')];
    const current = controls.indexOf(document.activeElement);
    const next = current < 0 ? (e.shiftKey ? controls.length - 1 : 0) : (current + (e.shiftKey ? -1 : 1) + controls.length) % controls.length;
    controls[next]?.focus();
    return true;
  }
  return lightboxCommand(shortcutFor(e, ['lightbox']));
}

export function lightboxCommand(action) {
  if (!lightboxOpen()) return false;
  switch (action) {
    case 'lightboxClose': closeLightbox(); break;
    case 'lightboxZoomIn': zoomBy(1.25); break;
    case 'lightboxZoomOut': zoomBy(1 / 1.25); break;
    case 'lightboxFit': fit(); break;
    case 'lightboxActual': actual(); break;
    case 'lightboxSource': gotoSource(); break;
    case 'lightboxCopy': copyImage(); break;
    case 'lightboxLeft': st.x += 60; apply(); break;
    case 'lightboxRight': st.x -= 60; apply(); break;
    case 'lightboxUp': st.y += 60; apply(); break;
    case 'lightboxDown': st.y -= 60; apply(); break;
    default: return false;
  }
  return true;
}

/** 测试与诊断 */
export const lightboxState = () => (st ? { ...st, source: !!onSource, lastCopy } : null);
