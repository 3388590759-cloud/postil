//! Windows 任务栏最近文档。每个条目通过当前 Postil 可执行文件重新打开文档。
#[cfg(windows)]
pub const APP_ID: &str = "dev.postil.reader";

#[cfg(windows)]
mod windows_shell {
    use super::APP_ID;
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path};
    use windows::{
        core::{Interface, PCWSTR, Result},
        Win32::{
            Foundation::{PROPERTYKEY, RPC_E_CHANGED_MODE},
            Storage::EnhancedStorage::{PKEY_AppUserModel_ID, PKEY_Title},
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile,
                    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
                    StructuredStorage::PROPVARIANT,
                },
                Variant::VT_LPWSTR,
            },
            UI::Shell::{
                IShellLinkW, PropertiesSystem::IPropertyStore,
                SetCurrentProcessExplicitAppUserModelID, SHStrDupW, ShellLink,
            },
        },
    };
    use windows_sys::Win32::UI::Shell::{SHAddToRecentDocs, SHARDAPPIDINFOLINK, SHARD_APPIDINFOLINK};

    fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
        value.as_ref().encode_wide().chain([0]).collect()
    }

    struct Apartment(bool);
    impl Apartment {
        fn enter() -> Result<Self> {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if hr != RPC_E_CHANGED_MODE {
                hr.ok()?;
            }
            Ok(Self(hr.is_ok()))
        }
    }
    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn set_property(link: &IShellLinkW, key: &PROPERTYKEY, text: impl AsRef<OsStr>) -> Result<()> {
        let text = wide(text);
        let mut value = PROPVARIANT::default();
        let store: IPropertyStore = link.cast()?;
        // PROPVARIANT releases its string with CoTaskMemFree.
        unsafe {
            let owned = SHStrDupW(PCWSTR(text.as_ptr()))?;
            let inner = &mut *value.Anonymous.Anonymous;
            inner.vt = VT_LPWSTR;
            inner.Anonymous.pwszVal = owned;
            store.SetValue(key, &value)?;
            store.Commit()
        }
    }

    fn executable_link(exe: &Path) -> Result<IShellLinkW> {
        let exe = wide(exe);
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let path = PCWSTR(exe.as_ptr());
            link.SetPath(path)?;
            link.SetIconLocation(path, 0)?;
            Ok(link)
        }
    }

    pub fn set_process_id() {
        let id = wide(APP_ID);
        let result = unsafe { SetCurrentProcessExplicitAppUserModelID(PCWSTR(id.as_ptr())) };
        if let Err(error) = result {
            crate::log_err!("无法设置 Windows 任务栏标识：{error}");
        }
    }

    fn record_for(exe: &Path, path: &Path, app_id: &str) -> Result<()> {
        let _apartment = Apartment::enter()?;
        let link = executable_link(exe)?;
        let mut args = wide("-- \"");
        args.pop();
        args.extend(path.as_os_str().encode_wide());
        args.extend([b'"' as u16, 0]);
        let id = wide(app_id);
        let title = path.file_name().unwrap_or(path.as_os_str());
        unsafe { link.SetArguments(PCWSTR(args.as_ptr()))? };
        set_property(&link, &PKEY_Title, title)?;
        let item = SHARDAPPIDINFOLINK { psl: link.as_raw(), pszAppID: id.as_ptr() };
        unsafe { SHAddToRecentDocs(SHARD_APPIDINFOLINK as u32, std::ptr::from_ref(&item).cast()) };
        Ok(())
    }

    pub fn record(path: &Path) {
        if std::env::var_os("POSTIL_ASSOC_ROOT").is_some() {
            return;
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Err(error) = record_for(&exe, path, APP_ID) {
                crate::log_err!("无法更新 Windows 最近文档：{error}");
            }
        }
    }

    fn create_shortcut(exe: &Path, target: &Path) -> Result<()> {
        let _apartment = Apartment::enter()?;
        let link = executable_link(exe)?;
        set_property(&link, &PKEY_AppUserModel_ID, APP_ID)?;
        let path = wide(target);
        let file: IPersistFile = link.cast()?;
        unsafe { file.Save(PCWSTR(path.as_ptr()), true) }
    }

    pub fn installer_command() -> Option<i32> {
        let mut args = std::env::args_os().skip(1);
        if args.next()?.to_str()? != "--postil-install-shortcut" {
            return None;
        }
        let Some(target) = args.next() else { return Some(2) };
        let target = Path::new(&target);
        if args.next().is_some() || !target.is_absolute() || target.file_name() != Some(OsStr::new("Postil.lnk")) {
            return Some(2);
        }
        let Ok(exe) = std::env::current_exe() else { return Some(1) };
        Some(i32::from(create_shortcut(&exe, target).is_err()))
    }

    #[cfg(test)]
    #[test]
    fn saves_the_shell_link_with_the_application_id() {
        use windows::{core::BSTR, Win32::System::Com::STGM_READ};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Postil.lnk");
        let exe = std::env::current_exe().unwrap();
        create_shortcut(&exe, &path).unwrap();

        let _apartment = Apartment::enter().unwrap();
        let file: IPersistFile = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }.unwrap();
        let path = wide(path);
        unsafe { file.Load(PCWSTR(path.as_ptr()), STGM_READ) }.unwrap();
        let props: IPropertyStore = file.cast().unwrap();
        let value = unsafe { props.GetValue(&PKEY_AppUserModel_ID) }.unwrap();
        assert_eq!(BSTR::try_from(&value).unwrap().to_string(), APP_ID);
    }
}

#[cfg(windows)]
pub use windows_shell::{installer_command, record, set_process_id};

#[cfg(not(windows))]
pub fn installer_command() -> Option<i32> { None }
#[cfg(not(windows))]
pub fn set_process_id() {}
#[cfg(not(windows))]
pub fn record(_: &std::path::Path) {}
