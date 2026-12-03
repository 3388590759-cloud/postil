//! 设置：数据目录里的 `settings.json`（F13 设置界面的 JSON 通道；0.5 支持菜单修改与编辑 settings.json 热生效）
//!
//! 按“默认值 + 文件里的值”合并；认识的字段校验类型和取值，不认识的字段原样保留（后续版本加的设置项不会被旧版本删掉）。
use serde_json::{json, Map, Value};

pub fn defaults() -> Value {
    json!({
        "general": {
            "language": "system",
            "startup": "restore",
            "updateCheck": "automatic",
            "updateGitHubLogin": false,
            "updateGitHubCliPath": "",
            "updateGiteeMirror": ""
        },
        "editor": {
            // 自动换行（F3-02）
            "wordWrap": true,
            // 自动保存（F3-04）：off 关闭 · afterDelay 停顿后保存 · onBlur 窗口失去焦点时保存
            "autoSave": "off",
            // afterDelay 的停顿时间（毫秒）
            "autoSaveDelay": 1000,
            "formatToolbar": false,
            "vim": false,
            "indentSize": 2,
            "indentStyle": "spaces",
            "imageDirectory": "./assets"
        },
        "comments": {
            // 批注存储模式（F4.3）：sidecar 旁路文件（默认） · inline 原文模式（HTML 注释）
            "storage": "sidecar",
            // 批注的作者名（F4.1）；空字符串表示用系统用户名
            "author": "",
            "defaultPriority": "",
            // 复制为提示词的模板（F5.1 ①、PRD §8.4）；空字符串表示默认模板（review.rs 的 DEFAULT_TEMPLATE）
            "promptTemplate": ""
        },
        "follow": {
            // 文件被外部修改时静默自动重载（F6-02）
            "autoReload": true,
            "discovery": "workspace",
            "highlight": true,
            "newFile": "notify",
            "jumpToFirst": false,
            "snapshotCount": 50,
            "snapshotDays": 30
        },
        "export": {
            "wordStyle": "simple", "wordTemplate": "", "wordMath": "image",
            "pdfCover": false, "pdfToc": false,
            "pdfHeader": "{title}", "pdfFooter": null,
            "pdfLogo": "", "pdfLogoPosition": "header",
            "watermark": "", "imageSegmentHeight": 8000, "attribution": true
        },
        "plantuml": { "mode": "off", "jar": "", "server": "", "approvedServer": "" },
        "appearance": {
            // 主题（F12-01、F12-05）：postil / github / reading / report；保留未来版本的主题名
            "theme": "postil",
            // 明暗（F12-06）：system 跟随系统 · light 亮色 · dark 暗色
            "scheme": "system",
            // 正文最大宽度（F12-02，CSS 像素）
            "contentWidth": 860,
            "documentScale": 100,
            "uiScale": 100,
            // 宽表格横向滚动时冻结首列（F12-03）
            "freezeFirstColumn": false,
            "customCss": "",
            "bodyFont": "", "headingFont": "", "codeFont": ""
        },
        "ai": {
            // AI 工具作者显示名重命名（F4.1、F5-03）：键为工具标识（如 claude-code、codex、cursor），空字符串表示沿用默认名
            "agentNames": {},
            // 提示词里的 MCP 提醒（§8.4）：auto 已配置任意 AI 工具的 MCP 时启用 · always 总是启用 · never 关闭
            "promptMcpHint": "auto",
            "confirmCli": "remembered"
        },
        "privacy": { "remoteImages": true, "externalLinks": "direct" },
        "keys": { "preset": "postil", "bindings": {} },
        "advanced": { "devtools": false }
    })
}

/// 正文最大宽度的范围（CSS 像素）
pub const WIDTH_MIN: u64 = 560;
pub const WIDTH_MAX: u64 = 1600;
const FONT_FIELDS: [&str; 3] = ["bodyFont", "headingFont", "codeFont"];
const FONT_NAME_MAX: usize = 120;

fn font_name(value: &Value) -> Option<&str> {
    let name = value.as_str()?.trim();
    (name.chars().count() <= FONT_NAME_MAX && !name.chars().any(char::is_control)).then_some(name)
}

