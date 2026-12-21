use std::path::{Path, PathBuf};
#[cfg(debug_assertions)]
use std::sync::atomic::AtomicI64;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use keel_contracts::account::{AccountDeleteRequest, AccountDeleteResponse};
use keel_contracts::cache::{
    CacheCategory, CacheCategoryResult, CacheCategoryStats, CacheClearRequest, CacheClearResponse,
    CacheStatsResponse, CacheUserDataStats,
};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{
    APP_LOCKED_EVENT, AppLockedPayload, BIO_INVALIDATED_EVENT, BioInvalidatedCode,
    BioInvalidatedPayload, CONNECTION_ERROR_EVENT, MEDIA_DOWNLOAD_PROGRESS_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGES_EXPIRED_EVENT,
    MessagesExpiredPayload, RECEIPT_UPDATED_EVENT, RELATION_UPDATED_EVENT, REQUEST_UPDATED_EVENT,
    SESSION_UPDATED_EVENT, SOFT_LOCKED_EVENT, SoftLockedPayload, WS_STATUS_EVENT,
};
use keel_contracts::media::{
    MediaAckRequest, MediaAckResponse, MediaCancelRequest, MediaCancelResponse,
    MediaDownloadRequest, MediaDownloadResponse, MediaPayload, MediaPlaintextSource,
    MediaUploadRequest, MediaUploadResponse,
};
use keel_contracts::messaging::{
    BlockListResponse, BlockRemoveResponse, BlockRequest, BlockedAddress, ContactNoteSetRequest,
    ContactNoteSetResponse, ConversationListResponse, ConversationMarkReadResponse,
    ConversationSummary, DirectoryLookupRequest, DirectoryLookupResponse, MessageAckRequest,
    MessageAckResponse, MessageListRequest, MessageListResponse, MessageRetryRequest,
    MessageRetryResponse, MessageSendRequest, MessageSendResponse, NetworkEnableResponse,
    PeerProfileGetRequest, PeerProfileGetResponse, ProfileGetResponse, ProfileSetRequest,
    ProfileSetResponse, RelationsSyncRequest, RelationsSyncResponse, RequestAcceptRequest,
    RequestListResponse, RequestRejectRequest, RequestRejectResponse, SessionLoginRequest,
    SessionLogoutResponse, SessionStatus, SyncPullRequest, SyncPullResponse,
};
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
use keel_contracts::push::PushState;
use keel_contracts::settings::{DEFAULT_AUTO_LOCK_MINUTES, Settings, SettingsUpdateRequest};
use keel_contracts::terms::{TermsAcceptRequest, TermsStatus};
use keel_contracts::vault::{
    MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse, VaultChangePasswordRequest,
    VaultCommitRequest, VaultEnableDuressRequest, VaultExportMnemonicResponse,
    VaultExportWalletKeyResponse, VaultImportRequest, VaultLockReason, VaultState, VaultStatus,
    VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
// Only the production soft-lock gate compares the availability field.
#[cfg(not(test))]
use keel_contracts::vault::BiometricAvailability;
use keel_platform::{
    BioBlob, BioStatus, BiometricVault, LockAction, PlatformError, PlatformErrorCode,
    PushPermission, PushRegistrar, SOFT_LOCK_AFTER_MS, evaluate_lock,
};
use keel_platform_ios::{BIOMETRIC_KEYCHAIN_ACCOUNT, IosPlatform, should_cleanup};
use keel_session::messaging::clock::{Clock as WallClock, SystemClock};
use keel_session::messaging::events::{MessagingEvent, MessagingEventSink};
use keel_session::messaging::session::AccountDeleteAccepted;
use keel_session::messaging::transport::{HttpTransport, ReqwestTransport};
use keel_session::messaging::{LoginBoundary, MessagingService, ReadyOrigin};
use keel_session::{
    cache_media_objects_bytes, cache_view_clear_locked, cache_view_stats,
    AccountDeleteMarker, AppAccountTokenResponse, AppStoreVerifyRequest, BiometricTicket,
    CacheViewClear, CleanupResult, FileStore, Lease, MembershipStatus, SessionEnv, SettingsStore,
    StorageGate, TermsStore, VaultSession, MEDIA_OBJECTS_DIR,
};
use tauri::Emitter;
use tauri::Manager;
use tokio::sync::watch;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

use crate::clock::{Clock, PlatformClock};
use crate::error;
use crate::media::cache::{ClearOutcome, DraftOrphans};
use crate::session_env::{IosSessionEnv, map_push_state};
use crate::storage::SECURE_DIR;

const KEYSTORE_FILE: &str = "keystore.v1";
/// Messaging database under the same FileProtection directory as the keystore.
const MESSAGES_DB_FILE: &str = "messages.db";
/// Settings file next to the keystore; tagged `FileProtectionComplete` on
/// every create and atomic replacement.
const SETTINGS_FILE: &str = "settings.json";
const TERMS_FILE: &str = "terms.json";
/// Account-delete breakpoint next to the keystore (see [`AccountDeleteMarker`]).
const ACCOUNT_DELETE_MARKER_FILE: &str = "account-delete.json";

/// Bounded wait for the storage fence on command paths. The longest holder is
/// a single in-flight write (one fsync), so a second is generous; on timeout
/// the caller skips its destructive work instead of stalling the UI thread
/// (design §5.4/§5.7).
const MAINTENANCE_LEASE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// `RunEvent::Exit` must not block on the fence: a timeout skips the cleanup
/// and the next startup sweep removes the leftovers (design §5.4). Only the
/// iOS exit path uses it (`RunEvent::Exit` → `handle_run_event`, lib.rs:281).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const EXIT_CLEANUP_LEASE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// Fail-closed cleanup (locked vault after a media command) is best effort too;
/// the kernel hook and the next lock already cleared the kernel temp.
const FAIL_CLOSED_LEASE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// Tri-state read of the account-delete breakpoint. `Suspicious` covers every
/// marker that exists but cannot be trusted (non-regular file, directory,
/// symlink, zero bytes, read failure, unparsable content, unknown state).
#[derive(Debug, PartialEq, Eq)]
enum AccountDeleteMarkerState {
    Missing,
    Suspicious,
    Valid(AccountDeleteMarker),
}

/// Result of the synchronous preflight: either the erase already happened
/// (local-only or offline), or the caller must attempt the server request.
enum AccountDeleteOutcome {
    Local(AccountDeleteResponse),
    Online(Arc<MessagingService>),
}

impl std::fmt::Debug for AccountDeleteOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Local(response) => f.debug_tuple("Local").field(response).finish(),
            Self::Online(_) => f.write_str("Online(<service>)"),
        }
    }
}
/// Hard-lock interval used until the settings store reports the persisted
/// value, in milliseconds. Derived from the contract default so the two never
/// drift.
const DEFAULT_HARD_LOCK_SETTING_MS: u64 = DEFAULT_AUTO_LOCK_MINUTES as u64 * 60_000;
/// How long the native cover stays up after a lock decision so the WebView can
/// paint its lock screen. Without it the previous page flashes on resume.
const LOCK_UI_SETTLE_MS: u64 = 300;
/// Unified shell → WebView AppState signals. Payload is always null; no
/// timestamp or boolean may be attached. `keel:app-active` is emitted only
/// after the foreground lock decision and its `app-locked`/`soft-locked`
/// event have been emitted.
pub(crate) const APP_ACTIVE_EVENT: &str = "keel:app-active";
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) const APP_BACKGROUND_EVENT: &str = "keel:app-background";
/// Per-process cap on automatic retries; manual cleanup is not limited.
/// Required by `docs/tech/cache-cleanup-design.md` §6.2 ("单个平台每进程
/// 最多重试 3 次，避免抖动").
const MAX_AUTOMATIC_CLEANUP_ATTEMPTS: u8 = 3;

fn all_cache_categories() -> Vec<CacheCategory> {
    vec![
        CacheCategory::ViewCache,
        CacheCategory::Thumbnails,
        CacheCategory::Logs,
        CacheCategory::OrphanTemp,
        CacheCategory::Other,
    ]
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Removes one whitelisted file; `true` when it is gone (absent counts as
/// gone). Logs no path.
fn remove_file_best_effort(path: &Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => {
            log_warn("account erase: a whitelisted data file could not be removed");
            false
        }
    }
}

/// Removes the kernel ciphertext store (`<secure>/media-objects`). Missing is
/// success, so the erase and its startup retry stay idempotent.
fn remove_media_objects_dir(data_dir: &Path) -> bool {
    match std::fs::remove_dir_all(data_dir.join(SECURE_DIR).join(MEDIA_OBJECTS_DIR)) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

/// Removes stale temp files with `prefix` and a `.tmp` suffix (for example
/// `.settings-<pid>-<n>.tmp`) from the secure directory. Regular files only:
/// directories and symlinks are left alone, and nothing is followed. Returns
/// the removal count and whether every match could be removed; a missing
/// directory counts as success.
fn remove_temp_files(secure: &Path, prefix: &str) -> (u32, bool) {
    let Ok(entries) = std::fs::read_dir(secure) else {
        return match secure.metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (0, true),
            _ => (0, false),
        };
    };
    let mut removed = 0u32;
    let mut all_removed = true;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !(name.starts_with(prefix) && name.ends_with(".tmp")) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            all_removed = false;
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        if remove_file_best_effort(&entry.path()) {
            removed += 1;
        } else {
            all_removed = false;
        }
    }
    (removed, all_removed)
}


fn database_measure(db_path: &Path) -> (u64, bool) {
    let mut bytes = 0u64;
    let mut precise = true;
    for path in [
        db_path.to_path_buf(),
        with_suffix(db_path, "-wal"),
        with_suffix(db_path, "-shm"),
    ] {
        match std::fs::metadata(&path) {
            Ok(metadata) => bytes = bytes.saturating_add(metadata.len()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => precise = false,
        }
    }
    (bytes, precise)
}

/// Merged stats: `viewCache` is kernel + `received/`; `orphanTemp` is the
/// startup-captured leftover list; `draftBytes` is runtime user data and never
/// enters `totalBytes`. The settings file and database stay user data, so
/// `secure/` is not counted as cache.
fn cache_stats_response(
    db_path: &Path,
    data_dir: &Path,
    orphans: &DraftOrphans,
    now_ms: u64,
) -> CacheStatsResponse {
    let kernel = cache_view_stats(db_path);
    let received = crate::media::cache::measure_received(data_dir);
    let drafts = crate::media::cache::measure_drafts(data_dir);
    let (database_bytes, database_precise) = database_measure(db_path);
    let (media_objects_bytes, media_precise) = cache_media_objects_bytes(db_path);
    let view_bytes = kernel.bytes.saturating_add(received.bytes);
    let view_files = kernel.files.saturating_add(received.files);
    let categories = all_cache_categories()
        .into_iter()
        .map(|id| {
            let (bytes, files) = if id == CacheCategory::ViewCache {
                (view_bytes, view_files)
            } else if id == CacheCategory::OrphanTemp {
                (orphans.bytes, orphans.files)
            } else {
                (0, 0)
            };
            CacheCategoryStats {
                id,
                bytes,
                file_count: Some(files),
            }
        })
        .collect();
    CacheStatsResponse {
        total_bytes: view_bytes.saturating_add(orphans.bytes),
        categories,
        user_data: CacheUserDataStats {
            database_bytes,
            media_objects_bytes,
            draft_bytes: drafts.bytes,
        },
        precise: kernel.precise
            && received.precise
            && drafts.precise
            && orphans.precise
            && database_precise
            && media_precise,
        measured_at: now_ms,
    }
}

fn dedupe_scopes(scopes: Vec<CacheCategory>) -> Vec<CacheCategory> {
    let mut deduped = Vec::with_capacity(scopes.len());
    for scope in scopes {
        if !deduped.contains(&scope) {
            deduped.push(scope);
        }
    }
    deduped
}

/// Whether a successful NewLogin build should sweep the WebView's browsing
/// data: only when a boundary was pending at peek time and the settings
/// snapshot used for `open_ready` selected the next-login message expiry.
fn should_clear_webkit_on_login(boundary_gen: u64, message_expiry_secs: Option<u64>) -> bool {
    boundary_gen != 0 && message_expiry_secs == Some(0)
}

/// Clears the requested classes once each. Classes are independent: a
/// failing class reports `ok = false` and keeps its bytes out of the total,
/// while the other classes still run.
fn cache_clear_response(
    lease: &Lease,
    db_path: &Path,
    data_dir: &Path,
    orphans: &mut DraftOrphans,
    scopes: Option<Vec<CacheCategory>>,
) -> Result<CacheClearResponse, CommandError> {
    let scopes = dedupe_scopes(scopes.unwrap_or_else(all_cache_categories));
    let wants_view = scopes.contains(&CacheCategory::ViewCache);
    let wants_orphans = scopes.contains(&CacheCategory::OrphanTemp);
    let (kernel_ok, kernel) = if wants_view {
        // The caller already holds the fence write side; the `*_locked`
        // variant takes the token instead of re-acquiring it (design §5.4).
        match cache_view_clear_locked(lease, db_path) {
            Ok(cleared) => (true, cleared),
            Err(_) => (false, CacheViewClear::default()),
        }
    } else {
        (true, CacheViewClear::default())
    };
    let received = if wants_view {
        crate::media::cache::clear_received(data_dir)
    } else {
        ClearOutcome {
            ok: true,
            ..ClearOutcome::default()
        }
    };
    let orphan_clear = if wants_orphans {
        crate::media::cache::clear_draft_orphans(data_dir, orphans)
    } else {
        ClearOutcome {
            ok: true,
            ..ClearOutcome::default()
        }
    };
    let mut results = Vec::with_capacity(scopes.len());
    for id in scopes {
        if id == CacheCategory::ViewCache {
            results.push(CacheCategoryResult {
                id,
                freed_bytes: kernel.freed_bytes.saturating_add(received.freed_bytes),
                file_count: kernel.files.saturating_add(received.files),
                ok: kernel_ok && received.ok,
            });
        } else if id == CacheCategory::OrphanTemp {
            results.push(CacheCategoryResult {
                id,
                freed_bytes: orphan_clear.freed_bytes,
                file_count: orphan_clear.files,
                ok: orphan_clear.ok,
            });
        } else {
            results.push(CacheCategoryResult {
                id,
                freed_bytes: 0,
                file_count: 0,
                ok: true,
            });
        }
    }
    let freed_bytes = results.iter().map(|result| result.freed_bytes).sum();
    Ok(CacheClearResponse {
        freed_bytes,
        results,
        skipped_active: kernel
            .skipped_active
            .saturating_add(received.skipped_active),
    })
}

/// A persistence failure can leave the session locked without going through
/// `lock_with_transition`, so the shell has no transition reason to report.
/// The contract has no persistence-failure variant; this reuses the same
/// fallback the Android shell uses for unexpected locks.
const WRITE_FAILURE_LOCK_REASON: VaultLockReason = VaultLockReason::Manual;

/// Screen-guard reason bits: the guard is up while any bit is set.
pub(crate) const PREVIEW_MNEMONIC: u8 = 1 << 0;
pub(crate) const PREVIEW_EXPORT: u8 = 1 << 1;

/// Deterministic receive-cache name: repeated views of one object overwrite
/// the same file instead of accumulating copies. The kernel validates media
/// ids as ASCII alphanumeric/`-`/`_`; anything else is replaced defensively.
/// Shares the extension mapping and sanitizer with the expiry cleanup so the
/// two can never drift.
fn received_file_name(media_id: &str, mime: &str) -> String {
    let safe = crate::media::safe_media_component(media_id);
    format!("received-{safe}.{}", crate::media::mime_extension(mime))
}

/// Mirrors the Android shell: argument errors must win over a missing data
/// directory, so this runs before `session()`.
fn validate_init(locale: &str, app_version: &str) -> Result<(), CommandError> {
    let locale_ok = !locale.is_empty()
        && locale.len() <= 35
        && locale
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    let version_ok = !app_version.is_empty()
        && app_version.len() <= 64
        && !app_version.chars().any(char::is_control);
    if locale_ok && version_ok {
        Ok(())
    } else {
        Err(error::invalid_input())
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// The shell links no logger crate; [`crate::log::log_line`] reaches the
/// device log on iOS and stderr on host builds. Callers must never pass
/// passwords, mnemonics or other secrets.
pub(crate) fn log_warn(message: &str) {
    crate::log::log_line(&format!("keel: {message}"));
}

/// Serializes the shell commands that can create, replace or delete the iOS
/// biometric Keychain item. Two enables both sample `was_enabled` before either
/// persists; without this gate one can clear the item while the other is about
/// to save a blob referencing the credential it just deleted.
struct BioOpsGate {
    busy: Mutex<bool>,
    ready: Condvar,
}

impl BioOpsGate {
    fn new() -> Self {
        Self {
            busy: Mutex::new(false),
            ready: Condvar::new(),
        }
    }

    /// Blocks the calling thread until the gate is free. Callers acquire this
    /// on the blocking pool so waiting for a system prompt never parks an async
    /// runtime worker.
    fn acquire(self: &Arc<Self>) -> BioOpsPermit {
        let mut busy = lock(&self.busy);
        while *busy {
            busy = match self.ready.wait(busy) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
        *busy = true;
        BioOpsPermit {
            gate: Arc::clone(self),
        }
    }
}

impl Default for BioOpsGate {
    fn default() -> Self {
        Self::new()
    }
}

/// Owned permit whose `Drop` releases the gate even when a command future is
/// cancelled while waiting for the biometric prompt.
struct BioOpsPermit {
    gate: Arc<BioOpsGate>,
}

impl Drop for BioOpsPermit {
    fn drop(&mut self) {
        *lock(&self.gate.busy) = false;
        self.gate.ready.notify_one();
    }
}

/// Where lock-state events go. Production forwards them to the Tauri app;
/// tests record them without a runtime.
pub trait EventSink: Send + Sync {
    fn emit_app_locked(&self, payload: AppLockedPayload);
    fn emit_soft_locked(&self, payload: SoftLockedPayload);
    fn emit_bio_invalidated(&self, payload: BioInvalidatedPayload);
    /// Production implementations store the app handle; tests ignore it.
    fn set_app(&self, _app: tauri::AppHandle) {}
}

/// Production [`EventSink`]: emits to the WebView once the app is attached.
pub struct TauriEventSink {
    app: OnceLock<tauri::AppHandle>,
}

impl EventSink for TauriEventSink {
    fn emit_app_locked(&self, payload: AppLockedPayload) {
        // One line per vault lock; the reason enum is the only source. A
        // screen lock is the background boundary on iOS.
        let source = match payload.reason {
            VaultLockReason::Manual => "manual",
            VaultLockReason::Timeout => "timeout",
            VaultLockReason::Background => "background",
            VaultLockReason::ScreenLock => "background",
            _ => "background",
        };
        crate::log::log_line(&format!("vault.lock source={source}"));
        if let Some(app) = self.app.get() {
            let _ = app.emit(APP_LOCKED_EVENT, payload);
        }
    }

    fn emit_soft_locked(&self, payload: SoftLockedPayload) {
        crate::log::log_line("vault.lock source=soft");
        if let Some(app) = self.app.get() {
            let _ = app.emit(SOFT_LOCKED_EVENT, payload);
        }
    }

    fn emit_bio_invalidated(&self, payload: BioInvalidatedPayload) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(BIO_INVALIDATED_EVENT, payload);
        }
    }

    fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }
}

/// Turns kernel messaging events into Tauri events. `emit` is a wake-up
/// signal only and must never block the messaging loop; the WebView refetches
/// state on receipt. `messages-expired` is emitted first (so the WebView drops
/// references), then received copies are unlinked on a background thread.
pub struct TauriMessagingSink {
    app: OnceLock<tauri::AppHandle>,
    data_dir: Option<PathBuf>,
    received_locks: Arc<crate::media::ReceivedLocks>,
    /// Back-reference to the owning core so a kernel
    /// `SessionUpdated{logged_in:false}` can raise a pending login boundary
    /// and stop the WS supervisor without locking `messaging` or touching the
    /// database (the kernel may emit while it holds the shell's messaging
    /// lock, e.g. during `erase_local_data`). Weak avoids an Arc cycle.
    boundary: OnceLock<std::sync::Weak<CoreInner>>,
    #[cfg(test)]
    recorded: Mutex<Vec<MessagingEvent>>,
}

impl TauriMessagingSink {
    fn new(data_dir: Option<PathBuf>, received_locks: Arc<crate::media::ReceivedLocks>) -> Self {
        Self {
            app: OnceLock::new(),
            data_dir,
            received_locks,
            boundary: OnceLock::new(),
            #[cfg(test)]
            recorded: Mutex::new(Vec::new()),
        }
    }

    fn attach_boundary(self: &Arc<Self>, inner: &Arc<CoreInner>) {
        let _ = self.boundary.set(Arc::downgrade(inner));
    }

    fn notify_session_ended(&self) {
        if let Some(inner) = self.boundary.get().and_then(std::sync::Weak::upgrade) {
            inner.on_session_invalidated();
        }
    }

    #[cfg(test)]
    fn recorded_events(&self) -> Vec<MessagingEvent> {
        lock(&self.recorded).clone()
    }

    #[cfg(test)]
    fn clear_recorded_events(&self) {
        lock(&self.recorded).clear();
    }

    fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    fn emit_app<T: serde::Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(event, payload);
        }
    }

    fn schedule_received_cleanup(&self, media_ids: Vec<String>) {
        if media_ids.is_empty() {
            return;
        }
        let Some(data_dir) = self.data_dir.clone() else {
            return;
        };
        let locks = Arc::clone(&self.received_locks);
        let _ = std::thread::Builder::new()
            .name("received-expiry-cleanup".to_owned())
            .spawn(move || {
                let _removed =
                    crate::media::cleanup_received_media_ids(&data_dir, &locks, &media_ids);
            });
    }

    fn deliver_expired<E>(
        &self,
        event_name: &str,
        payload: MessagesExpiredPayload,
        emit: E,
    ) -> tauri::Result<()>
    where
        E: FnOnce(&str, MessagesExpiredPayload) -> tauri::Result<()>,
    {
        let media_ids = payload.media_ids.clone();
        let result = emit(event_name, payload);
        self.schedule_received_cleanup(media_ids);
        result
    }
}

impl MessagingEventSink for TauriMessagingSink {
    fn emit(&self, event: MessagingEvent) {
        // A forced logout (WS terminal auth failure, refresh 401, credential
        // mismatch, explicit end_session/erase) is a login boundary. Raise the
        // generation and signal the supervisor to stop; never lock
        // `messaging` or close the DB here — the kernel emits while holding
        // that lock on the erase path. The stale slot is torn down by the
        // cache-hit defense on the next service access.
        if let MessagingEvent::SessionUpdated(payload) = &event {
            if !payload.logged_in {
                self.notify_session_ended();
            }
        }
        #[cfg(test)]
        lock(&self.recorded).push(event.clone());
        match event {
            MessagingEvent::MessageReceived(payload) => {
                self.emit_app(MESSAGE_RECEIVED_EVENT, payload)
            }
            MessagingEvent::RequestUpdated(payload) => {
                self.emit_app(REQUEST_UPDATED_EVENT, payload)
            }
            MessagingEvent::ReceiptUpdated(payload) => {
                self.emit_app(RECEIPT_UPDATED_EVENT, payload)
            }
            MessagingEvent::RelationUpdated(payload) => {
                self.emit_app(RELATION_UPDATED_EVENT, payload)
            }
            MessagingEvent::SessionUpdated(payload) => {
                self.emit_app(SESSION_UPDATED_EVENT, payload)
            }
            MessagingEvent::ConnectionError(payload) => {
                self.emit_app(CONNECTION_ERROR_EVENT, payload)
            }
            MessagingEvent::WsStatus(payload) => self.emit_app(WS_STATUS_EVENT, payload),
            MessagingEvent::MediaUploadProgress(payload) => {
                self.emit_app(MEDIA_UPLOAD_PROGRESS_EVENT, payload)
            }
            MessagingEvent::MediaDownloadProgress(payload) => {
                self.emit_app(MEDIA_DOWNLOAD_PROGRESS_EVENT, payload)
            }
            MessagingEvent::MessagesExpired(payload) => {
                let _ = self.deliver_expired(MESSAGES_EXPIRED_EVENT, payload, |name, payload| {
                    match self.app.get() {
                        Some(app) => app.emit(name, payload),
                        None => Ok(()),
                    }
                });
            }
            // `MessagingEvent` is non-exhaustive; unknown variants carry no
            // contract event and are dropped rather than guessed.
            _ => {}
        }
    }
}

/// The running WS supervisor for the current messaging generation.
struct MessagingWs {
    shutdown: watch::Sender<bool>,
    /// Detached on stop; the task exits once it observes `shutdown == true`.
    _task: tauri::async_runtime::JoinHandle<()>,
}

/// Whether the slot's supervisor task has already ended. The task's own
/// cleanup only clears the slot it started under, so a start that lands
/// between the task ending and that cleanup must replace it by liveness, not
/// by slot occupancy.
fn supervisor_finished(ws: &MessagingWs) -> bool {
    ws._task.inner().is_finished()
}

/// Test-only transport/token/WS injection used to exercise the real shell
/// command paths (`session_login`/`session_logout`/messaging commands) without
/// touching the network.
#[cfg(test)]
struct TestMessagingPorts {
    http: Arc<dyn HttpTransport>,
    tokens: Arc<dyn keel_session::messaging::tokens::RefreshTokenStore>,
    ws: Option<Arc<dyn keel_session::messaging::ws::conn::WsConnector>>,
}

/// Shared kernel state owned by the Tauri app.
struct CoreInner {
    /// Platform primitive shared with [`IosSessionEnv`]; the session uses it
    /// for Keychain deletion during a duress wipe.
    platform: Arc<IosPlatform>,
    /// Lifecycle clock; iOS samples sleep-inclusive monotonic time.
    clock: Arc<dyn Clock>,
    /// Debug-only sampling offset; process-local and never persisted.
    #[cfg(debug_assertions)]
    debug_offset_ms: AtomicI64,
    /// Lock-state event sink (the only emitter of `app-locked`/`soft-locked`).
    events: Arc<dyn EventSink>,
    /// Tauri handle retained for shell-initiated AppState replay on page load
    /// and `core_init` completion.
    app: OnceLock<tauri::AppHandle>,
    /// Resolved once at setup. A failure here makes every command fail closed
    /// with `INTERNAL` instead of panicking.
    data_dir: Result<PathBuf, PlatformError>,
    /// Storage fence created by the shell before [`CoreState::new`] and shared
    /// with every messaging generation (design §5.7). Destructive shell
    /// segments take its write side; the handle outlives the service slot.
    gate: Arc<StorageGate>,
    /// Command semantics shared with the other shells; built lazily because
    /// construction needs the data directory.
    session: OnceLock<Arc<VaultSession>>,
    /// Messaging service, rebuilt after every lock: the kernel lock hook closes
    /// its database permanently, so a locked instance is only usable for reads
    /// that already fail closed. Shell-local mutex: the kernel lock hook never
    /// takes it, so construction may call into the vault while it is held.
    messaging: Mutex<Option<Arc<MessagingService>>>,
    /// Settings file store, built lazily on the first settings command. A
    /// failed open leaves it empty so the next command retries.
    settings_store: Mutex<Option<Arc<SettingsStore>>>,
    /// Terms acceptance record, built lazily beside the settings file.
    terms_store: Mutex<Option<Arc<TermsStore>>>,
    /// Draft leftovers captured synchronously before the first paint; only
    /// these may be removed as `orphanTemp`.
    startup_orphans: Mutex<DraftOrphans>,
    /// Serializes automatic/startup cleanup so a background pass and a
    /// foreground due-check never interleave their deletes.
    cleanup_ops: Mutex<()>,
    /// Serializes account-erase attempts; a second call must never interleave
    /// with an erase that is still removing files.
    erase_ops: Mutex<()>,
    /// Set when an erase left residue behind in this process. While set no
    /// new vault may be created or imported; only a complete erase (or the
    /// next startup's residual cleanup) clears the block.
    erase_failed: AtomicBool,
    /// Failed automatic attempts in this process; resets on success.
    cleanup_attempts: AtomicU8,
    /// WS supervisor for the current messaging generation; a rebuilt service
    /// gets a fresh one. Stopped on lock, logout and suspend.
    ws: Mutex<Option<MessagingWs>>,
    /// Login-boundary generation (NL-2, design §4.4): 0 means no boundary is
    /// pending; non-zero is a pending generation. Starts at 1 per process;
    /// logout success, forced session invalidation, erase and import raise a
    /// fresh generation; hard/soft locks, lifecycle transitions and transient
    /// network failures leave it untouched. Consumed only by a successful
    /// `open_ready(NewLogin)` whose peeked generation is still current (CAS).
    login_boundary_gen: AtomicU64,
    /// Kernel messaging events → Tauri events.
    messaging_events: Arc<TauriMessagingSink>,
    /// Per-media lock shared by adopt and expiry received cleanup.
    received_locks: Arc<crate::media::ReceivedLocks>,
    /// Timestamp of the first background event in the current interval.
    background_at_ms: Mutex<Option<u64>>,
    /// Whether a soft lock is currently announced. Suppresses duplicates.
    soft_locked: AtomicBool,
    /// Hard-lock interval in milliseconds, mirrored from the settings file on
    /// every open and update so a resume decides without waiting on the store.
    hard_lock_ms: AtomicU64,
    /// Screen-guard reasons currently on screen (bit set per reason). The
    /// session owns any preview entropy; these bits only keep the guard up
    /// while a secret is painted. Cleared wherever that secret goes away.
    preview_reasons: AtomicU8,
    /// Serializes lock transitions with init's soft-lock re-assert, so a hard
    /// lock's reset cannot be undone by a stale announcement.
    lock_ops: Mutex<()>,
    /// Serializes every kernel push/HTTP sync and explicit push transition.
    /// Platform permission prompting/intent landing for explicit enable runs
    /// before this lock so an explicit disable can cancel an in-flight prompt;
    /// the kernel-facing part (including the disable landing and unregister)
    /// runs under it so enable/disable POSTs stay ordered.
    push_lock: Arc<AsyncMutex<()>>,
    /// Bumped by an explicit disable (under `push_lock`) and by erase/duress/
    /// residual reset; a pending explicit enable compares it after its
    /// permission prompt and skips the kernel enable path when a close won.
    push_close_gen: AtomicU64,
    /// Serializes biometric key lifecycle commands (enable, disable and unlock)
    /// across the system prompt.
    bio_ops: Arc<BioOpsGate>,
    /// Whether the UI has been told the vault is locked. Suppresses duplicate
    /// `app-locked` events (for example a write failure after a normal lock),
    /// and is cleared once the vault is observed unlocked.
    app_locked_reported: AtomicBool,
    /// Authoritative native AppState (false = background). Starts fail-closed
    /// background and flips active only after the foreground lock decision and
    /// its lock event have completed, so `app_state_get` can replay the truth
    /// to a WebView whose listeners attached after the native notification.
    app_active: AtomicBool,
    /// Test-only override for [`soft_lock_gate`](Self::soft_lock_gate); the
    /// production gate stays closed until biometric enrollment (B1) lands.
    #[cfg(test)]
    soft_lock_gate_override: AtomicBool,
    /// Test-only failure injection for [`lock_with_reason`](Self::lock_with_reason).
    #[cfg(test)]
    lock_failure_override: AtomicBool,
    /// Test-only trace of foreground screen-guard hold settlement.
    #[cfg(test)]
    cover_actions: Mutex<Vec<&'static str>>,
    /// Test-only ports overriding the production HTTP/token/WS construction.
    #[cfg(test)]
    test_messaging_ports: Mutex<Option<TestMessagingPorts>>,
    /// Test-only trace of every `open_ready` call's login boundary.
    #[cfg(test)]
    open_ready_calls: Mutex<Vec<LoginBoundary>>,
    /// Test-only hook run between a successful `open_ready` and the
    /// generation CAS, for deterministic race tests.
    #[cfg(test)]
    after_ready_before_cas: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Test-only trace of every best-effort WebView browsing-data clear reason.
    #[cfg(test)]
    webview_clear_calls: Mutex<Vec<&'static str>>,
}

/// Shared core state owned by the Tauri app.
#[derive(Clone)]
pub struct CoreState {
    inner: Arc<CoreInner>,
}

/// Applies a logout outcome. Only a successful kernel logout tears down the
/// session: a failed token clear keeps the session (the kernel returns
/// INTERNAL) so a retry must find messaging, its DB and its WS still running.
fn finish_session_logout(
    result: Result<SessionLogoutResponse, CommandError>,
    on_success: impl FnOnce(),
) -> Result<SessionLogoutResponse, CommandError> {
    match result {
        Ok(response) => {
            on_success();
            Ok(response)
        }
        Err(error) => Err(error),
    }
}

impl CoreState {
    /// `gate` must be the process-wide fence for `data_dir`, created by the
    /// caller *before* this (design §5.7): the startup residual cleanup and
    /// every later lazy build share the same lock and epoch.
    pub fn new(data_dir: Result<PathBuf, PlatformError>, gate: Arc<StorageGate>) -> Self {
        // Forward shared-kernel log lines to the device log before any kernel
        // service can be built; the one-time guard keeps repeated state
        // construction (tests included) idempotent.
        crate::log::install_kernel_sink();
        let clock: Arc<dyn Clock> = Arc::new(PlatformClock::new());
        let events: Arc<dyn EventSink> = Arc::new(TauriEventSink {
            app: OnceLock::new(),
        });
        let received_locks = Arc::new(crate::media::ReceivedLocks::new());
        let sink_data_dir = data_dir.as_ref().ok().cloned();
        let messaging_events = Arc::new(TauriMessagingSink::new(
            sink_data_dir,
            Arc::clone(&received_locks),
        ));
        let inner = Arc::new(CoreInner {
            // `IosPlatform` exposes `Default` as its constructor.
            platform: Arc::new(IosPlatform::default()),
            clock,
            #[cfg(debug_assertions)]
            debug_offset_ms: AtomicI64::new(0),
            events,
            app: OnceLock::new(),
            data_dir,
            gate,
            session: OnceLock::new(),
            messaging: Mutex::new(None),
            settings_store: Mutex::new(None),
            terms_store: Mutex::new(None),
            startup_orphans: Mutex::new(DraftOrphans::default()),
            cleanup_ops: Mutex::new(()),
            erase_ops: Mutex::new(()),
            erase_failed: AtomicBool::new(false),
            cleanup_attempts: AtomicU8::new(0),
            ws: Mutex::new(None),
            login_boundary_gen: AtomicU64::new(1),
            messaging_events: Arc::clone(&messaging_events),
            received_locks,
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            hard_lock_ms: AtomicU64::new(DEFAULT_HARD_LOCK_SETTING_MS),
            preview_reasons: AtomicU8::new(0),
            lock_ops: Mutex::new(()),
            push_lock: Arc::new(AsyncMutex::new(())),
            push_close_gen: AtomicU64::new(0),
            bio_ops: Arc::new(BioOpsGate::new()),
            app_locked_reported: AtomicBool::new(false),
            app_active: AtomicBool::new(false),
            #[cfg(test)]
            soft_lock_gate_override: AtomicBool::new(false),
            #[cfg(test)]
            lock_failure_override: AtomicBool::new(false),
            #[cfg(test)]
            cover_actions: Mutex::new(Vec::new()),
            #[cfg(test)]
            test_messaging_ports: Mutex::new(None),
            #[cfg(test)]
            open_ready_calls: Mutex::new(Vec::new()),
            #[cfg(test)]
            after_ready_before_cas: Mutex::new(None),
            #[cfg(test)]
            webview_clear_calls: Mutex::new(Vec::new()),
        });
        messaging_events.attach_boundary(&inner);
        let guard_inner = Arc::downgrade(&inner);
        inner.platform.set_push_enable_guard(Arc::new(move || {
            guard_inner.upgrade().is_some_and(|inner| {
                inner.is_unlocked()
                    && !inner.vault_wiped()
                    && !inner.erase_failed.load(Ordering::SeqCst)
            })
        }));
        Self { inner }
    }

    pub fn attach_app(&self, app: tauri::AppHandle) {
        let _ = self.inner.app.set(app.clone());
        self.inner.events.set_app(app.clone());
        self.inner.messaging_events.set_app(app);
    }

    /// Data directory for the shell media commands. A setup failure stays a
    /// failure here so every media command fails closed with `INTERNAL`.
    pub fn media_data_dir(&self) -> Result<PathBuf, CommandError> {
        match &self.inner.data_dir {
            Ok(dir) => Ok(dir.clone()),
            Err(_) => Err(error::internal()),
        }
    }

    /// App data root for shell-owned state files (for example the purchases
    /// pending-membership store). Fails closed with `INTERNAL` like media.
    pub fn app_data_dir(&self) -> Result<PathBuf, CommandError> {
        match &self.inner.data_dir {
            Ok(dir) => Ok(dir.clone()),
            Err(_) => Err(error::internal()),
        }
    }

    /// Tauri handle once attached by shell setup, used by P5 purchase
    /// notifications to wake the WebView for pending StoreKit drains.
    pub(crate) fn app_handle(&self) -> Option<tauri::AppHandle> {
        self.inner.app.get().cloned()
    }

    /// Read-only accessor for the process-wide fence: it clones the existing
    /// `inner.gate` and never constructs a gate. Shell media writers stage
    /// drafts under this same instance (design §5.3④); a second gate over the
    /// directory would split the epoch and latch.
    pub fn storage_gate(&self) -> Arc<StorageGate> {
        Arc::clone(&self.inner.gate)
    }

    pub fn vault_unlocked(&self) -> bool {
        self.inner.is_unlocked()
    }

    /// StoreKit network entry points need an unlocked vault and the P0 network
    /// gate open; both failures are fail-closed codes (`VAULT_LOCKED` /
    /// `NETWORK`).
    pub fn ensure_purchases_available(&self) -> Result<(), CommandError> {
        self.ensure_unlocked()?;
        let session = self.inner.session()?;
        session.network_gate().require_enabled()
    }

