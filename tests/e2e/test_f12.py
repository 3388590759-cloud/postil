"""F12 主题与外观端到端测试：
1. F12-01 / F12-02 默认主题 Postil 与版式尺度：正文 14px / 行高 1.625，H1–H6 20/18/16/14px、字重 550/450，代码 13px，正文最大宽度 860px 且可设置
2. F12-03 表格：宽度不超过正文；放不下时在容器里横向滚动、两侧滚动阴影随滚动位置切换；短内容不折行；冻结首列；分屏、窄窗口时重新判断
3. F12-04 图表：Mermaid 按自然尺寸显示、绝不放大，比正文宽时等比缩小；高图和缩得太小的图提示点击看大图；图里文字 14px
4. F12-06 明暗：跟随系统 / 亮色 / 暗色，Mermaid、代码高亮、源码编辑器一起切换；标题栏和 WebView 跟着切换；所有窗口同步；重启后保持
5. 外观菜单（主题、明暗、正文宽度、冻结首列）；导出与打印不带滚动阴影和提示
6. F12-05 / F12-07 / F12-08 四套主题、CSS 文件热重载、内置及自定义字体
7. F12-09 视觉回归：5 篇样例 × 四套主题 × 亮暗，逐屏截图拼成整篇，与基线比较

基线默认放在 %LOCALAPPDATA%\\PostilTests\\visual-baseline（工程外；字体渲染随机器不同，基线按机器生成）。
视觉改动检查后用 --update-baseline 更新同机基线。发布包使用该基线复验，核对 compared=40、created=0。

用法：
  python -X utf8 tests/e2e/test_f12.py [--exe host/target/release/postil.exe] [--work <临时目录>]
                                       [--baseline <基线目录>] [--update-baseline] [--skip-visual]
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, SAMPLES, Postil, wait_for  # noqa: E402

VISUAL = SAMPLES / "visual"
DOCS = sorted(VISUAL.glob("*.md"))
THEMES = ("postil", "github", "reading", "report")
RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict = {}
WORK = Path(tempfile.gettempdir())
# 视觉回归：通道差超过这么多算不同的像素；不同像素的比例超过这么多算有变化
PIXEL_TOL = 24
DIFF_RATIO = 0.002
VIEW_W, VIEW_H = 1000, 900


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
def main_page(app: Postil):
    return next(iter(app.windows(1).values()))


_CDP: dict = {}


def cdp_of(page):
    """每个页面一个常驻的 CDP 会话：视口仿真和截图走同一个会话（Playwright 的截图会改掉仿真的像素比）"""
    s = _CDP.get(id(page))
    if s is None:
        s = _CDP[id(page)] = page.context.new_cdp_session(page)
    return s


def set_viewport(page, w: int, h: int = VIEW_H):
    cdp_of(page).send("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False})
    wait_for(lambda: page.evaluate("() => innerWidth") == w and page.evaluate("() => innerHeight") == h, what=f"窗口 {w}×{h}")
    time.sleep(0.3)


def appearance(page) -> dict:
    return page.evaluate("() => window.__postil.appearance()")


def set_ap(page, **patch):
    """改外观设置并等页面生效"""
    page.evaluate("(p) => window.__postil.setSettings({ appearance: p })", patch)
    keys = {"theme": "theme", "contentWidth": "width", "freezeFirstColumn": "freeze", "scheme": "pref"}

    def ok():
        a = appearance(page)
        return all(a[keys[k]] == v for k, v in patch.items())
    wait_for(ok, what=f"外观 {patch}")
    time.sleep(0.25)


def open_doc(page, name: str):
    """切到样例文档的标签"""
    idx = next(i for i, d in enumerate(DOCS) if d.name == name)
    page.evaluate(f"() => window.__postil.mgr.nth({idx})")
    Postil.wait_loaded(page, name)
    page.evaluate("() => window.__postil.mgr.active().view.touch()")
    time.sleep(0.2)


def draw_all(page):
    page.evaluate("() => window.__postil.mgr.active().view.wikiReady")
    page.evaluate("() => window.__postil.drawAllDiagrams()")
    page.evaluate("() => document.fonts.ready.then(() => true)")
    time.sleep(0.35)


def layout_ok(page) -> dict:
    """正文里所有顶层块都不超出版心，阅读区不出现横向滚动；每个表格容器的滚动标记和实际宽度一致"""
    return page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      const c = v.content, cs = getComputedStyle(c);
      const cr = c.getBoundingClientRect();
      const left = cr.left + parseFloat(cs.paddingLeft) * (v.tab.zoom || 1) - 0.5;
      const right = cr.right - parseFloat(cs.paddingRight) * (v.tab.zoom || 1) + 0.5;
      const out = [];
      for (const k of c.children) {
        if (k.matches('.cmt-tools, .cmt-blockbtn, .cmt-composer')) continue;
        const r = k.getBoundingClientRect();
        if (r.width && (r.left < left || r.right > right)) out.push(`${k.tagName}.${k.className} ${r.left.toFixed(1)}..${r.right.toFixed(1)} 版心 ${left.toFixed(1)}..${right.toFixed(1)}`);
      }
      const tables = [...c.querySelectorAll('.table-wrap')].map((w) => {
        const t = w.querySelector(':scope > table');
        const r = w.getBoundingClientRect();
        return { scroll: w.classList.contains('scroll'), need: t.offsetWidth > w.clientWidth + 1, out: r.left < left || r.right > right };
      });
      return { out, hscroll: v.read.scrollWidth - v.read.clientWidth, tables, contentMax: right - left };
    }""")


