//! 保存编辑器粘贴或选取的图片。路径相对于文档，发布新文件时不覆盖同名附件。
use crate::{docs, util};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub fn directory(setting: &str) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    let value = setting.trim().replace('\\', "/");
    let invalid = "请输入文档内的相对目录，例如 ./assets 或 图片/截图";
    if value.starts_with('/') || value.is_empty() { return Err(invalid.into()); }
    for part in value.split('/') {
        if matches!(part, "." | "") { continue; }
        if part == ".." || part.ends_with(['.', ' ']) || part.chars().any(|c| c.is_control() || r#":*?"<>|"#.contains(c)) {
            return Err(invalid.into());
        }
        out.push(part);
    }
    Ok(out)
}

fn avif_brand(bytes: &[u8]) -> bool {
    if bytes.get(4..8) != Some(b"ftyp") { return false; }
    let size = u32::from_be_bytes(bytes[..4].try_into().unwrap());
    let (header, end) = match size {
        0 => (8, bytes.len()),
        1 if bytes.len() >= 16 => {
            let large = u64::from_be_bytes(bytes[8..16].try_into().unwrap());
            let Ok(end) = usize::try_from(large) else { return false; };
            (16, end)
        }
        _ => (8, size as usize),
    };
    let Some(brands) = bytes.get(header..end) else { return false; };
    if brands.len() < 8 || brands.len() % 4 != 0 { return false; }
    let is_avif = |brand: &[u8]| brand == b"avif" || brand == b"avis";
    is_avif(&brands[..4]) || brands[8..].chunks_exact(4).any(is_avif)
}

fn extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { Ok("png") }
    else if bytes.starts_with(&[0xff, 0xd8, 0xff]) { Ok("jpg") }
    else if bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a") { Ok("gif") }
    else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") { Ok("webp") }
    else if bytes.starts_with(b"BM") { Ok("bmp") }
    else if avif_brand(bytes) { Ok("avif") }
    else { Err("不支持的图片格式，请使用 PNG、JPEG、GIF、WebP、BMP 或 AVIF".into()) }
}

pub fn save(document: &Path, setting: &str, encoded: &str) -> Result<String, String> {
    if !document.is_absolute() || !docs::is_supported(document) || docs::kind_of(document) != ("markdown", "", false) {
        return Err("请先打开可编辑的 Markdown 文档".into());
    }
    let relative = directory(setting)?;
    let bytes = STANDARD.decode(encoded).map_err(|_| "图片数据无效")?;
    let ext = extension(&bytes)?;
    let root = fs::canonicalize(document.parent().ok_or("找不到文档目录")?).map_err(|e| e.to_string())?;
    let mut dir = root.clone();
    for component in relative.iter() {
        dir.push(component);
        match fs::create_dir(&dir) {
            Ok(()) => (),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
            Err(e) => return Err(format!("无法创建图片目录：{e}")),
        }
        dir = fs::canonicalize(dir).map_err(|e| e.to_string())?;
        if !dir.starts_with(&root) || !dir.is_dir() { return Err("图片目录必须位于文档目录内".into()); }
    }
    let time = util::now_ms();
    for i in 0..1000 {
        let name = format!("image-{time}-{i}.{ext}");
        match util::create_atomic(&dir.join(&name), &bytes) {
            Ok(()) => return Ok(format!("./{}", relative.join(name).to_string_lossy().replace('\\', "/"))),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("图片保存失败：{e}")),
        }
    }
    Err("图片文件重名，请重试".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directories_and_image_types() {
        assert_eq!(directory("./配图/现场").unwrap(), Path::new("配图").join("现场"));
        for dir in ["", "../outside", "a/../b", "/absolute", r"C:\external", r"\\server\share", "a:b"] {
            assert!(directory(dir).is_err(), "{dir}");
        }
        for (bytes, ext) in [(b"GIF89a".as_slice(), "gif"), (b"\xff\xd8\xff", "jpg"), (b"RIFF1234WEBP", "webp"),
            (b"\0\0\0\x10ftypavif\0\0\0\0", "avif"), (b"BM", "bmp"), (b"\x89PNG\r\n\x1a\n", "png")] {
            assert_eq!(extension(bytes).unwrap(), ext);
        }
        assert!(extension(b"plain text").is_err());
        assert!(avif_brand(b"\0\0\0\x14ftypmif1\0\0\0\0avif"));
        assert!(!avif_brand(b"\0\0\0\x10ftypmif1\0\0\0\0avif"));
        assert!(!avif_brand(b"\0\0\0\x18ftypavif"));
    }

    #[test]
    fn separate_new_files_and_failed_paste() {
        let root = std::env::temp_dir().join(format!("postil-editor-image-{}-{}", std::process::id(), util::now_ms()));
        fs::create_dir(&root).unwrap();
        let doc = root.join("文档.md");
        fs::write(&doc, b"original").unwrap();
        let puts = || save(&doc, "./assets", "R0lGODlh").unwrap();
        let (a, b) = std::thread::scope(|scope| {
            let first = scope.spawn(puts);
            (puts(), first.join().unwrap())
        });
        assert_ne!(a, b);
        for path in [a, b] { assert_eq!(fs::read(root.join(path)).unwrap(), b"GIF89a"); }
        assert!(save(&doc, "empty", "YmFk").is_err());
        assert!(save(&root.join("只读.mdx"), "empty", "R0lGODlh").is_err());
        assert!(!root.join("empty").exists());
        assert_eq!(fs::read(doc).unwrap(), b"original");
        fs::remove_dir_all(root).unwrap();
    }
}
