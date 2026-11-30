//! 文档静态校验与 Mermaid 保守自动修复（PRD F5-11、F2-12、§8.5 `validate_document`）
//!
//! 职责：
//! - 静态校验（无界面、纯 Rust，Postil 未运行时也能执行）：
//!   1. `broken-link`：失效的相对路径链接与站内/跨文档 `#锚点`；
//!   2. `missing-image`：缺失的本地图片（Markdown 图片语法与 HTML `<img>`）；
//!   3. `undefined-footnote`：未定义的脚注引用 `[^id]`；
//!   4. `heading-skip`：标题层级跳跃（例如 H1 直接跳到 H3）；
//!   5. `syntax`：未闭合的代码围栏（```` ``` ```` / `~~~`）或块级公式（`$$`）；
//!   6. `mermaid`：未连接 WebView 渲染器时的保守语法启发式检测与自动修复建议。
//! - 渲染器合并：Postil 主窗口运行时由 WebView 执行真实的 `mermaid.parse` 与 `katex.renderToString`，
//!   再与静态校验问题合并，统一按行号排序返回。
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    /// mermaid | katex | broken-link | missing-image | undefined-footnote | heading-skip | syntax
    #[serde(rename = "type")]
    pub kind: String,
    /// error | warning
    pub severity: String,
    /// 1 基源码行号
    pub line: u32,
    pub message: String,
    pub auto_fixable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_suggestion: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ValidateSummary {
    pub errors: usize,
    pub warnings: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateResult {
    pub path: String,
    pub valid: bool,
    pub renderer_checked: bool,
    pub summary: ValidateSummary,
    pub issues: Vec<Issue>,
}

/// 渲染器（WebView2）返回的 Mermaid / KaTeX 校验条目
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererIssue {
    #[serde(rename = "type")]
    pub kind: String,
    pub line: u32,
    pub message: String,
    #[serde(default)]
    pub auto_fixable: bool,
    #[serde(default)]
    pub fix_suggestion: Option<String>,
}

/// 兼容 GitHub 中文锚点的 slug 生成（与 `web/ui/src/render.js` 的 `slugify` 一致）
pub fn slugify(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.trim().to_lowercase().chars() {
        if c == ' ' {
            out.push('-');
        } else if c.is_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        }
    }
    out
}

/// 解析文档内全部可用锚点（标题 slug 及去重后缀 `-1`/`-2`、HTML `id="..."`/`name="..."`）
fn collect_anchors(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut slug_counts: HashMap<String, usize> = HashMap::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut i = skip_front_matter(&lines);
    let mut fence: Option<(char, usize)> = None;

    while i < lines.len() {
        let line = lines[i].trim_end_matches('\r');
        if let Some((fc, fl)) = fence {
            if is_closing_fence(line, fc, fl) {
                fence = None;
            }
            i += 1;
            continue;
        }
        if let Some((fc, fl, _)) = opening_fence(line) {
            fence = Some((fc, fl));
            i += 1;
            continue;
        }
        let setext = lines.get(i + 1).is_some_and(|next| {
            let bar = next.trim_end().trim_start_matches(' ');
            next.len() - next.trim_start_matches(' ').len() <= 3 && !bar.is_empty()
                && (bar.bytes().all(|b| b == b'=') || bar.bytes().all(|b| b == b'-'))
        });
        let paragraph = line.trim();
        let can_be_title = !paragraph.is_empty() && !line.starts_with("    ")
            && !line.starts_with('\t') && !paragraph.starts_with(['>', '<'])
            && !["- ", "* ", "+ "].iter().any(|marker| paragraph.starts_with(marker))
            && !paragraph.chars().all(|ch| ch == '-' || ch == '=');
        let title = parse_atx_heading(line).map(|(_, t)| t)
            .or_else(|| (setext && can_be_title).then_some(paragraph));
        if let Some(title) = title {
            let clean = strip_inline_md(title);
            let base = slugify(&clean);
            if !base.is_empty() {
                let cnt = slug_counts.entry(base.clone()).or_insert(0);
                if *cnt == 0 {
                    out.insert(base.clone());
                } else {
                    out.insert(format!("{base}-{}", *cnt));
                }
                *cnt += 1;
            }
        }
        // HTML 显式 id="..." / name="..."
        collect_html_attr_values(line, "id", &mut out);
        collect_html_attr_values(line, "name", &mut out);
        i += 1;
    }
    out
}

