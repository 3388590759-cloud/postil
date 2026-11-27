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

function errorHtml(e) {
  const msg = String((e && (e.message || e.str)) || e || '未知错误').trim();
  return `<div class="mermaid-error"><div class="mermaid-error-title">Mermaid 图表语法错误</div><pre>${esc(msg)}</pre></div>`;
}

async function renderOne(block, key, getMm) {
  if (!block.isConnected) return;
  const code = sourceOf(block);
  const h = block.dataset.hash;
  const target = block.querySelector('.mermaid-svg');
  if (!target) return;
  const ck = h + '|' + key;
  let svg = cache.get(ck);
  if (svg === undefined) {
    svg = null;
    {
      const id = 'postil-mm-' + (++seq);
      try {
        const mm = await getMm();
        const out = await mm.render(id, code);
        svg = out.svg;
      } catch (e) {
        svg = null;
        target.innerHTML = errorHtml(e);
      } finally {
        document.getElementById(id)?.remove();
        document.getElementById('d' + id)?.remove();
      }
    }
    if (svg) cache.set(ck, svg);
    if (cache.size > 300) cache.delete(cache.keys().next().value);
  }
  if (!block.isConnected || block.dataset.hash !== h) return;
  if (svg) {
    target.innerHTML = svg;
    fitSvg(target.querySelector('svg'));
  }
  block.dataset.rendered = key;
}

/** 渲染根节点下所有未渲染（或主题已变化）的 Mermaid 块；返回全部完成的 Promise（导出等需要整篇图表时用） */
export function renderMermaid(root, theme, scheme) {
  return renderMermaidBlocks(root.querySelectorAll('.mermaid-block'), theme, scheme);
}

/** 渲染指定的 Mermaid 块（阅读视图按进入视口的顺序懒渲染，F2-14） */
export function renderMermaidBlocks(list, theme, scheme) {
  const key = theme + '|' + scheme;
  const blocks = Array.from(list).filter((b) => b.isConnected && b.dataset.rendered !== key);
  if (!blocks.length) return chain;
  // 先用缓存同步填充，避免布局跳动
  const pending = [];
  for (const b of blocks) {
    const svg = cache.get(b.dataset.hash + '|' + key);
    const target = b.querySelector('.mermaid-svg');
    if (svg && target) { target.innerHTML = svg; fitSvg(target.querySelector('svg')); b.dataset.rendered = key; }
    else pending.push(b);
  }
  if (!pending.length) return chain;
  // 视口内的优先
  const vh = window.innerHeight;
  pending.sort((a, b) => Math.abs(a.getBoundingClientRect().top - vh / 3) - Math.abs(b.getBoundingClientRect().top - vh / 3));
  chain = chain.then(async () => {
    // 页面此刻的主题或明暗和要画的不一致（导出期间临时切成了浅色，或排队期间又切了主题）：配色变量取不对，
    // 画出来会以旧的键进缓存。这批先不画，之后进入视口、导出恢复或按新外观重画时再画
    const de = document.documentElement;
    if ((de.dataset.scheme || 'light') !== scheme || (de.dataset.theme || 'postil') !== theme) return;
    const getMm = async () => {
      const mm = await load();
      if (configKey !== key) { mm.initialize(themeConfig(scheme)); configKey = key; }
      return mm;
    };
    for (const b of pending) {
      if (b.dataset.rendered === key) continue;
      await renderOne(b, key, getMm);
    }
  }).catch((e) => console.error(e));
  return chain;
}

export function mermaidIdle() { return chain; }
