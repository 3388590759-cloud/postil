//! CLI 使用独立的不可见渲染窗口，和桌面导出共用排版与打包代码。
use crate::{docs, docx, paths::Paths, platform};
use serde::Serialize;
use std::{
    path::Path,
    sync::{mpsc, Mutex},
};
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize)]
struct Input {
    doc: docs::DocData,
    math: String,
    plantuml: serde_json::Value,
}

#[tauri::command]
fn word_input(state: State<Mutex<Option<Input>>>) -> Option<Input> {
    state.lock().ok()?.take()
}

type Report = Result<Vec<docx::WordBlock>, String>;
#[tauri::command]
fn word_done(
    app: tauri::AppHandle,
    state: State<mpsc::Sender<Report>>,
    blocks: Option<Vec<docx::WordBlock>>,
    error: Option<String>,
) {
    let _ = state.send(blocks.ok_or_else(|| error.unwrap_or_else(|| "Word 渲染失败".into())));
    app.exit(0);
}

#[tauri::command]
async fn render_plantuml(
    state: State<'_, serde_json::Value>,
    source: String,
    mode: String,
    target: String,
) -> Result<String, String> {
    crate::plantuml::render(&state, source, mode, target).await
}

fn export(
    path: String,
    template: Option<String>,
    output: Option<String>,
    math: Option<String>,
) -> Result<String, String> {
    let source = Path::new(&path);
    if !docs::is_supported(source) {
        return Err("请选择支持的文档".into());
    }
    let doc = docs::read_doc(&path, None)?;
    let paths = Paths::resolve();
    let (settings, _) = crate::settings::load_strict(&paths.settings_file())?;
    let word = &settings["export"];
    let template = template.or_else(|| {
        (word["wordStyle"] == "custom")
            .then(|| word["wordTemplate"].as_str().unwrap_or("").to_owned())
    });
    let formal = word["wordStyle"] == "formal";
    let output = output.unwrap_or_else(|| crate::cli::path_string(&source.with_extension("docx")));
    let dir = source.parent().ok_or("文档目录无效")?.to_owned();
    let plantuml = settings["plantuml"].clone();
    let input = Input {
        doc,
        math: math.unwrap_or_else(|| word["wordMath"].as_str().unwrap_or("image").into()),
        plantuml: plantuml.clone(),
    };
    let (tx, rx) = mpsc::channel::<Report>();
    let app = tauri::Builder::default()
        .manage(Mutex::new(Some(input)))
        .manage(tx)
        .manage(plantuml)
        .invoke_handler(tauri::generate_handler![
            word_input,
            word_done,
            render_plantuml,
            crate::wiki::wiki_lookup,
            crate::wiki::wiki_resolve,
            crate::wiki::wiki_read
        ])
        .setup(move |app| {
            app.asset_protocol_scope().allow_directory(&dir, true)?;
            WebviewWindowBuilder::new(app, "word-export", WebviewUrl::App("word.html".into()))
                .visible(false)
                .focused(false)
                .skip_taskbar(true)
                .incognito(true)
                .inner_size(960.0, 900.0)
                .data_directory(paths.data_dir.join("word-webview"))
                .build()?;
            Ok(())
        })
        .build(crate::app_context())
        .map_err(|e| e.to_string())?;
    let handle = app.handle().clone();
    let (finished, wait) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        if matches!(
            wait.recv_timeout(std::time::Duration::from_secs(180)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ) {
            handle.exit(2);
        }
    });
    app.run_return(|_, _| {});
    let _ = finished.send(());
    let blocks = rx.try_recv().map_err(|_| "Word 渲染超时或窗口提前退出")??;
    docx::write(&output, &path, template.as_deref(), formal, &blocks)?;
    Ok(output)
}

pub fn run(
    path: String,
    template: Option<String>,
    output: Option<String>,
    math: Option<String>,
) -> i32 {
    match export(path, template, output, math) {
        Ok(path) => {
            platform::print(&format!("{path}\n"), false);
            0
        }
        Err(e) => {
            platform::print(&format!("导出失败：{e}\n"), true);
            2
        }
    }
}
