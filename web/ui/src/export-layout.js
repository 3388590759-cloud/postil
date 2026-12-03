import { t as uiText } from './i18n.js';
import { choose } from './dialog.js';
import { settings, setSettings } from './settings.js';
import { el } from './util.js';

export const PRODUCT_CREDIT = 'Made with Postil';

const defaults = {
  pdfCover: false, pdfToc: false, pdfHeader: '{title}', get pdfFooter() { return uiText("export-layout.default-page-number"); },
  pdfLogo: '', pdfLogoPosition: 'header', watermark: '', imageSegmentHeight: 8000, attribution: true,
};

export function layoutSettings() {
  const prefs = { ...defaults, ...settings.export };
  prefs.pdfFooter ??= defaults.pdfFooter;
  return prefs;
}

export async function layoutOptions(kind, { settingsOnly = false } = {}) {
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
  let includeComments;
  let automaticFooter = settings.export?.pdfFooter == null;
  if (kind === 'pdf') {
    field('pdfCover', uiText("export-layout.generate-cover-reading-title-author-and-date"), 'checkbox');
    field('pdfToc', uiText("export-layout.generate-a-clickable-directory-page"), 'checkbox');
    field('pdfHeader', uiText("export-layout.header"), 'text', { maxlength: 100 });
    const footer = field('pdfFooter', uiText("export-layout.footer-and-page-number-format"), 'text', { maxlength: 100 });
    const resetFooter = el('button', 'dlg-btn', { type: 'button', text: uiText('export-layout.default-footer') });
    resetFooter.disabled = automaticFooter;
    footer.oninput = () => {
      automaticFooter = false;
      resetFooter.disabled = false;
    };
    resetFooter.onclick = () => {
      automaticFooter = true;
      footer.value = defaults.pdfFooter;
      footer.focus();
      resetFooter.disabled = true;
    };
    box.append(resetFooter);
    box.append(el('div', 'dlg-detail', { text: uiText("export-layout.title-title-page-current-page-pages-total") }));

    const file = el('input', '', {
      type: 'file', accept: 'image/png,image/jpeg,image/webp', 'aria-label': uiText("export-layout.choose-logo"),
    });
    const logoRow = el('div', 'export-logo');
    const preview = el('img', '', { alt: uiText("export-layout.logo-preview") });
    const clear = el('button', 'dlg-btn', { type: 'button', text: uiText("export-layout.remove-logo") });
    logoPosition = el('select', '', { 'aria-label': uiText("export-layout.logo-location") });
    for (const [value, text] of [['header', uiText("export-layout.right-header")], ['footer', uiText("export-layout.right-of-footer")]]) {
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
    if (!settingsOnly) {
      includeComments = el('input', '', { type: 'checkbox' });
      const row = el('label', 'export-check');
      row.append(includeComments, uiText('export-layout.include-comments'));
      box.append(row);
    }
  } else {
    field('imageSegmentHeight', uiText("export-layout.maximum-height-per-segment-output-pixels-600"), 'number', { min: 600, max: 16000, step: 1 });
  }
  field('watermark', uiText("export-layout.text-watermark-screw-off"), 'text', { maxlength: 60, placeholder: uiText("export-layout.for-example-internal-information") });
  field('attribution', uiText("export-layout.show-made-with-postil"), 'checkbox');
  const error = el('div', 'dlg-err', { role: 'alert' });
  box.append(error);

  for (;;) {
    const answer = await choose({
      title: kind === 'pdf' ? uiText("export-layout.pdf-export-settings") : uiText("export-layout.long-image-export-settings"),
      kind: kind === 'pdf' ? 'pdf-export' : 'image-export',
      body: box, wide: true,
      buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") },
        { id: 'save', label: settingsOnly ? uiText("ai_cli.save") : uiText("docx.select-save-location"), primary: true }],
    });
    if (answer !== 'save') return null;
    await logoTask;
    const height = fields.imageSegmentHeight;
    if (logoError || (height && (!height.value || !height.validity.valid))) {
      error.textContent = logoError || uiText("export-layout.please-enter-an-integer-number-between-600");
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
      if (automaticFooter) patch.pdfFooter = null;
    }
    await setSettings({ export: patch });
    return { ...layoutSettings(), includeComments: !!includeComments?.checked };
  }
}

async function prepareLogo(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error(uiText("export-layout.select-png-jpeg-or-webp-logo-within"));
  }
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error(uiText("export-layout.logo-unreadable")); });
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
    const toc = el('nav', 'pdf-toc', { 'aria-label': uiText("export-layout.outline") });
    toc.append(el('div', 'pdf-toc-title', { text: uiText("export-layout.outline") }));
    const minLevel = headings.reduce((min, h) => Math.min(min, Number(h.tagName[1])), 6);
    for (const h of headings) {
      const label = headingText(h) || uiText("export-layout.untitled-text");
      const anchor = el('span', 'pdf-toc-anchor', { id: 'pdf-toc-' + crypto.randomUUID(), 'aria-hidden': 'true' });
      printNodes.push(anchor);
      h.prepend(anchor);
      const row = el('div', 'pdf-toc-row');
      row.style.paddingInlineStart = `${(Number(h.tagName[1]) - minLevel) * 5}mm`;
      row.append(el('a', '', { href: '#' + anchor.id, text: label }));
      toc.append(row);
    }
    if (!headings.length) toc.append(el('div', 'pdf-toc-empty', { text: uiText("export-layout.the-document-does-not-have-a-list") }));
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
    if (prefs.attribution) part.append(el('span', 'export-image-attribution', { text: PRODUCT_CREDIT }));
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
