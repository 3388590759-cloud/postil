//! 文件监视（F4.3 批注、F5.1 ② 审阅文件、F6-01 文档自动重载）：
//!
//! - **监视父目录而不是文件句柄**：按文件名过滤，兼容原子写入（先写临时文件再改名 / ReplaceFileW）、
//!   编辑器先删后建；符号链接额外监视链接目标的父目录。
//! - **回调层精确过滤**：只放行已打开文档（及符号链接目标）、其旁路批注、其审阅文件和 `.postil` 目录，
//!   同目录里的临时文件或未打开文档直接在回调层丢弃，不淹没通道、不饿死防抖；忽略 `Access` 事件；
//!   收到内核缓冲区溢出的 `need_rescan` 时对全部已打开文档补查一次。
//! - **按目标独立防抖**：文档变化 200ms 防抖（PRD F6-01），批注/审阅文件 150ms 防抖；连续高频写入
//!   合并成一次通知，同时设 1500ms 最长等待上限，流式持续写入期间也会定期刷新。
//! - **网络盘与回退轮询**：UNC 路径、`DRIVE_REMOTE` 映射盘，以及系统监视启动或添加目录失败（或目录暂不可用）时
//!   自动走轻量元数据轮询（默认 1500ms；小文件每 3 轮另算一次内容哈希，元数据不变的替换也能发现），
//!   并汇报每个文档的监视方式（`native` / `poll` / `off`）供状态栏展示；轮询中恢复系统监视时随通知带出新的监视方式。
//! - **目录被换掉**：系统监视的句柄跟着目录对象走，父目录改名后在原路径重建时收不到事件。
//!   每秒核对一次目录身份（卷序列号 + 文件索引），变了或目录不在了就注销重建，并补查打开着的文档。
use crate::comments;
use crate::review;
use crate::util::{fnv64, path_key};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 文档变化的防抖时长（PRD F6-01）
pub const DOC_QUIET: Duration = Duration::from_millis(200);
/// 批注和审阅文件的防抖时长
const META_QUIET: Duration = Duration::from_millis(150);
/// 连续流式写入期间的最长合并等待，避免一直不刷新
const MAX_WAIT: Duration = Duration::from_millis(1500);
/// 网络盘 / 回退轮询的默认间隔
const DEFAULT_POLL: Duration = Duration::from_millis(1500);
/// 轮询时文件刚刚修改过（2 秒内）且不大，再算一次内容哈希，防同时间戳同长度的覆盖漏检
const RECENT_HASH_WINDOW: Duration = Duration::from_secs(2);
pub(crate) const POLL_HASH_MAX: u64 = 256 * 1024;
/// 轮询时每隔这么多轮为小文件算一次内容哈希：大小和修改时间都没变的替换（同步工具保留了修改时间），最迟这么多轮后发现
pub(crate) const FULL_HASH_EVERY: u64 = 3;
/// 监视线程核对系统监视目录身份的间隔
const DIR_CHECK: Duration = Duration::from_secs(1);

/// 某个已打开文档的监视方式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WatchMode {
    /// 系统父目录监视（Windows ReadDirectoryChangesW 等）
    Native,
    /// 轮询监视（网络盘，或系统监视失败时的回退）
    Poll,
    /// 未监视（无有效父目录）
    Off,
}

/// 一次通知：文档变了、批注文件变了、审阅文件变了（各自按路径去重）；监视方式变了时带上全量映射
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Changed {
    pub docs: Vec<String>,
    pub comments: Vec<String>,
    pub reviews: Vec<String>,
    pub modes: Option<HashMap<String, WatchMode>>,
}

impl Changed {
    fn is_empty(&self) -> bool {
        self.docs.is_empty() && self.comments.is_empty() && self.reviews.is_empty() && self.modes.is_none()
    }

    fn merge(&mut self, o: Changed) {
        if o.modes.is_some() {
            self.modes = o.modes;
        }
        for (to, from) in [(&mut self.docs, o.docs), (&mut self.comments, o.comments), (&mut self.reviews, o.reviews)] {
            for d in from {
                if !to.iter().any(|x| path_key(x) == path_key(&d)) {
                    to.push(d);
                }
            }
        }
    }
}

/// 监视器配置（正常运行时从环境变量读取可选测试开关）
#[derive(Debug, Clone)]
pub struct WatchOpts {
    pub poll_interval: Duration,
    /// 测试用：全部目录改走轮询
    pub force_poll: bool,
    /// 测试用：位于这个目录（含子目录）下的文件按网络盘走轮询
    pub poll_dir: Option<String>,
    /// 测试用：不创建系统 watcher，模拟系统监视不可用时的回退
    pub disable_native: bool,
}

impl Default for WatchOpts {
    fn default() -> Self {
        Self { poll_interval: DEFAULT_POLL, force_poll: false, poll_dir: None, disable_native: false }
    }
}

impl WatchOpts {
    pub fn from_env() -> Self {
        let mut o = Self::default();
        if let Ok(v) = std::env::var("POSTIL_WATCH_POLL_MS") {
            if let Ok(ms) = v.trim().parse::<u64>() {
                o.poll_interval = Duration::from_millis(ms.clamp(50, 60_000));
            }
        }
        if std::env::var("POSTIL_FORCE_POLL").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true")) {
            o.force_poll = true;
        }
        if let Ok(dir) = std::env::var("POSTIL_POLL_DIR") {
            let t = dir.trim();
            if !t.is_empty() {
                o.poll_dir = Some(path_key(t));
            }
        }
        o
    }
}

enum Msg {
    Path(PathBuf),
    Rescan,
    Wake,
}

