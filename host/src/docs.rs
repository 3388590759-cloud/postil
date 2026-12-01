//! 读写文档：编码识别（BOM → UTF-8 → chardetng 猜测）、换行符识别、按扩展名区分文档类型；
//! 保存时按原编码写出、检查磁盘上的文件是否已被外部修改、原子替换（F3-04、F3-06）
use encoding_rs::{EncoderResult, Encoding, GB18030, GBK, ISO_2022_JP, UTF_16BE, UTF_16LE, UTF_8};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

pub const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<crate::snapshots::Changes>,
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRes {
    /// unchanged：内容没变；changed：内容变了（include_doc 为真时带 doc）；deleted：文件已不在磁盘上
    pub status: &'static str,
    pub hash: Option<String>,
    pub doc: Option<DocData>,
}

enum ReadErr {
    NotFound,
    Msg(String),
}

fn read_doc_bytes(p: &Path) -> Result<(Vec<u8>, u64), ReadErr> {
    let meta = metadata_retry(p).map_err(|e| if e.kind() == io::ErrorKind::NotFound { ReadErr::NotFound } else { ReadErr::Msg(io_msg(&e)) })?;
    if meta.is_dir() {
        return Err(ReadErr::Msg("这是一个文件夹".into()));
    }
    if meta.len() > MAX_BYTES {
        return Err(ReadErr::Msg(format!(
            "文件太大（{} MB），超过 {} MB 的上限",
            meta.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        )));
    }
    let bytes = read_retry(p).map_err(|e| if e.kind() == io::ErrorKind::NotFound { ReadErr::NotFound } else { ReadErr::Msg(io_msg(&e)) })?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(ReadErr::Msg(format!(
            "文件太大（{} MB），超过 {} MB 的上限",
            bytes.len() as u64 / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        )));
    }
    let mtime = fs::metadata(p).map(|m| mtime_of(&m)).unwrap_or_else(|_| mtime_of(&meta));
    Ok((bytes, mtime))
}

fn build_doc(path: &str, bytes: &[u8], mtime: u64, forced: Option<&str>) -> DocData {
    let p = Path::new(path);
    let d = decode(bytes, forced);
    let (kind, lang, readonly) = kind_of(p);
    let hash = hash_bytes(bytes);
    DocData {
        path: path.to_string(),
        eol: detect_eol(&d.text).into(),
        text: d.text,
        encoding: d.name,
        bom: d.bom,
        lossy: d.lossy,
        size: bytes.len() as u64,
        mtime,
        changes: None,
        kind: kind.into(),
        lang: lang.into(),
        readonly,
        hash,
    }
}

/// 冲突比对优先使用当前文件的 BOM；无 BOM 时仍尊重标签手选编码。
pub fn read_merge_doc(path: &str, forced: Option<&str>) -> Result<Option<DocData>, String> {
    match read_doc_bytes(Path::new(path)) {
        Ok((bytes, mtime)) => {
            let hint = if Encoding::for_bom(&bytes).is_some() { None } else { forced };
            Ok(Some(build_doc(path, &bytes, mtime, hint)))
        }
        Err(ReadErr::NotFound) => Ok(None),
        Err(ReadErr::Msg(msg)) => Err(msg),
    }
}

pub fn read_doc(path: &str, forced: Option<&str>) -> Result<DocData, String> {
    let (bytes, mtime) = read_doc_bytes(Path::new(path)).map_err(|e| match e {
        ReadErr::NotFound => "文件不存在".into(),
        ReadErr::Msg(m) => m,
    })?;
    Ok(build_doc(path, &bytes, mtime, forced))
}

/// F6 外部变化检查：每次按路径重新读取并重试占用（12 次 × 50ms）；
/// 指纹和 expect_hash 一致时直接返回 unchanged，不解码也不跨 IPC 传全文；
/// include_doc 为 false（标签有未保存修改或已暂停自动重载）时只回报有没有变化，不传全文
pub fn check_doc(path: &str, expect_hash: Option<&str>, forced: Option<&str>, include_doc: bool) -> Result<CheckRes, String> {
    let (bytes, mtime) = match read_doc_bytes(Path::new(path)) {
        Ok(x) => x,
        Err(ReadErr::NotFound) => return Ok(CheckRes { status: "deleted", hash: None, doc: None }),
        Err(ReadErr::Msg(m)) => return Err(m),
    };
    let hash = hash_bytes(&bytes);
    if expect_hash.is_some_and(|h| h == hash) {
        return Ok(CheckRes { status: "unchanged", hash: Some(hash), doc: None });
    }
    let doc = if include_doc { Some(build_doc(path, &bytes, mtime, forced)) } else { None };
    Ok(CheckRes { status: "changed", hash: Some(hash), doc })
}

