//! F5 MCP Server（PRD F5.3、§8.5、§8.6、`contracts/mcp-v1.md`）
//!
//! `postil mcp` 启动基于官方 Rust SDK（`rmcp`）的 stdio MCP 服务：
//! - 应用未运行时直接读写磁盘批注与文档（加锁、按 ID 合并、原子替换）；
//! - 应用运行时通过本机单实例命名管道（`ipc.rs`）实时刷新界面、定位打开文档、查询阅读上下文、
//!   读取前端最新锚点定位与调用 WebView 渲染校验；
//! - 严格遵守 F5-05 安全边界：只操作受支持的文档和对应批注，不执行外部命令；
//! - 从 `initialize` 握手的 `clientInfo.name` 自动识别 AI 工具，并支持 `settings.ai.agentNames` 重命名。
use crate::cli::path_string;
use crate::comments::{self, Op};
use crate::docs;
use crate::ipc::{self, OpenDocReq, Request};
use crate::model::{FileStateFile, Session};
use crate::paths::Paths;
use crate::review::{self, Loc};
use crate::settings;
use crate::util::{fnv64, now_iso, now_ms, path_key};
use crate::validate;
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, JsonObject,
        ListResourceTemplatesResult, ListResourcesResult, ListToolsResult, PaginatedRequestParams,
        ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, Resource, ResourceContents,
        ResourceTemplate, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
    },
    service::{RequestContext, RoleServer},
    transport::stdio,
    ErrorData as McpError, ServerHandler, ServiceExt,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

const MAX_LIST_DOCS: usize = 500;
const MAX_SCAN_DEPTH: usize = 12;
const SKIP_DIRS: &[&str] = &[".git", ".hg", ".svn", ".postil", "node_modules", "target", "dist", "build", ".venv", "__pycache__"];
const RESERVED_WIN_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
const B32: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static ID_SEQ: AtomicU32 = AtomicU32::new(1);

const SERVER_INSTRUCTIONS: &str = "\
Postil MCP Server — 读取与处理 Markdown 文档的页边批注、查看用户当前阅读上下文、打开并定位文档、执行渲染校验。
典型闭环：先调用 get_comments 获取待处理批注（含重新定位后的当前行号与原文），修改文档后对每条已处理的批注依次调用 reply_comment 与 resolve_comment；需要确认用户所指的“这一节”时调用 get_reader_context；改完文档后可调用 validate_document 自检链接、图片、脚注、Mermaid 与公式。";

#[derive(Clone)]
pub struct PostilMcp {
    paths: Paths,
    ipc_key: String,
}

impl PostilMcp {
    pub fn new(paths: Paths) -> Self {
        let ipc_key = ipc::instance_key(&paths.data_dir);
        Self { paths, ipc_key }
    }

    fn settings(&self) -> Value {
        settings::load(&self.paths.settings_file())
    }

    fn author_for(&self, ctx: &RequestContext<RoleServer>) -> Value {
        let raw = ctx
            .peer
            .peer_info()
            .map(|p| p.client_info.name.clone())
            .unwrap_or_default();
        resolve_agent_author(&raw, &self.settings())
    }

    fn ipc_call(&self, req: &Request, timeout: Duration) -> Result<Option<ipc::Response>, String> {
        match ipc::call(&self.ipc_key, req, timeout)? {
            Some(r) if !r.ok => Err(r.error.unwrap_or_else(|| "主窗口请求失败".into())),
            response => Ok(response),
        }
    }

    fn notify_gui(&self, path: &Path, updated_doc: bool, author: &Value, action: &str) {
        let name = author.get("name").and_then(Value::as_str).map(str::to_string);
        if let Err(e) = self.ipc_call(
            &Request::NotifyComments {
                path: path_string(path),
                updated_doc,
                author: name,
                action: Some(action.to_string()),
            },
            Duration::from_secs(2),
        ) { crate::log_err!("批注已提交，通知窗口失败：{e}"); }
    }
}

/// 启动 stdio MCP 服务，客户端关闭 stdin 后平滑退出（含握手前直接 EOF）
pub async fn serve(paths: Paths) -> Result<(), String> {
    let handler = PostilMcp::new(paths);
    let running = match handler.serve(stdio()).await {
        Ok(r) => r,
        Err(rmcp::service::ServerInitializeError::ConnectionClosed(_)) => return Ok(()),
        Err(e) => return Err(format!("启动 MCP 服务失败：{e}")),
    };
    let _ = running.waiting().await;
    Ok(())
}

// ---------------------------------------------------------------------------
// 作者身份识别（F5-03、F4.1）

/// 从 MCP `clientInfo.name` 识别 AI 工具，返回 `(client_id, default_display_name)`
pub fn identify_client(raw_name: &str) -> (String, String) {
    let trimmed: String = raw_name.trim().chars().filter(|c| !c.is_control()).take(40).collect();
    if trimmed.is_empty() {
        return ("ai".into(), "AI".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("claude") {
        return ("claude-code".into(), "Claude Code".into());
    }
    if lower.contains("codex") {
        return ("codex".into(), "Codex".into());
    }
    if lower.contains("cursor") {
        return ("cursor".into(), "Cursor".into());
    }
    if lower.contains("windsurf") || lower.contains("codeium") {
        return ("windsurf".into(), "Windsurf".into());
    }
    if lower.contains("gemini") {
        return ("gemini-cli".into(), "Gemini CLI".into());
    }
    let mut slug = String::new();
    let mut prev_dash = false;
    for c in lower.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    let id = if slug.is_empty() { "ai".into() } else { slug };
    (id, trimmed)
}

/// 构造写入批注的 AI 作者对象，应用 `settings.ai.agentNames` 中的重命名配置
pub fn resolve_agent_author(raw_client_name: &str, cfg: &Value) -> Value {
    let (client_id, default_name) = identify_client(raw_client_name);
    let mut display = default_name.clone();
    if let Some(map) = cfg.get("ai").and_then(|a| a.get("agentNames")).and_then(Value::as_object) {
        let raw_trimmed = raw_client_name.trim();
        let hit = map
            .iter()
            .find(|(k, _)| {
                k.eq_ignore_ascii_case(&client_id)
                    || k.eq_ignore_ascii_case(&default_name)
                    || (!raw_trimmed.is_empty() && k.eq_ignore_ascii_case(raw_trimmed))
            })
            .and_then(|(_, v)| v.as_str())
            .map(|s| s.trim().chars().filter(|c| !c.is_control()).take(40).collect::<String>())
            .filter(|s| !s.is_empty());
        if let Some(custom) = hit {
            display = custom;
        }
    }
    json!({
        "name": display,
        "kind": "agent",
        "client": client_id
    })
}

/// 生成按时间排序的 Crockford Base32 编号（与前端 `comments.js` 一致）
pub fn new_id(prefix: &str) -> String {
    let mut t = now_ms();
    let mut time_part = ['0'; 10];
    for i in (0..10).rev() {
        time_part[i] = B32[(t % 32) as usize] as char;
        t /= 32;
    }
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let mix = fnv64(&format!("{}-{}-{}", std::process::id(), now_ms(), seq).into_bytes());
    let mut rand_part = String::with_capacity(4);
    for shift in [0u32, 5, 10, 15] {
        rand_part.push(B32[((mix >> shift) & 31) as usize] as char);
    }
    let ts: String = time_part.into_iter().collect();
    format!("{prefix}{ts}{rand_part}")
}

// ---------------------------------------------------------------------------
// F5-05 路径与文件范围安全校验

fn has_unsafe_path_syntax(raw: &str) -> bool {
    if raw.trim().is_empty() || raw.contains('\0') {
        return true;
    }
    let t = raw.trim();
    if t.starts_with(r"\\.\") || t.starts_with(r"\??\") {
        return true;
    }
    let p = Path::new(t);
    for comp in p.components() {
        if let Component::Normal(os) = comp {
            let s = os.to_string_lossy();
            let stem = s.split('.').next().unwrap_or(&s).to_ascii_uppercase();
            if RESERVED_WIN_NAMES.contains(&stem.as_str()) {
                return true;
            }
        }
    }
    false
}

fn absolutize_user_path(raw: &str) -> Result<PathBuf, String> {
    if has_unsafe_path_syntax(raw) {
        return Err("路径无效或包含不被允许的设备路径".into());
    }
    let p = Path::new(raw.trim().trim_matches('"'));
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        let cwd = std::env::current_dir().map_err(|e| format!("无法解析相对路径：{e}"))?;
        cwd.join(p)
    };
    Ok(std::path::absolute(&joined).unwrap_or(joined))
}

fn is_inside_postil_sidecar(path: &Path) -> bool {
    if path.components().any(|c| match c {
        Component::Normal(s) => s.to_string_lossy().eq_ignore_ascii_case(comments::DIR),
        _ => false,
    }) {
        return true;
    }
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().ends_with(comments::SUFFIX))
}

