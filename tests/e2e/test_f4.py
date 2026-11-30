"""F4 批注端到端测试：新建（浮动工具栏、块的 💬 按钮、Ctrl+Alt+M、右键菜单）、四类对象、批注文件格式、
线程与快捷键、解决和删除（Ctrl+Z 撤销）、修改建议（预览、应用、撤销）、批注文件被外部修改（监视刷新、格式有误不覆盖、
更新版本只读）、并发写入（文件锁、按 ID 合并）、重新定位测试集（AI 改写后 ≥ 90%）、窄窗口收进批注列表（筛选、排序、
Alt+↓ / Alt+↑）、按窗口记住批注栏开关、关闭重开与另存为复制批注、交给 AI（复制为提示词、审阅文件双向同步、
postil review，以及复制前先同步、同步失败不交出、只读审阅文件、只定位到标题、单元格挪动、模板长度等边界）。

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
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}
# 测试故意制造的错误在日志里留下的记录：最后检查日志时不算前端错误
EXPECTED_LOG = ["修改批注失败", "批注文件格式有误", "更新版本的 Postil", "批注文件太大", "同步审阅文件失败"]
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

    def close_active_tab(discard=False):
        tid = page.evaluate("() => window.__postil.mgr.active().id")
        page.evaluate("(id) => { window.__postil.close(id); }", tid)
        if discard:
            wait_for(lambda: bool(page.evaluate("() => window.__postil.dialog()")), what="关闭确认框")
            page.evaluate("() => window.__postil.answer('discard')")
        wait_for(lambda: all(t["id"] != tid for t in Postil.snapshot(page)["tabs"]), what="关闭临时标签")

    def wait_render(seq0):
        wait_for(lambda: ev(page, "v.renderSeq") > seq0 and ev(page, "cm.relocRaf === 0"), what="阅读视图刷新并重新定位")

    try:
        # 01 链接显示文字建议：不能改到链接地址，也不能吞掉 ](地址)
        p_link = write_text("link-suggest.md", "[**Road**map](Roadmap.md)\n\n[Roadmap](Roadmap.md)\n\n[**Road**map](Roadmap.md) and Roadmap\n\n[Other](Roadmap.md)\n")
        open_doc(app, page, p_link)
        select_text(page, "Roadmap", nth=0)
        page.keyboard.press("Control+Alt+KeyM")
        l1 = submit(page, "", kind="suggestion", replace="Plan")
        seq0 = ev(page, "v.renderSeq")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", l1) is True
        lines = ev(page, "ed.text()").split("\n")
        assert lines[0] == "[Plan](Roadmap.md)", lines[0]
        assert next(x for x in read_side(p_link)["comments"] if x["id"] == l1)["status"] == "resolved"
        wait_render(seq0)
        # 第二段纯显示文字与地址同名
        select_text(page, "Roadmap", nth=0)
        page.keyboard.press("Control+Alt+KeyM")
        l2 = submit(page, "", kind="suggestion", replace="Plan")
        seq0 = ev(page, "v.renderSeq")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", l2) is True
        assert ev(page, "ed.text()").split("\n")[2] == "[Plan](Roadmap.md)"
        wait_render(seq0)
        # 第三段可见文字出现两处：拒绝自动应用，保留原文和 open
        select_text(page, "Roadmap", nth=0)
        page.keyboard.press("Control+Alt+KeyM")
        l3 = submit(page, "", kind="suggestion", replace="Plan")
        before_l3 = ev(page, "ed.text()")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", l3) is False
        assert ev(page, "ed.text()") == before_l3
        assert next(x for x in read_side(p_link)["comments"] if x["id"] == l3)["status"] == "open"
        # 第四段只有链接地址含 Roadmap：拒绝自动应用，不改地址
        side_l = read_side(p_link)
        now_iso = "2026-11-24T10:00:00+08:00"
        side_l["comments"].append({
            "id": "c_URLONLY00001", "kind": "suggestion", "priority": None, "status": "open", "scope": "range",
            "anchor": {"quote": "Roadmap", "prefix": "", "suffix": "", "line": 7, "endLine": 7, "heading": None, "blockHash": None, "element": None},
            "suggestion": {"replace": "Plan"}, "resolution": None,
            "thread": [{"id": "m_URLONLY00001", "author": {"name": "tester", "kind": "human"}, "at": now_iso, "body": ""}],
            "createdAt": now_iso, "updatedAt": now_iso,
        })
        write_side(p_link, side_l)
        wait_for(lambda: any(c["id"] == "c_URLONLY00001" for c in comps(page)), what="加载仅地址同名建议")
        assert page.evaluate("() => window.__postil.cm().applySuggestion('c_URLONLY00001')") is False
        assert ev(page, "ed.text()").split("\n")[6] == "[Other](Roadmap.md)"
        close_active_tab(discard=True)

        # 02 重复文字超过 1,000 次：第 1,010 段的 mark 应准确高亮并改在第 1,010 段
        many_text = "\n\n".join(f"Item {i:04d}, mark." for i in range(1, 1011)) + "\n"
        p_many = write_text("many-marks.md", many_text)
        open_doc(app, page, p_many)
        m_id = page.evaluate("""async () => {
          const cm = window.__postil.cm();
          const idx = cm.index();
          const pos = idx.text.indexOf('Item 1010, mark.');
          const a = pos + 'Item 1010, '.length;
          const r = cm.anchorForRange(idx.range(a, a + 4));
          return cm.add({ scope: 'range', kind: 'suggestion', anchor: r.anchor, replace: 'done', body: '' });
        }""")
        assert m_id
        st_m = next(c for c in comps(page) if c["id"] == m_id)
        assert st_m["located"] and st_m["at"] == 2018 and st_m["text"] == "mark", st_m
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", m_id) is True
        mlines = ev(page, "ed.text()").split("\n")
        assert mlines[2018] == "Item 1010, done.", mlines[2018]
        assert mlines[18] == "Item 0010, mark.", mlines[18]
        close_active_tab(discard=True)

        # 03 删除型建议撤销：原区间之前插入/删除应恢复到正确位置；原区间再编辑应拒恢复并保留提示
        p_del = write_text("del-undo.md", "red blue green\n")
        open_doc(app, page, p_del)
        select_text(page, "blue")
        page.keyboard.press("Control+Alt+KeyM")
        d_id = submit(page, "", kind="suggestion", replace="")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", d_id) is True
        assert ev(page, "ed.text()") == "red  green\n"
        ev(page, "ed.applyChange(0, 0, 'Intro: ')")
        assert ev(page, "ed.text()") == "Intro: red  green\n"
        assert page.evaluate("() => window.__postil.cm().undo()") is True
        assert ev(page, "ed.text()") == "Intro: red blue green\n"
        wait_for(lambda: next(x for x in read_side(p_del)["comments"] if x["id"] == d_id)["status"] == "open", what="撤销删除建议后重开")
        # 之前删除文字
        seq0 = ev(page, "v.renderSeq")
        ev(page, "ed.applyChange(0, 7, '')")
        wait_render(seq0)
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", d_id) is True
        assert ev(page, "ed.text()") == "red  green\n"
        ev(page, "ed.applyChange(0, 3, '')")
        assert ev(page, "ed.text()") == "  green\n"
        assert page.evaluate("() => window.__postil.cm().undo()") is True
        assert ev(page, "ed.text()") == " blue green\n"
        # 原删除点再编辑（删去相邻空格）：不插回文字，且提示不被“已撤销”覆盖
        seq0 = ev(page, "v.renderSeq")
        ev(page, "ed.applyChange(0, 0, 'red')")
        wait_render(seq0)
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", d_id) is True
        assert ev(page, "ed.text()") == "red  green\n"
        ev(page, "ed.applyChange(3, 4, '')")
        assert ev(page, "ed.text()") == "red green\n"
        assert page.evaluate("() => window.__postil.cm().undo()") is True
        assert ev(page, "ed.text()") == "red green\n"
        toast_txt = page.evaluate("() => document.getElementById('toast').textContent")
        assert "没有恢复" in toast_txt, toast_txt
        close_active_tab(discard=True)

        # 06 应用建议后放弃保存 vs 保存：重开文档后原文与解决状态须一致
        p_disc = write_text("discard-save.md", "Target sentence.\n")
        open_doc(app, page, p_disc)
        select_text(page, "Target")
        page.keyboard.press("Control+Alt+KeyM")
        ds_id = submit(page, "", kind="suggestion", replace="Updated")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", ds_id) is True
        assert ev(page, "ed.text()") == "Updated sentence.\n" and ev(page, "v.dirty")
        close_active_tab(discard=True)
        assert Path(p_disc).read_text(encoding="utf-8") == "Target sentence.\n"
        ds_c = next(x for x in read_side(p_disc)["comments"] if x["id"] == ds_id)
        assert ds_c["status"] == "open" and ds_c["resolution"] is None, ds_c
        # 重开再应用并保存：磁盘与解决记录相符
        open_doc(app, page, p_disc)
        wait_for(lambda: state(page)["counts"]["open"] == 1 and state(page)["counts"]["resolved"] == 0 and any(c["id"] == ds_id and c["located"] for c in comps(page)), what="重开后批注为待处理")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", ds_id) is True
        assert page.evaluate("() => window.__postil.save()") is True
        wait_for(lambda: not ev(page, "v.dirty"), what="保存应用后的修改")
        close_active_tab(discard=False)
        open_doc(app, page, p_disc)
        assert Path(p_disc).read_text(encoding="utf-8") == "Updated sentence.\n"
        wait_for(lambda: state(page)["counts"]["open"] == 0 and state(page)["counts"]["resolved"] == 1, what="保存后重开为已解决")
        ds_c = next(x for x in read_side(p_disc)["comments"] if x["id"] == ds_id)
        assert ds_c["resolution"]["note"] == "已应用修改建议", ds_c
        close_active_tab(discard=False)

        # 07 批注文件只读（已知只读 + 提交期写入失败）：应用不能改正文，不能出成功提示
        p_ro = write_text("ro-apply.md", "Target sentence.\n")
        open_doc(app, page, p_ro)
        select_text(page, "Target")
        page.keyboard.press("Control+Alt+KeyM")
        ro_id = submit(page, "", kind="suggestion", replace="Changed")
        v1_raw = read_side(p_ro)
        v2_raw = json.loads(json.dumps(v1_raw))
        v2_raw["version"] = 2
        write_side(p_ro, v2_raw)
        wait_for(lambda: state(page)["readonly"], timeout=5, what="旁路进入只读")
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", ro_id) is False
        assert ev(page, "v.text()") == "Target sentence.\n" and not ev(page, "v.dirty")
        assert "已应用修改建议" not in page.evaluate("() => document.getElementById('toast').textContent")
        assert read_side(p_ro)["comments"][0]["status"] == "open"
        # 提交期写入失败（页面尚未感知变为 v2）
        write_side(p_ro, v1_raw)
        wait_for(lambda: not state(page)["readonly"], timeout=5, what="旁路恢复可写")
        write_side(p_ro, v2_raw)
        assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", ro_id) is False
        assert ev(page, "v.text()") == "Target sentence.\n" and not ev(page, "v.dirty")
        assert "已应用修改建议" not in page.evaluate("() => document.getElementById('toast').textContent")
        assert read_side(p_ro)["comments"][0]["status"] == "open"
        close_active_tab(discard=False)
    finally:
        # 无论中途是否失败，都回到 review.md 供后续用例独立运行
        page.evaluate("""async () => {
          while (window.__postil.dialog()) window.__postil.answer('cancel');
          const mgr = window.__postil.mgr;
          for (const t of mgr.tabs.slice()) {
            if (!t.path || !t.path.endsWith('review.md')) {
              if (t.view) t.view.dirty = false;
              await mgr.close(t.id, { record: false, ask: false });
            }
          }
        }""")
        open_doc(app, page, p)
        wait_for(lambda: state(page)["path"].endswith("review.md"), what="回到 review.md")
    return "预览、应用、撤销、跨格式、链接、千次重复、删除撤销、放弃保存、只读拦截"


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
    wait_for(lambda: page.locator("#toast.show").filter(has_text="已删除批注").is_visible(), what="删除回执显示撤销提示")
    blur(page)
    page.keyboard.press("Control+z")
    wait_for(lambda: get() is not None and len(get()["thread"]) == 2, what="Ctrl+Z 恢复删除")
    # 提示条上的“撤销”按钮
    page.focus(card)
    page.keyboard.press("e")
    wait_for(lambda: get()["status"] == "resolved", what="再次解决")
    page.click("#toast .toast-act")
    wait_for(lambda: get()["status"] == "open", what="提示条上的撤销")
    # 08 撤销写入失败：不提示成功、保留撤销记录，恢复可写后重试成功
    page.focus(card)
    page.keyboard.press("e")
    wait_for(lambda: get()["status"] == "resolved", what="准备只读撤销测试")
    v1_snap = read_side(p)
    v2_snap = json.loads(json.dumps(v1_snap))
    v2_snap["version"] = 2
    try:
        write_side(p, v2_snap)
        wait_for(lambda: state(page)["readonly"], timeout=5, what="只读状态")
        assert page.evaluate("() => window.__postil.cm().undo()") is False
        assert "已撤销：解决" not in page.evaluate("() => document.getElementById('toast').textContent")
        assert page.evaluate("() => window.__postil.cm().canUndo()") is True
        assert get()["status"] == "resolved"
    finally:
        write_side(p, v1_snap)
        wait_for(lambda: not state(page)["readonly"], timeout=5, what="恢复可写")
    blur(page)
    page.keyboard.press("Control+z")
    wait_for(lambda: get()["status"] == "open", what="恢复可写后重试撤销成功")
    assert "已撤销：解决" in page.evaluate("() => document.getElementById('toast').textContent")
    check_rail_layout(page)
    return "回复、编辑、解决、删除、撤销与只读失败保留撤销栈"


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
    # 12 同目录持续生成其他文件时，外部批注修改仍应及时刷新（不饿死）
    stop_noise = threading.Event()
    noise_dir = Path(p).parent

    def make_noise():
        k = 0
        while not stop_noise.is_set():
            (noise_dir / f"noise-{k % 6}.tmp").write_text(str(k), encoding="utf-8")
            k += 1
            time.sleep(0.025)

    nt = threading.Thread(target=make_noise, daemon=True)
    nt.start()
    try:
        time.sleep(0.15)
        data = read_side(p)
        data["comments"].append({
            "id": "c_NOISE0000001", "kind": "comment", "priority": None, "status": "open", "scope": "document",
            "anchor": None, "suggestion": None, "resolution": None,
            "thread": [{"id": "m_NOISE0000001", "author": agent, "at": now, "body": "目录活动期间的外部批注"}],
            "createdAt": now, "updatedAt": now,
        })
        t_noise = time.perf_counter()
        write_side(p, data)
        wait_for(lambda: any(c["id"] == "c_NOISE0000001" for c in comps(page)), timeout=1.5, what="目录活动期间刷新外部批注")
        METRICS["目录持续活动时外部批注刷新（ms）"] = round((time.perf_counter() - t_noise) * 1000)
    finally:
        stop_noise.set()
        nt.join(timeout=2)
        for nf in noise_dir.glob("noise-*.tmp"):
            nf.unlink(missing_ok=True)
    write_side(p, good)
    wait_for(lambda: all(c["id"] != "c_NOISE0000001" for c in comps(page)), timeout=5, what="清理噪音测试批注")
    return "外部新增、解决、失去定位、重新指定位置、格式有误、只读、目录活动期及时刷新"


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

    # 04 “删除所有已解决”：持锁期间同事重开并加回复的不应被删，仍已解决被删的撤销应找回新回复
    data = read_side(p)
    res_now = "2026-11-24T11:10:00+08:00"
    for cid_x, body_x in [("c_DEL_REOPEN01", "会被同事重开"), ("c_DEL_KEEP0001", "仍已解决且有新回复")]:
        data["comments"].append({
            "id": cid_x, "kind": "comment", "priority": None, "status": "resolved", "scope": "document", "anchor": None,
            "suggestion": None, "resolution": {"by": {"name": "我", "kind": "human"}, "at": res_now},
            "thread": [{"id": f"m_{cid_x}", "author": {"name": "我", "kind": "human"}, "at": res_now, "body": body_x}],
            "createdAt": res_now, "updatedAt": res_now,
        })
    write_side(p, data)
    wait_for(lambda: all(any(c["id"] == x and c["status"] == "resolved" for c in comps(page)) for x in ("c_DEL_REOPEN01", "c_DEL_KEEP0001")), timeout=5, what="加载两条已解决测试批注")
    fd = os.open(str(lock), os.O_RDWR | os.O_CREAT)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    try:
        page.evaluate("() => { window.__delRes = null; window.__postil.cm().deleteResolved().then((n) => { window.__delRes = n; }); }")
        time.sleep(0.15)
        data = read_side(p)
        for c in data["comments"]:
            if c["id"] == "c_DEL_REOPEN01":
                c["status"] = "open"
                c["resolution"] = None
                c["updatedAt"] = "2026-11-24T11:15:00+08:00"
                c["thread"].append({"id": "m_REOPEN_NEW", "author": {"name": "同事", "kind": "human"}, "at": "2026-11-24T11:15:00+08:00", "body": "请再核对一下"})
            elif c["id"] == "c_DEL_KEEP0001":
                c["updatedAt"] = "2026-11-24T11:16:00+08:00"
                c["thread"].append({"id": "m_KEEP_NEW", "author": {"name": "同事", "kind": "human"}, "at": "2026-11-24T11:16:00+08:00", "body": "补充记录"})
        write_side(p, data)
        time.sleep(0.25)
    finally:
        os.lseek(fd, 0, 0)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        os.close(fd)
    wait_for(lambda: page.evaluate("() => window.__delRes") is not None, timeout=6, what="清理已解决完成")
    side = read_side(p)
    reopened = next((c for c in side["comments"] if c["id"] == "c_DEL_REOPEN01"), None)
    assert reopened is not None and reopened["status"] == "open" and any(m["body"] == "请再核对一下" for m in reopened["thread"]), reopened
    assert all(c["id"] != "c_DEL_KEEP0001" for c in side["comments"]), "仍为已解决的批注应被删除"
    # 撤销批量清理：应恢复带同事新回复的 c_DEL_KEEP0001
    assert page.evaluate("() => window.__postil.cm().undo()") is True
    restored = next((c for c in read_side(p)["comments"] if c["id"] == "c_DEL_KEEP0001"), None)
    assert restored is not None and any(m["body"] == "补充记录" for m in restored["thread"]), restored
    page.evaluate("() => window.__postil.cm().apply([{ op: 'delete', id: 'c_DEL_REOPEN01' }, { op: 'delete', id: 'c_DEL_KEEP0001' }])")
    wait_for(lambda: all(c["id"] not in ("c_DEL_REOPEN01", "c_DEL_KEEP0001") for c in read_side(p)["comments"]), what="清理 04 测试批注")

    # 05 合并同条批注：较新回复不覆盖另一份里已编辑的消息正文（双顺序验证）
    for idx_ord, (first_k, second_k) in enumerate([("a", "b"), ("b", "a")]):
        mid_c = f"c_MERGE_ED000{idx_ord}"
        ver_a = {
            "id": mid_c, "kind": "comment", "priority": None, "status": "open", "scope": "document", "anchor": None,
            "suggestion": None, "resolution": None,
            "thread": [{"id": f"m_{mid_c}", "author": {"name": "A", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": "A 编辑后的正文", "editedAt": "2026-11-24T10:05:00+08:00"}],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:05:00+08:00",
        }
        ver_b = {
            "id": mid_c, "kind": "comment", "priority": None, "status": "open", "scope": "document", "anchor": None,
            "suggestion": None, "resolution": None,
            "thread": [
                {"id": f"m_{mid_c}", "author": {"name": "A", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": "原始正文"},
                {"id": f"m_r_{mid_c}", "author": {"name": "B", "kind": "human"}, "at": "2026-11-24T10:10:00+08:00", "body": "B 的回复"},
            ],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:10:00+08:00",
        }
        pair = {"a": ver_a, "b": ver_b}
        page.evaluate("([p, c]) => window.__TAURI__.core.invoke('comments_apply', { path: p, ops: [{ op: 'upsert', comment: c }] })", [p, pair[first_k]])
        page.evaluate("([p, c]) => window.__TAURI__.core.invoke('comments_apply', { path: p, ops: [{ op: 'upsert', comment: c }] })", [p, pair[second_k]])
        mc = next(c for c in read_side(p)["comments"] if c["id"] == mid_c)
        assert mc["thread"][0]["body"] == "A 编辑后的正文" and mc["thread"][0].get("editedAt") == "2026-11-24T10:05:00+08:00", mc
        assert len(mc["thread"]) == 2 and mc["thread"][1]["body"] == "B 的回复", mc
        page.evaluate("([p, id]) => window.__TAURI__.core.invoke('comments_apply', { path: p, ops: [{ op: 'delete', id }] })", [p, mid_c])
    wait_for(lambda: all(not c["id"].startswith("c_MERGE_ED") for c in read_side(p)["comments"]), what="清理 05 测试批注")
    return "等锁、合并、条件删除与编辑保留"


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
    # 排序：按时间（最新的在前）— 13 跨时区比较实际时刻（03:00Z 晚于 10:00+08:00）
    data_tz = read_side(p)
    data_tz["comments"].extend([
        {
            "id": "c_TZ_EARLY0001", "kind": "comment", "priority": None, "status": "open", "scope": "range",
            "anchor": {"quote": "第一段", "prefix": "", "suffix": "", "line": 5, "endLine": 5, "heading": "背景", "blockHash": None, "element": None},
            "suggestion": None, "resolution": None,
            "thread": [{"id": "m_TZ_EARLY0001", "author": {"name": "甲", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": "早一小时"}],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:00:00+08:00",
        },
        {
            "id": "c_TZ_LATE00001", "kind": "comment", "priority": None, "status": "open", "scope": "range",
            "anchor": {"quote": "评审结论", "prefix": "", "suffix": "", "line": 22, "endLine": 22, "heading": "结论", "blockHash": None, "element": None},
            "suggestion": None, "resolution": None,
            "thread": [{"id": "m_TZ_LATE00001", "author": {"name": "乙", "kind": "human"}, "at": "2026-11-24T03:00:00Z", "body": "晚一小时"}],
            "createdAt": "2026-11-24T03:00:00Z", "updatedAt": "2026-11-24T03:00:00Z",
        },
    ])
    write_side(p, data_tz)
    wait_for(lambda: all(any(c["id"] == x and c["located"] for c in comps(page)) for x in ("c_TZ_EARLY0001", "c_TZ_LATE00001")), timeout=5, what="加载跨时区测试批注")
    page.click("#sidebar .cl-bar [data-act='sort']")
    assert page.evaluate("() => window.__postil.sidebar().comments.filter.sort") == "time"
    tz_items = page.evaluate("() => window.__postil.sidebar().comments.items")
    assert tz_items.index("c_TZ_LATE00001") < tz_items.index("c_TZ_EARLY0001"), tz_items
    page.click("#sidebar .cl-bar [data-act='sort']")
    page.evaluate("() => window.__postil.cm().apply([{ op: 'delete', id: 'c_TZ_EARLY0001' }, { op: 'delete', id: 'c_TZ_LATE00001' }])")
    wait_for(lambda: all(c["id"] not in ("c_TZ_EARLY0001", "c_TZ_LATE00001") for c in comps(page)), what="清理跨时区测试批注")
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

    # 09 写盘前校验 16 MiB 上限：越界拒绝并保留原文件
    p_big = write_text("big-limit.md", "hi\n")
    big_side = sidecar(p_big)
    big_side.parent.mkdir(exist_ok=True)
    big_obj = {
        "schema": "https://postil.dev/schema/comments-v1.json", "version": 1, "file": "big-limit.md",
        "comments": [{
            "id": "c_BIG000000001", "kind": "comment", "priority": None, "status": "open", "scope": "document",
            "anchor": None, "suggestion": None, "resolution": None,
            "thread": [{"id": "m_BIG000000001", "author": {"name": "t", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": ""}],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:00:00+08:00",
        }],
    }
    base_sz = len((json.dumps(big_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    big_obj["comments"][0]["thread"][0]["body"] = "a" * (16 * 1024 * 1024 - base_sz - 100)
    big_bytes = (json.dumps(big_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    big_side.write_bytes(big_bytes)
    assert page.evaluate("(p) => window.__TAURI__.core.invoke('comments_load', { path: p }).then((s) => s.comments.length)", p_big) == 1
    big_err = page.evaluate("""(p) => window.__TAURI__.core.invoke('comments_apply', {
      path: p,
      ops: [{ op: 'reply', id: 'c_BIG000000001', message: { id: 'm_BIG_OVER', author: { name: 't', kind: 'human' }, at: '2026-11-24T10:01:00+08:00', body: '越界回复内容' } }]
    }).then(() => 'ok', (e) => String(e))""", p_big)
    assert "批注文件太大" in big_err, big_err
    assert big_side.read_bytes() == big_bytes, "超限写入失败应原样保留原文件"
    big_side.unlink(missing_ok=True)

    # 10 comments_copy 并发写入目标：目标锁内复查，遇到并发创建原样保留目标不混入
    p_csrc = write_text("copy-src.md", "src\n")
    p_cdst = write_text("copy-dst.md", "dst\n")
    write_side(p_csrc, {
        "schema": "https://postil.dev/schema/comments-v1.json", "version": 1, "file": "copy-src.md",
        "comments": [{
            "id": "c_CSRC00000001", "kind": "comment", "priority": None, "status": "open", "scope": "document",
            "anchor": None, "suggestion": None, "resolution": None,
            "thread": [{"id": "m_CSRC00000001", "author": {"name": "s", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": "源"}],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:00:00+08:00",
        }],
    })
    lock = sidecar(p_cdst).parent / ".lock"
    fd = os.open(str(lock), os.O_RDWR | os.O_CREAT)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    try:
        page.evaluate("([a, b]) => { window.__copyRes = null; window.__TAURI__.core.invoke('comments_copy', { from: a, to: b }).then((n) => { window.__copyRes = n; }); }", [p_csrc, p_cdst])
        time.sleep(0.15)
        write_side(p_cdst, {
            "schema": "https://postil.dev/schema/comments-v1.json", "version": 1, "file": "copy-dst.md",
            "comments": [{
                "id": "c_CDST00000001", "kind": "comment", "priority": None, "status": "open", "scope": "document",
                "anchor": None, "suggestion": None, "resolution": None,
                "thread": [{"id": "m_CDST00000001", "author": {"name": "d", "kind": "human"}, "at": "2026-11-24T10:02:00+08:00", "body": "并发目标"}],
                "createdAt": "2026-11-24T10:02:00+08:00", "updatedAt": "2026-11-24T10:02:00+08:00",
            }],
        })
        time.sleep(0.2)
    finally:
        os.lseek(fd, 0, 0)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        os.close(fd)
    wait_for(lambda: page.evaluate("() => window.__copyRes") is not None, timeout=6, what="并发 copy 完成")
    assert page.evaluate("() => window.__copyRes") == 0
    assert [c["id"] for c in read_side(p_cdst)["comments"]] == ["c_CDST00000001"]

    # 11 comments_copy 未来版本（v2）保留原版本、顶层扩展字段并保持只读
    p_v2s = write_text("v2-src.md", "v2\n")
    p_v2d = write_text("v2-dst.md", "v2\n")
    write_side(p_v2s, {
        "schema": "https://postil.dev/schema/comments-v2.json", "version": 2, "file": "v2-src.md",
        "reviewSession": {"id": "rs_01", "round": 2},
        "comments": [{
            "id": "c_V20000000001", "kind": "comment", "priority": None, "status": "open", "scope": "document",
            "anchor": None, "suggestion": None, "resolution": None,
            "thread": [{"id": "m_V20000000001", "author": {"name": "v", "kind": "human"}, "at": "2026-11-24T10:00:00+08:00", "body": "v2 消息"}],
            "createdAt": "2026-11-24T10:00:00+08:00", "updatedAt": "2026-11-24T10:00:00+08:00",
        }],
    })
    assert page.evaluate("([a, b]) => window.__TAURI__.core.invoke('comments_copy', { from: a, to: b })", [p_v2s, p_v2d]) == 1
    v2_copied = read_side(p_v2d)
    assert v2_copied["version"] == 2 and v2_copied["file"] == "v2-dst.md" and v2_copied.get("reviewSession") == {"id": "rs_01", "round": 2}, v2_copied
    assert page.evaluate("(p) => window.__TAURI__.core.invoke('comments_load', { path: p }).then((s) => s.readonly)", p_v2d) is True
    return f"{len(before)} 条批注 + 上限/并发复制/未来版本保留"


HANDOFF_MD = """# 迁移方案

