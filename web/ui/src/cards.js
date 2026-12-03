// 批注卡片（F4-02）：右侧批注栏和左侧栏的批注列表共用。
// 卡片：类型图标、作者、优先级、时间、原文引用（列表里、原文变了、失去定位时）、正文、修改建议、线程、处理结果、操作。
// 键盘（F4-08）：卡片获得焦点时 R 回复、E 解决（已解决的重新打开）、Delete 删除、Enter 跳到原文；
// 输入框里 Ctrl+Enter 提交、Esc 取消
import { t as uiText } from './i18n.js';
import { el, toast } from './util.js';
import { showMenu } from './menu.js';
import { settings } from './settings.js';
import { matchesShortcut, shortcutFor, shortcutHint } from './shortcuts.js';
import { KINDS, PRIORITIES, authorName } from './comments.js';

export const ICON = {
  comment: '<svg viewBox="0 0 24 24"><path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 16h-8l-4.5 3.5V16H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 5z"/></svg>',
  suggestion: '<svg viewBox="0 0 24 24"><path d="M4.5 19.5l1-4.2L16.2 4.6l3.2 3.2L8.7 18.5z"/><path d="M14 6.8l3.2 3.2"/></svg>',
  question: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M9.7 9.6a2.4 2.4 0 1 1 3.3 2.2c-.7.3-1 .8-1 1.5v.3"/><path d="M12 16.6v.2"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/></svg>',
};

/** 已知 AI 工具的默认显示名（F5-03 / F4.1） */
export const AGENT_DEFAULTS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  'gemini-cli': 'Gemini CLI',
};

/** 简洁的 AI 工具几何辨识图标（F5-03：仅用于批注卡片与配置对话框区分不同 AI 来源） */
export const AGENT_ICONS = {
  'claude-code': '<svg viewBox="0 0 16 16"><path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"/></svg>',
  codex: '<svg viewBox="0 0 16 16"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9.2 3.2L6.8 12.8"/></svg>',
  cursor: '<svg viewBox="0 0 16 16"><path d="M3 2.2l10 4.8-4.5 1.7L6.8 13.2z"/></svg>',
  windsurf: '<svg viewBox="0 0 16 16"><path d="M2.2 6.2c2-2 4-2 5.8 0s3.8 2 5.8 0M2.2 10.6c2-2 4-2 5.8 0s3.8 2 5.8 0"/></svg>',
  'gemini-cli': '<svg viewBox="0 0 16 16"><path d="M8 1.6c.7 3.8 2.6 5.7 6.4 6.4-3.8.7-5.7 2.6-6.4 6.4-.7-3.8-2.6-5.7-6.4-6.4 3.8-.7 5.7-2.6 6.4-6.4z"/></svg>',
  ai: '<svg viewBox="0 0 16 16"><rect x="3" y="4.5" width="10" height="7.5" rx="2"/><path d="M8 2v2.5M6.2 8.2h.1M9.8 8.2h.1M6 10.2h4"/></svg>',
};

/** 识别作者对应的 AI 工具标识 */
export function inferAgentClient(a) {
  if (!a || a.kind !== 'agent') return null;
  if (a.client && typeof a.client === 'string') return a.client.toLowerCase();
  const low = String(a.name || '').trim().toLowerCase();
  if (low.includes('claude')) return 'claude-code';
  if (low.includes('codex')) return 'codex';
  if (low.includes('cursor')) return 'cursor';
  if (low.includes('windsurf') || low.includes('codeium')) return 'windsurf';
  if (low.includes('gemini')) return 'gemini-cli';
  return 'ai';
}

