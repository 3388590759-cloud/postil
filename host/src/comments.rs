//! 批注的旁路存储（F4.3 模式一，默认）：`<目录>/.postil/<文件名>.comments.json`。
//! 格式见 PRD §8.1 和 `contracts/comments-v1.schema.json`。
//!
//! 应用、0.6 的 `postil mcp` 子进程、通过 Git 或网盘共享的其他人都可能写这个文件，所以写入一律是：
//! 1. 锁住同一目录的 `.postil/.lock`（操作系统的文件锁，进程退出时自动释放；5 秒内等不到就报错，不硬写）；
//! 2. 读出磁盘上**最新**的批注文件，把这次的操作逐条作用上去。操作按批注 ID 定位，只动它涉及的部分：
//!    回复是往线程里追加（同一条回复不会加两次），改状态只改状态，删除只删这一条；
//!    整条写入（新建、撤销删除、另存为时复制）遇到同 ID 的批注时以 updatedAt 较新的为准，两边线程里的回复合并保留；
//! 3. 写临时文件 → 刷盘 → 原子替换；批注全部删完时删掉批注文件。
//!
//! 读取不加锁：原子替换保证读到的一定是完整的某一版。
//! 批注文件解析不了（例如 Git 合并冲突留下的标记）或者是更新版本的格式时拒绝写入，不覆盖别人的内容。
//! 不认识的字段（批注上的、文件顶层的）原样保留。
use crate::util::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const SCHEMA: &str = "https://postil.dev/schema/comments-v1.json";
pub const FORMAT_VERSION: u64 = 1;
pub const DIR: &str = ".postil";
pub const SUFFIX: &str = ".comments.json";
const LOCK_NAME: &str = ".lock";
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const LOCK_WAIT: Duration = Duration::from_secs(5);
/// 文件不存在时的指纹
pub const NO_FILE: &str = "none";

const KINDS: &[&str] = &["comment", "suggestion", "question"];
const PRIORITIES: &[&str] = &["must", "should", "could"];
const STATUSES: &[&str] = &["open", "resolved"];
const SCOPES: &[&str] = &["range", "block", "document", "element"];
/// Patch 可以修改的字段；id、thread、createdAt 不能改
const PATCHABLE: &[&str] = &["kind", "priority", "status", "scope", "anchor", "suggestion", "resolution"];

/// 写文件时字段的顺序（不认识的字段排在后面，保持原来的顺序）：人和 Git diff 读起来都整齐
const COMMENT_ORDER: &[&str] = &["id", "kind", "priority", "status", "scope", "anchor", "suggestion", "resolution", "thread", "createdAt", "updatedAt"];
const ANCHOR_ORDER: &[&str] = &["quote", "prefix", "suffix", "line", "endLine", "heading", "blockHash", "element"];
const MESSAGE_ORDER: &[&str] = &["id", "author", "at", "body", "editedAt"];
const TOP_ORDER: &[&str] = &["schema", "version", "file", "comments"];

/// 文档 → 它的批注文件所在的目录
pub fn sidecar_dir(doc: &Path) -> PathBuf {
    doc.parent().unwrap_or(Path::new(".")).join(DIR)
}

/// 文档 → 它的批注文件：`报告.md` → `.postil/报告.md.comments.json`
pub fn sidecar_path(doc: &Path) -> Option<PathBuf> {
    let name = doc.file_name()?.to_string_lossy().to_string();
    Some(sidecar_dir(doc).join(format!("{name}{SUFFIX}")))
}

/// 批注文件 → 文档；不是批注文件时返回 None
pub fn doc_of_sidecar(p: &Path) -> Option<PathBuf> {
    let name = p.file_name()?.to_str()?;
    let doc = name.strip_suffix(SUFFIX).filter(|n| !n.is_empty())?;
    let dir = p.parent()?;
    if dir.file_name()? != DIR {
        return None;
    }
    Some(dir.parent()?.join(doc))
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub comments: Vec<Value>,
    /// 批注文件的指纹（文件不存在时是 `none`）：页面据此判断要不要重新显示
    pub hash: String,
    /// 更新版本的 Postil 写的格式：只能查看
    pub readonly: bool,
    /// 操作的批注已经不在（被别人删了）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
}

