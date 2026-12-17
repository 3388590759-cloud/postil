//! F6 文件历史。每个文件保留一个当前正文，其余版本和阅读基准均以反向补丁保存。
use crate::merge::{exact_lines, Edit};
use crate::util::{fnv64, now_ms, path_key, write_atomic};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

static LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];

fn id(path: &str) -> u64 {
    fnv64(path_key(path).as_bytes())
}

pub fn lock(path: &str) -> MutexGuard<'static, ()> {
    LOCKS[id(path) as usize % LOCKS.len()]
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Deserialize)]
struct Splice {
    start: usize,
    end: usize,
    text: String,
}

// 表格批量改值时，所有变化行若在另一版本均不存在，就没有跨行匹配的可能。
// 按原行号生成连续区间，避免阅读基准和历史补丁各做一次大规模 Myers 搜索。
fn diff_lines(a: &[&str], b: &[&str]) -> Vec<Edit> {
    let general = || crate::merge::diff_lines(a, b);
    if a.len() != b.len() || a.len() < 256 { return general(); }
    let mut changed = Vec::new();
    for i in 0..a.len() {
        if a[i] == b[i] { continue; }
        if !a[i].starts_with('|') || !b[i].starts_with('|') { return general(); }
        changed.push(i);
    }
    if changed.len() < 64 { return general(); }
    let old: std::collections::HashSet<_> = changed.iter().map(|&i| a[i]).collect();
    let new: std::collections::HashSet<_> = changed.iter().map(|&i| b[i]).collect();
    if a.iter().any(|line| new.contains(line)) || b.iter().any(|line| old.contains(line)) {
        return general();
    }
    let mut edits: Vec<Edit> = Vec::new();
    for i in changed {
        if let Some(last) = edits.last_mut().filter(|e| e.base_end == i) {
            last.base_end += 1;
            last.side_end += 1;
        } else {
            edits.push(Edit { base_start: i, base_end: i + 1, side_start: i, side_end: i + 1 });
        }
    }
    edits
}

// 字节区间只落在字符边界。单行内只保存变化的部分，多处不相邻的修改各存一段。
fn patch(from: &str, to: &str) -> Vec<Splice> {
    let a = exact_lines(from);
    let b = exact_lines(to);
    let mut offsets = vec![0];
    for line in &a {
        offsets.push(offsets.last().unwrap() + line.len());
    }
    diff_lines(&a, &b)
        .into_iter()
        .map(|e| {
            let start = offsets[e.base_start];
            let end = offsets[e.base_end];
            let before = &from[start..end];
            let after = b[e.side_start..e.side_end].concat();
            let head: usize = before
                .chars()
                .zip(after.chars())
                .take_while(|(x, y)| x == y)
                .map(|(x, _)| x.len_utf8())
                .sum();
            let tail: usize = before[head..]
                .chars()
                .rev()
                .zip(after[head..].chars().rev())
                .take_while(|(x, y)| x == y)
                .map(|(x, _)| x.len_utf8())
                .sum();
            Splice {
                start: start + head,
                end: end - tail,
                text: after[head..after.len() - tail].into(),
            }
        })
        .collect()
}

fn restore(text: &str, edits: &[Splice]) -> Result<String, String> {
    let mut out = String::new();
    let mut pos = 0;
    for e in edits {
        if e.start > e.end || !text.is_char_boundary(e.end) {
            return Err("快照差异损坏".into());
        }
        out.push_str(text.get(pos..e.start).ok_or("快照差异损坏")?);
        out.push_str(&e.text);
        pos = e.end;
    }
    out.push_str(text.get(pos..).ok_or("快照差异损坏")?);
    Ok(out)
}

#[derive(Serialize, Deserialize)]
struct Revision {
    at: u64,
    hash: String,
    undo: Vec<Splice>,
}