/** 获取作者显示名（AI 作者优先应用 settings.ai.agentNames 自定义名称） */
export function displayAuthorName(a, fallback = '') {
  if (!a) return fallback;
  const raw = String(a.name || '').trim();
  if (a.kind !== 'agent') return raw || fallback;
  const client = inferAgentClient(a);
  const map = settings.ai && settings.ai.agentNames;
  if (map && typeof map === 'object') {
    for (const [k, v] of Object.entries(map)) {
      if (typeof v !== 'string' || !v.trim()) continue;
      const kl = k.trim().toLowerCase();
      if (kl === client || (raw && kl === raw.toLowerCase()) || (AGENT_DEFAULTS[client] && kl === AGENT_DEFAULTS[client].toLowerCase())) {
        return v.trim();
      }
    }
  }
  return raw || AGENT_DEFAULTS[client] || 'AI';
}

/** 供卡片渲染缓存签名使用的 AI 名称映射指纹 */
export function agentNamesSig() {
  return JSON.stringify((settings.ai && settings.ai.agentNames) || {});
}

/** 卡片上的时间：今天只显示时分，今年显示月日时分，更早显示年月日 */
export function fmtAt(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  if (d.getFullYear() === now.getFullYear()) return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const fullAt = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
};

/** 批注对象的说明：文字、整块（段落 / 表格 / 图表…）、单元格、节点、全文 */
export function targetLabel(c) {
  const an = c.anchor || {};
  const e = an.element;
  if (c.scope === 'document') return uiText("cards.document-comment");
  if (e && e.type === 'table-cell') return e.row === 0 ? uiText("cards.table-header-column-1", e.col + 1) : uiText("cards.table-1-row-2-column", e.row, e.col + 1);
  if (e && e.type === 'mermaid-node') return uiText("cards.chart-node-1", e.id);
  if (e && e.type === 'mermaid-edge') return (uiText("cards.chart-connect") + (e.id || '')).trimEnd();
  if (e) {
    const [chart, role] = (e.type || '').split('-');
    const name = { mermaid: 'Mermaid', dot: 'Graphviz', markmap: uiText("cards.mindchart"), echarts: 'ECharts', plantuml: 'PlantUML' }[chart];
    if (name) return name + ({ node: uiText("cards.nodes"), edge: uiText("cards.connect"), data: uiText("cards.data-entry"), label: uiText("cards.tabs") }[role] || uiText("cards.elements")) + (e.id ? ' ' + e.id : '');
  }
  if (c.scope === 'block') return uiText("anchor.whole-block");
  return '';
}

/** 作者名的类名：AI 带“AI”标记；名字本身就是“AI”（审阅文件同步来的）时不再重复标记 */
function authorCls(a, name) {
  if (!a || a.kind !== 'agent') return 'cmt-author';
  return name === 'AI' ? 'cmt-author agent bare' : 'cmt-author agent';
}

/** 构建作者展示节点（AI 作者附带按工具区分的图标与自定义名称） */
function authorEl(a, fallback = '') {
  const name = displayAuthorName(a, fallback);
  const client = inferAgentClient(a);
  const attrs = client ? { 'data-agent-client': client } : {};
  const span = el('span', authorCls(a, name), attrs);
  if (client) {
    const ico = el('span', `cmt-agent-ico agent-${AGENT_ICONS[client] ? client : 'ai'}`, { 'aria-hidden': 'true' });
    ico.innerHTML = AGENT_ICONS[client] || AGENT_ICONS.ai;
    span.append(ico);
  }
  span.append(document.createTextNode(name));
  return span;
}

function lineLabel(c) {
  const an = c.anchor || {};
  if (!an.line) return '';
  return an.endLine && an.endLine !== an.line ? uiText("cards.line-1-2", an.line, an.endLine) : uiText("cards.line-1", an.line);
}

/** 复制一条批注：给人看、也能直接贴给 AI */
export function cardText(c) {
  const an = c.anchor || {};
  const head = [c.priority ? `[${PRIORITIES[c.priority]}]` : '', KINDS[c.kind] || uiText("cards.comment"), lineLabel(c), an.heading ? `（${an.heading}）` : '', targetLabel(c)]
    .filter(Boolean).join(' ');
  const out = [head];
  if (an.quote && c.scope !== 'document') out.push(uiText("cards.original-language-1", an.quote));
  if (c.kind === 'suggestion' && c.suggestion) out.push(uiText("cards.was-replaced-by-1", c.suggestion.replace));
  (c.thread || []).forEach((m, i) => {
    if (!m.body && i === 0) return;
    out.push(`${i ? '  ↳ ' : ''}${displayAuthorName(m.author, '')}：${m.body}`);
  });
  if (c.status === 'resolved') out.push(uiText("cards.settled-1", c.resolution && c.resolution.note ? '：' + c.resolution.note : ''));
  return out.join('\n');
}

