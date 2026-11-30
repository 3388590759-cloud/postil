# web — Postil 前端

每个窗口一个 WebView，页面在 `ui/`：标签栏、文档视图（阅读 / 源码 / 分屏）、批注栏、状态栏、起始页。原生 ES 模块，没有打包步骤；通过 `window.__TAURI__` 调用 Rust 命令。

## 开发与构建

- 安装依赖：`npm ci`（只用于生成第三方库，运行时不需要 npm）
- 生成第三方库：在仓库根目录运行 `node tools/fetch-vendor.mjs`，输出 `ui/vendor/`（gitignore），包括 `postil-vendor.js`（markdown-it 及插件、KaTeX、highlight.js、DOMPurify、morphdom、html-to-image）、按需加载的 `mermaid.min.js` 和 `cm/editor.js`（CodeMirror 6，ES 模块 + 代码分割，各语言解析器在 `cm/chunks/` 里按需加载）、KaTeX 字体和第三方许可证 `ui/vendor/LICENSES/`
- 第三方许可证按实际打包输入自动收集：`postil-vendor.js`、`cm/editor.js` 取 esbuild 的输入，预编译的 `mermaid.min.js` 取它 source map 里的包；找不到包或许可证就报错退出。mermaid 打包进去、但本地没装的包（目前是 `fastdom`、`js-yaml`）按同版本列在 `devDependencies` 里，只用来提供许可证原文
- 页面资源在 Rust 构建时嵌进 exe：改了 `ui/` 里的文件后重新运行 `node tools/build.mjs`

## 模块

