import { invoke, fileSrc } from './ipc.js';
import { dirname, el } from './util.js';
import { settings } from './settings.js';
import { setLanguage } from './i18n.js';
import { forceScheme } from './appearance.js';
import { renderDocument } from './render.js';
import { populateWiki } from './wiki.js';
import { renderMermaidBlocks } from './mermaid.js';
import { buildWordBlocks, exportSnapshot } from './export.js';

async function prepareDocumentShell(content) {
  const stylesheet = el('link', '', { rel: 'stylesheet', href: 'themes/app.css' });
  const ready = new Promise((resolve, reject) => {
    stylesheet.onload = resolve;
    stylesheet.onerror = () => reject(new Error('无法载入导出排版样式'));
  });
  document.head.append(stylesheet);
  const main = el('main', '', { id: 'main' });
  const views = el('div', '', { id: 'views' });
  const doc = el('section', 'doc active export-target', { 'data-mode': 'read' });
  const read = el('div', 'pane pane-read');
  content.replaceWith(main);
  read.append(content);
  doc.append(read);
  views.append(doc);
  main.append(views);
  forceScheme('light');
  document.documentElement.classList.add('export-prepare');
  await ready;
}

try {
  const { doc, format, output, math, settings: config, language } = await invoke('word_input');
  Object.assign(settings, config);
  setLanguage(language);
  const content=document.querySelector('.content');
  if (format !== 'docx') await prepareDocumentShell(content);
  const fragment=renderDocument(doc.text,{...doc,baseDir:dirname(doc.path),fragment:true});
  const prefix=fileSrc('');
  const paths=new Set();
  for (const img of fragment.querySelectorAll('img[src]')) {
    const src=img.getAttribute('src');
    if (src.startsWith(prefix)) {
      try { paths.add(decodeURIComponent(src.slice(prefix.length).split(/[?#]/)[0])); } catch { /* 无效的图片路径 */ }
    }
  }
  if (paths.size) await invoke('word_images',{paths:[...paths]});
  content.replaceChildren(fragment);
  await populateWiki({tab:{path:doc.path},content,text:()=>doc.text,renderSeq:1,
    hooks:{workspace:()=>null,watchEmbeds:async()=>{}}},1,true);
  const theme = document.documentElement.dataset.theme;
  await renderMermaidBlocks([...content.querySelectorAll('.mermaid-block')],theme,'light',true);
  if (format === 'docx') {
    const blocks=await buildWordBlocks(content,math);
    await invoke('word_done',{blocks});
  } else {
    const path = await exportSnapshot(content, doc.path, output, format);
    await invoke('word_done',{output:path});
  }
} catch(e) {
  await invoke('word_done',{error:e.message || String(e)});
}
