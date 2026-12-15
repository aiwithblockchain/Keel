//! Media basics adapter: system picker/camera, audio recording and image
//! conversion for the Android shell.
//!
//! This layer only talks to the OS; nothing here sends messages or touches
//! the vault. It is deliberately separate from `core.rs` so batch 1b can wire
//! the messaging flow without changing the platform surface.
//!
//! Results leave this module as flat tuples because the shell crate has no
//! direct serde dependency (same convention as `PermissionInfo`); the TS
//! adapter in `client/android/src/media.ts` rebuilds the objects.

// The bridge parsers only run on Android; on a host build (stub) they exist
// for the unit tests, so dead-code analysis must not flag them.
#![cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use keel_contracts::error::CommandError;

use crate::error;

#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
mod stub;

/// Field separator used by the Kotlin bridge strings.
pub(crate) const SEP: char = '\u{1f}';

/// Voice clips are AAC in an MPEG-4 container (M4A).
pub const VOICE_MIME_M4A: &str = "audio/mp4";

/// Positional form the shell command layer hands to the TS adapter:
/// `(path, previewPath, mime, width, height)`.
pub type PickedMediaTuple = (String, String, String, u32, u32);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickedImage {
    pub path: String,
    pub preview_path: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
}

impl PickedImage {
    pub fn into_tuple(self) -> PickedMediaTuple {
        (
            self.path,
            self.preview_path,
            self.mime,
            self.width,
            self.height,
        )
    }
}

/// Ordered multi-select result; `failed` counts images whose read/copy failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickedImages {
    pub picks: Vec<PickedImage>,
    pub failed: u32,
}

