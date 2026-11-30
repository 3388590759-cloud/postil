"""V0.7.6 最近文件的八项发布包回归，使用独立工作区和应用数据。"""
import argparse
import time
from pathlib import Path

from driver import Postil, wait_for
from test_f6_follow_regressions import Poll, snapshot
from test_f9 import recent_paths, write


def show_recent(app, doc):
    page = next(iter(app.windows(1).values()))
    Postil.wait_loaded(page, doc.name)
    page.evaluate("()=>__postil.setSettings({follow:{newFile:'recent'}})")
    page.evaluate("()=>__postil.run('recentFiles')")
    wait_for(lambda: str(doc) in recent_paths(page, "opened"))
    return page


def times(page, group="modified"):
    entries = page.evaluate("(group)=>__TAURI__.core.invoke('recent_files',{group,limit:100})", group)
    return {r["path"]: r["at"] for r in entries}


def local(exe, work):
    root = work / "project"
    main = root / "source.md"
    target = root / "keyboard.md"
    original = root / "CaseDoc.txt"
    control = root / "outside.csv"
    browse = root / "browse"
    peer_doc = work / "peer" / "peer.md"
    for path in [main, target, original, control, browse / "inside.md", peer_doc]:
        write(path, "original")
    app = Postil(exe, work / "data")
    try:
        app.launch(str(root), str(target), str(main))
        page = show_recent(app, main)
        wait_for(lambda: snapshot(app, original)[1])
        spelling = root / "CASEDOC.txt"
        original.rename(spelling)
        write(control, "control change")
        wait_for(lambda: str(control) in recent_paths(page, "modified"))
        assert str(spelling) not in times(page)
        write(spelling, "edited")
        wait_for(lambda: str(spelling) in recent_paths(page, "modified"))
        at = times(page)[str(spelling)]
        spelling.rename(original)
        wait_for(lambda: str(original) in recent_paths(page, "modified"))
        assert times(page)[str(original)] == at
        print("07 通过：大小写改名保留磁盘拼写和原修改时间")

        button = page.locator('.recent-section[data-group=opened] button').filter(has_text=target.name)
        box = button.bounding_box()
        page.mouse.move(box["x"] + 12, box["y"] + 9)
        page.mouse.down()
        write(control, "another change")
        wait_for(lambda: recent_paths(page, "modified")[0] == str(control))
        page.mouse.up()
        Postil.wait_loaded(page, target.name)
        print("08 通过：另一组刷新时松开鼠标仍可一次打开目标")

        page.evaluate("()=>__postil.run('newTab')")
        page.locator(".start.active .start-item.dir").filter(has_text=browse.name).click()
        wait_for(lambda: page.locator(".start.active .start-item").filter(has_text="inside.md").count())
        label = page.evaluate("()=>__postil.label")
        app.send("--new-window", str(peer_doc))
        peer = next(p for key, p in app.windows(2).items() if key != label)
        Postil.wait_loaded(peer, peer_doc.name)
        wait_for(lambda: recent_paths(page, "opened")[0] == str(peer_doc))
        start = page.locator(".start.active .start-sec").last.locator(".start-item")
        wait_for(lambda: start.first.get_attribute("title") == str(peer_doc))
        assert page.evaluate("()=>__postil.mgr.start.dir") == str(browse)
        blank = Postil.active(page)["id"]
        start.filter(has_text=main.name).click()
        Postil.wait_loaded(page, main.name)
        assert all(tab["id"] != blank for tab in Postil.snapshot(page)["tabs"])
        print("05 通过：起始页跨窗更新，工作区子目录保留")

        page.evaluate("(p)=>__postil.mgr.activatePath(p)", str(main))
        wait_for(lambda: recent_paths(page, "opened")[0] == str(main))
        old = times(page, "opened")[str(main)]
        peer.evaluate("(p)=>__postil.mgr.activatePath(p)", str(peer_doc))
        wait_for(lambda: recent_paths(page, "opened")[0] == str(peer_doc))
        new = root / "save-as.md"
        assert page.evaluate("(p)=>__postil.save({as:true,path:p})", str(new))
        wait_for(lambda: recent_paths(page, "opened")[0] == str(new))
        opened = times(page, "opened")
        assert opened[str(new)] > opened[str(peer_doc)] and opened[str(main)] == old
        print("06 通过：另存为使用新打开时间，原路径时间不变")

        victim = root / "archive.csv"
        write(victim, "file")
        wait_for(lambda: str(victim) in recent_paths(page, "modified"))
        row = page.locator('.recent-section[data-group=modified] button').filter(has_text=victim.name)
        page.evaluate("()=>{window.reviewToasts=[];new MutationObserver(()=>reviewToasts.push(document.querySelector('#toast').textContent)).observe(document.querySelector('#toast'),{childList:true,subtree:true})}")
        victim.unlink()
        victim.mkdir()
        # 立即点击已绘制的行，覆盖磁盘变化早于侧栏刷新的窗口。
        row.evaluate("e=>e.click()", timeout=300)
        wait_for(lambda: page.evaluate("()=>reviewToasts.some(t=>t.includes('不是文件'))"))
        wait_for(lambda: str(victim) not in recent_paths(page, "modified"))
        assert page.evaluate("()=>__postil.mgr.workspace") == str(root)
        assert Postil.active(page)["path"] == str(new)
        passive = root / "replaced.csv"
        write(passive, "file")
        wait_for(lambda: str(passive) in recent_paths(page, "modified"))
        passive.unlink()
        passive.mkdir()
        wait_for(lambda: str(passive) not in recent_paths(page, "modified"))
        print("02 通过：失效行拒绝打开、自动撤下，保留当前文档和工作区")
    finally:
        app.kill()


