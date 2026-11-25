# Postil F8 导出（现有五种）设计

> 对应 PRD §5 F8（0.5 范围：F8-01 迁移现有五种导出与打印能力，默认不带批注）　｜　版本 0.4.6　｜　2026-11-25

## 1. 范围与现状

| 编号 | 需求 | 状态 |
|---|---|---|
| F8-01 · 复制为富文本 | 复制选中内容或全文为富文本（Word / WPS / 邮件）：内联样式、Mermaid 与 KaTeX 转 2 倍 PNG、本地图片内联、写入 `CF_HTML` + `CF_UNICODETEXT` | 完成 |
| F8-01 · 复制/导出长图 | 复制当前章节为长图、复制全文为长图（`Ctrl+Shift+I`，粘贴到微信）、导出长图 PNG：WebView2 CDP 固定 960px 视口分片高清截取 + 纯 Rust 拼接，写入 `CF_DIB`（预乘白底）+ `PNG` 或文件 | 完成 |
| F8-01 · 单文件 HTML | 自带样式、KaTeX `woff2` 字体内联、本地图片与 Mermaid SVG 内联、静态左侧目录与离线看大图灯箱，完全离线可看 | 完成 |
| F8-01 · 导出 PDF | WebView2 CDP `Page.printToPDF`：A4 纸张、页眉标题、页脚“第 N / M 页”、带文档书签（`/Outlines`）；旧版 WebView2 不支持书签参数时自动回退 | 完成 |
| F8-01 · 打印 | `Ctrl+P` 或菜单调用系统打印：浅色准备、渲染全篇图表、`print.css` 隐藏界面与批注标记、展开全篇分页，打印结束后恢复原状 | 完成 |

F8-02 及以后（Word `.docx` 与模板、公众号 / 飞书 / 钉钉 / Notion 适配、单张图表右键导出、PDF 封面与目录页、自定义页眉页脚、水印、长图按章节自动分段、带批注导出、署名开关以及无界面 `postil export` 命令行）排在 0.8–0.9，不在本次 0.5 范围内。

## 2. 模块

| 文件 | 职责 |
|---|---|
| `host/src/export.rs` | 导出后端：Windows 剪贴板写入（`CF_HTML` 精确 UTF-8 字节偏移 + `CF_UNICODETEXT`；`CF_DIB` 32 位自底向上预乘白底 + `PNG`）；WebView2 CDP 调用封装（`CallDevToolsProtocolMethod`，60 秒超时）；PDF 导出（`Page.printToPDF`，支持书签与回退）；长图分片规划（默认 2 倍，按 1.2 亿像素自动降倍率，1.6 亿硬上限，单片 ≤ 8000px）、分片截图与 `png` crate 纵向白底合成拼接；默认导出目录与文件名计算 |
| `host/src/commands.rs` | 新增 Tauri 命令：`export_save_dialog`、`export_write_html`、`export_clipboard_rich`、`export_pdf`、`export_capture_begin`、`export_capture_end`、`export_capture_finish` |
| `host/tauri.conf.json` | CSP `connect-src` 增加 `'self' asset: http://asset.localhost`，使导出时前端可读取打包样式、KaTeX 字体与已授权文档目录下的本地图片（不放行远程域名） |
| `web/vendor-src/entry.mjs` | 引入 `html-to-image`（1.11.13，MIT，零运行时子依赖）用于富文本导出时将 KaTeX 公式转为高清 PNG；许可证由 `tools/fetch-vendor.mjs` 自动随包收集 |
| `web/ui/src/export.js` | 五种导出的前端流程、统一 `prepareForExport` / 恢复状态机、当前章节识别、KaTeX 字体内联缓存、并发防重（含保存对话框期间）与测试钩子（`useExportClipboard`、`usePrint`、`exportState`） |
| `web/ui/themes/print.css` | `@media print` 样式：展开应用外壳的视口裁切、隐藏界面元素与批注标记、保护表头批注底色、分页防截断与代码块自动换行；同时内联进单文件 HTML |
| `web/ui/themes/app.css`、`base.css` | 顶栏 `#export-btn` 样式；`html.export-prepare` 与 `html.export-capture` 导出/截屏布局规则；`.menu` 最大高度与滚动保护 |
| `web/ui/src/render.js` | 为行内与块级公式容器附加 `data-tex` 属性（保留 TeX 原文，避免被 DOMPurify 的 MathML 策略清理 `<annotation>` 后丢失公式源码） |
| `web/ui/src/find.js`、`menu.js` | `FindBar.repaint()` 供导出结束后无滚动恢复查找高亮；`menu.js` 同步绑定 `Esc` 监听，避免打开菜单后立刻按 `Esc` 失效 |
| `web/ui/index.html`、`main.js` | 顶栏 `[导出 ▾]` 按钮（无文档时禁用）、主菜单「导出与打印… / 打印…」、阅读视图右键菜单导出项、全局快捷键 `Ctrl+Shift+I`（复制全文为长图）与 `Ctrl+P`（打印） |

