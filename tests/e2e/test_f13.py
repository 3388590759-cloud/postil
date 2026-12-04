"""F13 设置、快捷键、欢迎文档与帮助（0.5 范围 ◐）端到端测试。

覆盖：
- F13-01：首次无参数启动自动打开内置《欢迎使用 Postil.md》；全渲染能力与两条示例批注精确锚定；
  批注交互（应用修改建议 / 撤销 / 复制提示词）；文末「一键配置 AI 工具」「设为默认打开方式」按钮；
  第三方文档伪造按钮安全拦截；关闭后重启不重复强制打开；帮助菜单再打开与重置欢迎文档（保留用户修改 vs 显式重置）
- F13-02（0.5）：F1 与帮助菜单打开默认快捷键一览（覆盖 PRD §9.3）
- F13-03：Ctrl+, 打开图形设置，Ctrl+Shift+, 打开 settings.json，保存与外部修改热生效
- §6.4：正式「关于 Postil」对话框含版本号、许可证、数据目录与一页纸隐私说明
- 导出干净性：欢迎文档导出单文件 HTML 不含交互按钮与批注标记
- 首次启动传文件参数时直接打开目标文件，不强行弹出欢迎文档

用法：
  python -X utf8 tests/e2e/test_f13.py [--exe host/target/release/postil.exe] [--work <临时目录>]
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
import traceback
import winreg
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import ROOT, Postil, wait_for  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []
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
        return run
    return deco


def delete_tree(root, path):
    try:
        k = winreg.OpenKey(root, path, 0, winreg.KEY_ALL_ACCESS)
    except OSError:
        return
    while True:
        try:
            sub = winreg.EnumKey(k, 0)
        except OSError:
            break
        delete_tree(root, path + "\\" + sub)
    winreg.CloseKey(k)
    try:
        winreg.DeleteKey(root, path)
    except OSError:
        pass


def open_menu_item(page, label_contains: str):
    wait_for(lambda: page.evaluate("() => !document.getElementById('menu').hidden"), what="弹出菜单")
    ok = page.evaluate("""(needle) => {
      const items = [...document.querySelectorAll('#menu .menu-item')];
      const hit = items.find((x) => (x.querySelector('.menu-text')?.textContent || '').includes(needle));
      if (!hit) return null;
      hit.click();
      return hit.querySelector('.menu-text')?.textContent || true;
    }""", label_contains)
    assert ok, f"菜单里找不到「{label_contains}」"
    return ok


def open_help_menu(page):
    page.click("#menu-btn")
    open_menu_item(page, "帮助…")
    return wait_for(
        lambda: page.evaluate(
            "() => !document.getElementById('menu').hidden && [...document.querySelectorAll('#menu .menu-item .menu-text')].map(x => x.textContent)"
        ),
        what="帮助子菜单",
    )


# ---------------------------------------------------------------------------
@case("F13-01 首次启动自动打开内置欢迎文档：全渲染能力 + 两条示例批注精确锚定")
def t_first_launch_welcome(app: Postil):
    app.launch()
    page = next(iter(app.windows(1, timeout=20).values()))
    a = Postil.wait_loaded(page, "欢迎使用 Postil.md")
    assert a["h1"] == "欢迎使用 Postil", a
    assert a["mode"] == "read" and a["kind"] == "markdown", a

    # 欢迎文档标识类与文末两个按钮
    assert page.evaluate("() => document.querySelector('.doc.active').classList.contains('is-welcome')") is True
    acts = page.evaluate("() => [...document.querySelectorAll('.doc.active [data-welcome-act]')].map(b => [b.dataset.welcomeAct, b.textContent.trim()])")
    assert acts == [["setup-ai", "一键配置 AI 工具"], ["set-default", "设为默认打开方式"]], acts

    # 覆盖全部 0.5 渲染能力：front matter、提示卡片、Mermaid、KaTeX、代码块、表格、任务列表、本地图片、脚注、折叠块
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.doc.active .mermaid-block svg').length") >= 1, what="Mermaid 渲染")
    img_w = wait_for(lambda: page.evaluate("() => { const i = document.querySelector('.doc.active .content img'); return i && i.complete && i.naturalWidth; }"), what="内置演示图片加载")
    assert img_w >= 128, img_w
    feats = page.evaluate("""() => ({
      fm: document.querySelectorAll('.doc.active details.front-matter').length,
      callouts: document.querySelectorAll('.doc.active .callout').length,
      katex: document.querySelectorAll('.doc.active .katex').length,
      code: document.querySelectorAll('.doc.active .code-block').length,
      tables: document.querySelectorAll('.doc.active .table-wrap table').length,
      tasks: document.querySelectorAll('.doc.active input[type="checkbox"]').length,
      footnotes: document.querySelectorAll('.doc.active .footnotes').length,
      details: document.querySelectorAll('.doc.active details:not(.front-matter)').length,
    })""")
    for k, v in feats.items():
        assert v >= 1, (k, feats)

    # 两条示例批注全部加载、精确定位，且在默认窗宽下右侧批注栏可见
    cm = wait_for(lambda: (lambda c: c if c and len(c["comments"]) == 2 and all(x["located"] for x in c["comments"]) else None)(page.evaluate("() => window.__postil.comments()")), what="两条示例批注定位")
    assert cm["counts"]["open"] == 2 and cm["counts"]["lost"] == 0, cm["counts"]
    c1, c2 = cm["comments"]
    assert c1["kind"] == "comment" and c1["priority"] == "must" and c1["exact"] is True and c1["replies"] == 1, c1
    assert c2["kind"] == "suggestion" and c2["priority"] == "should" and c2["exact"] is True, c2
    assert cm["rail"]["on"] is True, cm["rail"]
    return f"2 条示例批注精确锚定，图片 {img_w}px"


@case("F13-01 示例批注交互：一键应用修改建议与 Ctrl+Z 撤销 + 复制提示词")
def t_welcome_comments_interaction(app: Postil):
    page = next(iter(app.windows(1).values()))
    # 应用第二条修改建议
    ok = page.evaluate("() => window.__postil.cm().applySuggestion('c_welcome_02')")
    assert ok is True
    wait_for(lambda: Postil.active(page)["dirty"] is True, what="应用建议后进入未保存状态")
    assert "在 Postil 里审阅 AI 文档时，可以选中原文添加批注，再把意见交给 AI。直接点击右侧第二张卡片" in page.evaluate("() => window.__postil.mgr.active().view.text()")
    cm_after = page.evaluate("() => window.__postil.comments()")
    assert cm_after["counts"]["open"] == 1 and cm_after["counts"]["resolved"] == 1, cm_after["counts"]

    # 撤销应用：回到未改源码、两条批注均待处理
    assert page.evaluate("() => window.__postil.cm().undo()") is True
    wait_for(lambda: page.evaluate("() => window.__postil.comments().counts.open") == 2, what="撤销后两条批注恢复待处理")
    assert "传统人工拷贝" in page.evaluate("() => window.__postil.mgr.active().view.text()")
    assert Postil.active(page)["dirty"] is False


@case("F13-01 欢迎文档文末两按钮（一键配置 AI 工具、设为默认打开方式）与第三方文档防伪造拦截")
def t_welcome_buttons_and_security(app: Postil):
    page = next(iter(app.windows(1).values()))
    # 内存剪贴板，避免污染系统剪贴板
    page.evaluate("""() => {
      window.__clip = '';
      window.__postil.useTextClipboard({ writeText: async (t) => { window.__clip = t; } });
    }""")

    # 1. 点击文末「一键配置 AI 工具」
    page.click(".doc.active [data-welcome-act='setup-ai']")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="配置 AI 工具对话框")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.ai-tool-row').length === 5"), what="加载 5 个 AI 工具配置状态")
    dlg = page.evaluate("() => window.__postil.dialog()")
    assert dlg["kind"] == "ai-setup" and "配置 AI 工具" in dlg["title"], dlg
    assert "复制为提示词" in dlg["bodyText"] and "Claude Code" in dlg["bodyText"] and "MCP" in dlg["bodyText"], dlg["bodyText"]
    assert "copy" in dlg["buttons"], dlg["buttons"]
    # 点击「复制当前批注为提示词」直接生成并复制提示词
    page.evaluate("() => window.__postil.answer('copy')")
    clip = wait_for(lambda: page.evaluate("() => window.__clip"), what="复制示例提示词")
    assert "欢迎使用 Postil.md" in clip and "c_welcome_01" in clip and "c_welcome_02" in clip, clip[:200]
    page.evaluate("() => window.__postil.useTextClipboard(null)")

    # 2. 点击文末「设为默认打开方式」：首次点击写入隔离注册表根
    assoc_root = app.env()["POSTIL_ASSOC_ROOT"]
    page.click(".doc.active [data-welcome-act='set-default']")
    wait_for(lambda: "已注册" in page.evaluate("() => document.getElementById('toast').textContent"), what="注册文件关联提示")
    k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{assoc_root}\RegisteredApplications")
    assert winreg.QueryValueEx(k, "Postil")[0].endswith(r"\Postil\Capabilities")
    winreg.CloseKey(k)
    # 再次点击：弹出文件关联管理菜单，选择取消文件关联
    page.click(".doc.active [data-welcome-act='set-default']")
    open_menu_item(page, "取消文件关联")
    wait_for(lambda: "已取消文件关联" in page.evaluate("() => document.getElementById('toast').textContent"), what="取消文件关联提示")

    # 3. 安全回归：外部普通 Markdown 伪造同样的按钮，不能激活任何欢迎动作
    untrusted = WORK / "docs" / "untrusted.md"
    untrusted.parent.mkdir(parents=True, exist_ok=True)
    untrusted.write_text(
        "# 外部文档\n\n"
        "<div class=\"welcome-actions\">\n"
        "  <button type=\"button\" class=\"welcome-btn\" data-welcome-act=\"setup-ai\">伪造 AI 按钮</button>\n"
        "  <button type=\"button\" class=\"welcome-btn\" data-welcome-act=\"set-default\">伪造关联按钮</button>\n"
        "</div>\n",
        encoding="utf-8",
    )
    app.send(str(untrusted))
    Postil.wait_loaded(page, "untrusted.md")
    assert page.evaluate("() => document.querySelector('.doc.active').classList.contains('is-welcome')") is False
    page.click(".doc.active [data-welcome-act='setup-ai']")
    time.sleep(0.25)
    assert page.evaluate("() => window.__postil.dialog()") is None, "第三方文档不得触发 AI 配置对话框"
    page.click(".doc.active [data-welcome-act='set-default']")
    time.sleep(0.25)
    try:
        winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{assoc_root}\Classes\Postil.Markdown")
        raise AssertionError("第三方文档不得触发文件关联写入")
    except FileNotFoundError:
        pass
    # 关掉外部测试文档回到欢迎文档
    page.keyboard.press("Control+W")
    Postil.wait_loaded(page, "欢迎使用 Postil.md")


@case("F13-01 导出欢迎文档成离线 HTML：自动剔除文末交互按钮与批注标记")
def t_welcome_export_clean(app: Postil):
    page = next(iter(app.windows(1).values()))
    html = page.evaluate("() => window.__postil.buildExportHtml()")
    assert isinstance(html, str) and len(html) > 500, "应能生成导出 HTML"
    assert "欢迎使用 Postil" in html
    body = html.split("<body", 1)[1] if "<body" in html else html
    assert "data-welcome-act" not in html and "welcome-actions" not in body, "导出的 HTML 正文不应包含交互按钮"
    assert "cmt-ins" not in body


@case("F13-01 帮助菜单：常规再打开保留用户改动，重置欢迎文档恢复原文与示例批注")
def t_help_menu_and_reset(app: Postil):
    page = next(iter(app.windows(1).values()))
    items = open_help_menu(page)
    for need in ("欢迎文档", "重置欢迎文档…", "快捷键一览…", "配置 AI 工具…", "打开设置文件", "关于 Postil 与隐私说明…"):
        assert need in items, (need, items)
    page.keyboard.press("Escape")

    # 编辑并保存欢迎文档，并删掉一条批注
    wpath = Path(page.evaluate("() => window.__postil.paths().welcome"))
    orig_text = wpath.read_text(encoding="utf-8")
    wpath.write_text("# 用户改动过的欢迎文档\n\n保留我的笔记。\n", encoding="utf-8")
    wait_for(lambda: Postil.active(page)["h1"] == "用户改动过的欢迎文档", what="外部编辑后重载")
    assert page.evaluate("() => window.__postil.cm().remove('c_welcome_01')") is True
    wait_for(lambda: page.evaluate("() => window.__postil.comments().counts.open") == 1, what="删除 1 条示例批注")

    # 生成一个审阅文件并模拟 AI 勾上 [x]
    rev_path = wpath.with_name("欢迎使用 Postil.review.md")
    rev_path.write_text("---\npostil-review: 1\nfile: 欢迎使用 Postil.md\n---\n\n- [x] **c_welcome_01** 已处理\n", encoding="utf-8")

    # 关闭欢迎文档标签，再从「帮助… → 欢迎文档」打开：用户改动必须完整保留
    page.keyboard.press("Control+W")
    wait_for(lambda: Postil.active(page) is None, what="关闭后回到起始页")
    open_help_menu(page)
    open_menu_item(page, "欢迎文档")
    a = Postil.wait_loaded(page, "欢迎使用 Postil.md")
    assert a["h1"] == "用户改动过的欢迎文档", a

    # 再切到源码制造未保存修改，测试有未保存草稿时重置欢迎文档能干净丢弃草稿并恢复原文
    page.evaluate("() => window.__postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => !!window.__postil.editor()"), what="欢迎文档编辑器就绪")
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.editor.replaceText('# 未保存草稿\\n'); }")
    wait_for(lambda: Postil.active(page)["dirty"] is True, what="进入未保存状态")
    page.evaluate("() => window.__postil.setMode('read')")

    # 从「帮助… → 重置欢迎文档…」确认重置：恢复内置原文、两条示例批注、清脏状态并清掉旧审阅文件
    open_help_menu(page)
    open_menu_item(page, "重置欢迎文档…")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="重置确认对话框")
    assert "重置欢迎文档" in dlg["title"], dlg
    page.evaluate("() => window.__postil.answer('reset')")
    wait_for(lambda: (Postil.active(page) or {}).get("h1") == "欢迎使用 Postil" and Postil.active(page)["dirty"] is False, what="重置后恢复标题并清除未保存状态")
    cm = wait_for(lambda: (lambda c: c if c and c["counts"]["open"] == 2 and c["counts"]["lost"] == 0 else None)(page.evaluate("() => window.__postil.comments()")), what="重置后恢复 2 条示例批注")
    assert not rev_path.exists(), "重置时应清除旧审阅文件"
    assert wpath.read_text(encoding="utf-8") == orig_text
    return f"恢复 {cm['counts']['open']} 条批注"


@case("F13-02（0.5）快捷键一览：F1 呼出，覆盖 PRD §9.3 默认快捷键，Esc 关闭")
def t_shortcuts_dialog(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.keyboard.press("F1")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="快捷键一览对话框")
    assert dlg["kind"] == "shortcuts" and "快捷键一览" in dlg["title"], dlg
    body = dlg["bodyText"]
    for kbd in ("Ctrl+E", "Ctrl+\\", "Ctrl+B", "Ctrl+O", "Ctrl+N", "Ctrl+W", "Ctrl+Shift+T", "Ctrl+Alt+M", "Ctrl+Shift+C", "Ctrl+Shift+I", "Ctrl+P", "Ctrl+F", "Ctrl+H", "Ctrl+,", "F1"):
        assert kbd in body, (kbd, body[:200])
    page.keyboard.press("Escape")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"), what="Esc 关闭快捷键对话框")


@case("F13-03 JSON 设置通道：保存与外部修改热生效，语法错保留旧设置")
def t_settings_json_channel(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.keyboard.press("Control+Shift+,")
    a = Postil.wait_loaded(page, "settings.json")
    assert a["kind"] == "code", a
    sp = Path(page.evaluate("() => window.__postil.paths().settings"))
    assert sp.is_file()
    raw = json.loads(sp.read_text(encoding="utf-8"))
    assert raw["general"]["language"] == "system", raw

    # 切到源码编辑 settings.json 并 Ctrl+S 保存 → 外观和编辑器设置立即生效
    page.evaluate("() => window.__postil.setMode('source')")
    wait_for(lambda: page.evaluate("() => !!window.__postil.editor()"), what="编辑器就绪")
    new_cfg = json.dumps({
        "general": {"language": "en"},
        "editor": {"wordWrap": False, "autoSave": "off", "autoSaveDelay": 1000},
        "comments": {"author": "测试作者", "promptTemplate": ""},
        "follow": {"autoReload": True},
        "appearance": {"theme": "postil", "scheme": "dark", "contentWidth": 960, "freezeFirstColumn": False},
    }, ensure_ascii=False, indent=2) + "\n"
    page.evaluate("(t) => { const v = window.__postil.mgr.active().view; v.editor.replaceText(t); }", new_cfg)
    page.keyboard.press("Control+S")
    wait_for(lambda: page.evaluate("() => window.__postil.appearance().scheme") == "dark", what="保存 settings.json 后暗色立即生效")
    ap = page.evaluate("() => window.__postil.appearance()")
    st = page.evaluate("() => window.__postil.settings()")
    assert ap["width"] == 960 and st["editor"]["wordWrap"] is False and st["general"]["language"] == "en", (ap, st)
    assert app.debug_state(page)["windows"][0]["theme"] == "Dark"

    # 故意写非法 JSON 保存 → 报错提示，且当前内存有效设置不被破坏
    page.evaluate("() => { const v = window.__postil.mgr.active().view; v.editor.replaceText('{ broken json'); }")
    page.keyboard.press("Control+S")
    wait_for(lambda: "Invalid settings.json" in page.locator("#toast").inner_text(), what="英文非法 JSON 错误提示")
    assert page.evaluate("() => window.__postil.appearance().scheme") == "dark"
    assert page.evaluate("() => window.__postil.appearance().width") == 960
    # 恢复源码里的合法状态，并验证外部改写磁盘 settings.json（改回亮色 860）→ 文件监视重载并热生效
    restored = json.dumps({
        "general": {"language": "system"},
        "editor": {"wordWrap": True, "autoSave": "off", "autoSaveDelay": 1000},
        "comments": {"author": "", "promptTemplate": ""},
        "follow": {"autoReload": True},
        "appearance": {"theme": "postil", "scheme": "light", "contentWidth": 860, "freezeFirstColumn": False},
    }, ensure_ascii=False, indent=2) + "\n"
    sp.write_text(restored, encoding="utf-8")
    wait_for(lambda: page.evaluate("() => window.__postil.appearance().scheme") == "light" and page.evaluate("() => window.__postil.appearance().width") == 860, what="外部修改 settings.json 热生效")
    page.keyboard.press("Control+W")


@case("F13-03/04 图形设置跨组搜索、写入 JSON、双语热切换及跨窗口草稿保护")
def t_graphical_settings_locale(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.evaluate("() => __postil.run('welcome')")
    Postil.wait_loaded(page, "欢迎使用 Postil.md")
    page.locator(".is-welcome:visible .content img").first.press("Enter")
    page.get_by_role("dialog", name="查看大图").wait_for()
    page.keyboard.press("Escape")
    page.keyboard.press("Control+,")
    ui = page.locator(".dlg-settings")
    ui.wait_for()
    assert ui.locator(".f13-nav button").count() == 10
    ui.locator(".f13-search").fill("快照保留天数")
    retention = ui.locator("#setting-follow-snapshotDays")
    assert retention.count() == 1
    retention.fill("67")
    retention.press("Tab")
    wait_for(lambda: page.evaluate("() => __postil.settings().follow.snapshotDays") == 67, what="设置写回")
    ui.locator(".f13-search").fill("")
    page.keyboard.press("Escape")

    src = WORK / "F13-locale-draft.md"
    src.write_text("# Draft\n\nA draft in the second window.\n", encoding="utf-8")
    page.evaluate("(path) => __TAURI__.core.invoke('open_paths', { items: [{path}], newWindow: true })", str(src))
    second = next(p for label, p in app.windows(2).items() if label != page.evaluate("() => __postil.label"))
    Postil.wait_loaded(second, src.name)
    second.evaluate("() => __postil.setMode('source')")
    wait_for(lambda: second.evaluate("() => !!__postil.editor()"), what="第二窗口源码")
    second.evaluate("() => __postil.mgr.active().view.editor.replaceText('# Draft\\n\\nUnsaved English text.')")

    page.keyboard.press("Control+,")
    ui.locator("#setting-general-language").select_option("en")
    wait_for(lambda: second.evaluate("() => document.documentElement.lang") == "en", what="英语同步到第二个窗口")
    assert page.locator("#menu-btn").get_attribute("aria-label") == "Menu"
    assert ui.locator(".dlg-title").inner_text() == "Settings"
    assert ui.locator(".f13-search").get_attribute("placeholder") == "Search settings…"
    assert second.evaluate("() => __postil.editor().dirty && __postil.editor().text.includes('Unsaved English text.')")
    settings_path = Path(page.evaluate("() => __postil.paths().settings"))
    actual = json.loads(settings_path.read_text(encoding="utf-8"))
    assert actual["general"]["language"] == "en" and actual["follow"]["snapshotDays"] == 67, actual
    ui.screenshot(path=str(WORK / "settings-en.png"))
    page.keyboard.press("Escape")
    page.evaluate("() => __postil.run('welcome')")
    Postil.wait_loaded(page, "Welcome to Postil.md")
    assert page.locator(".doc.active .welcome-btn").count() == 2 or page.locator(".is-welcome:visible .welcome-btn").count() == 2
    wait_for(lambda: len(page.evaluate("() => __postil.cm().list")) == 2, what="英文欢迎文档内置批注")
    assert "Welcome to Postil" in page.evaluate("() => __postil.active().h1")
    page.locator(".is-welcome:visible .content img").first.press("Enter")
    viewer = page.get_by_role("dialog", name="Image Viewer")
    viewer.get_by_role("button", name="Zoom In", exact=True).wait_for()
    page.keyboard.press("Escape")
    page.evaluate("() => __postil.setSettings({general:{language:'zh-CN'},follow:{snapshotDays:30}})")
    wait_for(lambda: second.evaluate("() => document.documentElement.lang") == "zh-CN", what="恢复中文")
    second.keyboard.press("Control+S")
    wait_for(lambda: not second.evaluate("() => __postil.editor().dirty"), what="保存测试草稿")
    second.keyboard.press("Control+W")
    second.keyboard.press("Control+W")
    app.windows(1)


@case("F13-02/06 预设、自定义与冲突提示，键位显示和命令面板一致")
def t_shortcut_settings_palette(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.evaluate("() => { __postil.run('keySettings'); }")
    ui = page.locator(".dlg-settings")
    ui.wait_for()
    preset = ui.locator("#setting-keys-preset")
    assert [v.get_attribute("value") for v in preset.locator("option").all()] == ["postil", "notepadpp", "vscode", "typora"]
    preset.select_option("notepadpp")
    wait_for(lambda: "Ctrl+Alt+S" in ui.locator("[data-command='saveAs']").inner_text(), what="Notepad++ 预设")
    preset.select_option("typora")
    wait_for(lambda: "Ctrl+/" in ui.locator("[data-command='toggleSource']").inner_text(), what="Typora 预设")
    preset.select_option("vscode")
    wait_for(lambda: "F1" in ui.locator("[data-command='palette']").inner_text(), what="VS Code 预设")
    row = ui.locator("[data-command='newTab']")
    row.get_by_role("button", name="添加快捷键：新建标签").click()
    page.keyboard.press("Control+O")
    assert "已分配" in ui.locator(".f13-status").inner_text()
    page.keyboard.press("Control+Alt+.")
    wait_for(lambda: "Ctrl+Alt+." in row.inner_text(), what="保存自定义键位")
    row.get_by_role("button", name="移除 新建标签 的 Ctrl+N").click()
    wait_for(lambda: "Ctrl+N" not in row.inner_text(), what="删除原键位")
    page.keyboard.press("Escape")

    before = page.locator("#tabs .tab").count()
    page.keyboard.press("Control+N")
    assert page.locator("#tabs .tab").count() == before
    page.keyboard.press("Control+Alt+.")
    wait_for(lambda: page.locator("#tabs .tab").count() == before + 1, what="执行自定义快捷键")
    page.keyboard.press("F1")
    palette = page.locator(".dlg-palette")
    palette.wait_for()
    palette.locator(".f13-search").fill("newTab")
    assert "Ctrl+Alt+." in palette.locator("[role='option']").first.inner_text()
    palette.screenshot(path=str(WORK / "palette-zh.png"))
    page.keyboard.press("Enter")
    wait_for(lambda: page.locator("#tabs .tab").count() == before + 2, what="命令面板回车执行")

    # 从 JSON 删除整个键位配置，前端不能残留旧绑定。
    path = Path(page.evaluate("() => __postil.paths().settings"))
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw.pop("keys", None)
    path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    wait_for(lambda: page.evaluate("() => __postil.settings().keys.preset") == "postil", what="回退默认预设")
    assert not page.evaluate("() => __postil.settings().keys.bindings.newTab")
    page.keyboard.press("Control+Shift+P")
    palette.wait_for()
    palette.locator(".f13-search").fill("no-such-postil-command")
    assert palette.locator(".f13-muted[role='status']").inner_text() == "没有匹配的命令"
    page.keyboard.press("Escape")


@case("F13-05 键盘菜单、无障碍名称和高对比度，界面字号独立于文档")
def t_accessibility(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.evaluate("() => __postil.run('welcome')")
    Postil.wait_loaded(page, "欢迎使用 Postil.md")
    button = page.locator("#menu-btn")
    button.focus()
    page.keyboard.press("Enter")
    page.keyboard.press("Home")
    assert page.evaluate("() => document.activeElement.getAttribute('role')") == "menuitem"
    page.keyboard.press("End")
    assert "关于 Postil" in page.evaluate("() => document.activeElement.textContent")
    page.keyboard.press("Escape")
    assert button.evaluate("(el) => el === document.activeElement")
    image = page.locator(".is-welcome:visible .content img").first
    image.focus()
    page.keyboard.press("Enter")
    lightbox = page.locator(".lightbox")
    lightbox.wait_for()
    page.keyboard.press("Tab")
    assert lightbox.evaluate("(el) => el.contains(document.activeElement) && document.activeElement.matches('button')")
    page.keyboard.press("Escape")
    assert image.evaluate("(el) => el === document.activeElement")
    zoom = page.locator(".is-welcome:visible").evaluate("(el) => el.style.getPropertyValue('--zoom')")
    page.evaluate("() => __postil.setSettings({appearance:{uiScale:150}})")
    assert page.locator("html").evaluate("(el) => el.style.getPropertyValue('--ui-scale')") == "1.5"
    assert page.locator(".is-welcome:visible").evaluate("(el) => el.style.getPropertyValue('--zoom')") == zoom
    page.emulate_media(forced_colors="active")
    assert page.evaluate("() => matchMedia('(forced-colors: active)').matches")
    page.keyboard.press("Control+,")
    ui = page.locator(".dlg-settings")
    ui.wait_for()
    assert ui.locator(".f13-search").evaluate("(el) => el === document.activeElement")
    ui.screenshot(path=str(WORK / "settings-high-contrast.png"))
    page.keyboard.press("Escape")
    page.emulate_media(forced_colors="none")
    page.evaluate("() => __postil.setSettings({appearance:{uiScale:100},general:{language:'system'}})")


@case("F13-05 大字号下标签及状态栏文字完整，窄窗可操作缩放")
def t_scaled_chrome(app: Postil):
    page = next(iter(app.windows(1).values()))
    doc = WORK / "长文件名用于验证大字号下的标签及状态栏.mdx"
    doc.write_text("# 只读样例\n\n状态栏包含编码、只读徽章、跟随和缩放。\n", encoding="utf-8")
    app.send(str(doc))
    Postil.wait_loaded(page, doc.name)
    assert page.locator("#tabs .tab").count() >= 2
    cdp = page.context.new_cdp_session(page)
    try:
        for width in (520, 900):
            cdp.send("Emulation.setDeviceMetricsOverride", {
                "width": width, "height": 360, "deviceScaleFactor": 2, "mobile": False,
            })
            for percent in (100, 150, 200):
                page.evaluate("uiScale => __postil.setSettings({appearance: {uiScale}})", percent)
                report = page.evaluate("""() => {
                  const tabs = document.querySelector('#tabs');
                  const label = tabs.querySelector('.tab.active .tab-title');
                  const status = document.querySelector('#statusbar');
                  const fits = (el, parent) => {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    const box = range.getBoundingClientRect();
                    const top = parent.getBoundingClientRect().top + parent.clientTop;
                    return el.textContent.length > 0 && box.top >= top - 1 &&
                      box.bottom <= top + parent.clientHeight + 1;
                  };
                  return {
                    width: innerWidth,
                    rows: [document.querySelector('#tabbar').offsetHeight, status.offsetHeight],
                    tab: fits(label, tabs),
                    status: ['#sb-enc','#sb-ro','#sb-follow','#sb-zoom'].map(selector => {
                      const item = status.querySelector(selector);
                      item.scrollIntoView({block: 'nearest', inline: 'nearest'});
                      return fits(item, status);
                    }),
                  };
                }""")
                assert report == {"width": width, "rows": [38 * percent // 100, 26 * percent // 100],
                                  "tab": True, "status": [True] * 4}, (width, percent, report)

        cdp.send("Emulation.setDeviceMetricsOverride", {
            "width": 520, "height": 360, "deviceScaleFactor": 2, "mobile": False,
        })
        zoom = page.locator("#sb-zoom")
        page.keyboard.press("Control+=")
        assert zoom.inner_text() != "100%"
        zoom.click()
        assert zoom.inner_text() == "100%"
        page.keyboard.press("Control+=")
        assert zoom.inner_text() != "100%"
        zoom.focus()
        zoom.press("Enter")
        assert zoom.inner_text() == "100%"
    finally:
        cdp.send("Emulation.clearDeviceMetricsOverride")
        cdp.detach()
        page.evaluate("() => __postil.setSettings({appearance: {uiScale: 100}})")
        page.keyboard.press("Control+w")


@case("F13-03 隐私设置阻止远程图片与外部链接，保留文档内容和本地图片")
def t_privacy_controls(app: Postil):
    page = next(iter(app.windows(1).values()))
    path = WORK / "F13-privacy.md"
    source = (
        "# Privacy check\n\n![Remote sample](https://localhost.invalid/sample.png)\n\n"
        '<img alt="Remote set" srcset="https://localhost.invalid/set.png 1x">\n\n'
        "[Remote link](https://localhost.invalid/link)\n\n![Local sample](F13-local.png)\n"
    )
    path.write_text(source, encoding="utf-8")
    shutil.copyfile(ROOT / "host" / "icons" / "128x128.png", path.with_name("F13-local.png"))
    page.evaluate("() => __postil.setSettings({privacy:{remoteImages:false,externalLinks:'block'}})")
    page.evaluate("(path) => __TAURI__.core.invoke('open_paths', { items:[{path}] })", str(path))
    Postil.wait_loaded(page, path.name)
    assert page.locator("img[alt='Remote sample']").get_attribute("src") is None
    assert page.locator("img[alt='Remote set']").get_attribute("srcset") is None
    wait_for(lambda: page.locator("img[alt='Local sample']").evaluate("(img) => img.naturalWidth") > 0, what="本地图加载")
    page.get_by_role("link", name="Remote link").click()
    wait_for(lambda: "已阻止" in page.locator("#toast").inner_text(), what="外链策略提示")
    assert path.read_text(encoding="utf-8") == source
    page.evaluate("() => __postil.setSettings({privacy:{remoteImages:true,externalLinks:'direct'}})")


@case("V0.5.0 普通文档的 welcome-actions 正文可查找、批注及导出")
def t_normal_doc_export(app: Postil):
    import fitz
    from PIL import Image, ImageChops
    p = next(iter(app.windows(1).values()))
    doc = WORK / "docs" / "enrolment.md"
    marker = "Registration closes in September."
    raw = f'# Dates\n\n<div class="welcome-actions"><p>{marker}</p></div>\n'
    doc.write_text(raw, encoding="utf8")
    app.send(str(doc))
    Postil.wait_loaded(p, doc.name)
    p.keyboard.press("Control+f")
    p.locator("#find-input").fill(marker)
    wait_for(lambda: p.evaluate("() => window.__postil.find().count") == 1)
    p.keyboard.press("Escape")
    quote = p.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      const r = new Range();
      r.selectNodeContents(v.content.querySelector('.welcome-actions p'));
      return v.cmts.anchorForRange(r)?.anchor?.quote;
    }""")
    assert quote == marker, quote
    stats = Postil.active(p)["stats"]
    p.evaluate("() => window.__postil.useExportClipboard(() => {})")
    rich = p.evaluate("() => window.__postil.exportRich()")
    assert marker in rich["html"] and marker in rich["text"]
    html = doc.with_suffix(".html")
    pdf = doc.with_suffix(".pdf")
    assert p.evaluate("s => window.__postil.exportHtml(s)", str(html))
    assert marker in html.read_text(encoding="utf8")
    assert p.evaluate("s => window.__postil.exportPdf(s)", str(pdf))
    with fitz.open(pdf) as saved:
        assert marker in "".join(pg.get_text() for pg in saved)
    def image(path):
        assert p.evaluate("s => window.__postil.exportLongImage({scope:'all',dest:'file',path:s})", str(path))
        with Image.open(path) as im:
            return im.convert("RGB")
    rendered = image(doc.with_suffix(".png"))
    doc.write_text(raw.replace("welcome-actions", "ordinary"), encoding="utf8")
    wait_for(lambda: p.locator(".doc.active .ordinary p").count())
    expected = image(doc.with_name("ordinary.png"))
    assert rendered.size == expected.size and ImageChops.difference(rendered, expected).getbbox() is None
    assert Postil.active(p)["stats"] == stats
    p.keyboard.press("Control+w")



