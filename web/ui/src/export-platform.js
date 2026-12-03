// 将阅读视图转换为外部编辑器可粘贴的标准块。只处理导出副本。
import { t as uiText } from './i18n.js';
import { appendPngFallback } from './export-svg.js';

export const platformNames = { get wechat() { return uiText("export-platform.we-believe-in-the-public-domain"); }, get feishu() { return uiText("export-platform.flying-book"); }, get dingtalk() { return uiText("export-platform.nail"); }, notion: 'Notion' };
const tableCell = 'td,th';
const tableRows = 'tr,thead,tbody,tfoot';

export function preparePaste(box, live) {
  box.querySelectorAll('button,script,style,details.front-matter,.cmt-ins,.chart-hits,[hidden]').forEach(n => n.remove());
  for (const n of [...box.querySelectorAll('[data-rid]')].reverse()) {
    const original = live(n);
    const css = original && getComputedStyle(original);
    if (!css) continue;
    if (css.display === 'none') n.remove();
    else if (css.opacity === '0' || css.contentVisibility === 'hidden') {
      // 仍参与排版的单元格要留下占位，包括原有的跨行、跨列属性。
      if (n.matches(tableCell)) n.replaceChildren();
      else if (n.matches(tableRows)) n.querySelectorAll(tableCell).forEach(cell => cell.replaceChildren());
      else n.remove();
    } else if (css.visibility === 'hidden' || css.visibility === 'collapse') {
      // 子元素可以显式恢复 visible；隐藏容器自己的文本不会进入剪贴板。
      const children = Array.from(n.children);
      if (n.matches(tableCell + ',' + tableRows)) n.replaceChildren(...children);
      else n.replaceWith(...children);
    }
  }
  for (const input of box.querySelectorAll('input')) {
    input.replaceWith(input.type === 'checkbox' ? (input.checked ? '☑ ' : '☐ ') : '');
  }
}

function integerAttribute(node, name) {
  const value = node.getAttribute(name);
  return value !== null && /^\s*[+-]?\d+\s*$/.test(value) ? node[name] : null;
}

export function preserveListStarts(box, live) {
  for (const copy of box.querySelectorAll('ol')) {
    const list = live(copy);
    const first = Array.from(copy.children).find(n => n.matches('li'));
    const selected = first && live(first);
    if (!list || !selected) continue;
    const items = Array.from(list.children).filter(n => n.matches('li') && getComputedStyle(n).display !== 'none');
    const step = list.reversed ? -1 : 1;
    let number = integerAttribute(list, 'start') ?? (list.reversed ? items.length : 1);
    for (const item of items) {
      number = integerAttribute(item, 'value') ?? number;
      if (item === selected) {
        copy.start = number;
        break;
      }
      number += step;
    }
  }
}

function retag(node, name) {
  const replacement = document.createElement(name);
  replacement.style.cssText = node.style.cssText;
  replacement.append(...Array.from(node.childNodes));
  node.replaceWith(replacement);
  return replacement;
}

