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

pub(crate) fn diagram_element_label(kind: &str) -> Option<&'static str> {
    match kind {
        "mermaid-node" => Some("图表节点"),
        "mermaid-edge" => Some("图表连线"),
        "mermaid-data" => Some("Mermaid数据项"),
        "mermaid-label" => Some("Mermaid标签"),
        "dot-node" => Some("Graphviz节点"),
        "dot-edge" => Some("Graphviz连线"),
        "dot-label" => Some("Graphviz标签"),
        "markmap-node" => Some("思维导图节点"),
        "markmap-edge" => Some("思维导图连线"),
        "markmap-label" => Some("思维导图标签"),
        "echarts-data" => Some("ECharts数据项"),
        "echarts-label" => Some("ECharts标签"),
        "plantuml-node" => Some("PlantUML节点"),
        "plantuml-edge" => Some("PlantUML连线"),
        "plantuml-label" => Some("PlantUML标签"),
        _ => None,
    }
}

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
#[cfg(test)]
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
    /// 本次在锁内实际删除的批注（删除前的磁盘最新版本，供前端撤销）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deleted: Vec<Value>,
    /// 当前文档生效的存储模式：sidecar（旁路文件）| inline（原文 HTML 注释）
    pub storage: crate::inline::StorageMode,
    /// 当前文档是否显式指定了单文件存储模式
    pub storage_explicit: bool,
    /// 原文模式写入原文是否已由用户单独确认（PRD §6.2）
    pub inline_confirmed: bool,
    /// 该文档是否支持切换到原文模式（仅可编辑 Markdown）
    pub can_inline: bool,
    /// 原文模式下被外部（如 AI）修改文件时删掉的批注历史（PRD F4.3）
    pub history: Vec<crate::inline::HistoryEntry>,
    /// 本次加载新发现被外部移除的原文批注（用于弹窗/提示条提醒用户）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub newly_removed: Vec<crate::inline::HistoryEntry>,
}

/// 操作：按批注 ID 作用在磁盘上最新的版本上
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    /// 新建或整条写入（撤销删除、另存为时复制）。已有同 ID 的批注时以 updatedAt 较新的为准，线程里的回复合并
    Upsert { comment: Value },
    /// 往线程里追加一条回复（同一 ID 的回复已经在了就不再加）
    Reply { id: String, message: Value },
    /// 仅重开由本次应用建议产生的解决记录。在批注文件锁内比较。
    ReopenApplied { id: String, #[serde(rename = "resolvedAt")] resolved_at: String, at: String },
    /// MCP 状态转换在最新快照上执行，重复请求保留首个处理记录。
    SetStatus { id: String, resolved: bool, resolution: Value, at: String },
    /// 修改字段：kind、priority、status、scope、anchor、suggestion、resolution（值为 null 表示清空）
    Patch { id: String, set: Map<String, Value>, at: String },
    /// 修改线程里一条消息的正文
    Edit { id: String, mid: String, body: String, at: String },
    Delete {
        id: String,
        /// 可选：只在锁内当前状态匹配时才删除（例如 "resolved"）
        #[serde(default, rename = "ifStatus")]
        if_status: Option<String>,
    },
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
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!("批注文件太大（超过 {} MB）", MAX_BYTES / 1024 / 1024));
    }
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

fn ensure_dir(dir: &Path) -> Result<(), String> {
    if !dir.is_dir() {
        if !dir.parent().is_some_and(Path::is_dir) {
            return Err("文档所在的文件夹不存在".into());
        }
        fs::create_dir_all(dir).map_err(|e| format!("无法创建批注文件夹：{}", io_msg(&e)))?;
        hide(dir);
    }
    Ok(())
}

