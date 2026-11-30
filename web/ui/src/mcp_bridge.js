// MCP 进程经由 Rust 主进程发来的同步查询处理（PRD F5-01、F5-02、§8.5）：
// - readerContext：当前打开文档、视图模式、可见行范围、所属标题、选中文本与激活批注
// - commentLocs：阅读视图中实时重新定位的批注位置表（Comments.aiLocs）
// - validateRender：纯内存中调用 Mermaid / KaTeX 解析校验，不改动当前阅读视图 DOM
import { invoke } from './ipc.js';
import { ensureMermaid } from './mermaid.js';

const MAX_SELECTION_CHARS = 4000;

/** 收集源码中的全部 ATX 标题：[{ level, text, line }]（line 为 1 基） */
function extractHeadings(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  if (lines[0] && lines[0].trim() === '---') {
    for (let j = 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === '---' || t === '...') { i = j + 1; break; }
    }
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
      continue;
    }
    const m = /^(#{1,6})[ \t]+(.+?)\s*$/.exec(t);
    if (m) {
      const raw = m[2].replace(/[ \t]+#+$/, '').trim();
      out.push({ level: m[1].length, text: raw, line: i + 1 });
    }
  }
  return out;
}

/** 计算当前焦点窗口的阅读器上下文（供 MCP get_reader_context 返回） */
export function buildReaderContext(mgr, v) {
  const workspace = mgr.workspace || null;
  if (!v || !v.data) {
    return {
      running: true,
      open: false,
      path: null,
      mode: null,
      dirty: false,
      workspace,
      viewport: null,
      heading: null,
      visibleHeadings: [],
      selection: null,
      activeCommentId: null,
    };
  }
  const text = v.text();
  const totalLines = (text.match(/\n/g) || []).length + 1;
  const mode = v.tab.mode || 'read';

  let startLine = 1;
  let endLine = totalLines;
  if (mode === 'source' && v.editor) {
    startLine = Math.max(1, Math.min(totalLines, Math.floor(v.editor.topLine()) + 1));
    endLine = Math.max(startLine, Math.min(totalLines, Math.ceil(v.editor.bottomLine()) + 1));
  } else if (!v.gated && v.read.clientHeight > 0) {
    startLine = Math.max(1, Math.min(totalLines, Math.floor(v.map.yToLine(v.read.scrollTop + 2)) + 1));
    endLine = Math.max(startLine, Math.min(totalLines, Math.ceil(v.map.yToLine(v.read.scrollTop + v.read.clientHeight - 2)) + 1));
  } else {
    startLine = Math.max(1, Math.min(totalLines, Math.floor(v.tab.line || 0) + 1));
    endLine = Math.min(totalLines, startLine + 40);
  }

  // 选区：源码编辑器优先（源码模式，或分屏下编辑器有非空选区），否则读取阅读视图 DOM 选区
  let selection = null;
  if (v.editor && (mode === 'source' || (mode === 'split' && v.editor.cursor().selected > 0))) {
    const sel = v.editor.view.state.selection.main;
    if (sel.to > sel.from) {
      const doc = v.editor.doc;
      const sl = doc.lineAt(sel.from).number;
      const eln = doc.lineAt(Math.max(sel.from, sel.to - 1)).number;
      const raw = doc.sliceString(sel.from, Math.min(sel.to, sel.from + MAX_SELECTION_CHARS));
      selection = { text: raw, startLine: sl, endLine: eln, source: 'editor' };
    }
  }
  if (!selection && mode !== 'source' && !v.gated) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const range = sel.getRangeAt(0);
      if (v.content.contains(range.commonAncestorContainer)) {
        const raw = sel.toString();
        if (raw.trim()) {
          const lineOfNode = (node, end = false) => {
            const elNode = node.nodeType === 1 ? node : node.parentElement;
            const blk = elNode && elNode.closest ? elNode.closest('[data-line]') : null;
            if (!blk || !v.content.contains(blk)) return null;
            const a = Number(blk.getAttribute('data-line'));
            const b = Number(blk.getAttribute('data-line-end'));
            if (end && Number.isFinite(b) && b > a) return b;
            return Number.isFinite(a) ? a + 1 : null;
          };
          const sl = lineOfNode(range.startContainer, false) ?? startLine;
          const eln = Math.max(sl, lineOfNode(range.endContainer, true) ?? sl);
          selection = {
            text: raw.length > MAX_SELECTION_CHARS ? raw.slice(0, MAX_SELECTION_CHARS) : raw,
            startLine: sl,
            endLine: eln,
            source: 'read',
          };
        }
      }
    }
  }

  // 当前章节：优先取选区所在章节；否则取视口顶部略下方（+40px，避免跳到标题保留 12px 顶距时落到上一节）所属标题
  const headingRefLine = selection
    ? selection.startLine
    : mode !== 'source' && !v.gated && v.read.clientHeight > 0
      ? Math.max(startLine, Math.min(endLine, Math.floor(v.map.yToLine(v.read.scrollTop + 40)) + 1))
      : startLine;

  const headings = extractHeadings(text);
  let heading = null;
  const visibleHeadings = [];
  for (const h of headings) {
    if (h.line <= headingRefLine) heading = h.text;
    if (h.line >= startLine && h.line <= endLine) visibleHeadings.push(h);
  }
  if (!heading && visibleHeadings.length) heading = visibleHeadings[0].text;

  return {
    running: true,
    open: true,
    path: v.tab.path,
    mode,
    dirty: !!v.dirty,
    workspace,
    viewport: { startLine, endLine },
    heading,
    visibleHeadings,
    selection,
    activeCommentId: v.cmts ? v.cmts.active : null,
  };
}

