//! GUI-only, bounded page reads. The regular document service still owns edits and saves.
use crate::docs::{self, DocData};
use encoding_rs::{CoderResult, Encoding, ISO_2022_JP, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

const PAGED_AT: u64 = 8 * 1024 * 1024;
const PAGE_BYTES: u64 = 256 * 1024;
const LOOKAHEAD: usize = 4096;
const BUFFER: usize = 64 * 1024;

fn is_log(path: &Path) -> bool {
    path.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("log"))
}

pub fn large_doc(path: &str, forced: Option<&str>) -> Result<Option<DocData>, String> {
    let p = Path::new(path);
    if !is_log(p) || !fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > PAGED_AT) {
        return Ok(None);
    }
    let mut log = Log::open(p, forced, None).map_err(|e| docs::io_msg(&e))?;
    if log.size <= PAGED_AT {
        return Ok(None);
    }
    let end = log.size.min(BUFFER as u64);
    let (text, lossy) = log
        .decode(log.bom, end, log.bom)
        .map_err(|e| docs::io_msg(&e))?;
    let hash = log.fingerprint();
    Ok(Some(DocData {
        path: path.into(),
        text: String::new(),
        encoding: log.encoding_label,
        bom: log.bom != 0,
        lossy,
        eol: docs::detect_eol(&text).into(),
        size: log.size,
        mtime: log.mtime,
        kind: "code".into(),
        lang: "plaintext".into(),
        readonly: true,
        paged: true,
        changes: None,
        hash,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    text: String,
    index: u64,
    pages: u64,
    start: u64,
    end: u64,
    size: u64,
    mtime: u64,
    hash: String,
    paged: bool,
    lossy: bool,
    encoding: String,
    bom: bool,
}

pub fn read_page(path: &str, encoding: Option<&str>, page: Option<u64>) -> Result<Page, String> {
    let p = Path::new(path);
    if !is_log(p) {
        return Err("只能分块读取 .log 文件".into());
    }
    Log::open(p, encoding, page)
        .and_then(|mut log| log.page(page))
        .map_err(|e| docs::io_msg(&e))
}

struct Log {
    file: File,
    size: u64,
    mtime: u64,
    encoding: &'static Encoding,
    encoding_label: String,
    bom: u64,
}

impl Log {
    fn open(path: &Path, forced: Option<&str>, page: Option<u64>) -> io::Result<Self> {
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(io::Error::other("这不是普通文件"));
        }
        let size = meta.len();
        let mut sample = vec![0; size.min(BUFFER as u64) as usize];
        file.read_exact(&mut sample)?;
        let (mut encoding, bom) = docs::detect_encoding(&sample, forced, sample.len() as u64 == size);
        if forced.is_none() && sample.is_ascii() && size > BUFFER as u64 {
            // An ASCII header does not establish the encoding of later entries.
            // Check the tail first so the usual case uses the same guess on all pages.
            let tail = size.saturating_sub(PAGE_BYTES);
            let start = page.map_or(tail, |index| {
                index.min((size - 1) / PAGE_BYTES) * PAGE_BYTES
            });
            for offset in [tail, start] {
                let count = (size - offset).min(PAGE_BYTES + LOOKAHEAD as u64) as usize;
                sample.resize(count, 0);
                file.seek(SeekFrom::Start(offset))?;
                file.read_exact(&mut sample)?;
                if !sample.is_ascii() {
                    // A window may start inside a UTF-8 character. Remove an
                    // incomplete prefix only when the rest is valid UTF-8.
                    let skip = if offset == 0 { 0 } else {
                        sample.iter().take(3).take_while(|b| **b & 0xc0 == 0x80).count()
                    };
                    let complete = offset + count as u64 == size;
                    let utf8 = std::str::from_utf8(&sample[skip..])
                        .map_or_else(|e| !complete && e.error_len().is_none(), |_| true);
                    encoding = if utf8 { UTF_8 } else { docs::detect_encoding(&sample, None, complete).0 };
                    break;
                }
                if start == tail { break; }
            }
        }
        Ok(Self {
            file,
            size,
            mtime: docs::mtime_of(&meta),
            encoding,
            encoding_label: docs::display_name(encoding),
            bom: bom as u64,
        })
    }

    fn fingerprint(&self) -> String {
        format!("log:{}:{}", self.size, self.mtime)
    }

    fn page(&mut self, requested: Option<u64>) -> io::Result<Page> {
        let mut pages = self.size.div_ceil(PAGE_BYTES).max(1);
        if pages > 1 && self.cut((pages - 1) * PAGE_BYTES)?.0 == self.size {
            pages -= 1;
        }
        let index = requested.unwrap_or(pages - 1).min(pages - 1);
        let (first, last) = match requested {
            Some(_) if index + 1 < pages => (index * PAGE_BYTES, (index + 1) * PAGE_BYTES),
            Some(_) => (index * PAGE_BYTES, self.size),
            None => (self.size.saturating_sub(PAGE_BYTES), self.size),
        };
        let (start, aligned) = self.cut(first)?;
        let (end, _) = self.cut(last)?;
        let anchor = if self.encoding == ISO_2022_JP {
            self.bom
        } else if aligned {
            start
        } else {
            self.previous_line(start)?
        };
        let (text, lossy) = self.decode(start, end, anchor)?;
        Ok(Page {
            text,
            index,
            pages,
            start,
            end,
            size: self.size,
            mtime: self.mtime,
            hash: self.fingerprint(),
            paged: self.size > PAGED_AT,
            lossy,
            encoding: self.encoding_label.clone(),
            bom: self.bom != 0,
        })
    }

    fn unit(&self) -> u64 {
        if self.encoding == UTF_16LE || self.encoding == UTF_16BE {
            2
        } else {
            1
        }
    }

    fn newline_ends<'a>(&self, bytes: &'a [u8]) -> impl DoubleEndedIterator<Item = usize> + 'a {
        let unit = self.unit() as usize;
        let be = self.encoding == UTF_16BE;
        let value = move |u: &[u8]| {
            if unit == 1 {
                u16::from(u[0])
            } else if be {
                u16::from_be_bytes([u[0], u[1]])
            } else {
                u16::from_le_bytes([u[0], u[1]])
            }
        };
        bytes
            .chunks_exact(unit)
            .enumerate()
            .filter_map(move |(i, u)| {
                let end = (i + 1) * unit;
                let cr =
                    value(u) == 13 && bytes.get(end..end + unit).is_some_and(|v| value(v) != 10);
                (value(u) == 10 || cr).then_some(end)
            })
    }

    // Use nearby line breaks shared by consecutive pages. On a very long line,
    // decode across the byte cut so a split character is emitted only once.
    fn cut(&mut self, pos: u64) -> io::Result<(u64, bool)> {
        if pos <= self.bom {
            return Ok((self.bom, true));
        }
        if pos >= self.size {
            return Ok((self.size, true));
        }
        let unit = self.unit();
        let pos = pos / unit * unit;
        let base = pos.saturating_sub(unit);
        let mut bytes = vec![0; (self.size - base).min(LOOKAHEAD as u64) as usize];
        self.file.seek(SeekFrom::Start(base))?;
        self.file.read_exact(&mut bytes)?;
        if let Some(n) = self.newline_ends(&bytes).next() {
            return Ok((base + n as u64, true));
        }
        if self.encoding == UTF_8 {
            let extra = bytes[1..]
                .iter()
                .take(3)
                .take_while(|b| **b & 0xc0 == 0x80)
                .count();
            return Ok((pos + extra as u64, true));
        }
        if unit == 2 && bytes.len() >= 4 {
            let code = |pair| {
                if self.encoding == UTF_16LE {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            };
            let split = (0xd800..=0xdbff).contains(&code([bytes[0], bytes[1]]))
                && (0xdc00..=0xdfff).contains(&code([bytes[2], bytes[3]]));
            return Ok((pos + if split { 2 } else { 0 }, true));
        }
        Ok((pos, false))
    }

    fn previous_line(&mut self, mut end: u64) -> io::Result<u64> {
        let mut bytes = vec![0; BUFFER + self.unit() as usize];
        while end > self.bom {
            let start = end.saturating_sub(BUFFER as u64).max(self.bom);
            let count = ((end + self.unit()).min(self.size) - start) as usize;
            self.file.seek(SeekFrom::Start(start))?;
            self.file.read_exact(&mut bytes[..count])?;
            if let Some(n) = self
                .newline_ends(&bytes[..count])
                .rev()
                .find(|n| start + *n as u64 <= end)
            {
                return Ok(start + n as u64);
            }
            end = start;
        }
        Ok(self.bom)
    }

    fn decode(&mut self, start: u64, end: u64, anchor: u64) -> io::Result<(String, bool)> {
        let mut decoder = self.encoding.new_decoder_without_bom_handling();
        let mut bytes = vec![0; BUFFER];
        let mut scratch = String::with_capacity(BUFFER * 4);
        let mut text = String::new();
        let mut lossy = false;
        self.file.seek(SeekFrom::Start(anchor))?;
        let mut pos = anchor;
        while pos < end {
            let bound = if pos < start { start } else { end };
            let n = (bound - pos).min(BUFFER as u64) as usize;
            self.file.read_exact(&mut bytes[..n])?;
            let last = pos + n as u64 == self.size;
            let (res, _, replaced) = decoder.decode_to_string(&bytes[..n], &mut scratch, last);
            debug_assert_eq!(res, CoderResult::InputEmpty);
            if pos >= start {
                text.push_str(&scratch);
                lossy |= replaced;
            }
            scratch.clear();
            pos += n as u64;
        }
        Ok((text, lossy))
    }
}
