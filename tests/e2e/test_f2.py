"""F2 阅读视图端到端测试：渲染能力、目录、页内查找、看大图、双击跳源码、增量渲染、图表懒渲染、大文档、链接，
以及侧栏按窗口记住（F9-04）、窄窗口时侧栏浮层。

用法：
  python -X utf8 tests/e2e/test_f2.py [--exe host/target/release/postil.exe] [--work <临时目录>] [--native-clipboard]

和 test_f1.py 一样：不注入全局输入（页面内操作走 CDP），窗口不抢前台，进程按 PID 结束。
测试文档在 --work 目录下现生成，不进 tests/samples。
复制图片默认写进页面里的内存出口，不碰系统剪贴板；--native-clipboard 时第一张图写进 Windows 剪贴板并读回核对，
会覆盖当前用户的剪贴板，只在独立的测试用户会话里用。
"""
from __future__ import annotations

import argparse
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
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import SAMPLES, ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}
WORK = Path(tempfile.gettempdir())
LINES: dict[str, int] = {}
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
                traceback.print_exc(limit=3)
        return run
    return deco


# ---------------------------------------------------------------------------
# 测试文档
def filler(tag: str, n: int) -> list[str]:
    out = []
    for i in range(1, n + 1):
        out += [f"{tag} 的第 {i} 段：这是用来撑开篇幅的正文，Postil reading view filler text {i}。", ""]
    return out


def build_f2_doc() -> str:
    """返回文本，同时把关心的源码行号（从 0 开始）记到 LINES"""
    L: list[str] = []

    def mark(key):
        LINES[key] = len(L)

    L += ["---", "title: F2 阅读视图测试", "author: Postil", "---", ""]
    mark("h1")
    L += ["# F2 阅读视图测试", ""]
    mark("link_top")
    L += ["[跳到查找一节](#4-查找) · [危险链接](ms-msdt:/id%20PCWDiagnostic) · [另一份文档](other.md) · [官网](https://example.com)", ""]
    L += ["## 1 概述", ""]
    mark("para_multi")
    L += ["这一段有三行源码，", "第二行接着写，", "第三行结束。脚注在这里[^1]。", ""]
    L += ["> [!TIP]", "> 这是 GitHub 提示卡片。", ""]
    L += ["- [ ] 待办任务", "- [x] 完成的任务", "", "~~删除线~~ 和自动链接 https://example.com/auto", ""]
    L += ["| 列一 | 列二 |", "|---|---|", "| 甲 | 乙 |", "| 丙 | 丁 |", ""]
    L += ["行内公式 $a^2 + b^2 = c^2$。", "", "![标志](assets/logo.png)", ""]
    L += filler("概述", 12)
    L += ["## 2 代码", ""]
    mark("fence")
    L += ["```python", "def first():", "    return 1", "def third_line():", "    return 3", "```", ""]
    L += filler("代码", 12)
    mark("h2_1")
    L += ["### 2.1 子节", ""]
    L += filler("子节", 14)
    L += ["## 3 图表", ""]
    mark("mermaid")
    L += ["```mermaid", "flowchart LR", "    A[开始] --> B[读]", "    B --> C[批]", "```", ""]
    mark("para_dbl")
    L += ["双击这一段跳到源码。", ""]
    L += filler("图表", 14)
    L += ["## 4 查找", ""]
    mark("find_para")
    L += ["关键词 Cobalt 出现在这里，小写 cobalt，大写 COBALT。", "", "版本号 1.2.3 和 4.5.6；**加粗**文字跨越行内元素。", ""]
    L += filler("查找", 14)
    L += ["## 5 末节", ""]
    mark("tail_para")
    L += ["末节的段落，增量渲染测试会改写这一段。", ""]
    # 以下放在末节，不改变前面各节的篇幅（增量渲染、懒渲染的用例按位置判断）
    # 分行写的两张等高图片（渲染后并排）和独立 HTML 块里的图片：“定位源码”各自跳到自己的行
    mark("img_a")
    L += ["![甲](assets/a64.png)", "![乙](assets/b96.png)", ""]
    mark("img_html")
    L += ['<p align="center"><img src="assets/logo.png" alt="丙"></p>', ""]
    # 正文里看得见的 .ct-en（不在提示卡片标题里）：照常查找、统计
    L += ['Before <span class="ct-en">VisibleEnglishWord</span> after.', ""]
    # 从右向左书写的文字：源码光标画在插入点上
    mark("rtl")
    L += ["希伯来文：שלום עולם。", ""]
    L += filler("末节", 6)
    L += ["[^1]: 脚注的内容。", ""]
    return "\n".join(L)


def write_doc(name: str, text: str) -> str:
    p = WORK / "docs" / name
    p.parent.mkdir(parents=True, exist_ok=True)
    # 固定写 LF：Windows 上默认会转成 CRLF，测试里按行切分就对不上了
    p.write_text(text, encoding="utf-8", newline="\n")
    return str(p)


