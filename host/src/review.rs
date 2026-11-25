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
use crate::util::{fnv64, now_iso, path_key, write_atomic};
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

fn read_text(p: &Path) -> Result<Option<String>, String> {
    match crate::docs::read_retry(p) {
        Ok(b) => {
            let b = b.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&b);
            Ok(Some(String::from_utf8_lossy(b).into_owned()))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取审阅文件失败：{e}")),
    }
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
fn target_of(c: &Map<String, Value>) -> Option<String> {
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
            "mermaid-edge" => return Some("图表连线".into()),
            _ => {}
        }
    }
    (s_of(c, "scope") == "block").then(|| "整块".to_string())
}

/// 没有页面给的位置时：按锚点在源码里找。原文找得到就用找到的行（离原行号最近的一处），找不到用记下的行号
fn fallback(text: &str, c: &Map<String, Value>) -> Loc {
    let an = c.get("anchor").and_then(Value::as_object);
    let num = |k: &str| an.and_then(|a| a.get(k)).and_then(Value::as_u64).map(|x| x as u32);
    let mut loc = Loc { line: num("line"), end_line: num("endLine"), ..Default::default() };
    let quote = an.and_then(|a| opt_s(a.get("quote")));
    let elem = an.and_then(|a| a.get("element")).and_then(Value::as_object);
    if s_of(c, "scope") == "range" {
        if let Some(q) = quote {
            let text = text.replace("\r\n", "\n");
            if let Some((a, b)) = find_near(&text, &q, loc.line) {
                loc.line = Some(a);
                loc.end_line = Some(b);
            } else if let Some(first) = q.lines().map(str::trim).find(|l| l.chars().count() >= 4) {
                // 阅读视图里的文字和源码不完全一样（去掉了标记、段落之间少了空行）：用第一行找
                if let Some((a, _)) = find_near(&text, first, loc.line) {
                    let span = loc.end_line.zip(loc.line).map(|(e, s)| e.saturating_sub(s)).unwrap_or(0);
                    loc.line = Some(a);
                    loc.end_line = Some(a + span);
                }
            }
        }
    } else if let Some(e) = elem.filter(|e| s_of(e, "type") == "table-cell") {
        // 表格：表头在块的第一行，分隔行之后每行一行
        let row = e.get("row").and_then(Value::as_u64).unwrap_or(0) as u32;
        if let Some(l) = loc.line {
            let at = if row == 0 { l } else { l + 1 + row };
            loc.line = Some(at);
            loc.end_line = Some(at);
        }
    }
    loc
}

/// 在 text 里找 needle，取离 near 行最近的一处；返回起止行（从 1 开始）
fn find_near(text: &str, needle: &str, near: Option<u32>) -> Option<(u32, u32)> {
    if needle.is_empty() {
        return None;
    }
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
        from = at + needle.len().max(1);
        if from >= text.len() {
            break;
        }
    }
    best.map(|(_, a, b)| (a, b))
}

/// 待处理的批注 → 条目（已解决的不交给 AI）
fn build(doc: &Path, list: &[Value], locs: &HashMap<String, Loc>) -> Vec<Item> {
    let mut text: Option<Option<String>> = None;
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
                    let t = text.get_or_insert_with(|| crate::docs::read_doc(&doc.to_string_lossy(), None).ok().map(|d| d.text));
                    t.as_deref().map(|t| fallback(t, c)).unwrap_or_default()
                }
            };
            let num = |k: &str| an.and_then(|a| a.get(k)).and_then(Value::as_u64).map(|x| x as u32);
            it.line = loc.line.or(num("line"));
            it.end_line = loc.end_line.or(num("endLine")).filter(|e| it.line.is_none_or(|l| *e >= l));
            it.heading = nonempty(loc.heading).or_else(|| an.and_then(|a| opt_s(a.get("heading"))));
            it.target = nonempty(loc.target).or_else(|| target_of(c));
            it.quote = nonempty(loc.quote).unwrap_or(original);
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
    if it.lost {
        "原文已经找不到了（可能已被改写或删除），行号是批注时的位置".into()
    } else if it.changed && !it.original.is_empty() && it.original != it.quote {
        format!("原文已变化，可能已经处理过；批注时的原文是「{}」", it.original)
    } else {
        String::new()
    }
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

fn deletion(it: &Item) -> bool {
    it.replace.as_deref().is_some_and(|r| r.trim().is_empty())
}

// ---------------------------------------------------------------------------
// 提示词模板（PRD §8.4）

/// 默认的提示词模板（PRD §8.4）。`{if mcp}` 在 0.6 的 MCP Server 之前一直为假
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

