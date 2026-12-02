//! 应用状态与持久化：窗口与标签（会话）、每个文件的状态、最近关闭
//!
//! 写盘策略：状态变化后空闲 400ms 合并成一次原子写入；持续变化时，距第一次变化最多 1 秒必写一次；
//! 退出时同步写一次。进程被强制结束时，最多丢失最后约 1 秒的变化。
use crate::model::*;
use crate::paths::Paths;
use crate::util::{now_ms, path_key, write_atomic};
use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const FILE_STATE_MAX: usize = 500;
const SAVE_IDLE: Duration = Duration::from_millis(400);
const SAVE_MAX: Duration = Duration::from_millis(1000);

#[derive(Debug, Default)]
pub struct Win {
    /// 当前窗口展示的嵌入笔记。只参与文件监听，不存入会话或最近记录。
    pub embeds: Vec<String>,
    pub label: String,
    pub tabs: Vec<TabState>,
    pub active: Option<usize>,
    pub workspace: Option<String>,
    pub bounds: Option<Bounds>,
    pub maximized: bool,
    pub side: Option<SideState>,
    /// 前端已调用 init_window；之前到达的打开请求直接并入 tabs
    pub ready: bool,
    pub shown: bool,
    pub activate_on_show: bool,
    pub open_workspace_on_ready: bool,
    /// 恢复为最大化：先按普通尺寸定位，第一次显示时再最大化（定位会清掉最大化状态）
    pub maximize_on_show: bool,
    /// 因为标签全部拖到别的窗口而关闭：不进“最近关闭”
    pub merged: bool,
    /// 就绪前要显示的提示（消息, 是否错误），init_window 时补发
    pub toasts: Vec<(String, bool)>,
    /// 有标签存在未保存的修改：关窗时先交给页面询问（F3-04）
    pub dirty: bool,
    /// 页面已经处理完未保存的修改，这次关窗直接放行
    pub close_ok: bool,
}

impl Win {
    pub fn snap(&self) -> WinSnap {
        WinSnap {
            tabs: self.tabs.iter().map(|t| { let mut t = t.clone(); t.jump = None; t }).collect(),
            active: self.active,
            workspace: self.workspace.clone(),
            bounds: self.bounds,
            maximized: self.maximized,
            side: self.side,
        }
    }

    pub fn find_tab(&self, key: &str) -> Option<usize> {
        self.tabs.iter().position(|t| t.path.as_deref().map(path_key).as_deref() == Some(key))
    }
}

#[derive(Default)]
pub struct State {
    pub windows: Vec<Win>,
    /// 最近激活在前
    pub focus: Vec<String>,
    pub closed: Vec<Closed>,
    pub files: HashMap<String, FileState>,
    pub modified: HashMap<String, TimedPath>,
    pub recent_dirty: bool,
    pub next_id: u32,
    pub quitting: bool,
    /// 启动时读到的会话，由 wm::startup 取走
    pub loaded: Option<Session>,
}

impl State {
    pub fn win(&self, label: &str) -> Option<&Win> {
        self.windows.iter().find(|w| w.label == label)
    }

    pub fn win_mut(&mut self, label: &str) -> Option<&mut Win> {
        self.windows.iter_mut().find(|w| w.label == label)
    }

    pub fn alloc_label(&mut self) -> String {
        self.next_id += 1;
        format!("w{}", self.next_id)
    }

    pub fn touch_focus(&mut self, label: &str) {
        self.focus.retain(|l| l != label);
        self.focus.insert(0, label.to_string());
    }

    pub fn remove_win(&mut self, label: &str) -> Option<Win> {
        self.focus.retain(|l| l != label);
        let i = self.windows.iter().position(|w| w.label == label)?;
        Some(self.windows.remove(i))
    }

    pub fn push_closed(&mut self, c: Closed) {
        self.closed.push(c);
        if self.closed.len() > CLOSED_MAX {
            self.closed.remove(0);
        }
    }

    /// 在所有窗口里找已经打开的同一文件：(窗口标签, 标签序号)
    pub fn find_open(&self, path: &str) -> Option<(String, usize)> {
        let key = path_key(path);
        // 先找最近激活的窗口
        for l in &self.focus {
            if let Some(w) = self.win(l) {
                if let Some(i) = w.find_tab(&key) {
                    return Some((l.clone(), i));
                }
            }
        }
        None
    }

