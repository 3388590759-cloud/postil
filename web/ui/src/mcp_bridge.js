// MCP 进程经由 Rust 主进程发来的同步查询处理（PRD F5-01、F5-02、§8.5）：
// - readerContext：当前打开文档、视图模式、可见行范围、所属标题、选中文本与激活批注
// - commentLocs：阅读视图中实时重新定位的批注位置表（Comments.aiLocs）
// - validateRender：纯内存中调用 Mermaid / KaTeX 解析校验，不改动当前阅读视图 DOM
import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { markdownHeadings } from './render.js';

const MAX_SELECTION_CHARS = 4000;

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

  const headings = markdownHeadings(text);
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

/** 处理 Rust 发来的 postil://mcp-request 事件，并把结果通过 mcp_reply 回传 */
export async function handleMcpRequest(req, { mgr, activeView }) {
  if (!req || !req.id) return;
  let result = {};
  try {
    if (req.kind === 'readerContext') {
      result = buildReaderContext(mgr, activeView());
    } else if (req.kind === 'locate') {
      const t = req.target;
      const deadline = performance.now() + 3500;
      let tab;
      while (!(tab = mgr.byPath(t.path))?.view?.data) {
        if (tab?.view?.error || performance.now() >= deadline) throw Error(uiText("mcp_bridge.document-not-loaded"));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (tab !== mgr.active()) throw Error(uiText("mcp_bridge.target-tag-changed"));
      const v = tab.view;
      if (t.mode) v.setMode(t.mode);
      if (t.line != null) mgr.jumpTo(tab, t.line);
      if (t.heading && !v.jumpToHeading(t.heading)) throw Error(uiText("mcp_bridge.could-not-find-specified-title"));
      if (t.commentId && !await v.jumpToComment(t.commentId)) throw Error(uiText("mcp_bridge.cannot-find-specified-comment"));
      result = { located: true };
    } else if (req.kind === 'commentLocs') {
      const tab = req.path ? mgr.byPath(req.path) : null;
      const v = tab && tab.view;
      if (v && v.data && !v.gated && v.cmts && v.cmts.loaded && !v.dirty) {
        result = { hash: v.data.hash, locs: v.cmts.aiLocs() };
      } else {
        result = {};
      }
    } else if (req.kind === 'validateRender') {
      result = await invoke('render_snapshot', { path: req.path, text: req.text });
    }
  } catch (e) {
    result = { error: String(e) };
  } finally {
    invoke('mcp_reply', { id: req.id, result }).catch(() => {});
  }
}
