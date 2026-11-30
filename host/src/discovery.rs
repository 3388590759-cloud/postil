//! F6 新文件发现。每个不同范围共享一次枚举和系统监视，目录 I/O 全部在后台。
use crate::util::path_key;
use crate::watch::{dir_id, dir_matches_prefix, is_network_path, WatchOpts};
use ignore::WalkBuilder;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct Scope {
    root: PathBuf,
    recursive: bool,
}

impl Scope {
    pub fn window(workspace: Option<&str>, docs: impl Iterator<Item = String>) -> HashSet<Self> {
        let mut roots = HashSet::new();
        let ws = workspace.map(path_key);
        if let Some(root) = workspace {
            roots.insert(Self {
                root: root.into(),
                recursive: true,
            });
        }
        for p in docs {
            if let Some(dir) = Path::new(&p).parent() {
                if !ws.as_ref().is_some_and(|w| dir_matches_prefix(dir, w)) {
                    roots.insert(Self {
                        root: dir.to_owned(),
                        recursive: false,
                    });
                }
            }
        }
        roots
    }
}

type Files = HashMap<String, (SystemTime, u64)>;

fn scan(scope: &Scope, excluded: &Path) -> Files {
    let data_key = path_key(&excluded.to_string_lossy());
    if dir_matches_prefix(&scope.root, &data_key) {
        return Files::new();
    }
    let excluded = excluded.to_owned();
    let mut walk = WalkBuilder::new(&scope.root);
    walk.max_depth((!scope.recursive).then_some(1))
        .follow_links(false)
        .standard_filters(false)
        .git_ignore(true)
        .require_git(false)
        .parents(true)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if [".git", "node_modules", ".postil"]
                .iter()
                .any(|n| name.eq_ignore_ascii_case(n))
                || entry.path() == excluded
            {
                return false;
            }
            #[cfg(windows)]
            if entry.file_type().is_some_and(|f| f.is_dir()) {
                use std::os::windows::fs::MetadataExt;
                if entry
                    .metadata()
                    .is_ok_and(|m| m.file_attributes() & 0x400 != 0)
                {
                    return false;
                }
            }
            true
        });
    walk.build()
        .flatten()
        .filter_map(|entry| {
            let p = entry.path();
            if !entry.file_type()?.is_file() || !crate::docs::is_supported(p) {
                return None;
            }
            let m = entry.metadata().ok()?;
            Some((crate::cli::path_string(p), (m.modified().ok()?, m.len())))
        })
        .collect()
}

type Found = dyn Fn(&Scope, Vec<String>) + Send + Sync;
type Observe = dyn Fn(&str) + Send + Sync;
struct Worker {
    stop: mpsc::Sender<()>,
    labels: Vec<String>,
}
pub struct Discovery {
    workers: Mutex<HashMap<Scope, Worker>>,
    excluded: PathBuf,
    found: Arc<Found>,
    observe: Arc<Observe>,
}

impl Discovery {
    pub fn new(
        excluded: PathBuf,
        found: impl Fn(&Scope, Vec<String>) + Send + Sync + 'static,
        observe: impl Fn(&str) + Send + Sync + 'static,
    ) -> Self {
        Self {
            workers: Mutex::default(),
            excluded,
            found: Arc::new(found),
            observe: Arc::new(observe),
        }
    }
    pub fn labels(&self, scope: &Scope) -> Vec<String> {
        self.workers
            .lock()
            .unwrap()
            .get(scope)
            .map(|w| w.labels.clone())
            .unwrap_or_default()
    }
    pub fn set(&self, scopes: HashMap<Scope, Vec<String>>) {
        let mut workers = self.workers.lock().unwrap();
        workers.retain(|s, w| {
            if scopes.contains_key(s) {
                return true;
            }
            let _ = w.stop.send(());
            false
        });
        for (scope, labels) in scopes {
            if let Some(w) = workers.get_mut(&scope) {
                w.labels = labels;
                continue;
            }
            let (tx, stop) = mpsc::channel();
            workers.insert(scope.clone(), Worker { stop: tx, labels });
            let (excluded, found, observe) = (
                self.excluded.clone(),
                self.found.clone(),
                self.observe.clone(),
            );
            std::thread::spawn(move || monitor(scope, excluded, stop, found, observe));
        }
    }
}

