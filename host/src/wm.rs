//! 窗口与标签路由（F1-01 ~ F1-04、F1-07）
//!
//! - 每个窗口一个 WebView，标签在页面里实现；Rust 记录每个窗口上报的标签，用于会话保存、跨窗口去重
//! - 打开请求默认交给最近激活的窗口；文件已经在某个窗口里打开时，直接切到那个标签
//! - 标签拖出窗口：落点在另一个 Postil 窗口上就并入它，落在别处就新建窗口
use crate::cli::{path_string, OpenItem, OpenRequest};
use crate::model::*;
use crate::platform;
use crate::store::{Core, Win};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, EventTarget, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const EV_OPEN: &str = "postil://open";
pub const EV_ACTIVATE: &str = "postil://activate";
pub const EV_ADOPT: &str = "postil://adopt-tab";
pub const EV_DRAG: &str = "postil://drag";
pub const EV_TOAST: &str = "postil://toast";
/// 关窗时有未保存的修改：交给页面询问保存（F3-04）
pub const EV_CLOSE_REQ: &str = "postil://close-request";
/// 设置变了（所有窗口）
pub const EV_SETTINGS: &str = "postil://settings";
/// 某个窗口保存了文档：其他窗口里没有未保存修改的同一文件重新读取
pub const EV_DOC_SAVED: &str = "postil://doc-saved";
/// 批注文件变了（本应用的其他窗口写的，或者其他程序写的）：打开着这些文档的标签重新读取批注（F4）
pub const EV_COMMENTS: &str = "postil://comments";
/// AI 通过审阅文件处理了批注（F5.1 ②）：当前标签是这份文档的窗口提示一下
pub const EV_REVIEW: &str = "postil://review";
/// 已打开的文档在磁盘上发生了外部变化（F6-01）：没有未保存修改的标签自动重载，有未保存修改的提示外部变化
pub const EV_DOCS_CHANGED: &str = "postil://docs-changed";
/// 文档监视方式发生变化（系统监视 / 轮询 / 未监视）：更新状态栏的跟随状态（F1-08、F6-01）
pub const EV_WATCH_STATUS: &str = "postil://watch-status";
/// 文件夹树展开着的文件夹里有变化（F9-02）：窗口重新列出这些文件夹，标出新增和修改的文件
pub const EV_TREE: &str = "postil://tree-changed";
/// MCP 进程经由主进程向页面发出的同步查询请求（阅读上下文、批注实时定位、WebView 渲染校验）
pub const EV_MCP_REQ: &str = "postil://mcp-request";

const DEFAULT_W: f64 = 1120.0;
const DEFAULT_H: f64 = 800.0;

pub fn core<R: Runtime>(app: &AppHandle<R>) -> Arc<Core> {
    app.state::<Arc<Core>>().inner().clone()
}

pub fn emit_to<R: Runtime, S: Serialize + Clone>(app: &AppHandle<R>, label: &str, ev: &str, payload: S) {
    if let Err(e) = app.emit_to(EventTarget::webview_window(label), ev, payload) {
        crate::log_err!("发送事件 {ev} 到 {label} 失败：{e}");
    }
}

/// 发给所有已就绪的窗口（except：不发给这个窗口）
pub fn broadcast<R: Runtime, S: Serialize + Clone>(app: &AppHandle<R>, ev: &str, payload: S, except: Option<&str>) {
    let labels: Vec<String> = core(app).lock().windows.iter().filter(|w| w.ready && Some(w.label.as_str()) != except).map(|w| w.label.clone()).collect();
    for l in labels {
        emit_to(app, &l, ev, payload.clone());
    }
}

/// 设置里的明暗（F12-06）对应的窗口主题：跟随系统时为 None。窗口主题只决定标题栏的明暗
/// （实测不改 WebView 的 `prefers-color-scheme`）；页面的明暗由前端按同一设置决定（appearance.js）
pub fn window_theme(scheme: &str) -> Option<tauri::Theme> {
    match scheme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    }
}

/// 把明暗设置应用到所有窗口（设置变化时调用）
pub fn apply_theme_all<R: Runtime>(app: &AppHandle<R>, scheme: &str) {
    let theme = window_theme(scheme);
    for (_, w) in app.webview_windows() {
        if let Err(e) = w.set_theme(theme) {
            crate::log_err!("设置窗口 {} 的明暗失败：{e}", w.label());
        }
    }
}

/// 文档、批注和审阅文件的监视跟着所有窗口里打开的文档走：标签变化（report_window）和窗口关闭时调用。
/// 被关掉的窗口不会再上报，其他窗口不操作也不会上报，所以关窗口时要在这里重算
pub fn sync_watch<R: Runtime>(app: &AppHandle<R>) {
    let (mut docs, embeds, labels, scopes) = {
        let c = core(app);
        let discovery = c.settings.lock().unwrap_or_else(|e| e.into_inner())["follow"]["discovery"].as_str().unwrap_or("workspace").to_owned();
        let st = c.lock();
        let mut scopes = std::collections::HashMap::<_,Vec<_>>::new();
        for w in st.windows.iter().filter(|_| discovery != "off") {
            let workspace = if discovery == "directory" { None } else { w.workspace.as_deref() };
            for scope in crate::discovery::Scope::window(workspace, w.tabs.iter().filter_map(|t| t.path.clone())) {
                scopes.entry(scope).or_default().push(w.label.clone());
            }
        }
        (st.windows.iter().flat_map(|w| w.tabs.iter().filter_map(|t| t.path.clone())).collect::<Vec<_>>(),
         st.windows.iter().flat_map(|w| w.embeds.iter().cloned()).collect(),
         st.windows.iter().map(|w| w.label.clone()).collect::<Vec<_>>(), scopes)
    };
    docs.push(crate::cli::path_string(&core(app).paths.settings_file()));
    if let Some(w) = app.try_state::<crate::discovery::Discovery>() { w.set(scopes); }
    // 关掉的窗口的文件夹树不再监视（F9-02）
    if let Some(t) = app.try_state::<Arc<crate::tree::TreeWatch>>() {
        t.retain(&labels);
    }
    if let Some(modes) = app.state::<Arc<crate::watch::Watch>>().set_files(docs, embeds) {
        broadcast(app, EV_WATCH_STATUS, json!({ "modes": modes }), None);
    }
}