# ---------------------------------------------------------------------------
@case("F12-01 / F12-02 默认主题 Postil 与版式尺度：正文 14px / 行高 1.625，H1–H6 20/18/16/14/14/14px，字重 550/450，代码 13px，正文最大宽度 860px")
def t_scale(app: Postil):
    page = main_page(app)
    set_viewport(page, 1300)
    open_doc(page, "01-排版.md")
    a = appearance(page)
    assert a["theme"] == "postil" and a["pref"] == "system" and a["width"] == 860 and a["freeze"] is False, a
    assert page.evaluate("() => document.documentElement.dataset.theme") == "postil"
    m = page.evaluate("""() => {
      const c = window.__postil.mgr.active().view.content;
      const st = (sel) => { const e = c.querySelector(sel); const s = getComputedStyle(e); return { fs: s.fontSize, lh: s.lineHeight, fw: s.fontWeight, ff: s.fontFamily, w: Math.round(e.getBoundingClientRect().width * 10) / 10 }; };
      return { p: st(':scope > p'), h1: st('h1'), h2: st('h2'), h3: st('h3'), h4: st('h4'), h5: st('h5'), h6: st('h6'), code: st('p code'), li: st('li') };
    }""")
    assert m["p"]["fs"] == "14px" and m["p"]["lh"] == "22.75px", m["p"]
    assert m["p"]["ff"].startswith('Inter, "Microsoft YaHei UI"'), m["p"]["ff"]
    assert [m[h]["fs"] for h in ("h1", "h2", "h3", "h4", "h5", "h6")] == ["20px", "18px", "16px", "14px", "14px", "14px"], m
    assert [m[h]["fw"] for h in ("h1", "h2", "h3", "h4", "h5", "h6")] == ["550", "550", "550", "550", "450", "450"], m
    assert abs(float(m["code"]["fs"][:-2]) - 13) < 0.1, m["code"]
    assert m["p"]["w"] == 860, m["p"]
    open_doc(page, "03-代码与公式.md")
    pre = page.evaluate("() => { const e = window.__postil.mgr.active().view.content.querySelector('.code-body pre'); const s = getComputedStyle(e); return [s.fontSize, s.fontFamily]; }")
    assert pre[0] == "13px" and pre[1].startswith('"JetBrains Mono"'), pre
    # 编辑器的代码字号一致
    page.evaluate("() => window.__postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .cm-content')"), what="编辑器")
    ed = page.evaluate("() => getComputedStyle(document.querySelector('.doc.active .cm-editor')).fontSize")
    page.evaluate("() => window.__postil.setMode('read')")
    assert ed == "13px", ed
    METRICS["scale"] = {k: v["fs"] for k, v in m.items()}
    return f"正文 {m['p']['fs']}/{m['p']['lh']}，代码 {pre[0]}，版心 {m['p']['w']}px"


@case("F12-02 正文宽度可以设置：外观菜单的预设与自定义（校验 560–1600），所有块跟着变，写进 settings.json")
def t_width(app: Postil):
    page = main_page(app)
    open_doc(page, "01-排版.md")
    width = lambda: page.evaluate("() => window.__postil.mgr.active().view.content.querySelector(':scope > p').getBoundingClientRect().width")  # noqa: E731
    page.evaluate("() => window.__postil.run('appearance')")
    items = page.evaluate("() => [...document.querySelectorAll('#menu .menu-item')].map((x) => ({ t: x.querySelector('.menu-text').textContent, on: x.classList.contains('checked') }))")
    names = [i["t"] for i in items]
    assert names == ["Postil", "GitHub 风", "长文阅读", "正式报告", "跟随系统", "亮色", "暗色",
                     "较窄（720px）", "标准（860px）", "较宽（1040px）", "自定义…", "冻结表格首列",
                     "字体…", "自定义 CSS…"], names
    assert [i["t"] for i in items if i["on"]] == ["Postil", "跟随系统", "标准（860px）"], items
    page.click("#menu .menu-item:has-text('较宽（1040px）')")
    wait_for(lambda: abs(width() - 1040) < 0.5, what="正文 1040px")
    # 自定义：越界时对话框提示、不关闭；合法值生效
    page.evaluate("() => window.__postil.run('appearance')")
    page.click("#menu .menu-item:has-text('自定义…')")
    d = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="宽度对话框")
    assert d["title"] == "正文宽度" and d["input"] == "1040", d
    page.evaluate("() => window.__postil.answer('ok', '300')")
    d = page.evaluate("() => window.__postil.dialog()")
    assert d and "560" in d["error"] and "1600" in d["error"], d
    page.evaluate("() => window.__postil.answer('ok', '777')")
    wait_for(lambda: abs(width() - 777) < 0.5, what="正文 777px")
    lay = layout_ok(page)
    assert not lay["out"] and lay["hscroll"] <= 1, lay
    s = app.read_json("settings.json")
    assert s["appearance"]["contentWidth"] == 777, s
    set_ap(page, contentWidth=860)
    assert abs(width() - 860) < 0.5
    return "1040 → 777 → 860"


@case("F12-03 表格：不超出正文；放不下时容器内横向滚动，左右滚动阴影随位置切换；短内容不折行；长内容保留宽度")
def t_tables(app: Postil):
    page = main_page(app)
    open_doc(page, "02-表格.md")
    lay = layout_ok(page)
    assert not lay["out"] and lay["hscroll"] <= 1, lay
    assert all(t["scroll"] == t["need"] for t in lay["tables"]), lay["tables"]
    scrolls = [t["scroll"] for t in lay["tables"]]
    # 普通表格、长文字表格放得下；20 列、长代码表格横向滚动；列表里的表格放得下
    assert scrolls == [False, False, True, True, False], scrolls
    sel = "() => window.__postil.mgr.active().view.content.querySelectorAll('.table-wrap')[2]"
    sh = lambda: page.evaluate(f"""() => {{ const w = ({sel})(); return {{ l: w.classList.contains('sh-l'), r: w.classList.contains('sh-r'),
      lo: getComputedStyle(w, '::before').opacity, ro: getComputedStyle(w, '::after').opacity, sl: w.scrollLeft, max: w.scrollWidth - w.clientWidth }}; }}""")  # noqa: E731
    s0 = wait_for(lambda: (lambda s: s if s["ro"] == "1" else None)(sh()), what="右侧阴影")
    assert not s0["l"] and s0["r"] and s0["lo"] == "0", s0
    page.evaluate(f"() => {{ const w = ({sel})(); w.scrollLeft = (w.scrollWidth - w.clientWidth) / 2; }}")
    s1 = wait_for(lambda: (lambda s: s if s["l"] and s["lo"] == "1" else None)(sh()), what="两侧阴影")
    assert s1["r"], s1
    page.evaluate(f"() => {{ const w = ({sel})(); w.scrollLeft = w.scrollWidth; }}")
    s2 = wait_for(lambda: (lambda s: s if not s["r"] else None)(sh()), what="滚到最右")
    assert s2["l"] and s2["sl"] >= s2["max"] - 1, s2
    page.evaluate(f"() => {{ ({sel})().scrollLeft = 0; }}")
    # 短内容不折行（每格一行），长内容的列至少 8 个字宽
    cells = page.evaluate("""() => {
      const ws = window.__postil.mgr.active().view.content.querySelectorAll('.table-wrap');
      const td = ws[2].querySelector('tbody td');
      const lh = parseFloat(getComputedStyle(td).lineHeight);
      const th = ws[2].querySelectorAll('thead th')[9];
      const long = ws[1].querySelector('tbody td:nth-child(2)');
      const codeLong = ws[3].querySelector('tbody td:nth-child(3)');
      return { table: ws[2].querySelector('table').className, nw: td.className, ws: getComputedStyle(td).whiteSpace,
               oneLine: td.clientHeight < lh * 2 + 16, headOneLine: th.clientHeight < lh * 2 + 16, headText: th.textContent,
               long: long.className, codeLongW: codeLong.getBoundingClientRect().width, fs: parseFloat(getComputedStyle(td).fontSize) };
    }""")
    # 表格标 cells、短内容不带属性（几千行的表格不能每格都带），默认不折行
    assert cells["table"] == "cells" and cells["nw"] == "" and cells["ws"] == "nowrap", cells
    assert cells["oneLine"] and cells["headOneLine"] and cells["headText"] == "列10", cells
    assert cells["long"] == "wr" and cells["codeLongW"] >= cells["fs"] * 8, cells
    return f"滚动表格 {scrolls.count(True)} 个，阴影左右切换"


