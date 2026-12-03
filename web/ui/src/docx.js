// 从已净化的阅读视图提取可编辑的段落和表格。图像使用屏幕渲染器生成，文件由 Rust 打包。
import { t as uiText } from './i18n.js';
import { choose } from './dialog.js';
import { invoke } from './ipc.js';
import { settings, setSettings } from './settings.js';
import { el, esc } from './util.js';
import { documentAnchor } from './render.js';

export async function wordOptions() {
  const prefs = settings.export || {};
  const box = el('div', 'word-options');
  const style = el('select', '', { 'aria-label': uiText("docx.word-style") });
  for (const [value,label] of [['simple',uiText("docx.short")],['formal',uiText("docx.formal")],['custom',uiText("docx.custom-docx-template")]]) {
    style.append(el('option','',{ value, text:label }));
  }
  style.value = ['custom','formal'].includes(prefs.wordStyle) ? prefs.wordStyle : 'simple';
  const pick = el('button','dlg-btn',{type:'button',text:uiText("docx.select-template")});
  const file = el('span','',{text:prefs.wordTemplate || ''});
  let template = prefs.wordTemplate || '';
  const row = el('div');
  row.append(pick,file);
  const sync = () => { row.hidden = style.value !== 'custom'; };
  style.addEventListener('change',sync);
  pick.onclick = async () => {
    const path = await invoke('pick_word_template');
    if (path) { template=path; file.textContent=path; }
  };
  const math = el('input','',{type:'checkbox'});
  math.checked = prefs.wordMath === 'office';
  const label = el('label');
  label.append(math,uiText("docx.prefer-to-editable-office-mathematical-formulae"));
  box.append(style,row,label);
  sync();
  for (;;) {
    const id = await choose({ title:uiText("docx.export-word-document"), kind:'word-export', body:box,
      buttons:[{id:'cancel',label:uiText("ai_cli.cancel")},{id:'save',label:uiText("docx.select-save-location"),primary:true}] });
    if (id !== 'save') return null;
    if (style.value!=='custom' || template) break;
    file.textContent=uiText("docx.please-select-the-docs-template-first");
  }
  const wordMath = math.checked ? 'office' : 'image';
  await setSettings({export:{wordStyle:style.value,wordTemplate:template,wordMath}});
  return { formal:style.value==='formal', template:style.value==='custom'?template:null, math:wordMath };
}

const mathNS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
// 不能无损表达的 MathML 结构交回 KaTeX 高清图，避免产生含义不同的可编辑公式。
function officeMath(math) {
  function convert(n) {
    const kids = [...n.children];
    const at = i => convert(kids[i]);
    const all = () => kids.map(convert).join('');
    switch(n.localName) {
      case 'math': case 'mrow': return all();
      case 'semantics': return at(0);
      case 'mn': case 'mi': case 'mo': case 'mtext':
        if (n.hasAttribute('mathvariant') || n.hasAttribute('stretchy') && n.getAttribute('stretchy')==='true') throw Error();
        return '<m:r><m:t xml:space="preserve">'+esc(n.textContent)+'</m:t></m:r>';
      case 'mfrac':
        if (n.hasAttribute('linethickness')) throw Error();
        return '<m:f><m:num>'+at(0)+'</m:num><m:den>'+at(1)+'</m:den></m:f>';
      case 'msup': return '<m:sSup><m:e>'+at(0)+'</m:e><m:sup>'+at(1)+'</m:sup></m:sSup>';
      case 'msub': return '<m:sSub><m:e>'+at(0)+'</m:e><m:sub>'+at(1)+'</m:sub></m:sSub>';
      case 'msubsup': return '<m:sSubSup><m:e>'+at(0)+'</m:e><m:sub>'+at(1)+'</m:sub><m:sup>'+at(2)+'</m:sup></m:sSubSup>';
      case 'msqrt': return '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>'+all()+'</m:e></m:rad>';
      case 'mroot': return '<m:rad><m:deg>'+at(1)+'</m:deg><m:e>'+at(0)+'</m:e></m:rad>';
      default: throw Error();
    }
  }
  if (!math) return null;
  try { return '<m:oMath xmlns:m="'+mathNS+'">'+convert(math)+'</m:oMath>'; }
  catch { return null; }
}

