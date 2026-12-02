"""V0.7.16 Word 审查回归，在 Windows 便携包上核对 Word 结构和资源。"""
import argparse
import hashlib
import json
import posixpath
import subprocess
import tempfile
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from lxml import etree
from PIL import Image
from driver import CREATE_NO_WINDOW, Postil

NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
      "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"}

TEXT = """# Index

[TOC]

[跳第二节](#结果-1) 和 [普通链接](https://example.org/manual)

[![图片链接](local.png)](https://example.org/image-target)

## 结果

<table><thead><tr><th colspan="2">Batch</th><th>Price</th></tr></thead><tbody><tr><td rowspan="2">Group A</td><td>One</td><td>20</td></tr><tr><td>Two</td><td>30</td></tr></tbody></table>

## 结果

<div style="display:none"><p>HIDDEN_SAMPLE</p></div>

<div style="visibility:hidden">HIDDEN_PARENT<span style="visibility:visible">VISIBLE_CHILD</span></div>

<div style="opacity:0"><p>HIDDEN_OPACITY</p></div>

<details><summary>展开细节</summary><p>VISIBLE_DETAILS</p></details>

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="#0627ec"/></svg>

Status ==critical==!

- Outer

  3. First
  4. Second
- Next
  1. Restart
- Last

![parent](../徽标.png)

![outside](../../outside.png)

"""

def fixture(root):
    workspace = root / "project"
    chapter = workspace / "chapter"
    chapter.mkdir(parents=True)
    for path, color in [(workspace / "徽标.png", "green"), (chapter / "local.png", "orange"),
                        (root / "outside.png", "black"), (root / "old.png", "pink")]:
        Image.new("RGB", (32, 18), color).save(path)
    template = root / "样例模板.docx"
    d = Document()
    d.add_paragraph("模板引言", style="Quote")
    sample = d.add_paragraph("模板普通段落").runs[0]
    d.add_comment(sample, text="PRIVATE_REVIEW_SAMPLE", author="TEMPLATE_AUTHOR")
    d.add_paragraph("模板正文样例", style="Body Text")
    d.add_picture(str(root / "old.png"))
    d.add_picture(str(workspace / "徽标.png"))
    d.sections[0].header.paragraphs[0].add_run("保留页眉").add_picture(str(workspace / "徽标.png"))
    d.save(template)
    src = chapter / "review.md"
    src.write_text(TEXT + "正文段落。\n\n" * 240 +
                   '<img loading="lazy" src="local.png" alt="lazy-last">', encoding="utf-8")
    return workspace, src, template

