"""从最终包测量普通文档的空闲私有内存，WebView2 不启用远程调试。"""

import argparse
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import shutil
import subprocess
import time

import psutil
import win32con
import win32gui

from driver import CREATE_NO_WINDOW, Postil, wait_for


USER32 = ctypes.windll.user32
USER32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
USER32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
USER32.GetDpiForWindow.argtypes = [wintypes.HWND]
DWMAPI = ctypes.windll.dwmapi
DWMAPI.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
DWMWA_CLOAKED = 14
MIB = 1024 ** 2


def process_memory(pid):
    root = psutil.Process(pid)
    result = []
    for process in [root, *root.children(recursive=True)]:
        try:
            args = process.cmdline()
            if any(arg.startswith('--remote-debugging-') for arg in args):
                raise RuntimeError('采样实例开启了 WebView2 远程调试')
            role = next((arg[7:] for arg in args if arg.startswith('--type=')), process.name())
            memory = process.memory_full_info()
            row = {'pid': process.pid, 'role': role, 'privateWorkingSet': memory.uss,
                   'privateCommit': memory.private}
            if role == 'msedgewebview2.exe':
                row['runtime'] = Path(process.exe()).parent.name
            result.append(row)
        except psutil.NoSuchProcess:
            continue
    roles = {row['role'] for row in result}
    if not {'msedgewebview2.exe', 'renderer'}.issubset(roles):
        raise RuntimeError('采样时 WebView2 浏览器或渲染进程缺失')
    return result


def collect(exe, document, profile, desktop, require_foreground=False):
    app = Postil(exe, profile)
    app.desktop = desktop
    (profile / 'settings.json').write_text(
        '{"general":{"language":"zh-CN","updateCheck":"off"}}', encoding='utf-8')
    env = app.env()
    env.pop('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', None)
    previous_dpi = USER32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    title = document.name + ' - Postil'
    try:
        app._start_desktop_worker()
        app.proc = subprocess.Popen([str(exe), str(document)], cwd=document.parent, env=env,
                                    creationflags=CREATE_NO_WINDOW)
        app.desktop_worker.stdin.write(f'{app.proc.pid}\n')
        app.desktop_worker.stdin.close()

        def shown_window():
            if app._placed_windows() != 1:
                return None
            handles = (Path(app.desktop_state.name) / 'windows.txt').read_text().split()
            if len(handles) != 2 or int(handles[0]) != app.proc.pid:
                return None
            hwnd = int(handles[1])
            return hwnd if win32gui.GetWindowText(hwnd) == title and win32gui.IsWindowVisible(hwnd) else None

        hwnd = wait_for(shown_window, timeout=20, interval=0.025, what=title)
        if require_foreground:
            print(f'等待前台窗口 {title}', flush=True)
            wait_for(lambda: win32gui.GetForegroundWindow() == hwnd, timeout=45, what='采样窗口进入前台')
        shown_at = time.monotonic()
        rows = []
        for interval in (5, 11, 30):
            time.sleep(max(0, shown_at + interval - time.monotonic()))
            cloak = wintypes.DWORD()
            result = DWMAPI.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(cloak), ctypes.sizeof(cloak))
            foreground = win32gui.GetForegroundWindow() == hwnd
            minimized = bool(win32gui.IsIconic(hwnd))
            if require_foreground and (not foreground or result != 0 or cloak.value or minimized):
                raise RuntimeError('采样窗口已离开前台或被虚拟桌面遮蔽')
            rows.append({'seconds': round(time.monotonic() - shown_at, 3), 'window': int(hwnd),
                         'clientPixels': win32gui.GetClientRect(hwnd)[2:], 'dpi': USER32.GetDpiForWindow(hwnd),
                         'cloaked': cloak.value if result == 0 else None, 'minimized': minimized,
                         'foreground': foreground,
                         'processes': process_memory(app.proc.pid)})
        win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
        app.proc.wait(timeout=10)
        return rows
    finally:
        app.kill()
        if previous_dpi:
            USER32.SetThreadDpiAwarenessContext(previous_dpi)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', required=True, type=Path)
    parser.add_argument('--document', required=True, type=Path)
    parser.add_argument('--desktop', required=True, type=int)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--runs', type=int, default=2)
    parser.add_argument('--foreground', action='store_true', help='要求测试窗口在指定的活动桌面上保持前台')
    parser.add_argument('--max-stable-bytes', type=int, help='第 30 秒的进程树私有工作集上限，单位字节')
    args = parser.parse_args()
    if args.runs < 1:
        parser.error('--runs 至少为 1')
    if args.max_stable_bytes is not None and args.max_stable_bytes <= 0:
        parser.error('--max-stable-bytes 必须为正数')
    work = args.out.resolve()
    work.mkdir(parents=True, exist_ok=False)
    doc = work / args.document.name
    shutil.copyfile(args.document, doc)
    budget_failed = False
    with (work / 'samples.jsonl').open('w', encoding='utf-8') as output:
        for run in range(1, args.runs + 1):
            rows = collect(args.exe.resolve(), doc, work / f'profile-{run}', args.desktop, args.foreground)
            stable = sum(p['privateWorkingSet'] for p in rows[-1]['processes'])
            limit = args.max_stable_bytes
            output.write(json.dumps({'run': run, 'desktop': args.desktop, 'stablePrivateBytes': stable,
                                     'limitBytes': limit, 'samples': rows}, ensure_ascii=False) + '\n')
            output.flush()
            for row in rows:
                total = sum(p['privateWorkingSet'] for p in row['processes'])
                gpu = sum(p['privateWorkingSet'] for p in row['processes'] if p['role'] == 'gpu-process')
                print(f'第 {run} 轮 {row["seconds"]:.1f} s  总计 {total / MIB:.1f} MiB  GPU {gpu / MIB:.1f} MiB', flush=True)
            if limit is not None and stable > limit:
                budget_failed = True
                print(f'第 {run} 轮超过上限 {limit} 字节', flush=True)
    return 1 if budget_failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