fn mtime_of(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 文件内容的指纹：字节数 + FNV-1a 64 位。只用来判断内容有没有变，不用于安全目的
pub fn hash_bytes(b: &[u8]) -> String {
    format!("{}-{:016x}", b.len(), crate::util::fnv64(b))
}

fn read_busy(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(32) | Some(33) | Some(5)) || e.kind() == io::ErrorKind::PermissionDenied
}

fn metadata_retry(p: &Path) -> io::Result<fs::Metadata> {
    let mut last = None;
    for _ in 0..12 {
        match fs::metadata(p) {
            Ok(m) => return Ok(m),
            Err(e) if read_busy(&e) => {
                last = Some(e);
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap())
}

/// 文件被占用（例如 AI 工具正在写入）时有限次重试：12 次、间隔 50ms（F6-01）
pub(crate) fn read_retry(p: &Path) -> std::io::Result<Vec<u8>> {
    let mut last = None;
    for _ in 0..12 {
        match crate::mcp_path::read(p) {
            Ok(b) => return Ok(b),
            Err(e) if read_busy(&e) => {
                last = Some(e);
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e),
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

/// 非 UTF 编码里同一个字可能有几种合法字节（如 Shift_JIS 的 ED 40 与 FA 5C 都是“纊”），整篇按解码后的文字重新编码
/// 会改写没编辑过的地方：文字和原来某一行完全相同的行直接用原来的字节，其余的行按 encoding 编码。
/// bytes 是 encode 整篇编码的结果（已确认没有写不出的字符），orig 是编辑所基于的磁盘原文
fn keep_lines(bytes: Vec<u8>, text: &str, encoding: &str, orig: &[u8]) -> Vec<u8> {
    let Some(enc) = encoding_of(encoding) else { return bytes };
    // UTF 系列一字一码；ISO-2022-JP 有切换状态，不能逐行解码
    if enc == UTF_8 || enc == UTF_16LE || enc == UTF_16BE || enc == ISO_2022_JP {
        return bytes;
    }
    // 原文没有一字多码：整篇编码的结果在没改的地方已经和原来一样
    let (decoded, _) = enc.decode_without_bom_handling(orig);
    if enc.encode(&decoded).0.as_ref() == orig {
        return bytes;
    }
    let mut pool: HashMap<String, VecDeque<&[u8]>> = HashMap::new();
    for line in split_lines(orig) {
        let (s, bad) = enc.decode_without_bom_handling(line);
        if !bad {
            pool.entry(s.into_owned()).or_default().push_back(line);
        }
    }
    let mut out = Vec::with_capacity(bytes.len());
    for line in split_lines(text.as_bytes()) {
        // UTF-8 只在 \n、\r 处切开，一定落在字符边界上
        let s = std::str::from_utf8(line).unwrap_or_default();
        match pool.get_mut(s).and_then(|q| q.pop_front()) {
            Some(b) => out.extend_from_slice(b),
            None => out.extend_from_slice(&enc.encode(s).0),
        }
    }
    out
}

/// 按 \n 和单独的 \r 切行，行尾留在行内。ASCII 兼容的编码里 0x0A、0x0D 不会出现在多字节字符中间
fn split_lines(b: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        let end = match b[i] {
            b'\n' => Some(i + 1),
            b'\r' if b.get(i + 1) == Some(&b'\n') => Some(i + 2),
            b'\r' => Some(i + 1),
            _ => None,
        };
        match end {
            Some(e) => {
                out.push(&b[start..e]);
                start = e;
                i = e;
            }
            None => i += 1,
        }
    }
    if start < b.len() {
        out.push(&b[start..]);
    }
    out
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
    #[serde(default)]
    pub create_only: bool,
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
    /// 保存后的附加提示（如保存 settings.json 后的重载结果），由 save.js 统一显示，避免和“已保存”提示互相覆盖
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub notice_error: bool,
}

pub fn save_doc(req: &SaveReq) -> Result<SaveRes, String> {
    let p = Path::new(&req.path);
    let refused = |status| SaveRes {
        status,
        hash: String::new(),
        mtime: 0,
        size: 0,
        encoding: req.encoding.clone(),
        bom: req.bom,
        notice: None,
        notice_error: false,
    };
    // 用户确认覆盖时不再核对
    let expect = if req.force || req.create_only { None } else { req.expect.as_deref() };
    // 写之前先核对一次：已经不一致就不必写临时文件。读到的原文留给 keep_lines 保留没改的行
    let mut orig = None;
    if let Some(expect) = expect {
        match read_retry(p) {
            Ok(b) if hash_bytes(&b) != expect => return Ok(refused("modified")),
            Ok(b) => orig = Some(b),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(refused("deleted")),
            Err(e) => return Err(io_msg(&e)),
        }
    }
    let (mut bytes, encoding, bom) = encode(&req.text, &req.encoding, req.bom)?;
    if let Some(o) = orig.as_ref().filter(|b| Encoding::for_bom(b).is_none_or(|(enc, _)| Some(enc) == encoding_of(&encoding))) {
        bytes = keep_lines(bytes, &req.text, &encoding, o);
    }
    // 等待占用、重试替换期间文件可能被别的程序改写或删除：每次替换前都再核对
    let write = if req.create_only {
        crate::util::create_atomic(p, &bytes).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists { Fail::Refused("modified") } else { Fail::Io(save_io_msg(&e)) }
        })
    } else {
        write_checked(p, &bytes, &|| check(p, expect))
    };
    match write {
        Ok(()) => {}
        Err(Fail::Refused(s)) => return Ok(refused(s)),
        Err(Fail::Io(m)) => return Err(m),
    }
    crate::mcp_path::committed(p, &bytes).map_err(|e| io_msg(&e))?;
    let mtime = fs::metadata(p).map(|m| mtime_of(&m)).unwrap_or(0);
    Ok(SaveRes { status: "saved", hash: hash_bytes(&bytes), mtime, size: bytes.len() as u64, encoding, bom, notice: None, notice_error: false })
}

pub const READONLY_MSG: &str = "文件是只读的，不能覆盖。可以用“另存为”保存到别处";

/// 替换前的核对结果
enum Check {
    /// 磁盘上还是编辑所基于的版本（或不需要核对）：可以替换
    Go(Option<File>),
    /// 文件被独占、读不到：这一轮先不替换，和替换失败一样稍等重试
    Busy,
    /// 已被修改（modified）或删除（deleted）：不能写
    Refuse(&'static str),
}

enum Fail {
    Refused(&'static str),
    Io(String),
}

/// 磁盘上的文件是否仍是编辑所基于的版本；expect 为 None（新文件、另存为、确认覆盖）时不核对
fn check(p: &Path, expect: Option<&str>) -> Check {
    let Some(expect) = expect else { return Check::Go(None) };
    // 从最后一次指纹核对直到提交期间拒绝原地写入，允许 ReplaceFileW 替换。
    #[cfg(windows)]
    let guard = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
        match File::options().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).open(p) {
            Ok(file) => Some(file),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Check::Refuse("deleted"),
            Err(_) => return Check::Busy,
        }
    };
    #[cfg(not(windows))]
    let guard = None;
    match crate::mcp_path::read(p) {
        Ok(b) if hash_bytes(&b) == expect => Check::Go(guard),
        Ok(_) => Check::Refuse("modified"),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Check::Refuse("deleted"),
        Err(_) => Check::Busy,
    }
}

/// 合并设置时复用文档保存的替换前检查。false 表示需要重新读取磁盘。
pub(crate) fn write_version(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<bool, String> {
    if let Some(hash) = expected {
        match write_checked(path, bytes, &|| check(path, Some(hash))) {
            Ok(()) => Ok(true),
            Err(Fail::Refused(_)) => Ok(false),
            Err(Fail::Io(e)) => Err(e),
        }
    } else {
        match crate::util::create_atomic(path, bytes) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(io_msg(&e)),
        }
    }
}

/// 不核对、直接写（单元测试用）
#[cfg(test)]
fn write_doc_file(path: &Path, data: &[u8]) -> Result<(), String> {
    write_checked(path, data, &|| Check::Go(None)).map_err(|f| match f {
        Fail::Io(m) => m,
        Fail::Refused(s) => s.to_string(),
    })
}

/// 写文档：同一文件夹里写临时文件 → 刷盘 → 替换原文件（§6.2）。失败时原文件保持不变。
/// Windows 上用 ReplaceFileW 替换，保留原文件的创建时间、属性和访问权限；符号链接写到它指向的文件。
/// 每次替换（包括重试）之前调用 check，拒绝时删掉临时文件，原文件不动
fn write_checked(path: &Path, data: &[u8], check: &dyn Fn() -> Check) -> Result<(), Fail> {
    let target = match fs::symlink_metadata(path) {
        Ok(m) if crate::mcp_path::guards_document(path) && crate::mcp_path::is_link(&m) => return Err(Fail::Refused("modified")),
        Ok(m) if m.file_type().is_symlink() => fs::canonicalize(path).map_err(|e| Fail::Io(io_msg(&e)))?,
        _ => path.to_path_buf(),
    };
    let exists = match fs::metadata(&target) {
        Ok(m) if m.is_dir() => return Err(Fail::Io("这是一个文件夹".into())),
        Ok(m) if m.permissions().readonly() => return Err(Fail::Io(READONLY_MSG.into())),
        Ok(_) => true,
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(Fail::Io(io_msg(&e))),
    };
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    if !dir.is_dir() {
        return Err(Fail::Io("所在的文件夹不存在".into()));
    }
    let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // 以点开头、带 .postil- 和 .tmp：文件监视（F6）据此忽略
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let (tmp, mut f) = loop {
        let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp = dir.join(format!(".{name}.postil-{}-{seq}.tmp", std::process::id()));
        match File::create_new(&tmp) {
            Ok(f) => break (tmp, f),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(Fail::Io(save_io_msg(&e))),
        }
    };
    let written = f.write_all(data).and_then(|_| f.sync_all());
    drop(f);
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(Fail::Io(save_io_msg(&e)));
    }
    let r = if exists {
        replace_file(&target, &tmp, check)
    } else {
        match check() {
            Check::Refuse(s) => Err(Fail::Refused(s)),
            Check::Busy => Err(Fail::Io(save_io_msg(&io::Error::from_raw_os_error(32)))),
            Check::Go(_guard) => fs::rename(&tmp, &target).map_err(|e| Fail::Io(save_io_msg(&e))),
        }
    };
    match r {
        Ok(()) => Ok(()),
        Err(Fail::Refused(s)) => {
            let _ = fs::remove_file(&tmp);
            Err(Fail::Refused(s))
        }
        Err(Fail::Io(m)) => {
            // 原文件已经不在了（ReplaceFileW 的少数失败情形）就保留临时文件，不丢内容
            if target.exists() || !exists {
                let _ = fs::remove_file(&tmp);
                return Err(Fail::Io(m));
            }
            Err(Fail::Io(format!("{m}。内容已写到临时文件：{}", tmp.display())))
        }
    }
}

/// 被其他程序占用（杀毒、索引、AI 工具）时的错误码
fn busy_code(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(5) | Some(32) | Some(33) | Some(1175))
}