// 外部编辑器可能丢掉 details、自定义容器或 class。标题和正文先变成普通段落或引用。
export function finishPaste(box, profile) {
  for (const n of box.querySelectorAll('.callout-title,summary')) {
    const p = retag(n, 'p');
    const b = document.createElement('strong');
    b.append(...Array.from(p.childNodes));
    p.append(b);
  }
  box.querySelectorAll('details').forEach(n => n.replaceWith(...Array.from(n.childNodes)));
  box.querySelectorAll('.callout').forEach(n => retag(n, profile === 'wechat' ? 'section' : 'blockquote'));
  for (const pre of box.querySelectorAll('pre')) {
    const code = pre.querySelector('code') || document.createElement('code');
    if (!pre.contains(code)) { code.append(...Array.from(pre.childNodes)); pre.append(code); }
    const lang = [...code.classList].find(c => /^language-[\w+-]+$/.test(c));
    code.className = lang || '';
    if (profile === 'notion' || profile === 'feishu') {
      // 单一文本节点保留源码缩进与空行，避免被块编辑器拆成多个富文本片段。
      code.textContent = code.textContent;
    }
    pre.style.whiteSpace = 'pre-wrap';
    code.style.whiteSpace = 'pre-wrap';
  }
  for (const img of box.querySelectorAll('img')) {
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
  }
  for (const cell of box.querySelectorAll('td,th')) {
    if (profile === 'wechat') {
      cell.style.whiteSpace = 'normal';
      cell.style.overflowWrap = 'anywhere';
    }
    if ((profile === 'feishu' || profile === 'dingtalk') && !cell.querySelector('p,table,ul,ol,blockquote,pre,div')) {
      const p = document.createElement('p');
      p.style.margin = '0';
      p.append(...Array.from(cell.childNodes));
      cell.append(p);
    }
  }
  if (profile === 'wechat') {
    for (const table of box.querySelectorAll('table')) {
      table.style.width = '100%';
      table.style.tableLayout = 'fixed';
    }
  }
  // 复制到外部时只带正文属性，过滤 WebView 资源地址、控件和原文件元数据。
  const tags = new Set('p section div span h1 h2 h3 h4 h5 h6 strong b em i u del s mark sub sup small kbd br hr a img ul ol li pre code table caption thead tbody tfoot tr th td blockquote dl dt dd'.split(' '));
  if (profile === 'figure') { tags.add('colgroup'); tags.add('col'); }
  for (const n of [...box.querySelectorAll('*')].reverse()) {
    if (!tags.has(n.localName)) { n.replaceWith(...Array.from(n.childNodes)); continue; }
    for (const a of Array.from(n.attributes)) {
      if (a.name === 'style' || n.matches('a') && a.name === 'href' ||
          n.matches('img') && ['src','alt','width','height','data-postil-math'].includes(a.name) ||
          n.matches('td,th') && ['colspan','rowspan'].includes(a.name) ||
          n.matches('colgroup,col') && a.name === 'span' ||
          n.matches('ol,li') && ['start','value','reversed','type'].includes(a.name) ||
          n.matches('pre > code') && a.name === 'class') continue;
      n.removeAttribute(a.name);
    }
    if (profile === 'notion' && !n.matches('img')) n.removeAttribute('style');
  }
}

// 按表格的逻辑列排 TSV。合并格只在左上格写值，横向、纵向占位输出空字段。
export function tableTsv(table) {
  const lines = [];
  let section, occupied;
  for (const row of table.rows) {
    if (section !== row.parentElement) { section = row.parentElement; occupied = []; }
    const fields = [];
    let col = 0;
    for (const cell of row.cells) {
      while (occupied[col] > row.sectionRowIndex) col++;
      const value = cell.innerText;
      fields[col] = /["\t\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
      const until = row.sectionRowIndex + (cell.rowSpan || section.rows.length);
      for (let i = 0; i < cell.colSpan; i++) occupied[col++] = until;
    }
    lines.push(fields);
    fields.length = Math.max(fields.length, col, occupied.length);
  }
  const width = lines.reduce((w, fields) => Math.max(w, fields.length), 0);
  return lines.map(fields => { fields.length = width; return fields.join('\t'); }).join('\r\n');
}

// 用浏览器已排版的 XHTML 表格保留折行、合并格、字体和图片。
// 不支持 foreignObject 的 SVG 阅读器使用 switch 内嵌的同版 PNG。
export async function tableFigure(table, rasterize, withFallback) {
  const ns = 'http://www.w3.org/2000/svg';
  const bounds = table.getBoundingClientRect();
  const w = Math.ceil(bounds.width), h = Math.ceil(bounds.height);
  if (!w || !h) throw new Error(uiText("export-platform.table-has-no-exportable-contents"));
  table.style.margin = '0';
  table.style.width = w + 'px';
  const root = document.createElementNS(ns, 'svg');
  root.setAttribute('width', w); root.setAttribute('height', h);
  root.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const background = document.createElementNS(ns, 'rect');
  background.setAttribute('width','100%'); background.setAttribute('height','100%');
  background.setAttribute('fill','white'); root.append(background);
  const group = document.createElementNS(ns, 'switch');
  const object = document.createElementNS(ns, 'foreignObject');
  object.setAttribute('width', w); object.setAttribute('height', h);
  object.append(table.cloneNode(true));
  group.append(object); root.append(group);
  const serialize = () => new XMLSerializer().serializeToString(root);
  const figure = { xml: serialize(), w, h };
  if (withFallback) {
    await appendPngFallback(group, object, figure, rasterize);
    figure.xml = serialize();
  }
  return figure;
}
