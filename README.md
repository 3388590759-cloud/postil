# Postil

**AI 写的 Markdown，在 Postil 里读、批、改、发。**

Postil 是一个跨平台的 Markdown 阅读器，带源码编辑、分屏预览和页边批注。批注可以一键交给 Claude Code、Codex 等 AI 工具修改。基于 Tauri 2（Rust + 系统 WebView），支持离线阅读与编辑，采用 GPL-3.0 许可证。

当前已完成 PRD 里 **0.5 内测版** 的全部规划模块，并进入 **0.6–0.7** 阶段完成 **F3 冲突合并**、**F4 批注原文模式（HTML 注释）**、**F5 MCP Server**、**F5 调用 AI 命令行**、**F5 渲染校验及 Mermaid 自动修复**、**F6 AI 跟随** 与 **F9 侧栏四面板与工作区**（当前版本号见 `VERSION`）：F1 应用框架（多窗口多标签、单实例、会话恢复、按文件记住模式和阅读位置、文件关联、命令行、拖放、状态栏、便携模式）、F2 阅读视图（完整渲染、增量刷新、目录、页内查找、看大图、双击跳源码、大文档）、F3 源码编辑、分屏与冲突合并（CodeMirror 6 编辑器、保存前检查外部修改、三方自动合并与三栏冲突对比视图、原样保留编码与换行、编码与换行转换、崩溃恢复、分屏同步滚动、查找替换、自动保存）、F4 批注（选中的文字、整块、全文、图表元素（表格单元格、Mermaid 节点和连线）四类对象，线程、解决和删除，修改建议一键应用，右侧批注栏和左侧批注列表；支持默认旁路文件 `.postil/` 与可选原文模式 `<!-- @postil ... -->` HTML 注释两种存储，全局与单文件切换自动迁移，原文写入单独确认、不改未改动行、AI 删除注释自动记入本地历史并可恢复）、F5 交给 AI 与 MCP Server（复制为提示词 `Ctrl+Shift+C`、审阅文件 `<文件名>.review.md` 双向同步、`postil review` CLI；内置 `postil mcp` stdio MCP Server，提供 10 个工具与 `postil://comments/{path}` 资源，支持无界面独立读写与运行中本地 IPC 实时同步、自动识别 AI 工具作者与图标及自定义显示名、一键检测并预览 diff / 备份写入 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 的 MCP 配置、自动激活提示词 `{mcp}` 提示与 F5-05 安全边界）、F6 AI 跟随（稳健重载与阅读位置保持、工作区递归监视、新 Markdown 提示或后台打开、增改删标记与 `N` / `Shift+N` 跳转、上次阅读以来的变化、本地差异快照）、F8 导出（Word 文档与模板、复制到公众号及飞书/钉钉/Notion、单张图表和表格 PNG/SVG、表格 TSV）及已有五种能力（复制为富文本、复制当前章节/全文为长图 `Ctrl+Shift+I` 与导出长图 PNG、单文件离线 HTML、带书签 PDF、打印 `Ctrl+P`，默认不带批注）、F9 侧栏与工作区（顶部图标切换目录 / 文件 / 批注 / 最近四个面板，最近打开和最近被修改分别排序，包含 AI 对未打开文档的修改；文件夹树显示工作区或当前文档所在的文件夹，AI 新建或修改的文件标“新”“改”，右键设为工作区、在资源管理器中显示、复制路径）、F12 主题与外观（四套亮暗主题、自定义 CSS 热重载、离线字体、正文宽度与宽表格设置、图表自然尺寸和视觉回归），以及 F13 设置、快捷键、双语欢迎文档、无障碍和命令面板。各模块进度见 [PRD §4.2 功能范围矩阵](docs/需求/Postil-PRD.md#42-功能范围矩阵)。

## 设置、快捷键与双语导览

| 操作 | 默认快捷键 |
|---|---|
| 打开可搜索的图形设置 | `Ctrl+,` |
| 打开 `settings.json` | `Ctrl+Shift+,` |
| 搜索并执行命令 | `Ctrl+Shift+P` |
| 查看当前快捷键 | `F1` |

在「设置 → 通用」选择界面语言，在「快捷键」切换预设或自定义键位，在「外观」调整界面字号。帮助菜单可以重新打开或重置当前语言的欢迎文档，两种语言的导览分别保存。源码中按 Esc 后再按 Tab 可将焦点移到下一个控件。

## Windows 安装与更新

- **安装版** 下载对应版本的 `Postil-Setup_V<版本>.exe`。默认仅为当前用户安装，可选为所有用户安装。选择为所有用户安装时会请求管理员授权。缺少 WebView2 时安装器会运行微软的 Evergreen 引导程序，需要联网下载运行时。安装结束后可打开 Windows 的默认应用设置，为 `.md` 等格式选择 Postil。
- **便携版** 解压 `Postil-Portable_V<版本>.zip` 后运行 `Postil\postil.exe`。缺少 WebView2 时可从微软下载运行时。手动覆盖更新前先退出 Postil，保留 `portable` 标记和 `data\`。 [Microsoft WebView2 下载](https://developer.microsoft.com/microsoft-edge/webview2/#download-section)
- **签名与放行** V0.9.1 的 EXE 尚无 Windows 发布者签名。如出现 SmartScreen 提示，先确认文件来自有权访问的 Postil Release，并用 PowerShell `Get-FileHash -Algorithm SHA256 -LiteralPath '<文件>'` 核对发布说明中的 SHA-256。确认一致后可以选择「更多信息 → 仍要运行」。如下载文件被标记为阻止，也可以针对该文件在「属性 → 常规」勾选「解除锁定」。 [Postil Releases](https://github.com/3388590759-cloud/postil/releases)
- **应用内更新** 「帮助 → 检查更新」可立即检查。默认在启动满 24 小时后检查一次，可在「设置 → 通用」切换为仅手动检查或关闭。选择「更新并重启」后，应用会验证发布签名和安装包摘要，保存并恢复窗口与标签。有未保存的编辑时会提示先保存。
- **任务栏最近文件** Windows 启用系统最近项时，右键单击任务栏上的 Postil 图标，可重新打开近期读过的文件。
- **私有发布** V0.9.1 的附件限获授权的 GitHub 账号访问。用 Windows 版 GitHub CLI 登录有权访问仓库的账号，再在「设置 → 通用」勾选「使用本机 GitHub CLI 登录访问私有发布」。若 `gh.exe` 安装在 `%ProgramFiles%\GitHub CLI` 之外，在同一页填写该程序的绝对路径。也可以在浏览器登录后手动下载。本版 Gitee 镜像留空。 [GitHub CLI 登录](https://cli.github.com/manual/gh_auth_login) · [V0.9.1 Release](https://github.com/3388590759-cloud/postil/releases/tag/v0.9.1)

## 目录结构

| 路径 | 内容 |
|---|---|
| `VERSION` | 当前版本号（语义化版本，PRD §6.6），构建脚本据此同步到 Cargo.toml、tauri.conf.json 和前端 |
| `LICENSE` | GPL-3.0 许可证全文 |
| `host/` | 桌面应用的 Rust 核心（Tauri 2）：窗口与标签路由、单实例 IPC、会话、文件读写与编码、未保存内容的备份、批注文件的读写与监视、文件夹树的列出与监视、设置、文件关联；说明见 host/README.md |
| `web/` | 前端：`web/ui/` 是打包进应用的页面（标签栏、侧栏、阅读视图、源码编辑器、批注栏、状态栏），`web/vendor-src/` 是第三方库打包入口；说明见 web/README.md |
| `contracts/` | 对外的数据格式契约：`comments-v1.schema.json` 是旁路批注文件（`.postil/<文件名>.comments.json`）的 JSON Schema；`inline-comments-v1.md` 是原文模式批注（`<!-- @postil ... -->` HTML 注释）的格式与宽松解析约定；`review-v1.md` 是审阅文件（`<文件名>.review.md`）的格式和同步规则；`mcp-v1.md` 是 `postil mcp` 工具、资源与安全边界契约 |
| `tools/` | `build.mjs` 同步版本并构建；`pack.mjs` 生成 NSIS 安装器与便携 ZIP；`sign-release.mjs` 生成并校验更新清单；`fetch-vendor.mjs` 生成前端第三方库 |
| `tests/` | 测试：`tests/e2e/` 端到端测试（Playwright 经 CDP 驱动真实窗口），`tests/samples/` 测试样本（`tests/samples/visual/` 是视觉回归样例集） |
| `docs/` | 文档：需求（PRD）/ 方案 |
| `release/` | 当前版本交付物（不入 git） |

## 快速上手

1. **准备**：Windows 10 1809+，已装 WebView2 Runtime（Windows 11 自带）；开发需要 Rust（stable，MSVC 工具链）和 Node.js 20+。
2. 运行 `node tools/build.mjs` 构建 `host/target/release/postil.exe`。页面资源编译进 EXE，前端改动也需要重新构建。
3. **运行**：`postil.exe 报告.md`，`postil.exe 项目文件夹` 把文件夹作为工作区打开（侧栏的文件面板显示其中的文档）。应用已运行时再打开文件会交给已有窗口；`postil review 报告.md` 输出交给 AI 的提示词（`--format review-md` 生成审阅文件）；`postil mcp` 启动 stdio MCP 服务（也可在「帮助… → 配置 AI 工具」或主菜单「交给 AI → 配置 AI 工具（MCP）…」中一键写入 Claude Code / Codex / Cursor / Windsurf / Gemini CLI 配置）；`postil --help` 查看全部命令行参数。
4. **验证**：`cd host && cargo test`（单元测试）；`python -X utf8 tests/e2e/test_f1.py`、`test_f2.py`、`test_f3.py`、`test_f4.py`、`test_f4_inline.py`、`test_f5_mcp.py`、`test_f5_cli.py`、`test_f6.py`、`test_f8.py`、`test_f9.py`、`test_f12.py`、`test_f13.py`（端到端测试，Word 专项另见 `test_f8_docx.py`，测试依赖 `playwright pillow pymupdf python-docx pywin32`；`test_f12.py` 含视觉回归，基线在工程外按机器生成）。

### 发布 Windows x64 版本

1. 从当前工程构建并验证。安装 NSIS 3.12 或更高版本，运行 `node tools/pack.mjs`，在 `release/` 生成安装器、便携 ZIP 和 Claude Code 插件 ZIP。打包时从微软获取 WebView2 引导程序并核验其 Windows 签名。
2. 若已有 SignPath Windows 发布者证书，先签名应用 EXE 并打包，再签名安装器。免费开源签名接入需可供审查的开源项目及受信任构建来源，等公开发布条件具备再申请。 [SignPath Foundation 条件](https://signpath.org/terms) · [SignPath 构建来源验证](https://docs.signpath.io/origin-verification/)
3. 使用本机发布账号运行 `node tools/sign-release.mjs sign` 和 `node tools/sign-release.mjs verify`。发布公钥内嵌在应用中，Ed25519 私钥由当前 Windows 用户的 DPAPI 保护，存于 `%LOCALAPPDATA%\PostilRelease\update-key.dpapi`。持续发布需保有可解密的同一密钥和对应的 Windows 用户配置。`init` 仅在项目首次建立签名信任时使用。
4. 把安装器、便携 ZIP、Claude Code 插件 ZIP 和 `Postil-Update_V<版本>.json` 上传到对应 tag 的 Release，核对远端附件的大小和摘要。启用 Gitee 渠道时，镜像同一个 tag 和同一组附件，确保 Gitee Releases API 提供附件名称与下载地址，再在应用设置填写 `owner/repo`。历史交付物保存在各 tag 的远程 Release。

### 编辑 Markdown

按 `Ctrl+E` 进入源码，选中文字后按 `Ctrl+B` 加粗、`Ctrl+I` 斜体、`Ctrl+K` 插入链接。用 `Ctrl+D` 逐次选中相同词，`Ctrl+点击` 添加光标，`Alt+拖动` 纵向选列。列表和引用按回车续行，用 `Tab` 和 `Shift+Tab` 调整缩进。

主菜单的「编辑器」分组可开启格式工具栏或 Vim 键位。工具栏支持一级至六级标题、粗体、列表、插入和对齐表格、链接、图片、代码块及 Mermaid 模板。也可以在表格源码上右键选择「对齐表格」。粘贴截图会将图片写入文档旁的 `assets/` 并插入相对链接，可在「粘贴图片目录」修改保存位置。

### 阅读 Obsidian 和 Typora 文档

从「打开文件夹」进入笔记工作区，点击 `[[巡检记录#结果|查看结果]]` 可打开目标章节。`![[巡检记录#结果]]` 直接显示这一节及其子节。在目标段落末尾加上 ` ^result-1`，即可用 `![[巡检记录#^result-1]]` 单独引用该段。图片可以写成 `![[示意图.png|480]]`。直接双击单个 Markdown 文件时，双链从该文件所在目录按相对路径解析。

阅读视图支持 `> [!note]- 自定义标题`、`==高亮==`、`#项目/标签`、`H~2~O` 和 `x^2^`。单独一行的 `[TOC]` 会生成可点击的章节目录，用 `::: warning` 和单独一行的 `:::` 可以包住多段提示内容。

### 主题与字体

在主菜单「外观…」选择 Postil、GitHub 风、长文阅读或正式报告。每套主题都可跟随系统或手动指定亮色、暗色。「字体…」可分别设置正文、标题和代码字体，留空时跟随主题。内置 Inter、Source Serif 4、JetBrains Mono，中文使用系统字体。

在「外观… → 自定义 CSS…」选择或输入一个 UTF-8 的 `.css` 文件。保存该文件会刷新所有窗口。相对路径以应用数据目录为起点，便携版可直接使用 `data/theme.css` 文件和设置值 `theme.css`。点击「停用」恢复内置样式。自定义文件仅用于本机样式，单文件 HTML 携带当前内置主题和它使用的内置字体。[主题变量表与示例](docs/方案/Postil-F12-主题与外观设计.md#4-主题变量css-自定义属性)

### 校验文档与修复 Mermaid

在主菜单选择 **文档体检**，点击问题的行号可定位到源码。有未保存的编辑时，体检以当前草稿为准。命令行可用 `postil validate "报告.md" --json` 检查磁盘上的文档，MCP 工具 `validate_document` 返回相同格式。退出码 0 表示通过或仅有警告，1 表示发现错误，2 表示参数、文件读取或渲染器执行失败。

阅读视图会尝试修复 Mermaid 语法。点击图右上角的 **已自动修复 · 查看差异** 可逐行比较，再按 **写回源码** 保存。有其他未保存的编辑时，修复会加入草稿。无法修复的图表可直接定位源码，或复制错误信息和图表源码给 AI。

### 复制到公众号、飞书、钉钉和 Notion

在「导出 → 复制到平台…」选择目标，再到编辑器里粘贴。阅读区选区保留排版，分屏的源码区选区按原样复制文本，没有选区时复制全文。有选区的文档如果在菜单打开期间重载，请重新选择。源码模式会复制当前草稿。公众号格式使用内联样式和可随栏宽缩放的图表 PNG。飞书、钉钉和 Notion 格式保留表格、代码缩进和提示卡的标题及正文，折叠的提示卡也会展开到剪贴板。目标编辑器仅接受纯文本时仍有文字可粘贴。

### 复制或另存单张图表和表格

在阅读视图里右键图表或表格，可以复制或另存为 PNG、SVG。PNG 使用白底，通常按两倍分辨率生成。SVG 保留图表的矢量内容。表格和仍需要 HTML 标签的 Mermaid 图附带供其他阅读器使用的 PNG 后备图。表格还可以「复制表格为 TSV」后粘贴到电子表格，合并区域的值写在左上格。保存对话框默认使用原文所在目录。

### 导出 Word 文档

打开 Markdown，在「导出 → 导出 Word 文档…」选择简洁、正式或自定义样式。自定义样式接受普通或严格 Open XML 格式的 .docx，以模板为底包替换样文。标题、正文、列表、表格和代码可以在 Word 中继续编辑。套用公司样式时，可以在模板中放置对应样式的示例段落和表格。导出沿用模板末节的页面设置和有效页眉页脚，包括徽标、页码及首页、奇偶页设置。

Mermaid、本地图片和公式嵌入文档。勾选「优先使用可编辑的 Office 数学公式」可编辑分式、上下标、根式等公式，未能转换的公式继续使用高清图。无法绘制的图表保留源码。桌面导出包含当前编辑草稿，后续导出记住上次选择。

命令行读取磁盘文档，默认输出到同目录的同名 .docx。已有目标会被替换，可以用 --output 指定新的文件名。多个章节共用图片时，可在项目根目录运行命令并传入子目录中的 Markdown。CLI 依次使用包含文档的 Git 仓库、已保存的桌面工作区或当前工作目录识别项目范围，额外授权仅限文档引用的项目图片。

~~~powershell
postil export "记录.md" --to docx
postil export "记录.md" --to docx --template "公司模板.docx" --math office --output "提交版.docx"
~~~

### 导出 PDF 和分段长图

在「导出 → 导出 PDF…」可分别开启封面和可点击的目录页，PDF 继续保留书签。封面读取 Markdown 开头的 YAML `title`、`author` 和 `date`，作者可以写成列表。缺少 `title` 时使用首个一级标题或文件名。页眉、页脚可使用 `{title}`、`{page}` 和 `{pages}`，留空可隐藏文字。PNG、JPEG 或 WebP Logo 可放在页眉或页脚右侧。页码按整个 PDF 的实际页序计数。

在「导出 → 导出长图 PNG…」设置每段最大高度（输出像素，默认 8000）。超长时优先在章节标题前切分，其次在正文块之间切分，单个块仍超高时按限高切分。单张 PNG 保存到所选位置。多张 PNG 保存到同一位置的「文件名-分段」文件夹，按顺序编号。重复导出会创建新文件夹。复制超限长图时也可以转为保存分段。

在 PDF 导出对话框勾选「带批注导出（文末清单）」即可附上当前文档的批注，默认不勾选。批注菜单的「导出全部批注」会另存为独立 Markdown，包含待处理和已解决的线程、全文意见及失位批注。源码和分屏的行号旁可悬停查看对应的批注。

PDF 和长图共用文字水印，留空即关闭。默认显示的「Made with Postil」可在导出设置关闭，设置同时用于 PDF、文档长图、HTML、Word 和另存的单张图表或表格。导出设置会记住上次选择，并可用于当前未保存草稿。

从终端导出时读取磁盘上的 Markdown，使用保存的导出设置，输出实际写入的文件或分段目录路径。用 `--output` 指定目标，省略时输出到原文所在目录。

~~~powershell
postil export "记录.md" --to pdf
postil export "记录.md" --to html --output "离线阅读.html"
postil export "记录.md" --to png --output "记录长图.png"
~~~

### 从批注栏运行 AI 工具

Claude Code 也可以直接加载 Release 的 `Postil-Claude-Code_V<版本>.zip`。解压后按插件说明配置本机 Postil 路径。 [Claude Code 插件说明](tools/claude-plugin/README.md)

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

## 其他文件格式

- `.mmd` / `.dot` 打开即可看图。点击图表打开灯箱，右键可复制或另存为 PNG、SVG。使用「分屏」可边改源码边看图。
- `.csv` / `.tsv` 自动识别编码和分隔符。可以手动指定分隔符，遇到无表头的文件可取消“首行作表头”。点击固定表头排序，使用输入框筛选全部列或指定列。可以切到源码查看和编辑。
- `.json` / `.yaml` / `.yml` 显示可展开的数据树。可以搜索键名、路径和值并复制路径。普通键使用 JSONPath，YAML 非字符串键按键序号定位。语法错误面板可跳到对应源码行。
- `.txt` / `.log` 默认打开源码编辑器，可切换只读。日志支持跳到末尾和实时跟随。超过 8 MiB 的日志以约 256 KiB 为一块，只读浏览，可输入块号跳转。
- `.html` 使用隔离预览，支持内联样式和内嵌图片。预览禁止脚本、页面导航和外部资源请求，原文可在「源码」中编辑。

## 数据与隐私说明

- **联网范围**　更新检查从发布渠道获取版本和下载地址，可在设置里关闭。访问私有发布时，可选择使用本机 GitHub CLI 的登录状态。启用 PlantUML 服务器时，仅向确认的服务发送需绘制的 PlantUML 图块源码。Postil 没有遥测或独立账号体系。
- **崩溃报告**　异常退出后，下次启动会在数据目录生成 `crash-report.json`。报告只包含诊断事件与版本环境，排除了文档正文、文件路径与批注。「帮助 → 本地崩溃报告」可预览、复制并打开 GitHub Issue，提交由用户完成。
- **完全本地存储**：会话、每个文件的阅读状态、设置（`settings.json`）、内置欢迎文档副本（`welcome\`）、未保存内容的备份（`backups\`，保存或丢弃后删除）、WebView 缓存和日志都在 `%APPDATA%\Postil`。exe 旁边放一个名为 `portable` 的空文件时改用 exe 旁的 `data\`（便携模式）。
- **文件即数据**：文档保持为普通 `.md`，批注默认存在文档同目录的隐藏文件夹 `.postil\` 里（`报告.md` 的批注是 `.postil\报告.md.comments.json`），原文不改；也可以按全局或单文件切换为原文模式，以 `<!-- @postil ... -->` HTML 注释直接写入 Markdown 原文（写入前单独确认，不在文档目录创建 `.postil\`，原编码与未改动行原样保留）。生成审阅文件时在文档旁边写 `报告.review.md`，不需要时可以直接删除。卸载 Postil 后，所有文档和批注数据依然完整可用。
- **远程图片与外链**　默认情况下，阅读器会向远程图片来源站点发起请求，站点可获得 IP 地址等常规请求信息。点击普通网页链接会在系统浏览器打开。可在「设置 → 隐私与安全」关闭远程图片，并为外链选择打开前确认或阻止。
- **本地安全边界**　Markdown 中的 HTML 均经 DOMPurify 清洗，渲染页仅可读取已打开文档所在目录与当前工作区里的本地资源。自定义协议链接打开前必须经你确认。文件关联按安装范围注册，用户在 Windows 设置中选择默认应用。便携版的当前用户关联可用 `postil --unregister-file-types` 取消。

## 许可证

GPL-3.0-only。安装包和便携包均带 `THIRD-PARTY-NOTICES.txt`，收录第三方库和内置字体的许可证。字体采用 SIL Open Font License 1.1。
