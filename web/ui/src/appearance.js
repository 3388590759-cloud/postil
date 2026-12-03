// 外观（F12）：主题、明暗、正文宽度、冻结表格首列。
// 设置存在 settings.appearance（Rust 校验、所有窗口同步）；这里把它落到 <html> 的 data-theme、data-scheme、
// --user-content-max 和 freeze-col 类上，主题或明暗变了通知订阅者（各文档视图重画 Mermaid 图），
// 宽度或冻结首列变了通知重新判断宽表格。代码高亮和源码编辑器的配色都来自主题变量，跟着 CSS 自动切换。
// 窗口标题栏的明暗由 Rust 按同一设置切换（wm::apply_theme_all）
import { t as uiText } from './i18n.js';
import { settings, onSettings } from './settings.js';
import { invoke } from './ipc.js';
import { toast } from './util.js';

/** 内置主题；设置里写了不认识的主题（更新版本加的）按默认主题显示 */
export const THEMES = [
  { id: 'postil', label: 'Postil', get note() { return uiText("appearance.default"); } },
  { id: 'github', get label() { return uiText("appearance.github-wind"); } },
  { id: 'reading', get label() { return uiText("appearance.reading-in-long-text"); } },
  { id: 'report', get label() { return uiText("appearance.official-report"); } },
];
export const SCHEMES = [
  { id: 'system', get label() { return uiText("appearance.follow-system"); } },
  { id: 'light', get label() { return uiText("appearance.light"); } },
  { id: 'dark', get label() { return uiText("appearance.dark"); } },
];
/** 正文最大宽度（CSS 像素），与 Rust settings.rs 的范围一致 */
export const WIDTH_MIN = 560;
export const WIDTH_MAX = 1600;
export const WIDTH_DEFAULT = 860;
export const WIDTH_PRESETS = [
  { width: 720, get label() { return uiText("appearance.it-s-narrower"); } },
  { width: 860, get label() { return uiText("appearance.standard"); } },
  { width: 1040, get label() { return uiText("appearance.broader"); } },
];

/**
 * 当前生效的外观。theme：主题 id；scheme：实际的明暗（light | dark，跟随系统时按系统算好）；
 * pref：设置里的明暗（system | light | dark）；width：正文最大宽度；freeze：冻结表格首列
 */
export const appearance = { theme: 'postil', scheme: 'light', pref: 'system', width: WIDTH_DEFAULT, freeze: false };

const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
const subs = new Set();
const fontProperties = {
  bodyFont: ['--user-font-body', 'var(--theme-font-body, var(--font-sans))'],
  headingFont: ['--user-font-heading', 'var(--font-body)'],
  codeFont: ['--user-font-mono', 'var(--font-code)'],
};
let cssStatus = { path: '', text: '', error: '' };
let requestedCssPath = '';
let cssRequest = 0;
let cssSheet;
let paintedCss = '';
let cssRevision = 0;
let paletteFrame = 0;
/** 测试用：强制明暗（null 表示按设置） */
let forced = null;

/** 订阅会影响图表或正文版式的外观变化 */
export function onAppearance(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function clampWidth(w) {
  const n = Math.round(Number(w));
  return Number.isFinite(n) ? Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, n)) : WIDTH_DEFAULT;
}

export function customCssError() {
  return cssStatus.path === settings.appearance.customCss ? cssStatus.error : '';
}

/** 监听文件变化的通知和切换路径都通过此处回读，避免过时的读盘结果覆盖最新设置。 */
export async function refreshCustomCss() {
  const path = settings.appearance.customCss;
  const request = ++cssRequest;
  requestedCssPath = path;
  let text = '', error = '';
  if (path) {
    try {
      text = await invoke('read_custom_css', { expected: path });
      if (text === null) return;
    }
    catch (e) { error = String(e); }
  }
  if (request !== cssRequest || path !== settings.appearance.customCss) return;
  applyCustomCss(path, text, error);
}

export function applyCustomCss(path, text, error = '') {
  const reportError = error && (path !== cssStatus.path || error !== cssStatus.error);
  cssStatus = { path, text, error };
  applyAppearance();
  if (reportError) toast(error, { error: true, ms: 5000 });
}

/** 单文件 HTML 使用内置主题。准备 HTML 时暂时停用本机样式，以便图表也按内置主题渲染。 */
export function enableCustomCss(enabled) {
  if (cssSheet) cssSheet.disabled = !enabled;
}

export function customCssActive() {
  return !!paintedCss && !cssSheet.disabled;
}

export function diagramThemeKey(theme, scheme) {
  return theme + '|' + scheme + (customCssActive() ? '|css-' + cssRevision : '');
}

export function fontOverridesCss() {
  const style = document.documentElement.style;
  const declarations = Object.values(fontProperties)
    .map(([prop]) => [prop, style.getPropertyValue(prop)])
    .filter(([, value]) => value)
    .map(([prop, value]) => `${prop}: ${value};`);
  return declarations.length ? `:root { ${declarations.join(' ')} }` : '';
}

function notify(change) {
  if (!change.diagrams && !change.layout && !change.palette) return;
  for (const fn of subs) {
    try { fn(change); } catch (e) { console.error(e); }
  }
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
    layout: theme !== appearance.theme || width !== appearance.width || freeze !== appearance.freeze,
  };
  Object.assign(appearance, { theme, scheme, pref, width, freeze });
  paint(a, change);
  notify(change);
}

function paint(settings, change) {
  const d = document.documentElement;
  d.style.setProperty('--user-content-max', `${appearance.width}px`);
  d.style.setProperty('--ui-scale', (settings.uiScale || 100) / 100);
  d.classList.toggle('freeze-col', appearance.freeze);
  if (d.classList.contains('export-prepare')) return;
  d.dataset.theme = appearance.theme;
  d.dataset.scheme = appearance.scheme;
  for (const [key, [prop, fallback]] of Object.entries(fontProperties)) {
    const value = settings[key] ? `${JSON.stringify(settings[key])}, ${fallback}` : '';
    if (d.style.getPropertyValue(prop) === value) continue;
    d.style.setProperty(prop, value);
    change.layout = true;
    if (key === 'codeFont') change.editorFont = true;
  }
  if (cssStatus.text === paintedCss) return;
  if (!cssSheet) {
    cssSheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, cssSheet];
  }
  // 构造样式表会忽略 @import，样式内容也不会作为 HTML 解析。
  cssSheet.replaceSync(cssStatus.text);
  paintedCss = cssStatus.text;
  cssRevision++;
  change.diagrams = change.layout = change.editorFont = true;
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

function schedulePaletteCheck() {
  if (!customCssActive() || paletteFrame) return;
  paletteFrame = requestAnimationFrame(() => {
    paletteFrame = 0;
    if (customCssActive()) notify({ palette: true });
  });
}

darkMq.addEventListener('change', () => {
  applyAppearance();
  schedulePaletteCheck();
});
window.addEventListener('resize', schedulePaletteCheck);
document.fonts.addEventListener('loadingdone', () => notify({ layout: true, editorFont: true }));
onSettings(() => {
  applyAppearance();
  if (settings.appearance.customCss !== requestedCssPath) refreshCustomCss();
});
applyAppearance();
