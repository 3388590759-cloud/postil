//! F12-07：只读取用户在外观设置中指定的一个 CSS 文件。按内容检查，兼容覆盖、原子替换和删除后重建。
use crate::{cli::path_string, wm};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Runtime, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const MAX_BYTES: u64 = 1024 * 1024;
const CHANGE_EVENT: &str = "postil://custom-css";

pub(crate) fn valid_path(raw: &str) -> bool {
    let path = Path::new(raw);
    if raw.chars().any(char::is_control) || !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("css")) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if path.has_root() && !path.is_absolute() {
            return false;
        }
        for part in path.components() {
            match part {
                Component::Prefix(p) if !path.is_absolute() || !matches!(
                    p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(..) | Prefix::VerbatimUNC(..)
                ) => return false,
                Component::Normal(name) if name.to_string_lossy().contains(':') => return false,
                _ => {}
            }
        }
    }
    true
}

fn selected<R: Runtime>(app: &AppHandle<R>) -> Option<(String, PathBuf)> {
    let core = wm::core(app);
    let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner());
    let raw = settings.pointer("/appearance/customCss")?.as_str()?;
    valid_path(raw).then(|| (raw.to_string(), core.paths.data_dir.join(raw)))
}

pub(crate) fn read(path: &Path) -> Result<String, String> {
    let err = |e: io::Error| match e.kind() {
        io::ErrorKind::NotFound => "找不到自定义 CSS 文件".into(),
        _ => format!("无法读取自定义 CSS：{e}"),
    };
    let meta = fs::metadata(path).map_err(err)?;
    if !meta.is_file() { return Err("自定义 CSS 必须是普通文件".into()); }
    let too_large = || "自定义 CSS 文件超过 1 MB".to_string();
    if meta.len() > MAX_BYTES { return Err(too_large()); }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path).map_err(err)?.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(err)?;
    if bytes.len() as u64 > MAX_BYTES { return Err(too_large()); }
    let css = String::from_utf8(bytes).map_err(|_| "自定义 CSS 必须使用 UTF-8 编码".to_string())?;
    Ok(css.trim_start_matches('\u{feff}').to_string())
}

pub(crate) fn start<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        let mut previous = None;
        loop {
            let current = selected(&app).map(|(_, path)| {
                let result = read(&path);
                (path, result)
            });
            if current != previous {
                previous = current;
                wm::broadcast(&app, CHANGE_EVENT, (), None);
            }
            std::thread::sleep(Duration::from_millis(450));
        }
    });
}

#[tauri::command]
pub async fn read_custom_css<R: Runtime>(app: AppHandle<R>, expected: String) -> Result<Option<String>, String> {
    let Some((raw, path)) = selected(&app) else { return Ok(None); };
    if raw != expected { return Ok(None); }
    tauri::async_runtime::spawn_blocking(move || read(&path).map(Some)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_custom_css<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<Option<String>, String> {
    let picked = app.dialog().file().set_parent(&window).set_title(crate::locale::text(crate::locale::for_app(&app), "pickCss"))
        .add_filter("CSS", &["css"]).blocking_pick_file();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None); };
    let path = path_string(&path);
    if !valid_path(&path) { return Err("请选择 .css 文件".into()); }
    Ok(Some(path))
}
