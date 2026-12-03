use super::{
    escape,
    package::{self, Parts, Relations},
    R, W,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Block {
    Paragraph {
        style: String,
        runs: Vec<Run>,
        list: Option<List>,
        bookmark: Option<u32>,
        #[serde(default)]
        center: bool,
    },
    Table {
        rows: Vec<Vec<Cell>>,
        #[serde(default)]
        header: bool,
    },
    Attribution { text: String },
}
#[derive(Deserialize)]
pub struct List {
    pub id: usize,
    level: usize,
    levels: Vec<ListLevel>,
}
#[derive(Deserialize)]
struct ListLevel {
    ordered: bool,
    start: i32,
}
#[derive(Deserialize)]
pub struct Cell {
    span: u32,
    merge: Option<String>,
    blocks: Vec<Block>,
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Run {
    Text {
        text: String,
        #[serde(default)]
        bold: bool,
        #[serde(default)]
        italic: bool,
        #[serde(default)]
        strike: bool,
        #[serde(default)]
        highlight: bool,
        #[serde(default)]
        code: bool,
        vertical: Option<String>,
        link: Option<String>,
    },
    Image {
        data: String,
        width: f64,
        height: f64,
        alt: String,
        link: Option<String>,
    },
    Math {
        xml: String,
    },
}

pub struct Writer<'a> {
    pub styles: &'a HashMap<String, String>,
    pub parts: &'a mut Parts,
    pub rels: &'a mut Relations,
    pub types: &'a mut String,
    pub dir: &'a str,
    pub abstract_id: usize,
    pub num_id: usize,
    pub abstracts: String,
    pub numbers: String,
    pub lists: HashMap<usize, usize>,
    pub drawing: u32,
    pub height: u32,
}

impl Writer<'_> {
    fn numbering(&mut self, list: &List) -> usize {
        if let Some(&n) = self.lists.get(&list.id) {
            return n;
        }
        self.abstract_id += 1;
        self.num_id += 1;
        let abs = self.abstract_id;
        let id = self.num_id;
        self.abstracts.push_str(&format!(r#"<w:abstractNum xmlns:w="{W}" w:abstractNumId="{abs}"><w:multiLevelType w:val="multilevel"/>"#));
        for (level, spec) in list.levels.iter().take(9).enumerate() {
            let (fmt, label) = if spec.ordered {
                ("decimal", format!("%{}.", level + 1))
            } else {
                ("bullet", "•".into())
            };
            let indent = 360 * (level + 1);
            self.abstracts.push_str(&format!(r#"<w:lvl w:ilvl="{level}"><w:start w:val="{}"/><w:numFmt w:val="{fmt}"/><w:lvlText w:val="{label}"/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="{indent}"/></w:tabs><w:ind w:left="{indent}" w:hanging="240"/></w:pPr></w:lvl>"#,spec.start));
        }
        self.abstracts.push_str("</w:abstractNum>");
        self.numbers.push_str(&format!(
            r#"<w:num xmlns:w="{W}" w:numId="{id}"><w:abstractNumId w:val="{abs}"/></w:num>"#
        ));
        self.lists.insert(list.id, id);
        id
    }

    fn hyperlink(&mut self, target: Option<&str>) -> Option<String> {
        let target = target?;
        if let Some(anchor) = target.strip_prefix('#') {
            let id = anchor.strip_prefix("PostilHeading")?.parse::<u32>().ok()?;
            return Some(format!(r#"w:anchor="PostilHeading{id}""#));
        }
        if ["http://", "https://", "mailto:"]
            .iter()
            .any(|scheme| target.to_ascii_lowercase().starts_with(scheme))
        {
            let id = self.rels.add("hyperlink", target, true);
            return Some(format!(r#"r:id="{id}""#));
        }
        None
    }

    fn run(&mut self, run: &Run, width: u32) -> Result<String, String> {
        match run {
            Run::Text {
                text,
                bold,
                italic,
                strike,
                highlight,
                code,
                vertical,
                link,
            } => {
                let mut pr = String::new();
                if *code {
                    pr.push_str(r#"<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>"#);
                }
                if *bold {
                    pr.push_str("<w:b/>");
                }
                if *italic {
                    pr.push_str("<w:i/>");
                }
                if *strike {
                    pr.push_str("<w:strike/>");
                }
                let destination = self.hyperlink(link.as_deref());
                if destination.is_some() {
                    pr.push_str(r#"<w:color w:val="245884"/>"#);
                }
                if *highlight {
                    pr.push_str(r#"<w:highlight w:val="yellow"/>"#);
                }
                if destination.is_some() {
                    pr.push_str(r#"<w:u w:val="single"/>"#);
                }
                if let Some(v @ ("superscript" | "subscript")) = vertical.as_deref() {
                    pr.push_str(&format!(r#"<w:vertAlign w:val="{v}"/>"#));
                }
                let mut out = format!("<w:r><w:rPr>{pr}</w:rPr>");
                for (i, line) in text.split('\n').enumerate() {
                    if i > 0 {
                        out.push_str("<w:br/>");
                    }
                    for (j, t) in line.split('\t').enumerate() {
                        if j > 0 {
                            out.push_str("<w:tab/>");
                        }
                        if !t.is_empty() {
                            out.push_str(&format!(
                                r#"<w:t xml:space="preserve">{}</w:t>"#,
                                escape(t)
                            ));
                        }
                    }
                }
                out.push_str("</w:r>");
                if let Some(attr) = destination {
                    out = format!(r#"<w:hyperlink {attr}>{out}</w:hyperlink>"#);
                }
                Ok(out)
            }
            Run::Math { xml } => {
                let tree = package::parse(xml)?;
                if !tree.root_element().has_tag_name((super::M, "oMath"))
                    || tree
                        .descendants()
                        .filter(|n| n.is_element())
                        .any(|n| n.tag_name().namespace() != Some(super::M))
                {
                    return Err("Office 数学公式格式无效".into());
                }
                Ok(xml.clone())
            }
            Run::Image {
                data,
                width: w,
                height: h,
                alt,
                link,
            } => {
                let bytes = STANDARD
                    .decode(
                        data.strip_prefix("data:image/png;base64,")
                            .ok_or("图像格式错误")?,
                    )
                    .map_err(|e| e.to_string())?;
                if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || !(*w > 0.0 && *h > 0.0) {
                    return Err("图像数据无效".into());
                }
                let (name, part) = loop {
                    self.drawing = self.drawing.checked_add(1).ok_or("图像编号超出上限")?;
                    let name = format!("media/postil-{}.png", self.drawing);
                    let part = format!("{}{name}", self.dir);
                    if !self.parts.contains_key(&part) {
                        break (name, part);
                    }
                };
                let id = self.rels.add("image", &name, false);
                package::declare(self.types, &part, "image/png")?;
                self.parts.insert(part, bytes);
                let scale = 9525f64
                    .min(f64::from(width) * 635.0 / w)
                    .min(f64::from(self.height) * 635.0 / h);
                let (cx, cy) = (
                    (w * scale).round().max(1.0) as u64,
                    (h * scale).round().max(1.0) as u64,
                );
                let n = self.drawing;
                let drawing = format!(
                    r#"<w:r><w:drawing><wp:inline><wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{n}" name="Picture {n}" descr="{}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Picture {n}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="{id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"#,
                    escape(alt)
                );
                Ok(match self.hyperlink(link.as_deref()) {
                    Some(attr) => format!("<w:hyperlink {attr}>{drawing}</w:hyperlink>"),
                    None => drawing,
                })
            }
        }
    }
    pub fn blocks(&mut self, blocks: &[Block], width: u32) -> Result<String, String> {
        let mut out = String::new();
        for block in blocks {
            match block {
                Block::Paragraph {
                    style,
                    runs,
                    list,
                    bookmark,
                    center,
                } => {
                    let id = self.styles.get(style).unwrap_or(&self.styles["Normal"]);
                    out.push_str(&format!(
                        r#"<w:p><w:pPr><w:pStyle w:val="{}"/>"#,
                        escape(id)
                    ));
                    if let Some(list) = list {
                        let num = self.numbering(list);
                        out.push_str(&format!(
                            r#"<w:numPr><w:ilvl w:val="{}"/><w:numId w:val="{num}"/></w:numPr>"#,
                            list.level.min(8)
                        ));
                    }
                    if *center {
                        out.push_str(r#"<w:jc w:val="center"/>"#);
                    }
                    out.push_str("</w:pPr>");
                    if let Some(n) = bookmark {
                        out.push_str(&format!(
                            r#"<w:bookmarkStart w:id="{n}" w:name="PostilHeading{n}"/>"#
                        ));
                    }
                    for r in runs {
                        out.push_str(&self.run(r, width)?);
                    }
                    if let Some(n) = bookmark {
                        out.push_str(&format!(r#"<w:bookmarkEnd w:id="{n}"/>"#));
                    }
                    out.push_str("</w:p>");
                }
                Block::Attribution { text } => {
                    out.push_str(&format!(
                        r#"<w:p><w:pPr><w:spacing w:before="160"/></w:pPr><w:r><w:rPr><w:color w:val="64748B"/><w:sz w:val="18"/></w:rPr><w:t>{}</w:t></w:r></w:p>"#,
                        escape(text)
                    ));
                }
                Block::Table { rows, header } => {
                    let cols = rows
                        .iter()
                        .map(|row| row.iter().map(|c| c.span.clamp(1, 1000)).sum::<u32>())
                        .max()
                        .unwrap_or_default();
                    if cols == 0 {
                        continue;
                    }
                    let col = (width / cols).max(1);
                    let grid = format!(r#"<w:gridCol w:w="{col}"/>"#).repeat(cols as usize);
                    out.push_str(&format!(r#"<w:tbl><w:tblPr><w:tblStyle w:val="{}"/><w:tblW w:w="5000" w:type="pct"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>{grid}</w:tblGrid>"#,escape(&self.styles["TableGrid"])));
                    for (i, row) in rows.iter().enumerate() {
                        out.push_str("<w:tr>");
                        if *header && i == 0 {
                            out.push_str("<w:trPr><w:tblHeader/></w:trPr>");
                        }
                        for cell in row {
                            let span = cell.span.clamp(1, 1000);
                            let cell_width = col * span;
                            out.push_str(&format!(
                                r#"<w:tc><w:tcPr><w:tcW w:w="{cell_width}" w:type="dxa"/>"#
                            ));
                            if span > 1 {
                                out.push_str(&format!(r#"<w:gridSpan w:val="{span}"/>"#));
                            }
                            if let Some(m @ ("restart" | "continue")) = cell.merge.as_deref() {
                                out.push_str(&format!(r#"<w:vMerge w:val="{m}"/>"#));
                            }
                            out.push_str("</w:tcPr>");
                            out.push_str(
                                &self
                                    .blocks(&cell.blocks, cell_width.saturating_sub(180).max(1))?,
                            );
                            if !matches!(cell.blocks.last(), Some(Block::Paragraph { .. })) {
                                out.push_str("<w:p/>");
                            }
                            out.push_str("</w:tc>");
                        }
                        out.push_str("</w:tr>");
                    }
                    out.push_str("</w:tbl>");
                }
            }
        }
        Ok(out)
    }
}
pub fn namespaces() -> [(&'static str, &'static str); 6] {
    [
        ("w", W),
        ("r", R),
        ("a", "http://schemas.openxmlformats.org/drawingml/2006/main"),
        (
            "pic",
            "http://schemas.openxmlformats.org/drawingml/2006/picture",
        ),
        (
            "wp",
            "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
        ),
        ("m", super::M),
    ]
}
