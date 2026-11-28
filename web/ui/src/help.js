// F13（0.5 范围）：帮助菜单、快捷键一览（PRD §9.3）、配置 AI 工具引导（欢迎文档按钮）、关于 Postil 与一页纸隐私说明（PRD §6.4）
import { el } from './util.js';
import { ask } from './dialog.js';
import { showMenu } from './menu.js';
import { VERSION } from './version.js';

/** 0.5 已生效的默认快捷键一览（对照 PRD §9.3） */
export const SHORTCUT_GROUPS = [
  {
    title: '阅读与导航',
    items: [
      ['阅读 ⇄ 源码', ['Ctrl+E']],
      ['开关分屏预览', ['Ctrl+\\']],
      ['开关左侧栏（阅读模式）', ['Ctrl+B']],
      ['页内查找', ['Ctrl+F']],
      ['下一个 / 上一个查找结果', ['F3', 'Shift+F3']],
      ['站内跳转后退 / 前进', ['Alt+←', 'Alt+→']],
      ['放大 / 缩小 / 恢复 100%', ['Ctrl+=', 'Ctrl+-', 'Ctrl+0']],
    ],
  },
  {
    title: '标签与窗口',
    items: [
      ['打开文件', ['Ctrl+O']],
      ['打开文件夹作为工作区', ['Ctrl+Shift+O']],
      ['新建标签', ['Ctrl+N']],
      ['新建窗口', ['Ctrl+Shift+N']],
      ['关闭当前标签', ['Ctrl+W', 'Ctrl+F4']],
      ['重新打开关闭的标签', ['Ctrl+Shift+T']],
      ['切换标签', ['Ctrl+Tab', 'Ctrl+Shift+Tab']],
      ['切到第 1–8 / 最后标签', ['Ctrl+1–9']],
    ],
  },
  {
    title: '源码编辑',
    items: [
      ['保存', ['Ctrl+S']],
      ['另存为', ['Ctrl+Shift+S']],
      ['查找并替换（源码模式）', ['Ctrl+H']],
      ['转到指定行', ['Ctrl+G']],
    ],
  },
  {
    title: '批注与交给 AI',
    items: [
      ['新建批注', ['Ctrl+Alt+M']],
      ['复制为提示词', ['Ctrl+Shift+C']],
      ['下一条 / 上一条批注（阅读）', ['Alt+↓', 'Alt+↑']],
      ['撤销批注解决 / 删除（阅读）', ['Ctrl+Z']],
      ['提交 / 取消批注编辑', ['Ctrl+Enter', 'Esc']],
      ['批注卡片聚焦时回复 / 解决 / 删除', ['R', 'E', 'Delete']],
    ],
  },
  {
    title: '导出、设置与帮助',
    items: [
      ['复制全文为长图', ['Ctrl+Shift+I']],
      ['打印', ['Ctrl+P']],
      ['打开设置文件（settings.json）', ['Ctrl+,']],
      ['快捷键一览', ['F1']],
    ],
  },
];

/** 打开「快捷键一览」对话框（F1 / 帮助菜单） */
export async function shortcutsDialog() {
  const wrap = el('div', 'sc-wrap');
  const grid = el('div', 'sc-grid');
  for (const g of SHORTCUT_GROUPS) {
    const sec = el('section', 'sc-sec');
    sec.append(el('h3', 'sc-title', { text: g.title }));
    const list = el('ul', 'sc-list');
    for (const [name, keys] of g.items) {
      const li = el('li', 'sc-row');
      li.append(el('span', 'sc-name', { text: name }));
      const ks = el('span', 'sc-keys');
      keys.forEach((k, i) => {
        if (i > 0) ks.append(el('span', 'sc-sep', { text: '/' }));
        ks.append(el('kbd', 'sc-kbd', { text: k }));
      });
      li.append(ks);
      list.append(li);
    }
    sec.append(list);
    grid.append(sec);
  }
  const foot = el('div', 'sc-note');
  foot.append(
    el('p', '', { text: '说明：Ctrl+B 在阅读模式下开关侧栏，在源码模式下留给加粗；Alt+↓ / Alt+↑ 在源码模式下留给移动行。' }),
    el('p', '', { text: '后续计划：快捷键自定义与 Notepad++ / VS Code / Typora 三套预设将在 0.8 提供；下一处改动（N / Shift+N）在 0.6、演示模式（F5）与专注模式（F11）在 0.9、命令面板（Ctrl+Shift+P）在 1.0 提供。' }),
  );
  wrap.append(grid, foot);
  await ask({
    kind: 'shortcuts',
    title: '默认快捷键一览',
    wide: true,
    body: wrap,
    buttons: [{ id: 'ok', label: '关闭', primary: true }],
    cancel: 'ok',
  });
}

