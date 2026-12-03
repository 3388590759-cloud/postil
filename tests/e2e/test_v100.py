"""1.0 局部回归。Windows WebView2 走 CDP，文件选择器只接收本进程窗口消息。"""
import argparse
import base64
import io
import json
import re
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.etree import ElementTree

import pymupdf
from PIL import Image

from driver import Postil, ROOT, wait_for
from test_f8_docx import confirm_native_save
from test_v090 import cli, settings


def active_matches(page, selector):
    return page.evaluate("selector => document.activeElement.matches(selector)", selector)


def tab_to(page, selector, count=45):
    for _ in range(count):
        if active_matches(page, selector):
            return
        page.keyboard.press("Tab")
    raise AssertionError(f"Tab did not reach {selector}")


def menu_choose(page, name):
    rows = page.locator("#menu:not([hidden]) .menu-item:not(:disabled)")
    rows.first.wait_for()
    labels = [label.strip() for label in rows.locator(".menu-text").all_text_contents()]
    assert name in labels, labels
    page.keyboard.press("Home")
    for _ in range(labels.index(name)):
        page.keyboard.press("ArrowDown")
    assert page.locator("#menu .menu-item:focus .menu-text").inner_text() == name
    page.keyboard.press("Enter")


def tab_order(page):
    return [Path(t["path"]).name for t in Postil.snapshot(page)["tabs"] if t["path"]]


def source_tab(page, path):
    return page.evaluate("path => __postil.mgr.byPath(path)?.id || null", str(path))


def open_move(page):
    assert active_matches(page, ".tab")
    page.keyboard.press("Shift+F10")
    menu_choose(page, "移到已有窗口…")
    page.locator(".dlg-move-tab select").wait_for()
    assert active_matches(page, ".dlg-move-tab select")


def choose_window(page, label):
    index = page.locator(".dlg-move-tab select").evaluate(
        "(select, label) => [...select.options].findIndex(option => option.value === label)", label
    )
    assert index >= 0
    page.keyboard.press("Home")
    for _ in range(index):
        page.keyboard.press("ArrowDown")
    assert page.locator(".dlg-move-tab select").input_value() == label


def confirm_move(page):
    tab_to(page, '.dlg-move-tab button[data-id="move"]')
    page.keyboard.press("Enter")


