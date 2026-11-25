"""F6 AI 跟随（0.5 范围：稳健文件监视 + 静默自动重载）端到端测试。

覆盖 PRD F6-01、F6-02、F1-08（状态栏跟随状态）、§6.1（外部修改到刷新 ≤ 500ms）、§10.2（原子写入、先删后建、连续快速写入）：
- 原子写入与刷新耗时（≤ 500ms，含 200ms 防抖）、没变的 Mermaid 图不重画、同目录噪音不误触发
- 先删后建（短间隔合并为一次、长间隔保留画面再自动恢复）
- 连续快速写入（防抖合并，停笔后拿到最终版）
- 文件独占占用时有限次重试（12 次 × 50ms）；超时不清空页面并标出“读取受阻”
- 按锚点块保持阅读位置（上方插段、上方删段、锚点段本身被改写、锚点段被删走回退备用块、顶部停在 0）
- 源码模式、分屏模式和后台标签的自动重载与位置保持
- 有未保存修改时不覆盖、非阻塞提示条、确认丢弃重载、撤销回干净后自动同步
- 状态栏跟随控制（暂停自动重载 → 有外部更新 → 手动重载 / 恢复自动同步）
- 自己保存不误判外部修改；双窗口各自保持独立阅读位置
- 网络盘 / 轮询回退（POSTIL_POLL_DIR + POSTIL_WATCH_POLL_MS）
- 外部重载联动：批注重新定位、编码与换行符更新、目录与查找同步刷新
- V0.4.4 review：读取期间的输入不被覆盖、确认丢弃真正恢复磁盘正文（文件已删时保留草稿）、重载后光标与选区不变、
  冲突后自动保存恢复、暂停时的提示随状态更新、源码模式字数；同名标题与重复图表、源码顶行被改写、长日志与长代码块、
  94KB 表格中段刷新 ≤ 500ms；父目录被换掉后继续跟随、关闭独占窗口后停止轮询；
  第二阶段按发布版默认的 1500ms 轮询重启：目录恢复后监视方式三处一致、保留修改时间的替换 6 秒内显示
- 全程无前端错误

用法：
  python -X utf8 tests/e2e/test_f6.py [--exe host/target/release/postil.exe] [--work <临时目录>]
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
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
EXPECTED_LOG: list[str] = []
WORK = Path(tempfile.gettempdir())
POLL_DIR = Path(tempfile.gettempdir())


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
# 工具
def docs() -> Path:
    d = WORK / "docs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def write_text(name: str, text: str, enc: str = "utf-8", folder: Path | None = None) -> str:
    p = (folder or docs()) / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(text.encode(enc))
    return str(p)


def atomic_write(path: str | Path, data: bytes | str):
    p = Path(path)
    raw = data.encode("utf-8") if isinstance(data, str) else data
    tmp = p.parent / f".ai-atomic-{os.getpid()}-{time.time_ns()}.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, p)


class ExclusiveLock:
    """Windows 无共享独占句柄：模拟外部程序独占写入期间 Postil 触发 12 × 50ms 重试"""

    def __init__(self, path: str | Path):
        self.path = str(path)
        self.handle = None

    def __enter__(self):
        k32 = ctypes.windll.kernel32
        k32.CreateFileW.restype = ctypes.c_void_p
        GENERIC_READ = 0x80000000
        GENERIC_WRITE = 0x40000000
        OPEN_EXISTING = 3
        FILE_ATTRIBUTE_NORMAL = 0x80
        INVALID = ctypes.c_void_p(-1).value
        h = k32.CreateFileW(self.path, GENERIC_READ | GENERIC_WRITE, 0, None, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
        if not h or h == INVALID:
            raise OSError(f"CreateFileW 独占打开失败: {ctypes.GetLastError()}")
        self.handle = h
        return self

    def write_all(self, data: bytes):
        k32 = ctypes.windll.kernel32
        k32.SetFilePointer(ctypes.c_void_p(self.handle), 0, None, 0)
        k32.SetEndOfFile(ctypes.c_void_p(self.handle))
        written = ctypes.c_ulong(0)
        ok = k32.WriteFile(ctypes.c_void_p(self.handle), data, len(data), ctypes.byref(written), None)
        if not ok or written.value != len(data):
            raise OSError(f"WriteFile 失败: {ctypes.GetLastError()}")
        k32.FlushFileBuffers(ctypes.c_void_p(self.handle))

    def __exit__(self, *_):
        if self.handle:
            ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(self.handle))
            self.handle = None


class PostilF6(Postil):
    """为网络盘/轮询用例注入 POSTIL_POLL_DIR 与较短轮询间隔，普通目录仍走系统监视。
    fast_poll = False 时不缩短轮询间隔（第二阶段按发布版默认的 1500ms 验收）"""

    fast_poll = True

    def env(self) -> dict:
        e = super().env()
        e["POSTIL_POLL_DIR"] = str(POLL_DIR)
        if self.fast_poll:
            e["POSTIL_WATCH_POLL_MS"] = "150"
        return e


MAIN = {"label": None}


def main_page(app: Postil):
    for label, p in app.windows().items():
        if label == MAIN["label"]:
            return p
    raise RuntimeError("找不到主窗口")


def ev(page, expr: str, arg=None):
    return page.evaluate(f"(a) => {{ const v = window.__postil.mgr.active().view; const ed = v.editor; return {expr}; }}", arg)


def open_doc(app: Postil, page, path: str, mode: str | None = None):
    app.send(path)
    a = Postil.wait_loaded(page, Path(path).name)
    if mode:
        page.evaluate("(m) => window.__postil.setMode(m)", mode)
        if mode != "read":
            wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="源码编辑器")
    return a


def close_doc(page, path: str):
    page.evaluate("""(p) => { const m = window.__postil.mgr; const t = m.byPath(p);
      if (t) { if (t.view) t.view.discard(); return m.close(t.id, { record: false, ask: false }); } }""", path)


def follow_text(page) -> str:
    return page.evaluate("() => (document.getElementById('sb-follow') || {}).textContent || ''")


def banner_info(page):
    return page.evaluate("""() => {
      const b = document.querySelector('.doc.active .doc-banner');
      if (!b || b.hidden) return null;
      return {
        msg: b.querySelector('.doc-banner-msg')?.textContent || '',
        acts: [...b.querySelectorAll('[data-act]')].map((x) => x.dataset.act),
      };
    }""")


def make_long_md(prefix_n: int, mid_text: str, after_n: int, extra_head: str = "") -> str:
    lines = ["# 锚点测试文档", ""]
    if extra_head:
        lines.append(extra_head)
        lines.append("")
    for i in range(prefix_n):
        lines.append(f"前文第 {i + 1:02d} 段：这是用来撑开视口上方高度的常规说明文字，确保阅读位置充分下移，验证插入删除不会导致画面跳动。")
        lines.append("")
    lines.append("## 目标章节")
    lines.append("")
    lines.append(mid_text)
    lines.append("")
    lines.append("紧邻备用段落：如果上面的锚点段落被 AI 整段删掉，就靠这一段把视口其余部分稳住不动。")
    lines.append("")
    for i in range(after_n):
        lines.append(f"后文第 {i + 1:02d} 段：这是文档下半部分的补充内容，用来保证底部有充足的滚动空间。")
        lines.append("")
    return "\n".join(lines)


def para_top(page, needle: str) -> float | None:
    """包含 needle 的段落相对 .pane-read 视口顶部的偏移（px）"""
    return page.evaluate("""(s) => {
      const pane = document.querySelector('.doc.active .pane-read');
      const p = [...pane.querySelectorAll('.content p, .content h2')].find((x) => x.textContent.includes(s));
      if (!p) return null;
      return p.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    }""", needle)


def scroll_para_to(page, needle: str, offset: float = 24.0) -> float:
    """把包含 needle 的段落滚到距阅读视口顶部 offset 处，并返回实际 top 偏移"""
    return page.evaluate("""([s, off]) => {
      const pane = document.querySelector('.doc.active .pane-read');
      const p = [...pane.querySelectorAll('.content p, .content h2')].find((x) => x.textContent.includes(s));
      if (!p) throw new Error('找不到目标段落: ' + s);
      const y = p.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - off;
      pane.scrollTop = Math.max(0, y);
      return p.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    }""", [needle, offset])


# ---------------------------------------------------------------------------
# 用例
@case("原子写入自动重载：耗时 ≤ 500ms（含 200ms 防抖）、没变的 Mermaid 图不重画、状态栏显示跟随中、目录噪音不误触发")
def t_atomic_and_latency(app: PostilF6):
    body = """# 原子写入测试

第一段：初始内容。

```mermaid
graph LR
  A[准备] --> B[执行]
```

