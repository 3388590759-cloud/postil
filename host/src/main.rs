// 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai_config;
mod ai_cli;
mod assoc;
mod backup;
mod cli;
mod commands;
mod comments;
mod crash;
mod docs;
mod log_view;
mod editor_image;
mod element_loc;
mod discovery;
mod snapshots;
mod docx;
mod word_cli;
mod export;
mod headless;
mod inline;
mod jump_list;
mod ipc;
mod mcp;
mod mcp_path;
mod merge;
mod model;
mod paths;
mod platform;
mod plantuml;
mod review;
mod reading;
mod settings;
mod custom_css;
mod store;
mod tree;
mod updates;
mod util;
mod locale;
mod validate;
mod watch;
mod welcome;
mod wiki;
mod workspace;
mod wm;

use std::sync::Arc;
use tauri::{Manager, RunEvent};

fn main() {
    let restarted_for_update = std::env::args_os().skip(1).eq([std::ffi::OsString::from("--postil-updated")]);
    if std::env::args_os().skip(1).eq([std::ffi::OsString::from("--postil-render-stdio")]) {
        std::process::exit(headless::worker());
    }
    if let Some(code) = assoc::installer_command() { std::process::exit(code); }
    if let Some(code) = jump_list::installer_command() { std::process::exit(code); }
    let cwd = std::env::current_dir().unwrap_or_default();
    let cmd = match cli::parse(std::env::args_os().skip(if restarted_for_update { 2 } else { 1 }), &cwd) {
        Ok(c) => c,
        Err(e) => {
            let first = std::env::args_os().nth(1);
            let usage = if first.as_deref() == Some(std::ffi::OsStr::new("review")) {
                cli::REVIEW_USAGE
            } else if first.as_deref() == Some(std::ffi::OsStr::new("validate")) {
                cli::VALIDATE_USAGE
            } else if first.as_deref() == Some(std::ffi::OsStr::new("mcp")) {
                cli::MCP_USAGE
            } else {
                cli::HELP
            };
            platform::print(&format!("{e}\n\n{usage}"), true);
            std::process::exit(2);
        }
    };
    let req = match cmd {
        cli::Command::Review { path, format } => std::process::exit(run_review(&path, format)),
        cli::Command::Mcp => std::process::exit(run_mcp()),
        cli::Command::Validate { path, json } => std::process::exit(headless::validate_cli(&path, json)),
        cli::Command::Help => return platform::print(cli::HELP, false),
        cli::Command::Version => return platform::print(&format!("Postil {}\n", commands::VERSION), false),
        cli::Command::Export { format, path, template, output, math } => std::process::exit(word_cli::run(format, path, template, output, math)),
        cli::Command::RegisterFileTypes | cli::Command::UnregisterFileTypes => {
            let reg = matches!(cmd, cli::Command::RegisterFileTypes);
            let exe = std::env::current_exe().unwrap_or_default();
            let r = if reg { assoc::register(&exe) } else { assoc::unregister(&exe) };
            match r {
                Ok(()) if reg => platform::print("已注册到“打开方式”。要设为默认程序，请在 设置 → 应用 → 默认应用 → Postil 中选择。\n", false),
                Ok(()) => platform::print("已取消文件关联。\n", false),
                Err(e) => {
                    platform::print(&format!("操作失败：{e}\n"), true);
                    std::process::exit(1);
                }
            }
            return;
        }
        cli::Command::Open(req) => req,
    };

    let paths = paths::Paths::resolve();
    paths.ensure();
    let key = ipc::instance_key(&paths.data_dir);
    let lock = match ipc::acquire(&key) {
        ipc::Role::Primary(l) => l,
        ipc::Role::Secondary(l) => match ipc::forward(&key, &req, l) {
            Ok(ipc::Forwarded::Done) => return,
            Ok(ipc::Forwarded::BecamePrimary(l)) => l,
            Err(e) => {
                platform::error_box("Postil", &format!("Postil 已经在运行，但没有响应：{e}"));
                std::process::exit(1);
            }
        },
    };
    util::init_log(paths.log_file());
    jump_list::set_process_id();
    run(paths, key, lock, req, restarted_for_update);
}

