// F5-04 AI 工具一键配置对话框 + F4.1 AI 作者显示名与提示词 MCP 提醒设置
// - 检测本机 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 的配置状态
// - 展示要写入或移除的行级差异（diff），用户确认后再备份原配置并原子写入
// - 支持配置 settings.ai.agentNames（自定义 AI 作者显示名）与 settings.ai.promptMcpHint（提示词 {mcp} 开关）
import { invoke } from './ipc.js';
import { manageTemplates } from './ai_cli.js';
import { el, toast } from './util.js';
import { ask } from './dialog.js';
import { settings, setSettings } from './settings.js';
import { writeClip } from './comments.js';
import { AGENT_ICONS, AGENT_DEFAULTS } from './cards.js';

const STATUS_LABELS = {
  configured: '已配置',
  disabled: '已禁用',
  disabled_stale: '已禁用 · 路径已变更',
  stale: '路径已变更',
  not_configured: '未配置',
  error: '配置有误',
};

const HINT_MODES = [
  { id: 'auto', label: '自动（本机已配置任意 AI 工具的 MCP 时启用）' },
  { id: 'always', label: '总是启用（提示词始终附带 MCP 工具提示）' },
  { id: 'never', label: '关闭（提示词不包含 MCP 工具提示）' },
];

function copyText(text, okMsg = '已复制到剪贴板') {
  return writeClip(text).then(
    () => toast(okMsg, { ms: 1600 }),
    () => toast('复制失败', { error: true }),
  );
}

