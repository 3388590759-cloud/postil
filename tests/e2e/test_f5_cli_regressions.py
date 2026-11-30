"""V0.7.0 九项命令行审阅回归。Windows 便携包、隔离的数据目录、真实子进程回执。"""
import argparse
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from driver import CREATE_NO_WINDOW, Postil, wait_for
from test_f5_cli import seed


WORKER = r"""import json, sys, time
from pathlib import Path

mode, *args = sys.argv[1:]
data = sys.stdin.buffer.read()
Path('receipt.json').write_text(json.dumps({
    'cwd': str(Path.cwd()), 'args': args, 'input': data.hex()
}), encoding='utf-8')
if mode == 'encoding':
    sys.stderr.buffer.write('正在审阅'.encode('gbk'))
elif mode == 'inline':
    doc = Path(args[0])
    text = doc.read_text(encoding='utf-8')
    begin = text.index('<!-- @postil id=c_remove')
    end = text.index('-->', begin) + 3
    doc.write_text((text[:begin] + text[end:]).replace('status=open', 'status=resolved'), encoding='utf-8')
elif mode == 'wait':
    print('READY', flush=True)
    for _ in range(200):
        if Path('go.flag').exists():
            break
        time.sleep(.05)
    else:
        sys.exit(3)
"""


@contextmanager
def exclusive_directory(directory):
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
                                ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    api.CreateFileW.restype = ctypes.c_void_p
    api.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = api.CreateFileW(str(directory), 0x80000000, 0, None, 3, 0x02000000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        api.CloseHandle(handle)


def run(exe, root):
    root.mkdir(parents=True, exist_ok=False)
    ws = root / '文档'
    doc = ws / '索引.md'
    side = seed(doc, '核对选区')
    original = '# 文档\n\n目标正文\n'
    doc.write_text(original, encoding='utf-8')
    comments = json.loads(side.read_text(encoding='utf-8'))
    comments['comments'][0].update(scope='range', anchor={
        'quote': '目标正文', 'line': 3, 'endLine': 3, 'heading': '文档'
    })
    side.write_text(json.dumps(comments), encoding='utf-8')
    worker = root / '回执 工具.py'
    worker.write_text(WORKER, encoding='utf-8')
    receipt = ws / 'receipt.json'
    app = Postil(exe, root / 'data')
    results = {}

    def check(number, description):
        results[number] = description
        print(f'PASS {number:02} {description}', flush=True)

    def configure(mode='read', args=(), stdin='{prompt}'):
        template = {'name': '本地回执', 'program': sys.executable, 'args': [str(worker), mode, *args],
                    'stdin': stdin, 'outputEncoding': 'utf-8'}
        page.evaluate('(t)=>window.__postil.setSettings({ai:{commandTemplates:{probe:t}}})', template)

    def choose():
        page.locator('[data-ai="run"]:visible').first.click()
        page.locator('.dlg-cli-tools select').select_option('probe')
        page.locator('.dlg-cli-tools [data-id=next]').click()

    def start():
        page.locator('.dlg-cli-confirm [data-id=run]').click()

    def finished(status='已完成'):
        panel = page.locator('#ai-output')
        panel.get_by_text('关闭', exact=True).wait_for(timeout=20000)
        assert panel.locator('.cli-state').inner_text() == status, panel.text_content()
        return panel

    def close(panel):
        panel.get_by_text('关闭', exact=True).click()

    def template_form(tab):
        tab.click('#menu-btn')
        tab.locator('#menu .menu-item').filter(has_text='AI 命令行模板').click()
        form = tab.locator('.dlg-cli-templates')
        form.locator('select[aria-label="AI 工具"]').select_option('probe')
        return form

    def disk_template():
        return app.read_json('settings.json')['ai']['commandTemplates']['probe']

    def save(form):
        form.locator('[data-id=save]').click()

    def received():
        return json.loads(receipt.read_text(encoding='utf-8'))

    try:
        app.launch(str(doc))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, doc.name)
        page.set_viewport_size({'width': 1450, 'height': 900})
        wait_for(lambda: page.evaluate('window.__postil.cm().aiLocs().c_01?.line') == 3)
        configure()
        page.evaluate('window.__postil.setSettings({follow:{autoReload:false}})')
        doc.write_text('# 引言\n\n另一段\n\n' + original, encoding='utf-8')
        page.evaluate('window.__postil.checkExternal({})')
        choose()
        preview = page.locator('.dlg-cli-confirm textarea').last.input_value()
        assert '第 7 行' in preview and '第 3 行' not in preview, preview
        start()
        close(finished())
        assert bytes.fromhex(received()['input']).decode() == preview
        check(1, '暂停重载后预览和实收提示词均定位磁盘第 7 行')
        page.evaluate('window.__postil.setSettings({follow:{autoReload:true}})')

        # 观察本次确认的落盘信号再由另一写入方解决批注，大工作区使准备阶段可观测。
        tree = ws / 'scan'
        for i in range(100):
            d = tree / str(i)
            d.mkdir(parents=True)
            for j in range(100):
                (d / str(j)).touch()
        choose()
        receipt.unlink()
        page.locator('.dlg-cli-confirm input[type=checkbox]').check()
        changed = threading.Event()

        def resolve_after_confirm():
            def remembered():
                try:
                    return app.read_json('settings.json')['ai'].get('commandTrust')
                except (ValueError, OSError):
                    return False
            wait_for(remembered, timeout=10, interval=.001)
            state = json.loads(side.read_text(encoding='utf-8'))
            state['comments'][0]['status'] = 'resolved'
            tmp = side.with_suffix('.next')
            tmp.write_text(json.dumps(state), encoding='utf-8')
            os.replace(tmp, side)
            changed.set()

        thread = threading.Thread(target=resolve_after_confirm, daemon=True)
        thread.start()
        start()
        out = finished('未完成')
        thread.join(10)
        assert changed.is_set() and not receipt.exists() and '变化' in out.text_content()
        close(out)
        comments['comments'][0]['thread'][0]['body'] = '更新后的任务'
        side.write_text(json.dumps(comments), encoding='utf-8')
        wait_for(lambda: page.evaluate('window.__postil.comments().counts.open') == 1)
        choose()  # 同工具已记住确认
        close(finished())
        assert '更新后的任务' in bytes.fromhex(received()['input']).decode()
        check(2, '启动前已解决的旁路意见被拦截，重新交办收到最新意见')
        page.evaluate('window.__postil.setSettings({ai:{commandTrust:null}})')

        blocked = ws / 'records'
        blocked.mkdir()
        retained = blocked / '保留.txt'
        retained.write_bytes(b'intact')
        deleted = ws / '真实删除.txt'
        deleted.touch()
        configure('wait')
        choose()
        start()
        wait_for(lambda: 'READY' in page.locator('.cli-log').text_content())
        with exclusive_directory(blocked):
            deleted.unlink()
            (ws / 'go.flag').touch()
            out = finished()
            summary = out.locator('.cli-result').text_content()
        assert '删除　真实删除.txt' in summary and '保留.txt' not in summary and '不完整' in summary, summary
        assert retained.read_bytes() == b'intact'
        close(out)
        check(3, '不可读子树的文件未误报，真实删除与不完整提示均可见')

        page.evaluate("window.__postil.run('newWindow')")
        windows = app.windows(2)
        other = next(tab for k, tab in windows.items() if k != page.evaluate('window.__postil.label'))
        first, second = template_form(page), template_form(other)
        second.get_by_label('参数（', exact=False).fill('--help')
        save(second)
        wait_for(lambda: disk_template()['args'] == ['--help'])
        first.get_by_label('工具名称').fill('重命名')
        save(first)
        wait_for(lambda: disk_template()['name'] == '重命名')
        assert disk_template()['args'] == ['--help']
        first, second = template_form(page), template_form(other)
        second.get_by_label('工具名称').fill('先保存')
        save(second)
        wait_for(lambda: disk_template()['name'] == '先保存')
        first.get_by_label('工具名称').fill('另一修改')
        save(first)
        wait_for(lambda: '已被其他' in page.locator('#toast').text_content())
        assert disk_template()['name'] == '先保存'
        first.locator('[data-id=cancel]').click()
        first, second = template_form(page), template_form(other)
        second.locator('[data-id=delete]').click()
        wait_for(lambda: disk_template() is None)
        first.get_by_label('工具名称').fill('失效草稿')
        save(first)
        wait_for(lambda: '已被其他' in page.locator('#toast').text_content())
        first.locator('[data-id=cancel]').click()
        assert disk_template() is None
        check(4, '两窗口异字段合并，同字段冲突和并发删除保留先写结果')
        other.evaluate("() => { window.__TAURI__.core.invoke('close_window', {force: true}); }")
        app.windows(1)

        inline = ws / '原文.md'
        def note(cid):
            return f'<!-- @postil id={cid} status=open scope=document\n[审阅人] 核对\n-->\n'
        inline.write_text('# 原文\n\n' + note('c_keep') + note('c_remove'), encoding='utf-8')
        app.send(str(inline))
        Postil.wait_loaded(page, inline.name)
        wait_for(lambda: page.evaluate('window.__postil.comments().counts.open') == 2)
        configure('inline', ['{file}'])
        choose()
        start()
        out = finished()
        summary = out.locator('.cli-result').text_content()
        assert '已解决 1 / 2' in summary and '已移除并记入历史 1 条' in summary, summary
        wait_for(lambda: page.evaluate('window.__postil.comments().counts.open') == 0)
        assert [h['id'] for h in page.evaluate('window.__postil.comments().history')] == ['c_remove']
        close(out)
        check(5, '显式解决与外部移除各一条，零待办，历史 ID 一致')

        app.send(str(doc))
        Postil.wait_loaded(page, doc.name)
        other_root = root / 'other'
        other_root.mkdir()
        page.evaluate('(p)=>window.__postil.setWorkspace(p)', str(other_root))
        other_root.rename(root / 'moved')
        configure()
        choose()
        assert str(ws) in page.locator('.dlg-cli-confirm .cli-cwd').first.inner_text()
        start()
        close(finished())
        assert received()['cwd'] == str(ws)
        page.evaluate('window.__postil.setWorkspace(null)')
        check(6, '无关工作区改名后，预览与实际运行目录均为文档目录')

        page.evaluate("window.__postil.useTextClipboard({writeText:async s=>{window.copied=s}})")
        args = ['A', '', 'B', '空 格', '尾部\\', '引\\"号', "单’引号", '段一\n段二']
        for stdin in ['OK', '', '第一行\r\n第二行\n末行']:
            configure(args=args, stdin=stdin)
            choose()
            page.locator('.dlg-cli-confirm').get_by_text('复制命令和工作目录').click()
            script = root / 'copy.ps1'
            script.write_text(page.evaluate('window.copied'), encoding='utf-8-sig', newline='')
            start()
            close(finished())
            direct = received()
            assert direct['args'] == args and direct['input'] == stdin.encode().hex(), direct
            receipt.unlink()
            subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-File', str(script)],
                           check=True, capture_output=True, timeout=15, creationflags=CREATE_NO_WINDOW)
            assert received() == direct, received()
        check(7, 'Windows PowerShell 5.1 重放三组输入，工作目录、全部参数及输入字节逐项相同')

        configure('encoding')
        choose()
        start()
        out = finished()
        assert '无法按 UTF-8 解码' in out.locator('.cli-log').text_content()
        close(out)
        form = template_form(page)
        form.get_by_label('输出编码').select_option('gbk')
        save(form)
        wait_for(lambda: disk_template()['outputEncoding'] == 'gbk')
        choose()
        start()
        out = finished()
        assert out.locator('.cli-stderr').text_content() == '正在审阅'
        close(out)
        check(8, '错误编码可见提示，自定义模板选择 GBK 后正确显示中文标准错误')

        args = ['--caption', '段一\n段二', '含\r\n换行', '']
        configure(args=args)
        before = disk_template()['args']
        form = template_form(page)
        form.get_by_label('工具名称').fill('只改名')
        save(form)
        wait_for(lambda: disk_template()['name'] == '只改名')
        assert disk_template()['args'] == before
        choose()
        start()
        close(finished())
        assert received()['args'] == args
        check(9, '只改名后磁盘参数数组及工具实收的换行、空参数保持原值')
    finally:
        app.kill()
    assert set(results) == set(range(1, 10))
    (root / 'result.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    print('结果：9/9 通过', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, required=True)
    parser.add_argument('--work', type=Path, required=True, help='新的隔离测试目录')
    opts = parser.parse_args()
    run(opts.exe.resolve(), opts.work.resolve())