fn monitor(
    scope: Scope,
    excluded: PathBuf,
    stop: mpsc::Receiver<()>,
    found: Arc<Found>,
    observe: Arc<Observe>,
) {
    let opts = WatchOpts::from_env();
    let poll = opts.force_poll
        || opts.disable_native
        || opts
            .poll_dir
            .as_ref()
            .is_some_and(|p| dir_matches_prefix(&scope.root, p))
        || is_network_path(&scope.root);
    let dirty = Arc::new(Mutex::new(HashSet::new()));
    let mut watcher = None;
    let mut identity = None;
    let mut last_check = Instant::now();
    let mut previous: Option<Files> = None;
    loop {
        if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            break;
        }
        let mut refresh = watcher.is_none();
        if !poll && (watcher.is_none() || last_check.elapsed() >= Duration::from_secs(2)) {
            last_check = Instant::now();
            let current = dir_id(&scope.root);
            if current != identity || watcher.is_none() {
                watcher = None;
                identity = current;
                refresh = true;
                let dirty = dirty.clone();
                let cb = move |event: notify::Result<Event>| {
                    let mut keys = dirty.lock().unwrap();
                    match event {
                        Ok(e) if e.need_rescan() => {
                            keys.insert(String::new());
                        }
                        Ok(e) if !matches!(e.kind, EventKind::Access(_)) => {
                            for p in e.paths {
                                if p.components().any(|c| {
                                    matches!(
                                        c.as_os_str().to_str(),
                                        Some(".git" | "node_modules" | ".postil")
                                    )
                                }) {
                                    continue;
                                }
                                if crate::docs::is_supported(&p) {
                                    keys.insert(crate::cli::path_string(&p));
                                } else if p.file_name().is_some_and(|s| s == ".gitignore")
                                    || !matches!(
                                        e.kind,
                                        EventKind::Modify(
                                            notify::event::ModifyKind::Data(_)
                                                | notify::event::ModifyKind::Metadata(_)
                                        )
                                    )
                                {
                                    keys.insert(String::new());
                                }
                            }
                        }
                        Err(_) => {
                            keys.insert(String::new());
                        }
                        _ => {}
                    }
                };
                if let Ok(mut w) = notify::recommended_watcher(cb) {
                    let mode = if scope.recursive {
                        RecursiveMode::Recursive
                    } else {
                        RecursiveMode::NonRecursive
                    };
                    if w.watch(&scope.root, mode).is_ok() {
                        watcher = Some(w);
                    }
                }
            }
        }
        let events = std::mem::take(&mut *dirty.lock().unwrap());
        if (refresh || !events.is_empty()) && scope.root.is_dir() {
            // 已登记路径上的普通写入只复查这些文件；新路径、目录结构及忽略规则变化重新枚举。
            if !refresh
                && previous
                    .as_ref()
                    .is_some_and(|prev| events.iter().all(|p| prev.contains_key(p)))
            {
                let prev = previous.as_mut().unwrap();
                for p in events {
                    if let Ok(meta) = std::fs::metadata(&p) {
                        if let Ok(mtime) = meta.modified() {
                            prev.insert(p.clone(), (mtime, meta.len()));
                            observe(&p);
                        }
                    } else {
                        prev.remove(&p);
                    }
                }
            } else {
                let next = scan(&scope, &excluded);
                if let Some(prev) = &previous {
                    let added: Vec<_> = next
                        .keys()
                        .filter(|p| {
                            !prev.contains_key(*p)
                                && Path::new(p)
                                    .extension()
                                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                        })
                        .cloned()
                        .collect();
                    if !added.is_empty() {
                        found(&scope, added);
                    }
                }
                for (p, stamp) in &next {
                    if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                        return;
                    }
                    if previous.as_ref().and_then(|m| m.get(p)) != Some(stamp) || events.contains(p)
                    {
                        observe(p);
                    }
                }
                previous = Some(next);
            }
        }
        let delay = if watcher.is_some() {
            Duration::from_millis(200)
        } else {
            opts.poll_interval
        };
        if !matches!(
            stop.recv_timeout(delay),
            Err(mpsc::RecvTimeoutError::Timeout)
        ) {
            break;
        }
    }
}
