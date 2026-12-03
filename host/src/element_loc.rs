//! 从 Markdown 的实际块边界取得图和表的源码位置，供原文批注和离线交接共同使用。
use crate::review::Loc;
use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde_json::{Map, Value};
use std::cell::OnceCell;

fn fingerprint(text: &str) -> String {
    let hash = text
        .encode_utf16()
        .fold(0x811c9dc5u32, |h, ch| (h ^ u32::from(ch)).wrapping_mul(0x01000193));
    format!("{hash:x}")
}

fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    let bytes = text.as_bytes();
    for (i, &ch) in bytes.iter().enumerate() {
        if ch == b'\n' || (ch == b'\r' && bytes.get(i + 1) != Some(&b'\n')) {
            starts.push(i + 1);
        }
    }
    starts
}

pub struct Chart {
    pub start: usize,
    pub end: usize,
    pub kind: String,
    code: String,
    hash: String,
    heading: String,
}

impl Chart {
    fn new(start: usize, end: usize, kind: &str, code: &str) -> Self {
        let hash = if kind == "mermaid" {
            fingerprint(code)
        } else {
            fingerprint(&format!("{kind}\n{code}"))
        };
        Self {
            start,
            end,
            kind: kind.into(),
            code: code.into(),
            hash: format!("mm-{hash}"),
            heading: String::new(),
        }
    }

    // 离线无法调用渲染器。仅在源码中仍能核对标签或语义键时接受改写过的同类图。
    fn mentions_element(&self, element: &Value) -> bool {
        let mentions = |s: &str| {
            let word = |ch: char| ch.is_alphanumeric() || ch == '_';
            !s.is_empty()
                && self.code.match_indices(s).any(|(i, _)| {
                    !(s.chars().next().is_some_and(word) && self.code[..i].chars().next_back().is_some_and(word)
                        || s.chars().next_back().is_some_and(word)
                            && self.code[i + s.len()..].chars().next().is_some_and(word))
                })
        };
        let label = element["text"].as_str().unwrap_or("");
        if mentions(label) {
            return true;
        }
        let id = element["id"].as_str().unwrap_or("");
        let key: Value = serde_json::from_str(id).unwrap_or(Value::Null);
        match element["type"].as_str().unwrap_or("") {
            "mermaid-node" => mentions(id),
            "dot-node" => key[1].as_str().is_some_and(mentions),
            "dot-edge" => key[1]["id"].as_str().is_some_and(mentions),
            "echarts-data" => key[1].as_array().and_then(|k| k.last()).is_some_and(|item| {
                item.as_array().map_or_else(
                    || item.as_str().is_some_and(mentions),
                    |ends| !ends.is_empty() && ends.iter().all(|v| v.as_str().is_some_and(mentions)),
                )
            }),
            _ => false,
        }
    }
}

#[derive(Default)]
struct Row {
    line: usize,
    cells: Vec<String>,
}

#[derive(Default)]
struct Table {
    line: usize,
    rows: Vec<Row>,
    hash: String,
    heading: String,
}

#[derive(Default)]
pub struct Elements {
    pub charts: Vec<Chart>,
    tables: Vec<Table>,
}

pub fn chart_kind(anchor: &Value) -> Option<&str> {
    let ty = anchor["element"]["type"].as_str()?;
    crate::comments::diagram_element_label(ty)?;
    ty.split_once('-').map(|p| p.0)
}

