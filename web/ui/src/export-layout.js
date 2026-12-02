import { choose } from './dialog.js';
import { settings, setSettings } from './settings.js';
import { el } from './util.js';

const defaults = {
  pdfCover: false, pdfToc: false, pdfHeader: '{title}', pdfFooter: '第 {page} / {pages} 页',
  pdfLogo: '', pdfLogoPosition: 'header', watermark: '', imageSegmentHeight: 8000, attribution: true,
};

export function layoutSettings() {
  return { ...defaults, ...settings.export };
}

export async function layoutOptions(kind) {
  const prefs = layoutSettings();
  const box = el('div', 'export-options');
  const fields = {};
  const field = (key, label, type, attrs = {}) => {
    const input = el('input', type === 'checkbox' ? '' : 'dlg-input', { type, ...attrs });
    fields[key] = input;
    const row = el('label', type === 'checkbox' ? 'export-check' : 'export-field');
    if (type === 'checkbox') {
      input.checked = prefs[key];
      row.append(input, label);
    } else {
      input.value = prefs[key];
      row.append(el('span', '', { text: label }), input);
    }
    box.append(row);
    return input;
  };
  let logo = prefs.pdfLogo;
  let logoPosition;
  let logoTask;
  let logoError = '';
  if (kind === 'pdf') {
    field('pdfCover', '生成封面（读取文档的标题、作者和日期）', 'checkbox');
    field('pdfToc', '生成可点击的目录页', 'checkbox');
    field('pdfHeader', '页眉', 'text', { maxlength: 100 });
    field('pdfFooter', '页脚和页码格式', 'text', { maxlength: 100 });
    box.append(el('div', 'dlg-detail', { text: '{title} 标题 · {page} 当前页 · {pages} 总页数。留空可隐藏对应文字。' }));

    const file = el('input', '', {
      type: 'file', accept: 'image/png,image/jpeg,image/webp', 'aria-label': '选择 Logo',
    });
    const logoRow = el('div', 'export-logo');
    const preview = el('img', '', { alt: 'Logo 预览' });
    const clear = el('button', 'dlg-btn', { type: 'button', text: '移除 Logo' });
    logoPosition = el('select', '', { 'aria-label': 'Logo 位置' });
    for (const [value, text] of [['header', '页眉右侧'], ['footer', '页脚右侧']]) {
      logoPosition.append(el('option', '', { value, text }));
    }
    logoPosition.value = prefs.pdfLogoPosition;
    const showLogo = () => {
      if (logo) preview.src = logo;
      else preview.removeAttribute('src');
      preview.hidden = !logo;
    };
    file.onchange = () => {
      const selected = file.files[0];
      if (!selected) return;
      logoTask = Promise.resolve(logoTask).then(async () => {
        logoError = '';
        try {
          logo = await prepareLogo(selected);
          showLogo();
        } catch (e) {
          logoError = String(e.message || e);
        }
      });
    };
    clear.onclick = () => {
      logoTask = Promise.resolve(logoTask).then(() => {
        logo = '';
        logoError = '';
        file.value = '';
        showLogo();
      });
    };
    logoRow.append(file, logoPosition, clear, preview);
    box.append(logoRow);
    showLogo();
  } else {
    field('imageSegmentHeight', '每段最大高度（输出像素，600–16000）', 'number', { min: 600, max: 16000, step: 1 });
  }
  field('watermark', '文字水印（留空关闭）', 'text', { maxlength: 60, placeholder: '例如：内部资料' });
  field('attribution', '显示 Made with Postil', 'checkbox');
  const error = el('div', 'dlg-err', { role: 'alert' });
  box.append(error);

  for (;;) {
    const answer = await choose({
      title: kind === 'pdf' ? 'PDF 导出设置' : '长图导出设置',
      kind: kind === 'pdf' ? 'pdf-export' : 'image-export',
      body: box, wide: true,
      buttons: [{ id: 'cancel', label: '取消' }, { id: 'save', label: '选择保存位置…', primary: true }],
    });
    if (answer !== 'save') return null;
    await logoTask;
    const height = fields.imageSegmentHeight;
    if (logoError || (height && (!height.value || !height.validity.valid))) {
      error.textContent = logoError || '请输入 600 到 16000 之间的整数。';
      continue;
    }
    const patch = {};
    for (const [key, input] of Object.entries(fields)) {
      patch[key] = input.type === 'checkbox' ? input.checked
        : input.type === 'number' ? input.valueAsNumber : input.value.trim();
    }
    if (logoPosition) {
      patch.pdfLogo = logo;
      patch.pdfLogoPosition = logoPosition.value;
    }
    await setSettings({ export: patch });
    return layoutSettings();
  }
}

async function prepareLogo(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error('请选择 5 MB 以内的 PNG、JPEG 或 WebP Logo。');
  }
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('无法读取 Logo 图片。'); });
  try {
    const canvas = el('canvas');
    canvas.width = 216;
    canvas.height = 44;
    const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, canvas.width - width, (canvas.height - height) / 2, width, height);
    return canvas.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}

