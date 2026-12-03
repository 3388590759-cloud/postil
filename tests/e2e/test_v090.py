"""0.9 candidate acceptance against an isolated Windows application and exported files."""
import argparse
import json
import subprocess
import time
import zipfile
from pathlib import Path

import pymupdf
from PIL import Image

from driver import CREATE_NO_WINDOW, Postil, ROOT, wait_for
from test_f8_docx import confirm_native_save
from test_f8_layout import begin, result, save


def settings(page, patch):
    page.evaluate("patch => __postil.setSettings(patch)", patch)


def pdf_text(path):
    with pymupdf.open(path) as pdf:
        return "\n".join(page.get_text() for page in pdf)


def cli(app, source, fmt, path, expected=0, extra=()):
    env = app.env()
    # Match a separate terminal while the desktop harness owns its CDP port.
    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    proc = subprocess.run(
        [str(app.exe), "export", str(source), "--to", fmt, "--output", str(path), *extra],
        cwd=source.parent, env=env, capture_output=True, encoding="utf-8", errors="replace",
        timeout=75, creationflags=CREATE_NO_WINDOW,
    )
    assert proc.returncode == expected, (fmt, proc.returncode, proc.stdout, proc.stderr[-2500:])
    return Path(proc.stdout.strip()) if expected == 0 else proc.stderr


def cli_exports(app, work, source):
    original = source.read_bytes()
    outputs = {fmt: cli(app, source, fmt, work / f"无界面输出.{fmt}") for fmt in ("pdf", "html", "png", "docx")}
    assert all(path.is_file() for path in outputs.values())
    assert "Mixed-script preview" in pdf_text(outputs["pdf"])
    html = outputs["html"].read_text(encoding="utf-8")
    assert "data:image/png;base64," in html and 'asset.localhost' not in html
    assert "Made with Postil" in html
    with Image.open(outputs["png"]) as image:
        assert image.width > 500 and image.height > 200
        assert image.convert("RGB").getextrema()[0][0] < 200
    with zipfile.ZipFile(outputs["docx"]) as archive:
        assert b"Made with Postil" in archive.read("word/document.xml")
    assert "不能覆盖" in cli(app, source, "html", source, expected=2)
    assert "--template" in cli(app, source, "pdf", work / "invalid.pdf", expected=2,
                               extra=("--template", "missing.docx"))
    assert not (work / "invalid.pdf").exists()
    assert source.read_bytes() == original


