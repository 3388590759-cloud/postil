import { invoke, fileSrc } from './ipc.js';
import { dirname } from './util.js';
import { settings } from './settings.js';
import { renderDocument } from './render.js';
import { populateWiki } from './wiki.js';
import { renderMermaidBlocks } from './mermaid.js';
import { buildWordBlocks } from './export.js';

try {
  const { doc, math, plantuml } = await invoke('word_input');
  settings.plantuml=plantuml;
  const content=document.querySelector('.content');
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
  await renderMermaidBlocks([...content.querySelectorAll('.mermaid-block')],'postil','light',true);
  const blocks=await buildWordBlocks(content,math);
  await invoke('word_done',{blocks});
} catch(e) {
  await invoke('word_done',{error:e.message || String(e)});
}
