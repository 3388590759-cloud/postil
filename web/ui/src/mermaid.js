// Mermaid：按需加载、按（源码哈希 + 主题 + 明暗）缓存 SVG、串行渲染、错误不影响页面（从 MdReader 0.2 迁移）。
// F12-04：图按自然尺寸显示、绝不放大（renderOne 把 viewBox 的宽度写成 width，CSS 只允许等比缩小），
// 图里的文字与正文同号（14px）；F12-06：配色取当前主题的 --mm-* 变量，明暗切换时一起换
import { esc } from './util.js';

let loading = null;
let configKey = '';
let seq = 0;
let chain = Promise.resolve();
const cache = new Map();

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

function errorHtml(e, syntax) {
  const msg = String((e && (e.message || e.str)) || e || '未知错误').trim();
  return `<div class="mermaid-error ${syntax ? 'mermaid-syntax' : 'mermaid-failed'}"><div class="mermaid-error-title">${syntax ? 'Mermaid 图表语法错误' : 'Mermaid 图表绘制失败'}</div><pre>${esc(msg)}</pre></div>`;
}

function pageKey() {
  const { theme, scheme } = document.documentElement.dataset;
  return (theme || 'postil') + '|' + (scheme || 'light');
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

function showSvg(target, svg) {
  target.innerHTML = svg;
  fitSvg(target.querySelector('svg'));
}

async function renderOne(block, key, scheme) {
  const target = block.querySelector('.mermaid-svg');
  const hash = block.dataset.hash;
  const current = () => block.isConnected && target?.parentElement === block &&
    block.dataset.hash === hash && pageKey() === key;
  if (!current()) return false;
  const code = sourceOf(block);
  const ck = hash + '|' + key;
  let svg = cache.get(ck);
  let error, syntax = false;
  if (!svg) {
    const id = 'postil-mm-' + (++seq);
    let mm;
    try {
      mm = await load();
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
      svg = (await mm.render(id, code)).svg;
      cache.set(ck, svg);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
    } catch (e) {
      error = e;
      if (mm && current()) syntax = !(await mm.parse(code, { suppressErrors: true }));
    } finally {
      document.getElementById(id)?.remove();
      document.getElementById('d' + id)?.remove();
    }
  }
  if (!current()) return false;
  if (svg) showSvg(target, svg);
  else target.innerHTML = errorHtml(error, syntax);
  block.dataset.rendered = key;
  return true;
}

/** 整篇导出也会重试上次遇到临时渲染故障的图块。 */
export function renderMermaid(root, theme, scheme) {
  return renderMermaidBlocks(root.querySelectorAll('.mermaid-block'), theme, scheme, true);
}

/** 返回本次实际替换过内容的块，供正在查找或查看大图的视图更新引用。 */
export function renderMermaidBlocks(list, theme, scheme, retry = false) {
  const key = theme + '|' + scheme;
  const changed = [];
  const pending = [];
  if (pageKey() === key) {
    for (const block of list) {
      if (!block.isConnected) continue;
      if (block.dataset.rendered === key && !(retry && block.querySelector('.mermaid-failed'))) continue;
      const svg = cache.get(block.dataset.hash + '|' + key);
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
  const job = chain.then(async () => {
    for (const b of pending) {
      if (pageKey() !== key) break;
      if (b.dataset.rendered === key && !(retry && b.querySelector('.mermaid-failed'))) continue;
      if (await renderOne(b, key, scheme)) changed.push(b);
    }
    return changed;
  });
  chain = job.catch((e) => console.error(e));
  return job;
}

export function mermaidIdle() { return chain; }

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
