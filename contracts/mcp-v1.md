# Postil MCP Server 接口契约（v1）

> **对应需求**：`docs/需求/Postil-PRD.md` F5.3（F5-01～F5-05）、§8.5、§8.6、§6.2、§6.3
> **协议载体**：Model Context Protocol（MCP）over `stdio`（官方 Rust SDK `rmcp`），子命令 `postil mcp`

---

## 1. 启动、传输与运行模式

- **启动命令**：`postil mcp`（在 Windows 便携版或未加入 `PATH` 时使用绝对路径 `<路径>\postil.exe mcp`）。
- **传输协议**：标准 MCP stdio（换行分隔 JSON-RPC 2.0）；`stdout` 仅输出 JSON-RPC 帧，任何日志不得写入 `stdout`。
- **双模式协同**：
  - **独立模式**（Postil 主窗口未运行）：直接读写受支持文档的旁路批注（`.postil/<文件名>.comments.json`）、已确认的原文批注（`<!-- @postil ... -->`）与审阅文件（`<文件名>.review.md`），沿用同一套文件锁、按 ID 合并与原子替换协议。
  - **联动模式**（Postil 主窗口已运行）：通过本机单实例命名管道（`\\.\pipe\postil-<会话>-<哈希>`）与运行中的 Postil 实时同步——写批注后立即刷新界面、查询阅读上下文、获取页面最新锚点定位、打开并定位文档、复用 WebView 渲染引擎执行 Mermaid / KaTeX 校验。

---

## 2. 安全边界（F5-05、§6.2、§6.3）

1. **受支持文档限制**：所有接受 `path` 的工具与资源仅允许操作 Postil 受支持的文档类型（`.md`、`.markdown`、`.mdown`、`.mkd`、`.mkdn`、`.mdx`、`.mmd`、`.mermaid`、`.dot`、`.gv`、`.csv`、`.tsv`、`.json`、`.yaml`、`.yml`、`.log`、`.txt`），明确拒绝 `.postil/` 内文件、`*.comments.json`、目录、Windows 设备路径（如 `\\.\...`、`CON`/`NUL`）与任意非文档文件。
2. **最小写入面**：仅读写调用方显式指定路径下的文档及其批注/审阅文件；批注操作默认写入旁路 JSON，不改动文档正文。
3. **原文模式确认保护**：当目标文档采用原文模式（HTML 注释）且尚未获得用户的单文件原文写入确认时，拒绝通过 MCP 修改该 Markdown 文件，并返回可读说明引导用户先在 Postil 中确认或切换旁路存储。
4. **不执行外部命令**：MCP Server 不接受也不执行任何用户传入的 shell/外部命令；仅 `open_document` 在主窗口未运行时启动当前可执行文件自身（`current_exe()`）以打开界面，且严格隔离标准句柄（`Stdio::null()`），不占用 MCP 的 stdio 管道。

---

文件操作以规范化后的实际文档为准。目录枚举跳过重解析目录，超过深度或数量限制时返回 `truncated: true`。资源列表仅包含成功读取且有批注的文档。

## 3. 作者身份（F5-03、F4.1）

从 MCP `initialize` 握手的 `clientInfo.name` 识别调用方 AI 工具，按以下默认映射归类并生成 `author = { "name": <显示名>, "kind": "agent", "client": <工具标识> }`：

| `clientInfo.name` 匹配规则（不区分大小写） | `client` 标识 | 默认显示名 |
|---|---|---|
| 含 `claude` | `claude-code` | `Claude Code` |
| 含 `codex` | `codex` | `Codex` |
| 含 `cursor` | `cursor` | `Cursor` |
| 含 `windsurf` 或 `codeium` | `windsurf` | `Windsurf` |
| 含 `gemini` | `gemini-cli` | `Gemini CLI` |
| 其他非空名称 | 规范化小写标识 | 原名称（去控制字符，≤ 40 字） |
| 缺失或为空 | `ai` | `AI` |

用户可在 `settings.json` 的 `ai.agentNames`（按 `client` 标识、默认显示名或原始 `clientInfo.name` 匹配）中重命名任意 AI 工具的显示名；界面仍依据 `author.client` 或 `author.name` 显示对应工具图标。

---

## 4. 工具清单（10 项）

所有工具成功时返回 `isError: false`，`content[0]` 为 UTF-8 JSON 文本；业务级错误（如文件不存在、不支持的类型、批注 ID 不存在、锚点未命中、原文写入未确认）返回 `isError: true` 与清晰错误说明，便于 AI 工具理解与重试。

### 4.1 `list_documents`

列出工作区、已打开的文档或指定目录下的受支持文档。

- **输入参数**：
  - `root?: string` — 可选目录路径；传入时递归扫描该目录下受支持的文档（跳过 `.git`、`node_modules`、`.postil`、`target`、`dist`、`build`、隐藏目录与 `*.review.md`，上限 500 份）。省略时优先返回运行中 Postil 的已打开文档与工作区文档，否则回退到最近会话与文件记录。