def tab_keyboard(exe, work):
    names = ["Left", "Draft", "Right", "Destination", "Closing", "Last"]
    docs = {name: work / (name + ".md") for name in names}
    for name, path in docs.items():
        path.write_bytes(f"# {name}\r\n\r\nbase\r\n".encode())
    draft_doc = docs["Draft"]
    original = draft_doc.read_bytes()
    app = Postil(exe, work / "data")
    try:
        app.launch(*(str(docs[name]) for name in names[:3]))
        windows = app.windows(1)
        source_label, source = next(iter(windows.items()))
        settings(source, {"general": {"language": "zh-CN"}, "editor": {"autoSave": "off"}})
        source.emulate_media(forced_colors="active")
        source.evaluate("(path) => __postil.mgr.activatePath(path)", str(draft_doc))
        move_id = source_tab(source, draft_doc)
        source.evaluate("() => document.querySelector('#tab-new').focus()")
        tab_to(source, f'.tab[data-id="{move_id}"]')
        for key, command, expected in [
            ("Shift+F10", "左移标签", ["Draft.md", "Left.md", "Right.md"]),
            ("ContextMenu", "右移标签", ["Left.md", "Draft.md", "Right.md"]),
        ]:
            source.keyboard.press(key)
            assert active_matches(source, "#menu button")
            assert source.evaluate("""() => {
                const style = getComputedStyle(document.activeElement);
                return matchMedia('(forced-colors: active)').matches &&
                       style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2;
            }""")
            menu_choose(source, command)
            assert tab_order(source) == expected and active_matches(source, f'.tab[data-id="{move_id}"]')
        source.emulate_media(forced_colors="none")
        open_palette(source, "左移标签")
        palette_select(source, "左移标签")
        source.keyboard.press("Enter")
        assert tab_order(source) == ["Draft.md", "Left.md", "Right.md"]
        open_palette(source, "左移标签")
        assert source.get_by_role("option", name="左移标签").get_attribute("aria-disabled") == "true"
        source.keyboard.press("Escape")
        settings(source, {"general": {"language": "en"}})
        open_palette(source, "Move Tab Right")
        palette_select(source, "Move Tab Right")
        source.keyboard.press("Enter")
        assert tab_order(source) == ["Left.md", "Draft.md", "Right.md"]
        settings(source, {"general": {"language": "zh-CN"}})
        open_palette(source, "移到已有窗口")
        palette_select(source, "移到已有窗口…")
        source.keyboard.press("Enter")
        source.get_by_text("当前没有其他可以接收标签的窗口", exact=True).wait_for()
        source.evaluate("() => __postil.setMode('source')")
        source.locator(".doc.active .cm-content").wait_for()
        source.locator(".doc.active .cm-content").focus()
        source.keyboard.press("Control+End")
        source.keyboard.type("unsaved transfer")
        draft = source.evaluate("() => __postil.editor().text")
        assert "unsaved transfer" in draft and source.evaluate("() => __postil.editor().dirty")

        assert app.send("--new-window", str(docs["Destination"]))[0] == 0
        windows = app.windows(2)
        dest_label, dest = next((label, page) for label, page in windows.items() if label != source_label)
        assert app.send("--new-window", str(docs["Closing"]))[0] == 0
        windows = app.windows(3)
        closed_label, closing = next((label, page) for label, page in windows.items()
                                    if label not in {source_label, dest_label})
        source.locator(f'.tab[data-id="{move_id}"]').focus()
        open_move(source)
        choose_window(source, closed_label)
        closing.evaluate("() => { __TAURI_INTERNALS__.invoke('close_window', {merged:false}); }")
        app.windows(2)
        confirm_move(source)
        source.get_by_text("目标窗口已关闭，请重新选择", exact=True).wait_for()
        assert active_matches(source, f'.tab[data-id="{move_id}"]')
        assert source.evaluate("() => __postil.editor().text") == draft and draft_doc.read_bytes() == original
        assert len(list((app.data_dir / "backups").glob("*.json"))) == 1

        assert app.send("--new-window", str(draft_doc))[0] == 0
        windows = app.windows(3)
        duplicate_label, duplicate = next((label, page) for label, page in windows.items()
                                          if label not in {source_label, dest_label})
        assert source_tab(duplicate, draft_doc)
        open_move(source)
        choose_window(source, duplicate_label)
        confirm_move(source)
        source.get_by_text("目标窗口已打开此文件，原标签已保留", exact=True).wait_for()
        assert active_matches(source, f'.tab[data-id="{move_id}"]')
        assert source.evaluate("() => __postil.editor().text") == draft
        dup_id = source_tab(duplicate, draft_doc)
        assert not duplicate.evaluate("() => __postil.mgr.active().view.dirty")

        # Hold the receiver at its real acknowledgement path. The two
        # backups must exist until the receiving window accepts the tab.
        dest.evaluate("""() => {
            const mgr = __postil.mgr;
            const accept = mgr.acceptTab.bind(mgr);
            mgr.acceptTab = async (tab, reply) => {
                window.v100MoveReceived = tab.id;
                await new Promise(resolve => { window.v100MoveResume = resolve; });
                return accept(tab, reply);
            };
        }""")
        open_palette(source, "移到已有窗口")
        palette_select(source, "移到已有窗口…")
        source.keyboard.press("Enter")
        source.locator(".dlg-move-tab select").wait_for()
        choose_window(source, dest_label)
        confirm_move(source)
        incoming = wait_for(lambda: dest.evaluate("() => window.v100MoveReceived"), what="独立目标收到交接")
        assert incoming != move_id and source_tab(source, draft_doc) == move_id
        assert (app.data_dir / "backups" / f"{incoming}.json").is_file()
        assert (app.data_dir / "backups" / f"{move_id}.json").is_file()
        dest.evaluate("() => window.v100MoveResume()")
        wait_for(lambda: not source_tab(source, draft_doc), what="接收成功后移除源标签")
        assert source_tab(dest, draft_doc) == incoming and source_tab(duplicate, draft_doc) == dup_id
        wait_for(lambda: active_matches(dest, f'.tab[data-id="{incoming}"]'), what="目标标签焦点")
        assert active_matches(source, ".tab") and tab_order(source) == ["Left.md", "Right.md"]
        assert dest.evaluate("() => __postil.editor().dirty && __postil.editor().text") == draft
        assert draft_doc.read_bytes() == original
        assert not (app.data_dir / "backups" / f"{move_id}.json").exists()
        assert json.loads((app.data_dir / "backups" / f"{incoming}.json").read_text(encoding="utf-8"))["text"] == draft

        # A subsequent overlapping external edit still goes through the
        # real conflict dialog and its normal keyboard controls.
        dest.locator(".doc.active .cm-content").focus()
        dest.keyboard.press("Control+End")
        dest.keyboard.type(" local")
        draft_doc.write_bytes(original + b"external edit\r\n")
        dest.keyboard.press("Control+S")
        dest.locator(".merge-dlg .mg-hunk-conflict").first.wait_for(timeout=10000)
        tab_to(dest, '.mg-hunk-conflict [data-pick="ours"]')
        dest.keyboard.press("Enter")
        tab_to(dest, '.merge-dlg [data-act="finish"]')
        dest.keyboard.press("Enter")
        wait_for(lambda: b"unsaved transfer local" in draft_doc.read_bytes(), what="键盘解决冲突后保存")
        assert b"external edit" not in draft_doc.read_bytes()
        wait_for(lambda: not dest.evaluate("() => __postil.editor().dirty"), what="冲突保存后状态")
        assert active_matches(dest, ".cm-content")
        assert app.send("--new-window", str(docs["Last"]))[0] == 0
        last_label, last = next((label, page) for label, page in app.windows(4).items() if label not in windows)
        last.locator(".tab").focus()
        open_move(last)
        choose_window(last, source_label)
        confirm_move(last)
        assert last_label not in app.windows(3) and source_tab(source, docs["Last"])
        print("PASS F13-05 菜单键、排序、强制色焦点、关窗和重复拒绝、交接确认、草稿及冲突键盘保存")
    finally:
        app.kill()


