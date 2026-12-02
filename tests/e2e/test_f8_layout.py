"""Windows 便携版 F8-07～F8-10 验收，需 playwright、PyMuPDF 与 Pillow。"""

import argparse
from pathlib import Path

import pymupdf
from PIL import Image, ImageChops

from driver import Postil, ROOT, wait_for
from test_f8_docx import confirm_native_save


def begin(page, method, *args):
    page.evaluate(
        "([method, args]) => { window.layoutResult = null; window.layoutDone = false; "
        "__postil[method](...args).then(result => { "
        "window.layoutResult = result; window.layoutDone = true; }); }",
        [method, args],
    )


def result(page):
    wait_for(lambda: page.evaluate("window.layoutDone"), timeout=90, what="导出完成")
    return page.evaluate("window.layoutResult")


def save(page, app, title):
    page.get_by_role("button", name="选择保存位置…").click()
    confirm_native_save(app, title)
    value = result(page)
    assert value, page.locator("#toast").inner_text()
    return value


def configure(page, patch):
    page.evaluate("patch => __postil.setSettings({export:patch})", patch)


def export_png(page, path):
    value = page.evaluate(
        "path => __postil.exportLongImage({dest:'file', path})", str(path)
    )
    assert value, page.locator("#toast").inner_text()
    return value


def open_doc(app, page, path):
    app.send(str(path))
    Postil.wait_loaded(page, path.name)


