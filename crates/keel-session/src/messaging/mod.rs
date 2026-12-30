//! Messaging layer shared by every shell.
//!
//! [`MessagingService`] owns the local database, token store, HTTP and WS
//! transports, login state, and the event sink, and listens to the kernel's
//! lock hook. Transport types live behind traits so tests never touch the
//! network.
//!
//! Command surface (contract §6, 18 messaging commands): `network_enable`
//! stays on [`crate::VaultSession`]; the other 17 are methods here:
//! `session_status`/`session_login`/`session_logout`, `directory_lookup`,
//! `message_send`/`message_retry`/`message_ack`/`message_list`,
//! `conversation_list`/`conversation_mark_read`, `sync_pull`,
//! `request_list`/`request_accept`/`request_reject`, and
//! `block_add`/`block_remove`/`block_list`.
//!
//! Events: the WS supervisor and the session layer emit the five
//! `MessagingEvent` variants through the registered sink; payloads carry ids,
//! states, and counts only, never addresses, tokens, or plaintext.
//!
//! Lock order: the kernel may fire the hook (which takes the database and
//! session mutexes) while it holds the vault lock, so command code must never
//! take the vault lock while holding either one.

pub mod blocks;
pub mod clock;
pub mod conversations;
pub mod db;
pub mod directory;
pub mod error;
pub mod events;
pub mod http;
pub mod media;
pub mod media_files;
pub mod membership;
pub mod messages;
pub mod probe;
pub mod profile;
pub mod relations;
pub mod report;
pub mod requests;
pub mod rows;
pub mod session;
pub mod sync;
pub mod tokens;
pub mod transport;
pub mod ws;

#[cfg(test)]
mod stage_tests;

pub use ws::frame::{FrameError, http_base_url, validate_base_url};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{MessagesExpiredPayload, WsConnectionState, WsStatusPayload};

use crate::storage::GuardedError;
use crate::{LockSignal, NetworkGate, SettingsStore, StorageGate, VaultSession};
use clock::Clock;
use db::{DbError, MessageDb, commit_guarded};
use events::{MessagingEvent, MessagingEventSink};
use session::SessionState;
use tokens::RefreshTokenStore;
use transport::HttpTransport;
use ws::conn::{TungsteniteConnector, WsConnector};

pub(crate) fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub(crate) fn vault_locked_error() -> CommandError {
    CommandError::new(ErrorCode::VaultLocked)
}

pub(crate) fn auth_failed() -> CommandError {
    CommandError::new(ErrorCode::AuthFailed)
}

/// Shared media-ops mutex: serializes temp-file materialization against expiry
/// cleanup and `media_ack`. Lock order is always StorageGate (read guard or
/// write lease) -> `media_ops` -> database connection mutex.
pub(crate) struct MediaOps;

pub(crate) fn lock_media_ops(ops: &Mutex<MediaOps>) -> MutexGuard<'_, MediaOps> {
    ops.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Cancellation token for the periodic expiry worker, paired with a condition
/// variable so teardown and the lock hook wake it immediately. The shell can
/// also pause the worker while the app is backgrounded so it never touches
/// `NSFileProtectionComplete` files that the OS locks as soon as the device
/// locks (SQLite WAL page-in then raises SIGBUS).
pub(crate) struct ExpiryCancel {
    cancelled: AtomicBool,
    paused: AtomicBool,
    wait_lock: Mutex<()>,
    wake: Condvar,
}

impl ExpiryCancel {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            wait_lock: Mutex::new(()),
            wake: Condvar::new(),
        }
    }

    pub(crate) fn cancel(&self) {
        let _guard = self
            .wait_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.cancelled.store(true, Ordering::SeqCst);
        self.wake.notify_all();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) fn set_paused(&self, paused: bool) {
        let _guard = self
            .wait_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.paused.store(paused, Ordering::SeqCst);
        self.wake.notify_all();
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    /// Waits while paused; returns true when cancelled or the duration elapsed.
    fn wait_while_paused(&self, duration: std::time::Duration) -> bool {
        if self.is_cancelled() {
            return true;
        }
        let mut guard = self
            .wait_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = std::time::Instant::now() + duration;
        loop {
            if self.is_cancelled() {
                return true;
            }
            if !self.is_paused() {
                return false;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = self
                .wake
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next;
        }
    }

    fn wait_timeout(&self, duration: std::time::Duration) -> bool {
        if self.is_cancelled() {
            return true;
        }
        let mut guard = self
            .wait_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = std::time::Instant::now() + duration;
        loop {
            if self.is_cancelled() {
                return true;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = self
                .wake
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next;
        }
    }
}

const EXPIRY_BATCH_ROWS: i64 = 200;
const EXPIRY_EVENT_MEDIA_CAP: usize = 600;
const EXPIRY_PASS_MAX_BATCHES: usize = 10;
const EXPIRY_TICK: std::time::Duration = std::time::Duration::from_secs(30);

fn checkpoint_wal_guarded(db: &MessageDb, gate: &Arc<StorageGate>, epoch: u64) {
    if db.is_paused() {
        return;
    }
    let _ = db.with_connection_guarded(gate, epoch, |connection, _guard| {
        let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        Ok(())
    });
}

pub(crate) fn log_cleanup_failure(stage: &'static str, count: usize) {
    #[cfg(debug_assertions)]
    keel_core::log::write(format_args!(
        "{{\"m\":\"cleanup\",\"stage\":\"{stage}\",\"count\":{count}}}"
    ));
    #[cfg(not(debug_assertions))]
    let _ = (stage, count);
}

/// Removes detached kernel temp views and returns the failure count. Callers
/// log failures only after releasing any storage gate/media locks. Leftovers
/// stay unreferenced in the kernel temp dir and are cleared by the next lock
/// hook or startup `prepare_temp_dir`.
pub(crate) fn remove_temp_paths(paths: &[PathBuf]) -> usize {
    let mut failed = 0usize;
    for path in paths {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => failed += 1,
        }
    }
    failed
}

pub(crate) fn log_temp_delete_failures(failed: usize) {
    if failed > 0 {
        log_cleanup_failure("temp_delete_failed", failed);
    }
}

#[cfg(test)]
thread_local! {
    static FORCE_BOUNDARY_POST_VERIFY_EPOCH_FAIL: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    static CLEANUP_TEST_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    static NEXT_LOGIN_AFTER_SNAPSHOT_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    static BACKPARSE_DECRYPT_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) static LOG_SINK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
fn run_cleanup_test_hook() {
    let hook = CLEANUP_TEST_HOOK.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
pub(crate) fn arm_cleanup_test_hook(hook: impl FnOnce() + 'static) {
    CLEANUP_TEST_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
}

/// One-shot thread-local hook run in `open_ready(NewLogin)` after the outer
/// storage lease is released (and the B1 batch finished) but before the
/// cold-start NextLogin cleanup takes its first batch lease. Tests use it to
/// inject a `vault.lock()` race; release builds exclude it entirely.
#[cfg(test)]
fn run_next_login_after_snapshot_hook() {
    let hook = NEXT_LOGIN_AFTER_SNAPSHOT_HOOK.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
pub(crate) fn arm_next_login_after_snapshot_hook(hook: impl FnOnce() + 'static) {
    NEXT_LOGIN_AFTER_SNAPSHOT_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
}

#[cfg(test)]
fn note_backparse_decrypt() {
    BACKPARSE_DECRYPT_COUNT.with(|count| count.set(count.get() + 1));
}

#[cfg(test)]
pub(crate) fn reset_backparse_decrypt_count() {
    BACKPARSE_DECRYPT_COUNT.with(|count| count.set(0));
}

#[cfg(test)]
pub(crate) fn backparse_decrypt_count() -> usize {
    BACKPARSE_DECRYPT_COUNT.with(std::cell::Cell::get)
}

#[derive(Default)]
struct CleanupBatch {
    message_ids: Vec<String>,
    media_ids: Vec<String>,
    media_paths: Vec<String>,
    temp_paths: Vec<PathBuf>,
}

impl CleanupBatch {
    fn is_empty(&self) -> bool {
        self.message_ids.is_empty()
    }

    fn push_unique(target: &mut Vec<String>, value: String) {
        if !target.iter().any(|existing| existing == &value) {
            target.push(value);
        }
    }
}

/// Tombstones up to `limit` expired live rows and deletes their media_objects
/// rows inside the caller's transaction. No file I/O happens here.
fn cleanup_expired_rows_in_tx(
    transaction: &rusqlite::Transaction<'_>,
    now_ms: u64,
    limit: i64,
) -> Result<CleanupBatch, DbError> {
    let now = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let mut batch = CleanupBatch::default();
    let ids: Vec<String> = {
        let mut statement = transaction
            .prepare(
                "SELECT id FROM messages WHERE deleted_at IS NULL \
                 AND expire_at IS NOT NULL AND expire_at <= ?1 \
                 ORDER BY expire_at ASC LIMIT ?2",
            )
            .map_err(DbError::Sqlite)?;
        let rows = statement
            .query_map(rusqlite::params![now, limit], |row| row.get(0))
            .map_err(DbError::Sqlite)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(DbError::Sqlite)?);
        }
        out
    };
    for id in ids {
        let changed = transaction
            .execute(
                "UPDATE messages SET deleted_at = ?1, envelope = NULL, local_blob = NULL, \
                 nonce = NULL, unread = 0, inbound_placeholder = NULL, failure_kind = NULL \
                 WHERE id = ?2 AND deleted_at IS NULL",
                rusqlite::params![now, &id],
            )
            .map_err(DbError::Sqlite)?;
        if changed == 0 {
            continue;
        }
        let media: Vec<(Option<String>, Option<String>)> = {
            let mut statement = transaction
                .prepare(
                    "SELECT media_id, ciphertext_path FROM media_objects WHERE message_id = ?1",
                )
                .map_err(DbError::Sqlite)?;
            let rows = statement
                .query_map([&id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(DbError::Sqlite)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(DbError::Sqlite)?);
            }
            out
        };
        for (media_id, ciphertext_path) in media {
            if let Some(media_id) = media_id {
                CleanupBatch::push_unique(&mut batch.media_ids, media_id);
            }
            if let Some(path) = ciphertext_path {
                CleanupBatch::push_unique(&mut batch.media_paths, path);
            }
        }
        transaction
            .execute("DELETE FROM media_objects WHERE message_id = ?1", [&id])
            .map_err(DbError::Sqlite)?;
        CleanupBatch::push_unique(&mut batch.message_ids, id);
    }
    Ok(batch)
}

/// Tombstones up to `limit` surviving rows with `local_seq <= watermark` (all
/// peers, directions, kinds and statuses) and deletes their media_objects rows
/// inside the caller's transaction. The watermark is captured from
/// `MAX(local_seq)` on the first batch. No file I/O happens here.
fn cleanup_boundary_rows_in_tx(
    transaction: &rusqlite::Transaction<'_>,
    now_ms: u64,
    watermark: &mut Option<i64>,
    limit: i64,
) -> Result<CleanupBatch, DbError> {
    let now = i64::try_from(now_ms).unwrap_or(i64::MAX);
    // NextLogin clears manual unread marks while preserving pin, fold and
    // hidden/delete state; run it even when there are no message rows.
    transaction
        .execute("UPDATE conversation_prefs SET marked_unread = 0", [])
        .map_err(DbError::Sqlite)?;
    let watermark_value = match *watermark {
        Some(value) => value,
        None => {
            let value: i64 = transaction
                .query_row("SELECT COALESCE(MAX(local_seq), 0) FROM messages", [], |row| {
                    row.get(0)
                })
                .map_err(DbError::Sqlite)?;
            *watermark = Some(value);
            value
        }
    };
    let mut batch = CleanupBatch::default();
    let ids: Vec<String> = {
        let mut statement = transaction
            .prepare(
                "SELECT id FROM messages WHERE deleted_at IS NULL AND local_seq <= ?1 \
                 ORDER BY local_seq ASC LIMIT ?2",
            )
            .map_err(DbError::Sqlite)?;
        let rows = statement
            .query_map(rusqlite::params![watermark_value, limit], |row| row.get(0))
            .map_err(DbError::Sqlite)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(DbError::Sqlite)?);
        }
        out
    };
    for id in ids {
        let changed = transaction
            .execute(
                "UPDATE messages SET deleted_at = ?1, envelope = NULL, local_blob = NULL, \
                 nonce = NULL, unread = 0, inbound_placeholder = NULL, failure_kind = NULL \
                 WHERE id = ?2 AND deleted_at IS NULL",
                rusqlite::params![now, &id],
            )
            .map_err(DbError::Sqlite)?;
        if changed == 0 {
            continue;
        }
        let media: Vec<(Option<String>, Option<String>)> = {
            let mut statement = transaction
                .prepare(
                    "SELECT media_id, ciphertext_path FROM media_objects WHERE message_id = ?1",
                )
                .map_err(DbError::Sqlite)?;
            let rows = statement
                .query_map([&id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(DbError::Sqlite)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(DbError::Sqlite)?);
            }
            out
        };
        for (media_id, ciphertext_path) in media {
            if let Some(media_id) = media_id {
                CleanupBatch::push_unique(&mut batch.media_ids, media_id);
            }
            if let Some(path) = ciphertext_path {
                CleanupBatch::push_unique(&mut batch.media_paths, path);
            }
        }
        transaction
            .execute("DELETE FROM media_objects WHERE message_id = ?1", [&id])
            .map_err(DbError::Sqlite)?;
        CleanupBatch::push_unique(&mut batch.message_ids, id);
    }
    Ok(batch)
}

