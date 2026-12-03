use serde_json::Value;
use std::sync::OnceLock;
use tauri::{AppHandle, Runtime};

pub const ZH: &str = "zh-CN";
pub const EN: &str = "en";

pub fn system_language() -> &'static str {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
        // The low ten bits are the primary language identifier.
        if unsafe { GetUserDefaultUILanguage() } & 0x03ff == 0x04 { ZH } else { EN }
    }
    #[cfg(not(windows))]
    {
        let language = ["LC_ALL", "LC_MESSAGES", "LANG"].iter()
            .filter_map(|key| std::env::var(key).ok())
            .find(|s| !s.is_empty()).unwrap_or_default();
        if language.to_ascii_lowercase().starts_with("zh") { ZH } else { EN }
    }
}

pub fn resolve(settings: &Value) -> &'static str {
    match settings["general"]["language"].as_str() {
        Some(ZH) => ZH,
        Some(EN) => EN,
        _ => system_language(),
    }
}

pub fn for_app<R: Runtime>(app: &AppHandle<R>) -> &'static str {
    let core = crate::wm::core(app);
    let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner());
    resolve(&settings)
}

pub fn text(language: &str, key: &str) -> &'static str {
    static COPY: OnceLock<Value> = OnceLock::new();
    let copy = COPY.get_or_init(|| serde_json::from_str(include_str!("../assets/locales/native.json")).expect("native locale"));
    copy[language][key].as_str().or_else(|| copy[EN][key].as_str()).unwrap_or("")
}
