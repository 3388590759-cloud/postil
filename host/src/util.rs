//! 小工具：原子写文件、时间戳、哈希、日志
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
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
    fn keys() {
        #[cfg(windows)]
        assert_eq!(path_key(r"C:\A\B.md"), path_key("c:/a/b.md"));
    }
}
