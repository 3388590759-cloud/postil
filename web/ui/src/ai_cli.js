// F5.4 从批注发起命令行审阅。宿主负责生成并锁定待执行的参数，页面只选择、确认和展示。
import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { ask } from './dialog.js';
import { el, basename, toast } from './util.js';
import { settings, setSettings } from './settings.js';
import { writeClip } from './comments.js';
import { beginReview, finishReview, reviewChanges } from './ai-review.js';
import { button, fail, msg } from './review-tools.js';

const builtin = [['claude', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Gemini CLI']];
const custom = () => Object.entries(settings.ai?.commandTemplates || {}).filter(([, t]) => t && typeof t.name === 'string');
let selecting = false;
let active = null;
let lastTool = 'claude';

function field(parent, title, input) {
  const label = el('label', 'cli-field');
  label.append(el('span', '', { text: title }), input);
  parent.append(label);
  return input;
}

function toolSelect(items, current) {
  const select = el('select', 'dlg-input', { 'aria-label': uiText("ai_cli.ai-tools") });
  for (const [id, name] of items) select.append(el('option', '', { value: id, text: name }));
  if (items.some(([id]) => id === current)) select.value = current;
  return select;
}

export async function manageTemplates() {
  const form = el('div', 'cli-fields');
  const select = field(form, uiText("ai_cli.custom-templates"), toolSelect([['', uiText("ai_cli.add-new-tool")], ...custom().map(([id, t]) => [id, t.name])], ''));
  const name = field(form, uiText("ai_cli.tool-name"), el('input', 'dlg-input'));
  const program = field(form, uiText("ai_cli.executable-program-or-interpreter-name-or-absolute"), el('input', 'dlg-input', { spellcheck: 'false' }));
  const args = field(form, uiText("ai_cli.parameters-one-per-row-path-without-quotation"), el('textarea', 'dlg-input cli-mono', { rows: 4, spellcheck: 'false' }));
  const stdin = field(form, uiText("ai_cli.standard-input-screen-means-no-content"), el('textarea', 'dlg-input cli-mono', { rows: 2, spellcheck: 'false' }));
  const encoding = field(form, uiText("ai_cli.output-encoding"), el('select', 'dlg-input'));
  for (const [value, text] of [['utf-8', 'UTF-8'], ['gbk', uiText("ai_cli.gbk-simplified-chinese")]]) {
    encoding.append(el('option', '', { value, text }));
  }
  form.append(el('p', 'dlg-detail', { text: uiText("ai_cli.parameters-and-standard-input-support-prompt-review") }));
  let original, displayed;
  const values = () => ({ name: name.value, program: program.value, args: args.value, stdin: stdin.value, outputEncoding: encoding.value });
  const load = () => {
    const t = settings.ai?.commandTemplates?.[select.value];
    original = t ? structuredClone(t) : null;
    name.value = t?.name || '';
    program.value = t?.program || '';
    args.value = t?.args?.join('\n') || '';
    stdin.value = t?.stdin ?? '{prompt}';
    encoding.value = t?.outputEncoding || 'utf-8';
    displayed = values();
  };
  select.onchange = load;
  load();
  for (;;) {
    const r = await ask({ kind: 'cli-templates', title: uiText("ai_cli.ai-command-templates"), body: form, wide: true, cancel: 'cancel',
      buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'reset', label: uiText("ai_cli.reset-remembered-approvals") }, { id: 'delete', label: uiText("ai_cli.remove-template") }, { id: 'save', label: uiText("ai_cli.save"), primary: true }] });
    try {
      if (r.id === 'cancel') return;
      if (r.id === 'reset') {
        await setSettings({ ai: { commandTrust: null } });
        toast(uiText("ai_cli.remembered-approvals-cleared-for-all-tools-and"));
        return;
      }
      if (r.id === 'delete' && !select.value) { toast(uiText("ai_cli.select-a-custom-tool-to-delete")); continue; }
      if (r.id === 'save' && (!name.value.trim() || !program.value.trim())) { toast(uiText("ai_cli.please-fill-in-the-name-of-the")); continue; }
      const id = select.value || ('custom-' + crypto.randomUUID());
      let value = null;
      if (r.id === 'save') {
        value = values();
        // textarea 会归一化换行；只解析用户实际改动的参数，保留原数组和字段边界。
        if (original) {
          for (const key of Object.keys(value)) if (value[key] === displayed[key]) delete value[key];
        } else if (value.outputEncoding === 'utf-8') delete value.outputEncoding;
        if ('args' in value) value.args = value.args ? value.args.split('\n') : [];
        if ('name' in value) value.name = value.name.trim();
        if ('program' in value) value.program = value.program.trim();
      }
      await setSettings({ ai: { commandTemplates: { [id]: value } } }, { id, original });
      if (value) lastTool = id;
      toast(value ? uiText("ai_cli.saved-command-line-template") : uiText("ai_cli.deleted-command-line-template"));
      return;
    } catch (e) { toast(String(e), { error: true }); }
  }
}

