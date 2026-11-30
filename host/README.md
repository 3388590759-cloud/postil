# host — Postil 桌面应用的 Rust 核心

Tauri 2 应用（crate 名 `postil`），负责窗口与标签路由、单实例、会话持久化、文件读写与编码、未保存内容的备份、批注文件的读写与监视、文件夹树的列出与监视、设置、文件关联和命令行。页面在 `../web/ui/`，构建时嵌进 exe。

## 构建与运行

- 发布构建：在仓库根目录运行 `node tools/build.mjs`（会先同步版本号、准备 `web/ui/vendor/`），产物 `host/target/release/postil.exe`
- 调试构建：`cargo build`（带控制台窗口，日志同时打印到控制台）；需要 WebView 开发者工具时加 `--features devtools`
- 运行：`postil.exe [文件[:行号] | 文件夹]…`，`postil --help` 查看全部参数

## 测试

- 单元测试：`cargo test`（命令行解析、编码识别与写出、保存与外部变化检查、独占锁重试、备份、批注文件的读写与合并、MCP 工具与锚点重定位及安全边界、文档静态校验、AI 工具配置差异与备份写入、文件监视与轮询回退、文件夹树的列出与监视、导出剪贴板格式与长图分片拼接、内置欢迎文档物化与重置、设置与严格加载、会话与文件状态、文件关联注册表读写等；文件关联测试写在隔离的 HKCU 子键下）
- 端到端测试：仓库根目录 `python -X utf8 tests/e2e/test_f1.py`（`test_f2.py`、`test_f3.py`、`test_f4.py`、`test_f4_inline.py`、`test_f5_mcp.py`、`test_f6.py`、`test_f8.py`、`test_f9.py`、`test_f12.py`、`test_f13.py` 参数相同）

## 模块

