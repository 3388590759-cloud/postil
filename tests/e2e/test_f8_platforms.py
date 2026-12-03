"""F8-04～06。真实菜单与保存对话框，剪贴板默认使用隔离的内存出口。"""
import argparse
import base64
import csv
import io
import tempfile
from pathlib import Path
from xml.etree import ElementTree as ET

from lxml import html
from PIL import Image
from driver import Postil, ROOT, wait_for
from test_f8_docx import confirm_native_save


SOURCE = """# 分发验收

**只复制这几个字**，其余正文。

> [!NOTE]- 折叠提示
> 正文含**强调**和公式 $x^2$。

~~~python
def add(x):
    return x + 1
~~~

<table><thead><tr><th>类别</th><th colspan="2">数据</th></tr></thead><tbody><tr><td rowspan="2">甲</td><td>左</td><td>引号"与<br>换行</td></tr><tr><td>乙</td><td>末列</td></tr></tbody></table>

| 另一张表 | 数量 |
| --- | --- |
| 仅此表中 | 19 |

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
{"xAxis":{"data":["甲","乙"]},"yAxis":{},"series":[{"type":"bar","data":[4,9]}]}
~~~

~~~plantuml
@startuml
Alice -> Bob : 核对
@enduml
~~~

<span hidden>隐藏内部信息</span>
<p style="visibility:hidden">不可见正文<span style="visibility:visible">可见子项</span></p>
<!-- @postil 不应出现在粘贴内容 -->

~~~echarts
{错误的图表配置}
~~~
"""

WIDE = ("| " + " | ".join("长表头" + str(i) for i in range(18)) + " |\n"
        + "| " + " | ".join(["---"] * 18) + " |\n"
        + "| " + " | ".join(["长表数据"] * 17 + ['<strong style="background-color:#ee2311">最右列</strong>']) + " |\n")


def png(data):
    with Image.open(io.BytesIO(data)) as image:
        assert image.format == "PNG" and min(image.size) > 12, image.size
        assert len(image.convert("RGB").getcolors(image.width * image.height)) > 8
        return image.size


