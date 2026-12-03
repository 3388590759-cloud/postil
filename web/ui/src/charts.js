import { t as uiText } from './i18n.js';
import { addChartHits } from './chart-elements.js';
import { invoke } from './ipc.js';
import { ask, choose } from './dialog.js';
import { settings, setSettings } from './settings.js';
import { stripSvgMetadata } from './export-svg.js';

const SVG = 'http://www.w3.org/2000/svg';
const names = { dot: 'Graphviz', get markmap() { return uiText("cards.mindchart"); }, echarts: 'ECharts', plantuml: 'PlantUML' };
const plantImages = new Map();
let plantCacheSize = 0;
export function clearPlantImages() {
  plantImages.clear();
  plantCacheSize = 0;
}

function rememberPlant(code, svg) {
  const size = code.length + svg.length;
  const limit = 8 * 1024 * 1024;
  if (size > limit) return;
  while (plantImages.size >= 32 || plantCacheSize + size > limit) {
    const [key, value] = plantImages.entries().next().value;
    plantCacheSize -= key.length + value.length;
    plantImages.delete(key);
  }
  plantImages.set(code, svg);
  plantCacheSize += size;
}
let worker;

// The diagram scheduler calls one worker job at a time. A stuck layout can be
// stopped without blocking editing or preventing the next diagram from drawing.
function offline(kind, code, scheme) {
  worker ??= new Worker(new URL('../vendor/charts/worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const stop = message => {
      clearTimeout(timer);
      worker.terminate();
      worker = null;
      reject(new Error(message));
    };
    const timer = setTimeout(() => stop(uiText("charts.draw-timeout-please-simplify-the-chart")), 25000);
    worker.onerror = e => stop(e.message || uiText("charts.failed-to-load-offline-chart-engine"));
    worker.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    worker.postMessage({ kind, code, scheme });
  });
}

// Never attach renderer-supplied markup to the application or exported HTML.
// SVG image mode isolates scripts, external resources, links and duplicate IDs.
function asFigure(text, kind, items) {
  const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG) throw new Error(uiText("charts.renderer-not-returned-valid-svg"));
  const vb = root.viewBox.baseVal;
  const width = vb.width || root.width.baseVal.value;
  const height = vb.height || root.height.baseVal.value;
  if (!(width > 0 && height > 0 && Number.isFinite(width + height))) throw new Error(uiText("charts.svg-size-invalid"));
  const figure = document.createElementNS(SVG, 'svg');
  figure.setAttribute('viewBox', `0 0 ${width} ${height}`);
  figure.setAttribute('width', String(width));
  figure.setAttribute('role', 'img');
  figure.setAttribute('aria-label', names[kind]);
  // 仅复制 SVG 文字标签到描述中，页内查找可定位图块，渲染器的标记仍留在隔离图片内。
  const labels = [];
  const ignored = 'defs, clipPath, mask, symbol, pattern, title, desc, [display="none"], [visibility="hidden"], [opacity="0"]';
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (node.matches(ignored) || node.style?.display === 'none' || node.style?.visibility === 'hidden' ||
          node.style?.opacity === '0') return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let lastLabel;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const labelNode = n.parentElement.closest('text');
    if (!labelNode) continue;
    if (labelNode !== lastLabel && labels.length) labels.push('\n');
    labels.push(n.data);
    lastLabel = labelNode;
  }
  if (labels.length) {
    const desc = document.createElementNS(SVG, 'desc');
    desc.classList.add('chart-labels');
    desc.textContent = labels.join('');
    figure.append(desc);
  }
  const image = document.createElementNS(SVG, 'image');
  image.setAttribute('width', String(width));
  image.setAttribute('height', String(height));
  // PlantUML 会把源码放在注释或处理指令里。隔离图像也用于单文件 HTML 导出。
  if (kind === 'plantuml') {
    stripSvgMetadata(root);
    text = new XMLSerializer().serializeToString(root);
  }
  image.setAttribute('href', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text));
  figure.append(image);
  addChartHits(figure, root, kind, items);
  return figure;
}

function fallback(message, code, retry) {
  const panel = document.createElement('div');
  panel.className = 'mermaid-error chart-fallback';
  const title = document.createElement('div');
  title.textContent = message;
  const pre = document.createElement('pre');
  pre.textContent = code.trimEnd();
  panel.append(title, pre);
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mermaid-action chart-retry';
    button.textContent = uiText("charts.redraw");
    button.addEventListener('click', event => { event.stopPropagation(); retry(); });
    panel.append(button);
  }
  return panel;
}