/// 窗口还没就绪（页面没注册监听）时先存着，init_window 时补发
pub fn toast<R: Runtime>(app: &AppHandle<R>, label: &str, msg: &str, error: bool) {
    {
        let c = core(app);
        let mut st = c.lock();
        if let Some(w) = st.win_mut(label) {
            if !w.ready {
                w.toasts.push((msg.to_string(), error));
                return;
            }
        }
    }
    emit_to(app, label, EV_TOAST, json!({ "msg": msg, "error": error }));
}

/// 新打开一个文件时的标签状态：恢复这个文件上次的模式、阅读位置和缩放（F1-04）
pub fn make_tab(core: &Core, path: &str, jump: Option<u32>) -> TabState {
    let st = core.lock();
    let fs = st.file_state(path);
    let source = Path::new(path).extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("log"));
    let mut t = TabState {
        id: String::new(),
        path: Some(path.to_string()),
        mode: fs.map(|f| f.mode.clone()).unwrap_or_else(|| if source { "source" } else { "read" }.into()),
        line: fs.map(|f| f.line).unwrap_or(0.0),
        zoom: fs.map(|f| f.zoom).unwrap_or(1.0),
        encoding: fs.and_then(|f| f.encoding.clone()),
        log_page: fs.and_then(|f| f.log_page),
        jump,
        seen: None,
        extra: Default::default(),
    };
    t.sanitize();
    t
}

pub struct WinInit {
    pub tabs: Vec<TabState>,
    pub active: Option<usize>,
    pub workspace: Option<String>,
    pub bounds: Option<Bounds>,
    pub maximized: bool,
    pub activate: bool,
    /// 新窗口的外框位置（物理像素），例如标签拖出的落点
    pub at: Option<(i32, i32)>,
    /// 新窗口的客户区尺寸（物理像素）
    pub size: Option<(u32, u32)>,
    /// 侧栏状态；None 时由页面沿用最近一次的设置
    pub side: Option<SideState>,
    pub open_workspace_on_ready: bool,
}

impl WinInit {
    pub fn empty(activate: bool) -> WinInit {
        WinInit { tabs: vec![], active: None, workspace: None, bounds: None, maximized: false, activate, at: None, size: None, side: None, open_workspace_on_ready: false }
    }
}

/// 窗口顶层导航只放行应用页面。本地图片是子资源，走 CSP 的 img-src，不经过这里；IPC 用 fetch，也不是导航
fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

pub fn create_window<R: Runtime>(app: &AppHandle<R>, init: WinInit) -> Result<String, String> {
    let core = core(app);
    let (label, cascade_from) = {
        let mut st = core.lock();
        let label = st.alloc_label();
        let cascade = st.focus.first().cloned();
        st.windows.push(Win {
            label: label.clone(),
            tabs: init.tabs,
            active: init.active,
            workspace: init.workspace,
            bounds: init.bounds,
            maximized: init.maximized,
            side: init.side,
            open_workspace_on_ready: init.open_workspace_on_ready,
            activate_on_show: init.activate,
            maximize_on_show: init.maximized,
            ..Default::default()
        });
        st.touch_focus(&label);
        (label, cascade)
    };
    let (scheme, language) = {
        let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner());
        (crate::settings::scheme(&settings), crate::locale::resolve(&settings))
    };
    let system_language = crate::locale::system_language();
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Postil")
        .theme(window_theme(&scheme))
        .inner_size(DEFAULT_W, DEFAULT_H)
        .min_inner_size(520.0, 360.0)
        .visible(false)
        .devtools(false)
        .initialization_script(format!("window.__POSTIL_LANGUAGE__ = {language:?}; window.__POSTIL_SYSTEM_LANGUAGE__ = {system_language:?};"))
        .focused(init.activate && !platform::no_activate())
        .data_directory(core.paths.webview_dir())
        // 编辑器右键菜单里的“粘贴”要读剪贴板（navigator.clipboard.readText）
        .enable_clipboard_access()
        .on_navigation(|url| {
            let ok = is_app_url(url);
            if !ok {
                crate::log_info!("拦截页面跳转：{url}");
            }
            ok
        })
        .on_new_window(|url, _| {
            crate::log_info!("拦截新窗口：{url}");
            tauri::webview::NewWindowResponse::Deny
        });
    if init.bounds.is_none() && init.at.is_none() && cascade_from.is_none() {
        b = b.center();
    }
    let win = b.build().map_err(|e| {
        core.lock().remove_win(&label);
        format!("创建窗口失败：{e}")
    })?;
    if let Some(bd) = init.bounds {
        let _ = win.set_size(PhysicalSize::new(bd.w, bd.h));
        let _ = win.set_position(PhysicalPosition::new(bd.x, bd.y));
    } else {
        if let Some((w, h)) = init.size {
            let _ = win.set_size(PhysicalSize::new(w, h));
        }
        if let Some((x, y)) = init.at {
            let _ = win.set_position(PhysicalPosition::new(x, y));
        } else if let Some(prev) = cascade_from.and_then(|l| app.get_webview_window(&l)) {
            if let (Ok(p), Ok(s)) = (prev.outer_position(), prev.scale_factor()) {
                let d = (32.0 * s) as i32;
                let _ = win.set_position(PhysicalPosition::new(p.x + d, p.y + d));
            }
        }
    }
    // 页面万一没有调用 show_window（脚本出错），3 秒后兜底显示
    let app2 = app.clone();
    let l2 = label.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        let shown = core_shown(&app2, &l2);
        if !shown {
            if let Some(w) = app2.get_webview_window(&l2) {
                crate::log_err!("窗口 {l2} 3 秒内未就绪，强制显示");
                let _ = w.show();
            }
        }
    });
    Ok(label)
}

