# Postil F5 MCP Server 设计文档

> **对应需求**：`docs/需求/Postil-PRD.md` §4.2（F5 MCP Server）、§5 F5.3（F5-01～F5-05）、§6.2、§6.3、§7.1、§7.2、§8.4、§8.5、§8.6
> **接口契约**：`contracts/mcp-v1.md`

---

## 1. 目标与范围

完成 Postil 与 AI 工具之间的全自动 MCP 闭环：

1. **stdio MCP 服务（F5-01）**：`postil mcp` 子命令基于官方 Rust SDK `rmcp`（3.12，`server` + `transport-io`）运行 stdio MCP 服务，和主程序共用同一可执行文件与批注引擎。
2. **双模式协同（F5-01）**：Postil 主窗口未运行时直接读写磁盘批注与文档；主窗口已运行时复用单实例命名管道（`host/src/ipc.rs`）实时刷新界面、获取阅读上下文、定位文档、读取前端实时锚点与调用 WebView 渲染校验。
3. **完整工具集与资源（F5-02、§8.5）**：实现全部 10 项工具（`list_documents`、`get_comments`、`add_comment`、`reply_comment`、`resolve_comment`、`reopen_comment`、`delete_comment`、`open_document`、`get_reader_context`、`validate_document`）及 `postil://comments/{path}` 资源模板与列表。
4. **AI 作者身份与图标（F5-03、F4.1）**：从 `initialize` 握手的 `clientInfo.name` 自动识别 Claude Code、Codex、Cursor、Windsurf、Gemini CLI 等工具，支持在设置（`settings.ai.agentNames`）中重命名，并在批注卡片、回复线程与解决记录中展示对应工具图标。
5. **一键配置 AI 工具（F5-04）**：检测本机 5 家 AI 工具的安装与配置状态，写入前展示逐行差异，确认后先备份原文件再原子写入（TOML 使用 `toml_edit` 保留原注释与排版）；同时支持移除配置、路径过期更新与手动 CLI 命令复制。
6. **提示词 `{mcp}` 联动（§8.4）**：`settings.ai.promptMcpHint`（默认 `auto`）自动在已配置任意 AI 工具 MCP 时激活 `{if mcp}` 分支，使「复制为提示词」与 `postil review` 自动引导 AI 调 `reply_comment` 和 `resolve_comment`。
7. **安全边界（F5-05、§6.2、§6.3）**：仅允许操作受支持文档及对应批注，不执行外部命令；原文模式未获单文件确认时拒绝写入 Markdown 原文。

---

## 2. 总体架构

```mermaid
flowchart LR
    AI["AI 客户端<br/>Claude Code / Codex / Cursor / Windsurf / Gemini CLI"]
    subgraph MCP["postil mcp 子进程 (host/src/mcp.rs)"]
        RMCP["rmcp ServerHandler<br/>stdio JSON-RPC 2.0"]
        TOOLS["10 工具 + 资源路由<br/>F5-05 路径/类型校验"]
        RELOC["Rust F4.4 锚点重定位<br/>精确 / 模糊 / 按块回退"]
        VAL["静态文档校验器<br/>host/src/validate.rs"]
    end
    subgraph GUI["Postil 主进程 (Tauri 2)"]
        IPC["命名管道服务<br/>host/src/ipc.rs"]
        WM["窗口与 RPC 桥<br/>wm.rs + PendingRpc"]
        WV["WebView 前端<br/>main.js / docview.js / comments.js"]
        CFG["AI 工具配置引擎<br/>host/src/ai_config.rs"]
    end
    DISK["磁盘文件<br/>.md · .postil/*.comments.json · *.review.md"]

    AI <-->|"MCP over stdio"| RMCP
    RMCP --> TOOLS
    TOOLS --> RELOC
    TOOLS --> VAL
    TOOLS <-->|"主进程运行时<br/>Named Pipe JSON"| IPC
    TOOLS -.->|"加锁原子读写"| DISK
    IPC <--> WM
    WM <-->|"postil://mcp-request<br/>invoke(mcp_reply)"| WV
    WV <-->|"ai_mcp_*"| CFG
```

---

## 3. 核心模块划分

### 3.1 Rust 后端新增与扩展

