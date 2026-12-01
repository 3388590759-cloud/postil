"""F4 原文模式（HTML 注释）端到端测试（PRD F4.3、§6.2、§8.2）：
- 原文写入单独确认对话框（取消 / 改为旁路存储 / 确认写入原文）、确认后不再重复弹窗；
- 不建 .postil/ 隐藏目录、四类批注对象（划选 / 整块 / 表格单元格 / Mermaid 节点 / 全文）、§8.2 格式与 --> 转义、
  保留 GBK 编码与 CRLF 换行及未改动行、代码块里的 @postil 示例不误解析、阅读视图 DOM 零泄漏；
- 线程回复、编辑、解决 / 删除与 Ctrl+Z 撤销、修改建议在原文模式下应用（进未保存草稿、不自动落盘、Ctrl+Z 同步撤销、Ctrl+S 落盘）；
- 宽松解析 AI 写入的乱序 / 省略 id / 单行 HTML 注释、AI 改 status 与追加回复、后续操作补写稳定 id；
- AI 修改文件时删除 HTML 注释 → 自动检测视为已处理、记入本地历史、提示条与历史栏入口、历史对话框查看 / 单条恢复 / 清除；
- 单文件旁路 ⇄ 原文切换自动迁移（含 BOM/CRLF 保留、.postil 自动清理、非 Markdown 拒绝）；
- 全局默认存储模式切换（不扰动已有旁路文档，新文档立即生效）、未保存草稿中增改批注与源码实时编辑注释；
- 交给 AI（复制为提示词、.review.md 双向同步、CLI postil review）、F8 导出零泄漏、另存为保持原文模式。

用法：
  python -X utf8 tests/e2e/test_f4_inline.py [--exe host/target/release/postil.exe] [--work <临时目录>]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
METRICS: dict[str, object] = {}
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
                traceback.print_exc(limit=4)
        return run
    return deco


SAMPLE_MD = """---
title: 迁移评审
---

# 迁移方案

## 切换步骤

切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。这里还有一句旧说法需要调整。

| 名称 | 数量 |
|---|---|
| 苹果 | 3 |
| 香蕉 | 5 |

```mermaid
flowchart LR
  A[开始] --> B[处理]
```

```markdown
<!-- @postil id=c_fake_example kind=comment
quote: 示例注释
[示例] 代码块里的文档示例不能解析为真实批注
-->
```

## 结论