## 3. 各项设计

### 3.1 统一导出准备与恢复（排除批注与界面）

- **门禁与防重**：无文档或打开失败时按钮禁用；超过 5MB 未渲染（`gated`）的大文档提示先点击“仍然渲染”后再导出；全流程（包括原生保存对话框期间）由 `busy` 互斥，避免重复触发导致布局和视口覆盖冲突。
- **实时内容与懒图表**：`prepareForExport()` 先把源码编辑尚未落盘防抖的修改（`stale` / `editTimer`）刷新到阅读视图，再调用 `renderMermaid(v.content, theme, 'light')` 将全篇所有懒加载 Mermaid 图表一次渲染为浅色，并等待图片（5 秒超时防止死链阻塞）和字体就绪。
- **跨模式、暗色与缩放**：`html.export-prepare` 隐藏源码窗格、右侧批注栏与各类浮层，把 `.pane-read` 恢复为完整版心、`zoom: 1`，并临时切到 `data-scheme="light"`；因此即使用户处于源码模式、分屏模式、暗色模式或 150% 缩放，导出物始终保持一致的 100% 浅色排版。
- **默认不含批注（PRD F8-11）**：导出前清除全部 CSS Custom Highlight（批注与页内查找），隐藏 `.cmt-ins` 修改建议预览并屏蔽 `.cmt-block` / `.cmt-cell` / `.cmt-el` / `.cursor-block` / `.postil-flash`（同时保护 `thead th.cmt-cell` 的深色表头背景不被清成透明）；导出结束后在 `finally` 中原样恢复暗色、图表、滚动位置、批注栏与查找高亮。

### 3.2 复制为富文本（Word / WPS / 邮件）

- 支持**选中内容**（阅读或分屏模式下正文内有非空选区时只复制选区）与**全文**两种范围。
- **图表与公式**：Mermaid SVG 通过 `data:image/svg+xml` 绘制到 2 倍白底画布转为 PNG（最大展示宽 680px，适配 Word A4 版心），避免 `foreignObject` 污染画布；KaTeX 公式先以规范化 `font/woff2` 内联 `@font-face`，再显式传入 `getBoundingClientRect()` 宽高与 `display: inline-block` 经 `html-to-image` 转为 2 倍 PNG（解决行内 `<span>` `scrollWidth === 0` 导致空画布的问题），失败时回退为 TeX 原文；`alt` 与纯文本回退均从 `data-tex` 还原 `$TeX$`，普通图片标记为 `[图片: alt]` 不误加 `$`。
- **本地图片与样式内联**：本地 `asset.localhost` / `blob:` 图片全部内联为 `data:` URI（SVG 先栅格化为 PNG 兼容 Word / WPS）；代码块去头部与行号，保留 `<pre>` 背景及高亮 `<span>` 颜色；提示卡片只保留当前显示的中文标题；表格去掉外层 `.table-wrap` 并设 `border-collapse: collapse`、`border="1"`、`cellpadding="6"`；剥离 `class`、`id`、`data-*` 与非 `http/https/mailto` 链接。
- **剪贴板写入**：Rust 侧通过 Windows 剪贴板 API 同时写入 `CF_UNICODETEXT`（CRLF 规范化）与注册格式 `HTML Format`（`CF_HTML` 0.9，UTF-8 精确字节偏移）。

