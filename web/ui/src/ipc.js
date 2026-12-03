// 与 Rust 核心的通信：命令调用、发给本窗口的事件、日志
import { t as uiText } from './i18n.js';
const T = window.__TAURI__;
const me = T ? T.webviewWindow.getCurrentWebviewWindow() : null;

export const hasHost = !!T;
export const label = me ? me.label : 'dev';

export function invoke(cmd, args) {
  if (!T) return Promise.reject(new Error(uiText("ipc.not-running-in-postil-application")));
  return T.core.invoke(cmd, args);
}

/** 只监听发给本窗口的事件（Rust 端用 emit_to 指定窗口） */
export function on(event, fn) {
  if (!me) return Promise.resolve(() => {});
  return me.listen(event, (e) => {
    try {
      const r = fn(e.payload);
      if (r && typeof r.catch === 'function') r.catch(report);
    } catch (err) { report(err); }
  });
}

/** 本地文件 → WebView 可加载的地址（asset 协议） */
export function fileSrc(path) {
  return T ? T.core.convertFileSrc(path) : path;
}

export function log(level, msg) {
  if (!T) return;
  T.core.invoke('log_js', { level, msg: String(msg).slice(0, 4000) }).catch(() => {});
}

export function report(e) {
  console.error(e);
  log('error', (e && e.stack) || e);
}

window.addEventListener('error', (e) => log('error', `${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => log('error', 'unhandled: ' + ((e.reason && e.reason.stack) || e.reason)));