def write_png(p: Path, w: int, h: int, rgb=(200, 80, 40)):
    """纯色 RGB PNG"""
    def chunk(t: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + t + data + struct.pack(">I", zlib.crc32(t + data) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    p.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                  + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def prepare_docs():
    d = WORK / "docs"
    (d / "assets").mkdir(parents=True, exist_ok=True)
    shutil.copy(SAMPLES / "assets" / "logo.png", d / "assets" / "logo.png")
    # 等高、不等宽的两张图：并排图片的定位源码、连续复制两张图
    write_png(d / "assets" / "a64.png", 64, 64)
    write_png(d / "assets" / "b96.png", 96, 64, (40, 120, 200))
    shutil.copy(SAMPLES / "other.md", d / "other.md")
    return write_doc("f2.md", build_f2_doc())


def active_view(page, expr: str):
    return page.evaluate(f"() => {{ const v = window.__postil.mgr.active().view; return {expr}; }}")


def activate(page, path: str):
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", path)
    return Postil.wait_loaded(page, Path(path).name)


def read_top(page) -> float:
    return page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop")


def wait_editor(page):
    """等当前标签的源码编辑器建好"""
    return wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="源码编辑器")


def src_line(page) -> str:
    """源码编辑器里光标所在行的文字"""
    return active_view(page, "v.editor.doc.lineAt(v.editor.view.state.selection.main.head).text")


def in_view(page, selector: str, pane: str = ".pane-read") -> bool:
    return page.evaluate("""([sel, pane]) => {
      const e = document.querySelector('.doc.active ' + sel), p = document.querySelector('.doc.active ' + pane);
      if (!e || !p) return false;
      const r = e.getBoundingClientRect(), q = p.getBoundingClientRect();
      return r.top >= q.top - 2 && r.top < q.bottom - 10;
    }""", [selector, pane])


# ---------------------------------------------------------------------------
@case("渲染能力：GFM、脚注、front matter、提示卡片、代码行号与复制、KaTeX、Mermaid、本地图片")
def t_render(app: Postil, doc: str):
    app.launch(doc)
    page = next(iter(app.windows(1, timeout=20).values()))
    Postil.wait_loaded(page, "f2.md")
    q = lambda sel: page.evaluate("(s) => document.querySelectorAll('.doc.active .content ' + s).length", sel)  # noqa: E731
    checks = {
        "front matter": "details.front-matter", "提示卡片": "blockquote.callout-tip", "任务列表": ".contains-task-list input[type=checkbox]",
        "删除线": "s", "自动链接": "a[href='https://example.com/auto']", "表格": ".table-wrap table", "脚注": ".footnotes li",
        "代码行号": ".code-block .ln", "复制按钮": ".code-copy", "KaTeX": ".katex", "关键词高亮": ".hljs-keyword",
    }
    missing = [k for k, s in checks.items() if not q(s)]
    assert not missing, missing
    # 图在文档中段：打开时不画（懒渲染），滚过去才画
    assert q(".mermaid-block svg") == 0
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["mermaid"])
    wait_for(lambda: q(".mermaid-block svg") >= 1, what="Mermaid")
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    w = wait_for(lambda: page.evaluate("() => { const i = document.querySelector('.doc.active .content img'); return i && i.complete && i.naturalWidth; }"), what="本地图片")
    assert w == 128, w
    # 所有块都带源码行号，多行段落带结束行
    para = page.evaluate("(l) => { const e = document.querySelector(`.doc.active .content p[data-line='${l}']`); return e && e.getAttribute('data-line-end'); }", LINES["para_multi"])
    assert para == str(LINES["para_multi"] + 3), para
    return f"{len(checks)} 项 + Mermaid + 图片"


@case("目录：标题层级（开头唯一的一级标题不进目录）、点击跳转、滚动时高亮当前章节、折叠、Ctrl+B 开关侧栏并记住")
def t_toc(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    page.evaluate("() => window.__postil.toggleSidebar(true)")
    st = page.evaluate("() => window.__postil.sidebar()")
    texts = [i["text"] for i in st["items"]]
    assert texts == ["1 概述", "2 代码", "2.1 子节", "3 图表", "4 查找", "5 末节"], texts
    assert [i["depth"] for i in st["items"]] == [0, 0, 1, 0, 0, 0], st["items"]
    # 点击“4 查找”：标题滚到视口顶部，目录高亮它
    page.click(".toc-item:has-text('4 查找')")
    wait_for(lambda: in_view(page, "[id='4-查找']"), what="标题进入视口")
    wait_for(lambda: page.evaluate("() => window.__postil.sidebar().currentText") == "4 查找", what="高亮 4 查找")
    # 用户自己滚动：高亮跟着走（CDP 滚轮事件只发给页面）
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l + 3)", LINES["h2_1"])
    box = page.query_selector(".doc.active .pane-read").bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.wheel(0, 1)
    wait_for(lambda: page.evaluate("() => window.__postil.sidebar().currentText") == "2.1 子节", what="高亮 2.1 子节")
    # 折叠“2 代码”：子节隐藏，当前章节落在被折叠的父项上
    page.click(".toc-item:has-text('2 代码') .toc-tw")
    st = page.evaluate("() => window.__postil.sidebar()")
    assert st["shown"] == 5 and st["currentText"] == "2 代码", st
    page.click(".toc-item:has-text('2 代码') .toc-tw")
    assert page.evaluate("() => window.__postil.sidebar().shown") == 6
    # 源码模式下按行号高亮
    page.evaluate("() => window.__postil.setMode('source')")
    wait_editor(page)
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["find_para"])
    wait_for(lambda: page.evaluate("() => window.__postil.sidebar().currentText") == "4 查找", what="源码模式高亮")
    page.evaluate("() => window.__postil.setMode('read')")
    # Ctrl+B 收起 / 显示，状态写进 localStorage
    page.keyboard.press("Control+B")
    assert page.evaluate("() => document.getElementById('sidebar').hidden") is True
    saved = json.loads(page.evaluate("() => localStorage.getItem('postil.sidebar')"))
    assert saved["open"] is False, saved
    # 同时上报给 Rust，按窗口记进会话（F9-04）
    label = page.evaluate("() => window.__postil.label")
    side = lambda: next(w["side"] for w in app.debug_state(page)["windows"] if w["label"] == label)  # noqa: E731
    wait_for(lambda: (side() or {}).get("open") is False, what="Rust 收到侧栏状态")
    page.keyboard.press("Control+B")
    assert page.evaluate("() => document.getElementById('sidebar').hidden") is False
    wait_for(lambda: (side() or {}).get("open") is True, what="Rust 收到侧栏状态")
    return f"{len(texts)} 个标题"