/// 读取文档的旁路批注
pub fn load_sidecar(doc: &Path) -> Result<Snapshot, String> {
    let path = sidecar_path(doc).ok_or("无效的文件路径")?;
    let can_inline = crate::inline::can_use_inline(doc);
    Ok(match read_disk(&path)? {
        None => Snapshot {
            comments: vec![],
            hash: NO_FILE.into(),
            readonly: false,
            missing: vec![],
            deleted: vec![],
            storage: crate::inline::StorageMode::Sidecar,
            storage_explicit: false,
            inline_confirmed: false,
            can_inline,
            history: vec![],
            newly_removed: vec![],
        },
        Some(d) => Snapshot {
            hash: crate::docs::hash_bytes(&d.bytes),
            comments: d.comments.into_iter().map(|c| Value::Object(normalize(c))).collect(),
            readonly: d.readonly,
            missing: vec![],
            deleted: vec![],
            storage: crate::inline::StorageMode::Sidecar,
            storage_explicit: false,
            inline_confirmed: false,
            can_inline,
            history: vec![],
            newly_removed: vec![],
        },
    })
}

/// 读取文档的批注（旁路，保留给单测和内部调用）
#[cfg(test)]
pub fn load(doc: &Path) -> Result<Snapshot, String> {
    load_sidecar(doc)
}

/// 按存储模式（旁路 / 原文 HTML 注释）读取文档的批注
pub fn load_with(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    detect_removed: bool,
) -> Result<Snapshot, String> {
    let resolved = crate::inline::resolve_storage(paths, doc, global_default);
    if resolved.mode == crate::inline::StorageMode::Inline {
        return crate::inline::load_from_disk(paths, doc, global_default, detect_removed);
    }
    let mut snap = load_sidecar(doc)?;
    snap.storage = crate::inline::StorageMode::Sidecar;
    snap.storage_explicit = resolved.explicit;
    snap.inline_confirmed = resolved.confirmed;
    snap.can_inline = resolved.can_inline;
    snap.history = crate::inline::load_history(paths, doc);
    Ok(snap)
}

/// 锁住文档所在目录的 `.postil/.lock`（没有 `.postil` 时先建）：批注文件和审阅文件的写入都在锁内排队
pub(crate) fn lock(doc: &Path) -> Result<DirLock, String> {
    let dir = sidecar_dir(doc);
    ensure_dir(&dir)?;
    crate::mcp_path::guard_side_directory(&dir).map_err(|e| e.to_string())?;
    DirLock::acquire(&dir)
}

/// 仅当同目录已有审阅文件时才锁住 `.postil/.lock`（避免原文模式凭空创建 `.postil/` 隐藏文件夹）
pub(crate) fn try_lock_if_review_exists(doc: &Path) -> Result<Option<DirLock>, String> {
    let has_review = crate::review::review_path(doc).is_some_and(|p| p.is_file());
    if !has_review {
        return Ok(None);
    }
    let dir = sidecar_dir(doc);
    if dir.is_dir() {
        Ok(Some(DirLock::acquire(&dir)?))
    } else {
        Ok(None)
    }
}

/// 在磁盘上最新的旁路批注文件上执行一组操作（加锁、合并、原子替换），返回执行后的全部批注
pub fn apply_sidecar(doc: &Path, ops: &[Op]) -> Result<Snapshot, String> {
    let _lock = lock(doc)?;
    apply_locked(doc, ops)
}

/// 旁路写入（保留给既有调用方和单测）
#[cfg(test)]
pub fn apply(doc: &Path, ops: &[Op]) -> Result<Snapshot, String> {
    apply_sidecar(doc, ops)
}

/// 按存储模式（旁路 / 原文 HTML 注释）执行一组批注操作
pub fn apply_with(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    ops: &[Op],
    expect_hash: Option<&str>,
    encoding: Option<&str>,
) -> Result<crate::inline::InlineApplyResult, String> {
    apply_guarded(&|| Ok(()), paths, doc, global_default, ops, expect_hash, encoding)
}

