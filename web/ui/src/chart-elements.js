// F4-07. 扩展引擎的 SVG 始终留在隔离图片内。命中层仅使用本程序创建的几何图形。
import { mermaidId } from './anchor.js';
import { hash } from './util.js';

const SVG = 'http://www.w3.org/2000/svg';
const specs = new WeakMap();
const legacyIds = new WeakMap();
const plantPageKeys = new WeakMap();
export const stateTransitions = new WeakMap();
const nodes = svgName => document.createElementNS(SVG, svgName);
const norm = value => (value || '').replace(/\s+/g, ' ').trim();
const label = el => [...el.querySelectorAll('text')].map(t => norm(t.textContent)).filter(Boolean).join(' ');
const geometry = {
  path: ['d'], polygon: ['points'], polyline: ['points'], line: ['x1', 'x2', 'y1', 'y2'],
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'], circle: ['cx', 'cy', 'r'], ellipse: ['cx', 'cy', 'rx', 'ry'],
};
const shapes = Object.keys(geometry).join(',') + ',text';
const ignored = 'defs, symbol, mask, clipPath, pattern, foreignObject, [display="none"], [visibility="hidden"]';
const measure = document.createElement('canvas').getContext('2d');

// 逐层使用 SVG 自己已解析的数值矩阵，支持 Graphviz 翻转坐标和 Markmap 的负数 viewBox。
function transform(from, root) {
  let matrix = new DOMMatrix();
  for (let el = from; el && el !== root; el = el.parentElement) {
    const local = el.transform?.baseVal.consolidate()?.matrix;
    if (local) matrix = DOMMatrix.fromMatrix(local).multiply(matrix);
  }
  return `matrix(${[matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].join(' ')})`;
}

function textBox(text, span) {
  const size = parseFloat(span.style.fontSize || span.getAttribute('font-size') || text.style.fontSize ||
    text.getAttribute('font-size')) || 14;
  measure.font = size + 'px sans-serif';
  const width = parseFloat(span.getAttribute('textLength')) || measure.measureText(span.textContent).width;
  const attr = key => parseFloat(span.getAttribute(key) || text.getAttribute(key)) || 0;
  const anchor = span.getAttribute('text-anchor') || text.getAttribute('text-anchor');
  const r = nodes('rect');
  r.setAttribute('x', attr('x') - (anchor === 'middle' ? width / 2 : anchor === 'end' ? width : 0));
  r.setAttribute('y', attr('y') - size * (/central|middle/.test(text.getAttribute('dominant-baseline')) ? 0.5 : 0.85));
  r.setAttribute('width', width);
  r.setAttribute('height', size * 1.15);
  return r;
}

function addGeometry(group, source, root, edge) {
  const parts = source.matches(shapes) ? [source] : source.querySelectorAll(shapes);
  for (const p of parts) {
    if (p.namespaceURI !== SVG || p.closest(ignored)) continue;
    if (p.localName === 'text') {
      const spans = p.querySelectorAll('tspan');
      for (const span of spans.length ? spans : [p]) {
        const r = textBox(p, span);
        r.setAttribute('transform', transform(span, root));
        group.append(r);
      }
    } else {
      const hit = nodes(p.localName);
      for (const attr of geometry[p.localName]) if (p.hasAttribute(attr)) hit.setAttribute(attr, p.getAttribute(attr));
      hit.setAttribute('transform', transform(p, root));
      if (p.localName === 'line' || p.localName === 'polyline' ||
          (edge && p.localName === 'path' && !/z\s*$/i.test(p.getAttribute('d') || ''))) {
        hit.classList.add('chart-hit-line');
      }
      group.append(hit);
    }
  }
}

