"""F8 导出（现有五种）端到端测试：
1. 复制为富文本（Word / WPS / 邮件）：全文与选区、Mermaid/KaTeX 转 PNG、本地图片内联、无批注与界面残留
2. 复制为长图（当前章节 / 全文，Ctrl+Shift+I）与导出长图 PNG（含多片拼接 > 8000px）
3. 导出单文件 HTML（离线样式、KaTeX woff2 内联、本地图片内联、静态目录、离线浏览器打开与看大图）
4. 导出 PDF（带书签 /Outlines、页眉页脚、合法 PDF）
5. 打印（Ctrl+P、@media print 隐藏外壳与批注、恢复原状）
6. 边界场景：暗色模式切浅色并恢复、源码/分屏模式与未保存修改即时落盘、缩放归 100%、批注与查找高亮排除及恢复、超过 5MB 未渲染拦截

用法：
  python -X utf8 tests/e2e/test_f8.py [--exe host/target/release/postil.exe] [--work <临时目录>] [--native-clipboard]
"""
from __future__ import annotations

import argparse
import base64
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import zlib
from io import BytesIO
from pathlib import Path

import fitz  # PyMuPDF：核对 PDF 正文、页眉、书签与跨页表头
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import SAMPLES, ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
WORK = Path(tempfile.gettempdir())
NATIVE_CLIP = False
EXPECTED_JS_ERRORS: list[str] = []


def case(name):
    def deco(fn):
        def run(*a, **kw):
            t0 = time.perf_counter()
            try:
                note = fn(*a, **kw) or ""
                RESULTS.append((name, True, note))
                print(f"  ✔ {name} ({time.perf_counter() - t0:.1f}s) {note}")
            except Exception as e:  # noqa: BLE001
                RESULTS.append((name, False, f"{type(e).__name__}: {e}"))
                print(f"  ✘ {name}: {type(e).__name__}: {e}")
                traceback.print_exc(limit=4)
        return run
    return deco


# ---------------------------------------------------------------------------
# PNG 解析辅助（纯标准库，不依赖 Pillow）
def parse_png(data: bytes) -> tuple[int, int, int, int, bytes]:
    """返回 (width, height, bit_depth, color_type, idat_raw)"""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "不是合法 PNG 头"
    pos = 8
    w = h = bd = ct = 0
    idats = []
    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            w, h, bd, ct = struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"IDAT":
            idats.append(chunk)
        elif ctype == b"IEND":
            break
    assert w > 0 and h > 0, (w, h)
    return w, h, bd, ct, zlib.decompress(b"".join(idats))


