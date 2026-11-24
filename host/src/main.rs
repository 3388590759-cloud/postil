// 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assoc;
mod backup;
mod cli;
mod commands;
mod comments;
mod docs;
mod ipc;
mod model;
mod paths;
mod platform;
mod settings;
mod store;
mod util;
mod watch;
mod wm;

use std::sync::Arc;
use tauri::{Manager, RunEvent};

fn main() {
    let cwd = std::env::current_dir().unwrap_or_default();
    let cmd = match cli::parse(std::env::args_os().skip(1), &cwd) {
        Ok(c) => c,
        Err(e) => {
            platform::print(&format!("{e}\n\n{}", cli::HELP), true);
            std::process::exit(2);
        }
    };
    let req = match cmd {
        cli::Command::Help => return platform::print(cli::HELP, false),
        cli::Command::Version => return platform::print(&format!("Postil {}\n", commands::VERSION), false),
        cli::Command::Reserved(name, ver) => {
            platform::print(&format!("`postil {name}` 将在 {ver} 版本提供。\n"), true);
            std::process::exit(2);
        }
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
    run(paths, key, lock, req);
}

fn run(paths: paths::Paths, key: String, lock: ipc::Lock, req: cli::OpenRequest) {
    let core = store::Core::load(paths);
    core.start_saver();
    let core_exit = Arc::clone(&core);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::clone(&core))
        .invoke_handler(tauri::generate_handler![
            commands::init_window,
            commands::show_window,
            commands::report_window,
            commands::read_doc,
            commands::list_dir,
            commands::open_paths,
            commands::pick_and_open,
            commands::tab_drop,
            commands::push_closed,
            commands::reopen_closed,
            commands::new_window,
            commands::close_window,
            commands::set_dirty,
            commands::save_doc,
            commands::save_dialog,
            commands::backup_write,
            commands::backup_remove,
            commands::backup_find,
            commands::get_settings,
            commands::set_settings,
            commands::set_title,
            commands::recent_files,
            commands::open_external,
            commands::open_uri,
            commands::open_local,
            commands::reveal_path,
            commands::file_types,
            commands::encodings,
            commands::comments_load,
            commands::comments_apply,
            commands::comments_copy,
            commands::log_js,
            commands::debug_state,
        ])
        .on_window_event(wm::on_window_event)
        .setup(move |app| {
            let handle = app.handle().clone();
            let h2 = handle.clone();
            app.manage(watch::Watch::start(move |paths| {
                wm::broadcast(&h2, wm::EV_COMMENTS, serde_json::json!({ "paths": paths }), None);
            }));
            ipc::serve(handle.clone(), key.clone());
            if let Err(e) = wm::startup(&handle, req.clone()) {
                log_err!("启动失败：{e}");
                return Err(e.into());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            platform::error_box("Postil", &format!("无法启动：{e}\n\n请确认已安装 Microsoft Edge WebView2 Runtime。"));
            std::process::exit(1);
        });
    // 互斥体要一直持有到进程结束
    let _lock = lock;
    app.run(move |_handle, ev| {
        if let RunEvent::Exit = ev {
            core_exit.save_now();
        }
    });
}