export function addChartHits(figure, root, kind, data, page) {
  const pageKey = page == null ? '' : hash([...root.querySelectorAll('text')].map(node => norm(node.textContent)).join('\n'));
  if (pageKey) plantPageKeys.set(figure, pageKey);
  const layer = nodes('g');
  layer.classList.add('chart-hits');
  layer.setAttribute('fill', 'transparent');
  layer.setAttribute('stroke', 'transparent');
  layer.setAttribute('aria-hidden', 'true');
  const vb = root.viewBox.baseVal;
  layer.setAttribute('transform', `translate(${-vb.x} ${-vb.y})`);
  const counts = new Map();
  const covered = new Set();
  const legacyCounts = new Map();
  function identifier(counts, role, key) {
    const base = JSON.stringify([role, key]);
    const n = (counts.get(base) || 0) + 1;
    counts.set(base, n);
    return n === 1 ? base : JSON.stringify([role, key, n]);
  }
  function add(source, role, key, text, oldKey = key) {
    if (!key || source.closest(ignored)) return;
    covered.add(source);
    const keyId = identifier(counts, role, key);
    const id = pageKey ? 'page:' + page + ':' + pageKey + ':' + keyId : keyId;
    const oldId = oldKey == null || pageKey ? null : identifier(legacyCounts, role, oldKey);
    const g = nodes('g');
    addGeometry(g, source, root, role === 'edge');
    if (!g.childElementCount) return;
    g.classList.add('chart-hit');
    if (oldId && oldId !== id) legacyIds.set(g, oldId);
    specs.set(g, { type: kind + '-' + role, id, text: text || String(key) });
    layer.append(g);
  }
  if (kind === 'dot') {
    const explicit = new Set(data);
    for (const g of root.querySelectorAll('g.node, g.edge, g.cluster')) {
      const key = norm(g.querySelector(':scope > title')?.textContent);
      const text = label(g);
      const edge = g.classList.contains('edge');
      const oldKey = edge && text ? [key, text] : key;
      add(g, edge ? 'edge' : 'node', edge && explicit.has(g.id) ? { id: g.id } : oldKey, text || key, oldKey);
    }
  } else if (kind === 'markmap') {
    const groups = [...root.querySelectorAll('g[data-node-id]')];
    const titles = new Map(groups.filter(g => g.querySelector('text')).map(g => [g.dataset.nodeId, label(g)]));
    for (const g of groups) add(g, g.querySelector('text') ? 'node' : 'edge', g.dataset.nodeId, titles.get(g.dataset.nodeId));
  } else if (kind === 'echarts') {
    for (const p of root.querySelectorAll('[ecmeta_series_index][ecmeta_data_index]')) {
      if (p.getAttribute('ecmeta_ssr_type') === 'legend') continue;
      const series = data?.[p.getAttribute('ecmeta_series_index')];
      const index = p.getAttribute('ecmeta_data_index');
      const edge = p.getAttribute('ecmeta_ssr_type') === 'edge';
      const item = series?.[edge ? 'edge:' + index : index];
      if (item) add(p, 'data', item.key, item.text, edge ? series[index]?.oldKey ?? null : item.oldKey ?? item.key);
    }
  } else if (kind === 'plantuml') {
    const names = new Map();
    for (const g of root.querySelectorAll('[data-qualified-name]')) {
      names.set(g.getAttribute('data-entity-uid'), g.getAttribute('data-qualified-name'));
    }
    for (const g of root.querySelectorAll('g.entity, g.cluster, g.participant, g.link, g.message, g[id^="elem_"], g[id^="link_"]')) {
      const edge = g.matches('.link, .message, [id^="link_"]');
      const text = label(g);
      const end = k => names.get(g.getAttribute(k)) || g.getAttribute(k) || '';
      const key = edge ? [end('data-entity-1'), end('data-entity-2'), text || g.id] :
        [g.getAttribute('data-qualified-name') || g.id || text, g.matches('.participant-tail') ? 'tail' : ''];
      add(g, edge ? 'edge' : 'node', key, text);
    }
  }
  // 没有语义分组的 SVG（含旧版 PlantUML）、图例和坐标轴仍可按可见文字批注。
  for (const t of root.querySelectorAll('text')) {
    let ancestor = t;
    while (ancestor && !covered.has(ancestor)) ancestor = ancestor.parentElement;
    if (!ancestor) add(t, 'label', norm(t.textContent), norm(t.textContent));
  }
  if (layer.childElementCount) figure.append(layer);
}