def run(exe, work, jar):
    work.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="platforms-", dir=work))
    doc = folder / "审阅.md"
    original = (SOURCE + "\n" + WIDE).replace("\n", "\r\n").encode("utf-8-sig")
    doc.write_bytes(original)
    app = Postil(exe, folder / "data")
    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        body = page.locator(".doc.active .content")
        menu = page.locator("body > #menu")
        page.evaluate("() => __postil.useExportClipboard(item => { window.copied = item; })")
        if jar:
            page.evaluate("jar => __postil.setSettings({plantuml:{mode:'local',jar}})", str(jar))
        page.evaluate("() => __postil.drawAllDiagrams()")

        def copied():
            return wait_for(lambda: page.evaluate("() => !__postil.exportState().busy && window.copied"),
                            timeout=30, what="复制完成")

        def platform(name):
            page.evaluate("window.copied = null")
            page.locator("#export-btn").click()
            menu.get_by_text("复制到平台…", exact=True).click()
            menu.get_by_text(name, exact=True).click()
            return copied()

        def action(target, label):
            page.evaluate("window.copied = null")
            target.click(button="right", position={"x": 4, "y": 4})
            menu.get_by_text(label, exact=True).click()

        for name in ("微信公众号", "飞书", "钉钉", "Notion"):
            item = platform(name)
            tree = html.fragment_fromstring(item["html"])
            assert not item["selection"] and len(tree.xpath(".//table")) == 3
            assert tree.xpath(".//td[@rowspan='2']") and tree.xpath(".//th[@colspan='2']")
            assert tree.xpath(".//pre/code")[0].text_content() == "def add(x):\n    return x + 1"
            assert tree.xpath(".//strong[text()='折叠提示']") and "正文含" in item["text"]
            assert not tree.xpath(".//details|.//button|.//svg|.//*[@data-rid]")
            assert "隐藏内部信息" not in item["html"] and "不应出现在粘贴内容" not in item["html"]
            assert "不可见正文" not in item["html"] and "可见子项" in item["text"]
            assert "{错误的图表配置}" in item["text"]
            images = tree.xpath(".//img[@alt='图表']/@src")
            assert len(images) == (5 if jar else 4), (name, len(images))
            for image in images:
                assert image.startswith("data:image/png;base64,")
                png(base64.b64decode(image.split(",")[1]))
            if name == "微信公众号":
                assert tree.tag == "section" and tree.xpath(".//section[@style]")
                assert all("100%" in t.get("style") for t in tree.xpath(".//table"))
            else:
                assert tree.xpath(".//blockquote") and tree.xpath(".//pre/code[@class='language-python']")
            assert not body.locator("details").first.evaluate("n => n.open")
        print("PASS 四个平台全文、折叠卡片、代码缩进、合并表、图表 PNG 与隐藏信息剔除", flush=True)

        body.get_by_text("只复制这几个字", exact=True).evaluate("""n => {
          const r=document.createRange(); r.selectNodeContents(n);
          getSelection().removeAllRanges(); getSelection().addRange(r);
        }""")
        for name in ("微信公众号", "飞书", "钉钉", "Notion"):
            item = platform(name)
            assert item["selection"] and item["text"].strip() == "只复制这几个字", name
            assert html.fragment_fromstring(item["html"]).xpath(".//strong")
        page.evaluate("getSelection().removeAllRanges()")
        print("PASS 四个平台从顶栏选择后保留选区、加粗和纯文本", flush=True)

        target = body.locator("table").first.locator("td").first
        action(target, "复制表格为 TSV")
        records = list(csv.reader(io.StringIO(copied()["data"]), delimiter="\t"))
        assert records == [["类别","数据",""],["甲","左",'引号"与\n换行'],["","乙","末列"]], records
        action(body.locator("table").nth(1).locator("td").first, "复制表格为 TSV")
        assert copied()["data"] == "另一张表\t数量\r\n仅此表中\t19"
        print("PASS TSV 独立选表、合并行列占位、引号和格内换行", flush=True)

        for fmt in ("PNG","SVG"):
            action(target, "复制表格为 " + fmt)
            data = copied()["data"]
            if fmt == "PNG":
                size = png(base64.b64decode(data))
            else:
                root = ET.fromstring(data)
                assert "末列" in "".join(root.itertext()) and "仅此表中" not in data
                fallback = root.find(".//{*}image").get("{http://www.w3.org/1999/xlink}href")
                assert png(base64.b64decode(fallback.split(",")[1])) == size
            action(target, f"表格另存为 {fmt}…")
            confirm_native_save(app, "另存为 " + fmt)
            saved = wait_for(lambda: next(folder.glob("审阅-表格*." + fmt.lower()), None), what="保存表格")
            if fmt == "PNG":
                width, height = png(saved.read_bytes())
                assert width == size[0] and height > size[1], (size, width, height)
            else:
                xml = saved.read_text(encoding="utf-8")
                assert ET.fromstring(xml).tag.endswith("}svg") and "Made with Postil" in xml
                # 浏览器实际解码最终 SVG（包括 switch 的选择），检查表格不是空白。
                raster = page.evaluate("""async xml => {
                  const img = new Image();
                  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
                  await img.decode();
                  const canvas = document.createElement('canvas');
                  canvas.width = img.width; canvas.height = img.height;
                  canvas.getContext('2d').drawImage(img, 0, 0);
                  return canvas.toDataURL().split(',')[1];
                }""", xml)
                png(base64.b64decode(raster))
        print("PASS 表格 PNG/SVG 复制、原生另存为、独立文件和 SVG 后备图像", flush=True)

        wide = body.locator("table").last
        action(wide.locator("td").first, "复制表格为 PNG")
        wide_image = Image.open(io.BytesIO(base64.b64decode(copied()["data"]))).convert("RGB")
        right = wide_image.crop((wide_image.width * 3 // 4, 0, wide_image.width, wide_image.height))
        assert (238, 35, 17) in {color for _, color in right.getcolors(right.width * right.height)}
        print("PASS 18 列宽表输出保留最右列内容和底色", flush=True)

        figures = body.locator(".mermaid-block")
        for index in range(5 if jar else 4):
            figure = figures.nth(index).locator(".mermaid-svg")
            action(figure, "复制图表为 PNG")
            png(base64.b64decode(copied()["data"]))
            action(figure, "复制图表为 SVG")
            svg = copied()["data"]
            assert ET.fromstring(svg).get("viewBox") and "chart-hits" not in svg and "data-rid" not in svg
        for fmt in ("PNG","SVG"):
            action(figures.first.locator(".mermaid-svg"), f"图表另存为 {fmt}…")
            confirm_native_save(app, "另存为 " + fmt)
            saved = wait_for(lambda: next(folder.glob("审阅-图表*." + fmt.lower()), None))
            if fmt == "PNG": png(saved.read_bytes())
            else: assert "签发" in saved.read_text(encoding="utf-8")
        action(figures.nth(1).locator(".mermaid-svg"), "图表另存为 SVG…")
        confirm_native_save(app, "另存为 SVG", cancel=True)
        wait_for(lambda: not page.evaluate("() => __postil.exportState().busy"))
        assert len(list(folder.glob("*.svg"))) == 2 and doc.read_bytes() == original and not errors, errors
        print("PASS 各图表引擎 PNG/SVG、原生保存和取消、原文逐字节一致", flush=True)

        action(figures.last.locator(".mermaid-error"), "复制图表为 PNG")
        wait_for(lambda: "尚未成功绘制" in page.locator("body > #toast").inner_text())
        assert not page.evaluate("window.copied")
        page.evaluate("""async () => {
          await __postil.setMode('source');
          const ed = await __postil.mgr.active().view.ensureEditor();
          ed.applyChange(ed.doc.length, ed.doc.length, '\\n仅在编辑草稿中。\\n');
          __postil.setSchemeForTest('dark');
        }""")
        assert "仅在编辑草稿中。" in platform("微信公众号")["text"]
        assert page.evaluate("document.documentElement.dataset.scheme") == "dark"
        assert doc.read_bytes() == original and not errors, errors
        print("PASS 错图不覆盖剪贴板、源码草稿导出、暗色恢复与原文保护", flush=True)
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--jar", type=Path, help="可选本机 PlantUML JAR，同时验证第五种图表")
    args = parser.parse_args()
    run(args.exe.resolve(), args.work.resolve(), args.jar and args.jar.resolve())
