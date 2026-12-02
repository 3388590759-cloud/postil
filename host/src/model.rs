//! 会话与文件状态的数据模型（F1-03、F1-04）
//!
//! 标签状态由前端维护并上报；这里只做持久化和跨窗口路由。未知字段原样保留（`extra`），
//! 后续模块（例如 F3 的未保存内容）往标签里加字段时不用改这里。
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

fn mode_read() -> String {
    "read".into()
}
fn one() -> f64 {
    1.0
}

pub const MODES: &[&str] = &["read", "source", "split"];

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabState {
    #[serde(default)]
    pub id: String,
    /// None = 新标签页（起始页）
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default = "mode_read")]
    pub mode: String,
    /// 阅读位置：视口顶部对应的源码行（从 0 开始，可以带小数）
    #[serde(default)]
    pub line: f64,
    #[serde(default = "one")]
    pub zoom: f64,
    /// 用户手动指定的编码（重新解码）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    /// 分块日志的块号（从 0 开始），-1 表示文件末尾。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_page: Option<i64>,
    /// 打开时要跳转的行（从 1 开始，命令行 `文件:行号`），用过即清
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump: Option<u32>,
    /// 最近一次激活的时间（毫秒）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen: Option<u64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl TabState {
    pub fn sanitize(&mut self) {
        if !MODES.contains(&self.mode.as_str()) {
            self.mode = mode_read();
        }
        if !self.line.is_finite() || self.line < 0.0 {
            self.line = 0.0;
        }
        if !self.zoom.is_finite() || !(0.25..=4.0).contains(&self.zoom) {
            self.zoom = 1.0;
        }
        if let Some(p) = &self.path {
            if p.trim().is_empty() {
                self.path = None;
            }
        }
    }
}

/// 侧栏的开关、宽度和当前面板（F9-04 按窗口记住），以及右侧批注栏的开关（F4-02）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SideState {
    #[serde(default)]
    pub open: bool,
    #[serde(default = "side_width")]
    pub width: u32,
    /// 左侧栏当前的面板
    #[serde(default)]
    pub panel: SidePanel,
    /// 右侧批注栏是否打开（None：沿用最近一次的设置）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rail: Option<bool>,
}

/// 左侧栏的面板（F9-01）：目录、文件夹树、批注列表、最近文件。
/// 不认识的取值（更新版本写的）读成 Other，按目录处理
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SidePanel {
    #[default]
    Toc,
    Files,
    Comments,
    Recent,
    #[serde(other)]
    Other,
}

pub const SIDE_MIN_W: u32 = 160;
pub const SIDE_MAX_W: u32 = 520;

fn side_width() -> u32 {
    248
}

impl SideState {
    pub fn sanitize(&mut self) {
        self.width = self.width.clamp(SIDE_MIN_W, SIDE_MAX_W);
        if self.panel == SidePanel::Other {
            self.panel = SidePanel::Toc;
        }
    }
}

/// 物理像素：外框左上角 + 客户区尺寸
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WinSnap {
    #[serde(default)]
    pub tabs: Vec<TabState>,
    #[serde(default)]
    pub active: Option<usize>,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub bounds: Option<Bounds>,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<SideState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Closed {
    Tab { tab: TabState, index: usize },
    Window { window: WinSnap },
}

pub const CLOSED_MAX: usize = 25;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub portable_data_dir: Option<String>,
    #[serde(default)]
    pub version: u32,
    /// 按最近激活排序：最后一个是最近激活的窗口
    #[serde(default)]
    pub windows: Vec<WinSnap>,
    #[serde(default)]
    pub closed: Vec<Closed>,
    #[serde(default)]
    pub saved_at: u64,
}