def layout_and_keys(page, source):
    original = source.read_bytes()
    measured = page.locator(".doc.active .content p").first.evaluate("""p => {
      const range = document.createRange();
      range.selectNodeContents(p);
      const spaced = range.getBoundingClientRect().width;
      const trim = getComputedStyle(p).getPropertyValue('text-spacing-trim');
      p.style.textAutospace = 'no-autospace';
      const compact = range.getBoundingClientRect().width;
      p.style.removeProperty('text-autospace');
      return { spaced, compact, trim, code: getComputedStyle(document.querySelector('.doc.active .content code')).textAutospace };
    }""")
    assert measured["spaced"] > measured["compact"] and measured["trim"] == "trim-start", measured
    assert measured["code"] == "no-autospace", measured
    print("PASS F2-13 中英文及数字留白、中文标点设置、代码排版", measured)

    requested = []
    page.on("request", lambda request: requested.append(request.url) if "127.0.0.1:1" in request.url else None)
    settings(page, {"privacy": {"remoteImages": False}})
    page.evaluate("""() => {
      const v = __postil.mgr.active().view;
      v.setText(v.text() + '\\n\\n![remote](http://127.0.0.1:1/image.png)\\n\\n' +
        '<span style="font-size: 1.4em; background-image: url(http://127.0.0.1:1/style.png)">Styled note</span>\\n');
    }""")
    notes = page.get_by_text("Styled note", exact=True)
    notes.wait_for()
    assert "font-size" in notes.get_attribute("style") and "background" not in notes.get_attribute("style")
    assert page.locator(".doc.active .content .katex [style]").count() > 5
    assert page.locator(".doc.active .content img[alt='local']").evaluate("img => img.naturalWidth") > 0
    assert not requested, requested
    page.evaluate("() => __postil.mgr.active().view.setText(__postil.mgr.active().view.data.text)")
    print("PASS F13 关闭远程图片后保留公式、字号和本地图片，远程地址无请求")

    before = page.locator(".doc.active").evaluate("e => +getComputedStyle(e).getPropertyValue('--zoom')")
    page.keyboard.press("Control+Shift+Equal")
    after = page.locator(".doc.active").evaluate("e => +getComputedStyle(e).getPropertyValue('--zoom')")
    assert after > before
    page.keyboard.press("Control+0")
    page.keyboard.press("Control+Equal")
    assert page.locator(".doc.active").evaluate("e => +getComputedStyle(e).getPropertyValue('--zoom')") > before
    settings(page, {"keys": {"bindings": {"bold": ["Ctrl+B", "Ctrl+Numpad1"]}}})
    page.evaluate("() => __postil.setMode('source')")
    editor = page.locator(".doc.active .cm-content")
    editor.wait_for()
    select = """() => {
      const editor = __postil.mgr.active().view.editor.view;
      const from = editor.state.doc.toString().indexOf('Mixed-script');
      editor.dispatch({ selection: { anchor: from, head: from + 5 } });
      editor.focus();
    }"""
    is_bold = "() => __postil.mgr.active().view.text().includes('**Mixed**-script')"
    for key in ("End", "1"):
        page.evaluate(select)
        editor.dispatch_event("keydown", {"code": "Numpad1", "key": key, "ctrlKey": True, "location": 3, "bubbles": True})
        assert page.evaluate(is_bold)
        page.keyboard.press("Control+Z")
    page.evaluate(select)
    editor.dispatch_event("keydown", {"code": "Digit1", "key": "1", "ctrlKey": True, "bubbles": True})
    assert not page.evaluate(is_bold)
    page.evaluate("() => __postil.mgr.active().view.editor.setReadOnly(true)")
    editor.dispatch_event("keydown", {"code": "Numpad1", "key": "End", "ctrlKey": True, "location": 3, "bubbles": True})
    assert not page.evaluate(is_bold)
    page.evaluate("() => { __postil.mgr.active().view.editor.setReadOnly(false); __postil.setMode('read'); }")
    assert source.read_bytes() == original
    print("PASS F13-02 默认缩放、小键盘两种键值、主键区区分和只读")


