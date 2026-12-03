// F5-04 AI 工具一键配置对话框 + F4.1 AI 作者显示名与提示词 MCP 提醒设置
// - 检测本机 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 的配置状态
// - 展示要写入或移除的行级差异（diff），用户确认后再备份原配置并原子写入
// - 支持配置 settings.ai.agentNames（自定义 AI 作者显示名）与 settings.ai.promptMcpHint（提示词 {mcp} 开关）
import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { manageTemplates } from './ai_cli.js';
import { el, toast } from './util.js';
import { ask } from './dialog.js';
import { settings, setSettings } from './settings.js';
import { writeClip } from './comments.js';
import { AGENT_ICONS, AGENT_DEFAULTS } from './cards.js';

const STATUS_LABELS = {
  get configured() { return uiText("ai_setup.configured"); },
  get disabled() { return uiText("ai_setup.disabled"); },
  get disabled_stale() { return uiText("ai_setup.disabled-path-changed"); },
  get stale() { return uiText("ai_setup.path-changed"); },
  get not_configured() { return uiText("ai_setup.unconfigured"); },
  get error() { return uiText("ai_setup.the-configuration-is-wrong"); },
};

const HINT_MODES = [
  { id: 'auto', get label() { return uiText("ai_setup.automatic-when-any-ai-tool-has-postil"); } },
  { id: 'always', get label() { return uiText("ai_setup.always-include-mcp-instructions-in-every-prompt"); } },
  { id: 'never', get label() { return uiText("ai_setup.off-omit-mcp-instructions"); } },
];

function copyText(text, okMsg = uiText("ai_setup.copied-to-clipboard")) {
  return writeClip(text).then(
    () => toast(okMsg, { ms: 1600 }),
    () => toast(uiText("ai_setup.copy-failed"), { error: true }),
  );
}

