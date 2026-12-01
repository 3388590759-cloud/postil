//! F2-11. Only the renderer selected in application settings may receive a diagram.
use crate::commands::get_settings;
use base64::{
    alphabet::Alphabet,
    engine::general_purpose::{GeneralPurpose, NO_PAD},
    Engine,
};
use flate2::{write::DeflateEncoder, Compression};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, Runtime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const SVG_LIMIT: usize = 12 * 1024 * 1024;
const TIME_LIMIT: Duration = Duration::from_secs(25);

async fn read_limited(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|e| e.to_string())?;
    if data.len() > limit {
        return Err("PlantUML 输出过大".into());
    }
    Ok(data)
}

fn java_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "java.exe" } else { "java" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::var_os("JAVA_HOME")
        .map(|home| PathBuf::from(home).join("bin"))
        .into_iter()
        .chain(std::env::split_paths(&path))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| file.is_file())
}

async fn local(source: &str, jar: &str) -> Result<Vec<u8>, String> {
    let jar = Path::new(jar);
    if !jar.is_absolute()
        || !jar
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("jar"))
        || !jar.is_file()
    {
        return Err("请在 PlantUML 设置中填写本机 plantuml.jar 的完整路径".into());
    }
    let java = java_path().ok_or("找不到 Java，请配置 JAVA_HOME 或将 Java 加入 PATH")?;
    let mut cmd = tokio::process::Command::new(java);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = cmd
        .args([
            "-Xmx256m",
            "-Djava.awt.headless=true",
            "-DPLANTUML_SECURITY_PROFILE=SANDBOX",
            "-jar",
        ])
        .arg(jar)
        .args(["-charset", "UTF-8", "-tsvg", "-pipe"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Java 启动失败：{e}"))?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let send = async move {
        stdin
            .write_all(source.as_bytes())
            .await
            .map_err(|e| e.to_string())
    };
    let (_, svg, err, status) = tokio::try_join!(
        send,
        read_limited(stdout, SVG_LIMIT),
        read_limited(stderr, 64 * 1024),
        async { child.wait().await.map_err(|e| e.to_string()) }
    )?;
    if !status.success() {
        return Err(format!(
            "PlantUML 绘制失败：{}",
            String::from_utf8_lossy(&err).trim()
        ));
    }
    Ok(svg)
}

// PlantUML Server 与 PicoWeb 均支持的原生 /svg/{deflate} 格式。
fn server_url(base: &str, source: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base).map_err(|_| "PlantUML 服务器地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("请输入不带账号、查询参数或片段的 HTTP(S) 服务器根地址".into());
    }
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(source.as_bytes())
        .map_err(|e| e.to_string())?;
    let bytes = encoder.finish().map_err(|e| e.to_string())?;
    let alphabet =
        Alphabet::new("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_").unwrap();
    let mut encoded = GeneralPurpose::new(&alphabet, NO_PAD).encode(bytes);
    while encoded.len() % 4 != 0 {
        encoded.push('0');
    }
    url.path_segments_mut()
        .map_err(|_| "服务器地址无效")?
        .pop_if_empty()
        .push("svg")
        .push(&encoded);
    Ok(url)
}

async fn remote(source: &str, base: &str) -> Result<Vec<u8>, String> {
    let url = server_url(base, source)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TIME_LIMIT)
        .build()
        .map_err(|e| e.to_string())?;
    let mut res = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("PlantUML 请求失败：{}", e.without_url()))?;
    if !res.status().is_success() {
        return Err(format!("PlantUML 服务器返回 HTTP {}", res.status()));
    }
    let mut svg = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
        if svg.len() + chunk.len() > SVG_LIMIT {
            return Err("PlantUML 服务器返回的图过大".into());
        }
        svg.extend_from_slice(&chunk);
    }
    Ok(svg)
}

#[tauri::command]
pub async fn render_plantuml<R: Runtime>(
    app: AppHandle<R>,
    source: String,
    mode: String,
    target: String,
) -> Result<String, String> {
    render(&get_settings(app)["plantuml"], source, mode, target).await
}

pub async fn render(config: &serde_json::Value, source: String, mode: String, target: String) -> Result<String,String> {
    if source.len() > 1024 * 1024 {
        return Err("PlantUML 图表源码超过 1 MB".into());
    }
    if config["mode"].as_str() != Some(&mode) {
        return Err("PlantUML 渲染方式已更改".into());
    }
    let svg = match mode.as_str() {
        "local" if config["jar"].as_str() == Some(&target) => {
            tokio::time::timeout(TIME_LIMIT, local(&source, &target))
                .await
                .map_err(|_| "本机 PlantUML 渲染超时")??
        }
        "server"
            if !target.is_empty()
                && config["server"].as_str() == Some(&target)
                && config["approvedServer"].as_str() == Some(&target) =>
        {
            remote(&source, &target).await?
        }
        _ => return Err("请从主菜单确认 PlantUML 渲染方式和目标".into()),
    };
    String::from_utf8(svg).map_err(|_| "PlantUML 返回的 SVG 不是 UTF-8 文本".into())
}
