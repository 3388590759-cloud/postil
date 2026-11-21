//! 应用状态与持久化：窗口与标签（会话）、每个文件的状态、最近关闭
//!
//! 写盘策略：状态变化后 400ms 内合并成一次原子写入；退出时同步写一次。
//! 进程被强制结束时，最多丢失最后不到 1 秒的滚动位置。
use crate::model::*;
use crate::paths::Paths;
use crate::util::{now_ms, path_key, write_atomic};
use std::collections::HashMap;
use std::fs;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub const FILE_STATE_MAX: usize = 500;

#[derive(Debug, Default)]
pub struct Win {
    pub label: String,
    pub tabs: Vec<TabState>,
    pub active: Option<usize>,
    pub workspace: Option<String>,
    pub bounds: Option<Bounds>,
    pub maximized: bool,
    /// 前端已调用 init_window；之前到达的打开请求直接并入 tabs
    pub ready: bool,
    pub shown: bool,
    pub activate_on_show: bool,
    /// 恢复为最大化：先按普通尺寸定位，第一次显示时再最大化（定位会清掉最大化状态）
    pub maximize_on_show: bool,
    /// 因为标签全部拖到别的窗口而关闭：不进“最近关闭”
    pub merged: bool,
}

impl Win {
    pub fn snap(&self) -> WinSnap {
        WinSnap {
            tabs: self.tabs.iter().map(|t| { let mut t = t.clone(); t.jump = None; t }).collect(),
            active: self.active,
            workspace: self.workspace.clone(),
            bounds: self.bounds,
            maximized: self.maximized,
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

    /// 根据前端上报的标签更新每个文件的状态
    pub fn remember_tabs(&mut self, tabs: &[TabState]) {
        for t in tabs {
            let Some(p) = &t.path else { continue };
            let key = path_key(p);
            let e = self.files.entry(key).or_insert_with(|| FileState {
                path: p.clone(),
                mode: "read".into(),
                line: 0.0,
                zoom: 1.0,
                encoding: None,
                at: 0,
            });
            e.path = p.clone();
            e.mode = t.mode.clone();
            e.line = t.line;
            e.zoom = t.zoom;
            e.encoding = t.encoding.clone();
            if let Some(s) = t.seen {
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
        FileStateFile { version: 1, files: v }
    }
}

pub struct Core {
    pub paths: Paths,
    state: Mutex<State>,
    saver: Mutex<Option<Sender<()>>>,
    write_lock: Mutex<()>,
}

impl Core {
    pub fn load(paths: Paths) -> Arc<Core> {
        paths.ensure();
        let mut st = State::default();
        st.loaded = read_json::<Session>(&paths.session_file()).map(|mut s| {
            s.sanitize();
            s
        });
        if let Some(s) = &st.loaded {
            st.closed = s.closed.clone();
        }
        if let Some(f) = read_json::<FileStateFile>(&paths.file_state_file()) {
            for mut fs in f.files {
                if fs.path.is_empty() {
                    continue;
                }
                if !MODES.contains(&fs.mode.as_str()) {
                    fs.mode = "read".into();
                }
                st.files.insert(path_key(&fs.path), fs);
            }
        }
        Arc::new(Core { paths, state: Mutex::new(st), saver: Mutex::new(None), write_lock: Mutex::new(()) })
    }

    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 启动后台写盘线程
    pub fn start_saver(self: &Arc<Core>) {
        let (tx, rx) = channel::<()>();
        *self.saver.lock().unwrap() = Some(tx);
        let me = Arc::clone(self);
        std::thread::Builder::new()
            .name("postil-saver".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    // 合并 400ms 内的连续变化
                    loop {
                        match rx.recv_timeout(Duration::from_millis(400)) {
                            Ok(()) => continue,
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => break,
                        }
                    }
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
        let (session, files) = {
            let st = self.lock();
            (st.session(), st.file_state_file())
        };
        let _g = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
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
        st.remember_tabs(&tabs);
        assert!(st.files.len() <= FILE_STATE_MAX + 50);
        // 最新的保留
        let last = format!("f{}.md", FILE_STATE_MAX + 59);
        assert!(st.file_state(&last).is_some());
        assert_eq!(st.file_state(&last).unwrap().line, (FILE_STATE_MAX + 59) as f64);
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
        let names: Vec<String> = fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        assert!(names.iter().any(|n| n.starts_with("session.json.bad-")), "{names:?}");
        let _ = fs::remove_dir_all(&d);
    }
}