fn core_shown<R: Runtime>(app: &AppHandle<R>, label: &str) -> bool {
    core(app).lock().win(label).map(|w| w.shown).unwrap_or(true)
}

/// 页面渲染好首屏后调用：显示窗口，需要时带到前台
pub fn show<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let (activate, first, maximize) = {
        let c = core(app);
        let mut st = c.lock();
        match st.win_mut(label) {
            Some(w) => {
                let first = !w.shown;
                w.shown = true;
                let a = w.activate_on_show;
                w.activate_on_show = false;
                let m = w.maximize_on_show;
                w.maximize_on_show = false;
                (a, first, m)
            }
            None => (false, false, false),
        }
    };
    if let Some(w) = app.get_webview_window(label) {
        if first || activate {
            let _ = w.show();
        }
        if maximize {
            let _ = w.maximize();
        }
        if activate {
            platform::bring_to_front(&w);
        }
    }
}

/// 启动：恢复上次的窗口和标签，再处理命令行里的打开请求；首次启动无打开参数时打开内置欢迎文档（F13-01）
pub fn startup<R: Runtime>(app: &AppHandle<R>, req: OpenRequest, restarted_for_update: bool) -> Result<(), String> {
    let core = core(app);
    let fresh = core.take_fresh_install();
    let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let language = crate::locale::resolve(&settings);
    let session = core.lock().loaded.take().filter(|_| restarted_for_update || settings["general"]["startup"] != "start");
    let monitors: Vec<(i32, i32, u32, u32)> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| (m.position().x, m.position().y, m.size().width, m.size().height))
        .collect();
    let mut restored = 0;
    if let Some(s) = session {
        for lang in [crate::locale::ZH, crate::locale::EN] {
            let welcome = crate::util::path_key(&crate::welcome::welcome_doc_string(&core.paths, lang));
            if s.windows.iter().flat_map(|w| &w.tabs).filter_map(|t| t.path.as_deref()).any(|p| crate::util::path_key(p) == welcome) {
                if let Err(e) = crate::welcome::ensure_for_language(&core.paths, lang, false, None) {
                    crate::log_err!("恢复欢迎文档时准备资源失败：{e}");
                }
            }
        }
        let n = s.windows.len();
        for (i, w) in s.windows.into_iter().enumerate() {
            // 没有标签也没有工作区的窗口只恢复最上层那个
            if w.tabs.is_empty() && w.workspace.is_none() && n > 1 && i + 1 < n {
                continue;
            }
            let bounds = w.bounds.filter(|b| visible_on(b, &monitors));
            create_window(
                app,
                WinInit {
                    tabs: w.tabs,
                    active: w.active,
                    workspace: w.workspace,
                    bounds,
                    maximized: w.maximized,
                    activate: i + 1 == n,
                    at: None,
                    size: None,
                    side: w.side,
                    open_workspace_on_ready: false,
                },
            )?;
            restored += 1;
        }
    }
    restored += restore_orphans(app)?;
    let has_items = !req.items.is_empty();
    if has_items || req.new_window {
        open(app, req, None)?;
    } else if restored == 0 {
        if fresh {
            match crate::welcome::ensure_for_language(&core.paths, language, false, None) {
                Ok(res) => {
                    let _ = app.asset_protocol_scope().allow_directory(crate::welcome::welcome_dir(&core.paths), true);
                    let tab = make_tab(&core, &res.path, None);
                    create_window(app, WinInit { tabs: vec![tab], active: Some(0), ..WinInit::empty(true) })?;
                    // 立即写盘，避免首次启动后很快退出导致下次仍判定为首次安装
                    core.save_now();
                }
                Err(e) => {
                    crate::log_err!("准备欢迎文档失败：{e}");
                    create_window(app, WinInit::empty(true))?;
                }
            }
        } else {
            create_window(app, WinInit::empty(true))?;
        }
    }
    Ok(())
}

/// 异常退出留下的备份里，会话中没有对应标签的（标签刚打开不到 1 秒就退出，会话还没记下）：
/// 启动时为它重新打开文件，标签沿用备份的 id，页面加载后提示恢复（F3-05）。返回新建的窗口数
fn restore_orphans<R: Runtime>(app: &AppHandle<R>) -> Result<usize, String> {
    use crate::util::path_key;
    let core = core(app);
    let (live, mut open): (Vec<String>, Vec<String>) = {
        let st = core.lock();
        (st.live_tab_ids(), st.windows.iter().flat_map(|w| w.tabs.iter().filter_map(|t| t.path.as_deref().map(path_key))).collect())
    };
    let mut tabs = Vec::new();
    for b in crate::backup::list(&core.paths.backup_dir()) {
        let k = path_key(&b.path);
        // 已经开着同一文件的标签：它加载时按路径认领这份备份
        if live.contains(&b.id) || open.contains(&k) {
            continue;
        }
        open.push(k);
        let mut t = make_tab(&core, &b.path, None);
        t.id = b.id.clone();
        tabs.push(t);
    }
    if tabs.is_empty() {
        return Ok(0);
    }
    crate::log_info!("恢复 {} 个异常退出前未保存的文件", tabs.len());
    let target = {
        let st = core.lock();
        st.focus.iter().find(|l| st.win(l).is_some()).cloned()
    };
    if let Some(l) = target {
        deliver_open(app, &l, tabs, None);
        return Ok(0);
    }
    let n = tabs.len();
    create_window(app, WinInit { active: Some(n - 1), tabs, ..WinInit::empty(true) })?;
    Ok(1)
}

