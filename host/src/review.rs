//! 交给 AI（PRD F5.1 ①②，§8.3、§8.4）：复制为提示词、审阅文件 `<文件名>.review.md`。
//!
//! - 两者都从“待处理的批注 + 它们现在的位置”生成。位置由页面在阅读视图里重新定位后给出（当前行号、所属标题、
//!   源码里的原文）；命令行 `postil review` 没有页面，按锚点在磁盘上的文本里找，找不到就用批注时记下的行号。
//! - 提示词按模板生成（设置 `comments.promptTemplate`，空表示默认模板）：`{变量}`、`{if 变量}…{else}…{/if}`、
//!   `{each 分组}…{/each}`。只有块标签的行整行去掉，模板可以一行一个标签写得清楚。
//! - 审阅文件双向同步：AI 把条目的 `[ ]` 勾成 `[x]` → 批注标为已解决；条目下写 `处理说明：…` → 写进批注线程，
//!   作者记为“AI”。反过来，在 Postil 里解决、重新打开、删除批注时，只改审阅文件里对应条目那一行的勾选和
//!   “已删除”标记，AI 写的其他内容不动。读写审阅文件都在 `.postil/.lock` 锁内，和批注文件的写入排队。
use crate::comments::{self, Changes, Op};
use crate::util::{fnv64, now_iso, now_iso_ms, path_key, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};

pub const SUFFIX: &str = ".review.md";
/// 审阅文件格式版本（front matter 的 `postil-review`）
const FORMAT: u32 = 1;
/// 从审阅文件同步回来的处理说明，作者记为“AI”（PRD §8.3）
pub const AI_NAME: &str = "AI";
const DELETED: &str = "（已删除，不用处理）";
const NOTE_LABEL: &str = "处理说明";
/// 内容不超过这么多字、而且是一行的修改建议，写在条目同一行（PRD §8.3 的写法）
const INLINE_MAX: usize = 120;

const PRIOS: &[&str] = &["must", "should", "could"];

// ---------------------------------------------------------------------------
// 路径

/// 文档 → 审阅文件：`报告.md` → `报告.review.md`；不是 .md 的文档整名加后缀：`图.mmd` → `图.mmd.review.md`
pub fn review_path(doc: &Path) -> Option<PathBuf> {
    let name = doc.file_name()?.to_str()?;
    let base = match name.len().checked_sub(3).and_then(|i| name.get(i..).map(|t| (i, t))) {
        Some((i, t)) if i > 0 && t.eq_ignore_ascii_case(".md") => &name[..i],
        _ => name,
    };
    Some(doc.with_file_name(format!("{base}{SUFFIX}")))
}

/// 文档本身就是审阅文件（不再给它生成审阅文件）
pub fn is_review_doc(doc: &Path) -> bool {
    doc.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
        n.len() > SUFFIX.len() && n.get(n.len() - SUFFIX.len()..).is_some_and(|t| t.eq_ignore_ascii_case(SUFFIX))
    })
}

fn doc_name(doc: &Path) -> String {
    doc.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

fn same_name(a: &str, b: &str) -> bool {
    path_key(a) == path_key(b)
}

fn read_raw(p: &Path) -> Result<Option<Vec<u8>>, String> {
    match crate::docs::read_retry(p) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取审阅文件失败：{e}")),
    }
}

fn decode(b: &[u8]) -> String {
    let b = b.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(b);
    String::from_utf8_lossy(b).into_owned()
}

fn read_text(p: &Path) -> Result<Option<String>, String> {
    Ok(read_raw(p)?.map(|b| decode(&b)))
}

// ---------------------------------------------------------------------------
// 批注的当前位置 → 条目

/// 页面算好的一条批注现在的位置（阅读视图里重新定位后的结果）；没给的字段用锚点里记的
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Loc {
    /// 源码行号，从 1 开始
    pub line: Option<u32>,
    pub end_line: Option<u32>,
    pub heading: Option<String>,
    /// 现在的原文（能对回源码时是源码，否则是阅读视图里的文字）
    pub quote: Option<String>,
    /// 批注的对象：整段、表格、代码块、表格第 2 行第 1 列、图表节点……
    pub target: Option<String>,
    /// 原文已经找不到了
    pub lost: bool,
    /// 原文变了（模糊匹配、按块回退）
    pub changed: bool,
}

#[derive(Debug, Clone, Default)]
struct Reply {
    name: String,
    agent: bool,
    body: String,
}

/// 一条待处理的批注，整理成交给 AI 的样子
#[derive(Debug, Clone, Default)]
struct Item {
    id: String,
    /// comment | suggestion | question
    kind: &'static str,
    prio: Option<String>,
    document: bool,
    line: Option<u32>,
    end_line: Option<u32>,
    heading: Option<String>,
    target: Option<String>,
    quote: String,
    /// 批注时的原文（锚点里的）
    original: String,
    body: String,
    /// 修改建议的新文字
    replace: Option<String>,
    thread: Vec<Reply>,
    lost: bool,
    changed: bool,
    /// 页面只定位到所在的块或标题（原文变了、没给现在的原文）：quote 是批注时的原文
    quote_stale: bool,
    /// 在批注文件里的顺序
    order: usize,
}

fn s_of<'a>(c: &'a Map<String, Value>, k: &str) -> &'a str {
    c.get(k).and_then(Value::as_str).unwrap_or("")
}

fn opt_s(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn nonempty(s: Option<String>) -> Option<String> {
    s.map(|x| x.trim().to_string()).filter(|x| !x.is_empty())
}

/// 批注的对象（没有页面时按锚点推断）：表格单元格、图表节点和连线、整块
pub(crate) fn target_of(c: &Map<String, Value>) -> Option<String> {
    let an = c.get("anchor").and_then(Value::as_object);
    let e = an.and_then(|a| a.get("element")).and_then(Value::as_object);
    if let Some(e) = e {
        let n = |k: &str| e.get(k).and_then(Value::as_u64);
        match s_of(e, "type") {
            "table-cell" => {
                let (row, col) = (n("row").unwrap_or(0), n("col").unwrap_or(0) + 1);
                return Some(if row == 0 { format!("表头第 {col} 列") } else { format!("表格第 {row} 行第 {col} 列") });
            }
            "mermaid-node" => return Some(format!("图表节点 {}", s_of(e, "id"))),
            kind => {
                if let Some(label) = crate::comments::diagram_element_label(kind) {
                    return Some(format!("{label} {}", s_of(e, "id")).trim_end().to_owned());
                }
            }
        }
    }
    (s_of(c, "scope") == "block").then(|| "整块".to_string())
}

/// 没有页面给的位置时：按锚点在源码里找（text 已经把 CRLF 换成 LF）。原文找得到就用找到的行（离原行号最近的一处），
/// 标题按找到的行重新取；找不到就标明 lost，行号和标题用批注时记下的
fn fallback(search: &str, doc: &Path, c: &Map<String, Value>, elements: &std::cell::OnceCell<crate::element_loc::Elements>) -> Loc {
    if let Some(loc) = crate::element_loc::locate(elements, search, doc, c) { return loc; }
    let an = c.get("anchor").and_then(Value::as_object);
    let num = |k: &str| an.and_then(|a| a.get(k)).and_then(Value::as_u64).map(|x| x as u32);
    let mut loc = Loc { line: num("line"), end_line: num("endLine"), ..Default::default() };
    let quote = an.and_then(|a| opt_s(a.get("quote")));
    if s_of(c, "scope") == "range" {
        if let Some(q) = quote {
            let hit = find_near(search, &q, loc.line).or_else(|| {
                // 阅读视图里的文字和源码不完全一样（去掉了标记、段落之间少了空行）：用第一行找
                let first = q.lines().map(str::trim).find(|l| l.chars().count() >= 4)?;
                let (a, _) = find_near(search, first, loc.line)?;
                let span = loc.end_line.zip(loc.line).map(|(e, s)| e.saturating_sub(s)).unwrap_or(0);
                Some((a, a + span))
            });
            match hit {
                Some((a, b)) => {
                    loc.line = Some(a);
                    loc.end_line = Some(b);
                    // 标题按现在的位置重新取；上面没有标题就是空的，不沿用批注时的
                    loc.heading = Some(heading_at(search, a).unwrap_or_default());
                }
                // 磁盘上的文本里找不到：标明行号和标题是批注时的
                None => loc.lost = true,
            }
        }
    }
    loc
}

fn literal_block_line(text: &str, anchor: &Value) -> Option<u32> {
    let first = anchor["quote"].as_str()?.lines().map(str::trim).find(|line| !line.is_empty())?;
    let hint = anchor["line"].as_u64().and_then(|line| u32::try_from(line).ok());
    find_near(text, first, hint).map(|(line, _)| line)
}

/// 预览尚未刷新时只从当前源码定位。旧行号仅用于选择近邻，不作为命中结果。
pub fn source_lines(path: &Path, text: &str, comments: &[Value]) -> HashMap<String, u32> {
    use crate::element_loc::{self, BlockMatch};
    let elements = std::cell::OnceCell::new();
    let blocks = std::cell::OnceCell::new();
    let kind = crate::docs::kind_of(path).0;
    let mut lines = HashMap::new();
    for entry in comments {
        let Some(c) = entry.as_object() else { continue };
        let line = match s_of(c, "scope") {
            "range" => {
                if opt_s(c.get("anchor").and_then(|a| a.get("quote"))).is_none() { continue; }
                let loc = fallback(text, path, c, &elements);
                if loc.lost { continue; }
                loc.line
            }
            "element" => crate::element_loc::locate(&elements, text, path, c)
                .and_then(|loc| if loc.lost { None } else { loc.line }),
            "block" => {
                let anchor = &entry["anchor"];
                if anchor["blockHash"].as_str().is_some_and(|hash| hash.starts_with("mm-")) {
                    elements.get_or_init(|| crate::element_loc::Elements::parse(text, kind == "mermaid"))
                        .chart_block_line(anchor)
                } else if kind == "markdown" {
                    match element_loc::text_block_line(blocks.get_or_init(|| element_loc::text_blocks(text)), anchor) {
                        BlockMatch::Line(line) => Some(line),
                        BlockMatch::Ambiguous => None,
                        BlockMatch::Missing => literal_block_line(text, anchor),
                    }
                } else {
                    literal_block_line(text, anchor)
                }
            }
            _ => None,
        };
        if let Some(line) = line {
            lines.insert(s_of(c, "id").to_owned(), line);
        }
    }
    lines
}

/// 在 text 里找 needle，取离 near 行最近的一处（一样近时取前面的）；返回起止行（从 1 开始）。
/// 行号只数上一处到这一处之间的换行，越过 near 之后不再变近就停：重复很多次的文字也是线性的
fn find_near(text: &str, needle: &str, near: Option<u32>) -> Option<(u32, u32)> {
    if needle.is_empty() {
        return None;
    }
    let near = near.unwrap_or(1) as i64;
    let extra = needle.matches('\n').count() as u32;
    let mut best: Option<(i64, u32)> = None;
    let (mut line, mut counted) = (1u32, 0usize);
    for (at, _) in text.match_indices(needle) {
        line += text[counted..at].matches('\n').count() as u32;
        counted = at;
        let d = (line as i64 - near).abs();
        if best.is_none_or(|(bd, _)| d < bd) {
            best = Some((d, line));
        } else if line as i64 > near {
            break;
        }
    }
    best.map(|(_, a)| (a, a + extra))
}

/// 源码第 line 行（从 1 开始）所属的标题：这一行及以上最近的 `#` 标题（跳过代码块里的）
pub(crate) fn heading_at(text: &str, line: u32) -> Option<String> {
    let mut fence = None;
    let mut last = None;
    let normalized;
    let text = if text.contains('\r') {
        normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        normalized.as_str()
    } else { text };
    for l in text.lines().take(line as usize) {
        if let Some((ch, n)) = fence {
            if crate::validate::is_closing_fence(l, ch, n) {
                fence = None;
            }
            continue;
        }
        if let Some((ch, n, _)) = crate::validate::opening_fence(l) {
            fence = Some((ch, n));
            continue;
        }
        if is_heading(l) {
            let h = l.trim_end_matches('\r').trim_start_matches('#').trim();
            // 结尾的 ## 是可选的闭合标记（前面要有空格；`C#` 里的 # 不是）
            let closed = h.trim_end_matches('#');
            let h = if closed.is_empty() || closed.ends_with([' ', '\t']) { closed.trim_end() } else { h };
            last = Some(h.to_string());
        }
    }
    last
}

/// 待处理的批注 → 条目（已解决的不交给 AI）
fn build(doc: &Path, list: &[Value], locs: &HashMap<String, Loc>) -> Vec<Item> {
    let mut text: Option<Option<String>> = None;
    let elements = std::cell::OnceCell::new();
    let mut out = Vec::new();
    for (order, v) in list.iter().enumerate() {
        let Some(c) = v.as_object() else { continue };
        if s_of(c, "status") == "resolved" {
            continue;
        }
        let kind = match s_of(c, "kind") {
            "suggestion" => "suggestion",
            "question" => "question",
            _ => "comment",
        };
        let thread = c.get("thread").and_then(Value::as_array).cloned().unwrap_or_default();
        let msg = |m: &Value| Reply {
            name: m.get("author").and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("").trim().to_string(),
            agent: m.get("author").and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("agent"),
            body: m.get("body").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        };
        let an = c.get("anchor").and_then(Value::as_object);
        let elem_text = an.and_then(|a| a.get("element")).and_then(|e| opt_s(e.get("text")));
        let original = an.and_then(|a| opt_s(a.get("quote"))).or(elem_text).unwrap_or_default();
        let mut it = Item {
            id: s_of(c, "id").to_string(),
            kind,
            prio: c.get("priority").and_then(Value::as_str).filter(|p| PRIOS.contains(p)).map(str::to_string),
            document: s_of(c, "scope") == "document",
            body: thread.first().map(|m| msg(m).body).unwrap_or_default(),
            replace: (kind == "suggestion").then(|| c.get("suggestion").and_then(|s| s.get("replace")).and_then(Value::as_str).unwrap_or("").to_string()),
            thread: thread.iter().skip(1).map(msg).filter(|m| !m.body.is_empty()).collect(),
            original: original.clone(),
            order,
            ..Default::default()
        };
        if !it.document {
            let loc = match locs.get(&it.id) {
                Some(l) => l.clone(),
                None => {
                    let t = text.get_or_insert_with(|| crate::docs::read_doc(&doc.to_string_lossy(), None).ok().map(|d| crate::inline::mask_postil_comments(&d.text.replace("\r\n", "\n"))));
                    t.as_deref().map(|t| fallback(t, doc, c, &elements)).unwrap_or_default()
                }
            };
            let num = |k: &str| an.and_then(|a| a.get(k)).and_then(Value::as_u64).map(|x| x as u32);
            it.line = loc.line.or(num("line"));
            it.end_line = loc.end_line.or(num("endLine")).filter(|e| it.line.is_none_or(|l| *e >= l));
            // Some("")：现在不在任何标题下（命令行按原文重新定位过），不能退回批注时的标题；None：不知道，用批注时的
            it.heading = match loc.heading {
                Some(h) => nonempty(Some(h)),
                None => an.and_then(|a| opt_s(a.get("heading"))),
            };
            it.target = nonempty(loc.target).or_else(|| target_of(c));
            let cur = nonempty(loc.quote);
            // 页面只定位到所在的块或标题（changed 但没给现在的原文）：引用的是批注时的原文
            it.quote_stale = cur.is_none() && loc.changed && !loc.lost;
            it.quote = cur.unwrap_or(original);
            it.lost = loc.lost;
            it.changed = loc.changed && !loc.lost;
        }
        out.push(it);
    }
    out
}

/// 分组：必改 → 修改建议 → 提问 → 其他意见 → 全文意见。组内按优先级，再按位置
#[derive(Debug, Default)]
struct Groups {
    must: Vec<Item>,
    suggestions: Vec<Item>,
    questions: Vec<Item>,
    others: Vec<Item>,
    overall: Vec<Item>,
}

impl Groups {
    fn len(&self) -> usize {
        self.must.len() + self.suggestions.len() + self.questions.len() + self.others.len() + self.overall.len()
    }
}

fn prio_rank(p: &Option<String>) -> usize {
    match p.as_deref() {
        Some("must") => 0,
        Some("should") => 1,
        Some("could") => 2,
        _ => 3,
    }
}

fn group(items: Vec<Item>) -> Groups {
    let mut g = Groups::default();
    for it in items {
        let to = if it.document {
            &mut g.overall
        } else if it.prio.as_deref() == Some("must") {
            &mut g.must
        } else {
            match it.kind {
                "suggestion" => &mut g.suggestions,
                "question" => &mut g.questions,
                _ => &mut g.others,
            }
        };
        to.push(it);
    }
    for v in [&mut g.must, &mut g.suggestions, &mut g.questions, &mut g.others] {
        v.sort_by_key(|it| (prio_rank(&it.prio), it.line.unwrap_or(u32::MAX), it.order));
    }
    g.overall.sort_by_key(|it| (prio_rank(&it.prio), it.order));
    g
}

fn prio_label(p: &Option<String>) -> &'static str {
    match p.as_deref() {
        Some("must") => "必改",
        Some("should") => "建议",
        Some("could") => "可选",
        _ => "",
    }
}

