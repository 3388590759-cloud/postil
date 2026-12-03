"""F10 Windows portable acceptance through real document tabs and WebView2."""
import argparse
import base64
from pathlib import Path
import tempfile
from time import perf_counter
from xml.etree import ElementTree

from driver import ROOT, Postil, wait_for
from test_f8_docx import confirm_native_save


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    files = work / "files"
    files.mkdir()

    def fixture(name, text, encoding="utf-8"):
        path = files / name
        path.write_bytes(text.encode(encoding))
        return path

    mermaid = fixture("流程.mmd", "flowchart LR\nA[开始] --> B[验收]\n")
    dot = fixture("流程.dot", 'digraph { A [label="开始"]; A -> B }\n')
    table = fixture("记录.csv", '编号;名称;金额\r\n1;"第一;行";12.25\r\n2;"两\r\n行 ""内引号""";2.3\r\n', "gb18030")
    tsv = fixture("带BOM.tsv", "编号\t状态\r\n1\t正常\r\n", "utf-16")
    big = fixture("十万行.csv", "编号,设备,数值\n" + "".join(
        f"{i},测量装置-{i:06d}-校验与检测记录,{-i / 7:.5f}\n" for i in range(100000)
    ))
    json = fixture("设备.json", '{"outer":{"a.b":["进行中",90071992547409931]}}\n')
    yaml = fixture("多文档.yaml", "---\nGroup: &G\n  value: 检查完成\n  again: *G\n---\nitem: next\n")
    invalid_json = fixture("错误.json", '{\n  "data": [1,\n    no]\n}\n')
    invalid_yaml = fixture("错误.yaml", "good: 1\nbad: @wrong\nlast: 2\n")
    plain = fixture("说明.txt", "普通文本\r\n第二行\r\n")
    small = fixture("小日志.log", "small-start\n")
    log = files / "百兆.log"
    line = "2026-12-02 INFO 温度记录有效 measurement=0123456789\r\n".encode()
    block = line * 18000
    with log.open("wb") as stream:
        while stream.tell() < 100 * 1024 * 1024:
            stream.write(block)
        stream.write(b"last-entry\r\n")
    markup = fixture("报告.html", """<!doctype html><html><head>
<style>h1 { color: rgb(19, 23, 41); } body { background-image: url('http://127.0.0.1:1/css'); }</style>
<link rel="stylesheet" href="http://127.0.0.1:1/style">
</head><body><h1 onclick="this.textContent='changed'">静态报告</h1>
<script>document.querySelector('h1').textContent = 'ran';</script>
<img src="http://127.0.0.1:1/image">
<iframe src="http://127.0.0.1:1/frame"></iframe>
<a href="http://127.0.0.1:1/nav">链接</a></body></html>""")

    app = Postil(exe, work / "data")
    try:
        app.launch(str(mermaid))
        page = next(iter(app.windows(1).values()))
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        Postil.wait_loaded(page, mermaid.name)
        active = page.locator(".doc.active")

        def open_file(path):
            assert app.send(str(path))[0] == 0
            return Postil.wait_loaded(page, path.name)

        def editor():
            return page.evaluate("() => __postil.editor()")

        def mode(value):
            page.locator(f'#modes [data-mode="{value}"]').click()
            if value != "read":
                wait_for(editor, what="源码编辑器")

        def edit(text):
            page.evaluate("text => __postil.mgr.active().view.editor.replaceText(text)", text)

        def invoke(command, args):
            return page.evaluate("([command, args]) => __TAURI__.core.invoke(command, args)", [command, args])

        # F10-01
        page.evaluate("() => __postil.useExportClipboard(item => { window.f10Export = item; })")
        for path, original, changed in [(mermaid, "开始", "动态节点"), (dot, "开始", "动态标签")]:
            if path != mermaid:
                open_file(path)
            raw = path.read_bytes()
            figure = active.locator(".mermaid-block .mermaid-svg > svg")
            figure.wait_for(timeout=25000)
            figure.click(position={"x": 6, "y": 6})
            lightbox = page.get_by_role("dialog", name="查看大图")
            lightbox.wait_for()
            scale = lightbox.locator(".lb-pct").inner_text()
            lightbox.get_by_role("button", name="放大", exact=True).click()
            assert lightbox.locator(".lb-pct").inner_text() != scale
            close = lightbox.get_by_role("button", name="关闭", exact=True)
            assert "Esc" in close.get_attribute("title")
            close.click()
            for fmt in ("PNG", "SVG"):
                page.evaluate("window.f10Export = null")
                figure.click(button="right")
                page.get_by_role("menuitem", name=f"复制图表为 {fmt}", exact=True).click()
                out = wait_for(lambda: page.evaluate("() => window.f10Export"), what=f"{path.suffix} {fmt}")
                if fmt == "PNG":
                    assert base64.b64decode(out["data"]).startswith(b"\x89PNG\r\n\x1a\n")
                else:
                    assert ElementTree.fromstring(out["data"]).tag.endswith("}svg")
                wait_for(lambda: not page.evaluate("() => __postil.exportState().busy"))
            mode("split")
            edit(raw.decode().replace(original, changed))
            wait_for(lambda: changed in figure.evaluate("""s => s.textContent +
                decodeURIComponent(s.querySelector('image')?.getAttribute('href')?.split(',')[1] || '')"""),
                     what=f"{path.suffix} 实时预览")
            assert path.read_bytes() == raw
        figure.click(button="right")
        page.get_by_role("menuitem", name="图表另存为 SVG…", exact=True).click()
        confirm_native_save(app, "另存为 SVG")
        out = wait_for(lambda: next(iter(files.glob("*.svg")), None), what="保存独立图表 SVG")
        assert ElementTree.parse(out).getroot().tag.endswith("}svg")
        print("PASS F10-01 Mermaid/DOT 预览、灯箱缩放、分屏更新、PNG/SVG 输出和原生另存")

        # F10-02
        table_status = active.locator(".format-table [role=status]")
        cells = active.locator(".f10-grid-body [role=cell]")
        status = open_file(table)
        wait_for(lambda: "2 行 · 分号" in table_status.inner_text())
        assert status["encoding"] in ("GBK", "GB18030") and not status["lossy"], status
        wait_for(lambda: cells.count() == 6)
        assert cells.nth(1).text_content() == "第一;行"
        assert cells.nth(4).text_content().replace("\r\n", "\n") == '两\n行 "内引号"'
        amount = active.locator('.f10-sort[title="金额"]')
        amount.click()
        wait_for(lambda: cells.first.text_content() == "2")
        amount.click()
        wait_for(lambda: cells.first.text_content() == "1")
        active.get_by_role("combobox", name="筛选列").select_option("1")
        active.get_by_role("searchbox", name="筛选表格").fill("内引号")
        wait_for(lambda: "1 / 2" in table_status.inner_text() and cells.count() == 3)
        mode("source")
        assert "第一;行" in editor()["text"]
        status = open_file(tsv)
        wait_for(lambda: cells.count() == 2 and "制表符" in table_status.inner_text())
        assert status["encoding"] == "UTF-16 LE" and status["bom"] and cells.last.text_content() == "正常"
        start = perf_counter()
        open_file(big)
        wait_for(lambda: "100,000 行" in table_status.inner_text() and cells.count() > 0)
        first_ms = (perf_counter() - start) * 1000
        scroller = active.locator(".f10-grid-scroll")
        header = active.locator(".f10-grid-head")
        top = header.bounding_box()["y"]
        start = perf_counter()
        scroller.evaluate("e => { e.scrollTop = e.scrollHeight; }")
        wait_for(lambda: cells.all_text_contents()[-3:-2] == ["99999"])
        scroll_ms = (perf_counter() - start) * 1000
        assert abs(header.bounding_box()["y"] - top) < 1
        assert active.locator(".f10-grid-body [role=row]").count() < 80
        start = perf_counter()
        device = active.locator('.f10-sort[title="设备"]')
        device.click()
        device.click()
        wait_for(lambda: cells.count() > 0 and cells.first.text_content() == "99999")
        sort_ms = (perf_counter() - start) * 1000
        print(f"PASS F10-02 两种编码、引号与多行、分隔符识别、固定表头及 100,000 行虚拟滚动"
              f"（{big.stat().st_size:,} 字节，首批 {first_ms:.0f} ms，滚动至末行 {scroll_ms:.0f} ms，连续两次排序 {sort_ms:.0f} ms）")

        # F10-03
        open_file(json)
        active.locator("summary").filter(has_text="outer").click()
        wait_for(lambda: active.locator(".f10-tree-key").filter(has_text="a.b").count() == 1)
        active.locator("summary").filter(has_text="outer").click()
        assert not active.locator(".f10-tree-key").filter(has_text="a.b").is_visible()
        active.get_by_role("searchbox").fill("90071992547409931")
        match = active.locator(".f10-tree-match")
        wait_for(lambda: match.count() == 1)
        assert "90071992547409931" in match.inner_text()
        page.evaluate("() => Object.defineProperty(navigator.clipboard, 'writeText', "
                      "{configurable:true, value: async x => { window.pathCopied = x; }})")
        match.get_by_role("button", name="复制路径").click()
        assert page.evaluate("window.pathCopied") == '$.outer["a.b"][1]'
        open_file(yaml)
        active.get_by_role("searchbox").fill("检查完成")
        wait_for(lambda: active.locator(".f10-tree-match").count() == 1)
        assert "检查完成" in active.locator(".f10-tree-match").inner_text()
        for path, expected in ((invalid_json, 3), (invalid_yaml, 2)):
            open_file(path)
            active.get_by_role("button", name=f"定位到第 {expected} 行").click()
            wait_for(lambda: editor() and editor()["cursor"]["line"] == expected - 1)
        print("PASS F10-03 JSON/YAML 折叠、搜索、精确数值、路径复制、多文档与错误行定位")

        # F10-04
        assert open_file(plain)["mode"] == "source"
        wait_for(editor)
        active.get_by_role("button", name="只读", exact=True).click()
        active.locator(".cm-content").click()
        page.keyboard.insert_text("不能写入")
        assert editor()["readOnly"] and "不能写入" not in editor()["text"]
        active.get_by_role("button", name="只读", exact=True).click()
        edit("只改这一行\n第二行\n")
        assert page.evaluate("() => __postil.save()")
        assert plain.read_bytes().decode() == "只改这一行\r\n第二行\r\n"
        open_file(small)
        active.get_by_role("button", name="跟随末尾").click()
        with small.open("ab") as stream:
            stream.write(b"small-new\n")
        wait_for(lambda: editor() and "small-new" in editor()["text"] and editor()["cursor"]["line"] == 2)
        active.get_by_role("button", name="跟随末尾").click()
        assert not editor()["readOnly"]

        opened = open_file(log)
        assert opened["mode"] == "source" and opened["size"] >= 100 * 1024 * 1024
        assert active.locator(".f10-text-bar [role=status]").inner_text() != ""
        wait_for(lambda: editor() and "温度记录" in editor()["text"])
        assert editor()["readOnly"] and len(editor()["text"].encode()) < 264 * 1024
        status_note = active.locator(".f10-text-bar [role=status]")
        active.get_by_role("button", name="下一块").click()
        wait_for(lambda: "第 2 /" in status_note.inner_text())
        jump = active.get_by_role("spinbutton", name="块号，回车跳转")
        jump.fill("100")
        jump.press("Enter")
        wait_for(lambda: "第 100 /" in status_note.inner_text())
        page.evaluate("() => { const m = __postil.mgr; return m.close(m.active().id, {record:false}); }")
        open_file(log)
        wait_for(lambda: "第 100 /" in status_note.inner_text(), what="恢复日志块")
        active.get_by_role("button", name="到末尾", exact=True).click()
        wait_for(lambda: "last-entry" in editor()["text"] and "文件末尾" in status_note.inner_text())
        active.get_by_role("button", name="跟随末尾").click()
        with log.open("ab") as stream:
            stream.write("新写入的末行\r\n".encode())
        wait_for(lambda: "新写入的末行" in editor()["text"] and editor()["cursor"]["line"] + 1 == editor()["lines"])
        assert not page.evaluate("() => __postil.save({as:true})")
        log.replace(files / "轮转前.log")
        log.write_bytes(b"rotated\r\n")
        wait_for(lambda: editor()["text"] == "rotated\n" and not status_note.inner_text())
        assert editor()["readOnly"], "小文件恢复正常编辑前仍应继续跟随"
        for encoding in ("utf-8", "utf-16", "gb18030"):
            byte_width = 2 if encoding == "utf-16" else 1
            bom = 2 if encoding == "utf-16" else 0
            # Place a supplementary character across the byte boundary without a nearby newline.
            source = "A" * ((256 * 1024 - bom) // byte_width - 1) + "😀" + "B" * 5000
            boundary = fixture("边界-" + encoding + ".log", source, encoding)
            forced = "GB18030" if encoding == "gb18030" else None
            parts = [invoke("read_log_page", {"path": str(boundary), "encoding": forced, "page": i}) for i in (0, 1)]
            assert parts[0]["end"] == parts[1]["start"] and not any(part["lossy"] for part in parts)
            assert "".join(part["text"] for part in parts) == source, encoding
        print(f"PASS F10-04 TXT 写回保留 CRLF、小日志跟随及 {(files / '轮转前.log').stat().st_size:,} 字节"
              "日志跳块、追加和轮转。UTF-8/UTF-16/GB18030 分块边界无乱码")

        # F10-05
        requests = []
        page.on("request", lambda request: requests.append(request.url) if "127.0.0.1:1/" in request.url else None)
        open_file(markup)
        frame = active.locator("iframe")
        sandbox = active.frame_locator("iframe")
        heading = sandbox.get_by_role("heading", name="静态报告")
        heading.wait_for()
        assert frame.get_attribute("sandbox") == ""
        assert frame.evaluate("f => f.contentDocument === null")
        assert heading.evaluate("e => getComputedStyle(e).color") == "rgb(19, 23, 41)"
        heading.click()
        assert heading.is_visible() and sandbox.locator("script, iframe, link").count() == 0
        sandbox.get_by_text("链接", exact=True).click()
        assert heading.is_visible() and not requests
        mode("split")
        raw = markup.read_bytes()
        edit(raw.decode().replace("静态报告", "刷新后的报告"))
        sandbox.get_by_role("heading", name="刷新后的报告").wait_for()
        assert markup.read_bytes() == raw
        assert not errors, errors
        print("PASS F10-05 HTML 沙箱保留内联样式，阻断脚本、导航和外部请求，分屏编辑实时刷新")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    args = parser.parse_args()
    run(args.exe.resolve(), args.work or Path(tempfile.mkdtemp(prefix="postil-f10-")))