@case("页内查找：Ctrl+F、区分大小写、正则、跨行内元素、F3 / Shift+F3、Esc 清除高亮")
def t_find(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    activate(page, doc)
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    page.keyboard.press("Control+F")
    assert page.evaluate("() => document.activeElement.id") == "find-input"
    page.keyboard.type("cobalt")
    st = wait_for(lambda: (lambda s: s if s["count"] == 3 else None)(page.evaluate("() => window.__postil.find()")), what="3 处匹配")
    assert st["label"] == "1/3" and st["current"] == "Cobalt", st
    wait_for(lambda: in_view(page, f"p[data-line='{LINES['find_para']}']"), what="匹配滚进视口")
    assert page.evaluate("() => CSS.highlights.get('postil-find').size") == 3
    page.keyboard.press("Enter")
    assert page.evaluate("() => window.__postil.find().current") == "cobalt"
    page.keyboard.press("F3")
    assert page.evaluate("() => window.__postil.find().current") == "COBALT"
    page.keyboard.press("Shift+F3")
    assert page.evaluate("() => window.__postil.find().index") == 1
    page.keyboard.press("Alt+C")
    st = wait_for(lambda: (lambda s: s if s["count"] == 1 and s["caseSensitive"] else None)(page.evaluate("() => window.__postil.find()")), what="区分大小写")
    page.keyboard.press("Alt+C")
    # 正则
    page.click("#find-regex")
    page.fill("#find-input", r"\d+\.\d+\.\d+")
    st = wait_for(lambda: (lambda s: s if s["count"] == 2 else None)(page.evaluate("() => window.__postil.find()")), what="正则匹配版本号")
    page.fill("#find-input", "(")
    wait_for(lambda: page.evaluate("() => window.__postil.find().label") == "正则有误", what="正则错误提示")
    page.click("#find-regex")
    # 跨越行内元素（**加粗**文字）
    page.fill("#find-input", "加粗文字")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 1, what="跨元素匹配")
    page.fill("#find-input", "不存在的词语")
    wait_for(lambda: page.evaluate("() => window.__postil.find().label") == "无结果", what="无结果")
    # 提示卡片的英文标题（TIP）在主题里是隐藏的，不能算匹配
    page.fill("#find-input", "TIP")
    wait_for(lambda: page.evaluate("() => window.__postil.find().label") == "无结果", what="隐藏的卡片标题不算匹配")
    # 正文里看得见的 .ct-en 照常查找
    page.fill("#find-input", "VisibleEnglishWord")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 1, what="正文里的 .ct-en 能查到")
    # 字数统计：正文里的 .ct-en 去掉类名前后一样；卡片标题里隐藏的英文改长了也不变
    st = page.evaluate("""() => { const v = window.__postil.mgr.active().view;
      const n = () => { v.computeStats(); return v.stats.chars; };
      const s = v.content.querySelector('p > span.ct-en'), c = v.content.querySelector('.callout-title .ct-en');
      const base = n(); s.classList.remove('ct-en'); const plain = n(); s.classList.add('ct-en');
      const old = c.textContent; c.textContent = 'many hidden words here'; const hidden = n(); c.textContent = old; n();
      return { base, plain, hidden }; }""")
    assert st["base"] == st["plain"] == st["hidden"], st
    # 源码模式查源码（含 Markdown 标记）
    page.evaluate("() => window.__postil.setMode('source')")
    page.fill("#find-input", "**加粗**")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 1, what="源码模式查找")
    page.evaluate("() => window.__postil.setMode('read')")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 0, what="回到阅读模式重新查")
    page.keyboard.press("Escape")
    assert page.evaluate("() => document.getElementById('findbar').hidden") is True
    assert page.evaluate("() => CSS.highlights.size") == 0
    # 关着时按 F3：沿用上次的词
    page.evaluate("() => { document.getElementById('find-input').value = 'cobalt'; document.querySelector('.doc.active .pane-read').focus(); }")
    page.keyboard.press("F3")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 3, what="F3 重新打开查找")
    page.keyboard.press("Escape")


# 内存剪贴板出口：记下每次写入的 PNG 解码后的尺寸，不碰系统剪贴板
MEM_CLIP = """() => { window.__clip = []; window.__postil.useClipboard({ write: async (items) => {
  const b = await items[0].getType('image/png'); const bm = await createImageBitmap(b);
  window.__clip.push({ type: b.type, w: bm.width, h: bm.height }); } }); }"""

# 同时复制甲（64×64）、乙（96×64）两张图，宽为 slow 的那张生成 PNG 时晚 300ms 回调
COPY_RACE = """async (slow) => {
  const imgs = ['甲', '乙'].map((a) => document.querySelector(`.doc.active .content img[alt='${a}']`));
  await Promise.all(imgs.map((i) => (i.complete && i.naturalWidth ? 0 : new Promise((r) => i.addEventListener('load', r, { once: true })))));
  const orig = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb, ...a) {
    const d = this.width === slow ? 300 : 0;
    return orig.call(this, (b) => setTimeout(() => cb(b), d), ...a);
  };
  window.__clip = [];
  try {
    const r = await Promise.all(imgs.map((i) => window.__postil.copyImage(i)));
    return { results: r.map((x) => x && x.w), clip: window.__clip.map((c) => c.w), toast: document.getElementById('toast').textContent };
  } finally { HTMLCanvasElement.prototype.toBlob = orig; }
}"""


