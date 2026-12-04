"""F3 源码编辑与分屏端到端测试：编辑器、保存（编码 / BOM / 换行原样保留）、保存前检查外部修改、
编码与换行转换、关闭前询问、崩溃恢复、分屏同步、查找替换、自动保存、只读文件、跨窗口、转到行、性能。

用法：
  python -X utf8 tests/e2e/test_f3.py [--exe host/target/release/postil.exe] [--work <临时目录>]

和 test_f1.py、test_f2.py 一样：不注入全局输入（页面内操作走 CDP），窗口不抢前台，进程按 PID 结束。
测试文档在 --work 目录下现生成，不进 tests/samples。验收项“GBK + CRLF 改一个字保存，git diff 只有这一处”
在 --work 里建一个临时 git 仓库核对（找不到 git 时只核对字节）。
"""
from __future__ import annotations

import argparse
import json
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
# 测试故意制造的错误（例如让备份目录建不出来）在日志里留下的记录：最后检查日志时不算前端错误
EXPECTED_LOG: list[str] = []
WORK = Path(tempfile.gettempdir())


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
                try:
                    if a and hasattr(a[0], "pages"):
                        for pg in a[0].pages():
                            pg.evaluate("() => { if (window.__postil?.merge()) window.__postil.mergeAct('cancel'); }")
                except Exception:  # noqa: BLE001
                    pass
        return run
    return deco


# ---------------------------------------------------------------------------
# 工具
def docs() -> Path:
    d = WORK / "docs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def write_bytes(name: str, data: bytes) -> str:
    p = docs() / name
    p.write_bytes(data)
    return str(p)


def write_text(name: str, text: str, enc: str = "utf-8") -> str:
    return write_bytes(name, text.encode(enc))


def put_utf8(path: str | Path, text: str) -> None:
    """精确写出 UTF-8 字节（不触发 Windows Path.write_text 把 \\n 改成 \\r\\n）"""
    Path(path).write_bytes(text.encode("utf-8"))


def get_utf8(path: str | Path) -> str:
    """按原始字节解码 UTF-8（保留 \\r\\n 与 \\n 差异）"""
    return Path(path).read_bytes().decode("utf-8")


def main_page(app: Postil):
    """主窗口（测试开始时的那个）"""
    for label, p in app.windows().items():
        if label == MAIN["label"]:
            return p
    raise RuntimeError("找不到主窗口")


MAIN = {"label": None}


def ev(page, expr: str, arg=None):
    """在当前标签的视图上求值：v = DocView，ed = 编辑器，a = 参数"""
    return page.evaluate(f"(a) => {{ const v = window.__postil.mgr.active().view; const ed = v.editor; return {expr}; }}", arg)


def wait_editor(page):
    return wait_for(lambda: page.evaluate("() => window.__postil.editor()"), what="源码编辑器")


def open_doc(app: Postil, page, path: str, mode: str | None = None):
    app.send(path)
    a = Postil.wait_loaded(page, Path(path).name)
    if mode:
        page.evaluate("(m) => window.__postil.setMode(m)", mode)
        if mode != "read":
            wait_editor(page)
    return a


def put(page, line: int, col: int = 0):
    """光标放到第 line 行第 col 列（从 0 开始），编辑器拿到焦点"""
    ev(page, "ed.setCursor(a[0], a[1], { scroll: 'nearest', focus: true })", [line, col])


def select(page, line: int, col: int, n: int):
    """选中第 line 行从 col 开始的 n 个字符"""
    ev(page, "(() => { const p = ed.doc.line(a[0] + 1).from + a[1]; ed.view.dispatch({ selection: { anchor: p, head: p + a[2] } }); ed.focus(); })()", [line, col, n])


def text(page) -> str:
    return ev(page, "ed ? ed.text() : v.text()")


def undo_all(page, n=5):
    """撤销到没有修改为止"""
    for _ in range(n):
        if not dirty(page):
            return
        ev(page, "ed.focus()")
        page.keyboard.press("Control+z")
        time.sleep(0.15)
    assert not dirty(page), "撤销后仍有修改"


def dirty(page) -> bool:
    return bool(Postil.active(page)["dirty"])


def dialog(page, title: str | None = None, timeout=8.0):
    return wait_for(lambda: (lambda d: d if d and (title is None or title in d["title"]) else None)(page.evaluate("() => window.__postil.dialog()")),
                    timeout=timeout, what=f"对话框{title or ''}")


def answer(page, bid: str, value=None):
    assert page.evaluate("([i, v]) => window.__postil.answer(i, v)", [bid, value]), "没有对话框可回答"


def no_dialog(page, wait=0.4):
    time.sleep(wait)
    d = page.evaluate("() => window.__postil.dialog()")
    m = page.evaluate("() => window.__postil.merge()")
    assert d is None and m is None, (d, m)


def merge_dlg(page, timeout=8.0):
    return wait_for(lambda: page.evaluate("() => window.__postil.merge()"), timeout=timeout, what="冲突合并对话框")


def merge_act(page, cmd: str, arg=None):
    assert page.evaluate("([c, a]) => window.__postil.mergeAct(c, a)", [cmd, arg]), f"mergeAct({cmd}) 失败"


def wait_no_merge(page, timeout=8.0):
    wait_for(lambda: page.evaluate("() => window.__postil.merge() === null"), timeout=timeout, what="关闭冲突合并对话框")


def save_key(page):
    page.keyboard.press("Control+s")


def wait_clean(page, timeout=8.0):
    wait_for(lambda: not dirty(page), timeout=timeout, what="保存完成")


def close_doc(page, path: str):
    """丢弃修改并关闭（测试收尾用，不询问）"""
    page.evaluate("""(p) => { const m = window.__postil.mgr; const t = m.byPath(p);
      if (t) { if (t.view) t.view.discard(); return m.close(t.id, { record: false, ask: false }); } }""", path)


def close_window(page):
    """发出关窗命令后立即返回（窗口有未保存的修改时由页面询问）"""
    page.evaluate("() => { setTimeout(() => window.__TAURI__.core.invoke('close_window', { merged: false }), 0); }")


def backups() -> list[str]:
    d = DATA / "backups"
    return sorted(p.name for p in d.glob("*.json")) if d.exists() else []


class Held:
    """另一个程序开着文件：能读能写，但不共享删除权限（Python 的 open 就是这种共享方式），Postil 暂时替换不了它"""

    def __init__(self, path: str):
        self.path = path

    def __enter__(self):
        self.f = open(self.path, "r+b")  # noqa: SIM115
        return self.f

    def __exit__(self, *_):
        self.f.close()


def tmp_files(path: str) -> list[Path]:
    """Postil 保存时写在同一文件夹里的临时文件（.名字.postil-*.tmp）"""
    p = Path(path)
    return list(p.parent.glob(f".{p.name}.postil-*.tmp"))


def wait_tmp(path: str):
    """等 Postil 写出临时文件、进入等待替换（替换重试一共约 450ms，要在这期间动手）"""
    return wait_for(lambda: tmp_files(path), timeout=6, interval=0.005, what="Postil 写出临时文件、等待替换")


def edit_now(page, s: str, at: int = 0):
    """直接在编辑器里插入文字（与输入一样触发未保存、备份、自动保存），不依赖焦点在哪"""
    ev(page, "ed.view.dispatch({ changes: { from: a[1], insert: a[0] }, userEvent: 'input.type' })", [s, at])


DATA = Path(tempfile.gettempdir())


# ---------------------------------------------------------------------------
MD_EDIT = """# 编辑器标题

普通段落，带 **加粗** 和 `行内代码`。

```python
def hello(name):
    print('hi', name)
```

```json
{"key": [1, 2, 3]}
```

一段很长很长的文字""" + "，用来看自动换行" * 40 + "。\n"


@case("编辑器：CodeMirror 6，Markdown 与代码块按语言高亮、行号、括号匹配、撤销重做、自动换行开关并记住、中文输入法")
def t_editor(app: Postil):
    p = write_text("edit.md", MD_EDIT)
    app.launch(p)
    page = next(iter(app.windows(1).values()))
    MAIN["label"] = page.evaluate("() => window.__postil.label")
    Postil.wait_loaded(page, "edit.md")
    t0 = time.perf_counter()
    page.keyboard.press("Control+e")
    ed = wait_editor(page)
    METRICS["第一次切到源码到编辑器就绪（ms）"] = round((time.perf_counter() - t0) * 1000)
    assert Postil.active(page)["mode"] == "source" and ed["lines"] == MD_EDIT.count("\n") + 1, ed
    assert ed["text"] == MD_EDIT and not ed["dirty"] and not ed["readOnly"] and ed["wrap"], ed
    # Ctrl+E 切到源码后直接打字就进编辑器（首次加载编辑器、再次切换各一次）
    for i in range(2):
        wait_for(lambda: page.evaluate("() => window.__postil.editor().focus"), what=f"切到源码后编辑器拿到焦点（第 {i + 1} 次）")
        page.keyboard.type("KEY")
        wait_for(lambda: text(page).startswith("KEY"), what="直接打字进编辑器")
        undo_all(page)
        page.keyboard.press("Control+e")
        wait_for(lambda: Postil.active(page)["mode"] == "read", what="回到阅读")
        if i == 0:
            page.evaluate("() => document.activeElement && document.activeElement.blur()")
            page.keyboard.press("Control+e")
            wait_for(lambda: Postil.active(page)["mode"] == "source", what="再次切到源码")
    page.keyboard.press("Control+e")
    wait_for(lambda: Postil.active(page)["mode"] == "source", what="切到源码")
    # Markdown 高亮：标题加粗；代码块按语言高亮（Python 的 def、JSON 的属性名各自成段）
    wait_for(lambda: page.evaluate("""() => { const s = [...document.querySelectorAll('.doc.active .cm-line span')].find((x) => x.textContent.includes('编辑器标题'));
      return s && Number(getComputedStyle(s).fontWeight) >= 700; }"""), what="标题高亮")
    wait_for(lambda: page.evaluate("""() => { const sp = [...document.querySelectorAll('.doc.active .cm-line span')];
      const def = sp.find((x) => x.textContent === 'def'), key = sp.find((x) => x.textContent === '"key"');
      return !!def && !!key && getComputedStyle(def).color !== getComputedStyle(def.closest('.cm-line')).color; }"""), what="代码块按语言高亮")
    # 行号
    assert page.evaluate("() => [...document.querySelectorAll('.doc.active .cm-lineNumbers .cm-gutterElement')].some((g) => g.textContent === '5')")
    # 括号匹配：光标在 hello( 之后
    put(page, 5, 10)
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .cm-matchingBracket').length") == 2, what="括号匹配")
    # 输入、撤销、重做；标签和标题标出未保存
    put(page, 2, 4)
    page.keyboard.type("ABC")
    wait_for(lambda: dirty(page), what="未保存")
    assert "普通段落ABC" in text(page)
    assert page.evaluate("() => document.querySelector('.tab.active').classList.contains('dirty')")
    assert page.title().startswith("● "), page.title()
    page.keyboard.press("Control+z")
    wait_for(lambda: text(page) == MD_EDIT and not dirty(page), what="撤销")
    assert not page.evaluate("() => document.querySelector('.tab.active').classList.contains('dirty')")
    page.keyboard.press("Control+y")
    wait_for(lambda: "普通段落ABC" in text(page), what="重做")
    page.keyboard.press("Control+z")
    wait_for(lambda: not dirty(page), what="再撤销")
    # 中文输入法：组字过程中的拼音不进文档，上屏的汉字进文档
    put(page, 2, 0)
    cdp = page.context.new_cdp_session(page)
    ime = True
    try:
        cdp.send("Input.imeSetComposition", {"text": "zhong", "selectionStart": 5, "selectionEnd": 5})
        cdp.send("Input.imeSetComposition", {"text": "中", "selectionStart": 1, "selectionEnd": 1})
    except Exception:  # noqa: BLE001
        ime = False
    cdp.send("Input.insertText", {"text": "中文"})
    wait_for(lambda: text(page).split("\n")[2].startswith("中文普通段落"), what="输入法上屏")
    assert "zhong" not in text(page)
    cdp.detach()
    undo_all(page)
    # 自动换行：菜单开关，设置写进 settings.json，所有窗口生效
    assert page.evaluate("() => document.querySelector('.doc.active .cm-content').classList.contains('cm-lineWrapping')")
    page.evaluate("() => window.__postil.run('wordWrap')")
    wait_for(lambda: not page.evaluate("() => document.querySelector('.doc.active .cm-content').classList.contains('cm-lineWrapping')"), what="关闭自动换行")
    assert (app.read_json("settings.json") or {}).get("editor", {}).get("wordWrap") is False
    page.evaluate("() => window.__postil.run('wordWrap')")
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .cm-content').classList.contains('cm-lineWrapping')"), what="打开自动换行")
    assert app.read_json("settings.json")["editor"]["wordWrap"] is True
    # Ctrl+B 在源码光标处插入粗体标记，侧栏状态保持不变。
    side = page.evaluate("() => document.getElementById('sidebar').hidden")
    put(page, 0, 0)
    page.keyboard.press("Control+b")
    assert page.evaluate("() => document.getElementById('sidebar').hidden") == side
    assert text(page) == "****" + MD_EDIT
    page.keyboard.press("Control+z")
    assert text(page) == MD_EDIT
    # Ctrl+E 回到阅读
    page.keyboard.press("Control+e")
    wait_for(lambda: Postil.active(page)["mode"] == "read", what="回到阅读")
    return f"编辑器就绪 {METRICS['第一次切到源码到编辑器就绪（ms）']}ms" + ("" if ime else "（这个 WebView2 不支持模拟组字，只核对了上屏）")


