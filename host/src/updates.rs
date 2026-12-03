//! F14. Release listings are discovery only. An embedded key authenticates the version and both package hashes.
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use reqwest::{Client, Url};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::Mutex;

const GITHUB: &str = "3388590759-cloud/postil";
const STARTUP_DELAY: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_PACKAGE: usize = 64 * 1024 * 1024;
const MAX_MANIFEST: usize = 8192;
const SUPPORTED: bool = cfg!(all(windows, target_arch = "x86_64"));

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    GitHub,
    Gitee,
}

impl Source {
    fn allows(self, url: &Url) -> bool {
        url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && match self {
                Self::GitHub => matches!(
                    url.host_str(),
                    Some(
                        "api.github.com"
                            | "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                            | "github-releases.githubusercontent.com"
                    )
                ),
                Self::Gitee => matches!(url.host_str(), Some("gitee.com" | "foruda.gitee.com")),
            }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateError {
    Unsupported,
    Disabled,
    Busy,
    Network,
    InvalidSignature,
    InvalidPackage,
    CheckAgain,
    SaveFirst,
    InstallFailed,
    GitHubLogin,
}

#[derive(Deserialize)]
struct Release {
    id: Option<u64>,
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Clone, Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    id: Option<u64>,
}

impl Release {
    fn asset(&self, name: &str) -> Option<&Asset> {
        self.assets.iter().find(|asset| asset.name == name)
    }

    async fn gitee_attachments(&mut self, channels: &Channels) -> Result<(), UpdateError> {
        let id = self.id.ok_or(UpdateError::Network)?;
        let url = format!(
            "https://gitee.com/api/v5/repos/{}/releases/{id}/attach_files",
            channels.mirror
        );
        let bytes = get(Source::Gitee, &url, 128 * 1024, Duration::from_secs(12)).await?;
        let files: Vec<Asset> = serde_json::from_slice(&bytes).map_err(|_| UpdateError::Network)?;
        self.assets.extend(files);
        Ok(())
    }
}

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Manifest {
    schema: u32,
    version: String,
    setup: Package,
    portable: Package,
}

#[derive(Deserialize)]
struct Package {
    name: String,
    size: usize,
    sha256: String,
}

impl Package {
    fn valid(&self, name: &str) -> bool {
        self.name == name
            && (1..=MAX_PACKAGE).contains(&self.size)
            && decode_hex::<32>(&self.sha256).is_some()
    }

    fn matches(&self, bytes: &[u8]) -> bool {
        self.size == bytes.len()
            && decode_hex::<32>(&self.sha256)
                .is_some_and(|expected| expected == <[u8; 32]>::from(Sha256::digest(bytes)))
    }
}

#[derive(Clone, Serialize)]
pub struct Offer {
    version: String,
    source: Source,
}

struct Candidate {
    offer: Offer,
    setup: Package,
    asset: Asset,
}

impl Candidate {
    async fn download(&self, channels: &Channels) -> Result<Vec<u8>, UpdateError> {
        match self
            .download_from(self.offer.source, &self.asset, channels)
            .await
        {
            Ok(bytes) => return Ok(bytes),
            Err(error) if self.offer.source == Source::Gitee => return Err(error),
            Err(error) => {
                let Ok(r) = releases(Source::Gitee, channels).await else {
                    return Err(error);
                };
                let tag = format!("v{}", self.offer.version);
                let Some(mut r) = r.into_iter().find(|r| !r.draft && r.tag_name == tag) else {
                    return Err(error);
                };
                if r.asset(&self.setup.name).is_none()
                    && r.gitee_attachments(channels).await.is_err()
                {
                    return Err(error);
                }
                let Some(asset) = r.asset(&self.setup.name) else {
                    return Err(error);
                };
                self.download_from(Source::Gitee, asset, channels).await
            }
        }
    }

    async fn download_from(
        &self,
        source: Source,
        asset: &Asset,
        channels: &Channels,
    ) -> Result<Vec<u8>, UpdateError> {
        let bytes = download_asset(
            source,
            asset,
            channels,
            self.setup.size,
            Duration::from_secs(150),
        )
        .await?;
        if !self.setup.matches(&bytes) {
            return Err(UpdateError::InvalidPackage);
        }
        Ok(bytes)
    }
}

#[derive(Default)]
pub struct Updates(Mutex<Option<Candidate>>);

struct Channels {
    github_login: bool,
    mirror: String,
}

impl Channels {
    fn current<R: Runtime>(app: &AppHandle<R>) -> Self {
        let core = crate::wm::core(app);
        let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner());
        let general = &settings["general"];
        Self {
            github_login: general["updateGitHubLogin"].as_bool().unwrap_or(false),
            mirror: general["updateGiteeMirror"]
                .as_str()
                .unwrap_or_default()
                .into(),
        }
    }
}

pub fn valid_mirror(value: &str) -> bool {
    let Some((owner, repo)) = value.split_once('/') else {
        return false;
    };
    [owner, repo].iter().all(|part| {
        (1..=80).contains(&part.len())
            && part.as_bytes()[0].is_ascii_alphanumeric()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    })
}

fn mode<R: Runtime>(app: &AppHandle<R>) -> String {
    let core = crate::wm::core(app);
    let settings = core.settings.lock().unwrap_or_else(|e| e.into_inner());
    settings["general"]["updateCheck"]
        .as_str()
        .unwrap_or("automatic")
        .into()
}

pub fn schedule<R: Runtime>(app: AppHandle<R>) {
    if !SUPPORTED {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let cache = crate::wm::core(&app).paths.data_dir.join("updates");
        tauri::async_runtime::spawn_blocking(move || clean_cache(&cache));
        tokio::time::sleep(STARTUP_DELAY).await;
        if mode(&app) != "automatic" {
            return;
        }
        let Ok(Some(offer)) = refresh(&app).await else {
            return;
        };
        if mode(&app) != "automatic" {
            return;
        }
        let core = crate::wm::core(&app);
        let label = core.lock().focus.first().cloned();
        if let Some(label) = label {
            crate::wm::emit_to(&app, &label, "postil://update-available", offer);
        }
    });
}

