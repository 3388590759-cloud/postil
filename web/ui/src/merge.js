// 冲突合并对话框（F3-07，PRD §5 F3-07、§9.2）：
// - 三栏对齐视图：左“我的修改”、中“合并结果”、右“磁盘上的版本”
// - 两边改的不是同一处（或改动一致）已由 Rust 三方合并引擎自动合并，中间直接显示合并结果
// - 改到同一处的冲突块逐处选择：用我的 / 用磁盘的 / 两者都保留（可切换顺序）/ 手动编辑
// - 底部操作：全部用我的 / 全部用磁盘的 / 重置（恢复自动合并） / 另存为… / 取消 / 完成
// - 打开期间若磁盘文件再次被外部修改，顶部即时提醒并提供“刷新比对”
import { invoke } from './ipc.js';
import { el, basename, pathKey } from './util.js';
import { eolString } from './editor.js';

/** 未改动上下文保留行数（前后各留几行，中间更长的折叠） */
const CTX = 3;
/** 无任何文本差异时（仅编码/换行符不同）默认展示的行数 */
const PLAIN_PREVIEW = 20;

let active = null;

export const mergeOpen = () => !!active;

/**
 * 文件监视或跨窗口保存发现正在合并的文件触发变化事件：
 * 先按当前对话框的 diskHash 核对一次磁盘（过滤掉打开对话框前那次外部写入的 200ms 防抖回声），
 * 只有磁盘确实又变了或被删除时，才在对话框顶部提醒用户“刷新比对”
 */
export function notifyMergeDiskChanged(path) {
  if (!active || !path) return false;
  if (pathKey(active.path) !== pathKey(path)) return false;
  const cur = active;
  invoke('check_doc', { path: cur.path, expectHash: cur.diskHash, includeDoc: false })
    .then((res) => {
      if (active !== cur || !res) return;
      if (res.status === 'changed') cur.showDiskChanged('modified');
      else if (res.status === 'deleted') cur.showDiskChanged('deleted');
    })
    .catch(() => {});
  return true;
}

/** 按代码点求两行公共前后缀，返回变更区间 [start, end)（代码点索引），绝不拆断 emoji 代理对 */
function inlineDiffBounds(aStr, bStr) {
  if (!aStr || !bStr || aStr === bStr) return null;
  const a = Array.from(aStr);
  const b = Array.from(bStr);
  const n = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < n && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  if (pre === 0 && suf === 0) return null;
  return { a, pre, end: a.length - suf };
}

/** 把一行文本渲染成带可选行内差异高亮的 DOM 节点（纯文本节点，无 XSS 风险） */
function renderLineText(text, peerText, markClass) {
  const span = el('span', 'mg-txt');
  if (!text) {
    span.append(document.createTextNode('\u00a0'));
    return span;
  }
  const diff = peerText != null ? inlineDiffBounds(text, peerText) : null;
  if (!diff || diff.end <= diff.pre) {
    span.textContent = text;
    return span;
  }
  const { a, pre, end } = diff;
  if (pre > 0) span.append(document.createTextNode(a.slice(0, pre).join('')));
  const mk = el('mark', markClass || 'mg-chg');
  mk.textContent = a.slice(pre, end).join('');
  span.append(mk);
  if (end < a.length) span.append(document.createTextNode(a.slice(end).join('')));
  return span;
}

