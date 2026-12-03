//! F8-02/03。用模板的 OPC 包生成 Word 文档，保留主题、页眉页脚、编号和关联资源。
mod body;
mod package;
mod styles;

use body::{Block, Writer};
use package::{children, parse, xml, Parts, Relations};
use std::path::Path;
use tauri::Runtime;
use tauri_plugin_dialog::DialogExt;

const W: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const M: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";

const STRICT_W: &str = "http://purl.oclc.org/ooxml/wordprocessingml/main";

fn word_tag(n: roxmltree::Node<'_, '_>, name: &str) -> bool {
    n.has_tag_name((W, name)) || n.has_tag_name((STRICT_W, name))
}

#[derive(Clone, Copy)]
struct Format {
    strict: bool,
}
impl Format {
    fn uri(self, normal: &str) -> String {
        if !self.strict {
            return normal.into();
        }
        normal
            .replace(
                "http://schemas.openxmlformats.org/",
                "http://purl.oclc.org/ooxml/",
            )
            .replace("/2006/", "/")
    }
    // 只转换 Postil 自己生成的 XML 片段。模板部件、超链接目标、正文及页眉页脚原样保留。
    fn fragment(self, mut s: String) -> String {
        if self.strict {
            for (_, uri) in body::namespaces() {
                s = s.replace(&format!("=\"{uri}\""), &format!("=\"{}\"", self.uri(uri)));
            }
            s = s
                .replace("w:w=\"5000\" w:type=\"pct\"", "w:w=\"100%\" w:type=\"pct\"")
                .replace("<w:ind w:left=", "<w:ind w:start=")
                .replace("<w:left ", "<w:start ")
                .replace("<w:right ", "<w:end ");
        }
        s
    }
}

fn escape(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            c >= ' ' && c != '\u{fffe}' && c != '\u{ffff}' || matches!(c, '\t' | '\n' | '\r')
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn twips(value: &str) -> Option<u32> {
    if let Ok(n) = value.parse() {
        return Some(n);
    }
    for (unit, factor) in [
        ("pt", 20.0),
        ("in", 1440.0),
        ("cm", 1440.0 / 2.54),
        ("mm", 1440.0 / 25.4),
        ("pc", 240.0),
    ] {
        if let Some(v) = value.strip_suffix(unit) {
            return v
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| (n * factor).round() as u32);
        }
    }
    None
}

