//! F5-04 AI 工具一键配置：检测本机已安装的工具 → 展示要写入的配置差异 → 确认后先备份原配置再原子写入。
//!
//! 目标工具与官方路径：
//! - Claude Code：`~/.claude.json`（`mcpServers.postil`，同步提供 `claude mcp add --scope user postil -- "<exe>" mcp`）
//! - Codex：`~/.codex/config.toml`（`[mcp_servers.postil]`，`toml_edit` 保注释编辑；同步提供 `codex mcp add postil -- "<exe>" mcp`）
//! - Cursor：`~/.cursor/mcp.json`（`mcpServers.postil`）
//! - Windsurf：`~/.codeium/windsurf/mcp_config.json`（`mcpServers.postil`）
//! - Gemini CLI：`~/.gemini/settings.json`（`mcpServers.postil`）
//!
//! 测试隔离：设置环境变量 `POSTIL_AI_HOME` 后，所有配置路径均解析到该目录下，不触碰用户真实配置。
use crate::cli::path_string;
use crate::util::{create_atomic, now_iso, path_key, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigFormat {
    /// JSON：`mcpServers.postil = { type: "stdio", command, args }`
    JsonWithType,
    /// JSON：`mcpServers.postil = { command, args }`
    JsonStandard,
    /// TOML：`[mcp_servers.postil]` `command` / `args`
    TomlCodex,
}

#[derive(Debug, Clone, Copy)]
struct ToolSpec {
    id: &'static str,
    name: &'static str,
    rel_config: &'static str,
    rel_dir: &'static str,
    cli_bin: &'static str,
    format: ConfigFormat,
    doc_note: &'static str,
}

const TOOLS: &[ToolSpec] = &[
    ToolSpec {
        id: "claude-code",
        name: "Claude Code",
        rel_config: ".claude.json",
        rel_dir: ".claude",
        cli_bin: "claude",
        format: ConfigFormat::JsonWithType,
        doc_note: "用户级配置 ~/.claude.json（等同于 claude mcp add --scope user）",
    },
    ToolSpec {
        id: "codex",
        name: "Codex",
        rel_config: ".codex/config.toml",
        rel_dir: ".codex",
        cli_bin: "codex",
        format: ConfigFormat::TomlCodex,
        doc_note: "全局配置 ~/.codex/config.toml（保留原有注释与排版）",
    },
    ToolSpec {
        id: "cursor",
        name: "Cursor",
        rel_config: ".cursor/mcp.json",
        rel_dir: ".cursor",
        cli_bin: "cursor",
        format: ConfigFormat::JsonStandard,
        doc_note: "全局配置 ~/.cursor/mcp.json",
    },
    ToolSpec {
        id: "windsurf",
        name: "Windsurf",
        rel_config: ".codeium/windsurf/mcp_config.json",
        rel_dir: ".codeium/windsurf",
        cli_bin: "windsurf",
        format: ConfigFormat::JsonStandard,
        doc_note: "全局配置 ~/.codeium/windsurf/mcp_config.json",
    },
    ToolSpec {
        id: "gemini-cli",
        name: "Gemini CLI",
        rel_config: ".gemini/settings.json",
        rel_dir: ".gemini",
        cli_bin: "gemini",
        format: ConfigFormat::JsonStandard,
        doc_note: "用户级配置 ~/.gemini/settings.json",
    },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub id: String,
    pub name: String,
    pub config_path: String,
    pub doc_note: String,
    pub installed: bool,
    pub config_exists: bool,
    /// configured | stale | not_configured | error
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusReport {
    pub exe: String,
    pub mcp_command: String,
    pub configured_count: usize,
    pub tools: Vec<ToolStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    /// context | add | del
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub tool_id: String,
    pub tool_name: String,
    pub action: String,
    pub config_path: String,
    pub exists: bool,
    pub changed: bool,
    pub expect_hash: String,
    pub before: String,
    pub after: String,
    pub diff: Vec<DiffLine>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_command: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub ok: bool,
    pub tool_id: String,
    pub action: String,
    pub config_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    pub tool: ToolStatus,
}

fn spec_of(id: &str) -> Result<&'static ToolSpec, String> {
    TOOLS.iter().find(|t| t.id == id).ok_or_else(|| format!("不支持的 AI 工具：{id}"))
}

pub fn home_dir() -> Option<PathBuf> {
    if let Some(v) = env::var_os("POSTIL_AI_HOME").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(v));
    }
    #[cfg(windows)]
    {
        if let Some(v) = env::var_os("USERPROFILE").filter(|s| !s.is_empty()) {
            return Some(PathBuf::from(v));
        }
    }
    env::var_os("HOME").filter(|s| !s.is_empty()).map(PathBuf::from)
}

