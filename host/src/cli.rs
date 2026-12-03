//! 命令行解析（F1-06）：`postil <文件>[:行号]…`、`postil <文件夹>`、`postil --new-window`、子命令占位
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const HELP: &str = "\
Postil —— Markdown 阅读、页边批注与 AI 协作

用法：
  postil [选项] [文件[:行号] | 文件夹]…

选项：
  -n, --new-window           在新窗口中打开
      --register-file-types   把 Postil 注册到系统的“打开方式”（当前用户，不需要管理员权限）
      --unregister-file-types 取消上面的注册
  -h, --help                 显示本帮助
  -V, --version              显示版本号

示例：
  postil 报告.md              在最近激活的窗口里打开（应用已运行时交给它，不再启动新进程）
  postil 报告.md:42           打开并定位到第 42 行
  postil D:\\项目\\docs         把文件夹作为工作区打开
  postil -n a.md b.md         在新窗口中打开两个文件

子命令：
  postil review <文件> [--format prompt | review-md]
                              把文件的待处理批注交给 AI：prompt（默认）输出提示词；
                              review-md 在同目录生成审阅文件 <文件名>.review.md 并输出它的路径
  postil mcp                  启动 stdio MCP 服务（供 Claude Code / Codex / Cursor 等 AI 工具接入）
  postil validate <文件> [--json]  渲染校验，发现错误时返回 1，参数或执行失败时返回 2
  postil export <文件> --to pdf|docx|html|png [--output 输出文件]
                              DOCX 另支持 --template 模板.docx 与 --math image|office
";

/// 一个待打开的条目：绝对路径 + 可选行号（从 1 开始，界面内部换算成从 0 开始）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenItem {
    pub path: String,
    #[serde(default)]
    pub line: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    #[serde(default)]
    pub items: Vec<OpenItem>,
    #[serde(default)]
    pub new_window: bool,
}

#[derive(Debug, PartialEq)]
pub enum Command {
    Open(OpenRequest),
    Help,
    Version,
    Export { format: ExportFormat, path: String, template: Option<String>, output: Option<String>, math: Option<String> },
    RegisterFileTypes,
    UnregisterFileTypes,
    /// `postil review <文件> [--format prompt|review-md]`（PRD §8.6）
    Review { path: String, format: ReviewFormat },
    /// `postil mcp`（PRD F5-01、§8.6）：启动 stdio MCP 服务
    Mcp,
    Validate { path: String, json: bool },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ReviewFormat {
    /// 输出提示词（F5.1 ①）
    Prompt,
    /// 生成审阅文件（F5.1 ②）
    ReviewMd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Docx,
    Pdf,
    Html,
    Png,
}

impl ExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Docx => "docx",
            Self::Pdf => "pdf",
            Self::Html => "html",
            Self::Png => "png",
        }
    }
}

fn parse_export(args: &[OsString], cwd: &Path) -> Result<Command,String> {
    let (mut file, mut format, mut template, mut output, mut math) = (None,None,None,None,None);
    let mut iter=args.iter();
    let mut positional=false;
    while let Some(arg)=iter.next() {
        let s=arg.to_string_lossy();
        if !positional && s=="--" { positional=true; continue; }
        if !positional && s.starts_with('-') {
            match s.as_ref() {
                "--help" | "-h" => return Ok(Command::Help),
                "--to" => format=Some(iter.next().ok_or("--to 缺少格式")?.to_string_lossy()),
                "--template" | "--output" => {
                    let p=iter.next().ok_or("缺少文件路径")?;
                    let value=Some(path_string(&absolutize(Path::new(p),cwd)));
                    if s=="--template" { template=value; } else { output=value; }
                }
                "--math" => {
                    let value=iter.next().and_then(|p|p.to_str()).ok_or("--math 缺少格式")?;
                    if !matches!(value,"image"|"office") { return Err("--math 应为 image 或 office".into()); }
                    math=Some(value.into());
                }
                _ => return Err(format!("未知导出选项：{s}")),
            }
        } else if file.replace(path_string(&absolutize(Path::new(arg),cwd))).is_some() { return Err("一次只能导出一个文件".into()); }
    }
    let format = match format.as_deref() {
        Some("docx") => ExportFormat::Docx,
        Some("pdf") => ExportFormat::Pdf,
        Some("html") => ExportFormat::Html,
        Some("png") => ExportFormat::Png,
        _ => return Err("请选择导出格式 --to pdf、docx、html 或 png".into()),
    };
    if format != ExportFormat::Docx && (template.is_some() || math.is_some()) {
        return Err("--template 和 --math 仅适用于 DOCX".into());
    }
    Ok(Command::Export { format, path: file.ok_or("缺少要导出的文件")?, template, output, math })
}

pub const VALIDATE_USAGE: &str = "用法：postil validate <文件> [--json]\n";

