// 通用小工具
import { diagnosticText, getLanguage } from './i18n.js';
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function basename(p) {
  return String(p || '').split(/[\\/]/).pop() || '';
}

export function dirname(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i < 0 ? '' : s.slice(0, i);
}

/** 路径比较用的键：统一反斜杠、去掉 \\?\ 前缀和末尾的分隔符、不分大小写（和 Rust 的 util::path_key 一致） */
export function pathKey(p) {
  let s = String(p || '').replace(/\//g, '\\');
  if (s.startsWith('\\\\?\\UNC\\')) s = '\\\\' + s.slice(8);
  else if (s.startsWith('\\\\?\\')) s = s.slice(4);
  return s.replace(/\\+$/, '').toLowerCase();
}

/** p 是否在文件夹 dir 里面（不含 dir 本身） */
export function isUnder(p, dir) {
  const k = pathKey(p), d = pathKey(dir);
  return !!d && k.length > d.length && k.startsWith(d) && (k[d.length] === '\\' || d.endsWith(':'));
}

/** p 相对于文件夹 dir 的路径（用 / 分隔，Markdown 链接和 AI 工具都认）；不在 dir 里时返回 null */
export function relPath(p, dir) {
  if (!isUnder(p, dir)) return null;
  const s = String(p).replace(/\//g, '\\').replace(/^\\\\\?\\/, '');
  const d = String(dir).replace(/\//g, '\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '');
  return s.slice(d.length).replace(/^\\+/, '').replace(/\\/g, '/');
}

export function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i <= 0 ? '' : b.slice(i + 1).toLowerCase();
}

export function debounce(fn, ms) {
  let t = 0;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => { t = 0; fn(...a); }, ms); };
  d.flush = (...a) => { clearTimeout(t); t = 0; fn(...a); };
  d.cancel = () => { clearTimeout(t); t = 0; };
  d.pending = () => t !== 0;
  return d;
}

export function el(tag, cls, attrs) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') e.textContent = v;
    else if (v != null) e.setAttribute(k, v);
  }
  return e;
}

let toastTimer = 0;
export function toast(msg, { error = false, action = null, ms = 2800 } = {}) {
  const box = document.querySelector('body > #toast');
  box.innerHTML = '';
  box.append(el('span', '', { text: diagnosticText(msg) }));
  if (action) {
    const b = el('button', 'toast-act', { type: 'button', text: action.label });
    b.onclick = () => { box.classList.remove('show'); action.run(); };
    box.append(b);
    ms = Math.max(ms, 6000);
  }
  box.classList.toggle('error', !!error);
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), ms);
}

export const fmtInt = (n) => Number(n || 0).toLocaleString(getLanguage());

/**
 * 遍历 root 下的文字节点，跳过匹配 skip 的元素（连同其子树）。
 * 统计字数、目录取标题文字、页内查找共用；不克隆节点，几 MB 的文档也不卡
 */
export function textWalker(root, skip, include) {
  return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (skip && n.matches(skip)) return NodeFilter.FILTER_REJECT;
      return include && n.matches(include) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
}

export function visibleText(root, skip) {
  const parts = [];
  const w = textWalker(root, skip);
  for (let n = w.nextNode(); n; n = w.nextNode()) parts.push(n.data);
  return parts.join('');
}

/** 展开目标所在的折叠块，返回布局是否改变。 */
export function openDetails(el) {
  let opened = false;
  for (let d = el.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) {
    d.open = true;
    opened = true;
  }
  return opened;
}

/** 左下角的链接去向提示；text 为空时隐藏 */
export function linkTip(text) {
  const box = document.querySelector('body > #linktip');
  if (!box) return;
  if (!text) { box.classList.remove('show'); return; }
  box.textContent = text;
  box.classList.add('show');
}
