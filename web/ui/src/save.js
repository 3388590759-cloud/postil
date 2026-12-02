// 保存（F3-04）、编码转换（F3-06）、冲突合并（F3-07）、关闭前询问保存。
// 任何保存之前都先检查磁盘上的文件是否已被外部修改（例如 AI 工具改了文件）：
// - 被外部修改时进入三方合并对话框（以上次保存的版本为基准，自动合并无冲突改动，冲突块逐处选择）；
// - 被外部删除时询问重新创建并保存 / 另存为 / 取消；
// - 用户的修改不会丢，别人的修改也不会被悄悄覆盖。
import { invoke } from './ipc.js';
import { basename, pathKey, toast } from './util.js';
import { choose } from './dialog.js';
import { openMergeDialog } from './merge.js';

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

async function finishSaved(v, res, { text, path, as, auto, encoding, converting, merged = false, reopens = [] }) {
  if (merged || v.stagedReopens != null) {
    const pending = v.stagedReopens ?? reopens;
    v.stagedReopens = null;
    await v.savedMerged(res, { text, path, reopens: pending });
    if (!(await v.cmts.syncReopens())) return false;
  } else await v.saved(res, { text, path });
  // 文件夹树：本窗口保存的版本不算外部修改（F9-02）
  window.dispatchEvent(new CustomEvent('postil:saved', { detail: { path, mtime: res.mtime, size: res.size } }));
  // GBK 写不出的字符（如表情）：按兼容 GBK 的 GB18030 写出，原有的字节不变
  if (res.notice) toast(res.notice, { error: !!res.noticeError, ms: res.noticeError ? 5500 : 2400 });
  else if (res.encoding !== encoding) toast(`有 ${encoding} 以外的字符，已按 ${res.encoding} 保存（原有内容的字节不变）`, { ms: 4000 });
  else if (!auto) toast(as ? `已另存为 ${basename(path)}` : merged ? '已合并并保存' : converting ? `已按 ${res.encoding}${res.bom ? ' BOM' : ''} 保存` : '已保存', { ms: 1600 });
  return true;
}

async function doSave(v, opts) {
  const { as = false, auto = false, force = false } = opts;
  const d = v.data;
  if (d?.paged || (v.logDraft && !as)) {
    if (!auto) toast(d.paged ? '分块日志仅供查看' : '请将恢复的日志草稿另存为');
    return false;
  }
  if (!d || !(await v.cmts.syncReopens())) return false;
  while (v.pendingPaste) await v.pendingPaste;
  const encoding = opts.encoding || d.encoding;
  const bom = opts.bom ?? (opts.encoding ? opts.encoding.startsWith('UTF-16') : d.bom);
  const converting = encoding !== d.encoding || bom !== d.bom;
  if (v.isReadonly() && !as) {
    if (!auto) toast('当前文档为只读');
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
      message: `这个文件里有按 ${d.encoding} 无法解码的字节（显示为 \uFFFD）。保存后这些字节会变成 \uFFFD，原来的内容无法恢复。`,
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
    if (v.logDraft && pathKey(path) === pathKey(v.tab.path)) {
      toast('请为日志草稿选择另一个文件');
      return false;
    }
  }
  v.beginSave();
  const text = v.outputText();
  let res;
  try {
    res = await invoke('save_doc', { req: { path, text, encoding, bom, expect: as ? null : v.baseHash, force, createOnly: !!opts.createOnly && !as } });
  } catch (e) {
    v.endSave(false);
    return failed(v, String(e), opts);
  }
  if (res.status !== 'saved') {
    v.endSave(false);
    if (auto) {
      v.autoPaused = true;
      if (res.status === 'modified' && v.externalState !== 'modified') {
        v.externalState = 'modified';
        v.showExternalBanner();
        v.hooks.status(v);
      }
      toast(`“${basename(path)}”已被其他程序${res.status === 'deleted' ? '删除或移走' : '修改'}，自动保存已暂停。按 Ctrl+S ${res.status === 'deleted' ? '处理' : '对比并合并'}`, { error: true, ms: 6000 });
      return false;
    }
    if (res.status === 'deleted') {
      const c = await askDeleted(path);
      if (c === 'overwrite') return doSave(v, { ...opts, createOnly: true });
      if (c === 'saveas') return doSave(v, { ...opts, as: true, force: false });
      return false;
    }
    // F3-07：磁盘文件已被外部修改 → 进入三方冲突合并对话框
    return resolveConflict(v, opts);
  }
  return finishSaved(v, res, { text, path, as, auto, encoding, converting });
}