/** 欢迎文档「一键配置 AI 工具」按钮 / 帮助菜单入口 */
export async function aiSetupDialog({ canCopyPrompt = false, onCopyPrompt, onPromptTemplate } = {}) {
  const wrap = el('div', 'ai-guide');
  const intro = el('p', 'ai-guide-lead', {
    text: 'Postil 不内置模型、不要求填 API Key，也不绑定任何一家 AI，通过开放文件和提示词与 Claude Code、Codex、Cursor、Windsurf、Gemini CLI 等所有 AI 工具协作。',
  });
  const nowTitle = el('h3', 'ai-guide-h', { text: '当前版本（0.5）无需配置，立即可用' });
  const cards = el('div', 'ai-guide-cards');
  const items = [
    ['1. 复制为提示词（Ctrl+Shift+C）', '把待处理批注按「必改 → 修改建议 → 提问 → 其他意见 → 全文意见」整理成结构化清单，直接粘贴给任意 AI 工具。'],
    ['2. 审阅文件双向同步（.review.md）', '在批注栏点「审阅文件 ▾ → 生成审阅文件」，对 AI 说「按 <文件名>.review.md 修改」。AI 勾选 [x] 并写下「处理说明：…」后会自动同步回批注线程。'],
    ['3. 命令行 postil review', '终端执行 postil review <文件> 输出提示词，或加 --format review-md 生成审阅文件，不启动界面即可集成到脚本与 Agent。'],
  ];
  for (const [h, desc] of items) {
    const card = el('div', 'ai-guide-card');
    card.append(el('div', 'ai-guide-card-t', { text: h }), el('p', 'ai-guide-card-p', { text: desc }));
    cards.append(card);
  }
  const next = el('div', 'ai-guide-next');
  next.append(
    el('div', 'ai-guide-next-t', { text: '0.6 即将提供：MCP Server 与本机 AI 工具一键配置' }),
    el('p', '', {
      text: '将支持 postil mcp 实时闭环，以及自动检测并一键写入 Claude Code、Codex、Cursor、Windsurf、Gemini CLI 的 MCP 配置（写入前展示差异并自动备份原配置）。',
    }),
  );
  wrap.append(intro, nowTitle, cards, next);

  const buttons = [];
  if (canCopyPrompt) buttons.push({ id: 'copy', label: '复制当前批注为提示词' });
  buttons.push({ id: 'tpl', label: '编辑提示词模板…' });
  buttons.push({ id: 'ok', label: '知道了', primary: true });

  const r = await ask({
    kind: 'ai-setup',
    title: '配置 AI 工具',
    wide: true,
    body: wrap,
    buttons,
    cancel: 'ok',
  });
  if (r.id === 'copy' && onCopyPrompt) onCopyPrompt();
  else if (r.id === 'tpl' && onPromptTemplate) onPromptTemplate();
  return r.id;
}

