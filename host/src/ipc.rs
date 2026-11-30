//! 单实例与本地 IPC（F1-02、F5-01）
//!
//! - 实例锁：命名互斥体 `Local\postil-<会话>-<哈希>`，持有者是主进程。哈希取自数据目录和用户名，
//!   所以测试用的隔离数据目录不会和用户自己的实例互相干扰。
//! - 通道：命名管道 `\\.\pipe\postil-<会话>-<哈希>`，每条消息一行 JSON。`postil mcp` 子进程
//!   也复用这条通道与正在运行的主进程同步（刷新批注、打开并定位文档、读取阅读上下文、调用渲染校验）。
//! - 后启动的进程把打开请求交给主进程后立即退出；交之前调用 `AllowSetForegroundWindow`，
//!   让主进程有权把窗口带到前台。
use crate::cli::OpenRequest;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

/// MCP `open_document`（PRD §8.5）通过本地 IPC 交给主进程的定位请求
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenDocReq {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
    Open(OpenRequest),
    Ping,
    OpenDocument(OpenDocReq),
    ListState,
    NotifyComments {
        path: String,
        #[serde(default)]
        updated_doc: bool,
        #[serde(default)]
        author: Option<String>,
        #[serde(default)]
        action: Option<String>,
    },
    GetReaderContext,
    GetCommentLocs {
        path: String,
    },
    ValidateRender {
        path: String,
        text: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Response {
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl Response {
    fn ok(data: Option<Value>) -> Self {
        Self { ok: true, error: None, pid: std::process::id(), data }
    }

    fn err(msg: impl Into<String>) -> Self {
        Self { ok: false, error: Some(msg.into()), pid: std::process::id(), data: None }
    }
}

pub fn instance_key(data_dir: &Path) -> String {
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default();
    let s = format!("{}|{}", crate::util::path_key(&data_dir.to_string_lossy()), user.to_lowercase());
    format!("postil-{}-{:016x}", crate::platform::session_id(), crate::util::fnv64(s.as_bytes()))
}

pub enum Role {
    Primary(Lock),
    Secondary(Lock),
}

pub enum Forwarded {
    Done,
    /// 等待期间原来的主进程退出了，由本进程接任
    BecamePrimary(Lock),
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::fs::OpenOptions;
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::io::AsRawHandle;
    use std::time::Instant;
    use tauri::{AppHandle, Runtime};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
    use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};
    use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

    pub struct Lock(HANDLE);
    unsafe impl Send for Lock {}

    impl Lock {
        /// 等待最多 `ms` 毫秒尝试拿到锁（原持有者退出后才能拿到）
        fn try_take(&self, ms: u32) -> bool {
            if self.0.is_null() {
                std::thread::sleep(Duration::from_millis(ms as u64));
                return false;
            }
            let r = unsafe { WaitForSingleObject(self.0, ms) };
            r == WAIT_OBJECT_0 || r == WAIT_ABANDONED
        }
    }

    impl Drop for Lock {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ReleaseMutex(self.0);
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub fn acquire(key: &str) -> Role {
        let name = crate::platform::wide(&format!("Local\\{key}"));
        let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if h.is_null() {
            // 极少见：创建互斥体失败时退化为“总是主进程”
            return Role::Primary(Lock(std::ptr::null_mut()));
        }
        let lock = Lock(h);
        if lock.try_take(0) {
            Role::Primary(lock)
        } else {
            Role::Secondary(lock)
        }
    }

    pub fn pipe_name(key: &str) -> String {
        format!(r"\\.\pipe\{key}")
    }

    /// 通用一次性本地 IPC 调用（`postil mcp` 与主进程通信用）。
    /// 主进程未运行时返回 `Ok(None)`，由调用方平滑回退到独立磁盘模式。
    pub fn call(key: &str, req: &Request, timeout: Duration) -> Result<Option<Response>, String> {
        let name = pipe_name(key);
        let wname = crate::platform::wide(&name);
        let msg = serde_json::to_string(req).map_err(|e| e.to_string())? + "\n";
        let allow_fg = matches!(req, Request::Open(_) | Request::OpenDocument(_));
        let deadline = Instant::now() + timeout;
        loop {
            match OpenOptions::new().read(true).write(true).open(&name) {
                Ok(mut f) => {
                    if allow_fg {
                        unsafe {
                            let mut pid = 0u32;
                            if GetNamedPipeServerProcessId(f.as_raw_handle() as HANDLE, &mut pid) != 0 {
                                AllowSetForegroundWindow(pid);
                            }
                        }
                    }
                    f.write_all(msg.as_bytes()).map_err(|e| e.to_string())?;
                    let _ = f.flush();
                    let mut line = String::new();
                    BufReader::new(&f).read_line(&mut line).map_err(|e| e.to_string())?;
                    if line.trim().is_empty() {
                        return Err("主进程未返回回复".into());
                    }
                    let resp: Response = serde_json::from_str(line.trim()).map_err(|e| format!("无法解析回复：{e}"))?;
                    return Ok(Some(resp));
                }
                Err(e) if e.raw_os_error() == Some(2) => {
                    // ERROR_FILE_NOT_FOUND：主进程未运行
                    return Ok(None);
                }
                Err(e) if e.raw_os_error() == Some(231) => {
                    // ERROR_PIPE_BUSY：等待空闲管道实例
                    if Instant::now() >= deadline {
                        return Err("等待主进程响应超时".into());
                    }
                    unsafe {
                        WaitNamedPipeW(wname.as_ptr(), 200);
                    }
                }
                Err(e) => return Err(format!("连接 Postil 主进程失败：{e}")),
            }
        }
    }

    pub fn forward(key: &str, req: &OpenRequest, lock: Lock) -> Result<Forwarded, String> {
        let name = pipe_name(key);
        let wname = crate::platform::wide(&name);
        let msg = serde_json::to_string(&Request::Open(req.clone())).map_err(|e| e.to_string())? + "\n";
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match OpenOptions::new().read(true).write(true).open(&name) {
                Ok(mut f) => {
                    unsafe {
                        let mut pid = 0u32;
                        if GetNamedPipeServerProcessId(f.as_raw_handle() as HANDLE, &mut pid) != 0 {
                            AllowSetForegroundWindow(pid);
                        }
                    }
                    f.write_all(msg.as_bytes()).map_err(|e| e.to_string())?;
                    let mut line = String::new();
                    BufReader::new(&f).read_line(&mut line).map_err(|e| e.to_string())?;
                    let resp: Response = serde_json::from_str(line.trim()).map_err(|e| format!("无法解析回复：{e}"))?;
                    return if resp.ok { Ok(Forwarded::Done) } else { Err(resp.error.unwrap_or_else(|| "未知错误".into())) };
                }
                Err(e) if e.raw_os_error() == Some(231) => unsafe {
                    // ERROR_PIPE_BUSY：所有实例都在忙，等一个空闲实例
                    WaitNamedPipeW(wname.as_ptr(), 500);
                },
                Err(_) => {
                    // 管道还没建好（主进程正在启动）或主进程正在退出
                    if lock.try_take(50) {
                        return Ok(Forwarded::BecamePrimary(lock));
                    }
                }
            }
            if Instant::now() > deadline {
                return Err("等待超过 10 秒".into());
            }
        }
    }

    /// 主进程：在后台循环接收连接
    pub fn serve<R: Runtime>(app: AppHandle<R>, key: String) {
        tauri::async_runtime::spawn(async move {
            let name = pipe_name(&key);
            let mut server = match ServerOptions::new().first_pipe_instance(true).reject_remote_clients(true).create(&name) {
                Ok(s) => s,
                Err(e) => {
                    crate::log_err!("创建命名管道失败：{e}");
                    return;
                }
            };
            loop {
                if let Err(e) = server.connect().await {
                    crate::log_err!("命名管道连接失败：{e}");
                }
                let client = server;
                server = match ServerOptions::new().reject_remote_clients(true).create(&name) {
                    Ok(s) => s,
                    Err(e) => {
                        crate::log_err!("创建命名管道实例失败：{e}");
                        return;
                    }
                };
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = handle(app, client).await {
                        crate::log_err!("处理本地请求失败：{e}");
                    }
                });
            }
        });
    }

    async fn handle<R: Runtime>(app: AppHandle<R>, client: NamedPipeServer) -> std::io::Result<()> {
        let (r, mut w) = tokio::io::split(client);
        // 放宽至 16 MB，支持 ValidateRender 传入大文档正文
        let mut reader = tokio::io::BufReader::new(r.take(16 * 1024 * 1024));
        let mut line = String::new();
        reader.read_line(&mut line).await?;
        let resp = match serde_json::from_str::<Request>(line.trim()) {
            Ok(Request::Open(req)) => match crate::wm::open(&app, req, None) {
                Ok(()) => Response::ok(None),
                Err(e) => Response::err(e),
            },
            Ok(Request::Ping) => Response::ok(None),
            Ok(Request::OpenDocument(req)) => match crate::wm::mcp_open_document(&app, req) {
                Ok(data) => Response::ok(Some(data)),
                Err(e) => Response::err(e),
            },
            Ok(Request::ListState) => Response::ok(Some(crate::wm::mcp_list_state(&app))),
            Ok(Request::NotifyComments { path, updated_doc, author, action }) => {
                crate::wm::mcp_notify_comments(&app, path, updated_doc, author, action);
                Response::ok(None)
            }
            Ok(Request::GetReaderContext) => match crate::wm::mcp_reader_context(&app).await {
                Ok(data) => Response::ok(Some(data)),
                Err(e) => Response::err(e),
            },
            Ok(Request::GetCommentLocs { path }) => match crate::wm::mcp_comment_locs(&app, &path).await {
                Ok(data) => Response::ok(Some(data)),
                Err(e) => Response::err(e),
            },
            Ok(Request::ValidateRender { path, text }) => match crate::wm::mcp_validate_render(&app, &path, &text).await {
                Ok(data) => Response::ok(Some(data)),
                Err(e) => Response::err(e),
            },
            Err(e) => Response::err(format!("无法解析请求：{e}")),
        };
        let mut out = serde_json::to_string(&resp).unwrap_or_default();
        out.push('\n');
        w.write_all(out.as_bytes()).await?;
        w.flush().await?;
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    //! macOS / Linux 的单实例（Unix 套接字）随 1.1 / 1.2 实现；现在每次启动都是独立进程
    use super::*;
    use tauri::{AppHandle, Runtime};

    pub struct Lock;

    pub fn acquire(_key: &str) -> Role {
        Role::Primary(Lock)
    }

    pub fn call(_key: &str, _req: &Request, _timeout: Duration) -> Result<Option<Response>, String> {
        Ok(None)
    }

    pub fn forward(_key: &str, _req: &OpenRequest, lock: Lock) -> Result<Forwarded, String> {
        Ok(Forwarded::BecamePrimary(lock))
    }

    pub fn serve<R: Runtime>(_app: AppHandle<R>, _key: String) {}
}

pub use imp::{acquire, call, forward, serve, Lock};