fn isolated_home() -> bool {
    env::var_os("POSTIL_AI_HOME").is_some_and(|s| !s.is_empty())
}

pub fn current_exe_string() -> String {
    env::current_exe().map(|p| path_string(&p)).unwrap_or_else(|_| "postil".into())
}

fn config_path_for(home: &Path, spec: &ToolSpec) -> PathBuf {
    let mut p = home.to_path_buf();
    for seg in spec.rel_config.split('/') {
        p.push(seg);
    }
    p
}

fn dir_path_for(home: &Path, spec: &ToolSpec) -> PathBuf {
    let mut p = home.to_path_buf();
    for seg in spec.rel_dir.split('/') {
        p.push(seg);
    }
    p
}

fn cli_hint(spec: &ToolSpec, exe: &str) -> Option<String> {
    let q = if exe.contains(' ') { format!("\"{exe}\"") } else { exe.to_string() };
    match spec.id {
        "claude-code" => Some(format!("claude mcp add --scope user postil -- {q} mcp")),
        "codex" => Some(format!("codex mcp add postil -- {q} mcp")),
        _ => None,
    }
}

fn find_on_path(bin: &str) -> bool {
    let Some(path_var) = env::var_os("PATH") else { return false };
    #[cfg(windows)]
    let exts: &[&str] = &[".exe", ".cmd", ".bat", ".ps1", ""];
    #[cfg(not(windows))]
    let exts: &[&str] = &[""];
    for dir in env::split_paths(&path_var) {
        for ext in exts {
            if dir.join(format!("{bin}{ext}")).is_file() {
                return true;
            }
        }
    }
    false
}

fn detect_installed(home: &Path, spec: &ToolSpec) -> bool {
    if config_path_for(home, spec).is_file() || dir_path_for(home, spec).is_dir() {
        return true;
    }
    if isolated_home() {
        return env::var("POSTIL_AI_TEST_INSTALLED")
            .ok()
            .is_some_and(|s| s.split(',').any(|x| x.trim() == spec.id));
    }
    if spec.id == "windsurf" && home.join(".codeium").is_dir() {
        return true;
    }
    #[cfg(windows)]
    if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        if spec.id == "cursor" && local.join("Programs").join("cursor").is_dir() {
            return true;
        }
        if spec.id == "windsurf" && local.join("Programs").join("Windsurf").is_dir() {
            return true;
        }
    }
    find_on_path(spec.cli_bin)
}