pub(crate) fn apply_guarded(
    verify: &dyn Fn() -> Result<(), String>,
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    ops: &[Op],
    expect_hash: Option<&str>,
    encoding: Option<&str>,
) -> Result<crate::inline::InlineApplyResult, String> {
    verify()?;
    let resolved = crate::inline::resolve_storage(paths, doc, global_default);
    if resolved.mode == crate::inline::StorageMode::Inline {
        return crate::inline::apply_to_disk_guarded(verify, paths, doc, ops, expect_hash, encoding);
    }
    let side_lock = lock(doc)?;
    verify()?;
    if crate::inline::resolve_storage(paths, doc, global_default).mode == crate::inline::StorageMode::Inline {
        drop(side_lock);
        return crate::inline::apply_to_disk_guarded(verify, paths, doc, ops, expect_hash, encoding);
    }
    if ops.iter().any(|op| matches!(op, Op::SetStatus { .. })) {
        crate::review::sync_locked_sidecar(doc)?;
    }
    let mut snap = apply_locked(doc, ops)?;
    snap.storage = crate::inline::StorageMode::Sidecar;
    snap.storage_explicit = resolved.explicit;
    snap.inline_confirmed = resolved.confirmed;
    snap.can_inline = resolved.can_inline;
    snap.history = crate::inline::load_history(paths, doc);
    Ok(crate::inline::InlineApplyResult { snapshot: snap, doc: None })
}

/// 这次操作里状态变了的批注：审阅文件里对应的条目跟着改（review.rs）
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Changes {
    pub resolved: Vec<String>,
    pub reopened: Vec<String>,
    pub deleted: Vec<String>,
    /// 删除后又写回来的（撤销删除）：id、是否已解决
    pub restored: Vec<(String, bool)>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        self.resolved.is_empty() && self.reopened.is_empty() && self.deleted.is_empty() && self.restored.is_empty()
    }
}

pub(crate) fn status_map(list: &[Map<String, Value>]) -> std::collections::HashMap<String, bool> {
    list.iter().map(|c| (id_of(c).to_string(), c.get("status").and_then(Value::as_str) == Some("resolved"))).collect()
}

pub(crate) fn changes_between(before: &std::collections::HashMap<String, bool>, after: &[Map<String, Value>], deleted: &[Value]) -> Changes {
    let mut ch = Changes::default();
    let now = status_map(after);
    for (id, done) in &now {
        match before.get(id) {
            None => ch.restored.push((id.clone(), *done)),
            Some(was) if *was != *done => if *done { ch.resolved.push(id.clone()) } else { ch.reopened.push(id.clone()) },
            _ => {}
        }
    }
    for d in deleted {
        if let Some(id) = d.get("id").and_then(Value::as_str) {
            if !now.contains_key(id) {
                ch.deleted.push(id.to_string());
            }
        }
    }
    ch
}

/// 已经持有 `.postil/.lock` 时执行一组操作（`apply` 和审阅文件的同步共用）
pub(crate) fn apply_locked(doc: &Path, ops: &[Op]) -> Result<Snapshot, String> {
    write_sidecar_locked(doc, ops, true)
}