def comment_reports(app, page, source):
    ids = page.evaluate("""async () => {
      const cm = __postil.cm();
      const idx = cm.index();
      const pos = idx.text.indexOf('Mixed-script preview');
      const anchor = cm.anchorForRange(idx.range(pos, pos + 20)).anchor;
      const first = await cm.add({ scope: 'range', body: 'Marker-open', anchor });
      const second = await cm.add({ scope: 'range', body: 'Marker-resolved', anchor });
      await cm.reply(second, 'Marker-reply');
      await cm.resolve(second);
      const whole = await cm.add({ scope: 'document', body: 'Marker-whole-document' });
      const lost = await cm.add({ scope: 'range', body: 'Marker-lost',
        anchor: { quote: 'Removed material nowhere in the current document', line: 9999 } });
      return [first, second, whole, lost];
    }""")
    assert all(ids)
    sidecar = source.parent / ".postil" / (source.name + ".comments.json")
    original = source.read_bytes()
    saved_comments = sidecar.read_bytes()

    markers = page.locator(".doc.active .cm-comment-mark")
    for mode in ("source", "split"):
        page.evaluate("mode => __postil.setMode(mode)", mode)
        markers.first.wait_for()
        title = markers.first.get_attribute("title")
        assert "Marker-open" in title and "Marker-resolved" in title and markers.first.inner_text() == "2"
    page.evaluate("""() => {
      const v = __postil.mgr.active().view;
      v.editor.replaceText('New line before comments.\\n\\n' + v.text());
    }""")
    expected = page.evaluate("() => __postil.mgr.active().view.text().split('\\n').findIndex(line => line.includes('Mixed-script preview')) + 1")
    wait_for(lambda: page.evaluate("() => __postil.cm().reportRows()")[0]["line"] == expected, what="批注随新增行定位")
    page.evaluate("() => { const v=__postil.mgr.active().view; v.editor.replaceText(v.data.text); __postil.setMode('read'); }")
    print("PASS F4-06 源码与分屏同一行合并标记，编辑后位置更新")

    report = source.with_name(source.stem + ".comments.md")
    page.evaluate("() => { __postil.setCommentStatus('open'); window.commentsExport = __postil.cm().exportAll(); }")
    confirm_native_save(app, "导出全部批注", cancel=True)
    assert page.evaluate("window.commentsExport") is None and not report.exists()
    page.evaluate("() => { window.commentsExport = __postil.cm().exportAll(); }")
    confirm_native_save(app, "导出全部批注")
    wait_for(report.is_file)
    text = report.read_text(encoding="utf-8")
    assert all(note in text for note in ("Marker-open", "Marker-resolved", "Marker-reply", "Marker-whole-document", "Marker-lost", "已解决", "失位"))
    assert saved_comments == sidecar.read_bytes() and original == source.read_bytes()
    print("PASS F4-09 独立 Markdown 含已解决、待处理、回复及全文意见")

    plain = source.parent / "默认.pdf"
    assert page.evaluate("path => __postil.exportPdf(path)", str(plain))
    assert "Marker-open" not in pdf_text(plain)
    begin(page, "run", "exportPdf")
    checkbox = page.get_by_label("带批注导出（文末清单）")
    assert not checkbox.is_checked()
    checkbox.check()
    added = save(page, app, "导出 PDF")
    with pymupdf.open(added["path"]) as pdf:
        pages = [item.get_text() for item in pdf]
    assert all(note in pages[-1] for note in ("Marker-open", "Marker-resolved", "Marker-reply", "Marker-whole-document"))
    source.with_suffix(".pdf").unlink()
    begin(page, "run", "exportPdf")
    assert not checkbox.is_checked()
    page.keyboard.press("Escape")
    assert result(page) is None and page.locator(".pdf-comments").count() == 0
    assert original == source.read_bytes() and saved_comments == sidecar.read_bytes()
    print("PASS F8-11 默认 PDF 无批注，单次勾选后仅 PDF 文末有批注，取消清理")

    long_comment = "\n".join(f"Appendix row {number:03d} keeps its content across pages." for number in range(100))
    assert page.evaluate("body => __postil.cm().add({scope:'document', body})", long_comment)
    begin(page, "run", "exportPdf")
    checkbox.check()
    added = save(page, app, "导出 PDF")
    with pymupdf.open(added["path"]) as pdf:
        pages = [item.get_text() for item in pdf]
    assert len(pages) > 1 and "Appendix row 000" in "".join(pages[:-1]) and "Appendix row 099" in pages[-1]
    assert page.locator(".pdf-comments").count() == 0 and source.read_bytes() == original
    print("PASS F8-11 长清单跨页并保留末行，导出结束后清理临时节点")


