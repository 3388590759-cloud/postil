// 单图文件使用静态 SVG。阅读器里的外部引擎结果继续以隔离图片显示。
import { t as uiText } from './i18n.js';
const SVG = 'http://www.w3.org/2000/svg';
const XLINK = 'http://www.w3.org/1999/xlink';
const XHTML = 'http://www.w3.org/1999/xhtml';
const VECTOR_IMAGE_PREFIX = 'data:image/svg+xml;charset=utf-8,';
const paintAttributes = 'fill stroke filter clip-path mask marker marker-start marker-mid marker-end cursor'.split(' ');
const presentation = new Set([
  ...paintAttributes, 'background-color', 'color', 'display', 'visibility', 'opacity',
  'fill-opacity', 'fill-rule', 'stroke-opacity', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'clip-rule', 'stop-color', 'stop-opacity',
  'font-family', 'font-size', 'font-style', 'font-weight', 'text-anchor', 'text-decoration',
  'dominant-baseline', 'alignment-baseline', 'letter-spacing', 'paint-order', 'vector-effect', 'white-space',
]);

function readSvg(xml) {
  const root = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG) throw new Error(uiText("export-svg.chart-does-not-return-valid-svg"));
  return root;
}

function staticPaint(value) {
  return !value.includes('\\') && (!/\burl\s*\(/i.test(value) ||
    /^url\(\s*(?:"#[\w.:-]+"|'#[\w.:-]+'|#[\w.:-]+)\s*\)$/i.test(value.trim()));
}

export function stripSvgMetadata(root) {
  root.querySelectorAll('metadata').forEach(node => node.remove());
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_PROCESSING_INSTRUCTION);
  const remove = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) remove.push(node);
  remove.forEach(node => node.remove());
}

export function standaloneChart(figure, kind) {
  const uri = figure.querySelector(':scope > image')?.getAttribute('href');
  if (!uri?.startsWith(VECTOR_IMAGE_PREFIX)) throw new Error(uiText("export-svg.chart-does-not-have-a-vector-content"));
  const root = readSvg(decodeURIComponent(uri.slice(VECTOR_IMAGE_PREFIX.length)));
  stripSvgMetadata(root);
  const palette = new Map();
  if (kind === 'markmap') {
    for (const style of root.querySelectorAll('style')) {
      for (const [, name, color] of style.textContent.matchAll(/(--mm-[\w-]+)\s*:\s*([^;{}]+)/g)) {
        if (CSS.supports('color', color) && !color.includes('var(')) palette.set(name, color.trim());
      }
    }
  }

  // 解析后仍留在离线 XML 树内。保留静态图元与图内引用，去掉脚本、网络引用和源码元数据。
  window.PostilV.DOMPurify.sanitize(root, {
    IN_PLACE: true, USE_PROFILES: { svg: true, svgFilters: true }, ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['style', 'metadata', 'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set'],
    FORBID_ATTR: ['xml:base', 'target'],
    ADD_ATTR: ['dominant-baseline', 'alignment-baseline', 'lengthAdjust', 'textLength', 'xml:space'],
  });
  for (const node of [root, ...root.querySelectorAll('*')]) {
    for (const attr of Array.from(node.attributes)) {
      if (attr.localName === 'href') {
        const raster = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(attr.value);
        const inDocument = /^#[\w.:-]+$/.test(attr.value);
        if (node.localName === 'image' || node.localName === 'feImage') {
          if (!raster) node.removeAttributeNode(attr);
          else node.setAttributeNS(XLINK, 'xlink:href', attr.value);
        } else if (node.localName === 'a' || !inDocument) {
          node.removeAttributeNode(attr);
        }
      } else if (paintAttributes.includes(attr.localName) && !staticPaint(attr.value)) {
        node.removeAttributeNode(attr);
      }
    }
    for (const prop of Array.from(node.style)) {
      const value = node.style.getPropertyValue(prop).replace(/var\(\s*(--mm-[\w-]+)\s*\)/g, (_, name) => palette.get(name) || '');
      if (presentation.has(prop) && value && staticPaint(value)) node.style.setProperty(prop, value, node.style.getPropertyPriority(prop));
      else node.style.removeProperty(prop);
    }
    if (!node.style.length) node.removeAttribute('style');
  }

  const { width: w, height: h } = figure.viewBox.baseVal;
  root.setAttribute('width', w);
  root.setAttribute('height', h);
  return { xml: new XMLSerializer().serializeToString(root), w, h };
}

export async function appendPngFallback(group, drawing, figure, rasterize) {
  const image = document.createElementNS(SVG, 'image');
  image.setAttribute('width', figure.w);
  image.setAttribute('height', figure.h);
  image.setAttributeNS(XLINK, 'xlink:href', await rasterize(figure));
  drawing.setAttribute('requiredExtensions', XHTML);
  group.append(image);
}

export async function withDiagramFallback(figure, rasterize) {
  const root = document.createElementNS(SVG, 'svg');
  root.setAttribute('width', figure.w);
  root.setAttribute('height', figure.h);
  root.setAttribute('viewBox', `0 0 ${figure.w} ${figure.h}`);
  const group = document.createElementNS(SVG, 'switch');
  const drawing = document.createElementNS(SVG, 'g');
  drawing.append(readSvg(figure.xml));
  group.append(drawing);
  root.append(group);
  await appendPngFallback(group, drawing, figure, rasterize);
  return { ...figure, xml: new XMLSerializer().serializeToString(root) };
}