/**
 * 一张卡片
 * @param o.variant  rail（批注栏，和正文对齐）| list（侧栏列表，带原文引用）
 * @param o.active   当前激活：展开全部回复、显示操作按钮（只靠类名 active 切换，激活时不用重画卡片）
 */
export function cardEl(cm, c, { variant = 'rail', active = false } = {}) {
  const r = cm.loc.get(c.id);
  const lost = c.scope !== 'document' && !r;
  const changed = !lost && r && r.exact === false && c.status !== 'resolved';
  const ed = cm.editing && cm.editing.id === c.id ? cm.editing : null;
  const box = el('div', `cmt-card k-${c.kind || 'comment'}${c.priority ? ' p-' + c.priority : ''}${active ? ' active' : ''}` +
    `${c.status === 'resolved' ? ' resolved' : ''}${changed ? ' changed' : ''}${lost ? ' lost' : ''} v-${variant}`,
  { 'data-id': c.id, tabindex: '0', role: 'article', 'aria-label': `${KINDS[c.kind] || uiText("cards.comment")}：${(c.thread && c.thread[0] && c.thread[0].body) || ''}` });
  const first = (c.thread && c.thread[0]) || { author: { name: '' }, body: '' };
  const head = el('div', 'cmt-head');
  const ico = el('span', 'cmt-ico', { title: KINDS[c.kind] || uiText("cards.comment") });
  ico.innerHTML = ICON[c.kind] || ICON.comment;
  head.append(ico, authorEl(first.author, uiText("cards.unknown")));
  if (c.priority) head.append(el('span', 'cmt-prio', { text: PRIORITIES[c.priority] || c.priority }));
  head.append(el('span', 'cmt-time', { text: fmtAt(c.createdAt || first.at), title: fullAt(c.createdAt || first.at) }));
  const more = el('button', 'cmt-more icon-btn', { type: 'button', 'data-act': 'more', title: uiText("cards.more"), 'aria-label': uiText("cards.more") });
  more.innerHTML = ICON.more;
  head.append(more);
  box.append(head);

  const tl = targetLabel(c);
  const an = c.anchor || {};
  if (variant === 'list' || lost || changed || (tl && c.scope !== 'document')) {
    const q = el('div', 'cmt-quote');
    if (tl && c.scope !== 'document') q.append(el('span', 'cmt-target', { text: tl }));
    if (an.quote && !(an.element && an.element.type === 'mermaid-node' && an.quote === an.element.text && tl)) q.append(el('span', 'cmt-qtext', { text: an.quote }));
    else if (an.element && an.element.text) q.append(el('span', 'cmt-qtext', { text: an.element.text }));
    if (q.childNodes.length) box.append(q);
  }
  if (ed && ed.mode === 'edit' && ed.mid === first.id) box.append(editor(cm, ed, first.body, uiText("ai_cli.save")));
  else if (first.body) box.append(el('div', 'cmt-body', { text: first.body }));
  if (c.kind === 'suggestion' && c.suggestion) {
    const s = el('div', 'cmt-sugg');
    s.append(el('span', 'cmt-sugg-label', { text: uiText("cards.was-replaced-by") }));
    const ins = el('span', 'cmt-sugg-text', { text: c.suggestion.replace || uiText("cards.delete-this-text") });
    if (!c.suggestion.replace) ins.classList.add('empty');
    s.append(ins);
    if (c.status !== 'resolved' && !lost) s.append(el('button', 'cmt-btn primary', { type: 'button', 'data-act': 'apply', text: uiText("cards.apply"), title: uiText("cards.directly-modify-the-source-code-and-mark") }));
    box.append(s);
  }
  const replies = (c.thread || []).slice(1);
  if (replies.length) {
    const th = el('div', 'cmt-thread');
    // 没激活时只显示最后一条回复
    if (replies.length > 1) th.append(el('div', 'cmt-more-replies', { text: uiText("cards.and-1-responses", replies.length - 1) }));
    replies.forEach((m, i) => {
      const mm = el('div', i < replies.length - 1 ? 'cmt-msg older' : 'cmt-msg');
      const mh = el('div', 'cmt-msg-head');
      mh.append(authorEl(m.author, ''), el('span', 'cmt-time', { text: fmtAt(m.at), title: fullAt(m.at) }));
      mm.append(mh);
      if (ed && ed.mode === 'edit' && ed.mid === m.id) mm.append(editor(cm, ed, m.body, uiText("ai_cli.save")));
      else mm.append(el('div', 'cmt-body', { text: m.body || '' }));
      th.append(mm);
    });
    box.append(th);
  }
  if (c.status === 'resolved') {
    const res = c.resolution || {};
    const by = res.by ? displayAuthorName(res.by, '') : '';
    const line = el('div', 'cmt-resolved');
    line.append(el('span', 'cmt-badge', { text: uiText("cards.solved") }));
    if (res.by && res.by.kind === 'agent') {
      const client = inferAgentClient(res.by);
      const ico = el('span', `cmt-agent-ico agent-${AGENT_ICONS[client] ? client : 'ai'}`, { 'aria-hidden': 'true' });
      ico.innerHTML = AGENT_ICONS[client] || AGENT_ICONS.ai;
      line.append(ico);
    }
    line.append(el('span', '', { text: [by, fmtAt(res.at)].filter(Boolean).join(' · ') }));
    if (res.note) line.append(el('div', 'cmt-note', { text: res.note }));
    box.append(line);
  }
  if (cm.error) {
    // 批注文件读不出来时不显示卡片，这里不会走到
  } else if (lost && c.status !== 'resolved' && !cm.v.gated) {
    const w = el('div', 'cmt-warn');
    w.append(el('span', '', { text: uiText("cards.lost-location-the-original-is-not-found") }));
    w.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'reanchor', text: uiText("cards.reassign-location"), title: uiText("cards.first-pick-a-new-position-in-the") }));
    box.append(w);
  } else if (changed) {
    const w = el('div', 'cmt-warn');
    w.append(el('span', '', { text: uiText("cards.original-language-changed-and-may-have-been") }));
    w.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'resolve', text: uiText("cards.solve") }));
    box.append(w);
  }
  const acts = el('div', 'cmt-acts');
  acts.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'reply', text: uiText("cards.reply"), title: uiText("cards.reply-2") }));
  if (c.status === 'resolved') acts.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'reopen', text: uiText("cards.reopen"), title: uiText("cards.reopen-2") }));
  else acts.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'resolve', text: uiText("cards.solve"), title: uiText("cards.resolve") }));
  acts.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'delete', text: uiText("cards.delete"), title: uiText("cards.delete-2") }));
  acts.append(el('button', 'cmt-btn', { type: 'button', 'data-act': 'copy', text: uiText("ai_setup.copy"), title: uiText("cards.copy-this-comment") }));
  box.append(acts);
  if (ed && ed.mode === 'reply') box.append(editor(cm, ed, '', uiText("cards.reply")));
  return box;
}

