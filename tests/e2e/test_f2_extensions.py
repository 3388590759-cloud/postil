"""F2-08、F2-09：用真实 Windows 便携程序打开、操作、重载并导出扩展语法。"""
import argparse
from pathlib import Path
import shutil
import tempfile

from driver import Postil, ROOT, SAMPLES, wait_for
from test_f2 import write_png


SOURCE = r"""# 主文

[TOC]

## 重名
==重点 **加粗**==，H~2~O，x^2^，~~删除~~。 #项目/审阅 #123

> [!custom-type]- **复核**
> 默认隐藏。
>
> > [!tip]+ 内层
> > 默认展开。

> [!待复核] 中文类型
> 中文正文。

::: warning 发布提醒
这里有 **正文**。
:::

::: 提示栏
自定义的中文容器。
:::

## 重名
章节 [[资料#章节|去章节]]，块 [[资料#^item|去段落]]。

![[资料#章节]]

![[资料#^item]]

![[资料#章节#子节]] / ![[资料#^snippet]] / ![[资料#^章节]]

![[列表#^whole]]

![[图.png|40x20]]

![[循环]]

[[同名]] ![[缺文件]] ![[资料#不存在]] ![[../区外]]

本页结论。 ^here

![[#^here]] / [[资料库/资料#章节|明确路径]] / [[稍后新建]]

### 字面量
\==转义==、\#不着色、\[[不是双链]]。

~~~~md
[TOC]
::: warning
[[假链接]] ==假高亮== x^2^ H~2~O #假标签
::::
~~~~
"""

NOTE = """# 资料

## 章节
嵌入段有 ==重点== 和 [相邻](另页.md)。

### 子节
章节末尾。

## 其他
仅此段落。 ^item

尾部排除。

~~~text
示例代码块
~~~

^snippet
"""