#[derive(Default)]
struct WatchFilter {
    /// 回调层直接放行的完整路径键（已打开文档、符号链接目标、对应批注、对应审阅文件）
    keys: HashSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PollSnap {
    Missing,
    Present { len: u64, mtime_ns: u128, hash: Option<u64> },
}

/// 目录身份：Windows 为（卷序列号, 文件索引），其他系统为 (dev, ino)。目录改名后在原路径重建时会变
pub(crate) type DirId = (u64, u64);

#[derive(Default)]
struct Inner {
    watcher: Option<RecommendedWatcher>,
    /// 正在用系统 watcher 监视的文件夹：dir_path_key → (PathBuf, 注册时的目录身份)（Windows 上不区分大小写去重）
    dirs: HashMap<String, (PathBuf, Option<DirId>)>,
    /// 正在轮询监视的文件夹（网络盘、系统监视失败或目录暂不可用）：dir_path_key → PathBuf
    poll_dirs: HashMap<String, PathBuf>,
    /// 仅因暂不可用或临时失败而回退到轮询的目录（非网络盘），后续可尝试恢复为系统监视
    retry_native: HashMap<String, PathBuf>,
    /// 打开着的文档：doc_path_key → 原始路径
    docs: HashMap<String, String>,
    /// 仅被嵌入的文件只监听原文件。批注、审阅同步只属于实际打开的标签。
    open_tabs: HashSet<String>,
    /// 符号链接目标的 path_key → 对应的打开文档路径
    alias_to_docs: HashMap<String, Vec<String>>,
    /// 审阅文件的 path_key → 对应的打开文档路径
    review_to_docs: HashMap<String, Vec<String>>,
    /// 批注文件的 path_key → 对应的打开文档路径
    sidecar_to_docs: HashMap<String, Vec<String>>,
    /// 每个已打开文档的监视方式：doc_path_key → WatchMode
    doc_modes: HashMap<String, WatchMode>,
    /// 轮询状态：文件路径键 → 上次快照
    poll_snaps: HashMap<String, PollSnap>,
    /// 已经轮询了多少轮（每 FULL_HASH_EVERY 轮为小文件算一次内容哈希）
    poll_round: u64,
}

struct Pending {
    path: String,
    first: Instant,
    due: Instant,
}

pub struct Watch {
    inner: Mutex<Inner>,
    filter: Arc<RwLock<WatchFilter>>,
    tx: mpsc::Sender<Msg>,
    opts: WatchOpts,
}

/// 判断目录是否位于网络盘（UNC 路径或 Windows 映射网络驱动器 `DRIVE_REMOTE`）
pub fn is_network_path(dir: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        const DRIVE_REMOTE: u32 = 4;

        let s = dir.to_string_lossy().replace('/', "\\");
        if s.starts_with(r"\\?\UNC\") || (s.starts_with(r"\\") && !s.starts_with(r"\\?\")) {
            return true;
        }
        let body = s.strip_prefix(r"\\?\").unwrap_or(&s);
        let b = body.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            let root = format!("{}:\\", b[0] as char);
            let wide: Vec<u16> = std::ffi::OsStr::new(&root).encode_wide().chain(Some(0)).collect();
            return unsafe { GetDriveTypeW(wide.as_ptr()) } == DRIVE_REMOTE;
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        false
    }
}

pub(crate) fn dir_matches_prefix(dir: &Path, prefix_key: &str) -> bool {
    let k = path_key(&dir.to_string_lossy());
    if k == prefix_key {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    k.strip_prefix(prefix_key).is_some_and(|rest| prefix_key.ends_with(sep) || rest.starts_with(sep))
}

fn mtime_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0)
}

fn related_files(path: &Path, opened: bool) -> (Option<PathBuf>, Option<PathBuf>) {
    if opened { (comments::sidecar_path(path), review::review_path(path)) } else { (None, None) }
}

/// 目录身份（见 DirId）；打不开时为 None。只读属性、读写删全共享打开，不妨碍别人改名或删除目录
#[cfg(windows)]
pub(crate) fn dir_id(d: &Path) -> Option<DirId> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    let wide: Vec<u16> = d.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY：wide 以 0 结尾、调用期间有效；句柄在本函数内关闭；info 是普通的 C 结构体，全零是合法的初值
    unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(h, &mut info) != 0;
        CloseHandle(h);
        let dir = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        (ok && dir).then(|| (info.dwVolumeSerialNumber as u64, ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64))
    }
}

#[cfg(not(windows))]
pub(crate) fn dir_id(d: &Path) -> Option<DirId> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata(d).ok().filter(|m| m.is_dir()).map(|m| (m.dev(), m.ino()))
}

/// full_hash：这一轮必算内容哈希（首次快照、每 FULL_HASH_EVERY 轮）；否则只为 2 秒内改过的小文件算
fn snap_file(p: &Path, full_hash: bool) -> PollSnap {
    let meta = match fs::metadata(p) {
        Ok(m) if !m.is_dir() => m,
        _ => return PollSnap::Missing,
    };
    let len = meta.len();
    let mtime_ns = mtime_nanos(&meta);
    let mut hash = None;
    if len <= POLL_HASH_MAX {
        let recent = meta
            .modified()
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok().or_else(|| t.duration_since(SystemTime::now()).ok()))
            .is_some_and(|d| d <= RECENT_HASH_WINDOW);
        if full_hash || recent {
            if let Ok(b) = fs::read(p) {
                hash = Some(fnv64(&b));
            }
        }
    }
    PollSnap::Present { len, mtime_ns, hash }
}

/// 这一轮没算哈希，大小和修改时间也没变：沿用上一份哈希，下一次算哈希时才有可比的对象
fn carry_hash(prev: Option<&PollSnap>, cur: PollSnap) -> PollSnap {
    match (prev, cur) {
        (Some(PollSnap::Present { len: l, mtime_ns: m, hash: Some(h) }), PollSnap::Present { len, mtime_ns, hash: None })
            if *l == len && *m == mtime_ns =>
        {
            PollSnap::Present { len, mtime_ns, hash: Some(*h) }
        }
        (_, c) => c,
    }
}

