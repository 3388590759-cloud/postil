const invoke = window.__TAURI__.core.invoke;
let report;
try {
  const { validateRenderInMemory, documentAnchors } = await import('./validation.js');
  const { path, text, anchorDocs } = await invoke('render_input');
  if (anchorDocs) {
    const { parseMarkdown } = await import('./render.js');
    report = { checked: true, issues: [], anchorSets: anchorDocs.map(doc => documentAnchors(parseMarkdown(doc))) };
  } else {
    report = await validateRenderInMemory(path, text);
  }
} catch (e) {
  report = { checked: false, issues: [], error: String(e) };
}
await invoke('render_done', { report });