/**
 * 冲突合并流程（F3-07）：
 * 1. 调用 Rust merge_prepare 读取磁盘最新版并计算相对上次保存版本（baseText）的三方合并方案；
 * 2. 打开三栏对比视图，用户确认自动合并结果并逐处解决冲突；
 * 3. 保存时以本次比对的 diskHash 为 expect 原子写出；若期间磁盘再次被改写，提示并重新比对最新版。
 */
async function resolveConflict(v, opts) {
  const d = v.data;
  const path = v.tab.path;
  const wasClosing = v.closing;
  v.holdAutoSave(true);
  let previous = [];
  let comparison = null;
  try {
    while (!v.disposed) {
      const version = v.editor?.version;
      const oursRaw = comparison?.ours ?? v.outputText(true);
      const base = comparison ? comparison.base : v.baseText;
      let plan;
      try {
        plan = await invoke('merge_prepare', {
          req: { path, base, ours: oursRaw, encoding: v.tab.encoding || null },
        });
      } catch (e) {
        toast(`无法读取磁盘上的版本：${e}`, { error: true, ms: 5000 });
        return false;
      }
      if (v.disposed) return false;
      if (version !== v.editor?.version) {
        comparison = null;
        previous = previous.map((x) => ({ ...x, key: null }));
        continue;
      }
      if (plan.status === 'deleted') {
        const c = await askDeleted(path);
        if (c === 'overwrite') return doSave(v, { ...opts, createOnly: true });
        if (c === 'saveas') return doSave(v, { ...opts, as: true, force: false });
        return false;
      }
      v.externalState = 'modified';
      v.externalHash = plan.diskHash;
      v.externalErr = null;
      v.hooks.status(v);
      const targetEncoding = opts.encoding || plan.diskEncoding || d.encoding;
      const targetBom = opts.bom ?? (opts.encoding ? opts.encoding.startsWith('UTF-16') : !!plan.diskBom);
      const r = await openMergeDialog({
        path,
        plan,
        previous,
        localEncoding: d.encoding,
        localBom: !!d.bom,
        localEol: d.eol,
        targetEncoding,
        targetBom,
        eolOverride: v.eolOverride,
      });
      if (v.disposed) return false;
      if (r.action === 'cancel') {
        if (v.externalDismissed !== v.externalHash) v.showExternalBanner();
        return false;
      }
      previous = r.choices || [];
      if (version !== v.editor?.version) {
        previous = previous.map((x) => ({ ...x, key: null }));
        comparison = null;
        continue;
      }
      if (r.action === 'refresh') continue;
      if (r.action === 'saveas') {
        const ok = await doSave(v, { ...opts, as: true, force: false });
        if (!ok && !v.disposed && v.externalState === 'modified' && v.externalDismissed !== v.externalHash) v.showExternalBanner();
        return ok;
      }
      if (r.action === 'apply') {
        const suggestions = comparison?.suggestions ?? v.cmts.appliedSnapshot();
        const reopens = v.cmts.mergeReopens(r.keeps, suggestions);
        // 保留尚未提交的确认稿；精确行尾与磁盘基准分别记录。
        const editor = await v.ensureEditor();
        if (!editor || v.disposed) return false;
        if (version != null && editor.version !== version) { comparison = null; continue; }
        v.stagedReopens = reopens;
        editor.replaceText(r.text, { history: true });
        editor.useDraftRaw(r.text, plan.diskText);
        // 即使本次写盘失败，下次保存也必须沿用刚实际读到的磁盘版本与编码。
        Object.assign(d, { text: plan.diskText, hash: plan.diskHash, encoding: plan.diskEncoding,
          bom: !!plan.diskBom, lossy: !!plan.diskLossy, eol: plan.diskEol });
        if (v.tab.encoding) v.tab.encoding = plan.diskEncoding;
        v.baseHash = plan.diskHash;
        v.baseText = plan.diskText;
        v.updateDirty();
        v.backupVer = null;
        v.scheduleBackup();
        v.beginSave();
        const stagedVersion = editor.version;
        let res;
        try {
          res = await writeMerged(v, {
            path,
            text: r.text,
            encoding: r.encoding,
            bom: r.bom,
            expect: r.diskHash,
            force: false,
            as: false,
            reopens,
            converting: r.encoding !== d.encoding || r.bom !== d.bom,
          });
        } finally {
          if (editor.pending) v.endSave(false);
        }
        if (res === 'retry-merge' || res === 'restored-file') {
          // 没有新输入时沿用原左右栏以恢复选择；有输入时从刚比对的磁盘和实时草稿重新合并。
          comparison = res === 'retry-merge' && editor.version === stagedVersion ? { base, ours: oursRaw, suggestions } : null;
          if (!comparison) previous = previous.map((x) => ({ ...x, key: null }));
          toast('合并期间磁盘上的文件又被外部修改了，已重新比对最新版本', { ms: 4000 });
          continue;
        }
        return res === true;
      }
      return false;
    }
    return false;
  } finally {
    if (!v.disposed && !wasClosing) v.holdAutoSave(false);
  }
}

