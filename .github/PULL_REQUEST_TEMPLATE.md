## 改了什么 · What changed

<!-- 改动内容和原因；关联的 Issue 写 Closes #编号 · What and why; link issues with Closes #number -->

## 怎么验证的 · How it was verified

- [ ] `node tools/build.mjs --check`
- [ ] `cd host && cargo test`
- [ ] 相关的端到端测试 · Related end-to-end tests: <!-- 例如 · e.g. tests/e2e/test_f4.py -->
- [ ] 界面改动已附截图 · Screenshots attached for UI changes

## 检查项 · Checklist

- [ ] 除用户明确的编辑操作外，不修改文档原文 · No change to document text except explicit user edits
- [ ] 改了数据格式或 MCP 工具时，已同步更新 `contracts/` · `contracts/` updated if a data format or MCP tool changed
- [ ] 没有提交调试脚本、日志、截图等一次性文件，没有修改 `VERSION` · No one-off files committed and `VERSION` unchanged
