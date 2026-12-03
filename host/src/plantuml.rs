//! F2-11. Only the renderer selected in application settings may receive a diagram.
use crate::commands::get_settings;
use base64::{
    alphabet::Alphabet,
    engine::general_purpose::{GeneralPurpose, NO_PAD},
    Engine,
};
use flate2::{write::DeflateEncoder, Compression};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, Runtime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const SVG_LIMIT: usize = 12 * 1024 * 1024;
const PAGE_LIMIT: usize = 16;
const TIME_LIMIT: Duration = Duration::from_secs(25);
const INCOMPLETE: &str = "PlantUML 分页结果不完整或服务器不支持分页";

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

fn local_command(jar: &str) -> Result<tokio::process::Command, String> {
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
    cmd.args([
        "-Xmx256m",
        "-Djava.awt.headless=true",
        "-DPLANTUML_SECURITY_PROFILE=SANDBOX",
        "-jar",
    ])
    .arg(jar)
    .args(["-charset", "UTF-8", "-tsvg"])
    .env("PLANTUML_SECURITY_PROFILE", "SANDBOX")
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    Ok(cmd)
}

async fn local_pipe(source: &str, jar: &str) -> Result<Vec<u8>, String> {
    let mut child = local_command(jar)?
        .arg("-pipe")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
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

// The renderer determines how many pages survive preprocessing.
fn has_page_directive(source: &str) -> bool {
    let mut uncommented = String::new();
    let mut rest = source;
    while let Some((before, after)) = rest.split_once("/'") {
        uncommented.push_str(before);
        let Some((comment, after)) = after.split_once("'/") else {
            rest = "";
            break;
        };
        uncommented.push(if comment.contains('\n') { '\n' } else { ' ' });
        rest = after;
    }
    uncommented.push_str(rest);
    let mut text_block = None;
    for line in uncommented.lines() {
        let line = line.trim().to_ascii_lowercase();
        let mut words = line.split_whitespace();
        let Some(word) = words.next() else { continue };
        let next = words.next();
        if let Some(block) = text_block {
            let end = if word == "end" {
                next
            } else {
                word.strip_prefix("end")
            };
            if end == Some(block) || (end == Some("note") && matches!(block, "rnote" | "hnote")) {
                text_block = None;
            }
        } else if word == "newpage" {
            return true;
        } else {
            text_block = match word {
                "title" if next.is_none() => Some("title"),
                "header" if next.is_none() => Some("header"),
                "footer" if next.is_none() => Some("footer"),
                "legend" => Some("legend"),
                word if !line.contains([':', '"']) => ["note", "rnote", "hnote"]
                    .into_iter()
                    .find(|name| *name == word),
                _ => None,
            };
        }
    }
    false
}

fn local_file_source(source: &str) -> Result<String, String> {
    // Older JARs may not implement --ignore-startuml-filename. Accept one
    // ordinary sequence fence and give file-mode rendering our own basename.
    let mut opened = false;
    let mut input = String::new();
    for line in source.lines() {
        let directive = line.trim_start().trim_start_matches('\u{feff}');
        let word = directive.split_whitespace().next().unwrap_or_default();
        if let Some(prefix) = [directive.find("@start"), directive.find("\\start")]
            .into_iter()
            .flatten()
            .min()
            .map(|index| &directive[..index])
            .filter(|prefix| {
                // PlantUML accepts directives preceded by punctuation and
                // markup, for example a start directive in a source comment.
                let mut in_markup = false;
                prefix.chars().all(|c| {
                    match c {
                        '<' => in_markup = true,
                        '>' => in_markup = false,
                        c if !in_markup && (c.is_alphanumeric() || matches!(c, '~' | '_')) => {
                            return false;
                        }
                        _ => {}
                    }
                    true
                })
            })
        {
            if opened || !prefix.is_empty() || word != "@startuml" {
                return Err(INCOMPLETE.into());
            }
            opened = true;
            input.push_str("@startuml");
        } else {
            input.push_str(line);
        }
        input.push('\n');
    }
    if !opened {
        input.insert_str(0, "@startuml\n");
    }
    if !input.lines().any(|line| line.trim() == "@enduml") {
        input.push_str("@enduml\n");
    }
    Ok(input)
}

async fn local_pages(source: &str, jar: &str) -> Result<Vec<Vec<u8>>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    std::fs::write(dir.path().join("diagram.puml"), local_file_source(source)?)
        .map_err(|e| e.to_string())?;
    let mut child = local_command(jar)?
        .current_dir(dir.path())
        .args(["--ignore-startuml-filename", "-failfast2", "diagram.puml"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|e| format!("Java 启动失败：{e}"))?;
    let stderr = child.stderr.take().unwrap();
    let (err, status) = tokio::try_join!(read_limited(stderr, 64 * 1024), async {
        child.wait().await.map_err(|e| e.to_string())
    })?;
    if !status.success() {
        return Err(format!(
            "PlantUML 绘制失败：{}",
            String::from_utf8_lossy(&err).trim()
        ));
    }
    let mut count = 0;
    for entry in std::fs::read_dir(dir.path()).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.path().extension().is_some_and(|ext| ext == "svg") {
            count += 1;
            if count > PAGE_LIMIT {
                return Err("PlantUML 每个图块最多支持 16 页".into());
            }
        }
    }
    if count == 0 {
        return Err(INCOMPLETE.into());
    }
    let mut remaining = SVG_LIMIT;
    let mut pages = Vec::with_capacity(count);
    for index in 0..count {
        let name = if index == 0 {
            "diagram.svg".into()
        } else {
            format!("diagram_{index:03}.svg")
        };
        let file = std::fs::File::open(dir.path().join(name)).map_err(|_| INCOMPLETE)?;
        let mut svg = Vec::new();
        file.take(remaining as u64 + 1)
            .read_to_end(&mut svg)
            .map_err(|_| INCOMPLETE)?;
        if svg.is_empty() {
            return Err(INCOMPLETE.into());
        }
        remaining = remaining
            .checked_sub(svg.len())
            .ok_or("PlantUML 输出过大")?;
        pages.push(svg);
    }
    Ok(pages)
}