#[tauri::command]
pub async fn check_update<R: Runtime>(app: AppHandle<R>) -> Result<Option<Offer>, UpdateError> {
    if !SUPPORTED {
        return Err(UpdateError::Unsupported);
    }
    if mode(&app) == "off" {
        return Err(UpdateError::Disabled);
    }
    refresh(&app).await
}

async fn refresh<R: Runtime>(app: &AppHandle<R>) -> Result<Option<Offer>, UpdateError> {
    let state = app.state::<Updates>();
    let mut pending = state.0.try_lock().map_err(|_| UpdateError::Busy)?;
    *pending = None;
    let current = Version::parse(crate::commands::VERSION).map_err(|_| UpdateError::Unsupported)?;
    let key = decode_hex::<32>(include_str!("../assets/update-key.hex").trim())
        .and_then(|bytes| VerifyingKey::from_bytes(&bytes).ok())
        .ok_or(UpdateError::InvalidSignature)?;
    let channels = Channels::current(app);
    let candidate = with_fallback(
        find_update(Source::GitHub, &current, &key, &channels),
        find_update(Source::Gitee, &current, &key, &channels),
    )
    .await?;
    let offer = candidate.as_ref().map(|c| c.offer.clone());
    *pending = candidate;
    Ok(offer)
}

async fn with_fallback<T>(
    primary: impl std::future::Future<Output = Result<Option<T>, UpdateError>>,
    mirror: impl std::future::Future<Output = Result<Option<T>, UpdateError>>,
) -> Result<Option<T>, UpdateError> {
    match primary.await {
        Ok(result) => Ok(result),
        Err(primary_error) => match mirror.await {
            Ok(Some(result)) => Ok(Some(result)),
            Ok(None) if primary_error == UpdateError::Network => Ok(None),
            _ => Err(primary_error),
        },
    }
}

