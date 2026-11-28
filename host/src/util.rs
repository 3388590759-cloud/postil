//! 小工具：原子写文件、时间戳、哈希、日志
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 公历日期 → 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）
pub fn days_from_civil(y: i64, mo: i64, d: i64) -> i64 {
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 当前本地时间，RFC 3339 带时区：`2026-11-20T10:30:00+08:00`（和页面写进批注的时间格式一致）
pub fn now_iso() -> String {
    local_iso(false)
}

/// 带毫秒的当前本地时间：`2026-11-20T10:30:00.123+08:00`（审阅文件的 generated：同一秒内重新生成也要能区分）
pub fn now_iso_ms() -> String {
    local_iso(true)
}

fn local_iso(ms: bool) -> String {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::SYSTEMTIME;
        use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetSystemTime};
        let mut u: SYSTEMTIME = std::mem::zeroed();
        let mut l: SYSTEMTIME = std::mem::zeroed();
        GetSystemTime(&mut u);
        GetLocalTime(&mut l);
        let mins = |t: &SYSTEMTIME| (days_from_civil(t.wYear as i64, t.wMonth as i64, t.wDay as i64) * 24 + t.wHour as i64) * 60 + t.wMinute as i64;
        // 两次取时间之间可能跨过一分钟：时区偏移按 15 分钟取整
        let off = ((mins(&l) - mins(&u)) as f64 / 15.0).round() as i64 * 15;
        let a = off.abs();
        let frac = if ms { format!(".{:03}", l.wMilliseconds) } else { String::new() };
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{frac}{}{:02}:{:02}",
            l.wYear, l.wMonth, l.wDay, l.wHour, l.wMinute, l.wSecond, if off < 0 { '-' } else { '+' }, a / 60, a % 60
        )
    }
    #[cfg(not(windows))]
    {
        // 其他平台暂用 UTC
        let now = now_ms();
        let secs = (now / 1000) as i64;
        let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
        let z = days + 719468;
        let era = z.div_euclid(146097);
        let doe = z - era * 146097;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
        let frac = if ms { format!(".{:03}", now % 1000) } else { String::new() };
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}{frac}Z", rem / 3600, rem % 3600 / 60, rem % 60)
    }
}

pub fn fnv64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// 写临时文件 → 刷盘 → 原子替换。失败时原文件保持不变（§6.2）。
/// 临时文件名带进程号和序号，用 create_new 创建：同名文件已经在了（例如用户自己的 `x.tmp` 草稿）就换下一个，
/// 绝不截断别人的文件。以点开头、带 .postil- 和 .tmp：和保存文档的临时文件一样被文件监视忽略
pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    atomic_write_with(path, data, |tmp, dst| fs::rename(tmp, dst))
}

/// 仅当目标仍不存在时提交完整的新文件。
pub fn create_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    atomic_write_with(path, data, |tmp, dst| {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<_>>();
            let (from, to) = (wide(tmp), wide(dst));
            if unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            fs::hard_link(tmp, dst)?;
            fs::remove_file(tmp)
        }
    })
}

fn atomic_write_with(path: &Path, data: &[u8], commit: impl Fn(&Path, &Path) -> io::Result<()>) -> io::Result<()> {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let mut tries = 0;
    let (tmp, mut f) = loop {
        let t = dir.join(format!(".{name}.postil-{}-{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        match OpenOptions::new().write(true).create_new(true).open(&t) {
            Ok(f) => break (t, f),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && tries < 100 => tries += 1,
            Err(e) => return Err(e),
        }
    };
    if let Err(e) = f.write_all(data).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    drop(f);
    let mut last = None;
    // 杀毒软件或索引服务短暂占用目标文件时重试
    for _ in 0..10 {
        match commit(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(30));
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(last.unwrap())
}

/// 路径比较用的键：Windows 上不区分大小写、统一分隔符、去掉 `\\?\` 扩展前缀
pub fn path_key(p: &str) -> String {
    #[cfg(windows)]
    {
        let s = p.replace('/', "\\");
        let s = if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{rest}")
        } else if let Some(rest) = s.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            s
        };
        s.trim_end_matches('\\').to_lowercase()
    }
    #[cfg(not(windows))]
    {
        p.trim_end_matches('/').to_string()
    }
}

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

pub fn init_log(path: PathBuf) {
    if let Ok(m) = fs::metadata(&path) {
        if m.len() > 1024 * 1024 {
            let mut old = path.as_os_str().to_owned();
            old.push(".old");
            let _ = fs::rename(&path, PathBuf::from(old));
        }
    }
    let _ = LOG_PATH.set(path);
}

pub fn log(level: &str, msg: &str) {
    let line = format!("{} [{}] {}\n", now_ms(), level, msg.replace('\n', "\n    "));
    if cfg!(debug_assertions) {
        eprint!("{line}");
    }
    if let Some(p) = LOG_PATH.get() {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(p) {
            let _ = f.write_all(line.as_bytes());
        }
    }
}

#[macro_export]
macro_rules! log_err {
    ($($t:tt)*) => { $crate::util::log("error", &format!($($t)*)) };
}

#[macro_export]
macro_rules! log_info {
    ($($t:tt)*) => { $crate::util::log("info", &format!($($t)*)) };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leftovers(d: &Path) -> Vec<String> {
        fs::read_dir(d)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().to_string()))
            .filter(|n| n.contains(".postil-") && n.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn atomic_write_replaces() {
        let d = std::env::temp_dir().join(format!("postil-util-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let f = d.join("x.json");
        // 同目录里用户自己的同名草稿：不截断、不删
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("x.json.tmp"), b"draft").unwrap();
        write_atomic(&f, b"one").unwrap();
        write_atomic(&f, b"two").unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"two");
        assert_eq!(fs::read(d.join("x.json.tmp")).unwrap(), b"draft");
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
        // 写不进去（目标是文件夹）：报错，不留临时文件
        fs::create_dir_all(d.join("sub.json")).unwrap();
        assert!(write_atomic(&d.join("sub.json"), b"x").is_err());
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn local_time_has_offset() {
        let t = now_iso();
        assert!(crate::comments::parse_time(&t).is_some(), "{t}");
        let m = now_iso_ms();
        assert_eq!(m.len(), t.len() + 4, "{m}");
        assert!(crate::comments::parse_time(&m).is_some_and(|x| (x - crate::comments::parse_time(&t).unwrap()).abs() < 5_000), "{m}");
        let now = now_ms() as i64;
        let parsed = crate::comments::parse_time(&t).unwrap();
        assert!((parsed - now).abs() < 5_000, "{t} 与当前时间相差太多");
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 3, 1), 11017);
    }

    #[test]
    fn keys() {
        #[cfg(windows)]
        {
            assert_eq!(path_key(r"C:\A\B.md"), path_key("c:/a/b.md"));
            assert_eq!(path_key(r"\\?\C:\A\B.md"), path_key(r"C:\A\B.md"));
            assert_eq!(path_key(r"\\?\UNC\srv\share\A.md"), path_key(r"\\srv\share\a.md"));
        }
    }
}
