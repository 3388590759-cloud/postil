//! 数据目录：会话、文件状态、WebView 数据、日志都放在这里
//!
//! 优先级：环境变量 `POSTIL_DATA_DIR`（测试隔离用）→ exe 旁有 `portable` 标记文件时用 exe 旁的 `data/`
//! （便携模式，F1-09）→ 系统用户数据目录（Windows：`%APPDATA%\Postil`）。
use std::env;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Paths {
    pub data_dir: PathBuf,
    pub portable: bool,
}

impl Paths {
    pub fn resolve() -> Paths {
        if let Some(d) = env::var_os("POSTIL_DATA_DIR").filter(|s| !s.is_empty()) {
            return Paths { data_dir: PathBuf::from(d), portable: false };
        }
        if let Some(dir) = env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
            if dir.join("portable").is_file() {
                return Paths { data_dir: dir.join("data"), portable: true };
            }
        }
        Paths { data_dir: default_dir(), portable: false }
    }

    pub fn ensure(&self) {
        let _ = std::fs::create_dir_all(&self.data_dir);
    }

    pub fn session_file(&self) -> PathBuf {
        self.data_dir.join("session.json")
    }

    pub fn file_state_file(&self) -> PathBuf {
        self.data_dir.join("file-state.json")
    }

    pub fn webview_dir(&self) -> PathBuf {
        self.data_dir.join("webview")
    }

    pub fn log_file(&self) -> PathBuf {
        self.data_dir.join("postil.log")
    }

    /// 未保存内容的备份（F3-05）
    pub fn backup_dir(&self) -> PathBuf {
        self.data_dir.join("backups")
    }

    pub fn settings_file(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    /// 内置欢迎文档目录（F13-01）
    pub fn welcome_dir(&self) -> PathBuf {
        self.data_dir.join("welcome")
    }
}

fn default_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(a) = env::var_os("APPDATA") {
            return PathBuf::from(a).join("Postil");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(h) = env::var_os("HOME") {
            return PathBuf::from(h).join("Library/Application Support/Postil");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(x) = env::var_os("XDG_CONFIG_HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(x).join("postil");
        }
        if let Some(h) = env::var_os("HOME") {
            return PathBuf::from(h).join(".config/postil");
        }
    }
    env::temp_dir().join("Postil")
}
