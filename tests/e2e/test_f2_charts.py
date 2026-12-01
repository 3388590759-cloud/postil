"""F2-10 / F2-11 Windows desktop acceptance. --jar also runs real Java and PicoWeb."""
import argparse
import base64
import io
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import urllib.request
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from PIL import Image
from driver import CREATE_NO_WINDOW, ROOT, Postil, free_port, wait_for


def run(exe, work, jar):
    work.mkdir(parents=True, exist_ok=True)
    uml = "@startuml\nAlice -> Bob : 上海巡检\n@enduml\n"
    requests = []
    pico = None
    if jar:
        port = free_port()
        pico = subprocess.Popen(["java", "-jar", str(jar), f"-picoweb:{port}:127.0.0.1"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW)

    class Server(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            if self.path.startswith("/review/svg/"):
                if pico:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/svg/" + self.path.rsplit("/", 1)[1], timeout=15) as res:
                        body = res.read()
                else:
                    body = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><text y="20">Alice</text></svg>'
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_error(404)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}/review"
    path = work / "图表验收.md"
    md = ('# 扩展图表\n\n仅全文可见的旁注。\n\n```dot\ndigraph { 北京 -> 上海 }\n```\n\n'
          '```markmap\n# 检测\n## 类别\n- 风压\n- 氧气\n```\n\n'
          '```echarts\n{"xAxis":{"data":["甲","乙"]},"yAxis":{},'
          '"series":[{"type":"bar","data":[4,7]}]}\n```\n\n'
          f'```plantuml\n{uml}```\n\n' + "后续段落。\n\n" * 150 +
          '```dot\ndigraph { A -> B }\n```\n\n```echarts\n{bad json}\n```\n')
    path.write_text(md, encoding="utf-8")
    original = path.read_bytes()
    app = Postil(exe, work / "data")
    try:
        if pico:
            def ready():
                with socket.create_connection(("127.0.0.1", port), timeout=.3):
                    return True
            wait_for(ready, timeout=15, what="PicoWeb 启动")
        app.launch(str(path))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, path.name)
        article = page.locator(".doc.active .content")
        chart = lambda name: article.locator(f'[data-chart="{name}"]').first
        draw = lambda: page.evaluate("() => window.__postil.drawAllDiagrams()")
        options = lambda: page.evaluate("() => window.__postil.settings().plantuml")

        def figure(item):
            image = item.locator(":scope > .mermaid-svg > svg > image")
            assert image.count(), item.inner_text()
            return unquote(image.get_attribute("href").split(",", 1)[1])

        def select(mode, target=None, confirm=False):
            page.locator("#menu-btn").click()
            page.get_by_role("menuitem", name="PlantUML 渲染…").click()
            page.locator(f'.dlg-plantuml-mode [data-id="{mode}"]').click()
            if target is not None:
                page.locator(".dlg-plantuml-target input").fill(str(target))
                page.locator('.dlg-plantuml-target [data-id="ok"]').click()
            if mode == "server":
                dlg = page.locator(".dlg-plantuml-consent")
                assert "会把图表源码发送到该服务器" in dlg.inner_text() and str(target) in dlg.inner_text()
                dlg.locator('[data-id="enable"]' if confirm else '[data-id="cancel"]').click()
            expected = mode if mode != "server" or confirm else "off"
            def applied():
                prefs = options()
                key = {"local": "jar", "server": "server"}.get(expected)
                return prefs["mode"] == expected and (key is None or prefs[key] == str(target))
            wait_for(applied, what="设置回执")
            draw()

        wait_for(lambda: chart("dot").get_attribute("data-rendered"), timeout=30)
        assert not article.locator('[data-chart="dot"]').last.get_attribute("data-rendered")
        draw()
        assert "上海" in figure(chart("dot"))
        assert "风压" in figure(chart("markmap")) and "氧气" in figure(chart("markmap"))
        assert "甲" in figure(chart("echarts")) and "<path" in figure(chart("echarts"))
        for name in ("dot", "markmap", "echarts"):
            img = Image.open(io.BytesIO(chart(name).locator("svg").screenshot())).convert("RGB")
            assert len(img.getcolors(img.width * img.height)) > 8, name
        assert "{bad json}" in article.locator('[data-chart="echarts"]').last.locator(".chart-fallback").inner_text()
        plant = chart("plantuml")
        assert options()["mode"] == "off" and "已关闭" in plant.inner_text() and not requests
        print("PASS 三种离线引擎、中文标签、实际绘制、视口懒加载、错误隔离与默认关闭")

        chart("dot").click(position={"x": 8, "y": 8})
        wait_for(lambda: page.evaluate("() => !!window.__postil.lightbox()"))
        page.keyboard.press("Escape")
        page.evaluate("() => window.__postil.setSettings({appearance:{scheme:'dark'}})")
        draw()
        assert chart("echarts").get_attribute("data-rendered").endswith("|dark")
        assert "甲" in figure(chart("echarts"))
        select("server", base)
        assert not requests
        select("server", base, confirm=True)
        assert "Alice" in figure(plant) and len(requests) == 1, (plant.inner_text(), requests)
        code = requests[0].removeprefix("/review/svg/").encode("ascii")
        table = bytes.maketrans(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_",
                                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
        assert zlib.decompress(base64.b64decode(code.translate(table)), -15).decode() == uml
        print("PASS 大图、明暗切换、取消零请求，确认后仅发送当前图块源码")

        out = work / "离线导出.html"
        page.evaluate("p => window.__postil.exportHtml(p)", str(out))
        html = out.read_text(encoding="utf-8")
        assert html.count("data:image/svg+xml;charset=utf-8,") >= 5 and "{bad json}" in html
        page.evaluate("() => window.__postil.useExportClipboard(() => {})")
        rich = page.evaluate("() => window.__postil.exportRich()")
        images = re.findall(r'data:image/png;base64,([A-Za-z0-9+/=]+)', rich["html"])
        assert len(images) == 5
        for data in images:
            img = Image.open(io.BytesIO(base64.b64decode(data))).convert("RGB")
            assert len(img.getcolors(img.width * img.height)) > 8
        assert len(requests) == 1 and path.read_bytes() == original
        page.evaluate("p => window.__postil.setSettings({plantuml:{server:p}})", base + "-changed")
        draw()
        assert "确认" in plant.inner_text() and len(requests) == 1
        print("PASS 离线 HTML 保留图和错误源码、导出不重发、目标改变须重新确认、原文不变")

        local_jar = (work / "本机 plantuml.jar").resolve()
        select("local", local_jar)
        assert "完整路径" in plant.inner_text() and not plant.locator("svg").count()
        if jar:
            shutil.copyfile(jar, local_jar)
            plant.get_by_text("重新绘制", exact=True).click()
            wait_for(lambda: plant.locator("svg > image").count(), timeout=30, what="补上 JAR 后重新绘制")
            assert "上海巡检" in figure(plant) and "Bob" in figure(plant)
            print("PASS 真实 Java + plantuml.jar 管道及 PicoWeb 服务器")
        select("off")
        assert "已关闭" in plant.inner_text() and len(requests) == 1
        print("PASS 缺少 JAR 提示、切回关闭、全文保持不变")
        assert path.read_bytes() == original
        chart("dot").evaluate("b => window.firstGraph = b.querySelector('svg')")
        updated = md.replace('"甲","乙"', '"新标签","乙"')
        path.write_text(updated, encoding="utf-8")
        wait_for(lambda: "新标签" in chart("echarts").locator(".mermaid-src").text_content(), what="图表源码按修改刷新")
        draw()
        assert "新标签" in figure(chart("echarts"))
        assert chart("dot").evaluate("b => b.querySelector('svg') === window.firstGraph")
        print("PASS 外部修改只刷新变化的图表")
    finally:
        app.kill()
        server.shutdown()
        server.server_close()
        if pico:
            pico.terminate()
            pico.wait(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    parser.add_argument("--jar", type=Path, help="使用已安装的 Java 和该 JAR 验证两种真实渲染方式")
    args = parser.parse_args()
    run(args.exe, args.work or Path(tempfile.mkdtemp(prefix="postil-charts-")), args.jar and args.jar.resolve())
