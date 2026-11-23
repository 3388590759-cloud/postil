//! 前端可调用的命令
use crate::cli::{path_string, OpenItem, OpenRequest};
use crate::model::*;
use crate::wm::{self, core};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitData {
    label: String,
    version: &'static str,
    platform: &'static str,
    tabs: Vec<TabState>,
    active: Option<usize>,
    workspace: Option<String>,
    side: Option<SideState>,
    data_dir: String,
    portable: bool,
    windows: usize,
}

/// 页面启动时调用一次：取回本窗口的初始标签（含就绪前到达的打开请求）
#[tauri::command]
pub fn init_window<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<InitData, String> {
    let c = core(&app);
    let mut st = c.lock();
    let n = st.windows.len();
    let w = st.win_mut(window.label()).ok_or("窗口未登记")?;
    w.ready = true;
    for t in &mut w.tabs {
        t.sanitize();
    }
    if let Some(ws) = &w.workspace {
        let _ = app.asset_protocol_scope().allow_directory(ws, true);
    }
    let toasts = std::mem::take(&mut w.toasts);
    let init = InitData {
        label: w.label.clone(),
        version: VERSION,
        platform: std::env::consts::OS,
        tabs: w.tabs.clone(),
        active: w.active,
        workspace: w.workspace.clone(),
        side: w.side,
        data_dir: c.paths.data_dir.display().to_string(),
        portable: c.paths.portable,
        windows: n,
    };
    drop(st);
    // 就绪前到达的提示：页面先注册监听再调用 init_window，这时发出去一定能收到
    for (msg, error) in toasts {
        wm::toast(&app, window.label(), &msg, error);
    }
    Ok(init)
}

#[tauri::command]
pub fn show_window<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) {
    wm::show(&app, window.label());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WinReport {
    tabs: Vec<TabState>,
    active: Option<usize>,
    workspace: Option<String>,
    #[serde(default)]
    side: Option<SideState>,
}

/// 前端在标签变化、滚动停止后上报本窗口的状态
#[tauri::command]
pub fn report_window<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, state: WinReport) {
    let c = core(&app);
    let mut st = c.lock();
    let mut tabs = state.tabs;
    for t in &mut tabs {
        t.sanitize();
        t.jump = None;
    }
    let prev = st.win(window.label()).map(|w| w.tabs.clone()).unwrap_or_default();
    st.remember_tabs(&prev, &tabs);
    if let Some(w) = st.win_mut(window.label()) {
        w.active = state.active.filter(|a| *a < tabs.len());
        w.tabs = tabs;
        w.workspace = state.workspace;
        if let Some(mut s) = state.side {
            s.sanitize();
            w.side = Some(s);
        }
    }
    drop(st);
    c.touch();
}

#[tauri::command]
pub async fn read_doc<R: Runtime>(app: AppHandle<R>, path: String, encoding: Option<String>) -> Result<crate::docs::DocData, String> {
    if let Some(dir) = Path::new(&path).parent() {
        // 渲染页只能读取已打开文档所在目录里的资源（§6.3）
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }
    tauri::async_runtime::spawn_blocking(move || crate::docs::read_doc(&path, encoding.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_dir<R: Runtime>(app: AppHandle<R>, path: String) -> Result<Vec<crate::docs::DirEntry>, String> {
    let _ = app.asset_protocol_scope().allow_directory(&path, true);
    tauri::async_runtime::spawn_blocking(move || crate::docs::list_dir(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_paths<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, items: Vec<OpenItem>, new_window: Option<bool>) -> Result<(), String> {
    wm::open(&app, OpenRequest { items, new_window: new_window.unwrap_or(false) }, Some(window.label().to_string()))
}

#[tauri::command]
pub async fn pick_and_open<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, folder: Option<bool>) -> Result<(), String> {
    let label = window.label().to_string();
    let mut d = app.dialog().file().set_parent(&window);
    let picked: Vec<String> = if folder.unwrap_or(false) {
        d = d.set_title("选择作为工作区的文件夹");
        d.blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| vec![path_string(&p)]).unwrap_or_default()
    } else {
        d = d
            .set_title("打开文件")
            .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "mdx"])
            .add_filter("图表与数据", &["mmd", "dot", "csv", "tsv", "json", "yaml", "yml", "log", "txt"])
            .add_filter("所有文件", &["*"]);
        d.blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .map(|p| path_string(&p))
            .collect()
    };
    if picked.is_empty() {
        return Ok(());
    }
    let items = picked.into_iter().map(|path| OpenItem { path, line: None }).collect();
    wm::open(&app, OpenRequest { items, new_window: false }, Some(label))
}

#[tauri::command]
pub async fn tab_drop<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, tab: TabState, last: bool, cursor: Option<(i32, i32)>, new_window: Option<bool>) -> Result<wm::DropResult, String> {
    wm::tab_drop(&app, &window, tab, last, cursor, new_window.unwrap_or(false))
}