function quotePowerShell(s) {
  const parts = s.split(/(\r|\n)/).map(part => {
    if (part === '\r') return '[char]13';
    if (part === '\n') return '[char]10';
    return "'" + part.replace(/['\u2018\u2019\u201a\u201b]/g, ch => "'" + ch) + "'";
  });
  return parts.length === 1 ? parts[0] : '(' + parts.join(' + ') + ')';
}

function nativeArgument(s) {
  // Windows 原生 argv：双引号前的反斜杠及结束引号前的尾随反斜杠必须加倍。
  return '"' + s.replace(/(\\*)("|$)/g, (_, slashes, quote) =>
    slashes + slashes + (quote ? '\\"' : '')) + '"';
}

function replayScript(p) {
  const args = p.argv.slice(1).map(nativeArgument).join(' ');
  return [
    '& {',
    '  $info = New-Object System.Diagnostics.ProcessStartInfo',
    '  $info.FileName = ' + quotePowerShell(p.argv[0]),
    '  $info.WorkingDirectory = ' + quotePowerShell(p.cwd),
    '  $info.Arguments = ' + quotePowerShell(args),
    '  $info.UseShellExecute = $false',
    '  $info.RedirectStandardInput = $true',
    '  $bytes = [Text.Encoding]::UTF8.GetBytes(' + quotePowerShell(p.stdin) + ')',
    '  $child = [Diagnostics.Process]::Start($info)',
    '  try {',
    '    $pipe = $child.StandardInput.BaseStream',
    '    try { $pipe.Write($bytes, 0, $bytes.Length) } finally { $pipe.Close() }',
    '    $child.WaitForExit()',
    '    $global:LASTEXITCODE = $child.ExitCode',
    '  } finally { $child.Dispose() }',
    '}',
  ].join('\n');
}

async function confirm(p) {
  const form = el('div', 'cli-fields');
  const command = p.argv.map(nativeArgument).join(' ');
  form.append(el('p', 'cli-cwd', { text: uiText("ai_cli.working-directory") + p.cwd }), el('p', 'cli-cwd', { text: uiText("ai_cli.document") + p.file + '　·　' + p.count + uiText("ai_cli.notes-to-be-processed") }));
  const preview = field(form, uiText("ai_cli.executable-procedures-and-parameters"), el('textarea', 'dlg-input cli-mono', { readonly: '', rows: 3, spellcheck: 'false' }));
  preview.value = command;
  if (p.stdin) {
    field(form, uiText("ai_cli.standard-inputs"), el('textarea', 'dlg-input cli-mono', { readonly: '', rows: 5, spellcheck: 'false' })).value = p.stdin;
  }
  const copy = el('button', 'ai-mini-btn', { type: 'button', text: uiText("ai_cli.copy-commands-and-work-directories") });
  copy.onclick = () => {
    writeClip(replayScript(p)).then(() => toast(uiText("ai_cli.copied-powershell-command")), e => toast(String(e), { error: true }));
  };
  const check = el('input', '', { type: 'checkbox' });
  const label = el('label', 'cli-remember');
  label.append(check, document.createTextNode(uiText("ai_cli.remember-approval-for-this-tool-in-this")));
  form.append(copy, el('p', 'cli-warning', { text: uiText("ai_cli.the-ai-tool-may-modify-files-other") }));
  if (settings.ai.confirmCli !== 'always') form.append(label);
  const r = await ask({ kind: 'cli-confirm', title: uiText("ai_cli.run") + p.tool, body: form, wide: true, cancel: 'cancel',
    buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'run', label: uiText("ai_cli.run-2"), primary: true }] });
  return { ok: r.id === 'run', remember: check.checked };
}

function panel(p) {
  document.querySelector('#ai-output')?.remove();
  const box = el('section', '', { id: 'ai-output', 'aria-label': uiText("ai_cli.ai-command-line-output") });
  const head = el('header', 'cli-head');
  const title = el('strong', '', { text: p.tool + ' · ' + basename(p.file), title: p.file });
  const state = el('span', 'cli-state', { role: 'status', text: uiText("ai_cli.running") });
  const stop = el('button', 'ai-mini-btn', { type: 'button', text: uiText("ai_cli.stop") });
  const close = el('button', 'ai-mini-btn', { type: 'button', text: uiText("ai_cli.close") });
  close.hidden = true;
  const log = el('pre', 'cli-log', { tabindex: '0', 'aria-label': uiText("ai_cli.standard-output-and-standard-error") });
  const summary = el('div', 'cli-result');
  const result = el('div', 'cli-scroll');
  result.append(log, summary);
  head.append(title, state, stop, close);
  box.append(head, result);
  document.querySelector('#statusbar').before(box);
  close.onclick = () => box.remove();
  stop.onclick = async () => {
    stop.disabled = true;
    state.textContent = uiText("ai_cli.stopping");
    try { await invoke('ai_cli_stop', { id: p.id }); }
    catch (e) { stop.disabled = false; toast(String(e), { error: true }); }
  };
  let chars = 0, trimmed = false;
  return {
    append(chunks) {
      const follow = result.scrollHeight - result.scrollTop - result.clientHeight < 24;
      for (const chunk of chunks) {
        const span = el('span', 'cli-' + chunk.stream, { text: chunk.text, title: chunk.stream });
        log.append(span);
        chars += chunk.text.length;
      }
      while (log.firstChild && (chars > 512 * 1024 || log.childElementCount > 2500)) {
        chars -= log.firstChild.textContent.length;
        log.firstChild.remove();
        trimmed = true;
      }
      log.classList.toggle('trimmed', trimmed);
      if (follow) result.scrollTop = result.scrollHeight;
    },
    done(r, error, owner) {
      stop.hidden = true;
      close.hidden = false;
      state.textContent = error ? uiText("ai_cli.not-completed") : r.stopped ? uiText("ai_cli.stopped") : r.code === 0 ? uiText("ai_cli.completed") : uiText("ai_cli.exit-code") + (r.code ?? uiText("ai_cli.unknown"));
      if (error) { summary.textContent = String(error); return; }
      if (owner?.aiReview?.items?.length) summary.append(button(msg('ai'), () => reviewChanges(owner), 'primary'));
      const removed = r.removed ? uiText("ai_cli.removed-and-recorded-in-history") + r.removed + uiText("ai_cli.article") : '';
      summary.append(el('p', '', { text: uiText("ai_cli.solved") + (r.resolved ?? uiText("ai_cli.unknown")) + ' / ' + p.count + uiText("ai_cli.notes") + removed + uiText("ai_cli.in-the-work-folder") + r.files.length + uiText("ai_cli.there-s-been-a-change-in-the") }));
      if (r.files.length) {
        const details = el('details');
        details.append(el('summary', '', { text: uiText("ai_cli.view-changed-files") }), el('pre', '', { text: r.files.map(f => f.kind + '　' + f.path).join('\n') }));
        summary.append(details);
      }
      for (const warning of r.warnings) summary.append(el('p', 'cli-warning', { text: warning }));
      summary.scrollIntoView({ block: 'nearest' });
    },
  };
}

export async function runAi(cm) {
  if (active) { toast(uiText("ai_cli.this-window-already-has-ai-jobs-running")); return; }
  if (selecting || !cm?.canHandOff()) return;
  selecting = true;
  let pending;
  try {
    const path = cm.path;
    if (!(await cm.readyForAi(uiText("ai_cli.command-line-phrasing"))) || cm.v.disposed || cm.path !== path) return;
    const text = cm.v.dirty ? cm.v.text() : null;
    for (;;) {
      const select = toolSelect([...builtin, ...custom().map(([id, t]) => [id, t.name])], lastTool);
      const form = el('div', 'cli-fields');
      field(form, uiText("ai_cli.command-line-tool"), select);
      const r = await ask({ kind: 'cli-tools', title: uiText("ai_cli.run-ai-tool"), body: form, cancel: 'cancel',
        buttons: [{ id: 'cancel', label: uiText("ai_cli.cancel") }, { id: 'manage', label: uiText("ai_cli.manage-templates") }, { id: 'next', label: uiText("ai_cli.use-this-tool"), primary: true }] });
      if (r.id === 'cancel') return;
      if (r.id === 'manage') { await manageTemplates(); continue; }
      lastTool = select.value;
      break;
    }
    const valid = () => !cm.v.disposed && cm.path === path && (cm.v.dirty ? cm.v.text() : null) === text;
    if (!valid()) throw new Error(uiText("ai_cli.document-has-changed-re-select-tool"));
    const p = await invoke('ai_cli_prepare', { path, tool: lastTool, pageHash: cm.v.dirty ? null : cm.v.data.hash, locs: cm.v.dirty ? {} : cm.aiLocs() });
    pending = p.id;
    if (p.warning) toast(p.warning, { error: true });
    const answer = p.trusted ? { ok: true, remember: false } : await confirm(p);
    if (!answer.ok) return;
    if (!valid()) throw new Error(uiText("ai_cli.document-has-changed-re-select-tool"));
    const session = await beginReview(cm, true);
    if (!valid()) throw new Error(uiText("ai_cli.document-has-changed-re-select-tool"));
    cm.v.aiReview = session;
    const view = panel(p);
    active = p.id;
    pending = null;
    const output = new window.__TAURI__.core.Channel();
    output.onmessage = chunks => view.append(chunks);
    try {
      const result = await invoke('ai_cli_start', { id: p.id, confirmed: !p.trusted, remember: answer.remember, output });
      await finishReview(session).catch(fail);
      view.done(result, null, cm.v);
    } catch (e) { view.done(null, e); }
    finally { session.running = false; }
  } catch (e) { toast(String(e), { error: true, ms: 6500 }); }
  finally {
    if (pending) await invoke('ai_cli_stop', { id: pending }).catch(() => {});
    active = null;
    selecting = false;
  }
}
