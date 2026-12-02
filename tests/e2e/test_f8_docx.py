"""F8-02/03：在便携包的 GUI 与无界面 CLI 中导出可编辑 Word，并从独立的 DOCX 读取器验证。"""
import argparse
import hashlib
import subprocess
import tempfile
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from docx.enum.style import WD_STYLE_TYPE
from docx.shared import Cm, RGBColor
from lxml import etree
from PIL import Image, ImageDraw
from driver import Postil, CREATE_NO_WINDOW, wait_for

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W, "m": "http://schemas.openxmlformats.org/officeDocument/2006/math"}
TEXT = """# 交付记录

本次**检查**含行内公式 $x^2$ 和[使用说明](https://example.org/manual)。

## 核对结果

3. 第一组
4. 第二组
   - 子项

| 检查项 | 结论 |
| --- | --- |
| 中文排版 | 完成 |

~~~python
print("甲")
    print("乙")
~~~

~~~mermaid
flowchart LR
 A[接收] --> B[核对]
~~~

$$
\\frac{a}{\\sqrt{b}}
$$

![测试图片](图.png)

<!-- @postil internal-note-for-test -->
"""

def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

def fixture(directory):
    image = Image.new("RGB", (125, 40), "white")
    ImageDraw.Draw(image).rectangle((3, 5, 120, 35), fill="#387e79")
    image.save(directory / "图.png")
    doc = Document()
    section = doc.sections[0]
    section.left_margin = Cm(3.1)
    section.header.paragraphs[0].text = "样例公司 · 文件控制"
    section.header.paragraphs[0].add_run().add_picture(str(directory / "图.png"), width=Cm(1.2))
    section.footer.paragraphs[0].text = "技术资料 · 受控副本"
    for style, base, color in [("公司标题", "Heading 1", "006A6A"), ("公司正文", "Body Text", "242424")]:
        s = doc.styles.add_style(style, WD_STYLE_TYPE.PARAGRAPH)
        s.base_style = doc.styles[base]
        s.font.color.rgb = RGBColor.from_string(color)
        doc.add_paragraph("模板示例应被替换", style=s)
    table = doc.add_table(1, 1)
    table.style = "Light Shading Accent 1"
    table.cell(0, 0).text = "模板表格"
    path = directory / "公司模板.docx"
    doc.save(path)
    return path

def structure(path, math):
    doc = Document(path)
    assert len(doc.tables) == 1
    assert doc.tables[0].cell(1, 0).text == "中文排版"
    with ZipFile(path) as z:
        assert z.testzip() is None
        xml = etree.fromstring(z.read("word/document.xml"))
        xp = lambda s: xml.xpath(s, namespaces=NS)
        texts = "".join(xp("//w:t/text()"))
        assert "internal-note-for-test" not in texts and "模板示例" not in texts
        assert xp("//w:p[w:pPr/w:pStyle/@w:val='Code']/w:r/w:br")
        assert '    print("乙")' in texts and "复制" not in texts
        assert len(xp("//w:numPr")) == 3
        assert len(xp("//w:hyperlink")) == 1
        assert xp("//w:trPr/w:tblHeader") and xp("//w:b")
        numbering = etree.fromstring(z.read("word/numbering.xml"))
        assert numbering.xpath('//w:lvl/w:start/@w:val', namespaces=NS).count("3") >= 1
        if math == "office":
            assert len(xp("//m:oMath")) == 2 and xp("//m:f") and xp("//m:rad") and xp("//m:sSup")
        else:
            assert not xp("//m:oMath")
        images = [n for n in z.namelist() if n.startswith("word/media/postil-")]
        assert len(images) == (2 if math == "office" else 4), images
        for item in images:
            im = Image.open(BytesIO(z.read(item))).convert("RGB")
            assert im.width > 6 and im.height > 6 and len(im.getcolors(im.width * im.height)) > 1, item
        return xml

def confirm_native_save(app, title="导出 Word", cancel=False):
    """仅向本次 Postil 的文件对话框发送窗口消息，无需切换桌面或模拟全局输入。"""
    import win32con
    import win32gui
    import win32process

    def dialog():
        hits = []
        def collect(hwnd, _):
            if (win32process.GetWindowThreadProcessId(hwnd)[1] == app.proc.pid
                    and win32gui.GetClassName(hwnd) == "#32770"
                    and win32gui.GetWindowText(hwnd) == title):
                hits.append(hwnd)
            return True
        win32gui.EnumWindows(collect, None)
        return hits[0] if hits else None

    hwnd = wait_for(dialog, timeout=12, what=title + " 文件对话框")
    def filename_field():
        edits = []
        def collect_edit(child, _):
            if (win32gui.GetClassName(child) == "Edit"
                    and win32gui.GetDlgCtrlID(child) == 1001
                    and win32gui.GetClassName(win32gui.GetParent(child)) == "ComboBox"):
                edits.append(child)
            return True
        win32gui.EnumChildWindows(hwnd, collect_edit, None)
        return edits[0] if len(edits) == 1 else None
    wait_for(filename_field, timeout=12, what="文件名输入框")
    button = win32con.IDCANCEL if cancel else win32con.IDOK
    win32gui.PostMessage(win32gui.GetDlgItem(hwnd, button), win32con.BM_CLICK, 0, 0)

