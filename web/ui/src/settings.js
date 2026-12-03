// 设置（数据目录里的 settings.json，由 Rust 读写；0.5 只有编辑器、批注、跟随和外观的几项，从菜单修改）。
// 任何窗口改了设置，Rust 通知所有窗口（postil://settings），各窗口在这里更新并通知订阅者
import { invoke } from './ipc.js';
import { setLanguage } from './i18n.js';

export const settings = {
  general: { language: 'system', startup: 'restore', updateCheck: 'automatic', updateGitHubLogin: false, updateGitHubCliPath: '', updateGiteeMirror: '' },
  plantuml: { mode: 'off', jar: '', server: '', approvedServer: '' },
  editor: { wordWrap: true, autoSave: 'off', autoSaveDelay: 1000, formatToolbar: false, vim: false, imageDirectory: './assets', indentSize: 2, indentStyle: 'spaces' },
  comments: { storage: 'sidecar', author: '', promptTemplate: '', defaultPriority: '' },
  follow: { autoReload: true, newFile: 'notify', jumpToFirst: false, snapshotCount: 50, snapshotDays: 30, discovery: 'workspace', highlight: true },
  // 外观（F12，appearance.js）
  appearance: {
    theme: 'postil', scheme: 'system', contentWidth: 860, freezeFirstColumn: false,
    customCss: '', bodyFont: '', headingFont: '', codeFont: '',
    documentScale: 100, uiScale: 100,
  },
  // AI 与 MCP（F5-03、F5-04）
  ai: { agentNames: {}, promptMcpHint: 'auto', confirmCli: 'remembered' },
  keys: { preset: 'postil', bindings: {} },
  privacy: { remoteImages: true, externalLinks: 'direct' },
  advanced: { devtools: false },
};

const subs = new Set();

/** 订阅设置变化；返回取消订阅的函数 */
export function onSettings(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

function applySettings(v) {
  if (!v || typeof v !== 'object') return;
  // v 是主进程的完整有效快照。外部删除自定义项时也要同步删除。
  for (const k of Object.keys(settings)) if (!Object.hasOwn(v, k)) delete settings[k];
  for (const [k, val] of Object.entries(v)) Object.defineProperty(settings, k, { value: val, writable: true, enumerable: true, configurable: true });
  setLanguage(settings.general.language);
  for (const fn of subs) {
    try { fn(settings); } catch (e) { console.error(e); }
  }
}

let latestRead = 0;

/** 广播与写入回执可交错到达。回读最新提交的设置，过时的读取不能覆盖新快照。 */
export async function refreshSettings() {
  const id = ++latestRead;
  const v = await invoke('get_settings');
  if (id === latestRead) applySettings(v);
  return v;
}

/** 修改设置（深度合并），写进 settings.json 并通知所有窗口 */
export async function setSettings(patch, expectTemplate = null) {
  await invoke('set_settings', { patch, expectTemplate });
  return refreshSettings();
}