fn read_existing(path: &Path) -> Result<Option<(Vec<u8>, String)>, String> {
    match crate::docs::read_retry(path) {
        Ok(bytes) => {
            let s = String::from_utf8(bytes.clone()).map_err(|_| "配置文件不是有效的 UTF-8 文本".to_string())?;
            Ok(Some((bytes, s)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取配置失败：{e}")),
    }
}

fn same_cmd_and_args(cmd: &str, args: &[String], exe: &str) -> bool {
    let args_ok = args.len() == 1 && args[0] == "mcp";
    if !args_ok {
        return false;
    }
    let a = path_key(cmd.trim());
    let b = path_key(exe.trim());
    a == b || a == "postil" || a == "postil.exe"
}

fn inspect_json_entry(text: &str) -> Result<Option<(String, Vec<String>)>, String> {
    let body = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    if body.trim().is_empty() {
        return Ok(None);
    }
    let v: Value = serde_json::from_str(body).map_err(|e| format!("JSON 格式有误（第 {} 行）：{e}", e.line()))?;
    let Some(obj) = v.as_object() else {
        return Err("配置文件顶层必须是 JSON 对象".into());
    };
    let Some(servers) = obj.get("mcpServers") else {
        return Ok(None);
    };
    if servers.is_null() {
        return Ok(None);
    }
    let Some(sobj) = servers.as_object() else {
        return Err("mcpServers 字段必须是 JSON 对象".into());
    };
    let Some(entry) = sobj.get("postil") else {
        return Ok(None);
    };
    let Some(eobj) = entry.as_object() else {
        return Err("mcpServers.postil 不是有效的服务对象".into());
    };
    let cmd = eobj.get("command").and_then(Value::as_str).unwrap_or("").to_string();
    let args = eobj
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    Ok(Some((cmd, args)))
}

fn inspect_toml_entry(text: &str) -> Result<Option<(String, Vec<String>)>, String> {
    let body = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    if body.trim().is_empty() {
        return Ok(None);
    }
    let doc: toml_edit::DocumentMut = body.parse().map_err(|e| format!("TOML 格式有误：{e}"))?;
    let Some(servers) = doc.get("mcp_servers") else {
        return Ok(None);
    };
    let Some(table) = servers.as_table_like() else {
        return Err("mcp_servers 不是有效的 TOML 表".into());
    };
    let Some(entry) = table.get("postil") else {
        return Ok(None);
    };
    let Some(et) = entry.as_table_like() else {
        return Err("mcp_servers.postil 不是有效的 TOML 表".into());
    };
    let cmd = et.get("command").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let args = et
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).map(str::to_string).collect())
        .unwrap_or_default();
    Ok(Some((cmd, args)))
}

fn inspect_tool(home: &Path, spec: &ToolSpec, exe: &str) -> ToolStatus {
    let cfg_path = config_path_for(home, spec);
    let installed = detect_installed(home, spec);
    let cli_command = cli_hint(spec, exe);
    match read_existing(&cfg_path) {
        Ok(None) => ToolStatus {
            id: spec.id.into(),
            name: spec.name.into(),
            config_path: path_string(&cfg_path),
            doc_note: spec.doc_note.into(),
            installed,
            config_exists: false,
            status: "not_configured".into(),
            current_command: None,
            cli_command,
            error: None,
        },
        Ok(Some((_, text))) => {
            let parsed = match spec.format {
                ConfigFormat::TomlCodex => inspect_toml_entry(&text),
                ConfigFormat::JsonStandard | ConfigFormat::JsonWithType => inspect_json_entry(&text),
            };
            match parsed {
                Ok(None) => ToolStatus {
                    id: spec.id.into(),
                    name: spec.name.into(),
                    config_path: path_string(&cfg_path),
                    doc_note: spec.doc_note.into(),
                    installed,
                    config_exists: true,
                    status: "not_configured".into(),
                    current_command: None,
                    cli_command,
                    error: None,
                },
                Ok(Some((cmd, args))) => {
                    let st = if same_cmd_and_args(&cmd, &args, exe) { "configured" } else { "stale" };
                    let cur = if args.is_empty() { cmd.clone() } else { format!("{cmd} {}", args.join(" ")) };
                    ToolStatus {
                        id: spec.id.into(),
                        name: spec.name.into(),
                        config_path: path_string(&cfg_path),
                        doc_note: spec.doc_note.into(),
                        installed,
                        config_exists: true,
                        status: st.into(),
                        current_command: Some(cur),
                        cli_command,
                        error: None,
                    }
                }
                Err(e) => ToolStatus {
                    id: spec.id.into(),
                    name: spec.name.into(),
                    config_path: path_string(&cfg_path),
                    doc_note: spec.doc_note.into(),
                    installed,
                    config_exists: true,
                    status: "error".into(),
                    current_command: None,
                    cli_command,
                    error: Some(e),
                },
            }
        }
        Err(e) => ToolStatus {
            id: spec.id.into(),
            name: spec.name.into(),
            config_path: path_string(&cfg_path),
            doc_note: spec.doc_note.into(),
            installed,
            config_exists: cfg_path.is_file(),
            status: "error".into(),
            current_command: None,
            cli_command,
            error: Some(e),
        },
    }
}

pub fn status_report_with(home: &Path, exe: &str) -> StatusReport {
    let tools: Vec<ToolStatus> = TOOLS.iter().map(|s| inspect_tool(home, s, exe)).collect();
    let configured_count = tools.iter().filter(|t| t.status == "configured").count();
    let mcp_command = if exe.contains(' ') { format!("\"{exe}\" mcp") } else { format!("{exe} mcp") };
    StatusReport { exe: exe.to_string(), mcp_command, configured_count, tools }
}

pub fn status_report() -> Result<StatusReport, String> {
    let home = home_dir().ok_or("找不到当前用户主目录")?;
    Ok(status_report_with(&home, &current_exe_string()))
}

/// 检查本机是否已有任意受支持的 AI 工具配置了 Postil MCP（供 `{mcp}` 提示词模板变量自动判定）
pub fn any_configured() -> bool {
    let Some(home) = home_dir() else { return false };
    let exe = current_exe_string();
    TOOLS.iter().any(|s| inspect_tool(&home, s, &exe).status == "configured")
}

fn transform_json(before: &str, format: ConfigFormat, exe: &str, install: bool) -> Result<String, String> {
    let has_bom = before.starts_with('\u{FEFF}');
    let body = before.strip_prefix('\u{FEFF}').unwrap_or(before);
    let mut root = if body.trim().is_empty() {
        Map::new()
    } else {
        let v: Value = serde_json::from_str(body).map_err(|e| format!("配置文件 JSON 有误（第 {} 行）：{e}，为免覆盖已取消", e.line()))?;
        match v {
            Value::Object(m) => m,
            _ => return Err("配置文件顶层必须是 JSON 对象，为免覆盖已取消".into()),
        }
    };

    if install {
        let servers = match root.entry("mcpServers".to_string()) {
            serde_json::map::Entry::Vacant(v) => v.insert(Value::Object(Map::new())),
            serde_json::map::Entry::Occupied(o) => {
                let slot = o.into_mut();
                if slot.is_null() {
                    *slot = Value::Object(Map::new());
                }
                if !slot.is_object() {
                    return Err("配置中的 mcpServers 不是 JSON 对象，无法写入".into());
                }
                slot
            }
        };
        let entry = match format {
            ConfigFormat::JsonWithType => json!({
                "type": "stdio",
                "command": exe,
                "args": ["mcp"]
            }),
            ConfigFormat::JsonStandard => json!({
                "command": exe,
                "args": ["mcp"]
            }),
            ConfigFormat::TomlCodex => unreachable!(),
        };
        servers.as_object_mut().unwrap().insert("postil".into(), entry);
    } else if let Some(Value::Object(servers)) = root.get_mut("mcpServers") {
        servers.shift_remove("postil");
    }

    let mut out = serde_json::to_string_pretty(&Value::Object(root)).map_err(|e| e.to_string())?;
    out.push('\n');
    if has_bom {
        Ok(format!("\u{FEFF}{out}"))
    } else {
        Ok(out)
    }
}

fn transform_toml(before: &str, exe: &str, install: bool) -> Result<String, String> {
    let has_bom = before.starts_with('\u{FEFF}');
    let body = before.strip_prefix('\u{FEFF}').unwrap_or(before);
    let mut doc: toml_edit::DocumentMut = if body.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        body.parse().map_err(|e| format!("配置文件 TOML 有误：{e}，为免覆盖已取消"))?
    };

    if install {
        if !doc.contains_key("mcp_servers") {
            let mut tbl = toml_edit::Table::new();
            tbl.set_implicit(true);
            doc["mcp_servers"] = toml_edit::Item::Table(tbl);
        }
        let Some(servers) = doc["mcp_servers"].as_table_like_mut() else {
            return Err("配置中的 mcp_servers 不是 TOML 表，无法写入".into());
        };
        let mut entry = toml_edit::Table::new();
        entry["command"] = toml_edit::value(exe);
        let mut arr = toml_edit::Array::new();
        arr.push("mcp");
        entry["args"] = toml_edit::value(arr);
        servers.insert("postil", toml_edit::Item::Table(entry));
    } else if let Some(servers) = doc.get_mut("mcp_servers").and_then(|i| i.as_table_like_mut()) {
        servers.remove("postil");
        if servers.is_empty() {
            doc.remove("mcp_servers");
        }
    }

    let mut out = doc.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if has_bom {
        Ok(format!("\u{FEFF}{out}"))
    } else {
        Ok(out)
    }
}

