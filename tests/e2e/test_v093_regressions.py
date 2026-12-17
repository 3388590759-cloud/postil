"""V0.9.3 模拟使用问题 01–09。只使用独立样文和应用内输入。"""
import argparse
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pymupdf
from lxml import html

import test_f5_mcp as mcp
from driver import CREATE_NO_WINDOW, Postil, wait_for


def check_links(target, references):
    if target.suffix == ".pdf":
        with pymupdf.open(target) as pdf:
            assert not pdf.is_repaired and pdf.get_toc()
            links = [item for page in pdf for item in page.get_links()]
            assert any(link.get("page") == 0 for link in links), links
            hrefs = [link.get("uri") or link.get("file") for link in links]
    else:
        hrefs = html.fromstring(target.read_text("utf-8")).xpath("//article//a/@href")
        assert "#section" in hrefs
    assert "https://example.org/docs" in hrefs
    local = [urlsplit(h) for h in hrefs if h and not h.startswith(("#", "https:"))]
    assert len(local) == len(references), hrefs
    for link, (doc, query) in zip(local, references):
        assert not link.scheme and not link.netloc and link.query == query, hrefs
        assert unquote(link.fragment) == "核对"
        path = Path(unquote(link.path))
        assert not path.is_absolute() and (target.parent / path).samefile(doc), hrefs


def run(exe, work):
    app = Postil(exe, work / "data")
    (app.data_dir / "settings.json").write_text('{"general":{"language":"zh-CN","updateCheck":"off"}}', "utf8")
    folder = work / "材料"
    folder.mkdir()
    mcp.DOCS = folder

    def doc(name, text):
        path = folder / name
        path.write_bytes(text.encode())
        return path

    def cli(*args):
        env = app.env()
        env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
        return subprocess.run([exe, *args], cwd=folder, env=env, capture_output=True,
                              creationflags=CREATE_NO_WINDOW, timeout=75)

    note = doc("说明.md", "# 附件\n\n## 核对\n\n内容\n")
    special = doc("图纸 #1%.md", note.read_text("utf8"))
    index = doc("总览.md", "# Section\n\n[普通](说明.md#核对)\n\n[[说明#核对|双链]]\n\n"
                "[参数](图纸%20%231%25.md?v=2#核对)\n\n[本页](#section)\n\n[网页](https://example.org/docs)\n")
    original = index.read_bytes()
    refs = [(note, ""), (note, ""), (special, "v=2")]
    out = folder / "导出"
    out.mkdir()
    try:
        app.launch(str(index))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, index.name)
        page.evaluate("()=>__postil.mgr.active().view.wikiReady")

        def opened(path):
            assert app.send(str(path))[0] == 0
            Postil.wait_loaded(page, path.name)

        def hrefs():
            return page.locator(".doc.active .content a").evaluate_all("a=>a.map(n=>n.getAttribute('href'))")

        before = hrefs()
        assert page.evaluate("p=>__postil.exportHtml(p)", str(index)) is None
        assert "不能覆盖" in page.locator("#toast").inner_text()
        assert cli("export", index, "--to", "html", "--output", index).returncode == 2
        assert index.read_bytes() == original
        print("PASS 01 HTML 同路径写入被拒绝，原文不变")

        for fmt, method in [("pdf", "exportPdf"), ("html", "exportHtml")]:
            gui, terminal = (out / (name + "." + fmt) for name in ("桌面", "命令行"))
            assert page.evaluate("([method,path])=>__postil[method](path)", [method, str(gui)])
            assert hrefs() == before
            result = cli("export", index, "--to", fmt, "--output", terminal)
            assert result.returncode == 0, result.stderr
            for target in (gui, terminal):
                check_links(target, refs)
        moved = work / "模拟交付"
        shutil.copytree(folder, moved)
        for target in (moved / out.name).iterdir():
            check_links(target, [(moved / path.name, query) for path, query in refs])
        assert index.read_bytes() == original
        print("PASS 02、03 PDF 与 HTML 另存子目录、整体搬迁、双链、锚点和外链")

        assert not json.loads(cli("validate", index, "--json").stdout)["issues"]
        page.locator(".doc.active .content").get_by_role("link", name="参数", exact=True).click()
        Postil.wait_loaded(page, special.name)
        wait_for(lambda: page.locator(".doc.active h2.postil-flash").count())
        print("PASS 05 查询参数、空格、井号、百分号与中文标题")

        with mcp.McpClient(exe, app.env(), client_name="codex") as client:
            def verify(path, expected):
                opened(path)
                report = cli("validate", path, "--json")
                result = json.loads(report.stdout)
                assert report.returncode == int(not result["valid"])
                assert [(i["type"], i["line"]) for i in result["issues"]] == expected, result
                ok, other = client.call_tool("validate_document", {"path": str(path)}, timeout=60)
                assert ok and other == result, other
                page.click("#menu-btn")
                page.get_by_text("文档体检…", exact=True).click()
                panel = page.locator(".health-list")
                wait_for(lambda: "正在校验" not in panel.inner_text(), timeout=30)
                assert panel.locator(".health-item pre").all_text_contents() == [i["message"] for i in result["issues"]]
                if not expected:
                    assert "校验通过" in panel.inner_text()
                page.click('.dlg-btn[data-id="close"]')

            verify(doc("错误.yaml", "foo: [\n"), [("syntax", 2)])
            verify(doc("重复.yml", "k: 1\nk: 2\n"), [("syntax", 2)])
            verify(doc("合法.yml", "k: 1\n---\nk: []\n"), [])
            print("PASS 04 YAML 三端语法、行号和多文档")
            literal = "<pre>\n$$\n[^sample]\n</pre>\n\n<PRE class='test'><code>\n~~~text\n</code></PRE>\n\n"
            verify(doc("示例.md", literal + r"展示 \[^literal]"), [])
            verify(doc("实际问题.md", literal + "真实引用[^missing]\n\n$$\nx"), [("undefined-footnote", 10), ("katex", 12)])
            print("PASS 06、07 预格式化示例和转义不误报，真实问题行号保留")

        opened(doc("检索.md", "# 检索\n\n甲<br>乙\n\n丙![图](missing.png)丁\n\n**核对**[结果](说明.md)\n"))
        page.keyboard.press("Control+f")
        field = page.locator("#find-input")
        for query, count in [("甲乙", 0), ("丙丁", 0), ("乙", 1), ("核对结果", 1)]:
            field.fill(query)
            field.press("Enter")
            state = page.evaluate("()=>__postil.find()")
            assert state["count"] == count and (not count or state["current"] == query), state
        field.press("Escape")
        print("PASS 08 换行和图片分界，粗体和链接可连续查找")

        for i in range(8):
            opened(doc(f"窗口{i}.md", f"# 报告 {i}\n"))
        for width in (747, 537):
            page.set_viewport_size({"width": width, "height": 480})
            page.wait_for_function("""w=>{
                const box=document.querySelector('#tabs').getBoundingClientRect();
                const tab=document.querySelector('#tabs .tab.active').getBoundingClientRect();
                return innerWidth===w && tab.left>=box.left-1 && tab.right<=box.right+1;
            }""", arg=width)
            assert Postil.active(page)["path"].endswith("窗口7.md")
        print("PASS 09 窗口连续缩窄后活动标签完整可见")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    args.work.mkdir(parents=True, exist_ok=True)
    run(args.exe.resolve(), Path(tempfile.mkdtemp(dir=args.work.resolve(), prefix="v093-")))