- **返回 JSON**：
  ```json
  {
    "source": "root | running | session",
    "root": "D:\\docs",
    "truncated": false,
    "documents": [
      {
        "path": "D:\\docs\\方案.md",
        "name": "方案.md",
        "open": true,
        "openComments": 2,
        "resolvedComments": 1,
        "storage": "sidecar",
        "modifiedAt": "2026-11-30T08:30:00+08:00"
      }
    ]
  }
  ```

### 4.2 `get_comments`

读取指定文档的批注列表（先同步同名 `.review.md` 进度），返回重新定位后的**当前**行号、所属标题和原文片段，并单独标出失去定位的批注。

- **输入参数**：
  - `path: string`（必填）— 文档路径
  - `status?: "open" | "resolved" | "all"`（默认 `"open"`）
  - `priority?: "must" | "should" | "could"`（可选过滤）
- **返回 JSON**：
  ```json
  {
    "path": "D:\\docs\\方案.md",
    "storage": "sidecar",
    "total": 3,
    "openCount": 2,
    "resolvedCount": 1,
    "lostCount": 0,
    "lostComments": [],
    "comments": [
      {
        "id": "c_01JDX6Q8ZK3M",
        "kind": "comment",
        "priority": "must",
        "status": "open",
        "scope": "range",
        "line": 42,
        "endLine": 42,
        "heading": "3.2 切换步骤",
        "quote": "预计停机 30 分钟",
        "originalQuote": "预计停机 30 分钟",
        "target": null,
        "anchorStatus": "exact",
        "lost": false,
        "changed": false,
        "suggestion": null,
        "resolution": null,
        "thread": [],
        "createdAt": "2026-11-30T08:30:00+08:00",
        "updatedAt": "2026-11-30T08:30:00+08:00"
      }
    ]
  }
  ```
  - `anchorStatus` 取值：`"exact"`（精确命中）、`"changed"`（模糊或按块回退命中，原文已变化）、`"lost"`（失去定位）、`"document"`（全文意见）。
  - `lostComments` 单独列出本次结果中所有 `lost === true` 的批注摘要（`id`、`originalQuote`、`line`、`heading`）。

页面位置只在保存版本与当前磁盘指纹一致时使用。有未保存草稿时，行号和引用按磁盘正文计算。读取前同步可能写回批注，因此 `readOnlyHint` 为 `false`。同步失败时，工具和对应资源返回可重试错误。

### 4.3 `add_comment`

AI 主动在指定文档上新增一条批注（如向作者提问、指出遗漏或给出修改建议）。

- **输入参数**：
  - `path: string`（必填）— 文档路径
  - `anchor?: object` — 定位信息（`quote` / `line` / `heading` 三选一；省略时记为全文意见 `scope = "document"`）：
    - `quote?: string` — 原文片段（在文档中匹配，可配合 `line` 消歧），建 `scope = "range"`
    - `line?: integer` — 源码行号（从 1 开始，可选 `endLine`），建 `scope = "block"`
    - `heading?: string` — 目标标题文字，建 `scope = "block"`
  - `kind?: "comment" | "suggestion" | "question"`（默认 `"comment"`）
  - `body: string`（必填；`suggestion` 允许为空串但须给出 `replace`）
  - `priority?: "must" | "should" | "could"`（可选）
  - `replace?: string`（`kind = "suggestion"` 时的替换文字）
- **返回 JSON**：`{ "ok": true, "id": "c_...", "path": "...", "storage": "sidecar", "scope": "range", "line": 42, "heading": "..." }`

修改建议必须给出精确的 `anchor.quote`，首尾空白参与匹配。用 `line` 和可选的 `endLine` 限定目标行。目标不唯一或引用与指定行不符时返回错误，客户端可补充原文后重试。普通意见仍可只给行号或标题。

### 4.4 `reply_comment`

向已有批注的讨论线程追加一条回复。

- **输入参数**：`path: string`、`id: string`、`body: string`（均必填）
- **返回 JSON**：`{ "ok": true, "id": "c_...", "messageId": "m_...", "path": "..." }`

### 4.5 `resolve_comment`

将指定批注标记为已解决，可选附带处理说明（写入 `resolution.note`）。同步更新同名 `.review.md`（若存在）。

- **输入参数**：`path: string`、`id: string`（必填）、`note?: string`（可选）
- **返回 JSON**：`{ "ok": true, "id": "c_...", "status": "resolved", "path": "..." }`

### 4.6 `reopen_comment`

重新打开一条已解决的批注（清空 `resolution`）。同步更新同名 `.review.md`（若存在）。

- **输入参数**：`path: string`、`id: string`（必填）
- **返回 JSON**：`{ "ok": true, "id": "c_...", "status": "open", "path": "..." }`

### 4.7 `delete_comment`

删除指定批注。批注不存在时返回 `isError: true`。同步更新同名 `.review.md`（若存在）。

