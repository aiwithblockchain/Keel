//! Media commands: upload, download, ack, cancel (contract §1, requirements
//! §2.3.5).
//!
//! Content keys never leave the kernel. Each object is encrypted with a fresh
//! 32-byte key, sealed with the vault LSK for 7-day retry, and only the
//! ciphertext is uploaded. Downloads decrypt into a core-owned protected temp
//! file; the UI only ever receives the opaque handle.

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{MediaDownloadProgressPayload, MediaUploadProgressPayload};
use keel_contracts::media::{
    MediaAckRequest, MediaAckResponse, MediaCancelRequest, MediaCancelResponse,
    MediaDownloadRequest, MediaDownloadResponse, MediaKind, MediaMeta, MediaPayload,
    MediaPlaintextSource, MediaTaskPhase, MediaTaskStage, MediaUploadRequest, MediaUploadResponse,
    MediaVariant,
};
use keel_contracts::messaging::MessageAttachment;
use keel_core::envelope::InnerAttachment;
use keel_core::media_stream;
use serde::Deserialize;
use zeroize::Zeroizing;

use super::db::{MessageDb, commit_guarded, guarded_db_error};
use super::events::MessagingEvent;
use super::http;
use super::media_files::{MediaFiles, recv_rel, sent_rel, valid_object_id};
use super::rows;
use super::transport::{HttpMethod, RequestClass, RetryGuard};
use super::{ExpiryCancel, MediaOps, MessagingService, internal_error, lock_media_ops};
use crate::NetworkGate;
use crate::storage::{GateError, GuardedError, StorageGate};

/// Plaintext limit: 10 MiB by plaintext, matching the media contract.
pub(crate) const MAX_PLAINTEXT_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ID_BYTES: usize = 128;

/// Maps a guarded file-store failure onto the command boundary: a fence
/// refusal is fail-closed — `INTERNAL` for a latch or lock-order refusal,
/// `VAULT_LOCKED` when the storage epoch moved (a lock or erase landed); an
/// I/O failure keeps its own shape.
///
/// Mirrors [`guarded_db_error`] for the file store: `site` names the write
/// point and appears in the debug-build `fs.guard` line for a fence refusal,
/// with the same `kind` vocabulary. The line carries only the site and the
/// refusal kind — never a path, an address or object content.
fn guarded_command_error(site: &'static str, error: GuardedError<CommandError>) -> CommandError {
    match error {
        GuardedError::Gate(error) => {
            #[cfg(debug_assertions)]
            {
                let kind = match &error {
                    GateError::NestedLock => "nested_lease",
                    GateError::EraseLatched => "erase_latched",
                    GateError::EpochChanged { .. } => "epoch_changed",
                };
                keel_core::log::write(format_args!("{}", fs_guard_line(site, kind)));
            }
            #[cfg(not(debug_assertions))]
            {
                let _ = (site, &error);
            }
            if matches!(error, GateError::EpochChanged { .. }) {
                // A lock or erase landed between capture and write: answer as
                // a locked vault so the UI holds the work instead of failing
                // it (same mapping as `guarded_db_error`).
                super::vault_locked_error()
            } else {
                internal_error()
            }
        }
        GuardedError::Inner(error) => error,
    }
}

/// The debug-build `fs.guard` line, kept apart from the emit so a test can pin
/// its shape: a site and a kind, never a path, an address or content.
#[cfg(debug_assertions)]
fn fs_guard_line(site: &str, kind: &str) -> String {
    format!("{{\"m\":\"fs.guard\",\"site\":\"{site}\",\"kind\":\"{kind}\"}}")
}

