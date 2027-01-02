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

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::Duration;

use keel_contracts::error::CommandError;
use keel_session::StorageGate;

use crate::error;

enum MediaSessionRequest {
    SetActive {
        active: bool,
        reply: Option<mpsc::Sender<bool>>,
    },
}

/// Host-testable serial worker for recording-session activation/deactivation.
/// The iOS implementation supplies the AVAudioSession executor; all ops stay
/// FIFO on one background thread so a failed/timed-out start can enqueue a
/// deactivate behind the pending activation.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone)]
pub(crate) struct MediaSessionWorker {
    sender: mpsc::Sender<MediaSessionRequest>,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl MediaSessionWorker {
    pub(crate) fn start(
        run: impl Fn(bool) -> bool + Send + 'static,
    ) -> Option<Self> {
        let (sender, receiver) = mpsc::channel::<MediaSessionRequest>();
        let spawned = std::thread::Builder::new()
            .name("keel-media-session".to_string())
            .spawn(move || {
                while let Ok(request) = receiver.recv() {
                    match request {
                        MediaSessionRequest::SetActive { active, reply } => {
                            let ok = run(active);
                            if let Some(reply) = reply {
                                let _ = reply.send(ok);
                            }
                        }
                    }
                }
            });
        spawned.ok().map(|_| Self { sender })
    }

    /// Enqueues a best-effort deactivate without blocking; false when the
    /// worker thread is gone.
    pub(crate) fn set_active(&self, active: bool) -> bool {
        self.sender
            .send(MediaSessionRequest::SetActive { active, reply: None })
            .is_ok()
    }

    /// Enqueues an activation and waits up to `timeout` for its result. None
    /// means the worker channel is gone; Some(false) includes timeout.
    pub(crate) fn set_active_wait(&self, active: bool, timeout: Duration) -> Option<bool> {
        let (reply, result) = mpsc::channel();
        self.sender
            .send(MediaSessionRequest::SetActive {
                active,
                reply: Some(reply),
            })
            .ok()?;
        Some(result.recv_timeout(timeout).unwrap_or(false))
    }
}

pub(crate) mod cache;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) mod recorder;

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
mod picker_guard;

#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
mod phpicker;
#[cfg(not(target_os = "ios"))]
mod stub;

mod library;

#[cfg(target_os = "ios")]
use ios as imp;
#[cfg(not(target_os = "ios"))]
use stub as imp;

pub(crate) const VOICE_MIME_M4A: &str = "audio/mp4";

/// Single source for the received display-cache extension mapping: the
/// filename writer and the expiry cleanup whitelist both derive from this
/// table so a future MIME cannot be written without also being deletable.
pub(crate) const RECEIVED_MIME_EXTENSIONS: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("audio/mp4", "m4a"),
    ("audio/aac", "aac"),
];
pub(crate) const RECEIVED_FALLBACK_EXTENSION: &str = "bin";

pub(crate) fn mime_extension(mime: &str) -> &'static str {
    RECEIVED_MIME_EXTENSIONS
        .iter()
        .find_map(|(known, extension)| (*known == mime).then_some(*extension))
        .unwrap_or(RECEIVED_FALLBACK_EXTENSION)
}

pub(crate) fn received_extension_whitelist() -> Vec<&'static str> {
    let mut extensions: Vec<&'static str> = RECEIVED_MIME_EXTENSIONS
        .iter()
        .map(|(_, extension)| *extension)
        .collect();
    extensions.push(RECEIVED_FALLBACK_EXTENSION);
    extensions.sort_unstable();
    extensions.dedup();
    extensions
}

