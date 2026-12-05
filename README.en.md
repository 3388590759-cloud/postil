<p align="center">
  <img src="host/icons/128x128@2x.png" width="96" alt="Postil icon">
</p>

<h1 align="center">Postil</h1>

<p align="center"><strong>Read, comment on, revise and share the Markdown your AI writes.</strong></p>

<p align="center">
  <a href="https://github.com/3388590759-cloud/postil/releases"><img src="https://img.shields.io/github/v/release/3388590759-cloud/postil?include_prereleases&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/3388590759-cloud/postil" alt="License GPL-3.0"></a>
  <img src="https://img.shields.io/badge/Windows-10%201809%2B%20x64-0078D4" alt="Windows 10 1809+ x64">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri 2">
  <img src="https://img.shields.io/badge/MCP-Server-3E63DD" alt="Built-in MCP server">
</p>

<p align="center">
  <a href="README.md">简体中文</a> · English
  <br>
  <a href="https://github.com/3388590759-cloud/postil/releases">Download</a> ·
  <a href="docs/手册/User-Guide.md">User guide</a> ·
  <a href="https://github.com/3388590759-cloud/postil/issues">Issues</a> ·
  <a href="https://github.com/3388590759-cloud/postil/discussions">Discussions</a>
</p>

![Postil reading view with an outline on the left, a suggested edit in the text, and a reviewer discussing a comment with Claude Code in the comments panel](.github/assets/screenshot-review.en.png)

Postil is a desktop Markdown reader for reviewing plans, reports and docs written by AI. You leave comments in the margin, and Postil hands them to AI tools such as Claude Code and Codex. When the AI edits the file, Postil reloads it and keeps you where you were reading. Your documents stay plain `.md` files. By default, comments live in a hidden folder next to the document, so the original text is never touched.

Postil is built on Tauri 2 (Rust and the system WebView). It works offline, has no telemetry and no account, and is open source under GPL-3.0.

## Read, comment, revise, share

| | What you can do |
|---|---|
| **Read** | Full rendering of GFM, KaTeX math and Mermaid. Graphviz, mind maps and ECharts are drawn offline on your machine. Outline, find in page, image lightbox, incremental rendering for large files, and support for Obsidian wiki links and callouts and Typora extensions. When the AI changes a file, Postil reloads it, keeps your reading position, and marks new and changed files. |
| **Comment** | Comment on selected text, a whole block, the whole document, table cells, and chart nodes and edges. Mark comments as required, suggested or optional, and discuss them in threads. Apply a suggested edit to the text in one click. Comments go to a `.postil/` sidecar file by default, or into the document as HTML comments if you prefer. |
| **Revise** | A CodeMirror 6 source editor with synced split view. Postil checks for outside changes before saving and offers a three-way merge on conflict. Encoding and line endings are kept as they are, and unsaved work survives a crash. Copy comments as a prompt, write a review file, or run Claude Code, Codex or Gemini CLI right from the comments panel. |
| **Share** | Export to Word (with your company template), PDF with cover, table of contents and bookmarks, single-file offline HTML, and long images split into segments. Copy to WeChat Official Accounts, Feishu, DingTalk and Notion, and save any chart as PNG or SVG. Export from the command line in batches. |

<table>
  <tr>
    <td width="50%"><img src=".github/assets/screenshot-split.en.png" alt="Split view with source on the left and synced preview on the right"></td>
    <td width="50%"><img src=".github/assets/screenshot-dark.en.png" alt="ECharts chart and mind map drawn offline in the dark theme"></td>
  </tr>
  <tr>
    <td align="center">Split view with synced scrolling</td>
    <td align="center">Dark theme with charts drawn offline</td>
  </tr>
</table>

## Download and install