fn kind_label(k: &str) -> &'static str {
    match k {
        "suggestion" => "修改建议",
        "question" => "提问",
        _ => "评论",
    }
}

fn lines_label(it: &Item) -> String {
    match (it.line, it.end_line) {
        (Some(a), Some(b)) if b > a => format!("第 {a}–{b} 行"),
        (Some(a), _) => format!("第 {a} 行"),
        _ => String::new(),
    }
}

/// 位置：第 42 行（3.2 切换步骤）· 表格第 2 行第 1 列
fn where_label(it: &Item) -> String {
    let mut s = lines_label(it);
    if let Some(h) = &it.heading {
        s.push_str(&format!("（{h}）"));
    }
    if let Some(t) = &it.target {
        if !s.is_empty() {
            s.push_str(" · ");
        }
        s.push_str(t);
    }
    s
}

fn note_of(it: &Item) -> String {
    let mut v: Vec<String> = Vec::new();
    if it.lost {
        v.push("原文已经找不到了（可能已被改写或删除），行号和标题是批注时的位置".into());
    } else if it.changed && it.quote_stale && !it.original.is_empty() {
        v.push("原文已变化，现在只能定位到所在的段落或标题；上面引用的是批注时的原文，可能已经改写、删除或处理过".into());
    } else if it.changed && !it.original.is_empty() && it.original != it.quote {
        v.push(format!("原文已变化，可能已经处理过；批注时的原文是「{}」", it.original));
    }
    v.extend(blank_desc(it));
    v.join("；")
}

fn thread_text(t: &[Reply]) -> String {
    t.iter()
        .map(|m| {
            let who = if m.agent && m.name != AI_NAME { format!("{}（AI）", m.name) } else { m.name.clone() };
            format!("- {who}：{}", m.body.replace('\n', "\n  "))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 删除：新文字是空串。只有空白（一个空格、换行）也是要写进去的文字，不是删除
fn deletion(it: &Item) -> bool {
    it.replace.as_deref().is_some_and(str::is_empty)
}

/// 新文字只有空白时说清楚是什么：「 」一眼看不出是一个空格
fn blank_desc(it: &Item) -> Option<String> {
    let r = it.replace.as_deref().filter(|r| !r.is_empty() && r.trim().is_empty())?;
    let (sp, nl) = (r.matches(' ').count(), r.matches('\n').count());
    let other = r.chars().filter(|c| !matches!(c, ' ' | '\n' | '\r')).count();
    let parts: Vec<String> = [(sp, "空格"), (nl, "换行"), (other, "其他空白字符")]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, w)| format!("{n} 个{w}"))
        .collect();
    Some(format!("新文字是 {}，请原样替换，不是删除", parts.join("、")))
}

// ---------------------------------------------------------------------------
// 提示词模板（PRD §8.4）

/// 默认的提示词模板（PRD §8.4）。`{if mcp}` 在已配置 AI 工具 MCP（或 `ai.promptMcpHint = "always"`）时自动启用
pub const DEFAULT_TEMPLATE: &str = "\
请根据下面的审阅意见修改文件 {file}。
要求：逐条处理；只改动和意见相关的内容；提问类意见只需要回答，不一定要改原文；处理完后逐条说明你是怎么改的（带上方括号里的编号）。
{if mcp}
如果你可以使用 Postil MCP 工具，请在处理每条意见后调用 reply_comment 写明处理说明，再调用 resolve_comment。
{/if}
{if must}

【必改】
{each must}
{n}. [{id}] {where}
{if suggestion}
   {if deletion}删除「{quote}」{else}把「{quote}」改为「{replace}」{/if}
{else}
{if quote}
   原文：{quote}
{/if}
{/if}
{if body}
   {if suggestion}理由{else}{if question}提问{else}意见{/if}{/if}：{body}
{/if}
{if note}
   注意：{note}
{/if}
{if thread}
   之前的讨论：
   {thread}
{/if}
{/each}
{/if}
{if suggestions}

【修改建议】
{each suggestions}
{n}. [{id}]{if prio}（{prio}）{/if} {where}：{if deletion}删除「{quote}」{else}把「{quote}」改为「{replace}」{/if}
{if body}
   理由：{body}
{/if}
{if note}
   注意：{note}
{/if}
{if thread}
   之前的讨论：
   {thread}
{/if}
{/each}
{/if}
{if questions}

【提问】
{each questions}
{n}. [{id}]{if prio}（{prio}）{/if} {where}：{body}
{if quote}
   原文：{quote}
{/if}
{if note}
   注意：{note}
{/if}
{if thread}
   之前的讨论：
   {thread}
{/if}
{/each}
{/if}
{if others}

【其他意见】
{each others}
{n}. [{id}]{if prio}（{prio}）{/if} {where}
{if quote}
   原文：{quote}
{/if}
   意见：{body}
{if note}
   注意：{note}
{/if}
{if thread}
   之前的讨论：
   {thread}
{/if}
{/each}
{/if}
{if overall}

【全文意见】
{each overall}
- [{id}]{if prio}（{prio}）{/if} {body}
{if thread}
  之前的讨论：
  {thread}
{/if}
{/each}
{/if}
";

/// 文档级变量
const TOP_VARS: &[&str] = &["file", "name", "dir", "count", "mcp"];
/// 分组（`{each}` 用）
const LISTS: &[&str] = &["must", "suggestions", "questions", "others", "overall", "all"];
/// 每条批注的变量（只能在 `{each}` 里用）
const ITEM_VARS: &[&str] = &[
    "n", "id", "kind", "prio", "where", "lines", "line", "heading", "target", "quote", "original", "body", "replace", "thread",
    "note", "suggestion", "question", "comment", "document", "deletion", "changed", "lost",
];

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Text(String),
    Var(String),
    If(String, bool),
    Else,
    EndIf,
    Each(String),
    EndEach,
}

impl Tok {
    fn is_block(&self) -> bool {
        !matches!(self, Tok::Text(_) | Tok::Var(_))
    }
}

fn tag(inner: &str) -> Option<Tok> {
    let t = inner.trim();
    let name_ok = |s: &str| {
        s.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    };
    match t {
        "else" => Some(Tok::Else),
        "/if" => Some(Tok::EndIf),
        "/each" => Some(Tok::EndEach),
        _ => {
            if let Some(r) = t.strip_prefix("if ") {
                let r = r.trim();
                let (neg, n) = match r.strip_prefix('!') {
                    Some(n) => (true, n.trim()),
                    None => (false, r),
                };
                return name_ok(n).then(|| Tok::If(n.into(), neg));
            }
            if let Some(r) = t.strip_prefix("each ") {
                let n = r.trim();
                return name_ok(n).then(|| Tok::Each(n.into()));
            }
            name_ok(t).then(|| Tok::Var(t.into()))
        }
    }
}

/// 切成标记；`{` 后面不是认识的写法时按普通文字处理
fn lex_raw(src: &str) -> Vec<Tok> {
    let mut out = Vec::new();
    let mut text = String::new();
    let mut rest = src;
    while let Some(i) = rest.find('{') {
        text.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        if let Some(j) = after.find('}') {
            let inner = &after[..j];
            if !inner.contains('{') && !inner.contains('\n') {
                if let Some(t) = tag(inner) {
                    if !text.is_empty() {
                        out.push(Tok::Text(std::mem::take(&mut text)));
                    }
                    out.push(t);
                    rest = &after[j + 1..];
                    continue;
                }
            }
        }
        text.push('{');
        rest = after;
    }
    text.push_str(rest);
    if !text.is_empty() {
        out.push(Tok::Text(text));
    }
    out
}

/// 只有块标签（if、else、each 和它们的结尾）的行整行去掉（连同换行），模板可以一行一个标签
fn lex(src: &str) -> Vec<Tok> {
    let mut pre = String::with_capacity(src.len());
    for line in src.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']).trim();
        let toks = if body.starts_with('{') { lex_raw(body) } else { Vec::new() };
        if !toks.is_empty() && toks.iter().all(Tok::is_block) {
            pre.push_str(body);
        } else {
            pre.push_str(line);
        }
    }
    lex_raw(&pre)
}

#[derive(Debug, Clone)]
enum Node {
    Text(String),
    Var(String),
    If(String, bool, Vec<Node>, Vec<Node>),
    Each(String, Vec<Node>),
}

/// 编译好的模板
#[derive(Debug, Clone)]
pub struct Template(Vec<Node>);

enum Frame {
    Root(Vec<Node>),
    If { name: String, neg: bool, then: Vec<Node>, els: Vec<Node>, in_else: bool },
    Each { name: String, body: Vec<Node> },
}

impl Frame {
    fn nodes(&mut self) -> &mut Vec<Node> {
        match self {
            Frame::Root(v) => v,
            Frame::If { then, els, in_else, .. } => {
                if *in_else {
                    els
                } else {
                    then
                }
            }
            Frame::Each { body, .. } => body,
        }
    }
}

/// 编译并检查模板：块要成对；变量要认识（每条批注的变量只能在 `{each}` 里用）
pub fn compile(src: &str) -> Result<Template, String> {
    let mut stack = vec![Frame::Root(Vec::new())];
    for t in lex(src) {
        match t {
            Tok::Text(s) => stack.last_mut().unwrap().nodes().push(Node::Text(s)),
            Tok::Var(n) => stack.last_mut().unwrap().nodes().push(Node::Var(n)),
            Tok::If(name, neg) => stack.push(Frame::If { name, neg, then: vec![], els: vec![], in_else: false }),
            Tok::Each(name) => stack.push(Frame::Each { name, body: vec![] }),
            Tok::Else => match stack.last_mut() {
                Some(Frame::If { in_else, .. }) if !*in_else => *in_else = true,
                _ => return Err("{else} 前面没有对应的 {if …}".into()),
            },
            Tok::EndIf => match stack.pop() {
                Some(Frame::If { name, neg, then, els, .. }) => stack.last_mut().unwrap().nodes().push(Node::If(name, neg, then, els)),
                _ => return Err("{/if} 前面没有对应的 {if …}".into()),
            },
            Tok::EndEach => match stack.pop() {
                Some(Frame::Each { name, body }) => stack.last_mut().unwrap().nodes().push(Node::Each(name, body)),
                _ => return Err("{/each} 前面没有对应的 {each …}".into()),
            },
        }
    }
    if stack.len() > 1 {
        return Err(match stack.pop() {
            Some(Frame::If { name, .. }) => format!("{{if {name}}} 缺少结尾的 {{/if}}"),
            Some(Frame::Each { name, .. }) => format!("{{each {name}}} 缺少结尾的 {{/each}}"),
            _ => "模板不完整".into(),
        });
    }
    let Some(Frame::Root(nodes)) = stack.pop() else { return Err("模板不完整".into()) };
    check(&nodes, 0)?;
    Ok(Template(nodes))
}

