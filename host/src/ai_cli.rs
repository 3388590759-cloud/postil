//! 用户从批注栏发起的一次命令行审阅。预览由宿主保存，确认只能消费本窗口的同一份命令。
use crate::{cli::path_string, commands, comments, review, settings, util::path_key, wm::core};
use notify::{EventKind, RecursiveMode, Watcher};
use process_wrap::std::{CommandWrap, KillOnDrop};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};
use tauri::{ipc::Channel, AppHandle, Manager, Runtime, WebviewWindow};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
struct Template {
    name: String,
    program: String,
    args: Vec<String>,
    #[serde(default)]
    stdin: String,
    #[serde(
        default,
        rename = "outputEncoding",
        skip_serializing_if = "Option::is_none"
    )]
    output_encoding: Option<String>,
}

fn template(id: &str, cfg: &Value) -> Result<Template, String> {
    let (name, program, args): (_, _, &[&str]) = match id {
        "claude" => (
            "Claude Code",
            "claude",
            &["-p", "--permission-mode", "acceptEdits"],
        ),
        "codex" => (
            "Codex",
            "codex",
            &[
                "exec",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check",
                "-",
            ],
        ),
        "gemini" => (
            "Gemini CLI",
            "gemini",
            &[
                "--approval-mode",
                "auto_edit",
                "-p",
                "请处理标准输入中的审阅意见。",
            ],
        ),
        _ => {
            let t: Template = serde_json::from_value(cfg["ai"]["commandTemplates"][id].clone())
                .map_err(|_| "找不到这个命令模板，或模板格式有误".to_string())?;
            if t.program.trim().is_empty() || t.name.trim().is_empty() {
                return Err("请填写工具名称和可执行程序".into());
            }
            return Ok(t);
        }
    };
    Ok(Template {
        name: name.into(),
        program: program.into(),
        args: args.iter().map(|s| s.to_string()).collect(),
        stdin: "{prompt}".into(),
        output_encoding: None,
    })
}

/// 单遍替换，批注中的 {file}、引号和换行始终是数据。
fn expand(mut text: &str, vars: &[(&str, &str)]) -> String {
    let mut result = String::new();
    while let Some(i) = text.find('{') {
        result.push_str(&text[..i]);
        text = &text[i..];
        if let Some((key, value)) = vars.iter().find(|(key, _)| text.starts_with(key)) {
            result.push_str(value);
            text = &text[key.len()..];
        } else {
            result.push('{');
            text = &text[1..];
        }
    }
    result.push_str(text);
    result
}

fn path_dirs() -> Vec<PathBuf> {
    env::var_os("PATH")
        .map(|p| env::split_paths(&p).filter(|p| p.is_absolute()).collect())
        .unwrap_or_default()
}

// 不让工作目录里的同名程序遮住已确认工具。Windows 优先按 PATH 顺序解析原生程序或 npm 的实际入口。
fn resolve(program: &str) -> Result<(String, Vec<String>), String> {
    let p = Path::new(program);
    let dirs = path_dirs();
    let candidates = if p.is_absolute() {
        vec![p.to_owned()]
    } else if p.components().count() == 1 {
        dirs.iter().map(|d| d.join(p)).collect()
    } else {
        return Err("程序请填写绝对路径或 PATH 中的名称".into());
    };
    for mut candidate in candidates {
        #[cfg(windows)]
        {
            if candidate.extension().is_none() {
                candidate.set_extension("exe");
            }
            let exe = candidate
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe") || s.eq_ignore_ascii_case("com"));
            if exe && candidate.is_file() {
                return Ok((path_string(&candidate), vec![]));
            }
            if p.extension()
                .is_some_and(|s| !s.eq_ignore_ascii_case("cmd"))
            {
                continue;
            }
            let shim = candidate.with_extension("cmd");
            let dir = shim.parent().unwrap();
            if let Ok(contents) = fs::read_to_string(&shim) {
                // npm 的 Windows 启动器最后一行把 %* 传给固定 JS 或原生入口。
                // 直接运行该入口，支持自定义 npm 工具，提示词不会经过 cmd 的二次解析。
                let Some(entry) = npm_entry(&contents) else {
                    continue;
                };
                let script = dir.join(entry);
                if !script.is_file() {
                    continue;
                }
                if script
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
                {
                    return Ok((path_string(&script), vec![]));
                }
                if script.extension().is_some_and(|s| {
                    ["js", "cjs", "mjs"]
                        .iter()
                        .any(|ext| s.eq_ignore_ascii_case(ext))
                }) {
                    let node = std::iter::once(dir.to_owned())
                        .chain(dirs.iter().cloned())
                        .map(|d| d.join("node.exe"))
                        .find(|p| p.is_file())
                        .ok_or("npm 工具需要 node.exe")?;
                    return Ok((path_string(&node), vec![path_string(&script)]));
                }
            }
        }
        #[cfg(not(windows))]
        if candidate.is_file() {
            return Ok((path_string(&candidate), vec![]));
        }
    }
    Err(format!(
        "找不到可执行程序 {program}。请先安装工具、检查 PATH，或在自定义模板中指定解释器和脚本。"
    ))
}