def native_open(app, title, path):
    import win32api
    import win32con
    import win32gui
    import win32process

    def owned_dialog():
        dialogs = []
        def visit(hwnd, _):
            if (win32process.GetWindowThreadProcessId(hwnd)[1] == app.proc.pid
                    and win32gui.GetClassName(hwnd) == "#32770"
                    and win32gui.GetWindowText(hwnd) == title):
                dialogs.append(hwnd)
            return True
        win32gui.EnumWindows(visit, None)
        return dialogs[0] if len(dialogs) == 1 else None

    hwnd = wait_for(owned_dialog, what=title)

    def file_field():
        fields = []
        def visit(child, _):
            if (win32gui.GetClassName(child) == "Edit"
                    and win32gui.GetClassName(win32gui.GetParent(child)) == "ComboBox"
                    and win32gui.GetDlgCtrlID(child) in (1001, 1148)):
                fields.append(child)
            return True
        win32gui.EnumChildWindows(hwnd, visit, None)
        return fields[0] if len(fields) == 1 else None

    field = wait_for(file_field, what="选择器文件名")
    win32gui.SendMessage(field, win32con.WM_SETTEXT, 0, '"' + win32api.GetShortPathName(str(path)) + '"')
    win32gui.PostMessage(win32gui.GetDlgItem(hwnd, win32con.IDOK), win32con.BM_CLICK, 0, 0)
    wait_for(lambda: not win32gui.IsWindow(hwnd), what="完成选择")


def open_palette(page, query):
    page.keyboard.press("Control+Shift+P")
    field = page.locator(".dlg-palette input")
    field.wait_for()
    assert active_matches(page, ".dlg-palette input")
    field.fill(query)
    return field


def palette_select(page, title):
    rows = page.locator('.dlg-palette [role="option"][aria-disabled="false"]')
    labels = rows.locator(".palette-info > span").all_text_contents()
    assert title in labels, labels
    for _ in range(labels.index(title)):
        page.keyboard.press("ArrowDown")
    assert page.locator('.dlg-palette [aria-selected="true"] .palette-info > span').text_content() == title


