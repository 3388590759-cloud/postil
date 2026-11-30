"""F5-07～10。真实便携程序、WebView 和进程树。AI 模型用隔离的命令行测试工具代替。"""
import argparse
import ctypes
import json
import os
import sys
import tempfile
import time
from pathlib import Path

from driver import Postil, ROOT, wait_for

BODY = "请保留原样 {file} & (审阅) ' \"\n第二行 <标签>"
FAKE = """const fs = require('node:fs');
const path = require('node:path');
const data = fs.readFileSync(0, 'utf8');
fs.writeFileSync('received.json', JSON.stringify({cwd:process.cwd(), args:process.argv.slice(2), data}));
process.stdout.write('已收到标准输入');
process.stderr.write('诊断输出');
"""
WORKER = """import json, os, subprocess, sys, time
from pathlib import Path
mode, filename, folder, workspace, prompt = sys.argv[1:]
doc = Path(filename)
data = sys.stdin.buffer.read().decode()
assert Path(folder) == doc.parent and Path(workspace) == Path.cwd() and data == prompt
if mode == 'tree':
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])
    Path('child.pid').write_text(str(child.pid))
    sys.exit(0)
if mode == 'inline':
    doc.write_text(doc.read_text(encoding='utf-8').replace('status=open', 'status=resolved'), encoding='utf-8')
    sys.exit(0)
sys.stdout.buffer.write('收到'.encode()[:2])
sys.stdout.buffer.flush()
time.sleep(.12)
sys.stdout.buffer.write('收到'.encode()[2:])
sys.stdout.buffer.flush()
sys.stderr.buffer.write('诊断中'.encode())
sys.stderr.buffer.flush()
time.sleep(.8)
doc.write_text('# 已修改', encoding='utf-8')
Path('added.txt').write_text('created')
preserved = Path('preserved.txt')
times = preserved.stat()
preserved.write_text('new')
os.utime(preserved, ns=(times.st_atime_ns, times.st_mtime_ns))
Path('remove.txt').unlink()
r = doc.with_suffix('.review.md')
r.write_text(r.read_text(encoding='utf-8-sig').replace('- [ ]', '- [x]', 1), encoding='utf-8')
sys.exit(7)
"""


def running(pid):
    api = ctypes.windll.kernel32
    handle = api.OpenProcess(0x100000, False, pid)
    if not handle:
        return False
    try:
        return api.WaitForSingleObject(handle, 0) == 258
    finally:
        api.CloseHandle(handle)


def seed(doc, body=BODY):
    doc.parent.mkdir(parents=True, exist_ok=True)
    doc.write_text("# 初稿\n\n正文\n", encoding="utf-8")
    side = doc.parent / ".postil" / (doc.name + ".comments.json")
    side.parent.mkdir(exist_ok=True)
    comment = {"id": "c_01", "kind": "comment", "priority": "must", "status": "open", "scope": "document",
               "anchor": {}, "thread": [{"id": "m_01", "author": {"name": "读者"}, "body": body}]}
    side.write_text(json.dumps({"version": 1, "comments": [comment]}, ensure_ascii=False), encoding="utf-8")
    return side


