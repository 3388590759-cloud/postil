# Postil F4 原文模式（HTML 注释）设计

> 对应 PRD §5 F4.3 模式二（原文模式 HTML 注释）、§6.2（原文模式批注写入单独确认、不改写未改动行）、§8.2（HTML 注释格式）　｜　版本 0.6.2　｜　2026-11-28

## 1. 目标与边界

Postil 默认采用旁路文件（`.postil/<文件名>.comments.json`）存储批注，保持 Markdown 原文一字不动；当用户希望**不产生 `.postil/` 隐藏文件夹**、或协作的 AI 工具不支持 MCP 而直接读写 `.md` 原文时，可以启用**原文模式（HTML 注释）**：

- 批注以 `<!-- @postil ... -->` HTML 注释形式写在所附顶层 Markdown 块的前一行（全文意见放在文件末尾）；
- 在 GitHub、Typora、Postil 阅读视图以及全部 F8 导出/打印产物中默认不可见；
- AI 工具无需额外协议即可直接阅读原文批注、修改正文、回复线程、把 `status=open` 改为 `status=resolved`，或直接删掉该注释表示已处理；
- 当 AI 修改文件并删除某条原文批注注释时，Postil 自动识别为“已处理”并记入本机历史，用户可随时查看、单条恢复到文档或清除；
- 支持**全局默认切换**（`settings.comments.storage`: `"sidecar"` | `"inline"`，主菜单/设置文件热生效）和**单文件切换并自动迁移已有批注**（`sidecar ⇄ inline` 双向无损迁移）；
- 严守 PRD §6.2 与原则 2：仅对可编辑 Markdown 文档生效（排除 `.mdx`、`*.review.md` 与非 Markdown 文件）；任何首次写入文档原文的操作都必须经用户**单独确认**；写入时只触及变动批注的字节区间，原编码（UTF-8 / UTF-8 BOM / UTF-16 / GBK / GB18030 / Big5）、BOM、换行符（CRLF / LF / CR / 混合）及未改动行逐字节保留；原文模式全程**绝不在文档目录创建 `.postil/`**。

详细格式契约见 `contracts/inline-comments-v1.md`。

## 2. 模块划分

| 文件 | 职责 |
|---|---|
| `contracts/inline-comments-v1.md` | 对外数据格式契约：`<!-- @postil ... -->` 首行属性、元数据行、线程与 `resolved:`、放置规则、`-->` 转义规则与 AI 宽松解析约定 |
| `host/src/inline.rs` | 原文模式核心引擎：单文件偏好与确认记录（`<data_dir>/comment-storage.json`）、本地文件锁（`<data_dir>/locks/`）、本地已移除历史与审阅说明映射（`<data_dir>/inline-history/`）、Markdown 顶层块扫描器、宽松解析器、字节级外科手术写回（`apply_ops_to_text`）、`-->` 可逆转义、磁盘 3 轮防覆盖写入、双方向迁移（`switch_storage`）、`save_doc` 后同步已知基线 |
| `host/src/paths.rs` | 新增 `comment_storage_file()`、`inline_history_dir()`、`locks_dir()`，所有原文模式辅助数据均存在应用数据目录，零污染文档目录 |
| `host/src/settings.rs` | 新增 `comments.storage`（`"sidecar"` \| `"inline"`，默认 `"sidecar"`）及其校验与读取辅助 `comment_storage()` |
| `host/src/comments.rs` | `Snapshot` 扩展存储模式、单文件覆盖、写入确认、支持标记与 `history` / `newlyRemoved`；`load_with` / `apply_with` 按解析出的存储模式透明路由至旁路或原文引擎 |
| `host/src/review.rs` | `prompt_with` / `write_with_paths` / `sync_with` 打通原文模式；`fallback` 经 `inline::mask_postil_comments` 屏蔽注释内 `quote:` 避免误匹配行号；审阅文件在原文模式下同样支持双向同步且不建 `.postil/` |
| `host/src/commands.rs`、`main.rs` | 扩展 `comments_load`、`comments_apply`、`save_doc`（原子同步已知基线）；新增 `comments_switch_storage`、`comments_set_file_storage`、`comments_inline_draft`、`comments_parse_inline`、`comments_history_restore`、`comments_history_dismiss`、`comments_renamed_inline`；`postil review` CLI 支持原文模式 |
| `web/ui/src/anchor.js` | `locate(idx, c, { inline })`：原文模式下优先定位紧随注释后的顶层块（`blockAtLine`），在其内部精确/模糊查找 `quote`，再按需回退全文定位或块定位 |
| `web/ui/src/comments.js` | 原文模式状态管理、首次写入单独确认对话框（确认写入原文 / 改为旁路存储 / 取消）、未保存草稿态内存批注与修改建议单步撤销、源码实时解析（`syncLiveDraft`）、单文件双向迁移、已移除历史弹窗与恢复/清除、另存为登记 |
| `web/ui/src/docview.js` | `syncInlineDoc` 静默同步原文批注写盘后的文档与编辑器状态（不进未保存、不触发文件树误标“改”）；外部重载与主动保存触发原文批注刷新 |
| `web/ui/src/rail.js`、`commentlist.js`、`handoff.js`、`main.js`、`themes/app.css` | 批注栏与批注列表的“原文”可点击徽章、`AI 已移除 N 条批注 · 查看历史` 提示条、存储模式菜单（单文件切换 + 全局默认 + 历史入口）、已移除历史对话框样式与暗色适配 |

