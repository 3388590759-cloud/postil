//! 导出与分发（PRD F8-01）：
//! - 富文本剪贴板：同时写 CF_UNICODETEXT 与 Windows HTML Format（CF_HTML，精确 UTF-8 字节偏移），粘贴到 Word / WPS / 邮件不走样
//! - 长图：通过 WebView2 DevTools Protocol（Emulation.setDeviceMetricsOverride + 分片 Page.captureScreenshot）截取高清图，
//!   纯 Rust（png crate）拼接并写入 PNG 文件或剪贴板（CF_DIB 预乘白底 + PNG，兼容微信与 Office）
//! - 单文件 HTML：原子写入
//! - PDF（带书签）：通过 WebView2 CDP Page.printToPDF（A4、页眉标题、页脚页码、generateDocumentOutline）生成并原子写入
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{Runtime, WebviewWindow};

/// 长图截图的目标像素上限：常规控制在 1.2 亿像素以内（与 MdReader 一致），硬上限 1.6 亿避免 OOM
const TARGET_PIXELS: f64 = 120_000_000.0;
const HARD_MAX_PIXELS: f64 = 160_000_000.0;
/// 单个分片的最大输出像素高度（安全低于 Chromium / GPU 纹理上限）
const MAX_TILE_PX: f64 = 8000.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    pub tiles: usize,
    pub scale: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub png_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfResult {
    pub bytes: usize,
    pub outline: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfLayout {
    pub title: String,
    pub header: String,
    pub footer: String,
    pub logo: String,
    pub logo_position: String,
    pub attribution: bool,
    pub relative_link_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CaptureBatch {
    pub folder: PathBuf,
    pub files: Vec<PathBuf>,
    pub parts: Vec<CaptureResult>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CapturePlan {
    pub scale: f64,
    pub tiles: Vec<(f64, f64)>,
}

/// 根据待截取区域（CSS 像素）计算缩放比与分片列表：
/// 默认 2 倍高清；超大文档按 0.25 逐步降到 0.75；每片输出高度不超过 8000px
pub fn plan_capture(width: f64, height: f64) -> Result<CapturePlan, String> {
    if !width.is_finite() || !height.is_finite() || width < 10.0 || height < 10.0 {
        return Err("没有可截取的内容".into());
    }
    let mut scale = 2.0_f64;
    while scale > 0.75 && (width * scale) * (height * scale) > TARGET_PIXELS {
        scale = ((scale - 0.25) * 100.0).round() / 100.0;
    }
    if (width * scale) * (height * scale) > HARD_MAX_PIXELS {
        return Err("文档太长，超出单张长图上限（可改用导出 PDF 或复制当前章节为长图）".into());
    }
    let tile_css = (MAX_TILE_PX / scale).floor().max(100.0);
    let mut tiles = Vec::new();
    let mut offset = 0.0;
    while offset < height - 0.5 {
        let th = tile_css.min(height - offset);
        tiles.push((offset, th));
        offset += th;
    }
    if tiles.is_empty() {
        return Err("没有可截取的内容".into());
    }
    Ok(CapturePlan { scale, tiles })
}

/// 构造 Windows 剪贴板 HTML Format（CF_HTML Version:0.9）：偏移量为 UTF-8 字节位置
pub fn build_cf_html(fragment: &str) -> String {
    let pre = "<html><head><meta charset=\"utf-8\"></head><body>\r\n<!--StartFragment-->";
    let post = "<!--EndFragment-->\r\n</body></html>";
    let header_len =
        "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n".len();
    let start_html = header_len;
    let start_frag = start_html + pre.len();
    let end_frag = start_frag + fragment.len();
    let end_html = end_frag + post.len();
    format!(
        "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_frag:010}\r\nEndFragment:{end_frag:010}\r\n{pre}{fragment}{post}"
    )
}

/// 纯文本写进 Windows 剪贴板前统一转为 CRLF（避免记事本、旧版 Office 丢换行）
pub fn normalize_crlf(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 32);
    let mut prev_cr = false;
    for ch in s.chars() {
        if ch == '\n' && !prev_cr {
            out.push('\r');
        }
        out.push(ch);
        prev_cr = ch == '\r';
    }
    out
}

/// 默认导出目录与文件名：文档所在文件夹 + `<文件名不含扩展名><后缀>.<扩展名>`
pub fn default_export_target(doc_path: &str, suffix: &str, ext: &str) -> (Option<PathBuf>, String) {
    let p = Path::new(doc_path);
    let dir = p.parent().filter(|d| d.is_dir()).map(Path::to_path_buf);
    let stem = p
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Markdown".into());
    let name = format!("{stem}{suffix}.{ext}");
    if p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case(&name)) {
        return (dir, format!("{stem}{suffix}-export.{ext}"));
    }
    (dir, name)
}

pub fn check_export_target(source: &str, target: &Path) -> Result<(), String> {
    if crate::util::path_key(source) == crate::util::path_key(&target.to_string_lossy())
        || same_file::is_same_file(source, target).unwrap_or(false)
    {
        return Err("导出目标不能覆盖原文".into());
    }
    Ok(())
}

/// 解码任意合法 PNG 为 8 位 RGBA 像素（自动展开调色板/灰度/16 位）
pub fn decode_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut dec = png::Decoder::new(std::io::Cursor::new(bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().map_err(|e| format!("PNG 解码失败：{e}"))?;
    let buf_size = reader.output_buffer_size().ok_or("PNG 尺寸异常")?;
    let mut buf = vec![0u8; buf_size];
    let info = reader.next_frame(&mut buf).map_err(|e| format!("PNG 读取像素失败：{e}"))?;
    let w = info.width;
    let h = info.height;
    let raw = &buf[..info.buffer_size()];
    let pixels = (w as usize).checked_mul(h as usize).ok_or("PNG 像素数溢出")?;
    let mut rgba = Vec::with_capacity(pixels * 4);
    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(raw),
        png::ColorType::Rgb => {
            for px in raw.chunks_exact(3) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for px in raw.chunks_exact(2) {
                rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
        }
        png::ColorType::Grayscale => {
            for &g in raw {
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
        }
        other => return Err(format!("不支持的 PNG 色彩类型：{other:?}")),
    }
    Ok((w, h, rgba))
}

/// 纵向拼接分片 PNG（在白底上按 SourceOver 合成，避免透明边在微信等程序里变黑）
pub fn stitch_tiles(tiles: &[Vec<u8>]) -> Result<(u32, u32, Vec<u8>), String> {
    if tiles.is_empty() {
        return Err("长图为空".into());
    }
    let mut decoded = Vec::with_capacity(tiles.len());
    let mut max_w = 0u32;
    let mut total_h = 0u32;
    for t in tiles {
        let (w, h, rgba) = decode_rgba(t)?;
        max_w = max_w.max(w);
        total_h = total_h.checked_add(h).ok_or("长图高度溢出")?;
        decoded.push((w, h, rgba));
    }
    if max_w == 0 || total_h == 0 {
        return Err("长图为空".into());
    }
    let total_px = (max_w as u64) * (total_h as u64);
    if total_px > 180_000_000 {
        return Err("长图太大，超出内存上限".into());
    }
    let mut out = vec![255u8; (total_px as usize) * 4];
    let dst_stride = (max_w as usize) * 4;
    let mut y_off = 0usize;
    for (w, h, src) in decoded {
        let src_stride = (w as usize) * 4;
        for row in 0..(h as usize) {
            let s_row = &src[row * src_stride..(row + 1) * src_stride];
            let d_row = &mut out[(y_off + row) * dst_stride..(y_off + row) * dst_stride + src_stride];
            for (s, d) in s_row.chunks_exact(4).zip(d_row.chunks_exact_mut(4)) {
                let a = s[3] as u16;
                if a == 255 {
                    d.copy_from_slice(s);
                } else if a > 0 {
                    let inv = 255 - a;
                    d[0] = ((s[0] as u16 * a + 255 * inv) / 255) as u8;
                    d[1] = ((s[1] as u16 * a + 255 * inv) / 255) as u8;
                    d[2] = ((s[2] as u16 * a + 255 * inv) / 255) as u8;
                    d[3] = 255;
                }
            }
        }
        y_off += h as usize;
    }
    Ok((max_w, total_h, out))
}

/// 将 RGBA 像素编码为 PNG（Fast 压缩，兼顾大长图编码速度与体积）
pub fn encode_png(w: u32, h: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut writer = enc.write_header().map_err(|e| format!("PNG 编码失败：{e}"))?;
        writer.write_image_data(rgba).map_err(|e| format!("PNG 写入像素失败：{e}"))?;
    }
    Ok(out)
}

/// RGBA → Windows CF_DIB（BITMAPINFOHEADER + 自底向上 32 位 BGRA，透明像素预乘到白底）
pub fn rgba_to_dib(w: u32, h: u32, rgba: &[u8]) -> Vec<u8> {
    let row_bytes = (w as usize) * 4;
    let img_bytes = row_bytes * (h as usize);
    let mut dib = Vec::with_capacity(40 + img_bytes);
    // BITMAPINFOHEADER（小端，40 字节）
    dib.extend_from_slice(&40u32.to_le_bytes()); // biSize
    dib.extend_from_slice(&(w as i32).to_le_bytes()); // biWidth
    dib.extend_from_slice(&(h as i32).to_le_bytes()); // biHeight（正数表示自底向上）
    dib.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    dib.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    dib.extend_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    dib.extend_from_slice(&(img_bytes as u32).to_le_bytes()); // biSizeImage
    dib.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    dib.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant
    for y in (0..(h as usize)).rev() {
        let row = &rgba[y * row_bytes..(y + 1) * row_bytes];
        for px in row.chunks_exact(4) {
            let a = px[3] as u16;
            let inv = 255 - a;
            let r = ((px[0] as u16 * a + 255 * inv) / 255) as u8;
            let g = ((px[1] as u16 * a + 255 * inv) / 255) as u8;
            let b = ((px[2] as u16 * a + 255 * inv) / 255) as u8;
            dib.extend_from_slice(&[b, g, r, 255]);
        }
    }
    dib
}

// =========================================================================
// Windows 剪贴板写入（CF_HTML + CF_UNICODETEXT；CF_DIB + PNG）
// =========================================================================
#[cfg(windows)]
mod win_clip {
    use super::{build_cf_html, normalize_crlf, rgba_to_dib};
    use crate::platform::wide;
    use windows_sys::Win32::Foundation::{GlobalFree, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows_sys::Win32::System::Ole::{CF_DIB, CF_UNICODETEXT};

    fn open_retry(owner: HWND) -> bool {
        for _ in 0..10 {
            if unsafe { OpenClipboard(owner) } != 0 {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        false
    }

    fn put_global(fmt: u32, data: &[u8]) -> Result<(), String> {
        unsafe {
            let h = GlobalAlloc(GMEM_MOVEABLE, data.len());
            if h.is_null() {
                return Err("分配剪贴板内存失败".into());
            }
            let ptr = GlobalLock(h) as *mut u8;
            if ptr.is_null() {
                GlobalFree(h);
                return Err("锁定剪贴板内存失败".into());
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr, data.len());
            GlobalUnlock(h);
            if SetClipboardData(fmt, h).is_null() {
                GlobalFree(h);
                return Err("写入剪贴板数据失败".into());
            }
            Ok(())
        }
    }

    fn write_text(hwnd: isize, text: &str, extra: Option<(&str, Vec<u8>)>) -> Result<(), String> {
        let crlf = normalize_crlf(text);
        let u16s: Vec<u16> = crlf.encode_utf16().chain(std::iter::once(0)).collect();
        let u16_bytes = unsafe { std::slice::from_raw_parts(u16s.as_ptr() as *const u8, u16s.len() * 2) };
        let format = extra.as_ref().map(|(name, _)| unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) });
        if format == Some(0) { return Err("注册剪贴板格式失败".into()); }
        let owner = hwnd as HWND;
        if !open_retry(owner) {
            return Err("剪贴板正被其他程序占用，请重试".into());
        }
        let res = (|| {
            if unsafe { EmptyClipboard() } == 0 {
                return Err("清空剪贴板失败".into());
            }
            put_global(CF_UNICODETEXT as u32, u16_bytes)?;
            if let (Some(fmt), Some((_, data))) = (format, extra) { put_global(fmt, &data)?; }
            Ok(())
        })();
        unsafe { CloseClipboard() };
        res
    }

    pub fn write_rich(hwnd: isize, html: &str, text: &str) -> Result<(), String> {
        let mut cf = build_cf_html(html).into_bytes();
        cf.push(0);
        write_text(hwnd, text, Some(("HTML Format", cf)))
    }

    pub fn write_figure_text(hwnd: isize, text: &str, svg: bool) -> Result<(), String> {
        write_text(hwnd, text, svg.then(|| ("image/svg+xml", text.as_bytes().to_vec())))
    }

    pub fn write_image(hwnd: isize, w: u32, h: u32, rgba: &[u8], png: &[u8]) -> Result<(), String> {
        let dib = rgba_to_dib(w, h, rgba);
        let fmt_png = unsafe { RegisterClipboardFormatW(wide("PNG").as_ptr()) };
        let owner = hwnd as HWND;
        if !open_retry(owner) {
            return Err("剪贴板正被其他程序占用，请重试".into());
        }
        let res = (|| {
            if unsafe { EmptyClipboard() } == 0 {
                return Err("清空剪贴板失败".into());
            }
            put_global(CF_DIB as u32, &dib)?;
            if fmt_png != 0 && !png.is_empty() {
                let _ = put_global(fmt_png, png);
            }
            Ok(())
        })();
        unsafe { CloseClipboard() };
        res
    }
}

pub fn clipboard_write_rich<R: Runtime>(window: &WebviewWindow<R>, html: &str, text: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let hwnd = crate::platform::hwnd_of(window).unwrap_or(0);
        win_clip::write_rich(hwnd, html, text)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, html, text);
        Err("当前平台暂未实现原生富文本剪贴板".into())
    }
}

pub fn clipboard_write_image<R: Runtime>(
    window: &WebviewWindow<R>,
    w: u32,
    h: u32,
    rgba: &[u8],
    png: &[u8],
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let hwnd = crate::platform::hwnd_of(window).unwrap_or(0);
        win_clip::write_image(hwnd, w, h, rgba, png)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, w, h, rgba, png);
        Err("当前平台暂未实现原生图片剪贴板".into())
    }
}