    /// Fails closed after a media command that finished while the vault
    /// locked: wipe the shell's drafts and received copies again and report
    /// VAULT_LOCKED. The kernel temp dir is cleared by the kernel lock hook.
    pub fn guard_unlocked<T>(&self, result: Result<T, CommandError>) -> Result<T, CommandError> {
        self.ensure_unlocked()?;
        result
    }

    /// Pre-check for commands that open a system sheet or start the recorder:
    /// a locked vault must not allow either before the command runs. The
    /// cleanup is a fail-closed destructive segment, so it takes the fence
    /// write side (bounded); a busy fence skips the sweep rather than stalling
    /// the command (design §5.4).
    pub fn ensure_unlocked(&self) -> Result<(), CommandError> {
        if self.vault_unlocked() {
            Ok(())
        } else {
            self.inner.cleanup_shell_media_fail_closed();
            Err(CommandError::new(ErrorCode::VaultLocked))
        }
    }

    /// `RunEvent::Exit` cleanup: bounded fence wait, then shell media plus the
    /// kernel view cache. A timeout skips the work; the next startup sweep
    /// removes whatever an interrupted session left behind (design §5.4).
    /// Only the iOS exit path uses it (`RunEvent::Exit` → `handle_run_event`,
    /// lib.rs:281).
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub fn exit_cleanup(&self) {
        self.inner.exit_cleanup();
    }

    /// A plaintext upload source must be a draft the shell itself staged in
    /// `drafts/`; `received/` holds display copies of decrypted downloads and
    /// must never be re-uploaded.
    fn check_media_handle(&self, source: &MediaPlaintextSource) -> Result<(), CommandError> {
        let MediaPlaintextSource::Handle { handle, .. } = source else {
            return Ok(());
        };
        let dir = crate::media::drafts_dir(&self.media_data_dir()?);
        std::fs::create_dir_all(&dir).map_err(|_| error::internal())?;
        let base = std::fs::canonicalize(&dir).map_err(|_| error::internal())?;
        let path = std::fs::canonicalize(handle).map_err(|_| error::invalid_input())?;
        // `Path::starts_with` compares whole components, so a sibling such as
        // `media-tmp-other` cannot pass.
        if path != base && path.starts_with(&base) {
            Ok(())
        } else {
            Err(error::invalid_input())
        }
    }

    pub async fn media_upload(
        &self,
        request: MediaUploadRequest,
    ) -> Result<MediaUploadResponse, CommandError> {
        let result = async {
            // Build the service first: it creates the kernel media dirs, so a
            // first command cannot be rejected for a missing base directory.
            let service = self.inner.messaging()?;
            self.check_media_handle(&request.plaintext)?;
            service.media_upload(request).await
        }
        .await;
        self.guard_unlocked(result)
    }

    pub async fn media_download(
        &self,
        request: MediaDownloadRequest,
    ) -> Result<MediaDownloadResponse, CommandError> {
        let result = async {
            // Capture the storage epoch before the kernel decrypts: the adopt
            // below re-checks it, so a lock or erase that won the race leaves
            // no plaintext in `received/` (design §5.3④).
            let expected = self.inner.capture_storage_epoch()?;
            let service = self.inner.messaging()?;
            let mut response = service.media_download(request).await?;
            self.adopt_downloaded(&mut response, expected, &service)?;
            Ok(response)
        }
        .await;
        self.guard_unlocked(result)
    }

    /// Moves a decrypted download out of the kernel's handle map into the
    /// shell subtree (design §5.3④/§6.4). The whole adopt holds the per-media
    /// received lock shared with expiry unlink, takes the fence read side and
    /// re-checks the epoch captured before the download, then calls the
    /// kernel's read-only `confirm_media_alive_for_shell` under that outer
    /// guard. A tombstoned/expired media abandons without writing (removing
    /// any old target): unlink-first makes confirm fail, adopt-first lets the
    /// queued unlink remove the materialized file. Only after confirm succeeds
    /// is the staged copy written and renamed into `received/`.
    fn adopt_downloaded(
        &self,
        response: &mut MediaDownloadResponse,
        expected_epoch: u64,
        service: &MessagingService,
    ) -> Result<(), CommandError> {
        self.adopt_downloaded_with(response, expected_epoch, |media_id, epoch| {
            service.confirm_media_alive_for_shell(media_id, epoch)
        })
    }

    fn adopt_downloaded_with<F>(
        &self,
        response: &mut MediaDownloadResponse,
        expected_epoch: u64,
        confirm: F,
    ) -> Result<(), CommandError>
    where
        F: FnOnce(&str, u64) -> Result<(), CommandError>,
    {
        let MediaPayload::Handle { handle } = &response.payload else {
            return Ok(());
        };
        let source = PathBuf::from(handle);
        let media_id = response.media_id.clone();
        let received_lock = self.inner.received_locks.lock_for(&media_id);
        let _received = received_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = crate::media::received_dir(&self.media_data_dir()?);
        let name = received_file_name(&media_id, &response.meta.mime);
        let target = dir.join(&name);
        // Staging keeps the final name invisible until the epoch check passed.
        // It is a top-level file, so every received cleanup (clear, lock,
        // erase) removes it like any other regenerable copy.
        let staged = dir.join(format!(".stage-{name}"));
        let guard = match self.inner.gate.read() {
            Ok(guard) => guard,
            Err(_) => {
                let _ = std::fs::remove_file(&staged);
                let _ = std::fs::remove_file(&target);
                return Err(error::internal());
            }
        };
        if guard.check_epoch(expected_epoch).is_err() {
            let _ = std::fs::remove_file(&staged);
            let _ = std::fs::remove_file(&target);
            log_warn("media adopt discarded: storage epoch moved during download");
            return Err(error::internal());
        }
        if let Err(error) = confirm(&media_id, expected_epoch) {
            let _ = std::fs::remove_file(&staged);
            let _ = std::fs::remove_file(&target);
            return Err(error);
        }
        if std::fs::create_dir_all(&dir).is_err() {
            let _ = std::fs::remove_file(&staged);
            let _ = std::fs::remove_file(&target);
            return Err(error::internal());
        }
        if std::fs::copy(&source, &staged).is_err() {
            let _ = std::fs::remove_file(&staged);
            let _ = std::fs::remove_file(&target);
            return Err(error::internal());
        }
        // A cache clear racing this command must not remove the file while it
        // is being materialized; the viewer re-downloads if it goes later.
        crate::media::cache::mark_received_active(&target);
        let result = (|| {
            // Overwrite the previous view of this object (rename replaces it).
            if std::fs::rename(&staged, &target).is_err() {
                // The staging copy is gone (a cleanup swept it mid-flight):
                // materialize straight from the kernel handle under the same
                // guard instead of failing the view.
                std::fs::copy(&source, &target).map_err(|_| error::internal())?;
                let _ = std::fs::remove_file(&staged);
            }
            // A received copy that cannot be protected must not reach the
            // WebView: delete it and fail closed rather than serving an
            // unprotected file.
            if crate::storage::set_file_protection_complete(&target).is_err() {
                let _ = std::fs::remove_file(&target);
                return Err(error::internal());
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&target);
            let _ = std::fs::remove_file(&staged);
        }
        crate::media::cache::mark_received_idle(&target);
        drop(guard);
        result?;
        // The kernel handle was consumed by the copy; drop the temp original.
        let _ = std::fs::remove_file(&source);
        response.payload = MediaPayload::Handle {
            handle: target.to_string_lossy().into_owned(),
        };
        Ok(())
    }

    pub async fn media_ack(
        &self,
        request: MediaAckRequest,
    ) -> Result<MediaAckResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.media_ack(request).await
    }

    pub fn media_cancel(
        &self,
        request: MediaCancelRequest,
    ) -> Result<MediaCancelResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.media_cancel(request)
    }

    /// Discards unfinished drafts. The command entry takes the storage lease
    /// before `cleanup_ops` (design §5.4); the fence work runs off the async
    /// runtime like every other blocking command.
    pub async fn media_cleanup_temp(&self) -> Result<u32, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.media_cleanup_temp())
            .await
            .map_err(|_| error::internal())?
    }

    /// Takes the biometric-key lifecycle gate without blocking an async worker.
    /// The returned permit is held across the whole command, including the
    /// system prompt and the blocking finish step.
    async fn acquire_bio_permit(&self) -> Result<BioOpsPermit, CommandError> {
        let gate = Arc::clone(&self.inner.bio_ops);
        tauri::async_runtime::spawn_blocking(move || gate.acquire())
            .await
            .map_err(|_| error::internal())
    }

    /// Shifts the sampling clock only; never touches vault, preview or flags.
    #[cfg(debug_assertions)]
    pub fn advance_debug_clock(&self, ms: i64) {
        self.inner.advance_debug_clock(ms);
    }

    /// Read-only biometric availability for the permission center.
    /// `canEvaluatePolicy` never prompts.
    pub fn permission_biometric(&self) -> BioStatus {
        BiometricVault::status(&*self.inner.platform)
    }

    /// Current authoritative AppState label for the shell-internal replay
    /// query (`app_state_get`). Starts fail-closed `background`.
    pub(crate) fn current_app_state(&self) -> &'static str {
        self.inner.app_state_name()
    }

    /// Replays the current authoritative AppState to the WebView as exactly
    /// one of the two allowed events (null payload). Used on page load,
    /// `core_init` completion and JS subscription-ready query so a cold start
    /// whose native `didBecomeActive` fired before listeners attached still
    /// converges.
    pub(crate) fn replay_current_app_state(&self) {
        if let Some(app) = self.inner.app.get() {
            self.inner.replay_current_app_state_to(app);
        }
    }

    pub(crate) fn replay_current_app_state_to(&self, app: &tauri::AppHandle) {
        self.inner.replay_current_app_state_to(app);
    }

    /// Syncs the shell's authoritative state from UIKit once observers are
    /// installed, closing the launch race where `didBecomeActive` fired before
    /// the main-queue install block ran. No lock decision is due on launch
    /// (there is no background interval yet).
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) fn sync_native_initial_state(&self, active: bool) {
        self.inner.set_app_active(active);
    }

    /// Native `UIApplicationWillResignActiveNotification` handler. Fails
    /// closed to background before emitting `keel:app-background`, then runs
    /// the background lifecycle bridge / fail-closed lock.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) fn handle_native_will_resign_active(&self, app: tauri::AppHandle) {
        crate::purchases::on_background();
        self.inner
            .handle_native_will_resign_active_with(|| {
                let _ = app.emit(APP_BACKGROUND_EVENT, ());
            });
    }

    /// Native `UIApplicationDidBecomeActiveNotification` handler. Claims the
    /// background timestamp on the notification thread, arms the cover hold,
    /// then completes the lock decision, flips the authoritative AppState
    /// active and emits `keel:app-active` only after the decision's lock event
    /// (`app-locked`/`soft-locked`) has been emitted. An unavailable lifecycle
    /// clock fails closed with a background lock before reporting active; a
    /// failed lock decision suppresses `keel:app-active` and keeps the state
    /// fail-closed background.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) fn handle_native_became_active(&self, app: tauri::AppHandle) {
        let inner = Arc::clone(&self.inner);
        inner.handle_native_became_active_with(move || {
            let _ = app.emit(APP_ACTIVE_EVENT, ());
        });
        // Returning to the foreground replays any staged membership
        // submissions once the vault/network are usable.
        crate::purchases::request_replay(self.clone());
    }

    /// Opens the P0 network gate. The shared UI calls it once Home is on
    /// screen; init, onboarding and the locked state never reach the network.
    pub async fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        // The gate check takes the vault lock (keystore load on a cold call),
        // so keep it off the async runtime like the other blocking commands.
        let inner = self.inner.clone();
        let response = tauri::async_runtime::spawn_blocking(move || inner.network_enable())
            .await
            .map_err(|_| error::internal())??;
        if response.enabled {
            self.inner.resume_messaging();
            // Gate just opened: retry any pending unregister first, then the
            // idempotent registration sync while every condition holds. Run it
            // off the command path so the gate-open response never waits on
            // push HTTP; the push lock keeps it ordered with explicit commands.
            if let Ok(service) = self.inner.messaging() {
                let push_lock = Arc::clone(&self.inner.push_lock);
                let inner = Arc::clone(&self.inner);
                tauri::async_runtime::spawn(async move {
                    let _guard = push_lock.lock().await;
                    inner.settle_late_push_enable();
                    service.sync_push_registration().await;
                });
            }
            // The gate just opened; replay any membership submission staged
            // while it was closed.
            crate::purchases::request_replay(self.clone());
        }
        Ok(response)
    }

    /// Mirrors Android: blocking work runs off the async runtime.
    pub async fn init(
        &self,
        locale: String,
        app_version: String,
    ) -> Result<CoreInitResponse, CommandError> {
        let inner = self.inner.clone();
        let response = tauri::async_runtime::spawn_blocking(move || inner.init(&locale, &app_version))
            .await
            .map_err(|_| error::internal())??;
        // JS init is ready: force-replay the authoritative AppState so a cold
        // start that missed the native signal converges without waiting for
        // the next background/foreground cycle.
        self.replay_current_app_state();
        Ok(response)
    }

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        let preview = self.inner.session()?.preview_mnemonic()?;
        // Set before the phrase reaches the UI so a captured screen is blocked
        // from the first frame the words are painted.
        self.inner
            .preview_reasons
            .fetch_or(PREVIEW_MNEMONIC, Ordering::SeqCst);
        crate::screen_guard::refresh();
        Ok(preview)
    }

    /// Whether any guarded secret is currently on screen; read by the screen
    /// guard on the main thread.
    pub fn is_previewing(&self) -> bool {
        self.inner.preview_reasons.load(Ordering::SeqCst) != 0
    }

    /// Idempotent: clears the stored preview entropy; a missing data directory
    /// is reported as `INTERNAL` like every other command. Only the mnemonic
    /// reason ends here, so an export screen keeps its guard up.
    pub fn cancel_preview(&self) -> Result<(), CommandError> {
        self.inner.session()?.cancel_preview();
        self.inner
            .preview_reasons
            .fetch_and(!PREVIEW_MNEMONIC, Ordering::SeqCst);
        crate::screen_guard::refresh();
        Ok(())
    }

    /// Idempotent: marks an export screen as showing a secret. The guard stays
    /// up until [`Self::secret_preview_end`].
    pub fn secret_preview_begin(&self) {
        self.inner
            .preview_reasons
            .fetch_or(PREVIEW_EXPORT, Ordering::SeqCst);
        crate::screen_guard::refresh();
    }

    /// Idempotent: ends only the export reason; a mnemonic preview keeps the
    /// guard up.
    pub fn secret_preview_end(&self) {
        self.inner
            .preview_reasons
            .fetch_and(!PREVIEW_EXPORT, Ordering::SeqCst);
        crate::screen_guard::refresh();
    }

    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        self.inner.session()?.validate_mnemonic(request)
    }

    pub async fn commit(
        &self,
        request: VaultCommitRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.commit(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.import(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn status(&self) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.vault_status())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn session_status(&self) -> Result<SessionStatus, CommandError> {
        // Locked with no cached service: report the locked shape without
        // opening the database. `open_ready` refuses a build behind a locked
        // vault, so this short-circuit is what keeps a lock-screen read from
        // creating storage (design §5.2).
        if !self.inner.is_unlocked() && lock(&self.inner.messaging).is_none() {
            return Ok(SessionStatus {
                address: None,
                logged_in: false,
                access_expires_at: None,
                refresh_expires_at: None,
                connection_error: None,
                connection: None,
            });
        }
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.session_status())
            .await
            .map_err(|_| error::internal())?
    }

    fn terms_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self
            .inner
            .data_dir
            .as_ref()
            .map_err(|_| error::internal())?;
        Ok(dir.join(SECURE_DIR).join(TERMS_FILE))
    }

    /// Builds the terms store on first use, beside the settings file. The
    /// kernel persists the record 0600 inside the protected `secure` directory.
    fn terms_store(&self) -> Result<Arc<TermsStore>, CommandError> {
        let mut guard = lock(&self.inner.terms_store);
        if let Some(store) = guard.as_ref() {
            return Ok(Arc::clone(store));
        }
        let store = Arc::new(TermsStore::open(self.terms_path()?)?);
        *guard = Some(Arc::clone(&store));
        Ok(store)
    }

    /// A keystore on disk means the vault predates the terms record: the
    /// kernel backfills the current version instead of re-prompting.
    fn vault_present(&self) -> bool {
        let Ok(dir) = self.inner.data_dir.as_ref() else {
            return false;
        };
        dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists()
    }

    /// Local terms-acceptance record; no network.
    pub fn terms_status(&self) -> Result<TermsStatus, CommandError> {
        let now = SystemClock::new().now_ms();
        Ok(self.terms_store()?.status(self.vault_present(), now))
    }

    /// Records acceptance of the current version. The kernel rejects any other
    /// version with `INVALID_INPUT` and a failed write with `INTERNAL`.
    pub fn terms_accept(&self, request: TermsAcceptRequest) -> Result<TermsStatus, CommandError> {
        let now = SystemClock::new().now_ms();
        self.terms_store()?.accept(request, now)
    }

    pub async fn session_login(&self) -> Result<SessionStatus, CommandError> {
        // A login (or account switch) invalidates any replay loop bound to the
        // previous session generation.
        crate::purchases::cancel_replay();
        let service = self.inner.messaging()?;
        let status = {
            // Kernel login syncs push registration internally; serialize it
            // with every other push command/sync.
            let _push_guard = self.inner.push_lock.lock().await;
            self.inner.settle_late_push_enable();
            service.session_login(SessionLoginRequest {}).await?
        };
        // Tokens are in place: start the supervisor for this generation.
        self.inner.start_messaging_ws(service);
        Ok(status)
    }

    pub async fn session_logout(&self) -> Result<SessionLogoutResponse, CommandError> {
        let service = self.inner.messaging()?;
        let outcome = {
            let _push_guard = self.inner.push_lock.lock().await;
            tauri::async_runtime::spawn_blocking(move || service.session_logout())
                .await
                .map_err(|_| error::internal())
                .and_then(|result| result)
        };
        let result =
            finish_session_logout(outcome, || self.inner.finish_successful_logout());
        if result.is_ok() {
            // Signing out ends the session but keeps the device's data: only
            // the regenerable received view cache goes, completed drafts stay.
            // A recording still in progress is cancelled and its partial file
            // discarded. The delete holds the fence write side (design §5.4,
            // logout row) so it cannot interleave with an erase or a build.
            if let Some(_lease) = self.inner.blocking_maintenance_lease("logout cleanup") {
                let _cleanup = lock(&self.inner.cleanup_ops);
                if let Ok(dir) = self.media_data_dir() {
                    crate::media::cleanup_received_best_effort(&dir);
                }
            }
            // Best effort outside the lease/cleanup guards: WebKit browsing
            // data is regenerable shell-side cache, so even a busy fence must
            // not skip it or block logout.
            self.inner.clear_webview_data("logout");
        }
        result
    }

    pub async fn directory_lookup(
        &self,
        request: DirectoryLookupRequest,
    ) -> Result<DirectoryLookupResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.directory_lookup(request).await
    }

    pub async fn message_send(
        &self,
        request: MessageSendRequest,
    ) -> Result<MessageSendResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.message_send(request).await
    }

    pub async fn message_retry(
        &self,
        request: MessageRetryRequest,
    ) -> Result<MessageRetryResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.message_retry(request).await
    }

    pub async fn message_ack(
        &self,
        request: MessageAckRequest,
    ) -> Result<MessageAckResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.message_ack(request).await
    }

    pub async fn message_list(
        &self,
        request: MessageListRequest,
    ) -> Result<MessageListResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.message_list(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn conversation_list(&self) -> Result<ConversationListResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.conversation_list())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn conversation_mark_read(
        &self,
        address: String,
    ) -> Result<ConversationMarkReadResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.conversation_mark_read(&address))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn sync_pull(
        &self,
        request: SyncPullRequest,
    ) -> Result<SyncPullResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.sync_pull(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn report_submit(
        &self,
        request: ReportSubmitRequest,
    ) -> Result<ReportSubmitResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.report_submit(request).await
    }

    pub async fn membership_status(&self) -> Result<MembershipStatus, CommandError> {
        let service = self.inner.messaging()?;
        service.membership_status().await
    }

    pub async fn membership_app_account_token(
        &self,
    ) -> Result<AppAccountTokenResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.membership_app_account_token().await
    }

    pub async fn membership_submit_appstore(
        &self,
        request: AppStoreVerifyRequest,
    ) -> Result<MembershipStatus, CommandError> {
        let service = self.inner.messaging()?;
        service.membership_submit_appstore(request).await
    }

    /// SHA-256 account tag for the currently logged-in session, or `None`
    /// while locked/logged out. Pending entries are filtered and replayed by
    /// this tag; the plaintext address never leaves the kernel/session.
    pub(crate) async fn current_account_tag(&self) -> Option<String> {
        let status = self.session_status().await.ok()?;
        if !status.logged_in {
            return None;
        }
        let session = self.inner.session().ok()?;
        let address = session.chat_address().ok()?;
        Some(keel_session::messaging::membership::account_tag(&address))
    }

    /// Read-only pending-membership summary for the current account. Store
    /// failures fail closed; no transaction id/address/token is returned.
    pub async fn purchases_pending_membership(
        &self,
    ) -> Result<crate::purchases::PendingMembershipSummary, CommandError> {
        let data_dir = self.app_data_dir()?;
        let account_tag = self.current_account_tag().await;
        crate::purchases::pending_membership_summary(&data_dir, account_tag.as_deref())
    }

    pub async fn request_list(&self) -> Result<RequestListResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.request_list().await
    }

    pub async fn request_accept(
        &self,
        request: RequestAcceptRequest,
    ) -> Result<ConversationSummary, CommandError> {
        let service = self.inner.messaging()?;
        service.request_accept(request).await
    }

    pub async fn request_reject(
        &self,
        request: RequestRejectRequest,
    ) -> Result<RequestRejectResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.request_reject(request).await
    }

    pub async fn block_add(&self, request: BlockRequest) -> Result<BlockedAddress, CommandError> {
        let service = self.inner.messaging()?;
        service.block_add(request).await
    }

    pub async fn block_remove(
        &self,
        request: BlockRequest,
    ) -> Result<BlockRemoveResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.block_remove(request).await
    }

    pub async fn block_list(&self) -> Result<BlockListResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.block_list().await
    }

    /// This device's own profile; synchronous kernel DB read kept off the
    /// async runtime like `conversation_list`.
    pub async fn profile_get(&self) -> Result<ProfileGetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.profile_get())
            .await
            .map_err(|_| error::internal())?
    }

    /// Partial profile update: an absent key leaves the field alone, an
    /// explicit `null` clears it.
    pub async fn profile_set(
        &self,
        request: ProfileSetRequest,
    ) -> Result<ProfileSetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.profile_set(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Stored profile and local note for one peer.
    pub async fn peer_profile_get(
        &self,
        request: PeerProfileGetRequest,
    ) -> Result<PeerProfileGetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.peer_profile_get(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Sets or clears the local note for one peer.
    pub async fn contact_note_set(
        &self,
        request: ContactNoteSetRequest,
    ) -> Result<ContactNoteSetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.contact_note_set(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn relations_sync(
        &self,
        request: RelationsSyncRequest,
    ) -> Result<RelationsSyncResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.relations_sync(request).await
    }

    /// Settings and cache commands never require an unlocked vault: the
    /// settings file and the view cache are readable while locked.
    pub async fn settings_get(&self) -> Result<Settings, CommandError> {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn_blocking(move || inner.settings_get())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn settings_update(
        &self,
        request: SettingsUpdateRequest,
    ) -> Result<Settings, CommandError> {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn_blocking(move || inner.settings_update(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn cache_stats_get(&self) -> Result<CacheStatsResponse, CommandError> {
        let inner = Arc::clone(&self.inner);
        let now = SystemClock::new().now_ms();
        tauri::async_runtime::spawn_blocking(move || inner.cache_stats(now))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn cache_clear(
        &self,
        request: CacheClearRequest,
    ) -> Result<CacheClearResponse, CommandError> {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn_blocking(move || inner.cache_clear(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Captures the draft leftovers before the first paint; the removal itself
    /// runs in [`startup_maintenance`](Self::startup_maintenance).
    pub fn capture_startup_orphans(&self) {
        self.inner.capture_startup_orphans();
    }

    /// Removes data an interrupted account erase left behind. Call before the
    /// first paint; it never touches a live keystore.
    pub fn cleanup_residual_account_data(&self) {
        self.inner.cleanup_residual_account_data();
    }

    /// `account_delete`: verify the password, optionally submit the signed G3
    /// deletion (only then), and erase locally. A server request that fails
    /// never falls back to a local-only delete.
    pub async fn account_delete(
        &self,
        request: AccountDeleteRequest,
    ) -> Result<AccountDeleteResponse, CommandError> {
        let inner = self.inner.clone();
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            inner.account_delete_begin(request)
        })
        .await
        .map_err(|_| error::internal())??;
        let service = match outcome {
            AccountDeleteOutcome::Local(response) => return Ok(response),
            AccountDeleteOutcome::Online(service) => service,
        };
        let accepted = service.delete_account().await?;
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.account_delete_finish(accepted))
            .await
            .map_err(|_| error::internal())?
    }

    /// Startup pass for the background thread: never blocks the first paint.
    pub fn startup_maintenance(&self) {
        self.inner.startup_maintenance();
    }

    /// The password is wrapped in `Zeroizing` before crossing into the blocking
    /// worker, so the owned copy is cleared as soon as the command returns.
    ///
    /// Unlock timing (design §5.5): the build, the gate open and the WS start
    /// all run in the same blocking task as the unlock, before the response
    /// returns. A failed build or enable is logged only — the vault is
    /// unlocked either way, and Home's `network_enable` retries later.
    pub async fn unlock(&self, password: String) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || {
            let result = inner.unlock(&password);
            match &result {
                Ok(status) if matches!(status.state, VaultState::Unlocked) => {
                    inner.resume_after_unlock();
                }
                // A failed attempt, a duress wipe or an already-locked vault
                // must leave no supervisor running.
                _ => inner.stop_messaging_ws(),
            }
            result
        })
        .await
        .map_err(|_| error::internal())?
    }

    pub async fn enable_biometric(
        &self,
        request: PasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        let _permit = self.acquire_bio_permit().await?;
        let inner = self.inner.clone();
        let begin_inner = inner.clone();
        let (ticket, was_enabled) = tauri::async_runtime::spawn_blocking(move || {
            begin_inner.enable_biometric_begin(&request.password)
        })
        .await
        .map_err(|_| error::internal())??;

        // Hold the ticket's MWK only across the platform wrap. The ticket is
        // consumed by finish, whose generation check rejects a state change
        // that happened while the system prompt was up. `created` says whether
        // this attempt actually added the Keychain item.
        let (blob, created) = inner
            .platform
            .wrap_with_mode(ticket.mwk(), was_enabled)
            .await
            .map_err(error::biometric_error)?;

        let finish_inner = inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = blob.into_bytes();
            let result =
                finish_inner.enable_biometric_finish(ticket, BIOMETRIC_KEYCHAIN_ACCOUNT, &bytes);
            if result.is_err() && should_cleanup(created) {
                // Only a credential this attempt created may be removed. A
                // re-enable reuses the existing Keychain item (the MWK does not
                // change within a vault's lifetime), so deleting it after a
                // failed finish would destroy a credential the vault may still
                // rely on. If cleanup also fails, fail closed with INTERNAL.
                if let Err(cleanup) = finish_inner.platform.delete_biometric_key() {
                    log_warn(&format!(
                        "biometric key cleanup after finish failure failed ({:?})",
                        cleanup.code()
                    ));
                    return Err(error::internal());
                }
            }
            result
        })
        .await
        .map_err(|_| error::internal())?
    }

    pub async fn disable_biometric(
        &self,
        request: PasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        let _permit = self.acquire_bio_permit().await?;
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.disable_biometric(&request.password))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn unlock_biometric(&self) -> Result<VaultStatus, CommandError> {
        let _permit = self.acquire_bio_permit().await?;
        let inner = self.inner.clone();
        let blob_inner = inner.clone();
        let blob =
            tauri::async_runtime::spawn_blocking(move || blob_inner.session()?.biometric_blob())
                .await
                .map_err(|_| error::internal())??;
        let Some(blob) = blob else {
            log_warn("biometric unlock requested with no stored blob");
            return Err(CommandError::new(ErrorCode::BiometricUnavailable));
        };

        let mwk = match inner.platform.unwrap(&BioBlob::new(blob)).await {
            Ok(mwk) => mwk,
            Err(error) => {
                match error.code() {
                    // A dead platform key is self-healed by removing the wrap,
                    // but the command must still fail closed: the vault may
                    // remain unlocked, and returning Ok(status) here would let
                    // the UI treat an unauthenticated failed attempt as a
                    // successful unlock. The UI falls back to the password
                    // after the `bio-invalidated` event.
                    PlatformErrorCode::KeyInvalidated | PlatformErrorCode::CryptoError => {
                        let discard_inner = inner.clone();
                        match tauri::async_runtime::spawn_blocking(move || {
                            discard_inner.discard_biometric()
                        })
                        .await
                        {
                            Ok(Ok(_)) => {}
                            Ok(Err(discard_error)) => log_warn(&format!(
                                "discard_biometric failed after key invalidation ({:?})",
                                discard_error.code
                            )),
                            Err(join_error) => log_warn(&format!(
                                "discard_biometric task failed after key invalidation \
                                 ({join_error})"
                            )),
                        }
                        inner.emit_bio_invalidated();
                        return Err(CommandError::new(ErrorCode::BiometricKeyInvalidated));
                    }
                    _ => return Err(error::biometric_error(error)),
                }
            }
        };

        let unlock_inner = inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            // Same blocking task as the unlock: build, open the gate, start
            // the supervisor, then return (design §5.5).
            let result = unlock_inner.unlock_biometric(mwk);
            match &result {
                Ok(status) if matches!(status.state, VaultState::Unlocked) => {
                    unlock_inner.resume_after_unlock();
                }
                _ => unlock_inner.stop_messaging_ws(),
            }
            result
        })
        .await
        .map_err(|_| error::internal())?;
        if let Err(error) = &result {
            if error.code == ErrorCode::BiometricKeyInvalidated {
                inner.emit_bio_invalidated();
            }
        }
        result
    }

    pub async fn lock(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.lock_with_reason(reason))
            .await
            .map_err(|_| error::internal())?
    }

    /// Serialized with the biometric commands: a password change removes the
    /// biometric wrap, so it must not interleave with an enable that is about
    /// to persist one.
    pub async fn change_password(
        &self,
        request: VaultChangePasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        let _permit = self.acquire_bio_permit().await?;
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.change_password(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Serialized with the biometric commands: enabling duress removes the
    /// biometric wrap, so it must not interleave with an enable that is about
    /// to persist one.
    pub async fn enable_duress(
        &self,
        request: VaultEnableDuressRequest,
    ) -> Result<VaultStatus, CommandError> {
        let _permit = self.acquire_bio_permit().await?;
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.enable_duress(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Disables the duress password. Unlike enabling, this leaves the
    /// biometric wrap and the Keychain item untouched (B1 §4), so it takes no
    /// biometric permit and performs no platform cleanup.
    pub async fn disable_duress(
        &self,
        request: PasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.disable_duress(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Exports the BIP-39 phrase after the session verifies `password`.
    ///
    /// Export is password-gated, not session-gated: the shared kernel derives
    /// the key from the supplied password, so the call also succeeds while the
    /// vault is locked. The returned phrase is zeroized on drop inside the
    /// kernel and must only be handed to the UI.
    pub async fn export_mnemonic(
        &self,
        password: String,
    ) -> Result<VaultExportMnemonicResponse, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || inner.session()?.export_mnemonic(&password))
            .await
            .map_err(|_| error::internal())?
    }

    /// Read-only push state (`push_status`): persisted shell intent plus
    /// cached OS permission/token availability. Never prompts or hits network.
    pub fn push_state(&self) -> PushState {
        self.inner.push_state()
    }

    pub async fn set_push_enabled(&self, enabled: bool) -> Result<PushState, CommandError> {
        // Push settings are reachable only in an unlocked session; the vault
        // check fails closed without touching the platform intent or building
        // the messaging service. Enabling also requires the open network gate:
        // while gated it fails immediately as NETWORK without prompting,
        // persisting intent or sending HTTP.
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if !inner.is_unlocked() {
                return Err(CommandError::new(ErrorCode::VaultLocked));
            }
            if enabled
                && !inner
                    .session()
                    .map(|session| session.network_enabled())
                    .unwrap_or(false)
            {
                return Err(CommandError::new(ErrorCode::Network));
            }
            Ok(())
        })
        .await
        .map_err(|_| error::internal())??;
        let service = self.inner.messaging()?;
        if !enabled {
            // Explicit close lands first inside the serialized section: the
            // kernel persists Disabled through the platform before its
            // best-effort unregister, so no sync can slip an enable back in
            // or send `{enabled:true}` afterwards.
            let _push_guard = self.inner.push_lock.lock().await;
            self.inner.push_close_gen.fetch_add(1, Ordering::SeqCst);
            return service.push_set_enabled(false).await;
        }

        let close_gen = self.inner.push_close_gen.load(Ordering::SeqCst);
        let status = PushRegistrar::status(&*self.inner.platform);
        if status.permission == PushPermission::Granted {
            // Nothing can prompt here: the kernel's platform call is the one
            // explicit intent landing, serialized with disable/auto sync.
            let _push_guard = self.inner.push_lock.lock().await;
            if self.inner.push_close_gen.load(Ordering::SeqCst) != close_gen {
                return Ok(self.push_state());
            }
            return service.push_set_enabled(true).await;
        }

        // A permission request may open a system dialog. Land it outside the
        // serialization lock so an explicit disable can persist Disabled and
        // cancel the prompt while it is still open.
        match PushRegistrar::set_enabled(&*self.inner.platform, true).await {
            Ok(()) => {
                let _push_guard = self.inner.push_lock.lock().await;
                if self.inner.push_close_gen.load(Ordering::SeqCst) != close_gen {
                    // Explicit close or wipe won while the prompt was in
                    // flight: never call the kernel enable path, which would
                    // write Enabled back through the platform.
                    return Ok(self.push_state());
                }
                // The platform call above already persisted the granted
                // intent and ensured OS registration once. Sync the completed
                // registration through the kernel without invoking the
                // platform `set_enabled` path a second time. If no token is
                // available yet there is no HTTP registration to sync; the
                // APNs token callback triggers it when the token arrives.
                if self.push_state().token_available {
                    service.sync_push_registration().await;
                }
                Ok(self.push_state())
            }
            Err(error) => {
                let _push_guard = self.inner.push_lock.lock().await;
                if self.inner.push_close_gen.load(Ordering::SeqCst) != close_gen {
                    return Ok(self.push_state());
                }
                if error.code() == PlatformErrorCode::NotificationDenied {
                    // Denial never flips the app-level intent; serialize the
                    // best-effort unregister/pending decision without asking
                    // the platform to prompt again.
                    let _ = service.sync_push_registration().await;
                }
                Err(error::push_error(error))
            }
        }
    }

    /// Internal shell callback for an OS push token refresh (APNs). The token
    /// never crosses this API: core reads it from the platform registrar only
    /// after the vault, login, intent and network-gate checks hold.
    pub(crate) async fn on_push_token_refreshed(&self) {
        let inner = self.inner.clone();
        let unlocked = tauri::async_runtime::spawn_blocking(move || inner.is_unlocked())
            .await
            .unwrap_or(false);
        if !unlocked {
            return;
        }
        if let Ok(service) = self.inner.messaging() {
            let _push_guard = self.inner.push_lock.lock().await;
            self.inner.settle_late_push_enable();
            service.on_push_token_refreshed().await;
        }
    }

    /// Shell callback after the native permission cache changes (including a
    /// permission recovery observed asynchronously on foreground/activation).
    /// Reuses the foreground reconcile gates and kernel sync; the kernel
    /// never prompts and no-ops while locked, logged out, gated or without an
    /// available token.
    pub(crate) async fn on_push_permission_refreshed(&self) {
        self.inner.reconcile_push_foreground().await;
    }

    /// Exports the wallet private key as lowercase hex after the session
    /// verifies `password`. Like the mnemonic export, it does not need the
    /// session to be unlocked.
    pub async fn export_wallet_key(
        &self,
        password: String,
    ) -> Result<VaultExportWalletKeyResponse, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || inner.session()?.export_wallet_key(&password))
            .await
            .map_err(|_| error::internal())?
    }
}

impl CoreInner {
    /// Idempotent: the session is a `OnceLock`, so repeated calls (for example
    /// after a WebView reload) reuse it instead of rebuilding it. Argument
    /// errors run first, so bad input wins over missing storage.
    ///
    /// After a reload the shell only restores the event-related state: a held
    /// soft lock is re-announced once. Secure-screen state is B1's concern.
    fn init(&self, locale: &str, app_version: &str) -> Result<CoreInitResponse, CommandError> {
        validate_init(locale, app_version)?;
        let response = self.session()?.core_init(locale, app_version)?;
        // A refresh token can outlive the vault it belongs to (Keychain items
        // survive app deletion), so an uninitialized vault clears it. The
        // clear is idempotent; a storage fault keeps init closed rather than
        // reporting a clean slate over a token that is still there.
        if matches!(response.vault.state, VaultState::Uninitialized)
            && crate::keychain::refresh_token_store().clear().is_err()
        {
            log_warn("stale refresh token could not be cleared; init stays closed");
            return Err(error::internal());
        }
        // Cold start: a resume can arrive before the UI's first settings
        // command, so the settings store is opened here; opening it publishes
        // the persisted hard-lock interval into its atomic. That publish lives
        // only in `settings_store_locked`, so a second sync here would mask a
        // missing one there. A settings fault keeps the compiled-in default
        // and does not fail init — the settings command itself reports it.
        if self.settings_store().is_err() {
            log_warn("settings unavailable; default hard-lock interval kept");
        }
        if self.soft_lock_gate() {
            let _ops = lock(&self.lock_ops);
            if self.soft_locked.load(Ordering::SeqCst) {
                self.emit_soft_locked();
            }
        }
        Ok(response)
    }