#[cfg(windows)]
fn replace_file(target: &Path, tmp: &Path, check: &dyn Fn() -> Check) -> Result<(), Fail> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, REPLACEFILE_IGNORE_MERGE_ERRORS};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (a, b) = (wide(target), wide(tmp));
    let mut last: Option<io::Error> = None;
    // 替换前的最后核对：被改写或删除就放弃；读不到（被独占）就按占用稍等
    let attempt = |replace: &dyn Fn() -> i32| -> Result<io::Result<()>, Fail> {
        match check() {
            Check::Go(_guard) => {
                if replace() == 0 { Ok(Err(io::Error::last_os_error())) } else { Ok(Ok(())) }
            }
            Check::Busy => Ok(Err(io::Error::from_raw_os_error(32))),
            Check::Refuse(s) => Err(Fail::Refused(s)),
        }
    };
    for _ in 0..10 {
        let result = attempt(&|| unsafe { ReplaceFileW(a.as_ptr(), b.as_ptr(), std::ptr::null(), REPLACEFILE_IGNORE_MERGE_ERRORS, std::ptr::null(), std::ptr::null()) })?;
        let Err(e) = result else { return Ok(()) };
        let busy = busy_code(&e);
        last = Some(e);
        // 被其他程序短暂占用：稍等重试
        if busy {
            std::thread::sleep(Duration::from_millis(30));
            continue;
        }
        break;
    }
    // ReplaceFileW 不可用（如部分网络盘）时退回普通的替换式改名
    for _ in 0..5 {
        let result = attempt(&|| unsafe { MoveFileExW(b.as_ptr(), a.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) })?;
        let Err(e) = result else { return Ok(()) };
        last = Some(e);
        std::thread::sleep(Duration::from_millis(30));
    }
    let e = last.unwrap_or_else(|| io::Error::other("替换文件失败"));
    Err(Fail::Io(save_io_msg(&e)))
}