fn visible_on(b: &Bounds, monitors: &[(i32, i32, u32, u32)]) -> bool {
    if monitors.is_empty() {
        return true;
    }
    // 标题栏附近至少有 120×40 像素落在某个显示器上，才认为这个位置还能用
    let (x0, y0, x1, y1) = (b.x, b.y, b.x + b.w as i32, b.y + 40);
    monitors.iter().any(|(mx, my, mw, mh)| {
        let (ax, ay, bx, by) = (*mx, *my, mx + *mw as i32, my + *mh as i32);
        let w = x1.min(bx) - x0.max(ax);
        let h = y1.min(by) - y0.max(ay);
        w >= 120 && h >= 30
    })
}

/// 处理打开请求（命令行、单实例转交、链接、打开对话框、拖放）
/// `from`：发起请求的窗口；为 None 时交给最近激活的窗口
pub fn open<R: Runtime>(app: &AppHandle<R>, req: OpenRequest, from: Option<String>) -> Result<(), String> {
    let core = core(app);
    let mut files: Vec<(String, Option<u32>)> = Vec::new();
    let mut workspace: Option<String> = None;
    let mut missing: Vec<String> = Vec::new();
    for OpenItem { path, line } in req.items {
        let p = PathBuf::from(&path);
        if p.is_dir() {
            workspace = Some(path_string(&p));
        } else if p.is_file() {
            if !files.iter().any(|(f, _)| crate::util::path_key(f) == crate::util::path_key(&path)) {
                files.push((path, line));
            }
        } else {
            missing.push(path);
        }
    }

    // 已经打开的文件：切到那个标签。
    // 外部打开（双击、命令行转交）在所有窗口里查重；窗口内发起的打开（链接、起始页、Ctrl+O、拖放）
    // 就在这个窗口里打开，窗口内的查重由前端处理
    let mut activations: Vec<(String, String, Option<u32>)> = Vec::new();
    let mut new_tabs: Vec<TabState> = Vec::new();
    for (path, line) in files {
        let hit = if req.new_window || from.is_some() { None } else { core.lock().find_open(&path) };
        match hit {
            Some((label, _)) => activations.push((label, path, line)),
            None => new_tabs.push(make_tab(&core, &path, line)),
        }
    }

    let target = if req.new_window {
        None
    } else {
        let st = core.lock();
        from.filter(|l| st.win(l).is_some()).or_else(|| st.focus.iter().find(|l| st.win(l).is_some()).cloned())
    };

    // 渲染页可以读取工作区里的资源（§6.3）；新窗口在 init_window 时也会放行
    if let Some(ws) = &workspace {
        let _ = app.asset_protocol_scope().allow_directory(ws, true);
    }
    let need_window = target.is_none() && (req.new_window || !new_tabs.is_empty() || workspace.is_some() || activations.is_empty());
    let mut toast_to = target.clone();
    if need_window {
        let n = new_tabs.len();
        let label = create_window(
            app,
            WinInit {
                active: if n > 0 { Some(n - 1) } else { None },
                tabs: new_tabs,
                open_workspace_on_ready: workspace.is_some(),
                workspace,
                ..WinInit::empty(true)
            },
        )?;
        toast_to = Some(label);
    } else if let Some(label) = &target {
        if !new_tabs.is_empty() || workspace.is_some() {
            deliver_open(app, label, new_tabs, workspace);
        }
        if activations.is_empty() || activations.iter().all(|(l, _, _)| l != label) {
            if let Some(w) = app.get_webview_window(label) {
                platform::bring_to_front(&w);
            }
        }
    }
    for (label, path, line) in activations {
        deliver_activate(app, &label, &path, line);
        if let Some(w) = app.get_webview_window(&label) {
            platform::bring_to_front(&w);
        }
    }
    if !missing.is_empty() {
        if let Some(l) = toast_to {
            let names: Vec<String> = missing.iter().map(|m| Path::new(m).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(m.clone())).collect();
            toast(app, &l, &format!("找不到文件：{}", names.join("、")), true);
        }
    }
    Ok(())
}

fn deliver_open<R: Runtime>(app: &AppHandle<R>, label: &str, tabs: Vec<TabState>, workspace: Option<String>) {
    let core = core(app);
    let ready = {
        let mut st = core.lock();
        match st.win_mut(label) {
            Some(w) if !w.ready => {
                w.tabs.extend(tabs.iter().cloned());
                if !w.tabs.is_empty() && !tabs.is_empty() {
                    w.active = Some(w.tabs.len() - 1);
                }
                if workspace.is_some() {
                    w.workspace = workspace.clone();
                    w.open_workspace_on_ready = true;
                }
                false
            }
            Some(_) => true,
            None => false,
        }
    };
    if ready {
        emit_to(app, label, EV_OPEN, json!({ "tabs": tabs, "workspace": workspace }));
    }
    core.touch();
}

fn deliver_activate<R: Runtime>(app: &AppHandle<R>, label: &str, path: &str, jump: Option<u32>) {
    deliver_activate_ext(app, label, path, jump, None, None, None);
}