@case("设置回归：保留外部字段，暂停文档重载时设置仍跨窗同步，损坏原稿可继续修正")
def t_settings_preserve(app: Postil):
    from test_f1 import close_window
    p = next(iter(app.windows(1).values()))
    label = p.evaluate("() => window.__postil.label")
    p.evaluate("() => window.__postil.run('newWindow')")
    peer = next(q for k, q in app.windows(2).items() if k != label)
    sf = Path(p.evaluate("() => window.__postil.paths().settings"))
    raw = {"appearance": {"contentWidth": 1111}, "comments": {"promptTemplate": "个人模板"}, "future": {"mode": 7}}
    try:
        sf.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf8")
        p.keyboard.press("Control+Shift+,")
        Postil.wait_loaded(p, "settings.json")
        for q in (p, peer):
            wait_for(lambda: q.evaluate("() => window.__postil.appearance().width") == 1111)
        p.evaluate("() => window.__postil.run('wordWrap')")
        after = json.loads(sf.read_text(encoding="utf8"))
        assert after == dict(raw, editor={"wordWrap": False}), after
        p.evaluate("() => window.__postil.run('autoReload')")
        wait_for(lambda: not p.evaluate("() => window.__postil.settings().follow.autoReload"))
        after["appearance"]["contentWidth"] = 1180
        after["follow"] = {"autoReload": False}
        sf.write_text(json.dumps(after), encoding="utf8")
        wait_for(lambda: p.evaluate("() => window.__postil.mgr.active().view.externalState === 'pending'"))
        for q in (p, peer):
            wait_for(lambda: q.evaluate("() => window.__postil.appearance().width === 1180 && !window.__postil.settings().follow.autoReload"))
        p.evaluate("() => window.__postil.reload()")
        sf.write_text("{ invalid", encoding="utf8")
        p.evaluate("() => window.__postil.run('wordWrap')")
        assert sf.read_bytes() == b"{ invalid"
        assert p.evaluate("() => window.__postil.appearance().width") == 1180
        after["comments"]["promptTemplate"] = "{if items}custom"
        sf.write_text(json.dumps(after), encoding="utf8")
        wait_for(lambda: "comments.promptTemplate" in p.locator("#toast").text_content())
        assert json.loads(sf.read_text(encoding="utf8"))["comments"]["promptTemplate"] == "{if items}custom"
        assert p.evaluate("() => window.__postil.settings().comments.promptTemplate") == ""
    finally:
        sf.write_text(json.dumps(raw), encoding="utf8")
        close_window(peer)
        app.windows(1)
        p.keyboard.press("Control+w")