# 短的 GBK 文本编码识别不可靠，测试文本都带一段足够长的中文
ZH = "这是一段用来识别编码的中文文字，内容足够长，自动识别编码时才可靠，不会被认成别的编码。"
GBK_TEXT = "# 采购清单\r\n\r\n" + ZH + "\r\n\r\n| 名称 | 数量 |\r\n|---|---|\r\n| 螺丝 | 100 |\r\n\r\n备注：行尾有空格  \r\n\t缩进用制表符\r\n最后一行没有换行"


def git(repo: Path, *args: str) -> str:
    p = subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false", *args], cwd=repo, capture_output=True)
    if p.returncode:
        raise RuntimeError(p.stderr.decode("utf-8", "replace"))
    return p.stdout.decode("utf-8", "replace")


@case("验收：GBK + CRLF 文件改一个字保存，git diff 只显示这一处；其余字节（行尾空格、制表符、末尾无换行）原样")
def t_gbk_crlf(app: Postil):
    page = main_page(app)
    # git 的对象文件是只读的，上次的仓库可能删不掉：每次新建一个
    repo = Path(tempfile.mkdtemp(dir=WORK, prefix="repo-"))
    f = repo / "清单.md"
    raw = GBK_TEXT.encode("gbk")
    f.write_bytes(raw)
    has_git = shutil.which("git") is not None
    if has_git:
        # 只用暂存区做基准（git diff 比较工作区和暂存区），不提交
        git(repo, "init", "-q")
        git(repo, "add", "-A")
    a = open_doc(app, page, str(f), "source")
    assert a["encoding"] == "GBK" and a["eol"] == "CRLF", a
    # 把“螺丝”改成“螺母”
    select(page, 6, 3, 1)
    page.keyboard.type("母")
    wait_for(lambda: dirty(page), what="未保存")
    save_key(page)
    wait_clean(page)
    want = GBK_TEXT.replace("螺丝", "螺母").encode("gbk")
    got = f.read_bytes()
    assert got == want, (got, want)
    assert Postil.active(page)["encoding"] == "GBK" and Postil.active(page)["eol"] == "CRLF"
    note = "字节逐一相同"
    if has_git:
        ns = git(repo, "diff", "--numstat").strip()
        assert ns.startswith("1\t1\t"), ns
        diff = git(repo, "-c", "core.quotepath=false", "diff", "-U0", "--no-color").splitlines()
        changed = [l for l in diff if l[:1] in "+-" and not l.startswith(("+++", "---"))]
        assert len(changed) == 2, diff
        note = f"git diff --numstat：{ns.split(chr(9))[0]} 增 {ns.split(chr(9))[1]} 删，" + note
    close_doc(page, str(f))
    return note


@case("换行与编码保留：混合换行 + UTF-8 BOM、UTF-16 LE、只有 CR 的旧 Mac 换行；新输入的行用文件主要的换行符")
def t_keep_format(app: Postil):
    page = main_page(app)
    # 混合换行：3 个 CRLF、1 个 LF；在 b 后面回车输入 x
    raw = "﻿a\r\nb\nc\r\nd\r\n"
    p = write_bytes("mixed.md", raw.encode("utf-8"))
    a = open_doc(app, page, p, "source")
    assert a["eol"] == "Mixed" and a["bom"], a
    put(page, 1, 1)
    page.keyboard.press("Enter")
    page.keyboard.type("x")
    save_key(page)
    wait_clean(page)
    got = Path(p).read_bytes()
    assert got == "﻿a\r\nb\r\nx\nc\r\nd\r\n".encode("utf-8"), got
    close_doc(page, p)
    # UTF-16 LE + BOM
    raw = "第一行\r\n第二行\r\n"
    p = write_bytes("utf16.md", b"\xff\xfe" + raw.encode("utf-16-le"))
    a = open_doc(app, page, p, "source")
    assert a["encoding"] == "UTF-16 LE" and a["bom"], a
    select(page, 1, 1, 1)
    page.keyboard.type("2")
    save_key(page)
    wait_clean(page)
    got = Path(p).read_bytes()
    assert got == b"\xff\xfe" + "第一行\r\n第2行\r\n".encode("utf-16-le"), got
    close_doc(page, p)
    # 只有 CR 的换行
    p = write_bytes("cr.txt", b"one\rtwo\rthree\r")
    a = open_doc(app, page, p, "source")
    assert a["eol"] == "CR", a
    put(page, 1, 3)
    page.keyboard.type("!")
    save_key(page)
    wait_clean(page)
    assert Path(p).read_bytes() == b"one\rtwo!\rthree\r", Path(p).read_bytes()
    close_doc(page, p)
    # Shift_JIS 一字多码：ED 40 和 FA 5C 都是“纊”。只在下一行 A 后面加 B，磁盘上只多一个字节 42
    raw = b"\xED\x40\xFA\x5C\r\nA\r\n"
    p = write_bytes("sjis.md", raw)
    open_doc(app, page, p, "source")
    page.evaluate("() => window.__postil.redecode('Shift_JIS')")
    wait_for(lambda: Postil.active(page)["encoding"] == "Shift_JIS" and text(page) == "纊纊\nA\n", what="按 Shift_JIS 重新解码")
    assert not Postil.active(page)["lossy"]
    put(page, 1, 1)
    page.keyboard.type("B")
    save_key(page)
    wait_clean(page)
    assert Path(p).read_bytes() == b"\xED\x40\xFA\x5C\r\nAB\r\n", Path(p).read_bytes()
    close_doc(page, p)


@case("保存前检查外部修改：冲突进入三方合并（取消不写、全部用我的、另存为两份都保留）；文件被删除时可以重新创建")
def t_conflict(app: Postil):
    page = main_page(app)
    p = write_text("conflict.md", "# 冲突\n\n原文。\n")
    open_doc(app, page, p, "source")
    put(page, 2, 3)
    page.keyboard.type("用户的修改")
    wait_for(lambda: dirty(page), what="未保存")
    # AI 工具改了同一行
    Path(p).write_text("# 冲突\n\nAI 改过的原文。\n", encoding="utf-8")
    save_key(page)
    m = merge_dlg(page)
    assert m["hasBase"] and m["conflictCount"] == 1 and not m["canFinish"], m
    # 取消不写：磁盘和本地编辑均保留
    page.click(".merge-dlg [data-act='cancel']")
    wait_no_merge(page)
    time.sleep(0.25)
    assert Path(p).read_text(encoding="utf-8") == "# 冲突\n\nAI 改过的原文。\n"
    assert dirty(page) and "原文。用户的修改" in text(page)
    # 另存为：用户的版本存成另一个文件，磁盘上的版本不动，标签换成新文件
    other = str(docs() / "conflict-我的版本.md")
    page.evaluate("(p) => window.__postil.save({ as: true, path: p })", other)
    wait_clean(page)
    assert Path(other).read_text(encoding="utf-8") == "# 冲突\n\n原文。用户的修改\n"
    assert Path(p).read_text(encoding="utf-8") == "# 冲突\n\nAI 改过的原文。\n"
    a = Postil.active(page)
    assert a["path"] == other and page.evaluate("() => document.querySelector('.tab.active .tab-title').textContent") == "conflict-我的版本.md", a
    close_doc(page, other)
    # 全部用我的并完成
    open_doc(app, page, p, "source")
    put(page, 2, 0)
    page.keyboard.type("再改")
    Path(p).write_text("又被改了\n", encoding="utf-8")
    save_key(page)
    m = merge_dlg(page)
    assert m["conflictCount"] == 1 and not m["canFinish"], m
    page.click(".merge-dlg [data-act='all-ours']")
    wait_for(lambda: page.evaluate("() => window.__postil.merge()?.canFinish"), what="冲突已全部选择")
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert Path(p).read_text(encoding="utf-8") == "# 冲突\n\n再改AI 改过的原文。\n"
    # 磁盘上的新版本成为基准：再改再存不再提示
    page.keyboard.type("!")
    save_key(page)
    wait_clean(page)
    no_dialog(page)
    # 文件被删除
    page.keyboard.type("?")
    Path(p).unlink()
    save_key(page)
    d = dialog(page, "文件已被删除或移走")
    assert d["buttons"] == ["overwrite", "saveas", "cancel"], d
    answer(page, "overwrite")
    wait_clean(page)
    assert Path(p).read_text(encoding="utf-8") == "# 冲突\n\n再改!?AI 改过的原文。\n"
    close_doc(page, p)
    # 等待替换期间被别的程序写入：Postil 已写出临时文件、文件被占用替换不了，这时对方写入再释放。
    # 不覆盖：手动保存出冲突合并对话框，自动保存暂停，磁盘是对方的版本，编辑器里是自己的
    for auto in (False, True):
        q = write_text(f"hold-{'auto' if auto else 'manual'}.md", "BASE\n")
        open_doc(app, page, q, "source")
        if auto:
            page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay', autoSaveDelay: 300 } })")
        with Held(q) as f:
            edit_now(page, "LOCAL_")
            if not auto:
                page.evaluate("() => { window.__postil.mgr.active().view.save(); }")
            wait_tmp(q)
            f.seek(0)
            f.truncate()
            f.write(b"EXTERNAL\n")
            f.flush()
        if auto:
            wait_for(lambda: ev(page, "v.autoPaused"), what="自动保存暂停")
            page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'off', autoSaveDelay: 1000 } })")
            no_dialog(page)
        else:
            merge_dlg(page)
            page.click(".merge-dlg [data-act='cancel']")
            wait_no_merge(page)
        assert Path(q).read_bytes() == b"EXTERNAL\n", (auto, Path(q).read_bytes())
        assert text(page) == "LOCAL_BASE\n" and dirty(page), text(page)
        wait_for(lambda: not tmp_files(q), what="删掉临时文件")
        close_doc(page, q)


