use super::{escape, R, W};
use roxmltree::{Document, Node};
use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};
use std::path::Path;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

pub const REL: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
pub type Parts = BTreeMap<String, Vec<u8>>;

pub fn parse(s: &str) -> Result<Document<'_>, String> {
    Document::parse(s).map_err(|e| format!("Word 模板 XML 无效：{e}"))
}

pub fn xml(parts: &Parts, key: &str) -> Result<String, String> {
    let data = parts
        .get(key)
        .ok_or_else(|| format!("Word 模板缺少 {key}"))?;
    if let Some(bytes) = data
        .strip_prefix(&[0xff, 0xfe])
        .or_else(|| data.strip_prefix(&[0xfe, 0xff]))
    {
        let le = data[0] == 0xff;
        if bytes.len() % 2 != 0 {
            return Err(format!("{key} 的 UTF-16 长度无效"));
        }
        let words = bytes
            .chunks_exact(2)
            .map(|b| {
                if le {
                    u16::from_le_bytes([b[0], b[1]])
                } else {
                    u16::from_be_bytes([b[0], b[1]])
                }
            })
            .collect::<Vec<_>>();
        let text = String::from_utf16(&words).map_err(|e| e.to_string())?;
        return Ok(if text.starts_with("<?xml") {
            text.split_once("?>").ok_or("无效的 XML 声明")?.1.into()
        } else {
            text
        });
    }
    std::str::from_utf8(data)
        .map(|s| s.trim_start_matches('\u{feff}').to_string())
        .map_err(|e| e.to_string())
}

pub fn open(path: &Path) -> Result<Parts, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("无法读取 Word 模板：{e}"))?;
    let mut zip = ZipArchive::new(file).map_err(|e| format!("无法打开 Word 模板：{e}"))?;
    let mut parts = Parts::new();
    let mut left = 256 * 1024 * 1024u64;
    for i in 0..zip.len() {
        let item = zip.by_index(i).map_err(|e| e.to_string())?;
        if item.is_dir() {
            continue;
        }
        if item.size() > left {
            return Err("模板解压后超过 256 MB".into());
        }
        let key = item.name().to_string();
        let mut bytes = Vec::new();
        item.take(left + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        left = left
            .checked_sub(bytes.len() as u64)
            .ok_or("模板超出大小上限")?;
        if parts.insert(key, bytes).is_some() {
            return Err("模板包含重名部件".into());
        }
    }
    Ok(parts)
}

pub fn pack(parts: Parts) -> Result<Vec<u8>, String> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in parts {
        zip.start_file(name, SimpleFileOptions::default())
            .map_err(|e| e.to_string())?;
        zip.write_all(&data).map_err(|e| e.to_string())?;
    }
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}

pub fn children<'a, 'b>(n: Node<'a, 'b>) -> impl Iterator<Item = Node<'a, 'b>> {
    n.children().filter(Node::is_element)
}

pub fn inner(xml: &str, n: Node<'_, '_>, content: &str) -> String {
    let range = n.range();
    let raw = &xml[range.clone()];
    let replacement = if let Some(start) = raw.strip_suffix("/>") {
        let name = start[1..].split_ascii_whitespace().next().unwrap();
        format!("{start}>{content}</{name}>")
    } else {
        let open_end = n
            .children()
            .next()
            .map(|c| c.range().start - range.start)
            .unwrap_or_else(|| raw.rfind("</").unwrap());
        format!(
            "{}{content}{}",
            &raw[..open_end],
            &raw[raw.rfind("</").unwrap()..]
        )
    };
    let mut out = xml.to_owned();
    out.replace_range(range, &replacement);
    out
}

pub fn append(xml: &str, new: &str) -> Result<String, String> {
    let tree = parse(xml)?;
    let root = tree.root_element();
    let raw = root.children().map(|n| &xml[n.range()]).collect::<String>();
    Ok(inner(xml, root, &(raw + new)))
}