    fn sample_clock(&self) -> Option<u64> {
        let base = self.clock.sample()?;
        #[cfg(debug_assertions)]
        {
            let offset = self.debug_offset_ms.load(Ordering::SeqCst);
            Some(base.saturating_add_signed(offset))
        }
        #[cfg(not(debug_assertions))]
        {
            Some(base)
        }
    }

    /// Shifts the sampling clock only; never touches vault, preview or flags.
    #[cfg(debug_assertions)]
    fn advance_debug_clock(&self, ms: i64) {
        let _ = self
            .debug_offset_ms
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |current| {
                Some(current.saturating_add(ms))
            });
    }

    /// Soft-lock gate. Biometrics must be enrolled in the vault, usable on
    /// this device as strong biometrics, and not disabled by a duress entry.
    /// Any read failure keeps the gate closed so the UI is never trapped.
    fn soft_lock_gate(&self) -> bool {
        #[cfg(test)]
        {
            self.soft_lock_gate_override.load(Ordering::SeqCst)
        }
        #[cfg(not(test))]
        {
            let Ok(session) = self.session() else {
                return false;
            };
            if !session.biometric_enabled() {
                return false;
            }
            match session.status() {
                Ok(status) => {
                    matches!(status.state, VaultState::Unlocked)
                        && status.biometric == BiometricAvailability::Available
                        && status.strong_biometric
                        && !status.duress_enabled
                }
                Err(_) => false,
            }
        }
    }

    /// Test-only failure injection for lock decisions.
    #[cfg(test)]
    fn set_lock_failure_for_test(&self, fail: bool) {
        self.lock_failure_override.store(fail, Ordering::SeqCst);
    }

    /// Test-only view of how the foreground cover was settled.
    #[cfg(test)]
    fn cover_actions(&self) -> Vec<&'static str> {
        lock(&self.cover_actions).clone()
    }

    /// Test-only view of best-effort WebView clear reasons.
    #[cfg(test)]
    fn webview_clear_calls(&self) -> Vec<&'static str> {
        lock(&self.webview_clear_calls).clone()
    }

    /// Test-only gate override, matching the seam production will use.
    #[cfg(test)]
    fn set_soft_lock_gate_for_test(&self, enabled: bool) {
        self.soft_lock_gate_override
            .store(enabled, Ordering::SeqCst);
    }

    fn vault_status(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.status()
    }

    fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        self.session()?.network_enable()
    }

    fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        // Share `lock_ops` with init's re-assert and `lock_with_reason`: a
        // successful unlock starts a fresh interval, so the held soft lock and
        // the "UI already knows it is locked" marker must be cleared in the
        // same critical section as the lock transitions are serialized with.
        // The session call does not take `lock_ops`, so this cannot re-enter.
        let _ops = lock(&self.lock_ops);
        let had_vault = self.data_dir.as_ref().is_ok_and(|dir| {
            dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists()
        });
        let result = self.session()?.unlock(password);
        if result.is_ok() {
            self.soft_locked.store(false, Ordering::SeqCst);
            self.app_locked_reported.store(false, Ordering::SeqCst);
        } else {
            // A duress unlock wipes the keystore inside the kernel; clear any
            // staged StoreKit submissions and push state so they can never
            // replay or linger under a later account/vault in this process.
            self.clear_purchases_after_wipe();
            if had_vault && self.vault_wiped() {
                self.reset_push_after_wipe();
            }
        }
        result
    }

    /// True when the keystore is gone or marked wipe-pending (duress wipe /
    /// failed wipe).
    fn vault_wiped(&self) -> bool {
        let Ok(dir) = self.data_dir.as_ref() else {
            return false;
        };
        let keystore = dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        !keystore.exists() || with_suffix(&keystore, ".wipe-pending").exists()
    }

    /// Clears the explicit push intent and kernel push bookkeeping after a
    /// duress wipe or failed wipe. Never prompts, registers or sends HTTP.
    fn reset_push_after_wipe(&self) {
        self.push_close_gen.fetch_add(1, Ordering::SeqCst);
        if self.platform.reset_push_intent().is_err() {
            log_warn("duress wipe: push intent could not be cleared");
            self.erase_failed.store(true, Ordering::SeqCst);
        }
        self.reset_kernel_push_bookkeeping();
    }

    fn reset_kernel_push_bookkeeping(&self) {
        if let Some(service) = lock(&self.messaging).as_ref() {
            service.reset_push_after_local_erase();
        }
        // When the messaging service was never built (or is being dropped),
        // the kernel's state file would otherwise survive a duress/erase reset
        // and be read back by the next PushStateStore::new. Remove it too;
        // missing is the clean default state.
        if let Ok(dir) = self.data_dir.as_ref() {
            let path = dir.join(SECURE_DIR).join("push-state.json");
            if let Err(error) = std::fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log_warn("push bookkeeping reset: stale state file could not be removed");
                }
            }
        }
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    /// Applies a late OS grant to a timed-out Disabled->Enabled request once
    /// the caller has confirmed the shell gates are open. Failures are logged
    /// by code only; the platform keeps the marker for a later retry.
    fn settle_late_push_enable(&self) {
        if let Err(error) = self.platform.settle_late_push_enable() {
            log_warn(&format!(
                "late push permission grant could not be applied ({:?})",
                error.code()
            ));
        }
    }

    /// Clears the pending-membership store and cancels replay when the
    /// keystore is gone or marked wipe-pending (duress wipe / failed wipe).
    fn clear_purchases_after_wipe(&self) {
        if !self.vault_wiped() {
            return;
        }
        let Ok(dir) = self.data_dir.as_ref() else {
            return;
        };
        if crate::purchases::clear_pending_store(dir).is_err() {
            log_warn("account wipe: pending membership store could not be cleared");
        }
    }

    /// First enable step. The existing-wrap flag decides whether the platform
    /// may clear an orphan Keychain item before wrapping.
    fn enable_biometric_begin(
        &self,
        password: &str,
    ) -> Result<(BiometricTicket, bool), CommandError> {
        let session = self.session()?;
        let was_enabled = session.biometric_enabled();
        let ticket = session.enable_biometric_begin(password)?;
        Ok((ticket, was_enabled))
    }

    fn enable_biometric_finish(
        &self,
        ticket: BiometricTicket,
        blob_ref: &str,
        blob: &[u8],
    ) -> Result<VaultStatus, CommandError> {
        self.session()?
            .enable_biometric_finish(ticket, blob_ref, blob)
    }

    /// Disable succeeds only after the OS credential was deleted; the vault is
    /// then persisted without a wrap. A held soft lock is cleared so a later
    /// `core_init` cannot replay it.
    fn disable_biometric(&self, password: &str) -> Result<VaultStatus, CommandError> {
        let status = self.session()?.disable_biometric(password)?;
        let _ops = lock(&self.lock_ops);
        self.soft_locked.store(false, Ordering::SeqCst);
        Ok(status)
    }

    /// Changes the password. The session drops any biometric wrap as part of
    /// the mutation and hands back the reference it removed; the OS credential
    /// is deleted before this returns so a command never reports success while
    /// a usable item survives (B1 §4). iOS keeps one fixed Keychain account, so
    /// the reference is only a signal, and the platform delete already treats
    /// an absent item as success. A failed delete is logged, not reported: the
    /// mutation is persisted and must not fail.
    fn change_password(
        &self,
        request: VaultChangePasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        let removed = self
            .session()?
            .change_password(&request.old_password, &request.new_password)?;
        if removed.is_some() {
            if let Err(error) = self.platform.delete_biometric_key() {
                log_warn(&format!(
                    "biometric key cleanup after changing the password failed ({:?})",
                    error.code()
                ));
            }
        }
        // A held soft lock would otherwise be replayed by the next `core_init`.
        {
            let _ops = lock(&self.lock_ops);
            self.soft_locked.store(false, Ordering::SeqCst);
        }
        self.session()?.status()
    }

    /// Enables the duress password. The session drops any biometric wrap as
    /// part of the mutation and hands back the reference it removed; the OS
    /// credential is deleted before this returns so a command never reports
    /// success while a usable item survives (B1 §4). iOS keeps one fixed
    /// Keychain account, so the reference is only a signal, and the platform
    /// delete already treats an absent item as success. A failed delete is
    /// logged, not reported: the mutation is persisted and must not fail.
    fn enable_duress(
        &self,
        request: VaultEnableDuressRequest,
    ) -> Result<VaultStatus, CommandError> {
        let removed = self
            .session()?
            .enable_duress(&request.password, &request.duress_password)?;
        if removed.is_some() {
            if let Err(error) = self.platform.delete_biometric_key() {
                log_warn(&format!(
                    "biometric key cleanup after enabling duress failed ({:?})",
                    error.code()
                ));
            }
        }
        // A held soft lock would otherwise be replayed by the next `core_init`.
        {
            let _ops = lock(&self.lock_ops);
            self.soft_locked.store(false, Ordering::SeqCst);
        }
        self.session()?.status()
    }

    fn disable_duress(&self, request: PasswordRequest) -> Result<VaultStatus, CommandError> {
        self.session()?.disable_duress(&request.password)?;
        self.session()?.status()
    }

    fn discard_biometric(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.discard_biometric()
    }

    fn unlock_biometric(&self, mwk: Zeroizing<Vec<u8>>) -> Result<VaultStatus, CommandError> {
        let (was_unlocked, outcome) = {
            let _ops = lock(&self.lock_ops);
            let was_unlocked = self.is_unlocked();
            let outcome = self
                .session()
                .and_then(|session| session.unlock_biometric(mwk));
            if outcome.is_ok() {
                self.soft_locked.store(false, Ordering::SeqCst);
                self.app_locked_reported.store(false, Ordering::SeqCst);
            }
            (was_unlocked, outcome)
        };
        if outcome.is_err() && was_unlocked {
            // A failed attempt that takes an unlocked session to locked is the
            // one transition this path owes the UI. The dedup flag keeps a
            // concurrent lock's announcement from being duplicated.
            let landed_locked = matches!(
                self.session().and_then(|session| session.status()),
                Ok(VaultStatus {
                    state: VaultState::Locked,
                    ..
                })
            );
            if landed_locked && !self.app_locked_reported.swap(true, Ordering::SeqCst) {
                self.emit_app_locked(WRITE_FAILURE_LOCK_REASON);
            }
        }
        outcome
    }

    fn emit_bio_invalidated(&self) {
        self.events.emit_bio_invalidated(BioInvalidatedPayload {
            code: BioInvalidatedCode::KeyInvalidated,
        });
    }

    /// An account erase that left residue behind must not be followed by a
    /// new vault in the same process: the leftovers would attach to it.
    fn ensure_erase_settled(&self) -> Result<(), CommandError> {
        if self.erase_failed.load(Ordering::SeqCst) {
            return Err(error::internal());
        }
        Ok(())
    }

    fn commit(&self, request: VaultCommitRequest) -> Result<VaultAddressResponse, CommandError> {
        self.ensure_erase_settled()?;
        let result = self.session()?.commit(request);
        if result.is_ok() {
            // The kernel drops the preview on a successful commit.
            self.preview_reasons
                .fetch_and(!PREVIEW_MNEMONIC, Ordering::SeqCst);
            crate::screen_guard::refresh();
        }
        self.note_write_outcome(&result);
        if result.is_ok() {
            // First-run onboarding: build only — no network gate, no WS; both
            // wait for Home's `network_enable` (design §5.2).
            self.prepare_after_onboarding("commit");
        }
        result
    }

    fn import(&self, request: VaultImportRequest) -> Result<VaultAddressResponse, CommandError> {
        self.ensure_erase_settled()?;
        let result = self.session()?.import(request);
        if result.is_ok() {
            // Import can follow a preview attempt too; a successful import
            // leaves no phrase on screen, so the capture block must stop.
            self.preview_reasons
                .fetch_and(!PREVIEW_MNEMONIC, Ordering::SeqCst);
            crate::screen_guard::refresh();
        }
        self.note_write_outcome(&result);
        if result.is_ok() {
            // Importing a vault is a login boundary (design §4.4): mark it
            // before the readiness build so `open_ready` consumes the fresh
            // generation as NewLogin.
            self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
            self.prepare_after_onboarding("import");
        }
        result
    }

    /// Builds the ready service after a first-run commit/import, still in the
    /// blocking task of the command. Failure is logged only: the command
    /// itself succeeded, and the next lazy build retries through the same
    /// `open_ready` entrance (design §5.2).
    fn prepare_after_onboarding(&self, step: &str) {
        if let Err(error) = self.messaging() {
            log_warn(&format!(
                "messaging not ready after {step} ({:?}); it rebuilds on first use",
                error.code
            ));
        }
    }

    /// A vault-write failure can leave the session locked. Keep the error for
    /// the caller, but surface the lock transition to the UI exactly once so it
    /// does not treat a locked vault as an ordinary failure.
    fn note_write_outcome<T>(&self, result: &Result<T, CommandError>) {
        match result {
            Ok(_) => self.app_locked_reported.store(false, Ordering::SeqCst),
            Err(_) => self.report_locked_after_write_failure(),
        }
    }

    fn report_locked_after_write_failure(&self) {
        let state = self
            .session()
            .and_then(|session| session.status())
            .map(|status| status.state);
        match state {
            Ok(VaultState::Locked) => {
                if !self.app_locked_reported.swap(true, Ordering::SeqCst) {
                    self.emit_app_locked(WRITE_FAILURE_LOCK_REASON);
                }
            }
            // Uninitialized or still unlocked: the failure did not lock the
            // vault, so allow a later report.
            Ok(_) => self.app_locked_reported.store(false, Ordering::SeqCst),
            // Cannot confirm the state: emit nothing rather than guess.
            Err(_) => {}
        }
    }

    /// Locks through the shared session and announces the unlock → lock
    /// transition exactly once. `reason` is preserved so timeout, manual and
    /// background locks stay distinguishable in the UI.
    fn lock_with_reason(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        #[cfg(test)]
        if self.lock_failure_override.load(Ordering::SeqCst) {
            return Err(error::internal());
        }
        let (status, was_unlocked) = {
            let _ops = lock(&self.lock_ops);
            let (status, was_unlocked) = self.session()?.lock_with_transition()?;
            self.soft_locked.store(false, Ordering::SeqCst);
            (status, was_unlocked)
        };
        if was_unlocked {
            self.emit_app_locked(reason);
        }
        // A lock always drops every guarded secret, so the capture block must
        // stop even when the lock came from a timeout.
        self.preview_reasons.store(0, Ordering::SeqCst);
        crate::screen_guard::refresh();
        // The vault is locked after this call; the UI has now been told (or
        // already knew), so a later write-failure report must not duplicate it.
        self.app_locked_reported.store(true, Ordering::SeqCst);
        // Locked or wiped: the supervisor must stop before the service's
        // database and session state are rebuilt on the next unlock.
        self.stop_messaging_ws();
        Ok(status)
    }

    /// The action a resume with this interval would apply, without applying
    /// it. The lifecycle bridge arms the screen hold from this before the
    /// WebView can paint again. `hard_lock_ms` is the caller's single snapshot
    /// of the persisted interval, so one judgment never mixes two thresholds.
    fn pending_lock_action(&self, elapsed_ms: u64, hard_lock_ms: u64) -> LockAction {
        // Below the soft threshold nothing can lock. Keeping this path free of
        // the vault mutex matters: it runs on the foreground notification
        // thread, and a fast app switch must not wait on a held lock.
        if elapsed_ms < SOFT_LOCK_AFTER_MS {
            return LockAction::None;
        }
        let gate = self.soft_lock_gate();
        let needs_unlocked =
            elapsed_ms >= hard_lock_ms || (elapsed_ms >= SOFT_LOCK_AFTER_MS && gate);
        resume_action(
            elapsed_ms,
            hard_lock_ms,
            gate,
            needs_unlocked && self.is_unlocked(),
            self.soft_locked.load(Ordering::SeqCst),
        )
    }

    fn app_state_name(&self) -> &'static str {
        if self.app_active.load(Ordering::SeqCst) {
            "active"
        } else {
            "background"
        }
    }

    fn set_app_active(&self, active: bool) {
        self.app_active.store(active, Ordering::SeqCst);
    }

    fn replay_current_app_state_with<F>(&self, emit: F)
    where
        F: FnOnce(&'static str),
    {
        let event = if self.app_active.load(Ordering::SeqCst) {
            APP_ACTIVE_EVENT
        } else {
            APP_BACKGROUND_EVENT
        };
        emit(event);
    }

    fn replay_current_app_state_to(&self, app: &tauri::AppHandle) {
        self.replay_current_app_state_with(|event| {
            let _ = app.emit(event, ());
        });
    }

    /// Background transition shared by the native notification path and tests.
    /// Marks the authoritative state background BEFORE emitting the signal so
    /// a subscription query racing the event still observes fail-closed
    /// background, then runs the lifecycle bridge or fail-closed lock.
    fn handle_native_will_resign_active_with<F>(&self, emit_background: F)
    where
        F: FnOnce(),
    {
        self.set_app_active(false);
        emit_background();
        match self.sample_clock() {
            Some(clock) => {
                crate::log::log_line("app.lifecycle state=background source=didResignActive");
                self.on_backgrounded_lifecycle(clock);
            }
            // Without the sleep-aware clock the timeout cannot be evaluated;
            // fail closed instead of mixing clocks.
            None => {
                crate::log::log_line("keel-ios: lifecycle clock unavailable; locking");
                let _ = self.lock_with_reason(VaultLockReason::Background);
            }
        }
    }

    /// Native foreground path, callable with an injected active emitter in
    /// tests. Claims the background timestamp on the notification thread and
    /// arms the screen hold before deferring the lock decision. The state
    /// flips active and `keel:app-active` emits only after the lock decision
    /// succeeded (and its lock event was emitted); a failed decision leaves
    /// state fail-closed background and emits no active signal.
    fn handle_native_became_active_with<F>(self: &Arc<Self>, emit_active: F)
    where
        F: FnOnce() + Send + 'static,
    {
        crate::log::log_line("app.lifecycle state=foreground source=didBecomeActive");
        let Some(clock) = self.sample_clock() else {
            crate::log::log_line("keel-ios: lifecycle clock unavailable; locking");
            let hold_id = crate::screen_guard::hold();
            match self.lock_with_reason(VaultLockReason::Background) {
                Ok(_) => {
                    self.set_app_active(true);
                    emit_active();
                    self.settle_foreground_hold(Some(hold_id), true);
                }
                Err(error) => {
                    log_warn(&format!(
                        "foreground fail-closed lock failed ({:?}); app-active suppressed",
                        error.code
                    ));
                    self.settle_foreground_hold(Some(hold_id), false);
                }
            }
            return;
        };
        let action = foreground_action(self.on_foregrounded(clock));
        // One threshold snapshot serves both the cover decision and the
        // deferred `apply_resume`: a settings update landing in between must
        // not make the cover and the applied action disagree.
        let resume = action
            .lock_elapsed
            .map(|elapsed| (elapsed, self.hard_lock_ms.load(Ordering::SeqCst)));
        let hold_id = resume
            .filter(|(elapsed, hard_lock_ms)| {
                self.pending_lock_action(*elapsed, *hard_lock_ms) != LockAction::None
            })
            .map(|_| crate::screen_guard::hold());
        let inner = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            inner.complete_foreground(action, resume, hold_id, || {
                inner.set_app_active(true);
                emit_active();
            });
        });
    }

    fn on_backgrounded_lifecycle(&self, monotonic_ms: u64) {
        // iOS suspends sockets while backgrounded; stop the supervisor now so
        // the resume path owns reconnection.
        self.stop_messaging_ws();
        // Backgrounding is a stop we asked for, not a camera failure, so the
        // camera stops silently: `start_failed` means the session could not
        // come up, not that the app went away. The UI marks its own suspended
        // state and restarts the preview once on the next foreground.
        crate::scanner::stop_silently(crate::scanner::StopSource::Background);
        self.on_backgrounded(monotonic_ms);
    }

    /// Hard lock after the maximum interval; soft lock after the shorter one
    /// when the biometric gate is open. The shared policy owns the thresholds.
    /// Returns the action it applied so the lifecycle bridge can release the
    /// foreground cover with the right delay.
    #[cfg(test)]
    fn apply_resume(&self, elapsed_ms: u64) -> LockAction {
        // One threshold snapshot per foreground event: a settings update
        // landing mid-decision must not make it judge with two thresholds.
        let hard_lock_ms = self.hard_lock_ms.load(Ordering::SeqCst);
        match self.apply_resume_decision(elapsed_ms, hard_lock_ms) {
            Ok(action) => action,
            Err(error) => {
                log_warn(&format!(
                    "resume hard lock failed ({:?}); vault may still be unlocked",
                    error.code
                ));
                LockAction::HardLock
            }
        }
    }

    /// `apply_resume` with the caller's threshold snapshot, returning the
    /// decision outcome. A hard-lock failure is surfaced to the caller so the
    /// native foreground path can suppress `keel:app-active`.
    fn apply_resume_decision(
        &self,
        elapsed_ms: u64,
        hard_lock_ms: u64,
    ) -> Result<LockAction, CommandError> {
        let action = self.pending_lock_action(elapsed_ms, hard_lock_ms);
        match action {
            LockAction::HardLock => {
                self.lock_with_reason(VaultLockReason::Timeout)?;
            }
            LockAction::SoftLock => {
                // The atomic swap keeps concurrent or repeated resumes from
                // emitting more than one soft-locked event.
                if !self.soft_locked.swap(true, Ordering::SeqCst) {
                    self.emit_soft_locked();
                }
            }
            LockAction::None => {}
        }
        Ok(action)
    }

    /// Shared foreground completion: apply the lock decision (and its events)
    /// first, then run the caller's post-decision hook (`keel:app-active` for
    /// the native path), then release the cover, restart messaging and run the
    /// due cleanup. Running the hook after `apply_resume_decision` guarantees
    /// the WebView sees `app-locked`/`soft-locked` before it sees active; a
    /// failed lock decision suppresses the hook and everything active-gated.
    fn complete_foreground<F>(
        self: &Arc<Self>,
        action: ForegroundAction,
        resume: Option<(u64, u64)>,
        hold_id: Option<u64>,
        after_decision: F,
    ) where
        F: FnOnce(),
    {
        let mut decision_ok = true;
        if let Some((elapsed, hard_lock_ms)) = resume {
            if let Err(error) = self.apply_resume_decision(elapsed, hard_lock_ms) {
                // Never swallow a failed lock silently; log the code only.
                log_warn(&format!(
                    "resume hard lock failed ({:?}); vault may still be unlocked",
                    error.code
                ));
                decision_ok = false;
            }
        }
        if decision_ok {
            after_decision();
        }
        self.settle_foreground_hold(hold_id, decision_ok);
        if decision_ok && action.resume_messaging {
            // A hard lock already stopped the supervisor and closed the gate;
            // only an unlocked vault reconnects.
            self.resume_messaging_if_unlocked();
        }
        if decision_ok {
            // Periodic cache cleanup keeps its main path on resume; the
            // startup pass already ran once for this process.
            self.cleanup_if_due(SystemClock::new().now_ms());
            // Reconcile push permission/intent after the lock decision has
            // applied (a hard lock leaves the vault locked, so the worker
            // stays idle).
            self.spawn_push_foreground_reconcile();
        }
    }

    /// Releases the foreground cover after a successful decision so the
    /// WebView can paint the lock screen first. A failed decision keeps the
    /// hold pinned: the cover must stay up instead of falling back to the
    /// previous page.
    fn settle_foreground_hold(&self, hold_id: Option<u64>, decision_ok: bool) {
        let Some(hold_id) = hold_id else {
            return;
        };
        if decision_ok {
            #[cfg(test)]
            lock(&self.cover_actions).push("release");
            crate::screen_guard::release(hold_id, LOCK_UI_SETTLE_MS);
        } else {
            #[cfg(test)]
            lock(&self.cover_actions).push("keep");
            crate::screen_guard::keep(hold_id);
        }
    }

    fn on_backgrounded(&self, now_ms: u64) {
        // The first background timestamp wins; a second event in the same
        // interval must not shorten the measured span.
        let mut at = lock(&self.background_at_ms);
        if at.is_none() {
            *at = Some(now_ms);
        }
    }

    /// Claims the pending background timestamp and returns the elapsed
    /// interval. This must run on the lifecycle event thread, before any
    /// deferred resume task: a fast foreground→background interleave would
    /// otherwise rewrite the timestamp before it is measured.
    fn take_background_elapsed(&self, now_ms: u64) -> Option<u64> {
        let start = lock(&self.background_at_ms).take()?;
        Some(now_ms.saturating_sub(start))
    }

    fn on_foregrounded(&self, now_ms: u64) -> Option<u64> {
        self.take_background_elapsed(now_ms)
    }

    fn is_unlocked(&self) -> bool {
        matches!(
            self.session().and_then(|session| session.status()),
            Ok(VaultStatus {
                state: VaultState::Unlocked,
                ..
            })
        )
    }

    fn emit_app_locked(&self, reason: VaultLockReason) {
        // Locking ends every shell-side media use, including a running camera:
        // the scanner is stopped here rather than trusted to the UI, which may
        // be mid-frame when the lock lands.
        crate::scanner::stop_silently(crate::scanner::StopSource::Lock);
        // Announce first, then run the destructive segment. The kernel hook
        // released its lease before this is called, so the shell cleanup is
        // its own write segment after `emit_app_locked` (design §5.5); it
        // waits for the longest in-flight write, never for the vault.
        self.events.emit_app_locked(AppLockedPayload { reason });
        // Locking ends every shell-side media use: drafts and display copies
        // are unreadable under `NSFileProtectionComplete` anyway.
        if let Some(_lease) = self.blocking_maintenance_lease("lock cleanup") {
            let _cleanup = lock(&self.cleanup_ops);
            if let Ok(dir) = &self.data_dir {
                crate::media::cleanup_all_best_effort(dir);
            }
        }
    }

    /// Fence write side with a bounded wait. `None` means the fence stayed
    /// busy (or refuses: erase latched / nested acquisition) and the caller
    /// must skip its destructive work; it never falls back to an unfenced
    /// delete (design §5.4/§5.7).
    fn try_maintenance_lease(&self, timeout: Duration, what: &str) -> Option<Lease> {
        match self.gate.maintenance_lease_timeout(timeout) {
            Ok(Some(lease)) => Some(lease),
            Ok(None) => {
                log_warn(&format!("{what} skipped: storage fence busy"));
                None
            }
            Err(error) => {
                log_warn(&format!("{what} skipped: storage fence refused ({error})"));
                None
            }
        }
    }

    /// Unbounded fence write side for segments that must complete with the
    /// transition they belong to (lock cleanup, logout, residual cleanup,
    /// erase). The wait is bounded by the single in-flight write.
    fn blocking_maintenance_lease(&self, what: &str) -> Option<Lease> {
        match self.gate.maintenance_lease() {
            Ok(lease) => Some(lease),
            Err(error) => {
                log_warn(&format!("{what} skipped: storage fence refused ({error})"));
                None
            }
        }
    }

    /// Fail-closed cleanup after a media command landed on a locked vault:
    /// drafts and received copies only, inside the fence. A busy fence skips
    /// the sweep; the lock hook already cleared the kernel temp.
    fn cleanup_shell_media_fail_closed(&self) {
        let Some(_lease) =
            self.try_maintenance_lease(FAIL_CLOSED_LEASE_TIMEOUT, "fail-closed cleanup")
        else {
            return;
        };
        let _cleanup = lock(&self.cleanup_ops);
        if let Ok(dir) = self.media_data_dir() {
            crate::media::cleanup_all_best_effort(&dir);
        }
    }

    /// Epoch captured under the fence read side before a shell-side
    /// materialization; the adopt re-checks it inside its own read guard.
    fn capture_storage_epoch(&self) -> Result<u64, CommandError> {
        let guard = self.gate.read().map_err(|_| error::internal())?;
        Ok(guard.epoch())
    }

    /// Media data directory as a `Result` (the setup failure stays one).
    fn media_data_dir(&self) -> Result<PathBuf, CommandError> {
        self.data_dir
            .as_ref()
            .map(PathBuf::clone)
            .map_err(|_| error::internal())
    }

    /// `RunEvent::Exit` cleanup: bounded fence wait, then shell media and the
    /// kernel view cache. A timeout skips the work; the next startup sweep
    /// removes whatever an interrupted session left behind (design §5.4).
    /// Only the iOS exit path uses it (`RunEvent::Exit` → `handle_run_event`,
    /// lib.rs:281).
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    fn exit_cleanup(&self) {
        let Some(lease) =
            self.try_maintenance_lease(EXIT_CLEANUP_LEASE_TIMEOUT, "exit cleanup")
        else {
            return;
        };
        let _cleanup = lock(&self.cleanup_ops);
        let Ok(dir) = self.data_dir.as_ref() else {
            return;
        };
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);
        if cache_view_clear_locked(&lease, &db).is_err() {
            log_warn("exit cleanup: kernel view cache could not be cleared");
        }
        crate::media::cleanup_all_best_effort(dir);
    }

    fn emit_soft_locked(&self) {
        // A soft lock hides the UI behind the lock screen; a camera left
        // running would keep the preview behind it.
        crate::scanner::stop_silently(crate::scanner::StopSource::Lock);
        self.events.emit_soft_locked(SoftLockedPayload {});
    }

    fn session(&self) -> Result<&VaultSession, CommandError> {
        if let Some(session) = self.session.get() {
            return Ok(session.as_ref());
        }
        let data_dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let path = data_dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        let env: Arc<dyn SessionEnv> = Arc::new(IosSessionEnv::new(self.platform.clone()));
        let _ = self
            .session
            .set(Arc::new(VaultSession::new(FileStore::new(path), env)));
        self.session
            .get()
            .map(Arc::as_ref)
            .ok_or_else(error::internal)
    }

    fn session_arc(&self) -> Result<Arc<VaultSession>, CommandError> {
        self.session()?;
        self.session
            .get()
            .map(Arc::clone)
            .ok_or_else(error::internal)
    }

    /// Returns the messaging service, rebuilding it after a lock closed its
    /// database. While the vault stays locked a cached instance is reused:
    /// every command fails closed on the vault check without reopening the DB.
    fn messaging(&self) -> Result<Arc<MessagingService>, CommandError> {
        self.ensure_erase_settled()?;
        self.messaging_for_remediation()
    }

    /// Gate-free service access used only by the account-delete command. That
    /// command is itself the remediation for an incomplete or suspicious
    /// erase, so the normal fail-closed gate must not trap the user inside it.
    /// The build still goes through [`MessagingService::open_ready`]: no path
    /// constructs a service without the fence (design §5.2, david blocker).
    fn messaging_for_remediation(&self) -> Result<Arc<MessagingService>, CommandError> {
        let unlocked = self.is_unlocked();
        let mut slot = lock(&self.messaging);
        // Cache-hit defense (NL-2): a pending login boundary must never be
        // hidden by a cached service, even while its database is still open
        // or the vault is locked. Stop the old supervisor, retire the slot
        // and close its database before rebuilding under NewLogin.
        if self.login_boundary_gen.load(Ordering::SeqCst) != 0 {
            self.stop_messaging_ws();
            if let Some(service) = slot.take() {
                service.db().close();
                drop(service);
            }
        } else if let Some(service) = slot.as_ref() {
            if service.db().is_open() || !unlocked {
                return Ok(Arc::clone(service));
            }
        }
        let session = self.session_arc()?;
        let db_path = self.messaging_db_path()?;
        let base_url = crate::messaging::messaging_base_url()?;
        let sink: Arc<dyn MessagingEventSink> = Arc::clone(&self.messaging_events) as _;
        // The kernel's lock hook keeps the refresh token on a lock and clears
        // it only on a duress wipe, so a rebuilt service reads the same
        // Keychain entry and reconnects without a fresh login.
        #[cfg(test)]
        let injected_ports = {
            let guard = lock(&self.test_messaging_ports);
            guard.as_ref().map(|ports| {
                (
                    Arc::clone(&ports.http),
                    Arc::clone(&ports.tokens),
                    ports.ws.as_ref().map(Arc::clone),
                )
            })
        };
        #[cfg(test)]
        let (http, tokens, test_ws) = match injected_ports {
            Some((http, tokens, ws)) => (http, tokens, ws),
            None => {
                let http: Arc<dyn HttpTransport> = match ReqwestTransport::new() {
                    Ok(http) => Arc::new(http),
                    Err(_) => {
                        log_warn("messaging HTTP transport unavailable; messaging stays closed");
                        *slot = None;
                        return Err(error::internal());
                    }
                };
                (http, crate::keychain::refresh_token_store(), None)
            }
        };
        #[cfg(not(test))]
        let (http, tokens) = {
            let http: Arc<dyn HttpTransport> = match ReqwestTransport::new() {
                Ok(http) => Arc::new(http),
                Err(_) => {
                    log_warn("messaging HTTP transport unavailable; messaging stays closed");
                    *slot = None;
                    return Err(error::internal());
                }
            };
            (http, crate::keychain::refresh_token_store())
        };
        let settings = match self.settings_store() {
            Ok(store) => store,
            Err(error) => {
                log_warn(&format!(
                    "messaging service unavailable ({:?}); messaging stays closed",
                    error.code
                ));
                *slot = None;
                return Err(error);
            }
        };
        // Peek (never take) the boundary generation right before `open_ready`.
        // A concurrent logout/invalidation after this point is preserved:
        // only a CAS against this exact value may clear it back to Resume.
        let boundary_gen = self.login_boundary_gen.load(Ordering::SeqCst);
        if boundary_gen != 0 {
            self.stop_messaging_ws();
            if let Some(service) = slot.take() {
                service.db().close();
                drop(service);
            }
        }
        let login_boundary = if boundary_gen == 0 {
            LoginBoundary::Resume
        } else {
            LoginBoundary::NewLogin
        };
        // Snapshot the same setting before `settings` is moved into
        // `open_ready`; the WebKit clear decision must use the value this
        // build actually saw, never a later re-read.
        let message_expiry_secs = settings.settings_get().message_expiry_secs;
        #[cfg(test)]
        lock(&self.open_ready_calls).push(login_boundary);
        // The lazy origin only labels the caller's next step; `open_ready`
        // itself never opens the gate or starts the supervisor. The real
        // Tauri sink is wired before the build so B1 Phase A and login-boundary
        // batch events reach the shell; there is no post-build sink swap.
        let (service, clear_webkit_on_next_login) = match MessagingService::open_ready(
            session,
            db_path,
            base_url,
            http,
            tokens,
            Arc::new(SystemClock::new()),
            Arc::clone(&self.gate),
            ReadyOrigin::CommitOrImport,
            login_boundary,
            settings,
            sink,
        ) {
            Ok(service) => {
                #[cfg(test)]
                if let Some(hook) = lock(&self.after_ready_before_cas).take() {
                    hook();
                }
                // Consume only the generation we peeked: a logout/invalidation
                // that raised a newer generation meanwhile must survive so the
                // next access still runs NewLogin. Resume (peek 0) never
                // clears.
                if boundary_gen != 0 {
                    let _ = self.login_boundary_gen.compare_exchange(
                        boundary_gen,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                }
                let clear_webkit =
                    should_clear_webkit_on_login(boundary_gen, message_expiry_secs);
                #[cfg(test)]
                let service = match test_ws {
                    Some(ws) => service.with_ws_connector(ws),
                    None => service,
                };
                (Arc::new(service), clear_webkit)
            }
            Err(error) => {
                log_warn(&format!(
                    "messaging service unavailable ({:?}); messaging stays closed",
                    error.code
                ));
                *slot = None;
                return Err(error);
            }
        };
        // A rebuilt service supersedes the previous generation's supervisor.
        self.stop_messaging_ws();
        *slot = Some(Arc::clone(&service));
        // Never hold the messaging lock while dispatching the WebView clear.
        drop(slot);
        if clear_webkit_on_next_login {
            self.clear_webview_data("next-login");
        }
        Ok(service)
    }

    /// Forced session invalidation from the real event sink. Must stay
    /// lock-free with respect to `messaging` and the database: the kernel may
    /// emit `SessionUpdated{logged_in:false}` while holding the shell's
    /// `messaging` lock (erase path). Only raises the generation and signals
    /// the WS supervisor's watch channel.
    fn on_session_invalidated(&self) {
        crate::purchases::cancel_replay();
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        self.stop_messaging_ws();
    }

    /// Explicit logout success tail: stop the old supervisor, drop the cached
    /// service after closing its database (Drop cancels the expiry worker),
    /// and mark a fresh pending login boundary. The pending-membership file is
    /// intentionally kept for the original account (never cleared on logout).
    fn finish_successful_logout(&self) {
        crate::purchases::cancel_replay();
        self.stop_messaging_ws();
        let old = lock(&self.messaging).take();
        if let Some(service) = old {
            service.db().close();
            drop(service);
        }
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
    }

    /// Starts the WS supervisor once per messaging generation. Without a
    /// persisted refresh token the supervisor would only spin on auth
    /// failures, so it stays idle until login or unlock restores one.
    fn start_messaging_ws(self: &Arc<Self>, service: Arc<MessagingService>) {
        let logged_in = matches!(service.session_status(), Ok(status) if status.logged_in);
        if !logged_in {
            return;
        }
        let mut slot = lock(&self.ws);
        if slot
            .as_ref()
            .is_some_and(|existing| !supervisor_finished(existing))
        {
            // Idempotent by design: every foreground signal funnels here
            // (native `didBecomeActive` and unlock paths alike), and a running
            // supervisor must never be replaced — that would drop a live
            // connection and reset its backoff.
            return;
        }
        let (shutdown, receiver) = watch::channel(false);
        let mine = shutdown.clone();
        let inner = Arc::downgrade(self);
        let task = tauri::async_runtime::spawn(async move {
            service.run_websocket(receiver).await;
            // Terminal close codes end the loop on their own; release the
            // slot so the next Home visit can reconnect.
            if let Some(inner) = inner.upgrade() {
                let mut slot = lock(&inner.ws);
                if slot
                    .as_ref()
                    .is_some_and(|ws| ws.shutdown.same_channel(&mine))
                {
                    *slot = None;
                }
            }
        });
        *slot = Some(MessagingWs {
            shutdown,
            _task: task,
        });
    }

    /// Signals the supervisor to stop and lets it exit on its own; never blocks
    /// the caller (the kernel's backoff sleep is interruptible by the watch).
    fn stop_messaging_ws(&self) {
        let handle = lock(&self.ws).take();
        if let Some(ws) = handle {
            let _ = ws.shutdown.send(true);
        }
    }

    /// Rebuilds the service after an unlock and reconnects when logged in.
    fn resume_messaging(self: &Arc<Self>) {
        // messaging() already logged the cause of a failure; stay closed.
        if let Ok(service) = self.messaging() {
            self.start_messaging_ws(service);
        }
    }

    /// Foreground reconnection: a hard lock already stopped the supervisor
    /// and closed the network gate, so only an unlocked vault resumes.
    fn resume_messaging_if_unlocked(self: &Arc<Self>) {
        if self.is_unlocked() {
            self.resume_messaging();
        }
    }

    /// Unlock tail, run in the same blocking task as the unlock itself
    /// (design §5.5): build the ready service first, then open the network gate
    /// and start the supervisor on that service. A failed build — or a failed
    /// enable — is logged only; the vault stays unlocked and Home's
    /// `network_enable` retries later.
    fn resume_after_unlock(self: &Arc<Self>) {
        if !self.is_unlocked() {
            return;
        }
        let service = match self.messaging() {
            Ok(service) => service,
            Err(error) => {
                log_warn(&format!(
                    "messaging not ready after unlock ({:?}); gate stays closed",
                    error.code
                ));
                return;
            }
        };
        if let Ok(session) = self.session() {
            if session.network_enable().is_err() {
                log_warn("network gate enable failed after unlock; supervisor stays down");
                return;
            }
        }
        let push_service = Arc::clone(&service);
        let push_lock = Arc::clone(&self.push_lock);
        let inner = Arc::clone(self);
        self.start_messaging_ws(service);
        tauri::async_runtime::spawn(async move {
            let _push_guard = push_lock.lock().await;
            inner.settle_late_push_enable();
            push_service.sync_push_registration().await;
        });
    }

    fn spawn_push_foreground_reconcile(self: &Arc<Self>) {
        let inner = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            inner.reconcile_push_foreground().await;
        });
    }

    async fn reconcile_push_foreground(self: &Arc<Self>) {
        self.platform.clear_late_push_enable_on_denial();
        if !self.is_unlocked() {
            return;
        }
        if !self
            .session()
            .map(|session| session.network_enabled())
            .unwrap_or(false)
        {
            return;
        }
        let Ok(service) = self.messaging() else {
            return;
        };
        if !service
            .session_status()
            .map(|status| status.logged_in)
            .unwrap_or(false)
        {
            return;
        }
        // Re-read OS permission/status through the kernel sync. Permission loss
        // or recovery never flips the app-level intent: the kernel decides
        // unregister/re-register from the current gated state; any platform
        // ensure only runs when permission is already granted and never prompts.
        let _push_guard = self.push_lock.lock().await;
        self.settle_late_push_enable();
        service.sync_push_registration().await;
    }

    fn messaging_db_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        std::fs::create_dir_all(dir).map_err(|_| {
            log_warn("messaging data directory is unavailable; messaging stays closed");
            error::internal()
        })?;
        Ok(dir.join(SECURE_DIR).join(MESSAGES_DB_FILE))
    }

    fn settings_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        Ok(dir.join(SECURE_DIR).join(SETTINGS_FILE))
    }

    /// Builds the settings store on first use. Directory attributes do not
    /// protect files created later, so the file is tagged explicitly after a
    /// create and after every atomic replacement.
    fn settings_store(&self) -> Result<Arc<SettingsStore>, CommandError> {
        let mut guard = lock(&self.settings_store);
        self.settings_store_locked(&mut guard)
    }

    /// [`settings_store`](Self::settings_store) with the slot guard already
    /// held: "store created" and "hard-lock interval published" are one step
    /// against every other settings writer.
    fn settings_store_locked(
        &self,
        guard: &mut MutexGuard<'_, Option<Arc<SettingsStore>>>,
    ) -> Result<Arc<SettingsStore>, CommandError> {
        self.ensure_erase_settled()?;
        if let Some(store) = guard.as_ref() {
            return Ok(Arc::clone(store));
        }
        let path = self.settings_path()?;
        let store = Arc::new(SettingsStore::open(&path, DEFAULT_AUTO_LOCK_MINUTES)?);
        // Cold start: a resume before the first settings command must decide
        // with the persisted interval, not the compiled-in default.
        self.sync_hard_lock_ms(&store.settings_get());
        crate::storage::set_file_protection_complete(&path).map_err(|_| error::internal())?;
        **guard = Some(Arc::clone(&store));
        Ok(store)
    }

    /// Mirrors the persisted hard-lock interval into the atomic the resume path
    /// reads. Called after the store opens and after every successful update; a
    /// stale value would decide the next resume with the old interval.
    fn sync_hard_lock_ms(&self, settings: &Settings) {
        self.hard_lock_ms.store(
            u64::from(settings.auto_lock_minutes) * 60_000,
            Ordering::SeqCst,
        );
    }

    fn settings_get(&self) -> Result<Settings, CommandError> {
        Ok(self.settings_store()?.settings_get())
    }

    /// The persisted `autoLockMinutes` drives the hard-lock threshold through
    /// `sync_hard_lock_ms`; the soft lock stays fixed at two minutes.
    fn settings_update(&self, request: SettingsUpdateRequest) -> Result<Settings, CommandError> {
        let interval_changed = request.patch.cache_cleanup_interval.is_some();
        // One slot guard covers the persisted update and the atomic sync, so
        // no other settings writer can publish a threshold in between.
        let mut guard = lock(&self.settings_store);
        let store = self.settings_store_locked(&mut guard)?;
        let settings = store.settings_update(request)?;
        self.sync_hard_lock_ms(&settings);
        drop(guard);
        crate::storage::set_file_protection_complete(store.path())
            .map_err(|_| error::internal())?;
        if interval_changed {
            // A shorter interval may already be due; a longer one just waits.
            self.cleanup_if_due(SystemClock::new().now_ms());
        }
        Ok(settings)
    }

    fn cache_stats(&self, now_ms: u64) -> Result<CacheStatsResponse, CommandError> {
        let db = self.messaging_db_path()?;
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let orphans = lock(&self.startup_orphans).clone();
        Ok(cache_stats_response(&db, dir, &orphans, now_ms))
    }

    fn cache_clear(&self, request: CacheClearRequest) -> Result<CacheClearResponse, CommandError> {
        let wants_view = request.scopes.is_none()
            || request
                .scopes
                .as_ref()
                .is_some_and(|scopes| scopes.contains(&CacheCategory::ViewCache));
        // Fixed order: maintenance lease → cleanup_ops (design §5.4). A busy
        // fence skips the pass instead of stalling the command; the kernel
        // view cache and received copies are regenerable either way.
        let Some(lease) =
            self.try_maintenance_lease(MAINTENANCE_LEASE_TIMEOUT, "cache clear")
        else {
            return Err(error::internal());
        };
        let db = self.messaging_db_path()?;
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let response = {
            let _cleanup = lock(&self.cleanup_ops);
            let mut orphans = lock(&self.startup_orphans);
            cache_clear_response(&lease, &db, dir, &mut orphans, request.scopes)
        };
        drop(lease);
        let response = response?;
        if wants_view {
            // Independent best-effort sweep: even a `ViewCache.ok == false`
            // result does not skip the WebView browsing-data clear. The
            // response shape and byte/file counts stay exactly as computed.
            self.clear_webview_data("cache-clear");
        }
        Ok(response)
    }

    /// `media_cleanup_temp`: discards unfinished drafts. The lease is taken at
    /// the command entry (before `cleanup_ops`) so the delete cannot interleave
    /// with a two-phase adopt (design §5.4, drafts row). A busy fence removes
    /// nothing this time; the next lock clears drafts as usual.
    fn media_cleanup_temp(&self) -> Result<u32, CommandError> {
        let Some(_lease) =
            self.try_maintenance_lease(MAINTENANCE_LEASE_TIMEOUT, "draft cleanup")
        else {
            return Ok(0);
        };
        let _cleanup = lock(&self.cleanup_ops);
        let dir = self.media_data_dir()?;
        crate::media::cleanup_temp(&dir)
    }

    fn account_delete_marker_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        Ok(dir.join(SECURE_DIR).join(ACCOUNT_DELETE_MARKER_FILE))
    }

    /// Reads the breakpoint marker as three states. A marker that exists but
    /// cannot be trusted is neither followed nor ignored: treating it as
    /// absent could lose the only record that the server accepted a deletion,
    /// so it reads as `Suspicious` and blocks new vaults.
    fn read_account_delete_marker(&self) -> AccountDeleteMarkerState {
        let Ok(path) = self.account_delete_marker_path() else {
            return AccountDeleteMarkerState::Missing;
        };
        match std::fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_file() => {}
            Ok(_) => {
                log_warn("account delete marker suspicious: not a regular file");
                return AccountDeleteMarkerState::Suspicious;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return AccountDeleteMarkerState::Missing;
            }
            Err(_) => {
                log_warn("account delete marker suspicious: metadata unavailable");
                return AccountDeleteMarkerState::Suspicious;
            }
        }
        match std::fs::read(&path) {
            Ok(bytes) if bytes.is_empty() => {
                log_warn("account delete marker suspicious: empty");
                AccountDeleteMarkerState::Suspicious
            }
            Ok(bytes) => match AccountDeleteMarker::from_bytes(&bytes) {
                Some(marker) => AccountDeleteMarkerState::Valid(marker),
                None => {
                    log_warn("account delete marker suspicious: unreadable content");
                    AccountDeleteMarkerState::Suspicious
                }
            },
            Err(_) => {
                log_warn("account delete marker suspicious: read failed");
                AccountDeleteMarkerState::Suspicious
            }
        }
    }

    /// Atomically publishes the marker (tmp + rename) with owner-only mode and
    /// `FileProtectionComplete`.
    fn write_account_delete_marker(
        &self,
        marker: &AccountDeleteMarker,
    ) -> Result<(), CommandError> {
        use std::io::Write;

        let path = self.account_delete_marker_path()?;
        let secure = path.parent().ok_or_else(error::internal)?;
        std::fs::create_dir_all(secure).map_err(|_| error::internal())?;
        let tmp = secure.join(format!(".account-delete-{}.tmp", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|_| error::internal())?;
        file.write_all(&marker.to_bytes())
            .map_err(|_| error::internal())?;
        file.sync_all().map_err(|_| error::internal())?;
        drop(file);
        // Tag the temp before publishing so the final name is never visible
        // without FileProtectionComplete.
        if crate::storage::set_file_protection_complete(&tmp).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(error::internal());
        }
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(error::internal());
        }
        Ok(())
    }

    /// Removes the marker so the remediation entry can unblock the app. A
    /// regular file or symlink is unlinked (never followed); a directory is
    /// removed only when empty, so a non-empty or failing path stays latched.
    /// Absent counts as success.
    fn remove_account_delete_marker(&self) -> bool {
        let Ok(path) = self.account_delete_marker_path() else {
            return false;
        };
        match std::fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
            Ok(metadata) if metadata.is_dir() => std::fs::remove_dir(&path).is_ok(),
            Ok(_) => match std::fs::remove_file(&path) {
                Ok(()) => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => false,
            },
        }
    }

    /// Synchronous preflight: verify the password (duress is rejected like a
    /// wrong one inside the kernel), then either erase locally (deleteServer
    /// false, or the network gate is already closed) or write the `intent`
    /// marker and hand back the service for the signed request.
    fn account_delete_begin(
        &self,
        request: AccountDeleteRequest,
    ) -> Result<AccountDeleteOutcome, CommandError> {
        // Deliberately no `ensure_erase_settled` here: this command is the
        // remediation entry, and an incomplete or suspicious erase is exactly
        // what it repairs. Every other entry stays behind the gate.
        let session = self.session_arc()?;
        session.verify_delete_password(&request.password)?;
        // An accepted marker means the server already took the deletion and
        // only the local erase is owed. Finish that here and never resend:
        // clearing the marker first and then failing on the network would
        // lose the only evidence that the account is gone server-side.
        if let AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
            task_id,
            accepted_at,
        }) = self.read_account_delete_marker()
        {
            self.erase_local_data()?;
            if !self.remove_account_delete_marker() {
                log_warn(
                    "account delete: accepted marker removal failed; new vaults stay blocked",
                );
                self.erase_failed.store(true, Ordering::SeqCst);
                return Err(error::internal());
            }
            return Ok(AccountDeleteOutcome::Local(AccountDeleteResponse {
                task_id: Some(task_id),
                accepted_at: Some(accepted_at),
                already_accepted: Some(true),
            }));
        }
        if !request.delete_server || !session.network_enabled() {
            if session.network_enabled() {
                // Local-only erase still owes the same bounded best-effort push
                // unregister as logout before the credentials disappear; a
                // failure or closed gate never blocks the erase.
                if let Ok(service) = self.messaging_for_remediation() {
                    service.push_unregister_before_local_erase();
                }
            }
            self.erase_local_data()?;
            // A stale intent from an earlier failed attempt must not outlive
            // the local erase; an accepted marker would erase a future
            // account's data at the next startup. A marker that survives the
            // erase means the app is not actually clean, so the command must
            // report failure instead of letting the UI claim success.
            if !self.remove_account_delete_marker() {
                log_warn("account delete: stale marker removal failed; new vaults stay blocked");
                self.erase_failed.store(true, Ordering::SeqCst);
                return Err(error::internal());
            }
            return Ok(AccountDeleteOutcome::Local(
                AccountDeleteResponse::default(),
            ));
        }
        // The server path needs the signing key; surface VAULT_LOCKED before
        // any marker exists (contract §2.4).
        session.comm_public_key()?;
        // A marker left as a directory (or any other shape) would make the
        // rename below fail, so an online retry could never get past the
        // preflight. Clear whatever the safe rules allow first, before the
        // service opens the database; a non-empty directory or a failing
        // unlink keeps the app latched and sends no request. The accepted
        // marker was already handled above and never reaches this point.
        if !self.remove_account_delete_marker() {
            log_warn("account delete: marker could not be cleared; online retry stays blocked");
            self.erase_failed.store(true, Ordering::SeqCst);
            return Err(error::internal());
        }
        // The service must exist before the marker: a build failure means no
        // request was sent, so no breakpoint is left behind. The delete path
        // uses the remediation accessor for the same reason as above.
        let service = self.messaging_for_remediation()?;
        self.write_account_delete_marker(&AccountDeleteMarker::Intent)?;
        Ok(AccountDeleteOutcome::Online(service))
    }

    /// Runs after a 2xx. The accepted marker is published before the erase and
    /// only removed once the erase completed; a removal failure blocks new
    /// vaults and fails the command (the marker would otherwise erase a future
    /// account's data).
    fn account_delete_finish(
        &self,
        accepted: AccountDeleteAccepted,
    ) -> Result<AccountDeleteResponse, CommandError> {
        self.write_account_delete_marker(&AccountDeleteMarker::Accepted {
            task_id: accepted.task_id.clone(),
            accepted_at: accepted.accepted_at,
        })?;
        self.erase_local_data()?;
        if !self.remove_account_delete_marker() {
            log_warn("account delete: marker removal failed; new vaults stay blocked");
            self.erase_failed.store(true, Ordering::SeqCst);
            return Err(error::internal());
        }
        Ok(AccountDeleteResponse {
            task_id: Some(accepted.task_id),
            accepted_at: Some(accepted.accepted_at),
            already_accepted: accepted.already_accepted,
        })
    }

    /// Account-deletion erase, shell side. The caller must have verified the
    /// password and, when requested, submitted the signed server request.
    ///
    /// The kernel destroys the keystore, biometric Keychain item and preview;
    /// this function then drops every cached service and removes the remaining
    /// whitelisted data. A keystore failure latches the session closed; other
    /// failures are logged and retried by the startup residual cleanup. The
    /// WebView clear is best effort and never blocks the erase.
    fn erase_local_data(&self) -> Result<(), CommandError> {
        let _guard = lock(&self.erase_ops);
        // Stop any pending membership replay before deleting its store.
        crate::purchases::cancel_replay();
        // Stay blocked from the first step; only a fully complete erase may
        // lift the block (and a restart retries whatever failed).
        self.erase_failed.store(true, Ordering::SeqCst);
        let session = self.session_arc()?;
        // Close the gate first: no new request may start, and the kernel
        // discards anything that was already in flight.
        session.network_gate().disable();
        self.stop_messaging_ws();
        if let Some(service) = lock(&self.messaging).as_ref() {
            service.erase_credentials();
            // Close the SQLite handle explicitly before the file disappears:
            // an open connection could recreate -wal/-shm during removal.
            service.db().close();
        }
        // Vault work runs before the fence: `erase_vault_credentials` fires
        // the kernel lock hook, which takes its own lease, bumps the epoch and
        // clears the kernel temp (design §5.5). Latching first would make that
        // lease fail and leave the epoch un-bumped.
        let kernel = session.erase_vault_credentials();
        if kernel.is_err() {
            log_warn("account erase: keystore wipe failed; unlock stays closed");
        }
        self.push_close_gen.fetch_add(1, Ordering::SeqCst);
        let push_intent_ok = if self.platform.reset_push_intent().is_err() {
            log_warn("account erase: push intent could not be cleared");
            false
        } else {
            true
        };
        self.reset_kernel_push_bookkeeping();
        *lock(&self.messaging) = None;
        // An account erase raises a fresh login-boundary generation. The
        // kernel's `erase_credentials` may also emit `SessionUpdated` (whose
        // sink increments too); both increments are harmless and idempotent.
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        let mut settings_slot = lock(&self.settings_store);
        // Reset the threshold before dropping the settings cache. A resume
        // decision landing between the two statements judges against the new
        // default while the cache still reads the old tier — a brief "locks
        // more than configured" state. That direction is the only allowed
        // one: a window that keeps the stale-high tier and therefore locks
        // less would violate the hard-lock guarantee, so the atomic value is
        // reset first and the cache second, and this order must not be
        // flipped back. The guard does not close that window by itself:
        // `apply_resume` reads the bare atomic without taking it, so only the
        // order keeps a resume from judging with the stale-low tier. (The
        // vault is already erased here, so any such decision is a no-op
        // either way.)
        self.hard_lock_ms.store(DEFAULT_HARD_LOCK_SETTING_MS, Ordering::SeqCst);
        *settings_slot = None;
        drop(settings_slot);
        *lock(&self.startup_orphans) = DraftOrphans::default();
        *lock(&self.background_at_ms) = None;
        self.cleanup_attempts.store(0, Ordering::SeqCst);
        self.soft_locked.store(false, Ordering::SeqCst);
        self.preview_reasons.store(0, Ordering::SeqCst);
        crate::screen_guard::refresh();
        self.app_locked_reported.store(false, Ordering::SeqCst);

        // Deletion segment: take the lease, then latch while holding it. The
        // latch refuses every new read/lease, so it must come after the hook
        // (above) and after this lease; it is cleared only once every delete
        // below succeeded.
        let Some(lease) = self.blocking_maintenance_lease("account erase") else {
            return Err(error::internal());
        };
        lease.set_erase_latched();
        let mut complete = kernel.is_ok() && push_intent_ok;
        {
            let _cleanup = lock(&self.cleanup_ops);
            let Ok(dir) = self.data_dir.as_ref() else {
                return Err(error::internal());
            };
            let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);
            if dir.join(SECURE_DIR).exists() && cache_view_clear_locked(&lease, &db).is_err() {
                log_warn("account erase: kernel view cache could not be cleared");
                complete = false;
            }
            if crate::media::cleanup_all(dir).is_err() {
                log_warn("account erase: shell media could not be cleared");
                complete = false;
            }
            if !remove_media_objects_dir(dir) {
                log_warn("account erase: media ciphertext store could not be cleared");
                complete = false;
            }
            if crate::purchases::clear_pending_store(dir).is_err() {
                log_warn("account erase: pending membership store could not be cleared");
                complete = false;
            }
            for path in [
                db.clone(),
                with_suffix(&db, "-wal"),
                with_suffix(&db, "-shm"),
                with_suffix(&db, "-journal"),
                dir.join(SECURE_DIR).join(SETTINGS_FILE),
                dir.join(SECURE_DIR).join("push-state.json"),
            ] {
                if !remove_file_best_effort(&path) {
                    complete = false;
                }
            }
            let (removed_temps, temps_ok) = remove_temp_files(&dir.join(SECURE_DIR), ".settings-");
            if !temps_ok {
                log_warn("account erase: a stale settings temp file could not be removed");
                complete = false;
            } else if removed_temps > 0 {
                log_warn("account erase: stale settings temp files removed");
            }
            let (removed_marker_temps, marker_temps_ok) =
                remove_temp_files(&dir.join(SECURE_DIR), ".account-delete-");
            if !marker_temps_ok {
                log_warn("account erase: a stale account-delete temp file could not be removed");
                complete = false;
            } else if removed_marker_temps > 0 {
                log_warn("account erase: stale account-delete temp files removed");
            }
            // The session already tried; these are explicit idempotent retries
            // so the erase also covers a session that was never built in this
            // process.
            if crate::keychain::refresh_token_store().clear().is_err() {
                log_warn("account erase: refresh token Keychain item could not be cleared");
                complete = false;
            }
            // Host builds have no biometric Keychain port (a NotConfigured
            // stub), so only a device failure counts here.
            #[cfg(target_os = "ios")]
            if self.platform.delete_biometric_key().is_err() {
                log_warn("account erase: biometric Keychain item could not be cleared");
                complete = false;
            }
            self.clear_webview_data("account-erase");
        }
        // A complete erase lifts the latch. A failed one keeps it set: the
        // process stays fail-closed (no erase retry, service build or write is
        // accepted), and the deletion segment is retried in full by the
        // startup residual pass of the next process (design §5.6).
        // `account_delete_begin` reports failure while the latch is set
        // instead of bypassing it with its own lease.
        if complete {
            lease.clear_erase_latched();
        }
        drop(lease);
        // A failure anywhere above keeps this process fail-closed: a new
        // vault must not be minted on top of the residue.
        self.erase_failed.store(!complete, Ordering::SeqCst);
        if complete {
            Ok(())
        } else {
            Err(error::internal())
        }
    }

    /// Best-effort WebView storage clear; a missing app handle (host tests),
    /// a missing window or a platform failure is logged with the static reason
    /// label, never fatal. The test trace is recorded before the early return
    /// so host tests observe every call.
    fn clear_webview_data(&self, reason: &'static str) {
        #[cfg(test)]
        lock(&self.webview_clear_calls).push(reason);
        let Some(app) = self.messaging_events.app.get() else {
            log_warn(&format!(
                "webview browsing-data clear skipped ({reason}): no app handle"
            ));
            return;
        };
        let Some(window) = app.get_webview_window("main") else {
            log_warn(&format!(
                "webview browsing-data clear skipped ({reason}): no webview window"
            ));
            return;
        };
        if window.clear_all_browsing_data().is_err() {
            log_warn(&format!("webview browsing-data clear failed ({reason})"));
        } else {
            crate::log::log_line(&format!(
                "keel: webview browsing-data clear dispatched ({reason})"
            ));
        }
    }

    /// Startup pass for an interrupted erase: when the keystore file is
    /// **absent**, remove the whitelisted account data an earlier erase may
    /// have left behind. Runs before the first paint.
    ///
    /// Only `NotFound` triggers this: an unreadable, truncated, zero-length or
    /// otherwise suspicious keystore keeps every file for the user to resolve,
    /// so a damaged vault can never silently lose messages.
    fn cleanup_residual_account_data(&self) {
        let Ok(dir) = self.data_dir.as_ref() else {
            return;
        };
        let keystore = dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        // A server-accepted deletion is completed locally exactly once; the
        // marker is removed only after the erase finished, and startup never
        // resends the request. An `intent` marker is left untouched: the UI
        // offers retry or "clear this device only". A suspicious marker is
        // latched and stops cleanup: it may be the only record that the server
        // accepted, so it must never be silently ignored. The one exception is
        // a marker with no keystore left to protect: the account is already
        // gone, so the residual cleanup below finishes the job and then
        // removes the marker, which is otherwise a permanent deadlock (the
        // delete command cannot verify a password for a missing vault).
        let mut clear_marker_after_cleanup = false;
        match self.read_account_delete_marker() {
            AccountDeleteMarkerState::Suspicious => {
                match std::fs::symlink_metadata(&keystore) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        clear_marker_after_cleanup = true;
                    }
                    _ => {
                        self.erase_failed.store(true, Ordering::SeqCst);
                        log_warn(
                            "account delete marker suspicious; account creation stays blocked",
                        );
                        return;
                    }
                }
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. }) => {
                if self.erase_local_data().is_err() {
                    log_warn("accepted account delete: local erase incomplete; staying fail-closed");
                    return;
                }
                if !self.remove_account_delete_marker() {
                    log_warn(
                        "accepted account delete: marker removal failed; new vaults stay blocked",
                    );
                    self.erase_failed.store(true, Ordering::SeqCst);
                }
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent)
            | AccountDeleteMarkerState::Missing => {}
        }
        // A persisted wipe marker proves an erase started and did not finish.
        // Retrying it here is the only force-delete entry outside the account
        // flow; regular vault operations keep refusing to load that keystore.
        if with_suffix(&keystore, ".wipe-pending").exists() {
            // A wipe attempt starts the next vault from default push state even
            // if the retry fails closed.
            self.push_close_gen.fetch_add(1, Ordering::SeqCst);
            if self.platform.reset_push_intent().is_err() {
                log_warn("residual cleanup: push intent could not be cleared");
                self.erase_failed.store(true, Ordering::SeqCst);
            }
            let retried = match self.session_arc() {
                Ok(session) => session.erase_vault_credentials().is_ok(),
                Err(_) => false,
            };
            if !retried {
                log_warn("residual cleanup: keystore wipe retry failed; staying fail-closed");
                self.erase_failed.store(true, Ordering::SeqCst);
                return;
            }
        }
        match std::fs::symlink_metadata(&keystore) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // The keystore is absent (first run or interrupted erase):
                // no vault may inherit an earlier push intent, pending
                // unregister marker or registered hint.
                self.push_close_gen.fetch_add(1, Ordering::SeqCst);
                if self.platform.reset_push_intent().is_err() {
                    log_warn("residual cleanup: push intent could not be cleared");
                    self.erase_failed.store(true, Ordering::SeqCst);
                }
                self.reset_kernel_push_bookkeeping();
            }
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    log_warn("residual cleanup skipped: keystore path is a symlink");
                } else if metadata.is_dir() {
                    log_warn("residual cleanup skipped: keystore path is not a file");
                } else if metadata.len() == 0 {
                    log_warn("residual cleanup skipped: keystore is empty");
                }
                return;
            }
            Err(_) => {
                log_warn("residual cleanup skipped: keystore could not be inspected");
                return;
            }
        }
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);
        // Startup residual cleanup is a destructive segment: fence write side
        // then `cleanup_ops`, never the reverse (design §5.4). The handle was
        // created before `CoreState::new`, so this shares the lock with every
        // later build.
        let Some(lease) = self.blocking_maintenance_lease("residual cleanup") else {
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn("residual cleanup skipped: storage fence unavailable; staying fail-closed");
            return;
        };
        let _cleanup = lock(&self.cleanup_ops);
        crate::purchases::cancel_replay();
        let mut complete = true;
        if cache_view_clear_locked(&lease, &db).is_err() {
            complete = false;
        }
        if crate::media::cleanup_all(dir).is_err() {
            complete = false;
        }
        if !remove_media_objects_dir(dir) {
            complete = false;
        }
        if crate::purchases::clear_pending_store(dir).is_err() {
            complete = false;
        }
        let mut removed = 0u32;
        for path in [
            db.clone(),
            with_suffix(&db, "-wal"),
            with_suffix(&db, "-shm"),
            with_suffix(&db, "-journal"),
            dir.join(SECURE_DIR).join(SETTINGS_FILE),
            dir.join(SECURE_DIR).join("push-state.json"),
        ] {
            let existed = path.exists();
            if remove_file_best_effort(&path) {
                if existed {
                    removed += 1;
                }
            } else {
                complete = false;
            }
        }
        // A failed settings or marker rewrite can leave a stale `.tmp`; the
        // sweep is idempotent and only touches regular files.
        let (removed_temps, temps_ok) = remove_temp_files(&dir.join(SECURE_DIR), ".settings-");
        removed += removed_temps;
        if !temps_ok {
            complete = false;
        }
        let (removed_marker_temps, marker_temps_ok) =
            remove_temp_files(&dir.join(SECURE_DIR), ".account-delete-");
        removed += removed_marker_temps;
        if !marker_temps_ok {
            complete = false;
        }
        // Idempotent credential retries: no session was built in this process,
        // but a previous one may have left the Keychain items behind.
        if crate::keychain::refresh_token_store().clear().is_err() {
            log_warn("residual cleanup: refresh token Keychain item could not be cleared");
            complete = false;
        }
        #[cfg(target_os = "ios")]
        if self.platform.delete_biometric_key().is_err() {
            log_warn("residual cleanup: biometric Keychain item could not be cleared");
            complete = false;
        }
        if removed > 0 {
            log_warn(&format!("residual account data removed ({removed} entries)"));
        }
        if clear_marker_after_cleanup {
            // No keystore protects this marker: a complete residual cleanup
            // plus a clearable marker means the account is gone. Anything
            // short of that stays fail-closed.
            if complete && self.remove_account_delete_marker() {
                self.erase_failed.store(false, Ordering::SeqCst);
                log_warn("suspicious account delete marker cleared after residual cleanup");
            } else {
                self.erase_failed.store(true, Ordering::SeqCst);
                log_warn(
                    "suspicious marker remediation incomplete; account creation stays blocked",
                );
            }
            return;
        }
        if !complete {
            // Residue is still reachable: no new vault may be created on it.
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn("residual cleanup incomplete; account creation stays blocked");
        }
    }

    /// Captures the draft leftovers present before the first paint. Must run
    /// on the setup thread: a draft created by the UI later is user data.
    fn capture_startup_orphans(&self) {
        let Ok(dir) = self.data_dir.as_ref() else {
            return;
        };
        *lock(&self.startup_orphans) = crate::media::cache::scan_draft_orphans(dir);
    }

    /// Background startup pass: kernel view cache, received copies and the
    /// startup-captured orphans. A failure is logged only and keeps the run
    /// due for the next foreground check.
    fn startup_maintenance(&self) {
        let now = SystemClock::new().now_ms();
        if self.run_maintenance() {
            match self.settings_store() {
                Ok(store) => {
                    if store
                        .record_cleanup_run(now, CleanupResult::Succeeded)
                        .is_err()
                    {
                        log_warn("cache cleanup result could not be persisted");
                    }
                }
                Err(_) => log_warn("settings unavailable; cleanup time not recorded"),
            }
            self.cleanup_attempts.store(0, Ordering::SeqCst);
        } else {
            log_warn("startup cache maintenance was incomplete; it retries later");
        }
    }

    /// Foreground check. Partial failures do not advance `lastRunAt`, so the
    /// next resume retries; each process tries at most three times.
    fn cleanup_if_due(&self, now_ms: u64) {
        if self.cleanup_attempts.load(Ordering::SeqCst) >= MAX_AUTOMATIC_CLEANUP_ATTEMPTS {
            return;
        }
        let store = match self.settings_store() {
            Ok(store) => store,
            Err(_) => {
                log_warn("settings unavailable; automatic cache cleanup skipped");
                return;
            }
        };
        if !store.cleanup_due(now_ms) {
            return;
        }
        if self.run_maintenance() {
            if store
                .record_cleanup_run(now_ms, CleanupResult::Succeeded)
                .is_err()
            {
                log_warn("automatic cache cleanup result could not be persisted");
            }
            self.cleanup_attempts.store(0, Ordering::SeqCst);
        } else {
            self.cleanup_attempts.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn run_maintenance(&self) -> bool {
        // Fixed order: maintenance lease → cleanup_ops (design §5.4). The
        // startup pass and the foreground due-check share it, so a background
        // sweep can never race an erase's deletion segment.
        let Some(lease) = self.blocking_maintenance_lease("cache maintenance") else {
            return false;
        };
        let _guard = lock(&self.cleanup_ops);
        let Ok(dir) = self.data_dir.as_ref() else {
            return false;
        };
        let Ok(db) = self.messaging_db_path() else {
            return false;
        };
        let kernel_ok = cache_view_clear_locked(&lease, &db).is_ok();
        let received = crate::media::cache::clear_received(dir);
        let orphans = {
            let mut manifest = lock(&self.startup_orphans);
            crate::media::cache::clear_draft_orphans(dir, &mut manifest)
        };
        kernel_ok && received.ok && orphans.ok
    }
}

/// Thin adapter over the shared lock policy. This is the only place the shell
/// holds the elapsed/gate/unlocked inputs; the policy itself lives in
/// `keel-platform`. `hard_lock_ms` comes from the persisted `autoLockMinutes`
/// (mirrored by `CoreInner::sync_hard_lock_ms`); the soft threshold stays
/// fixed.
pub fn resume_action(
    elapsed_ms: u64,
    hard_lock_ms: u64,
    soft_enabled: bool,
    unlocked: bool,
    already_soft: bool,
) -> LockAction {
    evaluate_lock(
        elapsed_ms,
        hard_lock_ms,
        soft_enabled,
        unlocked,
        already_soft,
    )
}

/// What one foreground event triggers. The background interval is optional:
/// the system may drop one side of the background/foreground pair, so
/// messaging is resumed either way and only the lock/session path needs the
/// timestamp.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ForegroundAction {
    lock_elapsed: Option<u64>,
    resume_messaging: bool,
}

