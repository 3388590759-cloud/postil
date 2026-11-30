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
    fn covers(&self, file: &Path) -> bool {
        let Some(dir) = file.parent() else { return false };
        let root = path_key(&self.root.to_string_lossy());
        if self.recursive { dir_matches_prefix(dir, &root) } else { path_key(&dir.to_string_lossy()) == root }
    }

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

#[derive(PartialEq)]
struct Entry {
    path: String,
    modified: SystemTime,
    size: u64,
}
// 路径键用于匹配；原始拼写用于读盘和展示。
type Files = HashMap<String, Entry>;
type Rules = HashMap<PathBuf, u64>;

fn scan(scope: &Scope, excluded: &Path) -> (Files, Rules) {
    let data_key = path_key(&excluded.to_string_lossy());
    let mut files = Files::new();
    let mut rules = Rules::new();
    if dir_matches_prefix(&scope.root, &data_key) {
        return (files, rules);
    }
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
                || dir_matches_prefix(entry.path(), &data_key)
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
    let mut read_rule = |dir: &Path| {
        if let Ok(bytes) = std::fs::read(dir.join(".gitignore")) {
            rules.insert(dir.to_owned(), crate::util::fnv64(&bytes));
        }
    };
    for parent in scope.root.ancestors().skip(1) { read_rule(parent); }
    for entry in walk.build().flatten() {
        let p = entry.path();
        if entry.file_type().is_some_and(|ft| ft.is_dir()) {
            read_rule(p);
        } else if entry.file_type().is_some_and(|ft| ft.is_file()) && crate::docs::is_supported(p) {
            if let Ok(m) = entry.metadata() {
                if let Ok(time) = m.modified() {
                    let path = crate::cli::path_string(p);
                    files.insert(path_key(&path), Entry { path, modified: time, size: m.len() });
                }
            }
        }
    }
    (files, rules)
}

#[derive(Default)]
pub struct Changes {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub readable: Vec<String>,
    pub renamed: Vec<String>,
    pub root_online: Option<bool>,
}

impl Changes {
    fn compare(&mut self, old: &Entry, path: &str, size: u64) {
        if old.path != path { self.renamed.push(path.to_owned()); }
        if old.size > crate::docs::MAX_BYTES && size <= crate::docs::MAX_BYTES {
            self.readable.push(path.to_owned());
        } else if old.size <= crate::docs::MAX_BYTES && size > crate::docs::MAX_BYTES {
            self.removed.push(path.to_owned());
        }
    }
}

type Found = dyn Fn(&Scope, Changes) + Send + Sync;
type Observe = dyn Fn(&str) -> Option<String> + Send + Sync;
struct Worker {
    stop: mpsc::Sender<()>,
    labels: Vec<String>,
}
pub struct Discovery {
    workers: Mutex<HashMap<Scope, Worker>>,
    announced: Mutex<HashSet<String>>,
    excluded: PathBuf,
    found: Arc<Found>,
    observe: Arc<Observe>,
}