fn snap_changed(prev: &PollSnap, cur: &PollSnap) -> bool {
    match (prev, cur) {
        (PollSnap::Missing, PollSnap::Missing) => false,
        (PollSnap::Present { len: l1, mtime_ns: m1, hash: h1 }, PollSnap::Present { len: l2, mtime_ns: m2, hash: h2 }) => {
            if l1 != l2 || m1 != m2 {
                return true;
            }
            matches!((h1, h2), (Some(a), Some(b)) if a != b)
        }
        _ => true,
    }
}

fn push_pending(map: &mut HashMap<String, Pending>, path: String, quiet: Duration, now: Instant) {
    let k = path_key(&path);
    match map.get_mut(&k) {
        Some(e) => {
            e.path = path;
            e.due = (now + quiet).min(e.first + MAX_WAIT);
        }
        None => {
            map.insert(k, Pending { path, first: now, due: now + quiet });
        }
    }
}

fn earliest_due(maps: [&HashMap<String, Pending>; 3]) -> Option<Instant> {
    maps.iter().flat_map(|m| m.values().map(|p| p.due)).min()
}

fn drain_due(map: &mut HashMap<String, Pending>, now: Instant) -> Vec<String> {
    let mut out = Vec::new();
    map.retain(|_, p| {
        if p.due <= now {
            out.push(p.path.clone());
            false
        } else {
            true
        }
    });
    out
}

fn add_unique(to: &mut Vec<String>, p: &str) {
    if !to.iter().any(|x| path_key(x) == path_key(p)) {
        to.push(p.to_string());
    }
}

impl Watch {
    /// 启动监视线程；emit 收到文档、批注文件、审阅文件有变化的文档路径（各自已去重）
    pub fn start(emit: impl Fn(Changed) + Send + 'static) -> Arc<Watch> {
        Self::start_with(WatchOpts::from_env(), emit)
    }

