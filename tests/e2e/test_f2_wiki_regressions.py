"""V0.7.8 审查问题。用交付 EXE、独立数据和本地 Edge 验证阅读、写回与导出。"""
import argparse
import io
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse, unquote

from PIL import Image
from driver import CREATE_NO_WINDOW, Postil, wait_for
from test_f4 import select_text, submit
import test_f5_mcp as mcp


def run(exe, work):
    root = work / "notes"
    sub = root / "archive"
    sub.mkdir(parents=True)
    main = root / "report.md"
    note = sub / "巡检.md"
    other = root / "other.md"
    svg = '<svg width="50" height="50"><defs><linearGradient id="warm"><stop stop-color="red"/></linearGradient></defs><rect width="50" height="50" fill="url(#warm)"/></svg>'
    original = "# 汇总\n\n汇总结果：合格。 ![[巡检]]\n\n![[巡检]]\n\n![[other]]\n\n![[late]]\n\n" + (
        "## Daily Report\n\n## C#\n\n[语言](#C%23) [[#Daily Report|本页]] [[#汇总#Daily Report|层级]] [[巡检|打开笔记]]\n"
        "\n## 附录\n\n### Daily Report\n\n[[#附录#Daily Report|附录同名节]]\n")
    main.write_text(original, encoding="utf-8")
    body = "# 巡检\n\n设备甲：合格。\n\n> [!note]- 展开\n> 明细\n\n" + svg
    note.write_text(body, encoding="utf-8")
    other.write_text("起始值", encoding="utf-8")
    app = Postil(exe, work / "data")
    try:
        app.launch(str(root), str(main))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, main.name)
        content = page.locator(".doc.active .content")
        ready = lambda: page.evaluate("() => window.__postil.mgr.active().view.wikiReady")
        ready()
        embeds = content.locator('[data-wiki-embed="巡检"]')
        other_view = content.locator('[data-wiki-embed="other"]')

        other.write_text("第一次写入", encoding="utf-8")
        wait_for(lambda: other_view.inner_text() == "第一次写入", what="首次订阅时的写入")
        assert page.evaluate("(p) => !!window.__postil.watchModes()[p.toLowerCase()]", str(other))
        print("PASS 02 首次读取与监听")

        page.evaluate("""async () => {window.wikiEvents = [];
          await window.__TAURI__.event.listen('postil://docs-changed',e=>window.wikiEvents.push(e.payload.paths));}""")
        os.utime(main, None)
        other.write_text("同批更新", encoding="utf-8")
        wait_for(lambda: other_view.inner_text() == "同批更新", what="同批文件通知")
        assert page.evaluate("p=>window.wikiEvents.some(b=>p.every(s=>b.some(k=>k.toLowerCase()===s.toLowerCase())))", [str(main), str(other)])
        original += "\n宿主追加行\n"
        main.write_text(original, encoding="utf-8")
        other.write_text("与主文同改", encoding="utf-8")
        wait_for(lambda: other_view.inner_text() == "与主文同改" and "宿主追加行" in content.inner_text())
        page.evaluate("""async () => {const ed=await window.__postil.mgr.active().view.ensureEditor();
          ed.applyChange(ed.text().length,ed.text().length,'未保存的草稿');}""")
        wait_for(lambda: Postil.active(page)["dirty"])
        main.write_text(original + "\n磁盘追加行\n", encoding="utf-8")
        other.write_text("草稿期间更新", encoding="utf-8")
        wait_for(lambda: other_view.inner_text() == "草稿期间更新")
        assert page.evaluate("()=>window.__postil.editor().text.endsWith('未保存的草稿')")
        assert Postil.active(page)["dirty"]
        page.evaluate("()=>window.__postil.checkExternal({force:true,discard:true})")
        ready()
        print("PASS 03 同批通知、主文与笔记同改、未保存草稿")

        page.evaluate("() => window.__postil.setSettings({follow:{autoReload:false}})")
        other.write_text("手动读入", encoding="utf-8")
        time.sleep(1)
        assert other_view.inner_text() == "草稿期间更新"
        page.evaluate("()=>window.__postil.mgr.active().view.update()")
        ready()
        assert other_view.inner_text() == "草稿期间更新"
        page.evaluate("() => window.__postil.reload()")
        assert other_view.inner_text() == "手动读入"
        other.write_text("恢复后读入", encoding="utf-8")
        time.sleep(.6)
        assert other_view.inner_text() == "手动读入"
        page.evaluate("() => window.__postil.setSettings({follow:{autoReload:true}})")
        wait_for(lambda: other_view.inner_text() == "恢复后读入", what="恢复跟随")
        print("PASS 05 暂停、手动重载与恢复")

        details = embeds.first.locator("details")
        details.locator("summary").click()
        other.write_text("另一份更新", encoding="utf-8")
        wait_for(lambda: other_view.inner_text() == "另一份更新")
        assert details.evaluate("e=>e.open") and not embeds.nth(1).locator("details").evaluate("e=>e.open")
        print("PASS 11 重复嵌入的提示框独立保留开合状态")

        rects = embeds.locator("svg")
        ids = rects.evaluate_all("svgs=>svgs.map(s=>s.querySelector('linearGradient').id)")
        assert len(set(ids)) == 2 and all(i and i != "warm" for i in ids)
        for figure in rects.all():
            assert Image.open(io.BytesIO(figure.screenshot())).convert("RGB").getpixel((20, 20)) == (255, 0, 0)
        print("PASS 09 两个嵌入 SVG 均正确显示")

        late = root / "late.md"
        late.write_text("后来补齐", encoding="utf-8")
        wait_for(lambda: "后来补齐" in content.locator('[data-wiki-embed="late"]').inner_text())
        shadow = root / note.name
        shadow.write_text("优先同目录", encoding="utf-8")
        wait_for(lambda: "优先同目录" in embeds.first.inner_text())
        content.get_by_text("打开笔记", exact=True).click()
        Postil.wait_loaded(page, note.name)
        assert Path(Postil.active(page)["path"]) == shadow
        page.evaluate("(p)=>window.__postil.mgr.activatePath(p)", str(main))
        peer = root / "peer"
        peer.mkdir()
        shadow.rename(peer / note.name)
        wait_for(lambda: "同名" in embeds.first.inner_text())
        (peer / note.name).rename(peer / "另一份.md")
        wait_for(lambda: "设备甲" in embeds.first.inner_text())
        print("PASS 04 缺失、遮蔽、移动、重名和恢复")

        content.get_by_text("语言", exact=True).click()
        assert content.locator("h2#c").evaluate("h=>h.classList.contains('postil-flash')")
        print("PASS 10 含井号的普通标题链接")

        target = work / "export" / "out.html"
        target.parent.mkdir()
        assert page.evaluate("(p)=>window.__postil.exportHtml(p)", str(target))
        browser = app.pw.chromium.launch(channel="msedge", headless=True)
        try:
            offline = browser.new_page()
            offline.goto(target.as_uri())
            for label in ["本页", "层级"]:
                offline.get_by_text(label, exact=True).click()
                assert offline.locator(":target").get_attribute("id") == "daily-report"
            offline.get_by_text("附录同名节", exact=True).click()
            assert offline.locator(":target").evaluate("h=>h.tagName==='H3' && h.id!=='daily-report'")
            href = offline.get_by_text("打开笔记", exact=True).evaluate("a=>a.href")
            assert Path(unquote(urlparse(href).path).lstrip("/")) == note
        finally:
            browser.close()
        print("PASS 06 离线页内双链")
        print("PASS 07 HTML 另存到其他目录")

        check = root / "校验.md"
        check.write_text("# H\n\n[[missing]]\n\n![[missing]]\n\n[[巡检#巡检]]\n\n`[[literal]]`\n\n[[#H]]\n\n[[archive/巡检#不存在]]", encoding="utf-8")
        args = {"path": str(check), "text": check.read_text(encoding="utf-8"), "workspace": str(root)}
        ui = page.evaluate("a=>window.__TAURI__.core.invoke('document_health',a)", args)
        assert [item["line"] for item in ui["issues"]] == [3, 5, 13], ui
        proc = subprocess.run([exe, "validate", check, "--json"], env=app.env(), capture_output=True, timeout=75, creationflags=CREATE_NO_WINDOW)
        cli = json.loads(proc.stdout)
        assert proc.returncode == 1 and [i["line"] for i in cli["issues"]] == [3, 5, 7, 13], cli
        mcp.DOCS = root
        with mcp.McpClient(exe, app.env()) as client:
            ok, result = client.call_tool("validate_document", {"path": str(check)}, timeout=75)
            assert ok and result == cli, result
        print("PASS 08 工作区体检、单文件 CLI 与 MCP")

        initial = main.read_bytes()
        for first, end, occurrence in [("合格", None, 1), ("合格", "设备甲", 0), ("合格", None, 0)]:
            select_text(page, first, end=end, nth=occurrence)
            page.keyboard.press("Control+Alt+KeyM")
            sid = submit(page, kind="suggestion", replace="待复核")
            host_only = not end and occurrence == 0
            applied = page.evaluate("(id)=>window.__postil.cm().applySuggestion(id)", sid)
            assert applied is host_only
            state = page.evaluate("(id)=>window.__postil.cm().byId(id).status", sid)
            assert state == ("resolved" if host_only else "open")
            if not host_only:
                assert main.read_bytes() == initial and not Postil.active(page)["dirty"]
        page.evaluate("()=>window.__postil.save()")
        assert "汇总结果：待复核。" in main.read_text(encoding="utf-8")
        assert note.read_text(encoding="utf-8") == body
        print("PASS 01 嵌入、跨嵌入与纯宿主建议写回")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    opts = parser.parse_args()
    run(opts.exe.resolve(), opts.work.resolve())