impl Session {
    pub fn sanitize(&mut self) {
        for w in &mut self.windows {
            for t in &mut w.tabs {
                t.sanitize();
            }
            if let Some(s) = &mut w.side {
                s.sanitize();
            }
            if let Some(a) = w.active {
                if a >= w.tabs.len() {
                    w.active = if w.tabs.is_empty() { None } else { Some(w.tabs.len() - 1) };
                }
            }
        }
        if self.closed.len() > CLOSED_MAX {
            let n = self.closed.len() - CLOSED_MAX;
            self.closed.drain(..n);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileState {
    pub path: String,
    #[serde(default = "mode_read")]
    pub mode: String,
    #[serde(default)]
    pub line: f64,
    #[serde(default = "one")]
    pub zoom: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_page: Option<i64>,
    /// 最近一次打开或激活的时间（毫秒）
    #[serde(default)]
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FileStateFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub files: Vec<FileState>,
    /// 监视到或在 Postil 中保存的文档。独立限额，工作区批量改写不会挤掉阅读位置。
    #[serde(default)]
    pub modified: Vec<TimedPath>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimedPath {
    pub path: String,
    pub at: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_roundtrip_keeps_unknown_fields() {
        let j = r#"{"id":"t1","path":"C:\\a.md","mode":"split","line":12.5,"zoom":1.2,"draft":"未保存的内容"}"#;
        let t: TabState = serde_json::from_str(j).unwrap();
        assert_eq!(t.extra.get("draft").and_then(|v| v.as_str()), Some("未保存的内容"));
        let back = serde_json::to_string(&t).unwrap();
        assert!(back.contains("draft"));
    }

    #[test]
    fn sanitize_bad_values() {
        let mut s: Session = serde_json::from_str(
            r#"{"windows":[{"tabs":[{"path":"a.md","mode":"bogus","line":-3,"zoom":99}],"active":5}]}"#,
        )
        .unwrap();
        s.sanitize();
        let t = &s.windows[0].tabs[0];
        assert_eq!(t.mode, "read");
        assert_eq!(t.line, 0.0);
        assert_eq!(t.zoom, 1.0);
        assert_eq!(s.windows[0].active, Some(0));
    }

    #[test]
    fn window_side_state() {
        let mut s: Session = serde_json::from_str(
            r#"{"windows":[{"tabs":[],"side":{"open":true,"width":9999,"panel":"comments","rail":false}},{"tabs":[],"side":{"open":false,"panel":"recent"}},{"tabs":[]},{"tabs":[],"side":{"open":true,"panel":"files"}}]}"#,
        )
        .unwrap();
        s.sanitize();
        assert_eq!(s.windows[0].side, Some(SideState { open: true, width: SIDE_MAX_W, panel: SidePanel::Comments, rail: Some(false) }));
        assert_eq!(s.windows[1].side, Some(SideState { open: false, width: 248, panel: SidePanel::Recent, rail: None }));
        let mut unknown: SideState = serde_json::from_str(r#"{"panel":"future"}"#).unwrap();
        unknown.sanitize();
        assert_eq!(unknown.panel, SidePanel::Toc);
        assert_eq!(s.windows[2].side, None);
        // 文件夹树（F9-02）
        assert_eq!(s.windows[3].side.map(|x| x.panel), Some(SidePanel::Files));
        assert!(serde_json::to_string(&s.windows[3]).unwrap().contains(r#""panel":"files""#));
        let j = serde_json::to_string(&s.windows[0]).unwrap();
        assert!(j.contains(r#""panel":"comments""#) && j.contains(r#""rail":false"#), "{j}");
        let j = serde_json::to_string(&s.windows[2]).unwrap();
        assert!(!j.contains("side"), "{j}");
    }

    #[test]
    fn closed_items_tagged() {
        let c = Closed::Tab { tab: TabState { path: Some("a.md".into()), ..Default::default() }, index: 2 };
        let j = serde_json::to_string(&c).unwrap();
        assert!(j.contains(r#""kind":"tab""#), "{j}");
        let back: Closed = serde_json::from_str(&j).unwrap();
        assert_eq!(back, c);
    }
}
