// Mermaid：按需加载、按（源码哈希 + 主题）缓存 SVG、串行渲染、错误不影响页面（从 MdReader 0.2 迁移）
import { esc } from './util.js';

let loading = null;
let configKey = '';
let seq = 0;
let chain = Promise.resolve();
const cache = new Map();

const FONT = '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif';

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

function themeConfig(theme, scheme) {
  const dark = scheme === 'dark';
  const base = {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    fontFamily: FONT,
    htmlLabels: true,
    flowchart: { useMaxWidth: true, padding: 12, nodeSpacing: 46, rankSpacing: 52 },
    sequence: { useMaxWidth: true },
    gantt: { useMaxWidth: true },
  };
  if (theme === 'report') {
    return {
      ...base,
      theme: 'base',
      themeVariables: dark ? {
        darkMode: true, background: '#1e232a', fontFamily: FONT, fontSize: '14px',
        primaryColor: '#1f3550', primaryBorderColor: '#5ea4ef', primaryTextColor: '#e6eef7',
        secondaryColor: '#22303f', tertiaryColor: '#1e252e', lineColor: '#8aa0b8', textColor: '#d5dde6',
        clusterBkg: '#1a2028', clusterBorder: '#3d5470', edgeLabelBackground: '#1e232a', titleColor: '#e9f0f7',
        noteBkgColor: '#3a2f15', noteBorderColor: '#c58a2a', noteTextColor: '#f0e6d2',
      } : {
        fontFamily: FONT, fontSize: '14px',
        primaryColor: '#eaf2fb', primaryBorderColor: '#3b78bf', primaryTextColor: '#0f2a4a',
        secondaryColor: '#f3f7fb', tertiaryColor: '#ffffff', lineColor: '#5c6f84', textColor: '#1f2933',
        clusterBkg: '#f5f8fc', clusterBorder: '#a9bfd6', edgeLabelBackground: '#ffffff', titleColor: '#0f2a4a',
        noteBkgColor: '#fff6e5', noteBorderColor: '#e0a43a', noteTextColor: '#3d2c08',
      },
    };
  }
  if (theme === 'reading') {
    return { ...base, theme: dark ? 'dark' : 'neutral', themeVariables: { fontFamily: FONT } };
  }
  return { ...base, theme: dark ? 'dark' : 'default', themeVariables: { fontFamily: FONT } };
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
  if (svg) target.innerHTML = svg;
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
    if (svg && target) { target.innerHTML = svg; b.dataset.rendered = key; }
    else pending.push(b);
  }
  if (!pending.length) return chain;
  // 视口内的优先
  const vh = window.innerHeight;
  pending.sort((a, b) => Math.abs(a.getBoundingClientRect().top - vh / 3) - Math.abs(b.getBoundingClientRect().top - vh / 3));
  chain = chain.then(async () => {
    const getMm = async () => {
      const mm = await load();
      if (configKey !== key) { mm.initialize(themeConfig(theme, scheme)); configKey = key; }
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