#[tauri::command]
pub fn push_closed<R: Runtime>(app: AppHandle<R>, tab: TabState, index: usize) {
    if tab.path.is_none() {
        return;
    }
    let c = core(&app);
    let mut t = tab;
    t.sanitize();
    t.jump = None;
    c.lock().push_closed(Closed::Tab { tab: t, index });
    c.touch();
}

#[tauri::command]
pub async fn reopen_closed<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<Option<Value>, String> {
    wm::reopen_closed(&app, window.label())
}

#[tauri::command]
pub async fn new_window<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    wm::create_window(&app, wm::WinInit::empty(true)).map(|_| ())
}

/// merged = true：标签都拖到了别的窗口，关掉的这个窗口不进“最近关闭”
#[tauri::command]
pub fn close_window<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, merged: Option<bool>) {
    if merged.unwrap_or(false) {
        if let Some(w) = core(&app).lock().win_mut(window.label()) {
            w.merged = true;
        }
    }
    let _ = window.close();
}

#[tauri::command]
pub fn set_title<R: Runtime>(window: WebviewWindow<R>, title: String) {
    let _ = window.set_title(&title);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    path: String,
    name: String,
    dir: String,
    at: u64,
}

#[tauri::command]
pub async fn recent_files<R: Runtime>(app: AppHandle<R>, limit: Option<usize>) -> Vec<Recent> {
    let mut v: Vec<FileState> = core(&app).lock().files.values().cloned().collect();
    v.sort_by(|a, b| b.at.cmp(&a.at));
    let limit = limit.unwrap_or(12);
    let mut out = Vec::new();
    for f in v {
        if f.at == 0 {
            continue;
        }
        let p = Path::new(&f.path);
        if !p.is_file() {
            continue;
        }
        out.push(Recent {
            name: p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            dir: p.parent().map(|d| d.display().to_string()).unwrap_or_default(),
            path: f.path,
            at: f.at,
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

/// 外部链接：只放行 http、https、mailto，用系统浏览器打开（§6.3）
#[tauri::command]
pub fn open_external<R: Runtime>(app: AppHandle<R>, url: String) -> Result<(), String> {
    let u = url.trim();
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("只支持 http、https 和 mailto 链接".into());
    }
    app.opener().open_url(u, None::<&str>).map_err(|e| e.to_string())
}

/// 不打开的协议：脚本类，以及曾被用来远程执行代码的 Windows 协议（如 ms-msdt、search-ms）
const BLOCKED_SCHEMES: &[&str] = &[
    "javascript", "vbscript", "data", "blob", "file", "about", "ms-msdt", "search-ms", "search", "ms-officecmd",
    "ms-cxh", "ms-cxh-full", "ms-appinstaller", "ms-excel", "ms-word", "ms-powerpoint", "ms-access", "ms-visio",
    "ms-project", "ms-publisher", "ms-infopath", "ms-spd", "ms-word-template", "shell", "hcp", "its", "mk",
    "res", "ms-its", "mhtml", "jar", "ldap", "ms-settings-cloudstorage", "microsoft-edge-holographic",
];

/// 自定义协议链接（vscode:、obsidian: 等）的协议名检查：返回小写的协议名
pub fn check_uri(url: &str) -> Result<String, String> {
    let u = url.trim();
    let scheme = u.split(':').next().unwrap_or("");
    let valid = u.contains(':')
        && scheme.len() >= 2
        && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid || u.chars().any(|c| c.is_control()) {
        return Err("不是有效的链接".into());
    }
    let s = scheme.to_ascii_lowercase();
    if BLOCKED_SCHEMES.contains(&s.as_str()) {
        return Err(format!("出于安全考虑，不打开 {s}: 链接"));
    }
    Ok(s)
}

/// 自定义协议链接：确认后交给系统里注册的程序打开（§6.3）；http/https/mailto 直接用系统浏览器
#[tauri::command]
pub async fn open_uri<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, url: String) -> Result<bool, String> {
    let scheme = check_uri(&url)?;
    let u = url.trim().to_string();
    if !matches!(scheme.as_str(), "http" | "https" | "mailto") {
        let ok = app
            .dialog()
            .message(format!("用系统中注册的程序打开这个链接？\n\n{u}"))
            .title("打开外部链接")
            .parent(&window)
            .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("打开".into(), "取消".into()))
            .blocking_show();
        if !ok {
            return Ok(false);
        }
    }
    app.opener().open_url(&u, None::<&str>).map_err(|e| e.to_string())?;
    Ok(true)
}

/// 用系统默认程序打开 Postil 不支持的本地文件，打开前确认
#[tauri::command]
pub async fn open_local<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, path: String) -> Result<bool, String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("找不到：{path}"));
    }
    let ok = app
        .dialog()
        .message(format!("用系统默认程序打开这个文件？\n\n{path}"))
        .title("打开外部文件")
        .parent(&window)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("打开".into(), "取消".into()))
        .blocking_show();
    if ok {
        app.opener().open_path(&path, None::<&str>).map_err(|e| e.to_string())?;
    }
    Ok(ok)
}

