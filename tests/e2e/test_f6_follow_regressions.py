"""V0.7.4 的十二项跟随回归。仅操作 --work 下的文档和隔离数据。"""
import argparse
import json
import os
import time
from pathlib import Path

from driver import Postil, wait_for
from test_f6 import ExclusiveLock


def write(path, text):
    path.write_bytes(text.encode("utf-8"))


def snapshot(app, doc):
    for path in (app.data_dir / "snapshots").glob("*.json"):
        data = json.loads(path.read_bytes())
        if Path(data["path"]) == doc:
            return path, data
    return None, {}


def marks(page):
    return page.evaluate("""()=>__postil.mgr.active().view.marks.items.map(i=>({
        text:i.node?.textContent, seen:!!i.seen, kind:i.kind, tag:i.node?.tagName
    }))""")


def open_doc(app, page, doc):
    app.send(str(doc))
    Postil.wait_loaded(page, doc.name)


def close_peer(app, peer):
    peer.evaluate("()=>{setTimeout(()=>__TAURI__.core.invoke('close_window',{merged:false}),10)}")
    app.windows(1)


def native(exe, work):
    root = work / "CaseProject"
    sub = root / "sub"
    sub.mkdir(parents=True)
    main = root / "main.md"
    lines = [f"Paragraph {i}" for i in range(130)]
    write(main, "\n\n".join(lines))
    child = sub / "child.md"
    write(child, "child")
    hidden = sub / "hidden.md"
    write(hidden, "pre-existing")
    ignore = sub / ".gitignore"
    write(ignore, "hidden.md\n")
    app = Postil(exe, root / "AppData")
    try:
        app.launch(str(main))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, main.name)
        app.send(str(root.with_name("caseproject")))
        wait_for(lambda: snapshot(app, child)[1])
        private = app.data_dir / "private.md"
        write(private, "application data")
        control = sub / "control.md"
        write(control, "document")
        wait_for(lambda: snapshot(app, control)[1])
        assert not snapshot(app, private)[1]
        for f in (app.data_dir / "snapshots").glob("*.json"):
            assert not Path(json.loads(f.read_bytes())["path"]).is_relative_to(app.data_dir)
        print("01 通过：工作区大小写不同也排除应用数据及快照")

        lines[1], lines[-2] = "Changed head", "Changed tail"
        write(main, "\n\n".join(lines))
        wait_for(lambda: any(i["text"] == "Changed head" and i["seen"] for i in marks(page)))
        assert any(i["text"] == "Changed tail" and not i["seen"] for i in marks(page))
        page.keyboard.press("Control+w")
        wait_for(lambda: page.evaluate("(p)=>!__postil.mgr.byPath(p)", str(main)))
        open_doc(app, page, main)
        assert [i["text"] for i in marks(page)] == ["Changed tail"]
        app.kill()
        lines[65] = "Offline change"
        write(main, "\n\n".join(lines))
        app.launch(str(main))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, main.name)
        unread = {i["text"] for i in marks(page) if not i["seen"]}
        assert unread == {"Offline change", "Changed tail"}, unread
        print("02 通过：关闭和重启后保留未读块，合并退出期间的改动")

        case = root / "encoding.md"
        body = "中文甲组\n\n正常段落\n\nASCII\n\n中文乙组\n\nlast OLD"
        write(case, body)
        open_doc(app, page, case)
        label = page.evaluate("()=>__postil.label")
        app.send("--new-window", str(case))
        peer = next(p for k, p in app.windows(2).items() if k != label)
        Postil.wait_loaded(peer, case.name)
        peer.evaluate("()=>__postil.mgr.active().view.reload('GBK')")
        write(case, body.replace("last OLD", "last NEW"))
        for pg in (page, peer):
            wait_for(lambda: pg.evaluate("()=>__postil.mgr.active().view.baseText.endsWith('last NEW')"))
            assert [i["text"] for i in marks(pg)] == ["last NEW"], marks(pg)
        close_peer(app, peer)
        print("05 通过：不同解码窗口各标出唯一改动")

        for name, old, new, expected, tag in [
            ("paragraph", "A start\nremoved\nA tail\n\nUnrelated", "A start\nA tail\n\nUnrelated", "A start", "P"),
            ("html", "Earlier\n\n<div>HTML old</div>\n\nLater", "Earlier\n\n<div>HTML new</div>\n\nLater", "HTML new", "DIV"),
            ("siblings", "Earlier\n\n<div title='<div>'>first</div>\n<div>old</div>\n\nLater",
             "Earlier\n\n<div title='<div>'>first</div>\n<div>second changed</div>\n\nLater", "second changed", "DIV"),
        ]:
            doc = root / (name + ".md")
            write(doc, old)
            open_doc(app, page, doc)
            write(doc, new)
            wait_for(lambda: marks(page))
            item, = marks(page)
            assert expected in item["text"] and item["tag"] == tag, item
            if name == "paragraph":
                assert item["kind"] == "delete", item
                marker = page.locator('.doc.active [data-follow-kind~="delete"]')
                wait_for(lambda: "203, 70, 70" in marker.evaluate("n=>getComputedStyle(n).boxShadow"))
            page.keyboard.press("n")
            assert page.evaluate("()=>__postil.mgr.active().view.marks.index") == 0
        print("06、07 通过：段内删除和原生 HTML 的标记与跳转指向实际改动块")

        doc = root / "metadata.md"
        write(doc, "---\nname: Before\n---\n\n# Title\n")
        open_doc(app, page, doc)
        write(doc, "---\nname: After\n---\n\n# Title\n")
        wait_for(lambda: marks(page))
        details = page.locator(".doc.active details.front-matter")
        time.sleep(1.8)
        assert not details.evaluate("e=>e.open") and not marks(page)[0]["seen"]
        details.locator("summary").click()
        time.sleep(.8)
        details.locator("summary").click()
        time.sleep(.3)
        details.locator("summary").click()
        time.sleep(.85)
        assert not marks(page)[0]["seen"]
        wait_for(lambda: marks(page)[0]["seen"])
        print("08 通过：元数据只在展开后连续可见满 1.5 秒时算已读")

        large = root / "large.md"
        write(large, "a" * (5 * 1024 * 1024 + 1))
        open_doc(app, page, large)
        snap, _ = wait_for(lambda: snapshot(app, large) if snapshot(app, large)[1].get("read") else None)
        def stamp():
            st = snap.stat()
            return st.st_ino, st.st_mtime_ns
        before = stamp()
        for target in (doc, large, doc, large):
            open_doc(app, page, target)
        time.sleep(.3)
        assert stamp() == before
        # 普通已渲染文档仍更新轻量阅读时间。
        open_doc(app, page, doc)
        page.evaluate("()=>__postil.mgr.active().view.marks.writing")
        doc_snap, _ = snapshot(app, doc)
        progress = doc_snap.with_suffix(".read")
        at = json.loads(progress.read_bytes())["at"]
        inode = doc_snap.stat().st_ino
        open_doc(app, page, large)
        open_doc(app, page, doc)
        wait_for(lambda: json.loads(progress.read_bytes())["at"] > at)
        assert doc_snap.stat().st_ino == inode
        print("09 通过：四次切换未重写大快照，普通文档仍记录阅读时间")

        app.send(str(root))
        app.send("--new-window", str(child))
        windows = app.windows(2)
        peer = next(p for k,p in windows.items() if k != label)
        Postil.wait_loaded(peer, child.name)
        time.sleep(.6)
        def has_card(pg, path):
            card = pg.locator("#follow-notice")
            return card.is_visible() and path.name in card.inner_text()
        target = app.debug_state(page)["focus"][0]
        fresh = sub / "overlap.md"
        write(fresh, "new")
        wait_for(lambda: has_card(windows[target], fresh))
        time.sleep(.6)
        assert sum(has_card(pg, fresh) for pg in windows.values()) == 1
        page.evaluate("()=>__postil.setSettings({follow:{newFile:'background'}})")
        time.sleep(.4)
        other = sub / "background.md"
        target = app.debug_state(page)["focus"][0]
        write(other, "new")
        wait_for(lambda: windows[target].evaluate("(p)=>!!__postil.mgr.byPath(p)", str(other)))
        time.sleep(.6)
        assert sum(pg.evaluate("(p)=>!!__postil.mgr.byPath(p)", str(other)) for pg in windows.values()) == 1
        close_peer(app, peer)
        print("10 通过：重叠范围只在最近窗口提示或后台开一个标签")

        page.evaluate("()=>__postil.setSettings({follow:{newFile:'notify'}})")
        write(ignore, "# show hidden.md")
        wait_for(lambda: snapshot(app, hidden)[1])
        assert not has_card(page, hidden)
        fresh = sub / "after-rule.md"
        write(fresh, "truly new")
        wait_for(lambda: has_card(page, fresh))
        print("11 通过：放宽忽略规则只建立基准，真正新建的文件正常提示")
        fresh.unlink()
        wait_for(lambda: not has_card(page, fresh))
        fresh = sub / "expires.md"
        write(fresh, "created")
        wait_for(lambda: has_card(page, fresh))
        wait_for(lambda: not has_card(page, fresh), timeout=11)
        page.locator("#sb-notices").click()
        row = page.locator("#menu .menu-item").filter(has_text=fresh.name)
        assert row.is_visible()
        fresh.unlink()
        wait_for(lambda: not row.is_visible())
        assert not any("[js-error]" in line for line in app.log_text().splitlines())
        print("12 通过：删除后撤回提示卡和已打开通知中心的条目")
    finally:
        app.kill()