/** 回复、编辑的输入框；正在输入的内容记在 cm.editing.text，卡片重画后接着显示 */
function editor(cm, ed, value, label) {
  const w = el('div', 'cmt-editor');
  const ta = el('textarea', 'cmt-input', { rows: '2', placeholder: ed.mode === 'reply' ? uiText("cards.reply-ctrl-enter") : '', 'aria-label': label, spellcheck: 'false' });
  ta.value = ed.text ?? value ?? '';
  ta.addEventListener('input', () => { ed.text = ta.value; autosize(ta); });
  const row = el('div', 'cmt-editor-row');
  row.append(el('span', 'cmt-hint', { text: shortcutHint('submitComment') }), el('button', 'cmt-btn', { type: 'button', 'data-act': 'cancel', text: uiText("ai_cli.cancel") }),
    el('button', 'cmt-btn primary', { type: 'button', 'data-act': 'send', text: label }));
  w.append(ta, row);
  requestAnimationFrame(() => autosize(ta));
  return w;
}

export function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(240, ta.scrollHeight + 2) + 'px';
}

/**
 * 卡片的点击和键盘操作（事件委托）
 * @param box    容器
 * @param getCm  () => 当前的 Comments
 * @param after  (cm) => 操作后要做的事（例如列表重画）
 */