@case("看大图：点击图片打开，滚轮缩放、拖动、复制图片、Esc 关闭；Mermaid 图同样可以看大图，并能定位源码；连续复制以最后一次为准；切走标签时大图关闭")
def t_lightbox(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    try:
        return lightbox_steps(app, page, doc)
    finally:
        page.evaluate("() => window.__postil.useClipboard(null)")


def lightbox_steps(app: Postil, page, doc: str):
    if not NATIVE_CLIP:
        page.evaluate(MEM_CLIP)
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    page.click(".doc.active .content img")
    st = wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what="灯箱打开")
    assert st["w"] == 128 and not st["vector"] and abs(st["s"] - 1) < 1e-6, st
    page.mouse.move(400, 300)
    page.mouse.wheel(0, -400)
    s1 = page.evaluate("() => window.__postil.lightbox().s")
    assert s1 > 1.5, s1
    x0 = page.evaluate("() => window.__postil.lightbox().x")
    page.mouse.move(400, 300)
    page.mouse.down()
    page.mouse.move(460, 320, steps=4)
    page.mouse.up()
    x1 = page.evaluate("() => window.__postil.lightbox().x")
    assert abs(x1 - x0 - 60) < 2, (x0, x1)
    assert page.evaluate("() => window.__postil.lightbox() !== null"), "拖动后不应关闭"
    # 复制图片：写出的是原始尺寸的 PNG
    cdp = None
    if NATIVE_CLIP:
        # 写系统剪贴板要求页面有焦点；窗口不在前台，用 CDP 让页面认为自己有焦点
        cdp = page.context.new_cdp_session(page)
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    t0 = time.time() * 1000
    page.click(".lightbox .lb-btn:has-text('复制图片')")
    cp = wait_for(lambda: (lambda c: c if c and c["at"] >= t0 else None)(page.evaluate("() => window.__postil.lightbox().lastCopy")), what="复制图片")
    assert cp["w"] == 128 and cp["h"] == 128 and cp["bytes"] > 100, cp
    wait_for(lambda: "已复制图片" in page.evaluate("() => document.getElementById('toast').textContent"), what="复制提示")
    if NATIVE_CLIP:
        clip = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command",
                               "Add-Type -AssemblyName System.Windows.Forms; $i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Width } else { 0 }"],
                              capture_output=True, text=True, timeout=30)
        assert clip.stdout.strip() == "128", ("剪贴板里的图片", clip.stdout, clip.stderr)
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": False})
        # 后面的复制都走内存出口
        page.evaluate(MEM_CLIP)
    else:
        clip = page.evaluate("() => window.__clip")
        assert clip == [{"type": "image/png", "w": 128, "h": 128}], clip
    page.keyboard.press("Escape")
    assert page.evaluate("() => window.__postil.lightbox()") is None
    # Mermaid：矢量图，适应窗口
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["mermaid"])
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .mermaid-block svg')"), what="Mermaid")
    page.click(".doc.active .mermaid-block", position={"x": 8, "y": 8})
    st = wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what="图表灯箱")
    assert st["vector"] and st["w"] > 50 and st["source"], st
    # 矢量图按 2 倍分辨率复制
    t0 = time.time() * 1000
    page.keyboard.press("Control+C")
    cp = wait_for(lambda: (lambda c: c if c and c["at"] >= t0 else None)(page.evaluate("() => window.__postil.lightbox().lastCopy")), what="复制图表")
    assert abs(cp["w"] - st["w"] * 2) <= 1, (cp, st["w"])
    got = page.evaluate("() => window.__clip[window.__clip.length - 1]")
    assert got == {"type": "image/png", "w": cp["w"], "h": cp["h"]}, (got, cp)
    # 点击空白处关闭
    page.mouse.click(3, 3)
    wait_for(lambda: page.evaluate("() => window.__postil.lightbox()") is None, what="点空白关闭")
    # 定位源码：关闭灯箱，切到源码，光标在图表代码的第一行
    page.click(".doc.active .mermaid-block", position={"x": 8, "y": 8})
    wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what="图表灯箱")
    page.click(".lightbox .lb-btn:has-text('定位源码')")
    a = wait_for(lambda: (lambda x: x if x["mode"] == "source" else None)(Postil.active(page)), what="定位源码")
    assert page.evaluate("() => window.__postil.lightbox()") is None
    assert a["srcCursor"] == LINES["mermaid"] + 1, (a["srcCursor"], LINES["mermaid"])
    # 分行写的并排图片、HTML 块里的图片：定位源码各自跳到自己的行。前提：甲乙渲染后在同一行、等高
    page.evaluate("(l) => { window.__postil.setMode('read'); window.__postil.mgr.active().view.scrollToLine(l); }", max(0, LINES["img_a"] - 2))
    tops = wait_for(lambda: (lambda t: t if t[0]["h"] > 0 and abs(t[0]["h"] - t[1]["h"]) < 1 else None)(page.evaluate(
        "() => ['甲', '乙'].map((a) => { const r = document.querySelector(`.doc.active .content img[alt='${a}']`).getBoundingClientRect(); return { top: r.top, h: r.height }; })")),
        what="并排图片加载")
    assert abs(tops[0]["top"] - tops[1]["top"]) < 1, tops
    for alt, line in (("甲", LINES["img_a"]), ("乙", LINES["img_a"] + 1), ("丙", LINES["img_html"])):
        page.evaluate("(l) => { window.__postil.setMode('read'); window.__postil.mgr.active().view.scrollToLine(l); }", max(0, line - 2))
        page.click(f".doc.active .content img[alt='{alt}']")
        st = wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what=f"图片{alt}的灯箱")
        assert st["source"], f"图片{alt}没有“定位源码”"
        page.click(".lightbox .lb-btn:has-text('定位源码')")
        a = wait_for(lambda: (lambda x: x if x["mode"] == "source" else None)(Postil.active(page)), what=f"图片{alt}定位源码")
        assert a["srcCursor"] == line, (alt, a["srcCursor"], line)
    page.evaluate("() => window.__postil.setMode('read')")
    # 连续复制两张图：较早的那次生成 PNG 较慢时也不能最后写入；较晚的那次较慢时照常写入
    for slow in (64, 96):
        r = page.evaluate(COPY_RACE, slow)
        assert r["results"] == [None, 96] and r["clip"] == [96] and "96 × 64" in r["toast"], (slow, r)
    # 看大图时切到别的标签：大图随即关闭，原文档不会被“定位源码”切到源码
    other = str(WORK / "docs" / "other.md")
    app.send(other)
    Postil.wait_loaded(page, "other.md")
    activate(page, doc)
    idx = page.evaluate("(p) => { const m = window.__postil.mgr; return m.tabs.indexOf(m.byPath(p)); }", other)
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", max(0, LINES["img_a"] - 2))
    page.click(".doc.active .content img[alt='甲']")
    wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what="灯箱")
    page.keyboard.press(f"Control+{idx + 1}")
    wait_for(lambda: (Postil.active(page)["path"] or "").endswith("other.md"), what="切到 other.md")
    assert page.evaluate("() => window.__postil.lightbox()") is None, "切走标签后大图应关闭"
    assert page.evaluate("(p) => window.__postil.mgr.byPath(p).mode", doc) == "read"
    page.evaluate("(p) => { const m = window.__postil.mgr; m.close(m.byPath(p).id, { record: false }); }", other)
    Postil.wait_loaded(page, "f2.md")
    return f"图片放大到 {s1 * 100:.0f}%，图表复制为 {cp['w']}×{cp['h']}，并排图片与 HTML 块图片各自定位"