// ---------------------------------------------------------------------------
// 纯内存 Mermaid / KaTeX 渲染校验（MCP validate_document，不修改阅读视图 DOM）

/** 从文档正文提取所有 Mermaid 块（与 Rust validate.rs 的行号一致） */
function extractMermaidBlocks(path, text) {
  const lf = String(text || '').replace(/\r\n?/g, '\n');
  if (/\.(mmd|mermaid)$/i.test(String(path || ''))) {
    return lf.trim() ? [{ line: 1, code: lf }] : [];
  }
  const lines = lf.split('\n');
  const out = [];
  let inBlock = false;
  let fenceCh = '';
  let fenceLen = 0;
  let startLine = 0;
  let buf = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trimStart();
    if (!inBlock) {
      const m = /^(`{3,}|~{3,})\s*(.*)$/.exec(t);
      if (m) {
        const lang = m[2].trim().split(/\s+/)[0].toLowerCase();
        fenceCh = m[1][0];
        fenceLen = m[1].length;
        if (lang === 'mermaid') {
          inBlock = true;
          startLine = i + 1;
          buf = [];
        } else {
          // 跳过其他语言代码围栏
          for (i = i + 1; i < lines.length; i++) {
            const close = lines[i].trimStart();
            if (close.startsWith(fenceCh.repeat(fenceLen)) && close.slice(fenceLen).trim() === '') break;
          }
        }
      }
    } else if (t.startsWith(fenceCh.repeat(fenceLen)) && t.slice(fenceLen).trim() === '') {
      out.push({ line: startLine, code: buf.join('\n') });
      inBlock = false;
    } else {
      buf.push(line);
    }
  }
  return out;
}

/** 保守的 Mermaid 自动修复（仅修复高置信度语法问题，修复后必须通过 mermaid.parse 验证才返回） */
function tryAutofixMermaid(code) {
  let changed = false;
  const lines = code.split('\n');
  const fixedLines = lines.map((line) => {
    let cur = line;
    // 1. 全角箭头或常见错写箭头
    const arrowFixed = cur.replace(/——>/g, '-->').replace(/—>/g, '-->').replace(/-->\s*>/g, '-->');
    if (arrowFixed !== cur) { cur = arrowFixed; changed = true; }
    // 2. flowchart/graph 缺少方向
    if (/^\s*flowchart\s*$/.test(cur)) { cur = cur.replace(/flowchart\s*$/, 'flowchart TD'); changed = true; }
    // 3. 节点方括号标签中未加引号的特殊字符（括号、斜杠、冒号、分号等）
    cur = cur.replace(/\b([A-Za-z_][\w-]*)\[([^\[\]"\n]+)\]/g, (full, id, label) => {
      if (/[()（）/:;<>]/.test(label)) {
        changed = true;
        return `${id}["${label.trim()}"]`;
      }
      return full;
    });
    return cur;
  });
  return changed ? fixedLines.join('\n') : null;
}

/** 提取 Markdown 中的块级 $$...$$ 与行内 $...$ 公式（跳过代码块和行内代码） */
function extractMathExpressions(path, text) {
  if (!/\.(md|markdown|mdown|mkd|mkdn|mdx)$/i.test(String(path || ''))) return [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  if (lines[0] && lines[0].trim() === '---') {
    for (let j = 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === '---' || t === '...') { i = j + 1; break; }
    }
  }
  let fence = null;
  let inBlockMath = false;
  let mathStart = 0;
  let mathBuf = [];

  for (; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (fence) {
      if (t.startsWith(fence) && t.replace(new RegExp(`^${fence[0]}+`), '').trim() === '') fence = null;
      continue;
    }
    if (!inBlockMath) {
      const fm = /^(`{3,}|~{3,})/.exec(raw.trimStart());
      if (fm) { fence = fm[1]; continue; }
    }
    if (inBlockMath) {
      if (t === '$$') {
        out.push({ line: mathStart, display: true, tex: mathBuf.join('\n') });
        inBlockMath = false;
      } else if (t.endsWith('$$') && !t.endsWith('\\$$')) {
        mathBuf.push(raw.slice(0, raw.lastIndexOf('$$')));
        out.push({ line: mathStart, display: true, tex: mathBuf.join('\n') });
        inBlockMath = false;
      } else {
        mathBuf.push(raw);
      }
      continue;
    }
    // 单行块级 $$...$$
    if (t.startsWith('$$')) {
      if (t.length > 4 && t.endsWith('$$') && !t.endsWith('\\$$')) {
        out.push({ line: i + 1, display: true, tex: t.slice(2, -2).trim() });
      } else {
        inBlockMath = true;
        mathStart = i + 1;
        const rest = t.slice(2).trim();
        mathBuf = rest ? [rest] : [];
      }
      continue;
    }
    // 行内 $...$（跳过反引号代码片段）
    let idx = 0;
    while (idx < raw.length) {
      const ch = raw[idx];
      if (ch === '\\') { idx += 2; continue; }
      if (ch === '`') {
        let ticks = 1;
        while (idx + ticks < raw.length && raw[idx + ticks] === '`') ticks++;
        const close = raw.indexOf('`'.repeat(ticks), idx + ticks);
        idx = close >= 0 ? close + ticks : raw.length;
        continue;
      }
      if (ch === '$' && raw[idx + 1] !== '$') {
        const nextCh = raw[idx + 1];
        if (!nextCh || /\s/.test(nextCh)) { idx++; continue; }
        let end = idx + 1;
        while (end < raw.length) {
          if (raw[end] === '\\') { end += 2; continue; }
          if (raw[end] === '$' && raw[end + 1] !== '$' && !/\s/.test(raw[end - 1])) break;
          end++;
        }
        if (end < raw.length && raw[end] === '$') {
          const tex = raw.slice(idx + 1, end);
          // 排除货币金额：$100 ... $200（开头纯数字且紧接非公式词时避免误报）
          if (tex.trim() && !/^\d+(?:[.,]\d+)?\s/.test(tex)) {
            out.push({ line: i + 1, display: false, tex });
          }
          idx = end + 1;
          continue;
        }
      }
      idx++;
    }
  }
  return out;
}

