//! 前端可调用的命令
use crate::cli::{path_string, OpenItem, OpenRequest};
use crate::model::*;
use crate::wm::{self, core};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::watch::Watch;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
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
    open_workspace_on_ready: bool,
    data_dir: String,
    portable: bool,
    windows: usize,
    settings: Value,
    /// 系统用户名：批注作者名的默认值（F4.1）
    user: String,
    /// 各已打开文档当前的监视方式（path_key → native | poll | off）
    watch_status: HashMap<String, crate::watch::WatchMode>,
    /// 内置欢迎文档的绝对路径，用于安全识别并启用文末动作按钮。
    welcome_paths: [String; 2],
    log_path: String,
    /// 设置文件 settings.json 的绝对路径（F13-03 JSON 通道）
    settings_path: String,
}

/// 系统用户名（Windows 的 USERNAME，其他平台的 USER）
fn system_user() -> String {
    ["USERNAME", "USER"].iter().filter_map(|k| std::env::var(k).ok()).map(|s| s.trim().to_string()).find(|s| !s.is_empty()).unwrap_or_default()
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
        open_workspace_on_ready: std::mem::take(&mut w.open_workspace_on_ready),
        data_dir: c.paths.data_dir.display().to_string(),
        portable: c.paths.portable,
        windows: n,
        settings: c.settings.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        user: system_user(),
        watch_status: app.state::<Arc<Watch>>().watch_modes(),
        welcome_paths: crate::welcome::welcome_paths(&c.paths),
        log_path: path_string(&c.paths.log_file()),
        settings_path: path_string(&c.paths.settings_file()),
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
    #[serde(default)]
    embeds: Vec<String>,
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
        t.extra.remove("mcpHeading");
        t.extra.remove("mcpCommentId");
    }
    let prev = st.win(window.label()).map(|w| w.tabs.clone()).unwrap_or_default();
    st.remember_tabs(&prev, &tabs);
    if let Some(w) = st.win_mut(window.label()) {
        w.active = state.active.filter(|a| *a < tabs.len());
        w.tabs = tabs;
        w.workspace = state.workspace;
        w.embeds = state.embeds;
        if let Some(mut s) = state.side {
            s.sanitize();
            w.side = Some(s);
        }
    }
    drop(st);
    c.touch();
    // 文档、批注和审阅文件的监视跟着打开的文档走
    wm::sync_watch(&app);
}

#[tauri::command]
pub async fn read_doc<R: Runtime>(app: AppHandle<R>, path: String, encoding: Option<String>) -> Result<crate::docs::DocData, String> {
    if let Some(dir) = Path::new(&path).parent() {
        // 渲染页只能读取已打开文档所在目录里的资源（§6.3）
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }
    let paths = core(&app).paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::snapshots::lock(&path);
        let data = match crate::log_view::large_doc(&path, encoding.as_deref())? {
            Some(data) => data,
            None => {
                let mut data = crate::docs::read_doc(&path, encoding.as_deref())?;
                data.changes = record_follow(&core(&app), &data, None, true, false);
                crate::inline::remember_encoding(&paths, Path::new(&path), encoding.as_deref())?;
                data
            }
        };
        drop(_guard);
        let file = Path::new(&path);
        if encoding.is_none() && crate::docs::is_supported(file) && !file.starts_with(&paths.data_dir) {
            crate::jump_list::record(file);
        }
        Ok(data)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_log_page(path: String, encoding: Option<String>, page: Option<u64>) -> Result<crate::log_view::Page, String> {
    tauri::async_runtime::spawn_blocking(move || crate::log_view::read_page(&path, encoding.as_deref(), page))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn record_follow(c: &crate::store::Core, doc: &crate::docs::DocData, previous: Option<&str>, opening: bool, own: bool) -> Option<crate::snapshots::Changes> {
    let limits = crate::snapshots::limits(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
    let result = crate::snapshots::observe(&c.paths.data_dir, &doc.path, &doc.hash, &doc.text, previous, opening, own, limits)
        .map_err(|e| crate::log_err!("记录快照失败（{}）：{e}", doc.path)).ok();
    if own || result.as_ref().is_some_and(|r| r.disk_changed) {
        c.lock().note_modified(&doc.path, crate::util::now_ms());
        c.touch();
    }
    result
}

// 另一个窗口读过更新版本且当前标签的基准已超过保留上限时，仍按该标签实际显示的版本比较。
#[tauri::command]
pub(crate) async fn follow_diff(before: String, after: String) -> Result<Vec<crate::merge::Edit>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::snapshots::edits(&before, &after)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn follow_read<R: Runtime>(app: AppHandle<R>, path: String, hash: String, pending: Option<Vec<crate::snapshots::Mark>>) -> Result<(), String> {
    let dir = core(&app).paths.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || crate::snapshots::mark_read(&dir, &path, &hash, pending.unwrap_or_default())).await.map_err(|e| e.to_string())?
}

/// F6 外部变化检查：按路径重新读取并重试占用；指纹未变时直接返回 unchanged，不传全文
#[tauri::command]
pub async fn check_doc<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    expect_hash: Option<String>,
    encoding: Option<String>,
    include_doc: Option<bool>,
    displayed_hash: Option<String>,
    log_paging: Option<bool>,
) -> Result<crate::docs::CheckRes, String> {
    if let Some(dir) = Path::new(&path).parent() {
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }
    let inc = include_doc.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::snapshots::lock(&path);
        // Merge checks must compare the same content hash as merge_prepare.
        let paged = if log_paging.unwrap_or(false) {
            crate::log_view::large_doc(&path, encoding.as_deref())?
        } else {
            None
        };
        if let Some(doc) = paged {
            let same = expect_hash.as_deref() == Some(doc.hash.as_str());
            return Ok(crate::docs::CheckRes {
                status: if same { "unchanged" } else { "changed" },
                hash: Some(doc.hash.clone()),
                doc: (inc && !same).then_some(doc),
            });
        }
        let mut res = crate::docs::check_doc(&path, expect_hash.as_deref(), encoding.as_deref(), true)?;
        if let Some(doc) = &mut res.doc {
            doc.changes = record_follow(&core(&app), doc, if inc { displayed_hash.as_deref().or(expect_hash.as_deref()) } else { None }, false, false);
        }
        if !inc { res.doc = None; }
        Ok(res)
    })
        .await
        .map_err(|e| e.to_string())?
}

