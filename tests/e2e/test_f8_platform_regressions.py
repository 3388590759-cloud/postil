"""V0.7.18 的十二项平台复制和单图发布回归。"""
import argparse
import base64
import functools
import io
import shutil
import subprocess
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree as ET

from lxml import html
from PIL import Image, ImageChops, ImageDraw

from driver import CREATE_NO_WINDOW, Postil, wait_for
from test_f8_docx import confirm_native_save

SOURCE = """# 发布验证

## 结果标题

PUBLIC-SENTENCE only.

PRIVATE-OTHER-SECTION

1. Default item one
2. Default item two
3. Default item three

Custom numbering follows.

3. Numbered item three
4. Numbered item four
5. Numbered item five

<ol reversed start="8"><li>反向原始项</li><li value="14">重设序号项</li><li>重设后续项</li></ol>

<table id="hidden-cells">
<thead><tr><th>物料</th><th>内部状态</th><th>价格</th></tr></thead>
<tbody><tr><td>螺栓</td><td rowspan="2" style="visibility:hidden">PRIVATE-HIDDEN-CELL</td><td>69.95</td></tr><tr><td>螺母</td><td>35.50</td></tr></tbody>
</table>

<table id="sized-table" style="width:520px;table-layout:fixed">
<colgroup><col style="width:400px"><col style="width:120px"></colgroup>
<tbody><tr><td style="background-color:#ad331e">A</td><td style="background-color:#3399ee">B</td></tr></tbody>
</table>

<table id="pictures"><tr><td>HTTP</td><td><img src="__HTTP__/color.png?asset=1" alt="HTTP 图片"></td></tr><tr><td>文件</td><td><img src="color.png" alt="本地图片"></td></tr><tr><td>缺图</td><td><img src="__HTTP__/missing.png" alt="缺失对照"></td></tr></table>

<div style="color:#d32f2f"><svg id="meter" width="180" height="60" viewBox="0 0 12 12"><rect width="12" height="12" fill="currentColor"/></svg></div>

<div><svg id="nested" width="150" height="50"><rect width="150" height="50" fill="skyblue"/><svg x="50" y="10" width="35" height="35"><rect id="inner-mark" width="30" height="30" fill="orange"/></svg></svg></div>

<table id="badge-table"><tr><td>图例</td><td><svg id="badge" width="50" height="20"><rect width="50" height="20" fill="red"/></svg></td></tr></table>

~~~mermaid
flowchart LR
A[申请] --> B[签发]
~~~

~~~dot
digraph { 接收 -> 归档 }
~~~

~~~markmap
# 报告
## 附件
~~~

~~~echarts
{"animation":false,"xAxis":{"data":["甲","乙"]},"yAxis":{},"series":[{"type":"bar","data":[4,9]}]}
~~~

~~~plantuml
@startuml
' PRIVATE-EDITOR-NOTE-SAMPLE
Alice -> Bob : 公开消息
@enduml
~~~

~~~mermaid
architecture-beta
service box "Core icon" [服务]
~~~
"""

SVG = {"s": "http://www.w3.org/2000/svg"}
XLINK_HREF = "{http://www.w3.org/1999/xlink}href"


def png_image(data):
    return Image.open(io.BytesIO(data)).convert("RGB")


def as_png(data):
    return png_image(base64.b64decode(data))


def has_color(image, color):
    return any(rgb == color for _, rgb in image.getcolors(image.width * image.height))