@case("F12-03 冻结首列（设置）：横向滚动时首列贴住左边并带阴影；关闭后首列跟着滚走")
def t_freeze(app: Postil):
    page = main_page(app)
    open_doc(page, "02-表格.md")
    set_ap(page, freezeFirstColumn=True)
    assert page.evaluate("() => document.documentElement.classList.contains('freeze-col')")
    js = """(x) => {
      const w = window.__postil.mgr.active().view.content.querySelectorAll('.table-wrap')[2];
      w.scrollLeft = x;
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const wr = w.getBoundingClientRect();
        const [a, b] = w.querySelectorAll('tbody tr:first-child td');
        const h = w.querySelector('thead th');
        r({ dx: a.getBoundingClientRect().left - wr.left, hx: h.getBoundingClientRect().left - wr.left, pos: getComputedStyle(a).position,
            shadow: getComputedStyle(a).boxShadow, bg: getComputedStyle(a).backgroundColor, under: b.getBoundingClientRect().left < a.getBoundingClientRect().right - 1 });
      })));
    }"""
    f = page.evaluate(js, 200)
    assert f["pos"] == "sticky" and abs(f["dx"] - 1) < 1.5 and abs(f["hx"] - 1) < 1.5 and f["under"], f
    assert f["shadow"] != "none" and f["bg"] != "rgba(0, 0, 0, 0)", f
    set_ap(page, freezeFirstColumn=False)
    g = page.evaluate(js, 200)
    # 关闭后首列跟着滚走（这张表最多能滚一百多像素）
    assert g["pos"] == "static" and g["dx"] < -60 and abs(g["dx"] - g["hx"]) < 0.5, g
    page.evaluate(js, 0)
    s = app.read_json("settings.json")
    assert s["appearance"]["freezeFirstColumn"] is False
    return f"冻结时首列偏移 {f['dx']:.1f}px，关闭后 {g['dx']:.0f}px"


@case("F12-03 宽度变化时重新判断：分屏、窄窗口、缩放、批注栏下所有样例都不超出正文，阅读区不横向滚动")
def t_relayout(app: Postil):
    page = main_page(app)
    notes = []
    for name in [d.name for d in DOCS]:
        open_doc(page, name)
        draw_all(page)
        for label, setup, undo in [
            ("1300 宽", lambda: None, lambda: None),
            ("分屏", lambda: page.evaluate("() => window.__postil.setMode('split')"), lambda: page.evaluate("() => window.__postil.setMode('read')")),
            ("窄窗口 640", lambda: set_viewport(page, 640), lambda: set_viewport(page, 1300)),
            ("缩放 150%", lambda: page.evaluate("() => window.__postil.zoomBy(0.5)"), lambda: page.evaluate("() => window.__postil.zoomBy(0)")),
        ]:
            setup()
            time.sleep(0.45)
            lay = layout_ok(page)
            undo()
            time.sleep(0.2)
            assert not lay["out"], (name, label, lay["out"])
            assert lay["hscroll"] <= 1, (name, label, lay["hscroll"])
            assert all(t["scroll"] == t["need"] for t in lay["tables"]), (name, label, lay["tables"])
            if name == "02-表格.md":
                notes.append(f"{label}:{sum(t['scroll'] for t in lay['tables'])}")
    return "02 滚动表格数 " + " ".join(notes)