#[cfg(any(windows, test))]
fn npm_entry(shim: &str) -> Option<&str> {
    let line = shim.trim_end().lines().last()?;
    let (_, target) = line.rsplit_once(r#""%dp0%\"#)?;
    let (relative, suffix) = target.split_once('"')?;
    (suffix.trim() == "%*" && !relative.contains('%') && !Path::new(relative).is_absolute())
        .then_some(relative)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    id: u64,
    tool: String,
    file: String,
    cwd: String,
    argv: Vec<String>,
    stdin: String,
    count: usize,
    trusted: bool,
    warning: Option<String>,
}

struct Plan {
    preview: Preview,
    tool_id: String,
    trust_scope: String,
    signature: String,
    ids: HashSet<String>,
    prompt: String,
    locs: HashMap<String, review::Loc>,
    file_hash: String,
    output_encoding: &'static encoding_rs::Encoding,
}

#[derive(Default)]
struct Slots {
    pending: HashMap<String, Plan>,
    running: HashMap<String, (u64, Arc<AtomicBool>)>,
}
#[derive(Default)]
pub struct Runs(Mutex<Slots>);

impl Runs {
    pub fn close(&self, label: &str) {
        let mut slots = self.0.lock().unwrap();
        slots.pending.remove(label);
        if let Some((_, flag)) = slots.running.remove(label) {
            flag.store(true, Ordering::Release);
        }
    }
}

fn context<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    path: &str,
) -> Result<(String, String), String> {
    let c = core(app);
    let workspace = {
        let st = c.lock();
        let w = st.win(label).ok_or("窗口已关闭")?;
        if w.find_tab(&path_key(path)).is_none() {
            return Err("请重新打开目标文档".into());
        }
        w.workspace.clone()
    };
    let file = fs::canonicalize(path).map_err(|e| e.to_string())?;
    let parent = file.parent().ok_or("文档缺少父目录")?;
    let workspace = workspace.and_then(|ws| fs::canonicalize(ws).ok());
    let cwd = workspace
        .as_deref()
        .filter(|ws| file.starts_with(ws))
        .unwrap_or(parent);
    Ok((path.to_owned(), path_string(cwd)))
}

fn file_hash(path: &str) -> Result<String, String> {
    crate::docs::check_doc(path, None, None, false)?
        .hash
        .ok_or_else(|| "文档已被删除".into())
}