#[cfg(not(windows))]
fn replace_file(target: &Path, tmp: &Path, check: &dyn Fn() -> Check) -> Result<(), Fail> {
    match check() {
        Check::Refuse(s) => return Err(Fail::Refused(s)),
        Check::Busy => return Err(Fail::Io(save_io_msg(&io::Error::from_raw_os_error(32)))),
        Check::Go(_) => {}
    }
    if let Ok(m) = fs::metadata(target) {
        let _ = fs::set_permissions(tmp, m.permissions());
    }
    fs::rename(tmp, target).map_err(|e| Fail::Io(save_io_msg(&e)))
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
            path: f.to_string_lossy().into(), text: text.into(), encoding: "UTF-8".into(), bom: false, expect, force, create_only: false,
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
    fn recreate_claims_the_path_once() {
        let d = tmp_dir("create-only");
        let f = d.join("restored.md");
        let make = |text: &str| SaveReq { path: f.to_string_lossy().into(), text: text.into(),
            encoding: "UTF-8".into(), bom: false, expect: None, force: false, create_only: true };
        let a = make("writer A");
        let b = make("writer B");
        let t = std::thread::spawn(move || save_doc(&a).unwrap().status);
        let right = save_doc(&b).unwrap().status;
        let left = t.join().unwrap();
        assert!(matches!((left, right), ("saved", "modified") | ("modified", "saved")));
        assert_eq!(fs::read_to_string(&f).unwrap(), if left == "saved" { "writer A" } else { "writer B" });
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn save_rechecks_before_replace() {
        use std::cell::Cell;
        let d = tmp_dir("recheck");
        let f = d.join("a.md");
        fs::write(&f, b"BASE").unwrap();
        // 等待替换期间被别的程序改写：不写，原文件不动，不留临时文件
        assert!(matches!(write_checked(&f, b"LOCAL", &|| Check::Refuse("modified")), Err(Fail::Refused("modified"))));
        assert_eq!(fs::read(&f).unwrap(), b"BASE");
        assert_eq!(fs::read_dir(&d).unwrap().count(), 1);
        // 先读不到（被独占），之后核对通过：照常写入
        let n = Cell::new(0);
        let busy_twice = || {
            n.set(n.get() + 1);
            if n.get() <= 2 { Check::Busy } else { Check::Go(None) }
        };
        assert!(write_checked(&f, b"LOCAL", &busy_twice).is_ok());
        assert_eq!(fs::read(&f).unwrap(), b"LOCAL");
        assert_eq!(n.get(), 3);
        // check：按指纹判断
        let h = hash_bytes(b"LOCAL");
        assert!(matches!(check(&f, Some(&h)), Check::Go(_)));
        assert!(matches!(check(&f, Some("0-0")), Check::Refuse("modified")));
        assert!(matches!(check(&d.join("没有.md"), Some(&h)), Check::Refuse("deleted")));
        assert!(matches!(check(&f, None), Check::Go(None)));
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn version_check_excludes_writers_until_commit() {
        let dir = tmp_dir("check-guard");
        let path = dir.join("note.md");
        fs::write(&path, b"BASE").unwrap();
        let hash = hash_bytes(b"BASE");
        let mut writer = File::options().write(true).open(&path).unwrap();
        assert!(matches!(check(&path, Some(&hash)), Check::Busy));
        writer.write_all(b"EDIT").unwrap();
        drop(writer);
        assert!(matches!(check(&path, Some(&hash)), Check::Refuse("modified")));
        let edited = hash_bytes(b"EDIT");
        assert!(write_checked(&path, b"SAVED", &|| {
            let checked = check(&path, Some(&edited));
            assert!(matches!(&checked, Check::Go(Some(_))));
            let err = File::options().write(true).open(&path).unwrap_err();
            assert_eq!(err.raw_os_error(), Some(32));
            checked
        }).is_ok());
        assert_eq!(fs::read(&path).unwrap(), b"SAVED");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keep_lines_preserves_untouched_bytes() {
        // Shift_JIS 的 ED 40 和 FA 5C 都解码为“纊”；只在第三行 A 后面加 B，前两行的原字节不变
        let orig = b"\xED\x40\xFA\x5C\r\n\xFA\x5C\r\nA\r\n".to_vec();
        let d = decode(&orig, Some("Shift_JIS"));
        assert_eq!(d.text, "纊纊\r\n纊\r\nA\r\n");
        let text = d.text.replace("A\r\n", "AB\r\n");
        let (b, n, _) = encode(&text, "Shift_JIS", false).unwrap();
        assert_ne!(&b[..2], b"\xED\x40", "整篇重新编码会改写 ED 40");
        assert_eq!(keep_lines(b, &text, &n, &orig), b"\xED\x40\xFA\x5C\r\n\xFA\x5C\r\nAB\r\n");
        // 没有一字多码的原文：直接用整篇编码的结果
        let (g, _, _) = encoding_rs::GBK.encode("甲\n乙\n");
        let (b, _, _) = encode("甲\n丙\n", "GBK", false).unwrap();
        assert_eq!(keep_lines(b.clone(), "甲\n丙\n", "GBK", &g), b);
        // 经过 save_doc：磁盘上只多一个 B
        let dir = tmp_dir("sjis");
        let f = dir.join("s.md");
        fs::write(&f, &orig).unwrap();
        let r = save_doc(&SaveReq { path: f.to_string_lossy().into(), text, encoding: "Shift_JIS".into(), bom: false, expect: Some(hash_bytes(&orig)), force: false, create_only: false }).unwrap();
        assert_eq!(r.status, "saved");
        assert_eq!(fs::read(&f).unwrap(), b"\xED\x40\xFA\x5C\r\n\xFA\x5C\r\nAB\r\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lines_split_keeps_terminators() {
        assert_eq!(split_lines(b"a\r\nb\nc\rd"), vec![&b"a\r\n"[..], b"b\n", b"c\r", b"d"]);
        assert!(split_lines(b"").is_empty());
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

    #[test]
    fn check_doc_statuses() {
        let d = tmp_dir("check");
        let f = d.join("doc.md");
        fs::write(&f, b"# v1\n").unwrap();
        let s = f.to_string_lossy().to_string();
        let h1 = hash_bytes(b"# v1\n");
        // 未变化：不返回 doc
        let r = check_doc(&s, Some(&h1), None, true).unwrap();
        assert_eq!(r.status, "unchanged");
        assert_eq!(r.hash.as_deref(), Some(h1.as_str()));
        assert!(r.doc.is_none());
        // 已变化：include_doc = false 只回报指纹；include_doc = true 返回完整 DocData
        fs::write(&f, b"# v2\n").unwrap();
        let h2 = hash_bytes(b"# v2\n");
        let r = check_doc(&s, Some(&h1), None, false).unwrap();
        assert_eq!(r.status, "changed");
        assert_eq!(r.hash.as_deref(), Some(h2.as_str()));
        assert!(r.doc.is_none());
        let r = check_doc(&s, Some(&h1), None, true).unwrap();
        assert_eq!(r.status, "changed");
        let doc = r.doc.expect("应返回文档内容");
        assert_eq!(doc.text, "# v2\n");
        assert_eq!(doc.hash, h2);
        assert_eq!(doc.size, 5);
        // 已删除
        fs::remove_file(&f).unwrap();
        let r = check_doc(&s, Some(&h2), None, true).unwrap();
        assert_eq!(r.status, "deleted");
        assert!(r.hash.is_none() && r.doc.is_none());
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn read_retries_while_exclusively_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        let d = tmp_dir("lock-retry");
        let f = d.join("busy.md");
        fs::write(&f, b"# initial\n").unwrap();
        // 独占打开（share_mode = 0），约 180ms 后写入新内容并释放：read_retry（12 次 × 50ms）应自动重试成功
        let f2 = f.clone();
        let holder = std::thread::spawn(move || {
            let mut fh = fs::OpenOptions::new().read(true).write(true).share_mode(0).open(&f2).unwrap();
            std::thread::sleep(Duration::from_millis(180));
            use std::io::{Seek, SeekFrom};
            fh.set_len(0).unwrap();
            fh.seek(SeekFrom::Start(0)).unwrap();
            fh.write_all(b"# unlocked\n").unwrap();
            fh.flush().unwrap();
        });
        std::thread::sleep(Duration::from_millis(30));
        let r = check_doc(&f.to_string_lossy(), Some(&hash_bytes(b"# initial\n")), None, true).unwrap();
        holder.join().unwrap();
        assert_eq!(r.status, "changed");
        assert_eq!(r.doc.unwrap().text, "# unlocked\n");
        let _ = fs::remove_dir_all(&d);
    }
}