/// 操作：按批注 ID 作用在磁盘上最新的版本上
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    /// 新建或整条写入（撤销删除、另存为时复制）。已有同 ID 的批注时以 updatedAt 较新的为准，线程里的回复合并
    Upsert { comment: Value },
    /// 往线程里追加一条回复（同一 ID 的回复已经在了就不再加）
    Reply { id: String, message: Value },
    /// 修改字段：kind、priority、status、scope、anchor、suggestion、resolution（值为 null 表示清空）
    Patch { id: String, set: Map<String, Value>, at: String },
    /// 修改线程里一条消息的正文
    Edit { id: String, mid: String, body: String, at: String },
    Delete { id: String },
}

struct Disk {
    top: Map<String, Value>,
    comments: Vec<Map<String, Value>>,
    bytes: Vec<u8>,
    readonly: bool,
}

fn io_msg(e: &io::Error) -> String {
    match e.raw_os_error() {
        Some(5) => "没有权限读写批注文件".into(),
        Some(32) | Some(33) => "批注文件正被其他程序占用".into(),
        _ => e.to_string(),
    }
}

/// 读磁盘上的批注文件；不存在时返回 None。格式不对时报错（调用方据此拒绝写入）
fn read_disk(path: &Path) -> Result<Option<Disk>, String> {
    match fs::metadata(path) {
        Ok(m) if m.len() > MAX_BYTES => return Err(format!("批注文件太大（超过 {} MB）", MAX_BYTES / 1024 / 1024)),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_msg(&e)),
    }
    let bytes = match crate::docs::read_retry(path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_msg(&e)),
    };
    let body = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let v: Value = serde_json::from_slice(body).map_err(|e| format!("批注文件格式有误（第 {} 行）：{e}", e.line()))?;
    let Value::Object(mut top) = v else { return Err("批注文件格式有误：顶层不是对象".into()) };
    let version = top.get("version").and_then(Value::as_u64).unwrap_or(FORMAT_VERSION);
    let list = match top.remove("comments") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a,
        Some(_) => return Err("批注文件格式有误：comments 不是数组".into()),
    };
    let mut comments = Vec::with_capacity(list.len());
    for (i, c) in list.into_iter().enumerate() {
        comments.push(check_comment(c).map_err(|e| format!("批注文件格式有误：第 {} 条批注{e}", i + 1))?);
    }
    Ok(Some(Disk { top, comments, bytes, readonly: version > FORMAT_VERSION }))
}

/// 读取文档的批注
pub fn load(doc: &Path) -> Result<Snapshot, String> {
    let path = sidecar_path(doc).ok_or("无效的文件路径")?;
    Ok(match read_disk(&path)? {
        None => Snapshot { comments: vec![], hash: NO_FILE.into(), readonly: false, missing: vec![] },
        Some(d) => Snapshot {
            hash: crate::docs::hash_bytes(&d.bytes),
            comments: d.comments.into_iter().map(|c| Value::Object(normalize(c))).collect(),
            readonly: d.readonly,
            missing: vec![],
        },
    })
}