fn parse_validate(args: &[OsString], cwd: &Path) -> Result<Command, String> {
    let mut path = None;
    let mut json = false;
    let mut positional = false;
    for arg in args {
        match arg.to_str() {
            Some("--") if !positional => positional = true,
            Some("--json") if !positional => json = true,
            Some("-h" | "--help") if !positional => return Ok(Command::Help),
            Some(s) if !positional && s.starts_with('-') => return Err(format!("未知选项：{s}")),
            _ if path.is_some() => return Err("一次只能校验一个文件".into()),
            _ => path = Some(absolutize(Path::new(arg), cwd)),
        }
    }
    Ok(Command::Validate { path: path_string(&path.ok_or("缺少要校验的文件")?), json })
}

pub const REVIEW_USAGE: &str = "用法：postil review <文件> [--format prompt | review-md]\n";
pub const MCP_USAGE: &str = "用法：postil mcp\n\n启动 stdio MCP 服务（供 Claude Code、Codex、Cursor、Windsurf、Gemini CLI 等 AI 工具接入）。\n";

fn parse_mcp(args: &[OsString]) -> Result<Command, String> {
    if args.is_empty() {
        return Ok(Command::Mcp);
    }
    if args.len() == 1 && matches!(args[0].to_str(), Some("-h" | "--help" | "/?")) {
        return Ok(Command::Help);
    }
    Err(format!("`postil mcp` 不接受额外参数：{}", args[0].to_string_lossy()))
}

fn parse_review(args: &[OsString], cwd: &Path) -> Result<Command, String> {
    let mut path = None;
    let mut format = ReviewFormat::Prompt;
    let mut it = args.iter().map(|a| a.to_string_lossy().to_string());
    while let Some(a) = it.next() {
        let value = if a == "--format" || a == "-f" {
            Some(it.next().ok_or("--format 后面要写格式：prompt 或 review-md")?)
        } else {
            a.strip_prefix("--format=").map(str::to_string)
        };
        if let Some(v) = value {
            format = match v.as_str() {
                "prompt" => ReviewFormat::Prompt,
                "review-md" | "review" | "md" => ReviewFormat::ReviewMd,
                _ => return Err(format!("不认识的格式：{v}（可选 prompt、review-md）")),
            };
            continue;
        }
        if a.starts_with('-') && a.len() > 1 {
            return Err(format!("未知选项：{a}"));
        }
        if path.replace(a).is_some() {
            return Err("一次只能处理一个文件".into());
        }
    }
    let raw = path.ok_or("缺少文件")?;
    let p = absolutize(Path::new(raw.trim().trim_matches('"')), cwd);
    Ok(Command::Review { path: path_string(&p), format })
}

pub fn parse<I: IntoIterator<Item = OsString>>(args: I, cwd: &Path) -> Result<Command, String> {
    let args: Vec<OsString> = args.into_iter().collect();
    if let Some(first) = args.first().and_then(|a| a.to_str()) {
        if first == "validate" && (args.len() > 1 || !cwd.join(first).exists()) {
            return parse_validate(&args[1..], cwd);
        }
        if first == "export" && (args.len() > 1 || !cwd.join(first).exists()) {
            return parse_export(&args[1..], cwd);
        }
        // 单独的同名路径仍按文件或工作区打开
        if !cwd.join(first).exists() {
            if first == "mcp" {
                return parse_mcp(&args[1..]);
            }
            if first == "review" {
                return parse_review(&args[1..], cwd);
            }
        }
    }
    let mut req = OpenRequest::default();
    let mut only_files = false;
    for a in args {
        let s = a.to_string_lossy().to_string();
        if !only_files && s.starts_with('-') && s.len() > 1 {
            match s.as_str() {
                "--" => only_files = true,
                "-n" | "--new-window" => req.new_window = true,
                "-h" | "--help" | "/?" => return Ok(Command::Help),
                "-V" | "--version" => return Ok(Command::Version),
                "--register-file-types" => return Ok(Command::RegisterFileTypes),
                "--unregister-file-types" => return Ok(Command::UnregisterFileTypes),
                _ => return Err(format!("未知选项：{s}")),
            }
            continue;
        }
        if s.trim().is_empty() {
            continue;
        }
        req.items.push(resolve_item(&s, cwd));
    }
    Ok(Command::Open(req))
}

/// 解析 `路径[:行号]`。路径本身存在时不拆行号（Windows 盘符里的冒号也不会被误拆）
pub fn resolve_item(raw: &str, cwd: &Path) -> OpenItem {
    let raw = raw.trim().trim_matches('"');
    let direct = absolutize(Path::new(raw), cwd);
    if direct.exists() {
        return OpenItem { path: path_string(&direct), line: None };
    }
    if let Some((head, tail)) = raw.rsplit_once(':') {
        let is_drive = head.len() == 1 && head.chars().all(|c| c.is_ascii_alphabetic());
        if !head.is_empty() && !is_drive && !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) {
            if let Ok(n) = tail.parse::<u32>() {
                let p = absolutize(Path::new(head), cwd);
                return OpenItem { path: path_string(&p), line: Some(n.max(1)) };
            }
        }
    }
    OpenItem { path: path_string(&direct), line: None }
}

