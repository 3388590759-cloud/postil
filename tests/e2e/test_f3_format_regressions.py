"""V0.7.12 十二项审查回归，在最终便携程序中验证编辑、文件写入与关闭。"""
import argparse
import base64
import re
from pathlib import Path

from driver import Postil, wait_for
from test_f3 import Held, answer, close_window, dialog, ev, merge_dlg, open_doc, put, select, text, wait_editor, wait_no_merge, wait_tmp
from test_f3_enhancements import PNG

GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="
# 自制的 7 × 5 纯色图，ftyp 的主品牌为 mif1，兼容品牌包含 avif。
AVIF = ("AAAAIGZ0eXBtaWYxAAAAAGF2aWZhdmlmbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAA"
        "AAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAHQAAAChpaW5mAAAAAAABAAAAGmluZmUC"
        "AAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAABwAAAAUAAAAQcGl4aQAAAAADCAgIAAAA"
        "DGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAJW1kYXQSAAoFGAi0YEIyEhQA"
        "AwwwxAAAeUzcPV5GzflguA==")


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    app = Postil(exe, work / "data")
    start = work / "起始.md"
    start.write_bytes(b"open")
    try:
        app.launch(str(start))
        p = next(iter(app.windows(1).values()))
        Postil.wait_loaded(p, start.name)
        key = p.keyboard.press
        bar = p.locator(".doc.active .format-toolbar")
        article = p.locator(".doc.active .pane-read .content")

        def menu(name):
            p.locator("#menu-btn").click()
            p.locator("#menu").get_by_text(name, exact=True).click()

        def sample(name, source):
            path = work / (name + ".md")
            path.write_bytes(source.encode())
            open_doc(app, p, str(path), "split")
            return path

        def format_action(name):
            bar.locator(f'[data-action="{name}"]').click()

        def choose_image(path):
            with p.expect_file_chooser() as chooser:
                format_action("image")
            chooser.value.set_files(path)

        def paste_image(name, data, page=p):
            ev(page, """(() => {
              const dt = new DataTransfer(), [name, data] = a;
              dt.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name,
                {type: 'image/' + name.split('.').pop()}));
              ed.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', {bubbles:true,cancelable:true,clipboardData:dt}));
            })()""", [name, data])

        menu("格式工具栏")
        file = sample("Vim", "original\nline two")
        menu("Vim 键位")
        p.locator(".doc.active .cm-vim-panel").wait_for()
        put(p, 0, 0)
        p.keyboard.type("iX")
        key("Escape")
        target = work / "copy.md"
        for command in [":w " + target.as_posix(), ":1w", ":%write", ":w!"]:
            p.keyboard.type(command)
            key("Enter")
            wait_for(lambda: "另存为" in p.locator("#toast").inner_text())
            assert file.read_bytes() == b"original\nline two" and not target.exists()
            assert Postil.active(p)["dirty"]
        p.keyboard.type(":write")
        key("Enter")
        wait_for(lambda: file.read_bytes() == b"Xoriginal\nline two")
        for auto in (False, True):
            file = sample("自动保存冲突" if auto else "Vim保存冲突", "BASE\n")
            if auto:
                p.evaluate("() => window.__postil.setSettings({editor:{autoSave:'afterDelay',autoSaveDelay:300}})")
            with Held(str(file)) as writer:
                put(p, 0, 0)
                p.keyboard.type("iLOCAL_")
                key("Escape")
                if not auto:
                    p.keyboard.type(":w")
                    key("Enter")
                wait_tmp(str(file))
                writer.seek(0)
                writer.write(b"EXTERNAL\n")
                writer.flush()
            if auto:
                wait_for(lambda: ev(p, "v.autoPaused"))
                p.evaluate("() => window.__postil.setSettings({editor:{autoSave:'off',autoSaveDelay:1000}})")
            else:
                merge_dlg(p)
                p.click(".merge-dlg [data-act='cancel']")
                wait_no_merge(p)
            assert file.read_bytes() == b"EXTERNAL\n" and text(p) == "LOCAL_BASE\n" and Postil.active(p)["dirty"]
            key("Control+w")
            dialog(p, "保存修改")
            answer(p, "discard")
            wait_for(lambda: Postil.active(p)["path"] != str(file))
        menu("Vim 键位")
        print("PASS 01 Vim 目标、范围、普通保存、占用期间手动与自动保存保护")

        table = sample("表格", "| H | J |\n|---|---|\n" + r"| abc\\|def | tail |" + "\n" + r"| `a\\|b` | 末列 |")
        cells = article.locator("td")
        expected = ["abc|def", "tail", r"a\|b", "末列"]
        wait_for(lambda: cells.all_text_contents() == expected)
        put(p, 2, 3)
        format_action("formatTable")
        key("Control+s")
        wait_for(lambda: b"-----" in table.read_bytes())
        key("Control+w")
        wait_for(lambda: Postil.active(p)["path"] != str(table))
        open_doc(app, p, str(table), "split")
        wait_for(lambda: cells.all_text_contents() == expected)
        put(p, 2, 1)
        format_action("formatTable")
        assert not Postil.active(p)["dirty"]
        print("PASS 02 转义竖线、行内代码、尾列、重开和幂等")

        source = "1. A\n   1. x\n   2. y\n2. B"
        file = sample("提升", source)
        put(p, 1, 6)
        key("Shift+Tab")
        assert text(p) == "1. A\n2. x\n   1. y\n3. B", text(p)
        key("Control+s")
        wait_for(lambda: file.read_bytes() == text(p).encode())
        wait_for(lambda: article.locator("li").count() == 4 and article.locator("ol ol > li").all_text_contents() == ["y"])
        key("Control+z")
        assert text(p) == source
        sample("提升到两位序号", "9. A\n   1. x\n      1. z\n   2. y\n10. B")
        put(p, 1, 6)
        key("Shift+Tab")
        wait_for(lambda: article.locator("ol ol > li").all_text_contents() == ["z", "y"])
        assert text(p) == "9. A\n10. x\n    1. z\n    2. y\n11. B"
        print("PASS 03 提升后相邻项的父子、编号、保存与撤销")

        source = "10. 项目\n11. 后项"
        sample("首项", source)
        put(p, 0, 4)
        key("Tab")
        assert text(p) == source and not Postil.active(p)["dirty"] and article.locator("pre").count() == 0
        put(p, 1, 4)
        key("Tab")
        wait_for(lambda: article.locator("ol ol li").count() == 1)
        print("PASS 04 首项缩进、后续项缩进")

        source = "kABCDEz\nkFGHIJz\nkLMNOPz"
        sample("列编辑", source)
        def coords(line, col):
            return ev(p, """(() => {const r = ed.view.coordsAtPos(ed.doc.line(a[0]).from+a[1]);
              return [r.left+0.5,(r.top+r.bottom)/2]})()""", [line, col])

        def rectangle():
            p.keyboard.down("Alt")
            p.mouse.move(*coords(1, 1))
            p.mouse.down()
            p.mouse.move(*coords(3, 6), steps=6)
            p.mouse.up()
            p.keyboard.up("Alt")
            assert ev(p, "ed.selectedText()") == "ABCDE\nFGHIJ\nLMNOP"

        put(p, 0, 0)
        rectangle()
        p.evaluate(r"""()=>{Object.defineProperty(navigator.clipboard,'read',{configurable:true,value:async()=>[]});
            Object.defineProperty(navigator.clipboard,'readText',{configurable:true,value:async()=>'A\r\nB\r\nC'})}""")
        key("Shift+F10")
        p.locator("#menu").get_by_text("粘贴", exact=True).click()
        wait_for(lambda: text(p) == "kAz\nkBz\nkCz")
        ev(p, "ed.focus()")
        key("Control+z")
        assert text(p) == source
        sample("键盘列粘贴", source)
        put(p, 0, 0)
        rectangle()
        ev(p, r"""(()=>{const dt=new DataTransfer();dt.setData('text/plain','A\nB\nC');
          ed.view.contentDOM.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))})()""")
        assert text(p) == "kAz\nkBz\nkCz"
        print("PASS 05 列选区、菜单和键盘分行粘贴、撤销")

        file = sample("坏图", "keep label")
        select(p, 0, 0, 10)
        bad = work / "截断.png"
        bad.write_bytes(b"\x89PNG\r\n\x1a\n")
        choose_image(bad)
        wait_for(lambda: "损坏" in p.locator("#toast").inner_text())
        assert text(p) == "keep label" and ev(p, "ed.selectedText()") == "keep label"
        assert not (work / "assets").exists() and not Postil.active(p)["dirty"]
        print("PASS 06 截断图片保持选区、原文和附件目录")

        def hold_reads(page):
            page.evaluate("""()=>{window.readers={};const read=FileReader.prototype.readAsDataURL;
              FileReader.prototype.readAsDataURL=function(file){window.readers[file.name]=()=>read.call(this,file)}}""")

        def release(name, page=p):
            page.wait_for_function("name => typeof window.readers[name] === 'function'", arg=name)
            page.evaluate("name=>window.readers[name]()", name)

        hold_reads(p)
        file = sample("保存时粘贴", "AB")
        put(p, 0, 1)
        paste_image("slow.png", PNG)
        key("Control+s")
        key("Control+w")
        assert Postil.active(p)["path"] == str(file)
        release("slow.png")
        wait_for(lambda: Postil.active(p)["path"] != str(file))
        saved = file.read_bytes().decode()
        link = re.fullmatch(r"A!\[图片\]\((.+?)\)B", saved)
        assert link and (work / link[1]).read_bytes() == base64.b64decode(PNG)
        file = sample("关闭时粘贴", "CD")
        put(p, 0, 1)
        paste_image("close.png", PNG)
        key("Control+w")
        release("close.png")
        dialog(p, "保存修改")
        answer(p, "cancel")
        assert Postil.active(p)["path"] == str(file) and Postil.active(p)["dirty"] and file.read_bytes() == b"CD"
        winfile = work / "干净窗口.md"
        winfile.write_bytes(b"EF")
        labels = set(app.windows())
        app.send("--new-window", str(winfile))
        windows = app.windows(2)
        other = windows[(set(windows) - labels).pop()]
        Postil.wait_loaded(other, winfile.name)
        other.evaluate("() => window.__postil.setMode('source')")
        wait_editor(other)
        put(other, 0, 1)
        hold_reads(other)
        paste_image("window.png", PNG, other)
        close_window(other)
        release("window.png", other)
        dialog(other, "保存修改")
        answer(other, "save")
        app.windows(1)
        assert re.fullmatch(rb"E!\[.+?\]\(.+?\.png\)F", winfile.read_bytes())
        print("PASS 07 保存、关标签和关窗口等待图片；单独关闭可取消")

        file = sample("图序", "AB")
        put(p, 0, 1)
        paste_image("first.png", PNG)
        paste_image("second.gif", GIF)
        release("first.png")
        release("second.gif")
        wait_for(lambda: text(p).count("![图片]") == 2)
        key("Control+s")
        wait_for(lambda: file.read_bytes() == text(p).encode())
        assets = re.findall(r"!\[图片\]\(([^)]+)\)", text(p))
        assert [(work / name).read_bytes() for name in assets] == [base64.b64decode(PNG), base64.b64decode(GIF)]
        print("PASS 08 连续粘贴顺序、保存字节")

        label = "字段]值[和\\"
        sample("链接", label)
        select(p, 0, 0, len(label))
        key("Control+k")
        assert ev(p, "ed.selectedText()") == "https://"
        url = "https://example.com/path"
        p.keyboard.insert_text(url)
        wait_for(lambda: article.locator("a").all_text_contents() == [label])
        assert article.locator("a").get_attribute("href") == url
        print("PASS 09 方括号、反斜杠与 URL 选区")

        file = sample("强调", "before foo after\r\n\r\n下一段\n结尾")
        for shortcut, tag in [("Control+b", "strong"), ("Control+i", "em")]:
            select(p, 0, 6, 5)
            key(shortcut)
            wait_for(lambda: article.locator(tag).all_text_contents() == ["foo"])
            key(shortcut)
            assert text(p).startswith("before foo after")
        select(p, 0, 0, len("before foo after\n\n下一段"))
        key("Control+b")
        wait_for(lambda: article.locator("strong").all_text_contents() == ["before foo after", "下一段"])
        key("Control+s")
        wait_for(lambda: file.read_bytes() == "**before foo after**\r\n\r\n**下一段**\n结尾".encode())
        key("Control+b")
        assert text(p) == "before foo after\n\n下一段\n结尾"
        print("PASS 10 首尾空白、跨段切换、预览和混合换行")

        sample("AVIF", "图")
        put(p, 0, 1)
        avif = bytearray(base64.b64decode(AVIF))
        for name, brand in [("兼容", b"mif1"), ("主品牌", b"avif")]:
            avif[8:12] = brand
            image = work / (name + ".avif")
            image.write_bytes(avif)
            choose_image(image)
            release(image.name)
            expected = 1 if name == "兼容" else 2
            wait_for(lambda: article.locator("img").evaluate_all("imgs=>imgs.filter(i=>i.naturalWidth===7&&i.naturalHeight===5).length") == expected)
        print("PASS 11 AVIF 兼容品牌和主品牌均可导入、显示")

        source = "　　现场记录"
        sample("中文标题", source)
        put(p, 0, 3)
        bar.get_by_role("combobox").select_option("h2")
        assert text(p) == "## " + source
        wait_for(lambda: article.locator("h2").count() == 1)
        key("Control+z")
        assert text(p) == source
        print("PASS 12 全角缩进、二级标题与撤销")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--work", required=True, type=Path)
    args = parser.parse_args()
    run(args.exe.resolve(), args.work.resolve())
