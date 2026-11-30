"""V0.6.4 的 25 项审查回归。使用候选便携包和独立测试目录。"""
import argparse
import ctypes
import json
import msvcrt
import os
import subprocess
import threading
import time
import tomllib
from multiprocessing.connection import Listener
from pathlib import Path

import test_f5_mcp as f5
from driver import CREATE_NO_WINDOW, Postil


def invoke(page, name, args):
    return page.evaluate("([name,args])=>window.__TAURI_INTERNALS__.invoke(name,args)", [name, args])


def test_pipe_timeout(app):
    # 专用数据目录对应的测试端只接受一次请求，模拟已有连接迟迟没有回执。
    session = ctypes.c_uint32()
    assert ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(session))
    key = str(app.data_dir).replace("/", "\\").rstrip("\\").lower() + "|" + os.environ["USERNAME"].lower()
    hash_value = 0xcbf29ce484222325
    for byte in key.encode():
        hash_value = ((hash_value ^ byte) * 0x100000001b3) & 0xffffffffffffffff
    address = rf"\\.\pipe\postil-{session.value}-{hash_value:016x}"
    # 小请求可全部送入缓冲区，较长的文本请求还要等待接收方继续读；
    # 两种 I/O 停顿都必须受工具已有的截止时间约束。
    sample = f5.DOCS / "pipe-io.txt"
    sample.write_text("本地管道交互测试\n" * 5000, encoding="utf-8")
    for tool, args, limit in [
        ("get_reader_context", {}, 6),
        ("validate_document", {"path": str(sample)}, 10),
    ]:
        release = threading.Event()
        with Listener(address, family="AF_PIPE") as listener:
            def delay_reply():
                with listener.accept():
                    release.wait(14)

            worker = threading.Thread(target=delay_reply, daemon=True)
            worker.start()
            try:
                with f5.McpClient(app.exe, app.env()) as cli:
                    start = time.monotonic()
                    ok, res = cli.call_tool(tool, args)
                    assert not ok and "超时" in str(res) and time.monotonic() - start < limit, res
            finally:
                release.set()
                worker.join(2)
        assert not worker.is_alive()
    sample.unlink()


