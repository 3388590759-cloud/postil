//! CLI 使用独立的不可见渲染窗口，和桌面导出共用排版与打包代码。
use crate::{cli::ExportFormat, docs, docx, paths::Paths, platform};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
};
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize)]
struct Input {
    doc: docs::DocData,
    format: ExportFormat,
    output: String,
    math: String,
    workspace: Option<String>,
    custom_css: Option<String>,
    settings: serde_json::Value,
    language: &'static str,
}

#[tauri::command]
fn word_input(state: State<Mutex<Option<Input>>>) -> Option<Input> {
    state.lock().ok()?.take()
}

enum Completion {
    Word(Vec<docx::WordBlock>),
    Output(String),
}

type Report = Result<Completion, String>;

// 只给当前导出实际引用的项目图片授权。符号链接解析后的目标也必须位于项目内。
#[tauri::command]
fn word_images(
    app: tauri::AppHandle,
    root: State<PathBuf>,
    paths: Vec<PathBuf>,
) -> Result<(), String> {
    let canonical_root = root.canonicalize().map_err(|e| e.to_string())?;
    for path in paths {
        if !path.is_absolute() || !crate::wiki::is_image(&path) {
            continue;
        }
        let Ok(real) = path.canonicalize() else {
            continue;
        };
        if real.starts_with(&canonical_root) && crate::wiki::is_image(&real) && real.is_file() {
            app.asset_protocol_scope()
                .allow_file(real)
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
#[tauri::command]
fn word_done(
    app: tauri::AppHandle,
    state: State<mpsc::Sender<Report>>,
    blocks: Option<Vec<docx::WordBlock>>,
    output: Option<String>,
    error: Option<String>,
) {
    let report = match (error, blocks, output) {
        (None, Some(blocks), None) => Ok(Completion::Word(blocks)),
        (None, None, Some(path)) => Ok(Completion::Output(path)),
        (Some(error), _, _) => Err(error),
        _ => Err("导出窗口没有返回有效结果".into()),
    };
    let _ = state.send(report);
    app.exit(0);
}

#[tauri::command]
async fn render_plantuml(
    state: State<'_, serde_json::Value>,
    source: String,
    mode: String,
    target: String,
) -> Result<Vec<String>, String> {
    crate::plantuml::render(&state, source, mode, target).await
}

fn export(
    format: ExportFormat,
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
    let output = output.unwrap_or_else(|| crate::cli::path_string(&source.with_extension(format.extension())));
    crate::export::check_export_target(&path, Path::new(&output))?;
    let dir = source.parent().ok_or("文档目录无效")?.to_owned();
    let canonical_dir = dir.canonicalize().ok();
    let project_root = |path: &Path| {
        let root = path.canonicalize().ok()?;
        if root.parent().is_some() && canonical_dir.as_ref()?.starts_with(&root) {
            Some(root)
        } else {
            None
        }
    };
    // An explicit workspace is also the desktop's boundary for wiki lookup.
    let workspace = std::fs::read(paths.session_file()).ok()
        .and_then(|bytes| serde_json::from_slice::<crate::model::Session>(&bytes).ok())
        .and_then(|session| {
            session.windows.into_iter()
                .filter_map(|window| project_root(Path::new(window.workspace.as_deref()?)))
                .max_by_key(|p| p.components().count())
        })
        .or_else(|| dir.ancestors().find(|p| p.join(".git").exists()).map(Path::to_owned))
        .or_else(|| project_root(&std::env::current_dir().ok()?));
    let project = workspace.clone().unwrap_or_else(|| dir.clone());
    let css_path = settings["appearance"]["customCss"].as_str().unwrap_or_default();
    let custom_css = if matches!(format, ExportFormat::Pdf | ExportFormat::Png)
        && crate::custom_css::valid_path(css_path)
    {
        match crate::custom_css::read(&paths.data_dir.join(css_path)) {
            Ok(css) => Some(css),
            Err(error) => {
                platform::print(&format!("警告：{error}\n"), true);
                None
            }
        }
    } else {
        None
    };
    let plantuml = settings["plantuml"].clone();
    let input = Input {
        doc,
        format,
        output: output.clone(),
        math: math.unwrap_or_else(|| word["wordMath"].as_str().unwrap_or("image").into()),
        workspace: workspace.as_deref().map(crate::cli::path_string),
        custom_css,
        language: crate::locale::resolve(&settings),
        settings,
    };
    let (tx, rx) = mpsc::channel::<Report>();
    let app = tauri::Builder::default()
        .manage(project)
        .manage(Mutex::new(Some(input)))
        .manage(tx)
        .manage(plantuml)
        .invoke_handler(tauri::generate_handler![
            word_input,
            word_images,
            word_done,
            render_plantuml,
            crate::commands::export_write_html,
            crate::commands::export_pdf,
            crate::commands::export_capture_begin,
            crate::commands::export_capture_end,
            crate::commands::export_capture_segments,
            crate::commands::export_capture_finish,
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
    match (format, rx.try_recv().map_err(|_| "导出超时或渲染窗口提前退出")??) {
        (ExportFormat::Docx, Completion::Word(blocks)) => {
            docx::write(&output, &path, template.as_deref(), formal, &blocks)?;
            Ok(output)
        }
        (ExportFormat::Pdf | ExportFormat::Html | ExportFormat::Png, Completion::Output(path)) => Ok(path),
        _ => Err("导出结果与请求格式不一致".into()),
    }
}

pub fn run(
    format: ExportFormat,
    path: String,
    template: Option<String>,
    output: Option<String>,
    math: Option<String>,
) -> i32 {
    match export(format, path, template, output, math) {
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