@case("F12-04 图表：Mermaid 按自然尺寸显示、绝不放大，比正文宽时等比缩小；高图和缩得太小的图提示点击看大图；图里文字 14px")
def t_diagrams(app: Postil):
    page = main_page(app)
    set_viewport(page, 1300)
    open_doc(page, "04-图表.md")
    draw_all(page)
    info = page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      return [...v.content.querySelectorAll('.mermaid-block:not([data-chart])')].map((b) => {
        const svg = b.querySelector('.mermaid-svg svg');
        if (!svg) return { err: !!b.querySelector('.mermaid-error') };
        const r = svg.getBoundingClientRect(), cs = getComputedStyle(b);
        return { w: r.width, h: r.height, nat: parseFloat(svg.getAttribute('width')), vbw: svg.viewBox.baseVal.width,
                 inner: b.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), tall: b.classList.contains('mm-tall'),
                 chip: getComputedStyle(b, '::before').content, key: b.dataset.rendered };
      });
    }""")
    drawn = [d for d in info if "w" in d]
    assert len(drawn) == 11 and info[-1].get("err"), info
    for i, d in enumerate(drawn):
        assert abs(d["nat"] - d["vbw"]) < 0.02, (i, d)
        assert d["w"] <= d["nat"] + 0.5 and d["w"] <= d["inner"] + 0.5, (i, d)
        if d["nat"] <= d["inner"]:
            assert abs(d["w"] - d["nat"]) < 1, ("应按自然尺寸", i, d)
        else:
            assert abs(d["w"] - d["inner"]) < 1, ("应缩小到正文宽度", i, d)
        assert d["key"] == "postil|light" or d["key"] == "postil|dark", d
    small, wide, tall = drawn[0], drawn[1], drawn[2]
    assert small["nat"] < small["inner"] - 100 and not small["tall"] and small["chip"] == "none", small
    assert wide["nat"] > wide["inner"] / 0.6 and wide["tall"] and wide["chip"] == '"点击查看大图"', wide
    vh = page.evaluate("() => window.__postil.mgr.active().view.read.clientHeight")
    assert tall["h"] > vh * 0.7 and tall["tall"], (tall, vh)
    assert sum(1 for d in drawn if d["tall"]) >= 2
    fonts = page.evaluate("""() => {
      const c = window.__postil.mgr.active().view.content;
      const fs = (sel) => { const e = c.querySelector(sel); return e ? getComputedStyle(e).fontSize : null; };
      return { node: fs('.mermaid-block .nodeLabel'), msg: fs('.mermaid-block .messageText'), actor: fs('.mermaid-block text.actor') };
    }""")
    assert fonts["node"] == "14px" and fonts["msg"] == "14px", fonts
    # 缩放 150%：图跟着正文放大，但相对正文仍不超过自然尺寸
    page.evaluate("() => window.__postil.zoomBy(0.5)")
    time.sleep(0.4)
    z = page.evaluate("() => { const s = window.__postil.mgr.active().view.content.querySelector('.mermaid-block svg'); return [s.getBoundingClientRect().width, parseFloat(s.getAttribute('width'))]; }")
    page.evaluate("() => window.__postil.zoomBy(0)")
    assert abs(z[0] - z[1] * 1.5) < 1.5, z
    # 点击高图打开看大图
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.content.querySelectorAll('.mermaid-block')[2].scrollIntoView({ block: 'center' }); }")
    time.sleep(0.3)
    page.click(".doc.active .mermaid-block.mm-tall >> nth=1", position={"x": 30, "y": 30})
    lb = wait_for(lambda: page.evaluate("() => window.__postil.lightbox()"), what="看大图")
    page.evaluate("() => window.__postil.closeLightbox()")
    METRICS["diagrams"] = [{"w": round(d["w"]), "nat": round(d["nat"]), "tall": d["tall"]} for d in drawn]
    return f"11 张图，提示看大图 {sum(1 for d in drawn if d['tall'])} 张，大图 {lb['w']:.0f}×{lb['h']:.0f}"


def win_themes(app: Postil, page) -> set:
    return {w["theme"] for w in app.debug_state(page)["windows"]}


@case("F12-06 明暗手动指定：暗色时正文、代码高亮、源码编辑器、Mermaid 一起切换；窗口标题栏跟着切换；新窗口同步；写进设置")
def t_scheme(app: Postil):
    page = main_page(app)
    open_doc(page, "04-图表.md")
    draw_all(page)
    set_ap(page, scheme="dark")
    assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"
    assert page.evaluate("() => getComputedStyle(document.body).backgroundColor") == "rgb(28, 30, 34)"
    # 视口附近的图按暗色重画
    def dark_drawn():
        return page.evaluate("""() => {
          const b = window.__postil.mgr.active().view.content.querySelector('.mermaid-block');
          const r = b.querySelector('.node rect, .node polygon, rect.basic');
          return b.dataset.rendered === 'postil|dark' && r ? getComputedStyle(r).fill : null;
        }""")
    fill = wait_for(dark_drawn, what="Mermaid 暗色重画")
    assert fill == "rgb(38, 48, 74)", fill
    # Rust 把窗口标题栏也切成暗色
    wait_for(lambda: win_themes(app, page) == {"Dark"}, what="标题栏暗色")
    open_doc(page, "03-代码与公式.md")
    kw = page.evaluate("() => getComputedStyle(window.__postil.mgr.active().view.content.querySelector('.hljs-keyword')).color")
    assert kw == "rgb(201, 155, 240)", kw
    page.evaluate("() => window.__postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .cm-editor')"), what="编辑器")
    ed = page.evaluate("() => getComputedStyle(document.querySelector('.doc.active .cm-editor')).backgroundColor")
    page.evaluate("() => window.__postil.setMode('read')")
    assert ed == "rgb(23, 25, 28)", ed
    # 新窗口按设置直接是暗色
    page.evaluate("() => window.__postil.run('newWindow')")
    wins = app.windows(2)
    other = next(p for lbl, p in wins.items() if p != page)
    assert other.evaluate("() => [document.documentElement.dataset.scheme, window.__postil.appearance().pref]") == ["dark", "dark"]
    # 别的窗口改成亮色，这个窗口跟着变
    other.evaluate("() => window.__postil.setSettings({ appearance: { scheme: 'light' } })")
    wait_for(lambda: page.evaluate("() => document.documentElement.dataset.scheme") == "light", what="同步到亮色")
    wait_for(lambda: win_themes(app, page) == {"Light"}, what="标题栏亮色")
    other.evaluate("() => window.__postil.run('closeTab')")
    app.windows(1)
    s = app.read_json("settings.json")
    assert s["appearance"]["scheme"] == "light", s
    return f"暗色节点 {fill}、关键字 {kw}、编辑器 {ed}"


@case("F12-06 跟随系统：系统切换明暗时跟着切；手动指定后不再跟随系统")
def t_system(app: Postil):
    page = main_page(app)
    set_ap(page, scheme="system")
    try:
        page.emulate_media(color_scheme="dark")
        wait_for(lambda: page.evaluate("() => document.documentElement.dataset.scheme") == "dark", what="跟随系统变暗")
        page.emulate_media(color_scheme="light")
        wait_for(lambda: page.evaluate("() => document.documentElement.dataset.scheme") == "light", what="跟随系统变亮")
        set_ap(page, scheme="light")
        page.emulate_media(color_scheme="dark")
        time.sleep(0.4)
        assert page.evaluate("() => document.documentElement.dataset.scheme") == "light"
        set_ap(page, scheme="dark")
        page.emulate_media(color_scheme="light")
        time.sleep(0.4)
        assert page.evaluate("() => document.documentElement.dataset.scheme") == "dark"
    finally:
        page.emulate_media(color_scheme="null")
        set_ap(page, scheme="system")
    return "跟随 / 不跟随"


@case("F12-05 四套主题：菜单可切换，亮暗图表配色与字号正确，表格和图宽受版心约束")
def t_theme(app: Postil):
    page = main_page(app)
    set_viewport(page, 900)
    colors = set()
    names = {"postil": "Postil", "github": "GitHub 风", "reading": "长文阅读", "report": "正式报告"}
    try:
        for theme in THEMES:
            page.evaluate("() => window.__postil.run('appearance')")
            page.locator("#menu").get_by_text(names[theme], exact=True).click()
            wait_for(lambda: appearance(page)["theme"] == theme, what=names[theme])
            open_doc(page, "01-排版.md")
            fs = page.evaluate("""() => {
                const c = __postil.mgr.active().view.content;
                return ['h1', 'h2', ':scope > p'].map(s => getComputedStyle(c.querySelector(s)).fontSize);
            }""")
            assert fs == {
                "postil": ["20px", "18px", "14px"], "github": ["20px", "18px", "14px"],
                "reading": ["21px", "19px", "16px"], "report": ["21px", "18px", "14px"],
            }[theme], (theme, fs)
            open_doc(page, "02-表格.md")
            page.evaluate("() => document.fonts.ready.then(() => true)")
            lay = layout_ok(page)
            assert not lay["out"] and all(t["scroll"] == t["need"] for t in lay["tables"]), (theme, lay)
            open_doc(page, "04-图表.md")
            for scheme in ("light", "dark"):
                set_ap(page, scheme=scheme)
                key = theme + "|" + scheme
                fill = wait_for(lambda: page.evaluate("""key => {
                    const b = __postil.mgr.active().view.content.querySelector('.mermaid-block');
                    const node = b.querySelector('.node rect');
                    return node && b.dataset.rendered === key ? getComputedStyle(node).fill : '';
                }""", key), what=f"{key} 图表重画")
                assert fill not in colors, (key, fill)
                colors.add(fill)
    finally:
        set_ap(page, scheme="system", theme="postil")
    return f"{len(colors)} 套图表配色"


@case("F12-07 自定义 CSS：设置校验、两窗口同步、覆盖写入、原子替换、删除重建、停用与离线导出")
def t_custom_css(app: Postil):
    page = main_page(app)
    set_ap(page, scheme="light", theme="postil")
    open_doc(page, "04-图表.md")
    css = app.data_dir / "我的外观.CSS"
    css.write_text(":root { --fs-body: 17px; --fg: #164264; --mm-primary: #f5ce69; }", encoding="utf-8-sig")

    def open_dialog():
        page.evaluate("() => __postil.run('appearance')")
        page.locator("#menu").get_by_text("自定义 CSS…", exact=True).click()
        return page.locator(".dlg-custom-css")

    def expect_property(prop, value, *pages):
        for p in pages:
            p.wait_for_function("([key,want]) => getComputedStyle(document.documentElement).getPropertyValue(key).trim() === want",
                                arg=[prop, value], timeout=8000)

    dialog = open_dialog()
    dialog.locator("input").fill("not-a-stylesheet.txt")
    dialog.locator('[data-id="ok"]').click()
    dialog.get_by_text("请选择 .css 文件或清空路径").wait_for()
    dialog.locator("input").fill(css.name)
    dialog.locator('[data-id="ok"]').click()
    dialog.wait_for(state="detached")
    page.evaluate("() => __postil.run('newWindow')")
    other = next(p for p in app.windows(2).values() if p != page)
    try:
        expect_property("--fs-body", "17px", page, other)
        assert app.read_json("settings.json")["appearance"]["customCss"] == css.name
        css.write_text(":root { --fs-body: 15px; --fg: #164264; --mm-primary: #f5ce69; }", encoding="utf-8-sig")
        expect_property("--fs-body", "15px", page, other)
        temp = css.with_suffix(".tmp")
        temp.write_text(":root { --fs-body: 18px; --mm-primary: #69cef5; --custom-proof: kept-local; }", encoding="utf-8")
        temp.replace(css)
        expect_property("--fs-body", "18px", page, other)
        chart = page.locator(".doc.active .mermaid-block").first
        wait_for(lambda: chart.locator(".node rect").first.evaluate("el => getComputedStyle(el).fill") == "rgb(105, 206, 245)",
                 what="自定义 Mermaid 配色热重载")
        html = page.evaluate("() => __postil.buildExportHtml()")
        assert "kept-local" not in html and 'data-rendered="postil|light"' in html
        expect_property("--fs-body", "18px", page, other)

        css.write_bytes(b"\xff\xff")
        expect_property("--fs-body", "14px", page, other)
        dlg = open_dialog()
        dlg.get_by_text("自定义 CSS 必须使用 UTF-8 编码").wait_for()
        dlg.locator('[data-id="cancel"]').click()
        css.unlink()
        css.write_text(":root { --fs-body: 16px; }", encoding="utf-8")
        expect_property("--fs-body", "16px", page, other)
        css.unlink()
        expect_property("--fs-body", "14px", page, other)
        css.write_text(":root { --fs-body: 19px; }", encoding="utf-8")
        expect_property("--fs-body", "19px", page, other)
        open_dialog().locator('[data-id="clear"]').click()
        expect_property("--fs-body", "14px", page, other)
        assert app.read_json("settings.json")["appearance"]["customCss"] == ""
    finally:
        page.evaluate("() => __postil.setSettings({appearance:{customCss:'',scheme:'system'}})")
        other.evaluate("() => __postil.run('closeTab')")
        app.windows(1)


@case("F12-08 内置字体离线载入，字体设置分别作用于正文、标题、代码和源码编辑器")
def t_fonts(app: Postil):
    page = main_page(app)
    set_ap(page, theme="reading")
    open_doc(page, "01-排版.md")
    content = page.locator(".doc.active .content")
    try:
        content.locator(":scope > p").first.evaluate("() => document.fonts.ready")
        cdp = cdp_of(page)
        cdp.send("DOM.enable")
        cdp.send("CSS.enable")
        root = cdp.send("DOM.getDocument")["root"]["nodeId"]
        node = cdp.send("DOM.querySelector", {"nodeId": root, "selector": ".doc.active .content > p:nth-of-type(2)"})["nodeId"]
        fonts = cdp.send("CSS.getPlatformFontsForNode", {"nodeId": node})["fonts"]
        assert any(f["isCustomFont"] and "Source Serif 4" in f["familyName"] for f in fonts), fonts
        assert any(not f["isCustomFont"] and f["glyphCount"] for f in fonts), fonts

        page.evaluate("() => __postil.run('appearance')")
        page.locator("#menu").get_by_text("字体…", exact=True).click()
        dlg = page.locator(".dlg-appearance-fonts")
        dlg.get_by_label("正文字体").fill("Inter")
        dlg.get_by_label("标题字体").fill("Georgia")
        dlg.get_by_label("代码字体").fill("Consolas")
        dlg.locator('[data-id="ok"]').click()
        first_family = """el => getComputedStyle(el).fontFamily.split(',')[0].replaceAll('"', '').trim()"""
        page.wait_for_function(f"""() => ({first_family})(document.querySelector('.doc.active .content')) === 'Inter'""")
        assert content.locator("h1").evaluate(first_family) == "Georgia"
        assert content.locator("p code").first.evaluate(first_family) == "Consolas"
        page.evaluate("() => __postil.setMode('split')")
        editor = page.locator(".doc.active .cm-scroller")
        editor.wait_for()
        assert editor.evaluate(first_family) == "Consolas"
        page.evaluate("() => __postil.setMode('read')")

        html = page.evaluate("() => __postil.buildExportHtml()")
        assert 'data-theme="reading"' in html and 'data:font/woff2;base64,' in html
        assert '--user-font-heading: "Georgia"' in html and 'url(../fonts/' not in html
        prefs = app.read_json("settings.json")["appearance"]
        assert (prefs["bodyFont"], prefs["headingFont"], prefs["codeFont"]) == ("Inter", "Georgia", "Consolas")
    finally:
        page.evaluate("""() => {
            __postil.setMode('read');
            return __postil.setSettings({appearance:{bodyFont:'',headingFont:'',codeFont:'',theme:'postil'}});
        }""")


@case("导出与打印：单文件 HTML 用当前主题和浅色、不带滚动阴影和看大图提示；暗色下导出后恢复暗色；打印时隐藏提示和阴影")
def t_export(app: Postil):
    page = main_page(app)
    set_ap(page, scheme="dark")
    open_doc(page, "04-图表.md")
    draw_all(page)
    html = page.evaluate("() => window.__postil.buildExportHtml()")
    assert 'data-theme="postil" data-scheme="light"' in html and "--fs-body: 14px" in html, html[:300]
    assert "mm-tall" not in html.split("<style>")[0] and ' mm-tall' not in html.split("</style>")[-1], "导出里不该有看大图标记"
    wait_for(lambda: page.evaluate("() => document.documentElement.dataset.scheme") == "dark", what="导出后恢复暗色")
    wait_for(lambda: page.evaluate("() => window.__postil.mgr.active().view.content.querySelector('.mermaid-block').dataset.rendered") == "postil|dark", what="恢复后按暗色重画")
    open_doc(page, "02-表格.md")
    html2 = page.evaluate("() => window.__postil.buildExportHtml()")
    body = html2.split('<article class="content">')[1].split("</article>")[0]
    assert 'class="cells"' in body and 'class="wr"' in body and "sh-r" not in body and "sh-l" not in body and 'class="table-wrap' in body, body[:400]
    assert "function sh(w)" in html2
    page.emulate_media(media="print")
    try:
        p = page.evaluate("""() => { const c = window.__postil.mgr.active().view.content; const w = c.querySelectorAll('.table-wrap')[2];
          const td = w.querySelector('td'); return [getComputedStyle(w, '::after').display, getComputedStyle(w).display, getComputedStyle(td).whiteSpace]; }""")
    finally:
        page.emulate_media(media="null")
    assert p == ["none", "block", "normal"], p
    open_doc(page, "04-图表.md")
    page.emulate_media(media="print")
    try:
        chip = page.evaluate("() => getComputedStyle(window.__postil.mgr.active().view.content.querySelector('.mermaid-block.mm-tall'), '::before').display")
    finally:
        page.emulate_media(media="null")
    assert chip == "none", chip
    set_ap(page, scheme="system")
    return "HTML / 打印"


@case("外观设置重启后保持：暗色、正式报告、宽度 1000、自定义 CSS 和字体")
def t_restart(app: Postil, docs: list[str]):
    page = main_page(app)
    set_ap(page, scheme="dark", theme="report", contentWidth=1000)
    css = app.data_dir / "restart-theme.css"
    css.write_text(":root { --fs-body: 18px; }", encoding="utf-8")
    page.evaluate("css => __postil.setSettings({appearance:{customCss:css,codeFont:'Consolas'}})", str(css))
    time.sleep(0.6)
    app.kill()
    app.launch(str(VISUAL.parent), *docs)
    page = main_page(app)
    set_viewport(page, 1300)
    Postil.wait_loaded(page)
    st = page.evaluate("() => [document.documentElement.dataset.theme, document.documentElement.dataset.scheme, getComputedStyle(document.documentElement).getPropertyValue('--user-content-max').trim()]")
    assert st == ["report", "dark", "1000px"], st
    assert win_themes(app, page) == {"Dark"}, app.debug_state(page)["windows"]
    page.wait_for_function("""() => {
      const css = getComputedStyle(document.documentElement);
      return css.getPropertyValue('--fs-body').trim() === '18px' &&
             css.getPropertyValue('--font-mono').includes('Consolas');
    }""")
    page.evaluate("() => __postil.setSettings({appearance:{customCss:'',codeFont:''}})")
    set_ap(page, scheme="system", theme="postil", contentWidth=860)
    return "重启后保持"


# ---------------------------------------------------------------------------
# 视觉回归（F12-09）
def capture_doc(page) -> Image.Image:
    """逐屏截取当前文档的阅读区（只截正文区域，不含滚动条），按实际滚动位置拼成整篇"""
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.touch(); v.read.scrollTop = 0; }")
    geo = page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      const r = v.read.getBoundingClientRect();
      const c = v.content, cs = getComputedStyle(c);
      const last = c.lastElementChild ? c.lastElementChild.getBoundingClientRect().bottom - c.getBoundingClientRect().top : 0;
      return { x: r.left, y: r.top, w: v.read.clientWidth, h: v.read.clientHeight, doc: Math.ceil(last + 32), max: v.read.scrollHeight - v.read.clientHeight };
    }""")
    total = min(geo["doc"], geo["max"] + geo["h"])
    out = Image.new("RGB", (int(geo["w"]), int(total)), "white")
    top = 0
    while True:
        y = page.evaluate(f"() => {{ const v = window.__postil.mgr.active().view; v.read.scrollTop = {top}; return v.read.scrollTop; }}")
        time.sleep(0.28)
        r = cdp_of(page).send("Page.captureScreenshot", {"format": "png", "clip": {"x": geo["x"], "y": geo["y"], "width": geo["w"], "height": geo["h"], "scale": 1}})
        im = Image.open(BytesIO(base64.b64decode(r["data"]))).convert("RGB")
        assert im.size == (int(geo["w"]), int(geo["h"])), (im.size, geo)
        out.paste(im, (0, int(y)))
        if y + geo["h"] >= total or y >= geo["max"]:
            break
        top = y + geo["h"]
    return out