def verify(path, root):
    d = Document(path)
    paragraphs = {p.text: p for p in d.paragraphs}
    assert 'VISIBLE_DETAILS' in paragraphs and any('VISIBLE_CHILD' in t for t in paragraphs)
    p = paragraphs['Status critical!']
    assert p.style.name == 'Body Text'
    assert [r.text for r in p.runs if r.font.highlight_color is not None] == ['critical']
    assert '[图片缺失：outside]' in paragraphs
    with ZipFile(path) as z:
        assert z.testzip() is None
        names = set(z.namelist())
        types = etree.fromstring(z.read('[Content_Types].xml'))
        assert all(part.lstrip('/') in names for part in types.xpath('*/@PartName'))
        for name in names:
            if not name.endswith('.rels'):
                continue
            directory = posixpath.dirname(posixpath.dirname(name))
            for rel in etree.fromstring(z.read(name)):
                if rel.get('TargetMode') != 'External':
                    target = posixpath.normpath(posixpath.join(directory, rel.get('Target'))).lstrip('/')
                    assert target in names, (name,target)
        all_bytes = [z.read(n) for n in z.namelist()]
        assert not any(b'PRIVATE_REVIEW_SAMPLE' in v or b'TEMPLATE_AUTHOR' in v for v in all_bytes)
        assert (root / "old.png").read_bytes() not in all_bytes
        header = d.sections[0].header
        assert header.paragraphs[0].text == "保留页眉"
        assert any(r.target_part.blob == (root / 'project/徽标.png').read_bytes()
                   for r in header.part.rels.values() if r.reltype.endswith('/image'))
        xml = etree.fromstring(z.read("word/document.xml"))
        def xp(q):
            return xml.xpath(q, namespaces=NS)
        assert not any('HIDDEN_' in t for t in xp('//w:t/text()'))
        assert xp('//w:gridSpan/@w:val') == ['2']
        assert xp('//w:vMerge/@w:val') == ['restart', 'continue']
        assert xp('//w:tr[3]/w:tc[3]//w:t/text()') == ['30']
        bookmarks = xp('//w:bookmarkStart/@w:name')
        targets = xp('//w:hyperlink/@w:anchor')
        assert len(bookmarks) == 3 and set(targets) == set(bookmarks)
        assert xp('//w:hyperlink[w:r/w:t="跳第二节"]/@w:anchor') == [bookmarks[-1]]
        ids = xp('//w:hyperlink[.//w:drawing]/@r:id')
        assert len(ids) == 1 and d.part.rels[ids[0]].target_ref == 'https://example.org/image-target'
        labels = xp('//wp:docPr/@descr')
        assert 'parent' in labels and 'lazy-last' in labels and '图表' in labels
        svg = next(s for s in d.inline_shapes if s._inline.docPr.get('descr') == '图表')
        image = d.part.related_parts[svg._inline.graphic.graphicData.pic.blipFill.blip.embed]
        im = Image.open(BytesIO(image.blob)).convert('RGB')
        assert im.width >= 20 and im.getpixel((im.width//2, im.height//2)) == (6,39,236)
        levels = {p.text.strip(): p._p.xpath('./w:pPr/w:numPr/w:ilvl/@w:val') for p in d.paragraphs}
        for text, level in [('Outer','0'), ('First','1'), ('Second','1'), ('Next','0'), ('Restart','1')]:
            assert levels.get(text) == [level], (text,levels.get(text))

def word_verify(path, exe, src, template, workspace, env):
    import win32com.client
    word = win32com.client.DispatchEx('Word.Application')
    word.Visible = False
    word.DisplayAlerts = 0
    try:
        d = word.Documents.Open(str(path), ReadOnly=True, AddToRecentFiles=False, Visible=False, OpenAndRepair=False)
        try:
            assert d.Comments.Count == 0
            # Word 的 ColumnIndex 对横向合并后的表头使用行内序号；实际版面的横坐标能区分错列。
            d.Repaginate()
            cells = {}
            for cell in d.Tables(1).Range.Cells:
                start = cell.Range.Duplicate
                start.Collapse(1)
                cells[cell.Range.Text.rstrip('\r\x07')] = (cell.ColumnIndex,start.Information(5))
            assert cells['20'][0] == cells['30'][0] == 3, cells
            assert cells['Price'][1] == cells['20'][1] == cells['30'][1] > cells['Two'][1], cells
            expected = {'Outer': (1,'•'), 'First': (2,'3.'), 'Second': (2,'4.'),
                        'Next': (1,'•'), 'Restart': (2,'1.'), 'Last': (1,'•')}
            actual = {}
            for p in d.ListParagraphs:
                text = p.Range.Text.strip()
                if text in expected:
                    fmt = p.Range.ListFormat
                    actual[text] = (fmt.ListLevelNumber,fmt.ListString)
            assert actual == expected, actual
            links = list(d.Hyperlinks)
            assert any(link.Address == 'https://example.org/image-target' for link in links)
            internal = [link for link in links if link.SubAddress]
            assert len(internal) == 4
            assert all(d.Bookmarks.Exists(link.SubAddress) for link in internal)
            target = next(l.SubAddress for l in internal if l.TextToDisplay == '跳第二节')
            bookmark = d.Bookmarks(target).Range
            assert bookmark.Start >= d.Tables(1).Range.End and bookmark.Text == '结果'
            # 在本次隐藏的 Word 实例内编辑，直接验证正常回车续写的层级与编号。
            insertion = next(p.Range.Duplicate for p in d.ListParagraphs if p.Range.Text.strip() == 'Second')
            insertion.End -= 1
            insertion.Collapse(0)
            insertion.Select()
            word.Selection.TypeParagraph()
            word.Selection.TypeText('Inserted')
            fmt = word.Selection.Paragraphs(1).Range.ListFormat
            assert (fmt.ListLevelNumber,fmt.ListString) == (2,'5.')
        finally:
            d.Close(False)
        # 检查真正由 Word 保存的 Strict 模板。settings.xml 会隐式引用脚注与尾注的分隔符。
        strict = path.with_name('Word-Strict.docx')
        sample = word.Documents.Open(str(template), ReadOnly=True, AddToRecentFiles=False, Visible=False)
        try:
            sample.Footnotes.Add(Range=sample.Range(1,1),Text='PRIVATE_FOOTNOTE')
            sample.Endnotes.Add(Range=sample.Range(2,2),Text='PRIVATE_ENDNOTE')
            sample.SaveAs2(str(strict),24,AddToRecentFiles=False)
        finally:
            sample.Close(False)
        strict_out = path.with_name('Word-Strict-out.docx')
        cmd = subprocess.run([exe,'export',src,'--to','docx','--template',strict,'--output',strict_out],
                             cwd=workspace,env=env,capture_output=True,timeout=90,creationflags=CREATE_NO_WINDOW)
        assert cmd.returncode == 0, cmd.stderr
        with ZipFile(strict_out) as z:
            for kind in ('footnotes','endnotes'):
                notes = etree.fromstring(z.read(f'word/{kind}.xml'))
                assert 'separator' in notes.xpath('*/@*[local-name()="type"]')
                assert not any('PRIVATE_' in text for text in notes.itertext())
        d = word.Documents.Open(str(strict_out),ReadOnly=True,AddToRecentFiles=False,Visible=False,OpenAndRepair=False)
        try:
            assert d.Footnotes.Count == d.Endnotes.Count == d.Comments.Count == 0
            assert d.Tables.Count == 1
        finally:
            d.Close(False)
    finally:
        word.Quit()

def run(exe, work, use_word):
    work.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix='docx-review-', dir=work))
    workspace, src, template = fixture(root)
    app = Postil(exe, root / "data")
    before = [hashlib.sha256(p.read_bytes()).digest() for p in (src,template)]
    out = root / 'cli.docx'
    env = app.env()
    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    proc = subprocess.run([exe,'export',src,'--to','docx','--template',template,'--output',out],
                          cwd=workspace,env=env,capture_output=True,timeout=90,creationflags=CREATE_NO_WINDOW)
    assert proc.returncode == 0, (proc.stdout,proc.stderr)
    verify(out,root)
    print('PASS CLI 模板裁剪、合并格、正文过滤、三种图片、样式、书签、图片链接、列表和高亮',flush=True)
    # 从项目外启动 CLI 时，可使用这份文档所属的已保存桌面工作区。
    elsewhere = root / 'elsewhere'
    elsewhere.mkdir()
    saved = root / 'saved-data'
    saved.mkdir()
    (saved/'session.json').write_text(json.dumps({'windows':[{'workspace':str(workspace)}]}),encoding='utf-8')
    images = src.with_name('resources.md')
    images.write_text('![parent](../徽标.png)\n\n![outside](../../outside.png)',encoding='utf-8')
    proc = subprocess.run([exe,'export',images,'--to','docx'],cwd=elsewhere,
                          env={**env,'POSTIL_DATA_DIR':str(saved)},capture_output=True,timeout=60,
                          creationflags=CREATE_NO_WINDOW)
    assert proc.returncode == 0, proc.stderr
    saved_doc = Document(images.with_suffix('.docx'))
    assert len(saved_doc.inline_shapes)==1 and saved_doc.paragraphs[-1].text=='[图片缺失：outside]'
    if use_word:
        word_verify(out,exe,src,template,workspace,env)
        print('PASS Microsoft Word 合并格、书签、图片链接、原生续号及 Strict 模板脚注分隔符',flush=True)
    try:
        app.launch(str(workspace),str(src))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page,src.name)
        gui = root / 'gui.docx'
        assert page.evaluate("(o)=>__postil.exportDocx(o)",{'path':str(gui),'template':str(template)})
        verify(gui,root)
        assert page.locator('article.content details[open]').count() == 0
        assert page.locator('article.content img[alt="lazy-last"]').get_attribute('loading') == 'lazy'
        print('PASS 桌面导出、折叠状态与懒加载属性恢复',flush=True)
    finally:
        app.kill()
    assert [hashlib.sha256(p.read_bytes()).digest() for p in (src,template)] == before

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe',type=Path,required=True)
    parser.add_argument('--work',type=Path,required=True)
    parser.add_argument('--word',action='store_true')
    args = parser.parse_args()
    run(args.exe.resolve(),args.work.resolve(),args.word)