fn ensure_part(
    parts: &mut Parts,
    main: &str,
    rels: &mut Relations,
    ct: &mut String,
    kind: &str,
) -> Result<String, String> {
    if let Some(path) = package::target(main, &rels.xml, kind)? {
        return Ok(path);
    }
    let dir = main
        .rsplit_once('/')
        .map_or("", |(p, _)| &main[..p.len() + 1]);
    let mut name = format!("{kind}.xml");
    while parts.contains_key(&format!("{dir}{name}")) {
        name = format!("p-{name}");
    }
    let path = format!("{dir}{name}");
    rels.add(kind, &name, false);
    package::declare(
        ct,
        &path,
        &format!("application/vnd.openxmlformats-officedocument.wordprocessingml.{kind}+xml"),
    )?;
    parts.insert(
        path.clone(),
        format!(r#"<w:{kind} xmlns:w="{}"/>"#, rels.format.uri(W)).into_bytes(),
    );
    Ok(path)
}

fn add_numbering(xml: &str, abstracts: &str, nums: &str) -> Result<String, String> {
    let tree = parse(xml)?;
    let root = tree.root_element();
    let mut inner = String::new();
    let (mut a, mut b) = (abstracts, nums);
    for n in root.children() {
        if word_tag(n, "num") || word_tag(n, "numIdMacAtCleanup") {
            inner.push_str(a);
            a = "";
        }
        if word_tag(n, "numIdMacAtCleanup") {
            inner.push_str(b);
            b = "";
        }
        inner.push_str(&xml[n.range()]);
    }
    inner.push_str(a);
    inner.push_str(b);
    Ok(package::inner(xml, root, &inner))
}

fn make(blocks: &[Block], template: Option<&str>, formal: bool) -> Result<Vec<u8>, String> {
    let mut parts = match template {
        Some(t) => package::open(Path::new(t))?,
        None => package::blank(),
    };
    let main = package::target("", &xml(&parts, "_rels/.rels")?, "officeDocument")?
        .ok_or("模板缺少 Word 主文档")?;
    let mut types = xml(&parts, "[Content_Types].xml")?;
    if !children(parse(&types)?.root_element()).any(|n| n.attribute("PartName")==Some(&format!("/{main}")) && n.attribute("ContentType")==Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")) {
        return Err("请选择标准 .docx 文档作为模板".into());
    }
    let original = xml(&parts, &main)?;
    let tree = parse(&original)?;
    let root = tree.root_element();
    let format = Format {
        strict: root.has_tag_name((STRICT_W, "document")),
    };
    let body = children(root)
        .find(|n| word_tag(*n, "body"))
        .ok_or("模板缺少 Word 正文或使用了不支持的命名空间")?;
    let dir = main
        .rsplit_once('/')
        .map_or("", |(p, _)| &main[..p.len() + 1]);
    let rel_path = package::rel_path(&main);
    let mut rels = Relations::new(
        if parts.contains_key(&rel_path) {
            xml(&parts, &rel_path)?
        } else {
            package::empty_rels()
        },
        format,
    )?;
    let style_path = ensure_part(&mut parts, &main, &mut rels, &mut types, "styles")?;
    let styles = styles::resolve(&xml(&parts, &style_path)?, body, formal, format)?;
    parts.insert(style_path, styles.xml.into_bytes());
    let num_path = ensure_part(&mut parts, &main, &mut rels, &mut types, "numbering")?;
    let numbering = xml(&parts, &num_path)?;
    let num_tree = parse(&numbering)?;
    let max_id = |key| {
        children(num_tree.root_element())
            .filter_map(|n| styles::attr(n, key)?.parse::<usize>().ok())
            .max()
            .unwrap_or(0)
    };

    let sections: Vec<_> = body
        .descendants()
        .filter(|n| {
            word_tag(*n, "sectPr")
                && n.parent_element()
                    .is_some_and(|p| p == body || word_tag(p, "pPr"))
        })
        .collect();
    let section = sections.last().copied();
    let page_val = |child, attr, default| {
        section
            .and_then(|s| children(s).find(|n| word_tag(*n, child)))
            .and_then(|n| styles::attr(n, attr))
            .and_then(twips)
            .unwrap_or(default)
    };
    let width = page_val("pgSz", "w", 11906)
        .saturating_sub(page_val("pgMar", "left", 1440))
        .saturating_sub(page_val("pgMar", "right", 1440))
        .max(1);
    let height = page_val("pgSz", "h", 16838)
        .saturating_sub(page_val("pgMar", "top", 1440))
        .saturating_sub(page_val("pgMar", "bottom", 1440))
        .max(1);
    let mut sect = String::new();
    if let Some(last) = section {
        // 删除模板样文后，末节从前一节继承的页眉页脚也必须显式保留。
        let mut seen = std::collections::HashSet::new();
        let mut refs = String::new();
        for s in sections.iter().rev() {
            for n in children(*s)
                .filter(|n| matches!(n.tag_name().name(), "headerReference" | "footerReference"))
            {
                if seen.insert((n.tag_name().name(), styles::attr(n, "type"))) {
                    refs.push_str(&original[n.range()]);
                }
            }
        }
        for n in last.children().filter(|n| {
            !n.is_element() || !matches!(n.tag_name().name(), "headerReference" | "footerReference")
        }) {
            refs.push_str(&original[n.range()]);
        }
        let merged = package::inner(&original, last, &refs);
        sect =
            merged[last.range().start..merged.len() - (original.len() - last.range().end)].into();
    }

    let drawing = parts
        .iter()
        .filter(|(name, _)| {
            name.ends_with(".xml") && (name.contains("header") || name.contains("footer"))
        })
        .filter_map(|(_, bytes)| std::str::from_utf8(bytes).ok())
        .filter_map(|s| {
            parse(s).ok().and_then(|doc| {
                doc.descendants()
                    .filter(|n| n.is_element() && n.tag_name().name() == "docPr")
                    .filter_map(|n| n.attribute("id")?.parse::<u32>().ok())
                    .max()
            })
        })
        .max()
        .unwrap_or(0);
    let mut writer = Writer {
        styles: &styles.ids,
        parts: &mut parts,
        rels: &mut rels,
        types: &mut types,
        dir,
        abstract_id: max_id("abstractNumId"),
        num_id: max_id("numId"),
        abstracts: String::new(),
        numbers: String::new(),
        lists: Default::default(),
        drawing,
        height,
    };
    let mut new_body = format.fragment(writer.blocks(blocks, width)?);
    if new_body.is_empty() {
        new_body.push_str("<w:p/>");
    }
    let new_numbering = add_numbering(
        &numbering,
        &format.fragment(writer.abstracts),
        &format.fragment(writer.numbers),
    )?;
    parts.insert(num_path, new_numbering.into_bytes());
    new_body.push_str(&sect);
    let mut document = package::inner(&original, body, &new_body);
    let mut ns = String::new();
    for (prefix, uri) in body::namespaces() {
        let uri = format.uri(uri);
        match body.lookup_namespace_uri(Some(prefix)) {
            Some(value) if value == uri => (),
            Some(_) => return Err(format!("模板的 {prefix} 命名空间冲突")),
            None => ns.push_str(&format!(r#" xmlns:{prefix}="{uri}""#)),
        }
    }
    let start = body.range().start;
    let pos = document[start..]
        .find([' ', '\t', '\r', '\n', '>', '/'])
        .ok_or("Word 正文标签无效")?
        + start;
    document.insert_str(pos, &ns);
    parse(&document)?;
    parts.insert(main.clone(), document.into_bytes());
    parts.insert(rel_path, rels.finish()?.into_bytes());
    parts.insert("[Content_Types].xml".into(), types.into_bytes());
    if template.is_some() {
        package::retain_document(&mut parts, &main)?;
    }
    package::pack(parts)
}

fn check_path(path: &Path, ext: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(ext))
}

#[tauri::command]
pub async fn pick_word_template<Rt: Runtime>(
    app: tauri::AppHandle<Rt>,
    window: tauri::WebviewWindow<Rt>,
) -> Result<Option<String>, String> {
    Ok(app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(crate::locale::text(crate::locale::for_app(&app), "pickWordTemplate"))
        .add_filter(crate::locale::text(crate::locale::for_app(&app), "wordFile"), &["docx"])
        .blocking_pick_file()
        .and_then(|f| f.into_path().ok())
        .map(|p| crate::cli::path_string(&p)))
}

#[tauri::command]
pub async fn write_docx(
    path: String,
    source: String,
    template: Option<String>,
    formal: bool,
    blocks: Vec<Block>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write(&path, &source, template.as_deref(), formal, &blocks)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn write(
    path: &str,
    source: &str,
    template: Option<&str>,
    formal: bool,
    blocks: &[Block],
) -> Result<usize, String> {
    let out = Path::new(path);
    if !check_path(out, "docx") {
        return Err("导出文件名必须以 .docx 结尾".into());
    }
    if template.is_some_and(|t| !check_path(Path::new(t), "docx")) {
        return Err("请选择 .docx 模板".into());
    }
    if out.exists()
        && std::iter::once(source)
            .chain(template)
            .any(|p| same_file::is_same_file(p, out).unwrap_or(false))
    {
        return Err("导出目标不能覆盖原文或模板".into());
    }
    let data = make(blocks, template, formal)?;
    crate::util::write_atomic(out, &data).map_err(|e| format!("写入 Word 文档失败：{e}"))?;
    Ok(data.len())
}
pub use body::Block as WordBlock;
