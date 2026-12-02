"""V0.7.2 审查九项回归。通过真实 CLI、MCP 和 WebView 操作传入的便携版 EXE。"""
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

    def doc(name, text):
        path = work / name
        path.write_bytes(text.encode("utf-8"))
        return path

    def command(*args):
        return subprocess.run([exe, *args], cwd=work, env=app.env(), capture_output=True,
                              timeout=75, creationflags=CREATE_NO_WINDOW)

    def cli(path, code):
        proc = command("validate", path, "--json")
        assert proc.returncode == code, (proc.returncode, proc.stdout, proc.stderr)
        return json.loads(proc.stdout)

    def locations(report):
        return [(i["type"], i["line"]) for i in report["issues"]]

    def passed(n, note):
        print(f"PASS {n:02} {note}", flush=True)

    original = 'flowchart LR\n  A[Start -.-> B[Finish]\n  C["literal -.-> text"]\n'
    correct = original.replace("Start -.", "Start] -.")
    flow = doc("虚线.mmd", original)
    try:
        app.launch(str(flow))
        page = next(iter(app.windows(1).values()))

        def open_doc(path):
            app.send(str(path))
            Postil.wait_loaded(page, path.name)
            page.evaluate("() => window.__postil.drawAllDiagrams()")

        def health():
            page.click("#menu-btn")
            page.get_by_text("文档体检…", exact=True).click()
            panel = page.locator(".health-list")
            wait_for(lambda: "正在校验" not in panel.inner_text(), timeout=30)
            assert "无法完成" not in panel.inner_text(), panel.inner_text()
            return panel

        def close():
            page.click(".dlg-btn[data-id=close]")

        def apply():
            page.click(".dlg-btn[data-id=apply]")

        badge = page.get_by_role("button", name="已自动修复 · 查看差异")
        open_doc(flow)
        suggestion = cli(flow, 1)["issues"][0]
        assert suggestion["autoFixable"] and suggestion["fixSuggestion"] == correct, suggestion
        def topology():
            return page.evaluate("""() => {
                const svg = window.__postil.mgr.active().view.content.querySelector('svg');
                const edge = svg?.querySelector('.flowchart-link');
                return [svg?.querySelectorAll('.node').length, svg?.querySelectorAll('.flowchart-link').length,
                    edge?.classList.contains('edge-pattern-dotted') || !!edge?.style.strokeDasharray];
            }""")
        # 第三个节点验证合法标签中的虚线文字逐字保留。
        assert topology() == [3, 1, True], topology()
        badge.click()
        apply()
        wait_for(lambda: flow.read_bytes() == correct.encode())
        assert not cli(flow, 0)["issues"]
        simple = doc("双节点.mmd", "flowchart LR\nA[Start -.-> B[Finish]")
        open_doc(simple)
        assert topology() == [2, 1, True], topology()
        for edge in ("---", "==>"):
            other = doc("其他连线.mmd", f"flowchart LR\nA[Start {edge} B[Finish]")
            assert cli(other, 1)["issues"][0]["fixSuggestion"] == f"flowchart LR\nA[Start] {edge} B[Finish]"
        ambiguous = doc("带标识的连线.mmd", "flowchart LR\nA[Start e1@--> B[Finish]")
        assert not cli(ambiguous, 1)["issues"][0]["autoFixable"]
        passed(1, "虚线、目标节点和字面标签保留；写回与正确对照逐字一致")

        def three(path, code):
            report = cli(path, code)
            with mcp.McpClient(exe, app.env(), client_name="codex") as client:
                ok, other = client.call_tool("validate_document", {"path": str(path)}, timeout=75)
                assert ok and report == other, (report, other)
            open_doc(path)
            panel = health()
            rows = panel.locator(".health-item")
            assert rows.count() == len(report["issues"]), panel.inner_text()
            for row, issue in zip(rows.all(), report["issues"]):
                assert row.locator("pre").first.text_content() == issue["message"]
                assert f"第 {issue['line']} 行" in row.locator("button").inner_text()
            close()
            return report

        gantt = "~~~mermaid\ngantt\n    dateFormat YYYY-MM-DD\n    section Plan\n    Design :a1, DATE, 3d\n~~~\n"
        bad = doc("坏日期.md", gantt.replace("DATE", "not-a-date"))
        good = doc("好日期.md", gantt.replace("DATE", "2026-11-30"))
        res = three(bad, 1)
        assert locations(res) == [("mermaid", 5)] and "not-a-date" in res["issues"][0]["message"], res
        assert not three(good, 0)["issues"]
        assert page.evaluate("() => !!window.__postil.mgr.active().view.content.querySelector('.mermaid-svg svg')")
        passed(2, "甘特图坏日期三端报同一个绘图错误，好日期三端通过")

        for start, body, end, kind in [("~~~js", "[code](fake.md)", "~~~", "syntax"),
                                        ("$$", "x + 1", "$$", "katex")]:
            block = f"# Doc\n\n- {start}\n  {body}\n  {end}\n"
            assert not cli(doc("列表.md", block), 0)["issues"]
            missing = doc("含坏链.md", block + "\n[missing](absent.md)\n")
            assert locations(cli(missing, 1)) == [("broken-link", 7)]
            incomplete = doc("未闭合.md", f"# Doc\n\n- {start}\n  {body}")
            assert locations(cli(incomplete, 1)) == [(kind, 3)]
        passed(3, "列表内两类合法区块通过，保留后续坏链与真正未闭合起始行")

        tex = r"$\begin{align}a &= b\end{align}$"
        assert not three(doc("对齐.md", tex), 0)["issues"]
        wrong = doc("错误公式.md", tex.replace("a &", r"\badMacro &") + "\n\n" + r"普通 $\badMacro{}$" + "\n")
        assert locations(cli(wrong, 1)) == [("katex", 1), ("katex", 3)]
        passed(4, "展示环境通过，错误对齐及普通公式分别报告真实行")

        src = "# Document\r\n\r\n~~~mermaid\r\n\r\nflowchart LR\r\n  A[hello(x)] --> B\r\n~~~\r\n"
        blank = doc("首行空白.md", src)
        assert locations(cli(blank, 1)) == [("mermaid", 6)]
        open_doc(blank)
        badge.click()
        assert page.locator(".repair-line").inner_text() == "第 6 行"
        apply()
        wait_for(lambda: blank.read_bytes() == src.replace("A[hello(x)]", 'A["hello(x)"]').encode())
        passed(5, "差异与体检均在第 6 行，写回保留首行空白、缩进及 CRLF")

        table = doc("表格.md", "# Doc\n\nText\n\n| $\\badHeader$ | Value |\n|---|---|\n| normal | 1 |\n| bad | $\\badCell$ |\n")
        assert locations(cli(table, 1)) == [("katex", 5), ("katex", 8)]
        open_doc(table)
        for i, line in enumerate((5, 8)):
            health().locator(".health-location").nth(i).click()
            wait_for(lambda: Postil.active(page)["srcCursor"] + 1 == line)
            page.evaluate("() => window.__postil.setMode('read')")
        passed(6, "表头与数据行诊断及点击后光标分别为第 5、8 行")

        diagram = "flowchart LR\n  A --> B\n  B[bad(x)] --> D\n"
        for prefix, line in [("", 3), ("%% first\n%% second\n", 5), ("---\ntitle: Test\n---\n", 6)]:
            single = doc("偏移.mmd", prefix + diagram)
            assert locations(cli(single, 1)) == [("mermaid", line)]
            fenced = doc("偏移.md", "# Test\n\n~~~mermaid\n" + prefix + diagram + "~~~\n")
            assert locations(cli(fenced, 1)) == [("mermaid", line + 3)]
        open_doc(fenced)
        health().locator(".health-location").click()
        wait_for(lambda: Postil.active(page)["srcCursor"] + 1 == 9)
        passed(7, "注释、YAML、无前缀分别在独立及围栏图中定位正确")

        headings = 'Multi\nLine\n----\n\nMulti\nLine\n----\n\n<a id="manual"></a>\n'
        target = doc("target.md", headings)
        links = "\n".join(f"[visit]({file}#{frag})" for file in ("", target.name)
                          for frag in ("multiline", "multiline-1", "manual", "line"))
        anchor_doc = doc("锚点.md", headings + "\n" + links + "\n")
        report = three(anchor_doc, 0)
        assert locations(report) == [("broken-link", 14), ("broken-link", 18)], report
        assert all("#line" in issue["message"] for issue in report["issues"])
        passed(8, "同页及跨文档的多行标题、重复标题、HTML ID 通过，仅错误末行锚点告警")

        nested = doc("嵌套结构.md", "# 一级\n\n> ### 三级\n\n[![图](missing.png)](missing.md)\n\n"
                     '<a href="missing.html">链接</a>\n\n> [^a]: 注\n\n引用 [^a]\n')
        assert locations(three(nested, 1)) == [
            ("heading-skip", 3), ("broken-link", 5), ("missing-image", 5), ("broken-link", 7)]
        passed(10, "引用标题、嵌套图片、HTML 坏链和引用内脚注在三个入口一致")

        offsets = doc("源码行.md", "# Main\n\n中文起始\n下一行 <img src='bad.png'> 和 <a href='bad.md'>说明</a>\n\n"
                      "Text before `one\ncode` [bad](code.md) ![bad](code.png)\n\n普通引用[^n]。\n\n"
                      "[^n]: [普通](normal.md)\n\n行内脚注^[one [missing](inline.md)]。\n\n<!-- note\n--> [tail](tail.md)\n")
        report = three(offsets, 1)
        expected = [4, 4, 7, 7, 11, 13, 16]
        assert [i["line"] for i in report["issues"]] == expected, report
        for index in (0, 2, 5):
            health().locator(".health-location").nth(index).click()
            wait_for(lambda: Postil.active(page)["srcCursor"] + 1 == expected[index])
            page.evaluate("() => __postil.setMode('read')")
        passed(11, "中文软换行、跨行代码、行内脚注及对照坏链三端行号和面板跳转")

        (work / "validate").mkdir(exist_ok=True)
        assert not cli(good, 0)["issues"]
        assert locations(cli(bad, 1)) == [("mermaid", 5)]
        assert command("validate").returncode == 0
        wait_for(lambda: any(p.evaluate("() => window.__postil.mgr.workspace") == str(work / "validate")
                             for p in app.pages()), timeout=15)
        passed(9, "同名目录存在时正常输出 JSON 和退出码，单独传目录仍打开工作区")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    run(args.exe.resolve(), args.work.resolve())
