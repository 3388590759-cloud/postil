"""F4 批注端到端测试：新建（浮动工具栏、块的 💬 按钮、Ctrl+Alt+M、右键菜单）、四类对象、批注文件格式、
线程与快捷键、解决和删除（Ctrl+Z 撤销）、修改建议（预览、应用、撤销）、批注文件被外部修改（监视刷新、格式有误不覆盖、
更新版本只读）、并发写入（文件锁、按 ID 合并）、重新定位测试集（AI 改写后 ≥ 90%）、窄窗口收进批注列表（筛选、排序、
Alt+↓ / Alt+↑）、按窗口记住批注栏开关、关闭重开与另存为复制批注。

用法：
  python -X utf8 tests/e2e/test_f4.py [--exe host/target/release/postil.exe] [--work <临时目录>]

和 test_f1.py ～ test_f3.py 一样：不注入全局输入（页面内操作走 CDP），窗口不抢前台，进程按 PID 结束。
测试文档在 --work 目录下现生成，不进 tests/samples。窗口宽度用 CDP 的 Emulation.setDeviceMetricsOverride 模拟。
"""
from __future__ import annotations

import argparse
import ctypes
import difflib
import json
import msvcrt
import os
import shutil
import sys
import tempfile
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}
# 测试故意制造的错误在日志里留下的记录：最后检查日志时不算前端错误
EXPECTED_LOG = ["修改批注失败", "批注文件格式有误", "更新版本的 Postil"]
WORK = Path(tempfile.gettempdir())
MAIN = {"label": None, "page": None}


def case(name):
    def deco(fn):
        def run(*a, **kw):
            t0 = time.perf_counter()
            try:
                note = fn(*a, **kw) or ""
                RESULTS.append((name, True, note))
                print(f"  ✔ {name} ({time.perf_counter() - t0:.1f}s) {note}")
            except Exception as e:  # noqa: BLE001
                RESULTS.append((name, False, f"{type(e).__name__}: {e}"))
                print(f"  ✘ {name}: {type(e).__name__}: {e}")
                traceback.print_exc(limit=3)
        return run
    return deco


# ---------------------------------------------------------------------------
# 测试文档
REVIEW_MD = """# 评审文档

## 背景

这是第一段，用来测试划选批注。这里有一句需要修改的旧说法，后面还有别的话。

第二段落写一些别的内容，**加粗的文字**和`代码`混在一起。

| 名称 | 数量 |
|---|---|
| 苹果 | 3 |
| 香蕉 | 5 |

```mermaid
flowchart LR
  A[开始] --> B[处理]
  B --> C[结束]
```

## 结论

最后一段，给出评审结论。
"""

# 重新定位测试集：20 条批注，文档被 AI 改写（改字、增删字句、调换段落和列表项、改标题、加段落、表格加行）之后再定位。
# 每项：(批注的原文, 改写后应该定位到的文字)
RELOC_MD = """# 数据同步方案

## 目标

本方案说明订单数据如何从业务库同步到分析库。系统需要在三秒内完成数据同步，失败时自动重试。

同步任务每天凌晨两点执行一次全量校验，校验结果写入运维日志。

## 现状

目前的同步脚本由人工触发，平均每周出现两次延迟。延迟的主要原因是数据库连结数不足，高峰期排队严重。

峰值时段的 QPS 达到 2000，单个批次最多处理五万条记录。

> 运维团队反馈：告警消息太多，重要的告警容易被淹没。

## 方案

- 第一步：增加连接池容量，把上限调到两百。
- 第二步：把全量同步改为增量同步，只传变化的行。
- 第三步：引入消息队列削峰，消费者按分区并行处理。

| 组件 | 说明 |
|---|---|
| 采集器 | 读取变更日志并推送到队列 |
| 写入器 | 按主键合并后批量写入分析库 |

增量同步依赖变更日志，必须保证日志保留至少七天，否则无法补数。

写入器需要处理乱序到达的消息，相同主键以版本号较大的为准。

## 风险

如果消息队列不可用，采集器会在本地磁盘缓存最多两小时的数据。

切换期间新旧两套同步会同时运行，需要确认两边的数据一致。

## 计划

第一阶段在测试环境验证，预计需要两周时间。

第二阶段灰度上线，先切换一个业务线，观察一周后再全面推广。
"""

RELOC_NEW = """# 数据同步方案

> 修订说明：根据评审意见调整了容量、重试和灰度计划。

## 目标

本方案说明订单数据如何从业务库同步到分析库。系统需要在 3 秒内完成数据同步，失败时会自动重试。

同步任务改为每天凌晨两点执行一次全量校验，结果写入运维日志并发送邮件。

## 现状

目前的同步脚本由人工触发，平均每周出现两三次延迟。延迟的主要原因是数据库连接数不足，高峰期排队严重。

> 运维团队反馈：告警太多时，重要的告警容易被淹没，需要分级。

峰值时段的 QPS 达到 2,000，单个批次最多处理五万条记录。

## 方案

- 第一步：增加连接池容量，把上限调到两百五十。
- 第二步：引入消息队列削峰，消费者按分区并发处理。
- 第三步：把全量同步改为增量同步，只传变化的行。

| 组件 | 说明 |
|---|---|
| 调度器 | 按计划触发全量校验 |
| 采集器 | 读取变更日志并推送到队列 |
| 写入器 | 按主键合并后批量写入分析库和缓存 |

```text
采集器 -> 队列 -> 写入器 -> 分析库
```

这是整个方案的前提。增量同步依赖变更日志，必须确保日志保留至少七天，否则无法补数。

写入器需要处理乱序到达的消息，相同主键以版本号更大的为准。

## 风险与应对

如果消息队列不可用，采集器会在本地磁盘缓存最多两个小时的数据。

切换期间新旧两套同步会同时运行，需要每小时核对一次两边的数据是否一致。

## 计划

第一阶段在测试环境验证，预计需要两周时间。上线后仍然每天凌晨两点执行一次全量校验。

第二阶段灰度上线，先切换一条业务线，观察一周后再全面推广。
"""

