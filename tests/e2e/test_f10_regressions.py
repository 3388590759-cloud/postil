"""复验 V0.7.22 审查中的 11 项桌面问题。"""
import argparse
from pathlib import Path
import re
import tempfile

from driver import Postil, ROOT, wait_for


def run(exe, work):
    inputs = work / "files"
    inputs.mkdir(parents=True)
    app = Postil(exe, work / "data")
    chunk = 256 * 1024

    def fixture(name, data):
        path = inputs / name
        path.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)
        return path

    intro = fixture("审查复验.md", "# V0.7.22 审查复验")
    try:
        app.launch(str(intro))
        page = next(iter(app.windows(1).values()))
        pane = page.locator(".doc.active")
        table = pane.locator(".format-table")
        table_status = table.get_by_role("status")
        rows = table.locator(".f10-grid-body [role=row]")
        tree = pane.locator(".format-tree")
        tree_status = tree.get_by_role("status")
        log_status = pane.locator(".f10-text-bar [role=status]")
        follow_status = page.locator("#sb-follow")
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def opened(path):
            assert app.send(str(path))[0] == 0
            return Postil.wait_loaded(page, path.name)

        def editor():
            return page.evaluate("() => __postil.editor()")

        def editor_text():
            return (editor() or {}).get("text", "")

        def table_rows():
            return rows.evaluate_all("els => els.map(row => Array.from(row.children, cell => cell.textContent))")

        def menu_action(anchor, name):
            anchor.click()
            page.locator("#menu .menu-item").filter(has_text=re.compile(r"^\s*" + re.escape(name) + r"\s*$")).click()

        def read_chunk(path, index):
            return page.evaluate(
                "([path, page]) => __TAURI__.core.invoke('read_log_page', {path, page})",
                [str(path), index],
            )

        # 01: A later GBK segment must be detected even after a long ASCII prefix.
        end_record = "设备校验通过，状态正常"
        gbk = fixture("末段中文.log", b"2026-12-02 INFO ASCII header\n" * 300000 + ((end_record + "\n") * 12000).encode("gbk"))
        opened(gbk)
        pane.get_by_role("button", name="到末尾", exact=True).click()
        wait_for(lambda: editor_text().endswith(end_record + "\n") and "文件末尾" in log_status.inner_text())
        assert Postil.active(page)["encoding"] == "GBK"
        assert not Postil.active(page)["lossy"]
        page.locator("#sb-enc").click()
        page.locator("#menu .menu-item").filter(has_text=re.compile(r"^\s*UTF-8\s*$")).first.click()
        wait_for(lambda: Postil.active(page)["encoding"] == "UTF-8" and Postil.active(page)["lossy"])
        page.locator("#sb-enc").click()
        page.locator("#menu .menu-item").filter(has_text=re.compile(r"^\s*GBK\s*$")).first.click()
        wait_for(lambda: editor_text().endswith(end_record + "\n") and not Postil.active(page)["lossy"])
        middle = bytearray(b"ordinary ASCII records are bounded lines\n" * 226000)
        pos = 3 * chunk + 91000
        encoded = (end_record + "\n").encode("gbk")
        middle[pos:pos + len(encoded) * 20] = encoded * 20
        mid_log = fixture("中段中文.log", middle)
        middle_page = read_chunk(mid_log, 3)
        assert middle_page["encoding"] == "GBK" and not middle_page["lossy"]
        assert end_record in middle_page["text"]
        print("PASS 01 大日志的末段和中段 GBK 自动识别、手动编码优先")

        # 02: Exact YAML values, including negative integers and multiple documents.
        yaml_file = fixture("数值.yaml", "---\nserial: 9007199254740993\nasset: -12345678901234567890\namount: 1.25\n---\nstate: ready\n")
        opened(yaml_file)
        search = tree.get_by_role("searchbox")
        for value in ("9007199254740993", "-12345678901234567890", "1.25", "ready"):
            search.fill(value)
            wait_for(lambda: tree.locator(".f10-tree-match .f10-tree-value").count() == 1
                     and value in tree.locator(".f10-tree-match .f10-tree-value").inner_text())
        print("PASS 02 YAML 正负长整数、普通小数与多文档搜索")

        # 03 and 06: Dialect controls reparse the same source without changing it.
        single = fixture("单列备注.csv", "备注\r\n进气阀;待复核\r\n显示器;待更换\r\n设备;已确认\r\n")
        opened(single)
        wait_for(lambda: table_rows()[:1] == [["进气阀;待复核"]])
        assert table.get_by_role("columnheader").all_text_contents() == ["备注"]
        delimiter = table.get_by_role("combobox", name="分隔符")
        delimiter.select_option(";")
        wait_for(lambda: table_rows()[:1] == [["进气阀", "待复核"]] and "分号" in table_status.inner_text())
        delimiter.select_option("")
        wait_for(lambda: table_rows()[:1] == [["进气阀;待复核"]])
        print("PASS 03 CSV 单列内容与分隔符手动覆盖")

        headerless = fixture("无表头.csv", "100,OK\r\n101,WARN\r\n102,FAIL\r\n")
        opened(headerless)
        wait_for(lambda: "2 行" in table_status.inner_text())
        header = table.get_by_role("checkbox", name="首行作表头")
        header.uncheck()
        wait_for(lambda: "3 行" in table_status.inner_text() and table_rows()[:1] == [["100", "OK"]])
        assert table.get_by_role("columnheader").all_text_contents() == ["列 1", "列 2"]
        table.get_by_role("searchbox").fill("100")
        wait_for(lambda: "1 / 3" in table_status.inner_text() and table_rows() == [["100", "OK"]])
        header.check()
        wait_for(lambda: "0 / 2" in table_status.inner_text())
        assert headerless.read_bytes() == b"100,OK\r\n101,WARN\r\n102,FAIL\r\n"
        print("PASS 06 无表头记录计数、筛选与打开方式切换")

        # 04: Equal rounded numbers must still sort by their exact values.
        sorting = fixture("排序.csv", "名称,设备编号\n高,9007199254740993\n低,9007199254740992\n"
                          "较高负数,-9007199254740992\n较低负数,-9007199254740993\n"
                          "原小数,2.10\n等值小数,2.100e+0\n空值,\n")
        opened(sorting)
        wait_for(lambda: len(table_rows()) == 7)
        sort = table.get_by_role("button", name="设备编号")
        sort.click()
        ascending = ["较低负数", "较高负数", "原小数", "等值小数", "低", "高", "空值"]
        wait_for(lambda: [row[0] for row in table_rows()] == ascending)
        sort.click()
        descending = ["高", "低", "原小数", "等值小数", "较高负数", "较低负数", "空值"]
        wait_for(lambda: [row[0] for row in table_rows()] == descending)
        print("PASS 04 CSV 长整数、负数、小数与空值升降序")

        # 05 and 07: A paused log keeps its original block until explicitly reloaded.
        body = b"ordinary ASCII log line payload\n" * 294000
        rolling = fixture("轮转.log", b"before!\n" + body)
        opened(rolling)
        wait_for(lambda: editor_text().startswith("before!"))
        menu_action(follow_status, "自动重载")
        wait_for(lambda: follow_status.text_content() == "跟随已暂停")
        with rolling.open("r+b") as out:
            out.write(b"after!!\n")
        wait_for(lambda: follow_status.text_content() == "有外部更新")
        assert editor_text().startswith("before!")
        menu_action(follow_status, "立即重新加载")
        wait_for(lambda: editor_text().startswith("after!!") and follow_status.text_content() == "跟随已暂停")
        with rolling.open("r+b") as out:
            out.write(b"again!!\n")
        wait_for(lambda: follow_status.text_content() == "有外部更新")
        menu_action(follow_status, "自动重载")
        wait_for(lambda: editor_text().startswith("again!!") and follow_status.text_content() in ("跟随中", "轮询跟随"))
        menu_action(follow_status, "自动重载")
        tail = pane.get_by_role("button", name="跟随末尾")
        tail.click()
        with rolling.open("ab") as out:
            out.write(b"new tail\n")
        wait_for(lambda: editor_text().endswith("new tail\n") and "文件末尾" in log_status.inner_text())
        print("PASS 05 分块日志暂停、手动重载、恢复与主动跟随")
        rolling.replace(inputs / "原日志.log")
        rolling.write_bytes(b"new log\r\n")
        wait_for(lambda: editor_text() == "new log\n" and not log_status.inner_text())
        assert editor()["readOnly"], "转小文件时保留主动跟随"
        tail.click()
        wait_for(lambda: not editor()["readOnly"])
        assert pane.get_by_role("button", name="只读", exact=True).is_enabled()
        page.evaluate("() => __postil.mgr.active().view.editor.replaceText('new log edited\\n')")
        assert page.evaluate("() => __postil.save()")
        assert rolling.read_bytes() == b"new log edited\r\n"
        menu_action(follow_status, "自动重载")
        with rolling.open("ab") as out:
            out.write(body)
        wait_for(lambda: "第 1 /" in log_status.inner_text() and editor()["readOnly"])
        print("PASS 07 日志轮转后回到可编辑小文件，再增长回到分块")

        # 08: Choosing an aligned end cannot expose an empty trailing block.
        pad = 9 * 1024 * 1024
        leading = (b"A" * 62 + b"\r\n") * (pad // 64 - 1)
        aligned = fixture("末行跨块.log", leading + b"A" * 64 + b"LAST\r\n")
        opened(aligned)
        wait_for(lambda: "第 1 / 36 块" in log_status.inner_text())
        jump = pane.get_by_role("spinbutton", name="块号，回车跳转")
        jump.fill("36")
        jump.press("Enter")
        wait_for(lambda: "第 36 / 36 块" in log_status.inner_text() and editor_text().endswith("LAST\n"))
        assert pane.get_by_role("button", name="下一块").is_disabled()
        full = fixture("整块.log", leading + b"A" * 62 + b"\r\n")
        assert read_chunk(full, 35)["pages"] == 36
        with full.open("ab") as out:
            out.write(b"new record without newline")
        a, b = read_chunk(full, 35), read_chunk(full, 36)
        assert b["pages"] == 37 and a["end"] == b["start"] and b["text"] == "new record without newline"
        print("PASS 08 末行跨块、整块及追加无末尾换行")

        # 09: Merge uses content fingerprints for logs above the paging limit.
        merging = fixture("合并.log", b"first line\nsecond line\nthird line\n")
        opened(merging)
        wait_for(editor)
        page.evaluate("() => __postil.mgr.active().view.editor.replaceText('my first line\\nsecond line\\nthird line\\n')")
        disk = b"first line\nsecond line\nthird line\n" + b"continued " * 900000 + b"\n"
        merging.write_bytes(disk)
        wait_for(lambda: follow_status.text_content() == "外部已修改")
        page.evaluate("() => { __postil.save(); }")
        def merge():
            return page.evaluate("() => __postil.merge()")

        wait_for(merge, timeout=15, what="合并窗口")
        with merging.open("r+b") as out:
            out.write(disk[:1024])
        page.wait_for_timeout(1000)
        assert not merge()["diskChangedNotice"]
        with merging.open("r+b") as out:
            out.write(b"First")
        wait_for(lambda: merge()["diskChangedNotice"])
        page.get_by_role("button", name="取消", exact=True).click()
        print("PASS 09 合并时只对真正的外部内容变化提示刷新")

        # 10 and 11: Shared aliases remain searchable by path. Typed keys can coexist.
        alias = fixture("别名.yaml", "defaults: &defaults\n  address: Line A\n  again: *defaults\nbackup: *defaults\n")
        opened(alias)
        search.fill("$.backup.address")
        wait_for(lambda: tree_status.text_content() == "1 个匹配" and tree.locator(".f10-tree-match").count() == 1)
        hit = tree.locator(".f10-tree-match")
        assert hit.get_by_role("button", name="复制路径").get_attribute("title") == "$.backup.address"
        search.fill("Line A")
        wait_for(lambda: tree_status.text_content() == "2 个匹配")
        search.fill("again")
        wait_for(lambda: tree.locator(".f10-tree-match .f10-tree-value").all_text_contents() == ["循环引用", "循环引用"])
        many_aliases = fixture("多别名.yaml", "defaults: &defaults {address: Line A}\n" +
                               "".join(f"backup{i}: *defaults\n" for i in range(110)))
        opened(many_aliases)
        search.fill("$.backup109.address")
        wait_for(lambda: tree_status.text_content() == "1 个匹配")
        print("PASS 10 YAML 别名路径、共享值和循环终止")

        keys = fixture("映射键.yaml", '? [north, pump]\n: 1\n"north,pump": 2\n')
        opened(keys)
        values = tree.locator(".f10-tree-value")
        wait_for(lambda: values.all_text_contents() == ["1", "2"])
        first_path = values.nth(0).locator("..").get_by_role("button", name="复制路径").get_attribute("title")
        second_path = values.nth(1).locator("..").get_by_role("button", name="复制路径").get_attribute("title")
        assert first_path == "$[key#1]" and second_path == '$["north,pump"]'
        for name, text, line in (("标量重复.yaml", "key: 1\nkey: 2\n", 2),
                                 ("序列键重复.yaml", "? [north, pump]\n: 1\n? [north, pump]\n: 2\n", 3),
                                 ("日期键重复.yaml", "2001-01-01: 1\n2001-01-01: 2\n", 2),
                                 ("未定义别名.yaml", "item: one\naddress: *missing\n", 2)):
            opened(fixture(name, text))
            pane.get_by_role("button", name=f"定位到第 {line} 行").click()
            wait_for(lambda: editor() and editor()["cursor"]["line"] == line - 1)
        assert not errors, errors
        print("PASS 11 YAML 不同类型键与真正重复键的定位")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path)
    args = parser.parse_args()
    if args.work:
        run(args.exe, args.work)
    else:
        with tempfile.TemporaryDirectory(prefix="postil-f10-regressions-") as directory:
            run(args.exe, Path(directory))