fn emit_messages_expired_to(sink: &Arc<dyn MessagingEventSink>, batch: &CleanupBatch) {
    if batch.message_ids.is_empty() {
        return;
    }
    if batch.media_ids.len() <= EXPIRY_EVENT_MEDIA_CAP {
        sink.emit(MessagingEvent::MessagesExpired(MessagesExpiredPayload {
            message_ids: batch.message_ids.clone(),
            media_ids: batch.media_ids.clone(),
        }));
        return;
    }
    let chunks: Vec<&[String]> = batch.media_ids.chunks(EXPIRY_EVENT_MEDIA_CAP).collect();
    let count = chunks.len();
    let messages = &batch.message_ids;
    for (index, media_chunk) in chunks.into_iter().enumerate() {
        let start = index * messages.len() / count;
        let end = (index + 1) * messages.len() / count;
        let mut message_ids = messages[start..end].to_vec();
        if message_ids.is_empty() {
            message_ids.push(messages[0].clone());
        }
        sink.emit(MessagingEvent::MessagesExpired(MessagesExpiredPayload {
            message_ids,
            media_ids: media_chunk.to_vec(),
        }));
    }
}

fn emit_expired_batch_shared(
    events: &Arc<Mutex<Arc<dyn MessagingEventSink>>>,
    batch: &CleanupBatch,
) {
    if batch.is_empty() {
        return;
    }
    let sink = Arc::clone(
        &events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    );
    emit_messages_expired_to(&sink, batch);
}

impl MessagingService {
    fn emit_expired_batch(&self, batch: &CleanupBatch) {
        emit_expired_batch_shared(&self.events, batch);
    }

    /// Startup phase A: write lease + media_ops + plain `with_connection`
    /// transaction; removes handles in memory only. No gate.read/file I/O or
    /// WAL checkpoint may happen here. The caller must hold the storage write
    /// lease for the whole call; errors are returned to the caller, which
    /// fails closed instead of silently proceeding.
    fn run_startup_phase_a(&self) -> Result<Option<CleanupBatch>, DbError> {
        let media_guard = lock_media_ops(&self.media_ops);
        let now = self.clock.now_ms();
        // Documented exception: Phase A runs under the caller's storage write
        // lease (`open_ready`), so re-acquiring the fence read side here would
        // be `NestedLock`; this is the `*_locked` plain-connection transaction
        // path for the lease, with no fuse re-acquisition.
        let batch = self.db.with_connection(|connection| {
            let transaction = connection.transaction()?;
            let batch = cleanup_expired_rows_in_tx(&transaction, now, EXPIRY_BATCH_ROWS)?;
            transaction.commit()?;
            Ok(batch)
        })?;
        let mut batch = batch;
        if batch.is_empty() {
            drop(media_guard);
            return Ok(None);
        }
        {
            let mut handles = self
                .media_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for media_id in &batch.media_ids {
                if let Some(path) = handles.remove(media_id) {
                    batch.temp_paths.push(path);
                }
            }
        }
        drop(media_guard);
        Ok(Some(batch))
    }

    /// Startup phase B: after the write lease is released, re-enter through
    /// gate.read -> media_ops -> guarded verification -> file cleanup, then
    /// release media_ops before the read guard and emit lock-free.
    fn finish_startup_batch(&self, batch: CleanupBatch) {
        if batch.is_empty() {
            return;
        }
        let gate = Arc::clone(self.gate());
        let epoch = self.storage_epoch();
        let guard = match gate.read() {
            Ok(guard) => guard,
            Err(_) => {
                log_cleanup_failure("startup_b_gate_failed", 1);
                // Phase A already detached these plaintext views in memory;
                // never leave them behind on an early exit.
                log_temp_delete_failures(remove_temp_paths(&batch.temp_paths));
                return;
            }
        };
        if guard.check_epoch(epoch).is_err() {
            let temp_failed = remove_temp_paths(&batch.temp_paths);
            drop(guard);
            log_cleanup_failure("startup_b_epoch_failed", 1);
            log_temp_delete_failures(temp_failed);
            return;
        }
        let media_guard = lock_media_ops(&self.media_ops);
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let verified = self
            .db
            .with_connection_guarded(&gate, epoch, |connection, inner_guard| {
                let transaction = connection.transaction()?;
                for id in &batch.message_ids {
                    transaction.execute(
                        "UPDATE messages SET deleted_at = COALESCE(deleted_at, ?1), \
                         envelope = NULL, local_blob = NULL, nonce = NULL, unread = 0, \
                         inbound_placeholder = NULL, failure_kind = NULL \
                         WHERE id = ?2 AND deleted_at IS NOT NULL",
                        rusqlite::params![now, id],
                    )?;
                    transaction.execute("DELETE FROM media_objects WHERE message_id = ?1", [id])?;
                }
                commit_guarded(transaction, inner_guard, epoch)?;
                Ok(())
            });
        if verified.is_err() {
            // Phase A already detached these temp views from `media_handles`;
            // remove the plaintext even though the verification write failed.
            let temp_failed = remove_temp_paths(&batch.temp_paths);
            drop(media_guard);
            drop(guard);
            log_cleanup_failure("startup_b_verify_failed", 1);
            log_temp_delete_failures(temp_failed);
            return;
        }
        if guard.check_epoch(epoch).is_err() {
            // Epoch moved while the read guard was held: leave ciphertext
            // alone, but still drop the plaintext temp views phase A detached.
            let temp_failed = remove_temp_paths(&batch.temp_paths);
            drop(media_guard);
            drop(guard);
            log_temp_delete_failures(temp_failed);
            return;
        }
        let mut temp_paths = batch.temp_paths.clone();
        {
            let mut handles = self
                .media_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for media_id in &batch.media_ids {
                if let Some(path) = handles.remove(media_id) {
                    if !temp_paths.iter().any(|existing| existing == &path) {
                        temp_paths.push(path);
                    }
                }
            }
        }
        for relative in &batch.media_paths {
            self.media_files.remove(relative);
        }
        let temp_failed = remove_temp_paths(&temp_paths);
        drop(media_guard);
        drop(guard);
        log_temp_delete_failures(temp_failed);
        if self.gate.epoch() == epoch
            && !self.expiry_cancel.is_cancelled()
            && !self.expiry_cancel.is_paused()
            && !self.db.is_paused()
        {
            checkpoint_wal_guarded(&self.db, &self.gate, epoch);
            self.emit_expired_batch(&batch);
        }
    }
}

