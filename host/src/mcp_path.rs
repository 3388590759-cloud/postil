//! MCP 路径解析后的访问保护。Windows 目录句柄固定父链，文档句柄保留对象身份供锁内复核。
use std::{cell::RefCell, fs, io::{self, Read}, path::{Path, PathBuf}, rc::Rc};

// 同步的 MCP 工具在独立 blocking 任务内执行。作用域结束即恢复，普通 GUI、CLI 继续使用原保存语义。
thread_local! { static ACTIVE: RefCell<Option<Rc<Target>>> = const { RefCell::new(None) }; }

fn open_plain(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)] {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = options.open(path)?;
    let m = f.metadata()?;
    if !m.is_file() || is_link(&m) { return Err(io::Error::other("文档目标已改变")); }
    Ok(f)
}


pub(crate) fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)] {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))] { meta.file_type().is_symlink() }
}

#[cfg(windows)]
fn pin_dir(path: &Path) -> io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::*;
    let file = fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_dir() || is_link(&meta) { return Err(io::Error::other("目录目标已改变")); }
    Ok(file)
}

pub(crate) fn pin_dirs(dir: &Path) -> io::Result<Vec<fs::File>> {
    #[cfg(windows)] {
        let chain: Vec<_> = dir.ancestors().collect();
        chain.into_iter().rev().map(pin_dir).collect()
    }
    #[cfg(not(windows))] {
        if fs::canonicalize(dir)? != dir { return Err(io::Error::other("目录目标已改变")); }
        Ok(Vec::new())
    }
}

fn check_associated(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if is_link(&m) => Err(io::Error::other("关联文件目标不是普通文件或目录")),
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(windows)]
fn file_id(file: &fs::File) -> io::Result<(u32, u32, u32)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 { return Err(io::Error::last_os_error()); }
    Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

struct Target {
    path: PathBuf,
    side: PathBuf,
    sidecar: Option<PathBuf>,
    review: Option<PathBuf>,
    _dirs: Vec<fs::File>,
    #[cfg(windows)]
    side_dir: RefCell<Option<fs::File>>,
    #[cfg(windows)]
    file: RefCell<fs::File>,
}

impl Target {
    fn pin_side(&self) -> io::Result<()> {
        check_associated(&self.side)?;
        #[cfg(windows)]
        if self.side_dir.borrow().is_none() {
            match pin_dir(&self.side) {
                Ok(guard) => *self.side_dir.borrow_mut() = Some(guard),
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(e),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn verify_file(&self, _file: &fs::File) -> io::Result<()> {
        #[cfg(windows)]
        if file_id(&self.file.borrow())? != file_id(_file)? { return Err(io::Error::other("文档在操作期间被替换")); }
        Ok(())
    }
}

pub(crate) struct Document {
    target: Rc<Target>,
    previous: Option<Rc<Target>>,
}

impl std::ops::Deref for Document {
    type Target = Path;
    fn deref(&self) -> &Path { &self.target.path }
}

impl Drop for Document {
    fn drop(&mut self) { ACTIVE.with(|slot| slot.replace(self.previous.take())); }
}

impl Document {
    pub(crate) fn open(path: PathBuf) -> io::Result<Self> {
        let dirs = pin_dirs(path.parent().ok_or_else(|| io::Error::other("文档缺少目录"))?)?;
        #[cfg(windows)]
        let file = open_plain(&path)?;
        let target = Rc::new(Target {
            side: crate::comments::sidecar_dir(&path),
            sidecar: crate::comments::sidecar_path(&path), review: crate::review::review_path(&path),
            path, _dirs: dirs,
            #[cfg(windows)] side_dir: RefCell::new(None),
            #[cfg(windows)] file: RefCell::new(file),
        });
        let previous = ACTIVE.with(|slot| slot.replace(Some(target.clone())));
        let doc = Self { target, previous };
        doc.verify().map_err(io::Error::other)?;
        Ok(doc)
    }

    pub(crate) fn verify(&self) -> Result<(), String> {
        let verify = || -> io::Result<()> {
            self.target.verify_file(&open_plain(self)?)?;
            match self.target.pin_side() {
                Ok(()) => check_associated(&self.target.side.join(".lock"))?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
            for p in [&self.target.sidecar, &self.target.review].into_iter().flatten() { check_associated(p)?; }
            Ok(())
        };
        verify().map_err(|e| e.to_string())
    }
}

pub(crate) fn guard_side_directory(dir: &Path) -> io::Result<()> {
    ACTIVE.with_borrow(|slot| match slot {
        Some(t) if t.side == dir => t.pin_side(),
        _ => Ok(()),
    })
}

pub(crate) fn guards_document(path: &Path) -> bool {
    ACTIVE.with_borrow(|slot| slot.as_ref().is_some_and(|t| t.path == path))
}

pub(crate) fn read(path: &Path) -> io::Result<Vec<u8>> {
    ACTIVE.with_borrow(|slot| {
        if let Some(t) = slot {
            if path == t.path || Some(path) == t.sidecar.as_deref() || Some(path) == t.review.as_deref() {
                if Some(path) == t.sidecar.as_deref() { t.pin_side()?; }
                let mut file = open_plain(path)?;
                if path == t.path { t.verify_file(&file)?; }
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                return Ok(bytes);
            }
        }
        fs::read(path)
    })
}

pub(crate) fn committed(path: &Path, expected: &[u8]) -> io::Result<()> {
    ACTIVE.with_borrow(|slot| {
        if let Some(t) = slot.as_ref().filter(|t| t.path == path) {
            let mut file = open_plain(path)?;
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            if bytes != expected { return Err(io::Error::other("保存后文件再次发生变化，请重新读取")); }
            #[cfg(windows)]
            { *t.file.borrow_mut() = file; }
        }
        Ok(())
    })
}