@case("双击跳源码：段落、多行段落按位置、代码块按行，光标放在行首；分屏时留在分屏；源码里单击移动光标")
def t_dblclick(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    page.evaluate("() => window.__postil.setMode('read')")
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l - 2)", LINES["para_dbl"])
    page.dblclick(f".doc.active .content p[data-line='{LINES['para_dbl']}']")
    a = wait_for(lambda: (lambda x: x if x["mode"] == "source" and x["editor"] and x["srcCursor"] == LINES["para_dbl"] else None)(Postil.active(page)), what="切到源码")
    # 光标在这一行的行首，编辑器拿到焦点，这一行在视口上部并闪一下
    assert a["srcCol"] == 0, a
    ed = wait_editor(page)
    assert ed["focus"], ed
    assert in_view(page, ".cm-activeLine", ".pane-source .cm-scroller"), "目标行不在视口内"
    pos = page.evaluate("""() => { const s = document.querySelector('.doc.active .cm-scroller').getBoundingClientRect();
      const r = document.querySelector('.doc.active .cm-activeLine').getBoundingClientRect(); return (r.top - s.top) / s.height; }""")
    assert 0.1 < pos < 0.5, pos
    assert page.evaluate("() => !!document.querySelector('.doc.active .cm-line.cm-flash')")
    assert active_view(page, "window.getSelection().toString()") == ""
    # 源码里标出的就是这一行
    assert src_line(page) == "双击这一段跳到源码。", src_line(page)
    # 多行段落：点第三行的位置
    page.evaluate("() => window.__postil.setMode('read')")
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["para_multi"])
    r = page.query_selector(f".doc.active .content p[data-line='{LINES['para_multi']}']").bounding_box()
    page.mouse.dblclick(r["x"] + 20, r["y"] + r["height"] * 0.9)
    wait_for(lambda: Postil.active(page)["mode"] == "source", what="切到源码")
    assert Postil.active(page)["srcCursor"] == LINES["para_multi"] + 2, Postil.active(page)["srcCursor"]
    # 分屏：代码块第 3 行，留在分屏
    page.evaluate("() => window.__postil.setMode('split')")
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["fence"])
    code = page.query_selector(f".doc.active .content .code-block[data-line='{LINES['fence']}'] .code-body code").bounding_box()
    page.mouse.dblclick(code["x"] + 30, code["y"] + code["height"] * (2.5 / 4))
    a = wait_for(lambda: (lambda x: x if x["srcCursor"] == LINES["fence"] + 3 else None)(Postil.active(page)), what="代码第 3 行")
    assert a["mode"] == "split", a
    assert src_line(page) == "def third_line():"
    # 在源码里单击 “def first():” 的第 5 个字符：光标移过去
    ln = LINES["fence"] + 1
    pt = page.evaluate("""(l) => { const e = window.__postil.mgr.active().view.editor; const p = e.doc.line(l + 1).from + 4;
      const c = e.view.coordsAtPos(p); return { x: c.left + 1, y: (c.top + c.bottom) / 2 }; }""", ln)
    page.mouse.click(pt["x"], pt["y"])
    a = wait_for(lambda: (lambda x: x if x["srcCursor"] == ln and x["srcCol"] == 4 else None)(Postil.active(page)), what="单击移动光标")
    # 从右向左的文字：“希伯来文：שלום…” 第 6 列
    ln = LINES["rtl"]
    page.evaluate("(l) => window.__postil.mgr.active().view.revealSource(l, 6)", ln)
    a = Postil.active(page)
    assert a["srcCursor"] == ln and a["srcCol"] == 6, a
    page.evaluate("() => window.__postil.setMode('read')")
    return f"段落第 {LINES['para_dbl'] + 1} 行，代码块第 {LINES['fence'] + 4} 行"