impl MessagingService {
    /// Detaches any temp views registered for `media_ids` from the in-memory
    /// handle map, appending their paths to `temp_paths` (deduplicated).
    fn drain_batch_handles(&self, media_ids: &[String], temp_paths: &mut Vec<PathBuf>) {
        let mut handles = self
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for media_id in media_ids {
            if let Some(path) = handles.remove(media_id)
                && !temp_paths.iter().any(|existing| existing == &path)
            {
                temp_paths.push(path);
            }
        }
    }

    /// Phase B for one committed NextLogin boundary batch. Runs under the gate
    /// read side + media_ops, mirrors B1 `finish_startup_batch`, re-checks
    /// residual handles, and returns whether the full cleanup path completed
    /// (so the caller may checkpoint). Never returns an error: every failure
    /// only does best-effort cleanup and logs a count.
    fn boundary_phase_b_cleanup(&self, batch: &CleanupBatch, epoch: u64) -> bool {
        let gate = Arc::clone(self.gate());
        let guard = match gate.read() {
            Ok(guard) => guard,
            Err(_) => {
                log_cleanup_failure("startup_b_gate_failed", 1);
                // Without a read guard there is no safe fence to re-check
                // handles under; mirror B1 and only drop the batch's own temp
                // views.
                log_temp_delete_failures(remove_temp_paths(&batch.temp_paths));
                return false;
            }
        };
        if guard.check_epoch(epoch).is_err() {
            // The read guard is held, so read → media_ops is the legal order
            // to re-check and drain any residual handles registered between
            // Phase A and Phase B.
            let media_guard = lock_media_ops(&self.media_ops);
            let mut temp_paths = batch.temp_paths.clone();
            self.drain_batch_handles(&batch.media_ids, &mut temp_paths);
            let temp_failed = remove_temp_paths(&temp_paths);
            drop(media_guard);
            drop(guard);
            log_cleanup_failure("startup_b_epoch_failed", 1);
            log_temp_delete_failures(temp_failed);
            return false;
        }
        let media_guard = lock_media_ops(&self.media_ops);
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let verified = self
            .db
            .with_connection_guarded(&gate, epoch, |connection, inner_guard| {
                let transaction = connection.transaction()?;
                for id in &batch.message_ids {
                    transaction.execute(
                        "UPDATE messages SET deleted_at = COALESCE(deleted_at, ?1), \
                         envelope = NULL, local_blob = NULL, nonce = NULL, unread = 0, \
                         inbound_placeholder = NULL, failure_kind = NULL \
                         WHERE id = ?2 AND deleted_at IS NOT NULL",
                        rusqlite::params![now, id],
                    )?;
                    transaction.execute("DELETE FROM media_objects WHERE message_id = ?1", [id])?;
                }
                commit_guarded(transaction, inner_guard, epoch)?;
                Ok(())
            });
        if verified.is_err() {
            let mut temp_paths = batch.temp_paths.clone();
            self.drain_batch_handles(&batch.media_ids, &mut temp_paths);
            let temp_failed = remove_temp_paths(&temp_paths);
            drop(media_guard);
            drop(guard);
            log_cleanup_failure("startup_b_verify_failed", 1);
            log_temp_delete_failures(temp_failed);
            return false;
        }
        let post_verify_epoch_ok = guard.check_epoch(epoch).is_ok() && {
            #[cfg(test)]
            {
                FORCE_BOUNDARY_POST_VERIFY_EPOCH_FAIL.with(|flag| !flag.replace(false))
            }
            #[cfg(not(test))]
            {
                true
            }
        };
        if !post_verify_epoch_ok {
            let mut temp_paths = batch.temp_paths.clone();
            self.drain_batch_handles(&batch.media_ids, &mut temp_paths);
            let temp_failed = remove_temp_paths(&temp_paths);
            drop(media_guard);
            drop(guard);
            log_cleanup_failure("startup_b_epoch_failed", 1);
            log_temp_delete_failures(temp_failed);
            return false;
        }
        let mut temp_paths = batch.temp_paths.clone();
        self.drain_batch_handles(&batch.media_ids, &mut temp_paths);
        for relative in &batch.media_paths {
            self.media_files.remove(relative);
        }
        let temp_failed = remove_temp_paths(&temp_paths);
        drop(media_guard);
        drop(guard);
        log_temp_delete_failures(temp_failed);
        true
    }

    /// Finishes one committed boundary batch: Phase B is best effort, then
    /// (after all locks are released) an eligible checkpoint and exactly one
    /// `messages-expired` logical event from the committed batch, even when
    /// Phase B failed, the epoch moved or the service was cancelled.
    fn finish_boundary_batch_with<F: FnOnce()>(&self, batch: CleanupBatch, after_cleanup: F) {
        if batch.is_empty() {
            return;
        }
        let epoch = self.storage_epoch();
        let checkpoint_eligible = self.boundary_phase_b_cleanup(&batch, epoch);
        after_cleanup();
        if checkpoint_eligible
            && self.gate.epoch() == epoch
            && !self.expiry_cancel.is_cancelled()
            && !self.expiry_cancel.is_paused()
            && !self.db.is_paused()
        {
            checkpoint_wal_guarded(&self.db, &self.gate, epoch);
        }
        self.emit_expired_batch(&batch);
    }

    fn finish_boundary_batch(&self, batch: CleanupBatch) {
        self.finish_boundary_batch_with(batch, || {});
    }

    fn abort_login_boundary_cleanup(&self, error: CommandError) -> CommandError {
        log_cleanup_failure("startup_a_failed", 1);
        self.db.close();
        error
    }

    fn handle_boundary_cleanup_abort(
        &self,
        fail_closed: bool,
        error: CommandError,
    ) -> CommandError {
        if fail_closed {
            self.abort_login_boundary_cleanup(error)
        } else {
            log_cleanup_failure("post_login_boundary_failed", 1);
            error
        }
    }

    /// Phase A for one NextLogin boundary batch: under the caller's storage
    /// write lease, tombstone up to 200 rows with `local_seq <= watermark`,
    /// commit, then detach the batch's in-memory temp handles while still
    /// holding `media_ops`. No file I/O or checkpoint happens here.
    fn run_boundary_phase_a(&self, watermark: &mut Option<i64>) -> Result<CleanupBatch, DbError> {
        let media_guard = lock_media_ops(&self.media_ops);
        let now = self.clock.now_ms();
        // Documented exception: Phase A runs under the caller's storage write
        // lease, so re-acquiring the fence read side here would be
        // `NestedLock`; this is the `*_locked` plain-connection transaction
        // path for the lease, with no fence re-acquisition.
        let result = self.db.with_connection(|connection| {
            let transaction = connection.transaction()?;
            let batch =
                cleanup_boundary_rows_in_tx(&transaction, now, watermark, EXPIRY_BATCH_ROWS)?;
            transaction.commit()?;
            Ok(batch)
        });
        match result {
            Ok(mut batch) => {
                if !batch.is_empty() {
                    let mut temp_paths = Vec::new();
                    self.drain_batch_handles(&batch.media_ids, &mut temp_paths);
                    batch.temp_paths = temp_paths;
                }
                drop(media_guard);
                Ok(batch)
            }
            Err(error) => {
                drop(media_guard);
                Err(error)
            }
        }
    }

    /// Shared NextLogin full local cleanup loop (setting 0). Every batch takes
    /// and releases its own lease around Phase A, then runs Phase B and emits
    /// the committed batch's event lock-free. `fail_closed` selects the
    /// pre-login error path (cold-start `open_ready` with a valid stored
    /// credential: closes the database and returns the error so the shell
    /// keeps the login boundary and retries); the deferred post-login path
    /// only logs and stops without touching the live login or database.
    /// Stops at the next epoch/cancel/session-epoch boundary without deleting
    /// further rows.
    fn run_boundary_cleanup(&self, fail_closed: bool) -> Result<(), CommandError> {
        let expected_epoch = self.storage_epoch();
        let expected_session_epoch = self.session_epoch();
        let mut watermark: Option<i64> = None;
        loop {
            if self.gate.epoch() != expected_epoch {
                return Err(self.handle_boundary_cleanup_abort(
                    fail_closed,
                    vault_locked_error(),
                ));
            }
            if self.expiry_cancel.is_cancelled() {
                return Err(self.handle_boundary_cleanup_abort(fail_closed, internal_error()));
            }
            if self.session_epoch() != expected_session_epoch {
                return Err(self.handle_boundary_cleanup_abort(fail_closed, auth_failed()));
            }
            let lease = match self.gate.maintenance_lease() {
                Ok(lease) => lease,
                Err(_) => {
                    return Err(self.handle_boundary_cleanup_abort(fail_closed, internal_error()));
                }
            };
            if lease.epoch() != expected_epoch {
                drop(lease);
                return Err(self.handle_boundary_cleanup_abort(
                    fail_closed,
                    vault_locked_error(),
                ));
            }
            if self.expiry_cancel.is_cancelled() {
                drop(lease);
                return Err(self.handle_boundary_cleanup_abort(fail_closed, internal_error()));
            }
            if self.session_epoch() != expected_session_epoch {
                drop(lease);
                return Err(self.handle_boundary_cleanup_abort(fail_closed, auth_failed()));
            }
            let batch_result = self.run_boundary_phase_a(&mut watermark);
            drop(lease);
            let batch = match batch_result {
                Ok(batch) => batch,
                Err(_) => {
                    return Err(self.handle_boundary_cleanup_abort(fail_closed, internal_error()));
                }
            };
            if batch.is_empty() {
                return Ok(());
            }
            let selected_full_batch =
                batch.message_ids.len() == usize::try_from(EXPIRY_BATCH_ROWS).unwrap_or(usize::MAX);

            self.finish_boundary_batch(batch);

            if self.gate.epoch() != expected_epoch {
                return Err(self.handle_boundary_cleanup_abort(
                    fail_closed,
                    vault_locked_error(),
                ));
            }
            if self.expiry_cancel.is_cancelled() {
                return Err(self.handle_boundary_cleanup_abort(fail_closed, internal_error()));
            }
            if self.session_epoch() != expected_session_epoch {
                return Err(self.handle_boundary_cleanup_abort(fail_closed, auth_failed()));
            }
            if !selected_full_batch {
                return Ok(());
            }
        }
    }