RELOC_SET = [
    ("系统需要在三秒内完成数据同步", "系统需要在 3 秒内完成数据同步"),
    ("失败时自动重试", "失败时会自动重试"),
    ("每天凌晨两点执行一次全量校验", "每天凌晨两点执行一次全量校验"),
    ("校验结果写入运维日志", "结果写入运维日志"),
    ("平均每周出现两次延迟", "平均每周出现两三次延迟"),
    ("数据库连结数不足", "数据库连接数不足"),
    ("峰值时段的 QPS 达到 2000", "峰值时段的 QPS 达到 2,000"),
    ("单个批次最多处理五万条记录", "单个批次最多处理五万条记录"),
    ("重要的告警容易被淹没", "重要的告警容易被淹没"),
    ("增加连接池容量，把上限调到两百", "增加连接池容量，把上限调到两百五十"),
    ("只传变化的行", "只传变化的行"),
    ("消费者按分区并行处理", "消费者按分区并发处理"),
    ("读取变更日志并推送到队列", "读取变更日志并推送到队列"),
    ("按主键合并后批量写入分析库", "按主键合并后批量写入分析库"),
    ("必须保证日志保留至少七天", "必须确保日志保留至少七天"),
    ("否则无法补数", "否则无法补数"),
    ("相同主键以版本号较大的为准", "相同主键以版本号更大的为准"),
    ("在本地磁盘缓存最多两小时的数据", "在本地磁盘缓存最多两个小时的数据"),
    ("需要确认两边的数据一致", "需要每小时核对一次两边的数据是否一致"),
    ("先切换一个业务线", "先切换一条业务线"),
]


# ---------------------------------------------------------------------------
# 工具
def docs() -> Path:
    d = WORK / "docs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def write_text(name: str, text: str) -> str:
    p = docs() / name
    p.write_text(text, encoding="utf-8", newline="\n")
    return str(p)


def sidecar(path: str) -> Path:
    p = Path(path)
    return p.parent / ".postil" / f"{p.name}.comments.json"


def read_side(path: str):
    p = sidecar(path)
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


def write_side(path: str, data) -> None:
    """像别的程序那样写批注文件：先写临时文件再原子替换"""
    p = sidecar(path)
    p.parent.mkdir(exist_ok=True)
    tmp = p.with_name(p.name + ".tmp-test")
    tmp.write_text(data if isinstance(data, str) else json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)


def hidden(p: Path) -> bool:
    a = ctypes.windll.kernel32.GetFileAttributesW(str(p))
    return a != -1 and bool(a & 0x2)


def state(page):
    return page.evaluate("() => window.__postil.comments()")


def comps(page):
    return state(page)["comments"]


def by_quote(page, quote):
    return next((c for c in comps(page) if c["quote"] == quote), None)


def composer(page):
    return page.evaluate("() => window.__postil.composerState()")


def set_width(page, w: int, h: int = 900):
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False})
    wait_for(lambda: page.evaluate("() => innerWidth") == w, what=f"窗口宽度 {w}")
    time.sleep(0.25)


def blur(page):
    page.evaluate("() => { getSelection().removeAllRanges(); document.activeElement && document.activeElement.blur(); }")


def select_text(page, needle: str, end: str | None = None, nth: int = 0):
    """在阅读视图里选中文字 needle（给了 end 时选中 needle 开头到 end 结尾，可以跨元素）"""
    ok = page.evaluate("""([needle, end, nth]) => {
      const v = window.__postil.mgr.active().view;
      const w = document.createTreeWalker(v.content, NodeFilter.SHOW_TEXT);
      const nodes = [];
      for (let n = w.nextNode(); n; n = w.nextNode()) if (!n.parentElement.closest('.mermaid-src, .katex-mathml')) nodes.push(n);
      const all = nodes.map((n) => n.data).join('');
      let i = -1;
      for (let k = 0; k <= nth; k++) i = all.indexOf(needle, i + 1);
      if (i < 0) return false;
      const j = end ? all.indexOf(end, i) + end.length : i + needle.length;
      const at = (pos, isEnd) => {
        let acc = 0;
        for (const n of nodes) {
          if (pos < acc + n.data.length || (isEnd && pos === acc + n.data.length)) return [n, pos - acc];
          acc += n.data.length;
        }
        return null;
      };
      const a = at(i, false), b = at(j, true);
      const r = document.createRange();
      r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return true;
    }""", [needle, end, nth])
    assert ok, f"正文里找不到“{needle}”"


def submit(page, body: str = "", kind: str | None = None, prio: str | None = None, replace: str | None = None):
    """在新建批注的输入框里填写并按 Ctrl+Enter 提交，等到批注写进文件"""
    wait_for(lambda: composer(page)["open"], what="新建批注的输入框")
    n0 = len(comps(page))
    if kind:
        page.click(f".cmt-composer .cc-kinds [data-kind='{kind}']")
    if prio:
        page.click(f".cmt-composer .cc-p.p-{prio}")
    if replace is not None:
        page.fill(".cmt-composer .cc-replace", replace)
    page.fill(".cmt-composer .cc-body", body)
    page.press(".cmt-composer .cc-body", "Control+Enter")
    wait_for(lambda: not composer(page)["open"] and len(comps(page)) == n0 + 1, what="批注提交")
    return state(page)["active"]


def menu_click(page, label: str):
    page.click(f"#menu .menu-item:has-text('{label}')")


def rail_cards(page):
    return state(page)["rail"]["cards"]