| 文件 | 职责 |
|---|---|
| `host/src/mcp.rs`（新增） | `rmcp::ServerHandler` 实现、10 个工具与 `postil://comments/{path}` 资源处理、`clientInfo.name` 身份解析、F5-05 路径安全校验、Rust 侧 F4.4 锚点重新定位与新建锚点构建、与主进程 IPC 协同及冷启动拉起逻辑 |
| `host/src/validate.rs`（新增） | 文档静态校验（断链、缺失本地图片、未定义脚注、标题层级跳跃、未闭合围栏/公式、保守 Mermaid 语法启发式与自动修复建议），并合并来自运行中 WebView 的真 `mermaid.parse` / `katex` 校验结果 |
| `host/src/ai_config.rs`（新增） | F5-04 一键配置核心：5 家 AI 工具检测、配置解析与状态判定（`configured` / `stale` / `not_configured` / `error`）、行级差异预览、`toml_edit` 保注释编辑、时间戳原子备份、防并发指纹校验写入与移除、`any_configured()` 检测 |
| `host/src/ipc.rs`（扩展） | 扩展单实例命名管道协议：新增 `OpenDocument`、`ListState`、`NotifyComments`、`GetReaderContext`、`GetCommentLocs`、`ValidateRender`，新增通用 `ipc::call` 客户端 |
| `host/src/wm.rs` / `store.rs` / `commands.rs`（扩展） | 新增 `PendingRpc`（请求 ID → `oneshot::Sender<Value>`）实现 Rust → WebView 的异步请求-响应桥；新增 `mcp_reply`、`ai_mcp_status`、`ai_mcp_preview`、`ai_mcp_apply` Tauri 命令；扩展 `EV_OPEN` / `EV_ACTIVATE` 支持 `heading`、`commentId`、`mode` 定位 |
| `host/src/cli.rs` / `main.rs`（扩展） | 将 `mcp` 从 `RESERVED` 移出为正式子命令 `Command::Mcp`；独立 Tokio 运行时启动 stdio 服务，发布版 GUI 子系统不写任何非协议内容到 `stdout` |
| `host/src/settings.rs` / `review.rs`（扩展） | 新增 `ai.agentNames`（AI 显示名映射）与 `ai.promptMcpHint`（`auto` / `always` / `never`）；打通提示词模板的 `{mcp}` 变量 |

### 3.2 前端新增与扩展

| 文件 | 职责 |
|---|---|
| `web/ui/src/ai_setup.js`（新增） | F5-04 一键配置 AI 工具对话框：展示 5 家工具检测结果、配置路径、状态徽章、`postil mcp` 命令复制、差异预览与备份确认、移除配置、AI 作者名重命名入口 |
| `web/ui/src/cards.js`（扩展） | F5-03 AI 工具识别与专属 SVG 图标（Claude Code / Codex / Cursor / Windsurf / Gemini CLI / 通用 AI），支持 `settings.ai.agentNames` 映射显示 |
| `web/ui/src/main.js` / `tabs.js` / `docview.js` / `comments.js`（扩展） | 处理 `postil://mcp-request`（`readerContext`、`commentLocs`、`validateRender`）；扩展打开与激活定位流程支持 `mode`、`heading`、`commentId`；主菜单与帮助菜单接入「配置 AI 工具（MCP）…」 |
| `web/ui/src/help.js` / `handoff.js`（扩展） | 欢迎文档按钮与帮助菜单接入新版一键配置弹窗；更新提示词模板帮助文案中 `{mcp}` 说明 |
| `web/ui/themes/app.css`（扩展） | AI 工具配置弹窗、差异对比视图、状态徽章及批注卡片 AI 图标样式（同时适配亮/暗双色与不干扰既有视觉回归） |

---

## 4. 关键细节与并发/安全处理