## 3.2 切换步骤

切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。

| 阶段 | 时长 |
| --- | --- |
| 准备 | 2 小时 |
| 切换 | 30 分钟 |

工期约 3 天。

## 5 风险

回滚可以在 5 分钟内完成。
"""

HID = {k: f"c_HAND00000000{k}" for k in range(1, 7)}
MEM_TEXT_CLIP = "() => { window.__clip = []; window.__postil.useTextClipboard({ writeText: async (t) => { window.__clip.push(t); } }); }"


def handoff_comments():
    now = "2026-11-24T10:00:00+08:00"
    me = {"name": "林工", "kind": "human"}

    def c(n, kind, prio, scope, anchor, body, replace=None, status="open"):
        return {
            "id": HID[n], "kind": kind, "priority": prio, "status": status, "scope": scope, "anchor": anchor,
            "suggestion": {"replace": replace} if kind == "suggestion" else None,
            "resolution": {"by": me, "at": now} if status == "resolved" else None,
            "thread": [{"id": f"m_HAND00000000{n}", "author": me, "at": now, "body": body}],
            "createdAt": now, "updatedAt": now,
        }

    def rng(q, line, h):
        return {"quote": q, "prefix": "", "suffix": "", "line": line, "endLine": line, "heading": h, "blockHash": None, "element": None}

    return {"version": 1, "file": "交接.md", "comments": [
        # 批注时记的行号是旧的（第 3 行）：交给 AI 的是现在的位置
        c(1, "comment", "must", "range", rng("预计停机 30 分钟", 3, "3.2 切换步骤"), "停机时间没有依据，补充一次演练的实测数据。"),
        c(2, "suggestion", None, "range", rng("约 3 天", 12, "3.2 切换步骤"), "", replace="72 小时"),
        c(3, "question", "should", "range", rng("回滚可以在 5 分钟内完成", 16, "5 风险"), "这个时间的依据是什么？"),
        c(4, "comment", None, "document", None, "整体篇幅压缩到现在的一半。"),
        c(6, "comment", None, "range", rng("期间只读服务可用", 5, "3.2 切换步骤"), "已经处理过了", status="resolved"),
    ]}


def toast_text(page):
    return page.evaluate("() => document.getElementById('toast').textContent")


def wait_menu(page, title: str = ""):
    """等这一次的菜单显示出来（关掉的菜单只是隐藏、旧节点还在；新菜单要等异步读取完才显示）"""
    wait_for(lambda: page.evaluate("""(t) => {
      const m = document.getElementById('menu');
      return !m.hidden && !!m.querySelector('.menu-item') && (!t || [...m.querySelectorAll('.menu-label')].some((e) => e.textContent.includes(t)));
    }""", title), what=f"菜单 {title}")


def review_cli(app: Postil, *args: str):
    p = subprocess.run([str(app.exe), "review", *args], env=app.env(), capture_output=True, timeout=30, creationflags=0x08000000)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


@case("交给 AI：复制为提示词（Ctrl+Shift+C、批注栏按钮、模板）、审阅文件（生成、AI 勾选和处理说明同步回批注、解决/重开/删除写回）、postil review")
def t_handoff(app: Postil):
    page = MAIN["page"]
    set_width(page, 1500)
    p = write_text("交接.md", HANDOFF_MD)
    write_side(p, handoff_comments())
    open_doc(app, page, p)
    wait_for(lambda: len(comps(page)) == 5 and all(c["located"] for c in comps(page) if c["scope"] != "document"), what="批注定位")
    # 表格单元格的批注在页面里建（锚点带块指纹，和用户点单元格的 💬 一样）
    HID[5] = page.evaluate("""() => {
      const cm = window.__postil.cm();
      const td = [...cm.v.content.querySelectorAll('td')].find((x) => x.textContent.trim() === '30 分钟');
      return cm.add({ scope: 'element', anchor: cm.anchorForCell(td), body: '和正文写的一致吗？' });
    }""")
    wait_for(lambda: len(comps(page)) == 6 and all(c["located"] for c in comps(page) if c["scope"] != "document"), what="单元格批注定位")
    blur(page)
    page.evaluate(MEM_TEXT_CLIP)
    clip = lambda: page.evaluate("() => window.__clip")  # noqa: E731
    try:
        # ① 复制为提示词：Ctrl+Shift+C
        blur(page)
        page.keyboard.press("Control+Shift+KeyC")
        wait_for(lambda: len(clip()) == 1, what="提示词写进剪贴板")
        t = clip()[0]
        want = [
            f"请根据下面的审阅意见修改文件 {p}。",
            f"【必改】\n1. [{HID[1]}] 第 5 行（3.2 切换步骤）\n   原文：预计停机 30 分钟\n   意见：停机时间没有依据，补充一次演练的实测数据。",
            f"【修改建议】\n2. [{HID[2]}] 第 12 行（3.2 切换步骤）：把「约 3 天」改为「72 小时」",
            f"【提问】\n3. [{HID[3]}]（建议） 第 16 行（5 风险）：这个时间的依据是什么？\n   原文：回滚可以在 5 分钟内完成",
            f"【其他意见】\n4. [{HID[5]}] 第 10 行（3.2 切换步骤） · 表格第 2 行第 2 列\n   原文：30 分钟\n   意见：和正文写的一致吗？",
            f"【全文意见】\n- [{HID[4]}] 整体篇幅压缩到现在的一半。",
        ]
        for w in want:
            assert w in t, f"提示词里缺少：\n{w}\n---- 实际 ----\n{t}"
        assert HID[6] not in t and "MCP" not in t, t
        assert "已复制提示词（5 条批注）" in toast_text(page), toast_text(page)
        # 批注栏顶部的按钮：同样的内容
        page.click(".doc.active .rail .ai-btn[data-ai='prompt']")
        wait_for(lambda: len(clip()) == 2, what="按钮复制提示词")
        assert clip()[1] == t
        # 自定义模板（设置 comments.promptTemplate）
        page.evaluate("(t) => window.__TAURI__.core.invoke('set_settings', { patch: { comments: { promptTemplate: t } } })", "改 {name}：{each all}{id};{/each}")
        page.keyboard.press("Control+Shift+KeyC")
        wait_for(lambda: len(clip()) == 3, what="按模板复制")
        assert clip()[2] == "改 交接.md：" + "".join(f"{HID[k]};" for k in (1, 2, 3, 5, 4)), clip()[2]
        # 单元格批注的“原文”是单元格的文字；位置是所在的那一行
        # 模板对话框：有误时不保存并说明；恢复默认
        page.evaluate("() => { window.__postil.run('promptTemplate'); }")
        wait_for(lambda: (page.evaluate("() => window.__postil.dialog()") or {}).get("title") == "复制为提示词的模板", what="模板对话框")
        assert page.evaluate("() => window.__postil.dialog().input") == "改 {name}：{each all}{id};{/each}"
        page.evaluate("() => window.__postil.answer('ok', '{each all}{id}')")
        wait_for(lambda: "缺少结尾" in (page.evaluate("() => window.__postil.dialog()") or {}).get("error", ""), what="模板错误提示")
        page.evaluate("() => window.__postil.answer('reset')")
        wait_for(lambda: page.evaluate("() => window.__postil.settings().comments.promptTemplate") == "", what="恢复默认模板")
        assert json.loads((app.data_dir / "settings.json").read_text(encoding="utf-8"))["comments"]["promptTemplate"] == ""

        # ② 审阅文件：批注栏的“审阅文件 ▾” → 生成
        rp = Path(p).with_name("交接.review.md")
        page.click(".doc.active .rail .ai-btn[data-ai='review']")
        wait_menu(page)
        menu_click(page, "生成审阅文件")
        wait_for(lambda: rp.exists(), what="生成审阅文件")
        wait_for(lambda: "已生成 交接.review.md（5 条）" in toast_text(page), what="生成提示")
        text = rp.read_text(encoding="utf-8")
        assert text.startswith("---\npostil-review: 1\nfile: 交接.md\ngenerated: "), text[:120]
        for w in [
            f"## 必改\n\n- [ ] **{HID[1]}** · 第 5 行 · 3.2 切换步骤\n  > 预计停机 30 分钟\n",
            f"- [ ] **{HID[2]}** · 第 12 行 · 3.2 切换步骤：把「约 3 天」改为「72 小时」",
            f"- [ ] **{HID[5]}** · 第 10 行 · 3.2 切换步骤 · 表格第 2 行第 2 列",
            f"## 全文意见\n\n- [ ] **{HID[4]}** 整体篇幅压缩到现在的一半。",
        ]:
            assert w in text, f"审阅文件里缺少：\n{w}\n---- 实际 ----\n{text}"
        assert HID[6] not in text

        # AI 处理：勾上 c1 并写两行处理说明；c3 只回答不勾
        ai = text.replace(f"- [ ] **{HID[1]}**", f"- [x] **{HID[1]}**").replace(
            "  停机时间没有依据，补充一次演练的实测数据。\n",
            "  停机时间没有依据，补充一次演练的实测数据。\n\n  处理说明：已在 3.2 节补充演练记录，\n  实测 22 分钟。\n", 1)
        ai = ai.replace("  这个时间的依据是什么？\n", "  这个时间的依据是什么？\n\n  处理说明：依据是 11 月 8 日的演练记录。\n", 1)
        assert ai.count("处理说明：") == 2 + text.count("处理说明："), "测试替换没有生效"
        t0 = time.perf_counter()
        rp.write_text(ai, encoding="utf-8", newline="\n")
        get = lambda k: next(c for c in comps(page) if c["id"] == HID[k])  # noqa: E731
        wait_for(lambda: get(1)["status"] == "resolved" and get(3)["replies"] == 1, timeout=5, what="审阅文件同步回批注")
        METRICS["审阅文件改动到批注更新（ms）"] = round((time.perf_counter() - t0) * 1000)
        side = {c["id"]: c for c in read_side(p)["comments"]}
        ai_name = {"name": "AI", "kind": "agent"}
        assert side[HID[1]]["resolution"]["by"] == ai_name, side[HID[1]]
        assert side[HID[1]]["thread"][-1]["author"] == ai_name and side[HID[1]]["thread"][-1]["body"] == "已在 3.2 节补充演练记录，\n实测 22 分钟。"
        assert side[HID[3]]["status"] == "open" and side[HID[3]]["thread"][-1]["body"] == "依据是 11 月 8 日的演练记录。"
        wait_for(lambda: "AI 通过审阅文件解决了 1 条，写了 2 条处理说明" in toast_text(page), what="同步提示")
        # 审阅文件同步来的回复：作者“AI”不再重复标“AI”
        ev(page, "cm.activate(a)", HID[3])
        wait_for(lambda: page.evaluate("(id) => !!document.querySelector(`.doc.active .cmt-card[data-id='${id}'] .cmt-author.agent.bare`)", HID[3]), what="AI 回复的作者")
        time.sleep(0.4)
        assert rp.read_text(encoding="utf-8") == ai, "同步不应改动审阅文件"

        # 在 Postil 里解决 / 重新打开 / 删除 / 撤销删除：只改审阅文件里对应条目那一行
        def head(k):
            return next((l for l in rp.read_text(encoding="utf-8").splitlines() if f"**{HID[k]}**" in l), None)

        ev(page, "cm.resolve(a)", HID[3])
        wait_for(lambda: head(3).startswith(f"- [x] **{HID[3]}**"), what="解决后勾上")
        ev(page, "cm.reopen(a)", HID[1])
        wait_for(lambda: head(1).startswith(f"- [ ] **{HID[1]}**"), what="重新打开后取消勾选")
        assert "处理说明：已在 3.2 节补充演练记录，" in rp.read_text(encoding="utf-8"), "AI 写的内容不该被动"
        ev(page, "cm.remove(a)", HID[2])
        wait_for(lambda: "（已删除，不用处理）" in head(2) and head(2).startswith(f"- [x] ~~**{HID[2]}**"), what="删除后标记")
        ev(page, "cm.undo()")
        wait_for(lambda: head(2) == f"- [ ] **{HID[2]}** · 第 12 行 · 3.2 切换步骤：把「约 3 天」改为「72 小时」", what="撤销删除后恢复")
        time.sleep(0.4)
        assert get(1)["status"] == "open" and get(3)["status"] == "resolved", "写回审阅文件后不应再被同步改回去"
        menu_items = None
        page.click(".doc.active .rail .ai-btn[data-ai='review']")
        wait_menu(page, "AI 已处理")
        menu_items = page.evaluate("() => [...document.querySelectorAll('#menu .menu-item, #menu .menu-label')].map((e) => e.textContent)")
        page.keyboard.press("Escape")
        assert any("AI 已处理 1/5" in m for m in menu_items) and any("更新审阅文件" in m for m in menu_items), menu_items

        # 命令行（应用开着也能用）：提示词里只剩待处理的；--format review-md 重新生成
        code, out, err = review_cli(app, p)
        assert code == 0 and out.startswith(f"请根据下面的审阅意见修改文件 {p}。") and HID[1] in out and HID[3] not in out, (code, out, err)
        code, out, err = review_cli(app, "--format", "review-md", p)
        assert code == 0 and out.strip() == str(rp), (code, out, err)
        text2 = rp.read_text(encoding="utf-8")
        assert HID[3] not in text2 and f"- [ ] **{HID[1]}**" in text2 and "处理说明" not in text2.split("## 必改")[1], text2
        code, out, err = review_cli(app, "--format", "pdf", p)
        assert code == 2 and "不认识的格式" in err, (code, out, err)

        # 同名文件不是 Postil 生成的：问过才覆盖
        p2 = write_text("别人.md", "# 别人\n\n一段文字。\n")
        d2 = handoff_comments()
        d2["file"] = "别人.md"
        d2["comments"] = [dict(d2["comments"][3])]
        write_side(p2, d2)
        foreign = Path(p2).with_name("别人.review.md")
        foreign.write_text("# 我自己的笔记\n", encoding="utf-8")
        open_doc(app, page, p2)
        wait_for(lambda: len(comps(page)) == 1, what="打开第二份文档")
        ev(page, "(cm.writeReview(), 0)")
        wait_for(lambda: (page.evaluate("() => window.__postil.dialog()") or {}).get("title") == "同名文件已经存在", what="覆盖确认")
        page.evaluate("() => window.__postil.answer('cancel')")
        time.sleep(0.3)
        assert foreign.read_text(encoding="utf-8") == "# 我自己的笔记\n"
        ev(page, "(cm.writeReview(), 0)")
        wait_for(lambda: (page.evaluate("() => window.__postil.dialog()") or {}).get("title") == "同名文件已经存在", what="覆盖确认")
        page.evaluate("() => window.__postil.answer('overwrite')")
        wait_for(lambda: foreign.read_text(encoding="utf-8").startswith("---\npostil-review: 1\nfile: 别人.md"), what="覆盖")
    finally:
        page.evaluate("() => window.__postil.useTextClipboard(null)")
    return f"同步 {METRICS.get('审阅文件改动到批注更新（ms）')}ms"


EDGE = {k: f"c_EDGE00000000{k}" for k in range(1, 6)}


def edge_comment(cid: str, quote: str, line: int, heading: str, body: str):
    now = "2026-11-25T10:00:00+08:00"
    me = {"name": "林工", "kind": "human"}
    return {
        "id": cid, "kind": "comment", "priority": None, "status": "open", "scope": "range",
        "anchor": {"quote": quote, "prefix": "", "suffix": "", "line": line, "endLine": line, "heading": heading, "blockHash": None, "element": None},
        "suggestion": None, "resolution": None,
        "thread": [{"id": "m_" + cid[2:], "author": me, "at": now, "body": body}],
        "createdAt": now, "updatedAt": now,
    }


@case("交给 AI 的边界：复制前先同步、同步失败不交出、审阅文件只读时不能重新打开、同名草稿不动、只找到标题时说明引用的是旧原文、单元格挪动后的行列、模板长度上限")
def t_handoff_edges(app: Postil):
    """V0.4.2 review 03 04 08 09 10 12 15：各项分开检查，最后一起报告没过的"""
    page = MAIN["page"]
    set_width(page, 1500)
    page.evaluate(MEM_TEXT_CLIP)
    clip = lambda: page.evaluate("() => window.__clip")  # noqa: E731
    bad: list[str] = []

    def check(name, fn):
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            bad.append(f"{name}：{type(e).__name__}: {e}")
            traceback.print_exc(limit=2)

    def status(path, cid):
        return next(c for c in read_side(path)["comments"] if c["id"] == cid)

    def shown(cid):
        return next(c for c in comps(page) if c["id"] == cid)

    p = write_text("立即.md", "# 立即\n\n第一段文字需要修改。\n\n第二段文字也要看看。\n\n第三段文字最后处理。\n")
    write_side(p, {"version": 1, "file": "立即.md", "comments": [
        edge_comment(EDGE[1], "第一段文字需要修改", 3, "立即", "改一下"),
        edge_comment(EDGE[2], "第二段文字也要看看", 5, "立即", "看一下"),
        edge_comment(EDGE[3], "第三段文字最后处理", 7, "立即", "最后"),
    ]})
    rp = Path(p).with_name("立即.review.md")
    # 同目录里用户自己的同名草稿：生成审阅文件、写回勾选都不能动它们（04）
    draft = Path(p).with_name("立即.review.md.tmp")
    side_draft = sidecar(p).with_name("立即.md.comments.json.tmp")
    draft.write_text("我的草稿", encoding="utf-8")
    side_draft.write_text("另一份草稿", encoding="utf-8")
    open_doc(app, page, p)
    wait_for(lambda: len(comps(page)) == 3 and all(c["located"] for c in comps(page)), what="批注定位")
    w = ev(page, "cm.writeReview()")
    assert w and w["status"] == "written" and w["count"] == 3, w
    text = rp.read_text(encoding="utf-8")
    try:
        def copy_right_after_check():
            # 外部勾上一条，监视器还没来得及同步就复制提示词：不能再交办这一条（08）
            n0 = len(clip())
            rp.write_text(text.replace(f"- [ ] **{EDGE[1]}**", f"- [x] **{EDGE[1]}**"), encoding="utf-8", newline="\n")
            r = ev(page, "cm.copyPrompt()")
            assert r and r["count"] == 2, r
            wait_for(lambda: len(clip()) == n0 + 1, what="提示词写进剪贴板")
            assert EDGE[1] not in clip()[-1] and EDGE[2] in clip()[-1], clip()[-1]
        check("08 外部勾选后立即复制提示词", copy_right_after_check)
        wait_for(lambda: shown(EDGE[1])["status"] == "resolved", what="勾上的同步成已解决")

        def cli_stops_when_sync_fails():
            # 批注文件只读，同步写不进去：命令行不输出提示词，退出码非 0（09）
            side = sidecar(p)
            cur = rp.read_text(encoding="utf-8")
            os.chmod(side, 0o444)
            try:
                rp.write_text(cur.replace(f"- [ ] **{EDGE[2]}**", f"- [x] **{EDGE[2]}**"), encoding="utf-8", newline="\n")
                code, out, err = review_cli(app, p)
                assert code == 1 and out == "" and "同步审阅文件失败" in err, (code, out, err)
            finally:
                os.chmod(side, 0o666)
            code, out, err = review_cli(app, p)
            assert code == 0 and EDGE[3] in out and EDGE[2] not in out and EDGE[1] not in out, (code, out, err)
        check("09 命令行同步失败时不输出提示词", cli_stops_when_sync_fails)
        wait_for(lambda: shown(EDGE[2])["status"] == "resolved", what="命令行同步后刷新")

        def reopen_needs_writable_review():
            # 审阅文件只读：重新打开失败并提示，刷新后仍是已解决，两份文件一致；恢复可写后可以重新打开（03）
            before = rp.read_bytes()
            assert f"- [x] **{EDGE[1]}**".encode() in before
            os.chmod(rp, 0o444)
            try:
                ok = ev(page, "cm.reopen(a)", EDGE[1])
                assert ok is False, ok
                wait_for(lambda: "没有重新打开" in toast_text(page), what="重新打开失败的提示")
                ev(page, "cm.load()")
                time.sleep(0.5)
                c1 = status(p, EDGE[1])
                assert c1["status"] == "resolved" and shown(EDGE[1])["status"] == "resolved", c1
                assert rp.read_bytes() == before
            finally:
                os.chmod(rp, 0o666)
            assert ev(page, "cm.reopen(a)", EDGE[1]) is True
            wait_for(lambda: f"- [ ] **{EDGE[1]}**" in rp.read_text(encoding="utf-8"), what="审阅文件取消勾选")
            ev(page, "cm.load()")
            time.sleep(0.5)
            assert status(p, EDGE[1])["status"] == "open" and shown(EDGE[1])["status"] == "open"
        check("03 审阅文件只读时重新打开", reopen_needs_writable_review)

        def drafts_untouched():
            assert draft.read_text(encoding="utf-8") == "我的草稿", draft.read_text(encoding="utf-8")
            assert side_draft.read_text(encoding="utf-8") == "另一份草稿", side_draft.read_text(encoding="utf-8")
            assert "我的草稿" not in text
        check("04 同名临时草稿", drafts_untouched)

        def heading_only_says_old_quote():
            # 批注的整句删掉了，只能定位到所属的标题：说明引用的是批注时的原文（10）
            p3 = write_text("删句.md", "## 原章节\n\n另一段完全不同的内容，写的是别的事情。\n")
            write_side(p3, {"version": 1, "file": "删句.md", "comments": [edge_comment(EDGE[4], "这句话会被整句删掉", 3, "原章节", "这句要改")]})
            open_doc(app, page, p3)
            wait_for(lambda: len(comps(page)) == 1 and comps(page)[0]["id"] == EDGE[4], what="打开删句.md")
            time.sleep(0.3)
            loc = ev(page, "cm.aiLocs()[a]", EDGE[4])
            assert loc and loc.get("changed") and loc.get("line") == 1 and not loc.get("quote"), loc
            w = ev(page, "cm.writeReview()")
            assert w and w["status"] == "written", w
            t = Path(p3).with_name("删句.review.md").read_text(encoding="utf-8")
            assert f"- [ ] **{EDGE[4]}** · 第 1 行 · 原章节\n  > 这句话会被整句删掉\n" in t, t
            assert "注意：原文已变化，现在只能定位到所在的段落或标题；上面引用的是批注时的原文" in t, t
        check("10 只定位到标题", heading_only_says_old_quote)

        def moved_cell_label():
            # 被批注的单元格从第 1 行第 1 列挪到第 2 行第 2 列：行号和行列都按现在的（12）
            p4 = write_text("表格.md", "# 表\n\n| 名称 | 值 |\n| --- | --- |\n| 唯一的数值 | 甲 |\n| 乙 | 丙 |\n")
            open_doc(app, page, p4)
            wait_for(lambda: page.evaluate("() => [...window.__postil.cm().v.content.querySelectorAll('td')].length") == 4, what="表格渲染")
            cid = page.evaluate("""() => {
              const cm = window.__postil.cm();
              const td = [...cm.v.content.querySelectorAll('td')].find((x) => x.textContent.trim() === '唯一的数值');
              return cm.add({ scope: 'element', anchor: cm.anchorForCell(td), body: '核对这个值' });
            }""")
            wait_for(lambda: len(comps(page)) == 1 and comps(page)[0]["located"], what="单元格批注")
            side = read_side(p4)
            p5 = write_text("表格2.md", "# 表\n\n| 名称 | 值 |\n| --- | --- |\n| 甲 | 乙 |\n| 丙 | 唯一的数值 |\n")
            side["file"] = "表格2.md"
            write_side(p5, side)
            open_doc(app, page, p5)
            wait_for(lambda: len(comps(page)) == 1 and comps(page)[0]["located"], what="挪动后定位")
            time.sleep(0.3)
            loc = ev(page, "cm.aiLocs()[a]", cid)
            assert loc and loc.get("line") == 6 and loc.get("target") == "表格第 2 行第 2 列", loc
            w = ev(page, "cm.writeReview()")
            assert w and w["status"] == "written", w
            t = Path(p5).with_name("表格2.review.md").read_text(encoding="utf-8")
            assert f"- [ ] **{cid}** · 第 6 行 · 表 · 表格第 2 行第 2 列\n" in t, t
            n0 = len(clip())
            ev(page, "cm.copyPrompt()")
            wait_for(lambda: len(clip()) == n0 + 1, what="提示词写进剪贴板")
            assert "第 6 行（表） · 表格第 2 行第 2 列" in clip()[-1], clip()[-1]
        check("12 单元格挪动", moved_cell_label)

        def template_length():
            # 模板最多 20,000 字：多一个字时对话框不关、设置不变；正好 20,000 字可以保存；后端同样拒绝（15）
            page.evaluate("() => { window.__postil.run('promptTemplate'); }")
            wait_for(lambda: (page.evaluate("() => window.__postil.dialog()") or {}).get("title") == "复制为提示词的模板", what="模板对话框")
            head = "改 {name}"
            long = head + "字" * (20001 - len(head))
            page.evaluate("(t) => window.__postil.answer('ok', t)", long)
            wait_for(lambda: "最多 20000 字" in (page.evaluate("() => window.__postil.dialog()") or {}).get("error", ""), what="长度错误提示")
            assert page.evaluate("() => window.__postil.settings().comments.promptTemplate") == ""
            page.evaluate("(t) => window.__postil.answer('ok', t)", head + "字" * (20000 - len(head)))
            wait_for(lambda: len(page.evaluate("() => window.__postil.settings().comments.promptTemplate")) == 20000, what="20,000 字可以保存")
            e = page.evaluate("(t) => window.__TAURI__.core.invoke('set_settings', { patch: { comments: { promptTemplate: t } } }).then(() => 'ok', (e) => String(e))", long)
            assert "没有保存" in e, e
            assert len(page.evaluate("() => window.__postil.settings().comments.promptTemplate")) == 20000
        check("15 模板长度", template_length)
    finally:
        if page.evaluate("() => window.__postil.dialog()"):
            page.evaluate("() => window.__postil.answer('cancel')")
        page.evaluate("() => window.__TAURI__.core.invoke('set_settings', { patch: { comments: { promptTemplate: '' } } })")
        page.evaluate("() => window.__postil.useTextClipboard(null)")
        for f in (sidecar(p), rp):
            if f.exists():
                os.chmod(f, 0o666)
    assert not bad, "\n".join(bad)
    return f"{7 - len(bad)}/7 项"


@case("V0.6.0 review 08：按合并落盘正文分别保留或重开建议，旁路写失败可单独重试")
def t_merged_suggestions(app: Postil):
    page = MAIN["page"]
    original = "Target one.\n\nAnchor.\n\nTarget two.\n\nThird obsolete word.\n"
    for retry in (False, True):
        p = write_text(f"merged-suggestions-{retry}.md", original)
        open_doc(app, page, p)
        page.evaluate("()=>window.__postil.setMode('split')")
        ids = []
        for quote, replacement in (("Target one", "Approved"), ("Target two", "Approved"), ("obsolete", "")):
            select_text(page, quote)
            page.keyboard.press("Control+Alt+KeyM")
            sid = submit(page, "", kind="suggestion", replace=replacement)
            assert page.evaluate("(id)=>window.__postil.cm().applySuggestion(id)", sid)
            ids.append(sid)
            wait_for(lambda: quote not in page.locator(".doc.active .content").inner_text())
        external = original.replace("Target one.", "External one.").replace("Target two.", "External two.")
        if retry:
            external = external.replace("Third obsolete word.", "Third obsolete word revised.")
        Path(p).write_bytes(external.encode())
        page.keyboard.press("Control+s")
        blocks = page.locator(".mg-hunk-conflict")
        wait_for(lambda: blocks.count() == (3 if retry else 2))
        blocks.nth(0).locator('[data-pick=custom]').click()
        blocks.nth(0).locator('textarea').fill("Approved.")
        blocks.nth(1).locator('[data-pick=theirs]').click()
        if retry:
            blocks.nth(2).locator('[data-pick=theirs]').click()
        if retry:
            writable = read_side(p)
            write_side(p, {**writable, "version": 2})
            wait_for(lambda: state(page)["readonly"])
        page.locator('.merge-dlg [data-act=finish]').click()
        want = "Approved.\n\nAnchor.\n\nExternal two.\n\nThird  word.\n"
        if retry:
            want = want.replace("Third  word.", "Third obsolete word revised.")
        wait_for(lambda: Path(p).read_bytes() == want.encode())
        if retry:
            wait_for(lambda: ev(page, "!v.saving && cm.pendingReopen.length===2"))
            before = Path(p).stat().st_mtime_ns
            page.keyboard.press("Control+w")
            assert ev(page, "v.tab.path") == p
            write_side(p, writable)
            wait_for(lambda: not state(page)["readonly"])
            assert page.evaluate("()=>window.__postil.save()")
            assert Path(p).stat().st_mtime_ns == before
        expected = ["resolved", "open", "open" if retry else "resolved"]
        def statuses():
            return {item["id"]: item["status"] for item in read_side(p)["comments"]}
        wait_for(lambda: [statuses().get(k) for k in ids] == expected)
        page.keyboard.press("Control+w")
        wait_for(lambda: page.evaluate("(p)=>!window.__postil.mgr.byPath(p)",p))
        open_doc(app, page, p)
        assert [statuses()[k] for k in ids] == expected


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
        for t in (t_suggest, t_thread, t_external, t_lock, t_relocate, t_narrow, t_prefs, t_persist, t_handoff, t_handoff_edges, t_merged_suggestions, t_no_errors):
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
