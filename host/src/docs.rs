//! 读取文档：编码识别（BOM → UTF-8 → chardetng 猜测）、换行符识别、按扩展名区分文档类型
use encoding_rs::Encoding;
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

pub const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocData {
    pub path: String,
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    /// 有无法解码的字节（显示为 �）
    pub lossy: bool,
    pub eol: String,
    pub size: u64,
    pub mtime: u64,
    /// markdown | mermaid | code
    pub kind: String,
    /// kind = code 时的高亮语言
    pub lang: String,
    pub readonly: bool,
}

/// (扩展名, 类型, 语言, 只读)
const TYPES: &[(&str, &str, &str, bool)] = &[
    ("md", "markdown", "", false),
    ("markdown", "markdown", "", false),
    ("mdown", "markdown", "", false),
    ("mkd", "markdown", "", false),
    ("mkdn", "markdown", "", false),
    ("mdx", "markdown", "", true),
    ("mmd", "mermaid", "", false),
    ("mermaid", "mermaid", "", false),
    ("dot", "code", "dot", false),
    ("gv", "code", "dot", false),
    ("csv", "code", "plaintext", false),
    ("tsv", "code", "plaintext", false),
    ("json", "code", "json", false),
    ("yaml", "code", "yaml", false),
    ("yml", "code", "yaml", false),
    ("log", "code", "plaintext", false),
    ("txt", "code", "plaintext", false),
];

pub fn kind_of(path: &Path) -> (&'static str, &'static str, bool) {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    TYPES
        .iter()
        .find(|t| t.0 == ext)
        .map(|t| (t.1, t.2, t.3))
        .unwrap_or(("markdown", "", false))
}

pub fn is_supported(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    TYPES.iter().any(|t| t.0 == ext)
}

pub fn read_doc(path: &str, forced: Option<&str>) -> Result<DocData, String> {
    let p = Path::new(path);
    let meta = fs::metadata(p).map_err(|e| io_msg(&e))?;
    if meta.is_dir() {
        return Err("这是一个文件夹".into());
    }
    if meta.len() > MAX_BYTES {
        return Err(format!("文件太大（{} MB），超过 {} MB 的上限", meta.len() / 1024 / 1024, MAX_BYTES / 1024 / 1024));
    }
    let bytes = read_retry(p).map_err(|e| io_msg(&e))?;
    let d = decode(&bytes, forced);
    let (kind, lang, readonly) = kind_of(p);
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    Ok(DocData {
        path: path.to_string(),
        eol: detect_eol(&d.text).into(),
        text: d.text,
        encoding: d.name,
        bom: d.bom,
        lossy: d.lossy,
        size: meta.len(),
        mtime,
        kind: kind.into(),
        lang: lang.into(),
        readonly,
    })
}

/// 文件被占用（例如 AI 工具正在写入）时有限次重试：12 次、间隔 50ms（F6-01）
fn read_retry(p: &Path) -> std::io::Result<Vec<u8>> {
    let mut last = None;
    for _ in 0..12 {
        match fs::read(p) {
            Ok(b) => return Ok(b),
            Err(e) => {
                let busy = matches!(e.raw_os_error(), Some(32) | Some(33)) || e.kind() == std::io::ErrorKind::PermissionDenied;
                if !busy {
                    return Err(e);
                }
                last = Some(e);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    Err(last.unwrap())
}

fn io_msg(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "文件不存在".into(),
        std::io::ErrorKind::PermissionDenied => "没有权限读取，或文件正被其他程序独占".into(),
        _ => e.to_string(),
    }
}

pub struct Decoded {
    pub text: String,
    pub name: String,
    pub bom: bool,
    pub lossy: bool,
}

/// 状态栏可选的编码：(显示名, WHATWG 标签)
pub const ENCODINGS: &[(&str, &str)] = &[
    ("UTF-8", "utf-8"),
    ("UTF-16 LE", "utf-16le"),
    ("UTF-16 BE", "utf-16be"),
    ("GBK", "gbk"),
    ("GB18030", "gb18030"),
    ("Big5", "big5"),
    ("Shift_JIS", "shift_jis"),
    ("EUC-KR", "euc-kr"),
    ("Windows-1252", "windows-1252"),
];

fn display_name(enc: &'static Encoding) -> String {
    ENCODINGS
        .iter()
        .find(|(_, l)| Encoding::for_label(l.as_bytes()) == Some(enc))
        .map(|(n, _)| n.to_string())
        .unwrap_or_else(|| enc.name().to_string())
}

pub fn decode(bytes: &[u8], forced: Option<&str>) -> Decoded {
    let bom = Encoding::for_bom(bytes);
    if let Some(name) = forced {
        let label = ENCODINGS.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, l)| *l).unwrap_or(name);
        if let Some(enc) = Encoding::for_label(label.trim().as_bytes()) {
            let (body, has_bom) = match bom {
                Some((b, n)) if b == enc => (&bytes[n..], true),
                _ => (bytes, false),
            };
            let (text, lossy) = enc.decode_without_bom_handling(body);
            return Decoded { text: text.into_owned(), name: display_name(enc), bom: has_bom, lossy };
        }
    }
    if let Some((enc, n)) = bom {
        let (text, lossy) = enc.decode_without_bom_handling(&bytes[n..]);
        return Decoded { text: text.into_owned(), name: display_name(enc), bom: true, lossy };
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Decoded { text: s.to_string(), name: "UTF-8".into(), bom: false, lossy: false };
    }
    let mut det = chardetng::EncodingDetector::new();
    det.feed(bytes, true);
    let enc = det.guess(None, true);
    let (text, lossy) = enc.decode_without_bom_handling(bytes);
    Decoded { text: text.into_owned(), name: display_name(enc), bom: false, lossy }
}

