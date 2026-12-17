//! F5 文档体检：合并本地资源、Markdown 结构和真实 Mermaid / KaTeX 渲染器的诊断。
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
#[derive(Debug, Clone, Serialize, Deserialize)]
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

fn heading_at<'a>(line: &'a str, next: Option<&str>) -> Option<(u8, &'a str)> {
    if let Some(atx) = parse_atx_heading(line) { return Some(atx); }
    let bar = next?.trim_end();
    let marker = bar.trim_start_matches(' ');
    let title = line.trim();
    if bar.len() - marker.len() > 3 || marker.is_empty() || title.is_empty()
        || line.starts_with("    ") || line.starts_with('\t') || title.starts_with(['>', '<'])
        || ["- ", "* ", "+ "].iter().any(|prefix| title.starts_with(prefix))
        || title.chars().all(|ch| matches!(ch, '-' | '=')) { return None; }
    if marker.bytes().all(|b| b == b'=') { Some((1, title)) }
    else if marker.bytes().all(|b| b == b'-') { Some((2, title)) }
    else { None }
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
        // 成对跳过转义，偶数个反斜杠后的左括号仍是引用起点。
        if chars[i] == '\\' {
            i += 2;
            continue;
        }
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

/// 面板使用当前编辑快照，与 CLI/MCP 共享合并、排序和严重度规则。
#[tauri::command]
pub async fn document_health(path: String, text: String, workspace: Option<PathBuf>) -> Result<ValidateResult, String> {
    tauri::async_runtime::spawn_blocking(move || crate::headless::validate_snapshot(Path::new(&path), &text, workspace.as_deref()))
        .await.map_err(|e| e.to_string())?
}

#[derive(Deserialize, Serialize)]
pub struct WikiRef { pub target: String, pub line: u32 }

#[derive(Deserialize, Serialize)]
pub struct ParsedLink { image: bool, target: String, line: u32 }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Structure {
    headings: Vec<(u32,u8)>,
    links: Vec<ParsedLink>,
    footnotes: Vec<String>,
    #[serde(default)]
    comment_tails: HashSet<u32>,
}

struct AnchorRef {
    file: String,
    fragment: String,
    line: u32,
    wiki: bool,
}

fn has_anchor(anchors: &HashSet<String>, fragment: &str) -> bool {
    if anchors.contains(fragment) { return true; }
    if fragment.starts_with('^') { return false; }
    anchors.contains(&slugify(fragment)) || (fragment.contains('#') &&
        anchors.contains(&fragment.split('#').map(slugify).collect::<Vec<_>>().join("#")))
}

pub fn validate_document(
    doc: &Path, text: &str, renderer_issues: Vec<RendererIssue>, self_anchors: &HashSet<String>,
    (workspace, wiki_refs, structure): (Option<&Path>, &[WikiRef], Option<&Structure>),
    read_anchors: impl Fn(Vec<String>) -> Result<Vec<HashSet<String>>, String>,
) -> Result<ValidateResult, String> {
    let mut issues: Vec<Issue> = renderer_issues.into_iter().map(|r| Issue {
        kind: r.kind, severity: "error".into(), line: r.line.max(1), message: r.message,
        auto_fixable: r.auto_fixable, fix_suggestion: r.fix_suggestion,
    }).collect();
    let (kind, _, _) = crate::docs::kind_of(doc);
    if kind != "markdown" {
        // YAML 由渲染器复用树状预览的解析器，JSON 由这里校验。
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
        return Ok(finish(doc, issues));
    }

    // 屏蔽 Postil 原文批注 HTML 注释，避免批注里的引用被误判为文档正文链接/脚注
    let masked = visible_markdown(text);
    let base_dir = doc.parent().unwrap_or(Path::new("."));
    let mut linked = HashMap::new();

    let lines: Vec<&str> = masked.lines().collect();
    let start_i = skip_front_matter(&lines);
    let mut fence: Option<(char, usize, u32)> = None;
    let mut math_open: Option<u32> = None;
    let mut prev_heading: u8 = 0;
    let mut footnote_defs: HashSet<String> = HashSet::new();
    let mut footnote_refs: Vec<(String, u32)> = Vec::new();
    let mut definitions = HashMap::new();
    let mut references = Vec::new();

    let mut parsed_headings = HashMap::new();
    if let Some(s) = structure {
        parsed_headings.extend(s.headings.iter().copied());
        footnote_defs.extend(s.footnotes.iter().cloned());
        for link in &s.links {
            check_ref(link.image, &link.target, link.line, base_dir, self_anchors, &mut linked, &mut issues);
        }
    }
    for (idx, raw) in lines.iter().enumerate().skip(start_i) {
        let line = raw.trim_end_matches('\r');
        let ln = (idx + 1) as u32;

        if let Some((fc, fl, _)) = fence {
            if is_closing_fence(line, fc, fl) { fence = None; }
            continue;
        }

        if let Some((fc, fl, _)) = opening_fence(line) {
            fence = Some((fc, fl, ln));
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
        let level = if structure.is_some() { parsed_headings.get(&ln).copied() }
            else { heading_at(line, lines.get(idx + 1).copied()).map(|(n,_)|n) };
        if let Some(level) = level {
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

        // 行首 HTML 注释后的 Markdown 不在 inline token 中。扫描已经屏蔽注释的行，
        // 同时兼容旧版渲染报告。HTML 标签本身已经由新解析器检查。
        if structure.is_some_and(|s| !s.comment_tails.contains(&ln)) { continue; }
        // 4. 相对链接与本地图片
        for (is_img, target) in scan_md_links_and_images(line, ln, &mut references) {
            check_ref(
                is_img,
                &target,
                ln,
                base_dir,
                self_anchors,
                &mut linked,
                &mut issues,
            );
        }
        if structure.is_some() { continue; }
        for src in scan_html_images(line) {
            check_ref(
                true,
                &src,
                ln,
                base_dir,
                self_anchors,
                &mut linked,
                &mut issues,
            );
        }
    }

    if let Some((_, _, start_ln)) = fence {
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
            check_ref(is_img, target, ln, base_dir, self_anchors, &mut linked, &mut issues);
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

    if !wiki_refs.is_empty() {
        let root = workspace.unwrap_or_else(|| if base_dir.as_os_str().is_empty() { Path::new(".") } else { base_dir });
        let names = wiki_refs.iter().map(|r| r.target.split('#').next().unwrap_or("")).filter(|n| !n.is_empty()).map(str::to_owned).collect();
        let hits = crate::wiki::resolve(root, doc, names, workspace.is_some())?;
        let source = doc.canonicalize().ok();
        for reference in wiki_refs {
            let (name, frag) = reference.target.split_once('#').unwrap_or((&reference.target, ""));
            let error = if name.is_empty() {
                (!has_anchor(self_anchors, frag)).then_some("找不到文内片段")
            } else {
                match hits.get(name) {
                    Some(crate::wiki::Target::File { path, image, .. }) => {
                        if *image || frag.is_empty() { continue; }
                        if source.is_some() && Path::new(path).canonicalize().ok() == source {
                            (!has_anchor(self_anchors, frag)).then_some("找不到文内片段")
                        } else {
                            linked.entry(PathBuf::from(path)).or_default().push(AnchorRef {
                                file: name.into(), fragment: frag.into(), line: reference.line, wiki: true,
                            });
                            None
                        }
                    }
                    Some(crate::wiki::Target::Error { error }) => Some(error.as_str()),
                    None => Some("找不到引用文件"),
                }
            };
            if let Some(error) = error {
                issues.push(Issue { kind: "broken-link".into(), severity: "error".into(), line: reference.line,
                    message: format!("双链 {}：{error}", reference.target), auto_fixable: false, fix_suggestion: None });
            }
        }
    }
    // 同一目标只读一次。按正文大小分批送入阅读器的解析器，以控制 WebView 峰值内存。
    let mut targets = linked.into_iter().peekable();
    while targets.peek().is_some() {
        let mut sources = Vec::new();
        let mut links = Vec::new();
        let mut bytes = 0;
        for (path, refs) in targets.by_ref() {
            let text = crate::docs::read_doc(&path.to_string_lossy(), None).map(|data| data.text).unwrap_or_default();
            bytes += text.len();
            sources.push(text);
            links.push(refs);
            if bytes >= 4 * 1024 * 1024 || sources.len() >= 64 { break; }
        }
        let sets = read_anchors(sources)?;
        if sets.len() != links.len() { return Err("目标文档锚点报告不完整".into()); }
        for (anchors, refs) in sets.iter().zip(links) {
            for AnchorRef { file, fragment: frag, line, wiki } in refs {
                if !has_anchor(anchors, &frag) {
                    issues.push(Issue {
                        kind: "broken-link".into(), severity: if wiki { "error" } else { "warning" }.into(), line,
                        message: format!("链接 {file}#{frag} 中的目标锚点不存在"),
                        auto_fixable: false, fix_suggestion: None,
                    });
                }
            }
        }
    }
    Ok(finish(doc, issues))
}

fn check_ref(
    is_img: bool,
    target: &str,
    line: u32,
    base_dir: &Path,
    self_anchors: &HashSet<String>,
    linked: &mut HashMap<PathBuf, Vec<AnchorRef>>,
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
                linked.entry(local).or_default().push(AnchorRef {
                    file: file_part.to_owned(), fragment: percent_decode(frag), line, wiki: false,
                });
            }
        }
    }
}

fn finish(doc: &Path, mut issues: Vec<Issue>) -> ValidateResult {
    issues.sort_by_key(|i| (i.line, i.severity != "error", i.kind.clone()));
    let errors = issues.iter().filter(|i| i.severity == "error").count();
    let warnings = issues.iter().filter(|i| i.severity != "error").count();
    ValidateResult {
        path: crate::cli::path_string(doc),
        valid: errors == 0,
        renderer_checked: true,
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

    // 静态规则单测注入这几份样例的标题；真实 Markdown 解析由便携包专项覆盖。
    fn check(doc: &Path, text: &str) -> ValidateResult {
        let headings = |src: &str| -> HashSet<String> {
            src.lines().filter_map(|l| parse_atx_heading(l).map(|(_, title)| slugify(title))).collect()
        };
        validate_document(doc, text, vec![], &headings(text), (None, &[], None), |docs| {
            Ok(docs.iter().map(|s| headings(s)).collect())
        }).unwrap()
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
        let res = check(&doc, md);
        assert!(!res.valid);
        assert!(res.renderer_checked);
        let kinds: Vec<&str> = res.issues.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains(&"heading-skip"), "{:?}", res.issues);
        assert!(kinds.contains(&"broken-link"), "{:?}", res.issues);
        assert!(kinds.contains(&"missing-image"), "{:?}", res.issues);
        assert!(kinds.contains(&"undefined-footnote"), "{:?}", res.issues);
        // 确认未误报有效链接/图片/外链/行内代码/已定义脚注
        assert!(!res.issues.iter().any(|i| i.message.contains("ok.png")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("目标节")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("一级标题")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("not-a-footnote")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("nope.md")), "{:?}", res.issues);
        assert!(!res.issues.iter().any(|i| i.message.contains("[^1]")), "{:?}", res.issues);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn escaped_footnotes_are_literal() {
        assert_eq!(scan_footnote_refs(r"\[^skip] \\[^one] \\\[^skip] [^two]"), ["one", "two"]);
    }

    #[test]
    fn clean_document_is_valid() {
        let d = tmpdir("clean");
        let doc = d.join("clean.md");
        let md = "# 标题\n\n## 第二节\n\n跳到 [第二节](#第二节)，公式 $E=mc^2$。\n\n```mermaid\nflowchart LR\n  A[开始] --> B[结束]\n```\n";
        let res = check(&doc, md);
        assert!(res.valid, "{:?}", res.issues);
        assert!(res.issues.is_empty(), "{:?}", res.issues);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn unclosed_fence_and_math_reported() {
        let d = tmpdir("unclosed");
        let doc = d.join("u.md");
        let res = check(&doc, "# A\n\n$$\nx+1\n");
        assert!(!res.valid);
        assert!(res.issues.iter().any(|i| i.kind == "katex" && i.line == 3), "{:?}", res.issues);

        let res2 = check(&doc, "# A\n\n```rust\nfn main() {}\n");
        assert!(!res2.valid);
        assert!(res2.issues.iter().any(|i| i.kind == "syntax" && i.line == 3), "{:?}", res2.issues);
        let _ = fs::remove_dir_all(&d);
    }
}
