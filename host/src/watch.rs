//! 文件监视：批注文件变了就通知页面刷新批注栏（F4.3）。F6 的文件跟随之后也接在这里。
//!
//! 监视已打开文档所在的文件夹（不递归，只为发现 `.postil` 被创建或删除）和其中的 `.postil` 文件夹（不递归）。
//! 批注文件有变化时，停止变化 150ms 后通知所有窗口（`postil://comments`，带上对应的文档路径）：
//! 原子写入（先写临时文件再改名）、先删后建这类一连串的事件合并成一次通知。
//! 应用自己写的批注文件也会触发通知，页面按批注文件的指纹判断，内容没变就不重画。
use crate::comments;
use crate::util::path_key;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const QUIET: Duration = Duration::from_millis(150);

/// 只有 `.postil` 目录本身或其中的 `*.comments.json` 才可能影响批注监视，其他路径在回调层直接丢弃
fn maybe_comment_path(p: &Path) -> bool {
    p.file_name().is_some_and(|n| n == comments::DIR) || comments::doc_of_sidecar(p).is_some()
}

pub struct Watch {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    watcher: Option<RecommendedWatcher>,
    /// 正在监视的文件夹
    dirs: HashSet<PathBuf>,
    /// 打开着的文档：path_key → 路径
    docs: HashMap<String, String>,
}

impl Watch {
    /// 启动监视线程；emit 收到有批注变化的文档路径（已去重）
    pub fn start(emit: impl Fn(Vec<String>) + Send + 'static) -> Arc<Watch> {
        let (tx, rx) = mpsc::channel::<PathBuf>();
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| match res {
            Ok(ev) => {
                for p in ev.paths {
                    if maybe_comment_path(&p) {
                        let _ = tx.send(p);
                    }
                }
            }
            Err(e) => crate::log_err!("文件监视出错：{e}"),
        });
        let watcher = match watcher {
            Ok(w) => Some(w),
            Err(e) => {
                crate::log_err!("无法启动文件监视：{e}（批注文件被其他程序修改后，要切换标签或窗口才会刷新）");
                None
            }
        };
        let w = Arc::new(Watch { inner: Mutex::new(Inner { watcher, ..Default::default() }) });
        let weak = Arc::downgrade(&w);
        std::thread::Builder::new()
            .name("postil-watch".into())
            .spawn(move || {
                let mut pending: Vec<String> = Vec::new();
                let mut deadline: Option<Instant> = None;
                loop {
                    let p = match deadline {
                        None => match rx.recv() {
                            Ok(p) => p,
                            Err(_) => return,
                        },
                        Some(dl) => {
                            let now = Instant::now();
                            if now >= dl {
                                deadline = None;
                                if !pending.is_empty() {
                                    emit(std::mem::take(&mut pending));
                                }
                                continue;
                            }
                            match rx.recv_timeout(dl - now) {
                                Ok(p) => p,
                                Err(RecvTimeoutError::Timeout) => {
                                    deadline = None;
                                    if !pending.is_empty() {
                                        emit(std::mem::take(&mut pending));
                                    }
                                    continue;
                                }
                                Err(RecvTimeoutError::Disconnected) => return,
                            }
                        }
                    };
                    let Some(w) = weak.upgrade() else { return };
                    let docs = w.changed(std::slice::from_ref(&p));
                    if !docs.is_empty() {
                        for d in docs {
                            if !pending.iter().any(|x| path_key(x) == path_key(&d)) {
                                pending.push(d);
                            }
                        }
                        deadline = Some(Instant::now() + QUIET);
                    }
                }
            })
            .ok();
        w
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 打开着的文档变了（标签增删、另存为）
    pub fn set_docs(&self, paths: impl IntoIterator<Item = String>) {
        {
            let mut g = self.lock();
            g.docs = paths.into_iter().map(|p| (path_key(&p), p)).collect();
        }
        self.resync();
    }