def diff_images(a: Image.Image, b: Image.Image) -> tuple[float, Image.Image | None]:
    if a.size != b.size:
        return 1.0, None
    red, green, blue = ImageChops.difference(a, b).split()
    peak = ImageChops.lighter(ImageChops.lighter(red, green), blue)
    d = peak.point(lambda v: 255 if v > PIXEL_TOL else 0)
    n = d.histogram()[255]
    ratio = n / (a.width * a.height)
    if not n:
        return 0.0, None
    vis = Image.blend(b, Image.new("RGB", b.size, "white"), 0.6)
    vis.paste((230, 30, 30), mask=d)
    return ratio, vis


def t_visual(app: Postil, baseline: Path, update: bool):
    @case(f"F12-09 视觉回归：{len(DOCS)} 篇样例 × {len(THEMES)} 套主题 × 亮暗，逐屏截图拼成整篇与基线比较（像素差 > {PIXEL_TOL} 的比例 ≤ {DIFF_RATIO:.1%}）")
    def run():
        page = main_page(app)
        set_viewport(page, VIEW_W, VIEW_H)
        page.evaluate("() => { window.__postil.toggleSidebar(false); window.__postil.setRail(false); }")
        shots = WORK / "visual"
        shots.mkdir(parents=True, exist_ok=True)
        baseline.mkdir(parents=True, exist_ok=True)
        created, compared, changed = [], [], []
        stable = None
        for theme in THEMES:
            for scheme in ("light", "dark"):
                set_ap(page, theme=theme, scheme=scheme)
                for d in DOCS:
                    open_doc(page, d.name)
                    page.evaluate("() => window.__postil.setMode('read')")
                    draw_all(page)
                    if d.name == "05-图片与其他.md":
                        page.wait_for_function("""() => {
                          const images = [...__postil.mgr.active().view.content.querySelectorAll('img')];
                          return images.length === 2 && images.every(img => img.complete && img.naturalWidth > 0);
                        }""")
                    time.sleep(0.3)
                    im = capture_doc(page)
                    name = f"{d.stem}-{theme}-{scheme}.png"
                    im.save(shots / name)
                    if d.name == "04-图表.md" and theme == "postil" and scheme == "light":
                        # 同一篇连截两次必须一致，否则基线没有意义
                        again = capture_doc(page)
                        stable, _ = diff_images(im, again)
                        assert stable <= DIFF_RATIO, f"同一篇连截两次不一致：{stable:.4%}"
                    ref = baseline / name
                    if update or not ref.exists():
                        im.save(ref)
                        created.append(name)
                        continue
                    ratio, vis = diff_images(Image.open(ref).convert("RGB"), im)
                    compared.append((name, ratio))
                    if ratio > DIFF_RATIO:
                        changed.append(f"{name} {ratio:.3%}" + ("（尺寸不同）" if vis is None else ""))
                        if vis is not None:
                            vis.save(shots / f"diff-{name}")
        set_ap(page, theme="postil", scheme="system")
        METRICS["visual"] = {"baseline": str(baseline), "created": len(created), "compared": len(compared),
                             "max": max((r for _, r in compared), default=0), "stable": stable}
        assert not changed, "与基线有变化（差异图在 " + str(shots) + "）：" + "；".join(changed)
        if created and not compared:
            return f"已生成基线 {len(created)} 张（{baseline}）；连截两次差异 {stable:.4%}"
        return f"比较 {len(compared)} 张，最大差异 {max(r for _, r in compared):.4%}；新建 {len(created)} 张；截图在 {shots}"
    run()


