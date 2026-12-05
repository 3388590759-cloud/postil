<p align="center">
  <img src="host/icons/128x128@2x.png" width="96" alt="Postil 图标">
</p>

<h1 align="center">Postil</h1>

<p align="center"><strong>AI 写的 Markdown，在 Postil 里读、批、改、发。</strong></p>

<p align="center">
  <a href="https://github.com/3388590759-cloud/postil/releases"><img src="https://img.shields.io/github/v/release/3388590759-cloud/postil?include_prereleases&label=%E7%89%88%E6%9C%AC" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/3388590759-cloud/postil?label=%E8%AE%B8%E5%8F%AF%E8%AF%81" alt="许可证 GPL-3.0"></a>
  <img src="https://img.shields.io/badge/Windows-10%201809%2B%20x64-0078D4" alt="Windows 10 1809+ x64">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri 2">
  <img src="https://img.shields.io/badge/MCP-Server-3E63DD" alt="内置 MCP Server">
</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a>
  <br>
  <a href="https://github.com/3388590759-cloud/postil/releases">下载</a> ·
  <a href="docs/手册/使用手册.md">使用手册</a> ·
  <a href="https://github.com/3388590759-cloud/postil/issues">问题反馈</a> ·
  <a href="https://github.com/3388590759-cloud/postil/discussions">讨论区</a>
</p>

![Postil 阅读视图：左侧目录，正文里的修改建议，右侧批注栏中审阅人与 Claude Code 的讨论](.github/assets/screenshot-review.zh.png)

Postil 是一个桌面 Markdown 阅读器，用来审阅 AI 写的方案、报告和文档。你在页边写批注，Postil 把批注交给 Claude Code、Codex 等 AI 工具修改。AI 改完文件后，Postil 自动重载，并停在你刚才读到的位置。文档始终是普通的 `.md` 文件，批注默认另存在旁边的隐藏文件夹里，不改动原文。

Postil 基于 Tauri 2（Rust + 系统 WebView），离线可用，没有遥测和账号体系，以 GPL-3.0 许可证开源。

## 读、批、改、发

| | 能做什么 |
|---|---|
| **读** | 完整渲染 GFM、KaTeX 公式和 Mermaid，Graphviz、思维导图、ECharts 在本机离线绘制。提供目录、页内查找、看大图、大文档增量渲染，兼容 Obsidian 双链和 callout 及 Typora 扩展语法。AI 修改文件后自动重载并保持阅读位置，标出新增和修改的文件。 |
| **批** | 可以批注选中的文字、整块、全文，以及表格单元格和图表的节点、连线。批注分必改、建议、可选三档，支持线程讨论。修改建议一键应用到原文。批注默认存在 `.postil/` 旁路文件，也可以切换为写进原文的 HTML 注释。 |
| **改** | 内置 CodeMirror 6 源码编辑器，分屏同步滚动。保存前检查外部修改，冲突时三方合并。编码和换行原样保留，异常退出后可恢复未保存内容。批注可以复制为提示词，也可以生成审阅文件，或在批注栏直接调用 Claude Code、Codex、Gemini CLI 处理。 |
| **发** | 导出 Word（可套用公司模板）、带封面、目录和书签的 PDF、单文件离线 HTML 和分段长图。可以复制到公众号、飞书、钉钉和 Notion，单张图表可另存为 PNG 或 SVG。命令行可以批量导出。 |

<table>
  <tr>
    <td width="50%"><img src=".github/assets/screenshot-split.zh.png" alt="分屏编辑：左侧源码，右侧预览同步滚动"></td>
    <td width="50%"><img src=".github/assets/screenshot-dark.zh.png" alt="暗色主题下离线绘制的 ECharts 图表和思维导图"></td>
  </tr>
  <tr>
    <td align="center">分屏编辑，源码和预览同步滚动</td>
    <td align="center">暗色主题，图表在本机离线绘制</td>
  </tr>
</table>

## 下载与安装