def inline_and_source_fallback(app, page, docs):
    settings(page, {"comments": {"storage": "inline"}})
    inline = docs / "原文批注.md"
    inline.write_text(
        "# Inline report\n\n"
        "<!-- @postil id=c_inline_v090 kind=comment status=open\n"
        "quote: Tagged paragraph\n[Reviewer 2026-12-03T01:00:00+08:00] Inline-appendix-only\n-->\n"
        "Tagged paragraph appears in the original Markdown.\n",
        encoding="utf-8",
    )
    before = inline.read_bytes()
    assert app.send(str(inline))[0] == 0
    Postil.wait_loaded(page, inline.name)
    wait_for(lambda: page.evaluate("() => __postil.comments()?.counts.total") == 1, what="原文批注载入")
    assert page.evaluate("() => __postil.cm().storage") == "inline"
    plain = docs / "原文无批注.pdf"
    assert page.evaluate("path => __postil.exportPdf(path)", str(plain))
    assert "Inline-appendix-only" not in pdf_text(plain)
    begin(page, "run", "exportPdf")
    page.get_by_label("带批注导出（文末清单）").check()
    added = save(page, app, "导出 PDF")
    assert "Inline-appendix-only" in pdf_text(added["path"])
    assert inline.read_bytes() == before
    print("PASS F8-11 原文批注默认不进入 PDF，勾选后写入成品")

    page.evaluate("() => __postil.setMode('source')")
    page.locator(".doc.active .cm-comment-mark").first.wait_for()
    # Cross the source-only deferral threshold in a single edit. No preview is
    # rebuilt and the source-side locator must still find the new line.
    page.evaluate("""() => {
      const v = __postil.mgr.active().view;
      v.editor.replaceText('First new line.\\n\\n' + v.text() + '\\n' + 'Filler outside the visible source view.\\n'.repeat(14000));
      v.editor.setCommentMarkers([]);
      v.editor.setCursor(0, 0);
    }""")
    wait_for(lambda: page.evaluate("() => __postil.mgr.active().view.stale"), what="源码预览延迟")
    wait_for(lambda: "Inline-appendix-only" in (page.locator(".doc.active .cm-comment-mark").first.get_attribute("title", timeout=2000) or ""),
             what="大文档源码定位标记")
    assert page.evaluate("() => __postil.mgr.active().view.stale")
    page.evaluate("() => {const v=__postil.mgr.active().view; v.editor.replaceText(v.data.text); }")
    settings(page, {"comments": {"storage": "sidecar"}})
    assert inline.read_bytes() == before
    print("PASS F4-06 原文批注的大文档源码定位，预览继续延迟")


def footer_and_credit(app, page, work, source):
    settings(page, {"general": {"language": "en"}})
    pdf = work / "language.pdf"
    assert page.evaluate("path => __postil.exportPdf(path)", str(pdf))
    assert "Page 1 /" in pdf_text(pdf)
    settings(page, {"export": {"pdfFooter": "保留的原页脚 {page}"}})
    assert page.evaluate("path => __postil.exportPdf(path)", str(pdf))
    assert "保留的原页脚 1" in pdf_text(pdf)
    settings(page, {"export": {"pdfFooter": ""}})
    assert page.evaluate("path => __postil.exportPdf(path)", str(pdf))
    assert "Page 1 /" not in pdf_text(pdf)
    begin(page, "run", "pdfSettings")
    page.get_by_role("button", name="Use default page footer").click()
    assert page.get_by_label("Footer and Page Number Format").input_value() == "Page {page} / {pages}"
    assert page.get_by_text("Text watermark (leave empty to disable)").count() == 1
    page.get_by_role("button", name="Save", exact=True).click()
    result(page)
    assert page.evaluate("() => __postil.settings().export.pdfFooter") is None
    print("PASS F13-04 本地化 PDF 默认值、自定义值、隐藏与恢复默认")

    settings(page, {"general": {"language": "zh-CN"}})
    for enabled in (False, True):
        settings(page, {"export": {"attribution": enabled}})
        html = work / f"署名-{enabled}.html"
        docx = work / f"署名-{enabled}.docx"
        assert page.evaluate("path => __postil.exportHtml(path)", str(html))
        assert page.evaluate("path => __postil.exportDocx({path, math:'image'})", str(docx))
        assert ("Made with Postil" in html.read_text(encoding="utf-8")) == enabled
        with zipfile.ZipFile(docx) as archive:
            assert (b"Made with Postil" in archive.read("word/document.xml")) == enabled
        for fmt in ("SVG", "PNG"):
            page.locator(".doc.active .content table").click(button="right")
            page.get_by_role("menuitem", name=f"表格另存为 {fmt}…", exact=True).click()
            confirm_native_save(app, f"另存为 {fmt}")
            figure = wait_for(lambda: next(iter(source.parent.glob(f"*-*L*.{fmt.lower()}")), None), what="单图成品")
            if fmt == "SVG":
                assert ("Made with Postil" in figure.read_text(encoding="utf-8")) == enabled
            else:
                with Image.open(figure) as image:
                    if not enabled:
                        plain_size = image.size
                    else:
                        assert image.width == plain_size[0] and image.height > plain_size[1]
            figure.rename(work / f"figure-{enabled}.{fmt.lower()}")
    print("PASS F8-12 HTML、DOCX、单图 PNG/SVG 的署名开关")