fn build_diff(before: &str, after: &str) -> Vec<DiffLine> {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    // 使用 LCS 精确生成行级差异（配置文件一般几十到几百行，超 1500 行时按公共前后缀简化避免大矩阵）
    if a.len().saturating_mul(b.len()) > 600_000 {
        let mut pref = 0;
        while pref < a.len() && pref < b.len() && a[pref] == b[pref] {
            pref += 1;
        }
        let mut suf = 0;
        while suf < (a.len() - pref) && suf < (b.len() - pref) && a[a.len() - 1 - suf] == b[b.len() - 1 - suf] {
            suf += 1;
        }
        let mut out = Vec::new();
        let ctx_start = pref.saturating_sub(3);
        for i in ctx_start..pref {
            out.push(DiffLine { kind: "context".into(), old_line: Some(i as u32 + 1), new_line: Some(i as u32 + 1), text: a[i].into() });
        }
        for i in pref..(a.len() - suf) {
            out.push(DiffLine { kind: "del".into(), old_line: Some(i as u32 + 1), new_line: None, text: a[i].into() });
        }
        for j in pref..(b.len() - suf) {
            out.push(DiffLine { kind: "add".into(), old_line: None, new_line: Some(j as u32 + 1), text: b[j].into() });
        }
        let suf_take = suf.min(3);
        for k in 0..suf_take {
            let ai = a.len() - suf + k;
            let bi = b.len() - suf + k;
            out.push(DiffLine { kind: "context".into(), old_line: Some(ai as u32 + 1), new_line: Some(bi as u32 + 1), text: a[ai].into() });
        }
        return out;
    }

    let (n, m) = (a.len(), b.len());
    let mut dp = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if a[i] == b[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut full = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && a[i] == b[j] {
            full.push(DiffLine { kind: "context".into(), old_line: Some(i as u32 + 1), new_line: Some(j as u32 + 1), text: a[i].into() });
            i += 1;
            j += 1;
        } else if j < m && (i == n || dp[i][j + 1] >= dp[i + 1][j]) {
            full.push(DiffLine { kind: "add".into(), old_line: None, new_line: Some(j as u32 + 1), text: b[j].into() });
            j += 1;
        } else {
            full.push(DiffLine { kind: "del".into(), old_line: Some(i as u32 + 1), new_line: None, text: a[i].into() });
            i += 1;
        }
    }
    // 仅保留变更行及其前后各 3 行上下文（全文 ≤ 40 行时完整显示）
    if full.len() <= 40 {
        return full;
    }
    let mut keep = vec![false; full.len()];
    for (idx, line) in full.iter().enumerate() {
        if line.kind != "context" {
            let lo = idx.saturating_sub(3);
            let hi = (idx + 4).min(full.len());
            for k in lo..hi {
                keep[k] = true;
            }
        }
    }
    full.into_iter().enumerate().filter(|(idx, _)| keep[*idx]).map(|(_, l)| l).collect()
}

