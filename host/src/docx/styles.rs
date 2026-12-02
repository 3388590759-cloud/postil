use super::{
    escape,
    package::{append, children, parse},
    W,
};
use roxmltree::Node;
use std::collections::{HashMap, HashSet};

pub fn attr<'a>(n: Node<'a, '_>, key: &str) -> Option<&'a str> {
    n.attribute((n.tag_name().namespace()?, key))
}
pub fn prop<'a>(n: Node<'a, '_>, key: &str) -> Option<&'a str> {
    children(n)
        .find(|c| super::word_tag(*c, key))
        .and_then(|c| attr(c, "val"))
}

pub struct Styles {
    pub ids: HashMap<String, String>,
    pub xml: String,
}

fn builtin(role: &str, id: &str, normal: &str, formal: bool) -> String {
    let (font, east, color, body_size) = if formal {
        ("Cambria", "宋体", "17365D", 24)
    } else {
        ("Calibri", "微软雅黑", "222222", 22)
    };
    let base = format!(r#"<w:basedOn w:val="{}"/>"#, escape(normal));
    let fonts = format!(r#"<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:eastAsia="{east}"/>"#);
    let (name, data) = match role {
        "Normal" => (
            "Normal".into(),
            format!(
                r#"<w:qFormat/><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr><w:rPr>{fonts}<w:sz w:val="{body_size}"/></w:rPr>"#
            ),
        ),
        "Code" => (
            "Postil Code".into(),
            format!(
                r#"{base}<w:pPr><w:shd w:fill="F1F3F5"/><w:spacing w:before="60" w:after="60"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="等线"/><w:sz w:val="20"/></w:rPr>"#
            ),
        ),
        "ListParagraph" => ("List Paragraph".into(), base),
        "TableGrid" => {
            let borders = ["top", "left", "bottom", "right", "insideH", "insideV"]
                .iter()
                .map(|b| format!(r#"<w:{b} w:val="single" w:sz="4" w:color="BCC5CE"/>"#))
                .collect::<String>();
            (
                "Table Grid".into(),
                format!(
                    r#"<w:tblPr><w:tblBorders>{borders}</w:tblBorders><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr>"#
                ),
            )
        }
        _ => {
            let level = role.trim_start_matches("Heading").parse::<usize>().unwrap();
            let size = [38, 32, 28, 26, 24, 22][level - 1];
            (
                format!("heading {level}"),
                format!(
                    r#"{base}<w:next w:val="{}"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="{}"/></w:pPr><w:rPr>{fonts}<w:b/><w:color w:val="{color}"/><w:sz w:val="{size}"/></w:rPr>"#,
                    escape(normal),
                    level - 1
                ),
            )
        }
    };
    let kind = if role == "TableGrid" {
        "table"
    } else {
        "paragraph"
    };
    let default = if role == "Normal" {
        r#" w:default="1""#
    } else {
        ""
    };
    format!(
        r#"<w:style xmlns:w="{W}" w:type="{kind}" w:styleId="{}"{default}><w:name w:val="{name}"/>{data}</w:style>"#,
        escape(id)
    )
}

// 公司模板常用基于“标题 1”或“正文”的自定义样式。优先沿样文的样式继承链确定实际使用的 ID。
fn example_styles(body: Node<'_, '_>, defs: &[Node<'_, '_>]) -> HashMap<String, String> {
    let mut roles = HashMap::new();
    let mut body_rank = 0;
    for p in children(body).filter(|n| super::word_tag(*n, "p")) {
        let Some(pr) = children(p).find(|n| super::word_tag(*n, "pPr")) else {
            continue;
        };
        let Some(id) = prop(pr, "pStyle") else {
            continue;
        };
        let mut seen = HashSet::new();
        let mut next = Some(id);
        let mut role = None;
        let outline = |n: Node<'_, '_>| {
            prop(n, "outlineLvl")
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|&i| i < 6)
                .map(|i| format!("Heading{}", i + 1))
        };
        if let Some(h) = outline(pr) {
            role = Some(h);
        }
        while role.is_none() {
            let Some(current) = next.filter(|s| seen.insert(*s)) else {
                break;
            };
            let Some(s) = defs
                .iter()
                .copied()
                .find(|&n| attr(n, "styleId") == Some(current))
            else {
                break;
            };
            let name = prop(s, "name")
                .unwrap_or(current)
                .to_lowercase()
                .replace(' ', "");
            role = children(s)
                .find(|n| super::word_tag(*n, "pPr"))
                .and_then(outline);
            if role.is_none() {
                role = match name.as_str() {
                    "bodytext" | "normal" | "正文" => {
                        // 内置 Quote 等专用样式也继承 Normal，不能据此推断普通正文。
                        let rank = if name == "bodytext" {
                            3
                        } else if current == id {
                            2
                        } else if defs.iter().any(|&d| {
                            attr(d, "styleId") == Some(id)
                                && matches!(attr(d, "customStyle"), Some("1" | "true" | "on"))
                        }) {
                            1
                        } else {
                            0
                        };
                        if rank > body_rank {
                            roles.insert("Normal".into(), id.to_owned());
                            body_rank = rank;
                        }
                        break;
                    }
                    "code" | "sourcecode" | "postilcode" | "代码" => Some("Code".into()),
                    "listparagraph" | "列表段落" => Some("ListParagraph".into()),
                    "title" | "subtitle" | "caption" | "quote" | "intensequote" | "标题"
                    | "副标题" | "题注" | "引用" | "明显引用" => break,
                    _ => None,
                };
            }
            next = prop(s, "basedOn");
        }
        if let Some(r) = role {
            roles.entry(r).or_insert_with(|| id.to_owned());
        }
    }
    roles
}

pub(super) fn resolve(
    xml: &str,
    body: Node<'_, '_>,
    formal: bool,
    format: super::Format,
) -> Result<Styles, String> {
    let doc = parse(xml)?;
    let defs: Vec<_> = children(doc.root_element())
        .filter(|n| super::word_tag(*n, "style"))
        .collect();
    let examples = example_styles(body, &defs);
    let mut used: HashSet<_> = defs
        .iter()
        .filter_map(|&n| attr(n, "styleId").map(str::to_owned))
        .collect();
    let mut ids = HashMap::new();
    let mut added = String::new();
    let table = body
        .descendants()
        .find(|n| super::word_tag(*n, "tblStyle"))
        .and_then(|n| attr(n, "val"));
    let mut roles = vec!["Normal", "ListParagraph", "Code", "TableGrid"]
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    roles.extend((1..=6).map(|n| format!("Heading{n}")));
    let key = |s: &str| s.to_lowercase().replace([' ', '-', '_'], "");
    for role in roles {
        let kind = if role == "TableGrid" {
            "table"
        } else {
            "paragraph"
        };
        let candidates: Vec<_> = defs
            .iter()
            .copied()
            .filter(|&n| attr(n, "type") == Some(kind))
            .collect();
        let find = |pred: &dyn Fn(Node<'_, '_>) -> bool| {
            candidates
                .iter()
                .copied()
                .find(|&n| pred(n))
                .and_then(|n| attr(n, "styleId"))
        };
        let mut found = examples
            .get(&role)
            .and_then(|id| find(&|n| attr(n, "styleId") == Some(id)));
        if role == "TableGrid" {
            found = find(&|n| table.is_some() && attr(n, "styleId") == table);
        }
        if role == "Normal" && found.is_none() {
            found = find(&|n| matches!(attr(n, "default"), Some("1" | "true" | "on")));
        }
        let names = match role.as_str() {
            "Code" => vec![
                "code".into(),
                "sourcecode".into(),
                "代码".into(),
                "postilcode".into(),
            ],
            "ListParagraph" => vec!["listparagraph".into(), "列表段落".into()],
            "Normal" => vec!["normal".into(), "正文".into()],
            "TableGrid" => vec!["tablegrid".into(), "网格型".into(), "表格网格".into()],
            _ => vec![key(&role), role.replace("Heading", "标题")],
        };
        found = found.or_else(|| {
            find(&|n| {
                [prop(n, "name"), attr(n, "styleId")]
                    .into_iter()
                    .flatten()
                    .any(|v| names.contains(&key(v)))
            })
        });
        if let Some(level) = role
            .strip_prefix("Heading")
            .and_then(|s| s.parse::<usize>().ok())
        {
            found = found.or_else(|| {
                find(&|n| {
                    n.descendants().any(|d| {
                        super::word_tag(d, "outlineLvl")
                            && attr(d, "val").and_then(|s| s.parse().ok()) == Some(level - 1)
                    })
                })
            });
        }
        if role == "TableGrid" && found.is_none() {
            found = find(&|n| matches!(attr(n, "default"), Some("1" | "true")));
        }
        let id = match found {
            Some(id) => id.to_owned(),
            None => {
                let mut id = role.clone();
                while !used.insert(id.clone()) {
                    id.push('_');
                }
                added.push_str(&builtin(
                    &role,
                    &id,
                    ids.get("Normal").map(String::as_str).unwrap_or("Normal"),
                    formal,
                ));
                id
            }
        };
        ids.insert(role, id);
    }
    Ok(Styles {
        ids,
        xml: append(xml, &format.fragment(added))?,
    })
}
