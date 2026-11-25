//! 小工具：原子写文件、时间戳、哈希、日志
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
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
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{:02}:{:02}",
            l.wYear, l.wMonth, l.wDay, l.wHour, l.wMinute, l.wSecond, if off < 0 { '-' } else { '+' }, a / 60, a % 60
        )
    }
    #[cfg(not(windows))]
    {
        // 其他平台暂用 UTC
        let secs = (now_ms() / 1000) as i64;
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
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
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

/// 写临时文件 → 刷盘 → 原子替换。失败时原文件保持不变（§6.2）
pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    {
        let mut f = File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    let mut last = None;
    // 杀毒软件或索引服务短暂占用目标文件时重试
    for _ in 0..10 {
        match fs::rename(&tmp, path) {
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

/// 路径比较用的键：Windows 上不区分大小写、统一分隔符
pub fn path_key(p: &str) -> String {
    #[cfg(windows)]
    {
        p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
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

    #[test]
    fn atomic_write_replaces() {
        let d = std::env::temp_dir().join(format!("postil-util-{}", std::process::id()));
        let f = d.join("x.json");
        write_atomic(&f, b"one").unwrap();
        write_atomic(&f, b"two").unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"two");
        assert!(!d.join("x.json.tmp").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn local_time_has_offset() {
        let t = now_iso();
        assert!(crate::comments::parse_time(&t).is_some(), "{t}");
        let now = now_ms() as i64;
        let parsed = crate::comments::parse_time(&t).unwrap();
        assert!((parsed - now).abs() < 5_000, "{t} 与当前时间相差太多");
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 3, 1), 11017);
    }

    #[test]
    fn keys() {
        #[cfg(windows)]
        assert_eq!(path_key(r"C:\A\B.md"), path_key("c:/a/b.md"));
    }
}
