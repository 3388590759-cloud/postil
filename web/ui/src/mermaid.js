// Mermaid：按需加载、按（源码哈希 + 主题 + 明暗）缓存 SVG、串行渲染、错误不影响页面（从 MdReader 0.2 迁移）。
// F12-04：图按自然尺寸显示、绝不放大（renderOne 把 viewBox 的宽度写成 width，CSS 只允许等比缩小），
// 图里的文字与正文同号（14px）；F12-06：配色取当前主题的 --mm-* 变量，明暗切换时一起换
import { esc } from './util.js';
import { stateTransitions } from './chart-elements.js';
import { renderChart } from './charts.js';
import { diagramThemeKey } from './appearance.js';

let loading = null;
let configKey = '';
let seq = 0;
let chain = Promise.resolve();
let plantChain = Promise.resolve();
const cache = new Map();
// 仅信任由本次渲染产生的操作按钮；文档 HTML 不能伪造可写回的修复。
export const diagramActions = new WeakMap();

const FONT = '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif';
/** 图里的文字字号（与正文一致，F12-04） */
const FONT_PX = 14;

function load() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/mermaid.min.js';
      s.onload = () => resolve(window.mermaid);
      s.onerror = () => { loading = null; reject(new Error('无法加载 Mermaid 库')); };
      document.head.appendChild(s);
    });
  }
  return loading;
}

/** 当前主题的 Mermaid 配色（主题 CSS 里的 --mm-* 变量）；主题没有定义时返回 null */
function themeVars() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name) => cs.getPropertyValue(`--mm-${name}`).trim();
  if (!v('primary')) return null;
  const dark = v('dark') === '1';
  const text = v('text');
  // 饼图的分类色（--mm-pie1 … --mm-pie8）；没定义时由 Mermaid 按主色推算
  const pie = {};
  for (let i = 1; i <= 8; i++) { const c = v(`pie${i}`); if (c) pie[`pie${i}`] = c; }
  return {
    ...pie, pieStrokeColor: v('bg'), pieOuterStrokeColor: v('line'), pieStrokeWidth: '1.5px', pieOpacity: '0.92',
    darkMode: dark, background: v('bg'), fontFamily: FONT, fontSize: `${FONT_PX}px`,
    primaryColor: v('primary'), primaryBorderColor: v('primary-border'), primaryTextColor: v('primary-text'),
    secondaryColor: v('secondary'), tertiaryColor: v('tertiary'), lineColor: v('line'), textColor: text,
    clusterBkg: v('cluster-bg'), clusterBorder: v('cluster-border'), edgeLabelBackground: v('label-bg'), titleColor: v('title'),
    noteBkgColor: v('note-bg'), noteBorderColor: v('note-border'), noteTextColor: v('note-text'),
    // 饼图、象限图的字号也与正文对齐
    pieTitleTextSize: '16px', pieSectionTextSize: `${FONT_PX}px`, pieLegendTextSize: `${FONT_PX}px`,
    pieSectionTextColor: v('bg'), pieTitleTextColor: v('title'), pieLegendTextColor: text,
    // 甘特图：任务条用主色，完成的用次要色，网格和分区底色跟着明暗
    taskBkgColor: v('primary'), taskBorderColor: v('primary-border'), taskTextColor: v('primary-text'),
    taskTextLightColor: v('primary-text'), taskTextDarkColor: text, taskTextOutsideColor: text, taskTextClickableColor: v('primary-border'),
    activeTaskBkgColor: v('primary'), activeTaskBorderColor: v('primary-border'),
    doneTaskBkgColor: v('secondary'), doneTaskBorderColor: v('line'),
    critBkgColor: v('note-bg'), critBorderColor: v('note-border'),
    gridColor: v('cluster-border'), sectionBkgColor: v('cluster-bg'), sectionBkgColor2: v('cluster-bg'), altSectionBkgColor: v('bg'),
    todayLineColor: v('note-border'),
  };
}