def workspace_and_css_exports(app, page, work):
    project = work / "workspace"
    notes = project / "notes"
    refs = project / "references"
    notes.mkdir(parents=True)
    refs.mkdir()
    pixels = [(54, 148, 86), (58, 88, 202)]
    for folder, name, color in [(refs, "wiki.png", pixels[0]), (refs, "inside.png", pixels[1])]:
        Image.new("RGB", (90, 60), color).save(folder / name)
    (refs / "details.md").write_text("ImportedWorkspaceNote\n\n![inside](inside.png)\n", encoding="utf-8")
    (work / ".git").mkdir()
    (work / "outside.md").write_text("OutsideWorkspaceMarker\n", encoding="utf-8")
    source = notes / "main.md"
    source.write_text("# Workspace\n\nNormal text\n\n![[details.md]]\n\n![[../references/details.md]]\n\n"
                      "![[wiki.png]]\n\n![[../../outside.md]]\n", encoding="utf-8")
    original = source.read_bytes()
    css = work / "workspace.css"
    css_color = (219, 42, 84)
    css.write_text('.content > p:first-of-type::after {content: " WorkspaceCssMarker";'
                   'display:inline-block; background:rgb(219,42,84)}', encoding="utf-8")
    assert app.send(str(source))[0] == 0
    Postil.wait_loaded(page, source.name)
    page.evaluate("path => __postil.setWorkspace(path)", str(project))
    wait_for(lambda: page.locator(".doc.active .wiki-note").count() == 2, what="桌面工作区嵌入")
    wait_for(lambda: (app.data_dir / "session.json").exists() and
             any(w.get("workspace") and Path(w["workspace"]) == project
                 for w in json.loads((app.data_dir / "session.json").read_text(encoding="utf-8"))["windows"]),
             what="工作区写入会话")
    settings(page, {"appearance": {"customCss": str(css)}, "export": {"imageSegmentHeight": 8000}})
    wait_for(lambda: page.evaluate("""() =>
      getComputedStyle(document.querySelector('.doc.active .content p'), '::after').content.includes('WorkspaceCssMarker')
    """), what="桌面 CSS 生效")
    gui_pdf = work / "workspace-gui.pdf"
    gui_png = work / "workspace-gui.png"
    assert page.evaluate("path => __postil.exportPdf(path)", str(gui_pdf))
    assert page.evaluate("path => __postil.exportLongImage({scope:'all', dest:'file', path})", str(gui_png))
    outputs = {fmt: cli(app, source, fmt, work / f"workspace-cli.{fmt}") for fmt in ("html", "pdf", "png", "docx")}
    html = outputs["html"].read_text(encoding="utf-8")
    assert html.count("ImportedWorkspaceNote") == 2 and "OutsideWorkspaceMarker" not in html
    assert html.count("data:image/png;base64,") == 3 and "WorkspaceCssMarker" not in html
    for path in (gui_pdf, outputs["pdf"]):
        with pymupdf.open(path) as pdf:
            text = "\n".join(p.get_text() for p in pdf)
            assert text.count("ImportedWorkspaceNote") == 2 and "OutsideWorkspaceMarker" not in text
            assert "WorkspaceCssMarker" in text
            assert sum(len(p.get_images()) for p in pdf) >= 2
    for path in (gui_png, outputs["png"]):
        with Image.open(path) as image:
            rgb = image.convert("RGB")
            colors = {color for count, color in rgb.getcolors(rgb.width * rgb.height) if count >= 10}
            assert set([*pixels, css_color]).issubset(colors)
    with zipfile.ZipFile(outputs["docx"]) as word:
        contents = word.read("word/document.xml")
        assert contents.count(b"ImportedWorkspaceNote") == 2 and b"OutsideWorkspaceMarker" not in contents
        assert sum(name.startswith("word/media/") for name in word.namelist()) >= 2
    css.write_bytes(b"\xff")
    invalid = cli(app, source, "pdf", work / "workspace-invalid-css.pdf")
    assert "WorkspaceCssMarker" not in pdf_text(invalid)
    settings(page, {"appearance": {"customCss": ""}})
    disabled = cli(app, source, "pdf", work / "workspace-disabled-css.pdf")
    assert "WorkspaceCssMarker" not in pdf_text(disabled)
    assert source.read_bytes() == original
    print("PASS Review 0.9-01/03 跨目录文本和图片进入四种终端成品，PDF/PNG 的 CSS 与桌面一致")


