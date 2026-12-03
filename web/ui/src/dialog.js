// 页面内的模态对话框：询问保存、保存冲突、确认、输入行号，以及帮助 / 快捷键一览 / 关于与隐私等结构化对话框。
// 不用系统对话框：样式和应用一致，端到端测试也能经 CDP 操作（系统对话框会挡住自动化测试）。
// 同一时间只显示一个，后来的排队；Enter 选主按钮，Esc 选取消
import { diagnosticText, t as uiText } from './i18n.js';
import { el } from './util.js';

let queue = Promise.resolve();
let cur = null;

/**
 * @param opts.title    标题
 * @param opts.message  正文
 * @param opts.detail   补充说明（小字）
 * @param opts.body     自定义结构化 DOM 节点（快捷键一览、关于与隐私、AI 配置指引等）
 * @param opts.kind     对话框标识（测试与样式用）
 * @param opts.buttons  [{ id, label, primary, danger, disabled }]，按给出的顺序从左到右排列
 * @param opts.cancel   Esc、点遮罩时的结果（按钮 id）
 * @param opts.input    { value, placeholder, multiline, rows, validate(value) → 错误文字或空（可以是 Promise） }：
 *                      带一个输入框；multiline 时是多行文本框，Enter 换行、Ctrl+Enter 选主按钮
 * @param opts.wide     宽对话框（编辑模板、快捷键一览等）；detail 按原样换行
 * @returns Promise<{ id, value }>
 */
export function ask(opts) {
  const run = () => new Promise((resolve) => show(opts, resolve));
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

/** 只关心选了哪个按钮 */
export async function choose(opts) {
  return (await ask(opts)).id;
}

export const dialogOpen = () => !!cur;

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);