function themeConfig(scheme) {
  const dark = scheme === 'dark';
  const base = {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    fontFamily: FONT,
    // 顶层字号会覆盖时序图等图的各项字号（Mermaid 默认 16）
    fontSize: FONT_PX,
    htmlLabels: true,
    flowchart: { useMaxWidth: true, padding: 12, nodeSpacing: 40, rankSpacing: 46 },
    sequence: { useMaxWidth: true, actorFontSize: FONT_PX, messageFontSize: FONT_PX, noteFontSize: FONT_PX },
    // 甘特图默认按容器宽度排（渲染时容器是页面级的临时节点，会排得过宽再被缩小）：固定成正文宽度
    gantt: { useMaxWidth: true, useWidth: 820, fontSize: 13, sectionFontSize: 13, leftPadding: 96, barHeight: 22, axisFormat: '%m-%d' },
    journey: { useMaxWidth: true },
    class: { useMaxWidth: true },
    state: { useMaxWidth: true },
    er: { useMaxWidth: true, fontSize: FONT_PX },
    pie: { useMaxWidth: true },
    gitGraph: { useMaxWidth: true },
    mindmap: { useMaxWidth: true },
    timeline: { useMaxWidth: true },
  };
  const vars = themeVars();
  if (vars) return { ...base, theme: 'base', themeVariables: vars };
  return { ...base, theme: dark ? 'dark' : 'default', themeVariables: { fontFamily: FONT, fontSize: `${FONT_PX}px` } };
}

/**
 * 按自然尺寸显示（F12-04）：宽度写成 viewBox 的宽度，去掉 Mermaid 给的 100% 宽度和高度，
 * 由 CSS 的 max-width: 100% 在正文放不下时等比缩小。返回自然宽度（没有 viewBox 时为 0）
 */
export function fitSvg(svg) {
  if (!svg) return 0;
  const vb = svg.viewBox && svg.viewBox.baseVal;
  let w = vb && vb.width > 0 ? vb.width : 0;
  if (!w) {
    const a = svg.getAttribute('width') || '';
    if (/^\s*[\d.]+(px)?\s*$/.test(a)) w = parseFloat(a);
  }
  if (!w) return 0;
  const nw = String(Math.round(w * 100) / 100);
  if (svg.getAttribute('width') !== nw) svg.setAttribute('width', nw);
  svg.removeAttribute('height');
  svg.style.removeProperty('max-width');
  svg.style.removeProperty('width');
  svg.style.removeProperty('height');
  return w;
}

function sourceOf(block) {
  const pre = block.querySelector('.mermaid-src');
  return pre ? pre.textContent : '';
}