@case("V0.5.0 欢迎重置回归：取消及确认期间新增的审阅笔记必须保留")
def t_reset_review_change(app: Postil):
    p = next(iter(app.windows(1).values()))
    p.evaluate("() => window.__postil.run('welcome')")
    wp = Path(Postil.wait_loaded(p, "欢迎使用 Postil.md")["path"])
    rev = wp.with_suffix(".review.md")
    content = f"---\npostil-review: 1\nfile: {wp.name}\n---\n\n我的独立笔记\n"
    rev.write_text(content, encoding="utf8")

    def begin():
        p.evaluate("() => { window.__pendingReset = window.__postil.run('resetWelcome'); }")
        wait_for(lambda: p.evaluate("() => window.__postil.dialog()?.title"))
        return p.evaluate("() => window.__postil.dialog().message")

    def answer(choice):
        p.evaluate("v => window.__postil.answer(v)", choice)
        return p.evaluate("() => window.__pendingReset")

    assert rev.name in begin()
    assert answer("cancel") is None and rev.read_text(encoding="utf8") == content
    assert "手写笔记" in begin()
    with rev.open("a", encoding="utf8") as f:
        f.write("确认后新增")
    assert answer("reset") is None and "确认后新增" in rev.read_text(encoding="utf8")
    assert rev.name in begin()
    assert answer("reset") and not rev.exists()