/// 当前所有已打开文档的监视方式（path_key → native | poll | off）
#[tauri::command]
pub fn watch_status<R: Runtime>(app: AppHandle<R>) -> HashMap<String, crate::watch::WatchMode> {
    app.state::<Arc<Watch>>().watch_modes()
}

#[tauri::command]
pub async fn list_dir<R: Runtime>(app: AppHandle<R>, path: String) -> Result<Vec<crate::docs::DirEntry>, String> {
    let _ = app.asset_protocol_scope().allow_directory(&path, true);
    tauri::async_runtime::spawn_blocking(move || crate::docs::list_dir(&path)).await.map_err(|e| e.to_string())?
}

/// 文件夹树（F9-02）：列出文件夹的一层（子文件夹和受支持的文件，带修改时间）。
/// 不扩大渲染页的资源放行范围：树里的文件打开时（read_doc）才放行它所在的文件夹
#[tauri::command]
pub async fn tree_list(path: String) -> Result<crate::tree::Listing, String> {
    tauri::async_runtime::spawn_blocking(move || crate::tree::list(&path)).await.map_err(|e| e.to_string())?
}

/// 文件夹树：本窗口树的根和展开着的文件夹（含根）；有变化时广播 postil://tree-changed。
/// 同步命令（按调用顺序登记）；登记本身不读目录，网络盘上的签名由监视线程补算
#[tauri::command]
pub fn tree_watch<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, root: Option<String>, dirs: Vec<String>, poll_dirs: Option<Vec<String>>) {
    app.state::<Arc<crate::tree::TreeWatch>>().set(window.label(), root, dirs, poll_dirs.unwrap_or_default());
}

/// 设置或关闭本窗口的工作区（文件夹树右键“设为工作区”“关闭工作区”）；返回规范后的路径。
/// 异步：网络盘上判断文件夹在不在可能很慢，不占主线程
#[tauri::command]
pub async fn set_workspace<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, path: Option<String>) -> Result<Option<String>, String> {
    let ws = match path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()) {
        Some(p) => {
            let pb = std::path::PathBuf::from(&p);
            let probe = pb.clone();
            if !tauri::async_runtime::spawn_blocking(move || probe.is_dir()).await.unwrap_or(false) {
                return Err(format!("找不到文件夹：{p}"));
            }
            // 渲染页可以读取工作区里的资源（§6.3）
            let _ = app.asset_protocol_scope().allow_directory(&pb, true);
            Some(path_string(&pb))
        }
        None => None,
    };
    let c = core(&app);
    if let Some(w) = c.lock().win_mut(window.label()) {
        w.workspace = ws.clone();
    }
    c.touch();
    wm::sync_watch(&app);
    Ok(ws)
}

#[tauri::command]
pub async fn open_paths<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, items: Vec<OpenItem>, new_window: Option<bool>) -> Result<(), String> {
    wm::open(&app, OpenRequest { items, new_window: new_window.unwrap_or(false) }, Some(window.label().to_string()))
}

#[tauri::command]
pub async fn pick_and_open<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, folder: Option<bool>) -> Result<(), String> {
    let label = window.label().to_string();
    let lang = crate::locale::for_app(&app);
    let text = |key| crate::locale::text(lang, key);
    let mut d = app.dialog().file().set_parent(&window);
    let picked: Vec<String> = if folder.unwrap_or(false) {
        d = d.set_title(text("pickWorkspace"));
        d.blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| vec![path_string(&p)]).unwrap_or_default()
    } else {
        d = d
            .set_title(text("openFile"))
            .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "mdx"])
            .add_filter(text("documentTypes"), &["mmd", "mermaid", "dot", "gv", "csv", "tsv", "json", "yaml", "yml", "log", "txt", "html"])
            .add_filter(text("allFiles"), &["*"]);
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
pub fn tab_targets<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Vec<wm::TabTarget> {
    wm::tab_targets(&app, window.label())
}

#[tauri::command]
pub async fn tab_drop<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, tab: TabState, last: bool, cursor: Option<(i32, i32)>, new_window: Option<bool>, target: Option<String>) -> Result<wm::DropResult, String> {
    if let Some(target) = target {
        return wm::move_tab_to(&app, window.label(), &target, tab).await;
    }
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

/// merged = true：标签都拖到了别的窗口，关掉的这个窗口不进“最近关闭”；
/// force = true：页面已经处理完未保存的修改（保存或放弃），不再拦下询问
#[tauri::command]
pub fn close_window<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, merged: Option<bool>, force: Option<bool>) {
    if let Some(w) = core(&app).lock().win_mut(window.label()) {
        if merged.unwrap_or(false) {
            w.merged = true;
        }
        if force.unwrap_or(false) {
            w.close_ok = true;
        }
    }
    let _ = window.close();
}

/// 页面上报本窗口有没有未保存的修改：有的话关窗时先拦下询问（F3-04）
#[tauri::command]
pub fn set_dirty<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, dirty: bool) {
    if let Some(w) = core(&app).lock().win_mut(window.label()) {
        w.dirty = dirty;
        if dirty {
            w.close_ok = false;
        }
    }
}

#[tauri::command]
pub async fn save_editor_image<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, path: String, encoded: String) -> Result<String, String> {
    let c = core(&app);
    let key = crate::util::path_key(&path);
    let open = c.lock().win(window.label()).is_some_and(|w| w.tabs.iter()
        .filter_map(|t| t.path.as_deref()).any(|p| crate::util::path_key(p) == key));
    if !open { return Err("文档已经关闭，请重新粘贴图片".into()); }
    let dir = c.settings.lock().unwrap_or_else(|e| e.into_inner())["editor"]["imageDirectory"]
        .as_str().unwrap_or("./assets").to_owned();
    tauri::async_runtime::spawn_blocking(move || crate::editor_image::save(Path::new(&path), &dir, &encoded))
        .await.map_err(|e| e.to_string())?
}

