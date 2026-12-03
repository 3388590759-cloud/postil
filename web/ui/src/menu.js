// 简单的弹出菜单：按钮下拉、右键菜单
import { el } from './util.js';

let closeFn = null;

export function closeMenu() {
  if (closeFn) closeFn();
}

export const menuOpen = () => !!closeFn;

/**
 * @param items [{ label, kbd, action, disabled, checked, note } | { sep: true } | { title }]
 * @param at    锚点元素，或 { x, y }（客户区坐标）
 */
export function showMenu(items, at, { align = 'left', focus = false } = {}) {
  closeMenu();
  const box = document.querySelector('body > #menu');
  const previous = document.activeElement;
  box.dataset.anchor = at instanceof Element ? at.id : '';
  box.replaceChildren();
  for (const it of items) {
    if (it.sep) { box.append(el('div', 'menu-sep')); continue; }
    if (it.title) { box.append(el('div', 'menu-label', { text: it.title })); continue; }
    const row = el('button', 'menu-item' + (it.disabled ? ' disabled' : '') + (it.checked ? ' checked' : ''), {
      type: 'button', tabindex: '-1', role: it.checked == null ? 'menuitem' : 'menuitemcheckbox',
      'aria-checked': it.checked == null ? null : String(it.checked),
    });
    row.disabled = !!it.disabled;
    row.append(el('span', 'menu-text', { text: it.label }));
    if (it.note) row.append(el('span', 'menu-note', { text: it.note }));
    if (it.kbd) row.append(el('span', 'kbd', { text: it.kbd }));
    row.addEventListener('click', () => {
      if (it.disabled) return;
      closeMenu();
      try { it.action && it.action(); } catch (e) { console.error(e); }
    });
    box.append(row);
  }
  box.hidden = false;
  box.style.left = '0px';
  box.style.top = '0px';
  const mw = box.offsetWidth, mh = box.offsetHeight;
  let x, y;
  if (at instanceof Element) {
    const r = at.getBoundingClientRect();
    x = align === 'right' ? r.right - mw : r.left;
    y = r.bottom + 4;
    if (y + mh > innerHeight - 4) y = r.top - mh - 4;
  } else {
    x = at.x; y = at.y;
    if (y + mh > innerHeight - 4) y = Math.max(4, y - mh);
  }
  x = Math.max(4, Math.min(x, innerWidth - mw - 4));
  y = Math.max(4, Math.min(y, innerHeight - mh - 4));
  box.style.left = x + 'px';
  box.style.top = y + 'px';

  const rows = [...box.querySelectorAll('.menu-item:not(:disabled)')];
  const focusRow = (index) => {
    const row = rows[index];
    if (!row) return;
    row.focus({ preventScroll: true });
    const r = row.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top) box.scrollTop -= b.top - r.top;
    if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
  };
  const onDown = (e) => { if (!box.contains(e.target)) closeMenu(); };
  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.stopPropagation();
      if (e.key === 'Escape') e.preventDefault();
      closeMenu();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || !rows.length) return;
    e.preventDefault();
    e.stopPropagation();
    const current = rows.indexOf(document.activeElement);
    if (e.key === 'Home') focusRow(0);
    else if (e.key === 'End') focusRow(rows.length - 1);
    else if (e.key === 'ArrowDown') focusRow((current + 1) % rows.length);
    else focusRow((current < 0 ? rows.length - 1 : current + rows.length - 1) % rows.length);
  };
  document.addEventListener('keydown', onKey, true);
  const mountListeners = setTimeout(() => {
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', closeMenu);
  });
  closeFn = () => {
    clearTimeout(mountListeners);
    const restore = box.contains(document.activeElement);
    box.hidden = true;
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', closeMenu);
    closeFn = null;
    if (restore && previous?.isConnected) previous.focus({ preventScroll: true });
  };
  if (focus || (document.activeElement === previous && previous?.matches(':focus-visible'))) focusRow(0);
}