最后一段，给出最终结论。
"""


def subdir(name: str) -> Path:
    d = WORK / name
    d.mkdir(parents=True, exist_ok=True)
    return d


def sidecar(path: Path) -> Path:
    return path.parent / ".postil" / f"{path.name}.comments.json"


def state(page):
    return page.evaluate("() => window.__postil.comments()")


def comps(page):
    return state(page)["comments"]


def open_doc(app: Postil, page, path: Path):
    app.send(str(path))
    Postil.wait_loaded(page, path.name)
    wait_for(lambda: state(page) and state(page)["path"].lower().endswith(path.name.lower()), what=f"加载批注 {path.name}")


def set_width(page, w: int = 1360, h: int = 900):
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False})
    wait_for(lambda: page.evaluate("() => innerWidth") == w, what=f"窗口宽度 {w}")
    time.sleep(0.2)


def select_text(page, needle: str):
    ok = page.evaluate("""(needle) => {
      const v = window.__postil.mgr.active().view;
      const w = document.createTreeWalker(v.content, NodeFilter.SHOW_TEXT);
      const nodes = [];
      for (let n = w.nextNode(); n; n = w.nextNode()) if (!n.parentElement.closest('.mermaid-src, .katex-mathml, .code-head, .ln')) nodes.push(n);
      const all = nodes.map((n) => n.data).join('');
      const i = all.indexOf(needle);
      if (i < 0) return false;
      const j = i + needle.length;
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
    }""", needle)
    assert ok, f"正文找不到：{needle}"


def submit_composer(page, body: str, kind: str | None = None, prio: str | None = None, replace: str | None = None, expect_confirm: str | None = None):
    wait_for(lambda: page.evaluate("() => window.__postil.composerState().open"), what="新建批注框")
    if kind:
        page.click(f".cmt-composer .cc-kinds [data-kind='{kind}']")
    if prio:
        page.click(f".cmt-composer .cc-p.p-{prio}")
    if replace is not None:
        page.fill(".cmt-composer .cc-replace", replace)
    if body:
        page.fill(".cmt-composer .cc-body", body)
    before = len(comps(page))
    page.press(".cmt-composer .cc-body", "Control+Enter")
    if expect_confirm is not None:
        dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="原文写入确认对话框")
        assert dlg["kind"] == "inline-confirm", dlg
        page.evaluate("(id) => window.__postil.answer(id)", expect_confirm)
        wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"), what="关闭确认对话框")
        if expect_confirm == "cancel":
            time.sleep(0.2)
            assert len(comps(page)) == before
            return None
    wait_for(lambda: len(comps(page)) == before + 1, what="新批注落盘")
    return state(page)["active"]


@case("1. 原文写入确认（§6.2）、四类对象、GBK+CRLF 与 --> 转义、零 .postil 文件夹、阅读零泄漏")
def t_inline_confirm_and_create(app: Postil):
    d = subdir("inline-only")
    # 1a. 先测试在全局默认 inline 下点“取消”与“改为旁路存储”
    p_cancel = d / "cancel-or-sidecar.md"
    p_cancel.write_text("# 确认测试\n\n这里是一段普通正文。\n", encoding="utf-8", newline="\n")
    raw0 = p_cancel.read_bytes()

    app.launch(str(p_cancel))
    page = next(iter(app.windows(1, timeout=20).values()))
    MAIN["page"] = page
    set_width(page, 1360, 900)
    Postil.wait_loaded(page, p_cancel.name)

    page.evaluate("() => window.__postil.setSettings({ comments: { storage: 'inline', author: '林工' } })")
    wait_for(lambda: state(page)["storage"] == "inline" and not state(page)["inlineConfirmed"], what="全局设为 inline 后文档切换为待确认 inline")

    select_text(page, "普通正文")
    page.keyboard.press("Control+Alt+KeyM")
    assert submit_composer(page, "点取消不应改文件", expect_confirm="cancel") is None
    assert p_cancel.read_bytes() == raw0
    assert not (d / ".postil").exists()

    # 改为旁路存储：写入 .postil，不改原文
    select_text(page, "普通正文")
    page.keyboard.press("Control+Alt+KeyM")
    cid_side = submit_composer(page, "改为旁路保存", expect_confirm="sidecar")
    assert cid_side and state(page)["storage"] == "sidecar"
    assert p_cancel.read_bytes() == raw0, "改为旁路存储后原文必须原样不动"
    assert sidecar(p_cancel).is_file()

    # 1b. 新建干净子目录，用 GBK + CRLF 文件验证完整原文模式（绝不建 .postil/）
    d2 = subdir("pure-inline")
    p = d2 / "plan-gbk.md"
    gbk_bytes = SAMPLE_MD.replace("\n", "\r\n").encode("gbk")
    p.write_bytes(gbk_bytes)
    open_doc(app, page, p)
    wait_for(lambda: state(page)["storage"] == "inline" and not state(page)["inlineConfirmed"], what="新文档进入待确认 inline")
    assert state(page)["counts"]["total"] == 0, "代码块里的 @postil 示例不能被解析"

    # 第一条划选批注（带 --> 文本）：弹出确认 → 确认写入原文
    select_text(page, "预计停机 30 分钟")
    page.keyboard.press("Control+Alt+KeyM")
    cid_range = submit_composer(page, "停机时间没有依据，A --> B 需补充实测数据。", prio="must", expect_confirm="confirm")
    assert state(page)["inlineConfirmed"] is True
    assert not (d2 / ".postil").exists(), "原文模式严禁创建 .postil 文件夹"

    # 验证 Rail 头部出现“原文”徽章
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .rail .cmt-storage-chip')?.textContent") == "原文", what="批注栏显示原文徽章")

    # 确认过一次后，后续写入不再弹窗
    # 第二条：表格单元格批注（右键菜单）
    page.click(".doc.active .content td:has-text('3')", button="right")
    page.click("#menu .menu-item:has-text('批注这个单元格')")
    cid_cell = submit_composer(page, "核对苹果数量", prio="should")

    # 第三条：Mermaid 节点批注（右键菜单）
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .mermaid-block .mermaid-svg svg g.node')"), timeout=15, what="Mermaid 图渲染完成")
    page.click(".doc.active .mermaid-block g.node:has-text('开始')", button="right")
    page.click("#menu .menu-item:has-text('批注这个节点')")
    cid_mm = submit_composer(page, "检查开始节点命名")

    # 第四条：整块批注（结论段落）
    page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      const ps = [...v.content.querySelectorAll(':scope > p')];
      window.__postil.compose({ block: ps[ps.length - 1] });
    }""")
    cid_blk = submit_composer(page, "结论可再精简")

    # 第五条：全文意见
    page.click(".doc.active .rail [data-act='doc-add']")
    cid_doc = submit_composer(page, "整体篇幅建议控制在两页内", prio="could")

    assert not (d2 / ".postil").exists(), "全程不得创建 .postil 文件夹"

    # 校验落盘内容：GBK + CRLF、front matter 在首行、表格/Mermaid 不被打断、--> 已转义、§8.2 格式
    disk_bytes = p.read_bytes()
    disk_text = disk_bytes.decode("gbk")
    assert "\r\n" in disk_text and "\n" not in disk_text.replace("\r\n", ""), "必须保持纯 CRLF"
    assert disk_text.startswith("---\r\ntitle: 迁移评审\r\n---\r\n"), "front matter 必须保持在文件最开头"
    assert f"<!-- @postil id={cid_range} kind=comment priority=must status=open" in disk_text
    assert "quote: 预计停机 30 分钟" in disk_text
    assert "A --\\> B" in disk_text and "A --> B 需补充" not in disk_text, "--> 必须安全转义"
    assert disk_text.index(f"id={cid_cell}") < disk_text.index("| 名称 | 数量 |"), "表格单元格注释必须在表格之前"
    assert disk_text.index(f"id={cid_mm}") < disk_text.index("```mermaid"), "Mermaid 节点注释必须在代码围栏之前"
    assert f"id={cid_doc}" in disk_text and "scope=document" in disk_text

    # 阅读视图 DOM 绝不泄漏 @postil（除了代码块里原本就写的文档示例）
    non_code_text = page.evaluate("""() => {
      const c = document.querySelector('.doc.active .content').cloneNode(true);
      c.querySelectorAll('pre, code').forEach((n) => n.remove());
      return c.textContent;
    }""")
    assert "@postil" not in non_code_text and "<!--" not in non_code_text, non_code_text

    # 校验全部 5 条均正确定位且转义文本在 UI 中完整还原
    st = state(page)
    assert st["counts"]["open"] == 5 and st["counts"]["lost"] == 0, st["counts"]
    c_range = next(c for c in st["comments"] if c["id"] == cid_range)
    assert c_range["body"] == "停机时间没有依据，A --> B 需补充实测数据。", c_range
    assert c_range["located"] and c_range["exact"] is True, c_range
    assert all(next(c for c in st["comments"] if c["id"] == x)["located"] for x in (cid_cell, cid_mm, cid_blk))
    return "5 类原文批注落盘 GBK+CRLF，零 .postil，DOM 零泄漏"