class Poll(Postil):
    def env(self):
        env = super().env()
        env.update(POSTIL_FORCE_POLL="1", POSTIL_WATCH_POLL_MS="200")
        return env


def polling(exe, work):
    root = work / "poll"
    root.mkdir()
    entry, closed = root / "open.md", root / "closed.md"
    write(entry, "entry")
    write(closed, "原版 A")
    app = Poll(exe, work / "poll-data")
    try:
        app.launch(str(entry))
        wait_for(lambda: snapshot(app, closed)[1].get("text") == "原版 A")
        stamp = closed.stat()
        temp = closed.with_suffix(".part")
        write(temp, "新版 B")
        os.utime(temp, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        os.replace(temp, closed)
        assert closed.stat().st_size == stamp.st_size and closed.stat().st_mtime_ns == stamp.st_mtime_ns
        wait_for(lambda: snapshot(app, closed)[1].get("text") == "新版 B")
        write(closed, "第三个版本 C")
        wait_for(lambda: snapshot(app, closed)[1].get("text") == "第三个版本 C")
        data = snapshot(app, closed)[1]
        versions = [data["text"]]
        for rev in reversed(data["history"]):
            buf = versions[-1].encode()
            for edit in reversed(rev["undo"]):
                buf = buf[:edit["start"]] + edit["text"].encode() + buf[edit["end"]:]
            versions.append(buf.decode())
        assert versions == ["第三个版本 C", "新版 B", "原版 A"], versions
        print("03 通过：轮询识别保留时间的等长替换，三个版本均可还原")
        with ExclusiveLock(closed) as lock:
            lock.write_all(b"changed while exclusively open")
            time.sleep(2)
        wait_for(lambda: snapshot(app, closed)[1].get("text") == "changed while exclusively open")
        print("04 通过：解除独占后无需再次写入即可更新快照")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    native(args.exe, args.work)
    polling(args.exe, args.work)