/// 单张图表和表格共用复制/保存入口。PNG 剪贴板沿用长图的 DIB 和 PNG 双格式。
pub fn output_figure<R: Runtime>(
    window: &WebviewWindow<R>, source: &str, path: Option<&Path>, format: &str, data: &str,
) -> Result<(), String> {
    let bytes = match format {
        "png" => base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "PNG 数据无效")?,
        "svg" | "tsv" => data.as_bytes().to_vec(),
        _ => return Err("未知图表格式".into()),
    };
    if let Some(out) = path {
        if format == "tsv" || !out.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case(format)) {
            return Err(format!("文件名应以 .{format} 结尾"));
        }
        check_export_target(source, out)?;
        return crate::util::write_atomic(out, &bytes).map_err(|e| format!("图表写入失败：{e}"));
    }
    if format == "png" {
        let (w, h, rgba) = decode_rgba(&bytes)?;
        return clipboard_write_image(window, w, h, &rgba, &bytes);
    }
    #[cfg(windows)]
    { win_clip::write_figure_text(crate::platform::hwnd_of(window).unwrap_or(0), data, format == "svg") }
    #[cfg(not(windows))]
    { Err("当前平台暂未实现原生图表剪贴板".into()) }
}

// =========================================================================
// WebView2 DevTools Protocol（PDF 导出、长图视口覆盖与分片截图）
// =========================================================================
#[cfg(windows)]
pub async fn call_cdp<R: Runtime>(window: &WebviewWindow<R>, method: &str, params: Value) -> Result<Value, String> {
    use std::sync::{Arc, Mutex};
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::PCWSTR;

    let method_w = crate::platform::wide(method);
    let params_w = crate::platform::wide(&params.to_string());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let slot_cb = Arc::clone(&slot);
    let method_name = method.to_string();

    window
        .with_webview(move |wv| {
            let send = |r: Result<String, String>| {
                if let Some(s) = slot_cb.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = s.send(r);
                }
            };
            let core = match unsafe { wv.controller().CoreWebView2() } {
                Ok(c) => c,
                Err(e) => {
                    send(Err(format!("获取 WebView2 核心失败：{e}")));
                    return;
                }
            };
            let slot_done = Arc::clone(&slot_cb);
            let m_err = method_name.clone();
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json_str| {
                let res = match hr {
                    Ok(()) => Ok(json_str),
                    Err(e) => Err(format!("WebView2 {m_err} 失败：{e}")),
                };
                if let Some(s) = slot_done.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = s.send(res);
                }
                Ok(())
            }));
            let r = unsafe {
                core.CallDevToolsProtocolMethod(PCWSTR(method_w.as_ptr()), PCWSTR(params_w.as_ptr()), &handler)
            };
            if let Err(e) = r {
                send(Err(format!("调用 WebView2 {method_name} 失败：{e}")));
            }
        })
        .map_err(|e| format!("访问 WebView 失败：{e}"))?;

    let raw = tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .map_err(|_| format!("调用 {method} 超时"))?
        .map_err(|_| format!("调用 {method} 中断"))??;
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str::<Value>(&raw).map_err(|e| format!("解析 {method} 返回失败：{e}"))
}

