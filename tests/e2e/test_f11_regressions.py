"""复验 V0.7.24 审查中的六项阅读辅助问题。"""
import argparse
import json
from pathlib import Path
import tempfile
import traceback

from driver import Postil, ROOT, wait_for


DOC = ".doc.active .pane-read .content"
PANE = ".doc.active .pane-read"
FILLER = "\n\n".join(f"用于拉开章节间距的第 {i} 段正文。" for i in range(100))


def fixture(work, name, text):
    path = work / name
    path.write_bytes(text.encode("utf-8"))
    return path


def launch(app, path):
    app.launch(str(path))
    page = next(iter(app.windows(1).values()))
    Postil.wait_loaded(page, path.name)
    return page


def open_doc(app, page, path):
    assert app.send(str(path))[0] == 0
    Postil.wait_loaded(page, path.name)


def close_window(app, page):
    page.evaluate("() => { void __TAURI__.core.invoke('close_window'); }")
    wait_for(lambda: not app.alive(), what="正常关闭窗口")
    app.kill()


def fullscreen(page):
    return page.evaluate("() => __TAURI__.window.getCurrentWindow().isFullscreen()")


def exit_fullscreen(page):
    page.keyboard.press("Escape")
    wait_for(lambda: not fullscreen(page), what="恢复窗口")


def replace_file(page, path, text):
    before = Postil.active(page)["renderSeq"]
    path.write_bytes(text.encode("utf-8"))
    wait_for(lambda: Postil.active(page)["renderSeq"] > before, what="正文自动重载")


def show_toc(page):
    if not page.locator(".toc-item").count():
        page.locator("#side-btn").click()
    page.locator(".toc-item").first.wait_for()


def visited(page, title):
    return page.locator(".toc-item").filter(has_text=title).evaluate_all(
        "rows => rows.map(row => row.classList.contains('toc-visited'))"
    )


def focus_reload(app, work):
    text = "# 专注\n\n点击锁定当前段落。\n\n其余段落应该变淡。\n\n" + FILLER
    path = fixture(work, "专注重载.md", text)
    page = launch(app, path)
    page.keyboard.press("F11")
    page.locator("body.reading-focus").wait_for()
    content = page.locator(DOC)
    selected = content.get_by_text("点击锁定当前段落。", exact=True)
    current = content.locator(".reading-focus-current")
    dimmed = content.get_by_text("其余段落应该变淡。", exact=True)
    selected.click()
    selected.evaluate("n => { window.savedFocusNode = n; }")
    assert current.count() == 1

    changed = text + "\n\n从外部追加的末段。\n"
    replace_file(page, path, changed)
    assert selected.evaluate("n => n === window.savedFocusNode")
    wait_for(lambda: current.count() == 1, timeout=3, what="重绘后保留唯一高亮")
    assert "reading-focus-current" in selected.get_attribute("class")
    assert float(dimmed.evaluate("n => getComputedStyle(n).opacity")) < 1
    selected.click()
    assert current.inner_text() == "点击锁定当前段落。"

    replace_file(page, path, changed.replace("点击锁定当前段落。", "### 已替换的标题块"))
    replacement = content.get_by_role("heading", name="已替换的标题块")
    replacement.wait_for()
    assert not replacement.evaluate("n => n === window.savedFocusNode")
    wait_for(lambda: current.count() == 1, what="替换节点后重选高亮")
    replacement.click()
    assert current.inner_text() == "已替换的标题块"
    page.locator(PANE).evaluate("n => n.scrollTo({ top: 1200, behavior: 'instant' })")
    wait_for(lambda: current.count() == 1 and current.inner_text() != "已替换的标题块", what="滚动后重新定位")
    exit_fullscreen(page)
    assert current.count() == 0