@case("2. 原文模式线程、编辑、解决/删除撤销，以及修改建议（草稿应用、撤销、保存落盘）")
def t_inline_thread_suggest_undo(app: Postil):
    page = MAIN["page"]
    p = subdir("pure-inline") / "plan-gbk.md"
    st = state(page)
    cid = next(c["id"] for c in st["comments"] if c["quote"] == "预计停机 30 分钟")
    card = f".doc.active .rail .cmt-card[data-id='{cid}']"

    # 回复 & 编辑
    page.click(card + " .cmt-body")
    wait_for(lambda: state(page)["active"] == cid, what="激活卡片")
    page.focus(card)
    page.keyboard.press("r")
    wait_for(lambda: page.evaluate(f"() => !!document.querySelector(\"{card} .cmt-input\")"), what="打开回复框")
    page.fill(card + " .cmt-input", "已安排周三压测验证")
    page.press(card + " .cmt-input", "Control+Enter")
    wait_for(lambda: "已安排周三压测验证" in p.read_bytes().decode("gbk"), what="回复写入原文注释")

    # 解决 + Ctrl+Z 撤销
    page.focus(card)
    page.keyboard.press("e")
    wait_for(lambda: f"id={cid} kind=comment priority=must status=resolved" in p.read_bytes().decode("gbk"), what="解决写入原文注释")
    wait_for(lambda: page.locator("#toast.show").filter(has_text="已解决").locator(".toast-act").is_visible(), what="解决回执显示撤销按钮")
    page.evaluate("() => { document.activeElement?.blur(); }")
    page.keyboard.press("Control+z")
    wait_for(lambda: f"id={cid} kind=comment priority=must status=open" in p.read_bytes().decode("gbk"), what="Ctrl+Z 重新打开")

    # 删除 + Ctrl+Z 恢复
    wait_for(lambda: page.evaluate(f"() => !!document.querySelector(\"{card}\")"), what="卡片恢复")
    page.focus(card)
    page.keyboard.press("Delete")
    wait_for(lambda: f"id={cid}" not in p.read_bytes().decode("gbk"), what="删除从原文移除注释")
    wait_for(lambda: page.locator("#toast.show").filter(has_text="已删除批注").locator(".toast-act").is_visible(), what="删除回执显示撤销按钮")
    page.evaluate("() => { document.activeElement?.blur(); }")
    page.keyboard.press("Control+z")
    wait_for(lambda: f"id={cid}" in p.read_bytes().decode("gbk") and "已安排周三压测验证" in p.read_bytes().decode("gbk"), what="Ctrl+Z 恢复整条注释和线程")

    # 修改建议：应用后进入未保存状态、磁盘未改动、Ctrl+Z 同时恢复正文与状态、再次应用后 Ctrl+S 落盘
    select_text(page, "旧说法")
    page.keyboard.press("Control+Alt+KeyM")
    sid = submit_composer(page, "用更准确的表述", kind="suggestion", replace="新表述")
    assert f"id={sid} kind=suggestion" in p.read_bytes().decode("gbk")
    before_bytes = p.read_bytes()

    ok = page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", sid)
    assert ok is True
    wait_for(lambda: Postil.active(page)["dirty"] is True, what="应用建议进入未保存状态")
    assert p.read_bytes() == before_bytes, "应用修改建议绝不能自动落盘"
    ed_text = page.evaluate("() => window.__postil.editor().text")
    assert "新表述" in ed_text and "旧说法需要调整" not in ed_text and f"id={sid} kind=suggestion status=resolved" in ed_text

    # Ctrl+Z 撤销：正文和注释 status=open 一起回退
    page.evaluate("() => { document.activeElement?.blur(); }")
    page.keyboard.press("Control+z")
    wait_for(lambda: next(c for c in comps(page) if c["id"] == sid)["status"] == "open", what="撤销应用修改建议")
    assert "旧说法" in page.evaluate("() => window.__postil.editor().text")

    # 再次应用并 Ctrl+S 保存
    assert page.evaluate("(id) => window.__postil.cm().applySuggestion(id)", sid) is True
    wait_for(lambda: Postil.active(page)["dirty"] is True, what="再次进入未保存")
    page.keyboard.press("Control+s")
    wait_for(lambda: Postil.active(page)["dirty"] is False, what="Ctrl+S 保存修改建议")
    saved_text = p.read_bytes().decode("gbk")
    assert "新表述" in saved_text and f"id={sid} kind=suggestion status=resolved" in saved_text
    assert state(page)["history"] == [], "自己保存不应误记为 AI 移除历史"
    return "回复、解决/删除撤销、修改建议草稿应用与落盘"