def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="word-", dir=work))
    app = Postil(exe, work / "data")
    src = work / "中文 报告.md"
    src.write_bytes(b"\xef\xbb\xbf" + TEXT.replace("\n", "\r\n").encode())
    template = fixture(work)
    before = digest(src), digest(template)
    def cli(*args, ok=True):
        env = app.env()
        env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
        p = subprocess.run([exe, "export", src, "--to", "docx", *map(str,args)], cwd=work, env=env,
                           capture_output=True, timeout=75, creationflags=CREATE_NO_WINDOW)
        assert p.returncode == (0 if ok else 2), (p.stdout, p.stderr)
        return p
    cli()
    simple = src.with_suffix(".docx")
    structure(simple, "image")
    assert not (app.data_dir / "session.json").exists()
    print("PASS CLI 简洁样式、中文与原生段落/列表/表格/代码、图与公式独立嵌入", flush=True)
    custom = work / "模板导出.docx"
    cli("--template",template,"--output",custom,"--math","office")
    structure(custom, "office")
    custom_doc = Document(custom)
    template_doc = Document(template)
    assert custom_doc.paragraphs[0].style.name == "公司标题" and custom_doc.paragraphs[1].style.name == "公司正文"
    assert custom_doc.tables[0].style.name == template_doc.tables[0].style.name
    assert custom_doc.sections[0].left_margin == template_doc.sections[0].left_margin
    with ZipFile(custom) as out, ZipFile(template) as old:
        for part in ("word/header1.xml","word/footer1.xml","word/_rels/header1.xml.rels","word/media/image1.png","word/theme/theme1.xml"):
            assert out.read(part) == old.read(part), part
    print("PASS 自定义样式与底包、页眉 Logo/页脚/页边距、可编辑分式根式和上下标", flush=True)
    strict = work / "Strict.docx"
    strict_w = W.replace("schemas.openxmlformats.org","purl.oclc.org/ooxml").replace("/2006/","/")
    with ZipFile(template) as z, ZipFile(strict, "w") as dest:
        for item in z.infolist():
            data = z.read(item)
            if item.filename.endswith((".xml",".rels")):
                for family in ("wordprocessingml","drawingml","officeDocument"):
                    data = data.replace(f"http://schemas.openxmlformats.org/{family}/2006/".encode(),
                                        f"http://purl.oclc.org/ooxml/{family}/".encode())
            dest.writestr(item,data)
    strict_out = work / "Strict输出.docx"
    cli("--template",strict,"--output",strict_out,"--math","office")
    with ZipFile(strict_out) as z:
        root=etree.fromstring(z.read("word/document.xml"))
        assert root.tag == "{"+strict_w+"}document"
        assert root.xpath("count(//s:tbl)", namespaces={"s":strict_w}) == 1
        assert W.encode() not in z.read("word/styles.xml") and W.encode() not in z.read("word/numbering.xml")
    print("PASS Strict 模板维持正文、样式和编号的严格命名空间",flush=True)
    bad = work / "损坏.docx"
    bad.write_bytes(b"invalid")
    old_hash = digest(custom)
    cli("--template",bad,"--output",custom,ok=False)
    cli("--template",template,"--output",template,ok=False)
    cli("--output",src,ok=False)
    assert digest(custom) == old_hash and (digest(src),digest(template)) == before
    print("PASS 模板损坏、模板同名和源文件同名均安全退出，目标原有内容保留", flush=True)
    try:
        gui_src = work / "正式.md"
        gui_src.write_bytes(src.read_bytes())
        app.launch(str(gui_src))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, gui_src.name)
        page.click("#export-btn")
        page.get_by_text("导出 Word 文档…",exact=True).click()
        dlg = page.get_by_role("dialog", name="导出 Word 文档")
        dlg.locator("select").select_option("formal")
        dlg.get_by_role("button",name="取消").click()
        wait_for(lambda: not page.evaluate("() => __postil.exportState().busy"))
        formal = work / "正式.docx"
        page.evaluate("""async () => {await __postil.setMode('source'); const v=__postil.mgr.active().view;
          const ed=await v.ensureEditor(); ed.applyChange(ed.doc.length,ed.doc.length,'\\n仅在草稿中。\\n');}""")
        page.click("#export-btn")
        page.get_by_text("导出 Word 文档…",exact=True).click()
        dlg.locator("select").select_option("formal")
        dlg.get_by_role("button",name="选择保存位置…").click()
        confirm_native_save(app)
        wait_for(lambda: formal.is_file(),timeout=30,what="菜单导出正式样式")
        structure(formal,"image")
        assert "仅在草稿中。" in [p.text for p in Document(formal).paragraphs]
        assert Document(formal).styles["Normal"].font.name != Document(simple).styles["Normal"].font.name
        assert Postil.active(page)["mode"] == "source" and digest(gui_src) == before[0]
        assert (digest(src),digest(template)) == before
        page.click("#export-btn")
        page.get_by_text("导出 Word 文档…",exact=True).click()
        assert dlg.locator("select").input_value()=="formal"
        dlg.get_by_role("button",name="取消").click()
        print("PASS 菜单导出正式样式、记住选择、未保存草稿、源码模式恢复及原文保真",flush=True)
    finally:
        app.kill()

if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--exe",type=Path,required=True)
    parser.add_argument("--work",type=Path,required=True)
    args=parser.parse_args()
    run(args.exe.resolve(),args.work.resolve())