/// 保存文档（F3-04、F3-06）：按指定编码写出；不是强制覆盖时先检查磁盘上的文件是否已被外部修改。
/// 保存成功后通知其他窗口：没有未保存修改的同一文件重新读取
#[tauri::command]
pub async fn save_doc<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, req: crate::docs::SaveReq) -> Result<crate::docs::SaveRes, String> {
    let path = req.path.clone();
    let writer = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let c = core(&writer);
        let _follow_guard = crate::snapshots::lock(&req.path);
        let config = crate::util::path_key(&req.path) == crate::util::path_key(&path_string(&c.paths.settings_file()));
        let _guard = config.then(|| c.settings_io.lock().unwrap_or_else(|e| e.into_inner()));
        let mut res = if config { crate::docs::save_doc(&req)? } else { crate::inline::save_with_history(&c.paths, &req)? };
        if res.status == "saved" {
            c.lock().note_modified(&req.path, crate::util::now_ms());
            c.touch();
            let limits = crate::snapshots::limits(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
            if let Err(e) = crate::snapshots::observe(&c.paths.data_dir, &req.path, &res.hash, &req.text, None, false, true, limits) {
                crate::log_err!("更新保存后的跟随基准失败：{e}");
            }
        }
        if res.status == "saved" && !config {
            let doc = Path::new(&req.path);
            if crate::inline::get_file_pref(&c.paths, doc).is_some_and(|p| p.encoding.is_some()) {
                if let Err(e) = crate::inline::remember_encoding(&c.paths, doc, Some(&res.encoding)) {
                    res.notice_error = true;
                    res.notice = Some(format!("正文已保存，记录批注编码失败：{e}"));
                }
            }
        }
        if config && res.status == "saved" {
            match reload_settings_locked(&writer) {
                Ok(r) => {
                    res.notice_error = r.warning.is_some();
                    res.notice = Some(r.warning.map_or_else(|| "已保存，设置已生效".into(), |w| format!("文件已保存，{w}")));
                }
                Err(e) => {
                    res.notice = Some(format!("文件已保存，但 {e}，仍使用之前的设置"));
                    res.notice_error = true;
                }
            }
        }
        Ok::<_, String>(res)
    }).await.map_err(|e| e.to_string())??;
    if res.status == "saved" {
        if let Some(dir) = Path::new(&path).parent() {
            let _ = app.asset_protocol_scope().allow_directory(dir, true);
        }
        crate::log_info!("已保存 {path}（{}，{} 字节）", res.encoding, res.size);
        wm::broadcast(&app, wm::EV_DOC_SAVED, json!({ "path": path, "hash": res.hash }), Some(window.label()));

    }
    Ok(res)
}

/// 保存冲突三方合并准备（F3-07）：按路径读取磁盘最新版并计算相对上次保存版本的合并方案
#[tauri::command]
pub async fn merge_prepare(req: crate::merge::MergePrepareReq) -> Result<crate::merge::MergePrepareRes, String> {
    tauri::async_runtime::spawn_blocking(move || crate::merge::prepare(&req))
        .await
        .map_err(|e| e.to_string())?
}

/// 另存为：选择保存位置，返回路径；取消时返回 None
#[tauri::command]
pub async fn save_dialog<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, path: String) -> Option<String> {
    let p = Path::new(&path);
    let ext = p.extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_else(|| "md".into());
    let mut d = app.dialog().file().set_parent(&window).set_title(crate::locale::text(crate::locale::for_app(&app), "saveAs"));
    if let Some(dir) = p.parent().filter(|d| d.is_dir()) {
        d = d.set_directory(dir);
    }
    if let Some(name) = p.file_name() {
        d = d.set_file_name(name.to_string_lossy());
    }
    d = d.add_filter(format!("{} 文件", ext.to_uppercase()), &[ext.as_str()]).add_filter("所有文件", &["*"]);
    d.blocking_save_file().and_then(|f| f.into_path().ok()).map(|p| path_string(&p))
}

#[tauri::command]
pub async fn backup_write<R: Runtime>(app: AppHandle<R>, backup: crate::backup::Backup) -> Result<(), String> {
    let dir = core(&app).paths.backup_dir();
    tauri::async_runtime::spawn_blocking(move || crate::backup::write(&dir, &backup)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn backup_remove<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    crate::backup::remove(&core(&app).paths.backup_dir(), &id)
}

/// 给标签找可以恢复的未保存内容（F3-05）；from：标签从别的窗口拖来时原标签的 id
#[tauri::command]
pub async fn backup_find<R: Runtime>(app: AppHandle<R>, id: String, path: String, from: Option<String>) -> Option<crate::backup::Backup> {
    let c = core(&app);
    let live = c.lock().live_tab_ids();
    let dir = c.paths.backup_dir();
    tauri::async_runtime::spawn_blocking(move || crate::backup::find(&dir, &id, &path, from.as_deref(), &live)).await.ok().flatten()
}

#[tauri::command]
pub fn get_settings<R: Runtime>(app: AppHandle<R>) -> Value {
    core(&app).settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn open_devtools<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<(), String> {
    let lang = crate::locale::for_app(&app);
    if get_settings(app)["advanced"]["devtools"] != true {
        return Err(crate::locale::text(lang, "devtoolsOff").into());
    }
    #[cfg(windows)]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        window.with_webview(move |webview| {
            let result = unsafe { webview.controller().CoreWebView2().and_then(|core| core.OpenDevToolsWindow()) };
            let _ = send.send(result.map_err(|error| error.to_string()));
        }).map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err(crate::locale::text(lang, "devtoolsUnavailable").into())
    }
}