@case("F3-07 三方自动合并：改在不同处自动合并、折叠未改动上下文、保留 GBK/CRLF 与混合换行、合并后可撤销")
def t_merge_auto(app: Postil):
    page = main_page(app)
    # 1. 长文档（含可折叠的大段未改动上下文）：我改顶部、AI 改底部 → 无冲突自动合并
    mid_lines = [f"第 {i:02d} 段保持不变的上下文内容。" for i in range(1, 22)]
    base = "\n".join(["# 自动合并测试", "", "开头段落：原文。", ""] + mid_lines + ["", "结尾段落：原文。"]) + "\n"
    p = write_text("merge-auto.md", base)
    open_doc(app, page, p, "split")
    select(page, 2, 5, 2)
    page.keyboard.type("我的修改")
    wait_for(lambda: dirty(page), what="进入未保存")
    disk_v2 = base.replace("结尾段落：原文。", "结尾段落：AI 补充的结论。")
    put_utf8(p, disk_v2)
    save_key(page)
    m = merge_dlg(page)
    assert m["hasBase"] and m["conflictCount"] == 0 and m["canFinish"], m
    assert m["stats"]["autoOurs"] == 1 and m["stats"]["autoTheirs"] == 1, m["stats"]
    # 三栏列头（左我的修改、中合并结果、右磁盘上的版本）和折叠条都正常显示
    cols = page.evaluate("() => [...document.querySelectorAll('.merge-dlg .mg-col-head')].map((x) => x.textContent)")
    assert len(cols) == 3 and "我的修改" in cols[0] and "合并结果" in cols[1] and "磁盘上的版本" in cols[2], cols
    fold_count = page.evaluate("() => document.querySelectorAll('.merge-dlg .mg-fold-btn').length")
    assert fold_count >= 1, "长段未改动上下文应折叠"
    page.click(".merge-dlg .mg-fold-btn")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.merge-dlg .mg-fold-btn').length") == fold_count - 1, what="展开折叠上下文")
    want = base.replace("开头段落：原文。", "开头段落：我的修改。").replace("结尾段落：原文。", "结尾段落：AI 补充的结论。")
    assert m["mergedText"] == want, (m["mergedText"], want)
    # 一键完成并保存
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert get_utf8(p) == want
    assert text(page) == want
    assert Postil.active(page)["externalState"] is None
    wait_for(lambda: page.evaluate("() => document.querySelector('.doc.active .content').textContent.includes('AI 补充的结论')"), what="预览同步更新")
    # 合并后支持 Ctrl+Z 撤销回合并前的本地版本
    ev(page, "ed.focus()")
    page.keyboard.press("Control+z")
    wait_for(lambda: dirty(page) and "结尾段落：原文。" in text(page) and "开头段落：我的修改。" in text(page), what="撤销合并")
    close_doc(page, p)

    # 1b. 原文件统一 LF，外部工具按统一 CRLF 重写并改底部 → 自动对齐为统一 CRLF，不产生混合换行
    u_base = "首行\n中行\n尾行\n"
    u = write_text("merge-eol-align.md", u_base)
    open_doc(app, page, u, "source")
    put(page, 0, 2)
    page.keyboard.type("1")
    put_utf8(u, "首行\r\n中行\r\n尾行2\r\n")
    save_key(page)
    m = merge_dlg(page)
    assert m["conflictCount"] == 0 and m["canFinish"] and m["mergedText"] == "首行1\r\n中行\r\n尾行2\r\n", m
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert get_utf8(u) == "首行1\r\n中行\r\n尾行2\r\n"
    assert Postil.active(page)["eol"] == "CRLF"
    close_doc(page, u)

    # 2. GBK + CRLF 编码与换行原样保留
    gbk_base = "# 合并编码\r\n\r\n" + ZH + "\r\n\r\n第一项：甲\r\n第二项：乙\r\n第三项：丙\r\n"
    g = write_bytes("merge-gbk.md", gbk_base.encode("gbk"))
    open_doc(app, page, g, "source")
    assert Postil.active(page)["encoding"] == "GBK" and Postil.active(page)["eol"] == "CRLF"
    select(page, 4, 4, 1)
    page.keyboard.type("甲一")
    Path(g).write_bytes(gbk_base.replace("第三项：丙", "第三项：丙二").encode("gbk"))
    save_key(page)
    m = merge_dlg(page)
    assert m["conflictCount"] == 0 and m["canFinish"] and m["diskEncoding"] in ("GBK", "GB18030"), m
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    want_gbk = gbk_base.replace("第一项：甲", "第一项：甲一").replace("第三项：丙", "第三项：丙二").encode("gbk")
    assert Path(g).read_bytes() == want_gbk, Path(g).read_bytes()
    assert Postil.active(page)["encoding"] == "GBK" and Postil.active(page)["eol"] == "CRLF"
    close_doc(page, g)

    # 3. UTF-8 BOM + 混合换行原样保留
    mix_base = "a\r\nb\nc\r\nd\r\ne\n"
    mx = write_bytes("merge-mixed.md", b"\xef\xbb\xbf" + mix_base.encode("utf-8"))
    open_doc(app, page, mx, "source")
    assert Postil.active(page)["bom"] and Postil.active(page)["eol"] == "Mixed"
    put(page, 0, 1)
    page.keyboard.type("1")
    Path(mx).write_bytes(b"\xef\xbb\xbf" + mix_base.replace("e\n", "e2\n").encode("utf-8"))
    save_key(page)
    m = merge_dlg(page)
    assert m["conflictCount"] == 0 and m["canFinish"], m
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert Path(mx).read_bytes() == b"\xef\xbb\xbf" + b"a1\r\nb\nc\r\nd\r\ne2\n"
    close_doc(page, mx)


@case("F3-07 逐处解决冲突：用我的 / 用磁盘的 / 两者都保留（含换序）/ 手动编辑，未全选前禁用完成，支持冲突导航")
def t_merge_conflicts(app: Postil):
    page = main_page(app)
    base = "\n".join([
        "# 多冲突测试",
        "",
        "自动段一：原稿",
        "",
        "冲突一：原稿",
        "",
        "冲突二：原稿",
        "",
        "冲突三：原稿",
        "",
        "冲突四：停机 30 分钟，周六凌晨",
        "",
        "自动段二：原稿",
    ]) + "\n"
    ours = (base
            .replace("自动段一：原稿", "自动段一：我的新增")
            .replace("冲突一：原稿", "冲突一：用我的版本")
            .replace("冲突二：原稿", "冲突二：我的改法")
            .replace("冲突三：原稿", "冲突三：我的条目")
            .replace("冲突四：停机 30 分钟，周六凌晨", "冲突四：停机 30 分钟，周六凌晨两点"))
    theirs = (base
              .replace("冲突一：原稿", "冲突一：AI 改法")
              .replace("冲突二：原稿", "冲突二：用磁盘版本")
              .replace("冲突三：原稿", "冲突三：AI 条目")
              .replace("冲突四：停机 30 分钟，周六凌晨", "冲突四：停机 25 分钟，周六凌晨")
              .replace("自动段二：原稿", "自动段二：AI 补充"))

    p = write_text("merge-multi.md", base)
    open_doc(app, page, p, "source")
    ev(page, "ed.replaceText(a)", ours)
    wait_for(lambda: dirty(page), what="未保存")
    Path(p).write_bytes(theirs.encode("utf-8"))
    save_key(page)

    m = merge_dlg(page)
    assert m["conflictCount"] == 4 and m["resolvedCount"] == 0 and not m["canFinish"], m
    assert m["stats"]["autoOurs"] == 1 and m["stats"]["autoTheirs"] == 1, m["stats"]
    assert page.evaluate("() => document.querySelector('.merge-dlg [data-act=\"finish\"]').disabled")

    # 导航：下一处 / 上一处 + Alt+ArrowDown
    assert page.evaluate("() => document.querySelector('.merge-dlg .mg-nav-pos').textContent") == "1 / 4"
    page.click(".merge-dlg [data-nav='next']")
    wait_for(lambda: page.evaluate("() => window.__postil.merge().activeConflict") == 1, what="下一处冲突")
    page.keyboard.press("Alt+ArrowDown")
    wait_for(lambda: page.evaluate("() => window.__postil.merge().activeConflict") == 2, what="Alt+↓ 下一处冲突")
    page.click(".merge-dlg [data-nav='prev']")
    wait_for(lambda: page.evaluate("() => window.__postil.merge().activeConflict") == 1, what="上一处冲突")

    # 逐处选择：冲突 1 用我的、冲突 2 用磁盘的、冲突 3 两者都保留并换序、冲突 4 手动编辑融合
    page.click(".merge-dlg [data-conflict-index='0'] [data-pick='ours']")
    page.click(".merge-dlg [data-conflict-index='1'] [data-pick='theirs']")
    page.click(".merge-dlg [data-conflict-index='2'] [data-pick='both']")
    # 切换“两者都保留”的顺序：磁盘在前
    page.click(".merge-dlg [data-conflict-index='2'] [data-act='swap']")
    # 还没选第 4 处，完成按钮仍禁用
    assert not page.evaluate("() => window.__postil.merge().canFinish")
    assert page.evaluate("() => document.querySelector('.merge-dlg [data-act=\"finish\"]').disabled")

    # 第 4 处手动编辑
    page.click(".merge-dlg [data-conflict-index='3'] [data-pick='custom']")
    page.fill(".merge-dlg [data-conflict-index='3'] .mg-custom-input", "冲突四：停机 25 分钟，周六凌晨两点")
    wait_for(lambda: page.evaluate("() => window.__postil.merge().canFinish"), what="4 处冲突全部解决")
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)

    want = "\n".join([
        "# 多冲突测试",
        "",
        "自动段一：我的新增",
        "",
        "冲突一：用我的版本",
        "",
        "冲突二：用磁盘版本",
        "",
        "冲突三：AI 条目",
        "冲突三：我的条目",
        "",
        "冲突四：停机 25 分钟，周六凌晨两点",
        "",
        "自动段二：AI 补充",
    ]) + "\n"
    assert get_utf8(p) == want, get_utf8(p)
    assert text(page) == want
    close_doc(page, p)


@case("F3-07 批量选择、合并期间磁盘再次变动保护、提示条入口、关闭标签合并、崩溃恢复后三方/二方合并")
def t_merge_edges(app: Postil):
    page = main_page(app)

    # 1. 顶部非阻塞提示条入口（对比并合并…）+ 批量全部用磁盘的 / 重置 + 合并期间磁盘再变自动拦截重比对
    base = "# 边界\n\n顶部原文\n\n中间冲突\n\n底部原文\n"
    p = write_text("merge-edge.md", base)
    open_doc(app, page, p, "source")
    ev(page, "ed.replaceText(a)", base.replace("顶部原文", "顶部我的").replace("中间冲突", "中间我的"))
    wait_for(lambda: dirty(page), what="未保存")
    # 外部修改触发提示条
    put_utf8(p, base.replace("中间冲突", "中间AI一").replace("底部原文", "底部AI"))
    wait_for(lambda: Postil.active(page)["externalState"] == "modified", timeout=4, what="外部已修改状态")
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="冲突提示条")
    page.click(".doc.active .doc-banner [data-act='save']")
    m = merge_dlg(page)
    assert m["conflictCount"] == 1 and m["stats"]["autoOurs"] == 1 and m["stats"]["autoTheirs"] == 1, m

    # 批量“全部用磁盘的”保留无冲突自动合并；点重置回到未选择
    page.click(".merge-dlg [data-act='all-theirs']")
    m2 = wait_for(lambda: (lambda x: x if x and x["canFinish"] else None)(page.evaluate("() => window.__postil.merge()")), what="全部用磁盘的")
    assert "顶部我的" in m2["mergedText"] and "中间AI一" in m2["mergedText"] and "底部AI" in m2["mergedText"], m2["mergedText"]
    page.click(".merge-dlg [data-act='reset']")
    wait_for(lambda: not page.evaluate("() => window.__postil.merge().canFinish"), what="重置选择")

    # 合并对话框开着期间，AI 再次修改磁盘文件：顶部即时提醒“刷新比对”；不刷新直接点完成也绝不覆盖最新磁盘，而是自动重比对
    put_utf8(p, base.replace("中间冲突", "中间AI二").replace("底部原文", "底部AI"))
    wait_for(lambda: page.evaluate("() => window.__postil.merge()?.diskChangedNotice"), timeout=4, what="合并期间磁盘再变提醒")
    # 直接选“全部用我的”并点完成 → expect=旧diskHash 拦下写入并自动刷新到“中间AI二”
    page.click(".merge-dlg [data-act='all-ours']")
    page.click(".merge-dlg [data-act='finish']")
    m3 = wait_for(
        lambda: (lambda x: x if x and any("中间AI二" in h["theirsLines"] for h in x["hunks"]) else None)(page.evaluate("() => window.__postil.merge()")),
        timeout=5,
        what="自动重比对最新磁盘版本",
    )
    assert "中间AI二" in get_utf8(p), "不应覆盖合并期间的新磁盘写入"
    assert not m3["canFinish"]
    page.click(".merge-dlg [data-act='all-theirs']")
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert get_utf8(p) == base.replace("顶部原文", "顶部我的").replace("中间冲突", "中间AI二").replace("底部原文", "底部AI")
    close_doc(page, p)

    # 2. 关闭未保存标签 → 选保存 → 遇到外部修改进入合并 → 完成后标签自动关闭
    c_base = "L1\nL2\nL3\n"
    cp = write_text("merge-close.md", c_base)
    open_doc(app, page, cp, "source")
    put(page, 0, 2)
    page.keyboard.type("_mine")
    put_utf8(cp, "L1\nL2\nL3_ai\n")
    page.keyboard.press("Control+w")
    dialog(page, "保存修改吗")
    answer(page, "save")
    m = merge_dlg(page)
    assert m["conflictCount"] == 0 and m["canFinish"], m
    page.click(".merge-dlg [data-act='finish']")
    wait_for(lambda: page.evaluate("(p) => !window.__postil.mgr.byPath(p)", cp), what="合并保存后关闭标签")
    assert get_utf8(cp) == "L1_mine\nL2\nL3_ai\n"

    # 3. 崩溃恢复后磁盘在停机期间被 AI 修改：新备份携带 baseRaw → 仍可三方自动合并；旧备份无 baseRaw → 安全回退二方对比
    cr_base = "第一行\n第二行\n第三行\n"
    cr = write_text("merge-crash.md", cr_base)
    open_doc(app, page, cr, "source")
    tid = Postil.active(page)["id"]
    put(page, 0, 3)
    page.keyboard.type("（崩溃前修改）")
    ev(page, "v.writeBackup()")
    wait_for(lambda: f"{tid}.json" in backups(), what="写带基准的备份")
    # 同步再写一个无 baseRaw 的旧格式备份用来测二方回退
    leg = write_text("merge-legacy.md", "A\nB\nC\n")
    time.sleep(0.5)
    app.kill()
    put_utf8(cr, "第一行\n第二行\n第三行（停机期间AI改）\n")
    put_utf8(leg, "A\nB\nC_AI\n")
    (DATA / "backups" / "legacyBk.json").write_text(
        json.dumps({"id": "legacyBk", "path": leg, "text": "A_MINE\nB\nC\n", "base": "0-0000000000000000", "at": int(time.time() * 1000)}, ensure_ascii=False),
        encoding="utf-8",
    )
    app.launch()
    page = main_page_after_restart(app)
    wait_for(lambda: page.evaluate("(p) => !!window.__postil.mgr.byPath(p)", cr), what="恢复崩溃标签")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", cr)
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="崩溃恢复提示")
    page.click(".doc.active .doc-banner [data-act='restore']")
    wait_for(lambda: dirty(page) and "崩溃前修改" in text(page), what="恢复崩溃修改")
    save_key(page)
    m = merge_dlg(page)
    assert m["hasBase"] and m["conflictCount"] == 0 and m["canFinish"], m
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert get_utf8(cr) == "第一行（崩溃前修改）\n第二行\n第三行（停机期间AI改）\n"
    close_doc(page, cr)

    # 旧格式无 baseRaw 备份：回退二方对比（hasBase = False），不悄悄丢弃 AI 修改
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", leg)
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="旧备份恢复提示")
    page.click(".doc.active .doc-banner [data-act='restore']")
    wait_for(lambda: dirty(page) and "A_MINE" in text(page), what="恢复旧备份")
    save_key(page)
    m = merge_dlg(page)
    assert not m["hasBase"] and m["conflictCount"] == 2 and not m["canFinish"], m
    page.click(".merge-dlg [data-conflict-index='0'] [data-pick='ours']")
    page.click(".merge-dlg [data-conflict-index='1'] [data-pick='theirs']")
    wait_for(lambda: page.evaluate("() => window.__postil.merge().canFinish"), what="二方差异已选完")
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert get_utf8(leg) == "A_MINE\nB\nC_AI\n"
    close_doc(page, leg)