到 [Releases](https://github.com/3388590759-cloud/postil/releases) 下载最新版本。正式版 1.0 发布前，各版本均为公测预发布。

| 文件 | 说明 |
|---|---|
| `Postil-Setup_V<版本>.exe` | 安装版，默认只为当前用户安装，也可以选择为所有用户安装 |
| `Postil-Portable_V<版本>.zip` | 便携版，解压后运行 `Postil\postil.exe`，数据保存在程序旁的 `data\` |
| `Postil-Claude-Code_V<版本>.zip` | Claude Code 插件，内含 MCP 配置和批注处理技能 |

- **系统要求**：Windows 10 1809 或更高版本（x64），需要 WebView2 运行时，Windows 11 已自带。macOS 版计划在 1.0 之后提供。
- **未签名提示**：目前 EXE 还没有 Windows 发布者签名，首次运行可能出现 SmartScreen 提示。请先用 `Get-FileHash -Algorithm SHA256` 核对发布说明里的 SHA-256，一致后选择「更多信息 → 仍要运行」。
- 安装、更新和便携模式的详细说明见 [使用手册 · Windows 安装与更新](docs/手册/使用手册.md#windows-安装与更新)。

## 快速上手

1. 双击 `.md` 文件，或把文件、文件夹拖进窗口。打开文件夹时，Postil 把它作为工作区。
2. 选中一段文字，按 `Ctrl+Alt+M` 添加批注。也可以右键选择修改建议或提问。
3. 在右侧批注栏点 **让 AI 处理**，选择本机的 Claude Code、Codex 或 Gemini CLI。也可以按 `Ctrl+Shift+C` 把全部批注复制为提示词，粘贴到任意 AI 对话。
4. AI 改完文件后，Postil 自动重载。已处理的批注显示 AI 的处理说明并标为已解决。

`Ctrl+,` 打开设置，`Ctrl+Shift+P` 搜索全部命令，`F1` 查看快捷键。首次启动会打开中英双语的欢迎文档，帮助菜单可以随时重新打开。

## 与 AI 工具协作

Postil 内置一个 stdio MCP Server（`postil mcp`），提供 10 个工具。AI 可以通过它列出和读取批注、回复、解决、新建批注，打开并定位文档，读取你当前正在看的位置，以及校验 Mermaid 和公式。Postil 窗口开着时，AI 写入的批注会实时出现在界面上。

- **一键配置**：在主菜单「交给 AI → 配置 AI 工具（MCP）…」选择 Claude Code、Codex、Cursor、Windsurf 或 Gemini CLI。Postil 写入前先显示差异，并备份原配置。
- **手动配置**：把 `postil.exe` 的绝对路径和参数 `mcp` 填进 AI 工具的 MCP 配置。

  ```json
  { "mcpServers": { "postil": { "command": "C:\\Program Files\\Postil\\postil.exe", "args": ["mcp"] } } }
  ```

- **不用 MCP 也可以**：`postil review 报告.md` 输出交给 AI 的提示词，`--format review-md` 生成审阅文件 `报告.review.md`。AI 勾选条目或写下处理说明后，Postil 同步回批注。

工具清单和安全边界见 [MCP 契约](contracts/mcp-v1.md)，审阅文件格式见 [review-v1](contracts/review-v1.md)，Claude Code 插件见 [插件说明](tools/claude-plugin/README.md)。

## 命令行

```powershell
postil 报告.md                       # 打开文件，应用已运行时交给已有窗口
postil 项目文件夹                    # 把文件夹作为工作区打开
postil review 报告.md                # 输出交给 AI 的提示词
postil validate 报告.md --json       # 体检文档：链接、图片、标题层级、Mermaid 和公式
postil export 报告.md --to docx      # 导出 Word，也支持 pdf、html、png
postil mcp                           # 启动 stdio MCP Server
postil --help                        # 查看全部参数
```

## 数据与隐私

- 会话、设置和未保存内容的备份都存在本机 `%APPDATA%\Postil`，便携版存在程序旁的 `data\`。
- 批注默认存在文档旁的 `.postil\<文件名>.comments.json`。卸载 Postil 后，文档和批注仍然完整可用。
- Postil 在三种情况下联网：检查更新；加载文档里引用的远程图片（默认开启）；向你确认过的 PlantUML 服务器发送图表源码。三者都可以在设置里关闭。崩溃报告只保存在本机，是否提交由你决定。

完整说明见 [使用手册 · 数据与隐私说明](docs/手册/使用手册.md#数据与隐私说明)。

## 从源码构建

需要 Windows 10 1809+、Rust stable（MSVC 工具链）和 Node.js 20+。

```powershell
node tools/build.mjs        # 同步版本号、准备前端第三方库并构建 host/target/release/postil.exe
cd host; cargo test         # 单元测试
```

前端没有打包步骤，`web/ui/` 原样嵌进 EXE，改了前端也要重新构建。端到端测试、打包和发布流程见 [构建与发布](docs/手册/构建与发布.md)。

## 目录结构

| 路径 | 内容 |
|---|---|
| `VERSION` | 当前版本号（语义化版本），构建脚本据此同步到 Cargo.toml、tauri.conf.json 和前端 |
| `LICENSE` | GPL-3.0 许可证全文 |
| `host/` | 桌面应用的 Rust 核心（Tauri 2）：窗口与标签、单实例 IPC、会话、文件读写与编码、批注文件、文件夹树、设置、文件关联、MCP Server；说明见 [host/README.md](host/README.md) |
| `web/` | 前端：`web/ui/` 是打包进应用的页面，`web/vendor-src/` 是第三方库的打包入口；说明见 [web/README.md](web/README.md) |
| `contracts/` | 对外的数据格式契约：旁路批注 JSON Schema、原文模式批注、审阅文件、MCP 工具与安全边界 |
| `tools/` | 构建、打包、发布签名和第三方库生成脚本，以及 Claude Code 插件 |
| `tests/` | 测试：`tests/e2e/` 端到端测试（Playwright 经 CDP 驱动真实窗口），`tests/samples/` 测试样本 |
| `docs/` | 文档：各模块设计方案、使用手册、构建与发布 |
| `.github/` | 社区文件（贡献指南、安全策略、行为准则、Issue 与 PR 模板）和 README 用图 |
| `release/` | 当前版本交付物（不入 git） |

## 参与贡献

欢迎提交 Issue 和 Pull Request。开始之前请阅读 [贡献指南](.github/CONTRIBUTING.md)。使用中的问题和想法可以发到 [讨论区](https://github.com/3388590759-cloud/postil/discussions)。安全问题请按 [安全策略](.github/SECURITY.md) 私下报告，不要公开提交 Issue。参与本项目即表示同意遵守 [行为准则](.github/CODE_OF_CONDUCT.md)。

## 许可证

[GPL-3.0-only](LICENSE)。安装包和便携包附带 `THIRD-PARTY-NOTICES.txt`，收录第三方库和内置字体的许可证，内置字体采用 SIL Open Font License 1.1。
