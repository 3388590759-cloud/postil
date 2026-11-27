// 外观（F12）：主题、明暗、正文宽度、冻结表格首列。
// 设置存在 settings.appearance（Rust 校验、所有窗口同步）；这里把它落到 <html> 的 data-theme、data-scheme、
// --user-content-max 和 freeze-col 类上，主题或明暗变了通知订阅者（各文档视图重画 Mermaid 图），
// 宽度或冻结首列变了通知重新判断宽表格。代码高亮和源码编辑器的配色都来自主题变量，跟着 CSS 自动切换。
// 窗口标题栏的明暗由 Rust 按同一设置切换（wm::apply_theme_all）
import { settings, onSettings } from './settings.js';

/** 内置主题；设置里写了不认识的主题（更新版本加的）按默认主题显示 */
export const THEMES = [
  { id: 'postil', label: 'Postil', note: '默认' },
  { id: 'report', label: '正式报告' },
];
export const SCHEMES = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '亮色' },
  { id: 'dark', label: '暗色' },
];
/** 正文最大宽度（CSS 像素），与 Rust settings.rs 的范围一致 */
export const WIDTH_MIN = 560;
export const WIDTH_MAX = 1600;
export const WIDTH_DEFAULT = 860;
export const WIDTH_PRESETS = [
  { width: 720, label: '较窄' },
  { width: 860, label: '标准' },
  { width: 1040, label: '较宽' },
];

/**
 * 当前生效的外观。theme：主题 id；scheme：实际的明暗（light | dark，跟随系统时按系统算好）；
 * pref：设置里的明暗（system | light | dark）；width：正文最大宽度；freeze：冻结表格首列
 */
export const appearance = { theme: 'postil', scheme: 'light', pref: 'system', width: WIDTH_DEFAULT, freeze: false };

const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
const subs = new Set();
/** 测试用：强制明暗（null 表示按设置） */
let forced = null;

/** 订阅外观变化：fn({ diagrams, layout })，diagrams 表示主题或明暗变了，layout 表示宽度或冻结首列变了 */
export function onAppearance(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function clampWidth(w) {
  const n = Math.round(Number(w));
  return Number.isFinite(n) ? Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, n)) : WIDTH_DEFAULT;
}

/** 按当前设置和系统明暗算出外观，写到页面上；有变化时通知订阅者 */
export function applyAppearance() {
  const a = settings.appearance || {};
  const theme = THEMES.some((t) => t.id === a.theme) ? a.theme : 'postil';
  const pref = a.scheme === 'light' || a.scheme === 'dark' ? a.scheme : 'system';
  const scheme = forced || (pref === 'system' ? (darkMq.matches ? 'dark' : 'light') : pref);
  const width = a.contentWidth == null ? WIDTH_DEFAULT : clampWidth(a.contentWidth);
  const freeze = a.freezeFirstColumn === true;
  const change = {
    diagrams: theme !== appearance.theme || scheme !== appearance.scheme,
    layout: width !== appearance.width || freeze !== appearance.freeze,
  };
  Object.assign(appearance, { theme, scheme, pref, width, freeze });
  paint();
  if (!change.diagrams && !change.layout) return;
  for (const fn of subs) {
    try { fn(change); } catch (e) { console.error(e); }
  }
}

function paint() {
  const d = document.documentElement;
  d.dataset.theme = appearance.theme;
  // 导出期间页面临时是浅色（export.js 结束时按 appearance.scheme 恢复），这里不打断它
  if (!d.classList.contains('export-prepare')) d.dataset.scheme = appearance.scheme;
  d.style.setProperty('--user-content-max', `${appearance.width}px`);
  d.classList.toggle('freeze-col', appearance.freeze);
}

/** 测试用：不改设置、强制亮色或暗色；null 恢复按设置 */
export function forceScheme(s) {
  forced = s === 'dark' || s === 'light' ? s : null;
  applyAppearance();
}

export function themeLabel(id = appearance.theme) {
  return (THEMES.find((t) => t.id === id) || THEMES[0]).label;
}

export function schemeLabel(pref = appearance.pref) {
  return (SCHEMES.find((s) => s.id === pref) || SCHEMES[0]).label;
}

darkMq.addEventListener('change', () => applyAppearance());
onSettings(() => applyAppearance());
applyAppearance();
