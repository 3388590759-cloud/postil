import { t as uiText } from './i18n.js';
import { ensureMermaid, diagnoseMermaid } from './mermaid.js';
import { parseMarkdown, isMathFence, inlineMathInput, slugify } from './render.js';

// 从阅读器的同一棵 token 树提取可见公式和图，沿用插件解析出的语法边界。
export function documentAnchors(tokens) {
  const ids = new Set();
  const template = document.createElement('template');
  function collectHtml(html) {
    if (!/\b(?:id|name)\s*=/i.test(html)) return;
    template.innerHTML = html;
    for (const node of template.content.querySelectorAll('[id],[name]')) {
      for (const value of [node.id, node.getAttribute('name')]) {
        if (value) { ids.add(value); ids.add(slugify(value)); }
      }
    }
  }
  const headings = [];
  for (const [i, t] of tokens.entries()) {
    if (t.attrGet('id')) ids.add(t.attrGet('id'));
    if (t.type === 'heading_open') {
      while (headings.length && headings.at(-1).tag >= t.tag) headings.pop();
      const label = (tokens[i + 1]?.children || []).filter(c => c.type === 'text' || c.type === 'code_inline').map(c => c.content).join('');
      const names = [...new Set([t.attrGet('id'), slugify(label)])].filter(Boolean);
      const paths = [...names];
      for (const parent of headings.at(-1)?.paths || []) {
        for (const name of names) paths.push(parent + '#' + name);
      }
      for (const path of paths) ids.add(path);
      headings.push({ tag: t.tag, paths });
    }
    if (t.type === 'html_block') collectHtml(t.content);
    if (t.type === 'inline') {
      for (const child of t.children) if (child.type === 'html_inline') collectHtml(child.content);
    }
  }
  return [...ids];
}

function renderInputs(path, text, issues) {
  let anchors = [];
  const diagrams = [], maths = [], literalRanges = [], wikiRefs = [];
  const structure = { headings: [], links: [], footnotes: [], commentTails: [] };
  function htmlLinks(html, line) {
    if (!/<(?:a|img)\b/i.test(html)) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = html.replace(/<(a|img)\b|\n/gi, (m, tag) => {
      if (!tag) { line++; return m; }
      return '<' + tag + ' data-postil-validate-line="' + line + '"';
    });
    for (const n of tpl.content.querySelectorAll('a[href], img[src]')) {
      const image = n.tagName === 'IMG';
      structure.links.push({ image, target:n.getAttribute(image?'src':'href'), line:Number(n.dataset.postilValidateLine) });
    }
  }
  if (/\.(mmd|mermaid)$/i.test(path)) {
    diagrams.push({ line: 1, code: text.replace(/\r\n?/g, '\n') });
  } else if (/\.ya?ml$/i.test(path)) {
    try {
      window.PostilV.loadYamlDocuments(text);
    } catch (error) {
      issues.push({ type: 'syntax', line: error.linePos?.[0]?.line ?? 1, message: error.message });
    }
  } else if (/\.(md|markdown|mdown|mkd|mkdn|mdx)$/i.test(path)) {
    const lines = text.split(/\r\n?|\n/);
    const tokens = parseMarkdown(text);
    anchors = documentAnchors(tokens);
    let row = 0;
    for (const t of tokens) {
      if (t.type === 'tr_open') row = t.map?.[0] ?? 0;
      let line = (t.map?.[0] ?? row) + 1;
      if (t.type === 'heading_open') structure.headings.push([line, Number(t.tag.slice(1))]);
      if (t.type === 'footnote_open' && t.meta.label) structure.footnotes.push(t.meta.label);
      if (t.type === 'html_block') {
        htmlLinks(t.content,line);
        if (t.map && /^\s*<pre(?:\s|>)/i.test(t.content)) literalRanges.push(t.map);
        // markdown-it 将行首注释闭合符后的 Markdown 一并放进 HTML 块，保留这段可见文字的静态检查。
        if (t.content.trimStart().startsWith('<!--') && t.map) {
          const endLine = t.map[1];
          if (/-->.*\S/.test(lines[endLine-1] || '')) structure.commentTails.push(endLine);
        }
      }
      if (t.type === 'fence') {
        const bodyLines = (t.content.match(/\n/g) || []).length + Number(!!t.content && !t.content.endsWith('\n'));
        if (t.map[1] - t.map[0] < bodyLines + 2) {
          issues.push({ type: 'syntax', line, message: uiText("export.i-don-t-think-so") + line + uiText("validation.the-code-fence-from-the-beginning-of") });
        }
        literalRanges.push(t.map);
        const lang = t.info.trim().split(/\s+/)[0].toLowerCase();
        if (lang === 'mermaid') diagrams.push({ line: line + 1, code: t.content });
        else if (isMathFence(lang, t.content)) maths.push({ line: line + 1, tex: t.content, display: true });
      } else if (t.type === 'code_block') {
        literalRanges.push(t.map);
      } else if (t.type === 'math_block') {
        const opening = lines[line - 1];
        const start = opening.indexOf('$$');
        const firstBody = opening.slice(start + 2).trim();
        const sameLine = t.map[1] === line;
        const end = t.map[1] - 1;
        const closed = sameLine ? firstBody.endsWith('$$') : !!lines[end]?.includes('$$');
        if (!closed) {
          issues.push({ type: 'katex', line, message: uiText("export.i-don-t-think-so") + line + uiText("validation.line-starts-a-block-mathematical-formula-not") });
        }
        // 插件在遇到列表外正文或 EOF 时，也会把该行计入未闭合公式的 map。
        literalRanges.push([line - 1, closed ? t.map[1] : Math.max(line, end)]);
        maths.push({ line: firstBody ? line : line + 1, tex: t.content, display: true });
      } else if (t.type === 'inline') {
        for (const child of t.children || []) {
          const ref = child.attrGet('data-wiki-embed') ?? child.attrGet('data-wiki-link');
          if (ref) wikiRefs.push({ target: ref, line });
          else if (child.type === 'link_open' || child.type === 'image') {
            const image = child.type === 'image';
            const target = child.attrGet(image?'src':'href');
            const sourceLine = image ? child.attrGet('data-src-line') : child.meta?.sourceLine;
            if (target) structure.links.push({image,target,line:sourceLine==null?line:Number(sourceLine)+1});
          } else if (child.type === 'html_inline') htmlLinks(child.content,(child.meta?.sourceLine ?? line-1)+1);
          if (child.type === 'math_inline' || child.type === 'math_block') {
            const input = child.type === 'math_inline' ? inlineMathInput(child.content) : { tex: child.content, display: true };
            maths.push({ line: (child.meta?.sourceLine ?? line - 1) + 1, ...input });
          }
          if (child.type === 'softbreak' || child.type === 'hardbreak') line++;
          else line += (child.content.match(/\n/g) || []).length;
        }
      }
    }
  }
  return { diagrams, maths, literalRanges, anchors, wikiRefs, structure };
}

