# Postil F13 设置、快捷键、欢迎文档与引导（0.5 范围）设计

> 对应 PRD §5 F13（0.5 范围 ◐：F13-01 欢迎文档，以及 0.5 阶段的默认快捷键一览、JSON 设置通道热重载、帮助菜单与 §6.4 关于/隐私说明）　｜　版本 0.5.0　｜　2026-11-28

## 1. 范围与现状

| 编号 | 需求 | 0.5 状态 |
|---|---|---|
| F13-01 | **欢迎文档**：首次启动打开内置 `欢迎使用 Postil.md`；展示所有渲染能力；内含两条示例批注；文末有“一键配置 AI 工具”“设为默认打开方式”两个按钮；随时可以从“帮助”菜单再次打开 | **完成**：内置文档、图标和两条示例批注编译进二进制，首次无参数启动时物化到 `<data_dir>/welcome/` 并打开；随时可从主菜单 `帮助…` 或起始页重新打开与重置 |
| F13-02 | **快捷键**：默认方案（§9.3）；自定义；三套预设；冲突提示 | **0.5 部分完成**：核对并补齐 §9.3 全部已上线功能的默认快捷键，新增 `F1` 呼出「默认快捷键一览」对话框和 `Ctrl+,` 打开设置文件；自定义、三套预设与冲突提示留给 0.8 |
| F13-03 | **设置界面**：图形界面加 JSON 文件双通道；分组 §8.7；搜索设置项 | **0.5 部分完成（JSON 通道闭环）**：`Ctrl+,` 或帮助菜单「打开设置文件」可打开 `settings.json`（不存在时自动按默认值写出）；在 Postil 内保存或外部修改 `settings.json` 后自动校验并热生效到所有窗口；语法错误保留旧设置并给出带行号的错误提示；图形设置界面留给 0.8 |
| F13-04 | **界面语言**：简体中文、English；跟随系统/手动切换；文案外置 | **0.5 预留**：`settings.json` 新增 `general.language`（`system` / `zh-CN` / `en`，默认 `system`）并纳入读写校验与向前兼容；外置翻译与完整双语界面切换留给 0.8 |
| §6.4 | **关于页与隐私政策**：一页纸隐私说明放在 README 和“关于”页里 | **完成**：正式「关于 Postil」对话框替代原有临时 toast，展示版本、GPL-3.0 许可证、运行模式与数据目录、一页纸隐私说明与快捷入口；同步更新根目录 `README.md` |

不在本次范围：F13-02 快捷键自定义与三套预设（0.8）、F13-03 图形设置界面与搜索（0.8）、F13-04 中英双语界面切换（0.8）、F13-05 完整无障碍与界面字号缩放（1.0）、F13-06 命令面板（1.0）。

## 2. 模块