#[derive(Default, Serialize, Deserialize)]
struct History {
    path: String,
    hash: String,
    text: String,
    history: Vec<Revision>,
    read: Option<Revision>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    read_pending: Vec<Mark>,
    #[serde(default)]
    external: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Mark {
    line: usize,
    end: usize,
    kind: String,
}

#[derive(Default, Serialize, Deserialize)]
struct ReadProgress {
    hash: String,
    at: u64,
    since: u64,
    pending: Vec<Mark>,
}

impl ReadProgress {
    fn load(file: &Path) -> Result<Self, String> {
        match std::fs::read(file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.to_string()),
        }
    }
    fn write(&self, file: &Path) -> Result<(), String> {
        write_atomic(file, &serde_json::to_vec(self).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    /// 实际正文指纹发生变化；首次建立监视基准不算一次修改。
    #[serde(skip)]
    pub disk_changed: bool,
    pub since: Option<u64>,
    pub edits: Vec<Edit>,
    pub needs_base: bool,
    pub pending: Vec<Mark>,
    pub text_hash: String,
    pub base_text_hash: Option<String>,
}

pub(crate) fn edits(a: &str, b: &str) -> Vec<Edit> {
    fn lines(s: &str) -> Vec<&str> {
        exact_lines(s)
            .into_iter()
            .map(|line| line.trim_end_matches(['\r', '\n']))
            .collect()
    }
    diff_lines(&lines(a), &lines(b))
}

impl History {
    fn file(dir: &Path, path: &str) -> PathBuf {
        dir.join("snapshots")
            .join(format!("{:016x}.json", id(path)))
    }
    fn load(dir: &Path, path: &str) -> Result<Self, String> {
        match std::fs::read(Self::file(dir, path)) {
            Ok(bytes) => {
                let h: Self = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if path_key(&h.path) != path_key(path) {
                    return Err("快照文件路径不匹配".into());
                }
                Ok(h)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self {
                path: path.into(),
                ..Self::default()
            }),
            Err(e) => Err(e.to_string()),
        }
    }
    fn write(&self, dir: &Path) -> Result<(), String> {
        write_atomic(
            &Self::file(dir, &self.path),
            &serde_json::to_vec(self).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }
    fn version(&self, hash: &str) -> Result<Option<String>, String> {
        if self.hash == hash {
            return Ok(Some(self.text.clone()));
        }
        if let Some(r) = self.read.as_ref().filter(|r| r.hash == hash) {
            return restore(&self.text, &r.undo).map(Some);
        }
        let mut text = self.text.clone();
        for r in self.history.iter().rev() {
            text = restore(&text, &r.undo)?;
            if r.hash == hash {
                return Ok(Some(text));
            }
        }
        Ok(None)
    }
    fn prune(&mut self, count: usize, days: u64, at: u64) -> bool {
        let old = self.history.len();
        let cutoff = at.saturating_sub(days * 86_400_000);
        self.history.retain(|r| r.at >= cutoff);
        self.history
            .drain(..self.history.len().saturating_sub(count));
        old != self.history.len()
    }
}

pub fn limits(cfg: &serde_json::Value) -> (usize, u64) {
    (
        cfg["follow"]["snapshotCount"].as_u64().unwrap_or(50) as usize,
        cfg["follow"]["snapshotDays"].as_u64().unwrap_or(30),
    )
}

/// 调用者在同一路径锁内读取磁盘正文、更新历史，避免多窗口或目录监视把过期版本排进历史。
pub fn observe(
    dir: &Path,
    path: &str,
    hash: &str,
    text: &str,
    previous: Option<&str>,
    opening: bool,
    own: bool,
    limits: (usize, u64),
) -> Result<Changes, String> {
    let mut h = History::load(dir, path)?;
    let now = now_ms();
    let mut result = Changes::default();
    if opening || previous.is_some() {
        result.text_hash = crate::docs::hash_bytes(text.as_bytes());
    }
    if opening {
        if let Some(r) = &h.read {
            let progress = ReadProgress::load(&History::file(dir, path).with_extension("read"))?;
            let time = if progress.hash == r.hash && progress.at >= r.at {
                result.pending = progress.pending;
                if result.pending.is_empty() { progress.at } else { progress.since }
            } else {
                result.pending = h.read_pending.clone();
                r.at
            };
            if r.hash != hash {
                result.edits = edits(&restore(&h.text, &r.undo)?, text);
            }
            if !result.pending.is_empty() || !result.edits.is_empty() { result.since = Some(time); }
        }
    } else if let Some(prev) = previous.filter(|p| *p != hash) {
        if let Some(base) = h.version(prev)? {
            result.base_text_hash = Some(crate::docs::hash_bytes(base.as_bytes()));
            result.edits = edits(&base, text);
        } else {
            result.needs_base = true;
        }
    }
    let changed = h.hash != hash;
    result.disk_changed = changed && !h.hash.is_empty();
    let text_changed = changed || ((opening || own) && h.text != text);
    if text_changed {
        if changed && (!own || h.external) && !h.hash.is_empty() {
            h.history.push(Revision {
                at: now,
                hash: h.hash.clone(),
                undo: patch(text, &h.text),
            });
        } else if let Some(r) = h.history.last_mut() {
            r.undo = patch(text, &restore(&h.text, &r.undo)?);
        }
        if let Some(r) = &mut h.read {
            if !own {
                r.undo = patch(text, &restore(&h.text, &r.undo)?);
            }
        }
        h.text = text.into();
        if changed {
            h.external = !own && !h.hash.is_empty();
        }
        h.hash = hash.into();
    }
    let reset_read = own || (opening && h.read.is_none());
    if reset_read {
        h.read_pending.clear();
        h.read = Some(Revision {
            at: now,
            hash: hash.into(),
            undo: vec![],
        });
    }
    if h.prune(limits.0, limits.1, now) || text_changed || reset_read {
        h.write(dir)?;
    }
    if own {
        ReadProgress { at: now, since: now, hash: hash.into(), pending: vec![] }
            .write(&History::file(dir, path).with_extension("read"))?;
    }
    Ok(result)
}

/// 清理未再次打开的文件的过期差异；阅读基准独立保留。
pub fn prune_all(dir: &Path, limits: (usize, u64)) {
    let Ok(entries) = std::fs::read_dir(dir.join("snapshots")) else {
        return;
    };
    for entry in entries.flatten() {
        let file = entry.path();
        if file.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let Some(key) = file
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| u64::from_str_radix(s, 16).ok())
        else {
            continue;
        };
        let _guard = LOCKS[key as usize % LOCKS.len()]
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(mut h) = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<History>(&bytes).ok())
        else {
            continue;
        };
        if id(&h.path) == key && h.prune(limits.0, limits.1, now_ms()) {
            if let Err(e) = h.write(dir) {
                crate::log_err!("清理过期快照失败：{e}");
            }
        }
    }
}

pub fn mark_read(dir: &Path, path: &str, hash: &str, mut pending: Vec<Mark>) -> Result<(), String> {
    let _guard = lock(path);
    let file = History::file(dir, path).with_extension("read");
    let last = ReadProgress::load(&file)?;
    let now = now_ms();
    let mut since = if last.pending.is_empty() { last.at } else { last.since };
    if last.hash == hash {
        // 两窗分别看过的区段均算已读。较晚到达的后台回执不能恢复已读标记。
        let remaining: std::collections::HashSet<_> = last.pending.iter().map(|p| (p.line, p.kind.as_str())).collect();
        pending.retain(|item| remaining.contains(&(item.line, item.kind.as_str())));
    } else {
        let mut h = History::load(dir, path)?;
        if h.hash != hash { return Ok(()); }
        if since == 0 { since = h.read.as_ref().map_or(now, |r| r.at); }
        if h.read.as_ref().is_none_or(|r| r.hash != hash) {
            h.read = Some(Revision { at: now, hash: hash.into(), undo: vec![] });
            // 基准与未读区段一起原子落盘，小进度文件稍后写入。
            h.read_pending = pending.clone();
            h.write(dir)?;
        }
    }
    ReadProgress { hash: hash.into(), at: now, since, pending }.write(&file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separated_unicode_edits_round_trip_without_unchanged_lines() {
        let old = "标题甲\r\n相同中间行\n末尾🐈\r";
        let new = "标题乙\r\n相同中间行\n末尾🐕\r";
        let undo = patch(new, old);
        assert_eq!(undo.len(), 2);
        assert_eq!(
            undo.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            ["甲", "🐈"]
        );
        assert_eq!(restore(new, &undo).unwrap(), old);
        for (a, b) in [("", old), (old, ""), ("a\r\nb", "a\nb\r")] {
            assert_eq!(restore(b, &patch(b, a)).unwrap(), a);
        }
    }

    #[test]
    fn batch_table_changes_keep_unchanged_rows_and_roundtrip() {
        let rows: Vec<_> = (0..3400).map(|n| format!("| {n} | 原值 |\r\n")).collect();
        let a = rows.concat();
        let b: String = rows.iter().enumerate().map(|(i, s)| {
            if i % 2 == 0 { s.replace("原值", "新值") } else { s.clone() }
        }).collect();
        assert_eq!(edits(&a, &b).len(), 1700);
        assert_eq!(restore(&b, &patch(&b, &a)).unwrap(), a);
        let a = exact_lines(&a);
        let mut moved = a.clone();
        moved.rotate_right(1);
        assert_eq!(diff_lines(&a, &moved), crate::merge::diff_lines(&a, &moved));
    }

    #[test]
    fn unopened_versions_and_read_baseline_survive_pruning_and_own_save() {
        let dir =
            std::env::temp_dir().join(format!("postil-follow-{}-{}", std::process::id(), now_ms()));
        let p = "test.md";
        let observe =
            |s: &str, open, own| super::observe(&dir, p, s, s, None, open, own, (2, 30)).unwrap();
        observe("A", true, false);
        observe("B", false, false);
        observe("C", false, false);
        observe("D", false, false);
        let r = observe("D", true, false);
        assert_eq!(r.edits.len(), 1);
        assert!(r.since.is_some());
        mark_read(&dir, p, "B", vec![]).unwrap();
        let h = History::load(&dir, p).unwrap();
        assert_eq!(h.history.len(), 2);
        assert_eq!(h.version("A").unwrap().as_deref(), Some("A"));
        observe("mine", false, true);
        let mut h = History::load(&dir, p).unwrap();
        assert_eq!(h.version("D").unwrap().as_deref(), Some("D"));
        assert_eq!(h.version("C").unwrap().as_deref(), Some("C"));
        assert_eq!(h.read.as_ref().unwrap().hash, "mine");
        h.history[0].at = now_ms() - 31 * 86_400_000;
        h.write(&dir).unwrap();
        prune_all(&dir, (50, 30));
        let h = History::load(&dir, p).unwrap();
        assert_eq!(h.history.len(), 1);
        assert_eq!(h.version("D").unwrap().as_deref(), Some("D"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