def pdf_layout(app, page, work):
    doc = work / "版式.md"
    body = ["# 正文标题", "## 第一章节", "正文首段。"]
    body += [f"Paragraph {i:03d} Testing page layout and keeping paragraph text." for i in range(54)]
    body += ["### 第二层级", "## 交付结果", "正文结束。"]
    original = ("---\ntitle: '测试报告 <A> {page}'\nauthor:\n  - 章一\n  - 孙二\n"
                "date: 2026-12-02\n---\n\n" + "\n\n".join(body) + "\n")
    doc.write_text(original, encoding="utf-8")
    original_bytes = doc.read_bytes()
    open_doc(app, page, doc)
    logo = work / "logo.png"
    Image.new("RGB", (180, 48), (231, 29, 108)).save(logo)
    path = doc.with_suffix(".pdf")
    begin(page, "run", "exportPdf")
    dlg = page.get_by_role("dialog", name="PDF 导出设置")
    dlg.get_by_label("生成封面", exact=False).check()
    dlg.get_by_label("生成可点击的目录页").check()
    dlg.get_by_label("页眉", exact=True).fill("页眉 {title} & <审核>")
    dlg.get_by_label("页脚和页码格式").fill("P-{page}-of-{pages}")
    dlg.get_by_label("选择 Logo").set_input_files(logo)
    dlg.get_by_label("Logo 位置").select_option("footer")
    dlg.get_by_label("文字水印", exact=False).fill("内部资料")
    res = save(page, app, "导出 PDF")
    assert res["outline"] and res["bytes"] == path.stat().st_size
    with pymupdf.open(path) as pdf:
        assert len(pdf) >= 4
        first = pdf[0].get_text()
        assert all(value in first for value in ("测试报告 <A> {page}", "章一、孙二", "2026-12-02")), first
        assert "正文首段" not in first and "第一章节" not in pdf[0].get_text()
        toc = pdf[1]
        assert all(value in toc.get_text() for value in ("目录", "第一章节", "第二层级", "交付结果"))
        links = toc.get_links()
        assert len(links) == 3 and all(
            link["kind"] in (pymupdf.LINK_GOTO, pymupdf.LINK_NAMED) and link["page"] >= 2
            for link in links
        ), links
        assert "正文首段" in pdf[links[0]["page"]].get_text()
        assert "正文结束" in pdf[links[-1]["page"]].get_text()
        assert [entry[1] for entry in pdf.get_toc()] == ["正文标题", "第一章节", "第二层级", "交付结果"]
        for idx, sheet in enumerate(pdf, 1):
            text = sheet.get_text()
            assert f"P-{idx}-of-{len(pdf)}" in text and "内部资料" in text, text[-450:]
            assert "Made with Postil" in text and "& <审核>" in text, text
            pixmap = sheet.get_pixmap(clip=(sheet.rect.width - 125, sheet.rect.height - 35, sheet.rect.width, sheet.rect.height))
            samples = pixmap.samples
            assert sum(r > 200 and g < 80 and 75 < b < 150
                       for r, g, b in zip(samples[::3], samples[1::3], samples[2::3])) > 100
            sheet.get_pixmap(matrix=pymupdf.Matrix(1.2, 1.2)).save(work / f"pdf-page-{idx}.png")
    assert doc.read_bytes() == original_bytes
    assert not page.locator(".pdf-cover,.pdf-toc,.pdf-watermark").count()
    prefs = app.read_json("settings.json")["export"]
    assert prefs["pdfLogo"].startswith("data:image/png;base64,") and prefs["pdfLogoPosition"] == "footer"
    print("PASS PDF 封面元数据、目录跳转、原书签、自定义页眉页脚、Logo、水印、署名", flush=True)

    # 源码草稿用于封面，空页眉页脚和署名开关生效，关闭目录仍保留 PDF 书签。
    configure(page, {"pdfToc": False, "pdfHeader": "", "pdfFooter": "", "pdfLogo": "",
                     "watermark": "", "attribution": False})
    page.evaluate("() => __postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => __postil.editor()"), what="编辑器")
    page.evaluate("""() => {
      const ed = __postil.mgr.active().view.editor;
      const title = ed.doc.toString().indexOf('测试报告');
      ed.view.dispatch({changes:{from:title,to:title + 4,insert:'未保存封面'}});
    }""")
    path = work / "草稿封面.pdf"
    assert page.evaluate("path => __postil.exportPdf(path)", str(path))
    with pymupdf.open(path) as pdf:
        text = "\n".join(s.get_text() for s in pdf)
        assert "未保存封面" in pdf[0].get_text() and "正文首段" in pdf[1].get_text()
        assert pdf.get_toc() and all(s not in text for s in ("Made with Postil", "内部资料", "P-1-of-"))
    assert Postil.active(page)["dirty"] and Postil.active(page)["mode"] == "source"
    assert page.evaluate("path => __postil.exportPdf(path)", str(doc)) is None
    assert doc.read_bytes() == original_bytes
    print("PASS PDF 草稿封面、独立关闭目录与装饰、原文和编辑状态保留", flush=True)

    large_toc = work / "多页目录.md"
    large_toc.write_text("# 目录报告\n\n" + "\n\n".join(
        f"## 小节 {i:03d}\n\n该节正文。" for i in range(78)
    ), encoding="utf-8")
    open_doc(app, page, large_toc)
    configure(page, {"pdfCover": False, "pdfToc": True, "pdfLogo": prefs["pdfLogo"],
                     "pdfLogoPosition": "header"})
    path = large_toc.with_suffix(".pdf")
    assert page.evaluate("path => __postil.exportPdf(path)", str(path))
    with pymupdf.open(path) as pdf:
        first_body = pdf.get_toc()[0][2] - 1
        assert first_body >= 2 and "目录" in pdf[0].get_text() and "该节正文" not in pdf[0].get_text()
        links = [link for sheet in list(pdf)[:first_body] for link in sheet.get_links()]
        assert len(links) == 78 and all(link["page"] >= first_body for link in links)
        assert "该节正文" in pdf[links[-1]["page"]].get_text()
        assert any(image["bbox"][1] < 28 for image in pdf[0].get_image_info())
    print("PASS PDF 单独开启目录、多页目录的 78 条链接、页眉 Logo", flush=True)