@case("前端没有错误日志")
def t_no_errors(app: Postil):
    errs = [ln for ln in app.log_text().splitlines() if "js-error" in ln]
    assert not errs, "\n".join(errs[:10])
    return "0 js-error"


# ---------------------------------------------------------------------------
@case("V0.4.10 宽表回归：原生 HTML、超宽首列、冻结边界与查找命中")
def t_review_tables(app: Postil):
    page = main_page(app)
    headers = [f"H{i:02d}" for i in range(16)]
    def markdown(first):
        rows = [headers, ["---"] * 16, [f"`{first}`"] + [f"item{i:02d}" for i in range(1, 16)]]
        return "\n".join("| " + " | ".join(r) + " |" for r in rows)
    native = "<table><caption>清单</caption><tr>" + "".join(f"<td>SectionNo{i:02d}</td>" for i in range(22)) + "</tr></table>"
    doc = WORK / "review-tables.md"
    body = "\n\n".join(["# 宽表", markdown("A" * 140), markdown("x" * 38), native,
                        "<details><summary>折叠</summary>\n\n<table><tr><td colspan='2'>合并</td></tr></table>\n\n</details>"])
    doc.write_text(body, encoding="utf-8")
    app.send(str(doc))
    Postil.wait_loaded(page, doc.name)
    try:
        set_viewport(page, 1500)
        set_ap(page, contentWidth=560, freezeFirstColumn=True)
        states = page.evaluate("""() => {
          const v=__postil.mgr.active().view, ws=[...v.content.querySelectorAll('.table-wrap')];
          const w=ws[0]; w.scrollLeft=w.scrollWidth;
          const r=w.querySelector('tbody td:last-child').getBoundingClientRect();
          return [ws.length, ws.map(e=>e.classList.contains('frozen')),
                  document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('td')?.cellIndex,
                  v.read.scrollWidth-v.read.clientWidth, ws[2].querySelector('caption').textContent];
        }""")
        assert states == [4, [False, True, True, False], 15, 0, "清单"], states
        set_ap(page, contentWidth=1400)
        assert page.locator(".doc.active .table-wrap").first.evaluate("e=>e.classList.contains('frozen')")
        set_ap(page, contentWidth=560)
        for zoom in (1, 1.5):
            page.evaluate("z=>__postil.mgr.active().view.setZoom(z)", zoom)
            page.evaluate("""()=>{const w=document.querySelectorAll('.doc.active .table-wrap')[1];
              w.scrollLeft=190; __postil.run('find');}""")
            # 两个管道表都有 item01，选中第二处。
            page.fill("#find-input", "item01")
            page.wait_for_function("()=>__postil.findBar.ranges.length===2")
            page.evaluate("()=>{const f=__postil.findBar; f.idx=1; f.showCurrent(true);}")
            hit = page.evaluate("""()=>{const f=__postil.findBar,r=f.ranges[f.idx].getBoundingClientRect();
              return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('td')?.cellIndex;}""")
            assert hit == 1, (zoom, hit)
            page.evaluate("()=>__postil.findBar.close()")
        # 用同一张表测量 40px 两侧，重复布局检查以防类名来回翻转。
        edge = page.evaluate("""()=>{const v=__postil.mgr.active().view;v.setZoom(1);
          const w=v.content.querySelectorAll('.table-wrap')[1], first=w.querySelector('th').offsetWidth;
          return [40,41].map(gap=>{w.style.width=(first+gap)+'px';v.markTables();v.markTables();
            return w.classList.contains('frozen');});}""")
        assert edge == [False, True], edge
        doc.write_text(body.replace("清单", "新清单") + "\n\n刷新。", encoding="utf-8")
        page.wait_for_function("()=>document.querySelector('.doc.active caption')?.textContent==='新清单'")
        assert page.locator(".doc.active .table-wrap").count() == 4
        assert page.locator(".doc.active details table [colspan='2']").count() == 1
    finally:
        page.evaluate("()=>__postil.findBar.close()")
        page.evaluate("p=>__postil.mgr.close(__postil.mgr.byPath(p).id)", str(doc))
        set_ap(page, contentWidth=860, freezeFirstColumn=False)