@case("§6.4 关于 Postil 与一页纸隐私说明对话框")
def t_about_and_privacy(app: Postil):
    page = next(iter(app.windows(1).values()))
    page.click("#menu-btn")
    open_menu_item(page, "关于 Postil")
    dlg = wait_for(lambda: page.evaluate("() => window.__postil.dialog()"), what="关于 Postil 对话框")
    assert dlg["kind"] == "about" and dlg["title"] == "关于 Postil", dlg
    body = dlg["bodyText"]
    for need in ("GPL-3.0", "不收集任何数据", "完全本地存储", "自动向图片来源站点请求图片", str(app.data_dir)):
        assert need in body, (need, body)
    page.keyboard.press("Escape")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog() === null"), what="关闭关于对话框")


@case("F13-01 关闭欢迎文档后重启：不再重复强制弹出，起始页可直接打开欢迎文档")
def t_no_repeat_after_close_and_startpage_btn(app: Postil):
    page = next(iter(app.windows(1).values()))
    # 关掉所有标签
    page.evaluate("() => { const m = window.__postil.mgr; for (const t of m.tabs.slice()) m.close(t.id, { record: false }); }")
    wait_for(lambda: Postil.snapshot(page)["tabs"] == [], what="关闭全部标签")
    time.sleep(1.2)
    app.kill()

    # 重启无参数：应恢复空窗口（起始页），不重复强制塞欢迎文档
    app.launch()
    page = next(iter(app.windows(1, timeout=20).values()))
    wait_for(lambda: page.evaluate("() => !!document.querySelector('.doc.start.active')"), what="重启后显示起始页")
    assert Postil.snapshot(page)["tabs"] == []
    # 起始页上的「欢迎文档」按钮可以再次打开欢迎文档
    page.click(".doc.start.active .start-btn:has-text('欢迎文档')")
    Postil.wait_loaded(page, "欢迎使用 Postil.md")


