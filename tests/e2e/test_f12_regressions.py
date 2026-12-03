"""V0.7.26 审查回归。用 --exe 指定最终便携包，--work 指定新的隔离目录。"""
from __future__ import annotations

import argparse
import base64
from io import BytesIO
from pathlib import Path
import traceback

import fitz
from PIL import Image, ImageChops

from driver import ROOT, Postil, wait_for
from test_f12 import set_viewport

CONTENT = ".doc.active .content"
CHART = CONTENT + " .mermaid-block"
FENCE = chr(96) * 3
GRAPH = f"# 配色样例\n\n{FENCE}mermaid\nflowchart LR\n  A[Start] --> B[Finish]\n{FENCE}\n\n## 第二章\n\n正文。\n"
TEXT = "# Review sample\n\nProofText is used to check the body size.\n\nThe last paragraph contains text.\n"


def start(app, work, source):
    doc = work / "样例.md"
    doc.write_text(source, encoding="utf-8")
    app.launch(str(doc))
    page = next(iter(app.windows(1).values()))
    Postil.wait_loaded(page, doc.name)
    page.evaluate("() => { __postil.toggleSidebar(false); __postil.setRail(false); }")
    return page


def appearance(page, **patch):
    page.evaluate("patch => __postil.setSettings({appearance: patch})", patch)


def css_file(app, page, text):
    path = app.data_dir / "theme.css"
    path.write_text(text, encoding="utf-8")
    appearance(page, customCss=path.name)
    return path


def chart_colors(page, selector):
    return page.evaluate(r"""selector => {
        const chart = document.querySelector(selector);
        const node = chart?.querySelector('.node rect');
        if (!node) return chart?.querySelector('.mermaid-error-title')?.textContent;
        const style = getComputedStyle(node);
        const gradient = /^url\(["']?#([^"')]+)["']?\)$/.exec(style.stroke);
        const stop = gradient && chart.querySelector('#' + CSS.escape(gradient[1]) + ' stop');
        return [style.fill, stop ? getComputedStyle(stop).stopColor : style.stroke];
    }""", selector)


def expect_chart(page, fill, selector=CHART, stroke=None):
    def check():
        actual = chart_colors(page, selector)
        if isinstance(actual, list) and actual[0] == fill and (stroke is None or actual[1] == stroke):
            return actual
        return False

    try:
        return wait_for(check, timeout=7, what=f"图表配色 {fill}")
    except TimeoutError as error:
        raise AssertionError((fill, stroke, chart_colors(page, selector))) from error


def colors_from_css(app, work):
    page = start(app, work, GRAPH)
    appearance(page, scheme="light")
    expect_chart(page, "rgb(238, 242, 253)")
    css = css_file(app, page, ":root { --mm-primary: color-mix(in srgb, orange, white); }")
    expect_chart(page, "rgb(255, 210, 128)")

    css.write_text(":root { --mm-primary: invalid-color; --mm-primary-border: #8d6735; }", encoding="utf-8")
    expect_chart(page, "rgb(238, 242, 253)", stroke="rgb(141, 103, 53)")
    appearance(page, scheme="dark")
    expect_chart(page, "rgb(38, 48, 74)", stroke="rgb(141, 103, 53)")

    css.write_text(":root { --mm-primary: light-dark(#135297, #69cef5); }", encoding="utf-8")
    expect_chart(page, "rgb(105, 206, 245)")
    built_in = page.evaluate("""async () => {
        const html = await __postil.buildExportHtml();
        const chart = new DOMParser().parseFromString(html, 'text/html').querySelector('.mermaid-block');
        return [chart.dataset.rendered, chart.querySelector('svg style')?.textContent.includes('#eef2fd')];
    }""")
    assert built_in == ["postil|light", True], built_in
    expect_chart(page, "rgb(105, 206, 245)")