/// 主题名：小写字母开头，字母、数字和连字符，最长 32 个字（防止把任意字符串写进页面的 data-theme）
fn theme_name_ok(s: &str) -> bool {
    let mut cs = s.chars();
    matches!(cs.next(), Some(c) if c.is_ascii_lowercase()) && s.len() <= 32 && cs.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// 设置里的明暗（system | light | dark），决定窗口标题栏的明暗
pub fn scheme(v: &Value) -> String {
    v.get("appearance").and_then(|a| a.get("scheme")).and_then(Value::as_str).unwrap_or("system").to_string()
}

/// 提示词模板最多这么多字
pub const TEMPLATE_MAX: usize = 20_000;

/// 修改设置前拒绝无效的输入，读文件时则回退到默认值。
pub fn check_patch(patch: &Value) -> Result<(), String> {
    if let Some(cli) = patch.pointer("/general/updateGitHubCliPath") {
        if !cli.as_str().is_some_and(|s| s.trim().is_empty() || crate::updates::valid_github_cli(s.trim())) {
            return Err("请填写 gh.exe 的绝对路径或留空".into());
        }
    }
    if let Some(mirror) = patch.pointer("/general/updateGiteeMirror") {
        if !mirror.as_str().is_some_and(|s| s.trim().is_empty() || crate::updates::valid_mirror(s.trim())) {
            return Err("Gitee 镜像请填写 owner/repo 或留空".into());
        }
    }
    if let Some(css) = patch.pointer("/appearance/customCss") {
        if !css.as_str().is_some_and(|s| s.trim().is_empty() || crate::custom_css::valid_path(s.trim())) {
            return Err("请选择 .css 文件或清空路径".into());
        }
    }
    for key in FONT_FIELDS {
        if patch["appearance"].get(key).is_some_and(|value| font_name(value).is_none()) {
            return Err(format!("字体名称最多 {FONT_NAME_MAX} 个字符，且不能包含控制字符"));
        }
    }
    if let Some(dir) = patch.pointer("/editor/imageDirectory") {
        crate::editor_image::directory(dir.as_str().unwrap_or_default())?;
    }
    if let Some(t) = patch.get("comments").and_then(|c| c.get("promptTemplate")).and_then(Value::as_str) {
        validate_template(t)?;
    }
    Ok(())
}

pub fn validate_template(t: &str) -> Result<(), String> {
    let n = t.chars().count();
    if n > TEMPLATE_MAX {
        return Err(format!("提示词模板最多 {TEMPLATE_MAX} 字，现在是 {n} 字，没有保存"));
    }
    if !t.trim().is_empty() {
        crate::review::compile(t)?;
    }
    Ok(())
}

/// 把 patch 深度合并进 dst（对象逐键合并，其他值整体替换）
pub fn merge(dst: &mut Value, patch: &Value) {
    match (dst, patch) {
        (Value::Object(d), Value::Object(p)) => {
            for (k, v) in p {
                match d.get_mut(k) {
                    Some(slot) if slot.is_object() && v.is_object() => merge(slot, v),
                    _ => {
                        d.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (d, p) => *d = p.clone(),
    }
}

/// 认识的字段类型不对或超出范围时改回默认值
pub fn sanitize(v: &mut Value) {
    if !v.is_object() {
        *v = Value::Object(Map::new());
    }
    let def = defaults();
    let mut out = def.clone();
    merge(&mut out, v);
    if !out["export"].is_object() { out["export"] = def["export"].clone(); }
    let exp = &mut out["export"];
    if !matches!(exp["wordStyle"].as_str(), Some("simple" | "formal" | "custom")) { exp["wordStyle"] = "simple".into(); }
    if !matches!(exp["wordMath"].as_str(), Some("image" | "office")) { exp["wordMath"] = "image".into(); }
    if !exp["wordTemplate"].is_string() { exp["wordTemplate"] = "".into(); }
    for key in ["pdfCover", "pdfToc", "attribution"] {
        if !exp[key].is_boolean() { exp[key] = def["export"][key].clone(); }
    }
    for (key, max) in [("pdfHeader", 100), ("pdfFooter", 100), ("watermark", 60)] {
        if !exp[key].as_str().is_some_and(|s| s.chars().count() <= max && !s.chars().any(char::is_control))
            && !(key == "pdfFooter" && exp[key].is_null()) {
            exp[key] = def["export"][key].clone();
        }
    }
    if !matches!(exp["pdfLogoPosition"].as_str(), Some("header" | "footer")) {
        exp["pdfLogoPosition"] = "header".into();
    }
    if !exp["pdfLogo"].as_str().is_some_and(|s| s.is_empty() || crate::export::valid_pdf_logo(s)) {
        exp["pdfLogo"] = "".into();
    }
    if !exp["imageSegmentHeight"].as_u64().is_some_and(|h| (600..=16000).contains(&h)) {
        exp["imageSegmentHeight"] = def["export"]["imageSegmentHeight"].clone();
    }
    if !out["plantuml"].is_object() {
        out["plantuml"] = def["plantuml"].clone();
    }
    let plant = &mut out["plantuml"];
    if !matches!(plant["mode"].as_str(), Some("off" | "local" | "server")) {
        plant["mode"] = json!("off");
    }
    for key in ["jar", "server", "approvedServer"] {
        if !plant[key].is_string() {
            plant[key] = json!("");
        }
    }
    if !out["general"].is_object() {
        out["general"] = def["general"].clone();
    }
    let gen = out["general"].as_object_mut().expect("general 是对象");
    if !gen.get("language").and_then(Value::as_str).is_some_and(|s| ["system", "zh-CN", "en"].contains(&s)) {
        gen.insert("language".into(), def["general"]["language"].clone());
    }
    if !matches!(gen.get("startup").and_then(Value::as_str), Some("restore" | "start")) {
        gen.insert("startup".into(), def["general"]["startup"].clone());
    }
    if !matches!(gen.get("updateCheck").and_then(Value::as_str), Some("automatic" | "manual" | "off")) {
        gen.insert("updateCheck".into(), def["general"]["updateCheck"].clone());
    }
    if !gen.get("updateGitHubLogin").is_some_and(Value::is_boolean) {
        gen.insert("updateGitHubLogin".into(), Value::Bool(false));
    }
    let cli = gen.get("updateGitHubCliPath").and_then(Value::as_str).unwrap_or_default().trim();
    let cli = if crate::updates::valid_github_cli(cli) { cli.to_owned() } else { String::new() };
    gen.insert("updateGitHubCliPath".into(), cli.into());
    let mirror = gen.get("updateGiteeMirror").and_then(Value::as_str).unwrap_or_default().trim();
    let mirror = if crate::updates::valid_mirror(mirror) { mirror.to_owned() } else { String::new() };
    gen.insert("updateGiteeMirror".into(), mirror.into());
    if !out["editor"].is_object() {
        out["editor"] = def["editor"].clone();
    }
    let ed = out["editor"].as_object_mut().expect("editor 是对象");
    for key in ["wordWrap", "formatToolbar", "vim"] {
        if !ed.get(key).is_some_and(Value::is_boolean) {
            ed.insert(key.into(), def["editor"][key].clone());
        }
    }
    if !ed.get("imageDirectory").and_then(Value::as_str).is_some_and(|dir| crate::editor_image::directory(dir).is_ok()) {
        ed.insert("imageDirectory".into(), def["editor"]["imageDirectory"].clone());
    }
    if !ed.get("autoSave").and_then(Value::as_str).is_some_and(|s| ["off", "afterDelay", "onBlur"].contains(&s)) {
        ed.insert("autoSave".into(), def["editor"]["autoSave"].clone());
    }
    let delay = ed.get("autoSaveDelay").and_then(Value::as_u64).unwrap_or(1000).clamp(200, 60_000);
    ed.insert("autoSaveDelay".into(), json!(delay));
    if !ed.get("indentSize").and_then(Value::as_u64).is_some_and(|n| (1..=8).contains(&n)) {
        ed.insert("indentSize".into(), json!(2));
    }
    if !matches!(ed.get("indentStyle").and_then(Value::as_str), Some("tabs" | "spaces")) {
        ed.insert("indentStyle".into(), json!("spaces"));
    }
    if !out["comments"].is_object() {
        out["comments"] = def["comments"].clone();
    }
    let cm = out["comments"].as_object_mut().expect("comments 是对象");
    if !cm.get("storage").and_then(Value::as_str).is_some_and(|s| ["sidecar", "inline"].contains(&s)) {
        cm.insert("storage".into(), def["comments"]["storage"].clone());
    }
    let author: String = cm.get("author").and_then(Value::as_str).unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(40).collect();
    cm.insert("author".into(), json!(author));
    if !matches!(cm.get("defaultPriority").and_then(Value::as_str), Some("" | "must" | "should" | "nice")) {
        cm.insert("defaultPriority".into(), json!(""));
    }
    let tpl = cm.get("promptTemplate").and_then(Value::as_str).filter(|s| s.chars().count() <= TEMPLATE_MAX).unwrap_or("").to_string();
    cm.insert("promptTemplate".into(), json!(tpl));
    if !out["follow"].is_object() {
        out["follow"] = def["follow"].clone();
    }
    let fl = out["follow"].as_object_mut().expect("follow 是对象");
    if !fl.get("autoReload").is_some_and(Value::is_boolean) {
        fl.insert("autoReload".into(), def["follow"]["autoReload"].clone());
    }
    if !matches!(fl["newFile"].as_str(), Some("notify" | "background" | "recent")) {
        fl.insert("newFile".into(), def["follow"]["newFile"].clone());
    }
    if !fl["jumpToFirst"].is_boolean() {
        fl.insert("jumpToFirst".into(), false.into());
    }
    if !matches!(fl["discovery"].as_str(), Some("workspace" | "directory" | "off")) {
        fl.insert("discovery".into(), def["follow"]["discovery"].clone());
    }
    if !fl["highlight"].is_boolean() {
        fl.insert("highlight".into(), true.into());
    }
    for (key, max) in [("snapshotCount", 1000), ("snapshotDays", 3650)] {
        if !fl[key].as_u64().is_some_and(|v| (1..=max).contains(&v)) {
            fl.insert(key.into(), def["follow"][key].clone());
        }
    }
    if !out["appearance"].is_object() {
        out["appearance"] = def["appearance"].clone();
    }
    let ap = out["appearance"].as_object_mut().expect("appearance 是对象");
    if !ap.get("theme").and_then(Value::as_str).is_some_and(theme_name_ok) {
        ap.insert("theme".into(), def["appearance"]["theme"].clone());
    }
    if !ap.get("scheme").and_then(Value::as_str).is_some_and(|s| ["system", "light", "dark"].contains(&s)) {
        ap.insert("scheme".into(), def["appearance"]["scheme"].clone());
    }
    let width = ap.get("contentWidth").and_then(Value::as_f64).filter(|w| w.is_finite()).map(|w| (w.round().max(0.0) as u64).clamp(WIDTH_MIN, WIDTH_MAX)).unwrap_or(860);
    ap.insert("contentWidth".into(), json!(width));
    for (field, min, max) in [("documentScale", 80, 160), ("uiScale", 100, 200)] {
        if !ap.get(field).and_then(Value::as_u64).is_some_and(|n| (min..=max).contains(&n)) {
            ap.insert(field.into(), json!(100));
        }
    }
    if !ap.get("freezeFirstColumn").is_some_and(Value::is_boolean) {
        ap.insert("freezeFirstColumn".into(), def["appearance"]["freezeFirstColumn"].clone());
    }
    let css = ap["customCss"].as_str().unwrap_or_default().trim();
    let css = if crate::custom_css::valid_path(css) { css } else { "" };
    ap.insert("customCss".into(), json!(css));
    for key in FONT_FIELDS {
        ap.insert(key.into(), json!(font_name(&ap[key]).unwrap_or_default()));
    }
    if !out["ai"].is_object() {
        out["ai"] = def["ai"].clone();
    }
    let ai = out["ai"].as_object_mut().expect("ai 是对象");
    let mut clean_names = Map::new();
    if let Some(m) = ai.get("agentNames").and_then(Value::as_object) {
        for (k, val) in m {
            if clean_names.len() >= 50 {
                break;
            }
            let key: String = k.trim().chars().filter(|c| !c.is_control()).take(64).collect();
            if key.is_empty() {
                continue;
            }
            if let Some(s) = val.as_str() {
                let name: String = s.trim().chars().filter(|c| !c.is_control()).take(40).collect();
                clean_names.insert(key, json!(name));
            }
        }
    }
    ai.insert("agentNames".into(), Value::Object(clean_names));
    if !ai.get("promptMcpHint").and_then(Value::as_str).is_some_and(|s| ["auto", "always", "never"].contains(&s)) {
        ai.insert("promptMcpHint".into(), def["ai"]["promptMcpHint"].clone());
    }
    if !matches!(ai.get("confirmCli").and_then(Value::as_str), Some("remembered" | "always")) {
        ai.insert("confirmCli".into(), json!("remembered"));
    }
    for key in ["privacy", "keys", "advanced"] {
        if !out[key].is_object() { out[key] = def[key].clone(); }
    }
    if !out["privacy"]["remoteImages"].is_boolean() { out["privacy"]["remoteImages"] = json!(true); }
    if !matches!(out["privacy"]["externalLinks"].as_str(), Some("direct" | "confirm" | "block")) {
        out["privacy"]["externalLinks"] = json!("direct");
    }
    if !out["advanced"]["devtools"].is_boolean() { out["advanced"]["devtools"] = json!(false); }
    if !matches!(out["keys"]["preset"].as_str(), Some("postil" | "notepadpp" | "vscode" | "typora")) {
        out["keys"]["preset"] = json!("postil");
    }
    if let Some(bindings) = out["keys"]["bindings"].as_object_mut() {
        bindings.retain(|_, value| {
            value.is_null() || value.as_array().is_some_and(|keys| keys.len() <= 12 && keys.iter().all(|key| {
                key.as_str().is_some_and(|key| !key.is_empty() && key.len() <= 64 && key.is_ascii() && !key.chars().any(char::is_control))
            }))
        });
    } else {
        out["keys"]["bindings"] = json!({});
    }
    *v = out;
}

/// 设置里的提示词 MCP 提醒开关（auto | always | never）
pub fn prompt_mcp_hint(v: &Value) -> &str {
    v.get("ai").and_then(|a| a.get("promptMcpHint")).and_then(Value::as_str).unwrap_or("auto")
}

/// 判断提示词模板变量 `{mcp}` 当前是否应启用（PRD §8.4）
pub fn mcp_hint_active(v: &Value) -> bool {
    match prompt_mcp_hint(v) {
        "always" => true,
        "never" => false,
        _ => crate::ai_config::any_configured(),
    }
}

/// 设置里的提示词模板（空字符串表示默认模板）
pub fn prompt_template(v: &Value) -> String {
    v.get("comments").and_then(|c| c.get("promptTemplate")).and_then(Value::as_str).unwrap_or("").to_string()
}

/// 设置里的默认批注存储模式（sidecar | inline，默认 sidecar）
pub fn comment_storage(v: &Value) -> crate::inline::StorageMode {
    v.get("comments")
        .and_then(|c| c.get("storage"))
        .and_then(Value::as_str)
        .and_then(crate::inline::StorageMode::from_str)
        .unwrap_or(crate::inline::StorageMode::Sidecar)
}

pub fn load(path: &std::path::Path) -> Value {
    let mut v = std::fs::read(path).ok().and_then(|b| {
        let body = b.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&b);
        serde_json::from_slice::<Value>(body).ok()
    }).unwrap_or(Value::Null);
    sanitize(&mut v);
    v
}

fn read_raw(path: &std::path::Path) -> Result<(Value, Option<String>), String> {
    let bytes = match crate::docs::read_retry(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((defaults(), None)),
        Err(e) => return Err(format!("读取设置文件失败：{e}")),
    };
    let body = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let parsed: Value = serde_json::from_slice(body).map_err(|e| format!("settings.json 第 {} 行格式有误：{e}", e.line()))?;
    if !parsed.is_object() {
        return Err("settings.json 顶层必须是 JSON 对象".into());
    }
    Ok((parsed, Some(crate::docs::hash_bytes(&bytes))))
}

fn effective(raw: &Value) -> (Value, Option<String>) {
    let mut merged = defaults();
    merge(&mut merged, raw);
    let mut clean = merged.clone();
    sanitize(&mut clean);
    if let Some(e) = raw["comments"]["promptTemplate"].as_str().and_then(|s| validate_template(s).err()) {
        clean["comments"]["promptTemplate"] = json!("");
        return (clean, Some(format!("comments.promptTemplate：{e}，已使用默认模板")));
    }
    let warning = (clean != merged).then(|| "部分无效项已回退默认值".to_string());
    (clean, warning)
}

pub fn load_strict(path: &std::path::Path) -> Result<(Value, Option<String>), String> {
    let (raw, _) = read_raw(path)?;
    Ok(effective(&raw))
}

#[derive(serde::Deserialize)]
pub struct TemplateEdit {
    id: String,
    original: Value,
}

impl TemplateEdit {
    fn check(&self, raw: &Value, patch: &Value) -> Result<(), String> {
        let current = &raw["ai"]["commandTemplates"][&self.id];
        let edits = &patch["ai"]["commandTemplates"][&self.id];
        if current == &self.original { return Ok(()); }
        if let (Some(fields), true, true) = (edits.as_object(), self.original.is_object(), current.is_object()) {
            if fields.iter().all(|(k, v)| current.get(k) == self.original.get(k) || current.get(k) == Some(v)) {
                return Ok(());
            }
        }
        Err("模板已被其他窗口或程序修改，请重新选择模板并核对".into())
    }
}

pub fn save_patch(path: &std::path::Path, patch: &Value, expect: Option<&TemplateEdit>) -> Result<(Value, Option<String>), String> {
    check_patch(patch)?;
    for _ in 0..2 {
        let (mut raw, hash) = read_raw(path)?;
        if let Some(edit) = expect { edit.check(&raw, patch)?; }
        merge(&mut raw, patch);
        let bytes = serde_json::to_vec_pretty(&raw).map_err(|e| e.to_string())?;
        if crate::docs::write_version(path, &bytes, hash.as_deref()).map_err(|e| format!("保存设置失败：{e}"))? {
            return Ok(effective(&raw));
        }
    }
    Err("设置文件再次被修改，请重试".into())
}

/// 确保 `settings.json` 已经在磁盘上存在（从菜单打开设置文件时调用）；已存在时原样保留
pub fn ensure_file(path: &std::path::Path, current: &Value) -> Result<(), String> {
    if path.is_file() {
        return Ok(());
    }
    let mut bytes = serde_json::to_vec_pretty(current).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    match crate::util::create_atomic(path, &bytes) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(format!("创建设置文件失败：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_and_sanitize() {
        let mut v = json!({ "editor": { "wordWrap": "yes", "autoSave": "afterDelay", "autoSaveDelay": 5 }, "future": { "x": 1 } });
        sanitize(&mut v);
        assert_eq!(v["editor"]["wordWrap"], json!(true));
        assert_eq!(v["editor"]["autoSave"], json!("afterDelay"));
        assert_eq!(v["editor"]["autoSaveDelay"], json!(200));
        assert_eq!(v["future"]["x"], json!(1), "不认识的字段保留");
        merge(&mut v, &json!({ "editor": { "wordWrap": false, "autoSave": "bogus" } }));
        sanitize(&mut v);
        assert_eq!(v["editor"]["wordWrap"], json!(false));
        assert_eq!(v["editor"]["autoSave"], json!("off"));
        let mut n = Value::Null;
        sanitize(&mut n);
        assert_eq!(n, defaults());
        // 批注作者名：去掉首尾空白和控制字符，最长 40 个字
        let mut c = json!({ "comments": { "author": "  林工
" } });
        sanitize(&mut c);
        assert_eq!(c["comments"]["author"], json!("林工"));
        let mut c = json!({ "comments": 3 });
        sanitize(&mut c);
        assert_eq!(c["comments"]["author"], json!(""));
        assert_eq!(c["comments"]["storage"], json!("sidecar"));
        assert_eq!(comment_storage(&c), crate::inline::StorageMode::Sidecar);
        let mut c = json!({ "comments": { "storage": "inline" } });
        sanitize(&mut c);
        assert_eq!(c["comments"]["storage"], json!("inline"));
        assert_eq!(comment_storage(&c), crate::inline::StorageMode::Inline);
        let mut c = json!({ "comments": { "storage": "bogus" } });
        sanitize(&mut c);
        assert_eq!(c["comments"]["storage"], json!("sidecar"));
        // 提示词模板：字符串，超长或类型不对时改回默认（空）
        let mut c = json!({ "comments": { "promptTemplate": "改 {file}" } });
        sanitize(&mut c);
        assert_eq!(prompt_template(&c), "改 {file}");
        let mut c = json!({ "comments": { "promptTemplate": "x".repeat(TEMPLATE_MAX + 1) } });
        sanitize(&mut c);
        assert_eq!(prompt_template(&c), "");
        let mut c = json!({ "comments": { "promptTemplate": 5 } });
        sanitize(&mut c);
        assert_eq!(prompt_template(&c), "");
        // 从界面修改：20,000 字（按字符算）可以保存，多一个字拒绝
        assert!(check_patch(&json!({ "comments": { "promptTemplate": "模".repeat(TEMPLATE_MAX) } })).is_ok());
        let e = check_patch(&json!({ "comments": { "promptTemplate": "模".repeat(TEMPLATE_MAX + 1) } })).unwrap_err();
        assert!(e.contains("最多 20000 字") && e.contains("没有保存"), "{e}");
        assert!(check_patch(&json!({ "editor": { "wordWrap": false } })).is_ok());
        // 跟随：autoReload 布尔值，非法值回退 true
        let mut f = json!({ "follow": { "autoReload": false } });
        sanitize(&mut f);
        assert_eq!(f["follow"]["autoReload"], json!(false));
        let mut f = json!({ "follow": { "autoReload": "no" } });
        sanitize(&mut f);
        assert_eq!(f["follow"]["autoReload"], json!(true));
        let mut f = json!({ "follow": 123 });
        sanitize(&mut f);
        assert_eq!(f["follow"]["autoReload"], json!(true));
    }

    #[test]
    fn appearance_defaults_and_sanitize() {
        // 没写过外观：默认 Postil 主题、跟随系统、860px、不冻结首列
        let mut v = Value::Null;
        sanitize(&mut v);
        let base = json!({ "theme": "postil", "scheme": "system", "contentWidth": 860, "freezeFirstColumn": false,
            "documentScale": 100, "uiScale": 100,
            "customCss": "", "bodyFont": "", "headingFont": "", "codeFont": "" });
        assert_eq!(v["appearance"], base);
        assert_eq!(scheme(&v), "system");
        // 合法值原样保留；更新版本的主题名（合法的名字）保留，交给页面按默认主题显示
        let mut v = json!({ "appearance": { "theme": "report", "scheme": "dark", "contentWidth": 1000, "freezeFirstColumn": true } });
        sanitize(&mut v);
        let mut expected = base.clone();
        merge(&mut expected, &json!({ "theme": "report", "scheme": "dark", "contentWidth": 1000, "freezeFirstColumn": true }));
        assert_eq!(v["appearance"], expected);
        assert_eq!(scheme(&v), "dark");
        let mut v = json!({ "appearance": { "theme": "github-2" } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["theme"], json!("github-2"));
        // 不合法：主题名带引号或大写、明暗取值不对、宽度越界或不是数字、冻结首列不是布尔值
        for bad in [json!("\"><x"), json!("Report"), json!(""), json!(3), json!("a".repeat(33))] {
            let mut v = json!({ "appearance": { "theme": bad } });
            sanitize(&mut v);
            assert_eq!(v["appearance"]["theme"], json!("postil"));
        }
        let mut v = json!({ "appearance": { "scheme": "auto", "contentWidth": 99999, "freezeFirstColumn": "yes" } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["scheme"], json!("system"));
        assert_eq!(v["appearance"]["contentWidth"], json!(WIDTH_MAX));
        assert_eq!(v["appearance"]["freezeFirstColumn"], json!(false));
        let mut v = json!({ "appearance": { "contentWidth": 100 } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["contentWidth"], json!(WIDTH_MIN));
        let mut v = json!({ "appearance": { "contentWidth": 912.6 } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["contentWidth"], json!(913));
        let mut v = json!({ "appearance": { "contentWidth": "wide" } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["contentWidth"], json!(860));
        let mut v = json!({ "appearance": "dark" });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["scheme"], json!("system"));
        // 只改一项：其余保留
        let mut v = json!({ "appearance": { "theme": "report", "contentWidth": 720 } });
        sanitize(&mut v);
        merge(&mut v, &json!({ "appearance": { "scheme": "light" } }));
        sanitize(&mut v);
        let mut expected = base;
        merge(&mut expected, &json!({ "theme": "report", "scheme": "light", "contentWidth": 720 }));
        assert_eq!(v["appearance"], expected);
    }

    #[test]
    fn appearance_css_and_fonts_validate() {
        let mut v = json!({ "appearance": { "customCss": "  我的主题.CSS  ", "bodyFont": " Source Serif 4 ",
            "headingFont": "bad\nfont", "codeFont": 123 } });
        sanitize(&mut v);
        assert_eq!(v["appearance"]["customCss"], "我的主题.CSS");
        assert_eq!(v["appearance"]["bodyFont"], "Source Serif 4");
        assert_eq!(v["appearance"]["headingFont"], "");
        assert_eq!(v["appearance"]["codeFont"], "");
        assert!(check_patch(&json!({ "appearance": { "customCss": "图片.png" } })).is_err());
        assert!(check_patch(&json!({ "appearance": { "headingFont": "字".repeat(121) } })).is_err());
        assert!(check_patch(&json!({ "appearance": { "customCss": "", "codeFont": "JetBrains Mono" } })).is_ok());
    }

    #[test]
    fn menu_patch_preserves_raw_config_and_reports_template_error() {
        let dir = std::env::temp_dir().join(format!("postil-settings-patch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("settings.json");
        let raw = json!({"future": [7], "comments": {"promptTemplate": "{if items}custom"}, "appearance": {"contentWidth": 1111}});
        std::fs::write(&f, serde_json::to_vec(&raw).unwrap()).unwrap();
        let (applied, warning) = save_patch(&f, &json!({"editor":{"wordWrap":false}}), None).unwrap();
        assert_eq!(applied["appearance"]["contentWidth"], 1111);
        assert_eq!(applied["comments"]["promptTemplate"], "");
        assert!(warning.unwrap().contains("comments.promptTemplate"));
        let mut expected = raw;
        expected["editor"] = json!({"wordWrap":false});
        assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&f).unwrap()).unwrap(), expected);
        std::fs::write(&f, b"{ bad").unwrap();
        assert!(save_patch(&f, &json!({"editor":{"wordWrap":true}}), None).is_err());
        assert_eq!(std::fs::read(&f).unwrap(), b"{ bad");
        assert!(!crate::docs::write_version(&f, b"{}", None).unwrap());
        assert!(!crate::docs::write_version(&f, b"{}", Some("stale")).unwrap());
        assert_eq!(std::fs::read(&f).unwrap(), b"{ bad");
        std::fs::remove_file(f).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn general_language_and_strict_load() {
        let mut v = json!({ "general": { "language": "en" } });
        sanitize(&mut v);
        assert_eq!(v["general"]["language"], json!("en"));
        assert_eq!(v["general"]["updateGitHubCliPath"], json!(""));
        let mut bad = json!({ "general": { "language": "fr-FR" } });
        sanitize(&mut bad);
        assert_eq!(bad["general"]["language"], json!("system"));

        let d = std::env::temp_dir().join(format!("postil-settings-strict-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("settings.json");

        // 不存在时返回默认值
        let (v0, adj0) = load_strict(&f).unwrap();
        assert_eq!(v0, defaults());
        assert!(adj0.is_none());

        // ensure_file 写出默认设置，已存在时不覆盖
        ensure_file(&f, &v0).unwrap();
        assert!(f.is_file());
        std::fs::write(&f, "{\n  \"appearance\": { \"scheme\": \"dark\", \"contentWidth\": 960 }\n}\n").unwrap();
        ensure_file(&f, &v0).unwrap();
        let (v1, adj1) = load_strict(&f).unwrap();
        assert!(adj1.is_none());
        assert_eq!(v1["appearance"]["scheme"], json!("dark"));
        assert_eq!(v1["appearance"]["contentWidth"], json!(960));

        // 带 BOM 且有越界项：成功解析并标记 adjusted = true
        std::fs::write(&f, "\u{FEFF}{\"appearance\":{\"contentWidth\":99999}}").unwrap();
        let (v2, adj2) = load_strict(&f).unwrap();
        assert!(adj2.is_some());
        assert_eq!(v2["appearance"]["contentWidth"], json!(WIDTH_MAX));

        // 语法错误或顶层非对象：报错
        std::fs::write(&f, "{ bad json").unwrap();
        assert!(load_strict(&f).unwrap_err().contains("格式有误"));
        std::fs::write(&f, "[1, 2, 3]").unwrap();
        assert!(load_strict(&f).unwrap_err().contains("JSON 对象"));

        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn update_github_cli_path_requires_an_absolute_gh_executable() {
        let patch = |cli| json!({ "general": { "updateGitHubCliPath": cli } });
        let path = r"C:\工具 程序\GH.EXE";
        let mut value = patch(path);
        assert!(check_patch(&value).is_ok());
        sanitize(&mut value);
        assert_eq!(value["general"]["updateGitHubCliPath"], path);

        for invalid in ["gh.exe", r"C:gh.exe", r"C:\工具\git.exe"] {
            let mut value = patch(invalid);
            assert!(check_patch(&value).is_err());
            sanitize(&mut value);
            assert_eq!(value["general"]["updateGitHubCliPath"], "");
        }
    }

    #[test]
    fn ai_settings_defaults_and_sanitize() {
        let mut v = Value::Null;
        sanitize(&mut v);
        assert_eq!(v["ai"], json!({ "agentNames": {}, "promptMcpHint": "auto", "confirmCli": "remembered" }));
        assert_eq!(prompt_mcp_hint(&v), "auto");

        let mut c = json!({
            "ai": {
                "agentNames": { "claude-code": "  架构评审 AI\n", "codex": 123, "": "ignored" },
                "promptMcpHint": "always"
            }
        });
        sanitize(&mut c);
        assert_eq!(c["ai"]["agentNames"], json!({ "claude-code": "架构评审 AI" }));
        assert_eq!(c["ai"]["promptMcpHint"], json!("always"));
        assert!(mcp_hint_active(&c));

        let mut off = json!({ "ai": { "promptMcpHint": "never" } });
        sanitize(&mut off);
        assert!(!mcp_hint_active(&off));

        let mut bad = json!({ "ai": { "promptMcpHint": "invalid", "agentNames": "not-obj" } });
        sanitize(&mut bad);
        assert_eq!(bad["ai"], json!({ "agentNames": {}, "promptMcpHint": "auto", "confirmCli": "remembered" }));
    }
}