#[tauri::command]
pub async fn ai_cli_prepare<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    tool: String,
    mut locs: HashMap<String, review::Loc>,
    page_hash: Option<String>,
) -> Result<Preview, String> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let label = window.label();
    let (file, cwd) = context(&app, label, &path)?;
    let hash = file_hash(&file)?;
    if page_hash.as_ref() != Some(&hash) {
        locs.clear();
    }
    let prompt = commands::review_prompt(app.clone(), path, locs.clone()).await?;
    if file_hash(&file)? != hash {
        return Err("生成预览期间文档已变化，请重新预览".into());
    }
    if prompt.count == 0 {
        return Err("没有待处理的批注".into());
    }
    let cfg = commands::get_settings(app.clone());
    let t = template(&tool, &cfg)?;
    let output_encoding = match t.output_encoding.as_deref().unwrap_or("utf-8") {
        "utf-8" => encoding_rs::UTF_8,
        "gbk" => encoding_rs::GBK,
        other => return Err(format!("不支持的命令行输出编码：{other}")),
    };
    let (exe, prefix) = resolve(&t.program)?;
    let signature = json!([t, exe, prefix]).to_string();
    let scope = json!([tool, path_key(&cwd)]).to_string();
    let parent = Path::new(&file).parent().ok_or("文档缺少父目录")?;
    let dir = path_string(parent);
    let vars = [
        ("{prompt}", prompt.text.as_str()),
        ("{file}", &file),
        ("{dir}", &dir),
        ("{workspace}", &cwd),
    ];
    let mut argv = vec![exe];
    argv.extend(prefix);
    argv.extend(t.args.iter().map(|a| expand(a, &vars)));
    let stdin = expand(&t.stdin, &vars);
    let preview = Preview {
        id: NEXT.fetch_add(1, Ordering::Relaxed),
        tool: t.name,
        file,
        cwd,
        argv,
        stdin,
        count: prompt.count,
        trusted: cfg["ai"]["confirmCli"] != "always" && cfg["ai"]["commandTrust"][&scope].as_str() == Some(&signature),
        warning: prompt.template_error,
    };
    let runs = app.state::<Runs>();
    let mut slots = runs.0.lock().unwrap();
    if slots.running.contains_key(label) {
        return Err("本窗口已有 AI 任务正在运行".into());
    }
    slots.pending.insert(
        label.into(),
        Plan {
            preview: preview.clone(),
            tool_id: tool,
            trust_scope: scope,
            signature,
            ids: prompt.ids.into_iter().collect(),
            prompt: prompt.text,
            locs,
            file_hash: hash,
            output_encoding,
        },
    );
    Ok(preview)
}

#[tauri::command]
pub fn ai_cli_stop<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>, id: u64) {
    let runs = app.state::<Runs>();
    let mut slots = runs.0.lock().unwrap();
    if let Some((current, flag)) = slots.running.get(window.label()) {
        if id == *current {
            flag.store(true, Ordering::Release);
        }
    }
    if slots
        .pending
        .get(window.label())
        .is_some_and(|p| p.preview.id == id)
    {
        slots.pending.remove(window.label());
    }
}

#[tauri::command]
pub async fn ai_cli_start<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    id: u64,
    confirmed: bool,
    remember: bool,
    output: Channel<Vec<Chunk>>,
) -> Result<Value, String> {
    let label = window.label();
    let runs = app.state::<Runs>();
    let flag = Arc::new(AtomicBool::new(false));
    let plan = {
        let mut slots = runs.0.lock().unwrap();
        if slots.running.contains_key(label)
            || slots.pending.get(label).map(|p| p.preview.id) != Some(id)
        {
            return Err("预览已过期，请重新选择工具".into());
        }
        let plan = slots.pending.remove(label).unwrap();
        slots.running.insert(label.into(), (id, flag.clone()));
        plan
    };
    let result = async {
        let p = &plan.preview;
        let (file, cwd) = context(&app, label, &p.file)?;
        let cfg = commands::get_settings(app.clone());
        let t = template(&plan.tool_id, &cfg)?;
        let (exe, prefix) = resolve(&t.program)?;
        if cwd != p.cwd
            || file_hash(&file)? != plan.file_hash
            || json!([t, exe, prefix]).to_string() != plan.signature
        {
            return Err("文档、工作区或命令模板已变化，请重新预览".into());
        }
        let allow_remember = cfg["ai"]["confirmCli"] != "always";
        if !confirmed && (!allow_remember
            || cfg["ai"]["commandTrust"][&plan.trust_scope].as_str() != Some(&plan.signature))
        {
            return Err("请先确认本工具在当前工作区的命令".into());
        }
        if confirmed && remember && allow_remember {
            commands::set_settings(
                app.clone(),
                json!({"ai":{"commandTrust":{(&plan.trust_scope): &plan.signature}}}),
                None,
            )
            .await?;
        }
        let run_app = app.clone();
        let mode = settings::comment_storage(&cfg);
        let result =
            tauri::async_runtime::spawn_blocking(move || run(&run_app, plan, mode, flag, output))
                .await
                .map_err(|e| e.to_string())??;
        commands::review_synced(&app, Ok(result.1));
        Ok(result.0)
    }
    .await;
    runs.0.lock().unwrap().running.remove(label);
    result
}