def check_rail_layout(page):
    """批注栏里和正文对齐的卡片：激活的对齐自己的位置，其余的不早于自己的位置，彼此不重叠"""
    time.sleep(0.45)  # 等卡片移动的过渡结束
    st = state(page)
    cards = [c for c in st["rail"]["cards"] if not c["inDoc"] and c["visible"] and c["anchorTop"] is not None]
    cards.sort(key=lambda c: c["top"])
    for a, b in zip(cards, cards[1:]):
        assert a["bottom"] <= b["top"] + 0.5, f"卡片重叠：{a} / {b}"
    act = next((c for c in cards if c["id"] == st["active"]), None)
    if act:
        # 激活的卡片对齐自己的位置；上面的卡片放不下时，紧接着排在它们后面
        rail = st["rail"]
        above = [c for c in cards if c["top"] < act["top"]]
        need = sum(c["bottom"] - c["top"] + rail["gap"] for c in above)
        want = act["anchorTop"] - 2
        expect = want if want - rail["boxTop"] >= need - 0.5 else rail["boxTop"] + need
        assert abs(act["top"] - max(want, expect)) <= 3, f"激活的卡片位置不对：{act}，应在 {max(want, expect)}"
    return len(cards)


def ev(page, expr: str, arg=None):
    return page.evaluate(f"(a) => {{ const v = window.__postil.mgr.active().view; const cm = v.cmts; const ed = v.editor; return {expr}; }}", arg)


def open_doc(app: Postil, page, path: str):
    app.send(path)
    return Postil.wait_loaded(page, Path(path).name)


# ---------------------------------------------------------------------------
@case("新建批注：浮动工具栏、块的 💬 按钮、Ctrl+Alt+M、右键菜单；四类对象；批注文件格式和隐藏的 .postil")
def t_create(app: Postil):
    p = write_text("review.md", REVIEW_MD)
    app.launch(p)
    page = next(iter(app.windows(1).values()))
    MAIN["label"] = page.evaluate("() => window.__postil.label")
    MAIN["page"] = page
    Postil.wait_loaded(page, "review.md")
    set_width(page, 1500)
    user = page.evaluate("() => window.__postil.commentUi().user")
    assert user, "没有取到系统用户名"
    assert read_side(p) is None and not sidecar(p).parent.exists()

    # ① 选中的文字：浮动工具栏 → 批注
    select_text(page, "旧说法")
    t0 = time.perf_counter()
    wait_for(lambda: composer(page)["tools"], what="浮动工具栏")
    METRICS["划选到浮动工具栏出现（ms）"] = round((time.perf_counter() - t0) * 1000)
    page.click(".cmt-tools [data-kind='comment']")
    cid = submit(page, "这里改成新说法")
    side = read_side(p)
    assert side["schema"].endswith("comments-v1.json") and side["version"] == 1 and side["file"] == "review.md", side
    c = side["comments"][0]
    assert list(c.keys()) == ["id", "kind", "priority", "status", "scope", "anchor", "suggestion", "resolution", "thread", "createdAt", "updatedAt"], list(c)
    an = c["anchor"]
    assert c["id"] == cid and c["kind"] == "comment" and c["status"] == "open" and c["scope"] == "range", c
    assert an["quote"] == "旧说法" and an["line"] == 5 and an["endLine"] == 5 and an["heading"] == "背景", an
    assert an["prefix"].endswith("需要修改的") and an["suffix"].startswith("，后面还有"), an
    m = c["thread"][0]
    assert m["author"] == {"name": user, "kind": "human"} and m["body"] == "这里改成新说法" and m["id"].startswith("m_"), m
    assert c["createdAt"][19:] in ("Z",) or c["createdAt"][19] in "+-", c["createdAt"]
    assert hidden(sidecar(p).parent), ".postil 不是隐藏文件夹"
    assert page.evaluate("() => CSS.highlights.has('postil-cmt-on') || CSS.highlights.has('postil-cmt')"), "正文里没有高亮"
    assert state(page)["rail"]["on"], "批注栏没有显示"

    # ② 整块：悬停块时左侧的 💬 按钮
    box = page.evaluate("""() => { const v = window.__postil.mgr.active().view;
      const p = [...v.content.querySelectorAll(':scope > p')].find((x) => x.textContent.startsWith('第二段落'));
      const r = p.getBoundingClientRect(); return [r.left + 60, r.top + r.height / 2, r.left]; }""")
    page.mouse.move(box[0], box[1])
    wait_for(lambda: composer(page)["blockBtn"], what="块的 💬 按钮")
    page.mouse.move(box[2] - 14, box[1])
    page.click(".cmt-blockbtn")
    assert composer(page)["scope"] == "block"
    submit(page, "这一段太长，拆成两段")
    c = read_side(p)["comments"][-1]
    assert c["scope"] == "block" and c["anchor"]["line"] == 7 and c["anchor"]["quote"].startswith("第二段落"), c
    assert page.evaluate("() => !!document.querySelector('.doc.active .content > p.cmt-block')"), "整块批注没有标记"

    # Ctrl+Alt+M：对选区新建；Esc 取消；类型、优先级
    select_text(page, "给出评审结论")
    page.keyboard.press("Control+Alt+KeyM")
    wait_for(lambda: composer(page)["open"], what="Ctrl+Alt+M 打开输入框")
    st = composer(page)
    assert st["scope"] == "range" and st["kind"] == "comment" and st["quote"] == "给出评审结论", st
    page.keyboard.press("Escape")
    wait_for(lambda: not composer(page)["open"], what="Esc 取消")
    assert len(read_side(p)["comments"]) == 2
    select_text(page, "给出评审结论")
    page.keyboard.press("Control+Alt+KeyM")
    submit(page, "结论的依据是什么？", kind="question", prio="must")
    c = read_side(p)["comments"][-1]
    assert c["kind"] == "question" and c["priority"] == "must" and c["anchor"]["heading"] == "结论", c

    # ③ 全文意见：批注栏顶部
    page.click(".doc.active .rail [data-act='doc-add']")
    assert composer(page)["scope"] == "document"
    submit(page, "整体结构清楚，结论部分需要补充数据", prio="should")
    c = read_side(p)["comments"][-1]
    assert c["scope"] == "document" and c["anchor"] is None and c["priority"] == "should", c
    assert page.evaluate("() => document.querySelectorAll('.doc.active .rail-doc .cmt-card').length") == 1

    # ④ 图表内的元素：表格单元格、Mermaid 节点和连线（右键菜单）
    page.click(".doc.active .content td:has-text('香蕉')", button="right")
    menu_click(page, "批注这个单元格")
    submit(page, "数量要核对")
    c = read_side(p)["comments"][-1]
    assert c["scope"] == "element" and c["anchor"]["element"] == {"type": "table-cell", "row": 2, "col": 0, "text": "香蕉"}, c
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .content td.cmt-cell')"), what="单元格标记")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg g.node').length") == 3, what="Mermaid 渲染")
    page.click(".doc.active .mermaid-block g.node:has-text('处理')", button="right")
    menu_click(page, "批注这个节点")
    submit(page, "“处理”具体指什么")
    c = read_side(p)["comments"][-1]
    assert c["anchor"]["element"] == {"type": "mermaid-node", "id": "B", "text": "处理"}, c["anchor"]
    page.evaluate("""() => { const e = document.querySelector('.doc.active .mermaid-block path[data-edge][data-id]');
      const r = e.getBoundingClientRect();
      e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })); }""")
    menu_click(page, "批注这条连线")
    submit(page, "这里少了失败分支")
    c = read_side(p)["comments"][-1]
    assert c["anchor"]["element"]["type"] == "mermaid-edge" and c["anchor"]["element"]["id"] == "L_A_B_0", c["anchor"]
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block .cmt-el').length") == 2, what="图表元素标记")

    scopes = sorted({c["scope"] for c in read_side(p)["comments"]})
    assert scopes == ["block", "document", "element", "range"], scopes
    st = state(page)
    assert all(c["located"] for c in st["comments"] if c["scope"] != "document"), st["comments"]
    assert "7 条批注" in page.evaluate("() => window.__postil.status()")
    assert page.evaluate("() => document.querySelector('.side-tab[data-panel=comments] .side-badge').textContent") == "7"
    n = check_rail_layout(page)
    return f"7 条批注，批注栏对齐 {n} 张卡片"