| 文件 | 改动 |
|---|---|
| `host/assets/welcome/欢迎使用 Postil.md`、`comments.json`（新增） | 编译进 exe 的内置欢迎文档和两条示例批注（评论 `c_welcome_01` 含模拟 AI 回复线程、修改建议 `c_welcome_02` 带替换文本），复用 `host/icons/128x128@2x.png` 作为内置演示图片 |
| `host/src/welcome.rs`（新增） | 物化内置欢迎文档到 `<data_dir>/welcome/`：不覆盖用户改动（按 `.meta.json` 哈希识别未改动版本的自动升级）；重置时在 `.postil/.lock` 锁内恢复原文与示例批注并清理旧的 Postil 审阅文件 |
| `host/src/paths.rs` | 新增 `welcome_dir()`（`<data_dir>/welcome`） |
| `host/src/store.rs` | `Core::load` 在重命名损坏文件之前判定 `fresh_install`（`session.json` 与 `file-state.json` 均不存在），防止损坏会话误触发首次启动 |
| `host/src/wm.rs` | `startup` 在全新首次无参数启动时物化并打开欢迎文档，同时立即 `core.save_now()` 落盘会话，避免首屏即退后下次重复触发 |
| `host/src/settings.rs` | 新增 `general.language` 默认值与校验；新增 `load_strict`（剥离 BOM、语法错带行号报错、汇报是否有无效项回退）和 `ensure_file` |
| `host/src/docs.rs`、`host/src/commands.rs`、`host/src/main.rs` | `InitData` 增加 `welcomePath`、`settingsPath`；新增 `open_welcome`、`open_settings_file`、`reload_settings`、`open_data_dir`；`save_doc` 保存 `settings.json` 时通过 `SaveRes.notice` 返回热重载结果，避免 toast 竞争 |
| `web/ui/src/help.js`（新增） | 「帮助…」子菜单、`shortcutsDialog`（默认快捷键一览）、`aiSetupDialog`（配置 AI 工具引导）、`aboutDialog`（关于与一页纸隐私说明） |
| `web/ui/src/dialog.js` | 扩展结构化正文 `opts.body`、`opts.kind`、禁用按钮、长正文键盘滚动与 `Ctrl+C` 复制 |
| `web/ui/src/docview.js`、`main.js`、`save.js`、`startpage.js` | 安全识别内置欢迎文档（`.is-welcome`）并隔离 `data-welcome-act`；重置期间暂停自动保存防止竞态；`docsChanged` 在 `settings.json` 确有外部变更时热重载；新增 `F1`、`Ctrl+,` 快捷键与起始页「欢迎文档」按钮；导出/查找/批注/字数跳过 `.welcome-actions` |
| `web/ui/themes/app.css`、`print.css`、`web/ui/src/export.js` | 仅对 `.doc.is-welcome` 渲染文末按钮卡片；导出 HTML、富文本、长图与打印自动隐藏/移除 `.welcome-actions`；新增对话框正文、快捷键网格、AI 指引与关于页样式 |
| `tests/e2e/test_f13.py`（新增）、`tests/e2e/test_f8.py` | 新增 F13 11 项端到端测试；更新 F8 起始页测试先切新标签页再断言禁用导出 |

## 3. 关键设计决策

### 3.1 欢迎文档物化策略与「文件即数据」

- **为什么物化到 `<data_dir>/welcome/` 而不是内存虚拟页**：
  欢迎文档作为普通 `.md` 文件加上 `.postil/欢迎使用 Postil.md.comments.json` 旁路批注，使 F2 渲染、F3 源码编辑/分屏、F4 批注交互（应用修改建议、撤销、线程回复）、F5 复制提示词与审阅文件、F6 跟随重载、F8 导出、F9 文件树全部原生工作，零特判，且便携模式下自动位于 `data/welcome/`，不污染用户任何工作目录。
- **不改写用户改动（PRD 原则 2）**：
  `<data_dir>/welcome/.meta.json` 记录上次写入的内置文档与批注哈希。常规通过「帮助… → 欢迎文档」打开时：
  - 若文件缺失：完整重建文档、图标与两条示例批注；
  - 若文件未改动且新版 Postil 更新了内置内容：自动升级；
  - 若用户改过文档或删掉了示例批注：完整保留用户状态，绝不悄悄覆盖。
- **显式重置与审阅文件清理**：
  点「帮助… → 重置欢迎文档…」经二次确认后，重置期间暂停该标签自动保存，Rust 在 `.postil/.lock` 锁内重写原文、图标和两条示例批注，并清理同目录下由 Postil 生成的 `欢迎使用 Postil.review.md`（防止旧审阅文件里的 `[x]` 在下次加载时立刻把刚恢复的示例批注重新勾成已解决）。

### 3.2 首次启动判定边界

| 启动情形 | 行为 |
|---|---|
| 全新安装（无 `session.json` 且无 `file-state.json`），无命令行文件参数 | 打开内置 `欢迎使用 Postil.md`（默认窗宽 1120px ≥ 1100px，直接展示右侧批注栏的两条示例批注），并立即落盘会话 |
| 全新安装，但双击文件或命令行带参数启动（如 `postil 报告.md`） | 直接打开目标文件，不额外弹出欢迎文档干扰用户 |
| `session.json` 损坏被移作 `.bad-*` | 启动判定在改名之前完成，不算首次安装 |
| 关闭欢迎文档后退出再无参数重启 | 正常恢复会话（显示起始页），不再重复强制弹出；起始页和「帮助…」随时可重新打开 |

### 3.3 文末按钮的安全隔离

