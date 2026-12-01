"""Postil 端到端测试驱动。

约束（测试机同时有人在用）：
- 不注入任何全局键盘或鼠标输入；页面内操作一律走 CDP（Playwright connect_over_cdp）
- 窗口不抢前台（POSTIL_NO_ACTIVATE=1）
- 进程按 PID 结束，不按映像名
- 数据目录和文件关联注册表根都是隔离的，不碰真实配置
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "tests" / "samples"
CREATE_NO_WINDOW = 0x08000000


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(fn, timeout=10.0, interval=0.05, what="条件"):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
            last = v
        except Exception as e:  # noqa: BLE001
            last = e
        time.sleep(interval)
    raise TimeoutError(f"等待{what}超时，最后一次结果：{last!r}")


class Postil:
    def __init__(self, exe: Path, data_dir: Path):
        self.exe = Path(exe).resolve()
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.port = free_port()
        self.proc: subprocess.Popen | None = None
        self.pw = None
        self.browser = None
        config = Path(os.environ.get("LOCALAPPDATA", "")) / "PostilTests" / "desktop.json"
        self.desktop = json.loads(config.read_text(encoding="utf-8-sig"))["number"] if config.is_file() else None
        self.desktop_worker = None
        self.desktop_state = None

    def env(self) -> dict:
        e = dict(os.environ)
        e["POSTIL_DATA_DIR"] = str(self.data_dir)
        # 隔离 AI 工具配置目录，不触碰本机真实 ~/.claude.json / ~/.codex/config.toml 等配置
        e["POSTIL_AI_HOME"] = str(self.data_dir / "ai-home")
        # 测试窗口不抢前台，常被用户正在用的程序挡住；拖放落点只按 Postil 自己的窗口判断
        e["POSTIL_HIT_TEST"] = "rect"
        e["POSTIL_NO_ACTIVATE"] = "1"
        e["POSTIL_ASSOC_ROOT"] = f"Software\\PostilE2E-{os.getpid()}"
        e["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={self.port}"
        return e

    # ---------- 进程 ----------
    def launch(self, *args: str) -> subprocess.Popen:
        """启动主进程（应用当前没有运行）"""
        self.port = free_port()
        try:
            if self.desktop is not None:
                self._start_desktop_worker()
            self.proc = subprocess.Popen([str(self.exe), *args], env=self.env(), cwd=str(SAMPLES),
                                         creationflags=CREATE_NO_WINDOW, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if self.desktop_worker:
                self.desktop_worker.stdin.write(f"{self.proc.pid}\n")
                self.desktop_worker.stdin.close()
            self.connect()
            if self.desktop_worker:
                wait_for(lambda: self._placed_windows() >= 1, what=f"测试窗口进入桌面 {self.desktop}")
        except BaseException:
            self.kill()
            raise
        return self.proc

    def _start_desktop_worker(self):
        self._stop_desktop_worker()
        self.desktop_state = tempfile.TemporaryDirectory(prefix="postil-desktop-", dir=self.data_dir.parent)
        folder = Path(self.desktop_state.name)
        command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-File",
                   str(Path(__file__).with_name("virtual_desktop.ps1")), str(self.desktop), str(folder), str(os.getpid())]
        self.desktop_worker = subprocess.Popen(command, stdin=subprocess.PIPE, text=True, creationflags=CREATE_NO_WINDOW)
        deadline = time.monotonic() + 20
        while not (folder / "ready").exists():
            if self.desktop_worker.poll() is not None or time.monotonic() >= deadline:
                detail = folder / "error.txt"
                raise RuntimeError(detail.read_text(encoding="utf-8") if detail.exists() else "测试桌面未就绪")
            time.sleep(0.05)

    def _placed_windows(self):
        if self.desktop_worker.poll() is not None:
            return 0
        state = Path(self.desktop_state.name) / "windows.txt"
        fields = state.read_text().split() if state.is_file() else []
        return len(fields) - 1 if fields and fields[0] == str(self.proc.pid) else 0

    def _stop_desktop_worker(self):
        if self.desktop_worker:
            if self.desktop_worker.poll() is None:
                self.desktop_worker.terminate()
            self.desktop_worker.wait(timeout=10)
            self.desktop_worker = None
        if self.desktop_state:
            self.desktop_state.cleanup()
            self.desktop_state = None

    def send(self, *args: str, timeout=15.0) -> tuple[int, float]:
        """应用已运行时再启动一次（模拟双击文件）：返回 (退出码, 耗时秒)"""
        t0 = time.perf_counter()
        p = subprocess.run([str(self.exe), *args], env=self.env(), cwd=str(SAMPLES),
                           creationflags=CREATE_NO_WINDOW, capture_output=True, timeout=timeout)
        return p.returncode, time.perf_counter() - t0

    def kill(self):
        """强制结束主进程（按 PID，连同 WebView2 子进程）"""
        self.disconnect()
        if self.proc and self.proc.poll() is None:
            subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                pass
        self.proc = None
        self._stop_desktop_worker()

    def alive(self) -> bool:
        return bool(self.proc and self.proc.poll() is None)

    # ---------- CDP ----------
    def connect(self):
        self.disconnect()
        self.pw = sync_playwright().start()
        url = f"http://127.0.0.1:{self.port}"
        self.browser = wait_for(lambda: self._try_connect(url), timeout=20, interval=0.2, what="CDP 端口")

    def _try_connect(self, url):
        try:
            return self.pw.chromium.connect_over_cdp(url, timeout=2000)
        except Exception:  # noqa: BLE001
            return None

    def disconnect(self):
        try:
            if self.browser:
                self.browser.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            if self.pw:
                self.pw.stop()
        except Exception:  # noqa: BLE001
            pass
        self.browser = None
        self.pw = None

    def pages(self):
        out = []
        for ctx in self.browser.contexts:
            for p in ctx.pages:
                try:
                    if p.evaluate("() => !!(window.__postil && window.__postil.mgr)"):
                        out.append(p)
                except Exception:  # noqa: BLE001
                    pass
        return out

    def windows(self, n: int | None = None, timeout=10.0):
        """等到有 n 个就绪的窗口，返回 {label: page}"""
        def ok():
            ps = self.pages()
            ready = {}
            for p in ps:
                try:
                    if p.evaluate("() => window.__postil.bootMs != null"):
                        ready[p.evaluate("() => window.__postil.label")] = p
                except Exception:  # noqa: BLE001
                    pass
            if n is not None and len(ready) != n:
                return None
            if ready and self.desktop_worker and self._placed_windows() < len(ready):
                return None
            return ready or None
        return wait_for(ok, timeout=timeout, what=f"{n} 个窗口就绪")

    @staticmethod
    def active(page):
        return page.evaluate("() => window.__postil.active()")

    @staticmethod
    def snapshot(page):
        return page.evaluate("() => window.__postil.snapshot()")

    @staticmethod
    def wait_loaded(page, name: str | None = None, timeout=10.0):
        def ok():
            a = page.evaluate("() => window.__postil.active()")
            if not a or not a["loaded"]:
                return None
            if name and not (a["path"] or "").endswith(name):
                return None
            return a
        return wait_for(ok, timeout=timeout, what=f"{name or '当前标签'}加载完成")

    def debug_state(self, page):
        return page.evaluate("() => window.__TAURI__.core.invoke('debug_state')")

    def read_json(self, name):
        p = self.data_dir / name
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None

    def log_text(self) -> str:
        p = self.data_dir / "postil.log"
        return p.read_text(encoding="utf-8", errors="replace") if p.exists() else ""