pub fn detect_eol(text: &str) -> &'static str {
    let b = text.as_bytes();
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\r' if i + 1 < b.len() && b[i + 1] == b'\n' => {
                crlf += 1;
                i += 1;
            }
            b'\r' => cr += 1,
            b'\n' => lf += 1,
            _ => {}
        }
        i += 1;
    }
    match (crlf > 0, lf > 0, cr > 0) {
        (false, false, false) => if cfg!(windows) { "CRLF" } else { "LF" },
        (true, false, false) => "CRLF",
        (false, true, false) => "LF",
        (false, false, true) => "CR",
        _ => "Mixed",
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

/// 工作区起始页用：列出文件夹第一层的子文件夹和受支持的文件
pub fn list_dir(path: &str) -> Result<Vec<DirEntry>, String> {
    let rd = fs::read_dir(path).map_err(|e| io_msg(&e))?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }
        let p = e.path();
        let dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !dir && !is_supported(&p) {
            continue;
        }
        out.push(DirEntry { name, path: crate::cli::path_string(&p), dir });
        if out.len() >= 1000 {
            break;
        }
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_and_bom() {
        let d = decode("# 标题\r\n正文".as_bytes(), None);
        assert_eq!(d.name, "UTF-8");
        assert!(!d.bom);
        let mut b = vec![0xEF, 0xBB, 0xBF];
        b.extend_from_slice("中文".as_bytes());
        let d = decode(&b, None);
        assert_eq!(d.name, "UTF-8");
        assert!(d.bom);
        assert_eq!(d.text, "中文");
    }

    #[test]
    fn utf16() {
        let mut b = vec![0xFF, 0xFE];
        for u in "批注".encode_utf16() {
            b.extend_from_slice(&u.to_le_bytes());
        }
        let d = decode(&b, None);
        assert_eq!(d.name, "UTF-16 LE");
        assert_eq!(d.text, "批注");
    }

    #[test]
    fn gbk_detected() {
        let (b, _, _) = encoding_rs::GBK.encode("# 迁移方案\r\n\r\n切换窗口安排在周六凌晨，预计停机三十分钟，期间只读服务可用。\r\n");
        let d = decode(&b, None);
        assert!(d.name == "GBK" || d.name == "GB18030", "{}", d.name);
        assert!(d.text.contains("预计停机"));
        assert!(!d.lossy);
        assert_eq!(detect_eol(&d.text), "CRLF");
    }

    #[test]
    fn forced_reencode() {
        let (b, _, _) = encoding_rs::BIG5.encode("繁體中文測試");
        let d = decode(&b, Some("Big5"));
        assert_eq!(d.name, "Big5");
        assert_eq!(d.text, "繁體中文測試");
        let d = decode("abc".as_bytes(), Some("UTF-16 LE"));
        assert_eq!(d.name, "UTF-16 LE");
    }

    #[test]
    fn eol() {
        assert_eq!(detect_eol("a\nb\n"), "LF");
        assert_eq!(detect_eol("a\r\nb\r\n"), "CRLF");
        assert_eq!(detect_eol("a\r\nb\n"), "Mixed");
    }

    #[test]
    fn kinds() {
        assert_eq!(kind_of(Path::new("a.MD")).0, "markdown");
        assert_eq!(kind_of(Path::new("a.mdx")).2, true);
        assert_eq!(kind_of(Path::new("flow.mmd")).0, "mermaid");
        assert_eq!(kind_of(Path::new("d.json")), ("code", "json", false));
        assert!(!is_supported(Path::new("a.exe")));
    }
}
