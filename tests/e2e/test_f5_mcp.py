"""Postil F5 MCP Server 端到端测试（PRD F5-01 ~ F5-05、§8.5、§10.2）。

覆盖范围：
1. F5-01 / F5-02：真实 stdio JSON-RPC 握手、10 个工具与 postil://comments/{path} 资源模板清单、stdout 纯净无杂音
2. F5-01 无界面独立模式：list_documents / add_comment / get_comments（锚点重定位与 lostComments）/ reply / resolve / reopen / delete / resources/read / 原文模式确认守卫
3. F5-05 安全边界：拒绝不支持的文件、.postil 旁路目录、.review.md 写批注、设备路径与保留文件名
4. F5-01 open_document：冷启动 Postil GUI（不阻塞 MCP stdio 管道）+ 运行中按行号、标题、批注 ID（含已解决）与视图模式定位
5. F5-02 / F5-03 / §10.2：Claude Code / Codex / Cursor 三个客户端模拟完整闭环、实时刷新、工具辨识图标与 settings.ai.agentNames 重命名
6. F5-02 get_reader_context：阅读视图与源码编辑器的可见行、当前标题、选区与激活批注
7. F5-02 validate_document：静态校验（坏链、缺图、未定义脚注、跳级标题）+ WebView 真实 Mermaid（含保守自动修复）与 KaTeX 校验，且不污染当前阅读 DOM
8. F5-04 AI 工具一键配置界面：检测 5 工具、差异预览、备份后原子写入（含 Codex TOML 保注释）、拒绝覆盖损坏配置、{mcp} 提示词自动激活（GUI + CLI）与移除配置

运行：python -X utf8 tests/e2e/test_f5_mcp.py [--exe host/target/release/postil.exe] [--work <临时目录>]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import CREATE_NO_WINDOW, ROOT, Postil, wait_for

EXE = ROOT / "host" / "target" / "release" / "postil.exe"
WORK = Path(tempfile.gettempdir())
DATA = WORK / "data"
DOCS = WORK / "docs"

results: list[tuple[str, bool, str]] = []


def case(name: str):
    def deco(fn):
        def wrap(*a, **kw):
            t0 = time.perf_counter()
            try:
                note = fn(*a, **kw) or ""
                results.append((name, True, f"{time.perf_counter() - t0:.2f}s {note}".strip()))
                print(f"  [PASS] {name} ({time.perf_counter() - t0:.2f}s) {note}", flush=True)
            except Exception as e:  # noqa: BLE001
                results.append((name, False, str(e)))
                print(f"  [FAIL] {name}: {e}", flush=True)
                raise
        return wrap
    return deco


class McpClient:
    """直接与 `postil mcp` 进程通过 stdio 通信的真实 MCP JSON-RPC 2.0 客户端。"""

    def __init__(self, exe: Path, env: dict, client_name: str = "claude-code", client_version: str = "1.0.0"):
        self.exe = Path(exe).resolve()
        self.env = dict(env)
        self.client_name = client_name
        self.client_version = client_version
        self._seq = 0
        self.proc = subprocess.Popen(
            [str(self.exe), "mcp"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.env,
            cwd=str(DOCS),
            creationflags=CREATE_NO_WINDOW,
        )
        self._stderr_chunks: list[bytes] = []
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

    def _drain_stderr(self):
        assert self.proc.stderr is not None
        while True:
            chunk = self.proc.stderr.read(4096)
            if not chunk:
                break
            self._stderr_chunks.append(chunk)

    def _send(self, obj: dict):
        assert self.proc.stdin is not None
        raw = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        self.proc.stdin.write(raw)
        self.proc.stdin.flush()

    def _recv_line(self, timeout: float = 15.0) -> dict:
        assert self.proc.stdout is not None
        box: list[bytes | Exception] = []

        def reader():
            try:
                box.append(self.proc.stdout.readline())
            except Exception as e:  # noqa: BLE001
                box.append(e)

        t = threading.Thread(target=reader, daemon=True)
        t.start()
        t.join(timeout)
        if t.is_alive():
            raise TimeoutError(f"等待 MCP stdout 响应超过 {timeout}s")
        if not box:
            raise RuntimeError("MCP stdout 提前关闭")
        if isinstance(box[0], Exception):
            raise box[0]
        line = box[0].decode("utf-8", errors="replace").strip()
        if not line:
            raise RuntimeError(f"MCP 进程异常退出（rc={self.proc.poll()}），stderr={self.stderr_text()}")
        try:
            return json.loads(line)
        except json.JSONDecodeError as e:
            raise AssertionError(f"MCP stdout 出现非 JSON-RPC 杂音：{line!r} ({e})") from e

    def request(self, method: str, params: dict | None = None, timeout: float = 15.0) -> dict:
        self._seq += 1
        req_id = self._seq
        msg: dict = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)
        while True:
            resp = self._recv_line(timeout=timeout)
            if resp.get("id") == req_id:
                return resp

    def notify(self, method: str, params: dict | None = None):
        msg: dict = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)

    def initialize(self) -> dict:
        resp = self.request(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": self.client_name, "version": self.client_version},
            },
        )
        assert "result" in resp, f"initialize 失败：{resp}"
        self.notify("notifications/initialized")
        return resp["result"]

    def call_tool(self, name: str, arguments: dict | None = None, timeout: float = 20.0) -> tuple[bool, dict | str]:
        resp = self.request("tools/call", {"name": name, "arguments": arguments or {}}, timeout=timeout)
        assert "result" in resp, f"tools/call {name} 协议错误：{resp}"
        res = resp["result"]
        is_err = bool(res.get("isError", False))
        content = res.get("content") or []
        text = content[0].get("text", "") if content else ""
        if is_err:
            return False, text
        try:
            return True, json.loads(text)
        except json.JSONDecodeError:
            return True, text

    def stderr_text(self) -> str:
        return b"".join(self._stderr_chunks).decode("utf-8", errors="replace")

    def close(self) -> int:
        try:
            if self.proc.stdin and not self.proc.stdin.closed:
                self.proc.stdin.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            rc = self.proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True)
            rc = self.proc.wait(timeout=5)
        return rc

    def __enter__(self):
        self.initialize()
        return self

    def __exit__(self, *_):
        self.close()


def comments_uri(path: Path) -> str:
    s = str(path.resolve()).replace("\\", "/")
    return "postil://comments/" + quote(s, safe="-_.~/")


# ---------------------------------------------------------------------------
# 1. 协议握手、工具清单与资源模板
@case("F5-01/02 MCP stdio 握手、10 个工具与资源模板清单")
def t_handshake_and_catalog(app: Postil):
    cli = McpClient(app.exe, app.env(), client_name="claude-code")
    try:
        info = cli.initialize()
        assert info["serverInfo"]["name"] == "postil", info
        caps = info.get("capabilities", {})
        assert "tools" in caps and "resources" in caps, caps

        tools_resp = cli.request("tools/list")
        tools = tools_resp["result"]["tools"]
        names = [t["name"] for t in tools]
        expected = [
            "list_documents",
            "get_comments",
            "add_comment",
            "reply_comment",
            "resolve_comment",
            "reopen_comment",
            "delete_comment",
            "open_document",
            "get_reader_context",
            "validate_document",
        ]
        assert names == expected, (names, expected)

        tpl_resp = cli.request("resources/templates/list")
        tpls = tpl_resp["result"]["resourceTemplates"]
        assert any(t["uriTemplate"] == "postil://comments/{path}" for t in tpls), tpls
    finally:
        rc = cli.close()
        assert rc == 0, f"关闭 stdin 后退出码应为 0，实际 {rc}"
    return f"{len(names)} 工具"


# ---------------------------------------------------------------------------
# 2. 独立模式（无 GUI 运行）：完整批注生命周期、重定位、资源读取与原文模式保护
@case("F5-01/02 无界面独立模式：批注全生命周期、锚点重定位、资源读取与原文模式守卫")
def t_standalone_lifecycle(app: Postil):
    doc = DOCS / "standalone.md"
    doc.write_text(
        "# 架构方案\n\n"
        "## 1. 性能目标\n\n"
        "服务 P99 延迟应控制在 80ms 以内。\n\n"
        "将废弃旧版接口以简化维护。\n\n"
        "## 2. 回滚策略\n\n"
        "灰度异常时 5 分钟内切回主版本。\n",
        encoding="utf-8",
    )
    (DOCS / "diagram.mmd").write_text("flowchart LR\n  A[开始] --> B[结束]\n", encoding="utf-8")
    (DOCS / "ignore.exe").write_bytes(b"MZ")

    with McpClient(app.exe, app.env(), client_name="claude-code") as cli:
        # 1. list_documents(root)
        ok, listed = cli.call_tool("list_documents", {"root": str(DOCS)})
        assert ok, listed
        names = {d["name"] for d in listed["documents"]}
        assert "standalone.md" in names and "diagram.mmd" in names and "ignore.exe" not in names, names

        # 2. get_reader_context 无 GUI 时平滑返回 running: false
        ok, ctx = cli.call_tool("get_reader_context")
        assert ok and ctx["running"] is False and ctx["open"] is False, ctx

        # 3. add_comment：quote / suggestion / line / heading / document
        ok, c1 = cli.call_tool("add_comment", {
            "path": str(doc),
            "anchor": {"quote": "80ms 以内"},
            "kind": "comment",
            "priority": "must",
            "body": "请补充压测并发量",
        })
        assert ok and c1["line"] == 5 and c1["heading"] == "1. 性能目标", c1

        ok, c2 = cli.call_tool("add_comment", {
            "path": str(doc),
            "anchor": {"quote": "将废弃旧版接口"},
            "kind": "suggestion",
            "priority": "should",
            "body": "措辞更明确",
            "replace": "在 V2.0 正式下线旧版接口",
        })
        assert ok and c2["line"] == 7, c2

        ok, c3 = cli.call_tool("add_comment", {
            "path": str(doc),
            "anchor": {"heading": "2. 回滚策略"},
            "kind": "question",
            "body": "数据库结构变更如何回滚？",
        })
        assert ok and c3["line"] == 9, c3

        ok, c4 = cli.call_tool("add_comment", {
            "path": str(doc),
            "body": "整体逻辑清晰，建议补充成本估算。",
        })
        assert ok and c4["scope"] == "document", c4

        # 4. 修改文档：前面插入 3 行、改写 c2 段落（保留所属标题 → changed）、删除 c3 所属整节（→ lost）
        doc.write_text(
            "<!-- 顶部说明 -->\n\n\n"
            "# 架构方案\n\n"
            "## 1. 性能目标\n\n"
            "服务 P99 延迟应控制在 80ms 以内。\n\n"
            "（此处整段已重写为全新方案）\n",
            encoding="utf-8",
        )
        ok, got = cli.call_tool("get_comments", {"path": str(doc), "status": "all"})
        assert ok and got["total"] == 4 and got["openCount"] == 4, got
        by_id = {c["id"]: c for c in got["comments"]}
        assert by_id[c1["id"]]["line"] == 8 and by_id[c1["id"]]["anchorStatus"] == "exact", by_id[c1["id"]]
        assert by_id[c2["id"]]["changed"] is True and by_id[c2["id"]]["anchorStatus"] == "changed", by_id[c2["id"]]
        assert by_id[c3["id"]]["lost"] is True and by_id[c3["id"]]["anchorStatus"] == "lost", by_id[c3["id"]]
        assert any(x["id"] == c3["id"] for x in got["lostComments"]), got["lostComments"]

        # 按 priority 过滤
        ok, must_only = cli.call_tool("get_comments", {"path": str(doc), "priority": "must"})
        assert ok and len(must_only["comments"]) == 1 and must_only["comments"][0]["id"] == c1["id"], must_only

        # 5. reply → resolve → reopen → delete
        ok, rep = cli.call_tool("reply_comment", {"path": str(doc), "id": c1["id"], "body": "已补充 500 QPS 压测结果"})
        assert ok and rep["messageId"].startswith("m_"), rep

        ok, res = cli.call_tool("resolve_comment", {"path": str(doc), "id": c1["id"], "note": "已更新数据"})
        assert ok and res["status"] == "resolved", res

        ok, open_list = cli.call_tool("get_comments", {"path": str(doc), "status": "open"})
        assert ok and open_list["openCount"] == 3 and open_list["resolvedCount"] == 1, open_list

        ok, reop = cli.call_tool("reopen_comment", {"path": str(doc), "id": c1["id"]})
        assert ok and reop["status"] == "open", reop

        ok, dl = cli.call_tool("delete_comment", {"path": str(doc), "id": c4["id"]})
        assert ok and dl["deleted"] is True, dl

        # 6. resources/read
        rresp = cli.request("resources/read", {"uri": comments_uri(doc)})
        assert "result" in rresp, rresp
        res_data = json.loads(rresp["result"]["contents"][0]["text"])
        assert res_data["schema"] == "https://postil.dev/schema/comments-v1.json"
        assert len(res_data["comments"]) == 3, len(res_data["comments"])
        assert res_data["comments"][0]["thread"][0]["author"]["client"] == "claude-code"

        # 7. 原文模式未确认写入保护（§6.2）
        inline_doc = DOCS / "inline-unconfirmed.md"
        inline_doc.write_text(
            "# 原文批注文档\n\n"
            "<!-- @postil id=c_in_01 kind=comment status=open\n"
            "quote: 需要确认\n"
            "[林工 2026-11-30 09:00] 请检查\n"
            "-->\n"
            "这里有一段需要确认的正文。\n",
            encoding="utf-8",
        )
        ok, err_msg = cli.call_tool("reply_comment", {"path": str(inline_doc), "id": "c_in_01", "body": "尝试直接写"})
        assert not ok and "确认" in str(err_msg), (ok, err_msg)


# ---------------------------------------------------------------------------
# 3. F5-05 安全边界
@case("F5-05 安全边界：拒绝非法文件、.postil 旁路目录、.review.md 与设备路径")
def t_security_boundaries(app: Postil):
    doc = DOCS / "standalone.md"
    sidecar = DOCS / ".postil" / "standalone.md.comments.json"
    review_doc = DOCS / "standalone.review.md"
    review_doc.write_text("# 审阅文件\n", encoding="utf-8")
    secret = DOCS / ".env"
    secret.write_text("SECRET=1\n", encoding="utf-8")

    with McpClient(app.exe, app.env(), client_name="cursor") as cli:
        for bad_path, label in [
            (str(DOCS / "ignore.exe"), "可执行文件"),
            (str(secret), ".env"),
            (str(sidecar), ".postil 旁路文件"),
            (str(review_doc), ".review.md 写批注"),
            (r"\\.\PhysicalDrive0", "设备路径"),
            (str(DOCS / "CON.md"), "保留设备名"),
            (str(DOCS / "not-exist.md"), "不存在文件"),
        ]:
            ok, msg = cli.call_tool("add_comment", {"path": bad_path, "body": "越界测试"})
            assert not ok, f"{label} 应被拒绝，实际返回：{msg}"

        # resources/read 同样拒绝 .postil 与 .env
        bad_res = cli.request("resources/read", {"uri": comments_uri(secret)})
        assert "error" in bad_res, bad_res


# ---------------------------------------------------------------------------
# 4. open_document 冷启动 + 热定位（行号 / 标题 / 批注 / 模式）
@case("F5-01 open_document 冷启动主进程与热定位（行号 / 标题 / 已解决批注 / 视图模式）")
def t_open_document_cold_and_hot(app: Postil):
    long_doc = DOCS / "guide.md"
    lines = ["# 指南总览", "", "## 第一节 背景"]
    lines += [f"背景说明段落第 {i} 行，包含足够长度便于滚动测试。" for i in range(1, 35)]
    lines += ["", "## 第二节 实现细节", "这里记录关键实现细节与边界条件。"]
    lines += [f"细节内容第 {i} 行。" for i in range(1, 35)]
    lines += ["", "## 第三节 目标架构", "目标架构聚焦单进程轻量高效。"]
    lines += [f"架构补充说明第 {i} 行，确保该章节下方仍有足够滚动空间。" for i in range(1, 45)]
    long_doc.write_text("\n".join(lines) + "\n", encoding="utf-8")

    # 先在独立模式下加一条批注并解决它，用于测试 open_document(comment_id) 自动展示已解决批注
    with McpClient(app.exe, app.env(), client_name="claude-code") as cli:
        ok, c_res = cli.call_tool("add_comment", {
            "path": str(long_doc),
            "anchor": {"quote": "关键实现细节"},
            "body": "待核对细节",
        })
        assert ok, c_res
        cid = c_res["id"]
        ok, _ = cli.call_tool("resolve_comment", {"path": str(long_doc), "id": cid, "note": "已核对"})
        assert ok

        # 冷启动：此时 Postil 主进程尚未运行，调用 open_document 拉起 GUI
        assert not app.alive()
        ok, opened = cli.call_tool("open_document", {"path": str(long_doc), "line": 40})
        assert ok and opened["launched"] is True, opened

        # 连接刚被 MCP 拉起的 Postil 主进程的 CDP 端口
        app.connect()
        page = next(iter(app.windows(1, timeout=15).values()))
        Postil.wait_loaded(page, "guide.md", timeout=15)

        # 记住主进程 PID 以便收尾清理
        dbg = page.evaluate("() => window.__TAURI_INTERNALS__.invoke('debug_state')")
        gui_pid = dbg["pid"]

        try:
            # 热定位 1：切换为 source 模式并跳到第 40 行
            ok, r1 = cli.call_tool("open_document", {"path": str(long_doc), "line": 40, "mode": "source"})
            assert ok and r1["launched"] is False, r1
            wait_for(lambda: Postil.active(page)["mode"] == "source", what="切换到源码模式")
            wait_for(lambda: Postil.active(page)["line"] >= 30, what="源码滚到第 40 行附近")

            # 热定位 2：切回 read 模式并跳到标题「第三节 目标架构」
            ok, r2 = cli.call_tool("open_document", {"path": str(long_doc), "mode": "read", "heading": "第三节 目标架构"})
            assert ok, r2
            wait_for(lambda: Postil.active(page)["mode"] == "read", what="切回阅读模式")
            wait_for(lambda: page.evaluate("""() => {
              const h = [...document.querySelectorAll('.doc.active .content h2')].find((el) => el.textContent.includes('第三节 目标架构'));
              const pane = document.querySelector('.doc.active .pane-read');
              if (!h || !pane) return false;
              const r = h.getBoundingClientRect(), p = pane.getBoundingClientRect();
              return r.top >= p.top - 10 && r.bottom <= p.bottom + 10;
            }"""), what="跳转到第三节标题")

            # 热定位 3：跳到已解决批注 cid → 应自动切换筛选显示并激活该批注
            ok, r3 = cli.call_tool("open_document", {"path": str(long_doc), "comment_id": cid})
            assert ok, r3
            wait_for(lambda: (page.evaluate("() => window.__postil.comments()") or {}).get("active") == cid, what="激活已解决批注")
            assert page.evaluate("() => window.__postil.commentUi().status") == "all"
        finally:
            app.disconnect()
            subprocess.run(["taskkill", "/PID", str(gui_pid), "/T", "/F"], capture_output=True)
            time.sleep(0.3)


# ---------------------------------------------------------------------------
# 5. 三工具闭环（Claude Code / Codex / Cursor）+ 实时刷新 + 作者图标与重命名
@case("F5-02/03 §10.2 三工具端到端闭环（Claude Code / Codex / Cursor）、实时刷新与作者重命名")
def t_three_clients_loop_and_icons(app: Postil):
    doc = DOCS / "collab.md"
    doc.write_text(
        "# 协作文档\n\n"
        "## 接口说明\n\n"
        "超时时间默认设为 10 秒。\n\n"
        "重试次数上限为 3 次。\n\n"
        "日志级别默认输出 INFO。\n",
        encoding="utf-8",
    )
    app.launch(str(doc))
    page = next(iter(app.windows(1).values()))
    Postil.wait_loaded(page, "collab.md")
    # 加宽视口确保右侧批注栏展开
    page.set_viewport_size({"width": 1320, "height": 840})

    # 人类通过 UI 创建 3 条批注（通过 comments_apply 保持稳定）
    page.evaluate("""async () => {
      const cm = window.__postil.cm();
      const now = new Date().toISOString();
      const mk = (id, quote, line, body) => ({
        op: 'upsert',
        comment: {
          id, kind: 'comment', priority: 'must', status: 'open', scope: 'range',
          anchor: { quote, prefix: '', suffix: '', line, endLine: line, heading: '接口说明', blockHash: null, element: null },
          suggestion: null, resolution: null,
          thread: [{ id: 'm_' + id, author: { name: '审阅人', kind: 'human' }, at: now, body }],
          createdAt: now, updatedAt: now,
        }
      });
      await window.__TAURI_INTERNALS__.invoke('comments_apply', {
        path: cm.path,
        ops: [
          mk('c_t1', '10 秒', 5, '建议缩短超时'),
          mk('c_t2', '3 次', 7, '确认指数退避'),
          mk('c_t3', 'INFO', 9, '生产环境改 WARN'),
        ]
      });
      await cm.load();
    }""")
    wait_for(lambda: page.evaluate("() => window.__postil.comments().counts.open") == 3, what="3 条初始批注")

    # 客户端 1：Claude Code 读取、改文档、回复并解决 c_t1
    with McpClient(app.exe, app.env(), client_name="claude-code") as claude:
        ok, got = claude.call_tool("get_comments", {"path": str(doc)})
        assert ok and got["openCount"] == 3, got
        doc.write_text(doc.read_text(encoding="utf-8").replace("10 秒", "5 秒"), encoding="utf-8")
        ok, _ = claude.call_tool("reply_comment", {"path": str(doc), "id": "c_t1", "body": "已改为 5 秒"})
        assert ok
        ok, _ = claude.call_tool("resolve_comment", {"path": str(doc), "id": "c_t1", "note": "Claude 完成"})
        assert ok

    # 客户端 2：Codex 读取、回复 c_t2 并新建一条自己的批注
    with McpClient(app.exe, app.env(), client_name="codex-cli") as codex:
        ok, got = codex.call_tool("get_comments", {"path": str(doc)})
        assert ok and got["openCount"] == 2 and got["resolvedCount"] == 1, got
        ok, _ = codex.call_tool("reply_comment", {"path": str(doc), "id": "c_t2", "body": "已采用 1s/2s/4s 退避"})
        assert ok
        ok, added = codex.call_tool("add_comment", {
            "path": str(doc),
            "anchor": {"quote": "3 次"},
            "body": "建议在配置中暴露最大重试数",
        })
        assert ok, added

    # 客户端 3：Cursor 回复并解决 c_t3
    with McpClient(app.exe, app.env(), client_name="Cursor") as cursor:
        ok, _ = cursor.call_tool("reply_comment", {"path": str(doc), "id": "c_t3", "body": "已调整默认日志级别"})
        assert ok
        ok, _ = cursor.call_tool("resolve_comment", {"path": str(doc), "id": "c_t3", "note": "Cursor 完成"})
        assert ok

    # 验证 Postil GUI 自动刷新（无需手动重载），切到全部显示以核对全部 3 个 AI 工具的名称与独立 SVG 图标
    wait_for(
        lambda: page.evaluate("() => window.__postil.comments().counts.resolved") == 2
        and page.evaluate("() => window.__postil.comments().counts.open") == 2,
        what="三工具操作实时同步到 GUI",
    )
    page.evaluate("() => window.__postil.setCommentStatus('all')")
    wait_for(
        lambda: page.evaluate("() => document.querySelectorAll('.doc.active .rail .cmt-agent-ico').length >= 4"),
        what="批注栏渲染 AI 工具图标",
    )
    agents = page.evaluate("""() => [...document.querySelectorAll('.doc.active .rail .cmt-author.agent')].map((el) => ({
      client: el.dataset.agentClient,
      text: el.textContent.trim(),
      hasSvg: !!el.querySelector('.cmt-agent-ico svg'),
    }))""")
    clients_seen = {a["client"]: a["text"] for a in agents}
    assert clients_seen.get("claude-code") == "Claude Code", agents
    assert clients_seen.get("codex") == "Codex", agents
    assert clients_seen.get("cursor") == "Cursor", agents
    assert all(a["hasSvg"] for a in agents), agents

    # F4.1 自定义 AI 作者显示名 → 现有卡片立即重画，且新写入的批注使用自定义名
    page.evaluate("() => window.__postil.setSettings({ ai: { agentNames: { 'claude-code': '架构评审官', 'codex': '代码助手' } } })")
    wait_for(
        lambda: "架构评审官" in page.evaluate("() => document.querySelector('.doc.active .rail').textContent")
        and "代码助手" in page.evaluate("() => document.querySelector('.doc.active .rail').textContent"),
        what="AI 重命名即时生效于卡片",
    )


# ---------------------------------------------------------------------------
# 6. get_reader_context（阅读视图 + 源码模式）
@case("F5-02 get_reader_context 实时阅读上下文（视口行号、当前标题、选区与源码模式）")
def t_reader_context(app: Postil):
    page = next(iter(app.windows(1).values()))
    ctx_doc = DOCS / "context.md"
    body = ["# 上下文测试文档", "## 第一章 导言"] + [f"导言段落 {i}，用于撑开足够高度以便滚动定位。" for i in range(1, 35)] + [
        "## 第二章 核心算法", "关键公式与核心选择片段在这里。",
    ] + [f"算法说明 {i}，确保第二章下方同样有足够滚动空间。" for i in range(1, 35)]
    ctx_doc.write_text("\n\n".join(body) + "\n", encoding="utf-8")

    app.send(str(ctx_doc))
    Postil.wait_loaded(page, "context.md")

    # 滚到第二章并选中一段文字
    page.evaluate("""() => {
      const v = window.__postil.mgr.active().view;
      v.jumpToHeading('第二章 核心算法');
      const p = [...v.content.querySelectorAll('p')].find((el) => el.textContent.includes('核心选择片段'));
      const r = document.createRange();
      r.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }""")
    time.sleep(0.15)

    with McpClient(app.exe, app.env(), client_name="claude-code") as cli:
        ok, ctx = cli.call_tool("get_reader_context")
        assert ok and ctx["running"] is True and ctx["open"] is True, ctx
        assert Path(ctx["path"]).name == "context.md" and ctx["mode"] == "read", ctx
        assert ctx["heading"] == "第二章 核心算法", ctx
        assert ctx["viewport"]["startLine"] >= 20 and ctx["viewport"]["endLine"] >= ctx["viewport"]["startLine"], ctx
        assert ctx["selection"] and "核心选择片段" in ctx["selection"]["text"] and ctx["selection"]["source"] == "read", ctx

        # 切到源码模式并在编辑器里选中第 2-4 行
        page.evaluate("""async () => {
          window.__postil.setMode('source');
          const v = window.__postil.mgr.active().view;
          const ed = await v.ensureEditor();
          const l1 = ed.doc.line(1);
          const l3 = ed.doc.line(3);
          ed.view.dispatch({ selection: { anchor: l1.from, head: l3.to } });
        }""")
        wait_for(lambda: Postil.active(page)["mode"] == "source" and Postil.active(page)["editor"] is True, what="源码编辑器就绪")

        ok, ctx2 = cli.call_tool("get_reader_context")
        assert ok and ctx2["mode"] == "source", ctx2
        assert ctx2["selection"] and ctx2["selection"]["source"] == "editor", ctx2
        assert ctx2["selection"]["startLine"] == 1 and ctx2["selection"]["endLine"] == 3, ctx2["selection"]


# ---------------------------------------------------------------------------
# 7. validate_document（静态 + WebView 真实 Mermaid/KaTeX 校验）
@case("F5-02 validate_document 静态与 WebView 真实渲染校验（Mermaid 自动修复 + KaTeX + 链接/图片/脚注/标题）")
def t_validate_document(app: Postil):
    page = next(iter(app.windows(1).values()))
    before_path = Postil.active(page)["path"]

    bad_doc = DOCS / "bad-validate.md"
    bad_doc.write_text(
        "# 主标题\n\n"
        "### 跳级三级标题\n\n"
        "失效链接：[不存在的文件](missing.md) 与 [缺失锚点](#no-such-anchor)。\n\n"
        "缺失图片：![图](images/missing.png)\n\n"
        "未定义脚注[^ghost]。\n\n"
        "错误公式：$\\frac{1}{$\n\n"
        "```mermaid\n"
        "flowchart TD\n"
        "    A[处理模块(含括号)] ——> B[完成]\n"
        "```\n",
        encoding="utf-8",
    )
    good_doc = DOCS / "good-validate.md"
    good_doc.write_text(
        "# 干净文档\n\n"
        "## 第一节\n\n"
        "质能方程 $E = mc^2$，站内链接 [回到顶部](#干净文档)。\n\n"
        "```mermaid\n"
        "flowchart LR\n"
        "    A[输入] --> B[输出]\n"
        "```\n",
        encoding="utf-8",
    )

    with McpClient(app.exe, app.env(), client_name="claude-code") as cli:
        ok, res = cli.call_tool("validate_document", {"path": str(bad_doc)}, timeout=25.0)
        assert ok, res
        assert res["rendererChecked"] is True and res["valid"] is False, res
        types = {i["type"] for i in res["issues"]}
        for want in ["heading-skip", "broken-link", "missing-image", "undefined-footnote", "katex", "mermaid"]:
            assert want in types, (want, res["issues"])
        mm_issues = [i for i in res["issues"] if i["type"] == "mermaid"]
        assert mm_issues and mm_issues[0]["autoFixable"] is True and '["处理模块(含括号)"]' in (mm_issues[0].get("fixSuggestion") or ""), mm_issues

        ok, clean = cli.call_tool("validate_document", {"path": str(good_doc)}, timeout=25.0)
        assert ok and clean["rendererChecked"] is True and clean["valid"] is True and clean["issues"] == [], clean

    # 校验必须在内存中进行，不影响当前激活文档
    assert Postil.active(page)["path"] == before_path


# ---------------------------------------------------------------------------
# 8. F5-04 AI 工具一键配置 UI + 备份 + Codex 保注释 + {mcp} 提示词自动激活 + 移除
@case("F5-04 AI 工具一键配置（检测 / 差异预览 / 备份原子写入 / Codex 保注释 / {mcp} 联动 / 移除）")
def t_ai_setup_ui_and_prompt_mcp(app: Postil):
    page = next(iter(app.windows(1).values()))
    ai_home = Path(app.env()["POSTIL_AI_HOME"])
    ai_home.mkdir(parents=True, exist_ok=True)

    # 预置 4 个工具目录/配置：Claude Code、Codex（含注释）、Cursor（损坏 JSON）、Gemini CLI（仅目录）
    claude_cfg = ai_home / ".claude.json"
    claude_cfg.write_text(json.dumps({"theme": "dark", "mcpServers": {"other": {"command": "echo", "args": []}}}, indent=2) + "\n", encoding="utf-8")

    codex_cfg = ai_home / ".codex" / "config.toml"
    codex_cfg.parent.mkdir(parents=True, exist_ok=True)
    codex_cfg.write_text('# 我的 Codex 全局配置\nmodel = "o3"\n', encoding="utf-8")

    cursor_cfg = ai_home / ".cursor" / "mcp.json"
    cursor_cfg.parent.mkdir(parents=True, exist_ok=True)
    cursor_cfg.write_text("{ broken json", encoding="utf-8")

    (ai_home / ".gemini").mkdir(parents=True, exist_ok=True)

    # 准备带待处理批注的文档并切过去
    prompt_doc = DOCS / "prompt-mcp.md"
    prompt_doc.write_text("# 提示词联动\n\n这段需要优化措辞。\n", encoding="utf-8")
    with McpClient(app.exe, app.env(), client_name="claude-code") as cli:
        ok, _ = cli.call_tool("add_comment", {"path": str(prompt_doc), "anchor": {"quote": "优化措辞"}, "body": "写得更精炼"})
        assert ok
    app.send(str(prompt_doc))
    Postil.wait_loaded(page, "prompt-mcp.md")
    wait_for(lambda: page.evaluate("() => window.__postil.comments().counts.open") == 1, what="待处理批注加载")

    # 配置前：复制为提示词不应包含 Postil MCP
    page.evaluate("""() => {
      window.__clip = '';
      window.__postil.useTextClipboard({ writeText: async (t) => { window.__clip = t; } });
    }""")
    page.evaluate("() => window.__postil.run('copyPrompt')")
    clip_before = wait_for(lambda: page.evaluate("() => window.__clip"), what="配置前提示词")
    assert "Postil MCP" not in clip_before, clip_before

    # 打开「配置 AI 工具」对话框（注意用代码块不返回 Promise，避免 Playwright 等待对话框关闭）
    page.evaluate("() => { window.__postil.run('aiSetup'); }")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.ai-tool-row').length === 5"), what="渲染 5 工具行")

    # 验证 Cursor 损坏配置显示 error 且按钮禁用
    cursor_state = page.evaluate("""() => {
      const row = document.querySelector('.ai-tool-row[data-tool-id="cursor"]');
      return { status: row.dataset.toolStatus, disabled: row.querySelector('.ai-tool-acts button').disabled };
    }""")
    assert cursor_state["status"] == "error" and cursor_state["disabled"] is True, cursor_state

    # 1) 一键配置 Claude Code：预览差异 → 确认备份并写入
    page.click('.ai-tool-row[data-tool-id="claude-code"] button[data-ai-act="preview-install"]')
    wait_for(lambda: page.evaluate("() => !document.querySelector('.ai-diff-panel').hidden && document.querySelectorAll('.ai-diff-line.add').length > 0"), what="Claude Code 差异预览")
    page.click('.ai-diff-panel button[data-ai-act="confirm-apply"]')
    wait_for(lambda: page.evaluate("() => document.querySelector('.ai-tool-row[data-tool-id=\"claude-code\"]').dataset.toolStatus === 'configured'"), what="Claude Code 已配置")

    # 验证备份生成 + 保留已有配置 + 写入 postil
    assert list(ai_home.glob(".claude.json.postil-bak-*")), "应创建 Claude 配置备份"
    cj = json.loads(claude_cfg.read_text(encoding="utf-8"))
    assert cj["theme"] == "dark" and "other" in cj["mcpServers"], cj
    assert cj["mcpServers"]["postil"]["args"] == ["mcp"] and cj["mcpServers"]["postil"]["type"] == "stdio", cj

    # 2) 一键配置 Codex：预览差异 → 确认备份并写入 → 验证原注释完整保留
    page.click('.ai-tool-row[data-tool-id="codex"] button[data-ai-act="preview-install"]')
    wait_for(lambda: page.evaluate("() => !document.querySelector('.ai-diff-panel').hidden && document.querySelector('.ai-diff-view').textContent.includes('mcp_servers.postil')"), what="Codex 差异预览")
    page.click('.ai-diff-panel button[data-ai-act="confirm-apply"]')
    wait_for(lambda: page.evaluate("() => document.querySelector('.ai-tool-row[data-tool-id=\"codex\"]').dataset.toolStatus === 'configured'"), what="Codex 已配置")

    assert list(codex_cfg.parent.glob("config.toml.postil-bak-*")), "应创建 Codex 配置备份"
    ct = codex_cfg.read_text(encoding="utf-8")
    assert "# 我的 Codex 全局配置" in ct and 'model = "o3"' in ct and "[mcp_servers.postil]" in ct, ct
    # Cursor 损坏文件原样不动
    assert cursor_cfg.read_text(encoding="utf-8") == "{ broken json"

    # 关闭对话框
    page.evaluate("() => window.__postil.answer('ok')")
    wait_for(lambda: page.evaluate("() => window.__postil.dialog()") is None, what="关闭 AI 配置对话框")

    # 配置后：GUI 复制为提示词 & CLI `postil review` 都应自动激活 {if mcp}！
    page.evaluate("() => { window.__clip = ''; window.__postil.run('copyPrompt'); }")
    clip_after = wait_for(lambda: page.evaluate("() => window.__clip"), what="配置后提示词")
    assert "Postil MCP" in clip_after and "reply_comment" in clip_after and "resolve_comment" in clip_after, clip_after
    page.evaluate("() => window.__postil.useTextClipboard(null)")

    cli_rev = subprocess.run([str(app.exe), "review", str(prompt_doc)], env=app.env(), capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert cli_rev.returncode == 0
    cli_txt = cli_rev.stdout.decode("utf-8", errors="replace")
    assert "Postil MCP" in cli_txt and "reply_comment" in cli_txt, cli_txt

    # 3) 移除配置：通过 UI 移除 Claude Code 与 Codex 后，{if mcp} 恢复关闭
    page.evaluate("() => { window.__postil.run('aiSetup'); }")
    wait_for(lambda: page.evaluate("() => document.querySelectorAll('.ai-tool-row').length === 5"), what="重新打开配置对话框")
    for tid in ("claude-code", "codex"):
        page.click(f'.ai-tool-row[data-tool-id="{tid}"] button[data-ai-act="preview-remove"]')
        wait_for(lambda: page.evaluate("() => !document.querySelector('.ai-diff-panel').hidden && document.querySelectorAll('.ai-diff-line.del').length > 0"), what=f"{tid} 移除差异预览")
        page.click('.ai-diff-panel button[data-ai-act="confirm-apply"]')
        wait_for(lambda t=tid: page.evaluate(f"() => document.querySelector('.ai-tool-row[data-tool-id=\"{t}\"]').dataset.toolStatus === 'not_configured'"), what=f"{tid} 已移除")
    page.evaluate("() => window.__postil.answer('ok')")

    cli_rev2 = subprocess.run([str(app.exe), "review", str(prompt_doc)], env=app.env(), capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10)
    assert cli_rev2.returncode == 0 and "Postil MCP" not in cli_rev2.stdout.decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
def main() -> int:
    global EXE, WORK, DATA, DOCS
    ap = argparse.ArgumentParser()
    ap.add_argument("pos_exe", nargs="?", help="postil.exe 路径（可选位置参数）")
    ap.add_argument("--exe", default=None, help="postil.exe 路径")
    ap.add_argument("--work", default=None, help="临时工作目录")
    ns = ap.parse_args()
    if ns.exe:
        EXE = Path(ns.exe)
    elif ns.pos_exe:
        EXE = Path(ns.pos_exe)
    if not EXE.is_file():
        print(f"找不到可执行文件：{EXE}", file=sys.stderr)
        return 1
    clean_work = ns.work is None
    WORK = Path(ns.work) if ns.work else Path(tempfile.mkdtemp(prefix="postil-e2e-f5-"))
    DATA = WORK / "data"
    DOCS = WORK / "docs"
    DOCS.mkdir(parents=True, exist_ok=True)
    print(f"Postil F5 MCP 端到端测试：{EXE}", flush=True)
    app = Postil(EXE, DATA)
    try:
        t_handshake_and_catalog(app)
        t_standalone_lifecycle(app)
        t_security_boundaries(app)
        t_open_document_cold_and_hot(app)
        t_three_clients_loop_and_icons(app)
        t_reader_context(app)
        t_validate_document(app)
        t_ai_setup_ui_and_prompt_mcp(app)
    finally:
        app.kill()
        if clean_work:
            shutil.rmtree(WORK, ignore_errors=True)

    passed = sum(1 for _, ok, _ in results if ok)
    print(f"\n结果：{passed}/{len(results)} 通过", flush=True)
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