// 存储迁移只搬运已有状态，审阅文件保留原样。
pub(crate) fn write_sidecar_locked(doc: &Path, ops: &[Op], mirror: bool) -> Result<Snapshot, String> {
    let path = sidecar_path(doc).ok_or("无效的文件路径")?;
    let can_inline = crate::inline::can_use_inline(doc);
    let disk = read_disk(&path)?;
    if disk.as_ref().is_some_and(|d| d.readonly) {
        return Err("批注文件是更新版本的 Postil 写的，这个版本只能查看，不能修改".into());
    }
    let (mut top, mut list, old) = match disk {
        Some(d) => (d.top, d.comments, Some(d.bytes)),
        None => (Map::new(), Vec::new(), None),
    };
    let before = status_map(&list);
    let mut missing = Vec::new();
    let mut deleted = Vec::new();
    for op in ops {
        apply_op(&mut list, op, &mut missing, &mut deleted)?;
    }
    let list: Vec<Map<String, Value>> = list.into_iter().map(normalize).collect();
    let ch = changes_between(&before, &list, &deleted);
    // 重新打开要先写回审阅文件：写不进去时那一条仍是 [x]，下次同步会把它再标为已解决。这时整次失败、批注不动
    let reopen_first = mirror && !ch.reopened.is_empty();
    if reopen_first {
        crate::review::mirror(doc, &ch).map_err(|e| format!("{e}。审阅文件里这条还勾着，为免下次同步又被标为已解决，这次没有重新打开"))?;
    }
    if list.is_empty() {
        if old.is_some() {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("删除批注文件失败：{}", io_msg(&e))),
            }
        }
        if mirror && !reopen_first {
            follow_review(doc, &ch);
        }
        return Ok(Snapshot {
            comments: vec![],
            hash: NO_FILE.into(),
            readonly: false,
            missing,
            deleted,
            storage: crate::inline::StorageMode::Sidecar,
            storage_explicit: false,
            inline_confirmed: false,
            can_inline,
            history: vec![],
            newly_removed: vec![],
        });
    }
    top.insert("schema".into(), json!(SCHEMA));
    top.insert("version".into(), json!(FORMAT_VERSION));
    top.insert("file".into(), json!(doc.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
    top.insert("comments".into(), Value::Array(list.iter().cloned().map(Value::Object).collect()));
    let top = reorder(top, TOP_ORDER);
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(top)).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!("批注文件太大（超过 {} MB），无法写入", MAX_BYTES / 1024 / 1024));
    }
    // 没有实际变化（例如重复的回复）就不写，不惊动其他监视这个文件的程序
    if old.as_deref() != Some(bytes.as_slice()) {
        write_atomic(&path, &bytes).map_err(|e| format!("写批注文件失败：{}", io_msg(&e)))?;
    }
    if mirror && !reopen_first {
        follow_review(doc, &ch);
    }
    Ok(Snapshot {
        hash: crate::docs::hash_bytes(&bytes),
        comments: list.into_iter().map(Value::Object).collect(),
        readonly: false,
        missing,
        deleted,
        storage: crate::inline::StorageMode::Sidecar,
        storage_explicit: false,
        inline_confirmed: false,
        can_inline,
        history: vec![],
        newly_removed: vec![],
    })
}

/// 复制文档的批注到另一个文档（另存为用）：
/// - 在目标目录锁内复查目标是否已有批注，已有则原样保留不混入
/// - 保留源文件的 version、schema 和全部顶层/批注扩展字段，只把 file 更新为目标文件名
/// - 写盘前检查不超过 MAX_BYTES
pub fn copy(from: &Path, to: &Path) -> Result<usize, String> {
    if crate::util::path_key(&from.to_string_lossy()) == crate::util::path_key(&to.to_string_lossy()) {
        return Ok(0);
    }
    let src_path = sidecar_path(from).ok_or("无效的文件路径")?;
    let Some(src) = read_disk(&src_path)? else { return Ok(0) };
    let count = src.comments.len();
    if count == 0 {
        return Ok(0);
    }
    let dst_path = sidecar_path(to).ok_or("无效的文件路径")?;
    let dst_dir = sidecar_dir(to);
    ensure_dir(&dst_dir)?;
    let _lock = DirLock::acquire(&dst_dir)?;
    if let Some(dst) = read_disk(&dst_path)? {
        if !dst.comments.is_empty() || dst.readonly {
            return Ok(0);
        }
    }
    let to_name = to.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let bytes = if src.readonly {
        // 未来版本：原样保留 version / schema / 顶层扩展字段与原始 comments，只改 file
        let body = src.bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&src.bytes);
        let Value::Object(mut raw) = serde_json::from_slice(body).map_err(|e| e.to_string())? else {
            return Err("批注文件格式有误：顶层不是对象".into());
        };
        raw.insert("file".into(), json!(to_name));
        let mut b = serde_json::to_vec_pretty(&Value::Object(raw)).map_err(|e| e.to_string())?;
        b.push(b'\n');
        b
    } else {
        let mut top = src.top;
        top.insert("schema".into(), json!(SCHEMA));
        top.insert("version".into(), json!(FORMAT_VERSION));
        top.insert("file".into(), json!(to_name));
        let list: Vec<Value> = src.comments.into_iter().map(|c| Value::Object(normalize(c))).collect();
        top.insert("comments".into(), Value::Array(list));
        let top = reorder(top, TOP_ORDER);
        let mut b = serde_json::to_vec_pretty(&Value::Object(top)).map_err(|e| e.to_string())?;
        b.push(b'\n');
        b
    };
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!("批注文件太大（超过 {} MB），无法写入", MAX_BYTES / 1024 / 1024));
    }
    write_atomic(&dst_path, &bytes).map_err(|e| format!("写批注文件失败：{}", io_msg(&e)))?;
    Ok(count)
}