    /// Test-only fail-closed form of the NextLogin full cleanup loop; the
    /// production paths run it from `open_ready(NewLogin)` with a valid stored
    /// credential and from [`Self::run_post_login_boundary_cleanup`] after a
    /// verified login.
    #[cfg(test)]
    fn run_login_boundary_cleanup(&self) -> Result<(), CommandError> {
        self.run_boundary_cleanup(true)
    }

    /// Deferred NextLogin full local cleanup after a verified login stored its
    /// credentials. Best effort: failures only log and leave the live service
    /// and verified login intact; the next successful login retries. Stops
    /// without deleting further rows when the storage/session epoch moves or
    /// the lock hook cancels (4409, lock, logout).
    pub(crate) fn run_post_login_boundary_cleanup(&self) {
        if self.settings_store().settings_get().message_expiry_secs != Some(0) {
            return;
        }
        let _ = self.run_boundary_cleanup(false);
    }
}

enum CleanupStep {
    Committed(CleanupBatch),
    Empty,
    Retry,
    Stop,
}

struct ExpiryCleanupContext<'a> {
    db: &'a MessageDb,
    media_files: &'a media_files::MediaFiles,
    gate: &'a Arc<StorageGate>,
    epoch: u64,
    media_ops: &'a Arc<Mutex<MediaOps>>,
    media_handles: &'a Arc<Mutex<HashMap<String, PathBuf>>>,
    clock: &'a Arc<dyn Clock>,
    cancel: &'a Arc<ExpiryCancel>,
}

fn cleanup_batch_guarded(ctx: &ExpiryCleanupContext<'_>) -> CleanupStep {
    let ExpiryCleanupContext {
        db,
        media_files,
        gate,
        epoch,
        media_ops,
        media_handles,
        clock,
        cancel,
    } = ctx;
    let epoch = *epoch;
    if cancel.is_cancelled() {
        return CleanupStep::Stop;
    }
    if cancel.is_paused() || db.is_paused() {
        return CleanupStep::Empty;
    }
    let guard = match gate.read() {
        Ok(guard) => guard,
        Err(_) => return CleanupStep::Stop,
    };
    if guard.check_epoch(epoch).is_err() {
        return CleanupStep::Stop;
    }
    let media_guard = lock_media_ops(media_ops);
    #[cfg(test)]
    run_cleanup_test_hook();
    if cancel.is_cancelled() {
        return CleanupStep::Stop;
    }
    if cancel.is_paused() || db.is_paused() {
        return CleanupStep::Empty;
    }
    let now = clock.now_ms();
    let outcome = db.with_connection_guarded(gate, epoch, |connection, inner_guard| {
        let transaction = connection.transaction()?;
        let batch = cleanup_expired_rows_in_tx(&transaction, now, EXPIRY_BATCH_ROWS)?;
        commit_guarded(transaction, inner_guard, epoch)?;
        Ok(batch)
    });
    let mut batch = match outcome {
        Ok(batch) => batch,
        Err(GuardedError::Gate(_)) => return CleanupStep::Stop,
        Err(GuardedError::Inner(DbError::Closed)) => return CleanupStep::Stop,
        Err(GuardedError::Inner(DbError::EpochChanged { .. })) => return CleanupStep::Stop,
        Err(GuardedError::Inner(DbError::Paused)) => return CleanupStep::Empty,
        Err(GuardedError::Inner(_)) => return CleanupStep::Retry,
    };
    if batch.is_empty() {
        drop(media_guard);
        drop(guard);
        return CleanupStep::Empty;
    }
    if guard.check_epoch(epoch).is_err() {
        return CleanupStep::Stop;
    }
    {
        let mut handles = media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for media_id in &batch.media_ids {
            if let Some(path) = handles.remove(media_id) {
                batch.temp_paths.push(path);
            }
        }
    }
    for relative in &batch.media_paths {
        media_files.remove(relative);
    }
    let temp_failed = remove_temp_paths(&batch.temp_paths);
    drop(media_guard);
    drop(guard);
    log_temp_delete_failures(temp_failed);
    if !cancel.is_cancelled() && !cancel.is_paused() && !db.is_paused() {
        checkpoint_wal_guarded(db, gate, epoch);
    }
    CleanupStep::Committed(batch)
}

fn decrypt_inbound_exp(vault: &Arc<VaultSession>, row: &db::StoredMessage) -> Option<u64> {
    let bytes = row.envelope.as_ref()?;
    let (key, canonical) = rows::peer_key(&row.peer).ok()?;
    #[cfg(test)]
    note_backparse_decrypt();
    let opened = vault.open_envelope(&canonical, &key, bytes).ok()?;
    keel_core::envelope::parse_inner_with_meta(&opened.inner)
        .ok()
        .and_then(|parsed| parsed.exp)
}

fn worker_backparse_batch(
    db: &MessageDb,
    gate: &Arc<StorageGate>,
    epoch: u64,
    vault: &Arc<VaultSession>,
    cancel: &Arc<ExpiryCancel>,
) {
    if cancel.is_cancelled() || cancel.is_paused() || db.is_paused() || !vault.is_unlocked() {
        return;
    }
    let rows = match db.with_connection_guarded(gate, epoch, |connection, _guard| {
        let sql = format!(
            "SELECT {} FROM messages m \
             WHERE m.direction = ?1 AND m.deleted_at IS NULL AND m.envelope IS NOT NULL \
             AND m.exp_secs IS NULL AND m.expire_at IS NULL AND m.exp_checked = 0 \
             ORDER BY (SELECT COALESCE(MAX(x.sent_at), 0) FROM messages x WHERE x.peer = m.peer) DESC, \
             m.local_seq DESC LIMIT ?2",
            db::MESSAGE_COLUMNS
        );
        let mut statement = connection.prepare(&sql)?;
        let iter = statement.query_map(
            rusqlite::params![rows::DIRECTION_IN, EXPIRY_BATCH_ROWS],
            db::StoredMessage::read,
        )?;
        let mut out = Vec::new();
        for row in iter {
            out.push(row?);
        }
        Ok(out)
    }) {
        Ok(rows) => rows,
        Err(_) => return,
    };
    if rows.is_empty() || cancel.is_cancelled() || cancel.is_paused() || db.is_paused() {
        return;
    }
    let attempted: Vec<(String, Option<u64>)> = rows
        .iter()
        .map(|row| (row.id.clone(), decrypt_inbound_exp(vault, row)))
        .collect();
    if cancel.is_cancelled() || cancel.is_paused() || db.is_paused() {
        return;
    }
    let _ = db.with_connection_guarded(gate, epoch, |connection, inner_guard| {
        let transaction = connection.transaction()?;
        for (id, exp) in &attempted {
            if let Some(secs) = exp {
                transaction.execute(
                    "UPDATE messages SET exp_checked = 1, exp_secs = ?2 \
                     WHERE id = ?1 AND deleted_at IS NULL AND exp_checked = 0",
                    rusqlite::params![id, i64::try_from(*secs).unwrap_or(i64::MAX)],
                )?;
            } else {
                transaction.execute(
                    "UPDATE messages SET exp_checked = 1, exp_secs = NULL \
                     WHERE id = ?1 AND deleted_at IS NULL AND exp_checked = 0",
                    [id],
                )?;
            }
        }
        commit_guarded(transaction, inner_guard, epoch)?;
        Ok(())
    });
}

struct ExpiryWorkerContext {
    db: Arc<MessageDb>,
    files: media_files::MediaFiles,
    gate: Arc<StorageGate>,
    epoch: u64,
    media_ops: Arc<Mutex<MediaOps>>,
    media_handles: Arc<Mutex<HashMap<String, PathBuf>>>,
    clock: Arc<dyn Clock>,
    cancel: Arc<ExpiryCancel>,
    events: Arc<Mutex<Arc<dyn MessagingEventSink>>>,
    vault: Arc<VaultSession>,
}

fn run_expiry_worker(ctx: ExpiryWorkerContext) {
    'worker: loop {
        if ctx.cancel.is_cancelled() {
            break;
        }
        // While the shell pauses background work, never touch the database:
        // on iOS the device can lock right after willResignActive, and
        // NSFileProtectionComplete turns a WAL page-in into SIGBUS.
        if ctx.cancel.is_paused() {
            if ctx.cancel.wait_while_paused(EXPIRY_TICK) {
                break;
            }
            continue;
        }
        worker_backparse_batch(&ctx.db, &ctx.gate, ctx.epoch, &ctx.vault, &ctx.cancel);
        for _ in 0..EXPIRY_PASS_MAX_BATCHES {
            if ctx.cancel.is_cancelled() {
                break 'worker;
            }
            if ctx.cancel.is_paused() {
                break;
            }
            let cleanup_ctx = ExpiryCleanupContext {
                db: &ctx.db,
                media_files: &ctx.files,
                gate: &ctx.gate,
                epoch: ctx.epoch,
                media_ops: &ctx.media_ops,
                media_handles: &ctx.media_handles,
                clock: &ctx.clock,
                cancel: &ctx.cancel,
            };
            match cleanup_batch_guarded(&cleanup_ctx) {
                CleanupStep::Committed(batch) => {
                    if !batch.is_empty()
                        && !ctx.cancel.is_cancelled()
                        && ctx.gate.epoch() == ctx.epoch
                    {
                        emit_expired_batch_shared(&ctx.events, &batch);
                    }
                }
                CleanupStep::Empty | CleanupStep::Retry => break,
                CleanupStep::Stop => break 'worker,
            }
        }
        if ctx.cancel.wait_timeout(EXPIRY_TICK) {
            break;
        }
    }
}