/// 修改设置：patch 深度合并进现有设置，写盘，通知所有窗口。超出范围、不能静默改回默认值的（太长的提示词模板）直接拒绝
#[tauri::command]
pub async fn set_settings<R: Runtime>(app: AppHandle<R>, patch: Value, expect_template: Option<crate::settings::TemplateEdit>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let c = core(&app);
        let _guard = c.settings_io.lock().unwrap_or_else(|e| e.into_inner());
        let (value, warning) = crate::settings::save_patch(&c.paths.settings_file(), &patch, expect_template.as_ref())?;
        Ok(commit_settings(&app, value, warning).settings)
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReloadSettingsRes {
    pub settings: Value,
    pub adjusted: bool,
    pub warning: Option<String>,
    pub changed: bool,
}

fn commit_settings<R: Runtime>(app: &AppHandle<R>, v: Value, warning: Option<String>) -> ReloadSettingsRes {
    let c = core(app);
    let (changed, scheme_changed, discovery_changed) = {
        let mut s = c.settings.lock().unwrap_or_else(|e| e.into_inner());
        let changed = *s != v;
        let sc = crate::settings::scheme(&s) != crate::settings::scheme(&v);
        let discovery_changed = s["follow"]["discovery"] != v["follow"]["discovery"];
        if changed { *s = v.clone(); }
        (changed, sc, discovery_changed)
    };
    if scheme_changed { wm::apply_theme_all(app, &crate::settings::scheme(&v)); }
    if discovery_changed { wm::sync_watch(app); }
    if changed { wm::broadcast(app, wm::EV_SETTINGS, v.clone(), None); }
    ReloadSettingsRes { settings: v, adjusted: warning.is_some(), warning, changed }
}

// 调用方持有 settings_io，配置值的锁在通知窗口前释放。
fn reload_settings_locked<R: Runtime>(app: &AppHandle<R>) -> Result<ReloadSettingsRes, String> {
    let (v, warning) = crate::settings::load_strict(&core(app).paths.settings_file())?;
    Ok(commit_settings(app, v, warning))
}

#[tauri::command]
pub async fn reload_settings<R: Runtime>(app: AppHandle<R>) -> Result<ReloadSettingsRes, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let c = core(&app);
        let _guard = c.settings_io.lock().unwrap_or_else(|e| e.into_inner());
        reload_settings_locked(&app)
    }).await.map_err(|e| e.to_string())?
}

/// 打开内置欢迎文档（F13-01）；reset = true 时恢复内置原文与两条示例批注
#[tauri::command]
pub async fn open_welcome<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, reset: Option<bool>, expected_review: Option<String>, language: Option<String>) -> Result<crate::welcome::EnsureResult, String> {
    let c = core(&app);
    let paths = c.paths.clone();
    let do_reset = reset.unwrap_or(false);
    let language = match language.as_deref() {
        Some(crate::locale::ZH) => crate::locale::ZH,
        Some(crate::locale::EN) => crate::locale::EN,
        _ => crate::locale::for_app(&app),
    };
    let res = tauri::async_runtime::spawn_blocking(move || crate::welcome::ensure_for_language(&paths, language, do_reset, expected_review.as_deref()))
        .await
        .map_err(|e| e.to_string())??;
    let _ = app.asset_protocol_scope().allow_directory(crate::welcome::welcome_dir(&c.paths), true);
    if do_reset || res.wrote_doc {
        wm::broadcast(&app, wm::EV_DOCS_CHANGED, json!({ "paths": [&res.path], "welcomeReset": do_reset }), if do_reset { Some(window.label()) } else { None });
    }
    if do_reset || res.wrote_comments {
        app.state::<Arc<Watch>>().resync();
        wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [&res.path] }), None);
    }
    wm::open(
        &app,
        OpenRequest { items: vec![OpenItem { path: res.path.clone(), line: None }], new_window: false },
        Some(window.label().to_string()),
    )?;
    Ok(res)
}

/// 在新标签打开 `settings.json`（F13-03 JSON 设置通道）；文件还不存在时先写出默认配置
#[tauri::command]
pub async fn open_settings_file<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<String, String> {
    let c = core(&app);
    let path = c.paths.settings_file();
    let reader = app.clone();
    let notice = tauri::async_runtime::spawn_blocking(move || {
        let _guard = c.settings_io.lock().unwrap_or_else(|e| e.into_inner());
        let cur = c.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        crate::settings::ensure_file(&c.paths.settings_file(), &cur)?;
        let notice = match reload_settings_locked(&reader) {
            Ok(r) => r.warning,
            Err(e) => Some(format!("{e}，仍使用之前的设置")),
        };
        Ok::<_, String>(notice)
    }).await.map_err(|e| e.to_string())??;
    if let Some(msg) = notice { wm::toast(&app, window.label(), &msg, true); }
    let s = path_string(&path);
    wm::open(
        &app,
        OpenRequest { items: vec![OpenItem { path: s.clone(), line: None }], new_window: false },
        Some(window.label().to_string()),
    )?;
    Ok(s)
}

/// 在系统文件管理器中打开数据目录（帮助 / 关于页用）
#[tauri::command]
pub fn open_data_dir<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let dir = core(&app).paths.data_dir.clone();
    app.opener().open_path(dir.to_string_lossy().as_ref(), None::<&str>).map_err(|e| e.to_string())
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

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecentGroup { Opened, Modified }