@case("修改建议：正文显示删除线和新文字，应用后改源码并标为已解决，Ctrl+Z 撤销；跨格式的原文不自动应用")
def t_suggest(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    src0 = ev(page, "v.text()")
    select_text(page, "别的话")
    wait_for(lambda: composer(page)["tools"], what="浮动工具栏")
    page.click(".cmt-tools [data-kind='suggestion']")
    wait_for(lambda: composer(page)["open"], what="输入框")
    assert page.input_value(".cmt-composer .cc-replace") == "别的话"
    # 替换文字和原文一样：提示，不提交
    page.press(".cmt-composer .cc-replace", "Control+Enter")
    assert "一样" in composer(page)["error"], composer(page)
    cid = submit(page, "", replace="其他内容")
    c = read_side(p)["comments"][-1]
    assert c["kind"] == "suggestion" and c["suggestion"] == {"replace": "其他内容"} and c["thread"][0]["body"] == "", c
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .cmt-ins[data-text=\"其他内容\"]')"), what="新文字预览")
    assert page.evaluate("() => CSS.highlights.has('postil-cmt-del')"), "没有删除线"
    # 预览不进正文文字（查找、复制、字数）
    assert not ev(page, "v.content.textContent.includes('其他内容')")
    # 应用
    page.click(f".doc.active .rail .cmt-card[data-id='{cid}'] [data-act='apply']")
    wait_for(lambda: ev(page, "!!ed && ed.text().includes('其他内容')"), what="应用到源码")
    assert ev(page, "ed.text()") == src0.replace("别的话", "其他内容") and ev(page, "v.dirty")
    wait_for(lambda: next(x for x in read_side(p)["comments"] if x["id"] == cid)["status"] == "resolved", what="应用后标为已解决")
    assert Path(p).read_text(encoding="utf-8") == REVIEW_MD, "应用修改建议不应该直接保存文件"
    # Ctrl+Z（焦点不在编辑器里）：文字恢复，批注重新打开
    blur(page)
    page.keyboard.press("Control+z")
    wait_for(lambda: ev(page, "ed.text()") == src0, what="撤销应用")
    wait_for(lambda: next(x for x in read_side(p)["comments"] if x["id"] == cid)["status"] == "open", what="撤销后重新打开")
    wait_for(lambda: not ev(page, "v.dirty"), what="撤销后没有未保存的修改")
    # 原文跨了格式（加粗和行内代码）：不自动应用，原文不动
    select_text(page, "文字和", end="代码")
    page.keyboard.press("Control+Alt+KeyM")
    sid = submit(page, "", kind="suggestion", replace="文字与代码")
    page.click(f".doc.active .rail .cmt-card[data-id='{sid}'] [data-act='apply']")
    wait_for(lambda: "无法自动应用" in page.evaluate("() => document.getElementById('toast').textContent"), what="跨格式提示")
    assert ev(page, "v.text()") == src0 and not ev(page, "v.dirty")
    page.evaluate("(id) => window.__postil.cm().remove(id)", sid)
    wait_for(lambda: all(x["id"] != sid for x in read_side(p)["comments"]), what="删掉测试用的建议")
    return "预览、应用、撤销、跨格式拒绝"