结尾段落。
"""
    p = write_text("atomic.md", body)
    app.launch(p)
    page = next(iter(app.windows(1).values()))
    MAIN["label"] = page.evaluate("() => window.__postil.label")
    Postil.wait_loaded(page, "atomic.md")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="系统监视就绪")
    assert follow_text(page) == "跟随中", follow_text(page)
    # 等 Mermaid 图画出来，打上标记验证增量重载不会重画没变的图
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.active .mermaid-block svg')"), what="Mermaid 渲染")
    page.evaluate("() => { document.querySelector('.doc.active .mermaid-block svg').__postilKeep = 42; }")
    time.sleep(0.25)

    # 持续目录噪音期间测 3 次原子写入耗时（含 200ms 防抖）
    stop = threading.Event()

    def make_noise():
        k = 0
        while not stop.is_set():
            (docs() / f"noise-{k % 6}.tmp").write_text(str(k), encoding="utf-8")
            (docs() / "unopened.md").write_text(f"# 未打开 {k}\n", encoding="utf-8")
            k += 1
            time.sleep(0.03)

    th = threading.Thread(target=make_noise, daemon=True)
    th.start()
    latencies = []
    try:
        # 先验证噪音本身不会触发当前标签的重载
        r0 = Postil.active(page)["reloadCount"]
        time.sleep(0.45)
        assert Postil.active(page)["reloadCount"] == r0, "未打开文件和临时文件不应触发重载"

        for i in range(1, 4):
            marker = f"原子写入第 {i} 轮更新"
            new_body = body.replace("初始内容", marker)
            t0 = time.perf_counter()
            atomic_write(p, new_body)
            wait_for(
                lambda m=marker: page.evaluate("(s) => document.querySelector('.doc.active .content').textContent.includes(s)", m),
                timeout=3.0,
                interval=0.015,
                what=f"第 {i} 轮原子写入刷新",
            )
            ms = round((time.perf_counter() - t0) * 1000)
            latencies.append(ms)
            time.sleep(0.25)
    finally:
        stop.set()
        th.join(timeout=2)

    METRICS["原子写入到界面刷新（ms，含 200ms 防抖）"] = latencies
    assert max(latencies) <= 500, f"超出 500ms 性能指标：{latencies}"
    assert page.evaluate("() => document.querySelector('.doc.active .mermaid-block svg').__postilKeep === 42"), "没变的 Mermaid 图被重画了"
    close_doc(page, p)
    return f"3 次耗时 {latencies} ms，Mermaid 节点保留"


@case("先删后建：短间隔合并为一次刷新不闪错；长间隔删除保留当前内容并标出状态，重建后自动恢复")
def t_delete_recreate(app: PostilF6):
    page = main_page(app)
    p = write_text("delrec.md", "# 先删后建\n\n第一版内容。\n")
    open_doc(app, page, p)
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    time.sleep(0.2)

    # 短间隔（40ms）：防抖合并，直接刷新到第二版，不出现删除提示
    r0 = Postil.active(page)["reloadCount"]
    Path(p).unlink()
    time.sleep(0.04)
    Path(p).write_text("# 先删后建\n\n第二版内容。\n", encoding="utf-8")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('第二版内容')"), timeout=3, what="短间隔先删后建刷新")
    assert Postil.active(page)["reloadCount"] == r0 + 1
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"

    # 长间隔删除：不清空屏幕上的内容，状态栏标“文件已删除”且出现提示条；重建后自动恢复并加载第三版
    Path(p).unlink()
    wait_for(lambda: Postil.active(page)["externalState"] == "deleted", timeout=3, what="识别外部删除")
    assert follow_text(page) == "文件已删除"
    assert page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('第二版内容')"), "删除后不应清空正在阅读的内容"
    bn = banner_info(page)
    assert bn and "删除" in bn["msg"] and "saveas" in bn["acts"], bn

    Path(p).write_text("# 先删后建\n\n第三版内容（已重建）。\n", encoding="utf-8")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('第三版内容')"), timeout=3, what="重建后自动恢复")
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"
    assert banner_info(page) is None
    close_doc(page, p)


@case("连续快速写入：20 次间隔 15ms 经 200ms 防抖合并，最终稳定显示最新版")
def t_rapid_writes(app: PostilF6):
    page = main_page(app)
    p = write_text("burst.md", "# 突发测试\n\n第 0 版\n")
    open_doc(app, page, p)
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    time.sleep(0.2)
    r0 = Postil.active(page)["reloadCount"]
    for i in range(1, 21):
        Path(p).write_text(f"# 突发测试\n\n第 {i} 版\n", encoding="utf-8")
        time.sleep(0.015)
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('第 20 版')"), timeout=4, what="最终版刷新")
    time.sleep(0.35)
    reloads = Postil.active(page)["reloadCount"] - r0
    assert 1 <= reloads <= 3, f"连续 20 次快速写入应合并成极少次刷新，实际 {reloads} 次"
    close_doc(page, p)
    return f"20 次写入合并为 {reloads} 次刷新"


@case("文件被独占占用：短时占用自动重试（12 × 50ms）成功；超时占用保留内容并标出“读取受阻”")
def t_busy_lock_retry(app: PostilF6):
    page = main_page(app)
    p = write_text("locked.md", "# 占用测试\n\n原始正文。\n")
    open_doc(app, page, p)
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    time.sleep(0.2)

    # 短时独占 220ms：在防抖后依然锁着一小会儿，触发 read_retry 重试并成功重载
    with ExclusiveLock(p) as lk:
        lk.write_all("# 占用测试\n\n释放后的新正文。\n".encode("utf-8"))
        time.sleep(0.26)
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('释放后的新正文')"), timeout=4, what="占用重试后重载")
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"

    # 长时间独占（> 1s，超出 12 × 50ms = 600ms）：不破坏屏幕内容，状态栏显示“读取受阻”，释放后能恢复
    EXPECTED_LOG.append("外部重载失败")
    with ExclusiveLock(p) as lk:
        lk.write_all("# 占用测试\n\n久占后的第三版。\n".encode("utf-8"))
        wait_for(lambda: Postil.active(page)["externalState"] == "error", timeout=4, what="超时后标出读取受阻")
        assert follow_text(page) == "读取受阻"
        assert page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('释放后的新正文')"), "读取受阻时应保留原画面"
    # 释放后通过窗口获得焦点或手动重载即可恢复
    page.evaluate("() => window.__postil.checkExternal({ reason: 'focus' })")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('久占后的第三版')"), timeout=4, what="释放后恢复")
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"
    close_doc(page, p)


@case("按锚点块保持阅读位置（阅读模式）：上方插段、上方删段、改写锚点段、删除锚点段、停在顶部")
def t_anchor_scroll_read(app: PostilF6):
    page = main_page(app)
    anchor_text = "锚点核心段落：切换窗口安排在周六凌晨两点，预计停机三十分钟，期间只读服务保持可用，演练完成后提交复盘报告。"
    p = write_text("anchor.md", make_long_md(25, anchor_text, 25))
    open_doc(app, page, p, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")

    # 滚到锚点核心段落，让它停在距阅读视口顶部约 30px
    top0 = scroll_para_to(page, "锚点核心段落", 30.0)
    scroll0 = page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop")
    assert scroll0 > 400 and abs(top0 - 30.0) <= 2.0, (scroll0, top0)

    # A. 上方插入 20 段（增加大量像素高度）
    r0 = Postil.active(page)["reloadCount"]
    atomic_write(p, make_long_md(45, anchor_text, 25))
    wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="上方插段后重载")
    top1 = para_top(page, "锚点核心段落")
    scroll1 = page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop")
    assert scroll1 > scroll0 + 300, f"scrollTop 应随上方插段下移：{scroll0} -> {scroll1}"
    assert top1 is not None and abs(top1 - top0) <= 4.0, f"上方插段后锚点块跳动：before={top0}, after={top1}"

    # B. 上方删除 30 段（大幅减少上方高度）
    r1 = Postil.active(page)["reloadCount"]
    atomic_write(p, make_long_md(15, anchor_text, 25))
    wait_for(lambda: Postil.active(page)["reloadCount"] > r1, timeout=4, what="上方删段后重载")
    top2 = para_top(page, "锚点核心段落")
    scroll2 = page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop")
    assert scroll2 < scroll1 - 300, f"scrollTop 应随上方删段上移：{scroll1} -> {scroll2}"
    assert top2 is not None and abs(top2 - top0) <= 4.0, f"上方删段后锚点块跳动：before={top0}, after={top2}"

    # C. 把锚点核心段落本身滚到视口顶部（成为主锚点），同时在上方插段 + 局部改写锚点段落本身（模糊匹配找回它）
    top_c0 = scroll_para_to(page, "锚点核心段落", -2.0)
    edited = "锚点核心段落：切换窗口安排在周六凌晨两点，预计停机二十五分钟以内，期间只读服务保持可用，演练完成后提交详细复盘报告。"
    r2 = Postil.active(page)["reloadCount"]
    atomic_write(p, make_long_md(30, edited, 25))
    wait_for(lambda: Postil.active(page)["reloadCount"] > r2, timeout=4, what="改写锚点段后重载")
    top3 = para_top(page, "二十五分钟以内")
    assert top3 is not None and abs(top3 - top_c0) <= 4.0, f"改写锚点段后画面跳动：before={top_c0}, after={top3}"

    # D. 删除当前主锚点段落本身 + 上方插段（靠紧邻备用段落保持视口其余部分不动）
    backup_before = para_top(page, "紧邻备用段落")
    r3 = Postil.active(page)["reloadCount"]
    without_anchor = make_long_md(42, edited, 25).replace(edited + "\n\n", "")
    atomic_write(p, without_anchor)
    wait_for(lambda: Postil.active(page)["reloadCount"] > r3, timeout=4, what="删除锚点段后重载")
    backup_after = para_top(page, "紧邻备用段落")
    assert backup_before is not None and backup_after is not None and abs(backup_after - backup_before) <= 4.0, (backup_before, backup_after)

    # E. 滚回最顶部（scrollTop = 0），上方插入内容仍停在顶部
    page.evaluate("() => { document.querySelector('.doc.active .pane-read').scrollTop = 0; }")
    r4 = Postil.active(page)["reloadCount"]
    atomic_write(p, make_long_md(42, edited, 25, extra_head="开头新增导语：这是 AI 刚刚在文档最前面补上的一段摘要。"))
    wait_for(lambda: Postil.active(page)["reloadCount"] > r4, timeout=4, what="顶部重载")
    assert page.evaluate("() => document.querySelector('.doc.active .pane-read').scrollTop") <= 2
    assert page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('开头新增导语')")

    close_doc(page, p)
    return f"scrollTop {round(scroll0)}→{round(scroll1)}→{round(scroll2)}，锚点偏差 ≤ {round(max(abs(top1 - top0), abs(top2 - top0), abs(top3 - top_c0), abs(backup_after - backup_before)), 1)}px"


@case("源码模式、分屏模式与后台标签：自动重载保持内容位置且不进入未保存状态")
def t_modes_and_background(app: PostilF6):
    page = main_page(app)
    src_lines = [f"第 {i:03d} 行源码内容" for i in range(1, 140)]
    p_src = write_text("src-follow.md", "\n".join(src_lines) + "\n")
    open_doc(app, page, p_src, "source")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="源码监视就绪")
    # 滚到第 70 行（0-based = 69）
    ev(page, "ed.scrollToLine(69, { settle: false })")
    time.sleep(0.15)
    top_before = ev(page, "Math.floor(ed.topLine())")
    assert abs(top_before - 69) <= 2, top_before
    # 上方插入 25 行，同时末尾追加 1 行（两头都变）
    r0 = Postil.active(page)["reloadCount"]
    new_lines = [f"新增前导 {i}" for i in range(1, 26)] + src_lines + ["尾部追加行"]
    atomic_write(p_src, "\n".join(new_lines) + "\n")
    wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="源码模式重载")
    time.sleep(0.15)
    assert not Postil.active(page)["dirty"], "外部重载后不应进入未保存状态"
    top_after = ev(page, "Math.floor(ed.topLine())")
    shown_line = ev(page, "ed.doc.line(Math.floor(ed.topLine()) + 1).text")
    assert abs(top_after - (top_before + 25)) <= 2 and f"第 {top_before + 1:03d} 行" in shown_line, (top_before, top_after, shown_line)
    close_doc(page, p_src)

    # 分屏模式：上方插段后阅读侧锚点与源码侧同步更新、保持位置、无未保存标记
    anchor = "分屏锚点段落：两边都应该跟上最新内容并且不跳回顶部。"
    p_split = write_text("split-follow.md", make_long_md(20, anchor, 20))
    open_doc(app, page, p_split, "split")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="分屏监视就绪")
    top0 = scroll_para_to(page, "分屏锚点段落", 28.0)
    r0 = Postil.active(page)["reloadCount"]
    atomic_write(p_split, make_long_md(38, anchor, 20))
    wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="分屏重载")
    assert not Postil.active(page)["dirty"]
    top1 = para_top(page, "分屏锚点段落")
    assert top1 is not None and abs(top1 - top0) <= 4.0, (top0, top1)
    assert "前文第 38 段" in ev(page, "ed.text()")
    close_doc(page, p_split)

    # 后台标签：切走后被外部修改，切回时按切走前捕获的锚点恢复位置
    bg_anchor = "后台锚点段落：我在看另一个标签时，AI 在上面加了二十段，切回来还停在这里。"
    p_bg = write_text("bg-follow.md", make_long_md(20, bg_anchor, 20))
    p_fg = write_text("fg-other.md", "# 前台标签\n\n随便看看。\n")
    open_doc(app, page, p_bg, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="后台标签监视就绪")
    bg_top0 = scroll_para_to(page, "后台锚点段落", 32.0)
    open_doc(app, page, p_fg, "read")
    atomic_write(p_bg, make_long_md(40, bg_anchor, 20))
    wait_for(
        lambda: page.evaluate("(p) => { const t = window.__postil.mgr.byPath(p); return t && t.view && t.view.reloadCount >= 1; }", p_bg),
        timeout=4,
        what="后台标签完成重载",
    )
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", p_bg)
    time.sleep(0.15)
    bg_top1 = para_top(page, "后台锚点段落")
    assert bg_top1 is not None and abs(bg_top1 - bg_top0) <= 4.0, (bg_top0, bg_top1)
    assert page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('前文第 40 段')")
    close_doc(page, p_bg)
    close_doc(page, p_fg)


@case("有未保存修改时绝不覆盖：非阻塞提示条、状态栏标外部已修改、确认丢弃重载、撤销回干净后自动同步")
def t_dirty_protection(app: PostilF6):
    page = main_page(app)
    p = write_text("dirty-follow.md", "# 冲突保护\n\n原文一段。\n")
    open_doc(app, page, p, "source")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: '用户手写的一行\\n' }, userEvent: 'input.type' })")
    wait_for(lambda: Postil.active(page)["dirty"], what="进入未保存状态")

    # AI 修改文件：绝不覆盖，不弹模态对话框，状态栏与非阻塞提示条提示外部已修改
    atomic_write(p, "# 冲突保护\n\nAI 改写后的磁盘内容。\n")
    wait_for(lambda: Postil.active(page)["externalState"] == "modified", timeout=4, what="检测到外部修改")
    assert follow_text(page) == "外部已修改"
    assert page.evaluate("() => window.__postil.dialog()") is None, "不应弹模态对话框打断编辑"
    assert "用户手写的一行" in ev(page, "ed.text()")
    bn = banner_info(page)
    assert bn and "修改" in bn["msg"] and {"save", "reload", "dismiss"}.issubset(set(bn["acts"])), bn

    # 点忽略：提示条隐藏，状态栏仍保持“外部已修改”
    page.click(".doc.active .doc-banner [data-act='dismiss']")
    assert banner_info(page) is None and follow_text(page) == "外部已修改"

    # 点状态栏菜单里的“立即重新加载”→ 弹出确认 → 取消后修改仍在 → 再次确认丢弃并重载
    page.click("#sb-follow")
    page.click("#menu .menu-item:has-text('立即重新加载')")
    d = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="确认丢弃对话框")
    assert "放弃修改" in d["title"], d
    page.evaluate("() => window.__postil.answer('cancel')")
    assert Postil.active(page)["dirty"] and "用户手写的一行" in ev(page, "ed.text()")

    page.click("#sb-follow")
    page.click("#menu .menu-item:has-text('立即重新加载')")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="确认丢弃对话框")
    page.evaluate("() => window.__postil.answer('go')")
    wait_for(lambda: not Postil.active(page)["dirty"] and "AI 改写后的磁盘内容" in ev(page, "ed.text()"), timeout=4, what="丢弃并重载")
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"

    # 再次编辑 → 外部修改 → 撤销回干净状态 → 自动同步到磁盘最新版
    ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: '误触空格' }, userEvent: 'input.type' })")
    wait_for(lambda: Postil.active(page)["dirty"], what="再次进入未保存")
    atomic_write(p, "# 冲突保护\n\n撤销后应自动同步的第三版。\n")
    wait_for(lambda: Postil.active(page)["externalState"] == "modified", timeout=4, what="再次检测到外部修改")
    ev(page, "ed.undo()")
    wait_for(lambda: not Postil.active(page)["dirty"] and "第三版" in ev(page, "ed.text()"), timeout=4, what="撤销回干净后自动同步")
    assert Postil.active(page)["externalState"] is None and follow_text(page) == "跟随中"
    close_doc(page, p)


@case("状态栏控制：暂停自动重载 → 有外部更新 → 手动重载 / 恢复自动重载后立即同步")
def t_pause_resume_and_manual(app: PostilF6):
    page = main_page(app)
    p = write_text("pause.md", "# 暂停测试\n\n初始版。\n")
    open_doc(app, page, p, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    assert follow_text(page) == "跟随中"

    # 通过状态栏菜单暂停自动重载
    page.click("#sb-follow")
    page.click("#menu .menu-item:has-text('自动重载')")
    wait_for(lambda: follow_text(page) == "跟随已暂停", what="状态栏变为跟随已暂停")
    assert app.read_json("settings.json")["follow"]["autoReload"] is False

    # 外部写入：不重载，状态栏提示“有外部更新”
    r0 = Postil.active(page)["reloadCount"]
    atomic_write(p, "# 暂停测试\n\n暂停期间的更新一。\n")
    wait_for(lambda: follow_text(page) == "有外部更新", timeout=4, what="有外部更新")
    assert Postil.active(page)["reloadCount"] == r0
    assert page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('初始版')")

    # 手动立即重载
    page.click("#sb-follow")
    page.click("#menu .menu-item:has-text('立即重新加载')")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('更新一')"), timeout=4, what="手动重载")
    assert follow_text(page) == "跟随已暂停"

    # 再写一版，然后恢复自动重载 → 立刻自动同步
    atomic_write(p, "# 暂停测试\n\n恢复后自动同步的更新二。\n")
    wait_for(lambda: follow_text(page) == "有外部更新", timeout=4, what="第二次外部更新")
    page.click("#sb-follow")
    page.click("#menu .menu-item:has-text('自动重载')")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('更新二')"), timeout=4, what="恢复自动重载后同步")
    assert follow_text(page) == "跟随中"
    assert app.read_json("settings.json")["follow"]["autoReload"] is True
    close_doc(page, p)


@case("自己保存不误触发外部修改；双窗口同开一文件各自按锚点保持位置")
def t_self_save_and_multiwindow(app: PostilF6):
    page = main_page(app)
    a_text = "窗口一锚点：停在文档较前位置的独立阅读段落，供双窗口各自验证位置。"
    b_text = "窗口二锚点：停在文档更靠后位置的独立阅读段落，和窗口一互不干扰。"
    content = "\n\n".join(
        ["# 双窗口测试"]
        + [f"前段 {i}：撑高页面。" for i in range(1, 22)]
        + [a_text]
        + [f"中段 {i}：拉大两个窗口的距离。" for i in range(1, 28)]
        + [b_text]
        + [f"后段 {i}：底部留白。" for i in range(1, 22)]
    ) + "\n"
    p = write_text("multi.md", content)
    open_doc(app, page, p, "source")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    # 自己修改并保存：等待 450ms 后不应触发 reloadCount 增加，也不应报外部修改
    r0 = Postil.active(page)["reloadCount"]
    ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: '自写一行\\n' }, userEvent: 'input.type' })")
    page.keyboard.press("Control+s")
    wait_for(lambda: not Postil.active(page)["dirty"], what="保存完成")
    time.sleep(0.45)
    assert Postil.active(page)["reloadCount"] == r0 and Postil.active(page)["externalState"] is None
    assert ev(page, "ed.canUndo()"), "自己保存后的监视回声不应破坏编辑器撤销历史"

    # 切回阅读并开第二个窗口同时看同一文件（各自滚到不同锚点）
    page.evaluate("() => window.__postil.setMode('read')")
    top_a0 = scroll_para_to(page, "窗口一锚点", 24.0)
    app.send("--new-window", p)
    wins = app.windows(2)
    p2 = next(pg for lb, pg in wins.items() if lb != MAIN["label"])
    try:
        Postil.wait_loaded(p2, "multi.md")
        p2.evaluate("() => window.__postil.setMode('read')")
        top_b0 = scroll_para_to(p2, "窗口二锚点", 28.0)

        # 外部在最前面插入 18 段 → 两个窗口同时自动重载，且各自停在自己的锚点处
        ra = Postil.active(page)["reloadCount"]
        rb = Postil.active(p2)["reloadCount"]
        inserted = "\n\n".join(
            ["# 双窗口测试"]
            + [f"新插段 {i}：AI 补充的开头背景。" for i in range(1, 19)]
            + [f"前段 {i}：撑高页面。" for i in range(1, 22)]
            + [a_text]
            + [f"中段 {i}：拉大两个窗口的距离。" for i in range(1, 28)]
            + [b_text]
            + [f"后段 {i}：底部留白。" for i in range(1, 22)]
        ) + "\n"
        atomic_write(p, inserted)
        wait_for(lambda: Postil.active(page)["reloadCount"] > ra and Postil.active(p2)["reloadCount"] > rb, timeout=4, what="双窗口重载")
        top_a1 = para_top(page, "窗口一锚点")
        top_b1 = para_top(p2, "窗口二锚点")
        assert top_a1 is not None and abs(top_a1 - top_a0) <= 4.0, (top_a0, top_a1)
        assert top_b1 is not None and abs(top_b1 - top_b0) <= 4.0, (top_b0, top_b1)
    finally:
        p2.evaluate("() => window.__TAURI__.core.invoke('close_window', { merged: false })")
        app.windows(1)
        close_doc(page, p)


@case("网络盘 / 轮询回退：状态栏显示“轮询跟随”，同长度修改、删除、重建均自动检出")
def t_network_poll_fallback(app: PostilF6):
    page = main_page(app)
    p = write_text("share-doc.md", "# 网络盘文档\n\n版本 AAA\n", folder=POLL_DIR)
    open_doc(app, page, p, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "poll", timeout=4, what="进入轮询模式")
    assert follow_text(page) == "轮询跟随", follow_text(page)
    dbg = app.debug_state(page)
    assert dbg["polled"] >= 1, dbg

    # 同字节长度覆盖（AAA → BBB）
    Path(p).write_text("# 网络盘文档\n\n版本 BBB\n", encoding="utf-8")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('版本 BBB')"), timeout=4, what="轮询检出修改")

    # 删除与重建
    Path(p).unlink()
    wait_for(lambda: Postil.active(page)["externalState"] == "deleted", timeout=4, what="轮询检出删除")
    assert follow_text(page) == "文件已删除"
    Path(p).write_text("# 网络盘文档\n\n版本 CCC（已回来）\n", encoding="utf-8")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('版本 CCC')"), timeout=4, what="轮询检出重建")
    assert follow_text(page) == "轮询跟随"
    close_doc(page, p)


@case("联动刷新：外部修改后批注自动重新定位、目录与查找同步、编码与换行符自动更新")
def t_integrations_on_reload(app: PostilF6):
    page = main_page(app)
    p = write_text("combo.md", "# 联动文档\n\n## 第一节\n\n预计停机 30 分钟，期间只读服务可用。\n")
    open_doc(app, page, p, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    # 添加一条文字批注
    cid = page.evaluate("""async () => {
      const v = window.__postil.mgr.active().view;
      const p = v.content.querySelector('p');
      const r = document.createRange();
      const tn = p.firstChild;
      const i = tn.data.indexOf('预计停机 30 分钟');
      r.setStart(tn, i); r.setEnd(tn, i + '预计停机 30 分钟'.length);
      const a = v.cmts.anchorForRange(r);
      return await v.cmts.add({ scope: 'range', kind: 'comment', priority: 'must', body: '请核实时间', anchor: a.anchor });
    }""")
    assert cid, "新建批注失败"
    # 打开侧栏目录与查找栏
    page.evaluate("() => window.__postil.toggleSidebar(true)")
    page.keyboard.press("Control+f")
    page.fill("#find-input", "只读服务")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count === 1"), what="初始查找命中 1 处")

    # AI 用 GBK + CRLF 重写文件：改写了被批注句子、新增“第二节”、多出现一次“只读服务”
    gbk_body = "# 联动文档\r\n\r\n## 第一节\r\n\r\n预计停机 25 分钟，期间只读服务可用。\r\n\r\n## 第二节\r\n\r\n复核只读服务切换记录。\r\n"
    atomic_write(p, gbk_body.encode("gbk"))
    wait_for(lambda: Postil.active(page)["eol"] == "CRLF" and Postil.active(page)["encoding"] in ("GBK", "GB18030"), timeout=4, what="编码和换行符更新")
    # 批注重新定位且标出原文已变化（exact = false）
    wait_for(
        lambda: page.evaluate("(id) => { const c = window.__postil.comments().comments.find((x) => x.id === id); return c && c.located && c.exact === false; }", cid),
        timeout=4,
        what="批注重新定位并标记原文变化",
    )
    # 目录新增第二节
    wait_for(lambda: page.evaluate("() => [...document.querySelectorAll('.toc-item')].some((x) => x.textContent.includes('第二节'))"), timeout=4, what="目录同步更新")
    # 查找计数更新为 2
    wait_for(lambda: page.evaluate("() => window.__postil.find().count === 2"), timeout=4, what="查找同步更新")
    page.keyboard.press("Escape")
    close_doc(page, p)


# ---------------------------------------------------------------------------
# V0.4.4 review：各项分开检查，最后一起报告没过的
def sub_checks():
    bad: list[str] = []

    def check(name, fn):
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            bad.append(f"{name}：{type(e).__name__}: {e}")
            traceback.print_exc(limit=2)

    return bad, check


def set_follow(page, on: bool):
    page.evaluate("(on) => window.__postil.setSettings({ follow: { autoReload: on } })", on)
    wait_for(lambda: page.evaluate("() => { const f = window.__postil.settings().follow; return !f || f.autoReload !== false; }") == on, what="切换自动重载")


def type_end(page, text: str):
    ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: a }, userEvent: 'input.type' })", text)


def content_has(page, s: str) -> bool:
    return page.evaluate("(s) => document.querySelector('.doc.active .content').textContent.includes(s)", s)


def disk(p) -> str:
    return Path(p).read_text(encoding="utf-8")


def wait_idle(page):
    wait_for(lambda: not ev(page, "v.reloading || !!v.reloadQueued"), timeout=5, what="外部检查结束")


def reload_menu(page, answer: str | None = None):
    """状态栏菜单的“立即重新加载”（不等它结束）；answer：确认对话框的回答"""
    page.evaluate("() => { window.__postil.reload(); }")
    if answer:
        wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="确认丢弃对话框")
        page.evaluate("(a) => window.__postil.answer(a)", answer)


def watch_mode_of(app: Postil, page, name: str):
    modes = app.debug_state(page)["watchModes"]
    return next((v for k, v in modes.items() if k.lower().endswith(name.lower())), None)


def close_later(page):
    """让窗口自己稍后关闭：直接在 evaluate 里关窗时，页面可能在返回结果前就没了（TargetClosedError）"""
    page.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window', { merged: false }), 50); }")


def menu_label(page) -> str:
    page.click("#sb-follow")
    s = page.evaluate("() => document.querySelector('#menu .menu-label')?.textContent || ''")
    page.keyboard.press("Escape")
    return s


@case("V0.4.4 review 重载边界：读取期间的输入保留、确认丢弃恢复磁盘正文、光标留在原处、冲突后自动保存恢复、暂停时的提示、源码模式字数")
def t_reload_edges(app: PostilF6):
    page = main_page(app)
    bad, check = sub_checks()

    def c01_direct():
        # 01：没有未保存修改时手动重载，等待独占文件期间输入的一行不能被覆盖
        p = write_text("r01a.md", "# 读取中输入\n\n磁盘第一版。\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        set_follow(page, False)
        try:
            atomic_write(p, "# 读取中输入\n\n磁盘第二版。\n")
            wait_for(lambda: follow_text(page) == "有外部更新", timeout=4, what="有外部更新")
            with ExclusiveLock(p):
                reload_menu(page)
                wait_for(lambda: ev(page, "v.reloading"), timeout=2, interval=0.01, what="开始读取")
                time.sleep(0.05)
                type_end(page, "读取期间输入的一行\n")
                time.sleep(0.15)
            wait_idle(page)
            txt = ev(page, "ed.text()")
            assert "读取期间输入的一行" in txt, txt
            a = Postil.active(page)
            assert a["dirty"] and a["externalState"] == "modified", a
            assert "磁盘第二版" in disk(p) and "读取期间" not in disk(p), disk(p)
        finally:
            set_follow(page, True)
            close_doc(page, p)

    def c01_confirm():
        # 01：确认丢弃后、读取期间的新输入同样保留
        p = write_text("r01b.md", "# 确认后输入\n\n磁盘第一版。\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        set_follow(page, False)
        try:
            type_end(page, "确认前的修改\n")
            wait_for(lambda: Postil.active(page)["dirty"], what="未保存")
            atomic_write(p, "# 确认后输入\n\n磁盘第二版。\n")
            wait_for(lambda: Postil.active(page)["externalState"] == "modified", timeout=4, what="外部已修改")
            reload_menu(page)
            wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="确认丢弃对话框")
            with ExclusiveLock(p):
                page.evaluate("() => window.__postil.answer('go')")
                # 等确认对话框关闭、读取真正开始后再输入
                wait_for(lambda: ev(page, "v.reloading"), timeout=2, interval=0.01, what="开始读取")
                time.sleep(0.05)
                type_end(page, "确认之后的输入\n")
                time.sleep(0.15)
            wait_idle(page)
            txt = ev(page, "ed.text()")
            assert "确认之后的输入" in txt and "确认前的修改" in txt, txt
            assert Postil.active(page)["dirty"]
            assert "磁盘第二版" in disk(p) and "确认前的修改" not in disk(p) and "确认之后的输入" not in disk(p), disk(p)
        finally:
            set_follow(page, True)
            close_doc(page, p)

    def c02_unchanged():
        # 02：磁盘没变时确认丢弃，编辑器、未保存标记、备份和之后保存的字节都要回到磁盘版本
        p = write_text("r02a.md", "BASE\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            type_end(page, "DROP-ME\n")
            wait_for(lambda: Postil.active(page)["dirty"], what="未保存")
            ev(page, "v.writeBackup()")
            bk = app.data_dir / "backups" / f"{Postil.active(page)['id']}.json"
            wait_for(bk.exists, what="写出备份")
            reload_menu(page, "go")
            wait_idle(page)
            assert ev(page, "ed.text()") == "BASE\n", ev(page, "ed.text()")
            assert not Postil.active(page)["dirty"]
            wait_for(lambda: not bk.exists(), timeout=3, what="备份删除")
            type_end(page, "KEEP\n")
            page.evaluate("() => window.__postil.save()")
            assert Path(p).read_bytes() == b"BASE\nKEEP\n", Path(p).read_bytes()
        finally:
            close_doc(page, p)

    def c02_deleted():
        # 02：文件已删时确认丢弃，草稿、未保存标记和备份都保留，保存可以重新创建
        p = write_text("r02b.md", "# 将被删除\n\n原文。\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            type_end(page, "草稿内容 DRAFT\n")
            wait_for(lambda: Postil.active(page)["dirty"], what="未保存")
            ev(page, "v.writeBackup()")
            bk = app.data_dir / "backups" / f"{Postil.active(page)['id']}.json"
            wait_for(bk.exists, what="写出备份")
            Path(p).unlink()
            wait_for(lambda: Postil.active(page)["externalState"] == "deleted", timeout=4, what="识别删除")
            reload_menu(page, "go")
            wait_idle(page)
            time.sleep(0.3)
            assert Postil.active(page)["dirty"], "文件已删时应保留未保存的草稿"
            assert "DRAFT" in ev(page, "ed.text()")
            assert bk.exists(), "文件已删时备份不应删除"
            page.evaluate("() => { window.__postil.save(); }")
            d = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="重新创建对话框")
            assert "删除" in d["title"], d
            page.evaluate("() => window.__postil.answer('overwrite')")
            wait_for(lambda: Path(p).exists() and "DRAFT" in disk(p), timeout=4, what="重新创建并保存")
        finally:
            close_doc(page, p)

    def c03(mode):
        # 03：重载后光标、选区留在原来那段文字上，紧接着键入的字落在这里
        lines = [f"第 {i:03d} 行：光标测试文字" for i in range(1, 121)]
        p = write_text(f"r03-{mode}.md", "\n".join(lines) + "\n")
        open_doc(app, page, p, mode)
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            ev(page, "ed.setCursor(71, 3, { scroll: 'nearest', flash: false, focus: true })")
            # A. 只在末尾追加一行
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, "\n".join(lines + ["末尾追加"]) + "\n")
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="追加后重载")
            cur = ev(page, "ed.cursor()")
            assert (cur["line"], cur["col"]) == (71, 3), cur
            assert not ev(page, "ed.canUndo()"), "外部重载应清空撤销历史"
            ev(page, "ed.view.dispatch(ed.view.state.replaceSelection('HERE'))")
            assert ev(page, "ed.doc.line(72).text") == lines[71][:3] + "HERE" + lines[71][3:], ev(page, "ed.doc.line(72).text")
            ev(page, "ed.undo()")
            wait_for(lambda: not Postil.active(page)["dirty"], what="撤销回干净")
            # B. 文首插入 10 行
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, "\n".join([f"新增 {i}" for i in range(10)] + lines + ["末尾追加"]) + "\n")
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="文首插入后重载")
            cur = ev(page, "ed.cursor()")
            assert (cur["line"], cur["col"]) == (81, 3), cur
            # C. 选区：外部在别处修改后仍覆盖同一段文字
            ev(page, "ed.view.dispatch({ selection: { anchor: ed.doc.line(61).from, head: ed.doc.line(61).to } })")
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, "\n".join(["顶部再加一行"] + [f"新增 {i}" for i in range(10)] + lines + ["末尾追加"]) + "\n")
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="再次重载")
            sel = ev(page, "ed.view.state.sliceDoc(ed.view.state.selection.main.from, ed.view.state.selection.main.to)")
            assert sel == lines[50], (sel, lines[50])
        finally:
            close_doc(page, p)

    def c04():
        # 04：冲突暂停的自动保存，在确认丢弃、载入磁盘新版后恢复
        p = write_text("r04.md", "# 自动保存\n\n第一版。\n")
        page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay', autoSaveDelay: 350 } })")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            type_end(page, "冲突前的输入\n")
            atomic_write(p, "# 自动保存\n\n外部第二版。\n")
            wait_for(lambda: ev(page, "v.autoPaused"), timeout=3, what="自动保存因冲突暂停")
            type_end(page, "冲突期间的输入\n")
            time.sleep(0.8)
            assert "冲突" not in disk(p) and "外部第二版" in disk(p), disk(p)
            reload_menu(page, "go")
            wait_for(lambda: not Postil.active(page)["dirty"] and "外部第二版" in ev(page, "ed.text()"), timeout=4, what="载入磁盘新版")
            type_end(page, "解决后的新输入\n")
            wait_for(lambda: "解决后的新输入" in disk(p), timeout=1.3, what="恢复自动保存")
        finally:
            page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'off', autoSaveDelay: 1000 } })")
            close_doc(page, p)

    def c12():
        # 12：暂停时文件被删后重建，删除提示撤下，转为“有外部更新”
        p = write_text("r12.md", "# 暂停删除\n\n原文。\n")
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        set_follow(page, False)
        try:
            Path(p).unlink()
            wait_for(lambda: Postil.active(page)["externalState"] == "deleted", timeout=4, what="识别删除")
            assert "删除" in (banner_info(page) or {}).get("msg", "")
            Path(p).write_text("# 暂停删除\n\n重建后的新文件。\n", encoding="utf-8")
            wait_for(lambda: follow_text(page) == "有外部更新", timeout=4, what="有外部更新")
            time.sleep(0.15)
            assert banner_info(page) is None, banner_info(page)
            assert "磁盘上有更新" in menu_label(page)
            reload_menu(page)
            wait_for(lambda: content_has(page, "重建后的新文件"), timeout=4, what="手动重载新文件")
        finally:
            set_follow(page, True)
            close_doc(page, p)

    def c13():
        # 13：暂停时撤销回干净状态，提示改为“有外部更新”，不重载
        p = write_text("r13.md", "# 暂停撤销\n\n原文。\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        set_follow(page, False)
        try:
            type_end(page, "临时输入\n")
            wait_for(lambda: Postil.active(page)["dirty"], what="未保存")
            atomic_write(p, "# 暂停撤销\n\n外部改写。\n")
            wait_for(lambda: Postil.active(page)["externalState"] == "modified", timeout=4, what="外部已修改")
            assert banner_info(page)
            r0 = Postil.active(page)["reloadCount"]
            ev(page, "ed.undo()")
            wait_for(lambda: not Postil.active(page)["dirty"], what="撤销回干净")
            wait_for(lambda: follow_text(page) == "有外部更新", timeout=3, what="转为有外部更新")
            assert banner_info(page) is None, banner_info(page)
            a = Postil.active(page)
            assert a["externalState"] == "pending" and a["reloadCount"] == r0, a
            assert "外部改写" not in ev(page, "ed.text()")
            set_follow(page, True)
            wait_for(lambda: "外部改写" in ev(page, "ed.text()"), timeout=4, what="恢复跟随后载入")
        finally:
            set_follow(page, True)
            close_doc(page, p)

    def c14():
        # 14：源码模式下大 Markdown 自动重载后，字数按新版统计
        def body(n):
            return "\n\n".join(" ".join(["lorem"] * 100) for _ in range(n // 100)) + "\n"

        p = write_text("r14.md", body(70000))
        open_doc(app, page, p, "read")
        wait_for(lambda: (Postil.active(page)["stats"] or {}).get("chars") == 70000, timeout=10, what="初始字数")
        page.evaluate("() => window.__postil.setMode('source')")
        wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="源码编辑器")
        try:
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, body(140000))
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=8, what="源码模式重载")
            st = Postil.active(page)["stats"]
            assert st["chars"] == 140000 and st["minutes"] == 700, st
            page.evaluate("() => window.__postil.setMode('read')")
            wait_for(lambda: (Postil.active(page)["stats"] or {}).get("chars") == 140000, timeout=10, what="阅读模式字数")
        finally:
            close_doc(page, p)

    check("01 直接手动重载时读取期间的输入", c01_direct)
    check("01 确认丢弃后读取期间的输入", c01_confirm)
    check("02 磁盘没变时确认丢弃", c02_unchanged)
    check("02 文件已删时确认丢弃", c02_deleted)
    check("03 源码模式光标与选区", lambda: c03("source"))
    check("03 分屏模式光标与选区", lambda: c03("split"))
    check("04 冲突后自动保存恢复", c04)
    check("12 暂停时重建撤下删除提示", c12)
    check("13 暂停时撤销回干净", c13)
    check("14 源码模式字数", c14)
    assert not bad, "\n".join(bad)
    return "10/10 项"


def el_top(page, js: str, arg=None):
    """js：在 .pane-read 里找元素的表达式（可用 pane、a）；返回元素顶部相对阅读视口顶部的偏移"""
    return page.evaluate(f"""(a) => {{
      const pane = document.querySelector('.doc.active .pane-read');
      const e = {js};
      return e ? e.getBoundingClientRect().top - pane.getBoundingClientRect().top : null;
    }}""", arg)


def scroll_by(page, dy: float):
    """程序滚动阅读视图，并按用户操作标记：之后图表画完时不再按旧行号重新定位"""
    page.evaluate("(d) => { document.querySelector('.doc.active .pane-read').scrollTop += d; window.__postil.mgr.active().view.touch(); }", dy)


HEAD_BEFORE = "[...pane.querySelectorAll('.content p')].find((x) => x.textContent.includes(a))?.previousElementSibling"
CODE_LINE = """(() => {
  for (const pre of pane.querySelectorAll('.code-block pre')) {
    const i = pre.textContent.split('\\n').findIndex((l) => l.startsWith(a));
    if (i < 0) continue;
    const cs = getComputedStyle(pre);
    return { getBoundingClientRect: () => ({ top: pre.getBoundingClientRect().top + (parseFloat(cs.paddingTop) || 0) + i * parseFloat(cs.lineHeight) }) };
  }
  return null;
})()"""
TABLE_ROW = "[...pane.querySelectorAll('.content tbody tr')].find((tr) => tr.cells[0].textContent.trim() === a)"


def keep_at(page, js: str, arg, off: float, write, what: str, tol: float = 2.0):
    """把 js 找到的元素放到距视口顶部 off 处，执行 write()（外部写入），等重载后核对它还在原位"""
    scroll_by(page, el_top(page, js, arg) - off)
    time.sleep(0.15)
    before = el_top(page, js, arg)
    r0 = Postil.active(page)["reloadCount"]
    write()
    wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=5, what=what)
    time.sleep(0.25)
    after = el_top(page, js, arg)
    assert after is not None and abs(after - before) <= tol, f"{what}：{before} → {after}"
    return before, after


@case("V0.4.4 review 位置保持：同名标题与重复图表、源码顶行被改写、长日志与长代码块、94KB 表格中段刷新 ≤ 500ms")
def t_anchor_edges(app: PostilF6):
    page = main_page(app)
    bad, check = sub_checks()
    filler = lambda tag, n: [f"{tag}第 {i:02d} 段：撑开高度的说明文字，确保视口上下都有足够的滚动空间。" for i in range(1, n + 1)]  # noqa: E731

    def c08_headings():
        # 08：前面插入或删除同名标题时，停在原来那一章
        def doc(extra):
            parts = ["# 同名标题"] + filler("前文", 30)
            for name in extra:
                parts += ["## 重复标题", f"{name}正文：这一章独有的开头段落。"] + filler(f"{name}补充", 4)
            parts += ["## 重复标题", "A 章正文：第一章独有的开头段落。"] + filler("A 章补充", 15)
            parts += ["## 重复标题", "B 章正文：第二章独有的开头段落。"] + filler("后文", 30)
            return "\n\n".join(parts) + "\n"

        p = write_text("a08.md", doc([]))
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            keep_at(page, HEAD_BEFORE, "B 章正文", -5, lambda: atomic_write(p, doc(["新插章"])), "第二个同名标题前插入同名章节")
            keep_at(page, HEAD_BEFORE, "A 章正文", -5, lambda: atomic_write(p, doc(["新插章二", "新插章"])), "第一个同名标题前插入同名章节")
            keep_at(page, HEAD_BEFORE, "A 章正文", -5, lambda: atomic_write(p, doc(["新插章"])), "删除前面的同名章节")
        finally:
            close_doc(page, p)

    def c08_mermaid():
        # 08：同一张 Mermaid 图出现两次，前面再插一张时停在原来那张
        mm = "```mermaid\ngraph LR\n  X[同一张图] --> Y[重复出现]\n```"

        def doc(n_new):
            parts = ["# 重复图表"] + filler("前文", 30) + [mm, "插入图之后的段落。"] * n_new
            parts += [mm, "M1 之后：第一张图后面的段落。"] + filler("中段", 15) + [mm, "M2 之后：第二张图后面的段落。"] + filler("后文", 30)
            return "\n\n".join(parts) + "\n"

        p = write_text("a08m.md", doc(0))
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            para = "[...pane.querySelectorAll('.content p')].find((x) => x.textContent.includes(a))"
            scroll_by(page, el_top(page, para + "?.previousElementSibling", "M2 之后") - 6)
            wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg').length >= 1"), timeout=8, what="图表画好")
            time.sleep(1.0)
            scroll_by(page, el_top(page, para + "?.previousElementSibling", "M2 之后") - 6)
            time.sleep(0.5)
            before = el_top(page, para, "M2 之后")
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, doc(1))
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=5, what="插入重复图")
            time.sleep(1.2)
            after = el_top(page, para, "M2 之后")
            assert after is not None and abs(after - before) <= 4, f"{before} → {after}"
        finally:
            close_doc(page, p)

    def c09():
        # 09：源码顶行被改写、同时上方插入 25 行
        lines = [f"源码第 {i:03d} 行：顶行改写测试" for i in range(1, 161)]
        p = write_text("a09.md", "\n".join(lines) + "\n")
        open_doc(app, page, p, "source")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            ev(page, "ed.scrollToLine(80, { settle: false })")
            time.sleep(0.15)
            top0 = ev(page, "Math.floor(ed.topLine())")
            assert abs(top0 - 80) <= 2, top0
            new = [f"插入 {i}" for i in range(25)] + lines
            new[25 + top0] += " 补一个词"
            r0 = Postil.active(page)["reloadCount"]
            atomic_write(p, "\n".join(new) + "\n")
            wait_for(lambda: Postil.active(page)["reloadCount"] > r0, timeout=4, what="重载")
            time.sleep(0.15)
            top = ev(page, "Math.floor(ed.topLine())")
            shown = ev(page, "ed.doc.line(Math.floor(ed.topLine()) + 1).text")
            assert top == top0 + 25 and f"第 {top0 + 1:03d} 行" in shown and "补一个词" in shown, (top0, top, shown)
        finally:
            close_doc(page, p)

    def c10_log():
        # 10：400 行日志在可见行上方插入、末尾追加，正在读的那一行不动；缩放 150% 再测一次
        log = [f"L{i:04d} 日志内容 {'x' * 24}" for i in range(1, 401)]
        p = write_text("a10.log", "\n".join(log) + "\n")
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            head = [f"H{i:03d} 新插入的日志头" for i in range(40)]
            keep_at(page, CODE_LINE, "L0200", -2, lambda: atomic_write(p, "\n".join(head + log) + "\n"), "日志头部插入 40 行")
            keep_at(page, CODE_LINE, "L0200", -2, lambda: atomic_write(p, "\n".join(head + log + [f"T{i}" for i in range(40)]) + "\n"), "日志末尾追加 40 行")
            page.evaluate("() => window.__postil.mgr.active().view.setZoom(1.5)")
            time.sleep(0.3)
            keep_at(page, CODE_LINE, "L0200", -2, lambda: atomic_write(p, "\n".join([f"Z{i}" for i in range(40)] + head + log + [f"T{i}" for i in range(40)]) + "\n"), "缩放 150% 时头部插入")
        finally:
            page.evaluate("() => window.__postil.mgr.active().view.setZoom(1)")
            close_doc(page, p)

    def c10_md():
        # 10：Markdown 里的长代码块
        code = [f"C{i:04d} 代码行内容" for i in range(1, 301)]

        def doc(head):
            return "\n\n".join(["# 长代码块"] + filler("前文", 6) + ["```text\n" + "\n".join(head + code) + "\n```"] + filler("后文", 10)) + "\n"

        p = write_text("a10.md", doc([]))
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            keep_at(page, CODE_LINE, "C0150", -2, lambda: atomic_write(p, doc([f"N{i:03d} 新插入的代码" for i in range(40)])), "代码块头部插入 40 行")
        finally:
            close_doc(page, p)

    def c11():
        # 11：约 94KB、3,400 行的表格，在文首和中段各刷新三次，端到端 ≤ 500ms，原行位置不变
        def doc(k):
            rows = [f"| {i:04d} | a{i % 7} | b |c|d|e|f|g|" for i in range(1, 3400)]
            rows.append(f"| 3400 | a0 | b |c|d|e|f|备注第{k}版|")
            return "# 大表格\n\n| 编号 | A | B |C|D|E|F|备注|\n|---|---|---|---|---|---|---|---|\n" + "\n".join(rows) + "\n"

        p = write_text("a11.md", doc(0))
        METRICS["11 表格字节数"] = Path(p).stat().st_size
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        # 页内耗时：只算 applyExternalDoc（捕获锚点、增量渲染、恢复位置），不含防抖和读取
        page.evaluate("""() => { const v = window.__postil.mgr.active().view; window.__applyMs = [];
          const o = v.applyExternalDoc.bind(v);
          v.applyExternalDoc = (d) => { const t = performance.now(); const r = o(d); window.__applyMs.push(Math.round(performance.now() - t)); return r; }; }""")
        METRICS["11 诊断"] = page.evaluate("""() => ({ docs: document.querySelectorAll('.doc').length, nodes: document.getElementsByTagName('*').length,
          heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null, tabs: window.__postil.mgr.tabs.length })""")
        # 固定计算量的基准：耗时变长说明是机器整体变慢（降频、别的进程），不是 Postil 自己
        bench = lambda: page.evaluate("""() => { const t = performance.now(); let s = 0;
          for (let i = 0; i < 2e5; i++) s += JSON.stringify({ i, v: 'x' + i }).length; return Math.round(performance.now() - t); }""")  # noqa: E731
        bench0 = bench()
        try:
            def run(k):
                r0 = Postil.active(page)["reloadCount"]
                t0 = time.perf_counter()
                atomic_write(p, doc(k))
                wait_for(lambda: page.evaluate("() => window.__postil.mgr.active().view.reloadCount") > r0, timeout=5, interval=0.01, what=f"第 {k} 次刷新")
                ms = round((time.perf_counter() - t0) * 1000)
                time.sleep(0.4)
                return ms

            top = [run(k) for k in (1, 2, 3)]
            scroll_by(page, el_top(page, TABLE_ROW, "2400") + 2)
            time.sleep(0.3)
            before = el_top(page, TABLE_ROW, "2400")
            mid = []
            for k in (4, 5, 6):
                mid.append(run(k))
                after = el_top(page, TABLE_ROW, "2400")
                assert after is not None and abs(after - before) <= 2, f"第 {k} 次刷新后原行位置 {before} → {after}"
            METRICS["11 表格刷新（ms）文首"] = top
            METRICS["11 表格刷新（ms）中段"] = mid
            METRICS["11 页内 applyExternalDoc（ms）"] = page.evaluate("() => window.__applyMs")
            METRICS["11 基准计算（ms，前/后）"] = [bench0, bench()]
            # 机器降频时（基准计算明显变长）可能超过 500ms：只有它失败时先重跑，再和上一版便携包交替对照
            assert max(top + mid) <= 500, f"文首 {top}，中段 {mid}；页内 {METRICS['11 页内 applyExternalDoc（ms）']}，基准计算 {METRICS['11 基准计算（ms，前/后）']}"
        finally:
            close_doc(page, p)

    check("08 同名标题", c08_headings)
    check("08 重复 Mermaid 图", c08_mermaid)
    check("09 源码顶行被改写", c09)
    check("10 长日志", c10_log)
    check("10 Markdown 长代码块", c10_md)
    check("11 94KB 表格", c11)
    assert not bad, "\n".join(bad)
    return f"6/6 项；表格刷新 文首 {METRICS.get('11 表格刷新（ms）文首')} 中段 {METRICS.get('11 表格刷新（ms）中段')} ms"


@case("V0.4.4 review 监视边界：父目录被换掉后继续跟随、关闭独占窗口后停止轮询")
def t_watch_edges(app: PostilF6):
    page = main_page(app)
    bad, check = sub_checks()

    def c05():
        # 05：父目录改名后在原路径重建同名目录和文档，显示重建后的正文，也能接收再下一次写入
        base = WORK / "swap"
        sub = base / "sub"
        shutil.rmtree(base, ignore_errors=True)
        p = write_text("换目录.md", "# 父目录替换\n\n第一版。\n", folder=sub)
        open_doc(app, page, p, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
        try:
            r0 = Postil.active(page)["reloadCount"]
            os.rename(sub, base / "sub-old")
            wait_for(lambda: Postil.active(page)["externalState"] == "deleted", timeout=4, what="父目录改名后识别为删除")
            sub.mkdir()
            t0 = time.perf_counter()
            Path(p).write_text("# 父目录替换\n\n重建后的第二版。\n", encoding="utf-8")
            wait_for(lambda: content_has(page, "重建后的第二版"), timeout=1.75, interval=0.02, what="重建后显示新正文")
            METRICS["05 重建到显示（ms）"] = round((time.perf_counter() - t0) * 1000)
            assert Postil.active(page)["reloadCount"] > r0
            wait_for(lambda: follow_text(page) == "跟随中", timeout=3, what="恢复跟随中")
            t1 = time.perf_counter()
            atomic_write(p, "# 父目录替换\n\n再下一次写入的第三版。\n")
            wait_for(lambda: content_has(page, "第三版"), timeout=2, interval=0.02, what="再次写入")
            ms = round((time.perf_counter() - t1) * 1000)
            METRICS["05 重建后再写入（ms）"] = ms
            assert ms <= 500, ms
        finally:
            close_doc(page, p)

    def c07():
        # 07：关闭独占某份轮询文档的窗口后，后端不再监视它；另一窗口也打开着时保留
        local = write_text("w07-local.md", "# 本地\n\n主窗口的文档。\n")
        share = write_text("w07-share.md", "# 共享\n\n轮询目录里的文档。\n", folder=POLL_DIR)
        open_doc(app, page, local, "read")

        def second_window():
            app.send("--new-window", share)
            p2 = next(pg for lb, pg in app.windows(2).items() if lb != MAIN["label"])
            Postil.wait_loaded(p2, "w07-share.md")
            wait_for(lambda: watch_mode_of(app, page, "w07-share.md") == "poll", timeout=4, what="第二个窗口的文档进入轮询")
            return p2

        try:
            p2 = second_window()
            close_later(p2)
            app.windows(1)
            wait_for(lambda: watch_mode_of(app, page, "w07-share.md") is None and app.debug_state(page)["polled"] == 0, timeout=2.2, what="关窗后停止轮询")
            # 主窗口也打开着这份文档：关掉第二个窗口后仍在轮询，主窗口照常跟随
            open_doc(app, page, share, "read")
            p2 = second_window()
            close_later(p2)
            app.windows(1)
            time.sleep(1.0)
            assert watch_mode_of(app, page, "w07-share.md") == "poll"
            atomic_write(share, "# 共享\n\n关窗后主窗口仍跟随。\n")
            wait_for(lambda: content_has(page, "关窗后主窗口仍跟随"), timeout=4, what="主窗口仍跟随")
        finally:
            close_doc(page, share)
            close_doc(page, local)

    check("05 父目录被换掉", c05)
    check("07 关闭独占窗口", c07)
    assert not bad, "\n".join(bad)
    return f"2/2 项；重建到显示 {METRICS.get('05 重建到显示（ms）')} ms"


def prepare_restart(app: PostilF6):
    """第二阶段准备：打开一份文档并写进会话，退出应用后把它的父目录改名（问题 15 的复现步骤）"""
    page = main_page(app)
    sub = WORK / "restore" / "sub"
    shutil.rmtree(sub.parent, ignore_errors=True)
    p = write_text("恢复.md", "# 会话恢复\n\n退出前的正文。\n", folder=sub)
    open_doc(app, page, p, "read")
    wait_for(lambda: Postil.active(page)["watchMode"] == "native", what="监视就绪")
    wait_for(lambda: any((t.get("path") or "").endswith("恢复.md") for w in (app.read_json("session.json") or {}).get("windows", []) for t in w.get("tabs", [])),
             timeout=5, what="写进会话")
    app.kill()
    os.rename(sub, sub.parent / "sub-old")
    return p


@case("V0.4.4 review 重启后（默认 1500ms 轮询）：目录恢复后监视方式三处一致、保留修改时间的替换 6 秒内显示")
def t_restart_edges(app: PostilF6):
    bad, check = sub_checks()
    p = prepare_restart(app)
    app.fast_poll = False
    app.launch()
    page = next(iter(app.windows(1, timeout=20).values()))
    MAIN["label"] = page.evaluate("() => window.__postil.label")
    wait_for(lambda: (Postil.active(page) or {}).get("path", "").endswith("恢复.md"), timeout=10, what="会话恢复")

    def c15():
        # 15：从会话恢复时目录不在 → 轮询；在原路径重建目录和文件后，前端、后端、菜单都是系统监视
        wait_for(lambda: Postil.active(page)["watchMode"] == "poll", timeout=5, what="目录不在时轮询")
        Path(p).parent.mkdir(parents=True)
        Path(p).write_text("# 会话恢复\n\n目录回来了。\n", encoding="utf-8")
        wait_for(lambda: content_has(page, "目录回来了"), timeout=4, what="重建后载入正文")
        wait_for(lambda: Postil.active(page)["watchMode"] == "native", timeout=2.5, what="前端显示系统监视")
        assert watch_mode_of(app, page, "恢复.md") == "native"
        assert follow_text(page) == "跟随中", follow_text(page)
        assert "父目录监视" in menu_label(page)

    def c06():
        # 06：默认 1500ms 轮询，大小和修改时间都不变的替换 6 秒内显示
        share = write_text("同步替换.md", "# 同步替换\n\n内容 AAA\n", folder=POLL_DIR)
        old = time.time_ns() - 60 * 10**9
        os.utime(share, ns=(old, old))
        open_doc(app, page, share, "read")
        wait_for(lambda: Postil.active(page)["watchMode"] == "poll", timeout=4, what="进入轮询")
        try:
            time.sleep(2.0)
            tmp = Path(share).with_name(".同步替换.md.sync")
            # write_bytes：Windows 上 write_text 会把 \n 写成 \r\n，大小就变了
            tmp.write_bytes("# 同步替换\n\n内容 BBB\n".encode("utf-8"))
            os.utime(tmp, ns=(old, old))
            assert os.stat(tmp).st_size == os.stat(share).st_size and os.stat(tmp).st_mtime_ns == os.stat(share).st_mtime_ns
            t0 = time.perf_counter()
            os.replace(tmp, share)
            wait_for(lambda: content_has(page, "内容 BBB"), timeout=6, interval=0.05, what="元数据不变的替换")
            METRICS["06 保留修改时间的替换到显示（ms，默认 1500ms 轮询）"] = round((time.perf_counter() - t0) * 1000)
        finally:
            close_doc(page, share)

    check("15 目录恢复后的监视方式", c15)
    check("06 保留修改时间的替换", c06)
    close_doc(page, p)
    assert not bad, "\n".join(bad)
    return f"2/2 项；替换到显示 {METRICS.get('06 保留修改时间的替换到显示（ms，默认 1500ms 轮询）')} ms"


@case("全程无前端错误")
def t_no_errors(app: PostilF6):
    log = app.log_text()
    bad = [l for l in log.splitlines() if "[js-error]" in l and not any(k in l for k in EXPECTED_LOG)]
    assert not bad, "\n".join(bad[:10])


def main():
    global WORK, POLL_DIR
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default="")
    args = ap.parse_args()
    exe = Path(args.exe)
    if not exe.is_file():
        print(f"找不到可执行文件：{exe}", file=sys.stderr)
        sys.exit(2)
    WORK = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-f6-"))
    WORK.mkdir(parents=True, exist_ok=True)
    POLL_DIR = WORK / "netshare"
    POLL_DIR.mkdir(parents=True, exist_ok=True)
    app = PostilF6(exe, WORK / "data")
    print(f"测试：{exe}")
    print(f"目录：{WORK}")
    try:
        for fn in (
            t_atomic_and_latency,
            t_delete_recreate,
            t_rapid_writes,
            t_busy_lock_retry,
            t_anchor_scroll_read,
            t_modes_and_background,
            t_dirty_protection,
            t_pause_resume_and_manual,
            t_self_save_and_multiwindow,
            t_network_poll_fallback,
            t_integrations_on_reload,
            t_reload_edges,
            t_anchor_edges,
            t_watch_edges,
            # 第二阶段：退出后改名父目录、按发布版默认的轮询间隔重新启动
            t_restart_edges,
            t_no_errors,
        ):
            fn(app)
    finally:
        app.kill()
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    print(f"\n结果：{passed}/{len(RESULTS)} 通过")
    if METRICS:
        print("指标：", json.dumps(METRICS, ensure_ascii=False))
    (WORK / "result.json").write_text(json.dumps({"results": RESULTS, "metrics": METRICS}, ensure_ascii=False, indent=2), encoding="utf-8")
    if passed != len(RESULTS):
        sys.exit(1)
    if not args.work:
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()