| 文件 | 职责 |
|---|---|
| `ui/index.html` | 页面骨架 |
| `ui/src/main.js` | 入口：启动流程、快捷键（含 `F1` 快捷键一览、`Ctrl+,` 打开设置文件）、菜单（含外观、帮助菜单）、右键菜单、状态栏（含跟随状态与控制菜单）、来自 Rust 的事件、欢迎文档动作路由、测试入口 `window.__postil` |
| `ui/src/tabs.js` | 标签管理：增删、切换、查重、关闭与重新打开、拖动排序、拖出成新窗口 / 合并；未保存标记、关闭前询问、拖到别的窗口时带走未保存的内容 |
| `ui/src/docview.js` | 文档视图：读取、首次渲染与增量渲染（morphdom）、三种模式、阅读位置与前进后退、缩放、字数统计、链接、双击跳源码、图表懒渲染、宽表格与高图表的标记（ResizeObserver）、大文档提示；接入编辑器：未保存状态、保存后的基准、崩溃恢复备份、点击预览跳源码；接入 F6 外部变化检查与静默自动重载、非阻塞外部修改/删除提示条 |
| `ui/src/follow.js` | AI 跟随位置保持（F6-02）：新旧全文按整行比较公共前后缀换算行号（`lineShift`）；阅读视图先按换算后的行号找同一块（代码块内按行），找不到再按最内层锚点块（唯一键 → 精确指纹与上下文 → 双字组相似度 → 紧邻备用块 → 所属标题）与源码视图按顶行内容和上下两行捕获和恢复滚动位置 |
| `ui/src/editor.js` | 源码编辑器：CodeMirror 6 的封装（按需加载、主题与高亮、改动跟踪、保存时按原文还原换行符、光标与滚动、查找替换接口） |
| `ui/src/sync.js` | 分屏同步：双向同步滚动、光标所在块在预览里的高亮 |
| `ui/src/save.js` | 保存、编码转换、关闭前询问保存；外部修改时转入 F3-07 三方冲突合并并以磁盘指纹原子写出（合并期间磁盘再变自动重新比对），外部删除时询问重新创建或另存为 |
| `ui/src/merge.js` | 冲突合并对话框（F3-07）：左我的修改 / 中合并结果 / 右磁盘版本三栏对齐视图、上下文折叠展开、代码点级行内差异高亮、逐处选择（用我的 / 用磁盘的 / 两者都保留与换序 / 手动编辑）、底部批量操作与完成、打开期间磁盘再变核对提醒 |
| `ui/src/dialog.js`、`settings.js` | 应用内对话框（支持单行/多行输入、异步校验、自定义结构化正文与键盘滚动）；设置（通用语言预留、编辑器的自动换行和自动保存、批注的作者名和提示词模板、AI 跟随的自动重载、外观），所有窗口同步 |
| `ui/src/help.js`、`ai_setup.js` | 引导、帮助与 F5-04 AI 工具一键配置：帮助菜单、默认快捷键一览对话框（PRD §9.3）、一键配置本机 5 个 AI 工具 MCP 对话框（状态检测、行级差异预览、备份后原子写入与移除、AI 作者重命名与提示词 `{mcp}` 开关）、正式「关于 Postil」与一页纸隐私说明对话框（PRD §6.4） |
| `ui/src/mcp_bridge.js` | F5 MCP 前端桥接（响应 `postil://mcp-request`）：实时计算阅读器上下文（`get_reader_context`）、提供阅读视图最新锚点定位、将旧版 MCP 的渲染请求交给后台 WebView |
| `ui/src/validation.js`、`validate_worker.js`、`health.js` | 从阅读器的 Markdown 语法树提取公式与图，供隐藏 WebView、MCP 和文档体检共用。体检可定位当前草稿，图表修复可逐行比较并写回源码 |
| `ui/src/appearance.js` | 外观（F12）：把设置里的主题、明暗（跟随系统 / 亮色 / 暗色）、正文宽度、冻结表格首列落到 `<html>` 的 `data-theme`、`data-scheme`、`--user-content-max` 和 `freeze-col` 上，变化时通知各文档视图重画图表、重新判断宽表格 |
| `ui/src/sidebar.js` | 左侧栏：顶部图标切换目录 / 文件 / 批注 / 最近四个面板（目录的当前章节高亮、折叠）、开关、宽度、当前面板和批注栏开关（按窗口记住）、窄窗口浮层 |
| `ui/src/recent.js` | 最近文件面板（F9-03），分别列出最近打开和最近被修改的文件 |
| `ui/src/filetree.js` | 左侧栏的文件面板（F9-02）：工作区或当前文档所在文件夹的文件夹树，按需列出与展开、跟随当前文件、新增和修改的标记、右键菜单（设为工作区、在资源管理器中显示、复制路径和相对路径、在新窗口中打开）、键盘操作、向 Rust 登记展开着的文件夹 |
| `ui/src/comments.js` | 批注（F4）：每个文档视图一个 `Comments`，支持旁路文件与原文模式（HTML 注释）读写、首次写入原文确认、草稿态批注与源码实时解析、单文件切换迁移、已移除原文批注本地历史查看与恢复、渲染后重新定位、会话内撤销、应用修改建议、跳转 |
| `ui/src/anchor.js` | 批注锚点：阅读视图的文字索引、建锚点（文字 / 整块 / 单元格 / 图表元素）、重新定位（原文模式优先锚定紧跟块内精确/模糊匹配，再按精确 → 原文 → 模糊匹配 → 按块回退）、从显示文字找回源码范围 |
| `ui/src/rail.js`、`cards.js` | 右侧批注栏：显示条件、卡片和正文对齐、原文模式徽章与已移除历史条、正文里的标记（CSS Custom Highlight、类名、修改建议的预览）；卡片（批注栏和列表共用，含 F5-03 各 AI 工具独立图标与自定义显示名）与键盘操作 |
| `ui/src/composer.js`、`commentlist.js` | 新建批注：划选浮动工具栏、块的 💬 按钮、`Ctrl+Alt+M`、输入框；左侧栏的批注列表（筛选、排序、分组、原文模式徽章与历史条） |
| `ui/src/handoff.js` | 交给 AI 与存储模式界面：批注栏和批注列表顶部的“复制为提示词”“审阅文件 ▾”、审阅文件菜单、提示词模板对话框、批注存储模式切换菜单（单文件切换与全局默认） |
| `ui/src/export.js` | 导出与打印（F8-01）：复制为富文本（选区/全文、Mermaid/KaTeX 转 2 倍 PNG、本地图片内联）、复制/导出长图（当前章节/全文、CDP 固定视口分片截取）、导出单文件离线 HTML（含样式、KaTeX woff2、图片、静态目录与看大图脚本）、导出带书签 PDF、打印；统一浅色准备、排除批注与界面并原样恢复 |
| `ui/src/find.js` | 查找栏：阅读视图里查找（大小写、正则，用 CSS Custom Highlight API 标出匹配，不改动文档 DOM）；源码编辑器里查找替换（CodeMirror 搜索，正则替换） |
| `ui/src/lightbox.js` | 看大图：图片和 Mermaid 图的缩放、拖动、定位源码、复制为 PNG |
| `ui/src/startpage.js` | 起始页：打开文件、最近打开、工作区文件 |
| `ui/src/render.js`、`mermaid.js`、`linemap.js` | 从 MdReader 0.2 迁移的渲染核心：Markdown → 安全 HTML（块带源码起止行号，表格标 `cells`、长内容的单元格标 `wr`）、Mermaid（按需加载、缓存，配色取主题的 `--mm-*` 变量，按自然尺寸显示）、源码行号与页面位置映射（位置缓存 + 二分查找） |
| `ui/src/ipc.js`、`menu.js`、`util.js` | 与 Rust 通信、弹出菜单、小工具（含与 Rust 一致的路径键 `pathKey`） |
| `ui/themes/` | `base.css` 共用的版式尺度与正文排版（表格横向滚动与阴影、图表尺寸）、`postil.css` 默认主题 Postil、`report.css` 正式报告主题、`app.css` 应用外壳、`print.css` 打印与 PDF 分页样式；主题变量见 `docs/方案/Postil-F12-主题与外观设计.md` §4 |
| `vendor-src/entry.mjs`、`editor.mjs` | 第三方库打包入口（阅读视图用的库、CodeMirror 编辑器） |