@case("V0.6.0 review 01–03：合并写盘时保留新输入、仅创建缺失文件、磁盘 BOM 优先")
def t_merge_save_review(app: Postil):
    page = main_page(app)

    def start(name):
        path = write_text(name, "A\nB\nC\n")
        open_doc(app, page, path, "source")
        edit_now(page, "LOCAL_")
        put_utf8(path, "A\nB\nDISK\n")
        save_key(page)
        assert merge_dlg(page)["canFinish"]
        return path

    p = start("review-input.md")
    with Held(p):
        merge_act(page, "finish")
        wait_tmp(p)
        put(page, 0, 0)
        page.keyboard.type("NEW_")
    wait_for(lambda: ev(page, "!v.saving"), what="合并写入结束")
    assert get_utf8(p) == "LOCAL_A\nB\nDISK\n" and dirty(page)
    assert text(page) == "NEW_LOCAL_A\nB\nDISK\n"
    save_key(page)
    wait_clean(page)
    assert get_utf8(p) == text(page)
    close_doc(page, p)

    for window in (False, True):
        path = write_text(f"review-closing-{window}.md", "A\nB\nC\n")
        if window:
            app.send("--new-window", path)
            target = next(pg for label, pg in app.windows(2).items() if label != MAIN["label"])
            Postil.wait_loaded(target, Path(path).name)
            target.evaluate("()=>window.__postil.setMode('source')")
            wait_editor(target)
        else:
            target = page
            open_doc(app, target, path, "source")
        edit_now(target, "LOCAL_")
        put_utf8(path, "A\nB\nDISK\n")
        if window:
            label = target.evaluate("()=>window.__postil.label")
            wait_for(lambda: any(w["label"] == label and w.get("dirty") for w in app.debug_state(page)["windows"]))
            close_window(target)
        else:
            target.keyboard.press("Control+w")
        dialog(target, "保存修改")
        answer(target, "save")
        assert merge_dlg(target)["canFinish"]
        with Held(path):
            merge_act(target, "finish")
            wait_tmp(path)
            edit_now(target, "NEW_")
        if window:
            app.windows(1)
        else:
            wait_for(lambda: target.evaluate("(p)=>!window.__postil.mgr.byPath(p)", path))
        assert get_utf8(path) == "NEW_LOCAL_A\nB\nDISK\n"

    # 另一个程序在普通删除提示停留期间重建了文件。
    p = write_text("review-normal-recreate.md", "old")
    open_doc(app, page, p, "source")
    edit_now(page, "mine-")
    Path(p).unlink()
    save_key(page)
    dialog(page, "文件已被删除")
    put_utf8(p, "new writer")
    answer(page, "overwrite")
    assert merge_dlg(page)["conflictCount"] == 1 and get_utf8(p) == "new writer"
    merge_act(page, "cancel")
    close_doc(page, p)

    # 精确控制删除发生在指纹检查后、merge_prepare 读取前；所有文件读写都走真实 IPC。
    p = write_text("review-prepare-delete.md", "old\n")
    open_doc(app, page, p, "source")
    edit_now(page, "mine-")
    put_utf8(p, "external\n")
    cdp = page.context.new_cdp_session(page)
    cdp.send("Debugger.enable")
    def remove_before_read(_):
        Path(p).unlink()
        cdp.send("Debugger.resume")
    cdp.once("Debugger.paused", remove_before_read)
    try:
        page.evaluate("""()=>{const v=window.__postil.mgr.active().view, raw=v.outputText;
          v.outputText=function(live) {
            if(live) { delete v.outputText; debugger; }
            return raw.call(this,live);
          };
          setTimeout(()=>window.__postil.save(),0);
        }""")
        dialog(page, "文件已被删除")
    finally:
        cdp.detach()
    put_utf8(p, "restored before creating\n")
    answer(page, "overwrite")
    assert merge_dlg(page)["conflictCount"] == 1 and get_utf8(p) == "restored before creating\n"
    merge_act(page, "cancel")
    close_doc(page, p)

    p = start("review-recreate.md")
    Path(p).unlink()
    merge_act(page, "finish")
    dialog(page, "文件已被删除")
    put_utf8(p, "RESTORED BY OTHER WRITER\n")
    answer(page, "overwrite")
    m = merge_dlg(page)
    assert get_utf8(p) == "RESTORED BY OTHER WRITER\n"
    assert "LOCAL_A" in text(page) and "DISK" in text(page)
    merge_act(page, "cancel")
    close_doc(page, p)

    for enc, bom, label in (("utf-8", b"\xef\xbb\xbf", "UTF-8"), ("utf-16-le", b"\xff\xfe", "UTF-16 LE"),
                             ("utf-16-be", b"\xfe\xff", "UTF-16 BE")):
        p = write_text("review-encoding-" + enc + ".md", "Title\nText\nEnd\n")
        open_doc(app, page, p, "source")
        page.evaluate("()=>window.__postil.redecode('GBK')")
        wait_for(lambda: Postil.active(page)["encoding"] == "GBK")
        put(page, 2, 3)
        page.keyboard.insert_text(" 本地")
        Path(p).write_bytes(bom + "Title\nText 更新\nEnd\n".encode(enc))
        save_key(page)
        m = merge_dlg(page)
        assert m["diskEncoding"] == label and m["diskBom"] and not m["diskLossy"], m
        assert "磁盘编码已变化" in page.locator(".mg-notices").text_content()
        merge_act(page, "finish")
        wait_clean(page)
        assert Path(p).read_bytes() == bom + "Title\nText 更新\nEnd 本地\n".encode(enc)
        close_doc(page, p)


@case("V0.6.0 review 04、09–11：重比对和模式切换保留手写稿、导航与 Tab 落在可见控件")
def t_merge_ui_review(app: Postil):
    page = main_page(app)
    p = write_text("review-navigation.md", "A\nB\nC\nD\nE\nF\nG\n")
    open_doc(app, page, p, "source")
    ev(page, "ed.replaceText(a)", "A\nlocal-B\nC\nlocal-D\nE\nF\nG\n")
    disk = "A\ndisk-B\nC\ndisk-D\nE\nF\nG\n"
    put_utf8(p, disk)
    save_key(page)
    assert merge_dlg(page)["conflictCount"] == 2
    h = page.locator('.mg-hunk-conflict').first
    h.locator('[data-pick=ours]').focus()
    page.keyboard.press("Alt+ArrowDown")
    assert page.evaluate("()=>document.activeElement.closest('.mg-hunk').dataset.conflictIndex") == "1"
    page.keyboard.press("Enter")
    assert [x["choice"] for x in merge_dlg(page)["hunks"] if x["kind"] == "conflict"] == [None, "ours"]
    for draft in ("", "previous draft\nsecond line"):
        h.locator('[data-pick=custom]').click()
        h.locator('textarea').fill(draft)
        h.locator('[data-pick=both]').click()
        h.locator('[data-pick=custom]').click()
        assert h.locator('textarea').input_value() == draft
    merge_act(page, "reset")
    h.locator('[data-pick=custom]').click()
    assert h.locator('textarea').input_value() != "previous draft\nsecond line"
    h.locator('textarea').fill("previous draft\nsecond line")
    page.locator('.mg-hunk-conflict').nth(1).locator('[data-pick=ours]').click()
    for cmd, suffix in (("refresh", "1"), ("finish", "2")):
        old = merge_dlg(page)["diskHash"]
        put_utf8(p, disk + suffix + "\n")
        wait_for(lambda: page.evaluate("()=>window.__postil.merge()?.diskChangedNotice"))
        page.locator('.merge-dlg [data-act="' + cmd + '"]').click()
        m = wait_for(lambda: (lambda x: x if x and x["diskHash"] != old else None)(page.evaluate("()=>window.__postil.merge()")))
        assert m["canFinish"] and h.locator('textarea').input_value() == "previous draft\nsecond line"
    put_utf8(p, disk.replace("disk-B", "different-B"))
    wait_for(lambda: page.evaluate("()=>window.__postil.merge()?.diskChangedNotice"))
    page.locator('.merge-dlg [data-act=refresh]').click()
    assert not merge_dlg(page)["canFinish"]
    assert page.locator('.mg-notices textarea').input_value() == "previous draft\nsecond line"
    put_utf8(p, disk.replace("disk-B", "different-B") + "again\n")
    wait_for(lambda: page.evaluate("()=>window.__postil.merge()?.diskChangedNotice"))
    page.locator('.merge-dlg [data-act=refresh]').click()
    assert page.locator('.mg-notices textarea').input_value() == "previous draft\nsecond line"
    merge_act(page, "cancel")
    close_doc(page, p)

    p = write_text("review-focus.md", "A\nB\nC")
    open_doc(app, page, p, "source")
    edit_now(page, "LOCAL_")
    put_utf8(p, "A\nB\nDISK")
    save_key(page)
    assert merge_dlg(page)["conflictCount"] == 0
    for key in ("Tab", "Shift+Tab"):
        visited = set()
        for _ in range(40):
            page.keyboard.press(key)
            item = page.evaluate("""()=>{const e=document.activeElement; return e.closest('.merge-dlg') &&
                e.getClientRects().length ? [e.dataset.act, e.className, e.textContent.slice(0,20)] : null}""")
            assert item
            visited.add(tuple(item))
            if item[0] == "finish":
                break
        assert len(visited) > 3 and item[0] == "finish", visited
    merge_act(page, "cancel")
    close_doc(page, p)


