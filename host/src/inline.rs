//! 批注的原文模式存储（PRD F4.3 模式二、§6.2、§8.2）：HTML 注释 `<!-- @postil ... -->`。
//! 格式契约见 `contracts/inline-comments-v1.md`。
//!
//! 设计要点：
//! - **不污染文档目录**：原文模式的写入锁放在数据目录 `locks/` 下，绝不为了加锁在文档目录创建 `.postil/`；
//! - **不改写源码（PRD 原则 2）**：修改批注时只替换/增删目标 `<!-- @postil ... -->` 块对应的字节范围，
//!   其他注释与正文行原样不动，并沿用文档原有的编码、BOM 与换行符；
//! - **不破坏 Markdown 结构**：按顶层块扫描文档（跳过 YAML front matter 与围栏代码块），
//!   新批注始终插在所属顶层块的前一行，绝不插进表格行间、代码围栏或公式块内部；全文意见（`scope=document`）放文件末尾；
//! - **解析规则宽松（PRD §8.2）**：字段顺序不限，接受单行写法、省略时间或作者、省略 `id`（由 Postil 生成稳定编号并在修改时写回）；
//! - **外部移除视为已处理（PRD F4.3）**：在数据目录 `inline-history/` 中记录每个文档已知的原文批注；
//!   当 AI 修改文件并顺手删掉某条注释时，自动归入本地历史，供用户查看或一键恢复。
use crate::comments::{self, Op, Snapshot, NO_FILE};
use crate::docs::{self, DocData, SaveReq};
use crate::paths::Paths;
use crate::util::{days_from_civil, fnv64, now_iso, now_ms, path_key, write_atomic};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const LOCK_WAIT: Duration = Duration::from_secs(5);
const HISTORY_MAX: usize = 200;

/// 已知的 AI 工具作者名（小写比较）：解析 `[Claude Code 2026-11-20 10:36]` 时还原为 `author.kind = "agent"`
const AGENT_NAMES: &[&str] = &[
    "ai",
    "claude",
    "claude code",
    "codex",
    "cursor",
    "windsurf",
    "gemini",
    "gemini cli",
    "copilot",
    "github copilot",
    "openai",
    "aider",
    "cline",
    "roo code",
    "devin",
    "antigravity",
];

// ---------------------------------------------------------------------------
// 存储模式与确认记录（<data_dir>/comment-storage.json）

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageMode {
    Sidecar,
    Inline,
}