fn spawn_expiry_worker(service: &MessagingService) {
    let ctx = ExpiryWorkerContext {
        db: Arc::clone(&service.db),
        files: service.media_files.clone(),
        gate: Arc::clone(&service.gate),
        epoch: service.storage_epoch(),
        media_ops: Arc::clone(&service.media_ops),
        media_handles: Arc::clone(&service.media_handles),
        clock: Arc::clone(&service.clock),
        cancel: Arc::clone(&service.expiry_cancel),
        events: Arc::clone(&service.events),
        vault: Arc::clone(&service.vault),
    };
    let _ = std::thread::Builder::new()
        .name("keel-msg-expiry".to_owned())
        .spawn(move || {
            run_expiry_worker(ctx);
        });
}

/// Fenced orphan sweep: the thread reads the reference set first and then
/// sweeps in batches under short write leases (design §5.4).
fn start_media_sweep_guarded(
    db: Arc<MessageDb>,
    files: media_files::MediaFiles,
    gate: Arc<StorageGate>,
    now_ms: u64,
) {
    let _ = std::thread::Builder::new()
        .name("keel-media-sweep".to_owned())
        .spawn(move || {
            let _ = sweep_media_objects_guarded(&db, &files, &gate, now_ms);
        });
}

fn sweep_media_objects_guarded(
    db: &MessageDb,
    files: &media_files::MediaFiles,
    gate: &Arc<StorageGate>,
    now_ms: u64,
) -> Option<media_files::SweepStats> {
    let referenced = db.referenced_media_paths().ok()?;
    let stats = files.sweep_orphans_batched(gate, now_ms, &referenced);
    #[cfg(debug_assertions)]
    if stats.deleted > 0 || stats.skipped > 0 || stats.aborted_epoch {
        keel_core::log::write(format_args!(
            "{{\"m\":\"media.sweep\",\"deleted\":{},\"skipped\":{},\"aborted\":{}}}",
            stats.deleted, stats.skipped, stats.aborted_epoch as u8
        ));
    }
    Some(stats)
}

/// Registers the single messaging lock hook: it takes the storage fence write
/// side, bumps the epoch first, then closes the database, clears the kernel
/// temp dir, and on a wipe drops the refresh token; always bumps the session
/// epoch and resets the in-memory session (design §5.4 lock hook row).
///
/// The lease acquisition blocks, which is why the hook is only ever fired
/// after the vault slot lock is released: "slot → lease" must not meet the
/// build's "lease → slot" probe.
///
/// `Locked` keeps the refresh token — it lives in the platform's protected
/// store and the network gate is closed while locked. A duress wipe and a
/// terminal session invalidation clear it. Decrypted media temp files never
/// survive a lock. A session invalidation also drops the WS snapshot and
/// clears quarantined frames, while keeping messages, media ciphertext,
/// drafts, settings and push state; it does not run the NextLogin cleanup.
/// Per [`LockHook`](crate::LockHook)'s contract, the hook may block on the
/// storage fence (bounded by one in-flight operation) but never on the vault.
#[allow(clippy::too_many_arguments)]
fn register_messaging_lock_hook(
    vault: &VaultSession,
    db: Arc<MessageDb>,
    tokens: Arc<dyn RefreshTokenStore>,
    session: Arc<Mutex<SessionState>>,
    session_epoch: Arc<AtomicU64>,
    ws_status: Arc<Mutex<Option<WsStatusPayload>>>,
    media_temp_dir: PathBuf,
    gate: Arc<StorageGate>,
    media_ops: Arc<Mutex<MediaOps>>,
    media_handles: Arc<Mutex<HashMap<String, PathBuf>>>,
    expiry_cancel: Arc<ExpiryCancel>,
) {
    vault.register_lock_hook(Arc::new(move |signal: LockSignal| {
        // Taking the write side first is what makes the epoch bump and the
        // close one atomic boundary for late writers (design §5.3①/§5.4).
        // A nested acquisition would mean this thread already holds the
        // fence while locking — a bug; fail closed and keep going.
        #[cfg(debug_assertions)]
        let mut lock_diag: Option<&'static str> = None;
        let lease = match gate.maintenance_lease() {
            Ok(lease) => Some(lease),
            // Under the v7.1 order the erase's own hook ran before the
            // latch and already bumped the epoch; an EraseLatched here
            // can only mean a lock arrived inside the deletion segment,
            // which serializes it.
            Err(crate::storage::GateError::EraseLatched) => {
                #[cfg(debug_assertions)]
                {
                    lock_diag =
                        Some("{\"m\":\"lock.hook\",\"note\":\"erase_deletion_in_progress\"}");
                }
                None
            }
            Err(_) => {
                // This thread already holds the fence while locking: a
                // lock-order bug, not a legitimate erase overlap. Debug
                // builds make it loud; release fails closed and keeps
                // going.
                #[cfg(debug_assertions)]
                {
                    keel_core::log::write(format_args!(
                        "{{\"m\":\"lock.hook\",\"error\":\"nested_lease\"}}"
                    ));
                    panic!("lock hook acquired the fence while this thread already held it")
                }
                #[cfg(not(debug_assertions))]
                {
                    None
                }
            }
        };
        if let Some(lease) = &lease {
            lease.bump_epoch();
        }
        expiry_cancel.cancel();
        // Writer -> media_ops: the lease excludes every reader, so no other
        // path can hold media_ops; try_lock guards that invariant without ever
        // blocking the lock screen.
        let media_guard = match media_ops.try_lock() {
            Ok(guard) => Some(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                #[cfg(debug_assertions)]
                {
                    lock_diag = Some("{\"m\":\"lock.hook\",\"error\":\"media_ops_poisoned\"}");
                }
                Some(poisoned.into_inner())
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                #[cfg(debug_assertions)]
                {
                    lock_diag = Some("{\"m\":\"lock.hook\",\"error\":\"media_ops_contended\"}");
                }
                None
            }
        };
        if matches!(signal, LockSignal::SessionInvalidated)
            && let (Some(lease), Some(_media_guard)) = (&lease, &media_guard)
        {
            // Best effort: the lease already excludes every reader, so this
            // is the `*_locked` form and must not re-acquire the fence.
            let _ = db.clear_quarantine_locked(lease);
        }
        if media_guard.is_some() {
            db.close();
            let drained: Vec<PathBuf> = {
                let mut handles = media_handles
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                handles.drain().map(|(_, path)| path).collect()
            };
            for path in drained {
                let _ = std::fs::remove_file(path);
            }
            media::clear_temp_dir(&media_temp_dir);
        } else {
            // Fail-closed without touching media_ops: still close the DB and
            // wipe kernel temp/handles as far as non-blocking locks allow.
            db.close();
            let drained: Vec<PathBuf> = match media_handles.try_lock() {
                Ok(mut handles) => handles.drain().map(|(_, path)| path).collect(),
                Err(_) => Vec::new(),
            };
            for path in drained {
                let _ = std::fs::remove_file(path);
            }
            media::clear_temp_dir(&media_temp_dir);
        }
        drop(media_guard);
        if matches!(signal, LockSignal::SessionInvalidated) {
            *ws_status
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        }
        if matches!(signal, LockSignal::Wiped | LockSignal::SessionInvalidated) {
            let _ = tokens.clear();
        }
        session_epoch.fetch_add(1, Ordering::SeqCst);
        *session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = SessionState::default();
        drop(lease);
        #[cfg(debug_assertions)]
        if let Some(line) = lock_diag {
            keel_core::log::write(format_args!("{line}"));
        }
    }));
}

/// Why a new service is being opened: a login boundary (cold start, logout /
/// session invalidation then login) marks a new login boundary; Resume
/// (locks, soft lock) never owes NextLogin cleanup. On NewLogin, `open_ready`
/// either runs the NextLogin full local cleanup itself (setting 0 + a locally
/// valid stored refresh credential) before returning the service, or defers
/// it to the next verified `session_login` when no valid credential is stored
/// (or the setting is not 0). WebView browsing data is never handled here:
/// per the 2026-12-21 WebView clear design (D39) it is cleared only after an
/// explicit `session_login` succeeds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginBoundary {
    NewLogin,
    Resume,
}

/// Once-per-open snapshot deciding whether `open_ready(NewLogin)` runs the
/// NextLogin full local cleanup before returning the service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NextLoginOpenDecision {
    /// Not a NextLogin cleanup (Resume, setting not 0 / unreadable, or no
    /// locally valid stored credential): keep rows and let the deferred
    /// post-login cleanup handle a later verified `session_login`.
    Skip,
    /// Setting is 0 and a locally valid stored credential exists (no network
    /// verification): run the fail-closed cleanup after B1 and the outer lease
    /// release, before the service is returned.
    Clear,
    /// The token store could not be read while the setting is 0: the
    /// credential state is unknown, so fail closed — close the DB, keep the
    /// boundary unconsumed (the shell retries) and delete nothing.
    FailClosed,
}