async function writeMerged(v, req) {
  let res;
  try {
    res = await invoke('save_doc', {
      req: { path: req.path, text: req.text, encoding: req.encoding, bom: req.bom, expect: req.as ? null : req.expect, force: req.force, createOnly: !!req.createOnly && !req.as },
    });
  } catch (e) {
    const msg = String(e);
    if (msg.includes('转换为 UTF-8')) {
      const r = await choose({
        title: '无法按原编码保存', message: msg,
        buttons: [{ id: 'utf8', label: '改用 UTF-8 保存', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
      });
      return r === 'utf8' ? writeMerged(v, { ...req, encoding: 'UTF-8', bom: false, converting: true }) : false;
    }
    if (msg.includes('另存为') && !req.as) {
      const r = await choose({
        title: '无法保存', message: msg,
        buttons: [{ id: 'saveas', label: '另存为…', primary: true }, { id: 'cancel', label: '取消' }], cancel: 'cancel',
      });
      if (r === 'saveas') {
        const dst = await invoke('save_dialog', { path: req.path });
        if (!dst) return false;
        return writeMerged(v, { ...req, path: dst, as: true, expect: null, force: false });
      }
      return false;
    }
    await choose({ title: '保存失败', message: msg, buttons: [{ id: 'ok', label: '确定', primary: true }], cancel: 'ok' });
    return false;
  }
  if (res.status === 'modified') return req.createOnly ? 'restored-file' : 'retry-merge';
  if (res.status === 'deleted') {
    const c = await askDeleted(req.path);
    if (c === 'overwrite') return writeMerged(v, { ...req, createOnly: true });
    if (c === 'saveas') {
      const dst = await invoke('save_dialog', { path: req.path });
      if (!dst) return false;
      return writeMerged(v, { ...req, path: dst, as: true, expect: null, force: false });
    }
    return false;
  }
  return finishSaved(v, res, { reopens: req.reopens, text: req.text, path: req.path, as: req.as, auto: false, encoding: req.encoding, converting: req.converting, merged: true });
}

function askDeleted(path) {
  const name = basename(path);
  return choose({
    title: '文件已被删除或移走',
    message: `磁盘上已经找不到“${name}”。你的修改还没有保存。`,
    buttons: [{ id: 'overwrite', label: '重新创建并保存', primary: true }, { id: 'saveas', label: '另存为…' }, { id: 'cancel', label: '取消' }],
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
  for (const v of views) if (v && !(await v.cmts.syncReopens())) return false;
  for (const v of views) {
    while (v?.pendingPaste || v?.saving) await (v.pendingPaste || v.saving);
  }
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