/// 在磁盘上最新的批注文件上执行一组操作（加锁、合并、原子替换），返回执行后的全部批注
pub fn apply(doc: &Path, ops: &[Op]) -> Result<Snapshot, String> {
    let path = sidecar_path(doc).ok_or("无效的文件路径")?;
    let dir = sidecar_dir(doc);
    if !dir.is_dir() {
        if !dir.parent().is_some_and(Path::is_dir) {
            return Err("文档所在的文件夹不存在".into());
        }
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建批注文件夹：{}", io_msg(&e)))?;
        hide(&dir);
    }
    let _lock = DirLock::acquire(&dir)?;
    let disk = read_disk(&path)?;
    if disk.as_ref().is_some_and(|d| d.readonly) {
        return Err("批注文件是更新版本的 Postil 写的，这个版本只能查看，不能修改".into());
    }
    let (mut top, mut list, old) = match disk {
        Some(d) => (d.top, d.comments, Some(d.bytes)),
        None => (Map::new(), Vec::new(), None),
    };
    let mut missing = Vec::new();
    for op in ops {
        apply_op(&mut list, op, &mut missing)?;
    }
    let list: Vec<Map<String, Value>> = list.into_iter().map(normalize).collect();
    if list.is_empty() {
        if old.is_some() {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("删除批注文件失败：{}", io_msg(&e))),
            }
        }
        return Ok(Snapshot { comments: vec![], hash: NO_FILE.into(), readonly: false, missing });
    }
    top.insert("schema".into(), json!(SCHEMA));
    top.insert("version".into(), json!(FORMAT_VERSION));
    top.insert("file".into(), json!(doc.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
    top.insert("comments".into(), Value::Array(list.iter().cloned().map(Value::Object).collect()));
    let top = reorder(top, TOP_ORDER);
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(top)).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    // 没有实际变化（例如重复的回复）就不写，不惊动其他监视这个文件的程序
    if old.as_deref() != Some(bytes.as_slice()) {
        write_atomic(&path, &bytes).map_err(|e| format!("写批注文件失败：{}", io_msg(&e)))?;
    }
    Ok(Snapshot {
        hash: crate::docs::hash_bytes(&bytes),
        comments: list.into_iter().map(Value::Object).collect(),
        readonly: false,
        missing,
    })
}

fn apply_op(list: &mut Vec<Map<String, Value>>, op: &Op, missing: &mut Vec<String>) -> Result<(), String> {
    match op {
        Op::Upsert { comment } => {
            let c = check_comment(comment.clone())?;
            let id = id_of(&c).to_string();
            match list.iter().position(|x| id_of(x) == id) {
                None => list.push(c),
                Some(i) => {
                    let old = list[i].clone();
                    let newer = time_of(&c, "updatedAt") >= time_of(&old, "updatedAt");
                    let (mut keep, other) = if newer { (c, old) } else { (old, c) };
                    merge_threads(&mut keep, &other);
                    list[i] = keep;
                }
            }
        }
        Op::Reply { id, message } => {
            let m = check_message(message.clone())?;
            let Some(c) = list.iter_mut().find(|x| id_of(x) == id) else {
                missing.push(id.clone());
                return Ok(());
            };
            let at = m.get("at").and_then(Value::as_str).unwrap_or("").to_string();
            let thread = thread_mut(c);
            if !thread.iter().any(|x| x.get("id") == m.get("id")) {
                thread.push(Value::Object(m));
            }
            bump(c, &at);
        }
        Op::Patch { id, set, at } => {
            let Some(c) = list.iter_mut().find(|x| id_of(x) == id) else {
                missing.push(id.clone());
                return Ok(());
            };
            for (k, v) in set {
                if !PATCHABLE.contains(&k.as_str()) {
                    return Err(format!("不能修改批注的 {k} 字段"));
                }
                check_field(k, v)?;
                c.insert(k.clone(), v.clone());
            }
            bump(c, at);
        }
        Op::Edit { id, mid, body, at } => {
            let Some(c) = list.iter_mut().find(|x| id_of(x) == id) else {
                missing.push(id.clone());
                return Ok(());
            };
            let Some(m) = thread_mut(c).iter_mut().find(|m| m.get("id").and_then(Value::as_str) == Some(mid)) else {
                missing.push(id.clone());
                return Ok(());
            };
            if let Some(o) = m.as_object_mut() {
                o.insert("body".into(), json!(body));
                o.insert("editedAt".into(), json!(at));
            }
            bump(c, at);
        }
        Op::Delete { id } => list.retain(|x| id_of(x) != id),
    }
    Ok(())
}