/// 最近条目只能在当前窗口作为文档打开。路径在列表刷新后可能已被目录替换。
#[tauri::command]
pub async fn recent_tab<R: Runtime>(app: AppHandle<R>, path: String) -> Result<TabState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path).map_err(|e| format!("无法打开文件：{e}"))?;
        if !meta.is_file() { return Err("该路径已不是文件".into()); }
        if meta.len() > crate::docs::MAX_BYTES { return Err(format!("文件超过 {} MiB 的读取上限", crate::docs::MAX_BYTES >> 20)); }
        Ok(wm::make_tab(&core(&app), &path, None))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recent_files<R: Runtime>(app: AppHandle<R>, limit: Option<usize>, group: Option<RecentGroup>) -> Result<Vec<Recent>, String> {
    // 不传 group 的原有调用仍能查询包括新发现文件在内的最近记录。
    let mut entries = {
        let c = core(&app);
        let st = c.lock();
        let mut entries = Vec::new();
        if !matches!(group, Some(RecentGroup::Modified)) {
            entries.extend(st.files.values().filter(|f| f.at > 0).map(|f| TimedPath { path: f.path.clone(), at: f.at }));
        }
        if !matches!(group, Some(RecentGroup::Opened)) { entries.extend(st.modified.values().cloned()); }
        entries
    };
    tauri::async_runtime::spawn_blocking(move || {
        entries.sort_unstable_by(|a, b| b.at.cmp(&a.at).then_with(|| a.path.cmp(&b.path)));
        let mut seen = std::collections::HashSet::new();
        entries.into_iter().filter_map(|f| {
            let p = Path::new(&f.path);
            if !seen.insert(crate::util::path_key(&f.path)) { return None; }
            let meta = p.metadata().ok()?;
            if !meta.is_file() || meta.len() > crate::docs::MAX_BYTES { return None; }
            Some(Recent {
                name: p.file_name()?.to_string_lossy().into_owned(),
                dir: p.parent()?.display().to_string(),
                path: f.path,
                at: f.at,
            })
        }).take(limit.unwrap_or(12)).collect()
    }).await.map_err(|e| e.to_string())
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
    let lang = crate::locale::for_app(&app);
    let text = |key| crate::locale::text(lang, key);
    let settings = get_settings(app.clone());
    let policy = settings["privacy"]["externalLinks"].as_str();
    if policy == Some("block") { return Err(text("externalBlocked").into()); }
    if policy == Some("confirm") || !matches!(scheme.as_str(), "http" | "https" | "mailto") {
        let ok = app
            .dialog()
            .message(format!("{}\n\n{u}", text("confirmLink")))
            .title(text("openLink"))
            .parent(&window)
            .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(text("open").into(), text("cancel").into()))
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
    let lang = crate::locale::for_app(&app);
    let text = |key| crate::locale::text(lang, key);
    let ok = app
        .dialog()
        .message(format!("{}\n\n{path}", text("confirmLocal")))
        .title(text("openLocal"))
        .parent(&window)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(text("open").into(), text("cancel").into()))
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
            open_default_apps(&app, false);
        }
        "unregister" => crate::assoc::unregister(&exe).map_err(|e| format!("取消失败：{e}"))?,
        "settings" => open_default_apps(&app, crate::assoc::status(&exe).machine),
        _ => {}
    }
    Ok(crate::assoc::status(&exe))
}