def slide_anchors(app, work):
    path = fixture(work, "演示锚点.md", f"""# Opening

[本页末尾](#同页目标) · [跳到第二页](#second-slide)

在首页引用脚注。[^info]

{FILLER}

### 同页目标

这是首页末尾。

## Second slide

[下一页中文目标](#中文目标)

## 中文目标

{FILLER}

[^info]: 这是文末脚注。
""")
    page = launch(app, path)
    pane = page.locator(PANE)
    pane.evaluate("n => n.scrollTop = 360")
    before = pane.evaluate("n => n.scrollTop")
    page.keyboard.press("F5")
    slide = page.locator(".reading-slide")
    slide.wait_for()
    counter = page.locator(".reading-page-count")
    slide.get_by_role("link", name="本页末尾").click()
    assert counter.inner_text() == "1 / 3"
    wait_for(lambda: slide.evaluate("n => n.scrollTop") > 1000, what="同页锚点滚动")

    slide.get_by_role("link", name="跳到第二页").click()
    assert counter.inner_text() == "2 / 3"
    slide.get_by_role("link", name="下一页中文目标").click()
    assert counter.inner_text() == "3 / 3"
    assert slide.get_by_role("heading", name="中文目标").is_visible()

    page.keyboard.press("ArrowLeft")
    page.keyboard.press("ArrowLeft")
    assert counter.inner_text() == "1 / 3"
    slide.locator(".footnote-ref a").click()
    assert counter.inner_text() == "3 / 3"
    wait_for(lambda: slide.evaluate("n => n.scrollTop") > 1000, what="脚注滚动定位")
    assert "这是文末脚注" in slide.locator(".footnotes").inner_text()
    slide.locator(".footnote-backref").click()
    assert counter.inner_text() == "1 / 3" and slide.locator(".footnote-ref").count() == 1
    exit_fullscreen(page)
    wait_for(lambda: abs(pane.evaluate("n => n.scrollTop") - before) < 5, what="恢复原阅读位置")


def speech_breaks(app, work):
    path = fixture(work, "朗读换行.md", "# Voice test\n\nCafé<br>door.\n\nalpha  \nbeta.\n\nThis **is one** sentence across bold text.\n")
    page = launch(app, path)
    cdp = page.context.new_cdp_session(page)
    cdp.send("Network.enable")
    spoken = []

    def capture(event):
        req = event["request"]
        if req["url"].endswith("/reading_speech") and req.get("postData"):
            payload = json.loads(req["postData"])["request"]
            if payload["action"] == "speak":
                spoken.append(payload["text"])

    cdp.on("Network.requestWillBeSent", capture)
    bar = page.get_by_role("group", name="朗读控制")
    highlighted = "() => [...(CSS.highlights.get('postil-reading-sentence') || [])][0]?.toString()"
    whole = "This is one sentence across bold text."
    try:
        page.locator("#menu-btn").click()
        page.locator("#menu").get_by_text("朗读全文", exact=True).click()
        bar.wait_for()
        wait_for(lambda: page.evaluate(highlighted) == whole, timeout=20, what="跨粗体高亮")
        bar.wait_for(state="hidden")
        assert spoken == ["Voice test", "Café", "door.", "alpha", "beta.", whole], spoken

        spoken.clear()
        point = page.locator(DOC).locator("p").filter(has_text="Café").evaluate("""n => {
          const range = new Range();
          range.setStart(n.firstChild, 1);
          range.setEnd(n.lastChild, 3);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          const r = range.getClientRects()[0];
          return [r.x + r.width / 2, r.y + r.height / 2];
        }""")
        page.mouse.click(*point, button="right")
        page.get_by_role("menuitem", name="朗读选中内容", exact=True).click()
        bar.wait_for()
        wait_for(lambda: page.evaluate(highlighted) in {"afé", "doo"}, what="跨行选区高亮")
        bar.wait_for(state="hidden")
        assert spoken == ["afé", "doo"], spoken
    finally:
        cdp.detach()


def focus_session(app, work):
    path = fixture(work, "原模式.md", "# 原模式\n\n" + FILLER)
    page = launch(app, path)
    for mode in ("split", "source"):
        page.locator(f'#modes [data-mode="{mode}"]').click()
        wait_for(lambda: page.evaluate("() => __postil.editor()"), what="源码编辑器")
        page.evaluate("() => __postil.mgr.active().view.scrollToLine(55)")
        wait_for(lambda: Postil.active(page)["line"] > 40, what="定位原阅读位置")
        page.keyboard.press("F11")
        page.locator("body.reading-focus").wait_for()
        assert Postil.active(page)["mode"] == "read"
        exit_fullscreen(page)
        assert Postil.active(page)["mode"] == mode

        page.keyboard.press("F11")
        page.locator("body.reading-focus").wait_for()
        close_window(app, page)
        page = launch(app, path)
        assert Postil.active(page)["mode"] == mode
        assert not fullscreen(page)
        wait_for(lambda: Postil.active(page)["line"] > 40, what="重启恢复阅读位置")


