// 保存（F3-04）、编码转换（F3-06）、关闭前询问保存。
// 任何保存之前都先检查磁盘上的文件是否已被外部修改（例如 AI 工具改了文件）：被改过就不写，让用户选择覆盖、另存为或取消，
// 用户的修改不会丢，别人的修改也不会被悄悄覆盖。三方自动合并（F3-07）在 0.7 提供
import { invoke } from './ipc.js';
import { basename, toast } from './util.js';
import { choose } from './dialog.js';

/** 转换编码时默认是否带 BOM：UTF-16 带，其他不带（“UTF-8 BOM”单独列出） */
export const ENCODE_TARGETS = [
  { label: 'UTF-8', encoding: 'UTF-8', bom: false },
  { label: 'UTF-8 BOM', encoding: 'UTF-8', bom: true },
  { label: 'UTF-16 LE', encoding: 'UTF-16 LE', bom: true },
  { label: 'UTF-16 BE', encoding: 'UTF-16 BE', bom: true },
  { label: 'GBK', encoding: 'GBK', bom: false },
  { label: 'GB18030', encoding: 'GB18030', bom: false },
  { label: 'Big5', encoding: 'Big5', bom: false },
];

/**
 * 保存文档视图；返回是否已保存（没有修改时也算成功）。同一视图的保存排队进行
 * @param opts.as        另存为
 * @param opts.auto      自动保存：遇到需要用户决定的情况（磁盘上的文件被改过、有无法解码的字节）不弹窗，提示一次并暂停自动保存
 * @param opts.encoding  以这个编码保存（状态栏“转换编码”）；opts.bom 同时指定 BOM
 */
export function saveView(view, opts = {}) {
  if (view.saving) {
    if (opts.auto) return view.saving.then(() => false);
    return view.saving.then(() => saveView(view, opts));
  }
  const p = doSave(view, opts).catch((e) => { toast(String(e), { error: true }); return false; });
  view.saving = p.finally(() => { view.saving = null; });
  return view.saving;
}

async function doSave(v, opts) {
  const { as = false, auto = false, force = false } = opts;
  const d = v.data;
  if (!d) return false;
  const encoding = opts.encoding || d.encoding;
  const bom = opts.bom ?? (opts.encoding ? opts.encoding.startsWith('UTF-16') : d.bom);
  const converting = encoding !== d.encoding || bom !== d.bom;
  if (d.readonly && !as) {
    if (!auto) toast('这种文件只能查看；要保存修改，请用“另存为”');
    return false;
  }
  if (!as && !converting && !v.dirty) {
    if (!auto) toast('没有需要保存的修改', { ms: 1500 });
    return true;
  }
  // 正在询问关闭：等用户选，选“不保存”时磁盘必须还是发起关闭时的样子
  if (auto && (v.autoPaused || v.closing || d.lossy)) return false;
  if (d.lossy && !force) {
    const r = await choose({
      title: '保存会改掉无法解码的字节',
      message: `这个文件里有按 ${d.encoding} 无法解码的字节（显示为 �）。保存后这些字节会变成 �，原来的内容无法恢复。`,
      detail: '如果是编码识别错了，先点状态栏的编码，选对编码重新打开。',
      buttons: [{ id: 'save', label: '仍然保存', danger: true }, { id: 'cancel', label: '取消', primary: true }],
      cancel: 'cancel',
    });
    if (r !== 'save') return false;
  }
  let path = v.tab.path;
  if (as) {
    // opts.path：已经选好的位置（测试用）；否则弹出系统的另存为对话框
    path = opts.path || await invoke('save_dialog', { path });
    if (!path) return false;
  }
  v.beginSave();
  const text = v.outputText();
  let res;
  try {
    res = await invoke('save_doc', { req: { path, text, encoding, bom, expect: as ? null : v.baseHash, force } });
  } catch (e) {
    v.endSave(false);
    return failed(v, String(e), opts);
  }
  if (res.status !== 'saved') {
    v.endSave(false);
    if (auto) {
      v.autoPaused = true;
      toast(`“${basename(path)}”已被其他程序${res.status === 'deleted' ? '删除或移走' : '修改'}，自动保存已暂停。按 Ctrl+S 处理`, { error: true, ms: 6000 });
      return false;
    }
    const c = await askConflict(path, res.status);
    if (c === 'overwrite') return doSave(v, { ...opts, force: true });
    if (c === 'saveas') return doSave(v, { ...opts, as: true, force: false });
    return false;
  }
  v.saved(res, { text, path });
  // 文件夹树：本窗口保存的版本不算外部修改（F9-02）
  window.dispatchEvent(new CustomEvent('postil:saved', { detail: { path, mtime: res.mtime, size: res.size } }));
  // GBK 写不出的字符（如表情）：按兼容 GBK 的 GB18030 写出，原有的字节不变
  if (res.notice) toast(res.notice, { error: !!res.noticeError, ms: res.noticeError ? 5500 : 2400 });
  else if (res.encoding !== encoding) toast(`有 ${encoding} 以外的字符，已按 ${res.encoding} 保存（原有内容的字节不变）`, { ms: 4000 });
  else if (!auto) toast(as ? `已另存为 ${basename(path)}` : converting ? `已按 ${res.encoding}${res.bom ? ' BOM' : ''} 保存` : '已保存', { ms: 1400 });
  return true;
}

