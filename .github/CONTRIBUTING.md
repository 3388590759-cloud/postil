# 参与贡献 · Contributing

[中文](#中文) · [English](#english)

## 中文

感谢你愿意改进 Postil。Issue、讨论和 Pull Request 都可以用中文或英文。

### 开始之前

- **使用问题和想法**发到 [讨论区](https://github.com/3388590759-cloud/postil/discussions)。
- **缺陷**请用 Bug 模板提交 Issue，写清版本、复现步骤，并附上「帮助 → 本地崩溃报告」的内容（如有）。不要上传含有敏感信息的文档，可以用能复现问题的最小样例代替。
- **安全问题**不要公开提交，按 [安全策略](SECURITY.md) 私下报告。
- **较大的改动**（新功能、改数据格式、改目录结构）请先开 Issue 或讨论，确认方向后再动手。需求以 [PRD](../docs/需求/Postil-PRD.md) 为准。

### 构建与测试

环境准备、构建命令和测试说明见 [构建与发布](../docs/手册/构建与发布.md)。提交前至少：

1. `node tools/build.mjs --check` 通过，版本号一致。
2. `cd host && cargo test` 通过。
3. 改动涉及的模块跑一遍对应的端到端测试（`tests/e2e/test_f*.py`）。界面改动附截图。

### 必须遵守的约定

- **不改写原文**：除用户明确的编辑操作外，任何功能都不修改文档原文。批注、审阅、导出都只读文档。
- **数据格式有契约**：改动批注文件、原文模式批注、审阅文件或 MCP 工具时，同步更新 [`contracts/`](../contracts/) 里的契约，并保持向后兼容。
- **目录布局**：顶层目录只用 `host/ web/ contracts/ tools/ tests/ docs/`，根目录不放脚本和零散文档。调试脚本、日志、截图等一次性文件不要提交。
- **窗口前台**：不要调用 Tauri 的 `Window::set_focus()`，它在拿不到前台权限时会模拟 Alt 键。需要把窗口带到前台时用 `platform::bring_to_front`。
- **测试不打扰使用者**：测试不注入全局键盘鼠标输入，页面操作走 CDP，窗口用 `POSTIL_NO_ACTIVATE=1` 不抢前台，结束进程按 PID。
- **第三方资源**：只引入许可证与 GPL-3.0 兼容的库、字体和图标，并在打包的 `THIRD-PARTY-NOTICES.txt` 中登记。

### 提交与 Pull Request

- 提交信息用「类型: 描述」，类型取 `新增`、`修复`、`优化`、`重构`、`文档`、`测试`、`构建`、`清理`、`发布` 之一，描述可用中文或英文，例如 `修复: 关闭远程图片时保留公式样式`。
- 一个 Pull Request 只做一件事，说明改了什么、为什么、怎么验证的。
- 不要在 Pull Request 里修改 `VERSION` 或发版文件，版本号和发布由维护者处理。
- 你提交的贡献按本项目的 [GPL-3.0-only](../LICENSE) 许可证发布。

## English

Thanks for helping improve Postil. Issues, discussions and pull requests are welcome in English or Chinese. Most design docs under `docs/` are in Chinese; feel free to ask about anything that is unclear.

### Before you start

- **Questions and ideas** go to [Discussions](https://github.com/3388590759-cloud/postil/discussions).
- **Bugs**: open an issue with the bug template. Include the version, steps to reproduce and, if there is one, the content of Help → Local crash report. Do not upload documents with sensitive content; a minimal sample that reproduces the problem is better.
- **Security issues** must not be reported in public. Follow the [security policy](SECURITY.md).
- **Larger changes** (new features, data format changes, layout changes): open an issue or discussion first so we can agree on the direction. The [PRD](../docs/需求/Postil-PRD.md) is the source of truth for requirements.

### Build and test

See [Build and release](../docs/手册/构建与发布.md) (Chinese) for setup, build commands and tests. Before you submit:

1. `node tools/build.mjs --check` passes and all versions match.
2. `cd host && cargo test` passes.
3. Run the end-to-end tests for the modules you touched (`tests/e2e/test_f*.py`). Add screenshots for UI changes.

### Rules to follow

- **Never rewrite the document**: apart from explicit edits by the user, no feature may change the text of a document. Comments, reviews and exports only read it.
- **Data formats have contracts**: when you change comment files, inline comments, review files or MCP tools, update the contracts in [`contracts/`](../contracts/) and keep them backward compatible.
- **Repository layout**: top-level folders are limited to `host/ web/ contracts/ tools/ tests/ docs/`, with no scripts or loose docs in the root. Do not commit one-off files such as debug scripts, logs or screenshots.
- **Foreground windows**: do not call Tauri's `Window::set_focus()`, which simulates an Alt key press when it cannot get foreground rights. Use `platform::bring_to_front` instead.
- **Tests must not disturb the user**: no global keyboard or mouse input; drive the page through CDP, keep windows in the background with `POSTIL_NO_ACTIVATE=1`, and end processes by PID.
- **Third-party assets**: only add libraries, fonts and icons whose licenses are compatible with GPL-3.0, and list them in the packaged `THIRD-PARTY-NOTICES.txt`.

### Commits and pull requests

- Write commit messages as `type: description`, where the type is one of `新增` (feature), `修复` (fix), `优化` (improvement), `重构` (refactor), `文档` (docs), `测试` (tests), `构建` (build), `清理` (cleanup) or `发布` (release). The description can be in English, for example `修复: keep math styles when remote images are off`.
- Keep each pull request to one change and explain what changed, why, and how you verified it.
- Do not change `VERSION` or release files in a pull request; maintainers handle versions and releases.
- Your contributions are released under the project's [GPL-3.0-only](../LICENSE) license.