fn deliver_activate_ext<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    path: &str,
    jump: Option<u32>,
    heading: Option<String>,
    comment_id: Option<String>,
    mode: Option<String>,
) {
    let core = core(app);
    let ready = {
        let mut st = core.lock();
        let key = crate::util::path_key(path);
        match st.win_mut(label) {
            Some(w) if !w.ready => {
                if let Some(i) = w.find_tab(&key) {
                    w.active = Some(i);
                    if jump.is_some() {
                        w.tabs[i].jump = jump;
                    }
                    if let Some(ref m) = mode {
                        if MODES.contains(&m.as_str()) {
                            w.tabs[i].mode = m.clone();
                        }
                    }
                    if let Some(ref h) = heading {
                        w.tabs[i].extra.insert("mcpHeading".into(), json!(h));
                    }
                    if let Some(ref cid) = comment_id {
                        w.tabs[i].extra.insert("mcpCommentId".into(), json!(cid));
                    }
                }
                false
            }
            Some(_) => true,
            None => false,
        }
    };
    if ready {
        emit_to(
            app,
            label,
            EV_ACTIVATE,
            json!({ "path": path, "jump": jump, "heading": heading, "commentId": comment_id, "mode": mode }),
        );
    }
}

// ---------------------------------------------------------------------------
// MCP IPC 桥接（PRD F5-01、§8.5）

/// MCP `open_document`：在主进程中打开或切换到指定文档，并定位到行号 / 标题 / 批注 / 视图模式
pub async fn mcp_open_document<R: Runtime>(app: &AppHandle<R>, req: crate::ipc::OpenDocReq) -> Result<serde_json::Value, String> {
    let needs_location = req.heading.is_some() || req.comment_id.is_some() || req.line.is_some() || req.mode.is_some();
    let (label, existing) = open_mcp_tab(app, &req)?;
    if needs_location {
        let c = core(app);
        let ready = || c.lock().win(&label).is_some_and(|w| w.ready);
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        while !ready() {
            if tokio::time::Instant::now() >= deadline { return Err("文件已打开，目标窗口尚未就绪".into()); }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let result = mcp_rpc(app, &label, json!({"kind":"locate", "target": req}), remaining).await?;
        if result["located"] != true {
            return Err(format!("文件已打开，定位失败：{}", result["error"].as_str().unwrap_or("目标不可用")));
        }
    }
    Ok(json!({ "window": label, "alreadyOpen": existing }))
}

fn open_mcp_tab<R: Runtime>(app: &AppHandle<R>, req: &crate::ipc::OpenDocReq) -> Result<(String, bool), String> {
    let p = Path::new(&req.path);
    if !p.is_file() {
        return Err(format!("找不到文件：{}", req.path));
    }
    if let Some(dir) = p.parent() {
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }
    let core = core(app);
    let hit = core.lock().find_open(&req.path);
    if let Some((label, _)) = hit {
        deliver_activate(app, &label, &req.path, req.line);
        if let Some(w) = app.get_webview_window(&label) {
            platform::bring_to_front(&w);
        }
        return Ok((label, true));
    }
    let mut tab = make_tab(&core, &req.path, req.line);
    if let Some(ref m) = req.mode {
        if MODES.contains(&m.as_str()) {
            tab.mode = m.clone();
        }
    }
    let target = {
        let st = core.lock();
        st.focus.iter().find(|l| st.win(l).is_some()).cloned()
    };
    let label = if let Some(l) = target {
        deliver_open(app, &l, vec![tab], None);
        if let Some(w) = app.get_webview_window(&l) {
            platform::bring_to_front(&w);
        }
        l
    } else {
        create_window(app, WinInit { tabs: vec![tab], active: Some(0), ..WinInit::empty(true) })?
    };
    Ok((label, false))
}

/// MCP `list_documents` / `resources/list`：返回所有窗口中已打开的文档与工作区（当前焦点窗口与激活标签排最前）
pub fn mcp_list_state<R: Runtime>(app: &AppHandle<R>) -> serde_json::Value {
    let core = core(app);
    let st = core.lock();
    let mut win_order: Vec<&Win> = Vec::new();
    for l in &st.focus {
        if let Some(w) = st.win(l) {
            win_order.push(w);
        }
    }
    for w in &st.windows {
        if !st.focus.contains(&w.label) {
            win_order.push(w);
        }
    }
    let mut open_files: Vec<String> = Vec::new();
    let mut seen_files: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut workspaces: Vec<String> = Vec::new();
    let mut seen_ws: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut active: Option<String> = None;

    for w in win_order {
        if let Some(ai) = w.active {
            if let Some(p) = w.tabs.get(ai).and_then(|t| t.path.as_ref()) {
                if active.is_none() {
                    active = Some(p.clone());
                }
                if seen_files.insert(crate::util::path_key(p)) {
                    open_files.push(p.clone());
                }
            }
        }
        for t in &w.tabs {
            if let Some(p) = &t.path {
                if seen_files.insert(crate::util::path_key(p)) {
                    open_files.push(p.clone());
                }
            }
        }
        if let Some(ws) = &w.workspace {
            if seen_ws.insert(crate::util::path_key(ws)) {
                workspaces.push(ws.clone());
            }
        }
    }
    json!({
        "openFiles": open_files,
        "workspaces": workspaces,
        "active": active,
    })
}

/// MCP 写入批注后的实时广播与轻提示
pub fn mcp_notify_comments<R: Runtime>(
    app: &AppHandle<R>,
    path: String,
    updated_doc: bool,
    author: Option<String>,
    action: Option<String>,
) {
    app.state::<Arc<crate::watch::Watch>>().resync();
    if updated_doc {
        broadcast(app, EV_DOCS_CHANGED, json!({ "paths": [&path] }), None);
    }
    broadcast(app, EV_COMMENTS, json!({ "paths": [&path] }), None);
    let who = author.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("AI");
    let verb = match action.as_deref() {
        Some("add") => "新增了批注",
        Some("reply") => "回复了批注",
        Some("resolve") => "解决了批注",
        Some("reopen") => "重新打开了批注",
        Some("delete") => "删除了批注",
        _ => "更新了批注",
    };
    let key = crate::util::path_key(&path);
    let targets: Vec<String> = {
        let c = core(app);
        let st = c.lock();
        st.windows
            .iter()
            .filter(|w| {
                w.ready
                    && w.active
                        .and_then(|i| w.tabs.get(i))
                        .and_then(|t| t.path.as_deref())
                        .is_some_and(|p| crate::util::path_key(p) == key)
            })
            .map(|w| w.label.clone())
            .collect()
    };
    let msg = format!("{who} {verb}");
    for l in targets {
        toast(app, &l, &msg, false);
    }
}

fn pick_ready_window<R: Runtime>(app: &AppHandle<R>, path: Option<&str>) -> Option<String> {
    let c = core(app);
    let st = c.lock();
    let key = path.map(crate::util::path_key);
    for l in &st.focus {
        if let Some(w) = st.win(l) {
            if w.ready && key.as_deref().is_none_or(|k| w.find_tab(k).is_some()) {
                return Some(w.label.clone());
            }
        }
    }
    for w in &st.windows {
        if w.ready && key.as_deref().is_none_or(|k| w.find_tab(k).is_some()) {
            return Some(w.label.clone());
        }
    }
    None
}

async fn mcp_rpc<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    mut payload: serde_json::Value,
    timeout: std::time::Duration,
) -> Result<serde_json::Value, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static RPC_SEQ: AtomicU64 = AtomicU64::new(1);
    let id = format!("mcp-rpc-{}", RPC_SEQ.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let c = core(app);
        c.pending_rpc.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
    }
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("id".into(), json!(id));
    }
    emit_to(app, label, EV_MCP_REQ, payload);
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(_)) => Err("目标窗口在返回结果前已关闭".into()),
        Err(_) => {
            core(app).pending_rpc.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            Err("等待 Postil 页面响应超时".into())
        }
    }
}