fn top_scope(doc: &Path, g: &Groups) -> Scope {
    let mut s = Scope::new();
    let list = |v: &[Item]| Val::L(v.iter().map(item_scope).collect());
    s.insert("file", Val::S(crate::cli::path_string(doc)));
    s.insert("name", Val::S(doc_name(doc)));
    s.insert("dir", Val::S(doc.parent().map(crate::cli::path_string).unwrap_or_default()));
    s.insert("count", Val::S(g.len().to_string()));
    // MCP Server（F5，0.6）之前一直为假
    s.insert("mcp", Val::B(false));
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
    pub text: String,
    /// 交给 AI 的批注条数（待处理的）
    pub count: usize,
    /// 自定义模板有误时的说明（这次改用了默认模板）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_error: Option<String>,
}

/// 复制为提示词（F5.1 ①）：待处理的批注按优先级整理成一份修改意见清单
pub fn prompt(doc: &Path, locs: &HashMap<String, Loc>, template: &str) -> Result<Prompt, String> {
    let snap = comments::load(doc)?;
    let g = group(build(doc, &snap.comments, locs));
    let count = g.len();
    if count == 0 {
        return Ok(Prompt { text: String::new(), count, template_error: None });
    }
    let (tpl, template_error) = if template.trim().is_empty() {
        (compile(DEFAULT_TEMPLATE).map_err(|e| format!("默认模板有误：{e}"))?, None)
    } else {
        match compile(template) {
            Ok(t) => (t, None),
            Err(e) => (compile(DEFAULT_TEMPLATE).map_err(|e| format!("默认模板有误：{e}"))?, Some(e)),
        }
    };
    Ok(Prompt { text: tpl.render(top_scope(doc, &g)), count, template_error })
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
    /// 是 Postil 生成的审阅文件（front matter 里有 postil-review）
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
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_whitespace) {
        return None;
    }
    Some((checked, id, struck || l.contains(DELETED)))
}

fn is_heading(line: &str) -> bool {
    let t = line.trim_end_matches('\r');
    let n = t.chars().take_while(|c| *c == '#').count();
    (1..=6).contains(&n) && t[n..].starts_with([' ', '\t'])
}

