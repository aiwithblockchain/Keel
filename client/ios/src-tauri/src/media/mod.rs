//! Shell media basics for iOS: system picker/camera, AAC recording and image
//! conversion. This layer only talks to the OS and the shell's private temp
//! dir; it never sends messages and never touches the vault.
//!
//! The shell owns `<data_dir>/secure/media-tmp/shell`, split into `drafts/`
//! (picker/camera/recorder/transcode inputs, cleared by the UI) and
//! `received/` (decrypted receive-side files handed to the UI, cleared only on
//! lock/logout/exit). The kernel owns the sibling `media-tmp/kernel` subtree
//! and never reads these files.
//!
//! Results leave this module as flat tuples for the Tauri bridge (the shell
//! crate keeps no serde surface of its own), matching the Android shell.

use std::path::{Path, PathBuf};

use keel_contracts::error::CommandError;

use crate::error;

pub(crate) mod cache;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) mod recorder;

#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
mod phpicker;
#[cfg(not(target_os = "ios"))]
mod stub;

#[cfg(target_os = "ios")]
use ios as imp;
#[cfg(not(target_os = "ios"))]
use stub as imp;

pub(crate) const VOICE_MIME_M4A: &str = "audio/mp4";

/// Shared media root, relative to the app data dir (the kernel's db lives in
/// `secure/`, so its temp dir is `secure/media-tmp/kernel`).
pub(crate) const MEDIA_ROOT_DIR: &str = "media-tmp";
const SHELL_DIR: &str = "shell";
const DRAFTS_DIR: &str = "drafts";
const RECEIVED_DIR: &str = "received";

/// Thumbnail long edge handed to the chat list.
pub(crate) const PREVIEW_MAX_EDGE: u32 = 320;
/// Outgoing JPEG long edge and quality (Android parity).
pub(crate) const JPEG_MAX_EDGE: u32 = 1600;
pub(crate) const JPEG_QUALITY: f64 = 0.8;
/// Hard recorder limit; the UI's own timer is only a display concern.
pub(crate) const MAX_RECORD_MS: u64 = 60_000;
/// Shared plaintext limit for one media object, matching the kernel's
/// `MAX_PLAINTEXT_BYTES` and the media contract.
pub(crate) const MAX_PLAINTEXT_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickedImage {
    pub path: String,
    pub preview_path: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
}