def palette_keyboard(exe, work):
    path = work / "Palette.md"
    path.write_text("# Palette settings\n", encoding="utf-8")
    app = Postil(exe, work / "data")
    try:
        template = cli(app, path, "docx", work / "Word 模板.docx")
        app.launch(str(path))
        source_label, source = next(iter(app.windows(1).items()))
        assert app.send("--new-window", str(path))[0] == 0
        dest = next(p for label, p in app.windows(2).items() if label != source_label)
        settings(source, {"general": {"language": "zh-CN"}})
        for text in ("中", "en"):
            zh = text == "中"
            pdf = "PDF 导出设置" if zh else "PDF Export Settings"
            open_palette(source, pdf)
            palette_select(source, pdf)
            source.keyboard.press("Enter")
            assert source.locator(".dlg-pdf-export .dlg-title").inner_text() == pdf
            source.keyboard.press("Escape")
            word = "选择 Word 模板" if zh else "Select Word Template"
            open_palette(source, word)
            palette_select(source, word + "…")
            source.keyboard.press("Enter")
            native_open(app, word if zh else "Select a Word template", template)
            def picked_template():
                selected = source.evaluate("() => __postil.settings().export.wordTemplate")
                return selected and Path(selected).samefile(template)
            wait_for(picked_template, what="模板选择写入")
            css_title = "选择自定义 CSS" if zh else "Choose Custom CSS"
            css = work / f"custom-{text}.css"
            css.write_text(f".content {{ --v100-test: {text}; }}", encoding="utf-8")
            open_palette(source, css_title)
            palette_select(source, css_title + "…")
            source.keyboard.press("Enter")
            assert source.locator(".dlg-custom-css").is_visible()
            tab_to(source, '.dlg-custom-css [data-id="browse"]')
            source.keyboard.press("Enter")
            native_open(app, css_title if zh else "Select a custom CSS file", css)
            wait_for(lambda: source.evaluate("""() => getComputedStyle(document.querySelector('.doc.active .content'))
                     .getPropertyValue('--v100-test').trim()""") == text, what="自定义样式实际生效")
            if zh:
                field = open_palette(source, "pdf")
                palette_select(source, pdf)
                placeholder = field.get_attribute("placeholder")
                group = source.locator('.dlg-palette [aria-selected="true"] small').inner_text()
                settings(dest, {"general": {"language": "en"}})
                source.get_by_role("dialog", name="Command Palette").wait_for()
                assert field.input_value() == "pdf" and active_matches(source, ".dlg-palette input")
                assert field.get_attribute("placeholder") != placeholder
                assert source.locator('.dlg-palette [data-id="close"]').text_content() == "Close"
                assert source.locator('.dlg-palette [aria-selected="true"] .palette-info > span').inner_text() == "PDF Export Settings"
                assert source.locator('.dlg-palette [aria-selected="true"] small').inner_text() != group
                assert field.get_attribute("aria-activedescendant") == source.locator('.dlg-palette [aria-selected="true"]').get_attribute("id")
                source.keyboard.press("Enter")
                assert source.locator(".dlg-pdf-export .dlg-title").inner_text() == "PDF Export Settings"
                source.keyboard.press("Escape")

        field = open_palette(source, "exportComments")
        assert source.locator('.dlg-palette [role="option"][aria-disabled="true"]').count() == 1
        source.keyboard.press("Enter")
        assert source.locator(".dlg-palette").is_visible()
        field.fill("XQv100nomatch")
        assert source.locator(".dlg-palette [role=status]").inner_text() == "No matching commands"
        settings(dest, {"general": {"language": "zh-CN"}, "keys": {"bindings": {"print": ["Ctrl+Alt+P"]}}})
        source.get_by_role("dialog", name="命令面板").wait_for()
        assert source.locator(".dlg-palette [role=status]").inner_text() == "没有匹配的命令"
        assert field.input_value() == "XQv100nomatch"
        field.fill("print")
        assert source.locator('.dlg-palette [aria-selected="true"] kbd').inner_text() == "Ctrl+Alt+P"
        source.keyboard.press("Escape")
        assert not source.locator(".dlg-palette").count()
        print("PASS F13-06 中英文三条命令、两个原生选择器、禁用与键位、跨窗口即时刷新及查询选中保留")
    finally:
        app.kill()


MARKS = ("PageOneMark", "PageTwoMark", "PageThreeMark")
COLORS = ((255, 96, 96), (96, 205, 121), (115, 153, 247))
MULTI = (
    "@startuml postil-pages.svg\nskinparam shadowing false\n"
    "Alice -> Bob : page one\nnote over Alice, Bob #FF6060: PageOneMark\n"
    "newpage\nAlice -> Bob : page two\nnote over Alice, Bob #60CD79: PageTwoMark\n"
    "newpage\nAlice -> Bob : page three\nnote over Alice, Bob #7399F7: PageThreeMark\n@enduml\n"
)
SINGLE = "@startuml\nAlice -> Bob : OnlyOne\nnote over Alice\nnewpage\nend note\n@enduml\n"


