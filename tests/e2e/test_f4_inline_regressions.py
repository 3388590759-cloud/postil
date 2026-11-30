"""V0.6.2 审查清单 01–23。对 --exe 指定的便携程序在隔离目录执行。"""

import argparse
import json
import msvcrt
import stat
import tempfile
import time
import traceback
from contextlib import contextmanager
from pathlib import Path

from driver import Postil, wait_for
from test_f4_inline import open_doc, sidecar, state


def note(cid="c_1", body="original"):
    return f"<!-- @postil id={cid} kind=comment status=open scope=block\n[Ann] {body}\n-->\n"


def write(p, text):
    p.write_bytes(text.encode("utf-8"))


def read(p):
    return p.read_bytes().decode("utf-8")


@contextmanager
def locked(path):
    with path.open("r+b") as f:
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        try:
            yield
        finally:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


class Case:
    def __init__(self, app, page, work):
        self.app, self.page, self.work = app, page, work
        self.ev = page.evaluate

    def doc(self, name, text):
        p = self.work / (name + ".md")
        write(p, text)
        open_doc(self.app, self.page, p)
        wait_for(lambda: self.ev("()=>window.__postil.cm().loaded"))
        return p

    def cmd(self, expr, arg=None):
        return self.ev("async a=>{const c=window.__postil.cm(),v=c.v;return " + expr + "}", arg)

    def switch(self, mode, ok=True):
        self.ev("m=>{window.pending=window.__postil.switchCommentStorage(m)}", mode)
        self.answer("storage-switch", "go")
        assert self.ev("()=>window.pending") is ok

    def answer(self, kind, action):
        wait_for(lambda: self.ev("()=>window.__postil.dialog()?.kind") == kind, what=kind)
        assert self.ev("a=>window.__postil.answer(a)", action)

    def split(self):
        self.ev("()=>window.__postil.setMode('split')")
        wait_for(lambda: self.ev("()=>!!window.__postil.editor()"))

    def append(self, text):
        self.cmd("v.editor.applyChange(v.editor.text().length,v.editor.text().length,a)", text)

    def save(self):
        return self.ev("()=>window.__postil.save()")

    def history(self):
        return [item["id"] for item in state(self.page)["history"]]

    def ids(self):
        return self.cmd("c.list.map(x=>x.id)")

    def add(self, body):
        return self.cmd("c.add({scope:'document',body:a})", body)


def case_01_closing_line_suffix(c):
    suffix = " 保留正文\r\nNext\r\n"
    for mode in ("reply", "delete", "migrate"):
        p = c.doc(mode, note().replace("\n", "\r\n").rstrip("\r\n") + suffix)
        c.switch("inline")
        if mode == "reply":
            assert c.cmd("c.reply('c_1','回复')")
            assert read(p).endswith("-->" + suffix)
        elif mode == "delete":
            assert c.cmd("c.remove('c_1')")
            assert read(p) == suffix
        else:
            c.switch("sidecar")
            assert read(p) == suffix