    pub fn file_state(&self, path: &str) -> Option<&FileState> {
        self.files.get(&path_key(path))
    }

    /// 所有窗口里现有标签的 id
    pub fn live_tab_ids(&self) -> Vec<String> {
        self.windows.iter().flat_map(|w| w.tabs.iter().map(|t| t.id.clone())).filter(|id| !id.is_empty()).collect()
    }

    /// 根据前端上报的标签更新每个文件的状态。
    /// `prev` 是这个窗口上一次上报的标签：只采用相对它真正变化了的字段，同一文件开在多个窗口时，
    /// 后台标签的旧值不会盖掉别的窗口里更新的改动。本窗口新出现的标签（新打开、拖入、重新打开）
    /// 只在还没有文件状态时建档，它的状态本来就来自已有的文件状态或别的窗口
    pub fn remember_tabs(&mut self, prev: &[TabState], tabs: &[TabState]) {
        for t in tabs {
            let Some(p) = &t.path else { continue };
            let e = self.files.entry(path_key(p)).or_insert_with(|| FileState {
                path: p.clone(),
                mode: t.mode.clone(),
                line: t.line,
                zoom: t.zoom,
                encoding: t.encoding.clone(),
                log_page: t.log_page,
                at: 0,
            });
            if let Some(o) = prev.iter().find(|o| !o.id.is_empty() && o.id == t.id && o.path == t.path) {
                if o.mode != t.mode {
                    e.mode = t.mode.clone();
                }
                if o.line != t.line || o.log_page != t.log_page {
                    e.line = t.line;
                    e.log_page = t.log_page;
                }
                if o.zoom != t.zoom {
                    e.zoom = t.zoom;
                }
                if o.encoding != t.encoding {
                    e.encoding = t.encoding.clone();
                }
            }
            if let Some(s) = t.seen {
                self.recent_dirty |= s > e.at;
                e.at = e.at.max(s);
            }
        }
        if self.files.len() > FILE_STATE_MAX + 50 {
            let mut v: Vec<(String, u64)> = self.files.iter().map(|(k, f)| (k.clone(), f.at)).collect();
            v.sort_by(|a, b| b.1.cmp(&a.1));
            for (k, _) in v.into_iter().skip(FILE_STATE_MAX) {
                self.files.remove(&k);
            }
        }
    }

    pub fn session(&self) -> Session {
        // 最近激活的窗口放最后：恢复时最后创建，位于最上层
        let mut order: Vec<&Win> = Vec::new();
        for l in self.focus.iter().rev() {
            if let Some(w) = self.win(l) {
                order.push(w);
            }
        }
        for w in &self.windows {
            if !self.focus.contains(&w.label) {
                order.insert(0, w);
            }
        }
        Session {
            portable_data_dir: None,
            version: 1,
            windows: order.into_iter().map(Win::snap).collect(),
            closed: self.closed.clone(),
            saved_at: now_ms(),
        }
    }

    pub fn file_state_file(&self) -> FileStateFile {
        let mut v: Vec<FileState> = self.files.values().cloned().collect();
        v.sort_by(|a, b| b.at.cmp(&a.at));
        v.truncate(FILE_STATE_MAX);
        let mut modified: Vec<_> = self.modified.values().cloned().collect();
        modified.sort_unstable_by(|a, b| b.at.cmp(&a.at).then_with(|| a.path.cmp(&b.path)));
        modified.truncate(FILE_STATE_MAX);
        FileStateFile { version: 1, files: v, modified }
    }

    /// 磁盘枚举提供实际拼写；旧标签之后上报的路径可能仍使用原大小写。
    pub fn update_path_spelling(&mut self, path: &str) {
        let key = path_key(path);
        if let Some(f) = self.files.get_mut(&key) {
            f.path = path.to_owned();
            self.recent_dirty = true;
        }
        if let Some(f) = self.modified.get_mut(&key) {
            f.path = path.to_owned();
            self.recent_dirty = true;
        }
    }

    pub fn note_modified(&mut self, path: &str, at: u64) {
        let key = path_key(path);
        let display = self.files.get(&key).map_or(path, |f| f.path.as_str());
        let f = self.modified.entry(key).or_insert_with(|| TimedPath { path: display.into(), at: 0 });
        if f.at >= at { return; }
        f.at = at;
        self.recent_dirty = true;
        if self.modified.len() > FILE_STATE_MAX + 50 {
            let mut oldest: Vec<_> = self.modified.iter().map(|(k, f)| (f.at, k.clone())).collect();
            oldest.sort_unstable();
            for (_, key) in oldest.into_iter().take(self.modified.len() - FILE_STATE_MAX) {
                self.modified.remove(&key);
            }
        }
    }
}

