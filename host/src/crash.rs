//! Crash diagnostics have their own allowlisted log. The ordinary log can contain paths or document errors.
use crate::paths::Paths;
use crate::util::{now_ms, write_atomic};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Runtime};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Event {
    Startup,
    WindowsCreated,
    NativePanic,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    time_ms: u64,
    event: Event,
}

#[derive(Deserialize, Serialize)]
struct Record {
    postil: String,
    os: String,
    architecture: String,
    windows_build: Option<String>,
    webview2: Option<String>,
    portable: bool,
    log: Vec<Entry>,
}

impl Record {
    fn new(paths: &Paths) -> Self {
        let (windows_build, webview2) = versions();
        Self {
            postil: crate::commands::VERSION.into(),
            os: std::env::consts::OS.into(),
            architecture: std::env::consts::ARCH.into(),
            windows_build,
            webview2,
            portable: paths.portable,
            log: Vec::new(),
        }
    }
}

fn read(path: &std::path::Path) -> Option<Record> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(4097)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 4096 {
        return None;
    }
    let mut record: Record = serde_json::from_slice(&bytes).ok()?;
    record.postil = semver::Version::parse(&record.postil).ok()?.to_string();
    if !matches!(record.os.as_str(), "windows" | "macos" | "linux") {
        return None;
    }
    if !matches!(
        record.architecture.as_str(),
        "x86_64" | "x86" | "aarch64" | "arm"
    ) {
        return None;
    }
    record.windows_build = record.windows_build.and_then(numeric_version);
    record.webview2 = record.webview2.and_then(numeric_version);
    record.log.truncate(12);
    Some(record)
}

fn numeric_version(value: String) -> Option<String> {
    (!value.is_empty()
        && value.len() <= 32
        && value.bytes().all(|c| c.is_ascii_digit() || c == b'.'))
    .then_some(value)
}

#[cfg(windows)]
fn versions() -> (Option<String>, Option<String>) {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY};
    use winreg::RegKey;
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
    let build = machine
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .and_then(|k| k.get_value("CurrentBuildNumber"))
        .ok()
        .and_then(numeric_version);
    let runtime = r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let webview = machine
        .open_subkey_with_flags(runtime, KEY_READ | KEY_WOW64_32KEY)
        .or_else(|_| RegKey::predef(HKEY_CURRENT_USER).open_subkey(runtime))
        .and_then(|k| k.get_value("pv"))
        .ok()
        .and_then(numeric_version);
    (build, webview)
}

#[cfg(not(windows))]
fn versions() -> (Option<String>, Option<String>) {
    (None, None)
}

pub struct Run {
    marker: PathBuf,
    state: Mutex<Record>,
}

impl Run {
    pub fn start(paths: &Paths) -> std::sync::Arc<Self> {
        let marker = paths.data_dir.join("crash-running.json");
        if let Some(previous) = read(&marker) {
            if let Ok(bytes) = serde_json::to_vec_pretty(&previous) {
                if write_atomic(&paths.data_dir.join("crash-report.json"), &bytes).is_ok() {
                    crate::log_info!("发现上次异常退出，已生成本地诊断报告");
                }
            }
        }
        let run = std::sync::Arc::new(Self {
            marker,
            state: Mutex::new(Record::new(paths)),
        });
        run.record(Event::Startup);
        let watcher = run.clone();
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            watcher.record(Event::NativePanic);
            previous_hook(info);
        }));
        run
    }

    fn record(&self, event: Event) {
        // A panic in diagnostics must never try to acquire the same lock again.
        if let Ok(mut record) = self.state.try_lock() {
            if record.log.len() == 12 {
                record.log.remove(1);
            }
            record.log.push(Entry {
                time_ms: now_ms(),
                event,
            });
            if let Ok(bytes) = serde_json::to_vec(&*record) {
                let _ = write_atomic(&self.marker, &bytes);
            }
        }
    }

    pub fn ready(&self) {
        self.record(Event::WindowsCreated);
    }

    pub fn clean_exit(&self) {
        let _state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let _ = std::fs::remove_file(&self.marker);
    }
}

#[tauri::command]
pub fn crash_report<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    let paths = &crate::wm::core(&app).paths;
    let record = read(&paths.data_dir.join("crash-report.json"))?;
    serde_json::to_string_pretty(&record).ok()
}