pub fn preview_with(home: &Path, exe: &str, tool_id: &str, action: &str) -> Result<PreviewResult, String> {
    let spec = spec_of(tool_id)?;
    let install = match action {
        "install" => true,
        "remove" => false,
        _ => return Err(format!("不支持的操作：{action}")),
    };
    let cfg_path = config_path_for(home, spec);
    let existing = read_existing(&cfg_path)?;
    let (exists, expect_hash, before) = match existing {
        Some((bytes, text)) => (true, crate::docs::hash_bytes(&bytes), text),
        None => (false, crate::comments::NO_FILE.to_string(), String::new()),
    };
    let after = match spec.format {
        ConfigFormat::TomlCodex => transform_toml(&before, exe, install)?,
        ConfigFormat::JsonStandard | ConfigFormat::JsonWithType => transform_json(&before, spec.format, exe, install)?,
    };
    let changed = before != after;
    let diff = build_diff(&before, &after);
    Ok(PreviewResult {
        tool_id: spec.id.into(),
        tool_name: spec.name.into(),
        action: action.into(),
        config_path: path_string(&cfg_path),
        exists,
        changed,
        expect_hash,
        before,
        after,
        diff,
        cli_command: cli_hint(spec, exe),
    })
}

pub fn preview(tool_id: &str, action: &str) -> Result<PreviewResult, String> {
    let home = home_dir().ok_or("找不到当前用户主目录")?;
    preview_with(&home, &current_exe_string(), tool_id, action)
}

