# Postil

**AI 写的 Markdown，在 Postil 里读、批、改、发。**

Postil 是一个跨平台的 Markdown 阅读器，带源码编辑、分屏预览和页边批注；批注可以一键交给 Claude Code、Codex 等 AI 工具修改。基于 Tauri 2（Rust + 系统 WebView），完全离线，不收集任何数据，GPL-3.0 开源。

当前已完成 PRD 里 **0.5 内测版** 的全部规划模块，并进入 **0.6–0.7** 阶段完成 **F3 冲突合并**、**F4 批注原文模式（HTML 注释）**、**F5 MCP Server**、**F5 调用 AI 命令行**、**F5 渲染校验及 Mermaid 自动修复**、**F6 AI 跟随** 与 **F9 侧栏四面板与工作区**（当前版本号见 `VERSION`）：F1 应用框架（多窗口多标签、单实例、会话恢复、按文件记住模式和阅读位置、文件关联、命令行、拖放、状态栏、便携模式）、F2 阅读视图（完整渲染、增量刷新、目录、页内查找、看大图、双击跳源码、大文档）、F3 源码编辑、分屏与冲突合并（CodeMirror 6 编辑器、保存前检查外部修改、三方自动合并与三栏冲突对比视图、原样保留编码与换行、编码与换行转换、崩溃恢复、分屏同步滚动、查找替换、自动保存）、F4 批注（选中的文字、整块、全文、图表元素（表格单元格、Mermaid 节点和连线）四类对象，线程、解决和删除，修改建议一键应用，右侧批注栏和左侧批注列表；支持默认旁路文件 `.postil/` 与可选原文模式 `<!-- @postil ... -->` HTML 注释两种存储，全局与单文件切换自动迁移，原文写入单独确认、不改未改动行、AI 删除注释自动记入本地历史并可恢复）、F5 交给 AI 与 MCP Server（复制为提示词 `Ctrl+Shift+C`、审阅文件 `<文件名>.review.md` 双向同步、`postil review` CLI；内置 `postil mcp` stdio MCP Server，提供 10 个工具与 `postil://comments/{path}` 资源，支持无界面独立读写与运行中本地 IPC 实时同步、自动识别 AI 工具作者与图标及自定义显示名、一键检测并预览 diff / 备份写入 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 的 MCP 配置、自动激活提示词 `{mcp}` 提示与 F5-05 安全边界）、F6 AI 跟随（稳健重载与阅读位置保持、工作区递归监视、新 Markdown 提示或后台打开、增改删标记与 `N` / `Shift+N` 跳转、上次阅读以来的变化、本地差异快照）、F8 导出（支持简洁、正式和公司模板的 Word 文档）及已有五种能力（复制为富文本、复制当前章节/全文为长图 `Ctrl+Shift+I` 与导出长图 PNG、单文件离线 HTML、带书签 PDF、打印 `Ctrl+P`，默认不带批注）、F9 侧栏与工作区（顶部图标切换目录 / 文件 / 批注 / 最近四个面板，最近打开和最近被修改分别排序，包含 AI 对未打开文档的修改；文件夹树显示工作区或当前文档所在的文件夹，AI 新建或修改的文件标“新”“改”，右键设为工作区、在资源管理器中显示、复制路径）、F12 主题的 0.5 部分（自有的默认主题 Postil，正文 14px 的紧凑版式；表格不超出正文、放不下时容器内横向滚动并显示滚动阴影，可冻结首列；Mermaid 图按自然尺寸显示、绝不放大；明暗跟随系统或手动指定，图表、代码高亮一起切换；正文宽度可设；视觉回归样例集），以及 F13 的 0.5 部分（首次启动自动打开内置《欢迎使用 Postil.md》功能演示与两条示例批注、文末“一键配置 AI 工具”和“设为默认打开方式”按钮、帮助菜单与重置欢迎文档、`F1` 默认快捷键一览、`Ctrl+,` 打开 `settings.json` 保存热生效、正式「关于 Postil」与一页纸隐私说明）。各模块进度见 [PRD §4.2 功能范围矩阵](docs/需求/Postil-PRD.md#42-功能范围矩阵)。

## 目录结构

| 路径 | 内容 |
|---|---|
| `VERSION` | 当前版本号（语义化版本，PRD §6.6），构建脚本据此同步到 Cargo.toml、tauri.conf.json 和前端 |
| `LICENSE` | GPL-3.0 许可证全文 |
| `host/` | 桌面应用的 Rust 核心（Tauri 2）：窗口与标签路由、单实例 IPC、会话、文件读写与编码、未保存内容的备份、批注文件的读写与监视、文件夹树的列出与监视、设置、文件关联；说明见 host/README.md |
| `web/` | 前端：`web/ui/` 是打包进应用的页面（标签栏、侧栏、阅读视图、源码编辑器、批注栏、状态栏），`web/vendor-src/` 是第三方库打包入口；说明见 web/README.md |
| `contracts/` | 对外的数据格式契约：`comments-v1.schema.json` 是旁路批注文件（`.postil/<文件名>.comments.json`）的 JSON Schema；`inline-comments-v1.md` 是原文模式批注（`<!-- @postil ... -->` HTML 注释）的格式与宽松解析约定；`review-v1.md` 是审阅文件（`<文件名>.review.md`）的格式和同步规则；`mcp-v1.md` 是 `postil mcp` 工具、资源与安全边界契约 |
| `tools/` | 开发辅助（不交付）：`build.mjs` 同步版本号并构建，`pack.mjs` 打便携版 zip（含全部第三方许可证），`fetch-vendor.mjs` 从锁定版本的 npm 包生成 `web/ui/vendor/` |
| `tests/` | 测试：`tests/e2e/` 端到端测试（Playwright 经 CDP 驱动真实窗口），`tests/samples/` 测试样本（`tests/samples/visual/` 是视觉回归样例集） |
| `docs/` | 文档：需求（PRD）/ 方案 |
| `release/` | 当前版本交付物（不入 git） |

## 快速上手

1. **准备**：Windows 10 1809+，已装 WebView2 Runtime（Windows 11 自带）；开发需要 Rust（stable，MSVC 工具链）和 Node.js 20+。
2. **构建**：`node tools/build.mjs`，产物是 `host/target/release/postil.exe`。只改了前端也要重新构建，页面资源编译进 exe。`node tools/pack.mjs` 打便携版 zip 到 `release/`。
3. **运行**：`postil.exe 报告.md`，`postil.exe 项目文件夹` 把文件夹作为工作区打开（侧栏的文件面板显示其中的文档）。应用已运行时再打开文件会交给已有窗口；`postil review 报告.md` 输出交给 AI 的提示词（`--format review-md` 生成审阅文件）；`postil mcp` 启动 stdio MCP 服务（也可在「帮助… → 配置 AI 工具」或主菜单「交给 AI → 配置 AI 工具（MCP）…」中一键写入 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 配置）；`postil --help` 查看全部命令行参数。
4. **验证**：`cd host && cargo test`（单元测试）；`python -X utf8 tests/e2e/test_f1.py`、`test_f2.py`、`test_f3.py`、`test_f4.py`、`test_f4_inline.py`、`test_f5_mcp.py`、`test_f5_cli.py`、`test_f6.py`、`test_f8.py`、`test_f9.py`、`test_f12.py`、`test_f13.py`（端到端测试，Word 专项另见 `test_f8_docx.py`，测试依赖 `playwright pillow pymupdf python-docx pywin32`；`test_f12.py` 含视觉回归，基线在工程外按机器生成）。

### 编辑 Markdown

按 `Ctrl+E` 进入源码，选中文字后按 `Ctrl+B` 加粗、`Ctrl+I` 斜体、`Ctrl+K` 插入链接。用 `Ctrl+D` 逐次选中相同词，`Ctrl+点击` 添加光标，`Alt+拖动` 纵向选列。列表和引用按回车续行，用 `Tab` 和 `Shift+Tab` 调整缩进。

主菜单的「编辑器」分组可开启格式工具栏或 Vim 键位。工具栏支持一级至六级标题、粗体、列表、插入和对齐表格、链接、图片、代码块及 Mermaid 模板。也可以在表格源码上右键选择「对齐表格」。粘贴截图会将图片写入文档旁的 `assets/` 并插入相对链接，可在「粘贴图片目录」修改保存位置。

### 阅读 Obsidian 和 Typora 文档

从「打开文件夹」进入笔记工作区，点击 `[[巡检记录#结果|查看结果]]` 可打开目标章节。`![[巡检记录#结果]]` 直接显示这一节及其子节。在目标段落末尾加上 ` ^result-1`，即可用 `![[巡检记录#^result-1]]` 单独引用该段。图片可以写成 `![[示意图.png|480]]`。直接双击单个 Markdown 文件时，双链从该文件所在目录按相对路径解析。

阅读视图支持 `> [!note]- 自定义标题`、`==高亮==`、`#项目/标签`、`H~2~O` 和 `x^2^`。单独一行的 `[TOC]` 会生成可点击的章节目录，用 `::: warning` 和单独一行的 `:::` 可以包住多段提示内容。

### 校验文档与修复 Mermaid

在主菜单选择 **文档体检**，点击问题的行号可定位到源码。有未保存的编辑时，体检以当前草稿为准。命令行可用 `postil validate "报告.md" --json` 检查磁盘上的文档，MCP 工具 `validate_document` 返回相同格式。退出码 0 表示通过或仅有警告，1 表示发现错误，2 表示参数、文件读取或渲染器执行失败。

阅读视图会尝试修复 Mermaid 语法。点击图右上角的 **已自动修复 · 查看差异** 可逐行比较，再按 **写回源码** 保存。有其他未保存的编辑时，修复会加入草稿。无法修复的图表可直接定位源码，或复制错误信息和图表源码给 AI。

### 导出 Word 文档

打开 Markdown，在「导出 → 导出 Word 文档…」选择简洁、正式或自定义样式。自定义样式接受普通或严格 Open XML 格式的 .docx，以模板为底包替换样文。标题、正文、列表、表格和代码可以在 Word 中继续编辑。套用公司样式时，可以在模板中放置对应样式的示例段落和表格。导出沿用模板末节的页面设置和有效页眉页脚，包括徽标、页码及首页、奇偶页设置。

Mermaid、本地图片和公式嵌入文档。勾选「优先使用可编辑的 Office 数学公式」可编辑分式、上下标、根式等公式，未能转换的公式继续使用高清图。无法绘制的图表保留源码。桌面导出包含当前编辑草稿，后续导出记住上次选择。

命令行读取磁盘文档，默认输出到同目录的同名 .docx。已有目标会被替换，可以用 --output 指定新的文件名。

~~~powershell
postil export "记录.md" --to docx
postil export "记录.md" --to docx --template "公司模板.docx" --math office --output "提交版.docx"
~~~

### 从批注栏运行 AI 工具

在文档上添加批注后，点批注栏的 **让 AI 处理**，选择本机已安装并完成登录的 Claude Code、Codex、Gemini CLI 或自定义工具。首次运行会显示完整命令、标准输入、工作目录和待处理批注数。勾选「以后不再询问此工具」只对本工具和当前工作目录生效。可在主菜单「交给 AI → AI 命令行模板」恢复每次确认。

打开工作区时，属于该工作区的文档以工作区为运行目录。其余文档使用文档所在目录。底部面板显示标准输出、标准错误、退出状态和本次交办的批注中已解决的数量。「查看变动文件」列出运行期间工作目录内观察到的新增、修改、删除，同行程序的写入也可能列入。点「停止」或关闭所属窗口会终止本次任务的进程树。

自定义模板可指定可执行程序、每行一个参数和标准输入。支持 `{prompt}`、`{file}`、`{dir}`、`{workspace}`。脚本可填解释器作为程序、脚本路径作为第一个参数。内置模板通过标准输入发送审阅意见，适用于包含引号、换行和长文本的批注。输出默认使用 UTF-8，使用 GBK 的工具可在自定义模板中选择对应编码。确认框可复制 PowerShell 命令，在 Windows 终端复用相同的工作目录、参数和输入。原文模式下，运行汇总另列本次交办后移除并记入历史的批注数。外部工具使用它自己的登录、权限与网络设置。

## 扩展图表

在 Markdown 围栏的第一行写图表语言。`dot` 使用 Graphviz 的 DOT 语法，`markmap` 将 Markdown 标题和列表画成思维导图，`echarts` 接受标准 JSON 格式的 ECharts 配置。三个引擎均随便携包提供，图块接近阅读区域时在本机绘制。点击图表空白处可以放大，导出单文件 HTML 时会一并嵌入图像。

**给图表元素加批注**　在阅读或分屏视图单击表格单元格、Mermaid 节点或连线，输入意见后按 `Ctrl+Enter` 提交。单击已有标记可打开对应批注，再次对同一个元素添加意见可用右键菜单。Graphviz、思维导图和已渲染的 PlantUML 支持节点或连线；ECharts 支持带数据标识的图形。图中可识别的文字标签也可以批注。

`plantuml` 图块默认显示源码。打开主菜单「PlantUML 渲染…」，可选择以下方式。

- **本机 Java**　安装 Java，选用支持 `SANDBOX` 的 PlantUML（1.2020.11 或更新），输入 `plantuml.jar` 的绝对路径。Postil 从 `JAVA_HOME` 或 `PATH` 查找 Java，以沙箱模式执行渲染。[PlantUML 官方安全配置说明](https://plantuml.com/security)
- **自选服务器**　输入 PlantUML 服务根地址（例如 `https://example.org/plantuml`），核对目标并点击「允许并启用」。阅读时按视口绘制，复制选区和导出章节时只绘制相应范围内的图块。可随时从同一菜单关闭。

当前版本遇到显式 `newpage` 分页命令，会在阅读视图和导出文件中显示提示及完整源码。需要逐页图像时，可将各页拆为独立的 PlantUML 围栏。

## 数据与隐私说明

- **不收集任何数据**：Postil 没有遥测、没有使用统计、没有崩溃上报、也没有账号登录。启用 PlantUML 服务器时，仅向确认的服务发送需绘制的 PlantUML 图块源码。
- **完全本地存储**：会话、每个文件的阅读状态、设置（`settings.json`）、内置欢迎文档副本（`welcome\`）、未保存内容的备份（`backups\`，保存或丢弃后删除）、WebView 缓存和日志都在 `%APPDATA%\Postil`。exe 旁边放一个名为 `portable` 的空文件时改用 exe 旁的 `data\`（便携模式）。
- **文件即数据**：文档保持为普通 `.md`，批注默认存在文档同目录的隐藏文件夹 `.postil\` 里（`报告.md` 的批注是 `.postil\报告.md.comments.json`），原文不改；也可以按全局或单文件切换为原文模式，以 `<!-- @postil ... -->` HTML 注释直接写入 Markdown 原文（写入前单独确认，不在文档目录创建 `.postil\`，原编码与未改动行原样保留）。生成审阅文件时在文档旁边写 `报告.review.md`，不需要时可以直接删除。卸载 Postil 后，所有文档和批注数据依然完整可用。
- **远程图片与外链**　文档包含 HTTP 或 HTTPS 远程图片时，阅读器会自动向图片来源站点请求图片，站点可获得 IP 地址等常规请求信息。普通网页链接在点击后交给系统浏览器打开。
- **本地安全边界**：Markdown 中的 HTML 均经 DOMPurify 清洗；渲染页仅可读取已打开文档所在目录与当前工作区里的本地资源；自定义协议链接打开前必须经你确认。文件关联只写当前用户的注册表（HKCU），可在菜单里或用 `postil --unregister-file-types` 取消。

## 许可证

GPL-3.0-only。第三方库的许可证随包发布在 `vendor/LICENSES/`。