@case("V0.6.0 review 05–07：独立行尾修改、二方精确选边、崩溃恢复后继续编辑混合换行")
def t_merge_raw_review(app: Postil):
    page = main_page(app)
    for i, (base, local, external, want) in enumerate([
            ("A\nB", "A\nLOCAL", "A\nB\n", "A\nLOCAL\n"),
            ("A\nB\n", "A\nB", "A\nDISK\n", "A\nDISK"),
            ("A\nB\nC", "A\nLOCAL\nC", "A\nB\r\nC", "A\nLOCAL\r\nC")]):
        p = write_text(f"review-eol-{i}.md", base)
        open_doc(app, page, p, "source")
        ev(page, "ed.replaceText(a)", local)
        put_utf8(p, external)
        save_key(page)
        assert merge_dlg(page)["mergedText"] == want
        merge_act(page, "finish")
        wait_clean(page)
        assert get_utf8(p) == want
        close_doc(page, p)

    base = "A\r\nB\nC\rD\r\nE\r\nF\nG"
    p = write_text("review-recover.md", base)
    open_doc(app, page, p, "source")
    edit_now(page, "LOCAL_")
    ev(page, "v.writeBackup()")
    wait_for(lambda: bool(backups()))
    paths = [write_text("review-legacy-" + side + ".md", "same\n") for side in ("ours", "theirs")]
    app.kill()
    put_utf8(p, base + "_DISK")
    for i, path in enumerate(paths):
        bid = f"reviewOld{i}"
        (DATA / "backups" / (bid + ".json")).write_text(json.dumps({
            "id": bid, "path": path, "text": "same", "base": "oldhash", "at": int(time.time() * 1000),
        }), encoding="utf-8")
    app.launch()
    page = main_page_after_restart(app)
    for path in [p, *paths]:
        wait_for(lambda: page.evaluate("(p)=>!!window.__postil.mgr.byPath(p)", path))
        page.evaluate("(p)=>window.__postil.mgr.activatePath(p)", path)
        page.locator(".doc.active [data-act=restore]").click()
        wait_for(lambda: dirty(page))
        if path == p:
            edit_now(page, "NEW_")
            assert ev(page, "v.outputText(true)") == "NEW_LOCAL_" + base
            ev(page, "v.writeBackup()")
            app.kill()
            app.launch()
            page = main_page_after_restart(app)
            page.evaluate("(p)=>window.__postil.mgr.activatePath(p)", path)
            page.locator(".doc.active [data-act=restore]").click()
            wait_for(lambda: dirty(page))
            assert ev(page, "v.outputText(true)") == "NEW_LOCAL_" + base
        save_key(page)
        m = merge_dlg(page)
        if path == p:
            want = "NEW_LOCAL_" + base + "_DISK"
            assert m["mergedText"] == want, m
        else:
            assert not m["hasBase"] and m["conflictCount"] == 1
            assert "无末尾换行" in page.locator(".mg-hunk-conflict").text_content()
            side = "ours" if path == paths[0] else "theirs"
            merge_act(page, "all-" + side)
            want = "same" if side == "ours" else "same\n"
        merge_act(page, "finish")
        wait_clean(page)
        wait_for(lambda: ev(page, "!v.saving"), what="合并保存回执")
        assert get_utf8(path) == want
        close_doc(page, path)


@case("写不出的字符：转换为 Big5 时提示并可改用 UTF-8；GBK 文件里输入表情按兼容的 GB18030 保存，原有字节不变")
def t_unmappable(app: Postil):
    page = main_page(app)
    p = write_text("emoji.md", "表情 😀 和简体字\n")
    open_doc(app, page, p, "source")
    page.evaluate("() => { window.__postil.mgr.active().view.save({ encoding: 'Big5', bom: false }); }")
    d = dialog(page, "无法按原编码保存")
    assert "😀" in d["message"] and "第 1 行" in d["message"] and d["buttons"] == ["utf8", "cancel"], d
    answer(page, "cancel")
    time.sleep(0.3)
    assert Path(p).read_bytes() == "表情 😀 和简体字\n".encode("utf-8") and Postil.active(page)["encoding"] == "UTF-8"
    close_doc(page, p)
    # GBK 文件里输入 GBK 以外的字符
    raw = ZH + "\r\n丁\r\n"
    p = write_bytes("gbk-emoji.md", raw.encode("gbk"))
    open_doc(app, page, p, "source")
    assert Postil.active(page)["encoding"] == "GBK", Postil.active(page)
    put(page, 1, 1)
    page.keyboard.type("😀")
    save_key(page)
    wait_clean(page)
    got = Path(p).read_bytes()
    assert got == (ZH + "\r\n丁😀\r\n").encode("gb18030") and got.startswith((ZH + "\r\n丁").encode("gbk")), got
    a = wait_for(lambda: (lambda x: x if x["encoding"] == "GB18030" else None)(Postil.active(page)), what="编码变为 GB18030")
    assert "GB18030" in page.evaluate("() => window.__postil.status()")
    close_doc(page, p)
    return f"保存后编码 {a['encoding']}"


@case("编码与换行转换：转换编码后保存（UTF-8、UTF-16 LE BOM、GBK）；转换换行符记为未保存，保存后整篇生效；有未保存修改时重新解码先确认")
def t_convert(app: Postil):
    page = main_page(app)
    body = ZH + "\r\n第二行\r\n"
    p = write_bytes("convert.md", body.encode("gbk"))
    open_doc(app, page, p, "source")
    for enc, bom, want in (("UTF-8", False, body.encode("utf-8")), ("UTF-16 LE", True, b"\xff\xfe" + body.encode("utf-16-le")),
                           ("GBK", False, body.encode("gbk"))):
        page.evaluate("([e, b]) => { window.__postil.mgr.active().view.save({ encoding: e, bom: b }); }", [enc, bom])
        wait_for(lambda: Path(p).read_bytes() == want, what=f"转换为 {enc}")
        a = wait_for(lambda: (lambda x: x if x["encoding"] == enc and x["bom"] == bom else None)(Postil.active(page)), what=f"状态 {enc}")
        assert not a["dirty"]
    # 换行符：CRLF → LF
    page.evaluate("() => window.__postil.mgr.active().view.setEol('LF')")
    wait_for(lambda: dirty(page), what="换行转换算未保存")
    st = page.evaluate("() => window.__postil.status()")
    assert "LF *" in st, st
    save_key(page)
    wait_clean(page)
    assert Path(p).read_bytes() == body.replace("\r\n", "\n").encode("gbk")
    st = page.evaluate("() => window.__postil.status()")
    assert "LF" in st and Postil.active(page)["eol"] == "LF", st
    # 转回 CRLF 又转回 LF：没有修改
    page.evaluate("() => window.__postil.mgr.active().view.setEol('CRLF')")
    wait_for(lambda: dirty(page), what="转换")
    page.evaluate("() => window.__postil.mgr.active().view.setEol('LF')")
    wait_for(lambda: not dirty(page), what="转回原样")
    # 有未保存修改时重新解码：先确认；取消保留修改，确认后按新编码重新读取
    put(page, 0, 0)
    page.keyboard.type("未保存")
    wait_for(lambda: dirty(page), what="未保存")
    page.evaluate("() => { window.__postil.redecode('GB18030'); }")
    dialog(page, "重新解码会丢弃未保存的修改")
    answer(page, "cancel")
    time.sleep(0.3)
    assert dirty(page) and text(page).startswith("未保存")
    page.evaluate("() => { window.__postil.redecode('GB18030'); }")
    dialog(page, "重新解码")
    answer(page, "go")
    a = wait_for(lambda: (lambda x: x if x["encoding"] == "GB18030" and not x["dirty"] else None)(Postil.active(page)), what="重新解码")
    assert text(page) == ZH + "\n第二行\n", text(page)
    assert not page.evaluate("() => document.querySelector('.tab.active').classList.contains('dirty')")
    close_doc(page, p)


@case("关闭前询问保存：关闭标签时取消 / 不保存 / 保存；关闭窗口时同样询问，取消则窗口不关")
def t_close_prompt(app: Postil):
    page = main_page(app)
    p = write_text("close.md", "# 关闭\n\n原文\n")
    open_doc(app, page, p, "source")
    put(page, 2, 2)
    page.keyboard.type("改")
    tid = Postil.active(page)["id"]
    page.keyboard.press("Control+w")
    d = dialog(page, "保存修改吗")
    assert d["buttons"] == ["save", "discard", "cancel"], d
    answer(page, "cancel")
    time.sleep(0.3)
    assert Postil.active(page)["path"] == p and dirty(page)
    page.keyboard.press("Control+w")
    dialog(page, "保存修改吗")
    answer(page, "discard")
    wait_for(lambda: page.evaluate("(p) => !window.__postil.mgr.byPath(p)", p), what="不保存并关闭")
    assert Path(p).read_text(encoding="utf-8") == "# 关闭\n\n原文\n"
    assert f"{tid}.json" not in backups(), backups()
    # 保存后关闭
    open_doc(app, page, p, "source")
    put(page, 2, 2)
    page.keyboard.type("存")
    page.keyboard.press("Control+w")
    dialog(page, "保存修改吗")
    answer(page, "save")
    wait_for(lambda: page.evaluate("(p) => !window.__postil.mgr.byPath(p)", p), what="保存并关闭")
    assert Path(p).read_text(encoding="utf-8") == "# 关闭\n\n原文存\n"
    # 关闭窗口：新窗口里有未保存的修改
    app.send("--new-window", p)
    wins = app.windows(2)
    p2 = next(pg for lb, pg in wins.items() if lb != MAIN["label"])
    Postil.wait_loaded(p2, "close.md")
    p2.evaluate("() => window.__postil.setMode('source')")
    wait_editor(p2)
    put(p2, 0, 0)
    p2.keyboard.type("窗口")
    tid2 = Postil.active(p2)["id"]
    label2 = p2.evaluate("() => window.__postil.label")
    wait_for(lambda: any(w["label"] == label2 and w.get("dirty") for w in app.debug_state(page)["windows"]), what="Rust 知道窗口有未保存的修改")
    close_window(p2)
    d = dialog(p2, "保存修改吗")
    answer(p2, "cancel")
    time.sleep(0.8)
    assert len(app.windows()) == 2, "取消后窗口不应关闭"
    close_window(p2)
    dialog(p2, "保存修改吗")
    answer(p2, "discard")
    app.windows(1)
    assert Path(p).read_text(encoding="utf-8") == "# 关闭\n\n原文存\n"
    wait_for(lambda: f"{tid2}.json" not in backups(), what="备份清掉")

    def second_window(path: str):
        """用命令行在新窗口打开 path，切到源码，返回新窗口的页面和窗口标签"""
        app.send("--new-window", path)
        pg = next(pg for lb, pg in app.windows(2).items() if lb != MAIN["label"])
        Postil.wait_loaded(pg, Path(path).name)
        pg.evaluate("() => window.__postil.setMode('source')")
        wait_editor(pg)
        return pg, pg.evaluate("() => window.__postil.label")

    def rust_dirty(label: str):
        wait_for(lambda: any(w["label"] == label and w.get("dirty") for w in app.debug_state(page)["windows"]), what="Rust 知道窗口有未保存的修改")

    # 选“保存”后文件被占用、保存卡在等待替换，这期间继续输入：新输入也存完再关。关标签、关窗口各一次
    q = write_text("close-hold.md", "BASE\n")
    open_doc(app, page, q, "source")
    edit_now(page, "FIRST_")
    with Held(q):
        page.keyboard.press("Control+w")
        dialog(page, "保存修改吗")
        answer(page, "save")
        wait_tmp(q)
        edit_now(page, "SECOND_")
    wait_for(lambda: page.evaluate("(p) => !window.__postil.mgr.byPath(p)", q), what="保存完再关闭标签")
    assert Path(q).read_text(encoding="utf-8") == "SECOND_FIRST_BASE\n", Path(q).read_text(encoding="utf-8")
    p2, label2 = second_window(q)
    edit_now(p2, "W1_")
    rust_dirty(label2)
    with Held(q):
        close_window(p2)
        dialog(p2, "保存修改吗")
        answer(p2, "save")
        wait_tmp(q)
        edit_now(p2, "W2_")
    app.windows(1)
    assert Path(q).read_text(encoding="utf-8") == "W2_W1_SECOND_FIRST_BASE\n", Path(q).read_text(encoding="utf-8")

    # 询问停留的时间超过自动保存的延时：询问期间不写盘，“不保存”保留发起关闭时的内容；“取消”后自动保存照常
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay', autoSaveDelay: 900 } })")
    try:
        r = write_text("close-auto.md", "BASE\n")
        open_doc(app, page, r, "source")
        edit_now(page, "DRAFT_")
        page.keyboard.press("Control+w")
        dialog(page, "保存修改吗")
        time.sleep(1.2)
        assert Path(r).read_text(encoding="utf-8") == "BASE\n", "关闭标签的询问期间自动保存写了盘"
        answer(page, "cancel")
        wait_for(lambda: Path(r).read_text(encoding="utf-8") == "DRAFT_BASE\n", timeout=4, what="取消后自动保存恢复")
        wait_clean(page)
        edit_now(page, "MORE_")
        page.keyboard.press("Control+w")
        dialog(page, "保存修改吗")
        time.sleep(1.2)
        answer(page, "discard")
        wait_for(lambda: page.evaluate("(p) => !window.__postil.mgr.byPath(p)", r), what="不保存并关闭")
        assert Path(r).read_text(encoding="utf-8") == "DRAFT_BASE\n", Path(r).read_text(encoding="utf-8")
        # 关窗口
        p2, label2 = second_window(r)
        edit_now(p2, "WIN_")
        rust_dirty(label2)
        close_window(p2)
        dialog(p2, "保存修改吗")
        time.sleep(1.2)
        assert Path(r).read_text(encoding="utf-8") == "DRAFT_BASE\n", "关闭窗口的询问期间自动保存写了盘"
        answer(p2, "cancel")
        wait_for(lambda: Path(r).read_text(encoding="utf-8") == "WIN_DRAFT_BASE\n", timeout=4, what="取消后自动保存恢复（窗口）")
        wait_clean(p2)
        edit_now(p2, "X_")
        rust_dirty(label2)
        close_window(p2)
        dialog(p2, "保存修改吗")
        time.sleep(1.2)
        answer(p2, "discard")
        app.windows(1)
        assert Path(r).read_text(encoding="utf-8") == "WIN_DRAFT_BASE\n", Path(r).read_text(encoding="utf-8")
    finally:
        page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'off', autoSaveDelay: 1000 } })")