def run(exe, work):
    root = work / "工作区"
    notes = root / "资料库"
    notes.mkdir(parents=True, exist_ok=True)
    (root / "另一处").mkdir(exist_ok=True)
    main = root / "主文.md"
    main.write_text(SOURCE, encoding="utf-8", newline="\r\n")
    original = main.read_bytes()
    note = notes / "资料.md"
    note.write_text(NOTE, encoding="utf-8")
    (notes / "另页.md").write_text("相邻的文件", encoding="utf-8")
    (notes / "列表.md").write_text("- 条目一\n- 条目二\n\n^whole\n", encoding="utf-8")
    (root / "循环.md").write_text("开始 ![[循环]]", encoding="utf-8")
    (work / "区外.md").write_text("区外数据", encoding="utf-8")
    for directory in [notes, root / "另一处"]:
        (directory / "同名.md").write_text(directory.name, encoding="utf-8")
    shutil.copyfile(SAMPLES / "assets" / "logo.png", notes / "图.png")
    app = Postil(exe, work / "data")
    try:
        app.launch(str(root), str(main))
        page = next(iter(app.windows(1).values()))
        Postil.wait_loaded(page, main.name)
        page.evaluate("() => window.__postil.mgr.active().view.wikiReady")
        content = page.locator(".doc.active .content")
        assert content.locator("mark strong").inner_text() == "加粗"
        assert content.locator("sup").inner_text() == "2" and content.locator("sub").inner_text() == "2"
        assert content.locator("s").inner_text() == "删除"
        assert content.locator(".md-tag").all_text_contents() == ["#项目/审阅"]
        assert content.locator("[data-container=warning] strong").inner_text() == "正文"
        assert "自定义的中文容器" in content.locator("[data-container=提示栏]").inner_text()
        assert content.locator("[data-callout=待复核] .callout-title").inner_text() == "中文类型"
        print("通过：高亮、上下标、删除线、标签、自定义容器及代码和转义边界")

        outer = content.locator("[data-callout=custom-type] > details")
        assert not outer.evaluate("e => e.open")
        outer.locator(":scope > summary").click()
        assert outer.locator("strong").first.inner_text() == "复核"
        assert outer.locator("details").evaluate("e => e.open")
        page.evaluate("() => window.__postil.mgr.active().view.update()")
        page.evaluate("() => window.__postil.mgr.active().view.wikiReady")
        assert outer.evaluate("e => e.open")
        print("通过：自定义、嵌套、默认开合、用户折叠状态随增量刷新保留")

        toc = content.locator(".md-toc")
        assert toc.locator("a").all_text_contents() == ["主文", "重名", "重名", "字面量"]
        href = toc.locator("a").nth(2).get_attribute("href")
        assert href != toc.locator("a").nth(1).get_attribute("href")
        toc.locator("a").nth(2).click()
        assert content.locator("h2").nth(1).evaluate("(e,h) => e.id === decodeURIComponent(h.slice(1))", href)
        wait_for(lambda: content.locator("h2").nth(1).evaluate("e => e.classList.contains('postil-flash')"), what="第二个同名标题实际被定位")
        assert toc.locator("li li li").count() == 1
        print("通过：文内目录、层级、重复标题及跳转")

        def embed(ref):
            return content.locator(f'[data-wiki-embed="{ref}"]').first

        section = embed("资料#章节")
        assert "章节末尾" in section.inner_text() and "尾部排除" not in section.inner_text()
        assert section.locator("mark").inner_text() == "重点"
        assert section.locator("[data-line], h2, [id]").count() == 0
        assert "资料库" in section.locator("a").evaluate("a => decodeURI(a.getAttribute('href'))")
        assert embed("资料#^item").inner_text().strip() == "仅此段落。"
        assert "章节末尾" in embed("资料#章节#子节").inner_text() and "嵌入段" not in embed("资料#章节#子节").inner_text()
        assert embed("资料#^snippet").locator("code").inner_text().strip() == "示例代码块"
        assert "找不到片段" in embed("资料#^章节").inner_text()
        assert embed("列表#^whole").locator("li").count() == 2
        assert embed("#^here").inner_text().strip() == "本页结论。"
        image = embed("图.png").locator("img")
        wait_for(lambda: image.evaluate("i => i.complete && i.naturalWidth === 128"), what="嵌入图片解码")
        assert image.evaluate("i => [i.width,i.height]") == [40, 20]
        print("通过：跨目录图片、尺寸、标题与整块嵌入、相对资源与宿主行号隔离")
        assert "循环嵌入" in embed("循环").inner_text()
        assert "多个同名" in content.locator('[data-wiki-link="同名"]').get_attribute("title")
        assert "找不到" in embed("缺文件").inner_text() and "找不到片段" in embed("资料#不存在").inner_text()
        assert "区外数据" not in content.inner_text()
        print("通过：循环引用、歧义、缺文件、缺片段和工作区边界")

        wait_for(lambda: page.evaluate("(p) => Object.keys(window.__postil.watchModes()).some(k => k.toLowerCase() === p.toLowerCase())", str(note)),
                 what="登记未打开的嵌入文档监视")
        note.write_text(NOTE.replace("章节末尾", "更新后章节"), encoding="utf-8")
        wait_for(lambda: "更新后章节" in section.inner_text(), what="嵌入随未打开的文件更新", timeout=12)
        write_png(notes / "图.png", 64, 32)
        wait_for(lambda: image.evaluate("i => i.complete && i.naturalWidth === 64"), what="图片原位替换", timeout=12)

        for label, target in [("去章节", "章节"), ("去段落", "^item")]:
            content.get_by_text(label, exact=True).click()
            Postil.wait_loaded(page, note.name)
            wait_for(lambda: page.evaluate("(id) => window.__postil.mgr.active().view.findAnchor(id)?.classList.contains('postil-flash')", target),
                     what=f"目标 {target} 实际被定位")
            page.evaluate("(p) => window.__postil.mgr.activatePath(p)", str(main))
            Postil.wait_loaded(page, main.name)
        print("通过：双链别名点击打开目标文件与锚点")

        output = work / "阅读.html"
        page.evaluate("(p) => window.__postil.exportHtml(p)", str(output))
        html = output.read_text(encoding="utf-8")
        assert "更新后章节" in html and "data:image/png" in html
        assert main.read_bytes() == original
        print("通过：外部修改后跟随、离线 HTML 导出及宿主文件逐字节保持")

        (root / "稍后新建.md").write_text("现在存在", encoding="utf-8")
        content.get_by_text("稍后新建", exact=True).click()
        Postil.wait_loaded(page, "稍后新建.md")
        page.evaluate("(p) => window.__postil.mgr.activatePath(p)", str(main))
        page.evaluate("() => window.__postil.setWorkspace(null)")
        page.evaluate("() => window.__postil.mgr.active().view.wikiReady")
        assert "找不到" in embed("资料#章节").inner_text()
        content.get_by_text("明确路径", exact=True).click()
        Postil.wait_loaded(page, note.name)
        print("通过：点击时重新解析新建文件，关闭工作区后显式相对路径仍可跳转")
    finally:
        app.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=ROOT / "host/target/release/postil.exe")
    parser.add_argument("--work", type=Path, default=None)
    args = parser.parse_args()
    run(args.exe, args.work or Path(tempfile.mkdtemp(prefix="postil-f2-extensions-")))