/// Shared liveness predicate for media materialization and shell adopt
/// confirmation: a media row is alive when it is an unsent outbound
/// placeholder (no matching message row yet) or its bound message is not
/// tombstoned and not past `expire_at`.
fn media_object_alive(
    connection: &rusqlite::Connection,
    media_id: &str,
    now: i64,
) -> rusqlite::Result<bool> {
    let count: i64 = connection.query_row(
        "SELECT count(*) FROM media_objects mo \
         WHERE mo.media_id = ?1 AND ( \
           (mo.direction = ?3 AND NOT EXISTS \
             (SELECT 1 FROM messages m WHERE m.id = mo.message_id)) \
           OR EXISTS (SELECT 1 FROM messages m WHERE m.id = mo.message_id \
             AND m.deleted_at IS NULL AND (m.expire_at IS NULL OR m.expire_at > ?2)) \
         )",
        rusqlite::params![media_id, now, rows::DIRECTION_OUT],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAccepted {
    media_id: String,
    accepted_at: u64,
    expires_at: u64,
    ciphertext_size: u64,
    ciphertext_sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadUrl {
    url: String,
    #[allow(dead_code)]
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AckAccepted {
    #[allow(dead_code)]
    acked: Vec<String>,
}

const MEDIA_COLUMNS: &str = "upload_id, media_id, message_id, peer, attachment_id, variant, kind, \
     mime, plaintext_size, duration_ms, width, height, key_sealed, key_nonce, header, \
     ciphertext_path, ciphertext_sha256, ciphertext_size, plaintext_sha256, chunk_bytes, chunks, \
     direction, accepted_at, expires_at, acked_at, created_at";

pub(crate) struct StoredMedia {
    #[allow(dead_code)]
    pub upload_id: String,
    pub media_id: Option<String>,
    #[allow(dead_code)]
    pub message_id: String,
    pub peer: String,
    pub attachment_id: String,
    pub variant: String,
    pub kind: String,
    pub mime: String,
    pub plaintext_size: u64,
    pub duration_ms: Option<u32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub key_sealed: Vec<u8>,
    pub key_nonce: Vec<u8>,
    pub header: Vec<u8>,
    /// Relative path in the ciphertext store; the bytes themselves are on
    /// disk, never in the row (v6).
    pub ciphertext_path: Option<String>,
    pub ciphertext_sha256: Option<String>,
    pub ciphertext_size: u64,
    pub plaintext_sha256: Option<String>,
    pub chunk_bytes: u32,
    pub chunks: u32,
    pub direction: i64,
    pub accepted_at: Option<u64>,
    pub expires_at: Option<u64>,
    /// Set once the server acknowledged the inbound object; the persisted
    /// ciphertext stays for offline history.
    pub acked_at: Option<u64>,
    #[allow(dead_code)]
    pub created_at: u64,
}

/// Everything the pending-media row needs, owned so the store can run on a
/// blocking thread (the upload request itself refuses to outlive the await).
struct PendingMediaRow {
    upload_id: String,
    message_id: String,
    peer: String,
    attachment_id: String,
    variant: &'static str,
    kind: &'static str,
    mime: String,
    plaintext_size: u64,
    duration_ms: Option<u64>,
    width: Option<u32>,
    height: Option<u32>,
    key_sealed: Vec<u8>,
    key_nonce: Vec<u8>,
    now: u64,
}

impl StoredMedia {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let unsigned = |index: usize| -> rusqlite::Result<u64> {
            let value: i64 = row.get(index)?;
            Ok(u64::try_from(value).unwrap_or(0))
        };
        Ok(Self {
            upload_id: row.get(0)?,
            media_id: row.get(1)?,
            message_id: row.get(2)?,
            peer: row.get(3)?,
            attachment_id: row.get(4)?,
            variant: row.get(5)?,
            kind: row.get(6)?,
            mime: row.get(7)?,
            plaintext_size: unsigned(8)?,
            duration_ms: row
                .get::<_, Option<i64>>(9)?
                .and_then(|value| u32::try_from(value).ok()),
            width: row
                .get::<_, Option<i64>>(10)?
                .and_then(|value| u32::try_from(value).ok()),
            height: row
                .get::<_, Option<i64>>(11)?
                .and_then(|value| u32::try_from(value).ok()),
            key_sealed: row.get(12)?,
            key_nonce: row.get(13)?,
            header: row.get(14)?,
            ciphertext_path: row.get(15)?,
            ciphertext_sha256: row.get(16)?,
            ciphertext_size: unsigned(17)?,
            plaintext_sha256: row.get(18)?,
            chunk_bytes: u32::try_from(unsigned(19)?).unwrap_or(0),
            chunks: u32::try_from(unsigned(20)?).unwrap_or(0),
            direction: row.get(21)?,
            accepted_at: row
                .get::<_, Option<i64>>(22)?
                .and_then(|value| u64::try_from(value).ok()),
            expires_at: row
                .get::<_, Option<i64>>(23)?
                .and_then(|value| u64::try_from(value).ok()),
            acked_at: row
                .get::<_, Option<i64>>(24)?
                .and_then(|value| u64::try_from(value).ok()),
            created_at: unsigned(25)?,
        })
    }
}

/// Stage timings for the media pipeline. Debug builds only; a single JSON line
/// on stderr so a device run can be aggregated with `media.prof`.
#[cfg(debug_assertions)]
fn profile_stage(op: &str, stage: &str, ms: f64, bytes: Option<u64>) {
    let line = serde_json::json!({
        "m": "media.prof",
        "op": op,
        "stage": stage,
        "ms": (ms * 10.0).round() / 10.0,
        "bytes": bytes,
    });
    keel_core::log::write(format_args!("{line}"));
}

#[cfg(not(debug_assertions))]
fn profile_stage(_op: &str, _stage: &str, _ms: f64, _bytes: Option<u64>) {}

fn invalid() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn conflict() -> CommandError {
    CommandError::new(ErrorCode::Conflict)
}

fn cancelled_error() -> CommandError {
    // Cancellation has no contract error code; the terminal event is
    // authoritative and the UI must not show this as a failure.
    CommandError::new(ErrorCode::InvalidInput)
}

fn upload_retry_guard(
    cancel: Arc<AtomicBool>,
    network: Arc<NetworkGate>,
    background: Arc<ExpiryCancel>,
) -> RetryGuard {
    RetryGuard::from_fn(move || {
        cancel.load(Ordering::SeqCst)
            || network.require_enabled().is_err()
            || background.is_paused()
    })
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(text.len() / 2);
    for pair in bytes.chunks(2) {
        let high = (pair[0] as char).to_digit(16)?;
        let low = (pair[1] as char).to_digit(16)?;
        out.push(u8::try_from(high * 16 + low).ok()?);
    }
    Some(out)
}

fn validate_id(value: &str) -> Result<(), CommandError> {
    if value.is_empty() || value.len() > MAX_ID_BYTES {
        return Err(invalid());
    }
    Ok(())
}

/// Ids that become file names must be path-safe: `[A-Za-z0-9_-]`, 1–128 bytes.
fn validate_object_id(value: &str) -> Result<(), CommandError> {
    if !valid_object_id(value) {
        return Err(invalid());
    }
    Ok(())
}

/// Whether some row already points at `relative`. A failed write may only
/// remove its file when nothing references it; when the database cannot say
/// (closed), keep the file — an orphan is swept later, a lost copy is not.
fn media_path_referenced(db: &MessageDb, relative: &str) -> bool {
    db.with_connection(|connection| {
        Ok(connection.query_row(
            "SELECT count(*) FROM media_objects WHERE ciphertext_path = ?1",
            [relative],
            |row| row.get::<_, i64>(0),
        )? > 0)
    })
    .unwrap_or(true)
}

/// (P1a) one rule for "a stored object whose row did not land"
/// (design §5.3② item 5). Replaces the split handling in
/// `store_pending_media_blocking` and the receive `Ok(_)` branch. The whole
/// decision runs under the fence read side, so the reference check cannot race
/// an erase: lock order is fence read side, then the database mutex.
///
/// - epoch changed → delete the file unconditionally, never fall back to
///   "database closed keeps the file";
/// - epoch unchanged → keep the file only when a row references it
///   ([`media_path_referenced`]); a closed database keeps it, because an
///   orphan is reclaimable by the sweep while a lost object is not.
///
/// **Never call this while holding a lease.** A nested write side is a
/// call-site bug, not a storage condition: debug builds log it loudly and
/// both build modes keep the file for the orphan sweep rather than deleting
/// on a bug path. `EraseLatched` is the one refusal that deletes: the
/// deletion segment owns (and is about to remove) the whole tree, so the
/// removal is at worst a no-op.
fn settle_stored_object(
    gate: &StorageGate,
    captured_epoch: u64,
    db: &MessageDb,
    files: &MediaFiles,
    relative: &str,
) {
    match gate.read() {
        Ok(guard) => {
            if guard.check_epoch(captured_epoch).is_err() || !media_path_referenced(db, relative) {
                files.remove(relative);
            }
        }
        Err(GateError::EraseLatched) => {
            files.remove(relative);
        }
        Err(GateError::NestedLock) => {
            // A lease is already held on this thread: the caller is wrong,
            // the file is not. Keep it for the sweep.
            #[cfg(debug_assertions)]
            keel_core::log::write(format_args!(
                "{{\"m\":\"media.settle\",\"error\":\"nested_lease\"}}"
            ));
        }
        // `read()` cannot report an epoch change today; if it ever does, the
        // file belongs to no live generation, so drop it like the stale case.
        Err(GateError::EpochChanged { .. }) => {
            files.remove(relative);
        }
    }
}

fn media_kind_name(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Image => "image",
        MediaKind::Voice => "voice",
        _ => "unknown",
    }
}

fn variant_name(variant: MediaVariant) -> &'static str {
    match variant {
        MediaVariant::Media => "media",
        MediaVariant::Preview => "preview",
        _ => "unknown",
    }
}

fn parse_kind(text: &str) -> Option<MediaKind> {
    match text {
        "image" => Some(MediaKind::Image),
        "voice" => Some(MediaKind::Voice),
        _ => None,
    }
}

fn validate_kind(kind: MediaKind, mime: &str) -> Result<(), CommandError> {
    let allowed = match kind {
        MediaKind::Image => matches!(mime, "image/jpeg" | "image/png" | "image/webp"),
        MediaKind::Voice => mime == "audio/mp4",
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err(CommandError::new(ErrorCode::MediaFormatUnsupported))
    }
}

pub(crate) fn prepare_temp_dir(path: &Path) {
    let _ = fs::create_dir_all(path);
    set_private_dir(path);
    clear_temp_dir(path);
}

pub(crate) fn clear_temp_dir(path: &Path) {
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(unix)]
fn set_private_dir(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_private_dir(_path: &Path) {}

#[cfg(unix)]
fn set_private_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_private_file(_path: &Path) {}

fn extension_for(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "audio/mp4" => "m4a",
        _ => "bin",
    }
}

/// The download task no longer owns the temp file; a concurrent cache cleanup
/// may delete it (the viewer re-downloads on next open).
fn release_temp_handle(response: &MediaDownloadResponse) {
    if let MediaPayload::Handle { handle } = &response.payload {
        crate::cache::mark_temp_idle(Path::new(handle));
    }
}

impl MessagingService {
    fn begin_task(&self, task_id: &str) -> Result<Arc<AtomicBool>, CommandError> {
        validate_id(task_id)?;
        let flag = Arc::new(AtomicBool::new(false));
        let mut tasks = self
            .media_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if tasks.contains_key(task_id) {
            return Err(invalid());
        }
        tasks.insert(task_id.to_owned(), Arc::clone(&flag));
        Ok(flag)
    }

    fn end_task(&self, task_id: &str) {
        self.media_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(task_id);
    }

    fn task_cancelled(flag: &AtomicBool) -> bool {
        flag.load(Ordering::SeqCst)
    }

    // Upload progress payloads are assembled flat by every call site.
    #[allow(clippy::too_many_arguments)]
    fn emit_upload(
        &self,
        request: &MediaUploadRequest,
        media_id: Option<String>,
        phase: MediaTaskPhase,
        stage: Option<MediaTaskStage>,
        done: u64,
        total: Option<u64>,
        error: Option<CommandError>,
    ) {
        self.emit(MessagingEvent::MediaUploadProgress(
            MediaUploadProgressPayload {
                task_id: request.task_id.clone(),
                upload_id: request.upload_id.clone(),
                message_id: Some(request.message_id.clone()),
                media_id,
                phase,
                stage,
                uploaded_bytes: done,
                total_bytes: total,
                error,
            },
        ));
    }

    fn emit_download(
        &self,
        request: &MediaDownloadRequest,
        phase: MediaTaskPhase,
        stage: Option<MediaTaskStage>,
        done: u64,
        total: Option<u64>,
        error: Option<CommandError>,
    ) {
        self.emit(MessagingEvent::MediaDownloadProgress(
            MediaDownloadProgressPayload {
                task_id: request.task_id.clone(),
                media_id: request.media_id.clone(),
                phase,
                stage,
                downloaded_bytes: done,
                total_bytes: total,
                error,
            },
        ));
    }

    pub fn media_cancel(
        &self,
        request: MediaCancelRequest,
    ) -> Result<MediaCancelResponse, CommandError> {
        validate_id(&request.task_id)?;
        let tasks = self
            .media_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match tasks.get(&request.task_id) {
            Some(flag) => {
                flag.store(true, Ordering::SeqCst);
                Ok(MediaCancelResponse {
                    task_id: request.task_id,
                    cancelled: true,
                })
            }
            None => Ok(MediaCancelResponse {
                task_id: request.task_id,
                cancelled: false,
            }),
        }
    }

    pub async fn media_upload(
        &self,
        request: MediaUploadRequest,
    ) -> Result<MediaUploadResponse, CommandError> {
        let flag = self.begin_task(&request.task_id)?;
        let result = self.media_upload_inner(&request, &flag).await;
        let cancelled = Self::task_cancelled(&flag);
        self.end_task(&request.task_id);
        match result {
            Ok(_) if cancelled => {
                self.emit_upload(
                    &request,
                    None,
                    MediaTaskPhase::Cancelled,
                    None,
                    0,
                    None,
                    None,
                );
                Err(cancelled_error())
            }
            Ok(response) => {
                self.emit_upload(
                    &request,
                    Some(response.media_id.clone()),
                    MediaTaskPhase::Completed,
                    None,
                    response.ciphertext_size,
                    Some(response.ciphertext_size),
                    None,
                );
                Ok(response)
            }
            Err(error) => {
                if cancelled {
                    self.emit_upload(
                        &request,
                        None,
                        MediaTaskPhase::Cancelled,
                        None,
                        0,
                        None,
                        None,
                    );
                } else {
                    self.emit_upload(
                        &request,
                        None,
                        MediaTaskPhase::Failed,
                        None,
                        0,
                        None,
                        Some(error.clone()),
                    );
                }
                Err(error)
            }
        }
    }

    async fn media_upload_inner(
        &self,
        request: &MediaUploadRequest,
        flag: &Arc<AtomicBool>,
    ) -> Result<MediaUploadResponse, CommandError> {
        let total_started = std::time::Instant::now();
        self.require_network()?;
        validate_object_id(&request.upload_id)?;
        validate_id(&request.message_id)?;
        validate_id(&request.attachment_id)?;
        validate_kind(request.kind, &request.mime)?;
        if request.kind == MediaKind::Voice
            && request
                .extra_meta
                .and_then(|meta| meta.duration_ms)
                .is_none()
        {
            return Err(invalid());
        }
        if request.plaintext_size == 0 {
            return Err(invalid());
        }
        if request.plaintext_size > MAX_PLAINTEXT_BYTES {
            return Err(CommandError::new(ErrorCode::MediaTooLarge));
        }

        let own = self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(&request.to)?;
        if peer == own {
            return Err(invalid());
        }
        // A locally known own block rejects before any cached completed upload
        // can be replayed as a success.
        if self.has_local_block(&peer)? {
            return Err(CommandError::new(ErrorCode::Blocked));
        }

        // A local retry with the same uploadId reuses the stored ciphertext and
        // key; a completed upload returns its original acceptance.
        let existing = self.load_media_by_upload(&request.upload_id)?;
        if let Some(stored) = &existing {
            if stored.peer != peer
                || stored.attachment_id != request.attachment_id
                || stored.variant != variant_name(request.variant)
                || stored.kind != media_kind_name(request.kind)
                || stored.mime != request.mime
                || stored.plaintext_size != request.plaintext_size
            {
                return Err(conflict());
            }
            if let Some(media_id) = &stored.media_id {
                return Ok(MediaUploadResponse {
                    task_id: request.task_id.clone(),
                    upload_id: request.upload_id.clone(),
                    media_id: media_id.clone(),
                    attachment_id: request.attachment_id.clone(),
                    variant: request.variant,
                    accepted_at: stored.accepted_at.unwrap_or(0),
                    expires_at: stored.expires_at.unwrap_or(0),
                    ciphertext_size: stored.ciphertext_size,
                    ciphertext_sha256: stored.ciphertext_sha256.clone().unwrap_or_default(),
                });
            }
        }

        self.emit_upload(request, None, MediaTaskPhase::Running, None, 0, None, None);
        let (ciphertext, ciphertext_sha256) = if let Some(stored) = &existing {
            // Retry must reuse the exact ciphertext; never re-encrypt.
            let relative = stored.ciphertext_path.clone().ok_or_else(internal_error)?;
            let files = self.media_files.clone();
            let bytes = tokio::task::spawn_blocking(move || files.load(&relative))
                .await
                .map_err(|_| internal_error())??;
            let sha = stored
                .ciphertext_sha256
                .clone()
                .ok_or_else(internal_error)?;
            (bytes, sha)
        } else {
            self.emit_upload(
                request,
                None,
                MediaTaskPhase::Running,
                Some(MediaTaskStage::Encrypting),
                0,
                Some(request.plaintext_size),
                None,
            );
            // File read and chunked encryption are CPU/IO work: keep them off
            // the async workers. Progress is only recorded here and emitted
            // from the async side after the join.
            let source = request.plaintext.clone();
            let expected = request.plaintext_size;
            let key = media_stream::random_key().map_err(|_| internal_error())?;
            let encrypt_key = key.clone();
            let task_flag = Arc::clone(flag);
            let (read_ms, encrypt_ms, sealed, last_done) = tokio::task::spawn_blocking(move || {
                if task_flag.load(Ordering::SeqCst) {
                    return Err(cancelled_error());
                }
                let read_started = std::time::Instant::now();
                let plaintext = Self::read_plaintext(&source, expected)?;
                let read_ms = read_started.elapsed().as_secs_f64() * 1000.0;
                if task_flag.load(Ordering::SeqCst) {
                    return Err(cancelled_error());
                }
                let encrypt_started = std::time::Instant::now();
                let mut last_done = 0u64;
                let sealed = media_stream::encrypt(&encrypt_key, &plaintext, |done, _| {
                    last_done = done;
                })
                .map_err(|_| internal_error())?;
                let encrypt_ms = encrypt_started.elapsed().as_secs_f64() * 1000.0;
                drop(plaintext);
                Ok((read_ms, encrypt_ms, sealed, last_done))
            })
            .await
            .map_err(|_| internal_error())??;
            profile_stage("upload", "read", read_ms, Some(expected));
            profile_stage("upload", "encrypt", encrypt_ms, Some(expected));
            self.emit_upload(
                request,
                None,
                MediaTaskPhase::Running,
                Some(MediaTaskStage::Encrypting),
                last_done,
                Some(request.plaintext_size),
                None,
            );
            if Self::task_cancelled(flag) {
                return Err(cancelled_error());
            }
            let seal_started = std::time::Instant::now();
            let (key_sealed, key_nonce) = self.lsk_seal(&key[..])?;
            profile_stage(
                "upload",
                "lsk_seal",
                seal_started.elapsed().as_secs_f64() * 1000.0,
                None,
            );
            let now = self.clock.now_ms();
            let store_started = std::time::Instant::now();
            let meta = request.extra_meta.unwrap_or_default();
            let row = PendingMediaRow {
                upload_id: request.upload_id.clone(),
                message_id: request.message_id.clone(),
                peer: peer.clone(),
                attachment_id: request.attachment_id.clone(),
                variant: variant_name(request.variant),
                kind: media_kind_name(request.kind),
                mime: request.mime.clone(),
                plaintext_size: request.plaintext_size,
                duration_ms: meta.duration_ms,
                width: meta.width,
                height: meta.height,
                key_sealed,
                key_nonce: key_nonce.to_vec(),
                now,
            };
            // The file write and the (now tiny) metadata transaction are both
            // blocking; run them together off the async workers.
            let db = Arc::clone(&self.db);
            let files = self.media_files.clone();
            let gate = Arc::clone(self.gate());
            let epoch = self.storage_epoch();
            let sealed = tokio::task::spawn_blocking(move || {
                Self::store_pending_media_blocking(&db, &files, &gate, epoch, &row, &sealed)
                    .map(|()| sealed)
            })
            .await
            .map_err(|_| internal_error())??;
            profile_stage(
                "upload",
                "db_store",
                store_started.elapsed().as_secs_f64() * 1000.0,
                Some(sealed.ciphertext.len() as u64),
            );
            (
                sealed.ciphertext.to_vec(),
                hex_lower(&sealed.ciphertext_sha256),
            )
        };

        let ciphertext_size = ciphertext.len() as u64;
        let headers = vec![
            ("X-Keel-Upload-Id".to_owned(), request.upload_id.clone()),
            (
                "X-Keel-Ciphertext-Sha256".to_owned(),
                ciphertext_sha256.clone(),
            ),
            ("X-Keel-To".to_owned(), peer.clone()),
        ];
        let retry_guard = upload_retry_guard(
            Arc::clone(flag),
            self.vault().network_gate(),
            Arc::clone(&self.expiry_cancel),
        );
        let bytes = {
            // Encrypting is done; the network leg has no byte progress, so the
            // UI switches to an indeterminate "uploading" state instead of a
            // fake 100%.
            self.emit_upload(
                request,
                None,
                MediaTaskPhase::Running,
                Some(MediaTaskStage::Uploading),
                0,
                None,
                None,
            );
            let http_started = std::time::Instant::now();
            let bytes = self
                .authorized_raw(
                    HttpMethod::Post,
                    "/v1/media",
                    Some(ciphertext),
                    headers,
                    Some("application/octet-stream".to_owned()),
                    RequestClass::Upload,
                    retry_guard,
                )
                .await?;
            profile_stage(
                "upload",
                "http",
                http_started.elapsed().as_secs_f64() * 1000.0,
                Some(ciphertext_size),
            );
            bytes
        };
        if Self::task_cancelled(flag) {
            return Err(cancelled_error());
        }
        let accepted: UploadAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        if accepted.ciphertext_size != ciphertext_size
            || !accepted
                .ciphertext_sha256
                .eq_ignore_ascii_case(&ciphertext_sha256)
        {
            return Err(conflict());
        }

        self.finish_upload(
            &request.upload_id,
            &accepted.media_id,
            accepted.accepted_at,
            accepted.expires_at,
        )?;
        profile_stage(
            "upload",
            "total",
            total_started.elapsed().as_secs_f64() * 1000.0,
            Some(ciphertext_size),
        );
        Ok(MediaUploadResponse {
            task_id: request.task_id.clone(),
            upload_id: request.upload_id.clone(),
            media_id: accepted.media_id,
            attachment_id: request.attachment_id.clone(),
            variant: request.variant,
            accepted_at: accepted.accepted_at,
            expires_at: accepted.expires_at,
            ciphertext_size: accepted.ciphertext_size,
            ciphertext_sha256: accepted.ciphertext_sha256,
        })
    }

    fn read_plaintext(
        source: &MediaPlaintextSource,
        expected: u64,
    ) -> Result<Zeroizing<Vec<u8>>, CommandError> {
        match source {
            MediaPlaintextSource::Bytes { bytes } => {
                if bytes.len() as u64 != expected || expected > MAX_PLAINTEXT_BYTES {
                    return Err(invalid());
                }
                Ok(Zeroizing::new(bytes.clone()))
            }
            MediaPlaintextSource::Handle { handle, size } => {
                if *size != expected || expected > MAX_PLAINTEXT_BYTES {
                    return Err(invalid());
                }
                let path = Path::new(handle);
                let metadata = fs::metadata(path).map_err(|_| invalid())?;
                if !metadata.is_file() || metadata.len() != expected {
                    return Err(invalid());
                }
                let bytes = fs::read(path).map_err(|_| invalid())?;
                if bytes.len() as u64 != expected {
                    return Err(invalid());
                }
                Ok(Zeroizing::new(bytes))
            }
        }
    }

    fn store_pending_media_blocking(
        db: &MessageDb,
        files: &MediaFiles,
        gate: &StorageGate,
        epoch: u64,
        row: &PendingMediaRow,
        sealed: &media_stream::SealedMedia,
    ) -> Result<(), CommandError> {
        let relative = sent_rel(&row.upload_id);
        files
            .store_guarded(gate, epoch, &relative, &sealed.ciphertext[..])
            .map_err(|error| guarded_command_error("store_pending_media_blocking", error))?;
        let stored = db
            .with_connection_guarded(gate, epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                // The replaced rows' objects stay on disk as unreferenced
                // orphans; the stage-4 sweep reclaims them by mtime (design §3).
                transaction.execute(
                    "DELETE FROM media_objects WHERE peer = ?1 AND attachment_id = ?2 \
                     AND variant = ?3 AND upload_id <> ?4 AND media_id IS NULL",
                    rusqlite::params![&row.peer, &row.attachment_id, row.variant, &row.upload_id],
                )?;
                transaction.execute(
                    "INSERT INTO media_objects \
                     (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
                      plaintext_size, duration_ms, width, height, key_sealed, key_nonce, header, \
                      ciphertext_path, ciphertext_sha256, ciphertext_size, plaintext_sha256, \
                      chunk_bytes, chunks, direction, accepted_at, expires_at, created_at) \
                     VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, \
                      ?15, ?16, ?17, ?18, ?19, ?20, 2, NULL, NULL, ?21) \
                     ON CONFLICT(upload_id) DO UPDATE SET \
                      ciphertext_path = excluded.ciphertext_path, \
                      ciphertext_sha256 = excluded.ciphertext_sha256, \
                      ciphertext_size = excluded.ciphertext_size, \
                      plaintext_sha256 = excluded.plaintext_sha256, \
                      key_sealed = excluded.key_sealed, key_nonce = excluded.key_nonce, \
                      header = excluded.header, chunk_bytes = excluded.chunk_bytes, \
                      chunks = excluded.chunks",
                    rusqlite::params![
                        &row.upload_id,
                        &row.message_id,
                        &row.peer,
                        &row.attachment_id,
                        row.variant,
                        row.kind,
                        &row.mime,
                        i64::try_from(row.plaintext_size).unwrap_or(i64::MAX),
                        row.duration_ms
                            .map(|value| i64::try_from(value).unwrap_or(i64::MAX)),
                        row.width.map(i64::from),
                        row.height.map(i64::from),
                        &row.key_sealed,
                        &row.key_nonce,
                        &sealed.header[..],
                        &relative,
                        hex_lower(&sealed.ciphertext_sha256),
                        i64::try_from(sealed.ciphertext.len()).unwrap_or(i64::MAX),
                        hex_lower(&sealed.plaintext_sha256),
                        i64::from(sealed.chunk_bytes),
                        i64::from(sealed.chunks),
                        i64::try_from(row.now).unwrap_or(i64::MAX),
                    ],
                )?;
                commit_guarded(transaction, guard, epoch)
            })
            .map_err(|error| guarded_db_error("store_pending_media_blocking", error));
        if let Err(error) = stored {
            // The row never landed; drop the object unless a concurrent
            // writer already pointed its row at this same path.
            settle_stored_object(gate, epoch, db, files, &relative);
            return Err(error);
        }
        Ok(())
    }

    fn finish_upload(
        &self,
        upload_id: &str,
        media_id: &str,
        accepted_at: u64,
        expires_at: u64,
    ) -> Result<(), CommandError> {
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute(
                    "UPDATE media_objects SET media_id = ?2, accepted_at = ?3, expires_at = ?4 \
                     WHERE upload_id = ?1",
                    rusqlite::params![
                        upload_id,
                        media_id,
                        i64::try_from(accepted_at).unwrap_or(i64::MAX),
                        i64::try_from(expires_at).unwrap_or(i64::MAX)
                    ],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("finish_upload", error))
    }

    fn load_media_by_upload(&self, upload_id: &str) -> Result<Option<StoredMedia>, CommandError> {
        self.load_media("upload_id", upload_id)
    }

    pub(crate) fn load_media_by_id(
        &self,
        media_id: &str,
    ) -> Result<Option<StoredMedia>, CommandError> {
        self.load_media("media_id", media_id)
    }

    fn load_media(&self, column: &str, value: &str) -> Result<Option<StoredMedia>, CommandError> {
        let sql = format!("SELECT {MEDIA_COLUMNS} FROM media_objects WHERE {column} = ?1");
        self.db
            .with_connection(|connection| {
                use rusqlite::OptionalExtension;
                Ok(connection
                    .query_row(&sql, [value], StoredMedia::read)
                    .optional()?)
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn media_attachments_for_send(
        &self,
        peer: &str,
        attachments: &[MessageAttachment],
    ) -> Result<(u64, Vec<InnerAttachment>, Vec<String>), CommandError> {
        if attachments.is_empty() {
            return Err(invalid());
        }
        let mut inner = Vec::with_capacity(attachments.len() * 2);
        let mut media_ids = Vec::with_capacity(attachments.len() * 2);
        let mut kind_code = None;
        let mut seen_attachments = HashSet::new();
        let mut seen_media = HashSet::new();
        for attachment in attachments {
            if !seen_attachments.insert(attachment.attachment_id.as_str())
                || !seen_media.insert(attachment.media_id.as_str())
            {
                return Err(invalid());
            }
            let main = self
                .load_media_by_id(&attachment.media_id)?
                .ok_or_else(invalid)?;
            if main.peer != peer
                || main.attachment_id != attachment.attachment_id
                || main.variant != "media"
                || main.direction != rows::DIRECTION_OUT
                || main.kind != media_kind_name(attachment.kind)
                || main.mime != attachment.mime
                || main.plaintext_size != attachment.plaintext_size
                || main.duration_ms
                    != attachment
                        .duration_ms
                        .and_then(|value| u32::try_from(value).ok())
                || main.width != attachment.width
                || main.height != attachment.height
            {
                return Err(invalid());
            }
            if attachment.kind != MediaKind::Image && attachment.preview_media_id.is_some() {
                return Err(invalid());
            }
            let code = match parse_kind(&main.kind) {
                Some(MediaKind::Image) => keel_core::envelope::INNER_IMAGE,
                Some(MediaKind::Voice) => keel_core::envelope::INNER_VOICE,
                Some(_) | None => return Err(invalid()),
            };
            if let Some(previous) = kind_code
                && previous != code
            {
                return Err(invalid());
            }
            kind_code = Some(code);
            inner.push(self.inner_attachment(&main, attachment)?);
            media_ids.push(main.media_id.clone().ok_or_else(internal_error)?);

            if let Some(preview_id) = &attachment.preview_media_id {
                if !seen_media.insert(preview_id.as_str()) {
                    return Err(invalid());
                }
                let preview = self.load_media_by_id(preview_id)?.ok_or_else(invalid)?;
                if preview.peer != peer
                    || preview.attachment_id != attachment.attachment_id
                    || preview.variant != "preview"
                    || preview.kind != "image"
                {
                    return Err(invalid());
                }
                inner.push(self.inner_attachment(&preview, attachment)?);
                media_ids.push(preview.media_id.clone().ok_or_else(internal_error)?);
            }
        }
        Ok((
            kind_code.unwrap_or(keel_core::envelope::INNER_IMAGE),
            inner,
            media_ids,
        ))
    }

    fn inner_attachment(
        &self,
        stored: &StoredMedia,
        request: &MessageAttachment,
    ) -> Result<InnerAttachment, CommandError> {
        let key = self.lsk_open(&stored.key_nonce, &stored.key_sealed)?;
        let content_key: [u8; 32] = key.as_slice().try_into().map_err(|_| internal_error())?;
        let variant = match stored.variant.as_str() {
            "media" => 0,
            "preview" => 1,
            _ => return Err(internal_error()),
        };
        let sha = stored
            .plaintext_sha256
            .as_deref()
            .and_then(hex_decode)
            .and_then(|bytes| bytes.try_into().ok());
        Ok(InnerAttachment {
            attachment_id: stored.attachment_id.clone(),
            variant,
            media_id: stored.media_id.clone().ok_or_else(internal_error)?,
            content_key,
            header: stored.header.clone(),
            ciphertext_size: stored.ciphertext_size,
            plaintext_sha256: sha,
            mime: stored.mime.clone(),
            width: if variant == 0 {
                request.width
            } else {
                stored.width
            },
            height: if variant == 0 {
                request.height
            } else {
                stored.height
            },
            duration_ms: if variant == 0 {
                request
                    .duration_ms
                    .and_then(|value| u32::try_from(value).ok())
            } else {
                stored.duration_ms
            },
            filename: if variant == 0 {
                request
                    .filename
                    .as_deref()
                    .and_then(keel_core::envelope::normalize_attachment_filename)
            } else {
                None
            },
            chunk_bytes: stored.chunk_bytes,
            chunks: stored.chunks,
        })
    }

    pub async fn media_download(
        &self,
        request: MediaDownloadRequest,
    ) -> Result<MediaDownloadResponse, CommandError> {
        let flag = self.begin_task(&request.task_id)?;
        let result = self.media_download_inner(&request, &flag).await;
        let cancelled = Self::task_cancelled(&flag);
        self.end_task(&request.task_id);
        match result {
            Ok(response) if cancelled => {
                release_temp_handle(&response);
                self.emit_download(&request, MediaTaskPhase::Cancelled, None, 0, None, None);
                Err(cancelled_error())
            }
            Ok(response) => {
                release_temp_handle(&response);
                let size = response.ciphertext_size;
                self.emit_download(
                    &request,
                    MediaTaskPhase::Completed,
                    None,
                    size,
                    Some(size),
                    None,
                );
                Ok(response)
            }
            Err(error) => {
                if cancelled {
                    self.emit_download(&request, MediaTaskPhase::Cancelled, None, 0, None, None);
                } else {
                    self.emit_download(
                        &request,
                        MediaTaskPhase::Failed,
                        None,
                        0,
                        None,
                        Some(error.clone()),
                    );
                }
                Err(error)
            }
        }
    }

    async fn media_download_inner(
        &self,
        request: &MediaDownloadRequest,
        flag: &Arc<AtomicBool>,
    ) -> Result<MediaDownloadResponse, CommandError> {
        let total_started = std::time::Instant::now();
        validate_object_id(&request.media_id)?;
        self.emit_download(request, MediaTaskPhase::Running, None, 0, None, None);
        let stored = self
            .load_media_by_id(&request.media_id)?
            .ok_or_else(|| CommandError::new(ErrorCode::NotFound))?;
        let key = self.lsk_open(&stored.key_nonce, &stored.key_sealed)?;
        let key: [u8; 32] = key.as_slice().try_into().map_err(|_| internal_error())?;
        let expected_sha = stored
            .plaintext_sha256
            .as_deref()
            .and_then(hex_decode)
            .and_then(|bytes| bytes.try_into().ok());

        let local = match stored.ciphertext_path.clone() {
            Some(relative) => {
                // Up to 10 MiB of file IO: never on the async worker.
                let files = self.media_files.clone();
                tokio::task::spawn_blocking(move || files.load_if_present(&relative))
                    .await
                    .map_err(|_| internal_error())??
            }
            None => None,
        };
        let (ciphertext, fetched) = if let Some(ciphertext) = local {
            // Persisted copy: materialize locally. Offline history must not
            // depend on the network or on the server object still existing.
            (ciphertext, false)
        } else if stored.acked_at.is_some() {
            // Acknowledged and no local copy: the server object is gone.
            return Err(CommandError::new(ErrorCode::MediaExpired));
        } else {
            self.require_network()?;
            self.emit_download(
                request,
                MediaTaskPhase::Running,
                Some(MediaTaskStage::Downloading),
                0,
                None,
                None,
            );
            let http_started = std::time::Instant::now();
            let sign_bytes = self
                .authorized_json(
                    HttpMethod::Post,
                    &format!("/v1/media/{}/sign", request.media_id),
                    None,
                )
                .await?;
            let url: DownloadUrl = http::decode_json(&sign_bytes).map_err(CommandError::from)?;
            let secure = url.url.starts_with("https://")
                || (cfg!(debug_assertions) && url.url.starts_with("http://127.0.0.1"));
            if !secure {
                return Err(internal_error());
            }
            let ciphertext = http::request_raw(
                self.transport().as_ref(),
                HttpMethod::Get,
                url.url,
                None,
                None,
                Vec::new(),
                None,
                RequestClass::Download,
            )
            .await
            .map_err(CommandError::from)?;
            profile_stage(
                "download",
                "http",
                http_started.elapsed().as_secs_f64() * 1000.0,
                Some(stored.ciphertext_size),
            );
            self.require_network()?;
            if Self::task_cancelled(flag) {
                return Err(cancelled_error());
            }
            // GET provides no hash for the body; the length from the inner
            // payload plus the AEAD tag are the integrity checks.
            if ciphertext.len() as u64 != stored.ciphertext_size {
                return Err(internal_error());
            }
            (ciphertext, true)
        };
        if Self::task_cancelled(flag) {
            return Err(cancelled_error());
        }

        self.emit_download(
            request,
            MediaTaskPhase::Running,
            Some(MediaTaskStage::Decrypting),
            0,
            None,
            None,
        );
        // Chunked AEAD decryption is CPU work: keep it off the async workers.
        let header = stored.header.clone();
        let expected_size = Some(stored.ciphertext_size);
        let task_flag = Arc::clone(flag);
        let decrypt_started = std::time::Instant::now();
        let (plaintext, ciphertext) = tokio::task::spawn_blocking(move || {
            if task_flag.load(Ordering::SeqCst) {
                return Err(cancelled_error());
            }
            let plaintext = media_stream::decrypt(
                &key,
                &header,
                &ciphertext,
                expected_size,
                expected_sha.as_ref(),
                |_, _| {},
            )
            .map_err(|error| match error {
                media_stream::MediaStreamError::ShaMismatch
                | media_stream::MediaStreamError::Crypto => CommandError::new(ErrorCode::Internal),
                _ => CommandError::new(ErrorCode::Internal),
            })?;
            Ok((plaintext, ciphertext))
        })
        .await
        .map_err(|_| internal_error())??;
        profile_stage(
            "download",
            "decrypt",
            decrypt_started.elapsed().as_secs_f64() * 1000.0,
            Some(plaintext.len() as u64),
        );
        if Self::task_cancelled(flag) {
            return Err(cancelled_error());
        }
        // Persist only after length and AEAD checks accepted the bytes; a bad
        // or truncated body never lands in the library. The shell acks only a
        // successful download, so the object survives a persistence failure.
        let ciphertext_sha256 = if fetched {
            let sha = hex_lower(&media_stream::ciphertext_sha256(&ciphertext));
            let persist_started = std::time::Instant::now();
            let persist_size = ciphertext.len() as u64;
            // The file write and the metadata update are both blocking.
            let db = Arc::clone(&self.db);
            let files = self.media_files.clone();
            let gate = Arc::clone(self.gate());
            let epoch = self.storage_epoch();
            let media_ops = Arc::clone(&self.media_ops);
            let media_id = request.media_id.clone();
            let persist_sha = sha.clone();
            let now_ms = self.clock.now_ms();
            tokio::task::spawn_blocking(move || {
                Self::persist_downloaded_ciphertext_blocking(
                    &db,
                    &files,
                    &gate,
                    epoch,
                    &media_ops,
                    &media_id,
                    &ciphertext,
                    &persist_sha,
                    now_ms,
                )
            })
            .await
            .map_err(|_| internal_error())??;
            profile_stage(
                "download",
                "db_persist",
                persist_started.elapsed().as_secs_f64() * 1000.0,
                Some(persist_size),
            );
            sha
        } else {
            stored.ciphertext_sha256.clone().unwrap_or_default()
        };

        let kind = parse_kind(&stored.kind).ok_or_else(internal_error)?;
        self.emit_download(
            request,
            MediaTaskPhase::Running,
            Some(MediaTaskStage::Writing),
            0,
            None,
            None,
        );
        let write_started = std::time::Instant::now();
        let handle = self.materialize_temp_media(&stored, &plaintext)?;
        profile_stage(
            "download",
            "fs_write",
            write_started.elapsed().as_secs_f64() * 1000.0,
            Some(plaintext.len() as u64),
        );
        let plaintext_size = plaintext.len() as u64;
        profile_stage(
            "download",
            "total",
            total_started.elapsed().as_secs_f64() * 1000.0,
            Some(stored.ciphertext_size),
        );
        Ok(MediaDownloadResponse {
            task_id: request.task_id.clone(),
            media_id: request.media_id.clone(),
            meta: MediaMeta {
                kind,
                mime: stored.mime.clone(),
                plaintext_size,
                duration_ms: stored.duration_ms.map(u64::from),
                width: stored.width,
                height: stored.height,
            },
            payload: MediaPayload::Handle { handle },
            ciphertext_size: stored.ciphertext_size,
            ciphertext_sha256,
            plaintext_sha256: stored.plaintext_sha256.clone(),
            expires_at: stored.expires_at.unwrap_or(0),
        })
    }

    /// Stores the fetched ciphertext so history survives lock, restart, and
    /// the server dropping the acked object. The file lands first; the row is
    /// updated only after, and a failed update removes the file again.
    #[allow(clippy::too_many_arguments)]
    fn persist_downloaded_ciphertext_blocking(
        db: &MessageDb,
        files: &MediaFiles,
        gate: &StorageGate,
        epoch: u64,
        media_ops: &std::sync::Mutex<MediaOps>,
        media_id: &str,
        ciphertext: &[u8],
        sha: &str,
        now_ms: u64,
    ) -> Result<(), CommandError> {
        let guard = gate.read().map_err(|error| {
            guarded_command_error(
                "persist_downloaded_ciphertext_blocking",
                GuardedError::Gate(error),
            )
        })?;
        guard.check_epoch(epoch).map_err(|error| {
            guarded_command_error(
                "persist_downloaded_ciphertext_blocking",
                GuardedError::Gate(error),
            )
        })?;
        let media_guard = lock_media_ops(media_ops);
        let alive = db
            .with_connection_guarded(gate, epoch, |connection, _guard| {
                let count: i64 = connection.query_row(
                    "SELECT count(*) FROM media_objects mo JOIN messages m \
                     ON m.id = mo.message_id WHERE mo.media_id = ?1 AND mo.direction = ?2 \
                     AND m.deleted_at IS NULL AND (m.expire_at IS NULL OR m.expire_at > ?3)",
                    rusqlite::params![
                        media_id,
                        rows::DIRECTION_IN,
                        i64::try_from(now_ms).unwrap_or(i64::MAX)
                    ],
                    |row| row.get(0),
                )?;
                Ok(count > 0)
            })
            .map_err(|error| guarded_db_error("persist_downloaded_ciphertext_blocking", error))?;
        if !alive {
            return Err(CommandError::new(ErrorCode::NotFound));
        }
        let relative = recv_rel(media_id);
        guard.check_epoch(epoch).map_err(|error| {
            guarded_command_error(
                "persist_downloaded_ciphertext_blocking",
                GuardedError::Gate(error),
            )
        })?;
        files.store(&relative, ciphertext)?;
        let outcome = db
            .with_connection_guarded(gate, epoch, |connection, _guard| {
                Ok(connection.execute(
                    "UPDATE media_objects SET ciphertext_path = ?2, ciphertext_sha256 = ?3 \
                     WHERE media_id = ?1 AND direction = ?4 \
                     AND (ciphertext_path IS NULL OR ciphertext_path = ?2)",
                    rusqlite::params![media_id, &relative, sha, rows::DIRECTION_IN],
                )?)
            })
            .map_err(|error| guarded_db_error("persist_downloaded_ciphertext_blocking", error));
        match outcome {
            Ok(1) => {
                drop(media_guard);
                drop(guard);
                Ok(())
            }
            Ok(_) => {
                let _ = files.remove(&relative);
                Err(internal_error())
            }
            Err(error) => {
                // The row never referenced the file; we still hold the media
                // lock, so no concurrent writer can have adopted it.
                files.remove(&relative);
                Err(error)
            }
        }
    }

    /// Read-only liveness confirmation for the shells' downloaded-media adopt
    /// path. Lock order is gate.read -> media_ops -> DB, releasing media_ops
    /// before the outer read guard; no files, handles, events or writes.
    pub fn confirm_media_alive_for_shell(
        &self,
        media_id: &str,
        expected_epoch: u64,
    ) -> Result<(), CommandError> {
        if media_id.is_empty() {
            return Err(CommandError::new(ErrorCode::NotFound));
        }
        let gate = Arc::clone(self.gate());
        let guard = gate.read().map_err(|error| {
            guarded_command_error("confirm_media_alive_for_shell", GuardedError::Gate(error))
        })?;
        guard.check_epoch(expected_epoch).map_err(|error| {
            guarded_command_error("confirm_media_alive_for_shell", GuardedError::Gate(error))
        })?;
        let media_guard = lock_media_ops(&self.media_ops);
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let alive = self
            .db
            .with_connection_guarded(&gate, expected_epoch, |connection, _guard| {
                Ok(media_object_alive(connection, media_id, now)?)
            })
            .map_err(|error| guarded_db_error("confirm_media_alive_for_shell", error))?;
        drop(media_guard);
        drop(guard);
        if alive {
            Ok(())
        } else {
            Err(CommandError::new(ErrorCode::NotFound))
        }
    }

    /// Confirms the message is alive and materializes the decrypted view under
    /// the fixed lock order gate.read -> media_ops -> DB, releasing media_ops
    /// before the outer read guard.
    fn materialize_temp_media(
        &self,
        stored: &StoredMedia,
        plaintext: &[u8],
    ) -> Result<String, CommandError> {
        let gate = Arc::clone(self.gate());
        let epoch = self.storage_epoch();
        let guard = gate.read().map_err(|error| {
            guarded_command_error("materialize_temp_media", GuardedError::Gate(error))
        })?;
        guard.check_epoch(epoch).map_err(|error| {
            guarded_command_error("materialize_temp_media", GuardedError::Gate(error))
        })?;
        let media_guard = lock_media_ops(&self.media_ops);
        #[cfg(test)]
        run_materialize_test_hook();
        let media_id = stored.media_id.as_deref().ok_or_else(internal_error)?;
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let alive = self
            .db
            .with_connection_guarded(&gate, epoch, |connection, _guard| {
                Ok(media_object_alive(connection, media_id, now)?)
            })
            .map_err(|error| guarded_db_error("materialize_temp_media", error))?;
        if !alive {
            return Err(CommandError::new(ErrorCode::NotFound));
        }
        guard.check_epoch(epoch).map_err(|error| {
            guarded_command_error("materialize_temp_media", GuardedError::Gate(error))
        })?;
        let path = self.write_temp_media(stored, plaintext)?;
        if let Err(error) = guard.check_epoch(epoch) {
            if let Some(previous) = self
                .media_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(media_id)
            {
                let _ = fs::remove_file(previous);
            }
            let _ = fs::remove_file(&path);
            return Err(guarded_command_error(
                "materialize_temp_media",
                GuardedError::Gate(error),
            ));
        }
        drop(media_guard);
        drop(guard);
        Ok(path)
    }

    fn write_temp_media(
        &self,
        stored: &StoredMedia,
        plaintext: &[u8],
    ) -> Result<String, CommandError> {
        let mut name = [0u8; 16];
        getrandom::fill(&mut name).map_err(|_| internal_error())?;
        let file_name = format!(
            "{}.{}",
            http::base64url_encode(&name),
            extension_for(&stored.mime)
        );
        let path = self.media_temp_dir.join(file_name);
        fs::write(&path, plaintext).map_err(|_| internal_error())?;
        set_private_file(&path);
        // The file becomes visible one instruction before it is registered.
        // A concurrent cache clear landing inside that window can delete it;
        // the viewer simply re-downloads, so the race is acceptable and no
        // lock is taken across the write.
        crate::cache::mark_temp_active(&path);
        if let Some(media_id) = &stored.media_id
            && let Some(previous) = self
                .media_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(media_id.clone(), path.clone())
        {
            let _ = fs::remove_file(previous);
        }
        path.to_str().map(str::to_owned).ok_or_else(|| {
            crate::cache::mark_temp_idle(&path);
            internal_error()
        })
    }

    pub async fn media_ack(
        &self,
        request: MediaAckRequest,
    ) -> Result<MediaAckResponse, CommandError> {
        validate_object_id(&request.media_id)?;
        let media_id = request.media_id;
        let stored = self.load_media_by_id(&media_id)?;
        let Some(stored) = stored else {
            return Ok(MediaAckResponse {
                media_id,
                acked_at: None,
                already_acked: true,
            });
        };
        if stored.direction != rows::DIRECTION_IN {
            return Err(invalid());
        }
        if let Some(acked_at) = stored.acked_at {
            return Ok(MediaAckResponse {
                media_id,
                acked_at: Some(acked_at),
                already_acked: true,
            });
        }
        // An expired-but-uncleaned or tombstoned row is already gone for
        // ack purposes: report it locally without the network or any write so
        // cleanup ordering (before/after this check) cannot resurrect it.
        let now_i = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let alive = self
            .db
            .with_connection(|connection| Ok(media_object_alive(connection, &media_id, now_i)?))
            .map_err(CommandError::from)?;
        if !alive {
            return Ok(MediaAckResponse {
                media_id,
                acked_at: None,
                already_acked: true,
            });
        }
        let persisted = stored
            .ciphertext_path
            .as_deref()
            .is_some_and(|relative| self.media_files.exists(relative));
        if !persisted {
            // Ack means "the receiver persisted it". Without a local copy the
            // server would delete the only remaining one.
            return Err(invalid());
        }
        self.require_network()?;
        let body = serde_json::json!({ "ids": [media_id] });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/media/ack", Some(&body))
            .await?;
        let _accepted: AckAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let gate = Arc::clone(self.gate());
        let guard = gate
            .read()
            .map_err(|error| guarded_command_error("media_ack", GuardedError::Gate(error)))?;
        guard
            .check_epoch(epoch)
            .map_err(|error| guarded_command_error("media_ack", GuardedError::Gate(error)))?;
        let media_guard = lock_media_ops(&self.media_ops);
        let changed = self
            .db
            .with_connection_guarded(&gate, epoch, |connection, _guard| {
                Ok(connection.execute(
                    "UPDATE media_objects SET acked_at = ?2 \
                     WHERE media_id = ?1 AND acked_at IS NULL",
                    rusqlite::params![&media_id, i64::try_from(now).unwrap_or(i64::MAX)],
                )?)
            })
            .map_err(|error| guarded_db_error("media_ack", error))?;
        if changed != 1 {
            // The row vanished (expiry cleanup or logout) or another ack won;
            // a late ack is already_acked and never recreates local state.
            return Ok(MediaAckResponse {
                media_id,
                acked_at: None,
                already_acked: true,
            });
        }
        // Drop only the decrypted view cache; the persisted ciphertext stays.
        if let Some(path) = self
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&media_id)
        {
            let _ = fs::remove_file(path);
        }
        drop(media_guard);
        drop(guard);
        Ok(MediaAckResponse {
            media_id,
            acked_at: Some(now),
            already_acked: false,
        })
    }
}

#[cfg(test)]
thread_local! {
    static MATERIALIZE_TEST_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn run_materialize_test_hook() {
    let hook = MATERIALIZE_TEST_HOOK.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
pub(crate) fn arm_materialize_test_hook(hook: impl FnOnce() + 'static) {
    MATERIALIZE_TEST_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
}

#[cfg(test)]
impl MessagingService {
    pub(crate) fn materialize_temp_media_for_test(
        &self,
        stored: &StoredMedia,
        plaintext: &[u8],
    ) -> Result<String, CommandError> {
        self.materialize_temp_media(stored, plaintext)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("keel-media-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }

        fn db_path(&self) -> PathBuf {
            self.0.join("messages.db")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// The `fs.guard` line names only the site and the kind (a path, an
    /// address or content must never reach it), and a lock-order refusal still
    /// fails closed while an I/O failure keeps its own shape.
    #[cfg(debug_assertions)]
    #[test]
    fn a_nested_lease_maps_to_internal_and_names_its_site() {
        assert_eq!(
            fs_guard_line("store_pending_media_blocking", "nested_lease"),
            r#"{"m":"fs.guard","site":"store_pending_media_blocking","kind":"nested_lease"}"#
        );

        let refused = guarded_command_error(
            "store_pending_media_blocking",
            GuardedError::Gate(GateError::NestedLock),
        );
        assert_eq!(refused, CommandError::new(ErrorCode::Internal));

        let io = CommandError::new(ErrorCode::NotFound);
        assert_eq!(
            guarded_command_error("media_download_inner", GuardedError::Inner(io.clone())),
            io
        );
    }

    /// A storage epoch that moved under a media write answers like a locked
    /// vault, so the sender holds the item instead of failing it; the latch
    /// stays a fail-closed `INTERNAL`.
    #[test]
    fn an_epoch_refusal_answers_vault_locked() {
        let stale = guarded_command_error(
            "media_download_inner",
            GuardedError::Gate(GateError::EpochChanged {
                expected: 1,
                actual: 2,
            }),
        );
        assert_eq!(stale, CommandError::new(ErrorCode::VaultLocked));
        let latched = guarded_command_error(
            "media_download_inner",
            GuardedError::Gate(GateError::EraseLatched),
        );
        assert_eq!(latched, CommandError::new(ErrorCode::Internal));
        // A lock-order bug is not a vault state either; release builds must
        // see this classification too, so it lives here, not only in the
        // debug-only site-line test.
        let nested = guarded_command_error(
            "media_download_inner",
            GuardedError::Gate(GateError::NestedLock),
        );
        assert_eq!(nested, CommandError::new(ErrorCode::Internal));
    }

    /// `EraseLatched` is the one refusal that deletes: the deletion segment
    /// owns the tree and is about to remove it anyway.
    #[test]
    fn a_latched_settle_deletes_the_stored_object() {
        let dir = TestDir::new("settle-latched");
        let db = MessageDb::open(dir.db_path()).expect("open");
        let files = MediaFiles::new(db.path());
        files.ensure().expect("ensure");
        let gate = Arc::new(StorageGate::new(dir.0.clone()));
        let relative = recv_rel("media-latched");
        files.store(&relative, &[1, 2, 3]).expect("store");

        gate.set_erase_latched();
        settle_stored_object(&gate, gate.epoch(), &db, &files, &relative);

        assert!(
            !files.exists(&relative),
            "the deletion segment owns the tree"
        );
    }

    /// A nested lease is a call-site bug, not a storage condition: the file is
    /// kept for the orphan sweep.
    #[test]
    fn a_nested_settle_keeps_the_stored_object_for_the_sweep() {
        let dir = TestDir::new("settle-nested");
        let db = MessageDb::open(dir.db_path()).expect("open");
        let files = MediaFiles::new(db.path());
        files.ensure().expect("ensure");
        let gate = Arc::new(StorageGate::new(dir.0.clone()));
        let relative = sent_rel("upload-nested");
        files.store(&relative, &[9]).expect("store");

        let lease = gate.maintenance_lease().expect("lease");
        settle_stored_object(&gate, gate.epoch(), &db, &files, &relative);
        drop(lease);

        assert!(
            files.exists(&relative),
            "a call-site bug must not delete the object"
        );
    }

    #[cfg(debug_assertions)]
    #[test]
    fn kernel_log_sink_receives_exact_redacted_line_and_replaces_cleanly() {
        // The sink is process-wide. Serialize sink tests; unrelated parallel
        // tests may log during this short window, their lines are ignored by
        // the filter below and the previous sink is restored on drop.
        let _serial = crate::messaging::LOG_SINK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        struct Restore(Option<keel_core::log::LogSink>);
        impl Drop for Restore {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(sink) => {
                        keel_core::log::set_sink(sink);
                    }
                    None => {
                        keel_core::log::clear_sink();
                    }
                }
            }
        }

        let first_lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured = Arc::clone(&first_lines);
        let previous = keel_core::log::set_sink(Arc::new(move |line: &str| {
            if line.contains("\"site\":\"log_sink_probe\"") {
                captured
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(line.to_owned());
            }
        }));
        let _restore = Restore(previous);
        let _ = guarded_command_error("log_sink_probe", GuardedError::Gate(GateError::NestedLock));
        {
            let lines = first_lines
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(
                lines.as_slice(),
                [r#"{"m":"fs.guard","site":"log_sink_probe","kind":"nested_lease"}"#],
                "sink sees the exact already-redacted line without added fields"
            );
        }

        let second_lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_second = Arc::clone(&second_lines);
        let replaced = keel_core::log::set_sink(Arc::new(move |line: &str| {
            if line.contains("\"site\":\"log_sink_probe_2\"") {
                captured_second
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(line.to_owned());
            }
        }));
        assert!(replaced.is_some(), "set_sink returns the previous sink");
        let _ = guarded_command_error(
            "log_sink_probe_2",
            GuardedError::Gate(GateError::EraseLatched),
        );
        let second = second_lines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(
            second.as_slice(),
            [r#"{"m":"fs.guard","site":"log_sink_probe_2","kind":"erase_latched"}"#]
        );
    }

    #[test]
    fn upload_retry_guard_reflects_cancel_network_and_background_gates() {
        let cancel = Arc::new(AtomicBool::new(false));
        let network = Arc::new(NetworkGate::new());
        network.enable();
        let background = Arc::new(ExpiryCancel::new());
        let guard = upload_retry_guard(
            Arc::clone(&cancel),
            Arc::clone(&network),
            Arc::clone(&background),
        );
        assert!(!guard.is_aborted());

        cancel.store(true, Ordering::SeqCst);
        assert!(guard.is_aborted());
        cancel.store(false, Ordering::SeqCst);
        assert!(!guard.is_aborted());

        network.disable();
        assert!(guard.is_aborted());
        network.enable();
        assert!(!guard.is_aborted());

        background.set_paused(true);
        assert!(guard.is_aborted());
        background.set_paused(false);
        assert!(!guard.is_aborted());
    }
}