@case("V0.4.10 图表回归：交替配色、查找 Range、大图变换、年度和自定义刻度")
def t_review_diagrams(app: Postil):
    page = main_page(app)
    flows = [f"```mermaid\nflowchart LR\n A[SearchNode{i:02d}]-->B[Next {i}]\n```" for i in range(14)]
    def gantt(start, end, axis=""):
        return f"```mermaid\ngantt\n dateFormat YYYY-MM-DD\n {axis}\n todayMarker off\n section Plan\n Work :a,{start},{end}\n```"
    dates = [gantt("2024-01-01", "2029-01-01", "tickInterval 12month"),
             gantt("2026-11-01", "2026-12-03"), gantt("2025-12-28", "2026-01-05"),
             gantt("2024-01-01", "2029-01-01", "axisFormat %Y")]
    doc = WORK / "review-diagrams.md"
    doc.write_text("\n\n".join(flows + dates), encoding="utf-8")
    set_ap(page, theme="postil", scheme="light")
    app.send(str(doc))
    Postil.wait_loaded(page, doc.name)
    try:
        draw_all(page)
        labels = page.locator(".doc.active .mermaid-block").evaluate_all(
            "bs=>bs.slice(-4).map(b=>[...b.querySelectorAll('.tick text')].map(t=>t.textContent))")
        assert [t[:4] for t in labels[0]] == [str(i) for i in range(2024, 2030)], labels
        assert labels[1] and all(len(t) == 5 for t in labels[1]), labels
        assert {t[:4] for t in labels[2]} == {"2025","2026"}, labels
        assert labels[3] and all(len(t) == 4 for t in labels[3]), labels

        # 保持第一次暗色绘制悬而未决，切回亮色后再允许旧任务返回。
        page.evaluate("""()=>{const render=mermaid.render; mermaid.render=async(...args)=>{
          mermaid.render=render; await new Promise(ok=>window.finishOldDraw=ok); return render.apply(mermaid,args);};
          __postil.setSettings({appearance:{scheme:'dark'}});}""")
        page.wait_for_function("()=>!!window.finishOldDraw")
        set_ap(page, scheme="light")
        page.evaluate("""async()=>{window.finishOldDraw();await (await import('./src/mermaid.js')).mermaidIdle()}""")
        assert page.locator(".doc.active .mermaid-block").evaluate_all(
            "bs=>bs.every(b=>b.dataset.rendered==='postil|light')")

        page.evaluate("()=>__postil.run('find')")
        page.fill("#find-input", "SearchNode00")
        page.wait_for_function("()=>__postil.findBar.ranges.length===1")
        page.locator(".doc.active .mermaid-block").first.click(position={"x": 8, "y": 8})
        page.wait_for_selector(".lightbox:not([hidden]) .node rect")
        page.keyboard.press("+")
        page.keyboard.press("ArrowRight")
        before = page.evaluate("()=>__postil.lightbox()")
        page.evaluate("()=>__postil.run('newWindow')")
        other = next(p for p in app.windows(2).values() if p != page)
        try:
            set_ap(other, scheme="dark")
            page.wait_for_function("""()=>{const e=document.querySelector('.lightbox:not([hidden]) .node rect');
              return e && getComputedStyle(e).fill==='rgb(38, 48, 74)';}""")
            after = page.evaluate("()=>__postil.lightbox()")
            assert all(before[k] == after[k] for k in ("x","y","s")), (before, after)
            page.evaluate("()=>__postil.closeLightbox()")
            page.keyboard.press("F3")
            assert page.evaluate("""()=>{const f=__postil.findBar,r=f.ranges[f.idx];
              return f.ranges.length===1 && r.toString()==='SearchNode00' && r.getBoundingClientRect().width>0;}""")
        finally:
            other.evaluate("()=>__postil.run('closeTab')")
            app.windows(1)
    finally:
        page.evaluate("()=>{window.finishOldDraw?.();__postil.closeLightbox();__postil.findBar.close()}")
        page.evaluate("p=>__postil.mgr.close(__postil.mgr.byPath(p).id)", str(doc))
        set_ap(page, theme="postil", scheme="system")


