# 原文模式批注格式 v1（HTML 注释 `<!-- @postil ... -->`）

> 对应 PRD F4.3（模式二）、§6.2、§8.2　｜　实现：`host/src/inline.rs`　｜　给 AI 工具和别的程序看的契约

Postil 支持两种批注存储模式：默认的旁路文件（`.postil/<文件名>.comments.json`，见 `comments-v1.schema.json`）和**原文模式（HTML 注释）**。在原文模式下，批注以标准 HTML 注释的形式直接写在 Markdown 文档中，在 GitHub、Typora、VS Code 等其他软件中不显示，AI 工具打开 `.md` 文件即可直接读取与处理，无需额外目录或 MCP。

## 1. 格式示例

```markdown
<!-- @postil id=c_01JDX6Q8ZK3M kind=comment priority=must status=open
quote: 预计停机 30 分钟
[林工 2026-11-20 10:30] 停机时间没有依据，补充一次演练的实测数据。
[Claude Code 2026-11-20 10:36] 已补充演练记录表，实测 22 分钟。
-->
切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。
```

全文意见写在文档末尾，并标 `scope=document`：

```markdown
<!-- @postil id=c_01JDX7G7H8J9 kind=comment status=open scope=document
[林工 2026-11-20 10:35] 整体篇幅压缩到现在的一半，删去背景介绍里的重复内容。
-->
```

## 2. 放置位置

- **文字、整块、表格单元格、图表元素**：注释放在所属顶层 Markdown 块（段落、标题、表格、代码块、Mermaid 围栏、公式块、引用块、列表）的前一行，绝不插进表格行间、代码围栏内部或 YAML front matter 之前。同一块有多条批注时按顺序连续排在块上方。
- **全文意见（`scope=document`）**：放在文档末尾，与正文之间保留一个空行。
- **保留源码（PRD 原则 2）**：只增删或修改目标批注对应的注释块，其余注释和正文行保持原样；沿用文档原有的编码、BOM 与换行符（CRLF / LF / CR / 混合换行）。

## 3. 语法细则

### 3.1 首行头部

以 `<!-- @postil` 开头，后接若干空格分隔的 `key=value` 字段（顺序不限，键值含空格时可用双引号或单引号包裹）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `id` | 字符串（≤ 128 字节） | 批注唯一编号（如 `c_01JDX6Q8ZK3M`）。省略时由 Postil 自动分配稳定编号，并在后续写入时补回 |
| `kind` | `comment` \| `suggestion` \| `question` | 默认 `comment`（若写了 `replace:` 则自动视为 `suggestion`） |
| `priority` | `must` \| `should` \| `could` | 未设时省略 |
| `status` | `open` \| `resolved` | 默认 `open` |
| `scope` | `range` \| `block` \| `document` \| `element` | 文字批注带 `quote:` 时可省略；整块标 `scope=block`，全文标 `scope=document`，图表/单元格标 `scope=element` |

不认识的 `key=value` 字段原样保留。

### 3.2 元数据行（位于首行与讨论线程之间）

| 行前缀 | 用途 | 示例 |
|---|---|---|
| `quote:` | 块内定位的原文片段（或块/元素预览）；多行时后续行缩进两格 | `quote: 预计停机 30 分钟` |
| `replace:` | 修改建议（`kind=suggestion`）的替换文字；空值 `replace:` 表示删除原文；仅含空白或首尾带空白时写 `replace-json: " "` | `replace: 72 小时` |
| `element:` | 图表或表格元素锚点 | `element: table-cell row=3 col=2`、`element: mermaid-node id=B`、`element: mermaid-edge id=L_A_B_0`；扩展图的 `type` 与 `id` 对应旁路格式的同名字段，带引号的标识按属性转义规则保存 |
| `resolved:` | 已解决时的处理人与可选说明（也可由 AI 只改 `status=resolved`） | `resolved: [Claude Code 2026-11-20 10:36] 已补充演练数据` |

从 V0.6.3 起，Postil 可以写入可选首行属性 `meta-b64`，以 UTF-8 JSON 的 Base64 表示保存消息 ID、精确时间、编辑信息、范围前后文与旁路扩展字段。修改意见或回复时直接编辑可读字段。解析器以可读正文、引用、替换文本和状态为准，将元数据与对应消息匹配。图表元素的元数据可含 `anchor.chartOffset`，以行数记录图表围栏相对所附顶层块首行的偏移（从 0 起）。解析器在该块内核对图表类型和指纹后还原实际源码范围。旧批注缺少偏移且无法区分同一块内的重复图时报告失去定位。没有该属性的旧文档沿用原解析规则。V0.6.2 将新属性作为未知头字段保留。

连续文末批注可带 `eof-pad` 属性，用 `r` 和 `n` 分别记录 Postil 为这组批注添加的 CR 与 LF。移除整组时仅移除实际匹配的分隔符。早期文件无法区分用户原有空行和软件添加的空行，移除批注时保留原有分隔。

### 3.3 讨论线程

- 每条消息以 `[作者 时间] 正文` 开头，时间为本地时间 `YYYY-MM-DD HH:MM`（也宽松接受 `YYYY-MM-DD HH:MM:SS`、RFC 3339 或省略时间的 `[作者] 正文`）。
- 常见 AI 工具名（`AI`、`Claude`、`Claude Code`、`Codex`、`Cursor`、`Windsurf`、`Gemini`、`Gemini CLI`、`Copilot` 等）或带 `(AI)` / `（AI）` 后缀的作者自动识别为 `agent`。
- 多行消息后续行缩进两格（解析时亦宽松接受不缩进的续行，直到下一条 `[作者 ...]`、`resolved:` 或 `-->`）。
- 为避免内容里的 `-->` 或 `--!>` 提前截断 HTML 注释，写出时转义为 `--\>` 与 `--!\>`，读取时还原。

## 4. 解析边界与 AI 协作约定

- **不误解析**：位于 YAML front matter、围栏代码块（```` ``` ```` / `~~~`）以及普通 HTML 注释（不以 `@postil` 开头，如 `<!-- note: ... -->`）内的内容均被跳过。
- **宽松解析**：字段顺序任意；支持单行写法（如 `<!-- @postil kind=question [AI 2026-11-20 10:30] 这里需要确认？ -->`）；支持省略 `id`、省略时间甚至省略 `[作者]` 的手写注释。
- **AI 处理方式**：
  1. **直接回复与解决**：在注释末尾追加 `[Claude Code 2026-11-20 10:36] 已按意见修改。` 并将首行 `status=open` 改为 `status=resolved`。
  2. **修改后直接删掉注释**：AI 改完正文并顺手删掉 `<!-- @postil ... -->` 注释时，Postil 检测到注释被外部移除，自动将其视为“已处理”，保存在本机数据目录 `inline-history/` 的本地历史中，用户可随时查看详情或一键恢复到文档。
- **仅适用可写 Markdown**：非 Markdown 文件（`.json`、`.csv`、`.mmd`、`.txt` 等）、只读文件（`.mdx`）与审阅文件（`*.review.md`）始终使用旁路存储。
