import { invoke } from './ipc.js';
import { t } from './i18n.js';
import { el, pathKey, toast } from './util.js';

export const msg = (key, ...args) => t('review.' + key, ...args);
export const closeButton = () => ({ id: 'close', label: t('ai_cli.close') });
export const fail = e => toast(String(e), { error: true, ms: 6500 });
export function button(text, action, cls = '') {
  const b = el('button', 'ai-mini-btn ' + cls, { type: 'button', text });
  b.onclick = () => Promise.resolve().then(action).catch(fail);
  return b;
}

export const linesOf = text => text.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) || [];

export async function readDisk(path, root = null, withComments = false, encoding = null) {
  const [doc, comments] = await invoke('workspace_document', { root, path, withComments, encoding });
  return { ...doc, comments };
}

// AI 局部撤回和引用修复共用常规保存通道，保留 BOM、混合换行、原文批注历史和其他窗口通知。
export async function writeDisk(doc, text, view) {
  if (doc.lossy || doc.readonly) throw Error(msg('read-only'));
  if (view && (view.disposed || pathKey(view.tab.path) !== pathKey(doc.path) || view.dirty || view.saving)) throw Error(msg('changed'));
  const result = await invoke('save_doc', { req: {
    path: doc.path, text, encoding: doc.encoding, bom: doc.bom, expect: doc.hash,
  } });
  if (result.status !== 'saved') throw Error(msg('changed'));
  if (result.notice) toast(result.notice, { error: result.noticeError });
  if (view && !view.disposed && !view.dirty) view.checkExternal({ force: true, reason: 'peer-save' }).catch(fail);
  return result.hash;
}