export function coverMetadata(content) {
  const yaml = content.querySelector(':scope > details.front-matter > pre')?.textContent;
  if (!yaml) return {};
  try {
    const { loadYaml, yamlSchema } = window.PostilV;
    const data = loadYaml(yaml, { schema: yamlSchema });
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const values = (value) => {
      const items = Array.isArray(value) ? value : [value];
      return items.filter((item) => typeof item === 'string' || typeof item === 'number')
        .map((item) => String(item).trim()).filter(Boolean);
    };
    return {
      title: values(data.title)[0] || '',
      author: values(data.author ?? data.authors).join('、'),
      date: values(data.date)[0] || '',
    };
  } catch {
    return {};
  }
}

export function pdfFrontPages(content, prefs, title, meta, headingText, printNodes) {
  const pages = [];
  if (prefs.pdfCover) {
    const cover = el('section', 'pdf-cover');
    const block = el('div', 'pdf-cover-text');
    block.append(el('div', 'pdf-cover-title', { text: title }));
    if (meta.author) block.append(el('div', 'pdf-cover-author', { text: meta.author }));
    if (meta.date) block.append(el('div', 'pdf-cover-date', { text: meta.date }));
    cover.append(block);
    pages.push(cover);
  }
  if (prefs.pdfToc) {
    const headings = [...content.children].filter((h) => /^H[1-6]$/.test(h.tagName) && h.id);
    if (headings.length > 1 && headings[0].tagName === 'H1'
        && headings.slice(1).every((h) => h.tagName !== 'H1')) headings.shift();
    const toc = el('nav', 'pdf-toc', { 'aria-label': '目录' });
    toc.append(el('div', 'pdf-toc-title', { text: '目录' }));
    const minLevel = headings.reduce((min, h) => Math.min(min, Number(h.tagName[1])), 6);
    for (const h of headings) {
      const label = headingText(h) || '（无标题文字）';
      const anchor = el('span', 'pdf-toc-anchor', { id: 'pdf-toc-' + crypto.randomUUID(), 'aria-hidden': 'true' });
      printNodes.push(anchor);
      h.prepend(anchor);
      const row = el('div', 'pdf-toc-row');
      row.style.paddingInlineStart = `${(Number(h.tagName[1]) - minLevel) * 5}mm`;
      row.append(el('a', '', { href: '#' + anchor.id, text: label }));
      toc.append(row);
    }
    if (!headings.length) toc.append(el('div', 'pdf-toc-empty', { text: '文档没有可列出的标题。' }));
    pages.push(toc);
  }
  if (prefs.watermark) {
    const mark = el('div', 'pdf-watermark', { 'aria-hidden': 'true' });
    mark.append(el('span', '', { text: prefs.watermark }));
    pages.push(mark);
  }
  printNodes.push(...pages);
  content.before(...pages);
}

export function imageSegments(rect, children, scrollY, maxPixels) {
  // 每段按默认 2 倍输出估算。优先整章，其次完整块，超长单块才在限高处分割。
  const limit = Math.floor(maxPixels / 2);
  if (rect.height <= limit) return [rect];
  const end = rect.y + rect.height;
  const headings = [];
  const blocks = [];
  let followsHeading = false;
  for (const child of children) {
    const bounds = child.getBoundingClientRect();
    const top = Math.floor(bounds.top + scrollY);
    if (!bounds.height || top >= end) continue;
    const isHeading = /^H[1-6]$/.test(child.tagName);
    // 标题与紧随的正文同段，避免超高块之前产生只含标题的小图。
    if (top > rect.y && !followsHeading) {
      blocks.push(top);
      if (isHeading) headings.push(top);
    }
    followsHeading = isHeading;
  }
  headings.sort((a, b) => a - b);
  blocks.sort((a, b) => a - b);
  let heading = 0;
  let block = 0;
  const segments = [];
  for (let y = rect.y; y < end;) {
    const cap = end - y <= limit ? end : Math.min(y + limit, end - 64);
    while (headings[heading] <= cap) heading++;
    while (blocks[block] <= cap) block++;
    const candidates = [headings[heading - 1], blocks[block - 1]];
    const cut = cap === end ? end : candidates.find((top) => top >= y + 64) ?? cap;
    segments.push({ ...rect, y, height: cut - y });
    y = cut;
  }
  return segments;
}

export function imageMarks(rects, prefs) {
  if (!prefs.watermark && !prefs.attribution) return null;
  const layer = el('div', 'export-image-marks', { 'aria-hidden': 'true' });
  for (const { x, y, width, height } of rects) {
    const part = el('div', 'export-image-mark-part');
    Object.assign(part.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
    if (prefs.watermark) part.append(el('span', 'export-image-watermark', { text: prefs.watermark }));
    if (prefs.attribution) part.append(el('span', 'export-image-attribution', { text: 'Made with Postil' }));
    layer.append(part);
  }
  document.body.append(layer);
  if (!prefs.watermark) return layer;
  for (const part of layer.children) {
    const mark = part.firstElementChild;
    const availableHeight = Math.max(1, part.clientHeight - 12);
    const bounds = mark.getBoundingClientRect();
    if (bounds.height <= availableHeight && bounds.width <= part.clientWidth - 12) continue;
    mark.classList.add('compact');
    const height = mark.getBoundingClientRect().height;
    if (height > availableHeight) mark.style.scale = String(availableHeight / height);
  }
  return layer;
}