fn check(nodes: &[Node], depth: usize) -> Result<(), String> {
    let known = |n: &str, what: &str| -> Result<(), String> {
        if TOP_VARS.contains(&n) || LISTS.contains(&n) {
            return Ok(());
        }
        if ITEM_VARS.contains(&n) {
            return if depth > 0 { Ok(()) } else { Err(format!("{what} 只能写在 {{each …}} 里面")) };
        }
        Err(format!("不认识的变量：{what}"))
    };
    for n in nodes {
        match n {
            Node::Text(_) => {}
            Node::Var(v) => known(v, &format!("{{{v}}}"))?,
            Node::If(v, neg, a, b) => {
                known(v, &format!("{{if {}{v}}}", if *neg { "!" } else { "" }))?;
                check(a, depth)?;
                check(b, depth)?;
            }
            Node::Each(v, body) => {
                if !LISTS.contains(&v.as_str()) {
                    return Err(format!("{{each {v}}}：没有这个分组。可用的分组：{}", LISTS.join("、")));
                }
                check(body, depth + 1)?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
enum Val {
    S(String),
    B(bool),
    L(Vec<Scope>),
}

type Scope = HashMap<&'static str, Val>;

fn truthy(v: Option<&Val>) -> bool {
    match v {
        Some(Val::S(s)) => !s.trim().is_empty(),
        Some(Val::B(b)) => *b,
        Some(Val::L(l)) => !l.is_empty(),
        None => false,
    }
}

fn lookup<'a>(scopes: &'a [Scope], name: &str) -> Option<&'a Val> {
    scopes.iter().rev().find_map(|s| s.get(name))
}

/// 写入多行的值：后面几行接着当前行的缩进
fn push_value(out: &mut String, v: &str) {
    if !v.contains('\n') {
        out.push_str(v);
        return;
    }
    let start = out.rfind('\n').map(|i| i + 1).unwrap_or(0);
    let indent: String = out[start..].chars().take_while(|c| *c == ' ' || *c == '\t').collect();
    out.push_str(&v.replace('\n', &format!("\n{indent}")));
}

fn render_nodes(nodes: &[Node], scopes: &mut Vec<Scope>, n: &mut usize, out: &mut String) {
    for node in nodes {
        match node {
            Node::Text(t) => out.push_str(t),
            Node::Var(name) => match lookup(scopes, name) {
                Some(Val::S(s)) => push_value(out, s),
                Some(Val::L(l)) => out.push_str(&l.len().to_string()),
                Some(Val::B(_)) => {}
                None => out.push_str(&format!("{{{name}}}")),
            },
            Node::If(name, neg, a, b) => {
                let yes = truthy(lookup(scopes, name)) != *neg;
                render_nodes(if yes { a } else { b }, scopes, n, out);
            }
            Node::Each(name, body) => {
                let items = match lookup(scopes, name) {
                    Some(Val::L(l)) => l.clone(),
                    _ => continue,
                };
                for mut sc in items {
                    *n += 1;
                    sc.insert("n", Val::S(n.to_string()));
                    scopes.push(sc);
                    render_nodes(body, scopes, n, out);
                    scopes.pop();
                }
            }
        }
    }
}

/// 每行去掉行尾空白，连续的空行只留一行，去掉首尾空行
fn tidy(s: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for l in s.lines().map(str::trim_end) {
        if l.is_empty() && out.last().is_none_or(|p| p.is_empty()) {
            continue;
        }
        out.push(l);
    }
    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }
    out.join("\n")
}

impl Template {
    fn render(&self, top: Scope) -> String {
        let mut scopes = vec![top];
        let mut n = 0;
        let mut out = String::new();
        render_nodes(&self.0, &mut scopes, &mut n, &mut out);
        tidy(&out)
    }
}

fn item_scope(it: &Item) -> Scope {
    let mut s = Scope::new();
    let st = |v: &str| Val::S(v.to_string());
    s.insert("id", st(&it.id));
    s.insert("kind", st(kind_label(it.kind)));
    s.insert("prio", st(prio_label(&it.prio)));
    s.insert("where", Val::S(where_label(it)));
    s.insert("lines", Val::S(lines_label(it)));
    s.insert("line", Val::S(it.line.map(|l| l.to_string()).unwrap_or_default()));
    s.insert("heading", Val::S(it.heading.clone().unwrap_or_default()));
    s.insert("target", Val::S(it.target.clone().unwrap_or_default()));
    s.insert("quote", st(&it.quote));
    s.insert("original", st(&it.original));
    s.insert("body", st(&it.body));
    s.insert("replace", Val::S(it.replace.clone().unwrap_or_default()));
    s.insert("thread", Val::S(thread_text(&it.thread)));
    s.insert("note", Val::S(note_of(it)));
    s.insert("suggestion", Val::B(it.kind == "suggestion"));
    s.insert("question", Val::B(it.kind == "question"));
    s.insert("comment", Val::B(it.kind == "comment"));
    s.insert("document", Val::B(it.document));
    s.insert("deletion", Val::B(deletion(it)));
    s.insert("changed", Val::B(it.changed));
    s.insert("lost", Val::B(it.lost));
    s
}

fn top_scope(doc: &Path, g: &Groups, mcp_on: bool) -> Scope {
    let mut s = Scope::new();
    let list = |v: &[Item]| Val::L(v.iter().map(item_scope).collect());
    s.insert("file", Val::S(crate::cli::path_string(doc)));
    s.insert("name", Val::S(doc_name(doc)));
    s.insert("dir", Val::S(doc.parent().map(crate::cli::path_string).unwrap_or_default()));
    s.insert("count", Val::S(g.len().to_string()));
    s.insert("mcp", Val::B(mcp_on));
    s.insert("must", list(&g.must));
    s.insert("suggestions", list(&g.suggestions));
    s.insert("questions", list(&g.questions));
    s.insert("others", list(&g.others));
    s.insert("overall", list(&g.overall));
    let all: Vec<Item> = [&g.must, &g.suggestions, &g.questions, &g.others, &g.overall].into_iter().flatten().cloned().collect();
    s.insert("all", list(&all));
    s
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    #[serde(skip)]
    pub ids: Vec<String>,
    pub text: String,
    /// 交给 AI 的批注条数（待处理的）
    pub count: usize,
    /// 自定义模板有误时的说明（这次改用了默认模板）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_error: Option<String>,
}

/// 复制为提示词（F5.1 ①）：待处理的批注按优先级整理成一份修改意见清单（支持旁路与原文两种存储模式）
#[cfg(test)]
pub fn prompt_with(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    locs: &HashMap<String, Loc>,
    template: &str,
) -> Result<Prompt, String> {
    prompt_with_mcp(paths, doc, global_default, locs, template, false)
}

/// 复制为提示词（带 `{mcp}` 开关，F5-04 + PRD §8.4）
pub fn prompt_with_mcp(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    locs: &HashMap<String, Loc>,
    template: &str,
    mcp_on: bool,
) -> Result<Prompt, String> {
    let snap = comments::load_with(paths, doc, global_default, false)?;
    let items = build(doc, &snap.comments, locs);
    let ids = items.iter().map(|item| item.id.clone()).collect();
    let g = group(items);
    let count = g.len();
    if count == 0 {
        return Ok(Prompt { ids, text: String::new(), count, template_error: None });
    }
    let (tpl, template_error) = if template.trim().is_empty() {
        (compile(DEFAULT_TEMPLATE).map_err(|e| format!("默认模板有误：{e}"))?, None)
    } else {
        match compile(template) {
            Ok(t) => (t, None),
            Err(e) => (compile(DEFAULT_TEMPLATE).map_err(|e| format!("默认模板有误：{e}"))?, Some(e)),
        }
    };
    Ok(Prompt { ids, text: tpl.render(top_scope(doc, &g, mcp_on)), count, template_error })
}

#[cfg(test)]
pub fn prompt(doc: &Path, locs: &HashMap<String, Loc>, template: &str) -> Result<Prompt, String> {
    let paths = crate::paths::Paths::resolve();
    prompt_with(&paths, doc, crate::inline::StorageMode::Sidecar, locs, template)
}

// ---------------------------------------------------------------------------
// 审阅文件（PRD §8.3）

/// YAML 里的字符串：有特殊字符时加双引号（JSON 的写法也是合法的 YAML）
fn yaml_str(s: &str) -> String {
    let plain = !s.is_empty()
        && s.trim() == s
        && !s.chars().any(|c| ":#'\"{}[],&*!|>%@`\\".contains(c) || c.is_control())
        && !s.starts_with(['-', '?']);
    if plain {
        s.to_string()
    } else {
        serde_json::to_string(s).unwrap_or_default()
    }
}

fn indent(text: &str, pad: &str) -> String {
    text.lines().map(|l| if l.trim().is_empty() { String::new() } else { format!("{pad}{l}") }).collect::<Vec<_>>().join("\n")
}

fn quote_block(text: &str) -> String {
    text.lines().map(|l| if l.trim().is_empty() { "  >".to_string() } else { format!("  > {l}") }).collect::<Vec<_>>().join("\n")
}

/// 代码围栏：内容里有 ``` 时用更长的
fn fence(text: &str) -> String {
    let mut f = "```".to_string();
    while text.contains(&f) {
        f.push('`');
    }
    format!("  {f}text\n{}\n  {f}", indent(text, "  "))
}

fn review_item(it: &Item, in_must: bool) -> String {
    let mut head = format!("- [ ] **{}**", it.id);
    let mut rest: Vec<String> = Vec::new();
    let prio = if in_must { "" } else { prio_label(&it.prio) };
    if it.document {
        let mut lines = it.body.lines();
        let first = lines.next().unwrap_or("");
        if !prio.is_empty() {
            head.push_str(&format!("（{prio}）"));
        }
        head.push(' ');
        head.push_str(first);
        let more: Vec<&str> = lines.collect();
        if !more.is_empty() {
            rest.push(indent(&more.join("\n"), "  "));
        }
    } else {
        let parts: Vec<String> = [Some(lines_label(it)), it.heading.clone(), it.target.clone(), (!prio.is_empty()).then(|| prio.to_string())]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect();
        if !parts.is_empty() {
            head.push_str(" · ");
            head.push_str(&parts.join(" · "));
        }
        let replace = it.replace.as_deref().unwrap_or("");
        let inline = it.kind == "suggestion"
            && !it.quote.contains('\n')
            && !replace.contains('\n')
            && it.quote.chars().count() <= INLINE_MAX
            && replace.chars().count() <= INLINE_MAX;
        if it.kind == "suggestion" {
            if inline {
                head.push_str(&if deletion(it) { format!("：删除「{}」", it.quote) } else { format!("：把「{}」改为「{replace}」", it.quote) });
            } else {
                head.push_str("：修改建议");
                if !it.quote.is_empty() {
                    rest.push(quote_block(&it.quote));
                }
                rest.push(String::new());
                rest.push(if deletion(it) { "  改为：（删除这段文字）".into() } else { format!("  改为：\n\n{}", fence(replace)) });
            }
        } else if !it.quote.is_empty() {
            rest.push(quote_block(&it.quote));
        }
        if !it.body.is_empty() {
            rest.push(String::new());
            let label = if it.kind == "suggestion" { "理由：" } else { "" };
            rest.push(indent(&format!("{label}{}", it.body), "  "));
        }
    }
    let note = note_of(it);
    if !note.is_empty() {
        rest.push(String::new());
        rest.push(format!("  注意：{note}"));
    }
    if !it.thread.is_empty() {
        rest.push(String::new());
        rest.push("  之前的讨论：".into());
        rest.push(indent(&thread_text(&it.thread), "  "));
    }
    let mut s = head;
    for r in rest {
        s.push('\n');
        s.push_str(&r);
    }
    s.push('\n');
    s
}

fn render_review(name: &str, generated: &str, g: &Groups) -> String {
    let mut s = format!("---\npostil-review: {FORMAT}\nfile: {}\ngenerated: {generated}\n---\n\n", yaml_str(name));
    s.push_str(&format!("# 审阅意见：{name}\n\n"));
    s.push_str(&format!(
        "请逐条处理下面对同目录下 `{name}` 的意见。处理完一条，就把 `[ ]` 改成 `[x]`，并在这一条下面写一行 `{NOTE_LABEL}：…`。\n"
    ));
    s.push_str("只改动和意见相关的内容；提问类意见只需要回答，不一定要改原文。\n");
    for (title, items, must) in [
        ("必改", &g.must, true),
        ("修改建议", &g.suggestions, false),
        ("提问", &g.questions, false),
        ("其他意见", &g.others, false),
        ("全文意见", &g.overall, false),
    ] {
        if items.is_empty() {
            continue;
        }
        s.push_str(&format!("\n## {title}\n"));
        for it in items.iter() {
            s.push('\n');
            s.push_str(&review_item(it, must));
        }
    }
    s
}

/// 审阅文件里的一个条目
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: String,
    pub checked: bool,
    pub deleted: bool,
    /// `处理说明：` 后面的内容（最后一处）
    pub note: Option<String>,
    /// 全部 `处理说明：`（同步时跳过和批注原文重复的那些）
    notes: Vec<String>,
    /// 条目首行在文件里的行号（从 0 开始）
    pub head: usize,
}

