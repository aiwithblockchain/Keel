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
//!
//! Draft writes are two-phase (design §5.3④): the bridge writes a `stage-`
//! file at the top of `drafts/`, and the adopt helpers rename it to its final
//! name only while a read guard still sees the epoch captured at task start.
//! A moved epoch or a failed rename removes every staging file and target.

// The bridge parsers only run on Android; on a host build (stub) they exist
// for the unit tests, so dead-code analysis must not flag them.
#![cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use keel_contracts::error::CommandError;
use keel_session::StorageGate;

use crate::error;

#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
mod stub;
pub(crate) mod received;

/// Field separator used by the Kotlin bridge strings.
pub(crate) const SEP: char = '\u{1f}';

/// Voice clips are AAC in an MPEG-4 container (M4A).
pub const VOICE_MIME_M4A: &str = "audio/mp4";

/// Positional form the shell command layer hands to the TS adapter:
/// `(path, previewPath, mime, width, height, filename)`.
pub type PickedMediaTuple = (String, String, String, u32, u32, Option<String>);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickedImage {
    pub path: String,
    pub preview_path: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    /// Display filename from the library picker (C-17); metadata only, never
    /// a path component, log field or upload field.
    pub filename: Option<String>,
}

impl PickedImage {
    pub fn into_tuple(self) -> PickedMediaTuple {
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

/// Normalizes the display filename returned to the UI: missing, empty or
/// whitespace-only values collapse to `None`, and surrounding whitespace is
/// trimmed. This is display metadata only and must not feed any draft path,
/// log or upload field.
pub(crate) fn display_name_or_none(name: Option<&str>) -> Option<String> {
    name.map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// Extracts the numeric media id from an Android Photo Picker URI
/// (`content://media/picker/<user>/<authority>/.../<id>`), ignoring any query
/// or fragment. Returns `None` for every other URI.
fn photo_picker_id(reference: &str) -> Option<&str> {
    let rest = reference.strip_prefix("content://media/picker/")?;
    let end = rest.find(|ch| ch == '?' || ch == '#').unwrap_or(rest.len());
    let id = rest[..end].rsplit('/').next()?;
    if !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(id)
    } else {
        None
    }
}

/// Android's Photo Picker synthesizes `_display_name` as `<media-id>.<ext>`
/// from its picker database instead of exposing the original MediaStore name.
/// Treat only that picker-URI pattern as synthetic, so other providers'
/// original display names are preserved.
pub(crate) fn is_synthetic_picker_display_name(reference: &str, name: &str) -> bool {
    let Some(id) = photo_picker_id(reference) else {
        return false;
    };
    let Some((stem, extension)) = name.trim().rsplit_once('.') else {
        return false;
    };
    stem == id
        && !extension.is_empty()
        && extension
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric())
}

/// Chooses whether a picked reference contributes a display filename. Only a
/// library content URI is queried; the camera placeholder and any other
/// reference stay unnamed. A failed query is omitted rather than failing the
/// pick.
fn display_name_for_reference(
    source: &str,
    reference: &str,
    query: impl FnOnce(&str) -> Option<String>,
) -> Option<String> {
    if source != "library" || !reference.starts_with("content://") {
        return None;
    }
    display_name_or_none(query(reference).as_deref())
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

/// What one import call produced: the image format and its stored pixel size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImportInfo {
    pub mime: String,
    pub width: u32,
    pub height: u32,
}

/// Per-image import result. `Format` and `Failed` never abort a multi-select
/// batch; a single pick maps them to the command errors it always returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ImportOutcome {
    Picked(ImportInfo),
    Format,
    Failed,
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
/// The epoch is captured before the picker wait, so a lock or erase during the
/// wait discards whatever the user picked.
pub fn pick_image(
    gate: &StorageGate,
    drafts: &Path,
    source: &str,
) -> Result<Option<PickedImage>, CommandError> {
    match source {
        "library" | "camera" => {}
        _ => return Err(error::invalid_input()),
    }
    let expected = capture_storage_epoch(gate)?;
    #[cfg(target_os = "android")]
    {
        let Some(reference) = android::pick_image(source)? else {
            return Ok(None);
        };
        let filename = display_name_for_reference(source, &reference, android::display_name);
        let prefix = if source == "camera" { "capture" } else { "import" };
        let committed = adopt_staged_pair(
            gate,
            drafts,
            expected,
            |staged_main, staged_preview| {
                match android::import_picked(
                    &reference,
                    path_str(staged_main)?,
                    path_str(staged_preview)?,
                )? {
                    ImportOutcome::Picked(info) => Ok(Some(info)),
                    ImportOutcome::Format => Err(error::media_format_unsupported()),
                    ImportOutcome::Failed => Err(error::internal()),
                }
            },
            |info| {
                claim_target_pair(
                    drafts,
                    prefix,
                    extension_for(&info.mime)?,
                    "preview",
                    "jpg",
                )
            },
        )?;
        Ok(committed.map(|(info, path, preview_path)| PickedImage {
            path: into_string(path),
            preview_path: into_string(preview_path),
            mime: info.mime,
            width: info.width,
            height: info.height,
            filename,
        }))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (drafts, expected);
        stub::unsupported()
    }
}

/// Library multi-select; the camera and every other source stay on
/// {@link pick_image}. A cancel comes back as zero picks and zero failures.
/// Every pick is adopted against the epoch captured before the picker wait; a
/// fence refusal mid-batch removes the picks this call already committed.
pub fn pick_images(
    gate: &StorageGate,
    drafts: &Path,
    source: &str,
) -> Result<PickedImages, CommandError> {
    if source != "library" {
        return Err(error::invalid_input());
    }
    let expected = capture_storage_epoch(gate)?;
    #[cfg(target_os = "android")]
    {
        let references = android::pick_images()?;
        let mut picks = Vec::new();
        let mut failed = 0u32;
        for reference in references {
            let filename =
                display_name_for_reference("library", &reference, android::display_name);
            let adopted = adopt_staged_pair(
                gate,
                drafts,
                expected,
                |staged_main, staged_preview| {
                    match android::import_picked(
                        &reference,
                        path_str(staged_main)?,
                        path_str(staged_preview)?,
                    )? {
                        ImportOutcome::Picked(info) => Ok(Some(info)),
                        // A per-image read or format failure never blocks the
                        // rest of the selection.
                        ImportOutcome::Format | ImportOutcome::Failed => Ok(None),
                    }
                },
                |info| {
                    claim_target_pair(
                        drafts,
                        "import",
                        extension_for(&info.mime)?,
                        "preview",
                        "jpg",
                    )
                },
            );
            match adopted {
                Ok(Some((info, path, preview_path))) => picks.push(PickedImage {
                    path: into_string(path),
                    preview_path: into_string(preview_path),
                    mime: info.mime,
                    width: info.width,
                    height: info.height,
                    filename,
                }),
                Ok(None) => failed += 1,
                Err(failure) => {
                    for pick in &picks {
                        let _ = std::fs::remove_file(&pick.path);
                        let _ = std::fs::remove_file(&pick.preview_path);
                    }
                    return Err(failure);
                }
            }
        }
        Ok(PickedImages { picks, failed })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (drafts, expected);
        stub::unsupported()
    }
}

/// Device albums for the in-app picker; first use may prompt for read access.
pub fn library_albums() -> Result<Vec<LibraryAlbum>, CommandError> {
    #[cfg(target_os = "android")]
    {
        let raw = android::library_albums()?;
        parse_library_albums(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        stub::unsupported()
    }
}

/// One page of library photos, newest first. `album_id` "" means all recent
/// photos. Returns `(items, total, has_more)`.
pub fn library_list(
    album_id: &str,
    offset: u32,
    limit: u32,
) -> Result<(Vec<LibraryItem>, u32, bool), CommandError> {
    let limit = limit.clamp(1, 200);
    #[cfg(target_os = "android")]
    {
        let offset = offset.min(i32::MAX as u32);
        let raw = android::library_list(album_id, offset as i32, limit as i32)?;
        let (items, total) = parse_library_page(&raw)?;
        let has_more = offset.saturating_add(items.len() as u32) < total;
        Ok((items, total, has_more))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (album_id, offset, limit);
        stub::unsupported()
    }
}

/// Cached larger preview path for the picker preview screen.
pub fn library_preview(id: &str) -> Result<String, CommandError> {
    #[cfg(target_os = "android")]
    {
        let raw = android::library_preview(id)?;
        parse_library_preview(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = id;
        stub::unsupported()
    }
}

/// Copies the selected library items into drafts in selection order. Each item
/// is read through the MediaStore image URI; a failed read counts as `failed`
/// and never blocks the rest of the selection.
pub fn library_import(
    gate: &StorageGate,
    drafts: &Path,
    ids: &[String],
) -> Result<PickedImages, CommandError> {
    let expected = capture_storage_epoch(gate)?;
    #[cfg(target_os = "android")]
    {
        let mut picks = Vec::new();
        let mut failed = 0u32;
        for id in ids {
            if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
                failed += 1;
                continue;
            }
            let reference = format!("content://media/external/images/media/{id}");
            let filename = android::display_name(&reference);
            let adopted = adopt_staged_pair(
                gate,
                drafts,
                expected,
                |staged_main, staged_preview| {
                    match android::import_picked(
                        &reference,
                        path_str(staged_main)?,
                        path_str(staged_preview)?,
                    )? {
                        ImportOutcome::Picked(info) => Ok(Some(info)),
                        ImportOutcome::Format | ImportOutcome::Failed => Ok(None),
                    }
                },
                |info| {
                    claim_target_pair(
                        drafts,
                        "import",
                        extension_for(&info.mime)?,
                        "preview",
                        "jpg",
                    )
                },
            );
            match adopted {
                Ok(Some((info, path, preview_path))) => picks.push(PickedImage {
                    path: into_string(path),
                    preview_path: into_string(preview_path),
                    mime: info.mime,
                    width: info.width,
                    height: info.height,
                    filename,
                }),
                Ok(None) => failed += 1,
                Err(failure) => {
                    for pick in &picks {
                        let _ = std::fs::remove_file(&pick.path);
                        let _ = std::fs::remove_file(&pick.preview_path);
                    }
                    return Err(failure);
                }
            }
        }
        Ok(PickedImages { picks, failed })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (drafts, expected, ids);
        stub::unsupported()
    }
}

/// Starts a take into a fresh staging file and returns the epoch the stop path
/// must still see. `None` means a cancel landed while the permission prompt
/// was up: nothing is recording and the staging file is already removed. The
/// recorder holds no fence while recording.
pub fn record_start(
    gate: &StorageGate,
    drafts: &Path,
) -> Result<Option<(u64, PathBuf)>, CommandError> {
    let expected = capture_storage_epoch(gate)?;
    #[cfg(target_os = "android")]
    {
        let mut staged = create_stage_files(drafts, 1)?;
        let staged = staged.remove(0);
        let staged_str = match path_str(&staged) {
            Ok(path) => path,
            Err(failure) => {
                let _ = std::fs::remove_file(&staged);
                return Err(failure);
            }
        };
        match android::record_start(staged_str) {
            Ok(true) => Ok(Some((expected, staged))),
            Ok(false) => {
                let _ = std::fs::remove_file(&staged);
                Ok(None)
            }
            Err(failure) => {
                let _ = std::fs::remove_file(&staged);
                Err(failure)
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (drafts, expected);
        stub::unsupported()
    }
}

/// Stop is the commit point: the epoch captured at start must still be current
/// when the clip is renamed out of staging. A moved epoch or a refused fence
/// deletes the take.
pub fn record_stop(
    gate: &StorageGate,
    drafts: &Path,
    expected: u64,
    staged: &Path,
) -> Result<Recording, CommandError> {
    #[cfg(target_os = "android")]
    {
        check_recording_epoch(gate, expected)?;
        let recording = android::record_stop()?;
        if Path::new(&recording.path) != staged {
            let _ = std::fs::remove_file(staged);
            return Err(error::internal());
        }
        let target = claim_target(drafts, "voice", "m4a")?;
        commit_staged_existing(gate, drafts, expected, staged, &target)?;
        Ok(Recording {
            path: into_string(target),
            mime: recording.mime,
            duration_ms: recording.duration_ms,
            size_bytes: recording.size_bytes,
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (gate, drafts, expected, staged);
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

pub fn image_to_jpeg(
    gate: &StorageGate,
    drafts: &Path,
    path: &str,
    original: bool,
) -> Result<ImageFile, CommandError> {
    let expected = capture_storage_epoch(gate)?;
    #[cfg(target_os = "android")]
    {
        let ((width, height, size_bytes), target) = adopt_staged(
            gate,
            drafts,
            expected,
            |staged| android::image_to_jpeg(path, path_str(staged)?, original),
            |_| claim_target(drafts, "send", "jpg"),
        )?;
        Ok(ImageFile {
            path: into_string(target),
            mime: "image/jpeg".to_owned(),
            width,
            height,
            size_bytes,
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (drafts, expected, path, original);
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

// ---- storage fence: two-phase draft writes (design §5.3④, P1b-1b) --------

/// Staging files sit at the top of `drafts/` with this prefix and extension.
/// Only the adopt helpers below create or remove them; final draft names keep
/// their existing conventions.
pub(crate) const STAGE_PREFIX: &str = "stage-";
pub(crate) const STAGE_EXTENSION: &str = "part";

/// A collision-free path inside `dir`; a draft is never overwritten.
fn unique_path(dir: &Path, prefix: &str, extension: &str) -> PathBuf {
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

/// Same bound as the staging names: a collision with a live file is retried
/// under a fresh name instead of ever reusing or truncating it.
const CLAIM_NAME_ATTEMPTS: usize = 8;

/// Claims a final target file by creating it exclusively. Two planners running
/// in the same nanosecond can therefore never pick the same name, and the
/// rename that adopts staging over it only ever replaces our own placeholder.
/// The retry loop lives in `claim_target_with` so tests can inject names.
// 调用点在 cfg(target_os = "android") 内，宿主构建看不到，不是死代码。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn claim_target(dir: &Path, prefix: &str, extension: &str) -> Result<PathBuf, CommandError> {
    claim_target_with(|| unique_path(dir, prefix, extension))
}

/// The bounded claim loop: a name taken by someone else is retried, other
/// open failures and an exhausted budget fail closed without creating or
/// deleting anything.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn claim_target_with(mut next: impl FnMut() -> PathBuf) -> Result<PathBuf, CommandError> {
    for _ in 0..CLAIM_NAME_ATTEMPTS {
        let path = next();
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => return Ok(path),
            Err(failure) if failure.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(error::internal()),
        }
    }
    Err(error::internal())
}

/// Claims the main and preview targets of one adopt. A failure after the
/// first claim removes it, so a partial plan never leaves an empty file.
// 调用点在 cfg(target_os = "android") 内，宿主构建看不到，不是死代码。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn claim_target_pair(
    dir: &Path,
    prefix: &str,
    extension: &str,
    preview_prefix: &str,
    preview_extension: &str,
) -> Result<(PathBuf, PathBuf), CommandError> {
    claim_target_pair_with(
        || unique_path(dir, prefix, extension),
        || unique_path(dir, preview_prefix, preview_extension),
    )
}

/// The pair's claim order with injectable name sources; the production wrapper
/// above supplies `unique_path` for both halves.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn claim_target_pair_with(
    main_next: impl FnMut() -> PathBuf,
    preview_next: impl FnMut() -> PathBuf,
) -> Result<(PathBuf, PathBuf), CommandError> {
    let main = claim_target_with(main_next)?;
    match claim_target_with(preview_next) {
        Ok(preview) => Ok((main, preview)),
        Err(failure) => {
            let _ = std::fs::remove_file(&main);
            Err(failure)
        }
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn into_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

/// A filesystem path as the bridge's `&str` argument. Invalid bytes fail the
/// command instead of being silently replaced.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn path_str(path: &Path) -> Result<&str, CommandError> {
    path.to_str().ok_or_else(error::internal)
}

fn extension_for(mime: &str) -> Result<&'static str, CommandError> {
    match mime {
        "image/jpeg" => Ok("jpg"),
        "image/png" => Ok("png"),
        "image/webp" => Ok("webp"),
        _ => Err(error::media_format_unsupported()),
    }
}

/// Fence epoch captured before a picker wait, a draft write or a recording.
/// A refused fence (erase latched) fails closed before plaintext exists.
pub(crate) fn capture_storage_epoch(gate: &StorageGate) -> Result<u64, CommandError> {
    gate.read()
        .map(|guard| guard.epoch())
        .map_err(|_| error::internal())
}

/// Bounded retries when a generated staging name already exists: the file
/// belongs to whoever created it first, so a lost race never deletes it.
const STAGE_NAME_ATTEMPTS: usize = 8;

fn create_stage_files(drafts: &Path, count: usize) -> Result<Vec<PathBuf>, CommandError> {
    let mut staged = Vec::with_capacity(count);
    for _ in 0..count {
        let mut created = None;
        for _ in 0..STAGE_NAME_ATTEMPTS {
            let path = unique_path(drafts, "stage", STAGE_EXTENSION);
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => {
                    created = Some(path);
                    break;
                }
                Err(failure) if failure.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => {
                    remove_files(&staged);
                    return Err(error::internal());
                }
            }
        }
        let Some(path) = created else {
            remove_files(&staged);
            return Err(error::internal());
        };
        staged.push(path);
    }
    Ok(staged)
}

fn remove_files(paths: &[PathBuf]) {
    for path in paths {
        let _ = std::fs::remove_file(path);
    }
}

/// A plan target must be a bare file name directly inside `drafts`, and must
/// never look like a staging name.
fn is_draft_target(drafts: &Path, target: &Path) -> bool {
    if target.parent() != Some(drafts) {
        return false;
    }
    let Some(name) = target.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    !name.is_empty() && name != "." && name != ".." && !name.starts_with(STAGE_PREFIX)
}

fn plan_targets(pairs: &[(usize, PathBuf)]) -> Vec<PathBuf> {
    pairs.iter().map(|(_, target)| target.clone()).collect()
}

/// Two-phase commit for a batch written by one bridge call. The helper creates
/// the staging files, the bridge writes their bytes, and only a read guard
/// that still sees `expected` may rename each planned staging file to its final
/// name. Any failure removes every staging file and every planned target — a
/// batch is never half-committed. An empty plan is the cancel path: staging is
/// removed and nothing is committed.
pub(crate) fn commit_staged<T>(
    gate: &StorageGate,
    drafts: &Path,
    expected: u64,
    count: usize,
    write: impl FnOnce(&[PathBuf]) -> Result<T, CommandError>,
    plan: impl FnOnce(&T, &[PathBuf]) -> Result<Vec<(usize, PathBuf)>, CommandError>,
) -> Result<(T, Vec<PathBuf>), CommandError> {
    // Fail closed before any plaintext exists: a latched fence or an epoch
    // that already moved since the task-start capture aborts here.
    let probe = gate.read().map_err(|_| error::internal())?;
    if probe.epoch() != expected {
        return Err(error::internal());
    }
    drop(probe);
    let staged = create_stage_files(drafts, count)?;
    let written = match write(&staged) {
        Ok(written) => written,
        Err(failure) => {
            remove_files(&staged);
            return Err(failure);
        }
    };
    let pairs = match plan(&written, &staged) {
        Ok(pairs) => pairs,
        Err(failure) => {
            remove_files(&staged);
            return Err(failure);
        }
    };
    if pairs.is_empty() {
        remove_files(&staged);
        return Ok((written, Vec::new()));
    }
    let valid = pairs
        .iter()
        .all(|(index, target)| *index < count && is_draft_target(drafts, target));
    if !valid {
        remove_files(&staged);
        // A claimed placeholder lives inside `drafts`; anything a broken plan
        // points at elsewhere is not ours to delete.
        let claimed: Vec<PathBuf> = pairs
            .iter()
            .filter(|(_, target)| is_draft_target(drafts, target))
            .map(|(_, target)| target.clone())
            .collect();
        remove_files(&claimed);
        return Err(error::internal());
    }
    let guard = match gate.read() {
        Ok(guard) => guard,
        Err(_) => {
            remove_files(&staged);
            remove_files(&plan_targets(&pairs));
            return Err(error::internal());
        }
    };
    if guard.check_epoch(expected).is_err() {
        remove_files(&staged);
        remove_files(&plan_targets(&pairs));
        return Err(error::internal());
    }
    let mut committed = Vec::with_capacity(pairs.len());
    for (index, target) in &pairs {
        if std::fs::rename(&staged[*index], target).is_err() {
            remove_files(&staged);
            remove_files(&plan_targets(&pairs));
            return Err(error::internal());
        }
        committed.push(target.clone());
    }
    let used: Vec<usize> = pairs.iter().map(|(index, _)| *index).collect();
    let leftovers: Vec<PathBuf> = staged
        .iter()
        .enumerate()
        .filter(|(index, _)| !used.contains(index))
        .map(|(_, path)| path.clone())
        .collect();
    remove_files(&leftovers);
    drop(guard);
    Ok((written, committed))
}

/// Single draft file (JPEG transcode).
// 调用点在 cfg(target_os = "android") 内，宿主构建看不到，不是死代码。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn adopt_staged<T>(
    gate: &StorageGate,
    drafts: &Path,
    expected: u64,
    write: impl FnOnce(&Path) -> Result<T, CommandError>,
    plan: impl FnOnce(&T) -> Result<PathBuf, CommandError>,
) -> Result<(T, PathBuf), CommandError> {
    let (written, mut targets) = commit_staged(
        gate,
        drafts,
        expected,
        1,
        |staged| write(&staged[0]),
        |written, _| Ok(vec![(0usize, plan(written)?)]),
    )?;
    let target = targets.pop().ok_or_else(error::internal)?;
    Ok((written, target))
}

/// Main image plus preview produced by one import call (picker, camera, or one
/// multi-select item). `Ok(None)` from the write side means nothing usable was
/// produced; the caller counts it and the staging files are still removed.
pub(crate) fn adopt_staged_pair<T>(
    gate: &StorageGate,
    drafts: &Path,
    expected: u64,
    write: impl FnOnce(&Path, &Path) -> Result<Option<T>, CommandError>,
    plan: impl FnOnce(&T) -> Result<(PathBuf, PathBuf), CommandError>,
) -> Result<Option<(T, PathBuf, PathBuf)>, CommandError> {
    let (written, targets) = commit_staged(
        gate,
        drafts,
        expected,
        2,
        |staged| write(&staged[0], &staged[1]),
        |written, _| match written {
            Some(value) => {
                let (main, preview) = plan(value)?;
                Ok(vec![(0usize, main), (1usize, preview)])
            }
            None => Ok(Vec::new()),
        },
    )?;
    match written {
        Some(value) => {
            let mut targets = targets.into_iter();
            let main = targets.next().ok_or_else(error::internal)?;
            let preview = targets.next().ok_or_else(error::internal)?;
            Ok(Some((value, main, preview)))
        }
        None => Ok(None),
    }
}

/// Commits one staging file the recorder already wrote into. The caller passes
/// the epoch captured at record start; the stop path is the commit point.
pub(crate) fn commit_staged_existing(
    gate: &StorageGate,
    drafts: &Path,
    expected: u64,
    staged: &Path,
    target: &Path,
) -> Result<(), CommandError> {
    let stage_ok = staged.parent() == Some(drafts)
        && staged
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(STAGE_PREFIX) && name.ends_with(".part"));
    if !stage_ok || !is_draft_target(drafts, target) {
        let _ = std::fs::remove_file(staged);
        // Only a target inside `drafts` can be the placeholder the caller
        // claimed; a path elsewhere is never deleted.
        if is_draft_target(drafts, target) {
            let _ = std::fs::remove_file(target);
        }
        return Err(error::internal());
    }
    let cleanup = || {
        let _ = std::fs::remove_file(staged);
        let _ = std::fs::remove_file(target);
    };
    let guard = match gate.read() {
        Ok(guard) => guard,
        Err(_) => {
            cleanup();
            return Err(error::internal());
        }
    };
    if guard.check_epoch(expected).is_err() {
        cleanup();
        return Err(error::internal());
    }
    if std::fs::rename(staged, target).is_err() {
        cleanup();
        return Err(error::internal());
    }
    drop(guard);
    Ok(())
}

/// The recorder holds no fence while recording (up to 60 s), so the stop path
/// re-checks the epoch captured at start before the clip may be kept.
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

/// Decodes the picker/camera answer: `OK|reference`, `CANCEL`, `FORBIDDEN`,
/// `BUSY`, or `ERROR`. The reference is a content URI (library) or an absolute
/// file path (camera).
pub(crate) fn parse_picked_ref(raw: &str) -> Result<Option<String>, CommandError> {
    match raw {
        "CANCEL" => Ok(None),
        "FORBIDDEN" => Err(error::forbidden()),
        "BUSY" => Err(error::conflict()),
        "ERROR" => Err(error::internal()),
        _ => {
            let mut parts = fields(raw).into_iter();
            if take(&mut parts)? != "OK" {
                return Err(error::internal());
            }
            Ok(Some(take(&mut parts)?.to_owned()))
        }
    }
}

/// Decodes the multi-select envelope `OK<SEP>count<SEP>[reference]*`.
/// `CANCEL` is an empty selection.
pub(crate) fn parse_picked_refs(raw: &str) -> Result<Vec<String>, CommandError> {
    if raw == "CANCEL" {
        return Ok(Vec::new());
    }
    if raw == "INVALID" {
        return Err(error::invalid_input());
    }
    let all = fields(raw);
    if all.first() != Some(&"OK") {
        return Err(error::internal());
    }
    let count = all
        .get(1)
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(error::internal)?;
    if all.len() != 2 + count {
        return Err(error::internal());
    }
    Ok(all[2..].iter().map(|value| (*value).to_owned()).collect())
}

/// Decodes one import result: `OK|mime|w|h`, `FORMAT`, or `ERROR`.
pub(crate) fn parse_import(raw: &str) -> Result<ImportOutcome, CommandError> {
    let mut parts = fields(raw).into_iter();
    match take(&mut parts)? {
        "OK" => {
            let mime = take(&mut parts)?.to_owned();
            let width = parse_u32(take(&mut parts)?)?;
            let height = parse_u32(take(&mut parts)?)?;
            Ok(ImportOutcome::Picked(ImportInfo {
                mime,
                width,
                height,
            }))
        }
        "FORMAT" => Ok(ImportOutcome::Format),
        "ERROR" => Ok(ImportOutcome::Failed),
        _ => Err(error::internal()),
    }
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

/// Decodes `OK|w|h|size` from the JPEG transcode; the caller picks the target.
pub(crate) fn parse_converted(raw: &str) -> Result<(u32, u32, u64), CommandError> {
    let mut parts = fields(raw).into_iter();
    match take(&mut parts)? {
        "OK" => {
            let width = parse_u32(take(&mut parts)?)?;
            let height = parse_u32(take(&mut parts)?)?;
            let size_bytes = parse_u64(take(&mut parts)?)?;
            Ok((width, height, size_bytes))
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

/// Shared status words of the library bridge calls.
fn library_failure(raw: &str) -> Option<CommandError> {
    match raw {
        "FORBIDDEN" => Some(error::forbidden()),
        "BUSY" => Some(error::conflict()),
        "INVALID" => Some(error::invalid_input()),
        "ERROR" => Some(error::internal()),
        _ => None,
    }
}

/// Decodes `OK|count|[id|name|count]*` from the album query.
pub(crate) fn parse_library_albums(raw: &str) -> Result<Vec<LibraryAlbum>, CommandError> {
    if let Some(failure) = library_failure(raw) {
        return Err(failure);
    }
    let all = fields(raw);
    if all.first() != Some(&"OK") {
        return Err(error::internal());
    }
    let count = all
        .get(1)
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(error::internal)?;
    if all.len() != 2 + count * 3 {
        return Err(error::internal());
    }
    let mut albums = Vec::with_capacity(count);
    for chunk in all[2..].chunks(3) {
        albums.push(LibraryAlbum {
            id: chunk[0].to_owned(),
            name: chunk[1].to_owned(),
            count: parse_u32(chunk[2])?,
        });
    }
    Ok(albums)
}

/// Decodes `OK|total|count|[id|thumb|w|h|takenAt]*` from one grid page.
pub(crate) fn parse_library_page(raw: &str) -> Result<(Vec<LibraryItem>, u32), CommandError> {
    if let Some(failure) = library_failure(raw) {
        return Err(failure);
    }
    let all = fields(raw);
    if all.first() != Some(&"OK") {
        return Err(error::internal());
    }
    let total = all
        .get(1)
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(error::internal)?;
    let count = all
        .get(2)
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(error::internal)?;
    if all.len() != 3 + count * 5 {
        return Err(error::internal());
    }
    let mut items = Vec::with_capacity(count);
    for chunk in all[3..].chunks(5) {
        items.push(LibraryItem {
            id: chunk[0].to_owned(),
            thumb_path: chunk[1].to_owned(),
            width: parse_u32(chunk[2])?,
            height: parse_u32(chunk[3])?,
            taken_at: parse_u64(chunk[4])?,
        });
    }
    Ok((items, total))
}

/// Decodes `OK|path` from the preview render.
pub(crate) fn parse_library_preview(raw: &str) -> Result<String, CommandError> {
    if let Some(failure) = library_failure(raw) {
        return Err(failure);
    }
    let mut parts = fields(raw).into_iter();
    if take(&mut parts)? != "OK" {
        return Err(error::internal());
    }
    Ok(take(&mut parts)?.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use keel_contracts::error::ErrorCode;
    use std::sync::Arc;

    fn test_gate(root: &Path) -> Arc<StorageGate> {
        Arc::new(StorageGate::new(root.to_path_buf()))
    }

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "keel-android-media-{tag}-{}-{}",
            std::process::id(),
            unique_path(Path::new("/tmp"), "n", "x")
                .file_name()
                .unwrap()
                .to_string_lossy()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn drafts_for(root: &Path) -> PathBuf {
        let drafts = root.join("drafts");
        std::fs::create_dir_all(&drafts).unwrap();
        drafts
    }

    /// Names of the files present in `dir`; proves a staging file was removed
    /// rather than left for the next draft reader. Directories are ignored.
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
    fn picker_refs_parse_without_touching_paths() {
        assert_eq!(
            parse_picked_ref("OK\u{1f}content://media/1").unwrap(),
            Some("content://media/1".to_string())
        );
        assert!(parse_picked_ref("CANCEL").unwrap().is_none());
        assert_eq!(
            parse_picked_ref("ERROR").unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            parse_picked_ref("FORBIDDEN").unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            parse_picked_ref("BUSY").unwrap_err().code,
            ErrorCode::Conflict
        );
        assert_eq!(
            parse_picked_refs("OK\u{1f}2\u{1f}content://a\u{1f}content://b").unwrap(),
            vec!["content://a".to_string(), "content://b".to_string()]
        );
        assert!(parse_picked_refs("CANCEL").unwrap().is_empty());
        assert_eq!(
            parse_picked_refs("INVALID").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert!(parse_picked_refs("OK\u{1f}2\u{1f}only-one").is_err());
    }

    #[test]
    fn picked_tuples_carry_filename_in_the_sixth_slot() {
        let named = PickedImage {
            path: "/tmp/a.jpg".into(),
            preview_path: "/tmp/ap.jpg".into(),
            mime: "image/jpeg".into(),
            width: 1600,
            height: 1200,
            filename: display_name_or_none(Some("holiday.jpg")),
        };
        let tuple = named.into_tuple();
        assert_eq!(tuple.0, "/tmp/a.jpg");
        assert_eq!(tuple.1, "/tmp/ap.jpg");
        assert_eq!(tuple.2, "image/jpeg");
        assert_eq!(tuple.3, 1600);
        assert_eq!(tuple.4, 1200);
        assert_eq!(tuple.5.as_deref(), Some("holiday.jpg"));

        let camera = PickedImage {
            path: "/tmp/capture.jpg".into(),
            preview_path: "/tmp/capturep.jpg".into(),
            mime: "image/jpeg".into(),
            width: 1600,
            height: 1200,
            filename: None,
        };
        let tuple = camera.into_tuple();
        assert_eq!(tuple.0, "/tmp/capture.jpg");
        assert_eq!(tuple.5, None);
    }

    #[test]
    fn display_name_normalizes_missing_empty_and_whitespace() {
        assert_eq!(
            display_name_or_none(Some("holiday.jpg")).as_deref(),
            Some("holiday.jpg")
        );
        assert_eq!(
            display_name_or_none(Some("  holiday.jpg \t")).as_deref(),
            Some("holiday.jpg")
        );
        assert_eq!(display_name_or_none(None), None);
        for blank in ["", " ", "   ", "\t\n"] {
            assert_eq!(
                display_name_or_none(Some(blank)),
                None,
                "blank display name must be omitted"
            );
        }
    }

    #[test]
    fn display_name_only_queries_library_content_uris() {
        let mut queries = Vec::new();
        let camera = display_name_for_reference("camera", "content://media/1", |reference| {
            queries.push(reference.to_owned());
            Some("camera.jpg".into())
        });
        assert_eq!(camera, None);
        let absolute = display_name_for_reference("library", "/tmp/capture.jpg", |reference| {
            queries.push(reference.to_owned());
            Some("capture.jpg".into())
        });
        assert_eq!(absolute, None);
        let other = display_name_for_reference("other", "content://media/1", |reference| {
            queries.push(reference.to_owned());
            Some("other.jpg".into())
        });
        assert_eq!(other, None);
        assert!(queries.is_empty());

        let named = display_name_for_reference("library", "content://media/1", |reference| {
            queries.push(reference.to_owned());
            Some("  holiday.jpg  ".into())
        });
        assert_eq!(named.as_deref(), Some("holiday.jpg"));
        assert_eq!(queries, vec!["content://media/1".to_string()]);

        let failed = display_name_for_reference("library", "content://media/2", |_| None);
        assert_eq!(failed, None);
    }

    #[test]
    fn synthetic_photo_picker_display_names_are_omitted() {
        let picker = "content://media/picker/0/com.google.android.photopicker/media/40";
        assert!(is_synthetic_picker_display_name(picker, "40.jpg"));
        assert!(is_synthetic_picker_display_name(picker, "40.PNG"));
        let large = "content://media/picker/0/com.google.android.photopicker/media/1000001774";
        assert!(is_synthetic_picker_display_name(large, "1000001774.jpg"));
        assert!(is_synthetic_picker_display_name(
            "content://media/picker/0/com.google.android.photopicker/media/40?x=1",
            "40.jpg"
        ));
        assert!(!is_synthetic_picker_display_name(picker, "holiday photo.jpg"));
        assert!(!is_synthetic_picker_display_name(picker, "41.jpg"));
        assert!(!is_synthetic_picker_display_name(picker, "40"));
        assert!(!is_synthetic_picker_display_name(picker, "40."));
        assert!(!is_synthetic_picker_display_name(picker, "40.jpg.bak"));
    }

    #[test]
    fn photo_picker_filter_respects_uri_boundaries_and_non_picker_uris() {
        assert_eq!(
            photo_picker_id("content://media/picker/0/com.google.android.photopicker/media/40"),
            Some("40")
        );
        assert_eq!(
            photo_picker_id("content://media/picker/0/com.google.android.photopicker/media/40#frag"),
            Some("40")
        );
        assert_eq!(photo_picker_id("content://media/picker"), None);
        assert_eq!(photo_picker_id("content://media/picker/"), None);
        assert_eq!(
            photo_picker_id("content://media/pickerx/0/com.google.android.photopicker/media/40"),
            None
        );
        assert_eq!(
            photo_picker_id("content://media/picker/0/com.google.android.photopicker/media/abc"),
            None
        );
        assert_eq!(
            photo_picker_id("content://media/external/images/media/40"),
            None
        );
        // A non-picker provider's name is never filtered even when it looks
        // numeric, and a picker-looking prefix without the path boundary is
        // not treated as a Photo Picker URI.
        assert!(!is_synthetic_picker_display_name(
            "content://media/external/images/media/40",
            "40.jpg"
        ));
        assert!(!is_synthetic_picker_display_name(
            "content://media/pickerx/0/com.google.android.photopicker/media/40",
            "40.jpg"
        ));
    }

    #[test]
    fn multi_select_keeps_each_picks_own_filename() {
        let picked = PickedImages {
            picks: vec![
                PickedImage {
                    path: "/tmp/1.jpg".into(),
                    preview_path: "/tmp/1p.jpg".into(),
                    mime: "image/jpeg".into(),
                    width: 10,
                    height: 10,
                    filename: display_name_or_none(Some("first.jpg")),
                },
                PickedImage {
                    path: "/tmp/2.png".into(),
                    preview_path: "/tmp/2p.jpg".into(),
                    mime: "image/jpeg".into(),
                    width: 20,
                    height: 20,
                    filename: display_name_or_none(Some("second.png")),
                },
                PickedImage {
                    path: "/tmp/3.jpg".into(),
                    preview_path: "/tmp/3p.jpg".into(),
                    mime: "image/jpeg".into(),
                    width: 30,
                    height: 30,
                    filename: display_name_or_none(Some("   ")),
                },
                PickedImage {
                    path: "/tmp/4.jpg".into(),
                    preview_path: "/tmp/4p.jpg".into(),
                    mime: "image/jpeg".into(),
                    width: 40,
                    height: 40,
                    filename: None,
                },
            ],
            failed: 1,
        };
        let (tuples, failed) = picked.into_tuple();
        assert_eq!(failed, 1);
        assert_eq!(tuples.len(), 4);
        assert_eq!(tuples[0].0, "/tmp/1.jpg");
        assert_eq!(tuples[0].5.as_deref(), Some("first.jpg"));
        assert_eq!(tuples[1].0, "/tmp/2.png");
        assert_eq!(tuples[1].5.as_deref(), Some("second.png"));
        assert_eq!(tuples[2].0, "/tmp/3.jpg");
        assert_eq!(tuples[2].5, None);
        assert_eq!(tuples[3].0, "/tmp/4.jpg");
        assert_eq!(tuples[3].5, None);
    }

    #[test]
    fn imports_decode_format_and_failures() {
        assert_eq!(
            parse_import("OK\u{1f}image/png\u{1f}30\u{1f}40").unwrap(),
            ImportOutcome::Picked(ImportInfo {
                mime: "image/png".to_string(),
                width: 30,
                height: 40
            })
        );
        assert_eq!(parse_import("FORMAT").unwrap(), ImportOutcome::Format);
        assert_eq!(parse_import("ERROR").unwrap(), ImportOutcome::Failed);
        assert_eq!(
            parse_import("NOPE").unwrap_err().code,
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
    fn converted_images_report_their_pixel_size() {
        let (width, height, size) =
            parse_converted("OK\u{1f}1200\u{1f}900\u{1f}30000").unwrap();
        assert_eq!((width, height, size), (1200, 900, 30_000));
        assert_eq!(
            parse_converted("FORMAT").unwrap_err().code,
            ErrorCode::MediaFormatUnsupported
        );
        assert_eq!(
            parse_converted("INVALID").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn pick_images_rejects_non_library_sources() {
        // The guard sits before any picker, directory or JNI call: on a host
        // build a missing guard would fall through to the platform stub.
        let root = temp_root("pick-source");
        let gate = test_gate(&root);
        assert_eq!(
            pick_images(&gate, &root.join("drafts"), "camera")
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(
            !root.join("drafts").exists(),
            "rejected before any directory work"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_counts_removed_files() {
        assert_eq!(parse_cleanup("OK\u{1f}3").unwrap(), 3);
        assert!(parse_cleanup("ERROR").is_err());
    }

    #[test]
    fn library_bridge_replies_decode_and_map_failures() {
        let albums = parse_library_albums("OK\u{1f}2\u{1f}-123\u{1f}Camera\u{1f}9\u{1f}45\u{1f}Screenshots\u{1f}5")
            .unwrap();
        assert_eq!(
            albums,
            vec![
                LibraryAlbum {
                    id: "-123".into(),
                    name: "Camera".into(),
                    count: 9
                },
                LibraryAlbum {
                    id: "45".into(),
                    name: "Screenshots".into(),
                    count: 5
                },
            ]
        );
        assert_eq!(
            parse_library_albums("FORBIDDEN").unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            parse_library_albums("BUSY").unwrap_err().code,
            ErrorCode::Conflict
        );
        assert_eq!(
            parse_library_albums("ERROR").unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(parse_library_albums("OK\u{1f}2\u{1f}only").is_err());

        let (items, total) = parse_library_page(
            "OK\u{1f}42\u{1f}2\u{1f}7\u{1f}/cache/thumb-a.jpg\u{1f}4032\u{1f}3024\u{1f}1700000000\u{1f}8\u{1f}\u{1f}0\u{1f}0\u{1f}0",
        )
        .unwrap();
        assert_eq!(total, 42);
        assert_eq!(
            items,
            vec![
                LibraryItem {
                    id: "7".into(),
                    thumb_path: "/cache/thumb-a.jpg".into(),
                    width: 4032,
                    height: 3024,
                    taken_at: 1_700_000_000,
                },
                LibraryItem {
                    id: "8".into(),
                    thumb_path: String::new(),
                    width: 0,
                    height: 0,
                    taken_at: 0,
                },
            ]
        );
        assert_eq!(
            parse_library_page("INVALID").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert!(parse_library_page("OK\u{1f}1\u{1f}1").is_err());

        assert_eq!(
            parse_library_preview("OK\u{1f}/cache/preview-a.jpg").unwrap(),
            "/cache/preview-a.jpg"
        );
        assert_eq!(
            parse_library_preview("FORBIDDEN").unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert!(parse_library_preview("OK").is_err());
    }

    #[test]
    fn library_import_rejects_non_numeric_ids_before_any_bridge_call() {
        let root = temp_root("library-import");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let ids = vec![
            "".to_string(),
            "../1".to_string(),
            "12/34".to_string(),
            "abc".to_string(),
        ];
        // Host builds fail closed in the bridge stub; the guard runs first.
        let result = library_import(&gate, &drafts, &ids);
        assert!(result.is_err());
        assert!(file_names(&drafts).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    // ---- fence: draft writes vs erase (P1b-1b) ---------------------------

    #[test]
    fn pair_adopt_commits_both_files_under_an_unchanged_epoch() {
        let root = temp_root("adopt-ok");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");

        let adopted = adopt_staged_pair(
            &gate,
            &drafts,
            expected,
            |staged_main, staged_preview| {
                std::fs::write(staged_main, b"jpeg").map_err(|_| error::internal())?;
                std::fs::write(staged_preview, b"preview").map_err(|_| error::internal())?;
                Ok(Some((1600u32, 1200u32)))
            },
            |(width, height)| {
                assert_eq!((*width, *height), (1600, 1200));
                claim_target_pair(
                    &drafts,
                    "import",
                    extension_for("image/jpeg")?,
                    "preview",
                    "jpg",
                )
            },
        )
        .expect("adopt")
        .expect("picked");

        let (size, main, preview) = adopted;
        assert_eq!(size, (1600, 1200));
        assert_eq!(std::fs::read(&main).unwrap(), b"jpeg");
        assert_eq!(std::fs::read(&preview).unwrap(), b"preview");
        assert_eq!(
            file_names(&drafts),
            vec![
                main.file_name().unwrap().to_string_lossy().into_owned(),
                preview.file_name().unwrap().to_string_lossy().into_owned(),
            ],
            "no staging file survives a committed adopt"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pair_adopt_abandons_both_files_when_the_epoch_moves_mid_write() {
        let root = temp_root("adopt-race");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");

        // The write itself runs the erase's bump, exactly like a lock landing
        // between the task-start capture and the commit check.
        let result = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |staged_main, staged_preview| {
                std::fs::write(staged_main, b"jpeg").map_err(|_| error::internal())?;
                std::fs::write(staged_preview, b"preview").map_err(|_| error::internal())?;
                let lease = gate.maintenance_lease().expect("lease");
                lease.bump_epoch();
                drop(lease);
                Ok(Some(()))
            },
            |_| {
                claim_target_pair(&drafts, "import", "jpg", "preview", "jpg")
            },
        );

        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(file_names(&drafts).is_empty(), "staging and targets go");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pair_adopt_fails_closed_when_the_erase_is_latched() {
        let root = temp_root("adopt-latched");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }

        let wrote = std::cell::Cell::new(false);
        let result = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |_, _| {
                wrote.set(true);
                Ok(Some(()))
            },
            |_| {
                Ok((
                    unique_path(&drafts, "import", "jpg"),
                    unique_path(&drafts, "preview", "jpg"),
                ))
            },
        );

        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(!wrote.get(), "no plaintext is written after the latch");
        assert!(file_names(&drafts).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pair_adopt_removes_both_staged_files_when_the_write_fails() {
        let root = temp_root("adopt-write-fail");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");

        let result = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |staged_main, _staged_preview| {
                std::fs::write(staged_main, b"partial").map_err(|_| error::internal())?;
                Err(error::internal())
            },
            |_| {
                Ok((
                    unique_path(&drafts, "import", "jpg"),
                    unique_path(&drafts, "preview", "jpg"),
                ))
            },
        );

        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(file_names(&drafts).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pair_adopt_removes_the_first_target_when_the_second_rename_fails() {
        let root = temp_root("adopt-rename-fail");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");
        // A directory at the preview target makes the second rename fail after
        // the main target already moved: the batch must undo both.
        let blocked = drafts.join("preview-blocked.jpg");
        std::fs::create_dir_all(&blocked).unwrap();

        let result = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |staged_main, staged_preview| {
                std::fs::write(staged_main, b"jpeg").map_err(|_| error::internal())?;
                std::fs::write(staged_preview, b"preview").map_err(|_| error::internal())?;
                Ok(Some(()))
            },
            |_| Ok((unique_path(&drafts, "import", "jpg"), blocked.clone())),
        );

        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(
            file_names(&drafts).is_empty(),
            "the first target and every staging file are removed"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cancelled_import_removes_staging_and_commits_nothing() {
        let root = temp_root("adopt-cancel");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");
        let planned = std::cell::Cell::new(false);

        let adopted = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |_, _| Ok(None),
            |_| {
                planned.set(true);
                Ok((
                    unique_path(&drafts, "import", "jpg"),
                    unique_path(&drafts, "preview", "jpg"),
                ))
            },
        )
        .expect("cancel");

        assert!(adopted.is_none());
        assert!(!planned.get(), "a cancel never plans targets");
        assert!(file_names(&drafts).is_empty(), "staging is removed");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_stop_rejects_an_epoch_that_moved_during_the_take() {
        let root = temp_root("recording-epoch");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");
        check_recording_epoch(&gate, expected).expect("current epoch");

        let mut staged = create_stage_files(&drafts, 1).expect("stage");
        let staged = staged.remove(0);
        std::fs::write(&staged, b"aac").unwrap();
        let target = drafts.join("voice-target.m4a");

        let lease = gate.maintenance_lease().expect("lease");
        lease.bump_epoch();
        drop(lease);
        assert_eq!(
            check_recording_epoch(&gate, expected).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            commit_staged_existing(&gate, &drafts, expected, &staged, &target)
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(!staged.exists(), "the take is deleted");
        assert!(!target.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_stop_fails_closed_when_the_erase_is_latched() {
        let root = temp_root("recording-latched");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");
        let mut staged = create_stage_files(&drafts, 1).expect("stage");
        let staged = staged.remove(0);
        std::fs::write(&staged, b"aac").unwrap();
        let target = drafts.join("voice-target.m4a");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }

        assert_eq!(
            check_recording_epoch(&gate, expected).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            commit_staged_existing(&gate, &drafts, expected, &staged, &target)
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(!staged.exists());
        assert!(!target.exists());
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

    /// The Kotlin writers cannot run on the host, so this gate keeps the Rust
    /// entries honest by source: dropping an adopt helper from one entry fails
    /// the assertion naming that signature, and the counts keep new writers
    /// from bypassing the shared commit.
    #[test]
    fn every_shell_draft_writer_goes_through_the_fenced_helpers() {
        let source = include_str!("mod.rs");
        let production = &source[..source.find("#[cfg(test)]").expect("tests section")];
        for (signature, helper) in [
            ("fn pick_image(", "adopt_staged_pair("),
            ("fn pick_images(", "adopt_staged_pair("),
            ("fn library_import(", "adopt_staged_pair("),
            ("fn image_to_jpeg(", "adopt_staged("),
            ("fn record_start(", "create_stage_files("),
            ("fn record_stop(", "check_recording_epoch("),
            ("fn record_stop(", "commit_staged_existing("),
        ] {
            let body = function_body(production, signature);
            assert!(
                body.contains(helper),
                "{signature} no longer calls {helper}: the writer left the fence"
            );
        }
        assert_eq!(
            production.matches("adopt_staged_pair(").count(),
            3,
            "pick_image, pick_images and library_import adopt through the pair helper"
        );
        assert_eq!(
            production.matches("commit_staged(").count(),
            2,
            "both adopt wrappers share one commit"
        );
    }

    #[test]
    fn claim_target_never_reuses_or_overwrites_a_name() {
        let root = temp_root("claim-target");
        let drafts = drafts_for(&root);
        let first = claim_target(&drafts, "import", "jpg").expect("first claim");
        std::fs::write(&first, b"keep").expect("write");
        let second = claim_target(&drafts, "import", "jpg").expect("second claim");
        assert_ne!(first, second, "a claimed name is never handed out twice");
        assert_eq!(std::fs::read(&first).unwrap(), b"keep");
        assert_eq!(
            std::fs::metadata(&second).unwrap().len(),
            0,
            "the claim is an empty placeholder"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claim_target_retries_after_name_collisions() {
        let root = temp_root("claim-collisions");
        let drafts = drafts_for(&root);
        let a = drafts.join("a.jpg");
        let b = drafts.join("b.jpg");
        std::fs::write(&a, b"a").expect("write a");
        std::fs::write(&b, b"b").expect("write b");
        let fresh = drafts.join("fresh.jpg");

        // The first two names are already taken: the claim must move on
        // without touching either file.
        let mut candidates = [a.clone(), b.clone(), fresh.clone()].into_iter();
        let claimed = claim_target_with(|| candidates.next().expect("candidate"))
            .expect("claim after collisions");
        assert_eq!(claimed, fresh);
        assert_eq!(
            std::fs::metadata(&claimed).unwrap().len(),
            0,
            "the retried claim is an empty placeholder"
        );
        assert_eq!(std::fs::read(&a).unwrap(), b"a", "a collision is left intact");
        assert_eq!(std::fs::read(&b).unwrap(), b"b", "a collision is left intact");

        let mut names = file_names(&drafts);
        names.sort();
        assert_eq!(names, vec!["a.jpg", "b.jpg", "fresh.jpg"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claim_target_gives_up_after_the_bounded_retries() {
        let root = temp_root("claim-exhausted");
        let drafts = drafts_for(&root);
        let a = drafts.join("a.jpg");
        std::fs::write(&a, b"keep").expect("write a");
        let calls = std::cell::Cell::new(0usize);

        let outcome = claim_target_with(|| {
            calls.set(calls.get() + 1);
            a.clone()
        });
        assert_eq!(outcome.unwrap_err().code, ErrorCode::Internal);
        assert_eq!(
            calls.get(),
            CLAIM_NAME_ATTEMPTS,
            "the retry bound is pinned by the attempt count"
        );
        assert_eq!(file_names(&drafts), vec!["a.jpg".to_owned()], "no residue");
        assert_eq!(std::fs::read(&a).unwrap(), b"keep", "the collision is intact");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_failed_preview_claim_removes_the_first_placeholder() {
        let root = temp_root("claim-pair-failure");
        let drafts = drafts_for(&root);
        let taken = drafts.join("taken.jpg");
        std::fs::write(&taken, b"taken").expect("write taken");
        let main_calls = std::cell::Cell::new(0usize);

        let outcome = claim_target_pair_with(
            || {
                main_calls.set(main_calls.get() + 1);
                drafts.join(format!("main-{}.jpg", main_calls.get()))
            },
            || taken.clone(),
        );
        assert_eq!(outcome.unwrap_err().code, ErrorCode::Internal);
        assert_eq!(main_calls.get(), 1, "the first claim runs once");
        assert_eq!(
            file_names(&drafts),
            vec!["taken.jpg".to_owned()],
            "the first placeholder is removed when the pair cannot complete"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_refused_target_outside_drafts_is_never_deleted() {
        let root = temp_root("claim-outside");
        let drafts = drafts_for(&root);
        let outside = root.join("outside.jpg");
        std::fs::write(&outside, b"outside").expect("write outside");
        let staged = drafts.join("stage-test.part");
        std::fs::write(&staged, b"aac").expect("write staged");
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");

        let result = commit_staged_existing(&gate, &drafts, expected, &staged, &outside);
        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(outside.exists(), "a target outside drafts is never deleted");
        assert_eq!(std::fs::read(&outside).unwrap(), b"outside");
        assert!(!staged.exists(), "the staged take is removed");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_refused_adopt_removes_the_claimed_target_placeholders() {
        let root = temp_root("claim-fence");
        let drafts = drafts_for(&root);
        let gate = test_gate(&root);
        let expected = capture_storage_epoch(&gate).expect("capture");

        // The plan runs after the write and claims real placeholder files;
        // the epoch moved in between, so the commit must take them all back.
        let result = adopt_staged_pair::<()>(
            &gate,
            &drafts,
            expected,
            |staged_main, staged_preview| {
                std::fs::write(staged_main, b"jpeg").map_err(|_| error::internal())?;
                std::fs::write(staged_preview, b"preview").map_err(|_| error::internal())?;
                let lease = gate.maintenance_lease().expect("lease");
                lease.bump_epoch();
                drop(lease);
                Ok(Some(()))
            },
            |_| claim_target_pair(&drafts, "import", "jpg", "preview", "jpg"),
        );

        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);
        assert!(
            file_names(&drafts).is_empty(),
            "staging and claimed placeholders all go"
        );
        let _ = std::fs::remove_dir_all(&root);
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