def start_http(directory):
    requests = []

    class Handler(SimpleHTTPRequestHandler):
        def log_request(self, code="-", size="-"):
            requests.append(self.path)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def log_error(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(directory)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, requests


class View:
    def __init__(self, app, doc):
        self.app = app
        self.doc = doc
        app.launch(str(doc))
        self.page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(self.page, doc.name)
        self.body = self.page.locator(".doc.active .content")
        self.menu = self.page.locator("body > #menu")
        self.page.evaluate("() => __postil.useExportClipboard(item => { window.copied = item; })")

    def select(self, target, start=0, end=None):
        target.evaluate("""(n, [start, end]) => {
          const range = document.createRange();
          if (end === null) range.selectNodeContents(n);
          else { range.setStart(n.firstChild, start); range.setEnd(n.firstChild, end); }
          getSelection().removeAllRanges(); getSelection().addRange(range);
        }""", [start, end])

    def clear_selection(self):
        self.page.evaluate("getSelection().removeAllRanges()")

    def platform_menu(self, entry="top"):
        if entry == "main":
            self.page.locator("#menu-btn").click()
            self.menu.get_by_text("导出与打印…", exact=True).click()
        elif entry == "right":
            self.body.get_by_text("PUBLIC-SENTENCE only.", exact=True).click(button="right", position={"x": 18, "y": 10})
        else:
            self.page.locator("#export-btn").click()
        return self.menu.get_by_text("复制到平台…", exact=True)

    def copied(self):
        return wait_for(lambda: self.page.evaluate("() => !__postil.exportState().busy && window.copied"),
                        timeout=25, what="隔离剪贴板输出")

    def platform(self, name, entry="top"):
        self.page.evaluate("window.copied = null")
        self.platform_menu(entry).click()
        self.menu.get_by_text(name, exact=True).click()
        return self.copied()

    def figure(self, target, label):
        self.page.evaluate("window.copied = null")
        target.click(button="right")
        self.menu.get_by_text(label, exact=True).click()
        return self.copied()["data"]

    def figure_save(self, target, title, extension):
        folder = self.doc.parent
        existing = set(folder.glob("*." + extension))
        target.click(button="right")
        self.menu.get_by_text(title, exact=True).click()
        confirm_native_save(self.app, "另存为 " + extension.upper())
        return wait_for(lambda: next(iter(set(folder.glob("*." + extension)) - existing), None), what=title)


def test_selection(view, original):
    p = view.page
    paragraph = view.body.get_by_text("PUBLIC-SENTENCE only.", exact=True)
    for entry in ("top", "main", "right"):
        view.select(paragraph, end=len("PUBLIC-SENTENCE"))
        result = view.platform("Notion", entry)
        assert result["selection"] and result["text"] == "PUBLIC-SENTENCE", (entry, result["text"])

    view.select(paragraph, end=len("PUBLIC-SENTENCE"))
    p.evaluate("window.copied = 'previous contents'")
    entry = view.platform_menu()
    assert "选中内容" in entry.locator("..").inner_text()
    entry.click()
    view.doc.write_text("# 外部保存\n\nCONTENT-OUTSIDE-SELECTION\n", encoding="utf-8")
    wait_for(lambda: view.body.get_by_text("CONTENT-OUTSIDE-SELECTION", exact=True).count())
    view.menu.get_by_text("Notion", exact=True).click()
    wait_for(lambda: "重新选择" in p.locator("body > #toast").inner_text())
    assert p.evaluate("window.copied") == "previous contents"

    view.doc.write_bytes(original)
    wait_for(lambda: paragraph.count())
    p.evaluate("""async () => {
      await __postil.setMode('split');
      const ed = await __postil.mgr.active().view.ensureEditor();
      const anchor = ed.doc.toString().indexOf('PUBLIC-SENTENCE');
      ed.focus();
      ed.view.dispatch({selection: {anchor, head: anchor + 'PUBLIC-SENTENCE'.length}});
    }""")
    for name in ("微信公众号", "飞书", "钉钉", "Notion"):
        result = view.platform(name)
        assert result["selection"] and result["text"] == "PUBLIC-SENTENCE" and "PRIVATE-OTHER-SECTION" not in result["html"]
    view.select(view.body.get_by_text("结果标题", exact=True))
    result = view.platform("Notion")
    assert result["selection"] and html.fromstring(result["html"]).xpath(".//h2[text()='结果标题']")
    p.evaluate("() => __postil.setMode('read')")
    view.clear_selection()
    print("PASS 01、04 复制范围绑定、三种菜单、自动重载取消、分屏两侧", flush=True)

    for words, number in (("Default item three", "3"), ("Numbered item five", "5"), ("重设后续项", "13")):
        view.select(view.body.get_by_text(words, exact=True))
        copied = view.platform("飞书")
        assert html.fromstring(copied["html"]).xpath(".//ol/@start") == [number], copied["html"]
    view.body.get_by_text("Numbered item four", exact=True).evaluate("""item => {
      const range = document.createRange();
      range.setStart(item.firstChild, 0);
      range.setEndAfter(item.nextElementSibling);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }""")
    fragment = html.fromstring(view.platform("Notion")["html"])
    assert fragment.xpath(".//ol/@start") == ["4"]
    assert fragment.xpath(".//ol/li/text()") == ["Numbered item four", "Numbered item five"]
    view.select(view.body.get_by_text("结果标题", exact=True))
    result = view.platform("Notion")
    assert html.fromstring(result["html"]).xpath(".//h2[text()='结果标题']")
    view.clear_selection()
    print("PASS 11、12 子选区起始编号、反向列表值重设、标题级别", flush=True)


def test_tables(view, requests):
    for platform in ("微信公众号", "Notion"):
        copied = view.platform(platform)
        fragment = html.fromstring(copied["html"])
        table = fragment.xpath(".//table")[0]
        rows = [[cell.text_content() for cell in row.xpath("./td")] for row in table.xpath(".//tbody/tr")]
        assert rows == [["螺栓", "", "69.95"], ["螺母", "35.50"]] and table.xpath(".//td[@rowspan='2']")
        assert "PRIVATE-HIDDEN-CELL" not in copied["html"]
    tsv = view.figure(view.body.locator("#hidden-cells td").first, "复制表格为 TSV")
    assert tsv.splitlines() == ["物料\t内部状态\t价格", "螺栓\t\t69.95", "螺母\t\t35.50"], tsv

    target = view.body.locator("#sized-table td").first
    image = as_png(view.figure(target, "复制表格为 PNG"))
    table_svg = ET.parse(view.figure_save(target, "表格另存为 SVG…", "svg")).getroot()
    assert 519 <= int(table_svg.get("width")) <= 522, table_svg.attrib
    xhtml = table_svg.find(".//s:foreignObject", SVG)
    columns = xhtml.findall(".//{*}col")
    assert len(columns) == 2
    for col, pixels in zip(columns, (400, 120)):
        assert f"width:{pixels}px" in col.get("style").replace(" ", "")
    fallback = table_svg.find(".//s:image", SVG).get(XLINK_HREF)
    for bitmap in (image, as_png(fallback.split(",")[1])):
        mid = bitmap.height // 2
        widths = [sum(bitmap.getpixel((x, mid)) == color for x in range(bitmap.width))
                  for color in ((173, 51, 30), (51, 153, 238))]
        assert bitmap.width >= 1038 and 3.1 < widths[0] / widths[1] < 3.6, (bitmap.size, widths)

    pictures = view.body.locator("#pictures img")
    assert pictures.evaluate_all("nodes => nodes.map(img => img.naturalWidth)") == [50, 50, 0]
    http_requests_before = requests.count("/color.png?asset=1")
    target = view.body.locator("#pictures td").first
    picture_svg = ET.fromstring(view.figure(target, "复制表格为 SVG"))
    content = picture_svg.find(".//s:foreignObject", SVG)
    images = content.findall(".//{*}img")
    assert [im.get("alt") for im in images] == ["HTTP 图片", "本地图片"]
    assert "图片缺失：缺失对照" in "".join(content.itertext())
    for image in images:
        source = image.get("src")
        assert source.startswith("data:image/png;base64,") and as_png(source.split(",")[1]).getpixel((15, 15)) == (8, 239, 117)
    assert has_color(as_png(view.figure(target, "复制表格为 PNG")), (8, 239, 117))
    assert requests.count("/color.png?asset=1") == http_requests_before
    print("PASS 03、07、08 隐藏合并格占位、原列宽、无 CORS 图片和缺图", flush=True)


def test_figures(view):
    meter = view.body.locator("#meter rect")
    image = as_png(view.figure(meter, "复制图表为 PNG"))
    assert image.size == (360, 120) and image.getpixel((180, 60)) == (211, 47, 47)
    vector = ET.fromstring(view.figure(meter, "复制图表为 SVG"))
    assert (vector.get("width"), vector.get("height")) == ("180", "60")
    assert "rgb(211, 47, 47)" in vector.get("style")
    nested = ET.fromstring(view.figure(view.body.locator("#inner-mark"), "复制图表为 SVG"))
    assert nested.get("id") == "nested" and list(nested)[0].get("fill") == "skyblue"
    badge = ET.fromstring(view.figure(view.body.locator("#badge rect"), "复制图表为 SVG"))
    assert badge.get("id") == "badge"
    table = ET.fromstring(view.figure(view.body.locator("#badge-table td").first, "复制表格为 SVG"))
    assert table.find(".//s:foreignObject", SVG) is not None
    print("PASS 09、10 内联 SVG 视口、继承色、嵌套图和表格中的图", flush=True)


def render_in_word(word, file, work):
    import fitz

    doc = word.Documents.Add()
    try:
        shape = doc.InlineShapes.AddPicture(str(file), False, True)
        shape.LockAspectRatio = -1
        shape.Width = 260
        pdf = work / (file.name + ".pdf")
        doc.ExportAsFixedFormat(str(pdf), 17)
        with fitz.open(pdf) as reader:
            pixmap = reader[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
            image = Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)
        box = ImageChops.difference(image, Image.new("RGB", image.size, "white")).getbbox()
        assert box, f"Word 中图像为空白：{file}"
        cropped = image.crop(box)
        cropped.save(work / (file.name + ".preview.png"))
        return cropped
    finally:
        doc.Close(0)


def test_word(work, figures):
    import win32com.client

    word = win32com.client.DispatchEx("Word.Application")
    word.Visible = False
    word.DisplayAlerts = 0
    try:
        for kind, svg, png in figures:
            vector = render_in_word(word, svg, work)
            reference = render_in_word(word, png, work)
            for preview in (vector, reference):
                ink = sum(n for n, c in preview.getcolors(preview.width * preview.height) if min(c) < 190)
                assert ink >= 100, (kind, preview.size, ink)
            if kind == "mermaid":
                for preview in (vector, reference):
                    # 节点框与箭头在裁剪区外。两个框的中心区须分别出现文字像素。
                    width, height = preview.size
                    for start, end in ((0.08, 0.37), (0.63, 0.92)):
                        node = preview.crop((int(width * start), height // 5, int(width * end), height * 4 // 5))
                        labels = sum(n for n, c in node.getcolors(node.width * node.height) if max(c) < 155)
                        assert labels >= 20, (kind, start, labels, preview.size)
    finally:
        word.Quit(0)
    print(f"PASS 05、06 {len(figures)} 张图插入 Word 并转 PDF，核对图形和两个 Mermaid 标签", flush=True)


def test_charts(view, work, jar, use_word):
    names_and_labels = {"mermaid": ("申请", "签发"), "dot": ("接收", "归档"), "markmap": ("报告", "附件"),
                        "echarts": ("甲", "乙"), "plantuml": ("Alice", "Bob", "公开消息")}
    if jar:
        view.page.evaluate("p => __postil.setSettings({plantuml:{mode:'local',jar:p}})", str(jar))
    else:
        names_and_labels.pop("plantuml")
    view.page.evaluate("() => __postil.drawAllDiagrams()")
    figures = []
    for index, (kind, labels) in enumerate(names_and_labels.items()):
        target = view.body.locator(".mermaid-block .mermaid-svg").nth(index)
        file = view.figure_save(target, "图表另存为 SVG…", "svg")
        data = file.read_text(encoding="utf-8")
        tree = ET.fromstring(data)
        assert tree.tag == "{http://www.w3.org/2000/svg}svg" and tree.get("viewBox") and "chart-hits" not in data
        assert "data:image/svg+xml" not in data and "plantuml-src" not in data and "PRIVATE-EDITOR-NOTE-SAMPLE" not in data, kind
        assert not tree.findall(".//s:metadata", SVG) and not tree.findall(".//s:foreignObject", SVG), kind
        svg_text = " ".join("".join(node.itertext()) for node in tree.findall(".//s:text", SVG))
        assert all(label in svg_text for label in labels), (kind, svg_text)
        if kind == "markmap":
            assert "var(--mm-" not in data
        png = work / (kind + ".png")
        png.write_bytes(base64.b64decode(view.figure(target, "复制图表为 PNG")))
        figures.append((kind, file, png))
        if kind == "plantuml":
            java_home = shutil.which("java")
            assert java_home, "需要 Java 运行 PlantUML 元数据复核"
            meta = subprocess.run([java_home, "-jar", str(jar), "-metadata", str(file)], capture_output=True,
                                  creationflags=CREATE_NO_WINDOW, timeout=15)
            assert meta.returncode == 0 and b"@startuml" not in meta.stdout + meta.stderr, (meta.stdout, meta.stderr)
            offline = html.fromstring(view.page.evaluate("() => __postil.buildExportHtml()"))
            embedded = offline.xpath("//div[@data-chart='plantuml']//image/@href")
            assert len(embedded) == 1 and "Alice" in unquote(embedded[0])
            assert "plantuml-src" not in unquote(embedded[0]) and "PRIVATE-EDITOR-NOTE-SAMPLE" not in unquote(embedded[0])
    target = view.body.locator(".mermaid-block .mermaid-svg").last
    assert target.locator("foreignObject").count()
    fallback_file = view.figure_save(target, "图表另存为 SVG…", "svg")
    fallback = ET.parse(fallback_file).getroot()
    assert fallback.find(".//s:foreignObject", SVG) is not None
    image = fallback.find(".//s:switch/s:image", SVG).get(XLINK_HREF)
    assert image.startswith("data:image/png;base64,")
    fallback_png = work / "architecture.png"
    fallback_png.write_bytes(base64.b64decode(image.split(",")[1]))
    figures.append(("architecture", fallback_file, fallback_png))
    print(f"PASS 02、05、06 {len(figures) - 1} 种原生 SVG、源码元数据及 Mermaid HTML 标签后备图", flush=True)
    if use_word:
        test_word(work, figures)


def run(exe, work, jar, use_word):
    work.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="platform-fixes-", dir=work))
    image = Image.new("RGB", (50, 30), (8, 239, 117))
    ImageDraw.Draw(image).rectangle((27, 5, 45, 25), fill=(67, 30, 190))
    image.save(folder / "color.png")
    server, requests = start_http(folder)
    source = SOURCE.replace("__HTTP__", f"http://127.0.0.1:{server.server_port}")
    doc = folder / "审查复验.md"
    original = source.replace("\n", "\r\n").encode("utf-8-sig")
    doc.write_bytes(original)
    app = Postil(exe, folder / "data")
    try:
        view = View(app, doc)
        test_selection(view, original)
        test_tables(view, requests)
        test_figures(view)
        test_charts(view, folder, jar, use_word)
        assert doc.read_bytes() == original
    finally:
        app.kill()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--jar", type=Path, help="本机 PlantUML JAR，指定后同时验证第五种引擎和源码元数据")
    parser.add_argument("--word", action="store_true", help="在本机 Microsoft Word 中检查 SVG")
    a = parser.parse_args()
    run(a.exe.resolve(), a.work.resolve(), a.jar and a.jar.resolve(), a.word)