fn collect_html_attr_values(line: &str, attr: &str, out: &mut HashSet<String>) {
    let lower = line.to_ascii_lowercase();
    let pat = format!("{attr}=");
    let mut pos = 0;
    while let Some(idx) = lower[pos..].find(&pat) {
        let start = pos + idx;
        let prev_ok = start == 0 || matches!(line.as_bytes()[start - 1], b' ' | b'\t' | b'<');
        let after = start + pat.len();
        pos = after;
        if !prev_ok || after >= line.len() {
            continue;
        }
        let rest = &line[after..];
        let val = if let Some(q) = rest.strip_prefix('"') {
            q.split('"').next()
        } else if let Some(q) = rest.strip_prefix('\'') {
            q.split('\'').next()
        } else {
            None
        };
        if let Some(v) = val.map(str::trim).filter(|s| !s.is_empty()) {
            out.insert(v.to_string());
            out.insert(slugify(v));
        }
    }
}

fn strip_inline_md(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            // [label](url) → label
            if let Some(rb) = chars[i + 1..].iter().position(|&c| c == ']') {
                let rb = i + 1 + rb;
                if chars.get(rb + 1) == Some(&'(') {
                    if let Some(rp) = chars[rb + 2..].iter().position(|&c| c == ')') {
                        for &c in &chars[i + 1..rb] {
                            out.push(c);
                        }
                        i = rb + 2 + rp + 1;
                        continue;
                    }
                }
            }
        }
        if matches!(chars[i], '`' | '*' | '~') {
            i += 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn skip_front_matter(lines: &[&str]) -> usize {
    let Some(first) = lines.first() else { return 0 };
    if first.trim_end_matches('\r').trim() != "---" {
        return 0;
    }
    for (idx, l) in lines.iter().enumerate().skip(1) {
        let t = l.trim_end_matches('\r').trim();
        if t == "---" || t == "..." {
            return idx + 1;
        }
    }
    0
}

pub(crate) fn opening_fence(line: &str) -> Option<(char, usize, String)> {
    let trimmed = line.trim_start_matches(' ');
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return None;
    }
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == ch).count();
    if count < 3 {
        return None;
    }
    let info = trimmed[count..].trim();
    // 反引号围栏的 info string 不能包含反引号（否则是行内代码）
    if ch == '`' && info.contains('`') {
        return None;
    }
    let lang = info.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    Some((ch, count, lang))
}

pub(crate) fn is_closing_fence(line: &str, ch: char, min_len: usize) -> bool {
    let trimmed = line.trim_start_matches(' ');
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return false;
    }
    let count = trimmed.chars().take_while(|&c| c == ch).count();
    count >= min_len && trimmed[count..].trim().is_empty()
}

