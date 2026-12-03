// 交给 AI（PRD F5.1 ① 复制为提示词、② 审阅文件）的界面：批注栏和批注列表顶部的一行按钮、审阅文件的菜单、
// 提示词模板的编辑。生成提示词和审阅文件都在 Rust（review.rs），这里只给出入口；批注的位置由 Comments.aiLocs() 算
import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { el, toast, basename } from './util.js';
import { showMenu } from './menu.js';
import { ask } from './dialog.js';
import { runAi } from './ai_cli.js';
import { settings, setSettings } from './settings.js';
import { writeClip, handOffLine, reviewPathOf, isReviewPath } from './comments.js';

/** 批注栏、批注列表顶部的一行：复制为提示词、审阅文件 ▾（点击交给 onAiBar 处理） */
export function aiBar() {
  const row = el('div', 'ai-bar');
  row.append(
    el('button', 'ai-btn primary', { type: 'button', 'data-ai': 'run', text: uiText("ai_cli.run-ai-tool"), title: uiText("handoff.select-command-line-tool-for-handling-to") }),
    el('button', 'ai-btn', {
      type: 'button', 'data-ai': 'prompt', text: uiText("commentlist.copy-as-prompt"),
      title: uiText("handoff.copy-prompt-hint"),
    }),
    el('button', 'ai-btn', {
      type: 'button', 'data-ai': 'review', text: uiText("handoff.review-files"),
      title: uiText("handoff.generate-review-md-say-move-it-to"),
    }),
  );
  return row;
}

/** aiBar 上的点击；返回是否处理了 */
export function onAiBar(e, cm) {
  const b = e.target.closest('[data-ai]');
  if (!b || !cm) return false;
  if (b.dataset.ai === 'run') runAi(cm);
  else if (b.dataset.ai === 'prompt') cm.copyPrompt();
  else reviewMenu(cm, b.getBoundingClientRect());
  return true;
}

/** 在新标签里打开审阅文件 */
export async function openReview(cm) {
  const path = reviewPathOf(cm.path);
  let info = null;
  try { info = await invoke('review_info', { path: cm.path }); } catch { /* 忽略 */ }
  if (!info || !info.exists) { toast(uiText("handoff.1-sir", basename(path))); return; }
  invoke('open_paths', { items: [{ path: info.path }] }).catch((e) => toast(String(e), { error: true }));
}

/**
 * 审阅文件的菜单：生成 / 更新（显示已处理几条）、打开、复制交给 AI 的话、提示词模板
 * @param at 按钮的矩形或 { x, y }
 */
export async function reviewMenu(cm, at) {
  if (!cm || !cm.v.data) return;
  let info = null;
  try { info = await invoke('review_info', { path: cm.path }); } catch { /* 忽略 */ }
  const pos = at && at.bottom != null ? { x: at.left, y: at.bottom + 4 } : at || { x: innerWidth / 2, y: innerHeight / 3 };
  const ours = !!(info && info.exists && info.ours);
  const open = cm.counts().open;
  const self = isReviewPath(cm.path);
  showMenu([
    { title: ours ? uiText("handoff.1-ai-processed-2-3", basename(info.path), info.done, info.items) : uiText("handoff.ai-changes-according-to-review-file-ticking") },
    { label: ours ? uiText("handoff.update-review-file") : uiText("handoff.create-review-file"), note: ours ? '' : '.review.md', disabled: !open || self, action: () => cm.writeReview() },
    { label: uiText("handoff.open-review-file"), disabled: !(info && info.exists), action: () => openReview(cm) },
    { label: uiText("handoff.copy-to-ai"), disabled: !ours, action: () => writeClip(handOffLine(info.path, cm.path)).then(() => toast(uiText("handoff.prompt-copied"), { ms: 1600 }), () => toast(uiText("ai_setup.copy-failed"), { error: true })) },
    { sep: true },
    { label: uiText("commentlist.prompt-template"), action: () => templateDialog() },
  ], pos);
}

/** 切换全局默认批注存储模式（settings.comments.storage） */
export async function setGlobalStorage(mode) {
  try {
    await setSettings({ comments: { storage: mode } });
    toast(
      mode === 'inline'
        ? uiText("handoff.the-global-default-has-been-changed-to")
        : uiText("handoff.the-global-default-has-been-changed-to-2"),
      { ms: 3200 },
    );
  } catch (e) {
    toast(String(e), { error: true });
  }
}

