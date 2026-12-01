//! F2-08：批量解析工作区双链。优先文档相对路径、工作区根路径，其余短名称共用一次目录遍历。
use crate::{cli::path_string, docs, tree};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

pub(crate) fn is_image(path: &Path) -> bool {
    matches!(path.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "svg" | "webp" | "bmp" | "avif" | "ico")
}

fn note(path: &Path) -> bool {
    docs::is_supported(path) && docs::kind_of(path).0 == "markdown"
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum Target {
    File { path: String, image: bool, revision: Option<String> },
    Error { error: String },
}

fn found(path: &Path, root: &Path) -> Option<Target> {
    let real = path.canonicalize().ok()?;
    if !real.starts_with(root) || !(note(&real) || is_image(&real)) { return None; }
    let meta = real.metadata().ok()?;
    if !meta.is_file() { return None; }
    let path = path_string(&real);
    let path = path.strip_prefix(r"\\?\UNC\").map(|s| format!(r"\\{s}")).unwrap_or(path);
    let image = is_image(&real);
    let revision = image.then(|| {
        let time = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
        format!("{}-{}", meta.len(), time.map(|v| v.as_nanos()).unwrap_or(0))
    });
    Some(Target::File { path, image, revision })
}

fn relative(name: &str) -> Option<PathBuf> {
    if name.trim().is_empty() || name.starts_with(['/', '\\']) || name.contains([':', '\0', '*', '?', '<', '>', '"', '|']) {
        return None;
    }
    let path = PathBuf::from(name.replace('\\', "/"));
    if path.components().any(|c| match c {
        Component::Normal(s) => tree::skip_name(&s.to_string_lossy()),
        Component::CurDir | Component::ParentDir => false,
        _ => true,
    }) { return None; }
    if note(&path) || is_image(&path) { Some(path) } else { Some(PathBuf::from(format!("{}.md", path.display()))) }
}

type Directories = HashMap<PathBuf, Option<std::time::SystemTime>>;

fn directory_time(path: &Path) -> Option<std::time::SystemTime> {
    fs::metadata(path).ok().filter(|m| m.is_dir())?.modified().ok()
}

// 路径尚不存在时，最近的现存祖先会在下一级目录创建时变化。
fn track_parent(path: &Path, root: &Path, dirs: &mut Option<&mut Directories>) {
    let Some(dirs) = dirs.as_deref_mut() else { return };
    for ancestor in path.ancestors() {
        if dirs.contains_key(ancestor) { break; }
        if let Ok(real) = ancestor.canonicalize() {
            if !real.starts_with(root) { break; }
            dirs.entry(real.clone()).or_insert_with(|| directory_time(&real));
            if real == root { break; }
        }
    }
}

pub(crate) fn resolve(root: &Path, source: &Path, names: Vec<String>, search: bool) -> Result<HashMap<String, Target>, String> {
    lookup(root, source, names, search, None)
}

fn lookup(root: &Path, source: &Path, names: Vec<String>, search: bool, mut dirs_read: Option<&mut Directories>) -> Result<HashMap<String, Target>, String> {
    let root = root.canonicalize().map_err(|_| "工作区文件夹不存在")?;
    let dir = source.parent().and_then(|p| p.canonicalize().ok()).filter(|p| p.starts_with(&root));
    let mut result = HashMap::new();
    let mut missing: HashMap<String, Vec<(String, PathBuf)>> = HashMap::new();
    for name in names.into_iter().collect::<HashSet<_>>() {
        let Some(rel) = relative(&name) else {
            result.insert(name, Target::Error { error: "双链需要工作区内的相对路径".into() });
            continue;
        };
        let mut direct_at = |base: &Path| {
            let candidate = base.join(&rel);
            if let Some(parent) = candidate.parent() { track_parent(parent, &root, &mut dirs_read); }
            found(&candidate, &root)
        };
        let direct = dir.as_deref().and_then(&mut direct_at).or_else(|| direct_at(&root));
        if let Some(target) = direct {
            result.insert(name, target);
        } else if search && rel.components().all(|c| matches!(c, Component::Normal(_))) {
            if let Some(file) = rel.file_name() {
                missing.entry(file.to_string_lossy().to_lowercase()).or_default().push((name, rel));
            }
        } else {
            result.insert(name, Target::Error { error: "找不到工作区内的文件".into() });
        }
    }
    if missing.is_empty() { return Ok(result); }
    let mut dirs = vec![root.clone()];
    while let Some(dir) = dirs.pop() {
        if let Some(stamps) = dirs_read.as_deref_mut() {
            stamps.entry(dir.clone()).or_insert_with(|| directory_time(&dir));
        }
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if tree::skip_name(&name) { continue; }
            let Some((meta, link)) = tree::entry_meta(&entry) else { continue };
            let path = entry.path();
            if meta.is_dir() {
                if !link { dirs.push(path); }
                continue;
            }
            if let Some(refs) = missing.get(&name.to_lowercase()) {
                let suffix = path.strip_prefix(&root).unwrap_or(&path).to_string_lossy().replace('\\', "/").to_lowercase();
                for (key, rel) in refs {
                    let wanted = rel.to_string_lossy().replace('\\', "/").to_lowercase();
                    if suffix != wanted && !suffix.ends_with(&format!("/{wanted}")) { continue; }
                    if let Some(target) = found(&path, &root) {
                        result.entry(key.clone()).and_modify(|hit| *hit = Target::Error {
                            error: "存在多个同名文件，请写出文件夹路径".into(),
                        }).or_insert(target);
                    }
                }
            }
        }
    }
    for (key, _) in missing.into_values().flatten() {
        result.entry(key).or_insert_with(|| Target::Error { error: "找不到工作区内的文件".into() });
    }
    Ok(result)
}

#[derive(serde::Serialize)]
pub struct Lookup { targets: HashMap<String, Target>, directories: Directories }

#[tauri::command]
pub async fn wiki_lookup(root: String, source: String, names: Vec<String>, search: bool) -> Result<Lookup, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut directories = Directories::new();
        let targets = lookup(Path::new(&root), Path::new(&source), names, search, Some(&mut directories))?;
        Ok(Lookup { targets, directories })
    }).await.map_err(|e| e.to_string())?
}