### 4.1 Windows GUI 子系统与 stdio 管道
- 发布版可执行文件使用 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`，MCP 客户端以管道重定向 `stdin`/`stdout` 启动 `postil.exe mcp` 时，Windows 标准句柄有效，无黑框闪烁。
- `postil mcp` 路径严禁调用 `platform::print` 向 `stdout` 输出任何文本；日志只写 `postil.log`（调试版写 `stderr`）。
- `open_document` 冷启动 Postil 主进程时，必须设置 `Stdio::null()` 与 `CREATE_NO_WINDOW`，防止子进程继承 MCP 的 `stdout` 写端导致客户端误判服务未关闭。

### 4.2 锚点重新定位与同步
- `get_comments` 在主进程运行且文档已打开时，通过 IPC 向对应窗口请求 `cmts.aiLocs()` 获取阅读视图的实时重定位结果（覆盖表格单元格与 Mermaid 元素）。
- 文档未打开或主进程未运行时，由 `mcp.rs` 执行 Rust 侧 F4.4 四步重定位（屏蔽原文 `<!-- @postil ... -->` 注释后）：精确匹配（quote + prefix/suffix）→ 唯一原文匹配 → 行级/片段双字组模糊匹配（相似度 ≥ 0.75，优先最近行号）→ 所属标题/块回退 → 标为 `lost`。
- 写批注（`add_comment` / `reply_comment` / `resolve_comment` / `reopen_comment` / `delete_comment`）全部走既有 `comments::apply_with`（文件锁 + 按 ID 合并 + 原子替换 + `.review.md` 镜像），随后立即发 IPC `NotifyComments` 通知主进程 `Watch::resync()` 并广播 `EV_COMMENTS`（原文模式附带 `EV_DOCS_CHANGED`）。

### 4.3 一键配置安全与隔离
- `POSTIL_AI_HOME` 环境变量可覆盖用户主目录，供单元测试与端到端测试完全隔离，绝不触碰开发者本机真实 AI 工具配置。
- 预览返回原文件内容指纹 `expectHash`，写入时复核磁盘指纹一致才备份并原子写盘；遇到格式损坏的 JSON/TOML 配置文件明确报错，绝不覆盖。
- Codex 的 `config.toml` 使用 `toml_edit::DocumentMut` 局部修改 `[mcp_servers.postil]` 表，原文件所有注释、空行与其他配置项逐字保留。

---

## 5. 验证策略

1. **Rust 单元测试**：覆盖 `cli`（`postil mcp`）、`ai_config`（5 家工具检测/差异/备份/写入/更新/移除/损坏保护/TOML 保注释）、`validate`（断链/缺图/脚注/标题跳跃/围栏/Mermaid 启发式修复）、`mcp`（F5-05 路径安全拦截、作者识别与重命名、F4.4 重定位、全部 10 工具与资源逻辑）、`settings`（`ai.agentNames` / `ai.promptMcpHint`）、`review`（`{mcp}` 自动联动）。
2. **端到端与 MCP 契约测试（`tests/e2e/test_f5_mcp.py`）**：
   - 使用真实构建的 `postil.exe mcp`（含发布版 `windows_subsystem = "windows"`）走真实 stdio JSON-RPC 2.0 握手与全工具调用；
   - 模拟 **Claude Code**、**Codex**、**Cursor** 三个客户端 `clientInfo.name` 端到端走通「`list_documents` → `get_comments` → 修改文档 → `reply_comment` → `resolve_comment` → 界面实时刷新与作者图标核验」（对应 PRD §10.2）；
   - 覆盖独立模式（无 GUI）与联动模式（GUI 运行中）的旁路与原文模式批注读写、`add_comment`（quote/line/heading/document）、`reopen_comment`、`delete_comment`、`open_document`（含冷启动、行号/标题/批注跳转与模式切换）、`get_reader_context`（视口行范围、标题、选区）、`validate_document`（静态与 WebView 真 Mermaid/KaTeX 校验）、`postil://comments/{path}` 资源读取、F5-05 安全边界拒绝、F5-04 五家工具一键配置（预览差异 → 备份 → 写入 → `{mcp}` 提示词联动 → 移除）。
3. **全套回归**：跑通全部既有 11 套端到端测试与 20 张视觉回归。

---

## 9. 验收结果（V0.6.4，2026-11-30）

- **构建与打包**：`node tools/build.mjs`（0 警告，`host/target/release/postil.exe` 18.8 MB）+ `node tools/pack.mjs`（`release/Postil-Portable_V0.6.4.zip` 8.0 MB，SHA-256 `210FB23E71407495BB49F7BBD9B687D866EAC2FFA38B8CFB692DE813CAEEBE99`，自动收集 npm 131 个 + Rust crate 268 个第三方许可证）。
- **单元测试**：`cd host && cargo test` **136/136 通过**（覆盖 `mcp::tests`、`validate::tests`、`ai_config::tests`、`settings::tests::ai_settings_defaults_and_sanitize`、`review::tests::template_language` `{if mcp}` 分支及全部既有单测）。
- **F5 MCP 端到端测试（`tests/e2e/test_f5_mcp.py`）**：
  - 发布版 `host/target/release/postil.exe`：**8/8 通过**；
  - 便携包解压后 `Postil/postil.exe`：**8/8 通过**；
  - 覆盖：真实 stdio JSON-RPC 握手与 10 工具/资源模板清单、无界面独立读写与锚点重定位/原文确认保护、F5-05 安全边界、`open_document` 冷启动与热定位（行号/标题/已解决批注/模式）、Claude Code / Codex / Cursor 三工具闭环与实时刷新/独立图标/自定义重命名、`get_reader_context`（阅读与源码模式）、`validate_document`（静态 + WebView 真实 Mermaid 自动修复与 KaTeX）、F5-04 一键配置界面（5 工具检测/diff 预览/备份写入/Codex 保注释/损坏保护/`{mcp}` GUI+CLI 自动联动/移除）。
- **全量 12 套发布版端到端回归**：**199/200 通过**（11/12 套 100% 全绿）：
  - F1 `29/29`（含 `postil mcp` 空 stdin 静默退出 0、已运行单实例 35–44ms、0 错误日志）；
  - F2 `14/14`；F3 `23/23`（1MB 输入 P95 7.6ms，100KB 预览中位 258ms / 最大 274ms）；
  - F4 旁路 `13/13`（重定位 19/20 = 95%）；F4 原文 `8/8` + 23 项审查回归 `23/23`；
  - F5 MCP `8/8`；F6 `15/16`（仅既有 94KB 表格 500ms 阈值在降频/高负载下波动，与 V0.4.5～V0.6.3 一致）；
  - F8 导出 `13/13`；F9 侧栏与文件夹树 `22/22`；
  - F12 主题与视觉回归 `17/17`（20 张整篇截图最大差异 `0.0725%` ≪ `0.2%`，0 新建）；
  - F13 欢迎文档/帮助/设置 `14/14`。
