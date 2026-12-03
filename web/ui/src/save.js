// 保存（F3-04）、编码转换（F3-06）、冲突合并（F3-07）、关闭前询问保存。
// 任何保存之前都先检查磁盘上的文件是否已被外部修改（例如 AI 工具改了文件）：
// - 被外部修改时进入三方合并对话框（以上次保存的版本为基准，自动合并无冲突改动，冲突块逐处选择）；
// - 被外部删除时询问重新创建并保存 / 另存为 / 取消；
// - 用户的修改不会丢，别人的修改也不会被悄悄覆盖。
import { t as uiText } from './i18n.js';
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
  else if (res.encoding !== encoding) toast(uiText("save.with-characters-other-than-1-saved-by", encoding, res.encoding), { ms: 4000 });
  else if (!auto) toast(as ? uiText("save.saved-as-1", basename(path)) : merged ? uiText("save.merged-and-saved") : converting ? uiText("save.saved-by-1-2", res.encoding, res.bom ? ' BOM' : '') : uiText("save.saved"), { ms: 1600 });
  return true;
}

async function doSave(v, opts) {
  const { as = false, auto = false, force = false } = opts;
  const d = v.data;
  if (d?.paged || (v.logDraft && !as)) {
    if (!auto) toast(d.paged ? uiText("export.segment-logs-for-viewing-only") : uiText("save.save-restored-draft-log-as"));
    return false;
  }
  if (!d || !(await v.cmts.syncReopens())) return false;
  while (v.pendingPaste) await v.pendingPaste;
  const encoding = opts.encoding || d.encoding;
  const bom = opts.bom ?? (opts.encoding ? opts.encoding.startsWith('UTF-16') : d.bom);
  const converting = encoding !== d.encoding || bom !== d.bom;
  if (v.isReadonly() && !as) {
    if (!auto) toast(uiText("save.current-document-read-only"));
    return false;
  }
  if (!as && !converting && !v.dirty) {
    if (!auto) toast(uiText("save.no-changes-to-save"), { ms: 1500 });
    return true;
  }
  // 正在询问关闭：等用户选，选“不保存”时磁盘必须还是发起关闭时的样子
  if (auto && (v.autoPaused || v.closing || d.lossy)) return false;
  if (d.lossy && !force) {
    const r = await choose({
      title: uiText("save.saves-bytes-that-can-t-be-decoded"),
      message: uiText("save.this-file-contains-bytes-that-cannot-be", d.encoding),
      detail: uiText("save.if-the-encoding-is-wrong-click-the"),
      buttons: [{ id: 'save', label: uiText("save.save-still"), danger: true }, { id: 'cancel', label: uiText("ai_cli.cancel"), primary: true }],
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
      toast(uiText("save.please-select-another-file-for-the-draft"));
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
      toast(uiText("save.1-has-been-saved-automatically-by-another", basename(path), res.status === 'deleted' ? uiText("save.delete-or-remove") : uiText("save.modify"), res.status === 'deleted' ? uiText("save.processing") : uiText("save.compare-merge")), { error: true, ms: 6000 });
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
        toast(uiText("save.unable-to-read-version-on-disk-1", e), { error: true, ms: 5000 });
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
          toast(uiText("save.the-files-on-disks-during-the-merger"), { ms: 4000 });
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
    if (msg.includes(uiText("save.convert-to-utf-8"))) {
      const r = await choose({
        title: uiText("save.unable-to-save-by-original-encoding"), message: msg,
        buttons: [{ id: 'utf8', label: uiText("save.change-to-utf-8-saving"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
      });
      return r === 'utf8' ? writeMerged(v, { ...req, encoding: 'UTF-8', bom: false, converting: true }) : false;
    }
    if (msg.includes(uiText("save.save-as")) && !req.as) {
      const r = await choose({
        title: uiText("save.unable-to-save"), message: msg,
        buttons: [{ id: 'saveas', label: uiText("docview.save-as"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
      });
      if (r === 'saveas') {
        const dst = await invoke('save_dialog', { path: req.path });
        if (!dst) return false;
        return writeMerged(v, { ...req, path: dst, as: true, expect: null, force: false });
      }
      return false;
    }
    await choose({ title: uiText("save.save-failed"), message: msg, buttons: [{ id: 'ok', label: uiText("dialog.ok"), primary: true }], cancel: 'ok' });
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
    title: uiText("save.file-has-been-deleted-or-removed"),
    message: uiText("save.no-1-found-on-disk-your-changes", name),
    buttons: [{ id: 'overwrite', label: uiText("save.recreate-and-save"), primary: true }, { id: 'saveas', label: uiText("docview.save-as") }, { id: 'cancel', label: uiText("ai_cli.cancel") }],
    cancel: 'cancel',
  });
}

async function failed(v, msg, opts) {
  if (opts.auto) {
    v.autoPaused = true;
    toast(uiText("save.autosave-failed-1", msg), { error: true, ms: 6000 });
    return false;
  }
  // 当前编码写不出某些字符：可以改用 UTF-8
  if (msg.includes(uiText("save.convert-to-utf-8"))) {
    const r = await choose({
      title: uiText("save.unable-to-save-by-original-encoding"), message: msg,
      buttons: [{ id: 'utf8', label: uiText("save.change-to-utf-8-saving"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
    });
    return r === 'utf8' ? doSave(v, { ...opts, encoding: 'UTF-8', bom: false }) : false;
  }
  if (msg.includes(uiText("save.save-as")) && !opts.as) {
    const r = await choose({
      title: uiText("save.unable-to-save"), message: msg,
      buttons: [{ id: 'saveas', label: uiText("docview.save-as"), primary: true }, { id: 'cancel', label: uiText("ai_cli.cancel") }], cancel: 'cancel',
    });
    return r === 'saveas' ? doSave(v, { ...opts, as: true }) : false;
  }
  await choose({ title: uiText("save.save-failed"), message: msg, buttons: [{ id: 'ok', label: uiText("dialog.ok"), primary: true }], cancel: 'ok' });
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
    title: one ? uiText("save.save-changes") : uiText("save.unsaved-changes-to-1-files", dirty.length),
    message: uiText("save.1-has-unsaved-changes", names),
    detail: uiText("save.if-not-saved-these-changes-will-be"),
    buttons: [{ id: 'save', label: one ? uiText("ai_cli.save") : uiText("save.save-all"), primary: true }, { id: 'discard', label: uiText("save.do-not-save") }, { id: 'cancel', label: uiText("ai_cli.cancel") }],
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
