//! 工作区工具只读扫描。避免打开标签、同步审阅文件或推进跟随快照。
use crate::{cli::path_string, comments, docs, inline, tree, wm::core};
use serde_json::Value;
use std::{fs, path::{Path, PathBuf}};
use tauri::{AppHandle, Runtime};

fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let real = path.canonicalize().map_err(|e| format!("{} · {e}", path.display()))?;
    let rel = real.strip_prefix(root).map_err(|_| path_string(path))?;
    if !real.is_file() || rel.iter().any(|s| tree::skip_name(&s.to_string_lossy())) {
        return Err(path_string(path));
    }
    Ok(real)
}

#[tauri::command]
pub async fn workspace_files(root: PathBuf) -> Result<(Vec<String>, Vec<String>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        let mut files = Vec::new();
        let mut errors = Vec::new();
        let walk = ignore::WalkBuilder::new(&root).standard_filters(false).hidden(true)
            .filter_entry(|e| e.depth() == 0 || !tree::skip_name(&e.file_name().to_string_lossy())).build();
        for entry in walk {
            let entry = match entry {
                Ok(e) => e,
                Err(e) => { errors.push(e.to_string()); continue; }
            };
            if entry.file_type().is_some_and(|t| t.is_file()) {
                files.push(path_string(entry.path()));
            }
        }
        files.sort();
        Ok((files, errors))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn workspace_document<R: Runtime>(
    app: AppHandle<R>, root: Option<PathBuf>, path: String, encoding: Option<String>, with_comments: bool,
) -> Result<(docs::DocData, Vec<Value>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = Path::new(&path);
        if let Some(root) = root {
            inside(&root.canonicalize().map_err(|e| e.to_string())?, file)?;
        }
        let c = core(&app);
        let paths = &c.paths;
        let encoding = encoding.or_else(|| inline::get_file_pref(paths, file).and_then(|p| p.encoding));
        let doc = docs::read_doc(&path, encoding.as_deref())?;
        let mut list = Vec::new();
        if with_comments {
            let mode = crate::settings::comment_storage(&c.settings.lock().unwrap_or_else(|e| e.into_inner()));
            list = if inline::resolve_storage(paths, file, mode).mode == inline::StorageMode::Inline {
                inline::parse(&doc.text).into_iter().map(|p| Value::Object(p.comment)).collect()
            } else {
                comments::load_sidecar(file)?.comments
            };
        }
        Ok((doc, list))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_conflicts(target: PathBuf, protected: Vec<String>) -> Result<(bool, Vec<String>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conflicts = protected.into_iter().filter(|p| crate::export::check_export_target(p, &target).is_err()).collect();
        (target.exists(), conflicts)
    }).await.map_err(|e| e.to_string())
}

// UI 已逐一列出附件；在同一父目录暂存，全部复制成功后再发布。目标路径由后端生成。
fn package(root: &Path, folder: &Path, html: &str, files: &[String]) -> Result<(), String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    if folder.exists() || !folder.is_absolute() { return Err(path_string(folder)); }
    let dir = tempfile::tempdir_in(folder.parent().ok_or("Invalid folder")?).map_err(|e| e.to_string())?;
    let out = dir.path().join("files");
    if !files.is_empty() { fs::create_dir(&out).map_err(|e| e.to_string())?; }
    for (i, path) in files.iter().enumerate() {
        let source = Path::new(path);
        let src = inside(&root, source)?;
        let file = source.file_name().and_then(|s| s.to_str()).ok_or("Invalid filename")?;
        if file.contains([':', '\\', '/']) { return Err(file.into()); }
        let dst = out.join(format!("{}-{file}", i + 1));
        fs::copy(src, dst).map_err(|e| format!("{file} · {e}"))?;
    }
    fs::write(dir.path().join("index.html"), html).map_err(|e| e.to_string())?;
    if folder.exists() { return Err(path_string(folder)); }
    fs::rename(dir.path(), folder).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn export_package(root: PathBuf, folder: PathBuf, html: String, files: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || package(&root, &folder, &html, &files))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_is_portable_and_never_overwrites_or_escapes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("source");
        fs::create_dir(&root).unwrap();
        let folder = tmp.path().join("output");
        let file = root.join("主 #1.txt");
        fs::write(&file, "abc").unwrap();
        let external = tmp.path().join("external");
        fs::write(&external, "private").unwrap();
        assert!(package(&root, &folder, "", &[path_string(&file), path_string(&external)]).is_err());
        assert!(!folder.exists());
        package(&root, &folder, "html", &[path_string(&file)]).unwrap();
        assert!(package(&root, &folder, "changed", &[]).is_err());
        let moved = tmp.path().join("moved");
        fs::rename(folder, &moved).unwrap();
        assert_eq!(fs::read_to_string(moved.join("index.html")).unwrap(), "html");
        assert_eq!(fs::read_to_string(moved.join("files/1-主 #1.txt")).unwrap(), "abc");
    }
}