/// `postil review <文件>`（PRD §8.6）：不启动界面，直接读写批注文件和审阅文件。
/// 应用开着也可以用：写入和应用走同一把 `.postil/.lock`，应用监视到变化后自己刷新
fn run_review(path: &str, format: cli::ReviewFormat) -> i32 {
    let doc = std::path::Path::new(path);
    if !doc.is_file() {
        platform::print(&format!("找不到文件：{path}\n"), true);
        return 1;
    }
    let none = std::collections::HashMap::new();
    let fail = |e: String| {
        platform::print(&format!("{e}\n"), true);
        1
    };
    let paths = paths::Paths::resolve();
    let cfg = settings::load(&paths.settings_file());
    let global_mode = settings::comment_storage(&cfg);
    match format {
        cli::ReviewFormat::Prompt => {
            // 先把审阅文件里 AI 已经处理的同步过来，提示词里只留还没处理的。
            // 同步不了就不输出：调用方据退出码停下，不会把处理过的再交办一次
            if let Err(e) = review::sync_with(&paths, doc, global_mode) {
                return fail(format!("同步审阅文件失败：{e}。为免交办已经处理过的批注，没有输出提示词"));
            }
            let tpl = settings::prompt_template(&cfg);
            let mcp_on = settings::mcp_hint_active(&cfg);
            match review::prompt_with_mcp(&paths, doc, global_mode, &none, &tpl, mcp_on) {
                Ok(p) if p.count == 0 => {
                    platform::print("没有待处理的批注。\n", true);
                    0
                }
                Ok(p) => {
                    if let Some(e) = &p.template_error {
                        platform::print(&format!("提示词模板有误，这次用了默认模板：{e}\n"), true);
                    }
                    platform::print(&format!("{}\n", p.text), false);
                    0
                }
                Err(e) => fail(e),
            }
        }
        cli::ReviewFormat::ReviewMd => match review::write_with_paths(&paths, doc, global_mode, &none, false) {
            Ok(w) if w.status == "written" => {
                platform::print(&format!("{}\n", w.path), false);
                0
            }
            Ok(w) if w.status == "empty" => {
                platform::print("没有待处理的批注，没有生成审阅文件。\n", true);
                0
            }
            Ok(w) => fail(format!(
                "{} 已经存在，但不是这个版本的 Postil 能更新的审阅文件（不是 Postil 生成的、属于别的文档，或由更新版本生成），没有覆盖。",
                w.path
            )),
            Err(e) => fail(e),
        },
    }
}

/// `postil mcp`（PRD F5-01、§8.6）：启动基于 stdio 的 MCP Server。
/// stdout 专供 JSON-RPC 帧使用，绝不向 stdout 写入任何日志或提示。
fn run_mcp() -> i32 {
    let paths = paths::Paths::resolve();
    paths.ensure();
    util::init_log(paths.log_file());
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            log_err!("初始化 MCP 运行时失败：{e}");
            let _ = std::io::Write::write_all(&mut std::io::stderr(), format!("初始化 MCP 运行时失败：{e}\n").as_bytes());
            return 1;
        }
    };
    match rt.block_on(mcp::serve(paths)) {
        Ok(()) => 0,
        Err(e) => {
            log_err!("{e}");
            let _ = std::io::Write::write_all(&mut std::io::stderr(), format!("{e}\n").as_bytes());
            1
        }
    }
}

