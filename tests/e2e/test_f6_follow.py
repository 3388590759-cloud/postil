"""F6-03～08，在真实桌面程序上验证工作区、三种提醒、改动阅读和跨进程历史。"""
import argparse
import json
from pathlib import Path
import time

from driver import Postil, ROOT, wait_for


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", required=True, type=Path)
    args = parser.parse_args()
    root = args.work / "project"
    nested = root / "sub"
    nested.mkdir(parents=True)
    main_doc = root / "读我.md"
    paragraphs = [f"原文第 {i} 段。" for i in range(110)]

    def write_body(parts):
        main_doc.write_text("\n\n".join(parts) + "\n", encoding="utf-8")

    write_body(paragraphs)
    (root / ".gitignore").write_text("*.skip.md\n", encoding="utf-8")
    (nested / ".gitignore").write_text("generated/\n*.tmp.md\n!keep.tmp.md\n", encoding="utf-8")
    app = Postil(args.exe, args.work / "data")

    def history(path):
        for p in (app.data_dir / "snapshots").glob("*.json"):
            data = json.loads(p.read_text(encoding="utf-8"))
            if Path(data["path"]) == path:
                return data
        return None

    def recent():
        return page.evaluate("async () => (await __TAURI__.core.invoke('recent_files',{limit:120})).map(f=>f.name)")

    def settings(**values):
        page.evaluate("(follow) => __postil.setSettings({follow})", values)

    def marks():
        return page.evaluate("""() => __postil.mgr.active().view.marks.items.map(i => ({
          kind:i.kind, seen:!!i.seen, line:i.line, text:i.node?.textContent }))""")

    try:
        app.launch(str(main_doc))
        page = next(iter(app.windows().values()))
        Postil.wait_loaded(page, main_doc.name)
        wait_for(lambda: history(main_doc) and history(main_doc)["read"])
        card = page.locator("#follow-notice")
        (nested / "未递归.md").touch()
        beside = root / "相邻.md"
        beside.write_text("相邻", encoding="utf-8")
        wait_for(lambda: card.is_visible() and beside.name in card.inner_text())
        page.emulate_media(media="print")
        assert not card.is_visible(), "打印不应带入新文件提醒"
        page.emulate_media(media="screen")
        assert "未递归.md" not in recent()
        page.locator("#follow-notice button").click()
        Postil.wait_loaded(page, beside.name)
        print("通过：默认仅监视直接父目录，提示卡可一键打开")

        app.send(str(root))
        wait_for(lambda: page.evaluate("() => __postil.mgr.workspace") == str(root))
        wait_for(lambda: history(nested / "未递归.md"))
        for path in [nested / "generated/a.md", nested / "bad.tmp.md", nested / "root.skip.md",
                     root / "node_modules/pkg/a.md", root / ".git/refs/a.md"]:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("忽略", encoding="utf-8")
        allowed = nested / "keep.tmp.md"
        allowed.write_text("新建", encoding="utf-8")
        wait_for(lambda: card.is_visible() and allowed.name in card.inner_text())
        names = recent()
        assert not {"a.md", "root.skip.md", "bad.tmp.md", "未递归.md"}.intersection(names), names
        wait_for(lambda: not card.is_visible(), timeout=10, what="8 秒后收入通知中心")
        page.locator("#sb-notices").click()
        page.locator("#menu .menu-item").filter(has_text=allowed.name).click()
        Postil.wait_loaded(page, allowed.name)
        settings(newFile="background")
        background = nested / "后台.md"
        background.write_text("后台", encoding="utf-8")
        wait_for(lambda: page.evaluate("(p)=>!!__postil.mgr.byPath(p)", str(background)))
        assert Postil.active(page)["path"] == str(allowed)
        settings(newFile="recent")
        recent_only = nested / "仅最近.md"
        recent_only.write_text("版本一", encoding="utf-8")
        wait_for(lambda: recent_only.name in recent())
        assert not page.evaluate("(p)=>!!__postil.mgr.byPath(p)", str(recent_only)) and not card.is_visible()
        recent_only.write_text("版本二", encoding="utf-8")
        wait_for(lambda: (history(recent_only) or {}).get("text") == "版本二")
        assert len(history(recent_only)["history"]) == 1
        print("通过：折叠工作区递归、嵌套忽略与否定规则、通知中心、后台打开、最近文件和未打开文档快照")

        app.send(str(main_doc))
        Postil.wait_loaded(page, main_doc.name)
        fresh = paragraphs.copy()
        fresh[35] = "已修改的段落"
        fresh.insert(65, "新增的段落")
        fresh.remove(paragraphs[90])
        write_body(fresh)
        wait_for(lambda: {i["kind"] for i in marks()} == {"add","modify","delete"})
        for kind, color in [("add", "36, 147, 90"), ("modify", "54, 131, 207"), ("delete", "203, 70, 70")]:
            marker = page.locator(f".doc.active .content [data-follow-kind~='{kind}']").first
            wait_for(lambda: color in marker.evaluate("n => getComputedStyle(n).boxShadow"), what=f"{kind} 的实际标记颜色")
        assert page.evaluate("()=>__postil.mgr.active().view.read.scrollTop") < 5
        assert page.locator(".tab.active").evaluate("e=>e.classList.contains('follow-unread')")
        page.keyboard.press("n")
        wait_for(lambda: page.evaluate("()=>__postil.mgr.active().view.read.scrollTop") > 200)
        time.sleep(.45)
        page.keyboard.press("n")
        time.sleep(1.65)
        current = marks()
        assert next(i for i in current if i["kind"] == "add")["seen"], current
        assert not next(i for i in current if i["kind"] == "modify")["seen"], current
        page.keyboard.press("Shift+n")
        wait_for(lambda: next(i for i in marks() if i["kind"] == "modify")["seen"])
        settings(jumpToFirst=True)
        fresh[3] = "启用自动跳转"
        write_body(fresh)
        wait_for(lambda: any(i["text"] == fresh[3] for i in marks()))
        assert page.evaluate("()=>__postil.mgr.active().view.read.scrollTop") < 300
        print("通过：增改删三色、标签圆点、双向跳转、连续可见满 1.5 秒消退和可选自动跳转")

        # 后台标签的可见计时暂停，再次显示时从头计时。
        app.send(str(beside))
        Postil.wait_loaded(page, beside.name)
        fresh[2] = "留在后台的改动"
        write_body(fresh)
        def background_marks():
            return page.evaluate("(p) => __postil.mgr.byPath(p).view.marks.items.map(i => [i.node?.textContent, !!i.seen])", str(main_doc))
        wait_for(lambda: [fresh[2], False] in background_marks())
        time.sleep(1.7)
        assert [fresh[2], False] in background_marks()
        app.send(str(main_doc))
        Postil.wait_loaded(page, main_doc.name)
        wait_for(lambda: [fresh[2], True] in background_marks())
        print("通过：后台标签保留未读标记，切回后重新计算可见停留")

        settings(autoReload=False, snapshotCount=2)
        for text in ["暂停期间甲","暂停期间乙","暂停期间丙"]:
            fresh[5] = text
            write_body(fresh)
            wait_for(lambda: text in (history(main_doc) or {}).get("text",""))
        assert page.locator(".doc.active .content").get_by_text("暂停期间丙").count() == 0
        wait_for(lambda: page.locator(".tab.active.follow-pending").count() == 1)
        assert len(history(main_doc)["history"]) == 2
        # 另一个窗口看到最新版，第一个窗口仍须和自己的旧基准比较。
        label = page.evaluate("()=>__postil.label")
        app.send("--new-window", str(main_doc))
        peer = next(p for k,p in app.windows(2).items() if k != label)
        Postil.wait_loaded(peer, main_doc.name)
        wait_for(lambda: history(main_doc)["read"]["hash"] == history(main_doc)["hash"])
        settings(autoReload=True)
        wait_for(lambda: any(i["text"] == "暂停期间丙" for i in marks()))
        peer.evaluate("() => {setTimeout(()=>__TAURI__.core.invoke('close_window',{merged:false}),50)}")
        app.windows(1)
        print("通过：暂停期间差异留存、数量裁剪，双窗口基准被裁剪后仍按实际所读版本比较")

        # 先实际读完当前改动，下一次启动才应该只报告退出后的那一处。
        while any(not item["seen"] for item in marks()):
            unseen = sum(not item["seen"] for item in marks())
            page.evaluate("""() => { const m=__postil.mgr.active().view.marks; m.jump(m.items.find(i=>!i.seen)); }""")
            wait_for(lambda: sum(not item["seen"] for item in marks()) < unseen)
        page.evaluate("()=>__postil.mgr.active().view.marks.writing")
        app.kill()
        fresh[1] = "应用退出后的改动"
        write_body(fresh)
        app.launch(str(main_doc))
        page = next(iter(app.windows().values()))
        Postil.wait_loaded(page, main_doc.name)
        summary = page.locator(".doc.active .follow-summary")
        wait_for(summary.is_visible)
        assert "以来有 1 处改动" in summary.inner_text() and any("应用退出后的改动" in i["text"] for i in marks())
        summary.get_by_role("button", name="逐个查看").click()
        assert not any("[js-error]" in line for line in app.log_text().splitlines())
        print("通过：重启后按持久阅读基准高亮、显示上次阅读时间并逐个查看")

        table = root / "表格.md"
        table.write_text("|编号|内容|\n|---|---|\n|1|初稿|\n|2|原文|\n", encoding="utf-8")
        app.send(str(table))
        Postil.wait_loaded(page, table.name)
        cells = page.locator(".doc.active tbody tr")
        table.write_text("|编号|内容|\n|---|---|\n|1|这是需要换行显示的中文长内容|\n|2|新文|\n", encoding="utf-8")
        wait_for(lambda: cells.nth(0).locator("td.wr").count() == 1 and "新文" in cells.nth(1).inner_text())
        table.write_text("|编号|内容|\n|---|---|\n|1|**加粗**|\n|2|新文|\n|3|新增行|\n", encoding="utf-8")
        wait_for(lambda: cells.count() == 3 and cells.nth(0).locator("strong").inner_text() == "加粗")
        assert cells.nth(0).locator("td.wr").count() == 0
        print("通过：多行表格的普通单元格、长内容换行、Markdown 格式与结构变更")
    finally:
        app.kill()


if __name__ == "__main__":
    main()
