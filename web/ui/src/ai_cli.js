// F5.4 从批注发起命令行审阅。宿主负责生成并锁定待执行的参数，页面只选择、确认和展示。
import { invoke } from './ipc.js';
import { ask } from './dialog.js';
import { el, basename, toast } from './util.js';
import { settings, setSettings } from './settings.js';
import { writeClip } from './comments.js';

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
  const select = el('select', 'dlg-input', { 'aria-label': 'AI 工具' });
  for (const [id, name] of items) select.append(el('option', '', { value: id, text: name }));
  if (items.some(([id]) => id === current)) select.value = current;
  return select;
}

export async function manageTemplates() {
  const form = el('div', 'cli-fields');
  const select = field(form, '自定义模板', toolSelect([['', '添加新工具…'], ...custom().map(([id, t]) => [id, t.name])], ''));
  const name = field(form, '工具名称', el('input', 'dlg-input'));
  const program = field(form, '可执行程序或解释器（名称或绝对路径）', el('input', 'dlg-input', { spellcheck: 'false' }));
  const args = field(form, '参数（每行一个，路径无需加引号）', el('textarea', 'dlg-input cli-mono', { rows: 4, spellcheck: 'false' }));
  const stdin = field(form, '标准输入（留空表示不传内容）', el('textarea', 'dlg-input cli-mono', { rows: 2, spellcheck: 'false' }));
  const encoding = field(form, '输出编码', el('select', 'dlg-input'));
  for (const [value, text] of [['utf-8', 'UTF-8'], ['gbk', 'GBK（简体中文）']]) {
    encoding.append(el('option', '', { value, text }));
  }
  form.append(el('p', 'dlg-detail', { text: '参数和标准输入支持 {prompt} 审阅意见、{file} 文件路径、{dir} 文档目录、{workspace} 工作目录。长提示词建议放在标准输入。' }));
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
    const r = await ask({ kind: 'cli-templates', title: 'AI 命令行模板', body: form, wide: true, cancel: 'cancel',
      buttons: [{ id: 'cancel', label: '取消' }, { id: 'reset', label: '恢复每次确认' }, { id: 'delete', label: '删除模板' }, { id: 'save', label: '保存', primary: true }] });
    try {
      if (r.id === 'cancel') return;
      if (r.id === 'reset') {
        await setSettings({ ai: { commandTrust: null } });
        toast('所有工具和工作区已恢复每次确认');
        return;
      }
      if (r.id === 'delete' && !select.value) { toast('请选择要删除的自定义工具'); continue; }
      if (r.id === 'save' && (!name.value.trim() || !program.value.trim())) { toast('请填写工具名称和可执行程序'); continue; }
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
      toast(value ? '已保存命令行模板' : '已删除命令行模板');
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
  form.append(el('p', 'cli-cwd', { text: '工作目录　' + p.cwd }), el('p', 'cli-cwd', { text: '文档　' + p.file + '　·　' + p.count + ' 条待处理批注' }));
  const preview = field(form, '可执行程序与参数', el('textarea', 'dlg-input cli-mono', { readonly: '', rows: 3, spellcheck: 'false' }));
  preview.value = command;
  if (p.stdin) {
    field(form, '标准输入', el('textarea', 'dlg-input cli-mono', { readonly: '', rows: 5, spellcheck: 'false' })).value = p.stdin;
  }
  const copy = el('button', 'ai-mini-btn', { type: 'button', text: '复制命令和工作目录' });
  copy.onclick = () => {
    writeClip(replayScript(p)).then(() => toast('已复制 PowerShell 命令'), e => toast(String(e), { error: true }));
  };
  const check = el('input', '', { type: 'checkbox' });
  const label = el('label', 'cli-remember');
  label.append(check, document.createTextNode('以后不再询问此工具（仅当前工作区）'));
  form.append(copy, el('p', 'cli-warning', { text: 'AI 工具可能修改文档以外的文件。' }), label);
  const r = await ask({ kind: 'cli-confirm', title: '运行 ' + p.tool, body: form, wide: true, cancel: 'cancel',
    buttons: [{ id: 'cancel', label: '取消' }, { id: 'run', label: '运行', primary: true }] });
  return { ok: r.id === 'run', remember: check.checked };
}

function panel(p) {
  document.querySelector('#ai-output')?.remove();
  const box = el('section', '', { id: 'ai-output', 'aria-label': 'AI 命令行输出' });
  const head = el('header', 'cli-head');
  const title = el('strong', '', { text: p.tool + ' · ' + basename(p.file), title: p.file });
  const state = el('span', 'cli-state', { role: 'status', text: '运行中' });
  const stop = el('button', 'ai-mini-btn', { type: 'button', text: '停止' });
  const close = el('button', 'ai-mini-btn', { type: 'button', text: '关闭' });
  close.hidden = true;
  const log = el('pre', 'cli-log', { tabindex: '0', 'aria-label': '标准输出和标准错误' });
  const summary = el('div', 'cli-result');
  const result = el('div', 'cli-scroll');
  result.append(log, summary);
  head.append(title, state, stop, close);
  box.append(head, result);
  document.querySelector('#statusbar').before(box);
  close.onclick = () => box.remove();
  stop.onclick = async () => {
    stop.disabled = true;
    state.textContent = '正在停止…';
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
    done(r, error) {
      stop.hidden = true;
      close.hidden = false;
      state.textContent = error ? '未完成' : r.stopped ? '已停止' : r.code === 0 ? '已完成' : '退出码 ' + (r.code ?? '未知');
      if (error) { summary.textContent = String(error); return; }
      const removed = r.removed ? '　·　已移除并记入历史 ' + r.removed + ' 条' : '';
      summary.append(el('p', '', { text: '已解决 ' + (r.resolved ?? '未知') + ' / ' + p.count + ' 条批注' + removed + '　·　工作目录内 ' + r.files.length + ' 个文件有变化' }));
      if (r.files.length) {
        const details = el('details');
        details.append(el('summary', '', { text: '查看变动文件' }), el('pre', '', { text: r.files.map(f => f.kind + '　' + f.path).join('\n') }));
        summary.append(details);
      }
      for (const warning of r.warnings) summary.append(el('p', 'cli-warning', { text: warning }));
      summary.scrollIntoView({ block: 'nearest' });
    },
  };
}

export async function runAi(cm) {
  if (active) { toast('本窗口已有 AI 任务正在运行'); return; }
  if (selecting || !cm?.canHandOff()) return;
  selecting = true;
  let pending;
  try {
    const path = cm.path;
    if (!(await cm.readyForAi('命令行提示词')) || cm.v.disposed || cm.path !== path) return;
    const text = cm.v.dirty ? cm.v.text() : null;
    for (;;) {
      const select = toolSelect([...builtin, ...custom().map(([id, t]) => [id, t.name])], lastTool);
      const form = el('div', 'cli-fields');
      field(form, '命令行工具', select);
      const r = await ask({ kind: 'cli-tools', title: '让 AI 处理', body: form, cancel: 'cancel',
        buttons: [{ id: 'cancel', label: '取消' }, { id: 'manage', label: '管理模板…' }, { id: 'next', label: '使用此工具', primary: true }] });
      if (r.id === 'cancel') return;
      if (r.id === 'manage') { await manageTemplates(); continue; }
      lastTool = select.value;
      break;
    }
    const valid = () => !cm.v.disposed && cm.path === path && (cm.v.dirty ? cm.v.text() : null) === text;
    if (!valid()) throw new Error('文档已变化，请重新选择工具');
    const p = await invoke('ai_cli_prepare', { path, tool: lastTool, pageHash: cm.v.dirty ? null : cm.v.data.hash, locs: cm.v.dirty ? {} : cm.aiLocs() });
    pending = p.id;
    if (p.warning) toast(p.warning, { error: true });
    const answer = p.trusted ? { ok: true, remember: false } : await confirm(p);
    if (!answer.ok) return;
    if (!valid()) throw new Error('文档已变化，请重新选择工具');
    const view = panel(p);
    active = p.id;
    pending = null;
    const output = new window.__TAURI__.core.Channel();
    output.onmessage = chunks => view.append(chunks);
    try {
      const result = await invoke('ai_cli_start', { id: p.id, confirmed: !p.trusted, remember: answer.remember, output });
      view.done(result);
    } catch (e) { view.done(null, e); }
  } catch (e) { toast(String(e), { error: true, ms: 6500 }); }
  finally {
    if (pending) await invoke('ai_cli_stop', { id: pending }).catch(() => {});
    active = null;
    selecting = false;
  }
}