@case("崩溃恢复：有未保存修改时每 10 秒备份；强制结束后重新打开提示恢复，恢复后可以保存；丢弃则删除备份；设置重启后保留")
def t_crash(app: Postil):
    page = main_page(app)
    p = write_text("crash.md", "# 崩溃\n\n原文\n")
    open_doc(app, page, p, "source")
    tid = Postil.active(page)["id"]
    page.evaluate("() => window.__postil.setSettings({ editor: { wordWrap: false } })")
    put(page, 2, 2)
    page.keyboard.type("崩溃前的修改")
    t0 = time.time()
    wait_for(lambda: f"{tid}.json" in backups(), timeout=14, what="10 秒内写备份")
    took = time.time() - t0
    b = json.loads((DATA / "backups" / f"{tid}.json").read_text(encoding="utf-8"))
    assert b["text"] == "# 崩溃\n\n原文崩溃前的修改\n" and b["path"] == p and b["base"], b
    time.sleep(0.8)
    app.kill()
    app.launch()
    page = main_page_after_restart(app)
    Postil.wait_loaded(page, "crash.md")
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden && b.textContent.includes('上次异常退出'); }"), what="恢复提示")
    assert page.evaluate("() => window.__postil.settings().editor.wordWrap") is False
    assert not dirty(page)
    page.click(".doc.active .doc-banner [data-act='restore']")
    wait_for(lambda: dirty(page) and text(page) == "# 崩溃\n\n原文崩溃前的修改\n", what="恢复内容")
    save_key(page)
    wait_clean(page)
    assert Path(p).read_text(encoding="utf-8") == "# 崩溃\n\n原文崩溃前的修改\n"
    wait_for(lambda: f"{tid}.json" not in backups(), what="保存后删除备份")
    # 丢弃
    put(page, 0, 0)
    page.keyboard.type("丢")
    page.evaluate("() => window.__postil.mgr.active().view.writeBackup()")
    wait_for(lambda: f"{tid}.json" in backups(), what="写备份")
    time.sleep(0.8)
    app.kill()
    app.launch()
    page = main_page_after_restart(app)
    Postil.wait_loaded(page, "crash.md")
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="恢复提示")
    page.click(".doc.active .doc-banner [data-act='drop']")
    wait_for(lambda: f"{tid}.json" not in backups(), what="丢弃后删除备份")
    assert not dirty(page) and Path(p).read_text(encoding="utf-8") == "# 崩溃\n\n原文崩溃前的修改\n"
    page.evaluate("() => window.__postil.setSettings({ editor: { wordWrap: true } })")
    close_doc(page, p)

    def restart(name: str):
        """强制结束再启动，切到 name 的标签，等恢复提示出现"""
        time.sleep(0.8)
        app.kill()
        app.launch()
        pg = main_page_after_restart(app)
        wait_for(lambda: pg.evaluate("(n) => !!window.__postil.mgr.tabs.find((t) => t.path && t.path.endsWith(n))", name), what=f"恢复标签 {name}")
        pg.evaluate("(n) => { const m = window.__postil.mgr; m.activate(m.tabs.find((t) => t.path && t.path.endsWith(n)).id); }", name)
        wait_for(lambda: pg.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="恢复提示")
        return pg

    def backup_of(tid: str) -> dict:
        return json.loads((DATA / "backups" / f"{tid}.json").read_text(encoding="utf-8"))

    # 恢复提示还没处理时继续输入：备份仍是上次异常退出留下的草稿，再次异常退出后还能恢复它；
    # 这时标签拖不走（会把旧草稿当成当前内容带过去）；选“丢弃”后补写当前内容的备份
    q = write_text("crash2.md", "BASE\n")
    open_doc(app, page, q, "source")
    tid = Postil.active(page)["id"]
    edit_now(page, "FirstDraft_")
    ev(page, "v.writeBackup()")
    wait_for(lambda: f"{tid}.json" in backups(), what="写备份")
    page = restart("crash2.md")
    wait_editor(page)
    edit_now(page, "Other_")
    err = ev(page, "(v.backupVer = null, v.writeBackup())")
    assert err and "恢复提示" in err, err
    time.sleep(0.3)
    assert backup_of(tid)["text"] == "FirstDraft_BASE\n", backup_of(tid)
    r = page.evaluate("() => { const m = window.__postil.mgr; return m.detach(m.active(), null, true); }")
    assert r["action"] == "none" and r.get("error"), r
    assert len(app.windows()) == 1 and text(page) == "Other_BASE\n"
    page = restart("crash2.md")
    assert backup_of(tid)["text"] == "FirstDraft_BASE\n", backup_of(tid)
    wait_editor(page)
    edit_now(page, "Again_")
    page.click(".doc.active .doc-banner [data-act='drop']")
    wait_for(lambda: f"{tid}.json" in backups() and backup_of(tid)["text"] == "Again_BASE\n", what="丢弃后补写当前内容")
    close_doc(page, q)
    wait_for(lambda: f"{tid}.json" not in backups(), what="关闭后删除备份")

    # UTF-16 LE BOM、混合 CRLF / LF / CR，只改第一行和最后一行：恢复后保存，其余换行和编码逐字节不变；
    # 源文件已被删除时“重新创建并保存”也一样
    raw = "line1\r\nline2\nline3\rline4\r\nline5"
    want = b"\xff\xfe" + ("X" + raw + "Y").encode("utf-16-le")
    for deleted in (False, True):
        name = f"crash-mixed-{'gone' if deleted else 'kept'}.md"
        m = write_bytes(name, b"\xff\xfe" + raw.encode("utf-16-le"))
        open_doc(app, page, m, "source")
        tid = Postil.active(page)["id"]
        assert Postil.active(page)["eol"] == "Mixed"
        edit_now(page, "X")
        ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: 'Y' }, userEvent: 'input.type' })")
        ev(page, "v.writeBackup()")
        wait_for(lambda: f"{tid}.json" in backups(), what="写备份")
        time.sleep(0.8)
        app.kill()
        if deleted:
            Path(m).unlink()
        app.launch()
        page = main_page_after_restart(app)
        page.evaluate("(n) => { const m = window.__postil.mgr; m.activate(m.tabs.find((t) => t.path && t.path.endsWith(n)).id); }", name)
        wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="恢复提示")
        page.click(".doc.active .doc-banner [data-act='restore']")
        wait_for(lambda: dirty(page) and text(page) == "Xline1\nline2\nline3\nline4\nline5Y", what="恢复内容")
        page.evaluate("() => { window.__postil.save(); }")
        if deleted:
            dialog(page, "文件已被删除或移走")
            answer(page, "overwrite")
        wait_clean(page)
        assert Path(m).read_bytes() == want, (deleted, Path(m).read_bytes())
        close_doc(page, m)
    return f"输入后 {took:.1f}s 写出备份"


def main_page_after_restart(app: Postil):
    wins = app.windows(1)
    label, page = next(iter(wins.items()))
    MAIN["label"] = label
    return page


@case("异常退出前没进会话的文件：启动时按备份重新打开；文件已被删除的，恢复后提示重新创建")
def t_orphans(app: Postil):
    page = main_page(app)
    orphan = write_text("orphan.md", "孤儿原文\n")
    gone = str(docs() / "gone.md")
    Path(gone).unlink(missing_ok=True)
    app.kill()
    bd = DATA / "backups"
    bd.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    (bd / "orphanA.json").write_text(json.dumps({"id": "orphanA", "path": orphan, "text": "孤儿原文\n备份里的修改\n", "at": now}, ensure_ascii=False), encoding="utf-8")
    (bd / "orphanB.json").write_text(json.dumps({"id": "orphanB", "path": gone, "text": "# 已删除的文件\n\n内容还在\n", "eol": "LF", "base": "1-0000000000000000", "at": now}, ensure_ascii=False), encoding="utf-8")
    app.launch()
    page = main_page_after_restart(app)
    wait_for(lambda: all(page.evaluate("(p) => !!window.__postil.mgr.byPath(p)", x) for x in (orphan, gone)), what="按备份重新打开")
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", orphan)
    Postil.wait_loaded(page, "orphan.md")
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden; }"), what="恢复提示")
    page.click(".doc.active .doc-banner [data-act='restore']")
    wait_for(lambda: dirty(page) and text(page) == "孤儿原文\n备份里的修改\n", what="恢复孤儿备份")
    save_key(page)
    wait_clean(page)
    assert Path(orphan).read_text(encoding="utf-8") == "孤儿原文\n备份里的修改\n"
    # 文件已经不在
    page.evaluate("(p) => window.__postil.mgr.activatePath(p)", gone)
    wait_for(lambda: page.evaluate("() => { const b = document.querySelector('.doc.active .doc-banner'); return b && !b.hidden && b.textContent.includes('文件已经不在了'); }"), what="已删除文件的恢复提示")
    page.click(".doc.active .doc-banner [data-act='restore']")
    wait_for(lambda: dirty(page) and text(page) == "# 已删除的文件\n\n内容还在\n", what="恢复已删除文件的内容")
    wait_for(lambda: page.evaluate("() => (document.querySelector('.doc.active .content h1') || {}).textContent") == "已删除的文件", what="预览")
    save_key(page)
    dialog(page, "文件已被删除或移走")
    answer(page, "overwrite")
    wait_clean(page)
    assert Path(gone).read_bytes() == "# 已删除的文件\n\n内容还在\n".encode("utf-8")
    wait_for(lambda: not {"orphanA.json", "orphanB.json"} & set(backups()), what="备份清掉")
    close_doc(page, orphan)
    close_doc(page, gone)


def sync_doc() -> str:
    out = ["# 分屏同步", ""]
    for i in range(1, 121):
        out += [f"## 第 {i} 节", "", f"第 {i} 节的第一段，短句。", ""]
        if i % 4 == 0:
            out += ["```text"] + [f"代码 {i}-{k}" for k in range(1, 7)] + ["```", ""]
        out += [f"第 {i} 节的第二段，也是短句。", ""]
    return "\n".join(out)


