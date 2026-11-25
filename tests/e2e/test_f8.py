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
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import SAMPLES, ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
WORK = Path(tempfile.gettempdir())
NATIVE_CLIP = False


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
    body_html = html.split('<article id="content"', 1)[1]
    assert "mermaid-src" not in body_html and "code-copy" not in body_html
    # 静态目录：开头唯一 H1 不进目录，四个二级标题进目录
    assert '<nav id="toc"' in html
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
        assert p.evaluate("() => getComputedStyle(document.getElementById('toc')).display") == "flex"
        toc_links = p.evaluate("() => Array.from(document.querySelectorAll('#toc .toc-item a')).map(a => a.textContent)")
        assert toc_links == ["1 概述", "2 代码与表格", "3 公式与图表", "4 末节"], toc_links
        img_w = p.evaluate("() => document.querySelector('#content img').naturalWidth")
        assert img_w == 128, img_w
        svg_box = p.evaluate("() => { const r = document.querySelector('#content .mermaid-block svg').getBoundingClientRect(); return { w: r.width, h: r.height }; }")
        assert svg_box["w"] > 80 and svg_box["h"] > 30, svg_box
        # 点击 Mermaid 图打开离线灯箱，按 Esc 关闭
        p.click("#content .mermaid-block")
        assert p.evaluate("() => !!document.getElementById('lightbox')")
        p.keyboard.press("Escape")
        assert p.evaluate("() => !document.getElementById('lightbox')")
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

    # 4. 超高文档（> 8000 输出像素）：验证多分片截图与拼接
    app.send(tall_doc)
    Postil.wait_loaded(page, "tall.md")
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
        page.emulate_media(media="screen")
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
    assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"
    assert abs(Postil.active(page)["zoom"] - 1.5) < 1e-6

    # 暗色 + 150% 缩放 + 有批注与查找下：导出 HTML、富文本、长图
    dark_html = page.evaluate("() => window.__postil.buildExportHtml()")
    assert 'data-scheme="light"' in dark_html
    assert "导出不应出现的建议文字" not in dark_html
    assert "这条批注不应出现在导出物里" not in dark_html
    dark_body = dark_html.split('<article id="content"', 1)[1]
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
    assert "cursor-block" not in split_html.split('<article id="content"', 1)[1]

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


@case("日志检查：全程 0 前端错误")
def t_no_js_errors(app: Postil):
    log = app.log_text()
    js_errs = [line for line in log.splitlines() if "[js-error]" in line]
    assert not js_errs, f"发现前端错误：\n" + "\n".join(js_errs)
    return "0 js-error"


# ---------------------------------------------------------------------------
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