fn backup_file(path: &Path, orig_bytes: &[u8]) -> Result<PathBuf, String> {
    let stamp = now_iso()
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(14)
        .collect::<String>();
    let base_name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "config".into());
    for seq in 0..100u32 {
        let name = if seq == 0 {
            format!("{base_name}.postil-bak-{stamp}")
        } else {
            format!("{base_name}.postil-bak-{stamp}-{seq}")
        };
        let dst = path.with_file_name(name);
        match create_atomic(&dst, orig_bytes) {
            Ok(()) => return Ok(dst),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("备份原配置失败：{e}")),
        }
    }
    Err("无法创建配置备份文件".into())
}

pub fn apply_with(home: &Path, exe: &str, tool_id: &str, action: &str, expect_hash: Option<&str>) -> Result<ApplyResult, String> {
    let spec = spec_of(tool_id)?;
    let install = match action {
        "install" => true,
        "remove" => false,
        _ => return Err(format!("不支持的操作：{action}")),
    };
    let cfg_path = config_path_for(home, spec);
    let existing = read_existing(&cfg_path)?;
    let current_hash = existing
        .as_ref()
        .map(|(b, _)| crate::docs::hash_bytes(b))
        .unwrap_or_else(|| crate::comments::NO_FILE.to_string());
    if let Some(exp) = expect_hash {
        if exp != current_hash {
            return Err("配置文件在预览后已被其他程序修改，请重新查看差异后再确认写入".into());
        }
    }
    let before = existing.as_ref().map(|(_, t)| t.as_str()).unwrap_or("");
    let after = match spec.format {
        ConfigFormat::TomlCodex => transform_toml(before, exe, install)?,
        ConfigFormat::JsonStandard | ConfigFormat::JsonWithType => transform_json(before, spec.format, exe, install)?,
    };
    let mut backup_path = None;
    if before != after {
        if let Some((orig_bytes, _)) = &existing {
            let bak = backup_file(&cfg_path, orig_bytes)?;
            backup_path = Some(path_string(&bak));
        }
        if let Some(parent) = cfg_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
        }
        write_atomic(&cfg_path, after.as_bytes()).map_err(|e| format!("写入配置失败：{e}"))?;
    }
    let tool = inspect_tool(home, spec, exe);
    Ok(ApplyResult {
        ok: true,
        tool_id: spec.id.into(),
        action: action.into(),
        config_path: path_string(&cfg_path),
        backup_path,
        tool,
    })
}