async function validateRenderInMemory(path, text) {
  const issues = [];
  const mmBlocks = extractMermaidBlocks(path, text);
  if (mmBlocks.length) {
    try {
      const mm = await ensureMermaid();
      for (const blk of mmBlocks) {
        if (!blk.code.trim()) continue;
        try {
          await mm.parse(blk.code);
        } catch (err) {
          const msg = String((err && (err.message || err.str)) || err || 'Mermaid 语法错误').trim().split('\n')[0];
          let autoFixable = false;
          let fixSuggestion = null;
          const candidate = tryAutofixMermaid(blk.code);
          if (candidate) {
            try {
              await mm.parse(candidate);
              autoFixable = true;
              fixSuggestion = candidate;
            } catch { /* 自动修复未能通过真实解析，保持不可自动修复 */ }
          }
          issues.push({
            type: 'mermaid',
            line: blk.line,
            message: `Mermaid 语法错误：${msg}`,
            autoFixable,
            fixSuggestion,
          });
        }
      }
    } catch (e) {
      return { checked: false, issues: [], error: String(e) };
    }
  }

  const katex = window.PostilV && window.PostilV.katex;
  if (katex) {
    const maths = extractMathExpressions(path, text);
    for (const m of maths) {
      try {
        katex.renderToString(m.tex, { displayMode: m.display, throwOnError: true });
      } catch (err) {
        const msg = String((err && err.message) || err || '公式语法错误').replace(/^KaTeX parse error:\s*/i, '');
        issues.push({
          type: 'katex',
          line: m.line,
          message: `KaTeX 公式错误：${msg}`,
          autoFixable: false,
          fixSuggestion: null,
        });
      }
    }
  }
  return { checked: true, issues };
}

/** 处理 Rust 发来的 postil://mcp-request 事件，并把结果通过 mcp_reply 回传 */
export async function handleMcpRequest(req, { mgr, activeView }) {
  if (!req || !req.id) return;
  let result = {};
  try {
    if (req.kind === 'readerContext') {
      result = buildReaderContext(mgr, activeView());
    } else if (req.kind === 'commentLocs') {
      const tab = req.path ? mgr.byPath(req.path) : null;
      const v = tab && tab.view;
      if (v && v.data && !v.gated && v.cmts && v.cmts.loaded) {
        result = v.cmts.aiLocs();
      } else {
        result = {};
      }
    } else if (req.kind === 'validateRender') {
      result = await validateRenderInMemory(req.path, req.text);
    }
  } catch (e) {
    result = { error: String(e) };
  } finally {
    invoke('mcp_reply', { id: req.id, result }).catch(() => {});
  }
}