def editor_font_measurement(app, work):
    source = "# Font test\n\n" + "\n\n".join(f"{i:03d} " + "W" * 400 for i in range(120)) + "\n"
    page = start(app, work, source)
    page.evaluate("() => __postil.setMode('source')")
    page.locator(".doc.active .cm-line").first.wait_for()
    set_viewport(page, 700)
    page.evaluate("() => document.fonts.ready.then(() => true)")
    geometry = """() => {
        const editor = __postil.mgr.active().view.editor?.view;
        if (!editor) return null;
        const start = editor.state.doc.line(5).from;
        const text = editor.domAtPos(start).node.parentElement.closest('.cm-line');
        const number = [...editor.dom.querySelectorAll('.cm-lineNumbers .cm-gutterElement')]
            .find(node => node.textContent === '5');
        if (!text || !number) return null;
        const box = text.getBoundingClientRect(), gutter = number.getBoundingClientRect();
        return {actual: box.height, measured: editor.lineBlockAt(start).height,
          difference: Math.abs(box.top - gutter.top), font: getComputedStyle(editor.scrollDOM).fontFamily};
    }"""
    before = wait_for(lambda: page.evaluate(geometry), what="源码的行号位置")

    page.evaluate("() => __postil.run('newWindow')")
    other = next(w for w in app.windows(2).values() if w != page)
    other.evaluate("() => __postil.run('appearance')")
    other.locator("#menu").get_by_text("字体…", exact=True).click()
    dialog = other.get_by_role("dialog", name="字体")
    dialog.get_by_label("代码字体").fill("Arial")
    dialog.get_by_role("button", name="保存").click()

    def measured(font):
        state = page.evaluate(geometry)
        if (state and font in state["font"].split(",")[0] and
                abs(state["actual"] - state["measured"]) < 1 and state["difference"] < 1):
            return state
        return False

    try:
        after = wait_for(lambda: measured("Arial"), timeout=6, what="字体变更后行号与正文对齐")
    except TimeoutError as error:
        raise AssertionError(page.evaluate(geometry)) from error
    assert after["actual"] > before["actual"] + 20, (before, after)

    background = work / "另一标签.md"
    background.write_text(TEXT, encoding="utf-8")
    page.evaluate("path => __postil.mgr.handleOpen({tabs:[{path}]})", str(background))
    Postil.wait_loaded(page, background.name)
    appearance(other, codeFont="Inter")
    page.evaluate("() => __postil.mgr.nth(0)")
    page.evaluate("() => __postil.setMode('split')")
    page.evaluate("() => document.fonts.ready.then(() => true)")
    wait_for(lambda: measured("Inter"), what="后台标签切回分屏且内置字体加载完成")


def speech_isolated_from_exports(app, work):
    page = start(app, work, TEXT)
    appearance(page, scheme="light")
    page.evaluate("""() => {
        window.exportClips = [];
        __postil.useExportClipboard(item => exportClips.push(item));
    }""")

    def copy_png():
        n = page.evaluate("() => exportClips.length")
        page.keyboard.press("Control+Shift+I")
        page.wait_for_function("n => exportClips.length === n + 1 && !__postil.exportState().busy", arg=n)
        return base64.b64decode(page.evaluate("() => exportClips.at(-1).pngBase64"))

    def pdf_pixels(name):
        target = work / name
        assert page.evaluate("p => __postil.exportPdf(p)", str(target))
        with fitz.open(target) as pdf:
            return pdf[0].get_pixmap().samples

    plain_png = copy_png()
    plain_pdf = pdf_pixels("普通.pdf")
    page.evaluate("""async () => {
        const { ReadingSpeech } = await import('./src/reading-speech.js');
        ReadingSpeech.prototype.speak = () => new Promise(resolve => { window.finishSpeech = resolve; });
    }""")
    page.locator("#menu-btn").click()
    page.locator("#menu").get_by_text("朗读全文", exact=True).click()
    speaking = page.get_by_role("group", name="朗读控制")
    speaking.wait_for()
    highlighted = "() => [...(CSS.highlights.get('postil-reading-sentence') || [])][0]?.toString()"
    page.wait_for_function(f"() => ({highlighted})() === 'Review sample'")
    spoken_png = copy_png()
    spoken_pdf = pdf_pixels("朗读中.pdf")

    with Image.open(BytesIO(plain_png)) as plain, Image.open(BytesIO(spoken_png)) as spoken:
        assert plain.size == spoken.size
        assert ImageChops.difference(plain.convert("RGB"), spoken.convert("RGB")).getbbox() is None, "长图带有朗读高亮"
    assert spoken_pdf == plain_pdf, "PDF 带有朗读高亮"
    assert page.evaluate(highlighted) == "Review sample"

    paragraph = page.get_by_text("ProofText is used to check the body size.", exact=True)
    page.evaluate("() => __postil.usePrint(() => new Promise(resolve => { window.finishPrint = resolve; }))")
    page.keyboard.press("Control+p")
    page.wait_for_function("() => typeof window.finishPrint === 'function'")
    try:
        page.evaluate("() => window.finishSpeech()")
        page.wait_for_function(f"() => ({highlighted})()?.startsWith('ProofText')")
        page.emulate_media(media="print")
        color = "node => getComputedStyle(node, '::highlight(postil-reading-sentence)').backgroundColor"
        assert paragraph.evaluate(color) == "rgba(0, 0, 0, 0)"
        compat = paragraph.evaluate("""node => {
            node.classList.add('reading-speaking-block');
            const color = getComputedStyle(node).backgroundColor;
            node.classList.remove('reading-speaking-block');
            return color;
        }""")
        assert compat == "rgba(0, 0, 0, 0)", compat
    finally:
        page.emulate_media(media="null")
        page.evaluate("() => window.finishPrint()")
    page.wait_for_function("() => !__postil.exportState().busy")
    assert paragraph.evaluate(color) == "rgb(255, 157, 61)"
    speaking.get_by_role("button", name="停止朗读").click()