/** 关于 Postil 与一页纸隐私说明（PRD §6.4） */
export async function aboutDialog({ dataDir = '', portable = false, onOpenDataDir, onOpenWelcome, onOpenSettings } = {}) {
  const wrap = el('div', 'about-wrap');
  const hero = el('div', 'about-hero');
  const mark = el('div', 'about-mark', { 'aria-hidden': 'true' });
  mark.innerHTML = '<svg viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="14" fill="#1e4b85"/><rect x="13" y="11" width="29" height="42" rx="5" fill="#ffffff"/><rect x="18" y="19" width="21" height="3.2" rx="1.6" fill="#c3ccd8"/><rect x="18" y="26" width="17" height="3.2" rx="1.6" fill="#f7b933"/><rect x="18" y="33" width="21" height="3.2" rx="1.6" fill="#c3ccd8"/><rect x="18" y="40" width="15" height="3.2" rx="1.6" fill="#c3ccd8"/><path d="M39 21h15a4 4 0 0 1 4 4v11a4 4 0 0 1-4 4H45l-6 5.5V40h0a4 4 0 0 1-4-4V25a4 4 0 0 1 4-4z" fill="#f7b933"/><rect x="41" y="27" width="11" height="2.8" rx="1.4" fill="#6b3e00"/><rect x="41" y="32.5" width="8" height="2.8" rx="1.4" fill="#6b3e00"/></svg>';
  const info = el('div', 'about-info');
  info.append(
    el('div', 'about-name', { text: `Postil v${VERSION}` }),
    el('div', 'about-tag', { text: 'AI 写的 Markdown，在这里读、批、改、发。' }),
  );
  hero.append(mark, info);

  const meta = el('dl', 'about-meta');
  const rows = [
    ['开源许可证', 'GPL-3.0-only（第三方许可证随包附在 THIRD-PARTY-NOTICES.txt）'],
    ['运行模式', portable ? '便携模式（数据保存在程序旁的 data\\ 目录）' : '标准模式（数据保存在当前用户配置目录）'],
    ['数据目录', dataDir || '—'],
  ];
  for (const [k, v] of rows) {
    meta.append(el('dt', '', { text: k }), el('dd', k === '数据目录' ? 'about-path' : '', { text: v }));
  }

  const priv = el('section', 'about-privacy');
  priv.append(el('h3', '', { text: '隐私说明' }));
  const ul = el('ul', '');
  for (const line of [
    '不收集任何数据：没有遥测、没有使用统计、没有账号登录，也不会上传任何文档或批注内容。',
    '完全本地存储：文档为普通 .md，批注默认保存在同目录 .postil/ 下的可读 JSON（也可切换为原文模式，以 HTML 注释写入文档），会话与设置仅存在本机数据目录；卸载后所有数据依然完整可用。',
    '文档包含 HTTP 或 HTTPS 远程图片时，阅读器会自动向图片来源站点请求图片，站点可获得 IP 地址等常规请求信息。普通网页链接在点击后交给系统浏览器打开。Postil 不收集使用统计，也不上传文档或批注。',
    '本地安全边界：Markdown 内的 HTML 经过严格清洗；页面仅可读取已打开文档所在目录与当前工作区里的本地资源；自定义协议链接打开前必须经你确认。',
  ]) {
    ul.append(el('li', '', { text: line }));
  }
  priv.append(ul);
  wrap.append(hero, meta, priv);

  const r = await ask({
    kind: 'about',
    title: '关于 Postil',
    wide: true,
    body: wrap,
    buttons: [
      { id: 'data', label: '打开数据目录' },
      { id: 'settings', label: '设置文件' },
      { id: 'welcome', label: '欢迎文档' },
      { id: 'ok', label: '关闭', primary: true },
    ],
    cancel: 'ok',
  });
  if (r.id === 'data' && onOpenDataDir) onOpenDataDir();
  else if (r.id === 'settings' && onOpenSettings) onOpenSettings();
  else if (r.id === 'welcome' && onOpenWelcome) onOpenWelcome();
  return r.id;
}

/** 帮助子菜单（主菜单 ⋯ → 帮助…，PRD F13-01） */
export function helpMenu(at, opts, { portable = false, onWelcome, onResetWelcome, onShortcuts, onAiSetup, onFileTypes, onOpenSettings, onOpenDataDir, onAbout } = {}) {
  showMenu([
    { title: '入门与引导' },
    { label: '欢迎文档', note: '功能演示', action: onWelcome },
    { label: '重置欢迎文档…', note: '恢复示例批注', action: onResetWelcome },
    { sep: true },
    { label: '快捷键一览…', kbd: 'F1', action: onShortcuts },
    { label: '配置 AI 工具…', action: onAiSetup },
    { label: '设为默认打开方式…', action: onFileTypes },
    { sep: true },
    { title: '设置与数据' },
    { label: '打开设置文件', kbd: 'Ctrl+,', note: 'settings.json', action: onOpenSettings },
    { label: '打开数据目录', note: portable ? '便携模式' : '', action: onOpenDataDir },
    { sep: true },
    { label: '关于 Postil 与隐私说明…', note: `v${VERSION}`, action: onAbout },
  ], at, opts);
}