pub struct Core {
    pub paths: Paths,
    /// settings.json 的内容（已合并默认值）
    pub settings: Mutex<serde_json::Value>,
    /// 串行化设置文件的读取、替换和通知，避免旧快照晚于新设置生效。
    pub settings_io: Mutex<()>,
    /// 本次启动时数据目录还没有任何会话或文件记录（用于 F13-01 首次启动自动打开欢迎文档）
    fresh_install: AtomicBool,
    /// Rust → 前端（WebView）的一次性异步请求等待表（MCP 查询阅读上下文、锚点定位、渲染校验用）
    pub pending_rpc: Mutex<HashMap<String, tokio::sync::oneshot::Sender<serde_json::Value>>>,
    state: Mutex<State>,
    saver: Mutex<Option<Sender<()>>>,
    write_lock: Mutex<()>,
}

impl Core {
    pub fn load(paths: Paths) -> Arc<Core> {
        paths.ensure();
        // 在 read_json 可能改名损坏文件之前判断：损坏的 session.json 不算首次安装
        let fresh = !paths.session_file().exists() && !paths.file_state_file().exists();
        let mut st = State::default();
        st.loaded = read_json::<Session>(&paths.session_file()).map(|mut s| {
            s.sanitize();
            s
        });
        let old_root = st.loaded.as_ref().and_then(|s| s.portable_data_dir.as_deref())
            .filter(|root| paths.portable && path_key(root) != path_key(&crate::cli::path_string(&paths.data_dir)))
            .map(std::path::PathBuf::from);
        let relocated = |path: &str| -> Option<String> {
            let old = old_root.as_ref()?;
            for rel in [std::path::PathBuf::from("settings.json"), std::path::Path::new("welcome").join(crate::welcome::DOC_NAME)] {
                if path_key(path) == path_key(&crate::cli::path_string(&old.join(&rel))) {
                    return Some(crate::cli::path_string(&paths.data_dir.join(rel)));
                }
            }
            None
        };
        if old_root.is_some() {
            let remap_tab = |tab: &mut TabState| {
                if let Some(new) = tab.path.as_deref().and_then(&relocated) { tab.path = Some(new); }
            };
            if let Some(s) = &mut st.loaded {
                for w in &mut s.windows { w.tabs.iter_mut().for_each(&remap_tab); }
                for record in &mut s.closed {
                    match record {
                        Closed::Tab { tab, .. } => remap_tab(tab),
                        Closed::Window { window } => window.tabs.iter_mut().for_each(&remap_tab),
                    }
                }
            }
            for b in crate::backup::list(&paths.backup_dir()) {
                if let Some(new) = relocated(&b.path) {
                    if let Err(e) = crate::backup::relocate(&paths.backup_dir(), &b.id, &new) {
                        crate::log_err!("更新便携草稿路径失败（{}）：{e}", b.path);
                    }
                }
            }
        }
        if let Some(s) = &st.loaded {
            st.closed = s.closed.clone();
        }
        if let Some(f) = read_json::<FileStateFile>(&paths.file_state_file()) {
            for entry in f.modified {
                let path = relocated(&entry.path).unwrap_or(entry.path);
                if !path.is_empty() { st.note_modified(&path, entry.at); }
            }
            st.recent_dirty = false;
            for mut fs in f.files {
                if fs.path.is_empty() {
                    continue;
                }
                if !MODES.contains(&fs.mode.as_str()) {
                    fs.mode = "read".into();
                }
                if let Some(new) = relocated(&fs.path) { fs.path = new; }
                st.files.insert(path_key(&fs.path), fs);
            }
        }
        let settings = crate::settings::load_strict(&paths.settings_file())
            .map(|(value, _)| value).unwrap_or_else(|_| crate::settings::defaults());
        Arc::new(Core {
            paths,
            settings: Mutex::new(settings),
            settings_io: Mutex::new(()),
            fresh_install: AtomicBool::new(fresh),
            pending_rpc: Mutex::new(HashMap::new()),
            state: Mutex::new(st),
            saver: Mutex::new(None),
            write_lock: Mutex::new(()),
        })
    }