export async function wordBlocks(content, mathMode, media, welcome = false) {
  const clone = content.cloneNode(true);
  const live = new WeakMap();
  const originals = content.querySelectorAll('*');
  clone.querySelectorAll('*').forEach((n,i)=>live.set(n,originals[i]));
  clone.querySelectorAll('button,script,style,.chart-hits,.cmt-ins,.doc-gate,.code-head,.ln,.footnote-backref,details.front-matter,[hidden]').forEach(n=>n.remove());
  if (welcome) clone.querySelectorAll('.welcome-actions').forEach(n=>n.remove());
  // visibility 可由后代重新设为 visible；先处理子节点，再保留真正显示的后代。
  for (const n of [...clone.querySelectorAll('*')].reverse()) {
    const style=getComputedStyle(live.get(n));
    if (style.display==='none' || style.opacity==='0' || style.contentVisibility==='hidden') {
      n.remove();
    } else if (style.visibility==='hidden' || style.visibility==='collapse') {
      while (n.firstElementChild) n.before(n.firstElementChild);
      n.remove();
    }
  }
  const headings = new Map([...clone.querySelectorAll('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]')]
    .map((n,i) => [n,i+1]));
  function linkTarget(href) {
    if (!href.startsWith('#')) return href;
    let id = href.slice(1);
    try { id = decodeURIComponent(id); } catch { return null; }
    const bookmark = headings.get(documentAnchor(clone,id));
    return bookmark ? '#PostilHeading' + bookmark : null;
  }
  let listId = 0;
  const para = (runs,style='Normal') => ({type:'paragraph',style,runs});
  const text = (s,props={}) => ({type:'text',text:s,...props});
  async function inline(n, props={}) {
    if (n.nodeType === Node.TEXT_NODE) return [text(n.data.replace(/\s*[\r\n]+\s*/g,' '),props)];
    if (n.nodeType !== Node.ELEMENT_NODE) return [];
    if (n.matches('.math-inline,.katex-display,.katex,.math-block')) {
      const real = live.get(n);
      const k = real.matches('.katex') ? real : real.querySelector('.katex');
      if (!k) return [text(real.dataset.tex || real.textContent,props)];
      if (mathMode==='office') {
        const math=officeMath(k.querySelector('math'));
        if (math) return [{type:'math',xml:math}];
      }
      return [await media.math(k)];
    }
    if (n.tagName==='IMG' || n.localName==='svg') {
      const run = n.localName==='svg' ? await media.chart(live.get(n)) : await media.image(live.get(n));
      return [{...run,link:props.link}];
    }
    if (n.tagName==='BR') return [text('\n',props)];
    if (n.matches('input[type=checkbox]')) return [text(n.checked?'☑ ':'☐ ',props)];
    if (n.matches('strong,b,th')) props={...props,bold:true};
    if (n.matches('em,i')) props={...props,italic:true};
    if (n.matches('del,s')) props={...props,strike:true};
    if (n.matches('mark')) props={...props,highlight:true};
    if (n.matches('sup,sub')) props={...props,vertical:n.tagName==='SUP'?'superscript':'subscript'};
    if (n.matches('code')) props={...props,code:true};
    if (n.matches('a[href]')) props={...props,link:linkTarget(n.getAttribute('href'))};
    const runs=[];
    for (const child of n.childNodes) runs.push(...await inline(child,props));
    return runs;
  }

  async function tableRows(table,props) {
    const rows=[];
    let section, pending;
    for (const tr of table.rows) {
      if (section!==tr.parentElement) {
        section=tr.parentElement;
        pending=new Map();
      }
      const cells=[];
      let column=0;
      function continuations() {
        while (pending.has(column)) {
          const cell=pending.get(column);
          cells.push({span:cell.span,merge:'continue',blocks:[]});
          if (--cell.remaining===0) pending.delete(column);
          column+=cell.span;
        }
      }
      for (const td of tr.cells) {
        continuations();
        const span=td.colSpan;
        const available=section.rows.length-tr.sectionRowIndex;
        const height=Math.min(td.rowSpan || available,available);
        const blocks=await flow(td,null,{...props,bold:td.tagName==='TH'||props.bold});
        cells.push({span,merge:height>1?'restart':null,blocks});
        if (height>1) pending.set(column,{span,remaining:height-1});
        column+=span;
      }
      // 短行仍要补出其右侧从上一行延续的合并格。
      for (const start of [...pending.keys()].sort((a,b)=>a-b)) {
        if (start<column) continue;
        while (column<start) { cells.push({span:1,blocks:[]}); column++; }
        continuations();
      }
      rows.push(cells);
    }
    return rows;
  }

  async function flow(parent,parentList=null,props={}) {
    const blocks=[];
    let pending=[];
    function flush() {
      if (pending.some(r=>r.type!=='text'||r.text.trim())) blocks.push(para(pending));
      pending=[];
    }
    for (const n of parent.childNodes) {
      if (n.nodeType!==Node.ELEMENT_NODE) { pending.push(...await inline(n,props)); continue; }
      if (n.matches('pre,.code-block')) {
        flush(); blocks.push(para([text((n.querySelector('pre')||n).textContent)],'Code'));
      } else if (n.matches('.mermaid-block')) {
        flush();
        const pages=live.get(n).querySelectorAll(':scope > .mermaid-svg > svg');
        if (pages.length) {
          for (const svg of pages) blocks.push({...para([await media.chart(svg)]),center:true});
        } else blocks.push(para([text(live.get(n).querySelector(':scope > .mermaid-src')?.textContent || n.textContent)],'Code'));
      } else if (n.matches('table')) {
        flush();
        blocks.push({type:'table',header:!!n.tHead,rows:await tableRows(n,props)});
      } else if (n.matches('ol,ul')) {
        flush();
        const level=Math.min((parentList?.level ?? -1)+1,8);
        const spec={ordered:n.tagName==='OL',start:n.tagName==='OL'?n.start:1};
        const existing=parentList?.levels[level];
        const share=parentList && !parentList.used &&
          (!existing || existing.ordered===spec.ordered && existing.start===spec.start);
        const levels=share ? parentList.levels : (parentList?.levels.slice(0,level) || []);
        levels[level]=spec;
        const list={id:share?parentList.id:++listId,level,levels};
        if (parentList) parentList.used=true;
        for (const li of n.children) {
          if (li.tagName!=='LI') continue;
          const group=await flow(li,{...list,used:false},props);
          if (group[0]?.type!=='paragraph'||group[0].list) group.unshift(para([]));
          Object.assign(group[0],{list,style:'ListParagraph'});
          blocks.push(...group);
        }
      } else if (n.matches('h1,h2,h3,h4,h5,h6,p,summary,.math-block')) {
        flush(); blocks.push({...para(await inline(n,props),n.matches('h1,h2,h3,h4,h5,h6')?'Heading'+n.tagName[1]:'Normal'),bookmark:headings.get(n),center:n.matches('.math-block')});
      } else if (n.matches('div,section,article,blockquote,details,aside,nav,figure,header,footer,main,.wiki-note')) {
        flush(); blocks.push(...await flow(n,parentList,props));
      } else { pending.push(...await inline(n,props)); }
    }
    flush();
    return blocks;
  }
  return flow(clone);
}