/** 打开「配置 AI 工具（MCP）」对话框（欢迎文档按钮、帮助菜单、主菜单 交给 AI → 配置 AI 工具） */
export async function aiSetupDialog({ canCopyPrompt = false, onCopyPrompt, onPromptTemplate } = {}) {
  const wrap = el('div', 'ai-setup');

  const lead = el('p', 'ai-guide-lead', {
    text: 'Postil 不内置模型、不要求填 API Key。通过内置 MCP Server（postil mcp），Claude Code、Codex、Cursor、Windsurf、Gemini CLI 等工具可以直接读取批注、回复并解决批注、获取你的当前阅读上下文并执行渲染校验。',
  });

  // MCP 启动命令条
  const cmdBar = el('div', 'ai-cmd-bar');
  const cmdLabel = el('span', 'ai-cmd-label', { text: 'MCP 命令' });
  const cmdCode = el('code', 'ai-cmd-code', { text: '正在检测…' });
  const cmdCopy = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'copy-cmd', text: '复制命令' });
  cmdBar.append(cmdLabel, cmdCode, cmdCopy);

  // 工具检测列表 + 差异预览区
  const secHead = el('div', 'ai-sec-head');
  const secTitle = el('h3', 'ai-guide-h', { text: '一键配置本机 AI 工具（MCP）' });
  const refreshBtn = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'refresh', text: '重新检测' });
  secHead.append(secTitle, refreshBtn);

  const toolsBox = el('div', 'ai-tools');
  toolsBox.append(el('div', 'ai-loading', { text: '正在检测本机已安装的 AI 工具…' }));

  const previewBox = el('div', 'ai-diff-panel');
  previewBox.hidden = true;

  // 高级设置：AI 作者重命名与提示词 {mcp} 提醒
  const adv = el('details', 'ai-adv-sec');
  adv.append(el('summary', 'ai-adv-summary', { text: 'AI 作者显示名与提示词 {mcp} 提醒设置' }));
  const advBody = el('div', 'ai-adv-body');

  const hintRow = el('div', 'ai-hint-row');
  hintRow.append(el('label', 'ai-hint-label', { text: '提示词 {mcp} 说明' }));
  const hintSel = el('select', 'ai-hint-select', { 'aria-label': '提示词 MCP 提醒模式' });
  const curHint = (settings.ai && settings.ai.promptMcpHint) || 'auto';
  for (const m of HINT_MODES) {
    const opt = el('option', '', { value: m.id, text: m.label });
    if (m.id === curHint) opt.selected = true;
    hintSel.append(opt);
  }
  hintSel.addEventListener('change', async () => {
    try {
      await setSettings({ ai: { promptMcpHint: hintSel.value } });
      toast('已更新提示词 MCP 提醒设置', { ms: 1600 });
    } catch (e) {
      toast(String(e), { error: true });
    }
  });
  hintRow.append(hintSel);

  const namesTitle = el('div', 'ai-names-title', {
    text: '自定义 AI 工具在批注卡片中的显示名（留空使用工具默认名称）：',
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
  const saveNamesBtn = el('button', 'ai-mini-btn primary', { type: 'button', 'data-ai-act': 'save-names', text: '保存显示名' });
  const saveNames = async () => {
    const agentNames = {};
    for (const [id, inp] of nameInputs) {
      agentNames[id] = inp.value.trim();
    }
    try {
      await setSettings({ ai: { agentNames } });
      toast('已保存 AI 作者显示名', { ms: 1600 });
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
  ways.append(el('summary', 'ai-adv-summary', { text: '零配置协作方式：复制为提示词 / 审阅文件 / 命令行' }));
  const cards = el('div', 'ai-guide-cards');
  for (const [h, desc] of [
    ['1. 复制为提示词（Ctrl+Shift+C）', '把待处理批注按「必改 → 修改建议 → 提问 → 其他意见 → 全文意见」整理成结构化清单，直接粘贴给任意 AI 工具。配置 MCP 后会自动提醒 AI 调工具回复与解决。'],
    ['2. 审阅文件双向同步（.review.md）', '在批注栏点「审阅文件 ▾ → 生成审阅文件」，对 AI 说「按 <文件名>.review.md 修改」。AI 勾选 [x] 并写下「处理说明：…」后会自动同步回批注线程。'],
    ['3. 命令行 postil review 与 postil mcp', '终端可执行 postil review <文件> 输出提示词，或 postil mcp 启动 stdio MCP 服务，不启动界面即可集成到脚本与 Agent。'],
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
    if (report && report.mcpCommand) copyText(report.mcpCommand, '已复制 MCP 启动命令');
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
      el('div', 'ai-diff-title', { text: `${isInstall ? '预览写入' : '预览移除'}：${pv.toolName}` }),
      el('code', 'ai-diff-path', { text: pv.configPath }),
    );
    const note = el('div', 'ai-diff-note', {
      text: !pv.changed
        ? '配置文件已是目标状态，无需修改。'
        : pv.exists
          ? '确认后将先在同目录自动备份原配置文件（.postil-bak-时间戳），再原子替换，保留其余配置项与注释。'
          : '目标配置文件尚未存在，确认后将新建文件。',
    });

    const diffView = el('div', 'ai-diff-view', { role: 'region', 'aria-label': '配置差异预览' });
    if (!pv.diff || !pv.diff.length) {
      diffView.append(el('div', 'ai-diff-empty', { text: '（无行级变更）' }));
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
    const cancelBtn = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'cancel-preview', text: '返回' });
    cancelBtn.addEventListener('click', hidePreview);
    const applyBtn = el('button', `ai-mini-btn ${isInstall ? 'primary' : 'danger'}`, {
      type: 'button',
      'data-ai-act': 'confirm-apply',
      text: isInstall ? '确认备份并写入' : '确认备份并移除',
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
        const bakHint = res.backupPath ? '（已自动备份原配置）' : '';
        toast(
          isInstall
            ? `已为 ${pv.toolName} 配置 Postil MCP${bakHint}`
            : `已从 ${pv.toolName} 移除 Postil MCP${bakHint}`,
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
        el('span', `ai-badge ${t.installed ? 'det' : 'undet'}`, { text: t.installed ? '已检测到' : '未检测到' }),
        el('span', `ai-badge st-${t.status}`, { text: STATUS_LABELS[t.status] || t.status }),
      );
      const meta = el('div', 'ai-tool-meta');
      meta.append(el('code', 'ai-tool-path', { text: t.configPath, title: t.configPath }));
      if (t.docNote) meta.append(el('span', 'ai-tool-note', { text: t.docNote }));
      left.append(head, meta);
      if (t.error) {
        left.append(el('div', 'ai-tool-err', { text: `${t.error}（为免覆盖已禁止写入）` }));
      } else if (['stale', 'disabled_stale'].includes(t.status) && t.currentCommand) {
        left.append(el('div', 'ai-tool-warn', { text: `当前指向旧路径：${t.currentCommand}` }));
      }
      if (t.cliCommand) {
        const cli = el('div', 'ai-tool-cli');
        cli.append(
          el('span', 'ai-tool-cli-label', { text: '官方 CLI：' }),
          el('code', 'ai-tool-cli-code', { text: t.cliCommand }),
        );
        const cp = el('button', 'ai-link-btn', { type: 'button', 'data-ai-act': 'copy-cli', text: '复制' });
        cp.addEventListener('click', () => copyText(t.cliCommand, `已复制 ${t.name} 配置命令`));
        cli.append(cp);
        left.append(cli);
      }

      const acts = el('div', 'ai-tool-acts');
      if (t.status === 'error') {
        const b = el('button', 'ai-mini-btn', { type: 'button', text: '无法写入', disabled: 'true' });
        b.disabled = true;
        acts.append(b);
      } else if (['configured', 'disabled'].includes(t.status)) {
        const rm = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'preview-remove', text: '移除配置' });
        rm.addEventListener('click', () => openPreview(t.id, 'remove'));
        acts.append(rm);
      } else if (['stale', 'disabled_stale'].includes(t.status)) {
        const up = el('button', 'ai-mini-btn primary', { type: 'button', 'data-ai-act': 'preview-install', text: '更新路径' });
        up.addEventListener('click', () => openPreview(t.id, 'install'));
        const rm = el('button', 'ai-mini-btn', { type: 'button', 'data-ai-act': 'preview-remove', text: '移除' });
        rm.addEventListener('click', () => openPreview(t.id, 'remove'));
        acts.append(up, rm);
      } else {
        const add = el('button', `ai-mini-btn${t.installed ? ' primary' : ''}`, {
          type: 'button',
          'data-ai-act': 'preview-install',
          text: '配置 MCP',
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
      toolsBox.replaceChildren(el('div', 'ai-tool-err', { text: `检测本机 AI 工具失败：${e}` }));
    }
  }

  refreshBtn.addEventListener('click', () => { hidePreview(); loadStatus(); });
  loadStatus();

  const buttons = [];
  if (canCopyPrompt) buttons.push({ id: 'copy', label: '复制当前批注为提示词' });
  buttons.push({ id: 'cli', label: '命令行模板与确认…' }, { id: 'tpl', label: '编辑提示词模板…' });
  buttons.push({ id: 'ok', label: '关闭', primary: true });

  const r = await ask({
    kind: 'ai-setup',
    title: '配置 AI 工具',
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