// 多行说明里的 “newpage” 是标签正文。仅对独立分页命令回退。
function hasPageBreak(code) {
  if (!/^\s*newpage(?:\s|$)/im.test(code)) return false;
  let endText = '';
  for (const raw of code.replace(/\/'[\s\S]*?'\//g, '').split('\n')) {
    const line = raw.trim().toLowerCase();
    if (endText) {
      if (line === 'end ' + endText || line === 'end' + endText) endText = '';
      continue;
    }
    const note = /^(?:[hr]?note)\b/.exec(line);
    if (note && !line.includes(':') && !line.includes('"')) endText = note[0];
    else if (/^(?:title|legend|header|footer)$/.test(line)) endText = line;
    else if (/^newpage(?:\s|$)/.test(line)) return true;
  }
  return false;
}

export async function renderChart(block, key, scheme, pageKey, retry) {
  const kind = block.dataset.chart;
  const src = block.querySelector(':scope > .mermaid-src');
  const out = block.querySelector(':scope > .mermaid-svg');
  if (!src || !out) return false;
  const code = src.textContent;
  const prefs = settings.plantuml;
  const sig = JSON.stringify(prefs);
  const current = () => block.isConnected && out.parentElement === block && pageKey() === key &&
    block.dataset.chart === kind && src.parentElement === block && src.textContent === code &&
    (kind !== 'plantuml' || JSON.stringify(settings.plantuml) === sig);
  if (!current()) return false;
  let result;
  let canRetry = false;
  try {
    if (!code.trim()) throw new Error(uiText("charts.chart-source-is-empty"));
    if (kind === 'plantuml') {
      if (prefs.mode === 'off') throw new Error(uiText("charts.closed-it-can-be-opened-in-the"));
      if (hasPageBreak(code)) {
        throw new Error(uiText("charts.the-current-rendering-returns-only-one-page"));
      }
      let svg = plantImages.get(code);
      if (!svg) {
        const target = prefs.mode === 'local' ? prefs.jar : prefs.server;
        canRetry = true;
        svg = await invoke('render_plantuml', { mode: prefs.mode, target, source: code });
        if (!current()) return false;
      }
      result = asFigure(svg, kind);
      if (!plantImages.has(code)) rememberPlant(code, svg);
    } else {
      const { svg, items } = await offline(kind, code, scheme);
      result = asFigure(svg, kind, items);
    }
  } catch (e) {
    const message = e.message || String(e);
    result = fallback((names[kind] || uiText("anchor.diagram")) + ' · ' + message, code, canRetry ? retry : null);
    if (canRetry && /请求失败|渲染超时|HTTP (?:408|429|5\d\d)\b/.test(message)) result.classList.add('mermaid-failed');
  }
  if (!current()) return false;
  out.replaceChildren(result);
  block.dataset.rendered = key;
  return true;
}

export async function configurePlantuml() {
  const p = settings.plantuml;
  const modes = { off: uiText("ai_cli.close"), local: uiText("charts.this-is-the-machine-java"), server: uiText("charts.select-server") };
  const mode = await choose({ title: uiText("charts.plantuml-rendering"), kind: 'plantuml-mode', message: uiText("charts.the-current-mode-is") + modes[p.mode] + '。',
    buttons: [...Object.entries(modes).map(([id, label]) => ({ id, label })), { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }] });
  if (mode === 'cancel') return;
  if (mode === 'off') return setSettings({ plantuml: { mode, approvedServer: '' } });
  const local = mode === 'local';
  const field = await ask({ title: local ? uiText("charts.it-s-plantuml") : uiText("charts.plantuml-server"), kind: 'plantuml-target',
    message: local ? uiText("charts.fill-in-the-full-path-of-this") :
      uiText("charts.enter-the-service-root-address-and-maintain"),
    input: { value: local ? p.jar : p.server, validate: s => {
      if (local) return /^(?:[a-z]:[\\/]|\/|\\\\).+\.jar$/i.test(s.trim()) ? '' : uiText("charts.please-fill-in-the-full-path-of");
      try {
        const u = new URL(s.trim());
        if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash) return '';
      } catch { /* 显示输入错误 */ }
      return uiText("charts.please-enter-the-http-s-root-address");
    } }, buttons: [{ id: 'ok', label: local ? uiText("charts.enable") : uiText("charts.next"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }] });
  if (field.id !== 'ok') return;
  const target = field.value.trim();
  if (local) return setSettings({ plantuml: { mode, jar: target, approvedServer: '' } });
  const consent = await choose({ title: uiText("charts.allow-sending-plantuml-charts-source-code"), kind: 'plantuml-consent',
    message: uiText("charts.when-you-open-the-chart-source-is"), detail: new URL(target).href,
    buttons: [{ id: 'enable', label: uiText("charts.allow-and-enable") }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }] });
  if (consent === 'enable') return setSettings({ plantuml: { mode, server: target, approvedServer: target } });
}
