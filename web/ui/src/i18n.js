import zh from '../locales/zh-CN.js';
import en from '../locales/en.js';
import { exact, patterns } from '../locales/host-errors.js';

const catalogs = { 'zh-CN': zh, en };
const browserLanguage = () => globalThis.navigator?.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
let language = globalThis.__POSTIL_LANGUAGE__ || browserLanguage();
let painted = false;

export const getLanguage = () => language;

export function t(key, ...values) {
  const message = catalogs[language]?.[key] ?? en[key] ?? key;
  if (!values.length) return message;
  return message.replace(/\{(\d+)\}/g, (token, index) => {
    const i = Number(index) - 1;
    return i >= 0 && i < values.length ? String(values[i]) : token;
  });
}

export function setLanguage(preference) {
  const next = preference === 'en' || preference === 'zh-CN' ? preference : globalThis.__POSTIL_SYSTEM_LANGUAGE__ || browserLanguage();
  const changed = language !== next;
  language = next;
  if (globalThis.document && (!painted || changed)) {
    painted = true;
    document.documentElement.lang = language;
    applyStaticCopy();
  }
  return changed;
}

function applyStaticCopy() {
  for (const [selector, attr] of [
    ['data-copy', null], ['data-copy-label', 'aria-label'],
    ['data-copy-title', 'title'], ['data-copy-placeholder', 'placeholder'],
  ]) {
    for (const node of document.querySelectorAll(`[${selector}]`)) {
      if (node.closest('main > .doc, .content')) continue;
      const value = t(node.getAttribute(selector));
      if (attr) node.setAttribute(attr, value);
      else node.textContent = value;
    }
  }
  for (const [prop, key] of [
    ['--copy-diagram-loading', 'chrome.rendering-diagram'],
    ['--copy-diagram-zoom', 'chrome.click-to-enlarge'],
    ['--copy-cli-recent', 'chrome.showing-recent-output'],
  ]) document.documentElement.style.setProperty(prop, JSON.stringify(t(key)));
}

let diagnosticPatterns;
export function diagnosticText(value) {
  const text = String(value ?? '');
  if (language !== 'en' || !/\p{Script=Han}/u.test(text)) return text;
  if (text === '文件不存在') return t('wiki.file-not-found');
  if (Object.hasOwn(exact, text)) return t(exact[text]);
  diagnosticPatterns ??= patterns.map(([pattern, key]) => [new RegExp(pattern), key]);
  for (const [pattern, key] of diagnosticPatterns) {
    const match = pattern.exec(text);
    if (match) return t(key, ...match.slice(1));
  }
  return text;
}