fn parse_atx_heading(line: &str) -> Option<(u8, &str)> {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let level = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let rest = &trimmed[level..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let h = rest.trim();
    let closed = h.trim_end_matches('#');
    let title = if closed.is_empty() || closed.ends_with([' ', '\t']) { closed.trim_end() } else { h };
    Some((level as u8, title))
}

fn is_external_or_special_uri(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("javascript:")
    {
        return true;
    }
    // 自定义协议（如 vscode:、obsidian:），排除 Windows 盘符（单字母 + :）
    if let Some((scheme, _)) = target.split_once(':') {
        if scheme.len() >= 2
            && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        {
            return true;
        }
    }
    false
}

pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn resolve_local_ref(base_dir: &Path, raw_ref: &str) -> Option<PathBuf> {
    let s = raw_ref.trim();
    if s.is_empty() || s.starts_with('#') || is_external_or_special_uri(s) {
        return None;
    }
    let decoded = percent_decode(s);
    if decoded.starts_with("\\\\") || (decoded.len() >= 2 && decoded.as_bytes()[0].is_ascii_alphabetic() && decoded.as_bytes()[1] == b':') {
        return Some(PathBuf::from(decoded));
    }
    Some(base_dir.join(decoded))
}

fn extract_md_target(raw: &str) -> String {
    let s = raw.trim();
    if let Some(rest) = s.strip_prefix('<') {
        if let Some(end) = rest.find('>') {
            return rest[..end].trim().to_string();
        }
    }
    // 去掉可选标题 `path "title"` 或 `path 'title'`
    let mut out = String::new();
    let mut depth = 0usize;
    for c in s.chars() {
        if c.is_whitespace() && depth == 0 {
            break;
        }
        if c == '(' {
            depth += 1;
        } else if c == ')' && depth > 0 {
            depth -= 1;
        }
        out.push(c);
    }
    out
}

/// 剥离行内的代码片段 `` `...` ``，避免代码中的 `[a](b)` / `[^x]` 被误报
fn mask_inline_code(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            let ticks = i - start;
            // 查找匹配的闭合反引号串
            let mut j = i;
            let mut closed = None;
            while j < bytes.len() {
                if bytes[j] == b'`' {
                    let cs = j;
                    while j < bytes.len() && bytes[j] == b'`' {
                        j += 1;
                    }
                    if j - cs == ticks {
                        closed = Some(j);
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if let Some(end) = closed {
                out.resize(out.len() + (end - start), b' ');
                i = end;
            } else {
                out.extend_from_slice(&bytes[start..i]);
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| line.to_string())
}

/// 从单行提取 Markdown 链接与图片：(is_image, target)
fn scan_md_links_and_images(line: &str, ln: u32, references: &mut Vec<(bool, String, u32)>) -> Vec<(bool, String)> {
    let clean = mask_inline_code(line);
    let chars: Vec<char> = clean.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && i + 1 < chars.len() {
            i += 2;
            continue;
        }
        let is_img = chars[i] == '!' && chars.get(i + 1) == Some(&'[');
        if is_img || chars[i] == '[' {
            let lb = if is_img { i + 1 } else { i };
            // 找对应的 `]`
            let mut depth = 0usize;
            let mut rb = None;
            let mut j = lb + 1;
            while j < chars.len() {
                if chars[j] == '\\' && j + 1 < chars.len() {
                    j += 2;
                    continue;
                }
                if chars[j] == '[' {
                    depth += 1;
                } else if chars[j] == ']' {
                    if depth == 0 {
                        rb = Some(j);
                        break;
                    }
                    depth -= 1;
                }
                j += 1;
            }
            if let Some(rb) = rb {
                if chars.get(rb + 1) == Some(&'(') {
                    let mut pdepth = 0usize;
                    let mut rp = None;
                    let mut k = rb + 2;
                    while k < chars.len() {
                        if chars[k] == '\\' && k + 1 < chars.len() {
                            k += 2;
                            continue;
                        }
                        if chars[k] == '(' {
                            pdepth += 1;
                        } else if chars[k] == ')' {
                            if pdepth == 0 {
                                rp = Some(k);
                                break;
                            }
                            pdepth -= 1;
                        }
                        k += 1;
                    }
                    if let Some(rp) = rp {
                        let raw: String = chars[rb + 2..rp].iter().collect();
                        let target = extract_md_target(&raw);
                        if !target.is_empty() {
                            out.push((is_img, target));
                        }
                        i = rp + 1;
                        continue;
                    }
                } else {
                    let label: String = chars[lb + 1..rb].iter().collect();
                    let mut id = label.clone();
                    let mut end = rb;
                    if chars.get(rb + 1) == Some(&'[') {
                        if let Some(n) = chars[rb + 2..].iter().position(|&c| c == ']') {
                            end = rb + 2 + n;
                            if n > 0 { id = chars[rb + 2..end].iter().collect(); }
                        }
                    }
                    if !id.starts_with('^') && !id.is_empty() { references.push((is_img, ref_key(&id), ln)); }
                    i = end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

/// 扫描行内 `<img ... src="...">`
fn scan_html_images(line: &str) -> Vec<String> {
    let clean = mask_inline_code(line);
    let lower = clean.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(idx) = lower[pos..].find("<img") {
        let start = pos + idx;
        let Some(end_rel) = lower[start..].find('>') else { break };
        let tag = &clean[start..start + end_rel + 1];
        let tag_l = &lower[start..start + end_rel + 1];
        pos = start + end_rel + 1;
        if let Some(si) = tag_l.find("src=") {
            let rest = &tag[si + 4..];
            let val = if let Some(q) = rest.strip_prefix('"') {
                q.split('"').next()
            } else if let Some(q) = rest.strip_prefix('\'') {
                q.split('\'').next()
            } else {
                None
            };
            if let Some(v) = val.map(str::trim).filter(|s| !s.is_empty()) {
                out.push(v.to_string());
            }
        }
    }
    out
}

/// 扫描行内脚注引用 `[^id]`（排除定义行 `[^id]:`）
fn scan_footnote_refs(line: &str) -> Vec<String> {
    let clean = mask_inline_code(line);
    let chars: Vec<char> = clean.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 2 < chars.len() {
        if chars[i] == '[' && chars[i + 1] == '^' {
            if let Some(rel) = chars[i + 2..].iter().position(|&c| c == ']') {
                let end = i + 2 + rel;
                let id: String = chars[i + 2..end].iter().collect();
                let next = chars.get(end + 1).copied();
                // 排除定义 `[^id]:`、链接 `[^id](...)`、空或含空白的写法
                if !id.is_empty() && !id.chars().any(char::is_whitespace) && next != Some(':') && next != Some('(') {
                    out.push(id);
                }
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// 对 Mermaid 源码做保守自动修复（PRD F2-12）：
/// 1. 把 `--"文字"-->` / `-- "文字" -->` 等不规范连线文字改成 `-->|"文字"|`；
/// 2. 给 `A[含(括号)或:的标签]` 中含 `()`/`:`/`[]` 的未加引号节点标签加双引号；
/// 3. 补齐行末明显缺少闭合的简单方括号 `A[文字`。
/// 若有修复返回 `Some(fixed)`，否则返回 `None`。
pub fn try_autofix_mermaid(code: &str) -> Option<String> {
    let mut changed = false;
    let mut out_lines: Vec<String> = Vec::new();

    for raw_line in code.split('\n') {
        let had_cr = raw_line.ends_with('\r');
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("%%") {
            out_lines.push(raw_line.to_string());
            continue;
        }
        let mut cur = fix_mermaid_edge_quotes(line);
        cur = fix_mermaid_node_labels(&cur);
        cur = fix_mermaid_unclosed_bracket(&cur);
        if cur != line {
            changed = true;
        }
        if had_cr {
            cur.push('\r');
        }
        out_lines.push(cur);
    }

    if changed {
        Some(out_lines.join("\n"))
    } else {
        None
    }
}

/// 把 `--"文字"-->`、`-- "文字" -->`、`=="文字"==>`、`-. "文字" .->` 修复为标准写法
fn fix_mermaid_edge_quotes(line: &str) -> String {
    let mut out = line.to_string();
    for (open, close, repl) in [
        ("--\"", "\"-->", "-->|\""),
        ("-- \"", "\" -->", "-->|\""),
        ("==\"", "\"==>", "==>|\""),
        ("== \"", "\" ==>", "==>|\""),
        ("-.\"", "\".->", "-.->|\""),
        ("-. \"", "\" .->", "-.->|\""),
    ] {
        while let Some(a) = out.find(open) {
            let after_open = a + open.len();
            let Some(b_rel) = out[after_open..].find(close) else { break };
            let label = out[after_open..after_open + b_rel].to_string();
            let end = after_open + b_rel + close.len();
            let replacement = format!("{repl}{label}\"|");
            out.replace_range(a..end, &replacement);
        }
    }
    out
}

/// 给 `NodeId[含()或:的标签]` 自动加双引号（跳过已有引号、双层图形语法如 `[[...]]`/`[(...)]`/`[/.../]` 及链接/样式指令）
fn fix_mermaid_node_labels(line: &str) -> String {
    let t = line.trim_start();
    if t.starts_with("style ")
        || t.starts_with("classDef ")
        || t.starts_with("class ")
        || t.starts_with("click ")
        || t.starts_with("linkStyle ")
        || t.starts_with("subgraph ")
        || t.starts_with("end")
        || t.starts_with("%%")
    {
        return line.to_string();
    }
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len() + 8);
    let mut i = 0;
    while i < chars.len() {
        // 识别紧跟在节点标识符后的 `[`
        let is_id_prev = i > 0 && (chars[i - 1].is_ascii_alphanumeric() || chars[i - 1] == '_');
        if chars[i] == '[' && is_id_prev {
            // 跳过 Mermaid 特殊多字符形状前缀 `[[`, `[(`, `[/`, `[\`
            if matches!(chars.get(i + 1), Some('[' | '(' | '/' | '\\' | '"')) {
                out.push(chars[i]);
                i += 1;
                continue;
            }
            // 找到与当前 `[` 匹配的 `]`（允许内部嵌套成对 `[...]`）
            let mut depth = 1usize;
            let mut j = i + 1;
            let mut close = None;
            while j < chars.len() {
                if chars[j] == '[' {
                    depth += 1;
                } else if chars[j] == ']' {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(j);
                        break;
                    }
                }
                j += 1;
            }
            if let Some(c) = close {
                let inner: String = chars[i + 1..c].iter().collect();
                let needs_quote = !inner.is_empty()
                    && !inner.starts_with('"')
                    && inner.chars().any(|ch| matches!(ch, '(' | ')' | ':' | '[' | ']' | '<' | '>'));
                if needs_quote {
                    let escaped = inner.replace('"', "&quot;");
                    out.push('[');
                    out.push('"');
                    out.push_str(&escaped);
                    out.push('"');
                    out.push(']');
                    i = c + 1;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// 补齐行末明显未闭合的单个 `[` 节点标签（如 `A --> B[完成` → `A --> B[完成]`）
fn fix_mermaid_unclosed_bracket(line: &str) -> String {
    let mut open = 0i32;
    let mut in_quote = false;
    for ch in line.chars() {
        if ch == '"' {
            in_quote = !in_quote;
        } else if !in_quote {
            if ch == '[' {
                open += 1;
            } else if ch == ']' {
                open -= 1;
            }
        }
    }
    if open == 1 && !in_quote && !line.trim_end().ends_with('[') {
        format!("{line}]")
    } else {
        line.to_string()
    }
}

const MERMAID_KEYWORDS: &[&str] = &[
    "graph",
    "flowchart",
    "sequencediagram",
    "classdiagram",
    "statediagram",
    "statediagram-v2",
    "erdiagram",
    "journey",
    "gantt",
    "pie",
    "quadrantchart",
    "requirementdiagram",
    "gitgraph",
    "c4context",
    "c4container",
    "c4component",
    "c4dynamic",
    "c4deployment",
    "mindmap",
    "timeline",
    "zenuml",
    "sankey-beta",
    "xychart-beta",
    "block-beta",
    "packet-beta",
    "kanban",
    "architecture-beta",
    "radar-beta",
    "treemap-beta",
];

/// 无渲染器时的保守 Mermaid 启发式校验（仅在未连接 WebView2 时启用）
fn validate_mermaid_static(code: &str, base_line: u32) -> Vec<Issue> {
    let mut issues = Vec::new();
    let lines: Vec<&str> = code.lines().collect();
    let mut start_idx = skip_front_matter(&lines);
    while start_idx < lines.len() {
        let t = lines[start_idx].trim();
        if t.is_empty() || t.starts_with("%%") {
            start_idx += 1;
            continue;
        }
        break;
    }
    if start_idx >= lines.len() {
        issues.push(Issue {
            kind: "mermaid".into(),
            severity: "error".into(),
            line: base_line,
            message: "Mermaid 图表内容为空".into(),
            auto_fixable: false,
            fix_suggestion: None,
        });
        return issues;
    }
    let header_word = lines[start_idx].trim().split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    if !MERMAID_KEYWORDS.contains(&header_word.as_str()) {
        issues.push(Issue {
            kind: "mermaid".into(),
            severity: "error".into(),
            line: base_line + start_idx as u32,
            message: format!("无法识别的 Mermaid 图表类型：{header_word}"),
            auto_fixable: false,
            fix_suggestion: None,
        });
        return issues;
    }

    let fixed_block = try_autofix_mermaid(code);
    for (idx, raw) in lines.iter().enumerate().skip(start_idx + 1) {
        let t = raw.trim();
        if t.is_empty() || t.starts_with("%%") {
            continue;
        }
        let ln = base_line + idx as u32;
        if t.contains("--\"") && t.contains("\"-->") || t.contains("-- \"") && t.contains("\" -->") {
            issues.push(Issue {
                kind: "mermaid".into(),
                severity: "error".into(),
                line: ln,
                message: "Mermaid 连线标签写法不规范（应使用 -->|\"文字\"| 而非 --\"文字\"-->）".into(),
                auto_fixable: fixed_block.is_some(),
                fix_suggestion: fixed_block.clone(),
            });
            continue;
        }
        let line_fixed = fix_mermaid_node_labels(raw);
        if line_fixed != *raw {
            issues.push(Issue {
                kind: "mermaid".into(),
                severity: "error".into(),
                line: ln,
                message: "Mermaid 节点标签包含未加引号的特殊字符（() / : / [] 等），可能导致渲染报错".into(),
                auto_fixable: fixed_block.is_some(),
                fix_suggestion: fixed_block.clone(),
            });
            continue;
        }
        let unclosed_fixed = fix_mermaid_unclosed_bracket(raw);
        if unclosed_fixed != *raw {
            issues.push(Issue {
                kind: "mermaid".into(),
                severity: "error".into(),
                line: ln,
                message: "Mermaid 节点方括号未闭合".into(),
                auto_fixable: fixed_block.is_some(),
                fix_suggestion: fixed_block.clone(),
            });
        }
    }
    issues
}

// 屏蔽 HTML 注释并保留换行和同行其余内容。代码围栏和行内代码由各自扫描器处理。
fn visible_markdown(text: &str) -> String {
    let lf = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(lf.len());
    let mut comment = false;
    let mut fence = None;
    for line in lf.split_inclusive('\n') {
        if let Some((ch, n)) = fence {
            if is_closing_fence(line, ch, n) { fence = None; }
            out.push_str(line);
            continue;
        }
        if !comment {
            if let Some((ch, n, _)) = opening_fence(line) {
                fence = Some((ch, n));
                out.push_str(line);
                continue;
            }
        }
        let code_mask = mask_inline_code(line);
        let mut pos = 0;
        while pos < line.len() {
            if comment {
                let end = line[pos..].find("-->").map(|n| pos + n + 3);
                let stop = end.unwrap_or(line.len());
                for ch in line[pos..stop].chars() { out.push(if ch == '\n' { '\n' } else { ' ' }); }
                pos = stop;
                comment = end.is_none();
            } else if let Some(open) = code_mask[pos..].find("<!--") {
                out.push_str(&line[pos..pos + open]);
                pos += open;
                comment = true;
            } else {
                out.push_str(&line[pos..]);
                break;
            }
        }
    }
    out
}

fn ref_key(id: &str) -> String {
    id.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// 静态校验整篇文档；`renderer_issues` 为 `Some` 时表示已由 WebView 渲染器执行真 Mermaid/KaTeX 校验
pub fn validate_document(doc: &Path, text: &str, renderer_issues: Option<Vec<RendererIssue>>) -> ValidateResult {
    let mut issues: Vec<Issue> = Vec::new();
    let (kind, _, _) = crate::docs::kind_of(doc);
    let renderer_checked = renderer_issues.is_some();

    if kind == "mermaid" {
        if let Some(ri) = renderer_issues {
            for r in ri {
                issues.push(Issue {
                    kind: r.kind,
                    severity: "error".into(),
                    line: r.line.max(1),
                    message: r.message,
                    auto_fixable: r.auto_fixable,
                    fix_suggestion: r.fix_suggestion,
                });
            }
        } else {
            issues.extend(validate_mermaid_static(text, 1));
        }
        return finish(doc, issues, renderer_checked);
    }

    if kind != "markdown" {
        // JSON / YAML / 代码文件：仅 JSON 做语法校验
        let ext = doc.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext == "json" {
            let body = text.strip_prefix('\u{FEFF}').unwrap_or(text);
            if let Err(e) = serde_json::from_str::<serde_json::Value>(body) {
                issues.push(Issue {
                    kind: "syntax".into(),
                    severity: "error".into(),
                    line: (e.line() as u32).max(1),
                    message: format!("JSON 语法错误：{e}"),
                    auto_fixable: false,
                    fix_suggestion: None,
                });
            }
        }
        return finish(doc, issues, renderer_checked);
    }

    // 屏蔽 Postil 原文批注 HTML 注释，避免批注里的引用被误判为文档正文链接/脚注
    let masked = visible_markdown(text);
    let base_dir = doc.parent().unwrap_or(Path::new("."));
    let self_anchors = collect_anchors(&masked);
    let mut ext_anchor_cache: HashMap<PathBuf, HashSet<String>> = HashMap::new();

    let lines: Vec<&str> = masked.lines().collect();
    let start_i = skip_front_matter(&lines);
    let mut fence: Option<(char, usize, String, u32, Vec<&str>)> = None;
    let mut math_open: Option<u32> = None;
    let mut prev_heading: u8 = 0;
    let mut footnote_defs: HashSet<String> = HashSet::new();
    let mut footnote_refs: Vec<(String, u32)> = Vec::new();
    let mut definitions = HashMap::new();
    let mut references = Vec::new();

    for (idx, raw) in lines.iter().enumerate().skip(start_i) {
        let line = raw.trim_end_matches('\r');
        let ln = (idx + 1) as u32;

        if let Some((fc, fl, ref lang, start_ln, ref mut buf)) = fence {
            if is_closing_fence(line, fc, fl) {
                if !renderer_checked && (lang == "mermaid" || lang == "mmd") {
                    let body = buf.join("\n");
                    issues.extend(validate_mermaid_static(&body, start_ln + 1));
                }
                fence = None;
            } else {
                buf.push(line);
            }
            continue;
        }

        if let Some((fc, fl, lang)) = opening_fence(line) {
            fence = Some((fc, fl, lang, ln, Vec::new()));
            continue;
        }

        let trimmed = line.trim();
        if math_open.is_some() {
            if trimmed.ends_with("$$") && !trimmed.ends_with("\\$$") { math_open = None; }
            continue;
        }
        if let Some(body) = trimmed.strip_prefix("$$") {
            if !body.ends_with("$$") || body.ends_with("\\$$") { math_open = Some(ln); }
            continue;
        }
        if let Some((id, raw)) = trimmed.strip_prefix('[').and_then(|s| s.split_once("]:")) {
            if !id.starts_with('^') && !id.is_empty() && !id.contains(']') {
                let target = extract_md_target(raw);
                if !target.is_empty() {
                    definitions.entry(ref_key(id)).or_insert(target);
                    continue;
                }
            }
        }

        // 1. 标题层级跳跃
        if let Some((level, _)) = parse_atx_heading(line) {
            if prev_heading > 0 && level > prev_heading + 1 {
                issues.push(Issue {
                    kind: "heading-skip".into(),
                    severity: "warning".into(),
                    line: ln,
                    message: format!("标题层级从 H{prev_heading} 跳跃到 H{level}，中间缺少 H{}", prev_heading + 1),
                    auto_fixable: false,
                    fix_suggestion: None,
                });
            }
            prev_heading = level;
        }

        // 2. 脚注定义
        if let Some(rest) = trimmed.strip_prefix("[^") {
            if let Some((id, after)) = rest.split_once("]:") {
                if !id.is_empty() && !id.chars().any(char::is_whitespace) {
                    let _ = after;
                    footnote_defs.insert(id.to_string());
                }
            }
        }

        // 3. 脚注引用
        for id in scan_footnote_refs(line) {
            footnote_refs.push((id, ln));
        }

        // 4. 相对链接与本地图片
        for (is_img, target) in scan_md_links_and_images(line, ln, &mut references) {
            check_ref(
                is_img,
                &target,
                ln,
                base_dir,
                &self_anchors,
                &mut ext_anchor_cache,
                &mut issues,
            );
        }
        for src in scan_html_images(line) {
            check_ref(
                true,
                &src,
                ln,
                base_dir,
                &self_anchors,
                &mut ext_anchor_cache,
                &mut issues,
            );
        }
    }

    if let Some((_, _, _, start_ln, _)) = fence {
        issues.push(Issue {
            kind: "syntax".into(),
            severity: "error".into(),
            line: start_ln,
            message: format!("第 {start_ln} 行开始的代码围栏未闭合"),
            auto_fixable: false,
            fix_suggestion: None,
        });
    }
    if let Some(start_ln) = math_open {
        issues.push(Issue {
            kind: "katex".into(),
            severity: "error".into(),
            line: start_ln,
            message: format!("第 {start_ln} 行开始的块级数学公式 `$$` 未闭合"),
            auto_fixable: false,
            fix_suggestion: None,
        });
    }

    for (is_img, id, ln) in references {
        if let Some(target) = definitions.get(&id) {
            check_ref(is_img, target, ln, base_dir, &self_anchors, &mut ext_anchor_cache, &mut issues);
        }
    }
    for (id, ln) in footnote_refs {
        if !footnote_defs.contains(&id) {
            issues.push(Issue {
                kind: "undefined-footnote".into(),
                severity: "warning".into(),
                line: ln,
                message: format!("脚注 [^{id}] 未在文档中定义"),
                auto_fixable: false,
                fix_suggestion: None,
            });
        }
    }

    // 合并来自运行中 WebView 的真 Mermaid / KaTeX 校验结果
    if let Some(ri) = renderer_issues {
        for r in ri {
            issues.push(Issue {
                kind: r.kind,
                severity: "error".into(),
                line: r.line.max(1),
                message: r.message,
                auto_fixable: r.auto_fixable,
                fix_suggestion: r.fix_suggestion,
            });
        }
    }

    finish(doc, issues, renderer_checked)
}

fn check_ref(
    is_img: bool,
    target: &str,
    line: u32,
    base_dir: &Path,
    self_anchors: &HashSet<String>,
    ext_anchor_cache: &mut HashMap<PathBuf, HashSet<String>>,
    issues: &mut Vec<Issue>,
) {
    let t = target.trim();
    if t.is_empty() || is_external_or_special_uri(t) {
        return;
    }
    if let Some(frag) = t.strip_prefix('#') {
        if is_img {
            return;
        }
        let decoded = percent_decode(frag);
        let slug = slugify(&decoded);
        if !self_anchors.contains(&decoded) && !self_anchors.contains(&slug) {
            issues.push(Issue {
                kind: "broken-link".into(),
                severity: "warning".into(),
                line,
                message: format!("站内锚点 #{decoded} 不存在"),
                auto_fixable: false,
                fix_suggestion: None,
            });
        }
        return;
    }
    let (file_part, frag_part) = match t.split_once('#') {
        Some((f, h)) => (f, Some(h)),
        None => (t, None),
    };
    let file_part = file_part.split('?').next().unwrap_or(file_part);
    let Some(local) = resolve_local_ref(base_dir, file_part) else { return };
    if !local.exists() {
        issues.push(Issue {
            kind: if is_img { "missing-image" } else { "broken-link" }.into(),
            severity: "error".into(),
            line,
            message: if is_img {
                format!("找不到本地图片：{file_part}")
            } else {
                format!("相对链接目标不存在：{file_part}")
            },
            auto_fixable: false,
            fix_suggestion: None,
        });
        return;
    }
    if !is_img {
        if let Some(frag) = frag_part.filter(|s| !s.is_empty()) {
            let (k, _, _) = crate::docs::kind_of(&local);
            if k == "markdown" && local.is_file() {
                let anchors = ext_anchor_cache.entry(local.clone()).or_insert_with(|| {
                    crate::docs::read_doc(&local.to_string_lossy(), None)
                        .map(|d| collect_anchors(&visible_markdown(&d.text)))
                        .unwrap_or_default()
                });
                let decoded = percent_decode(frag);
                let slug = slugify(&decoded);
                if !anchors.contains(&decoded) && !anchors.contains(&slug) {
                    issues.push(Issue {
                        kind: "broken-link".into(),
                        severity: "warning".into(),
                        line,
                        message: format!("链接 {file_part}#{decoded} 中的目标锚点不存在"),
                        auto_fixable: false,
                        fix_suggestion: None,
                    });
                }
            }
        }
    }
}

fn finish(doc: &Path, mut issues: Vec<Issue>, renderer_checked: bool) -> ValidateResult {
    issues.sort_by_key(|i| (i.line, i.severity != "error", i.kind.clone()));
    let errors = issues.iter().filter(|i| i.severity == "error").count();
    let warnings = issues.iter().filter(|i| i.severity != "error").count();
    ValidateResult {
        path: crate::cli::path_string(doc),
        valid: errors == 0,
        renderer_checked,
        summary: ValidateSummary { errors, warnings },
        issues,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-validate-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn static_checks_catch_links_images_footnotes_headings_and_fences() {
        let d = tmpdir("all");
        fs::write(d.join("ok.png"), b"png").unwrap();
        fs::write(d.join("other.md"), "# 另一篇\n\n## 目标节\n").unwrap();
        let doc = d.join("test.md");
        let md = "\
---
title: 测试
---
# 一级标题

### 跳级三级标题

这里引用了 [有效链接](other.md#目标节)、[失效锚点](other.md#不存在)、[站内有效](#一级标题)、[站内失效](#没有这个)、[缺文件](./missing.md) 和 [外链](https://example.com)。

![存在图片](ok.png)
![缺失图片](assets/nope.png)
<img src=\"assets/html-miss.png\" />

带定义脚注[^1] 与未定义脚注[^missing]。
`行内代码里的 [^not-a-footnote] 和 [假链接](nope.md)`

```mermaid
flowchart LR
  A[节点(说明)] --\"旧写法\"--> B[完成
```

[^1]: 这是已定义的脚注
";
        let res = validate_document(&doc, md, None);
        assert!(!res.valid);
        assert!(!res.renderer_checked);
        let kinds: Vec<&str> = res.issues.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains(&"heading-skip"), "{:?}", res.issues);
        assert!(kinds.contains(&"broken-link"), "{:?}", res.issues);
        assert!(kinds.contains(&"missing-image"), "{:?}", res.issues);
        assert!(kinds.contains(&"undefined-footnote"), "{:?}", res.issues);
        assert!(kinds.contains(&"mermaid"), "{:?}", res.issues);
        // 确认未误报有效链接/图片/外链/行内代码/已定义脚注
        assert!(!res.issues.iter().any(|i| i.message.contains("ok.png")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("目标节")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("一级标题")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("not-a-footnote")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("nope.md")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("[^1]")), "{:?}", res.issues);
        let mm = res.issues.iter().find(|i| i.kind == "mermaid").unwrap();
        assert!(mm.auto_fixable, "{mm:?}");
        let fix = mm.fix_suggestion.as_deref().unwrap();
        assert!(fix.contains("A[\"节点(说明)\"]"), "{fix}");
        assert!(fix.contains("-->|\"旧写法\"|"), "{fix}");
        assert!(fix.contains("B[完成]"), "{fix}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn clean_document_is_valid() {
        let d = tmpdir("clean");
        let doc = d.join("clean.md");
        let md = "# 标题\n\n## 第二节\n\n跳到 [第二节](#第二节)，公式 $E=mc^2$。\n\n```mermaid\nflowchart LR\n  A[开始] --> B[结束]\n```\n";
        let res = validate_document(&doc, md, None);
        assert!(res.valid, "{:?}", res.issues);
        assert!(res.issues.is_empty(), "{:?}", res.issues);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn unclosed_fence_and_math_reported() {
        let d = tmpdir("unclosed");
        let doc = d.join("u.md");
        let res = validate_document(&doc, "# A\n\n$$\nx+1\n", None);
        assert!(!res.valid);
        assert!(res.issues.iter().any(|i| i.kind == "katex" && i.line == 3), "{:?}", res.issues);

        let res2 = validate_document(&doc, "# A\n\n```rust\nfn main() {}\n", None);
        assert!(!res2.valid);
        assert!(res2.issues.iter().any(|i| i.kind == "syntax" && i.line == 3), "{:?}", res2.issues);
        let _ = fs::remove_dir_all(&d);
    }
}