@case("3. AI 宽松格式解析、省略 id 补写、AI 删除注释记入本地历史并可查看/恢复/清除")
def t_inline_ai_loose_and_history(app: Postil):
    page = MAIN["page"]
    p = subdir("pure-inline") / "plan-gbk.md"
    st0 = state(page)
    del_cid = next(c["id"] for c in st0["comments"] if c["quote"] == "预计停机 30 分钟")
    blk_cid = next(c["id"] for c in st0["comments"] if c["scope"] == "block")

    text = p.read_bytes().decode("gbk")
    # 1) 模拟 AI 删掉 del_cid 的整块注释（并更新了对应正文）
    start = text.index(f"<!-- @postil id={del_cid}")
    end = text.index("-->\r\n", start) + len("-->\r\n")
    text = text[:start] + text[end:]
    text = text.replace("预计停机 30 分钟", "预计停机 22 分钟（实测）", 1)

    # 2) 模拟 AI 直接修改 blk_cid：把 status=open 改成 status=resolved 并追加回复
    b_start = text.index(f"<!-- @postil id={blk_cid}")
    b_end = text.index("-->", b_start)
    b_raw = text[b_start:b_end].replace("status=open", "status=resolved", 1) + "[Claude Code 2026-11-28 15:00] 已精简结论段。\r\n"
    text = text[:b_start] + b_raw + text[b_end:]

    # 3) 模拟 AI 手写一条省略 id、属性乱序、单行写法的注释
    text = text.replace(
        "## 结论\r\n",
        "<!-- @postil priority=must status=open [Claude Code] 这一节建议补充回滚时间 -->\r\n## 结论\r\n",
        1,
    )
    p.write_bytes(text.encode("gbk"))

    # 等待自动重载 + 历史记录触发
    wait_for(lambda: any(h["id"] == del_cid for h in state(page)["history"]), timeout=6, what="AI 删除注释进入本地历史")
    st1 = state(page)
    assert all(c["id"] != del_cid for c in st1["comments"])
    # blk_cid 已解决并带 AI 回复
    blk_c = next(c for c in st1["comments"] if c["id"] == blk_cid)
    assert blk_c["status"] == "resolved" and blk_c["replies"] == 1, blk_c
    # AI 手写的省略 id 注释被分配稳定 id（c_A...）并标出 AI 徽章
    loose_c = next(c for c in st1["comments"] if "补充回滚时间" in c["body"])
    loose_id = loose_c["id"]
    assert loose_id.startswith("c_A") and len(loose_id) == 16, loose_id

    # 回复该无 id 注释：Postil 应自动回写 id=c_A...
    assert page.evaluate("(id) => window.__postil.cm().reply(id, '好的，马上补').then(Boolean)", loose_id) is True
    wait_for(lambda: f"id={loose_id}" in p.read_bytes().decode("gbk"), what="缺失 id 在变更时回写")

    # 批注栏出现历史提示条 → 点“查看历史”打开对话框 → 点“恢复到文档”
    wait_for(lambda: page.evaluate("() => !document.querySelector('.doc.active .rail .cmt-history-bar').hidden"), what="历史提示条显示")
    page.click(".doc.active .rail .cmt-history-bar [data-act='history']")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="打开历史对话框")
    assert dlg["kind"] == "inline-history" and "停机时间没有依据" in dlg["bodyText"], dlg

    page.click(f".dlg-inline-history .ih-item[data-id='{del_cid}'] [data-hist-act='restore']")
    wait_for(lambda: any(c["id"] == del_cid for c in comps(page)) and state(page)["history"] == [], what="从历史恢复批注到文档")
    assert f"id={del_cid}" in p.read_bytes().decode("gbk")
    page.evaluate("() => window.__postil.answer('ok')")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"), what="关闭历史对话框")

    # 再次外部删除并验证清除历史
    t2 = p.read_bytes().decode("gbk")
    s2 = t2.index(f"<!-- @postil id={del_cid}")
    e2 = t2.index("-->\r\n", s2) + len("-->\r\n")
    p.write_bytes((t2[:s2] + t2[e2:]).encode("gbk"))
    wait_for(lambda: any(h["id"] == del_cid for h in state(page)["history"]), timeout=6, what="再次记入历史")
    assert page.evaluate("(id) => window.__postil.cm().dismissHistory(id)", del_cid) is True
    wait_for(lambda: state(page)["history"] == [], what="清除历史")
    return "宽松解析、缺失 id 回写、AI 删除记历史、查看恢复与清除"


