//! 读写文档：编码识别（BOM → UTF-8 → chardetng 猜测）、换行符识别、按扩展名区分文档类型；
//! 保存时按原编码写出、检查磁盘上的文件是否已被外部修改、原子替换（F3-04、F3-06）
use encoding_rs::{EncoderResult, Encoding, GB18030, GBK, UTF_16BE, UTF_16LE, UTF_8};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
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
    /// 文件内容的指纹（字节数 + FNV-1a）：保存前据此判断磁盘上的文件有没有被外部修改
    pub hash: String,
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
    let mtime = mtime_of(&meta);
    let hash = hash_bytes(&bytes);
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
        hash,
    })
}

fn mtime_of(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 文件内容的指纹：字节数 + FNV-1a 64 位。只用来判断内容有没有变，不用于安全目的
pub fn hash_bytes(b: &[u8]) -> String {
    format!("{}-{:016x}", b.len(), crate::util::fnv64(b))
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

fn io_msg(e: &io::Error) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => "文件不存在".into(),
        io::ErrorKind::PermissionDenied => "没有权限读取，或文件正被其他程序独占".into(),
        _ => e.to_string(),
    }
}

fn save_io_msg(e: &io::Error) -> String {
    match e.raw_os_error() {
        Some(32) | Some(33) | Some(1175) => "文件正被其他程序占用，暂时无法保存，请稍后再试".into(),
        Some(5) => "没有权限写入这个文件".into(),
        Some(112) => "磁盘空间不足".into(),
        _ if e.kind() == io::ErrorKind::PermissionDenied => "没有权限写入这个文件".into(),
        _ if e.kind() == io::ErrorKind::NotFound => "所在的文件夹不存在".into(),
        _ => format!("保存失败：{e}"),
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

/// 编码的显示名 → encoding_rs 的编码
fn encoding_of(name: &str) -> Option<&'static Encoding> {
    let label = ENCODINGS.iter().find(|(n, _)| n.eq_ignore_ascii_case(name.trim())).map(|(_, l)| *l).unwrap_or(name);
    Encoding::for_label(label.trim().as_bytes())
}

/// 把文本按指定编码写成字节：返回 (字节, 实际使用的编码的显示名, 是否写了 BOM)。
/// - UTF-8 按需加 BOM；UTF-16 自己编码（encoding_rs 按 WHATWG 规范不输出 UTF-16）
/// - 其他编码遇到写不出的字符（如 GBK 里的 emoji）时报错并列出这些字符，不悄悄替换成 `&#NNNN;`；
///   GBK 写不出的字符先改用 GB18030 试一次（GB18030 是 GBK 的超集，GBK 能写的字符两者字节相同）
pub fn encode(text: &str, encoding: &str, bom: bool) -> Result<(Vec<u8>, String, bool), String> {
    let enc = encoding_of(encoding).ok_or_else(|| format!("不支持的编码：{encoding}"))?;
    if enc == UTF_8 {
        let mut out = Vec::with_capacity(text.len() + 3);
        if bom {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(text.as_bytes());
        return Ok((out, "UTF-8".into(), bom));
    }
    if enc == UTF_16LE || enc == UTF_16BE {
        let le = enc == UTF_16LE;
        let mut out = Vec::with_capacity(text.len() * 2 + 2);
        if bom {
            out.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
        }
        for u in text.encode_utf16() {
            out.extend_from_slice(&if le { u.to_le_bytes() } else { u.to_be_bytes() });
        }
        return Ok((out, display_name(enc), bom));
    }
    let (bytes, _, bad) = enc.encode(text);
    if !bad {
        return Ok((bytes.into_owned(), display_name(enc), false));
    }
    if enc == GBK {
        let (b2, _, bad2) = GB18030.encode(text);
        if !bad2 {
            return Ok((b2.into_owned(), display_name(GB18030), false));
        }
    }
    Err(unmappable_msg(text, enc))
}

/// 列出写不出的字符（最多 5 个，去重）和第一个所在的行
fn unmappable_msg(text: &str, enc: &'static Encoding) -> String {
    let mut encoder = enc.new_encoder();
    let mut buf = vec![0u8; 64 * 1024];
    let mut pos = 0;
    let mut chars: Vec<char> = Vec::new();
    let mut first_line = 0;
    while pos < text.len() {
        let (res, read, _) = encoder.encode_from_utf8_without_replacement(&text[pos..], &mut buf, true);
        let start = pos;
        pos += read;
        match res {
            EncoderResult::InputEmpty => break,
            EncoderResult::OutputFull => continue,
            EncoderResult::Unmappable(c) => {
                if chars.is_empty() {
                    first_line = text[..start + read].matches('\n').count() + 1;
                }
                if !chars.contains(&c) {
                    chars.push(c);
                }
                if chars.len() >= 5 {
                    break;
                }
            }
        }
    }
    let list: Vec<String> = chars.iter().map(|c| format!("“{c}”")).collect();
    format!("有字符无法用 {} 保存：{}（第一个在第 {} 行）。可以把编码转换为 UTF-8 后再保存。", display_name(enc), list.join(""), first_line)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveReq {
    pub path: String,
    /// 要写出的全文（换行符已经是要写进文件的样子）
    pub text: String,
    /// 编码的显示名，如 “UTF-8”“GBK”
    pub encoding: String,
    #[serde(default)]
    pub bom: bool,
    /// 编辑所基于的磁盘版本的指纹。和磁盘上现在的内容不一致就不写，返回冲突（F3-04）；None 表示新文件或另存为
    #[serde(default)]
    pub expect: Option<String>,
    /// 用户确认覆盖：不再检查
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRes {
    /// saved：已保存；modified：磁盘上的文件已被外部修改，没有写；deleted：磁盘上的文件已被删除或移走，没有写
    pub status: &'static str,
    pub hash: String,
    pub mtime: u64,
    pub size: u64,
    pub encoding: String,
    pub bom: bool,
}

pub fn save_doc(req: &SaveReq) -> Result<SaveRes, String> {
    let p = Path::new(&req.path);
    let refused = |status| SaveRes { status, hash: String::new(), mtime: 0, size: 0, encoding: req.encoding.clone(), bom: req.bom };
    if !req.force {
        if let Some(expect) = &req.expect {
            match read_retry(p) {
                Ok(b) if hash_bytes(&b) != *expect => return Ok(refused("modified")),
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(refused("deleted")),
                Err(e) => return Err(io_msg(&e)),
            }
        }
    }
    let (bytes, encoding, bom) = encode(&req.text, &req.encoding, req.bom)?;
    write_doc_file(p, &bytes)?;
    let mtime = fs::metadata(p).map(|m| mtime_of(&m)).unwrap_or(0);
    Ok(SaveRes { status: "saved", hash: hash_bytes(&bytes), mtime, size: bytes.len() as u64, encoding, bom })
}

pub const READONLY_MSG: &str = "文件是只读的，不能覆盖。可以用“另存为”保存到别处";

/// 写文档：同一文件夹里写临时文件 → 刷盘 → 替换原文件（§6.2）。失败时原文件保持不变。
/// Windows 上用 ReplaceFileW 替换，保留原文件的创建时间、属性和访问权限；符号链接写到它指向的文件
pub fn write_doc_file(path: &Path, data: &[u8]) -> Result<(), String> {
    let target = match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => fs::canonicalize(path).map_err(|e| io_msg(&e))?,
        _ => path.to_path_buf(),
    };
    let exists = match fs::metadata(&target) {
        Ok(m) if m.is_dir() => return Err("这是一个文件夹".into()),
        Ok(m) if m.permissions().readonly() => return Err(READONLY_MSG.into()),
        Ok(_) => true,
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(io_msg(&e)),
    };
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    if !dir.is_dir() {
        return Err("所在的文件夹不存在".into());
    }
    let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // 以点开头、带 .postil- 和 .tmp：文件监视（F6）据此忽略
    let tmp = dir.join(format!(".{name}.postil-{}.tmp", crate::util::now_ms() % 1_000_000));
    let written = File::create(&tmp).and_then(|mut f| {
        f.write_all(data)?;
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(save_io_msg(&e));
    }
    let r = if exists { replace_file(&target, &tmp) } else { fs::rename(&tmp, &target) };
    if let Err(e) = r {
        // 原文件已经不在了（ReplaceFileW 的少数失败情形）就保留临时文件，不丢内容
        if target.exists() || !exists {
            let _ = fs::remove_file(&tmp);
            return Err(save_io_msg(&e));
        }
        return Err(format!("{}。内容已写到临时文件：{}", save_io_msg(&e), tmp.display()));
    }
    Ok(())
}

#[cfg(windows)]
fn replace_file(target: &Path, tmp: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, REPLACEFILE_IGNORE_MERGE_ERRORS};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (a, b) = (wide(target), wide(tmp));
    let mut last = None;
    for _ in 0..10 {
        let ok = unsafe { ReplaceFileW(a.as_ptr(), b.as_ptr(), std::ptr::null(), REPLACEFILE_IGNORE_MERGE_ERRORS, std::ptr::null(), std::ptr::null()) };
        if ok != 0 {
            return Ok(());
        }
        let e = io::Error::last_os_error();
        last = Some(e);
        // 被其他程序（杀毒、索引、AI 工具）短暂占用：稍等重试
        if matches!(last.as_ref().and_then(|e| e.raw_os_error()), Some(5) | Some(32) | Some(33) | Some(1175)) {
            std::thread::sleep(Duration::from_millis(30));
            continue;
        }
        break;
    }
    // ReplaceFileW 不可用（如部分网络盘）时退回普通的替换式改名
    for _ in 0..5 {
        let ok = unsafe { MoveFileExW(b.as_ptr(), a.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) };
        if ok != 0 {
            return Ok(());
        }
        last = Some(io::Error::last_os_error());
        std::thread::sleep(Duration::from_millis(30));
    }
    Err(last.unwrap_or_else(|| io::Error::other("替换文件失败")))
}

#[cfg(not(windows))]
fn replace_file(target: &Path, tmp: &Path) -> io::Result<()> {
    if let Ok(m) = fs::metadata(target) {
        let _ = fs::set_permissions(tmp, m.permissions());
    }
    fs::rename(tmp, target)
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
    fn encode_keeps_encoding_and_bom() {
        let (b, n, bom) = encode("中文\r\n", "UTF-8", true).unwrap();
        assert_eq!((&b[..3], n.as_str(), bom), (&[0xEF, 0xBB, 0xBF][..], "UTF-8", true));
        assert_eq!(decode(&b, None).text, "中文\r\n");
        for (name, le) in [("UTF-16 LE", true), ("UTF-16 BE", false)] {
            let (b, n, _) = encode("批注 a", name, true).unwrap();
            assert_eq!(n, name);
            assert_eq!(&b[..2], if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            let d = decode(&b, None);
            assert_eq!((d.text.as_str(), d.name.as_str(), d.bom), ("批注 a", name, true));
        }
        // GBK：解码再编码，字节不变
        let (orig, _, _) = encoding_rs::GBK.encode("# 迁移方案\r\n预计停机三十分钟。\r\n");
        let d = decode(&orig, Some("GBK"));
        let (b, n, _) = encode(&d.text, "GBK", false).unwrap();
        assert_eq!((b.as_slice(), n.as_str()), (orig.as_ref(), "GBK"));
    }

    #[test]
    fn encode_refuses_unmappable() {
        // GBK 写不出的字符先改用 GB18030
        let (b, n, _) = encode("表情😀", "GBK", false).unwrap();
        assert_eq!(n, "GB18030");
        assert_eq!(decode(&b, Some("GB18030")).text, "表情😀");
        // Big5 写不出简体字和 emoji：报错并列出字符和行号
        let e = encode("第一行\n繁體\n简体😀简", "Big5", false).unwrap_err();
        assert!(e.contains("Big5") && e.contains("“简”") && e.contains("“😀”") && e.contains("第 3 行"), "{e}");
        assert_eq!(e.matches("“简”").count(), 1, "{e}");
        assert!(encode("x", "不存在的编码", false).is_err());
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-docs-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn save_checks_disk_before_writing() {
        let d = tmp_dir("save");
        let f = d.join("a.md");
        fs::write(&f, b"one\r\n").unwrap();
        let base = hash_bytes(b"one\r\n");
        let req = |text: &str, expect: Option<String>, force: bool| SaveReq {
            path: f.to_string_lossy().into(), text: text.into(), encoding: "UTF-8".into(), bom: false, expect, force,
        };
        let r = save_doc(&req("two\r\n", Some(base.clone()), false)).unwrap();
        assert_eq!(r.status, "saved");
        assert_eq!(fs::read(&f).unwrap(), b"two\r\n");
        assert_eq!(r.hash, hash_bytes(b"two\r\n"));
        // 磁盘上的文件已被外部修改：不写
        fs::write(&f, b"ai wrote this").unwrap();
        let r = save_doc(&req("mine", Some(base.clone()), false)).unwrap();
        assert_eq!(r.status, "modified");
        assert_eq!(fs::read(&f).unwrap(), b"ai wrote this");
        // 用户确认覆盖
        let r = save_doc(&req("mine", Some(base.clone()), true)).unwrap();
        assert_eq!(r.status, "saved");
        assert_eq!(fs::read(&f).unwrap(), b"mine");
        // 已被删除
        fs::remove_file(&f).unwrap();
        assert_eq!(save_doc(&req("x", Some(base), false)).unwrap().status, "deleted");
        assert!(!f.exists());
        // 没有临时文件留下
        assert_eq!(fs::read_dir(&d).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn save_readonly_and_new_file() {
        let d = tmp_dir("ro");
        let f = d.join("ro.md");
        fs::write(&f, b"keep").unwrap();
        let mut p = fs::metadata(&f).unwrap().permissions();
        p.set_readonly(true);
        fs::set_permissions(&f, p.clone()).unwrap();
        let e = write_doc_file(&f, b"new").unwrap_err();
        assert_eq!(e, READONLY_MSG);
        assert_eq!(fs::read(&f).unwrap(), b"keep");
        #[allow(clippy::permissions_set_readonly_false)]
        p.set_readonly(false);
        fs::set_permissions(&f, p).unwrap();
        // 新文件（另存为）
        let g = d.join("新文件.md");
        write_doc_file(&g, "内容".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&g).unwrap(), "内容");
        assert!(write_doc_file(&d.join("不存在的文件夹").join("x.md"), b"x").is_err());
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn save_keeps_file_attributes() {
        use std::os::windows::fs::MetadataExt;
        let d = tmp_dir("attr");
        let f = d.join("hidden.md");
        fs::write(&f, b"a").unwrap();
        let created = fs::metadata(&f).unwrap().creation_time();
        std::process::Command::new("attrib").arg("+H").arg(&f).status().unwrap();
        std::thread::sleep(Duration::from_millis(30));
        write_doc_file(&f, b"b").unwrap();
        let m = fs::metadata(&f).unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"b");
        assert!(m.file_attributes() & 0x2 != 0, "隐藏属性丢了");
        assert_eq!(m.creation_time(), created, "创建时间变了");
        std::process::Command::new("attrib").arg("-H").arg(&f).status().unwrap();
        let _ = fs::remove_dir_all(&d);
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