export function bindCards(box, getCm) {
  // 按下卡片上的按钮时不要清掉正文里的选区（“重新指定位置”要用它）
  box.addEventListener('mousedown', (e) => { if (e.target.closest('button[data-act="reanchor"]')) e.preventDefault(); });
  box.addEventListener('click', (e) => {
    const cm = getCm();
    const card = e.target.closest('.cmt-card');
    if (!cm || !card || !box.contains(card)) return;
    const id = card.dataset.id;
    const actEl = e.target.closest('[data-act]');
    if (actEl && card.contains(actEl)) { e.stopPropagation(); act(cm, id, actEl.dataset.act, actEl, card); return; }
    if (e.target.closest('textarea, a')) return;
    // 点卡片：激活并跳到原文
    if (window.getSelection && String(window.getSelection()) && card.contains(window.getSelection().anchorNode)) return;
    cm.activate(id, { scroll: true });
  });
  box.addEventListener('keydown', (e) => {
    const cm = getCm();
    const card = e.target.closest('.cmt-card');
    if (!cm || !card || e.isComposing || e.keyCode === 229) return;
    const id = card.dataset.id;
    if (e.target.matches('textarea')) {
      if (matchesShortcut('submitComment', e)) { e.preventDefault(); e.stopPropagation(); act(cm, id, 'send', e.target, card); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); act(cm, id, 'cancel', e.target, card); }
      return;
    }
    if (e.target !== card) return;
    const command = shortcutFor(e, ['card']);
    let a = null;
    if (command === 'replyComment') a = 'reply';
    else if (command === 'resolveComment') a = cm.byId(id)?.status === 'resolved' ? 'reopen' : 'resolve';
    else if (command === 'deleteComment') a = 'delete';
    else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); cm.activate(id, { scroll: true, focus: true }); return; }
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    act(cm, id, a, card, card);
  });
}

async function act(cm, id, a, src, card) {
  const c = cm.byId(id);
  if (!c) return;
  switch (a) {
    case 'reply':
      cm.editing = { id, mode: 'reply', text: '' };
      cm.activate(id, { scroll: false });
      focusEditor(cm, id);
      return;
    case 'edit': {
      const mid = src && src.dataset && src.dataset.mid ? src.dataset.mid : c.thread[0].id;
      const m = c.thread.find((x) => x.id === mid);
      cm.editing = { id, mode: 'edit', mid, text: m ? m.body : '' };
      cm.activate(id, { scroll: false });
      focusEditor(cm, id);
      return;
    }
    case 'cancel':
      cm.editing = null;
      cm.rail.update();
      cm.activate(id, { scroll: false, focus: true });
      return;
    case 'send': {
      const ed = cm.editing;
      const text = String((card.querySelector('.cmt-input') || {}).value ?? (ed && ed.text) ?? '').trim();
      if (!ed || ed.id !== id) return;
      if (!text) { toast(ed.mode === 'reply' ? uiText("cards.reply-cannot-be-empty") : uiText("cards.content-cannot-be-empty")); return; }
      const ok = ed.mode === 'reply' ? await cm.reply(id, text) : await cm.edit(id, ed.mid, text);
      if (ok) { cm.editing = null; cm.activate(id, { scroll: false, focus: true }); }
      return;
    }
    case 'resolve': {
      // 激活的卡片解决后，焦点交给下一张
      const next = cm.rail.neighbor(id);
      if (await cm.resolve(id) && next) cm.activate(next, { scroll: false, focus: true });
      return;
    }
    case 'reopen': await cm.reopen(id); return;
    case 'delete': {
      const next = cm.rail.neighbor(id);
      if (await cm.remove(id) && next) cm.activate(next, { scroll: false, focus: true });
      return;
    }
    case 'copy':
      navigator.clipboard.writeText(cardText(c)).then(() => toast(uiText("cards.copied-comment"), { ms: 1400 }), () => toast(uiText("ai_setup.copy-failed"), { error: true }));
      return;
    case 'apply': await cm.applySuggestion(id); return;
    case 'reanchor': return reanchor(cm, c);
    case 'more': return moreMenu(cm, c, src);
    default:
  }
}