- **输入参数**：`path: string`、`id: string`（必填）
- **返回 JSON**：`{ "ok": true, "id": "c_...", "deleted": true, "path": "..." }`

### 4.8 `open_document`

让 Postil 打开文档并定位到指定行、标题或批注；若 Postil 主窗口尚未运行则自动启动它。

- **输入参数**：
  - `path: string`（必填）
  - `line?: integer`（1 基源码行号）
  - `heading?: string`（标题文字或锚点 slug）
  - `comment_id?: string`（批注 ID；若该批注已解决，界面自动展开已解决视图并激活该卡片）
  - `mode?: "read" | "source" | "split"`（切换显示模式）
- **返回 JSON**：`{ "ok": true, "path": "...", "launched": false, "mode": "read", "line": 42, "heading": null, "commentId": null }`

指定位置时，以目标页面的定位回执判断成功。标题或批注不存在、窗口关闭或超时均返回错误。重复解决已解决批注会保留原处理人、时间和说明。

### 4.9 `get_reader_context`

读取用户当前在 Postil 活动窗口里正在看的位置与选区。

- **输入参数**：无（`{}`）
- **返回 JSON**：
  ```json
  {
    "running": true,
    "open": true,
    "path": "D:\\docs\\方案.md",
    "mode": "read",
    "dirty": false,
    "workspace": "D:\\docs",
    "viewport": { "startLine": 35, "endLine": 68 },
    "heading": "3.2 切换步骤",
    "visibleHeadings": [{ "level": 2, "text": "3.2 切换步骤", "line": 36 }],
    "selection": { "text": "预计停机 30 分钟", "startLine": 42, "endLine": 42 },
    "activeCommentId": "c_01JDX6Q8ZK3M"
  }
  ```
  Postil 未运行时返回 `running: false, open: false, path: null, ...`。

### 4.10 `validate_document`

校验文档的链接、图片、脚注、标题层级、围栏/公式结构以及 Mermaid / KaTeX 渲染错误。

- **输入参数**：`path: string`（必填）
- **返回 JSON**：
  ```json
  {
    "path": "D:\\docs\\方案.md",
    "valid": false,
    "rendererChecked": true,
    "summary": { "errors": 1, "warnings": 0 },
    "issues": [
      {
        "type": "mermaid",
        "severity": "error",
        "line": 24,
        "message": "...",
        "autoFixable": true,
        "fixSuggestion": "flowchart LR\n  A[\"含(括号)节点\"] --> B"
      }
    ]
  }
  ```
  - `type` 取值：`mermaid`、`katex`、`broken-link`、`missing-image`、`undefined-footnote`、`heading-skip`、`syntax`。
  - 菜单、命令行和 MCP 使用同一后台 WebView 检查文档快照，包括 Mermaid 实际绘图、KaTeX 公式与 Markdown 锚点。校验成功执行时返回 `rendererChecked: true`，执行失败时返回工具错误。
  - `line` 从 1 开始。`autoFixable` 为 true 时，`fixSuggestion` 是已通过 Mermaid 解析的完整图表源码，不含 Markdown 围栏。校验只读。

---

## 5. 资源（Resources）

- **资源模板**：`postil://comments/{path}`（MIME 类型 `application/json`）。
  - `{path}` 为文档绝对路径（支持百分号编码，如 `postil://comments/D%3A%5Cdocs%5C%E6%96%B9%E6%A1%88.md`，亦兼容未编码路径）。
  - 返回内容遵循 `contracts/comments-v1.schema.json` 结构，包含 `schema`、`version`、`file`、`storage`、`comments`。
- **静态资源列表（`resources/list`）**：列出当前已打开（或最近会话）且包含批注的文档对应的 `postil://comments/{path}` 条目。

---

## 6. 一键配置目标路径（F5-04）

| AI 工具 | 配置文件路径（相对用户主目录） | 格式与结构 | 写入前备份 |
|---|---|---|---|
| Claude Code | `~/.claude.json` | JSON `mcpServers.postil = { "type": "stdio", "command": "<exe>", "args": ["mcp"] }`（同步给出 `claude mcp add --scope user postil -- "<exe>" mcp` 命令） | `<原文件>.postil-bak-<时间>` |
| Codex | `~/.codex/config.toml` | TOML `[mcp_servers.postil]` `command = "<exe>"`、`args = ["mcp"]`（`toml_edit` 保留原注释与排版；同步给出 `codex mcp add postil -- "<exe>" mcp`） | 同上 |
| Cursor | `~/.cursor/mcp.json` | JSON `mcpServers.postil = { "command": "<exe>", "args": ["mcp"] }` | 同上 |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | JSON `mcpServers.postil = { "command": "<exe>", "args": ["mcp"] }` | 同上 |
| Gemini CLI | `~/.gemini/settings.json` | JSON `mcpServers.postil = { "command": "<exe>", "args": ["mcp"] }` | 同上 |

更新服务路径时保留其他配置字段。Codex 的 `enabled=false` 显示为已禁用，自动 MCP 提醒只计入已启用且启动参数有效的条目。
