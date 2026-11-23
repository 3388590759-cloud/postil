// 看大图（F2-05）：点击图片或 Mermaid 图打开；滚轮以光标为中心缩放，拖动平移，
// 双击在“适应窗口”和“原始大小”之间切换；Esc、点击空白处或 × 关闭
import { el } from './util.js';

const MIN = 0.05, MAX = 16;
let box = null, stage = null, item = null, pct = null;
let st = null;
let lastFocus = null;

function build() {
  if (box) return;
  box = el('div', 'lightbox', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '查看大图', tabindex: '-1' });
  box.hidden = true;
  stage = el('div', 'lb-stage');
  item = el('div', 'lb-item');
  stage.append(item);
  const bar = el('div', 'lb-bar');
  const btn = (label, title, fn) => {
    const b = el('button', 'lb-btn', { type: 'button', title, 'aria-label': title, text: label });
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    return b;
  };
  pct = el('span', 'lb-pct');
  bar.append(
    btn('−', '缩小 (-)', () => zoomBy(1 / 1.25)),
    pct,
    btn('+', '放大 (+)', () => zoomBy(1.25)),
    btn('适应', '适应窗口 (0)', fit),
    btn('1:1', '原始大小 (1)', actual),
    btn('×', '关闭 (Esc)', closeLightbox),
  );
  box.append(stage, bar);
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

/** 打开：img 元素或 .mermaid-block */
export function openLightbox(src) {
  build();
  let node, w, h, vector = false;
  if (src.tagName === 'IMG') {
    if (!src.naturalWidth) {
      if (!src.complete) src.addEventListener('load', () => openLightbox(src), { once: true });
      return;
    }
    node = el('img', 'lb-img', { src: src.currentSrc || src.src, alt: src.alt || '', draggable: 'false' });
    w = src.naturalWidth; h = src.naturalHeight;
  } else {
    const svg = src.querySelector('.mermaid-svg svg');
    if (!svg) return;
    const vb = svg.viewBox && svg.viewBox.baseVal;
    const r = svg.getBoundingClientRect();
    w = vb && vb.width ? vb.width : r.width;
    h = vb && vb.height ? vb.height : r.height;
    node = svg.cloneNode(true);
    node.removeAttribute('style');
    node.setAttribute('width', String(w));
    node.setAttribute('height', String(h));
    vector = true;
  }
  item.replaceChildren(node);
  item.classList.toggle('vector', vector);
  item.style.width = w + 'px';
  item.style.height = h + 'px';
  st = { x: 0, y: 0, s: 1, w, h, vector };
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
  if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
}

export const lightboxOpen = () => !!box && !box.hidden;

/** 灯箱打开时由全局快捷键处理调用；返回 true 表示已处理 */
export function lightboxKey(e) {
  if (!lightboxOpen()) return false;
  const k = e.key;
  if (k === 'Escape') closeLightbox();
  else if (k === '+' || k === '=' || e.code === 'NumpadAdd') zoomBy(1.25);
  else if (k === '-' || k === '_' || e.code === 'NumpadSubtract') zoomBy(1 / 1.25);
  else if (k === '0' || e.code === 'Numpad0') fit();
  else if (k === '1' || e.code === 'Numpad1') actual();
  else if (k === 'ArrowLeft') { st.x += 60; apply(); }
  else if (k === 'ArrowRight') { st.x -= 60; apply(); }
  else if (k === 'ArrowUp') { st.y += 60; apply(); }
  else if (k === 'ArrowDown') { st.y -= 60; apply(); }
  else if (!(e.ctrlKey || e.metaKey)) return true; // 其他按键吞掉，不传给底下的文档
  else return false;
  return true;
}

/** 测试与诊断 */
export const lightboxState = () => (st ? { ...st } : null);
