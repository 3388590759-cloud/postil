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
const ICON_REL: &str = "assets/postil-icon.png";
const META_NAME: &str = ".meta.json";

const DOC_BYTES: &[u8] = include_bytes!("../assets/welcome/欢迎使用 Postil.md");
const COMMENTS_BYTES: &[u8] = include_bytes!("../assets/welcome/comments.json");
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

pub fn welcome_doc_path(paths: &Paths) -> PathBuf {
    welcome_dir(paths).join(DOC_NAME)
}

pub fn welcome_doc_string(paths: &Paths) -> String {
    path_string(&welcome_doc_path(paths))
}

fn meta_path(paths: &Paths) -> PathBuf {
    welcome_dir(paths).join(META_NAME)
}

fn read_meta(path: &Path) -> Meta {
    fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_meta(path: &Path, meta: &Meta) {
    if let Ok(b) = serde_json::to_vec_pretty(meta) {
        let _ = crate::util::write_atomic(path, &b);
    }
}

/// 物化内置欢迎文档到 `<data_dir>/welcome/`：
/// - `reset = false`：文件不存在时新建（连同图标和两条示例批注）；若用户未改动过且版本升级了内置内容，自动刷新；用户改过则绝不覆盖（PRD 原则 2）
/// - `reset = true`：恢复内置原文、图标与两条示例批注；若存在由 Postil 生成的审阅文件则一并清理，避免旧勾选立即把示例批注同步为已解决
pub fn ensure(paths: &Paths, reset: bool) -> Result<EnsureResult, String> {
    let dir = welcome_dir(paths);
    fs::create_dir_all(dir.join("assets")).map_err(|e| format!("无法创建欢迎文档目录：{e}"))?;

    let doc_path = welcome_doc_path(paths);
    let icon_path = dir.join(ICON_REL);
    let mp = meta_path(paths);
    let mut meta = read_meta(&mp);

    let builtin_doc_hash = crate::docs::hash_bytes(DOC_BYTES);
    let builtin_cmt_hash = crate::docs::hash_bytes(COMMENTS_BYTES);

    // 图标缺失或重置时补写
    if reset || !icon_path.is_file() {
        crate::util::write_atomic(&icon_path, ICON_BYTES).map_err(|e| format!("写入欢迎文档图标失败：{e}"))?;
    }

    let existed = doc_path.is_file();
    let disk_doc_hash = if existed { fs::read(&doc_path).ok().map(|b| crate::docs::hash_bytes(&b)) } else { None };
    let upgrade_doc = existed
        && !meta.doc_hash.is_empty()
        && disk_doc_hash.as_deref() == Some(meta.doc_hash.as_str())
        && meta.doc_hash != builtin_doc_hash;

    let mut wrote_doc = false;
    if reset || !existed || upgrade_doc {
        crate::util::write_atomic(&doc_path, DOC_BYTES).map_err(|e| format!("写入欢迎文档失败：{e}"))?;
        meta.doc_hash = builtin_doc_hash;
        wrote_doc = true;
    }

    // 批注写入走同一把 `.postil/.lock` 锁，避免与前端或外部工具并发冲突
    let mut wrote_comments = false;
    let fresh_doc = !existed;
    let cmt_path = crate::comments::sidecar_path(&doc_path).ok_or("无效的欢迎文档路径")?;
    let need_cmt_check = reset || fresh_doc || (!meta.comments_hash.is_empty() && meta.comments_hash != builtin_cmt_hash);
    if need_cmt_check {
        let _lock = crate::comments::lock(&doc_path)?;
        let cmt_exists = cmt_path.is_file();
        let disk_cmt_hash = if cmt_exists { fs::read(&cmt_path).ok().map(|b| crate::docs::hash_bytes(&b)) } else { None };
        let upgrade_cmt = cmt_exists
            && !meta.comments_hash.is_empty()
            && disk_cmt_hash.as_deref() == Some(meta.comments_hash.as_str())
            && meta.comments_hash != builtin_cmt_hash;
        if reset || (fresh_doc && !cmt_exists) || upgrade_cmt {
            crate::util::write_atomic(&cmt_path, COMMENTS_BYTES).map_err(|e| format!("写入示例批注失败：{e}"))?;
            meta.comments_hash = builtin_cmt_hash;
            wrote_comments = true;
        }
        // 重置时清掉本应用生成的审阅文件，防止下次打开时旧的 [x] 把刚恢复的示例批注同步为已解决
        if reset {
            if let Ok(info) = crate::review::info(&doc_path) {
                if info.exists && info.ours {
                    let _ = fs::remove_file(&info.path);
                }
            }
        }
    }

    if wrote_doc || wrote_comments {
        write_meta(&mp, &meta);
    }

    Ok(EnsureResult { path: path_string(&doc_path), wrote_doc, wrote_comments })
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
    fn ensure_preserves_user_edits_and_reset_restores() {
        let p = tmp_paths("ensure");
        let r1 = ensure(&p, false).unwrap();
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
        let r2 = ensure(&p, false).unwrap();
        assert!(!r2.wrote_doc && !r2.wrote_comments);
        assert_eq!(fs::read_to_string(&doc).unwrap(), "# 我的笔记\n");
        assert!(!cmt.exists());

        // 模拟旧审阅文件存在：重置时连同 Postil 审阅文件清理，批注与正文恢复
        let rev = crate::review::write(&doc, &Default::default(), false);
        let _ = rev;
        let rev_path = doc.with_file_name("欢迎使用 Postil.review.md");
        fs::write(&rev_path, "---\npostil-review: 1\nfile: 欢迎使用 Postil.md\n---\n\n- [x] **c_welcome_01** 演示\n").unwrap();

        let r3 = ensure(&p, true).unwrap();
        assert!(r3.wrote_doc && r3.wrote_comments);
        assert!(fs::read_to_string(&doc).unwrap().contains("# 欢迎使用 Postil"));
        assert!(!rev_path.exists(), "重置时应清除旧审阅文件");
        let snap2 = crate::comments::load(&doc).unwrap();
        assert_eq!(snap2.comments.len(), 2);

        let _ = fs::remove_dir_all(&p.data_dir);
    }

    #[test]
    fn upgrade_refreshes_untouched_welcome_doc() {
        let p = tmp_paths("upgrade");
        ensure(&p, false).unwrap();
        let doc = welcome_doc_path(&p);
        // 模拟上一版写入了旧内容，且用户没改动过
        let old = b"# old welcome\n";
        fs::write(&doc, old).unwrap();
        let old_hash = crate::docs::hash_bytes(old);
        write_meta(&meta_path(&p), &Meta { doc_hash: old_hash, comments_hash: crate::docs::hash_bytes(COMMENTS_BYTES) });
        let r = ensure(&p, false).unwrap();
        assert!(r.wrote_doc);
        assert!(fs::read_to_string(&doc).unwrap().contains("# 欢迎使用 Postil"));
        let _ = fs::remove_dir_all(&p.data_dir);
    }
}
