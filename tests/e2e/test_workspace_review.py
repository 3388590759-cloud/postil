"""五项改进的跨模块回归。只读写 --work 中本次创建的模拟资料。"""
import argparse
import json
import re
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

from PIL import Image
from driver import Postil, wait_for
from test_f3 import perf_doc
from test_f6 import TABLE_ROW, atomic_write, el_top, scroll_by


def run(exe, work):
    root = work / '工作区'
    root.mkdir()
    app = Postil(exe, work / 'data')
    (app.data_dir / 'settings.json').write_text('{"general":{"language":"zh-CN","updateCheck":"off"}}', 'utf8')
    asset = root / '附件 #1%.txt'
    asset.write_bytes(b'original attachment')
    picture = root / '截图.png'
    Image.new('RGB', (50, 30), 'teal').save(picture)
    note = root / '说明.md'
    note.write_text('# 说明\n\n## 核对\n\n正确的候选位置\n\n第二个位置\n', 'utf8')
    main = root / '交付.md'
    main.write_text('# 样例\n\n[附件](附件%20%231%25.txt?v=2#part)\n\n[[说明#核对|说明]]\n\n![图片](截图.png)\n', 'utf8')
    original = main.read_bytes()

    def sidecar(doc, scope='document', kind='comment', anchor=None):
        side = doc.parent / '.postil' / (doc.name + '.comments.json')
        side.parent.mkdir(exist_ok=True)
        comment = {'id': 'c_0001', 'kind': kind, 'priority': 'must', 'status': 'open', 'scope': scope,
                   'anchor': anchor, 'thread': [{'id': 'm_01', 'author': {'name': '甲'}, 'body': '核对附件和说明'}]}
        side.write_text(json.dumps({'version': 1, 'comments': [comment]}, ensure_ascii=False), 'utf8')
        return side

    sidecar(main)
    lost = sidecar(note, 'range', 'question', {'quote': '已经删除的无关旧引文', 'line': 5, 'endLine': 5})
    errors = []
    try:
        app.launch(str(main))
        page = next(iter(app.windows(1).values()))
        page.on('pageerror', lambda e: errors.append(str(e)))
        Postil.wait_loaded(page, main.name)
        page.set_viewport_size({'width': 1350, 'height': 850})
        page.set_default_timeout(12000)
        page.evaluate('p => __postil.setWorkspace(p)', str(root))

        def open_file(doc):
            assert app.send(str(doc))[0] == 0
            Postil.wait_loaded(page, doc.name)
            page.wait_for_function('()=>__postil.mgr.active().view.cmts.loaded')

        def command(name, kind):
            page.evaluate('n=>{ window.done = __postil.run(n); }', name)
            d = page.locator('.dlg-' + kind)
            d.wait_for(timeout=30000)
            if kind in ('refs', 'todos'):
                d.locator('.review-rows').wait_for()
            return d

        def click(box, action):
            box.locator('.dlg-btn[data-id="' + action + '"]').click()

        assert not page.evaluate('p=>__postil.exportHtml(p)', str(asset))
        assert asset.read_bytes() == b'original attachment'
        old_image = picture.read_bytes()
        assert not page.evaluate('p=>__postil.exportHtml(p)', str(picture))
        assert picture.read_bytes() == old_image
        d = command('exportPackage', 'delivery')
        assert '未处理的必改项' in d.inner_text() and '随包复制 2 个附件' in d.inner_text(), d.inner_text()
        d.locator('input').fill(str(root))
        click(d, 'package')
        d.get_by_text('目标目录已存在', exact=False).wait_for()
        folder = work / '交付结果'
        d.locator('input').fill(str(folder))
        page.screenshot(path=str(work / '导出前检查.png'))
        click(d, 'package')
        page.evaluate('()=>window.done')
        assert (folder / 'index.html').exists(), page.locator('#toast').inner_text()
        moved = work / '另一位置'
        folder.rename(moved)
        html = (moved / 'index.html').read_text('utf8')
        files = [urlsplit(h) for h in re.findall(r'href="(\./files/[^"]+)"', html)]
        assert len(files) == 2 and files[0].query == 'v=2' and files[1].fragment
        assert [(moved / unquote(f.path)).read_bytes() for f in files] == [asset.read_bytes(), note.read_bytes()]
        assert 'data:image/png' in html and main.read_bytes() == original
        print('PASS 导出检查、同路径保护、附件和离线包换目录验证')

        bad = root / '缺失.md'
        bad.write_text('# 交付\n\n![缺图](不存在.png)\n\n[坏链接](丢失.pdf)\n', 'utf8')
        open_file(bad)
        d = command('exportPackage', 'delivery')
        assert not d.locator('[data-id=package]').count() and d.locator('.review-warning').count() >= 2, d.inner_text()
        click(d, 'cancel')
        print('PASS 缺图及无效链接不生成残缺包')

        d = command('workspaceTodos', 'todos')
        assert d.locator('.health-item').count() == 2, d.inner_text()
        d.locator('select').nth(1).select_option('answer')
        d.locator('select').nth(2).select_option('must')
        assert d.locator('.health-item').count() == 1 and '失位' in d.inner_text(), d.inner_text()
        d.locator('select').first.select_option(str(note))
        d.get_by_text('找回位置', exact=True).click()
        box = page.locator('.dlg-rebind')
        box.get_by_text('已经删除的无关旧引文').wait_for()
        box.locator('label').filter(has_text='正确的候选位置').click()
        page.screenshot(path=str(work / '找回位置.png'))
        click(box, 'bind')
        page.evaluate('()=>window.done')
        assert json.loads(lost.read_text('utf8'))['comments'][0]['anchor']['quote'] == '正确的候选位置'
        d = command('workspaceTodos', 'todos')
        d.locator('select').nth(1).select_option('lost')
        assert not d.locator('.health-item').count(), d.inner_text()
        click(d, 'close')
        print('PASS 多文档必改、待答、失位筛选与候选重绑')

        new = root / '改名'
        new.mkdir()
        target = new / '迁移 说明.md'
        target.write_text('# 核对\n', 'utf8')
        before = '\ufeff# 相关\r\n\r\n[跳转](旧文.md?q=2#核对)\r\n\r\n[[旧文#核对|双链]]\r\n\r\n`[不动](旧文.md)`\r\n\r\n~~~\r\n[不动](旧文.md)\r\n~~~\r\n'
        files = [root / 'A.md', root / 'B.md']
        for f in files:
            f.write_bytes(before.encode())
        d = command('workspaceRefs', 'refs')
        d.locator('select').nth(1).select_option('broken')
        row = d.locator('.health-item').filter(has_text='旧文')
        assert row.count() == 4, d.inner_text()
        row.first.get_by_text('修复同目标引用').click()
        box = page.locator('.dlg-repair')
        box.locator('select').first.select_option(str(target))
        assert box.locator('input:checked').count() == 2, box.inner_text()
        box.locator('input').last.uncheck()
        page.screenshot(path=str(work / '批量修复.png'))
        click(box, 'apply')
        page.evaluate('()=>window.done')
        after = files[0].read_bytes().decode()
        assert after.startswith('\ufeff') and after.count('\r\n') == before.count('\r\n'), repr(after)
        assert '[[改名/迁移 说明.md#核对|双链]]' in after and '?q=2#核对' in after, after
        assert after.count('不动](旧文.md)') == 2 and files[1].read_bytes() == before.encode()
        d = command('workspaceRefs', 'refs')
        d.get_by_text('撤销上次修复', exact=True).click()
        page.locator('.dlg-btn[data-id=undo]').click()
        page.evaluate('()=>window.done')
        assert files[0].read_bytes() == before.encode()
        print('PASS 多文件普通链接、双链、锚点、代码排除、勾选写入及逐字节撤销')

        link = root / '章节.md'
        link.write_bytes('# 章节\n\n[跳转](#不存在)\n\n![迁移](旧图.png)\n'.encode())
        for old, dest, label in [('#不存在', link, '章节'), ('旧图.png', picture, '')]:
            d = command('workspaceRefs', 'refs')
            d.locator('select').first.select_option(str(link))
            d.locator('.health-item').filter(has_text=old).get_by_text('修复同目标引用').click()
            box = page.locator('.dlg-repair')
            box.locator('select').first.select_option(str(dest))
            if label:
                box.locator('select').last.select_option(label)
            if not label:
                link.write_bytes(link.read_bytes() + '人工修改\n'.encode())
            click(box, 'apply')
            page.evaluate('()=>window.done')
        assert '人工修改' in link.read_text('utf8') and '旧图.png' in link.read_text('utf8') and '不存在' not in link.read_text('utf8')
        print('PASS 本页锚点重选、图片修复预览与提交前外部变更保护')

        ai = root / '交办.md'
        ai.write_text('# 交办\n\n原句一\n\n原句二\n\n|甲|乙|\n|---|---|\n|原值|保持|\n\n~~~mermaid\ngraph TD\nA-->B\n~~~\n', 'utf8')
        sidecar(ai)
        open_file(ai)
        worker = work / '模拟修改.py'
        worker.write_text("import sys, pathlib\np=pathlib.Path(sys.argv[1])\n"
                          "p.write_text(p.read_text('utf8').replace('原句','新句').replace('原值','新值').replace('A-->B','A-->C'),'utf8')\n", 'utf8')
        template = {'name': '模拟改写', 'program': sys.executable, 'args': [str(worker), str(ai)],
                    'stdin': '{prompt}', 'outputEncoding': 'utf-8'}
        page.evaluate('(t)=>__postil.setSettings({ai:{commandTemplates:{probe:t}}})', template)
        page.locator('[data-ai="run"]:visible').first.click()
        page.locator('.dlg-cli-tools select').select_option('probe')
        page.locator('.dlg-cli-tools [data-id=next]').click()
        page.locator('.dlg-cli-confirm [data-id=run]').click()
        panel = page.locator('#ai-output')
        panel.get_by_text('复核 AI 改动', exact=True).click(timeout=20000)
        d = page.locator('.dlg-ai-review')
        assert d.locator('.health-item').count() == 4, d.inner_text()
        assert d.locator('td ins').inner_text() == '新值'
        d.locator('.mermaid-block svg').nth(1).wait_for()
        d.locator('.health-item').nth(1).get_by_text('接受', exact=True).click()
        page.screenshot(path=str(work / 'AI复核.png'))
        ai.write_text('后续人工插入\n' + ai.read_text('utf8').replace('新句二', '人工改二'), 'utf8')
        d.locator('.health-item').first.get_by_text('撤回此处').click()
        d.locator('.health-item').first.get_by_text('已撤回', exact=False).wait_for()
        saved = ai.read_text('utf8')
        assert '原句一' in saved and '人工改二' in saved and saved.startswith('后续人工插入') and '新值' in saved
        d.locator('.health-item').nth(1).get_by_text('撤回此处').click()
        d.get_by_text('此处有后续修改', exact=False).wait_for()
        assert ai.read_text('utf8') == saved
        d.locator('.health-item').first.get_by_text('恢复此处').click()
        wait_for(lambda: '新句一' in ai.read_text('utf8'))
        assert '人工改二' in ai.read_text('utf8')
        click(d, 'close')
        print('PASS 模拟 AI 交办、逐项接受、单元格与图表、局部撤回/恢复、人工改动保护')

        table = root / '批量.md'

        def rows(n):
            return '# 大表格\n\n| 编号 | 状态 |\n|---|---|\n' + ''.join(
                f'| {i:04} | 状态{n if i % 2 == 0 else 0} |\n' for i in range(1, 3401))

        table.write_bytes(rows(0).encode())
        open_file(table)
        wait_for(lambda: Postil.active(page)['watchMode'] == 'native')
        scroll_by(page, el_top(page, TABLE_ROW, '2400') + 2)
        page.wait_for_timeout(350)
        before_top = el_top(page, TABLE_ROW, '2400')
        page.evaluate('()=>{ window.oldRow = document.querySelectorAll(".doc.active tbody tr")[2399]; }')
        start = time.perf_counter()
        atomic_write(table, rows(1))
        wait_for(lambda: page.evaluate('()=>window.oldRow.cells[1].textContent.trim()==="状态1"'), interval=.01)
        ms = round((time.perf_counter() - start) * 1000)
        assert abs(el_top(page, TABLE_ROW, '2400') - before_top) <= 2
        assert page.evaluate('()=>window.oldRow.isConnected && document.querySelectorAll(".doc.active tbody tr")[3399].cells[1].textContent.trim()==="状态1"')
        print(f'PASS 3400 行中的 1700 行批量刷新耗时 {ms} ms，复用原节点，阅读位置不变')

        split = root / '分屏.md'
        split.write_bytes(perf_doc(100 * 1024, '十万').encode())
        saved = split.read_bytes()
        open_file(split)
        page.evaluate("""async ()=>{
          const v=__postil.mgr.active().view; v.setMode('split');
          const ed=await v.ensureEditor(), pos=ed.doc.line(401).from;
          const clean=PostilV.DOMPurify.sanitize;
          window.previewSizes=[];
          PostilV.DOMPurify.sanitize=function(text,...args) {
            window.previewSizes.push(text.length);
            return clean.call(this,text,...args);
          };
          window.other=v.content.querySelector('h2');
          ed.applyChange(pos,pos,'改稿');
        }""")
        page.wait_for_function("""()=>__postil.mgr.active().view.content.querySelector('[data-line="400"]')?.textContent.includes('改稿')""")
        assert page.evaluate('()=>window.other.isConnected && __postil.mgr.active().view.dirty')
        assert split.read_bytes() == saved
        assert page.evaluate('()=>__postil.mgr.active().view.editor.undo()')
        page.wait_for_function("""()=>!__postil.mgr.active().view.dirty && !__postil.mgr.active().view.content.textContent.includes('改稿')""")
        assert split.read_bytes() == saved and page.evaluate('()=>window.other.isConnected')
        sizes = page.evaluate('()=>window.previewSizes')
        assert sizes and max(sizes) < 4096, sizes
        print('PASS 100 KB 分屏局部更新、草稿不落盘、撤销还原、未改章节节点复用')
        assert not errors, errors
    except BaseException:
        print('页面错误', errors)
        if 'page' in locals() and not page.is_closed():
            print(page.locator('.dlg-mask, #toast, #ai-output').all_inner_texts().__str__()[:1600])
            page.screenshot(path=str(work / '错误.png'))
        raise
    finally:
        app.kill()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, required=True)
    parser.add_argument('--work', type=Path, required=True)
    args = parser.parse_args()
    args.work.mkdir(parents=True, exist_ok=True)
    run(args.exe.resolve(), Path(tempfile.mkdtemp(dir=args.work.resolve(), prefix='five-')))