fn id_of(c: &Map<String, Value>) -> &str {
    c.get("id").and_then(Value::as_str).unwrap_or("")
}

fn thread_mut(c: &mut Map<String, Value>) -> &mut Vec<Value> {
    if !c.get("thread").is_some_and(Value::is_array) {
        c.insert("thread".into(), json!([]));
    }
    c.get_mut("thread").and_then(Value::as_array_mut).expect("thread 是数组")
}

/// updatedAt 取两者中较新的
fn bump(c: &mut Map<String, Value>, at: &str) {
    if parse_time(at).is_none() {
        return;
    }
    if parse_time(at) >= time_of(c, "updatedAt") {
        c.insert("updatedAt".into(), json!(at));
    }
}

/// 两份同 ID 的批注合并时，other 里有、keep 里没有的回复补进来，按时间排序
fn merge_threads(keep: &mut Map<String, Value>, other: &Map<String, Value>) {
    let extra: Vec<Value> = {
        let mine = keep.get("thread").and_then(Value::as_array).cloned().unwrap_or_default();
        other
            .get("thread")
            .and_then(Value::as_array)
            .map(|t| t.iter().filter(|m| !mine.iter().any(|x| x.get("id") == m.get("id"))).cloned().collect())
            .unwrap_or_default()
    };
    if extra.is_empty() {
        return;
    }
    let thread = thread_mut(keep);
    thread.extend(extra);
    if thread.iter().all(|m| m.get("at").and_then(Value::as_str).and_then(parse_time).is_some()) {
        thread.sort_by_key(|m| m.get("at").and_then(Value::as_str).and_then(parse_time));
    }
}

fn time_of(c: &Map<String, Value>, key: &str) -> Option<i64> {
    c.get(key).and_then(Value::as_str).and_then(parse_time)
}

fn check_id(v: Option<&Value>, what: &str) -> Result<(), String> {
    match v.and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() && s.len() <= 128 => Ok(()),
        _ => Err(format!("缺少{what} id")),
    }
}

fn check_field(k: &str, v: &Value) -> Result<(), String> {
    let allowed: &[&str] = match k {
        "kind" => KINDS,
        "status" => STATUSES,
        "scope" => SCOPES,
        "priority" if v.is_null() => return Ok(()),
        "priority" => PRIORITIES,
        "anchor" | "suggestion" | "resolution" => {
            return if v.is_null() || v.is_object() { Ok(()) } else { Err(format!("{k} 应为对象或 null")) };
        }
        _ => return Ok(()),
    };
    match v.as_str() {
        Some(s) if allowed.contains(&s) => Ok(()),
        _ => Err(format!("{k} 的取值 {v} 无效")),
    }
}

/// 校验一条批注：必须有 id；认识的字段取值要对；thread 里每条消息要有 id。缺省的字段补上默认值
fn check_comment(v: Value) -> Result<Map<String, Value>, String> {
    let Value::Object(mut c) = v else { return Err("不是对象".into()) };
    check_id(c.get("id"), "批注")?;
    for k in ["kind", "status", "scope", "priority", "anchor", "suggestion", "resolution"] {
        if let Some(v) = c.get(k) {
            check_field(k, v).map_err(|e| format!("（{}）的 {e}", id_of(&c)))?;
        }
    }
    for (k, d) in [("kind", "comment"), ("status", "open"), ("scope", "range")] {
        if !c.contains_key(k) {
            c.insert(k.into(), json!(d));
        }
    }
    match c.get("thread") {
        None | Some(Value::Null) => {
            c.insert("thread".into(), json!([]));
        }
        Some(Value::Array(t)) => {
            for m in t {
                if !m.is_object() {
                    return Err(format!("（{}）的线程里有一条不是对象", id_of(&c)));
                }
                check_id(m.get("id"), "回复").map_err(|e| format!("（{}）的线程里{e}", id_of(&c)))?;
            }
        }
        Some(_) => return Err(format!("（{}）的 thread 不是数组", id_of(&c))),
    }
    if !c.contains_key("updatedAt") {
        if let Some(t) = c.get("createdAt").cloned() {
            c.insert("updatedAt".into(), t);
        }
    }
    Ok(c)
}