impl PickedImage {
    pub fn into_tuple(self) -> (String, String, String, u32, u32) {
        (
            self.path,
            self.preview_path,
            self.mime,
            self.width,
            self.height,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recording {
    pub path: String,
    pub mime: String,
    pub duration_ms: u64,
    pub size_bytes: u64,
}

impl Recording {
    pub fn into_tuple(self) -> (String, String, u64, u64) {
        (self.path, self.mime, self.duration_ms, self.size_bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageFile {
    pub path: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
}

impl ImageFile {
    pub fn into_tuple(self) -> (String, String, u32, u32, u64) {
        (
            self.path,
            self.mime,
            self.width,
            self.height,
            self.size_bytes,
        )
    }
}

pub(crate) fn shell_root(data_dir: &Path) -> PathBuf {
    data_dir
        .join(crate::storage::SECURE_DIR)
        .join(MEDIA_ROOT_DIR)
        .join(SHELL_DIR)
}

pub(crate) fn drafts_dir(data_dir: &Path) -> PathBuf {
    shell_root(data_dir).join(DRAFTS_DIR)
}

pub(crate) fn received_dir(data_dir: &Path) -> PathBuf {
    shell_root(data_dir).join(RECEIVED_DIR)
}

/// Creates the shell media dirs. On iOS they inherit the `secure` directory's
/// `NSFileProtectionComplete`; each file is additionally tagged on creation.
pub(crate) fn ensure_dirs(data_dir: &Path) -> Result<(), CommandError> {
    for dir in [drafts_dir(data_dir), received_dir(data_dir)] {
        std::fs::create_dir_all(&dir).map_err(|_| error::internal())?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageFormat {
    Jpeg,
    Png,
    Webp,
}

impl ImageFormat {
    pub(crate) const fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }

    pub(crate) const fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
        }
    }
}

/// Sniffs JPEG/PNG/WebP by magic bytes; anything else is unsupported.
pub(crate) fn sniff(header: &[u8]) -> Option<ImageFormat> {
    if header.len() >= 3 && header[0] == 0xFF && header[1] == 0xD8 {
        return Some(ImageFormat::Jpeg);
    }
    if header.len() >= 8 && header[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(ImageFormat::Png);
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    None
}

/// Rejects a caller-supplied path that is not a file the shell itself staged
/// inside `drafts/`; arbitrary storage must never reach the converter.
pub(crate) fn checked_draft_path(data_dir: &Path, wanted: &str) -> Result<PathBuf, CommandError> {
    let base = std::fs::canonicalize(drafts_dir(data_dir)).map_err(|_| error::internal())?;
    let source = std::fs::canonicalize(wanted).map_err(|_| error::invalid_input())?;
    if source.is_file() && source.starts_with(&base) {
        Ok(source)
    } else {
        Err(error::invalid_input())
    }
}

/// `None` means the user cancelled the picker; a platform failure is `Err`.
pub fn pick_image(data_dir: &Path, source: &str) -> Result<Option<PickedImage>, CommandError> {
    if source != "library" && source != "camera" {
        return Err(error::invalid_input());
    }
    ensure_dirs(data_dir)?;
    imp::pick_image(data_dir, source)
}

/// Library multi-select. Successful picks keep the selection order; `usize`
/// is the number of items that could not be read. Camera is rejected.
pub fn pick_images(
    data_dir: &Path,
    source: &str,
) -> Result<(Vec<PickedImage>, usize), CommandError> {
    if source != "library" {
        return Err(error::invalid_input());
    }
    ensure_dirs(data_dir)?;
    imp::pick_images(data_dir)
}

pub fn image_to_jpeg(data_dir: &Path, path: &str) -> Result<ImageFile, CommandError> {
    ensure_dirs(data_dir)?;
    let source = checked_draft_path(data_dir, path)?;
    let file = imp::image_to_jpeg(data_dir, &source, JPEG_MAX_EDGE, JPEG_QUALITY)?;
    if file.size_bytes > MAX_PLAINTEXT_BYTES {
        let _ = std::fs::remove_file(&file.path);
        return Err(error::media_too_large());
    }
    Ok(file)
}

pub fn record_start(data_dir: &Path) -> Result<(), CommandError> {
    ensure_dirs(data_dir)?;
    imp::record_start(data_dir)
}

pub fn record_stop() -> Result<Recording, CommandError> {
    let recording = imp::record_stop()?;
    if recording.size_bytes > MAX_PLAINTEXT_BYTES {
        let _ = std::fs::remove_file(&recording.path);
        return Err(error::media_too_large());
    }
    Ok(recording)
}

pub fn record_cancel() -> Result<(), CommandError> {
    imp::record_cancel()
}

/// Deletes every unfinished draft; returns how many files were removed.
/// Received display copies are untouched.
pub fn cleanup_temp(data_dir: &Path) -> Result<u32, CommandError> {
    let _ = imp::record_cancel();
    remove_files(&drafts_dir(data_dir))
}

/// Deletes only the received display copies (a regenerable view cache); drafts
/// are kept. Logout only. Exception: a recording still in progress is
/// cancelled and its unsaved partial file is discarded; completed drafts stay.
pub fn cleanup_received(data_dir: &Path) -> Result<u32, CommandError> {
    // A recorder still running would write a draft after logout.
    let _ = imp::record_cancel();
    remove_files(&received_dir(data_dir))
}

/// Deletes drafts and received display copies; lock/fail-closed/startup/exit
/// only.
pub fn cleanup_all(data_dir: &Path) -> Result<u32, CommandError> {
    let _ = imp::record_cancel();
    Ok(remove_files(&drafts_dir(data_dir))? + remove_files(&received_dir(data_dir))?)
}

/// Best-effort cleanup for lock/fail-closed/startup/exit paths where an error
/// has nowhere to go.
pub(crate) fn cleanup_all_best_effort(data_dir: &Path) {
    let _ = cleanup_all(data_dir);
}

/// Best-effort received-only cleanup for the logout path.
pub(crate) fn cleanup_received_best_effort(data_dir: &Path) {
    let _ = cleanup_received(data_dir);
}

fn remove_files(dir: &Path) -> Result<u32, CommandError> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        // A missing dir simply holds nothing.
        Err(_) => return Ok(0),
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        if entry.path().is_file() && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// A collision-free path inside `dir`; the shell never overwrites a draft.
pub(crate) fn unique_path(dir: &Path, prefix: &str, extension: &str) -> PathBuf {
    let suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let mut sequence = 0u32;
    loop {
        let name = if sequence == 0 {
            format!("{prefix}-{suffix}.{extension}")
        } else {
            format!("{prefix}-{suffix}-{sequence}.{extension}")
        };
        let candidate = dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
        sequence += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "keel-ios-media-{tag}-{}-{}",
            std::process::id(),
            unique_path(Path::new("/tmp"), "n", "x")
                .file_name()
                .unwrap()
                .to_string_lossy()
        ));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    #[test]
    fn plaintext_limit_matches_the_contract() {
        assert_eq!(MAX_PLAINTEXT_BYTES, 10 * 1024 * 1024);
        assert_eq!(MAX_RECORD_MS, 60_000);
    }

    #[test]
    fn magic_bytes_identify_the_three_supported_formats() {
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(ImageFormat::Jpeg));
        assert_eq!(
            sniff(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            Some(ImageFormat::Png)
        );
        let mut webp = *b"RIFF\0\0\0\0WEBP";
        webp[4] = 1;
        assert_eq!(sniff(&webp), Some(ImageFormat::Webp));
        assert_eq!(sniff(b"GIF89a......"), None);
        assert_eq!(sniff(&[0xFF]), None);
    }

    #[test]
    fn tuples_keep_the_bridge_order() {
        let picked = PickedImage {
            path: "/tmp/a.jpg".into(),
            preview_path: "/tmp/p.jpg".into(),
            mime: "image/jpeg".into(),
            width: 1600,
            height: 1200,
        };
        assert_eq!(picked.into_tuple().3, 1600);
        let recording = Recording {
            path: "/tmp/voice.m4a".into(),
            mime: VOICE_MIME_M4A.into(),
            duration_ms: 4200,
            size_bytes: 68_000,
        };
        assert_eq!(recording.into_tuple().3, 68_000);
        let image = ImageFile {
            path: "/tmp/send.jpg".into(),
            mime: "image/jpeg".into(),
            width: 1200,
            height: 900,
            size_bytes: 30_000,
        };
        assert_eq!(image.into_tuple().2, 1200);
    }

    #[test]
    fn cleanup_counts_files_and_ignores_missing_dirs() {
        let root = temp_root("cleanup");
        assert_eq!(
            cleanup_temp(&root).unwrap(),
            0,
            "missing dirs remove nothing"
        );
        ensure_dirs(&root).unwrap();
        std::fs::write(drafts_dir(&root).join("a"), b"x").unwrap();
        std::fs::write(received_dir(&root).join("b"), b"y").unwrap();
        assert_eq!(cleanup_temp(&root).unwrap(), 1);
        assert_eq!(cleanup_all(&root).unwrap(), 1);
        assert_eq!(cleanup_all(&root).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_received_keeps_drafts() {
        let root = temp_root("received");
        ensure_dirs(&root).unwrap();
        std::fs::write(drafts_dir(&root).join("draft"), b"d").unwrap();
        std::fs::write(received_dir(&root).join("view"), b"v").unwrap();
        assert_eq!(cleanup_received(&root).unwrap(), 1);
        assert!(drafts_dir(&root).join("draft").exists(), "drafts stay");
        assert!(
            !received_dir(&root).join("view").exists(),
            "the view cache goes"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lock_cleanup_still_removes_drafts_and_received() {
        let root = temp_root("lock");
        ensure_dirs(&root).unwrap();
        std::fs::write(drafts_dir(&root).join("draft"), b"d").unwrap();
        std::fs::write(received_dir(&root).join("view"), b"v").unwrap();
        assert_eq!(cleanup_all(&root).unwrap(), 2);
        assert!(!drafts_dir(&root).join("draft").exists());
        assert!(!received_dir(&root).join("view").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn draft_paths_must_stay_inside_the_shell_dir() {
        let root = temp_root("check");
        ensure_dirs(&root).unwrap();
        let inside = drafts_dir(&root).join("ok.jpg");
        std::fs::write(&inside, b"jpeg").unwrap();
        assert!(checked_draft_path(&root, inside.to_str().unwrap()).is_ok());
        let outside = root.join("outside.jpg");
        std::fs::write(&outside, b"jpeg").unwrap();
        assert_eq!(
            checked_draft_path(&root, outside.to_str().unwrap())
                .unwrap_err()
                .code,
            keel_contracts::error::ErrorCode::InvalidInput
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pick_images_rejects_non_library_sources() {
        let root = temp_root("pick-source");
        let error = pick_images(&root, "camera").unwrap_err();
        assert_eq!(
            error.code,
            keel_contracts::error::ErrorCode::InvalidInput
        );
        assert!(!root.exists(), "rejected before any directory work");
    }
}