fn server_url(base: &str, source: &str) -> Result<(reqwest::Url, String), String> {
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
        .push("svg");
    Ok((url, encoded))
}

async fn remote(source: &str, base: &str, indexed: bool) -> Result<Vec<Vec<u8>>, String> {
    let (base, encoded) = server_url(base, source)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TIME_LIMIT)
        .build()
        .map_err(|e| e.to_string())?;
    let request = |index: usize| {
        let mut url = base.clone();
        {
            let mut path = url.path_segments_mut().expect("validated HTTP URL");
            if indexed {
                path.push(&index.to_string());
            }
            path.push(&encoded);
        }
        client.get(url).send()
    };
    let mut remaining = SVG_LIMIT;
    let mut pages = Vec::new();
    let last_index = if indexed { PAGE_LIMIT } else { 0 };
    for index in 0..=last_index {
        let mut res = request(index)
            .await
            .map_err(|e| format!("PlantUML 请求失败：{}", e.without_url()))?;
        let status = res.status();
        if !status.is_success() {
            let headers = res.headers();
            // The official endpoint sends an HTTP error page at the end.
            // A rendered syntax-error SVG can also have HTTP 400.
            let error_svg = headers.get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.starts_with("image/svg+xml"));
            if indexed && index > 0 && status == reqwest::StatusCode::BAD_REQUEST
                && !error_svg && !headers.contains_key("x-plantuml-diagram-error")
            {
                return Ok(pages);
            }
            return Err(format!("PlantUML 服务器返回 HTTP {status}"));
        }
        if index == PAGE_LIMIT {
            return Err(INCOMPLETE.into());
        }
        let mut svg = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
            remaining = remaining
                .checked_sub(chunk.len())
                .ok_or("PlantUML 服务器返回的图过大")?;
            svg.extend_from_slice(&chunk);
        }
        if svg.is_empty() {
            return Err(INCOMPLETE.into());
        }
        pages.push(svg);
    }
    Ok(pages)
}

#[tauri::command]
pub async fn render_plantuml<R: Runtime>(
    app: AppHandle<R>,
    source: String,
    mode: String,
    target: String,
) -> Result<Vec<String>, String> {
    render(&get_settings(app)["plantuml"], source, mode, target).await
}

pub async fn render(
    config: &serde_json::Value,
    source: String,
    mode: String,
    target: String,
) -> Result<Vec<String>, String> {
    if source.len() > 1024 * 1024 {
        return Err("PlantUML 图表源码超过 1 MB".into());
    }
    if config["mode"].as_str() != Some(&mode) {
        return Err("PlantUML 渲染方式已更改".into());
    }
    let indexed = has_page_directive(&source);
    let pages = match mode.as_str() {
        "local" if config["jar"].as_str() == Some(&target) => {
            tokio::time::timeout(TIME_LIMIT, async {
                if indexed {
                    local_pages(&source, &target).await
                } else {
                    Ok(vec![local_pipe(&source, &target).await?])
                }
            })
            .await
            .map_err(|_| "本机 PlantUML 渲染超时")??
        }
        "server"
            if !target.is_empty()
                && config["server"].as_str() == Some(&target)
                && config["approvedServer"].as_str() == Some(&target) =>
        {
            tokio::time::timeout(TIME_LIMIT, remote(&source, &target, indexed))
                .await
                .map_err(|_| "PlantUML 服务器渲染超时")??
        }
        _ => return Err("请从主菜单确认 PlantUML 渲染方式和目标".into()),
    };
    pages
        .into_iter()
        .map(|svg| String::from_utf8(svg).map_err(|_| "PlantUML 返回的 SVG 不是 UTF-8 文本".into()))
        .collect()
}