function focusEditor(cm, id) {
  requestAnimationFrame(() => {
    const ta = document.querySelector(`.cmt-card[data-id="${CSS.escape(id)}"] .cmt-input`);
    if (ta && ta.offsetParent) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    else {
      // 批注栏收起时卡片在侧栏的列表里
      const all = document.querySelectorAll(`.cmt-card[data-id="${CSS.escape(id)}"] .cmt-input`);
      for (const x of all) if (x.offsetParent) { x.focus(); break; }
    }
  });
}

/** 用正文里当前选中的文字作为新的位置（失去定位、或想换个位置） */
async function reanchor(cm, c) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !cm.v.content.contains(sel.getRangeAt(0).commonAncestorContainer)) {
    toast(uiText("cards.first-select-a-new-position-in-the"), { ms: 4000 });
    return;
  }
  const r = cm.anchorForRange(sel.getRangeAt(0));
  if (!r || r.error) { toast(r && r.error ? r.error : uiText("cards.there-is-no-text-in-the-selected"), { error: !!(r && r.error) }); return; }
  if (await cm.reanchor(c.id, r.anchor, 'range')) {
    sel.removeAllRanges();
    toast(uiText("cards.reassigned"), { ms: 1400 });
    cm.activate(c.id, { scroll: false });
  }
}

function moreMenu(cm, c, btn) {
  const mine = (m) => m && m.author && m.author.kind !== 'agent' && m.author.name === authorName();
  const first = c.thread && c.thread[0];
  const items = [];
  if (mine(first)) items.push({ label: uiText("cards.edit"), action: () => act(cm, c.id, 'edit', { dataset: { mid: first.id } }) });
  const last = c.thread && c.thread.length > 1 ? c.thread[c.thread.length - 1] : null;
  if (mine(last)) items.push({ label: uiText("cards.edit-last-reply"), action: () => act(cm, c.id, 'edit', { dataset: { mid: last.id } }) });
  items.push({ label: uiText("ai_setup.copy"), action: () => act(cm, c.id, 'copy') });
  if (c.scope !== 'document') items.push({ label: uiText("cards.reassign-location-with-selected-text"), action: () => reanchor(cm, c) });
  items.push({ sep: true }, { title: uiText("cards.type") });
  for (const [k, label] of Object.entries(KINDS)) {
    if (k === 'suggestion' && c.scope !== 'range' && c.kind !== 'suggestion') continue;
    items.push({
      label, checked: c.kind === k,
      action: () => cm.patch(c.id, k === 'suggestion' && !c.suggestion ? { kind: k, suggestion: { replace: (c.anchor && c.anchor.quote) || '' } } : { kind: k }),
    });
  }
  items.push({ sep: true }, { title: uiText("cards.priority") });
  for (const [k, label] of Object.entries(PRIORITIES)) items.push({ label, checked: c.priority === k, action: () => cm.patch(c.id, { priority: k }) });
  items.push({ label: uiText("cards.do-not-set"), checked: !c.priority, action: () => cm.patch(c.id, { priority: null }) });
  const r = btn && btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
  showMenu(items, r ? { x: r.right - 180, y: r.bottom + 4 } : { x: innerWidth / 2, y: innerHeight / 3 });
}

