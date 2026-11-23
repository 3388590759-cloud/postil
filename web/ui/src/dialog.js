// 页面内的模态对话框：询问保存、保存冲突、确认、输入行号。
// 不用系统对话框：样式和应用一致，端到端测试也能经 CDP 操作（系统对话框会挡住自动化测试）。
// 同一时间只显示一个，后来的排队；Enter 选主按钮，Esc 选取消
import { el } from './util.js';

let queue = Promise.resolve();
let cur = null;

/**
 * @param opts.title    标题
 * @param opts.message  正文
 * @param opts.detail   补充说明（小字）
 * @param opts.buttons  [{ id, label, primary, danger }]，按给出的顺序从左到右排列
 * @param opts.cancel   Esc、点遮罩时的结果（按钮 id）
 * @param opts.input    { value, placeholder, validate(value) → 错误文字或空 }：带一个输入框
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

function show(opts, resolve) {
  const mask = el('div', 'dlg-mask');
  const box = el('div', 'dlg', { role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || '' });
  if (opts.title) box.append(el('h2', 'dlg-title', { text: opts.title }));
  if (opts.message) box.append(el('p', 'dlg-msg', { text: opts.message }));
  if (opts.detail) box.append(el('p', 'dlg-detail', { text: opts.detail }));
  let input = null, err = null;
  if (opts.input) {
    input = el('input', 'dlg-input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: opts.input.placeholder || '' });
    input.value = opts.input.value || '';
    err = el('div', 'dlg-err');
    box.append(input, err);
  }
  const row = el('div', 'dlg-btns');
  const buttons = opts.buttons || [{ id: 'ok', label: '确定', primary: true }];
  for (const b of buttons) {
    const btn = el('button', 'dlg-btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''), { type: 'button', 'data-id': b.id, text: b.label });
    btn.addEventListener('click', () => finish(b.id));
    row.append(btn);
  }
  box.append(row);
  mask.append(box);
  const prevFocus = document.activeElement;
  const primary = buttons.find((b) => b.primary) || buttons[0];
  const cancel = opts.cancel ?? (buttons.find((b) => b.id === 'cancel') || buttons[buttons.length - 1]).id;

  function finish(id) {
    if (!cur) return;
    const value = input ? input.value : undefined;
    if (input && id === primary.id && opts.input.validate) {
      const msg = opts.input.validate(value);
      if (msg) { err.textContent = msg; input.focus(); input.select(); return; }
    }
    cur = null;
    mask.remove();
    document.removeEventListener('keydown', onKey, true);
    if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
    resolve({ id, value });
  }

  function onKey(e) {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(cancel); return; }
    if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      const f = document.activeElement;
      finish(f && f.matches('.dlg-btn') && box.contains(f) ? f.dataset.id : primary.id);
      return;
    }
    if (e.key === 'Tab') {
      // 焦点留在对话框里
      const items = [...box.querySelectorAll('input, button')];
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      return;
    }
    // 对话框开着时，其他快捷键一律不给应用（复制粘贴等输入框自己的操作除外）
    if (!(input && document.activeElement === input)) e.preventDefault();
    e.stopPropagation();
  }

  mask.addEventListener('pointerdown', (e) => { if (e.target === mask) finish(cancel); });
  document.addEventListener('keydown', onKey, true);
  cur = { opts, finish, box };
  document.body.append(mask);
  if (input) { input.focus(); input.select(); } else row.querySelector(`[data-id="${CSS.escape(primary.id)}"]`).focus();
}

/** 测试与诊断：当前对话框的内容 */
export function dialogState() {
  if (!cur) return null;
  const o = cur.opts;
  return {
    title: o.title || '', message: o.message || '', detail: o.detail || '',
    buttons: (o.buttons || []).map((b) => b.id), labels: (o.buttons || []).map((b) => b.label),
    input: cur.box.querySelector('.dlg-input')?.value ?? null, error: cur.box.querySelector('.dlg-err')?.textContent || '',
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
