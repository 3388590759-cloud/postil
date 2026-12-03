//! 内置欢迎文档（PRD F13-01）：首次启动自动打开；随时可从帮助菜单再打开或重置。
//!
//! 将编译进可执行文件的 `欢迎使用 Postil.md`、演示图标 `assets/postil-icon.png` 和两条示例批注
//! `.postil/欢迎使用 Postil.md.comments.json` 物化到数据目录的 `welcome/` 下，让它与普通文档一样
//! 完整支持渲染、编辑、批注、复制提示词、审阅文件与导出，同时不污染用户工作目录。
use crate::cli::path_string;
use crate::paths::Paths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const DOC_NAME: &str = "欢迎使用 Postil.md";
const EN_DOC_NAME: &str = "Welcome to Postil.md";
const ICON_REL: &str = "assets/postil-icon.png";
const META_NAME: &str = ".meta.json";

const DOC_BYTES: &[u8] = include_bytes!("../assets/welcome/欢迎使用 Postil.md");
const COMMENTS_BYTES: &[u8] = include_bytes!("../assets/welcome/comments.json");
const EN_DOC_BYTES: &[u8] = include_bytes!("../assets/welcome/Welcome to Postil.md");
const EN_COMMENTS_BYTES: &[u8] = include_bytes!("../assets/welcome/comments.en.json");
const ICON_BYTES: &[u8] = include_bytes!("../icons/128x128@2x.png");

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    #[serde(default)]
    doc_hash: String,
    #[serde(default)]
    comments_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureResult {
    pub path: String,
    pub wrote_doc: bool,
    pub wrote_comments: bool,
}

pub fn welcome_dir(paths: &Paths) -> PathBuf {
    paths.welcome_dir()
}

fn path_for_language(paths: &Paths, language: &str) -> PathBuf {
    welcome_dir(paths).join(if language == crate::locale::EN { EN_DOC_NAME } else { DOC_NAME })
}

#[cfg(test)]
fn welcome_doc_path(paths: &Paths) -> PathBuf {
    path_for_language(paths, crate::locale::ZH)
}

pub fn welcome_doc_string(paths: &Paths, language: &str) -> String {
    path_string(&path_for_language(paths, language))
}

pub fn welcome_paths(paths: &Paths) -> [String; 2] {
    [welcome_doc_string(paths, crate::locale::ZH), welcome_doc_string(paths, crate::locale::EN)]
}

#[cfg(test)]
fn meta_path(paths: &Paths) -> PathBuf {
    welcome_dir(paths).join(META_NAME)
}

fn previous(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match crate::docs::read_retry(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取{}失败：{e}", path.display())),
    }
}

fn confirmed_review(doc: &Path, expected: Option<&str>) -> Result<Option<PathBuf>, String> {
    let info = crate::review::info(doc)?;
    if !info.exists { return Ok(None); }
    if info.ours && info.fingerprint.as_deref() != expected {
        return Err("审阅文件在确认期间有变化，请重新确认重置".into());
    }
    Ok(info.ours.then(|| PathBuf::from(info.path)))
}

struct Change<'a> {
    path: &'a Path,
    old: Option<&'a [u8]>,
    new: &'a [u8],
}

