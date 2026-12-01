"""F3-08～11，发布包 WebView 内经 CDP 操作；图片使用隔离的 ClipboardEvent 数据。"""
import argparse
import base64
import re
from pathlib import Path
from urllib.parse import unquote

from driver import Postil, wait_for
from test_f3 import ev, open_doc, put, select, text, wait_editor

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqS8AAAAASUVORK5CYII="


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    app = Postil(exe, work / "data")
    doc = work / "编辑.md"
    doc.write_bytes("甲乙\r\n其它\n".encode())
    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        page.keyboard.press("Control+e")
        wait_editor(page)
        bar = page.locator(".doc.active .format-toolbar")

        def menu(label):
            page.locator("#menu-btn").click()
            page.locator("#menu").get_by_text(label, exact=True).click()

        def sample(name, contents, mode="source"):
            path = work / name
            path.write_bytes(contents.encode())
            open_doc(app, page, str(path), mode)
            return path

        def click(action):
            if action == "heading":
                bar.get_by_role("combobox").select_option("h2")
                return
            bar.locator(f'[data-action="{action}"]').click()

        def coords(line, col):
            return ev(page, """(() => {
              const r = ed.view.coordsAtPos(ed.doc.line(a[0]).from + a[1]);
              return [r.left + 0.1, (r.top + r.bottom) / 2];
            })()""", [line, col])

        assert not bar.is_visible()
        select(page, 0, 0, 1)
        page.keyboard.press("Control+b")
        assert text(page).startswith("**甲**乙")
        page.keyboard.press("Control+s")
        wait_for(lambda: doc.read_bytes() == "**甲**乙\r\n其它\n".encode())
        page.keyboard.press("Control+b")
        assert text(page).startswith("甲乙")
        page.keyboard.press("Control+b")
        page.keyboard.press("Control+i")
        assert text(page).startswith("***甲***乙")
        page.keyboard.press("Control+z")
        select(page, 0, 2, 1)
        page.keyboard.press("Control+k")
        assert "[甲](https://)" in text(page)
        assert ev(page, "ed.selectedText()") == "https://"
        print("PASS Markdown 快捷键、选区和混合换行保存")

        sample("列表.md", "- 第一\n> 引用")
        put(page, 0, 4)
        page.keyboard.press("Enter")
        assert text(page).startswith("- 第一\n- \n")
        page.keyboard.insert_text("第二")
        page.keyboard.press("Tab")
        assert re.match(r"- 第一\n\s+- 第二", text(page))
        page.keyboard.press("Shift+Tab")
        put(page, 2, 4)
        page.keyboard.press("Enter")
        assert text(page).endswith("> 引用\n> ")
        numbered = "> 10. 父项\n> 11. 子项\n>     续行"
        sample("有序列表.md", numbered, "split")
        put(page, 1, 7)
        page.keyboard.press("Tab")
        assert text(page) == "> 10. 父项\n>     1. 子项\n>         续行", text(page)
        wait_for(lambda: page.locator(".doc.active .pane-read blockquote ol ol").count())
        page.keyboard.press("Shift+Tab")
        assert text(page) == numbered, text(page)
        print("PASS 列表、引用续行与列表缩进")

        sample("多光标.md", "word abc\nword def\nword ghi")
        put(page, 0, 1)
        for _ in range(3):
            page.keyboard.press("Control+d")
        assert ev(page, "ed.view.state.selection.ranges.length") == 3
        page.keyboard.press("Control+b")
        assert text(page).count("**word**") == 3
        page.keyboard.press("Control+z")
        assert text(page).count("**") == 0
        put(page, 0, 0)
        page.keyboard.down("Control")
        page.mouse.click(*coords(2, 0))
        page.keyboard.up("Control")
        assert ev(page, "ed.view.state.selection.ranges.length") == 2
        page.keyboard.down("Alt")
        page.mouse.move(*coords(1, 5))
        page.mouse.down()
        page.mouse.move(*coords(3, 7), steps=6)
        page.mouse.up()
        page.keyboard.up("Alt")
        assert ev(page, "ed.selectedText()") == "ab\nde\ngh"
        page.keyboard.insert_text("Z")
        assert text(page) == "word Zc\nword Zf\nword Zi"
        print("PASS Ctrl+D、Ctrl+点击、Alt+拖动和多选区编辑")

        source = "表前\n\n| 中文 |a|\r\n|:-|--:|\n|x\\|y|z|\r\n\n表后"
        table = sample("表格.md", source, "split")
        menu("格式工具栏")
        bar.wait_for()
        assert bar.get_by_role("button").count() == 8 and bar.locator("select option").count() == 7
        put(page, 3, 2)
        click("formatTable")
        expected = "表前\n\n| 中文 | a    |\r\n| :--- | ---: |\n| x\\|y | z    |\r\n\n表后"
        assert text(page) == expected.replace("\r\n", "\n"), text(page)
        page.keyboard.press("Control+s")
        wait_for(lambda: table.read_bytes() == expected.encode())
        click("formatTable")
        assert not Postil.active(page)["dirty"]
        sample("围栏.md", "\x60\x60\x60text\n|a|b|\n|--|--|\n\x60\x60\x60")
        put(page, 1, 1)
        click("formatTable")
        assert not Postil.active(page)["dirty"]
        print("PASS 分屏工具栏、中英列表格对齐、转义、幂等和换行保留")

        sample("工具栏.md", "文本")
        select(page, 0, 0, 2)
        for action, fragment in [("heading", "## 文本"), ("list", "- 文本"), ("bold", "**文本**"),
                                 ("link", "[文本](https://)"), ("code", "\x60\x60\x60\n文本\n\x60\x60\x60"),
                                 ("table", "| --- | --- |")]:
            click(action)
            assert fragment in text(page), (action, text(page))
            page.keyboard.press("Control+z")
            assert text(page) == "文本", (action, text(page))
            select(page, 0, 0, 2)
        put(page, 0, 2)
        click("mermaid")
        assert "\n\x60\x60\x60mermaid\nflowchart LR\n  A --> B\n\x60\x60\x60" in text(page)
        print("PASS 标题、列表、粗体、链接、代码块、表格和 Mermaid 模板")

        sample("附件.md", "图", "split")
        put(page, 0, 1)

        def paste(payload):
            ev(page, """(() => {
              const dt = new DataTransfer();
              dt.items.add(new File([Uint8Array.from(atob(a), c => c.charCodeAt(0))], 'clip.png', {type:'image/png'}));
              ed.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', {bubbles:true, cancelable:true, clipboardData:dt}));
            })()""", payload)

        paste(PNG)
        link = wait_for(lambda: re.search(r"!\[图片\]\(([^)]*)\)", text(page))).group(1)
        assert link.startswith("./assets/") and (work / link).read_bytes() == base64.b64decode(PNG)
        wait_for(lambda: page.locator(".doc.active .pane-read img").evaluate_all("(imgs) => imgs.some(i => i.naturalWidth === 1)"))
        menu("粘贴图片目录…")
        page.locator(".dlg-input").fill("配图 (1)/截图")
        page.locator('.dlg [data-id="ok"]').click()
        wait_for(lambda: page.evaluate("()=>window.__postil.settings().editor.imageDirectory") == "配图 (1)/截图")
        with page.expect_file_chooser() as chooser:
            click("image")
        chooser.value.set_files(work / link)
        wait_for(lambda: text(page).count("![图片]") == 2)
        path = re.findall(r"!\[图片\]\(([^)]*)\)", text(page))[-1]
        assert (work / unquote(path)).parent == work / "配图 (1)" / "截图"
        assert (work / unquote(path)).read_bytes() == base64.b64decode(PNG)
        before = text(page)
        paste("YmFk")
        wait_for(lambda: "不支持的图片格式" in page.locator("#toast").inner_text())
        assert text(page) == before
        print("PASS 粘贴及文件选择、相对路径、预览、自定义目录和失败保护")

        sample("异步粘贴.md", "ab")
        put(page, 0, 1)
        # 用右键粘贴读取隔离剪贴板，并在读取期间继续输入。
        page.evaluate("""(png) => {
          Object.defineProperty(navigator.clipboard, 'read', {configurable:true, value:() => new Promise(resolve => {
            window.finishPaste = () => resolve([{types:['image/png'], getType:async () =>
              new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], {type:'image/png'})}]);
          })});
        }""", PNG)
        page.mouse.click(*coords(1, 1), button="right")
        page.locator("#menu").get_by_text("粘贴", exact=True).click()
        page.wait_for_function("typeof window.finishPaste === 'function'")
        put(page, 0, 1)
        page.keyboard.type("X")
        page.evaluate("() => window.finishPaste()")
        wait_for(lambda: re.fullmatch(r"a!\[图片\]\(.+?\)Xb", text(page)))
        print("PASS 右键图片粘贴等待期间保留插入位置和后续输入")

        vimdoc = sample("Vim.md", "abc\ndef")
        menu("Vim 键位")
        page.locator(".doc.active .cm-vim-panel").wait_for()
        put(page, 0, 0)
        page.keyboard.type("iX")
        page.keyboard.press("Escape")
        assert text(page) == "Xabc\ndef"
        page.keyboard.type("dd")
        assert text(page) == "def"
        page.keyboard.type("u")
        assert text(page) == "Xabc\ndef"
        page.keyboard.type(":w")
        page.keyboard.press("Enter")
        wait_for(lambda: vimdoc.read_bytes() == b"Xabc\ndef")
        menu("Vim 键位")
        wait_for(lambda: not page.locator(".doc.active .cm-vim-panel").count())
        put(page, 0, 0)
        page.keyboard.type("i")
        assert text(page).startswith("iX")
        print("PASS Vim 插入、普通模式、删除行、撤销、:w 保存和热切换")

        sample("只读.mdx", "只读")
        assert not bar.is_visible()
        select(page, 0, 0, 2)
        page.keyboard.press("Control+b")
        paste(PNG)
        assert text(page) == "只读"
        sample("普通.txt", "非 Markdown")
        assert not bar.is_visible()
        put(page, 0, 0)
        page.keyboard.press("Control+k")
        assert text(page) == "非 Markdown"
        print("PASS 只读 Markdown 与其他源码类型")

        open_doc(app, page, str(doc), "read")
        side = page.locator("#sidebar")
        was_visible = side.is_visible()
        page.keyboard.press("Control+b")
        wait_for(lambda: side.is_visible() != was_visible)
        assert not bar.is_visible()
        print("PASS 阅读模式快捷键和工具栏可见性")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    run(args.exe.resolve(), args.work.resolve())