def image_marks(image):
    rgb = image.convert("RGB")
    colors = {color for count, color in rgb.getcolors(rgb.width * rgb.height) if count >= 20}
    return [color for color in COLORS if color in colors]


def read_pages(page):
    return page.locator(".doc.active .plantuml-page").evaluate_all(
        """pages => pages.map(p => ({
            number: Number(p.dataset.chartPage), labels: p.querySelector('.chart-labels').textContent,
            svg: decodeURIComponent(p.querySelector('image').getAttribute('href').split(',').slice(1).join(',')),
        }))"""
    )


def activate_renderer(page, patch):
    settings(page, {"plantuml": patch})
    assert page.evaluate("() => __postil.drawAllDiagrams()")


def assert_pages(page):
    rendered = read_pages(page)
    assert [p["number"] for p in rendered] == [1, 2, 3], page.locator(".doc.active .chart-fallback").all_text_contents()
    for p, mark in zip(rendered, MARKS):
        assert [m for m in MARKS if m in p["labels"] and m in p["svg"]] == [mark]
        assert "SRC=[" not in p["svg"]
    assert page.locator(".doc.active .mermaid-block").nth(1).locator(".chart-labels").count() == 1
    assert "OnlyOne" in page.locator(".doc.active .mermaid-block").nth(1).locator(".chart-labels").text_content()