- `欢迎使用 Postil.md` 文末包含两个按钮：
  - **一键配置 AI 工具**：弹出「配置 AI 工具」对话框，给出 0.5 立即可用的三种协作方式（复制为提示词、审阅文件双向同步、`postil review` 命令行）和「复制当前批注为提示词」「编辑提示词模板…」快捷操作，并说明 0.6 将提供 MCP Server 与本机各 AI 工具一键配置。
  - **设为默认打开方式**：直接调用现有 Windows HKCU 文件关联（未注册时注册并唤起系统「默认应用」设置；已注册时在按钮旁弹出关联管理菜单）。
- **防伪造边界**：前端严格比对 `pathKey(tab.path) === pathKey(init.welcomePath)`，仅当当前标签确实是内置欢迎文档时才赋予 `.is-welcome` 样式并放行 `data-welcome-act` 点击。任何外部 `.md` 文件即使写入相同 HTML 按钮，点击后也不会触发对话框或注册表写入。另存为换路径后立即撤回 `.is-welcome`。
- **导出干净性**：离线 HTML、富文本、长图、PDF 与打印以及字数统计、页内查找、批注文本索引均排除 `.welcome-actions`。

### 3.4 `settings.json` JSON 通道热重载

- `Ctrl+,` 或「帮助… → 打开设置文件」若磁盘尚无 `settings.json`，先按当前有效设置格式化写出，再在新标签打开。
- 在 Postil 内按 `Ctrl+S` 保存 `settings.json` 时，`save_doc` 立刻调用 `load_strict` 校验并刷新内存设置、切换窗口标题栏明暗并广播 `postil://settings`，结果通过 `SaveRes.notice` 返回给 `save.js` 统一提示，避免与「已保存」提示互相覆盖。
- 若 JSON 语法有误，保留上次有效设置、绝不覆盖用户文件，并提示具体出错行号；在外部编辑器修改已打开的 `settings.json` 时，经文件监视确认磁盘变更后自动调用 `reload_settings` 同步生效。

## 4. 测试与验收

- **Rust 单元测试**：`cargo test` **101/101 通过**（新增 5 项：`welcome::builtin_welcome_doc_and_comments_are_valid`、`welcome::ensure_preserves_user_edits_and_reset_restores`、`welcome::upgrade_refreshes_untouched_welcome_doc`、`settings::general_language_and_strict_load`、`store::fresh_install_detected_only_on_empty_data_dir`）。
- **F13 端到端测试**：`tests/e2e/test_f13.py` **11/11 通过**（发布版与便携包 `Postil-Portable_V0.5.0.zip` 均 11/11 通过）：首次启动与全渲染/双示例批注精确锚定、应用修改建议与撤销、文末双按钮与第三方文档防伪造拦截、导出离线 HTML 剔除交互按钮、帮助菜单保留修改与重置（含未保存草稿与旧审阅文件清理）、`F1` 快捷键一览、`Ctrl+,` 打开 `settings.json` 保存/错误兜底/外部修改热重载、关于与一页纸隐私说明、关闭后重启不重复弹出与起始页入口、带文件参数首次启动跳过欢迎文档、0 错误日志。
- **全量回归（发布版 `V0.5.0`）**：F1 29/29、F2 14/14、F3 17/17、F4 12/12、F8 13/13、F9 22/22、F12 17/17（20 张视觉回归 0 新建，最大差异 0.0018%）、F13 11/11；F6 15/16（仅既有 94KB 3400 行表格 500ms 阈值在本机降频时波动，首轮文首 `[503, 462, 468]` ms、中段 `[472, 494, 475]` ms，普通文件原子写入刷新 215–247ms）。

## 5. 留给后续（0.8 / 1.0）

- **F13-02（0.8）**：可视化快捷键自定义、Notepad++ / VS Code / Typora 三套预设与冲突检测。
- **F13-03（0.8）**：按 PRD §8.7 10 个分组的图形设置界面与设置项搜索，与现有 `settings.json` JSON 通道双向同步。
- **F13-04（0.8）**：将所有界面文案外置到语言包文件，启用 `general.language` 的简体中文 / English 实时切换。
- **F13-05 / F13-06（1.0）**：完整无障碍（高对比度、界面字号独立缩放）与命令面板（`Ctrl+Shift+P`）。