// 仅处理流程图节点和连线。跳过引号、注释、指令及有特殊形状的合法节点。
function repairFlowLine(line) {
  if (/^\s*(?:%%|style\b|classDef\b|click\b|linkStyle\b|subgraph\b|class\b)/.test(line)) return line;
  if (/^\s*(?:graph|flowchart)\s*$/.test(line)) return line.trimEnd() + ' TD';
  const tokens = /%%.*$|"[^"]*"|--\s*"([^"|]+)"\s*-->|——?>|-->\s*>|[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*([[({])?/gu;
  let out = '', start = 0, m;
  while ((m = tokens.exec(line))) {
    let replacement = m[0];
    if (m[1] != null) replacement = '-->|"' + m[1] + '"|';
    else if (m[2]) {
      const open = m[2], close = { '[': ']', '(': ')', '{': '}' }[open];
      const begin = tokens.lastIndex;
      let end = begin, depth = 1, quoted = false, edgeAt = -1;
      // 仅当标签未闭合时才使用候选边界，完整标签中的标点照原样保留。
      const edge = /[<ox]?(?:-{2,}[>ox]|-{3,}|-\.+-[>ox]?|={2,}[>ox]|={3,}|~{3,})/y;
      while (end < line.length) {
        const c = line[end];
        if (c === '"') quoted = !quoted;
        if (!quoted) {
          if (c === open) depth++;
          if (c === close && --depth === 0) break;
          if (line.startsWith('%%', end)) break;
          if (depth === 1 && edgeAt < 0) {
            edge.lastIndex = end;
            if (edge.test(line)) edgeAt = end;
          }
        }
        end++;
      }
      const closed = line[end] === close;
      if (!closed && edgeAt >= 0) { end = edgeAt; depth = 1; }
      const raw = line.slice(begin, end);
      const label = closed ? raw : raw.trimEnd();
      if (!closed && (quoted || depth !== 1 || /--|==|-\.[ \t]|~~~|@$/.test(label))) return line;
      const specialShape = (open === '[' && /^(?:\[.*\]|\(.*\)|[/\\].*[/\\])$/.test(label))
        || (open === '(' && /^(?:\(.*\)|\[.*\])$/.test(label))
        || (open === '{' && /^\{.*\}$/.test(label));
      const quote = !specialShape && !label.includes('"') && /[()[\]:;<>]/.test(label);
      // 不能推断多重缺失的闭括号或引号。保留原文，由解析器给出错误。
      replacement += quote ? '"' + label + '"' : label;
      if (closed || (!quoted && depth === 1 && label)) replacement += close;
      replacement += raw.slice(label.length);
      tokens.lastIndex = closed ? end + 1 : end;
    } else if (/^[—-]/.test(m[0])) replacement = '-->';
    out += line.slice(start, m.index) + replacement;
    start = tokens.lastIndex;
  }
  return out + line.slice(start);
}

function repairFlowchart(code) {
  const lines = code.split('\n');
  let i = lines.findIndex(line => line.trim());
  if (i < 0) return null;
  if (lines[i].trim() === '---') {
    do { i++; } while (i < lines.length && lines[i].trim() !== '---');
    i++;
  }
  while (i < lines.length && (!lines[i].trim() || lines[i].trimStart().startsWith('%%'))) i++;
  if (!/^\s*(?:flowchart|graph)\b/.test(lines[i] || '')) return null;
  let insideString = false;
  for (; i < lines.length; i++) {
    if (!insideString && lines[i].trimStart().startsWith('%%')) continue;
    const quotes = (lines[i].match(/"/g) || []).length;
    const multiline = insideString || quotes % 2 !== 0;
    if (quotes % 2) insideString = !insideString;
    if (!multiline) lines[i] = repairFlowLine(lines[i]);
  }
  const result = lines.join('\n');
  return result === code ? null : result;
}

function sourceLineOffset(code, relative) {
  const lines = code.trimEnd().split('\n');
  let first = 0;
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (end > 0) first = end + 1;
  }
  const map = [];
  let directive = false;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i].trim();
    if (directive || line.startsWith('%%{')) {
      directive = !line.includes('}%%');
      continue;
    }
    if (/^%%[^{].*/.test(line)) {
      // Mermaid 的整行注释规则也吃掉紧邻它的前置空行。
      while (map.length && !lines[map.at(-1)].trim()) map.pop();
      continue;
    }
    if (line || map.length) map.push(i);
  }
  return map[Math.min(Math.max(0, relative - 1), map.length - 1)] ?? first;
}

export async function diagnoseMermaid(mm, code) {
  try {
    if (!code.trim()) throw new Error('图表内容为空');
    await mm.parse(code);
    return null;
  } catch (e) {
    const detail = String(e?.message || e?.str || e).trim();
    const relative = Number(/\b(?:on|at) line\s+(\d+)/i.exec(detail)?.[1]) || 1;
    const offset = sourceLineOffset(code, relative);
    let fixed = null;
    const candidate = repairFlowchart(code);
    if (candidate && await mm.parse(candidate, { suppressErrors: true })) fixed = candidate;
    return { offset, fixed, message: 'Mermaid 语法错误：' + detail };
  }
}

function errorHtml(e, syntax) {
  const msg = String((e && (e.message || e.str)) || e || '未知错误').trim();
  return `<div class="mermaid-error ${syntax ? 'mermaid-syntax' : 'mermaid-failed'}"><div class="mermaid-error-title">${syntax ? 'Mermaid 图表语法错误' : 'Mermaid 图表绘制失败'}</div><pre>${esc(msg)}</pre></div>`;
}

function pageKey() {
  const { theme, scheme } = document.documentElement.dataset;
  return diagramThemeKey(theme || 'postil', scheme || 'light');
}

async function ganttAxis(mm, code) {
  if (!/^\s*gantt\b/im.test(code)) return '%m-%d';
  const { type, db } = await mm.mermaidAPI.getDiagramFromText(code);
  if (type !== 'gantt' || db.getAxisFormat() || db.getDateFormat() === 'D') return '%m-%d';
  const years = new Set();
  for (const task of db.getTasks()) {
    years.add(task.startTime.getFullYear());
    years.add(task.endTime.getFullYear());
    if (years.size > 1) return '%Y-%m-%d';
  }
  return '%m-%d';
}

function action(target, label, data) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mermaid-action';
  button.textContent = label;
  diagramActions.set(button, data);
  target.append(button);
}

function showSvg(target, entry) {
  target.innerHTML = entry.svg;
  const svg = target.querySelector('svg');
  if (svg && entry.transitions) stateTransitions.set(svg, entry.transitions);
  fitSvg(svg);
  if (entry.issue) action(target, '已自动修复 · 查看差异', { kind: 'diff', issue: entry.issue });
}

async function renderOne(block, key, scheme) {
  const target = block.querySelector('.mermaid-svg');
  const hash = block.dataset.hash;
  const current = () => block.isConnected && target?.parentElement === block &&
    block.dataset.hash === hash && pageKey() === key;
  if (!current()) return false;
  const code = sourceOf(block);
  const ck = key + '|' + code;
  let entry = cache.get(ck);
  let error, syntax = false;
  let issue = null;
  if (!entry) {
    const id = 'postil-mm-' + (++seq);
    let mm;
    try {
      mm = await ensureMermaid();
      if (!current()) return false;
      const axis = await ganttAxis(mm, code);
      if (!current()) return false;
      const config = key + '|' + axis;
      if (configKey !== config) {
        const options = themeConfig(scheme);
        options.gantt.axisFormat = axis;
        mm.initialize(options);
        configKey = config;
      }
      let rendered;
      try {
        rendered = await mm.render(id, code);
      } catch (e) {
        issue = await diagnoseMermaid(mm, code);
        syntax = !!issue;
        if (!issue?.fixed) throw e;
        rendered = await mm.render(id + '-fix', issue.fixed);
      }
      let transitions;
      if (rendered.svg.includes(' transition"')) {
        const { db } = await mm.mermaidAPI.getDiagramFromText(issue?.fixed || code);
        if (db.getRootDocV2 && db.extract) {
          db.extract(db.getRootDocV2());
          transitions = new Map(db.getData().edges.map(e => [e.id, [e.start, e.end]]));
        }
      }
      entry = { svg: rendered.svg, issue, transitions };
      cache.set(ck, entry);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
    } catch (e) {
      error = e;
      if (mm && !issue && current()) {
        issue = await diagnoseMermaid(mm, code);
        syntax = !!issue;
      }
    } finally {
      document.getElementById(id)?.remove();
      document.getElementById('d' + id)?.remove();
      document.getElementById('d' + id + '-fix')?.remove();
    }
  }
  if (!current()) return false;
  if (entry) showSvg(target, entry);
  else {
    target.innerHTML = errorHtml(error, syntax);
    const diagnosis = { offset: issue?.offset || 0, message: issue?.message || String(error) };
    const panel = target.querySelector('.mermaid-error');
    action(panel, '定位源码', { kind: 'source', issue: diagnosis });
    action(panel, '复制错误给 AI', { kind: 'copy', issue: diagnosis });
  }
  block.dataset.rendered = key;
  return true;
}

/** 返回本次实际替换过内容的块，供正在查找或查看大图的视图更新引用。 */
export function renderMermaidBlocks(list, theme, scheme, retry = false) {
  const key = diagramThemeKey(theme, scheme);
  const changed = [];
  const pending = [];
  if (pageKey() === key) {
    for (const block of list) {
      if (!block.isConnected) continue;
      if (block.dataset.rendered === key && !(retry && block.querySelector('.mermaid-failed'))) continue;
      const svg = !block.dataset.chart && cache.get(key + '|' + sourceOf(block));
      const target = block.querySelector('.mermaid-svg');
      if (svg && target) {
        showSvg(target, svg);
        block.dataset.rendered = key;
        changed.push(block);
      } else {
        pending.push(block);
      }
    }
  }
  if (!pending.length) return Promise.resolve(changed);
  const vh = window.innerHeight;
  pending.sort((a, b) => Math.abs(a.getBoundingClientRect().top - vh / 3) - Math.abs(b.getBoundingClientRect().top - vh / 3));
  const draw = async blocks => {
    for (const b of blocks) {
      if (pageKey() !== key) break;
      if (!retry && document.documentElement.classList.contains('export-prepare')) break;
      if (b.dataset.rendered === key && !(retry && b.querySelector('.mermaid-failed'))) continue;
      const retryChart = () => {
        delete b.dataset.rendered;
        const { theme, scheme } = document.documentElement.dataset;
        return renderMermaidBlocks([b], theme, scheme);
      };
      const drawn = b.dataset.chart ? await renderChart(b, key, scheme, pageKey, retryChart) : await renderOne(b, key, scheme);
      if (drawn) changed.push(b);
    }
  };
  const local = pending.filter(b => b.dataset.chart !== 'plantuml');
  const plant = pending.filter(b => b.dataset.chart === 'plantuml');
  const jobs = [];
  if (local.length) {
    const job = chain.then(() => draw(local));
    chain = job.catch(e => console.error(e));
    jobs.push(job);
  }
  if (plant.length) {
    const job = plantChain.then(() => draw(plant));
    plantChain = job.catch(e => console.error(e));
    jobs.push(job);
  }
  return Promise.all(jobs).then(() => changed);
}

export function mermaidIdle() { return chain; }

/** 在同一队列生成可独立显示的标签，保留阅读器已经绘制的版本。 */
export function renderMermaidVector(block, theme, scheme) {
  const original = sourceOf(block);
  const code = cache.get(diagramThemeKey(theme, scheme) + '|' + original)?.issue?.fixed || original;
  const id = 'postil-mm-' + (++seq);
  const job = chain.then(async () => {
    const mm = await ensureMermaid();
    const options = themeConfig(scheme);
    options.gantt.axisFormat = await ganttAxis(mm, code);
    options.htmlLabels = false;
    options.secure = [...mm.mermaidAPI.getSiteConfig().secure, 'htmlLabels'];
    configKey = '';
    try {
      mm.initialize(options);
      const result = await mm.render(id, code);
      return new DOMParser().parseFromString(result.svg, 'image/svg+xml').documentElement;
    } finally {
      document.getElementById(id)?.remove();
      document.getElementById('d' + id)?.remove();
    }
  });
  chain = job.then(() => {}, () => {});
  return job;
}

/** 确保 Mermaid 已加载并完成严格安全初始化（供 MCP validate_document 纯内存解析用） */
export async function ensureMermaid() {
  const mm = await load();
  if (!configKey) {
    const scheme = document.documentElement.dataset.scheme || 'light';
    mm.initialize(themeConfig(scheme));
    configKey = pageKey() + '|%m-%d';
  }
  return mm;
}