pub fn apply(tool_id: &str, action: &str, expect_hash: Option<&str>) -> Result<ApplyResult, String> {
    let home = home_dir().ok_or("找不到当前用户主目录")?;
    apply_with(&home, &current_exe_string(), tool_id, action, expect_hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_home(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-aiconfig-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn all_five_tools_preview_backup_apply_and_remove() {
        let home = tmp_home("five");
        let exe = r"D:\Apps\Postil\postil.exe";

        // 预置原配置（含已有其他服务器、Codex 含注释），验证备份与保留
        fs::write(
            home.join(".claude.json"),
            "{\n  \"theme\": \"dark\",\n  \"mcpServers\": {\n    \"other\": { \"command\": \"npx\", \"args\": [\"x\"] }\n  }\n}\n",
        )
        .unwrap();
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::write(
            home.join(".codex/config.toml"),
            "# 用户的 Codex 注释\nmodel = \"gpt-5\"\n\n[mcp_servers.keep]\ncommand = \"node\"\nargs = [\"keep.js\"]\n",
        )
        .unwrap();
        fs::create_dir_all(home.join(".cursor")).unwrap();
        fs::create_dir_all(home.join(".codeium/windsurf")).unwrap();
        fs::create_dir_all(home.join(".gemini")).unwrap();

        let st0 = status_report_with(&home, exe);
        assert_eq!(st0.configured_count, 0);
        assert_eq!(st0.tools.len(), 5);
        assert!(st0.tools.iter().all(|t| t.installed && t.status == "not_configured"));

        for id in ["claude-code", "codex", "cursor", "windsurf", "gemini-cli"] {
            let p = preview_with(&home, exe, id, "install").unwrap();
            assert!(p.changed, "{id}");
            assert!(p.diff.iter().any(|l| l.kind == "add"), "{id}: {:?}", p.diff);
            let r = apply_with(&home, exe, id, "install", Some(&p.expect_hash)).unwrap();
            assert_eq!(r.tool.status, "configured", "{id}");
            if matches!(id, "claude-code" | "codex") {
                let bak = r.backup_path.as_deref().expect("已有原文件必须生成备份");
                assert!(Path::new(bak).is_file(), "{bak}");
            }
        }

        // 核对 Claude Code 保留原有字段且带 type: stdio
        let claude: Value = serde_json::from_str(&fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(claude["theme"], json!("dark"));
        assert_eq!(claude["mcpServers"]["other"]["command"], json!("npx"));
        assert_eq!(claude["mcpServers"]["postil"], json!({ "type": "stdio", "command": exe, "args": ["mcp"] }));

        // 核对 Codex TOML 保留注释与已有服务器
        let codex_txt = fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        assert!(codex_txt.contains("# 用户的 Codex 注释"), "{codex_txt}");
        assert!(codex_txt.contains("[mcp_servers.keep]"), "{codex_txt}");
        assert!(codex_txt.contains("[mcp_servers.postil]"), "{codex_txt}");
        assert!(codex_txt.contains("args = [\"mcp\"]"), "{codex_txt}");

        // 路径变化时检测为 stale
        let st_moved = status_report_with(&home, r"E:\NewPath\postil.exe");
        assert!(st_moved.tools.iter().all(|t| t.status == "stale"), "{:?}", st_moved.tools);

        // 移除配置后保留其他项
        for id in ["claude-code", "codex", "cursor", "windsurf", "gemini-cli"] {
            let p = preview_with(&home, exe, id, "remove").unwrap();
            assert!(p.changed, "{id}");
            let r = apply_with(&home, exe, id, "remove", Some(&p.expect_hash)).unwrap();
            assert_eq!(r.tool.status, "not_configured", "{id}");
        }
        let codex_after = fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        assert!(codex_after.contains("# 用户的 Codex 注释") && codex_after.contains("[mcp_servers.keep]") && !codex_after.contains("postil"));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn corrupt_config_is_never_overwritten_and_stale_hash_rejected() {
        let home = tmp_home("guard");
        let exe = r"D:\Apps\Postil\postil.exe";
        fs::create_dir_all(home.join(".cursor")).unwrap();
        fs::write(home.join(".cursor/mcp.json"), "{ broken json").unwrap();
        let st = status_report_with(&home, exe);
        let cur = st.tools.iter().find(|t| t.id == "cursor").unwrap();
        assert_eq!(cur.status, "error");
        assert!(preview_with(&home, exe, "cursor", "install").is_err());
        assert_eq!(fs::read_to_string(home.join(".cursor/mcp.json")).unwrap(), "{ broken json");

        // 指纹变化拦截
        fs::write(home.join(".cursor/mcp.json"), "{}").unwrap();
        let p = preview_with(&home, exe, "cursor", "install").unwrap();
        fs::write(home.join(".cursor/mcp.json"), "{\"x\":1}").unwrap();
        assert!(apply_with(&home, exe, "cursor", "install", Some(&p.expect_hash)).is_err());
        assert_eq!(fs::read_to_string(home.join(".cursor/mcp.json")).unwrap(), "{\"x\":1}");

        let _ = fs::remove_dir_all(&home);
    }
}
