const invoke = window.__TAURI__.core.invoke;
let report;
try {
  const { validateRenderInMemory } = await import('./validation.js');
  const { path, text } = await invoke('render_input');
  report = await validateRenderInMemory(path, text);
} catch (e) {
  report = { checked: false, issues: [], error: String(e) };
}
await invoke('render_done', { report });