function askConflict(path, status) {
  const name = basename(path);
  if (status === 'deleted') {
    return choose({
      title: '文件已被删除或移走',
      message: `磁盘上已经找不到“${name}”。你的修改还没有保存。`,
      buttons: [{ id: 'overwrite', label: '重新创建并保存', primary: true }, { id: 'saveas', label: '另存为…' }, { id: 'cancel', label: '取消' }],
      cancel: 'cancel',
    });
  }
  return choose({
    title: '文件已被其他程序修改',
    message: `“${name}”在你打开之后被其他程序（例如 AI 工具）修改过，你的修改还没有保存。`,
    detail: '覆盖：用你的版本替换磁盘上的版本，对方的修改会丢失。另存为：把你的版本存成另一个文件，两份都保留。',
    buttons: [{ id: 'overwrite', label: '覆盖', danger: true }, { id: 'saveas', label: '另存为…' }, { id: 'cancel', label: '取消', primary: true }],
    cancel: 'cancel',
  });
}

async function failed(v, msg, opts) {
  if (opts.auto) {
    v.autoPaused = true;
    toast(`自动保存失败：${msg}`, { error: true, ms: 6000 });
    return false;
  }
  // 当前编码写不出某些字符：可以改用 UTF-8
  if (msg.includes('转换为 UTF-8')) {
    const r = await choose({
      title: '无法按原编码保存', message: msg,
      buttons: [{ id: 'utf8', label: '改用 UTF-8 保存', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
    });
    return r === 'utf8' ? doSave(v, { ...opts, encoding: 'UTF-8', bom: false }) : false;
  }
  if (msg.includes('另存为') && !opts.as) {
    const r = await choose({
      title: '无法保存', message: msg,
      buttons: [{ id: 'saveas', label: '另存为…', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
    });
    return r === 'saveas' ? doSave(v, { ...opts, as: true }) : false;
  }
  await choose({ title: '保存失败', message: msg, buttons: [{ id: 'ok', label: '确定', primary: true }], cancel: 'ok' });
  return false;
}

/**
 * 关闭标签或窗口前：有未保存的修改就询问保存、不保存或取消。返回 true 表示可以关闭
 * @param views 要关闭的文档视图（可以包括没有修改的，这里自己筛）
 */
export async function confirmClose(views) {
  const dirty = views.filter((v) => v && v.dirty);
  if (!dirty.length) return true;
  // 询问期间停掉自动保存：定时器到点写了盘，再选“不保存”就晚了
  for (const v of dirty) v.holdAutoSave(true);
  const ok = await askAndSave(views, dirty);
  // 取消或保存失败：标签留着，自动保存照常
  if (!ok) for (const v of dirty) v.holdAutoSave(false);
  return ok;
}

async function askAndSave(views, dirty) {
  const names = dirty.map((v) => `“${basename(v.tab.path)}”`).join('、');
  const one = dirty.length === 1;
  const r = await choose({
    title: one ? '保存修改吗？' : `${dirty.length} 个文件有未保存的修改`,
    message: `${names}有未保存的修改。`,
    detail: '不保存的话，这些修改会丢失。',
    buttons: [{ id: 'save', label: one ? '保存' : '全部保存', primary: true }, { id: 'discard', label: '不保存' }, { id: 'cancel', label: '取消' }],
    cancel: 'cancel',
  });
  if (r === 'cancel') return false;
  if (r === 'discard') {
    for (const v of dirty) await v.discard();
    return true;
  }
  // 保存期间编辑器仍可输入：存完再查一遍，没有未保存的修改了才关。连续几轮都有新输入就不关，留给用户
  let left = dirty;
  for (let round = 0; left.length; round++) {
    if (round === 5) return false;
    for (const v of left) if (!(await saveView(v))) return false;
    left = views.filter((v) => v && v.dirty);
  }
  return true;
}