@case("4. 单文件旁路 ⇄ 原文自动迁移（保留 UTF-8 BOM+CRLF、清理空 .postil、非 Markdown 拒绝）")
def t_inline_switch_migration(app: Postil):
    page = MAIN["page"]
    # 切回全局默认 sidecar
    page.evaluate("() => window.__postil.setSettings({ comments: { storage: 'sidecar' } })")
    wait_for(lambda: page.evaluate("() => window.__postil.settings().comments.storage") == "sidecar")

    d = subdir("migrate")
    p = d / "bom-plan.md"
    raw = "\ufeff# 迁移文档\r\n\r\n第一段用于测试双方向迁移。\r\n".encode("utf-8")
    p.write_bytes(raw)
    open_doc(app, page, p)
    assert state(page)["storage"] == "sidecar"

    # 旁路模式建 2 条批注
    select_text(page, "双方向迁移")
    page.keyboard.press("Control+Alt+KeyM")
    c1 = submit_composer(page, "旁路迁移测试", prio="must")
    page.click(".doc.active .rail [data-act='doc-add']")
    c2 = submit_composer(page, "全文迁移意见")
    assert sidecar(p).is_file() and "@postil" not in p.read_bytes().decode("utf-8-sig")

    # 切换为原文模式：确认迁移
    page.evaluate("() => { window.__sw = window.__postil.switchCommentStorage('inline'); }")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="切换确认框")
    assert dlg["kind"] == "storage-switch" and "2 条" in dlg["message"], dlg
    page.evaluate("() => window.__postil.answer('go')")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"))
    assert page.evaluate("() => window.__sw") is True

    assert state(page)["storage"] == "inline" and state(page)["counts"]["total"] == 2
    assert not sidecar(p).exists() and not (d / ".postil").exists(), "无其他旁路批注时 .postil 应自动清理"
    after_in = p.read_bytes()
    assert after_in.startswith(b"\xef\xbb\xbf"), "UTF-8 BOM 必须保留"
    in_text = after_in.decode("utf-8-sig")
    assert "\r\n" in in_text and "\n" not in in_text.replace("\r\n", "")
    assert f"id={c1}" in in_text and f"id={c2}" in in_text

    # 再切回旁路模式：原文注释清干净、批注回到 .postil
    page.evaluate("() => { window.__sw2 = window.__postil.switchCommentStorage('sidecar'); }")
    dlg2 = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="切回旁路确认框")
    assert dlg2["kind"] == "storage-switch" and "2 条" in dlg2["message"], dlg2
    page.evaluate("() => window.__postil.answer('go')")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"))
    assert page.evaluate("() => window.__sw2") is True

    assert state(page)["storage"] == "sidecar" and state(page)["counts"]["total"] == 2
    assert sidecar(p).is_file()
    back_bytes = p.read_bytes()
    assert back_bytes.startswith(b"\xef\xbb\xbf")
    assert "@postil" not in back_bytes.decode("utf-8-sig")
    assert back_bytes == raw, "来回迁移后原文应逐字节还原"

    # 非 Markdown 文件不支持原文模式
    txt = d / "notes.txt"
    txt.write_text("plain text line\n", encoding="utf-8")
    open_doc(app, page, txt)
    assert state(page)["canInline"] is False and state(page)["storage"] == "sidecar"
    assert page.evaluate("() => window.__postil.switchCommentStorage('inline')") is False
    return "sidecar ⇄ inline 无损往返，BOM/CRLF 逐字节还原"