@case("分屏：双向同步滚动、光标所在块在预览里淡色高亮、点击预览跳到源码对应行、输入后预览增量刷新")
def t_split(app: Postil):
    page = main_page(app)
    src = sync_doc()
    p = write_text("sync.md", src)
    open_doc(app, page, p, "split")
    lines = src.split("\n")
    # 拖源码一侧：预览跟上
    box = page.query_selector(".doc.active .pane-source").bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.wheel(0, 2400)
    pair = lambda: ev(page, "[ed.topLine(), v.map.currentLine()]")  # noqa: E731
    r = wait_for(lambda: (lambda t: t if t[0] > 20 and abs(t[0] - t[1]) < 1.2 else None)(pair()), what="预览跟随源码")
    # 拖预览一侧：源码跟上
    box = page.query_selector(".doc.active .pane-read").bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.wheel(0, 3000)
    r2 = wait_for(lambda: (lambda t: t if t[1] > r[1] + 20 and abs(t[0] - t[1]) < 1.2 else None)(pair()), what="源码跟随预览")
    # 光标所在的块高亮
    ln = lines.index("第 61 节的第一段，短句。")
    put(page, ln, 3)
    wait_for(lambda: page.evaluate("() => [...document.querySelectorAll('.doc.active .cursor-block')].map((e) => e.getAttribute('data-line'))") == [str(ln)], what="光标块高亮")
    put(page, ln + 2, 0)
    wait_for(lambda: page.evaluate("() => [...document.querySelectorAll('.doc.active .cursor-block')].map((e) => e.getAttribute('data-line'))") == [str(ln + 2)], what="高亮跟随光标")
    # 点击预览里的段落：光标移到对应的源码行，仍在分屏
    target = lines.index("第 62 节的第二段，也是短句。")
    page.evaluate("(l) => window.__postil.mgr.active().view.map.scrollToLine(l - 3)", target)
    el = page.query_selector(f".doc.active .content p[data-line='{target}']")
    b = el.bounding_box()
    page.mouse.click(b["x"] + 10, b["y"] + b["height"] / 2)
    a = wait_for(lambda: (lambda x: x if x["srcCursor"] == target else None)(Postil.active(page)), what="点击预览跳到源码")
    assert a["mode"] == "split" and a["srcCol"] == 0, a
    wait_for(lambda: page.evaluate("() => [...document.querySelectorAll('.doc.active .cursor-block')].map((e) => e.getAttribute('data-line'))") == [str(target)], what="点击后高亮")
    # 输入后预览刷新，光标块高亮保留
    seq = Postil.active(page)["renderSeq"]
    put(page, target, 0)
    page.keyboard.type("改写")
    wait_for(lambda: Postil.active(page)["renderSeq"] > seq, what="预览刷新")
    wait_for(lambda: page.evaluate("(l) => (document.querySelector(`.doc.active .content p[data-line='${l}']`) || {}).textContent", target) == "改写第 62 节的第二段，也是短句。", what="预览内容")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .cursor-block').length") == 1, what="刷新后高亮保留")
    close_doc(page, p)
    return f"源码第 {r[0]:.1f} 行 ↔ 预览第 {r[1]:.1f} 行；预览第 {r2[1]:.1f} 行 ↔ 源码第 {r2[0]:.1f} 行"


@case("查找替换：源码里 Ctrl+F 查源码、Ctrl+H 展开替换；正则替换（$1）、逐个替换、全部替换可撤销；阅读模式下没有替换")
def t_replace(app: Postil):
    page = main_page(app)
    body = "item 1, item 22, item 333\nItem 4\n"
    p = write_text("replace.md", body)
    open_doc(app, page, p, "source")
    put(page, 0, 0)
    page.keyboard.press("Control+h")
    st = wait_for(lambda: (lambda s: s if s["open"] else None)(page.evaluate("() => window.__postil.find()")), what="查找栏")
    assert st["target"] == "editor" and st["replace"], st
    assert page.evaluate("() => !document.getElementById('replace-row').hidden")
    page.click("#find-regex")
    page.fill("#find-input", r"item (\d+)")
    # 区分大小写关着：Item 4 也算
    st = wait_for(lambda: (lambda s: s if s["count"] == 4 else None)(page.evaluate("() => window.__postil.find()")), what="正则查找")
    assert st["label"] == "1/4" and st["current"] == "item 1", st
    page.click("#find-case")
    wait_for(lambda: page.evaluate("() => window.__postil.find().count") == 3, what="区分大小写")
    page.fill("#replace-input", "no.$1")
    page.click("#replace-one")
    wait_for(lambda: text(page).startswith("no.1, item 22"), what="替换当前这处")
    page.click("#replace-all")
    wait_for(lambda: text(page) == "no.1, no.22, no.333\nItem 4\n", what="全部替换")
    assert dirty(page)
    st = page.evaluate("() => window.__postil.find()")
    assert st["label"] == "无结果", st
    # 撤销全部替换
    ev(page, "ed.focus()")
    page.keyboard.press("Control+z")
    wait_for(lambda: text(page) == "no.1, item 22, item 333\nItem 4\n", what="撤销全部替换")
    page.keyboard.press("Control+z")
    wait_for(lambda: text(page) == body and not dirty(page), what="撤销逐个替换")
    # 正则写错
    page.fill("#find-input", r"item (")
    wait_for(lambda: page.evaluate("() => window.__postil.find().label") == "正则有误", what="正则有误")
    page.keyboard.press("Escape")
    assert page.evaluate("() => document.getElementById('findbar').hidden")
    assert not page.evaluate("() => window.__postil.editor().find")
    # 阅读模式：查阅读视图，没有替换按钮
    page.evaluate("() => window.__postil.setMode('read')")
    page.keyboard.press("Control+f")
    st = wait_for(lambda: (lambda s: s if s["open"] else None)(page.evaluate("() => window.__postil.find()")), what="查找栏")
    assert st["target"] == "doc" and page.evaluate("() => document.getElementById('find-expand').hidden"), st
    page.keyboard.press("Escape")
    close_doc(page, p)
    # 超过查找计数上限（10000）的全部替换：提示实际替换的处数
    big = write_text("replace-big.md", "a" * 10001 + "\n")
    open_doc(app, page, big, "source")
    put(page, 0, 0)
    page.keyboard.press("Control+h")
    wait_for(lambda: page.evaluate("() => window.__postil.find().open"), what="查找栏")
    page.fill("#find-input", "a")
    page.fill("#replace-input", "b")
    page.click("#replace-all")
    wait_for(lambda: text(page) == "b" * 10001 + "\n", what="全部替换 10001 处")
    wait_for(lambda: "已替换 10001 处" in page.evaluate("() => document.getElementById('toast').textContent"), what="提示实际处数")
    page.keyboard.press("Escape")
    close_doc(page, big)


@case("自动保存：停顿后保存、窗口失去焦点时保存；磁盘上的文件被外部修改时暂停，不覆盖")
def t_autosave(app: Postil):
    page = main_page(app)
    p = write_text("auto.md", "# 自动保存\n")
    open_doc(app, page, p, "source")
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay', autoSaveDelay: 600 } })")
    assert app.read_json("settings.json")["editor"]["autoSave"] == "afterDelay"
    put(page, 0, 6)
    t0 = time.time()
    page.keyboard.type("一")
    wait_for(lambda: Path(p).read_text(encoding="utf-8") == "# 自动保存一\n", what="停顿后自动保存")
    took = time.time() - t0
    wait_clean(page)
    # 外部修改：自动保存不覆盖，暂停并提示
    Path(p).write_text("外部改的\n", encoding="utf-8")
    page.keyboard.type("二")
    wait_for(lambda: page.evaluate("() => window.__postil.mgr.active().view.autoPaused"), what="自动保存暂停")
    assert Path(p).read_text(encoding="utf-8") == "外部改的\n" and dirty(page)
    no_dialog(page)
    # Ctrl+S 时进入冲突合并对话框，由用户决定
    save_key(page)
    merge_dlg(page)
    page.click(".merge-dlg [data-act='all-ours']")
    page.click(".merge-dlg [data-act='finish']")
    wait_no_merge(page)
    wait_clean(page)
    assert Path(p).read_text(encoding="utf-8") == "# 自动保存一二\n"
    assert not page.evaluate("() => window.__postil.mgr.active().view.autoPaused")
    # 窗口失去焦点时保存
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'onBlur' } })")
    page.keyboard.type("三")
    time.sleep(1.0)
    assert dirty(page), "失去焦点前不保存"
    page.evaluate("() => window.dispatchEvent(new Event('blur'))")
    wait_for(lambda: Path(p).read_text(encoding="utf-8") == "# 自动保存一二三\n", what="失去焦点时保存")
    close_doc(page, p)
    # 只转换换行符：停顿后同样自动保存；转换后磁盘上的文件马上被外部修改，则暂停，两份都在
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'afterDelay', autoSaveDelay: 600 } })")
    e = write_bytes("auto-eol.md", b"a\r\nb\r\n")
    open_doc(app, page, e, "source")
    page.evaluate("() => window.__postil.mgr.active().view.setEol('LF')")
    wait_for(lambda: Path(e).read_bytes() == b"a\nb\n", timeout=3, what="只转换换行符后自动保存")
    wait_clean(page)
    page.evaluate("() => window.__postil.mgr.active().view.setEol('CRLF')")
    Path(e).write_bytes(b"external\n")
    wait_for(lambda: page.evaluate("() => window.__postil.mgr.active().view.autoPaused"), what="自动保存暂停")
    assert Path(e).read_bytes() == b"external\n" and dirty(page) and Postil.active(page)["eolOverride"] == "CRLF"
    page.evaluate("() => window.__postil.setSettings({ editor: { autoSave: 'off', autoSaveDelay: 1000 } })")
    close_doc(page, e)
    return f"停顿后 {took:.1f}s 写入"


@case("只读文件（.mdx）：编辑器只读，状态栏标出；输入和 Ctrl+S 都不改文件")
def t_readonly(app: Postil):
    page = main_page(app)
    p = write_text("readonly.mdx", "# MDX\n\n<Component />\n")
    open_doc(app, page, p, "source")
    assert page.evaluate("() => window.__postil.editor().readOnly")
    assert "只读" in page.evaluate("() => window.__postil.status()")
    put(page, 0, 0)
    page.keyboard.type("zzz")
    time.sleep(0.3)
    assert text(page) == "# MDX\n\n<Component />\n" and not dirty(page)
    mt = Path(p).stat().st_mtime_ns
    save_key(page)
    time.sleep(0.5)
    assert Path(p).stat().st_mtime_ns == mt
    no_dialog(page, 0)
    close_doc(page, p)
    # 另存为换了扩展名：类型、高亮、只读按新文件重新确定，和重新打开这个文件一致
    def save_as(target: Path):
        target.unlink(missing_ok=True)
        page.evaluate("(p) => window.__postil.save({ as: true, path: p })", str(target))
        wait_for(lambda: Postil.active(page)["path"] == str(target) and not dirty(page), what=f"另存为 {target.name}")
    md = write_text("saveas-kind.md", '{"key": [1, 2]}\n')
    open_doc(app, page, md, "source")
    save_as(docs() / "saveas-kind.mdx")
    assert page.evaluate("() => window.__postil.editor().readOnly") and "只读" in page.evaluate("() => window.__postil.status()")
    put(page, 0, 0)
    page.keyboard.type("zzz")
    mt = (docs() / "saveas-kind.mdx").stat().st_mtime_ns
    save_key(page)
    time.sleep(0.5)
    assert text(page) == '{"key": [1, 2]}\n' and (docs() / "saveas-kind.mdx").stat().st_mtime_ns == mt
    # .mdx → .md：可以编辑、保存
    save_as(docs() / "saveas-kind2.md")
    assert not page.evaluate("() => window.__postil.editor().readOnly") and "只读" not in page.evaluate("() => window.__postil.status()")
    edit_now(page, " ", len('{"key": [1, 2]}'))
    save_key(page)
    wait_clean(page)
    assert (docs() / "saveas-kind2.md").read_text(encoding="utf-8") == '{"key": [1, 2]} \n'
    # .md → .json：预览成数据树，编辑器按 JSON 高亮
    save_as(docs() / "saveas-kind.json")
    a = Postil.active(page)
    assert a["kind"] == "code" and not page.evaluate("() => window.__postil.editor().readOnly"), a
    wait_for(lambda: page.locator(".doc.active .f10-tree-key").all_text_contents() == ["$", "key"],
             what="预览成 JSON 数据树")
    wait_for(lambda: page.evaluate("() => [...document.querySelectorAll('.doc.active .cm-line span')].some((x) => x.textContent === '\"key\"')"), what="JSON 高亮")
    close_doc(page, str(docs() / "saveas-kind.json"))