@case("V0.4.10 设置写入失败可重试，三通道像素阈值边界")
def t_review_settings_pixels(app: Postil):
    for channel in range(3):
        for delta in (24, 25, 128):
            rgb = [0, 0, 0]
            rgb[channel] = delta
            ratio, _ = diff_images(Image.new("RGB", (20,20)), Image.new("RGB", (20,20), tuple(rgb)))
            assert ratio == (1 if delta > 24 else 0), (channel, delta, ratio)
    page = main_page(app)
    set_ap(page, scheme="light")
    settings_file = app.data_dir / "settings.json"
    settings_file.chmod(0o444)
    try:
        ok = page.evaluate("()=>__postil.setSettings({appearance:{scheme:'dark'}}).then(()=>true,()=>false)")
        assert not ok
        assert app.read_json("settings.json")["appearance"]["scheme"] == "light"
        assert page.evaluate("()=>__TAURI__.core.invoke('get_settings').then(s=>s.appearance.scheme)") == "light"
        assert appearance(page)["scheme"] == "light" and win_themes(app,page) == {"Light"}
    finally:
        settings_file.chmod(0o666)
    set_ap(page, scheme="dark")
    assert win_themes(app,page) == {"Dark"}
    assert app.read_json("settings.json")["appearance"]["scheme"] == "dark"
    set_ap(page, scheme="system")


@case("V0.4.10 设置回归：两个窗口交错保存，最后的明暗和宽度均保留")
def t_settings_overlap(app: Postil):
    page = main_page(app)
    page.evaluate("()=>__postil.run('newWindow')")
    other = next(p for p in app.windows(2).values() if p != page)
    try:
        for i in range(10):
            scheme = "dark" if i % 2 == 0 else "light"
            width = 720 + i
            page.evaluate("""s=>{window.pendingScheme=__postil.setSettings({appearance:{scheme:s}});}""", scheme)
            other.evaluate("w=>__postil.setSettings({appearance:{contentWidth:w}})", width)
            page.evaluate("()=>window.pendingScheme")
            for window in (page, other):
                window.wait_for_function("""([scheme,width])=>{
                  const a=__postil.appearance(); return a.pref===scheme && a.width===width;
                }""", arg=[scheme, width], timeout=5000)
            disk = app.read_json("settings.json")["appearance"]
            assert (disk["scheme"], disk["contentWidth"]) == (scheme, width)
            assert win_themes(app, page) == {scheme.capitalize()}
    finally:
        other.evaluate("()=>__postil.run('closeTab')")
        app.windows(1)
        set_ap(page, scheme="system", contentWidth=860)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    ap.add_argument("--baseline", default=str(Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "PostilTests" / "visual-baseline"))
    ap.add_argument("--update-baseline", action="store_true")
    ap.add_argument("--skip-visual", action="store_true")
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f12-"))
    global WORK
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    app = Postil(Path(args.exe), data)
    docs = [str(d) for d in DOCS]
    print(f"exe：{app.exe}\n数据目录：{data}\n基线：{args.baseline}")
    try:
        app.launch(str(VISUAL.parent), *docs)
        page = main_page(app)
        Postil.wait_loaded(page)
        page.evaluate("() => window.__postil.toggleSidebar(false)")
        for t in (t_scale, t_width, t_tables, t_freeze, t_relayout, t_diagrams, t_scheme, t_system, t_theme,
                  t_custom_css, t_fonts, t_export,
                  t_review_tables, t_review_diagrams, t_review_settings_pixels, t_settings_overlap):
            t(app)
            if not app.alive():
                raise SystemExit("应用退出了")
        t_restart(app, docs)
        if not args.skip_visual:
            t_visual(app, Path(args.baseline), args.update_baseline)
        t_no_errors(app)
    finally:
        app.kill()
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    print("指标：" + json.dumps(METRICS, ensure_ascii=False))
    (work / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
