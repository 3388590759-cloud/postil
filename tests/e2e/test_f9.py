"""F9 侧栏四面板与工作区端到端测试：最近打开与最近被修改、图标切换面板、文件夹树（当前文档所在文件夹 / 工作区、
按需展开、打开文件、新增与修改标记、右键菜单、键盘、设置与关闭工作区、范围切换、定位当前文件）、
展开着的文件夹的监视（系统监视与网络盘轮询、侧栏收起后注销）、打开文件夹的窗口、窄侧栏与浮层、大文件夹、重启恢复。

用法：
  python -X utf8 tests/e2e/test_f9.py [--exe host/target/release/postil.exe] [--work <临时目录>]

和其他端到端测试一样：不注入全局输入（页面内操作走 CDP），窗口不抢前台，进程按 PID 结束。
测试文件夹在 --work 目录下现生成，不进 tests/samples；“在资源管理器中显示”和剪贴板换成页面里的记录，不打开资源管理器、不碰剪贴板。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import shutil
import sys
import tempfile
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}
WORK = Path(tempfile.gettempdir())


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


class App(Postil):
    """netws 下的文件夹按网络盘走轮询（F9 的文件夹树和 F6 共用这个测试开关）"""

    def env(self) -> dict:
        e = super().env()
        e["POSTIL_POLL_DIR"] = str(WORK / "netws")
        return e


# ---------------------------------------------------------------------------
# 测试文件夹
def write(p: Path, text: str):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def prepare():
    ws = WORK / "ws"
    shutil.rmtree(ws, ignore_errors=True)
    for f, t in {
        "README.md": "# 工作区说明\n\n正文\n",
        "docs/方案.md": "# 方案\n\n## 背景\n\n正文\n\n## 设计\n\n正文\n",
        "docs/第2章.md": "# 第2章\n",
        "docs/第10章.md": "# 第10章\n",
        "docs/data.json": "{}\n",
        "docs/img.png": "不是受支持的文件",
        "docs/.hidden.md": "# 隐藏\n",
        "docs/sub/deep.md": "# 深处\n",
        "notes/草稿.md": "# 草稿\n",
        "node_modules/pkg/readme.md": "# 依赖\n",
        ".git/HEAD.md": "x\n",
    }.items():
        write(ws / f, t)
    write(WORK / "outside" / "外部.md", "# 外部文档\n")
    shutil.rmtree(WORK / "ws2", ignore_errors=True)
    write(WORK / "ws2" / "a.md", "# A\n")
    write(WORK / "ws2" / "b.md", "# B\n")
    shutil.rmtree(WORK / "netws", ignore_errors=True)
    write(WORK / "netws" / "net.md", "# 网络盘\n")
    write(WORK / "pre-existing.md", "created before launch")
    return ws


# ---------------------------------------------------------------------------
# 工具
def norm(p) -> str:
    return str(p or "").replace("/", "\\").rstrip("\\").lower()


def ft(page):
    return page.evaluate("() => window.__postil.fileTree()")


def names(page):
    return [r["name"] for r in ft(page)["rows"]]


def row(page, name):
    for r in ft(page)["rows"]:
        if r["name"] == name:
            return r
    return None


def side(page):
    return page.evaluate("() => window.__postil.sidebar()")


FIND_ROW = "(n) => { const r = [...document.querySelectorAll('#sidebar .ft-row')].find(x => x.querySelector('.ft-name').textContent === n); if (!r) throw new Error('没有这一行：' + n); return r; }"


def click_row(page, name):
    page.evaluate(f"(n) => ({FIND_ROW})(n).click()", name)


def ctx_row(page, name):
    """在这一行上右键（页面内派发 contextmenu），返回菜单项"""
    page.evaluate(f"""(n) => {{
      const r = ({FIND_ROW})(n);
      const b = r.getBoundingClientRect();
      r.dispatchEvent(new MouseEvent('contextmenu', {{ bubbles: true, cancelable: true, clientX: b.left + 30, clientY: b.top + 5 }}));
    }}""", name)
    return menu_items(page)


def menu_items(page):
    return page.evaluate("""() => document.querySelector('#menu').hidden ? null :
      [...document.querySelectorAll('#menu .menu-item')].map(x => ({ label: x.querySelector('.menu-text').textContent, disabled: x.classList.contains('disabled') }))""")


def menu_click(page, label):
    page.evaluate("""(l) => {
      const it = [...document.querySelectorAll('#menu .menu-item')].find(x => x.querySelector('.menu-text').textContent === l);
      if (!it) throw new Error('菜单里没有：' + l);
      it.click();
    }""", label)


def root_menu(page):
    page.evaluate("() => document.querySelector('#sidebar .ft-more').click()")
    return menu_items(page)


def win_state(app, page):
    lab = page.evaluate("() => window.__postil.label")
    return next(w for w in app.debug_state(page)["windows"] if w["label"] == lab)


def tree_counts(app, page):
    return app.debug_state(page)["tree"]


def activate(page, path):
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", str(path))
    return Postil.wait_loaded(page, Path(path).name)


def open_here(page, path):
    page.evaluate("(p) => window.__TAURI__.core.invoke('open_paths', { items: [{ path: p }], newWindow: false })", str(path))
    return Postil.wait_loaded(page, Path(path).name)


def main_page(app):
    return next(iter(app.windows(1).values()))


# ---------------------------------------------------------------------------
@case("F9-01 侧栏顶部四个图标面板，切到文件面板后按窗口记住")
def t_panels(app: Postil, ws: Path):
    page = main_page(app)
    Postil.wait_loaded(page, "方案.md")
    page.evaluate("() => window.__postil.toggleSidebar(true)")
    tabs = page.evaluate("() => [...document.querySelectorAll('#sidebar .side-tab')].map(b => ({ p: b.dataset.panel, svg: !!b.querySelector('svg'), title: b.title, label: b.querySelector('.side-tab-label').textContent }))")
    assert [t["p"] for t in tabs] == ["toc", "files", "comments", "recent"], tabs
    assert all(t["svg"] and t["title"] for t in tabs), tabs
    assert [t["label"] for t in tabs] == ["目录", "文件", "批注", "最近"], tabs
    assert side(page)["panel"] == "toc"
    page.click("#sidebar .side-tab[data-panel=files]")
    wait_for(lambda: side(page)["panel"] == "files" and ft(page)["active"], what="切到文件面板")
    vis = page.evaluate("() => Object.fromEntries([...document.querySelectorAll('#sidebar .side-head [data-act]')].map(b => [b.dataset.act, !b.hidden]))")
    assert vis == {"expand": False, "collapse": False, "locate": True, "ft-collapse": True, "close": True}, vis
    # 当前面板的标签带字，其余只有图标
    shown = page.evaluate("() => [...document.querySelectorAll('#sidebar .side-tab')].map(b => getComputedStyle(b.querySelector('.side-tab-label')).display !== 'none')")
    assert shown == [False, True, False, False], shown
    wait_for(lambda: (win_state(app, page).get("side") or {}).get("panel") == "files", what="会话里记下文件面板")
    return "目录 / 文件 / 批注 / 最近"


def recent_paths(page, group):
    return page.locator(f".recent-section[data-group={group}] button").evaluate_all(
        "rows => rows.map(row => row.dataset.path)")


@case("F9-03 最近文件实时分组：旧记录、后台 AI 新建、未打开的文件被改写、忽略规则、排序、键盘打开与删除")
def t_recent_groups(app, ws):
    root = WORK / "recent-project"
    main = root / "正文.md"
    old = root / "sub" / "数据.csv"
    fresh = root / "AI 新稿.md"
    legacy = WORK / "旧版记录.md"
    for p in [main, old, legacy]:
        write(p, "既有内容")
    write(root / ".gitignore", "*.ignored.md\n")
    app.disconnect()
    isolated = Postil(app.exe, WORK / "recent-data")
    try:
        (isolated.data_dir / "file-state.json").write_text(json.dumps({
            "version": 1, "files": [{"path": str(legacy), "at": 12345}]
        }), encoding="utf-8")
        isolated.launch(str(root), str(main))
        page = main_page(isolated)
        Postil.wait_loaded(page, main.name)
        page.evaluate("()=>__postil.setSettings({follow:{newFile:'recent'}})")
        page.click("#sidebar [data-panel=recent]")
        wait_for(lambda: recent_paths(page, "opened") == [str(main), str(legacy)])
        wait_for(lambda: any(json.loads(p.read_text(encoding="utf-8"))["path"] == str(old)
                             for p in (isolated.data_dir / "snapshots").glob("*.json")))
        assert recent_paths(page, "modified") == [], "首次建立监视基准不应算作修改"
        write(root / "不可见.ignored.md", "忽略")
        write(fresh, "新的文档")
        wait_for(lambda: recent_paths(page, "modified") == [str(fresh)])
        assert str(fresh) not in recent_paths(page, "opened")
        write(old, "AI 修改了已有的数据文件")
        wait_for(lambda: recent_paths(page, "modified") == [str(old), str(fresh)])
        row = page.locator(".recent-section[data-group=modified] button").first
        row.focus()
        page.keyboard.press("Enter")
        Postil.wait_loaded(page, old.name)
        wait_for(lambda: recent_paths(page, "opened")[0] == str(old))
        page.locator(".recent-section[data-group=modified] button").first.click()
        assert len(Postil.snapshot(page)["tabs"]) == 2
        fresh.unlink()
        wait_for(lambda: recent_paths(page, "modified") == [str(old)])
        # 更新另一窗口的打开记录；两个窗口分别保存不同面板与宽度。
        old_label = page.evaluate("()=>__postil.label")
        isolated.send("--new-window", str(legacy))
        second = next(p for label, p in isolated.windows(2).items() if label != old_label)
        Postil.wait_loaded(second, legacy.name)
        second.click("#sidebar [data-panel=comments]")
        wait_for(lambda: recent_paths(page, "opened")[0] == str(legacy))
        grip = page.locator(".side-resizer").bounding_box()
        page.mouse.move(grip["x"] + 2, grip["y"] + 20)
        page.mouse.down()
        page.mouse.move(grip["x"] + 72, grip["y"] + 20)
        page.mouse.up()
        width = side(page)["width"]
        assert width != side(second)["width"]
        def persisted():
            windows = (isolated.read_json("session.json") or {}).get("windows", [])
            return sorted((w["side"]["panel"], w["side"]["width"]) for w in windows) == [
                ("comments", side(second)["width"]), ("recent", width)]
        wait_for(persisted)
        isolated.kill()
        isolated.launch()
        restored = list(isolated.windows(2).values())
        recent = next(p for p in restored if side(p)["panel"] == "recent")
        assert side(recent)["width"] == width and any(side(p)["panel"] == "comments" for p in restored)
        wait_for(lambda: recent_paths(recent, "modified") == [str(old)])
        assert str(legacy) in recent_paths(recent, "opened")
    finally:
        isolated.kill()
        app.connect()


@case("F9-02 没有工作区时显示当前文档所在文件夹：只列子文件夹和受支持的文件（跳过隐藏、node_modules、不支持的类型），自然顺序，当前文件高亮")
def t_file_root(app: Postil, ws: Path):
    page = main_page(app)
    st = wait_for(lambda: (lambda s: s if s["rows"] else None)(ft(page)), what="列出")
    assert st["root"]["kind"] == "file" and norm(st["root"]["path"]) == norm(ws / "docs"), st["root"]
    assert names(page) == ["sub", "data.json", "方案.md", "第2章.md", "第10章.md"], names(page)
    cur = [r["name"] for r in st["rows"] if r["current"]]
    assert cur == ["方案.md"], cur
    assert not st["scopeSwitch"] and st["marks"] == 0, st
    head = page.evaluate("() => ({ name: document.querySelector('#sidebar .ft-root-name').textContent, chip: document.querySelector('#sidebar .ft-chip').textContent })")
    assert head == {"name": "docs", "chip": "所在文件夹"}, head
    t = wait_for(lambda: (lambda c: c if c and c["roots"] == 1 else None)(tree_counts(app, page)), what="Rust 监视根")
    return f"监视：{t}"


@case("F9-02 按需展开、点文件在本窗口打开并跟随高亮；已打开的切过去；新标签页上没有工作区时显示引导")
def t_expand_open(app: Postil, ws: Path):
    page = main_page(app)
    click_row(page, "sub")
    wait_for(lambda: (row(page, "deep.md") or {}).get("depth") == 1, what="展开 sub")
    assert row(page, "sub")["open"] is True
    click_row(page, "deep.md")
    Postil.wait_loaded(page, "deep.md")
    wait_for(lambda: (row(page, "deep.md") or {}).get("current"), what="高亮 deep.md")
    n = len(Postil.snapshot(page)["tabs"])
    assert n == 2, Postil.snapshot(page)
    click_row(page, "方案.md")
    Postil.wait_loaded(page, "方案.md")
    assert len(Postil.snapshot(page)["tabs"]) == 2
    wait_for(lambda: (row(page, "方案.md") or {}).get("current"), what="高亮方案.md")
    # 新标签页：没有工作区也没有当前文档，显示引导
    page.evaluate("() => window.__postil.run('newTab')")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('#sidebar .ft-empty [data-act=open-folder]')"), what="空状态")
    assert ft(page)["root"] is None
    page.evaluate("() => window.__postil.run('closeTab')")
    Postil.wait_loaded(page)
    wait_for(lambda: ft(page)["rows"], what="回到树")
    return "展开、打开、切换"


@case("F9-02 根的菜单“把上一级文件夹设为工作区”：根换成工作区，Rust 记下并写进会话，当前文件自动展开到并高亮")
def t_set_workspace(app: Postil, ws: Path):
    page = main_page(app)
    activate(page, ws / "docs" / "方案.md")
    items = root_menu(page)
    labels = [i["label"] for i in items]
    assert labels[:2] == ["设为工作区", "把上一级文件夹设为工作区"] and "关闭工作区" not in labels, labels
    menu_click(page, "把上一级文件夹设为工作区")
    st = wait_for(lambda: (lambda s: s if s["root"] and s["root"]["kind"] == "workspace" and s["rows"] else None)(ft(page)), what="工作区")
    assert norm(st["root"]["path"]) == norm(ws), st["root"]
    assert norm(page.evaluate("() => window.__postil.mgr.workspace")) == norm(ws)
    assert norm(win_state(app, page)["workspace"]) == norm(ws)
    got = [(r["name"], r["depth"]) for r in st["rows"]]
    assert got == [("docs", 0), ("sub", 1), ("deep.md", 2), ("data.json", 1), ("方案.md", 1), ("第2章.md", 1), ("第10章.md", 1),
                   ("notes", 0), ("README.md", 0)], got
    assert [r["name"] for r in st["rows"] if r["current"]] == ["方案.md"]
    chip = page.evaluate("() => document.querySelector('#sidebar .ft-chip').textContent")
    assert chip == "工作区", chip
    wait_for(lambda: norm(((app.read_json("session.json") or {}).get("windows") or [{}])[0].get("workspace")) == norm(ws), timeout=5, what="会话写入工作区")
    return "工作区 = ws"


@case("F9-02 新增或修改的文件有标记：AI 新建标“新”、修改标“改”、折叠的文件夹里有变化显示圆点，文件标签有圆点；打开后清除；正看着的不标")
def t_marks(app: Postil, ws: Path):
    page = main_page(app)
    activate(page, ws / "docs" / "方案.md")
    time.sleep(0.3)
    t0 = time.perf_counter()
    write(ws / "docs" / "新报告.md", "# 新报告\n")
    write(ws / "README.md", "# 工作区说明\n\n改了一句\n")
    write(ws / "notes" / "AI写的.md", "# AI 写的\n")
    wait_for(lambda: (lambda m: m if m.get("新报告.md") == "new" and m.get("README.md") == "mod" and m.get("notes") == "inner" else None)(
        {r["name"]: r["mark"] for r in ft(page)["rows"]}), timeout=6, what="三处标记")
    ms = round((time.perf_counter() - t0) * 1000)
    METRICS["mark_ms"] = ms
    assert page.evaluate("() => document.querySelector('#sidebar .side-tab[data-panel=files]').classList.contains('has-dot')")
    assert ft(page)["marks"] == 3, ft(page)["marks"]
    # 打开 README：标记清除
    click_row(page, "README.md")
    Postil.wait_loaded(page, "README.md")
    wait_for(lambda: (row(page, "README.md") or {}).get("mark") == "", what="打开后清除")
    # 展开 notes：圆点变成里面那个文件的“新”
    click_row(page, "notes")
    wait_for(lambda: (row(page, "AI写的.md") or {}).get("mark") == "new" and row(page, "notes")["mark"] == "", what="展开 notes")
    # 正看着的文件被 AI 改了：不标（F6 自动重载，用户看得到）
    write(ws / "README.md", "# 工作区说明\n\n又改了一句\n")
    wait_for(lambda: "又改了" in page.evaluate("() => document.querySelector('.doc.active .content').textContent"), what="自动重载")
    time.sleep(0.8)
    assert row(page, "README.md")["mark"] == "", row(page, "README.md")
    # 后台标签的文件被 AI 改了：标“改”，切过去后清除
    write(ws / "docs" / "方案.md", "# 方案\n\n## 背景\n\nAI 补充了背景\n\n## 设计\n\n正文\n")
    wait_for(lambda: (row(page, "方案.md") or {}).get("mark") == "mod", what="后台标签标“改”")
    activate(page, ws / "docs" / "方案.md")
    wait_for(lambda: (row(page, "方案.md") or {}).get("mark") == "", what="切过去后清除")
    return f"写入到标出 {ms}ms"


@case("F9-02 本窗口保存的版本不算外部修改：停止输入后自动保存、保存时已切到别的标签，也不标“改”")
def t_own_save(app: Postil, ws: Path):
    page = main_page(app)
    doc = ws / "docs" / "第2章.md"
    open_here(page, doc)
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay' } })")
    try:
        page.evaluate("() => window.__postil.setMode('source')")
        wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="编辑器")
        page.evaluate("() => { const ed = window.__postil.mgr.active().view.editor; ed.setCursor(0, 99); ed.replaceSelection('（自己改的）', 'input.type'); }")
        assert page.evaluate("() => window.__postil.active().dirty")
        # 马上切走：1 秒后在后台自动保存
        activate(page, ws / "README.md")
        wait_for(lambda: "自己改的" in doc.read_text(encoding="utf-8"), timeout=6, what="自动保存")
        time.sleep(1.2)
        r = row(page, "第2章.md")
        assert r and r["mark"] == "", r
        assert page.evaluate("""async p => (await __TAURI__.core.invoke('recent_files',
            {group:'modified',limit:50})).some(f=>f.path===p)""", str(doc)), "后台保存也记入最近被修改"
    finally:
        page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'off' } })")
    # 关掉这个标签，不留未保存
    page.evaluate("(p) => { const t = window.__postil.mgr.byPath(p); return window.__postil.close(t.id); }", str(doc))
    return "后台自动保存不标"


@case("F9-02 全部标为已看：清除全部标记和标签上的圆点；之后的新文件照常标出")
def t_clear_marks(app: Postil, ws: Path):
    page = main_page(app)
    write(ws / "docs" / "sub" / "又一个.md", "# 又一个\n")
    wait_for(lambda: (row(page, "又一个.md") or {}).get("mark") == "new", what="新文件")
    n = ft(page)["marks"]
    assert n >= 2, n
    items = root_menu(page)
    lab = next(i["label"] for i in items if i["label"].startswith("全部标为已看"))
    assert lab == f"全部标为已看（{n}）", lab
    menu_click(page, lab)
    wait_for(lambda: ft(page)["marks"] == 0, what="清除")
    assert not page.evaluate("() => document.querySelector('#sidebar .side-tab[data-panel=files]').classList.contains('has-dot')")
    assert all(r["mark"] == "" for r in ft(page)["rows"]), ft(page)["rows"]
    time.sleep(0.2)
    write(ws / "docs" / "sub" / "再一个.md", "# 再一个\n")
    wait_for(lambda: (row(page, "再一个.md") or {}).get("mark") == "new", what="之后的新文件")
    return f"清除了 {n} 处"


@case("F9-02 当前文档不在工作区里：可以在工作区和它所在的文件夹之间切换；“定位当前文件”切过去并选中")
def t_scope(app: Postil, ws: Path):
    page = main_page(app)
    out = WORK / "outside" / "外部.md"
    open_here(page, out)
    st = wait_for(lambda: (lambda s: s if s["scopeSwitch"] else None)(ft(page)), what="范围切换")
    assert st["root"]["kind"] == "workspace" and not any(r["current"] for r in st["rows"]), st["root"]
    page.click("#sidebar .ft-scope [data-scope=file]")
    st = wait_for(lambda: (lambda s: s if s["root"]["kind"] == "file" and s["rows"] else None)(ft(page)), what="切到所在文件夹")
    assert norm(st["root"]["path"]) == norm(out.parent) and [r["name"] for r in st["rows"] if r["current"]] == ["外部.md"], st
    page.click("#sidebar .ft-scope [data-scope=workspace]")
    wait_for(lambda: ft(page)["root"]["kind"] == "workspace", what="回到工作区")
    page.click("#sidebar .side-head [data-act=locate]")
    # 换根可以先画出当前文件。定位还要异步展开目录，并将选中项设置为目标路径。
    def located():
        st = ft(page)
        return (st["root"]["kind"] == "file" and any(r["current"] for r in st["rows"])
                and norm(st["sel"]) == norm(out))
    wait_for(located, what="定位并选中当前文件")
    # 回到工作区里的文档：范围切换消失，根回到工作区
    page.evaluate("() => window.__postil.run('closeTab')")
    Postil.wait_loaded(page)
    page.click("#sidebar .ft-scope [data-scope=workspace]") if ft(page)["scopeSwitch"] else None
    activate(page, ws / "docs" / "方案.md")
    wait_for(lambda: (lambda s: s["root"]["kind"] == "workspace" and not s["scopeSwitch"])(ft(page)), what="回到工作区")
    return "工作区 ⇄ 所在文件夹"


@case("F9-02 右键菜单：复制路径、复制相对路径（/ 分隔）、在资源管理器中显示、在新窗口中打开、文件夹设为工作区；Esc 关闭")
def t_context_menu(app: Postil, ws: Path):
    page = main_page(app)
    page.evaluate("""() => {
      window.__clip = null; window.__revealed = null;
      window.__postil.useTextClipboard({ writeText: async (t) => { window.__clip = t; } });
      window.__postil.useReveal((p) => { window.__revealed = p; });
    }""")
    deep = ws / "docs" / "sub" / "deep.md"
    try:
        items = ctx_row(page, "deep.md")
        labels = [i["label"] for i in items]
        assert labels == ["打开", "在新窗口中打开", "把所在文件夹设为工作区", "在资源管理器中显示", "复制路径", "复制相对路径"], labels
        menu_click(page, "复制相对路径")
        wait_for(lambda: page.evaluate("() => window.__clip") == "docs/sub/deep.md", what="相对路径")
        ctx_row(page, "deep.md")
        menu_click(page, "复制路径")
        wait_for(lambda: norm(page.evaluate("() => window.__clip")) == norm(deep), what="路径")
        ctx_row(page, "deep.md")
        menu_click(page, "在资源管理器中显示")
        wait_for(lambda: norm(page.evaluate("() => window.__revealed")) == norm(deep), what="资源管理器")
        items = ctx_row(page, "sub")
        labels = [i["label"] for i in items]
        assert labels[:2] == ["折叠", "设为工作区"] and not items[1]["disabled"], items
        page.keyboard.press("Escape")
        wait_for(lambda: menu_items(page) is None, what="Esc 关闭菜单")
        ctx_row(page, "deep.md")
        menu_click(page, "在新窗口中打开")
        wins = app.windows(2, timeout=20)
        l1 = page.evaluate("() => window.__postil.label")
        p2 = next(p for l, p in wins.items() if l != l1)
        Postil.wait_loaded(p2, "deep.md")
        p2.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window', { merged: false }), 0); }")
        app.windows(1, timeout=10)
    finally:
        page.evaluate("() => { window.__postil.useTextClipboard(null); window.__postil.useReveal(null); }")
    return "6 项"


@case("F9-02 键盘：Home/End、↑↓ 移动，→ 展开或进入，← 折叠或回到上级，Enter 打开")
def t_keyboard(app: Postil, ws: Path):
    page = main_page(app)
    page.click("#sidebar .side-head [data-act=ft-collapse]")
    wait_for(lambda: names(page) == ["docs", "notes", "README.md"], what="全部折叠")
    page.evaluate("() => document.querySelector('#sidebar .ft-list').focus()")
    sel = lambda: Path(ft(page)["sel"] or "").name  # noqa: E731
    page.keyboard.press("Home")
    assert sel() == "docs", sel()
    page.keyboard.press("ArrowRight")
    wait_for(lambda: (row(page, "docs") or {}).get("open"), what="→ 展开")
    page.keyboard.press("ArrowRight")
    assert sel() == "sub", sel()
    page.keyboard.press("ArrowDown")
    assert sel() == "data.json", sel()
    page.keyboard.press("ArrowLeft")
    assert sel() == "docs", sel()
    page.keyboard.press("ArrowLeft")
    wait_for(lambda: not row(page, "docs")["open"], what="← 折叠")
    page.keyboard.press("End")
    assert sel() == "readme.md", sel()
    page.keyboard.press("ArrowUp")
    assert sel() == "notes", sel()
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    Postil.wait_loaded(page, "README.md")
    return "键盘导航"


@case("F9-02 监视只跟着显示的树：侧栏收起后 Rust 注销，切到别的面板仍监视（标签圆点跟着更新），再显示时重新列出并展开到当前文件")
def t_watch_scope(app: Postil, ws: Path):
    page = main_page(app)
    c = wait_for(lambda: (lambda c: c if c["roots"] == 1 and c["dirs"] >= 1 else None)(tree_counts(app, page)), what="监视中")
    page.evaluate("() => window.__postil.toggleSidebar(false)")
    wait_for(lambda: tree_counts(app, page) == {"roots": 0, "dirs": 0, "polled": 0}, what="收起后注销")
    # 收起期间 AI 新建的文件：再显示时重新列出并标出；收起期间切到的文档：再显示时展开到它
    write(ws / "AI收起时写的.md", "# x\n")
    assert not (row(page, "docs") or {}).get("open")
    activate(page, ws / "docs" / "sub" / "deep.md")
    page.evaluate("() => window.__postil.toggleSidebar(true)")
    wait_for(lambda: (row(page, "AI收起时写的.md") or {}).get("mark") == "new", what="重新显示后列出")
    wait_for(lambda: (row(page, "deep.md") or {}).get("current"), what="展开到收起期间切到的文档")
    page.click("#sidebar .side-tab[data-panel=toc]")
    wait_for(lambda: side(page)["panel"] == "toc", what="切到目录")
    assert tree_counts(app, page)["roots"] == 1
    write(ws / "切到目录时写的.md", "# y\n")
    wait_for(lambda: page.evaluate("() => document.querySelector('#sidebar .side-tab[data-panel=files]').classList.contains('has-dot')"), what="标签圆点")
    page.click("#sidebar .side-tab[data-panel=files]")
    wait_for(lambda: (row(page, "切到目录时写的.md") or {}).get("mark") == "new", what="切回文件面板")
    return f"监视 {c}"


@case("F9-02 网络盘（测试开关模拟）：文件夹改为轮询，新文件照样标出；设回工作区后不再轮询")
def t_poll(app: Postil, ws: Path):
    page = main_page(app)
    net = WORK / "netws"
    ws_set = page.evaluate("(p) => window.__postil.setWorkspace(p)", str(net))
    assert norm(ws_set) == norm(net), ws_set
    wait_for(lambda: names(page) == ["net.md"], what="列出网络盘工作区")
    c = wait_for(lambda: (lambda c: c if c["polled"] >= 1 and c["roots"] == 0 else None)(tree_counts(app, page)), what="轮询")
    t0 = time.perf_counter()
    write(net / "轮询发现.md", "# 轮询\n")
    wait_for(lambda: (row(page, "轮询发现.md") or {}).get("mark") == "new", timeout=8, what="轮询发现新文件")
    METRICS["poll_mark_ms"] = round((time.perf_counter() - t0) * 1000)
    page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
    wait_for(lambda: (lambda c: c["polled"] == 0 and c["roots"] == 1)(tree_counts(app, page)), what="恢复系统监视")
    return f"轮询 {c}，发现用时 {METRICS['poll_mark_ms']}ms"


@case("F9-02 关闭工作区（根的菜单、主菜单）：根回到当前文档所在文件夹，Rust 清掉工作区")
def t_close_workspace(app: Postil, ws: Path):
    page = main_page(app)
    activate(page, ws / "docs" / "方案.md")
    labels = [i["label"] for i in root_menu(page)]
    assert labels[0] == "关闭工作区", labels
    menu_click(page, "关闭工作区")
    st = wait_for(lambda: (lambda s: s if s["root"] and s["root"]["kind"] == "file" else None)(ft(page)), what="回到所在文件夹")
    assert norm(st["root"]["path"]) == norm(ws / "docs")
    assert page.evaluate("() => window.__postil.mgr.workspace") is None and win_state(app, page)["workspace"] is None
    # 主菜单：没有工作区时“关闭工作区”不可用；设回后可用
    page.click("#menu-btn")
    it = next(i for i in menu_items(page) if i["label"] == "关闭工作区")
    assert it["disabled"], it
    page.keyboard.press("Escape")
    page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
    wait_for(lambda: ft(page)["root"]["kind"] == "workspace", what="设回工作区")
    page.click("#menu-btn")
    it = next(i for i in menu_items(page) if i["label"] == "关闭工作区")
    assert not it["disabled"], it
    page.keyboard.press("Escape")
    return "关闭、设回"


@case("F9-02 打开文件夹：命令行打开的新窗口直接显示文件面板，点文件就在这个窗口打开；拖文件夹进已有窗口时切到文件面板")
def t_open_folder(app: Postil, ws: Path):
    page = main_page(app)
    ws2 = WORK / "ws2"
    app.send("--new-window", str(ws2))
    wins = app.windows(2, timeout=20)
    l1 = page.evaluate("() => window.__postil.label")
    p2 = next(p for l, p in wins.items() if l != l1)
    wait_for(lambda: side(p2)["panel"] == "files" and side(p2)["visible"] and names(p2) == ["a.md", "b.md"], what="新窗口的文件面板")
    st = ft(p2)
    assert st["root"]["kind"] == "workspace" and norm(st["root"]["path"]) == norm(ws2), st["root"]
    assert p2.evaluate("() => window.__postil.mgr.active()") is None
    click_row(p2, "a.md")
    Postil.wait_loaded(p2, "a.md")
    assert len(Postil.snapshot(p2)["tabs"]) == 1
    wait_for(lambda: (row(p2, "a.md") or {}).get("current"), what="高亮 a.md")
    p2.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window', { merged: false }), 0); }")
    app.windows(1, timeout=10)
    # 已有窗口：先切到目录面板，再“拖进”文件夹（和拖放走同一条 open_paths）
    page.click("#sidebar .side-tab[data-panel=toc]")
    wait_for(lambda: side(page)["panel"] == "toc", what="目录面板")
    page.evaluate("(p) => window.__TAURI__.core.invoke('open_paths', { items: [{ path: p }], newWindow: false })", str(ws2))
    wait_for(lambda: side(page)["panel"] == "files" and norm(ft(page)["root"]["path"]) == norm(ws2), what="切到文件面板")
    page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
    wait_for(lambda: norm(ft(page)["root"]["path"]) == norm(ws), what="设回 ws")
    return "新窗口与拖入"


@case("窄侧栏（160px）只留图标、头部不溢出；窄窗口浮层里点树中的文件后收起")
def t_narrow(app: Postil, ws: Path):
    page = main_page(app)
    page.evaluate("() => window.__postil.toggleSidebar(true)")
    w0 = side(page)["width"]
    g = page.query_selector("#sidebar .side-resizer").bounding_box()

    def drag(dx):
        page.mouse.move(g["x"] + g["width"] / 2, g["y"] + 200)
        page.mouse.down()
        page.mouse.move(g["x"] + g["width"] / 2 + dx, g["y"] + 200, steps=5)
        page.mouse.up()

    drag(160 - w0 - 30)
    wait_for(lambda: side(page)["width"] == 160, what="宽 160")
    info = page.evaluate("""() => { const h = document.querySelector('#sidebar .side-head');
      return { over: h.scrollWidth - h.clientWidth, label: getComputedStyle(document.querySelector('#sidebar .side-tab.on .side-tab-label')).display,
               ft: document.querySelector('#sidebar .ft-list').scrollWidth - document.querySelector('#sidebar .ft-list').clientWidth }; }""")
    assert info["over"] <= 1 and info["label"] == "none", info
    g = page.query_selector("#sidebar .side-resizer").bounding_box()
    drag(w0 - 160)
    wait_for(lambda: abs(side(page)["width"] - w0) <= 2, what="恢复宽度")
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 700, "height": 640, "deviceScaleFactor": 0, "mobile": False})
    try:
        wait_for(lambda: side(page)["floating"], what="浮层")
        page.evaluate("() => window.__postil.toggleSidebar(true)")
        wait_for(lambda: side(page)["visible"] and names(page), what="浮层打开")
        click_row(page, "README.md")
        wait_for(lambda: not side(page)["visible"], what="点文件后收起")
        Postil.wait_loaded(page, "README.md")
    finally:
        cdp.send("Emulation.clearDeviceMetricsOverride")
        cdp.detach()
    wait_for(lambda: not side(page)["floating"] and side(page)["visible"], what="恢复停靠")
    return f"头部溢出 {info['over']}px"


@case("大文件夹：2500 个文件只列 2000 项并提示还有 500 项；展开到画完的耗时")
def t_large(app: Postil, ws: Path):
    page = main_page(app)
    big = ws / "big"
    big.mkdir(exist_ok=True)
    for i in range(2500):
        (big / f"文件{i:04d}.md").write_text("x", encoding="utf-8")
    wait_for(lambda: row(page, "big"), what="big 出现")
    t0 = time.perf_counter()
    click_row(page, "big")
    wait_for(lambda: "还有 500 项没有列出" in ft(page)["notes"], timeout=10, what="截断提示")
    ms = round((time.perf_counter() - t0) * 1000)
    METRICS["big_expand_ms"] = ms
    n = sum(1 for r in ft(page)["rows"] if r["depth"] == 1 and r["name"].startswith("文件"))
    assert n == 2000, n
    assert ms < 3000, ms
    click_row(page, "big")
    wait_for(lambda: not row(page, "big")["open"], what="折叠 big")
    return f"{ms}ms"


@case("重启后恢复：本窗口的文件面板、工作区和树按会话恢复，当前文件高亮")
def t_restart(app: Postil, ws: Path):
    page = main_page(app)
    activate(page, ws / "docs" / "方案.md")
    wait_for(lambda: (lambda w: w.get("side", {}).get("panel") == "files" and norm(w.get("workspace")) == norm(ws))(win_state(app, page)), what="状态上报")
    time.sleep(1.5)  # 等写盘
    app.kill()
    app.launch()
    page = main_page(app)
    Postil.wait_loaded(page, "方案.md")
    st = wait_for(lambda: (lambda s: s if s["rows"] and any(r["current"] for r in s["rows"]) else None)(ft(page)), what="恢复后的树")
    assert side(page)["panel"] == "files" and st["root"]["kind"] == "workspace" and norm(st["root"]["path"]) == norm(ws), (side(page), st["root"])
    assert [r["name"] for r in st["rows"] if r["current"]] == ["方案.md"]
    assert tree_counts(app, page)["roots"] == 1
    return "已恢复"


@case("进程空闲时：日志里没有前端错误")
def t_no_errors(app: Postil, ws: Path):
    bad = [line for line in app.log_text().splitlines() if "[js-error]" in line or "[error]" in line]
    assert not bad, bad[:5]


def fresh_workspace(page, name):
    root = Path(tempfile.mkdtemp(prefix=name, dir=WORK))
    page.evaluate("(p) => window.__postil.setWorkspace(p)", str(root))
    page.evaluate("() => window.__postil.run('fileTree')")
    wait_for(lambda: ft(page)["root"] and norm(ft(page)["root"]["path"]) == norm(root) and not ft(page)["loading"])
    return root


@case("V0.4.8 目录监视回归（02–06）：根和子目录同名替换、联接、折叠目录轮询与跨窗配额")
def t_monitor_regressions(app, ws):
    page = main_page(app)
    root = fresh_workspace(page, "watch-")
    replacement = root.with_name(root.name + "-old")
    wait_for(lambda: tree_counts(app, page)["roots"] == 1)
    root.rename(replacement)
    write(root / "after.md", "first")
    wait_for(lambda: row(page, "after.md"), what="替换后的根")
    write(root / "later.md", "second")
    wait_for(lambda: row(page, "later.md"), what="新根监视生效")

    sub = root / "sub"
    write(sub / "old.md", "first")
    wait_for(lambda: row(page, "sub"))
    click_row(page, "sub")
    wait_for(lambda: row(page, "old.md"))
    sub.rename(replacement / "removed")
    wait_for(lambda: not row(page, "sub") and tree_counts(app, page)["dirs"] == 1)
    staged = replacement / "staged"
    write(staged / "fresh.md", "new")
    staged.rename(sub)
    wait_for(lambda: row(page, "fresh.md") and not row(page, "old.md"), what="同名目录自动重读")
    write(sub / "third.md", "third")
    wait_for(lambda: row(page, "third.md"))
    link = root / "alias"
    target = replacement / "target"
    write(target / "nested" / "before.md", "before")
    subprocess.run(["powershell", "-NoProfile", "-Command",
                    "New-Item -ItemType Junction -Path $env:POSTIL_TEST_LINK -Target $env:POSTIL_TEST_TARGET | Out-Null"],
                   env={**os.environ, "POSTIL_TEST_LINK": str(link), "POSTIL_TEST_TARGET": str(target)}, check=True)
    wait_for(lambda: row(page, "alias"))
    click_row(page, "alias")
    wait_for(lambda: row(page, "nested"))
    click_row(page, "nested")
    wait_for(lambda: row(page, "before.md") and tree_counts(app, page)["polled"] == 2)
    write(target / "nested" / "from-target.md", "target")
    wait_for(lambda: row(page, "from-target.md"))
    write(link / "from-link.md", "alias")
    wait_for(lambda: row(page, "from-link.md"))
    click_row(page, "alias")
    wait_for(lambda: tree_counts(app, page)["polled"] == 0)

    net = WORK / "netws"
    shut = net / "shut"
    shut.mkdir(exist_ok=True)
    page.evaluate("(p) => window.__postil.setWorkspace(p)", str(net))
    wait_for(lambda: row(page, "shut") and tree_counts(app, page)["polled"] == 1)
    page.evaluate("() => window.__postil.ftree.clearMarks()")
    time.sleep(1.6)
    write(shut / "inside.md", "x")
    wait_for(lambda: row(page, "shut")["mark"] == "inner", what="轮询父行圆点")

    crowded = fresh_workspace(page, "slots-")
    for i in range(255):
        (crowded / f"s{i:03}").mkdir()
    wait_for(lambda: row(page, "s254"))
    page.evaluate("""async () => { const t = window.__postil.ftree;
        for (const {e} of [...t.flat]) await t.toggle(e); }""")
    wait_for(lambda: tree_counts(app, page)["dirs"] == 256)
    second = Path(tempfile.mkdtemp(dir=WORK))
    app.send("--new-window", str(second))
    label = page.evaluate("() => window.__postil.label")
    p2 = next(p for l, p in app.windows(2).items() if l != label)
    wait_for(lambda: tree_counts(app, p2)["roots"] == 2 and "有 1 个目录需手动刷新" in ft(page)["notes"])
    write(second / "second.md", "second")
    wait_for(lambda: row(p2, "second.md"))
    # 稳定排序下最后一个子目录被挤出；释放名额时补读此前漏掉的文件。
    write(crowded / "s254" / "waiting.md", "saved")
    p2.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window',{merged:false}), 0); }")
    app.windows(1)
    wait_for(lambda: row(page, "waiting.md") and not any("手动刷新" in x for x in ft(page)["notes"]))


@case("V0.4.8 变更标记回归（07–11）：移入、同名重建、时钟差、保留时间改大小与清除")
def t_mark_regressions(app, ws):
    page = main_page(app)
    root = fresh_workspace(page, "marks-")
    (WORK / "pre-existing.md").rename(root / "imported.md")
    wait_for(lambda: (row(page, "imported.md") or {}).get("mark") == "new")
    clock = root / "clock.md"
    old_time = int(time.time()) - 3600
    write(clock, "abcdef")
    os.utime(clock, (old_time, old_time))
    write(root / "other.md", "other")
    wait_for(lambda: row(page, "clock.md") and row(page, "other.md"))
    click_row(page, "clock.md")
    Postil.wait_loaded(page, clock.name)
    click_row(page, "other.md")
    Postil.wait_loaded(page, "other.md")
    write(clock, "ABCDEF")
    os.utime(clock, (old_time + 60, old_time + 60))
    wait_for(lambda: row(page, "clock.md")["mark"] == "mod")
    click_row(page, "clock.md")
    Postil.wait_loaded(page, clock.name)
    click_row(page, "other.md")
    Postil.wait_loaded(page, "other.md")
    write(clock, "size changed at same mtime")
    os.utime(clock, (old_time + 60, old_time + 60))
    wait_for(lambda: row(page, "clock.md")["mark"] == "mod")
    clock.unlink()
    wait_for(lambda: not row(page, "clock.md"))
    write(clock, "brand new")
    wait_for(lambda: row(page, "clock.md")["mark"] == "new")
    sub = root / "sub"
    write(sub / "prior.md", "prior")
    wait_for(lambda: row(page, "sub"))
    click_row(page, "sub")
    wait_for(lambda: row(page, "prior.md"))
    page.evaluate("() => window.__postil.ftree.clearMarks()")
    click_row(page, "sub")
    write(sub / "prior.md", "before clear")
    write(root / "marker.md", "marker")
    wait_for(lambda: row(page, "marker.md"))
    clear = next(o["label"] for o in root_menu(page) if o["label"].startswith("全部标为已看"))
    menu_click(page, clear)
    wait_for(lambda: not page.evaluate("() => window.__postil.ftree.clearing") and ft(page)["marks"] == 0)
    click_row(page, "sub")
    wait_for(lambda: row(page, "prior.md") and not ft(page)["loading"])
    assert row(page, "prior.md")["mark"] == ""
    write(sub / "prior.md", "after clear")
    wait_for(lambda: row(page, "prior.md")["mark"] == "mod")


@case("V0.4.8 树定位回归（01、13、14、16、17）：异步切标签、截断、根种类与键盘焦点")
def t_locate_regressions(app, ws):
    page = main_page(app)
    root = fresh_workspace(page, "locate-")
    old, top = root / "sub" / "old.md", root / "top.md"
    write(old, "old")
    write(top, "top")
    open_here(page, old)
    current = lambda: page.locator(".ft-row.current").get_attribute("title", timeout=500)
    wait_for(lambda: current() == str(old) and tree_counts(app, page)["dirs"] == 2)
    open_here(page, top)
    wait_for(lambda: current() == str(top))
    page.click("#sidebar .side-head [data-act=ft-collapse]")
    page.evaluate("""([sub, doc]) => {const t=window.__postil.ftree, load=t.load.bind(t);
        t.load=async (k,p,f) => {
            if(p===sub && f) { t.load=load; await new Promise(r=>window.releaseList=r); }
            return load(k,p,f);
        }; window.__postil.mgr.activatePath(doc);
    }""", [str(old.parent), str(old)])
    wait_for(lambda: page.evaluate("() => !!window.releaseList"))
    activate(page, top)
    wait_for(lambda: current() == str(top))
    page.evaluate("() => window.releaseList()")
    time.sleep(0.2)
    page.focus(".ft-list")
    page.keyboard.press("Enter")
    assert Postil.active(page)["path"] == str(top)
    page.evaluate("() => window.__postil.setWorkspace(null)")
    wait_for(lambda: page.locator(".ft-chip").inner_text() == "所在文件夹")
    root_menu(page)
    menu_click(page, "设为工作区")
    wait_for(lambda: page.locator(".ft-chip").inner_text() == "工作区")

    big = root / "big"
    for i in range(2002):
        write(big / f"item{i:04}.md", "x")
    open_here(page, big / "item1999.md")
    wait_for(lambda: current() == str(big / "item1999.md"))
    open_here(page, big / "item2001.md")
    page.click("#sidebar [data-act=locate]")
    wait_for(lambda: "2000" in page.locator("body > #toast").inner_text())
    page.focus(".ft-list")
    page.keyboard.press("Home")
    for _ in range(37):
        page.keyboard.press("ArrowDown")
        assert page.evaluate("""() => {const list=document.querySelector('.ft-list');
          const item=list.querySelector('.sel').getBoundingClientRect(), box=list.getBoundingClientRect();
          return item.top>=box.top-1 && item.bottom<=box.bottom+1;}""")
    selected = page.locator(".ft-row.sel").get_attribute("title")
    write(root / "aaa.md", "outside")
    wait_for(lambda: row(page, "aaa.md"))
    assert page.evaluate("""() => document.getElementById(document.querySelector('.ft-list')
        .getAttribute('aria-activedescendant'))?.title""") == selected


@case("V0.4.8 打开工作区回归（12、15）：窄窗浮层、文件夹与文档混合启动")
def t_workspace_regressions(app, ws):
    page = main_page(app)
    ws2 = WORK / "ws2"
    cdp = page.context.new_cdp_session(page)
    try:
        cdp.send("Emulation.setDeviceMetricsOverride", {"width":700,"height":640,"deviceScaleFactor":0,"mobile":False})
        wait_for(lambda: side(page)["floating"])
        page.evaluate("() => window.__postil.toggleSidebar(false)")
        page.evaluate("(p)=>window.__TAURI__.core.invoke('open_paths', {items:[{path:p}],newWindow:false})", str(ws2))
        wait_for(lambda: side(page)["visible"] and names(page) == ["a.md","b.md"])
    finally:
        cdp.send("Emulation.clearDeviceMetricsOverride")
        cdp.detach()
    # 新进程有独立数据目录；默认侧栏是大纲。
    app.disconnect()
    clean = Postil(app.exe, WORK / "mixed-data")
    try:
        clean.launch(str(ws2), str(ws2 / "a.md"))
        mixed = main_page(clean)
        Postil.wait_loaded(mixed, "a.md")
        assert side(mixed)["visible"] and side(mixed)["panel"] == "files"
        mixed.click("#sidebar .side-tab[data-panel=toc]")
        wait_for(lambda: win_state(clean, mixed)["side"]["panel"] == "toc")
        time.sleep(1.5)
        clean.kill()
        clean.launch()
        mixed = main_page(clean)
        Postil.wait_loaded(mixed, "a.md")
        assert side(mixed)["panel"] == "toc"
        time.sleep(1.5)
        clean.kill()
        session_path = clean.data_dir / "session.json"
        session = json.loads(session_path.read_text(encoding="utf-8"))
        for w in session["windows"]: w.pop("side", None)
        session_path.write_text(json.dumps(session), encoding="utf-8")
        clean.launch()
        mixed = main_page(clean)
        Postil.wait_loaded(mixed, "a.md")
        assert side(mixed)["panel"] == "toc"
        # 恢复窗口尚未初始化时，命令行请求应优先于刚恢复的大纲面板。
        clean.kill()
        clean.launch(str(ws))
        mixed = main_page(clean)
        wait_for(lambda: side(mixed)["panel"] == "files" and norm(ft(mixed)["root"]["path"]) == norm(ws))
    finally:
        clean.kill()
        app.connect()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f9-"))
    global WORK
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    ws = prepare()
    app = App(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        app.launch(str(ws / "docs" / "方案.md"))
        for t in (t_panels, t_recent_groups, t_file_root, t_expand_open, t_set_workspace, t_marks, t_own_save, t_clear_marks, t_scope, t_context_menu,
                  t_keyboard, t_watch_scope, t_poll, t_close_workspace, t_open_folder, t_narrow, t_large, t_restart, t_monitor_regressions, t_mark_regressions, t_locate_regressions, t_workspace_regressions, t_no_errors):
            t(app, ws)
            if not app.alive():
                raise SystemExit("应用退出了")
    finally:
        app.kill()
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    print("指标：" + json.dumps(METRICS, ensure_ascii=False))
    (work / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