impl PickedImages {
    pub fn into_tuple(self) -> (Vec<PickedMediaTuple>, u32) {
        (
            self.picks
                .into_iter()
                .map(PickedImage::into_tuple)
                .collect(),
            self.failed,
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

/// `None` means the user cancelled the picker; a platform failure is `Err`.
pub fn pick_image(source: &str) -> Result<Option<PickedImage>, CommandError> {
    match source {
        "library" | "camera" => {}
        _ => return Err(error::invalid_input()),
    }
    #[cfg(target_os = "android")]
    {
        android::pick_image(source)
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

/// Library multi-select; the camera and every other source stay on
/// {@link pick_image}. A cancel comes back as zero picks and zero failures.
pub fn pick_images(source: &str) -> Result<PickedImages, CommandError> {
    if source != "library" {
        return Err(error::invalid_input());
    }
    #[cfg(target_os = "android")]
    {
        android::pick_images()
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

pub fn record_start() -> Result<(), CommandError> {
    #[cfg(target_os = "android")]
    {
        android::record_start()
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

pub fn record_stop() -> Result<Recording, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::record_stop()
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

pub fn record_cancel() -> Result<(), CommandError> {
    #[cfg(target_os = "android")]
    {
        android::record_cancel()
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

pub fn image_to_jpeg(path: &str) -> Result<ImageFile, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::image_to_jpeg(path)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = path;
        stub::unsupported()
    }
}

/// Deletes every unfinished draft; returns how many files were removed.
/// Received display copies are untouched.
pub fn cleanup_temp() -> Result<u32, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::cleanup_temp()
    }
    #[cfg(all(test, not(target_os = "android")))]
    {
        test_recording::record(test_recording::CleanupKind::Temp);
        stub::unsupported()
    }
    #[cfg(all(not(target_os = "android"), not(test)))]
    {
        stub::unsupported()
    }
}

/// Deletes drafts and received display copies; lock/exit/startup/fail-closed
/// only.
pub fn cleanup_all() -> Result<u32, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::cleanup_all()
    }
    #[cfg(all(test, not(target_os = "android")))]
    {
        test_recording::record(test_recording::CleanupKind::All);
        Ok(0)
    }
    #[cfg(all(not(target_os = "android"), not(test)))]
    {
        stub::unsupported()
    }
}

/// Deletes received display copies only; explicit logout keeps drafts.
pub fn cleanup_received() -> Result<u32, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::cleanup_received()
    }
    #[cfg(all(test, not(target_os = "android")))]
    {
        test_recording::record(test_recording::CleanupKind::Received);
        Ok(0)
    }
    #[cfg(all(not(target_os = "android"), not(test)))]
    {
        stub::unsupported()
    }
}

/// App-private data root (Kotlin `Context.getDataDir()`). The kernel owns
/// `dataDir/media-tmp`; the shell writes its drafts into the same directory.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn data_dir() -> Result<std::path::PathBuf, CommandError> {
    #[cfg(target_os = "android")]
    {
        android::data_dir().map_err(|_| error::internal())
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

/// Best-effort cleanup for lock/exit/fail-closed paths where an error has
/// nowhere to go.
pub fn cleanup_all_best_effort() {
    let _ = cleanup_all();
}

/// Best-effort received-only cleanup for the explicit logout path.
pub fn cleanup_received_best_effort() {
    let _ = cleanup_received();
}

/// Received copies currently being materialized by `adopt_downloaded`: the
/// target is registered before the rename and released in `finally`, so the
/// IPC `cache_clear` never deletes a file while it is being adopted (design
/// §5.3④). Lock, logout, erase, exit and the startup sweep deliberately do
/// not consult this set — a received copy is regenerable and those paths
/// delete unconditionally.
static ACTIVE_RECEIVED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn active_received() -> &'static Mutex<HashSet<PathBuf>> {
    ACTIVE_RECEIVED.get_or_init(|| Mutex::new(HashSet::new()))
}

pub(crate) fn mark_received_active(path: &Path) {
    let mut active = active_received()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.insert(path.to_path_buf());
    if let Ok(canonical) = std::fs::canonicalize(path) {
        active.insert(canonical);
    }
}

pub(crate) fn mark_received_idle(path: &Path) {
    let mut active = active_received()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.remove(path);
    if let Ok(canonical) = std::fs::canonicalize(path) {
        active.remove(&canonical);
    }
}

/// Snapshot for the cache clear walk; taken once so the adopt path never
/// waits on a long enumeration holding the registry.
pub(crate) fn active_received_snapshot() -> HashSet<PathBuf> {
    active_received()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// RAII form of the adoption window: the target is unmarked on every exit
/// path, including an early `?` or a panic unwind (design §5.3④).
pub(crate) struct ReceivedActiveGuard {
    path: PathBuf,
}

impl ReceivedActiveGuard {
    pub(crate) fn new(path: &Path) -> Self {
        mark_received_active(path);
        Self {
            path: path.to_path_buf(),
        }
    }
}

impl Drop for ReceivedActiveGuard {
    fn drop(&mut self) {
        mark_received_idle(&self.path);
    }
}

/// Splits one `\u{1f}`-separated bridge reply.
pub(crate) fn fields(raw: &str) -> Vec<&str> {
    raw.split(SEP).collect()
}

fn take<'a>(parts: &mut std::vec::IntoIter<&'a str>) -> Result<&'a str, CommandError> {
    parts.next().ok_or_else(error::internal)
}

fn parse_u32(value: &str) -> Result<u32, CommandError> {
    value.parse().map_err(|_| error::internal())
}

fn parse_u64(value: &str) -> Result<u64, CommandError> {
    value.parse().map_err(|_| error::internal())
}

/// Decodes `OK|path|preview|mime|w|h`, `CANCEL`, or `FORMAT`.
pub(crate) fn parse_picked_image(raw: &str) -> Result<Option<PickedImage>, CommandError> {
    let mut parts = fields(raw).into_iter();
    match take(&mut parts)? {
        "OK" => {
            let path = take(&mut parts)?.to_owned();
            let preview_path = take(&mut parts)?.to_owned();
            let mime = take(&mut parts)?.to_owned();
            let width = parse_u32(take(&mut parts)?)?;
            let height = parse_u32(take(&mut parts)?)?;
            Ok(Some(PickedImage {
                path,
                preview_path,
                mime,
                width,
                height,
            }))
        }
        "CANCEL" => Ok(None),
        "FORMAT" => Err(error::media_format_unsupported()),
        _ => Err(error::internal()),
    }
}

/// Decodes the multi-select envelope:
/// `OK<SEP>failed<SEP>count<SEP>[path<SEP>preview<SEP>mime<SEP>w<SEP>h]*`.
/// `CANCEL` is an empty, failure-free result.
pub(crate) fn parse_picked_images(raw: &str) -> Result<PickedImages, CommandError> {
    if raw == "CANCEL" {
        return Ok(PickedImages {
            picks: Vec::new(),
            failed: 0,
        });
    }
    if raw == "INVALID" {
        return Err(error::invalid_input());
    }
    let all = fields(raw);
    if all.first() != Some(&"OK") {
        return Err(error::internal());
    }
    let failed = all
        .get(1)
        .map(|v| parse_u32(v))
        .transpose()?
        .ok_or_else(error::internal)?;
    let count = all
        .get(2)
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(error::internal)?;
    if all.len() != 3 + count * 5 {
        return Err(error::internal());
    }
    let mut picks = Vec::with_capacity(count);
    for index in 0..count {
        let at = 3 + index * 5;
        picks.push(PickedImage {
            path: all[at].to_owned(),
            preview_path: all[at + 1].to_owned(),
            mime: all[at + 2].to_owned(),
            width: parse_u32(all[at + 3])?,
            height: parse_u32(all[at + 4])?,
        });
    }
    Ok(PickedImages { picks, failed })
}

/// Decodes `OK|path|durationMs|size`.
pub(crate) fn parse_recording(raw: &str) -> Result<Recording, CommandError> {
    let mut parts = fields(raw).into_iter();
    if take(&mut parts)? != "OK" {
        return Err(error::internal());
    }
    let path = take(&mut parts)?.to_owned();
    let duration_ms = parse_u64(take(&mut parts)?)?;
    let size_bytes = parse_u64(take(&mut parts)?)?;
    Ok(Recording {
        path,
        mime: VOICE_MIME_M4A.to_owned(),
        duration_ms,
        size_bytes,
    })
}

/// Decodes `OK|path|w|h|size`.
pub(crate) fn parse_image_file(raw: &str) -> Result<ImageFile, CommandError> {
    let mut parts = fields(raw).into_iter();
    match take(&mut parts)? {
        "OK" => {
            let path = take(&mut parts)?.to_owned();
            let width = parse_u32(take(&mut parts)?)?;
            let height = parse_u32(take(&mut parts)?)?;
            let size_bytes = parse_u64(take(&mut parts)?)?;
            Ok(ImageFile {
                path,
                mime: "image/jpeg".to_owned(),
                width,
                height,
                size_bytes,
            })
        }
        "FORMAT" => Err(error::media_format_unsupported()),
        "INVALID" => Err(error::invalid_input()),
        _ => Err(error::internal()),
    }
}

/// Decodes `OK|removed`.
pub(crate) fn parse_cleanup(raw: &str) -> Result<u32, CommandError> {
    let mut parts = fields(raw).into_iter();
    if take(&mut parts)? != "OK" {
        return Err(error::internal());
    }
    parse_u32(take(&mut parts)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use keel_contracts::error::ErrorCode;

    #[test]
    fn picked_images_parse_and_keep_the_tuple_order() {
        let raw = "OK\u{1f}/tmp/a.jpg\u{1f}/tmp/p.jpg\u{1f}image/jpeg\u{1f}1600\u{1f}1200";
        let image = parse_picked_image(raw).unwrap().unwrap();
        assert_eq!(
            image.into_tuple(),
            (
                "/tmp/a.jpg".to_string(),
                "/tmp/p.jpg".to_string(),
                "image/jpeg".to_string(),
                1600,
                1200
            )
        );
        assert!(parse_picked_image("CANCEL").unwrap().is_none());
        assert_eq!(
            parse_picked_image("FORMAT").unwrap_err().code,
            ErrorCode::MediaFormatUnsupported
        );
        assert_eq!(
            parse_picked_image("NOPE").unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn recordings_report_the_contract_mime() {
        let recording = parse_recording("OK\u{1f}/tmp/voice.m4a\u{1f}4200\u{1f}68000").unwrap();
        assert_eq!(
            recording.into_tuple(),
            (
                "/tmp/voice.m4a".to_string(),
                "audio/mp4".to_string(),
                4200,
                68000
            )
        );
        assert_eq!(
            parse_recording("IDLE").unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn converted_images_are_jpeg() {
        let image =
            parse_image_file("OK\u{1f}/tmp/send.jpg\u{1f}1200\u{1f}900\u{1f}30000").unwrap();
        assert_eq!(image.mime, "image/jpeg");
        assert_eq!(
            image.into_tuple(),
            (
                "/tmp/send.jpg".to_string(),
                "image/jpeg".to_string(),
                1200,
                900,
                30000
            )
        );
        assert_eq!(
            parse_image_file("INVALID").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn multi_pick_decodes_order_and_failures() {
        let raw = "OK\u{1f}2\u{1f}2\u{1f}/a.jpg\u{1f}/a-p.jpg\u{1f}image/jpeg\u{1f}10\u{1f}20\u{1f}/b.png\u{1f}/b-p.jpg\u{1f}image/png\u{1f}30\u{1f}40";
        let result = parse_picked_images(raw).unwrap();
        assert_eq!(result.failed, 2);
        assert_eq!(result.picks.len(), 2);
        assert_eq!(result.picks[0].path, "/a.jpg");
        assert_eq!(result.picks[1].preview_path, "/b-p.jpg");
        assert_eq!(result.picks[1].width, 30);
        assert_eq!(
            parse_picked_images("CANCEL").unwrap(),
            PickedImages {
                picks: Vec::new(),
                failed: 0
            }
        );
        assert_eq!(
            parse_picked_images("INVALID").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert!(parse_picked_images("OK\u{1f}0\u{1f}2\u{1f}/only.jpg").is_err());
    }

    #[test]
    fn pick_images_rejects_non_library_sources() {
        // The guard sits before any picker, directory or JNI call: on a host
        // build a missing guard would fall through to the platform stub.
        assert_eq!(
            pick_images("camera").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn cleanup_counts_removed_files() {
        assert_eq!(parse_cleanup("OK\u{1f}3").unwrap(), 3);
        assert!(parse_cleanup("ERROR").is_err());
    }
}

/// Test-only recorder: host builds cannot reach the Kotlin bridge, so the
/// cleanup functions record their scope per calling thread instead. Lets the
/// core tests pin which scope each session-end path requests.
#[cfg(test)]
pub(crate) mod test_recording {
    use std::sync::Mutex;
    use std::thread::ThreadId;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum CleanupKind {
        All,
        Received,
        Temp,
    }

    static CALLS: Mutex<Vec<(ThreadId, CleanupKind)>> = Mutex::new(Vec::new());

    pub(crate) fn record(kind: CleanupKind) {
        CALLS
            .lock()
            .unwrap()
            .push((std::thread::current().id(), kind));
    }

    /// Takes the calling thread's recorded calls, leaving other threads' alone
    /// (cargo runs tests in parallel, and lock paths other tests trigger also
    /// record here).
    pub(crate) fn take_current_thread() -> Vec<CleanupKind> {
        let id = std::thread::current().id();
        let mut calls = CALLS.lock().unwrap();
        let mut mine = Vec::new();
        calls.retain(|(thread, kind)| {
            let keep = *thread != id;
            if !keep {
                mine.push(*kind);
            }
            keep
        });
        mine
    }
}