fn rollback(changes: &[Change<'_>], mut error: String) -> String {
    for c in changes.iter().rev() {
        let result = match c.old {
            Some(bytes) => crate::util::write_atomic(c.path, bytes),
            None => fs::remove_file(c.path),
        };
        if let Err(e) = result {
            error.push_str(&format!("。还原 {} 失败：{e}", c.path.display()));
            if let Some(bytes) = c.old {
                let copy = c.path.with_extension(format!("recovery-{}", crate::util::now_ms()));
                match crate::util::create_atomic(&copy, bytes) {
                    Ok(()) => error.push_str(&format!("，原件已保存在 {}", copy.display())),
                    Err(e) => error.push_str(&format!("，保存原件也失败：{e}")),
                }
            }
        }
    }
    error
}

/// 普通打开只升级仍为内置原件的资源。重置时在同一把批注锁内处理整组文件。
#[cfg(test)]
fn ensure(paths: &Paths, reset: bool, expected_review: Option<&str>) -> Result<EnsureResult, String> {
    ensure_for_language(paths, crate::locale::ZH, reset, expected_review)
}

pub fn ensure_for_language(paths: &Paths, language: &str, reset: bool, expected_review: Option<&str>) -> Result<EnsureResult, String> {
    let dir = welcome_dir(paths);
    let doc = path_for_language(paths, language);
    let icon = dir.join(ICON_REL);
    let (doc_bytes, comments_bytes, meta) = if language == crate::locale::EN {
        (EN_DOC_BYTES, EN_COMMENTS_BYTES, ".meta.en.json")
    } else {
        (DOC_BYTES, COMMENTS_BYTES, META_NAME)
    };
    let meta_path = dir.join(meta);
    let sidecar = crate::comments::sidecar_path(&doc).ok_or("无效的欢迎文档路径")?;
    let doc_hash = crate::docs::hash_bytes(doc_bytes);
    let comments_hash = crate::docs::hash_bytes(comments_bytes);
    let mut result = EnsureResult { path: path_string(&doc), wrote_doc: false, wrote_comments: false };
    if !reset && doc.is_file() && icon.is_file() {
        if let Some(meta) = previous(&meta_path)?.and_then(|b| serde_json::from_slice::<Meta>(&b).ok()) {
            if meta.doc_hash == doc_hash && meta.comments_hash == comments_hash { return Ok(result); }
        }
    }
    fs::create_dir_all(dir.join("assets")).map_err(|e| format!("无法创建欢迎文档目录：{e}"))?;
    let _lock = crate::comments::lock(&doc)?;
    if reset { confirmed_review(&doc, expected_review)?; }

    let old_doc = previous(&doc)?;
    let old_icon = previous(&icon)?;
    let old_meta = previous(&meta_path)?;
    let mut meta = old_meta.as_deref().and_then(|b| serde_json::from_slice::<Meta>(b).ok()).unwrap_or_default();
    let old_comments = previous(&sidecar)?;
    let untouched = |bytes: &Option<Vec<u8>>, hash: &str| bytes.as_ref().is_some_and(|b| crate::docs::hash_bytes(b) == hash);
    let partial = old_meta.is_none() && old_doc.as_deref() == Some(doc_bytes) && old_icon.as_deref() == Some(ICON_BYTES);
    let install_doc = reset || old_doc.is_none() || (meta.doc_hash != doc_hash && untouched(&old_doc, &meta.doc_hash));
    let install_comments = reset || ((old_doc.is_none() || partial) && old_comments.is_none())
        || (meta.comments_hash != comments_hash && untouched(&old_comments, &meta.comments_hash));
    let mut changes = Vec::new();
    if (reset || old_icon.is_none()) && old_icon.as_deref() != Some(ICON_BYTES) {
        changes.push(Change { path: &icon, old: old_icon.as_deref(), new: ICON_BYTES });
    }
    if install_doc || partial {
        meta.doc_hash = doc_hash;
        if old_doc.as_deref() != Some(doc_bytes) {
            changes.push(Change { path: &doc, old: old_doc.as_deref(), new: doc_bytes });
            result.wrote_doc = true;
        }
    }
    if install_comments {
        meta.comments_hash = comments_hash;
        if old_comments.as_deref() != Some(comments_bytes) {
            changes.push(Change { path: &sidecar, old: old_comments.as_deref(), new: comments_bytes });
            result.wrote_comments = true;
        }
    }
    let metadata = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
    if (install_doc || install_comments) && old_meta.as_deref() != Some(metadata.as_slice()) {
        changes.push(Change { path: &meta_path, old: old_meta.as_deref(), new: &metadata });
    }
    for (index, c) in changes.iter().enumerate() {
        if let Err(e) = crate::util::write_atomic(c.path, c.new) {
            return Err(rollback(&changes[..index], format!("写入 {} 失败：{e}", c.path.display())));
        }
    }
    if reset {
        let _ = crate::inline::set_file_pref(paths, &doc, Some(crate::inline::StorageMode::Sidecar), Some(false));
        let _ = crate::inline::dismiss_history(paths, &doc, None);
        let remove = confirmed_review(&doc, expected_review).and_then(|review| {
            if let Some(path) = review {
                if let Err(e) = fs::remove_file(&path) {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        return Err(format!("无法删除 {}：{e}。请关闭占用文件的程序后重试", path.display()));
                    }
                }
            }
            Ok(())
        });
        if let Err(e) = remove { return Err(rollback(&changes, e)); }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_paths(tag: &str) -> Paths {
        let d = std::env::temp_dir().join(format!("postil-welcome-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        Paths { data_dir: d, portable: false }
    }

    #[test]
    fn builtin_welcome_doc_and_comments_are_valid() {
        let md = std::str::from_utf8(DOC_BYTES).expect("UTF-8");
        assert!(md.contains("# 欢迎使用 Postil"));
        assert!(md.contains("data-welcome-act=\"setup-ai\""));
        assert!(md.contains("data-welcome-act=\"set-default\""));
        assert!(md.contains("```mermaid"));
        assert!(md.contains("assets/postil-icon.png"));
        // 两条示例批注必须合法且 quote 在正文中精确存在
        let v: serde_json::Value = serde_json::from_slice(COMMENTS_BYTES).expect("valid JSON");
        let list = v["comments"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["kind"], "comment");
        assert_eq!(list[1]["kind"], "suggestion");
        assert!(list[1]["suggestion"]["replace"].as_str().is_some_and(|s| !s.is_empty()));
        for c in list {
            let q = c["anchor"]["quote"].as_str().unwrap();
            let line = c["anchor"]["line"].as_u64().unwrap() as usize;
            let src_line = md.lines().nth(line - 1).expect("行号有效");
            assert!(src_line.contains(q), "第 {line} 行不包含原文「{q}」：{src_line}");
        }
    }

    #[test]
    fn english_welcome_keeps_an_independent_document_and_two_anchors() {
        let paths = tmp_paths("english");
        let zh = ensure(&paths, false, None).unwrap();
        let en = ensure_for_language(&paths, crate::locale::EN, false, None).unwrap();
        assert_ne!(en.path, zh.path);
        let en_path = Path::new(&en.path);
        let text = fs::read_to_string(en_path).unwrap();
        assert!(text.contains("# Welcome to Postil"));
        let sidecar = crate::comments::sidecar_path(en_path).unwrap();
        let document: serde_json::Value = serde_json::from_slice(&fs::read(sidecar).unwrap()).unwrap();
        assert_eq!(document["file"], EN_DOC_NAME);
        let comments = document["comments"].as_array().unwrap();
        assert_eq!(comments.len(), 2);
        for comment in comments {
            let anchor = &comment["anchor"];
            let line = anchor["line"].as_u64().unwrap() as usize;
            assert!(text.lines().nth(line - 1).unwrap().contains(anchor["quote"].as_str().unwrap()));
        }
    }

    #[test]
    fn ensure_preserves_user_edits_and_reset_restores() {
        let p = tmp_paths("ensure");
        let r1 = ensure(&p, false, None).unwrap();
        assert!(r1.wrote_doc && r1.wrote_comments);
        let doc = welcome_doc_path(&p);
        assert!(doc.is_file());
        assert!(welcome_dir(&p).join(ICON_REL).is_file());
        let snap = crate::comments::load(&doc).unwrap();
        assert_eq!(snap.comments.len(), 2);

        // 用户编辑了欢迎文档、删掉了批注：再次常规打开绝不覆盖用户改动
        fs::write(&doc, "# 我的笔记\n").unwrap();
        let cmt = crate::comments::sidecar_path(&doc).unwrap();
        fs::remove_file(&cmt).unwrap();
        let r2 = ensure(&p, false, None).unwrap();
        assert!(!r2.wrote_doc && !r2.wrote_comments);
        assert_eq!(fs::read_to_string(&doc).unwrap(), "# 我的笔记\n");
        assert!(!cmt.exists());

        // 模拟旧审阅文件存在：重置时连同 Postil 审阅文件清理，批注与正文恢复
        let rev = crate::review::write(&doc, &Default::default(), false);
        let _ = rev;
        let rev_path = doc.with_file_name("欢迎使用 Postil.review.md");
        fs::write(&rev_path, "---\npostil-review: 1\nfile: 欢迎使用 Postil.md\n---\n\n- [x] **c_welcome_01** 演示\n").unwrap();

        let r3 = ensure(&p, true, crate::review::info(&doc).unwrap().fingerprint.as_deref()).unwrap();
        assert!(r3.wrote_doc && r3.wrote_comments);
        assert!(fs::read_to_string(&doc).unwrap().contains("# 欢迎使用 Postil"));
        assert!(!rev_path.exists(), "重置时应清除旧审阅文件");
        let snap2 = crate::comments::load(&doc).unwrap();
        assert_eq!(snap2.comments.len(), 2);

        let _ = fs::remove_dir_all(&p.data_dir);
    }

    #[test]
    fn unfinished_install_is_repaired_but_deliberately_removed_comments_stay_removed() {
        let p = tmp_paths("partial");
        let doc = welcome_doc_path(&p);
        let icon = welcome_dir(&p).join(ICON_REL);
        let sidecar = crate::comments::sidecar_path(&doc).unwrap();
        fs::create_dir_all(icon.parent().unwrap()).unwrap();
        fs::write(doc, DOC_BYTES).unwrap();
        fs::write(icon, ICON_BYTES).unwrap();
        assert!(ensure(&p, false, None).unwrap().wrote_comments);
        assert_eq!(fs::read(&sidecar).unwrap(), COMMENTS_BYTES);
        fs::remove_file(&sidecar).unwrap();
        assert!(!ensure(&p, false, None).unwrap().wrote_comments);
        assert!(!sidecar.exists());
    }

    #[cfg(windows)]
    #[test]
    fn rolls_back_document_when_writing_comments_fails() {
        let p = tmp_paths("rollback");
        ensure(&p, false, None).unwrap();
        let doc = welcome_doc_path(&p);
        let sidecar = crate::comments::sidecar_path(&doc).unwrap();
        fs::write(&doc, b"# before").unwrap();
        fs::write(&sidecar, b"custom").unwrap();
        let original = fs::metadata(&sidecar).unwrap().permissions();
        let mut ro = original.clone();
        ro.set_readonly(true);
        fs::set_permissions(&sidecar, ro).unwrap();
        let result = ensure(&p, true, None);
        fs::set_permissions(&sidecar, original).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(doc).unwrap(), b"# before");
        assert_eq!(fs::read(sidecar).unwrap(), b"custom");
    }

    #[test]
    fn upgrade_refreshes_untouched_welcome_doc() {
        let p = tmp_paths("upgrade");
        ensure(&p, false, None).unwrap();
        let doc = welcome_doc_path(&p);
        // 模拟上一版写入了旧内容，且用户没改动过
        let old = b"# old welcome\n";
        fs::write(&doc, old).unwrap();
        let old_hash = crate::docs::hash_bytes(old);
        fs::write(meta_path(&p), serde_json::to_vec(&Meta { doc_hash: old_hash, comments_hash: crate::docs::hash_bytes(COMMENTS_BYTES) }).unwrap()).unwrap();
        let r = ensure(&p, false, None).unwrap();
        assert!(r.wrote_doc);
        assert!(fs::read_to_string(&doc).unwrap().contains("# 欢迎使用 Postil"));
        let _ = fs::remove_dir_all(&p.data_dir);
    }
}