def png_sample_rows(data: bytes, row_indices: list[int]) -> dict[int, list[tuple[int, int, int]]]:
    """解码指定行的 RGB 像素（支持 8 位 RGB / RGBA、所有 5 种 PNG filter）"""
    w, h, bd, ct, raw = parse_png(data)
    assert bd == 8 and ct in (2, 6), f"未覆盖的 PNG 格式: bd={bd} ct={ct}"
    bpp = 4 if ct == 6 else 3
    stride = w * bpp
    max_row = max(row_indices)
    want = set(row_indices)
    out: dict[int, list[tuple[int, int, int]]] = {}
    prev = bytearray(stride)
    off = 0
    for y in range(min(h, max_row + 1)):
        ft = raw[off]
        off += 1
        cur = bytearray(raw[off:off + stride])
        off += stride
        if ft == 1:  # Sub
            for i in range(bpp, stride):
                cur[i] = (cur[i] + cur[i - bpp]) & 0xFF
        elif ft == 2:  # Up
            for i in range(stride):
                cur[i] = (cur[i] + prev[i]) & 0xFF
        elif ft == 3:  # Average
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                cur[i] = (cur[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ft == 4:  # Paeth
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                cur[i] = (cur[i] + pr) & 0xFF
        if y in want:
            out[y] = [(cur[x * bpp], cur[x * bpp + 1], cur[x * bpp + 2]) for x in range(0, w, max(1, w // 200))]
        prev = cur
    return out


def has_non_white(pixels: list[tuple[int, int, int]]) -> bool:
    return any(r < 245 or g < 245 or b < 245 for r, g, b in pixels)


# ---------------------------------------------------------------------------
# 测试文档准备
def filler(tag: str, n: int) -> list[str]:
    out = []
    for i in range(1, n + 1):
        out += [f"{tag} 第 {i} 段：Postil F8 导出测试正文内容，验证长文档排版、分页、目录和图表的完整输出 ({i})。", ""]
    return out


def build_f8_doc() -> str:
    L: list[str] = [
        "---",
        "title: F8 导出综合测试",
        "author: Postil",
        "---",
        "",
        "# F8 导出综合测试",
        "",
        "这是导言段落，含 **加粗**、*斜体*、`行内代码`、[外链](https://example.com) 与 [相对链接](other.md)。",
        "",
        "## 1 概述",
        "",
        "第一章节用于验证选中复制、富文本样式内联与批注排除。",
        "",
        "> [!TIP]",
        "> 这是 GitHub 提示卡片，导出富文本时只保留当前显示的中文标题。",
        "",
        "本地图片：",
        "",
        "![标志](assets/logo.png)",
        "",
        *filler("概述", 10),
        "## 2 代码与表格",
        "",
        "| 模块 | 形式 | 说明 |",
        "|---|---|---|",
        "| 富文本 | 剪贴板 | Word / WPS |",
        "| 长图 | PNG | 微信直贴 |",
        "",
        "```python",
        "def export_demo(x):",
        "    return x * 2  # 高亮注释",
        "```",
        "",
        *filler("代码与表格", 10),
        "## 3 公式与图表",
        "",
        "行内公式 $E = mc^2$，以及块级公式：",
        "",
        "$$",
        "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
        "$$",
        "",
        "```mermaid",
        "flowchart LR",
        "    A[读文档] --> B[加批注]",
        "    B --> C[导出分发]",
        "```",
        "",
        *filler("公式与图表", 10),
        "## 4 末节",
        "",
        "末节收尾内容，用于验证全篇导出到文末无裁切[^1]。",
        "",
        "[^1]: 这是脚注说明。",
        "",
    ]
    return "\n".join(L)


def build_tall_doc() -> str:
    """生成高度 > 5500 CSS px（2 倍 > 11000 px）的文档，用于验证长图多分片拼接"""
    L = ["# 多分片长图测试", ""]
    for sec in range(1, 7):
        L += [f"## 第 {sec} 节", ""]
        for i in range(1, 22):
            L += [f"第 {sec}.{i} 段：这是一段用于撑开页面总高度的测试文字，用来触发 WebView2 CDP 多分片截图与纯 Rust PNG 纵向拼接。", ""]
    L += ["## 结尾标记", "", "TALL_DOC_END_MARKER", ""]
    return "\n".join(L)


def prepare_docs() -> tuple[str, str, str]:
    d = WORK / "docs"
    (d / "assets").mkdir(parents=True, exist_ok=True)
    shutil.copy(SAMPLES / "assets" / "logo.png", d / "assets" / "logo.png")
    shutil.copy(SAMPLES / "other.md", d / "other.md")

    main_doc = d / "f8.md"
    main_doc.write_text(build_f8_doc(), encoding="utf-8", newline="\n")

    tall_doc = d / "tall.md"
    tall_doc.write_text(build_tall_doc(), encoding="utf-8", newline="\n")

    big_doc = d / "big.md"
    chunk = "大文档填充行：用于测试超过 5MB 时导出前先提示不直接导出。\n" * 100
    big_text = "# 大文档\n\n" + chunk * ((5_300_000 // len(chunk.encode("utf-8"))) + 1)
    big_doc.write_text(big_text, encoding="utf-8", newline="\n")

    (WORK / "out").mkdir(parents=True, exist_ok=True)
    return str(main_doc), str(tall_doc), str(big_doc)


MEM_EXPORT_CLIP = """() => {
  window.__exportClip = [];
  window.__postil.useExportClipboard((item) => { window.__exportClip.push(item); });
}"""


def read_win_clipboard_html_and_text() -> tuple[str, str]:
    ps = r"""
Add-Type -AssemblyName System.Windows.Forms
$html = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::Html)
$txt = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
@{ html = $html; text = $txt } | ConvertTo-Json -Compress
"""
    p = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", ps], capture_output=True, text=True, encoding="utf-8", timeout=20)
    assert p.returncode == 0, p.stderr
    obj = json.loads(p.stdout.strip())
    return obj.get("html") or "", obj.get("text") or ""


def read_win_clipboard_image_size() -> tuple[int, int]:
    ps = r"""
Add-Type -AssemblyName System.Windows.Forms
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img) { "$($img.Width),$($img.Height)" } else { "0,0" }
"""
    p = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", ps], capture_output=True, text=True, timeout=20)
    assert p.returncode == 0, p.stderr
    w, h = p.stdout.strip().split(",")
    return int(w), int(h)


# ---------------------------------------------------------------------------
# 用例
@case("界面入口：起始页禁用导出按钮，打开文档后启用，导出菜单 / 主菜单 / 右键菜单齐全")
def t_ui_entries(app: Postil, main_doc: str):
    app.launch()
    page = next(iter(app.windows(1, timeout=20).values()))
    # 首次启动会打开内置欢迎文档（F13-01）：切到新标签页（起始页）验证禁用导出按钮
    page.keyboard.press("Control+N")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.start.active')"), what="起始页激活")
    assert page.evaluate("() => document.getElementById('export-btn').disabled") is True
    app.send(main_doc)
    Postil.wait_loaded(page, "f8.md")
    assert page.evaluate("() => document.getElementById('export-btn').disabled") is False

    # 顶栏导出按钮菜单
    page.click("#export-btn")
    items = wait_for(lambda: page.evaluate("() => !document.getElementById('menu').hidden && Array.from(document.querySelectorAll('#menu .menu-item')).map(e => e.textContent)"), what="导出菜单")
    joined = " | ".join(items)
    for need in ("复制为富文本", "复制当前章节为长图", "复制全文为长图", "Ctrl+Shift+I", "导出 HTML", "导出 PDF", "导出长图 PNG", "打印", "Ctrl+P"):
        assert need in joined, (need, joined)
    page.keyboard.press("Escape")
    wait_for(lambda: page.evaluate("() => document.getElementById('menu').hidden"), what="关闭菜单")

    # 主菜单包含导出与打印
    page.click("#menu-btn")
    m_items = wait_for(lambda: page.evaluate("() => !document.getElementById('menu').hidden && Array.from(document.querySelectorAll('#menu .menu-item')).map(e => e.textContent)"), what="主菜单")
    assert any("导出与打印" in x for x in m_items) and any("打印" in x for x in m_items), m_items
    page.keyboard.press("Escape")

    # 右键菜单包含导出各项
    page.click(".doc.active .content p", button="right")
    ctx_items = wait_for(lambda: page.evaluate("() => !document.getElementById('menu').hidden && Array.from(document.querySelectorAll('#menu .menu-item')).map(e => e.textContent)"), what="右键菜单")
    ctx_joined = " | ".join(ctx_items)
    for need in ("复制全文为富文本", "复制当前章节为长图", "复制全文为长图", "导出 HTML", "导出 PDF", "打印"):
        assert need in ctx_joined, (need, ctx_joined)
    page.keyboard.press("Escape")
    return "3 处入口均完整"


@case("复制为富文本：全文与选区，Mermaid / KaTeX 转 PNG，本地图片内联，无批注/front matter/class 残留")
def t_copy_rich(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    # 故意先不滚到 Mermaid 图（仍在文首），验证导出会自动渲染懒加载图表
    assert page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg').length") == 0

    if not NATIVE_CLIP:
        page.evaluate(MEM_EXPORT_CLIP)
    else:
        page.evaluate("() => window.__postil.useExportClipboard(null)")

    res = page.evaluate("() => window.__postil.exportRich()")
    assert res and not res["selection"], res
    html = res["html"]
    text = res["text"]

    # 基本内容与样式内联
    assert "F8 导出综合测试" in html and "F8 导出综合测试" in text
    assert 'border-collapse: collapse' in html or 'border-collapse:collapse' in html
    assert 'border="1"' in html and 'cellpadding="6"' in html
    assert 'style="' in html
    # 无内部属性和界面元素残留
    for bad in ('class="', 'data-line=', 'data-rid=', 'front-matter', '文档信息', 'code-copy', 'katex-mathml', '>TIP<'):
        assert bad not in html, f"富文本不应包含 {bad}"
    # 提示卡片只保留中文标题
    assert "提示" in html
    # 外链保留，相对链接去掉 href
    assert 'href="https://example.com"' in html
    assert 'href="other.md"' not in html
    # Mermaid 与 KaTeX 均转为有效 PNG data URL，本地图片也已内联为 data URL（不再有 asset.localhost，不能出现空画布 data:,）
    assert "asset.localhost" not in html, "本地图片未内联为 data URI"
    assert 'src="data:,"' not in html, "存在空画布公式/图片"
    assert html.count("data:image/png;base64,") >= 4, f"期望至少 4 张内联 PNG（logo + 2 个公式 + 1 个 Mermaid），实际 {html.count('data:image/png;base64,')}"
    assert 'alt="图表"' in html
    assert 'alt="E = mc^2"' in html, "行内公式 alt 应保留 TeX 原文"
    # 纯文本回退含公式 TeX，普通图片不带 $ 包裹
    assert "$E = mc^2$" in text and "\\frac{1}{3}" in text, text[:400]
    assert "$标志$" not in text, "普通图片不应被当作公式包上 $"

    if NATIVE_CLIP:
        win_html, win_text = read_win_clipboard_html_and_text()
        assert "StartFragment:" in win_html and "F8 导出综合测试" in win_html, win_html[:200]
        assert "F8 导出综合测试" in win_text, win_text[:200]
        # 后续恢复内存出口
        page.evaluate(MEM_EXPORT_CLIP)
    else:
        clip = page.evaluate("() => window.__exportClip")
        assert len(clip) == 1 and clip[0]["kind"] == "rich" and not clip[0]["selection"]

    # 选区复制为富文本：只复制选中段落
    page.evaluate("""() => {
      const p = Array.from(document.querySelectorAll('.doc.active .content p')).find(el => el.textContent.includes('第一章节用于验证'));
      const r = document.createRange();
      r.selectNodeContents(p);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }""")
    sel_res = page.evaluate("() => window.__postil.exportRich()")
    assert sel_res and sel_res["selection"] is True, sel_res
    assert "第一章节用于验证" in sel_res["html"] and "末节收尾内容" not in sel_res["html"]
    assert "第一章节用于验证" in sel_res["text"]
    page.evaluate("() => window.getSelection().removeAllRanges()")
    return f"全文 HTML {len(html)} 字节（含 {html.count('data:image/png;base64,')} 张内联 PNG）+ 选区"


@case("导出单文件 HTML：离线样式、KaTeX woff2 内联、本地图片与 Mermaid 内联、静态目录、独立离线浏览器打开与看大图")
def t_export_html(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    out_html = WORK / "out" / "f8.html"
    res = page.evaluate("(p) => window.__postil.exportHtml(p)", str(out_html))
    assert res and out_html.is_file() and res["bytes"] > 50_000, res
    html = out_html.read_text(encoding="utf-8")

    assert html.startswith("<!doctype html>")
    assert '<meta name="generator" content="Postil">' in html
    assert 'data-scheme="light"' in html
    assert "<title>F8 导出综合测试</title>" in html
    assert "asset.localhost" not in html, "导出的 HTML 不应引用 asset.localhost"
    assert "vendor/katex" not in html, "导出的 HTML 不应引用外部 KaTeX 路径"
    assert "data:font/woff2;base64," in html, "KaTeX woff2 字体未内联"
    assert "data:image/png;base64," in html, "本地图片未内联"
    assert "<svg" in html and "mermaid-block" in html
    body_html = html.split('<article class="content"', 1)[1]
    assert "mermaid-src" not in body_html and "code-copy" not in body_html
    # 静态目录：开头唯一 H1 不进目录，四个二级标题进目录；外壳不含 id
    assert '<nav class="postil-toc"' in html
    for heading in ("1 概述", "2 代码与表格", "3 公式与图表", "4 末节"):
        assert heading in html

    # 用独立浏览器页面离线打开该 HTML 文件，验证零报错、目录、图片、Mermaid、离线看大图
    browser = app.pw.chromium.launch(headless=True)
    try:
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        p = ctx.new_page()
        errs = []
        p.on("pageerror", lambda e: errs.append(str(e)))
        p.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        p.goto(out_html.as_uri(), wait_until="load")
        assert p.evaluate("() => getComputedStyle(document.querySelector('.postil-toc')).display") == "flex"
        toc_links = p.evaluate("() => Array.from(document.querySelectorAll('.postil-toc .toc-item a')).map(a => a.textContent)")
        assert toc_links == ["1 概述", "2 代码与表格", "3 公式与图表", "4 末节"], toc_links
        img_w = p.evaluate("() => document.querySelector('article.content img').naturalWidth")
        assert img_w == 128, img_w
        svg_box = p.evaluate("() => { const r = document.querySelector('article.content .mermaid-block svg').getBoundingClientRect(); return { w: r.width, h: r.height }; }")
        assert svg_box["w"] > 80 and svg_box["h"] > 30, svg_box
        # 点击 Mermaid 图打开离线灯箱，按 Esc 关闭
        p.click("article.content .mermaid-block")
        assert p.evaluate("() => !!document.querySelector('.postil-lightbox')")
        p.keyboard.press("Escape")
        assert p.evaluate("() => !document.querySelector('.postil-lightbox')")
        assert not errs, f"离线 HTML 报错：{errs}"
    finally:
        browser.close()

    return f"{res['bytes'] // 1024} KB，离线浏览器 0 错误"


@case("导出 PDF（带书签）：A4 分页、合法 PDF 文件、包含文档书签 /Outlines")
def t_export_pdf(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    orig_title = page.evaluate("() => document.title")
    out_pdf = WORK / "out" / "f8.pdf"
    res = page.evaluate("(p) => window.__postil.exportPdf(p)", str(out_pdf))
    assert res and out_pdf.is_file(), res
    raw = out_pdf.read_bytes()
    assert raw.startswith(b"%PDF-") and b"%%EOF" in raw[-128:], "不是合法 PDF"
    assert res["bytes"] == len(raw) and len(raw) > 20_000, len(raw)
    assert res["outline"] is True, "WebView2 应支持 generateDocumentOutline"
    assert b"/Outlines" in raw, "PDF 中缺少 /Outlines 书签对象"
    assert b"/Type /Page" in raw
    # 导出后页面标题恢复原状
    assert page.evaluate("() => document.title") == orig_title
    return f"{len(raw) // 1024} KB，含 /Outlines 书签"


@case("复制长图（Ctrl+Shift+I、当前章节）与导出长图 PNG（含多分片拼接 > 8000px）")
def t_long_image(app: Postil, main_doc: str, tall_doc: str):
    page = next(iter(app.windows(1).values()))
    page.evaluate(MEM_EXPORT_CLIP)

    # 1. 导出全文长图 PNG 到文件
    out_png = WORK / "out" / "f8-all.png"
    res_all = page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(out_png))
    assert res_all and out_png.is_file(), res_all
    png_bytes = out_png.read_bytes()
    w, h, _, _, _ = parse_png(png_bytes)
    assert w == res_all["width"] and h == res_all["height"], (w, h, res_all)
    assert 1800 <= w <= 2000 and h > 2000, (w, h)
    # 抽样多行，确认不是空白白图
    sample_ys = [2] + list(range(120, h - 100, max(120, h // 16)))
    rows = png_sample_rows(png_bytes, sample_ys)
    assert rows[2][0] == (255, 255, 255), f"白底背景异常: {rows[2][0]}"
    assert sum(1 for y in sample_ys[1:] if has_non_white(rows[y])) >= 3, "长图画面非白像素过少"

    # 2. 快捷键 Ctrl+Shift+I 复制全文为长图
    before_n = page.evaluate("() => window.__exportClip.length")
    page.keyboard.press("Control+Shift+I")
    wait_for(lambda: page.evaluate("() => window.__exportClip.length") > before_n, timeout=20, what="Ctrl+Shift+I 复制长图")
    clip_all = page.evaluate("() => window.__exportClip[window.__exportClip.length - 1]")
    assert clip_all["kind"] == "image" and clip_all["scope"] == "all" and clip_all["width"] == w and clip_all["height"] == h, clip_all
    dec_clip = base64.b64decode(clip_all["pngBase64"])
    cw, ch, _, _, _ = parse_png(dec_clip)
    assert (cw, ch) == (w, h)

    if NATIVE_CLIP:
        page.evaluate("() => window.__postil.useExportClipboard(null)")
        res_nat = page.evaluate("() => window.__postil.exportLongImage({ scope: 'all', dest: 'clipboard' })")
        assert res_nat, res_nat
        nw, nh = read_win_clipboard_image_size()
        assert (nw, nh) == (res_nat["width"], res_nat["height"]), ((nw, nh), res_nat)
        page.evaluate(MEM_EXPORT_CLIP)

    # 3. 滚到第 3 节后，复制当前章节为长图：高度显著小于全文
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.goToElement(document.getElementById('3-公式与图表'), { smooth: false }); }")
    res_sec = page.evaluate("() => window.__postil.exportLongImage({ scope: 'section', dest: 'clipboard' })")
    assert res_sec and res_sec["section"] == "3 公式与图表", res_sec
    assert res_sec["height"] < h * 0.55 and res_sec["height"] > 400, (res_sec["height"], h)

    # 4. 配置更高的每段上限后，验证单张超高 PNG 仍可多分片截图与拼接
    app.send(tall_doc)
    Postil.wait_loaded(page, "tall.md")
    page.evaluate("() => window.__postil.setSettings({export:{imageSegmentHeight:16000}})")
    try:
        out_tall = WORK / "out" / "tall.png"
        res_tall = page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(out_tall))
        assert res_tall and out_tall.is_file(), res_tall
        assert res_tall["tiles"] >= 2 and res_tall["height"] > 8000, res_tall
        tall_bytes = out_tall.read_bytes()
        tw, th, _, _, _ = parse_png(tall_bytes)
        assert (tw, th) == (res_tall["width"], res_tall["height"])
        # 在第一片（< 8000）与第二片（> 8000）各抽样多行（避开恰好落在段落间距白行）
        band1 = list(range(200, min(th, 7800), 250))
        band2 = list(range(8200, th - 100, 250))
        t_rows = png_sample_rows(tall_bytes, band1 + band2)
        assert any(has_non_white(t_rows[y]) for y in band1), "多分片第一片不应空白"
        assert any(has_non_white(t_rows[y]) for y in band2), "多分片第二片不应空白"
    finally:
        page.evaluate("() => window.__postil.setSettings({export:{imageSegmentHeight:8000}})")
        # 切回 f8.md 并关闭 tall.md
        page.evaluate("(p) => { const m = window.__postil.mgr; const t = m.byPath(p); if (t) m.close(t.id, { record: false }); }", tall_doc)
        Postil.wait_loaded(page, "f8.md")
    return f"全文 {w}×{h}，章节 {res_sec['width']}×{res_sec['height']}，多分片 {tw}×{th}（{res_tall['tiles']} 片）"


@case("打印（Ctrl+P）：浅色准备、文档标题、@media print 隐藏界面与批注并展开全篇、打印后恢复")
def t_print(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    orig_title = page.evaluate("() => document.title")
    page.evaluate("""() => {
      window.__printCalls = [];
      window.__postil.usePrint(({ title }) => {
        window.__printCalls.push({
          title,
          scheme: document.documentElement.dataset.scheme,
          preparing: document.documentElement.classList.contains('export-prepare'),
          svgs: document.querySelectorAll('.doc.active .mermaid-block svg').length,
        });
      });
    }""")
    page.keyboard.press("Control+P")
    calls = wait_for(lambda: page.evaluate("() => window.__printCalls.length ? window.__printCalls : null"), what="Ctrl+P 触发打印")
    c = calls[0]
    assert c["title"] == "F8 导出综合测试", c
    assert c["scheme"] == "light" and c["preparing"] is True and c["svgs"] >= 1, c
    # 打印结束后恢复标题与类
    wait_for(lambda: not page.evaluate("() => window.__postil.exportState().busy"), what="打印恢复")
    assert page.evaluate("() => document.title") == orig_title
    assert not page.evaluate("() => document.documentElement.classList.contains('export-prepare')")

    # 校验 @media print CSS 生效
    page.emulate_media(media="print")
    try:
        styles = page.evaluate("""() => {
          const g = (s) => { const e = document.querySelector(s); return e ? getComputedStyle(e) : null; };
          return {
            tabbar: g('#tabbar').display,
            sidebar: g('#sidebar').display,
            statusbar: g('#statusbar').display,
            codeCopy: g('.doc.active .code-copy').display,
            frontMatter: g('.doc.active details.front-matter').display,
            paneOverflow: g('.doc.active .pane-read').overflowY,
            bodyOverflow: getComputedStyle(document.body).overflowY,
          };
        }""")
        assert styles["tabbar"] == "none" and styles["sidebar"] == "none" and styles["statusbar"] == "none", styles
        assert styles["codeCopy"] == "none" and styles["frontMatter"] == "none", styles
        assert styles["paneOverflow"] == "visible" and styles["bodyOverflow"] == "visible", styles
    finally:
        page.emulate_media(media="null")
        page.evaluate("() => window.__postil.usePrint(null)")
    return "标题、浅色、@media print 与恢复均通过"


@case("边界：暗色切浅色并恢复、批注与查找排除及恢复、源码/分屏未保存修改、缩放归 100%、超 5MB 未渲染拦截")
def t_edge_cases(app: Postil, main_doc: str, big_doc: str):
    page = next(iter(app.windows(1).values()))
    page.evaluate(MEM_EXPORT_CLIP)

    # 1. 添加批注与修改建议 + 打开查找高亮：导出默认不含批注与查找高亮，导出后两者都恢复
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      const p = Array.from(v.content.querySelectorAll('p')).find(el => el.textContent.includes('第一章节用于验证'));
      const tn = p.firstChild;
      const r = document.createRange();
      r.setStart(tn, 0);
      r.setEnd(tn, 4);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }""")
    page.evaluate("() => window.__postil.compose({ range: window.getSelection().getRangeAt(0).cloneRange() }, 'suggestion')")
    wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="批注输入框")
    page.fill(".cmt-composer .cc-replace", "导出不应出现的建议文字")
    page.fill(".cmt-composer .cc-body", "这条批注不应出现在导出物里")
    page.click(".cmt-composer [data-act='submit']")
    wait_for(lambda: ((page.evaluate("() => window.__postil.comments()") or {}).get("counts") or {}).get("total", 0) >= 1, what="批注创建")
    page.evaluate("() => window.getSelection().removeAllRanges()")

    # 打开页内查找制造高亮
    page.keyboard.press("Control+F")
    page.fill("#find-input", "第一章节")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") >= 1, what="查找命中")

    # 切换到暗色模式 + 放大到 150%
    page.evaluate("() => { window.__postil.setSchemeForTest('dark'); window.__postil.zoomBy(0.5); }")
    try:
        assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"
        assert abs(Postil.active(page)["zoom"] - 1.5) < 1e-6

        # 暗色 + 150% 缩放 + 有批注与查找下：导出 HTML、富文本、长图
        dark_html = page.evaluate("() => window.__postil.buildExportHtml()")
        assert 'data-scheme="light"' in dark_html
        assert "导出不应出现的建议文字" not in dark_html
        assert "这条批注不应出现在导出物里" not in dark_html
        dark_body = dark_html.split('<article class="content"', 1)[1]
        assert "cmt-ins" not in dark_body and "cmt-block" not in dark_body

        rich = page.evaluate("() => window.__postil.exportRich()")
        assert rich and "导出不应出现的建议文字" not in rich["html"] and "这条批注不应出现在导出物里" not in rich["html"]

        img_res = page.evaluate("() => window.__postil.exportLongImage({ scope: 'all', dest: 'clipboard' })")
        assert img_res and 1800 <= img_res["width"] <= 2000, f"150% 缩放下长图仍应按 100% 宽度输出，实际 {img_res}"
        # 确认暗色模式下导出的长图背景仍是纯白
        clip_item = page.evaluate("() => window.__exportClip[window.__exportClip.length - 1]")
        top_row = png_sample_rows(base64.b64decode(clip_item["pngBase64"]), [2])[2]
        assert top_row[0] == (255, 255, 255), f"暗色模式导出长图应为白底，实际 {top_row[0]}"

        # 验证导出后：暗色、缩放 150%、批注、查找高亮全部恢复
        assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"
        assert abs(Postil.active(page)["zoom"] - 1.5) < 1e-6
        assert page.evaluate("() => CSS.highlights.has('postil-find')") is True
        assert page.evaluate("() => CSS.highlights.has('postil-cmt-del') || CSS.highlights.has('postil-cmt')") is True
    finally:
        # 恢复浅色、100% 缩放、关闭查找
        page.evaluate("() => { window.__postil.setSchemeForTest('light'); window.__postil.zoomBy(0); }")
        page.keyboard.press("Escape")

    # 2. 源码模式 + 未保存修改（防抖 300ms 之前立即导出）：导出包含未保存修改，且不离开源码模式
    page.evaluate("() => window.__postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="编辑器")
    dirty_marker = "UNSAVED_F8_SOURCE_EDIT"
    page.evaluate("""(m) => {
      const ed = window.__postil.mgr.active().view.editor;
      ed.view.dispatch({ changes: { from: ed.doc.length, insert: '\\n\\n' + m + '\\n' } });
    }""", dirty_marker)
    assert Postil.active(page)["dirty"] is True
    src_html = page.evaluate("() => window.__postil.buildExportHtml()")
    assert dirty_marker in src_html, "源码模式未保存修改应立即进入导出结果"
    src_img = page.evaluate("() => window.__postil.exportLongImage({ scope: 'all', dest: 'clipboard' })")
    assert src_img and src_img["height"] > 1000
    assert Postil.active(page)["mode"] == "source" and Postil.active(page)["dirty"] is True

    # 3. 分屏模式光标块不泄露进导出 HTML
    page.evaluate("() => window.__postil.setMode('split')")
    split_html = page.evaluate("() => window.__postil.buildExportHtml()")
    assert "cursor-block" not in split_html.split('<article class="content"', 1)[1]

    # 放弃临时修改，回到阅读模式
    page.evaluate("() => window.__postil.mgr.active().view.discard()")
    page.evaluate("() => window.__postil.setMode('read')")

    # 4. 大文档（> 5MB 未渲染门禁）禁止导出并给出明确提示
    app.send(big_doc)
    Postil.wait_loaded(page, "big.md")
    assert Postil.active(page)["gated"] is True
    gated_res = page.evaluate("() => window.__postil.exportRich()")
    assert gated_res is None
    assert "还没有渲染" in page.evaluate("() => document.getElementById('toast').textContent")
    page.evaluate("(p) => { const m = window.__postil.mgr; m.close(m.byPath(p).id, { record: false }); }", big_doc)
    Postil.wait_loaded(page, "f8.md")

    return "暗色/批注/查找/源码未保存/分屏/缩放/大文档门禁 全部通过"


def png_diff_count(a_bytes: bytes, b_bytes: bytes) -> tuple[int, tuple[int, int], tuple[int, int]]:
    """逐像素比较两张 PNG，返回 (不同像素数, 尺寸A, 尺寸B)"""
    ia = Image.open(BytesIO(a_bytes)).convert("RGBA")
    ib = Image.open(BytesIO(b_bytes)).convert("RGBA")
    if ia.size != ib.size:
        return -1, ia.size, ib.size
    ba = ia.tobytes()
    bb = ib.tobytes()
    if ba == bb:
        return 0, ia.size, ib.size
    diff = sum(1 for i in range(0, len(ba), 4) if ba[i:i + 4] != bb[i:i + 4])
    return diff, ia.size, ib.size


def close_tab_by_path(page, path: str):
    page.evaluate("(p) => { const m = window.__postil.mgr; const t = m.byPath(p); if (t) m.close(t.id, { record: false, ask: false }); }", path)


def run_checks(items: list[tuple[str, object]]) -> str:
    """逐项运行检查并汇总所有失败，旧版上可以看到每一项各自失败"""
    errs = []
    ok = 0
    for name, fn in items:
        try:
            fn()
            ok += 1
        except Exception as e:  # noqa: BLE001
            errs.append(f"{name}: {e}")
    assert not errs, f"{len(errs)}/{len(items)} 项失败：\n  - " + "\n  - ".join(errs)
    return f"{ok}/{len(items)} 项通过"


@case("V0.4.6 隔离回归：PDF 准备期切标签/关标签、打印保留批注草稿、普通选区不进长图并恢复（01 / 02 / 13）")
def t_export_isolation(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    d = WORK / "docs"
    out = WORK / "out"

    def make_mermaid_doc(tag: str, heading: str, body_marker: str, n: int = 36) -> Path:
        lines = [f"# {heading}", "", f"{body_marker} 起始段落。", "", f"## {tag} Chapter", ""]
        for i in range(1, n + 1):
            lines += [f"```mermaid", f"flowchart LR", f"  {tag}A{i}[{tag}_N{i}] --> {tag}B{i}[{tag}_M{i}]", "```", ""]
        p = d / f"{tag.lower()}.md"
        p.write_text("\n".join(lines), encoding="utf-8", newline="\n")
        return p

    doc_b = d / "iso_b.md"
    doc_b.write_text("# SECOND DOC\n\n## Unrelated Chapter\n\nSECOND-BODY-UNRELATED\n", encoding="utf-8", newline="\n")
    doc_a = make_mermaid_doc("SRC", "SOURCE DOCUMENT", "SOURCE-BODY-EXPECTED", 36)
    doc_a2 = make_mermaid_doc("CLS", "CLOSING DOCUMENT", "CLOSING-BODY-EXPECTED", 36)

    def c01_switch_tab():
        app.send(str(doc_b))
        Postil.wait_loaded(page, "iso_b.md")
        app.send(str(doc_a))
        Postil.wait_loaded(page, "src.md")
        pdf_path = out / "iso_switch.pdf"
        if pdf_path.exists():
            pdf_path.unlink()
        try:
            # 异步发起 PDF 导出，在 36 张图准备期间切到 doc_b
            page.evaluate("""(p) => {
              window.__pdfSwitchDone = false;
              window.__pdfSwitchRes = null;
              window.__postil.exportPdf(p).then((r) => { window.__pdfSwitchRes = r; window.__pdfSwitchDone = true; });
            }""", str(pdf_path))
            wait_for(lambda: page.evaluate("() => document.documentElement.classList.contains('export-prepare')"), timeout=10, what="进入 export-prepare")
            page.evaluate("(p) => { const m = window.__postil.mgr; m.activate(m.byPath(p).id); }", str(doc_b))
            wait_for(lambda: page.evaluate("() => window.__pdfSwitchDone"), timeout=60, what="切标签后 PDF 完成")
            res = page.evaluate("() => window.__pdfSwitchRes")
            assert res and pdf_path.is_file(), f"PDF 未生成: {res}"
            doc = fitz.open(str(pdf_path))
            try:
                full_text = "\n".join(pg.get_text() for pg in doc)
                toc_titles = [row[1] for row in doc.get_toc()]
            finally:
                doc.close()
            assert "SOURCE-BODY-EXPECTED" in full_text, f"PDF 正文缺少源文档内容: {full_text[:300]!r}"
            assert "SECOND-BODY-UNRELATED" not in full_text, f"PDF 正文混入了另一标签内容: {full_text[:300]!r}"
            assert any("SOURCE DOCUMENT" in t or "SRC Chapter" in t for t in toc_titles), f"PDF 书签不是源文档: {toc_titles}"
            assert not any("Unrelated Chapter" in t or "SECOND DOC" in t for t in toc_titles), f"PDF 书签混入了另一标签: {toc_titles}"
            # 导出结束后界面停在 B，且 document.title 恢复为 B
            assert Postil.active(page)["path"].endswith("iso_b.md")
            title_after = page.evaluate("() => document.title")
            assert "iso_b.md" in title_after, f"导出后标题未恢复到活动标签: {title_after!r}"
        finally:
            close_tab_by_path(page, str(doc_a))

    def c01_close_tab():
        app.send(str(doc_a2))
        Postil.wait_loaded(page, "cls.md")
        pdf_path = out / "iso_closed.pdf"
        if pdf_path.exists():
            pdf_path.unlink()
        try:
            page.evaluate("""(p) => {
              window.__pdfCloseDone = false;
              window.__pdfCloseRes = 'pending';
              window.__postil.exportPdf(p).then((r) => { window.__pdfCloseRes = r; window.__pdfCloseDone = true; });
            }""", str(pdf_path))
            wait_for(lambda: page.evaluate("() => document.documentElement.classList.contains('export-prepare')"), timeout=10, what="进入 export-prepare")
            close_tab_by_path(page, str(doc_a2))
            wait_for(lambda: page.evaluate("() => window.__pdfCloseDone"), timeout=60, what="关闭原标签后导出结束")
            assert page.evaluate("() => window.__pdfCloseRes") is None, "原标签关闭后应取消导出"
            assert not pdf_path.exists(), "原标签关闭后不应写出 PDF 文件"
        finally:
            close_tab_by_path(page, str(doc_a2))
            close_tab_by_path(page, str(doc_b))
            Postil.wait_loaded(page, "f8.md")

    def c02_preserve_composer():
        Postil.wait_loaded(page, "f8.md")
        page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
        page.evaluate("""() => {
          window.__printSnap = [];
          window.__postil.usePrint(() => {
            const box = document.querySelector('.cmt-composer');
            window.__printSnap.push({ hiddenInPrint: box ? getComputedStyle(box).display : 'missing' });
          });
        }""")
        try:
            # 1) 普通批注草稿
            page.evaluate("""() => {
              const v = window.__postil.mgr.active().view;
              const p = Array.from(v.content.querySelectorAll('p')).find(el => el.textContent.includes('第一章节用于验证'));
              const r = document.createRange();
              r.setStart(p.firstChild, 0); r.setEnd(p.firstChild, 4);
              window.__postil.compose({ range: r }, 'comment');
            }""")
            wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="普通批注框打开")
            page.fill(".cmt-composer .cc-body", "UNSUBMITTED_COMMENT_DRAFT")
            page.focus(".cmt-composer .cc-body")
            page.keyboard.press("Control+P")
            wait_for(lambda: page.evaluate("() => window.__printSnap.length >= 1 && !window.__postil.exportState().busy"), timeout=15, what="打印结束")
            assert page.evaluate("() => window.__printSnap[0].hiddenInPrint") == "none"
            st1 = page.evaluate("""() => ({
              open: window.__postil.composerState().open,
              body: document.querySelector('.cmt-composer .cc-body')?.value || '',
              focused: document.activeElement === document.querySelector('.cmt-composer .cc-body'),
            })""")
            assert st1["open"] and st1["body"] == "UNSUBMITTED_COMMENT_DRAFT", f"打印丢弃了普通批注草稿: {st1}"
            assert st1["focused"], f"打印后未恢复普通批注焦点: {st1}"
            # 导出 HTML 也不能丢弃
            assert page.evaluate("() => !!window.__postil.buildExportHtml()")
            assert page.evaluate("() => window.__postil.composerState().open && document.querySelector('.cmt-composer .cc-body').value === 'UNSUBMITTED_COMMENT_DRAFT'")
            page.evaluate("() => window.__postil.composer.close()")

            # 2) 修改建议（替换文字 + 理由）
            page.evaluate("""() => {
              const v = window.__postil.mgr.active().view;
              const p = Array.from(v.content.querySelectorAll('p')).find(el => el.textContent.includes('第一章节用于验证'));
              const r = document.createRange();
              r.setStart(p.firstChild, 0); r.setEnd(p.firstChild, 4);
              window.__postil.compose({ range: r }, 'suggestion');
            }""")
            wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="修改建议框打开")
            page.fill(".cmt-composer .cc-replace", "DRAFT_REPLACE_TEXT")
            page.fill(".cmt-composer .cc-body", "DRAFT_REASON_TEXT")
            page.focus(".cmt-composer .cc-replace")
            page.keyboard.press("Control+P")
            wait_for(lambda: page.evaluate("() => window.__printSnap.length >= 2 && !window.__postil.exportState().busy"), timeout=15, what="第二次打印结束")
            st2 = page.evaluate("""() => ({
              open: window.__postil.composerState().open,
              kind: window.__postil.composerState().kind,
              rep: document.querySelector('.cmt-composer .cc-replace')?.value || '',
              body: document.querySelector('.cmt-composer .cc-body')?.value || '',
            })""")
            assert st2["open"] and st2["kind"] == "suggestion" and st2["rep"] == "DRAFT_REPLACE_TEXT" and st2["body"] == "DRAFT_REASON_TEXT", f"打印丢弃了修改建议草稿: {st2}"
        finally:
            page.evaluate("() => { window.__postil.composer.close(); window.__postil.usePrint(null); }")

    def c13_selection_not_in_long_image():
        sel_doc = d / "sel_clean.md"
        sel_doc.write_text("# 选区长图测试\n\n这里有一段普通正文文字用于选中测试。\n", encoding="utf-8", newline="\n")
        app.send(str(sel_doc))
        Postil.wait_loaded(page, "sel_clean.md")
        try:
            page.evaluate("() => window.getSelection().removeAllRanges()")
            p1 = out / "sel_none.png"
            p2 = out / "sel_word.png"
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p1))
            # 选中正文中的一个词
            selected = page.evaluate("""() => {
              const p = document.querySelector('.doc.active .content p');
              const r = document.createRange();
              r.setStart(p.firstChild, 4); r.setEnd(p.firstChild, 10);
              const s = window.getSelection();
              s.removeAllRanges(); s.addRange(r);
              return s.toString();
            }""")
            assert len(selected) == 6, selected
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p2))
            after = page.evaluate("() => window.getSelection().toString()")
            diff, sa, sb = png_diff_count(p1.read_bytes(), p2.read_bytes())
            assert diff == 0, f"普通文字选区蓝底进入了长图：diff={diff}px, sizes={sa} vs {sb}"
            assert after == selected, f"导出后用户选区未恢复：before={selected!r}, after={after!r}"
        finally:
            page.evaluate("() => window.getSelection().removeAllRanges()")
            close_tab_by_path(page, str(sel_doc))
            Postil.wait_loaded(page, "f8.md")

    return run_checks([
        ("01a-PDF切标签锁定源文档", c01_switch_tab),
        ("01b-PDF关闭原标签取消写入", c01_close_tab),
        ("02-打印与导出保留批注草稿", c02_preserve_composer),
        ("13-选区蓝底不进长图并恢复", c13_selection_not_in_long_image),
    ])


@case("V0.4.6 批注与版式回归：宽窗批注高亮、Mermaid 连线描边、PDF 宽表、长图宽表与长代码（03 / 04 / 05 / 06）")
def t_export_comments_and_layout(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    d = WORK / "docs"
    out = WORK / "out"

    def c03_wide_rail_comment_highlight():
        doc = d / "wide_cmt.md"
        doc.write_text("# 宽窗批注长图\n\n这一段正文将被添加文字批注，用来核对跨越 1100 像素阈值导出长图时是否残留黄色底色。\n", encoding="utf-8", newline="\n")
        app.send(str(doc))
        Postil.wait_loaded(page, "wide_cmt.md")
        try:
            assert page.evaluate("() => window.innerWidth") >= 1100, "默认窗口应 >= 1100px 以触发批注栏收起阈值"
            p_clean = out / "wide_cmt_clean.png"
            p_cmt = out / "wide_cmt_with.png"
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_clean))
            # 打开批注栏并添加文字批注，随后清除普通选区
            page.evaluate("() => window.__postil.setRail(true)")
            page.evaluate("""() => {
              const v = window.__postil.mgr.active().view;
              const p = v.content.querySelector('p');
              const r = document.createRange();
              r.setStart(p.firstChild, 4); r.setEnd(p.firstChild, 14);
              window.__postil.compose({ range: r }, 'comment');
            }""")
            wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="批注框打开")
            page.fill(".cmt-composer .cc-body", "宽窗测试批注")
            page.click(".cmt-composer [data-act='submit']")
            wait_for(lambda: page.evaluate("() => window.__postil.comments()?.rail?.on === true && (CSS.highlights.has('postil-cmt') || CSS.highlights.has('postil-cmt-on'))"), timeout=10, what="批注栏与高亮就绪")
            page.evaluate("() => window.getSelection().removeAllRanges()")
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_cmt))
            diff, sa, sb = png_diff_count(p_clean.read_bytes(), p_cmt.read_bytes())
            assert diff == 0, f"宽窗开批注栏导出的长图残留了批注高亮：diff={diff}px, sizes={sa} vs {sb}"
            assert page.evaluate("() => CSS.highlights.has('postil-cmt') || CSS.highlights.has('postil-cmt-on')"), "导出后阅读页批注高亮未恢复"
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c04_mermaid_edge_comment():
        doc = d / "mm_edge.md"
        doc.write_text("# 连线批注测试\n\n```mermaid\nflowchart LR\n  First --> Last\n  First -.-> Mid\n  Mid ==> Last\n```\n", encoding="utf-8", newline="\n")
        app.send(str(doc))
        Postil.wait_loaded(page, "mm_edge.md")
        try:
            wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block [data-edge][data-id]').length >= 3"), timeout=15, what="Mermaid 连线渲染")
            orig_stroke = page.evaluate("() => getComputedStyle(document.querySelector('.doc.active .mermaid-block [data-edge][data-id]')).stroke")
            assert orig_stroke and orig_stroke != "none", orig_stroke
            p_base = out / "edge_base.png"
            p_cmt = out / "edge_cmt.png"
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_base))
            # 给第一条连线加批注
            page.evaluate("""() => {
              const v = window.__postil.mgr.active().view;
              const blk = v.content.querySelector('.mermaid-block');
              const path = blk.querySelector('[data-edge][data-id]');
              const id = path.getAttribute('data-id');
              window.__postil.compose({ element: { kind: 'edge', el: path, block: blk, element: { type: 'mermaid-edge', id, text: '' } } }, 'comment');
            }""")
            wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="连线批注框打开")
            page.fill(".cmt-composer .cc-body", "核对这条连线")
            page.click(".cmt-composer [data-act='submit']")
            wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active path.cmt-el')"), timeout=10, what="连线标记生效")
            assert page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_cmt))
            diff, sa, sb = png_diff_count(p_base.read_bytes(), p_cmt.read_bytes())
            assert diff == 0, f"连线加批注后长图与原图不一致（疑似丢失线身）：diff={diff}px, sizes={sa} vs {sb}"
            # 打印介质下描边同样不能变成 none
            page.emulate_media(media="print")
            try:
                pr_stroke = page.evaluate("() => getComputedStyle(document.querySelector('.doc.active path.cmt-el')).stroke")
                assert pr_stroke == orig_stroke, f"打印介质下连线描边异常：got={pr_stroke!r}, want={orig_stroke!r}"
            finally:
                page.emulate_media(media="null")
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c05_wide_table_pdf():
        cols = 20
        hdr = "| " + " | ".join(f"H{c:02d}" for c in range(1, cols + 1)) + " |"
        sep = "| " + " | ".join("---" for _ in range(cols)) + " |"
        rows = [
            "| " + " | ".join(f"VAL{c:02d}" if c != 10 else f"`VAL{c:02d}`" for c in range(1, cols + 1)) + " |"
        ]
        for r in range(2, 46):
            rows.append("| " + " | ".join(f"R{r:02d}C{c:02d}" for c in range(1, cols + 1)) + " |")
        doc = d / "wide_tbl.md"
        doc.write_text("\n".join(["# 宽表 PDF 测试", "", hdr, sep, *rows, ""]), encoding="utf-8", newline="\n")
        app.send(str(doc))
        Postil.wait_loaded(page, "wide_tbl.md")
        pdf_path = out / "wide_tbl.pdf"
        try:
            page.emulate_media(media="print")
            try:
                fit = page.evaluate("""() => {
                  const c = document.querySelector('.doc.active .content').getBoundingClientRect();
                  const t = document.querySelector('.doc.active .content table').getBoundingClientRect();
                  return { contentR: c.right, tableR: t.right };
                }""")
                assert fit["tableR"] <= fit["contentR"] + 2, f"@media print 下宽表超出纸面: {fit}"
            finally:
                page.emulate_media(media="null")

            res = page.evaluate("(p) => window.__postil.exportPdf(p)", str(pdf_path))
            assert res and pdf_path.is_file(), res
            pdf = fitz.open(str(pdf_path))
            try:
                assert len(pdf) >= 2, f"期望跨页表格至少 2 页，实际 {len(pdf)}"
                # 按列（近似 x 坐标）拼合每个单元格折行后的文本，核对首、中、末列与跨页表头对齐
                def page_col_texts(pg):
                    cols_map: dict[int, list[tuple[float, float, str]]] = {}
                    for x0, y0, x1, y1, word, *_ in pg.get_text("words"):
                        # 跳过页眉页脚
                        if y0 < 30 or y1 > pg.rect.height - 30:
                            continue
                        bucket = None
                        for bx in cols_map:
                            if abs(bx - x0) < 12:
                                bucket = bx
                                break
                        if bucket is None:
                            bucket = int(round(x0))
                            cols_map[bucket] = []
                        cols_map[bucket].append((y0, x0, word))
                    ordered = []
                    for bx in sorted(cols_map):
                        parts = [w for _, _, w in sorted(cols_map[bx], key=lambda t: (round(t[0], 1), t[1]))]
                        ordered.append((bx, "".join(parts)))
                    return ordered

                p1_cols = page_col_texts(pdf[0])
                p2_cols = page_col_texts(pdf[1])
                assert len(p1_cols) == 20, f"第 1 页识别到的列数不为 20: {len(p1_cols)}"
                assert len(p2_cols) == 20, f"第 2 页识别到的列数不为 20: {len(p2_cols)}"
                all_col_text = ["".join(t for pg_cols in (page_col_texts(pg) for pg in pdf) if i < len(pg_cols) for t in (pg_cols[i][1],)) for i in range(20)]
                for idx, c in ((0, 1), (9, 10), (19, 20)):
                    col_s = all_col_text[idx]
                    for tok in (f"H{c:02d}", f"VAL{c:02d}", f"R45C{c:02d}"):
                        assert tok in col_s, f"第 {c} 列缺少 {tok}：{col_s[:120]!r}"
                    assert f"H{c:02d}" in p2_cols[idx][1], f"第 2 页第 {c} 列缺少重复表头 H{c:02d}"
                    assert abs(p1_cols[idx][0] - p2_cols[idx][0]) <= 3, f"跨页表头列 {c} 水平未对齐: p1={p1_cols[idx][0]}, p2={p2_cols[idx][0]}"
                words_p2 = pdf[1].get_text("words")
                max_x = max((w[2] for w in words_p2), default=0)
                assert max_x <= pdf[1].rect.width - 10, f"第 2 页文字越出页面右边界: max_x={max_x}, page_w={pdf[1].rect.width}"
            finally:
                pdf.close()
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c06_wide_table_and_long_code_png():
        def build_doc(col20_val: str, code_tail: str) -> str:
            hdr = "| " + " | ".join(f"COL{c:02d}" for c in range(1, 21)) + " |"
            sep = "| " + " | ".join("---" for _ in range(20)) + " |"
            row = "| " + " | ".join(col20_val if c == 20 else f"V{c:02d}" for c in range(1, 21)) + " |"
            code_line = "const payload = '" + ("abcdef0123456789_" * 14) + code_tail + "';"
            return f"# 宽内容长图测试\n\n{hdr}\n{sep}\n{row}\n\n```js\n{code_line}\n```\n"

        doc = d / "wide_png.md"
        doc.write_text(build_doc("LASTCOL_AAA", "TAIL_MARK_AAA"), encoding="utf-8", newline="\n")
        app.send(str(doc))
        Postil.wait_loaded(page, "wide_png.md")
        p_a = out / "wide_a.png"
        p_b = out / "wide_b.png"
        try:
            res_a = page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_a))
            assert res_a and p_a.is_file(), res_a
            # 只改动第 20 列和超长代码行尾：若两处都在最终 PNG 内绘制，两张图必在上下两块各自产生像素差异
            doc.write_text(build_doc("LASTCOL_ZZZ", "TAIL_MARK_ZZZ"), encoding="utf-8", newline="\n")
            page.evaluate("() => window.__postil.reload()")
            wait_for(lambda: "LASTCOL_ZZZ" in (page.evaluate("() => document.querySelector('.doc.active .content').textContent") or ""), timeout=10, what="文档更新")
            res_b = page.evaluate("(p) => window.__postil.exportLongImage({ scope: 'all', dest: 'file', path: p })", str(p_b))
            assert res_b and p_b.is_file(), res_b
            ia = Image.open(p_a).convert("RGBA")
            ib = Image.open(p_b).convert("RGBA")
            assert ia.size == ib.size, (ia.size, ib.size)
            w, h = ia.size
            pa, pb = ia.load(), ib.load()
            # 找出有像素差异的纵坐标分布：表格在上半区、代码块在下半区，两者都必须有可见差异
            diff_ys = set()
            for y in range(h):
                for x in range(w):
                    if pa[x, y] != pb[x, y]:
                        diff_ys.add(y)
                        break
            assert diff_ys, "宽表末列与超长代码行尾改动后长图无任何像素变化（说明两处均被截断）"
            mid = h // 2
            top_diff = any(y < mid for y in diff_ys)
            bot_diff = any(y >= mid for y in diff_ys)
            assert top_diff and bot_diff, f"仅部分区域绘制（top_diff={top_diff}, bot_diff={bot_diff}, min_y={min(diff_ys)}, max_y={max(diff_ys)}, h={h}）"
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    return run_checks([
        ("03-宽窗开批注栏长图无批注高亮", c03_wide_rail_comment_highlight),
        ("04-Mermaid连线批注保留线身", c04_mermaid_edge_comment),
        ("05-20列跨页宽表PDF完整可读", c05_wide_table_pdf),
        ("06-宽表与超长代码长图不截断", c06_wide_table_and_long_code_png),
    ])


@case("V0.4.6 HTML / PDF / 富文本 / 章节边界回归（07 / 08 / 09 / 10 / 11 / 12）")
def t_export_html_rich_edges(app: Postil, main_doc: str):
    page = next(iter(app.windows(1).values()))
    page.evaluate(MEM_EXPORT_CLIP)
    d = WORK / "docs"
    out = WORK / "out"

    def c07_missing_local_images():
        # 构造：缺失图片、打开后被移走的图片、位于文档目录外（父目录）被拒绝读取的图片
        sub = d / "img_case"
        sub.mkdir(parents=True, exist_ok=True)
        outside = WORK / "outside_denied.png"
        shutil.copy(SAMPLES / "assets" / "logo.png", outside)
        moved = sub / "moved-image.png"
        shutil.copy(SAMPLES / "assets" / "logo.png", moved)
        doc = sub / "missing_img.md"
        doc.write_text(
            "# 缺图测试\n\n"
            "![缺失图](private-missing-image.png)\n\n"
            "![已移走图](moved-image.png)\n\n"
            "![越权图](../../outside_denied.png)\n",
            encoding="utf-8",
            newline="\n",
        )
        # 在加载前就移走 moved-image.png，模拟打开/重载时图片已被移走
        moved.unlink()
        app.send(str(doc))
        Postil.wait_loaded(page, "missing_img.md")
        out_html = out / "missing_img.html"
        try:
            res_h = page.evaluate("(p) => window.__postil.exportHtml(p)", str(out_html))
            assert res_h and out_html.is_file(), res_h
            html = out_html.read_text(encoding="utf-8")
            assert "asset.localhost" not in html, "HTML 中残留 asset.localhost"
            assert str(sub).lower() not in html.lower() and "private-missing-image.png" not in html, "HTML 中泄露了本地路径"
            for label in ("缺失图", "已移走图", "越权图"):
                assert f"[图片缺失：{label}]" in html, f"HTML 缺少缺图提示: {label}"

            # 独立 Chromium 打开离线 HTML 应零报错
            browser = app.pw.chromium.launch(headless=True)
            try:
                p = browser.new_context(viewport={"width": 1200, "height": 800}).new_page()
                errs = []
                p.on("pageerror", lambda e: errs.append(str(e)))
                p.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
                p.goto(out_html.as_uri(), wait_until="load")
                assert not errs, f"缺图离线 HTML 在浏览器中报错: {errs}"
            finally:
                browser.close()

            # 富文本分支同样不泄露路径且给出缺图提示
            rich = page.evaluate("() => window.__postil.exportRich()")
            assert rich, rich
            assert "asset.localhost" not in rich["html"] and "asset.localhost" not in rich["text"], "富文本残留 asset.localhost"
            assert str(sub).lower() not in rich["html"].lower(), "富文本泄露本地目录"
            for label in ("缺失图", "已移走图", "越权图"):
                assert f"[图片缺失：{label}]" in rich["html"] and f"[图片缺失：{label}]" in rich["text"], f"富文本缺少缺图提示: {label}"
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c08_toc_heading_html():
        doc = d / "toc_heading.md"
        doc.write_text(
            "# 外壳同名标题测试\n\n"
            "## TOC\n\nTOC_SECTION_BODY\n\n"
            "## Main\n\nMAIN_SECTION_BODY\n\n"
            "## Content\n\nCONTENT_SECTION_BODY\n\n"
            "## Lightbox\n\nLIGHTBOX_SECTION_BODY\n\n"
            "## Menu\n\nMENU_SECTION_BODY\n\n"
            "## Toast\n\nTOAST_SECTION_BODY\n",
            encoding="utf-8",
            newline="\n",
        )
        app.send(str(doc))
        Postil.wait_loaded(page, "toc_heading.md")
        out_html = out / "toc_heading.html"
        try:
            assert page.evaluate("(p) => window.__postil.exportHtml(p)", str(out_html))
            browser = app.pw.chromium.launch(headless=True)
            try:
                p = browser.new_context(viewport={"width": 1400, "height": 800}).new_page()
                p.goto(out_html.as_uri(), wait_until="load")
                info = p.evaluate("""() => {
                  const tocs = Array.from(document.querySelectorAll('[id="toc"]'));
                  const h2 = document.querySelector('article.content h2#toc');
                  const nav = document.querySelector('.postil-toc');
                  const link = nav && nav.querySelector('a[href="#toc"]');
                  const lr = link ? link.getBoundingClientRect() : null;
                  const hit = lr ? document.elementFromPoint(lr.left + 10, lr.top + lr.height / 2) : null;
                  const others = ['main', 'content', 'lightbox', 'toast'].map((id) => {
                    const el = document.querySelector('article.content h2#' + id);
                    const cs = el ? getComputedStyle(el) : null;
                    return { id, count: document.querySelectorAll('[id="' + id + '"]').length, pos: cs?.position, disp: cs?.display };
                  });
                  return {
                    tocIdCount: tocs.length,
                    tocTag: tocs[0]?.tagName,
                    h2Pos: h2 ? getComputedStyle(h2).position : null,
                    hitIsLink: !!(hit && link && (hit === link || link.contains(hit))),
                    others,
                  };
                }""")
                assert info["tocIdCount"] == 1 and info["tocTag"] == "H2", f"离线 HTML 存在重复 id=toc: {info}"
                assert info["h2Pos"] == "static", f"正文 h2#toc 脱离了文档流: {info}"
                assert info["hitIsLink"], f"目录链接被正文标题遮挡无法点击: {info}"
                for o in info["others"]:
                    assert o["count"] == 1 and o["pos"] == "static" and o["disp"] != "none", f"同名标题异常: {o}"
            finally:
                browser.close()
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c09_toc_heading_pdf():
        doc = d / "toc_heading_pdf.md"
        doc.write_text(
            "# 外壳同名标题测试\n\n"
            "## TOC\n\nTOC_SECTION_BODY\n\n"
            "## Menu\n\nMENU_SECTION_BODY\n\n"
            "## Toast\n\nTOAST_SECTION_BODY\n",
            encoding="utf-8",
            newline="\n",
        )
        app.send(str(doc))
        Postil.wait_loaded(page, "toc_heading_pdf.md")
        out_pdf = out / "toc_heading.pdf"
        try:
            assert page.evaluate("(p) => window.__postil.exportPdf(p)", str(out_pdf))
            pdf = fitz.open(str(out_pdf))
            try:
                text = "\n".join(pg.get_text() for pg in pdf)
                toc = pdf.get_toc()
            finally:
                pdf.close()
            for name in ("TOC", "Menu", "Toast"):
                assert name in text, f"PDF 正文丢失标题 {name}: {text[:300]!r}"
                assert any(lvl == 2 and name in title for lvl, title, _ in toc), f"PDF 书签缺少二级标题 {name}: {toc}"
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c10_rich_selection_plain_text():
        doc = d / "rich_sel.md"
        doc.write_text(
            "# 选区富文本测试\n\n"
            "公式段落 $x^2 + 1$ 在这里。\n\n"
            "```js\nconst alpha = 1;\nconst beta = 2;\n```\n\n"
            "行内格式：**加粗文本**、*斜体文本*、[外链文本](https://example.com/a)、[**_嵌套样式_**](https://example.com/b)。\n",
            encoding="utf-8",
            newline="\n",
        )
        app.send(str(doc))
        Postil.wait_loaded(page, "rich_sel.md")
        try:
            # 跨选含公式的段落和两行 JS 代码
            page.evaluate("""() => {
              const v = window.__postil.mgr.active().view;
              const p = v.content.querySelector('p');
              const cb = v.content.querySelector('.code-block');
              const r = document.createRange();
              r.setStart(p, 0);
              r.setEnd(cb, cb.childNodes.length);
              const s = window.getSelection();
              s.removeAllRanges(); s.addRange(r);
            }""")
            res = page.evaluate("() => window.__postil.exportRich()")
            assert res and res["selection"], res
            assert 'alt="x^2 + 1"' in res["html"], res["html"][:400]
            txt = res["text"]
            assert txt.count("x^2 + 1") == 1, f"纯文本重复输出公式: {txt!r}"
            assert "复制" not in txt and "js复制" not in txt, f"纯文本包含复制按钮: {txt!r}"
            assert "const alpha = 1;" in txt and "const beta = 2;" in txt, f"纯文本缺少代码内容: {txt!r}"
            assert "1\n2\nconst alpha" not in txt, f"纯文本残留行号: {txt!r}"

            # 仅在代码块内选中两行：纯文本保留换行
            page.evaluate("""() => {
              const code = document.querySelector('.doc.active .content .code-block pre code');
              const r = document.createRange();
              r.selectNodeContents(code);
              const s = window.getSelection();
              s.removeAllRanges(); s.addRange(r);
            }""")
            res_code = page.evaluate("() => window.__postil.exportRich()")
            assert "const alpha = 1;\nconst beta = 2;" in res_code["text"], f"代码块选区纯文本丢失换行: {res_code['text']!r}"
        finally:
            page.evaluate("() => window.getSelection().removeAllRanges()")
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c11_source_current_section_boundary():
        # 构造文档使 `## Later` 恰好位于零基第 62 行
        lines = ["# 章节边界", "", "## Earlier", ""]
        while len(lines) < 62:
            lines.append(f"Earlier 正文第 {len(lines)} 行内容。")
        lines.append("## Later")
        lines.append("")
        for i in range(1, 35):
            lines.append(f"Later 正文第 {i} 行内容。")
        doc = d / "sec_bound.md"
        doc.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
        app.send(str(doc))
        Postil.wait_loaded(page, "sec_bound.md")
        try:
            page.evaluate("() => window.__postil.setMode('source')")
            wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="编辑器就绪")
            ln_later = page.evaluate("() => Number(document.querySelector('.doc.active .content h2#later').getAttribute('data-line'))")
            assert ln_later == 62, ln_later

            def sec_at(target_line: float, lo: float, hi: float):
                page.evaluate("(ln) => { const ed = window.__postil.mgr.active().view.editor; ed.scrollToLine(ln, { settle: true }); }", target_line)
                actual = wait_for(
                    lambda: (lambda v: v if lo <= v < hi else None)(page.evaluate("() => window.__postil.editor().topLine")),
                    timeout=5,
                    what=f"源码顶行落入 [{lo}, {hi})",
                )
                r = page.evaluate("() => window.__postil.exportLongImage({ scope: 'section', dest: 'clipboard' })")
                assert r, f"line={target_line} (actual={actual}) 导出失败"
                return r["section"], actual

            s_prev, a_prev = sec_at(61.36, 61.0, 62.0)
            assert s_prev == "Earlier", f"停在标题前一行 (top={a_prev:.2f}) 不应切到下一章: got={s_prev!r}"
            s_on, a_on = sec_at(62.2, 62.0, 63.0)
            assert s_on == "Later", f"停在标题行 (top={a_on:.2f}) 应命中 Later: got={s_on!r}"
            s_next, a_next = sec_at(63.2, 63.0, 64.0)
            assert s_next == "Later", f"停在标题后一行 (top={a_next:.2f}) 应命中 Later: got={s_next!r}"
        finally:
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    def c12_rich_inline_ancestor_preserved():
        doc = d / "rich_inline.md"
        doc.write_text(
            "# 行内格式测试\n\n"
            "前缀 **纯加粗测试** 中间 *纯斜体测试* 连接 [纯外链测试](https://example.com/ok) 以及 [**_嵌套三层测试_**](https://example.com/nest) 后缀。\n",
            encoding="utf-8",
            newline="\n",
        )
        app.send(str(doc))
        Postil.wait_loaded(page, "rich_inline.md")
        try:
            def copy_inner(selector: str, start: int = 1, end: int = 4):
                page.evaluate("""([sel, a, b]) => {
                  const el = document.querySelector('.doc.active .content ' + sel);
                  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                  const tn = w.nextNode();
                  const r = document.createRange();
                  r.setStart(tn, a); r.setEnd(tn, b);
                  const s = window.getSelection();
                  s.removeAllRanges(); s.addRange(r);
                }""", [selector, start, end])
                return page.evaluate("() => window.__postil.exportRich()")

            r_strong = copy_inner("p > strong")
            assert "<strong" in r_strong["html"] and "font-weight:700" in r_strong["html"].replace(" ", ""), f"加粗选区丢失加粗: {r_strong['html']}"

            r_em = copy_inner("p > em")
            assert "<em" in r_em["html"] and "font-style:italic" in r_em["html"].replace(" ", ""), f"斜体选区丢失斜体: {r_em['html']}"

            r_link = copy_inner('p > a[href="https://example.com/ok"]')
            assert '<a href="https://example.com/ok"' in r_link["html"], f"链接选区丢失 href: {r_link['html']}"

            r_nest = copy_inner('p > a[href="https://example.com/nest"] em')
            h_nest = r_nest["html"]
            assert '<a href="https://example.com/nest"' in h_nest and "<strong" in h_nest and "<em" in h_nest, f"嵌套选区丢失祖先格式: {h_nest}"

            # 跨元素选区同样正常
            page.evaluate("""() => {
              const p = document.querySelector('.doc.active .content p');
              const r = document.createRange();
              r.selectNodeContents(p);
              const s = window.getSelection();
              s.removeAllRanges(); s.addRange(r);
            }""")
            r_cross = page.evaluate("() => window.__postil.exportRich()")
            assert "<strong" in r_cross["html"] and "<em" in r_cross["html"] and 'href="https://example.com/ok"' in r_cross["html"]
        finally:
            page.evaluate("() => window.getSelection().removeAllRanges()")
            close_tab_by_path(page, str(doc))
            Postil.wait_loaded(page, "f8.md")

    return run_checks([
        ("07-本地图片不可读不泄露路径", c07_missing_local_images),
        ("08-TOC等同名标题离线HTML", c08_toc_heading_html),
        ("09-TOC等同名标题PDF正文与书签", c09_toc_heading_pdf),
        ("10-富文本选区纯文本无重复公式与控件", c10_rich_selection_plain_text),
        ("11-源码模式当前章节零基行号边界", c11_source_current_section_boundary),
        ("12-仅选中行内格式保留祖先标签", c12_rich_inline_ancestor_preserved),
    ])


@case("日志检查：全程无未预期前端错误")
def t_no_js_errors(app: Postil):
    log = app.log_text()
    js_errs = [line for line in log.splitlines() if "[js-error]" in line]
    for expected in EXPECTED_JS_ERRORS:
        js_errs.remove(expected)
    assert not js_errs, f"发现前端错误：\n" + "\n".join(js_errs)
    return f"0 个未预期错误，故障注入已核对 {len(EXPECTED_JS_ERRORS)} 条"


# ---------------------------------------------------------------------------
@case("V0.4.10 回归：导出期间跨窗口切换主题，离线图表完整且保持发起时的浅色")
def t_diagram_export_races(app: Postil):
    page = next(iter(app.windows(1).values()))
    doc = WORK / "docs" / "export-themes.md"
    diagrams = [f"```mermaid\nflowchart LR\n A[Unique {i}]-->B[Next]\n```" for i in range(22)]
    doc.write_text("\n\n".join(diagrams[:14] + ["间隔段落。\n\n" * 200] + diagrams[14:]), encoding="utf-8")
    page.evaluate("() => { __postil.setSchemeForTest(null); return __postil.setSettings({appearance:{scheme:'dark',theme:'postil'}}); }")
    page.evaluate("() => __postil.run('newWindow')")
    other = next(p for p in app.windows(2).values() if p != page)
    browser = app.pw.chromium.launch()
    offline = browser.new_page()

    def start_export(name):
        path = WORK / "out" / name
        page.evaluate("""path => { window.exportDone = __postil.exportHtml(path); }""", str(path))
        page.wait_for_function("() => document.documentElement.classList.contains('export-prepare')")
        return path

    def inspect_export(path, theme):
        assert page.evaluate("() => window.exportDone")
        offline.goto(path.as_uri())
        state = offline.evaluate("""() => {
          const root = document.documentElement, blocks = [...document.querySelectorAll('.mermaid-block')];
          return [root.dataset.theme, root.dataset.scheme, blocks.length,
                  blocks.filter(b => b.querySelector('svg') && b.dataset.rendered === root.dataset.theme+'|light').length,
                  getComputedStyle(blocks[0].querySelector('.node rect')).fill];
        }""")
        expected = "rgb(238, 242, 253)" if theme == "postil" else "rgb(234, 242, 251)"
        assert state == [theme, "light", 22, 22, expected], state

    try:
        # 只暂停第一张真实图的一次渲染，让跨窗口设置确定发生在导出排队期间。
        page.evaluate("""() => {
          const render = mermaid.render;
          mermaid.render = async (...args) => {
            mermaid.render = render;
            await new Promise(resolve => { window.resumeDiagram = resolve; });
            return render.apply(mermaid, args);
          };
        }""")
        page.evaluate("path => __postil.mgr.handleOpen({tabs:[{path}]})", str(doc))
        page.wait_for_function("() => !!window.resumeDiagram")
        queued = start_export("queued-themes.html")
        other.evaluate("() => __postil.setSettings({appearance:{theme:'report'}})")
        page.wait_for_function("() => __postil.appearance().theme === 'report'")
        page.evaluate("() => window.resumeDiagram()")
        inspect_export(queued, "postil")

        page.evaluate("() => __postil.drawAllDiagrams()")
        page.evaluate("() => __postil.setSettings({appearance:{scheme:'light'}})")
        page.evaluate("() => __postil.drawAllDiagrams()")
        # 正文已准备好、克隆前暂停样式读取，覆盖暗色缓存同步回填。
        page.evaluate("""() => {
          const fetchResource = window.fetch;
          window.fetch = async (...args) => {
            if (args[0] === 'themes/base.css') {
              window.fetch = fetchResource;
              await new Promise(resolve => { window.resumeCss = resolve; });
            }
            return fetchResource(...args);
          };
        }""")
        cached = start_export("cached-themes.html")
        page.wait_for_function("() => !!window.resumeCss")
        other.evaluate("() => __postil.setSettings({appearance:{scheme:'dark'}})")
        page.wait_for_function("() => __postil.appearance().scheme === 'dark'")
        page.evaluate("() => window.resumeCss()")
        inspect_export(cached, "report")
        assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"

        # 第二个窗口尚未加载绘图库。加载失败时保留目标的原始字节。
        dest = WORK / "out" / "preserved.html"
        dest.write_bytes(b"previous export")
        other.evaluate("""() => {
          const head = document.head, append = head.appendChild;
          head.appendChild = function(node) {
            if (node.tagName === 'SCRIPT' && node.src.endsWith('/mermaid.min.js')) {
              queueMicrotask(() => node.dispatchEvent(new Event('error')));
              return node;
            }
            return append.call(this, node);
          };
        }""")
        other.evaluate("path => __postil.mgr.handleOpen({tabs:[{path}]})", str(doc))
        Postil.wait_loaded(other, doc.name)
        previous_log = app.log_text()
        assert other.evaluate("path => __postil.exportHtml(path)", str(dest)) is None
        assert dest.read_bytes() == b"previous export"
        expected = "[js-error] 导出 HTML 失败：第 1 行图表尚未绘制完成"
        diagnostic = wait_for(lambda: next((line for line in app.log_text()[len(previous_log):].splitlines()
                                             if line.endswith(expected)), None), what="图表导出失败诊断")
        EXPECTED_JS_ERRORS.append(diagnostic)
    finally:
        page.evaluate("() => { window.resumeDiagram?.(); window.resumeCss?.(); }")
        browser.close()
        close_tab_by_path(other, str(doc))
        if len(app.windows()) == 2:
            other.evaluate("() => __postil.run('closeTab')")
        close_tab_by_path(page, str(doc))
        page.evaluate("() => __postil.setSettings({appearance:{theme:'postil',scheme:'system'}})")


@case("V0.4.10 回归：带冻结表头批注的 PDF 与干净 PDF 表格像素一致")
def t_frozen_header_pdf(app: Postil):
    page = next(iter(app.windows(1).values()))
    doc = WORK / "docs" / "frozen-header.md"
    row = "| " + " | ".join(f"HEAD{i:02d}" for i in range(24)) + " |"
    doc.write_text("# Table audit\n\n" + "\n".join([row, "|" + "---|" * 24, row, row]), encoding="utf-8")
    app.send(str(doc))
    Postil.wait_loaded(page, doc.name)

    def table_pixels(name):
        target = WORK / "out" / name
        assert page.evaluate("p => __postil.exportPdf(p)", str(target))
        with fitz.open(target) as pdf:
            pix = pdf[0].get_pixmap(clip=fitz.Rect(20, 60, 576, 280))
            return pix.samples

    try:
        page.evaluate("() => { __postil.setRail(false); return __postil.setSettings({appearance:{freezeFirstColumn:true,contentWidth:560}}); }")
        clean = table_pixels("clean-header.pdf")
        page.evaluate("""() => { const cm=__postil.cm(), th=document.querySelector('.doc.active .frozen th');
          return cm.add({scope:'element', anchor:cm.anchorForCell(th), body:'核对表头'}); }""")
        header = page.locator(".doc.active .frozen th.cmt-cell")
        assert "gradient" in header.evaluate("e => getComputedStyle(e).backgroundImage")
        assert table_pixels("marked-header.pdf") == clean
        assert "gradient" in header.evaluate("e => getComputedStyle(e).backgroundImage")
    finally:
        close_tab_by_path(page, str(doc))
        page.evaluate("() => __postil.setSettings({appearance:{freezeFirstColumn:false,contentWidth:860}})")


def main():
    global WORK, NATIVE_CLIP
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default="")
    ap.add_argument("--native-clipboard", action="store_true")
    args = ap.parse_args()
    NATIVE_CLIP = args.native_clipboard

    tmp = None
    if args.work:
        WORK = Path(args.work).resolve()
        WORK.mkdir(parents=True, exist_ok=True)
    else:
        tmp = tempfile.TemporaryDirectory(prefix="postil-f8-")
        WORK = Path(tmp.name)

    main_doc, tall_doc, big_doc = prepare_docs()
    app = Postil(Path(args.exe), WORK / "data")
    print(f"F8 导出端到端测试：{app.exe}（work={WORK}，native_clip={NATIVE_CLIP}）")
    try:
        t_ui_entries(app, main_doc)
        t_copy_rich(app, main_doc)
        t_export_html(app, main_doc)
        t_export_pdf(app, main_doc)
        t_long_image(app, main_doc, tall_doc)
        t_print(app, main_doc)
        t_edge_cases(app, main_doc, big_doc)
        t_export_isolation(app, main_doc)
        t_export_comments_and_layout(app, main_doc)
        t_export_html_rich_edges(app, main_doc)
        t_frozen_header_pdf(app)
        t_diagram_export_races(app)
        t_no_js_errors(app)
    finally:
        app.kill()
        if tmp is not None:
            for _ in range(5):
                try:
                    tmp.cleanup()
                    break
                except OSError:
                    time.sleep(0.2)

    passed = sum(1 for _, ok, _ in RESULTS if ok)
    total = len(RESULTS)
    print(f"\n结果：{passed}/{total} 通过")
    sys.exit(0 if passed == total else 1)


if __name__ == "__main__":
    main()
