//! 文件关联（F1-05，Windows）
//!
//! 只写当前用户的注册表（HKCU），不需要管理员权限：
//! - 每类文件一个 ProgID（`Postil.Markdown` 等），写入图标和打开命令
//! - 各扩展名的 `OpenWithProgids` 加上 Postil，出现在“打开方式”列表里
//! - `Applications\postil.exe` 和 `RegisteredApplications`，让 Postil 出现在系统“默认应用”设置页
//!
//! Windows 10/11 不允许程序直接改默认打开方式，注册后打开系统设置页，由用户选择。
//! 测试时设置 `POSTIL_ASSOC_ROOT`（例如 `Software\PostilTest`），所有键写到这个根下面，不碰真实关联。
use serde::Serialize;
use std::path::Path;

/// (扩展名, ProgID, 类型说明)
pub const FILE_TYPES: &[(&str, &str, &str)] = &[
    (".md", "Postil.Markdown", "Markdown 文档"),
    (".markdown", "Postil.Markdown", "Markdown 文档"),
    (".mdx", "Postil.Markdown", "Markdown 文档"),
    (".mmd", "Postil.Mermaid", "Mermaid 图表"),
    (".dot", "Postil.Graphviz", "Graphviz 图"),
    (".csv", "Postil.Csv", "CSV 表格"),
    (".tsv", "Postil.Tsv", "TSV 表格"),
    (".json", "Postil.Json", "JSON 数据"),
    (".yaml", "Postil.Yaml", "YAML 数据"),
    (".yml", "Postil.Yaml", "YAML 数据"),
    (".log", "Postil.Log", "日志文件"),
    (".txt", "Postil.Text", "纯文本文档"),
    (".html", "Postil.Html", "HTML 文档"),
];

pub const APP_NAME: &str = "Postil";
pub const SETTINGS_URI: &str = "ms-settings:defaultapps?registeredAppUser=Postil";
pub const MACHINE_SETTINGS_URI: &str = "ms-settings:defaultapps?registeredAppMachine=Postil";

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    pub registered: bool,
    /// 已注册，但命令指向的不是当前这个 exe（例如便携版换了位置）
    pub stale: bool,
    pub machine: bool,
    pub exe: String,
}