/**
 * 批注存储模式菜单（PRD F4.3）：
 * - 单文件切换（自动迁移已有批注）
 * - 查看被 AI 修改文件时移除的原文批注历史
 * - 全局默认存储模式设置
 */
export function storageMenu(cm, at, opts) {
  const globalMode = (settings.comments && settings.comments.storage) || 'sidecar';
  const pos = at && at.bottom != null ? { x: at.left, y: at.bottom + 4 } : at || { x: innerWidth / 2, y: innerHeight / 3 };
  const items = [];
  if (cm && cm.v && cm.v.data) {
    const cur = cm.storage || 'sidecar';
    const can = !!cm.canInline;
    items.push(
      { title: uiText("handoff.current-document-1", basename(cm.path)) },
      {
        label: uiText("handoff.sideline-postil"),
        note: cur === 'sidecar' && !cm.storageExplicit ? uiText("appearance.default") : '',
        checked: cur === 'sidecar',
        action: () => cm.switchStorage('sidecar'),
      },
      {
        label: uiText("comments.original-mode-html-comment"),
        note: can ? (cur === 'inline' && !cm.storageExplicit ? uiText("handoff.automatic-default") : '') : uiText("handoff.markdown-only"),
        disabled: !can,
        checked: cur === 'inline',
        action: () => cm.switchStorage('inline'),
      },
    );
    if (cm.history.length || cur === 'inline') {
      items.push({
        label: uiText("handoff.processed-original-annotated-history-1", cm.history.length ? `（${cm.history.length}）` : ''),
        disabled: !cm.history.length,
        action: () => cm.openHistory(),
      });
    }
    items.push({ sep: true });
  }
  items.push(
    { title: uiText("handoff.global-default-new-document-without-comment") },
    {
      label: uiText("handoff.default-sidecar-mode"),
      checked: globalMode === 'sidecar',
      action: () => setGlobalStorage('sidecar'),
    },
    {
      label: uiText("handoff.default-inline-mode"),
      note: uiText("handoff.postil"),
      checked: globalMode === 'inline',
      action: () => setGlobalStorage('inline'),
    },
  );
  showMenu(items, pos, opts);
}

const templateHelp = () => [
  uiText("handoff.template-doc-fields"),
  uiText("handoff.template-groups"),
  uiText("handoff.template-item-fields") +
    uiText("handoff.template-comment-fields") +
    uiText("handoff.template-flags"),
  uiText("handoff.conditions-if-variable-else-if-use-if"),
].join('\n');

/** 编辑“复制为提示词”的模板（设置 comments.promptTemplate；空表示默认模板，PRD §8.4） */
export async function templateDialog() {
  let def = '', max = 20000;
  try { ({ default: def, max } = await invoke('review_template', {})); } catch { /* 忽略 */ }
  const cur = (settings.comments && settings.comments.promptTemplate) || '';
  const r = await ask({
    title: uiText("handoff.prompt-template"),
    message: uiText("handoff.prompt-template-instructions"),
    detail: templateHelp(),
    wide: true,
    input: {
      value: cur || def, multiline: true, rows: 18,
      validate: async (s) => {
        // 按字符数算（和 Rust 的 chars().count() 一致）；超长时对话框不关、输入保留，不能保存后被清空
        const n = [...s].length;
        if (n > max) return uiText("handoff.templates-up-to-1-now-2", max, n);
        if (!s.trim() || s.trim() === def.trim()) return '';
        try {
          const c = await invoke('review_template', { template: s });
          return c.error ? uiText("handoff.invalid-template-1", c.error) : '';
        } catch (e) { return String(e); }
      },
    },
    buttons: [{ id: 'reset', label: uiText("handoff.restore-default") }, { id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'ok', label: uiText("ai_cli.save"), primary: true }],
    cancel: 'cancel',
  });
  if (r.id === 'cancel') return;
  const v = r.id === 'reset' || !r.value.trim() || r.value.trim() === def.trim() ? '' : r.value;
  try {
    await setSettings({ comments: { promptTemplate: v } });
    toast(v ? uiText("handoff.template-saved") : uiText("handoff.default-template-restored"), { ms: 1800 });
  } catch (e) { toast(String(e), { error: true }); }
}