fn check_message(v: Value) -> Result<Map<String, Value>, String> {
    let Value::Object(m) = v else { return Err("回复不是对象".into()) };
    check_id(m.get("id"), "回复")?;
    if !m.get("body").is_some_and(Value::is_string) {
        return Err("回复缺少正文".into());
    }
    if !m.get("author").and_then(|a| a.get("name")).is_some_and(Value::is_string) {
        return Err("回复缺少作者".into());
    }
    Ok(m)
}

/// 按固定顺序排字段：认识的在前，其余保持原来的顺序
fn reorder(mut m: Map<String, Value>, order: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for k in order {
        if let Some(v) = m.shift_remove(*k) {
            out.insert((*k).to_string(), v);
        }
    }
    out.extend(m);
    out
}

fn normalize(c: Map<String, Value>) -> Map<String, Value> {
    let mut c = reorder(c, COMMENT_ORDER);
    if let Some(Value::Object(a)) = c.get_mut("anchor") {
        *a = reorder(std::mem::take(a), ANCHOR_ORDER);
    }
    if let Some(Value::Array(t)) = c.get_mut("thread") {
        for m in t.iter_mut() {
            if let Value::Object(o) = m {
                *o = reorder(std::mem::take(o), MESSAGE_ORDER);
            }
        }
    }
    c
}

/// RFC 3339 时间（`2026-11-20T10:30:00+08:00`、`…Z`、可带毫秒）→ UTC 毫秒；格式不对返回 None
pub fn parse_time(s: &str) -> Option<i64> {
    let b = s.trim().as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = std::str::from_utf8(b.get(r)?).ok()?;
        if t.bytes().all(|c| c.is_ascii_digit()) { t.parse().ok() } else { None }
    };
    let (y, mo, d, h, mi, sec) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0i64;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let frac = std::str::from_utf8(&b[start..i]).ok()?;
        if frac.is_empty() {
            return None;
        }
        ms = format!("{:0<3}", &frac[..frac.len().min(3)]).parse().ok()?;
    }
    let off = match b.get(i) {
        Some(b'Z' | b'z') if i + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if i + 6 == b.len() && b[i + 3] == b':' => {
            let v = num(i + 1..i + 3)? * 60 + num(i + 4..i + 6)?;
            if *sign == b'+' { v } else { -v }
        }
        _ => return None,
    };
    // 公历日期 → 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(((days * 24 + h) * 60 + mi - off) * 60_000 + sec * 1000 + ms)
}

/// `.postil/.lock` 上的操作系统文件锁（Windows 是 LockFileEx，其他平台是 flock），进程退出时自动释放
struct DirLock(File);

