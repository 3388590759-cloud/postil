// 交给 AI（PRD F5.1 ① 复制为提示词、② 审阅文件）的界面：批注栏和批注列表顶部的一行按钮、审阅文件的菜单、
// 提示词模板的编辑。生成提示词和审阅文件都在 Rust（review.rs），这里只给出入口；批注的位置由 Comments.aiLocs() 算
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
    el('button', 'ai-btn primary', { type: 'button', 'data-ai': 'run', text: '让 AI 处理', title: '选择命令行工具处理待办批注' }),
    el('button', 'ai-btn', {
      type: 'button', 'data-ai': 'prompt', text: '复制为提示词',
      title: '把待处理的批注按优先级整理成一份修改意见，复制到剪贴板，粘贴给任何 AI 工具 (Ctrl+Shift+C)',
    }),
    el('button', 'ai-btn', {
      type: 'button', 'data-ai': 'review', text: '审阅文件 ▾',
      title: '在同目录生成 <文件名>.review.md：对 AI 说“按它修改”，AI 勾选和写下的处理说明会自动同步回批注',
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
  if (!info || !info.exists) { toast(`还没有审阅文件 ${basename(path)}，先生成一份`); return; }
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
    { title: ours ? `${basename(info.path)} · AI 已处理 ${info.done}/${info.items}` : 'AI 按审阅文件修改，勾选和处理说明自动同步回批注' },
    { label: ours ? '更新审阅文件' : '生成审阅文件', note: ours ? '' : '.review.md', disabled: !open || self, action: () => cm.writeReview() },
    { label: '打开审阅文件', disabled: !(info && info.exists), action: () => openReview(cm) },
    { label: '复制交给 AI 的话', disabled: !ours, action: () => writeClip(handOffLine(info.path, cm.path)).then(() => toast('已复制，粘贴给 AI 即可', { ms: 1600 }), () => toast('复制失败', { error: true })) },
    { sep: true },
    { label: '提示词模板…', action: () => templateDialog() },
  ], pos);
}

/** 切换全局默认批注存储模式（settings.comments.storage） */
export async function setGlobalStorage(mode) {
  try {
    await setSettings({ comments: { storage: mode } });
    toast(
      mode === 'inline'
        ? '全局默认已改为原文模式（HTML 注释）；新文档首次写入前仍会请你确认'
        : '全局默认已改为旁路文件（.postil）',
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
      { title: `当前文档（${basename(cm.path)}）` },
      {
        label: '旁路文件（.postil）',
        note: cur === 'sidecar' && !cm.storageExplicit ? '默认' : '',
        checked: cur === 'sidecar',
        action: () => cm.switchStorage('sidecar'),
      },
      {
        label: '原文模式（HTML 注释）',
        note: can ? (cur === 'inline' && !cm.storageExplicit ? '自动/默认' : '') : '仅可写 Markdown',
        disabled: !can,
        checked: cur === 'inline',
        action: () => cm.switchStorage('inline'),
      },
    );
    if (cm.history.length || cur === 'inline') {
      items.push({
        label: `已处理的原文批注历史…${cm.history.length ? `（${cm.history.length}）` : ''}`,
        disabled: !cm.history.length,
        action: () => cm.openHistory(),
      });
    }
    items.push({ sep: true });
  }
  items.push(
    { title: '全局默认（无批注的新文档）' },
    {
      label: '默认：旁路文件（.postil）',
      checked: globalMode === 'sidecar',
      action: () => setGlobalStorage('sidecar'),
    },
    {
      label: '默认：原文模式（HTML 注释）',
      note: '不建 .postil',
      checked: globalMode === 'inline',
      action: () => setGlobalStorage('inline'),
    },
  );
  showMenu(items, pos, opts);
}

const TEMPLATE_HELP = [
  '文档：{file} 文件路径 · {name} 文件名 · {dir} 所在文件夹 · {count} 批注条数 · {mcp} 本机已配置 Postil MCP（自动判断，可在配置 AI 工具中调整）',
  '分组：{each must}…{/each} 必改 · suggestions 修改建议 · questions 提问 · others 其他意见 · overall 全文意见 · all 全部',
  '每条（写在 each 里）：{n} 序号 · {id} 编号 · {where} 位置 · {lines} 行号 · {heading} 所属标题 · {target} 对象 · {quote} 原文 · ' +
    '{body} 意见 · {replace} 改为 · {prio} 优先级 · {kind} 类型 · {note} 注意事项 · {thread} 之前的讨论；' +
    '是否：{suggestion} {question} {comment} {deletion} {changed} {lost}',
  '条件：{if 变量}…{else}…{/if}，{if !变量} 表示“没有”。只有标签的行整行去掉；多行的值接着所在行的缩进',
].join('\n');

/** 编辑“复制为提示词”的模板（设置 comments.promptTemplate；空表示默认模板，PRD §8.4） */
export async function templateDialog() {
  let def = '', max = 20000;
  try { ({ default: def, max } = await invoke('review_template', {})); } catch { /* 忽略 */ }
  const cur = (settings.comments && settings.comments.promptTemplate) || '';
  const r = await ask({
    title: '复制为提示词的模板',
    message: '“复制为提示词”按这个模板生成。改完点保存，所有窗口立即生效。',
    detail: TEMPLATE_HELP,
    wide: true,
    input: {
      value: cur || def, multiline: true, rows: 18,
      validate: async (s) => {
        // 按字符数算（和 Rust 的 chars().count() 一致）；超长时对话框不关、输入保留，不能保存后被清空
        const n = [...s].length;
        if (n > max) return `模板最多 ${max} 字，现在是 ${n} 字`;
        if (!s.trim() || s.trim() === def.trim()) return '';
        try {
          const c = await invoke('review_template', { template: s });
          return c.error ? `模板有误：${c.error}` : '';
        } catch (e) { return String(e); }
      },
    },
    buttons: [{ id: 'reset', label: '恢复默认' }, { id: 'cancel', label: '取消' }, { id: 'ok', label: '保存', primary: true }],
    cancel: 'cancel',
  });
  if (r.id === 'cancel') return;
  const v = r.id === 'reset' || !r.value.trim() || r.value.trim() === def.trim() ? '' : r.value;
  try {
    await setSettings({ comments: { promptTemplate: v } });
    toast(v ? '已保存提示词模板' : '已恢复默认的提示词模板', { ms: 1800 });
  } catch (e) { toast(String(e), { error: true }); }
}
