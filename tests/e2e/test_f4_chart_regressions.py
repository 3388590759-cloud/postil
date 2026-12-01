"""V0.7.14 十项审查问题，验证保存的锚点、重开后的实体和实际 CLI/MCP 交接。"""
import argparse
import json
import tempfile
from pathlib import Path

from driver import Postil, ROOT, wait_for
from test_f4 import read_side, review_cli, submit, write_side
import test_f5_mcp as mcp


def fence(kind, code):
    return f"~~~{kind}\n{code}\n~~~"


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    app = Postil(exe, work / "app")
    mcp.DOCS = work
    path = work / "anchors.md"

    def launch():
        app.launch(str(path))
        page = next(iter(app.windows(1).values()))
        app.wait_loaded(page, path.name)
        page.evaluate("()=>window.__postil.drawAllDiagrams()")
        return page

    def add(loc, body, along=None):
        loc.scroll_into_view_if_needed()
        if along is None:
            box = loc.bounding_box()
            x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        else:
            x, y = loc.evaluate("""(p,t)=>{const pt=p.getPointAtLength(t*p.getTotalLength())
                .matrixTransform(p.getScreenCTM());return [pt.x,pt.y]}""", along)
        page.mouse.click(x, y)
        return submit(page, body)

    def location(key):
        return page.evaluate("""async key=>{const cm=window.__postil.cm(),r=cm.loc.get(key),el=r?.target;
              const {elementAt}=await import('./src/composer.js');
              return {target:el && (el.matches('td,th') ? el.parentElement.textContent : elementAt(cm.v,el)?.element),
                anchor:cm.list.find(c=>c.id===key)?.anchor, loc:cm.aiLocs()[key]}}""", key)

    def disk():
        with mcp.McpClient(app.exe, app.env()) as client:
            ok, result = client.call_tool("get_comments", {"path": str(path)})
        assert ok, result
        rc, prompt, err = review_cli(app, str(path))
        assert rc == 0, err
        return {c["id"]: c for c in result["comments"]}, prompt

    def switch(mode):
        page.evaluate("m=>{window.sw=window.__postil.switchCommentStorage(m)}", mode)
        wait_for(lambda: page.evaluate("()=>window.__postil.dialog()?.kind") == "storage-switch")
        page.evaluate("()=>window.__postil.answer('go')")
        assert page.evaluate("()=>window.sw")
        page.evaluate("()=>window.__postil.drawAllDiagrams()")

    def reopen():
        app.kill()
        return launch()

    try:
        dot = fence("dot", 'digraph { A[label="Ready"]; B[label="Ready"]; A -> B[id="approval",label="old"] }')
        nested = fence("dot", 'digraph { N[label="Nested"] }')
        quote = "\n".join("> " + line if line else ">" for line in (nested + "\n\n" + nested).splitlines())
        original = f"## First\n\n{dot}\n\n## Second\n\n{dot}\n\n## Group\n\n{quote}\n\n{dot}\n"
        path.write_bytes(original.replace("\n", "\r\n").encode("utf-8-sig"))
        page = launch()
        chart = lambda: page.locator(".doc.active [data-chart=dot]")
        a = add(chart().first.locator(".chart-hit ellipse").first, "核对")
        b = add(chart().first.locator(".chart-hit ellipse").last, "核对")
        edge = add(chart().first.locator(".chart-hit:has(.chart-hit-line) rect").first, "核对连线")
        n = add(chart().nth(3).locator(".chart-hit ellipse").first, "核对第二张内嵌图")
        live_a = location(a)["loc"]["target"]
        live_b = location(b)["loc"]["target"]
        assert live_a != live_b
        app.kill()
        rows, prompt = disk()
        for key, name in [(a, "A"), (b, "B")]:
            target = rows[key]["target"]
            assert target == (live_a if key == a else live_b)
            assert name in target and target in prompt
        assert rows[n]["anchorStatus"] == "exact"
        assert rows[n]["line"] == original.splitlines().index("> ~~~dot", original.splitlines().index("> ~~~dot")+1)+1
        print("PASS 04、09 引用内的第二张图和同名节点的离线交接")
        page = launch()
        switch("inline")
        page = reopen()
        def nested_line():
            return int(chart().nth(3).get_attribute("data-line")) + 1
        assert location(n)["loc"]["line"] == nested_line()
        switch("sidecar")
        assert path.read_bytes() == original.replace("\n", "\r\n").encode("utf-8-sig")
        assert location(n)["loc"]["line"] == nested_line()
        print("PASS 03 重复图原文迁移、重启和旁路还原")
        switch("inline")
        app.kill()
        inline = path.read_bytes().replace(b'A[label="Ready"]', b'A[label="Renamed"]', 1)
        path.write_bytes(inline.replace(b'label="old"', b'label="new"', 1))
        page = launch()
        assert location(edge)["target"]["text"] == "new"
        assert location(a)["loc"]["heading"] == "First" and location(a)["loc"]["changed"]
        app.kill()
        rows, prompt = disk()
        assert rows[a]["heading"] == "First" and rows[a]["anchorStatus"] == "changed"
        assert f'第 {rows[a]["line"]}–{rows[a]["endLine"]} 行（First）' in prompt
        print("PASS 01、08 原文附着优先和显式连线 ID")

        path = work / "values.md"
        state = fence("mermaid", "stateDiagram-v2\n Idle --> Active: start\n Active --> Idle: stop")
        graph = {"series":[{"type":"graph","layout":"none","symbolSize":36,
                 "data":[{"id":"a","name":"Alpha","x":0,"y":0,"value":10},
                         {"id":"b","name":"Beta","x":100,"y":0},
                         {"id":"c","name":"Zero","x":50,"y":70,"value":0}],
                 "links":[{"source":"a","target":"b","value":67}]}]}
        removed = fence("dot", 'digraph { Z[label="Approved"] }')
        old_dot = fence("dot", 'digraph { A -> B[label="legacy"] }')
        src = ("## Stock\n\n| Item | Count |\n|---|---|\n| Apples | 3 |\n\n"
               "## Other\n\n| Item | Count |\n|---|---|\n| Oranges | 3 |\n\n"
               + "\n\n".join([state, fence("echarts", json.dumps(graph)), removed, "Approved", old_dot]) + "\n")
        path.write_text(src, encoding="utf-8")
        page = launch()
        content = page.locator(".doc.active .content")
        count = add(content.locator("table").first.locator("td").last, "苹果数量")
        start = add(content.locator(".edgeLabel [data-id]").first, "转换")
        items = content.locator("[data-chart=echarts] .chart-hit path")
        link = add(items.nth(0), "关系", .5)
        alpha = add(items.nth(1), "首节点")
        beta = add(items.nth(2), "无值")
        zero = add(items.nth(3), "零值")
        gone = add(content.locator("[data-chart=dot]").first.locator(".chart-hit ellipse"), "删除图")
        old = add(content.locator("[data-chart=dot]").last.locator(".chart-hit:has(.chart-hit-line) rect"), "旧式连线")
        assert "67" in location(link)["anchor"]["quote"] and "Alpha → Beta" in location(link)["anchor"]["quote"]
        assert location(link)["anchor"]["element"]["id"] != location(alpha)["anchor"]["element"]["id"]
        assert location(alpha)["anchor"]["quote"] == "Alpha · 10"
        assert location(beta)["anchor"]["quote"] == "Beta" and location(zero)["anchor"]["quote"] == "Zero · 0"
        # V0.7.14 保存的两种格式由真实旁路加载路径读取。
        app.kill()
        side = read_side(str(path))
        old_state = next(c for c in side["comments"] if c["id"] == start)
        legacy = json.loads(json.dumps(old_state))
        legacy["id"] = "c_legacy_state"
        legacy["anchor"]["element"]["id"] = "edge0"
        side["comments"].append(legacy)
        old_edge = next(c for c in side["comments"] if c["id"] == old)
        assert json.loads(old_edge["anchor"]["element"]["id"]) == ["edge", ["A->B","legacy"]]
        write_side(str(path), side)
        updated = src.replace("Apples | 3", "Apples | 4").replace(" Idle --> Active", " Off --> Idle: power\n Idle --> Active")
        updated = updated.replace(removed + "\n\n", "").replace('A -> B[label="legacy"]','A -> B[id="authored",label="legacy"]')
        path.write_text(updated, encoding="utf-8")
        page = launch()
        assert location(count)["loc"]["quote"] == "4" and location(count)["loc"]["heading"] == "Stock"
        for key in [start, legacy["id"]]:
            assert location(key)["target"]["text"] == "start", location(key)
        assert location(old)["target"]["text"] == "legacy"
        assert location(gone)["loc"]["lost"]
        app.kill()
        rows, prompt = disk()
        assert rows[gone]["anchorStatus"] == "lost"
        entry = prompt.split("[" + gone + "]", 1)[1].split("\n\n", 1)[0]
        assert "原文已经找不到了" in entry, entry
        assert rows[count]["heading"] == "Stock" and rows[count]["quote"] == "4" and rows[count]["anchorStatus"] == "changed"
        assert rows[link]["quote"] == "Alpha → Beta · 67" and rows[alpha]["quote"] == "Alpha · 10"
        assert rows[beta]["quote"] == "Beta" and "undefined" not in prompt and "Zero · 0" in prompt
        print("PASS 02、05、06、07、10 删除图、跨表重复值、状态转换、关系图和缺失值；旧锚点兼容")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    args = parser.parse_args()
    run(args.exe, args.work or Path(tempfile.mkdtemp(prefix="postil-chart-anchor-")))