impl Elements {
    pub fn parse(text: &str, standalone_mermaid: bool) -> Self {
        let mut out = Self::default();
        if standalone_mermaid {
            out.charts.push(Chart::new(
                1,
                text.lines().count().max(1),
                "mermaid",
                &format!("{text}\n"),
            ));
            return out;
        }

        let starts = line_starts(text);
        let line = |byte| starts.partition_point(|&s| s <= byte);
        let mut events = Parser::new_ext(
            text,
            Options::ENABLE_TABLES | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS,
        )
        .into_offset_iter();
        let mut heading = String::new();
        let mut table: Option<Table> = None;
        let mut cell: Option<String> = None;
        while let Some((event, range)) = events.next() {
            match event {
                Event::Start(Tag::Heading { .. }) => {
                    heading.clear();
                    for (event, _) in events.by_ref() {
                        match event {
                            Event::Text(s) | Event::Code(s) => heading.push_str(&s),
                            Event::End(TagEnd::Heading(_)) => break,
                            _ => {}
                        }
                    }
                    heading = heading.split_whitespace().collect::<Vec<_>>().join(" ");
                }
                Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info))) => {
                    let lang = info.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
                    let kind = match lang.as_str() {
                        "graphviz" => "dot",
                        "puml" => "plantuml",
                        "dot" | "plantuml" | "echarts" | "mermaid" | "markmap" => &lang,
                        _ => continue,
                    };
                    let mut code = String::new();
                    for (event, _) in events.by_ref() {
                        match event {
                            Event::Text(s) => code.push_str(&s),
                            Event::End(TagEnd::CodeBlock) => break,
                            _ => {}
                        }
                    }
                    // markdown-it 在文件尾未闭合的围栏也给非空内容补换行。
                    if !code.is_empty() && !code.ends_with('\n') {
                        code.push('\n');
                    }
                    let mut chart = Chart::new(line(range.start), line(range.end.saturating_sub(1)), kind, &code);
                    chart.heading.clone_from(&heading);
                    out.charts.push(chart);
                }
                Event::Start(Tag::Table(_)) => {
                    table = Some(Table {
                        line: line(range.start),
                        heading: heading.clone(),
                        ..Default::default()
                    })
                }
                Event::Start(Tag::TableHead | Tag::TableRow) => {
                    if let Some(t) = &mut table {
                        t.rows.push(Row {
                            line: line(range.start),
                            cells: Vec::new(),
                        });
                    }
                }
                Event::Start(Tag::TableCell) => cell = Some(String::new()),
                Event::Text(s) | Event::Code(s) if cell.is_some() => cell.as_mut().unwrap().push_str(&s),
                Event::End(TagEnd::TableCell) => {
                    if let (Some(s), Some(row)) = (cell.take(), table.as_mut().and_then(|t| t.rows.last_mut())) {
                        row.cells.push(s.split_whitespace().collect::<Vec<_>>().join(" "));
                    }
                }
                Event::End(TagEnd::Table) => {
                    if let Some(mut t) = table.take() {
                        let words: Vec<_> = t
                            .rows
                            .iter()
                            .flat_map(|r| &r.cells)
                            .flat_map(|s| s.split_whitespace())
                            .collect();
                        t.hash = fingerprint(&words.join(" "));
                        out.tables.push(t);
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// 原文注释只能归属紧随它的容器。旧文档没有相对位置时，仅接受唯一匹配。
    pub fn attached_chart(&self, kind: &str, first: usize, last: usize, anchor: &Value) -> Option<&Chart> {
        let charts: Vec<_> = self
            .charts
            .iter()
            .filter(|c| c.kind == kind && c.start >= first && c.start <= last)
            .collect();
        let hash = anchor["blockHash"].as_str();
        let exact: Vec<_> = charts
            .iter()
            .copied()
            .filter(|c| Some(c.hash.as_str()) == hash)
            .collect();
        let choices = if exact.is_empty() { &charts } else { &exact };
        if choices.len() == 1 {
            return Some(choices[0]);
        }
        let offset = usize::try_from(anchor["chartOffset"].as_u64()?).ok()?;
        choices
            .iter()
            .copied()
            .find(|c| c.start.checked_sub(first) == Some(offset))
    }

    fn chart_loc(&self, kind: &str, anchor: &Value) -> Option<Loc> {
        let near = anchor["line"].as_u64()? as usize;
        let hash = anchor["blockHash"].as_str();
        let inline = anchor["inlineBlock"].is_string();
        let heading = anchor["heading"].as_str();
        let chart = self
            .charts
            .iter()
            .filter(|c| c.kind == kind)
            .filter(|c| {
                if inline {
                    return c.start == near;
                }
                Some(c.hash.as_str()) == hash
                    || (c.start.abs_diff(near) <= 40
                        && c.heading == heading.unwrap_or("")
                        && c.mentions_element(&anchor["element"]))
            })
            .min_by_key(|c| (Some(c.hash.as_str()) != hash, c.start.abs_diff(near)))?;
        Some(Loc {
            line: Some(chart.start as u32),
            end_line: Some(chart.end as u32),
            heading: Some(chart.heading.clone()),
            changed: hash != Some(chart.hash.as_str()),
            ..Default::default()
        })
    }

    fn table_loc(&self, anchor: &Value) -> Option<Loc> {
        let near = anchor["line"].as_u64()? as usize;
        let hash = anchor["blockHash"].as_str();
        let heading = anchor["heading"].as_str();
        let same_hash = |t: &Table| Some(t.hash.as_str()) == hash;
        let local = self
            .tables
            .iter()
            .filter(|t| t.heading == heading.unwrap_or("") && (same_hash(t) || t.line.abs_diff(near) <= 40))
            .min_by_key(|t| (!same_hash(t), t.line.abs_diff(near)));
        let table = local.or_else(|| {
            let mut moved = self.tables.iter().filter(|t| same_hash(t));
            let first = moved.next()?;
            moved.next().is_none().then_some(first)
        })?;
        let e = &anchor["element"];
        let (mut row, mut col) = (e["row"].as_u64()? as usize, e["col"].as_u64()? as usize);
        let saved = e["text"].as_str().or_else(|| anchor["quote"].as_str()).unwrap_or("");
        if !table
            .rows
            .get(row)
            .and_then(|r| r.cells.get(col))
            .is_some_and(|s| s == saved)
        {
            let mut matches = table.rows.iter().enumerate().flat_map(|(r, data)| {
                data.cells
                    .iter()
                    .enumerate()
                    .filter_map(move |(c, s)| (s == saved).then_some((r, c)))
            });
            if let (Some(pos), None) = (matches.next(), matches.next()) {
                (row, col) = pos;
            }
        }
        let r = table.rows.get(row)?;
        let current = r.cells.get(col)?;
        let label = if row == 0 {
            format!("表头第 {} 列", col + 1)
        } else {
            format!("表格第 {row} 行第 {} 列", col + 1)
        };
        Some(Loc {
            line: Some(r.line as u32),
            end_line: Some(r.line as u32),
            target: Some(label),
            heading: Some(table.heading.clone()),
            quote: Some(current.clone()),
            changed: current != saved || hash.is_some_and(|h| h != table.hash),
            ..Default::default()
        })
    }
}

pub(crate) struct TextBlock {
    line: usize,
    heading: String,
    text: String,
    hash: String,
}

fn joins_cjk(left: &str, right: &str) -> bool {
    // 与 render.js 的 cjkSoftBreak 规则一致。
    let cjk = |ch| matches!(ch,
        '\u{2e80}'..='\u{312f}' | '\u{3200}'..='\u{faff}'
        | '\u{fe30}'..='\u{fe4f}' | '\u{ff00}'..='\u{ffef}'
    );
    left.chars().next_back().is_some_and(cjk) && right.chars().next().is_some_and(cjk)
}

/// 预览不可用时，按 Markdown 顶层块的可见文字建立索引。
pub(crate) fn text_blocks(text: &str) -> Vec<TextBlock> {
    let starts = line_starts(text);
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    let mut blocks = Vec::new();
    let mut depth = 0;
    let mut block = None;
    let mut heading = String::new();
    let mut soft_break = false;
    for (event, range) in Parser::new_ext(text, options).into_offset_iter() {
        match event {
            Event::Start(tag) => {
                if depth == 0 && !matches!(tag, Tag::HtmlBlock | Tag::MetadataBlock(_)) {
                    block = Some((
                        starts.partition_point(|&start| start <= range.start),
                        matches!(tag, Tag::Heading { .. }),
                        String::new(),
                    ));
                }
                depth += 1;
            }
            Event::End(tag) => {
                depth -= 1;
                if depth == 0 {
                    soft_break = false;
                    if let Some((line, is_heading, visible)) = block.take() {
                        let visible = visible.split_whitespace().collect::<Vec<_>>().join(" ");
                        if visible.is_empty() { continue; }
                        if is_heading { heading.clone_from(&visible); }
                        blocks.push(TextBlock { line, heading: heading.clone(), hash: fingerprint(&visible), text: visible });
                    }
                } else if matches!(tag, TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item | TagEnd::CodeBlock | TagEnd::TableCell) {
                    soft_break = false;
                    if let Some((_, _, visible)) = &mut block { visible.push(' '); }
                }
            }
            Event::Text(text) | Event::Code(text) => {
                if let Some((_, _, visible)) = &mut block {
                    if soft_break && !joins_cjk(visible, &text) {
                        visible.push(' ');
                    }
                    soft_break = false;
                    visible.push_str(&text);
                }
            }
            Event::SoftBreak => {
                soft_break = true;
            }
            Event::HardBreak => {
                soft_break = false;
                if let Some((_, _, visible)) = &mut block { visible.push(' '); }
            }
            _ => {}
        }
    }
    blocks
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BlockMatch {
    Line(u32),
    Ambiguous,
    Missing,
}

fn closest_block<'a>(
    anchor: &Value,
    positions: impl Iterator<Item = (usize, &'a str, &'a str, &'a str)>,
) -> BlockMatch {
    let heading = anchor["heading"].as_str();
    let hash = anchor["blockHash"].as_str();
    let quote = anchor["quote"].as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    let hint = anchor["line"].as_u64().and_then(|n| usize::try_from(n).ok());
    let mut best = None;
    let mut tied = false;
    for (line, title, text, key) in positions {
        let same_hash = hash == Some(key);
        if !same_hash && (quote.is_empty() || !text.starts_with(&quote)) { continue; }
        let rank = (!same_hash, heading.is_some_and(|h| h != title), hint.map_or(0, |h| h.abs_diff(line)));
        match best {
            None => best = Some((rank, line)),
            Some((old, _)) if rank < old => { best = Some((rank, line)); tied = false; }
            Some((old, _)) if rank == old => tied = true,
            _ => {}
        }
    }
    if tied {
        return BlockMatch::Ambiguous;
    }
    best.and_then(|(_, line)| u32::try_from(line).ok())
        .map_or(BlockMatch::Missing, BlockMatch::Line)
}

pub(crate) fn text_block_line(blocks: &[TextBlock], anchor: &Value) -> BlockMatch {
    closest_block(anchor, blocks.iter().map(|b| (b.line, b.heading.as_str(), b.text.as_str(), b.hash.as_str())))
}

impl Elements {
    pub(crate) fn chart_block_line(&self, anchor: &Value) -> Option<u32> {
        let hit = closest_block(anchor, self.charts.iter().map(|c| {
            let quote = c.code.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("");
            (c.start, c.heading.as_str(), quote, c.hash.as_str())
        }));
        match hit {
            BlockMatch::Line(line) => Some(line),
            BlockMatch::Ambiguous | BlockMatch::Missing => None,
        }
    }
}

/// 仅在需要离线元素位置时解析一次，同一份文档的 CLI/MCP 请求共享索引。
pub fn locate(cache: &OnceCell<Elements>, text: &str, doc: &std::path::Path, c: &Map<String, Value>) -> Option<Loc> {
    let a = c.get("anchor")?;
    let table = a["element"]["type"] == "table-cell";
    let kind = chart_kind(a);
    if !table && kind.is_none() {
        return None;
    }
    let elements = cache.get_or_init(|| Elements::parse(text, crate::docs::kind_of(doc).0 == "mermaid"));
    let loc = if table {
        elements.table_loc(a)
    } else {
        elements.chart_loc(kind?, a)
    };
    Some(loc.unwrap_or_else(|| Loc {
        lost: true,
        ..Default::default()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_and_standalone_fences_match_the_reader_hash() {
        let text = "---\r\nexample: |\r\n  ~~~dot\r\n  ignored\r\n---\r\n\r\n# S\r\n\r\n> - chart\r\n>\r\n>   ~~~Graphviz\r\n>   digraph { A [label=\"图📈\"] }\r\n>   ~~~\r\n";
        let index = Elements::parse(text, false);
        assert_eq!(index.charts.len(), 1);
        let chart = &index.charts[0];
        assert_eq!((chart.start, chart.end, chart.heading.as_str()), (11, 13, "S"));
        assert_eq!(
            chart.hash,
            Chart::new(0, 0, "dot", "digraph { A [label=\"图📈\"] }\n").hash
        );
        let plain = Elements::parse("flowchart LR\nA-->B", true);
        assert_eq!(
            plain.charts[0].hash,
            Chart::new(1, 2, "mermaid", "flowchart LR\nA-->B\n").hash
        );
    }

    #[test]
    fn legacy_duplicate_inline_charts_require_evidence_inside_the_attached_block() {
        let code = "> ~~~dot\n> digraph {A}\n> ~~~\n>\n> ~~~dot\n> digraph {A}\n> ~~~\n";
        let index = Elements::parse(code, false);
        let mut anchor = json!({"blockHash": index.charts[0].hash});
        assert!(index.attached_chart("dot", 1, 7, &anchor).is_none());
        anchor["chartOffset"] = json!(4);
        assert_eq!(index.attached_chart("dot", 1, 7, &anchor).unwrap().start, 5);
        assert!(index.attached_chart("dot", 8, 10, &anchor).is_none());
    }

    #[test]
    fn changed_cell_stays_in_its_section_even_with_an_identical_old_table_elsewhere() {
        let text = "# One\n\n| H |\n|---|\n| 4 |\n\n# Two\n\n| H |\n|---|\n| 3 |\n";
        let index = Elements::parse(text, false);
        let anchor = json!({"line":3,"heading":"One","blockHash":index.tables[1].hash,
            "element":{"type":"table-cell","row":1,"col":0,"text":"3"}});
        let loc = index.table_loc(&anchor).unwrap();
        assert_eq!(
            (loc.line, loc.quote.as_deref(), loc.changed),
            (Some(5), Some("4"), true)
        );
    }
}

#[cfg(test)]
mod source_block_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn marked_up_multiline_block_matches_as_visible_text() {
        let source = "# Review\n\nRich **source** [block](https://example.com)\nacross two lines.\n\nRich source block across two lines.\n";
        let blocks = text_blocks(source);
        let anchor = json!({"quote":"Rich source block across two lines.", "heading":"Review", "line":3,
            "blockHash":fingerprint("Rich source block across two lines.")});
        assert_eq!(text_block_line(&blocks, &anchor), BlockMatch::Line(3));

        let ambiguous = json!({"quote":"Rich source block across two lines.", "heading":"Review"});
        assert_eq!(text_block_line(&blocks, &ambiguous), BlockMatch::Ambiguous);
    }

    #[test]
    fn source_block_keeps_cjk_folds_and_legacy_html() {
        let source = "# 标题\n\n甲乙**丙丁**\n戊己。\n\n<div>旧的 HTML 块。</div>\n";
        let cjk = "甲乙丙丁戊己。";
        let comments = [
            json!({"id":"c_cjk", "scope":"block", "anchor":{"quote":cjk, "blockHash":fingerprint(cjk), "line":3}}),
            json!({"id":"c_raw", "scope":"block", "anchor":{"quote":"旧的 HTML 块。", "line":6}}),
        ];
        let lines = crate::review::source_lines(std::path::Path::new("sample.md"), source, &comments);
        assert_eq!(lines["c_cjk"], 3);
        assert_eq!(lines["c_raw"], 6);
    }
}