def polling(exe, work):
    root = work / "project"
    doc = work / "other" / "open.md"
    track = root / "track.csv"
    large = root / "truncated.log"
    write(doc, "doc")
    write(track, "existing")
    limit = 64 * 1024 * 1024
    with large.open("wb") as f:
        f.truncate(limit + 1)
    app = Poll(exe, work / "data")
    try:
        app.launch(str(root), str(doc))
        page = show_recent(app, doc)
        wait_for(lambda: snapshot(app, track)[1])
        write(track, "edited")
        wait_for(lambda: str(track) in recent_paths(page, "modified"))
        at = times(page)[str(track)]
        def persisted():
            data = app.read_json("file-state.json") or {}
            return {r["path"]: r["at"] for r in data.get("modified", [])}
        wait_for(lambda: persisted().get(str(track)) == at)
        away = root.with_name("offline")
        root.rename(away)
        wait_for(lambda: str(track) not in recent_paths(page, "modified"))
        assert persisted()[str(track)] == at
        away.rename(root)
        wait_for(lambda: str(track) in recent_paths(page, "modified"))
        assert times(page)[str(track)] == at
        track.unlink()
        wait_for(lambda: str(track) not in persisted() and str(track) not in recent_paths(page, "modified"))
        print("01 通过：工作区恢复即显示原时间，真实删除清除条目")

        oversize = root / "new-large.log"
        with oversize.open("wb") as f:
            f.truncate(limit + 1)
        write(large, "log after truncation")
        wait_for(lambda: str(large) in recent_paths(page, "modified"))
        assert str(oversize) not in times(page)
        page.locator('.recent-section[data-group=modified] button').filter(has_text=large.name).click()
        Postil.wait_loaded(page, large.name)
        assert Postil.active(page)["size"] == 20
        print("04 通过：超限日志缩小后可见可打开，超限新文件不进入列表")
    finally:
        app.kill()


def overlap(exe, work):
    root = work / "project"
    sub = root / "child"
    doc = root / "main.md"
    peer_doc = sub / "peer.md"
    write(doc, "main")
    write(peer_doc, "peer")
    class Mixed(Postil):
        def env(self):
            return dict(super().env(), POSTIL_POLL_DIR=str(sub), POSTIL_WATCH_POLL_MS="2000")
    app = Mixed(exe, work / "data")
    try:
        app.launch(str(root), str(doc))
        page = show_recent(app, doc)
        label = page.evaluate("()=>__postil.label")
        app.send("--new-window", str(peer_doc))
        peer = next(p for key, p in app.windows(2).items() if key != label)
        Postil.wait_loaded(peer, peer_doc.name)
        wait_for(lambda: Postil.active(peer)["watchMode"] == "poll")
        early = sub / "early.csv"
        later = root / "later.csv"
        write(early, "early")
        first = wait_for(lambda: times(page).get(str(early)))
        write(later, "later")
        ordered = [str(later), str(early)]
        wait_for(lambda: recent_paths(page, "modified")[:2] == ordered)
        time.sleep(4.3)
        assert recent_paths(page, "modified")[:2] == ordered and times(page)[str(early)] == first
        write(early, "real second write")
        wait_for(lambda: recent_paths(page, "modified")[0] == str(early))
        assert times(page)[str(early)] > times(page)[str(later)]
        print("03 通过：跨监视范围延迟发现不改排序，真实重写更新时间")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--work", required=True, type=Path)
    args = parser.parse_args()
    local(args.exe, args.work / "native")
    polling(args.exe, args.work / "poll")
    overlap(args.exe, args.work / "overlap")
