# 安全策略 · Security Policy

[中文](#中文) · [English](#english)

## 中文

### 支持的版本

1.0 正式版发布前，只为最新的预发布版本提供安全修复。请先升级到 [Releases](https://github.com/3388590759-cloud/postil/releases) 里的最新版本，再确认问题是否仍然存在。

### 报告漏洞

请不要在公开的 Issue、讨论区或 Pull Request 里报告安全问题。

使用 GitHub 的私密漏洞报告：打开仓库的 [Security → Report a vulnerability](https://github.com/3388590759-cloud/postil/security/advisories/new)，填写以下内容：

- 受影响的版本和安装方式（安装版或便携版）
- 问题的类型和影响，例如读取工作区之外的文件、执行任意命令、绕过确认框
- 复现步骤或最小样例文档
- 你建议的修复方式（如有）

维护者会尽快回复，确认问题后与你商定修复和公开时间。修复发布前，请不要公开细节。

### 范围

以下内容尤其值得报告：

- Markdown 或 HTML 渲染绕过 DOMPurify 清洗，或读取已打开文档目录和工作区之外的本地文件
- MCP Server（`postil mcp`）越过 [MCP 契约](../contracts/mcp-v1.md) 规定的安全边界
- 「让 AI 处理」在未经确认的情况下执行命令
- 应用内更新绕过签名或摘要校验

外部 AI 工具、PlantUML 服务器和远程图片站点自身的问题，请报告给对应的项目。

## English

### Supported versions

Until 1.0, security fixes are only made for the latest pre-release. Please update to the newest version from [Releases](https://github.com/3388590759-cloud/postil/releases) and check whether the problem still happens.

### Reporting a vulnerability

Please do not report security issues in public issues, discussions or pull requests.

Use GitHub private vulnerability reporting: go to [Security → Report a vulnerability](https://github.com/3388590759-cloud/postil/security/advisories/new) and include:

- The affected version and how it was installed (installer or portable build)
- The kind of issue and its impact, such as reading files outside the workspace, running arbitrary commands or bypassing a confirmation
- Steps to reproduce or a minimal sample document
- A suggested fix, if you have one

The maintainer will reply as soon as possible. Once the issue is confirmed, we will agree with you on a fix and a disclosure date. Please keep the details private until the fix is released.

### Scope

These are especially worth reporting:

- Markdown or HTML rendering that bypasses DOMPurify, or reads local files outside the folders of open documents and the workspace
- The MCP server (`postil mcp`) going beyond the security boundaries in the [MCP contract](../contracts/mcp-v1.md)
- **Run AI Tool** running a command without confirmation
- In-app updates bypassing the signature or digest checks

Issues in external AI tools, PlantUML servers or remote image hosts should be reported to those projects.