def run(exe, work):
    docs = work / "docs"
    docs.mkdir(parents=True)
    f5.DOCS = docs
    app = Postil(exe, work / "data")
    passed = set()

    def checked(*nums):
        passed.update(nums)
        print("PASS", ", ".join(f"{n:02}" for n in nums), flush=True)

    def put(name, contents):
        path = docs / name
        path.write_bytes(contents.encode("utf-8"))
        return path

    def generate_review(path):
        result = subprocess.run([exe, "review", str(path), "--format", "review-md"], env=app.env(),
                                capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
        assert result.returncode == 0, result.stderr
        review = path.with_suffix(".review.md")
        text = review.read_text(encoding="utf-8")
        assert "- [ ]" in text
        review.write_text(text.replace("- [ ]", "- [x]"), encoding="utf-8")
        return review

    test_pipe_timeout(app)
    checked(24)
    with f5.McpClient(exe, app.env(), client_name="codex") as cli:
        def call(tool, path, expected=True, **args):
            ok, result = cli.call_tool(tool, {"path": str(path), **args})
            assert ok == expected, (tool, result)
            return result

        def comments(path):
            return call("get_comments", path, status="all")["comments"]

        def validate(path):
            return call("validate_document", path)

        # 只在本套件自己的文档目录里生成 Windows 目录别名。
        real = docs / "source"
        real.mkdir()
        target = put("source/sample.md", "# sample")
        alias = docs / "alias"
        cmd = subprocess.run(["cmd", "/d", "/c", "mklink", "/J", str(alias), str(real)],
                             capture_output=True, creationflags=CREATE_NO_WINDOW)
        assert cmd.returncode == 0, cmd.stdout
        indirect = alias / target.name
        result = call("add_comment", indirect, body="test")
        assert Path(result["path"]) == target and comments(target)[0]["id"] == result["id"]
        ok, listing = cli.call_tool("list_documents", {"root": str(docs)})
        assert ok and [Path(d["path"]) for d in listing["documents"]] == [target], listing
        call("get_comments", target.parent / ".postil" / "sample.md.comments.json", expected=False)
        checked(4)
        deep = real.joinpath(*["nested"] * 14)
        deep.mkdir(parents=True)
        (deep / "doc.md").write_text("# D", encoding="utf-8")
        ok, listing = cli.call_tool("list_documents", {"root": str(real)})
        assert ok and listing["truncated"] is True
        checked(15)
        masked = put("masked.md", "# Doc\n\n<!-- @postil id=c_1 kind=comment status=open\nquote: TARGET\n"
                     "[林工 2026-11-28 15:00] 中文评语🍀\n-->\n" + "1234567890" * 15 + "TARGET\n")
        item = comments(masked)[0]
        assert (item["quote"], item["line"], item["anchorStatus"]) == ("TARGET", 7, "exact"), item
        checked(10)

        status = put("progress.md", "# Plan\n\nBody\n")
        cid = call("add_comment", status, body="test")["id"]
        review = generate_review(status)
        lock = docs / ".postil/.lock"
        with lock.open("r+b") as held:
            msvcrt.locking(held.fileno(), msvcrt.LK_NBLCK, 1)
            try:
                call("get_comments", status, expected=False)
                res = cli.request("resources/read", {"uri": f5.comments_uri(status)})
                assert "error" in res, res
            finally:
                held.seek(0)
                msvcrt.locking(held.fileno(), msvcrt.LK_UNLCK, 1)
        assert comments(status)[0]["status"] == "resolved"
        checked(7)
        tools = cli.request("tools/list")["result"]["tools"]
        assert not next(t for t in tools if t["name"] == "get_comments")["annotations"].get("readOnlyHint", False)
        checked(8)
        call("reopen_comment", status, id=cid)
        generate_review(status)
        call("reopen_comment", status, id=cid)
        assert "- [x]" not in review.read_text(encoding="utf-8") and comments(status)[0]["status"] == "open"
        checked(6)
        call("resolve_comment", status, id=cid, note="首位处理人")
        original = comments(status)[0]
        with f5.McpClient(exe, app.env(), client_name="cursor") as second:
            assert second.call_tool("resolve_comment", {"path": str(status), "id": cid})[0]
        assert comments(status)[0] == original
        checked(5)

        dup = put("dupe.md", "# 正文\n\nAB **X** CD\n\nAB X CD\n")
        call("add_comment", dup, expected=False, kind="suggestion", body="修改", replace="OK",
             anchor={"line": 3, "quote": "AB X CD"})
        assert comments(dup) == [] and dup.read_bytes().endswith(b"AB X CD\n")
        checked(3)
        call("add_comment", dup, expected=False, kind="suggestion", body="修改", replace="OK", anchor={"line": 5})
        assert comments(dup) == []
        call("add_comment", dup, kind="suggestion", body="修改", replace="OK", anchor={"line": 5, "quote": "AB X CD"})
        legacy = put("legacy-suggestion.md", "# Legacy\n\nOld text.\n")
        legacy_id = call("add_comment", legacy, body="旧卡片", anchor={"line": 3})["id"]
        side = docs / ".postil/legacy-suggestion.md.comments.json"
        data = json.loads(side.read_text(encoding="utf-8"))
        data["comments"][0].update(kind="suggestion", suggestion={"replace":"New text."})
        side.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        fences = put("head.md", "# Real\n\n````markdown\n```text\n# Demo\n```\n````\n\n## Actual\n")
        call("add_comment", fences, expected=False, body="test", anchor={"heading": "Demo"})
        assert call("add_comment", fences, body="test", anchor={"heading": "Actual"})["line"] == 9
        checked(23)

        ref = put("ref.md", "[说明][id]\n![图片][]\n[id]\n\n[id]: missing.md\n[图片]: missing.png\n")
        issues = validate(ref)["issues"]
        assert [(i["line"], i["type"]) for i in issues] == [(1,"broken-link"),(2,"missing-image"),(3,"broken-link")], issues
        checked(19)
        title = put("title.md", "目录\n====\n\n章节\n----\n\n[目录](#目录) [章节](#章节)\n")
        assert validate(title)["issues"] == []
        other = put("other-title.md", "[跨文档](title.md#章节)\n")
        assert validate(other)["issues"] == []
        checked(20)
        for eol in ("\r\n", "\n", "\r"):
            doc = put("eol.md", eol.join(["# A", "", "### B", "", "[附件](missing.md)"]))
            issues = validate(doc)["issues"]
            assert [(i["line"], i["type"]) for i in issues] == [(3,"heading-skip"),(5,"broken-link")], issues
        checked(21)
        math_ok = put("block.md", "# Formula\n\n$$x+1\n$$\n")
        assert validate(math_ok)["issues"] == []
        checked(22)

        space = put("space.md", "# Body\n\nA + B\n")
        sid = call("add_comment", space, kind="suggestion", body="去空格", anchor={"quote": " + "}, replace="+")["id"]
        assert comments(space)[0]["originalQuote"] == " + "
        draft = put("draft.md","# H\n\nTarget text.\n")
        call("add_comment", draft, body="test", anchor={"quote":"Target text."})
        try:
            app.launch(str(draft))
            page = next(iter(app.windows(1).values()))
            Postil.wait_loaded(page, draft.name)
            page.evaluate("()=>window.__postil.setMode('split')")
            page.wait_for_function("()=>!!window.__postil.mgr.active().view.editor")
            page.evaluate("()=>window.__postil.mgr.active().view.editor.applyChange(0,0,'Draft\\n\\n')")
            assert comments(draft)[0]["line"] == 3 and page.evaluate("()=>window.__postil.active().dirty")
            checked(9)
            call("open_document", space, mode="read")
            page.wait_for_function("id=>window.__postil.mgr.active()?.view?.cmts.byId(id)",arg=sid)
            assert page.evaluate("id=>window.__postil.mgr.active().view.cmts.applySuggestion(id)",sid)
            assert "A+B" in page.evaluate("()=>window.__postil.editor().text") and comments(space)[0]["status"] == "resolved"
            checked(11)
            call("open_document", legacy, mode="read")
            page.wait_for_function("id=>window.__postil.mgr.active()?.view?.cmts.byId(id)", arg=legacy_id)
            assert page.evaluate("""async id=>{
                const cm=window.__postil.mgr.active().view.cmts;
                const c=cm.byId(id);
                await cm.reanchor(id,{...c.anchor,quote:'Old text.',line:3,endLine:3},'range');
                return cm.applySuggestion(id);
            }""",legacy_id)
            assert "New text." in page.evaluate("()=>window.__postil.editor().text")
            checked(12)
            call("open_document", title, heading="章节")
            call("open_document", title, expected=False, heading="Missing")
            call("open_document", title, expected=False, comment_id="missing")
            checked(13)
            broken = put("broken-side.md", "# Broken comments")
            (docs / ".postil/broken-side.md.comments.json").write_text("{", encoding="utf-8")
            call("open_document", broken, mode="read")
            assert "error" in cli.request("resources/read", {"uri": f5.comments_uri(broken)})
            resources = cli.request("resources/list")["result"]["resources"]
            assert f5.comments_uri(broken) not in {r["uri"] for r in resources}
            assert f5.comments_uri(title) not in {r["uri"] for r in resources}
            assert any(r["name"].startswith(space.name) for r in resources)
            checked(25)
            diagram = put("mm.md", "```mermaid\nnotARealDiagram abc\n````\n")
            report = validate(diagram)
            assert report["rendererChecked"] and any(i["type"]=="mermaid" for i in report["issues"]),report
            checked(16)
            formula = put("fmath.md", "```math\n\\frac{\n```\n")
            report = validate(formula)
            assert report["rendererChecked"] and any(i["type"]=="katex" for i in report["issues"]),report
            checked(17)
            hidden = put("hidden.md", "# H\n\n<!-- @postil id=c_a scope=document\n[林工 2026-11-28 15:00] $\\badCommand{x}$\n-->\n"
                         "<!-- [隐藏](unused.md) --> [显示](missing.md)\n")
            issues = validate(hidden)["issues"]
            assert [(i["line"],i["type"]) for i in issues] == [(6,"broken-link")], issues
            checked(18)
            # 原文模式的审阅同步和重开会连续两次原子替换同一文档。
            inline = put("inline-status.md", "# Original\n\n正文 A + B。\n")
            invoke(page, "comments_set_file_storage", {"path": str(inline), "mode": "inline", "confirmed": True})
            inline_id = call("add_comment", inline, body="核对", anchor={"quote": "正文"})["id"]
            inline_review = generate_review(inline)
            call("reopen_comment", inline, id=inline_id)
            assert "- [x]" not in inline_review.read_text(encoding="utf-8")
            assert comments(inline)[0]["status"] == "open"
            call("resolve_comment", inline, id=inline_id, note="首份原文说明")
            resolved_bytes = inline.read_bytes()
            call("resolve_comment", inline, id=inline_id, note="重复提交")
            assert inline.read_bytes() == resolved_bytes
            suggestion = call("add_comment", inline, kind="suggestion", body="去空格",
                              anchor={"quote": " + "}, replace="+")["id"]
            call("open_document", inline, mode="read")
            page.wait_for_function("id=>window.__postil.mgr.active()?.view?.cmts.byId(id)",arg=suggestion)
            assert page.evaluate("id=>window.__postil.mgr.active().view.cmts.applySuggestion(id)", suggestion)
            assert "正文 A+B。" in page.evaluate("()=>window.__postil.editor().text")
            config_cases(page, app, checked)
        finally:
            app.kill()
    assert passed == set(range(1, 26)), sorted(set(range(1,26)) - passed)
    print("25/25 通过", flush=True)


def config_cases(page, app, checked):
    home = app.data_dir / "ai-home"
    cfg = home / ".codex/config.toml"
    cfg.parent.mkdir(parents=True,exist_ok=True)
    def preview(tool):
        return invoke(page,"ai_mcp_preview",{"toolId":tool,"action":"install"})
    def apply(tool, view):
        return invoke(page,"ai_mcp_apply",{"toolId":tool,"action":"install","expectHash":view["expectHash"]})
    def status(tool):
        return next(t for t in invoke(page,"ai_mcp_status",{})["tools"] if t["id"]==tool)["status"]

    cfg.write_text('model="original"\n',encoding="utf-8")
    pre = preview("codex")
    ready, wrote = threading.Event(), threading.Event()
    def external_save():
        with cfg.open("r+b") as h:
            ready.set()
            until = time.monotonic()+3
            while time.monotonic()<until:
                if list(cfg.parent.glob("config.toml.postil-bak-*")):
                    h.seek(0); h.write(b'model="external"\n'); h.truncate(); h.flush(); os.fsync(h.fileno())
                    wrote.set()
                    break
                time.sleep(.002)
    writer = threading.Thread(target=external_save)
    writer.start()
    try:
        assert ready.wait(2)
        try:
            apply("codex", pre)
        except Exception as e:
            assert "变化" in str(e) or "修改" in str(e) or "占用" in str(e), str(e)
        else:
            raise AssertionError("写入竞争没有返回冲突")
    finally:
        writer.join(4)
    assert wrote.is_set() and cfg.read_bytes()==b'model="external"\n'
    absent = home / ".gemini/settings.json"
    pre = preview("gemini-cli")
    absent.parent.mkdir(exist_ok=True)
    absent.write_text('{"theme":"external"}', encoding="utf-8")
    try:
        apply("gemini-cli", pre)
    except Exception as err:
        assert "修改" in str(err) or "变化" in str(err)
    else:
        raise AssertionError("首次配置覆盖了新创建的文件")
    assert json.loads(absent.read_text(encoding="utf-8")) == {"theme": "external"}
    checked(1)
    cfg.write_text('[mcp_servers.postil]\ncommand="D:/old.exe" # 路径\nargs=["mcp"]\nenabled=false\nstartup_timeout_sec=60\n'
                   '[mcp_servers.postil.env]\nPOSTIL_DATA_DIR="D:/review"\n',encoding="utf-8")
    assert status("codex") == "disabled_stale"
    apply("codex",preview("codex"))
    text=cfg.read_text(encoding="utf-8")
    entry=tomllib.loads(text)["mcp_servers"]["postil"]
    assert entry["enabled"] is False and entry["startup_timeout_sec"]==60 and entry["env"]["POSTIL_DATA_DIR"]=="D:/review" and "# 路径" in text
    def prompt():
        result = subprocess.run([app.exe, "review", str(f5.DOCS / "draft.md")], env=app.env(),
                                capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=8)
        assert result.returncode == 0, result.stderr
        return result.stdout.decode("utf-8")
    assert status("codex") == "disabled" and "Postil MCP" not in prompt()
    cfg.write_text(text.replace("enabled=false", "enabled=true"), encoding="utf-8")
    assert status("codex") == "configured" and "Postil MCP" in prompt()
    checked(14)
    cursor=home/".cursor/mcp.json"
    cursor.parent.mkdir(parents=True,exist_ok=True)
    cursor.write_text(json.dumps({"mcpServers":{"postil":{"command":"old.exe","args":["mcp"],"env":{"KEEP":"yes"}}}}),encoding="utf-8")
    apply("cursor",preview("cursor"))
    assert json.loads(cursor.read_text(encoding="utf-8"))["mcpServers"]["postil"]["env"]=={"KEEP":"yes"}
    checked(2)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", type=Path, required=True)
    ap.add_argument("--work", type=Path, required=True)
    args = ap.parse_args()
    run(args.exe.resolve(), args.work.resolve())
