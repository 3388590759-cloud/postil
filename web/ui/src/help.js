// F13（0.5 范围）：帮助菜单、快捷键一览（PRD §9.3）、配置 AI 工具引导（欢迎文档按钮）、关于 Postil 与一页纸隐私说明（PRD §6.4）
import { el } from './util.js';
import { ask } from './dialog.js';
import { showMenu } from './menu.js';
import { VERSION } from './version.js';
export { aiSetupDialog } from './ai_setup.js';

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
      ['下一处 / 上一处改动（阅读）', ['N', 'Shift+N']],
      ['站内跳转后退 / 前进', ['Alt+←', 'Alt+→']],
      ['放大 / 缩小 / 恢复 100%', ['Ctrl+=', 'Ctrl+-', 'Ctrl+0']],
      ['演示模式', ['F5']],
      ['演示翻页 / 显示备注 / 退出', ['← / →', 'N', 'Esc']],
      ['专注模式', ['F11']],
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
      ['加粗 / 斜体 / 链接', ['Ctrl+B', 'Ctrl+I', 'Ctrl+K']],
      ['续写列表、引用 / 缩进、取消缩进', ['Enter', 'Tab', 'Shift+Tab']],
      ['选择下一个相同词', ['Ctrl+D']],
      ['增加光标 / 列选择', ['Ctrl+点击', 'Alt+拖动']],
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
    el('p', '', { text: '在主菜单的“编辑器”分组中可开启格式工具栏和 Vim 键位，也可设置粘贴图片目录。源码中按 Alt+↓ 或 Alt+↑ 可以移动行。' }),
    el('p', '', { text: '后续计划包括快捷键自定义、Notepad++ / VS Code / Typora 预设和命令面板（Ctrl+Shift+P）。' }),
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
    '不收集任何数据：没有遥测、没有使用统计、没有账号登录。',
    'Graphviz、思维导图与 ECharts 在本机绘制。PlantUML 默认关闭；可用本机 Java 和 JAR，或明确允许将 PlantUML 图块源码发送到你指定的服务器。',
    '使用「让 AI 处理」时，审阅意见会交给你选定的命令行工具。该工具按自己的账号、网络和数据设置处理内容。',
    '完全本地存储：文档为普通 .md，批注默认保存在同目录 .postil/ 下的可读 JSON（也可切换为原文模式，以 HTML 注释写入文档），会话与设置仅存在本机数据目录；卸载后所有数据依然完整可用。',
    '文档包含 HTTP 或 HTTPS 远程图片时，阅读器会自动向图片来源站点请求图片，站点可获得 IP 地址等常规请求信息。普通网页链接在点击后交给系统浏览器打开。',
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