fn open_default_apps<R: Runtime>(app: &AppHandle<R>, machine: bool) {
    if std::env::var_os("POSTIL_ASSOC_ROOT").is_some() {
        return;
    }
    let uri = if machine { crate::assoc::MACHINE_SETTINGS_URI } else { crate::assoc::SETTINGS_URI };
    if let Err(e) = app.opener().open_url(uri, None::<&str>) {
        crate::log_err!("打开默认应用设置失败：{e}");
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentsApplyRes {
    #[serde(flatten)]
    pub snapshot: crate::comments::Snapshot,
    /// 原文模式下批注修改了文档原文时带回最新文档快照，避免前端重复重载
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<crate::docs::DocData>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineDraftRes {
    pub text: String,
    pub changed: bool,
    pub comments: Vec<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deleted: Vec<Value>,
}

/// 读取文档的批注（支持 F4.3 旁路文件与原文 HTML 注释两种模式）。
/// 先把审阅文件里 AI 的进度同步过来（AI 改审阅文件时 Postil 没开、或者监视漏掉了）
#[tauri::command]
pub async fn comments_load<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    detect_removed: Option<bool>,
) -> Result<crate::comments::Snapshot, String> {
    let c = core(&app);
    let paths = c.paths.clone();
    let global_mode = crate::settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
    let detect = detect_removed.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let doc = Path::new(&path);
        review_synced(&app, crate::review::sync_with(&paths, doc, global_mode));
        crate::comments::load_with(&paths, doc, global_mode, detect)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 审阅文件同步之后：所有窗口刷新这份文档的批注，当前标签是它的窗口提示 AI 处理了几条
pub fn review_synced<R: Runtime>(app: &AppHandle<R>, r: Result<Option<crate::review::Synced>, String>) {
    match r {
        Ok(Some(s)) => {
            crate::log_info!("审阅文件 {}：解决 {} 条，处理说明 {} 条", s.review, s.resolved, s.replied);
            app.state::<Arc<Watch>>().resync();
            if s.updated_doc {
                wm::broadcast(app, wm::EV_DOCS_CHANGED, json!({ "paths": [s.path] }), None);
            }
            wm::broadcast(app, wm::EV_COMMENTS, json!({ "paths": [s.path] }), None);
            wm::broadcast(app, wm::EV_REVIEW, &s, None);
        }
        Ok(None) => {}
        Err(e) => crate::log_err!("同步审阅文件失败：{e}"),
    }
}

/// 复制为提示词（F5.1 ①）：locs 是页面算好的每条待处理批注现在的位置；模板取设置里的。
/// 先同步审阅文件：刚在外部勾上的条目可能还没等到监视器同步，提示词里只留真正待处理的；同步不了就不生成
#[tauri::command]
pub async fn review_prompt<R: Runtime>(app: AppHandle<R>, path: String, locs: HashMap<String, crate::review::Loc>) -> Result<crate::review::Prompt, String> {
    tauri::async_runtime::spawn_blocking(move || current_review_prompt(&app, Path::new(&path), &locs))
        .await.map_err(|e| e.to_string())?
}

pub(crate) fn current_review_prompt<R: Runtime>(app: &AppHandle<R>, doc: &Path, locs: &HashMap<String, crate::review::Loc>) -> Result<crate::review::Prompt, String> {
    let paths = &core(app).paths;
    let cfg = get_settings(app.clone());
    let mode = crate::settings::comment_storage(&cfg);
    let synced = crate::review::sync_with(paths, doc, mode).map_err(|e| format!("同步审阅文件失败：{e}。为免交办已经处理过的批注，没有生成提示词"))?;
    review_synced(app, Ok(synced));
    crate::review::prompt_with_mcp(paths, doc, mode, locs, &crate::settings::prompt_template(&cfg), crate::settings::mcp_hint_active(&cfg))
}

/// 生成审阅文件（F5.1 ②）；force：同名文件不是 Postil 生成的也覆盖
#[tauri::command]
pub async fn review_write<R: Runtime>(app: AppHandle<R>, path: String, locs: HashMap<String, crate::review::Loc>, force: Option<bool>) -> Result<crate::review::Written, String> {
    let c = core(&app);
    let paths = c.paths.clone();
    let global_mode = crate::settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
    let w = tauri::async_runtime::spawn_blocking(move || crate::review::write_with_paths(&paths, Path::new(&path), global_mode, &locs, force.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())??;
    if w.status == "written" {
        crate::log_info!("已生成审阅文件 {}（{} 条）", w.path, w.count);
    }
    if let Some(s) = &w.synced {
        review_synced(&app, Ok(Some(s.clone())));
    }
    Ok(w)
}

/// 审阅文件的情况：有没有、是不是 Postil 生成的、处理了几条
#[tauri::command]
pub async fn review_info(path: String) -> Result<crate::review::Info, String> {
    tauri::async_runtime::spawn_blocking(move || crate::review::info(Path::new(&path))).await.map_err(|e| e.to_string())?
}

/// 提示词模板：默认模板、最多多少字，以及对 template 的检查结果（有误或太长时是说明）
#[tauri::command]
pub fn review_template(template: Option<String>) -> Value {
    let max = crate::settings::TEMPLATE_MAX;
    let error = template.as_deref().and_then(|t| crate::settings::validate_template(t).err());
    json!({ "default": crate::review::DEFAULT_TEMPLATE, "max": max, "error": error })
}

/// 修改文档的批注（旁路文件或原文 HTML 注释）：加锁、在磁盘上最新的版本上执行操作、原子替换。成功后通知其他窗口
#[tauri::command]
pub async fn comments_apply<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    ops: Vec<crate::comments::Op>,
    expect_hash: Option<String>,
    confirm_inline: Option<bool>,
    encoding: Option<String>,
) -> Result<CommentsApplyRes, String> {
    let c = core(&app);
    let paths = c.paths.clone();
    let global_mode = crate::settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
    let p = path.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::snapshots::lock(&p);
        let doc = Path::new(&p);
        if confirm_inline == Some(true) {
            crate::inline::set_file_pref(&paths, doc, None, Some(true))?;
        }
        let res = crate::comments::apply_with(&paths, doc, global_mode, &ops, expect_hash.as_deref(), encoding.as_deref())?;
        if let Some(d) = &res.doc { record_follow(&c, d, None, false, true); }
        Ok::<_,String>(res)
    })
    .await
    .map_err(|e| e.to_string())??;
    if res.snapshot.storage == crate::inline::StorageMode::Sidecar {
        // 第一次写旁路批注时新建了 .postil：开始监视它
        app.state::<Arc<Watch>>().resync();
    }
    if let Some(d) = &res.doc {
        wm::broadcast(&app, wm::EV_DOC_SAVED, json!({ "path": path, "hash": d.hash }), Some(window.label()));
    }
    wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [path] }), Some(window.label()));
    Ok(CommentsApplyRes { snapshot: res.snapshot, doc: res.doc })
}

/// 切换单个文档的批注存储模式（旁路文件 ⇄ 原文 HTML 注释），自动迁移已有批注（PRD F4.3）
#[tauri::command]
pub async fn comments_switch_storage<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    mode: crate::inline::StorageMode,
    locs: Option<HashMap<String, crate::review::Loc>>,
    encoding: Option<String>,
) -> Result<crate::inline::SwitchResult, String> {
    let c = core(&app);
    let p = path.clone();
    let locs = locs.unwrap_or_default();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::snapshots::lock(&p);
        let res = crate::inline::switch_storage(&c.paths, Path::new(&p), mode, &locs, encoding.as_deref())?;
        if let Some(d) = &res.doc { record_follow(&c, d, None, false, true); }
        Ok::<_,String>(res)
    })
        .await
        .map_err(|e| e.to_string())??;
    app.state::<Arc<Watch>>().resync();
    if let Some(d) = &res.doc {
        wm::broadcast(&app, wm::EV_DOC_SAVED, json!({ "path": path, "hash": d.hash }), Some(window.label()));
    }
    wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [path] }), Some(window.label()));
    Ok(res)
}

/// 为单个文档记录存储模式偏好或原文写入确认（不搬迁磁盘内容，用于尚未有批注时的单文件切换）
#[tauri::command]
pub async fn comments_set_file_storage<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    mode: Option<crate::inline::StorageMode>,
    confirmed: Option<bool>,
) -> Result<crate::inline::FilePref, String> {
    let paths = core(&app).paths.clone();
    let p = path.clone();
    let pref = tauri::async_runtime::spawn_blocking(move || crate::inline::set_file_pref(&paths, Path::new(&p), mode, confirmed))
        .await
        .map_err(|e| e.to_string())??;
    wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [path] }), None);
    Ok(pref)
}

/// 原文模式草稿计算（文档在编辑器中有未保存修改时，把批注操作作用在内存草稿文本上，不碰磁盘）
#[tauri::command]
pub fn comments_inline_draft(text: String, mut ops: Vec<crate::comments::Op>, restore_anchor: Option<bool>) -> Result<InlineDraftRes, String> {
    if restore_anchor == Some(true) {
        for op in &mut ops {
            if let crate::comments::Op::Upsert { comment } = op {
                crate::inline::relocate_anchor(&text, comment)?;
            }
        }
    }
    let r = crate::inline::apply_ops_to_text(&text, &ops)?;
    Ok(InlineDraftRes { text: r.text, changed: r.changed, comments: r.comments, missing: r.missing, deleted: r.deleted })
}

