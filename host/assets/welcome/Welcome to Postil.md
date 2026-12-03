---
title: Welcome to Postil
summary: Read, review, revise and share AI-written Markdown
license: GPL-3.0
---

# Welcome to Postil

Postil brings Markdown reading, editing, and review into one window. This document is an interactive tour.

> [!TIP]
> Open the comments panel to see two sample comments. Select text and add your own comment, or open the command palette with the default shortcut `Ctrl+Shift+P`.

## Try the review workflow

- Moving between windows and collecting feedback by hand can take thirty minutes. Select the first sample comment to jump to the passage and read a sample AI reply.
- Reviewers can copy and paste the whole paragraph into another window. Select **Apply** on the second comment to write its suggested change into the draft. Use Undo to reverse it.

The AI menu can copy comments as a prompt, write a synced review file, or configure an MCP connection. You can find the current key bindings under **Help → Keyboard Shortcuts**.

## Markdown preview

Postil renders **bold**, *emphasis*, ~~strikethrough~~, `inline code`, ==highlighting==, x^2^, H~2~O, and #review tags. Follow [this anchor](#quick-start) or read the footnote.[^review]

- [x] Open a file in Reading view.
- [ ] Switch to Source or Split and edit a line.

| Reading | Editing | Review |
|---|---|---|
| Outline and search | Preserve encoding and line endings | Sidebar and page margin comments |

```bash
postil review proposal.md --format review-md
```

The equation $E = mc^2$ can appear inline, and this integral is a display block:

$$
\int_0^1 (1 + x)\,dx = \frac{3}{2}
$$

![Postil application icon](assets/postil-icon.png)

> [!NOTE]-
> This callout is folded. Open it to read the note.

💡 Emoji can introduce a callout when used at the start of a quoted block:

> 💡 Open an image to zoom in or jump to its line in Source view.

::: warning
This block is rendered as a Typora-style container.
:::

<details>
<summary>Expand the outline and local link examples</summary>

[TOC]

[Relative link to Quick start](Welcome%20to%20Postil.md#quick-start)

[[Welcome to Postil#Quick start|Wiki link to Quick start]]

![[assets/postil-icon.png]]

</details>

## Diagrams

```mermaid
flowchart LR
  Write --> Review --> Share
```

```dot
digraph { rankdir=LR; Open -> Read -> Comment }
```

```markmap
# Review
## Comments
## Suggestions
## Questions
```

```echarts
{"xAxis":{"data":["Open","Resolved"]},"yAxis":{},"series":[{"type":"bar","data":[2,3]}]}
```

PlantUML is available after you configure local Java and a JAR or approve a server in Privacy & Security.

```plantuml
@startuml
Reader -> Postil: Open Markdown
Postil --> Reader: Show a preview
@enduml
```

## Quick start

Open **Settings** to choose your language, theme or shortcut preset. The **Help** menu can reopen or reset this tour. The Chinese and English guides retain edits independently.

<div class="welcome-actions">
  <button type="button" class="welcome-btn primary" data-welcome-act="setup-ai">Set Up AI Tools</button>
  <button type="button" class="welcome-btn" data-welcome-act="set-default">Set as Default App</button>
</div>

[^review]: By default, comments are stored in a sidecar JSON file in the document's `.postil` folder.
