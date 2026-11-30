//! 侧栏文件夹树（F9-02）：
//!
//! - **列出一层**：子文件夹和受支持的文件（`docs::is_supported`），带修改时间、创建时间和大小。跳过隐藏项
//!   （`.` 开头、Windows 隐藏或系统属性）和 `node_modules`、`target`、`__pycache__`；悬空的符号链接不列。
//!   文件夹在前，按自然顺序排（“第2章”在“第10章”前面，不分大小写）；一层最多列 2000 项，多出的只给数目。
//! - **监视展开着的文件夹**：每个窗口上报自己树的根和展开着的文件夹。每棵树的根做一次系统递归监视，
//!   回调层只放行展开着的文件夹的直接子项和文件夹自身，300ms 防抖、1500ms 最长等待。
//!   不给每个展开的文件夹各开一个监视：Windows 上文件夹里有打开着的句柄时不能在资源管理器里给它改名，
//!   逐个监视会让用户改不了展开过的子文件夹的上级文件夹。
//! - **网络盘与回退**：网络盘、系统监视不可用或添加失败时，展开着的文件夹逐个轮询目录签名
//!   （名字 + 大小 + 修改时间，间隔同 F6 的轮询）。系统监视着的根被删除或移走时改为轮询，重新出现后恢复系统监视。
//! - 变了的文件夹广播给所有窗口（`postil://tree-changed`），窗口重新列出、标出新增和修改的文件。
//!   与 F6 的文档监视相互独立：这里只关心“文件夹里有哪些文件、改没改”，不读文件内容。
use crate::cli::path_string;
use crate::util::{fnv64, path_key};
use crate::watch::{dir_matches_prefix, is_network_path, WatchOpts};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 文件夹变化的防抖时长
pub const QUIET: Duration = Duration::from_millis(300);
/// 持续写入期间的最长合并等待
const MAX_WAIT: Duration = Duration::from_millis(1500);
/// 一层最多列出的项数
pub const LIST_MAX: usize = 2000;
/// 所有窗口合计最多关注的文件夹数；超出的不监视（窗口回到前台时仍会重新列出）
pub const WATCH_MAX: usize = 256;
/// 核对系统监视着的根还在不在的间隔
const DIR_CHECK: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub link_dir: bool,
    /// 修改时间（毫秒，和 `DocData.mtime` 同一口径）
    pub mtime: u64,
    /// 创建时间（毫秒）；文件系统不提供时等于修改时间
    pub created: u64,
    pub size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
    /// 超过上限、没有列出的项数
    pub more: usize,
}

/// 文件夹树里不列出的名字（隐藏项、依赖和构建产物）
pub fn skip_name(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "target" | "__pycache__")
}

fn ms(t: io::Result<SystemTime>) -> Option<u64> {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64)
}

#[cfg(windows)]
fn hidden(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    meta.file_attributes() & (HIDDEN | SYSTEM) != 0
}

#[cfg(not(windows))]
fn hidden(_meta: &fs::Metadata) -> bool {
    false
}

fn dir_msg(e: &io::Error) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => "文件夹不存在或已被移走".into(),
        io::ErrorKind::PermissionDenied => "没有权限读取这个文件夹".into(),
        _ => e.to_string(),
    }
}

/// 名字的自然顺序：连续的数字按数值比，其余按字符（不分大小写）比；完全相同再按原样比，保证顺序稳定
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let mut n1 = String::new();
                while let Some(c) = x.peek().copied().filter(char::is_ascii_digit) {
                    n1.push(c);
                    x.next();
                }
                let mut n2 = String::new();
                while let Some(d) = y.peek().copied().filter(char::is_ascii_digit) {
                    n2.push(d);
                    y.next();
                }
                let (t1, t2) = (n1.trim_start_matches('0'), n2.trim_start_matches('0'));
                let o = t1.len().cmp(&t2.len()).then_with(|| t1.cmp(t2));
                if o != Ordering::Equal {
                    return o;
                }
            }
            (Some(c), Some(d)) => {
                let o = c.to_lowercase().cmp(d.to_lowercase());
                if o != Ordering::Equal {
                    return o;
                }
                x.next();
                y.next();
            }
        }
    }
    a.cmp(b)
}

