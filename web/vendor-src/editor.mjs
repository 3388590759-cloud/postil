// Postil 源码编辑器（CodeMirror 6）打包入口：tools/fetch-vendor.mjs 用 esbuild 打成 ES 模块
// web/ui/vendor/cm/editor.js（按需加载，代码分割）。代码块里各语言的解析器由 @codemirror/language-data
// 按需加载，各自是一个分块文件，用到哪种语言才读哪个。
// 只导出 web/ui/src/editor.js 用到的接口
export { EditorState, EditorSelection, Compartment, StateEffect, StateField, ChangeSet, Text, Transaction, Prec, RangeSet } from '@codemirror/state';
export {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  highlightSpecialChars, scrollPastEnd, Decoration, ViewPlugin, rectangularSelection, crosshairCursor, gutter, GutterMarker,
} from '@codemirror/view';
export {
  history, defaultKeymap, historyKeymap, undo, redo, selectAll, undoDepth, redoDepth,
  moveLineUp, moveLineDown, copyLineUp, copyLineDown, addCursorAbove, addCursorBelow, insertBlankLine,
  selectLine, selectParentSyntax, indentLess, indentMore, indentSelection, deleteLine, cursorMatchingBracket,
  toggleComment, toggleBlockComment, toggleTabFocusMode, insertNewlineAndIndent, undoSelection, redoSelection,
} from '@codemirror/commands';
export {
  bracketMatching, syntaxHighlighting, HighlightStyle, indentOnInput, LanguageDescription, indentUnit, syntaxTree,
} from '@codemirror/language';
export {
  search, SearchQuery, setSearchQuery, getSearchQuery, findNext, findPrevious, replaceNext, replaceAll,
  openSearchPanel, closeSearchPanel, searchPanelOpen, selectMatches, selectNextOccurrence,
} from '@codemirror/search';
export { markdown, markdownLanguage, insertNewlineContinueMarkup, deleteMarkupBackward } from '@codemirror/lang-markdown';
export { json } from '@codemirror/lang-json';
export { yaml, yamlFrontmatter } from '@codemirror/lang-yaml';
export { languages } from '@codemirror/language-data';
export { tags } from '@lezer/highlight';
export { vim, Vim } from '@replit/codemirror-vim';
export { markdownAction, indentList } from './editor-actions.mjs';