Get the latest version from [Releases](https://github.com/3388590759-cloud/postil/releases). Until 1.0, every version is a public pre-release.

| File | What it is |
|---|---|
| `Postil-Setup_V<version>.exe` | Installer. Installs for the current user by default, or for all users if you choose |
| `Postil-Portable_V<version>.zip` | Portable build. Unzip and run `Postil\postil.exe`; data stays in `data\` next to the program |
| `Postil-Claude-Code_V<version>.zip` | Claude Code plugin with the MCP configuration and a comment review skill |

- **Requirements**: Windows 10 1809 or later (x64) with the WebView2 runtime, which Windows 11 already includes. A macOS version is planned after 1.0.
- **Unsigned builds**: The EXE does not have a Windows publisher signature yet, so SmartScreen may warn you on first launch. Check the SHA-256 from the release notes with `Get-FileHash -Algorithm SHA256`. If it matches, choose "More info → Run anyway".
- Details on installing, updating and portable mode are in the [User guide · Install and update on Windows](docs/手册/User-Guide.md#install-and-update-on-windows).

## Getting started

1. Double-click a `.md` file, or drag a file or folder into the window. A folder opens as a workspace.
2. Select some text and press `Ctrl+Alt+M` to add a comment. You can also right-click to suggest an edit or ask a question.
3. In the comments panel, click **Run AI Tool** and pick Claude Code, Codex or Gemini CLI on your machine. Or press `Ctrl+Shift+C` to copy all comments as a prompt for any AI chat.
4. When the AI has changed the file, Postil reloads it. Handled comments show the AI's notes and are marked resolved.

Press `Ctrl+,` for settings, `Ctrl+Shift+P` to search all commands, and `F1` to see shortcuts. On first launch Postil opens a welcome document in Chinese or English, which you can reopen from the Help menu.

## Working with AI tools

Postil has a built-in stdio MCP server (`postil mcp`) with 10 tools. Through it, an AI can list and read comments, reply to them, resolve them and add new ones, open a document at a given position, see where you are reading, and validate Mermaid and math. While Postil is open, comments written by the AI show up in the window right away.

- **One-click setup**: Choose **Set Up AI Tools (MCP)…** from the main menu and pick Claude Code, Codex, Cursor, Windsurf or Gemini CLI. Postil shows a diff and backs up the old configuration before writing.
- **Manual setup**: Add the absolute path of `postil.exe` with the argument `mcp` to your AI tool's MCP configuration.

  ```json
  { "mcpServers": { "postil": { "command": "C:\\Program Files\\Postil\\postil.exe", "args": ["mcp"] } } }
  ```

- **Without MCP**: `postil review report.md` prints a prompt for the AI, and `--format review-md` writes a review file, `report.review.md`. When the AI ticks an item or writes a note, Postil syncs it back to the comments.

See the [MCP contract](contracts/mcp-v1.md) for the tool list and security boundaries, [review-v1](contracts/review-v1.md) for the review file format, and the [plugin notes](tools/claude-plugin/README.md) for Claude Code.

## Command line

```powershell
postil report.md                     # Open a file; hands it to the running window if there is one
postil project-folder                # Open a folder as a workspace
postil review report.md              # Print a prompt for the AI
postil validate report.md --json     # Check links, images, heading levels, Mermaid and math
postil export report.md --to docx    # Export to Word; pdf, html and png also work
postil mcp                           # Start the stdio MCP server
postil --help                        # Show all options
```

## Data and privacy

- Sessions, settings and backups of unsaved work are stored on your machine in `%APPDATA%\Postil`, or in `data\` next to the program for the portable build.
- Comments are stored next to the document in `.postil\<file name>.comments.json`. If you uninstall Postil, your documents and comments stay intact.
- Postil goes online in three cases: checking for updates; loading remote images referenced in a document (on by default); and sending diagram source to a PlantUML server you have approved. You can turn each of them off in settings. Crash reports stay on your machine, and you decide whether to submit them.

See the [User guide · Data and privacy](docs/手册/User-Guide.md#data-and-privacy) for details.

## Build from source

You need Windows 10 1809+, Rust stable (MSVC toolchain) and Node.js 20+.

```powershell
node tools/build.mjs        # Sync versions, prepare front-end libraries, build host/target/release/postil.exe
cd host; cargo test         # Unit tests
```

The front end has no bundling step: `web/ui/` is embedded into the EXE as is, so rebuild after any front-end change. End-to-end tests, packaging and the release process are described in [Build and release](docs/手册/构建与发布.md) (Chinese).

## Repository layout

| Path | Contents |
|---|---|
| `VERSION` | Current version (semantic versioning); the build script syncs it to Cargo.toml, tauri.conf.json and the front end |
| `LICENSE` | Full text of GPL-3.0 |
| `host/` | Rust core of the desktop app (Tauri 2): windows and tabs, single-instance IPC, sessions, file I/O and encodings, comment files, folder tree, settings, file associations, MCP server |
| `web/` | Front end: `web/ui/` is the page embedded in the app; `web/vendor-src/` bundles third-party libraries |
| `contracts/` | Public data formats: comment sidecar JSON Schema, inline comments, review files, MCP tools and security boundaries |
| `tools/` | Build, packaging, release signing and vendor scripts, plus the Claude Code plugin |
| `tests/` | `tests/e2e/` end-to-end tests that drive the real window through CDP with Playwright; `tests/samples/` test documents |
| `docs/` | Docs: module designs (Chinese), user guide, build and release (Chinese) |
| `.github/` | Community files (contributing guide, security policy, code of conduct, issue and PR templates) and README images |

## Contributing

Issues and pull requests are welcome. Please read the [contributing guide](.github/CONTRIBUTING.md) first. For questions and ideas, use [Discussions](https://github.com/3388590759-cloud/postil/discussions). Report security issues privately as described in the [security policy](.github/SECURITY.md), not in a public issue. By taking part you agree to follow the [code of conduct](.github/CODE_OF_CONDUCT.md).

## License

[GPL-3.0-only](LICENSE). The installer and portable build include `THIRD-PARTY-NOTICES.txt` with the licenses of third-party libraries and bundled fonts. The bundled fonts use the SIL Open Font License 1.1.
