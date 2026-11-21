# host — Postil 桌面应用的 Rust 核心

Tauri 2 应用（crate 名 `postil`），负责窗口与标签路由、单实例、会话持久化、文件读取与编码识别、文件关联和命令行。页面在 `../web/ui/`，构建时嵌进 exe。

## 构建与运行

- 发布构建：在仓库根目录运行 `node tools/build.mjs`（会先同步版本号、准备 `web/ui/vendor/`），产物 `host/target/release/postil.exe`
- 调试构建：`cargo build`（带控制台窗口，日志同时打印到控制台）；需要 WebView 开发者工具时加 `--features devtools`
- 运行：`postil.exe [文件[:行号] | 文件夹]…`，`postil --help` 查看全部参数

## 测试

- 单元测试：`cargo test`（命令行解析、编码识别、会话与文件状态、文件关联注册表读写等；文件关联测试写在隔离的 HKCU 子键下）
- 端到端测试：仓库根目录 `python -X utf8 tests/e2e/test_f1.py`

## 模块

| 文件 | 职责 |
|---|---|
| `src/main.rs` | 入口：解析命令行 → 单实例判断（转交或成为主进程）→ 启动 Tauri |
| `src/cli.rs` | 命令行：`文件[:行号]`、文件夹、`--new-window`、文件关联开关、预留子命令 |
| `src/ipc.rs` | 单实例：命名互斥体 + 命名管道（每行一条 JSON）；0.6 的 `postil mcp` 复用这条通道 |
| `src/wm.rs` | 窗口管理：创建与恢复窗口、打开请求路由与查重、标签拖出与合并、窗口事件 |
| `src/store.rs` | 应用状态与持久化：会话、每个文件的状态、最近关闭；400ms 合并写盘、原子替换 |
| `src/model.rs` | 会话与文件状态的数据结构（标签上未知字段原样保留） |
| `src/docs.rs` | 读文件：BOM → UTF-8 → chardetng 猜编码，换行符识别，按扩展名区分文档类型 |
| `src/assoc.rs` | Windows 文件关联：HKCU 下的 ProgID、OpenWithProgids、RegisteredApplications |
| `src/commands.rs` | 页面可调用的命令 |
| `src/platform.rs` | 平台小功能：把窗口带到前台（不注入按键）、光标命中窗口、控制台输出 |
| `src/paths.rs`、`src/util.rs` | 数据目录（含便携模式）；原子写文件、日志 |
| `tauri.conf.json`、`capabilities/` | Tauri 配置：CSP、asset 协议（只放行已打开文档所在目录）、权限 |