#[derive(Serialize)]
pub struct Chunk {
    stream: &'static str,
    text: String,
}

// 两条管道独立读取。UI 缓慢或输出突发时有界保留尾部，Unicode 可跨 read 边界。
#[derive(Default)]
struct Buffer {
    chunks: VecDeque<Chunk>,
    bytes: usize,
    omitted: bool,
}
impl Buffer {
    fn push(&mut self, stream: &'static str, text: String) {
        if text.is_empty() {
            return;
        }
        self.bytes += text.len();
        self.chunks.push_back(Chunk { stream, text });
        while self.bytes > 256 * 1024 || self.chunks.len() > 2048 {
            self.bytes -= self.chunks.pop_front().unwrap().text.len();
            self.omitted = true;
        }
    }
    fn drain(&mut self) -> Vec<Chunk> {
        if self.omitted {
            self.chunks.push_front(Chunk {
                stream: "info",
                text: "\n[较早输出已折叠]\n".into(),
            });
        }
        self.bytes = 0;
        self.omitted = false;
        self.chunks.drain(..).collect()
    }
}

fn reader(
    mut pipe: impl Read + Send + 'static,
    stream: &'static str,
    buffer: Arc<Mutex<Buffer>>,
    encoding: &'static encoding_rs::Encoding,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut decoder = encoding.new_decoder_without_bom_handling();
        let mut warned = false;
        let mut buf = [0u8; 8192];
        loop {
            let n = match pipe.read(&mut buf) {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    buffer
                        .lock()
                        .unwrap()
                        .push("info", format!("\n{stream} 读取失败：{e}\n"));
                    break;
                }
            };
            let mut s = String::with_capacity(decoder.max_utf8_buffer_length(n).unwrap());
            let (_, consumed, malformed) = decoder.decode_to_string(&buf[..n], &mut s, n == 0);
            debug_assert_eq!(consumed, n);
            let mut pending = buffer.lock().unwrap();
            if malformed && !warned {
                warned = true;
                pending.push(
                    "info",
                    format!(
                        "\n{stream} 含有无法按 {} 解码的字节，请核对工具的输出编码。\n",
                        encoding.name()
                    ),
                );
            }
            pending.push(stream, s);
            if n == 0 {
                break;
            }
        }
    })
}

#[derive(Default)]
struct Snapshot {
    files: BTreeMap<PathBuf, (u64, Option<SystemTime>)>,
    unknown: HashSet<PathBuf>,
}

impl Snapshot {
    fn confirms_absence(&self, path: &Path) -> bool {
        !self.files.contains_key(path) && !path.ancestors().any(|p| self.unknown.contains(p))
    }
}

fn snapshot(root: &Path, cancel: Option<&AtomicBool>) -> Snapshot {
    let mut snapshot = Snapshot::default();
    let mut dirs = vec![PathBuf::new()];
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = fs::read_dir(root.join(&dir)) else {
            snapshot.unknown.insert(dir);
            continue;
        };
        for entry in entries {
            if cancel.is_some_and(|f| f.load(Ordering::Acquire)) || snapshot.files.len() >= 200_000
            {
                snapshot.unknown.insert(dir);
                snapshot.unknown.extend(dirs);
                return snapshot;
            }
            let Ok(entry) = entry else {
                snapshot.unknown.insert(dir.clone());
                continue;
            };
            if entry.file_name() == ".git" {
                continue;
            }
            let relative = dir.join(entry.file_name());
            let Ok(m) = entry.metadata() else {
                snapshot.unknown.insert(relative);
                continue;
            };
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 {
                    continue;
                }
            }
            if m.is_dir() {
                dirs.push(relative);
            } else if m.is_file() {
                snapshot
                    .files
                    .insert(relative, (m.len(), m.modified().ok()));
            }
        }
    }
    snapshot
}