def print_body_size(app, work):
    page = start(app, work, TEXT)
    body = page.get_by_text("ProofText is used to check the body size.", exact=True)
    css = "node => getComputedStyle(node).fontSize"

    def print_size(size):
        page.emulate_media(media="print")
        try:
            assert body.evaluate(css) == size, body.evaluate(css)
        finally:
            page.emulate_media(media="null")

    appearance(page, theme="postil", scheme="light")
    print_size("14px")
    appearance(page, theme="reading")
    assert body.evaluate(css) == "16px"
    print_size("16px")
    css_file(app, page, ":root { --fs-body: 24px; }")
    wait_for(lambda: body.evaluate(css) == "24px", what="自定义正文字号")
    print_size("24px")
    path = work / "自定义字号.pdf"
    assert page.evaluate("p => __postil.exportPdf(p)", str(path))
    with fitz.open(path) as pdf:
        sizes = [span["size"] for block in pdf[0].get_text("dict")["blocks"]
                 for line in block.get("lines", ()) for span in line["spans"] if "ProofText" in span["text"]]
    assert sizes == [18.0], sizes


def responsive_chart_palette(app, work):
    page = start(app, work, GRAPH)
    appearance(page, scheme="light")
    page.emulate_media(color_scheme="light")
    set_viewport(page, 1100)
    css_file(app, page, """:root { --mm-primary: #4a91c0; }
        @media (max-width: 800px) { :root { --mm-primary: #acf444; } }
        @media (prefers-color-scheme: dark) and (min-width: 801px) { :root { --mm-primary: #bd7890; } }""")
    expect_chart(page, "rgb(74, 145, 192)")
    set_viewport(page, 750)
    expect_chart(page, "rgb(172, 244, 68)")
    set_viewport(page, 1100)
    expect_chart(page, "rgb(74, 145, 192)")
    page.emulate_media(color_scheme="dark")
    expect_chart(page, "rgb(189, 120, 144)")
    page.emulate_media(color_scheme="light")

    other = work / "另一标签.md"
    other.write_text(TEXT, encoding="utf-8")
    page.evaluate("path => __postil.mgr.handleOpen({tabs:[{path}]})", str(other))
    Postil.wait_loaded(page, other.name)
    set_viewport(page, 750)
    page.evaluate("() => __postil.mgr.nth(0)")
    expect_chart(page, "rgb(172, 244, 68)")

    page.keyboard.press("F5")
    slide_chart = ".reading-slide .mermaid-block"
    expect_chart(page, "rgb(172, 244, 68)", slide_chart)
    set_viewport(page, 1100)
    expect_chart(page, "rgb(74, 145, 192)", slide_chart)
    page.keyboard.press("Escape")
    expect_chart(page, "rgb(74, 145, 192)")


def run(exe, work):
    cases = (colors_from_css, editor_font_measurement, speech_isolated_from_exports, print_body_size, responsive_chart_palette)
    failures = 0
    for number, case in enumerate(cases, 1):
        case_dir = work / case.__name__
        case_dir.mkdir(parents=True)
        app = Postil(exe, case_dir / "data")
        try:
            case(app, case_dir)
            assert "[js-error]" not in app.log_text(), app.log_text()
            print(f"PASS {number:02d} {case.__name__}", flush=True)
        except Exception as error:
            failures += 1
            print(f"FAIL {number:02d} {case.__name__}: {error}", flush=True)
            traceback.print_exc(limit=4)
        finally:
            app.kill()
    print(f"结果：{len(cases) - failures}/{len(cases)} 通过")
    return 1 if failures else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    raise SystemExit(run(args.exe, args.work))