// Mermaid 已在主文档内渲染。连线和它的标签、时序参与者的上下两端使用同一锚点。
const mermaidCache = new WeakMap();

function mermaidIndex(svg) {
  let index = mermaidCache.get(svg);
  if (index) return index;
  const targets = new Map(), entries = [];
  const add = (el, role, id, text) => {
    if (!id) return;
    const entry = { el, kind: role, element: { type: 'mermaid-' + role, id, text: norm(text) } };
    entries.push(entry);
    targets.set(el, entry);
    return entry;
  };
  for (const el of svg.querySelectorAll('g.node, [data-et="participant"], g.cluster, .task[id]')) {
    const taskLabel = el.matches('.task[id]') && svg.querySelector(`[id="${CSS.escape(el.id + '-text')}"]`);
    const entry = add(el, 'node', mermaidId(el) || el.id?.replace(/^postil-mm-\d+-/, ''), taskLabel?.textContent || el.textContent || el.getAttribute('data-id'));
    if (taskLabel && entry) targets.set(taskLabel, entry);
  }
  const labels = new Map([...svg.querySelectorAll('.edgeLabel [data-id]')].map(el => [el.dataset.id, el]));
  const transitions = stateTransitions.get(svg);
  const seenTransitions = new Map();
  for (const el of svg.querySelectorAll('[data-edge][data-id]')) {
    const id = el.getAttribute('data-id');
    const tag = labels.get(id);
    const ends = transitions?.get(id);
    let key = id;
    if (ends) {
      const signature = JSON.stringify([...ends, norm(tag?.textContent)]);
      const n = (seenTransitions.get(signature) || 0) + 1;
      seenTransitions.set(signature, n);
      key = JSON.stringify(['transition', ...ends, norm(tag?.textContent), n]);
    }
    const entry = add(el, 'edge', key, tag?.textContent);
    if (ends) entry.legacy = id;
    if (tag && entry) targets.set(tag, entry);
  }
  const participants = new Map(entries.filter(e => e.el.dataset.et === 'participant').map(e => [e.element.id, e]));
  for (const el of svg.querySelectorAll('.actor-bottom[name], [data-et="life-line"]')) {
    const entry = participants.get(el.getAttribute('name') || el.dataset.id);
    if (entry) targets.set(el.matches('.actor-bottom') ? el.parentElement : el, entry);
  }
  const messages = svg.querySelectorAll('.messageText');
  const repeats = new Map();
  const unique = key => {
    const n = (repeats.get(key) || 0) + 1;
    repeats.set(key, n);
    return JSON.stringify([key, n]);
  };
  svg.querySelectorAll('[data-et="message"]').forEach((el, i) => {
    const tag = messages[i], text = norm(tag?.textContent);
    const id = unique(JSON.stringify(['message', el.dataset.from, el.dataset.to, text]));
    const entry = add(el, 'edge', id, text);
    if (tag) targets.set(tag, entry);
  });
  const legend = svg.querySelectorAll('g.legend'), percentages = svg.querySelectorAll('text.slice');
  svg.querySelectorAll('path.pieCircle').forEach((slice, i) => {
    const name = norm(legend[i]?.textContent);
    if (!name) return;
    const entry = add(slice, 'data', name, [name, percentages[i]?.textContent].filter(Boolean).join(' · '));
    targets.set(legend[i], entry);
    if (percentages[i]) targets.set(percentages[i], entry);
  });
  // 其余可见标签以文字为锚点。已经有节点语义的标签沿用整个节点。
  for (const el of svg.querySelectorAll('text')) {
    if (el.closest('defs, symbol, style')) continue;
    let p = el;
    while (p && !targets.has(p)) p = p.parentElement;
    const text = norm(el.textContent);
    if (!p && text) add(el, 'label', unique('label:' + text), text);
  }
  index = { targets, entries };
  mermaidCache.set(svg, index);
  return index;
}