fn changes(before: &Snapshot, after: &Snapshot, touched: &HashSet<PathBuf>) -> Vec<Value> {
    let mut changes = Vec::new();
    for (path, stamp) in &after.files {
        let previous = before.files.get(path);
        if previous.is_none() && !before.confirms_absence(path) {
            continue;
        }
        if previous != Some(stamp) || touched.contains(path) {
            changes.push(
                json!({"path":path, "kind": if previous.is_some() { "修改" } else { "新增" }}),
            );
        }
    }
    for path in before.files.keys().filter(|p| after.confirms_absence(p)) {
        changes.push(json!({"path":path, "kind":"删除"}));
    }
    changes
}

fn run<R: Runtime>(
    app: &AppHandle<R>,
    plan: Plan,
    mode: crate::inline::StorageMode,
    flag: Arc<AtomicBool>,
    output: Channel<Vec<Chunk>>,
) -> Result<(Value, Option<review::Synced>), String> {
    let p = &plan.preview;
    let cwd = Path::new(&p.cwd);
    let doc = Path::new(&p.file);
    let before = snapshot(cwd, Some(&flag));
    if flag.load(Ordering::Acquire) {
        return Err("已停止，工具尚未启动".into());
    }
    // 补上同长度且写回旧时间戳的覆盖。两端目录快照用于排除临时文件、识别新增和删除。
    let touched = Arc::new(Mutex::new(HashSet::new()));
    let observed = touched.clone();
    let watch_root = cwd.to_owned();
    let missed = Arc::new(AtomicBool::new(false));
    let watch_error = missed.clone();
    let _watcher = notify::recommended_watcher(move |ev: notify::Result<notify::Event>| {
        let Ok(ev) = ev else {
            watch_error.store(true, Ordering::Relaxed);
            return;
        };
        if ev.need_rescan() {
            watch_error.store(true, Ordering::Relaxed);
        }
        if !matches!(ev.kind, EventKind::Modify(_) | EventKind::Create(_)) {
            return;
        }
        let mut seen = observed.lock().unwrap();
        for p in ev.paths {
            if seen.len() >= 200_000 {
                watch_error.store(true, Ordering::Relaxed);
                break;
            }
            if let Ok(relative) = p.strip_prefix(&watch_root) {
                seen.insert(relative.to_owned());
            }
        }
    })
    .and_then(|mut watcher| {
        watcher.watch(cwd, RecursiveMode::Recursive)?;
        Ok(watcher)
    });
    let mut cmd = Command::new(&p.argv[0]);
    cmd.args(&p.argv[1..])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut command = CommandWrap::from(cmd);
    #[cfg(windows)]
    command
        .wrap(process_wrap::std::CreationFlags(0x08000000))
        .wrap(process_wrap::std::JobObject);
    #[cfg(unix)]
    command.wrap(process_wrap::std::ProcessGroup::leader());
    let prompt = commands::current_review_prompt(app, doc, &plan.locs)?;
    if prompt.text != plan.prompt || prompt.ids.into_iter().collect::<HashSet<_>>() != plan.ids {
        return Err("待处理批注已变化，请重新预览".into());
    }
    if file_hash(&p.file)? != plan.file_hash {
        return Err("准备期间文档已变化，请重新预览".into());
    }
    if flag.load(Ordering::Acquire) {
        return Err("已停止，工具尚未启动".into());
    }
    let mut child = command
        .wrap(KillOnDrop)
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", p.tool))?;
    let buffer = Arc::new(Mutex::new(Buffer::default()));
    let stdout = reader(
        child.stdout().take().unwrap(),
        "stdout",
        buffer.clone(),
        plan.output_encoding,
    );
    let stderr = reader(
        child.stderr().take().unwrap(),
        "stderr",
        buffer.clone(),
        plan.output_encoding,
    );
    let mut stdin = child.stdin().take().unwrap();
    let input = p.stdin.clone();
    let writer = thread::spawn(move || stdin.write_all(input.as_bytes()));
    let flush = || {
        let chunks = buffer.lock().unwrap().drain();
        if !chunks.is_empty() && output.send(chunks).is_err() {
            flag.store(true, Ordering::Release);
        }
    };
    let mut stopped = false;
    let status = loop {
        flush();
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if !stopped && flag.load(Ordering::Acquire) {
            child
                .start_kill()
                .map_err(|e| format!("停止进程树失败：{e}"))?;
            stopped = true;
        }
        thread::sleep(Duration::from_millis(60));
    };
    let _ = stdout.join();
    let _ = stderr.join();
    flush();
    let mut warnings = Vec::new();
    if let Ok(Err(e)) = writer.join() {
        if !stopped {
            warnings.push(format!("工具未读完标准输入：{e}"));
        }
    }
    let paths = &core(app).paths;
    let synced = review::sync_with(paths, doc, mode).unwrap_or_else(|e| {
        warnings.push(format!("同步审阅文件失败：{e}"));
        None
    });
    let counts = comments::load_with(paths, doc, mode, true)
        .map(|s| {
            let resolved = s
                .comments
                .iter()
                .filter(|c| {
                    c["status"] == "resolved"
                        && c["id"].as_str().is_some_and(|id| plan.ids.contains(id))
                })
                .count();
            let removed = s
                .history
                .iter()
                .filter(|h| plan.ids.contains(&h.id) && h.reason == "removed-externally")
                .count();
            (resolved, removed)
        })
        .map_err(|e| warnings.push(format!("无法读取结束时的批注：{e}")))
        .ok();
    let after = snapshot(cwd, None);
    if !before.unknown.is_empty() || !after.unknown.is_empty() {
        warnings.push("目录部分不可读或超出 20 万文件，变动清单可能不完整".into());
    }
    if _watcher.is_err() || missed.load(Ordering::Relaxed) {
        warnings.push("部分文件监视事件不可用，已用文件大小和修改时间核对".into());
    }
    let files = changes(&before, &after, &touched.lock().unwrap());
    Ok((
        json!({ "stopped": stopped, "code":status.code(), "files":files, "resolved":counts.map(|c| c.0), "removed":counts.map(|c| c.1), "warnings":warnings }),
        synced,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_values_are_inserted_once_and_stay_in_one_argument() {
        let prompt = "两行意见\n{file} & '文档' | 继续";
        let vars = [("{prompt}", prompt), ("{file}", "C:\\报告 A.md")];
        assert_eq!(expand("--task={prompt}", &vars), format!("--task={prompt}"));
        assert_eq!(
            expand("{{file}} {unknown} {file}", &vars),
            "{C:\\报告 A.md} {unknown} C:\\报告 A.md"
        );
    }

    #[test]
    fn builtins_accept_long_prompts_on_stdin_and_invalid_templates_fail_closed() {
        let cfg = json!({"ai":{"commandTemplates":{"bad":{"name":"invalid","args":3}}}});
        for id in ["claude", "codex", "gemini"] {
            let t = template(id, &cfg).unwrap();
            assert_eq!(t.stdin, "{prompt}");
            assert!(!t.args.iter().any(|arg| arg.contains("{prompt}")));
        }
        assert!(template("bad", &cfg).is_err());
        assert!(template("unknown", &cfg).is_err());
        assert!(resolve("subdir/tool").is_err());
    }

    #[test]
    fn output_burst_retains_the_tail_and_marks_omissions() {
        let mut buf = Buffer::default();
        for n in 0..3000 {
            buf.push("stdout", n.to_string());
        }
        let tail = buf.drain();
        assert_eq!(tail.first().unwrap().stream, "info");
        assert_eq!(tail.last().unwrap().text, "2999");
        assert!(buf.drain().is_empty());
    }
}
