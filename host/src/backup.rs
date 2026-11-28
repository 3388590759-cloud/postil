//! 未保存内容的备份（F3-05 崩溃恢复）
//!
//! 有未保存修改的标签每 10 秒把当前内容写进数据目录的 `backups/<标签 id>.json`；保存、放弃修改、关闭标签时删掉。
//! 正常退出前所有修改都已保存或放弃（关窗时会询问），所以启动时还留着的备份就是异常退出留下的：
//! 恢复的标签按 id 找回自己的备份，提示用户恢复；会话里已经没有对应标签的备份，启动时为它重新打开文件。
use crate::util::{now_ms, path_key, write_atomic};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    /// 标签 id
    pub id: String,
    pub path: String,
    /// 编辑器里的全文（换行统一为 \n）
    pub text: String,
    /// 用户转换过、还没保存的换行符（CRLF / LF）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eol: Option<String>,
    /// 这些修改所基于的磁盘版本的指纹（docs::hash_bytes）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// 编辑器相对 base 版本的改动（CodeMirror ChangeSet 的 JSON）：文件没变时按它重放，没改过的地方连同换行符原样保留。
    /// 由页面定义，这里原样存取
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<serde_json::Value>,
    /// 源文件的编码、BOM、换行符，以及按原换行符还原的全文（与 text 相同时省略）：源文件被删除后按它重建。
    /// 由页面定义，这里原样存取
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<serde_json::Value>,
    #[serde(default)]
    pub at: u64,
}

/// 标签 id 只允许字母、数字、- 和 _，用作文件名
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn file_of(dir: &Path, id: &str) -> Option<PathBuf> {
    valid_id(id).then(|| dir.join(format!("{id}.json")))
}

pub fn write(dir: &Path, b: &Backup) -> Result<(), String> {
    let f = file_of(dir, &b.id).ok_or("无效的标签 id")?;
    let mut b = b.clone();
    b.at = now_ms();
    let j = serde_json::to_vec(&b).map_err(|e| e.to_string())?;
    write_atomic(&f, &j).map_err(|e| format!("写备份失败：{e}"))
}

pub fn relocate(dir: &Path, id: &str, path: &str) -> Result<(), String> {
    let f = file_of(dir, id).ok_or("无效的备份 id")?;
    let bytes = fs::read(&f).map_err(|e| e.to_string())?;
    let mut value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    value["path"] = serde_json::Value::String(path.to_owned());
    write_atomic(&f, &serde_json::to_vec(&value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let f = file_of(dir, id).ok_or("无效的备份 id")?;
    match fs::remove_file(&f) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清除草稿 {} 失败：{e}", f.display())),
    }
}

pub fn read(dir: &Path, id: &str) -> Option<Backup> {
    let f = file_of(dir, id)?;
    let bytes = fs::read(f).ok()?;
    serde_json::from_slice::<Backup>(&bytes).ok().filter(|b| b.id == id)
}

/// 所有备份，最近的在前；读不出来的文件跳过
pub fn list(dir: &Path) -> Vec<Backup> {
    let mut out: Vec<Backup> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    let id = name.strip_suffix(".json")?;
                    read(dir, id)
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.at.cmp(&a.at));
    out
}

/// 给一个标签找它可以恢复的备份：
/// 1. `from`：标签从别的窗口拖过来时，原标签留下的备份（随标签转移的未保存内容）；
/// 2. 自己 id 的备份（会话恢复的标签）；
/// 3. 同一文件、但没有任何活着的标签认领的备份（异常退出前会话还没来得及记下的标签）
pub fn find(dir: &Path, id: &str, path: &str, from: Option<&str>, live: &[String]) -> Option<Backup> {
    let key = path_key(path);
    let same = |b: &Backup| path_key(&b.path) == key;
    if let Some(b) = from.and_then(|f| read(dir, f)).filter(same) {
        return Some(b);
    }
    if let Some(b) = read(dir, id).filter(same) {
        return Some(b);
    }
    list(dir).into_iter().find(|b| same(b) && b.id != id && !live.contains(&b.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bk(id: &str, path: &str, text: &str) -> Backup {
        Backup { id: id.into(), path: path.into(), text: text.into(), eol: None, base: Some("3-x".into()), changes: None, file: None, at: 0 }
    }

    #[test]
    fn extra_fields_round_trip() {
        let d = std::env::temp_dir().join(format!("postil-backup-extra-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let mut b = bk("t1", r"C:\docs\a.md", "甲\n乙");
        b.changes = Some(serde_json::json!([[0, "甲"], 2]));
        b.file = Some(serde_json::json!({ "encoding": "UTF-16 LE", "bom": true, "eol": "Mixed", "raw": "甲\r\n乙" }));
        write(&d, &b).unwrap();
        let r = read(&d, "t1").unwrap();
        assert_eq!((r.changes, r.file), (b.changes, b.file));
        // V0.3.0 写的备份没有这两个字段
        fs::write(d.join("t2.json"), r#"{"id":"t2","path":"C:\\a.md","text":"x","at":1}"#).unwrap();
        let old = read(&d, "t2").unwrap();
        assert!(old.changes.is_none() && old.file.is_none());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn write_find_remove() {
        let d = std::env::temp_dir().join(format!("postil-backup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        write(&d, &bk("t1", r"C:\docs\a.md", "甲")).unwrap();
        write(&d, &bk("t2", r"C:\docs\b.md", "乙")).unwrap();
        assert!(write(&d, &bk("../evil", r"C:\x.md", "x")).is_err());
        assert_eq!(list(&d).len(), 2);
        // 按自己的 id
        assert_eq!(find(&d, "t1", r"C:\docs\a.md", None, &["t1".into()]).map(|b| b.text), Some("甲".into()));
        #[cfg(windows)]
        assert!(find(&d, "t1", r"c:/docs/A.md", None, &["t1".into()]).is_some());
        // 同一文件的备份被别的活着的标签认领：不给
        assert!(find(&d, "t9", r"C:\docs\a.md", None, &["t1".into(), "t9".into()]).is_none());
        // 没人认领：给
        assert_eq!(find(&d, "t9", r"C:\docs\a.md", None, &["t9".into()]).map(|b| b.id), Some("t1".into()));
        // 拖到别的窗口：按原标签 id 取
        assert_eq!(find(&d, "t7", r"C:\docs\b.md", Some("t2"), &["t2".into(), "t7".into()]).map(|b| b.text), Some("乙".into()));
        // 路径不符的不给
        assert!(find(&d, "t1", r"C:\docs\other.md", None, &[]).is_none());
        remove(&d, "t1").unwrap();
        assert!(read(&d, "t1").is_none());
        assert_eq!(list(&d).len(), 1);
        let _ = fs::remove_dir_all(&d);
    }
}
