"""F1 应用框架端到端测试：多窗口多标签、单实例、会话恢复、文件状态、命令行、文件关联。

用法：
  python -X utf8 tests/e2e/test_f1.py [--exe host/target/release/postil.exe] [--work <临时目录>]

不注入全局输入，窗口不抢前台；临时数据写到 --work（默认系统临时目录），结束后按 PID 结束进程。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import traceback
import winreg
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, SAMPLES, CREATE_NO_WINDOW, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}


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


def delete_tree(root, path):
    try:
        k = winreg.OpenKey(root, path, 0, winreg.KEY_ALL_ACCESS)
    except OSError:
        return
    while True:
        try:
            sub = winreg.EnumKey(k, 0)
        except OSError:
            break
        delete_tree(root, path + "\\" + sub)
    winreg.CloseKey(k)
    try:
        winreg.DeleteKey(root, path)
    except OSError:
        pass


def sample(name: str) -> str:
    return str(SAMPLES / name)


def page_with_path(app: Postil, name: str):
    for label, p in app.windows().items():
        snap = Postil.snapshot(p)
        if any((t.get("path") or "").endswith(name) for t in snap["tabs"]):
            return label, p
    return None, None


# ---------------------------------------------------------------------------
@case("命令行：--version / 预留子命令 / 未知选项")
def t_cli(app: Postil):
    env = app.env()
    r = subprocess.run([str(app.exe), "--version"], env=env, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert r.returncode == 0, r
    r = subprocess.run([str(app.exe), "mcp"], env=env, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert r.returncode == 2, r.returncode
    r = subprocess.run([str(app.exe), "--bogus"], env=env, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert r.returncode == 2, r.returncode


@case("文件关联：注册 / 取消（隔离的注册表根）")
def t_assoc(app: Postil):
    env = app.env()
    root = env["POSTIL_ASSOC_ROOT"]
    r = subprocess.run([str(app.exe), "--register-file-types"], env=env, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert r.returncode == 0, r
    k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{root}\Classes\Postil.Markdown\shell\open\command")
    cmd = winreg.QueryValueEx(k, "")[0]
    assert str(app.exe.resolve()).lower() in cmd.lower() and cmd.endswith('"%1"'), cmd
    exts = []
    k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{root}\Postil\Capabilities\FileAssociations")
    i = 0
    while True:
        try:
            exts.append(winreg.EnumValue(k, i)[0])
        except OSError:
            break
        i += 1
    for e in [".md", ".markdown", ".mdx", ".mmd", ".dot", ".csv", ".tsv", ".json", ".yaml", ".log"]:
        assert e in exts, (e, exts)
    winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{root}\Classes\.md\OpenWithProgids")
    reg = winreg.QueryValueEx(winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{root}\RegisteredApplications"), "Postil")[0]
    assert reg == rf"{root}\Postil\Capabilities", reg
    r = subprocess.run([str(app.exe), "--unregister-file-types"], env=env, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert r.returncode == 0, r
    try:
        winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{root}\Classes\Postil.Markdown")
        raise AssertionError("取消后 ProgID 仍在")
    except FileNotFoundError:
        pass
    return f"{len(exts)} 种扩展名"


@case("冷启动：打开文件并完整渲染")
def t_cold(app: Postil):
    t0 = time.time()
    app.launch("功能演示.md")
    wins = app.windows(1, timeout=20)
    page = next(iter(wins.values()))
    a = Postil.wait_loaded(page, "功能演示.md")
    METRICS["冷启动到首屏（含 CDP 连接，ms）"] = round((a["loadedAt"] - t0 * 1000))
    METRICS["页面启动到显示窗口（ms）"] = round(page.evaluate("() => window.__postil.bootMs"))
    assert a["h1"] == "Postil 功能演示", a["h1"]
    assert a["mode"] == "read" and a["encoding"] == "UTF-8" and a["eol"] == "LF", a
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg').length") >= 1, what="Mermaid 渲染")
    assert page.evaluate("() => document.querySelectorAll('.doc.active .katex').length") >= 2
    w = wait_for(lambda: page.evaluate("() => { const i = document.querySelector('.doc.active .content img'); return i && i.complete && i.naturalWidth; }"), what="本地图片")
    assert w == 128, w
    st = page.evaluate("() => window.__postil.status()")
    assert st[0] == "UTF-8" and st[1] == "LF" and st[2] == "阅读" and "字" in st[3] and st[-1] == "100%", st
    # 第 0 行就是文档顶部
    assert page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop") == 0
    return f"状态栏 {st}"


@case("单实例：应用已运行时再打开文件，交给已有进程")
def t_single_instance(app: Postil):
    pid = app.proc.pid
    _, page = page_with_path(app, "功能演示.md")
    lat = []
    for name in ["other.md", "data.json", "flow.mmd"]:
        t0 = time.time() * 1000
        code, el = app.send(name)
        assert code == 0, code
        a = Postil.wait_loaded(page, name)
        lat.append(a["loadedAt"] - t0)
    assert app.alive() and app.proc.pid == pid
    snap = Postil.snapshot(page)
    names = [Path(t["path"]).name for t in snap["tabs"]]
    assert names == ["功能演示.md", "other.md", "data.json", "flow.mmd"], names
    assert len(app.windows()) == 1
    METRICS["已运行时打开新文件：进程启动到标签渲染完成（ms）"] = [round(x) for x in lat]
    return f"耗时 {[round(x) for x in lat]} ms"


@case("其他格式的兜底显示：.json 代码块、.mmd 图表")
def t_kinds(app: Postil):
    _, page = page_with_path(app, "data.json")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", sample("data.json"))
    a = Postil.wait_loaded(page, "data.json")
    assert a["kind"] == "code"
    assert page.evaluate("() => !!document.querySelector('.doc.active code.language-json .hljs-attr')")
    st = page.evaluate("() => window.__postil.status()")
    assert any(s.endswith("行") for s in st), st
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", sample("flow.mmd"))
    Postil.wait_loaded(page, "flow.mmd")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .mermaid-block svg')"), what=".mmd 渲染")


@case("同一文件不重复打开；文件:行号 定位")
def t_dedupe_line(app: Postil):
    _, page = page_with_path(app, "other.md")
    code, _ = app.send("other.md:40")
    assert code == 0
    a = wait_for(lambda: (lambda x: x if x and x["path"].endswith("other.md") and abs(x["line"] - 39) < 1.5 else None)(Postil.active(page)), what="跳到第 40 行")
    snap = Postil.snapshot(page)
    assert sum(1 for t in snap["tabs"] if t["path"].endswith("other.md")) == 1
    return f"当前行 {a['line']:.2f}"


@case("编码识别：GBK + CRLF；手动切换编码重新解码")
def t_encoding(app: Postil):
    _, page = page_with_path(app, "other.md")
    app.send("gbk-crlf.md")
    a = Postil.wait_loaded(page, "gbk-crlf.md")
    assert a["encoding"] in ("GBK", "GB18030") and a["eol"] == "CRLF" and a["h1"] == "GBK 编码的文档", a
    page.evaluate("() => window.__postil.mgr.active().view.reload('UTF-8')")
    a = wait_for(lambda: (lambda x: x if x["encoding"] == "UTF-8" else None)(Postil.active(page)), what="改用 UTF-8")
    assert a["lossy"] is True
    page.evaluate("() => window.__postil.mgr.active().view.reload(null)")
    a = wait_for(lambda: (lambda x: x if x["encoding"] in ("GBK", "GB18030") else None)(Postil.active(page)), what="恢复自动识别")
    assert not a["lossy"]


@case("找不到的文件：提示，不新增标签")
def t_missing(app: Postil):
    _, page = page_with_path(app, "other.md")
    n = len(Postil.snapshot(page)["tabs"])
    code, _ = app.send("不存在的文件.md")
    assert code == 0
    wait_for(lambda: "找不到文件" in page.evaluate("() => document.getElementById('toast').textContent"), what="提示")
    assert len(Postil.snapshot(page)["tabs"]) == n


@case("模式与阅读位置：切换、关闭后 Ctrl+Shift+T 恢复、重新打开时按文件恢复")
def t_mode_position(app: Postil):
    _, page = page_with_path(app, "功能演示.md")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", sample("功能演示.md"))
    Postil.wait_loaded(page, "功能演示.md")
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(200)")
    page.evaluate("() => window.__postil.setMode('split')")
    time.sleep(0.4)
    before = Postil.active(page)
    assert before["mode"] == "split" and 195 < before["line"] < 205, before
    # 键盘快捷键走 CDP（只发给这个页面）
    page.keyboard.press("Control+W")
    wait_for(lambda: not any(t["path"].endswith("功能演示.md") for t in Postil.snapshot(page)["tabs"]), what="关闭标签")
    page.keyboard.press("Control+Shift+T")
    a = Postil.wait_loaded(page, "功能演示.md")
    a = wait_for(lambda: (lambda x: x if x["path"].endswith("功能演示.md") and abs(x["line"] - before["line"]) < 1.5 else None)(Postil.active(page)), what="恢复阅读位置")
    assert a["mode"] == "split", a
    idx = [Path(t["path"]).name for t in Postil.snapshot(page)["tabs"]].index("功能演示.md")
    assert idx == 0, idx
    # 关掉后从外部再打开：按文件记住的模式和位置恢复（F1-04）
    time.sleep(0.6)
    page.keyboard.press("Control+W")
    wait_for(lambda: not any(t["path"].endswith("功能演示.md") for t in Postil.snapshot(page)["tabs"]), what="再次关闭")
    time.sleep(0.6)
    app.send("功能演示.md")
    a = wait_for(lambda: (lambda x: x if x and x["path"].endswith("功能演示.md") and x["loaded"] and abs(x["line"] - before["line"]) < 1.5 else None)(Postil.active(page)), what="按文件恢复")
    assert a["mode"] == "split", a
    fs = app.read_json("file-state.json")
    hit = [f for f in fs["files"] if f["path"].endswith("功能演示.md")]
    assert hit and hit[0]["mode"] == "split", hit
    page.evaluate("() => window.__postil.setMode('read')")
    return f"行 {a['line']:.1f}"


@case("缩放：Ctrl+= / Ctrl+0，状态栏同步")
def t_zoom(app: Postil):
    _, page = page_with_path(app, "other.md")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", sample("other.md"))
    Postil.wait_loaded(page, "other.md")
    page.keyboard.press("Control+Equal")
    page.keyboard.press("Control+Equal")
    a = Postil.active(page)
    assert abs(a["zoom"] - 1.2) < 1e-6, a
    assert page.evaluate("() => window.__postil.status()")[-1] == "120%"
    page.keyboard.press("Control+0")
    assert Postil.active(page)["zoom"] == 1


@case("浏览器默认快捷键被屏蔽：F5 / Ctrl+R 不会刷新页面")
def t_no_reload(app: Postil):
    _, page = page_with_path(app, "other.md")
    page.evaluate("() => { window.__marker = 42; }")
    page.keyboard.press("F5")
    page.keyboard.press("Control+R")
    time.sleep(0.5)
    assert page.evaluate("() => window.__marker") == 42


@case("链接：相对 .md 链接在新标签打开，站内锚点滚动")
def t_links(app: Postil):
    _, page = page_with_path(app, "功能演示.md")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", sample("功能演示.md"))
    Postil.wait_loaded(page, "功能演示.md")
    page.evaluate("() => window.__postil.mgr.active().view.scrollToLine(0)")
    top0 = page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop")
    page.click(".doc.active a[href^='#20']")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop") > top0 + 500, what="锚点滚动")
    page.click(".doc.active a[href='other.md']")
    Postil.wait_loaded(page, "other.md")


@case("标签拖动排序，状态同步到 Rust")
def t_reorder(app: Postil):
    _, page = page_with_path(app, "other.md")
    snap = Postil.snapshot(page)
    last = snap["tabs"][-1]
    page.evaluate("([id]) => window.__postil.move(id, 0)", [last["id"]])
    time.sleep(0.3)
    st = app.debug_state(page)
    w = [w for w in st["windows"] if w["label"] == page.evaluate("() => window.__postil.label")][0]
    assert w["tabs"][0]["id"] == last["id"], w["tabs"]


@case("用指针拖动标签排序（CDP 鼠标事件，只发给页面）")
def t_pointer_reorder(app: Postil):
    _, page = page_with_path(app, "other.md")
    before = [Path(t["path"]).name for t in Postil.snapshot(page)["tabs"]]
    tabs = page.query_selector_all(".tab")
    b0, b2 = tabs[0].bounding_box(), tabs[2].bounding_box()
    page.mouse.move(b2["x"] + 30, b2["y"] + 10)
    page.mouse.down()
    for i in range(1, 11):
        page.mouse.move(b2["x"] + 30 - (b2["x"] - b0["x"]) * i / 10, b2["y"] + 12)
    page.mouse.up()
    after = wait_for(lambda: (lambda a: a if a != before else None)([Path(t["path"]).name for t in Postil.snapshot(page)["tabs"]]), what="顺序变化")
    assert after[0] == before[2] and after[1:3] == before[0:2], (before, after)


@case("新窗口：--new-window；文件夹作为工作区")
def t_new_window(app: Postil):
    code, _ = app.send("--new-window", "other.md")
    assert code == 0
    wins = app.windows(2)
    # 新窗口里也能打开同一个文件（显式要求新窗口时不去重）
    paths = {l: [Path(t["path"]).name for t in Postil.snapshot(p)["tabs"]] for l, p in wins.items()}
    assert sum(1 for v in paths.values() if v == ["other.md"]) == 1, paths
    code, _ = app.send(str(SAMPLES))
    assert code == 0
    newest = [p for l, p in wins.items() if paths[l] == ["other.md"]][0]
    wait_for(lambda: newest.evaluate("() => window.__postil.mgr.workspace"), what="工作区")
    newest.keyboard.press("Control+N")
    wait_for(lambda: newest.evaluate("() => document.querySelectorAll('.doc.start.active .start-item').length") >= 5, what="起始页列出工作区文件")
    names = newest.evaluate("() => Array.from(document.querySelector('.doc.start.active .start-sec').querySelectorAll('.start-name')).map(x => x.textContent)")
    assert "功能演示.md" in names and "data.json" in names, names
    # 从起始页打开文件：替换掉这个“新标签页”
    newest.evaluate("() => Array.from(document.querySelectorAll('.doc.start.active .start-item')).find(x => x.textContent.includes('flow.mmd')).click()")
    Postil.wait_loaded(newest, "flow.mmd")
    tabs = [t["path"] for t in Postil.snapshot(newest)["tabs"]]
    assert None not in tabs, tabs
    return f"{len(names)} 个条目"


@case("标签拖出成新窗口，再拖回合并")
def t_tear_off(app: Postil):
    wins = app.windows(2)
    st = app.debug_state(next(iter(wins.values())))
    src_label = [w["label"] for w in st["windows"] if len(w["tabs"]) >= 3][0]
    src = wins[src_label]
    b = [w for w in st["windows"] if w["label"] == src_label][0]["bounds"]
    tab = [t for t in Postil.snapshot(src)["tabs"] if t["path"].endswith("data.json")][0]
    n0 = len(Postil.snapshot(src)["tabs"])
    closed0 = st["closed"]
    # 落点：所有 Postil 窗口右侧很远的地方
    far_x = max(w["bounds"]["x"] + w["bounds"]["w"] for w in st["windows"] if w["bounds"]) + 400
    r = src.evaluate("([id, x, y]) => window.__postil.detach(id, x, y)", [tab["id"], far_x, b["y"] + 80])
    assert r["action"] == "moved", (r, (far_x, b["y"] + 80), src.evaluate("() => document.getElementById('toast').textContent"), st["windows"])
    wins = app.windows(3)
    new_page = wins[r["target"]]
    Postil.wait_loaded(new_page, "data.json")
    assert len(Postil.snapshot(src)["tabs"]) == n0 - 1
    # 拖回：落点取源窗口里没被其他 Postil 窗口盖住的位置（窗口层叠错开，源窗口在最下层）
    st = app.debug_state(src)
    sb = [w for w in st["windows"] if w["label"] == src_label][0]["bounds"]
    others = [w["bounds"] for w in st["windows"] if w["label"] != src_label and w["bounds"]]
    inside = lambda r, x, y: r["x"] <= x < r["x"] + r["w"] and r["y"] <= y < r["y"] + r["h"]
    pt = next((x, y) for y in range(sb["y"] + 8, sb["y"] + sb["h"], 12) for x in range(sb["x"] + 16, sb["x"] + sb["w"], 24)
              if not any(inside(o, x, y) for o in others))
    nid = Postil.snapshot(new_page)["tabs"][0]["id"]
    r2 = new_page.evaluate("([id, x, y]) => window.__postil.detach(id, x, y)", [nid, *pt])
    assert r2["action"] == "moved" and r2["target"] == src_label, (r2, pt, sb)
    target = r2["target"]
    wait_for(lambda: len(app.windows()) == 2, what="空窗口关闭")
    tp = app.windows()[target]
    assert any(t["path"].endswith("data.json") for t in Postil.snapshot(tp)["tabs"])
    # 因合并而关闭的窗口不进“最近关闭”
    st = app.debug_state(tp)
    assert st["closed"] == closed0, (st["closed"], closed0)
    return f"合并到 {target}"


@case("关闭窗口后 Ctrl+Shift+T 重新打开整个窗口")
def t_reopen_window(app: Postil):
    wins = app.windows(2)
    st = app.debug_state(next(iter(wins.values())))
    victim = min(st["windows"], key=lambda w: len(w["tabs"]))
    keep = [w for w in st["windows"] if w["label"] != victim["label"]][0]
    vtabs = [t["path"] for t in victim["tabs"]]
    wins[victim["label"]].evaluate("() => window.__TAURI__.core.invoke('close_window', { merged: false })")
    wait_for(lambda: len(app.windows()) == 1, what="窗口关闭")
    kp = app.windows()[keep["label"]]
    kp.keyboard.press("Control+Shift+T")
    wins = app.windows(2)
    other = [p for l, p in wins.items() if l != keep["label"]][0]
    wait_for(lambda: [t["path"] for t in Postil.snapshot(other)["tabs"]] == vtabs, what="窗口和标签恢复")


@case("强制结束进程后重启：恢复所有窗口、标签和阅读位置")
def t_crash_restore(app: Postil):
    wins = app.windows(2)
    # 在每个窗口的当前标签滚到不同位置
    # 每个窗口都切到一份长文档，滚到不同位置
    for i, (l, p) in enumerate(wins.items()):
        long = next(t for t in Postil.snapshot(p)["tabs"] if (t["path"] or "").endswith(("功能演示.md", "other.md")))
        p.evaluate("(id) => window.__postil.mgr.activate(id)", long["id"])
        Postil.wait_loaded(p, Path(long["path"]).name)
        p.evaluate("(n) => window.__postil.mgr.active().view.scrollToLine(n)", 30 + i * 25)
    time.sleep(1.5)  # 等滚动上报（300ms）和写盘（400ms）
    before = {}
    for l, p in wins.items():
        snap = Postil.snapshot(p)
        a = Postil.active(p)
        before[l] = ([t["path"] for t in snap["tabs"]], snap["active"], a["line"], a["mode"])
    app.kill()
    sess = app.read_json("session.json")
    assert len(sess["windows"]) == 2, len(sess["windows"])
    app.launch()
    wins2 = app.windows(2, timeout=20)
    after = {}
    for l, p in wins2.items():
        if (Postil.active(p) or {}).get("path"):
            Postil.wait_loaded(p)
        time.sleep(0.8)
        snap = Postil.snapshot(p)
        a = Postil.active(p)
        after[l] = ([t["path"] for t in snap["tabs"]], snap["active"], a["line"], a["mode"])
    b = sorted(before.values(), key=lambda x: x[0])
    c = sorted(after.values(), key=lambda x: x[0])
    for x, y in zip(b, c):
        assert x[0] == y[0] and x[1] == y[1] and x[3] == y[3], (x, y)
        assert x[2] > 20 and abs(x[2] - y[2]) < 1.5, ("阅读位置", x[2], y[2])
    return "；".join(f"{len(x[0])} 个标签，第 {x[2]:.1f} 行" for x in c)


@case("关闭最后一个窗口：进程退出，下次启动恢复")
def t_quit_restore(app: Postil):
    wins = app.windows(2)
    labels = list(wins)
    wins[labels[0]].evaluate("() => window.__TAURI__.core.invoke('close_window', { merged: false })")
    wait_for(lambda: len(app.windows()) == 1, what="关闭第一个窗口")
    last = app.windows()[labels[1]]
    tabs = [t["path"] for t in Postil.snapshot(last)["tabs"]]
    app.disconnect()
    last = None
    # 用 CDP 再连一次去关最后一个窗口
    app.connect()
    p = next(iter(app.windows().values()))
    try:
        p.evaluate("() => window.__TAURI__.core.invoke('close_window', { merged: false })")
    except Exception:  # noqa: BLE001
        pass
    wait_for(lambda: app.proc.poll() is not None, timeout=10, what="进程退出")
    app.disconnect()
    sess = app.read_json("session.json")
    assert len(sess["windows"]) == 1 and [t["path"] for t in sess["windows"][0]["tabs"]] == tabs, sess["windows"]
    assert sess["closed"] and sess["closed"][-1]["kind"] == "window"
    app.launch()
    wins = app.windows(1, timeout=20)
    p = next(iter(wins.values()))
    assert [t["path"] for t in Postil.snapshot(p)["tabs"]] == tabs


@case("最大化的窗口恢复后仍是最大化")
def t_maximized_restore(app: Postil):
    app.kill()
    sess = app.read_json("session.json")
    sess["windows"][-1]["maximized"] = True
    (app.data_dir / "session.json").write_text(json.dumps(sess, ensure_ascii=False), encoding="utf-8")
    app.launch()
    p = next(iter(app.windows(1, timeout=20).values()))
    st = wait_for(lambda: (lambda s: s if s["windows"][0]["maximized"] else None)(app.debug_state(p)), what="最大化")
    return f"保留的普通尺寸 {st['windows'][0]['bounds']}"


@case("进程空闲时：日志里没有前端错误")
def t_no_errors(app: Postil):
    log = app.log_text()
    bad = [l for l in log.splitlines() if "[js-error]" in l or "[error]" in l]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-"))
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        t_cli(app)
        t_assoc(app)
        t_cold(app)
        if not app.alive():
            raise SystemExit("应用没有启动")
        t_single_instance(app)
        t_kinds(app)
        t_dedupe_line(app)
        t_encoding(app)
        t_missing(app)
        t_mode_position(app)
        t_zoom(app)
        t_no_reload(app)
        t_links(app)
        t_reorder(app)
        t_pointer_reorder(app)
        t_new_window(app)
        t_tear_off(app)
        t_reopen_window(app)
        t_crash_restore(app)
        t_quit_restore(app)
        t_maximized_restore(app)
        t_no_errors(app)
    finally:
        app.kill()
        delete_tree(winreg.HKEY_CURRENT_USER, app.env()["POSTIL_ASSOC_ROOT"])
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    print("指标：" + json.dumps(METRICS, ensure_ascii=False))
    (work / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