impl Discovery {
    pub fn new(
        excluded: PathBuf,
        found: impl Fn(&Scope, Changes) + Send + Sync + 'static,
        observe: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            workers: Mutex::default(),
            announced: Mutex::default(),
            excluded,
            found: Arc::new(found),
            observe: Arc::new(observe),
        }
    }
    pub fn claim(&self, scope: &Scope, path: &str) -> Vec<String> {
        let workers = self.workers.lock().unwrap();
        if !workers.contains_key(scope) || !self.announced.lock().unwrap().insert(path_key(path)) {
            return vec![];
        }
        workers.iter().filter(|(s, _)| s.covers(Path::new(path)))
            .flat_map(|(_, w)| w.labels.iter().cloned()).collect()
    }
    pub fn forget(&self, path: &str) -> bool {
        self.announced.lock().unwrap().remove(&path_key(path))
    }
    pub fn set(&self, scopes: HashMap<Scope, Vec<String>>) {
        let mut workers = self.workers.lock().unwrap();
        if workers.keys().any(|s| !scopes.contains_key(s)) {
            self.announced.lock().unwrap().retain(|p| scopes.keys().any(|s| s.covers(Path::new(p))));
        }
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
    let dirty = Arc::new(Mutex::new((HashSet::new(), HashSet::new())));
    let mut watcher = None;
    let mut identity = None;
    let mut last_check = Instant::now();
    let mut previous: Option<Files> = None;
    let mut rules = Rules::new();
    let mut last_scan = SystemTime::now();
    let mut hashes = HashMap::<String, String>::new();
    let mut retry = HashSet::<String>::new();
    let mut retry_at = Instant::now();
    let mut round = 0u64;
    let mut large_index = 0usize;
    let mut root_missing = false;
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
                let data_key = path_key(&excluded.to_string_lossy());
                let cb = move |event: notify::Result<Event>| {
                    let mut batch = dirty.lock().unwrap();
                    let (keys, created) = &mut *batch;
                    match event {
                        Ok(e) if e.need_rescan() => {
                            keys.insert(String::new());
                        }
                        Ok(e) if !matches!(e.kind, EventKind::Access(_)) => {
                            for p in e.paths {
                                if dir_matches_prefix(&p, &data_key) { continue; }
                                if p.components().any(|c| {
                                    matches!(
                                        c.as_os_str().to_str(),
                                        Some(".git" | "node_modules" | ".postil")
                                    )
                                }) {
                                    continue;
                                }
                                if matches!(e.kind, EventKind::Create(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))) {
                                    created.insert(p.clone());
                                    // 改名或目录替换必须重新枚举，取得最终类型和磁盘拼写。
                                    keys.insert(String::new());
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
        let (mut events, created) = std::mem::take(&mut *dirty.lock().unwrap());
        if !retry.is_empty() && Instant::now() >= retry_at {
            events.extend(retry.drain());
            retry_at = Instant::now() + opts.poll_interval;
        }
        let mut changed = HashSet::new();
        let mut changes = Changes::default();
        let check_scope = refresh || !events.is_empty();
        if check_scope && scope.root.is_dir() {
            if root_missing {
                root_missing = false;
                changes.root_online = Some(true);
                refresh = true;
            }
            // 已登记路径上的普通写入只复查这些文件；新路径、目录结构及忽略规则变化重新枚举。
            if !refresh
                && previous
                    .as_ref()
                    .is_some_and(|prev| events.iter().all(|p| prev.get(&path_key(p)).is_some_and(|old| old.path == *p)))
            {
                let prev = previous.as_mut().unwrap();
                for p in events {
                    let key = path_key(&p);
                    match std::fs::metadata(&p) {
                        Ok(m) if m.is_file() => {
                            let old = prev.get_mut(&key).unwrap();
                            changes.compare(old, &p, m.len());
                            if let Ok(t) = m.modified() { old.modified = t; }
                            old.size = m.len();
                            if m.len() <= crate::docs::MAX_BYTES { changed.insert(p); }
                        }
                        Err(e) if e.kind() != std::io::ErrorKind::NotFound => { retry.insert(p); }
                        _ => {
                            prev.remove(&key);
                            changes.removed.push(p);
                        }
                    }
                }
            } else {
                let started = SystemTime::now();
                let (next, next_rules) = scan(&scope, &excluded);
                if let Some(prev) = &previous {
                    let changed_rules: Vec<_> = rules.keys().chain(next_rules.keys())
                        .filter(|dir| rules.get(*dir) != next_rules.get(*dir)).collect();
                    for (key, file) in &next {
                        let p = Path::new(&file.path);
                        if let Some(old) = prev.get(key) {
                            changes.compare(old, &file.path, file.size);
                        } else if file.size <= crate::docs::MAX_BYTES
                            && (!changed_rules.iter().any(|dir| p.starts_with(dir))
                                || created.iter().any(|entry| p.starts_with(entry))
                                || p.metadata().and_then(|m| m.created()).is_ok_and(|t| t >= last_scan)) {
                            changes.added.push(file.path.clone());
                        }
                    }
                    changes.removed.extend(prev.iter().filter(|(k, _)| !next.contains_key(*k)).map(|(_, f)| f.path.clone()));
                }
                let check_hash = watcher.is_none() && round % crate::watch::FULL_HASH_EVERY == 0;
                let mut large = vec![];
                for (key, stamp) in &next {
                    if stamp.size > crate::docs::MAX_BYTES { continue; }
                    let p = &stamp.path;
                    if previous.as_ref().and_then(|m| m.get(key)) != Some(stamp) || events.contains(p) {
                        changed.insert(p.clone());
                    } else if check_hash {
                        if stamp.size <= crate::watch::POLL_HASH_MAX {
                            if content_changed(p, &hashes) { changed.insert(p.clone()); }
                        } else {
                            large.push(p);
                        }
                    }
                }
                // 大文件轮转复核，避免一次轮询读完整个工作区的全部正文。
                if !large.is_empty() {
                    large.sort_unstable();
                    let p = large[large_index % large.len()];
                    large_index = large_index.wrapping_add(1);
                    if content_changed(p, &hashes) { changed.insert(p.clone()); }
                }
                round = round.wrapping_add(1);
                last_scan = started;
                rules = next_rules;
                previous = Some(next);
            }
        } else if check_scope && !root_missing {
            root_missing = true;
            changes.root_online = Some(false);
            if let Some(prev) = &previous { changes.removed.extend(prev.values().map(|f| f.path.clone())); }
        }
        for p in &changes.removed { hashes.remove(&path_key(p)); retry.remove(p); }
        if !changes.added.is_empty() || !changes.removed.is_empty() || !changes.readable.is_empty()
            || !changes.renamed.is_empty() || changes.root_online.is_some() { found(&scope, changes); }
        for p in changed {
            if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) { return; }
            if let Some(hash) = observe(&p) {
                hashes.insert(path_key(&p), hash);
                retry.remove(&p);
            } else { retry.insert(p); }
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

fn content_changed(path: &str, hashes: &HashMap<String, String>) -> bool {
    std::fs::read(path).map_or(true, |bytes| {
        hashes.get(&path_key(path)).is_none_or(|old| *old != crate::docs::hash_bytes(&bytes))
    })
}