@case("5. 全局切换不影响已有旁路文档；未保存草稿中批注与源码实时编辑同步")
def t_inline_global_and_dirty_live_edit(app: Postil):
    page = MAIN["page"]
    d = subdir("global-and-dirty")
    p_side = d / "keep-sidecar.md"
    p_new = d / "follow-global.md"
    p_side.write_text("# 已有旁路\n\n保持旁路正文。\n", encoding="utf-8")
    p_new.write_text("# 新文档\n\n跟着全局设置走的正文。\n", encoding="utf-8")

    open_doc(app, page, p_side)
    select_text(page, "保持旁路正文")
    page.keyboard.press("Control+Alt+KeyM")
    submit_composer(page, "已有旁路批注")
    assert sidecar(p_side).is_file()

    open_doc(app, page, p_new)
    assert state(page)["storage"] == "sidecar"

    # 把全局默认改为 inline：新文档立刻变为 inline，已有旁路文档仍为 sidecar
    page.evaluate("() => window.__postil.setSettings({ comments: { storage: 'inline' } })")
    wait_for(lambda: state(page)["storage"] == "inline", what="无批注新文档跟随全局变为 inline")
    open_doc(app, page, p_side)
    assert state(page)["storage"] == "sidecar", "已有旁路文档不受全局切换影响"

    # 切回 p_new，确认启用 inline，再进入分屏未保存编辑
    open_doc(app, page, p_new)
    select_text(page, "跟着全局设置走")
    page.keyboard.press("Control+Alt+KeyM")
    c_first = submit_composer(page, "第一条原文批注", expect_confirm="confirm")
    disk_before_dirty = p_new.read_text(encoding="utf-8")

    # 切到分屏并制造未保存修改
    page.evaluate("() => window.__postil.setMode('split')")
    wait_for(lambda: page.evaluate("() => !!window.__postil.editor()"), what="编辑器就绪")
    page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      v.editor.replaceText(v.editor.text() + '\\n新增未保存段落。\\n');
    }""")
    wait_for(lambda: Postil.active(page)["dirty"] is True, what="文档进入未保存")

    # 未保存时添加批注：写入编辑器草稿，不碰磁盘
    assert page.evaluate("(id) => window.__postil.cm().reply(id, '草稿里的回复').then(Boolean)", c_first) is True
    assert p_new.read_text(encoding="utf-8") == disk_before_dirty, "未保存草稿上的批注操作不应提前落盘"
    assert "草稿里的回复" in page.evaluate("() => window.__postil.editor().text")

    # 直接在源码编辑器里手改 HTML 注释正文 → 批注列表/栏实时同步
    page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      v.editor.replaceText(v.editor.text().replace('第一条原文批注', '源码里实时修改的批注'));
    }""")
    wait_for(lambda: any(c["body"] == "源码里实时修改的批注" for c in comps(page)), timeout=4, what="源码实时编辑同步到批注栏")

    # Ctrl+S 一起落盘
    page.keyboard.press("Control+s")
    wait_for(lambda: Postil.active(page)["dirty"] is False, what="草稿与批注一起落盘")
    saved = p_new.read_text(encoding="utf-8")
    assert "源码里实时修改的批注" in saved and "草稿里的回复" in saved and "新增未保存段落。" in saved
    assert state(page)["history"] == []
    page.evaluate("() => window.__postil.setMode('read')")
    return "全局切换隔离、草稿态批注、源码实时解析与一起落盘"


