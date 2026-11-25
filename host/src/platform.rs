//! 平台相关的小功能：控制台输出、错误提示框、把窗口带到前台、光标位置与命中窗口
//!
//! 注意：不要调用 tauri 的 `Window::set_focus()`。在 Windows 上它拿不到前台权限时会用
//! `SendInput` 模拟按下 Alt 键来“抢”前台，会把按键注入到用户正在操作的其他程序。
use tauri::{Runtime, WebviewWindow};

/// 测试时设置 `POSTIL_NO_ACTIVATE=1`：窗口照常显示，但不抢前台
pub fn no_activate() -> bool {
    std::env::var_os("POSTIL_NO_ACTIVATE").is_some_and(|v| !v.is_empty() && v != "0")
}

pub fn bring_to_front<R: Runtime>(w: &WebviewWindow<R>) {
    let _ = w.show();
    if w.is_minimized().unwrap_or(false) {
        let _ = w.unminimize();
    }
    if no_activate() {
        return;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            FlashWindowEx, SetForegroundWindow, FLASHWINFO, FLASHW_TIMERNOFG, FLASHW_TRAY,
        };
        if let Ok(h) = w.hwnd() {
            let hwnd = h.0 as _;
            unsafe {
                if SetForegroundWindow(hwnd) == 0 {
                    // 没有前台权限（例如由后台进程触发）：只闪烁任务栏按钮提示用户
                    let info = FLASHWINFO {
                        cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                        hwnd,
                        dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
                        uCount: 3,
                        dwTimeout: 0,
                    };
                    FlashWindowEx(&info);
                }
            }
        }
    }
}

/// 当前光标位置（物理像素）
pub fn cursor_pos() -> Option<(i32, i32)> {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut p = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut p) != 0 {
            return Some((p.x, p.y));
        }
        None
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// 屏幕上某一点（物理像素）处最上层的顶级窗口句柄
pub fn top_window_at(x: i32, y: i32) -> Option<isize> {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
        let h = WindowFromPoint(POINT { x, y });
        if h.is_null() {
            return None;
        }
        let root = GetAncestor(h, GA_ROOT);
        Some(if root.is_null() { h as isize } else { root as isize })
    }
    #[cfg(not(windows))]
    {
        let _ = (x, y);
        None
    }
}

pub fn hwnd_of<R: Runtime>(w: &WebviewWindow<R>) -> Option<isize> {
    #[cfg(windows)]
    {
        w.hwnd().ok().map(|h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = w;
        None
    }
}

/// 当前登录会话号：同一用户的不同远程桌面会话各自单实例
pub fn session_id() -> u32 {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;
        let mut s = 0u32;
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut s) != 0 {
            return s;
        }
        0
    }
    #[cfg(not(windows))]
    {
        0
    }
}

pub fn error_box(title: &str, msg: &str) {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let t = wide(title);
        let m = wide(msg);
        MessageBoxW(std::ptr::null_mut(), m.as_ptr(), t.as_ptr(), MB_OK | MB_ICONERROR);
    }
    #[cfg(not(windows))]
    {
        eprintln!("{title}: {msg}");
    }
}

#[cfg(windows)]
pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 命令行输出。发布版是 GUI 子系统程序，没有重定向时要先附着到父进程的控制台
pub fn print(s: &str, err: bool) {
    use std::io::Write;
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Console::{
            AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
        };
        let h = GetStdHandle(if err { STD_ERROR_HANDLE } else { STD_OUTPUT_HANDLE });
        if h.is_null() || h as isize == -1 {
            if AttachConsole(ATTACH_PARENT_PROCESS) != 0 {
                if let Ok(mut f) = std::fs::OpenOptions::new().write(true).open("CONOUT$") {
                    // 控制台按 UTF-16 写，代码页是 GBK 时中文也不乱码（postil review 输出的提示词）
                    use std::os::windows::io::AsRawHandle;
                    use windows_sys::Win32::System::Console::WriteConsoleW;
                    let w: Vec<u16> = format!("\n{s}").replace('\n', "\r\n").encode_utf16().collect();
                    let mut done = 0u32;
                    let ok = w.chunks(8192).all(|c| WriteConsoleW(f.as_raw_handle() as _, c.as_ptr(), c.len() as u32, &mut done, std::ptr::null()) != 0);
                    if !ok {
                        let _ = f.write_all(format!("\n{s}").as_bytes());
                    }
                    return;
                }
            }
            return;
        }
    }
    if err {
        let _ = std::io::stderr().write_all(s.as_bytes());
    } else {
        let _ = std::io::stdout().write_all(s.as_bytes());
    }
}