| 文件 | 职责 |
|---|---|
| `src/main.rs` | 入口：解析命令行 → 单实例判断（转交或成为主进程）→ 启动 Tauri |
| `src/cli.rs` | 命令行：`文件[:行号]`、文件夹、`--new-window`、文件关联开关、`review` / `mcp` 子命令（不启动界面）、预留子命令 |
| `src/ipc.rs` | 单实例与本地 IPC：命名互斥体 + 命名管道（每行一条 JSON）；`postil mcp` 复用这条通道与运行中的主进程同步打开定位、批注刷新与阅读上下文，并兼容旧版渲染请求 |
| `src/wm.rs` | 窗口管理：创建与恢复窗口、打开请求路由与查重、标签拖出与合并、窗口事件（有未保存修改时拦下关窗交给页面询问）、启动时按备份恢复没进会话的文件、跨窗口广播与 MCP 请求桥接（`mcp_open_document` / `mcp_list_state` / `mcp_notify_comments` / `mcp_rpc`） |
| `src/store.rs` | 应用状态与持久化：会话、每个文件的状态、最近关闭；400ms 合并写盘、原子替换 |
| `src/model.rs` | 会话与文件状态的数据结构（标签上未知字段原样保留） |
| `src/docs.rs` | 读文件：BOM → UTF-8 → chardetng 猜编码，换行符识别，按扩展名区分文档类型，内容指纹，占用重试（12 次 × 50ms）；`check_doc` 外部变化检查（未变不解码不传全文）；写文件：按原编码和 BOM 编码（GBK 写不出时用 GB18030）、保存前比对磁盘指纹、临时文件 + `ReplaceFileW` 原子替换 |
| `src/merge.rs` | 冲突合并（F3-07）：行级 Myers 差异与三方合并（不重叠与收敛修改自动合并、冲突块剥离首尾收敛行、无基准回退二方对比、保留每行换行符并对齐磁盘统一换行变更）；`prepare` 读取磁盘最新版并生成合并方案 |
| `src/backup.rs` | 未保存内容的备份（数据目录 `backups/<标签 id>.json`）：写、删、按标签 id / 来源标签 / 路径查找 |
| `src/comments.rs` | 批注文件 `.postil/<文件名>.comments.json`（F4.3 旁路模式）与统一批注读写路由（`load_with` / `apply_with`）：按操作修改、加锁合并、原子替换；格式有误或更新版本写的文件不覆盖。格式契约见 `../contracts/comments-v1.schema.json` |
| `src/inline.rs` | 批注原文模式（F4.3 模式二、`<!-- @postil ... -->` HTML 注释）：单文件偏好与写入确认记录（`<data_dir>/comment-storage.json`）、本地文件锁（`<data_dir>/locks/`）、AI 删除批注历史与恢复（`<data_dir>/inline-history/`）、Markdown 顶层块扫描与零破坏放置、宽松解析、`-->` 可逆转义、字节级局部写回及旁路 ⇄ 原文自动迁移。格式契约见 `../contracts/inline-comments-v1.md` |
| `src/watch.rs` | 稳健文件监视（F6-01、F4.3、F5.1 ②）：监视已打开文档的父目录、符号链接目标父目录和 `.postil`，回调层精确过滤，文档 200ms / 批注与审阅 150ms 独立防抖，兼容原子写入与先删后建；每秒核对父目录身份，目录被换掉时重新注册；网络盘（UNC / `DRIVE_REMOTE`）或系统监视失败时自动切到轮询回退（每 3 轮为小文件算一次内容哈希），汇报各文档的监视方式 |
| `src/tree.rs` | 侧栏文件夹树（F9-02）：列出文件夹的一层（子文件夹和受支持的文件，带修改 / 创建时间；跳过隐藏项和依赖目录；自然顺序；上限 2000 项）；`TreeWatch` 监视各窗口展开着的文件夹：每个根一次系统递归监视 + 回调过滤（不给子文件夹开句柄，不妨碍在资源管理器里改名），网络盘逐个轮询目录签名，根被删除时改轮询、重新出现后恢复 |
| `src/review.rs` | 交给 AI（F5.1 ①②）：整理待处理批注、提示词模板（`{变量}`、`{if}`、`{each}`，含 `{mcp}` 自动联动）、审阅文件 `<文件名>.review.md` 的生成、解析、同步回批注、按批注状态写回条目。格式契约见 `../contracts/review-v1.md` |
| `src/mcp.rs` | F5 MCP Server（`postil mcp`，基于官方 `rmcp` stdio）：10 个工具与 `postil://comments/{path}` 资源、Rust 侧 F4.4 锚点重定位、无界面独立读写 + 运行中本地 IPC 实时同步、F5-03 客户端身份识别与重命名、F5-05 安全边界校验。格式契约见 `../contracts/mcp-v1.md` |
| `src/headless.rs` | 菜单体检、命令行和 MCP 共用的后台 WebView，绘制 Mermaid、校验 KaTeX，并为跨文件链接解析标题 |
| `src/validate.rs` | 文档静态校验（坏链、缺图、未定义脚注、跳级标题、未闭合代码围栏/公式）及 WebView 真实 Mermaid / KaTeX 渲染问题合并 |
| `src/ai_config.rs` | F5-04 AI 工具一键配置引擎：检测 Claude Code / Codex / Cursor / Windsurf / Gemini CLI（支持 `POSTIL_AI_HOME` 隔离）、LCS 行级 diff 预览、带时间戳备份后原子写入与移除、Codex `toml_edit` 保注释编辑与损坏配置零覆盖保护 |
| `src/export.rs` | 导出与分发（F8-01）：Windows 剪贴板（`CF_HTML` + `CF_UNICODETEXT`、`CF_DIB` + `PNG`）、WebView2 CDP 封装、PDF 导出（带书签）、长图分片截取与纯 Rust `png` 拼接 |
| `src/settings.rs` | 设置（`settings.json`）：默认值、深度合并、校验（含通用语言预留、外观、编辑器、批注、跟随）、严格读取热重载与初始化落盘；明暗变了由 `wm::apply_theme_all` 切换所有窗口的标题栏 |
| `src/welcome.rs` | 内置欢迎文档（F13-01）：把编译进程序的 `欢迎使用 Postil.md`、图标和两条示例批注物化到数据目录 `welcome/`，保留用户修改、支持版本自动刷新与显式重置（同时清理旧审阅文件） |
| `src/assoc.rs` | Windows 文件关联：HKCU 下的 ProgID、OpenWithProgids、RegisteredApplications |
| `src/commands.rs` | 页面可调用的命令 |
| `src/platform.rs` | 平台小功能：把窗口带到前台（不注入按键）、光标命中窗口、控制台输出 |
| `src/paths.rs`、`src/util.rs` | 数据目录（含便携模式）；原子写文件、日志 |
| `tauri.conf.json`、`capabilities/` | Tauri 配置：CSP、asset 协议（只放行已打开文档所在目录）、权限 |