/// Why the service is being built (design §5.2).
///
/// Both origins build the same readiness set — database open + migrate, media
/// roots ensured, kernel temp dir prepared, orphan sweep queued — under the
/// storage fence write side, before the caller returns to the UI. They differ
/// in what the caller does next:
///
/// - [`Unlock`](Self::Unlock): the vault just entered `Unlocked`; after the
///   build returns (the lease is already released) the caller, in the same
///   blocking task, opens the network gate with `network_enable()`, starts
///   the WS supervisor from the ready service, and only then returns the
///   unlock response. A failed `network_enable` — `Err` or `enabled: false` —
///   is logged and never fails the unlock or the build; Home re-enables
///   later. Opening the gate under the fence write side would take the vault
///   lock under the lease and break the lock order, so it must wait for the
///   build to return.
///   The Android shell uses this origin; the iOS shell currently builds only
///   through `CommitOrImport` (its unlock path treats the build like a
///   first-run ready), so the variant stays until both shells route unlock
///   the same way.
/// - [`CommitOrImport`](Self::CommitOrImport): first-run onboarding; build
///   only. The caller touches neither the network gate nor the WS, so
///   onboarding stays offline until Home's `network_enable`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadyOrigin {
    Unlock,
    CommitOrImport,
}

/// Wires the messaging layer to the vault session.
pub struct MessagingService {
    vault: Arc<VaultSession>,
    db: Arc<MessageDb>,
    clock: Arc<dyn Clock>,
    tokens: Arc<dyn RefreshTokenStore>,
    network: Arc<NetworkGate>,
    http: Arc<dyn HttpTransport>,
    ws: Arc<dyn WsConnector>,
    events: Arc<Mutex<Arc<dyn MessagingEventSink>>>,
    base_url: String,
    session: Arc<Mutex<SessionState>>,
    /// Serializes token refresh across HTTP requests and the WS supervisor.
    refresh_guard: tokio::sync::Mutex<()>,
    /// Single-flight guard for full block-marker resolution across NSE/UI calls.
    block_sync_guard: tokio::sync::Mutex<()>,
    /// Core-owned directory for decrypted media temp files; wiped on lock and
    /// on service construction.
    media_temp_dir: PathBuf,
    /// Protected ciphertext store beside the database (problem 8, stage 2).
    media_files: media_files::MediaFiles,
    /// Per-task cancellation flags for `media_cancel`.
    media_tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Latest temp file per mediaId, replaced on a fresh download.
    media_handles: Arc<Mutex<HashMap<String, PathBuf>>>,
    /// Serializes temp materialization, ack and expiry cleanup (lock order:
    /// storage gate -> media_ops -> database mutex).
    media_ops: Arc<Mutex<MediaOps>>,
    /// Cancellation and wakeup for the periodic expiry worker.
    expiry_cancel: Arc<ExpiryCancel>,
    /// Settings snapshot source for new outgoing messages.
    settings: Arc<SettingsStore>,
    /// Latest live-connection state, written just before each `ws-status`
    /// emit so `session_status` can seed a cold UI. Snapshot lock only: never
    /// held across database, vault or event-sink work. Shared with the lock
    /// hook so a terminal session invalidation can drop it.
    ws_status: Arc<Mutex<Option<WsStatusPayload>>>,
    /// Bumped whenever the session is forgotten (logout, forced end, wipe,
    /// lock hook). A credential writer captures it before its network call and
    /// refuses to commit after a bump, so a late response cannot resurrect a
    /// cleared session.
    session_epoch: Arc<AtomicU64>,
    /// Close code of the terminal Stopped status already published for the
    /// current session (0 when none). Reset when a new login stores its
    /// credentials; lets the WS supervisor avoid a second publish/end after
    /// `refresh_inner` already published 4401.
    terminal_stop: AtomicU16,
    /// Storage fence shared with the shell (design §5.7).
    gate: Arc<StorageGate>,
    /// Storage epoch captured while the build held the fence write side.
    /// Every write path passes it to the guarded entries, so a lock or erase
    /// that bumps the epoch while this service is alive turns its late
    /// writers into `EpochChanged` failures instead of unfenced writes.
    epoch: u64,
}

impl MessagingService {
    /// Shared body of every construction entrance: opens (and migrates) the
    /// database, ensures the media roots, prepares the kernel temp dir,
    /// registers the lock hook and queues the orphan sweep.
    ///
    /// The caller holds the storage fence write side (only [`open_ready`]
    /// reaches this from a shell), so the epoch captured here is the
    /// generation this service's writers must still be in to commit.
    #[allow(clippy::too_many_arguments)]
    fn assemble(
        vault: Arc<VaultSession>,
        db_path: PathBuf,
        base_url: String,
        http: Arc<dyn HttpTransport>,
        tokens: Arc<dyn RefreshTokenStore>,
        clock: Arc<dyn Clock>,
        gate: Arc<StorageGate>,
        settings: Arc<SettingsStore>,
        events: Arc<dyn MessagingEventSink>,
    ) -> Result<Self, CommandError> {
        let epoch = gate.epoch();
        let db = Arc::new(MessageDb::open(db_path)?);
        // Quarantined poison frames age out after 7 days; best-effort here.
        // This DELETE runs under the caller's write lease when gated
        // (`open_ready`), so it is the `*_locked` form: no fence re-acquire.
        let _ = db.purge_quarantine(
            clock
                .now_ms()
                .saturating_sub(messages::QUARANTINE_RETENTION_MS),
        );
        // Root is shared with the shell (`media-tmp/shell`); the kernel owns
        // and clears only its own subtree.
        let media_temp_dir = db
            .path()
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("media-tmp")
            .join("kernel");
        media::prepare_temp_dir(&media_temp_dir);
        // The ciphertext store sits next to the database, outside the
        // regenerable `media-tmp` caches; it lives and dies with the DB.
        let media_files = media_files::MediaFiles::new(db.path());
        media_files.ensure()?;
        let session = Arc::new(Mutex::new(SessionState::default()));
        let session_epoch = Arc::new(AtomicU64::new(0));
        let media_ops = Arc::new(Mutex::new(MediaOps));
        let media_handles = Arc::new(Mutex::new(HashMap::new()));
        let expiry_cancel = Arc::new(ExpiryCancel::new());
        let ws_status = Arc::new(Mutex::new(None));

        register_messaging_lock_hook(
            &vault,
            Arc::clone(&db),
            Arc::clone(&tokens),
            Arc::clone(&session),
            Arc::clone(&session_epoch),
            Arc::clone(&ws_status),
            media_temp_dir.clone(),
            Arc::clone(&gate),
            Arc::clone(&media_ops),
            Arc::clone(&media_handles),
            Arc::clone(&expiry_cancel),
        );

        // A vault that locked between the build's unlock probe and the hook
        // registration must not leave the message database open; `open_ready`
        // re-probes after this and fails the build, so this only closes the
        // window instead of reporting it.
        if vault.chat_address().is_err() {
            db.close();
        } else {
            start_media_sweep_guarded(
                Arc::clone(&db),
                media_files.clone(),
                Arc::clone(&gate),
                clock.now_ms(),
            );
        }

        let network = vault.network_gate();
        Ok(Self {
            vault,
            db,
            clock,
            tokens,
            network,
            http,
            ws: Arc::new(TungsteniteConnector::new()),
            events: Arc::new(Mutex::new(events)),
            base_url,
            session,
            refresh_guard: tokio::sync::Mutex::new(()),
            block_sync_guard: tokio::sync::Mutex::new(()),
            media_temp_dir,
            media_files,
            media_tasks: Mutex::new(HashMap::new()),
            media_handles,
            media_ops,
            expiry_cancel,
            settings,
            ws_status,
            session_epoch,
            terminal_stop: AtomicU16::new(0),
            gate,
            epoch,
        })
    }

    /// Pauses or resumes the periodic expiry worker and all database entry
    /// points. The iOS shell pauses while the app is backgrounded so no path
    /// reads SQLite WAL pages from files locked by `NSFileProtectionComplete`
    /// (SIGBUS on page-in). Pausing blocks until active DB work drains, then
    /// checkpoints the WAL; the caller must stay off the lifecycle/UI thread.
    pub fn set_background_paused(&self, paused: bool) {
        if paused {
            // Stop new worker batches first, then close the DB gate and wait
            // for any active operation before the paused checkpoint.
            self.expiry_cancel.set_paused(true);
            self.db.set_paused(&self.gate, true);
        } else {
            // Re-open the DB before waking the worker so it cannot start into
            // DbError::Paused.
            self.db.set_paused(&self.gate, false);
            self.expiry_cancel.set_paused(false);
        }
    }

    pub fn vault(&self) -> &Arc<VaultSession> {
        &self.vault
    }