export function diagramAt(block, target) {
  const svg = target.closest('.mermaid-svg > svg');
  if (!svg) return null;
  if (block.dataset.chart) {
    const el = target.closest('.chart-hit');
    const element = specs.get(el);
    return element ? { kind: element.type.split('-')[1], el, block, element } : null;
  }
  const { targets } = mermaidIndex(svg);
  for (let el = target; el && el !== svg; el = el.parentElement) {
    const entry = targets.get(el);
    if (entry) return { ...entry, block };
  }
  return null;
}

export function diagramTargets(block, svg = block.querySelector('.mermaid-svg > svg')) {
  if (!svg) return [];
  if (!block.dataset.chart) return mermaidIndex(svg).entries.map(entry => ({ ...entry, block }));
  return Array.from(svg.querySelectorAll('.chart-hit'), el => diagramAt(block, el)).filter(Boolean);
}

// Older paged IDs have only the ordinal. Single-page IDs have neither prefix.
const plantPage = /^page:(\d+):(?:([0-9a-f]+):)?/;

function plantumlTarget(block, spec, result) {
  const prefix = plantPage.exec(spec.id);
  const key = spec.id.slice(prefix?.[0].length || 0);
  const figures = [...block.querySelectorAll('.mermaid-svg > svg')];
  const onPage = figure => diagramTargets(block, figure).filter(({ element }) => element.type === spec.type);
  const match = candidates => {
    const identified = candidates.filter(({ el, element }) => element.id.replace(plantPage, '') === key ||
      legacyIds.get(el) === key);
    if (identified.length === 1) return identified[0];
    if (identified.length > 1 || !spec.text) return null;
    const labeled = candidates.filter(({ element }) => element.text === spec.text);
    return labeled.length === 1 ? labeled[0] : null;
  };

  let hit;
  if (result.exact) {
    const figure = figures[Number(prefix?.[1] || 1) - 1];
    if (figure && (!prefix?.[2] || plantPageKeys.get(figure) === prefix[2])) hit = match(onPage(figure));
  }
  if (!hit && prefix?.[2]) {
    const same = figures.filter(figure => plantPageKeys.get(figure) === prefix[2]);
    if (same.length === 1) hit = match(onPage(same[0]));
  }
  if (!hit) hit = match(figures.flatMap(onPage));
  if (!hit || (spec.text && hit.element.text !== spec.text)) result.exact = false;
  return hit?.el || null;
}

export function findDiagramTarget(block, spec, result) {
  if (block.dataset.chart === 'plantuml') return plantumlTarget(block, spec, result);
  const svg = block.querySelector('.mermaid-svg > svg');
  if (!svg) return null;
  const entries = block.dataset.chart ? [...svg.querySelectorAll('.chart-hit')].map(el => ({ el, element: specs.get(el), legacy: legacyIds.get(el) })) :
    mermaidIndex(svg).entries;
  const candidates = entries.filter(e => e.element?.type === spec.type);
  let hit = candidates.find(e => e.element.id === spec.id) || candidates.find(e => e.legacy === spec.id);
  // 老状态图的 edge0 等编号仅在图内有效。修改过的图只能通过唯一标签恢复旧转换。
  if (spec.type === 'mermaid-edge' && /^edge\d+$/.test(spec.id) && !result.exact &&
      candidates.some(e => e.el.classList.contains('transition'))) hit = null;
  if (hit && spec.text && hit.element.text !== spec.text) result.exact = false;
  if (!hit && spec.text) {
    const same = candidates.filter(e => e.element.text === spec.text);
    if (same.length === 1) hit = same[0];
  }
  if (!hit) result.exact = false;
  return hit?.el || null;
}