    pub fn start_with(opts: WatchOpts, emit: impl Fn(Changed) + Send + 'static) -> Arc<Watch> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let filter = Arc::new(RwLock::new(WatchFilter::default()));
        let watcher = if opts.disable_native {
            None
        } else {
            let tx_cb = tx.clone();
            let filter_cb = Arc::clone(&filter);
            match notify::recommended_watcher(move |res: notify::Result<Event>| match res {
                Ok(ev) => {
                    if ev.need_rescan() {
                        let _ = tx_cb.send(Msg::Rescan);
                    }
                    if matches!(ev.kind, EventKind::Access(_)) {
                        return;
                    }
                    for p in ev.paths {
                        if p.file_name().is_some_and(|n| n == comments::DIR) {
                            let _ = tx_cb.send(Msg::Path(p));
                            continue;
                        }
                        let k = path_key(&p.to_string_lossy());
                        let hit = filter_cb.read().map(|f| f.keys.contains(&k)).unwrap_or(false);
                        if hit {
                            let _ = tx_cb.send(Msg::Path(p));
                        }
                    }
                }
                Err(e) => crate::log_err!("文件监视出错：{e}"),
            }) {
                Ok(w) => Some(w),
                Err(e) => {
                    crate::log_err!("无法启动系统文件监视：{e}（已改用轮询模式监视文件变化）");
                    None
                }
            }
        };
        let poll_interval = opts.poll_interval;
        let w = Arc::new(Watch {
            inner: Mutex::new(Inner { watcher, ..Default::default() }),
            filter,
            tx,
            opts,
        });
        let weak = Arc::downgrade(&w);
        std::thread::Builder::new()
            .name("postil-watch".into())
            .spawn(move || {
                let mut p_docs: HashMap<String, Pending> = HashMap::new();
                let mut p_cmts: HashMap<String, Pending> = HashMap::new();
                let mut p_revs: HashMap<String, Pending> = HashMap::new();
                let mut next_poll: Option<Instant> = None;
                let mut next_check: Option<Instant> = None;
                loop {
                    let Some(w) = weak.upgrade() else { return };
                    let now = Instant::now();
                    if w.has_poll() {
                        if next_poll.is_none() {
                            next_poll = Some(now + poll_interval);
                        }
                    } else {
                        next_poll = None;
                    }
                    // 有系统监视的目录：每秒核对一次它们还是不是注册时的那个目录
                    if w.watched() > 0 {
                        next_check.get_or_insert(now + DIR_CHECK);
                    } else {
                        next_check = None;
                    }
                    let due = earliest_due([&p_docs, &p_cmts, &p_revs]);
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
                    if let Some(m) = msg {
                        let now = Instant::now();
                        match m {
                            Msg::Path(p) => {
                                let ch = w.classify(&p);
                                for d in ch.docs {
                                    push_pending(&mut p_docs, d, DOC_QUIET, now);
                                }
                                for d in ch.comments {
                                    push_pending(&mut p_cmts, d, META_QUIET, now);
                                }
                                for d in ch.reviews {
                                    push_pending(&mut p_revs, d, META_QUIET, now);
                                }
                            }
                            Msg::Rescan => {
                                let ch = w.all_open();
                                for d in ch.docs {
                                    push_pending(&mut p_docs, d, DOC_QUIET, now);
                                }
                                for d in ch.comments {
                                    push_pending(&mut p_cmts, d, META_QUIET, now);
                                }
                                for d in ch.reviews {
                                    push_pending(&mut p_revs, d, META_QUIET, now);
                                }
                            }
                            Msg::Wake => {
                                if w.has_poll() && next_poll.is_none() {
                                    next_poll = Some(now + poll_interval);
                                }
                            }
                        }
                    }

                    let now = Instant::now();
                    let mut out = Changed {
                        docs: drain_due(&mut p_docs, now),
                        comments: drain_due(&mut p_cmts, now),
                        reviews: drain_due(&mut p_revs, now),
                        modes: None,
                    };
                    if next_check.is_some_and(|t| t <= now) {
                        out.merge(w.check_dirs());
                        next_check = None;
                    }
                    if next_poll.is_some_and(|t| t <= now) {
                        out.merge(w.poll_once());
                        next_poll = if w.has_poll() { Some(Instant::now() + poll_interval) } else { None };
                    }
                    if !out.is_empty() {
                        emit(out);
                    }
                }
            })
            .ok();
        w
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn has_poll(&self) -> bool {
        !self.lock().poll_dirs.is_empty()
    }

    fn prefer_poll(&self, dir: &Path) -> bool {
        if self.opts.force_poll {
            return true;
        }
        if let Some(pref) = &self.opts.poll_dir {
            if dir_matches_prefix(dir, pref) {
                return true;
            }
        }
        is_network_path(dir)
    }

    /// 打开着的文档变了（标签增删、另存为）；返回监视方式变化后的全量映射（没变时为 None）
    #[cfg(test)]
    pub fn set_docs(&self, paths: impl IntoIterator<Item = String>) -> Option<HashMap<String, WatchMode>> {
        self.set_files(paths, Vec::new())
    }

    pub fn set_files(&self, paths: impl IntoIterator<Item = String>, embeds: Vec<String>) -> Option<HashMap<String, WatchMode>> {
        {
            let mut g = self.lock();
            g.docs = paths.into_iter().map(|p| (path_key(&p), p)).collect();
            g.open_tabs = g.docs.keys().cloned().collect();
            g.docs.extend(embeds.into_iter().map(|p| (path_key(&p), p)));
        }
        self.resync()
    }

    /// 按打开着的文档重新确定要监视的文件夹（`.postil` 被创建或删除后也要调用）
    pub fn resync(&self) -> Option<HashMap<String, WatchMode>> {
        let mut g = self.lock();
        let prev_modes = g.doc_modes.clone();
        let prev_poll_empty = g.poll_dirs.is_empty();
        let prev_native_empty = g.dirs.is_empty();

        g.alias_to_docs.clear();
        g.review_to_docs.clear();
        g.sidecar_to_docs.clear();

        let mut filter_keys: HashSet<String> = HashSet::new();
        let mut want_native: HashMap<String, PathBuf> = HashMap::new();
        let mut want_poll: HashMap<String, PathBuf> = HashMap::new();
        let mut want_retry: HashMap<String, PathBuf> = HashMap::new();
        // 每个打开文档依赖的父目录键（自身父目录 + 若是符号链接且指向别的目录，含目标父目录）
        let mut doc_dirs: Vec<(String, Vec<String>)> = Vec::with_capacity(g.docs.len());

        let docs_list: Vec<(String, String)> = g.docs.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (dk, doc) in &docs_list {
            filter_keys.insert(dk.clone());
            let opened = g.open_tabs.contains(dk);
            let p = Path::new(doc);
            let mut deps: Vec<String> = Vec::new();
            if let Some(dir) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
                let dp = dir.to_path_buf();
                let dir_key = path_key(&dp.to_string_lossy());
                deps.push(dir_key.clone());
                if self.prefer_poll(&dp) || g.watcher.is_none() {
                    want_poll.entry(dir_key).or_insert(dp);
                } else if dp.is_dir() {
                    want_native.entry(dir_key).or_insert_with(|| dp.clone());
                    let side = dp.join(comments::DIR);
                    if opened && side.is_dir() {
                        want_native.entry(path_key(&side.to_string_lossy())).or_insert(side);
                    }
                } else {
                    want_poll.entry(dir_key.clone()).or_insert_with(|| dp.clone());
                    want_retry.entry(dir_key).or_insert(dp);
                }
            }
            let (sidecar, review) = related_files(p, opened);
            if let Some(side) = sidecar {
                let sk = path_key(&side.to_string_lossy());
                filter_keys.insert(sk.clone());
                add_unique(g.sidecar_to_docs.entry(sk).or_default(), doc);
            }
            if let Some(rev) = review {
                let rk = path_key(&rev.to_string_lossy());
                filter_keys.insert(rk.clone());
                add_unique(g.review_to_docs.entry(rk).or_default(), doc);
            }
            // 符号链接：如果指向另一路径/目录，同时监视目标父目录并把目标路径映射回打开的文档
            if fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()) {
                if let Ok(canon) = fs::canonicalize(p) {
                    let ck = path_key(&canon.to_string_lossy());
                    if ck != *dk {
                        filter_keys.insert(ck.clone());
                        add_unique(g.alias_to_docs.entry(ck).or_default(), doc);
                        if let Some(tdir) = canon.parent().filter(|d| !d.as_os_str().is_empty()) {
                            let tp = tdir.to_path_buf();
                            let tkey = path_key(&tp.to_string_lossy());
                            if !deps.contains(&tkey) {
                                deps.push(tkey.clone());
                            }
                            if self.prefer_poll(&tp) || g.watcher.is_none() {
                                want_poll.entry(tkey).or_insert(tp);
                            } else if tp.is_dir() {
                                want_native.entry(tkey).or_insert(tp);
                            } else {
                                want_poll.entry(tkey.clone()).or_insert_with(|| tp.clone());
                                want_retry.entry(tkey).or_insert(tp);
                            }
                        }
                    }
                }
            }
            doc_dirs.push((dk.clone(), deps));
        }

        if let Ok(mut f) = self.filter.write() {
            f.keys = filter_keys;
        }

