# Postil F12 主题与外观设计

> 对应 [PRD §5 F12](../需求/Postil-PRD.md#f12-主题与外观)。默认主题随 V0.4.10 交付，V0.7.26 补齐 F12-05、F12-07、F12-08。

## 1. 范围与现状

| 编号 | 需求 | 状态 |
|---|---|---|
| F12-01 | 以 Antigravity 主题的排版尺度为基准，重新设计自有的默认主题 “Postil”，不用对方的名字、前端资源和参数 | 完成：`postil.css`，自定的中性灰正文 + 靛蓝强调色、字体栈、组件样式，亮暗两套；只借鉴 PRD 写明的尺度数字（§3.2） |
| F12-02 | 版式尺度：正文 14px、行高 1.625；H1 20 / H2 18 / H3 16 / H4–H6 14px（字重 550/450）；代码 13px；正文最大宽度 860px（可以设置） | 完成：尺度写成 `base.css` 里所有主题共用的变量；正文宽度在外观菜单里设（预设 720 / 860 / 1040 或自定义 560–1600） |
| F12-03 | 表格宽度不超过正文；内容多时在容器内横向滚动并显示滚动阴影；可选冻结首列；不允许任何超出正文的宽度 | 完成（另加：短内容不折行、长内容保底宽度，列多时宁可滚动也不把中文挤成一字一行；嵌套引用不再带浏览器默认的 40px 缩进） |
| F12-04 | Mermaid 按自然尺寸显示、绝不放大；比正文宽时等比缩小；高度超过 70% 视口时提示“点击查看大图”；图里文字与正文一致（13–14px） | 完成（另加：缩到自然尺寸 60% 以下的宽图同样提示看大图） |
| F12-05 | 精修 GitHub 风、长文阅读风和正式报告风 | 四套主题各有亮暗配色，长文阅读正文用 16px 衬线字体，其余用 14px |
| F12-06 | 明暗跟随系统，也可以手动指定；Mermaid、代码高亮和图表配色一起切换 | 外观菜单提供跟随系统、亮色和暗色，所有窗口和标题栏同步 |
| F12-07 | 选择单个自定义 CSS 文件，追加在主题之后并热重载 | 文件改动同步到所有窗口，变量说明和示例见 §4 |
| F12-08 | 内置 SIL OFL 字体和中文系统字体栈，分别自定义正文、标题、代码字体 | 内置三套字体，外观菜单可按用途指定字体 |
| F12-09 | 覆盖语法的样例文档集，按主题和明暗截图做发布前回归 | `tests/samples/visual/` 5 篇 × 4 主题 × 亮暗共 40 张整篇截图 |

## 2. 模块

| 文件 | 改动 |
|---|---|
| `web/ui/themes/base.css` | 共用的版式尺度变量（§4.1）；正文、标题、代码按变量取值；去掉表格和图表能撑到 1400px 的 `--wide-max`；表格横向滚动、滚动阴影、冻结首列；Mermaid 的尺寸与“点击查看大图”提示；嵌套引用去掉默认缩进 |
| `web/ui/themes/postil.css`（新增） | 默认主题 Postil：亮暗两套颜色、代码高亮（`--hl-*`）、Mermaid 配色（`--mm-*`）、组件细节 |
| `web/ui/themes/github.css`、`reading.css`、`report.css` | 补齐其他三套主题，复用版心、表格和图表布局，分别定义亮暗配色、排版和组件细节 |
| `web/ui/themes/fonts.css`、`web/ui/fonts/` | 内置字体的样式、上游 WOFF2 与完整 OFL 许可证 |
| `web/ui/themes/print.css`、`app.css` | 打印和长图里不出现滚动阴影、看大图提示，单元格不保留最小宽度、允许折行（宽表格要排进纸张宽度） |
| `web/ui/index.html` | 默认 `data-theme="postil"`，四套主题按 `data-theme` 生效 |
| `web/ui/src/appearance.js` | 将外观设置应用到根节点和用户样式表，监听系统明暗，向文档视图通知布局和图表变化 |
| `web/ui/src/mermaid.js` | 配色读当前主题的 `--mm-*` 变量；顶层和各类图的字号统一 14px；甘特图固定宽度和日期格式；`fitSvg` 按 viewBox 写自然宽度；页面明暗和要画的不一致时（导出期间）跳过这批 |
| `web/ui/src/render.js` | Markdown 表格标 `cells`（单元格默认不折行），长内容的单元格标 `wr`（可以折行、保底宽度） |
| `web/ui/src/docview.js` | `markLayout` = `markTables` + `markDiagrams`；ResizeObserver 监视正文和阅读区，大小变了下一帧重新判断；表格滚动的捕获监听更新阴影；`drawAllDiagrams`（截图用） |
| `web/ui/src/main.js` | 外观菜单、正文宽度对话框；订阅外观变化重画图表、重新判断表格；去掉窗口 resize 的定时器（改由 ResizeObserver）；测试入口 `appearance()`、`drawAllDiagrams()`、`setSchemeForTest` 改为强制明暗 |
| `web/ui/src/export.js` | 单文件 HTML 内联当前主题和所用的内置字体。离线脚本根据实际窗口宽度判断宽表格与阴影 |
| `host/src/settings.rs` | 新增 `appearance` 段的默认值和校验（§3.6） |
| `host/src/custom_css.rs` | 读取和监视应用设置选定的 CSS 文件 |
| `tools/pack.mjs` | 将三个字体许可证加入便携包的第三方声明 |
| `host/src/wm.rs`、`commands.rs` | `window_theme` / `apply_theme_all`：新建窗口按设置的明暗，设置变了切换所有窗口；`debug_state` 带每个窗口的 `theme` |
| `tests/samples/visual/`（新增）、`tests/e2e/test_f12.py`（新增） | 视觉回归样例集；F12 端到端测试与视觉回归 |

## 3. 各项设计

### 3.1 默认主题 Postil（F12-01）

- **颜色**：正文中性灰（亮 `#262a31` / 暗 `#d5d8de`），强调色靛蓝（亮 `#3e63dd` / 暗 `#7c9cff`），背景亮 `#ffffff` / 暗 `#1c1e22`。提示卡片六种语义色各有亮暗两套，暗色下降低饱和度、提高明度，保证正文对比度。
- **代码高亮**：自定一套 9 色（关键字紫、字符串绿、数字琥珀、函数蓝、类型青、属性玫红……），亮暗各一套；源码编辑器（CodeMirror）也读同一组变量，跟着切换。
- 正文西文使用 Inter，代码西文使用 JetBrains Mono。中文使用系统字体栈，见 §3.9。
- **组件**：一级标题下一条细线，其余标题靠字号字重区分；链接常显细下划线（35% 透明度，悬停加深）；普通引用只有左边线、不加底色，提示卡片浅底色；表格不隔行换色，表头浅灰；代码块头部与正文同底色；无序列表符号用强调色的淡色。
- 与 Antigravity 的关系：只采用 PRD F12-02 写明的尺度数字，颜色、字体栈、组件样式、文件全部自定，不出现对方的名字。

### 3.2 版式尺度（F12-02）

- 所有主题共用 `base.css` 里的尺度变量（§4.1）。正式报告主题的 H1 为 21px。长文阅读正文用 16px，标题在共用基准上加 1px。
- 字重“550/450”的理解：H1–H4 用 550，H5–H6 用 450（H4–H6 同为 14px，靠字重区分；H6 再用次要色）。微软雅黑只有常规和粗体两档，550 显示为粗体、450 显示为常规；有中间字重的字体（Segoe UI、可变字体）会按实际字重显示。
- 行内代码按上下文缩放，最大为 `--fs-code`。代码块、行号、源码编辑器和表格默认均为 13px。
- 段落间距 12px，块（代码、表格、图表、引用）之间 16px，标题上方约 1.6em。
- **正文宽度**：`--content-max` 取 设置（`--user-content-max`）> 主题（`--theme-content-max`）> 860px。外观菜单里有“较窄 720 / 标准 860 / 较宽 1040 / 自定义…”，自定义在对话框里输入 560–1600 的整数，越界时对话框提示、不关闭。所有窗口同步，写进 `settings.json`。

### 3.3 表格（F12-03）

- **不超出正文**：去掉原来允许表格撑到 `--wide-max: 1400px` 的规则，`.table-wrap` 和其他顶层块一样受 `--content-max` 限制。
- **放不下才滚动**：`docview.markTables` 判断 `table.offsetWidth > wrap.clientWidth + 1` 时给容器加 `scroll`，容器 `overflow-x: auto`。不滚动时表格按浏览器的自动布局排（能折行的先折行）；滚动时容器变成单格网格，表格宽度是它的最窄宽度。两种排法下表格宽度都是 `max(最窄宽度, min(自然宽度, 容器宽度))`，判断结果一致，不会来回切换。
- **滚动阴影**：容器的 `::before` / `::after` 与表格叠在同一个网格单元里，`position: sticky` 贴住容器左右边；`sh-l` / `sh-r` 表示左边 / 右边还有内容，透明度 0.15s 渐变。正文上的捕获阶段 `scroll` 监听（滚动事件不冒泡）在滚动时更新这两个类。
- **重新判断的时机**：ResizeObserver 监视正文和阅读区，窗口大小、批注栏开关、分屏、缩放、切回后台标签、正文宽度设置变化都会触发；放到下一帧做，避免在回调里改布局引起循环通知。看不见的标签（宽度为 0）不判断，等显示时再判断。增量渲染（morphdom）时保留 `scroll`、`sh-l`、`sh-r`。
- **短内容不折行**：中文在任意两个字之间都能折行，列多的表格会被浏览器压到每列一个字宽而不出现滚动。`render.js` 给 Markdown 表格标 `cells`，其中的单元格默认 `white-space: nowrap`；按单元格源码估算显示宽度（汉字算 2、其他算 1，链接只算文字），超过 20 的标 `wr`（可以折行、`min-width: 8em`）。20 列的短内容表格因此横向滚动，长文字的列至少 8 个字宽。原样写的 HTML 表格保留自身单元格排版，净化后为外层表格补滚动容器。
- **大表格的开销**：属性只加在表格和长内容的单元格上（不超过 10 个字的单元格不用细算）。最初每个单元格都标 `nw` / `wr`，3,400 行、2.7 万格的表格渲染加净化从 118ms 涨到 157ms，改成这样后与 V0.4.9 持平（§5）。
- **冻结首列**（默认关闭）。宽表只有在首列后仍留有超过 40 px 的空间时才冻结。含跨行单元格或首格跨列的表按整体滚动。冻结时首列使用不透明底色和分隔线；查找后续列时按首列右侧的可见范围定位。
- **导出与打印**：长图和打印时容器不滚动、单元格可以折行、不保留最小宽度（宽表格要排进纸张或 960px 宽），不画阴影；单文件 HTML 去掉 `sh-l` / `sh-r`，离线脚本在载入和窗口变化时自己判断 `scroll` 和阴影。

### 3.4 图表（F12-04）

- **按自然尺寸、绝不放大**：Mermaid 输出的 SVG 是 `width="100%"` 加 `max-width: 自然宽度`，有的图（甘特图、旅程图）不带 max-width，会被放大到容器宽度。`mermaid.fitSvg` 在每次插入 SVG 后把 `width` 写成 viewBox 的宽度、去掉高度和内联尺寸，CSS 只有 `max-width: 100%; height: auto`：容器够宽时按自然尺寸，不够时等比缩小到正文宽度，缩放比例永远 ≤ 1。正文的缩放（Ctrl+滚轮）照常作用在图上。
- **图里的文字 14px**：`themeVariables.fontSize`、顶层 `fontSize`（它会覆盖时序图的各项字号，Mermaid 默认 16）、时序图三项字号、实体关系图字号都设成 14px；甘特图 13px；饼图标题 16px、扇区和图例 14px。
- **甘特图**：Mermaid 默认按渲染时的临时容器（整个页面宽）排版，再被缩小，字会变小：固定 `useWidth: 820`（正文宽度减去图表边框和内边距），同年任务默认用 `%m-%d`，跨年用 `%Y-%m-%d`。文档指定的刻度格式优先。
- **点击查看大图**：`docview.markDiagrams` 给显示高度超过阅读区 70% 的图，以及比正文宽、缩到自然尺寸 60% 以下（字小于约 8px）的图加 `mm-tall`；CSS 用 `::before` 在图的右上角显示“点击查看大图”，`position: sticky` 在滚动经过高图时贴住顶部。为此图表容器从 `overflow-x: auto` 改为 `overflow-x: clip`（不形成滚动容器）。提示占自己的一行，不压住图。点击图本来就会打开看大图（F2-05）。导出和打印不显示提示。
- **配色**：主题 CSS 里定义 `--mm-*` 变量（§4.4），`mermaid.js` 初始化时读当前页面的计算值，Mermaid 用 `base` 主题加这些变量（甘特图、饼图的配色也从中派生）。主题没定义 `--mm-*` 时退回 Mermaid 自带的 `default` / `dark`。缓存键是“源码哈希 | 主题 | 明暗”。

### 3.5 明暗（F12-06）

- 设置 `appearance.scheme`：`system`（默认）/ `light` / `dark`。`appearance.js` 按设置算出实际明暗写到 `data-scheme`；`system` 时监听 `prefers-color-scheme` 跟着系统切换。
- 主题或明暗变化时，所有标签的 Mermaid 图重画（视口附近的马上画，其余进入视口时再画）；代码高亮、源码编辑器、界面外壳都是 CSS 变量，自动切换。
- **窗口标题栏**：Rust 在新建窗口时按设置给 `WebviewWindowBuilder::theme`，设置变化时 `apply_theme_all` 对所有窗口 `set_theme`（`system` 为 `None`，跟随系统）。实测 tauri 2.12 的 `set_theme` 只改标题栏，不改 WebView 的 `prefers-color-scheme`；页面的明暗只由设置决定，不依赖它。
- 导出窗口在准备阶段固定主题并临时切浅色，缓存和异步结果写回前检查实际配色。生成单文件 HTML 时逐图检查完整性。结束后按最新设置恢复窗口和图表。
- 测试入口 `setSchemeForTest(s)` 改为强制明暗（不改设置），`null` 恢复按设置。

### 3.6 设置与菜单

`settings.json` 的默认外观字段如下。

```json
"appearance": {
  "theme": "postil",
  "scheme": "system",
  "contentWidth": 860,
  "freezeFirstColumn": false,
  "customCss": "",
  "bodyFont": "",
  "headingFont": "",
  "codeFont": ""
}
```

| 字段 | 取值 | 不合法时 |
|---|---|---|
| `theme` | `postil`、`github`、`reading`、`report` | 未知且命名合法的保留在配置中，界面显示 `postil` |
| `scheme` | `system` / `light` / `dark` | 改回 `system` |
| `contentWidth` | 560–1600 的整数（小数四舍五入，越界夹到边界） | 不是数字时改回 860 |
| `freezeFirstColumn` | 布尔值 | 改回 `false` |
| `customCss` | 单个 `.css` 文件的绝对路径或相对数据目录的路径，空字符串表示停用 | 读取失败时显示原因并回退内置样式，文件恢复后重新加载 |
| `bodyFont`、`headingFont`、`codeFont` | 内置或本机字体名称，空字符串跟随主题 | 类型或名称格式有误时回退默认，缺少字体时逐项回退至字体栈 |

「外观…」菜单可修改主题、明暗、版心宽度、冻结首列、字体和自定义 CSS。各设置即时同步到所有窗口。

### 3.7 视觉回归（F12-09）

- **样例文档集** `tests/samples/visual/`：`01-排版`（front matter、六级标题、全部行内格式、三种列表、引用与六种提示卡片、折叠、分隔线、脚注）、`02-表格`（对齐、长文字、20 列、长代码、列表里的表格）、`03-代码与公式`（6 种语言、diff、无语言长行、行内与块级公式、写错的公式）、`04-图表`（小 / 宽 / 高流程图、时序、类、状态、实体关系、甘特、饼、Git、旅程、写错的图）、`05-图片与其他`（本地图片、行内图片、长网址、长单词、HTML 块、列表里混排）。
- **截图**：视口 1000×900、设备像素比 1（同一个 CDP 会话里仿真和截图，Playwright 的截图会改掉仿真的像素比），收起侧栏和批注栏，阅读模式；画完全部图表后从顶部开始逐屏截取阅读区（不含滚动条），按实际滚动位置拼成整篇，高度到最后一个块下方 32px。滚动时的吸顶元素（表头、看大图提示）出现在固定位置，结果是确定的。
- **比较**：逐像素比较，三个通道里任一差值 > 24 算不同像素，不同像素占比 ≤ 0.2% 算没变化；尺寸不同直接算变化。变化的图在工作目录里生成差异图（变化处标红）。`04-图表` 在同一轮里连截两次，必须一致，用来确认截图本身稳定。
- 新增的扩展语法样例覆盖文内目录、双链、嵌入、标签、容器、上下标和折叠提示。图表样例包含 Graphviz、思维导图、ECharts 与默认关闭的 PlantUML。
- 在固定环境下生成 40 张基线。可用 `--baseline <目录>` 指定工程外的位置。审阅有意变化后用 `--update-baseline` 更新，随后用最终便携包再次比较，确认比较 40 张、新建 0 张。[旧版对照步骤](Postil-V0.4.10-问题修复方案.md)

### 3.8 自定义 CSS（F12-07）

- 应用进程每 450ms 检查已选文件的内容，兼容直接保存和原子替换。读取限制为 1 MiB 的 UTF-8 文件，可带 BOM。移除或读取失败会回退到内置样式，文件修复后自动恢复。
- 样式表追加到应用内置样式之后，通常用 `:root` 修改变量，用 `.content` 限定正文元素。WebView 忽略 `@import`。CSS 内的相对 URL 按 WebView 应用地址解析，可使用 `data:` 内联图片。主题或样式改变后，Mermaid 用新的配色缓存重新绘制。
- PNG、PDF 和打印沿用本机样式。单文件 HTML 使用选定的内置主题和字体设置，保持浅色导出，并内联其引用的内置字体。启用的 PlantUML 渲染器按图块源码决定配色。

### 3.9 字体（F12-08）

Inter 提供默认西文字体，Source Serif 4 用于长文阅读主题，JetBrains Mono 用于行内代码、代码块和源码编辑器。中文优先使用微软雅黑、苹方、思源黑体等系统字体。长文阅读先查找宋体类系统字体，再回退到通用中文栈。

内置字形为上游 WOFF2，随便携包离线使用。三个项目的 SIL OFL 1.1 原文分别放在 `web/ui/fonts/`，打包时纳入 `THIRD-PARTY-NOTICES.txt`。[Inter 4.1](https://github.com/rsms/inter/tree/v4.1) · [Source Serif 4.005](https://github.com/adobe-fonts/source-serif/tree/4.005R) · [JetBrains Mono 2.304](https://github.com/JetBrains/JetBrainsMono/tree/v2.304)

## 4. 主题变量（CSS 自定义属性）

内置主题在根节点按 `data-theme` 和 `data-scheme` 定义这些变量。将以下内容保存为 UTF-8 CSS 后，在「外观… → 自定义 CSS…」选用该文件即可试用。

```css
:root {
  --fs-body: 15px;
  --link: #215db6;
}

:root[data-scheme="dark"] {
  --link: #9dc4ff;
}
```

### 4.1 版式尺度（`base.css`，所有主题共用）

| 变量 | 默认 | 说明 |
|---|---|---|
| `--fs-body` / `--lh-body` | 14px / 1.625 | 正文字号、行高 |
| `--fs-h1` … `--fs-h6` | 20 / 18 / 16 / 14 / 14 / 14px | 标题字号 |
| `--fw-h` / `--fw-h-minor` | 550 / 450 | H1–H4 / H5–H6 字重 |
| `--lh-heading` | 1.4 | 标题行高 |
| `--fs-code` / `--lh-code` | 13px / 1.6 | 代码块、行号字号与行高 |
| `--fs-table` | 13px | 表格字号 |
| `--fs-small` | 12px | 代码块头部、提示等小字 |
| `--content-max` | 设置 > `--theme-content-max` > 860px | 正文最大宽度（不要直接改，改设置或 `--theme-content-max`） |
| `--gutter` | 28px | 正文左右留白 |
| `--radius` | 6px | 代码块、表格、图表、提示卡片的圆角 |
| `--gap` / `--gap-block` | 12px / 16px | 段落间距 / 块间距 |
| `--font-body` / `--font-heading` / `--font-mono` | 见 §3.9 | 正文、标题、代码字体 |
| `--scroll-shadow` | 主题定义 | 宽表格滚动阴影的颜色 |

### 4.2 颜色

| 变量 | 用途 |
|---|---|
| `--bg` / `--fg` / `--muted` / `--border` | 背景、正文、次要文字、分隔线 |
| `--heading` / `--strong` | 标题、加粗 |
| `--accent` / `--accent-soft` / `--accent-strong` / `--link` | 强调色、强调色浅底、强调色深色、链接 |
| `--code-bg` / `--code-fg` | 代码块（及源码编辑器）背景、文字 |
| `--ic-bg` / `--ic-fg` / `--ic-border` | 行内代码 |
| `--th-bg` / `--th-fg` / `--table-border` / `--table-stripe` / `--row-hover` | 表头、表格线、隔行色、悬停行（冻结首列时要用不透明色） |
| `--quote-bg` / `--quote-border` / `--quote-fg` | 引用 |
| `--diagram-bg` | 图表背景（也是看大图复制图片的底色） |
| `--mark-bg` / `--selection` / `--hover` / `--flash-bg` | 高亮、选区、悬停、跳转闪烁 |
| `--find-bg` / `--find-cur-bg` | 查找匹配、当前匹配 |
| `--c-note` `--c-tip` `--c-important` `--c-warn` `--c-danger` `--c-success`（及各自的 `-bg`） | 六种提示卡片的颜色和底色 |
| `--toc-bg` / `--ui-bg` / `--ui-solid` / `--ui-border` / `--shadow` / `--lb-bg` | 界面外壳：侧栏与标签栏、浮层、菜单、阴影、看大图背景 |

### 4.3 代码高亮

`--hl-keyword`、`--hl-string`、`--hl-comment`、`--hl-number`、`--hl-title`（函数名）、`--hl-type`（类型、内置）、`--hl-attr`（属性、变量）、`--hl-meta`（标签、元信息）、`--hl-deletion`。阅读视图（highlight.js）和源码编辑器（CodeMirror）共用。

### 4.4 Mermaid 图

| 变量 | 对应的 Mermaid 主题变量 |
|---|---|
| `--mm-dark` | `darkMode`（1 / 0） |
| `--mm-bg` / `--mm-text` / `--mm-title` / `--mm-line` | `background`、`textColor`、`titleColor`、`lineColor` |
| `--mm-primary` / `--mm-primary-border` / `--mm-primary-text` | 节点底色、边框、文字（也用作甘特图任务条） |
| `--mm-secondary` / `--mm-tertiary` | 次要、第三底色（甘特图已完成任务用次要色） |
| `--mm-cluster-bg` / `--mm-cluster-border` / `--mm-label-bg` | 子图底色和边框、连线标签底色（也用作甘特图网格和分区） |
| `--mm-note-bg` / `--mm-note-border` / `--mm-note-text` | 注释（也用作甘特图关键任务和今天线） |
| `--mm-pie1` … `--mm-pie8` | 饼图分类色 |

## 5. 测试

- Rust 单测覆盖合法外观设置、旧配置的默认值、无效 CSS 路径、字体名称校验和局部设置合并。
- [端到端验证](../../tests/e2e/test_f12.py)覆盖四套主题、宽表约束、Mermaid 尺寸与配色、系统明暗、CSS 跨窗口热重载和故障恢复、实际字体加载、离线 HTML、重启持久化及 40 张视觉回归。
- V0.4.10 的历史性能对照使用 V0.4.9 便携包在同一会话交替运行。
  - 第一版回归时 F6 的 94KB 表格（3,400 行）页内刷新比 V0.4.9 慢约 45ms，两版在机器降频时都超过 500ms。
  - 分段计时发现，增加的耗时全部在渲染加净化（118 → 157ms），原因是每个单元格都带 `nw` / `wr` 属性。
  - 改成 §3.3 的做法后，渲染 123–128ms、`applyExternalDoc` 207–210ms，与 V0.4.9（122ms、208ms）持平。
  - `markLayout` 在没有表格和图表时不再读尺寸，避免每次刷新多做一次整篇同步排版。F3 的 100KB 预览更新与 V0.4.9 相当（中位 238–244ms 对 246ms）。