def duplicate_sections(app, work):
    front = "# 章节记录\n\n" + FILLER + "\n\n"

    def section(body, title="Inspection"):
        return f"## {title}\n\n{body}\n\n{FILLER}\n\n"

    pump = section("PUMP section.")
    valve = section("VALVE section.")
    inserted = section("NEW section.")
    path = fixture(work, "同名章节.md", front + pump + valve)
    page = launch(app, path)
    show_toc(page)
    content = page.locator(DOC)
    pane = page.locator(PANE)
    assert visited(page, "Inspection") == [False, False]
    # 走目录的实际定位逻辑，使用瞬时滚动便于立即退回文首。
    content.locator("h2").first.evaluate("n => __postil.mgr.active().view.goToElement(n, { smooth: false })")
    wait_for(lambda: visited(page, "Inspection") == [True, False], what="读到原章节")
    pane.evaluate("n => n.scrollTop = 0")

    for chapters, expected in ((inserted + pump + valve, [False, True, False]),
                               (valve + inserted + pump, [False, False, True]),
                               (pump + valve, [True, False])):
        replace_file(page, path, front + chapters)
        assert content.locator("h2").evaluate_all("ns => ns.every(n => n.getBoundingClientRect().top > innerHeight)")
        assert visited(page, "Inspection") == expected
    close_window(app, page)
    page = launch(app, path)
    show_toc(page)
    assert visited(page, "Inspection") == [True, False]

    content, pane = page.locator(DOC), page.locator(PANE)
    same = section("Same body.", "Identical")
    identical = fixture(work, "完全相同的章节.md", front + same + same)
    open_doc(app, page, identical)
    content.locator("h2").first.evaluate("n => __postil.mgr.active().view.goToElement(n, { smooth: false })")
    wait_for(lambda: visited(page, "Identical") == [True, False], what="区分完全相同的两个章节")
    pane.evaluate("n => n.scrollTop = 0")
    replace_file(page, identical, front + "已修改文首。\n\n" + same + same)
    assert visited(page, "Identical") == [False, False]

    legacy = fixture(work, "旧版已读数据.md", front + section("Unique body.", "Stable") + pump + valve)
    page.evaluate("""async path => {
      const { pathKey } = await import('./src/util.js');
      localStorage.setItem('postil:read-sections:' + pathKey(path), JSON.stringify(['stable', 'inspection', 'inspection-1']));
    }""", str(legacy))
    open_doc(app, page, legacy)
    assert visited(page, "Stable") == [True]
    assert visited(page, "Inspection") == [False, False]
    close_window(app, page)
    page = launch(app, legacy)
    show_toc(page)
    assert visited(page, "Stable") == [True] and visited(page, "Inspection") == [False, False]


def slide_sections(app, work):
    path = fixture(work, "演示已读.md", f"""# 演示开场

{FILLER}

## 演示第二章

{FILLER}

### 第二章滚动目标

{FILLER}

## 第三章未访问

{FILLER}
""")
    page = launch(app, path)
    show_toc(page)

    def marks():
        titles = ("演示第二章", "第二章滚动目标", "第三章未访问")
        return [visited(page, title) for title in titles]

    assert marks() == [[False], [False], [False]]
    page.keyboard.press("F5")
    slide = page.locator(".reading-slide")
    slide.wait_for()
    page.keyboard.press("ArrowRight")
    deep = slide.get_by_role("heading", name="第二章滚动目标")
    assert deep.evaluate("n => n.getBoundingClientRect().top > innerHeight")
    wait_for(lambda: marks()[0] == [True], timeout=3, what="演示观察当前章节")
    assert marks() == [[True], [False], [False]]
    deep.scroll_into_view_if_needed()
    wait_for(lambda: marks()[1] == [True], what="演示观察滚动进入视口的章节")
    exit_fullscreen(page)
    assert marks() == [[True], [True], [False]]
    close_window(app, page)
    page = launch(app, path)
    show_toc(page)
    assert marks() == [[True], [True], [False]]


def run(exe, work):
    cases = (focus_reload, slide_anchors, speech_breaks, focus_session, duplicate_sections, slide_sections)
    failures = []
    for number, case in enumerate(cases, 1):
        case_dir = work / case.__name__
        case_dir.mkdir(parents=True)
        app = Postil(exe, case_dir / "data")
        try:
            case(app, case_dir)
            assert "[js-error]" not in app.log_text()
            print(f"PASS {number:02d} {case.__name__}", flush=True)
        except Exception as error:
            failures.append(number)
            print(f"FAIL {number:02d} {case.__name__}: {error}", flush=True)
            traceback.print_exc(limit=3)
        finally:
            app.kill()
    print(f"结果：{len(cases) - len(failures)}/{len(cases)} 通过")
    return 1 if failures else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    args = parser.parse_args()
    if args.work:
        raise SystemExit(run(args.exe, args.work))
    with tempfile.TemporaryDirectory(prefix="postil-f11-regressions-") as directory:
        raise SystemExit(run(args.exe, Path(directory)))