/// 校验目标文档路径（PRD F5-05）：
/// - 必须是已存在的普通文件；
/// - 必须是 Postil 受支持的文档类型（.md / .markdown / .mmd / .json / .yaml / .csv 等）；
/// - 禁止操作 `.postil/` 内文件与 `*.comments.json`；
/// - `allow_review_doc = false` 时禁止直接把 `*.review.md` 当文档写入批注。
fn check_doc_name(p: &Path, allow_review_doc: bool) -> Result<(), String> {
    if is_inside_postil_sidecar(&p) {
        return Err("不允许直接将 .postil 目录或 .comments.json 批注文件作为目标文档操作（F5-05）".into());
    }
    if !docs::is_supported(&p) {
        return Err(format!(
            "不支持的文件类型：{}。MCP 仅允许操作 Postil 支持的文档（如 .md、.markdown、.mmd、.json、.yaml、.csv、.txt 等）",
            p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path_string(&p))
        ));
    }
    if !allow_review_doc && review::is_review_doc(&p) {
        return Err("审阅文件（.review.md）不能再附加批注，请针对原文档调用批注工具".into());
    }
    Ok(())
}

fn validate_doc_path(raw: &str, allow_review_doc: bool) -> Result<crate::mcp_path::Document, String> {
    let requested = absolutize_user_path(raw)?;
    check_doc_name(&requested, allow_review_doc)?;
    let p = fs::canonicalize(&requested).map_err(|e| format!("无法访问文件：{raw}（{e}）"))?;
    check_doc_name(&p, allow_review_doc)?;
    let p = PathBuf::from(path_string(&p));
    let meta = fs::metadata(&p).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("找不到文件：{}", path_string(&p))
        } else {
            format!("无法访问文件：{}（{e}）", path_string(&p))
        }
    })?;
    if !meta.is_file() {
        return Err(format!("路径不是普通文件：{}", path_string(&p)));
    }
    crate::mcp_path::Document::open(p).map_err(|e| format!("文档目标不可用：{e}"))
}

fn validate_root_dir(raw: &str) -> Result<PathBuf, String> {
    let p = absolutize_user_path(raw)?;
    let meta = fs::metadata(&p).map_err(|_| format!("找不到文件夹：{}", path_string(&p)))?;
    if !meta.is_dir() {
        return Err(format!("路径不是文件夹：{}", path_string(&p)));
    }
    let root = fs::canonicalize(&p).map_err(|e| e.to_string())?;
    if is_inside_postil_sidecar(&p) || is_inside_postil_sidecar(&root) { return Err("不能扫描批注存储目录".into()); }
    Ok(PathBuf::from(path_string(&root)))
}

// ---------------------------------------------------------------------------
// 资源 URI 编解码（postil://comments/{path}）

pub const RESOURCE_PREFIX: &str = "postil://comments/";

pub fn encode_comments_uri(doc: &Path) -> String {
    let s = path_string(doc).replace('\\', "/");
    let mut out = String::with_capacity(RESOURCE_PREFIX.len() + s.len() * 2);
    out.push_str(RESOURCE_PREFIX);
    for &b in s.as_bytes() {
        let keep = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/');
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn decode_comments_uri(uri: &str) -> Result<crate::mcp_path::Document, String> {
    let Some(rest) = uri.strip_prefix(RESOURCE_PREFIX) else {
        return Err(format!("不支持的资源 URI：{uri}（应以 {RESOURCE_PREFIX} 开头）"));
    };
    if rest.is_empty() {
        return Err("资源 URI 缺少文档路径".into());
    }
    let mut decoded = validate::percent_decode(rest);
    // 兼容 `/C:/path/to/a.md` 形式
    if cfg!(windows) {
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            decoded.remove(0);
        }
    }
    validate_doc_path(&decoded, true)
}

// ---------------------------------------------------------------------------
// Rust 侧 F4.4 锚点重新定位与新建锚点构建

#[derive(Debug, Clone)]
struct Relocated {
    line: Option<u32>,
    end_line: Option<u32>,
    heading: Option<String>,
    quote: String,
    original_quote: String,
    target: Option<String>,
    /// exact | changed | lost | document
    anchor_status: &'static str,
    lost: bool,
    changed: bool,
}

fn line_of_byte(text: &str, byte_idx: usize) -> u32 {
    text.as_bytes()[..byte_idx.min(text.len())].iter().filter(|&&b| b == b'\n').count() as u32 + 1
}

fn slice_chars_tail(s: &str, max_chars: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..].iter().collect()
}

