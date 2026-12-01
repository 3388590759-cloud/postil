import { invoke } from './ipc.js';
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
  content.replaceChildren(renderDocument(doc.text,{...doc,baseDir:dirname(doc.path),fragment:true}));
  await populateWiki({tab:{path:doc.path},content,text:()=>doc.text,renderSeq:1,
    hooks:{workspace:()=>null,watchEmbeds:async()=>{}}},1,true);
  await renderMermaidBlocks([...content.querySelectorAll('.mermaid-block')],'postil','light',true);
  const blocks=await buildWordBlocks(content,math);
  await invoke('word_done',{blocks});
} catch(e) {
  await invoke('word_done',{error:e.message || String(e)});
}