        let Inner { watcher, dirs, poll_dirs, retry_native, .. } = &mut *g;
        if let Some(w) = watcher.as_mut() {
            for (k, (d, _)) in dirs.iter() {
                if !want_native.contains_key(k) {
                    let _ = w.unwatch(d);
                }
            }
            dirs.retain(|k, _| want_native.contains_key(k));
            for (k, d) in want_native {
                if dirs.contains_key(&k) {
                    continue;
                }
                match w.watch(&d, RecursiveMode::NonRecursive) {
                    Ok(()) => {
                        let id = dir_id(&d);
                        dirs.insert(k, (d, id));
                    }
                    Err(e) => {
                        crate::log_err!("无法系统监视 {}（改用轮询）：{e}", d.display());
                        want_poll.entry(k.clone()).or_insert_with(|| d.clone());
                        want_retry.entry(k).or_insert(d);
                    }
                }
            }
        } else {
            dirs.clear();
        }
        *poll_dirs = want_poll;
        *retry_native = want_retry;

        // 计算每个文档的监视方式
        let mut new_modes: HashMap<String, WatchMode> = HashMap::with_capacity(doc_dirs.len());
        for (dk, deps) in doc_dirs {
            let mode = if deps.is_empty() {
                WatchMode::Off
            } else if deps.iter().any(|k| g.poll_dirs.contains_key(k)) {
                WatchMode::Poll
            } else if deps.iter().all(|k| g.dirs.contains_key(k)) {
                WatchMode::Native
            } else {
                WatchMode::Off
            };
            new_modes.insert(dk, mode);
        }
        g.doc_modes = new_modes;

        // 维护轮询快照：只保留仍在轮询的文档及其批注/审阅文件，新加入的记下初值（不触发误报）
        let mut keep_snaps: HashSet<String> = HashSet::new();
        let polled_docs: Vec<String> = g
            .docs
            .iter()
            .filter(|(k, _)| g.doc_modes.get(*k) == Some(&WatchMode::Poll))
            .map(|(_, v)| v.clone())
            .collect();
        for doc in polled_docs {
            let p = Path::new(&doc);
            let mut files = vec![p.to_path_buf()];
            let (sidecar, review) = related_files(p, g.open_tabs.contains(&path_key(&doc)));
            files.extend(sidecar);
            files.extend(review);
            for f in files {
                let k = path_key(&f.to_string_lossy());
                keep_snaps.insert(k.clone());
                g.poll_snaps.entry(k).or_insert_with(|| snap_file(&f, true));
            }
        }
        g.poll_snaps.retain(|k, _| keep_snaps.contains(k));