/// 列出文件夹的一层（见模块说明）
pub fn list(path: &str) -> Result<Listing, String> {
    list_max(path, LIST_MAX)
}

/// 子目录的枚举时间可能滞后。列表和轮询统一从目标读取目录元数据。
pub(crate) fn entry_meta(e: &fs::DirEntry) -> Option<(fs::Metadata, bool)> {
    let meta = e.metadata().ok()?;
    if hidden(&meta) {
        return None;
    }
    #[cfg(windows)]
    let link = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT（含目录联接）
    };
    #[cfg(not(windows))]
    let link = meta.file_type().is_symlink();
    if link || meta.is_dir() {
        Some((fs::metadata(e.path()).ok()?, link))
    } else {
        Some((meta, false))
    }
}

fn list_max(path: &str, max: usize) -> Result<Listing, String> {
    let rd = fs::read_dir(path).map_err(|e| dir_msg(&e))?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if skip_name(&name) {
            continue;
        }
        let p = e.path();
        let Some((meta, link)) = entry_meta(&e) else { continue };
        let dir = meta.is_dir();
        if !dir && !crate::docs::is_supported(&p) {
            continue;
        }
        let mtime = ms(meta.modified()).unwrap_or(0);
        out.push(Entry {
            name,
            path: path_string(&p),
            dir,
            link_dir: dir && link,
            mtime,
            created: ms(meta.created()).unwrap_or(mtime),
            size: if dir { 0 } else { meta.len() },
        });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| natural_cmp(&a.name, &b.name)));
    let more = out.len().saturating_sub(max);
    out.truncate(max);
    Ok(Listing { path: path.to_string(), entries: out, more })
}

/// 轮询用的目录签名：各项的名字、大小、修改时间；读不了时为 None
fn signature(dir: &Path) -> Option<u64> {
    let rd = fs::read_dir(dir).ok()?;
    let mut items: Vec<(String, u64, u64)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if skip_name(&name) {
                return None;
            }
            let (m, _) = entry_meta(&e)?;
            Some((name, m.len(), ms(m.modified()).unwrap_or(0)))
        })
        .collect();
    items.sort();
    let mut buf = Vec::with_capacity(items.len() * 32);
    for (n, len, t) in items {
        buf.extend_from_slice(n.as_bytes());
        buf.push(0);
        buf.extend_from_slice(&len.to_le_bytes());
        buf.extend_from_slice(&t.to_le_bytes());
    }
    Some(fnv64(&buf))
}

/// dir_key 是不是 root_key 本身或在它下面（都是 path_key 规范过的）
fn under(dir_key: &str, root_key: &str) -> bool {
    let sep = std::path::MAIN_SEPARATOR;
    dir_key == root_key || dir_key.strip_prefix(root_key).is_some_and(|r| r.starts_with(sep) || root_key.ends_with(sep) || root_key.ends_with(':'))
}

enum Msg {
    Dir(String),
    Rescan,
    Wake,
    Limits(HashMap<String, usize>),
}

struct Pending {
    first: Instant,
    last: Instant,
}

impl Pending {
    fn due(&self) -> Instant {
        (self.last + QUIET).min(self.first + MAX_WAIT)
    }
}

/// 一个窗口上报的：树的根，和展开着的文件夹（含根）
#[derive(Default)]
struct Reg {
    root: Option<(String, PathBuf)>,
    dirs: HashMap<String, PathBuf>,
    poll: HashSet<String>,
}

#[derive(Default)]
struct Inner {
    watcher: Option<RecommendedWatcher>,
    wins: HashMap<String, Reg>,
    /// 系统递归监视着的根
    roots: HashMap<String, (PathBuf, Option<crate::watch::DirId>)>,
    limited: HashMap<String, usize>,
    admitted: HashSet<String>,
    /// 系统监视着的根不在了（删除、移走）：重新出现之前不再尝试系统监视
    broken: HashSet<String>,
    /// 轮询的文件夹（不在系统监视着的根下面的）：键 → (路径, 上次的签名)
    polled: HashMap<String, (PathBuf, Sig)>,
}