### 3.3 复制长图与导出长图 PNG

- **当前章节识别**：在切换截屏布局前按实时滚动位置计算当前章节（阅读/分屏取视口顶下方 120px 以上最后一个标题；源码按当前顶行匹配 `data-line`），范围到下一个同级或更高级标题；文档无标题时自动回退为全文。
- **分片截取与拼接**：Rust 通过 WebView2 CDP `Emulation.setDeviceMetricsOverride` 将视口锁定为 `960×1000`（DPR = 1），前端加 `html.export-capture` 解除 Postil 外壳的 `height: 100%; overflow: hidden` 裁切、展开全篇高度并测量目标矩形；Rust 按 `plan_capture` 规划倍率（默认 2 倍，超 1.2 亿像素逐步降到 0.75 倍，超 1.6 亿报错提示改用 PDF 或章节长图）与分片（每片输出高 ≤ 8000px），循环调用 `Page.captureScreenshot(captureBeyondViewport: true)`，在后台线程用 `png` crate 解码并按 SourceOver 合成到白底画布、快速压缩编码 PNG。无论成功失败，`finally` 必定调用 `Emulation.clearDeviceMetricsOverride` 恢复真实窗口视口。
- **输出**：保存到文件走原子写入并弹出“打开所在文件夹”提示；复制到剪贴板同时写入 `CF_DIB`（32 位自底向上预乘白底，避免透明边缘在微信等程序变黑）与注册格式 `PNG`。

### 3.4 导出单文件 HTML

- 内联 `themes/base.css`、`themes/<当前主题>.css`、`themes/print.css`、单文件目录与灯箱补充样式，以及（仅当正文含公式时）内联全部 `KaTeX_*.woff2`（强制 `font/woff2` MIME）的 KaTeX CSS。
- 清理 `.code-copy`、`.mermaid-src`、`.cmt-ins` 与批注/光标类名；所有本地 `<img>` 按 URL 去重缓存并转为 `data:` URI；Mermaid 图直接以内联 `<svg>` 保留矢量清晰度。
- 按与侧栏目录一致的规则（顶层 `h1`–`h4`，开头唯一一级标题不进目录）生成静态左侧 `<nav id="toc">`（宽屏 `>= 1000px` 固定显示、窄屏收起、打印隐藏），文末附轻量离线看大图脚本（点击图片或 Mermaid 图缩放/拖动，`Esc` 或点空白关闭）。

### 3.5 导出 PDF（带书签）与打印

- **PDF**：准备浅色与全篇图表后将 `document.title` 设为文档标题（供页眉 `<span class="title"></span>` 显示），调用 WebView2 CDP `Page.printToPDF`（A4、上下 0.62 寸 / 左右 0.55 寸边距、开启背景与页眉页脚、`generateDocumentOutline: true`）；旧版 WebView2 若拒绝 `generateDocumentOutline` 自动无书签重试一次；Base64 解码后原子写入目标路径。
- **打印**：同样走 `prepareForExport` 并设置 `document.title`，等待 `afterprint` 事件后再恢复暗色、标题与高亮状态，兼容同步与异步的 WebView2 打印对话框。

## 4. 与 MdReader 0.2 的迁移对照