@case("6. 原文模式交给 AI（提示词、.review.md 双向同步、CLI）、F8 导出零泄漏、另存为")
def t_inline_handoff_export_saveas(app: Postil):
    page = MAIN["page"]
    d = subdir("handoff-inline")
    p = d / "spec.md"
    p.write_text("# 接口规范\n\n## 超时配置\n\n默认超时时间为 30 秒，失败重试 3 次。\n", encoding="utf-8", newline="\n")
    open_doc(app, page, p)

    # 通过切换确认启用 inline 并新建一条必改批注
    select_text(page, "默认超时时间为 30 秒")
    page.keyboard.press("Control+Alt+KeyM")
    cid = submit_composer(page, "超时应区分连接超时与读取超时", prio="must", expect_confirm="confirm")
    assert not (d / ".postil").exists()

    # 6a. 复制为提示词（Ctrl+Shift+C）
    page.evaluate("() => { window.__clip = ''; window.__postil.useTextClipboard({ writeText: (t) => { window.__clip = t; return Promise.resolve(); } }); }")
    try:
        page.keyboard.press("Control+Shift+KeyC")
        wait_for(lambda: bool(page.evaluate("() => window.__clip")), what="复制提示词")
        clip = page.evaluate("() => window.__clip")
        assert f"[{cid}]" in clip and "超时应区分连接超时与读取超时" in clip and "超时配置" in clip, clip
    finally:
        page.evaluate("() => window.__postil.useTextClipboard(null)")

    # 6b. 生成 .review.md 并由 AI 勾选 + 写处理说明 → 自动同步回 .md 的 HTML 注释
    w = page.evaluate("() => window.__postil.cm().writeReview()")
    assert w["status"] == "written" and w["count"] == 1, w
    assert not (d / ".postil").exists(), "原文模式生成审阅文件不得创建 .postil/"
    rp = Path(w["path"])
    rev = rp.read_text(encoding="utf-8")
    assert f"**{cid}**" in rev
    edited_rev = rev.replace(f"- [ ] **{cid}**", f"- [x] **{cid}**").replace(
        "  超时应区分连接超时与读取超时\n",
        "  超时应区分连接超时与读取超时\n  处理说明：已拆分为连接超时 5 秒、读取超时 30 秒。\n",
    )
    rp.write_text(edited_rev, encoding="utf-8")
    wait_for(lambda: next(c for c in comps(page) if c["id"] == cid)["status"] == "resolved", timeout=6, what=".review.md 同步回原文注释")
    md_synced = p.read_text(encoding="utf-8")
    assert "status=resolved" in md_synced and "已拆分为连接超时 5 秒、读取超时 30 秒。" in md_synced

    # 6c. 再加一条未解决批注，验证 CLI `postil review`
    select_text(page, "失败重试 3 次")
    page.keyboard.press("Control+Alt+KeyM")
    cid2 = submit_composer(page, "说明退避策略")
    cli = subprocess.run([str(app.exe), "review", str(p)], capture_output=True, text=True, encoding="utf-8", timeout=15)
    assert cli.returncode == 0, cli.stderr
    assert f"[{cid2}]" in cli.stdout and "说明退避策略" in cli.stdout, cli.stdout

    # 6d. F8 导出（富文本 + 单文件 HTML）：零 @postil 注释泄漏
    page.evaluate("() => window.__postil.useExportClipboard(() => {})")
    try:
        rich = page.evaluate("() => window.__postil.exportRich()")
        assert "@postil" not in rich["html"] and "@postil" not in rich["text"] and "<!--" not in rich["html"]
    finally:
        page.evaluate("() => window.__postil.useExportClipboard(null)")
    out_html = d / "spec.html"
    assert page.evaluate("(dst) => window.__postil.exportHtml(dst)", str(out_html))
    html_text = out_html.read_text(encoding="utf-8")
    assert "@postil" not in html_text and "说明退避策略" not in html_text and "默认超时时间为 30 秒" in html_text

    # 6e. 另存为：新文件自带 HTML 注释且沿用 inline 确认状态，零 .postil
    save_dst = d / "spec-copy.md"
    assert page.evaluate("(dst) => window.__postil.save({ as: true, path: dst })", str(save_dst)) is True
    wait_for(lambda: state(page)["path"].lower().endswith("spec-copy.md"), what="另存为完成")
    assert state(page)["storage"] == "inline" and state(page)["inlineConfirmed"] is True
    assert state(page)["counts"]["total"] == 2
    assert not (d / ".postil").exists()
    return "提示词、审阅文件双向同步、CLI、导出零泄漏与另存为全部通过"