    /// 按打开着的文档重新确定要监视的文件夹（`.postil` 被创建或删除后也要调用）
    pub fn resync(&self) {
        let mut g = self.lock();
        let mut want: HashSet<PathBuf> = HashSet::new();
        for p in g.docs.values() {
            let Some(dir) = Path::new(p).parent().filter(|d| d.is_dir()) else { continue };
            let side = dir.join(comments::DIR);
            want.insert(dir.to_path_buf());
            if side.is_dir() {
                want.insert(side);
            }
        }
        let Inner { watcher, dirs, .. } = &mut *g;
        let Some(watcher) = watcher.as_mut() else { return };
        for d in dirs.iter().filter(|d| !want.contains(*d)) {
            let _ = watcher.unwatch(d);
        }
        dirs.retain(|d| want.contains(d));
        for d in want {
            if dirs.contains(&d) {
                continue;
            }
            match watcher.watch(&d, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    dirs.insert(d);
                }
                Err(e) => crate::log_err!("无法监视 {}：{e}", d.display()),
            }
        }
    }

    /// 一批变化的路径 → 批注有变化的已打开文档
    fn changed(&self, batch: &[PathBuf]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut resync = false;
        {
            let g = self.lock();
            let mut add = |p: &str| {
                if !out.iter().any(|x| path_key(x) == path_key(p)) {
                    out.push(p.to_string());
                }
            };
            for p in batch {
                if p.file_name().is_some_and(|n| n == comments::DIR) {
                    // `.postil` 被创建或删除：重新监视；这个文件夹里打开着的文档都重新读一次批注
                    // （刚创建时，里面的批注文件可能在开始监视之前就写好了）
                    resync = true;
                    let key = |x: &Path| path_key(&x.to_string_lossy());
                    let dir = p.parent().map(key).unwrap_or_default();
                    for doc in g.docs.values() {
                        if Path::new(doc).parent().map(key).as_deref() == Some(dir.as_str()) {
                            add(doc);
                        }
                    }
                    continue;
                }
                if let Some(doc) = comments::doc_of_sidecar(p) {
                    if let Some(d) = g.docs.get(&path_key(&doc.to_string_lossy())) {
                        add(d);
                    }
                }
            }
        }
        if resync {
            self.resync();
        }
        out
    }

    /// 测试与诊断：正在监视的文件夹数
    pub fn watched(&self) -> usize {
        self.lock().dirs.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn notifies_comment_changes() {
        let d = std::env::temp_dir().join(format!("postil-watch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let doc = d.join("报告.md");
        fs::write(&doc, "x").unwrap();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start(move |paths| {
            let _ = tx.send(paths);
        });
        w.set_docs([doc.to_string_lossy().to_string()]);
        assert_eq!(w.watched(), 1, "还没有 .postil 时只监视文档所在的文件夹");
        // 别的程序建了 .postil 并写入批注文件
        let side = d.join(comments::DIR);
        fs::create_dir_all(&side).unwrap();
        fs::write(side.join("报告.md.comments.json"), "{}").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).expect("应收到通知");
        assert_eq!(got, vec![doc.to_string_lossy().to_string()]);
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}
        assert_eq!(w.watched(), 2, "发现 .postil 后也监视它");
        // 原子写入（临时文件 + 改名）：合并成一次通知
        crate::util::write_atomic(&side.join("报告.md.comments.json"), b"{\"comments\":[]}").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).expect("应收到通知");
        assert_eq!(got.len(), 1);
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "只通知一次");
        // 没打开的文档的批注、其他文件：不通知
        fs::write(side.join("别的.md.comments.json"), "{}").unwrap();
        fs::write(d.join("别的.md"), "y").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err());
        w.set_docs(Vec::<String>::new());
        assert_eq!(w.watched(), 0);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn notifies_despite_continuous_dir_noise() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let d = std::env::temp_dir().join(format!("postil-watch-noise-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let side = d.join(comments::DIR);
        fs::create_dir_all(&side).unwrap();
        let doc = d.join("报告.md");
        fs::write(&doc, "x").unwrap();
        fs::write(side.join("报告.md.comments.json"), "{\"version\":1,\"comments\":[]}").unwrap();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start(move |paths| {
            let _ = tx.send(paths);
        });
        w.set_docs([doc.to_string_lossy().to_string()]);
        std::thread::sleep(Duration::from_millis(200));
        while rx.try_recv().is_ok() {}
        // 持续在同目录生成小文件、并在 .postil 里写未打开文档的批注
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = Arc::clone(&stop);
        let d2 = d.clone();
        let side2 = side.clone();
        let noise = std::thread::spawn(move || {
            let mut n = 0u32;
            while !stop2.load(Ordering::Relaxed) {
                let p = d2.join(format!("noise-{}.tmp", n % 8));
                let _ = fs::write(&p, format!("{n}"));
                let _ = fs::write(side2.join("未打开.md.comments.json"), format!("{{\"n\":{n}}}"));
                n += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        std::thread::sleep(Duration::from_millis(120));
        let t0 = Instant::now();
        crate::util::write_atomic(&side.join("报告.md.comments.json"), b"{\"version\":1,\"comments\":[{\"id\":\"c_1\"}]}").unwrap();
        let got = rx.recv_timeout(Duration::from_millis(1200)).expect("目录持续活动期间也应及时收到批注更新");
        assert_eq!(got, vec![doc.to_string_lossy().to_string()]);
        assert!(t0.elapsed() < Duration::from_secs(1), "通知耗时过长：{:?}", t0.elapsed());
        assert!(rx.recv_timeout(Duration::from_millis(350)).is_err(), "原子写应合并为一次通知");
        stop.store(true, Ordering::Relaxed);
        let _ = noise.join();
        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }
}