/** 渲染一组代码行（带行号槽） */
function renderLines(lines, startLine, { peerLines = null, emptyLabel = '', lineClass = '', markClass = '' } = {}) {
  const frag = document.createDocumentFragment();
  if (!lines || !lines.length) {
    const row = el('div', 'mg-line mg-empty');
    row.append(el('span', 'mg-ln', { text: '' }), el('span', 'mg-txt mg-empty-hint', { text: emptyLabel || '（此处无内容）' }));
    frag.append(row);
    return frag;
  }
  const canPair = peerLines && peerLines.length === lines.length;
  for (let i = 0; i < lines.length; i++) {
    const row = el('div', 'mg-line' + (lineClass ? ` ${lineClass}` : ''));
    const ln = el('span', 'mg-ln', { text: startLine != null ? String(startLine + i) : '' });
    const peer = canPair ? peerLines[i].text : (lines.length === 1 && peerLines && peerLines.length === 1 ? peerLines[0].text : null);
    row.append(ln, renderLineText(lines[i].text, peer, markClass));
    if (canPair && lines[i].eol !== peerLines[i].eol) {
      const label = { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR', '': '无末尾换行' }[lines[i].eol];
      row.append(el('span', 'mg-empty-hint', { text: label, title: '行尾' }));
    }
    frag.append(row);
  }
  return frag;
}

/** 手动编辑框内容拆成 LineOut[] */
function splitCustomLines(raw, defaultEol, trailingEol) {
  if (raw === '') return [];
  const parts = String(raw).replace(/\r\n?/g, '\n').split('\n');
  return parts.map((text, i) => ({
    text,
    eol: i + 1 < parts.length ? defaultEol : trailingEol,
  }));
}

/** 计算单个块当前选中的行列表；冲突块尚未选择时返回 null */
function linesForHunk(h, st, defaultEol) {
  if (h.kind === 'equal' || h.kind === 'both_same') return h.mergedLines || [];
  if (h.kind === 'ours' || h.kind === 'theirs') {
    const pick = st.choice || h.kind;
    if (pick === h.kind) return h.mergedLines || [];
    return pick === 'ours' ? (h.oursLines || []) : (h.theirsLines || []);
  }
  if (!st.choice) return null;
  if (st.choice === 'ours') return h.oursLines || [];
  if (st.choice === 'theirs') return h.theirsLines || [];
  if (st.choice === 'both') {
    const o = h.oursLines || [];
    const t = h.theirsLines || [];
    return st.order === 'theirs-first' ? [...t, ...o] : [...o, ...t];
  }
  if (st.choice === 'custom') {
    return splitCustomLines(st.customText ?? '', defaultEol, st.customTrailingEol);
  }
  return null;
}

/**
 * 按当前各块选择拼出最终将写入磁盘的原文：
 * - 没改动的地方保留原有换行符（CRLF / LF / CR / 混合）
 * - 末尾无换行符的行后面接了新行时自动补上 defaultEol，绝不把两行拼成一行
 * - eolOverride 存在时（用户在状态栏手动转换过换行符）整篇按新换行符写出
 */
export function assembleMergedText(plan, states, eolOverride = null) {
  const all = [];
  for (const h of plan.hunks) {
    const lines = linesForHunk(h, states.get(h.id), plan.defaultEol);
    if (!lines) return null;
    for (const l of lines) all.push(l);
  }
  const forced = eolOverride ? eolString(eolOverride) : null;
  let out = '';
  for (let i = 0; i < all.length; i++) {
    const l = all[i];
    out += l.text;
    if (l.eol) out += forced || l.eol;
    else if (i + 1 < all.length) out += forced || plan.defaultEol;
  }
  return out;
}

// 在原冲突块内定位已应用建议。删除建议对应原位置两侧的接缝，不能靠搜索空串判断。
function keptSuggestion(plan, states, mark, replacement) {
  if (mark.touched) return false;
  const normalized = (lines) => lines.map((l, i) => l.text + ((l.eol || i + 1 < lines.length) ? '\n' : '')).join('');
  let localOffset = 0, mergedOffset = 0, covered = 0, nextOffset = null;
  for (const h of plan.hunks) {
    const local = normalized(h.kind === 'equal' ? h.mergedLines : h.oursLines || []);
    const state = states.get(h.id);
    const merged = normalized(linesForHunk(h, state, plan.defaultEol) || []);
    const start = mark.from - localOffset, stop = mark.to - localOffset;
    localOffset += local.length;
    const outputStart = mergedOffset;
    mergedOffset += merged.length;
    if (!replacement) {
      if (start < 0 || start > local.length || (start === local.length && h !== plan.hunks.at(-1))) continue;
      if (local === merged || (local && state.choice === 'both')) return true;
      const left = local.slice(Math.max(0, start - 24), start), right = local.slice(start, start + 24);
      const seam = left + right;
      if (seam && merged.includes(seam) && merged.indexOf(seam) === merged.lastIndexOf(seam) &&
          (left || merged.startsWith(right)) && (right || merged.endsWith(left))) return true;
      continue;
    }
    const from = Math.max(0, start), to = Math.min(local.length, stop);
    if (from >= to) continue;
    const piece = local.slice(from, to);
    if (replacement.slice(covered, covered + piece.length) !== piece) return false;
    let at;
    if (merged.startsWith(local.slice(0, to))) at = from;
    else if (merged.endsWith(local.slice(from))) at = merged.length - (local.length - from);
    else if (local.indexOf(piece) === from && local.lastIndexOf(piece) === from &&
             merged.includes(piece) && merged.indexOf(piece) === merged.lastIndexOf(piece)) at = merged.indexOf(piece);
    else return false;
    if (nextOffset != null && outputStart + at !== nextOffset) return false;
    nextOffset = outputStart + at + piece.length;
    covered += piece.length;
    if (covered === replacement.length) return true;
  }
  return false;
}

function defaultTrailingEol(h, plan, isLastHunk) {
  const oLast = h.oursLines?.length ? h.oursLines[h.oursLines.length - 1].eol : '';
  const tLast = h.theirsLines?.length ? h.theirsLines[h.theirsLines.length - 1].eol : '';
  if (oLast) return oLast;
  if (tLast) return tLast;
  return isLastHunk ? '' : plan.defaultEol;
}

function initialCustomText(h, st) {
  if (st.choice === 'ours') return (h.oursLines || []).map((l) => l.text).join('\n');
  if (st.choice === 'theirs') return (h.theirsLines || []).map((l) => l.text).join('\n');
  if (st.choice === 'both') {
    const o = (h.oursLines || []).map((l) => l.text);
    const t = (h.theirsLines || []).map((l) => l.text);
    return (st.order === 'theirs-first' ? [...t, ...o] : [...o, ...t]).join('\n');
  }
  const o = (h.oursLines || []).map((l) => l.text);
  const t = (h.theirsLines || []).map((l) => l.text);
  return [...o, ...t].join('\n');
}

/**
 * 打开三栏冲突合并对话框。
 * @returns Promise<{ action: 'apply' | 'saveas' | 'cancel' | 'refresh', text?: string, diskHash?: string, encoding?: string, bom?: boolean }>
 */
export function openMergeDialog({ path, plan, localEncoding, localBom, localEol, targetEncoding, targetBom, eolOverride, previous = [] }) {
  if (active) {
    active.close({ action: 'cancel' });
  }
  return new Promise((resolve) => {
    const name = basename(path);
    const hunks = plan.hunks || [];
    const conflicts = hunks.filter((h) => h.kind === 'conflict');
    const autoCount = (plan.stats?.autoOurs || 0) + (plan.stats?.autoTheirs || 0) + (plan.stats?.autoBoth || 0);
    const hasChanges = conflicts.length > 0 || autoCount > 0;

    // 每个块的状态
    const states = new Map();
    hunks.forEach((h, idx) => {
      const isLast = idx === hunks.length - 1;
      if (h.kind === 'conflict') {
        states.set(h.id, {
          choice: null,
          order: 'ours-first',
          customText: null,
          customTrailingEol: defaultTrailingEol(h, plan, isLast),
        });
      } else if (h.kind === 'ours' || h.kind === 'theirs') {
        states.set(h.id, { choice: h.kind });
      } else {
        states.set(h.id, { choice: 'equal' });
      }
    });

    // 基准与本地行号在同一轮本地草稿内稳定，磁盘在前面插行不会改变此标识。
    const keyOf = (h) => JSON.stringify([h.kind, h.baseStart, h.oursStart, h.baseLines, h.oursLines, h.theirsLines]);
    const restored = new Map(previous.filter((x) => x.key != null).map((x) => [x.key, x]));
    for (const h of hunks) {
      if (!restored.size) break;
      if (h.kind === 'equal' || h.kind === 'both_same') continue;
      const key = keyOf(h);
      const old = restored.get(key);
      if (old) {
        Object.assign(states.get(h.id), old.state);
        restored.delete(key);
      }
    }
    const leftovers = previous.filter((x) => x.state.customText != null && (x.key == null || restored.has(x.key)));
    function choices() {
      const saved = leftovers.map((x) => ({ ...x, key: null }));
      for (const h of hunks) {
        const st = states.get(h.id);
        if (h.kind === 'conflict' ? st.choice || st.customText != null : (h.kind === 'ours' || h.kind === 'theirs') && st.choice !== h.kind) {
          saved.push({ key: keyOf(h), line: h.oursStart, state: { ...st } });
        }
      }
      return saved;
    }

    const mask = el('div', 'merge-mask');
    const box = el('div', 'merge-dlg', {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': `冲突合并：${name}`,
    });

    // ---------- 顶栏 ----------
    const head = el('div', 'mg-head');
    const headTop = el('div', 'mg-head-top');
    const titleWrap = el('div', 'mg-title-wrap');
    const titleEl = el('h2', 'mg-title', { text: `冲突合并：${name}` });
    const summaryEl = el('div', 'mg-summary');
    titleWrap.append(titleEl, summaryEl);

    const nav = el('div', 'mg-nav');
    const prevBtn = el('button', 'mg-nav-btn', { type: 'button', 'data-nav': 'prev', title: '上一处冲突 (Alt+↑)', text: '◀ 上一处' });
    const navPos = el('span', 'mg-nav-pos');
    const nextBtn = el('button', 'mg-nav-btn', { type: 'button', 'data-nav': 'next', title: '下一处冲突 (Alt+↓)', text: '下一处 ▶' });
    nav.append(prevBtn, navPos, nextBtn);
    nav.hidden = conflicts.length === 0;

    const closeBtn = el('button', 'icon-btn mg-close', { type: 'button', title: '取消 (Esc)', 'aria-label': '关闭' });
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
    closeBtn.addEventListener('click', () => close({ action: 'cancel' }));

    headTop.append(titleWrap, nav, closeBtn);
    head.append(headTop);

    // 补充提示条（无基准 / 磁盘编码变化 / 磁盘存在无法解码字节 / 打开期间磁盘再次变更）
    const notices = el('div', 'mg-notices');
    const addNotice = (cls, msg, actionBtn) => {
      const n = el('div', `mg-notice ${cls}`);
      n.append(el('span', 'mg-notice-msg', { text: msg }));
      if (actionBtn) n.append(actionBtn);
      notices.append(n);
      return n;
    };
    for (const old of leftovers) {
      const draft = el('textarea', 'mg-custom-input', { 'aria-label': '上一轮手写稿', readonly: 'readonly' });
      draft.value = old.state.customText;
      addNotice('warn', `原第 ${old.line} 行的冲突已变化，可复制上一轮手写稿。`, draft);
    }
    if (!plan.hasBase) {
      addNotice('warn', '缺少上次保存时的基准版本（例如来自旧版恢复备份），所有差异都需要手动选择。');
    }
    if (plan.diskLossy) {
      addNotice('warn', `磁盘版本按 ${plan.diskEncoding} 解码时存在无法识别的字节（显示为 \uFFFD），保存前请核对。`);
    }
    if (localEncoding && plan.diskEncoding && (plan.diskEncoding !== localEncoding || !!plan.diskBom !== !!localBom)) {
      const encLabel = (e, b) => e + (b ? ' BOM' : '');
      addNotice('info', `磁盘编码已变化：${encLabel(localEncoding, localBom)} → ${encLabel(plan.diskEncoding, plan.diskBom)}，完成后将按 ${encLabel(targetEncoding, targetBom)} 保存。`);
    }
    if (localEol && plan.diskEol && plan.diskEol !== localEol && !eolOverride) {
      addNotice('info', `磁盘换行符已变化：${localEol} → ${plan.diskEol}。`);
    }
    let diskChangedNotice = false;
    let diskChangedEl = null;
    const showDiskChanged = (kind = 'modified') => {
      const msg = kind === 'deleted'
        ? '磁盘上的文件刚刚已被删除或移走。'
        : '磁盘上的文件刚刚又被其他程序修改了，建议刷新比对最新版本。';
      if (diskChangedEl) {
        diskChangedEl.querySelector('.mg-notice-msg').textContent = msg;
        return;
      }
      diskChangedNotice = true;
      const btn = el('button', 'mg-notice-btn', { type: 'button', 'data-act': 'refresh', text: '刷新比对' });
      btn.addEventListener('click', () => close({ action: 'refresh' }));
      diskChangedEl = addNotice('danger', msg, btn);
      notices.hidden = false;
    };
    notices.hidden = !notices.childElementCount;
    head.append(notices);

    // ---------- 三栏列头 ----------
    const cols = el('div', 'mg-cols');
    cols.append(
      el('div', 'mg-col-head mg-col-ours', { text: '我的修改（未保存）' }),
      el('div', 'mg-col-head mg-col-mid', { text: '合并结果（最终将保存）' }),
      el('div', 'mg-col-head mg-col-theirs', { text: '磁盘上的版本（外部修改）' }),
    );

    // ---------- 正文滚动区 ----------
    const body = el('div', 'mg-body', { tabindex: '0' });
    const hunkEls = new Map();
    const conflictOrder = conflicts.map((c) => c.id);
    let activeConflictIdx = conflictOrder.length ? 0 : -1;

    function buildEqualRows(lines, oStart, tStart) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const row = el('div', 'mg-row mg-row-eq');
        const c1 = el('div', 'mg-cell mg-cell-ours');
        const c2 = el('div', 'mg-cell mg-cell-mid');
        const c3 = el('div', 'mg-cell mg-cell-theirs');
        const l1 = el('div', 'mg-line');
        l1.append(el('span', 'mg-ln', { text: String(oStart + i) }), renderLineText(l.text));
        c1.append(l1);
        const l2 = el('div', 'mg-line');
        l2.append(el('span', 'mg-ln', { text: '' }), renderLineText(l.text));
        c2.append(l2);
        const l3 = el('div', 'mg-line');
        l3.append(el('span', 'mg-ln', { text: String(tStart + i) }), renderLineText(l.text));
        c3.append(l3);
        row.append(c1, c2, c3);
        frag.append(row);
      }
      return frag;
    }

    function buildCollapseBar(lines, oStart, tStart) {
      const wrap = el('div', 'mg-fold', { 'data-fold-lines': String(lines.length) });
      const btn = el('button', 'mg-fold-btn', { type: 'button', text: `⋯ 展开 ${lines.length} 行未改动内容 ⋯` });
      btn.addEventListener('click', () => {
        wrap.replaceWith(buildEqualRows(lines, oStart, tStart));
        renumberMiddle();
      });
      wrap.append(btn);
      return wrap;
    }

    function renderEqualHunk(h, idx) {
      const lines = h.mergedLines || [];
      if (!lines.length) return null;
      const sec = el('div', 'mg-hunk mg-hunk-eq', { 'data-hunk': String(h.id), 'data-kind': 'equal' });
      const first = idx === 0;
      const last = idx === hunks.length - 1;
      if (!hasChanges) {
        // 仅编码或换行差异
        if (lines.length > PLAIN_PREVIEW + 4) {
          sec.append(buildEqualRows(lines.slice(0, PLAIN_PREVIEW), h.oursStart, h.theirsStart));
          sec.append(buildCollapseBar(lines.slice(PLAIN_PREVIEW), h.oursStart + PLAIN_PREVIEW, h.theirsStart + PLAIN_PREVIEW));
        } else {
          sec.append(buildEqualRows(lines, h.oursStart, h.theirsStart));
        }
        return sec;
      }
      if (first && lines.length > CTX + 3) {
        const cut = lines.length - CTX;
        sec.append(buildCollapseBar(lines.slice(0, cut), h.oursStart, h.theirsStart));
        sec.append(buildEqualRows(lines.slice(cut), h.oursStart + cut, h.theirsStart + cut));
      } else if (last && lines.length > CTX + 3) {
        sec.append(buildEqualRows(lines.slice(0, CTX), h.oursStart, h.theirsStart));
        sec.append(buildCollapseBar(lines.slice(CTX), h.oursStart + CTX, h.theirsStart + CTX));
      } else if (!first && !last && lines.length > CTX * 2 + 2) {
        const tailStart = lines.length - CTX;
        sec.append(buildEqualRows(lines.slice(0, CTX), h.oursStart, h.theirsStart));
        sec.append(buildCollapseBar(lines.slice(CTX, tailStart), h.oursStart + CTX, h.theirsStart + CTX));
        sec.append(buildEqualRows(lines.slice(tailStart), h.oursStart + tailStart, h.theirsStart + tailStart));
      } else {
        sec.append(buildEqualRows(lines, h.oursStart, h.theirsStart));
      }
      return sec;
    }

    function renderAutoHunk(h) {
      const sec = el('div', `mg-hunk mg-hunk-auto mg-auto-${h.kind}`, { 'data-hunk': String(h.id), 'data-kind': h.kind });
      const bar = el('div', 'mg-hbar');
      const tag = el('span', 'mg-htag');
      const acts = el('div', 'mg-hacts');
      bar.append(tag, acts);

      const grid = el('div', 'mg-row');
      const left = el('div', 'mg-cell mg-cell-ours');
      const mid = el('div', 'mg-cell mg-cell-mid');
      const right = el('div', 'mg-cell mg-cell-theirs');

      const oLines = h.oursLines || [];
      const tLines = h.theirsLines || [];
      const bLines = h.baseLines || [];

      if (h.kind === 'ours') {
        left.append(renderLines(oLines, h.oursStart, { peerLines: bLines, emptyLabel: '（我删除了此处）', lineClass: 'mg-line-ours', markClass: 'mg-chg-ours' }));
        right.append(renderLines(tLines, h.theirsStart, { emptyLabel: '（磁盘未改动 / 无）', lineClass: 'mg-line-muted' }));
      } else if (h.kind === 'theirs') {
        left.append(renderLines(oLines, h.oursStart, { emptyLabel: '（我未改动 / 无）', lineClass: 'mg-line-muted' }));
        right.append(renderLines(tLines, h.theirsStart, { peerLines: bLines, emptyLabel: '（磁盘删除了此处）', lineClass: 'mg-line-theirs', markClass: 'mg-chg-theirs' }));
      } else {
        // both_same
        left.append(renderLines(oLines, h.oursStart, { emptyLabel: '（两边均已删除）', lineClass: 'mg-line-same' }));
        right.append(renderLines(tLines, h.theirsStart, { emptyLabel: '（两边均已删除）', lineClass: 'mg-line-same' }));
      }

      const paintMid = () => {
        const st = states.get(h.id);
        acts.replaceChildren();
        mid.replaceChildren();
        if (h.kind === 'both_same') {
          tag.textContent = '已自动合并 · 两边修改一致';
          mid.append(renderLines(h.mergedLines, null, { emptyLabel: '（两边均已删除）', lineClass: 'mg-line-same' }));
          return;
        }
        const pick = st.choice || h.kind;
        const overridden = pick !== h.kind;
        sec.classList.toggle('is-overridden', overridden);
        if (h.kind === 'ours') {
          tag.textContent = overridden ? '已改用磁盘原内容（放弃此处修改）' : '已自动合并 · 我的修改';
          const toggle = el('button', 'mg-hbtn subtle', {
            type: 'button',
            'data-pick': overridden ? 'ours' : 'theirs',
            text: overridden ? '恢复自动合并' : '放弃此处修改',
          });
          toggle.addEventListener('click', () => { st.choice = overridden ? 'ours' : 'theirs'; paintMid(); syncStatus(); });
          acts.append(toggle);
        } else {
          tag.textContent = overridden ? '已改用我的原内容（忽略此处磁盘改动）' : '已自动合并 · 磁盘版本';
          const toggle = el('button', 'mg-hbtn subtle', {
            type: 'button',
            'data-pick': overridden ? 'theirs' : 'ours',
            text: overridden ? '恢复自动合并' : '忽略磁盘改动',
          });
          toggle.addEventListener('click', () => { st.choice = overridden ? 'theirs' : 'ours'; paintMid(); syncStatus(); });
          acts.append(toggle);
        }
        const chosenLines = linesForHunk(h, st, plan.defaultEol);
        mid.append(renderLines(chosenLines, null, {
          emptyLabel: pick === 'ours' ? '（删除此处）' : '（采用磁盘：此处无内容）',
          lineClass: pick === 'ours' ? 'mg-line-ours' : 'mg-line-theirs',
        }));
      };

      paintMid();
      grid.append(left, mid, right);
      sec.append(bar, grid);
      hunkEls.set(h.id, { sec, paint: paintMid });
      return sec;
    }

    function renderConflictHunk(h, cIndex) {
      const sec = el('div', 'mg-hunk mg-hunk-conflict', {
        'data-hunk': String(h.id),
        'data-kind': 'conflict',
        'data-conflict-index': String(cIndex),
        tabindex: '-1',
      });
      const bar = el('div', 'mg-hbar');
      const label = el('span', 'mg-htag', { text: `冲突 ${cIndex + 1} / ${conflicts.length}` });
      const pill = el('span', 'mg-hpill');
      const acts = el('div', 'mg-hacts');

      const mkBtn = (pick, text) => {
        const b = el('button', 'mg-hbtn', { type: 'button', 'data-pick': pick, text });
        b.addEventListener('click', () => pickConflict(h, pick));
        return b;
      };
      const btnOurs = mkBtn('ours', '用我的');
      const btnTheirs = mkBtn('theirs', '用磁盘的');
      const btnBoth = mkBtn('both', '两者都保留');
      const btnSwap = el('button', 'mg-hbtn subtle', { type: 'button', 'data-act': 'swap', title: '切换保留顺序' });
      btnSwap.addEventListener('click', () => {
        const st = states.get(h.id);
        st.order = st.order === 'ours-first' ? 'theirs-first' : 'ours-first';
        paint();
        syncStatus();
      });
      const btnCustom = mkBtn('custom', '手动编辑');
      acts.append(btnOurs, btnTheirs, btnBoth, btnSwap, btnCustom);
      bar.append(label, pill, acts);

      const grid = el('div', 'mg-row');
      const left = el('div', 'mg-cell mg-cell-ours');
      const mid = el('div', 'mg-cell mg-cell-mid');
      const right = el('div', 'mg-cell mg-cell-theirs');

      const oLines = h.oursLines || [];
      const tLines = h.theirsLines || [];
      left.append(renderLines(oLines, h.oursStart, { peerLines: tLines, emptyLabel: '（我的修改：删除了此处）', lineClass: 'mg-line-ours', markClass: 'mg-chg-ours' }));
      right.append(renderLines(tLines, h.theirsStart, { peerLines: oLines, emptyLabel: '（磁盘版本：删除了此处）', lineClass: 'mg-line-theirs', markClass: 'mg-chg-theirs' }));

      let textarea = null;

      function paint() {
        const st = states.get(h.id);
        const resolved = !!st.choice;
        sec.classList.toggle('is-resolved', resolved);
        sec.classList.toggle('is-active', activeConflictIdx === cIndex);
        for (const [b, p] of [[btnOurs, 'ours'], [btnTheirs, 'theirs'], [btnBoth, 'both'], [btnCustom, 'custom']]) {
          b.classList.toggle('on', st.choice === p);
          b.setAttribute('aria-pressed', st.choice === p ? 'true' : 'false');
        }
        btnSwap.hidden = st.choice !== 'both';
        if (st.choice === 'both') {
          btnSwap.textContent = st.order === 'ours-first' ? '我的在前 ⇄' : '磁盘在前 ⇄';
        }
        pill.className = 'mg-hpill' + (resolved ? ' resolved' : ' pending');
        pill.textContent = !resolved
          ? '待选择'
          : st.choice === 'ours'
            ? '已选：用我的'
            : st.choice === 'theirs'
              ? '已选：用磁盘的'
              : st.choice === 'both'
                ? (st.order === 'ours-first' ? '已选：两者都保留（我的在前）' : '已选：两者都保留（磁盘在前）')
                : '已选：手动编辑';

        if (st.choice === 'custom') {
          if (!textarea || !mid.contains(textarea)) {
            mid.replaceChildren();
            textarea = el('textarea', 'mg-custom-input', {
              spellcheck: 'false',
              'aria-label': `冲突 ${cIndex + 1} 手动编辑合并结果`,
            });
            textarea.value = st.customText ?? '';
            const resize = () => {
              const rows = Math.max(2, Math.min(18, textarea.value.split('\n').length));
              textarea.rows = rows;
            };
            resize();
            textarea.addEventListener('input', () => {
              st.customText = textarea.value;
              resize();
              syncStatus();
            });
            mid.append(textarea);
          } else if (textarea.value !== (st.customText ?? '')) {
            textarea.value = st.customText ?? '';
          }
          return;
        }
        textarea = null;
        mid.replaceChildren();
        if (!resolved) {
          mid.append(el('div', 'mg-pending-box', { text: '此处存在冲突：请在上方选择“用我的”“用磁盘的”“两者都保留”或“手动编辑”' }));
          return;
        }
        if (st.choice === 'both') {
          const firstOurs = st.order !== 'theirs-first';
          const a = firstOurs ? { lines: oLines, cls: 'mg-line-ours', empty: '（我的修改：无内容）' } : { lines: tLines, cls: 'mg-line-theirs', empty: '（磁盘版本：无内容）' };
          const b = firstOurs ? { lines: tLines, cls: 'mg-line-theirs', empty: '（磁盘版本：无内容）' } : { lines: oLines, cls: 'mg-line-ours', empty: '（我的修改：无内容）' };
          if (a.lines.length) mid.append(renderLines(a.lines, null, { lineClass: a.cls }));
          if (b.lines.length) mid.append(renderLines(b.lines, null, { lineClass: b.cls }));
          if (!a.lines.length && !b.lines.length) mid.append(renderLines([], null, { emptyLabel: '（均无内容）' }));
        } else {
          const chosen = linesForHunk(h, st, plan.defaultEol);
          mid.append(renderLines(chosen, null, {
            emptyLabel: st.choice === 'ours' ? '（采用我的修改：删除此处）' : '（采用磁盘版本：删除此处）',
            lineClass: st.choice === 'ours' ? 'mg-line-ours' : 'mg-line-theirs',
          }));
        }
      }

      sec.addEventListener('pointerdown', () => { setActiveConflict(cIndex, { scroll: false }); });
      paint();
      grid.append(left, mid, right);
      sec.append(bar, grid);
      hunkEls.set(h.id, { sec, paint, focusCustom: () => { if (textarea) textarea.focus(); } });
      return sec;
    }

    function pickConflict(h, pick) {
      const st = states.get(h.id);
      if (pick === 'custom' && st.customText == null) {
        st.customText = initialCustomText(h, st);
      }
      st.choice = pick;
      const idx = conflictOrder.indexOf(h.id);
      if (idx >= 0) activeConflictIdx = idx;
      hunkEls.get(h.id)?.paint();
      if (pick === 'custom') hunkEls.get(h.id)?.focusCustom?.();
      syncStatus();
    }

    let cIdx = 0;
    hunks.forEach((h, idx) => {
      let node = null;
      if (h.kind === 'equal') node = renderEqualHunk(h, idx);
      else if (h.kind === 'conflict') node = renderConflictHunk(h, cIdx++);
      else node = renderAutoHunk(h);
      if (node) body.append(node);
    });
    if (!body.childElementCount) {
      body.append(el('div', 'mg-empty-doc', { text: '两个版本均为空文件。' }));
    }

    // ---------- 底栏（PRD §9.2：全部用我的 / 全部用磁盘的 / 完成） ----------
    const foot = el('div', 'mg-foot');
    const footLeft = el('div', 'mg-foot-left');
    const allOursBtn = el('button', 'dlg-btn', {
      type: 'button',
      'data-act': 'all-ours',
      text: '全部用我的',
      title: conflicts.length ? '所有冲突块均采用“我的修改”（保留无冲突的自动合并）' : '整篇采用“我的修改”',
    });
    const allTheirsBtn = el('button', 'dlg-btn', {
      type: 'button',
      'data-act': 'all-theirs',
      text: '全部用磁盘的',
      title: conflicts.length ? '所有冲突块均采用“磁盘上的版本”（保留无冲突的自动合并）' : '整篇采用“磁盘上的版本”',
    });
    const resetBtn = el('button', 'dlg-btn', {
      type: 'button',
      'data-act': 'reset',
      text: conflicts.length ? '重置选择' : '恢复自动合并',
    });
    footLeft.append(allOursBtn, allTheirsBtn, resetBtn);

    const footRight = el('div', 'mg-foot-right');
    const saveAsBtn = el('button', 'dlg-btn', { type: 'button', 'data-act': 'saveas', text: '另存为…', title: '把我的未保存修改存成另一个文件，不改动原磁盘文件' });
    const cancelBtn = el('button', 'dlg-btn', { type: 'button', 'data-act': 'cancel', text: '取消' });
    const finishBtn = el('button', 'dlg-btn primary', { type: 'button', 'data-act': 'finish', text: '完成' });
    footRight.append(saveAsBtn, cancelBtn, finishBtn);
    foot.append(footLeft, footRight);

    allOursBtn.addEventListener('click', () => applyBulk('ours'));
    allTheirsBtn.addEventListener('click', () => applyBulk('theirs'));
    resetBtn.addEventListener('click', () => resetAll());
    saveAsBtn.addEventListener('click', () => close({ action: 'saveas' }));
    cancelBtn.addEventListener('click', () => close({ action: 'cancel' }));
    finishBtn.addEventListener('click', () => tryFinish());

    function applyBulk(side) {
      if (conflicts.length > 0) {
        for (const h of conflicts) {
          const st = states.get(h.id);
          st.choice = side;
          hunkEls.get(h.id)?.paint();
        }
      } else {
        for (const h of hunks) {
          if (h.kind === 'ours' || h.kind === 'theirs') {
            states.get(h.id).choice = side;
            hunkEls.get(h.id)?.paint();
          }
        }
      }
      syncStatus();
    }

    function resetAll() {
      for (const h of hunks) {
        const st = states.get(h.id);
        if (h.kind === 'conflict') {
          st.choice = null;
          st.order = 'ours-first';
          st.customText = null;
          hunkEls.get(h.id)?.paint();
        } else if (h.kind === 'ours' || h.kind === 'theirs') {
          st.choice = h.kind;
          hunkEls.get(h.id)?.paint();
        }
      }
      syncStatus();
    }

    function resolvedCount() {
      let n = 0;
      for (const h of conflicts) if (states.get(h.id).choice) n++;
      return n;
    }

    function anyModifiedFromDefault() {
      for (const h of hunks) {
        const st = states.get(h.id);
        if (h.kind === 'conflict' && st.choice) return true;
        if ((h.kind === 'ours' || h.kind === 'theirs') && st.choice !== h.kind) return true;
      }
      return false;
    }

    function setActiveConflict(idx, { scroll = true, focus = false } = {}) {
      if (!conflictOrder.length) return;
      activeConflictIdx = ((idx % conflictOrder.length) + conflictOrder.length) % conflictOrder.length;
      for (let i = 0; i < conflictOrder.length; i++) {
        const rec = hunkEls.get(conflictOrder[i]);
        if (rec) rec.sec.classList.toggle('is-active', i === activeConflictIdx);
      }
      navPos.textContent = `${activeConflictIdx + 1} / ${conflictOrder.length}`;
      if (scroll) {
        const rec = hunkEls.get(conflictOrder[activeConflictIdx]);
        if (focus && rec) {
          const pick = document.activeElement?.dataset.pick;
          const button = [...rec.sec.querySelectorAll('[data-pick]')].find((b) => b.dataset.pick === pick && b.getClientRects().length);
          (button || rec.sec).focus({ preventScroll: true });
        }
        rec?.sec.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    prevBtn.addEventListener('click', () => setActiveConflict(activeConflictIdx - 1));
    nextBtn.addEventListener('click', () => setActiveConflict(activeConflictIdx + 1));

    function renumberMiddle() {
      let ln = 1;
      let exact = true;
      for (const hunkEl of body.children) {
        if (!hunkEl.classList.contains('mg-hunk')) continue;
        const kind = hunkEl.dataset.kind;
        if (kind === 'equal') {
          for (const child of hunkEl.children) {
            if (child.classList.contains('mg-fold')) {
              ln += Number(child.dataset.foldLines) || 0;
            } else if (child.classList.contains('mg-row')) {
              const g = child.querySelector('.mg-cell-mid .mg-ln');
              if (g) g.textContent = exact ? String(ln) : '·';
              ln++;
            }
          }
          continue;
        }
        const mid = hunkEl.querySelector('.mg-cell-mid');
        if (!mid) continue;
        const ta = mid.querySelector('.mg-custom-input');
        if (ta) {
          ln += ta.value === '' ? 0 : ta.value.split('\n').length;
          continue;
        }
        if (mid.querySelector('.mg-pending-box')) {
          exact = false;
          continue;
        }
        for (const row of mid.querySelectorAll('.mg-line:not(.mg-empty)')) {
          const g = row.querySelector('.mg-ln');
          if (g) g.textContent = exact ? String(ln) : '·';
          ln++;
        }
      }
    }

    function syncStatus() {
      renumberMiddle();
      const done = resolvedCount();
      const total = conflicts.length;
      const left = total - done;
      const parts = [];
      if (total > 0) {
        parts.push(left > 0 ? `${left} 处冲突待解决（已选 ${done}/${total}）` : `全部 ${total} 处冲突已解决`);
      } else if (autoCount > 0) {
        parts.push('无冲突，已自动合并');
      } else {
        parts.push('两边文本内容一致，无冲突');
      }
      const autoParts = [];
      if (plan.stats?.autoOurs) autoParts.push(`我的修改 ${plan.stats.autoOurs} 处`);
      if (plan.stats?.autoTheirs) autoParts.push(`磁盘修改 ${plan.stats.autoTheirs} 处`);
      if (plan.stats?.autoBoth) autoParts.push(`两边一致 ${plan.stats.autoBoth} 处`);
      if (autoParts.length) parts.push(`自动合并：${autoParts.join(' · ')}`);
      summaryEl.textContent = parts.join('　|　');
      summaryEl.className = 'mg-summary ' + (left > 0 ? 'has-conflict' : 'clean');
      box.classList.toggle('all-resolved', left === 0);

      if (total > 0) navPos.textContent = `${Math.max(0, activeConflictIdx) + 1} / ${total}`;
      resetBtn.disabled = !anyModifiedFromDefault();
      finishBtn.disabled = left > 0;
      finishBtn.textContent = left > 0 ? `完成（还有 ${left} 处未选）` : '完成';
    }

    function tryFinish() {
      if (resolvedCount() < conflicts.length) {
        const firstPending = conflictOrder.findIndex((id) => !states.get(id).choice);
        if (firstPending >= 0) setActiveConflict(firstPending);
        return false;
      }
      const text = assembleMergedText(plan, states, eolOverride);
      if (text == null) return false;
      close({ action: 'apply', text, keeps: (mark, replacement) => keptSuggestion(plan, states, mark, replacement), diskHash: plan.diskHash, encoding: targetEncoding, bom: targetBom });
      return true;
    }

    const prevFocus = document.activeElement;
    let closed = false;

    function onKey(e) {
      if (e.isComposing) return;
      // 模态对话框（如 dialog.js 弹在上面）激活时不抢按键
      if (document.querySelector('.dlg-mask')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close({ action: 'cancel' });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        tryFinish();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && conflictOrder.length) {
        e.preventDefault();
        e.stopPropagation();
        setActiveConflict(activeConflictIdx + (e.key === 'ArrowDown' ? 1 : -1), { focus: true });
        return;
      }
      if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const items = [...box.querySelectorAll('button:enabled, textarea:enabled, [tabindex="0"]')]
          .filter((item) => item.getClientRects().length && getComputedStyle(item).visibility === 'visible');
        if (!items.length) return;
        const current = document.activeElement;
        let index = items.indexOf(current);
        if (index < 0) {
          index = items.findIndex((item) => current.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING);
          if (index < 0) index = items.length;
          if (!e.shiftKey) index--;
        }
        e.preventDefault();
        items[(index + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
        return;
      }
      // 手动编辑框内保留正常文本编辑快捷键
      const inTextarea = document.activeElement && document.activeElement.matches('.mg-custom-input');
      if (inTextarea) {
        e.stopPropagation();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC' && !e.shiftKey && !e.altKey) {
        e.stopPropagation();
        return;
      }
      // 阻止其他全局快捷键穿透到主文档
      if (e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault();
        e.stopPropagation();
      }
    }

    function close(result) {
      if (closed) return;
      closed = true;
      active = null;
      mask.remove();
      document.removeEventListener('keydown', onKey, true);
      if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') {
        prevFocus.focus({ preventScroll: true });
      }
      if (result.action === 'apply' || result.action === 'refresh') result.choices = choices();
      resolve(result);
    }

    box.append(head, cols, body, foot);
    mask.append(box);
    document.body.append(mask);
    document.addEventListener('keydown', onKey, true);
    syncStatus();

    active = {
      path,
      diskHash: plan.diskHash,
      close,
      showDiskChanged,
      state: () => {
        const done = resolvedCount();
        return {
          open: true,
          path,
          title: titleEl.textContent,
          summary: summaryEl.textContent,
          hasBase: !!plan.hasBase,
          diskHash: plan.diskHash,
          diskEncoding: plan.diskEncoding,
          diskBom: !!plan.diskBom,
          diskLossy: !!plan.diskLossy,
          diskEol: plan.diskEol,
          diskChangedNotice,
          stats: plan.stats,
          conflictCount: conflicts.length,
          resolvedCount: done,
          canFinish: done === conflicts.length,
          activeConflict: activeConflictIdx,
          hunks: hunks.map((h) => {
            const st = states.get(h.id);
            return {
              id: h.id,
              kind: h.kind,
              choice: st.choice,
              order: st.order || null,
              customText: st.customText ?? null,
              oursStart: h.oursStart,
              theirsStart: h.theirsStart,
              oursLines: (h.oursLines || []).map((l) => l.text),
              theirsLines: (h.theirsLines || []).map((l) => l.text),
            };
          }),
          mergedText: assembleMergedText(plan, states, eolOverride),
          buttons: ['all-ours', 'all-theirs', 'reset', 'saveas', 'cancel', 'finish'],
        };
      },
      act: (cmd, arg) => {
        if (cmd === 'all-ours') { applyBulk('ours'); return true; }
        if (cmd === 'all-theirs') { applyBulk('theirs'); return true; }
        if (cmd === 'reset') { resetAll(); return true; }
        if (cmd === 'saveas') { close({ action: 'saveas' }); return true; }
        if (cmd === 'cancel') { close({ action: 'cancel' }); return true; }
        if (cmd === 'refresh') { close({ action: 'refresh' }); return true; }
        if (cmd === 'finish') return tryFinish();
        if (cmd === 'pick' && arg) {
          const h = hunks.find((x) => x.id === arg.id);
          if (!h) return false;
          if (h.kind === 'conflict') {
            if (arg.choice === 'custom' && arg.text != null) {
              const st = states.get(h.id);
              st.customText = String(arg.text);
              st.choice = 'custom';
              hunkEls.get(h.id)?.paint();
              syncStatus();
              return true;
            }
            pickConflict(h, arg.choice);
            if (arg.order && states.get(h.id).choice === 'both') {
              states.get(h.id).order = arg.order;
              hunkEls.get(h.id)?.paint();
              syncStatus();
            }
            return true;
          }
          if (h.kind === 'ours' || h.kind === 'theirs') {
            states.get(h.id).choice = arg.choice;
            hunkEls.get(h.id)?.paint();
            syncStatus();
            return true;
          }
        }
        return false;
      },
    };

    if (conflicts.length > 0) {
      requestAnimationFrame(() => {
        setActiveConflict(0, { scroll: true });
        hunkEls.get(conflictOrder[0])?.sec.focus({ preventScroll: true });
      });
    } else {
      finishBtn.focus();
    }
  });
}

/** 诊断与端到端测试用 */
export function mergeState() {
  return active ? active.state() : null;
}

export function mergeAct(cmd, arg) {
  return active ? active.act(cmd, arg) : false;
}