// 一轮只核对一次各目录的元数据，目录项变动后前端才重做受影响的名称查找。
#[tauri::command]
pub async fn wiki_changed_dirs(root: String, known: Directories) -> Result<Vec<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&root).canonicalize().map_err(|_| "工作区文件夹不存在")?;
        Ok(known.into_iter().filter_map(|(path, stamp)| {
            (path.starts_with(&root) && !path.components().any(|p| p == Component::ParentDir)
                && directory_time(&path) != stamp).then_some(path)
        }).collect())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wiki_resolve(root: String, source: String, names: Vec<String>, search: bool) -> Result<HashMap<String, Target>, String> {
    tauri::async_runtime::spawn_blocking(move || resolve(Path::new(&root), Path::new(&source), names, search))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wiki_read(root: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&root).canonicalize().map_err(|_| "工作区文件夹不存在")?;
        let path = Path::new(&path).canonicalize().map_err(|_| "嵌入文件不存在")?;
        if !path.starts_with(root) || !note(&path) { return Err("只可嵌入工作区内的 Markdown 文档".into()); }
        // 与阅读器 5 MB 提示门槛一致，不能由另一份文档自动触发超大文档渲染。
        const LIMIT: u64 = 5 * 1024 * 1024;
        let mut bytes = Vec::new();
        fs::File::open(path).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > LIMIT { return Err("嵌入文档超过 5 MB，请直接打开阅读".into()); }
        Ok(docs::decode(&bytes, None).text)
    }).await.map_err(|e| e.to_string())?
}