    pub fn take_fresh_install(&self) -> bool {
        self.fresh_install.swap(false, Ordering::AcqRel)
    }

    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 启动后台写盘线程
    pub fn start_saver(self: &Arc<Core>, recent_changed: impl Fn() + Send + 'static) {
        let (tx, rx) = channel::<()>();
        *self.saver.lock().unwrap() = Some(tx);
        let me = Arc::clone(self);
        std::thread::Builder::new()
            .name("postil-saver".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    coalesce(&rx, SAVE_IDLE, SAVE_MAX);
                    if std::mem::take(&mut me.lock().recent_dirty) { recent_changed(); }
                    me.save_now();
                }
            })
            .ok();
    }

    pub fn touch(&self) {
        if let Some(tx) = self.saver.lock().unwrap().as_ref() {
            let _ = tx.send(());
        }
    }

    pub fn save_now(&self) {
        let _g = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (session, files) = {
            let st = self.lock();
            let mut session = st.session();
            if self.paths.portable {
                session.portable_data_dir = Some(crate::cli::path_string(&self.paths.data_dir));
            }
            (session, st.file_state_file())
        };
        if let Ok(j) = serde_json::to_vec_pretty(&session) {
            if let Err(e) = write_atomic(&self.paths.session_file(), &j) {
                crate::log_err!("保存会话失败：{e}");
            }
        }
        if let Ok(j) = serde_json::to_vec(&files) {
            if let Err(e) = write_atomic(&self.paths.file_state_file(), &j) {
                crate::log_err!("保存文件状态失败：{e}");
            }
        }
    }
}