/** 打开「配置 AI 工具（MCP）」对话框（欢迎文档按钮、帮助菜单、主菜单 交给 AI → 配置 AI 工具） */
export async function aiSetupDialog({ canCopyPrompt = false, onCopyPrompt, onPromptTemplate } = {}) {
  const wrap = el('div', 'ai-setup');

  const lead = el('p', 'ai-guide-lead', {
    text: uiText("ai_setup.postil-does-not-have-an-internal-model"),
  });

  // MCP 启动命令条
  const cmdBar = el('div', 'ai-cmd-bar');
  const cmdLabel = el('span', 'ai-cmd-label', { text: uiText("ai_setup.mcp-command") });
  const cmdCode = el('code', 'ai-cmd-code', { text: uiText("ai_setup.testing") });
  const cmdCopy = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'copy-cmd', text: uiText("ai_setup.copy-command") });
  cmdBar.append(cmdLabel, cmdCode, cmdCopy);

  // 工具检测列表 + 差异预览区
  const secHead = el('div', 'ai-sec-head');
  const secTitle = el('h3', 'ai-guide-h', { text: uiText("ai_setup.one-click-configuration-machine-ai-tool-mcp") });
  const refreshBtn = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'refresh', text: uiText("ai_setup.retest") });
  secHead.append(secTitle, refreshBtn);

  const toolsBox = el('div', 'ai-tools');
  toolsBox.append(el('div', 'ai-loading', { text: uiText("ai_setup.testing-for-installed-ai-tools") }));

  const previewBox = el('div', 'ai-diff-panel');
  previewBox.hidden = true;

  // 高级设置：AI 作者重命名与提示词 {mcp} 提醒
  const adv = el('details', 'ai-adv-sec');
  adv.append(el('summary', 'ai-adv-summary', { text: uiText("ai_setup.ai-author-displays-name-and-hint-mcp") }));
  const advBody = el('div', 'ai-adv-body');

  const hintRow = el('div', 'ai-hint-row');
  hintRow.append(el('label', 'ai-hint-label', { text: uiText("ai_setup.phrasing-mcp-description") }));
  const hintSel = el('select', 'ai-hint-select', { 'aria-label': uiText("ai_setup.hint-mcp-alarm-mode") });
  const curHint = (settings.ai && settings.ai.promptMcpHint) || 'auto';
  for (const m of HINT_MODES) {
    const opt = el('option', '', { value: m.id, text: m.label });
    if (m.id === curHint) opt.selected = true;
    hintSel.append(opt);
  }
  hintSel.addEventListener('change', async () => {
    try {
      await setSettings({ ai: { promptMcpHint: hintSel.value } });
      toast(uiText("ai_setup.updated-hint-mcp-alarm-settings"), { ms: 1600 });
    } catch (e) {
      toast(String(e), { error: true });
    }
  });
  hintRow.append(hintSel);

  const namesTitle = el('div', 'ai-names-title', {
    text: uiText("ai_setup.custom-ai-tool-display-name-in-the"),
  });
  const namesGrid = el('div', 'ai-names-grid');
  const curNames = (settings.ai && settings.ai.agentNames) || {};
  const nameInputs = new Map();
  for (const [id, defName] of Object.entries(AGENT_DEFAULTS)) {
    const item = el('label', 'ai-name-item');
    const tag = el('span', 'ai-name-tag');
    const ico = el('span', `cmt-agent-ico agent-${id}`, { 'aria-hidden': 'true' });
    ico.innerHTML = AGENT_ICONS[id] || AGENT_ICONS.ai;
    tag.append(ico, el('span', '', { text: defName }));
    const inp = el('input', 'ai-name-input', {
      type: 'text',
      value: curNames[id] || '',
      placeholder: defName,
      maxlength: '40',
      'data-agent-input': id,
      spellcheck: 'false',
      autocomplete: 'off',
    });
    nameInputs.set(id, inp);
    item.append(tag, inp);
    namesGrid.append(item);
  }
  const namesFoot = el('div', 'ai-names-foot');
  const saveNamesBtn = el('button', 'ai-mini-btn primary', { type: 'button', 'data-ai-act': 'save-names', text: uiText("ai_setup.save-display-name") });
  const saveNames = async () => {
    const agentNames = {};
    for (const [id, inp] of nameInputs) {
      agentNames[id] = inp.value.trim();
    }
    try {
      await setSettings({ ai: { agentNames } });
      toast(uiText("ai_setup.saved-ai-author-display-name"), { ms: 1600 });
    } catch (e) {
      toast(String(e), { error: true });
    }
  };
  saveNamesBtn.addEventListener('click', saveNames);
  for (const inp of nameInputs.values()) {
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveNames();
      }
    });
  }
  namesFoot.append(saveNamesBtn);
  advBody.append(hintRow, namesTitle, namesGrid, namesFoot);
  adv.append(advBody);

  // 其他零配置协作方式摘要
  const ways = el('details', 'ai-ways-sec');
  ways.append(el('summary', 'ai-adv-summary', { text: uiText("ai_setup.zero-configure-collaboration-copy-as-a-reminder") }));
  const cards = el('div', 'ai-guide-cards');
  for (const [h, desc] of [
    [uiText("ai_setup.1-duplicate-as-a-reminder-ctrl-shift"), uiText("ai_setup.set-up-a-structured-list-of-comments")],
    [uiText("ai_setup.2-two-way-synchronization-of-reading-documents"), uiText("ai_setup.in-the-comment-column-revise-the-file")],
    [uiText("ai_setup.command-line-postil-review-with-postil-mcp"), uiText("ai_setup.terminals-can-execute-postil-review-output-prompts")],
  ]) {
    const card = el('div', 'ai-guide-card');
    card.append(el('div', 'ai-guide-card-t', { text: h }), el('p', 'ai-guide-card-p', { text: desc }));
    cards.append(card);
  }
  ways.append(cards);

  wrap.append(lead, cmdBar, secHead, toolsBox, previewBox, adv, ways);

  let report = null;
  let activePreview = null;
  let alive = true;

  cmdCopy.addEventListener('click', () => {
    if (report && report.mcpCommand) copyText(report.mcpCommand, uiText("ai_setup.copied-mcp-startup-command"));
  });

  function hidePreview() {
    activePreview = null;
    previewBox.hidden = true;
    previewBox.replaceChildren();
  }

  function renderPreview(pv) {
    activePreview = pv;
    previewBox.replaceChildren();
    const isInstall = pv.action === 'install';
    const head = el('div', 'ai-diff-head');
    head.append(
      el('div', 'ai-diff-title', { text: `${isInstall ? uiText("ai_setup.preview-writing") : uiText("ai_setup.preview-remove")}：${pv.toolName}` }),
      el('code', 'ai-diff-path', { text: pv.configPath }),
    );
    const note = el('div', 'ai-diff-note', {
      text: !pv.changed
        ? uiText("ai_setup.the-profile-is-already-in-target-status")
        : pv.exists
          ? uiText("ai_setup.after-confirmation-the-original-configuration-file-postil")
          : uiText("ai_setup.the-target-profile-does-not-yet-exist"),
    });

    const diffView = el('div', 'ai-diff-view', { role: 'region', 'aria-label': uiText("ai_setup.configure-variance-preview") });
    if (!pv.diff || !pv.diff.length) {
      diffView.append(el('div', 'ai-diff-empty', { text: uiText("ai_setup.no-step-change") }));
    } else {
      for (const line of pv.diff) {
        const row = el('div', `ai-diff-line ${line.kind}`);
        const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
        row.append(
          el('span', 'ai-diff-ln', { text: line.oldLine != null ? String(line.oldLine) : '' }),
          el('span', 'ai-diff-ln', { text: line.newLine != null ? String(line.newLine) : '' }),
          el('span', 'ai-diff-sign', { text: sign }),
          el('span', 'ai-diff-text', { text: line.text }),
        );
        diffView.append(row);
      }
    }

    const foot = el('div', 'ai-diff-foot');
    const cancelBtn = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'cancel-preview', text: uiText("ai_setup.back") });
    cancelBtn.addEventListener('click', hidePreview);
    const applyBtn = el('button', `ai-mini-btn ${isInstall ? 'primary' : 'danger'}`, {
      type: 'button',
      'data-ai-act': 'confirm-apply',
      text: isInstall ? uiText("ai_setup.confirm-backup-and-write") : uiText("ai_setup.confirm-backup-and-remove"),
    });
    if (!pv.changed) applyBtn.disabled = true;
    applyBtn.addEventListener('click', async () => {
      if (!activePreview) return;
      applyBtn.disabled = true;
      try {
        const res = await invoke('ai_mcp_apply', {
          toolId: pv.toolId,
          action: pv.action,
          expectHash: pv.expectHash,
        });
        if (!alive) return;
        const bakHint = res.backupPath ? uiText("ai_setup.auto-backed-original-configuration") : '';
        toast(
          isInstall
            ? uiText("ai_setup.configured-postil-mcp-for-1-2", pv.toolName, bakHint)
            : uiText("ai_setup.remove-postil-mcp-2-from-1", pv.toolName, bakHint),
          { ms: 3200 },
        );
        hidePreview();
        await loadStatus();
      } catch (e) {
        applyBtn.disabled = false;
        toast(String(e), { error: true, ms: 5000 });
      }
    });
    foot.append(cancelBtn, applyBtn);
    previewBox.append(head, note, diffView, foot);
    previewBox.hidden = false;
    previewBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  async function openPreview(toolId, action) {
    try {
      const pv = await invoke('ai_mcp_preview', { toolId, action });
      if (!alive) return;
      renderPreview(pv);
    } catch (e) {
      toast(String(e), { error: true, ms: 5000 });
    }
  }

  function renderTools(rep) {
    toolsBox.replaceChildren();
    cmdCode.textContent = rep.mcpCommand || 'postil mcp';
    for (const t of rep.tools || []) {
      const row = el('div', `ai-tool-row st-${t.status}${t.installed ? ' installed' : ''}`, {
        'data-tool-id': t.id,
        'data-tool-status': t.status,
      });

      const left = el('div', 'ai-tool-main');
      const head = el('div', 'ai-tool-head');
      const ico = el('span', `cmt-agent-ico agent-${t.id}`, { 'aria-hidden': 'true' });
      ico.innerHTML = AGENT_ICONS[t.id] || AGENT_ICONS.ai;
      head.append(
        ico,
        el('span', 'ai-tool-name', { text: t.name }),
        el('span', `ai-badge ${t.installed ? 'det' : 'undet'}`, { text: t.installed ? uiText("ai_setup.detected") : uiText("ai_setup.not-detected") }),
        el('span', `ai-badge st-${t.status}`, { text: STATUS_LABELS[t.status] || t.status }),
      );
      const meta = el('div', 'ai-tool-meta');
      meta.append(el('code', 'ai-tool-path', { text: t.configPath, title: t.configPath }));
      if (t.docNote) meta.append(el('span', 'ai-tool-note', { text: t.docNote }));
      left.append(head, meta);
      if (t.error) {
        left.append(el('div', 'ai-tool-err', { text: uiText("ai_setup.1-write-free-to-override", t.error) }));
      } else if (['stale', 'disabled_stale'].includes(t.status) && t.currentCommand) {
        left.append(el('div', 'ai-tool-warn', { text: uiText("ai_setup.current-pointing-to-old-path-1", t.currentCommand) }));
      }
      if (t.cliCommand) {
        const cli = el('div', 'ai-tool-cli');
        cli.append(
          el('span', 'ai-tool-cli-label', { text: uiText("ai_setup.official-cli") }),
          el('code', 'ai-tool-cli-code', { text: t.cliCommand }),
        );
        const cp = el('button', 'ai-link-btn', { type: 'button', 'data-ai-act': 'copy-cli', text: uiText("ai_setup.copy") });
        cp.addEventListener('click', () => copyText(t.cliCommand, uiText("ai_setup.copied-1-configuration-command", t.name)));
        cli.append(cp);
        left.append(cli);
      }

      const acts = el('div', 'ai-tool-acts');
      if (t.status === 'error') {
        const b = el('button', 'ai-mini-btn', { type: 'button', text: uiText("ai_setup.unable-to-write"), disabled: 'true' });
        b.disabled = true;
        acts.append(b);
      } else if (['configured', 'disabled'].includes(t.status)) {
        const rm = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'preview-remove', text: uiText("ai_setup.remove-configuration") });
        rm.addEventListener('click', () => openPreview(t.id, 'remove'));
        acts.append(rm);
      } else if (['stale', 'disabled_stale'].includes(t.status)) {
        const up = el('button', 'ai-mini-btn primary', { type: 'button', 'data-ai-act': 'preview-install', text: uiText("ai_setup.update-path") });
        up.addEventListener('click', () => openPreview(t.id, 'install'));
        const rm = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'preview-remove', text: uiText("ai_setup.remove") });
        rm.addEventListener('click', () => openPreview(t.id, 'remove'));
        acts.append(up, rm);
      } else {
        const add = el('button', `ai-mini-btn${t.installed ? ' primary' : ''}`, {
          type: 'button',
          'data-ai-act': 'preview-install',
          text: uiText("ai_setup.configure-mcp"),
        });
        add.addEventListener('click', () => openPreview(t.id, 'install'));
        acts.append(add);
      }

      row.append(left, acts);
      toolsBox.append(row);
    }
  }

  async function loadStatus() {
    try {
      report = await invoke('ai_mcp_status');
      if (!alive) return;
      renderTools(report);
    } catch (e) {
      if (!alive) return;
      toolsBox.replaceChildren(el('div', 'ai-tool-err', { text: uiText("ai_setup.failed-to-detect-local-ai-tool-1", e) }));
    }
  }

  refreshBtn.addEventListener('click', () => { hidePreview(); loadStatus(); });
  loadStatus();

  const buttons = [];
  if (canCopyPrompt) buttons.push({ id: 'copy', label: uiText("ai_setup.copy-the-current-comment-as-a-reminder") });
  buttons.push({ id: 'cli', label: uiText("ai_setup.command-template-and-confirmation") }, { id: 'tpl', label: uiText("ai_setup.edit-phrasing-template") });
  buttons.push({ id: 'ok', label: uiText("ai_cli.close"), primary: true });

  const r = await ask({
    kind: 'ai-setup',
    title: uiText("ai_setup.configure-ai-tools"),
    wide: true,
    body: wrap,
    buttons,
    cancel: 'ok',
  });
  alive = false;
  if (r.id === 'copy' && onCopyPrompt) onCopyPrompt();
  else if (r.id === 'tpl' && onPromptTemplate) onPromptTemplate();
  else if (r.id === 'cli') await manageTemplates();
  return r.id;
}
