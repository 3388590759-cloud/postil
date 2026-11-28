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

    /// 单文件批注存储模式与原文写入确认记录（F4.3、§6.2）
    pub fn comment_storage_file(&self) -> PathBuf {
        self.data_dir.join("comment-storage.json")
    }

    /// 原文模式批注的本地历史记录目录（F4.3：AI 删掉注释时记入历史，可查看或恢复）
    pub fn inline_history_dir(&self) -> PathBuf {
        self.data_dir.join("inline-history")
    }

    /// 原文模式批注的本地文件锁目录（不污染文档目录，不创建 `.postil/`）
    pub fn locks_dir(&self) -> PathBuf {
        self.data_dir.join("locks")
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
