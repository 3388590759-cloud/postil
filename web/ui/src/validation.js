import { ensureMermaid, diagnoseMermaid } from './mermaid.js';
import { parseMarkdown, isMathFence } from './render.js';

// 从阅读器的同一棵 token 树提取可见公式和图，沿用插件解析出的语法边界。
function renderInputs(path, text) {
  const diagrams = [], maths = [], literalRanges = [];
  if (/\.(mmd|mermaid)$/i.test(path)) {
    diagrams.push({ line: 1, code: text.replace(/\r\n?/g, '\n') });
  } else if (/\.(md|markdown|mdown|mkd|mkdn|mdx)$/i.test(path)) {
    const lines = text.split(/\r\n?|\n/);
    for (const t of parseMarkdown(text)) {
      let line = (t.map?.[0] ?? 0) + 1;
      if (t.type === 'fence') {
        // 静态链接/脚注规则也要跳过列表、引用内部的代码示例。
        literalRanges.push([line, Math.min(t.map[1], line + (t.content.match(/\n/g) || []).length)]);
        const lang = t.info.trim().split(/\s+/)[0].toLowerCase();
        if (lang === 'mermaid') diagrams.push({ line: line + 1, code: t.content });
        else if (isMathFence(lang, t.content)) maths.push({ line: line + 1, tex: t.content, display: true });
      } else if (t.type === 'code_block') {
        literalRanges.push(t.map);
      } else if (t.type === 'math_block') {
        const separateDelimiter = /^\s*(?:>\s*)*\$\$\s*$/.test(lines[line - 1]);
        maths.push({ line: separateDelimiter ? line + 1 : line, tex: t.content, display: true });
      } else if (t.type === 'inline') {
        for (const child of t.children || []) {
          if (child.type === 'math_inline' || child.type === 'math_block') {
            maths.push({ line: (child.meta?.sourceLine ?? line - 1) + 1, tex: child.content, display: child.type === 'math_block' });
          }
          if (child.type === 'softbreak' || child.type === 'hardbreak') line++;
          else line += (child.content.match(/\n/g) || []).length;
        }
      }
    }
  }
  return { diagrams, maths, literalRanges };
}

export async function validateRenderInMemory(path, text) {
  const issues = [];
  const { diagrams: mmBlocks, maths, literalRanges } = renderInputs(path, text);
  if (mmBlocks.length) {
    try {
      const mm = await ensureMermaid();
      for (const blk of mmBlocks) {
        const issue = await diagnoseMermaid(mm, blk.code);
        if (issue) issues.push({
          type: 'mermaid', line: blk.line + issue.offset, message: issue.message,
          autoFixable: issue.fixed != null, fixSuggestion: issue.fixed,
        });
      }
    } catch (e) {
      return { checked: false, issues: [], error: String(e) };
    }
  }

  const katex = window.PostilV && window.PostilV.katex;
  if (maths.length && !katex) return { checked: false, issues, error: '无法加载 KaTeX 库' };
  if (katex) {
    for (const m of maths) {
      try {
        katex.renderToString(m.tex, { displayMode: m.display, throwOnError: true, strict: 'ignore' });
      } catch (err) {
        const msg = String((err && err.message) || err || '公式语法错误').replace(/^KaTeX parse error:\s*/i, '');
        issues.push({
          type: 'katex',
          line: m.line + (m.tex.slice(0, err?.position ?? 0).match(/\n/g) || []).length,
          message: `KaTeX 公式错误：${msg}`,
          autoFixable: false,
          fixSuggestion: null,
        });
      }
    }
  }
  return { checked: true, issues, literalRanges };
}
