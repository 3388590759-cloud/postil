//! F6 文件历史。每个文件保留一个当前正文，其余版本和阅读基准均以反向补丁保存。
use crate::merge::{diff_lines, exact_lines, Edit};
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
    #[serde(default)]
    external: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub since: Option<u64>,
    pub edits: Vec<Edit>,
    pub needs_base: bool,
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
    if opening {
        if let Some(r) = &h.read {
            if r.hash != hash {
                result.edits = edits(&restore(&h.text, &r.undo)?, text);
                result.since = Some(r.at);
            }
        }
    } else if let Some(prev) = previous.filter(|p| *p != hash) {
        if let Some(base) = h.version(prev)? {
            result.edits = edits(&base, text);
        } else {
            result.needs_base = true;
        }
    }
    let changed = h.hash != hash;
    if changed || ((opening || own) && h.text != text) {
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
    if own || (opening && h.read.is_none()) {
        h.read = Some(Revision {
            at: now,
            hash: hash.into(),
            undo: vec![],
        });
    }
    if h.prune(limits.0, limits.1, now) || changed || opening || own {
        h.write(dir)?;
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

pub fn mark_read(dir: &Path, path: &str, hash: &str) -> Result<(), String> {
    let _guard = lock(path);
    let mut h = History::load(dir, path)?;
    if h.hash == hash {
        h.read = Some(Revision {
            at: now_ms(),
            hash: hash.into(),
            undo: vec![],
        });
        h.write(dir)?;
    }
    Ok(())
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
        mark_read(&dir, p, "B").unwrap();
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