/// 解析内存中编辑草稿的原文批注（源码/分屏实时编辑 HTML 注释时预览批注栏变化）
#[tauri::command]
pub fn comments_parse_inline(text: String) -> Vec<Value> {
    crate::inline::parse(&text).into_iter().map(|p| Value::Object(p.comment)).collect()
}

/// 恢复一条被外部（AI）修改文件时删掉的原文批注（PRD F4.3）
#[tauri::command]
pub async fn comments_history_restore<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    id: String,
    encoding: Option<String>,
) -> Result<CommentsApplyRes, String> {
    let c = core(&app);
    let paths = c.paths.clone();
    let global_mode = crate::settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
    let p = path.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::snapshots::lock(&p);
        let res = crate::inline::restore_history_entry(&paths, Path::new(&p), &id, global_mode, encoding.as_deref())?;
        if let Some(d) = &res.doc { record_follow(&c, d, None, false, true); }
        Ok::<_,String>(res)
    })
        .await
        .map_err(|e| e.to_string())??;
    if let Some(d) = &res.doc {
        wm::broadcast(&app, wm::EV_DOC_SAVED, json!({ "path": path, "hash": d.hash }), Some(window.label()));
    }
    wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [path] }), Some(window.label()));
    Ok(CommentsApplyRes { snapshot: res.snapshot, doc: res.doc })
}

/// 清除单条或全部原文批注历史记录
#[tauri::command]
pub async fn comments_history_dismiss<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    id: Option<String>,
) -> Result<Vec<crate::inline::HistoryEntry>, String> {
    let paths = core(&app).paths.clone();
    let p = path.clone();
    let h = tauri::async_runtime::spawn_blocking(move || crate::inline::dismiss_history(&paths, Path::new(&p), id.as_deref()))
        .await
        .map_err(|e| e.to_string())??;
    wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [path] }), None);
    Ok(h)
}

/// 原文模式另存为后：新文件本身已包含 HTML 注释，为新路径登记原文模式确认并建立已知基线
#[tauri::command]
pub async fn comments_renamed_inline<R: Runtime>(app: AppHandle<R>, path: String) -> Result<(), String> {
    let paths = core(&app).paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if crate::inline::can_use_inline(p) {
            crate::inline::set_file_pref(&paths, p, Some(crate::inline::StorageMode::Inline), Some(true))?;
            let _ = crate::inline::load_from_disk(&paths, p, crate::inline::StorageMode::Inline, false);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 另存为之后把批注复制到新文件（新文件已经有批注时不动）；返回复制的条数
#[tauri::command]
pub async fn comments_copy<R: Runtime>(app: AppHandle<R>, from: String, to: String) -> Result<usize, String> {
    let t = to.clone();
    let n = tauri::async_runtime::spawn_blocking(move || crate::comments::copy(Path::new(&from), Path::new(&t)))
        .await
        .map_err(|e| e.to_string())??;
    if n > 0 {
        app.state::<Arc<Watch>>().resync();
        wm::broadcast(&app, wm::EV_COMMENTS, json!({ "paths": [to] }), None);
    }
    Ok(n)
}

#[tauri::command]
pub fn encodings() -> Vec<&'static str> {
    crate::docs::ENCODINGS.iter().map(|(n, _)| *n).collect()
}

/// 导出保存对话框（F8-01）：kind = html | pdf | png
#[tauri::command]
pub async fn export_save_dialog<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    kind: String,
    path: String,
    suffix: Option<String>,
) -> Option<String> {
    let (title, filter_name, exts, ext): (&str, &str, &[&str], &str) = match kind.as_str() {
        "html" => ("exportHtml", "htmlFile", &["html", "htm"], "html"),
        "docx" => ("exportWord", "wordFile", &["docx"], "docx"),
        "pdf" => ("exportPdf", "pdfFile", &["pdf"], "pdf"),
        "png" => ("exportImage", "pngFile", &["png"], "png"),
        "figure-png" => ("savePng", "pngFile", &["png"], "png"),
        "figure-svg" => ("saveSvg", "svgFile", &["svg"], "svg"),
        "comments" => ("exportComments", "markdownFile", &["md"], "md"),
        _ => return None,
    };
    let (dir, name) = crate::export::default_export_target(&path, suffix.as_deref().unwrap_or(""), ext);
    let lang = crate::locale::for_app(&app);
    let text = |key| crate::locale::text(lang, key);
    let mut d = app.dialog().file().set_parent(&window).set_title(text(title)).set_file_name(&name);
    if let Some(folder) = dir {
        d = d.set_directory(folder);
    }
    d = d.add_filter(text(filter_name), exts).add_filter(text("allFiles"), &["*"]);
    d.blocking_save_file().and_then(|f| f.into_path().ok()).map(|p| path_string(&p))
}

/// 原子写入单文件 HTML（F8-01）
#[tauri::command]
pub async fn export_write_html(source: String, path: String, html: String) -> Result<usize, String> {
    let dst = std::path::PathBuf::from(&path);
    let n = tauri::async_runtime::spawn_blocking(move || -> Result<usize, String> {
        crate::export::check_export_target(&source, &dst)?;
        let bytes = html.as_bytes();
        crate::util::write_atomic(&dst, bytes).map_err(|e| format!("写入 HTML 失败（文件可能被占用）：{e}"))?;
        Ok(bytes.len())
    })
    .await
    .map_err(|e| e.to_string())??;
    crate::log_info!("已导出 HTML {path}（{n} 字节）");
    Ok(n)
}