@case("F13-01 首次启动带文件参数：直接打开目标文件，不额外弹出欢迎文档")
def t_fresh_with_file_arg_skips_welcome(app: Postil):
    app.disconnect()
    fresh_data = WORK / "fresh-with-arg-data"
    shutil.rmtree(fresh_data, ignore_errors=True)
    doc = WORK / "docs" / "direct.md"
    doc.parent.mkdir(parents=True, exist_ok=True)
    doc.write_text("# 直接打开的文档\n\n正文内容。\n", encoding="utf-8")
    clean = Postil(app.exe, fresh_data)
    try:
        clean.launch(str(doc))
        p = next(iter(clean.windows(1, timeout=20).values()))
        Postil.wait_loaded(p, "direct.md")
        tabs = [Path(t["path"]).name for t in Postil.snapshot(p)["tabs"] if t.get("path")]
        assert tabs == ["direct.md"], tabs
    finally:
        clean.kill()
        app.connect()


@case("日志检查：无前端错误与严重错误")
def t_no_errors(app: Postil):
    log = app.log_text()
    bad = [l for l in log.splitlines() if "[js-error]" in l or "[error]" in l]
    assert not bad, bad[:5]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=str(ROOT / "host" / "target" / "release" / "postil.exe"))
    ap.add_argument("--work", default=None)
    args = ap.parse_args()
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f13-"))
    global WORK
    WORK = work
    data = work / "data"
    shutil.rmtree(data, ignore_errors=True)
    app = Postil(Path(args.exe), data)
    print(f"exe：{app.exe}\n数据目录：{data}")
    try:
        for fn in (
            t_first_launch_welcome,
            t_welcome_comments_interaction,
            t_welcome_buttons_and_security,
            t_welcome_export_clean,
            t_help_menu_and_reset,
            t_shortcuts_dialog,
            t_settings_json_channel,
            t_normal_doc_export,
            t_settings_preserve,
            t_reset_review_change,
            t_about_and_privacy,
            t_no_repeat_after_close_and_startpage_btn,
            t_graphical_settings_locale,
            t_shortcut_settings_palette,
            t_accessibility,
            t_scaled_chrome,
            t_privacy_controls,
            t_fresh_with_file_arg_skips_welcome,
            t_no_errors,
        ):
            fn(app)
            if not app.alive():
                raise SystemExit("应用意外退出")
    finally:
        app.kill()
        delete_tree(winreg.HKEY_CURRENT_USER, app.env()["POSTIL_ASSOC_ROOT"])
    ok = sum(1 for r in RESULTS if r[1])
    print(f"\n结果：{ok}/{len(RESULTS)} 通过")
    (work / "result.json").write_text(json.dumps({"results": RESULTS}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(0 if ok == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