/// 收到第一个变化后继续合并：空闲满 idle，或距第一个变化满 max，就返回去写盘
fn coalesce(rx: &Receiver<()>, idle: Duration, max: Duration) {
    let start = Instant::now();
    loop {
        let left = max.saturating_sub(start.elapsed());
        if left.is_zero() || rx.recv_timeout(idle.min(left)).is_err() {
            return;
        }
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Option<T> {
    let bytes = fs::read(path).ok()?;
    match serde_json::from_slice::<T>(&bytes) {
        Ok(v) => Some(v),
        Err(e) => {
            // 损坏的文件改名留底，不覆盖，方便排查
            crate::log_err!("{} 无法解析：{e}", path.display());
            let mut bad = path.as_os_str().to_owned();
            bad.push(format!(".bad-{}", now_ms()));
            let _ = fs::rename(path, std::path::PathBuf::from(bad));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(p: &str, line: f64) -> TabState {
        TabState { path: Some(p.into()), mode: "read".into(), line, zoom: 1.0, ..Default::default() }
    }

    #[test]
    fn session_order_follows_focus() {
        let mut st = State::default();
        for l in ["w1", "w2", "w3"] {
            st.windows.push(Win { label: l.into(), tabs: vec![tab(&format!("{l}.md"), 0.0)], ..Default::default() });
            st.touch_focus(l);
        }
        st.touch_focus("w1");
        let s = st.session();
        let last = s.windows.last().unwrap();
        assert_eq!(last.tabs[0].path.as_deref(), Some("w1.md"));
    }

    #[test]
    fn remember_and_evict() {
        let mut st = State::default();
        let tabs: Vec<TabState> = (0..FILE_STATE_MAX + 60)
            .map(|i| { let mut t = tab(&format!("f{i}.md"), i as f64); t.seen = Some(i as u64); t })
            .collect();
        st.remember_tabs(&[], &tabs);
        assert!(st.files.len() <= FILE_STATE_MAX + 50);
        // 最新的保留
        let last = format!("f{}.md", FILE_STATE_MAX + 59);
        assert!(st.file_state(&last).is_some());
        assert_eq!(st.file_state(&last).unwrap().line, (FILE_STATE_MAX + 59) as f64);
    }

    #[test]
    fn modification_history_is_bounded_separately_from_reading_state() {
        let mut st = State::default();
        let mut opened = tab("doc.md", 18.0);
        opened.seen = Some(10);
        st.remember_tabs(&[], &[opened]);
        for i in 1..=FILE_STATE_MAX + 60 {
            st.note_modified(&format!("ai-{i}.md"), i as u64);
        }
        st.note_modified("doc.md", 1000);
        st.note_modified("doc.md", 900);
        let saved = st.file_state_file();
        assert_eq!(saved.modified.len(), FILE_STATE_MAX);
        assert_eq!((&*saved.modified[0].path, saved.modified[0].at), ("doc.md", 1000));
        assert_eq!(saved.files.len(), 1);
        assert_eq!((saved.files[0].at, saved.files[0].line), (10, 18.0));
    }

    #[test]
    fn background_tab_does_not_overwrite_newer_state() {
        let mut st = State::default();
        let a = TabState { id: "a1".into(), ..tab("C:/docs/x.md", 5.0) };
        let b = TabState { id: "b1".into(), ..tab("C:/docs/x.md", 5.0) };
        st.remember_tabs(&[], &[a.clone()]);
        // 窗口 B 切到源码、滚到第 9 行
        let b2 = TabState { mode: "source".into(), line: 9.0, ..b.clone() };
        st.remember_tabs(&[b.clone()], &[b2]);
        // 窗口 A 因为新建空白标签再次上报，x.md 这个后台标签没有变化
        st.remember_tabs(&[a.clone()], &[a.clone(), TabState { id: "a2".into(), ..Default::default() }]);
        let f = st.file_state("C:/docs/x.md").unwrap();
        assert_eq!((f.mode.as_str(), f.line), ("source", 9.0));
        // A 里真正改了缩放：只写回缩放
        st.remember_tabs(&[a.clone()], &[TabState { zoom: 1.5, ..a.clone() }]);
        let f = st.file_state("C:/docs/x.md").unwrap();
        assert_eq!((f.mode.as_str(), f.line, f.zoom), ("source", 9.0, 1.5));
    }

    #[test]
    fn coalesce_caps_wait_under_continuous_changes() {
        let (tx, rx) = channel();
        let h = std::thread::spawn(move || {
            for _ in 0..40 {
                let _ = tx.send(());
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        rx.recv().unwrap();
        let t0 = Instant::now();
        coalesce(&rx, Duration::from_millis(400), Duration::from_millis(1000));
        let e = t0.elapsed();
        assert!(e >= Duration::from_millis(900) && e < Duration::from_millis(1400), "{e:?}");
        h.join().unwrap();
        // 只有一个变化：空闲 400ms 就返回
        let (tx, rx) = channel();
        tx.send(()).unwrap();
        rx.recv().unwrap();
        let t0 = Instant::now();
        coalesce(&rx, Duration::from_millis(400), Duration::from_millis(1000));
        let e = t0.elapsed();
        assert!(e >= Duration::from_millis(380) && e < Duration::from_millis(800), "{e:?}");
        drop(tx);
    }

    #[test]
    fn find_open_prefers_recent_window() {
        let mut st = State::default();
        st.windows.push(Win { label: "w1".into(), tabs: vec![tab("C:\\A.md", 0.0)], ..Default::default() });
        st.windows.push(Win { label: "w2".into(), tabs: vec![tab("C:\\a.md", 0.0)], ..Default::default() });
        st.touch_focus("w1");
        st.touch_focus("w2");
        let hit = st.find_open("c:\\a.md").unwrap();
        #[cfg(windows)]
        assert_eq!(hit.0, "w2");
        let _ = hit;
    }

    #[test]
    fn corrupt_session_is_kept_aside() {
        let d = std::env::temp_dir().join(format!("postil-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("session.json"), "{not json").unwrap();
        let core = Core::load(Paths { data_dir: d.clone(), portable: false });
        assert!(core.lock().loaded.is_none());
        assert!(!core.take_fresh_install(), "损坏的 session.json 不算首次安装");
        let names: Vec<String> = fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        assert!(names.iter().any(|n| n.starts_with("session.json.bad-")), "{names:?}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn fresh_install_detected_only_on_empty_data_dir() {
        let d = std::env::temp_dir().join(format!("postil-fresh-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let c1 = Core::load(Paths { data_dir: d.clone(), portable: false });
        assert!(c1.take_fresh_install());
        assert!(!c1.take_fresh_install(), "take 一次后清除");
        // 已有 file-state.json 时不算首次安装
        fs::write(d.join("file-state.json"), r#"{"version":1,"files":[]}"#).unwrap();
        let c2 = Core::load(Paths { data_dir: d.clone(), portable: false });
        assert!(!c2.take_fresh_install());
        let _ = fs::remove_dir_all(&d);
    }
}
