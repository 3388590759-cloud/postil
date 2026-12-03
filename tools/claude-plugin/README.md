# Postil for Claude Code

Load this directory with `claude --plugin-dir <path-to-this-directory>`. Install Postil first. Leave the executable setting at `postil` when it is on PATH, or enter the portable or installed `postil.exe` absolute path without quotes. Claude Code passes the executable path and the `mcp` argument separately, including when the path contains spaces.

Open a document in Postil and ask Claude to review its open Postil comments. The plugin uses the existing local stdio MCP server and the included `postil-review` skill. Use one Postil MCP configuration in a session to avoid duplicate tool listings. [Postil MCP documentation](https://github.com/3388590759-cloud/postil/blob/main/contracts/mcp-v1.md)