def case_02_concurrent_typing(c):
    p = c.doc("typing", note() + "Target\n")
    c.switch("inline")
    c.split()
    key = 0xCBF29CE484222325
    for b in str(p).lower().encode("utf8"):
        key = ((key ^ b) * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    with locked(c.app.data_dir / "locks" / f"doc-{key:016x}.lock"):
        c.ev("()=>{window.pending=window.__postil.cm().reply('c_1','on disk')}")
        time.sleep(0.12)
        c.append("FIRST INPUT")
    assert c.ev("async()=>!!(await window.pending)")
    assert c.cmd("v.dirty && v.editor.text().includes('FIRST INPUT')") and "FIRST INPUT" not in read(p)
    assert "on disk" in read(p)
    assert c.cmd("""(async()=>{const e=v.editor,action=c.reply('c_1','draft reply');
        await Promise.resolve();await Promise.resolve();
        e.applyChange(e.text().length,e.text().length,' SECOND INPUT');return !!(await action)})()""")
    assert c.save()
    for token in ("on disk", "draft reply", "FIRST INPUT SECOND INPUT"):
        assert token in read(p), token


def case_03_migration_lock(c):
    p = c.doc("migration", "body\n")
    cid = c.add("original note")
    prefs = c.app.data_dir / "locks" / "meta-prefs.lock"
    prefs.parent.mkdir(exist_ok=True)
    prefs.touch(exist_ok=True)
    with locked(prefs):
        c.ev("()=>{window.migration=window.__postil.switchCommentStorage('inline')}")
        c.answer("storage-switch", "go")
        wait_for(lambda: "original note" in read(p))
        with (sidecar(p).parent / ".lock").open("r+b") as f:
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                pass
            else:
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
                raise AssertionError("源文件交接期间旁路锁已释放")
        c.ev(
            """([path,id])=>{window.peer=window.__TAURI__.core.invoke('comments_apply',{
            path,ops:[{op:'reply',id,message:{id:'m_peer',author:{name:'Peer'},at:'2026-11-28T16:00:00Z',body:'PEER REPLY'}}]})}""",
            [str(p), cid],
        )
    assert c.ev("()=>window.migration")
    assert c.ev("async()=>!(await window.peer).missing?.length")
    assert "PEER REPLY" in read(p) and not sidecar(p).exists()


def case_04_open_code_fence(c):
    p = c.doc("fence", "# Examples\n\n```text\nunfinished\n")
    before = p.read_bytes()
    cid = c.add("PRIVATE REVIEW")
    original = sidecar(p).read_bytes()
    c.switch("inline", False)
    assert p.read_bytes() == before and sidecar(p).read_bytes() == original and cid in c.ids()
    assert not c.cmd("v.content.innerText.includes('PRIVATE REVIEW')")
    dst = c.work / "export.html"
    assert c.ev("p=>window.__postil.exportHtml(p)", str(dst)) and "PRIVATE REVIEW" not in read(dst)


def case_05_first_write_confirmation(c):
    p = c.work / "review.md"
    write(p, note() + "A\n")
    write(
        p.with_suffix(".review.md"),
        "---\npostil-review: 1\nfile: review.md\ngenerated: 2026-11-28T10:00:00Z\n---\n- [x] **c_1** 已完成\n",
    )
    original = p.read_bytes()
    open_doc(c.app, c.page, p)
    c.cmd("c.load()")
    assert p.read_bytes() == original
    p = c.doc("restore", note() + note("c_2") + "A\n")
    wait_for(lambda: len(c.ids()) == 2)
    write(p, note("c_2") + "A\n")
    wait_for(lambda: c.history() == ["c_1"])
    for choice in ("cancel", "confirm"):
        c.ev("()=>{window.__postil.openCommentHistory()}")
        c.page.click(".dlg-inline-history [data-hist-act=restore]")
        c.answer("inline-confirm", choice)
        if choice == "cancel":
            assert "id=c_1 " not in read(p) and c.history() == ["c_1"]
        else:
            wait_for(lambda: "id=c_1 " in read(p))


def case_06_draft_history_restore(c):
    p = c.doc("history", note() + note("c_2") + "A\n")
    c.switch("inline")
    write(p, note("c_2") + "A\n")
    wait_for(lambda: c.history() == ["c_1"])
    c.split()
    c.append("draft")
    assert c.cmd("c.restoreHistory('c_1')") and c.history() == ["c_1"]
    c.cmd("v.editor.undo()")
    assert "id=c_1 " not in c.cmd("v.editor.text()") and c.history() == ["c_1"]
    assert c.cmd("c.restoreHistory('c_1')")
    p.chmod(stat.S_IREAD)
    try:
        c.ev("()=>{window.failedSave=window.__postil.save()}")
        wait_for(lambda: c.ev("()=>!!window.__postil.dialog()"))
        dialog = c.ev("()=>window.__postil.dialog()")
        c.ev("a=>window.__postil.answer(a)", "cancel" if "cancel" in dialog["buttons"] else "ok")
        assert not c.ev("()=>window.failedSave")
        assert "id=c_1 " not in read(p) and c.history() == ["c_1"]
    finally:
        p.chmod(stat.S_IREAD | stat.S_IWRITE)
    c.page.keyboard.press("Control+w")
    wait_for(lambda: c.ev("()=>!!window.__postil.dialog()"))
    c.ev("()=>window.__postil.answer('discard')")
    open_doc(c.app, c.page, p)
    wait_for(lambda: c.history() == ["c_1"])
    c.split()
    c.append("final")
    assert c.cmd("c.restoreHistory('c_1')") and c.save()
    assert "id=c_1 " in read(p) and not c.history()


def case_07_forced_encoding(c):
    p = c.doc("gbk", "plain ASCII\r\n")
    c.cmd("v.reload('GBK')")
    c.switch("inline")
    assert c.add("中文测试")
    assert "中文测试" in p.read_bytes().decode("gbk") and c.cmd("v.data.encoding") == "GBK"
    external = b"\xef\xbb\xbf" + "外部内容".encode()
    p.write_bytes(external)
    assert not c.add("拒绝旧编码写入")
    assert p.read_bytes() == external


def case_08_last_external_removal(c):
    for name, offline in (("one", False), ("closed", True)):
        p = c.doc(name, note() + "A\n")
        wait_for(lambda: c.ids() == ["c_1"])
        if offline:
            c.page.keyboard.press("Control+w")
            wait_for(lambda path=str(p): c.cmd("v.tab.path") != path)
        write(p, "A\n")
        if offline:
            open_doc(c.app, c.page, p)
        wait_for(lambda: c.history() == ["c_1"])
        assert not c.ids()


def case_09_review_read_baseline(c):
    p = c.doc("paired", note() + note("c_2") + "A\n")
    c.switch("inline")
    assert c.cmd("c.writeReview()")["status"] == "written"
    write(p, note("c_2") + "A\n")
    wait_for(lambda: c.history() == ["c_1"])
    assert c.ids() == ["c_2"]


def case_10_stale_target(c):
    p = c.doc("stale", "# A\n\n# B\n\n# C\n")
    c.switch("inline")
    original_hash = c.cmd("v.baseHash")
    anchor = c.cmd("c.anchorForBlock(v.content.querySelectorAll('h1')[1])")
    write(p, "# Before\n\n" + read(p))
    # 模拟在自动重载前点下提交，固定请求实际携带的旧指纹。
    args = {
        "path": str(p),
        "expectHash": original_hash,
        "ops": [
            {
                "op": "upsert",
                "comment": {
                    "id": "c_b",
                    "scope": "block",
                    "anchor": anchor,
                    "thread": [{"id": "m_b", "body": "about B", "author": {"name": "A"}}],
                },
            }
        ],
    }
    c.ev("a=>window.__TAURI__.core.invoke('comments_apply',a)", args)
    assert "-->\n# B\n" in read(p)
    write(p, "# B\n\n# B\n")
    previous = p.read_bytes()
    assert c.ev("a=>window.__TAURI__.core.invoke('comments_apply',a).then(()=>false,()=>true)", args)
    assert p.read_bytes() == previous


def case_11_restore_location(c):
    p = c.doc("restored-location", note() + "# A\n\n# B\n\n# C\n\n# D\n")
    c.switch("inline")
    write(p, "# A\n\n# B\n\n# C\n\n# D\n")
    wait_for(lambda: c.history() == ["c_1"])
    assert c.cmd("c.restoreHistory('c_1')") and "-->\n# A" in read(p)


def case_12_repeated_quote(c):
    for name, word in (("repeat", "one"), ("zh", "相同")):
        text = f"compare {word} with {word}."
        c.doc(name, text + "\n")
        cid = c.cmd(
            """(()=>{const n=v.content.querySelector('p').firstChild,r=new Range();
            const i=n.textContent.lastIndexOf(a);r.setStart(n,i);r.setEnd(n,i+a.length);
            return c.add({scope:'range',body:'second',anchor:c.anchorForRange(r).anchor})})()""",
            word,
        )

        def offset(comment_id):
            return c.cmd("(c.relocate(),c.loc.get(a)?.range?.startOffset)", comment_id)

        assert offset(cid) == text.rfind(word)
        c.switch("inline")
        assert offset(cid) == text.rfind(word)


def case_13_line_endings(c):
    lines = [
        "# A",
        "",
        "<!-- @postil id=c_cr kind=suggestion status=open",
        "quote: original",
        "replace: adjusted",
        "[Ann] please update",
        "[Bob] agreed",
        "-->",
        "original",
    ]
    for i, seps in enumerate([["\n"], ["\r\n"], ["\r"], ["\r", "\n", "\r\n"]]):
        p = c.doc(f"eol{i}", "".join(line + seps[j % len(seps)] for j, line in enumerate(lines)))
        wait_for(lambda: c.ids() == ["c_cr"])
        item = c.cmd("c.list[0]")
        assert item["anchor"]["quote"] == "original" and item["suggestion"]["replace"] == "adjusted"
        assert [m["body"] for m in item["thread"]] == ["please update", "agreed"]
        c.switch("sidecar")
        assert json.loads(sidecar(p).read_bytes())["comments"][0]["suggestion"]["replace"] == "adjusted"


def case_14_migration_rollback(c):
    p = c.doc("readonly", note() + "body\n")
    p.chmod(stat.S_IREAD)
    try:
        c.switch("sidecar", False)
        assert not sidecar(p).exists() and "id=c_1 " in read(p)
    finally:
        p.chmod(stat.S_IWRITE | stat.S_IREAD)
    c.switch("sidecar")
    before = p.read_bytes()
    with sidecar(p).open("rb"):
        c.switch("inline", False)
        assert sidecar(p).is_file() and p.read_bytes() == before
    c.switch("inline")
    assert "id=c_1 " in read(p) and not sidecar(p).exists()
    c.cmd("v.reload(null)")
    assert c.cmd("c.storage") == "inline"


def case_15_sidecar_choice(c):
    p = c.doc("choice", note() + "body\n")
    original = p.read_bytes()
    for choice in ("cancel", "go"):
        c.ev("()=>{window.result=window.__postil.cm().add({scope:'document',body:'new opinion'})}")
        c.answer("inline-confirm", "sidecar")
        c.answer("storage-switch", choice)
        cid = c.ev("()=>window.result")
        if choice == "cancel":
            assert not cid and p.read_bytes() == original and not sidecar(p).exists()
        else:
            assert cid and len(c.ids()) == 2 and read(p) == "body\n"


def case_16_draft_review_sync(c):
    p = c.doc("status", note() + "body\n")
    c.switch("inline")
    rp = Path(c.cmd("c.writeReview()")["path"])
    c.split()
    c.append("edit")
    assert c.cmd("c.resolve('c_1','done')") and c.save()
    assert "- [x] **c_1**" in read(rp) and "status=resolved" in read(p)
    c.append("more")
    assert c.cmd("c.reopen('c_1')") and c.save()
    assert "- [ ] **c_1**" in read(rp) and "status=open" in read(p)
    c.append("discard")
    assert c.cmd("c.resolve('c_1','discarded')")
    c.page.keyboard.press("Control+w")
    wait_for(lambda: c.ev("()=>!!window.__postil.dialog()"))
    c.ev("()=>window.__postil.answer('discard')")
    assert "- [ ] **c_1**" in read(rp) and "status=open" in read(p)


def case_17_anonymous_identity(c):
    a, b = "<!-- @postil [Ann] First -->\n", "<!-- @postil [Bob] Second -->\n"
    p = c.doc("handwritten", a + b + "body\n")
    wait_for(lambda: len(c.ids()) == 2)
    first, second = c.ids()
    write(p, b + "body\n")
    wait_for(lambda: c.ids() == [second])
    assert c.history() == [first]


def case_18_untouched_comments(c):
    raw = "<!-- @postil [Ann] simple hand written -->\r\nTarget\r\n\r\n"
    p = c.doc("unchanged", raw + note("c_2") + "Other\n")
    c.switch("inline")
    assert c.cmd("c.reply('c_2','second only')")
    assert p.read_bytes().startswith(raw.encode())


def case_19_explicit_sidecar(c):
    c.doc("preference", "body\n")
    assert c.ev("()=>window.__postil.switchCommentStorage('sidecar')")
    c.split()
    c.append("\n" + note() + "target\n")
    c.cmd("c.syncLiveDraft()")
    assert c.cmd("c.storageExplicit && c.storage==='sidecar' && !c.list.length")


def case_20_trailing_separators(c):
    for i, ending in enumerate(["", "\n", "\n\n", "\r\n", "\r\n\r\n\r\n", "\r"]):
        p = c.doc(f"end{i}", "body" + ending)
        before = p.read_bytes()
        assert c.add("first") and c.add("second")
        c.switch("inline")
        c.switch("sidecar")
        assert p.read_bytes() == before, (ending, p.read_bytes())


def case_21_sidecar_metadata(c):
    p = c.doc("metadata", "document\n")
    assert c.add("original message")
    obj = json.loads(sidecar(p).read_bytes())
    cm = obj["comments"][0]
    cm["externalIssue"] = "issue-42"
    msg = cm["thread"][0]
    msg["at"] = "2026-11-27T05:31:17.124Z"
    msg["editedAt"] = "2026-11-27T05:32:18.999Z"
    msg["_bodyHash"] = "retained extension"
    cm["thread"].append({"id": "m_no_time", "author": {"name": "Reviewer"}, "body": "undated reply"})
    write(sidecar(p), json.dumps(obj))
    c.switch("inline")
    c.switch("sidecar")
    returned = json.loads(sidecar(p).read_bytes())["comments"][0]
    assert returned == cm, (returned, cm)
    c.switch("inline")
    write(p, read(p).replace("original message", "external revision"))
    wait_for(lambda: c.cmd("c.list[0].thread[0].body") == "external revision")
    assert c.cmd("c.list[0].thread[0].id") == msg["id"]
    # 旧阅读器会给原先无时间的消息补时间，回读时仍应保持消息 ID。
    write(p, read(p).replace("[Reviewer] undated reply", "[Reviewer 2026-11-28 10:00] undated reply"))
    wait_for(lambda: c.cmd("c.list[0].thread[1].at?.startsWith('2026-11-28T10:00')"))
    assert c.cmd("c.list[0].thread[1].id") == "m_no_time"



def case_22_editor_undo(c):
    p = c.doc("undo", note() + "body\n")
    c.switch("inline")
    c.split()
    c.append("saved input")
    assert c.save() and c.cmd("v.editor.canUndo()")
    assert c.cmd("c.reply('c_1','ordinary reply')")
    c.cmd("v.editor.undo()")
    assert c.cmd("v.dirty && !v.editor.text().includes('saved input') && v.editor.text().includes('ordinary reply')")
    assert c.save() and "ordinary reply" in read(p) and "saved input" not in read(p)


def case_23_unicode_message_id(c):
    cid = "采购审核记录" * 5
    p = c.doc("unicode", note(cid) + "正文\n")
    c.switch("inline")
    assert c.cmd("c.reply(a,'复核通过')", cid)
    c.cmd("v.reload(null)")
    wait_for(lambda: c.ids() == [cid])
    assert c.cmd("c.list[0].thread.at(-1).body") == "复核通过" and "复核通过" in read(p)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, default=None)
    parser.add_argument("--cases", type=int, nargs="*", default=list(range(1, 24)))
    args = parser.parse_args()
    root = args.work or Path(tempfile.mkdtemp(prefix="postil-inline-fixes-"))
    root.mkdir(parents=True, exist_ok=True)
    results = {}
    tests = (
        case_01_closing_line_suffix,
        case_02_concurrent_typing,
        case_03_migration_lock,
        case_04_open_code_fence,
        case_05_first_write_confirmation,
        case_06_draft_history_restore,
        case_07_forced_encoding,
        case_08_last_external_removal,
        case_09_review_read_baseline,
        case_10_stale_target,
        case_11_restore_location,
        case_12_repeated_quote,
        case_13_line_endings,
        case_14_migration_rollback,
        case_15_sidecar_choice,
        case_16_draft_review_sync,
        case_17_anonymous_identity,
        case_18_untouched_comments,
        case_19_explicit_sidecar,
        case_20_trailing_separators,
        case_21_sidecar_metadata,
        case_22_editor_undo,
        case_23_unicode_message_id,
    )
    for number in args.cases:
        work = Path(tempfile.mkdtemp(prefix=f"{number:02d}-", dir=root))
        app = Postil(args.exe, work / "data")
        try:
            seed = work / "start.md"
            write(seed, "# Start\n")
            app.launch(str(seed))
            page = next(iter(app.windows(1).values()))
            tests[number - 1](Case(app, page, work))
            results[number] = "PASS"
        except Exception:  # noqa: BLE001 — 逐项留存错误，继续其余独立场景
            results[number] = traceback.format_exc()
        finally:
            app.kill()
        print(f"{number:02d} {results[number]}", flush=True)
        (root / "result.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    raise SystemExit(0 if all(v == "PASS" for v in results.values()) else 1)


if __name__ == "__main__":
    main()