#[derive(Debug, Clone, Default)]
pub struct Parsed {
    /// 是这个版本能读写的 Postil 审阅文件（front matter 的 postil-review 是 1）
    pub ours: bool,
    pub file: Option<String>,
    pub generated: Option<String>,
    pub entries: Vec<Entry>,
}

/// 条目首行：顶格（最多缩进一个空格）的 `- [ ] **id** …`；返回 (是否勾上, id, 是否标记为已删除)
fn entry_head(line: &str) -> Option<(bool, &str, bool)> {
    let l = line.trim_end_matches('\r');
    let t = l.strip_prefix(' ').unwrap_or(l);
    let t = t.strip_prefix(['-', '*', '+'])?;
    let t = t.strip_prefix([' ', '\t'])?.trim_start();
    let t = t.strip_prefix('[')?;
    let mut ch = t.chars();
    let checked = match ch.next()? {
        ' ' => false,
        'x' | 'X' => true,
        _ => return None,
    };
    let t = ch.as_str().strip_prefix(']')?.trim_start();
    let (struck, t) = match t.strip_prefix("~~") {
        Some(r) => (true, r),
        None => (false, t),
    };
    let t = t.strip_prefix("**")?;
    let end = t.find("**")?;
    let id = &t[..end];
    // ID 可以带空格（批注格式允许，如 `issue 42`，和批注文件的校验一致）；控制字符不算
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
        return None;
    }
    Some((checked, id, struck || l.contains(DELETED)))
}

fn is_heading(line: &str) -> bool {
    let t = line.trim_end_matches('\r');
    let n = t.chars().take_while(|c| *c == '#').count();
    (1..=6).contains(&n) && t[n..].starts_with([' ', '\t'])
}

/// 一行里 `处理说明：` 后面的位置（允许 `**处理说明**：`、半角冒号）。
/// 「」里的不算：那是生成时写进去的原文或新文字（如 `把「x」改为「处理说明：待复核」`、注意事项里批注时的原文）
fn note_at(line: &str) -> Option<usize> {
    for (i, _) in line.match_indices(NOTE_LABEL) {
        let before = &line[..i];
        if before.matches('「').count() > before.matches('」').count() {
            continue;
        }
        let rest = line[i + NOTE_LABEL.len()..].trim_start_matches(['*', '_']).trim_start();
        if let Some(after) = rest.strip_prefix('：').or_else(|| rest.strip_prefix(':')) {
            let after = after.trim_start_matches(['*', '_']);
            return Some(line.len() - after.len());
        }
    }
    None
}

/// 处理说明写成多行时，到哪一行为止：空行、引用、生成时写的“注意：”等标签、下一处处理说明；
/// 说明本身写在标签后面时，列表项也算结束（标签后面是空的，就接着收下面的列表）
fn ends_note(line: &str, list_ok: bool) -> bool {
    let t = line.trim();
    t.is_empty()
        || t.starts_with('>')
        || (!list_ok && (t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ")))
        || ["注意：", "之前的讨论：", "改为：", "理由："].iter().any(|p| t.starts_with(p))
        || note_at(line).is_some()
}

fn clean_note(lines: &[&str]) -> Option<String> {
    let mut s = lines.iter().map(|l| l.trim()).collect::<Vec<_>>().join("\n").trim().to_string();
    // **处理说明：……** 这种整句加粗的写法，去掉结尾的 **
    if s.ends_with("**") && !s[..s.len() - 2].contains("**") {
        s.truncate(s.len() - 2);
        s = s.trim_end().to_string();
    }
    let placeholder = s.chars().all(|c| matches!(c, '…' | '.' | '。' | '-' | '—' | ' '));
    (!placeholder).then_some(s)
}

pub fn parse(text: &str) -> Parsed {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let lines: Vec<&str> = text.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    let mut p = Parsed::default();
    let mut i = 0;
    if lines.first().is_some_and(|l| l.trim() == "---") {
        i = 1;
        while i < lines.len() && lines[i].trim() != "---" && lines[i].trim() != "..." {
            if let Some((k, v)) = lines[i].split_once(':') {
                let v = v.trim();
                let v = if v.starts_with('"') { serde_json::from_str::<String>(v).unwrap_or_else(|_| v.trim_matches('"').to_string()) } else { v.trim_matches('\'').to_string() };
                match k.trim() {
                    // 只认这个版本的格式：更新版本、写错的值都不算（不同步、不写回、不覆盖）
                    "postil-review" => p.ours = v.parse::<u32>() == Ok(FORMAT),
                    "file" => p.file = Some(v),
                    "generated" => p.generated = Some(v),
                    _ => {}
                }
            }
            i += 1;
        }
        i += 1;
    }
    let mut heads: Vec<usize> = Vec::new();
    for (k, l) in lines.iter().enumerate().skip(i) {
        if entry_head(l).is_some() {
            heads.push(k);
        }
    }
    for (n, &h) in heads.iter().enumerate() {
        let (checked, id, deleted) = entry_head(lines[h]).expect("已检查过");
        let mut end = heads.get(n + 1).copied().unwrap_or(lines.len());
        if let Some(k) = (h + 1..end).find(|&k| is_heading(lines[k])) {
            end = k;
        }
        let mut notes = Vec::new();
        let mut k = h;
        while k < end {
            // 引用行（`> `）是生成时写的原文，不是处理说明的开头
            if let Some(at) = note_at(lines[k]).filter(|_| !lines[k].trim_start().starts_with('>')) {
                let mut part = vec![&lines[k][at..]];
                let list_ok = lines[k][at..].trim().is_empty();
                let mut j = k + 1;
                while j < end && !ends_note(lines[j], list_ok) {
                    part.push(lines[j]);
                    j += 1;
                }
                if let Some(s) = clean_note(&part) {
                    notes.push(s);
                }
                k = j;
            } else {
                k += 1;
            }
        }
        p.entries.push(Entry { id: id.to_string(), checked, deleted, note: notes.last().cloned(), notes, head: h });
    }
    p
}

/// 从审阅文件同步来的处理说明的消息 id：同一份审阅文件（generated）里同一条批注固定一个，AI 改了说明就改这条
fn note_id(generated: &str, id: &str) -> String {
    const B32: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut h = fnv64(format!("{generated}\n{id}").as_bytes());
    let mut s = String::from("m_R");
    for _ in 0..13 {
        s.push(B32[(h % 32) as usize] as char);
        h /= 32;
    }
    s
}

/// 处理说明其实是生成审阅文件时就写进去的一行：意见和之前的讨论（线程里每一条）、修改建议的新文字、原文、标题、元素文字
fn from_human(c: &Map<String, Value>, note: &str) -> bool {
    let first = note.lines().next().unwrap_or("").trim();
    let an = c.get("anchor");
    let mut texts: Vec<&str> = c
        .get("thread")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| m.get("body").and_then(Value::as_str))
        .collect();
    texts.extend(
        [
            c.get("suggestion").and_then(|s| s.get("replace")).and_then(Value::as_str),
            an.and_then(|a| a.get("quote")).and_then(Value::as_str),
            an.and_then(|a| a.get("heading")).and_then(Value::as_str),
            an.and_then(|a| a.get("element")).and_then(|e| e.get("text")).and_then(Value::as_str),
        ]
        .into_iter()
        .flatten(),
    );
    texts.iter().flat_map(|t| t.lines()).any(|l| note_at(l).is_some_and(|at| l[at..].trim() == first))
}

/// 审阅文件 → 要对批注做的操作：勾上的标为已解决，处理说明写进线程（作者 AI）
fn plan_with(
    p: &Parsed,
    list: &[Value],
    now: &str,
    inline_ctx: Option<(&crate::paths::Paths, &Path)>,
) -> (Vec<Op>, usize, usize, Vec<(String, String)>) {
    let generated = p.generated.clone().unwrap_or_default();
    let mut ops = Vec::new();
    let mut note_records: Vec<(String, String)> = Vec::new();
    let (mut resolved, mut replied) = (0, 0);
    let by_id: HashMap<&str, &Map<String, Value>> =
        list.iter().filter_map(Value::as_object).map(|c| (s_of(c, "id"), c)).collect();
    for e in &p.entries {
        if e.deleted {
            continue;
        }
        let Some(c) = by_id.get(e.id.as_str()) else { continue };
        if let Some(note) = e.notes.iter().rev().find(|n| !from_human(c, n)) {
            let mid = note_id(&generated, &e.id);
            let thread = c.get("thread").and_then(Value::as_array);
            let by_mid = thread.and_then(|t| t.iter().find(|m| m.get("id").and_then(Value::as_str) == Some(mid.as_str())));
            if let Some(m) = by_mid {
                if m.get("body").and_then(Value::as_str) != Some(note.as_str()) {
                    ops.push(Op::Edit { id: e.id.clone(), mid, body: note.clone(), at: now.to_string() });
                    replied += 1;
                }
            } else if let Some((paths, doc)) = inline_ctx {
                // 原文模式 HTML 注释不写内部 m_R... 消息 ID：借助本地记录与 AI 作者正文去重并支持修改同一轮说明
                let rkey = format!("{generated}|{}", e.id);
                let prev = crate::inline::get_review_note_body(paths, doc, &rkey);
                let ai_msg = |body: &str| {
                    thread.and_then(|t| {
                        t.iter().rev().find(|m| {
                            m.get("author").and_then(|a| a.get("name")).and_then(Value::as_str) == Some(AI_NAME)
                                && m.get("body").and_then(Value::as_str) == Some(body)
                        })
                    })
                };
                if ai_msg(note).is_some() {
                    note_records.push((rkey, note.clone()));
                } else if let Some(old_m) = prev.as_deref().and_then(ai_msg) {
                    if let Some(old_mid) = old_m.get("id").and_then(Value::as_str) {
                        ops.push(Op::Edit { id: e.id.clone(), mid: old_mid.to_string(), body: note.clone(), at: now.to_string() });
                        note_records.push((rkey, note.clone()));
                        replied += 1;
                    }
                } else {
                    ops.push(Op::Reply {
                        id: e.id.clone(),
                        message: json!({ "id": mid, "author": { "name": AI_NAME, "kind": "agent" }, "at": now, "body": note }),
                    });
                    note_records.push((rkey, note.clone()));
                    replied += 1;
                }
            } else {
                ops.push(Op::Reply {
                    id: e.id.clone(),
                    message: json!({ "id": mid, "author": { "name": AI_NAME, "kind": "agent" }, "at": now, "body": note }),
                });
                replied += 1;
            }
        }
        if e.checked && s_of(c, "status") != "resolved" {
            let mut set = Map::new();
            set.insert("status".into(), json!("resolved"));
            set.insert("resolution".into(), json!({ "by": { "name": AI_NAME, "kind": "agent" }, "at": now }));
            ops.push(Op::Patch { id: e.id.clone(), set, at: now.to_string() });
            resolved += 1;
        }
    }
    (ops, resolved, replied, note_records)
}

/// 一次同步的结果
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Synced {
    /// 文档
    pub path: String,
    /// 审阅文件
    pub review: String,
    /// 标为已解决的条数
    pub resolved: usize,
    /// 写进线程（新增或修改）的处理说明条数
    pub replied: usize,
    /// 原文模式下此次同步是否修改了文档本身
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub updated_doc: bool,
}

/// 是这份文档的、这个版本能读写的审阅文件：postil-review 为 1，而且 file 写的就是这份文档
fn ours_for(p: &Parsed, doc: &Path) -> bool {
    p.ours && p.file.as_deref().is_some_and(|f| same_name(f, &doc_name(doc)))
}

/// 把审阅文件里 AI 的进度同步到批注（支持旁路与原文两种存储模式）。没有要做的就不加锁、不写
pub fn sync_with(paths: &crate::paths::Paths, doc: &Path, global_default: crate::inline::StorageMode) -> Result<Option<Synced>, String> {
    let Some(rp) = review_path(doc) else { return Ok(None) };
    let Some(text) = read_text(&rp)? else { return Ok(None) };
    let p = parse(&text);
    if !ours_for(&p, doc) {
        return Ok(None);
    }
    let resolved = crate::inline::resolve_storage(paths, doc, global_default);
    if resolved.mode == crate::inline::StorageMode::Inline {
        if !resolved.confirmed { return Ok(None); }
        match comments::load_with(paths, doc, global_default, false) {
            Ok(s) if !s.readonly => {
                if plan_with(&p, &s.comments, "", Some((paths, doc))).0.is_empty() {
                    return Ok(None);
                }
            }
            _ => return Ok(None),
        }
        let _lock = crate::inline::acquire_doc_lock(paths, doc)?;
        return sync_locked_inline(paths, doc, global_default);
    }
    // 先不加锁看一眼：没有要做的（绝大多数情况）就到此为止
    match comments::load_sidecar(doc) {
        Ok(s) if !s.readonly => {
            if plan_with(&p, &s.comments, "", None).0.is_empty() {
                return Ok(None);
            }
        }
        _ => return Ok(None),
    }
    let _lock = comments::lock(doc)?;
    sync_locked_sidecar(doc)
}

#[cfg(test)]
pub fn sync(doc: &Path) -> Result<Option<Synced>, String> {
    let paths = crate::paths::Paths::resolve();
    sync_with(&paths, doc, crate::inline::StorageMode::Sidecar)
}

/// 锁内（已持有 `.postil/.lock`）：旁路模式下同步审阅文件
pub(crate) fn sync_locked_sidecar(doc: &Path) -> Result<Option<Synced>, String> {
    let Some(rp) = review_path(doc) else { return Ok(None) };
    let Some(text) = read_text(&rp)? else { return Ok(None) };
    sync_parsed_sidecar(doc, &rp, &parse(&text))
}

/// 锁内：按已经读好的审阅文件同步到旁路批注
fn sync_parsed_sidecar(doc: &Path, rp: &Path, p: &Parsed) -> Result<Option<Synced>, String> {
    if !ours_for(p, doc) {
        return Ok(None);
    }
    let snap = comments::load_sidecar(doc)?;
    if snap.readonly {
        return Ok(None);
    }
    let (ops, resolved, replied, _) = plan_with(p, &snap.comments, &now_iso(), None);
    if ops.is_empty() {
        return Ok(None);
    }
    comments::apply_locked(doc, &ops)?;
    Ok(Some(Synced { path: crate::cli::path_string(doc), review: crate::cli::path_string(rp), resolved, replied, updated_doc: false }))
}

/// 锁内（已持有文档本地锁）：按已经读好的审阅文件同步到原文批注
pub(crate) fn sync_locked_inline(paths: &crate::paths::Paths, doc: &Path, global_default: crate::inline::StorageMode) -> Result<Option<Synced>, String> {
    let Some(rp) = review_path(doc) else { return Ok(None) };
    let Some(text) = read_text(&rp)? else { return Ok(None) };
    sync_parsed_inline(paths, doc, &rp, &parse(&text), global_default)
}

fn sync_parsed_inline(
    paths: &crate::paths::Paths,
    doc: &Path,
    rp: &Path,
    p: &Parsed,
    global_default: crate::inline::StorageMode,
) -> Result<Option<Synced>, String> {
    if !ours_for(p, doc) {
        return Ok(None);
    }
    let snap = crate::inline::load_from_disk_locked(paths, doc, global_default, false)?;
    if snap.readonly { return Ok(None); }
    let (ops, resolved, replied, records) = plan_with(p, &snap.comments, &now_iso(), Some((paths, doc)));
    if ops.is_empty() {
        return Ok(None);
    }
    if !snap.inline_confirmed {
        return Err("审阅文件仍有待同步的处理结果，请先确认允许原文批注写入，再更新审阅文件".into());
    }
    let res = crate::inline::apply_to_disk_locked(paths, doc, &ops, None, None)?;
    for (k, v) in records {
        crate::inline::set_review_note_body(paths, doc, &k, &v);
    }
    Ok(Some(Synced {
        path: crate::cli::path_string(doc),
        review: crate::cli::path_string(rp),
        resolved,
        replied,
        updated_doc: res.doc.is_some(),
    }))
}

fn set_box(line: &str, done: bool) -> String {
    match line.find('[') {
        Some(i) if line.len() > i + 2 => format!("{}[{}]{}", &line[..i], if done { 'x' } else { ' ' }, &line[i + 3..]),
        _ => line.to_string(),
    }
}

fn mark_deleted(line: &str) -> String {
    let Some(i) = line.find("**") else { return line.to_string() };
    format!("{}~~{}~~{DELETED}", set_box(&line[..i], true), line[i..].trim_end())
}

fn unmark_deleted(line: &str, done: bool) -> String {
    let Some(i) = line.find("~~**").or_else(|| line.find("**")) else { return line.to_string() };
    let mut body = line[i..].trim_end();
    body = body.strip_suffix(DELETED).unwrap_or(body).trim_end();
    body = body.strip_prefix("~~").unwrap_or(body);
    body = body.strip_suffix("~~").unwrap_or(body);
    format!("{}{body}", set_box(&line[..i], done))
}

/// 在 Postil 里（或经 MCP）解决、重新打开、删除、撤销删除批注之后：只改审阅文件里对应条目的首行。
/// 调用方已经持有 `.postil/.lock`。返回是否改了文件
pub(crate) fn mirror(doc: &Path, ch: &Changes) -> Result<bool, String> {
    let Some(rp) = review_path(doc) else { return Ok(false) };
    let raw = match crate::docs::read_retry(&rp) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("读取审阅文件失败：{e}")),
    };
    let (bom, body) = match raw.strip_prefix(b"\xEF\xBB\xBF") {
        Some(b) => (true, b),
        None => (false, raw.as_slice()),
    };
    let Ok(text) = std::str::from_utf8(body) else { return Ok(false) };
    if !ours_for(&parse(text), doc) {
        return Ok(false);
    }
    let has = |v: &[String], id: &str| v.iter().any(|x| x == id);
    let mut changed = false;
    let mut out = String::with_capacity(text.len() + 64);
    for seg in text.split_inclusive('\n') {
        let (line, eol) = match seg.strip_suffix("\r\n") {
            Some(l) => (l, "\r\n"),
            None => match seg.strip_suffix('\n') {
                Some(l) => (l, "\n"),
                None => (seg, ""),
            },
        };
        let mut new = line.to_string();
        if let Some((checked, id, deleted)) = entry_head(line) {
            if has(&ch.deleted, id) {
                if !deleted {
                    new = mark_deleted(line);
                }
            } else if let Some((_, done)) = ch.restored.iter().find(|(x, _)| x == id) {
                new = if deleted { unmark_deleted(line, *done) } else { set_box(line, *done) };
            } else if !deleted && has(&ch.resolved, id) && !checked {
                new = set_box(line, true);
            } else if !deleted && has(&ch.reopened, id) && checked {
                new = set_box(line, false);
            }
        }
        if new != line {
            changed = true;
        }
        out.push_str(&new);
        out.push_str(eol);
    }
    if !changed {
        return Ok(false);
    }
    // 写之前再核对一次：读完之后 AI 又改了就不覆盖（它的改动会触发下一次同步）
    if crate::docs::read_retry(&rp).ok().as_deref() != Some(raw.as_slice()) {
        if !ch.reopened.is_empty() { return Err("审阅文件在重新打开期间发生变化，请重试".into()); }
        return Ok(false);
    }
    let mut bytes = Vec::with_capacity(out.len() + 3);
    if bom {
        bytes.extend_from_slice(b"\xEF\xBB\xBF");
    }
    bytes.extend_from_slice(out.as_bytes());
    write_atomic(&rp, &bytes).map_err(|e| format!("写审阅文件失败：{e}"))?;
    Ok(true)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    /// written 已生成 · empty 没有待处理的批注 · foreign 同名文件不是这个版本能更新的审阅文件（没有覆盖）
    pub status: &'static str,
    pub path: String,
    pub count: usize,
    /// 生成前先把旧审阅文件里 AI 的进度同步了
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synced: Option<Synced>,
}