@case("线程与快捷键：R 回复、Ctrl+Enter 提交、Esc 取消、编辑、E 解决、Delete 删除、Ctrl+Z 撤销")
def t_thread(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    cid = by_quote(page, "旧说法")["id"]
    card = f".doc.active .rail .cmt-card[data-id='{cid}']"
    get = lambda: next((x for x in (read_side(p) or {"comments": []})["comments"] if x["id"] == cid), None)  # noqa: E731
    page.click(card + " .cmt-body")
    wait_for(lambda: state(page)["active"] == cid, what="点卡片激活")
    page.focus(card)
    page.keyboard.press("r")
    wait_for(lambda: page.evaluate(f"() => document.activeElement && document.activeElement.matches(\"{card} .cmt-input\")"), what="R 打开回复框")
    page.keyboard.type("补充：新说法见附录")
    page.keyboard.press("Control+Enter")
    wait_for(lambda: len(get()["thread"]) == 2, what="回复写进文件")
    assert get()["thread"][1]["body"] == "补充：新说法见附录" and get()["updatedAt"] >= get()["createdAt"]
    # Esc 取消
    page.focus(card)
    page.keyboard.press("r")
    wait_for(lambda: page.evaluate(f"() => !!document.querySelector(\"{card} .cmt-input\")"), what="回复框")
    page.keyboard.type("不要了")
    page.keyboard.press("Escape")
    wait_for(lambda: not page.evaluate(f"() => !!document.querySelector(\"{card} .cmt-input\")"), what="Esc 收起回复框")
    assert len(get()["thread"]) == 2
    # 编辑自己的批注（⋯ 菜单）
    page.click(card + " [data-act='more']")
    menu_click(page, "编辑")
    wait_for(lambda: page.evaluate(f"() => document.querySelector(\"{card} .cmt-input\")?.value") == "这里改成新说法", what="编辑框")
    page.fill(card + " .cmt-input", "这里改成新说法（已核对）")
    page.press(card + " .cmt-input", "Control+Enter")
    wait_for(lambda: get()["thread"][0]["body"] == "这里改成新说法（已核对）" and "editedAt" in get()["thread"][0], what="编辑写进文件")
    # E 解决：批注栏里隐藏，焦点交给下一张；Ctrl+Z 重新打开
    page.focus(card)
    page.keyboard.press("e")
    wait_for(lambda: get()["status"] == "resolved", what="E 解决")
    res = get()["resolution"]
    assert res["by"]["kind"] == "human" and res["at"], res
    wait_for(lambda: all(c["id"] != cid for c in rail_cards(page)), what="已解决的批注从批注栏隐藏")
    assert "条批注" in " ".join(page.evaluate("() => window.__postil.status()"))
    blur(page)
    page.keyboard.press("Control+z")
    wait_for(lambda: get()["status"] == "open" and get()["resolution"] is None, what="Ctrl+Z 重新打开")
    # Delete 删除；Ctrl+Z 恢复（线程一起回来）
    wait_for(lambda: page.evaluate(f"() => !!document.querySelector(\"{card}\")"), what="卡片回来")
    page.focus(card)
    page.keyboard.press("Delete")
    wait_for(lambda: get() is None, what="Delete 删除")
    assert "已删除批注" in page.evaluate("() => document.getElementById('toast').textContent")
    blur(page)
    page.keyboard.press("Control+z")
    wait_for(lambda: get() is not None and len(get()["thread"]) == 2, what="Ctrl+Z 恢复删除")
    # 提示条上的“撤销”按钮
    page.focus(card)
    page.keyboard.press("e")
    wait_for(lambda: get()["status"] == "resolved", what="再次解决")
    page.click("#toast .toast-act")
    wait_for(lambda: get()["status"] == "open", what="提示条上的撤销")
    check_rail_layout(page)
    return "回复、编辑、解决、删除与撤销"


@case("批注文件被外部修改：监视后自动刷新（AI 写的批注带 AI 标记、找不到的进“失去定位”）；格式有误不覆盖；更新版本只能查看")
def t_external(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    dbg = app.debug_state(page)
    # 文档所在的文件夹和其中的 .postil 都在监视
    assert dbg["watched"] >= 2, dbg["watched"]
    data = read_side(p)
    n0 = len(data["comments"])
    agent = {"name": "Claude Code", "kind": "agent"}
    now = "2026-11-24T10:00:00+08:00"
    data["comments"].append({
        "id": "c_AGENT00000001", "kind": "comment", "priority": "could", "status": "open", "scope": "range",
        "anchor": {"quote": "用来测试划选批注", "prefix": "", "suffix": "", "line": 5, "endLine": 5, "heading": "背景", "blockHash": None, "element": None},
        "suggestion": None, "resolution": None,
        "thread": [{"id": "m_AGENT00000001", "author": agent, "at": now, "body": "建议说明测试范围"}],
        "createdAt": now, "updatedAt": now,
    })
    data["comments"].append({
        "id": "c_AGENT00000002", "kind": "comment", "priority": None, "status": "open", "scope": "range",
        "anchor": {"quote": "这段文字已经被删掉了", "prefix": "", "suffix": "", "line": 40, "endLine": 40, "heading": "不存在的标题", "blockHash": "deadbeef", "element": None},
        "suggestion": None, "resolution": None,
        "thread": [{"id": "m_AGENT00000002", "author": agent, "at": now, "body": "这里的数字有误"}],
        "createdAt": now, "updatedAt": now,
    })
    t0 = time.perf_counter()
    write_side(p, data)
    wait_for(lambda: len(comps(page)) == n0 + 2, timeout=5, what="监视到外部修改")
    METRICS["外部写入批注文件到界面刷新（ms）"] = round((time.perf_counter() - t0) * 1000)
    st = state(page)
    a = next(c for c in st["comments"] if c["id"] == "c_AGENT00000001")
    # AI 只写了原文、没写前后文：原文唯一命中就算精确定位
    assert a["located"] and a["how"] in ("exact", "quote"), a
    lost = next(c for c in st["comments"] if c["id"] == "c_AGENT00000002")
    assert not lost["located"] and st["counts"]["lost"] == 1, lost
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .rail-sec.lost .cmt-card[data-id=\"c_AGENT00000002\"] [data-act=reanchor]')"), what="失去定位分组")
    assert page.evaluate("() => !!document.querySelector('.doc.active .rail .cmt-card[data-id=\"c_AGENT00000001\"] .cmt-author.agent')")
    # 重新指定位置：选中新的文字后点按钮
    select_text(page, "最后一段")
    page.click(".doc.active .rail-sec.lost .cmt-card[data-id='c_AGENT00000002'] [data-act='reanchor']")
    wait_for(lambda: next(c for c in comps(page) if c["id"] == "c_AGENT00000002")["located"], what="重新指定位置")
    side = next(c for c in read_side(p)["comments"] if c["id"] == "c_AGENT00000002")
    assert side["anchor"]["quote"] == "最后一段" and side["thread"][0]["author"] == agent, side
    # AI 解决一条（updatedAt 更新）：界面跟着变
    data = read_side(p)
    for c in data["comments"]:
        if c["id"] == "c_AGENT00000001":
            c["status"] = "resolved"
            c["resolution"] = {"by": agent, "at": "2026-11-24T10:05:00+08:00", "note": "已补充测试范围"}
            c["updatedAt"] = "2026-11-24T10:05:00+08:00"
    write_side(p, data)
    wait_for(lambda: next(c for c in comps(page) if c["id"] == "c_AGENT00000001")["status"] == "resolved", timeout=5, what="AI 解决后刷新")
    # 格式有误：显示错误，不能修改，文件不被覆盖；修好后恢复
    good = sidecar(p).read_text(encoding="utf-8")
    write_side(p, '{ "comments": [ 这不是 JSON')
    wait_for(lambda: state(page)["error"], timeout=5, what="格式有误")
    assert "格式有误" in state(page)["error"], state(page)["error"]
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .rail-error')"), what="批注栏显示错误")
    r = page.evaluate("(id) => window.__postil.cm().reply(id, '不应该写进去')", by_quote(page, "用来测试划选批注")["id"] if comps(page) else "x")
    assert r is None and sidecar(p).read_text(encoding="utf-8") == '{ "comments": [ 这不是 JSON'
    write_side(p, good)
    wait_for(lambda: not state(page)["error"] and len(comps(page)) == n0 + 2, timeout=5, what="修好后恢复")
    # 更新版本的 Postil 写的：只能查看
    newer = json.loads(good)
    newer["version"] = 2
    newer_text = json.dumps(newer, ensure_ascii=False, indent=2)
    write_side(p, newer_text)
    wait_for(lambda: state(page)["readonly"], timeout=5, what="更新版本只读")
    cid = comps(page)[0]["id"]
    assert page.evaluate("(id) => window.__postil.cm().reply(id, '不应该写进去')", cid) is None
    assert sidecar(p).read_text(encoding="utf-8") == newer_text
    r = page.evaluate("""(p) => window.__TAURI__.core.invoke('comments_apply', { path: p, ops: [{ op: 'delete', id: 'x' }] }).then(() => 'ok', (e) => String(e))""", p)
    assert "更新版本" in r, r
    write_side(p, good)
    wait_for(lambda: not state(page)["readonly"], timeout=5, what="恢复可写")
    return "外部新增、解决、失去定位、重新指定位置、格式有误、只读"


@case("并发写入：别的程序持有文件锁时等待，按 ID 合并，不丢别人的修改")
def t_lock(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    cid = comps(page)[0]["id"]
    lock = sidecar(p).parent / ".lock"
    fd = os.open(str(lock), os.O_RDWR | os.O_CREAT)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    try:
        page.evaluate("(id) => { window.__lockT = null; window.__postil.cm().reply(id, '锁期间的回复').then((s) => { window.__lockT = !!s; }); }", cid)
        # 持有锁的“别人”同时加了一条批注
        data = read_side(p)
        now = "2026-11-24T11:00:00+08:00"
        data["comments"].append({
            "id": "c_OTHER0000001", "kind": "comment", "priority": None, "status": "open", "scope": "document", "anchor": None,
            "suggestion": None, "resolution": None,
            "thread": [{"id": "m_OTHER0000001", "author": {"name": "同事", "kind": "human"}, "at": now, "body": "我也看过了"}],
            "createdAt": now, "updatedAt": now,
        })
        write_side(p, data)
        time.sleep(1.2)
        assert page.evaluate("() => window.__lockT") is None, "持有锁时不应该写入"
        assert "锁期间的回复" not in sidecar(p).read_text(encoding="utf-8")
    finally:
        os.lseek(fd, 0, 0)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        os.close(fd)
    wait_for(lambda: page.evaluate("() => window.__lockT") is True, timeout=6, what="锁释放后写入")
    side = read_side(p)
    ids = [c["id"] for c in side["comments"]]
    assert "c_OTHER0000001" in ids, "别人加的批注丢了"
    c = next(c for c in side["comments"] if c["id"] == cid)
    assert c["thread"][-1]["body"] == "锁期间的回复", c["thread"]
    wait_for(lambda: any(c["id"] == "c_OTHER0000001" for c in comps(page)), what="界面上也有别人的批注")
    # 同一条批注，两边都改：updatedAt 新的为准，线程按消息 ID 合并
    data = read_side(p)
    other = next(c for c in data["comments"] if c["id"] == "c_OTHER0000001")
    older = json.loads(json.dumps(other))
    older["priority"] = "could"
    older["updatedAt"] = "2026-01-01T00:00:00+08:00"
    older["thread"].append({"id": "m_OLDREPLY0001", "author": {"name": "同事", "kind": "human"}, "at": "2026-01-01T00:00:00+08:00", "body": "旧副本里的回复"})
    page.evaluate("(c) => window.__postil.cm().restore([c])", older)
    wait_for(lambda: len(next(c for c in read_side(p)["comments"] if c["id"] == "c_OTHER0000001")["thread"]) == 2, what="线程合并")
    merged = next(c for c in read_side(p)["comments"] if c["id"] == "c_OTHER0000001")
    assert merged["priority"] is None and merged["updatedAt"] == other["updatedAt"], merged
    page.evaluate("() => window.__postil.cm().remove('c_OTHER0000001')")
    wait_for(lambda: all(c["id"] != "c_OTHER0000001" for c in read_side(p)["comments"]), what="清理")
    return "等锁、合并"


@case("重新定位测试集：AI 改写批注所在段落的部分字句后，≥ 90% 的批注仍能定位到原文")
def t_relocate(app: Postil):
    page = MAIN["page"]
    p = write_text("relocate.md", RELOC_MD)
    open_doc(app, page, p)
    ids = page.evaluate("""async (quotes) => {
      const v = window.__postil.mgr.active().view;
      const cm = v.cmts;
      const out = [];
      for (const q of quotes) {
        const idx = cm.index();
        const a = idx.text.indexOf(q);
        if (a < 0) { out.push(null); continue; }
        const r = cm.anchorForRange(idx.range(a, a + q.length));
        out.push(await cm.add({ scope: 'range', body: '批注：' + q, anchor: r.anchor }));
      }
      return out;
    }""", [q for q, _ in RELOC_SET])
    assert all(ids), ids
    assert all(c["how"] == "exact" for c in comps(page)), "改写前应全部精确定位"
    seq0 = Postil.active(page)["renderSeq"]
    t0 = time.perf_counter()
    ev(page, "v.setText(a)", RELOC_NEW)
    wait_for(lambda: Postil.active(page)["renderSeq"] > seq0, what="改写后重新渲染")
    time.sleep(0.3)
    METRICS["改写后重新渲染并定位 20 条批注（ms）"] = round((time.perf_counter() - t0) * 1000)
    lines = RELOC_NEW.split("\n")
    st = {c["id"]: c for c in comps(page)}
    ok, how, misses = 0, {}, []
    for cid, (q, want) in zip(ids, RELOC_SET):
        c = st[cid]
        how[c["how"] or "lost"] = how.get(c["how"] or "lost", 0) + 1
        want_line = next(i for i, l in enumerate(lines) if want in l)
        good = c["located"] and c["text"] is not None and difflib.SequenceMatcher(None, c["text"], want).ratio() >= 0.7 and c["at"] is not None and abs(c["at"] - want_line) <= 1
        if good:
            ok += 1
        else:
            misses.append(f"{q} → {c['how']} {c['text']!r} 行 {c['at']}（应为 {want_line}）")
        # 原文变了的（原文已经不在新文字里），exact 为 false（卡片显示“原文已变化”）
        if c["located"] and c["text"] and q not in RELOC_NEW:
            assert c["exact"] is False, c
    ratio = ok / len(RELOC_SET)
    METRICS["重新定位测试集：定位到原文"] = f"{ok}/{len(RELOC_SET)}（{ratio:.0%}）"
    METRICS["重新定位方式"] = how
    assert ratio >= 0.9, misses
    # 原文变了的卡片提示“原文已变化，可能已处理”，可以一键解决
    changed = next(cid for cid, (q, want) in zip(ids, RELOC_SET) if q not in RELOC_NEW and st[cid]["text"])
    wait_for(lambda: page.evaluate("(id) => !!document.querySelector(`.doc.active .rail .cmt-card.changed[data-id=\"${id}\"] .cmt-warn [data-act=resolve]`)", changed), what="原文已变化提示")
    return f"{ok}/{len(RELOC_SET)} 定位到原文；未定位：{'；'.join(misses) or '无'}"


@case("窗口窄于 1100px：批注栏收进左侧栏的批注列表；筛选、排序、Alt+↓ / Alt+↑、点击高亮激活")
def t_narrow(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    open_doc(app, page, p)
    wait_for(lambda: state(page)["path"].endswith("review.md") and len(comps(page)) >= 5, what="回到 review.md")
    set_width(page, 1000)
    wait_for(lambda: not state(page)["rail"]["on"], what="窄窗口收起批注栏")
    page.click("#sb-cmt")
    wait_for(lambda: (page.evaluate("() => window.__postil.sidebar()") or {}).get("panel") == "comments", what="状态栏打开批注列表")
    sb = page.evaluate("() => window.__postil.sidebar()")
    assert sb["visible"], sb
    open_n = state(page)["counts"]["open"]
    wait_for(lambda: len(page.evaluate("() => window.__postil.sidebar().comments.items")) == open_n, what="列表显示待处理的批注")
    groups = page.evaluate("() => window.__postil.sidebar().comments.groups")
    assert groups[0].startswith("全文意见") and any(g.startswith("正文") for g in groups), groups
    # 按类型筛选
    page.click("#sidebar .cl-bar [data-act='filter']")
    menu_click(page, "提问")
    items = page.evaluate("() => window.__postil.sidebar().comments.items")
    kinds = {c["id"]: c["kind"] for c in comps(page)}
    assert items and all(kinds[i] == "question" for i in items), items
    page.click("#sidebar .cl-bar [data-act='filter']")
    menu_click(page, "全部类型")
    # 已解决的
    page.click("#sidebar .cl-bar [data-act='filter']")
    menu_click(page, "已解决")
    items = page.evaluate("() => window.__postil.sidebar().comments.items")
    status = {c["id"]: c["status"] for c in comps(page)}
    assert items and all(status[i] == "resolved" for i in items), items
    page.click("#sidebar .cl-bar [data-act='filter']")
    menu_click(page, "待处理")
    # 排序：按时间（最新的在前）
    page.click("#sidebar .cl-bar [data-act='sort']")
    assert page.evaluate("() => window.__postil.sidebar().comments.filter.sort") == "time"
    page.click("#sidebar .cl-bar [data-act='sort']")
    # Alt+↓ / Alt+↑：按位置依次跳到下一条 / 上一条
    blur(page)
    page.evaluate("() => window.__postil.cm().activate(null, { scroll: false })")
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.read.scrollTop = 0; }")
    order = page.evaluate("() => window.__postil.cm().ordered().map((c) => c.id)")
    assert len(order) >= 4, order
    page.keyboard.press("Alt+ArrowDown")
    wait_for(lambda: state(page)["active"] == order[0], what="Alt+↓ 第一条")
    page.keyboard.press("Alt+ArrowDown")
    wait_for(lambda: state(page)["active"] == order[1], what="Alt+↓ 第二条")
    page.keyboard.press("Alt+ArrowUp")
    wait_for(lambda: state(page)["active"] == order[0], what="Alt+↑ 回到第一条")
    wait_for(lambda: page.evaluate("(id) => !!document.querySelector(`#sidebar .cmt-card.active[data-id=\"${id}\"]`)", order[0]), what="列表里的卡片激活")
    # 列表里回复（批注栏收起时在这里操作）
    page.click(f"#sidebar .cmt-card[data-id='{order[0]}'] [data-act='reply']")
    wait_for(lambda: page.evaluate("() => document.activeElement && document.activeElement.matches('#sidebar .cmt-input')"), what="列表里的回复框")
    page.keyboard.type("列表里回复")
    page.keyboard.press("Control+Enter")
    wait_for(lambda: any(m["body"] == "列表里回复" for c in read_side(p)["comments"] for m in c["thread"]), what="列表里回复写进文件")
    # 点正文里的高亮：激活对应的批注
    page.evaluate("() => window.__postil.cm().activate(null, { scroll: false })")
    rid = by_quote(page, "给出评审结论")["id"]
    pt = page.evaluate("""(id) => { const r = window.__postil.cm().loc.get(id).range; r.startContainer.parentElement.scrollIntoView({ block: 'center' });
      const q = r.getClientRects()[0]; return [q.left + q.width / 2, q.top + q.height / 2]; }""", rid)
    page.mouse.click(pt[0], pt[1])
    wait_for(lambda: state(page)["active"] == rid, what="点高亮激活")
    # 宽窗口：批注栏回来；分屏时阅读视图太窄也收起
    set_width(page, 1500)
    wait_for(lambda: state(page)["rail"]["on"], what="宽窗口显示批注栏")
    page.evaluate("() => window.__postil.setMode('split')")
    wait_for(lambda: not state(page)["rail"]["on"], what="分屏时收起批注栏")
    page.evaluate("() => window.__postil.setMode('read')")
    wait_for(lambda: state(page)["rail"]["on"], what="回到阅读显示批注栏")
    check_rail_layout(page)
    return "收起、列表、筛选、排序、跳转、回复、点击高亮"


@case("批注栏开关和侧栏面板按窗口记住；作者名设置后用于新批注")
def t_prefs(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    page.click("#cmt-btn")
    wait_for(lambda: not state(page)["rail"]["on"], what="关闭批注栏")
    side = page.evaluate("() => window.__postil.snapshot().side")
    assert side["rail"] is False and side["panel"] == page.evaluate("() => window.__postil.sidebar().panel"), side
    page.click("#cmt-btn")
    wait_for(lambda: state(page)["rail"]["on"], what="打开批注栏")
    assert page.evaluate("() => window.__postil.snapshot().side.rail") is True
    page.evaluate("() => window.__postil.setSettings({ comments: { author: '  评审人甲  ' } })")
    wait_for(lambda: page.evaluate("() => window.__postil.settings().comments.author") == "评审人甲", what="作者名")
    select_text(page, "测试划选")
    page.keyboard.press("Control+Alt+KeyM")
    submit(page, "作者名测试")
    c = read_side(p)["comments"][-1]
    assert c["thread"][0]["author"]["name"] == "评审人甲", c["thread"][0]
    page.evaluate("(id) => window.__postil.cm().remove(id)", c["id"])
    page.evaluate("() => window.__postil.setSettings({ comments: { author: '' } })")
    return ""


@case("关闭再打开：批注照旧显示；另存为的新文件带上批注；批注全部删掉后批注文件也删掉")
def t_persist(app: Postil):
    page = MAIN["page"]
    p = str(docs() / "review.md")
    before = {c["id"]: c["located"] for c in comps(page)}
    tid = page.evaluate("() => window.__postil.mgr.active().id")
    page.evaluate("(id) => window.__postil.close(id)", tid)
    wait_for(lambda: not any((t["path"] or "").endswith("review.md") for t in Postil.snapshot(page)["tabs"]), what="关闭标签")
    open_doc(app, page, p)
    wait_for(lambda: {c["id"]: c["located"] for c in comps(page)} == before, timeout=6, what="重新打开后批注一样")
    # 另存为：comments_copy 把批注复制到新文件（新文件已经有批注时不动）
    to = write_text("review-copy.md", REVIEW_MD)
    n = page.evaluate("([a, b]) => window.__TAURI__.core.invoke('comments_copy', { from: a, to: b })", [p, to])
    assert n == len(before), n
    cp = read_side(to)
    assert cp["file"] == "review-copy.md" and len(cp["comments"]) == len(before), cp["file"]
    assert page.evaluate("([a, b]) => window.__TAURI__.core.invoke('comments_copy', { from: a, to: b })", [p, to]) == 0
    # 新文件的批注全部删掉：批注文件删掉
    open_doc(app, page, to)
    wait_for(lambda: len(comps(page)) == len(before), what="新文件的批注")
    page.evaluate("() => { const cm = window.__postil.cm(); return cm.apply(cm.list.map((c) => ({ op: 'delete', id: c.id }))); }")
    wait_for(lambda: not sidecar(to).exists(), what="批注全部删掉后删除批注文件")
    assert read_side(p) is not None
    return f"{len(before)} 条批注"


@case("日志里没有前端错误")
def t_no_errors(app: Postil):
    log = app.log_text()
    bad = [l for l in log.splitlines() if ("[js-error]" in l or "[error]" in l) and not any(e in l for e in EXPECTED_LOG)]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f4-"))
    global WORK
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    shutil.rmtree(work / "docs", ignore_errors=True)
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        t_create(app)
        if not app.alive():
            raise SystemExit("应用没有启动")
        for t in (t_suggest, t_thread, t_external, t_lock, t_relocate, t_narrow, t_prefs, t_persist, t_no_errors):
            if not app.alive():
                raise SystemExit("应用意外退出")
            t(app)
    finally:
        app.kill()
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    print("指标：" + json.dumps(METRICS, ensure_ascii=False))
    (work / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