fn run(paths: paths::Paths, key: String, lock: ipc::Lock, req: cli::OpenRequest, restarted_for_update: bool) {
    let crash = crash::Run::start(&paths);
    let on_exit = crash.clone();
    let core = store::Core::load(paths);
    let core_exit = Arc::clone(&core);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::clone(&core))
        .manage(ai_cli::Runs::default())
        .manage(updates::Updates::default())
        .invoke_handler(tauri::generate_handler![
            commands::init_window,
            commands::show_window,
            reading::reading_fullscreen,
            reading::reading_speech,
            commands::report_window,
            commands::read_doc,
            commands::read_log_page,
            commands::check_doc,
            commands::watch_status,
            commands::follow_read,
            commands::follow_diff,
            commands::list_dir,
            commands::tree_list,
            commands::tree_watch,
            commands::set_workspace,
            workspace::workspace_files,
            workspace::workspace_document,
            workspace::export_conflicts,
            workspace::export_package,
            wiki::wiki_resolve,
            wiki::wiki_lookup,
            wiki::wiki_changed_dirs,
            wiki::wiki_read,
            commands::open_paths,
            commands::pick_and_open,
            commands::tab_drop,
            commands::tab_targets,
            commands::push_closed,
            commands::reopen_closed,
            commands::new_window,
            commands::close_window,
            commands::set_dirty,
            commands::save_doc,
            commands::merge_prepare,
            commands::save_dialog,
            commands::save_editor_image,
            commands::backup_write,
            commands::backup_remove,
            commands::backup_find,
            commands::get_settings,
            plantuml::render_plantuml,
            commands::set_settings,
            commands::reload_settings,
            custom_css::read_custom_css,
            custom_css::pick_custom_css,
            commands::open_welcome,
            commands::open_settings_file,
            commands::open_data_dir,
            commands::open_devtools,
            commands::set_title,
            commands::recent_files,
            commands::recent_tab,
            commands::open_external,
            commands::open_uri,
            commands::open_local,
            commands::reveal_path,
            commands::file_types,
            commands::encodings,
            commands::comments_load,
            commands::comment_source_lines,
            commands::comments_apply,
            commands::comments_copy,
            commands::comments_switch_storage,
            commands::comments_set_file_storage,
            commands::comments_inline_draft,
            commands::comments_parse_inline,
            commands::comments_history_restore,
            commands::comments_history_dismiss,
            commands::comments_renamed_inline,
            commands::review_prompt,
            commands::review_write,
            commands::review_info,
            commands::review_template,
            docx::pick_word_template,
            docx::write_docx,
            commands::export_save_dialog,
            commands::export_write_html,
            commands::export_write_comments,
            commands::export_clipboard_rich,
            commands::export_figure,
            commands::export_loaded_image,
            commands::export_pdf,
            commands::export_capture_begin,
            commands::export_capture_end,
            commands::export_capture_finish,
            commands::export_capture_segments,
            commands::log_js,
            commands::mcp_reply,
            validate::document_health,
            headless::render_snapshot,
            commands::ai_mcp_status,
            commands::ai_mcp_preview,
            commands::ai_mcp_apply,
            ai_cli::ai_cli_prepare,
            ai_cli::ai_cli_start,
            ai_cli::ai_cli_stop,
            commands::debug_state,
            crash::crash_report,
            updates::check_update,
            updates::install_update,
        ])
        .on_window_event(wm::on_window_event)
        .setup(move |app| {
            let handle = app.handle().clone();
            custom_css::start(handle.clone());
            let recent_app = handle.clone();
            core.start_saver(move || wm::broadcast(&recent_app, "postil://recent-changed", (), None));
            let h2 = handle.clone();
            let settings_path = util::path_key(&cli::path_string(&core.paths.settings_file()));
            app.manage(watch::Watch::start(move |ch| {
                // 监视方式变了（轮询中目录恢复、系统监视的目录被换掉）：和 report_window 一样广播给所有窗口
                if let Some(modes) = &ch.modes {
                    wm::broadcast(&h2, wm::EV_WATCH_STATUS, serde_json::json!({ "modes": modes }), None);
                }
                if !ch.docs.is_empty() {
                    wm::broadcast(&h2, wm::EV_DOCS_CHANGED, serde_json::json!({ "paths": ch.docs }), None);
                    if ch.docs.iter().any(|path| util::path_key(path) == settings_path) {
                        let h = h2.clone();
                        tauri::async_runtime::spawn(async move {
                            let warning = match commands::reload_settings(h.clone()).await {
                                Ok(result) => result.warning,
                                Err(error) => Some(error),
                            };
                            if let Some(msg) = warning {
                                wm::broadcast(&h, wm::EV_TOAST, serde_json::json!({ "msg": msg, "error": true }), None);
                            }
                        });
                    }
                }
                if !ch.comments.is_empty() {
                    wm::broadcast(&h2, wm::EV_COMMENTS, serde_json::json!({ "paths": ch.comments }), None);
                }
                // 审阅文件变了：把 AI 的进度同步回批注（要加锁、读写文件，不占监视线程）
                for doc in ch.reviews {
                    let h = h2.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let c = wm::core(&h);
                        let paths = c.paths.clone();
                        let mode = settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
                        commands::review_synced(&h, review::sync_with(&paths, std::path::Path::new(&doc), mode));
                    });
                }
            }));
            // 文件夹树（F9-02）：展开着的文件夹有变化时通知所有窗口
            let h3 = handle.clone();
            app.manage(tree::TreeWatch::start(move |dirs, limits| {
                wm::broadcast(&h3, wm::EV_TREE, serde_json::json!({ "dirs": dirs, "limits": limits }), None);
            }));
            let history_core = std::sync::Arc::downgrade(&wm::core(&handle));
            std::thread::spawn(move || loop {
                {
                    let Some(c) = history_core.upgrade() else { break };
                    let limits = snapshots::limits(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
                    snapshots::prune_all(&c.paths.data_dir, limits);
                }
                std::thread::sleep(std::time::Duration::from_secs(24 * 3600));
            });
            let notify_app = handle.clone();
            let observer = wm::core(&handle);
            app.manage(discovery::Discovery::new(observer.paths.data_dir.clone(), move |scope, changes| {
                let discovery = notify_app.state::<discovery::Discovery>();
                let gone: Vec<_> = changes.removed.into_iter().filter_map(|path| {
                    let p = std::path::Path::new(&path);
                    let forget_history = match p.metadata() {
                        Ok(m) if m.is_dir() || m.len() > docs::MAX_BYTES => true,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound =>
                            changes.root_online != Some(false) && p.parent().is_some_and(|dir| dir.is_dir()),
                        _ => return None,
                    };
                    Some((path, forget_history))
                }).collect();
                let withdrawn: Vec<_> = gone.iter().filter_map(|(p, _)| discovery.forget(p).then_some(p)).collect();
                if !withdrawn.is_empty() { wm::broadcast(&notify_app, "postil://removed-files", withdrawn, None); }
                let c = wm::core(&notify_app);
                let mut st = c.lock();
                st.recent_dirty |= changes.root_online.is_some();
                for (path, forget_history) in gone {
                    let key = util::path_key(&path);
                    if st.modified.contains_key(&key) || st.files.contains_key(&key) {
                        if forget_history { st.modified.remove(&key); }
                        st.recent_dirty = true;
                    }
                }
                for path in changes.renamed { st.update_path_spelling(&path); }
                let mut notices = std::collections::HashMap::<String,Vec<String>>::new();
                for (path, is_new) in changes.added.into_iter().map(|p| (p, true))
                    .chain(changes.readable.into_iter().map(|p| (p, false))) {
                    let labels = discovery.claim(scope, &path);
                    if labels.is_empty() { continue; }
                    st.note_modified(&path, util::now_ms());
                    // F9 记录所有受支持文件；F6 的新文件提示只针对 Markdown。
                    if !is_new || !std::path::Path::new(&path).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("md")) { continue; }
                    if st.find_open(&path).is_some() { continue; }
                    let Some(target) = st.focus.iter().find(|l| labels.contains(l)).or(labels.first()).cloned() else { continue };
                    notices.entry(target).or_default().push(path);
                }
                let changed = st.recent_dirty;
                drop(st);
                if changed { c.touch(); }
                for (target, files) in notices { wm::emit_to(&notify_app, &target, "postil://new-files", files); }
            }, move |path| {
                let _guard = snapshots::lock(path);
                let encoding = observer.lock().file_state(path).and_then(|f| f.encoding.clone());
                let doc = docs::read_doc(path, encoding.as_deref()).ok()?;
                commands::record_follow(&observer, &doc, None, false, false)?;
                Some(doc.hash)
            }));
            ipc::serve(handle.clone(), key.clone());
            if let Err(e) = wm::startup(&handle, req.clone(), restarted_for_update) {
                log_err!("启动失败：{e}");
                return Err(e.into());
            }
            crash.ready();
            updates::schedule(handle);
            Ok(())
        })
        .build(app_context())
        .unwrap_or_else(|e| {
            platform::error_box("Postil", &format!("无法启动：{e}\n\n请确认已安装 Microsoft Edge WebView2 Runtime。"));
            std::process::exit(1);
        });
    // 互斥体要一直持有到进程结束
    let _lock = lock;
    app.run(move |_handle, ev| {
        if let RunEvent::Exit = ev {
            core_exit.save_now();
            on_exit.clean_exit();
        }
    });
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}
