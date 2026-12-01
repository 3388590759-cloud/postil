"""V0.7.10 九项发布包回归。--old-exe 为 V0.7.9 便携程序。"""
import argparse
import base64
import subprocess
import threading
import xml.etree.ElementTree as ET
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from driver import CREATE_NO_WINDOW, Postil, wait_for
from test_f4 import read_side, select_text, submit


def fence(kind, source):
    return f"~~~{kind}\n{source}\n~~~\n\n"


def uml(label):
    return f"@startuml\nAlice -> Bob: {label}\n@enduml"


def start(app, path):
    app.launch(str(path))
    page = next(iter(app.windows(1).values()))
    Postil.wait_loaded(page, path.name)
    return page


def upgrade(old_exe, exe, work):
    path = work / "升级.md"
    original = ("# Review\n\n" + fence("dot", "digraph { A -> ValveStatus }")
                + fence("dot", "digraph { RelayUnit -> RelayUnit }")
                + fence("dot", "digraph { SameText }") + "digraph { SameText }\n\n"
                + "正文保留 ValveStatus 和 RelayUnit。普通建议可以应用。\n")
    path.write_text(original, encoding="utf8")
    old = Postil(old_exe, work / "upgrade-data")
    ids = []
    try:
        page = start(old, path)
        for text, replacement, occurrence in [("ValveStatus", "PumpStatus", 0), ("RelayUnit", "Switched", 0),
                                               ("普通建议", "常规建议", 0), ("SameText", "Changed", 1)]:
            select_text(page, text, nth=occurrence)
            page.keyboard.press("Control+Alt+m")
            ids.append(submit(page, kind="suggestion", replace=replacement))
    finally:
        old.kill()

    app = Postil(exe, work / "upgrade-data")
    try:
        page = start(app, path)
        cm = "window.__postil.cm()"
        wait_for(lambda: page.evaluate(f"()=>{cm}.list.length") == 4)
        apply = lambda key: page.evaluate(f"id=>{cm}.applySuggestion(id)", key)
        status = lambda key: page.evaluate(f"id=>{cm}.byId(id).status", key)
        card = page.locator(f".doc.active .rail .cmt-card[data-id='{ids[0]}']")
        card.locator("[data-act='apply']").click()
        wait_for(lambda: status(ids[0]) == "resolved")
        assert not apply(ids[1]) and status(ids[1]) == "open"
        assert apply(ids[2]) and status(ids[2]) == "resolved"
        assert not apply(ids[3]) and status(ids[3]) == "open"
        page.evaluate("()=>window.__postil.mgr.active().view.save()")
        assert path.read_text(encoding="utf8") == original.replace("ValveStatus", "PumpStatus", 1).replace("普通建议", "常规建议")
        stored = {c["id"]: c["status"] for c in read_side(str(path))["comments"]}
        assert [stored[key] for key in ids] == ["resolved", "open", "resolved", "open"]
        print("PASS 01 跨版本真实建议、同名正文、歧义保留与普通写回")
    finally:
        app.kill()


