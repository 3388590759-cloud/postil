//! 隐藏的校验 WebView。子进程只接收调用方已经读取的快照，不打开文档或阅读器会话。
use crate::validate::{self, RendererIssue};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    path: String,
    text: String,
    anchor_docs: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderReport {
    pub checked: bool,
    pub issues: Vec<RendererIssue>,
    pub error: Option<String>,
    #[serde(default)]
    pub literal_ranges: Vec<[usize; 2]>,
    #[serde(default)]
    pub anchors: HashSet<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wiki_refs: Vec<validate::WikiRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub anchor_sets: Vec<HashSet<String>>,
    #[serde(default)]
    pub structure: Option<validate::Structure>,
}

impl RenderReport {
    pub fn finish(mut self, path: &Path, text: &str, workspace: Option<&Path>) -> Result<validate::ValidateResult, String> {
        if !self.checked { return Err(self.error.unwrap_or_else(|| "渲染校验未完成".into())); }
        // 掩掉解析器识别出的完整区块，保留行号供链接、标题和脚注诊断使用。
        let refs = (workspace, self.wiki_refs.as_slice(), self.structure.as_ref());
        if self.literal_ranges.is_empty() { return validate::validate_document(path, text, self.issues, &self.anchors, refs, linked_anchors); }
        self.literal_ranges.sort_unstable();
        let mut ranges = self.literal_ranges.into_iter().peekable();
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        let mut masked = String::with_capacity(normalized.len());
        for (i, line) in normalized.split_inclusive('\n').enumerate() {
            while ranges.peek().is_some_and(|r| r[1] <= i) { ranges.next(); }
            if ranges.peek().is_some_and(|r| r[0] <= i) {
                if line.ends_with('\n') { masked.push('\n'); }
            } else { masked.push_str(line); }
        }
        validate::validate_document(path, &masked, self.issues, &self.anchors, refs, linked_anchors)
    }
}

#[tauri::command]
fn render_input(state: State<Mutex<Option<Snapshot>>>) -> Option<Snapshot> {
    state.lock().ok()?.take()
}

#[tauri::command]
fn render_done(app: tauri::AppHandle, report: RenderReport, state: State<mpsc::Sender<RenderReport>>) {
    let _ = state.send(report);
    app.exit(0);
}

fn run_worker() -> Result<(), String> {
    let input: Snapshot = serde_json::from_reader(std::io::stdin().lock()).map_err(|e| e.to_string())?;
    // WebView 启动或解析器无响应时也要释放 MCP 请求和校验进程。
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(60));
        crate::platform::print("后台渲染校验超时\n", true);
        std::process::exit(2);
    });
    let (send, recv) = mpsc::channel();
    let app = tauri::Builder::default()
        .manage(Mutex::new(Some(input)))
        .manage(send)
        .invoke_handler(tauri::generate_handler![render_input, render_done])
        .setup(|app| {
            let result = WebviewWindowBuilder::new(app, "validator", WebviewUrl::App("validate.html".into()))
                .visible(false).focused(false).skip_taskbar(true).incognito(true)
                .data_directory(crate::paths::Paths::resolve().data_dir.join("render-webview"))
                .build();
            if let Err(e) = result {
                let _ = app.state::<mpsc::Sender<RenderReport>>().send(RenderReport {
                    checked: false, issues: vec![], literal_ranges: vec![], anchors: HashSet::new(), wiki_refs: vec![], anchor_sets: vec![], structure: None, error: Some(format!("后台渲染器无法启动：{e}")),
                });
                app.handle().exit(2);
            }
            Ok(())
        })
        .build(crate::app_context()).map_err(|e| e.to_string())?;
    app.run_return(|_, _| {});
    let report: RenderReport = recv.try_recv().map_err(|_| "后台渲染器提前关闭")?;
    serde_json::to_writer(std::io::stdout().lock(), &report).map_err(|e| e.to_string())
}

pub fn worker() -> i32 {
    match run_worker() {
        Ok(()) => 0,
        Err(e) => { crate::platform::print(&format!("{e}\n"), true); 2 }
    }
}

fn run_snapshot(snapshot: &Snapshot) -> Result<RenderReport, String> {
    let mut cmd = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = cmd.arg("--postil-render-stdio").stdin(Stdio::piped())
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    let write = serde_json::to_writer(child.stdin.take().unwrap(), snapshot);
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("后台渲染器退出（{}）：{}", out.status, String::from_utf8_lossy(&out.stderr).trim()));
    }
    write.map_err(|e| e.to_string())?;
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

fn render(path: &str, text: &str) -> Result<RenderReport, String> {
    run_snapshot(&Snapshot { path: path.into(), text: text.into(), anchor_docs: None })
}

// 对同一批跨文件引用只启动一次 Markdown 解析器，不渲染目标文档里的图表。
fn linked_anchors(docs: Vec<String>) -> Result<Vec<HashSet<String>>, String> {
    let report = run_snapshot(&Snapshot { path: String::new(), text: String::new(), anchor_docs: Some(docs) })?;
    if !report.checked { return Err(report.error.unwrap_or_else(|| "无法读取目标标题".into())); }
    Ok(report.anchor_sets)
}

pub fn validate_snapshot(path: &Path, text: &str, workspace: Option<&Path>) -> Result<validate::ValidateResult, String> {
    render(&path.to_string_lossy(), text)?.finish(path, text, workspace)
}

// 旧版 MCP 仍会通过已打开的窗口请求渲染报告。
#[tauri::command]
pub async fn render_snapshot(path: String, text: String) -> Result<RenderReport, String> {
    tauri::async_runtime::spawn_blocking(move || render(&path, &text)).await.map_err(|e| e.to_string())?
}

pub fn validate_cli(path: &str, json: bool) -> i32 {
    let doc = Path::new(path);
    let result = (|| {
        if !crate::docs::is_supported(doc) || !doc.is_file() {
            return Err(format!("请选择已存在且格式受支持的文档：{path}"));
        }
        let data = crate::docs::read_doc(path, None)?;
        validate_snapshot(doc, &data.text, None)
    })();
    let result = match result {
        Ok(result) => result,
        Err(e) => { crate::platform::print(&format!("{e}\n"), true); return 2; }
    };
    let mut output = String::new();
    if json {
        output = serde_json::to_string_pretty(&result).expect("校验报告可序列化");
    } else {
        use std::fmt::Write;
        for issue in &result.issues {
            let level = if issue.severity == "error" { "错误" } else { "警告" };
            let _ = writeln!(output, "第 {} 行 [{level} / {}] {}", issue.line, issue.kind, issue.message);
            if let Some(fix) = &issue.fix_suggestion { let _ = writeln!(output, "建议修复：\n{fix}"); }
        }
        let _ = write!(output, "{} · {} 个错误，{} 个警告", result.path, result.summary.errors, result.summary.warnings);
    }
    crate::platform::print(&format!("{output}\n"), false);
    i32::from(!result.valid)
}
