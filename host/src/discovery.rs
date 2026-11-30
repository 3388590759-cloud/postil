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

type Files = HashMap<String, (SystemTime, u64)>;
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
                    files.insert(crate::cli::path_string(p), (time, m.len()));
                }
            }
        }
    }
    (files, rules)
}

type Found = dyn Fn(&Scope, Vec<String>, Vec<String>) + Send + Sync;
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
        found: impl Fn(&Scope, Vec<String>, Vec<String>) + Send + Sync + 'static,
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
        let mut removed = vec![];
        let mut added = vec![];
        let check_scope = refresh || !events.is_empty();
        if check_scope && scope.root.is_dir() {
            root_missing = false;
            // 已登记路径上的普通写入只复查这些文件；新路径、目录结构及忽略规则变化重新枚举。
            if !refresh
                && previous
                    .as_ref()
                    .is_some_and(|prev| events.iter().all(|p| prev.contains_key(p)))
            {
                let prev = previous.as_mut().unwrap();
                for p in events {
                    match std::fs::metadata(&p) {
                        Ok(m) => {
                            if let Ok(t) = m.modified() { prev.insert(p.clone(), (t, m.len())); }
                            if m.len() <= crate::docs::MAX_BYTES { changed.insert(p); }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                            prev.remove(&p);
                            removed.push(p);
                        }
                        Err(_) => { retry.insert(p); }
                    }
                }
            } else {
                let started = SystemTime::now();
                let (next, next_rules) = scan(&scope, &excluded);
                if let Some(prev) = &previous {
                    let changed_rules: Vec<_> = rules.keys().chain(next_rules.keys())
                        .filter(|dir| rules.get(*dir) != next_rules.get(*dir)).collect();
                    added = next
                        .keys()
                        .filter(|p| {
                            !prev.contains_key(*p)
                                && Path::new(p)
                                    .extension()
                                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                                && (!changed_rules.iter().any(|dir| Path::new(p).starts_with(dir))
                                    || created.iter().any(|entry| Path::new(p).starts_with(entry))
                                    || std::fs::metadata(p).and_then(|m| m.created()).is_ok_and(|t| t >= last_scan))
                        })
                        .cloned()
                        .collect();
                    removed.extend(prev.keys().filter(|p| !next.contains_key(*p)).cloned());
                }
                let check_hash = watcher.is_none() && round % crate::watch::FULL_HASH_EVERY == 0;
                let mut large = vec![];
                for (p, stamp) in &next {
                    if stamp.1 > crate::docs::MAX_BYTES { continue; }
                    if previous.as_ref().and_then(|m| m.get(p)) != Some(stamp) || events.contains(p) {
                        changed.insert(p.clone());
                    } else if check_hash {
                        if stamp.1 <= crate::watch::POLL_HASH_MAX {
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
        } else if check_scope && !root_missing && std::fs::metadata(&scope.root).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            root_missing = true;
            if let Some(prev) = &previous { removed.extend(prev.keys().cloned()); }
        }
        for p in &removed { hashes.remove(p); retry.remove(p); }
        if !added.is_empty() || !removed.is_empty() { found(&scope, added, removed); }
        for p in changed {
            if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) { return; }
            if let Some(hash) = observe(&p) {
                hashes.insert(p.clone(), hash);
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
        hashes.get(path).is_none_or(|old| *old != crate::docs::hash_bytes(&bytes))
    })
}