/// 生成审阅文件（F5.1 ②，支持旁路与原文两种存储模式）。已有 Postil 生成的审阅文件时先把里面 AI 的进度同步回批注，
/// 再按现在待处理的批注重写；同名文件不是这个版本能更新的审阅文件，force 为假时不覆盖
pub fn write_with_paths(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    locs: &HashMap<String, Loc>,
    force: bool,
) -> Result<Written, String> {
    write_core(paths, doc, global_default, locs, force, &mut |_| {})
}

#[cfg(test)]
pub fn write(doc: &Path, locs: &HashMap<String, Loc>, force: bool) -> Result<Written, String> {
    let paths = crate::paths::Paths::resolve();
    write_core(&paths, doc, crate::inline::StorageMode::Sidecar, locs, force, &mut |_| {})
}

/// before_replace：单测用来在“生成好、替换前”模拟别的编辑器写审阅文件
#[cfg(test)]
fn write_with(doc: &Path, locs: &HashMap<String, Loc>, force: bool, before_replace: &mut dyn FnMut(&Path)) -> Result<Written, String> {
    let paths = crate::paths::Paths::resolve();
    write_core(&paths, doc, crate::inline::StorageMode::Sidecar, locs, force, before_replace)
}

fn write_core(
    paths: &crate::paths::Paths,
    doc: &Path,
    global_default: crate::inline::StorageMode,
    locs: &HashMap<String, Loc>,
    force: bool,
    before_replace: &mut dyn FnMut(&Path),
) -> Result<Written, String> {
    if is_review_doc(doc) {
        return Err("这是审阅文件本身，不能再为它生成审阅文件".into());
    }
    let rp = review_path(doc).ok_or("无效的文件路径")?;
    let path = crate::cli::path_string(&rp);
    let resolved = crate::inline::resolve_storage(paths, doc, global_default);
    let is_inline = resolved.mode == crate::inline::StorageMode::Inline;
    let _inline_lock = if is_inline { Some(crate::inline::acquire_doc_lock(paths, doc)?) } else { None };
    let _sidecar_lock = if is_inline { None } else { Some(comments::lock(doc)?) };
    let mut synced: Option<Synced> = None;
    // 别的编辑器改审阅文件时不取锁：整份替换前再核对一次，变了就带着它的新内容再来一轮
    for _ in 0..3 {
        let before = read_raw(&rp)?;
        let mut old_gen = None;
        if let Some(raw) = &before {
            let p = parse(&decode(raw));
            if ours_for(&p, doc) {
                let s_res = if is_inline {
                    sync_parsed_inline(paths, doc, &rp, &p, global_default)?
                } else {
                    sync_parsed_sidecar(doc, &rp, &p)?
                };
                if let Some(s) = s_res {
                    synced = Some(match synced {
                        Some(a) => Synced {
                            resolved: a.resolved + s.resolved,
                            replied: a.replied + s.replied,
                            updated_doc: a.updated_doc || s.updated_doc,
                            ..s
                        },
                        None => s,
                    });
                }
                old_gen = p.generated.clone();
            } else if !force {
                return Ok(Written { status: "foreign", path, count: 0, synced });
            }
        }
        let snap = if is_inline {
            crate::inline::load_from_disk_locked(paths, doc, global_default, false)?
        } else {
            comments::load_sidecar(doc)?
        };
        if snap.readonly {
            return Err("批注文件是更新版本的 Postil 写的，这个版本不能据此生成审阅文件".into());
        }
        let g = group(build(doc, &snap.comments, locs));
        let count = g.len();
        if count == 0 {
            return Ok(Written { status: "empty", path, count, synced });
        }
        let text = render_review(&doc_name(doc), &new_generated(old_gen.as_deref()), &g);
        before_replace(&rp);
        if read_raw(&rp)? != before {
            continue;
        }
        write_atomic(&rp, text.as_bytes()).map_err(|e| format!("写审阅文件失败：{e}"))?;
        return Ok(Written { status: "written", path, count, synced });
    }
    Err("审阅文件在更新期间一直被其他程序修改，为免覆盖它的改动，这次没有更新。请稍后再试".into())
}

