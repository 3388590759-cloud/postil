"""Exercise release update preferences and local crash privacy in the packaged desktop app."""
from __future__ import annotations

import argparse
import json
import tempfile
from pathlib import Path

from driver import ROOT, Postil, wait_for
from test_f1 import close_window
from test_f13 import open_help_menu, open_menu_item


def invoke(page, name: str, args=None):
    return page.evaluate("([name, args]) => window.__TAURI__.core.invoke(name, args)", [name, args])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    parser.add_argument("--github", action="store_true", help="Also check the real private feed using an existing gh login.")
    args = parser.parse_args()
    if args.work:
        args.work.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="postil-f14-", dir=args.work))
    private_text = "F14_PRIVATE_DOCUMENT_BODY"
    private_title = "F14_PRIVATE_FILE_NAME.md"
    private_log = "F14_PRIVATE_EXISTING_LOG"
    doc = work / private_title
    doc.write_text(f"# {private_text}\n\nFixture.\n", encoding="utf-8")
    app = Postil(args.exe, work / "data")
    settings = app.data_dir / "settings.json"
    settings.write_text(json.dumps({"general": {"language": "zh-CN"}}), encoding="utf-8")
    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, private_title)
        assert invoke(page, "get_settings")["general"]["updateCheck"] == "automatic"

        page.keyboard.press("Control+,")
        preference = page.locator("#setting-general-updateCheck")
        preference.wait_for()
        assert preference.locator("option").evaluate_all("(nodes) => nodes.map(n => n.value)") == ["automatic", "manual", "off"]
        preference.select_option("off")
        wait_for(lambda: invoke(page, "get_settings")["general"]["updateCheck"] == "off", what="停用更新保存")
        page.locator('.dlg-settings [data-id="close"]').click()
        open_help_menu(page)
        open_menu_item(page, "检查更新")
        page.get_by_text("更新检查已关闭，可在「设置 → 通用」中启用。", exact=True).wait_for()
        print("通过：更新设置、帮助入口和关闭开关")

        if args.github:
            invoke(page, "set_settings", {"patch": {"general": {"updateCheck": "manual", "updateGitHubLogin": True}}})
            result = invoke(page, "check_update")
            assert result is None or result["source"] == "github", result
            print("通过：GitHub CLI 登录检查真实私有发布")

        assert invoke(page, "crash_report") is None
        invoke(page, "log_js", {"level": "error", "msg": f"{private_log} {doc} {private_text}"})
        assert private_log in (app.data_dir / "postil.log").read_text(encoding="utf-8")
        app.kill()
        app.launch()
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, private_title)
        report = invoke(page, "crash_report")
        info = json.loads(report)
        assert report == (app.data_dir / "crash-report.json").read_text(encoding="utf-8")
        assert info["os"] == "windows" and info["architecture"] == "x86_64"
        assert {event["event"] for event in info["log"]} == {"startup", "windowsCreated"}
        for secret in (private_text, private_title, private_log, str(work)):
            assert secret not in report
        open_help_menu(page)
        open_menu_item(page, "本地崩溃报告")
        dialog = page.locator(".dlg-crash-report")
        assert dialog.locator("pre").inner_text() == report
        assert dialog.locator('[data-id="copy"]').inner_text() == "复制报告并打开 GitHub Issue"
        dialog.locator('[data-id="close"]').click()
        close_window(page)
        app.proc.wait(timeout=10)
        assert not (app.data_dir / "crash-running.json").exists()
        print("通过：真实进程异常退出、报告隐私、预览和正常退出")
    finally:
        app.kill()
    print(f"验证目录 {work}")


if __name__ == "__main__":
    main()