/// 一行里 `处理说明：` 后面的位置（允许 `**处理说明**：`、半角冒号）
fn note_at(line: &str) -> Option<usize> {
    let i = line.find(NOTE_LABEL)?;
    let rest = &line[i + NOTE_LABEL.len()..];
    let rest = rest.trim_start_matches(['*', '_']).trim_start();
    let after = rest.strip_prefix('：').or_else(|| rest.strip_prefix(':'))?;
    let after = after.trim_start_matches(['*', '_']);
    Some(line.len() - after.len())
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
                    "postil-review" => p.ours = true,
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
            if let Some(at) = note_at(lines[k]) {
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

/// 处理说明其实是批注原文里本来就有的一行（人写的意见里恰好有“处理说明：”）
fn from_human(c: &Map<String, Value>, note: &str) -> bool {
    let first = note.lines().next().unwrap_or("").trim();
    let mut texts: Vec<String> = Vec::new();
    if let Some(m) = c.get("thread").and_then(Value::as_array).and_then(|t| t.first()) {
        texts.push(m.get("body").and_then(Value::as_str).unwrap_or("").to_string());
    }
    texts.push(c.get("suggestion").and_then(|s| s.get("replace")).and_then(Value::as_str).unwrap_or("").to_string());
    texts.push(c.get("anchor").and_then(|a| a.get("quote")).and_then(Value::as_str).unwrap_or("").to_string());
    texts.iter().flat_map(|t| t.lines()).any(|l| note_at(l).is_some_and(|at| l[at..].trim() == first))
}

/// 审阅文件 → 要对批注做的操作：勾上的标为已解决，处理说明写进线程（作者 AI）
fn plan(p: &Parsed, list: &[Value], now: &str) -> (Vec<Op>, usize, usize) {
    let generated = p.generated.clone().unwrap_or_default();
    let mut ops = Vec::new();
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
            match thread.and_then(|t| t.iter().find(|m| m.get("id").and_then(Value::as_str) == Some(mid.as_str()))) {
                None => {
                    ops.push(Op::Reply {
                        id: e.id.clone(),
                        message: json!({ "id": mid, "author": { "name": AI_NAME, "kind": "agent" }, "at": now, "body": note }),
                    });
                    replied += 1;
                }
                Some(m) if m.get("body").and_then(Value::as_str) != Some(note.as_str()) => {
                    ops.push(Op::Edit { id: e.id.clone(), mid, body: note.clone(), at: now.to_string() });
                    replied += 1;
                }
                _ => {}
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
    (ops, resolved, replied)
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
}

fn ours_for(p: &Parsed, doc: &Path) -> bool {
    p.ours && p.file.as_deref().is_none_or(|f| same_name(f, &doc_name(doc)))
}

/// 把审阅文件里 AI 的进度同步到批注（审阅文件变化后、打开文档时调用）。没有要做的就不加锁、不写
pub fn sync(doc: &Path) -> Result<Option<Synced>, String> {
    let Some(rp) = review_path(doc) else { return Ok(None) };
    let Some(text) = read_text(&rp)? else { return Ok(None) };
    let p = parse(&text);
    if !ours_for(&p, doc) {
        return Ok(None);
    }
    // 先不加锁看一眼：没有要做的（绝大多数情况）就到此为止
    match comments::load(doc) {
        Ok(s) if !s.readonly => {
            if plan(&p, &s.comments, "").0.is_empty() {
                return Ok(None);
            }
        }
        _ => return Ok(None),
    }
    let _lock = comments::lock(doc)?;
    sync_locked(doc, &rp)
}

/// 锁内：重新读审阅文件和批注（别人可能刚改过），再执行
fn sync_locked(doc: &Path, rp: &Path) -> Result<Option<Synced>, String> {
    let Some(text) = read_text(rp)? else { return Ok(None) };
    let p = parse(&text);
    if !ours_for(&p, doc) {
        return Ok(None);
    }
    let snap = comments::load(doc)?;
    if snap.readonly {
        return Ok(None);
    }
    let (ops, resolved, replied) = plan(&p, &snap.comments, &now_iso());
    if ops.is_empty() {
        return Ok(None);
    }
    comments::apply_locked(doc, &ops)?;
    Ok(Some(Synced { path: crate::cli::path_string(doc), review: crate::cli::path_string(rp), resolved, replied }))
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
    /// written 已生成 · empty 没有待处理的批注 · foreign 同名文件不是 Postil 生成的（没有覆盖）
    pub status: &'static str,
    pub path: String,
    pub count: usize,
    /// 生成前先把旧审阅文件里 AI 的进度同步了
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synced: Option<Synced>,
}

/// 生成审阅文件（F5.1 ②）。已有 Postil 生成的审阅文件时先把里面 AI 的进度同步回批注，再按现在待处理的批注重写；
/// 同名文件不是 Postil 生成的，force 为假时不覆盖
pub fn write(doc: &Path, locs: &HashMap<String, Loc>, force: bool) -> Result<Written, String> {
    if is_review_doc(doc) {
        return Err("这是审阅文件本身，不能再为它生成审阅文件".into());
    }
    let rp = review_path(doc).ok_or("无效的文件路径")?;
    let path = crate::cli::path_string(&rp);
    let _lock = comments::lock(doc)?;
    let mut synced = None;
    if let Some(text) = read_text(&rp)? {
        if ours_for(&parse(&text), doc) {
            synced = sync_locked(doc, &rp)?;
        } else if !force {
            return Ok(Written { status: "foreign", path, count: 0, synced: None });
        }
    }
    let snap = comments::load(doc)?;
    if snap.readonly {
        return Err("批注文件是更新版本的 Postil 写的，这个版本不能据此生成审阅文件".into());
    }
    let g = group(build(doc, &snap.comments, locs));
    let count = g.len();
    if count == 0 {
        return Ok(Written { status: "empty", path, count, synced });
    }
    let text = render_review(&doc_name(doc), &now_iso(), &g);
    write_atomic(&rp, text.as_bytes()).map_err(|e| format!("写审阅文件失败：{e}"))?;
    Ok(Written { status: "written", path, count, synced })
}

/// 审阅文件的情况（菜单里显示“生成”还是“更新”、处理进度）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub path: String,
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
    let Some(text) = read_text(&rp)? else { return Ok(Info { path, exists: false, ours: false, generated: None, items: 0, done: 0 }) };
    let p = parse(&text);
    let live: Vec<&Entry> = p.entries.iter().filter(|e| !e.deleted).collect();
    Ok(Info {
        path,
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
        assert_eq!(t.render(top_scope(Path::new(r"C:\d\a.md"), &g)), "A\n- 1. c_a\n- 2. c_b\nB a.md无 2 2 {不是变量}");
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
        assert!(plan(&p, &[c.clone()], "t").0.is_empty());
        c["thread"][0]["body"] = json!("别的");
        assert_eq!(plan(&p, &[c], "t").0.len(), 1);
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
}