@case("跨窗口：带着未保存修改把标签拖到新窗口，修改跟着走；别的窗口保存了同一文件，这里没有修改的标签自动更新")
def t_windows(app: Postil):
    page = main_page(app)
    keep = write_text("keep.md", "# 留下\n")
    open_doc(app, page, keep)
    p = write_text("move.md", "# 移动\n\n原文\n")
    open_doc(app, page, p, "source")
    put(page, 2, 2)
    page.keyboard.type("带走的修改")
    wait_for(lambda: dirty(page), what="未保存")
    page.evaluate("() => { const m = window.__postil.mgr; return m.detach(m.active(), null, true); }")
    wins = app.windows(2)
    p2 = next(pg for lb, pg in wins.items() if lb != MAIN["label"])
    Postil.wait_loaded(p2, "move.md")
    wait_for(lambda: dirty(p2) and text(p2) == "# 移动\n\n原文带走的修改\n", what="新窗口接上未保存的修改")
    assert not page.evaluate("(p) => !!window.__postil.mgr.byPath(p)", p)
    # 主窗口也打开同一文件（阅读模式、没有修改；直接加标签，不经过“已打开就切过去”）
    page.evaluate("(p) => window.__postil.mgr.add([{ path: p }])", p)
    Postil.wait_loaded(page, "move.md")
    assert text(page) == "# 移动\n\n原文\n"
    # 新窗口保存：主窗口那份跟着更新
    save_key(p2)
    wait_clean(p2)
    assert Path(p).read_text(encoding="utf-8") == "# 移动\n\n原文带走的修改\n"
    wait_for(lambda: text(page) == "# 移动\n\n原文带走的修改\n", what="别的窗口保存后更新")
    wait_for(lambda: page.evaluate("() => (document.querySelector('.doc.active .content p') || {}).textContent") == "原文带走的修改", what="预览更新")
    # 主窗口有未保存修改时不被覆盖
    page.evaluate("() => window.__postil.setMode('source')")
    wait_editor(page)
    put(page, 0, 4)
    page.keyboard.type("甲")
    put(p2, 0, 4)
    p2.keyboard.type("乙")
    save_key(p2)
    wait_clean(p2)
    time.sleep(0.6)
    assert text(page) == "# 移动甲\n\n原文带走的修改\n" and dirty(page), text(page)
    close_window(p2)
    app.windows(1)

    def new_window_page(before: set[str]):
        return wait_for(lambda: next((pg for lb, pg in app.windows().items() if lb not in before), None), what="新窗口")

    # 窗口里唯一的未保存标签拖进另一个窗口：草稿跟过去，原窗口关闭
    q = write_text("only.md", "BASE\n")
    app.send("--new-window", q)
    p3 = new_window_page({MAIN["label"]})
    Postil.wait_loaded(p3, "only.md")
    p3.evaluate("() => window.__postil.setMode('source')")
    wait_editor(p3)
    edit_now(p3, "DRAFT_")
    wait_for(lambda: dirty(p3), what="未保存")
    tid = Postil.active(p3)["id"]
    st = app.debug_state(page)
    mb = next(w for w in st["windows"] if w["label"] == MAIN["label"])["bounds"]
    others = [w["bounds"] for w in st["windows"] if w["label"] != MAIN["label"] and w["bounds"]]
    inside = lambda r, x, y: r["x"] <= x < r["x"] + r["w"] and r["y"] <= y < r["y"] + r["h"]  # noqa: E731
    pt = next((x, y) for y in range(mb["y"] + 60, mb["y"] + mb["h"], 12) for x in range(mb["x"] + 16, mb["x"] + mb["w"], 24)
              if not any(inside(o, x, y) for o in others))
    r = p3.evaluate("([id, x, y]) => window.__postil.detach(id, x, y)", [tid, *pt])
    assert r["action"] == "moved" and r["target"] == MAIN["label"], (r, pt, mb)
    app.windows(1)
    draft = lambda: page.evaluate("(p) => { const t = window.__postil.mgr.byPath(p); return t && t.view && t.view.dirty ? t.view.text() : null; }", q)  # noqa: E731
    wait_for(lambda: draft() == "DRAFT_BASE\n", what="目标窗口接上草稿")
    wait_for(lambda: f"{tid}.json" not in backups(), what="原标签的备份转给新标签")
    close_doc(page, q)

    # 备份写不进去：不移动，原标签留着、能继续编辑，并提示原因；恢复后再移动，草稿完整跟过去
    q = write_text("nobackup.md", "BASE\n")
    open_doc(app, page, q, "source")
    edit_now(page, "DRAFT_")
    bd, aside = DATA / "backups", DATA / "backups-aside"
    if bd.exists():
        bd.rename(aside)
    bd.write_text("占位：让备份目录建不出来", encoding="utf-8")
    EXPECTED_LOG.append("写备份失败")
    try:
        r = page.evaluate("() => { const m = window.__postil.mgr; return m.detach(m.active(), null, true); }")
        assert r["action"] == "none" and r.get("error"), r
        time.sleep(0.5)
        assert len(app.windows()) == 1 and page.evaluate("(p) => !!window.__postil.mgr.byPath(p)", q) and dirty(page)
        assert "没有移动" in page.evaluate("() => document.getElementById('toast').textContent")
    finally:
        bd.unlink()
        if aside.exists():
            aside.rename(bd)
    edit_now(page, "MORE_")
    r = page.evaluate("() => { const m = window.__postil.mgr; return m.detach(m.active(), null, true); }")
    assert r["action"] == "moved", r
    p3 = new_window_page({MAIN["label"]})
    Postil.wait_loaded(p3, "nobackup.md")
    wait_for(lambda: dirty(p3) and text(p3) == "MORE_DRAFT_BASE\n", what="恢复写入后草稿跟过去")
    p3.evaluate("() => { const v = window.__postil.mgr.active().view; v.discard(); }")
    close_window(p3)
    app.windows(1)

    # UTF-16 LE BOM、混合换行的文件改第一行和最后一行，移到新窗口再保存：没改过的换行和编码原样
    raw = "line1\r\nline2\nline3\rline4\r\nline5"
    q = write_bytes("mixed-move.md", b"\xff\xfe" + raw.encode("utf-16-le"))
    open_doc(app, page, q, "source")
    edit_now(page, "X")
    ev(page, "ed.view.dispatch({ changes: { from: ed.doc.length, insert: 'Y' }, userEvent: 'input.type' })")
    r = page.evaluate("() => { const m = window.__postil.mgr; return m.detach(m.active(), null, true); }")
    assert r["action"] == "moved", r
    p3 = new_window_page({MAIN["label"]})
    Postil.wait_loaded(p3, "mixed-move.md")
    wait_for(lambda: dirty(p3) and text(p3) == "Xline1\nline2\nline3\nline4\nline5Y", what="新窗口接上草稿")
    p3.evaluate("() => { window.__postil.save(); }")
    wait_clean(p3)
    assert Path(q).read_bytes() == b"\xff\xfe" + ("X" + raw + "Y").encode("utf-16-le"), Path(q).read_bytes()
    close_window(p3)
    app.windows(1)
    close_doc(page, p)
    close_doc(page, keep)


@case("转到行：Ctrl+G 输入“行:列”，光标跳过去并闪一下；状态栏显示行列，点击也能转到行")
def t_goto(app: Postil):
    page = main_page(app)
    src = "\n".join(f"第 {i} 行" for i in range(1, 301)) + "\n"
    p = write_text("goto.md", src)
    open_doc(app, page, p, "read")
    page.keyboard.press("Control+g")
    d = dialog(page, "转到行")
    assert d["input"] == "1" and "1–301" in d["message"], d
    answer(page, "go", "abc")
    time.sleep(0.2)
    d = page.evaluate("() => window.__postil.dialog()")
    assert d is None or d["error"], d
    if d:
        answer(page, "go", "200:3")
    else:
        page.keyboard.press("Control+g")
        dialog(page, "转到行")
        answer(page, "go", "200:3")
    a = wait_for(lambda: (lambda x: x if x["srcCursor"] == 199 else None)(Postil.active(page)), what="转到第 200 行")
    assert a["mode"] == "source" and a["srcCol"] == 2, a
    wait_for(lambda: "行 200，列 3" in page.evaluate("() => window.__postil.status()"), what="状态栏行列")
    assert page.evaluate("() => !!document.querySelector('.doc.active .cm-line.cm-flash')")
    page.click("#sb-pos")
    d = dialog(page, "转到行")
    assert d["input"] == "200", d
    answer(page, "cancel")
    close_doc(page, p)


def perf_doc(target: int, tag: str) -> str:
    out, size, i = [], 0, 0
    while size < target:
        i += 1
        blk = f"## {tag} {i}\n\n{tag} 第 {i} 段，Postil editor performance filler text，用来撑开篇幅的正文。\n\n- 列表项 {i}\n- 列表项 {i}b\n\n"
        if i % 10 == 0:
            blk += f"```js\nconst x{i} = {i};\nconsole.log(x{i});\n```\n\n"
        out.append(blk)
        size += len(blk.encode("utf-8"))
    return "".join(out)


PERF_TYPE = r"""async (n) => { const ed = window.__postil.mgr.active().view.editor; const v = ed.view; const out = [];
  for (let i = 0; i < n; i++) {
    const p = v.state.selection.main.head; const t0 = performance.now();
    v.dispatch({ changes: { from: p, insert: 'a' }, selection: { anchor: p + 1 }, userEvent: 'input.type' });
    void v.contentDOM.offsetHeight; out.push(performance.now() - t0);
    await new Promise((r) => requestAnimationFrame(r));
  }
  out.sort((a, b) => a - b); return { p50: out[Math.floor(n / 2)], p95: out[Math.floor(n * 0.95)], max: out[n - 1] }; }"""


@case("性能：1MB 文档每输入一个字符 P95 ≤ 16ms")
def t_perf_source(app: Postil):
    page = main_page(app)
    p = write_text("perf-1mb.md", perf_doc(1024 * 1024, "一兆"))
    open_doc(app, page, p, "source")
    put(page, 5000, 0)
    r = page.evaluate(PERF_TYPE, 60)
    METRICS["1MB 文档：输入一个字符（ms，P50 / P95 / 最大）"] = [round(r["p50"], 2), round(r["p95"], 2), round(r["max"], 2)]
    close_doc(page, p)
    assert r["p95"] <= 16, r
    return f"输入 P95 {r['p95']:.1f}ms"


@case("性能：100KB 文档的普通输入和列表结构变化分别在 ≤ 300ms 内更新预览")
def t_perf_split(app: Postil):
    page = main_page(app)
    source = perf_doc(100 * 1024, "十万")
    edit_line = 400
    assert source.splitlines()[edit_line].startswith("- ")
    following_line = source.splitlines().index("## 十万 55") + 2
    cases = {}
    for title, col, expected_tag in (("列表转段落", 0, "P"), ("保留列表", 6, "UL")):
        p = write_text(f"perf-100kb-{col}.md", source)
        open_doc(app, page, p, "split")
        put(page, edit_line, col)
        res = []
        for k in range(5):
            # 连续输入 5 个字（间隔 40ms），从最后一个字起计时到预览更新完
            r = page.evaluate("""async ([line, nextLine]) => {
              const v = window.__postil.mgr.active().view, ed = v.editor, seq = v.renderSeq;
              const edited = `[data-line="${line}"]`, unchanged = `p[data-line="${nextLine}"]`;
              const nextParagraph = v.content.querySelector(unchanged);
              for (let i = 0; i < 5; i++) {
                ed.replaceSelection('字', 'input.type');
                if (i < 4) await new Promise(r => setTimeout(r, 40));
              }
              const t0 = performance.now();
              while (v.renderSeq === seq && performance.now() - t0 < 3000) await new Promise(r => setTimeout(r, 2));
              const ms = performance.now() - t0;
              const block = v.content.querySelector(edited);
              return {ms, count: v.renderSeq - seq, tag: block?.tagName, text: block?.textContent,
                      reused: !!nextParagraph && v.content.querySelector(unchanged) === nextParagraph};
            }""", [edit_line, following_line])
            assert r["count"] == 1, ("连续输入时只刷新一次", title, r)
            assert r["tag"] == expected_tag and "字" * ((k + 1) * 5) in r["text"], (title, r)
            assert r["reused"], ("未改动的后一节正文应复用原节点", title, r)
            res.append(r["ms"])
            time.sleep(0.2)
        cases[title] = res
        close_doc(page, p)
    METRICS["100KB 文档：停止输入到预览更新（ms，首轮 / 中位 / 最大）"] = {
        title: [round(values[0]), round(sorted(values)[2]), round(max(values))] for title, values in cases.items()
    }
    assert all(max(values) <= 300 for values in cases.values()), cases
    return "，".join(f"{title}首轮 {values[0]:.0f}ms" for title, values in cases.items())


@case("进程空闲时：日志里没有前端错误")
def t_no_errors(app: Postil):
    log = app.log_text()
    bad = [l for l in log.splitlines() if ("[js-error]" in l or "[error]" in l) and not any(e in l for e in EXPECTED_LOG)]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f3-"))
    global WORK, DATA
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    shutil.rmtree(work / "docs", ignore_errors=True)
    DATA = data
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        t_editor(app)
        if not app.alive():
            raise SystemExit("应用没有启动")
        for t in (t_gbk_crlf, t_keep_format, t_conflict, t_merge_auto, t_merge_conflicts, t_merge_edges,
                  t_merge_save_review, t_merge_ui_review, t_merge_raw_review,
                  t_unmappable, t_convert, t_close_prompt, t_split, t_replace,
                  t_autosave, t_readonly, t_windows, t_goto, t_perf_source, t_perf_split, t_crash, t_orphans, t_no_errors):
            if not app.alive():
                app.launch()
                main_page_after_restart(app)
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