## 3. 核心设计要点

### 3.1 存储模式判定顺序

单文档生效的存储模式由 `inline::resolve_storage` 按以下优先级确定：

1. 非可编辑 Markdown（`.mdx`、`*.review.md`、`.txt`/`.json`/`.mmd` 等）一律 `sidecar`（`canInline = false`）；
2. 若 `<data_dir>/comment-storage.json` 存在该路径的显式单文件偏好，按偏好执行；
3. 自动识别：同目录已有 `.postil/<文件名>.comments.json` → `sidecar`；否则若文档原文包含有效 `<!-- @postil` 注释块 → `inline`；
4. 两者均无 → 采用全局设置 `settings.comments.storage`（默认 `sidecar`）。

切换全局默认设置时，正在打开的干净且无显式偏好、无已有批注的文档立即跟随更新；已有旁路文件的文档不受影响。

### 3.2 Markdown 顶层块扫描与零破坏放置

`inline::scan_blocks` 逐行识别 YAML front matter、HTML 注释、反引号/波浪号代码围栏、独立数学块 `$$`、ATX/Setext 标题、分隔线、GFM 表格、引用块、列表与普通段落：

- **跳过伪注释**：YAML front matter、围栏代码块（```` ``` ```` / `~~~`）与普通 HTML 注释内的 `@postil` 文本均不会被解析或改写；
- **不打断块语法**：表格单元格、Mermaid 节点/连线、代码块、引用块、列表项的批注注释一律放在整个顶层块的首行之前；位于 front matter 行号的锚点自动顺延至 front matter 之后的首个正文块前；`scope=document` 全文意见统一置于文件末尾；
- **外科手术式写回**：`apply_ops_to_text` 只为新增、修改或删除的批注生成字节区间补丁，未变动的其他注释与全文所有未改动行逐字节原样保留；
- **`-->` 可逆转义**：批注正文、引用、替换文本中的 `-->` / `--!>` 统一双向转义为 `--\>` / `--!\>`（反斜杠计数双射，普通 `---` 与 `--` 不动），避免提前闭合 HTML 注释。

### 3.3 原文写入确认、编码保留与未保存草稿闭环

- **单独确认（§6.2）**：通过单文件切换对话框切换到原文模式时一并确认；通过全局默认或打开已含 `@postil` 的外部文件进入原文模式时，首次发起任何写原文操作前弹出确认框（`确认写入原文` / `改为旁路存储` / `取消`），确认后记录在 `comment-storage.json` 中，同一文档不再重复询问；
- **编码与换行保留**：所有写盘统一复用 `docs::save_doc`，保留原编码（含 GBK/GB18030/UTF-8 BOM/UTF-16）、BOM 与主换行符，并在 3 轮乐观并发校验内重读最新磁盘内容重做 `Op`，绝不覆盖同时发生的 AI 修改；
- **未保存草稿与修改建议**：当编辑器处于未保存状态（`dirty === true`）时，批注增删改通过 `comments_inline_draft` 作用在内存草稿上并推入 CodeMirror 撤销栈，随 `Ctrl+S` 一起落盘；原文模式下的“应用修改建议”将正文替换与注释标记 `status=resolved` 合并进编辑器草稿（不自动落盘，`Ctrl+Z` 同步回退正文与状态，放弃保存时磁盘零残留）；用户在源码/分屏里直接手改 `<!-- @postil ... -->` 时通过 `comments_parse_inline` 实时刷新批注栏。

### 3.4 AI 删除注释识别与本地历史

- `<data_dir>/inline-history/<hash>.json` 记录每个原文模式文档最近一次已知的批注列表 `known` 与已移除历史 `history`（上限 200 条）；
- 所有本应用主动写盘路径（`comments_apply`、`switch_storage`、`restore_history_entry`、`review::sync_parsed_inline` 以及 `save_doc` 内的 `sync_after_own_save`）均在返回前原子刷新 `known`，彻底消除保存后紧随外部修改的竞态；
- 外部（如 AI）修改 `.md` 触发自动重载或重新打开文档时，若 `known` 中的批注已不在磁盘文本中，Postil 将其视为“已处理”记入 `history`，弹出带「查看历史」按钮的通知，并在批注栏与批注列表显示历史提示条；用户可随时打开历史对话框查看完整线程、一键恢复到文档或清除记录。

## 4. 验证结果（V0.6.2 发布版）

| 验证项 | 结果 | 要点 |
|---|---|---|
| Rust 单元测试（`cargo test`） | **127 / 127 通过**（0 编译告警） | 新增 7 项 `inline::tests`（§8.2 格式与宽松解析、跳过围栏与普通注释、`-->` 转义、表格/CRLF 保留、GBK+CRLF 双向迁移与外部移除历史恢复、单行省略 `id` 回写与保留兄弟注释、多行字段/空白替换/元素/front matter 保护）、1 项 `review::tests::inline_mode_prompt_write_and_review_sync_roundtrip` 与 `settings::tests` `comments.storage` 校验 |
| `tests/e2e/test_f4_inline.py` | **8 / 8 通过** | 覆盖 §6.2 首次写入确认（取消 / 改为旁路 / 确认写入）、四类批注对象 + GBK+CRLF + `-->` 转义 + 零 `.postil/` + 阅读零泄漏、线程/撤销与修改建议草稿应用/撤销/落盘、AI 宽松解析/省略 `id` 回写/AI 删除记历史与查看/恢复/清除、UTF-8 BOM+CRLF 单文件双向无损迁移与非 Markdown 拒绝、全局切换隔离与草稿实时解析、`Ctrl+Shift+C` / `.review.md` 双向同步 / CLI `postil review` / F8 导出零泄漏 / 另存为、主菜单与原文徽章菜单及窄窗口批注列表历史栏 UI、日志零前端错误 |
| `tests/e2e/test_f4.py` | **13 / 13 通过** | 旁路模式全部功能零回归（重新定位 19/20 = 95%，外部批注刷新 230ms，审阅同步 231ms） |
| 全量 10 套发布版回归 | **168 / 169 通过** | F1 29/29、F2 14/14、F3 23/23（1MB 输入 P95 6.8ms，100KB 预览 226ms）、F4 13/13、F4-inline 8/8、F8 13/13、F9 22/22、F12 17/17（20 张视觉回归最大差异 0.0033%，0 新建）、F13 14/14；F6 15/16（仅既有 94KB 表格 500ms 阈值波动，原子写入刷新 232–236ms） |

### 需手动验证项

- 在 GitHub 网页端与 Typora 中打开含 `<!-- @postil ... -->` 的 Markdown 文档确认注释不可见且块排版正常；
- 使用真实 AI CLI（Claude Code / Codex / Cursor）直接阅读并修改含原文批注的文档、或删除注释观察历史记录流转。