fn root() -> String {
    std::env::var("POSTIL_ASSOC_ROOT").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Software".into())
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::io;
    use winreg::enums::{RegType, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
    use winreg::{RegKey, RegValue};

    fn command(exe: &Path) -> String {
        format!("\"{}\" \"%1\"", exe.display())
    }

    fn icon(exe: &Path) -> String {
        format!("\"{}\",0", exe.display())
    }

    fn exe_name(exe: &Path) -> String {
        exe.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "postil.exe".into())
    }

    fn empty_none() -> RegValue {
        RegValue { vtype: RegType::REG_NONE, bytes: vec![] }
    }

    pub fn register(exe: &Path) -> io::Result<()> {
        register_in(exe, false)
    }

    fn registry(machine: bool) -> (RegKey, String) {
        if machine { (RegKey::predef(HKEY_LOCAL_MACHINE), "Software".into()) }
        else { (RegKey::predef(HKEY_CURRENT_USER), root()) }
    }

    fn register_in(exe: &Path, machine: bool) -> io::Result<()> {
        let (registry, root) = registry(machine);
        let classes = format!("{root}\\Classes");
        let cmd = command(exe);
        let ico = icon(exe);

        let mut progids: Vec<(&str, &str)> = Vec::new();
        for (_, id, desc) in FILE_TYPES {
            if !progids.iter().any(|(p, _)| p == id) {
                progids.push((id, desc));
            }
        }
        for (id, desc) in &progids {
            let (k, _) = registry.create_subkey(format!("{classes}\\{id}"))?;
            k.set_value("", &desc.to_string())?;
            k.set_value("AppUserModelID", &crate::jump_list::APP_ID)?;
            k.set_value("FriendlyTypeName", &desc.to_string())?;
            let (di, _) = k.create_subkey("DefaultIcon")?;
            di.set_value("", &ico)?;
            let (c, _) = k.create_subkey("shell\\open\\command")?;
            c.set_value("", &cmd)?;
        }
        for (ext, id, _) in FILE_TYPES {
            let (k, _) = registry.create_subkey(format!("{classes}\\{ext}\\OpenWithProgids"))?;
            k.set_raw_value(id, &empty_none())?;
        }
        let (app, _) = registry.create_subkey(format!("{classes}\\Applications\\{}", exe_name(exe)))?;
        app.set_value("FriendlyAppName", &APP_NAME.to_string())?;
        app.set_value("AppUserModelID", &crate::jump_list::APP_ID)?;
        let (c, _) = app.create_subkey("shell\\open\\command")?;
        c.set_value("", &cmd)?;
        let (di, _) = app.create_subkey("DefaultIcon")?;
        di.set_value("", &ico)?;
        let (st, _) = app.create_subkey("SupportedTypes")?;
        for (ext, _, _) in FILE_TYPES {
            st.set_value(ext, &String::new())?;
        }

        let caps_path = format!("{root}\\Postil\\Capabilities");
        let (caps, _) = registry.create_subkey(&caps_path)?;
        caps.set_value("ApplicationName", &APP_NAME.to_string())?;
        caps.set_value("ApplicationDescription", &"Markdown 阅读、页边批注与 AI 协作".to_string())?;
        caps.set_value("ApplicationIcon", &ico)?;
        let (fa, _) = caps.create_subkey("FileAssociations")?;
        for (ext, id, _) in FILE_TYPES {
            fa.set_value(ext, &id.to_string())?;
        }
        let (ra, _) = registry.create_subkey(format!("{root}\\RegisteredApplications"))?;
        ra.set_value(APP_NAME, &caps_path)?;
        notify();
        Ok(())
    }

    pub fn unregister(exe: &Path) -> io::Result<()> {
        unregister_in(exe, false)
    }

    fn unregister_in(exe: &Path, machine: bool) -> io::Result<()> {
        let (registry, root) = registry(machine);
        let classes = format!("{root}\\Classes");
        let mut seen = Vec::new();
        for (ext, id, _) in FILE_TYPES {
            if !seen.contains(id) {
                seen.push(*id);
                let _ = registry.delete_subkey_all(format!("{classes}\\{id}"));
            }
            if let Ok(k) = registry.open_subkey_with_flags(format!("{classes}\\{ext}\\OpenWithProgids"), KEY_READ | KEY_WRITE) {
                let _ = k.delete_value(id);
            }
        }
        let _ = registry.delete_subkey_all(format!("{classes}\\Applications\\{}", exe_name(exe)));
        let _ = registry.delete_subkey_all(format!("{root}\\Postil\\Capabilities"));
        // Software\Postil 下没有别的内容时一并删掉
        if let Ok(k) = registry.open_subkey(format!("{root}\\Postil")) {
            if k.enum_keys().next().is_none() && k.enum_values().next().is_none() {
                drop(k);
                let _ = registry.delete_subkey(format!("{root}\\Postil"));
            }
        }
        if let Ok(k) = registry.open_subkey_with_flags(format!("{root}\\RegisteredApplications"), KEY_READ | KEY_WRITE) {
            let _ = k.delete_value(APP_NAME);
        }
        notify();
        Ok(())
    }

    pub fn status(exe: &Path) -> Status {
        let user = status_in(exe, false);
        if user.registered || std::env::var_os("POSTIL_ASSOC_ROOT").is_some() { user }
        else { status_in(exe, true) }
    }

    fn status_in(exe: &Path, machine: bool) -> Status {
        let (registry, root) = registry(machine);
        let registered = registry
            .open_subkey(format!("{root}\\RegisteredApplications"))
            .and_then(|k| k.get_value::<String, _>(APP_NAME))
            .is_ok();
        let cmd: Option<String> = registry
            .open_subkey(format!("{root}\\Classes\\Postil.Markdown\\shell\\open\\command"))
            .and_then(|k| k.get_value("")).ok();
        let stale = registered && cmd.as_deref().map(|c| !c.eq_ignore_ascii_case(&command(exe))).unwrap_or(true);
        Status { supported: true, registered, stale, machine: registered && machine, exe: exe.display().to_string() }
    }

    pub fn installer_command() -> Option<i32> {
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        let [op, scope] = args.as_slice() else { return None; };
        let machine = match scope.to_str()? { "machine" => true, "user" => false, _ => return None };
        let remove = match op.to_str()? {
            "--postil-install-associations" => false,
            "--postil-uninstall-associations" => true,
            _ => return None,
        };
        let result = std::env::current_exe().and_then(|exe| {
            if !remove { return register_in(&exe, machine); }
            let status = status_in(&exe, machine);
            if status.registered && !status.stale { unregister_in(&exe, machine) } else { Ok(()) }
        });
        Some(i32::from(result.is_err()))
    }

    fn notify() {
        if std::env::var_os("POSTIL_ASSOC_ROOT").is_some() {
            return;
        }
        use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn register(_exe: &Path) -> std::io::Result<()> {
        Err(std::io::Error::other("文件关联目前只支持 Windows"))
    }
    pub fn unregister(_exe: &Path) -> std::io::Result<()> {
        Ok(())
    }
    pub fn status(exe: &Path) -> Status {
        Status { supported: false, registered: false, stale: false, machine: false, exe: exe.display().to_string() }
    }
    pub fn installer_command() -> Option<i32> { None }
}

pub use imp::{installer_command, register, status, unregister};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    #[test]
    fn register_roundtrip_in_sandbox() {
        let root = format!("Software\\PostilTest-{}", std::process::id());
        std::env::set_var("POSTIL_ASSOC_ROOT", &root);
        let exe = Path::new(r"C:\Tools\Postil\postil.exe");
        assert!(!status(exe).registered);
        register(exe).unwrap();
        let s = status(exe);
        assert!(s.registered && !s.stale, "{s:?}");
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let cmd: String = hkcu
            .open_subkey(format!("{root}\\Classes\\Postil.Markdown\\shell\\open\\command"))
            .unwrap()
            .get_value("")
            .unwrap();
        assert_eq!(cmd, r#""C:\Tools\Postil\postil.exe" "%1""#);
        let owp = hkcu.open_subkey(format!("{root}\\Classes\\.md\\OpenWithProgids")).unwrap();
        assert!(owp.get_raw_value("Postil.Markdown").is_ok());
        let fa: String = hkcu.open_subkey(format!("{root}\\Postil\\Capabilities\\FileAssociations")).unwrap().get_value(".yaml").unwrap();
        assert_eq!(fa, "Postil.Yaml");
        // 换了位置：标记为过期
        assert!(status(Path::new(r"D:\other\postil.exe")).stale);
        unregister(exe).unwrap();
        assert!(!status(exe).registered);
        assert!(hkcu.open_subkey(format!("{root}\\Classes\\Postil.Markdown")).is_err());
        assert!(hkcu.open_subkey(format!("{root}\\Postil")).is_err());
        let _ = hkcu.delete_subkey_all(&root);
        std::env::remove_var("POSTIL_ASSOC_ROOT");
    }
}