pub fn rel_path(part: &str) -> String {
    match part.rsplit_once('/') {
        Some((dir, name)) => format!("{dir}/_rels/{name}.rels"),
        None => format!("_rels/{part}.rels"),
    }
}

pub fn target(source: &str, rels: &str, kind: &str) -> Result<Option<String>, String> {
    let tree = parse(rels)?;
    let Some(r) = children(tree.root_element()).find(|n| {
        n.attribute("Type")
            .is_some_and(|v| v.ends_with(&format!("/{kind}")))
    }) else {
        return Ok(None);
    };
    if r.attribute("TargetMode") == Some("External") {
        return Err(format!("模板部件 {kind} 必须内嵌"));
    }
    let dest = r.attribute("Target").ok_or("模板部件缺少目标")?;
    Ok(Some(part_path(source, dest)?))
}

fn part_path(source: &str, dest: &str) -> Result<String, String> {
    let mut segs = Vec::new();
    if !dest.starts_with('/') {
        if let Some((dir, _)) = source.rsplit_once('/') {
            segs.extend(dir.split('/'));
        }
    }
    for s in dest.split('/') {
        match s {
            "" | "." => (),
            ".." => {
                segs.pop().ok_or("部件路径无效")?;
            }
            s => segs.push(s),
        }
    }
    Ok(segs.join("/"))
}

fn relationship_ids(document: &str) -> Result<std::collections::HashSet<String>, String> {
    let tree = parse(document)?;
    let strict_r = super::Format { strict: true }.uri(R);
    Ok(tree
        .descendants()
        .flat_map(|n| n.attributes())
        .filter(|a| {
            a.namespace() == Some(R)
                || a.namespace() == Some(strict_r.as_str())
                || a.namespace() == Some("urn:schemas-microsoft-com:office:office")
                    && a.name() == "relid"
        })
        .map(|a| a.value().to_owned())
        .collect())
}

// 从新主文档出发保留其实际依赖。页眉与样文可以共用同一图片，因此不能按旧媒体文件名删除。
pub fn retain_document(parts: &mut Parts, main: &str) -> Result<(), String> {
    use std::collections::{HashMap, HashSet};
    let mut explicit = HashMap::from([(main.to_owned(), relationship_ids(&xml(parts, main)?)?)]);
    // Word 设置隐式引用脚注/尾注的分隔符。样文的普通注释及其独占媒体不属于新正文。
    let main_rels = xml(parts, &rel_path(main))?;
    for (kind, tag) in [("footnotes", "footnote"), ("endnotes", "endnote")] {
        if let Some(path) = target(main, &main_rels, kind)? {
            let old = xml(parts, &path)?;
            let doc = parse(&old)?;
            let root = doc.root_element();
            let separators = children(root)
                .filter(|&n| {
                    super::word_tag(n, tag)
                        && matches!(
                            super::styles::attr(n, "type"),
                            Some("separator" | "continuationSeparator" | "continuationNotice")
                        )
                })
                .map(|n| &old[n.range()])
                .collect::<String>();
            let clean = inner(&old, root, &separators);
            explicit.insert(path.clone(), relationship_ids(&clean)?);
            parts.insert(path, clean.into_bytes());
        }
    }
    let mut keep = HashSet::from(["[Content_Types].xml".to_owned()]);
    let mut queue = vec![String::new()];
    while let Some(source) = queue.pop() {
        let path = if source.is_empty() {
            "_rels/.rels".into()
        } else {
            rel_path(&source)
        };
        if !parts.contains_key(&path) {
            continue;
        }
        keep.insert(path.clone());
        let rels = xml(parts, &path)?;
        let doc = parse(&rels)?;
        let root = doc.root_element();
        let mut retained = String::new();
        let mut changed = false;
        for rel in children(root) {
            let kind = rel
                .attribute("Type")
                .unwrap_or("")
                .rsplit('/')
                .next()
                .unwrap_or("");
            let implicit = matches!(
                kind,
                "styles"
                    | "stylesWithEffects"
                    | "settings"
                    | "webSettings"
                    | "numbering"
                    | "fontTable"
                    | "footnotes"
                    | "endnotes"
                    | "theme"
                    | "themeOverride"
            );
            if source.is_empty() && kind != "officeDocument"
                || explicit.get(&source).is_some_and(|ids| {
                    !(source == main && implicit)
                        && !rel.attribute("Id").is_some_and(|id| ids.contains(id))
                })
            {
                changed = true;
                continue;
            }
            if rel.attribute("TargetMode") != Some("External") {
                let target =
                    part_path(&source, rel.attribute("Target").ok_or("模板关系缺少目标")?)?;
                if !parts.contains_key(&target) {
                    return Err(format!("模板缺少关联部件 {target}"));
                }
                if keep.insert(target.clone()) {
                    queue.push(target);
                }
            }
            retained.push_str(&rels[rel.range()]);
        }
        // 有效页眉、样式等的关系文件也保留原始编码和空白。
        if changed {
            parts.insert(path, inner(&rels, root, &retained).into_bytes());
        }
    }
    parts.retain(|name, _| keep.contains(name));
    let types = xml(parts, "[Content_Types].xml")?;
    let doc = parse(&types)?;
    let root = doc.root_element();
    let entries = children(root)
        .filter(|n| {
            n.attribute("PartName")
                .is_none_or(|p| keep.contains(p.trim_start_matches('/')))
        })
        .map(|n| &types[n.range()])
        .collect::<String>();
    parts.insert(
        "[Content_Types].xml".into(),
        inner(&types, root, &entries).into_bytes(),
    );
    Ok(())
}