async fn releases(source: Source, channels: &Channels) -> Result<Vec<Release>, UpdateError> {
    let limit = 2 * 1024 * 1024;
    let timeout = Duration::from_secs(12);
    let bytes = match source {
        Source::GitHub if channels.github_login => {
            github_api(
                &format!("repos/{GITHUB}/releases?per_page=15"),
                false,
                limit,
                timeout,
            )
            .await?
        }
        Source::GitHub => {
            get(
                source,
                &format!("https://api.github.com/repos/{GITHUB}/releases?per_page=15"),
                limit,
                timeout,
            )
            .await?
        }
        Source::Gitee if valid_mirror(&channels.mirror) => {
            get(
                source,
                &format!(
                    "https://gitee.com/api/v5/repos/{}/releases?direction=desc&per_page=15",
                    channels.mirror
                ),
                limit,
                timeout,
            )
            .await?
        }
        Source::Gitee => return Err(UpdateError::Network),
    };
    serde_json::from_slice(&bytes).map_err(|_| UpdateError::Network)
}

async fn find_update(
    source: Source,
    current: &Version,
    key: &VerifyingKey,
    channels: &Channels,
) -> Result<Option<Candidate>, UpdateError> {
    let listing = releases(source, channels).await?;
    let Some((version, mut release)) = listing
        .into_iter()
        .filter_map(|release| {
            if release.draft {
                return None;
            }
            let version = Version::parse(release.tag_name.strip_prefix('v')?).ok()?;
            if !version.cmp_precedence(current).is_gt() {
                return None;
            }
            if source == Source::GitHub {
                release.asset(&format!("Postil-Update_V{version}.json"))?;
            }
            Some((version, release))
        })
        .max_by(|a, b| a.0.cmp_precedence(&b.0))
    else {
        return Ok(None);
    };
    let version = version.to_string();
    let manifest_name = format!("Postil-Update_V{version}.json");
    if source == Source::Gitee && release.asset(&manifest_name).is_none() {
        release.gitee_attachments(channels).await?;
    }
    let Some(asset) = release.asset(&manifest_name) else {
        return Ok(None);
    };
    let bytes = download_asset(
        source,
        asset,
        channels,
        MAX_MANIFEST,
        Duration::from_secs(15),
    )
    .await?;
    let manifest = verify_manifest(&bytes, &version, key)?;
    let asset = release
        .asset(&manifest.setup.name)
        .ok_or(UpdateError::InvalidPackage)?
        .clone();
    Ok(Some(Candidate {
        offer: Offer { version, source },
        setup: manifest.setup,
        asset,
    }))
}

async fn download_asset(
    source: Source,
    asset: &Asset,
    channels: &Channels,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<u8>, UpdateError> {
    if source == Source::GitHub && channels.github_login {
        let id = asset.id.ok_or(UpdateError::InvalidPackage)?;
        return github_api(
            &format!("repos/{GITHUB}/releases/assets/{id}"),
            true,
            limit,
            timeout,
        )
        .await;
    }
    get(source, &asset.browser_download_url, limit, timeout).await
}

#[cfg(windows)]
async fn github_api(
    endpoint: &str,
    binary: bool,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<u8>, UpdateError> {
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;
    let cli = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .map(|programs| programs.join(r"GitHub CLI\gh.exe"))
        .ok_or(UpdateError::GitHubLogin)?;
    let format = if binary {
        "application/octet-stream"
    } else {
        "application/vnd.github+json"
    };
    let mut command = std::process::Command::new(&cli);
    command
        .args([
            "api",
            "--hostname",
            "github.com",
            "--method",
            "GET",
            "--header",
            &format!("Accept: {format}"),
            endpoint,
        ])
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .current_dir(cli.parent().ok_or(UpdateError::GitHubLogin)?)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .creation_flags(0x08000000); // CREATE_NO_WINDOW
    let result = tokio::time::timeout(timeout, async {
        let mut child = tokio::process::Command::from(command)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| UpdateError::GitHubLogin)?;
        let Some(stdout) = child.stdout.take() else {
            return Err(UpdateError::Network);
        };
        let mut bytes = Vec::new();
        stdout
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| UpdateError::Network)?;
        if bytes.len() > limit {
            return Err(UpdateError::InvalidPackage);
        }
        if !child.wait().await.is_ok_and(|status| status.success()) {
            return Err(UpdateError::GitHubLogin);
        }
        Ok(bytes)
    })
    .await;
    result.unwrap_or(Err(UpdateError::Network))
}