fn foreground_action(lock_elapsed: Option<u64>) -> ForegroundAction {
    ForegroundAction {
        lock_elapsed,
        resume_messaging: true,
    }
}

/// Shell-internal replay query for the WebView. Not part of the contract
/// command catalog; returns only `"active"` or `"background"` (no payload
/// enrichment). An early DidBecomeActive before JS listeners attached is
/// recovered by this authoritative snapshot.
#[tauri::command]
pub fn app_state_get(app: tauri::AppHandle, state: tauri::State<'_, CoreState>) -> String {
    // JS subscription-ready trigger: replay the authoritative state through
    // the two existing events, then return the same snapshot as a fallback
    // for callers whose event delivery raced the query.
    state.replay_current_app_state_to(&app);
    state.current_app_state().to_owned()
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Weak;

    use keel_contracts::error::ErrorCode;
    use keel_contracts::settings::{AUTO_LOCK_MINUTES_OPTIONS, CacheCleanupInterval, SettingsPatch};
    use keel_platform::DEFAULT_HARD_LOCK_MS;
    use keel_platform::PlatformErrorCode;
    use keel_session::messaging::clock::SystemClock;
    use keel_session::messaging::db::{DbError, MessageDb};
    use keel_session::messaging::error::TransportError;
    use keel_session::messaging::tokens::{MemoryTokenStore, RefreshTokenStore, TokenError};
    use keel_session::messaging::transport::{HttpResponse, HttpTransport, MockHttp};
    use keel_session::messaging::ws::conn::{WsConnection, WsConnector, WsEvent, WsFuture};

    use crate::clock::{Clock, TestClock};

    #[test]
    fn a_failed_logout_keeps_the_messaging_supervisor_running() {
        let mut stops = 0;
        let failed = finish_session_logout(Err(error::internal()), || stops += 1);
        assert!(failed.is_err());
        assert_eq!(stops, 0, "a failed logout must not stop the WS supervisor");

        let done = finish_session_logout(Ok(SessionLogoutResponse { logged_out: true }), || {
            stops += 1
        })
        .expect("logout");
        assert!(done.logged_out);
        assert_eq!(stops, 1, "a successful logout stops it once");
    }

    const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const PASSWORD: &str = "eight8888";
    const NEW_PASSWORD: &str = "nine9999";
    const DURESS: &str = "duress-pass-16";
    /// `crates/keel-core/src/keys.rs` pins this key for the all-zero-entropy
    /// BIP-39 vector above.
    const WALLET_KEY: &str = "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727";

    fn phrase_words() -> Vec<String> {
        PHRASE.split(' ').map(str::to_owned).collect()
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-ios-core-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn settings_patch(interval: Option<&str>) -> SettingsPatch {
        SettingsPatch {
            auto_decrypt: None,
            auto_lock_minutes: None,
            message_expiry_secs: None,
            cache_cleanup_interval: interval.map(str::to_owned),
        }
    }

    fn write_file(path: &std::path::Path, bytes: &[u8]) -> PathBuf {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("parent dir");
        }
        std::fs::write(path, bytes).expect("write file");
        path.to_path_buf()
    }

    #[test]
    fn settings_file_is_created_under_secure_with_mobile_defaults() {
        let dir = temp_dir("settings-defaults");
        let inner = test_core(dir.clone());
        let settings = inner.settings_get().expect("settings");
        assert!(!settings.auto_decrypt);
        assert_eq!(settings.auto_lock_minutes, DEFAULT_AUTO_LOCK_MINUTES);
        assert_eq!(settings.message_expiry_secs, None);
        assert_eq!(settings.cache_cleanup_interval, CacheCleanupInterval::Daily);

        let path = dir.join(SECURE_DIR).join(SETTINGS_FILE);
        let raw = std::fs::read_to_string(&path).expect("settings file");
        assert!(raw.contains("\"cacheCleanupInterval\": \"daily\""));

        inner
            .settings_update(SettingsUpdateRequest {
                patch: settings_patch(Some("weekly")),
            })
            .expect("update");
        let reloaded = SettingsStore::open(&path, DEFAULT_AUTO_LOCK_MINUTES).expect("reload");
        assert_eq!(
            reloaded.settings_get().cache_cleanup_interval,
            CacheCleanupInterval::Weekly
        );
    }

    #[test]
    fn settings_update_maps_invalid_cycle_to_invalid_input() {
        let dir = temp_dir("settings-invalid");
        let inner = test_core(dir);
        let error = inner
            .settings_update(SettingsUpdateRequest {
                patch: settings_patch(Some("yearly")),
            })
            .expect_err("reject interval");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn cache_stats_report_kernel_view_cache_and_database_bytes() {
        let dir = temp_dir("cache-stats");
        let inner = test_core(dir.clone());
        let kernel = dir.join(SECURE_DIR).join("media-tmp").join("kernel");
        write_file(&kernel.join("a.jpg"), &[1, 2, 3]);
        write_file(&kernel.join("b.m4a"), &[4; 5]);
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);
        write_file(&db, &[0; 10]);
        write_file(&dir.join(SECURE_DIR).join("messages.db-wal"), &[0; 4]);

        let stats = inner.cache_stats(1234).expect("stats");
        assert_eq!(stats.total_bytes, 8);
        assert_eq!(stats.measured_at, 1234);
        assert!(stats.precise);
        assert_eq!(stats.user_data.database_bytes, 14);
        assert_eq!(stats.user_data.draft_bytes, 0);
        let view = stats
            .categories
            .iter()
            .find(|category| category.id == CacheCategory::ViewCache)
            .expect("view cache row");
        assert_eq!(view.bytes, 8);
        assert_eq!(view.file_count, Some(2));
        assert!(
            stats
                .categories
                .iter()
                .all(|category| category.id == CacheCategory::ViewCache || category.bytes == 0)
        );
    }

    #[test]
    fn cache_clear_maps_kernel_result_scopes_and_is_idempotent() {
        let dir = temp_dir("cache-clear");
        let inner = test_core(dir.clone());
        let kernel = dir.join(SECURE_DIR).join("media-tmp").join("kernel");
        write_file(&kernel.join("a.jpg"), &[1, 2, 3]);
        write_file(&kernel.join("b.m4a"), &[4; 5]);
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);
        write_file(&db, &[0; 10]);

        let cleared = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![CacheCategory::ViewCache]),
            })
            .expect("clear");
        assert_eq!(cleared.freed_bytes, 8);
        assert_eq!(cleared.skipped_active, 0);
        assert_eq!(cleared.results.len(), 1);
        assert_eq!(cleared.results[0].id, CacheCategory::ViewCache);
        assert_eq!(cleared.results[0].file_count, 2);
        assert!(cleared.results[0].ok);
        assert!(!kernel.join("a.jpg").exists());
        assert!(db.exists(), "the database is never cleared");

        let all = inner
            .cache_clear(CacheClearRequest { scopes: None })
            .expect("clear all");
        assert_eq!(all.results.len(), 5);
        assert_eq!(all.freed_bytes, 0, "idempotent");
    }

    const DAY_MS: u64 = 86_400_000;

    fn category(stats: &CacheStatsResponse, id: CacheCategory) -> &CacheCategoryStats {
        stats
            .categories
            .iter()
            .find(|category| category.id == id)
            .expect("category row")
    }

    #[test]
    fn cache_stats_merge_kernel_received_orphans_and_user_data() {
        let dir = temp_dir("cache-merge");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        write_file(&secure.join("media-tmp/kernel/a.jpg"), &[1, 2, 3]);
        write_file(&secure.join("media-tmp/shell/received/b.jpg"), &[4; 5]);
        write_file(&secure.join("media-tmp/shell/drafts/old.jpg"), &[6; 7]);
        write_file(&secure.join(MESSAGES_DB_FILE), &[0; 10]);
        write_file(&secure.join("messages.db-wal"), &[0; 2]);
        inner.capture_startup_orphans();

        let stats = inner.cache_stats(99).expect("stats");
        let view = category(&stats, CacheCategory::ViewCache);
        assert_eq!(view.bytes, 8, "kernel 3 + received 5");
        assert_eq!(view.file_count, Some(2));
        let orphan = category(&stats, CacheCategory::OrphanTemp);
        assert_eq!(orphan.bytes, 7);
        assert_eq!(orphan.file_count, Some(1));
        assert_eq!(category(&stats, CacheCategory::Thumbnails).bytes, 0);
        assert_eq!(category(&stats, CacheCategory::Logs).bytes, 0);
        assert_eq!(category(&stats, CacheCategory::Other).bytes, 0);
        assert_eq!(
            stats.total_bytes, 15,
            "view cache + orphan, never user data"
        );
        assert_eq!(stats.user_data.database_bytes, 12);
        assert_eq!(stats.user_data.draft_bytes, 7);
        assert!(stats.precise);
        assert_eq!(stats.measured_at, 99);
    }

    #[test]
    fn cache_stats_reports_media_object_bytes_and_precision() {
        let dir = temp_dir("cache-media-objects");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        write_file(&secure.join("media-objects/recv/a.ct"), &[1, 2, 3]);
        write_file(&secure.join("media-objects/sent/b.ct"), &[4; 5]);
        write_file(&secure.join("media-objects/tmp/c.part"), &[6; 2]);

        let stats = inner.cache_stats(7).expect("stats");
        assert_eq!(stats.user_data.media_objects_bytes, 10);
        assert!(stats.precise, "no skipped entry");
        assert_eq!(stats.total_bytes, 0, "user data is never cache");

        // A symlink inside the store makes the total a lower bound.
        std::os::unix::fs::symlink(
            secure.join("outside"),
            secure.join("media-objects/recv/link.ct"),
        )
        .expect("symlink");
        let stats = inner.cache_stats(8).expect("stats");
        assert_eq!(stats.user_data.media_objects_bytes, 10);
        assert!(!stats.precise, "the media store is a lower bound");

        // A missing store is an exact zero.
        std::fs::remove_dir_all(secure.join("media-objects")).expect("remove store");
        let stats = inner.cache_stats(9).expect("stats");
        assert_eq!(stats.user_data.media_objects_bytes, 0);
        assert!(stats.precise);

        // An imprecise kernel view keeps the merged response imprecise even
        // when the media store itself measured exactly.
        std::fs::create_dir_all(secure.join("media-tmp/kernel")).expect("kernel dir");
        std::os::unix::fs::symlink(
            secure.join("outside"),
            secure.join("media-tmp/kernel/link.jpg"),
        )
        .expect("kernel symlink");
        let stats = inner.cache_stats(10).expect("stats");
        assert_eq!(stats.user_data.media_objects_bytes, 0);
        assert!(!stats.precise, "the original imprecision is preserved");
    }

    #[test]
    fn cache_clear_dedupes_scopes_and_merges_kernel_with_received() {
        let dir = temp_dir("cache-clear-merge");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        write_file(&secure.join("media-tmp/kernel/a.jpg"), &[1, 2, 3]);
        let received = write_file(&secure.join("media-tmp/shell/received/b.jpg"), &[4; 5]);
        let draft = write_file(&secure.join("media-tmp/shell/drafts/runtime.jpg"), &[6; 7]);
        let db = secure.join(MESSAGES_DB_FILE);
        write_file(&db, &[0; 10]);

        let cleared = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![
                    CacheCategory::ViewCache,
                    CacheCategory::ViewCache,
                    CacheCategory::Logs,
                ]),
            })
            .expect("clear");
        assert_eq!(cleared.results.len(), 2, "duplicate scopes collapse");
        assert_eq!(cleared.freed_bytes, 8);
        assert!(cleared.results.iter().all(|result| result.ok));
        assert!(!received.exists());
        assert!(draft.exists(), "runtime drafts are user data");
        assert!(db.exists(), "the database is never cleared");

        let orphan = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![CacheCategory::OrphanTemp]),
            })
            .expect("orphan clear");
        assert_eq!(orphan.freed_bytes, 0);
        assert!(draft.exists(), "an uncaptured runtime draft stays");
    }

    #[test]
    fn cache_clear_orphantemp_removes_only_the_startup_capture() {
        let dir = temp_dir("cache-orphans");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        let leftover = write_file(&secure.join("media-tmp/shell/drafts/old.jpg"), &[1, 2, 3]);
        inner.capture_startup_orphans();
        let runtime = write_file(&secure.join("media-tmp/shell/drafts/new.jpg"), &[4; 5]);

        let cleared = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![CacheCategory::OrphanTemp]),
            })
            .expect("clear");
        assert_eq!(cleared.freed_bytes, 3);
        assert!(!leftover.exists());
        assert!(runtime.exists());
        assert_eq!(
            category(
                &inner.cache_stats(1).expect("stats"),
                CacheCategory::OrphanTemp
            )
            .bytes,
            0
        );
    }

    #[test]
    fn startup_maintenance_clears_leftovers_and_records_the_run() {
        let dir = temp_dir("startup-maintenance");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        let leftover = write_file(&secure.join("media-tmp/shell/drafts/old.jpg"), &[1, 2, 3]);
        let kernel = write_file(&secure.join("media-tmp/kernel/a.jpg"), &[4; 5]);
        let received = write_file(&secure.join("media-tmp/shell/received/b.jpg"), &[6; 7]);
        inner.capture_startup_orphans();
        let runtime = write_file(&secure.join("media-tmp/shell/drafts/new.jpg"), &[8; 9]);

        inner.startup_maintenance();
        assert!(!leftover.exists());
        assert!(!kernel.exists());
        assert!(!received.exists());
        assert!(runtime.exists(), "a runtime draft is user data");

        let store = inner.settings_store().expect("store");
        assert!(
            !store.cleanup_due(SystemClock::new().now_ms()),
            "the startup pass records lastRunAt"
        );
    }

    #[test]
    fn due_check_cleans_once_and_records_last_run() {
        let dir = temp_dir("due-check");
        let inner = test_core(dir.clone());
        let kernel = write_file(
            &dir.join(SECURE_DIR).join("media-tmp/kernel/a.jpg"),
            &[1, 2, 3],
        );
        let store = inner.settings_store().expect("store");
        store
            .record_cleanup_run(0, CleanupResult::Succeeded)
            .expect("seed");

        let now = 1_000_000_000u64;
        inner.cleanup_if_due(now);
        assert!(!kernel.exists());
        assert!(!store.cleanup_due(now + DAY_MS - 1));
        assert!(store.cleanup_due(now + DAY_MS));
    }

    #[test]
    fn changing_the_cycle_triggers_a_due_check() {
        let dir = temp_dir("cycle-due");
        let inner = test_core(dir.clone());
        let kernel = write_file(
            &dir.join(SECURE_DIR).join("media-tmp/kernel/a.jpg"),
            &[1, 2, 3],
        );
        let store = inner.settings_store().expect("store");
        store
            .record_cleanup_run(0, CleanupResult::Succeeded)
            .expect("seed");

        inner
            .settings_update(SettingsUpdateRequest {
                patch: settings_patch(Some("weekly")),
            })
            .expect("update");
        assert!(!kernel.exists(), "an elapsed interval is cleaned at once");
    }

    fn test_core(data_dir: PathBuf) -> CoreInner {
        test_core_ports(data_dir).0
    }

    /// CoreState over the recording ports so tests can drive the public
    /// command surface with the debug clock and inspect emitted lock events.
    #[cfg(debug_assertions)]
    fn test_shell_state_ports(
        name: &str,
    ) -> (PathBuf, CoreState, Arc<TestClock>, Arc<RecordingSink>) {
        let dir = temp_dir(name);
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let (inner, clock, events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        inner.messaging_events.attach_boundary(&inner);
        (dir, CoreState { inner }, clock, events)
    }

    /// Runs one real background→foreground lifecycle pair through the native
    /// hooks and advances the debug sampling clock by `elapsed_ms` while the
    /// app is in the background. The underlying test clock never moves.
    #[cfg(debug_assertions)]
    fn run_lifecycle_cycle(state: &CoreState, events: &Arc<RecordingSink>, elapsed_ms: u64) {
        state.inner.handle_native_will_resign_active_with(|| {});
        state.advance_debug_clock(elapsed_ms as i64);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let events_for_emit = Arc::clone(events);
        state.inner.handle_native_became_active_with(move || {
            events_for_emit.record_active();
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("foreground lifecycle decision completed");
    }

    /// CoreState over a fresh fence for `dir` (the shell creates one per data
    /// directory before the state; tests mirror that).
    fn test_state(dir: PathBuf) -> CoreState {
        let gate = Arc::new(StorageGate::new(dir.clone()));
        CoreState::new(Ok(dir), gate)
    }

    fn test_core_ports(data_dir: PathBuf) -> (CoreInner, Arc<TestClock>, Arc<RecordingSink>) {
        let clock = Arc::new(TestClock::new(0));
        let events = Arc::new(RecordingSink::default());
        let gate = Arc::new(StorageGate::new(data_dir.clone()));
        let received_locks = Arc::new(crate::media::ReceivedLocks::new());
        let messaging_events = Arc::new(TauriMessagingSink::new(
            Some(data_dir.clone()),
            Arc::clone(&received_locks),
        ));
        let inner = CoreInner {
            platform: Arc::new(IosPlatform::default()),
            clock: clock.clone(),
            #[cfg(debug_assertions)]
            debug_offset_ms: AtomicI64::new(0),
            events: events.clone(),
            app: OnceLock::new(),
            data_dir: Ok(data_dir),
            gate,
            session: OnceLock::new(),
            messaging: Mutex::new(None),
            settings_store: Mutex::new(None),
            terms_store: Mutex::new(None),
            startup_orphans: Mutex::new(DraftOrphans::default()),
            cleanup_ops: Mutex::new(()),
            erase_ops: Mutex::new(()),
            erase_failed: AtomicBool::new(false),
            cleanup_attempts: AtomicU8::new(0),
            ws: Mutex::new(None),
            login_boundary_gen: AtomicU64::new(1),
            messaging_events,
            received_locks,
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            hard_lock_ms: AtomicU64::new(DEFAULT_HARD_LOCK_SETTING_MS),
            preview_reasons: AtomicU8::new(0),
            lock_ops: Mutex::new(()),
            push_lock: Arc::new(AsyncMutex::new(())),
            push_close_gen: AtomicU64::new(0),
            bio_ops: Arc::new(BioOpsGate::new()),
            app_locked_reported: AtomicBool::new(false),
            app_active: AtomicBool::new(false),
            soft_lock_gate_override: AtomicBool::new(false),
            lock_failure_override: AtomicBool::new(false),
            cover_actions: Mutex::new(Vec::new()),
            test_messaging_ports: Mutex::new(None),
            open_ready_calls: Mutex::new(Vec::new()),
            after_ready_before_cas: Mutex::new(None),
            webview_clear_calls: Mutex::new(Vec::new()),
        };
        (inner, clock, events)
    }

    fn test_core_without_storage() -> CoreInner {
        let mut inner = test_core(std::env::temp_dir());
        inner.data_dir = Err(PlatformError::new(PlatformErrorCode::Internal));
        inner
    }

    /// Records emissions without a Tauri runtime.
    #[derive(Default)]
    struct RecordingSink {
        app_locked: Mutex<Vec<VaultLockReason>>,
        soft_locked: AtomicUsize,
        bio_invalidated: Mutex<Vec<BioInvalidatedCode>>,
        order: Mutex<Vec<&'static str>>,
        state_probe: Mutex<Option<Weak<CoreInner>>>,
        observed_state_at_lock: Mutex<Vec<&'static str>>,
    }

    impl RecordingSink {
        fn app_locked(&self) -> Vec<VaultLockReason> {
            lock(&self.app_locked).clone()
        }

        fn soft_locked(&self) -> usize {
            self.soft_locked.load(Ordering::SeqCst)
        }

        fn bio_invalidated(&self) -> Vec<BioInvalidatedCode> {
            lock(&self.bio_invalidated).clone()
        }

        fn order(&self) -> Vec<&'static str> {
            lock(&self.order).clone()
        }

        fn record_active(&self) {
            lock(&self.order).push("app-active");
        }

        fn set_state_probe(&self, inner: &Arc<CoreInner>) {
            *lock(&self.state_probe) = Some(Arc::downgrade(inner));
        }

        fn record_state_at_lock(&self) {
            let state = lock(&self.state_probe)
                .as_ref()
                .and_then(Weak::upgrade)
                .map(|inner| inner.app_state_name());
            if let Some(state) = state {
                lock(&self.observed_state_at_lock).push(state);
            }
        }

        fn observed_states_at_lock(&self) -> Vec<&'static str> {
            lock(&self.observed_state_at_lock).clone()
        }
    }

    impl EventSink for RecordingSink {
        fn emit_app_locked(&self, payload: AppLockedPayload) {
            self.record_state_at_lock();
            lock(&self.app_locked).push(payload.reason);
            lock(&self.order).push("app-locked");
        }

        fn emit_soft_locked(&self, _payload: SoftLockedPayload) {
            self.record_state_at_lock();
            self.soft_locked.fetch_add(1, Ordering::SeqCst);
            lock(&self.order).push("soft-locked");
        }

        fn emit_bio_invalidated(&self, payload: BioInvalidatedPayload) {
            lock(&self.bio_invalidated).push(payload.code);
        }
    }

    /// Imports a vault into a core with a steppable clock and a recording
    /// sink, returning the ports so a test can inspect them.
    fn imported_core(name: &str) -> (PathBuf, CoreInner, Arc<TestClock>, Arc<RecordingSink>) {
        let dir = temp_dir(name);
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let (inner, clock, events) = test_core_ports(dir.clone());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        (dir, inner, clock, events)
    }

    /// Installs a logged-in messaging service whose HTTP is a canned mock, so
    /// command wrappers can be exercised without the network. Returns the mock
    /// and the account address (also a valid peer).
    async fn mock_relations_service(inner: &CoreInner) -> (Arc<MockHttp>, String) {
        const FAR_FUTURE: u64 = 4_000_000_000_000;
        let vault = inner.session_arc().expect("session");
        assert!(vault.network_enable().expect("network").enabled);
        let http = Arc::new(MockHttp::new());
        // The import above already built a service; drop it so this test's
        // mock service is the only open connection on the database.
        *lock(&inner.messaging) = None;
        let sink: Arc<dyn MessagingEventSink> = Arc::clone(&inner.messaging_events) as _;
        let service = Arc::new(
            MessagingService::open_ready(
                Arc::clone(&vault),
                inner.messaging_db_path().expect("db path"),
                "http://127.0.0.1:8787",
                Arc::clone(&http) as Arc<dyn HttpTransport>,
                Arc::new(MemoryTokenStore::new()),
                Arc::new(SystemClock::new()),
                Arc::clone(&inner.gate),
                ReadyOrigin::CommitOrImport,
                LoginBoundary::Resume,
                inner.settings_store().expect("settings store"),
                sink,
            )
            .expect("service"),
        );
        *lock(&inner.messaging) = Some(Arc::clone(&service));
        let address = vault.chat_address().expect("address");
        http.push(
            200,
            format!(
                "{{\"challengeId\":\"challenge-1\",\"challenge\":\"{}\",\
                 \"iat\":1700000000,\"expiresAt\":{FAR_FUTURE},\"purpose\":\"login\"}}",
                keel_session::messaging::http::base64url_encode(&[0x5A; 32])
            )
            .into_bytes(),
        );
        http.push(
            200,
            format!(
                "{{\"address\":\"{address}\",\"accessToken\":\"access-1\",\
                 \"accessExpiresAt\":{FAR_FUTURE},\"refreshToken\":\"refresh-1\",\
                 \"refreshExpiresAt\":{FAR_FUTURE},\"isNewAccount\":false}}"
            )
            .into_bytes(),
        );
        service
            .session_login(SessionLoginRequest {})
            .await
            .expect("login");
        (http, address)
    }

    fn relations_sync_core(name: &str) -> CoreState {
        let dir = temp_dir(name);
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir);
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        state
    }

    #[tokio::test]
    async fn relations_sync_forwards_the_cursor_and_the_page() {
        let state = relations_sync_core("relations-sync-shell");
        let (http, address) = mock_relations_service(&state.inner).await;
        http.push(
            200,
            format!(
                "{{\"relations\":[{{\"peer\":\"{address}\",\"state\":\"accepted\",\
                 \"updatedAt\":1}}],\"next\":\"{address}\"}}"
            )
            .into_bytes(),
        );

        let response = state
            .relations_sync(RelationsSyncRequest {
                cursor: Some("kl1cursor".to_owned()),
            })
            .await
            .expect("sync");
        assert_eq!(response.updated, 1);
        assert_eq!(response.next.as_deref(), Some(address.as_str()));
        let url = http.requests().last().expect("request").url.clone();
        assert!(
            url.ends_with("/v1/relations?cursor=kl1cursor"),
            "the cursor is forwarded: {url}"
        );
    }

    #[tokio::test]
    async fn relations_sync_maps_transport_failures() {
        let state = relations_sync_core("relations-sync-errors");
        let (http, _address) = mock_relations_service(&state.inner).await;
        http.push_error(TransportError::Offline);

        let error = state
            .relations_sync(RelationsSyncRequest { cursor: None })
            .await
            .expect_err("offline");
        assert_eq!(error.code, ErrorCode::Network);
    }

    #[test]
    fn core_init_is_idempotent_and_keeps_the_same_session() {
        let dir = temp_dir("init-idempotent");
        let inner = test_core(dir.clone());

        let first = inner.init("en-US", "0.1.0").unwrap();
        assert!(matches!(first.vault.state, VaultState::Uninitialized));
        let session = inner.session.get().expect("session is built");

        let second = inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(second.contract_version, first.contract_version);
        assert!(matches!(second.vault.state, VaultState::Uninitialized));
        let session_again = inner.session.get().expect("session is built");
        assert!(
            std::ptr::eq(session, session_again),
            "the session must not be rebuilt"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_validates_arguments_through_the_session() {
        let dir = temp_dir("init-arguments");
        let inner = test_core(dir.clone());
        assert_eq!(
            inner.init("", "0.1.0").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            inner.init("en-US", "").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_storage_with_bad_arguments_is_invalid_input() {
        // Argument validation runs before `session()`, so a broken data
        // directory cannot mask an input error as INTERNAL.
        let inner = test_core_without_storage();
        assert_eq!(
            inner.init("", "0.1.0").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            inner.init("en-US", "").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn network_enable_opens_the_gate_until_the_next_lock() {
        // P0: init and onboarding never open the gate; only the explicit
        // command does, and a lock closes it again.
        let dir = temp_dir("network-gate");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let inner = test_core(dir.clone());
        inner.init("en-US", "0.1.0").expect("init");
        // Onboarding has no vault: the command reports the gate closed.
        assert!(
            !inner
                .network_enable()
                .expect("enable on an absent vault")
                .enabled
        );
        assert!(!inner.session().expect("session").network_enabled());

        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        assert!(inner.network_enable().expect("enable").enabled);
        assert!(inner.session().expect("session").network_enabled());
        // Idempotent.
        assert!(inner.network_enable().expect("enable again").enabled);

        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert!(
            !inner.session().expect("session").network_enabled(),
            "a lock must close the gate"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resume_never_opens_the_network_gate() {
        // A hard-lock resume closes the gate; it never opens it.
        let (dir, inner, _clock, _events) = imported_core("network-gate-resume");
        assert!(inner.network_enable().expect("enable").enabled);
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert!(
            !inner.session().expect("session").network_enabled(),
            "a hard-lock resume must close the gate"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn commands_fail_closed_without_storage() {
        let inner = test_core_without_storage();
        assert_eq!(inner.vault_status().unwrap_err().code, ErrorCode::Internal);
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(inner.session().err().unwrap().code, ErrorCode::Internal);
    }

    #[test]
    fn resume_action_matches_shared_policy() {
        // (elapsed, gate, unlocked, already_soft, expected) — pins the shell
        // adapter to the shared policy table.
        let cases = [
            (0u64, true, true, false, LockAction::None),
            (119_999, true, true, false, LockAction::None),
            (120_000, true, true, false, LockAction::SoftLock),
            (120_000, false, true, false, LockAction::None),
            (120_000, true, false, false, LockAction::None),
            (120_000, true, true, true, LockAction::None),
            (3_599_999, true, true, false, LockAction::SoftLock),
            (3_600_000, true, true, false, LockAction::HardLock),
            (3_600_000, false, true, true, LockAction::HardLock),
            (3_600_000, false, false, true, LockAction::None),
            (3_600_001, true, false, true, LockAction::None),
        ];
        for (elapsed, gate, unlocked, already_soft, expected) in cases {
            assert_eq!(
                resume_action(elapsed, DEFAULT_HARD_LOCK_MS, gate, unlocked, already_soft),
                expected,
                "elapsed={elapsed} gate={gate} unlocked={unlocked} already_soft={already_soft}"
            );
        }
    }

    #[test]
    fn hard_lock_boundaries_follow_the_persisted_interval() {
        // The soft threshold (2 minutes) sits before every offered interval, so
        // with the gate open the step before the hard boundary is a soft lock,
        // never "nothing"; the boundary itself hard-locks either way.
        for minutes in AUTO_LOCK_MINUTES_OPTIONS {
            let threshold = u64::from(minutes) * 60_000;
            let before = threshold - 1;
            assert_eq!(
                resume_action(before, threshold, false, true, false),
                LockAction::None,
                "{minutes}m: just before the boundary must not lock"
            );
            assert_eq!(
                resume_action(threshold, threshold, false, true, false),
                LockAction::HardLock,
                "{minutes}m: the boundary itself hard-locks"
            );
            assert_eq!(
                resume_action(before, threshold, true, true, false),
                LockAction::SoftLock,
                "{minutes}m: the open gate only reaches the earlier soft lock"
            );
            assert_eq!(
                resume_action(threshold, threshold, true, true, false),
                LockAction::HardLock,
                "{minutes}m: hard wins over the open gate"
            );
        }
    }

    #[test]
    fn settings_update_applies_a_new_hard_lock_interval_immediately() {
        let (dir, inner, _clock, events) = imported_core("hard-lock-update");
        inner
            .settings_update(SettingsUpdateRequest {
                patch: SettingsPatch {
                    auto_lock_minutes: Some(15),
                    ..settings_patch(None)
                },
            })
            .expect("update");
        assert_eq!(inner.hard_lock_ms.load(Ordering::SeqCst), 900_000);

        inner.apply_resume(900_000 - 1);
        assert_eq!(events.app_locked().len(), 0, "just before 15m stays open");
        inner.apply_resume(900_000);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_restarted_shell_reads_the_persisted_hard_lock_interval() {
        let dir = temp_dir("hard-lock-restart");
        let inner = test_core(dir.clone());
        inner
            .settings_update(SettingsUpdateRequest {
                patch: SettingsPatch {
                    auto_lock_minutes: Some(240),
                    ..settings_patch(None)
                },
            })
            .expect("update");
        drop(inner);

        // New process: only `init` may wire the threshold. The atomic check
        // comes first so the test's own `settings_get` cannot mask a missing
        // cold-start sync.
        let restarted = test_core(dir.clone());
        restarted.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            restarted.hard_lock_ms.load(Ordering::SeqCst),
            14_400_000,
            "init must publish the persisted interval"
        );
        assert_eq!(restarted.settings_get().expect("settings").auto_lock_minutes, 240);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_erase_resets_the_hard_lock_interval_for_the_next_vault() {
        let (dir, inner, _clock, events) = imported_core("hard-lock-after-erase");
        inner
            .settings_update(SettingsUpdateRequest {
                patch: SettingsPatch {
                    auto_lock_minutes: Some(240),
                    ..settings_patch(None)
                },
            })
            .expect("update");
        assert_eq!(inner.hard_lock_ms.load(Ordering::SeqCst), 14_400_000);

        inner.erase_local_data().expect("erase");
        assert_eq!(
            inner.hard_lock_ms.load(Ordering::SeqCst),
            DEFAULT_HARD_LOCK_SETTING_MS,
            "an erase must not leave the previous account's interval behind"
        );

        // The next vault's first resume must use its own 60-minute default,
        // without any settings command having run in between.
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("re-import");
        inner.apply_resume(3_600_000 - 1);
        assert_eq!(events.app_locked().len(), 0, "59:59.999 must not lock");
        inner.apply_resume(3_600_000);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unopenable_settings_store_keeps_the_default_hard_lock() {
        let inner = test_core_without_storage();
        assert_eq!(inner.settings_get().unwrap_err().code, ErrorCode::Internal);
        // The shell's default is derived from the contract tier; it must stay
        // equal to the platform default or the two policies drift apart, and
        // it must stay 60 minutes for the unopenable-store fallback below.
        assert_eq!(DEFAULT_HARD_LOCK_SETTING_MS, DEFAULT_HARD_LOCK_MS);
        assert_eq!(DEFAULT_HARD_LOCK_SETTING_MS, 3_600_000);
        assert_eq!(
            inner.hard_lock_ms.load(Ordering::SeqCst),
            DEFAULT_HARD_LOCK_SETTING_MS,
            "a failed open must not release the lock policy"
        );
    }

    #[test]
    fn hard_lock_emits_once_with_timeout_reason() {
        let (dir, inner, _clock, events) = imported_core("sink-hard");
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        assert_eq!(events.soft_locked(), 0);

        // Already locked: the shared policy returns None, so no second event.
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(events.app_locked().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn soft_lock_respects_gate_and_is_not_repeated() {
        let (dir, inner, _clock, events) = imported_core("sink-soft-off");
        inner.set_soft_lock_gate_for_test(false);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 0);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, events) = imported_core("sink-soft-on");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 1);
        // The atomic swap keeps a repeated resume from emitting again.
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 1);
        assert_eq!(events.app_locked().len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_wins_over_open_gate_and_soft_lock() {
        let (dir, inner, _clock, events) = imported_core("sink-hard-gate");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 1);

        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        assert_eq!(events.soft_locked(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(debug_assertions)]
    #[test]
    fn debug_clock_offset_shifts_sampling_only() {
        let (inner, clock, _events) = test_core_ports(std::env::temp_dir());
        let base = inner.sample_clock().unwrap();
        assert_eq!(base, clock.now_ms());

        inner.advance_debug_clock(130_000);
        assert_eq!(inner.sample_clock().unwrap(), base + 130_000);
        assert_eq!(clock.now_ms(), base, "the underlying clock must not move");

        inner.advance_debug_clock(-130_000);
        assert_eq!(inner.sample_clock().unwrap(), base);

        inner.advance_debug_clock(i64::MIN);
        assert_eq!(inner.sample_clock().unwrap(), 0, "offset saturates at zero");
    }

    /// End-to-end through the debug clock and the native lifecycle hooks for
    /// every offered hard-lock interval: `threshold - 1` stays unlocked,
    /// `threshold` hard-locks once with `timeout` before `app-active`, the
    /// locked surface returns the exact error codes, and the correct password
    /// recovers the vault and starts a fresh interval.
    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn debug_clock_hard_lock_e2e_covers_every_interval_boundary_and_recovery() {
        for minutes in AUTO_LOCK_MINUTES_OPTIONS {
            let threshold = u64::from(minutes) * 60_000;
            let (dir, state, clock, events) =
                test_shell_state_ports(&format!("debug-clock-hard-{minutes}"));
            state
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_owned(),
                })
                .await
                .expect("import");
            state.network_enable().await.expect("network enable");
            state
                .settings_update(SettingsUpdateRequest {
                    patch: SettingsPatch {
                        auto_lock_minutes: Some(minutes),
                        ..settings_patch(None)
                    },
                })
                .await
                .expect("settings update");
            assert_eq!(
                state.inner.hard_lock_ms.load(Ordering::SeqCst),
                threshold,
                "{minutes}m: the lifecycle decision must use the persisted interval"
            );

            run_lifecycle_cycle(&state, &events, threshold - 1);
            assert_eq!(clock.now_ms(), 0, "the underlying clock never moves");
            assert!(
                events.app_locked().is_empty(),
                "{minutes}m: threshold-1 must not hard lock"
            );
            assert_eq!(events.soft_locked(), 0);
            assert_eq!(events.order(), vec!["app-active"]);
            assert_eq!(state.inner.app_state_name(), "active");
            assert_eq!(
                state.status().await.expect("status").state,
                VaultState::Unlocked
            );
            assert!(state.vault_unlocked());
            assert!(state.ensure_unlocked().is_ok());
            assert!(state.inner.session().expect("session").network_enabled());

            run_lifecycle_cycle(&state, &events, threshold);
            assert_eq!(clock.now_ms(), 0);
            assert_eq!(
                events.app_locked(),
                vec![VaultLockReason::Timeout],
                "{minutes}m: the exact boundary emits one timeout hard lock"
            );
            assert_eq!(events.soft_locked(), 0);
            assert_eq!(
                events.order(),
                vec!["app-active", "app-locked", "app-active"],
                "{minutes}m: app-locked must precede the post-lock app-active"
            );
            assert_eq!(state.inner.app_state_name(), "active");
            assert_eq!(
                state.status().await.expect("status").state,
                VaultState::Locked
            );
            assert!(!state.vault_unlocked());
            assert_eq!(
                state.ensure_unlocked().unwrap_err().code,
                ErrorCode::VaultLocked
            );
            assert_eq!(
                state
                    .guard_unlocked(Ok::<(), CommandError>(()))
                    .unwrap_err()
                    .code,
                ErrorCode::VaultLocked
            );

            // Still unlocked-state bookkeeping cannot emit a second hard lock
            // while the vault is already locked.
            run_lifecycle_cycle(&state, &events, threshold + 1);
            assert_eq!(
                events.app_locked(),
                vec![VaultLockReason::Timeout],
                "{minutes}m: an already locked vault must not re-emit app-locked"
            );
            assert_eq!(
                state.status().await.expect("status").state,
                VaultState::Locked
            );

            let wrong = state
                .unlock("wrong-password".to_owned())
                .await
                .unwrap_err();
            assert_eq!(wrong.code, ErrorCode::AuthFailed);
            assert_eq!(
                state.status().await.expect("status").state,
                VaultState::Locked,
                "{minutes}m: a wrong password must leave the vault locked"
            );
            assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);

            let unlocked = state.unlock(PASSWORD.to_owned()).await.expect("unlock");
            assert_eq!(unlocked.state, VaultState::Unlocked);
            assert!(state.vault_unlocked());
            assert!(state.ensure_unlocked().is_ok());
            assert!(state.inner.session().expect("session").network_enabled());
            assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
            run_lifecycle_cycle(&state, &events, 1_000);
            assert_eq!(
                state.status().await.expect("status").state,
                VaultState::Unlocked,
                "{minutes}m: a post-unlock foreground starts a fresh interval"
            );
            assert_eq!(events.app_locked().len(), 1);
            teardown_shell_state(&state, &dir);
        }
    }

    /// With the biometric gate open, the soft lock holds through
    /// `threshold - 1` without repeating, and the exact hard boundary escalates
    /// once with `timeout`, closing the gate and locking the vault.
    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn debug_clock_soft_lock_escalates_to_hard_lock_at_exact_boundary() {
        let (dir, state, _clock, events) = test_shell_state_ports("debug-clock-soft-hard");
        state
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .await
            .expect("import");
        state.network_enable().await.expect("network enable");
        state
            .settings_update(SettingsUpdateRequest {
                patch: SettingsPatch {
                    auto_lock_minutes: Some(15),
                    ..settings_patch(None)
                },
            })
            .await
            .expect("settings update");
        state.inner.set_soft_lock_gate_for_test(true);
        let threshold = 15 * 60_000;

        run_lifecycle_cycle(&state, &events, SOFT_LOCK_AFTER_MS - 1);
        assert_eq!(events.soft_locked(), 0);
        assert!(events.app_locked().is_empty());
        assert_eq!(events.order(), vec!["app-active"]);

        run_lifecycle_cycle(&state, &events, SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 1);
        assert!(events.app_locked().is_empty());
        assert_eq!(events.order(), vec!["app-active", "soft-locked", "app-active"]);
        assert_eq!(
            state.status().await.expect("status").state,
            VaultState::Unlocked,
            "a soft lock masks the UI without locking the vault"
        );

        run_lifecycle_cycle(&state, &events, threshold - 1);
        assert_eq!(events.soft_locked(), 1, "held soft lock must not repeat");
        assert!(events.app_locked().is_empty());
        assert!(state.ensure_unlocked().is_ok());

        run_lifecycle_cycle(&state, &events, threshold);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        assert_eq!(events.soft_locked(), 1);
        assert_eq!(
            events.order().as_slice(),
            &[
                "app-active",
                "soft-locked",
                "app-active",
                "app-active",
                "app-locked",
                "app-active"
            ]
        );
        assert_eq!(
            state.status().await.expect("status").state,
            VaultState::Locked
        );
        assert_eq!(
            state.ensure_unlocked().unwrap_err().code,
            ErrorCode::VaultLocked
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn background_elapsed_is_measured_at_foreground() {
        // Fast foreground→background interleave: each interval must be claimed
        // synchronously, so a later background event cannot swallow it.
        let dir = temp_dir("bg-elapsed");
        let (inner, clock, _events) = test_core_ports(dir.clone());

        inner.on_backgrounded(clock.now_ms()); // t0
        clock.advance(30_000); // t1 = t0 + 30s
        assert_eq!(inner.on_foregrounded(clock.now_ms()), Some(30_000));

        // A second foreground with no fresh background timestamp is not a
        // resume for lock purposes.
        assert_eq!(inner.on_foregrounded(clock.now_ms()), None);

        inner.on_backgrounded(clock.now_ms()); // t2 == t1
        clock.advance(10_000); // t3 = t2 + 10s
        assert_eq!(inner.on_foregrounded(clock.now_ms()), Some(10_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_foreground_without_a_background_timestamp_still_resumes_messaging() {
        assert_eq!(
            foreground_action(Some(30_000)),
            ForegroundAction {
                lock_elapsed: Some(30_000),
                resume_messaging: true
            }
        );
        // A dropped background side must not leave the supervisor stopped.
        assert_eq!(
            foreground_action(None),
            ForegroundAction {
                lock_elapsed: None,
                resume_messaging: true
            }
        );
    }

    #[tokio::test]
    async fn a_running_supervisor_slot_blocks_a_restart_and_a_finished_one_does_not() {
        let (shutdown, _receiver) = watch::channel(false);
        let live = MessagingWs {
            shutdown,
            _task: tauri::async_runtime::spawn(std::future::pending::<()>()),
        };
        assert!(
            !supervisor_finished(&live),
            "a running supervisor must block a restart"
        );
        // The pending task would otherwise outlive the test process.
        live._task.abort();

        let (shutdown, _receiver) = watch::channel(false);
        let done = MessagingWs {
            shutdown,
            _task: tauri::async_runtime::spawn(async {}),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !supervisor_finished(&done) {
            assert!(
                std::time::Instant::now() < deadline,
                "the spawned supervisor task never finished"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn unlock_reopens_the_gate_but_starts_nothing_without_a_login() {
        // A lock-screen cycle closes the gate and clears the in-memory login
        // state (keel-session messaging/mod.rs:223-233); `start_messaging_ws`
        // requires `logged_in`, so the unlock reopens the gate but the
        // supervisor cannot start until Home logs back in.
        let dir = temp_dir("unlock-gate-reopened");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");
        state
            .inner
            .lock_with_reason(VaultLockReason::Background)
            .expect("lock");
        assert!(
            !state.inner.session().expect("session").network_enabled(),
            "a lock closes the network gate"
        );

        state.unlock(PASSWORD.to_owned()).await.expect("unlock");

        assert!(
            state.inner.session().expect("session").network_enabled(),
            "the unlock reopens the network gate"
        );
        assert!(
            lock(&state.inner.ws).is_none(),
            "the lock cleared login state, so no supervisor starts on unlock"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unlock_with_the_gate_open_and_a_login_starts_the_supervisor() {
        // Soft-lock equivalent: networking is on and the service is logged in,
        // so the unlock path starts the supervisor without another Home mount.
        let dir = temp_dir("unlock-gate-open");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");
        let _ = mock_relations_service(&state.inner).await;

        state.inner.resume_after_unlock();

        assert!(
            lock(&state.inner.ws).is_some(),
            "a logged-in session must resume the supervisor"
        );
        state.inner.stop_messaging_ws();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_second_unlock_resume_keeps_the_running_supervisor() {
        // The unlock path is idempotent: a second resume must not replace the
        // live supervisor and reset its connection.
        let dir = temp_dir("unlock-resume-idempotent");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");
        let _ = mock_relations_service(&state.inner).await;

        state.inner.resume_after_unlock();
        let first = lock(&state.inner.ws)
            .as_ref()
            .map(|ws| ws.shutdown.clone())
            .expect("the first resume starts the supervisor");

        state.inner.resume_after_unlock();

        let second = lock(&state.inner.ws)
            .as_ref()
            .map(|ws| ws.shutdown.clone())
            .expect("the supervisor stays in the slot");
        assert!(
            first.same_channel(&second),
            "a second resume must not stack another supervisor"
        );
        state.inner.stop_messaging_ws();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_resume_before_unlock_emits_soft_once() {
        let (dir, inner, _clock, events) = imported_core("soft-repeat-before-unlock");
        inner.set_soft_lock_gate_for_test(true);

        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);

        assert_eq!(events.soft_locked(), 1);
        assert_eq!(events.app_locked().len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unlock_clears_soft_lock_so_it_can_fire_again() {
        let (dir, inner, _clock, events) = imported_core("soft-after-unlock");
        inner.set_soft_lock_gate_for_test(true);

        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 1);
        assert!(inner.soft_locked.load(Ordering::SeqCst));

        inner.unlock(PASSWORD).unwrap();
        assert!(
            !inner.soft_locked.load(Ordering::SeqCst),
            "a successful unlock clears the held soft lock"
        );

        // A fresh interval after unlocking must announce the soft lock again.
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_reasserts_soft_lock_only_while_held() {
        let (dir, inner, _clock, events) = imported_core("init-soft-boundary");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert!(inner.soft_locked.load(Ordering::SeqCst));

        // Reload while the soft lock is held: re-announce once.
        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked(), 2);

        // After a successful unlock the held soft lock is gone; a reload must
        // not resurrect it.
        inner.unlock(PASSWORD).unwrap();
        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manual_lock_emits_once_only_when_unlocked() {
        let (dir, inner, _clock, events) = imported_core("sink-manual");
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        assert_eq!(events.app_locked(), vec![VaultLockReason::Manual]);

        // Already locked: locking again is idempotent and emits nothing.
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        assert_eq!(events.app_locked().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_reasserts_a_held_soft_lock_once() {
        let dir = temp_dir("init-soft-assert");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        inner.set_soft_lock_gate_for_test(true);
        inner.soft_locked.store(true, Ordering::SeqCst);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked(), 1);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked(), 2, "each reload announces once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn locked_write_failure_reports_app_locked_once() {
        let (dir, inner, _clock, events) = imported_core("write-failure-lock");
        // A failed persist can lock the session without going through
        // `lock_with_reason`, so the shell has not announced it yet.
        inner.session().unwrap().lock().unwrap();
        assert!(events.app_locked().is_empty());

        inner.report_locked_after_write_failure();
        assert_eq!(events.app_locked(), vec![WRITE_FAILURE_LOCK_REASON]);
        inner.report_locked_after_write_failure();
        assert_eq!(events.app_locked().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bio_invalidated_event_carries_the_contract_code() {
        let dir = temp_dir("bio-invalidated-sink");
        let (inner, _clock, events) = test_core_ports(dir.clone());

        inner.emit_bio_invalidated();
        assert_eq!(
            events.bio_invalidated(),
            vec![BioInvalidatedCode::KeyInvalidated]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enable_biometric_is_rejected_when_platform_reports_unsupported() {
        // Host builds have no LocalAuthentication, so `IosSessionEnv` reports
        // unsupported and the shared session refuses before touching the
        // vault or the Keychain.
        let (dir, inner, _clock, _events) = imported_core("enable-bio-unsupported");
        let result = inner.enable_biometric_begin(PASSWORD);
        assert!(
            matches!(
                result,
                Err(error) if error.code == ErrorCode::BiometricUnavailable
            ),
            "host builds must reject enable before touching the vault"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_preview_flag_follows_preview_cancel_and_lock() {
        let dir = temp_dir("preview-flag");
        let state = test_state(dir.clone());
        assert!(!state.is_previewing());

        state.preview_mnemonic().expect("preview");
        assert!(state.is_previewing());

        state.cancel_preview().expect("cancel");
        assert!(!state.is_previewing());

        // The kernel drops the preview on every lock, so the shell flag must
        // follow even when the UI never cancelled it.
        state.preview_mnemonic().expect("preview again");
        assert!(state.is_previewing());
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert!(!state.is_previewing());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_export_reason_survives_a_mnemonic_cancel_and_ends_on_its_own() {
        let dir = temp_dir("preview-reasons-export");
        let state = test_state(dir.clone());
        assert!(!state.is_previewing());

        state.secret_preview_begin();
        assert!(state.is_previewing(), "begin raises the guard");

        // The two reasons coexist: cancelling the mnemonic preview must not
        // drop the export one.
        state.preview_mnemonic().expect("preview");
        state.cancel_preview().expect("cancel");
        assert!(
            state.is_previewing(),
            "the export reason outlives a mnemonic cancel"
        );

        state.secret_preview_end();
        assert!(!state.is_previewing());

        // A lock stays the unconditional clear.
        state.secret_preview_begin();
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert!(
            !state.is_previewing(),
            "a lock clears every preview reason"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_successful_import_clears_the_preview_flag() {
        let dir = temp_dir("import-clears-preview");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state.preview_mnemonic().expect("preview");
        assert!(state.is_previewing());

        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");

        assert!(
            !state.is_previewing(),
            "a successful import leaves no phrase on screen"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn exports_match_the_fixed_vector_while_unlocked() {
        let (dir, inner, _clock, _events) = imported_core("export-unlocked");
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        let session = inner.session().expect("session");

        let mnemonic = session.export_mnemonic(PASSWORD).expect("export mnemonic");
        assert_eq!(mnemonic.words, phrase_words());

        let wallet = session
            .export_wallet_key(PASSWORD)
            .expect("export wallet key");
        assert_eq!(wallet.private_key, WALLET_KEY);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_with_a_wrong_password_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("export-wrong-password");
        let session = inner.session().expect("session");
        assert_eq!(
            session.export_mnemonic("wrong-pass-16").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.export_wallet_key("wrong-pass-16").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_works_while_locked_and_leaves_the_vault_locked() {
        let (dir, inner, _clock, _events) = imported_core("export-locked");
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let session = inner.session().expect("session");

        let mnemonic = session.export_mnemonic(PASSWORD).expect("export mnemonic");
        assert_eq!(mnemonic.words, phrase_words());
        let wallet = session
            .export_wallet_key(PASSWORD)
            .expect("export wallet key");
        assert_eq!(wallet.private_key, WALLET_KEY);

        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked,
            "export self-verifies the password and never unlocks the session"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changing_the_password_rotates_the_credential() {
        let (dir, inner, _clock, _events) = imported_core("change-password");
        let status = inner
            .change_password(VaultChangePasswordRequest {
                old_password: PASSWORD.to_string(),
                new_password: NEW_PASSWORD.to_string(),
            })
            .expect("change password");
        assert!(matches!(status.state, VaultState::Unlocked));

        let session = inner.session().expect("session");
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed,
            "the old password must no longer open the vault"
        );
        assert!(
            session.unlock(NEW_PASSWORD).is_ok(),
            "the new password must open the vault"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changing_the_password_reports_biometrics_disabled() {
        // A host build cannot install a real wrap: `IosPlatform` reports
        // biometrics unsupported, so `enable_biometric_begin` refuses before a
        // ticket (and therefore a persisted wrap) can exist. The strongest
        // shell-level assertion is that the command's returned status carries
        // no biometric wrap; the wrap-removal branch runs only on a device and
        // is covered there.
        let (dir, inner, _clock, _events) = imported_core("change-password-bio");
        let status = inner
            .change_password(VaultChangePasswordRequest {
                old_password: PASSWORD.to_string(),
                new_password: NEW_PASSWORD.to_string(),
            })
            .expect("change password");
        assert!(!status.biometric_enabled);
        assert!(!inner.vault_status().expect("status").biometric_enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changing_the_password_with_a_wrong_old_password_leaves_the_vault_untouched() {
        let (dir, inner, _clock, _events) = imported_core("change-password-wrong");
        let before = inner.vault_status().expect("status");
        let error = inner
            .change_password(VaultChangePasswordRequest {
                old_password: "wrong-pass-16".to_string(),
                new_password: NEW_PASSWORD.to_string(),
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);

        let after = inner.vault_status().expect("status");
        assert_eq!(after.state, before.state);
        let session = inner.session().expect("session");
        assert!(
            session.unlock(PASSWORD).is_ok(),
            "the original password still opens the vault"
        );
        assert_eq!(
            session.unlock(NEW_PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed,
            "the rejected new password was never installed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enabling_duress_reports_it_in_status() {
        let (dir, inner, _clock, _events) = imported_core("duress-enable");
        let status = inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        assert!(status.duress_enabled);
        assert!(inner.vault_status().expect("status").duress_enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enabling_duress_with_a_wrong_password_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("duress-wrong-password");
        let error = inner
            .enable_duress(VaultEnableDuressRequest {
                password: "wrong-pass-16".to_string(),
                duress_password: DURESS.to_string(),
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(!inner.vault_status().expect("status").duress_enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_duress_unlock_wipes_the_vault() {
        // Android acceptance 15: the command reports AUTH_FAILED, the keystore
        // disappears, the vault reads uninitialized and the normal password no
        // longer opens it.
        let (dir, inner, _clock, _events) = imported_core("duress-unlock");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        let keystore = dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        assert!(keystore.exists(), "the fixture must have a keystore");

        let error = inner
            .session()
            .expect("session")
            .unlock(DURESS)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(!keystore.exists(), "the keystore must be erased");
        let status = inner.vault_status().expect("status");
        assert_eq!(
            status.state,
            VaultState::Uninitialized,
            "a duress unlock erases the vault like Android"
        );
        assert!(!status.biometric_enabled, "the wipe also clears biometrics");
        assert_eq!(
            inner
                .session()
                .expect("session")
                .unlock(PASSWORD)
                .unwrap_err()
                .code,
            ErrorCode::VaultUninitialized,
            "the normal password must not open a wiped vault"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erasing_account_data_removes_every_listed_path_and_is_idempotent() {
        let (dir, inner, _clock, _events) = imported_core("account-erase");
        let secure = dir.join(SECURE_DIR);
        let db = secure.join(MESSAGES_DB_FILE);
        let wal = with_suffix(&db, "-wal");
        let shm = with_suffix(&db, "-shm");
        let settings = secure.join(SETTINGS_FILE);
        let keystore = secure.join(KEYSTORE_FILE);
        let kernel = write_file(&secure.join("media-tmp/kernel/a.jpg"), &[1, 2, 3]);
        let received = write_file(&secure.join("media-tmp/shell/received/b.jpg"), &[4]);
        let draft = write_file(&secure.join("media-tmp/shell/drafts/c.jpg"), &[5]);
        // The import built a service; drop it before this test opens its own
        // connection to the same database.
        *lock(&inner.messaging) = None;
        let service = MessagingService::open_ready(
            inner.session_arc().expect("session"),
            db.clone(),
            "https://keel-dev-api.dessage.org",
            Arc::new(ReqwestTransport::new().expect("transport")),
            crate::keychain::refresh_token_store(),
            Arc::new(SystemClock::new()),
            Arc::clone(&inner.gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            inner.settings_store().expect("settings store"),
            Arc::clone(&inner.messaging_events) as Arc<dyn MessagingEventSink>,
        )
        .expect("messaging service");
        let cached = Arc::new(service);
        *lock(&inner.messaging) = Some(Arc::clone(&cached));
        assert!(cached.db().is_open());
        // Close before the sidecar fixtures land: the erase must delete them
        // as plain files, never truncate a live connection's WAL.
        cached.db().close();
        assert!(!cached.db().is_open());
        let journal = with_suffix(&db, "-journal");
        write_file(&wal, &[7; 4]);
        write_file(&shm, &[8; 4]);
        write_file(&journal, &[9; 4]);
        let temp = write_file(&secure.join(".settings-4242-1.tmp"), b"{}");
        write_file(&settings, b"{}");
        let pending_membership = write_file(
            &secure.join(crate::purchases::PENDING_MEMBERSHIP_FILE),
            br#"{"version":1,"entries":[{"kind":"purchase","transactionId":"tx-1","accountTag":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","startedAt":1,"lastAttemptAt":1,"retryAfterMs":0}]}"#,
        );
        let pending_temp = write_file(&secure.join(".pending-membership-4242-0.tmp"), b"[]");
        let pending_quarantine = write_file(
            &secure.join(crate::purchases::PENDING_QUARANTINE_FILE),
            b"corrupt",
        );
        assert!(keystore.exists());
        assert!(inner.session().expect("session").network_enable().expect("enable").enabled);

        inner.erase_local_data().expect("erase");
        assert!(!keystore.exists(), "the keystore must be gone");
        assert!(
            !cached.db().is_open(),
            "the erase closes the cached SQLite handle before deleting it"
        );
        for path in [
            &db,
            &wal,
            &shm,
            &journal,
            &settings,
            &temp,
            &kernel,
            &received,
            &draft,
            &pending_membership,
            &pending_temp,
            &pending_quarantine,
        ] {
            assert!(!path.exists(), "{} must be gone", path.display());
        }
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(
            !inner.session().expect("session").network_enabled(),
            "the erase keeps the gate closed"
        );
        assert!(lock(&inner.settings_store).is_none());
        assert!(lock(&inner.messaging).is_none());

        // A second call is a no-op (the keystore is already absent).
        inner.erase_local_data().expect("idempotent erase");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erasing_account_data_closes_a_live_database_handle() {
        let (dir, inner, _clock, _events) = imported_core("account-erase-live");
        let secure = dir.join(SECURE_DIR);
        let db = secure.join(MESSAGES_DB_FILE);
        // Replace the import-built service with this test's connection.
        *lock(&inner.messaging) = None;
        let service = MessagingService::open_ready(
            inner.session_arc().expect("session"),
            db.clone(),
            "https://keel-dev-api.dessage.org",
            Arc::new(ReqwestTransport::new().expect("transport")),
            crate::keychain::refresh_token_store(),
            Arc::new(SystemClock::new()),
            Arc::clone(&inner.gate),
            ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            inner.settings_store().expect("settings store"),
            Arc::clone(&inner.messaging_events) as Arc<dyn MessagingEventSink>,
        )
        .expect("messaging service");
        let cached = Arc::new(service);
        *lock(&inner.messaging) = Some(Arc::clone(&cached));
        assert!(cached.db().is_open());
        assert!(db.exists(), "opening the service creates the database");

        inner.erase_local_data().expect("erase");

        assert!(
            !cached.db().is_open(),
            "the erase closes the handle itself, without an external close"
        );
        assert!(!db.exists(), "the database file is removed with it");
        assert!(lock(&inner.messaging).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn media_objects_store_is_removed_and_missing_is_success() {
        let dir = temp_dir("media-objects-erase");
        let object = dir.join(SECURE_DIR).join("media-objects/recv/media-1.ct");
        write_file(&object, &[1, 2, 3]);
        assert!(remove_media_objects_dir(&dir));
        assert!(!dir.join(SECURE_DIR).join("media-objects").exists());
        // The erase retries on startup; a missing store must not fail it.
        assert!(remove_media_objects_dir(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_only_removes_data_without_a_keystore() {
        let dir = temp_dir("residual-erase");
        let secure = dir.join(SECURE_DIR);
        std::fs::create_dir_all(&secure).unwrap();
        let db = secure.join(MESSAGES_DB_FILE);
        let settings = secure.join(SETTINGS_FILE);
        let kernel = write_file(&secure.join("media-tmp/kernel/a.jpg"), &[1]);
        let received = write_file(&secure.join("media-tmp/shell/received/b.jpg"), &[2]);
        write_file(&db, &[3]);
        write_file(&with_suffix(&db, "-wal"), &[4]);
        write_file(&with_suffix(&db, "-shm"), &[5]);
        write_file(&with_suffix(&db, "-journal"), &[6]);
        write_file(&settings, b"{}");
        // Only regular `.settings-*.tmp` files are swept; a symlink or a
        // directory with the same prefix is left alone.
        let temp = write_file(&secure.join(".settings-321-1.tmp"), b"{}");
        std::fs::create_dir(secure.join(".settings-dir.tmp")).unwrap();
        let pending_membership = write_file(
            &secure.join(crate::purchases::PENDING_MEMBERSHIP_FILE),
            br#"{"version":1,"entries":[{"kind":"purchase","transactionId":"tx-1","accountTag":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","startedAt":1,"lastAttemptAt":1,"retryAfterMs":0}]}"#,
        );
        let pending_temp = write_file(&secure.join(".pending-membership-321-0.tmp"), b"[]");
        let pending_quarantine = write_file(
            &secure.join(crate::purchases::PENDING_QUARANTINE_FILE),
            b"corrupt",
        );
        let sentinel = write_file(&dir.join("sentinel.bin"), b"keep");
        std::os::unix::fs::symlink(&sentinel, secure.join(".settings-link.tmp")).unwrap();

        let inner = test_core(dir.clone());
        inner.cleanup_residual_account_data();
        assert!(!db.exists());
        assert!(!with_suffix(&db, "-wal").exists());
        assert!(!with_suffix(&db, "-shm").exists());
        assert!(!with_suffix(&db, "-journal").exists());
        assert!(!settings.exists());
        assert!(!kernel.exists());
        assert!(!received.exists());
        assert!(!pending_membership.exists(), "pending membership store is swept");
        assert!(!pending_temp.exists(), "pending membership temp is swept");
        assert!(
            !pending_quarantine.exists(),
            "pending membership quarantine is swept"
        );
        assert!(!temp.exists(), "a stale settings temp is swept");
        assert!(
            secure.join(".settings-link.tmp").exists(),
            "the sweep never follows or removes symlinks"
        );
        assert!(secure.join(".settings-dir.tmp").exists());
        assert!(sentinel.exists(), "a symlink target is untouched");

        // A live keystore means a real account: nothing is touched.
        write_file(&db, &[6]);
        write_file(&settings, b"{}");
        write_file(
            &pending_membership,
            br#"{"version":1,"entries":[{"kind":"purchase","transactionId":"tx-1","accountTag":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","startedAt":1,"lastAttemptAt":1,"retryAfterMs":0}]}"#,
        );
        let keystore = write_file(&secure.join(KEYSTORE_FILE), &[7]);
        inner.cleanup_residual_account_data();
        assert!(keystore.exists());
        assert!(db.exists());
        assert!(settings.exists());
        assert!(
            pending_membership.exists(),
            "a live account keeps its pending membership store"
        );

        // A zero-length keystore is damage, not an erased account: keep data.
        std::fs::write(&keystore, b"").unwrap();
        inner.cleanup_residual_account_data();
        assert!(keystore.exists(), "an empty keystore is not treated as absent");
        assert!(db.exists(), "a damaged vault must not lose its messages");
        assert!(settings.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_retries_a_persisted_wipe_marker() {
        let (dir, inner, _clock, _events) = imported_core("residual-marker-retry");
        let secure = dir.join(SECURE_DIR);
        let keystore = secure.join(KEYSTORE_FILE);
        let db = secure.join(MESSAGES_DB_FILE);
        write_file(&db, &[1]);
        write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        assert!(keystore.exists());

        inner.cleanup_residual_account_data();
        assert!(!keystore.exists(), "the startup retry force-deletes it");
        assert!(!with_suffix(&keystore, ".wipe-pending").exists());
        assert!(!db.exists());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_marker_round_trips_on_disk_with_owner_only_mode() {
        let dir = temp_dir("account-delete-marker");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let inner = test_core(dir.clone());
        let path = inner.account_delete_marker_path().expect("path");

        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent)
            .expect("intent");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let accepted = AccountDeleteMarker::Accepted {
            task_id: "task-1".into(),
            accepted_at: 7,
        };
        inner
            .write_account_delete_marker(&accepted)
            .expect("accepted");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(accepted)
        );
        assert!(inner.remove_account_delete_marker());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);

        // A directory or symlink at the marker path is suspicious, never
        // followed; removal unlinks the path itself.
        std::fs::create_dir(&path).unwrap();
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(inner.remove_account_delete_marker(), "an empty directory is removed");
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        let sentinel = write_file(&dir.join("sentinel.bin"), b"keep");
        std::os::unix::fs::symlink(&sentinel, &path).unwrap();
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(
            inner.remove_account_delete_marker(),
            "a symlink is unlinked without following it"
        );
        assert!(sentinel.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_local_only_erases_and_returns_an_empty_response() {
        let (dir, inner, _clock, _events) = imported_core("delete-local");
        // A stale intent from an earlier failed online attempt must not
        // outlive the local-only choice.
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent)
            .expect("stale intent");
        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: false,
            })
            .expect("delete");
        let response = match outcome {
            AccountDeleteOutcome::Local(response) => response,
            AccountDeleteOutcome::Online(_) => panic!("local delete must not go online"),
        };
        assert_eq!(response, AccountDeleteResponse::default());
        assert!(!dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_with_a_closed_network_gate_erases_locally() {
        let (dir, inner, _clock, _events) = imported_core("delete-offline");
        assert!(!inner.session().expect("session").network_enabled());
        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("delete");
        assert!(matches!(outcome, AccountDeleteOutcome::Local(_)));
        assert!(!dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_rejects_the_duress_password_without_side_effects() {
        let (dir, inner, _clock, _events) = imported_core("delete-duress");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("duress");
        let keystore = dir.join(SECURE_DIR).join(KEYSTORE_FILE);

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: DURESS.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert!(keystore.exists(), "duress must never erase");
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: "wrong password".to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert!(keystore.exists());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_finish_writes_accepted_erases_and_clears_the_marker() {
        let (dir, inner, _clock, _events) = imported_core("delete-finish");
        let response = inner
            .account_delete_finish(AccountDeleteAccepted {
                task_id: "task-1".into(),
                accepted_at: 7,
                already_accepted: Some(true),
            })
            .expect("finish");
        assert_eq!(
            response,
            AccountDeleteResponse {
                task_id: Some("task-1".into()),
                accepted_at: Some(7),
                already_accepted: Some(true),
            }
        );
        assert!(!dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );

        // A repeated accepted branch (crash-recovery replay) is idempotent.
        let replay = inner
            .account_delete_finish(AccountDeleteAccepted {
                task_id: "task-1".into(),
                accepted_at: 7,
                already_accepted: Some(true),
            })
            .expect("replay");
        assert_eq!(replay.task_id.as_deref(), Some("task-1"));
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_finish_keeps_the_accepted_marker_when_the_erase_fails() {
        let (dir, inner, _clock, _events) = imported_core("delete-finish-fail");
        let keystore = dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        std::fs::remove_file(&keystore).unwrap();
        std::fs::create_dir(&keystore).unwrap();

        assert_eq!(
            inner
                .account_delete_finish(AccountDeleteAccepted {
                    task_id: "task-1".into(),
                    accepted_at: 7,
                    already_accepted: None,
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                task_id: "task-1".into(),
                accepted_at: 7,
            }),
            "the accepted marker survives so the next startup retries the erase"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_accepted_marker_finishes_locally_without_a_request() {
        let (dir, inner, _clock, _events) = imported_core("delete-accepted-local");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                task_id: "task-9".into(),
                accepted_at: 42,
            })
            .expect("accepted");
        // The gate is open, so only the accepted branch can keep this local.
        inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network gate");

        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("the accepted marker finishes locally");
        let response = match outcome {
            AccountDeleteOutcome::Local(response) => response,
            AccountDeleteOutcome::Online(_) => {
                panic!("an accepted deletion must never be resent")
            }
        };
        assert_eq!(
            response,
            AccountDeleteResponse {
                task_id: Some("task-9".into()),
                accepted_at: Some(42),
                already_accepted: Some(true),
            }
        );
        assert!(!dir.join(SECURE_DIR).join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(
            lock(&inner.messaging).is_none(),
            "no messaging service was built, so no request could have been sent"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_accepted_marker_with_a_failing_erase_keeps_the_marker_and_stays_latched() {
        let (dir, inner, _clock, _events) = imported_core("delete-accepted-fail");
        let secure = dir.join(SECURE_DIR);
        // The import built the service and created the database file; drop the
        // service and replace the file with a directory at the same path so
        // the erase cannot complete while the keystore still loads (password
        // verification therefore succeeds).
        *lock(&inner.messaging) = None;
        let db = secure.join(MESSAGES_DB_FILE);
        std::fs::remove_file(&db).unwrap();
        std::fs::create_dir(&db).unwrap();
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                task_id: "task-9".into(),
                accepted_at: 42,
            })
            .expect("accepted");

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                task_id: "task-9".into(),
                accepted_at: 42,
            }),
            "the accepted marker survives so the next startup finishes the erase"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_honours_account_delete_markers() {
        let (dir, inner, _clock, _events) = imported_core("delete-startup-marker");
        let secure = dir.join(SECURE_DIR);
        let keystore = secure.join(KEYSTORE_FILE);
        let db = secure.join(MESSAGES_DB_FILE);
        write_file(&db, &[1]);

        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent)
            .expect("intent");
        inner.cleanup_residual_account_data();
        assert!(keystore.exists(), "an intent marker never erases by itself");
        assert!(db.exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent)
        );

        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                task_id: "task-1".into(),
                accepted_at: 7,
            })
            .expect("accepted");
        inner.cleanup_residual_account_data();
        assert!(!keystore.exists(), "accepted erases at startup");
        assert!(!db.exists());
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        // A second startup pass finds no marker and does nothing.
        inner.cleanup_residual_account_data();
        assert_eq!(inner.read_account_delete_marker(), AccountDeleteMarkerState::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Marker shapes that exist but cannot be parsed as a breakpoint.
    #[derive(Clone, Copy)]
    enum SuspiciousMarker {
        Directory,
        Symlink,
        EmptyFile,
        BadJson,
    }

    fn plant_suspicious_marker(
        inner: &CoreInner,
        dir: &std::path::Path,
        variant: SuspiciousMarker,
    ) {
        let marker = inner.account_delete_marker_path().expect("marker path");
        match variant {
            SuspiciousMarker::Directory => std::fs::create_dir(&marker).unwrap(),
            SuspiciousMarker::Symlink => {
                let sentinel = write_file(&dir.join("sentinel.bin"), b"keep");
                std::os::unix::fs::symlink(&sentinel, &marker).unwrap();
            }
            SuspiciousMarker::EmptyFile => {
                write_file(&marker, b"");
            }
            SuspiciousMarker::BadJson => {
                write_file(&marker, b"{not a marker");
            }
        }
    }

    #[test]
    fn startup_residual_cleanup_latches_on_a_suspicious_marker() {
        for (name, variant) in [
            ("dir", SuspiciousMarker::Directory),
            ("link", SuspiciousMarker::Symlink),
            ("empty", SuspiciousMarker::EmptyFile),
            ("bad-json", SuspiciousMarker::BadJson),
        ] {
            let (dir, inner, _clock, _events) = imported_core(&format!("delete-suspicious-{name}"));
            let secure = dir.join(SECURE_DIR);
            let keystore = secure.join(KEYSTORE_FILE);
            let db = write_file(&secure.join(MESSAGES_DB_FILE), &[1]);
            plant_suspicious_marker(&inner, &dir, variant);
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Suspicious,
                "{name}"
            );

            inner.cleanup_residual_account_data();
            assert!(
                inner.erase_failed.load(Ordering::SeqCst),
                "{name}: a suspicious marker must latch"
            );
            assert!(keystore.exists(), "{name}: a live keystore is untouched");
            assert!(
                db.exists(),
                "{name}: cleanup stops instead of removing residue"
            );
            assert_eq!(
                inner
                    .import(VaultImportRequest {
                        words: phrase_words(),
                        password: NEW_PASSWORD.to_string(),
                    })
                    .unwrap_err()
                    .code,
                ErrorCode::Internal,
                "{name}: new vaults stay blocked"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn a_local_only_delete_clears_a_suspicious_marker_and_unblocks() {
        for (name, variant) in [
            ("dir", SuspiciousMarker::Directory),
            ("link", SuspiciousMarker::Symlink),
            ("empty", SuspiciousMarker::EmptyFile),
            ("bad-json", SuspiciousMarker::BadJson),
        ] {
            let (dir, inner, _clock, _events) = imported_core(&format!("delete-remediate-{name}"));
            let secure = dir.join(SECURE_DIR);
            let keystore = secure.join(KEYSTORE_FILE);
            plant_suspicious_marker(&inner, &dir, variant);
            inner.cleanup_residual_account_data();
            assert!(inner.erase_failed.load(Ordering::SeqCst), "{name}: latched");

            let outcome = inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: false,
                })
                .expect("the delete command is the remediation entry");
            assert!(matches!(outcome, AccountDeleteOutcome::Local(_)), "{name}");
            assert!(!keystore.exists(), "{name}: the vault is erased");
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Missing,
                "{name}: the suspicious marker is cleared"
            );
            assert!(
                !inner.erase_failed.load(Ordering::SeqCst),
                "{name}: a complete erase lifts the latch"
            );
            if matches!(variant, SuspiciousMarker::Symlink) {
                assert!(
                    dir.join("sentinel.bin").exists(),
                    "{name}: a symlink target is never followed"
                );
            }
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: NEW_PASSWORD.to_string(),
                })
                .expect("a new vault is accepted after remediation");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn a_non_empty_marker_directory_stays_latched_after_a_local_delete() {
        let (dir, inner, _clock, _events) = imported_core("delete-remediate-nonempty");
        let secure = dir.join(SECURE_DIR);
        let keystore = secure.join(KEYSTORE_FILE);
        let marker = inner.account_delete_marker_path().expect("marker path");
        std::fs::create_dir(&marker).unwrap();
        write_file(&marker.join("leftover.bin"), b"x");

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: false,
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "an unclearable marker must fail the command, not report success"
        );
        assert!(!keystore.exists(), "the erase itself still succeeded");
        assert!(marker.exists(), "only an empty directory may be removed");
        assert!(
            inner.erase_failed.load(Ordering::SeqCst),
            "an unclearable marker keeps new vaults blocked"
        );
        assert_eq!(
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: NEW_PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_account_delete_path_bypasses_the_erase_failed_gate() {
        let (dir, inner, _clock, _events) = imported_core("delete-gate-exempt");
        inner.erase_failed.store(true, Ordering::SeqCst);
        assert_eq!(
            inner.messaging().err().map(|error| error.code),
            Some(ErrorCode::Internal),
            "normal commands stay behind the gate"
        );
        drop(inner.messaging_for_remediation().expect("remediation access"));

        inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network gate");
        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("the online preflight reaches the service");
        assert!(matches!(outcome, AccountDeleteOutcome::Online(_)));
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_online_retry_clears_a_directory_marker_and_writes_intent() {
        let (dir, inner, _clock, _events) = imported_core("delete-online-dir-marker");
        let marker = inner.account_delete_marker_path().expect("marker path");
        std::fs::create_dir(&marker).unwrap();
        // A keystore still exists, so startup latches instead of recovering.
        inner.cleanup_residual_account_data();
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network gate");

        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("an online retry must get past the preflight");
        assert!(matches!(outcome, AccountDeleteOutcome::Online(_)));
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent)
        );
        assert!(marker.is_file(), "the directory was replaced by the intent file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_online_retry_with_a_non_empty_marker_directory_stays_blocked() {
        let (dir, inner, _clock, _events) = imported_core("delete-online-nonempty");
        let secure = dir.join(SECURE_DIR);
        let keystore = secure.join(KEYSTORE_FILE);
        let marker = inner.account_delete_marker_path().expect("marker path");
        std::fs::create_dir(&marker).unwrap();
        write_file(&marker.join("leftover.bin"), b"x");
        inner.cleanup_residual_account_data();
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        // The import built the service; clear the slot so the assertion below
        // only measures a build triggered by the delete preflight.
        *lock(&inner.messaging) = None;
        inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network gate");

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(marker.is_dir(), "an unclearable marker is left alone");
        assert!(keystore.exists(), "no request is sent and nothing is erased");
        assert!(
            lock(&inner.messaging).is_none(),
            "the preflight fails before the database is opened"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_recovers_a_suspicious_marker_without_a_keystore() {
        for (name, variant) in [
            ("dir", SuspiciousMarker::Directory),
            ("link", SuspiciousMarker::Symlink),
            ("bad-json", SuspiciousMarker::BadJson),
        ] {
            let dir = temp_dir(&format!("delete-recover-{name}"));
            let secure = dir.join(SECURE_DIR);
            std::fs::create_dir_all(&secure).unwrap();
            let inner = test_core(dir.clone());
            let db = write_file(&secure.join(MESSAGES_DB_FILE), &[1]);
            let settings = write_file(&secure.join(SETTINGS_FILE), b"{}");
            plant_suspicious_marker(&inner, &dir, variant);

            inner.cleanup_residual_account_data();
            assert!(
                !inner.erase_failed.load(Ordering::SeqCst),
                "{name}: a complete residual cleanup lifts the deadlock"
            );
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Missing,
                "{name}: the marker is cleared"
            );
            assert!(!db.exists(), "{name}: residual data is removed");
            assert!(!settings.exists());
            if matches!(variant, SuspiciousMarker::Symlink) {
                assert!(dir.join("sentinel.bin").exists(), "{name}: target untouched");
            }
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .expect("a new vault can be created again");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn startup_residual_cleanup_stays_latched_when_cleanup_is_incomplete() {
        let dir = temp_dir("delete-recover-incomplete");
        let secure = dir.join(SECURE_DIR);
        std::fs::create_dir_all(&secure).unwrap();
        let inner = test_core(dir.clone());
        // A directory at the database path makes the whitelist sweep incomplete.
        std::fs::create_dir(secure.join(MESSAGES_DB_FILE)).unwrap();
        std::fs::create_dir(inner.account_delete_marker_path().expect("path")).unwrap();

        inner.cleanup_residual_account_data();
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert_eq!(
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_stays_latched_when_the_marker_cannot_be_cleared() {
        let dir = temp_dir("delete-recover-nonempty");
        let secure = dir.join(SECURE_DIR);
        std::fs::create_dir_all(&secure).unwrap();
        let inner = test_core(dir.clone());
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        write_file(&marker.join("leftover.bin"), b"x");

        inner.cleanup_residual_account_data();
        assert!(
            inner.erase_failed.load(Ordering::SeqCst),
            "a non-empty marker directory keeps the app latched"
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(marker.is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_incomplete_erase_blocks_a_new_vault() {
        let dir = temp_dir("erase-blocks-import");
        let inner = test_core(dir.clone());
        inner.erase_failed.store(true, Ordering::SeqCst);

        assert_eq!(
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "residue from a failed erase must not accept a new account"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disabling_duress_reports_it_in_status() {
        let (dir, inner, _clock, _events) = imported_core("disable-duress");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");

        let status = inner
            .disable_duress(PasswordRequest {
                password: PASSWORD.to_string(),
            })
            .expect("disable duress");
        assert!(!status.duress_enabled);
        assert!(!inner.vault_status().expect("status").duress_enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disabling_duress_requires_the_normal_password() {
        let (dir, inner, _clock, _events) = imported_core("disable-duress-wrong");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");

        let error = inner
            .disable_duress(PasswordRequest {
                password: "wrong-pass-16".to_string(),
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(
            inner.vault_status().expect("status").duress_enabled,
            "a rejected disable leaves the duress password in place"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disabling_duress_without_a_vault_fails_closed() {
        let dir = temp_dir("disable-duress-uninitialized");
        let inner = test_core(dir.clone());
        let error = inner
            .disable_duress(PasswordRequest {
                password: PASSWORD.to_string(),
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::VaultUninitialized);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn received_names_are_deterministic_and_sanitized() {
        assert_eq!(
            received_file_name("ab/cd", "image/jpeg"),
            "received-ab_cd.jpg"
        );
        assert_eq!(received_file_name("m_1", "audio/mp4"), "received-m_1.m4a");
        assert_eq!(received_file_name("x", "application/pdf"), "received-x.bin");
    }

    #[tokio::test]
    async fn report_submit_reaches_the_kernel_network_gate() {
        let dir = temp_dir("report-gate");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        // A service build is fail-closed behind a locked vault, so import
        // first; the network gate stays closed (a fresh core never enabled
        // it), leaving the kernel's own gate as the first answerer.
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        // The shell must forward the typed request to the kernel, whose
        // fail-closed gate answers before any network work when connectivity
        // is off (a fresh core never enabled it).
        let error = state
            .report_submit(keel_contracts::report::ReportSubmitRequest {
                target: keel_contracts::report::ReportTarget::Peer {
                    peer: "kl1not-a-real-address".to_string(),
                },
                category: keel_contracts::report::ReportCategory::Spam,
                include_plaintext: false,
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Design §5.2: a lock-screen read must not open storage. A fresh core has
    /// no vault, no cached service and no database, and `session_status`
    /// answers the locked shape without building anything.
    #[tokio::test]
    async fn a_fresh_core_session_status_reports_locked_without_opening_the_database() {
        let dir = temp_dir("session-status-locked");
        let state = test_state(dir.clone());
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);

        let status = state.session_status().await.expect("status");

        assert!(status.address.is_none());
        assert!(!status.logged_in);
        assert!(status.access_expires_at.is_none());
        assert!(status.refresh_expires_at.is_none());
        assert!(status.connection_error.is_none());
        assert!(status.connection.is_none());
        assert!(
            lock(&state.inner.messaging).is_none(),
            "no service is built behind a locked vault"
        );
        assert!(
            !db.exists(),
            "a lock-screen read never creates the database"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The first messaging command on a fresh core reaches `open_ready`, which
    /// refuses a build behind a locked vault: the command fails closed and
    /// leaves neither a cached service nor a database file.
    #[tokio::test]
    async fn a_fresh_core_messaging_command_fails_closed_without_opening_the_database() {
        let dir = temp_dir("messaging-locked-fresh");
        let state = test_state(dir.clone());
        let db = dir.join(SECURE_DIR).join(MESSAGES_DB_FILE);

        let error = state.membership_status().await.unwrap_err();

        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(
            lock(&state.inner.messaging).is_none(),
            "the refused build caches nothing"
        );
        assert!(
            !db.exists(),
            "a refused build never creates the database"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_status_is_unaccepted_on_a_fresh_core() {
        let dir = temp_dir("terms-status");
        let state = test_state(dir.clone());
        let status = state.terms_status().expect("status");
        assert_eq!(status.current_version, keel_contracts::terms::TERMS_VERSION);
        assert!(status.accepted_version.is_none());
        assert!(status.accepted_at.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_status_grandfathers_an_existing_vault() {
        let dir = temp_dir("terms-grandfather");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        std::fs::write(dir.join(SECURE_DIR).join(KEYSTORE_FILE), b"vault").unwrap();
        let state = test_state(dir.clone());
        let status = state.terms_status().expect("status");
        assert_eq!(status.current_version, keel_contracts::terms::TERMS_VERSION);
        assert_eq!(
            status.accepted_version,
            Some(keel_contracts::terms::TERMS_VERSION)
        );
        assert!(status.accepted_at.is_some());
        assert!(dir.join(SECURE_DIR).join(TERMS_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_accept_persists_and_reports_the_record() {
        let dir = temp_dir("terms-accept");
        let state = test_state(dir.clone());
        let accepted = state
            .terms_accept(TermsAcceptRequest {
                version: keel_contracts::terms::TERMS_VERSION,
                digest: Some("sha256:abc".into()),
            })
            .expect("accept");
        assert_eq!(
            accepted.accepted_version,
            Some(keel_contracts::terms::TERMS_VERSION)
        );
        assert!(accepted.accepted_at.is_some());
        assert_eq!(accepted.digest.as_deref(), Some("sha256:abc"));

        // A fresh process reads the same record back from disk.
        let reopened = test_state(dir.clone());
        let status = reopened.terms_status().expect("status");
        assert_eq!(status.accepted_version, accepted.accepted_version);
        assert_eq!(status.accepted_at, accepted.accepted_at);
        assert_eq!(status.digest, accepted.digest);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_accept_rejects_a_mismatched_version() {
        let dir = temp_dir("terms-version");
        let state = test_state(dir.clone());
        // The kernel owns the version check; the shell must surface it intact.
        let error = state
            .terms_accept(TermsAcceptRequest {
                version: keel_contracts::terms::TERMS_VERSION + 1,
                digest: None,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_accept_write_failure_is_internal() {
        let dir = temp_dir("terms-write-failure");
        // A regular file where the secure directory belongs makes the store's
        // create/replace fail instead of writing the record anywhere else.
        std::fs::write(dir.join(SECURE_DIR), b"not a directory").unwrap();
        let state = test_state(dir.clone());
        let error = state
            .terms_accept(TermsAcceptRequest {
                version: keel_contracts::terms::TERMS_VERSION,
                digest: None,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn foreground_hard_lock_event_precedes_app_active() {
        let (dir, inner, _clock, events) = imported_core("native-active-hard-order");
        let inner = Arc::new(inner);
        let hard = inner.hard_lock_ms.load(Ordering::SeqCst);
        inner.complete_foreground(
            ForegroundAction {
                lock_elapsed: Some(hard),
                resume_messaging: false,
            },
            Some((hard, hard)),
            Some(7),
            || events.record_active(),
        );
        assert_eq!(events.order(), vec!["app-locked", "app-active"]);
        assert_eq!(events.app_locked(), vec![VaultLockReason::Timeout]);
        assert_eq!(inner.cover_actions(), vec!["release"]);
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_soft_lock_event_precedes_app_active() {
        let (dir, inner, _clock, events) = imported_core("native-active-soft-order");
        let inner = Arc::new(inner);
        inner.set_soft_lock_gate_for_test(true);
        let hard = inner.hard_lock_ms.load(Ordering::SeqCst);
        assert!(SOFT_LOCK_AFTER_MS < hard);
        inner.complete_foreground(
            ForegroundAction {
                lock_elapsed: Some(SOFT_LOCK_AFTER_MS),
                resume_messaging: false,
            },
            Some((SOFT_LOCK_AFTER_MS, hard)),
            None,
            || events.record_active(),
        );
        assert_eq!(events.order(), vec!["soft-locked", "app-active"]);
        assert!(events.app_locked().is_empty());
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_clears_pending_membership_store() {
        let (dir, inner, _clock, _events) = imported_core("duress-pending-store");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        let secure = dir.join(SECURE_DIR);
        let pending = write_file(
            &secure.join(crate::purchases::PENDING_MEMBERSHIP_FILE),
            br#"{"version":1,"entries":[{"kind":"purchase","transactionId":"tx-1","accountTag":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","startedAt":1,"lastAttemptAt":1,"retryAfterMs":0}]}"#,
        );
        let pending_temp = write_file(&secure.join(".pending-membership-99-0.tmp"), b"[]");
        let pending_quarantine = write_file(
            &secure.join(crate::purchases::PENDING_QUARANTINE_FILE),
            b"corrupt",
        );

        let error = inner.unlock(DURESS).unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(!pending.exists(), "duress wipe clears the pending store");
        assert!(!pending_temp.exists(), "duress wipe clears pending temps");
        assert!(
            !pending_quarantine.exists(),
            "duress wipe clears the pending quarantine"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn purchases_gate_fails_closed_when_network_gate_closed_or_vault_locked() {
        let (dir, inner, _clock, _events) = imported_core("purchases-gate");
        let inner = Arc::new(inner);
        let state = CoreState { inner };
        assert_eq!(
            state.ensure_purchases_available().unwrap_err().code,
            ErrorCode::Network,
            "the default-closed network gate blocks StoreKit calls"
        );
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("enable");
        assert!(state.ensure_purchases_available().is_ok());
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(
            state.ensure_purchases_available().unwrap_err().code,
            ErrorCode::VaultLocked,
            "a locked vault blocks StoreKit calls"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn network_enable_requests_pending_replay() {
        let (dir, state) = imported_shell_state("network-enable-replay");
        let before = crate::purchases::replay_event_requests_for_test();
        let response = state.network_enable().await.expect("network enable");
        assert!(response.enabled);
        assert!(
            crate::purchases::replay_event_requests_for_test() > before,
            "CoreState::network_enable must request an event replay"
        );
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn pending_summary_filters_by_logged_in_account_and_logout_keeps_file() {
        let (dir, state) = imported_shell_state("pending-summary-account");
        let address = shell_address(&state);
        let tag = keel_session::messaging::membership::account_tag(&address);
        let other = "b".repeat(64);
        let path = dir
            .join(SECURE_DIR)
            .join(crate::purchases::PENDING_MEMBERSHIP_FILE);
        write_file(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "version": 1,
                "entries": [
                    {
                        "kind": "purchase",
                        "transactionId": "tx-secret",
                        "accountTag": tag.clone(),
                        "startedAt": 10,
                        "productId": "keel.membership.annual",
                        "fromEntitlement": "free",
                        "lastAttemptAt": 10,
                        "retryAfterMs": 0
                    },
                    {
                        "kind": "restore",
                        "originalTransactionId": "orig-secret",
                        "accountTag": other.clone(),
                        "startedAt": 20,
                        "lastAttemptAt": 20,
                        "retryAfterMs": 0
                    }
                ],
                "lastErrors": {
                    (tag.clone()): "INVALID_INPUT",
                    (other.clone()): "MEMBERSHIP_CONFLICT"
                }
            }))
            .unwrap()
            .as_slice(),
        );

        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );

        // Unlocked but not logged in: no account tag -> empty summary, file kept.
        let anonymous = state
            .purchases_pending_membership()
            .await
            .expect("anonymous summary");
        assert!(!anonymous.pending);
        assert_eq!(anonymous.count, 0);
        assert!(path.exists(), "pending file is retained without an account");

        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let summary = state
            .purchases_pending_membership()
            .await
            .expect("logged-in summary");
        assert!(summary.pending);
        assert_eq!(summary.count, 1);
        assert_eq!(
            summary.kind,
            Some(crate::purchases::PendingMembershipKind::Purchase)
        );
        assert_eq!(summary.product_id.as_deref(), Some("keel.membership.annual"));
        assert_eq!(summary.started_at, Some(10));
        assert_eq!(
            summary.last_error,
            Some(crate::purchases::PendingMembershipLastError::InvalidInput)
        );
        let json = serde_json::to_string(&summary).unwrap();
        assert!(json.contains("\"lastError\":\"INVALID_INPUT\""));
        assert!(!json.contains("MEMBERSHIP_CONFLICT"));
        assert!(!json.contains("tx-secret"));
        assert!(!json.contains("orig-secret"));
        assert!(!json.contains(&tag));
        assert!(!json.contains(&other));

        // Logout cancels replay but must never clear the pending file; the
        // other account's entry and both lastErrors stay untouched too.
        state.session_logout().await.expect("logout");
        assert!(path.exists(), "logout must not clear the pending store");
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("tx-secret"));
        assert!(raw.contains("orig-secret"));
        assert!(raw.contains("\"lastErrors\""));
        assert!(raw.contains("\"INVALID_INPUT\""));
        assert!(raw.contains("\"MEMBERSHIP_CONFLICT\""));
        let after = state
            .purchases_pending_membership()
            .await
            .expect("logged-out summary");
        assert!(!after.pending);
        assert_eq!(after.count, 0);
        assert_eq!(after.last_error, None);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn permanent_failures_surface_last_error_via_pending_summary() {
        let (dir, state) = imported_shell_state("last-error-summary");
        let address = shell_address(&state);
        let tag = keel_session::messaging::membership::account_tag(&address);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let data_dir = state.app_data_dir().expect("data dir");
        let attempt = |now_ms| crate::purchases::PendingAttempt {
            account_tag: Some(&tag),
            context: None,
            now_ms,
            wipe_epoch: crate::purchases::pending_wipe_epoch(&data_dir),
        };

        // 400 INVALID_INPUT: staged entry cleared, summary reports the code.
        let tx_400 = AppStoreVerifyRequest {
            transaction_id: Some("tx-400-secret".to_owned()),
            original_transaction_id: None,
        };
        let retryable: Result<(), CommandError> = Err(CommandError::new(ErrorCode::Network));
        assert_eq!(
            crate::purchases::record_submission_outcome(
                &data_dir,
                &tx_400,
                attempt(1_000),
                &retryable
            )
            .unwrap(),
            crate::purchases::PendingStoreUpdate::Staged
        );
        let invalid: Result<(), CommandError> = Err(CommandError::new(ErrorCode::InvalidInput));
        assert_eq!(
            crate::purchases::record_submission_outcome(
                &data_dir,
                &tx_400,
                attempt(2_000),
                &invalid
            )
            .unwrap(),
            crate::purchases::PendingStoreUpdate::Cleared
        );
        let summary = state
            .purchases_pending_membership()
            .await
            .expect("summary after 400");
        assert!(!summary.pending);
        assert_eq!(summary.count, 0);
        assert_eq!(
            summary.last_error,
            Some(crate::purchases::PendingMembershipLastError::InvalidInput)
        );
        let json = serde_json::to_string(&summary).unwrap();
        assert!(json.contains("\"lastError\":\"INVALID_INPUT\""));
        assert!(!json.contains("tx-400-secret"));
        assert!(!json.contains(&tag));

        // 409 MEMBERSHIP_CONFLICT: same pending=false + lastError shape.
        let tx_409 = AppStoreVerifyRequest {
            transaction_id: None,
            original_transaction_id: Some("orig-409-secret".to_owned()),
        };
        let conflict: Result<(), CommandError> =
            Err(CommandError::new(ErrorCode::MembershipConflict));
        assert_eq!(
            crate::purchases::record_submission_outcome(
                &data_dir,
                &tx_409,
                attempt(3_000),
                &conflict
            )
            .unwrap(),
            crate::purchases::PendingStoreUpdate::Cleared
        );
        let summary = state
            .purchases_pending_membership()
            .await
            .expect("summary after 409");
        assert!(!summary.pending);
        assert_eq!(summary.count, 0);
        assert_eq!(
            summary.last_error,
            Some(crate::purchases::PendingMembershipLastError::MembershipConflict)
        );

        // Next purchase/restore initiation clears the current account's code.
        crate::purchases::clear_last_error(&data_dir, Some(&tag)).unwrap();
        assert_eq!(
            state
                .purchases_pending_membership()
                .await
                .expect("summary after clear")
                .last_error,
            None
        );

        // Logout keeps the persisted code for the original account but never
        // returns it while logged out.
        assert_eq!(
            crate::purchases::record_submission_outcome(
                &data_dir,
                &tx_400,
                attempt(4_000),
                &invalid
            )
            .unwrap(),
            crate::purchases::PendingStoreUpdate::Cleared
        );
        state.session_logout().await.expect("logout");
        let raw =
            std::fs::read_to_string(crate::purchases::pending_path(&data_dir)).unwrap();
        assert!(raw.contains("\"lastErrors\""));
        assert!(raw.contains("\"INVALID_INPUT\""));
        let after = state
            .purchases_pending_membership()
            .await
            .expect("logged-out summary");
        assert!(!after.pending);
        assert_eq!(after.count, 0);
        assert_eq!(after.last_error, None);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn cancel_during_pacer_wait_prevents_post_for_old_session() {
        let (dir, state) = imported_shell_state("pacer-cancel");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let requests_before = http.requests().len();
        let tag = keel_session::messaging::membership::account_tag(&address);
        crate::purchases::pacer_delay_next_for_test(&tag, 250);
        let generation = crate::purchases::replay_generation();
        let task_state = state.clone();
        let task_tag = tag.clone();
        let task = tokio::spawn(async move {
            crate::purchases::submit_appstore_paced(
                &task_state,
                AppStoreVerifyRequest {
                    transaction_id: Some("tx-pacer-cancel".to_owned()),
                    original_transaction_id: None,
                },
                Some(task_tag.as_str()),
                generation,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        crate::purchases::cancel_replay();
        let outcome = task.await.expect("join");
        assert!(matches!(
            outcome,
            crate::purchases::PacedSubmitOutcome::Superseded
        ));
        assert_eq!(
            http.requests().len(),
            requests_before,
            "no POST may be sent after cancellation during the pacer wait"
        );
        teardown_shell_state(&state, &dir);
    }

    fn download_response(media_id: &str, mime: &str, source: PathBuf) -> MediaDownloadResponse {
        MediaDownloadResponse {
            task_id: "task-1".to_owned(),
            media_id: media_id.to_owned(),
            meta: keel_contracts::media::MediaMeta {
                kind: keel_contracts::media::MediaKind::Image,
                mime: mime.to_owned(),
                plaintext_size: 3,
                duration_ms: None,
                width: None,
                height: None,
            },
            payload: MediaPayload::Handle {
                handle: source.to_string_lossy().into_owned(),
            },
            ciphertext_size: 3,
            ciphertext_sha256: String::new(),
            plaintext_sha256: None,
            expires_at: 0,
        }
    }

    #[test]
    fn adopt_confirm_failure_abandons_without_writing_for_each_error() {
        for code in [
            ErrorCode::NotFound,
            ErrorCode::VaultLocked,
            ErrorCode::Internal,
        ] {
            let dir = temp_dir(&format!("adopt-confirm-fail-{code:?}"));
            std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
            let database_dir = dir.clone();
            let gate = Arc::new(StorageGate::new(database_dir));
            let state = CoreState::new(Ok(dir.clone()), gate);
            let received = crate::media::received_dir(&dir);
            // Fresh directory: failure must not create `received/`.
            let source = write_file(&dir.join("kernel-temp/plain-1"), &[1, 2, 3]);
            let mut response = download_response("media-1", "image/jpeg", source.clone());
            let expected = state.inner.capture_storage_epoch().unwrap();
            let error = state
                .adopt_downloaded_with(&mut response, expected, |media_id, epoch| {
                    assert_eq!(media_id, "media-1");
                    assert_eq!(epoch, expected);
                    Err(CommandError::new(code))
                })
                .unwrap_err();
            assert_eq!(error.code, code);
            assert!(!received.exists(), "failure must not create received dir");
            assert!(matches!(response.payload, MediaPayload::Handle { .. }));

            // Existing target and stale stage are removed too.
            let target = received.join("received-media-1.jpg");
            let staged = received.join(".stage-received-media-1.jpg");
            write_file(&target, &[9, 9]);
            write_file(&staged, &[8, 8]);
            let mut response = download_response("media-1", "image/jpeg", source.clone());
            let error = state
                .adopt_downloaded_with(&mut response, expected, |_, _| Err(CommandError::new(code)))
                .unwrap_err();
            assert_eq!(error.code, code);
            assert!(!target.exists());
            assert!(!staged.exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn adopt_after_unlink_waits_for_lock_and_is_rejected_without_target() {
        let dir = temp_dir("adopt-unlink-first");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let received = crate::media::received_dir(&dir);
        let stale = received.join("received-media-1.jpg");
        write_file(&stale, &[1]);
        let state = test_state(dir.clone());
        let locks = Arc::clone(&state.inner.received_locks);
        let source = write_file(&dir.join("kernel-temp/plain-1"), &[1, 2, 3]);
        let expected = state.inner.capture_storage_epoch().unwrap();
        let lock = locks.lock_for("media-1");
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let cleanup_dir = dir.clone();
        let cleanup = std::thread::spawn(move || {
            let _guard = lock.lock().unwrap();
            let removed = crate::media::cache::cleanup_received_media(&cleanup_dir, "media-1");
            locked_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            removed
        });
        locked_rx.recv().unwrap();
        let adopt_state = state.clone();
        let expected_epoch = expected;
        let adopt_source = source.clone();
        let adopt_dir = dir.clone();
        let adopt = std::thread::spawn(move || {
            let mut response = download_response("media-1", "image/jpeg", adopt_source);
            let received = crate::media::received_dir(&adopt_dir);
            let result = adopt_state.adopt_downloaded_with(
                &mut response,
                expected_epoch,
                |media_id, epoch| {
                    assert_eq!(media_id, "media-1");
                    assert_eq!(epoch, expected_epoch);
                    // The unlink finished while this adopt was blocked on the
                    // shared per-media lock; the confirm sees the target gone.
                    if received.join("received-media-1.jpg").exists() {
                        Ok(())
                    } else {
                        Err(CommandError::new(ErrorCode::NotFound))
                    }
                },
            );
            (result.map(|_| ()).map_err(|error| error.code), response)
        });
        // The adopt thread must remain blocked on the per-media lock until
        // the cleanup side finishes; releasing lets the confirm observe the
        // unlink and abandon without writing.
        std::thread::sleep(Duration::from_millis(50));
        release_tx.send(()).unwrap();
        assert_eq!(cleanup.join().unwrap(), 1);
        let (result, response) = adopt.join().unwrap();
        assert_eq!(result, Err(ErrorCode::NotFound));
        assert!(!received.join("received-media-1.jpg").exists());
        assert!(!received.join(".stage-received-media-1.jpg").exists());
        assert!(matches!(response.payload, MediaPayload::Handle { .. }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn adopt_first_then_queued_unlink_removes_materialized_file() {
        let dir = temp_dir("adopt-then-unlink");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        let source = write_file(&dir.join("kernel-temp/plain-1"), &[4, 5, 6]);
        let expected = state.inner.capture_storage_epoch().unwrap();
        let adopt_state = state.clone();
        let mut response = download_response("media-1", "image/jpeg", source);
        let (confirm_tx, confirm_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let adopt = std::thread::spawn(move || {
            adopt_state
                .adopt_downloaded_with(&mut response, expected, |_, _| {
                    confirm_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                })
                .map_err(|error| error.code)?;
            Ok::<MediaDownloadResponse, ErrorCode>(response)
        });
        confirm_rx.recv().unwrap();
        // Confirm is running under the per-media lock; the cleanup thread
        // must block until adopt writes and releases.
        let cleanup_dir = dir.clone();
        let locks = Arc::clone(&state.inner.received_locks);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let cleanup = std::thread::spawn(move || {
            let removed = crate::media::cleanup_received_media_ids(
                &cleanup_dir,
                &locks,
                &["media-1".to_owned()],
            );
            done_tx.send(removed).unwrap();
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "unlink must wait on the shared per-media lock"
        );
        release_tx.send(()).unwrap();
        let response = adopt.join().unwrap().expect("adopt succeeds");
        assert_eq!(done_rx.recv().unwrap(), 1);
        cleanup.join().unwrap();
        let target = crate::media::received_dir(&dir).join("received-media-1.jpg");
        assert!(!target.exists(), "queued unlink removed the adopted file");
        match &response.payload {
            MediaPayload::Handle { handle } => assert_eq!(PathBuf::from(handle.as_str()), target),
            MediaPayload::Bytes { .. } => panic!("adopt should return a handle"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn messages_expired_emits_ui_event_before_background_unlink() {
        let dir = temp_dir("messages-expired-order");
        let received = crate::media::received_dir(&dir);
        let expired = received.join("received-media-1.jpg");
        let kept = received.join("received-media-2.jpg");
        write_file(&expired, &[1]);
        write_file(&kept, &[2]);
        let locks = Arc::new(crate::media::ReceivedLocks::new());
        let sink = TauriMessagingSink::new(Some(dir.clone()), Arc::clone(&locks));
        let seen = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let seen_in_emit = Arc::clone(&seen);
        let expired_in_emit = expired.clone();
        sink.deliver_expired(
            MESSAGES_EXPIRED_EVENT,
            MessagesExpiredPayload {
                message_ids: vec!["m-1".to_owned()],
                media_ids: vec!["media-1".to_owned()],
            },
            |event_name, payload| {
                assert_eq!(event_name, "messages-expired");
                assert_eq!(event_name, MESSAGES_EXPIRED_EVENT);
                assert_eq!(payload.message_ids, vec!["m-1".to_owned()]);
                assert_eq!(payload.media_ids, vec!["media-1".to_owned()]);
                assert!(
                    expired_in_emit.exists(),
                    "UI callback runs before the background unlink"
                );
                lock(&seen_in_emit).push("ui");
                Ok(())
            },
        )
        .unwrap();
        // The background thread must remove only the expired media id.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while expired.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!expired.exists(), "background unlink removed the file");
        assert!(kept.exists(), "unrelated media file stays");
        assert_eq!(lock(&seen).as_slice(), &["ui"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct MissingClock;

    impl Clock for MissingClock {
        fn sample(&self) -> Option<u64> {
            None
        }
    }

    #[test]
    fn shell_internal_replay_query_labels_initial_background_and_synced_state() {
        let dir = temp_dir("app-state-query");
        let state = test_state(dir.clone());
        assert_eq!(state.current_app_state(), "background");
        state.sync_native_initial_state(true);
        assert_eq!(state.current_app_state(), "active");
        state.sync_native_initial_state(false);
        assert_eq!(state.current_app_state(), "background");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_replay_emits_only_the_current_authoritative_event() {
        let dir = temp_dir("app-state-replay");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_in_emit = Arc::clone(&seen);
        inner.replay_current_app_state_with(move |event| {
            lock(&seen_in_emit).push(event);
        });
        assert_eq!(lock(&seen).as_slice(), &["keel:app-background"]);
        inner.set_app_active(true);
        let seen_active = Arc::new(Mutex::new(Vec::new()));
        let seen_in_emit = Arc::clone(&seen_active);
        inner.replay_current_app_state_with(move |event| {
            lock(&seen_in_emit).push(event);
        });
        assert_eq!(lock(&seen_active).as_slice(), &["keel:app-active"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_background_marks_query_state_before_emitting_background() {
        let dir = temp_dir("native-background-order");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        inner.set_app_active(true);
        let observed = Arc::new(Mutex::new(Vec::new()));
        let observed_in_emit = Arc::clone(&observed);
        let inner_in_emit = Arc::clone(&inner);
        inner.handle_native_will_resign_active_with(move || {
            lock(&observed_in_emit).push(inner_in_emit.app_state_name());
        });
        assert_eq!(inner.app_state_name(), "background");
        assert_eq!(lock(&observed).as_slice(), &["background"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn native_became_active_path_keeps_query_background_until_lock_then_activates() {
        let (dir, inner, clock, events) = imported_core("native-active-query-order");
        let inner = Arc::new(inner);
        events.set_state_probe(&inner);
        let hard = inner.hard_lock_ms.load(Ordering::SeqCst);
        assert_eq!(inner.app_state_name(), "background");

        inner.on_backgrounded(0);
        clock.advance(hard);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let events_for_emit = Arc::clone(&events);
        let inner_for_emit = Arc::clone(&inner);
        inner.handle_native_became_active_with(move || {
            assert_eq!(inner_for_emit.app_state_name(), "active");
            events_for_emit.record_active();
            done_tx.send(()).unwrap();
        });
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("native active callback ran");

        assert_eq!(events.order(), vec!["app-locked", "app-active"]);
        assert_eq!(
            events.observed_states_at_lock(),
            vec!["background"],
            "a replay query racing the lock decision must stay fail-closed background"
        );
        assert_eq!(inner.app_state_name(), "active");
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cold_start_native_active_query_replays_active_without_background_interval() {
        let (dir, inner, _clock, events) = imported_core("native-cold-active");
        let inner = Arc::new(inner);
        assert_eq!(inner.app_state_name(), "background");
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let events_for_emit = Arc::clone(&events);
        inner.handle_native_became_active_with(move || {
            events_for_emit.record_active();
            done_tx.send(()).unwrap();
        });
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("native active callback ran");
        assert_eq!(events.order(), vec!["app-active"]);
        assert!(events.app_locked().is_empty());
        assert_eq!(inner.app_state_name(), "active");
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_became_active_clock_unavailable_locks_before_active() {
        let (dir, inner, _clock, events) = imported_core("native-active-clock-none");
        let mut inner = inner;
        inner.clock = Arc::new(MissingClock);
        let inner = Arc::new(inner);
        events.set_state_probe(&inner);
        let inner_for_emit = Arc::clone(&inner);
        let events_for_emit = Arc::clone(&events);
        inner.handle_native_became_active_with(move || {
            assert_eq!(inner_for_emit.app_state_name(), "active");
            events_for_emit.record_active();
        });
        assert_eq!(events.order(), vec!["app-locked", "app-active"]);
        assert_eq!(events.observed_states_at_lock(), vec!["background"]);
        assert_eq!(inner.app_state_name(), "active");
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_became_active_clock_unavailable_lock_failure_suppresses_active() {
        let (dir, inner, _clock, events) = imported_core("native-active-clock-none-fail");
        let mut inner = inner;
        inner.clock = Arc::new(MissingClock);
        inner.set_lock_failure_for_test(true);
        let inner = Arc::new(inner);
        let emitted = Arc::new(AtomicBool::new(false));
        let emitted_in_callback = Arc::clone(&emitted);
        inner.handle_native_became_active_with(move || {
            emitted_in_callback.store(true, Ordering::SeqCst);
        });
        assert!(!emitted.load(Ordering::SeqCst));
        assert_eq!(inner.app_state_name(), "background");
        assert!(events.app_locked().is_empty());
        assert_eq!(inner.cover_actions(), vec!["keep"]);
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_failure_does_not_emit_app_active_or_flip_state() {
        let (dir, inner, _clock, events) = imported_core("native-hard-lock-fail");
        let inner = Arc::new(inner);
        inner.set_lock_failure_for_test(true);
        let hard = inner.hard_lock_ms.load(Ordering::SeqCst);
        let active_emitted = Arc::new(AtomicBool::new(false));
        let active_flag = Arc::clone(&active_emitted);
        inner.complete_foreground(
            ForegroundAction {
                lock_elapsed: Some(hard),
                resume_messaging: false,
            },
            Some((hard, hard)),
            Some(7),
            move || {
                active_flag.store(true, Ordering::SeqCst);
            },
        );
        assert!(
            !active_emitted.load(Ordering::SeqCst),
            "a failed hard-lock decision must suppress keel:app-active"
        );
        assert_eq!(inner.app_state_name(), "background");
        assert!(events.order().is_empty());
        assert!(events.app_locked().is_empty());
        assert_eq!(
            inner.cover_actions(),
            vec!["keep"],
            "a failed hard-lock decision must keep the screen-guard hold"
        );
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- NL-2: next-login boundary generation, logout/invalidation teardown,
    // cache-hit defense, real sink wiring. All fixtures below are local: mock
    // HTTP/token/WS ports and temporary directories only, never the network,
    // and no test logs secrets or message content.

    const FAR_FUTURE_MS: u64 = 4_000_000_000_000;
    const TOKEN_FAIL_BODY: &[u8] = br#"{"error":{"code":"unauthorized"}}"#;

    fn imported_shell_state(name: &str) -> (PathBuf, CoreState) {
        let dir = temp_dir(name);
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state
            .inner
            .session()
            .expect("session")
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import vault");
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network enable");
        (dir, state)
    }

    fn teardown_shell_state(state: &CoreState, dir: &Path) {
        state.inner.stop_messaging_ws();
        *lock(&state.inner.messaging) = None;
        let _ = std::fs::remove_dir_all(dir);
    }

    fn set_message_expiry(inner: &CoreInner, secs: Option<u64>) {
        inner
            .settings_update(SettingsUpdateRequest {
                patch: SettingsPatch {
                    message_expiry_secs: Some(secs),
                    ..settings_patch(None)
                },
            })
            .expect("settings update");
    }

    fn challenge_response() -> Vec<u8> {
        format!(
            "{{\"challengeId\":\"challenge-1\",\"challenge\":\"{}\",\
             \"iat\":1700000000,\"expiresAt\":{FAR_FUTURE_MS},\"purpose\":\"login\"}}",
            keel_session::messaging::http::base64url_encode(&[0x5A; 32])
        )
        .into_bytes()
    }

    fn credentials_response(address: &str, access_expires_at: u64) -> Vec<u8> {
        format!(
            "{{\"address\":\"{address}\",\"accessToken\":\"access-1\",\
             \"accessExpiresAt\":{access_expires_at},\"refreshToken\":\"refresh-1\",\
             \"refreshExpiresAt\":{FAR_FUTURE_MS},\"isNewAccount\":false}}"
        )
        .into_bytes()
    }

    fn push_login_responses(http: &MockHttp, address: &str) {
        http.push(200, challenge_response());
        http.push(200, credentials_response(address, FAR_FUTURE_MS));
    }

    fn shell_address(state: &CoreState) -> String {
        state
            .inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address")
    }

    fn install_ports(
        inner: &CoreInner,
        http: Arc<MockHttp>,
        tokens: Arc<dyn RefreshTokenStore>,
        ws: Option<Arc<dyn WsConnector>>,
    ) {
        *lock(&inner.test_messaging_ports) = Some(TestMessagingPorts {
            http: Arc::clone(&http) as Arc<dyn HttpTransport>,
            tokens,
            ws,
        });
    }

    fn current_ws_shutdown(inner: &CoreInner) -> watch::Receiver<bool> {
        lock(&inner.ws)
            .as_ref()
            .expect("a live WS supervisor")
            .shutdown
            .subscribe()
    }

    struct PendingWsConnector {
        connects: AtomicUsize,
    }

    impl PendingWsConnector {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                connects: AtomicUsize::new(0),
            })
        }

        fn connects(&self) -> usize {
            self.connects.load(Ordering::SeqCst)
        }
    }

    struct PendingWsConnection;

    impl WsConnection for PendingWsConnection {
        fn send_text<'a>(&'a mut self, _text: String) -> WsFuture<'a, Result<(), TransportError>> {
            Box::pin(async { Ok(()) })
        }

        fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>> {
            Box::pin(std::future::pending())
        }

        fn close<'a>(&'a mut self, _code: u16) -> WsFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    impl WsConnector for PendingWsConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
            self.connects.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(Box::new(PendingWsConnection) as Box<dyn WsConnection>) })
        }
    }

    struct FlakyTokenStore {
        inner: MemoryTokenStore,
        fail_next_clear: AtomicBool,
    }

    impl FlakyTokenStore {
        fn new() -> Self {
            Self {
                inner: MemoryTokenStore::new(),
                fail_next_clear: AtomicBool::new(false),
            }
        }

        fn fail_next_clear(&self) {
            self.fail_next_clear.store(true, Ordering::SeqCst);
        }
    }

    impl RefreshTokenStore for FlakyTokenStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            self.inner.load()
        }

        fn store(&self, token: &str) -> Result<(), TokenError> {
            self.inner.store(token)
        }

        fn clear(&self) -> Result<(), TokenError> {
            if self.fail_next_clear.swap(false, Ordering::SeqCst) {
                Err(TokenError::Storage)
            } else {
                self.inner.clear()
            }
        }
    }

    fn seed_message_row(
        db: &MessageDb,
        id: &str,
        peer: &str,
        local_seq: i64,
        expire_at: Option<i64>,
    ) {
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO messages (id, client_id, direction, peer, kind, status, \
                 sent_at, received_at, created_at, local_seq, envelope, local_blob, nonce, \
                 unread, exp_secs, expire_at, deleted_at, exp_checked) \
                 VALUES (?1, ?2, 0, ?3, 0, 'received', 1000, 1000, 1000, ?4, ?5, ?6, ?7, \
                 1, ?8, ?9, NULL, 0)",
                (
                    id,
                    format!("client-{id}"),
                    peer,
                    local_seq,
                    Some(vec![0xAA_u8; 16]),
                    Some(vec![0xBB_u8; 8]),
                    Some(vec![0xCC_u8; 12]),
                    expire_at.map(|_| 86_400_i64),
                    expire_at,
                ),
            )
            .map_err(|_| DbError::Closed)?;
            Ok(())
        })
        .expect("seed message row");
    }

    fn seed_media_row(db: &MessageDb, message_id: &str, media_id: &str, peer: &str) {
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO media_objects (upload_id, media_id, message_id, peer, \
                 attachment_id, variant, kind, mime, plaintext_size, key_sealed, key_nonce, \
                 header, ciphertext_path, ciphertext_size, chunk_bytes, chunks, direction, \
                 created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'main', 'image', 'image/jpeg', 10, \
                 ?6, ?7, ?8, NULL, 10, 10, 1, 0, 1000)",
                (
                    format!("upload-{media_id}"),
                    media_id,
                    message_id,
                    peer,
                    format!("att-{media_id}"),
                    vec![0x11_u8; 8],
                    vec![0x22_u8; 8],
                    vec![0x33_u8; 8],
                ),
            )
            .map_err(|_| DbError::Closed)?;
            Ok(())
        })
        .expect("seed media row");
    }

    fn message_state(db: &MessageDb, id: &str) -> (bool, bool) {
        db.with_connection(|conn| {
            conn.query_row(
                "SELECT deleted_at IS NOT NULL, \
                 envelope IS NULL AND local_blob IS NULL AND nonce IS NULL \
                 FROM messages WHERE id = ?1",
                [id],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
            )
            .map_err(|_| DbError::Closed)
        })
        .expect("query message state")
    }

    fn media_row_count(db: &MessageDb, media_id: &str) -> i64 {
        db.with_connection(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM media_objects WHERE media_id = ?1",
                [media_id],
                |row| row.get(0),
            )
            .map_err(|_| DbError::Closed)
        })
        .expect("count media rows")
    }

    fn wait_for_removal(path: &Path) {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while path.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!path.exists(), "{} should have been removed", path.display());
    }

    fn expired_event_ids(events: &[MessagingEvent]) -> Vec<(Vec<String>, Vec<String>)> {
        events
            .iter()
            .filter_map(|event| match event {
                MessagingEvent::MessagesExpired(payload) => Some((
                    payload.message_ids.clone(),
                    payload.media_ids.clone(),
                )),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn login_boundary_gen_starts_at_one_and_first_build_consumes_it() {
        let (dir, state) = imported_shell_state("nl2-gen-start");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 1);

        let first = state.inner.messaging().expect("first build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert!(first.db().is_open());

        let cached = state.inner.messaging().expect("cached access");
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin],
            "a cache hit at generation zero must not call open_ready again"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn failed_open_ready_keeps_generation_and_retry_still_uses_new_login() {
        let (dir, state) = imported_shell_state("nl2-failed-open");
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 1);

        let error = state
            .inner
            .messaging()
            .err()
            .expect("locked vault refuses");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        assert!(lock(&state.inner.messaging).is_none());
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );

        state.inner.unlock(PASSWORD).expect("unlock");
        let service = state.inner.messaging().expect("retry succeeds");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(lock(&state.inner.messaging)
            .as_ref()
            .is_some_and(|cached| Arc::ptr_eq(cached, &service)));
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn cas_failure_on_concurrent_invalidation_keeps_the_new_generation() {
        let (dir, state) = imported_shell_state("nl2-cas-race");
        let sink = Arc::clone(&state.inner.messaging_events);
        *lock(&state.inner.after_ready_before_cas) = Some(Box::new(move || {
            sink.emit(MessagingEvent::SessionUpdated(
                keel_contracts::events::SessionUpdatedPayload {
                    logged_in: false,
                    access_expires_at: None,
                },
            ));
        }));

        let first = state.inner.messaging().expect("first build");
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            2,
            "initial 1 plus the concurrent invalidation must survive a failed CAS"
        );
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert!(Arc::ptr_eq(
            &first,
            lock(&state.inner.messaging).as_ref().expect("cached")
        ));

        let second = state.inner.messaging().expect("defended rebuild");
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(!first.db().is_open(), "the stale service was closed and dropped");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn resume_build_never_clears_a_newly_raised_generation() {
        let (dir, state) = imported_shell_state("nl2-resume-race");
        let first = state.inner.messaging().expect("first build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        first.db().close();

        let sink = Arc::clone(&state.inner.messaging_events);
        *lock(&state.inner.after_ready_before_cas) = Some(Box::new(move || {
            sink.emit(MessagingEvent::SessionUpdated(
                keel_contracts::events::SessionUpdatedPayload {
                    logged_in: false,
                    access_expires_at: None,
                },
            ));
        }));

        let resumed = state.inner.messaging().expect("resume rebuild");
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::Resume]
        );
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            1,
            "a Resume build must never clear a generation raised meanwhile"
        );

        let rebuilt = state.inner.messaging().expect("next call rebuilds NewLogin");
        assert!(!Arc::ptr_eq(&resumed, &rebuilt));
        assert!(!resumed.db().is_open());
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[
                LoginBoundary::NewLogin,
                LoginBoundary::Resume,
                LoginBoundary::NewLogin
            ]
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn locks_and_lifecycle_do_not_raise_generation_and_rebuild_with_resume() {
        let (dir, state) = imported_shell_state("nl2-locks-resume");
        set_message_expiry(&state.inner, Some(0));
        let first = state.inner.messaging().expect("first build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        seed_message_row(first.db(), "m-keep", &shell_address(&state), 1, None);

        // Soft lock + unlock: same process, same cached service, no full clear.
        state.inner.set_soft_lock_gate_for_test(true);
        assert_eq!(state.inner.apply_resume(SOFT_LOCK_AFTER_MS), LockAction::SoftLock);
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        state.inner.unlock(PASSWORD).expect("unlock soft lock");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let cached = state.inner.messaging().expect("cached after soft lock");
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(message_state(first.db(), "m-keep"), (false, false));

        // Hard lock + unlock: the lock hook closed the DB, so the rebuild uses
        // Resume and leaves the seeded message alive even with setting 0.
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("hard lock");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(!first.db().is_open());
        state.inner.unlock(PASSWORD).expect("unlock hard lock");
        state.inner.resume_after_unlock();
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::Resume]
        );
        let after_lock = state.inner.messaging().expect("service after unlock");
        assert_eq!(message_state(after_lock.db(), "m-keep"), (false, false));

        // Background/foreground bookkeeping never raises the generation.
        state.inner.on_backgrounded_lifecycle(1_000);
        state.inner.on_foregrounded(2_000);
        assert_eq!(state.inner.apply_resume(1_000), LockAction::None);
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::Resume]
        );
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn session_logout_success_tears_down_and_next_login_cleans_locally() {
        let (dir, state) = imported_shell_state("nl2-logout-success");
        set_message_expiry(&state.inner, Some(0));
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(FlakyTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );

        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        let first_shutdown = current_ws_shutdown(&state.inner);
        let first_service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("cached service");

        seed_message_row(first_service.db(), "m-1", &address, 1, None);
        seed_media_row(first_service.db(), "m-1", "media-1", &address);
        let kernel_temp = write_file(
            &dir.join(SECURE_DIR).join("media-tmp/kernel/plain.tmp"),
            &[1, 2, 3],
        );
        let received_logout = write_file(
            &crate::media::received_dir(&dir).join("received-logout.jpg"),
            &[4, 5],
        );

        state.session_logout().await.expect("logout");
        assert_ne!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "a successful logout raises a fresh pending generation"
        );
        assert!(lock(&state.inner.ws).is_none(), "the old supervisor is stopped");
        assert!(*first_shutdown.borrow(), "shutdown watch was signalled");
        assert!(lock(&state.inner.messaging).is_none(), "the slot is cleared");
        assert!(!first_service.db().is_open(), "the old DB is closed");
        drop(first_service);
        assert!(!received_logout.exists(), "existing received cleanup still runs");
        assert!(!kernel_temp.exists(), "logout clears kernel temp plaintext");

        // After logout, seed a received copy so the relogin boundary cleanup's
        // messages-expired event proves the real sink path (B1-2 order).
        let received_event = write_file(
            &crate::media::received_dir(&dir).join("received-media-1.jpg"),
            &[6, 7],
        );
        state.inner.messaging_events.clear_recorded_events();
        let sink_probe = Arc::clone(&state.inner.messaging_events);
        let cleaned_before_login = Arc::new(AtomicBool::new(false));
        let cleaned_flag = Arc::clone(&cleaned_before_login);
        http.push_fn(move |_request| {
            let cleaned = sink_probe
                .recorded_events()
                .iter()
                .any(|event| matches!(event, MessagingEvent::MessagesExpired(_)));
            cleaned_flag.store(cleaned, Ordering::SeqCst);
            HttpResponse {
                status: 200,
                body: challenge_response(),
                retry_after_ms: None,
            }
        });
        http.push(200, credentials_response(&address, FAR_FUTURE_MS));

        let status = state.session_login().await.expect("relogin");
        assert!(status.logged_in);
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "the successful NewLogin build consumes the new generation"
        );
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        assert!(
            cleaned_before_login.load(Ordering::SeqCst),
            "NewLogin cleanup completes before the login network call"
        );
        assert!(lock(&state.inner.ws).is_some(), "relogin starts a new supervisor");
        assert!(ws.connects() >= 1);

        let events = expired_event_ids(&state.inner.messaging_events.recorded_events());
        assert!(events.iter().any(|(message_ids, media_ids)| {
            message_ids == &vec!["m-1".to_owned()] && media_ids == &vec!["media-1".to_owned()]
        }));
        let rebuilt = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("rebuilt service");
        assert_eq!(message_state(rebuilt.db(), "m-1"), (true, true));
        assert_eq!(media_row_count(rebuilt.db(), "media-1"), 0);
        wait_for_removal(&received_event);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn login_failure_after_logout_still_clears_locally_and_consumes_boundary() {
        let (dir, state) = imported_shell_state("nl2-login-fail-after-logout");
        set_message_expiry(&state.inner, Some(0));
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );

        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("cached service");
        seed_message_row(service.db(), "m-fail-login", &address, 1, None);
        seed_media_row(service.db(), "m-fail-login", "media-fail-login", &address);
        state.session_logout().await.expect("logout");
        assert_ne!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        state.inner.messaging_events.clear_recorded_events();

        http.push_error(TransportError::Offline);
        let login_error = state.session_login().await.expect_err("login fails offline");
        assert_eq!(login_error.code, ErrorCode::Network);
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "local cleanup runs and the generation is consumed even when login fails"
        );
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        let rebuilt = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("local service rebuilt before the failed login");
        assert_eq!(
            message_state(rebuilt.db(), "m-fail-login"),
            (true, true),
            "the boundary cleanup is not rolled back by a failed login"
        );
        assert_eq!(media_row_count(rebuilt.db(), "media-fail-login"), 0);
        assert_eq!(
            expired_event_ids(&state.inner.messaging_events.recorded_events()).len(),
            1
        );
        assert!(lock(&state.inner.ws).is_none(), "no supervisor on a failed login");

        push_login_responses(&http, &address);
        state.session_login().await.expect("successful retry");
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin],
            "a later successful login reuses the cached service and does not rerun NewLogin"
        );
        assert_eq!(
            expired_event_ids(&state.inner.messaging_events.recorded_events()).len(),
            1,
            "no second boundary cleanup event"
        );
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(lock(&state.inner.ws).is_some());
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn session_logout_failure_keeps_ws_slot_db_and_generation() {
        let (dir, state) = imported_shell_state("nl2-logout-failure");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(FlakyTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("cached service");
        let shutdown = current_ws_shutdown(&state.inner);

        tokens.fail_next_clear();
        let error = state.session_logout().await.expect_err("token clear fails");
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "a failed logout must not raise the boundary generation"
        );
        assert!(
            lock(&state.inner.ws)
                .as_ref()
                .is_some_and(|existing| existing.shutdown.subscribe().same_channel(&shutdown)),
            "the WS supervisor stays running on failure"
        );
        assert!(!*shutdown.borrow());
        assert!(lock(&state.inner.messaging)
            .as_ref()
            .is_some_and(|cached| Arc::ptr_eq(cached, &service)));
        assert!(service.db().is_open(), "the DB stays open on failure");

        state.session_logout().await.expect("retry succeeds");
        assert_ne!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(lock(&state.inner.ws).is_none());
        assert!(*shutdown.borrow());
        assert!(lock(&state.inner.messaging).is_none());
        assert!(!service.db().is_open());
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn forced_refresh_401_invalidates_then_cache_defense_rebuilds_new_login() {
        let (dir, state) = imported_shell_state("nl2-forced-invalidation");
        set_message_expiry(&state.inner, Some(0));
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let shutdown = current_ws_shutdown(&state.inner);
        let old_service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("cached service");
        seed_message_row(old_service.db(), "m-forced", &address, 1, None);
        seed_media_row(old_service.db(), "m-forced", "media-forced", &address);
        state.inner.messaging_events.clear_recorded_events();

        // The authorized call answers 401, and the forced refresh also 401s:
        // the kernel calls end_session and emits SessionUpdated{logged_in:false}.
        http.push(401, TOKEN_FAIL_BODY.to_vec());
        http.push(401, TOKEN_FAIL_BODY.to_vec());
        let error = state
            .directory_lookup(DirectoryLookupRequest {
                address: address.clone(),
            })
            .await
            .expect_err("refresh 401 ends the session");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            1,
            "the sink raises one pending generation on forced invalidation"
        );
        assert!(lock(&state.inner.ws).is_none(), "the sink stops the WS supervisor");
        assert!(*shutdown.borrow());
        assert!(
            old_service.db().is_open(),
            "the sink must not close the DB from emit (erase deadlock rule)"
        );
        assert!(lock(&state.inner.messaging)
            .as_ref()
            .is_some_and(|cached| Arc::ptr_eq(cached, &old_service)));

        let rebuilt = state.inner.messaging().expect("cache defense rebuilds");
        assert!(!Arc::ptr_eq(&old_service, &rebuilt));
        assert!(
            !old_service.db().is_open(),
            "cache defense closes the stale service's DB before rebuilding"
        );
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        assert_eq!(
            expired_event_ids(&state.inner.messaging_events.recorded_events()).len(),
            1,
            "the NewLogin rebuild cleans locally through the real sink"
        );
        assert_eq!(message_state(rebuilt.db(), "m-forced"), (true, true));
        assert_eq!(media_row_count(rebuilt.db(), "media-forced"), 0);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn transient_network_and_refresh_failures_do_not_raise_generation() {
        let (dir, state) = imported_shell_state("nl2-transient-failures");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let shutdown = current_ws_shutdown(&state.inner);
        let service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("cached service");

        let check_untouched = |label: &str| {
            assert_eq!(
                state.inner.login_boundary_gen.load(Ordering::SeqCst),
                0,
                "{label}: generation must not move"
            );
            assert!(
                lock(&state.inner.ws)
                    .as_ref()
                    .is_some_and(|existing| existing.shutdown.subscribe().same_channel(&shutdown)),
                "{label}: supervisor must stay running"
            );
            assert!(!*shutdown.borrow());
            assert!(lock(&state.inner.messaging)
                .as_ref()
                .is_some_and(|cached| Arc::ptr_eq(cached, &service)));
            assert!(service.db().is_open());
            assert!(service.session_status().expect("status").logged_in);
        };
        let lookup = || DirectoryLookupRequest {
            address: address.clone(),
        };

        http.push_error(TransportError::Offline);
        assert!(state.directory_lookup(lookup()).await.is_err());
        check_untouched("transient request failure");

        http.push(401, TOKEN_FAIL_BODY.to_vec());
        http.push(500, br#"{"error":{"code":"internal"}}"#.to_vec());
        assert!(state.directory_lookup(lookup()).await.is_err());
        check_untouched("refresh 5xx");

        http.push(401, TOKEN_FAIL_BODY.to_vec());
        http.push_error(TransportError::Offline);
        assert!(state.directory_lookup(lookup()).await.is_err());
        check_untouched("refresh timeout/offline");

        assert!(!state
            .inner
            .messaging_events
            .recorded_events()
            .iter()
            .any(|event| matches!(event,
                MessagingEvent::SessionUpdated(payload) if !payload.logged_in)));
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin],
            "no rebuild happened during the transient failures"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn cache_hit_defense_covers_messaging_and_remediation_and_locked_state() {
        let (dir, state) = imported_shell_state("nl2-cache-defense");
        let first = state.inner.messaging().expect("first build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);

        state.inner.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        let second = state.inner.messaging().expect("messaging defends");
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(!first.db().is_open());
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );

        state.inner.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        let third = state
            .inner
            .messaging_for_remediation()
            .expect("remediation defends");
        assert!(!Arc::ptr_eq(&second, &third));
        assert!(!second.db().is_open());
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[
                LoginBoundary::NewLogin,
                LoginBoundary::NewLogin,
                LoginBoundary::NewLogin
            ]
        );

        // Even when the vault is locked (and the cached service is the only
        // one the old short-circuit would return), a pending generation must
        // not hand it back.
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        state.inner.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        let error = state
            .inner
            .messaging_for_remediation()
            .err()
            .expect("locked vault + pending generation refuses the cache");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert_ne!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(lock(&state.inner.messaging).is_none());
        assert!(!third.db().is_open());
        assert_eq!(
            lock(&state.inner.open_ready_calls).last().copied(),
            Some(LoginBoundary::NewLogin)
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn erase_local_data_raises_generation_and_does_not_deadlock_with_sink() {
        let (dir, state) = imported_shell_state("nl2-erase-deadlock");
        let old = state.inner.messaging().expect("build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);

        let inner = Arc::clone(&state.inner);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let result = inner.erase_local_data();
            let _ = done_tx.send(result);
        });
        let result = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("erase_local_data must not deadlock while holding the messaging lock");
        result.expect("erase succeeds");
        handle.join().expect("erase thread");

        assert_ne!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "erase raises a pending generation"
        );
        assert_eq!(
            state.inner.webview_clear_calls(),
            vec!["account-erase"],
            "erase keeps its best-effort browsing-data clear with its own reason"
        );
        assert!(lock(&state.inner.messaging).is_none());
        assert!(!old.db().is_open());
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));

        state
            .inner
            .session()
            .expect("session")
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("re-import after erase");
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network");
        let rebuilt = state.inner.messaging().expect("rebuild consumes boundary");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        assert!(!Arc::ptr_eq(&old, &rebuilt));
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn import_marks_a_fresh_generation_consumed_by_the_onboarding_build() {
        let dir = temp_dir("nl2-import-gen");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        // Prove the import itself raises the boundary: start from zero so the
        // onboarding build can only pick NewLogin through import's fetch_add.
        state.inner.login_boundary_gen.store(0, Ordering::SeqCst);
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin],
            "import marks the boundary before its readiness build"
        );
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "the onboarding build consumed the import boundary"
        );
        let import_service = lock(&state.inner.messaging)
            .as_ref()
            .cloned()
            .expect("import build cached");
        let cached = state.inner.messaging().expect("cache hit");
        assert!(Arc::ptr_eq(&import_service, &cached));
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin],
            "a consumed import boundary does not rebuild on the next call"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn import_keeps_the_boundary_pending_when_the_onboarding_build_fails() {
        let dir = temp_dir("nl2-import-failed-build");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state.inner.login_boundary_gen.store(0, Ordering::SeqCst);
        let lease = state.inner.gate.maintenance_lease().expect("outer lease");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import succeeds even if the readiness build fails");
        drop(lease);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin],
            "the failed build was still attempted as NewLogin"
        );
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            1,
            "a failed onboarding build leaves the import boundary pending"
        );
        assert!(lock(&state.inner.messaging).is_none());

        let service = state.inner.messaging().expect("retry build succeeds");
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(service.db().is_open());
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn real_sink_receives_wall_clock_phase_a_expired_event() {
        let (dir, state) = imported_shell_state("nl2-wall-clock-sink");
        let address = shell_address(&state);
        set_message_expiry(&state.inner, Some(86_400));
        let db_path = state.inner.messaging_db_path().expect("db path");
        let seed = MessageDb::open(&db_path).expect("seed db");
        seed_message_row(&seed, "wall-1", &address, 1, Some(1));
        seed_media_row(&seed, "wall-1", "wall-media-1", &address);
        drop(seed);
        let received = write_file(
            &crate::media::received_dir(&dir).join("received-wall-media-1.jpg"),
            &[8, 9],
        );

        let service = state.inner.messaging().expect("build");
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let events = expired_event_ids(&state.inner.messaging_events.recorded_events());
        assert!(
            events.iter().any(|(message_ids, media_ids)| {
                message_ids == &vec!["wall-1".to_owned()]
                    && media_ids == &vec!["wall-media-1".to_owned()]
            }),
            "B1 wall-clock Phase A events go through the real Tauri sink"
        );
        assert_eq!(message_state(service.db(), "wall-1"), (true, true));
        assert_eq!(media_row_count(service.db(), "wall-media-1"), 0);
        wait_for_removal(&received);
        teardown_shell_state(&state, &dir);
    }

    // --- D39: best-effort WebKit browsing-data clear on login boundary,
    // logout, cache clear and account erase. Host tests have no app handle, so
    // the test-only trace records the reason before the early return.

    #[test]
    fn webkit_clear_predicate_requires_pending_generation_and_zero_expiry() {
        for gen in [0u64, 1, 2] {
            for expiry in [
                None,
                Some(0),
                Some(86_400),
                Some(259_200),
                Some(604_800),
            ] {
                assert_eq!(
                    should_clear_webkit_on_login(gen, expiry),
                    gen != 0 && expiry == Some(0),
                    "gen={gen} expiry={expiry:?}"
                );
            }
        }
    }

    #[test]
    fn next_login_clear_runs_once_on_empty_batch_when_expiry_is_next_login() {
        let (dir, state) = imported_shell_state("d39-next-login-zero");
        set_message_expiry(&state.inner, Some(0));
        let first = state.inner.messaging().expect("empty new-login build");
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert_eq!(state.inner.webview_clear_calls(), vec!["next-login"]);

        let cached = state.inner.messaging().expect("cached access");
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(
            state.inner.webview_clear_calls(),
            vec!["next-login"],
            "a later cache hit does not clear again"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn next_login_clear_skips_nonzero_expiry_settings() {
        for (index, expiry) in [None, Some(86_400), Some(259_200), Some(604_800)]
            .into_iter()
            .enumerate()
        {
            let (dir, state) =
                imported_shell_state(&format!("d39-next-login-nonzero-{index}"));
            set_message_expiry(&state.inner, expiry);
            let service = state.inner.messaging().expect("new-login build");
            assert!(service.db().is_open());
            assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert_eq!(
                lock(&state.inner.open_ready_calls).as_slice(),
                &[LoginBoundary::NewLogin]
            );
            assert!(
                state.inner.webview_clear_calls().is_empty(),
                "expiry {expiry:?} must not trigger a WebView clear"
            );
            teardown_shell_state(&state, &dir);
        }
    }

    #[test]
    fn next_login_clear_skips_resume_cache_hit_and_resume_rebuild() {
        let (dir, state) = imported_shell_state("d39-next-login-resume");
        set_message_expiry(&state.inner, Some(0));
        let first = state.inner.messaging().expect("new-login build");
        assert_eq!(state.inner.webview_clear_calls(), vec!["next-login"]);

        let cached = state.inner.messaging().expect("cache hit");
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(
            state.inner.webview_clear_calls(),
            vec!["next-login"],
            "a cache hit at generation zero must not clear again"
        );

        first.db().close();
        let resumed = state.inner.messaging().expect("resume rebuild");
        assert!(!Arc::ptr_eq(&first, &resumed));
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::Resume]
        );
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            state.inner.webview_clear_calls(),
            vec!["next-login"],
            "a Resume rebuild must not clear WebView data"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn next_login_clear_still_runs_when_generation_cas_fails() {
        let (dir, state) = imported_shell_state("d39-next-login-cas-fail");
        set_message_expiry(&state.inner, Some(0));
        let sink = Arc::clone(&state.inner.messaging_events);
        *lock(&state.inner.after_ready_before_cas) = Some(Box::new(move || {
            sink.emit(MessagingEvent::SessionUpdated(
                keel_contracts::events::SessionUpdatedPayload {
                    logged_in: false,
                    access_expires_at: None,
                },
            ));
        }));

        let service = state.inner.messaging().expect("build despite invalidation");
        assert!(service.db().is_open());
        assert_eq!(
            state.inner.login_boundary_gen.load(Ordering::SeqCst),
            2,
            "the concurrent invalidation generation survives the failed CAS"
        );
        assert_eq!(
            lock(&state.inner.open_ready_calls).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert_eq!(
            state.inner.webview_clear_calls(),
            vec!["next-login"],
            "the NewLogin build already ran boundary cleanup; CAS failure must not skip the WebView sweep"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn next_login_clear_skips_failed_open_ready_and_runs_on_retry() {
        let (dir, state) = imported_shell_state("d39-next-login-open-err");
        set_message_expiry(&state.inner, Some(0));
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");

        let error = state.inner.messaging().err().expect("locked vault refuses");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        assert!(
            state.inner.webview_clear_calls().is_empty(),
            "an open_ready error must not clear WebView data"
        );

        state.inner.unlock(PASSWORD).expect("unlock");
        let service = state.inner.messaging().expect("retry succeeds");
        assert!(service.db().is_open());
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(state.inner.webview_clear_calls(), vec!["next-login"]);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn logout_clear_runs_only_after_successful_logout() {
        let (dir, state) = imported_shell_state("d39-logout-ok");
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            None,
        );
        state.inner.messaging().expect("build");
        assert!(state.inner.webview_clear_calls().is_empty());
        state.session_logout().await.expect("logout");
        assert_eq!(state.inner.webview_clear_calls(), vec!["logout"]);
        teardown_shell_state(&state, &dir);

        let (dir, state) = imported_shell_state("d39-logout-err");
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(FlakyTokenStore::new());
        tokens.fail_next_clear();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            None,
        );
        state.inner.messaging().expect("build");
        let error = state.session_logout().await.expect_err("logout fails");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            state.inner.webview_clear_calls().is_empty(),
            "a failed logout must not clear WebView data"
        );
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn cache_clear_webview_clear_matches_requested_scopes() {
        let dir = temp_dir("d39-cache-clear-scopes");
        let inner = test_core(dir.clone());

        let full = inner
            .cache_clear(CacheClearRequest { scopes: None })
            .expect("full clear");
        assert_eq!(full.results.len(), 5);
        assert_eq!(inner.webview_clear_calls(), vec!["cache-clear"]);

        let view = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![CacheCategory::ViewCache, CacheCategory::ViewCache]),
            })
            .expect("view clear");
        assert_eq!(view.results.len(), 1);
        assert_eq!(view.results[0].id, CacheCategory::ViewCache);
        assert_eq!(
            inner.webview_clear_calls(),
            vec!["cache-clear", "cache-clear"]
        );

        for scopes in [
            Some(vec![CacheCategory::OrphanTemp]),
            Some(vec![CacheCategory::Thumbnails]),
            Some(vec![CacheCategory::Logs]),
            Some(vec![CacheCategory::Other]),
            Some(vec![]),
        ] {
            let response = inner
                .cache_clear(CacheClearRequest { scopes })
                .expect("non-view clear");
            assert!(response
                .results
                .iter()
                .all(|result| result.id != CacheCategory::ViewCache));
            assert_eq!(
                inner.webview_clear_calls(),
                vec!["cache-clear", "cache-clear"],
                "a scope set without ViewCache must not clear WebView data"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn cache_clear_webview_clear_runs_even_when_view_cache_reports_failure() {
        let dir = temp_dir("d39-cache-clear-view-fail");
        let inner = test_core(dir.clone());
        let secure = dir.join(SECURE_DIR);
        std::fs::create_dir_all(secure.join("media-tmp/shell")).expect("shell dir");
        let outside = temp_dir("d39-cache-clear-outside");
        std::os::unix::fs::symlink(&outside, secure.join("media-tmp/shell/received"))
            .expect("symlink");

        let response = inner
            .cache_clear(CacheClearRequest {
                scopes: Some(vec![CacheCategory::ViewCache]),
            })
            .expect("command still succeeds");
        let view = response
            .results
            .iter()
            .find(|result| result.id == CacheCategory::ViewCache)
            .expect("view cache row");
        assert!(!view.ok, "symlinked received dir makes ViewCache report failure");
        assert_eq!(response.freed_bytes, 0);
        assert_eq!(inner.webview_clear_calls(), vec!["cache-clear"]);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn cache_clear_busy_fence_returns_error_without_webview_clear() {
        let dir = temp_dir("d39-cache-clear-busy");
        let inner = test_core(dir.clone());
        let gate = Arc::clone(&inner.gate);
        let (acquired_tx, acquired_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            let lease = gate.maintenance_lease().expect("outer lease");
            acquired_tx.send(()).expect("signal acquired");
            release_rx.recv().expect("wait release");
            drop(lease);
        });
        acquired_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("lease acquired");

        let error = inner
            .cache_clear(CacheClearRequest { scopes: None })
            .expect_err("busy fence must fail the command");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            inner.webview_clear_calls().is_empty(),
            "a busy-fence error must not clear WebView data"
        );

        release_tx.send(()).expect("release lease");
        holder.join().expect("holder thread");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_webview_data_without_app_traces_reason_and_does_not_panic() {
        let dir = temp_dir("d39-clear-no-app");
        let inner = test_core(dir.clone());
        inner.clear_webview_data("logout");
        assert_eq!(inner.webview_clear_calls(), vec!["logout"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn push_set_enabled_gates_unlocked_and_open_network_gate() {
        let dir = temp_dir("push-core-gate");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        let initial = state.push_state();
        assert!(initial.enabled);
        assert_eq!(
            initial.permission,
            keel_contracts::push::NotificationPermission::Undetermined
        );
        assert!(!initial.token_available);

        let locked = state
            .set_push_enabled(true)
            .await
            .expect_err("no vault yet");
        assert_eq!(locked.code, ErrorCode::VaultLocked);

        state
            .inner
            .session()
            .expect("session")
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");

        let gated = state
            .set_push_enabled(true)
            .await
            .expect_err("gate closed must fail before prompting");
        assert_eq!(gated.code, ErrorCode::Network);
        assert!(state.push_state().enabled, "gated call must not change intent");

        state.network_enable().await.expect("open gate");
        let disabled = state.set_push_enabled(false).await.expect("explicit off");
        assert!(!disabled.enabled);

        let enabled = state.set_push_enabled(true).await.expect("explicit on");
        assert!(enabled.enabled);
        assert_eq!(
            enabled.permission,
            keel_contracts::push::NotificationPermission::Granted
        );
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn foreground_permission_refresh_from_denied_to_granted_registers() {
        let (dir, state) = imported_shell_state("push-permission-recovery");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        state.inner.platform.set_host_push_state(
            PushPermission::Granted,
            PushPermission::Denied,
            Some("aabbcc"),
        );

        let push_requests = || -> Vec<_> {
            http.requests()
                .into_iter()
                .filter(|request| request.url.ends_with("/v1/devices/push"))
                .collect()
        };

        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        assert!(
            push_requests().is_empty(),
            "cached Denied permission must not register during login"
        );
        // The foreground reconcile can run before the async native refresh
        // lands; with the stale cached Denied it must stay a no-op.
        state.inner.reconcile_push_foreground().await;
        assert!(
            push_requests().is_empty(),
            "stale Denied reconcile must not register before the fresh read"
        );

        // Fresh native read completes (Granted) and notifies the shell hook.
        state.inner.platform.refresh_push_permission();
        assert_eq!(
            state.push_state().permission,
            keel_contracts::push::NotificationPermission::Granted
        );
        http.push(200, br#"{"ok":true}"#.to_vec());
        state.on_push_permission_refreshed().await;

        let requests = push_requests();
        assert_eq!(requests.len(), 1, "recovery must register once");
        let request = &requests[0];
        assert_eq!(
            request.method,
            keel_session::messaging::transport::HttpMethod::Post
        );
        let body: serde_json::Value =
            serde_json::from_slice(request.body.as_deref().expect("json body")).expect("json");
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["token"], "aabbcc");
        assert_eq!(body["enabled"], true);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn foreground_permission_refresh_from_granted_to_denied_unregisters_after_stale_reconcile()
    {
        let (dir, state) = imported_shell_state("push-permission-revoke");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        state.inner.platform.set_host_push_state(
            PushPermission::Granted,
            PushPermission::Granted,
            Some("aabbcc"),
        );
        let push_requests = || -> Vec<_> {
            http.requests()
                .into_iter()
                .filter(|request| request.url.ends_with("/v1/devices/push"))
                .collect()
        };

        push_login_responses(&http, &address);
        http.push(200, br#"{"ok":true}"#.to_vec());
        state.session_login().await.expect("login");
        assert_eq!(push_requests().len(), 1, "login registers enabled true");

        // Fresh OS state is Denied but the synchronous cache is still Granted:
        // the first foreground reconcile must not send anything (last_success
        // dedupe would hide the stale read).
        state.inner.platform.set_host_push_state(
            PushPermission::Denied,
            PushPermission::Granted,
            Some("aabbcc"),
        );
        state.inner.reconcile_push_foreground().await;
        assert_eq!(
            push_requests().len(),
            1,
            "stale Granted reconcile must not unregister before the fresh read"
        );

        // The async refresh lands Denied and the permission hook reconciles
        // again, this time unregistering the device.
        state.inner.platform.refresh_push_permission();
        assert_eq!(
            state.push_state().permission,
            keel_contracts::push::NotificationPermission::Denied
        );
        http.push(200, br#"{"ok":true}"#.to_vec());
        state.on_push_permission_refreshed().await;
        let requests = push_requests();
        assert_eq!(requests.len(), 2, "revocation must unregister once");
        let body: serde_json::Value =
            serde_json::from_slice(requests[1].body.as_deref().expect("json body")).expect("json");
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["token"], "aabbcc");
        assert_eq!(body["enabled"], false);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn timed_out_disabled_enable_settles_late_permission_grant() {
        let (dir, state) = imported_shell_state("push-late-grant");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        state.inner.platform.set_host_push_state(
            PushPermission::Undetermined,
            PushPermission::Undetermined,
            None,
        );
        assert!(!state
            .set_push_enabled(false)
            .await
            .expect("explicit off")
            .enabled);
        state.inner.platform.set_host_push_state(
            PushPermission::Undetermined,
            PushPermission::Undetermined,
            Some("aabbcc"),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let push_requests = || -> Vec<_> {
            http.requests()
                .into_iter()
                .filter(|request| request.url.ends_with("/v1/devices/push"))
                .collect()
        };
        assert!(push_requests().is_empty(), "explicit off stays off");

        state.inner.platform.set_host_push_prompt_timeout(true);
        let error = state
            .set_push_enabled(true)
            .await
            .expect_err("bounded prompt wait times out");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            !state.push_state().enabled,
            "timeout must not flip the stored intent or register"
        );

        state.inner.platform.set_host_push_state(
            PushPermission::Granted,
            PushPermission::Granted,
            Some("aabbcc"),
        );
        http.push(200, br#"{"ok":true}"#.to_vec());
        state.on_push_permission_refreshed().await;

        let after = state.push_state();
        assert!(after.enabled, "late grant must settle the enable intent");
        assert_eq!(
            after.permission,
            keel_contracts::push::NotificationPermission::Granted
        );
        let requests = push_requests();
        assert_eq!(requests.len(), 1, "late grant must register once");
        let body: serde_json::Value =
            serde_json::from_slice(requests[0].body.as_deref().expect("json body")).expect("json");
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["token"], "aabbcc");
        assert_eq!(body["enabled"], true);
        teardown_shell_state(&state, &dir);
    }

    #[tokio::test]
    async fn timed_out_disabled_enable_late_denial_keeps_intent_disabled() {
        let (dir, state) = imported_shell_state("push-late-denial");
        let address = shell_address(&state);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let ws = PendingWsConnector::new();
        install_ports(
            &state.inner,
            Arc::clone(&http),
            Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>,
            Some(Arc::clone(&ws) as Arc<dyn WsConnector>),
        );
        state.inner.platform.set_host_push_state(
            PushPermission::Undetermined,
            PushPermission::Undetermined,
            None,
        );
        assert!(!state
            .set_push_enabled(false)
            .await
            .expect("explicit off")
            .enabled);
        state.inner.platform.set_host_push_state(
            PushPermission::Undetermined,
            PushPermission::Undetermined,
            Some("aabbcc"),
        );
        push_login_responses(&http, &address);
        state.session_login().await.expect("login");
        let push_requests = || -> Vec<_> {
            http.requests()
                .into_iter()
                .filter(|request| request.url.ends_with("/v1/devices/push"))
                .collect()
        };

        state.inner.platform.set_host_push_prompt_timeout(true);
        let error = state
            .set_push_enabled(true)
            .await
            .expect_err("bounded prompt wait times out");
        assert_eq!(error.code, ErrorCode::Internal);

        state.inner.platform.set_host_push_state(
            PushPermission::Denied,
            PushPermission::Denied,
            Some("aabbcc"),
        );
        state.on_push_permission_refreshed().await;
        assert!(!state.push_state().enabled);
        assert!(push_requests().is_empty());

        // The denial settled the timed-out prompt: a later Settings grant must
        // not auto-flip the explicit Disabled intent.
        state.inner.platform.set_host_push_state(
            PushPermission::Granted,
            PushPermission::Granted,
            Some("aabbcc"),
        );
        state.on_push_permission_refreshed().await;
        assert!(!state.push_state().enabled);
        assert!(push_requests().is_empty());
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn duress_wipe_without_messaging_removes_stale_push_state_file() {
        let (dir, inner, _clock, _events) = imported_core("push-core-duress-file");
        *lock(&inner.messaging) = None;
        let push_state_file = dir.join(SECURE_DIR).join("push-state.json");
        write_file(
            &push_state_file,
            br#"{"pendingUnregister":true,"registered":true}"#,
        );
        assert!(lock(&inner.messaging).is_none(), "no service built yet");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        let error = inner.unlock(DURESS).unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(
            !push_state_file.exists(),
            "duress reset must remove stale kernel push state without a service"
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn erase_blocks_direct_platform_enable_after_vault_wipe() {
        let (dir, state) = imported_shell_state("push-guard-core");
        state.inner.platform.set_host_push_state(
            PushPermission::Granted,
            PushPermission::Granted,
            Some("aabbcc"),
        );
        PushRegistrar::set_enabled(&*state.inner.platform, true)
            .await
            .expect("unlocked vault allows platform enable");

        state.inner.erase_local_data().expect("erase");
        let error = PushRegistrar::set_enabled(&*state.inner.platform, true)
            .await
            .expect_err("erased vault must block a late platform enable");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn erase_resets_push_intent_and_removes_kernel_push_state() {
        let dir = temp_dir("push-core-erase");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let state = test_state(dir.clone());
        state
            .inner
            .session()
            .expect("session")
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_owned(),
            })
            .expect("import");
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*state.inner.platform, false))
            .expect("persist explicit disabled");
        assert!(!state.push_state().enabled);
        let push_state_file = dir.join(SECURE_DIR).join("push-state.json");

        state.inner.erase_local_data().expect("erase");
        assert!(state.push_state().enabled, "erase clears back to Unset/true");
        assert!(!push_state_file.exists(), "kernel push state file removed");
        teardown_shell_state(&state, &dir);
    }

    #[test]
    fn duress_wipe_resets_push_intent() {
        let (dir, inner, _clock, _events) = imported_core("push-core-duress");
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*inner.platform, false))
            .expect("persist explicit disabled");
        assert!(!inner.push_state().enabled);
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        let error = inner.unlock(DURESS).unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(inner.push_state().enabled, "duress clears back to Unset/true");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_resets_push_intent_and_removes_kernel_push_state() {
        let dir = temp_dir("push-core-residual");
        std::fs::create_dir_all(dir.join(SECURE_DIR)).unwrap();
        let inner = test_core(dir.clone());
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*inner.platform, false))
            .expect("persist explicit disabled");
        let push_state_file = dir.join(SECURE_DIR).join("push-state.json");
        write_file(
            &push_state_file,
            br#"{"pendingUnregister":true,"registered":true}"#,
        );
        inner.cleanup_residual_account_data();
        assert!(inner.push_state().enabled, "residual clears back to Unset/true");
        assert!(!push_state_file.exists());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

}