    /// (P1a) the only construction entry once the storage fence
    /// lands. The shell creates one [`StorageGate`] per data directory before
    /// `CoreState::new`/`init` and calls this from the blocking pool on every
    /// transition into `Unlocked` — unlock, biometric unlock, first-run commit
    /// and import — before the command response returns (design §5.2/§5.5).
    ///
    /// Under the fence write side this method must, atomically with respect to
    /// erases and destructive segments:
    ///
    /// 1. refuse when the erase latch is set (`GateError::EraseLatched`);
    /// 2. re-check the vault is still `Unlocked` after taking the lock;
    /// 3. open + migrate the database, ensure `media-objects/{sent,recv,tmp}`,
    ///    prepare `media-tmp/kernel`, queue the orphan sweep;
    /// 4. store the gate on the service and publish it.
    ///
    /// `origin` only labels the caller's next step; this method never opens
    /// the network gate and never starts the WS supervisor.
    ///
    /// Two caller constraints (design §5.2/§5.5, P1b shells):
    ///
    /// 1. open the gate only after this returns — `network_enable()` takes
    ///    the vault lock, which must never happen under the fence write side;
    /// 2. do it in the same blocking task, before the unlock response
    ///    returns, so no message command can run against a closed gate.
    ///
    /// A failed enable is logged only, never fails the unlock; Home re-sends
    /// `network_enable` later. `CommitOrImport` callers touch neither the
    /// gate nor the WS. Every lazy build path (the shell's `messaging()`
    /// fallback) goes through this entry — it is the only constructor left —
    /// otherwise an erase deletion segment could be followed by a late
    /// rebuild (design §5.2, david blocker).
    ///
    /// Acquisition order: `erase_ops` (when the caller holds it) → this
    /// method's write lease → `cleanup_ops`; the lease is always taken before
    /// the sweep or view-cache work it guards. Errors are explicit by class:
    /// `EraseLatched` when the latch is set and `NestedLock` when the calling
    /// thread already holds the write side (bounded lease variants return
    /// `Ok(None)` on timeout, never an error). `EraseLatched` and
    /// `NestedLock` surface as a fail-closed [`ErrorCode::Internal`] command
    /// error; `EpochChanged` surfaces as [`ErrorCode::VaultLocked`], because a
    /// lock or erase landed and the caller's next step is to wait for the
    /// unlock. A missing gate also fails closed — a guarded write never falls
    /// back to an unfenced implementation.
    ///
    /// Inside the lease this method takes the vault slot lock only for
    /// read-only probes (`is_unlocked`), alongside the non-blocking lock-hook
    /// slot registration (its own mutex, never the vault slot lock); no other
    /// vault work runs under the fence. Hard ordering (david blocker):
    /// the lock hook must never fire while the slot lock is held, so migrating
    /// the four `apply_and_persist` call sites (`enable_biometric_finish`,
    /// `change_password`, `enable_duress`, `disable_duress`) to
    /// `VaultSession::apply_and_persist_signaled` ships in the same batch as
    /// the hook taking its lease, and the old inline fire branches are deleted
    /// then; otherwise "lease → slot" (here) meets "slot → lease" (hook) and
    /// deadlocks.
    ///
    /// The parameter list is fixed by the kernel review; introducing a
    /// builder or parameter struct would change the P1b shell call sites.
    ///
    /// NextLogin (setting 0) on `LoginBoundary::NewLogin`: a cold-start first
    /// unlock can already hold a valid refresh credential in the platform
    /// store (Keychain/Keystore survives process death), so the UI skips
    /// `session_login` and the deferred post-login cleanup would never fire.
    /// After assembling and re-probing the vault (under the outer lease), the
    /// service snapshots once: setting `messageExpirySecs == Some(0)` plus a
    /// locally valid stored credential (checked offline by
    /// `session_status()`: vault address matches, credential decodes as
    /// current, refresh expiry is in the future) means `Clear` — after the B1
    /// wall-clock startup batch and the outer lease release, the full
    /// NextLogin cleanup runs fail-closed before the service is returned. A
    /// token-store read error (`session_status()` Err) is `FailClosed`: the DB
    /// is closed, the boundary is not consumed and `Err` is returned so the
    /// shell retries. A settings read failure or a non-0 setting is `Skip`:
    /// no rows are deleted and the service opens normally. Without a locally
    /// valid stored credential the decision is `Skip` too, leaving the
    /// deferred `session_login` cleanup as the fallback. `Resume` never runs
    /// the NextLogin cleanup. The snapshot calls `session_status()`, which
    /// probes the vault slot (lease -> slot, same as `is_unlocked`) and may
    /// best-effort clear an unusable (Legacy / other-address) credential; it
    /// never touches the network. WebView browsing data is out of scope here
    /// (D39: cleared only after an explicit `session_login` succeeds).
    #[allow(clippy::too_many_arguments)]
    pub fn open_ready(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
        http: Arc<dyn HttpTransport>,
        tokens: Arc<dyn RefreshTokenStore>,
        clock: Arc<dyn Clock>,
        gate: Arc<StorageGate>,
        origin: ReadyOrigin,
        login_boundary: LoginBoundary,
        settings: Arc<SettingsStore>,
        events: Arc<dyn MessagingEventSink>,
    ) -> Result<Self, CommandError> {
        let _ = origin;
        let base_url: String = base_url.into();
        let base_url = ws::frame::http_base_url(&base_url, cfg!(debug_assertions))
            .map_err(|_| CommandError::new(ErrorCode::InvalidInput))?;
        // Creation points must check the latch first, then re-check it and the
        // vault under the write side (design §5.2).
        if gate.erase_latched() {
            return Err(internal_error());
        }
        let lease = gate.maintenance_lease().map_err(|_| internal_error())?;
        if lease.erase_latched() {
            return Err(internal_error());
        }
        if !vault.is_unlocked() {
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        let vault_probe = Arc::clone(&vault);
        let service = Self::assemble(
            vault,
            db_path.into(),
            base_url,
            http,
            tokens,
            clock,
            gate,
            settings,
            events,
        )?;
        // A lock that landed between the first probe and the hook
        // registration would otherwise leave this service with an open
        // database behind a locked vault; fail closed.
        if !vault_probe.is_unlocked() {
            service.db().close();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        // Snapshot the NextLogin decision once, under the outer lease and
        // after the vault re-probe: `Clear` only when the setting is 0 and a
        // locally valid stored credential exists (offline; no network); a
        // token-store read error is `FailClosed`; settings read failure,
        // non-0 settings, no/expired/unusable credential and every `Resume`
        // build are `Skip`. `session_status()` is read-only apart from
        // best-effort clearing of unusable credentials and never takes the
        // storage fence (lease -> vault slot only, like `is_unlocked`).
        let decision = if matches!(login_boundary, LoginBoundary::NewLogin) {
            match service.settings_store().settings_get_result() {
                Ok(settings) if settings.message_expiry_secs == Some(0) => {
                    match service.session_status() {
                        Ok(status) if status.logged_in => NextLoginOpenDecision::Clear,
                        Ok(_) => NextLoginOpenDecision::Skip,
                        Err(_) => NextLoginOpenDecision::FailClosed,
                    }
                }
                _ => NextLoginOpenDecision::Skip,
            }
        } else {
            NextLoginOpenDecision::Skip
        };
        if matches!(decision, NextLoginOpenDecision::FailClosed) {
            service.db().close();
            drop(lease);
            log_cleanup_failure("startup_session_probe_failed", 1);
            return Err(internal_error());
        }
        // Wall-clock expiry cleanup runs for every boundary, including
        // NewLogin. The full local NextLogin cleanup (setting 0) either runs
        // below after the outer lease release (valid stored credential) or is
        // deferred to session_login after a verified login stores credentials
        // when no locally valid credential exists, so a lock/4409 build never
        // deletes messages before the user re-logs in.
        let startup_batch = match service.run_startup_phase_a() {
            Ok(batch) => batch,
            Err(_) => {
                service.db().close();
                drop(lease);
                log_cleanup_failure("startup_a_failed", 1);
                return Err(internal_error());
            }
        };
        drop(lease);
        if let Some(batch) = startup_batch {
            service.finish_startup_batch(batch);
        }
        // Cold-start first unlock with a valid stored credential: the UI will
        // skip `session_login`, so finish the NextLogin cleanup now, before
        // the service is handed to the shell (no chat/sync command has run
        // yet). The outer lease is already released; every batch takes its
        // own maintenance lease. Fail-closed: on abort the database is closed
        // and `Err` is returned without starting the expiry worker.
        if matches!(decision, NextLoginOpenDecision::Clear) {
            #[cfg(test)]
            run_next_login_after_snapshot_hook();
            service.run_boundary_cleanup(true)?;
        }
        spawn_expiry_worker(&service);
        Ok(service)
    }

    /// The storage fence this service was built under (P1b: every service
    /// carries one; the shell owns the same [`Arc`]).
    pub fn gate(&self) -> &Arc<StorageGate> {
        &self.gate
    }

    /// The generation captured while the build held the fence write side.
    /// Guarded writers pass it, so a lock or erase that happened after the
    /// build makes them fail closed instead of writing into the new
    /// generation's files.
    pub(crate) fn storage_epoch(&self) -> u64 {
        self.epoch
    }

    pub fn db(&self) -> &Arc<MessageDb> {
        &self.db
    }

    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.clock
    }

    pub(crate) fn settings_store(&self) -> &Arc<SettingsStore> {
        &self.settings
    }

    pub fn tokens(&self) -> &Arc<dyn RefreshTokenStore> {
        &self.tokens
    }

    pub fn transport(&self) -> &Arc<dyn HttpTransport> {
        &self.http
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn ws_connector(&self) -> &Arc<dyn WsConnector> {
        &self.ws
    }

    /// Replaces the WS connector (tests); the production default is
    /// tungstenite over rustls.
    pub fn with_ws_connector(mut self, ws: Arc<dyn WsConnector>) -> Self {
        self.ws = ws;
        self
    }

    /// Registers the platform event emitter (the shell turns these into
    /// `message-received` etc.). Must not block.
    pub fn with_event_sink(self, sink: Arc<dyn MessagingEventSink>) -> Self {
        *self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = sink;
        self
    }

    pub(crate) fn emit(&self, event: MessagingEvent) {
        let sink = Arc::clone(
            &self
                .events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        sink.emit(event);
    }

    /// Stores the latest connection snapshot before its event goes out, so a
    /// cold `session_status` matches what the UI already received.
    pub(crate) fn record_ws_status(&self, status: WsStatusPayload) {
        let mut guard = self
            .ws_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(status);
    }

    pub(crate) fn ws_status(&self) -> Option<WsStatusPayload> {
        *self
            .ws_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Publishes the terminal stop: the snapshot is recorded before the event
    /// so a cold `session_status` matches, exactly like the retry path.
    pub(crate) fn publish_stopped(&self, close_code: u16) {
        let status = WsStatusPayload {
            state: WsConnectionState::Stopped,
            attempt: None,
            retry_in_ms: None,
            close_code: Some(close_code),
        };
        self.record_ws_status(status);
        self.emit(MessagingEvent::WsStatus(status));
    }

    /// Publishes a session-ending terminal stop exactly once for the current
    /// session and records its close code so the WS supervisor can tell that
    /// `refresh_inner` already emitted it. Returns true when this call
    /// published the status.
    pub(crate) fn publish_terminal_stop_once(&self, close_code: u16) -> bool {
        if self
            .terminal_stop
            .compare_exchange(0, close_code, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return false;
        }
        self.publish_stopped(close_code);
        true
    }

    pub(crate) fn terminal_stop_code(&self) -> Option<u16> {
        match self.terminal_stop.load(Ordering::SeqCst) {
            0 => None,
            code => Some(code),
        }
    }

    /// Drops the connection snapshot when the session behind it goes away, so a
    /// cold `session_status` cannot report a connection that no longer exists.
    /// A terminal `Stopped` is kept: the stop paths publish it right before they
    /// clear the session, and a later cold read must match that event.
    pub(crate) fn forget_ws_status(&self) {
        let mut guard = self
            .ws_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if matches!(*guard, Some(status) if status.state == WsConnectionState::Stopped) {
            return;
        }
        *guard = None;
    }

    /// Fail-closed gate check shared by every outbound path.
    pub(crate) fn require_network(&self) -> Result<(), CommandError> {
        self.network.require_enabled()
    }
}

#[cfg(test)]
impl MessagingService {
    pub(crate) fn expiry_cleanup_batch_for_test(&self) -> bool {
        let ctx = ExpiryCleanupContext {
            db: &self.db,
            media_files: &self.media_files,
            gate: &self.gate,
            epoch: self.storage_epoch(),
            media_ops: &self.media_ops,
            media_handles: &self.media_handles,
            clock: &self.clock,
            cancel: &self.expiry_cancel,
        };
        match cleanup_batch_guarded(&ctx) {
            CleanupStep::Committed(batch) => {
                if !batch.is_empty()
                    && self.gate.epoch() == self.storage_epoch()
                    && !self.expiry_cancel.is_cancelled()
                {
                    self.emit_expired_batch(&batch);
                }
                true
            }
            _ => false,
        }
    }

    pub(crate) fn expiry_backparse_once_for_test(&self) {
        worker_backparse_batch(
            &self.db,
            &self.gate,
            self.storage_epoch(),
            &self.vault,
            &self.expiry_cancel,
        );
    }

    pub(crate) fn startup_cleanup_once_for_test(&self) -> bool {
        let lease = match self.gate.maintenance_lease() {
            Ok(lease) => lease,
            Err(_) => return false,
        };
        let batch = match self.run_startup_phase_a() {
            Ok(Some(batch)) => batch,
            _ => {
                drop(lease);
                return false;
            }
        };
        drop(lease);
        self.finish_startup_batch(batch);
        true
    }
}

impl Drop for MessagingService {
    fn drop(&mut self) {
        self.expiry_cancel.cancel();
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use keel_contracts::messaging::DeliveryStatus;
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::Mnemonic;

    use super::*;
    use crate::messaging::clock::SystemClock;
    use crate::messaging::tokens::MemoryTokenStore;
    use crate::store::FileStore;
    use crate::{BiometricSnapshot, SessionEnv};

    const PASSWORD: &str = "correct horse battery staple";

    struct Env;

    impl SessionEnv for Env {
        fn biometric(&self) -> BiometricSnapshot {
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        }

        fn push_state(&self) -> PushState {
            PushState {
                enabled: false,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            }
        }

        fn push_registration(&self) -> Option<crate::PushRegistration> {
            None
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("keel-msg-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn locking_the_vault_closes_the_database_but_keeps_the_refresh_token() {
        let dir = TestDir::new("lock-hook");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://127.0.0.1:1",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::Unlock,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("db");
        service.tokens().store("refresh-token").expect("store");
        assert!(service.db().is_open());
        assert!(service.tokens().load().expect("load").is_some());

        session.lock().expect("lock");
        assert!(!service.db().is_open());
        // The refresh token lives in the platform's protected store and
        // survives a lock, but the locked vault cannot verify the binding, so
        // the status intentionally fails closed. Only a duress wipe clears it.
        assert!(service.tokens().load().expect("load").is_some());
        let status = service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(status.access_expires_at.is_none());
        assert!(status.address.is_none());
    }

    #[test]
    fn open_ready_uses_the_injected_refresh_store() {
        let dir = TestDir::new("stores");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));

        let store = Arc::new(MemoryTokenStore::new());
        let service = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        store.store("refresh-injected").expect("store");
        assert_eq!(
            service
                .tokens()
                .load()
                .expect("load")
                .as_deref()
                .map(String::as_str),
            Some("refresh-injected")
        );
    }

    fn imported_session(dir: &TestDir) -> Arc<VaultSession> {
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let words = Mnemonic::from_entropy(&[0u8; 16])
            .expect("mnemonic")
            .phrase()
            .expect("phrase")
            .split(' ')
            .map(str::to_owned)
            .collect();
        session
            .import(VaultImportRequest {
                words,
                password: PASSWORD.to_string(),
            })
            .expect("import");
        session
    }

    #[test]
    fn the_lock_hook_takes_the_fence_and_bumps_the_epoch() {
        let dir = TestDir::new("lock-hook-fence");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::Unlock,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        assert!(Arc::ptr_eq(service.gate(), &gate));
        assert!(service.db().is_open());

        let before = gate.epoch();
        session.lock().expect("lock");
        assert!(!service.db().is_open(), "the hook closes the database");
        assert_eq!(gate.epoch(), before + 1, "the hook bumps the storage epoch");

        // A late writer that captured the pre-lock epoch is rejected by the
        // fence before it can reopen anything.
        let delayed = service.db().with_connection_guarded(
            &gate,
            before,
            |_, _| -> Result<(), db::DbError> {
                panic!("a delayed writer must not touch the connection after a lock")
            },
        );
        assert!(matches!(
            delayed,
            Err(crate::storage::GuardedError::Gate(
                crate::storage::GateError::EpochChanged { .. }
            ))
        ));
        // End-to-end: a fenced write point of this now-stale service answers
        // like any locked-vault call; the epoch check refuses it before the
        // connection is touched.
        let late = service.apply_receipt("late", DeliveryStatus::Delivered);
        assert_eq!(
            late.expect_err("a write after the lock must fail").code,
            ErrorCode::VaultLocked
        );
        assert!(!service.db().is_open());
    }

    #[test]
    fn the_build_entry_refuses_a_latched_gate() {
        let dir = TestDir::new("ready-latched");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        gate.set_erase_latched();
        let error = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::Unlock,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .err()
        .expect("a latched gate must refuse the build");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            !dir.path().join("messages.db").exists(),
            "a refused build must not create the database"
        );
    }

    #[test]
    fn a_wss_base_is_stored_as_https_for_the_http_side() {
        let dir = TestDir::new("wss-base");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "wss://api.test/",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        assert_eq!(service.base_url(), "https://api.test");
    }

    #[test]
    fn an_insecure_base_url_is_rejected_before_the_database_opens() {
        let dir = TestDir::new("insecure-base");
        // Locked vault on purpose: URL validation precedes every vault and
        // fence check, so the build still fails with INVALID_INPUT.
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let error = match MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "http://api.example.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        ) {
            Ok(_) => panic!("plaintext remote base must be rejected"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(!dir.path().join("messages.db").exists());
    }

    /// clark gap ② (kernel side): a build behind a locked vault is refused
    /// before anything is opened, so no database file is created.
    #[test]
    fn open_ready_refuses_a_locked_vault_without_creating_the_database() {
        let dir = TestDir::new("ready-locked");
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let error = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .err()
        .expect("a locked vault must refuse the build");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(
            !dir.path().join("messages.db").exists(),
            "a refused build must not create the database"
        );
    }

    /// End-to-end: once the erase latch is set, every fenced write point of a
    /// live service fails closed with INTERNAL and leaves the database alone.
    #[test]
    fn a_write_after_the_erase_latch_fails_closed() {
        let dir = TestDir::new("write-latched");
        let session = imported_session(&dir);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::Unlock,
            LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        assert!(service.db().is_open());

        gate.set_erase_latched();
        let refused = service.apply_receipt("latched", DeliveryStatus::Delivered);
        assert_eq!(
            refused.expect_err("the latch must refuse writes").code,
            ErrorCode::Internal
        );
        assert!(
            service.db().is_open(),
            "a refused write must not touch the database"
        );
    }
    #[test]
    fn expiry_cancel_wakes_a_sleeping_waiter_immediately() {
        let cancel = Arc::new(ExpiryCancel::new());
        let waiter = Arc::clone(&cancel);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let started = std::time::Instant::now();
            let cancelled = waiter.wait_timeout(std::time::Duration::from_secs(30));
            let _ = tx.send((cancelled, started.elapsed()));
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        cancel.cancel();
        let (cancelled, elapsed) = rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("cancel wakes the waiter");
        handle.join().expect("join waiter");
        assert!(cancelled);
        assert!(elapsed < std::time::Duration::from_secs(1));
    }

    #[test]
    fn paused_expiry_worker_waits_until_resumed() {
        let cancel = Arc::new(ExpiryCancel::new());
        cancel.set_paused(true);
        let waiter = Arc::clone(&cancel);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let started = std::time::Instant::now();
            let cancelled = waiter.wait_while_paused(std::time::Duration::from_secs(30));
            let _ = tx.send((cancelled, started.elapsed()));
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert!(cancel.is_paused());
        cancel.set_paused(false);
        let (cancelled, elapsed) = rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("resume wakes the paused worker");
        handle.join().expect("join waiter");
        assert!(!cancelled);
        assert!(elapsed < std::time::Duration::from_secs(1));
    }
}