fn absolutize(p: &Path, cwd: &Path) -> PathBuf {
    let joined = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
    // 只做词法规整（去掉 . 和 ..），不解析符号链接，保留用户看到的路径
    std::path::absolute(&joined).unwrap_or(joined)
}

pub fn path_string(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    // 去掉 \\?\ 前缀（普通盘符路径）
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        if !rest.starts_with("UNC\\") {
            return rest.to_string();
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-cli-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn os(v: &[&str]) -> Vec<OsString> {
        v.iter().map(OsString::from).collect()
    }

    #[test]
    fn line_suffix() {
        let d = tmpdir("line");
        fs::write(d.join("a.md"), "# a").unwrap();
        let it = resolve_item("a.md:42", &d);
        assert_eq!(it.line, Some(42));
        assert!(it.path.ends_with("a.md"));
        let it = resolve_item(&format!("{}:7", d.join("a.md").display()), &d);
        assert_eq!(it.line, Some(7));
        assert!(it.path.ends_with("a.md"));
        // 不存在的文件，没有行号
        let it = resolve_item("b.md", &d);
        assert_eq!(it.line, None);
        // 文件名里本来就带冒号数字（Linux 可能出现）时，文件存在就不拆
        #[cfg(not(windows))]
        {
            fs::write(d.join("x:3"), "").unwrap();
            assert_eq!(resolve_item("x:3", &d).line, None);
        }
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn drive_only_is_not_line() {
        let it = resolve_item("C:5", Path::new(r"C:\"));
        // "C" 是盘符，不能当成文件名 + 行号
        assert_eq!(it.line, None);
    }

    #[test]
    fn flags() {
        let d = tmpdir("flags");
        match parse(os(&["-n", "a.md", "b.md:3"]), &d).unwrap() {
            Command::Open(r) => {
                assert!(r.new_window);
                assert_eq!(r.items.len(), 2);
                assert_eq!(r.items[1].line, Some(3));
            }
            c => panic!("{c:?}"),
        }
        assert_eq!(parse(os(&["--help"]), &d).unwrap(), Command::Help);
        assert_eq!(parse(os(&["mcp"]), &d).unwrap(), Command::Mcp);
        assert!(parse(os(&["mcp", "--bogus"]), &d).is_err());
        assert!(parse(os(&["validate"]), &d).is_err());
        assert!(parse(os(&["validate", "a.md", "b.md"]), &d).is_err());
        assert_eq!(parse(os(&["validate", "--json", "--", "-a.md"]), &d).unwrap(),
            Command::Validate { path: path_string(&d.join("-a.md")), json: true });
        // review 子命令：默认输出提示词；--format review-md 生成审阅文件；路径相对当前目录
        let want = path_string(&absolutize(Path::new("a.md"), &d));
        assert_eq!(parse(os(&["review", "a.md"]), &d).unwrap(), Command::Review { path: want.clone(), format: ReviewFormat::Prompt });
        assert_eq!(parse(os(&["review", "--format", "review-md", "a.md"]), &d).unwrap(), Command::Review { path: want.clone(), format: ReviewFormat::ReviewMd });
        assert_eq!(parse(os(&["review", "a.md", "--format=prompt"]), &d).unwrap(), Command::Review { path: want, format: ReviewFormat::Prompt });
        for bad in [&["review"][..], &["review", "a.md", "b.md"], &["review", "--format", "pdf", "a.md"], &["review", "--x", "a.md"]] {
            assert!(parse(os(bad), &d).is_err(), "{bad:?}");
        }
        // 当前目录下有叫 review 的文件：按文件打开
        fs::write(d.join("review"), "").unwrap();
        assert!(matches!(parse(os(&["review"]), &d).unwrap(), Command::Open(_)));
        assert!(parse(os(&["--bogus"]), &d).is_err());
        match parse(os(&["--", "-n"]), &d).unwrap() {
            Command::Open(r) => {
                assert!(!r.new_window);
                assert_eq!(r.items.len(), 1);
            }
            c => panic!("{c:?}"),
        }
        let _ = fs::remove_dir_all(&d);
    }

    // Unix 上 std::path::absolute 不处理 ..，这里只验证 Windows
    #[cfg(windows)]
    #[test]
    fn dotdot_is_normalized() {
        let d = tmpdir("dotdot");
        fs::create_dir_all(d.join("sub")).unwrap();
        fs::write(d.join("a.md"), "").unwrap();
        let it = resolve_item("sub/../a.md", &d);
        assert!(!it.path.contains(".."), "{}", it.path);
        let _ = fs::remove_dir_all(&d);
    }
}