export async function validateRenderInMemory(path, text) {
  const issues = [];
  const { diagrams: mmBlocks, maths, literalRanges, anchors, wikiRefs, structure } = renderInputs(path, text, issues);
  if (mmBlocks.length) {
    try {
      const mm = await ensureMermaid();
      for (const blk of mmBlocks) {
        const issue = await diagnoseMermaid(mm, blk.code);
        if (issue) {
          issues.push({ type: 'mermaid', line: blk.line + issue.offset, message: issue.message,
            autoFixable: issue.fixed != null, fixSuggestion: issue.fixed });
        } else {
          const container = document.createElement('div');
          document.body.append(container);
          try {
            await mm.render('postil-check', blk.code, container);
          } catch (err) {
            const detail = String(err?.message || err);
            const badDate = /^Invalid date:\s*(.+)$/i.exec(detail)?.[1]?.trim();
            const row = badDate ? blk.code.split('\n').findIndex(s => s.includes(badDate)) : -1;
            issues.push({ type: 'mermaid', line: blk.line + Math.max(0, row), message: uiText("validation.mermaid-charting-failed") + detail });
          } finally {
            container.remove();
          }
        }
      }
    } catch (e) {
      return { checked: false, issues: [], error: String(e) };
    }
  }

  const katex = window.PostilV && window.PostilV.katex;
  if (maths.length && !katex) return { checked: false, issues, error: uiText("validation.unable-to-load-katex-library") };
  if (katex) {
    for (const m of maths) {
      try {
        katex.renderToString(m.tex, { displayMode: m.display, throwOnError: true, strict: 'ignore' });
      } catch (err) {
        const msg = String((err && err.message) || err || uiText("validation.formula-syntax-error")).replace(/^KaTeX parse error:\s*/i, '');
        issues.push({
          type: 'katex',
          line: m.line + (m.tex.slice(0, err?.position ?? 0).match(/\n/g) || []).length,
          message: uiText("validation.katex-formula-error-1", msg),
          autoFixable: false,
          fixSuggestion: null,
        });
      }
    }
  }
  return { checked: true, issues, literalRanges, anchors, wikiRefs, structure };
}
