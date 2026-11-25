//! 设置：数据目录里的 `settings.json`（F13 设置界面的 JSON 通道；0.5 只有编辑器的几项，从菜单修改）
//!
//! 按“默认值 + 文件里的值”合并；认识的字段校验类型和取值，不认识的字段原样保留（后续版本加的设置项不会被旧版本删掉）。
use serde_json::{json, Map, Value};

pub fn defaults() -> Value {
    json!({
        "editor": {
            // 自动换行（F3-02）
            "wordWrap": true,
            // 自动保存（F3-04）：off 关闭 · afterDelay 停顿后保存 · onBlur 窗口失去焦点时保存
            "autoSave": "off",
            // afterDelay 的停顿时间（毫秒）
            "autoSaveDelay": 1000
        },
        "comments": {
            // 批注的作者名（F4.1）；空字符串表示用系统用户名
            "author": "",
            // 复制为提示词的模板（F5.1 ①、PRD §8.4）；空字符串表示默认模板（review.rs 的 DEFAULT_TEMPLATE）
            "promptTemplate": ""
        },
        "follow": {
            // 文件被外部修改时静默自动重载（F6-02）
            "autoReload": true
        }
    })
}

/// 提示词模板最多这么多字
pub const TEMPLATE_MAX: usize = 20_000;

/// 修改设置前检查：超长的提示词模板直接拒绝（不写盘），不能像读文件时那样静默改回默认值
pub fn check_patch(patch: &Value) -> Result<(), String> {
    if let Some(t) = patch.get("comments").and_then(|c| c.get("promptTemplate")).and_then(Value::as_str) {
        let n = t.chars().count();
        if n > TEMPLATE_MAX {
            return Err(format!("提示词模板最多 {TEMPLATE_MAX} 字，现在是 {n} 字，没有保存"));
        }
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
    let ed = out["editor"].as_object_mut().expect("editor 是对象");
    if !ed.get("wordWrap").is_some_and(Value::is_boolean) {
        ed.insert("wordWrap".into(), def["editor"]["wordWrap"].clone());
    }
    if !ed.get("autoSave").and_then(Value::as_str).is_some_and(|s| ["off", "afterDelay", "onBlur"].contains(&s)) {
        ed.insert("autoSave".into(), def["editor"]["autoSave"].clone());
    }
    let delay = ed.get("autoSaveDelay").and_then(Value::as_u64).unwrap_or(1000).clamp(200, 60_000);
    ed.insert("autoSaveDelay".into(), json!(delay));
    if !out["comments"].is_object() {
        out["comments"] = def["comments"].clone();
    }
    let cm = out["comments"].as_object_mut().expect("comments 是对象");
    let author: String = cm.get("author").and_then(Value::as_str).unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(40).collect();
    cm.insert("author".into(), json!(author));
    let tpl = cm.get("promptTemplate").and_then(Value::as_str).filter(|s| s.chars().count() <= TEMPLATE_MAX).unwrap_or("").to_string();
    cm.insert("promptTemplate".into(), json!(tpl));
    if !out["follow"].is_object() {
        out["follow"] = def["follow"].clone();
    }
    let fl = out["follow"].as_object_mut().expect("follow 是对象");
    if !fl.get("autoReload").is_some_and(Value::is_boolean) {
        fl.insert("autoReload".into(), def["follow"]["autoReload"].clone());
    }
    *v = out;
}

/// 设置里的提示词模板（空字符串表示默认模板）
pub fn prompt_template(v: &Value) -> String {
    v.get("comments").and_then(|c| c.get("promptTemplate")).and_then(Value::as_str).unwrap_or("").to_string()
}

pub fn load(path: &std::path::Path) -> Value {
    let mut v = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
    sanitize(&mut v);
    v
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
}