def image_layout(app, page, work):
    doc = work / "长章节.md"
    colors = ["#bf1f2f", "#1fbf4f", "#1f4fbf"]
    original = "# 长章节\n\n" + "\n\n".join(
        f'## 第{i}个章节\n\n<div style="height:1450px;background:{color}"></div>'
        for i, color in enumerate(colors, 1)
    )
    doc.write_text(original, encoding="utf-8")
    open_doc(app, page, doc)
    path = work / "分章.png"
    collision = work / "分章-分段"
    collision.mkdir()
    (collision / "原文件.txt").write_text("保留", encoding="utf-8")
    res = export_png(page, path)
    assert not path.exists() and Path(res["folder"]) != collision
    files = [Path(file) for file in res["files"]]
    assert [file.name for file in files] == ["分章-001.png", "分章-002.png"]
    assert (collision / "原文件.txt").read_text(encoding="utf-8") == "保留"
    strips = [Image.open(file).convert("RGB") for file in files]
    assert all(image.height <= 8000 for image in strips)
    rgb = [tuple(bytes.fromhex(color[1:])) for color in colors]
    assert all(color == strips[0].getpixel((710, y)) for color, y in zip(rgb[:2], (600, 3800)))
    assert strips[1].getpixel((710, 600)) == rgb[2]

    configure(page, {"imageSegmentHeight": 16000})
    baseline_path = work / "未分段.png"
    baseline = export_png(page, baseline_path)
    assert baseline["tiles"] >= 2 and baseline["height"] > 8000
    with Image.open(baseline_path) as image:
        offset = 0
        for strip in strips:
            cropped = image.crop((0, offset, strip.width, offset + strip.height)).convert("RGB")
            assert not ImageChops.difference(strip, cropped).getbbox()
            offset += strip.height
        assert offset == image.height
    print("PASS 默认 8000px 按章节分段、编号、同名保护，与完整图逐像素比对", flush=True)

    short = work / "超高单块.md"
    short.write_text('# 长块\n\n<div style="height:710px;background:#eccfad"></div>\n', encoding="utf-8")
    open_doc(app, page, short)
    begin(page, "run", "exportPng")
    dlg = page.get_by_role("dialog", name="长图导出设置")
    height = dlg.get_by_label("每段最大高度", exact=False)
    height.fill("500")
    dlg.get_by_role("button", name="选择保存位置…").click()
    dlg.get_by_role("alert").filter(has_text="600 到 16000").wait_for()
    height.fill("900")
    dlg.get_by_label("文字水印", exact=False).fill("草稿")
    dlg.get_by_label("显示 Made with Postil").check()
    decorated = save(page, app, "导出长图")
    assert len(decorated["parts"]) == 2 and all(part["height"] <= 900 for part in decorated["parts"])
    configure(page, {"watermark": "", "attribution": False})
    plain = export_png(page, work / "单块无装饰.png")
    for a, b in zip(decorated["files"], plain["files"]):
        with Image.open(a) as marked, Image.open(b) as unmarked:
            diff = ImageChops.difference(marked.convert("RGB"), unmarked.convert("RGB"))
            assert diff.crop((200, 0, marked.width - 200, marked.height)).getbbox()
            assert diff.crop((marked.width - 65, 0, marked.width, marked.height)).getbbox()
    assert not page.locator(".export-image-marks").count()
    page.evaluate("() => __postil.useExportClipboard(() => {window.clipChanged = true})")
    begin(page, "exportLongImage", {"dest": "clipboard"})
    page.get_by_role("dialog", name="长图需要分段").get_by_role("button", name="取消").click()
    assert result(page) is None and not page.evaluate("!!window.clipChanged")
    begin(page, "exportLongImage", {"dest": "clipboard"})
    page.get_by_role("dialog", name="长图需要分段").get_by_role("button", name="保存分段…").click()
    confirm_native_save(app, "导出长图")
    saved_from_clip = result(page)
    assert saved_from_clip and len(saved_from_clip["files"]) == 2
    assert not page.evaluate("!!window.clipChanged")
    assert not list(work.glob(".postil-image-*"))
    configure(page, {"imageSegmentHeight": 8000})
    original_bytes = short.read_bytes()
    assert page.evaluate("path => __postil.exportLongImage({dest:'file', path})", str(short)) is None
    assert short.read_bytes() == original_bytes
    print("PASS 限高校验、超高单块回退、逐张水印和署名、超限复制可另存整组", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    work = args.work.resolve()
    work.mkdir(parents=True, exist_ok=True)
    app = Postil(args.exe, work / "data")
    try:
        app.launch()
        page = next(iter(app.windows(1, timeout=20).values()))
        pdf_layout(app, page, work)
        image_layout(app, page, work)
    finally:
        app.kill()


if __name__ == "__main__":
    main()