function show(opts, resolve) {
  const mask = el('div', 'dlg-mask');
  const cls = 'dlg' + (opts.wide ? ' wide' : '') + (opts.kind ? ` dlg-${opts.kind}` : '');
  const box = el('div', cls, { role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || '' });
  if (opts.title) box.append(el('h2', 'dlg-title', { text: opts.title }));
  if (opts.message) box.append(el('p', 'dlg-msg', { text: diagnosticText(opts.message) }));
  if (opts.detail) box.append(el('p', 'dlg-detail', { text: diagnosticText(opts.detail) }));
  let bodyWrap = null;
  if (opts.body) {
    bodyWrap = el('div', 'dlg-body', { tabindex: '0' });
    bodyWrap.append(opts.body);
    box.append(bodyWrap);
  }
  let input = null, err = null;
  const multi = !!(opts.input && opts.input.multiline);
  if (opts.input) {
    input = multi
      ? el('textarea', 'dlg-input dlg-text', { spellcheck: 'false', rows: String(opts.input.rows || 8), placeholder: opts.input.placeholder || '' })
      : el('input', 'dlg-input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: opts.input.placeholder || '' });
    input.value = opts.input.value || '';
    err = el('div', 'dlg-err');
    box.append(input, err);
  }
  let checking = false;
  const row = el('div', 'dlg-btns');
  const buttons = opts.buttons || [{ id: 'ok', label: uiText("dialog.ok"), primary: true }];
  for (const b of buttons) {
    const btn = el('button', 'dlg-btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''), {
      type: 'button', 'data-id': b.id, text: b.label,
    });
    if (b.disabled) btn.disabled = true;
    btn.addEventListener('click', () => { if (!btn.disabled) finish(b.id); });
    row.append(btn);
  }
  box.append(row);
  mask.append(box);
  const prevFocus = document.activeElement;
  const primary = buttons.find((b) => b.primary && !b.disabled) || buttons.find((b) => !b.disabled) || buttons[0];
  const cancel = opts.cancel ?? (buttons.find((b) => b.id === 'cancel') || buttons[buttons.length - 1]).id;

  function finish(id) {
    if (!cur || checking) return;
    const value = input ? input.value : undefined;
    if (input && id === primary.id && opts.input.validate) {
      const bad = (msg) => { err.textContent = diagnosticText(msg); input.focus(); if (!multi) input.select(); };
      const msg = opts.input.validate(value);
      if (msg && typeof msg.then === 'function') {
        // 异步检查（例如交给 Rust 检查模板）：检查完再关
        checking = true;
        msg.then((m) => { checking = false; if (m) bad(m); else done(id, value); }, (e) => { checking = false; bad(String(e)); });
        return;
      }
      if (msg) { bad(msg); return; }
    }
    done(id, value);
  }

  function done(id, value) {
    if (!cur) return;
    cur = null;
    mask.remove();
    document.removeEventListener('keydown', onKey, true);
    if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
    resolve({ id, value });
  }

  function onKey(e) {
    if (e.isComposing) return;
    if (opts.onKey?.(e)) { e.preventDefault(); e.stopPropagation(); return; }
    const f = document.activeElement;
    const inField = !!(f && box.contains(f) && f.matches('input, textarea, select'));
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(cancel); return; }
    if ((e.key === 'Enter' || e.key === ' ') && bodyWrap?.contains(f) && f.matches('button')) {
      e.stopPropagation();
      return;
    }
    // 多行文本框：Enter 换行，Ctrl+Enter 才选主按钮；body 内自定义表单控件自己处理 Enter
    if (e.key === 'Enter' && multi && f === input && !(e.ctrlKey || e.metaKey)) { e.stopPropagation(); return; }
    if (e.key === 'Enter' && inField && f !== input) { e.stopPropagation(); return; }
    if (e.key === 'Enter') {
      if (f && f.matches('a[href], summary, button:not(.dlg-btn)') && box.contains(f)) { e.stopPropagation(); return; }
      e.preventDefault(); e.stopPropagation();
      finish(f && f.matches('.dlg-btn') && !f.disabled && box.contains(f) ? f.dataset.id : primary.id);
      return;
    }
    if (e.key === 'Tab') {
      // 焦点留在对话框里
      const items = [...box.querySelectorAll('a[href], summary, select:not(:disabled), input:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex="0"]')]
        .filter(item => item.getClientRects().length && getComputedStyle(item).visibility === 'visible' && item.tabIndex >= 0);
      if (!items.length) return;
      const i = items.indexOf(f);
      e.preventDefault();
      const next = i < 0 ? (e.shiftKey ? items.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next].focus();
      return;
    }
    // 结构化长对话框允许键盘滚动内容（同时阻止按键漏到底层文档）
    if (bodyWrap && !inField && SCROLL_KEYS.has(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.stopPropagation();
      if (f !== bodyWrap) {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 48 : e.key === 'ArrowUp' ? -48 : e.key === 'PageDown' ? bodyWrap.clientHeight * 0.8 : e.key === 'PageUp' ? -bodyWrap.clientHeight * 0.8 : 0;
        if (e.key === 'Home') bodyWrap.scrollTop = 0;
        else if (e.key === 'End') bodyWrap.scrollTop = bodyWrap.scrollHeight;
        else bodyWrap.scrollTop += step;
      }
      return;
    }
    // 允许在对话框里 Ctrl+C 复制选中的路径或说明文字
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC' && !e.shiftKey && !e.altKey) {
      e.stopPropagation();
      return;
    }
    // 对话框开着时，其他快捷键一律不给应用（表单输入控件自己的输入与粘贴除外）
    if (!inField) e.preventDefault();
    e.stopPropagation();
  }

  mask.addEventListener('pointerdown', (e) => { if (e.target === mask) finish(cancel); });
  document.addEventListener('keydown', onKey, true);
  cur = { opts, finish, box };
  document.body.append(mask);
  const initial = opts.focus && box.querySelector(opts.focus);
  if (initial) initial.focus();
  else if (input) { input.focus(); if (multi) input.setSelectionRange(0, 0); else input.select(); }
  else {
    const pbtn = row.querySelector(`[data-id="${CSS.escape(primary.id)}"]`);
    if (pbtn) pbtn.focus();
  }
}

/** 测试与诊断：当前对话框的内容 */
export function dialogState() {
  if (!cur) return null;
  const o = cur.opts;
  return {
    kind: o.kind || '',
    title: o.title || '',
    message: o.message || '',
    detail: o.detail || '',
    bodyText: cur.box.querySelector('.dlg-body')?.textContent || '',
    buttons: (o.buttons || []).map((b) => b.id),
    labels: (o.buttons || []).map((b) => b.label),
    input: cur.box.querySelector('.dlg-input')?.value ?? null,
    error: cur.box.querySelector('.dlg-err')?.textContent || '',
  };
}

/** 测试用：选一个按钮（带输入框时可以先填值） */
export function answerDialog(id, value) {
  if (!cur) return false;
  const input = cur.box.querySelector('.dlg-input');
  if (input && value != null) input.value = String(value);
  cur.finish(id);
  return true;
}