#[cfg(not(windows))]
pub async fn call_cdp<R: Runtime>(_window: &WebviewWindow<R>, method: &str, _params: Value) -> Result<Value, String> {
    Err(format!("当前平台暂不支持 WebView2 CDP（{method}）"))
}

/// 仅取主框架已经加载的图像，并复用 WebView 中的资源内容。
pub async fn loaded_image<R: Runtime>(window: &WebviewWindow<R>, url: &str) -> Result<String, String> {
    const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
    let mut url = reqwest::Url::parse(url).map_err(|_| "图片地址无效")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("图片地址无效".into());
    }
    url.set_fragment(None);
    let url = url.as_str();
    call_cdp(window, "Page.enable", json!({})).await?;
    let tree = call_cdp(window, "Page.getResourceTree", json!({})).await?;
    let frame = &tree["frameTree"];
    let frame_id = frame["frame"]["id"].as_str().ok_or("当前页面不可用")?;
    let resource = frame["resources"].as_array()
        .and_then(|entries| entries.iter().find(|entry| entry["url"] == url && entry["type"] == "Image"))
        .ok_or("页面中找不到已加载的图片")?;
    let mime = resource["mimeType"].as_str()
        .filter(|mime| mime.strip_prefix("image/").is_some_and(|subtype| {
            !subtype.is_empty() && subtype.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
        }))
        .ok_or("资源类型不是图片")?;
    if resource["contentSize"].as_u64().is_some_and(|size| size > MAX_IMAGE_BYTES) {
        return Err("图片内容过大".into());
    }
    let response = call_cdp(window, "Page.getResourceContent", json!({ "frameId": frame_id, "url": url })).await?;
    let content = response["content"].as_str().filter(|s| !s.is_empty()).ok_or("图片内容为空")?;
    let data = if response["base64Encoded"] == true {
        if content.len() as u64 > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
            return Err("图片内容过大".into());
        }
        content.to_string()
    } else if mime == "image/svg+xml" && content.len() as u64 <= MAX_IMAGE_BYTES {
        base64::engine::general_purpose::STANDARD.encode(content)
    } else {
        return Err("图片内容无法读取".into());
    };
    Ok(format!("data:{mime};base64,{data}"))
}

