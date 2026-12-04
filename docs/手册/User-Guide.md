# Postil User Guide

> v1.0 (2026-12-04): Detailed usage notes moved out of the README, which is now the project home page. Applies to Postil 0.9 and later.

[简体中文](使用手册.md) · English · [Back to README](../../README.en.md)

## Contents

- [Install and update on Windows](#install-and-update-on-windows)
- [Opening files and the command line](#opening-files-and-the-command-line)
- [Settings, shortcuts and the bilingual tour](#settings-shortcuts-and-the-bilingual-tour)
- [Editing Markdown](#editing-markdown)
- [Reading Obsidian and Typora notes](#reading-obsidian-and-typora-notes)
- [Themes and fonts](#themes-and-fonts)
- [Checking documents and fixing Mermaid](#checking-documents-and-fixing-mermaid)
- [Running AI tools from the comments panel](#running-ai-tools-from-the-comments-panel)
- [Copying to WeChat, Feishu, DingTalk and Notion](#copying-to-wechat-feishu-dingtalk-and-notion)
- [Copying or saving a single chart or table](#copying-or-saving-a-single-chart-or-table)
- [Exporting to Word](#exporting-to-word)
- [Exporting PDF and long images](#exporting-pdf-and-long-images)
- [Extended charts](#extended-charts)
- [Other file formats](#other-file-formats)
- [Data and privacy](#data-and-privacy)

## Install and update on Windows

- **Installer**: Download `Postil-Setup_V<version>.exe` for the version you want. It installs for the current user by default; you can also install for all users, which asks for administrator rights. If WebView2 is missing, the installer runs Microsoft's Evergreen bootstrapper, which downloads the runtime. After setup you can open Windows default apps settings and choose Postil for `.md` and other formats.
- **Portable build**: Unzip `Postil-Portable_V<version>.zip` and run `Postil\postil.exe`. If WebView2 is missing, download the runtime from Microsoft. To update by hand, quit Postil first and keep the `portable` marker file and the `data\` folder. [Microsoft WebView2 download](https://developer.microsoft.com/microsoft-edge/webview2/#download-section)
- **Unsigned builds**: The EXE does not have a Windows publisher signature yet. If SmartScreen warns you, make sure the file came from Postil's GitHub Releases, then compare its hash with the SHA-256 in the release notes using PowerShell: `Get-FileHash -Algorithm SHA256 -LiteralPath '<file>'`. If they match, choose "More info → Run anyway". If Windows blocks the downloaded file, you can also tick "Unblock" under Properties → General for that file. [Postil Releases](https://github.com/3388590759-cloud/postil/releases)
- **In-app updates**: Help → Check for updates checks right away. By default Postil checks once after it has been running for 24 hours; in Settings → General you can switch to manual checks or turn checks off. When you choose **Update and restart**, Postil verifies the release signature and the package digest, then saves and restores your windows and tabs. If you have unsaved edits, it asks you to save first.
- **GitHub sign-in**: Anonymous access to the GitHub API has an hourly limit. If you check for updates often, sign in with the Windows GitHub CLI and enable the GitHub CLI sign-in option in Settings → General. If `gh.exe` is not under `%ProgramFiles%\GitHub CLI`, enter its absolute path on the same page. [GitHub CLI sign-in](https://cli.github.com/manual/gh_auth_login)
- **Taskbar jump list**: When Windows shows recent items, right-click the Postil icon on the taskbar to reopen files you read recently.

## Opening files and the command line

`postil.exe report.md` opens a file, and `postil.exe project-folder` opens a folder as a workspace, with its documents in the sidebar's Files panel. If Postil is already running, the file opens in the existing window.

- `postil review report.md` prints a prompt for the AI; `--format review-md` writes a review file instead.
- `postil mcp` starts the stdio MCP server. You can also choose **Set Up AI Tools (MCP)…** from the main menu to write the configuration for Claude Code, Codex, Cursor, Windsurf or Gemini CLI in one click.
- For `postil validate` and `postil export`, see [Checking documents and fixing Mermaid](#checking-documents-and-fixing-mermaid) and [Exporting to Word](#exporting-to-word).
- `postil --help` lists all options.

## Settings, shortcuts and the bilingual tour

| Action | Default shortcut |
|---|---|
| Open searchable settings | `Ctrl+,` |
| Open `settings.json` | `Ctrl+Shift+,` |
| Search and run a command | `Ctrl+Shift+P` |
| Show current shortcuts | `F1` |
| Add a comment | `Ctrl+Alt+M` |
| Copy comments as a prompt | `Ctrl+Shift+C` |

Choose the interface language in Settings → General, switch shortcut presets or set your own keys under Shortcuts, and change the interface font size under Appearance. The Help menu can reopen or reset the welcome document for the current language; the Chinese and English tours are kept separately. In the source editor, press Esc and then Tab to move focus to the next control.

## Editing Markdown

Press `Ctrl+E` to switch to source. Select text and press `Ctrl+B` for bold, `Ctrl+I` for italic or `Ctrl+K` for a link. `Ctrl+D` selects the next match of the current word, `Ctrl+click` adds a cursor, and `Alt+drag` selects a column. Lists and quotes continue when you press Enter; `Tab` and `Shift+Tab` change indentation.

The Editor group of the main menu turns on the formatting toolbar or Vim keys. The toolbar covers heading levels 1 to 6, bold, lists, inserting and aligning tables, links, images, code blocks and Mermaid templates. You can also right-click table source to align the table. Pasting a screenshot saves the image to `assets/` next to the document and inserts a relative link; change the folder with **Pasted Images Folder…**.

## Reading Obsidian and Typora notes

Open a notes folder with **Open Folder…**. Clicking `[[Inspection log#Results|see results]]` opens that section, and `![[Inspection log#Results]]` shows the section and its subsections inline. Add ` ^result-1` to the end of a paragraph to embed just that paragraph with `![[Inspection log#^result-1]]`. Images can be written as `![[diagram.png|480]]`. When you double-click a single Markdown file, wiki links resolve relative to that file's folder.

The reading view supports `> [!note]- Custom title`, `==highlight==`, `#project/tag`, `H~2~O` and `x^2^`. A line with only `[TOC]` becomes a clickable table of contents, and `::: warning` followed later by a line with only `:::` wraps several paragraphs in a callout.

## Themes and fonts

Choose **Appearance…** in the main menu to pick one of four themes: Postil, GitHub style, long-form reading or formal report. Each theme can follow the system or use light or dark. **Fonts…** sets the body, heading and code fonts separately; leave a field empty to use the theme's font. Inter, Source Serif 4 and JetBrains Mono are bundled; Chinese text uses system fonts.

Under Appearance… → **Custom CSS…**, choose or type the path of a UTF-8 `.css` file. Saving that file refreshes all windows. Relative paths start from the app data folder, so the portable build can use `data/theme.css` with the setting value `theme.css`. Turn custom CSS off to return to the built-in styles. Custom CSS only affects your machine; single-file HTML exports carry the current built-in theme and the bundled fonts it uses. [Theme variables and examples (Chinese)](../方案/Postil-F12-主题与外观设计.md#4-主题变量css-自定义属性)

## Checking documents and fixing Mermaid

Choose **Check Document…** in the main menu and click a line number to jump to that line in the source. If you have unsaved edits, the check uses your current draft. On the command line, `postil validate "report.md" --json` checks the file on disk, and the MCP tool `validate_document` returns the same format. Exit code 0 means the document passed or only has warnings, 1 means errors were found, and 2 means bad arguments, a file read failure or a renderer failure.

The reading view tries to fix Mermaid syntax. Click the auto-fix label in the top right of the diagram to compare line by line, then **Write Back Source** to save the fix. If you have other unsaved edits, the fix is added to the draft. For a diagram that cannot be fixed, jump to its source or copy the error and the diagram source for an AI.

## Running AI tools from the comments panel

After commenting on a document, click **Run AI Tool** in the comments panel and choose Claude Code, Codex, Gemini CLI or a custom tool that is installed and signed in on your machine. The first run shows the full command, standard input, working folder and the number of open comments. Ticking "Remember approval for this tool in this workspace" applies only to that tool and folder; **AI Command Templates** in the main menu turns confirmation back on.

Documents in the open workspace run in the workspace folder; other documents run in their own folder. The bottom panel shows standard output, standard error, the exit status, and how many of the handed-off comments were resolved. **View Changed Files** lists files added, changed or deleted in the working folder during the run, which may include writes from other programs. **Stop**, or closing the window, ends the whole process tree of the task.

A custom template sets the program, one argument per line and the standard input. You can use `{prompt}`, `{file}`, `{dir}` and `{workspace}`. For a script, put the interpreter as the program and the script path as the first argument. Built-in templates send the review through standard input, which handles quotes, line breaks and long comments. Output is read as UTF-8 by default; choose GBK in a custom template for tools that use it. The confirmation dialog can copy a PowerShell command that reuses the same folder, arguments and input in a Windows terminal. In inline mode, the summary also counts comments that were removed and saved to history after the hand-off. The external tool uses its own sign-in, permissions and network settings.

Claude Code can also load `Postil-Claude-Code_V<version>.zip` from the release. Unzip it and set your local Postil path as described in the plugin notes. [Claude Code plugin notes](../../tools/claude-plugin/README.md)

## Copying to WeChat, Feishu, DingTalk and Notion

Choose **Copy to Platform…** from the Export menu, pick a target, then paste in its editor. A selection in the reading view keeps its formatting; a selection in the source side of split view is copied as plain text; with no selection, the whole document is copied. If the document reloads while the menu is open, select again. In source mode the current draft is copied. The WeChat Official Accounts format uses inline styles and chart PNGs that scale with the column width. The Feishu, DingTalk and Notion formats keep tables, code indentation and callout titles and bodies, and collapsed callouts are expanded on the clipboard. If the target editor only accepts plain text, you still get the text.

## Copying or saving a single chart or table

Right-click a chart or table in the reading view to copy it or save it as PNG or SVG. PNGs have a white background and are usually rendered at twice the resolution. SVGs keep the chart as vectors. Tables, and Mermaid diagrams that still need HTML labels, include a PNG fallback for other readers. **Copy table as TSV** puts a table on the clipboard for spreadsheets, with the value of a merged area in its top-left cell. The save dialog starts in the document's folder.

## Exporting to Word

Open a Markdown file and choose **Export Word Document…** from the Export menu, then pick the simple, formal or custom style. A custom style takes a regular or Strict Open XML `.docx` and uses it as the base, replacing the sample content. Headings, body text, lists, tables and code stay editable in Word. To match your company's styles, put sample paragraphs and tables in those styles into the template. The export uses the page setup and active headers and footers of the template's last section, including logos, page numbers and first-page or odd/even settings.

Mermaid diagrams, local images and math are embedded in the document. Tick the option that prefers editable Office math to get editable fractions, subscripts, superscripts, roots and so on; any formula that cannot be converted stays a high-resolution image. Diagrams that cannot be drawn keep their source. Desktop exports include your current draft and remember your last choices.

The command line reads the file on disk and by default writes a `.docx` with the same name in the same folder, replacing any existing file; use `--output` to choose another name. If several chapters share images, run the command from the project root and pass the Markdown file in its subfolder. The CLI works out the project scope from the Git repository containing the document, the saved desktop workspace, or the current folder, in that order, and only grants extra access to project images the document references.

~~~powershell
postil export "notes.md" --to docx
postil export "notes.md" --to docx --template "company-template.docx" --math office --output "final.docx"
~~~

## Exporting PDF and long images

In **Export PDF…** you can turn on a cover page and a clickable table of contents separately; the PDF keeps its bookmarks either way. The cover reads `title`, `author` and `date` from YAML front matter, and `author` can be a list. Without a `title`, Postil uses the first level-1 heading or the file name. Headers and footers can use `{title}`, `{page}` and `{pages}`; leave them empty to hide the text. A PNG, JPEG or WebP logo can sit on the right of the header or footer. Page numbers follow the actual page order of the whole PDF.

In **Export Long image PNG…**, set the maximum height of each segment in output pixels (8000 by default). Long documents are split before section headings first, then between blocks, and a single block taller than the limit is cut at the limit. A single PNG is saved where you choose; several PNGs go into a "file name-segments" folder at that location, numbered in order. Exporting again creates a new folder. When a copied long image is over the limit, you can save it as segments instead.

In the PDF export dialog, tick **Include comments in an appendix** to add the document's comments at the end; it is off by default. **Export All Comments…** in the comments menu saves a separate Markdown file with open and resolved threads, document comments and comments that lost their anchor. In source and split view, hover next to a line number to see the comments on that line.

PDF and long images share a text watermark; leave it empty to turn it off. The "Made with Postil" credit can be turned off in the export settings, which apply to PDF, long images, HTML, Word and saved charts or tables. Export settings remember your last choices and also work for an unsaved draft.

Exporting from the terminal reads the Markdown file on disk, uses your saved export settings, and prints the path of the file or segment folder it wrote. Use `--output` to choose the target; without it, the output goes next to the document.

~~~powershell
postil export "notes.md" --to pdf
postil export "notes.md" --to html --output "offline.html"
postil export "notes.md" --to png --output "notes-long.png"
~~~

## Extended charts

Write the chart language on the first line of a fenced block. `dot` uses Graphviz DOT syntax, `markmap` turns Markdown headings and lists into a mind map, and `echarts` takes a standard ECharts configuration in JSON. All three engines ship with Postil and draw on your machine when the block comes close to the visible area. Click empty space in a chart to enlarge it; single-file HTML exports embed the images.

**Commenting on chart elements**: In the reading or split view, click a table cell or a Mermaid node or edge, type your comment and press `Ctrl+Enter`. Click an existing marker to open its comment, or use the right-click menu to add another comment to the same element. Graphviz, mind maps and rendered PlantUML support nodes and edges; ECharts supports shapes that carry data. Text labels Postil can recognize in a chart can be commented on too.

`plantuml` blocks show their source by default. Choose **PlantUML Rendering** in the main menu to pick one of these:

- **Local Java**: Install Java and a PlantUML that supports `SANDBOX` (1.2020.11 or later), then enter the absolute path of `plantuml.jar`. Postil finds Java through `JAVA_HOME` or `PATH` and renders in sandbox mode. [PlantUML security settings](https://plantuml.com/security)
- **Your own server**: Enter the root URL of a PlantUML server (for example `https://example.org/plantuml`), check the target and click **Allow and Enable**. Diagrams are drawn as they come into view, and copying a selection or exporting a section only draws the blocks in that range. You can turn this off from the same menu at any time.

When a diagram contains an explicit `newpage` command, the current version shows a notice and the full source in the reading view and in exports. To get one image per page, split the pages into separate PlantUML blocks.

## Other file formats

- `.mmd` / `.dot` open as diagrams. Click a diagram to open the lightbox, and right-click to copy or save it as PNG or SVG. Use split view to edit the source and see the diagram side by side.
- `.csv` / `.tsv` detect the encoding and delimiter automatically. You can set the delimiter by hand and turn off the header row for files without one. Click a sticky header to sort, and filter all columns or a single column with the search box. You can switch to source to view and edit.
- `.json` / `.yaml` / `.yml` show an expandable data tree. Search keys, paths and values, and copy a path. Regular keys use JSONPath; non-string YAML keys are addressed by position. The syntax error panel jumps to the source line.
- `.txt` / `.log` open in the source editor and can be switched to read-only. Logs can jump to the end and follow new lines. Logs over 8 MiB are shown read-only in chunks of about 256 KiB, and you can jump to a chunk by number.
- `.html` opens in an isolated preview that supports inline styles and embedded images. The preview blocks scripts, navigation and external requests; edit the source under Source.

## Data and privacy

- **When Postil goes online**: Update checks fetch versions and download links from the release channel, and can be turned off in settings. If you enable the GitHub CLI sign-in, its signed-in session is used to access GitHub. With a PlantUML server enabled, only the PlantUML blocks that need drawing are sent to the server you approved. Postil has no telemetry and no accounts of its own.
- **Crash reports**: After an unexpected exit, the next launch writes `crash-report.json` in the data folder. The report only contains diagnostic events and version and environment details, never document text, file paths or comments. Help → Local crash report lets you preview it, copy it and open a GitHub issue; submitting is up to you.
- **Everything stays local**: Sessions, the reading state of each file, settings (`settings.json`), the copy of the built-in welcome document (`welcome\`), backups of unsaved work (`backups\`, removed once you save or discard), the WebView cache and logs all live in `%APPDATA%\Postil`. An empty file named `portable` next to the EXE switches to `data\` next to the EXE (portable mode).
- **Files are the data**: Documents stay plain `.md`. By default, comments are stored in a hidden `.postil\` folder next to the document (the comments for `report.md` are in `.postil\report.md.comments.json`), and the original text is not changed. You can switch globally or per file to inline mode, which writes comments into the Markdown as `<!-- @postil ... -->` HTML comments; Postil asks before writing, does not create `.postil\`, and keeps the encoding and untouched lines as they were. A review file is written next to the document as `report.review.md`, and you can delete it when you no longer need it. After you uninstall Postil, all documents and comments remain usable.
- **Remote images and links**: By default the reader requests remote images from their sites, which can see your IP address and other ordinary request details. Web links open in your system browser. In Settings → Privacy & Security you can turn off remote images and choose to confirm or block external links.
- **Local security boundaries**: HTML in Markdown is sanitized with DOMPurify, and the rendered page can only read local resources from the folders of open documents and the current workspace. Links with custom protocols need your confirmation before they open. File associations are registered for the install scope, and you choose default apps in Windows settings. For the portable build, `postil --unregister-file-types` removes the current user's associations.