def plantuml_pages(exe, work, jar, official):
    path = work / "PlantUML 三页.md"
    path.write_text(f"# Three pages\n\n```plantuml\n{MULTI}```\n\n```plantuml\n{SINGLE}```\n", encoding="utf-8")
    original = path.read_bytes()
    app = Postil(exe, work / "data")
    requests = []
    response_style = ["legacy"]

    class IncompleteServer(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            index = self.path.split("/")[2]
            if response_style[0] != "legacy" and index == "3":
                self.send_error(400)
                return
            if response_style[0] == "failed" and index == "2":
                self.send_error(503)
                return
            if response_style[0] == "oversize" and index.isdigit():
                body = b'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><!--'
                body += b"0" * (5 * 1024 * 1024) + b"--></svg>"
            else:
                body = b'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><text x="0" y="16">Partial</text></svg>'
            status = 400 if response_style[0] == "syntax" and index == "2" else 200
            self.send_response(status)
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except ConnectionError:
                pass

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), IncompleteServer)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        app.launch(str(path))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, path.name)
        settings(page, {"general": {"language": "zh-CN"}, "appearance": {"scheme": "light"}})
        activate_renderer(page, {"mode": "local", "jar": str(jar)})
        assert_pages(page)
        chart_page = page.locator('.doc.active .plantuml-page[data-chart-page="2"]')
        chart_page.focus()
        page.keyboard.press("Enter")
        assert "PageTwoMark" in page.locator(".lightbox:not([hidden]) .lb-item .chart-labels").text_content()
        settings(page, {"appearance": {"scheme": "dark"}})
        page.evaluate("() => __postil.drawAllDiagrams()")
        assert "PageTwoMark" in page.locator(".lightbox:not([hidden]) .lb-item .chart-labels").text_content()
        page.keyboard.press("Escape")
        assert active_matches(page, '.plantuml-page[data-chart-page="2"]')

        page.keyboard.press("Shift+F10")
        menu_choose(page, "选择批注对象…")
        assert not page.get_by_role("menuitem", name="PageOneMark").is_visible()
        menu_choose(page, "Alice")
        assert active_matches(page, ".cmt-composer textarea")
        page.keyboard.type("comment on participant on page two")
        page.keyboard.press("Control+Enter")
        wait_for(lambda: active_matches(page, '.plantuml-page[data-chart-page="2"]'), what="批注后返回页焦点")

        def located_page(body="comment on participant on page two"):
            return page.evaluate("""body => {
                const cm = __postil.cm();
                const c = cm.list.find(c => c.thread[0]?.body === body);
                const el = c && cm.loc.get(c.id)?.target;
                return el?.isConnected ? [c.anchor.element.id, el.closest('.plantuml-page')?.dataset.chartPage] : null;
            }""", body)

        mark_id, number = wait_for(located_page, what="第 2 页参与者批注定位")
        assert mark_id.startswith("page:2:") and number == "2"
        settings(page, {"appearance": {"scheme": "light"}})
        page.evaluate("() => __postil.drawAllDiagrams()")
        wait_for(lambda: located_page() == [mark_id, "2"], what="亮暗重绘后定位仍是第 2 页")

        page.evaluate("() => __postil.useExportClipboard(result => { window.v100Clip = result; })")
        for fmt in ("SVG", "PNG"):
            chart_page.focus()
            page.keyboard.press("Shift+F10")
            menu_choose(page, f"复制图表为 {fmt}")
            copied = wait_for(lambda: page.evaluate("(kind) => window.v100Clip?.kind === kind && window.v100Clip.data", fmt.lower()),
                              what=f"第 2 页 {fmt} 复制")
            if fmt == "SVG":
                assert [mark for mark in MARKS if mark in copied] == [MARKS[1]]
            else:
                assert image_marks(Image.open(io.BytesIO(base64.b64decode(copied)))) == [COLORS[1]]
            chart_page.focus()
            page.keyboard.press("Shift+F10")
            menu_choose(page, f"图表另存为 {fmt}…")
            confirm_native_save(app, title=f"另存为 {fmt}")
            result = wait_for(lambda: page.evaluate(
                "(fmt) => __postil.exportState().last?.kind === fmt && __postil.exportState().last.path", fmt.lower()),
                what=f"第 2 页 {fmt} 文件")
            saved = Path(result)
            assert saved.stem.endswith("-P2") and saved.is_file()
            if fmt == "SVG":
                assert [mark for mark in MARKS if mark in saved.read_text(encoding="utf-8")] == [MARKS[1]]
            else:
                with Image.open(saved) as image:
                    assert image_marks(image) == [COLORS[1]]

        html, pdf, docx = (work / f"output.{fmt}" for fmt in ("html", "pdf", "docx"))
        for cmd, output in [("exportHtml", html), ("exportPdf", pdf)]:
            assert page.evaluate("(args) => __postil[args[0]](args[1])", [cmd, str(output)])
        assert page.evaluate("(path) => __postil.exportDocx({path, formal:false, math:'image'})", str(docx))
        exported = html.read_text(encoding="utf-8")
        assert re.findall(r'data-chart-page="([1-3])"', exported) == ["1", "2", "3"]
        assert [exported.index(mark) for mark in MARKS] == sorted(exported.index(mark) for mark in MARKS)
        with pymupdf.open(pdf) as doc:
            pdf_text = "\n".join(pg.get_text(sort=True) for pg in doc)
        assert [line.strip() for line in pdf_text.splitlines() if line.strip() in MARKS] == list(MARKS)
        with zipfile.ZipFile(docx) as doc:
            document = ElementTree.fromstring(doc.read("word/document.xml"))
            records = [blip.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed")
                       for blip in document.findall(".//{http://schemas.openxmlformats.org/drawingml/2006/main}blip")]
            relationships = ElementTree.fromstring(doc.read("word/_rels/document.xml.rels"))
            media = {item.get("Id"): item.get("Target") for item in relationships}
            assert len(records) == 4 and all(record in media for record in records), records
            assert [image_marks(Image.open(io.BytesIO(doc.read("word/" + media[ident])))) for ident in records] == [
                [COLORS[0]], [COLORS[1]], [COLORS[2]], []
            ]
        rich = page.evaluate("() => __postil.exportRich()")
        imgs = re.findall(r'src="data:image/png;base64,([^"]+)"', rich["html"])
        assert [image_marks(Image.open(io.BytesIO(base64.b64decode(data)))) for data in imgs] == [
            [COLORS[0]], [COLORS[1]], [COLORS[2]], []
        ]
        png = work / "document.png"
        assert page.evaluate("(path) => __postil.exportLongImage({scope:'all',dest:'file',path})", str(png))
        with Image.open(png) as image:
            rgb = image.convert("RGB").tobytes()
            positions = [rgb.find(bytes(color) * 8) for color in COLORS]
            assert -1 not in positions and positions == sorted(positions), positions
        cli_html = cli(app, path, "html", work / "cli.html").read_text(encoding="utf-8")
        assert re.findall(r'data-chart-page="([1-3])"', cli_html) == ["1", "2", "3"]
        print("PASS F2-11 Java 三页与单页、大图与重绘、页内批注、独立 SVG/PNG 复制和另存、文档导出与富文本页序")

        activate_renderer(page, {"mode": "server", "server": official, "approvedServer": official})
        assert_pages(page)
        wait_for(lambda: located_page() == [mark_id, "2"], what="两种渲染器的第 2 页批注定位")
        assert page.evaluate("""async () => {
          const { diagramTargets } = await import('/src/chart-elements.js');
          const figure = document.querySelector('.doc.active .plantuml-page[data-chart-page="2"]');
          const block = figure.closest('.mermaid-block');
          const item = diagramTargets(block, figure).find(item => item.element.text === 'page two');
          const oldId = item.element.id.split(':').slice(3).join(':');
          const cm = __postil.cm();
          const element = {...item.element, id: 'page:2:' + oldId};
          return cm.add({scope:'element', anchor: cm.anchorForDiagram(block, element), body:'Legacy message anchor'});
        }""")

        original_text = path.read_text(encoding="utf-8")

        def edit_diagram(code, count):
            path.write_text(original_text.replace(MULTI, code, 1), encoding="utf-8")
            first_source = page.locator(".doc.active .mermaid-src").first
            wait_for(lambda: first_source.text_content() == code, what="源文件修改后自动重载")
            assert page.evaluate("() => __postil.drawAllDiagrams()")
            assert len(read_pages(page)) == count

        second = "newpage\nAlice -> Bob : page two\nnote over Alice, Bob #60CD79: PageTwoMark\n"
        edit_diagram(MULTI.replace(second, "newpage\nAlice -> Bob : Inserted page\n" + second), 4)
        wait_for(lambda: located_page() == [mark_id, "3"], what="插页后按原页内容移到第 3 页")
        wait_for(lambda: located_page("Legacy message anchor") and located_page("Legacy message anchor")[1] == "3",
                 what="旧格式的唯一连线锚点跨页定位")
        edit_diagram(MULTI.replace(second, second + second), 4)
        assert located_page() is None and located_page("Legacy message anchor") is None
        edit_diagram(MULTI, 3)
        wait_for(lambda: located_page() == [mark_id, "2"], what="删页后回到第 2 页")
        conditional = MULTI.replace(second, "!if 0\nnewpage Hidden\n!endif\n" + second)
        edit_diagram(conditional, 3)
        assert_pages(page)
        activate_renderer(page, {"mode": "local", "jar": str(jar)})
        assert_pages(page)
        edit_diagram(MULTI, 3)
        activate_renderer(page, {"mode": "server", "server": official, "approvedServer": official})
        assert_pages(page)
        print("PASS Review 1.0-01/02 插删页及旧锚点，重复页不误挂，两种后端按预处理后的页数输出")
        other = f"http://127.0.0.1:{server.server_port}"
        activate_renderer(page, {"server": other})
        first = page.locator(".doc.active .mermaid-block").first
        assert not requests and first.locator(".chart-fallback").count() == 1
        for style, failure in [("legacy", "不支持分页"), ("failed", "HTTP 503"), ("syntax", "HTTP 400"), ("oversize", "返回的图过大")]:
            response_style[0] = style
            activate_renderer(page, {"mode": "off"})
            activate_renderer(page, {"mode": "server", "server": other, "approvedServer": other})
            assert first.locator("svg").count() == 0
            assert first.locator(".chart-fallback pre").text_content() == MULTI
            assert failure in first.locator(".chart-fallback").text_content()
        assert path.read_bytes() == original
        print("PASS F2-11 官方回环 Server 三页和普通单页、拒绝未授权目标、旧接口、末页错误及总量超限完整回退")
    finally:
        app.kill()
        server.shutdown()
        server.server_close()
        worker.join()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--case", choices=["tabs", "palette", "plantuml"])
    parser.add_argument("--jar", type=Path)
    parser.add_argument("--server", help="本地官方 PlantUML Server 根 URL")
    args = parser.parse_args()
    if args.case in (None, "plantuml") and not (args.jar and args.server):
        parser.error("PlantUML 专项需要 --jar 和 --server")
    cases = {
        "tabs": tab_keyboard,
        "palette": palette_keyboard,
        "plantuml": lambda exe, work: plantuml_pages(exe, work, args.jar.resolve(), args.server),
    }
    for name, run in cases.items():
        if args.case is None or args.case == name:
            work = args.work.resolve() / name
            work.mkdir(parents=True)
            run(args.exe.resolve(), work)


if __name__ == "__main__":
    main()