@case("增量渲染：停止变化 300ms 后刷新；没变的节点和画好的图保留，阅读位置不动")
def t_incremental(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    activate(page, doc)
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", LINES["mermaid"])
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .mermaid-block svg')"), what="Mermaid")
    text = active_view(page, "v.data.text")
    page.evaluate("""(l) => { const v = window.__postil.mgr.active().view;
      window.__k = { p: v.content.querySelector(`p[data-line='${l}']`), svg: v.content.querySelector('.mermaid-block svg'), top: v.read.scrollTop }; }""", LINES["para_dbl"])
    changed = text.replace("末节的段落，增量渲染测试会改写这一段。", "末节的段落已经被改写。")
    # 连续三次修改（间隔 100ms）：最后一次之后 200ms 还没刷新，500ms 时刷新了一次
    seqs = page.evaluate("""async (t) => { const v = window.__postil.mgr.active().view; const s0 = v.renderSeq;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      v.setText(t + '\\n'); await sleep(100); v.setText(t + '\\n\\n'); await sleep(100); v.setText(t);
      await sleep(200); const mid = v.renderSeq; await sleep(300); return [s0, mid, v.renderSeq]; }""", changed)
    assert seqs[1] == seqs[0] and seqs[2] == seqs[0] + 1, seqs
    keep = page.evaluate("""(l) => { const v = window.__postil.mgr.active().view;
      return { p: window.__k.p.isConnected && v.content.querySelector(`p[data-line='${l}']`) === window.__k.p,
               svg: window.__k.svg.isConnected, dtop: Math.abs(v.read.scrollTop - window.__k.top),
               text: v.content.textContent.includes('末节的段落已经被改写'), old: v.content.textContent.includes('增量渲染测试会改写') }; }""", LINES["para_dbl"])
    assert keep == {"p": True, "svg": True, "dtop": keep["dtop"], "text": True, "old": False} and keep["dtop"] < 1, keep
    # 在前面插入一张新图：原来那张图不重画（按源码哈希配对），新图照常画出来
    mm = "```mermaid\nflowchart TB\n    X[新图] --> Y[插在前面]\n```\n\n"
    inserted = changed.replace("## 2 代码\n", mm + "## 2 代码\n")
    page.evaluate("(t) => window.__postil.mgr.active().view.setText(t)", inserted)
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block').length") == 2, what="插入新图")
    assert page.evaluate("() => window.__k.svg.isConnected"), "原来的图被重画了"
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg').length") == 2, what="新图画出来")
    ms = active_view(page, "v.renderMs")
    METRICS["增量渲染耗时（ms）"] = round(ms, 1)
    # 恢复原文
    page.evaluate("(t) => window.__postil.mgr.active().view.setText(t)", text)
    time.sleep(0.5)
    return f"一次增量渲染 {ms:.1f}ms"


@case("图表懒渲染：只画视口附近的图，滚到哪画到哪")
def t_lazy_mermaid(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    parts = ["# 很多图表", ""]
    for i in range(24):
        parts += [f"## 图 {i}", "", "```mermaid", "flowchart LR", f"    A{i}[第 {i} 张] --> B{i}[结束]", "```", ""] + filler(f"图{i}", 25)
    p = write_doc("many-diagrams.md", "\n".join(parts))
    app.send(p)
    Postil.wait_loaded(page, "many-diagrams.md")
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block[data-rendered]').length") >= 1, what="第一张图")
    time.sleep(0.8)
    n0 = page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block[data-rendered]').length")
    assert 1 <= n0 <= 4, n0
    page.evaluate("() => { const p = document.querySelector('.doc.active .pane-read'); p.scrollTop = p.scrollHeight; }")
    wait_for(lambda: page.evaluate("() => { const b = document.querySelectorAll('.doc.active .mermaid-block'); return !!b[b.length - 1].querySelector('svg'); }"), what="最后一张图")
    n1 = page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block[data-rendered]').length")
    assert n1 < 12, n1
    page.evaluate("(p) => { const m = window.__postil.mgr; m.close(m.byPath(p).id, { record: false }); }", p)
    return f"打开时画了 {n0} 张，滚到底后共 {n1} / 24 张"


def big_doc(target_bytes: int, tag: str) -> str:
    parts = [f"# {tag}", ""]
    i = 0
    size = 0
    while size < target_bytes:
        i += 1
        sec = [f"## {i}. 第 {i} 节", ""]
        for j in range(4):
            sec += [f"第 {i} 节第 {j} 段：AI 写的 Markdown 在 Postil 里读、批、改、发。The quick brown fox jumps over the lazy dog, section {i} paragraph {j}. "
                    "这里再写一些中文内容，让中日韩文字和英文单词混在一起，接近真实的报告文档。", ""]
        sec += [f"- 要点 {i}-1：**加粗** 和 `代码`", f"- 要点 {i}-2：[链接](#{i}-第-{i}-节)", ""]
        if i % 5 == 0:
            sec += ["| 项目 | 数值 | 说明 |", "|---|---|---|", f"| 甲 | {i} | 第一行 |", f"| 乙 | {i * 2} | 第二行 |", ""]
            sec += ["```js", f"function section{i}() {{", f"  return {i} * 2;", "}", "```", ""]
        chunk = "\n".join(sec) + "\n"
        parts.append(chunk)
        size += len(chunk.encode("utf-8"))
    return "\n".join(parts)


@case("大文档（F2-14）：约 4.5MB 的文档渲染、滚动、定位、目录、查找都不卡")
def t_large(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    p = write_doc("large-4.5mb.md", big_doc(int(4.5 * 1024 * 1024), "大文档"))
    t0 = time.time()
    app.send(p)
    a = Postil.wait_loaded(page, "large-4.5mb.md", timeout=60)
    METRICS["4.5MB 文档：打开到渲染完成（ms）"] = round(a["loadedAt"] - t0 * 1000)
    METRICS["4.5MB 文档：解析与插入页面（ms）"] = round(a["renderMs"])
    assert not a["gated"] and a["size"] > 4 * 1024 * 1024, a
    # 滚动 40 次、每次 3000px：每步（含阅读位置计算、目录高亮）的耗时
    steps = page.evaluate("""async () => {
      const v = window.__postil.mgr.active().view, p = v.read, out = [];
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      for (let i = 0; i < 40; i++) { const t = performance.now(); p.scrollTop += 3000; v.currentLine(); await frame(); await frame(); out.push(performance.now() - t); }
      return out; }""")
    steps.sort()
    p95 = steps[int(len(steps) * 0.95) - 1]
    METRICS["4.5MB 文档：滚动一步 P95（ms，含两帧）"] = round(p95, 1)
    assert p95 < 200, steps
    cost = page.evaluate("""() => { const v = window.__postil.mgr.active().view; const t = performance.now();
      for (let i = 0; i < 200; i++) { v.read.scrollTop = i * 997; v.currentLine(); } return (performance.now() - t) / 200; }""")
    METRICS["4.5MB 文档：一次阅读位置计算（ms）"] = round(cost, 3)
    assert cost < 5, cost
    # 定位到中段某一行，读回来的行号一致
    n = page.evaluate("() => window.__postil.mgr.active().view.data.text.split('\\n').length")
    page.evaluate("(l) => window.__postil.mgr.active().view.scrollToLine(l)", n // 2)
    line = Postil.active(page)["line"]
    assert abs(line - n // 2) < 2, (line, n // 2)
    toc = page.evaluate("() => window.__postil.sidebar().items.length")
    assert toc > 1000, toc
    # 查找：匹配数超过上限时标出“+”
    t = time.perf_counter()
    page.keyboard.press("Control+F")
    page.keyboard.type("Postil")
    st = wait_for(lambda: (lambda s: s if s["count"] else None)(page.evaluate("() => window.__postil.find()")), timeout=20, what="查找")
    METRICS["4.5MB 文档：查找（含 120ms 防抖，ms）"] = round((time.perf_counter() - t) * 1000)
    assert st["label"].endswith("+"), st
    page.keyboard.press("Escape")
    page.evaluate("(p) => { const m = window.__postil.mgr; m.close(m.byPath(p).id, { record: false }); }", p)
    return f"{n} 行，{toc} 个标题，渲染 {a['renderMs']:.0f}ms，滚动 P95 {p95:.0f}ms"


@case("超过 5MB：先提示，不直接渲染；“只看源码”切到源码，“仍然渲染”照常渲染")
def t_gate(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    p = write_doc("large-5.5mb.md", big_doc(int(5.5 * 1024 * 1024), "超大文档"))
    app.send(p)
    a = Postil.wait_loaded(page, "large-5.5mb.md", timeout=30)
    assert a["gated"] and a["mode"] == "read", a
    assert page.evaluate("() => !!document.querySelector('.doc.active .doc-gate') && !document.querySelector('.doc.active .content > h2')")
    assert "5.5 MB" in page.evaluate("() => document.querySelector('.doc.active .doc-gate').textContent")
    st = page.evaluate("() => window.__postil.status()")
    assert st[0] == "UTF-8" and "字" in st[3], st
    page.click(".doc.active .doc-gate [data-act='source']")
    wait_for(lambda: Postil.active(page)["mode"] == "source", what="只看源码")
    wait_editor(page)
    assert page.evaluate(r"() => { const v = window.__postil.mgr.active().view; return v.editor.text() === v.data.text.replace(/\r\n?/g, '\n'); }")
    page.evaluate("() => window.__postil.setMode('read')")
    t0 = time.perf_counter()
    page.click(".doc.active .doc-gate [data-act='render']")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .content > h2').length") > 1000, timeout=60, what="仍然渲染")
    METRICS["5.5MB 文档：点“仍然渲染”到渲染完成（ms）"] = round((time.perf_counter() - t0) * 1000)
    # 模式按文件记住，下次打开别停在源码
    page.evaluate("(p) => { const m = window.__postil.mgr; m.close(m.byPath(p).id, { record: false }); }", p)


@case("链接：页内锚点与历史、普通和含井号的相对路径、危险协议拦截")
def t_links(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    activate(page, doc)
    page.evaluate("() => window.__postil.setMode('read')")
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    time.sleep(0.3)
    page.hover(".doc.active a[href='other.md']")
    tip = wait_for(lambda: page.evaluate("() => { const t = document.getElementById('linktip'); return t.classList.contains('show') && t.textContent; }"), what="链接提示")
    assert tip.endswith("other.md") and ("\\" in tip or "/" in tip), tip
    page.mouse.move(5, 300)
    page.click(".doc.active a[href^='#4-']")
    wait_for(lambda: page.evaluate("() => document.querySelector(\".doc.active [id='4-查找']\").classList.contains('postil-flash')"), what="锚点目标闪一下")
    wait_for(lambda: in_view(page, "[id='4-查找']"), what="锚点滚动")
    y_anchor = read_top(page)
    assert y_anchor > 500, y_anchor
    page.keyboard.press("Alt+ArrowLeft")
    wait_for(lambda: read_top(page) < 50, what="后退回到顶部")
    page.keyboard.press("Alt+ArrowRight")
    wait_for(lambda: abs(read_top(page) - y_anchor) < 30, what="前进回到锚点")
    # 危险协议：不弹确认框，直接提示
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    href = page.evaluate("() => document.querySelector('.doc.active a[href^=\"ms-msdt\"]')?.getAttribute('href')")
    assert href, "ms-msdt 链接被净化掉了，无法测试"
    page.click(".doc.active a[href^='ms-msdt']")
    wait_for(lambda: "出于安全考虑" in page.evaluate("() => document.getElementById('toast').textContent"), what="危险协议提示")
    page.click(".doc.active a[href='other.md']")
    Postil.wait_loaded(page, "other.md")
    # 跨文档锚点，目标在收起的 <details> 里：首次打开和再次打开都展开折叠块、标题进入视口并闪一下
    target_name = "附件#归档/锚点#目标%.md"
    target_url = quote(target_name)
    tgt = write_doc(target_name, "\n".join(["# 锚点目标", ""] + filler("前文", 20) + [
        "<details>", "<summary>折叠的一节</summary>", "", "## 藏起来的标题", "", "折叠里的正文。", "", "</details>", ""] + filler("后文", 10)))
    same_dir = write_doc("附件#1.md", "# 同目录附件\n")
    src = write_doc("anchor-src.md", f"# 锚点来源\n\n[去折叠里的标题]({target_url}#藏起来的标题)\n\n"
                    f"[仅打开目标]({target_url})\n\n[同目录附件]({quote(Path(same_dir).name)})\n")
    hid = "[id='藏起来的标题']"
    shown = "(s) => { const h = document.querySelector('.doc.active ' + s); return !!h && !!h.closest('details')?.open && h.classList.contains('postil-flash'); }"
    app.send(src)
    Postil.wait_loaded(page, "anchor-src.md")
    existing_tabs = page.locator("#tabs .tab").count()
    for what in ("首次打开", "再次打开"):
        page.get_by_role("link", name="去折叠里的标题", exact=True).click()
        Postil.wait_loaded(page, Path(tgt).name)
        wait_for(lambda: page.evaluate(shown, hid), what=f"{what}：展开折叠块并闪一下")
        wait_for(lambda: in_view(page, hid), what=f"{what}：标题进入视口")
        # 收起、去掉闪烁，回到来源文档再点一次
        page.evaluate("(s) => { const h = document.querySelector('.doc.active ' + s); h.classList.remove('postil-flash'); h.closest('details').open = false; }", hid)
        activate(page, src)
    page.get_by_role("link", name="仅打开目标", exact=True).click()
    Postil.wait_loaded(page, Path(tgt).name)
    assert page.locator("#tabs .tab").count() == existing_tabs + 1
    activate(page, src)
    page.get_by_role("link", name="同目录附件", exact=True).click()
    Postil.wait_loaded(page, Path(same_dir).name)
    assert page.evaluate("""async () => {
      const { isDocPath } = await import('./src/docview.js');
      return isDocPath('普通.md') && !isDocPath('附件.md#1.pdf');
    }""")
    page.evaluate("(ps) => { const m = window.__postil.mgr; for (const p of ps) m.close(m.byPath(p).id, { record: false }); }",
                  [src, tgt, same_dir, str(WORK / "docs" / "other.md")])
    return f"锚点位于 {y_anchor:.0f}px"


@case("切换标签：目录和查找跟随当前标签")
def t_follow_tab(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    other = str(WORK / "docs" / "other.md")
    app.send(other)
    Postil.wait_loaded(page, "other.md")
    st = page.evaluate("() => window.__postil.sidebar()")
    assert [i["text"] for i in st["items"]] == ["另一份文档"], st["items"]
    activate(page, doc)
    assert page.evaluate("() => window.__postil.sidebar().items.length") == 6
    page.keyboard.press("Control+F")
    page.keyboard.type("cobalt")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 3, what="f2.md 里查找")
    activate(page, other)
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 0, what="切到 other.md 后重新查")
    page.keyboard.press("Escape")


def sidebar_st(page):
    return page.evaluate("() => window.__postil.sidebar()")


@case("窄窗口：侧栏浮在正文上面，不挤正文；点目录项、Esc、点别处收起；不改变记住的开关")
def t_sidebar_float(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    activate(page, doc)
    page.evaluate("() => { window.__postil.setMode('read'); window.__postil.toggleSidebar(true); document.querySelector('.doc.active .pane-read').focus(); }")
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 700, "height": 640, "deviceScaleFactor": 0, "mobile": False})
    try:
        st = wait_for(lambda: (lambda s: s if s["floating"] else None)(sidebar_st(page)), what="切到浮层")
        assert st["visible"] is False and st["open"] is True, st
        w0 = page.evaluate("() => document.getElementById('views').clientWidth")
        page.keyboard.press("Control+B")
        st = sidebar_st(page)
        assert st["visible"] is True and st["open"] is True, st
        assert page.evaluate("() => getComputedStyle(document.getElementById('sidebar')).position") == "absolute"
        assert page.evaluate("() => document.getElementById('views').clientWidth") == w0, "浮层不应挤占正文"
        page.click(".toc-item:has-text('3 图表')")
        wait_for(lambda: not sidebar_st(page)["visible"], what="点目录项后收起")
        wait_for(lambda: in_view(page, "[id='3-图表']"), what="跳到 3 图表")
        page.keyboard.press("Control+B")
        assert sidebar_st(page)["visible"] is True
        page.keyboard.press("Escape")
        assert sidebar_st(page)["visible"] is False
        page.keyboard.press("Control+B")
        box = page.query_selector(".tabbar-fill").bounding_box()
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        wait_for(lambda: not sidebar_st(page)["visible"], what="点别处收起")
        assert json.loads(page.evaluate("() => localStorage.getItem('postil.sidebar')"))["open"] is True
    finally:
        cdp.send("Emulation.clearDeviceMetricsOverride")
    st = wait_for(lambda: (lambda s: s if not s["floating"] else None)(sidebar_st(page)), what="恢复停靠")
    assert st["visible"] is True and st["open"] is True, st
    return f"正文宽 {w0}px 不变"


@case("侧栏按窗口记住（F9-04）：两个窗口各自的开关和宽度，重启后分别恢复；新窗口沿用最近一次的设置；只有工作区的窗口也记住自己的")
def t_sidebar_window(app: Postil, doc: str):
    page = next(iter(app.windows(1).values()))
    activate(page, doc)
    page.evaluate("() => { window.__postil.setMode('read'); window.__postil.toggleSidebar(true); }")
    # 拖动侧栏右边缘调宽（CDP 鼠标事件只发给页面）
    g = page.query_selector("#sidebar .side-resizer").bounding_box()
    w_before = sidebar_st(page)["width"]
    page.mouse.move(g["x"] + g["width"] / 2, g["y"] + 200)
    page.mouse.down()
    page.mouse.move(g["x"] + g["width"] / 2 + 60, g["y"] + 200, steps=5)
    page.mouse.up()
    w1 = sidebar_st(page)["width"]
    assert abs(w1 - w_before - 60) <= 2, (w_before, w1)
    # 第二个窗口只打开一个文件夹（没有标签）：沿用最近一次的设置（打开、同样宽）
    ws = WORK / "ws"
    ws.mkdir(exist_ok=True)
    (ws / "readme.md").write_text("# 工作区\n", encoding="utf-8")
    app.send("--new-window", str(ws))
    wins = app.windows(2, timeout=20)
    l1 = page.evaluate("() => window.__postil.label")
    l2 = next(l for l in wins if l != l1)
    p2 = wins[l2]
    is_ws = lambda x: bool(x) and Path(x).name == "ws"  # noqa: E731
    assert p2.evaluate("() => window.__postil.mgr.active()") is None and is_ws(p2.evaluate("() => window.__postil.mgr.workspace"))
    st2 = sidebar_st(p2)
    assert st2["open"] is True and st2["width"] == w1, st2
    # 只在第一个窗口收起：没动过的第二个窗口也要记住自己启动时的设置
    page.evaluate("() => window.__postil.toggleSidebar(false)")
    # 只比开关和宽度（侧栏状态里还有 F4 加的当前面板、批注栏开关）
    ow = lambda x: {k: x[k] for k in ("open", "width") if k in x} if x else x  # noqa: E731
    sides = lambda: {w["label"]: ow(w["side"]) for w in app.debug_state(page)["windows"]}  # noqa: E731
    wait_for(lambda: (lambda s: s if (s.get(l1) or {}).get("open") is False and s.get(l2) == {"open": True, "width": w1} else None)(sides()),
             what="两个窗口的侧栏状态")
    time.sleep(1.5)  # 等写盘
    app.kill()
    sess = app.read_json("session.json")
    got = {("ws" if w.get("workspace") and not w["tabs"] else "doc"): ow(w.get("side")) for w in sess["windows"]}
    assert got == {"doc": {"open": False, "width": w1}, "ws": {"open": True, "width": w1}}, sess["windows"]
    app.launch()
    wins = app.windows(2, timeout=20)
    res = {}
    for p in wins.values():
        if is_ws(p.evaluate("() => window.__postil.mgr.workspace")):
            res["ws"] = (sidebar_st(p), p.evaluate("() => document.getElementById('sidebar').hidden"))
        else:
            Postil.wait_loaded(p, "f2.md")
            res["doc"] = (sidebar_st(p), p.evaluate("() => document.getElementById('sidebar').hidden"))
    assert res["doc"][0]["open"] is False and res["doc"][1] is True, res
    assert res["ws"][0]["open"] is True and res["ws"][0]["width"] == w1 and res["ws"][1] is False, res
    # 收尾：关掉文件夹窗口，只留一个
    for p in wins.values():
        if is_ws(p.evaluate("() => window.__postil.mgr.workspace")):
            # 窗口可能在命令返回前就销毁，不等 invoke 的结果
            p.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window', { merged: false }), 0); }")
    app.windows(1, timeout=10)
    return f"文档窗口收起，文件夹窗口宽 {w1}px 打开"


@case("进程空闲时：日志里没有前端错误")
def t_no_errors(app: Postil, doc: str):
    log = app.log_text()
    bad = [l for l in log.splitlines() if "[js-error]" in l or "[error]" in l]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    ap.add_argument("--native-clipboard", action="store_true",
                    help="复制图片时写进 Windows 剪贴板并读回核对；会覆盖当前用户的剪贴板，只在独立的测试用户会话里用")
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f2-"))
    global WORK, NATIVE_CLIP
    WORK = work
    NATIVE_CLIP = args.native_clipboard
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    doc = prepare_docs()
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        t_render(app, doc)
        if not app.alive():
            raise SystemExit("应用没有启动")
        for t in (t_toc, t_find, t_lightbox, t_dblclick, t_incremental, t_lazy_mermaid, t_large, t_gate, t_links, t_follow_tab,
                  t_sidebar_float, t_sidebar_window, t_no_errors):
            t(app, doc)
    finally:
        app.kill()
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    print("指标：" + json.dumps(METRICS, ensure_ascii=False))
    (work / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