impl StorageMode {
    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "sidecar" => Some(StorageMode::Sidecar),
            "inline" => Some(StorageMode::Inline),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FilePref {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<StorageMode>,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrefsFile {
    #[serde(default = "one_u32")]
    version: u32,
    #[serde(default)]
    files: HashMap<String, FilePref>,
}

fn one_u32() -> u32 {
    1
}

impl Default for PrefsFile {
    fn default() -> Self {
        Self { version: 1, files: HashMap::new() }
    }
}

/// 文档是否支持原文模式（HTML 注释）：仅可写的 Markdown 文档（不含 `.mdx`、`*.review.md` 及非 Markdown）
pub fn can_use_inline(doc: &Path) -> bool {
    if crate::review::is_review_doc(doc) {
        return false;
    }
    let (kind, _, readonly) = docs::kind_of(doc);
    kind == "markdown" && !readonly
}

fn load_prefs(paths: &Paths) -> PrefsFile {
    let p = paths.comment_storage_file();
    let Ok(bytes) = fs::read(&p) else { return PrefsFile::default() };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_prefs(paths: &Paths, prefs: &PrefsFile) -> Result<(), String> {
    let p = paths.comment_storage_file();
    let mut bytes = serde_json::to_vec_pretty(prefs).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    write_atomic(&p, &bytes).map_err(|e| format!("保存批注存储设置失败：{e}"))
}

pub fn get_file_pref(paths: &Paths, doc: &Path) -> Option<FilePref> {
    let key = path_key(&doc.to_string_lossy());
    load_prefs(paths).files.get(&key).cloned()
}

pub fn set_file_pref(paths: &Paths, doc: &Path, mode: Option<StorageMode>, confirmed: Option<bool>) -> Result<FilePref, String> {
    update_file_pref(paths, doc, |entry| {
        if let Some(m) = mode { entry.mode = Some(m); }
        if let Some(c) = confirmed { entry.confirmed = c; }
    })
}

pub fn remember_encoding(paths: &Paths, doc: &Path, encoding: Option<&str>) -> Result<(), String> {
    if can_use_inline(doc) && get_file_pref(paths, doc).and_then(|p| p.encoding).as_deref() != encoding {
        update_file_pref(paths, doc, |entry| entry.encoding = encoding.map(str::to_owned))?;
    }
    Ok(())
}

fn read_inline_doc(paths: &Paths, doc: &Path, encoding: Option<&str>) -> Result<DocData, String> {
    let pref = get_file_pref(paths, doc);
    let encoding = encoding.or_else(|| pref.as_ref().and_then(|p| p.encoding.as_deref()));
    let d = docs::read_merge_doc(&doc.to_string_lossy(), encoding)?.ok_or("文件已删除或移走")?;
    if d.bom && encoding.is_some_and(|enc| !enc.eq_ignore_ascii_case(&d.encoding)) {
        return Err(format!("文件 BOM 已变为 {}，请重新选择编码后再写入原文批注", d.encoding));
    }
    Ok(d)
}

fn update_file_pref(paths: &Paths, doc: &Path, edit: impl FnOnce(&mut FilePref)) -> Result<FilePref, String> {
    let _lock = acquire_meta_lock(paths, "prefs")?;
    let mut prefs = load_prefs(paths);
    let key = path_key(&doc.to_string_lossy());
    let entry = prefs.files.entry(key).or_insert_with(|| FilePref {
        path: crate::cli::path_string(doc),
        mode: None,
        confirmed: false,
        encoding: None,
        updated_at: 0,
    });
    entry.path = crate::cli::path_string(doc);
    edit(entry);
    entry.updated_at = now_ms();
    let out = entry.clone();
    save_prefs(paths, &prefs)?;
    Ok(out)
}

#[derive(Debug, Clone)]
pub struct ResolvedStorage {
    pub mode: StorageMode,
    pub explicit: bool,
    pub confirmed: bool,
    pub can_inline: bool,
}

/// 决定文档当前使用的存储模式：
/// 1. 非可写 Markdown 一律 `sidecar`；
/// 2. 文档有显式单文件偏好（`comment-storage.json`）→ 用该偏好；
/// 3. 否则自动识别：已有旁路文件 → `sidecar`；原文已有 `<!-- @postil` 注释 → `inline`；
/// 4. 两者都没有 → 用全局默认设置 `global_default`（默认 `sidecar`）。
pub fn resolve_storage(paths: &Paths, doc: &Path, global_default: StorageMode) -> ResolvedStorage {
    if !can_use_inline(doc) {
        return ResolvedStorage { mode: StorageMode::Sidecar, explicit: false, confirmed: false, can_inline: false };
    }
    let pref = get_file_pref(paths, doc);
    let confirmed = pref.as_ref().is_some_and(|p| p.confirmed);
    if let Some(m) = pref.as_ref().and_then(|p| p.mode) {
        return ResolvedStorage { mode: m, explicit: true, confirmed, can_inline: true };
    }
    let has_sidecar = comments::sidecar_path(doc).is_some_and(|p| p.is_file());
    let mode = if has_sidecar {
        StorageMode::Sidecar
    } else if doc.is_file() && docs::read_doc(&doc.to_string_lossy(), None).ok().is_some_and(|d| has_inline_comments(&d.text)) {
        StorageMode::Inline
    } else if history_file_path(paths, doc).is_file() && {
        let prior = load_history_file(paths, doc);
        !prior.known.is_empty() || !prior.history.is_empty()
    } {
        StorageMode::Inline
    } else {
        global_default
    };
    ResolvedStorage { mode, explicit: false, confirmed, can_inline: true }
}

// ---------------------------------------------------------------------------
// 本地锁（<data_dir>/locks/，不污染文档目录）

pub(crate) struct LocalLock(File);

impl Drop for LocalLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

fn acquire_lock_file(p: &Path) -> Result<LocalLock, String> {
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("无法创建锁目录：{e}"))?;
    }
    let end = Instant::now() + LOCK_WAIT;
    loop {
        match OpenOptions::new().read(true).write(true).create(true).truncate(false).open(p) {
            Ok(f) => match f.try_lock() {
                Ok(()) => return Ok(LocalLock(f)),
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Error(e)) => return Err(format!("无法锁定批注：{e}")),
            },
            Err(e) if matches!(e.raw_os_error(), Some(5) | Some(32)) || e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("无法锁定批注：{e}")),
        }
        if Instant::now() >= end {
            return Err("批注正被其他操作写入，等了 5 秒仍未完成，请稍后再试".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub(crate) fn acquire_doc_lock(paths: &Paths, doc: &Path) -> Result<LocalLock, String> {
    let key = path_key(&doc.to_string_lossy());
    let name = format!("doc-{:016x}.lock", fnv64(key.as_bytes()));
    acquire_lock_file(&paths.locks_dir().join(name))
}

fn acquire_meta_lock(paths: &Paths, name: &str) -> Result<LocalLock, String> {
    acquire_lock_file(&paths.locks_dir().join(format!("meta-{name}.lock")))
}

// ---------------------------------------------------------------------------
// 本地历史：AI 改文件时删掉的原文批注（PRD F4.3）

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub removed_at: String,
    pub reason: String,
    pub comment: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryFile {
    #[serde(default = "one_u32")]
    version: u32,
    #[serde(default)]
    path: String,
    /// 上次见到的原文批注：用来检测哪些批注在外部改文件时被删掉了
    #[serde(default)]
    known: Vec<Value>,
    /// 被外部移除、视为已处理的批注历史（最新的在前）
    #[serde(default)]
    history: Vec<HistoryEntry>,
    /// 审阅文件同步过的 AI 处理说明映射：`generated|cid` → 已同步正文（使原文模式下改处理说明也能幂等更新）
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    review_notes: HashMap<String, String>,
}

impl Default for HistoryFile {
    fn default() -> Self {
        Self { version: 1, path: String::new(), known: Vec::new(), history: Vec::new(), review_notes: HashMap::new() }
    }
}

fn history_file_path(paths: &Paths, doc: &Path) -> PathBuf {
    let key = path_key(&doc.to_string_lossy());
    paths.inline_history_dir().join(format!("{:016x}.json", fnv64(key.as_bytes())))
}

fn load_history_file(paths: &Paths, doc: &Path) -> HistoryFile {
    let p = history_file_path(paths, doc);
    let Ok(bytes) = fs::read(&p) else { return HistoryFile::default() };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_history_file(paths: &Paths, doc: &Path, hf: &HistoryFile) -> Result<(), String> {
    let p = history_file_path(paths, doc);
    if hf.known.is_empty() && hf.history.is_empty() && hf.review_notes.is_empty() {
        let _ = fs::remove_file(&p);
        return Ok(());
    }
    let mut bytes = serde_json::to_vec_pretty(hf).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    write_atomic(&p, &bytes).map_err(|e| format!("保存原文批注历史失败：{e}"))
}

pub fn load_history(paths: &Paths, doc: &Path) -> Vec<HistoryEntry> {
    load_history_file(paths, doc).history
}

/// 同步已知列表：
/// - `detect_removed = true`（打开文档 / 外部修改后重读）：把 previously known 中消失的注释记入本地历史，返回本次新增的历史条目；
/// - `detect_removed = false`（应用内主动修改、用户保存或迁移后）：直接更新 `known`，不记为外部移除。
pub(crate) fn sync_known_locked(paths: &Paths, doc: &Path, current: &[Value], detect_removed: bool) -> (Vec<HistoryEntry>, Vec<HistoryEntry>) {
    let mut hf = load_history_file(paths, doc);
    let cur_ids: HashSet<&str> = current.iter().filter_map(|c| c.get("id").and_then(Value::as_str)).collect();
    let mut newly = Vec::new();
    let mut changed = false;

    if detect_removed && !hf.known.is_empty() {
        let at = now_iso();
        for old in &hf.known {
            let Some(id) = old.get("id").and_then(Value::as_str) else { continue };
            if !cur_ids.contains(id) {
                // 避免同 id 重复堆叠：保留最新的一条移除记录
                hf.history.retain(|h| h.id != id);
                let entry = HistoryEntry {
                    id: id.to_string(),
                    removed_at: at.clone(),
                    reason: "removed-externally".into(),
                    comment: old.clone(),
                };
                newly.push(entry.clone());
                hf.history.insert(0, entry);
                changed = true;
            }
        }
        if hf.history.len() > HISTORY_MAX {
            hf.history.truncate(HISTORY_MAX);
            changed = true;
        }
    }

    // 已经重新出现在文档里的批注（例如恢复或外部放回）从已移除历史中消掉
    let before_len = hf.history.len();
    hf.history.retain(|h| !cur_ids.contains(h.id.as_str()));
    if hf.history.len() != before_len {
        changed = true;
    }

    let doc_str = crate::cli::path_string(doc);
    if hf.known != current || hf.path != doc_str {
        hf.path = doc_str;
        hf.known = current.to_vec();
        changed = true;
    }
    if changed {
        if let Err(e) = save_history_file(paths, doc, &hf) {
            crate::log_err!("{e}");
        }
    }
    (hf.history, newly)
}

/// 清除单条或全部原文批注历史记录（`id = None` 表示清空）
pub fn dismiss_history(paths: &Paths, doc: &Path, id: Option<&str>) -> Result<Vec<HistoryEntry>, String> {
    let _lock = acquire_doc_lock(paths, doc)?;
    let mut hf = load_history_file(paths, doc);
    match id {
        Some(target) => hf.history.retain(|h| h.id != target),
        None => hf.history.clear(),
    }
    save_history_file(paths, doc, &hf)?;
    Ok(hf.history)
}

/// 将草稿的批注状态与审阅文件作为同一次保存处理；文档锁也用于后台审阅同步。
pub fn save_with_history(paths: &Paths, req: &SaveReq) -> Result<docs::SaveRes, String> {
    let doc = Path::new(&req.path);
    if !can_use_inline(doc) || (!has_inline_comments(&req.text) && !history_file_path(paths, doc).is_file()) {
        return docs::save_doc(req);
    }
    let _lock = acquire_doc_lock(paths, doc)?;
    let list = parse(&req.text).into_iter().map(|p| p.comment).collect::<Vec<_>>();
    let mut rollback = None;
    let _side_lock = comments::try_lock_if_review_exists(doc)?;
    if let Some(rp) = crate::review::review_path(doc).filter(|p| p.is_file()) {
        if resolve_storage(paths, doc, StorageMode::Sidecar).mode == StorageMode::Inline {
            if let Some(old) = docs::read_merge_doc(&req.path, Some(&req.encoding))? {
                if req.force || req.expect.as_deref() == Some(&old.hash) {
                    let prior = parse(&old.text).into_iter().map(|p| p.comment).collect::<Vec<_>>();
                    let before = comments::status_map(&prior);
                    let removed = prior.into_iter().map(Value::Object).collect::<Vec<_>>();
                    let changes = comments::changes_between(&before, &list, &removed);
                    if !changes.is_empty() {
                        let previous = fs::read(&rp).map_err(|e| e.to_string())?;
                        if crate::review::mirror(doc, &changes)? {
                            let written = fs::read(&rp).map_err(|e| e.to_string())?;
                            rollback = Some((rp, previous, written));
                        }
                    }
                }
            }
        }
    }
    let result = docs::save_doc(req);
    if result.as_ref().is_ok_and(|r| r.status == "saved") {
        let current = list.into_iter().map(Value::Object).collect::<Vec<_>>();
        sync_known_locked(paths, doc, &current, false);
    } else if let Some((rp, previous, written)) = rollback {
        restore_bytes(&rp, Some(&previous), &docs::hash_bytes(&written))?;
    }
    result
}

// 仅回滚本次操作写出的版本，保留随后到达的外部变更。
fn restore_bytes(path: &Path, previous: Option<&[u8]>, written_hash: &str) -> Result<(), String> {
    let restored = if let Some(bytes) = previous {
        docs::write_version(path, bytes, Some(written_hash))?
    } else if docs::hash_bytes(&fs::read(path).map_err(|e| e.to_string())?) == written_hash {
        fs::remove_file(path).map_err(|e| e.to_string())?;
        true
    } else { false };
    if !restored { return Err("回滚期间文件又有修改，已保留最新内容，请核对后重试".into()); }
    Ok(())
}

/// 记录审阅文件在原文模式下同步过的处理说明正文（供下次修改同一说明时找到对应的消息）
pub(crate) fn get_review_note_body(paths: &Paths, doc: &Path, key: &str) -> Option<String> {
    load_history_file(paths, doc).review_notes.get(key).cloned()
}

pub(crate) fn set_review_note_body(paths: &Paths, doc: &Path, key: &str, body: &str) {
    let mut hf = load_history_file(paths, doc);
    hf.path = crate::cli::path_string(doc);
    hf.review_notes.insert(key.to_string(), body.to_string());
    if hf.review_notes.len() > 200 {
        let keys: Vec<String> = hf.review_notes.keys().take(hf.review_notes.len() - 200).cloned().collect();
        for k in keys {
            hf.review_notes.remove(&k);
        }
    }
    let _ = save_history_file(paths, doc, &hf);
}

// ---------------------------------------------------------------------------
// 文本转义与时间戳

/// 转义可能提前结束 HTML 注释的 `-->` 和 `--!>`（双射可逆，普通 `---` 与 `--` 原样保留）
pub fn escape_comment_text(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'-' && b.get(i + 1) == Some(&b'-') {
            let mut j = i + 2;
            let bang = b.get(j) == Some(&b'!');
            if bang {
                j += 1;
            }
            let slash_start = j;
            while b.get(j) == Some(&b'\\') {
                j += 1;
            }
            if b.get(j) == Some(&b'>') {
                out.push_str("--");
                if bang {
                    out.push('!');
                }
                for _ in slash_start..j {
                    out.push('\\');
                }
                out.push_str("\\>");
                i = j + 1;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 还原 `escape_comment_text` 的转义
pub fn unescape_comment_text(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'-' && b.get(i + 1) == Some(&b'-') {
            let mut j = i + 2;
            let bang = b.get(j) == Some(&b'!');
            if bang {
                j += 1;
            }
            let slash_start = j;
            while b.get(j) == Some(&b'\\') {
                j += 1;
            }
            if j > slash_start && b.get(j) == Some(&b'>') {
                out.push_str("--");
                if bang {
                    out.push('!');
                }
                for _ in slash_start..(j - 1) {
                    out.push('\\');
                }
                out.push('>');
                i = j + 1;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 当前本地时区偏移字符串（如 `+08:00` 或 `Z`）
fn local_tz_suffix() -> String {
    let iso = now_iso();
    if let Some(pos) = iso.rfind(['+', '-']) {
        if iso.len() - pos == 6 {
            return iso[pos..].to_string();
        }
    }
    "Z".into()
}

/// 宽松解析各种时间格式 → RFC 3339（供前端和排序统一使用）：
/// - `2026-11-20T10:30:00+08:00` / `...Z`：原样保留
/// - `2026-11-20 10:30` → `2026-11-20T10:30:00<本地时区>`
/// - `2026-11-20 10:30:12` → `2026-11-20T10:30:12<本地时区>`
/// - `2026-11-20` → `2026-11-20T00:00:00<本地时区>`
fn normalize_time(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if comments::parse_time(s).is_some() {
        // 统一把空格分隔换成 T
        let mut out = s.to_string();
        if out.as_bytes().get(10) == Some(&b' ') {
            out.replace_range(10..11, "T");
        }
        return Some(out);
    }
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = std::str::from_utf8(b.get(r)?).ok()?;
        if t.bytes().all(|c| c.is_ascii_digit()) { t.parse().ok() } else { None }
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, mo, d) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let tz = local_tz_suffix();
    if b.len() == 10 {
        return Some(format!("{y:04}-{mo:02}-{d:02}T00:00:00{tz}"));
    }
    if !matches!(b[10], b' ' | b'T' | b't') {
        return None;
    }
    if b.len() == 16 && b[13] == b':' {
        let (h, mi) = (digits(11..13)?, digits(14..16)?);
        if h <= 23 && mi <= 59 {
            return Some(format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:00{tz}"));
        }
        return None;
    }
    if b.len() == 19 && b[13] == b':' && b[16] == b':' {
        let (h, mi, sec) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
        if h <= 23 && mi <= 59 && sec <= 60 {
            return Some(format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{sec:02}{tz}"));
        }
    }
    None
}

/// RFC 3339 时间 → PRD §8.2 的可读本地时间 `YYYY-MM-DD HH:MM`
fn format_short_time(iso: &str) -> String {
    let s = iso.trim();
    if s.len() >= 16 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' && matches!(s.as_bytes()[10], b'T' | b't' | b' ') && s.as_bytes()[13] == b':' {
        // 如果本身就是本地时区（或者无时区），直接取前 16 位并把 T 换成空格
        let tz = local_tz_suffix();
        if s.ends_with(&tz) || comments::parse_time(s).is_none() {
            return format!("{} {}", &s[..10], &s[11..16]);
        }
        // 其他时区（如 Z）：换算到本机时区再显示
        if let Some(ms) = comments::parse_time(s) {
            let off_min = parse_tz_minutes(&tz).unwrap_or(0);
            let local_sec = (ms / 1000) + off_min * 60;
            let (days, rem) = (local_sec.div_euclid(86400), local_sec.rem_euclid(86400));
            let (y, mo, d) = civil_from_days(days);
            return format!("{y:04}-{mo:02}-{d:02} {:02}:{:02}", rem / 3600, rem % 3600 / 60);
        }
    }
    let _ = days_from_civil(1970, 1, 1);
    s.to_string()
}

fn parse_tz_minutes(tz: &str) -> Option<i64> {
    if tz == "Z" || tz == "z" {
        return Some(0);
    }
    let b = tz.as_bytes();
    if b.len() == 6 && matches!(b[0], b'+' | b'-') && b[3] == b':' {
        let h: i64 = tz[1..3].parse().ok()?;
        let m: i64 = tz[4..6].parse().ok()?;
        let v = h * 60 + m;
        return Some(if b[0] == b'+' { v } else { -v });
    }
    None
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m, d)
}

fn is_known_agent(name: &str) -> bool {
    let low = name.trim().to_ascii_lowercase();
    AGENT_NAMES.contains(&low.as_str())
}

fn parse_author_name(raw: &str) -> (String, &'static str) {
    let t = raw.trim();
    for suf in [" (AI)", "(AI)", "（AI）", " （AI）"] {
        if let Some(base) = t.strip_suffix(suf) {
            let b = base.trim();
            if !b.is_empty() {
                return (b.to_string(), "agent");
            }
        }
    }
    let kind = if is_known_agent(t) { "agent" } else { "human" };
    (t.to_string(), kind)
}

fn format_author_label(author: Option<&Value>) -> String {
    let name = author
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("我");
    let clean = name.replace([']', '\r', '\n'], " ");
    let is_agent = author.and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("agent");
    if is_agent && !is_known_agent(&clean) {
        format!("{clean} (AI)")
    } else {
        clean
    }
}

// ---------------------------------------------------------------------------
// 行切分与 Markdown 顶层块扫描

#[derive(Debug, Clone, Copy)]
struct LineInfo<'a> {
    start: usize,
    end: usize,
    /// 不含行尾符的内容
    text: &'a str,
}

fn split_lines_info(text: &str) -> Vec<LineInfo<'_>> {
    let mut out = Vec::new();
    let b = text.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        let eol_len = match b[i] {
            b'\r' if b.get(i + 1) == Some(&b'\n') => 2,
            b'\r' | b'\n' => 1,
            _ => 0,
        };
        if eol_len > 0 {
            out.push(LineInfo { start, end: i + eol_len, text: &text[start..i] });
            i += eol_len;
            start = i;
        } else {
            i += 1;
        }
    }
    if start < b.len() || out.is_empty() {
        out.push(LineInfo { start, end: b.len(), text: &text[start..] });
    }
    out
}

fn leading_spaces(s: &str) -> usize {
    s.bytes().take_while(|&c| c == b' ').count()
}

fn fence_open(line: &str) -> Option<(u8, usize)> {
    let sp = leading_spaces(line);
    if sp > 3 {
        return None;
    }
    let rest = &line[sp..];
    let ch = *rest.as_bytes().first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let n = rest.bytes().take_while(|&c| c == ch).count();
    if n < 3 {
        return None;
    }
    // 反引号围栏的 info 字符串不能包含反引号（CommonMark）
    if ch == b'`' && rest[n..].contains('`') {
        return None;
    }
    Some((ch, n))
}

fn fence_close(line: &str, ch: u8, min_n: usize) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let rest = &line[sp..];
    let n = rest.bytes().take_while(|&c| c == ch).count();
    n >= min_n && rest[n..].trim().is_empty()
}

fn is_atx_heading(line: &str) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let rest = &line[sp..];
    let n = rest.bytes().take_while(|&c| c == b'#').count();
    (1..=6).contains(&n) && (rest.len() == n || matches!(rest.as_bytes()[n], b' ' | b'\t'))
}

fn is_thematic_break(line: &str) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let t = line[sp..].trim();
    let Some(ch) = t.as_bytes().first().copied().filter(|c| matches!(c, b'-' | b'*' | b'_')) else {
        return false;
    };
    let mut cnt = 0;
    for b in t.bytes() {
        if b == ch {
            cnt += 1;
        } else if !matches!(b, b' ' | b'\t') {
            return false;
        }
    }
    cnt >= 3
}

fn is_table_sep(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || !t.contains('-') {
        return false;
    }
    let inner = t.strip_prefix('|').unwrap_or(t);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let cells: Vec<&str> = inner.split('|').collect();
    if cells.is_empty() || (cells.len() == 1 && !t.contains('|')) {
        return false;
    }
    cells.iter().all(|c| {
        let c = c.trim();
        let c = c.strip_prefix(':').unwrap_or(c);
        let c = c.strip_suffix(':').unwrap_or(c);
        !c.is_empty() && c.bytes().all(|b| b == b'-')
    })
}

fn is_list_start(line: &str) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let rest = &line[sp..];
    let b = rest.as_bytes();
    if b.len() >= 2 && matches!(b[0], b'-' | b'+' | b'*') && matches!(b[1], b' ' | b'\t') {
        return true;
    }
    let d = b.iter().take_while(|c| c.is_ascii_digit()).count();
    (1..=9).contains(&d) && b.get(d).is_some_and(|&c| c == b'.' || c == b')') && b.get(d + 1).is_some_and(|&c| c == b' ' || c == b'\t')
}

fn is_postil_comment_start(line: &str) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let Some(rest) = line[sp..].strip_prefix("<!--") else { return false };
    let rest = rest.trim_start_matches([' ', '\t']);
    let Some(after) = rest.get(..7).filter(|s| s.eq_ignore_ascii_case("@postil")).map(|_| &rest[7..]) else {
        return false;
    };
    after.is_empty() || after.starts_with([' ', '\t']) || after.starts_with("-->")
}

fn is_html_comment_start(line: &str) -> bool {
    let sp = leading_spaces(line);
    sp <= 3 && line[sp..].starts_with("<!--")
}

fn is_math_fence(line: &str) -> bool {
    let sp = leading_spaces(line);
    sp <= 3 && line[sp..].trim() == "$$"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlockKind {
    FrontMatter,
    PostilComment,
    HtmlComment,
    Fence,
    Math,
    Table,
    Blockquote,
    List,
    Heading,
    Paragraph,
    Other,
}

#[derive(Debug, Clone, Copy)]
struct BlockSpan {
    start_line: usize,
    end_line: usize,
    kind: BlockKind,
}

impl BlockSpan {
    fn is_content(&self) -> bool {
        matches!(
            self.kind,
            BlockKind::Fence | BlockKind::Math | BlockKind::Table | BlockKind::Blockquote | BlockKind::List | BlockKind::Heading | BlockKind::Paragraph | BlockKind::Other
        )
    }
}

fn scan_blocks(lines: &[LineInfo<'_>]) -> Vec<BlockSpan> {
    let mut out = Vec::new();
    let n = lines.len();
    let mut i = 0;

    // 1. 文件开头的 YAML front matter
    if n >= 2 && lines[0].text.trim_end() == "---" {
        if let Some(end) = (1..n).find(|&k| {
            let t = lines[k].text.trim_end();
            t == "---" || t == "..."
        }) {
            out.push(BlockSpan { start_line: 0, end_line: end + 1, kind: BlockKind::FrontMatter });
            i = end + 1;
        }
    }

    while i < n {
        let l = lines[i].text;
        if l.trim().is_empty() {
            i += 1;
            continue;
        }
        // 2. HTML 注释（Postil 批注注释或普通注释）
        if is_html_comment_start(l) {
            let postil = is_postil_comment_start(l);
            if let Some(end) = (i..n).find(|&k| lines[k].text.contains("-->")) {
                out.push(BlockSpan {
                    start_line: i,
                    end_line: end + 1,
                    kind: if postil { BlockKind::PostilComment } else { BlockKind::HtmlComment },
                });
                i = end + 1;
                continue;
            }
            // 未闭合的 HTML 注释：不吞掉后续文档
            out.push(BlockSpan { start_line: i, end_line: i + 1, kind: BlockKind::Other });
            i += 1;
            continue;
        }
        // 3. 围栏代码块
        if let Some((ch, min_n)) = fence_open(l) {
            let start = i;
            i += 1;
            while i < n && !fence_close(lines[i].text, ch, min_n) {
                i += 1;
            }
            if i < n {
                i += 1;
            }
            out.push(BlockSpan { start_line: start, end_line: i, kind: BlockKind::Fence });
            continue;
        }
        // 4. 独立公式块 $$ ... $$
        if is_math_fence(l) {
            let start = i;
            if let Some(end) = (i + 1..n).find(|&k| is_math_fence(lines[k].text)) {
                out.push(BlockSpan { start_line: start, end_line: end + 1, kind: BlockKind::Math });
                i = end + 1;
                continue;
            }
        }
        // 5. ATX 标题
        if is_atx_heading(l) {
            out.push(BlockSpan { start_line: i, end_line: i + 1, kind: BlockKind::Heading });
            i += 1;
            continue;
        }
        // 6. 分隔线
        if is_thematic_break(l) {
            out.push(BlockSpan { start_line: i, end_line: i + 1, kind: BlockKind::Other });
            i += 1;
            continue;
        }
        // 7. GFM 表格
        if i + 1 < n && l.contains('|') && is_table_sep(lines[i + 1].text) {
            let start = i;
            i += 2;
            while i < n {
                let t = lines[i].text;
                if t.trim().is_empty() || !t.contains('|') || is_html_comment_start(t) || fence_open(t).is_some() || is_atx_heading(t) {
                    break;
                }
                i += 1;
            }
            out.push(BlockSpan { start_line: start, end_line: i, kind: BlockKind::Table });
            continue;
        }
        // 8. 引用块
        if leading_spaces(l) <= 3 && l[leading_spaces(l)..].starts_with('>') {
            let start = i;
            i += 1;
            while i < n {
                let t = lines[i].text;
                if t.trim().is_empty() || is_html_comment_start(t) || fence_open(t).is_some() || is_atx_heading(t) {
                    break;
                }
                i += 1;
            }
            out.push(BlockSpan { start_line: start, end_line: i, kind: BlockKind::Blockquote });
            continue;
        }
        // 9. 列表（包含连续项及缩进续行）
        if is_list_start(l) {
            let start = i;
            i += 1;
            while i < n {
                let t = lines[i].text;
                if t.trim().is_empty() {
                    // 宽松列表：空行后面如果还是列表项或缩进块，仍属于同一顶层列表
                    let mut k = i + 1;
                    while k < n && lines[k].text.trim().is_empty() {
                        k += 1;
                    }
                    if k < n && (is_list_start(lines[k].text) || lines[k].text.starts_with("  ") || lines[k].text.starts_with('\t')) {
                        i = k;
                        continue;
                    }
                    break;
                }
                if is_html_comment_start(t) || fence_open(t).is_some() || is_atx_heading(t) || is_thematic_break(t) {
                    break;
                }
                i += 1;
            }
            out.push(BlockSpan { start_line: start, end_line: i, kind: BlockKind::List });
            continue;
        }
        // 10. 普通段落（遇到空行或会打断段落的块结束）
        let start = i;
        i += 1;
        while i < n {
            let t = lines[i].text;
            if t.trim().is_empty()
                || is_html_comment_start(t)
                || fence_open(t).is_some()
                || is_atx_heading(t)
                || is_math_fence(t)
                || (leading_spaces(t) <= 3 && t[leading_spaces(t)..].starts_with('>'))
                || is_list_start(t)
            {
                break;
            }
            if i + 1 < n && t.contains('|') && is_table_sep(lines[i + 1].text) {
                break;
            }
            // Setext 标题下划线属于本块最后一行
            let tr = t.trim();
            if !tr.is_empty() && (tr.bytes().all(|b| b == b'=') || tr.bytes().all(|b| b == b'-')) && leading_spaces(t) <= 3 {
                i += 1;
                break;
            }
            i += 1;
        }
        out.push(BlockSpan { start_line: start, end_line: i, kind: BlockKind::Paragraph });
    }
    out
}

/// 给定目标源码行（从 1 开始），返回应当插入 `<!-- @postil ... -->` 的 0 基行号（所属顶层块的首行）。
/// 绝不插进 front matter、表格行间、代码围栏或公式块内部。
pub fn find_insertion_line(text: &str, target_line_1based: u32) -> usize {
    let lines = split_lines_info(text);
    if lines.is_empty() {
        return 0;
    }
    let blocks = scan_blocks(&lines);
    let target = target_line_1based.saturating_sub(1) as usize;
    // 若落在某个正文块内：返回该顶层块的首行
    for b in &blocks {
        if target >= b.start_line && target < b.end_line {
            if b.is_content() {
                return b.start_line;
            }
            if b.kind == BlockKind::FrontMatter {
                // 绝不插在 front matter 之前：放到 front matter 后面的第一个正文块前（或紧跟 front matter 之后）
                return blocks.iter().find(|x| x.start_line >= b.end_line && x.is_content()).map(|x| x.start_line).unwrap_or(b.end_line);
            }
            // 落在已有批注注释上：顺延到它后面紧跟的正文块前
            if let Some(next) = blocks.iter().find(|x| x.start_line >= b.end_line && x.is_content()) {
                return next.start_line;
            }
        }
    }
    // 落在空行或越界：取其后最近的正文块，没有则取文件末尾
    if let Some(next) = blocks.iter().find(|x| x.start_line >= target && x.is_content()) {
        return next.start_line;
    }
    lines.len()
}

/// 把 Markdown 文本中所有 `<!-- @postil ... -->` 注释的内容替换为空格（保留 `\n` 不改变任何行号），
/// 供命令行 `postil review` 按原文搜索位置时跳过注释本身
pub fn mask_postil_comments(text: &str) -> String {
    let lines = split_lines_info(text);
    let blocks = scan_blocks(&lines);
    let mut masked: Vec<(usize, usize)> = blocks
        .iter()
        .filter(|b| b.kind == BlockKind::PostilComment)
        .map(|b| (lines[b.start_line].start, lines[b.end_line - 1].end))
        .collect();
    if masked.is_empty() {
        return text.to_string();
    }
    masked.sort_by_key(|r| r.0);
    let mut out = String::with_capacity(text.len());
    let mut cur = 0;
    for (a, b) in masked {
        if a > cur {
            out.push_str(&text[cur..a]);
        }
        for ch in text[a..b].chars() {
            out.push(if ch == '\n' || ch == '\r' { ch } else { ' ' });
        }
        cur = b;
    }
    if cur < text.len() {
        out.push_str(&text[cur..]);
    }
    out
}

/// 快速判断 Markdown 文本中是否包含至少一条有效的 `<!-- @postil ... -->` 批注
pub fn has_inline_comments(text: &str) -> bool {
    if !text.contains("@postil") && !text.to_ascii_lowercase().contains("@postil") {
        return false;
    }
    let lines = split_lines_info(text);
    scan_blocks(&lines).iter().any(|b| b.kind == BlockKind::PostilComment)
}

// ---------------------------------------------------------------------------
// 解析 `<!-- @postil ... -->`

#[derive(Debug, Clone)]
pub struct ParsedBlock {
    pub byte_start: usize,
    pub byte_end: usize,
    pub line_end: usize,
    /// 所属顶层块的 1 基首行（`scope=document` 或文件末尾无后续块时为 None）
    pub attached_line: Option<u32>,
    #[cfg(test)]
    pub had_id: bool,
    pub extra_attrs: Vec<(String, String)>,
    pub comment: Map<String, Value>,
}

/// 解析首行中的 `key=value` 字段（支持双引号/单引号包裹的值），遇到 `[`（单行消息）或非 `k=v` 时停止并返回剩余字符串
fn parse_header_attrs(raw: &str) -> (Vec<(String, String)>, &str) {
    let mut attrs = Vec::new();
    let mut rest = raw.trim_start_matches([' ', '\t']);
    while !rest.is_empty() {
        if rest.starts_with('[') {
            break;
        }
        // 读取 key（ASCII 字母、数字、_、-）
        let klen = rest.bytes().take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')).count();
        if klen == 0 || rest.as_bytes().get(klen) != Some(&b'=') {
            break;
        }
        let key = rest[..klen].to_string();
        let after_eq = &rest[klen + 1..];
        let (val, next) = if let Some(q) = after_eq.as_bytes().first().copied().filter(|&c| c == b'"' || c == b'\'') {
            let mut i = 1;
            let mut v = String::new();
            let ab = after_eq.as_bytes();
            while i < ab.len() {
                if ab[i] == b'\\' && i + 1 < ab.len() {
                    let ch = after_eq[i + 1..].chars().next().unwrap();
                    v.push(ch);
                    i += 1 + ch.len_utf8();
                } else if ab[i] == q {
                    i += 1;
                    break;
                } else {
                    let ch = after_eq[i..].chars().next().unwrap();
                    v.push(ch);
                    i += ch.len_utf8();
                }
            }
            (v, &after_eq[i..])
        } else {
            let vlen = after_eq.bytes().take_while(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n')).count();
            (after_eq[..vlen].to_string(), &after_eq[vlen..])
        };
        attrs.push((key, val));
        rest = next.trim_start_matches([' ', '\t']);
    }
    (attrs, rest)
}

/// 解析形如 `[作者 2026-11-20 10:30] 正文` 或 `[作者] 正文` 的行；返回 `(作者名, human|agent, Option<RFC3339>, 正文)`
fn parse_bracket_entry(line: &str) -> Option<(String, &'static str, Option<String>, String)> {
    let t = line.trim_start();
    let after = t.strip_prefix('[')?;
    let close = after.find(']')?;
    let inside = after[..close].trim();
    if inside.is_empty() {
        return None;
    }
    // 排除 Markdown 复选框 `[ ]`/`[x]` 与行内链接 `[text](url)`
    let tail = &after[close + 1..];
    if tail.starts_with('(') {
        return None;
    }
    if matches!(inside, "x" | "X") && tail.trim_start().is_empty() {
        return None;
    }
    // 从末尾尝试拆出日期时间（优先带时间，其次纯日期）
    let mut author_raw = inside;
    let mut time_iso = None;
    let bytes = inside.as_bytes();
    // 找最后一个形如 ` YYYY-MM-DD` 的起点
    for (idx, _) in inside.match_indices(' ') {
        let cand = inside[idx + 1..].trim();
        if cand.len() >= 10 && cand.as_bytes().get(4) == Some(&b'-') && cand.as_bytes().get(7) == Some(&b'-') {
            if let Some(iso) = normalize_time(cand) {
                author_raw = inside[..idx].trim();
                time_iso = Some(iso);
                break;
            }
        }
    }
    let _ = bytes;
    if author_raw.is_empty() {
        return None;
    }
    let (name, kind) = parse_author_name(author_raw);
    let body = tail.strip_prefix(' ').unwrap_or(tail.trim_start()).to_string();
    Some((name, kind, time_iso, body))
}

fn parse_element_spec(raw: &str) -> Option<Value> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let mut parts = raw.splitn(2, |c: char| c.is_whitespace());
    let ty = parts.next()?.trim();
    let rest = parts.next().unwrap_or("").trim();
    let (attrs, _) = parse_header_attrs(rest);
    let get = |k: &str| attrs.iter().find(|(ak, _)| ak.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str());
    match ty {
        "table-cell" => {
            let row: u64 = get("row")?.parse().ok()?;
            let col: u64 = get("col")?.parse().ok()?;
            let mut m = Map::new();
            m.insert("type".into(), json!("table-cell"));
            m.insert("row".into(), json!(row));
            m.insert("col".into(), json!(col));
            if let Some(t) = get("text") {
                m.insert("text".into(), json!(unescape_comment_text(t)));
            }
            Some(Value::Object(m))
        }
        ty if crate::comments::diagram_element_label(ty).is_some() => {
            let id = get("id")?;
            let mut m = Map::new();
            m.insert("type".into(), json!(ty));
            m.insert("id".into(), json!(unescape_comment_text(id)));
            if let Some(t) = get("text") {
                m.insert("text".into(), json!(unescape_comment_text(t)));
            }
            Some(Value::Object(m))
        }
        _ => None,
    }
}

/// 生成确定的缺失 ID（`c_A` + 13 位 Crockford Base32）：同一文件重复读取保持 ID 稳定
fn synthetic_id(seed: &str) -> String {
    const B32: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut h = fnv64(seed.as_bytes());
    let mut s = String::from("c_A");
    for _ in 0..13 {
        s.push(B32[(h % 32) as usize] as char);
        h /= 32;
    }
    s
}

/// 解析文档中的所有 `<!-- @postil ... -->` 批注块
pub fn parse(text: &str) -> Vec<ParsedBlock> {
    if !has_inline_comments(text) {
        return Vec::new();
    }
    let lines = split_lines_info(text);
    let blocks = scan_blocks(&lines);
    let mut out = Vec::new();
    let mut used_ids: HashSet<String> = HashSet::new();
    let elements = std::cell::OnceCell::new();


    // 计算每个 PostilComment 块后面紧跟的正文块
    for (bi, blk) in blocks.iter().enumerate() {
        if blk.kind != BlockKind::PostilComment {
            continue;
        }
        let byte_start = lines[blk.start_line].start;
        let line_end = lines[blk.end_line - 1].end;
        let raw = &text[byte_start..line_end];
        let Some(open_pos) = raw.find("<!--") else { continue };
        let Some(close_pos) = raw[open_pos + 4..].find("-->") else { continue };
        let close_end = open_pos + 4 + close_pos + 3;
        let byte_end = if raw[close_end..].trim_end_matches(['\r', '\n']).is_empty() {
            line_end
        } else {
            byte_start + close_end
        };
        let inner = &raw[open_pos + 4..open_pos + 4 + close_pos];

        let mut inner_lines: Vec<&str> = split_lines_info(inner).iter().map(|l| l.text).collect();
        if inner_lines.is_empty() {
            continue;
        }
        let first = inner_lines.remove(0);
        let first_trimmed = first.trim_start();
        let after_tag = if first_trimmed.as_bytes().get(..7).is_some_and(|b| b.eq_ignore_ascii_case(b"@postil")) {
            &first_trimmed[7..]
        } else {
            continue;
        };

        let (attrs, first_rest) = parse_header_attrs(after_tag);
        let mut id: Option<String> = None;
        let mut kind: Option<String> = None;
        let mut priority: Option<String> = None;
        let mut status: Option<String> = None;
        let mut scope: Option<String> = None;
        let mut extra_attrs: Vec<(String, String)> = Vec::new();
        let mut metadata = None;

        for (k, v) in attrs {
            match k.to_ascii_lowercase().as_str() {
                "id" => {
                    let t = v.trim();
                    if !t.is_empty() && t.len() <= 128 {
                        id = Some(t.to_string());
                    }
                }
                "kind" => {
                    let low = v.to_ascii_lowercase();
                    if matches!(low.as_str(), "comment" | "suggestion" | "question") {
                        kind = Some(low);
                    }
                }
                "priority" => {
                    let low = v.to_ascii_lowercase();
                    if matches!(low.as_str(), "must" | "should" | "could") {
                        priority = Some(low);
                    }
                }
                "status" => {
                    let low = v.to_ascii_lowercase();
                    if matches!(low.as_str(), "open" | "resolved") {
                        status = Some(low);
                    }
                }
                "scope" => {
                    let low = v.to_ascii_lowercase();
                    if matches!(low.as_str(), "range" | "block" | "document" | "element") {
                        scope = Some(low);
                    }
                }
                "meta-b64" => {
                    metadata = STANDARD.decode(&v).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
                }
                _ => extra_attrs.push((k, v)),
            }
        }

        // 若单行写法在首行头部后面直接跟了正文或 `[作者 ...]`，把它拼回待解析行列表头部
        let mut body_lines: Vec<&str> = Vec::with_capacity(inner_lines.len() + 1);
        if !first_rest.trim().is_empty() {
            body_lines.push(first_rest.trim());
        }
        body_lines.extend(inner_lines);

        // 去掉末尾纯空白行（多行注释的 `-->` 单独占一行时会留下一个空行）
        while body_lines.last().is_some_and(|l| l.trim().is_empty()) {
            body_lines.pop();
        }

        let mut quote: Option<String> = None;
        let mut replace: Option<String> = None;
        let mut element: Option<Value> = None;
        let mut resolution: Option<Value> = None;
        let mut messages: Vec<(String, &'static str, Option<String>, Vec<String>)> = Vec::new();

        #[derive(Clone, Copy)]
        enum Field {
            None,
            Quote,
            Replace,
            Resolved,
            Msg,
        }
        let mut cur = Field::None;
        let mut res_by: Option<(String, &'static str)> = None;
        let mut res_at: Option<String> = None;
        let mut res_note: Vec<String> = Vec::new();

        for raw_line in body_lines {
            let trimmed_start = raw_line.trim_start();
            // 检查是否开始了一个元数据字段或新消息（按字节匹配 ASCII 前缀，避免切到多字节 UTF-8 字符中间）
            let prefix_ci = |p: &str| -> Option<&str> {
                if trimmed_start.as_bytes().get(..p.len()).is_some_and(|b| b.eq_ignore_ascii_case(p.as_bytes())) {
                    Some(&trimmed_start[p.len()..])
                } else {
                    None
                }
            };

            let in_thread = !messages.is_empty();
            if !in_thread {
                if let Some(after) = prefix_ci("quote:").filter(|_| !raw_line.starts_with("  ")) {
                    let v = after.strip_prefix(' ').unwrap_or(after.trim_start());
                    quote = Some(unescape_comment_text(v));
                    cur = Field::Quote;
                    continue;
                }
                if let Some(after) = prefix_ci("replace-json:").filter(|_| !raw_line.starts_with("  ")) {
                    if let Ok(s) = serde_json::from_str::<String>(after.trim()) {
                        replace = Some(unescape_comment_text(&s));
                    } else {
                        replace = Some(unescape_comment_text(after.trim()));
                    }
                    cur = Field::None;
                    continue;
                }
                if let Some(after) = prefix_ci("replace:").filter(|_| !raw_line.starts_with("  ")) {
                    let v = after.strip_prefix(' ').unwrap_or(after);
                    replace = Some(unescape_comment_text(v));
                    cur = Field::Replace;
                    continue;
                }
                if let Some(after) = prefix_ci("element:").filter(|_| !raw_line.starts_with("  ")) {
                    element = parse_element_spec(after);
                    cur = Field::None;
                    continue;
                }
            }

            // `resolved:` 可出现在线程前或线程后
            if let Some(after) = prefix_ci("resolved:").filter(|_| !raw_line.starts_with("  ")) {
                let v = after.trim();
                if let Some((name, a_kind, t_iso, note)) = parse_bracket_entry(v) {
                    res_by = Some((name, a_kind));
                    res_at = t_iso;
                    res_note = if note.is_empty() { Vec::new() } else { vec![unescape_comment_text(&note)] };
                } else if !v.is_empty() {
                    res_by = None;
                    res_at = None;
                    res_note = vec![unescape_comment_text(v)];
                } else {
                    res_by = None;
                    res_at = None;
                    res_note = Vec::new();
                }
                cur = Field::Resolved;
                continue;
            }

            // 新一条 `[作者 时间] 正文`（顶格或 1 格缩进；2 格缩进属于上一字段/消息的续行）
            if !raw_line.starts_with("  ") && !raw_line.starts_with('\t') {
                if let Some((name, a_kind, t_iso, body)) = parse_bracket_entry(raw_line) {
                    messages.push((name, a_kind, t_iso, vec![unescape_comment_text(&body)]));
                    cur = Field::Msg;
                    continue;
                }
            }

            // 续行或无作者前缀的自由正文
            let cont_line = raw_line.strip_prefix("  ").unwrap_or(raw_line);
            match cur {
                Field::Quote => {
                    if raw_line.starts_with("  ") {
                        if let Some(q) = &mut quote {
                            q.push('\n');
                            q.push_str(&unescape_comment_text(cont_line));
                        }
                    } else if !trimmed_start.is_empty() {
                        // 无 `[作者]` 的手写正文
                        messages.push(("外部".into(), "human", None, vec![unescape_comment_text(trimmed_start)]));
                        cur = Field::Msg;
                    }
                }
                Field::Replace => {
                    if raw_line.starts_with("  ") {
                        if let Some(r) = &mut replace {
                            r.push('\n');
                            r.push_str(&unescape_comment_text(cont_line));
                        }
                    } else if !trimmed_start.is_empty() {
                        messages.push(("外部".into(), "human", None, vec![unescape_comment_text(trimmed_start)]));
                        cur = Field::Msg;
                    }
                }
                Field::Resolved => {
                    if raw_line.starts_with("  ") {
                        res_note.push(unescape_comment_text(cont_line));
                    } else if !trimmed_start.is_empty() {
                        messages.push(("外部".into(), "human", None, vec![unescape_comment_text(trimmed_start)]));
                        cur = Field::Msg;
                    }
                }
                Field::Msg => {
                    if let Some(last) = messages.last_mut() {
                        last.3.push(unescape_comment_text(cont_line));
                    }
                }
                Field::None => {
                    if !trimmed_start.is_empty() {
                        messages.push(("外部".into(), "human", None, vec![unescape_comment_text(trimmed_start)]));
                        cur = Field::Msg;
                    }
                }
            }
        }

        // 关联到紧随其后的正文顶层块（跳过连续的 PostilComment 块）
        let next_content = blocks[bi + 1..].iter().find(|b| b.kind != BlockKind::PostilComment && b.kind != BlockKind::HtmlComment);
        let attached = next_content.filter(|b| b.is_content());

        let final_scope = scope.unwrap_or_else(|| {
            if element.is_some() {
                "element".into()
            } else if quote.is_some() {
                "range".into()
            } else if attached.is_none() {
                "document".into()
            } else {
                "block".into()
            }
        });

        let final_kind = kind.unwrap_or_else(|| if replace.is_some() { "suggestion".into() } else { "comment".into() });
        let final_status = status.unwrap_or_else(|| if res_by.is_some() || !res_note.is_empty() { "resolved".into() } else { "open".into() });

        #[cfg(test)]
        let had_id = id.is_some();
        let final_id = match id {
            Some(mut x) => {
                // 防止手写重复 id 互相覆盖：如重复则补后缀
                if used_ids.contains(&x) {
                    let mut n = 2;
                    while used_ids.contains(&format!("{x}_{n}")) {
                        n += 1;
                    }
                    x = format!("{x}_{n}");
                }
                x
            }
            None => {
                let mut instance = 1;
                let seed = format!(
                    "1\n{final_scope}\n{final_kind}\n{}\n{}",
                    quote.as_deref().unwrap_or(""),
                    messages.first().map(|m| m.3.join("\n")).unwrap_or_default()
                );
                let mut cand = synthetic_id(&seed);
                while used_ids.contains(&cand) {
                    instance += 1;
                    cand = synthetic_id(&format!("{seed}\n{instance}"));
                }
                cand
            }
        };
        used_ids.insert(final_id.clone());

        // 若缺少消息但有正文：至少补一条空消息以符合数据模型
        let authored_times: Vec<_> = messages.iter().map(|m| m.2.is_some()).collect();
        if messages.is_empty() {
            messages.push(("外部".into(), "human", None, vec![String::new()]));
        }

        let default_at = messages
            .iter()
            .find_map(|m| m.2.clone())
            .or_else(|| res_at.clone())
            .unwrap_or_else(|| format!("1970-01-01T00:00:00{}", local_tz_suffix()));

        let mut thread_vals = Vec::with_capacity(messages.len());
        let mut latest_at = default_at.clone();
        for (mi, (name, a_kind, t_iso, lines_vec)) in messages.into_iter().enumerate() {
            let mut body = lines_vec.join("\n");
            // 仅去掉因首行后紧接空行导致的多余尾空行，但保留普通文本
            while body.ends_with('\n') && body.trim().is_empty() {
                body.pop();
            }
            let at = t_iso.unwrap_or_else(|| default_at.clone());
            if comments::parse_time(&at) >= comments::parse_time(&latest_at) {
                latest_at = at.clone();
            }
            let mid = format!("m_{}_{mi}", &final_id[..final_id.floor_char_boundary(final_id.len().min(64))]);
            thread_vals.push(json!({
                "id": mid,
                "author": { "name": name, "kind": a_kind },
                "at": at,
                "body": body,
            }));
        }

        if final_status == "resolved" && (res_by.is_some() || res_at.is_some() || !res_note.is_empty()) {
            let mut r = Map::new();
            if let Some((name, a_kind)) = res_by {
                r.insert("by".into(), json!({ "name": name, "kind": a_kind }));
            }
            if let Some(at) = res_at {
                if comments::parse_time(&at) >= comments::parse_time(&latest_at) {
                    latest_at = at.clone();
                }
                r.insert("at".into(), json!(at));
            }
            let note = res_note.join("\n").trim().to_string();
            if !note.is_empty() {
                r.insert("note".into(), json!(note));
            }
            resolution = Some(Value::Object(r));
        }

        let created_at = thread_vals.first().and_then(|m| m.get("at")).and_then(Value::as_str).unwrap_or(&default_at).to_string();

        let (attached_line, anchor_val) = if final_scope == "document" {
            (None, Value::Null)
        } else {
            let ln = attached.map(|b| b.start_line as u32 + 1);
            let end_ln = attached.map(|b| b.end_line as u32);
            let heading = ln.and_then(|l| crate::review::heading_at(text, l));
            // 表格单元格 / Mermaid 元素若未单独写 text，沿用 quote 作为元素文字
            if let Some(Value::Object(ref mut em)) = element {
                if !em.contains_key("text") {
                    if let Some(q) = &quote {
                        em.insert("text".into(), json!(q));
                    }
                }
            }
            let mut an = Map::new();
            an.insert("quote".into(), json!(quote.unwrap_or_default()));
            an.insert("prefix".into(), json!(""));
            an.insert("suffix".into(), json!(""));
            if let Some(l) = ln {
                an.insert("line".into(), json!(l));
                an.insert("endLine".into(), json!(end_ln.unwrap_or(l).max(l)));
            }
            an.insert("heading".into(), heading.map(Value::String).unwrap_or(Value::Null));
            if let Some(b) = attached {
                an.insert("inlineBlock".into(), json!(block_key(&lines, b)));
                an.insert("inlineFirstLine".into(), json!(lines[b.start_line].text.trim().chars().take(160).collect::<String>()));
            }
            an.insert("blockHash".into(), Value::Null);
            an.insert("element".into(), element.unwrap_or(Value::Null));
            (ln, Value::Object(an))
        };

        let suggestion_val = if final_kind == "suggestion" {
            json!({ "replace": replace.unwrap_or_default() })
        } else {
            Value::Null
        };

        let mut c = Map::new();
        c.insert("id".into(), json!(final_id));
        c.insert("kind".into(), json!(final_kind));
        c.insert("priority".into(), priority.map(Value::String).unwrap_or(Value::Null));
        c.insert("status".into(), json!(final_status));
        c.insert("scope".into(), json!(final_scope));
        c.insert("anchor".into(), anchor_val);
        c.insert("suggestion".into(), suggestion_val);
        c.insert("resolution".into(), resolution.unwrap_or(Value::Null));
        c.insert("thread".into(), Value::Array(thread_vals));
        c.insert("createdAt".into(), json!(created_at));
        c.insert("updatedAt".into(), json!(latest_at));

        if let Some(meta) = &metadata { restore_metadata(&mut c, meta, &authored_times); }
        let anchor = &mut c["anchor"];
        if let Some(kind) = crate::element_loc::chart_kind(anchor) {
            let hit = attached.and_then(|b| {
                let charts = elements.get_or_init(|| crate::element_loc::Elements::parse(text, false));
                charts.attached_chart(kind, b.start_line + 1, b.end_line, anchor)
            });
            if let Some(chart) = hit {
                anchor["line"] = json!(chart.start);
                anchor["endLine"] = json!(chart.end);
                anchor["chartOffset"] = json!(chart.start - attached_line.unwrap() as usize);
            } else if let Some(a) = anchor.as_object_mut() {
                a.remove("line");
                a.remove("endLine");
            }
        }
        out.push(ParsedBlock {
            byte_start,
            byte_end,
            line_end: blk.end_line,
            attached_line,
            #[cfg(test)]
            had_id,
            extra_attrs,
            comment: comments::normalize(c),
        });
    }
    out
}

// ---------------------------------------------------------------------------
// 序列化单条批注 → `<!-- @postil ... -->`

fn quote_attr_val(v: &str) -> String {
    if v.is_empty() || v.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'') {
        format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        v.to_string()
    }
}

fn push_multiline(out: &mut Vec<String>, prefix: &str, value: &str) {
    let esc = escape_comment_text(value);
    let mut lines = esc.split('\n');
    let first = lines.next().unwrap_or("");
    if first.is_empty() {
        out.push(prefix.trim_end().to_string());
    } else {
        out.push(format!("{prefix}{first}"));
    }
    for l in lines {
        out.push(format!("  {l}"));
    }
}

fn extras(value: &Value, visible: &[&str]) -> Map<String, Value> {
    value.as_object().into_iter().flatten().filter(|(key, _)| !visible.contains(&key.as_str()))
        .map(|(k, v)| (k.clone(), v.clone())).collect()
}

fn inline_metadata(c: &Map<String, Value>) -> Value {
    let mut meta = extras(&Value::Object(c.clone()), &["id", "kind", "status", "priority", "scope", "anchor", "suggestion", "resolution", "thread"]);
    if c.get("anchor").is_some_and(Value::is_object) {
        let mut anchor = extras(&c["anchor"], &["quote", "element", "line", "endLine", "heading", "inlineBlock", "inlineFirstLine"]);
        let elem = extras(&c["anchor"]["element"], &["type", "text", "row", "col", "id"]);
        if !elem.is_empty() { anchor.insert("element".into(), Value::Object(elem)); }
        meta.insert("anchor".into(), Value::Object(anchor));
    }
    if c.get("suggestion").is_some_and(Value::is_object) {
        meta.insert("suggestion".into(), Value::Object(extras(&c["suggestion"], &["replace"])));
    }
    if c.get("resolution").is_some_and(Value::is_object) {
        meta.insert("resolution".into(), Value::Object(extras(&c["resolution"], &["note"])));
    }
    if let Some(thread) = c.get("thread").and_then(Value::as_array) {
        let messages = thread.iter().map(|m| {
            json!({
                "fields": extras(m, &["body"]),
                "bodyHash": fnv64(m["body"].as_str().unwrap_or("").as_bytes()).to_string(),
            })
        }).collect();
        meta.insert("thread".into(), Value::Array(messages));
    }
    Value::Object(meta)
}

fn merge_extras(target: &mut Value, fields: Map<String, Value>) {
    if let Some(obj) = target.as_object_mut() { obj.extend(fields); }
}

fn restore_metadata(c: &mut Map<String, Value>, meta: &Value, authored_times: &[bool]) {
    let mut top = extras(meta, &["id", "kind", "status", "priority", "scope", "anchor", "resolution", "suggestion", "thread"]);
    // AI 可以直接追加回复或改解决时间，取可读线程与原始时间中较新者。
    if let Some(at) = top.get("updatedAt").and_then(Value::as_str) {
        if comments::parse_time(at) < comments::parse_time(c["updatedAt"].as_str().unwrap_or("")) {
            top.remove("updatedAt");
        }
    }
    c.extend(top);
    if let Some(anchor) = c.get_mut("anchor").filter(|a| a.is_object()) {
        merge_extras(anchor, extras(&meta["anchor"], &["quote", "element", "line", "endLine", "heading", "inlineBlock", "inlineFirstLine"]));
        merge_extras(&mut anchor["element"], extras(&meta["anchor"]["element"], &["type", "text", "row", "col", "id"]));
    }
    if let Some(s) = c.get_mut("suggestion") { merge_extras(s, extras(&meta["suggestion"], &["replace"])); }
    if let Some(r) = c.get_mut("resolution").filter(|r| r.is_object()) {
        let old = &meta["resolution"];
        merge_extras(r, extras(old, &["note", "at", "by"]));
        if same_stamp(&r["at"], &old["at"]) && old["at"].is_string() { r["at"] = old["at"].clone(); }
        if old["by"].is_object() && format_author_label(Some(&r["by"])) == format_author_label(Some(&old["by"])) { r["by"] = old["by"].clone(); }
    }
    if let (Some(thread), Some(saved)) = (c.get_mut("thread").and_then(Value::as_array_mut), meta["thread"].as_array()) {
        if saved.is_empty() && authored_times.is_empty() {
            thread.clear();
            return;
        }
        let mut used = HashSet::new();
        for (i, m) in thread.iter_mut().enumerate() {
            let has_time = authored_times.get(i) == Some(&true);
            let compatible = |record: &Value| {
                let old = &record["fields"];
                format_author_label(Some(&old["author"])) == format_author_label(Some(&m["author"]))
                    && ((!has_time && old["at"].is_null()) || same_stamp(&old["at"], &m["at"]))
            };
            let hash = fnv64(m["body"].as_str().unwrap_or("").as_bytes()).to_string();
            let mut same_body = saved.iter().enumerate().filter(|(j, record)| {
                !used.contains(j) && record["bodyHash"] == hash
                    && format_author_label(Some(&record["fields"]["author"])) == format_author_label(Some(&m["author"]))
            });
            let first = same_body.next();
            let unique = first.filter(|_| same_body.next().is_none());
            let matched = unique.or_else(|| saved.iter().enumerate().find(|(j, record)| {
                !used.contains(j) && compatible(record) && record["bodyHash"] == hash
            })).or_else(|| saved.get(i).filter(|record| !used.contains(&i) && compatible(record)).map(|record| (i, record)));
            if let Some((j, record)) = matched {
                used.insert(j);
                let old = &record["fields"];
                let time_unchanged = same_stamp(&old["at"], &m["at"]);
                merge_extras(m, extras(old, &["body", "at"]));
                if !has_time && old.get("at").is_none() {
                    if let Some(obj) = m.as_object_mut() { obj.remove("at"); }
                } else if time_unchanged && old["at"].is_string() {
                    m["at"] = old["at"].clone();
                }
            }
        }
    }
}

fn same_stamp(a: &Value, b: &Value) -> bool {
    a.as_str().map(format_short_time) == b.as_str().map(format_short_time)
}

/// 把一条批注序列化为 `<!-- @postil ... -->` 注释块（不含末尾换行，行间用 `eol` 拼接）
pub fn format_comment(c: &Map<String, Value>, extra_attrs: &[(String, String)], eol: &str) -> String {
    let s_of = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("");
    let id = s_of("id");
    let kind = match s_of("kind") {
        "suggestion" => "suggestion",
        "question" => "question",
        _ => "comment",
    };
    let status = if s_of("status") == "resolved" { "resolved" } else { "open" };
    let scope = match s_of("scope") {
        "block" => "block",
        "document" => "document",
        "element" => "element",
        _ => "range",
    };
    let prio = c.get("priority").and_then(Value::as_str).filter(|p| matches!(*p, "must" | "should" | "could"));
    let an = c.get("anchor").and_then(Value::as_object);
    let quote = an.and_then(|a| a.get("quote")).and_then(Value::as_str).unwrap_or("");

    let mut head = format!("<!-- @postil id={} kind={kind}", quote_attr_val(id));
    if let Some(p) = prio {
        head.push_str(&format!(" priority={p}"));
    }
    head.push_str(&format!(" status={status}"));
    if scope != "range" || quote.is_empty() {
        head.push_str(&format!(" scope={scope}"));
    }
    for (k, v) in extra_attrs {
        head.push_str(&format!(" {k}={}", quote_attr_val(v)));
    }

    // 旧版本将未知首行属性原样保留，不会把可选元数据当成讨论消息。
    head.push_str(" meta-b64=");
    head.push_str(&STANDARD.encode(inline_metadata(c).to_string()));
    let mut lines = vec![head];

    if scope == "element" {
        if let Some(elem) = an.and_then(|a| a.get("element")).and_then(Value::as_object) {
            let ty = elem.get("type").and_then(Value::as_str).unwrap_or("");
            match ty {
                "table-cell" => {
                    let row = elem.get("row").and_then(Value::as_u64).unwrap_or(0);
                    let col = elem.get("col").and_then(Value::as_u64).unwrap_or(0);
                    lines.push(format!("element: table-cell row={row} col={col}"));
                }
                ty if crate::comments::diagram_element_label(ty).is_some() => {
                    let eid = elem.get("id").and_then(Value::as_str).unwrap_or("");
                    let etext = elem.get("text").and_then(Value::as_str).unwrap_or("");
                    if !etext.is_empty() && etext != quote {
                        lines.push(format!("element: {ty} id={} text={}", quote_attr_val(&escape_comment_text(eid)), quote_attr_val(&escape_comment_text(etext))));
                    } else {
                        lines.push(format!("element: {ty} id={}", quote_attr_val(&escape_comment_text(eid))));
                    }
                }
                _ => {}
            }
        }
    }

    if scope != "document" && !quote.is_empty() {
        push_multiline(&mut lines, "quote: ", quote);
    }

    if kind == "suggestion" {
        let rep = c.get("suggestion").and_then(|s| s.get("replace")).and_then(Value::as_str).unwrap_or("");
        if rep.is_empty() {
            lines.push("replace:".into());
        } else if rep.trim() != rep {
            let j = serde_json::to_string(&escape_comment_text(rep)).unwrap_or_else(|_| "\"\"".into());
            lines.push(format!("replace-json: {j}"));
        } else {
            push_multiline(&mut lines, "replace: ", rep);
        }
    }

    if let Some(thread) = c.get("thread").and_then(Value::as_array) {
        for m in thread {
            let author = format_author_label(m.get("author"));
            let at = m.get("at").and_then(Value::as_str).map(format_short_time).unwrap_or_default();
            let tag = if at.is_empty() { format!("[{author}]") } else { format!("[{author} {at}]") };
            let body = m.get("body").and_then(Value::as_str).unwrap_or("");
            if body.is_empty() {
                lines.push(tag);
            } else {
                push_multiline(&mut lines, &format!("{tag} "), body);
            }
        }
    }

    if status == "resolved" {
        if let Some(res) = c.get("resolution").and_then(Value::as_object) {
            let by = res.get("by").map(|v| format_author_label(Some(v)));
            let at = res.get("at").and_then(Value::as_str).map(format_short_time).filter(|s| !s.is_empty());
            let note = res.get("note").and_then(Value::as_str).unwrap_or("").trim();
            if by.is_some() || at.is_some() || !note.is_empty() {
                let tag = match (by, at) {
                    (Some(b), Some(t)) => format!("[{b} {t}]"),
                    (Some(b), None) => format!("[{b}]"),
                    _ => String::new(),
                };
                match (tag.is_empty(), note.is_empty()) {
                    (false, true) => lines.push(format!("resolved: {tag}")),
                    (false, false) => push_multiline(&mut lines, &format!("resolved: {tag} "), note),
                    (true, false) => push_multiline(&mut lines, "resolved: ", note),
                    (true, true) => {}
                }
            }
        }
    }

    lines.push("-->".into());
    lines.join(eol)
}

// ---------------------------------------------------------------------------
// 精确外科式应用 Op 到 Markdown 文本（未改动的行与注释字节不动）

pub fn preferred_eol(text: &str) -> &'static str {
    match docs::detect_eol(text) {
        "CRLF" => "\r\n",
        "CR" => "\r",
        "LF" => "\n",
        _ => {
            // Mixed：选出现次数最多的换行符
            let crlf = text.matches("\r\n").count();
            let lf = text.matches('\n').count().saturating_sub(crlf);
            let cr = text.matches('\r').count().saturating_sub(crlf);
            if crlf >= lf && crlf >= cr {
                "\r\n"
            } else if lf >= cr {
                "\n"
            } else {
                "\r"
            }
        }
    }
}

pub struct AppliedText {
    pub text: String,
    pub changed: bool,
    pub comments: Vec<Value>,
    pub missing: Vec<String>,
    pub deleted: Vec<Value>,
    pub changes: comments::Changes,
}

#[derive(Debug)]
struct EditPatch {
    start: usize,
    end: usize,
    insert: String,
    /// 同位置插入时的稳定排序键（先删除/替换旧区间，再按顺序插入新块）
    order: usize,
}

fn tail_group<'a>(text: &str, blocks: &'a [ParsedBlock]) -> &'a [ParsedBlock] {
    let mut end = text.len();
    let mut first = blocks.len();
    while first > 0 {
        let b = &blocks[first - 1];
        if b.byte_end != end || b.attached_line.is_some() { break; }
        end = b.byte_start;
        first -= 1;
    }
    &blocks[first..]
}

fn tail_pad(text: &str, group: &[ParsedBlock]) -> String {
    let Some(first) = group.first() else { return String::new() };
    let tag = first.extra_attrs.iter().find(|(k, _)| k == "eof-pad").map(|(_, v)| v.as_str()).unwrap_or("");
    let pad = match tag {
        "r" => "\r", "n" => "\n", "rn" => "\r\n", "rr" => "\r\r", "nn" => "\n\n", "rnrn" => "\r\n\r\n", _ => "",
    };
    if text[..first.byte_start].ends_with(pad) { pad.into() } else { String::new() }
}

/// 在内存中的 Markdown 文本上执行一组 `Op`，返回更新后的全文与解析出的最新批注列表。
/// 未被本次 `ops` 触及的批注块与正文行保持原样不变。
pub fn apply_ops_to_text(text: &str, ops: &[Op]) -> Result<AppliedText, String> {
    let eol = preferred_eol(text);
    let parsed = parse(text);
    let lines = split_lines_info(text);

    let orig_by_id: HashMap<String, usize> = parsed
        .iter()
        .enumerate()
        .filter_map(|(i, p)| p.comment.get("id").and_then(Value::as_str).map(|id| (id.to_string(), i)))
        .collect();

    let mut list: Vec<Map<String, Value>> = parsed.iter().map(|p| p.comment.clone()).collect();
    let before_status = comments::status_map(&list);
    let orig_comments = list.clone();

    let mut missing = Vec::new();
    let mut deleted = Vec::new();
    for op in ops {
        comments::apply_op(&mut list, op, &mut missing, &mut deleted)?;
    }
    let list: Vec<Map<String, Value>> = list.into_iter().map(comments::normalize).collect();
    let ch = comments::changes_between(&before_status, &list, &deleted);

    let after_by_id: HashMap<String, usize> = list
        .iter()
        .enumerate()
        .filter_map(|(i, c)| c.get("id").and_then(Value::as_str).map(|id| (id.to_string(), i)))
        .collect();

    let mut patches: Vec<EditPatch> = Vec::new();
    let mut moved_or_new: Vec<(usize, Vec<(String, String)>)> = Vec::new();

    let tail = tail_group(text, &parsed);
    let old_pad = tail_pad(text, tail);
    let tail_kept = tail.iter().any(|p| after_by_id.contains_key(p.comment["id"].as_str().unwrap_or("")));
    // 1. 已有批注：删除、原位更新或搬移
    for (pi, pb) in parsed.iter().enumerate() {
        let id = pb.comment.get("id").and_then(Value::as_str).unwrap_or("");
        match after_by_id.get(id).copied() {
            None => {
                let (mut s, e) = (pb.byte_start, pb.byte_end);
                if !tail_kept && tail.first().is_some_and(|first| first.byte_start == s) { s -= old_pad.len(); }
                patches.push(EditPatch { start: s, end: e, insert: String::new(), order: pi });
            }
            Some(ai) => {
                let updated = &list[ai];
                if updated == &orig_comments[pi] {
                    // 未变化且原本就有 id：一字不动
                    continue;
                }
                let old_scope = orig_comments[pi].get("scope").and_then(Value::as_str).unwrap_or("range");
                let new_scope = updated.get("scope").and_then(Value::as_str).unwrap_or("range");
                let new_line = updated.get("anchor").and_then(|a| a.get("line")).and_then(Value::as_u64).map(|x| x as u32);
                let old_ins = pb.attached_line.map(|l| find_insertion_line(text, l));
                let new_ins = new_line.map(|l| find_insertion_line(text, l));
                let moved = (old_scope == "document") != (new_scope == "document")
                    || (new_scope != "document" && new_ins.is_some() && old_ins.is_some() && new_ins != old_ins);

                if moved {
                    patches.push(EditPatch { start: pb.byte_start, end: pb.byte_end, insert: String::new(), order: pi });
                    moved_or_new.push((ai, pb.extra_attrs.clone()));
                } else {
                    let mut rep = format_comment(updated, &pb.extra_attrs, eol);
                    // 保留原块末尾的换行符
                    if text[pb.byte_start..pb.byte_end].ends_with('\n') || text[pb.byte_start..pb.byte_end].ends_with('\r') {
                        rep.push_str(eol);
                    }
                    patches.push(EditPatch { start: pb.byte_start, end: pb.byte_end, insert: rep, order: pi });
                }
            }
        }
    }

    // 2. 新增批注
    for (ai, c) in list.iter().enumerate() {
        let id = c.get("id").and_then(Value::as_str).unwrap_or("");
        if !orig_by_id.contains_key(id) {
            moved_or_new.push((ai, Vec::new()));
        }
    }

    // 3. 把新增/搬移的批注插入到目标块首行（或文件末尾）
    let mut eof_docs = Vec::new();
    let elements = std::cell::OnceCell::new();
    for (seq, (ai, extra)) in moved_or_new.into_iter().enumerate() {
        let c = &list[ai];
        let scope = c.get("scope").and_then(Value::as_str).unwrap_or("range");
        if scope == "document" {
            eof_docs.push((c, extra));
            continue;
        }
        let target_line = c.get("anchor").and_then(|a| a.get("line")).and_then(Value::as_u64).map(|x| x as u32);
        let ins_line = target_line.map(|l| find_insertion_line(text, l)).unwrap_or(lines.len());
        if ins_line >= lines.len() {
            // 失去定位或目标越界：放到文末，不丢批注
            eof_docs.push((c, extra));
        } else {
            let pos = lines[ins_line].start;
            let mut c = c.clone();
            if let Some(kind) = crate::element_loc::chart_kind(&c["anchor"]) {
                let charts = elements.get_or_init(|| crate::element_loc::Elements::parse(text, false));
                let target = target_line.unwrap() as usize;
                if let Some(chart) = charts.charts.iter().find(|g| g.kind == kind && g.start <= target && target <= g.end) {
                    c["anchor"]["chartOffset"] = json!(chart.start - 1 - ins_line);
                }
            }
            let mut block = format_comment(&c, &extra, eol);
            block.push_str(eol);
            patches.push(EditPatch { start: pos, end: pos, insert: block, order: 100_000 + seq });
        }
    }

    if !eof_docs.is_empty() {
        let mut ins = String::new();
        // 确保正文和末尾注释之间有换行与一个空行（如果文末已有 document 批注则紧接其后）
        let has_existing_eof_doc = parsed.iter().any(|p| {
            let id = p.comment.get("id").and_then(Value::as_str).unwrap_or("");
            after_by_id.contains_key(id) && p.comment.get("scope").and_then(Value::as_str) == Some("document") && p.line_end == lines.len()
        });
        if !text.is_empty() {
            if !text.ends_with('\n') && !text.ends_with('\r') {
                ins.push_str(eol);
            }
            if !has_existing_eof_doc && !text.ends_with("\n\n") && !text.ends_with("\r\n\r\n") && !text.ends_with("\r\r") {
                ins.push_str(eol);
            }
        }
        let pad = if tail_kept { &old_pad } else { &ins };
        let tag = pad.replace('\r', "r").replace('\n', "n");
        for (c, mut extra) in eof_docs {
            extra.retain(|(k, _)| k != "eof-pad");
            if !tag.is_empty() { extra.push(("eof-pad".into(), tag.clone())); }
            ins.push_str(&format_comment(c, &extra, eol));
            ins.push_str(eol);
        }
        patches.push(EditPatch { start: text.len(), end: text.len(), insert: ins, order: 200_000 });
    }

    if patches.is_empty() {
        return Ok(AppliedText {
            text: text.to_string(),
            changed: false,
            comments: list.into_iter().map(Value::Object).collect(),
            missing,
            deleted,
            changes: ch,
        });
    }

    patches.sort_by_key(|p| (p.start, p.end, p.order));
    let mut out = String::with_capacity(text.len() + 256);
    let mut cur = 0;
    for p in patches {
        if p.start > cur {
            out.push_str(&text[cur..p.start]);
        }
        out.push_str(&p.insert);
        if p.end > cur {
            cur = p.end;
        }
    }
    if cur < text.len() {
        out.push_str(&text[cur..]);
    }

    let reparsed: Vec<Value> = parse(&out).into_iter().map(|p| Value::Object(p.comment)).collect();
    let written_ids: HashSet<&str> = reparsed.iter().filter_map(|c| c["id"].as_str()).collect();
    if written_ids.len() != list.len() || list.iter().any(|c| !written_ids.contains(c["id"].as_str().unwrap_or(""))) {
        return Err("当前位置无法容纳原文批注，请检查未闭合的代码围栏或改用旁路存储".into());
    }
    let changed = out != text;
    Ok(AppliedText { text: out, changed, comments: reparsed, missing, deleted, changes: ch })
}

/// 从 Markdown 文本中移除所有 `<!-- @postil ... -->` 注释块（用于原文模式 → 旁路文件迁移）
pub fn strip_all_comments(text: &str) -> (String, Vec<Value>) {
    let parsed = parse(text);
    if parsed.is_empty() {
        return (text.to_string(), Vec::new());
    }
    let tail = tail_group(text, &parsed);
    let pad = tail_pad(text, tail);
    let mut ranges = parsed.iter().map(|p| {
        let n = if tail.first().is_some_and(|b| b.byte_start == p.byte_start) { pad.len() } else { 0 };
        (p.byte_start - n, p.byte_end)
    }).collect::<Vec<_>>();
    ranges.sort_by_key(|r| r.0);
    let mut out = String::with_capacity(text.len());
    let mut cur = 0;
    for &(a, b) in &ranges {
        if a > cur {
            out.push_str(&text[cur..a]);
        }
        if b > cur {
            cur = b;
        }
    }
    if cur < text.len() {
        out.push_str(&text[cur..]);
    }
    // 原文锚点行号包含刚移除的注释；旁路锚点使用清理后正文的行号。
    let lines = split_lines_info(text);
    let mut removed_lines = 0;
    let offsets: Vec<_> = ranges.iter().map(|&(start, end)| {
        let bytes = &text.as_bytes()[start..end];
        removed_lines += bytes.iter().enumerate().filter(|&(i, b)| *b == b'\n' || (*b == b'\r' && bytes.get(i + 1) != Some(&b'\n'))).count();
        (end, removed_lines)
    }).collect();
    let comments = parsed.into_iter().map(|p| {
        let mut comment = Value::Object(p.comment);
        if let Some(anchor) = comment["anchor"].as_object_mut() {
            anchor.remove("inlineBlock");
            anchor.remove("inlineFirstLine");
            anchor.remove("chartOffset");
            for key in ["line", "endLine"] {
                if let Some(line) = anchor.get(key).and_then(Value::as_u64) {
                    if let Some(info) = lines.get(line.saturating_sub(1) as usize) {
                        let n = offsets.partition_point(|(end, _)| *end <= info.start);
                        if n > 0 { anchor.insert(key.into(), json!(line.saturating_sub(offsets[n - 1].1 as u64))); }
                    }
                }
            }
        }
        comment
    }).collect();
    (out, comments)
}

// ---------------------------------------------------------------------------
// 磁盘级读写与迁移

pub struct InlineApplyResult {
    pub snapshot: Snapshot,
    pub doc: Option<DocData>,
}

/// 读取文档的原文批注，并与本地历史比对（`detect_removed = true` 时记录被 AI/外部删掉的注释）
pub fn load_from_disk(paths: &Paths, doc: &Path, global_default: StorageMode, detect_removed: bool) -> Result<Snapshot, String> {
    let _lock = acquire_doc_lock(paths, doc)?;
    load_from_disk_locked(paths, doc, global_default, detect_removed)
}

/// 锁内（已持有 `acquire_doc_lock`）：读取文档的原文批注并同步本地历史
pub(crate) fn load_from_disk_locked(paths: &Paths, doc: &Path, global_default: StorageMode, detect_removed: bool) -> Result<Snapshot, String> {
    let resolved = resolve_storage(paths, doc, global_default);
    let d = read_inline_doc(paths, doc, None)?;
    let list: Vec<Value> = parse(&d.text).into_iter().map(|p| Value::Object(p.comment)).collect();
    let (history, newly_removed) = if detect_removed {
        sync_known_locked(paths, doc, &list, true)
    } else {
        (load_history(paths, doc), Vec::new())
    };
    let hash = if list.is_empty() && history.is_empty() { NO_FILE.into() } else { format!("inline-{}", d.hash) };
    Ok(Snapshot {
        comments: list,
        hash,
        readonly: d.readonly,
        missing: vec![],
        deleted: vec![],
        storage: StorageMode::Inline,
        storage_explicit: resolved.explicit,
        inline_confirmed: resolved.confirmed,
        can_inline: resolved.can_inline,
        history,
        newly_removed,
    })
}

fn block_key(lines: &[LineInfo<'_>], block: &BlockSpan) -> String {
    let body = lines[block.start_line..block.end_line].iter().map(|l| l.text).collect::<Vec<_>>().join("\n");
    format!("{:016x}", fnv64(body.as_bytes()))
}

// 历史恢复或磁盘指纹失效时，仅在唯一匹配的正文块前插入。
pub(crate) fn relocate_anchor(text: &str, comment: &mut Value) -> Result<(), String> {
    if comment["scope"] == "document" { return Ok(()); }
    let anchor = comment["anchor"].as_object_mut().ok_or("批注已失去定位，请重新选择正文")?;
    let key = anchor.get("inlineBlock").and_then(Value::as_str);
    let quote = anchor.get("quote").and_then(Value::as_str).unwrap_or("");
    let lines = split_lines_info(text);
    let blocks = scan_blocks(&lines);
    let exact: Vec<_> = blocks.iter().filter(|b| b.is_content() && key.is_some_and(|k| block_key(&lines, b) == k)).collect();
    let first = anchor.get("inlineFirstLine").and_then(Value::as_str);
    let exact = if exact.is_empty() {
        blocks.iter().filter(|b| {
            if !b.is_content() { return false; }
            let line = lines[b.start_line].text.trim();
            first.is_some_and(|s| !s.is_empty() && line.starts_with(s))
                || (!quote.is_empty() && (line == quote || (b.kind == BlockKind::Heading && line.trim_start_matches('#').trim() == quote)))
        }).collect()
    } else { exact };
    let matches = if exact.is_empty() && !quote.is_empty() {
        blocks.iter().filter(|b| b.is_content() && text[lines[b.start_line].start..lines[b.end_line - 1].end].contains(quote)).collect()
    } else { exact };
    // 引用中间的数值等被修改时，用两端文字和原有前后文寻找唯一块。
    let chars: Vec<_> = quote.chars().collect();
    let matches = if matches.is_empty() && chars.len() >= 6 {
        let n = (chars.len() / 3).clamp(2, 12);
        let start: String = chars[..n].iter().collect();
        let end: String = chars[chars.len()-n..].iter().collect();
        blocks.iter().filter(|b| {
            if !b.is_content() { return false; }
            let body = &text[lines[b.start_line].start..lines[b.end_line - 1].end];
            body.match_indices(&start).any(|(i, _)| body[i + start.len()..].find(&end).is_some_and(|j| j <= quote.len() + 24))
        }).collect()
    } else { matches };
    let target = match matches.as_slice() {
        [b] => *b,
        [] => return Err("正文已变化，找不到原批注位置，请重新选取或恢复原文后重试".into()),
        _ => return Err("正文中有多个可能的位置，请重新选取批注位置".into()),
    };
    let (mut start, mut end) = (target.start_line + 1, target.end_line);
    if let Some(kind) = anchor.get("element").and_then(|e| e["type"].as_str())
        .filter(|t| crate::comments::diagram_element_label(t).is_some()).and_then(|t| t.split_once('-').map(|p| p.0)) {
        let charts = crate::element_loc::Elements::parse(text, false);
        let chart = charts.attached_chart(kind, start, end, &Value::Object(anchor.clone()))
            .ok_or("正文已变化，无法在原块中唯一确定图表，请重新选取批注位置")?;
        anchor.insert("chartOffset".into(), json!(chart.start - start));
        (start, end) = (chart.start, chart.end);
    }
    anchor.insert("line".into(), json!(start));
    anchor.insert("endLine".into(), json!(end));
    Ok(())
}

/// 在磁盘文档上执行一组原文批注操作（加本地锁、按最新磁盘内容修改、保留编码/BOM/换行原子写出）
pub fn apply_to_disk(paths: &Paths, doc: &Path, ops: &[Op], expect_hash: Option<&str>, encoding: Option<&str>) -> Result<InlineApplyResult, String> {
    apply_to_disk_guarded(&|| Ok(()), paths, doc, ops, expect_hash, encoding)
}

pub(crate) fn apply_to_disk_guarded(verify: &dyn Fn() -> Result<(), String>, paths: &Paths, doc: &Path, ops: &[Op], expect_hash: Option<&str>, encoding: Option<&str>) -> Result<InlineApplyResult, String> {
    if !can_use_inline(doc) {
        return Err("只有可编辑的 Markdown 文件支持原文模式（HTML 注释）".into());
    }
    let _lock = acquire_doc_lock(paths, doc)?;
    verify()?;
    if !get_file_pref(paths, doc).is_some_and(|p| p.confirmed) {
        return Err("请先确认写入 Markdown 原文".into());
    }
    if ops.iter().any(|op| matches!(op, Op::SetStatus { .. })) {
        crate::review::sync_locked_inline(paths, doc, StorageMode::Inline)?;
    }
    apply_to_disk_locked(paths, doc, ops, expect_hash, encoding)
}

pub(crate) fn apply_to_disk_locked(paths: &Paths, doc: &Path, ops: &[Op], expect_hash: Option<&str>, encoding: Option<&str>) -> Result<InlineApplyResult, String> {
    let doc_str = doc.to_string_lossy().to_string();
    // 最多 3 轮：若写入瞬间磁盘被 AI 改写，读最新版重做，绝不覆盖 AI 改动
    for attempt in 0..3 {
        let d = read_inline_doc(paths, doc, encoding)?;
        if d.readonly {
            return Err("这个文件是只读的，不能写入原文批注".into());
        }
        if d.lossy {
            return Err("文件存在无法解码的字节，为免损坏原文，暂不以原文模式写入批注（请先选对编码或改用旁路存储）".into());
        }
        let mut latest_ops = ops.to_vec();
        if expect_hash.is_some_and(|h| h != d.hash) || attempt > 0 {
            for op in &mut latest_ops {
                if let Op::Upsert { comment } = op {
                    relocate_anchor(&d.text, comment)?;
                }
            }
        }
        let applied = apply_ops_to_text(&d.text, &latest_ops)?;
        // 重新打开要先写回审阅文件：写不进去时整次失败、文档不动
        let reopen_first = !applied.changes.reopened.is_empty();
        if reopen_first {
            let _slock = comments::try_lock_if_review_exists(doc)?;
            crate::review::mirror(doc, &applied.changes)
                .map_err(|e| format!("{e}。审阅未能同步，这次没有重新打开"))?;
        }
        let mut final_doc = d;
        if applied.changed {
            let res = docs::save_doc(&SaveReq {
                path: doc_str.clone(),
                text: applied.text.clone(),
                encoding: final_doc.encoding.clone(),
                bom: final_doc.bom,
                expect: Some(final_doc.hash.clone()),
                force: false,
                create_only: false,
            })?;
            if res.status == "modified" {
                continue;
            }
            if res.status == "deleted" {
                return Err("磁盘上的文档已被删除或移走，无法写入原文批注".into());
            }
            final_doc.text = applied.text;
            final_doc.hash = res.hash;
            final_doc.mtime = res.mtime;
            final_doc.size = res.size;
            final_doc.encoding = res.encoding;
            final_doc.bom = res.bom;
            final_doc.eol = docs::detect_eol(&final_doc.text).into();
        }
        if !reopen_first && !applied.changes.is_empty() {
            if let Ok(_slock) = comments::try_lock_if_review_exists(doc) {
                if let Err(e) = crate::review::mirror(doc, &applied.changes) {
                    crate::log_err!("更新审阅文件失败：{e}");
                }
            }
        }
        let (history, _) = sync_known_locked(paths, doc, &applied.comments, false);
        let pref = get_file_pref(paths, doc);
        let snap = Snapshot {
            hash: if applied.comments.is_empty() && history.is_empty() { NO_FILE.into() } else { format!("inline-{}", final_doc.hash) },
            comments: applied.comments,
            readonly: false,
            missing: applied.missing,
            deleted: applied.deleted,
            storage: StorageMode::Inline,
            storage_explicit: pref.as_ref().is_some_and(|p| p.mode == Some(StorageMode::Inline)),
            inline_confirmed: pref.as_ref().is_some_and(|p| p.confirmed),
            can_inline: true,
            history,
            newly_removed: vec![],
        };
        return Ok(InlineApplyResult { snapshot: snap, doc: applied.changed.then_some(final_doc) });
    }
    Err("文档在写入原文批注期间一直被其他程序修改，为免覆盖其内容，这次没有写入。请稍后再试".into())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchResult {
    pub snapshot: Snapshot,
    pub doc: Option<DocData>,
    pub migrated: usize,
}

fn save_migration_doc(old: &DocData, text: String) -> Result<DocData, String> {
    let res = docs::save_doc(&SaveReq {
        path: old.path.clone(), text: text.clone(), encoding: old.encoding.clone(), bom: old.bom,
        expect: Some(old.hash.clone()), force: false, create_only: false,
    })?;
    if res.status != "saved" { return Err("迁移期间文档被外部修改或删除，请重试".into()); }
    let mut doc = old.clone();
    doc.eol = docs::detect_eol(&text).into();
    doc.text = text;
    doc.hash = res.hash;
    doc.size = res.size;
    doc.mtime = res.mtime;
    Ok(doc)
}

/// 切换单个文件的批注存储模式并自动迁移已有批注（PRD F4.3）：
/// - `Sidecar -> Inline`：先同步审阅文件，把旁路批注按当前定位插入原文 HTML 注释，写出文档后再删旁路文件（如 `.postil/` 为空一并清理）；
/// - `Inline -> Sidecar`：先把原文中的 HTML 注释合并写入旁路文件，成功后再从原文移除这些注释。
pub fn switch_storage(
    paths: &Paths,
    doc: &Path,
    target: StorageMode,
    locs: &HashMap<String, crate::review::Loc>,
    encoding: Option<&str>,
) -> Result<SwitchResult, String> {
    if target == StorageMode::Inline && !can_use_inline(doc) {
        return Err("只有可编辑的 Markdown 文件支持原文模式（HTML 注释）".into());
    }
    let _doc_lock = acquire_doc_lock(paths, doc)?;
    let d = read_inline_doc(paths, doc, encoding)?;
    if d.readonly {
        return Err("这个文件是只读的，无法切换批注存储模式".into());
    }
    if d.lossy {
        return Err("文件存在无法解码的字节，为免损坏原文，暂不能切换批注存储模式".into());
    }

    match target {
        StorageMode::Inline => {
            // 若存在旁路文件：先加旁路锁，同步审阅文件并读取全部旁路批注
            let sidecar_exists = comments::sidecar_path(doc).is_some_and(|p| p.is_file());
            let side_lock = if sidecar_exists { Some(comments::lock(doc)?) } else { None };
            let sidecar_comments = if sidecar_exists {
                crate::review::sync_locked_sidecar(doc)?;
                let snap = comments::load_sidecar(doc)?;
                if snap.readonly {
                    return Err("旁路批注文件是更新版本的 Postil 写的，不能迁移".into());
                }
                snap.comments
            } else {
                Vec::new()
            };

            let migrated = sidecar_comments.len();
            // 用页面重新定位后的最新行号替换旧锚点行号，保证迁移后注释插在当前块的前一行
            let ops: Vec<Op> = sidecar_comments
                .into_iter()
                .map(|mut c| {
                    if let Some(id) = c.get("id").and_then(Value::as_str).map(str::to_string) {
                        if let Some(loc) = locs.get(&id) {
                            if let Some(Value::Object(an)) = c.get_mut("anchor") {
                                if loc.lost {
                                    an.remove("line");
                                    an.remove("endLine");
                                } else if let Some(line) = loc.line {
                                    an.insert("line".into(), json!(line));
                                    an.insert("endLine".into(), json!(loc.end_line.unwrap_or(line).max(line)));
                                }
                            }
                        }
                    }
                    Op::Upsert { comment: c }
                })
                .collect();

            let mut updated_doc = None;
            let final_comments: Vec<Value>;
            let final_hash: String;
            let sp = comments::sidecar_path(doc).ok_or("缺少旁路文件路径")?;
            let old_side = if sidecar_exists { Some(fs::read(&sp).map_err(|e| e.to_string())?) } else { None };
            let original = fs::read(doc).map_err(|e| e.to_string())?;
            if docs::hash_bytes(&original) != d.hash { return Err("迁移期间文档已被修改，请重试".into()); }
            if !ops.is_empty() {
                let r = apply_ops_to_text(&d.text, &ops)?;
                final_comments = r.comments;
                if r.changed { updated_doc = Some(save_migration_doc(&d, r.text)?); }
            } else {
                final_comments = parse(&d.text).into_iter().map(|p| Value::Object(p.comment)).collect();
            }
            let hash = updated_doc.as_ref().map_or(&d.hash, |nd| &nd.hash);
            final_hash = if final_comments.is_empty() { NO_FILE.into() } else { format!("inline-{hash}") };
            // 保持同一把旁路锁直到源文件移除、偏好提交。无法交接时恢复之前的文件。
            let mut removed = false;
            let finish = (|| {
                if sidecar_exists {
                    fs::remove_file(&sp).map_err(|e| format!("无法移除旁路文件：{e}"))?;
                    removed = true;
                }
                set_file_pref(paths, doc, Some(StorageMode::Inline), Some(true))?;
                Ok::<(), String>(())
            })();
            if let Err(error) = finish {
                if removed {
                    crate::util::create_atomic(&sp, old_side.as_deref().unwrap()).map_err(|e| e.to_string())?;
                }
                if let Some(nd) = &updated_doc { restore_bytes(doc, Some(&original), &nd.hash)?; }
                return Err(error);
            }
            drop(side_lock);
            if sidecar_exists { cleanup_empty_postil_dir(doc); }
            let (history, _) = sync_known_locked(paths, doc, &final_comments, false);
            Ok(SwitchResult {
                snapshot: Snapshot {
                    comments: final_comments,
                    hash: final_hash,
                    readonly: false,
                    missing: vec![],
                    deleted: vec![],
                    storage: StorageMode::Inline,
                    storage_explicit: true,
                    inline_confirmed: true,
                    can_inline: true,
                    history,
                    newly_removed: vec![],
                },
                doc: updated_doc,
                migrated,
            })
        }
        StorageMode::Sidecar => {
            let (stripped, inline_comments) = strip_all_comments(&d.text);
            let migrated = inline_comments.len();

            let sp = comments::sidecar_path(doc).ok_or("缺少旁路文件路径")?;
            let _side_lock = if migrated > 0 { Some(comments::lock(doc)?) } else { None };
            let old_side = if sp.is_file() { Some(fs::read(&sp).map_err(|e| e.to_string())?) } else { None };
            let sidecar_snap = if migrated > 0 {
                let ops = inline_comments.into_iter().map(|comment| Op::Upsert { comment }).collect::<Vec<_>>();
                comments::write_sidecar_locked(doc, &ops, false)?
            } else { comments::load_sidecar(doc)? };
            let original = d.text.clone();
            let mut updated_doc = None;
            let finish = (|| {
                if stripped != d.text { updated_doc = Some(save_migration_doc(&d, stripped)?); }
                set_file_pref(paths, doc, Some(StorageMode::Sidecar), Some(false))?;
                Ok::<(), String>(())
            })();
            if let Err(error) = finish {
                if let Some(nd) = &updated_doc { save_migration_doc(nd, original)?; }
                if migrated > 0 {
                    restore_bytes(&sp, old_side.as_deref(), &sidecar_snap.hash)?;
                }
                return Err(error);
            }
            let (history, _) = sync_known_locked(paths, doc, &[], false);
            Ok(SwitchResult {
                snapshot: Snapshot {
                    comments: sidecar_snap.comments,
                    hash: sidecar_snap.hash,
                    readonly: sidecar_snap.readonly,
                    missing: vec![],
                    deleted: vec![],
                    storage: StorageMode::Sidecar,
                    storage_explicit: true,
                    inline_confirmed: false,
                    can_inline: true,
                    history,
                    newly_removed: vec![],
                },
                doc: updated_doc,
                migrated,
            })
        }
    }
}

/// 若 `.postil/` 文件夹里已无任何 `*.comments.json` 文件，尝试清理 `.lock` 与空目录（不留空隐藏文件夹）
fn cleanup_empty_postil_dir(doc: &Path) {
    let dir = comments::sidecar_dir(doc);
    let Ok(rd) = fs::read_dir(&dir) else { return };
    let has_other = rd.flatten().any(|e| {
        let n = e.file_name().to_string_lossy().to_string();
        n != ".lock"
    });
    if !has_other {
        let _ = fs::remove_file(dir.join(".lock"));
        let _ = fs::remove_dir(&dir);
    }
}

/// 恢复一条本地历史中的批注：从历史里取出并重新写入文档（原文模式写回 HTML 注释，旁路模式写回旁路文件）
pub fn restore_history_entry(
    paths: &Paths,
    doc: &Path,
    id: &str,
    global_default: StorageMode,
    encoding: Option<&str>,
) -> Result<InlineApplyResult, String> {
    let entry = load_history(paths, doc).into_iter().find(|h| h.id == id).ok_or("找不到这条历史批注记录")?;
    let resolved = resolve_storage(paths, doc, global_default);
    let mut comment = entry.comment;
    // 确保恢复后的批注有有效 id
    if let Some(o) = comment.as_object_mut() {
        o.insert("updatedAt".into(), json!(now_iso()));
    }
    if resolved.mode == StorageMode::Inline {
        relocate_anchor(&read_inline_doc(paths, doc, encoding)?.text, &mut comment)?;
    }
    let ops = [Op::Upsert { comment }];
    if resolved.mode == StorageMode::Inline {
        apply_to_disk(paths, doc, &ops, None, encoding)
    } else {
        let snap = comments::apply_sidecar(doc, &ops)?;
        let history = dismiss_history(paths, doc, Some(id))?;
        Ok(InlineApplyResult {
            snapshot: Snapshot {
                storage: StorageMode::Sidecar,
                storage_explicit: resolved.explicit,
                inline_confirmed: resolved.confirmed,
                can_inline: resolved.can_inline,
                history,
                newly_removed: vec![],
                ..snap
            },
            doc: None,
        })
    }
}

// ---------------------------------------------------------------------------
// 单元测试

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> (PathBuf, Paths) {
        let d = std::env::temp_dir().join(format!("postil-inline-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let data = d.join("data");
        fs::create_dir_all(&data).unwrap();
        (d, Paths { data_dir: data, portable: false })
    }

    fn make_comment(id: &str, scope: &str, kind: &str, prio: Option<&str>, line: u32, quote: &str, body: &str) -> Value {
        let at = "2026-11-20T10:30:00+08:00";
        json!({
            "id": id,
            "kind": kind,
            "priority": prio,
            "status": "open",
            "scope": scope,
            "anchor": if scope == "document" { Value::Null } else {
                json!({ "quote": quote, "prefix": "", "suffix": "", "line": line, "endLine": line, "heading": null, "blockHash": null, "element": null })
            },
            "suggestion": if kind == "suggestion" { json!({ "replace": "25 分钟" }) } else { Value::Null },
            "resolution": null,
            "thread": [{ "id": format!("m_{id}_0"), "author": { "name": "林工", "kind": "human" }, "at": at, "body": body }],
            "createdAt": at,
            "updatedAt": at,
        })
    }

    #[test]
    fn parse_prd_8_2_example_and_loose_formats() {
        let md = "\
# 迁移方案

## 3.2 切换步骤

<!-- @postil id=c_01JDX6Q8ZK3M kind=comment priority=must status=open
quote: 预计停机 30 分钟
[林工 2026-11-20 10:30] 停机时间没有依据，补充一次演练的实测数据。
[Claude Code 2026-11-20 10:36] 已补充演练记录表，实测 22 分钟。
-->
切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。

<!-- @postil status=resolved priority=should kind=question
quote: 回滚耗时
[AI] 已补充为 5 分钟。
-->
回滚耗时控制在预期范围内。

<!-- @postil scope=document priority=could
[林工 2026-11-20 10:40] 全文建议精简。
-->
";
        let list = parse(md);
        assert_eq!(list.len(), 3);

        let c0 = &list[0].comment;
        assert_eq!(c0["id"], "c_01JDX6Q8ZK3M");
        assert_eq!(c0["kind"], "comment");
        assert_eq!(c0["priority"], "must");
        assert_eq!(c0["status"], "open");
        assert_eq!(c0["scope"], "range");
        assert_eq!(c0["anchor"]["quote"], "预计停机 30 分钟");
        assert_eq!(c0["anchor"]["line"], 10);
        assert_eq!(c0["anchor"]["heading"], "3.2 切换步骤");
        assert_eq!(c0["thread"].as_array().unwrap().len(), 2);
        assert_eq!(c0["thread"][0]["author"], json!({ "name": "林工", "kind": "human" }));
        assert_eq!(c0["thread"][1]["author"], json!({ "name": "Claude Code", "kind": "agent" }));

        // 第二条省略 id、顺序打乱、省略时间：Postil 自动补上稳定 id
        let c1 = &list[1].comment;
        assert!(!list[1].had_id);
        let id1 = c1["id"].as_str().unwrap();
        assert!(id1.starts_with("c_A") && id1.len() == 16, "{id1}");
        assert_eq!(c1["status"], "resolved");
        assert_eq!(c1["kind"], "question");
        assert_eq!(c1["priority"], "should");
        assert_eq!(c1["thread"][0]["author"], json!({ "name": "AI", "kind": "agent" }));
        // 再次解析同一个文档，合成 id 保持完全一致
        assert_eq!(parse(md)[1].comment["id"], json!(id1));

        // 第三条：全文意见
        let c2 = &list[2].comment;
        assert_eq!(c2["scope"], "document");
        assert!(c2["anchor"].is_null());
        assert_eq!(c2["priority"], "could");
    }

    #[test]
    fn skips_fenced_code_frontmatter_and_ordinary_comments() {
        let md = "\
---
title: 示例
---

<!-- 普通注释，不是批注 -->
```markdown
<!-- @postil id=c_fake kind=comment
quote: 代码块里的示例
[林工 2026-11-20 10:30] 这只是文档示例，不能当成真实批注
-->
```

~~~text
<!-- @postil id=c_fake2
[AI] 同样在围栏里
-->
~~~

<!-- @postil id=c_real
quote: 正文
[林工 2026-11-20 10:30] 真实批注
-->
正文内容。
";
        let list = parse(md);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].comment["id"], "c_real");
        assert_eq!(list[0].comment["anchor"]["line"], 23);
    }

    #[test]
    fn escapes_closing_marker_roundtrip() {
        for raw in ["A --> B", "A --\\> B", "A --\\\\> B", "x --!> y", "--- 正常 -- 文本"] {
            let esc = escape_comment_text(raw);
            assert!(!esc.contains("-->") && !esc.contains("--!>"), "{raw} -> {esc}");
            assert_eq!(unescape_comment_text(&esc), raw);
        }
        let doc = "# 图\n\n```mermaid\ngraph LR\n  A --> B\n```\n";
        let c = make_comment("c_esc", "block", "comment", None, 4, "A --> B", "建议把 A --> B 改为 A ==> B");
        let res = apply_ops_to_text(doc, &[Op::Upsert { comment: c }]).unwrap();
        // 插入在 ```mermaid 之前（第 3 行），绝不插进代码围栏内部
        let mm_pos = res.text.find("```mermaid").unwrap();
        let cmt_pos = res.text.find("<!-- @postil").unwrap();
        assert!(cmt_pos < mm_pos, "{}", res.text);
        assert!(!res.text[cmt_pos..mm_pos].contains("A --> B"), "内部的 --> 必须转义");
        assert_eq!(res.comments.len(), 1);
        assert_eq!(res.comments[0]["anchor"]["quote"], "A --> B");
        assert_eq!(res.comments[0]["thread"][0]["body"], "建议把 A --> B 改为 A ==> B");
    }

    #[test]
    fn preserves_tables_crlf_and_untouched_comments() {
        let md = "# 表\r\n\r\n| 名称 | 数量 |\r\n|---|---|\r\n| 苹果 | 3 |\r\n| 香蕉 | 5 |\r\n";
        let mut cell_cmt = make_comment("c_cell", "element", "comment", Some("must"), 5, "3", "核对库存");
        cell_cmt["anchor"]["element"] = json!({ "type": "table-cell", "row": 1, "col": 1, "text": "3" });
        let r1 = apply_ops_to_text(md, &[Op::Upsert { comment: cell_cmt }]).unwrap();
        // 必须插在表格首行 | 名称 | 数量 | 之前，不能打断表格行
        let tbl = r1.text.find("| 名称 | 数量 |").unwrap();
        let cmt = r1.text.find("<!-- @postil id=c_cell").unwrap();
        assert!(cmt < tbl, "{}", r1.text);
        assert_eq!(docs::detect_eol(&r1.text), "CRLF");
        assert_eq!(r1.comments[0]["scope"], "element");
        assert_eq!(r1.comments[0]["anchor"]["element"]["type"], "table-cell");
        assert_eq!(r1.comments[0]["anchor"]["element"]["row"], 1);
        assert_eq!(r1.comments[0]["anchor"]["element"]["col"], 1);

        // 删除后完全还原原文（逐字节一致）
        let r2 = apply_ops_to_text(&r1.text, &[Op::Delete { id: "c_cell".into(), if_status: None }]).unwrap();
        assert_eq!(r2.text, md);
    }

    #[test]
    fn switch_migration_and_external_removal_history() {
        let (dir, paths) = tmp("migrate");
        let doc = dir.join("方案.md");
        let gbk_text = "# 迁移方案\r\n\r\n切换窗口预计停机 30 分钟。\r\n";
        let (gbk_bytes, _, _) = encoding_rs::GBK.encode(gbk_text);
        fs::write(&doc, &gbk_bytes).unwrap();

        // 1. 先在旁路模式下建两条批注（正文 + 全文）
        let c1 = make_comment("c_1", "range", "comment", Some("must"), 3, "预计停机 30 分钟", "补充依据");
        let c2 = make_comment("c_2", "document", "comment", None, 0, "", "精简篇幅");
        comments::apply_sidecar(&doc, &[Op::Upsert { comment: c1 }, Op::Upsert { comment: c2 }]).unwrap();
        assert!(comments::sidecar_path(&doc).unwrap().is_file());

        // 2. 切换为原文模式：自动迁移，保留 GBK 与 CRLF，并移除旁路文件和空 .postil
        let sw = switch_storage(&paths, &doc, StorageMode::Inline, &HashMap::new(), None).unwrap();
        assert_eq!(sw.migrated, 2);
        assert_eq!(sw.snapshot.comments.len(), 2);
        assert!(!comments::sidecar_path(&doc).unwrap().exists());
        assert!(!comments::sidecar_dir(&doc).exists(), "无其他旁路批注时 .postil 应自动清理");
        let raw_after = fs::read(&doc).unwrap();
        let dec = docs::decode(&raw_after, None);
        assert!(dec.name == "GBK" || dec.name == "GB18030", "编码保留: {}", dec.name);
        assert_eq!(docs::detect_eol(&dec.text), "CRLF");
        assert!(dec.text.contains("<!-- @postil id=c_1"));
        assert!(dec.text.contains("scope=document"));

        // 3. 模拟 AI 修改文件并删掉 c_1 注释
        let ai_edited = "# 迁移方案\r\n\r\n切换窗口预计停机 22 分钟（已演练）。\r\n\r\n<!-- @postil id=c_2 kind=comment status=open scope=document\r\n[林工 2026-11-20 10:30] 精简篇幅\r\n-->\r\n";
        let (ai_bytes, _, _) = encoding_rs::GBK.encode(ai_edited);
        fs::write(&doc, &ai_bytes).unwrap();
        let snap = load_from_disk(&paths, &doc, StorageMode::Sidecar, true).unwrap();
        assert_eq!(snap.comments.len(), 1);
        assert_eq!(snap.newly_removed.len(), 1);
        assert_eq!(snap.newly_removed[0].id, "c_1");
        assert_eq!(snap.history.len(), 1);

        // 4. 从历史恢复 c_1
        let restored = restore_history_entry(&paths, &doc, "c_1", StorageMode::Sidecar, None).unwrap();
        assert_eq!(restored.snapshot.comments.len(), 2);
        assert!(restored.snapshot.history.is_empty());

        // 5. 切回旁路模式：迁移回 .postil 并清干净原文
        let back = switch_storage(&paths, &doc, StorageMode::Sidecar, &HashMap::new(), None).unwrap();
        assert_eq!(back.migrated, 2);
        assert!(comments::sidecar_path(&doc).unwrap().is_file());
        let final_dec = docs::decode(&fs::read(&doc).unwrap(), None);
        assert!(!final_dec.text.contains("@postil"), "切回旁路后原文不应残留注释：{}", final_dec.text);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn single_line_missing_id_backfill_and_untouched_sibling_preserved() {
        let md = "\
# 文档

<!-- @postil priority=must [AI 2026-11-20 10:00] 这一段需要补充数据 -->
第一段内容。

<!-- @postil status=open id=c_keep custom=yes
quote: 第二段
[林工 2026-11-20 10:05] 保持原样
-->
第二段内容。
";
        let parsed = parse(md);
        assert_eq!(parsed.len(), 2);
        let synth_id = parsed[0].comment["id"].as_str().unwrap().to_string();
        assert!(!parsed[0].had_id);
        assert_eq!(parsed[0].comment["thread"][0]["body"], "这一段需要补充数据");
        assert_eq!(parsed[0].comment["thread"][0]["author"], json!({ "name": "AI", "kind": "agent" }));

        // 回复第一条（无 id）→ 补齐 id 并写入回复，同时第二条（含自定义顺序和 extra attr）逐字节不动
        let keep_raw = "<!-- @postil status=open id=c_keep custom=yes\nquote: 第二段\n[林工 2026-11-20 10:05] 保持原样\n-->";
        let res = apply_ops_to_text(
            md,
            &[Op::Reply {
                id: synth_id.clone(),
                message: json!({
                    "id": "m_r1",
                    "author": { "name": "林工", "kind": "human" },
                    "at": "2026-11-20T10:10:00+08:00",
                    "body": "已补充"
                }),
            }],
        )
        .unwrap();
        assert!(res.text.contains(&format!("id={synth_id}")), "{}", res.text);
        assert!(res.text.contains(keep_raw), "未修改的注释应逐字节保留:\n{}", res.text);
        assert_eq!(res.comments[0]["thread"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn multiline_fields_whitespace_replace_elements_and_frontmatter() {
        let md = "---\ntitle: 测试\n---\n\n# 标题\n\n第一行\n第二行\n\n```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```\n";
        // front matter 保护：行 1 不能插在 --- 之前
        assert_eq!(find_insertion_line(md, 1), 4);
        assert_eq!(find_insertion_line(md, 2), 4);

        let mut sug = make_comment("c_sug", "range", "suggestion", Some("should"), 7, "第一行\n第二行", "多行理由1\n多行理由2");
        sug["suggestion"] = json!({ "replace": "   " }); // 纯空格替换必须走 replace-json
        sug["status"] = json!("resolved");
        sug["resolution"] = json!({
            "by": { "name": "Claude Code", "kind": "agent" },
            "at": "2026-11-20T11:00:00+08:00",
            "note": "已按要求调整"
        });

        let mut mm = make_comment("c_mm", "element", "comment", None, 12, "开始", "检查节点名称");
        mm["anchor"]["element"] = json!({ "type": "mermaid-node", "id": "A", "text": "开始" });

        let res = apply_ops_to_text(md, &[Op::Upsert { comment: sug }, Op::Upsert { comment: mm }]).unwrap();
        assert!(res.text.starts_with("---\ntitle: 测试\n---\n"), "front matter 必须留在文件最开头");
        assert!(res.text.contains("replace-json: \"   \""), "{}", res.text);
        assert!(res.text.contains("element: mermaid-node id=A"), "{}", res.text);

        // mask_postil_comments 保持行数完全一致且屏蔽注释中的 quote
        let masked = mask_postil_comments(&res.text);
        assert_eq!(masked.lines().count(), res.text.lines().count());
        assert!(!masked.contains("@postil"));

        let parsed = parse(&res.text);
        assert_eq!(parsed.len(), 2);
        let p0 = &parsed[0].comment;
        assert_eq!(p0["anchor"]["quote"], "第一行\n第二行");
        assert_eq!(p0["suggestion"]["replace"], "   ");
        assert_eq!(p0["thread"][0]["body"], "多行理由1\n多行理由2");
        assert_eq!(p0["status"], "resolved");
        assert_eq!(p0["resolution"]["note"], "已按要求调整");
        assert_eq!(p0["resolution"]["by"]["kind"], "agent");

        let p1 = &parsed[1].comment;
        assert_eq!(p1["scope"], "element");
        assert_eq!(p1["anchor"]["element"], json!({ "type": "mermaid-node", "id": "A", "text": "开始" }));
    }
}