def run(exe, old_exe, jar, work):
    work.mkdir(parents=True, exist_ok=True)
    upgrade(old_exe, exe, work)
    calls = []
    released = threading.Event()
    recovering = {"ready": False}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            alphabet = bytes.maketrans(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_",
                                       b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
            encoded = self.path.rsplit("/", 1)[1].encode().translate(alphabet)
            source = zlib.decompress(base64.b64decode(encoded), -15).decode().strip()
            calls.append((self.path.split("/")[1], source))
            if source == uml("Wait"):
                released.wait(16)
            if "Temporary" in source and not recovering["ready"]:
                self.send_error(503)
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><text y="18">OK</text></svg>')

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    app = Postil(exe, work / "data")

    def document(name, text):
        path = work / (name + ".md")
        path.write_text(text, encoding="utf8")
        return path

    try:
        scoped = document("章节", "## First\n\nOnly this sentence.\n\n" + "正文。\n\n" * 110 +
                          fence("plantuml", uml("Inside")) + "## Appendix\n\n" + "附录。\n\n" * 110 +
                          fence("plantuml", uml("Outside")))
        page = start(app, scoped)
        article = page.locator(".doc.active .content")

        def open_doc(path):
            app.send(str(path))
            Postil.wait_loaded(page, path.name)

        def server_mode(prefix):
            url = f"http://127.0.0.1:{server.server_port}/{prefix}"
            page.locator("#menu-btn").click()
            page.get_by_role("menuitem", name="PlantUML 渲染…").click()
            page.locator('.dlg-plantuml-mode [data-id="server"]').click()
            page.locator(".dlg-plantuml-target input").fill(url)
            page.locator('.dlg-plantuml-target [data-id="ok"]').click()
            page.locator('.dlg-plantuml-consent [data-id="enable"]').click()
            wait_for(lambda: page.evaluate("()=>window.__postil.settings().plantuml.approvedServer") == url)

        def draw():
            page.evaluate("()=>window.__postil.drawAllDiagrams()")

        def svg(block):
            uri = block.locator(":scope > .mermaid-svg > svg > image").get_attribute("href")
            return ET.fromstring(unquote(uri.split(",", 1)[1]))

        def export(name):
            path = work / (name + ".html")
            assert page.evaluate("p=>window.__postil.exportHtml(p)", str(path))
            return path.read_text(encoding="utf8")

        server_mode("first")
        page.evaluate("()=>window.__postil.useExportClipboard(()=>{})")
        select_text(page, "Only this sentence.")
        rich = page.evaluate("()=>window.__postil.exportRich()")
        assert rich["text"] == "Only this sentence." and not calls, calls
        page.evaluate("()=>getSelection().removeAllRanges()")
        section = page.evaluate("p=>window.__postil.exportLongImage({scope:'section',dest:'file',path:p})", str(work / "First.png"))
        assert section["section"] == "First" and calls == [("first", uml("Inside"))], calls
        assert export("全文").count("data:image/svg+xml;charset=utf-8,") == 2
        assert calls.count(("first", uml("Outside"))) == 1
        print("PASS 02 选区、当前章节和全文分别只发送所需图表")

        graphics = document("离线", "# Graphics\n\n" + fence("dot", 'digraph { node [style=filled]; ValveStatus -> B; B [fillcolor="red",fontcolor="blue"]; }') +
                            fence("markmap", "# Main\n## Fold <!-- markmap: fold -->\n- HiddenChild\n## Open\n- VisibleChild") +
                            "正文 ValveStatus。\n")
        open_doc(graphics)
        for scheme in ("dark", "light"):
            page.evaluate("s=>window.__postil.setSettings({appearance:{scheme:s}})", scheme)
            draw()
            groups = {g.findtext("{*}title"): g for g in svg(article.locator('[data-chart="dot"]')).findall(".//{*}g[@class='node']")}
            colors = lambda g: [g.find("{*}ellipse").get("fill"), g.find("{*}text").get("fill")]
            fill, ink = colors(groups["ValveStatus"])
            assert fill != ink and colors(groups["B"]) == ["red", "blue"], (fill, ink, colors(groups["B"]))
            labels = "".join(svg(article.locator('[data-chart="markmap"]')).itertext())
            assert "VisibleChild" in labels and "HiddenChild" not in labels
        print("PASS 03 Graphviz 默认填色与作者指定颜色")
        print("PASS 09 Markmap 明暗模式折叠与相邻分支")
        page.keyboard.press("Control+f")
        field = page.locator("#find-input")
        field.fill("ValveStatus")
        field.press("Enter")
        state = lambda: page.evaluate("()=>window.__postil.find()")
        assert state()["count"] == 2
        for _ in range(2):
            if article.locator(".chart-find-current").count():
                break
            field.press("F3")
        assert article.locator(".chart-find-current").count() and state()["current"] == "ValveStatus"
        field.fill("digraph")
        field.press("Enter")
        assert state()["count"] == 0
        field.press("Escape")
        print("PASS 06 查找图中文字、定位与排除指令")

        pages = uml("PAGEONE").replace("@enduml", "newpage\nAlice -> Bob: PAGETWO\n@enduml")
        native = work / "pages.puml"
        native.write_text(pages, encoding="utf8")
        subprocess.run(["java", "-DPLANTUML_SECURITY_PROFILE=SANDBOX", "-jar", str(jar), "-charset", "UTF-8",
                        "-tsvg", str(native)], check=True, timeout=30, creationflags=CREATE_NO_WINDOW)
        assert "PAGEONE" in native.with_suffix(".svg").read_text(encoding="utf8")
        assert "PAGETWO" in (work / "pages_001.svg").read_text(encoding="utf8")
        page.locator("#menu-btn").click()
        page.get_by_role("menuitem", name="PlantUML 渲染…").click()
        page.locator('.dlg-plantuml-mode [data-id="local"]').click()
        page.locator(".dlg-plantuml-target input").fill(str(jar))
        page.locator('.dlg-plantuml-target [data-id="ok"]').click()
        wait_for(lambda: page.evaluate("()=>window.__postil.settings().plantuml.mode") == "local")
        open_doc(document("分页", fence("plantuml", pages)))
        draw()
        assert "完整源码" in article.inner_text() and "PAGETWO" in article.inner_text()
        html = export("分页")
        assert "PAGETWO" in html and "PAGEONE" in html and "完整源码" in html
        browser = app.pw.chromium.launch(channel="msedge", headless=True)
        try:
            offline = browser.new_page()
            offline.goto((work / "分页.html").as_uri())
            assert offline.locator(".chart-fallback pre").inner_text() == pages
        finally:
            browser.close()
        assert ("first", pages) not in calls
        print("PASS 04 分页提示与完整源码导出")

        server_mode("first")
        open_doc(document("慢服务", fence("plantuml", uml("Wait"))))
        wait_for(lambda: ("first", uml("Wait")) in calls)
        open_doc(document("另一标签", fence("dot", "digraph { Cat -> Dog }")))
        wait_for(lambda: article.locator('[data-chart="dot"] svg image').count(), timeout=6)
        released.set()
        print("PASS 05 远程等待期间另一标签完成离线图")

        note = document("图表笔记", fence("plantuml", uml("Temporary")))
        info = document("说明笔记", "第一条说明")
        open_doc(document("嵌入", "![[图表笔记]]\n\n![[说明笔记]]"))
        page.evaluate("()=>window.__postil.mgr.active().view.wikiReady")
        draw()
        button = article.get_by_role("button", name="重新绘制")
        assert button.is_visible()
        recovering["ready"] = True
        button.click()
        wait_for(lambda: article.locator("[data-chart] svg image").count())
        recovering["ready"] = False
        note.write_text(fence("plantuml", uml("Temporary2")), encoding="utf8")
        wait_for(lambda: button.is_visible())
        recovering["ready"] = True
        before = len(calls)
        assert "data:image/svg+xml;charset=utf-8," in export("恢复")
        assert len(calls) == before + 1 and "503" not in article.inner_text()
        print("PASS 07 嵌入重试和导出期间自动恢复")
        before = len(calls)
        info.write_text("另一份说明已更新", encoding="utf8")
        wait_for(lambda: "另一份说明已更新" in article.inner_text())
        draw()
        assert len(calls) == before
        server_mode("second")
        draw()
        assert calls.count(("second", uml("Temporary2"))) == 1
        print("PASS 08 嵌入重建复用、源码和授权目标变更")
    finally:
        released.set()
        app.kill()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for flag in ("--exe", "--old-exe", "--jar", "--work"):
        parser.add_argument(flag, type=Path, required=True)
    args = parser.parse_args()
    run(args.exe.resolve(), args.old_exe.resolve(), args.jar.resolve(), args.work.resolve())