/// Freeze editor input and flush the latest tab and scroll states before an installer can close Postil.
pub async fn prepare_update<R: Runtime>(app: &AppHandle<R>, attempt: u64) -> Result<(), ()> {
    let core = core(app);
    let labels = {
        let state = core.lock();
        if state.windows.iter().any(|w| !w.ready || w.dirty) { return Err(()); }
        state.windows.iter().map(|w| w.label.clone()).collect::<Vec<_>>()
    };
    for label in &labels {
        let result = mcp_rpc(
            app, label, json!({ "kind": "prepareUpdate", "attempt": attempt }), std::time::Duration::from_secs(3),
        ).await;
        if !result.is_ok_and(|v| v == true) { return Err(()); }
    }
    let state = core.lock();
    if state.quitting || state.windows.len() != labels.len()
        || state.windows.iter().any(|w| w.dirty || !labels.contains(&w.label)) {
        return Err(());
    }
    Ok(())
}

/// MCP `get_reader_context`：向当前焦点窗口查询阅读器上下文
pub async fn mcp_reader_context<R: Runtime>(app: &AppHandle<R>) -> Result<serde_json::Value, String> {
    let Some(label) = pick_ready_window(app, None) else {
        return Ok(json!({
            "running": true,
            "open": false,
            "path": null,
            "mode": null,
            "dirty": false,
            "workspace": null,
            "viewport": null,
            "heading": null,
            "visibleHeadings": [],
            "selection": null,
            "activeCommentId": null,
        }));
    };
    mcp_rpc(app, &label, json!({ "kind": "readerContext" }), std::time::Duration::from_secs(3)).await
}

/// MCP `get_comments`：向已打开该文档的窗口查询阅读视图最新重定位结果
pub async fn mcp_comment_locs<R: Runtime>(app: &AppHandle<R>, path: &str) -> Result<serde_json::Value, String> {
    let Some(label) = pick_ready_window(app, Some(path)) else {
        return Ok(json!({}));
    };
    mcp_rpc(app, &label, json!({ "kind": "commentLocs", "path": path }), std::time::Duration::from_secs(2)).await
}