impl DirLock {
    fn acquire(dir: &Path) -> Result<DirLock, String> {
        let p = dir.join(LOCK_NAME);
        let end = Instant::now() + LOCK_WAIT;
        loop {
            let f = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&p);
            match f {
                Ok(f) => match f.try_lock() {
                    Ok(()) => return Ok(DirLock(f)),
                    Err(TryLockError::WouldBlock) => {}
                    Err(TryLockError::Error(e)) => return Err(format!("无法锁定批注文件：{}", io_msg(&e))),
                },
                // 锁文件刚被别的程序删除、正在重建等短暂情况
                Err(e) if matches!(e.raw_os_error(), Some(5) | Some(32)) || e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("无法锁定批注文件：{}", io_msg(&e))),
            }
            if Instant::now() >= end {
                return Err("批注文件正被其他程序写入，等了 5 秒仍未完成，请稍后再试".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for DirLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

/// 新建的 `.postil` 在 Windows 上设为隐藏（其他平台以点开头就是隐藏）
#[cfg(windows)]
fn hide(dir: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, INVALID_FILE_ATTRIBUTES};
    let w: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        let a = GetFileAttributesW(w.as_ptr());
        if a != INVALID_FILE_ATTRIBUTES && a & FILE_ATTRIBUTE_HIDDEN == 0 {
            SetFileAttributesW(w.as_ptr(), a | FILE_ATTRIBUTE_HIDDEN);
        }
    }
}

#[cfg(not(windows))]
fn hide(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-cmt-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn comment(id: &str, body: &str, at: &str) -> Value {
        json!({
            "id": id, "kind": "comment", "priority": "must", "status": "open", "scope": "range",
            "anchor": { "line": 3, "quote": "预计停机 30 分钟", "prefix": "凌晨，", "suffix": "，期间", "endLine": 3, "heading": "3.2", "blockHash": "b1", "element": null },
            "suggestion": null, "resolution": null,
            "thread": [{ "body": body, "at": at, "id": format!("m_{id}"), "author": { "name": "林工", "kind": "human" } }],
            "createdAt": at, "updatedAt": at,
        })
    }

    fn reply(id: &str, body: &str, at: &str, who: &str) -> Op {
        Op::Reply { id: id.into(), message: json!({ "id": format!("m_{body}"), "author": { "name": who, "kind": "agent" }, "at": at, "body": body }) }
    }

    #[test]
    fn paths() {
        let doc = Path::new(r"C:\docs\迁移方案.md");
        let p = sidecar_path(doc).unwrap();
        assert_eq!(p, Path::new(r"C:\docs\.postil\迁移方案.md.comments.json"));
        assert_eq!(doc_of_sidecar(&p).unwrap(), doc);
        assert!(doc_of_sidecar(Path::new(r"C:\docs\other\x.md.comments.json")).is_none());
        assert!(doc_of_sidecar(Path::new(r"C:\docs\.postil\.lock")).is_none());
    }

    #[test]
    fn times() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time("1970-01-01T08:00:00+08:00"), Some(0));
        assert_eq!(parse_time("2026-11-20T10:30:00.5+08:00"), Some(parse_time("2026-11-20T02:30:00Z").unwrap() + 500));
        assert!(parse_time("2026-11-20T10:36:12+08:00") > parse_time("2026-11-20T10:30:00+08:00"));
        // 不同时区：按实际时刻比较，不按字符串
        assert!(parse_time("2026-11-20T03:00:00Z") > parse_time("2026-11-20T10:30:00+08:00"));
        for bad in ["", "2026-11-20", "2026-13-01T00:00:00Z", "2026-11-20T10:30:00", "2026-11-20T10:30:00+0800", "abcd-ef-ghT00:00:00Z"] {
            assert!(parse_time(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn add_reply_patch_delete() {
        let d = tmp("ops");
        let doc = d.join("迁移方案.md");
        fs::write(&doc, "x").unwrap();
        assert_eq!(load(&doc).unwrap().hash, NO_FILE);
        let s = apply(&doc, &[Op::Upsert { comment: comment("c_1", "停机时间没有依据", "2026-11-20T10:30:00+08:00") }]).unwrap();
        assert_eq!(s.comments.len(), 1);
        let file = sidecar_path(&doc).unwrap();
        let text = fs::read_to_string(&file).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!((v["schema"].as_str(), v["version"].as_u64(), v["file"].as_str()), (Some(SCHEMA), Some(1), Some("迁移方案.md")));
        // 字段顺序：id 在最前，anchor 里 quote 在最前，消息里 id 在最前
        assert!(text.find("\"id\": \"c_1\"").unwrap() < text.find("\"kind\"").unwrap(), "{text}");
        assert!(text.find("\"quote\"").unwrap() < text.find("\"line\"").unwrap(), "{text}");
        assert!(text.find("\"id\": \"m_c_1\"").unwrap() < text.find("\"body\"").unwrap(), "{text}");
        assert!(text.ends_with("}\n"));
        assert_eq!(s.hash, crate::docs::hash_bytes(text.as_bytes()));
        // 回复（重复的不加）、改状态
        let r = reply("c_1", "已补充演练记录", "2026-11-20T10:36:12+08:00", "Claude Code");
        apply(&doc, &[r.clone(), r]).unwrap();
        let set: Map<String, Value> = serde_json::from_value(json!({ "status": "resolved", "resolution": { "by": { "name": "Claude Code", "kind": "agent" }, "at": "2026-11-20T10:37:00+08:00", "note": "改好了" } })).unwrap();
        let s = apply(&doc, &[Op::Patch { id: "c_1".into(), set, at: "2026-11-20T10:37:00+08:00".into() }]).unwrap();
        let c = &s.comments[0];
        assert_eq!(c["thread"].as_array().unwrap().len(), 2);
        assert_eq!((c["status"].as_str(), c["updatedAt"].as_str()), (Some("resolved"), Some("2026-11-20T10:37:00+08:00")));
        // 编辑正文
        let s = apply(&doc, &[Op::Edit { id: "c_1".into(), mid: "m_c_1".into(), body: "改过的意见".into(), at: "2026-11-20T11:00:00+08:00".into() }]).unwrap();
        assert_eq!(s.comments[0]["thread"][0]["body"], json!("改过的意见"));
        // 不存在的批注：记进 missing，不报错
        let s = apply(&doc, &[reply("c_none", "x", "2026-11-20T11:00:00+08:00", "a")]).unwrap();
        assert_eq!(s.missing, vec!["c_none".to_string()]);
        // 不能改的字段、无效的取值
        let bad: Map<String, Value> = serde_json::from_value(json!({ "thread": [] })).unwrap();
        assert!(apply(&doc, &[Op::Patch { id: "c_1".into(), set: bad, at: "2026-11-20T11:00:00+08:00".into() }]).is_err());
        let bad: Map<String, Value> = serde_json::from_value(json!({ "status": "done" })).unwrap();
        assert!(apply(&doc, &[Op::Patch { id: "c_1".into(), set: bad, at: "2026-11-20T11:00:00+08:00".into() }]).is_err());
        // 删完最后一条：批注文件删掉
        let s = apply(&doc, &[Op::Delete { id: "c_1".into() }]).unwrap();
        assert!(s.comments.is_empty() && s.hash == NO_FILE);
        assert!(!file.exists());
        assert!(d.join(DIR).join(LOCK_NAME).exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn upsert_newer_wins_and_threads_merge() {
        let d = tmp("merge");
        let doc = d.join("a.md");
        apply(&doc, &[Op::Upsert { comment: comment("c_1", "原意见", "2026-11-20T10:30:00+08:00") }]).unwrap();
        apply(&doc, &[reply("c_1", "AI 的回复", "2026-11-20T10:40:00+08:00", "Codex")]).unwrap();
        // 一份旧版本（没有 AI 的回复，updatedAt 更早）整条写回：保留新版本，不丢回复
        let mut old = comment("c_1", "原意见", "2026-11-20T10:30:00+08:00");
        old["priority"] = json!("could");
        let s = apply(&doc, &[Op::Upsert { comment: old }]).unwrap();
        assert_eq!(s.comments[0]["priority"], json!("must"));
        assert_eq!(s.comments[0]["thread"].as_array().unwrap().len(), 2);
        // 更新的版本（另一条回复）：采用它，AI 的回复合并进来，按时间排序
        let mut new = comment("c_1", "原意见", "2026-11-20T10:30:00+08:00");
        new["priority"] = json!("should");
        new["updatedAt"] = json!("2026-11-20T10:50:00+08:00");
        new["thread"].as_array_mut().unwrap().push(json!({ "id": "m_x", "author": { "name": "林工", "kind": "human" }, "at": "2026-11-20T10:50:00+08:00", "body": "追问" }));
        let s = apply(&doc, &[Op::Upsert { comment: new }]).unwrap();
        let t: Vec<&str> = s.comments[0]["thread"].as_array().unwrap().iter().map(|m| m["body"].as_str().unwrap()).collect();
        assert_eq!(s.comments[0]["priority"], json!("should"));
        assert_eq!(t, ["原意见", "AI 的回复", "追问"]);
        // 不认识的字段保留
        let mut x = comment("c_2", "b", "2026-11-20T10:30:00+08:00");
        x["mcpClient"] = json!({ "name": "Claude Code" });
        let s = apply(&doc, &[Op::Upsert { comment: x }]).unwrap();
        assert_eq!(s.comments[1]["mcpClient"]["name"], json!("Claude Code"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn refuses_to_overwrite_bad_or_newer_files() {
        let d = tmp("bad");
        let doc = d.join("a.md");
        let file = sidecar_path(&doc).unwrap();
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let broken = "<<<<<<< HEAD\n{\"comments\": []}\n=======\n";
        fs::write(&file, broken).unwrap();
        assert!(load(&doc).unwrap_err().contains("格式有误"));
        assert!(apply(&doc, &[Op::Upsert { comment: comment("c_1", "x", "2026-11-20T10:30:00+08:00") }]).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), broken, "格式有误的文件不能被覆盖");
        // 批注缺 id
        fs::write(&file, r#"{"version":1,"comments":[{"kind":"comment"}]}"#).unwrap();
        assert!(load(&doc).is_err());
        // 更新版本的格式：能读，不能写；顶层不认识的字段保留
        fs::write(&file, "\u{feff}{\"version\":2,\"comments\":[],\"extra\":1}").unwrap();
        let s = load(&doc).unwrap();
        assert!(s.readonly);
        assert!(apply(&doc, &[Op::Delete { id: "x".into() }]).is_err());
        fs::write(&file, r#"{"version":1,"owner":"林工","comments":[]}"#).unwrap();
        apply(&doc, &[Op::Upsert { comment: comment("c_1", "x", "2026-11-20T10:30:00+08:00") }]).unwrap();
        let v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(v["owner"], json!("林工"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn waits_for_lock_and_merges_with_latest() {
        let d = tmp("lock");
        let doc = d.join("a.md");
        apply(&doc, &[Op::Upsert { comment: comment("c_1", "一", "2026-11-20T10:30:00+08:00") }]).unwrap();
        // 另一个“进程”拿着锁，期间写进一条新批注，300ms 后放开
        let lock = DirLock::acquire(&sidecar_dir(&doc)).unwrap();
        let doc2 = doc.clone();
        let t = std::thread::spawn(move || {
            let t0 = Instant::now();
            let s = apply(&doc2, &[reply("c_1", "AI 回复", "2026-11-20T10:40:00+08:00", "Claude Code")]).unwrap();
            (t0.elapsed(), s)
        });
        std::thread::sleep(Duration::from_millis(300));
        let file = sidecar_path(&doc).unwrap();
        let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        v["comments"].as_array_mut().unwrap().push(comment("c_ext", "外部写入", "2026-11-20T10:35:00+08:00"));
        write_atomic(&file, &serde_json::to_vec(&v).unwrap()).unwrap();
        drop(lock);
        let (waited, s) = t.join().unwrap();
        assert!(waited >= Duration::from_millis(250), "{waited:?}");
        let ids: Vec<&str> = s.comments.iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["c_1", "c_ext"]);
        assert_eq!(s.comments[0]["thread"].as_array().unwrap().len(), 2);
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn sidecar_dir_is_hidden() {
        use std::os::windows::fs::MetadataExt;
        let d = tmp("hidden");
        let doc = d.join("a.md");
        apply(&doc, &[Op::Upsert { comment: comment("c_1", "x", "2026-11-20T10:30:00+08:00") }]).unwrap();
        assert!(fs::metadata(d.join(DIR)).unwrap().file_attributes() & 0x2 != 0);
        // 文档所在的文件夹不存在
        assert!(apply(&d.join("没有").join("b.md"), &[Op::Delete { id: "x".into() }]).is_err());
        let _ = fs::remove_dir_all(&d);
    }
}