/// 批注解决、删除、撤销删除之后，审阅文件里对应条目的勾选和“已删除”标记跟着改（PRD §8.3 的双向同步）。
/// 失败只记日志：批注已经写好了，审阅文件只是它的一份副本，对不上也不会被同步改错。
/// 重新打开不走这里（apply_locked 里先写审阅文件，写不进去整次失败）
fn follow_review(doc: &Path, ch: &Changes) {
    if ch.is_empty() {
        return;
    }
    if let Err(e) = crate::review::mirror(doc, ch) {
        crate::log_err!("更新审阅文件失败：{e}");
    }
}

pub(crate) fn apply_op(list: &mut Vec<Map<String, Value>>, op: &Op, missing: &mut Vec<String>, deleted: &mut Vec<Value>) -> Result<(), String> {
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
        Op::SetStatus { id, resolved, resolution, at } => {
            let Some(c) = list.iter_mut().find(|c| id_of(c) == id) else {
                missing.push(id.clone());
                return Ok(());
            };
            let current = c.get("status").and_then(Value::as_str) == Some("resolved");
            if current != *resolved {
                c.insert("status".into(), json!(if *resolved { "resolved" } else { "open" }));
                c.insert("resolution".into(), resolution.clone());
                bump(c, at);
            }
        }
        Op::ReopenApplied { id, resolved_at, at } => {
            if let Some(c) = list.iter_mut().find(|c| id_of(c) == id) {
                if c.get("status").and_then(Value::as_str) == Some("resolved")
                    && c.get("resolution").and_then(|v| v.get("at")).and_then(Value::as_str) == Some(resolved_at.as_str()) {
                    c.insert("status".into(), Value::String("open".into()));
                    c.insert("resolution".into(), Value::Null);
                    bump(c, at);
                }
            }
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
        Op::Delete { id, if_status } => {
            if let Some(st) = if_status {
                check_field("status", &json!(st))?;
            }
            if let Some(i) = list.iter().position(|x| id_of(x) == id) {
                let ok = if_status.as_deref().is_none_or(|st| list[i].get("status").and_then(Value::as_str) == Some(st));
                if ok {
                    deleted.push(Value::Object(normalize(list.remove(i))));
                }
            }
        }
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

fn msg_edited(m: &Value) -> Option<i64> {
    m.get("editedAt").and_then(Value::as_str).and_then(parse_time)
}

/// 两份同 ID 的批注合并时：同 ID 消息取 editedAt 更新的，缺失的消息补进来并按时间排序
fn merge_threads(keep: &mut Map<String, Value>, other: &Map<String, Value>) {
    let Some(other_t) = other.get("thread").and_then(Value::as_array) else { return };
    let mut added = false;
    let mut edited_ats: Vec<String> = Vec::new();
    {
        let thread = thread_mut(keep);
        for m in other_t {
            if let Some(mine) = thread.iter_mut().find(|x| x.get("id") == m.get("id")) {
                if msg_edited(m) > msg_edited(mine) {
                    *mine = m.clone();
                    if let Some(t) = m.get("editedAt").and_then(Value::as_str) {
                        edited_ats.push(t.to_string());
                    }
                }
            } else {
                thread.push(m.clone());
                added = true;
            }
        }
        if added && thread.iter().all(|m| m.get("at").and_then(Value::as_str).and_then(parse_time).is_some()) {
            thread.sort_by_key(|m| m.get("at").and_then(Value::as_str).and_then(parse_time));
        }
    }
    for t in edited_ats {
        bump(keep, &t);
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

pub(crate) fn normalize(c: Map<String, Value>) -> Map<String, Value> {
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
    let days = crate::util::days_from_civil(y, mo, d);
    Some(((days * 24 + h) * 60 + mi - off) * 60_000 + sec * 1000 + ms)
}

/// `.postil/.lock` 上的操作系统文件锁（Windows 是 LockFileEx，其他平台是 flock），进程退出时自动释放。
/// 同一进程里也不能重复加锁：已经持有时用 `apply_locked`
pub(crate) struct DirLock(File);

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
        let s = apply(&doc, &[Op::Delete { id: "c_1".into(), if_status: None }]).unwrap();
        assert!(s.comments.is_empty() && s.hash == NO_FILE && s.deleted.len() == 1);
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
        assert!(apply(&doc, &[Op::Delete { id: "x".into(), if_status: None }]).is_err());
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
        assert!(apply(&d.join("没有").join("b.md"), &[Op::Delete { id: "x".into(), if_status: None }]).is_err());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn reopening_an_applied_suggestion_respects_a_newer_resolution() {
        let dir = tmp("reopen-applied");
        let doc = dir.join("a.md");
        let stamp = "2026-11-20T10:00:00+08:00";
        let mut c = comment("c_1", "换词", stamp);
        c["status"] = json!("resolved");
        c["resolution"] = json!({ "at": stamp, "by": { "name":"作者", "kind":"human" }});
        apply(&doc, &[Op::Upsert { comment: c }]).unwrap();
        let reopen = |resolved_at: &str| Op::ReopenApplied { id: "c_1".into(), resolved_at: resolved_at.into(), at: stamp.into() };
        assert_eq!(apply(&doc, &[reopen("older")]).unwrap().comments[0]["status"], "resolved");
        assert_eq!(apply(&doc, &[reopen(stamp)]).unwrap().comments[0]["status"], "open");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_if_status_checks_under_lock_and_returns_latest() {
        let d = tmp("del-if-status");
        let doc = d.join("a.md");
        let mut c1 = comment("c_1", "第一条", "2026-11-20T10:00:00+08:00");
        c1["status"] = json!("resolved");
        let mut c2 = comment("c_2", "第二条", "2026-11-20T10:01:00+08:00");
        c2["status"] = json!("resolved");
        apply(&doc, &[Op::Upsert { comment: c1 }, Op::Upsert { comment: c2 }]).unwrap();
        // 另一写入方持锁期间把 c_1 重新打开并加回复，同时给仍为 resolved 的 c_2 加回复
        let lock = DirLock::acquire(&sidecar_dir(&doc)).unwrap();
        let doc2 = doc.clone();
        let t = std::thread::spawn(move || {
            apply(
                &doc2,
                &[
                    Op::Delete { id: "c_1".into(), if_status: Some("resolved".into()) },
                    Op::Delete { id: "c_2".into(), if_status: Some("resolved".into()) },
                ],
            )
            .unwrap()
        });
        std::thread::sleep(Duration::from_millis(120));
        let file = sidecar_path(&doc).unwrap();
        let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let arr = v["comments"].as_array_mut().unwrap();
        arr[0]["status"] = json!("open");
        arr[0]["thread"].as_array_mut().unwrap().push(json!({
            "id": "m_r1", "author": { "name": "同事", "kind": "human" }, "at": "2026-11-20T10:05:00+08:00", "body": "重新打开了"
        }));
        arr[1]["thread"].as_array_mut().unwrap().push(json!({
            "id": "m_r2", "author": { "name": "同事", "kind": "human" }, "at": "2026-11-20T10:06:00+08:00", "body": "已解决的新回复"
        }));
        write_atomic(&file, &serde_json::to_vec(&v).unwrap()).unwrap();
        drop(lock);
        let s = t.join().unwrap();
        // c_1 保留（已重新打开且含新回复）；c_2 被删，且 deleted 里是带新回复的最新版本
        assert_eq!(s.comments.len(), 1);
        assert_eq!(s.comments[0]["id"], json!("c_1"));
        assert_eq!(s.comments[0]["status"], json!("open"));
        assert_eq!(s.comments[0]["thread"].as_array().unwrap().len(), 2);
        assert_eq!(s.deleted.len(), 1);
        assert_eq!(s.deleted[0]["id"], json!("c_2"));
        assert_eq!(s.deleted[0]["thread"][1]["body"], json!("已解决的新回复"));
        // 无效的 ifStatus 报错
        assert!(apply(&doc, &[Op::Delete { id: "c_1".into(), if_status: Some("done".into()) }]).is_err());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn merge_threads_keeps_newer_edited_message_both_orders() {
        // A 编辑原消息并记录 editedAt；B 在旧副本上追加更新的回复（B.updatedAt > A.updatedAt）
        let mut a = comment("c_1", "编辑后的正文", "2026-11-20T10:00:00+08:00");
        a["thread"][0]["editedAt"] = json!("2026-11-20T10:05:00+08:00");
        a["updatedAt"] = json!("2026-11-20T10:05:00+08:00");

        let mut b = comment("c_1", "原始正文", "2026-11-20T10:00:00+08:00");
        b["thread"].as_array_mut().unwrap().push(json!({
            "id": "m_reply", "author": { "name": "同事", "kind": "human" }, "at": "2026-11-20T10:10:00+08:00", "body": "B 的回复"
        }));
        b["updatedAt"] = json!("2026-11-20T10:10:00+08:00");

        for (tag, first, second) in [("ab", a.clone(), b.clone()), ("ba", b, a)] {
            let d = tmp(&format!("merge-edit-{tag}"));
            let doc = d.join("a.md");
            apply(&doc, &[Op::Upsert { comment: first }]).unwrap();
            let s = apply(&doc, &[Op::Upsert { comment: second }]).unwrap();
            let t = s.comments[0]["thread"].as_array().unwrap();
            assert_eq!(t.len(), 2, "{tag}");
            assert_eq!(t[0]["body"], json!("编辑后的正文"), "{tag}");
            assert_eq!(t[0]["editedAt"], json!("2026-11-20T10:05:00+08:00"), "{tag}");
            assert_eq!(t[1]["body"], json!("B 的回复"), "{tag}");
            let _ = fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn enforces_max_bytes_on_write() {
        let d = tmp("max-bytes");
        let doc = d.join("a.md");
        // 先算一次短正文的基础长度，再精确构造序列化后恰好 MAX_BYTES 的批注
        let base = apply(&doc, &[Op::Upsert { comment: comment("c_1", "", "2026-11-20T10:00:00+08:00") }]).unwrap();
        let file = sidecar_path(&doc).unwrap();
        let base_len = fs::metadata(&file).unwrap().len() as usize;
        let fill = MAX_BYTES as usize - base_len;
        let exact_body = "x".repeat(fill);
        let s = apply(&doc, &[Op::Edit { id: "c_1".into(), mid: "m_c_1".into(), body: exact_body.clone(), at: "2026-11-20T10:01:00+08:00".into() }]);
        // Edit 会额外加一行 editedAt，所以改为 Upsert 精确命中 MAX_BYTES
        assert!(s.is_err(), "加 editedAt 应超出 MAX_BYTES");
        assert_eq!(load(&doc).unwrap().hash, base.hash, "写失败必须保留原文件");
        // 恰好等于 MAX_BYTES：Upsert 成功且能正常读回
        let s = apply(&doc, &[Op::Upsert { comment: comment("c_1", &exact_body, "2026-11-20T10:00:00+08:00") }]).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().len(), MAX_BYTES);
        assert_eq!(load(&doc).unwrap().hash, s.hash);
        // 再追加一条短回复：越过 MAX_BYTES，拒绝写入且原文件分毫不差
        let err = apply(&doc, &[reply("c_1", "多一点点", "2026-11-20T10:02:00+08:00", "同事")]).unwrap_err();
        assert!(err.contains("批注文件太大"), "{err}");
        assert_eq!(fs::metadata(&file).unwrap().len(), MAX_BYTES);
        assert_eq!(load(&doc).unwrap().hash, s.hash);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn copy_respects_concurrent_target_under_lock() {
        let d = tmp("copy-lock");
        let src = d.join("src.md");
        let dst = d.join("dst.md");
        apply(&src, &[Op::Upsert { comment: comment("c_src", "源批注", "2026-11-20T10:00:00+08:00") }]).unwrap();
        // 另一写入方持有目标目录锁，并在放锁前写入目标批注
        let lock = DirLock::acquire(&sidecar_dir(&dst)).unwrap();
        let (s2, d2) = (src.clone(), dst.clone());
        let t = std::thread::spawn(move || copy(&s2, &d2).unwrap());
        std::thread::sleep(Duration::from_millis(120));
        let dst_side = sidecar_path(&dst).unwrap();
        let other = json!({
            "schema": SCHEMA, "version": 1, "file": "dst.md",
            "comments": [comment("c_dst", "并发创建的目标批注", "2026-11-20T10:05:00+08:00")],
        });
        write_atomic(&dst_side, &serde_json::to_vec_pretty(&other).unwrap()).unwrap();
        drop(lock);
        assert_eq!(t.join().unwrap(), 0, "目标已有并发创建的批注时应返回 0");
        let loaded = load(&dst).unwrap();
        let ids: Vec<&str> = loaded.comments.iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["c_dst"]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn copy_preserves_future_version_and_top_extensions() {
        let d = tmp("copy-v2");
        let src = d.join("orig.md");
        let dst = d.join("saveas.md");
        let src_side = sidecar_path(&src).unwrap();
        fs::create_dir_all(src_side.parent().unwrap()).unwrap();
        let v2 = json!({
            "schema": "https://postil.dev/schema/comments-v2.json",
            "version": 2,
            "file": "orig.md",
            "reviewSession": { "id": "rs_42", "owner": "林工" },
            "comments": [comment("c_v2", "未来版本批注", "2026-11-20T10:00:00+08:00")],
        });
        fs::write(&src_side, serde_json::to_vec_pretty(&v2).unwrap()).unwrap();
        assert_eq!(copy(&src, &dst).unwrap(), 1);
        let dst_val: Value = serde_json::from_slice(&fs::read(sidecar_path(&dst).unwrap()).unwrap()).unwrap();
        assert_eq!(dst_val["version"], json!(2));
        assert_eq!(dst_val["schema"], json!("https://postil.dev/schema/comments-v2.json"));
        assert_eq!(dst_val["file"], json!("saveas.md"));
        assert_eq!(dst_val["reviewSession"], json!({ "id": "rs_42", "owner": "林工" }));
        assert!(load(&dst).unwrap().readonly, "复制后的 v2 目标应保持只读");
        // v1 自定义顶层扩展字段也应保留
        let src1 = d.join("v1.md");
        let dst1 = d.join("v1-copy.md");
        let v1 = json!({
            "version": 1, "file": "v1.md", "owner": "林工",
            "comments": [comment("c_1", "v1 批注", "2026-11-20T10:00:00+08:00")],
        });
        fs::write(sidecar_path(&src1).unwrap(), serde_json::to_vec_pretty(&v1).unwrap()).unwrap();
        assert_eq!(copy(&src1, &dst1).unwrap(), 1);
        let dst1_val: Value = serde_json::from_slice(&fs::read(sidecar_path(&dst1).unwrap()).unwrap()).unwrap();
        assert_eq!(dst1_val["owner"], json!("林工"));
        assert_eq!(dst1_val["file"], json!("v1-copy.md"));
        let _ = fs::remove_dir_all(&d);
    }
}