#[tauri::command]
pub fn reveal_path<R: Runtime>(app: AppHandle<R>, path: String) -> Result<(), String> {
    app.opener().reveal_item_in_dir(&path).map_err(|e| e.to_string())
}

/// 文件关联：status | register | unregister | settings
#[tauri::command]
pub async fn file_types<R: Runtime>(app: AppHandle<R>, action: String) -> Result<crate::assoc::Status, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    match action.as_str() {
        "register" => {
            crate::assoc::register(&exe).map_err(|e| format!("注册失败：{e}"))?;
            open_default_apps(&app);
        }
        "unregister" => crate::assoc::unregister(&exe).map_err(|e| format!("取消失败：{e}"))?,
        "settings" => open_default_apps(&app),
        _ => {}
    }
    Ok(crate::assoc::status(&exe))
}

fn open_default_apps<R: Runtime>(app: &AppHandle<R>) {
    if std::env::var_os("POSTIL_ASSOC_ROOT").is_some() {
        return;
    }
    if let Err(e) = app.opener().open_url(crate::assoc::SETTINGS_URI, None::<&str>) {
        crate::log_err!("打开默认应用设置失败：{e}");
    }
}

#[tauri::command]
pub fn encodings() -> Vec<&'static str> {
    crate::docs::ENCODINGS.iter().map(|(n, _)| *n).collect()
}

#[tauri::command]
pub fn log_js(level: String, msg: String) {
    crate::util::log(&format!("js-{level}"), &msg);
}

/// 测试与诊断：当前所有窗口的状态
#[tauri::command]
pub fn debug_state<R: Runtime>(app: AppHandle<R>) -> Value {
    let c = core(&app);
    let st = c.lock();
    json!({
        "pid": std::process::id(),
        "focus": st.focus,
        "windows": st.windows.iter().map(|w| json!({
            "label": w.label, "tabs": w.tabs, "active": w.active, "workspace": w.workspace,
            "ready": w.ready, "shown": w.shown, "bounds": w.bounds, "maximized": w.maximized, "side": w.side,
        })).collect::<Vec<_>>(),
        "closed": st.closed.len(),
        "files": st.files.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::check_uri;

    #[test]
    fn custom_scheme_links() {
        assert_eq!(check_uri("vscode://file/C:/a.md:3").unwrap(), "vscode");
        assert_eq!(check_uri(" Obsidian://open?vault=x ").unwrap(), "obsidian");
        assert_eq!(check_uri("https://example.com").unwrap(), "https");
        // 危险协议、盘符、没有协议、控制字符
        for bad in ["javascript:alert(1)", "ms-msdt:/id PCWDiagnostic", "search-ms:query=x", "FILE:///C:/x", r"C:\a.md", "a.md", ":x", "vscode://a\nb"] {
            assert!(check_uri(bad).is_err(), "{bad}");
        }
    }
}