#[tauri::command]
pub async fn comment_source_lines(path: String, text: String, comments: Vec<Value>) -> Result<std::collections::HashMap<String, u32>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::review::source_lines(Path::new(&path), &text, &comments))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn export_write_comments(source: String, path: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = Path::new(&path);
        crate::export::check_export_target(&source, target)?;
        let name = target.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_ascii_lowercase();
        if !name.ends_with(".md") || name.ends_with(".review.md") {
            return Err("批注清单必须另存为独立的 Markdown 文件".into());
        }
        crate::util::write_atomic(target, text.as_bytes()).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

/// 写入富文本剪贴板：CF_HTML + CF_UNICODETEXT（F8-01）
#[tauri::command]
pub fn export_clipboard_rich<R: Runtime>(window: WebviewWindow<R>, html: String, text: String) -> Result<(), String> {
    crate::export::clipboard_write_rich(&window, &html, &text)
}

#[tauri::command]
pub async fn export_figure<R: Runtime>(
    window: WebviewWindow<R>, source: String, path: Option<String>, format: String, data: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::export::output_figure(&window, &source, path.as_deref().map(Path::new), &format, &data)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_loaded_image<R: Runtime>(window: WebviewWindow<R>, url: String) -> Result<String, String> {
    crate::export::loaded_image(&window, &url).await
}

/// 导出 PDF（带书签，WebView2 CDP Page.printToPDF，F8-01）
#[tauri::command]
pub async fn export_pdf<R: Runtime>(
    window: WebviewWindow<R>,
    path: String,
    source: String,
    layout: crate::export::PdfLayout,
) -> Result<crate::export::PdfResult, String> {
    crate::export::check_export_target(&source, Path::new(&path))?;
    let r = crate::export::print_to_pdf(&window, &path, &layout).await?;
    crate::log_info!("已导出 PDF {path}（{} 字节，书签={}）", r.bytes, r.outline);
    Ok(r)
}

#[tauri::command]
pub async fn export_capture_segments<R: Runtime>(
    window: WebviewWindow<R>,
    rects: Vec<crate::export::CaptureRect>,
    path: String,
    batch_id: String,
) -> Result<crate::export::CaptureBatch, String> {
    let r = crate::export::capture_segments(&window, rects, PathBuf::from(path), &batch_id).await?;
    crate::log_info!("已导出 {} 张分段长图到 {}", r.parts.len(), r.folder.display());
    Ok(r)
}

/// 开始长图截取：固定视口宽度（F8-01）
#[tauri::command]
pub async fn export_capture_begin<R: Runtime>(window: WebviewWindow<R>, width: Option<u32>, height: Option<u32>) -> Result<(), String> {
    crate::export::capture_begin(&window, width.unwrap_or(960), height.unwrap_or(1000)).await
}

/// 结束长图截取：恢复真实视口（F8-01）
#[tauri::command]
pub async fn export_capture_end<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    crate::export::capture_end(&window).await
}

/// 分片截取并拼接长图，输出到文件 / 剪贴板 / 内存（F8-01）
#[tauri::command]
pub async fn export_capture_finish<R: Runtime>(
    window: WebviewWindow<R>,
    rect: crate::export::CaptureRect,
    dest: String,
    path: Option<String>,
    source: String,
) -> Result<crate::export::CaptureResult, String> {
    if let Some(target) = path.as_deref().filter(|_| dest == "file") {
        crate::export::check_export_target(&source, Path::new(target))?;
    }
    let p_log = path.clone();
    let r = crate::export::capture_finish(&window, rect, &dest, path).await?;
    if dest == "file" {
        if let Some(p) = p_log {
            crate::log_info!("已导出长图 {p}（{}×{}，{} 片，{} 字节）", r.width, r.height, r.tiles, r.bytes);
        }
    }
    Ok(r)
}

#[tauri::command]
pub fn log_js(level: String, msg: String) {
    crate::util::log(&format!("js-{level}"), &msg);
}

/// 前端响应主进程转发的 MCP 查询（阅读上下文、批注实时定位、WebView 渲染校验）
#[tauri::command]
pub fn mcp_reply<R: Runtime>(app: AppHandle<R>, id: String, result: Value) -> bool {
    let tx = core(&app).pending_rpc.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    tx.is_some_and(|tx| tx.send(result).is_ok())
}

/// F5-04 检测本机 AI 工具与 Postil MCP 配置状态
#[tauri::command]
pub async fn ai_mcp_status() -> Result<crate::ai_config::StatusReport, String> {
    tauri::async_runtime::spawn_blocking(crate::ai_config::status_report)
        .await
        .map_err(|e| e.to_string())?
}

/// F5-04 预览要写入或移除的 AI 工具配置差异（不修改磁盘）
#[tauri::command]
pub async fn ai_mcp_preview(tool_id: String, action: String) -> Result<crate::ai_config::PreviewResult, String> {
    tauri::async_runtime::spawn_blocking(move || crate::ai_config::preview(&tool_id, &action))
        .await
        .map_err(|e| e.to_string())?
}

/// F5-04 备份原配置并原子写入或移除 Postil MCP 配置
#[tauri::command]
pub async fn ai_mcp_apply(tool_id: String, action: String, expect_hash: Option<String>) -> Result<crate::ai_config::ApplyResult, String> {
    tauri::async_runtime::spawn_blocking(move || crate::ai_config::apply(&tool_id, &action, expect_hash.as_deref()))
        .await
        .map_err(|e| e.to_string())?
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
            "ready": w.ready, "shown": w.shown, "bounds": w.bounds, "maximized": w.maximized, "side": w.side, "dirty": w.dirty,
            // 窗口（标题栏）当前的明暗：Light | Dark（F12-06）
            "theme": app.get_webview_window(&w.label).and_then(|x| x.theme().ok()).map(|t| format!("{t:?}")),
        })).collect::<Vec<_>>(),
        "closed": st.closed.len(),
        "files": st.files.len(),
        "watched": app.state::<Arc<Watch>>().watched(),
        "polled": app.state::<Arc<Watch>>().polled(),
        "watchModes": app.state::<Arc<Watch>>().watch_modes(),
        "tree": app.try_state::<Arc<crate::tree::TreeWatch>>().map(|t| {
            let (roots, dirs, polled) = t.counts();
            json!({ "roots": roots, "dirs": dirs, "polled": polled })
        }),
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
