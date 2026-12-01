"""F4-07 桌面验收。用 CDP 点击正文里的真实元素，检查两种存储、重新定位和离线导出。"""
import argparse
import tempfile
from pathlib import Path

import test_f5_mcp as mcp
from driver import Postil, ROOT, wait_for
from test_f4 import composer, read_side, review_cli, state, submit


def fence(kind, source):
    return f"~~~{kind}\n{source}\n~~~\n\n"


def run(exe, work, jar):
    work.mkdir(parents=True, exist_ok=True)
    path = work / "图表评审.md"
    md = ("# 图表评审\n\n| 名称 | 数量 |\n|---|---|\n| 苹果 | 3 |\n| [返回标题](#图表评审) | 待复核 |\n\n"
          + fence("mermaid", "gantt\n dateFormat YYYY-MM-DD\n section Team\n Build :a1, 2026-01-01, 3d")
          + fence("mermaid", "flowchart LR\n A[开始] -->|通过| B[完成]")
          + fence("mermaid", "sequenceDiagram\n participant A as Alice\n A->>B: Hello")
          + fence("mermaid", "classDiagram\n Animal <|-- Cat")
          + fence("mermaid", "stateDiagram-v2\n Idle --> Active: start")
          + fence("mermaid", "erDiagram\n CUSTOMER ||--o{ ORDER : places")
          + fence("mermaid", 'pie\n "Cat" : 3\n "Dog" : 9')
          + fence("dot", 'digraph { A [label="甲"]; A -> B [label="下一步"] }')
          + fence("markmap", "# 计划\n- 准备\n- 实施")
          + fence("echarts", '{"xAxis":{"data":["甲","乙"]},"yAxis":{},'
                  '"series":[{"id":"stock","name":"库存","type":"bar","data":[4,7]}]}')
          + fence("plantuml", "@startuml\nAlice -> Bob: Hello\n@enduml"))
    path.write_bytes(md.replace("\n", "\r\n").encode("utf-8-sig"))
    original = path.read_bytes()
    saved = {}
    app = Postil(exe, work / "data")

    def launch():
        app.launch(str(path))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, path.name)
        return page

    def draw():
        page.evaluate("()=>window.__postil.drawAllDiagrams()")

    def annotated(locator, typ, text, ident=None):
        locator.first.scroll_into_view_if_needed(timeout=5000)
        box = locator.first.bounding_box()
        assert box is not None
        # Let normal hit-testing choose the shape or the overlaid label at the same point.
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        key = submit(page, "核对 " + text)
        c = next(c for c in read_side(str(path))["comments"] if c["id"] == key)
        spec = c["anchor"]["element"]
        assert c["scope"] == "element" and spec["type"] == typ and text in spec["text"], spec
        if ident:
            assert spec["id"] == ident, spec
        assert not page.evaluate("()=>!!window.__postil.lightbox()")
        saved[key] = spec
        return key

    def switch(mode):
        page.evaluate("mode=>{window.sw=window.__postil.switchCommentStorage(mode)}", mode)
        wait_for(lambda: page.evaluate("()=>window.__postil.dialog()?.kind") == "storage-switch")
        page.evaluate("()=>window.__postil.answer('go')")
        assert page.evaluate("()=>window.sw")

    try:
        page = launch()
        if jar:
            page.evaluate("jar=>window.__postil.setSettings({plantuml:{mode:'local',jar}})", str(jar.resolve()))
        draw()
        content = page.locator(".doc.active .content")
        cell = content.get_by_role("cell", name="苹果")
        cell_key = annotated(cell, "table-cell", "苹果")
        assert saved[cell_key] == {"type": "table-cell", "row": 1, "col": 0, "text": "苹果"}
        cell.click()
        assert state(page)["active"] == cell_key and not composer(page)["open"]
        empty = content.get_by_role("columnheader", name="数量")
        empty.click()
        wait_for(lambda: composer(page)["open"])
        page.keyboard.press("Escape")
        page.locator('#modes [data-mode="split"]').click()
        empty.click()
        wait_for(lambda: composer(page)["scope"] == "element")
        page.keyboard.press("Escape")
        target = content.get_by_role("cell", name="待复核")
        target.scroll_into_view_if_needed()
        rect = target.evaluate("""td=>{const r=document.createRange();r.selectNodeContents(td);
          const b=r.getBoundingClientRect();return [b.left,b.top+b.height/2,b.right]}""")
        page.mouse.move(rect[0], rect[1])
        page.mouse.down()
        page.mouse.move(rect[2], rect[1], steps=8)
        page.mouse.up()
        wait_for(lambda: composer(page)["tools"])
        assert not composer(page)["open"]
        page.locator(".cmt-tools [data-kind='question']").click()
        assert composer(page)["scope"] == "range"
        page.keyboard.press("Escape")
        content.get_by_role("link", name="返回标题").click()
        page.locator('#modes [data-mode="read"]').click()
        empty.dblclick()
        wait_for(lambda: Postil.active(page)["mode"] == "source")
        page.locator('#modes [data-mode="read"]').click()
        draw()
        print("PASS 阅读与分屏单击、已有批注激活、选区和链接、取消、双击跳源码")

        diagrams = content.locator(".mermaid-block:not([data-chart])")
        annotated(diagrams.nth(0).locator("rect.task"), "mermaid-node", "Build")
        annotated(diagrams.nth(1).locator("g.node").filter(has_text="完成"), "mermaid-node", "完成", "B")
        edge = diagrams.nth(1).locator(".edgeLabel [data-id]")
        edge_key = annotated(edge, "mermaid-edge", "通过", "L_A_B_0")
        edge.click()
        wait_for(lambda: state(page)["active"] == edge_key and not composer(page)["open"])
        annotated(diagrams.nth(2).locator('[data-et="participant"][data-id="A"]'), "mermaid-node", "Alice", "A")
        annotated(diagrams.nth(2).locator(".messageText"), "mermaid-edge", "Hello")
        annotated(diagrams.nth(3).locator("g.node").filter(has_text="Cat"), "mermaid-node", "Cat", "Cat")
        annotated(diagrams.nth(4).locator("g.node").filter(has_text="Active"), "mermaid-node", "Active", "Active")
        annotated(diagrams.nth(5).locator("g.node").filter(has_text="CUSTOMER"), "mermaid-node", "CUSTOMER", "CUSTOMER")
        annotated(diagrams.nth(6).locator("g.legend").filter(has_text="Dog"), "mermaid-data", "Dog")
        print("PASS Mermaid 流程、时序、类、状态、ER、甘特和饼图")

        chart = lambda name: content.locator(f'[data-chart="{name}"]')
        dot_key = annotated(chart("dot").locator(".chart-hit ellipse"), "dot-node", "甲")
        annotated(chart("dot").locator(".chart-hit:has(.chart-hit-line) rect"), "dot-edge", "下一步")
        annotated(chart("markmap").locator(".chart-hit:has(rect) rect").last, "markmap-node", "实施")
        annotated(chart("markmap").locator(".chart-hit path").first, "markmap-edge", "准备")
        point_key = annotated(chart("echarts").locator(".chart-hit path").last, "echarts-data", "乙")
        if jar:
            annotated(chart("plantuml").locator(".chart-hit rect"), "plantuml-node", "Alice")
            annotated(chart("plantuml").locator(".chart-hit:has(line) rect"), "plantuml-edge", "Hello")
        assert path.read_bytes() == original
        print("PASS 扩展图的节点、连线、数据项；旁路保留原文")

        page.evaluate("()=>window.__postil.setSettings({appearance:{scheme:'dark'}})")
        draw()
        targets = """()=>Object.fromEntries([...window.__postil.cm().loc].map(([k,r])=>[k,!!r.target?.isConnected]))"""
        wait_for(lambda: page.evaluate(targets) == dict.fromkeys(saved, True), what="主题重绘后各元素定位")
        out = work / "export.html"
        page.evaluate("p=>window.__postil.exportHtml(p)", str(out))
        html = out.read_text(encoding="utf8")
        assert 'class="chart-hit' not in html and '核对 甲' not in html and 'data:image/svg+xml' in html
        switch("inline")
        assert 'element: echarts-data' in path.read_text(encoding="utf-8-sig")
        app.kill()
        page = launch()
        content = page.locator(".doc.active .content")
        draw()
        actual = lambda: page.evaluate("()=>Object.fromEntries(window.__postil.cm().list.map(c=>[c.id,c.anchor.element]))")
        wait_for(lambda: actual() == saved, what="重启后原文锚点逐项一致")
        wait_for(lambda: page.evaluate(targets) == dict.fromkeys(saved, True), what="原文锚点命中")
        switch("sidecar")
        assert path.read_bytes() == original and actual() == saved
        print("PASS 明暗重绘、离线 HTML、原文模式重启、双向迁移逐字节还原")

        updated = md.replace('| 苹果 | 3 |', '| 梨 | 2 |\n| 苹果 | 3 |').replace('["甲","乙"]', '["乙","甲"]').replace('[4,7]', '[8,4]')
        updated = updated.replace('A [label="甲"]', 'A [label="甲改"]')
        path.write_text(updated, encoding="utf-8-sig")
        wait_for(lambda: '甲改' in chart("dot").locator(".mermaid-src").text_content(), what="磁盘变更刷新")
        draw()
        def relocated():
            return page.evaluate("""([cell,dot,point])=>{const r=window.__postil.cm().loc;
              return [r.get(cell)?.target?.parentElement.rowIndex,r.get(dot)?.target?.isConnected,
                      r.get(point)?.target?.previousElementSibling===null,r.get(point)?.exact]}""", [cell_key,dot_key,point_key])
        wait_for(lambda: relocated() == [2, True, True, False], what="行列移动、改名节点和数据项重排")
        app.kill()
        code, prompt, err = review_cli(app, str(path))
        assert code == 0 and "ECharts数据项" in prompt and "Graphviz节点" in prompt, (prompt, err)
        mcp.DOCS = work
        with mcp.McpClient(exe, app.env()) as client:
            ok, result = client.call_tool("get_comments", {"path": str(path)})
        assert ok, result
        rows = {c["id"]: c for c in result["comments"]}
        assert rows[point_key]["anchorStatus"] == "changed" and rows[point_key]["line"] == updated.splitlines().index("~~~echarts") + 1
        assert rows[edge_key]["anchorStatus"] == "exact" and rows[edge_key]["line"] == updated.splitlines().index("flowchart LR")
        print("PASS 文档修改后元素重定位、关闭桌面后的 CLI 与 MCP 源码位置")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    parser.add_argument("--jar", type=Path, help="额外检查真实 PlantUML 参与者和消息")
    args = parser.parse_args()
    run(args.exe, args.work or Path(tempfile.mkdtemp(prefix="postil-chart-comments-")), args.jar)