        let poll_started = prev_poll_empty && !g.poll_dirs.is_empty();
        let native_started = prev_native_empty && !g.dirs.is_empty();
        let changed = g.doc_modes != prev_modes;
        let out = if changed { Some(g.doc_modes.clone()) } else { None };
        drop(g);
        // 监视线程可能正停在不带超时的 recv() 上：叫醒它，开始轮询 / 核对目录身份
        if poll_started || native_started {
            let _ = self.tx.send(Msg::Wake);
        }
        out
    }

    /// 单个事件路径 → 命中的文档、批注、审阅文件
    fn classify(&self, p: &Path) -> Changed {
        let mut out = Changed::default();
        let mut need_resync = false;
        {
            let g = self.lock();
            if p.file_name().is_some_and(|n| n == comments::DIR) {
                // `.postil` 被创建或删除：重新监视；这个文件夹里打开着的文档都重新读一次批注
                need_resync = true;
                let key = |x: &Path| path_key(&x.to_string_lossy());
                let dir = p.parent().map(key).unwrap_or_default();
                for doc in g.open_tabs.iter().filter_map(|k| g.docs.get(k)) {
                    if Path::new(doc).parent().map(key).as_deref() == Some(dir.as_str()) {
                        add_unique(&mut out.comments, doc);
                    }
                }
            } else {
                let k = path_key(&p.to_string_lossy());
                if let Some(docs) = g.sidecar_to_docs.get(&k) {
                    for d in docs {
                        add_unique(&mut out.comments, d);
                    }
                }
                if let Some(docs) = g.review_to_docs.get(&k) {
                    for d in docs {
                        add_unique(&mut out.reviews, d);
                    }
                }
                if let Some(d) = g.docs.get(&k) {
                    add_unique(&mut out.docs, d);
                }
                if let Some(docs) = g.alias_to_docs.get(&k) {
                    for d in docs {
                        add_unique(&mut out.docs, d);
                    }
                }
            }
        }
        if need_resync {
            self.resync();
        }
        out
    }

    /// 内核事件队列溢出（need_rescan）：对所有已打开文档做一次补查
    fn all_open(&self) -> Changed {
        let g = self.lock();
        let all: Vec<String> = g.docs.values().cloned().collect();
        let open: Vec<_> = g.open_tabs.iter().filter_map(|k| g.docs.get(k)).cloned().collect();
        Changed { docs: all, comments: open.clone(), reviews: open, modes: None }
    }

    /// 系统监视的目录被换掉（父目录改名后在原路径重建）或已不在：注销旧注册，按现状重新监视
    /// （原路径上有目录就重新注册，没有就转轮询、等它回来），补查打开着的文档
    fn check_dirs(&self) -> Changed {
        let list: Vec<(String, PathBuf, DirId)> = {
            let g = self.lock();
            g.dirs.iter().filter_map(|(k, (d, id))| id.map(|id| (k.clone(), d.clone(), id))).collect()
        };
        // 目录 I/O 在锁外；注册时取不到身份的目录不核对，免得每秒重建一次
        let stale: Vec<(String, PathBuf)> =
            list.into_iter().filter(|(_, d, id)| dir_id(d) != Some(*id)).map(|(k, d, _)| (k, d)).collect();
        if stale.is_empty() {
            return Changed::default();
        }
        {
            let mut g = self.lock();
            let Inner { watcher, dirs, .. } = &mut *g;
            for (k, d) in &stale {
                crate::log_info!("监视的文件夹已被换掉或移走，重新监视：{}", d.display());
                if dirs.remove(k).is_some() {
                    if let Some(w) = watcher.as_mut() {
                        let _ = w.unwatch(d);
                    }
                }
            }
        }
        let modes = self.resync();
        Changed { modes, ..self.all_open() }
    }

    /// 轮询一次所有处于轮询模式的文档（及其批注/审阅文件）；文件 I/O 在锁外执行，避免慢网络盘阻塞 report_window
    fn poll_once(&self) -> Changed {
        let (targets, can_retry, full) = {
            let mut g = self.lock();
            g.poll_round += 1;
            let full = g.poll_round % FULL_HASH_EVERY == 0;
            let t: Vec<_> = g
                .docs
                .iter()
                .filter(|(k, _)| g.doc_modes.get(*k) == Some(&WatchMode::Poll))
                .map(|(k, v)| (v.clone(), g.open_tabs.contains(k)))
                .collect();
            let retry = g.watcher.is_some() && g.retry_native.values().any(|d| d.is_dir());
            (t, retry, full)
        };
        let mut probed: Vec<(String, String, PollSnap, Option<(String, PollSnap)>, Option<(String, PollSnap)>)> = Vec::with_capacity(targets.len());
        for (doc, opened) in &targets {
            let p = Path::new(doc);
            let dk = path_key(doc);
            let ds = snap_file(p, full);
            let (sidecar, review) = related_files(p, *opened);
            let ss = sidecar.map(|s| (path_key(&s.to_string_lossy()), snap_file(&s, full)));
            let rs = review.map(|r| (path_key(&r.to_string_lossy()), snap_file(&r, full)));
            probed.push((doc.clone(), dk, ds, ss, rs));
        }
        let mut out = Changed::default();
        if !probed.is_empty() {
            let mut g = self.lock();
            for (doc, dk, ds, ss, rs) in probed {
                // 只更新当前仍在打开且处于轮询模式的文档（轮询期间标签可能已关闭）
                if g.doc_modes.get(&dk) != Some(&WatchMode::Poll) {
                    continue;
                }
                if g.poll_snaps.get(&dk).is_some_and(|prev| snap_changed(prev, &ds)) {
                    add_unique(&mut out.docs, &doc);
                }
                let ds = carry_hash(g.poll_snaps.get(&dk), ds);
                g.poll_snaps.insert(dk, ds);
                if let Some((sk, cur)) = ss {
                    if g.poll_snaps.get(&sk).is_some_and(|prev| snap_changed(prev, &cur)) {
                        add_unique(&mut out.comments, &doc);
                    }
                    let cur = carry_hash(g.poll_snaps.get(&sk), cur);
                    g.poll_snaps.insert(sk, cur);
                }
                if let Some((rk, cur)) = rs {
                    if g.poll_snaps.get(&rk).is_some_and(|prev| snap_changed(prev, &cur)) {
                        add_unique(&mut out.reviews, &doc);
                    }
                    let cur = carry_hash(g.poll_snaps.get(&rk), cur);
                    g.poll_snaps.insert(rk, cur);
                }
            }
        }
        if can_retry {
            if let Some(m) = self.resync() {
                // 切回系统监视的文档补查一次：目录回来到注册成功之间写入的内容收不到事件
                for (doc, _) in &targets {
                    if m.get(&path_key(doc)) == Some(&WatchMode::Native) {
                        add_unique(&mut out.docs, doc);
                    }
                }
                out.modes = Some(m);
            }
        }
        out
    }

    /// 当前所有已打开文档的监视方式（path_key → WatchMode）
    pub fn watch_modes(&self) -> HashMap<String, WatchMode> {
        self.lock().doc_modes.clone()
    }

    /// 测试与诊断：正在用系统 watcher 监视的文件夹数
    pub fn watched(&self) -> usize {
        self.lock().dirs.len()
    }

    /// 测试与诊断：正在用轮询监视的文件夹数
    pub fn polled(&self) -> usize {
        self.lock().poll_dirs.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postil-watch-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn embed_watches_only_the_file_until_opened_as_a_tab() {
        let d = tmp_dir("embed");
        let doc = d.join("嵌入.md");
        fs::write(&doc, "内容").unwrap();
        let path = doc.to_string_lossy().into_owned();
        let review = review::review_path(&doc).unwrap();
        let w = Watch::start_with(WatchOpts::default(), |_| {});
        w.set_files([], vec![path.clone()]);
        assert_eq!(w.classify(&doc).docs, [path.clone()]);
        assert!(w.classify(&review).reviews.is_empty());
        assert!(w.all_open().comments.is_empty());
        assert!(w.all_open().reviews.is_empty());
        w.set_files([path.clone()], vec![path.clone()]);
        assert_eq!(w.classify(&review).reviews, [path.clone()]);
        w.set_files([], vec![path]);
        assert!(w.classify(&review).reviews.is_empty());
        w.set_files([], vec![]);
        assert!(w.classify(&doc).docs.is_empty());
        drop(w);
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn notifies_comment_changes() {
        let d = tmp_dir("cmt");
        let doc = d.join("报告.md");
        fs::write(&doc, "x").unwrap();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(WatchOpts::default(), move |paths| {
            let _ = tx.send(paths);
        });
        w.set_docs([doc.to_string_lossy().to_string()]);
        assert_eq!(w.watched(), 1, "还没有 .postil 时只监视文档所在的文件夹");
        assert_eq!(w.watch_modes().get(&path_key(&doc.to_string_lossy())), Some(&WatchMode::Native));
        // 别的程序建了 .postil 并写入批注文件
        let side = d.join(comments::DIR);
        fs::create_dir_all(&side).unwrap();
        fs::write(side.join("报告.md.comments.json"), "{}").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).expect("应收到通知");
        assert_eq!(got.comments, vec![doc.to_string_lossy().to_string()]);
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}
        assert_eq!(w.watched(), 2, "发现 .postil 后也监视它");
        // 原子写入（临时文件 + 改名）：合并成一次通知
        crate::util::write_atomic(&side.join("报告.md.comments.json"), b"{\"comments\":[]}").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).expect("应收到通知");
        assert_eq!((got.docs.len(), got.comments.len(), got.reviews.len()), (0, 1, 0));
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "只通知一次");
        // 审阅文件：报告.review.md 变了 → 通知 报告.md；别的 .review.md 不通知
        fs::write(d.join("报告.review.md"), "x").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).expect("应收到审阅文件的通知");
        assert_eq!(got, Changed { docs: vec![], comments: vec![], reviews: vec![doc.to_string_lossy().to_string()], modes: None });
        while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}
        fs::write(d.join("别的.review.md"), "x").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());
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
        let d = tmp_dir("noise");
        let side = d.join(comments::DIR);
        fs::create_dir_all(&side).unwrap();
        let doc = d.join("报告.md");
        fs::write(&doc, "x").unwrap();
        fs::write(side.join("报告.md.comments.json"), "{\"version\":1,\"comments\":[]}").unwrap();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(WatchOpts::default(), move |paths| {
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
        assert_eq!(got.comments, vec![doc.to_string_lossy().to_string()]);
        assert!(t0.elapsed() < Duration::from_secs(1), "通知耗时过长：{:?}", t0.elapsed());
        assert!(rx.recv_timeout(Duration::from_millis(350)).is_err(), "原子写应合并为一次通知");
        // 同理：持续噪音期间原子写已打开文档也能及时通知（≤ 500ms）
        let t1 = Instant::now();
        crate::util::write_atomic(&doc, b"updated").unwrap();
        let got = rx.recv_timeout(Duration::from_millis(1200)).expect("目录持续活动期间也应及时收到文档更新");
        assert_eq!(got.docs, vec![doc.to_string_lossy().to_string()]);
        assert!(t1.elapsed() < Duration::from_secs(1), "文档通知耗时过长：{:?}", t1.elapsed());
        stop.store(true, Ordering::Relaxed);
        let _ = noise.join();
        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn notifies_doc_atomic_delete_recreate_and_rapid_writes() {
        let d = tmp_dir("doc-modes");
        let doc = d.join("方案.md");
        fs::write(&doc, "# v0\n").unwrap();
        let doc_s = doc.to_string_lossy().to_string();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(WatchOpts::default(), move |ch| {
            let _ = tx.send(ch);
        });
        w.set_docs([doc_s.clone()]);
        std::thread::sleep(Duration::from_millis(150));
        while rx.try_recv().is_ok() {}

        // 1. 原子写入（写临时文件再改名替换）：约 200ms 后合并成一次通知
        let t0 = Instant::now();
        crate::util::write_atomic(&doc, b"# v1\n").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(3)).expect("原子写入应收到通知");
        let dt = t0.elapsed();
        assert_eq!(got.docs, vec![doc_s.clone()]);
        assert!(dt >= Duration::from_millis(150) && dt < Duration::from_millis(800), "防抖耗时异常：{dt:?}");
        assert!(rx.recv_timeout(Duration::from_millis(350)).is_err(), "原子写入只应通知一次");

        // 2. 先删后建（短间隔 40ms）：合并成一次通知，读到新内容
        fs::remove_file(&doc).unwrap();
        std::thread::sleep(Duration::from_millis(40));
        fs::write(&doc, "# v2\n").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(3)).expect("先删后建应收到通知");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        assert_eq!(fs::read_to_string(&doc).unwrap(), "# v2\n");
        assert!(rx.recv_timeout(Duration::from_millis(350)).is_err(), "短间隔先删后建应合并成一次");

        // 3. 连续快速写入（15 次，间隔 20ms，总共约 300ms）：合并成一次通知，停笔后拿到最终版
        for i in 0..15 {
            fs::write(&doc, format!("# burst-{i}\n")).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        let got = rx.recv_timeout(Duration::from_secs(3)).expect("连续快速写入应收到通知");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        assert_eq!(fs::read_to_string(&doc).unwrap(), "# burst-14\n");
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "短突发应合并为一次通知");

        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn poll_fallback_detects_changes_and_deletion() {
        let d = tmp_dir("poll");
        let doc = d.join("net.md");
        fs::write(&doc, "# 初始\n").unwrap();
        let doc_s = doc.to_string_lossy().to_string();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(
            WatchOpts { poll_interval: Duration::from_millis(80), force_poll: true, poll_dir: None, disable_native: true },
            move |ch| {
                let _ = tx.send(ch);
            },
        );
        let modes = w.set_docs([doc_s.clone()]).expect("应报告监视方式变化");
        assert_eq!(modes.get(&path_key(&doc_s)), Some(&WatchMode::Poll));
        assert_eq!(w.watched(), 0);
        assert_eq!(w.polled(), 1);
        // 打开时不误报
        assert!(rx.recv_timeout(Duration::from_millis(220)).is_err());
        // 外部修改（即使内容长度相同且间隔极短，recent hash 也能检出）
        fs::write(&doc, "# 改动\n").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(2)).expect("轮询应检测到修改");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        // 删除与重建
        fs::remove_file(&doc).unwrap();
        let got = rx.recv_timeout(Duration::from_secs(2)).expect("轮询应检测到删除");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        fs::write(&doc, "# 回来\n").unwrap();
        let got = rx.recv_timeout(Duration::from_secs(2)).expect("轮询应检测到重建");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        w.set_docs(Vec::<String>::new());
        assert_eq!(w.polled(), 0);
        let _ = fs::remove_dir_all(&d);
    }

    /// 在 within 内等到第一个满足 f 的通知
    fn recv_until(rx: &mpsc::Receiver<Changed>, within: Duration, f: impl Fn(&Changed) -> bool) -> Option<Changed> {
        let end = Instant::now() + within;
        loop {
            let left = end.checked_duration_since(Instant::now())?;
            match rx.recv_timeout(left) {
                Ok(c) if f(&c) => return Some(c),
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    }

    fn wait_mode(w: &Watch, key: &str, mode: WatchMode, within: Duration) -> bool {
        let end = Instant::now() + within;
        while Instant::now() < end {
            if w.watch_modes().get(key) == Some(&mode) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn reregisters_replaced_parent_dir() {
        let d = tmp_dir("replace");
        let sub = d.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let doc = sub.join("doc.md");
        fs::write(&doc, "# v1\n").unwrap();
        let doc_s = doc.to_string_lossy().to_string();
        let dk = path_key(&doc_s);
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(WatchOpts { poll_interval: Duration::from_millis(100), ..Default::default() }, move |ch| {
            let _ = tx.send(ch);
        });
        w.set_docs([doc_s.clone()]);
        assert_eq!(w.watch_modes().get(&dk), Some(&WatchMode::Native));
        std::thread::sleep(Duration::from_millis(150));
        while rx.try_recv().is_ok() {}

        // 父目录改名：系统监视的句柄跟着改名后的目录走。1 秒内发现原路径上的目录不在了，转轮询并补查
        let old = d.join("sub-old");
        fs::rename(&sub, &old).unwrap();
        recv_until(&rx, Duration::from_secs(3), |c| c.docs.contains(&doc_s)).expect("父目录改名后应补查文档");
        assert!(wait_mode(&w, &dk, WatchMode::Poll, Duration::from_secs(1)), "目录不在时应转为轮询");

        // 原路径重建目录和文档：通知文档变化，恢复系统监视，并带出新的监视方式
        fs::create_dir_all(&sub).unwrap();
        fs::write(&doc, "# v2\n").unwrap();
        recv_until(&rx, Duration::from_secs(3), |c| c.docs.contains(&doc_s)).expect("重建后应通知");
        assert!(wait_mode(&w, &dk, WatchMode::Native, Duration::from_secs(3)), "目录回来后应恢复系统监视");
        std::thread::sleep(Duration::from_millis(300));
        while rx.try_recv().is_ok() {}

        // 再写一次：重新注册的系统监视收得到
        let t0 = Instant::now();
        fs::write(&doc, "# v3\n").unwrap();
        recv_until(&rx, Duration::from_secs(1), |c| c.docs.contains(&doc_s)).expect("重新注册后应收到系统监视的通知");
        assert!(t0.elapsed() < Duration::from_secs(1));
        while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}

        // 改名后的旧目录已不再监视
        fs::write(old.join("doc.md"), "# 旧目录\n").unwrap();
        assert!(recv_until(&rx, Duration::from_millis(1500), |c| !c.docs.is_empty()).is_none(), "旧目录里的写入不应通知");
        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn poll_detects_same_meta_replace() {
        let d = tmp_dir("poll-meta");
        let doc = d.join("同步.md");
        fs::write(&doc, "AAA").unwrap();
        // 同步工具保留源文件的修改时间：一分钟前
        let old = SystemTime::now() - Duration::from_secs(60);
        fs::File::options().write(true).open(&doc).unwrap().set_modified(old).unwrap();
        let doc_s = doc.to_string_lossy().to_string();
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(
            WatchOpts { poll_interval: Duration::from_millis(80), force_poll: true, poll_dir: None, disable_native: true },
            move |ch| {
                let _ = tx.send(ch);
            },
        );
        w.set_docs([doc_s.clone()]);
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "打开时不误报（包括算哈希的轮次）");
        // 大小和修改时间都相同的文件改名替换
        let tmp = d.join(".同步.md.sync.tmp");
        fs::write(&tmp, "BBB").unwrap();
        fs::File::options().write(true).open(&tmp).unwrap().set_modified(old).unwrap();
        fs::rename(&tmp, &doc).unwrap();
        let got = rx.recv_timeout(Duration::from_millis(3 * 80 + 500)).expect("元数据不变的替换应在 3 轮内发现");
        assert_eq!(got.docs, vec![doc_s.clone()]);
        assert!(rx.recv_timeout(Duration::from_millis(1000)).is_err(), "只通知一次");
        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn poll_retry_reports_mode_change() {
        let d = tmp_dir("retry");
        let sub = d.join("later");
        let doc = sub.join("doc.md");
        let doc_s = doc.to_string_lossy().to_string();
        let dk = path_key(&doc_s);
        let (tx, rx) = mpsc::channel();
        let w = Watch::start_with(WatchOpts { poll_interval: Duration::from_millis(100), ..Default::default() }, move |ch| {
            let _ = tx.send(ch);
        });
        // 会话恢复时目录还不在：先轮询，等它回来
        let modes = w.set_docs([doc_s.clone()]).expect("应报告监视方式");
        assert_eq!(modes.get(&dk), Some(&WatchMode::Poll));
        fs::create_dir_all(&sub).unwrap();
        fs::write(&doc, "# 回来\n").unwrap();
        let got = recv_until(&rx, Duration::from_secs(2), |c| c.modes.is_some()).expect("恢复系统监视时应带出监视方式");
        assert_eq!(got.modes.as_ref().and_then(|m| m.get(&dk)), Some(&WatchMode::Native));
        assert!(got.docs.contains(&doc_s), "切回系统监视的文档应补查一次");
        w.set_docs(Vec::<String>::new());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn network_path_detection() {
        #[cfg(windows)]
        {
            assert!(is_network_path(Path::new(r"\\server\share\docs")));
            assert!(is_network_path(Path::new(r"\\?\UNC\server\share\docs")));
            assert!(!is_network_path(Path::new(r"C:\Users\demo")));
            assert!(!is_network_path(Path::new(r"\\?\C:\Users\demo")));
        }
        assert!(dir_matches_prefix(Path::new(r"C:\a\b\c"), &path_key(r"C:\a\b")));
        assert!(dir_matches_prefix(Path::new(r"C:\a\b"), &path_key(r"C:\a\b")));
        assert!(!dir_matches_prefix(Path::new(r"C:\a\bc"), &path_key(r"C:\a\b")));
    }
}