#[cfg(not(windows))]
async fn github_api(_: &str, _: bool, _: usize, _: Duration) -> Result<Vec<u8>, UpdateError> {
    Err(UpdateError::Unsupported)
}

fn verify_manifest(
    bytes: &[u8],
    version: &str,
    key: &VerifyingKey,
) -> Result<Manifest, UpdateError> {
    let invalid = UpdateError::InvalidSignature;
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    let payload = STANDARD.decode(envelope.payload).map_err(|_| invalid)?;
    let signature = STANDARD.decode(envelope.signature).map_err(|_| invalid)?;
    let signature = Signature::from_slice(&signature).map_err(|_| invalid)?;
    key.verify_strict(&payload, &signature)
        .map_err(|_| invalid)?;
    let content: Manifest = serde_json::from_slice(&payload).map_err(|_| invalid)?;
    if content.schema != 1
        || content.version != version
        || !content.setup.valid(&format!("Postil-Setup_V{version}.exe"))
        || !content
            .portable
            .valid(&format!("Postil-Portable_V{version}.zip"))
    {
        return Err(invalid);
    }
    Ok(content)
}

fn decode_hex<const N: usize>(value: &str) -> Option<[u8; N]> {
    if !value.is_ascii() || value.len() != 2 * N {
        return None;
    }
    let mut bytes = [0; N];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(bytes)
}

