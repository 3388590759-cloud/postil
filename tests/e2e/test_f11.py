"""验收 Windows 便携包的全屏演示、专注、SAPI 朗读和已读进度。"""
import argparse
from pathlib import Path
import tempfile

from driver import ROOT, Postil, wait_for


def run(exe, work):
    work.mkdir(parents=True, exist_ok=True)
    story = work / '阅读辅助.md'
    story.write_text('''# 演示开场

第一页正文。

<!-- note: 开场备注 <b>文字原样显示</b>
第二行备注 -->

## 章节一

第一段的第一句。第一段的第二句。

> ## 引用标题留在本页
>
> ---

```text
---
<!-- note: 代码里的示例 -->
```

''' + '\n\n'.join(f'填充段落 {i}，用于独立验证进度和目录。' for i in range(44)) + '''

---

分隔线后的正文。 <!-- note: 分隔线备注 -->

## 章节二

最后一页正文。[^footnote]

```mermaid
flowchart LR
A[起点] --> B[终点]
```

[^footnote]: 脚注保留在最后一页。
''', encoding='utf-8')
    other = work / '朗读.md'
    other.write_text('''This is the first sentence, spoken by the installed Windows voice.
**This is the second** sentence for verifying that the highlight crosses inline formatting.

这是用于测试本机朗读的中文句子。最后一句也应该朗读。
''', encoding='utf-8')
    app = Postil(exe, work / 'data')
    errors = []

    def launch(path):
        app.launch(str(path))
        page = next(iter(app.windows(1).values()))
        page.on('pageerror', lambda e: errors.append(str(e)))
        Postil.wait_loaded(page, path.name)
        return page

    try:
        page = launch(story)
        active = page.locator('.doc.active')
        content = active.locator('.pane-read .content')
        pane = active.locator('.pane-read')
        progress = page.get_by_role('progressbar', name='阅读进度')
        toc = page.locator('.toc-item')
        if not toc.count():
            page.locator('#side-btn').click()
        wait_for(lambda: toc.filter(has_text='章节一').evaluate("n => n.classList.contains('toc-visited')"), what='首屏章节已读')
        assert '已读' not in toc.filter(has_text='章节二').get_attribute('aria-label')
        assert int(progress.get_attribute('aria-valuenow')) == 0
        assert '字 · 约' in page.locator('#sb-words').inner_text()

        def fullscreen():
            return page.evaluate('() => __TAURI__.window.getCurrentWindow().isFullscreen()')

        def flyout(item):
            page.locator('#menu-btn').click()
            page.locator('#menu').get_by_text(item, exact=True).click()

        def position():
            return pane.evaluate('n => n.scrollTop')

        pane.evaluate('n => n.scrollTop = 480')
        wait_for(lambda: 0 < int(progress.get_attribute('aria-valuenow')) < 100, what='顶部进度更新')
        before = position()
        page.keyboard.press('F5')
        presentation = page.get_by_role('dialog', name='演示模式')
        slide = presentation.get_by_role('article', name='当前幻灯片')
        notes = presentation.get_by_role('complementary', name='演讲者备注')
        slide.wait_for()
        wait_for(fullscreen, what='系统窗口进入全屏')
        assert content.count() == 1
        assert '第一页正文' in slide.inner_text() and '章节一' not in slide.inner_text()
        assert not notes.is_visible()
        page.keyboard.press('n')
        assert notes.inner_text().startswith('开场备注 <b>文字原样显示</b>\n第二行备注')
        assert not notes.locator('b').count()
        page.keyboard.press('ArrowRight')
        assert '引用标题留在本页' in slide.inner_text()
        assert not notes.is_visible()
        assert presentation.get_by_role('button', name='演讲者备注').is_disabled()
        page.keyboard.press('ArrowDown')
        assert '分隔线后的正文' in slide.inner_text()
        assert notes.inner_text() == '分隔线备注'
        page.keyboard.press('ArrowRight')
        assert '章节二' in slide.inner_text()
        slide.locator('.mermaid-svg > svg').wait_for(timeout=25000)
        slide.get_by_text('脚注保留在最后一页。', exact=False).wait_for()
        assert presentation.get_by_role('button', name='下一页').is_disabled()
        page.keyboard.press('ArrowLeft')
        assert '分隔线后的正文' in slide.inner_text()
        page.keyboard.press('Escape')
        presentation.wait_for(state='detached')
        wait_for(lambda: not fullscreen(), what='退出演示恢复窗口')
        wait_for(lambda: abs(position() - before) < 5, what='退出后恢复原阅读位置')

        # 从分屏进入专注，退出时恢复来源视图，不留下正文标记。
        page.locator('#modes [data-mode="split"]').click()
        wait_for(lambda: page.evaluate('() => __postil.editor()'), what='分屏编辑器')
        flyout('专注模式')
        page.locator('body.reading-focus').wait_for()
        wait_for(fullscreen, what='专注全屏')
        assert not page.locator('#tabbar').is_visible()
        assert not page.locator('#statusbar').is_visible()
        assert not page.locator('#sidebar').is_visible()
        assert not active.locator('.pane-source').is_visible()
        assert not progress.is_visible()
        pane.evaluate('n => n.scrollTop = 0')
        current = content.get_by_text('第一段的第一句。第一段的第二句。', exact=True)
        current.click()
        assert 'reading-focus-current' in current.get_attribute('class')
        assert float(content.get_by_text('第一页正文。', exact=True).evaluate('n => getComputedStyle(n).opacity')) < 1
        page.keyboard.press('F11')
        wait_for(lambda: not fullscreen(), what='F11 退出专注')
        assert page.locator('#tabbar').is_visible() and active.locator('.pane-source').is_visible()
        assert not content.locator('.reading-focus-current').count()
        page.locator('#modes [data-mode="read"]').click()
        page.keyboard.press('F11')
        wait_for(fullscreen, what='F11 进入专注')
        page.keyboard.press('Escape')
        wait_for(lambda: not fullscreen(), what='Esc 退出专注')

        pane.evaluate('n => n.scrollTop = n.scrollHeight')
        wait_for(lambda: progress.get_attribute('aria-valuenow') == '100', what='文末进度为 100%')
        wait_for(lambda: '已读' in toc.filter(has_text='章节二').get_attribute('aria-label'), what='目录已读同步')
        pane.evaluate('n => n.scrollTop = 0')
        page.locator('#modes [data-mode="source"]').click()
        progress.wait_for(state='hidden')
        assert '已读' in toc.filter(has_text='章节二').get_attribute('aria-label')
        assert app.send(str(other))[0] == 0
        Postil.wait_loaded(page, other.name)
        if active.get_attribute('data-mode') != 'read':
            page.locator('#modes [data-mode="read"]').click()

        # 只屏蔽网页的外部网络请求，保留本地 Tauri IPC，使用真实 SAPI。
        external = []

        def intercept(route):
            external.append(route.request.url)
            route.abort()

        page.route('http{s,}://**', lambda route: route.continue_() if '.localhost/' in route.request.url else intercept(route))
        bar = page.get_by_role('group', name='朗读控制')

        def highlighted():
            return page.evaluate("""() => {
              const h = CSS.highlights.get('postil-reading-sentence');
              return h && [...h][0]?.toString();
            }""")

        flyout('朗读全文')
        bar.wait_for()
        wait_for(lambda: (highlighted() or '').startswith('This is the first sentence'), what='SAPI 起读当前句')
        assert page.evaluate("__TAURI__.core.invoke('reading_speech', {request:{action:'done'}})") is False
        speed = bar.get_by_role('combobox', name='朗读语速')
        speed.select_option('4')
        wait_for(lambda: (highlighted() or '').startswith('This is the second sentence'), timeout=15, what='跨粗体的下一句高亮')
        assert highlighted().endswith('inline formatting.')
        wait_for(lambda: (highlighted() or '').startswith('这是用于测试'), timeout=15, what='中文句子高亮')
        bar.get_by_role('button', name='停止朗读').click()
        bar.wait_for(state='hidden')
        assert highlighted() is None
        assert page.evaluate("__TAURI__.core.invoke('reading_speech', {request:{action:'done'}})") is True

        # 从实际右键菜单朗读精确选区，正文与选区之外都不参与高亮。
        point = content.locator('strong').evaluate('''node => {
          const r = new Range();
          r.setStart(node.firstChild, 5); r.setEnd(node.firstChild, 16);
          getSelection().removeAllRanges(); getSelection().addRange(r);
          const b = r.getBoundingClientRect();
          return [b.x + b.width / 2, b.y + b.height / 2, r.toString()];
        }''')
        page.mouse.click(*point[:2], button='right')
        page.get_by_role('menuitem', name='朗读选中内容', exact=True).click()
        wait_for(lambda: highlighted() == point[2].strip(), what='精确选区高亮')
        assert speed.input_value() == '4'
        bar.wait_for(state='hidden', timeout=15000)
        assert highlighted() is None and not external, external

        # 切走标签时取消读音及高亮，再重启确认已读标记持久化。
        flyout('朗读全文')
        wait_for(highlighted, what='开始再次朗读')
        assert app.send(str(story))[0] == 0
        Postil.wait_loaded(page, story.name)
        bar.wait_for(state='hidden')
        assert highlighted() is None
        page.evaluate("() => { void __TAURI__.core.invoke('close_window'); }")
        wait_for(lambda: not app.alive(), what='正常退出以保存状态')
        page = launch(story)
        wait_for(lambda: '已读' in page.locator('.toc-item').filter(has_text='章节二').get_attribute('aria-label'), what='重启后保留已读')
        assert not errors, errors
    finally:
        app.kill()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path, default=ROOT / 'host' / 'target' / 'release' / 'postil.exe')
    parser.add_argument('--work', type=Path)
    args = parser.parse_args()
    if args.work:
        run(args.exe, args.work)
    else:
        with tempfile.TemporaryDirectory(prefix='postil-f11-') as work:
            run(args.exe, Path(work))
    print('F11 通过：演示、专注、SAPI 全文与选区朗读、阅读进度及重启持久化。')