fn slice_chars_head(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn fnv32_hex(s: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for b in s.as_bytes() {
        h ^= *b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

fn bigrams(s: &str) -> HashMap<(char, char), u32> {
    let chars: Vec<char> = s.chars().filter(|c| !c.is_whitespace()).collect();
    let mut m = HashMap::new();
    for w in chars.windows(2) {
        *m.entry((w[0], w[1])).or_insert(0) += 1;
    }
    m
}

fn dice_similarity(a: &str, b: &str) -> f64 {
    let na: String = a.chars().filter(|c| !c.is_whitespace()).collect();
    let nb: String = b.chars().filter(|c| !c.is_whitespace()).collect();
    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }
    let ca = na.chars().count();
    let cb = nb.chars().count();
    if ca < 2 || cb < 2 {
        return if na.contains(&nb) || nb.contains(&na) { 0.8 } else { 0.0 };
    }
    let ma = bigrams(&na);
    let mb = bigrams(&nb);
    let mut inter = 0u32;
    for (k, va) in &ma {
        if let Some(vb) = mb.get(k) {
            inter += (*va).min(*vb);
        }
    }
    (2.0 * inter as f64) / ((ca - 1 + cb - 1) as f64)
}

/// 在已屏蔽原文批注的文本中查找全部 ATX 标题：(1基行号, 标题文字)
fn collect_headings(text: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let mut fence = None;
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    if lines.first().is_some_and(|l| l.trim() == "---") {
        for (idx, l) in lines.iter().enumerate().skip(1) {
            let t = l.trim();
            if t == "---" || t == "..." {
                i = idx + 1;
                break;
            }
        }
    }
    while i < lines.len() {
        let l = lines[i].trim_end_matches('\r');
        let t = l.trim_start();
        if let Some((ch, n)) = fence {
            if crate::validate::is_closing_fence(l, ch, n) {
                fence = None;
            }
            i += 1;
            continue;
        }
        if let Some((ch, n, _)) = crate::validate::opening_fence(l) {
            fence = Some((ch, n));
            i += 1;
            continue;
        }
        let hashes = t.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes) && t.len() > hashes && matches!(t.as_bytes()[hashes], b' ' | b'\t') {
            let h = t[hashes..].trim();
            let closed = h.trim_end_matches('#');
            let title = if closed.is_empty() || closed.ends_with([' ', '\t']) { closed.trim_end() } else { h };
            out.push((i as u32 + 1, title.to_string()));
        }
        i += 1;
    }
    out
}

fn find_quote_with_context(text: &str, quote: &str, prefix: &str, suffix: &str, near_line: Option<u32>) -> Option<(usize, usize, bool)> {
    if quote.is_empty() {
        return None;
    }
    let hits: Vec<usize> = text.match_indices(quote).map(|(i, _)| i).collect();
    if hits.is_empty() {
        return None;
    }
    if hits.len() == 1 {
        let idx = hits[0];
        let ctx_ok = (!prefix.is_empty() && text[..idx].ends_with(prefix))
            || (!suffix.is_empty() && text[idx + quote.len()..].starts_with(suffix));
        return Some((idx, idx + quote.len(), ctx_ok || (prefix.is_empty() && suffix.is_empty())));
    }
    // 多个命中：优先前后文匹配得分最高的，同分取离原行号最近的
    let near = near_line.unwrap_or(1) as i64;
    let p_chars: Vec<char> = prefix.chars().collect();
    let s_chars: Vec<char> = suffix.chars().collect();
    let mut best: Option<(usize, i64, usize)> = None;
    for &idx in &hits {
        let before: Vec<char> = text[..idx].chars().rev().take(p_chars.len()).collect();
        let p_score = p_chars.iter().rev().zip(before.iter()).take_while(|(a, b)| a == b).count();
        let after = text[idx + quote.len()..].chars();
        let s_score = s_chars.iter().zip(after).take_while(|(a, b)| **a == *b).count();
        let score = p_score + s_score;
        let ln = line_of_byte(text, idx) as i64;
        let dist = (ln - near).abs();
        let better = match best {
            None => true,
            Some((bs, bd, _)) => score > bs || (score == bs && dist < bd),
        };
        if better {
            best = Some((score, dist, idx));
        }
    }
    let (score, _, idx) = best?;
    Some((idx, idx + quote.len(), score > 0))
}

fn fuzzy_find_line(text: &str, quote: &str, near_line: Option<u32>) -> Option<(u32, u32, String)> {
    let q = quote.trim();
    if q.chars().count() < 3 {
        return None;
    }
    let near = near_line.unwrap_or(1) as i64;
    let mut best: Option<(f64, i64, u32, String)> = None;
    for (idx, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        // 在较长行上同时比较整行与同长滑动窗口
        let mut sim = dice_similarity(q, line);
        let q_len = q.chars().count();
        let l_chars: Vec<char> = line.chars().collect();
        if l_chars.len() > q_len + 4 && q_len >= 4 {
            let step = (q_len / 4).max(1);
            let win = (q_len + q_len / 4).min(l_chars.len());
            let mut pos = 0;
            while pos + q_len <= l_chars.len() {
                let end = (pos + win).min(l_chars.len());
                let sub: String = l_chars[pos..end].iter().collect();
                let s = dice_similarity(q, &sub);
                if s > sim {
                    sim = s;
                }
                pos += step;
            }
        }
        if sim >= 0.75 {
            let ln = idx as u32 + 1;
            let dist = (ln as i64 - near).abs();
            let better = match &best {
                None => true,
                Some((bs, bd, _, _)) => sim > *bs + 0.02 || ((sim - *bs).abs() <= 0.02 && dist < *bd),
            };
            if better {
                best = Some((sim, dist, ln, slice_chars_head(line, 160)));
            }
        }
    }
    best.map(|(_, _, ln, snippet)| (ln, ln, snippet))
}

/// Rust 侧对单条批注做重新定位（F4.4）；若已有运行中前端给出的 `live_loc` 则直接采纳
fn relocate_comment(masked_lf: &str, c: &Map<String, Value>, live_loc: Option<&Loc>) -> Relocated {
    let scope = c.get("scope").and_then(Value::as_str).unwrap_or("range");
    let an = c.get("anchor").and_then(Value::as_object);
    let orig_quote = an
        .and_then(|a| a.get("quote").and_then(Value::as_str))
        .or_else(|| an.and_then(|a| a.get("element")).and_then(|e| e.get("text")).and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let saved_line = an.and_then(|a| a.get("line")).and_then(Value::as_u64).map(|x| x as u32);
    let saved_end = an.and_then(|a| a.get("endLine")).and_then(Value::as_u64).map(|x| x as u32);
    let saved_heading = an
        .and_then(|a| a.get("heading"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if scope == "document" {
        return Relocated {
            line: None,
            end_line: None,
            heading: None,
            quote: String::new(),
            original_quote: String::new(),
            target: Some("全文意见".into()),
            anchor_status: "document",
            lost: false,
            changed: false,
        };
    }

    let default_target = infer_target(c);

    if let Some(loc) = live_loc {
        let line = loc.line.or(saved_line);
        let end_line = loc.end_line.or(saved_end).filter(|e| line.is_none_or(|l| *e >= l));
        let heading = match &loc.heading {
            Some(h) => (!h.trim().is_empty()).then(|| h.trim().to_string()),
            None => saved_heading,
        };
        let quote = loc
            .quote
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| orig_quote.clone());
        let status = if loc.lost {
            "lost"
        } else if loc.changed {
            "changed"
        } else {
            "exact"
        };
        return Relocated {
            line,
            end_line,
            heading,
            quote,
            original_quote: orig_quote,
            target: loc.target.clone().filter(|s| !s.trim().is_empty()).or(default_target),
            anchor_status: status,
            lost: loc.lost,
            changed: loc.changed && !loc.lost,
        };
    }

    // 表格单元格优先按表行换算
    if let Some(elem) = an.and_then(|a| a.get("element")).and_then(Value::as_object) {
        if elem.get("type").and_then(Value::as_str) == Some("table-cell") {
            let row = elem.get("row").and_then(Value::as_u64).unwrap_or(0) as u32;
            let cell_text = elem.get("text").and_then(Value::as_str).unwrap_or(&orig_quote);
            if let Some((a, b, _)) = find_quote_with_context(masked_lf, cell_text, "", "", saved_line) {
                let ln = line_of_byte(masked_lf, a);
                let end = line_of_byte(masked_lf, b.saturating_sub(1).max(a));
                return Relocated {
                    line: Some(ln),
                    end_line: Some(end),
                    heading: review::heading_at(masked_lf, ln),
                    quote: cell_text.to_string(),
                    original_quote: orig_quote,
                    target: default_target,
                    anchor_status: "exact",
                    lost: false,
                    changed: false,
                };
            }
            if let Some(l) = saved_line {
                let at = if row == 0 { l } else { l + 1 + row };
                let lines: Vec<&str> = masked_lf.lines().collect();
                if (at as usize) <= lines.len() && lines[at as usize - 1].contains('|') {
                    return Relocated {
                        line: Some(at),
                        end_line: Some(at),
                        heading: review::heading_at(masked_lf, at),
                        quote: orig_quote.clone(),
                        original_quote: orig_quote,
                        target: default_target,
                        anchor_status: "changed",
                        lost: false,
                        changed: true,
                    };
                }
            }
        }
    }

    let prefix = an.and_then(|a| a.get("prefix")).and_then(Value::as_str).unwrap_or("");
    let suffix = an.and_then(|a| a.get("suffix")).and_then(Value::as_str).unwrap_or("");

    // 1 & 2. 精确匹配（quote + prefix/suffix 或唯一 quote）
    if !orig_quote.is_empty() {
        if let Some((a, b, _)) = find_quote_with_context(masked_lf, &orig_quote, prefix, suffix, saved_line) {
            let ln = line_of_byte(masked_lf, a);
            let end = line_of_byte(masked_lf, b.saturating_sub(1).max(a));
            let cur = masked_lf[a..b].to_string();
            return Relocated {
                line: Some(ln),
                end_line: Some(end),
                heading: review::heading_at(masked_lf, ln),
                quote: cur,
                original_quote: orig_quote,
                target: default_target,
                anchor_status: "exact",
                lost: false,
                changed: false,
            };
        }
        // 多行引用的首行精确查找
        if orig_quote.contains('\n') {
            if let Some(first) = orig_quote.lines().map(str::trim).find(|l| l.chars().count() >= 4) {
                if let Some((a, _, _)) = find_quote_with_context(masked_lf, first, "", "", saved_line) {
                    let ln = line_of_byte(masked_lf, a);
                    let span = saved_end.zip(saved_line).map(|(e, s)| e.saturating_sub(s)).unwrap_or(0);
                    return Relocated {
                        line: Some(ln),
                        end_line: Some(ln + span),
                        heading: review::heading_at(masked_lf, ln),
                        quote: orig_quote.clone(),
                        original_quote: orig_quote,
                        target: default_target,
                        anchor_status: "changed",
                        lost: false,
                        changed: true,
                    };
                }
            }
        }
        // 3. 模糊匹配（Dice 相似度 ≥ 0.75，优先离原行号最近）
        if let Some((ln, end, snippet)) = fuzzy_find_line(masked_lf, &orig_quote, saved_line) {
            return Relocated {
                line: Some(ln),
                end_line: Some(end),
                heading: review::heading_at(masked_lf, ln),
                quote: snippet,
                original_quote: orig_quote,
                target: default_target,
                anchor_status: "changed",
                lost: false,
                changed: true,
            };
        }
    }

    // 4. 按标题/块回退
    if let Some(ref h) = saved_heading {
        let headings = collect_headings(masked_lf);
        if let Some((ln, title)) = headings
            .iter()
            .find(|(_, t)| t == h || t.eq_ignore_ascii_case(h) || validate::slugify(t) == validate::slugify(h))
        {
            return Relocated {
                line: Some(*ln),
                end_line: Some(*ln),
                heading: Some(title.clone()),
                quote: orig_quote.clone(),
                original_quote: orig_quote,
                target: default_target,
                anchor_status: "changed",
                lost: false,
                changed: true,
            };
        }
    }

    // 5. 失去定位
    Relocated {
        line: saved_line,
        end_line: saved_end,
        heading: saved_heading,
        quote: orig_quote.clone(),
        original_quote: orig_quote,
        target: default_target,
        anchor_status: "lost",
        lost: true,
        changed: false,
    }
}

fn infer_target(c: &Map<String, Value>) -> Option<String> {
    let an = c.get("anchor").and_then(Value::as_object);
    if let Some(e) = an.and_then(|a| a.get("element")).and_then(Value::as_object) {
        let n = |k: &str| e.get(k).and_then(Value::as_u64);
        match e.get("type").and_then(Value::as_str).unwrap_or("") {
            "table-cell" => {
                let (row, col) = (n("row").unwrap_or(0), n("col").unwrap_or(0) + 1);
                return Some(if row == 0 {
                    format!("表头第 {col} 列")
                } else {
                    format!("表格第 {row} 行第 {col} 列")
                });
            }
            "mermaid-node" => {
                return Some(format!("图表节点 {}", e.get("id").and_then(Value::as_str).unwrap_or("")));
            }
            "mermaid-edge" => return Some("图表连线".into()),
            _ => {}
        }
    }
    (c.get("scope").and_then(Value::as_str) == Some("block")).then(|| "整块".into())
}

// ---------------------------------------------------------------------------
// 工具逻辑实现（10 个工具 + 1 个资源）

fn format_mtime(meta: &fs::Metadata) -> Option<String> {
    let ms = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    Some(format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60))
}

fn scan_supported_docs(root: &Path, out: &mut Vec<PathBuf>, truncated: &mut bool, depth: usize) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_LIST_DOCS {
        *truncated = true;
        return;
    }
    let Ok(_pins) = crate::mcp_path::pin_dirs(root) else { *truncated = true; return };
    let Ok(rd) = fs::read_dir(root) else { *truncated = true; return };
    let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
    entries.sort();
    for p in entries {
        if out.len() >= MAX_LIST_DOCS {
            *truncated = true;
            return;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') || SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name)) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&p) else { *truncated = true; continue };
        if crate::mcp_path::is_link(&meta) { continue; }
        if meta.is_dir() {
            scan_supported_docs(&p, out, truncated, depth + 1);
        } else if p.is_file() && docs::is_supported(&p) && !review::is_review_doc(&p) {
            out.push(p);
        }
    }
}

fn doc_summary(paths: &Paths, global_mode: crate::inline::StorageMode, p: &Path, is_open: bool) -> Option<Value> {
    let target = validate_doc_path(&p.to_string_lossy(), true).ok()?;
    let p: &Path = &target;
    let meta = fs::metadata(p).ok()?;
    if !meta.is_file() {
        return None;
    }
    let snap = comments::load_with(paths, p, global_mode, false).ok();
    let (open_cnt, resolved_cnt, storage) = match snap {
        Some(s) => {
            let open = s.comments.iter().filter(|c| c.get("status").and_then(Value::as_str) != Some("resolved")).count();
            let resolved = s.comments.len().saturating_sub(open);
            let st = match s.storage {
                crate::inline::StorageMode::Inline => "inline",
                crate::inline::StorageMode::Sidecar => "sidecar",
            };
            (open, resolved, st)
        }
        None => (0, 0, "sidecar"),
    };
    Some(json!({
        "path": path_string(p),
        "name": p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "open": is_open,
        "openComments": open_cnt,
        "resolvedComments": resolved_cnt,
        "storage": storage,
        "modifiedAt": format_mtime(&meta),
    }))
}

impl PostilMcp {
    fn tool_list_documents(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let mut seen: HashSet<String> = HashSet::new();
        let mut docs_out: Vec<Value> = Vec::new();
        let mut truncated = false;

        if let Some(root_raw) = args.get("root").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            let root = validate_root_dir(root_raw)?;
            let open_set: HashSet<String> = self
                .ipc_call(&Request::ListState, Duration::from_secs(2))?
                .and_then(|r| r.data)
                .and_then(|d| d.get("openFiles").and_then(Value::as_array).cloned())
                .unwrap_or_default()
                .into_iter()
                .filter_map(|v| v.as_str().map(path_key))
                .collect();
            let mut found = Vec::new();
            scan_supported_docs(&root, &mut found, &mut truncated, 0);
            for p in found {
                let k = path_key(&path_string(&p));
                if seen.insert(k.clone()) {
                    if let Some(item) = doc_summary(&self.paths, global_mode, &p, open_set.contains(&k)) {
                        docs_out.push(item);
                    }
                }
            }
            return Ok(json!({
                "source": "root",
                "root": path_string(&root),
                "truncated": truncated,
                "documents": docs_out,
            }));
        }

        // 未指定 root：优先读取运行中 Postil 的已打开文档与工作区
        if let Some(resp) = self.ipc_call(&Request::ListState, Duration::from_secs(2))? {
            if let Some(data) = resp.data {
                let open_files: Vec<String> = data
                    .get("openFiles")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let workspaces: Vec<String> = data
                    .get("workspaces")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                for f in &open_files {
                    let p = PathBuf::from(f);
                    if docs::is_supported(&p) && !is_inside_postil_sidecar(&p) && seen.insert(path_key(f)) {
                        if let Some(item) = doc_summary(&self.paths, global_mode, &p, true) {
                            docs_out.push(item);
                        }
                    }
                }
                for ws in &workspaces {
                    let root = Path::new(ws);
                    if root.is_dir() {
                        let mut found = Vec::new();
                        scan_supported_docs(root, &mut found, &mut truncated, 0);
                        for p in found {
                            if docs_out.len() >= MAX_LIST_DOCS {
                                truncated = true;
                                break;
                            }
                            let k = path_key(&path_string(&p));
                            if seen.insert(k) {
                                if let Some(item) = doc_summary(&self.paths, global_mode, &p, false) {
                                    docs_out.push(item);
                                }
                            }
                        }
                    }
                }
                return Ok(json!({
                    "source": "running",
                    "workspaces": workspaces,
                    "truncated": truncated,
                    "documents": docs_out,
                }));
            }
        }

        // 回退到上次保存的会话与最近文件记录
        if let Ok(bytes) = fs::read(self.paths.session_file()) {
            if let Ok(session) = serde_json::from_slice::<Session>(&bytes) {
                for w in session.windows.iter().rev() {
                    for t in &w.tabs {
                        if let Some(f) = &t.path {
                            let p = PathBuf::from(f);
                            if docs::is_supported(&p) && !is_inside_postil_sidecar(&p) && seen.insert(path_key(f)) {
                                if let Some(item) = doc_summary(&self.paths, global_mode, &p, false) {
                                    docs_out.push(item);
                                }
                            }
                        }
                    }
                    if let Some(ws) = &w.workspace {
                        let root = Path::new(ws);
                        if root.is_dir() {
                            let mut found = Vec::new();
                            scan_supported_docs(root, &mut found, &mut truncated, 0);
                            for p in found {
                                if docs_out.len() >= MAX_LIST_DOCS {
                                    truncated = true;
                                    break;
                                }
                                let k = path_key(&path_string(&p));
                                if seen.insert(k) {
                                    if let Some(item) = doc_summary(&self.paths, global_mode, &p, false) {
                                        docs_out.push(item);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Ok(bytes) = fs::read(self.paths.file_state_file()) {
            if let Ok(mut fsf) = serde_json::from_slice::<FileStateFile>(&bytes) {
                fsf.files.sort_by(|a, b| b.at.cmp(&a.at));
                for f in fsf.files.into_iter().take(50) {
                    let p = PathBuf::from(&f.path);
                    if docs::is_supported(&p) && !is_inside_postil_sidecar(&p) && seen.insert(path_key(&f.path)) {
                        if let Some(item) = doc_summary(&self.paths, global_mode, &p, false) {
                            docs_out.push(item);
                        }
                    }
                }
            }
        }
        Ok(json!({
            "source": "session",
            "truncated": truncated,
            "documents": docs_out,
        }))
    }

    fn tool_get_comments(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let doc = validate_doc_path(raw_path, true)?;
        let status_filter = args.get("status").and_then(Value::as_str).unwrap_or("open");
        if !matches!(status_filter, "open" | "resolved" | "all") {
            return Err(format!("无效的 status 参数：{status_filter}（可选 open、resolved、all）"));
        }
        let prio_filter = args.get("priority").and_then(Value::as_str);
        if let Some(p) = prio_filter {
            if !matches!(p, "must" | "should" | "could") {
                return Err(format!("无效的 priority 参数：{p}（可选 must、should、could）"));
            }
        }

        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        review::sync_with(&self.paths, &doc, global_mode)?;
        let snap = comments::load_with(&self.paths, &doc, global_mode, false)?;

        // 如果主进程开着且已打开这份文档，优先获取阅读视图的实时重定位结果
        let disk = docs::read_doc(&doc.to_string_lossy(), None)?;
        let live_locs: HashMap<String, Loc> = self
            .ipc_call(&Request::GetCommentLocs { path: path_string(&doc) }, Duration::from_secs(3))?
            .and_then(|r| r.data)
            .filter(|d| d["hash"].as_str() == Some(disk.hash.as_str()))
            .and_then(|d| serde_json::from_value(d["locs"].clone()).ok())
            .unwrap_or_default();
        let doc_text_lf = disk.text.replace("\r\n", "\n").replace('\r', "\n");
        let masked_lf = crate::inline::mask_postil_comments(&doc_text_lf);

        let mut open_count = 0usize;
        let mut resolved_count = 0usize;
        let mut items = Vec::new();
        let mut lost_items = Vec::new();

        for v in &snap.comments {
            let Some(c) = v.as_object() else { continue };
            let st = c.get("status").and_then(Value::as_str).unwrap_or("open");
            if st == "resolved" {
                resolved_count += 1;
            } else {
                open_count += 1;
            }
            if status_filter == "open" && st == "resolved" {
                continue;
            }
            if status_filter == "resolved" && st != "resolved" {
                continue;
            }
            if let Some(want_p) = prio_filter {
                if c.get("priority").and_then(Value::as_str) != Some(want_p) {
                    continue;
                }
            }
            let id = c.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let rel = relocate_comment(&masked_lf, c, live_locs.get(&id));
            if rel.lost {
                lost_items.push(json!({
                    "id": id,
                    "originalQuote": rel.original_quote,
                    "line": rel.line,
                    "heading": rel.heading,
                }));
            }
            items.push(json!({
                "id": id,
                "kind": c.get("kind").cloned().unwrap_or_else(|| json!("comment")),
                "priority": c.get("priority").cloned().unwrap_or(Value::Null),
                "status": st,
                "scope": c.get("scope").cloned().unwrap_or_else(|| json!("range")),
                "line": rel.line,
                "endLine": rel.end_line,
                "heading": rel.heading,
                "quote": rel.quote,
                "originalQuote": rel.original_quote,
                "target": rel.target,
                "anchorStatus": rel.anchor_status,
                "lost": rel.lost,
                "changed": rel.changed,
                "suggestion": c.get("suggestion").cloned().unwrap_or(Value::Null),
                "resolution": c.get("resolution").cloned().unwrap_or(Value::Null),
                "thread": c.get("thread").cloned().unwrap_or_else(|| json!([])),
                "createdAt": c.get("createdAt").cloned().unwrap_or(Value::Null),
                "updatedAt": c.get("updatedAt").cloned().unwrap_or(Value::Null),
            }));
        }

        Ok(json!({
            "path": path_string(&doc),
            "storage": match snap.storage {
                crate::inline::StorageMode::Inline => "inline",
                crate::inline::StorageMode::Sidecar => "sidecar",
            },
            "total": snap.comments.len(),
            "openCount": open_count,
            "resolvedCount": resolved_count,
            "lostCount": lost_items.len(),
            "lostComments": lost_items,
            "comments": items,
        }))
    }

    fn tool_add_comment(&self, args: &Map<String, Value>, author: &Value) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let doc = validate_doc_path(raw_path, false)?;
        let kind = args.get("kind").and_then(Value::as_str).unwrap_or("comment");
        if !matches!(kind, "comment" | "suggestion" | "question") {
            return Err(format!("无效的 kind：{kind}（可选 comment、suggestion、question）"));
        }
        let body = args.get("body").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let replace = args.get("replace").and_then(Value::as_str).map(str::to_string);
        if kind == "suggestion" {
            if replace.is_none() {
                return Err("kind 为 suggestion 时需要提供 replace 字段（替换后的新文字，空字符串表示删除）".into());
            }
        } else if body.is_empty() {
            return Err("批注正文 body 不能为空".into());
        }
        let priority = match args.get("priority") {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(s)) if matches!(s.as_str(), "must" | "should" | "could") => json!(s),
            Some(other) => return Err(format!("无效的 priority：{other}（可选 must、should、could）")),
        };

        let doc_data = docs::read_doc(&doc.to_string_lossy(), None)?;
        let text_lf = doc_data.text.replace("\r\n", "\n").replace('\r', "\n");
        let masked_lf = crate::inline::mask_postil_comments(&text_lf);
        let lines: Vec<&str> = masked_lf.lines().collect();

        let anchor_obj = args.get("anchor").and_then(Value::as_object);
        let q_arg = anchor_obj.and_then(|a| a.get("quote")).and_then(Value::as_str).filter(|s| !s.is_empty());
        let l_arg = anchor_obj.and_then(|a| a.get("line")).and_then(Value::as_u64).map(|x| x as u32);
        let end_l_arg = anchor_obj.and_then(|a| a.get("endLine")).and_then(Value::as_u64).map(|x| x as u32);
        let h_arg = anchor_obj.and_then(|a| a.get("heading")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());

        if kind == "suggestion" && q_arg.is_none() {
            return Err("修改建议需要精确的 anchor.quote，请提供要替换的原文片段".into());
        }
        let (scope, anchor_val, resolved_line, resolved_heading) = if let Some(q) = q_arg {
            let hit = if kind == "suggestion" {
                let start_line = l_arg.unwrap_or(1);
                let end_line = end_l_arg.unwrap_or_else(|| l_arg.map_or(u32::MAX, |l| l.saturating_add(q.matches('\n').count() as u32)));
                let mut counted = 0;
                let mut line = 1u32;
                let span = q.bytes().take(q.len() - 1).filter(|&b| b == b'\n').count() as u32;
                let mut hits = masked_lf.match_indices(q).filter(|(at, _)| {
                    line += masked_lf[counted..*at].bytes().filter(|&b| b == b'\n').count() as u32;
                    counted = *at;
                    line >= start_line && line.saturating_add(span) <= end_line
                });
                let first = hits.next();
                if first.is_none() || hits.next().is_some() {
                    return Err("无法在指定范围唯一确定建议原文，请核对引用和行号".into());
                }
                first.map(|(a, _)| (a, a + q.len(), true))
            } else {
                find_quote_with_context(&masked_lf, q, "", "", l_arg)
            };
            let Some((a, b, _)) = hit else {
                return Err(format!("在文档中找不到原文片段「{q}」，请检查文本或改用 line / heading 定位"));
            };
            let ln = line_of_byte(&masked_lf, a);
            let end_ln = line_of_byte(&masked_lf, b.saturating_sub(1).max(a));
            let pref = slice_chars_tail(&masked_lf[..a], 32);
            let suff = slice_chars_head(&masked_lf[b..], 32);
            let heading = review::heading_at(&masked_lf, ln);
            let block_line = lines.get(ln as usize - 1).copied().unwrap_or(q);
            (
                "range",
                json!({
                    "quote": q,
                    "prefix": pref,
                    "suffix": suff,
                    "line": ln,
                    "endLine": end_ln,
                    "heading": heading,
                    "blockHash": fnv32_hex(block_line),
                    "element": null,
                }),
                Some(ln),
                heading,
            )
        } else if let Some(ln) = l_arg {
            if ln == 0 || (ln as usize) > lines.len().max(1) {
                return Err(format!("行号 {ln} 超出文档范围（共 {} 行）", lines.len()));
            }
            let end_ln = end_l_arg.unwrap_or(ln).clamp(ln, lines.len().max(1) as u32);
            let slice_text = lines[(ln as usize - 1)..(end_ln as usize).min(lines.len())].join("\n");
            let snippet = slice_chars_head(slice_text.trim(), 160);
            let heading = review::heading_at(&masked_lf, ln);
            (
                "block",
                json!({
                    "quote": snippet,
                    "prefix": "",
                    "suffix": "",
                    "line": ln,
                    "endLine": end_ln,
                    "heading": heading,
                    "blockHash": fnv32_hex(&slice_text),
                    "element": null,
                }),
                Some(ln),
                heading,
            )
        } else if let Some(h) = h_arg {
            let headings = collect_headings(&masked_lf);
            let hit = headings
                .iter()
                .find(|(_, t)| t == h || t.eq_ignore_ascii_case(h) || validate::slugify(t) == validate::slugify(h))
                .cloned();
            let Some((ln, title)) = hit else {
                let avail: Vec<String> = headings.into_iter().take(10).map(|(l, t)| format!("第 {l} 行: {t}")).collect();
                return Err(format!("文档中找不到标题「{h}」。可用标题：{}", if avail.is_empty() { "（无）".into() } else { avail.join("；") }));
            };
            (
                "block",
                json!({
                    "quote": title,
                    "prefix": "",
                    "suffix": "",
                    "line": ln,
                    "endLine": ln,
                    "heading": title,
                    "blockHash": fnv32_hex(lines.get(ln as usize - 1).copied().unwrap_or("")),
                    "element": null,
                }),
                Some(ln),
                Some(title),
            )
        } else {
            if kind == "suggestion" {
                return Err("修改建议必须提供 anchor（至少提供 quote）以指定要替换的原文".into());
            }
            ("document", Value::Null, None, None)
        };

        let id = new_id("c_");
        let mid = new_id("m_");
        let now = now_iso();
        let comment = json!({
            "id": id,
            "kind": kind,
            "priority": priority,
            "status": "open",
            "scope": scope,
            "anchor": anchor_val,
            "suggestion": replace.map(|r| json!({ "replace": r })).unwrap_or(Value::Null),
            "resolution": null,
            "thread": [
                {
                    "id": mid,
                    "author": author,
                    "at": now,
                    "body": body,
                }
            ],
            "createdAt": now,
            "updatedAt": now,
        });

        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let res = comments::apply_guarded(
            &|| doc.verify(),
            &self.paths,
            &doc,
            global_mode,
            &[Op::Upsert { comment }],
            Some(&doc_data.hash),
            None,
        )?;
        self.notify_gui(&doc, res.doc.is_some(), author, "add");
        Ok(json!({
            "ok": true,
            "id": id,
            "path": path_string(&doc),
            "storage": match res.snapshot.storage {
                crate::inline::StorageMode::Inline => "inline",
                crate::inline::StorageMode::Sidecar => "sidecar",
            },
            "scope": scope,
            "line": resolved_line,
            "heading": resolved_heading,
        }))
    }

    fn tool_reply_comment(&self, args: &Map<String, Value>, author: &Value) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("缺少必填参数 id")?;
        let body = args.get("body").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("回复内容 body 不能为空")?;
        let doc = validate_doc_path(raw_path, false)?;
        let mid = new_id("m_");
        let now = now_iso();
        let message = json!({
            "id": mid,
            "author": author,
            "at": now,
            "body": body,
        });
        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let res = comments::apply_guarded(
            &|| doc.verify(),
            &self.paths,
            &doc,
            global_mode,
            &[Op::Reply { id: id.to_string(), message }],
            None,
            None,
        )?;
        if res.snapshot.missing.iter().any(|m| m == id) {
            return Err(format!("找不到批注 {id}"));
        }
        self.notify_gui(&doc, res.doc.is_some(), author, "reply");
        Ok(json!({
            "ok": true,
            "id": id,
            "messageId": mid,
            "path": path_string(&doc),
        }))
    }

    fn tool_resolve_comment(&self, args: &Map<String, Value>, author: &Value) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("缺少必填参数 id")?;
        let note = args.get("note").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let doc = validate_doc_path(raw_path, false)?;
        let now = now_iso();
        let mut resolution = Map::new();
        resolution.insert("by".into(), author.clone());
        resolution.insert("at".into(), json!(now));
        if let Some(n) = note {
            resolution.insert("note".into(), json!(n));
        }


        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let res = comments::apply_guarded(
            &|| doc.verify(),
            &self.paths,
            &doc,
            global_mode,
            &[Op::SetStatus { id: id.to_string(), resolved: true, resolution: Value::Object(resolution), at: now }],
            None,
            None,
        )?;
        if res.snapshot.missing.iter().any(|m| m == id) {
            return Err(format!("找不到批注 {id}"));
        }
        self.notify_gui(&doc, res.doc.is_some(), author, "resolve");
        Ok(json!({
            "ok": true,
            "id": id,
            "status": "resolved",
            "path": path_string(&doc),
        }))
    }

    fn tool_reopen_comment(&self, args: &Map<String, Value>, author: &Value) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("缺少必填参数 id")?;
        let doc = validate_doc_path(raw_path, false)?;
        let now = now_iso();


        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let res = comments::apply_guarded(
            &|| doc.verify(),
            &self.paths,
            &doc,
            global_mode,
            &[Op::SetStatus { id: id.to_string(), resolved: false, resolution: Value::Null, at: now }],
            None,
            None,
        )?;
        if res.snapshot.missing.iter().any(|m| m == id) {
            return Err(format!("找不到批注 {id}"));
        }
        self.notify_gui(&doc, res.doc.is_some(), author, "reopen");
        Ok(json!({
            "ok": true,
            "id": id,
            "status": "open",
            "path": path_string(&doc),
        }))
    }

    fn tool_delete_comment(&self, args: &Map<String, Value>, author: &Value) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("缺少必填参数 id")?;
        let doc = validate_doc_path(raw_path, false)?;

        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let res = comments::apply_guarded(
            &|| doc.verify(),
            &self.paths,
            &doc,
            global_mode,
            &[Op::Delete { id: id.to_string(), if_status: None }],
            None,
            None,
        )?;
        if res.snapshot.deleted.is_empty() {
            return Err(format!("找不到批注 {id}"));
        }
        self.notify_gui(&doc, res.doc.is_some(), author, "delete");
        Ok(json!({
            "ok": true,
            "id": id,
            "deleted": true,
            "path": path_string(&doc),
        }))
    }

    fn tool_open_document(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let doc = validate_doc_path(raw_path, true)?;
        let line = args.get("line").and_then(Value::as_u64).map(|x| (x as u32).max(1));
        let heading = args.get("heading").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let comment_id = args.get("comment_id").or_else(|| args.get("commentId")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let mode = args.get("mode").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        if let Some(ref m) = mode {
            if !crate::model::MODES.contains(&m.as_str()) {
                return Err(format!("无效的 mode：{m}（可选 read、source、split）"));
            }
        }

        let req = OpenDocReq {
            path: path_string(&doc),
            line,
            heading: heading.clone(),
            comment_id: comment_id.clone(),
            mode: mode.clone(),
        };

        // 1. 若主进程已经在运行，直接走本地 IPC
        match ipc::call(&self.ipc_key, &Request::OpenDocument(req.clone()), Duration::from_secs(5)) {
            Ok(Some(r)) if r.ok => {
                return Ok(json!({
                    "ok": true,
                    "path": req.path,
                    "launched": false,
                    "line": line,
                    "heading": heading,
                    "commentId": comment_id,
                    "mode": mode,
                }));
            }
            Ok(Some(r)) => return Err(r.error.unwrap_or_else(|| "主进程打开文档失败".into())),
            Err(e) => return Err(e),
            Ok(None) => {}
        }

        // 2. 主进程未运行：拉起当前可执行文件（严格 Stdio::null()，绝不继承 MCP 的 stdio 管道！）
        let exe = std::env::current_exe().map_err(|e| format!("无法获取 Postil 可执行文件路径：{e}"))?;
        let open_arg = match line {
            Some(l) => format!("{}:{l}", req.path),
            None => req.path.clone(),
        };
        let mut cmd = Command::new(&exe);
        cmd.arg(&open_arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.spawn().map_err(|e| format!("启动 Postil 失败：{e}"))?;

        // 等待主进程命名管道就绪（最多 10 秒），就绪后补发精确定位（heading / comment_id / mode）
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() { return Err("已启动 Postil，但未收到打开文件的回执".into()); }
            match ipc::call(&self.ipc_key, &Request::OpenDocument(req.clone()), remaining)? {
                Some(r) if r.ok => break,
                Some(r) => return Err(r.error.unwrap_or_else(|| "打开或定位失败".into())),
                None => std::thread::sleep(Duration::from_millis(80)),
            }
        }

        Ok(json!({
            "ok": true,
            "path": req.path,
            "launched": true,
            "line": line,
            "heading": heading,
            "commentId": comment_id,
            "mode": mode,
        }))
    }

    fn tool_get_reader_context(&self) -> Result<Value, String> {
        match ipc::call(&self.ipc_key, &Request::GetReaderContext, Duration::from_secs(4)) {
            Ok(Some(r)) if r.ok => Ok(r.data.unwrap_or_else(|| json!({ "running": true, "open": false }))),
            Ok(Some(r)) => Err(r.error.unwrap_or_else(|| "获取阅读上下文失败".into())),
            Ok(None) => Ok(json!({
                "running": false,
                "open": false,
                "path": null,
                "mode": null,
                "dirty": false,
                "workspace": null,
                "viewport": null,
                "heading": null,
                "visibleHeadings": [],
                "selection": null,
                "activeCommentId": null,
                "note": "Postil 桌面应用当前未运行"
            })),
            Err(e) => Err(e),
        }
    }

    fn tool_validate_document(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let raw_path = args.get("path").and_then(Value::as_str).ok_or("缺少必填参数 path")?;
        let doc = validate_doc_path(raw_path, true)?;
        let data = docs::read_doc(&doc.to_string_lossy(), None)?;

        let path = path_string(&doc);
        // 命名管道单帧上限 16 MiB。大文档直接走后台渲染，给 JSON 转义留出余量。
        let reply = if data.text.len() > 2 * 1024 * 1024 { None } else {
            self.ipc_call(
                &Request::ValidateRender { path: path.clone(), text: data.text.clone() },
                Duration::from_secs(8),
            )?
        };
        let rendered = match reply.and_then(|r| r.data) {
            // 旧阅读器缺少代码范围与新版修复规则，交给本版本的后台渲染器。
            Some(report) if report.get("literalRanges").is_some_and(Value::is_array)
                && report.get("checked").and_then(Value::as_bool) == Some(true) =>
                serde_json::from_value::<crate::headless::RenderReport>(report).map_err(|e| e.to_string())?,
            _ => crate::headless::render(&path, &data.text)?,
        };
        let result = rendered.finish(&doc, &data.text)?;
        serde_json::to_value(result).map_err(|e| e.to_string())
    }

    fn read_comments_resource(&self, uri: &str) -> Result<String, String> {
        let doc = decode_comments_uri(uri)?;
        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        review::sync_with(&self.paths, &doc, global_mode)?;
        let snap = comments::load_with(&self.paths, &doc, global_mode, false)?;
        let payload = json!({
            "schema": comments::SCHEMA,
            "version": comments::FORMAT_VERSION,
            "file": doc.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            "path": path_string(&doc),
            "storage": match snap.storage {
                crate::inline::StorageMode::Inline => "inline",
                crate::inline::StorageMode::Sidecar => "sidecar",
            },
            "comments": snap.comments,
        });
        serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())
    }

    fn list_comment_resources(&self) -> Result<Vec<Resource>, String> {
        let cfg = self.settings();
        let global_mode = settings::comment_storage(&cfg);
        let mut paths = Vec::new();
        let mut seen = HashSet::new();

        if let Some(resp) = self.ipc_call(&Request::ListState, Duration::from_secs(2))? {
            if let Some(arr) = resp.data.as_ref().and_then(|d| d.get("openFiles")).and_then(Value::as_array) {
                for v in arr {
                    if let Some(f) = v.as_str() {
                        if seen.insert(path_key(f)) {
                            paths.push(PathBuf::from(f));
                        }
                    }
                }
            }
        } else if let Ok(bytes) = fs::read(self.paths.session_file()) {
            if let Ok(session) = serde_json::from_slice::<Session>(&bytes) {
                for w in &session.windows {
                    for t in &w.tabs {
                        if let Some(f) = &t.path {
                            if seen.insert(path_key(f)) {
                                paths.push(PathBuf::from(f));
                            }
                        }
                    }
                }
            }
        }

        let mut out = Vec::new();
        for p in paths {
            if !p.is_file() || !docs::is_supported(&p) || is_inside_postil_sidecar(&p) {
                continue;
            }
            let Ok(p) = validate_doc_path(&p.to_string_lossy(), true) else { continue };
            let cnt = match comments::load_with(&self.paths, &p, global_mode, false) {
                Ok(s) if !s.comments.is_empty() => s.comments.len(),
                Ok(_) => continue,
                Err(e) => { crate::log_err!("资源列表读取批注失败：{e}"); continue; }
            };
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path_string(&p));
            out.push(
                Resource::new(encode_comments_uri(&p), format!("{name} 批注"))
                    .with_description(format!("{} 的 Postil 批注 JSON（当前 {cnt} 条）", path_string(&p)))
                    .with_mime_type("application/json"),
            );
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// 工具定义（JSON Schema）

fn schema(v: Value) -> Arc<JsonObject> {
    match v {
        Value::Object(m) => Arc::new(m),
        _ => Arc::new(JsonObject::new()),
    }
}

pub fn tool_definitions() -> Vec<Tool> {
    vec![
        Tool::new(
            "list_documents",
            "列出工作区、当前已打开或指定目录下的受支持文档，含未解决批注数与最后修改时间。",
            schema(json!({
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "可选：要扫描的目录路径；省略时列出 Postil 当前已打开及工作区里的文档" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(true).open_world(false)),
        Tool::new(
            "get_comments",
            "先同步审阅文件进度（可能写回批注），再读取批注列表（含重新定位后的当前行号、标题和原文片段；失去定位的批注单独标出）。",
            schema(json!({
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "status": { "type": "string", "enum": ["open", "resolved", "all"], "default": "open", "description": "筛选状态，默认 open（仅待处理）" },
                    "priority": { "type": "string", "enum": ["must", "should", "could"], "description": "可选：按优先级筛选" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).open_world(false)),
        Tool::new(
            "add_comment",
            "在指定文档上新增一条批注（AI 主动发起批注，如向作者提问、指出问题或给出修改建议）。anchor 支持 quote / line / heading 三选一，省略时作为全文意见。",
            schema(json!({
                "type": "object",
                "required": ["path", "body"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "anchor": {
                        "type": "object",
                        "description": "定位锚点（quote / line / heading 三选一；省略为全文意见）",
                        "properties": {
                            "quote": { "type": "string", "description": "要批注的原文片段" },
                            "line": { "type": "integer", "minimum": 1, "description": "1 基源码行号" },
                            "endLine": { "type": "integer", "minimum": 1, "description": "可选：结束源码行号" },
                            "heading": { "type": "string", "description": "目标章节标题文字" }
                        },
                        "additionalProperties": false
                    },
                    "kind": { "type": "string", "enum": ["comment", "suggestion", "question"], "default": "comment", "description": "批注类型：评论 / 修改建议 / 提问" },
                    "body": { "type": "string", "description": "批注或提问正文" },
                    "priority": { "type": "string", "enum": ["must", "should", "could"], "description": "可选优先级：必改 / 建议 / 可选" },
                    "replace": { "type": "string", "description": "kind 为 suggestion 时的替换文字（空字符串表示删除原文）" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(false).open_world(false)),
        Tool::new(
            "reply_comment",
            "向已有批注的讨论线程追加一条回复（例如写明修改说明或回答提问）。",
            schema(json!({
                "type": "object",
                "required": ["path", "id", "body"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "id": { "type": "string", "description": "批注 ID（如 c_01JDX...）" },
                    "body": { "type": "string", "description": "回复正文" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(false).open_world(false)),
        Tool::new(
            "resolve_comment",
            "将指定批注标为已解决，可选附带处理说明。",
            schema(json!({
                "type": "object",
                "required": ["path", "id"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "id": { "type": "string", "description": "批注 ID" },
                    "note": { "type": "string", "description": "可选：处理说明" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(false).idempotent(true).open_world(false)),
        Tool::new(
            "reopen_comment",
            "重新打开一条已解决的批注。",
            schema(json!({
                "type": "object",
                "required": ["path", "id"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "id": { "type": "string", "description": "批注 ID" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(false).idempotent(true).open_world(false)),
        Tool::new(
            "delete_comment",
            "删除指定批注。",
            schema(json!({
                "type": "object",
                "required": ["path", "id"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "id": { "type": "string", "description": "批注 ID" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(true).open_world(false)),
        Tool::new(
            "open_document",
            "让 Postil 打开文档并定位到指定行号、标题或批注，可选切换阅读/源码/分屏模式（Postil 未运行时自动启动）。",
            schema(json!({
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" },
                    "line": { "type": "integer", "minimum": 1, "description": "可选：1 基源码行号" },
                    "heading": { "type": "string", "description": "可选：要跳转的标题文字或锚点" },
                    "comment_id": { "type": "string", "description": "可选：要定位并激活的批注 ID" },
                    "mode": { "type": "string", "enum": ["read", "source", "split"], "description": "可选：视图模式" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false).destructive(false).idempotent(true).open_world(false)),
        Tool::new(
            "get_reader_context",
            "读取 Postil 当前活动窗口的阅读上下文：当前文件、模式、视口内行范围与标题、选中的文字和行号。",
            schema(json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(true).open_world(false)),
        Tool::new(
            "validate_document",
            "校验文档中的 Mermaid 语法、KaTeX 公式、相对链接、本地图片、脚注定义与标题层级，返回问题清单与自动修复建议。",
            schema(json!({
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "文档绝对路径" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(true).open_world(false)),
    ]
}

fn tool_ok(v: Value) -> CallToolResponse {
    let text = serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string());
    CallToolResult::success(vec![ContentBlock::text(text)]).into()
}

fn tool_err(msg: String) -> CallToolResponse {
    CallToolResult::error(vec![ContentBlock::text(msg)]).into()
}

// ---------------------------------------------------------------------------
// rmcp ServerHandler 实现

impl ServerHandler for PostilMcp {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder().enable_tools().enable_resources().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("postil", crate::commands::VERSION))
            .with_instructions(SERVER_INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(tool_definitions()))
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        tool_definitions().into_iter().find(|t| t.name == name)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let name = request.name.to_string();
        let args = request.arguments.unwrap_or_default();
        let author = self.author_for(&context);
        let me = self.clone();

        // 校验工具名是否存在；不存在返回标准 JSON-RPC -32601/-32602
        if self.get_tool(&name).is_none() {
            return Err(McpError::invalid_params(format!("未知工具：{name}"), None));
        }

        let res = tokio::task::spawn_blocking(move || match name.as_str() {
            "list_documents" => me.tool_list_documents(&args),
            "get_comments" => me.tool_get_comments(&args),
            "add_comment" => me.tool_add_comment(&args, &author),
            "reply_comment" => me.tool_reply_comment(&args, &author),
            "resolve_comment" => me.tool_resolve_comment(&args, &author),
            "reopen_comment" => me.tool_reopen_comment(&args, &author),
            "delete_comment" => me.tool_delete_comment(&args, &author),
            "open_document" => me.tool_open_document(&args),
            "get_reader_context" => me.tool_get_reader_context(),
            "validate_document" => me.tool_validate_document(&args),
            _ => Err(format!("未知工具：{name}")),
        })
        .await
        .map_err(|e| McpError::internal_error(format!("执行工具失败：{e}"), None))?;

        Ok(match res {
            Ok(v) => tool_ok(v),
            Err(msg) => tool_err(msg),
        })
    }

    async fn list_resource_templates(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, McpError> {
        let tpl = ResourceTemplate::new("postil://comments/{path}", "document-comments")
            .with_title("文档批注（JSON）")
            .with_description("读取指定文档的 Postil 批注列表（JSON 格式，兼容旁路与原文模式）")
            .with_mime_type("application/json");
        Ok(ListResourceTemplatesResult::with_all_items(vec![tpl]))
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        let me = self.clone();
        let list = tokio::task::spawn_blocking(move || me.list_comment_resources())
            .await
            .map_err(|e| McpError::internal_error(format!("列出资源失败：{e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        Ok(ListResourcesResult::with_all_items(list))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        let uri = request.uri;
        let uri_clone = uri.clone();
        let me = self.clone();
        let text = tokio::task::spawn_blocking(move || me.read_comments_resource(&uri_clone))
            .await
            .map_err(|e| McpError::internal_error(format!("读取资源失败：{e}"), None))?
            .map_err(|e| McpError::resource_not_found(e, None))?;
        let contents = ResourceContents::text(text, uri).with_mime_type("application/json");
        Ok(ReadResourceResult::new(vec![contents]).into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_env(tag: &str) -> (PathBuf, Paths, PostilMcp) {
        let root = std::env::temp_dir().join(format!("postil-mcp-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let data = root.join("data");
        let docs = root.join("docs");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&docs).unwrap();
        let paths = Paths { data_dir: data, portable: false };
        let mcp = PostilMcp::new(paths.clone());
        (root, paths, mcp)
    }

    #[test]
    fn client_identity_and_custom_rename() {
        assert_eq!(identify_client("claude-code"), ("claude-code".into(), "Claude Code".into()));
        assert_eq!(identify_client("OpenAI Codex CLI"), ("codex".into(), "Codex".into()));
        assert_eq!(identify_client("cursor-vscode"), ("cursor".into(), "Cursor".into()));
        assert_eq!(identify_client("Windsurf"), ("windsurf".into(), "Windsurf".into()));
        assert_eq!(identify_client("gemini-cli"), ("gemini-cli".into(), "Gemini CLI".into()));
        assert_eq!(identify_client("MyAgent"), ("myagent".into(), "MyAgent".into()));
        assert_eq!(identify_client(""), ("ai".into(), "AI".into()));

        let cfg = json!({ "ai": { "agentNames": { "claude-code": "小克助手", "Cursor": "光标助手" } } });
        assert_eq!(resolve_agent_author("claude-code", &cfg), json!({ "name": "小克助手", "kind": "agent", "client": "claude-code" }));
        assert_eq!(resolve_agent_author("cursor", &cfg), json!({ "name": "光标助手", "kind": "agent", "client": "cursor" }));
        assert_eq!(resolve_agent_author("codex", &cfg), json!({ "name": "Codex", "kind": "agent", "client": "codex" }));
    }

    #[test]
    fn f5_05_scope_rejects_unsupported_and_sidecar_paths() {
        let (root, _, _) = tmp_env("scope");
        let exe = root.join("docs/run.exe");
        let secret = root.join("docs/.env");
        let side = root.join("docs/.postil/a.md.comments.json");
        let rev = root.join("docs/a.review.md");
        let ok = root.join("docs/a.md");
        fs::write(&exe, b"mz").unwrap();
        fs::write(&secret, b"KEY=1").unwrap();
        fs::create_dir_all(side.parent().unwrap()).unwrap();
        fs::write(&side, b"{}").unwrap();
        fs::write(&rev, "# review").unwrap();
        fs::write(&ok, "# ok").unwrap();

        assert!(validate_doc_path(&exe.to_string_lossy(), true).is_err());
        assert!(validate_doc_path(&secret.to_string_lossy(), true).is_err());
        assert!(validate_doc_path(&side.to_string_lossy(), true).is_err());
        assert!(validate_doc_path(&rev.to_string_lossy(), false).is_err());
        assert!(validate_doc_path(r"\\.\pipe\something", true).is_err());
        assert!(validate_doc_path("CON.md", true).is_err());
        assert!(validate_doc_path(&ok.to_string_lossy(), false).is_ok());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn full_comment_lifecycle_and_relocation_and_resource() {
        let (root, _, mcp) = tmp_env("lifecycle");
        let doc = root.join("docs/plan.md");
        fs::write(
            &doc,
            "# 迁移方案\n\n## 1. 背景\n\n切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。\n\n## 2. 风险\n\n回滚可在 5 分钟内完成。\n",
        )
        .unwrap();
        let author = json!({ "name": "Claude Code", "kind": "agent", "client": "claude-code" });

        // list_documents
        let mut a_list = Map::new();
        a_list.insert("root".into(), json!(root.join("docs").to_string_lossy()));
        let listed = mcp.tool_list_documents(&a_list).unwrap();
        assert_eq!(listed["documents"].as_array().unwrap().len(), 1);

        // add_comment（quote / heading / document）
        let mut a1 = Map::new();
        a1.insert("path".into(), json!(doc.to_string_lossy()));
        a1.insert("anchor".into(), json!({ "quote": "预计停机 30 分钟" }));
        a1.insert("kind".into(), json!("question"));
        a1.insert("priority".into(), json!("must"));
        a1.insert("body".into(), json!("这个时间有实测依据吗？"));
        let r1 = mcp.tool_add_comment(&a1, &author).unwrap();
        let cid1 = r1["id"].as_str().unwrap().to_string();
        assert_eq!(r1["line"], json!(5));
        assert_eq!(r1["heading"], json!("1. 背景"));

        let mut a2 = Map::new();
        a2.insert("path".into(), json!(doc.to_string_lossy()));
        a2.insert("anchor".into(), json!({ "heading": "2. 风险" }));
        a2.insert("kind".into(), json!("comment"));
        a2.insert("body".into(), json!("补充回滚脚本清单"));
        let r2 = mcp.tool_add_comment(&a2, &author).unwrap();
        let cid2 = r2["id"].as_str().unwrap().to_string();
        assert_eq!(r2["line"], json!(7));

        // 模拟文档被外部在开头插入 3 行并改写正文，验证 get_comments 自动重新定位
        fs::write(
            &doc,
            "# 迁移方案\n\n> 修订版\n\n新增前言段落。\n\n## 1. 背景\n\n切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。\n\n## 2. 风险\n\n回滚可在 5 分钟内完成。\n",
        )
        .unwrap();
        let mut g = Map::new();
        g.insert("path".into(), json!(doc.to_string_lossy()));
        let got = mcp.tool_get_comments(&g).unwrap();
        assert_eq!(got["openCount"], json!(2));
        let c1 = got["comments"].as_array().unwrap().iter().find(|c| c["id"] == cid1).unwrap();
        assert_eq!(c1["line"], json!(9), "行号应随插入自动下移 4 行：{c1}");
        assert_eq!(c1["anchorStatus"], json!("exact"));

        // reply + resolve + reopen + delete
        let mut rep = Map::new();
        rep.insert("path".into(), json!(doc.to_string_lossy()));
        rep.insert("id".into(), json!(&cid1));
        rep.insert("body".into(), json!("已补充演练数据：22 分钟。"));
        mcp.tool_reply_comment(&rep, &author).unwrap();

        let mut res = Map::new();
        res.insert("path".into(), json!(doc.to_string_lossy()));
        res.insert("id".into(), json!(&cid1));
        res.insert("note".into(), json!("已核实并更新正文"));
        mcp.tool_resolve_comment(&res, &author).unwrap();

        let got_open = mcp.tool_get_comments(&g).unwrap();
        assert_eq!(got_open["openCount"], json!(1));
        assert_eq!(got_open["resolvedCount"], json!(1));

        // 资源读取 postil://comments/{path}
        let uri = encode_comments_uri(&doc);
        let res_json: Value = serde_json::from_str(&mcp.read_comments_resource(&uri).unwrap()).unwrap();
        assert_eq!(res_json["version"], json!(1));
        assert_eq!(res_json["comments"].as_array().unwrap().len(), 2);

        // reopen & delete
        let mut reop = Map::new();
        reop.insert("path".into(), json!(doc.to_string_lossy()));
        reop.insert("id".into(), json!(&cid1));
        mcp.tool_reopen_comment(&reop, &author).unwrap();

        let mut del = Map::new();
        del.insert("path".into(), json!(doc.to_string_lossy()));
        del.insert("id".into(), json!(&cid2));
        mcp.tool_delete_comment(&del, &author).unwrap();
        assert!(mcp.tool_delete_comment(&del, &author).is_err(), "删除不存在的 ID 应报错");

        let _ = fs::remove_dir_all(&root);
    }
}
