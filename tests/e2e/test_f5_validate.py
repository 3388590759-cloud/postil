"""F5-11/12、F2-12：使用交付的 exe 验证冷启动、MCP、体检和源码写回。"""
import argparse
import json
import subprocess
from pathlib import Path

import test_f5_mcp as mcp
from driver import CREATE_NO_WINDOW, Postil, wait_for


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    app = Postil(exe, work / "data")
    mcp.DOCS = work
    doc = work / "体检 样例.md"
    old = '  A[输入(x):[值]] --"继续"--> B[完成'
    fixed = '  A["输入(x):[值]"] -->|"继续"| B[完成]'
    body = ("# 体检\r\n\r\n### 三级\n\n[缺文件](no.md) ![图](no.png) [^x]\n\n"
            "错误公式 $\\badCommand{x}$\n\n> ~~~mermaid\r\n> flowchart LR\n> " + old +
            "\r\n> ~~~\n\n~~~mermaid\nunknownType X\n~~~\n")
    raw = b"\xef\xbb\xbf" + body.encode()
    doc.write_bytes(raw)

    def command(*args):
        return subprocess.run([exe, "validate", *map(str, args)], env=app.env(), cwd=work,
                              capture_output=True, timeout=75, creationflags=CREATE_NO_WINDOW)

    def report(file, code):
        result = command(file, "--json")
        assert result.returncode == code, (result.returncode, result.stderr, result.stdout)
        return json.loads(result.stdout)

    clean = work / "clean.md"
    clean.write_text("# 标题\n\n$E=mc^2$\n\n```mermaid\nflowchart LR\n A[(数据库)]-->B[[子程序]]\n```\n", encoding="utf-8")
    assert report(clean, 0)["issues"] == []
    warn = work / "warn.md"
    warn.write_text("# A\n### C\n", encoding="utf-8")
    assert report(warn, 0)["summary"] == {"errors": 0, "warnings": 1}
    structure = work / "结构.md"
    structure.write_text("标题\n====\n\n#### 跳级\n\n    [代码](missing.md)\n\n"
                         "> ~~~md\n> ![代码](missing.png) [^ghost]\n> ~~~\n\n"
                         "> [!NOTE]\n> 第一行\n> 中文 $\\badMacro{}$\n\n"
                         "~~~math\nx+\n\\badMacro{}\n~~~\n", encoding="utf-8")
    assert [(i["type"], i["line"]) for i in report(structure, 1)["issues"]] == [
        ("heading-skip", 4), ("katex", 14), ("katex", 18)]
    assert command().returncode == command(work / "missing.md").returncode == 2
    human = command(doc)
    assert human.returncode == 1 and "建议修复" in human.stdout.decode()
    expected = report(doc, 1)
    issues = expected["issues"]
    expected_types = {"mermaid", "katex", "missing-image", "broken-link", "undefined-footnote", "heading-skip"}
    assert {i["type"] for i in issues} == expected_types and expected["rendererChecked"], expected
    diagrams = [i for i in issues if i["type"] == "mermaid"]
    assert [(i["line"], i["autoFixable"]) for i in diagrams] == [(11, True), (15, False)], diagrams
    assert fixed in diagrams[0]["fixSuggestion"]
    assert doc.read_bytes() == raw
    print("PASS CLI 冷启动、六类诊断、行号、文本/JSON 与退出码", flush=True)

    def check_mcp():
        with mcp.McpClient(exe, app.env(), client_name="codex") as client:
            ok, result = client.call_tool("validate_document", {"path": str(doc)}, timeout=75)
            assert ok and result == expected, (result, expected)

    check_mcp()
    assert not (app.data_dir / "session.json").exists()
    print("PASS 未启动阅读器的 MCP 与 CLI 完整报告一致", flush=True)
    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        page.evaluate("() => window.__postil.drawAllDiagrams()")
        check_mcp()
        print("PASS 运行中 MCP 与冷启动报告一致", flush=True)
        page.click("#menu-btn")
        page.get_by_text("文档体检…", exact=True).click()
        rows = page.locator(".health-item")
        wait_for(lambda: rows.count() == len(issues))
        for i, item in enumerate(issues):
            assert rows.nth(i).locator("pre").first.text_content() == item["message"]
            assert f'第 {item["line"]} 行' in rows.nth(i).locator("button").text_content()
        rows.last.locator("button").click()
        wait_for(lambda: Postil.active(page)["srcCursor"] == 14 and Postil.active(page)["mode"] == "source")
        page.evaluate("() => window.__postil.setMode('read')")
        print("PASS 体检面板逐项一致、点击跳到源码", flush=True)

        badge = page.get_by_role("button", name="已自动修复 · 查看差异")
        badge.click()
        assert old in page.locator(".repair-old").text_content() and fixed in page.locator(".repair-new").text_content()
        page.click(".dlg-btn[data-id=cancel]")
        assert doc.read_bytes() == raw
        page.evaluate("() => window.__postil.useTextClipboard({writeText: async text => {window.copied = text}})")
        page.get_by_role("button", name="复制错误给 AI").click()
        assert "第 15 行" in page.evaluate("() => window.copied") and "unknownType X" in page.evaluate("() => window.copied")
        page.get_by_role("button", name="定位源码", exact=True).click()
        wait_for(lambda: Postil.active(page)["srcCursor"] == 14)
        page.evaluate("() => window.__postil.setMode('read')")
        badge.click()
        page.click(".dlg-btn[data-id=apply]")
        wait_for(lambda: doc.read_bytes() == raw.replace(old.encode(), fixed.encode()), what="保留 BOM、引用前缀与混合换行")
        wait_for(lambda: badge.count() == 0)
        print("PASS 预览与取消只读、复制错误、精准写回及保存后重绘", flush=True)

        standalone = work / "单图.mmd"
        standalone.write_bytes(("flowchart LR\r\n" + old).encode("gbk"))
        app.send(str(standalone))
        Postil.wait_loaded(page, standalone.name)
        badge.click()
        page.click(".dlg-btn[data-id=apply]")
        wait_for(lambda: standalone.read_bytes() == ("flowchart LR\r\n" + fixed).encode("gbk"))
        assert report(standalone, 0)["valid"]
        print("PASS 独立 .mmd 保留 GBK、CRLF 和无末尾换行", flush=True)

        draft = work / "草稿.md"
        draft.write_bytes(raw)
        app.send(str(draft))
        Postil.wait_loaded(page, draft.name)
        append = """async text => {const v=window.__postil.mgr.active().view, ed=await v.ensureEditor();
                    ed.applyChange(ed.doc.length, ed.doc.length, text);}"""
        page.evaluate(append, "\n草稿 A\n")
        badge.click()
        page.evaluate(append, "\n草稿 B\n")
        page.click(".dlg-btn[data-id=apply]")
        assert draft.read_bytes() == raw
        assert old in page.evaluate("() => window.__postil.mgr.active().view.text()")
        badge.click()
        page.click(".dlg-btn[data-id=apply]")
        wait_for(lambda: fixed in page.evaluate("() => window.__postil.mgr.active().view.text()"))
        assert draft.read_bytes() == raw and Postil.active(page)["dirty"]
        assert "草稿 B" in page.evaluate("() => window.__postil.mgr.active().view.text()")
        page.click("#menu-btn")
        page.get_by_text("文档体检…", exact=True).click()
        wait_for(lambda: rows.count() == len(issues) - 1)
        assert fixed not in page.locator(".health-list").text_content()
        page.click(".dlg-btn[data-id=close]")
        page.evaluate("() => window.__postil.mgr.active().view.editor.undo()")
        current = page.evaluate("() => window.__postil.mgr.active().view.text()")
        assert old in current and fixed not in current and "草稿 B" in current
        print("PASS 过期差异拒绝应用、修复保留未保存草稿、体检读取草稿", flush=True)

        twin = work / "重复图.md"
        block = "~~~mermaid\nflowchart LR\n" + old + "\n~~~\n"
        twin.write_bytes((block + "\n" + block).encode())
        app.send(str(twin))
        Postil.wait_loaded(page, twin.name)
        page.evaluate("() => window.__postil.drawAllDiagrams()")
        target = work / "重复图.html"
        assert page.evaluate("p => window.__postil.exportHtml(p)", str(target))
        html = target.read_text(encoding="utf-8")
        assert html.count("<svg") >= 2 and "已自动修复 · 查看差异" not in html
        badge.nth(1).click()
        page.click(".dlg-btn[data-id=apply]")
        wait_for(lambda: twin.read_bytes() == (block + "\n" + block.replace(old, fixed)).encode())
        print("PASS 相同图块仅写回选中的一张，离线 HTML 保留图形", flush=True)
        readonly = work / "只读.mdx"
        readonly.write_bytes(raw)
        app.send(str(readonly))
        Postil.wait_loaded(page, readonly.name)
        badge.click()
        assert page.locator(".dlg-btn[data-id=apply]").is_disabled()
        page.click(".dlg-btn[data-id=cancel]")
        assert readonly.read_bytes() == raw
        print("PASS 只读 MDX 可看差异、不能写回", flush=True)
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--work", required=True, type=Path)
    args = parser.parse_args()
    run(args.exe.resolve(), args.work.resolve())
