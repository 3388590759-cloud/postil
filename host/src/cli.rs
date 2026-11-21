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

子命令（后续版本提供）：
  postil mcp                  启动 stdio MCP 服务（0.6）
  postil review <文件>        输出提示词或生成审阅文件
  postil validate <文件>      渲染校验（0.7）
  postil export <文件>        无界面导出（0.8）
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
    /// 已规划但尚未实现的子命令：名称、计划版本
    Reserved(&'static str, &'static str),
    RegisterFileTypes,
    UnregisterFileTypes,
}

const RESERVED: &[(&str, &str)] = &[
    ("mcp", "0.6"),
    ("review", "0.5 后续迭代"),
    ("validate", "0.7"),
    ("export", "0.8"),
];

pub fn parse<I: IntoIterator<Item = OsString>>(args: I, cwd: &Path) -> Result<Command, String> {
    let args: Vec<OsString> = args.into_iter().collect();
    if let Some(first) = args.first().and_then(|a| a.to_str()) {
        if let Some((name, ver)) = RESERVED.iter().find(|(n, _)| *n == first) {
            // 当前目录下真有同名文件时按文件处理
            if !cwd.join(first).exists() {
                return Ok(Command::Reserved(name, ver));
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
        assert_eq!(parse(os(&["mcp"]), &d).unwrap(), Command::Reserved("mcp", "0.6"));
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