/// 轮询文件夹的签名。新登记的先记为 Unknown，由监视线程下一轮补算（不通知）：
/// 登记在页面的调用里进行，网络盘上读目录可能很慢，不能在那里算
#[derive(Clone, Copy, PartialEq)]
enum Sig {
    Unknown,
    Known(Option<u64>),
}

/// 监视各窗口文件夹树展开着的文件夹（见模块说明）
pub struct TreeWatch {
    inner: Mutex<Inner>,
    /// 回调层放行的文件夹键（展开着、位于系统监视着的根下面的）
    keys: Arc<RwLock<HashSet<String>>>,
    tx: mpsc::Sender<Msg>,
    opts: WatchOpts,
}

impl TreeWatch {
    /// 启动监视线程；emit 收到变了的文件夹路径（已去重）
    pub fn start(emit: impl Fn(Vec<String>, HashMap<String, usize>) + Send + 'static) -> Arc<TreeWatch> {
        Self::start_with(WatchOpts::from_env(), emit)
    }

    pub fn start_with(opts: WatchOpts, emit: impl Fn(Vec<String>, HashMap<String, usize>) + Send + 'static) -> Arc<TreeWatch> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let keys: Arc<RwLock<HashSet<String>>> = Arc::default();
        let watcher = if opts.disable_native {
            None
        } else {
            let tx_cb = tx.clone();
            let keys_cb = Arc::clone(&keys);
            match notify::recommended_watcher(move |res: notify::Result<Event>| match res {
                Ok(ev) => {
                    if ev.need_rescan() {
                        let _ = tx_cb.send(Msg::Rescan);
                    }
                    if matches!(ev.kind, EventKind::Access(_)) {
                        return;
                    }
                    let Ok(keys) = keys_cb.read() else { return };
                    for p in &ev.paths {
                        // 展开着的文件夹里的项有变化（新建、删除、改名、写入），或者它自己被删除、改名
                        let parent = p.parent().map(|d| path_key(&d.to_string_lossy()));
                        for k in parent.into_iter().chain(Some(path_key(&p.to_string_lossy()))) {
                            if keys.contains(&k) {
                                let _ = tx_cb.send(Msg::Dir(k));
                            }
                        }
                    }
                }
                Err(e) => crate::log_err!("文件夹树监视出错：{e}"),
            }) {
                Ok(w) => Some(w),
                Err(e) => {
                    crate::log_err!("无法启动文件夹树的系统监视：{e}（改用轮询）");
                    None
                }
            }
        };
        let poll_interval = opts.poll_interval;
        let w = Arc::new(TreeWatch { inner: Mutex::new(Inner { watcher, ..Default::default() }), keys, tx, opts });
        let weak = Arc::downgrade(&w);
        std::thread::Builder::new()
            .name("postil-tree".into())
            .spawn(move || {
                let mut pending: HashMap<String, Pending> = HashMap::new();
                let mut next_poll: Option<Instant> = None;
                let mut next_check: Option<Instant> = None;
                loop {
                    let Some(w) = weak.upgrade() else { return };
                    let now = Instant::now();
                    let (has_poll, has_native) = {
                        let g = w.lock();
                        (!g.polled.is_empty() || !g.broken.is_empty(), !g.roots.is_empty())
                    };
                    if has_poll {
                        next_poll.get_or_insert(now + poll_interval);
                    } else {
                        next_poll = None;
                    }
                    if has_native {
                        next_check.get_or_insert(now + DIR_CHECK);
                    } else {
                        next_check = None;
                    }
                    let due = pending.values().map(Pending::due).min();
                    let wake = [due, next_poll, next_check].into_iter().flatten().min();
                    drop(w);

                    let msg = match wake {
                        None => match rx.recv() {
                            Ok(m) => Some(m),
                            Err(_) => return,
                        },
                        Some(dl) => {
                            let now = Instant::now();
                            if now >= dl {
                                None
                            } else {
                                match rx.recv_timeout(dl - now) {
                                    Ok(m) => Some(m),
                                    Err(RecvTimeoutError::Timeout) => None,
                                    Err(RecvTimeoutError::Disconnected) => return,
                                }
                            }
                        }
                    };

                    let Some(w) = weak.upgrade() else { return };
                    let now = Instant::now();
                    let mut push = |k: String| {
                        pending.entry(k).and_modify(|p| p.last = now).or_insert(Pending { first: now, last: now });
                    };
                    let mut limits = HashMap::new();
                    match msg {
                        Some(Msg::Dir(k)) => push(k),
                        Some(Msg::Rescan) => {
                            let all: Vec<String> = w.keys.read().map(|k| k.iter().cloned().collect()).unwrap_or_default();
                            for k in all {
                                push(k);
                            }
                        }
                        // 有新登记的轮询文件夹：马上补算签名作为起点
                        Some(Msg::Wake) => w.prime(),
                        Some(Msg::Limits(counts)) => limits = counts,
                        None => {}
                    }

                    let now = Instant::now();
                    let mut out: Vec<String> = Vec::new();
                    let due: Vec<String> = pending.iter().filter(|(_, p)| p.due() <= now).map(|(k, _)| k.clone()).collect();
                    if !due.is_empty() {
                        let g = w.lock();
                        for k in due {
                            pending.remove(&k);
                            if let Some(p) = g.wins.values().find_map(|r| r.dirs.get(&k)) {
                                out.push(path_string(p));
                            }
                        }
                    }
                    if next_check.is_some_and(|t| t <= now) {
                        out.extend(w.check_roots());
                        next_check = None;
                    }
                    if next_poll.is_some_and(|t| t <= now) {
                        out.extend(w.poll_once());
                        next_poll = None;
                    }
                    let mut seen = HashSet::new();
                    out.retain(|p| seen.insert(path_key(p)));
                    if !out.is_empty() || !limits.is_empty() {
                        emit(out, limits);
                    }
                }
            })
            .ok();
        w
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn prefer_poll(&self, dir: &Path) -> bool {
        self.opts.force_poll || self.opts.poll_dir.as_deref().is_some_and(|p| dir_matches_prefix(dir, p)) || is_network_path(dir)
    }

    /// 窗口上报自己的树：根，和展开着的文件夹（含根）。root 为 None 且 dirs 为空表示不再需要
    pub fn set(&self, label: &str, root: Option<String>, dirs: Vec<String>, poll: Vec<String>) {
        let norm = |d: String| {
            let d = d.trim().to_string();
            (!d.is_empty()).then(|| (path_key(&d), PathBuf::from(d)))
        };
        let root = root.and_then(norm);
        let mut reg = Reg { dirs: dirs.into_iter().filter_map(norm).collect(), poll: poll.iter().map(|p| path_key(p)).collect(), ..Default::default() };
        if let Some((k, p)) = &root {
            reg.dirs.entry(k.clone()).or_insert_with(|| p.clone());
        }
        reg.root = root;
        let mut g = self.lock();
        if reg.dirs.is_empty() {
            g.wins.remove(label);
        } else {
            g.wins.insert(label.to_string(), reg);
        }
        self.apply(&mut g);
    }

    /// 只保留这些窗口的上报（窗口关闭后调用）
    pub fn retain(&self, labels: &[String]) {
        let mut g = self.lock();
        let before = g.wins.len();
        g.wins.retain(|l, _| labels.iter().any(|x| x == l));
        if g.wins.len() != before {
            self.apply(&mut g);
        }
    }

    fn apply(&self, g: &mut Inner) {
        let want_roots: HashMap<String, PathBuf> = g.wins.values().filter_map(|r| r.root.clone()).collect();
        let mut dirs: HashMap<String, PathBuf> = HashMap::new();
        let mut labels: Vec<String> = g.wins.keys().cloned().collect();
        labels.sort();
        // 先给每个不同的根留名额，再稳定地分给展开目录。
        for label in &labels {
            if let Some((k, p)) = &g.wins[label].root {
                if dirs.len() < WATCH_MAX {
                    dirs.insert(k.clone(), p.clone());
                }
            }
        }
        for label in &labels {
            let mut entries: Vec<_> = g.wins[label].dirs.iter().collect();
            entries.sort_by_key(|(k, _)| *k);
            for (k, p) in entries {
                if dirs.len() >= WATCH_MAX { break; }
                dirs.entry(k.clone()).or_insert_with(|| p.clone());
            }
        }
        let limited: HashMap<_, _> = labels.iter().map(|l| {
            (l.clone(), g.wins[l].dirs.keys().filter(|k| !dirs.contains_key(*k)).count())
        }).collect();
        let changes: HashMap<_, _> = limited.iter().filter(|(l, n)| g.limited.get(*l) != Some(*n))
            .map(|(l, n)| (l.clone(), *n)).collect();
        if !changes.is_empty() { let _ = self.tx.send(Msg::Limits(changes)); }
        if g.limited.values().any(|n| *n > 0) {
            for k in dirs.keys().filter(|k| !g.admitted.contains(*k)) {
                let _ = self.tx.send(Msg::Dir(k.clone()));
            }
        }
        g.admitted = dirs.keys().cloned().collect();
        g.limited = limited;
        let want_roots: HashMap<_, _> = want_roots.into_iter().filter(|(k, _)| dirs.contains_key(k)).collect();
        // 根：不再需要的注销；新的尝试系统递归监视（网络盘、坏掉的、不存在的不试）
        let gone: Vec<(String, PathBuf)> = g.roots.iter().filter(|(k, _)| !want_roots.contains_key(*k)).map(|(k, (p, _))| (k.clone(), p.clone())).collect();
        for (k, p) in gone {
            if let Some(w) = g.watcher.as_mut() {
                let _ = w.unwatch(&p);
            }
            g.roots.remove(&k);
        }
        g.broken.retain(|k| want_roots.contains_key(k));
        for (k, p) in want_roots {
            if g.roots.contains_key(&k) || g.broken.contains(&k) || self.prefer_poll(&p) || !p.is_dir() {
                continue;
            }
            if g.watcher.as_mut().is_some_and(|w| w.watch(&p, RecursiveMode::Recursive).is_ok()) {
                let id = crate::watch::dir_id(&p);
                g.roots.insert(k, (p, id));
            }
        }
        // 展开着的文件夹：在系统监视着的根下面的由回调放行，其余的轮询（保留上次的签名）
        let mut keys = HashSet::new();
        let mut polled = HashMap::new();
        for (k, p) in dirs {
            if !g.wins.values().any(|w| w.poll.contains(&k)) && g.roots.keys().any(|r| under(&k, r)) {
                keys.insert(k);
            } else {
                let sig = g.polled.remove(&k).map(|(_, s)| s).unwrap_or(Sig::Unknown);
                polled.insert(k, (p, sig));
            }
        }
        g.polled = polled;
        if let Ok(mut k) = self.keys.write() {
            *k = keys;
        }
        let _ = self.tx.send(Msg::Wake);
    }

    /// 系统监视着的根不在了（删除、移走）：注销，它和下面展开着的文件夹改为轮询；返回这些根
    fn check_roots(&self) -> Vec<String> {
        let roots = self.lock().roots.clone();
        let mut changed = Vec::new();
        for (k, (p, prior)) in roots {
            let current = crate::watch::dir_id(&p);
            if current == prior && current.is_some() { continue; }
            let missing = current.is_none() && !p.is_dir();
            let mut g = self.lock();
            if g.roots.get(&k) != Some(&(p.clone(), prior)) { continue; }
            if !missing && (prior.is_none() || current.is_none()) {
                if current.is_some() { g.roots.insert(k, (p, current)); }
                continue;
            }
            if let Some(w) = g.watcher.as_mut() { let _ = w.unwatch(&p); }
            g.roots.remove(&k);
            if missing { g.broken.insert(k.clone()); }
            self.apply(&mut g);
            if missing {
                if let Some(x) = g.polled.get_mut(&k) { x.1 = Sig::Known(None); }
            }
            for reg in g.wins.values() {
                changed.extend(reg.dirs.iter().filter(|(dir, _)| under(dir, &k)).map(|(_, path)| path_string(path)));
            }
        }
        changed
    }

    /// 轮询一轮：返回签名变了的文件夹（新登记的只补算签名、不算变化）。坏掉的根重新出现时恢复系统监视
    fn poll_once(&self) -> Vec<String> {
        let list: Vec<(String, PathBuf, Sig)> = self.lock().polled.iter().map(|(k, (p, s))| (k.clone(), p.clone(), *s)).collect();
        let mut out = Vec::new();
        let mut updates = Vec::new();
        for (k, p, prev) in list {
            let cur = Sig::Known(signature(&p));
            if cur != prev {
                if prev != Sig::Unknown {
                    out.push(path_string(&p));
                }
                updates.push((k, cur));
            }
        }
        let mut g = self.lock();
        for (k, s) in updates {
            if let Some(x) = g.polled.get_mut(&k) {
                x.1 = s;
            }
        }
        let back: Vec<String> = g
            .broken
            .iter()
            .filter(|k| g.wins.values().any(|r| r.root.as_ref().is_some_and(|(rk, p)| rk == *k && p.is_dir())))
            .cloned()
            .collect();
        if !back.is_empty() {
            for k in back {
                g.broken.remove(&k);
            }
            self.apply(&mut g);
        }
        out
    }

    /// 给新登记的轮询文件夹补算签名（不算变化）
    fn prime(&self) {
        let todo: Vec<(String, PathBuf)> = self.lock().polled.iter().filter(|(_, (_, s))| *s == Sig::Unknown).map(|(k, (p, _))| (k.clone(), p.clone())).collect();
        if todo.is_empty() {
            return;
        }
        let sigs: Vec<(String, Option<u64>)> = todo.into_iter().map(|(k, p)| (k, signature(&p))).collect();
        let mut g = self.lock();
        for (k, s) in sigs {
            if let Some(x) = g.polled.get_mut(&k).filter(|x| x.1 == Sig::Unknown) {
                x.1 = Sig::Known(s);
            }
        }
    }

    /// 测试与诊断：(系统监视着的根, 回调放行的文件夹, 轮询的文件夹)
    pub fn counts(&self) -> (usize, usize, usize) {
        let g = self.lock();
        let keys = self.keys.read().map(|k| k.len()).unwrap_or(0);
        (g.roots.len(), keys, g.polled.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-tree-{tag}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    fn recv_dir(rx: &Receiver<Vec<String>>, dir: &Path, within: Duration) -> bool {
        let end = Instant::now() + within;
        let k = path_key(&dir.to_string_lossy());
        while Instant::now() < end {
            if let Ok(v) = rx.recv_timeout(Duration::from_millis(50)) {
                if v.iter().any(|p| path_key(p) == k) {
                    return true;
                }
            }
        }
        false
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["第10章.md", "第2章.md", "b.md", "A.md", "a10.md", "a2.md", "a02.md", "README.md", "第1章.md"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["A.md", "a02.md", "a2.md", "a10.md", "b.md", "README.md", "第1章.md", "第2章.md", "第10章.md"]);
        assert_eq!(natural_cmp("x.md", "x.md"), Ordering::Equal);
        assert_eq!(natural_cmp("x", "x.md"), Ordering::Less);
    }

    #[test]
    fn under_root() {
        let k = |p: &str| path_key(p);
        if cfg!(windows) {
            assert!(under(&k(r"D:\ws\a\b"), &k(r"D:\ws")));
            assert!(under(&k(r"D:\ws"), &k(r"D:\ws\")));
            assert!(!under(&k(r"D:\ws2\a"), &k(r"D:\ws")));
            assert!(under(&k(r"D:\a"), &k(r"D:\")));
        }
    }

    #[test]
    fn lists_supported_files_and_dirs() {
        let d = tmp_dir("list");
        for f in ["b.md", "a.MD", "c.txt", "img.png", ".hidden.md", "第10章.md", "第2章.md", "data.json"] {
            fs::write(d.join(f), "x").unwrap();
        }
        for sub in ["sub", "node_modules", ".git", "target", "Zeta"] {
            fs::create_dir_all(d.join(sub)).unwrap();
        }
        let l = list(&s(&d)).unwrap();
        let names: Vec<&str> = l.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["sub", "Zeta", "a.MD", "b.md", "c.txt", "data.json", "第2章.md", "第10章.md"]);
        assert_eq!(l.more, 0);
        let a = &l.entries[2];
        assert!(!a.dir && a.size == 1 && a.mtime > 0 && a.created > 0, "{a:?}");
        assert!(l.entries[0].dir && l.entries[0].size == 0);
        // 超出上限：只列前面的，给出多出的数目
        let l = list_max(&s(&d), 3).unwrap();
        assert_eq!(l.entries.len(), 3);
        assert_eq!(l.more, 5);
        // 不存在的文件夹
        assert!(list(&s(&d.join("nope"))).unwrap_err().contains("不存在"));
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn skips_hidden_attribute() {
        let d = tmp_dir("hidden");
        let f = d.join("secret.md");
        fs::write(&f, "x").unwrap();
        fs::write(d.join("plain.md"), "x").unwrap();
        let st = std::process::Command::new("attrib").arg("+h").arg(&f).status();
        if st.is_ok_and(|s| s.success()) {
            let l = list(&s(&d)).unwrap();
            assert_eq!(l.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), vec!["plain.md"]);
        }
        let _ = std::process::Command::new("attrib").arg("-h").arg(&f).status();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn notifies_expanded_dirs_only() {
        let root = tmp_dir("watch");
        let sub = root.join("sub");
        let shut = root.join("closed");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&shut).unwrap();
        let (tx, rx) = mpsc::channel();
        let w = TreeWatch::start_with(WatchOpts::default(), move |v, _| {
            let _ = tx.send(v);
        });
        w.set("w1", Some(s(&root)), vec![s(&sub)], vec![]);
        assert_eq!(w.counts(), (1, 2, 0));
        std::thread::sleep(Duration::from_millis(100));
        fs::write(sub.join("new.md"), "# 新").unwrap();
        assert!(recv_dir(&rx, &sub, Duration::from_secs(3)), "展开着的文件夹里新建文件应当通知");
        // 修改内容也通知（修改时间变了）；根自己也通知
        std::thread::sleep(Duration::from_millis(50));
        fs::write(root.join("top.md"), "x").unwrap();
        assert!(recv_dir(&rx, &root, Duration::from_secs(3)), "根里新建文件应当通知");
        // 没展开的子文件夹不通知它自己；它的上级（展开着的根）得到通知，重新列出后能看到它的修改时间变了
        while rx.try_recv().is_ok() {}
        let before = list(&s(&root)).unwrap().entries.into_iter().find(|e| e.name == "closed").unwrap().mtime;
        std::thread::sleep(Duration::from_millis(30));
        fs::write(shut.join("x.md"), "x").unwrap();
        let mut got = Vec::new();
        let end = Instant::now() + Duration::from_secs(3);
        while Instant::now() < end {
            if let Ok(v) = rx.recv_timeout(Duration::from_millis(50)) {
                got.extend(v.into_iter().map(|p| path_key(&p)));
            }
        }
        assert!(!got.contains(&path_key(&s(&shut))), "{got:?}");
        assert!(got.contains(&path_key(&s(&root))), "折叠着的子文件夹里新建文件，根应当得到通知：{got:?}");
        let after = list(&s(&root)).unwrap().entries.into_iter().find(|e| e.name == "closed").unwrap().mtime;
        assert!(after > before, "子文件夹的修改时间应当更新：{before} → {after}");
        // 窗口关了：不再监视
        w.retain(&[]);
        assert_eq!(w.counts(), (0, 0, 0));
        while rx.try_recv().is_ok() {}
        fs::write(sub.join("later.md"), "x").unwrap();
        assert!(!recv_dir(&rx, &sub, Duration::from_millis(800)));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn subfolders_stay_renamable() {
        // 只在根上有句柄：展开着的子文件夹的上级文件夹照样能改名
        let root = tmp_dir("rename");
        let a = root.join("a");
        let deep = a.join("deep");
        fs::create_dir_all(&deep).unwrap();
        let w = TreeWatch::start_with(WatchOpts::default(), |_, _| {});
        w.set("w1", Some(s(&root)), vec![s(&a), s(&deep)], vec![]);
        assert_eq!(w.counts(), (1, 3, 0));
        fs::rename(&a, root.join("b")).expect("展开着的子文件夹应当能改名");
        w.retain(&[]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn poll_fallback_and_reappearing_dir() {
        let d = tmp_dir("poll");
        let opts = WatchOpts { poll_interval: Duration::from_millis(100), force_poll: true, ..Default::default() };
        let (tx, rx) = mpsc::channel();
        let w = TreeWatch::start_with(opts, move |v, _| {
            let _ = tx.send(v);
        });
        let sub = d.join("later");
        // 还不存在的文件夹也可以登记：出现后通知
        w.set("w1", Some(s(&d)), vec![s(&sub)], vec![]);
        assert_eq!(w.counts(), (0, 0, 2));
        // 登记后监视线程马上补算起点签名，这之后的变化才算
        std::thread::sleep(Duration::from_millis(200));
        fs::write(d.join("a.md"), "x").unwrap();
        assert!(recv_dir(&rx, &d, Duration::from_secs(3)), "轮询应当发现新文件");
        fs::create_dir_all(&sub).unwrap();
        assert!(recv_dir(&rx, &sub, Duration::from_secs(3)), "文件夹出现后应当通知");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn replaces_native_root_without_observing_absence() {
        let base = tmp_dir("quick-swap");
        let root = base.join("root");
        fs::create_dir_all(&root).unwrap();
        let (tx, rx) = mpsc::channel();
        let w = TreeWatch::start_with(WatchOpts::default(), move |dirs, _| {
            if !dirs.is_empty() { let _ = tx.send(dirs); }
        });
        w.set("one", Some(s(&root)), vec![], vec![]);
        fs::rename(&root, base.join("old")).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("already.md"), "1").unwrap();
        assert!(w.check_roots().contains(&s(&root)));
        while rx.try_recv().is_ok() {}
        fs::write(root.join("later.md"), "2").unwrap();
        assert!(recv_dir(&rx, &root, Duration::from_secs(3)));
        w.retain(&[]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn poll_notices_creation_in_collapsed_directory() {
        let root = tmp_dir("collapsed");
        let sub = root.join("shut");
        fs::create_dir_all(&sub).unwrap();
        let first = signature(&root);
        std::thread::sleep(Duration::from_millis(30));
        fs::write(sub.join("new.md"), "1").unwrap();
        assert_ne!(signature(&root), first);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn native_root_removed_then_recreated() {
        let base = tmp_dir("gone");
        let d = base.join("ws");
        fs::create_dir_all(&d).unwrap();
        let opts = WatchOpts { poll_interval: Duration::from_millis(100), ..Default::default() };
        let (tx, rx) = mpsc::channel();
        let w = TreeWatch::start_with(opts, move |v, _| {
            let _ = tx.send(v);
        });
        w.set("w1", Some(s(&d)), vec![], vec![]);
        assert_eq!(w.counts(), (1, 1, 0));
        fs::remove_dir_all(&d).unwrap();
        // 核对发现根不在了：通知，改为轮询
        assert!(recv_dir(&rx, &d, Duration::from_secs(5)), "根被删除应当通知");
        let end = Instant::now() + Duration::from_secs(3);
        while w.counts() != (0, 0, 1) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(30));
        }
        assert_eq!(w.counts(), (0, 0, 1));
        while rx.try_recv().is_ok() {}
        // 注销后句柄异步关闭，删除才真正完成：稍等再重建
        let end = Instant::now() + Duration::from_secs(3);
        while fs::create_dir_all(&d).and_then(|_| fs::write(d.join("back.md"), "x")).is_err() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(d.join("back.md").is_file());
        assert!(recv_dir(&rx, &d, Duration::from_secs(3)), "重新出现后应当通知");
        // 恢复系统监视
        let end = Instant::now() + Duration::from_secs(3);
        while w.counts() != (1, 1, 0) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(30));
        }
        assert_eq!(w.counts(), (1, 1, 0));
        let _ = fs::remove_dir_all(&base);
    }
}