def run(exe, work):
    ws = work / "工作区 & files"
    doc = ws / "子目录" / "报告 A.md"
    side = seed(doc)
    shim = work / "测试命令"
    shim.mkdir()
    for tool, pkg in [("claude", "@anthropic-ai/claude-code"), ("codex", "@openai/codex"), ("gemini", "@google/gemini-cli")]:
        root = shim / "node_modules" / pkg
        root.mkdir(parents=True)
        entry = str((root / "bin.cjs").relative_to(shim))
        (shim / (tool + ".cmd")).write_text('@exit /b 45\n"%_prog%" "%dp0%\\' + entry + '" %*')
        (root / "package.json").write_text(json.dumps({"bin": {tool: "bin.cjs"}}))
        (root / "bin.cjs").write_text(FAKE, encoding="utf-8")
    worker = work / "测试 脚本.py"
    worker.write_text(WORKER, encoding="utf-8")
    app = Postil(exe, work / "data")
    original_env = app.env
    app.env = lambda: {**original_env(), "PATH": str(shim) + os.pathsep + os.environ["PATH"]}
    passed = []

    def check(name):
        passed.append(name)
        print("[PASS]", name, flush=True)

    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        page.set_viewport_size({"width": 1450, "height": 900})
        page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
        page.set_default_timeout(6000)

        def click(button, kind):
            page.locator(".dlg-" + kind + " .dlg-btn[data-id='" + button + "']").click()

        def pick(tool=None):
            page.locator('[data-ai="run"]:visible').first.click()
            if tool is not None:
                page.locator(".dlg-cli-tools select").select_option(tool)
            click("next", "cli-tools")

        def finish(state):
            out = page.locator("#ai-output")
            wait_for(lambda: out.locator(".cli-state").text_content(timeout=400) == state,
                     timeout=15, what=state + "，" + (out.text_content() if out.count() else ""))
            return out

        pick("claude")
        dialog = page.locator(".dlg-cli-confirm")
        assert str(ws) in dialog.text_content() and "1 条待处理" in dialog.text_content()
        assert "AI 工具可能修改文档以外的文件" in dialog.text_content()
        assert "--permission-mode" in dialog.locator("textarea").first.input_value()
        assert "{file}" in dialog.locator("textarea").last.input_value()
        page.evaluate("() => window.__postil.useTextClipboard({writeText: async text => {window.copiedCommand = text}})")
        dialog.get_by_text("复制命令和工作目录").click()
        copied = page.evaluate("window.copiedCommand")
        assert str(ws) in copied and "--permission-mode" in copied and "第二行 <标签>" in copied
        page.screenshot(path=str(work / "确认预览.png"))
        click("cancel", "cli-confirm")
        assert not (ws / "received.json").exists()
        check("预览显示真实命令、标准输入、工作目录、批注数和风险，取消无执行")

        for tool, options in [("claude", ["-p", "--permission-mode", "acceptEdits"]),
                              ("codex", ["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"]),
                              ("gemini", ["--approval-mode", "auto_edit", "-p", "请处理标准输入中的审阅意见。"])]:
            pick(tool)
            expected = page.locator(".dlg-cli-confirm textarea").last.input_value()
            if tool == "claude":
                page.locator(".dlg-cli-confirm input[type=checkbox]").check()
            click("run", "cli-confirm")
            out = finish("已完成")
            got = json.loads((ws / "received.json").read_text(encoding="utf-8"))
            assert got == {"cwd": str(ws), "args": options, "data": expected}, got
            assert "第二行 <标签>" in expected and "{file}" in expected
            assert "已收到标准输入" in out.locator(".cli-stdout").all_text_contents()
            assert "诊断输出" in out.locator(".cli-stderr").all_text_contents()
            out.get_by_text("关闭", exact=True).click()
            check(tool + " 模板经 Windows npm 入口运行，参数、中文多行 stdin 和双流一致")

        pick("claude")
        finish("已完成").get_by_text("关闭", exact=True).click()
        page.evaluate("() => window.__postil.setWorkspace(null)")
        pick("claude")
        assert str(doc.parent) in page.locator(".dlg-cli-confirm").inner_text()
        click("cancel", "cli-confirm")
        page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
        app.kill()
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        page.set_viewport_size({"width": 1450, "height": 900})
        page.set_default_timeout(6000)
        page.evaluate("(p) => window.__postil.setWorkspace(p)", str(ws))
        pick("claude")
        finish("已完成").get_by_text("关闭", exact=True).click()
        check("信任仅对指定工具和工作目录生效，重启后仍有效")

        page.evaluate("""() => window.__postil.setSettings({ai:{commandTemplates:{missing:
            {name:'缺失工具',program:'postil-test-no-such-program',args:[],stdin:'{prompt}'}}}})""")
        pick("missing")
        wait_for(lambda: "找不到可执行程序" in page.locator("#toast").text_content(), what="工具缺失提示")
        assert not page.locator("#ai-output").count()
        check("工具缺失时给出可操作的提示，仍可接着运行其他工具")

        page.locator('[data-ai="run"]:visible').first.click()
        click("manage", "cli-tools")
        form = page.locator(".dlg-cli-templates")
        form.get_by_label("工具名称").fill("本地审阅器")
        form.get_by_label("可执行程序", exact=False).fill(sys.executable)
        args = ["-u", str(worker), "edit", "{file}", "{dir}", "{workspace}", "{prompt}"]
        form.get_by_label("参数（", exact=False).fill("\n".join(args))
        click("save", "cli-templates")
        select = page.locator(".dlg-cli-tools select")
        custom = select.input_value()
        assert custom.startswith("custom-")
        click("next", "cli-tools")
        confirm = page.locator(".dlg-cli-confirm")
        assert str(worker) in confirm.locator("textarea").first.input_value()
        click("cancel", "cli-confirm")
        # 准备已有审阅文件，在命令行工具结束时立刻统计同步后的解决数。
        result = page.evaluate("(path) => window.__TAURI__.core.invoke('review_write',{path,locs:{},force:false})", str(doc))
        assert result["status"] == "written"
        (ws / "remove.txt").write_text("old")
        (ws / "preserved.txt").write_text("old")
        pick(custom)
        page.locator(".dlg-cli-confirm input[type=checkbox]").check()
        click("run", "cli-confirm")
        wait_for(lambda: "诊断中" in page.locator(".cli-log").text_content(), what="实时标准错误")
        assert page.locator(".cli-state").inner_text() == "运行中"
        out = finish("退出码 7")
        summary = out.locator(".cli-result").text_content()
        assert "已解决 1 / 1" in summary and "新增　added.txt" in summary and "删除　remove.txt" in summary and doc.name in summary, summary
        assert "修改　preserved.txt" in summary, summary
        assert "收到" in out.locator(".cli-log").text_content()
        out.locator("summary").click()
        page.screenshot(path=str(work / "输出汇总.png"))
        assert json.loads(side.read_text(encoding="utf-8-sig"))["comments"][0]["status"] == "resolved"
        out.get_by_text("关闭", exact=True).click()
        check("自定义四变量、拆分 UTF-8 实时输出、非零退出、文件增改删与审阅勾选统计")

        # 批注在确认框打开之后被改写，旧命令不能执行。
        doc.with_suffix(".review.md").unlink()
        seed(doc, BODY + " 重新审阅")
        wait_for(lambda: page.evaluate("window.__postil.comments().counts.open") == 1)
        pick("gemini")
        page.locator(".dlg-cli-confirm").wait_for()
        seed(doc, BODY + " 过期")
        click("run", "cli-confirm")
        out = finish("未完成")
        assert "变化" in out.text_content()
        out.get_by_text("关闭", exact=True).click()
        check("确认期间批注发生变化，旧预览不能启动程序")

        args[2] = "tree"
        page.evaluate("([id,args]) => window.__postil.setSettings({ai:{commandTemplates:{[id]:{args}}}})", [custom, args])
        pick(custom)
        click("run", "cli-confirm")  # 已记住同名工具，改模板必须重新确认
        pid = wait_for(lambda: int((ws / "child.pid").read_text()), what="后代进程")
        assert running(pid)
        page.locator("#ai-output").get_by_text("停止", exact=True).click()
        finish("已停止")
        wait_for(lambda: not running(pid), what="父进程已退出时仍终止其后代")
        page.locator("#ai-output").get_by_text("关闭", exact=True).click()
        check("修改已信任的模板后重新确认，停止可回收主进程已经退出的子进程")

        # 长提示词超过 Windows 原生命令行上限，内置模板应完整通过 stdin 交付。
        long_body = "审" * 36_000
        seed(doc, long_body)
        pick("codex")
        assert long_body in page.locator(".dlg-cli-confirm textarea").last.input_value()
        click("run", "cli-confirm")
        finish("已完成").get_by_text("关闭", exact=True).click()
        assert long_body in json.loads((ws / "received.json").read_text(encoding="utf-8"))["data"]
        check("超过 Windows 命令行长度限制的中文提示词完整到达工具")

        inline = doc.parent / "原文批注.md"
        inline.write_text("# 原文\n\n<!-- @postil id=c_inline status=open scope=document\n[审阅人] 请核对\n-->\n", encoding="utf-8")
        app.send(str(inline))
        Postil.wait_loaded(page, inline.name)
        args[2] = "inline"
        page.evaluate("([id,args]) => window.__postil.setSettings({ai:{commandTemplates:{[id]:{args}}}})", [custom, args])
        pick(custom)
        click("run", "cli-confirm")
        out = finish("已完成")
        assert "已解决 1 / 1" in out.locator(".cli-result").inner_text() and "status=resolved" in inline.read_text(encoding="utf-8")
        out.get_by_text("关闭", exact=True).click()
        check("原文模式从同一入口运行，按本次交办的批注 ID 统计解决数")
        app.send(str(doc))
        Postil.wait_loaded(page, doc.name)
        seed(doc)
        args[2] = "tree"
        page.evaluate("([id,args]) => window.__postil.setSettings({ai:{commandTemplates:{[id]:{args}}}})", [custom, args])

        page.locator('[data-ai="run"]:visible').first.click()
        click("manage", "cli-tools")
        click("reset", "cli-templates")
        page.locator(".dlg-cli-tools select").select_option("claude")
        click("next", "cli-tools")
        click("cancel", "cli-confirm")
        check("设置入口可撤回跨次运行记住的确认")

        # 在窄窗从左侧批注列表运行，关闭所属窗口应回收仍存活的子进程。
        (ws / "child.pid").unlink()
        page.set_viewport_size({"width": 900, "height": 720})
        page.click("#sb-cmt")
        pick(custom)
        click("run", "cli-confirm")
        pid = wait_for(lambda: int((ws / "child.pid").read_text()))
        page.evaluate("() => {window.__TAURI__.core.invoke('close_window',{force:true})}")
        wait_for(lambda: not running(pid), what="关闭窗口结束命令行进程树")
        check("窄窗口批注栏和关窗时的进程树清理")
    finally:
        app.kill()
    print(f"结果：{len(passed)}/{len(passed)} 通过")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    args = parser.parse_args()
    if args.work:
        args.work.mkdir(parents=True, exist_ok=True)
        run(args.exe.resolve(), args.work.resolve())
    else:
        with tempfile.TemporaryDirectory(prefix="postil-f5-cli-") as tmp:
            run(args.exe.resolve(), Path(tmp))