async fn get(
    source: Source,
    url: &str,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<u8>, UpdateError> {
    let url = Url::parse(url).map_err(|_| UpdateError::Network)?;
    if !source.allows(&url) {
        return Err(UpdateError::Network);
    }
    let client = Client::builder()
        .user_agent(concat!("Postil/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(move |redirect| {
            if redirect.previous().len() >= 5 || !source.allows(redirect.url()) {
                redirect.error("unexpected update redirect")
            } else {
                redirect.follow()
            }
        }))
        .build()
        .map_err(|_| UpdateError::Network)?;
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| UpdateError::Network)?;
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(UpdateError::InvalidPackage);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UpdateError::Network)? {
        if chunk.len() > limit - bytes.len() {
            return Err(UpdateError::InvalidPackage);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn install_update<R: Runtime>(
    app: AppHandle<R>,
    version: String,
) -> Result<(), UpdateError> {
    if !SUPPORTED {
        return Err(UpdateError::Unsupported);
    }
    if mode(&app) == "off" {
        return Err(UpdateError::Disabled);
    }
    let state = app.state::<Updates>();
    let pending = state.0.try_lock().map_err(|_| UpdateError::Busy)?;
    let candidate = pending
        .as_ref()
        .filter(|c| c.offer.version == version)
        .ok_or(UpdateError::CheckAgain)?;
    let bytes = candidate.download(&Channels::current(&app)).await?;
    if mode(&app) == "off" {
        return Err(UpdateError::Disabled);
    }
    if crate::wm::prepare_update(&app).await.is_err() {
        thaw(&app);
        return Err(UpdateError::SaveFirst);
    }
    let core = crate::wm::core(&app);
    if core
        .save_now_checked()
        .and_then(|_| launch(&core.paths.data_dir, &bytes))
        .is_err()
    {
        thaw(&app);
        return Err(UpdateError::InstallFailed);
    }
    core.lock().quitting = true;
    app.exit(0);
    Ok(())
}

fn thaw<R: Runtime>(app: &AppHandle<R>) {
    crate::wm::broadcast(app, "postil://update-aborted", (), None);
}

fn clean_cache(path: &std::path::Path) {
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("postil-update-")
                && name.ends_with(".exe")
                && entry.file_type().is_ok_and(|f| f.is_file())
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

#[cfg(windows)]
fn launch(data_dir: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::{Error, Read, Write};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    let exe = std::env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| Error::other("missing installation directory"))?;
    let installed_at = |env, suffix| {
        std::env::var_os(env)
            .map(PathBuf::from)
            .is_some_and(|root| same_file::is_same_file(&exe, root.join(suffix)).unwrap_or(false))
    };
    let portable = dir.join("portable").is_file()
        && same_file::is_same_file(&exe, dir.join("postil.exe")).unwrap_or(false);
    let machine = installed_at("ProgramFiles", r"Postil\postil.exe");
    if !portable && !machine && !installed_at("LOCALAPPDATA", r"Programs\Postil\postil.exe") {
        return Err(Error::other("unknown installation location"));
    }
    let cache = data_dir.join("updates");
    std::fs::create_dir_all(&cache)?;
    let mut temp = tempfile::Builder::new()
        .prefix("postil-update-")
        .suffix(".exe")
        .tempfile_in(&cache)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    let installer = temp.into_temp_path();
    // Deny replacement or writes from verification until the executable has been mapped by CreateProcess.
    let mut held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&installer)?;
    let mut written = Vec::new();
    (&mut held)
        .take(bytes.len() as u64 + 1)
        .read_to_end(&mut written)?;
    if bytes != written {
        return Err(Error::other(
            "staged update differs from authenticated download",
        ));
    }
    let mut cmd = std::process::Command::new(&installer);
    cmd.current_dir(&cache);
    cmd.arg("/UPDATE")
        .arg(format!("/PARENT={}", std::process::id()));
    if portable {
        cmd.raw_arg(format!("/PORTABLE=\"{}\"", crate::cli::path_string(dir)));
    } else if machine {
        cmd.arg("/ELEVATE");
    }
    cmd.spawn()?;
    drop(held);
    let _ = installer.keep();
    Ok(())
}

#[cfg(not(windows))]
fn launch(_: &std::path::Path, _: &[u8]) -> std::io::Result<()> {
    Err(std::io::Error::other("Windows only"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn manifest_binds_version_asset_names_sizes_and_bytes() {
        let key = SigningKey::from_bytes(&[5; 32]);
        let digest = format!("{:x}", Sha256::digest(b"setup"));
        let payload = serde_json::to_vec(&serde_json::json!({
            "schema": 1, "version": "0.8.1",
            "setup": {"name":"Postil-Setup_V0.8.1.exe","size":5,"sha256":digest},
            "portable": {"name":"Postil-Portable_V0.8.1.zip","size":5,"sha256":digest}
        }))
        .unwrap();
        let signature = STANDARD.encode(key.sign(&payload).to_bytes());
        let envelope = |payload: &[u8]| {
            serde_json::to_vec(&serde_json::json!({
                "payload": STANDARD.encode(payload), "signature": signature,
            }))
            .unwrap()
        };
        let manifest = verify_manifest(&envelope(&payload), "0.8.1", &key.verifying_key()).unwrap();
        assert!(manifest.setup.matches(b"setup"));
        assert!(!manifest.setup.matches(b"other"));
        assert!(!manifest.setup.matches(b"setup!"));
        assert!(verify_manifest(&envelope(&payload), "0.8.2", &key.verifying_key()).is_err());
        assert!(verify_manifest(&envelope(b"tampered"), "0.8.1", &key.verifying_key()).is_err());
    }

    #[tokio::test]
    async fn only_use_mirror_on_primary_failure_and_do_not_hide_invalid_signatures() {
        assert_eq!(
            with_fallback(async { Err(UpdateError::Network) }, async { Ok(Some(42)) }).await,
            Ok(Some(42))
        );
        assert_eq!(
            with_fallback(async { Ok(None) }, async { Ok(Some(42)) }).await,
            Ok(None)
        );
        assert_eq!(
            with_fallback::<i32>(async { Err(UpdateError::InvalidSignature) }, async {
                Ok(None)
            })
            .await,
            Err(UpdateError::InvalidSignature)
        );
        assert!(!Source::GitHub.allows(&Url::parse("https://github.com.example.org/").unwrap()));
        assert!(!Source::Gitee.allows(&Url::parse("http://gitee.com/").unwrap()));
        assert!(Source::Gitee.allows(&Url::parse("https://foruda.gitee.com/signed-asset").unwrap()));
        assert!(valid_mirror("owner-a/postil_v1"));
        assert!(!valid_mirror("../postil"));
        assert!(!valid_mirror("owner/a/b"));
    }
}