def source_block_marker(app, page, docs):
    source = docs / "整块批注.md"
    original = "# Review\n\nRich **source** [block](https://example.com)\nacross two lines.\n\nRich source block across two lines.\n"
    source.write_text(original, encoding="utf-8")
    assert app.send(str(source))[0] == 0
    Postil.wait_loaded(page, source.name)
    anchor = page.evaluate("""async () => {
      const cm = __postil.cm();
      const anchor = cm.anchorForBlock(cm.v.content.querySelector('p'));
      const id = await cm.add({scope:'block', anchor, body:'Only the formatted paragraph'});
      if (!id) throw Error('Could not save block comment');
      __postil.setMode('source');
      return anchor;
    }""")
    assert anchor["line"] == 3 and anchor["quote"] == "Rich source block across two lines."
    page.locator(".doc.active .cm-comment-mark").first.wait_for()
    page.evaluate("""() => {
      const v = __postil.mgr.active().view, ed = v.editor;
      const set = ed.setCommentMarkers.bind(ed);
      ed.setCommentMarkers = rows => { window.reviewRows = rows; set(rows); };
      ed.replaceText(v.text() + '\\n' + 'Unrelated filler for the source view.\\n'.repeat(14000));
      ed.setCursor(0, 0);
    }""")
    wait_for(lambda: page.evaluate("() => __postil.mgr.active().view.stale"), what="源码预览延迟")
    rows = wait_for(lambda: page.evaluate("() => window.reviewRows"), what="源码标记刷新")
    assert len(rows) == 1 and rows[0][0] == 3 and "Only the formatted paragraph" in rows[0][1][0], rows
    assert source.read_text(encoding="utf-8") == original
    print("PASS Review 0.9-02 源码按加粗、链接及折行后的块定位，重复纯文本不会抢占原行")


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    docs = work / "docs"
    docs.mkdir()
    source = docs / "中文有空格 export.md"
    source.write_text(
        "# Report\n\n中文Postil排版2号，。 Mixed-script preview\n\n"
        "Inline `中文Postil` and $x^2$.\n\n$$\\frac{a}{b}+\\sqrt{2}$$\n\n"
        "![local](local.png)\n\n| A | B |\n|---|---|\n| 1 | 2 |\n",
        encoding="utf-8",
    )
    Image.new("RGB", (29, 15), (33, 124, 220)).save(docs / "local.png")
    app = Postil(exe, work / "data")
    (app.data_dir / "settings.json").write_text(json.dumps({"general": {"language": "zh-CN", "updateCheck": "off"}}), encoding="utf-8")
    cli_exports(app, work, source)
    try:
        app.launch(str(source))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, source.name)
        layout_and_keys(page, source)
        comment_reports(app, page, source)
        footer_and_credit(app, page, work, source)
        inline_and_source_fallback(app, page, docs)
        cli_exports(app, work, source)
        settings(page, {"export": {"imageSegmentHeight": 600}})
        long = docs / "长图.md"
        long.write_text("# Part 1\n\n" + ("Some paragraph for a long image.\n\n" * 80) +
                        "## Part 2\n\n" + ("Second section.\n\n" * 30), encoding="utf-8")
        folder = cli(app, long, "png", work / "segmented.png")
        assert folder.is_dir() and len(list(folder.glob("segmented-*.png"))) > 2
        assert not list(work.glob(".postil-image-*"))
        print("PASS §8.6 界面关闭与运行中四格式、中文路径、本地图、失败保护、分段 PNG")
        source_block_marker(app, page, docs)
        workspace_and_css_exports(app, page, work)
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    run(args.exe, args.work)