/// Same filename component sanitization used by `received_file_name` and the
/// exact-name expiry cleanup: anything outside ASCII alphanumeric/`-`/`_`
/// becomes `_`.
pub(crate) fn safe_media_component(media_id: &str) -> String {
    media_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Per-service, per-media lock shared by shell adopt and expiry received
/// cleanup. Weak entries let unused locks collapse once nobody holds them.
#[derive(Default)]
pub(crate) struct ReceivedLocks {
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl ReceivedLocks {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn lock_for(&self, media_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(lock) = locks.get(media_id).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, weak| weak.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(media_id.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

/// Deletes the received copies for each media id after a `messages-expired`
/// event or a committed local conversation delete, taking the same per-media
/// lock as shell adopt so the two orderings either reject adopt (unlink first)
/// or remove the adopted file (adopt first). Runs off the event-emission and
/// command paths; never panics or logs paths.
pub(crate) fn cleanup_received_media_ids(
    data_dir: &Path,
    locks: &ReceivedLocks,
    media_ids: &[String],
) -> u32 {
    let mut removed = 0u32;
    for media_id in media_ids {
        let lock = locks.lock_for(media_id);
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        removed = removed.saturating_add(cache::cleanup_received_media(data_dir, media_id));
    }
    removed
}

/// Spawns the shell received-copy cleanup on a background thread. The
/// per-media locks serialize it with adopt and other cleanups; cleanup is best
/// effort and never flips an already committed command.
pub(crate) fn spawn_received_cleanup(
    data_dir: PathBuf,
    locks: Arc<ReceivedLocks>,
    media_ids: Vec<String>,
) {
    if media_ids.is_empty() {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("received-expiry-cleanup".to_owned())
        .spawn(move || {
            let _removed = cleanup_received_media_ids(&data_dir, &locks, &media_ids);
        });
    if spawned.is_err() {
        crate::core::log_warn("received cleanup thread could not start");
    }
}

/// Shared media root, relative to the app data dir (the kernel's db lives in
/// `secure/`, so its temp dir is `secure/media-tmp/kernel`).
pub(crate) const MEDIA_ROOT_DIR: &str = "media-tmp";
const SHELL_DIR: &str = "shell";
const DRAFTS_DIR: &str = "drafts";
const RECEIVED_DIR: &str = "received";
const LIBRARY_DIR: &str = "library";
const LIBRARY_THUMBS_DIR: &str = "thumbs";
const LIBRARY_PREVIEWS_DIR: &str = "previews";

/// Thumbnail long edge handed to the chat list.
pub(crate) const PREVIEW_MAX_EDGE: u32 = 320;
/// Outgoing JPEG long edge and quality (Android parity).
pub(crate) const JPEG_MAX_EDGE: u32 = 1600;
pub(crate) const JPEG_QUALITY: f64 = 0.8;
/// The picker's "Original" toggle keeps full resolution at this quality.
pub(crate) const ORIGINAL_JPEG_QUALITY: f64 = 0.95;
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
    /// Display filename from the picker (C-17); metadata only, never a path
    /// component, log field or upload field.
    pub filename: Option<String>,
}

/// One device album for the in-app photo picker; `count` is the image count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryAlbum {
    pub id: String,
    pub name: String,
    pub count: u32,
}

impl LibraryAlbum {
    pub fn into_tuple(self) -> (String, String, u32) {
        (self.id, self.name, self.count)
    }
}

/// One library image in the picker grid; `thumb_path` is a cached JPEG.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryItem {
    pub id: String,
    pub thumb_path: String,
    pub width: u32,
    pub height: u32,
    pub taken_at: u64,
}

impl LibraryItem {
    pub fn into_tuple(self) -> (String, String, u32, u32, u64) {
        (self.id, self.thumb_path, self.width, self.height, self.taken_at)
    }
}

impl PickedImage {
    pub fn into_tuple(self) -> (String, String, String, u32, u32, Option<String>) {
        (
            self.path,
            self.preview_path,
            self.mime,
            self.width,
            self.height,
            self.filename,
        )
    }
}

/// Chooses the display filename returned to the UI: the provider's suggested
/// name first, then the file representation's own name; missing/empty/
/// whitespace-only values collapse to `None`. When the suggested name has no
/// extension but the file representation has a valid ASCII extension
/// (1..=8 alphanumeric chars, lowercased), that extension is appended so names
/// such as `holiday photo` become `holiday photo.jpg`. This is display metadata
/// only and must not feed any draft path, log or upload field.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn display_filename(
    suggested: Option<&str>,
    file_name: Option<&str>,
) -> Option<String> {
    let suggested = suggested.map(str::trim).filter(|name| !name.is_empty());
    let file_name = file_name.map(str::trim).filter(|name| !name.is_empty());
    match (suggested, file_name) {
        (Some(suggested), Some(file_name)) => {
            if Path::new(suggested)
                .extension()
                .is_some_and(|extension| !extension.is_empty())
            {
                return Some(suggested.to_owned());
            }
            match display_extension(file_name) {
                Some(extension) => Some(format!("{suggested}.{extension}")),
                None => Some(suggested.to_owned()),
            }
        }
        (Some(suggested), None) => Some(suggested.to_owned()),
        (None, Some(file_name)) => Some(file_name.to_owned()),
        (None, None) => None,
    }
}

/// Valid display extension from a file representation name: 1..=8 ASCII
/// alphanumeric chars, lowercased. Anything else is not appended.
fn display_extension(file_name: &str) -> Option<String> {
    let extension = Path::new(file_name).extension()?.to_str()?;
    if extension.is_empty()
        || extension.len() > 8
        || !extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return None;
    }
    Some(extension.to_ascii_lowercase())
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

/// Regenerable picker caches: grid thumbnails and preview-screen copies.
/// Cleared on lock/logout/exit like the received display cache.
pub(crate) fn library_thumbs_dir(data_dir: &Path) -> PathBuf {
    shell_root(data_dir).join(LIBRARY_DIR).join(LIBRARY_THUMBS_DIR)
}

pub(crate) fn library_previews_dir(data_dir: &Path) -> PathBuf {
    shell_root(data_dir).join(LIBRARY_DIR).join(LIBRARY_PREVIEWS_DIR)
}

/// Stable short key for a library asset id; used only in cache file names.
pub(crate) fn library_key(id: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Creates the shell media dirs. On iOS they inherit the `secure` directory's
/// `NSFileProtectionComplete`; each file is additionally tagged on creation.
pub(crate) fn ensure_dirs(data_dir: &Path) -> Result<(), CommandError> {
    for dir in [
        drafts_dir(data_dir),
        received_dir(data_dir),
        library_thumbs_dir(data_dir),
        library_previews_dir(data_dir),
    ] {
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
pub fn pick_image(
    data_dir: &Path,
    gate: &StorageGate,
    source: &str,
) -> Result<Option<PickedImage>, CommandError> {
    if source != "library" && source != "camera" {
        return Err(error::invalid_input());
    }
    ensure_dirs(data_dir)?;
    imp::pick_image(data_dir, gate, source)
}

/// Library multi-select. Successful picks keep the selection order; `usize`
/// is the number of items that could not be read. Camera is rejected.
pub fn pick_images(
    data_dir: &Path,
    gate: Arc<StorageGate>,
    source: &str,
) -> Result<(Vec<PickedImage>, usize), CommandError> {
    if source != "library" {
        return Err(error::invalid_input());
    }
    ensure_dirs(data_dir)?;
    imp::pick_images(data_dir, gate)
}

/// Device albums for the in-app picker; first use may prompt for access.
pub fn library_albums(
    data_dir: &Path,
    gate: &StorageGate,
) -> Result<Vec<LibraryAlbum>, CommandError> {
    ensure_dirs(data_dir)?;
    library::albums(data_dir, gate)
}

/// One page of library photos, newest first. `album_id` "" means all recent
/// photos. Returns `(items, total, has_more)`.
pub fn library_list(
    data_dir: &Path,
    gate: &StorageGate,
    album_id: &str,
    offset: u32,
    limit: u32,
) -> Result<(Vec<LibraryItem>, u32, bool), CommandError> {
    ensure_dirs(data_dir)?;
    let limit = limit.clamp(1, 200);
    library::list(data_dir, gate, album_id, offset, limit)
}

/// Cached larger preview path for the picker preview screen.
pub fn library_preview(
    data_dir: &Path,
    gate: &StorageGate,
    id: &str,
) -> Result<String, CommandError> {
    ensure_dirs(data_dir)?;
    library::preview(data_dir, gate, id)
}

/// Copies the selected library items into drafts in selection order.
pub fn library_import(
    data_dir: &Path,
    gate: &StorageGate,
    ids: &[String],
) -> Result<(Vec<PickedImage>, u32), CommandError> {
    ensure_dirs(data_dir)?;
    library::import(data_dir, gate, ids)
}

pub fn image_to_jpeg(
    data_dir: &Path,
    gate: &StorageGate,
    path: &str,
    original: bool,
) -> Result<ImageFile, CommandError> {
    ensure_dirs(data_dir)?;
    let source = checked_draft_path(data_dir, path)?;
    let (max_edge, quality) = if original {
        (None, ORIGINAL_JPEG_QUALITY)
    } else {
        (Some(JPEG_MAX_EDGE), JPEG_QUALITY)
    };
    let file = imp::image_to_jpeg(data_dir, gate, &source, max_edge, quality)?;
    if file.size_bytes > MAX_PLAINTEXT_BYTES {
        let _ = std::fs::remove_file(&file.path);
        return Err(error::media_too_large());
    }
    Ok(file)
}

pub fn record_start(data_dir: &Path, gate: &StorageGate) -> Result<(), CommandError> {
    ensure_dirs(data_dir)?;
    imp::record_start(data_dir, gate)
}

pub fn record_stop(gate: &StorageGate) -> Result<Recording, CommandError> {
    let recording = imp::record_stop(gate)?;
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
    Ok(remove_files(&received_dir(data_dir))?
        + remove_files(&library_thumbs_dir(data_dir))?
        + remove_files(&library_previews_dir(data_dir))?)
}

/// Deletes drafts and received display copies; lock/fail-closed/startup/exit
/// only.
pub fn cleanup_all(data_dir: &Path) -> Result<u32, CommandError> {
    let _ = imp::record_cancel();
    Ok(remove_files(&drafts_dir(data_dir))?
        + remove_files(&received_dir(data_dir))?
        + remove_files(&library_thumbs_dir(data_dir))?
        + remove_files(&library_previews_dir(data_dir))?)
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

// ---- storage fence (design §5.3④, P1b-1b) --------------------------------

/// Captures the fence epoch before a draft write or a long capture. Fails
/// closed when the fence refuses (an erase is latched), so no plaintext is
/// created against a vault that is being destroyed.
pub(crate) fn capture_storage_epoch(gate: &StorageGate) -> Result<u64, CommandError> {
    gate.read()
        .map(|guard| guard.epoch())
        .map_err(|_| error::internal())
}

/// Two-phase draft write, mirroring the kernel's `adopt_downloaded`: capture
/// the epoch, let the caller write a private staging file, then rename it to
/// `target` only while a read guard confirms the epoch never moved. A moved
/// epoch (erase/lock won the race) or a failed rename removes both the
/// staging file and `target` and fails closed.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn adopt_staged<T>(
    gate: &StorageGate,
    drafts: &Path,
    target: &Path,
    write: impl FnOnce(&Path) -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    let expected = capture_storage_epoch(gate)?;
    let staged = unique_path(drafts, "stage", "part");
    let written = match write(&staged) {
        Ok(written) => written,
        Err(failure) => {
            let _ = std::fs::remove_file(&staged);
            return Err(failure);
        }
    };
    let guard = match gate.read() {
        Ok(guard) => guard,
        Err(_) => {
            let _ = std::fs::remove_file(&staged);
            let _ = std::fs::remove_file(target);
            return Err(error::internal());
        }
    };
    if guard.check_epoch(expected).is_err() {
        let _ = std::fs::remove_file(&staged);
        let _ = std::fs::remove_file(target);
        return Err(error::internal());
    }
    if std::fs::rename(&staged, target).is_err() {
        let _ = std::fs::remove_file(&staged);
        let _ = std::fs::remove_file(target);
        return Err(error::internal());
    }
    drop(guard);
    Ok(written)
}

/// Voice stop/commit check: the epoch captured at record start must still be
/// current. The recorder holds no lease while recording (up to 60 s), so the
/// stop path is the commit point; the caller deletes the file and fails
/// closed when this errors.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn check_recording_epoch(
    gate: &StorageGate,
    expected: u64,
) -> Result<(), CommandError> {
    let guard = gate.read().map_err(|_| error::internal())?;
    guard
        .check_epoch(expected)
        .map(|_| ())
        .map_err(|_| error::internal())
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
            filename: Some("holiday.jpg".into()),
        };
        let tuple = picked.into_tuple();
        assert_eq!(tuple.2, "image/jpeg");
        assert_eq!(tuple.3, 1600);
        assert_eq!(tuple.4, 1200);
        assert_eq!(tuple.5.as_deref(), Some("holiday.jpg"));
        let camera = PickedImage {
            path: "/tmp/c.jpg".into(),
            preview_path: "/tmp/cp.jpg".into(),
            mime: "image/jpeg".into(),
            width: 1600,
            height: 1200,
            filename: None,
        };
        assert_eq!(camera.into_tuple().5, None);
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
    fn display_filename_prefers_suggested_then_file_name() {
        assert_eq!(
            display_filename(Some("suggested.jpg"), Some("file.jpg")).as_deref(),
            Some("suggested.jpg")
        );
        assert_eq!(
            display_filename(None, Some("file.jpg")).as_deref(),
            Some("file.jpg")
        );
        assert_eq!(
            display_filename(Some("  "), Some("file.jpg")).as_deref(),
            Some("file.jpg")
        );
        assert_eq!(display_filename(None, None), None);
        assert_eq!(display_filename(Some(""), Some("   ")), None);
        assert_eq!(display_filename(Some("\t\n"), Some("")), None);
        assert_eq!(
            display_filename(Some("  trimmed.jpg  "), None).as_deref(),
            Some("trimmed.jpg")
        );
    }

    #[test]
    fn display_filename_appends_missing_extension_from_file_name() {
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010.JPG")).as_deref(),
            Some("holiday photo.jpg")
        );
        assert_eq!(
            display_filename(Some("  holiday photo  "), Some(" IMG_0010.HeIc ")).as_deref(),
            Some("holiday photo.heic")
        );
        // Suggested already carries an extension: keep it untouched.
        assert_eq!(
            display_filename(Some("holiday.png"), Some("IMG_0010.JPG")).as_deref(),
            Some("holiday.png")
        );
        assert_eq!(
            display_filename(Some("Holiday.JPG"), Some("IMG_0010.png")).as_deref(),
            Some("Holiday.JPG")
        );
        // Missing or invalid file_name extensions leave the suggested name as-is.
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010")).as_deref(),
            Some("holiday photo")
        );
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010.JPEGXXXXX")).as_deref(),
            Some("holiday photo")
        );
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010.图片")).as_deref(),
            Some("holiday photo")
        );
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010.a-b")).as_deref(),
            Some("holiday photo")
        );
        assert_eq!(
            display_filename(Some("holiday photo"), Some("IMG_0010.")).as_deref(),
            Some("holiday photo")
        );
        // Empty suggested keeps the existing trimmed file_name fallback,
        // including its original extension case.
        assert_eq!(
            display_filename(Some("   "), Some("  IMG_0010.JPG  ")).as_deref(),
            Some("IMG_0010.JPG")
        );
        assert_eq!(display_filename(Some(""), Some("   ")), None);
    }

    #[test]
    fn multi_select_extension_completion_is_independent_per_pick() {
        let picks = vec![
            PickedImage {
                path: "/tmp/1.jpg".into(),
                preview_path: "/tmp/1p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 10,
                height: 10,
                filename: display_filename(Some("first"), Some("IMG_0001.JPG")),
            },
            PickedImage {
                path: "/tmp/2.jpg".into(),
                preview_path: "/tmp/2p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 20,
                height: 20,
                filename: display_filename(Some("second.png"), Some("IMG_0002.JPG")),
            },
            PickedImage {
                path: "/tmp/3.jpg".into(),
                preview_path: "/tmp/3p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 30,
                height: 30,
                filename: display_filename(None, Some("  third.webp ")),
            },
            PickedImage {
                path: "/tmp/4.jpg".into(),
                preview_path: "/tmp/4p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 40,
                height: 40,
                filename: display_filename(Some("  "), None),
            },
        ];
        let tuples: Vec<_> = picks.into_iter().map(PickedImage::into_tuple).collect();
        assert_eq!(tuples[0].5.as_deref(), Some("first.jpg"));
        assert_eq!(tuples[1].5.as_deref(), Some("second.png"));
        assert_eq!(tuples[2].5.as_deref(), Some("third.webp"));
        assert_eq!(tuples[3].5, None);
    }

    #[test]
    fn multi_select_keeps_each_picks_own_filename() {
        let picks = vec![
            PickedImage {
                path: "/tmp/1.jpg".into(),
                preview_path: "/tmp/1p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 10,
                height: 10,
                filename: display_filename(Some("first.jpg"), None),
            },
            PickedImage {
                path: "/tmp/2.jpg".into(),
                preview_path: "/tmp/2p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 20,
                height: 20,
                filename: display_filename(None, Some("second.png")),
            },
            PickedImage {
                path: "/tmp/3.jpg".into(),
                preview_path: "/tmp/3p.jpg".into(),
                mime: "image/jpeg".into(),
                width: 30,
                height: 30,
                filename: display_filename(None, None),
            },
        ];
        let tuples: Vec<_> = picks.into_iter().map(PickedImage::into_tuple).collect();
        assert_eq!(tuples[0].5.as_deref(), Some("first.jpg"));
        assert_eq!(tuples[1].5.as_deref(), Some("second.png"));
        assert_eq!(tuples[2].5, None);
        assert_eq!(tuples[0].0, "/tmp/1.jpg");
        assert_eq!(tuples[1].0, "/tmp/2.jpg");
        assert_eq!(tuples[2].0, "/tmp/3.jpg");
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
    fn cleanup_clears_library_picker_caches() {
        let root = temp_root("library-cache");
        ensure_dirs(&root).unwrap();
        std::fs::write(library_thumbs_dir(&root).join("thumb-a.jpg"), b"t").unwrap();
        std::fs::write(library_previews_dir(&root).join("preview-a.jpg"), b"p").unwrap();
        assert_eq!(cleanup_received(&root).unwrap(), 2);
        assert!(file_names(&library_thumbs_dir(&root)).is_empty());
        assert!(file_names(&library_previews_dir(&root)).is_empty());

        std::fs::write(library_thumbs_dir(&root).join("thumb-b.jpg"), b"t").unwrap();
        std::fs::write(library_previews_dir(&root).join("preview-b.jpg"), b"p").unwrap();
        assert_eq!(cleanup_all(&root).unwrap(), 2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn library_keys_are_stable_hex_and_avoid_raw_ids() {
        let key = library_key("L0/001,asset-id");
        assert_eq!(key, "fac6d3311ce4a379");
        assert_eq!(key.len(), 16);
        assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(key, library_key("L0/001,asset-id"));
        assert_ne!(key, library_key("L0/001,asset-id-2"));
        assert!(!key.contains('/'));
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
    fn received_extension_whitelist_is_single_sourced_from_mime_extension() {
        use std::collections::HashSet;
        let expected: HashSet<&str> = ["aac", "bin", "jpg", "m4a", "png", "webp"]
            .into_iter()
            .collect();
        assert_eq!(
            received_extension_whitelist()
                .into_iter()
                .collect::<HashSet<_>>(),
            expected
        );
        let through_mapping: HashSet<&str> = [
            "image/jpeg",
            "image/png",
            "image/webp",
            "audio/mp4",
            "audio/aac",
            "application/pdf",
        ]
        .into_iter()
        .map(mime_extension)
        .collect();
        assert_eq!(through_mapping, expected);
        assert_eq!(mime_extension("audio/aac"), "aac");
        assert_eq!(mime_extension("unknown/type"), "bin");
    }

    #[test]
    fn received_locks_are_shared_per_media_and_reclaimed_after_use() {
        let locks = ReceivedLocks::new();
        let first = locks.lock_for("media-1");
        assert_eq!(Arc::strong_count(&first), 1, "weak map must not hold a strong ref");
        let weak = Arc::downgrade(&first);
        let same = locks.lock_for("media-1");
        assert!(Arc::ptr_eq(&first, &same));
        assert_eq!(Arc::strong_count(&first), 2);
        let other = locks.lock_for("media-2");
        assert!(!Arc::ptr_eq(&first, &other));
        drop(same);
        drop(first);
        assert!(weak.upgrade().is_none(), "dropped lock must not stay pinned");
        assert!(
            locks.locks.lock().unwrap().contains_key("media-1"),
            "stale weak entry remains until the next lookup prunes it"
        );
        // Looking up another media prunes the dead entry; looking up media-1
        // again allocates a fresh lock rather than reviving the old one.
        drop(other);
        let _fresh_other = locks.lock_for("media-3");
        assert!(!locks.locks.lock().unwrap().contains_key("media-1"));
        assert!(!locks.locks.lock().unwrap().contains_key("media-2"));
        let recreated = locks.lock_for("media-1");
        assert!(weak.upgrade().is_none());
        assert_eq!(Arc::strong_count(&recreated), 1);
        let again = locks.lock_for("media-1");
        assert!(Arc::ptr_eq(&recreated, &again));
        assert_eq!(Arc::strong_count(&recreated), 2);
        drop(again);
        assert_eq!(Arc::strong_count(&recreated), 1);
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
        let error = pick_images(&root, test_gate(&root), "camera").unwrap_err();
        assert_eq!(
            error.code,
            keel_contracts::error::ErrorCode::InvalidInput
        );
        assert!(!root.exists(), "rejected before any directory work");
    }

    // ---- fence: draft writes vs erase (P1b-1b) ---------------------------

    fn test_gate(root: &Path) -> Arc<StorageGate> {
        Arc::new(StorageGate::new(root.to_path_buf()))
    }

    /// Names of the files present in `dir`; used to prove a staging file was
    /// removed rather than left for the next draft reader.
    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|entry| entry.path().is_file())
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn adopt_staged_commits_under_an_unchanged_epoch() {
        let root = temp_root("adopt-ok");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "import", "jpg");

        adopt_staged(&gate, &drafts, &target, |staged| {
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())
        })
        .expect("adopt");

        assert_eq!(std::fs::read(&target).unwrap(), b"jpeg");
        assert_eq!(
            file_names(&drafts),
            vec![target.file_name().unwrap().to_string_lossy().into_owned()],
            "no staging file survives a committed adopt"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_staged_abandons_when_the_epoch_moves_mid_write() {
        let root = temp_root("adopt-race");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "import", "jpg");

        // The write itself runs the erase's bump, exactly like a lock or an
        // account erase landing between the capture and the commit check.
        let result = adopt_staged(&gate, &drafts, &target, |staged| {
            let lease = gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
            drop(lease);
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!target.exists(), "the target never appears");
        assert!(
            file_names(&drafts).is_empty(),
            "the staging file is removed"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_staged_fails_closed_when_the_erase_is_latched() {
        let root = temp_root("adopt-latched");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "import", "jpg");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }

        let wrote = std::cell::Cell::new(false);
        let result = adopt_staged(&gate, &drafts, &target, |staged| {
            wrote.set(true);
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!wrote.get(), "no plaintext is written after the latch");
        assert!(!target.exists());
        assert!(file_names(&drafts).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_staged_removes_the_staging_file_when_the_write_fails() {
        let root = temp_root("adopt-write-fail");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "import", "jpg");

        // The closure never returns an `Ok` value, so the adopt's `T` has no
        // inference source; the annotation pins it.
        let result: Result<(), CommandError> = adopt_staged(&gate, &drafts, &target, |staged| {
            std::fs::write(staged, b"partial").map_err(|_| error::internal())?;
            Err(error::internal())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!target.exists());
        assert!(file_names(&drafts).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_staged_cleans_up_when_the_rename_fails() {
        let root = temp_root("adopt-rename-fail");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        // A target whose parent is missing makes the rename fail after the
        // write and the post-write epoch check, exercising the final cleanup
        // branch instead of the early ones.
        let target = drafts.join("missing-dir").join("import.jpg");

        let result = adopt_staged(&gate, &drafts, &target, |staged| {
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!target.exists(), "a failed rename never commits the target");
        assert!(
            file_names(&drafts).is_empty(),
            "the staging file is removed when the rename fails"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_staged_cleans_up_when_the_post_write_guard_is_refused() {
        let root = temp_root("adopt-guard-fail");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "import", "jpg");

        // The write lands, then an erase latches before the commit check: the
        // read guard taken afterwards must refuse and adopt must remove both
        // the staging file and any target.
        let result: Result<(), CommandError> = adopt_staged(&gate, &drafts, &target, |staged| {
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())?;
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
            drop(lease);
            Ok(())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!target.exists(), "the target never appears");
        assert!(
            file_names(&drafts).is_empty(),
            "the staging file is removed when the post-write guard refuses"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_stop_rejects_an_epoch_that_moved_during_the_take() {
        let root = temp_root("recording-epoch");
        let gate = test_gate(&root);
        let captured = capture_storage_epoch(&gate).expect("capture");
        // The unchanged epoch still commits: nothing erased during the take.
        check_recording_epoch(&gate, captured).expect("current epoch");

        // A lock/erase during the recording bumps the epoch; the stop path
        // must refuse the file instead of adopting it.
        let lease = gate.maintenance_lease().expect("lease");
        lease.bump_epoch();
        drop(lease);
        assert_eq!(
            check_recording_epoch(&gate, captured).unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_stop_fails_closed_when_the_erase_is_latched() {
        let root = temp_root("recording-latched");
        let gate = test_gate(&root);
        let captured = capture_storage_epoch(&gate).expect("capture");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }
        assert_eq!(
            check_recording_epoch(&gate, captured).unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_adopt_abandons_when_the_epoch_moves_mid_write() {
        let root = temp_root("preview-race");
        ensure_dirs(&root).unwrap();
        let gate = test_gate(&root);
        let drafts = drafts_dir(&root);
        let target = unique_path(&drafts, "preview", "jpg");

        let result = adopt_staged(&gate, &drafts, &target, |staged| {
            let lease = gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
            drop(lease);
            std::fs::write(staged, b"jpeg").map_err(|_| error::internal())
        });

        assert_eq!(
            result.unwrap_err().code,
            keel_contracts::error::ErrorCode::Internal
        );
        assert!(!target.exists(), "no preview target appears");
        assert!(
            file_names(&drafts).is_empty(),
            "the preview staging file is removed"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Body of the first function whose signature contains `signature`, found
    /// by brace matching. The gate below asserts per entry, so a helper call
    /// that only exists elsewhere in the file cannot keep it green.
    fn function_body<'a>(source: &'a str, signature: &str) -> &'a str {
        let start = source
            .find(signature)
            .unwrap_or_else(|| panic!("missing {signature}"));
        let open = start + source[start..].find('{').expect("body opens");
        let mut depth = 0usize;
        for (offset, ch) in source[open..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &source[start..open + offset + 1];
                    }
                }
                _ => {}
            }
        }
        panic!("unbalanced body for {signature}")
    }

    /// The iOS writers are compiled out on the host, so this gate keeps them
    /// honest by source, per entry: dropping the helper from one function fails
    /// the assertion naming that file and signature, and reintroducing a
    /// direct draft write trips the second loop. Renaming a helper fails to
    /// compile regardless.
    #[test]
    fn every_shell_draft_writer_goes_through_the_fenced_helpers() {
        let ios = include_str!("ios.rs");
        let phpicker = include_str!("phpicker.rs");
        let library = include_str!("library.rs");
        assert_eq!(
            ios.matches("adopt_staged(").count(),
            4,
            "import_file, describe_drafted, pick_camera and image_to_jpeg adopt"
        );
        for (file, source, signature, helper) in [
            ("ios.rs", ios, "fn import_file(", "adopt_staged("),
            ("ios.rs", ios, "fn describe_drafted(", "adopt_staged("),
            ("ios.rs", ios, "fn pick_camera(", "adopt_staged("),
            ("ios.rs", ios, "fn image_to_jpeg(", "adopt_staged("),
            ("ios.rs", ios, "fn build_recorder(", "capture_storage_epoch("),
            ("ios.rs", ios, "fn record_stop(", "check_recording_epoch("),
            ("phpicker.rs", phpicker, "fn stage_file(", "adopt_staged("),
            ("library.rs", library, "fn ensure_thumbnail(", "adopt_staged("),
            ("library.rs", library, "fn stage_picked(", "adopt_staged("),
            ("library.rs", library, "fn preview(", "adopt_staged("),
        ] {
            let body = function_body(source, signature);
            assert!(
                body.contains(helper),
                "{file} {signature} no longer calls {helper}: the writer left the fence"
            );
        }
        for (name, source) in [
            ("ios.rs", ios),
            ("phpicker.rs", phpicker),
            ("library.rs", library),
        ] {
            assert!(
                !source.contains("std::fs::write(&target"),
                "{name} writes a draft target outside the fence"
            );
        }
    }

    /// Recording session activation/deactivation must stay serialized on the
    /// media background worker: failed/timeout starts enqueue a cleanup
    /// deactivate behind the pending activation, and main-thread deactivation
    /// never calls AVAudioSession directly.
    #[test]
    fn media_session_ops_are_serialized_and_timeout_cleans_up() {
        let ios = include_str!("ios.rs");
        let build = function_body(ios, "fn build_recorder(");
        let activation = build
            .find("if !set_session_active_off_main(true)")
            .expect("build_recorder routes activation through the worker");
        let cleanup = build[activation..]
            .find("deactivate_media_session();")
            .expect("failed activation queues a deactivate behind the worker");
        assert!(
            build[activation..].find("return Err(error::internal());").unwrap() > cleanup
        );
        let deactivate = function_body(ios, "fn deactivate_media_session(");
        assert!(deactivate.contains("media_session_worker()"));
        assert!(deactivate.contains(".set_active(false)"));
        assert!(deactivate.contains("std::thread::Builder::new()"));
        assert!(!deactivate.contains("deactivateWithOptions:"));
        assert!(!deactivate.contains("setActive_error"));
        let run = function_body(ios, "fn run_media_session_op(");
        assert!(run.contains("activateWithOptions:"));
        assert!(run.contains("deactivateWithOptions:"));
        assert!(run.contains("setActive_error(active)"));
        let stop = function_body(ios, "fn record_stop(");
        assert!(stop.contains("deactivate_media_session();"));
        let cancel = function_body(ios, "fn stop_and_remove(");
        assert!(cancel.contains("deactivate_media_session();"));
        assert_eq!(
            ios.matches("setActive_error(").count(),
            1,
            "only the background media session op may call synchronous setActive"
        );
    }

    #[test]
    fn media_session_worker_timeout_enqueues_deactivate_behind_pending_activation() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let log = Arc::new(Mutex::new(Vec::new()));
        let run_log = Arc::clone(&log);
        let release_slot = Mutex::new(Some(release_rx));
        let worker = MediaSessionWorker::start(move |active| {
            if active {
                let _ = entered_tx.send(());
                let release = release_slot
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take());
                if let Some(release) = release {
                    let _ = release.recv();
                }
            }
            run_log.lock().unwrap().push(active);
            active
        })
        .expect("media worker starts");

        let waiter = worker.clone();
        let wait = std::thread::spawn(move || {
            waiter.set_active_wait(true, Duration::from_millis(50))
        });
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("activation entered worker");
        // Caller times out while the activation is still running, then (as
        // build_recorder does on failure) enqueues cleanup deactivate.
        assert_eq!(wait.join().expect("waiter"), Some(false));
        assert!(worker.set_active(false));
        release_tx.send(()).expect("release activation");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while log.lock().unwrap().len() < 2 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(*log.lock().unwrap(), vec![true, false]);
    }

    /// The negative side of the gate above: no writer may write anywhere but
    /// the staging file. `write_jpeg` writes through `writeToFile_atomically`,
    /// so it is checked through its call sites instead of a path literal.
    /// A new iOS writer module must register its `fs::write(` count here.
    #[test]
    fn shell_draft_writes_never_target_a_committed_path() {
        let ios = include_str!("ios.rs");
        let phpicker = include_str!("phpicker.rs");
        let library = include_str!("library.rs");
        for (name, source) in [
            ("ios.rs", ios),
            ("phpicker.rs", phpicker),
            ("library.rs", library),
        ] {
            let writes = source.matches("std::fs::write(").count();
            assert_eq!(
                writes,
                source.matches("std::fs::write(staged").count(),
                "{name} writes a path other than its staging file"
            );
        }
        assert_eq!(
            ios.matches("write_jpeg(&image, staged").count(),
            3,
            "describe_drafted, pick_camera and image_to_jpeg write the staging file"
        );
        assert_eq!(
            ios.matches("write_jpeg(&image, ").count(),
            3,
            "no write_jpeg call targets a committed path"
        );
        let body = function_body(ios, "fn write_jpeg(");
        assert_eq!(
            ios.matches("writeToFile_atomically(&text, true)").count(),
            body.matches("writeToFile_atomically(&text, true)").count(),
            "writeToFile_atomically is confined to write_jpeg, which only gets staging paths"
        );
        assert!(
            !phpicker.contains("writeToFile_atomically("),
            "phpicker writes bytes with std::fs::write into the staging file only"
        );
    }
}