/// 这一轮的 generated：精确到毫秒，和旧文件相同（同一毫秒内重新生成）时等到下一毫秒。
/// 同步来的消息 id 由它决定，两轮不能相同，否则第二轮的处理说明会改掉第一轮的
fn new_generated(old: Option<&str>) -> String {
    loop {
        let g = now_iso_ms();
        if old != Some(g.as_str()) {
            return g;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}

/// 审阅文件的情况（菜单里显示“生成”还是“更新”、处理进度）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub path: String,
    pub fingerprint: Option<String>,
    pub exists: bool,
    /// 是这份文档的、Postil 生成的审阅文件
    pub ours: bool,
    pub generated: Option<String>,
    /// 条目数（不含已删除的）
    pub items: usize,
    /// 已勾上的条目
    pub done: usize,
}

pub fn info(doc: &Path) -> Result<Info, String> {
    let rp = review_path(doc).ok_or("无效的文件路径")?;
    let path = crate::cli::path_string(&rp);
    let Some(bytes) = read_raw(&rp)? else { return Ok(Info { path, fingerprint: None, exists: false, ours: false, generated: None, items: 0, done: 0 }) };
    let p = parse(&decode(&bytes));
    let live: Vec<&Entry> = p.entries.iter().filter(|e| !e.deleted).collect();
    Ok(Info {
        path,
        fingerprint: Some(crate::docs::hash_bytes(&bytes)),
        exists: true,
        ours: ours_for(&p, doc),
        generated: p.generated.clone(),
        items: live.len(),
        done: live.iter().filter(|e| e.checked).count(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-review-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[allow(clippy::too_many_arguments)]
    fn cmt(id: &str, kind: &str, prio: Option<&str>, scope: &str, quote: &str, line: u32, heading: &str, body: &str) -> Value {
        let at = "2026-11-20T10:30:00+08:00";
        json!({
            "id": id, "kind": kind, "priority": prio, "status": "open", "scope": scope,
            "anchor": if scope == "document" { Value::Null } else { json!({ "quote": quote, "prefix": "", "suffix": "", "line": line, "endLine": line, "heading": heading, "blockHash": null, "element": null }) },
            "suggestion": if kind == "suggestion" { json!({ "replace": "72 小时" }) } else { Value::Null },
            "resolution": null,
            "thread": [{ "id": format!("m_{id}"), "author": { "name": "林工", "kind": "human" }, "at": at, "body": body }],
            "createdAt": at, "updatedAt": at,
        })
    }

    const DOC: &str = "# 迁移方案\n\n## 3.2 切换步骤\n\n切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。\n\n工期约 3 天。\n\n## 5 风险\n\n回滚可以在 5 分钟内完成。\n";

    /// 一份文档和四条批注（必改、修改建议、提问、全文意见）
    fn setup(tag: &str) -> (PathBuf, PathBuf) {
        let d = tmp(tag);
        let doc = d.join("迁移方案.md");
        fs::write(&doc, DOC).unwrap();
        let list = [
            cmt("c_1", "comment", Some("must"), "range", "预计停机 30 分钟", 5, "3.2 切换步骤", "停机时间没有依据，补充一次演练的实测数据。"),
            cmt("c_2", "suggestion", None, "range", "约 3 天", 7, "3.2 切换步骤", ""),
            cmt("c_3", "question", Some("should"), "range", "回滚可以在 5 分钟内完成", 11, "5 风险", "这个时间的依据是什么？"),
            cmt("c_4", "comment", None, "document", "", 0, "", "整体篇幅压缩到现在的一半。"),
        ];
        comments::apply(&doc, &list.iter().map(|c| Op::Upsert { comment: c.clone() }).collect::<Vec<_>>()).unwrap();
        (d, doc)
    }

    #[test]
    fn paths() {
        assert_eq!(review_path(Path::new(r"C:\d\报告.md")).unwrap(), Path::new(r"C:\d\报告.review.md"));
        assert_eq!(review_path(Path::new(r"C:\d\a.MD")).unwrap(), Path::new(r"C:\d\a.review.md"));
        assert_eq!(review_path(Path::new(r"C:\d\图.mmd")).unwrap(), Path::new(r"C:\d\图.mmd.review.md"));
        assert_eq!(review_path(Path::new(r"C:\d\.md")).unwrap(), Path::new(r"C:\d\.md.review.md"));
        assert!(is_review_doc(Path::new(r"C:\d\报告.review.md")));
        assert!(!is_review_doc(Path::new(r"C:\d\报告.md")));
    }

    #[test]
    fn template_language() {
        let t = compile("A{if must}\n{each must}\n- {n}. {id}\n{/each}\n{/if}\nB {name}{if !mcp}无{else}有{/if} {count} {must} {不是变量}").unwrap();
        let g = Groups { must: vec![Item { id: "c_a".into(), ..Default::default() }, Item { id: "c_b".into(), ..Default::default() }], ..Default::default() };
        // 只有块标签的行整行去掉；{n} 连续编号；认不出的花括号原样输出
        assert_eq!(t.render(top_scope(Path::new(r"C:\d\a.md"), &g, false)), "A\n- 1. c_a\n- 2. c_b\nB a.md无 2 2 {不是变量}");
        assert_eq!(t.render(top_scope(Path::new(r"C:\d\a.md"), &g, true)), "A\n- 1. c_a\n- 2. c_b\nB a.md有 2 2 {不是变量}");
        // 默认模板在 mcp = true 时启用 MCP 工具说明，false 时不输出
        let d_off = compile(DEFAULT_TEMPLATE).unwrap().render(top_scope(Path::new(r"C:\d\a.md"), &g, false));
        let d_on = compile(DEFAULT_TEMPLATE).unwrap().render(top_scope(Path::new(r"C:\d\a.md"), &g, true));
        assert!(!d_off.contains("Postil MCP"), "{d_off}");
        assert!(d_on.contains("Postil MCP") && d_on.contains("reply_comment") && d_on.contains("resolve_comment"), "{d_on}");
        // 多行的值：后面几行接着当前行的缩进
        let mut out = String::from("x\n   原文：");
        push_value(&mut out, "第一行\n第二行");
        assert_eq!(out, "x\n   原文：第一行\n   第二行");
        // 错误：不成对、不认识的变量、批注变量写在 each 外面、没有的分组
        for (bad, msg) in [
            ("{if must}", "缺少结尾"),
            ("{/if}", "前面没有"),
            ("{else}", "前面没有"),
            ("{each must}{/if}", "前面没有"),
            ("{bogus}", "不认识"),
            ("{quote}", "只能写在"),
            ("{each items}{/each}", "没有这个分组"),
        ] {
            let e = compile(bad).unwrap_err();
            assert!(e.contains(msg), "{bad}: {e}");
        }
        compile(DEFAULT_TEMPLATE).unwrap();
    }

    #[test]
    fn prompt_groups_by_priority_and_kind() {
        let (d, doc) = setup("prompt");
        let s = prompt(&doc, &HashMap::new(), "").unwrap();
        assert_eq!(s.count, 4);
        let t = &s.text;
        assert!(t.starts_with(&format!("请根据下面的审阅意见修改文件 {}。", crate::cli::path_string(&doc))), "{t}");
        assert!(!t.contains("MCP"), "MCP 之前不提 MCP 工具：{t}");
        let must = t.find("【必改】").unwrap();
        let sug = t.find("【修改建议】").unwrap();
        let ask = t.find("【提问】").unwrap();
        let all = t.find("【全文意见】").unwrap();
        assert!(must < sug && sug < ask && ask < all, "{t}");
        assert!(!t.contains("【其他意见】"));
        assert!(t.contains("1. [c_1] 第 5 行（3.2 切换步骤）\n   原文：预计停机 30 分钟\n   意见：停机时间没有依据"), "{t}");
        assert!(t.contains("2. [c_2] 第 7 行（3.2 切换步骤）：把「约 3 天」改为「72 小时」"), "{t}");
        assert!(t.contains("3. [c_3]（建议） 第 11 行（5 风险）：这个时间的依据是什么？\n   原文：回滚可以在 5 分钟内完成"), "{t}");
        assert!(t.contains("- [c_4] 整体篇幅压缩到现在的一半。"), "{t}");
        assert!(!t.contains("\n\n\n") && !t.ends_with('\n'));
        // 页面给的位置优先（文档被改过、行号变了）；原文变了加注意
        let mut locs = HashMap::new();
        locs.insert("c_1".to_string(), Loc { line: Some(9), heading: Some("3.3 新标题".into()), quote: Some("预计停机 25 分钟".into()), changed: true, ..Default::default() });
        locs.insert("c_3".to_string(), Loc { lost: true, ..Default::default() });
        let t = prompt(&doc, &locs, "").unwrap().text;
        assert!(t.contains("1. [c_1] 第 9 行（3.3 新标题）\n   原文：预计停机 25 分钟"), "{t}");
        assert!(t.contains("注意：原文已变化，可能已经处理过；批注时的原文是「预计停机 30 分钟」"), "{t}");
        assert!(t.contains("[c_3]（建议） 第 11 行（5 风险）") && t.contains("注意：原文已经找不到了"), "{t}");
        // 自定义模板；有误时改用默认模板并说明
        let s = prompt(&doc, &HashMap::new(), "改 {name}：{each all}{id};{/each}").unwrap();
        assert_eq!(s.text, "改 迁移方案.md：c_1;c_2;c_3;c_4;");
        let s = prompt(&doc, &HashMap::new(), "{each all}").unwrap();
        assert!(s.template_error.is_some() && s.text.contains("【必改】"));
        // 已解决的不交给 AI；回复显示为讨论
        let mut set = Map::new();
        set.insert("status".into(), json!("resolved"));
        comments::apply(&doc, &[Op::Patch { id: "c_2".into(), set, at: "2026-11-20T11:00:00+08:00".into() }]).unwrap();
        comments::apply(&doc, &[Op::Reply { id: "c_1".into(), message: json!({ "id": "m_r", "author": { "name": "Codex", "kind": "agent" }, "at": "2026-11-20T11:00:00+08:00", "body": "需要哪次演练？" }) }]).unwrap();
        let s = prompt(&doc, &HashMap::new(), "").unwrap();
        assert_eq!(s.count, 3);
        assert!(!s.text.contains("c_2") && s.text.contains("   之前的讨论：\n   - Codex（AI）：需要哪次演练？"), "{}", s.text);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn fallback_finds_moved_quote() {
        let (d, doc) = setup("fallback");
        // 文档前面插了两行：原文挪到了第 7 行
        fs::write(&doc, format!("> 修订说明\n\n{DOC}")).unwrap();
        let t = prompt(&doc, &HashMap::new(), "{each all}{id}={line};{/each}").unwrap().text;
        assert_eq!(t, "c_1=7;c_2=9;c_3=13;c_4=;");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn review_file_roundtrip_and_sync() {
        let (d, doc) = setup("sync");
        let w = write(&doc, &HashMap::new(), false).unwrap();
        assert_eq!((w.status, w.count), ("written", 4));
        let rp = review_path(&doc).unwrap();
        let text = fs::read_to_string(&rp).unwrap();
        assert!(text.starts_with("---\npostil-review: 1\nfile: 迁移方案.md\ngenerated: "), "{text}");
        assert!(text.contains("# 审阅意见：迁移方案.md"));
        assert!(text.contains("## 必改\n\n- [ ] **c_1** · 第 5 行 · 3.2 切换步骤\n  > 预计停机 30 分钟\n\n  停机时间没有依据，补充一次演练的实测数据。\n"), "{text}");
        assert!(text.contains("## 修改建议\n\n- [ ] **c_2** · 第 7 行 · 3.2 切换步骤：把「约 3 天」改为「72 小时」\n"), "{text}");
        assert!(text.contains("## 提问\n\n- [ ] **c_3** · 第 11 行 · 5 风险 · 建议\n"), "{text}");
        assert!(text.contains("## 全文意见\n\n- [ ] **c_4** 整体篇幅压缩到现在的一半。\n"), "{text}");
        let p = parse(&text);
        assert!(p.ours && p.file.as_deref() == Some("迁移方案.md"));
        assert_eq!(p.entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["c_1", "c_2", "c_3", "c_4"]);
        assert!(p.entries.iter().all(|e| !e.checked && e.note.is_none()));
        assert!(sync(&doc).unwrap().is_none(), "没改过的审阅文件不用同步");

        // AI 处理：c_1 勾上并写处理说明（两行），c_3 只回答不勾，c_4 写在同一行
        let edited = text
            .replace("- [ ] **c_1**", "- [x] **c_1**")
            .replace("  停机时间没有依据，补充一次演练的实测数据。\n", "  停机时间没有依据，补充一次演练的实测数据。\n\n  处理说明：已在 3.2 节补充演练记录表，\n  实测 22 分钟。\n")
            .replace("- [ ] **c_3** · 第 11 行 · 5 风险 · 建议\n", "- [ ] **c_3** · 第 11 行 · 5 风险 · 建议\n  **处理说明**：依据是上月的演练记录。\n")
            .replace("- [ ] **c_4** 整体篇幅压缩到现在的一半。", "- [x] **c_4** 整体篇幅压缩到现在的一半。 处理说明：已删去背景里的重复段落");
        fs::write(&rp, &edited).unwrap();
        let s = sync(&doc).unwrap().expect("应同步");
        assert_eq!((s.resolved, s.replied), (2, 3));
        let snap = comments::load(&doc).unwrap();
        let get = |id: &str| snap.comments.iter().find(|c| c["id"] == json!(id)).unwrap().clone();
        let c1 = get("c_1");
        assert_eq!(c1["status"], json!("resolved"));
        assert_eq!(c1["resolution"]["by"], json!({ "name": "AI", "kind": "agent" }));
        let last = c1["thread"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(last["body"], json!("已在 3.2 节补充演练记录表，\n实测 22 分钟。"));
        assert_eq!(last["author"], json!({ "name": "AI", "kind": "agent" }));
        assert_eq!(get("c_3")["status"], json!("open"));
        assert_eq!(get("c_3")["thread"][1]["body"], json!("依据是上月的演练记录。"));
        assert_eq!(get("c_4")["thread"][1]["body"], json!("已删去背景里的重复段落"));
        // 再同步一次：没有变化
        assert!(sync(&doc).unwrap().is_none());
        // AI 改了处理说明：改那条消息，不新增
        fs::write(&rp, edited.replace("依据是上月的演练记录。", "依据是 11 月 8 日的演练记录。")).unwrap();
        let s = sync(&doc).unwrap().unwrap();
        assert_eq!((s.resolved, s.replied), (0, 1));
        let c3 = comments::load(&doc).unwrap().comments.into_iter().find(|c| c["id"] == json!("c_3")).unwrap();
        assert_eq!(c3["thread"].as_array().unwrap().len(), 2);
        assert_eq!(c3["thread"][1]["body"], json!("依据是 11 月 8 日的演练记录。"));
        assert!(c3["thread"][1]["editedAt"].is_string());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn notes_parsing_edge_cases() {
        let text = "---\npostil-review: 1\nfile: a.md\ngenerated: 2026-11-20T10:40:00+08:00\n---\n\n请在下面写一行 `处理说明：…`。\n\n## 必改\n\n\
- [ ] **c_1** · 第 3 行\r\n  > 原文\r\n\r\n  意见\r\n  处理说明：…\r\n\
- [X] **c_2** · 第 5 行\n  - 处理说明: 改好了\n\n## 全文意见\n\n- [x] ~~**c_3** 旧的~~（已删除，不用处理）\n  处理说明：不该同步\n  - [ ] **c_9** 缩进的不是条目\n";
        let p = parse(text);
        assert_eq!(p.generated.as_deref(), Some("2026-11-20T10:40:00+08:00"));
        let e: Vec<(&str, bool, bool, Option<&str>)> = p.entries.iter().map(|e| (e.id.as_str(), e.checked, e.deleted, e.note.as_deref())).collect();
        assert_eq!(e, [("c_1", false, false, None), ("c_2", true, false, Some("改好了")), ("c_3", true, true, Some("不该同步"))]);
        // 人写的意见里本来就有“处理说明：”：不当成 AI 的说明
        let mut c = cmt("c_1", "comment", None, "range", "原文", 3, "", "处理说明：要写清楚");
        let p = parse("---\npostil-review: 1\n---\n- [ ] **c_1**\n  处理说明：要写清楚\n");
        assert!(plan_with(&p, &[c.clone()], "t", None).0.is_empty());
        c["thread"][0]["body"] = json!("别的");
        assert_eq!(plan_with(&p, &[c], "t", None).0.len(), 1);
        // 不是 Postil 生成的文件
        assert!(!parse("# 随便写的\n- [x] **c_1** x\n").ours);
    }

    #[test]
    fn mirror_follows_status_changes() {
        let (d, doc) = setup("mirror");
        write(&doc, &HashMap::new(), false).unwrap();
        let rp = review_path(&doc).unwrap();
        // AI 在文件末尾加了总结（不该被动），换成 CRLF
        let t = fs::read_to_string(&rp).unwrap().replace('\n', "\r\n") + "AI 的总结\r\n";
        fs::write(&rp, &t).unwrap();
        let patch = |id: &str, st: &str| {
            let mut set = Map::new();
            set.insert("status".into(), json!(st));
            comments::apply(&doc, &[Op::Patch { id: id.into(), set, at: "2026-11-20T11:00:00+08:00".into() }]).unwrap();
        };
        // 在 Postil 里解决 → 勾上；重新打开 → 取消勾选
        patch("c_1", "resolved");
        let t1 = fs::read_to_string(&rp).unwrap();
        assert!(t1.contains("- [x] **c_1** · 第 5 行 · 3.2 切换步骤\r\n"), "{t1}");
        assert_eq!(t1.replace("- [x] **c_1**", "- [ ] **c_1**"), t, "只改这一行，其他内容和换行符原样保留");
        patch("c_1", "open");
        assert_eq!(fs::read_to_string(&rp).unwrap(), t);
        // 删除 → 标记已删除；同步时跳过；撤销删除 → 恢复原样
        let s = comments::apply(&doc, &[Op::Delete { id: "c_2".into(), if_status: None }]).unwrap();
        let t2 = fs::read_to_string(&rp).unwrap();
        assert!(t2.contains("- [x] ~~**c_2** · 第 7 行 · 3.2 切换步骤：把「约 3 天」改为「72 小时」~~（已删除，不用处理）\r\n"), "{t2}");
        assert!(parse(&t2).entries.iter().any(|e| e.id == "c_2" && e.deleted));
        assert!(sync(&doc).unwrap().is_none());
        comments::apply(&doc, &[Op::Upsert { comment: s.deleted[0].clone() }]).unwrap();
        assert_eq!(fs::read_to_string(&rp).unwrap(), t);
        // 全部删除（批注文件也删了）：都标记
        comments::apply(&doc, &["c_1", "c_2", "c_3", "c_4"].map(|id| Op::Delete { id: id.into(), if_status: None })).unwrap();
        assert_eq!(parse(&fs::read_to_string(&rp).unwrap()).entries.iter().filter(|e| e.deleted).count(), 4);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn write_refuses_foreign_and_syncs_before_rewrite() {
        let (d, doc) = setup("rewrite");
        let rp = review_path(&doc).unwrap();
        fs::write(&rp, "# 我自己的笔记\n").unwrap();
        let w = write(&doc, &HashMap::new(), false).unwrap();
        assert_eq!(w.status, "foreign");
        assert_eq!(fs::read_to_string(&rp).unwrap(), "# 我自己的笔记\n");
        assert_eq!(write(&doc, &HashMap::new(), true).unwrap().status, "written");
        // AI 勾了 c_1 但 Postil 还没同步：重新生成前先同步，新文件里不再有 c_1
        let t = fs::read_to_string(&rp).unwrap().replace("- [ ] **c_1**", "- [x] **c_1**");
        fs::write(&rp, t).unwrap();
        let w = write(&doc, &HashMap::new(), false).unwrap();
        assert_eq!(w.synced.as_ref().map(|s| s.resolved), Some(1));
        assert_eq!(w.count, 3);
        assert!(!fs::read_to_string(&rp).unwrap().contains("c_1"));
        // 全部解决后：没有要交给 AI 的
        comments::apply(&doc, &["c_2", "c_3", "c_4"].map(|id| {
            let mut set = Map::new();
            set.insert("status".into(), json!("resolved"));
            Op::Patch { id: id.into(), set, at: "2026-11-20T12:00:00+08:00".into() }
        }))
        .unwrap();
        assert_eq!(write(&doc, &HashMap::new(), false).unwrap().status, "empty");
        let i = info(&doc).unwrap();
        assert!(i.exists && i.ours && i.items == 3 && i.done == 3, "{i:?}");
        assert!(write(&rp, &HashMap::new(), false).is_err(), "审阅文件本身不再生成审阅文件");
        let _ = fs::remove_dir_all(&d);
    }

    fn thread_of(doc: &Path, id: &str) -> Vec<Value> {
        let c = comments::load(doc).unwrap().comments.into_iter().find(|c| c["id"] == json!(id)).unwrap();
        c["thread"].as_array().unwrap().clone()
    }

    fn status_of(doc: &Path, id: &str) -> Value {
        comments::load(doc).unwrap().comments.into_iter().find(|c| c["id"] == json!(id)).unwrap()["status"].clone()
    }

    fn set_status(doc: &Path, id: &str, st: &str, at: &str) -> Result<comments::Snapshot, String> {
        let mut set = Map::new();
        set.insert("status".into(), json!(st));
        if st == "open" {
            set.insert("resolution".into(), Value::Null);
        }
        comments::apply(doc, &[Op::Patch { id: id.into(), set, at: at.into() }])
    }

    #[test]
    fn write_keeps_progress_saved_during_rewrite() {
        let (d, doc) = setup("race");
        write(&doc, &HashMap::new(), false).unwrap();
        let rp = review_path(&doc).unwrap();
        // 生成好、替换前，别的编辑器（不取锁）勾上 c_1 并写了处理说明：带着它再来一轮，不覆盖
        let mut n = 0;
        let w = write_with(&doc, &HashMap::new(), false, &mut |rp| {
            n += 1;
            if n == 1 {
                let t = fs::read_to_string(rp)
                    .unwrap()
                    .replace("- [ ] **c_1**", "- [x] **c_1**")
                    .replace("  停机时间没有依据，补充一次演练的实测数据。\n", "  停机时间没有依据，补充一次演练的实测数据。\n  处理说明：实测 22 分钟\n");
                fs::write(rp, t).unwrap();
            }
        })
        .unwrap();
        assert_eq!((w.status, w.count, n), ("written", 3, 2));
        assert_eq!(w.synced.as_ref().map(|s| (s.resolved, s.replied)), Some((1, 1)));
        assert_eq!(status_of(&doc, "c_1"), json!("resolved"));
        assert_eq!(thread_of(&doc, "c_1").last().unwrap()["body"], json!("实测 22 分钟"));
        assert!(!fs::read_to_string(&rp).unwrap().contains("c_1"));
        // 一直有人在改：报错，磁盘上是它最后写的
        let mut k = 0;
        let e = write_with(&doc, &HashMap::new(), false, &mut |rp| {
            k += 1;
            fs::write(rp, fs::read_to_string(rp).unwrap() + &format!("\n备注 {k}\n")).unwrap();
        })
        .unwrap_err();
        assert!(e.contains("一直被其他程序修改"), "{e}");
        assert!(fs::read_to_string(&rp).unwrap().ends_with("\n备注 3\n"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn history_is_not_a_new_note() {
        let (d, doc) = setup("history");
        // 人的回复里写着“处理说明：等确认”；修改建议的新文字本身就是“处理说明：待复核”
        let msg = json!({ "id": "m_h", "author": { "name": "王工", "kind": "human" }, "at": "2026-11-20T11:00:00+08:00", "body": "处理说明：等确认" });
        comments::apply(&doc, &[Op::Reply { id: "c_1".into(), message: msg }]).unwrap();
        let mut c2 = comments::load(&doc).unwrap().comments.into_iter().find(|c| c["id"] == json!("c_2")).unwrap();
        c2["suggestion"]["replace"] = json!("处理说明：待复核");
        c2["updatedAt"] = json!("2026-11-20T11:00:00+08:00");
        comments::apply(&doc, &[Op::Upsert { comment: c2 }]).unwrap();
        write(&doc, &HashMap::new(), false).unwrap();
        let rp = review_path(&doc).unwrap();
        let text = fs::read_to_string(&rp).unwrap();
        assert!(text.contains("\n  之前的讨论：\n  - 王工：处理说明：等确认\n") && text.contains("改为「处理说明：待复核」"), "{text}");
        // 原样读回：没有要同步的
        assert!(sync(&doc).unwrap().is_none());
        // AI 在“之前的讨论”上方写了真正的说明；c_2 首行末尾也写了一句
        let edited = text
            .replace("\n  之前的讨论：\n  - 王工", "\n  处理说明：已经实测 22 分钟\n\n  之前的讨论：\n  - 王工")
            .replace("改为「处理说明：待复核」", "改为「处理说明：待复核」 处理说明：已改");
        fs::write(&rp, edited).unwrap();
        let s = sync(&doc).unwrap().unwrap();
        assert_eq!((s.resolved, s.replied), (0, 2));
        let t1 = thread_of(&doc, "c_1");
        assert_eq!(t1.len(), 3);
        assert_eq!(t1[2]["body"], json!("已经实测 22 分钟"));
        assert_eq!(thread_of(&doc, "c_2").last().unwrap()["body"], json!("已改"));
        // 引用行里的“处理说明：”是原文，不是说明
        let p = parse("---\npostil-review: 1\nfile: a.md\n---\n- [ ] **c_1**\n  > 处理说明：原文里的\n");
        assert_eq!(p.entries[0].note, None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn reopen_needs_writable_review_file() {
        let (d, doc) = setup("readonly");
        write(&doc, &HashMap::new(), false).unwrap();
        let rp = review_path(&doc).unwrap();
        // AI 勾上 c_1，同步成已解决
        fs::write(&rp, fs::read_to_string(&rp).unwrap().replace("- [ ] **c_1**", "- [x] **c_1**")).unwrap();
        assert_eq!(sync(&doc).unwrap().unwrap().resolved, 1);
        let ro = |on: bool| {
            let mut perm = fs::metadata(&rp).unwrap().permissions();
            perm.set_readonly(on);
            fs::set_permissions(&rp, perm).unwrap();
        };
        ro(true);
        let before = fs::read(&rp).unwrap();
        // 审阅文件写不进去：重新打开整次失败，批注和审阅文件都不动，同步也不会改
        let e = set_status(&doc, "c_1", "open", "2026-11-20T12:00:00+08:00").unwrap_err();
        assert!(e.contains("没有重新打开"), "{e}");
        assert_eq!(status_of(&doc, "c_1"), json!("resolved"));
        assert_eq!(fs::read(&rp).unwrap(), before);
        assert!(sync(&doc).unwrap().is_none());
        // 解决别的批注：写回失败只记日志，批注照常解决
        set_status(&doc, "c_3", "resolved", "2026-11-20T12:00:00+08:00").unwrap();
        assert_eq!(status_of(&doc, "c_3"), json!("resolved"));
        // 恢复可写：重新打开成功，审阅文件取消勾选，再同步也不会改回
        ro(false);
        set_status(&doc, "c_1", "open", "2026-11-20T12:01:00+08:00").unwrap();
        assert_eq!(status_of(&doc, "c_1"), json!("open"));
        assert!(fs::read_to_string(&rp).unwrap().contains("- [ ] **c_1**"));
        assert!(sync(&doc).unwrap().is_none());
        assert_eq!(status_of(&doc, "c_1"), json!("open"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn write_keeps_same_named_drafts() {
        let (d, doc) = setup("drafts");
        let rp = review_path(&doc).unwrap();
        let draft = d.join("迁移方案.review.md.tmp");
        let side_draft = d.join(".postil").join("迁移方案.md.comments.json.tmp");
        fs::write(&draft, "我的草稿").unwrap();
        fs::write(&side_draft, "另一份草稿").unwrap();
        write(&doc, &HashMap::new(), false).unwrap();
        assert!(!fs::read_to_string(&rp).unwrap().contains("我的草稿"));
        // 在 Postil 里解决：写批注文件、写回勾选
        set_status(&doc, "c_1", "resolved", "2026-11-20T11:00:00+08:00").unwrap();
        assert!(fs::read_to_string(&rp).unwrap().contains("- [x] **c_1**"));
        assert_eq!(fs::read_to_string(&draft).unwrap(), "我的草稿");
        assert_eq!(fs::read_to_string(&side_draft).unwrap(), "另一份草稿");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn only_v1_files_of_this_doc_are_ours() {
        let (d, doc) = setup("foreign-head");
        let rp = review_path(&doc).unwrap();
        for head in ["postil-review: 2\nfile: 迁移方案.md", "postil-review: false", "postil-review: 1", "postil-review: 1\nfile: 别的.md"] {
            let t = format!("---\n{head}\ngenerated: 2026-11-20T10:40:00+08:00\n---\n\n- [ ] **c_1** · 第 5 行\n  处理说明：不该同步\n");
            fs::write(&rp, &t).unwrap();
            assert_eq!(write(&doc, &HashMap::new(), false).unwrap().status, "foreign", "{head}");
            assert!(sync(&doc).unwrap().is_none(), "{head}");
            // 不写回
            set_status(&doc, "c_1", "resolved", "2026-11-20T11:00:00+08:00").unwrap();
            set_status(&doc, "c_1", "open", "2026-11-20T11:01:00+08:00").unwrap();
            assert_eq!(fs::read_to_string(&rp).unwrap(), t, "{head}");
            assert!(!info(&doc).unwrap().ours, "{head}");
        }
        assert_eq!(thread_of(&doc, "c_1").len(), 1);
        // 有效的 v1：可以更新
        fs::write(&rp, "---\npostil-review: 1\nfile: 迁移方案.md\ngenerated: 2026-11-20T10:40:00+08:00\n---\n").unwrap();
        assert_eq!(write(&doc, &HashMap::new(), false).unwrap().status, "written");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn quick_rewrite_keeps_both_rounds() {
        let (d, doc) = setup("rounds");
        let rp = review_path(&doc).unwrap();
        write(&doc, &HashMap::new(), false).unwrap();
        let note = |n: &str| {
            let t = fs::read_to_string(&rp).unwrap();
            assert!(t.contains("  这个时间的依据是什么？\n"), "{t}");
            fs::write(&rp, t.replace("  这个时间的依据是什么？\n", &format!("  这个时间的依据是什么？\n  处理说明：{n}\n"))).unwrap();
        };
        note("第一轮核对");
        let g1 = parse(&fs::read_to_string(&rp).unwrap()).generated.unwrap();
        write(&doc, &HashMap::new(), false).unwrap();
        let g2 = parse(&fs::read_to_string(&rp).unwrap()).generated.unwrap();
        assert_ne!(g1, g2);
        assert!(comments::parse_time(&g2).is_some() && g2.contains('.'), "{g2}");
        note("第二轮补充");
        sync(&doc).unwrap().unwrap();
        let bodies: Vec<Value> = thread_of(&doc, "c_3").iter().skip(1).map(|m| m["body"].clone()).collect();
        assert_eq!(bodies, [json!("第一轮核对"), json!("第二轮补充")]);
        // 同一份文件里改说明：改那一条，不新增
        fs::write(&rp, fs::read_to_string(&rp).unwrap().replace("第二轮补充", "第二轮补充（改）")).unwrap();
        sync(&doc).unwrap().unwrap();
        let th = thread_of(&doc, "c_3");
        assert_eq!(th.len(), 3);
        assert_eq!(th[2]["body"], json!("第二轮补充（改）"));
        assert!(th[2]["editedAt"].is_string());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn blank_replacements_are_not_deletions() {
        let base = Item { id: "c_9".into(), kind: "suggestion", line: Some(1), quote: "-".into(), ..Default::default() };
        let it = |r: &str| Item { replace: Some(r.into()), ..base.clone() };
        assert!(review_item(&it(""), false).starts_with("- [ ] **c_9** · 第 1 行：删除「-」\n"));
        assert!(!review_item(&it(""), false).contains("注意"));
        let s = review_item(&it(" "), false);
        assert!(s.starts_with("- [ ] **c_9** · 第 1 行：把「-」改为「 」\n") && s.contains("注意：新文字是 1 个空格，请原样替换，不是删除"), "{s}");
        let s = review_item(&it("\n"), false);
        assert!(s.contains("：修改建议") && !s.contains("删除这段文字") && s.contains("注意：新文字是 1 个换行"), "{s}");
        // 提示词：同样的说法
        let g = Groups { suggestions: vec![it(" ")], ..Default::default() };
        let t = compile(DEFAULT_TEMPLATE).unwrap().render(top_scope(Path::new(r"C:\d\a.md"), &g, false));
        assert!(t.contains("1. [c_9] 第 1 行：把「-」改为「 」") && t.contains("注意：新文字是 1 个空格"), "{t}");
        let g = Groups { suggestions: vec![it("")], ..Default::default() };
        let t = compile(DEFAULT_TEMPLATE).unwrap().render(top_scope(Path::new(r"C:\d\a.md"), &g, false));
        assert!(t.contains("1. [c_9] 第 1 行：删除「-」") && !t.contains("注意"), "{t}");
    }

    #[test]
    fn block_fallback_says_quote_is_old() {
        let (d, doc) = setup("stale");
        // 页面只找到第 1 行的标题（原句删了）：changed，没给现在的原文
        let mut locs = HashMap::new();
        locs.insert("c_1".to_string(), Loc { line: Some(1), end_line: Some(1), heading: Some("迁移方案".into()), changed: true, ..Default::default() });
        let t = prompt(&doc, &locs, "").unwrap().text;
        assert!(t.contains("1. [c_1] 第 1 行（迁移方案）\n   原文：预计停机 30 分钟"), "{t}");
        assert!(t.contains("注意：原文已变化，现在只能定位到所在的段落或标题；上面引用的是批注时的原文"), "{t}");
        write(&doc, &locs, false).unwrap();
        let r = fs::read_to_string(review_path(&doc).unwrap()).unwrap();
        assert!(r.contains("- [ ] **c_1** · 第 1 行 · 迁移方案\n") && r.contains("  注意：原文已变化，现在只能定位到所在的段落或标题"), "{r}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn cli_fallback_heading_and_lost() {
        let (d, doc) = setup("cli-move");
        // c_1 那句挪到“## 4 新章节”下；c_3 的原文删掉了，文档只剩 5 行
        fs::write(&doc, "# 迁移方案\n\n## 4 新章节\n\n切换窗口安排在周六凌晨，预计停机 30 分钟，期间只读服务可用。\n").unwrap();
        let t = prompt(&doc, &HashMap::new(), "{each all}{id}|{where}|{note};{/each}").unwrap().text;
        assert!(t.contains("c_1|第 5 行（4 新章节）|;"), "{t}");
        assert!(t.contains("c_3|第 11 行（5 风险）|原文已经找不到了（可能已被改写或删除），行号和标题是批注时的位置;"), "{t}");
        // 挪到第一个标题之前：没有标题，不沿用批注时的
        fs::write(&doc, "工期约 3 天。\n\n# 迁移方案\n").unwrap();
        let t = prompt(&doc, &HashMap::new(), "{each all}{id}|{where};{/each}").unwrap().text;
        assert!(t.contains("c_2|第 1 行;"), "{t}");
        // 标题：跳过代码块里的 #，去掉可选的闭合 #，`C#` 里的 # 保留；CRLF 也认
        let src = "# A\n```\n# 不是标题\n```\n## C# ##\n正文\n### 末尾 #\r\n";
        assert_eq!(heading_at(src, 3).as_deref(), Some("A"));
        assert_eq!(heading_at(src, 6).as_deref(), Some("C#"));
        assert_eq!(heading_at(src, 7).as_deref(), Some("末尾"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn ids_with_spaces_sync() {
        let d = tmp("space-id");
        let doc = d.join("报告.md");
        fs::write(&doc, "# 报告\n\n这里有个问题。\n").unwrap();
        comments::apply(&doc, &[Op::Upsert { comment: cmt("issue 42", "comment", None, "range", "这里有个问题", 3, "报告", "补充原因") }]).unwrap();
        write(&doc, &HashMap::new(), false).unwrap();
        let rp = review_path(&doc).unwrap();
        let t = fs::read_to_string(&rp).unwrap();
        assert!(t.contains("- [ ] **issue 42** · 第 3 行"), "{t}");
        fs::write(&rp, t.replace("- [ ] **issue 42**", "- [x] **issue 42**").replace("  补充原因\n", "  补充原因\n  处理说明：已补充\n")).unwrap();
        let s = sync(&doc).unwrap().unwrap();
        assert_eq!((s.resolved, s.replied), (1, 1));
        assert_eq!(prompt(&doc, &HashMap::new(), "").unwrap().count, 0);
        // 在 Postil 里重新打开、删除：写回这一行
        set_status(&doc, "issue 42", "open", "2026-11-20T12:00:00+08:00").unwrap();
        assert!(fs::read_to_string(&rp).unwrap().contains("- [ ] **issue 42**"));
        comments::apply(&doc, &[Op::Delete { id: "issue 42".into(), if_status: None }]).unwrap();
        assert!(fs::read_to_string(&rp).unwrap().contains("- [x] ~~**issue 42**"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn find_near_is_linear_and_same_as_before() {
        // 旧实现：每处匹配都从头数行
        fn naive(text: &str, needle: &str, near: Option<u32>) -> Option<(u32, u32)> {
            let near = near.unwrap_or(1) as i64;
            let mut best: Option<(i64, u32, u32)> = None;
            let mut from = 0;
            while let Some(i) = text[from..].find(needle) {
                let at = from + i;
                let a = text[..at].matches('\n').count() as u32 + 1;
                let b = a + needle.matches('\n').count() as u32;
                let d = (a as i64 - near).abs();
                if best.is_none_or(|(bd, _, _)| d < bd) {
                    best = Some((d, a, b));
                }
                from = at + needle.len();
                if from >= text.len() {
                    break;
                }
            }
            best.map(|(_, a, b)| (a, b))
        }
        let small: String = (0..2_000).map(|i| if i % 3 == 0 { format!("{i:05} 无关\n") } else { format!("{i:05} | pending |\n") }).collect();
        for near in [None, Some(1), Some(2), Some(3), Some(999), Some(1_000), Some(1_999), Some(2_000), Some(9_999)] {
            assert_eq!(find_near(&small, "pending", near), naive(&small, "pending", near), "{near:?}");
        }
        assert_eq!(find_near(&small, "pending |\n00003", Some(1)), naive(&small, "pending |\n00003", Some(1)));
        assert_eq!(find_near(&small, "不存在", Some(3)), None);
        // 16,000 行、每行都有 pending：12 次定位远低于 1 秒（旧实现单次就要零点几秒）
        let big: String = (0..16_000).map(|i| format!("{i:05} | pending | 任务说明文字，补充一些长度\n")).collect();
        let t0 = std::time::Instant::now();
        for k in 0..12 {
            assert_eq!(find_near(&big, "pending", Some(15_000 + k)), Some((15_000 + k, 15_000 + k)));
        }
        assert!(t0.elapsed() < std::time::Duration::from_secs(1), "{:?}", t0.elapsed());
    }

    #[test]
    fn long_suggestions_use_blocks() {
        let it = Item {
            id: "c_9".into(),
            kind: "suggestion",
            line: Some(3),
            end_line: Some(4),
            quote: "第一行\n第二行".into(),
            replace: Some("新的\n```\n内容".into()),
            body: "更清楚".into(),
            ..Default::default()
        };
        let s = review_item(&it, false);
        assert_eq!(s, "- [ ] **c_9** · 第 3–4 行：修改建议\n  > 第一行\n  > 第二行\n\n  改为：\n\n  ````text\n  新的\n  ```\n  内容\n  ````\n\n  理由：更清楚\n");
        let del = Item { replace: Some(String::new()), quote: "多余".into(), line: Some(2), end_line: None, ..it };
        assert!(review_item(&del, false).starts_with("- [ ] **c_9** · 第 2 行：删除「多余」\n"));
        assert_eq!(yaml_str("a: b.md"), "\"a: b.md\"");
        assert_eq!(parse("---\npostil-review: 1\nfile: \"a: b.md\"\n---\n").file.as_deref(), Some("a: b.md"));
    }

    #[test]
    fn inline_mode_prompt_write_and_review_sync_roundtrip() {
        let d = tmp("inline-review");
        let data = d.join("data");
        fs::create_dir_all(&data).unwrap();
        let paths = crate::paths::Paths { data_dir: data, portable: false };
        let doc = d.join("设计.md");
        fs::write(
            &doc,
            "# 设计\n\n<!-- @postil id=c_in1 kind=comment priority=must status=open\nquote: 预计耗时 30 分钟\n[林工 2026-11-20 10:00] 请给出依据\n-->\n本阶段预计耗时 30 分钟。\n",
        )
        .unwrap();

        // 1. prompt_with 能读到原文批注，且 fallback 跳过注释里的 quote:，精确找到第 7 行正文
        let p = prompt_with(&paths, &doc, crate::inline::StorageMode::Sidecar, &HashMap::new(), "").unwrap();
        assert_eq!(p.count, 1);
        assert!(p.text.contains("[c_in1] 第 7 行（设计）"), "{}", p.text);
        assert!(p.text.contains("请给出依据"), "{}", p.text);

        // 2. 生成 .review.md（不产生 .postil/ 目录）
        let w = write_with_paths(&paths, &doc, crate::inline::StorageMode::Sidecar, &HashMap::new(), false).unwrap();
        assert_eq!(w.status, "written");
        assert_eq!(w.count, 1);
        assert!(!comments::sidecar_dir(&doc).exists(), "原文模式生成审阅文件不得创建 .postil/");

        // 3. 模拟 AI 勾选 [x] 并写下处理说明 → sync_with 更新 .md 里的 HTML 注释
        let rp = review_path(&doc).unwrap();
        let rev = fs::read_to_string(&rp).unwrap();
        let edited = rev
            .replace("- [ ] **c_in1**", "- [x] **c_in1**")
            .replace("  请给出依据\n", "  请给出依据\n  处理说明：已补充演练实测 22 分钟。\n");
        fs::write(&rp, &edited).unwrap();
        assert!(sync_with(&paths, &doc, crate::inline::StorageMode::Sidecar).unwrap().is_none());
        crate::inline::set_file_pref(&paths, &doc, None, Some(true)).unwrap();
        let s = sync_with(&paths, &doc, crate::inline::StorageMode::Sidecar).unwrap().unwrap();
        assert_eq!((s.resolved, s.replied, s.updated_doc), (1, 1, true));
        let md_after = fs::read_to_string(&doc).unwrap();
        assert!(md_after.contains("status=resolved"), "{md_after}");
        assert!(md_after.contains("已补充演练实测 22 分钟。"), "{md_after}");

        // 4. 再次同步幂等无变化
        assert!(sync_with(&paths, &doc, crate::inline::StorageMode::Sidecar).unwrap().is_none());

        // 5. AI 修改处理说明：原地编辑那条回复，不重复新增
        fs::write(&rp, edited.replace("实测 22 分钟。", "实测 20 分钟。")).unwrap();
        let s2 = sync_with(&paths, &doc, crate::inline::StorageMode::Sidecar).unwrap().unwrap();
        assert_eq!((s2.resolved, s2.replied, s2.updated_doc), (0, 1, true));
        let parsed = crate::inline::parse(&fs::read_to_string(&doc).unwrap());
        assert_eq!(parsed[0].comment["thread"].as_array().unwrap().len(), 2);
        assert_eq!(parsed[0].comment["thread"][1]["body"], "已补充演练实测 20 分钟。");
        assert!(!comments::sidecar_dir(&doc).exists());

        let _ = fs::remove_dir_all(&d);
    }
}