pub fn valid_pdf_logo(src: &str) -> bool {
    src.strip_prefix("data:image/png;base64,").is_some_and(|payload| {
        !payload.is_empty() && payload.len() <= 100_000 && payload.len() % 4 == 0
            && payload.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    })
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn pdf_margin_template(text: &str, layout: &PdfLayout, header: bool) -> String {
    let mut formatted = String::new();
    let mut rest = text;
    // 长标题只在页边模板内省略，给模板原文和页码保留空间。
    let slots = text.matches("{title}").count();
    let literal_len = text.chars().count() - slots * "{title}".len();
    let title_limit = 100_usize.saturating_sub(literal_len) / slots.max(1);
    let title = layout.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut title_chars = title.chars();
    let mut title = title_chars.by_ref().take(title_limit).collect::<String>();
    if title_limit > 0 && title_chars.next().is_some() {
        title.pop();
        title.push('…');
    }
    // 按原模板扫描一次，标题中的大括号也按普通文字输出。
    while let Some(open) = rest.find('{') {
        formatted.push_str(&escape_html(&rest[..open]));
        rest = &rest[open..];
        let token = if rest.starts_with("{title}") {
            formatted.push_str(&escape_html(&title));
            "{title}"
        } else if rest.starts_with("{page}") {
            formatted.push_str("<span class=\"pageNumber\" style=\"white-space:nowrap\"></span>");
            "{page}"
        } else if rest.starts_with("{pages}") {
            formatted.push_str("<span class=\"totalPages\" style=\"white-space:nowrap\"></span>");
            "{pages}"
        } else {
            formatted.push('{');
            "{"
        };
        rest = &rest[token.len()..];
    }
    formatted.push_str(&escape_html(rest));
    let logo = if valid_pdf_logo(&layout.logo) && layout.logo_position == if header { "header" } else { "footer" } {
        format!("<img style=\"width:108px;height:22px;object-fit:contain;object-position:right\" src=\"{}\">", layout.logo)
    } else {
        String::new()
    };
    let attribution = if !header && layout.attribution { "Made with Postil" } else { "" };
    let align = if header { "left" } else { "center" };
    let balanced = !header && (!logo.is_empty() || !attribution.is_empty());
    let left = if balanced {
        format!(r#"<div style="width:108px;flex-shrink:0;color:#64748b">{attribution}</div>"#)
    } else { String::new() };
    let right = if balanced || !logo.is_empty() {
        format!(r#"<div style="width:108px;flex-shrink:0;text-align:right">{logo}</div>"#)
    } else { String::new() };
    format!(r#"<div style="width:100%;box-sizing:border-box;padding:0 14mm;display:flex;align-items:center;gap:10px;font:9px/1.2 'Microsoft YaHei UI','Microsoft YaHei',sans-serif;color:#526075">
{left}<div style="min-width:0;flex:1;text-align:{align};white-space:pre-wrap;overflow-wrap:anywhere">{formatted}</div>{right}</div>"#)
}

// 仅处理本次打印标记过的 Skia 链接注释。把临时协议名换成字符串外的空白，
// 让阅读器相对于 PDF 的目录解析 URI，保持所有对象及交叉引用表的字节偏移。
fn restore_relative_links(pdf: &mut [u8], id: &str) {
    let marker = format!("/URI (postil-{id}:");
    for line in pdf.split_mut(|b| *b == b'\n') {
        if line.strip_prefix(marker.as_bytes()).is_some_and(|uri| uri.starts_with(b"./")) {
            line[5..marker.len() - 1].fill(b' ');
            line[marker.len() - 1] = b'(';
        }
    }
}

/// 导出 PDF（A4、自定义页眉页脚、带文档书签；旧版 WebView2 不支持书签参数时自动回退）
pub async fn print_to_pdf<R: Runtime>(window: &WebviewWindow<R>, path: &str, layout: &PdfLayout) -> Result<PdfResult, String> {
    let header = pdf_margin_template(&layout.header, layout, true);
    let footer = pdf_margin_template(&layout.footer, layout, false);
    let make_params = |outline: bool| {
        let mut p = json!({
            "printBackground": true,
            "paperWidth": 8.27,
            "paperHeight": 11.69,
            "marginTop": 0.62,
            "marginBottom": 0.62,
            "marginLeft": 0.55,
            "marginRight": 0.55,
            "displayHeaderFooter": true,
            "headerTemplate": header,
            "footerTemplate": footer,
            "preferCSSPageSize": false,
            "transferMode": "ReturnAsBase64",
        });
        if outline {
            p["generateDocumentOutline"] = json!(true);
        }
        p
    };

    let (res, outline) = match call_cdp(window, "Page.printToPDF", make_params(true)).await {
        Ok(v) if v.get("data").and_then(Value::as_str).is_some() => (v, true),
        _ => (call_cdp(window, "Page.printToPDF", make_params(false)).await?, false),
    };
    let b64 = res
        .get("data")
        .and_then(Value::as_str)
        .ok_or("生成 PDF 失败：未返回数据")?
        .to_string();
    let dst = PathBuf::from(path);
    let relative_link_id = layout.relative_link_id.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<usize, String> {
        let mut pdf = base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .map_err(|e| format!("PDF Base64 解码失败：{e}"))?;
        if pdf.is_empty() {
            return Err("生成的 PDF 为空".into());
        }
        if let Some(id) = relative_link_id {
            restore_relative_links(&mut pdf, &id);
        }
        crate::util::write_atomic(&dst, &pdf).map_err(|e| format!("写入 PDF 失败（文件可能被占用）：{e}"))?;
        Ok(pdf.len())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(PdfResult { bytes, outline })
}

/// 开始长图截取：把视口固定为 960×1000（DPR=1），与窗口大小和显示器缩放解耦
pub async fn capture_begin<R: Runtime>(window: &WebviewWindow<R>, width: u32, height: u32) -> Result<(), String> {
    let w = width.clamp(320, 2400);
    let h = height.clamp(320, 2400);
    call_cdp(
        window,
        "Emulation.setDeviceMetricsOverride",
        json!({ "width": w, "height": h, "deviceScaleFactor": 1, "mobile": false }),
    )
    .await
    .map(|_| ())
}

/// 结束长图截取：恢复真实窗口视口（无论成功失败都必须调用）
pub async fn capture_end<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    call_cdp(window, "Emulation.clearDeviceMetricsOverride", json!({}))
        .await
        .map(|_| ())
}

async fn capture_png<R: Runtime>(
    window: &WebviewWindow<R>,
    rect: CaptureRect,
) -> Result<(CaptureResult, Vec<u8>, Vec<u8>), String> {
    let plan = plan_capture(rect.width, rect.height)?;
    let mut tile_pngs = Vec::with_capacity(plan.tiles.len());
    for &(off, th) in &plan.tiles {
        let r = call_cdp(
            window,
            "Page.captureScreenshot",
            json!({
                "format": "png",
                "captureBeyondViewport": true,
                "fromSurface": true,
                "clip": {
                    "x": rect.x,
                    "y": rect.y + off,
                    "width": rect.width,
                    "height": th,
                    "scale": plan.scale,
                }
            }),
        )
        .await?;
        let b64 = r.get("data").and_then(Value::as_str).ok_or("截取页面失败：未返回图像数据")?;
        let png = base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .map_err(|e| format!("截图 Base64 解码失败：{e}"))?;
        tile_pngs.push(png);
    }
    let tile_count = tile_pngs.len();
    let scale = plan.scale;
    let (w, h, rgba, png_bytes) = tauri::async_runtime::spawn_blocking(move || -> Result<(u32, u32, Vec<u8>, Vec<u8>), String> {
        let (w, h, rgba) = stitch_tiles(&tile_pngs)?;
        let png = encode_png(w, h, &rgba)?;
        Ok((w, h, rgba, png))
    })
    .await
    .map_err(|e| e.to_string())??;

    let info = CaptureResult {
        width: w,
        height: h,
        bytes: png_bytes.len(),
        tiles: tile_count,
        scale,
        png_base64: None,
    };
    Ok((info, rgba, png_bytes))
}

/// 分片截取长图、拼接编码，并写出到文件 / 剪贴板 / 内存（测试）
pub async fn capture_finish<R: Runtime>(
    window: &WebviewWindow<R>,
    rect: CaptureRect,
    dest: &str,
    path: Option<String>,
) -> Result<CaptureResult, String> {
    let (mut info, rgba, png_bytes) = capture_png(window, rect).await?;
    match dest {
        "file" => {
            let target = path.ok_or("缺少保存路径")?;
            let dst = PathBuf::from(&target);
            let data = png_bytes;
            tauri::async_runtime::spawn_blocking(move || {
                crate::util::write_atomic(&dst, &data).map_err(|e| format!("写入长图失败（文件可能被占用）：{e}"))
            })
            .await
            .map_err(|e| e.to_string())??;
        }
        "clipboard" => {
            clipboard_write_image(window, info.width, info.height, &rgba, &png_bytes)?;
        }
        "memory" => {
            info.png_base64 = Some(base64::engine::general_purpose::STANDARD.encode(&png_bytes));
        }
        other => return Err(format!("未知的长图输出目标：{other}")),
    }

    Ok(info)
}

/// 在同一目录暂存各 PNG，整批成功后发布，重试时保留之前的导出。
pub async fn capture_segments<R: Runtime>(
    window: &WebviewWindow<R>,
    rects: Vec<CaptureRect>,
    path: PathBuf,
    batch_id: &str,
) -> Result<CaptureBatch, String> {
    if rects.len() < 2 {
        return Err("缺少长图分段".into());
    }
    let stem = path.file_stem().ok_or("缺少长图文件名")?.to_string_lossy();
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let stage = tempfile::Builder::new().prefix(".postil-image-").tempdir_in(parent)
        .map_err(|e| format!("创建长图暂存目录失败：{e}"))?;
    let digits = rects.len().to_string().len().max(3);
    let mut parts = Vec::with_capacity(rects.len());
    let mut names = Vec::with_capacity(rects.len());
    // 前端在目标正文变更时撤销标识。再次校验后才发布暂存目录。
    let guard = format!(
        "document.querySelector('body > #main > #views > .doc.export-target')?.dataset.imageExportBatch === {}",
        json!(batch_id)
    );
    let ensure_current = || async {
        let response = call_cdp(window, "Runtime.evaluate", json!({ "expression": &guard, "returnByValue": true })).await?;
        if response["result"]["value"] == true {
            Ok(())
        } else {
            Err("导出期间文档发生变化，请重新导出长图".to_string())
        }
    };
    for (i, rect) in rects.into_iter().enumerate() {
        ensure_current().await?;
        let (info, _, png) = capture_png(window, rect).await?;
        let name = format!("{stem}-{:0digits$}.png", i + 1);
        let file = stage.path().join(&name);
        tauri::async_runtime::spawn_blocking(move || std::fs::write(file, png))
            .await.map_err(|e| e.to_string())?
            .map_err(|e| format!("写入长图第 {} 段失败：{e}", i + 1))?;
        parts.push(info);
        names.push(name);
    }
    ensure_current().await?;
    for n in 1..=9999 {
        let folder = if n == 1 { parent.join(format!("{stem}-分段")) }
            else { parent.join(format!("{stem}-分段 ({n})")) };
        if folder.symlink_metadata().is_ok() { continue; }
        match std::fs::rename(stage.path(), &folder) {
            Ok(()) => {
                let _ = stage.keep();
                let files = names.iter().map(|name| folder.join(name)).collect();
                return Ok(CaptureBatch { folder, files, parts });
            }
            Err(_) if folder.symlink_metadata().is_ok() => continue,
            Err(e) => return Err(format!("保存长图分段失败：{e}")),
        }
    }
    Err("无法为长图分段找到可用的文件夹名称".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_relative_links_preserve_offsets_and_other_uris() {
        let original = b"/URI (postil-abc:./../a%23b.md#part)>>\n/URI (https://example.org/)\n/URI (postil-xyz:./other.md)";
        let mut pdf = *original;
        restore_relative_links(&mut pdf, "abc");
        assert_eq!(&pdf[..17], b"/URI            (");
        assert_eq!(&pdf[17..], &original[17..]);
    }

    #[test]
    fn html_export_keeps_source_and_aliases_distinct() {
        assert_eq!(default_export_target("示例.HTML", "", "html").1, "示例-export.html");
        assert_eq!(default_export_target("示例.md", "", "html").1, "示例.html");
        let tmp = tempfile::tempdir().unwrap();
        let doc = tmp.path().join("示例.md");
        let alias = tmp.path().join("别名.html");
        let source = doc.to_str().unwrap();
        assert!(check_export_target(source, &doc).is_err());
        assert!(check_export_target(source, &alias).is_ok());
        std::fs::write(&doc, "原文").unwrap();
        std::fs::hard_link(&doc, &alias).unwrap();
        assert!(check_export_target(source, &alias).is_err());
    }

    #[test]
    fn cf_html_utf8_byte_offsets() {
        let frag = "<p>中文 <b>Postil</b> 🚀</p>";
        let cf = build_cf_html(frag);
        let parse = |k: &str| -> usize {
            cf.lines()
                .find_map(|l| l.strip_prefix(k).and_then(|v| v.parse().ok()))
                .unwrap_or_else(|| panic!("missing {k} in {cf}"))
        };
        let sh = parse("StartHTML:");
        let eh = parse("EndHTML:");
        let sf = parse("StartFragment:");
        let ef = parse("EndFragment:");
        assert_eq!(eh, cf.len());
        assert_eq!(&cf[sf..ef], frag);
        assert!(cf[sh..eh].starts_with("<html>"));
        assert!(cf[sh..eh].ends_with("</html>"));
    }

    #[test]
    fn crlf_normalization() {
        assert_eq!(normalize_crlf("a\nb\r\nc\n"), "a\r\nb\r\nc\r\n");
        assert_eq!(normalize_crlf("\n"), "\r\n");
        assert_eq!(normalize_crlf(""), "");
    }

    #[test]
    fn capture_plan_scaling_and_tiling() {
        assert!(plan_capture(5.0, 100.0).is_err());
        assert!(plan_capture(f64::NAN, 100.0).is_err());

        // 普通文档：2 倍、1 片
        let p = plan_capture(960.0, 1200.0).unwrap();
        assert_eq!(p.scale, 2.0);
        assert_eq!(p.tiles, vec![(0.0, 1200.0)]);

        // 较长文档（10000 CSS px，2 倍 = 20000 像素）：切成 3 片（4000 + 4000 + 2000）
        let p = plan_capture(960.0, 10000.0).unwrap();
        assert_eq!(p.scale, 2.0);
        assert_eq!(p.tiles.len(), 3);
        assert_eq!(p.tiles[0], (0.0, 4000.0));
        assert_eq!(p.tiles[1], (4000.0, 4000.0));
        assert_eq!(p.tiles[2], (8000.0, 2000.0));

        // 超长文档（960 × 45000，2 倍超过 1.2 亿像素）：自动降缩放比
        let p = plan_capture(960.0, 45000.0).unwrap();
        assert!(p.scale < 2.0 && p.scale >= 0.75, "scale={}", p.scale);
        assert!((960.0 * p.scale) * (45000.0 * p.scale) <= TARGET_PIXELS);

        // 极端超长文档（即使 0.75 倍也超过 1.6 亿像素）：给出明确提示而不是 OOM
        assert!(plan_capture(960.0, 350_000.0).is_err());
    }

    #[test]
    fn stitch_and_dib_roundtrip() {
        // 两片 4×2 图像：第一片纯红，第二片半透明蓝（应与白底合成）
        let mut rgba1 = Vec::new();
        for _ in 0..8 {
            rgba1.extend_from_slice(&[200, 40, 20, 255]);
        }
        let mut rgba2 = Vec::new();
        for _ in 0..8 {
            rgba2.extend_from_slice(&[0, 0, 255, 128]);
        }
        let p1 = encode_png(4, 2, &rgba1).unwrap();
        let p2 = encode_png(4, 2, &rgba2).unwrap();

        let (w, h, stitched) = stitch_tiles(&[p1, p2]).unwrap();
        assert_eq!((w, h), (4, 4));
        // 第 0 行应为第一片的纯红
        assert_eq!(&stitched[0..4], &[200, 40, 20, 255]);
        // 第 2 行应为半透明蓝预乘到白底（R ≈ 127, G ≈ 127, B = 255, A = 255）
        let row2 = &stitched[2 * 4 * 4..2 * 4 * 4 + 4];
        assert_eq!(row2[2], 255);
        assert_eq!(row2[3], 255);
        assert!((126..=128).contains(&row2[0]), "{row2:?}");
        assert!((126..=128).contains(&row2[1]), "{row2:?}");

        // 再编码再解码一致
        let out_png = encode_png(w, h, &stitched).unwrap();
        let (dw, dh, drgba) = decode_rgba(&out_png).unwrap();
        assert_eq!((dw, dh), (4, 4));
        assert_eq!(drgba, stitched);

        // DIB 检查：40 字节头 + 自底向上 BGRA
        let dib = rgba_to_dib(w, h, &stitched);
        assert_eq!(dib.len(), 40 + 4 * 4 * 4);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 4);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 4);
        // DIB 顶部（最后一行 y=3，即第二片）和 DIB 底部（第一行 y=0，红 BGRA=[20, 40, 200, 255]）
        let last_dib_row = &dib[40 + 3 * 16..40 + 3 * 16 + 4];
        assert_eq!(last_dib_row, &[20, 40, 200, 255]);
    }
}