pub struct Relations {
    pub xml: String,
    pub(super) format: super::Format,
    used: std::collections::HashSet<String>,
    extra: String,
    next: usize,
}
impl Relations {
    pub(super) fn new(xml: String, format: super::Format) -> Result<Self, String> {
        let tree = parse(&xml)?;
        let used = children(tree.root_element())
            .filter_map(|n| n.attribute("Id").map(str::to_owned))
            .collect();
        Ok(Self {
            xml,
            used,
            format,
            extra: String::new(),
            next: 1,
        })
    }
    pub fn add(&mut self, kind: &str, target: &str, external: bool) -> String {
        let id = loop {
            let id = format!("rPostil{}", self.next);
            self.next += 1;
            if self.used.insert(id.clone()) {
                break id;
            }
        };
        let mode = if external {
            " TargetMode=\"External\""
        } else {
            ""
        };
        self.extra.push_str(&format!(
            r#"<Relationship xmlns="{REL}" Id="{id}" Type="{}/{kind}" Target="{}"{mode}/>"#,
            self.format.uri(R),
            escape(target)
        ));
        id
    }
    pub fn finish(self) -> Result<String, String> {
        append(&self.xml, &self.extra)
    }
}

pub fn declare(ct: &mut String, path: &str, mime: &str) -> Result<(), String> {
    let name = format!("/{path}");
    if children(parse(ct)?.root_element()).any(|n| n.attribute("PartName") == Some(&name)) {
        return Ok(());
    }
    *ct = append(
        ct,
        &format!(
            r#"<Override xmlns="{CT}" PartName="{}" ContentType="{mime}"/>"#,
            escape(&name)
        ),
    )?;
    Ok(())
}

pub fn empty_rels() -> String {
    format!(r#"<Relationships xmlns="{REL}"/>"#)
}
pub fn blank() -> Parts {
    let mut parts = Parts::new();
    parts.insert("[Content_Types].xml".into(), format!(r#"<Types xmlns="{CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"#).into_bytes());
    parts.insert("_rels/.rels".into(),format!(r#"<Relationships xmlns="{REL}"><Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/></Relationships>"#).into_bytes());
    parts.insert("word/document.xml".into(),format!(r#"<w:document xmlns:w="{W}"><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>"#).into_bytes());
    parts
}