/// MCP `validate_document`：向就绪窗口请求内存中的 Mermaid / KaTeX 渲染校验
pub async fn mcp_validate_render<R: Runtime>(app: &AppHandle<R>, path: &str, text: &str) -> Result<serde_json::Value, String> {
    let Some(label) = pick_ready_window(app, None) else {
        return Ok(json!({ "checked": false, "issues": [] }));
    };
    mcp_rpc(
        app,
        &label,
        json!({ "kind": "validateRender", "path": path, "text": text }),
        std::time::Duration::from_secs(6),
    )
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropResult {
    /// none：留在原窗口；moved：已移到别的窗口（原窗口删掉这个标签）；same：落在本窗口
    pub action: &'static str,
    pub target: Option<String>,
}

#[derive(Serialize)]
pub struct TabTarget {
    label: String,
    title: Option<String>,
    number: usize,
}

pub fn tab_targets<R: Runtime>(app: &AppHandle<R>, source: &str) -> Vec<TabTarget> {
    let core = core(app);
    let state = core.lock();
    state.windows.iter().enumerate()
        .filter(|(_, w)| w.ready && w.label != source)
        .map(|(i, w)| TabTarget {
            label: w.label.clone(),
            title: w.active.and_then(|i| w.tabs.get(i)).and_then(|t| t.path.as_deref())
                .and_then(|path| std::path::Path::new(path).file_name())
                .map(|name| name.to_string_lossy().into_owned()),
            number: i + 1,
        })
        .collect()
}

/// 显式选择窗口时等待对方接收并上报状态。超时、拒绝或关窗会保留源标签。
pub async fn move_tab_to<R: Runtime>(app: &AppHandle<R>, source: &str, target: &str, mut tab: TabState) -> Result<DropResult, String> {
    tab.sanitize();
    if !crate::backup::valid_id(&tab.id) || tab.path.is_none() {
        return Err("没有可移动的文档标签".into());
    }
    if source == target || !core(app).lock().win(target).is_some_and(|w| w.ready) {
        return Err("目标窗口已关闭，请重新选择".into());
    }
    if app.get_webview_window(target).is_none() {
        return Err("目标窗口已关闭，请重新选择".into());
    }
    let r = mcp_rpc(app, target, json!({ "kind": "adoptTab", "tab": tab }), std::time::Duration::from_secs(8)).await?;
    if r.as_str() == Some("duplicate") {
        return Err("目标窗口已打开此文件，原标签已保留".into());
    }
    if r.as_str() != Some("moved") {
        return Err("目标窗口未能接收标签，原标签已保留".into());
    }
    let window = app.get_webview_window(target).ok_or("目标窗口已关闭，请重新选择")?;
    platform::bring_to_front(&window);
    Ok(DropResult { action: "moved", target: Some(target.to_owned()) })
}

/// 标签拖到窗口外松开
pub fn tab_drop<R: Runtime>(app: &AppHandle<R>, source: &WebviewWindow<R>, mut tab: TabState, last: bool, cursor: Option<(i32, i32)>, new_window: bool) -> Result<DropResult, String> {
    tab.sanitize();
    if new_window {
        // 标签右键“移到新窗口”：在当前窗口旁边错开一点新建
        let size = source.inner_size().ok().map(|s| (s.width, s.height));
        let label = create_window(app, WinInit { tabs: vec![tab], active: Some(0), size, ..WinInit::empty(true) })?;
        return Ok(DropResult { action: "moved", target: Some(label) });
    }
    let Some((x, y)) = cursor.or_else(platform::cursor_pos) else {
        return Ok(DropResult { action: "none", target: None });
    };
    let core = core(app);
    // 最近激活的在前，近似窗口的前后顺序
    let labels: Vec<String> = {
        let st = core.lock();
        let mut v: Vec<String> = st.focus.iter().filter(|l| st.win(l).is_some()).cloned().collect();
        v.extend(st.windows.iter().map(|w| w.label.clone()).filter(|l| !st.focus.contains(l)));
        v
    };
    let mut hit: Option<WebviewWindow<R>> = None;
    if cfg!(windows) && !hit_test_by_rect() {
        // 按系统判断落点处最上层的窗口：被其他程序挡住的位置不算落在 Postil 窗口上
        if let Some(h) = platform::top_window_at(x, y) {
            for l in &labels {
                if let Some(w) = app.get_webview_window(l) {
                    if platform::hwnd_of(&w) == Some(h) {
                        hit = Some(w);
                        break;
                    }
                }
            }
        }
    } else {
        let rects: Vec<(String, (i32, i32, i32, i32))> = labels
            .iter()
            .filter_map(|l| {
                let w = app.get_webview_window(l)?;
                let (p, s) = (w.outer_position().ok()?, w.outer_size().ok()?);
                Some((l.clone(), (p.x, p.y, s.width as i32, s.height as i32)))
            })
            .collect();
        hit = pick_by_rect(&rects, x, y).and_then(|l| app.get_webview_window(&l));
    }
    if let Some(t) = hit {
        if t.label() == source.label() {
            return Ok(DropResult { action: "same", target: None });
        }
        let (ix, sf) = (t.inner_position().map(|p| p.x).unwrap_or(0), t.scale_factor().unwrap_or(1.0));
        let client_x = (x - ix) as f64 / sf;
        emit_to(app, t.label(), EV_ADOPT, json!({ "tab": tab, "clientX": client_x }));
        platform::bring_to_front(&t);
        return Ok(DropResult { action: "moved", target: Some(t.label().to_string()) });
    }
    if last {
        // 只剩这一个标签：挪动整个窗口没有意义，保持原样
        return Ok(DropResult { action: "none", target: None });
    }
    let sf = source.scale_factor().unwrap_or(1.0);
    let size = source.inner_size().ok().map(|s| (s.width, s.height));
    let at = (x - (110.0 * sf) as i32, y - (18.0 * sf) as i32);
    let label = create_window(
        app,
        WinInit { tabs: vec![tab], active: Some(0), at: Some(at), size, ..WinInit::empty(true) },
    )
    .inspect_err(|e| crate::log_err!("拖出标签新建窗口失败：{e}"))?;
    Ok(DropResult { action: "moved", target: Some(label) })
}

/// `POSTIL_HIT_TEST=rect`：拖放落点只按 Postil 自己窗口的位置和前后顺序判断，忽略其他程序的窗口。
/// 测试用：测试窗口不抢前台，常被用户正在用的程序挡住。非 Windows 平台始终按这种方式判断
fn hit_test_by_rect() -> bool {
    std::env::var("POSTIL_HIT_TEST").is_ok_and(|v| v == "rect")
}

/// 按顺序（靠前的在上层）找第一个包含 (x, y) 的窗口；rect 是 (x, y, 宽, 高)
fn pick_by_rect(rects: &[(String, (i32, i32, i32, i32))], x: i32, y: i32) -> Option<String> {
    rects
        .iter()
        .find(|(_, (rx, ry, rw, rh))| x >= *rx && y >= *ry && x < rx + rw && y < ry + rh)
        .map(|(l, _)| l.clone())
}

/// Ctrl+Shift+T：重新打开最近关闭的标签或窗口
pub fn reopen_closed<R: Runtime>(app: &AppHandle<R>, caller: &str) -> Result<Option<serde_json::Value>, String> {
    let core = core(app);
    let item = core.lock().closed.pop();
    core.touch();
    match item {
        None => Ok(None),
        Some(Closed::Tab { tab, index }) => Ok(Some(json!({ "tab": tab, "index": index }))),
        Some(Closed::Window { window }) => {
            let _ = caller;
            create_window(
                app,
                WinInit {
                    tabs: window.tabs,
                    active: window.active,
                    workspace: window.workspace,
                    bounds: window.bounds,
                    maximized: window.maximized,
                    activate: true,
                    at: None,
                    size: None,
                    side: window.side,
                    open_workspace_on_ready: false,
                },
            )?;
            Ok(Some(json!({ "window": true })))
        }
    }
}

pub fn on_window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    let app = window.app_handle();
    let core = core(app);
    let label = window.label().to_string();
    match event {
        WindowEvent::Focused(true) => {
            core.lock().touch_focus(&label);
            core.touch();
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if window.is_fullscreen().unwrap_or(false) {
                return;
            }
            let max = window.is_maximized().unwrap_or(false);
            let min = window.is_minimized().unwrap_or(false);
            if min {
                return;
            }
            let bounds = if !max {
                match (window.outer_position(), window.inner_size()) {
                    (Ok(p), Ok(s)) if s.width > 0 && s.height > 0 => Some(Bounds { x: p.x, y: p.y, w: s.width, h: s.height }),
                    _ => None,
                }
            } else {
                None
            };
            let mut st = core.lock();
            if let Some(w) = st.win_mut(&label) {
                w.maximized = max;
                if bounds.is_some() {
                    w.bounds = bounds;
                }
            }
            drop(st);
            core.touch();
        }
        WindowEvent::CloseRequested { api, .. } => {
            let mut st = core.lock();
            // 有未保存的修改：先不关，交给页面询问保存；页面处理完后再调用 close_window（force）
            if let Some(w) = st.win_mut(&label) {
                if w.dirty && !w.close_ok && w.ready {
                    api.prevent_close();
                    drop(st);
                    emit_to(app, &label, EV_CLOSE_REQ, json!({}));
                    return;
                }
            }
            if st.windows.len() <= 1 {
                // 最后一个窗口：保留在会话里，下次启动恢复
                st.quitting = true;
            } else if let Some(w) = st.remove_win(&label) {
                if !w.merged && !w.tabs.is_empty() {
                    st.push_closed(Closed::Window { window: w.snap() });
                }
            }
            drop(st);
            core.touch();
            // 只在这个窗口里打开的文档不再监视（最后一个窗口关闭时它还留在列表里，什么也不变）
            sync_watch(app);
        }
        WindowEvent::Destroyed => {
            crate::reading::close(&label);
            app.state::<crate::ai_cli::Runs>().close(&label);
            let mut st = core.lock();
            if !st.quitting {
                st.remove_win(&label);
            }
            drop(st);
            core.touch();
            sync_watch(app);
        }
        WindowEvent::DragDrop(dd) => {
            use tauri::DragDropEvent;
            match dd {
                DragDropEvent::Enter { .. } => emit_to(app, &label, EV_DRAG, json!({ "state": "enter" })),
                DragDropEvent::Leave => emit_to(app, &label, EV_DRAG, json!({ "state": "leave" })),
                DragDropEvent::Drop { paths, .. } => {
                    emit_to(app, &label, EV_DRAG, json!({ "state": "drop" }));
                    let items = paths.iter().map(|p| OpenItem { path: path_string(p), line: None }).collect();
                    let app = app.clone();
                    let l = label.clone();
                    // 创建窗口不能在事件循环线程里同步进行
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = open(&app, OpenRequest { items, new_window: false }, Some(l.clone())) {
                            toast(&app, &l, &e, true);
                        }
                    });
                }
                _ => {}
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offscreen_bounds_are_dropped() {
        let mons = vec![(0, 0, 1920, 1080)];
        assert!(visible_on(&Bounds { x: 100, y: 100, w: 800, h: 600 }, &mons));
        assert!(!visible_on(&Bounds { x: 3000, y: 100, w: 800, h: 600 }, &mons));
        assert!(!visible_on(&Bounds { x: 100, y: -500, w: 800, h: 400 }, &mons));
        // 大部分在屏幕外，但标题栏还露出一截
        assert!(visible_on(&Bounds { x: 1700, y: 10, w: 800, h: 600 }, &mons));
    }

    #[test]
    fn navigation_only_to_app_pages() {
        let ok = |s: &str| is_app_url(&tauri::Url::parse(s).unwrap());
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("https://tauri.localhost/index.html"));
        assert!(ok("tauri://localhost/index.html"));
        assert!(!ok("http://asset.localhost/C%3A%5Cdocs%5Cx.html"));
        assert!(!ok("asset://localhost/C%3A%5Cdocs%5Cx.html"));
        assert!(!ok("http://ipc.localhost/plugin%3Aopener%7Copen_url"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("file:///C:/docs/x.html"));
    }

    #[test]
    fn pick_by_rect_takes_topmost_containing() {
        // w3 在最上层，和 w1 部分重叠
        let rects = vec![("w3".to_string(), (100, 100, 200, 200)), ("w1".to_string(), (0, 0, 200, 200))];
        assert_eq!(pick_by_rect(&rects, 150, 150).as_deref(), Some("w3"));
        assert_eq!(pick_by_rect(&rects, 50, 50).as_deref(), Some("w1"));
        assert_eq!(pick_by_rect(&rects, 299, 299).as_deref(), Some("w3"));
        assert_eq!(pick_by_rect(&rects, 300, 300), None); // 右下边界不含
        assert_eq!(pick_by_rect(&rects, -1, 10), None);
    }
}