@case("7. 菜单入口（主菜单 / 批注栏原文徽章）与窄窗口批注列表历史栏 UI")
def t_inline_menus_and_narrow_ui(app: Postil):
    page = MAIN["page"]
    d = subdir("ui-menus")
    p = d / "menu-check.md"
    p.write_text("# 界面菜单测试\n\n点击批注栏徽章与主菜单切换存储模式。\n", encoding="utf-8")
    open_doc(app, page, p)

    # 通过主菜单「存储模式…」把全局默认切回 sidecar，再给当前文档切到 inline
    page.click("#menu-btn")
    page.click("#menu .menu-item:has-text('存储模式')")
    page.click("#menu .menu-item:has-text('默认：旁路文件')")
    wait_for(lambda: page.evaluate("() => window.__postil.settings().comments.storage") == "sidecar")

    # 通过主菜单给当前文档切换为原文模式
    page.click("#menu-btn")
    page.click("#menu .menu-item:has-text('存储模式')")
    page.click("#menu .menu-item:has-text('原文模式（HTML 注释）')")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="主菜单切换原文确认框")
    assert dlg["kind"] == "storage-switch", dlg
    page.evaluate("() => window.__postil.answer('go')")
    wait_for(lambda: state(page)["storage"] == "inline" and state(page)["inlineConfirmed"] is True, what="当前文档已切为原文模式")

    # 加一条批注后外部删掉它，切到窄窗口验证左侧栏批注列表显示“原文”徽章和历史栏
    select_text(page, "切换存储模式")
    page.keyboard.press("Control+Alt+KeyM")
    cid = submit_composer(page, "窄窗口历史展示测试")
    # 点批注栏“原文”徽章能弹出存储模式菜单
    page.click(".doc.active .rail .cmt-storage-chip")
    wait_for(lambda: page.evaluate("() => !!document.querySelector('#menu .menu-item')"), what="点原文徽章弹出菜单")
    page.keyboard.press("Escape")

    # 外部删掉这条注释 → 切到窄窗口（960px）切到批注列表面板
    p.write_text("# 界面菜单测试\n\n点击批注栏徽章与主菜单切换存储模式（已处理）。\n", encoding="utf-8")
    wait_for(lambda: any(h["id"] == cid for h in state(page)["history"]), timeout=6, what="历史记录出现")

    set_width(page, 960, 820)
    try:
        page.evaluate("() => window.__postil.run('commentList')")
        wait_for(lambda: page.evaluate("() => document.querySelector('#sidebar .cl-bar .cmt-storage-chip')?.textContent") == "原文", what="批注列表显示原文徽章")
        wait_for(lambda: page.evaluate("() => !document.querySelector('#sidebar .cmt-history-bar.cl-hist').hidden"), what="批注列表显示历史提示条")
    finally:
        set_width(page, 1360, 900)
    return "主菜单、原文徽章菜单与窄窗口批注列表历史栏验证通过"


@case("8. 日志里没有前端错误")
def t_no_errors(app: Postil):
    log = app.log_text()
    bad = [l for l in log.splitlines() if ("[js-error]" in l or "[error]" in l)]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f4-inline-"))
    global WORK
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        t_inline_confirm_and_create(app)
        if not app.alive():
            raise SystemExit("应用没有启动")
        for t in (
            t_inline_thread_suggest_undo,
            t_inline_ai_loose_and_history,
            t_inline_switch_migration,
            t_inline_global_and_dirty_live_edit,
            t_inline_handoff_export_saveas,
            t_inline_menus_and_narrow_ui,
            t_no_errors,
        ):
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