| 能力 | MdReader 0.2 | Postil V0.4.6 |
|---|---|---|
| 复制为富文本 | `export.js` + C++ `SetClipboardTextAndHtml`；未内联本地图片；行内 KaTeX 未显式传尺寸 | 完整迁移并补齐：本地图片内联（SVG 转 PNG）、行内公式显式宽高防空画布、`data-tex` 保留 TeX 原文、排除批注与修改建议 |
| 复制/导出长图 | WebView2 CDP 分片截图 + GDI+ 拼接 + `CF_DIB`/`PNG` | 完整迁移为 Tauri `with_webview` CDP + 纯 Rust `png` crate 拼接（零 GDI+ 依赖，便携体积不变），适配 Postil 多窗格滚动壳与源码/暗色/缩放模式 |
| 导出单文件 HTML | 内联样式、KaTeX woff2、本地图片、静态目录、灯箱 | 完整迁移；规范化 `font/woff2` MIME，生成器标 `Postil`，不含 Antigravity 资源，自动清理批注与光标类 |
| 导出 PDF（带书签） | WebView2 CDP `Page.printToPDF` + `generateDocumentOutline` | 完整迁移并适配 Postil 外壳打印展开与表头批注保护 |
| 打印 | `window.print()` + `print.css` | 完整迁移；支持 `Ctrl+P`，等 `afterprint` 后恢复，兼容源码/分屏/暗色模式 |

## 5. 测试与已知限制

- **Rust 单元测试（`cargo test`，85 项，新增 4 项）**：`export.rs` 覆盖 `CF_HTML` 含中文/emoji 的精确 UTF-8 字节偏移、CRLF 规范化、长图倍率降档与 8000px 分片规划及 1.6 亿像素上限拦截、多分片 PNG 透明合成拼接与 `CF_DIB` 自底向上字节布局。
- **端到端测试（`tests/e2e/test_f8.py`，8 项，0 前端错误）**：
  1. 界面入口（起始页禁用、打开启用、顶栏导出菜单 / 主菜单 / 右键菜单齐全与 `Esc` 关闭）
  2. 复制为富文本（全文 + 选区、懒渲染 Mermaid 与行内/块级 KaTeX 均产出有效非空 PNG、本地图片内联、`alt` 与纯文本保留 TeX 原文、无 `class`/`data-*`/`front-matter`/隐藏英文标题残留；可选 `--native-clipboard` 核对真实 Windows 剪贴板）
  3. 导出单文件 HTML（`Postil` 标识、`font/woff2` 与图片内联、静态目录、独立 Playwright Chromium 离线打开 0 错误、图片/Mermaid 正常渲染、灯箱打开与 `Esc` 关闭）
  4. 导出 PDF（合法 PDF、含 `/Outlines` 书签、导出后恢复标题）
  5. 复制长图与导出长图 PNG（`Ctrl+Shift+I`、当前章节截取、全文 PNG 1890×5590 像素抽样非空白、超高文档 1890×12120 两片拼接上下片均非空白）
  6. 打印（`Ctrl+P` 浅色准备、文档标题、`@media print` 隐藏外壳与批注并展开滚动容器、打印后恢复）
  7. 边界（暗色切浅色并恢复、批注与修改建议及查找高亮排除并恢复、源码模式未保存修改防抖前即时导出、分屏光标块排除、150% 缩放归 100% 宽度、超过 5MB 未渲染门禁拦截）
  8. 全程 0 前端错误
- **需要手动验证**：富文本粘贴到真实桌面版 Word / WPS / 邮件、长图粘贴到真实微信桌面端、系统打印对话框与实体打印、原生保存文件对话框及“打开所在文件夹”按钮。
- **已知限制**：仅实现 Windows WebView2 平台的原生剪贴板与 CDP PDF/长图；远程网络图片在单文件 HTML 和富文本中保持原 URL 不做离线抓取（遵守 CSP 不主动联网原则）；超长文档超过 1.6 亿像素时提示改用 PDF 或按章节截取。
