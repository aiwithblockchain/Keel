use std::path::PathBuf;
#[cfg(debug_assertions)]
use std::sync::atomic::AtomicI64;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use keel_contracts::account::{AccountDeleteRequest, AccountDeleteResponse};
use keel_contracts::cache::{CacheClearRequest, CacheClearResponse, CacheStatsResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{
    AppLockedPayload, BioInvalidatedCode, BioInvalidatedPayload, SoftLockedPayload,
    APP_LOCKED_EVENT, BIO_INVALIDATED_EVENT, CONNECTION_ERROR_EVENT, MEDIA_DOWNLOAD_PROGRESS_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGES_EXPIRED_EVENT, PUSH_WAKE_EVENT,
    RECEIPT_UPDATED_EVENT, RELATION_UPDATED_EVENT, REQUEST_UPDATED_EVENT, SESSION_UPDATED_EVENT,
    SOFT_LOCKED_EVENT, WS_STATUS_EVENT,
};
use keel_contracts::events::PushWakePayload;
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
    NetworkProbeResponse, PeerProfileGetRequest, PeerProfileGetResponse, ProfileGetResponse,
    ProfileSetRequest, ProfileSetResponse, RelationsSyncRequest, RelationsSyncResponse,
    RequestAcceptRequest, RequestListResponse, RequestRejectRequest, RequestRejectResponse,
    SessionLoginRequest, SessionLogoutResponse, SessionStatus, SyncPullRequest, SyncPullResponse,
};
use keel_contracts::push::PushState;
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
#[cfg(any(target_os = "android", test))]
use keel_contracts::settings::CacheCleanupInterval;
use keel_contracts::settings::{Settings, SettingsUpdateRequest};
use keel_contracts::terms::{TermsAcceptRequest, TermsStatus};
use keel_contracts::vault::{
    BiometricAvailability, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultExportWalletKeyResponse, VaultImportRequest, VaultLockReason,
    VaultState, VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_platform::{
    evaluate_lock, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, LockAction,
    PlatformError, PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, SecureScreen,
};
use keel_session::messaging::clock::{Clock as _, SystemClock};
use keel_session::messaging::events::{MessagingEvent, MessagingEventSink};
use keel_session::messaging::session::AccountDeleteAccepted;
#[cfg(not(target_os = "android"))]
use keel_session::messaging::tokens::MemoryTokenStore;
use keel_session::messaging::tokens::RefreshTokenStore;
#[cfg(target_os = "android")]
use keel_session::messaging::tokens::TokenError;
use keel_session::messaging::transport::{HttpTransport, ReqwestTransport};
use keel_session::messaging::{http_base_url, LoginBoundary, MessagingService, ReadyOrigin};
use keel_session::AccountDeleteMarker;
use keel_session::{
    AppAccountTokenResponse, AppStoreVerifyRequest, BiometricSnapshot, BiometricTicket,
    CleanupResult, FileStore, MembershipStatus, PushEnableFuture, PushPlatform, PushRegistration,
    SessionEnv, SettingsStore, StorageGate, TermsStore, VaultSession, MEDIA_OBJECTS_DIR,
};
use tauri::Emitter;
use tauri::Manager;
use tokio::sync::{watch, Mutex as AsyncMutex};
use zeroize::Zeroizing;

use crate::clock::{Clock, PlatformClock};
use crate::error;
use crate::media::received::received_file_name;
use crate::platform::{AndroidPlatform, BIO_BLOB_REF};

/// Unified shell → WebView AppState signals. Payload is always null; only
/// `"active"` and `"background"` exist. `keel:app-active` follows the
/// authoritative resume decision and any `app-locked`/`soft-locked` event.
pub(crate) const APP_ACTIVE_EVENT: &str = "keel:app-active";
pub(crate) const APP_BACKGROUND_EVENT: &str = "keel:app-background";

/// Session soft lock after two minutes in the background (D12, fixed).
/// Owned by the shared platform crate; re-exported for the shell's callers.
pub use keel_platform::{DEFAULT_HARD_LOCK_MS, SOFT_LOCK_AFTER_MS};

const KEYSTORE_FILE: &str = "keystore.v1";
pub(crate) const MESSAGES_DB_FILE: &str = "messages.db";
/// Settings live beside the message database in the app data root (Android
/// path in cache-cleanup design §5.2) and must be readable before any unlock.
const SETTINGS_FILE: &str = "settings.json";
/// Installation-level terms record, beside the other data-root files. Opened
/// once per core so the kernel store's cross-call mutex is never duplicated.
const TERMS_FILE: &str = "terms.json";
/// Account-delete breakpoint next to the keystore (see [`AccountDeleteMarker`]).
const ACCOUNT_DELETE_MARKER_FILE: &str = "account-delete.json";
/// Exit cleanup waits at most this long for the storage fence; a busy fence
/// (erase, build) skips the pass and the next launch's sweep covers it.
const EXIT_CLEANUP_LEASE_MS: u64 = 1_000;

/// Bound for the shell cleanups that must answer quickly: lock, logout and
/// the fail-closed command path (design §5.4/§5.5). A busy or latched fence
/// skips the pass; the erase/startup cleanup removes the same residue.
const CLEANUP_LEASE_MS: u64 = 1_000;

/// Tri-state read of the account-delete breakpoint. `Suspicious` covers every
/// marker that exists but cannot be trusted (non-regular file, directory,
/// symlink, zero bytes, read failure, unparsable content, unknown state).
#[derive(Debug, PartialEq, Eq)]
enum AccountDeleteMarkerState {
    Missing,
    Suspicious,
    Valid(AccountDeleteMarker),
}

/// Result of the synchronous account-delete preflight: either the erase
/// already happened (local-only or offline), or the caller must attempt the
/// signed server request.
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

fn with_suffix(path: &std::path::Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Removes one whitelisted file; `true` when it is gone (absent counts as
/// success).
fn remove_file_best_effort(path: &std::path::Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => {
            log_warn(&format!("erase: {} could not be removed", path.display()));
            false
        }
    }
}

/// Removes the kernel ciphertext store (`<data>/<MEDIA_OBJECTS_DIR>`; the
/// kernel derives it from the database's parent directory). Missing is
/// success, so the erase and its startup retry stay idempotent.
fn remove_media_objects_dir(dir: &std::path::Path) -> bool {
    match std::fs::remove_dir_all(dir.join(MEDIA_OBJECTS_DIR)) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

/// Sweeps stale atomic-write temp files matching `<prefix>*.tmp`, only regular
/// files directly under `dir`: symlinks and directories are never followed or
/// removed.
fn remove_temp_files(dir: &std::path::Path, prefix: &str) -> (u32, bool) {
    let mut removed = 0u32;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return (0, true),
        Err(_) => return (0, false),
    };
    let mut ok = true;
    for entry in entries {
        let Ok(entry) = entry else {
            ok = false;
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !name.starts_with(prefix) || !name.ends_with(".tmp") {
            continue;
        }
        match entry.file_type() {
            Ok(kind) if kind.is_file() => {}
            _ => continue,
        }
        if remove_file_best_effort(&entry.path()) {
            removed += 1;
        } else {
            ok = false;
        }
    }
    (removed, ok)
}
/// Failed periodic cleanups stay due; retry at most this many times per
/// process so a broken directory cannot spin on every foreground event.
const MAX_CLEANUP_RETRIES: u32 = 3;

#[cfg(any(target_os = "android", test))]
fn interval_wire(interval: CacheCleanupInterval) -> &'static str {
    match interval {
        CacheCleanupInterval::Daily => "daily",
        CacheCleanupInterval::Weekly => "weekly",
        CacheCleanupInterval::Monthly => "monthly",
        // `non_exhaustive`: an unknown future value schedules as the default.
        _ => "daily",
    }
}

/// Records periodic-job arming on host test builds, where the Android bridge
/// does not exist; the Android path arms WorkManager directly.
#[cfg(test)]
pub(crate) mod schedule_probe {
    use std::sync::Mutex;

    use super::lock;

    static CALLS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    pub(crate) fn record(interval: &str) {
        lock(&CALLS).push(interval.to_owned());
    }

    pub(crate) fn take() -> Vec<String> {
        lock(&CALLS).drain(..).collect()
    }
}
/// Shared media root under the app data dir. Single point for the shell's
/// base path: `media-tmp/shell`. The kernel owns the root's files; the shell
/// owns only the `shell` subtree. Must stay in sync with KeelMedia.kt
/// (`MEDIA_ROOT`/`SHELL_DIR`), which check-android.sh asserts.
const MEDIA_ROOT_DIR: &str = "media-tmp";
const MEDIA_SHELL_DIR: &str = "shell";
/// Decrypted receive-side files handed to the UI. The shell's draft cleanup
/// (`media_cleanup_temp`) never touches this subtree; only lock/exit/startup/
/// fail-closed do. Cache cleanup also treats it as view cache (S7 §3).
const MEDIA_RECEIVED_DIR: &str = "received";
/// Runtime drafts: user data for cache purposes, measured but never cleared
/// by `cache_clear`. Must stay in sync with KeelMedia.kt.
const MEDIA_DRAFTS_DIR: &str = "drafts";
/// Camera captures stage here through FileProvider; startup maintenance
/// treats leftover files as orphan temp.
const CAMERA_STAGING_DIR: &str = "camera-staging";
/// Legacy shell media root from before the dataDir/shell split; the whole
/// subtree is orphan temp.
const LEGACY_FILES_MEDIA_DIR: &str = "media-tmp";
/// Host-only stand-in for the platform's files directory (`getFilesDir()`
/// on Android).
#[cfg_attr(target_os = "android", allow(dead_code))]
const FILES_DIR: &str = "files";

/// App-private files are unreadable by other apps; 0600 also keeps them
/// owner-only inside the sandbox, matching the kernel's temp files.
fn set_private_file(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Single source of truth for both relays. Release builds default to
/// production and may not target anything else: `scripts/build-android.sh`
/// and `src-tauri/build.rs` derive the production value from this literal
/// instead of repeating the host. Debug builds default to staging.
#[cfg_attr(debug_assertions, allow(dead_code))]
const PROD_MESSAGING_BASE_URL: &str = "https://keel-api.dessage.org";
#[cfg_attr(not(debug_assertions), allow(dead_code))]
const STAGING_MESSAGING_BASE_URL: &str = "https://keel-dev-api.dessage.org";

#[cfg(debug_assertions)]
const DEFAULT_MESSAGING_BASE_URL: &str = STAGING_MESSAGING_BASE_URL;
#[cfg(not(debug_assertions))]
const DEFAULT_MESSAGING_BASE_URL: &str = PROD_MESSAGING_BASE_URL;

/// Reason used when a failed unlock credential takes a previously unlocked
/// session to locked. The contract's four reasons do not cover an auth
/// failure; this reuses an existing value (it never adds a variant) and is
/// flagged as an open question in the T3 hand-off until the contract decides
/// the mapping.
const UNLOCK_FAILURE_LOCK_REASON: VaultLockReason = VaultLockReason::Manual;

/// Secure-screen reason bits: FLAG_SECURE stays on while any bit is set.
pub(crate) const PREVIEW_MNEMONIC: u8 = 1 << 0;
pub(crate) const PREVIEW_EXPORT: u8 = 1 << 1;

#[allow(dead_code)]
static START: OnceLock<Instant> = OnceLock::new();

/// Milliseconds from a process-wide monotonic clock; only differences matter.
#[allow(dead_code)]
pub fn monotonic_ms() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Serializes the shell commands that can create, replace or delete the Android
/// biometric key. Two enables both sample `was_enabled` before either persists;
/// without this gate one can clear the alias while the other is about to save a
/// blob wrapped by the key it just deleted.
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

/// Shell-side warning: this shell links no logger crate, so on Android this is
/// the logcat sink (through `android.util.Log`); elsewhere it goes to stderr.
/// Callers must never pass passwords, mnemonics or other secrets.
#[cfg(target_os = "android")]
pub(crate) fn log_warn(message: &str) {
    use jni::objects::JValue;
    use jni::JavaVM;

    // `android_context()` panics before tao initialises ndk-context; this sink
    // must never panic, least of all on the TLS-init failure path that logs
    // precisely because the context is missing.
    let Ok(context) = std::panic::catch_unwind(ndk_context::android_context) else {
        // stderr does not need the JVM; keep the message instead of dropping it.
        eprintln!("keel: {message}");
        return;
    };
    // SAFETY: tao initialises ndk-context with the process JavaVM before the
    // app starts; it stays valid for the process.
    let Ok(vm) = (unsafe { JavaVM::from_raw(context.vm().cast()) }) else {
        return;
    };
    let Ok(mut env) = vm.attach_current_thread() else {
        return;
    };
    let Ok(tag) = env.new_string("Keel") else {
        return;
    };
    let Ok(text) = env.new_string(message) else {
        return;
    };
    let Ok(class) = env.find_class("android/util/Log") else {
        return;
    };
    let _ = env.call_static_method(
        &class,
        "w",
        "(Ljava/lang/String;Ljava/lang/String;)I",
        &[JValue::Object(&tag), JValue::Object(&text)],
    );
}

#[cfg(not(target_os = "android"))]
pub(crate) fn log_warn(message: &str) {
    eprintln!("keel: {message}");
}

/// Case-insensitive https scheme check. `http_base_url` may preserve the
/// configured casing, so `HTTPS://…` has to hit the same fail-closed gate as
/// `https://`.
#[cfg(any(target_os = "android", test))]
fn is_https_url(url: &str) -> bool {
    url.split_once("://")
        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("https"))
}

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

/// External links are limited to the web and mail schemes. Anything else would
/// hand an arbitrary intent to the system, so it never leaves the shell. The
/// scheme is compared case-insensitively; spaces and control characters are
/// rejected before any intent is built.
pub(crate) fn external_url_allowed(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    {
        return false;
    }
    if rest.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    if scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http") {
        return rest.starts_with("//") && rest.len() > 2;
    }
    if scheme.eq_ignore_ascii_case("mailto") {
        return !rest.is_empty();
    }
    false
}

/// Where lock-state events go. Production forwards them to the Tauri app;
/// tests record them without a runtime.
pub trait EventSink: Send + Sync {
    fn emit_app_locked(&self, payload: AppLockedPayload);
    fn emit_soft_locked(&self, payload: SoftLockedPayload);
    fn emit_bio_invalidated(&self, payload: BioInvalidatedPayload);
    fn emit_app_active(&self);
    fn emit_app_background(&self);
    /// Empty `{}` wake for a notification click; never carries push content.
    fn emit_push_wake(&self);
    /// Production implementations store the app handle; tests ignore it.
    fn set_app(&self, _app: tauri::AppHandle) {}
}

/// Production [`EventSink`]: emits to the WebView once the app is attached.
pub struct TauriEventSink {
    app: OnceLock<tauri::AppHandle>,
    /// The process fence, shared with the core: every hard lock clears the
    /// shell trees on the storage write side (design §5.5).
    gate: Arc<StorageGate>,
}

impl EventSink for TauriEventSink {
    fn emit_app_locked(&self, payload: AppLockedPayload) {
        // Every hard lock (manual, timeout, duress, background) funnels through
        // here; unfinished drafts and received display copies must not outlive
        // the unlocked state.
        //
        // The barrier closes before the camera stops: `end` is an atomic write
        // plus a bounded wait for the one publish that may be in flight, so a
        // successful return means no `scan-result` / `scan-error` can follow,
        // while the stop itself may block on the main thread for up to its
        // timeout. A timeout here only logs: the camera still has to stop. The
        // stop is idempotent (a no-op when nothing scans). This path does not
        // take the scan command lock — it may itself run on the main thread
        // that a blocked start is waiting for.
        // The vault counts as locked before the scan ends, so a start racing
        // this path sees the flag under the gate and refuses; the barrier is
        // closed unconditionally (lock priority), without an epoch check.
        crate::scanner::lock_vault();
        // The stop line is only meaningful when a session was live (or already
        // settling); an idle lock must not fake a `scan.stop`.
        let scan_was_live = crate::scanner::is_active() || crate::scanner::stop_pending();
        let gen = crate::scanner::current_epoch();
        let barrier = crate::scanner::end();
        #[cfg(target_os = "android")]
        let stopped = crate::platform::android::bridge::scan_stop();
        #[cfg(not(target_os = "android"))]
        let stopped: Result<(), ()> = Ok(());
        if scan_was_live {
            let (source, result) = if stopped.is_err() {
                ("lock", "camera_error")
            } else if barrier.is_err() {
                ("timeout", "gate_timeout")
            } else {
                ("lock", "ok")
            };
            crate::scanner::log_event(&format!(
                "scan.stop source={source} result={result} gen={gen}",
            ));
        }
        cleanup_on_lock(&self.gate);
        if let Some(app) = self.app.get() {
            let _ = app.emit(APP_LOCKED_EVENT, payload);
        }
    }

    fn emit_soft_locked(&self, payload: SoftLockedPayload) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(SOFT_LOCKED_EVENT, payload);
        }
    }

    fn emit_bio_invalidated(&self, payload: BioInvalidatedPayload) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(BIO_INVALIDATED_EVENT, payload);
        }
    }

    fn emit_app_active(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(APP_ACTIVE_EVENT, ());
        }
    }

    fn emit_app_background(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(APP_BACKGROUND_EVENT, ());
        }
    }

    fn emit_push_wake(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(PUSH_WAKE_EVENT, PushWakePayload {});
        }
    }

    fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
enum RecordedSinkEvent {
    MessagesExpired {
        message_ids: Vec<String>,
        media_ids: Vec<String>,
    },
    SessionUpdated {
        logged_in: bool,
    },
    Other(&'static str),
    CleanupEnqueued {
        media_ids: Vec<String>,
    },
}

/// Turns kernel messaging events into Tauri events. `emit` is a wake-up
/// signal only and must never block the messaging loop; the WebView refetches
/// state on receipt.
pub struct TauriMessagingSink {
    app: OnceLock<tauri::AppHandle>,
    /// Weak back-reference so the sink can queue received-file cleanup without
    /// an `Arc` cycle; cleared if the core is already gone.
    core: OnceLock<Weak<CoreInner>>,
    #[cfg(test)]
    recorded: Mutex<Vec<RecordedSinkEvent>>,
}

impl TauriMessagingSink {
    #[cfg(test)]
    fn record_event(&self, event: &MessagingEvent) {
        let record = match event {
            MessagingEvent::MessagesExpired(payload) => RecordedSinkEvent::MessagesExpired {
                message_ids: payload.message_ids.clone(),
                media_ids: payload.media_ids.clone(),
            },
            MessagingEvent::SessionUpdated(payload) => RecordedSinkEvent::SessionUpdated {
                logged_in: payload.logged_in,
            },
            other => RecordedSinkEvent::Other(other.name()),
        };
        lock(&self.recorded).push(record);
    }

    #[cfg(test)]
    fn record_cleanup(&self, media_ids: &[String]) {
        lock(&self.recorded).push(RecordedSinkEvent::CleanupEnqueued {
            media_ids: media_ids.to_vec(),
        });
    }

    #[cfg(test)]
    fn recorded_events(&self) -> Vec<RecordedSinkEvent> {
        lock(&self.recorded).clone()
    }

    #[cfg(test)]
    fn clear_recorded_events(&self) {
        lock(&self.recorded).clear();
    }

    fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    fn set_core(&self, core: Weak<CoreInner>) {
        let _ = self.core.set(core);
    }

    fn enqueue_expired_media_cleanup(&self, media_ids: Vec<String>) {
        if media_ids.is_empty() {
            return;
        }
        let Some(core) = self.core.get().and_then(Weak::upgrade) else {
            return;
        };
        let Some((dir, gate, epoch)) = core.received_cleanup_context() else {
            return;
        };
        crate::media::received::enqueue_received_cleanup(dir, gate, epoch, media_ids);
    }
}

/// Emits `messages-expired` to the WebView first (raw payload only) and only
/// then hands the media ids to the shell cleanup hook. Factored out so the
/// ordering is unit-testable without a Tauri runtime.
fn deliver_messages_expired(
    payload: keel_contracts::events::MessagesExpiredPayload,
    emit: impl FnOnce(&'static str, keel_contracts::events::MessagesExpiredPayload),
    enqueue: impl FnOnce(Vec<String>),
) {
    let media_ids = payload.media_ids.clone();
    emit(MESSAGES_EXPIRED_EVENT, payload);
    enqueue(media_ids);
}

impl MessagingEventSink for TauriMessagingSink {
    fn emit(&self, event: MessagingEvent) {
        #[cfg(test)]
        self.record_event(&event);
        // A logout or forced invalidation invalidates the shell generation
        // immediately, without taking the messaging slot lock or touching the
        // database: the kernel emits this from `erase_credentials` while the
        // shell's erase path already holds `messaging`. The cache-hit defense
        // retires the old slot on the next service access.
        if let MessagingEvent::SessionUpdated(payload) = &event {
            if !payload.logged_in {
                if let Some(core) = self.core.get().and_then(Weak::upgrade) {
                    core.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
                    core.stop_messaging_ws();
                }
            }
        }
        match event {
            MessagingEvent::MessagesExpired(payload) => {
                // UI callback first: raw payload only, never treated as a new
                // message or unread trigger. The shell display-copy cleanup is
                // queued afterwards on the background worker.
                deliver_messages_expired(
                    payload,
                    |event_name, payload| {
                        if let Some(app) = self.app.get() {
                            let _ = app.emit(event_name, payload);
                        }
                    },
                    |media_ids| {
                        #[cfg(test)]
                        self.record_cleanup(&media_ids);
                        self.enqueue_expired_media_cleanup(media_ids);
                    },
                );
            }
            other => {
                let Some(app) = self.app.get() else {
                    return;
                };
                let _ = match other {
                    MessagingEvent::MessageReceived(payload) => {
                        app.emit(MESSAGE_RECEIVED_EVENT, payload)
                    }
                    MessagingEvent::RequestUpdated(payload) => {
                        app.emit(REQUEST_UPDATED_EVENT, payload)
                    }
                    MessagingEvent::ReceiptUpdated(payload) => {
                        app.emit(RECEIPT_UPDATED_EVENT, payload)
                    }
                    MessagingEvent::RelationUpdated(payload) => {
                        app.emit(RELATION_UPDATED_EVENT, payload)
                    }
                    MessagingEvent::SessionUpdated(payload) => {
                        app.emit(SESSION_UPDATED_EVENT, payload)
                    }
                    MessagingEvent::ConnectionError(payload) => {
                        app.emit(CONNECTION_ERROR_EVENT, payload)
                    }
                    MessagingEvent::WsStatus(payload) => app.emit(WS_STATUS_EVENT, payload),
                    MessagingEvent::MediaUploadProgress(payload) => {
                        app.emit(MEDIA_UPLOAD_PROGRESS_EVENT, payload)
                    }
                    MessagingEvent::MediaDownloadProgress(payload) => {
                        app.emit(MEDIA_DOWNLOAD_PROGRESS_EVENT, payload)
                    }
                    // `MessagingEvent` is non-exhaustive; unknown variants carry
                    // no contract event and are dropped rather than guessed.
                    _ => Ok(()),
                };
            }
        }
    }
}

/// The running WS supervisor for the current messaging generation.
struct MessagingWs {
    shutdown: watch::Sender<bool>,
    /// Detached on stop; the task exits once it observes `shutdown == true`.
    _task: tauri::async_runtime::JoinHandle<()>,
}

/// Android Keystore-backed refresh-token store. The kernel persists the
/// refresh token here across locks and restarts; the access token only ever
/// lives in core memory.
#[cfg(target_os = "android")]
struct AndroidRefreshTokenStore;

#[cfg(target_os = "android")]
impl RefreshTokenStore for AndroidRefreshTokenStore {
    fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
        crate::platform::refresh_token_load().map_err(|_| TokenError::Storage)
    }

    fn store(&self, token: &str) -> Result<(), TokenError> {
        crate::platform::refresh_token_store(token).map_err(|_| TokenError::Storage)
    }

    fn clear(&self) -> Result<(), TokenError> {
        crate::platform::refresh_token_clear().map_err(|_| TokenError::Storage)
    }
}

/// The product target persists the refresh token in the OS-protected store.
/// Host builds only run the static gates and never log in, so they keep the
/// process-local store.
#[cfg(target_os = "android")]
fn refresh_token_store() -> Arc<dyn RefreshTokenStore> {
    Arc::new(AndroidRefreshTokenStore)
}

#[cfg(not(target_os = "android"))]
fn refresh_token_store() -> Arc<dyn RefreshTokenStore> {
    Arc::new(MemoryTokenStore::new())
}

/// Authoritative AppState bookkeeping. Only Kotlin's live-Activity
/// `onResume`/`onPause` callbacks change `native_foreground`; the resume
/// generation is bumped on every transition so a pause landing while a lock
/// decision is still running discards any pending active signal.
#[derive(Debug, Default)]
struct AppLifecycleState {
    /// Set once Kotlin's live Activity lifecycle has reported at least once.
    /// Until then only a forced page-load replay may emit; the Tauri
    /// Suspended/Resumed channel cannot produce AppState signals.
    native_observed: bool,
    native_foreground: bool,
    generation: u64,
    /// Generation for which a native resume with a valid clock established
    /// foreground authority; cleared by background or a failed clock/status.
    /// Set only after every in-flight `apply_resume` decision has finished.
    foreground_authorized: Option<u64>,
    /// Native resume generation awaiting completion of all in-flight lock
    /// decisions before authorization is granted. Tauri-channel decisions can
    /// promote this only after rechecking `native_foreground` and generation.
    pending_native_authorization: Option<u64>,
    /// Resume lock decisions still running; active waits until all finish.
    decisions_in_flight: usize,
    /// Last signal emitted to the WebView, for dedupe.
    last_emitted_active: Option<bool>,
}

struct CoreInner {
    platform: Arc<AndroidPlatform>,
    data_dir: Result<PathBuf, PlatformError>,
    /// The one storage fence for this data directory (design v7 §5.1).
    /// Created before `CoreState` so the startup residual sweep, every service
    /// generation, the shell's erase and the exit cleanup share it; a second
    /// gate over the same directory would split the epoch and the latch.
    gate: Arc<StorageGate>,
    clock: Arc<dyn Clock>,
    events: Arc<dyn EventSink>,
    /// Debug-only sampling offset; process-local and never persisted.
    #[cfg(debug_assertions)]
    debug_offset_ms: AtomicI64,
    /// Command semantics shared with the other shells; built lazily because
    /// construction needs the data directory, which may be unavailable.
    session: OnceLock<Arc<VaultSession>>,
    /// Kernel settings file (`settings.json`), built lazily for the same
    /// reason; the kernel store serializes every read-modify-write. A full
    /// account erase drops the store so the next account starts from defaults.
    settings: Mutex<Option<Arc<SettingsStore>>>,
    /// Terms acceptance record (`terms.json`), built once for the same reason:
    /// the kernel store owns the process-wide write mutex.
    terms: Mutex<Option<Arc<TermsStore>>>,
    /// Failed periodic attempts in this process; reset by a success.
    cleanup_failures: AtomicU32,
    /// Messaging service, rebuilt after every lock: the kernel lock hook closes
    /// its database permanently, so a locked instance is only usable for reads
    /// that already fail closed. Shell-local mutex: the kernel lock hook never
    /// takes it, so construction may call into the vault while it is held.
    messaging: Mutex<Option<Arc<MessagingService>>>,
    /// WS supervisor for the current messaging generation; a rebuilt service
    /// gets a fresh one. Stopped on lock and logout. Shared with the
    /// supervisor task, which clears its own slot when the loop ends without
    /// needing the whole `CoreInner`.
    ws: Arc<Mutex<Option<MessagingWs>>>,
    /// Kernel messaging events → Tauri events.
    messaging_events: Arc<TauriMessagingSink>,
    /// 0 = no pending login boundary; non-zero = generation waiting for a
    /// NewLogin `open_ready` to consume. Monotonic across logout, forced
    /// invalidation, account erase and import.
    login_boundary_gen: AtomicU64,
    /// Whether a create-flow preview is live. The words exist only in the
    /// shared session and the WebView; this tracks the secure-screen reason.
    preview_active: AtomicBool,
    /// Serializes the flag change with the session's preview state so a
    /// background event can never leave a live preview with the flag off.
    preview_ops: Mutex<()>,
    /// Serializes the secure-screen decision itself: reading every reason,
    /// swapping `secure` and applying FLAG_SECURE is one critical section, so
    /// a concurrent reason change cannot be judged against stale flags.
    /// Always taken before `preview_ops`, never the other way round.
    secure_ops: Mutex<()>,
    /// Serializes shell-initiated lock transitions with the status read and
    /// FLAG_SECURE commit that decide whether an unlock attempt leaves an
    /// unlocked session. The session reports the lock transition atomically,
    /// but the shell still has to pair that with the pre-attempt state of
    /// `unlock` and write the flag; taking this lock around all of it keeps a
    /// concurrent lock's flag from being overwritten by a stale unlock result.
    lock_ops: Mutex<()>,
    /// Serializes every kernel push/HTTP sync and explicit push transition.
    /// Platform permission prompting/intent landing for explicit enable runs
    /// before this lock so an explicit disable can cancel an in-flight prompt;
    /// the kernel-facing part (including the disable landing and unregister)
    /// runs under it so enable/disable POSTs stay ordered.
    push_lock: Arc<AsyncMutex<()>>,
    /// Bumped by an explicit disable (under `push_lock`); a pending explicit
    /// enable compares it after its permission prompt and skips the kernel
    /// enable path when a close won the race.
    push_close_gen: AtomicU64,
    /// Set once the first successful `core_init` has returned, which is after
    /// the UI registered its event listeners; a cold-start push-wake click is
    /// held in `pending_push_wake` until then and flushed once.
    ui_ready: AtomicBool,
    pending_push_wake: AtomicBool,
    /// Serializes biometric key lifecycle commands (enable, disable, unlock and
    /// vault mutations that clear the key) across the system prompt.
    bio_ops: Arc<BioOpsGate>,
    /// Whether this core engaged FLAG_SECURE; it never clears a flag another
    /// screen set.
    secure: AtomicBool,
    /// Secure-screen reasons, one bit per guarded secret. The flag stays on
    /// while any bit is set, so finishing one preview must not release it for
    /// another (or for a locked vault).
    preview_reasons: AtomicU8,
    locked_secure: AtomicBool,
    /// Holds FLAG_SECURE while the vault is uninitialized and the onboarding
    /// pages can paint plaintext (the import phrase in particular) that a
    /// recents snapshot would otherwise capture.
    onboarding_secure: AtomicBool,
    background_at_ms: Mutex<Option<u64>>,
    soft_locked: AtomicBool,
    app_lifecycle: Mutex<AppLifecycleState>,
    /// Hard-lock threshold mirrored from the persisted settings (minutes →
    /// ms). Read once per resume decision so a settings change cannot split
    /// one evaluation between two thresholds.
    hard_lock_ms: AtomicU64,
    /// An account erase that left residue behind must not be followed by a new
    /// vault or any messaging work in the same process; only a complete erase
    /// (or an accepted-marker startup pass) lifts it.
    erase_failed: AtomicBool,
    /// Serializes shell-side erase runs.
    erase_ops: Mutex<()>,
    /// Active take for the shell recorder: the epoch captured at start and the
    /// staging file the recorder writes into. Cleared by stop and cancel.
    record_epoch: Mutex<Option<(u64, PathBuf)>>,
    /// Set once the Tauri app is attached; used for the best-effort WebView
    /// browsing-data clear during an account erase.
    app: OnceLock<tauri::AppHandle>,
    /// Test-only override for [`soft_lock_gate`](Self::soft_lock_gate); the
    /// production gate is a constant until B1 wires biometric enrollment.
    #[cfg(test)]
    soft_lock_gate_override: AtomicBool,
    #[cfg(test)]
    test_http: Mutex<Option<Arc<dyn HttpTransport>>>,
    #[cfg(test)]
    test_tokens: Mutex<Option<Arc<dyn RefreshTokenStore>>>,
    #[cfg(test)]
    test_ws: Mutex<Option<Arc<dyn keel_session::messaging::ws::conn::WsConnector>>>,
    #[cfg(test)]
    test_after_open_ready: Mutex<Option<Box<dyn FnOnce(&CoreInner) + Send>>>,
    #[cfg(test)]
    open_ready_boundaries: Mutex<Vec<LoginBoundary>>,
}

/// Shared core state owned by the Tauri app.
#[derive(Clone)]
pub struct CoreState {
    inner: Arc<CoreInner>,
}

/// Applies a logout outcome. Only a successful kernel logout stops the WS
/// supervisor; a failed token clear keeps the session (the kernel returns
/// INTERNAL) so a retry must find messaging still running.
fn finish_session_logout(
    result: Result<SessionLogoutResponse, CommandError>,
    stop_ws: impl FnOnce(),
) -> Result<SessionLogoutResponse, CommandError> {
    match result {
        Ok(response) => {
            stop_ws();
            Ok(response)
        }
        Err(error) => Err(error),
    }
}

/// Shell-tree cleanup as a write-lock segment (design §5.4/§5.5). The lease
/// is always taken before any deletion; the bound keeps lock, logout and
/// fail-closed paths responsive while the erase owns the fence.
fn cleanup_shell_under_lease(gate: &Arc<StorageGate>, received_only: bool) {
    match gate.maintenance_lease_timeout(Duration::from_millis(CLEANUP_LEASE_MS)) {
        Ok(Some(lease)) => {
            if received_only {
                crate::media::cleanup_received_best_effort();
            } else {
                crate::media::cleanup_all_best_effort();
            }
            drop(lease);
        }
        Ok(None) => log_warn("shell cleanup skipped: storage fence busy"),
        Err(_) => log_warn("shell cleanup skipped: storage fence unavailable"),
    }
}

/// Explicit logout keeps drafts — they belong to the next session — and clears
/// only received display copies (cache-cleanup design §6.2).
fn cleanup_after_logout(gate: &Arc<StorageGate>) {
    cleanup_shell_under_lease(gate, true);
}

/// Lock/exit still clear drafts together with received copies.
fn cleanup_on_lock(gate: &Arc<StorageGate>) {
    cleanup_shell_under_lease(gate, false);
}

/// The process-wide storage fence. `lib.rs` creates it during setup; the
/// WorkManager JNI entry can run in a process where setup never ran, so it
/// asks for this singleton instead of fencing the same directory twice.
static PROCESS_STORAGE_GATE: OnceLock<Arc<StorageGate>> = OnceLock::new();

pub(crate) fn process_storage_gate(data_dir: impl Into<PathBuf>) -> Arc<StorageGate> {
    Arc::clone(PROCESS_STORAGE_GATE.get_or_init(|| Arc::new(StorageGate::new(data_dir))))
}

impl CoreState {
    /// The one fence for this process, created by `lib.rs` before
    /// `CoreState::new` and before the startup residual sweep. A missing data
    /// directory leaves a gate over an empty path: the gate itself never
    /// touches storage, and every build that needs a path fails closed first.
    pub fn new_storage_gate(platform: &AndroidPlatform) -> Arc<StorageGate> {
        process_storage_gate(platform.app_data_dir().unwrap_or_default())
    }

    pub fn new(platform: Arc<AndroidPlatform>, gate: Arc<StorageGate>) -> Self {
        // Forward shared-kernel log lines to the device log before any kernel
        // service can be built; the one-time guard keeps repeated state
        // construction (tests included) idempotent.
        crate::log::install_kernel_sink();
        let clock: Arc<dyn Clock> = Arc::new(PlatformClock::new(platform.clone()));
        let events: Arc<dyn EventSink> = Arc::new(TauriEventSink {
            app: OnceLock::new(),
            gate: Arc::clone(&gate),
        });
        let state = Self {
            inner: Arc::new(CoreInner::new(platform, clock, events, gate)),
        };
        state
            .inner
            .messaging_events
            .set_core(Arc::downgrade(&state.inner));
        state
    }

    pub fn attach_app(&self, app: tauri::AppHandle) {
        let _ = self.inner.app.set(app.clone());
        self.inner.events.set_app(app.clone());
        self.inner.messaging_events.set_app(app);
    }

    /// Replays the current authoritative AppState after a page load or after
    /// the WebView's AppState listeners finish attaching. Payload is always
    /// null.
    pub(crate) fn replay_app_state(&self) {
        self.inner.refresh_app_state(true);
    }

    /// Kotlin's live-Activity lifecycle callback (JNI, main thread). Values
    /// other than `"resume"` fail closed to background.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn on_native_app_lifecycle(&self, kind: &str) {
        self.inner.on_native_app_lifecycle(kind);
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

    /// Samples the lifecycle clock with any debug offset applied.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn sample_clock(&self) -> Option<u64> {
        self.inner.sample_clock()
    }

    /// Shifts the sampling clock only; never touches vault, preview or flags.
    #[cfg(debug_assertions)]
    pub fn advance_debug_clock(&self, ms: i64) {
        self.inner.advance_debug_clock(ms);
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn platform(&self) -> &Arc<AndroidPlatform> {
        &self.inner.platform
    }

    /// Opaque marker for the clipboard text as it is now. Empty when the
    /// clipboard holds no text; a read failure is an error, never an empty
    /// mark the caller could mistake for "nothing to protect".
    pub fn clipboard_mark(&self) -> Result<String, CommandError> {
        let text = self
            .platform()
            .read_clipboard_text()
            .map_err(|_| error::internal())?;
        Ok(crate::platform::clipboard_mark_of(text.as_deref()))
    }

    /// Clears the clipboard only while it still holds the text the caller
    /// marked. An empty mark never clears: it protects whatever the user had
    /// copied before the export page started. The wipe is best effort — the
    /// read, compare and clear happen inside one Kotlin call, but the system
    /// clipboard has no CAS, so another process can still write between its
    /// two calls; the direction stays safe, at worst the wipe is skipped.
    /// A platform failure is an error and never clears.
    pub fn clipboard_clear_if_unchanged(&self, mark: &str) -> Result<bool, CommandError> {
        if mark.is_empty() {
            return Ok(false);
        }
        self.platform()
            .clear_clipboard_if_hash(mark)
            .map_err(|_| error::internal())
    }

    /// Fail-closed lock probe for shell-side media commands: an unreadable
    /// status counts as locked, so temp drafts never outlive an uncertain
    /// session.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn vault_unlocked(&self) -> bool {
        self.inner.vault_unlocked()
    }

    pub fn lifecycle_bridge(&self) -> Arc<dyn LifecycleSink> {
        Arc::new(LifecycleBridge {
            inner: Arc::downgrade(&self.inner),
        })
    }

    pub async fn init(
        &self,
        locale: String,
        app_version: String,
    ) -> Result<CoreInitResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.init(&locale, &app_version))
            .await
            .map_err(|_| error::internal())?
    }

    /// Opens the P0 network gate. The shared UI calls this on every Home
    /// visit; the kernel stays closed (and returns `enabled: false`) whenever
    /// the vault is not unlocked, so a locked caller cannot open it.
    pub async fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        let inner = self.inner.clone();
        let response = tauri::async_runtime::spawn_blocking(move || inner.network_enable())
            .await
            .map_err(|_| error::internal())??;
        // Home is the first point where the gate is open; a supervisor started
        // earlier would have seen a closed gate and exited at once, so the WS
        // is (re)connected here. Idempotent per Home visit.
        if response.enabled {
            self.inner.resume_messaging();
            // Gate just opened: retry any pending unregister first, then the
            // idempotent registration sync while every condition holds. Run it
            // off the command path so the gate-open response never waits on
            // push HTTP; the push lock keeps it ordered with explicit commands.
            if let Ok(service) = self.inner.messaging() {
                let push_lock = Arc::clone(&self.inner.push_lock);
                let platform = Arc::clone(&self.inner.platform);
                tauri::async_runtime::spawn(async move {
                    let _guard = push_lock.lock().await;
                    settle_late_push_enable_on(&platform);
                    service.sync_push_registration().await;
                });
            }
        }
        Ok(response)
    }

    /// Read-only reachability probe for the "can't connect" UI. It never
    /// touches the vault, the messaging database, the gate or the event sink;
    /// the shared UI calls it only from its three unlocked triggers.
    pub async fn network_probe(&self) -> Result<NetworkProbeResponse, CommandError> {
        let base_url = self.inner.messaging_base_url()?;
        Ok(keel_session::messaging::probe::network_probe(&base_url).await)
    }

    pub async fn status(&self) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.vault_status())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn session_status(&self) -> Result<SessionStatus, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.session_status())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn session_login(&self) -> Result<SessionStatus, CommandError> {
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
        let result = finish_session_logout(outcome, || self.inner.retire_messaging_generation());
        if result.is_ok() {
            // Signing out ends the unlocked session; drafts stay for the next
            // session, only received display copies go. The deletion is a
            // write-lock segment (design §5.4), so it runs off the async
            // worker with a bounded fence wait.
            let gate = Arc::clone(&self.inner.gate);
            let _ =
                tauri::async_runtime::spawn_blocking(move || cleanup_after_logout(&gate)).await;
        }
        result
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
        // The local-only path synchronously sends the best-effort push
        // unregister before erasing credentials. Serialize the preflight with
        // every other push/HTTP path so a concurrent sync cannot register or
        // race that unregister; the online preflight only writes its marker and
        // returns the service, so the lock is not held across the delete HTTP.
        let push_lock = Arc::clone(&self.inner.push_lock);
        let inner = self.inner.clone();
        let _push_guard = push_lock.lock().await;
        let outcome =
            tauri::async_runtime::spawn_blocking(move || inner.account_delete_begin(request))
                .await
                .map_err(|_| error::internal())??;
        drop(_push_guard);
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

    /// Forwards the typed report to the kernel, whose fail-closed network gate
    /// answers before any request when connectivity is closed.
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

    /// Starts the startup sweep and arms the periodic job off the main
    /// thread; the first screen never waits on either. Safe while locked.
    pub fn spawn_startup_tasks(&self) {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            inner.startup_maintenance();
            inner.schedule_periodic_cleanup();
        });
    }

    /// Startup draft sweep (design §5.5): runs synchronously from `setup`
    /// before the command channel opens, because a background sweep could let
    /// the draft list show entries from a killed process — drafts that can
    /// never be sent. The same fenced segment removes the orphan temp trees;
    /// the kernel view cache and received copies stay with the async startup
    /// maintenance.
    pub fn cleanup_drafts_on_startup(&self) {
        self.inner.cleanup_drafts_on_startup();
    }

    /// Exit cleanup, bounded so it never blocks shutdown: the fence is taken
    /// for at most ~1 s and the pass is skipped when an erase, a build or a
    /// long writer holds it — the next launch's startup sweep covers it.
    pub fn exit_cleanup(&self) {
        self.inner.exit_cleanup();
    }

    /// `media_cleanup_temp`: draft deletion under the storage fence. The lease
    /// is taken before `cleanup_ops` (fixed order: erase_ops → maintenance
    /// lease → cleanup_ops → message database), never after.
    pub async fn media_cleanup_temp(&self) -> Result<u32, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.media_cleanup_temp())
            .await
            .map_err(|_| error::internal())?
    }

    /// Picker/camera entry (P1b-1b): the epoch is captured before the picker
    /// wait and the pick lands in `drafts/` only under the storage fence.
    pub async fn media_pick_image(
        &self,
        source: String,
    ) -> Result<Option<crate::media::PickedMediaTuple>, CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_pick_image(&source))
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(|picked| picked.map(crate::media::PickedImage::into_tuple))
    }

    pub async fn media_pick_images(
        &self,
        source: String,
    ) -> Result<(Vec<crate::media::PickedMediaTuple>, u32), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_pick_images(&source))
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(crate::media::PickedImages::into_tuple)
    }

    pub async fn media_image_to_jpeg(
        &self,
        path: String,
    ) -> Result<(String, String, u32, u32, u64), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_image_to_jpeg(&path))
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(crate::media::ImageFile::into_tuple)
    }

    pub async fn media_record_start(&self) -> Result<(), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_record_start())
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
    }

    /// Returns `(path, mime, durationMs, sizeBytes)`.
    pub async fn media_record_stop(
        &self,
    ) -> Result<(String, String, u64, u64), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_record_stop())
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(crate::media::Recording::into_tuple)
    }

    /// Cancel is a fail-closed deletion path: it removes the take even while
    /// the vault is locked, so no guard applies.
    pub async fn media_record_cancel(&self) -> Result<(), CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.media_record_cancel())
            .await
            .map_err(|_| error::internal())?
    }

    /// Message-count-free cache measurement (S7 §4.2). Works while locked:
    /// the kernel view cache and database files are sized without opening the
    /// database or the vault.
    pub async fn cache_stats_get(&self) -> Result<CacheStatsResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let db_path = inner.messaging_db_path()?;
            let dirs = inner.shell_cache_dirs()?;
            Ok(crate::cache::stats(
                &db_path,
                &dirs,
                SystemClock::new().now_ms(),
            ))
        })
        .await
        .map_err(|_| error::internal())?
    }

    /// Clears regenerable cache only; user data is never touched (§4.1).
    /// The storage write side comes first, then `cleanup_ops` (design §5.4).
    pub async fn cache_clear(
        &self,
        request: CacheClearRequest,
    ) -> Result<CacheClearResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let lease = inner
                .gate
                .maintenance_lease()
                .map_err(|_| error::internal())?;
            let _guard = crate::cache::lock_cleanup();
            let db_path = inner.messaging_db_path()?;
            let dirs = inner.shell_cache_dirs()?;
            Ok(crate::cache::clear(&lease, &db_path, &dirs, &request))
        })
        .await
        .map_err(|_| error::internal())?
    }

    /// Reads `settings.json`. Available before an unlock so startup
    /// maintenance can consult the cleanup interval.
    pub async fn settings_get(&self) -> Result<Settings, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || Ok(inner.settings_store()?.settings_get()))
            .await
            .map_err(|_| error::internal())?
    }

    /// Applies a settings patch through the kernel's validating store; an
    /// unsupported `cacheCleanupInterval` comes back as `INVALID_INPUT`.
    /// Changing the interval re-arms the periodic job and runs the due check
    /// once (design §6.3).
    pub async fn settings_update(
        &self,
        request: SettingsUpdateRequest,
    ) -> Result<Settings, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.settings_update(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn directory_lookup(
        &self,
        request: DirectoryLookupRequest,
    ) -> Result<DirectoryLookupResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.directory_lookup(request).await
    }

    /// Deliberately has no `guard_unlocked` (and neither does `message_retry`):
    /// its failure path runs `fail_closed_cleanup`, which would drop queued
    /// drafts and outbox items the send queue needs to keep alive as `waiting`
    /// across a lock. A lock landing mid-send surfaces as `VAULT_LOCKED` from
    /// the kernel instead, so do not add the guard here for symmetry.
    pub async fn message_send(
        &self,
        request: MessageSendRequest,
    ) -> Result<MessageSendResponse, CommandError> {
        let service = self.inner.messaging()?;
        service.message_send(request).await
    }

    /// Fails closed after a media command that finished while the vault
    /// locked: wipe the shell's drafts and received copies again and report
    /// VAULT_LOCKED. The kernel temp dir (ciphertext copies) is cleared by the
    /// kernel's own lock hook.
    ///
    /// The storage fence counts too: while an erase is latched the process
    /// must not present anything this command produced as settled, whatever
    /// the vault says. The wipe runs on the bounded storage write side
    /// (design §5.4); a busy fence skips it and the lock/startup passes
    /// remove the same residue.
    pub(crate) fn guard_unlocked<T>(
        &self,
        result: Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        if self.inner.gate.erase_latched() {
            self.fail_closed_cleanup();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        if self.vault_unlocked() {
            result
        } else {
            self.fail_closed_cleanup();
            Err(CommandError::new(ErrorCode::VaultLocked))
        }
    }

    /// Wipes drafts and received copies for [`guard_unlocked`] on the bounded
    /// storage write side; never bumps the epoch — this path clears the shell
    /// trees only, it is not an erase.
    fn fail_closed_cleanup(&self) {
        cleanup_shell_under_lease(&self.inner.gate, false);
    }

    /// The shell's base dir, matching Kotlin: `getDataDir()/media-tmp/shell`.
    /// The core owns the shared root and keeps `media-tmp/kernel` to itself;
    /// the shell owns `drafts` (upload inputs, cleared by the UI) and
    /// `received` (display copies, cleared on lock/logout/exit) under it.
    fn shell_media_dir(&self) -> Result<PathBuf, CommandError> {
        #[cfg(target_os = "android")]
        {
            crate::media::data_dir().map(|dir| dir.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR))
        }
        #[cfg(not(target_os = "android"))]
        {
            self.inner
                .data_dir
                .as_ref()
                .map(|dir| dir.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR))
                .map_err(|_| error::internal())
        }
    }

    /// A plaintext upload source must be a file the shell itself staged under
    /// the shell media subtree (drafts or received); the kernel only ever sees
    /// the handle. The base is never created here beyond its dir.
    fn check_media_handle(&self, source: &MediaPlaintextSource) -> Result<(), CommandError> {
        let MediaPlaintextSource::Handle { handle, .. } = source else {
            return Ok(());
        };
        let dir = self.shell_media_dir()?;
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
            let service = self.inner.messaging()?;
            // G2: remember the fence epoch this download began under. The
            // decrypted staging file is adopted only if the epoch still
            // matches inside a read guard, so an erase or lock that won the
            // race after staging can never resurrect plaintext into the shell
            // subtree afterwards.
            let gate = Arc::clone(&self.inner.gate);
            let started_epoch = crate::media::capture_storage_epoch(&gate)?;
            let response = service.media_download(request).await?;
            let dir = self.shell_media_dir()?.join(MEDIA_RECEIVED_DIR);
            let confirm_service = Arc::clone(&service);
            // Moving the decrypted copy is blocking file IO (rename, or copy
            // across filesystems); keep it on the blocking pool so it cannot
            // stall other async commands.
            tauri::async_runtime::spawn_blocking(move || {
                Self::adopt_downloaded(response, dir, &gate, started_epoch, |media_id, epoch| {
                    confirm_service.confirm_media_alive_for_shell(media_id, epoch)
                })
            })
            .await
            .map_err(|_| error::internal())?
        }
        .await;
        self.guard_unlocked(result)
    }

    /// Moves a decrypted download out of the kernel's handle map into the
    /// shell subtree. `media_ack` deletes the kernel's copy, so the bubble
    /// must display the shell-owned file; those files fall to the shell's
    /// lock/exit cleanup like every other draft.
    ///
    /// Adoption is fenced and confirmed (B1-2): validate the id, take the
    /// per-media lock shared with expiry cleanup, take the outer storage read
    /// guard, and verify the epoch captured before the download still holds.
    /// The kernel confirms the media object is still alive under that same
    /// outer guard (its synchronous confirm takes the read side recursively
    /// and releases everything before returning). Any failure abandons the
    /// adoption: the received directory is never created, nothing is landed,
    /// and the staging file plus any target file are removed.
    fn adopt_downloaded<F>(
        mut response: MediaDownloadResponse,
        dir: PathBuf,
        gate: &Arc<StorageGate>,
        expected_epoch: u64,
        confirm_alive: F,
    ) -> Result<MediaDownloadResponse, CommandError>
    where
        F: FnOnce(&str, u64) -> Result<(), CommandError>,
    {
        let MediaPayload::Handle { handle } = &response.payload else {
            return Ok(response);
        };
        let source = PathBuf::from(handle);
        let Some(_safe_id) = crate::media::received::safe_media_id(&response.media_id) else {
            let _ = std::fs::remove_file(&source);
            return Err(error::internal());
        };
        // Compute the target up front so every error path (including a closed
        // gate or stale epoch) removes any existing target as well as staging.
        let target = dir.join(received_file_name(
            &response.media_id,
            &response.meta.mime,
        ));
        let received_lock = crate::media::received::received_lock(&response.media_id);
        let _received_guard = received_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let guard = match gate.read() {
            Ok(guard) => guard,
            Err(_) => {
                let _ = std::fs::remove_file(&source);
                let _ = std::fs::remove_file(&target);
                return Err(error::internal());
            }
        };
        if guard.check_epoch(expected_epoch).is_err() {
            drop(guard);
            let _ = std::fs::remove_file(&source);
            let _ = std::fs::remove_file(&target);
            return Err(error::internal());
        }
        if let Err(error) = confirm_alive(&response.media_id, expected_epoch) {
            drop(guard);
            let _ = std::fs::remove_file(&source);
            let _ = std::fs::remove_file(&target);
            return Err(error);
        }
        let materialized = (|| -> Result<(), CommandError> {
            std::fs::create_dir_all(&dir).map_err(|_| error::internal())?;
            // A `cache_clear` racing this adoption must not delete the target
            // between its materialization and the viewer's read (design
            // §5.3④): the RAII guard marks before the rename and unmarks on
            // every exit path, including an early `?`.
            let _active = crate::media::ReceivedActiveGuard::new(&target);
            // Overwrite the previous view of this object (rename replaces it).
            if std::fs::rename(&source, &target).is_err() {
                std::fs::copy(&source, &target).map_err(|_| error::internal())?;
                let _ = std::fs::remove_file(&source);
            }
            set_private_file(&target);
            Ok(())
        })();
        if materialized.is_err() {
            drop(guard);
            let _ = std::fs::remove_file(&source);
            let _ = std::fs::remove_file(&target);
            return Err(error::internal());
        }
        drop(guard);
        drop(_received_guard);
        response.payload = MediaPayload::Handle {
            handle: target.to_string_lossy().into_owned(),
        };
        Ok(response)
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

    /// Same reasoning as `message_send`: no `guard_unlocked` here, because
    /// its cleanup would discard the outbox item the queue keeps as `waiting`.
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

    /// This device's own profile. Synchronous DB read on the blocking pool.
    pub async fn profile_get(&self) -> Result<ProfileGetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.profile_get())
            .await
            .map_err(|_| error::internal())?
    }

    /// Applies a partial profile update and echoes the stored profile.
    pub async fn profile_set(
        &self,
        request: ProfileSetRequest,
    ) -> Result<ProfileSetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.profile_set(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// A peer's stored nickname/avatar plus the local note, by canonical
    /// address.
    pub async fn peer_profile_get(
        &self,
        request: PeerProfileGetRequest,
    ) -> Result<PeerProfileGetResponse, CommandError> {
        let service = self.inner.messaging()?;
        tauri::async_runtime::spawn_blocking(move || service.peer_profile_get(request))
            .await
            .map_err(|_| error::internal())?
    }

    /// Sets or clears the local note for a peer; never leaves the device.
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

    /// Opens an https/http/mailto link in the system handler; any other scheme
    /// fails closed with INVALID_INPUT and never reaches Android.
    pub fn open_external(&self, url: String) -> Result<(), CommandError> {
        if !external_url_allowed(&url) {
            return Err(error::invalid_input());
        }
        if self
            .platform()
            .open_external(&url)
            .map_err(|_| error::internal())?
        {
            Ok(())
        } else {
            Err(error::internal())
        }
    }

    /// `terms_status {}` — the installation's acceptance record. With a vault
    /// on disk and no record, the kernel grandfathers the current version.
    pub fn terms_status(&self) -> Result<TermsStatus, CommandError> {
        let store = self.inner.terms_store()?;
        let vault_present = self
            .inner
            .keystore_path()
            .map(|path| path.exists())
            .unwrap_or(false);
        Ok(store.status(vault_present, SystemClock::new().now_ms()))
    }

    /// `terms_accept { version, digest? }` — a version other than the bundled
    /// one is INVALID_INPUT; the kernel's write errors pass through.
    pub fn terms_accept(&self, request: TermsAcceptRequest) -> Result<TermsStatus, CommandError> {
        let store = self.inner.terms_store()?;
        store.accept(request, SystemClock::new().now_ms())
    }

    pub async fn unlock(&self, password: String) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        let outcome = tauri::async_runtime::spawn_blocking(move || inner.unlock(&password))
            .await
            .map_err(|_| error::internal())?;
        match &outcome {
            // The inner blocking task already built the service, opened the
            // gate and started the supervisor on success (v7.1).
            Ok(status) if matches!(status.state, VaultState::Unlocked) => {}
            // A failed attempt, a duress wipe or an already-locked vault must
            // leave no supervisor running.
            _ => self.inner.stop_messaging_ws(),
        }
        outcome
    }

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        self.inner.begin_preview()
    }

    /// Idempotent: clears the stored preview entropy and drops FLAG_SECURE.
    pub fn cancel_preview(&self) {
        self.inner.clear_preview();
    }

    /// Idempotent: marks an export screen as showing a secret; FLAG_SECURE
    /// stays on until [`Self::secret_preview_end`].
    pub fn secret_preview_begin(&self) {
        self.inner.engage_export_preview();
    }

    /// Idempotent: ends only the export reason; other reasons still hold.
    pub fn secret_preview_end(&self) {
        self.inner.release_export_preview();
    }

    /// Read-only phrase check for the import page; never touches the vault.
    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        self.inner.validate_mnemonic(&request)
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

    pub async fn lock(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.lock_with_reason(reason))
            .await
            .map_err(|_| error::internal())?
    }

    /// Blocking lock used from threads that are already off the async runtime.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn lock_now(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        self.inner.lock_with_reason(reason)
    }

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

    /// Disabling duress leaves the biometric wrap untouched, so unlike enabling
    /// it takes no bio permit.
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
        // that happened while the system prompt was up.
        let blob = inner
            .platform
            .wrap_with_mode(ticket.mwk(), was_enabled)
            .await
            .map_err(error::biometric_error)?;

        let finish_inner = inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = blob.into_bytes();
            finish_inner.enable_biometric_finish(ticket, BIO_BLOB_REF, &bytes)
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
        let result =
            tauri::async_runtime::spawn_blocking(move || unlock_inner.unlock_biometric(mwk))
                .await
                .map_err(|_| error::internal())?;
        if let Err(error) = &result {
            if error.code == ErrorCode::BiometricKeyInvalidated {
                inner.emit_bio_invalidated();
            }
        }
        match &result {
            // A successful unlock already built the service, opened the
            // network gate and started the supervisor inside its blocking task
            // (design v7.1); anything else keeps the previous generation shut.
            Ok(status) if matches!(status.state, VaultState::Unlocked) => {}
            _ => inner.stop_messaging_ws(),
        }
        result
    }

    pub fn push_state(&self) -> PushState {
        self.inner.push_state()
    }

    pub async fn set_push_enabled(&self, enabled: bool) -> Result<PushState, CommandError> {
        // Push settings are reachable only in an unlocked session; the vault
        // check fails closed (uninitialized or locked) without touching the
        // platform intent or building the messaging service. Enabling also
        // requires the open network gate: while gated it fails immediately as
        // NETWORK without prompting, persisting intent or sending HTTP.
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if !inner.vault_unlocked() {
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

        // Re-check right before entering the platform call: an explicit close
        // that completed since the first read must not start a new prompt.
        if self.inner.push_close_gen.load(Ordering::SeqCst) != close_gen {
            return Ok(self.push_state());
        }
        // A permission request may open a system dialog. Land it outside the
        // serialization lock so an explicit disable can persist Disabled and
        // cancel the prompt while it is still open.
        match PushRegistrar::set_enabled(&*self.inner.platform, true).await {
            Ok(()) => {
                let _push_guard = self.inner.push_lock.lock().await;
                if self.inner.push_close_gen.load(Ordering::SeqCst) != close_gen {
                    // Explicit close may have completed before the platform
                    // controller captured its generation, letting the late
                    // prompt grant write Enabled back. Force the platform to
                    // Disabled again under the lock; the kernel disable and
                    // unregister already ran, so this direct platform call
                    // sends no HTTP and does not touch the kernel.
                    let _ = PushRegistrar::set_enabled(&*self.inner.platform, false).await;
                    return Ok(self.push_state());
                }
                service.push_set_enabled(true).await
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
                Err(crate::error::push_error(error))
            }
        }
    }

    /// Internal shell callback for an OS push token refresh (APNs/FCM). The
    /// token never crosses this API: core reads it from the platform registrar
    /// only after the vault, login, intent and network-gate checks hold.
    #[allow(dead_code)]
    pub(crate) async fn on_push_token_refreshed(&self) {
        let inner = self.inner.clone();
        let unlocked = tauri::async_runtime::spawn_blocking(move || inner.vault_unlocked())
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

    /// Native internal callback for an FCM token refresh (no token argument).
    /// Runs off the caller's thread and only syncs under kernel conditions.
    #[allow(dead_code)]
    pub(crate) fn on_native_push_token_refreshed(&self) {
        let state = self.clone();
        tauri::async_runtime::spawn(async move {
            state.on_push_token_refreshed().await;
        });
    }

    /// Native callback for a notification click. Emits `push-wake` with `{}`
    /// immediately once the UI is ready; before first `core_init` it buffers
    /// one pending wake that `init` flushes after the listeners exist.
    #[allow(dead_code)]
    pub(crate) fn on_native_push_wake(&self) {
        self.inner.on_push_wake();
    }
}

/// Applies a late OS grant to a timed-out Disabled->Enabled request. Failures
/// are logged by code only; the platform keeps the marker for a later retry.
fn settle_late_push_enable_on(platform: &AndroidPlatform) {
    if let Err(error) = platform.settle_late_push_enable() {
        log_warn(&format!(
            "late push permission grant could not be applied ({:?})",
            error.code()
        ));
    }
}

impl CoreInner {
    /// Assembles the core from its injected ports. Production callers build
    /// this through [`CoreState::new`]; tests supply a steppable clock and a
    /// recording sink.
    fn new(
        platform: Arc<AndroidPlatform>,
        clock: Arc<dyn Clock>,
        events: Arc<dyn EventSink>,
        gate: Arc<StorageGate>,
    ) -> Self {
        let data_dir = platform.app_data_dir();
        Self {
            platform,
            gate,
            data_dir,
            clock,
            events,
            #[cfg(debug_assertions)]
            debug_offset_ms: AtomicI64::new(0),
            session: OnceLock::new(),
            settings: Mutex::new(None),
            terms: Mutex::new(None),
            cleanup_failures: AtomicU32::new(0),
            messaging: Mutex::new(None),
            ws: Arc::new(Mutex::new(None)),
            messaging_events: Arc::new(TauriMessagingSink {
                app: OnceLock::new(),
                core: OnceLock::new(),
                #[cfg(test)]
                recorded: Mutex::new(Vec::new()),
            }),
            login_boundary_gen: AtomicU64::new(1),
            preview_active: AtomicBool::new(false),
            preview_ops: Mutex::new(()),
            secure_ops: Mutex::new(()),
            lock_ops: Mutex::new(()),
            push_lock: Arc::new(AsyncMutex::new(())),
            push_close_gen: AtomicU64::new(0),
            ui_ready: AtomicBool::new(false),
            pending_push_wake: AtomicBool::new(false),
            bio_ops: Arc::new(BioOpsGate::new()),
            secure: AtomicBool::new(false),
            preview_reasons: AtomicU8::new(0),
            locked_secure: AtomicBool::new(false),
            onboarding_secure: AtomicBool::new(false),
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            app_lifecycle: Mutex::new(AppLifecycleState::default()),
            hard_lock_ms: AtomicU64::new(DEFAULT_HARD_LOCK_MS),
            erase_failed: AtomicBool::new(false),
            erase_ops: Mutex::new(()),
            record_epoch: Mutex::new(None),
            app: OnceLock::new(),
            #[cfg(test)]
            soft_lock_gate_override: AtomicBool::new(false),
            #[cfg(test)]
            test_http: Mutex::new(None),
            #[cfg(test)]
            test_tokens: Mutex::new(None),
            #[cfg(test)]
            test_ws: Mutex::new(None),
            #[cfg(test)]
            test_after_open_ready: Mutex::new(None),
            #[cfg(test)]
            open_ready_boundaries: Mutex::new(Vec::new()),
        }
    }

    fn token_store(&self) -> Arc<dyn RefreshTokenStore> {
        #[cfg(test)]
        if let Some(tokens) = lock(&self.test_tokens).clone() {
            return tokens;
        }
        refresh_token_store()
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

    /// Test-only gate override, matching the seam production will use.
    #[cfg(test)]
    fn set_soft_lock_gate_for_test(&self, enabled: bool) {
        self.soft_lock_gate_override
            .store(enabled, Ordering::SeqCst);
    }

    /// Samples the lifecycle clock, applying the debug-only offset when built
    /// with debug assertions. A failed platform sample stays `None` so callers
    /// keep failing closed.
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

    /// Adds a debug-only offset to future samples. Saturating so repeated
    /// offsets cannot wrap; it never touches the vault, preview or flags.
    #[cfg(debug_assertions)]
    fn advance_debug_clock(&self, ms: i64) {
        let _ = self
            .debug_offset_ms
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |current| {
                Some(current.saturating_add(ms))
            });
    }

    fn init(&self, locale: &str, app_version: &str) -> Result<CoreInitResponse, CommandError> {
        // Argument errors must win over a missing data directory: callers
        // relied on INVALID_INPUT before the session owned init.
        validate_init(locale, app_version)?;
        // Arms the hard-lock threshold from the persisted settings. A missing
        // or unreadable settings file falls back to the 60-minute default and
        // must not fail init: the contract still locks, just at the default.
        let _ = self.settings_store();
        // A https build whose platform TLS verifier failed to initialize must
        // not reach any request path; the debug loopback (http) stays usable.
        #[cfg(target_os = "android")]
        if let Ok(base_url) = self.messaging_base_url() {
            if is_https_url(&base_url) && !crate::platform::android::tls::tls_ready() {
                log_warn("TLS verifier unavailable; refusing HTTPS startup");
                return Err(error::internal());
            }
        }
        let response = self.session()?.core_init(locale, app_version)?;
        let (locked_secure, onboarding_secure) = secure_reasons(response.vault.state);
        self.set_locked_secure(locked_secure);
        // The onboarding flow (including the import page's plaintext phrase)
        // is reachable only while the vault is uninitialized; keep the flag on
        // for that whole window so recents never captures it.
        self.set_onboarding_secure(onboarding_secure);
        // Re-assert a held soft lock after a WebView reload. Read and emit
        // under `lock_ops` so a concurrent hard lock's reset cannot be undone.
        if self.soft_lock_gate() {
            let _ops = lock(&self.lock_ops);
            if self.soft_locked.load(Ordering::SeqCst) {
                self.emit_soft_locked();
            }
        }
        // Replay the authoritative state after init regardless of dedupe:
        // the page-load replay may have run before the WebView registered its
        // listeners, and init must recover the correct state for the page.
        self.refresh_app_state(true);
        // Listeners are registered before core_init; release any cold-start
        // notification-click wake now (one pending wake, never replayed).
        self.ui_ready.store(true, Ordering::SeqCst);
        self.flush_pending_push_wake();
        Ok(response)
    }

    fn on_push_wake(&self) {
        if self.ui_ready.load(Ordering::SeqCst) {
            self.events.emit_push_wake();
            return;
        }
        self.pending_push_wake.store(true, Ordering::SeqCst);
        // Close the race with init setting `ui_ready` after our check.
        if self.ui_ready.load(Ordering::SeqCst) {
            self.flush_pending_push_wake();
        }
    }

    fn flush_pending_push_wake(&self) {
        if self.pending_push_wake.swap(false, Ordering::SeqCst) {
            self.events.emit_push_wake();
        }
    }

    fn session(&self) -> Result<&VaultSession, CommandError> {
        if let Some(session) = self.session.get() {
            return Ok(session.as_ref());
        }
        let path = self.keystore_path()?;
        let env: Arc<dyn SessionEnv> = Arc::new(AndroidSessionEnv {
            platform: self.platform.clone(),
        });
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

    /// Opens the settings file on first use. Missing, unreadable or corrupt
    /// files fall back to the mobile defaults inside `SettingsStore::open`;
    /// this never touches the vault or the database. Any open — including a
    /// lazy one before `init` — re-arms the hard-lock threshold.
    fn settings_store(&self) -> Result<Arc<SettingsStore>, CommandError> {
        self.ensure_erase_settled()?;
        self.settings_store_unchecked()
    }

    /// Account-delete remediation runs with `erase_failed` set (it is the one
    /// path meant to repair an incomplete erase); the storage fence still
    /// refuses a build while the erase latch is held.
    fn settings_store_for_remediation(&self) -> Result<Arc<SettingsStore>, CommandError> {
        self.settings_store_unchecked()
    }

    fn settings_store_unchecked(&self) -> Result<Arc<SettingsStore>, CommandError> {
        let mut guard = lock(&self.settings);
        if let Some(store) = guard.as_ref() {
            return Ok(Arc::clone(store));
        }
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let store = SettingsStore::open(
            dir.join(SETTINGS_FILE),
            keel_contracts::settings::DEFAULT_AUTO_LOCK_MINUTES,
        )
        .map_err(|_| error::internal())?;
        self.sync_hard_lock_ms(store.settings_get().auto_lock_minutes);
        let store = Arc::new(store);
        *guard = Some(Arc::clone(&store));
        Ok(store)
    }

    /// The shell's hard-lock threshold as the resume path reads it, from the
    /// persisted minutes. A tier outside the contract whitelist (the store
    /// normalizes on open and validates on update, so this is defensive)
    /// falls back to the 60-minute default.
    fn sync_hard_lock_ms(&self, minutes: u32) {
        let ms = if keel_contracts::settings::is_valid_auto_lock_minutes(minutes) {
            u64::from(minutes) * 60_000
        } else {
            DEFAULT_HARD_LOCK_MS
        };
        self.hard_lock_ms.store(ms, Ordering::SeqCst);
    }

    /// Opens `terms.json` on first use. A missing or corrupt file is the
    /// kernel's "not accepted"; the store is kept for the whole process so
    /// concurrent accepts serialize on its internal mutex.
    fn terms_store(&self) -> Result<Arc<TermsStore>, CommandError> {
        let mut guard = lock(&self.terms);
        if let Some(store) = guard.as_ref() {
            return Ok(Arc::clone(store));
        }
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let store =
            Arc::new(TermsStore::open(dir.join(TERMS_FILE)).map_err(|_| error::internal())?);
        *guard = Some(Arc::clone(&store));
        Ok(store)
    }

    /// Directory, fence and epoch for shell received-copy cleanup triggered
    /// by a kernel `messages-expired` event. Uses only the already captured
    /// data directory (no JNI lookup from the messaging loop) and captures
    /// the epoch through the storage read side.
    fn received_cleanup_context(&self) -> Option<(PathBuf, Arc<StorageGate>, u64)> {
        let dir = self
            .data_dir
            .as_ref()
            .ok()?
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_RECEIVED_DIR);
        let gate = Arc::clone(&self.gate);
        let epoch = crate::media::capture_storage_epoch(&gate).ok()?;
        Some((dir, gate, epoch))
    }

    /// `getFilesDir()` on Android; host builds derive the framework's
    /// `<data>/files` layout so tests stay self-contained.
    fn files_dir(&self) -> Result<PathBuf, CommandError> {
        #[cfg(target_os = "android")]
        {
            crate::platform::android::bridge::files_dir().map_err(|_| error::internal())
        }
        #[cfg(not(target_os = "android"))]
        {
            self.data_dir
                .as_ref()
                .map(|dir| dir.join(FILES_DIR))
                .map_err(|_| error::internal())
        }
    }

    /// Shell-owned cache roots, all under the app-private data/files roots.
    fn shell_cache_dirs(&self) -> Result<crate::cache::ShellCacheDirs, CommandError> {
        let data = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let shell = data.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR);
        let files = self.files_dir()?;
        Ok(crate::cache::ShellCacheDirs {
            received: shell.join(MEDIA_RECEIVED_DIR),
            drafts: shell.join(MEDIA_DRAFTS_DIR),
            shell_root: shell,
            camera_staging: files.join(CAMERA_STAGING_DIR),
            legacy: files.join(LEGACY_FILES_MEDIA_DIR),
            files_root: files,
        })
    }

    /// Applies a settings patch and, when the cleanup interval changed,
    /// re-arms the periodic job and runs the due check once (design §6.3).
    fn settings_update(&self, request: SettingsUpdateRequest) -> Result<Settings, CommandError> {
        let interval_changed = request.patch.cache_cleanup_interval.is_some();
        let store = self.settings_store()?;
        let settings = store.settings_update(request)?;
        // A new tier applies to the very next resume decision.
        self.sync_hard_lock_ms(settings.auto_lock_minutes);
        if interval_changed {
            self.schedule_periodic_cleanup();
            self.cleanup_if_due();
        }
        Ok(settings)
    }

    /// Startup draft sweep, synchronous before the command channel opens.
    /// Drafts from a killed process can never be sent, so they are removed on
    /// the storage write side (design §5.4/§5.5). The same single lease covers
    /// the shell sweep (`received-*` legacy files at the shell root plus the
    /// orphan temp trees, implemented in `cache::startup_shell_sweep`); the
    /// kernel view cache and received copies stay with the async startup
    /// maintenance. A busy or latched fence skips the sweep — the next launch
    /// retries, and an erase owns the same residue meanwhile.
    /// This segment serializes with every cleanup path through the shared
    /// `maintenance_lease`, so it takes no `cleanup_ops`; add that lock only if
    /// a future cleanup path ever holds `cleanup_ops` alone.
    fn cleanup_drafts_on_startup(&self) {
        let Ok(lease) = self.gate.maintenance_lease() else {
            log_warn("startup draft sweep skipped: storage fence unavailable");
            return;
        };
        if crate::media::cleanup_temp().is_err() {
            log_warn("startup draft sweep incomplete");
        }
        if let Ok(dirs) = self.shell_cache_dirs() {
            let outcome = crate::cache::startup_shell_sweep(&dirs);
            if !outcome.ok {
                log_warn("startup shell sweep incomplete");
            }
        }
        drop(lease);
    }

    /// The one asynchronous startup pass (design §6.1): kernel view cache and
    /// shell received copies, without a vault or database. Orphan temp and
    /// drafts belong to the synchronous fenced sweep above. Best-effort;
    /// failures only warn. The storage write side comes first, then
    /// `cleanup_ops` (fixed order).
    fn startup_maintenance(&self) {
        let Ok(lease) = self.gate.maintenance_lease() else {
            log_warn("cache startup maintenance skipped: storage fence unavailable");
            return;
        };
        let _guard = crate::cache::lock_cleanup();
        let (Ok(db_path), Ok(dirs)) = (self.messaging_db_path(), self.shell_cache_dirs()) else {
            return;
        };
        let outcome = crate::cache::startup_maintenance(&lease, &db_path, &dirs);
        if !outcome.ok {
            log_warn("cache startup maintenance incomplete");
        }
        drop(_guard);
        drop(lease);
    }

    /// Exit cleanup under a bounded fence acquisition: never block process
    /// exit. `Ok(None)` (fence busy) and a latched gate both skip the pass;
    /// the next launch's startup sweep removes the same whitelisted residue.
    fn exit_cleanup(&self) {
        match self
            .gate
            .maintenance_lease_timeout(Duration::from_millis(EXIT_CLEANUP_LEASE_MS))
        {
            Ok(Some(lease)) => {
                // Kernel view cache through the locked entry: the lease is the
                // proof of the write side, so nothing is re-acquired.
                if let Ok(db_path) = self.messaging_db_path() {
                    let _ = keel_session::cache_view_clear_locked(&lease, &db_path);
                }
                if crate::media::cleanup_all().is_err() {
                    log_warn("exit cleanup: shell media could not be cleared");
                }
                drop(lease);
            }
            Ok(None) => log_warn("exit cleanup skipped: storage fence busy"),
            Err(_) => log_warn("exit cleanup skipped: storage fence unavailable"),
        }
    }

    /// `media_cleanup_temp` for the IPC command: the storage write side first,
    /// then `cleanup_ops` (fixed order; the reverse would let a lease holder
    /// contend for a lock this thread already queued on).
    fn media_cleanup_temp(&self) -> Result<u32, CommandError> {
        let lease = self.gate.maintenance_lease().map_err(|_| error::internal())?;
        let _guard = crate::cache::lock_cleanup();
        let result = crate::media::cleanup_temp();
        drop(_guard);
        drop(lease);
        result
    }

    /// Drafts directory for the shell's two-phase media writes (P1b-1b).
    fn media_drafts(&self) -> Result<PathBuf, CommandError> {
        let drafts = self.shell_cache_dirs()?.drafts;
        std::fs::create_dir_all(&drafts).map_err(|_| error::internal())?;
        Ok(drafts)
    }

    fn media_pick_image(
        &self,
        source: &str,
    ) -> Result<Option<crate::media::PickedImage>, CommandError> {
        let drafts = self.media_drafts()?;
        crate::media::pick_image(&self.gate, &drafts, source)
    }

    fn media_pick_images(
        &self,
        source: &str,
    ) -> Result<crate::media::PickedImages, CommandError> {
        let drafts = self.media_drafts()?;
        crate::media::pick_images(&self.gate, &drafts, source)
    }

    fn media_image_to_jpeg(&self, path: &str) -> Result<crate::media::ImageFile, CommandError> {
        let drafts = self.media_drafts()?;
        crate::media::image_to_jpeg(&self.gate, &drafts, path)
    }

    /// The bridge is the recorder's source of truth: `Ok(None)` means a cancel
    /// landed before the take began, and `Err` (BUSY) leaves the running take
    /// untouched. The state kept here is only the epoch and staged path the
    /// stop path snapshots; it may lag behind a cleanup that stopped the
    /// recorder, and the next successful start overwrites it.
    fn media_record_start(&self) -> Result<(), CommandError> {
        let drafts = self.media_drafts()?;
        let Some((epoch, staged)) = crate::media::record_start(&self.gate, &drafts)? else {
            // A cancel landed while the permission prompt was up; the take was
            // dropped and its staging file removed.
            return Ok(());
        };
        let previous = self
            .record_epoch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .replace((epoch, staged));
        if let Some((_, stale)) = previous {
            let _ = std::fs::remove_file(stale);
        }
        Ok(())
    }

    /// Stop is the commit point; the state leaves first so a repeated stop
    /// cannot reuse a staged path, and a failed commit removes the take.
    fn media_record_stop(&self) -> Result<crate::media::Recording, CommandError> {
        let Some((epoch, staged)) = self
            .record_epoch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        else {
            return Err(error::invalid_input());
        };
        let drafts = match self.media_drafts() {
            Ok(drafts) => drafts,
            Err(failure) => {
                let _ = std::fs::remove_file(&staged);
                return Err(failure);
            }
        };
        let result = crate::media::record_stop(&self.gate, &drafts, epoch, &staged);
        if result.is_err() {
            let _ = std::fs::remove_file(&staged);
        }
        result
    }

    fn media_record_cancel(&self) -> Result<(), CommandError> {
        let previous = self
            .record_epoch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let result = crate::media::record_cancel();
        if let Some((_, staged)) = previous {
            let _ = std::fs::remove_file(staged);
        }
        result
    }

    /// Re-arms the periodic job with the persisted interval. Android only;
    /// other targets have no OS scheduler (design §9).
    fn schedule_periodic_cleanup(&self) {
        let Ok(store) = self.settings_store() else {
            return;
        };
        let interval = store.settings_get().cache_cleanup_interval;
        #[cfg(target_os = "android")]
        if crate::platform::android::bridge::schedule_cache_cleanup(interval_wire(interval))
            .is_err()
        {
            log_warn("cache cleanup scheduling unavailable");
        }
        #[cfg(test)]
        schedule_probe::record(interval_wire(interval));
        #[cfg(not(target_os = "android"))]
        let _ = interval;
    }

    /// Foreground/resume check (design §6.1/§6.2): when the stored interval
    /// is due, clear the kernel view cache and shell received copies, then
    /// record the run. A partial failure stays due for later, capped per
    /// process so a broken directory cannot loop.
    fn cleanup_if_due(&self) {
        // Fixed order: storage write side, then `cleanup_ops` (design §5.4).
        let Ok(lease) = self.gate.maintenance_lease() else {
            log_warn("cache cleanup skipped: storage fence unavailable");
            return;
        };
        let _guard = crate::cache::lock_cleanup();
        if self.cleanup_failures.load(Ordering::Relaxed) >= MAX_CLEANUP_RETRIES {
            return;
        }
        let Ok(store) = self.settings_store() else {
            return;
        };
        let now = SystemClock::new().now_ms();
        if !store.cleanup_due(now) {
            return;
        }
        let (Ok(db_path), Ok(dirs)) = (self.messaging_db_path(), self.shell_cache_dirs()) else {
            return;
        };
        let response = crate::cache::clear(&lease, &db_path, &dirs, &CacheClearRequest::default());
        if response.results.iter().all(|result| result.ok) {
            self.cleanup_failures.store(0, Ordering::Relaxed);
            let _ = store.record_cleanup_run(now, CleanupResult::Succeeded);
        } else {
            self.cleanup_failures.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn keystore_path(&self) -> Result<PathBuf, CommandError> {
        self.data_dir
            .as_ref()
            .map(|dir| dir.join(KEYSTORE_FILE))
            .map_err(|_| error::internal())
    }

    /// An account erase that left residue behind must not be followed by a
    /// new vault or any messaging work in the same process: the leftovers
    /// would attach to it. Only a complete erase lifts the block.
    fn ensure_erase_settled(&self) -> Result<(), CommandError> {
        if self.erase_failed.load(Ordering::SeqCst) {
            return Err(error::internal());
        }
        Ok(())
    }

    /// Returns the messaging service, rebuilding it after a lock closed its
    /// database. While the vault stays locked a cached instance is reused:
    /// every command fails closed on the vault check without reopening the DB.
    fn messaging(&self) -> Result<Arc<MessagingService>, CommandError> {
        self.ensure_erase_settled()?;
        self.messaging_with_origin(ReadyOrigin::Unlock)
    }

    /// The account-delete preflight needs a service while an interrupted erase
    /// is being repaired. The fenced entrance still refuses while the erase
    /// latch is set (`EraseLatched` fails closed); local-only deletion never
    /// needs a service.
    fn messaging_for_remediation(&self) -> Result<Arc<MessagingService>, CommandError> {
        self.messaging_with_origin_internal(ReadyOrigin::Unlock, true)
    }

    /// The only service creation point (design v7.1): every path builds through
    /// the kernel's fenced `open_ready`, which checks the latch and the vault
    /// under the storage write side and releases its lease before returning.
    /// Nothing here opens the network gate or starts the supervisor — the
    /// caller does that with the `Unlock` origin, after the build returned.
    ///
    /// First-build note (review F): several async commands call this on their
    /// own worker. `open_ready` takes the storage write side, so a first build
    /// can briefly wait on a writer; that is accepted rather than routing every
    /// caller through a blocking pool, and the wait is bounded by the writer's
    /// own deletion/adoption segment.
    fn messaging_with_origin(
        &self,
        origin: ReadyOrigin,
    ) -> Result<Arc<MessagingService>, CommandError> {
        self.messaging_with_origin_internal(origin, false)
    }

    fn messaging_with_origin_internal(
        &self,
        origin: ReadyOrigin,
        remediation: bool,
    ) -> Result<Arc<MessagingService>, CommandError> {
        let unlocked = self.is_unlocked();
        let mut slot = lock(&self.messaging);
        // Cache-hit defense (NL-2): a pending login boundary must never be
        // hidden by a cached service, even while its database is still open or
        // the vault is locked. Stop the old supervisor, retire the slot and
        // close its database before rebuilding under NewLogin.
        if self.login_boundary_gen.load(Ordering::SeqCst) != 0 {
            self.stop_messaging_ws();
            if let Some(old) = slot.take() {
                old.db().close();
                drop(old);
            }
        } else if let Some(service) = slot.as_ref() {
            if service.db().is_open() || !unlocked {
                return Ok(Arc::clone(service));
            }
        }
        let session = self.session_arc()?;
        let db_path = self.messaging_db_path()?;
        let base_url = self.messaging_base_url()?;
        // The platform verifier is only needed for https; the debug loopback
        // (plain http) must keep working even if its JVM setup failed.
        #[cfg(target_os = "android")]
        if is_https_url(&base_url) && !crate::platform::android::tls::tls_ready() {
            log_warn("TLS verifier unavailable; HTTPS messaging stays closed");
            *slot = None;
            return Err(error::internal());
        }
        // The kernel's lock hook keeps the refresh token on a lock and clears
        // it only on a duress wipe, so a rebuilt service reads the same
        // Keystore entry and reconnects without a fresh login; nothing to
        // carry over in memory.
        #[cfg(test)]
        let injected_http = lock(&self.test_http).clone();
        #[cfg(not(test))]
        let injected_http: Option<Arc<dyn HttpTransport>> = None;
        let http: Arc<dyn HttpTransport> = match injected_http {
            Some(http) => http,
            None => match ReqwestTransport::new() {
                Ok(http) => Arc::new(http),
                Err(_) => {
                    log_warn("messaging HTTP transport unavailable; messaging stays closed");
                    *slot = None;
                    return Err(error::internal());
                }
            },
        };
        let settings_result = if remediation {
            self.settings_store_for_remediation()
        } else {
            self.settings_store()
        };
        let settings = match settings_result {
            Ok(settings) => settings,
            Err(error) => {
                log_warn(&format!(
                    "settings store unavailable ({:?}); messaging stays closed",
                    error.code
                ));
                *slot = None;
                return Err(error);
            }
        };
        // Peek (never take) the boundary generation before open_ready. A
        // concurrent invalidation after this point is preserved: only a CAS
        // against this exact value may clear it back to Resume state.
        let boundary_gen = self.login_boundary_gen.load(Ordering::SeqCst);
        if boundary_gen != 0 {
            self.stop_messaging_ws();
            if let Some(old) = slot.take() {
                old.db().close();
                drop(old);
            }
        }
        let boundary = if boundary_gen == 0 {
            LoginBoundary::Resume
        } else {
            LoginBoundary::NewLogin
        };
        #[cfg(test)]
        lock(&self.open_ready_boundaries).push(boundary);
        let events: Arc<dyn MessagingEventSink> = Arc::clone(&self.messaging_events) as _;
        let service = match MessagingService::open_ready(
            session,
            db_path,
            base_url,
            http,
            self.token_store(),
            Arc::new(SystemClock::new()),
            Arc::clone(&self.gate),
            origin,
            boundary,
            settings,
            events,
        ) {
            Ok(service) => {
                #[cfg(test)]
                let service = match lock(&self.test_ws).clone() {
                    Some(ws) => service.with_ws_connector(ws),
                    None => service,
                };
                #[cfg(test)]
                if let Some(hook) = lock(&self.test_after_open_ready).take() {
                    hook(self);
                }
                if boundary_gen != 0 {
                    let _ = self.login_boundary_gen.compare_exchange(
                        boundary_gen,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                }
                Arc::new(service)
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
        Ok(service)
    }

    /// Retires the current service generation after a successful logout:
    /// stop the supervisor, drop and close the cached service, then advance
    /// the login boundary so the next build runs the NewLogin path.
    fn retire_messaging_generation(&self) {
        self.stop_messaging_ws();
        if let Some(old) = lock(&self.messaging).take() {
            old.db().close();
            drop(old);
        }
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
    }

    /// Starts the WS supervisor once per messaging generation. Without a
    /// persisted refresh token the supervisor would only spin on auth
    /// failures, so it stays idle until login or unlock restores one.
    fn start_messaging_ws(&self, service: Arc<MessagingService>) {
        let logged_in = matches!(service.session_status(), Ok(status) if status.logged_in);
        if !logged_in {
            return;
        }
        let mut slot = lock(&self.ws);
        if slot.is_some() {
            return;
        }
        let (shutdown, receiver) = watch::channel(false);
        let mine = shutdown.clone();
        // The task only needs the slot itself to clear its own entry after a
        // terminal close; the rest of the core stays out of its closure.
        let slot_shared = Arc::clone(&self.ws);
        let task = tauri::async_runtime::spawn(async move {
            service.run_websocket(receiver).await;
            // Terminal close codes end the loop on their own; release the
            // slot so the next Home visit can reconnect.
            let mut slot = lock(&slot_shared);
            if slot
                .as_ref()
                .is_some_and(|ws| ws.shutdown.same_channel(&mine))
            {
                *slot = None;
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
        // messaging() already logged the cause; stay closed.
        if let Ok(service) = self.messaging() {
            self.start_messaging_ws(service);
        }
    }

    fn messaging_db_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        std::fs::create_dir_all(dir).map_err(|_| {
            log_warn("messaging data directory is unavailable; messaging stays closed");
            error::internal()
        })?;
        Ok(dir.join(MESSAGES_DB_FILE))
    }

    fn account_delete_marker_path(&self) -> Result<PathBuf, CommandError> {
        let dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        Ok(dir.join(ACCOUNT_DELETE_MARKER_FILE))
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

    /// Atomically publishes the marker (tmp + rename) with owner-only mode.
    /// Android's app-private storage has no `FileProtectionComplete`
    /// equivalent; the file lives under the app's private data directory and
    /// is mode 0600 like the keystore beside it.
    fn write_account_delete_marker(
        &self,
        marker: &AccountDeleteMarker,
    ) -> Result<(), CommandError> {
        use std::io::Write;

        let path = self.account_delete_marker_path()?;
        let dir = path.parent().ok_or_else(error::internal)?;
        std::fs::create_dir_all(dir).map_err(|_| error::internal())?;
        let tmp = dir.join(format!(".account-delete-{}.tmp", std::process::id()));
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
                log_warn("account delete: accepted marker removal failed; new vaults stay blocked");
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
            return Ok(AccountDeleteOutcome::Local(AccountDeleteResponse::default()));
        }
        // The server path needs the signing key; surface VAULT_LOCKED before
        // any marker exists.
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
    /// The kernel destroys the keystore and the biometric blob; this function
    /// then drops every cached service and removes the remaining whitelisted
    /// data. A keystore failure latches the session closed; other failures are
    /// logged and retried by the startup residual cleanup. The WebView clear
    /// is best effort and never blocks the erase.
    fn erase_local_data(&self) -> Result<(), CommandError> {
        let _guard = lock(&self.erase_ops);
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
        let kernel = session.erase_vault_credentials();
        if kernel.is_err() {
            log_warn("account erase: keystore wipe failed; unlock stays closed");
        }
        *lock(&self.messaging) = None;
        // The erased account must never reuse a cached generation: the next
        // build is a NewLogin boundary that also retires any stale slot.
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        // Reset the threshold before dropping the settings cache. A resume
        // decision landing between the two statements judges against the new
        // default while the cache still reads the old tier — a brief "locks
        // more than configured" state. That direction is the only allowed
        // one: a window that keeps the stale-high tier and therefore locks
        // less would violate the hard-lock guarantee, so the atomic value is
        // reset first and the cache second, and this order must not be
        // flipped back. (The vault is already erased here, so any such
        // decision is a no-op either way.)
        self.sync_hard_lock_ms(keel_contracts::settings::DEFAULT_AUTO_LOCK_MINUTES);
        *lock(&self.settings) = None;
        self.cleanup_failures.store(0, Ordering::SeqCst);
        self.soft_locked.store(false, Ordering::SeqCst);
        *lock(&self.background_at_ms) = None;
        // The erase drops every guarded secret with the vault: the preview
        // flag, its entropy and every secure-screen reason go together.
        self.clear_all_previews();

        let mut complete = kernel.is_ok();
        let Ok(dir) = self.data_dir.as_ref() else {
            self.erase_failed.store(true, Ordering::SeqCst);
            return Err(error::internal());
        };
        // Credential erasure completes outside the fence: the refresh-token
        // store and the biometric keystore are platform stores, not directory
        // operations, and a keystore write inside the lease is forbidden by the
        // lock order (design §5.1).
        if self.token_store().clear().is_err() {
            log_warn("account erase: refresh token could not be cleared");
            complete = false;
        }
        if self.platform.reset_push_intent().is_err() {
            log_warn("account erase: push intent could not be cleared");
            complete = false;
        }
        // Host builds have no biometric Keystore port (a NotConfigured stub),
        // so only a device failure counts here.
        #[cfg(target_os = "android")]
        if self.platform.delete_biometric_key().is_err() {
            log_warn("account erase: biometric key could not be cleared");
            complete = false;
        }
        let db = dir.join(MESSAGES_DB_FILE);
        // Deletion segment, v7.1 order: the Wiped lock hook above already took
        // its own lease, bumped the epoch and closed the database. Now take the
        // write side, then latch — after the hook returned and before the first
        // deletion — so no new read, lease or service build can start while the
        // residue is being removed.
        let lease = match self.gate.maintenance_lease() {
            Ok(lease) => lease,
            Err(_) => {
                log_warn("account erase: storage fence unavailable; staying fail-closed");
                self.erase_failed.store(true, Ordering::SeqCst);
                return Err(error::internal());
            }
        };
        lease.set_erase_latched();
        if crate::media::cleanup_all().is_err() {
            log_warn("account erase: shell media could not be cleared");
            complete = false;
        }
        if !remove_media_objects_dir(dir) {
            log_warn("account erase: media ciphertext store could not be cleared");
            complete = false;
        }
        // The kernel and Kotlin media cleanups cover media-tmp; camera staging
        // (filesDir) and the legacy files-tree media root hold user JPEGs too
        // and must not survive the erase in this process.
        if let Ok(dirs) = self.shell_cache_dirs() {
            for path in [&dirs.camera_staging, &dirs.legacy] {
                if let Err(error) = std::fs::remove_dir_all(path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        log_warn(&format!(
                            "account erase: {} could not be removed",
                            path.display()
                        ));
                        complete = false;
                    }
                }
            }
        } else {
            log_warn("account erase: shell media roots are unavailable");
            complete = false;
        }
        for path in [
            db.clone(),
            with_suffix(&db, "-wal"),
            with_suffix(&db, "-shm"),
            with_suffix(&db, "-journal"),
            dir.join(SETTINGS_FILE),
        ] {
            if !remove_file_best_effort(&path) {
                complete = false;
            }
        }
        let (removed_temps, temps_ok) = remove_temp_files(dir, ".settings-");
        if !temps_ok {
            log_warn("account erase: a stale settings temp file could not be removed");
            complete = false;
        } else if removed_temps > 0 {
            log_warn("account erase: stale settings temp files removed");
        }
        let (removed_marker_temps, marker_temps_ok) = remove_temp_files(dir, ".account-delete-");
        if !marker_temps_ok {
            log_warn("account erase: a stale account-delete temp file could not be removed");
            complete = false;
        } else if removed_marker_temps > 0 {
            log_warn("account erase: stale account-delete temp files removed");
        }
        if complete {
            // Clear the latch before releasing the write side: the process may
            // build storage again only after a fully complete erase.
            lease.clear_erase_latched();
        }
        drop(lease);
        self.clear_webview_data();
        // A failure anywhere above keeps this process fail-closed (and the
        // latch set): a new vault must not be minted on top of the residue.
        // A restart's startup sweep retries the deletions.
        self.erase_failed.store(!complete, Ordering::SeqCst);
        self.refresh_app_state(false);
        if complete {
            Ok(())
        } else {
            Err(error::internal())
        }
    }

    /// Best-effort WebView storage clear; a missing app handle (host tests) or
    /// a platform failure is logged, never fatal.
    fn clear_webview_data(&self) {
        let Some(app) = self.app.get() else {
            return;
        };
        let Some(window) = app.get_webview_window("main") else {
            log_warn("account erase: no webview window for browsing-data clear");
            return;
        };
        if window.clear_all_browsing_data().is_err() {
            log_warn("account erase: WebView browsing data could not be cleared");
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
        let keystore = dir.join(KEYSTORE_FILE);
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
            AccountDeleteMarkerState::Suspicious => match std::fs::symlink_metadata(&keystore) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    clear_marker_after_cleanup = true;
                }
                _ => {
                    self.erase_failed.store(true, Ordering::SeqCst);
                    log_warn("account delete marker suspicious; account creation stays blocked");
                    return;
                }
            },
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. }) => {
                if self.erase_local_data().is_err() {
                    log_warn(
                        "accepted account delete: local erase incomplete; staying fail-closed",
                    );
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
            // A wipe attempt starts the next vault from disabled even if the
            // retry fails closed.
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
                if self.platform.reset_push_intent().is_err() {
                    log_warn("residual cleanup: push intent could not be cleared");
                    self.erase_failed.store(true, Ordering::SeqCst);
                }
                let cleared = match self.session_arc() {
                    Ok(session) => session.erase_vault_credentials().is_ok(),
                    Err(_) => false,
                };
                if !cleared {
                    log_warn("residual cleanup: kernel push state could not be cleared");
                    self.erase_failed.store(true, Ordering::SeqCst);
                }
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
        // Idempotent credential retries complete outside the fence (Keystore
        // writes): no session was built in this process, but a previous one
        // may have left the entry behind.
        let mut complete = true;
        if self.token_store().clear().is_err() {
            log_warn("residual cleanup: refresh token could not be cleared");
            complete = false;
        }
        #[cfg(target_os = "android")]
        if self.platform.delete_biometric_key().is_err() {
            log_warn("residual cleanup: biometric key could not be cleared");
            complete = false;
        }
        let db = dir.join(MESSAGES_DB_FILE);
        // Startup deletion segment on the same fence: write side first, then
        // the latch, before the first deletion. A failure keeps the latch set
        // and the process fail-closed until a later startup pass completes.
        let lease = match self.gate.maintenance_lease() {
            Ok(lease) => lease,
            Err(_) => {
                self.erase_failed.store(true, Ordering::SeqCst);
                log_warn("residual cleanup: storage fence unavailable; staying fail-closed");
                return;
            }
        };
        lease.set_erase_latched();
        if crate::media::cleanup_all().is_err() {
            complete = false;
        }
        if !remove_media_objects_dir(dir) {
            complete = false;
        }
        let mut removed = 0u32;
        for path in [
            db.clone(),
            with_suffix(&db, "-wal"),
            with_suffix(&db, "-shm"),
            with_suffix(&db, "-journal"),
            dir.join(SETTINGS_FILE),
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
        let (removed_temps, temps_ok) = remove_temp_files(dir, ".settings-");
        removed += removed_temps;
        if !temps_ok {
            complete = false;
        }
        let (removed_marker_temps, marker_temps_ok) = remove_temp_files(dir, ".account-delete-");
        removed += removed_marker_temps;
        if !marker_temps_ok {
            complete = false;
        }
        if complete {
            // Clear the latch before releasing the write side; a failure keeps
            // it set, so nothing may build storage on the residue.
            lease.clear_erase_latched();
        }
        drop(lease);
        if removed > 0 {
            log_warn(&format!(
                "residual account data removed ({removed} entries)"
            ));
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

    /// Compile-time `KEEL_MESSAGING_BASE_URL`; debug builds default to the
    /// staging relay and release builds to production. Plain `http://` is
    /// accepted in debug builds only and only for a loopback host (an
    /// explicit `adb reverse` override), matching the kernel WS guard, so a
    /// misconfigured base cannot send credentials in the clear to a remote
    /// host. An invalid value fails closed with a code-only warning.
    fn messaging_base_url(&self) -> Result<String, CommandError> {
        let url = option_env!("KEEL_MESSAGING_BASE_URL").unwrap_or(DEFAULT_MESSAGING_BASE_URL);
        // The kernel owns the URL rules (https/wss, debug loopback http, port
        // and userinfo checks); the shell only picks the value and fails
        // closed on rejection.
        match http_base_url(url, cfg!(debug_assertions)) {
            Ok(url) => Ok(url),
            Err(_) => {
                log_warn("messaging base URL is invalid; messaging stays closed");
                Err(error::internal())
            }
        }
    }

    fn vault_status(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.status()
    }

    /// Fail-closed: any unreadable status counts as locked.
    fn vault_unlocked(&self) -> bool {
        matches!(
            self.vault_status(),
            Ok(status) if matches!(status.state, VaultState::Unlocked)
        )
    }

    fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        self.session()?.network_enable()
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    fn begin_preview(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        // `secure_ops` first, then `preview_ops`: the bit and FLAG_SECURE are
        // decided before any other thread can release either.
        let _secure = lock(&self.secure_ops);
        let _ops = lock(&self.preview_ops);
        let response = self.session()?.preview_mnemonic()?;
        self.preview_active.store(true, Ordering::SeqCst);
        self.engage_preview_secure_locked(PREVIEW_MNEMONIC);
        Ok(response)
    }

    fn commit(&self, request: VaultCommitRequest) -> Result<VaultAddressResponse, CommandError> {
        self.ensure_erase_settled()?;
        let address = self.session()?.commit(request)?;
        self.finish_preview();
        // Design v7.1: onboarding builds readiness only — no network gate, no
        // WS; onboarding stays offline until Home's `network_enable`. A build
        // failure must not fail a vault that now exists.
        if self
            .messaging_with_origin(ReadyOrigin::CommitOrImport)
            .is_err()
        {
            log_warn("messaging build after commit failed; messaging stays closed");
        }
        self.refresh_app_state(false);
        Ok(address)
    }

    fn import(&self, request: VaultImportRequest) -> Result<VaultAddressResponse, CommandError> {
        self.ensure_erase_settled()?;
        let address = self.session()?.import(request)?;
        self.finish_preview();
        // Same as `commit`: readiness only, no gate, no WS.
        if self
            .messaging_with_origin(ReadyOrigin::CommitOrImport)
            .is_err()
        {
            log_warn("messaging build after import failed; messaging stays closed");
        }
        // A successful import leaves a fresh login boundary pending: the
        // readiness build above may have consumed the previous one, and the
        // next service access must still pass through NewLogin.
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        self.refresh_app_state(false);
        Ok(address)
    }

    fn change_password(
        &self,
        request: VaultChangePasswordRequest,
    ) -> Result<VaultStatus, CommandError> {
        // The session hands back the removed biometric blob reference; it is
        // internal and never exposed to JS. Android keeps a single keystore
        // alias, so whichever reference was removed the same idempotent sweep
        // covers it.
        let removed_blob_ref = self
            .session()?
            .change_password(&request.old_password, &request.new_password)?;
        if removed_blob_ref.is_some() {
            self.delete_biometric_after_mutation();
        }
        self.clear_soft_lock();
        self.session()?.status()
    }

    fn enable_duress(
        &self,
        request: VaultEnableDuressRequest,
    ) -> Result<VaultStatus, CommandError> {
        let removed_blob_ref = self
            .session()?
            .enable_duress(&request.password, &request.duress_password)?;
        if removed_blob_ref.is_some() {
            self.delete_biometric_after_mutation();
        }
        self.clear_soft_lock();
        self.session()?.status()
    }

    fn disable_duress(&self, request: PasswordRequest) -> Result<VaultStatus, CommandError> {
        self.session()?.disable_duress(&request.password)?;
        self.session()?.status()
    }

    /// Clears the OS biometric key after a vault mutation removed its blob
    /// reference. The reference is not addressable on Android (one alias), so
    /// the sweep runs unconditionally and is idempotent: an absent alias counts
    /// as success. A failure is only logged because the mutation is already
    /// persisted and must not be reported as a failed command.
    fn delete_biometric_after_mutation(&self) {
        if let Err(error) = self.platform.delete_biometric_key() {
            log_warn(&format!(
                "biometric key cleanup after vault mutation failed ({:?})",
                error.code()
            ));
        }
    }

    /// First enable step. The existing-wrap flag decides whether the platform
    /// may clear an orphan alias before wrapping.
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
    /// then persisted without a wrap. A held soft lock is cleared and the gate
    /// closes, so a later `core_init` cannot replay it.
    fn disable_biometric(&self, password: &str) -> Result<VaultStatus, CommandError> {
        let status = self.session()?.disable_biometric(password)?;
        {
            let _ops = lock(&self.lock_ops);
            self.soft_locked.store(false, Ordering::SeqCst);
            self.set_locked_secure(matches!(status.state, VaultState::Locked));
        }
        self.refresh_app_state(false);
        Ok(status)
    }

    fn discard_biometric(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.discard_biometric()
    }

    fn unlock_biometric(&self, mwk: Zeroizing<Vec<u8>>) -> Result<VaultStatus, CommandError> {
        let (was_unlocked, outcome, locked_secure) = {
            let _ops = lock(&self.lock_ops);
            let was_unlocked = self.is_unlocked();
            let outcome = self
                .session()
                .and_then(|session| session.unlock_biometric(mwk));
            let (locked_secure, onboarding_secure) = match &outcome {
                Ok(status) => {
                    self.soft_locked.store(false, Ordering::SeqCst);
                    secure_reasons(status.state)
                }
                Err(_) => {
                    let (locked, onboarding, _) = self.vault_secure_fail_closed();
                    (locked, onboarding)
                }
            };
            // Turn a reason on before clearing the other so FLAG_SECURE never
            // blinks off in the middle of a state transition.
            self.set_onboarding_secure(onboarding_secure);
            self.set_locked_secure(locked_secure);
            (was_unlocked, outcome, locked_secure)
        };
        match outcome {
            Ok(status) => {
                self.after_unlock_ready(&status);
                self.refresh_app_state(false);
                Ok(status)
            }
            Err(error) => {
                if was_unlocked && locked_secure {
                    self.emit_app_locked(UNLOCK_FAILURE_LOCK_REASON);
                }
                self.refresh_app_state(false);
                Err(error)
            }
        }
    }

    /// Design v7.1 for both unlock paths: the blocking task that unlocked is
    /// the generation's own build point. `open_ready` returns with its lease
    /// released — only then may the network gate open (taking the vault lock
    /// under the write side would break the lock order) — and the WS starts
    /// from the ready service. A failed gate open (error or `enabled: false`)
    /// is logged and never fails the unlock; Home's `network_enable` retries.
    fn after_unlock_ready(&self, status: &VaultStatus) {
        if !matches!(status.state, VaultState::Unlocked) {
            return;
        }
        match self.messaging_with_origin(ReadyOrigin::Unlock) {
            Ok(service) => match self.network_enable() {
                Ok(response) if response.enabled => {
                    let push_service = Arc::clone(&service);
                    let push_lock = Arc::clone(&self.push_lock);
                    let platform = Arc::clone(&self.platform);
                    self.start_messaging_ws(service);
                    tauri::async_runtime::spawn(async move {
                        let _push_guard = push_lock.lock().await;
                        settle_late_push_enable_on(&platform);
                        push_service.sync_push_registration().await;
                    });
                }
                Ok(_) => log_warn("network gate stayed closed after unlock; WS deferred to Home"),
                Err(_) => log_warn("network gate failed to open after unlock; WS deferred to Home"),
            },
            Err(_) => log_warn("messaging build after unlock failed; messaging stays closed"),
        }
    }

    fn clear_soft_lock(&self) {
        {
            let _ops = lock(&self.lock_ops);
            self.soft_locked.store(false, Ordering::SeqCst);
        }
        self.refresh_app_state(false);
    }

    fn emit_bio_invalidated(&self) {
        self.events.emit_bio_invalidated(BioInvalidatedPayload {
            code: BioInvalidatedCode::KeyInvalidated,
        });
    }

    fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        // Read the pre-attempt state, run the attempt, and commit the secure
        // flag under one shell lock: a concurrent `lock_with_reason` must not
        // slip between any two of them. Otherwise an unlock holding a stale
        // `Ok(Unlocked)` could clear the flag that a lock which won the race
        // just set. The session clears the in-memory key before checking the
        // password, so any failure leaves the vault locked.
        let (was_unlocked, outcome, locked_secure, wiped) = {
            let _ops = lock(&self.lock_ops);
            let was_unlocked = self.is_unlocked();
            let outcome = self.session().and_then(|session| session.unlock(password));
            // Derive the flags from this attempt's own session result while
            // still under `lock_ops`; a failed state read fails closed.
            let (locked_secure, onboarding_secure, wiped) = match &outcome {
                Ok(status) => {
                    // Drop the soft lock inside this same critical section, so
                    // init's re-assert can never announce after a success.
                    self.soft_locked.store(false, Ordering::SeqCst);
                    let (locked, onboarding) = secure_reasons(status.state);
                    (locked, onboarding, false)
                }
                Err(_) => self.vault_secure_fail_closed(),
            };
            // A duress unlock wipes the vault and reports AUTH_FAILED; the
            // status turns uninitialized and the UI falls back to onboarding
            // in the same process, without a reload or `init`. Apply the same
            // rule as `init` so that page (and its plaintext phrase) stays
            // under FLAG_SECURE. Turn the onboarding reason on before clearing
            // the lock reason so the flag never blinks off mid-transition.
            self.set_onboarding_secure(onboarding_secure);
            self.set_locked_secure(locked_secure);
            (was_unlocked, outcome, locked_secure, wiped)
        };
        match outcome {
            Ok(status) => {
                self.after_unlock_ready(&status);
                self.refresh_app_state(false);
                Ok(status)
            }
            Err(error) => {
                // A failed attempt that takes an unlocked session to locked is
                // the one transition this path owes the UI. An already-locked
                // vault produces no event, so a foreground/manual lock that
                // won the race is never duplicated.
                if was_unlocked && locked_secure {
                    self.emit_app_locked(UNLOCK_FAILURE_LOCK_REASON);
                }
                // The duress line keys on the wipe alone: a vault already
                // locked by a background/hard lock still gets erased by a
                // duress phrase, and `was_unlocked` is false in that case, so
                // that attempt would otherwise leave no trace. The manual line
                // keeps the unlocked-transition guard — a plain wrong password
                // against a locked vault must not log on every keystroke.
                if wiped {
                    if self.platform.reset_push_intent().is_err() {
                        log_warn("duress wipe: push intent could not be cleared");
                        self.erase_failed.store(true, Ordering::SeqCst);
                    }
                    crate::scanner::log_event("vault.lock source=duress");
                } else if was_unlocked && locked_secure {
                    crate::scanner::log_event("vault.lock source=manual");
                }
                self.refresh_app_state(false);
                Err(error)
            }
        }
    }

    /// Reports the secure-screen reasons after a failed unlock. A still-locked
    /// vault keeps the lock reason; an erased vault (duress wipe) turns the
    /// onboarding reason back on, matching `init`. If the state cannot be read,
    /// hold the lock reason rather than fail open. The third value reports the
    /// duress wipe so the caller can name the lock source in its event.
    fn vault_secure_fail_closed(&self) -> (bool, bool, bool) {
        match self.session().and_then(|session| session.status()) {
            Ok(status) => {
                let (locked, onboarding) = secure_reasons(status.state);
                (
                    locked,
                    onboarding,
                    matches!(status.state, VaultState::Uninitialized),
                )
            }
            Err(_) => (true, false, false),
        }
    }

    fn lock_with_reason(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        // The session drops any pending preview entropy before it locks the
        // vault, but those are two separate session sections (preview, then
        // vault); a commit racing this lock is not excluded by the shared
        // kernel yet. That preview/commit mutual exclusion is tracked as
        // backlog and handed to the iOS PM after T3. What the session does
        // guarantee is the unlock→lock transition reported by `was_unlocked`,
        // so the event can be neither duplicated nor skipped.
        //
        // All flag writes happen inside `lock_ops` and before the event is
        // emitted: the UI can never observe `app-locked` while FLAG_SECURE is
        // still off, and an in-flight unlock's pre-attempt read stays ordered.
        let (status, was_unlocked) = {
            let _ops = lock(&self.lock_ops);
            let (status, was_unlocked) = self.session()?.lock_with_transition()?;
            self.soft_locked.store(false, Ordering::SeqCst);
            self.set_locked_secure(matches!(status.state, VaultState::Locked));
            (status, was_unlocked)
        };
        if was_unlocked {
            self.emit_app_locked(reason);
            crate::scanner::log_event(&format!("vault.lock source={}", lock_source(reason)));
        }
        // Reconcile the shell-side preview state only after the lock has been
        // decided and announced. The locked reason now holds FLAG_SECURE, so
        // dropping every preview reason cannot open a window with the flag off.
        self.clear_all_previews();
        // Locked or wiped: the supervisor must stop before the service's
        // database and session state are rebuilt on the next unlock.
        self.stop_messaging_ws();
        self.refresh_app_state(false);
        Ok(status)
    }

    fn apply_resume(&self, elapsed_ms: u64) {
        // One load per decision: the threshold cannot change between the
        // unlocked probe and the policy call.
        let hard_lock_ms = self.hard_lock_ms.load(Ordering::SeqCst);
        // Only read the vault when the decision could need it: hard lock
        // always does, soft lock only with the gate on. A locked vault yields
        // no action, so the hard branch must still see the real state.
        let needs_unlocked = elapsed_ms >= hard_lock_ms
            || (elapsed_ms >= SOFT_LOCK_AFTER_MS && self.soft_lock_gate());
        let unlocked = needs_unlocked && self.is_unlocked();
        match resume_action(
            elapsed_ms,
            hard_lock_ms,
            self.soft_lock_gate(),
            unlocked,
            self.soft_locked.load(Ordering::SeqCst),
        ) {
            LockAction::HardLock => {
                if let Err(error) = self.lock_with_reason(VaultLockReason::Timeout) {
                    // Never swallow a failed lock silently: leave a logcat
                    // trace (the code only — no password or phrase).
                    log_warn(&format!(
                        "resume hard lock failed ({:?}); vault may still be unlocked",
                        error.code
                    ));
                }
            }
            LockAction::SoftLock => {
                // Keep the atomic swap: concurrent or repeated resumes emit at
                // most one soft-locked event.
                if !self.soft_locked.swap(true, Ordering::SeqCst) {
                    self.emit_soft_locked();
                }
            }
            LockAction::None => {}
        }
        // Release the secure screen only after the lock decision and its
        // `app-locked` emission above. A hard lock keeps FLAG_SECURE up
        // through `locked_secure`; a live preview keeps it up through
        // `preview_reasons`. This runs on the blocking resume task, so the
        // lifecycle event thread never waits on the vault or disk I/O.
        self.release_secure_if_idle();
    }

    fn on_backgrounded(&self, now_ms: u64) {
        // The preview entropy and FLAG_SECURE survive background and screen
        // lock, like iOS: the user may leave the app to store the words and
        // come back to the same preview. The words stay painted behind a
        // flag-protected window, so a recents snapshot cannot capture them.
        // Repeated background signals (pause → stop → detach) keep the first
        // timestamp: only `None` records a new start, so duplicates cannot
        // reset or shorten the elapsed interval.
        let mut at = lock(&self.background_at_ms);
        if at.is_none() {
            *at = Some(now_ms);
        }
    }

    fn vault_status_readable(&self) -> bool {
        self.session().and_then(|session| session.status()).is_ok()
    }

    /// Single place that decides whether the WebView should be told active or
    /// background. Holds no storage/kernel locks across status; emission is
    /// serialized under `app_lifecycle` so a pause and an older decision can
    /// never post out of order. A missing status fails closed to background.
    fn refresh_app_state(&self, force: bool) {
        let snapshot = {
            let state = lock(&self.app_lifecycle);
            (
                state.native_observed,
                state.native_foreground,
                state.generation,
                state.foreground_authorized,
                state.pending_native_authorization,
                state.decisions_in_flight,
            )
        };
        if !force && !snapshot.0 {
            // No native lifecycle signal has arrived yet: keep the JS-side
            // fail-closed background default; only page-load replay may speak.
            return;
        }
        let want_active = snapshot.0
            && snapshot.1
            && snapshot.5 == 0
            && snapshot.3 == Some(snapshot.2)
            && self.vault_status_readable();
        let mut state = lock(&self.app_lifecycle);
        if state.native_observed != snapshot.0
            || state.native_foreground != snapshot.1
            || state.generation != snapshot.2
            || state.foreground_authorized != snapshot.3
            || state.pending_native_authorization != snapshot.4
            || state.decisions_in_flight != snapshot.5
        {
            return;
        }
        if !force && state.last_emitted_active == Some(want_active) {
            return;
        }
        state.last_emitted_active = Some(want_active);
        if want_active {
            self.events.emit_app_active();
        } else {
            self.events.emit_app_background();
        }
    }

    /// Registers one resume lock decision before it is spawned. Callers that
    /// need atomic registration with elapsed claiming use the claim helpers
    /// below; this remains for call sites that already own the timestamp.
    #[cfg(test)]
    fn begin_resume_decision(&self) -> u64 {
        let mut state = lock(&self.app_lifecycle);
        state.decisions_in_flight = state.decisions_in_flight.saturating_add(1);
        state.generation
    }

    /// Completes one tracked lock decision. Authorization is granted only in
    /// this critical section, after `apply_resume` returned and all in-flight
    /// decisions are finished, with native foreground and generation
    /// rechecked. A pause during the decision cleared the pending request and
    /// therefore can never be revived here. `_generation` is the decision's
    /// start generation; promotion compares the pending native request with
    /// the current generation so a Tauri decision that consumed the timestamp
    /// can authorize a newer pending native resume once all lock work is done.
    fn apply_resume_tracked(
        self: &Arc<Self>,
        elapsed_ms: u64,
        _generation: u64,
        native_channel: bool,
    ) {
        self.apply_resume(elapsed_ms);
        let should_refresh = {
            let mut state = lock(&self.app_lifecycle);
            state.decisions_in_flight = state.decisions_in_flight.saturating_sub(1);
            let mut promoted = false;
            if state.decisions_in_flight == 0
                && state.native_observed
                && state.native_foreground
                && state.pending_native_authorization == Some(state.generation)
            {
                state.foreground_authorized = Some(state.generation);
                state.pending_native_authorization = None;
                promoted = true;
            }
            // The native channel always reconciles its own foreground state;
            // the Tauri channel only speaks when it just promoted a pending
            // native authorization, never on its own authority.
            native_channel || promoted
        };
        if should_refresh {
            self.refresh_app_state(false);
        }
        // Reconcile push permission/intent after the lock decision has applied
        // (a hard lock leaves the vault locked, so the worker stays idle).
        self.spawn_push_foreground_reconcile();
    }

    fn spawn_push_foreground_reconcile(self: &Arc<Self>) {
        let inner = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            inner.reconcile_push_foreground().await;
        });
    }

    async fn reconcile_push_foreground(&self) {
        self.platform.clear_late_push_enable_on_denial();
        if !self.vault_unlocked() {
            return;
        }
        let Ok(service) = self.messaging() else {
            return;
        };
        // Re-read OS permission/status through the kernel sync. Permission loss
        // or recovery never flips the app-level intent and never calls the
        // platform's set_enabled: the kernel decides unregister/re-register
        // from the current gated state.
        let _push_guard = self.push_lock.lock().await;
        self.settle_late_push_enable();
        service.sync_push_registration().await;
    }

    fn settle_late_push_enable(&self) {
        settle_late_push_enable_on(&self.platform);
    }

    /// Registers the Tauri-channel resume decision atomically with elapsed
    /// claiming; separated from spawning so tests can drive completion.
    fn register_tauri_resume(&self, now_ms: u64) -> Option<(u64, u64)> {
        let mut state = lock(&self.app_lifecycle);
        let elapsed = {
            let start = lock(&self.background_at_ms).take();
            start.map(|start| now_ms.saturating_sub(start))
        };
        let elapsed = elapsed?;
        let generation = state.generation;
        state.decisions_in_flight = state.decisions_in_flight.saturating_add(1);
        // If native foreground was already authorized, keep re-authorizing
        // it only after this decision completes (same generation/foreground
        // rechecked in apply_resume_tracked).
        if state.native_observed
            && state.native_foreground
            && state.foreground_authorized == Some(generation)
        {
            state.foreground_authorized = None;
            state.pending_native_authorization = Some(generation);
        }
        Some((elapsed, generation))
    }

    /// Tauri `WindowEvent::Resumed` lock-decision path. Atomically claims the
    /// background timestamp and registers its in-flight decision with native
    /// resume; it never authorizes active by itself.
    fn claim_tauri_resume(
        self: &Arc<Self>,
        now_ms: u64,
    ) -> Option<(u64, u64)> {
        let Some((elapsed, generation)) = self.register_tauri_resume(now_ms) else {
            self.release_secure_if_idle();
            return None;
        };
        let inner = Arc::clone(self);
        let maintenance = Arc::clone(&inner);
        tauri::async_runtime::spawn_blocking(move || maintenance.cleanup_if_due());
        tauri::async_runtime::spawn_blocking(move || {
            inner.apply_resume_tracked(elapsed, generation, false);
        });
        Some((elapsed, generation))
    }

    fn on_native_app_lifecycle(self: &Arc<Self>, kind: &str) {
        match kind {
            "resume" => self.on_native_resume(),
            "background" => self.on_native_background(),
            // Unknown or malformed bridge input fails closed to background.
            _ => self.on_native_background(),
        }
    }

    fn on_native_background(&self) {
        // Kotlin reports `background` from pause, stop (backstop) and detach;
        // repeated signals are intentional fail-closed behavior. Each call
        // re-announces background and advances the lifecycle generation so a
        // stale foreground/resume decision cannot revive active, while
        // `on_backgrounded` keeps the first `background_at_ms` and
        // `login_boundary_gen` is untouched. Subscribers are idempotent for a
        // repeated background.
        {
            let mut state = lock(&self.app_lifecycle);
            state.native_observed = true;
            state.native_foreground = false;
            state.foreground_authorized = None;
            state.pending_native_authorization = None;
            state.generation = state.generation.wrapping_add(1);
            state.last_emitted_active = Some(false);
            self.events.emit_app_background();
        }
        match self.sample_clock() {
            Some(now) => self.on_backgrounded(now),
            None => {
                log_warn("lifecycle clock unavailable; locking");
                let _ = self.lock_with_reason(VaultLockReason::Background);
                self.refresh_app_state(false);
            }
        }
    }

    fn on_native_resume(self: &Arc<Self>) {
        let generation = {
            let mut state = lock(&self.app_lifecycle);
            state.native_observed = true;
            state.native_foreground = true;
            state.foreground_authorized = None;
            state.pending_native_authorization = None;
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        // Without the lifecycle clock the resume cannot be evaluated; fail
        // closed (lock and stay background, never announce active).
        let Some(now) = self.sample_clock() else {
            log_warn("lifecycle clock unavailable; locking");
            {
                let mut state = lock(&self.app_lifecycle);
                if state.generation == generation {
                    state.foreground_authorized = None;
                    state.pending_native_authorization = None;
                }
            }
            let _ = self.lock_with_reason(VaultLockReason::Background);
            self.refresh_app_state(false);
            return;
        };
        let elapsed = {
            let mut state = lock(&self.app_lifecycle);
            if !state.native_foreground || state.generation != generation {
                return;
            }
            let elapsed = {
                let start = lock(&self.background_at_ms).take();
                start.map(|start| now.saturating_sub(start))
            };
            // Register the pending native authorization and (when an interval
            // exists) the in-flight decision in one critical section, so no
            // channel can observe decisions_in_flight == 0 in between.
            state.pending_native_authorization = Some(generation);
            if elapsed.is_some() {
                state.decisions_in_flight = state.decisions_in_flight.saturating_add(1);
            } else if state.decisions_in_flight == 0 {
                state.foreground_authorized = Some(generation);
                state.pending_native_authorization = None;
            }
            elapsed
        };
        let Some(elapsed) = elapsed else {
            self.release_secure_if_idle();
            self.refresh_app_state(false);
            self.spawn_push_foreground_reconcile();
            return;
        };
        self.refresh_app_state(false);
        let inner = Arc::clone(self);
        let maintenance = Arc::clone(&inner);
        tauri::async_runtime::spawn_blocking(move || maintenance.cleanup_if_due());
        tauri::async_runtime::spawn_blocking(move || {
            inner.apply_resume_tracked(elapsed, generation, true);
        });
    }

    /// Claims the pending background timestamp and returns the elapsed
    /// interval. This must run on the lifecycle event thread, before any
    /// deferred resume task: a fast foreground→background interleave would
    /// otherwise rewrite `background_at_ms` before it is measured, dropping
    /// the interval and failing open.
    #[cfg(test)]
    fn take_background_elapsed(&self, now_ms: u64) -> Option<u64> {
        let start = lock(&self.background_at_ms).take()?;
        Some(now_ms.saturating_sub(start))
    }

    /// Synchronous foreground handling: claim the background interval first
    /// (a fast foreground→background interleave must not swallow it), and
    /// release the secure flag here only when no resume decision follows.
    /// With an interval, [`apply_resume`](Self::apply_resume) owns the release
    /// so the lock decision and its event happen first.
    #[cfg(test)]
    fn on_foregrounded(&self, now_ms: u64) -> Option<u64> {
        let elapsed = self.take_background_elapsed(now_ms);
        if elapsed.is_none() {
            // Cold start / first resume with no recorded background keeps the
            // established behavior: nothing is pending, so drop the flag now.
            self.release_secure_if_idle();
        }
        elapsed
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

    /// User mistakes come back as a `reason`, never a command error, and the
    /// words are never echoed. This path stays off the session so a missing
    /// data directory cannot turn a normal check into INTERNAL.
    fn validate_mnemonic(
        &self,
        request: &VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        let reason =
            keel_core::classify_recovery_phrase(&request.words).map_err(|_| error::internal())?;
        Ok(VaultValidateMnemonicResponse { reason })
    }

    /// Lock and erase paths: drops the pending preview entropy, the live
    /// preview flag and every secure-screen reason in one critical section.
    /// A lock must not leave `preview_active` behind: the returning unlock
    /// would otherwise treat the dead preview as live.
    fn clear_all_previews(&self) {
        let _secure = lock(&self.secure_ops);
        let _ops = lock(&self.preview_ops);
        if let Ok(session) = self.session() {
            session.cancel_preview();
        }
        self.preview_active.store(false, Ordering::SeqCst);
        self.clear_all_previews_locked();
    }

    /// Idempotent export-reason entry: the decision and FLAG_SECURE apply in
    /// one `secure_ops` section.
    fn engage_export_preview(&self) {
        let _ops = lock(&self.secure_ops);
        self.engage_preview_secure_locked(PREVIEW_EXPORT);
    }

    /// Idempotent export-reason exit; other reasons keep the flag on.
    fn release_export_preview(&self) {
        let _ops = lock(&self.secure_ops);
        self.release_preview_secure_locked(PREVIEW_EXPORT);
    }

    /// Turns one reason on. The caller holds `secure_ops` (and `preview_ops`
    /// for the mnemonic reason).
    fn engage_preview_secure_locked(&self, reason: u8) {
        self.preview_reasons.fetch_or(reason, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    /// Drops one reason; other reasons and the lock reason still hold. The
    /// caller holds `secure_ops`.
    fn release_preview_secure_locked(&self, reason: u8) {
        self.preview_reasons.fetch_and(!reason, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    /// Drops every preview reason (lock and erase paths). The caller holds
    /// `secure_ops`.
    fn clear_all_previews_locked(&self) {
        self.preview_reasons.store(0, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    fn set_locked_secure(&self, locked: bool) {
        let _ops = lock(&self.secure_ops);
        self.locked_secure.store(locked, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    fn set_onboarding_secure(&self, onboarding: bool) {
        let _ops = lock(&self.secure_ops);
        self.onboarding_secure.store(onboarding, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    /// FLAG_SECURE is on while any reason holds; only this core ever clears
    /// the flag it set. Reading every reason and applying the decision happen
    /// in one `secure_ops` critical section, so two reasons changing
    /// concurrently cannot lose a release or a hold.
    fn sync_secure_locked(&self) {
        let want = self.preview_reasons.load(Ordering::SeqCst) != 0
            || self.locked_secure.load(Ordering::SeqCst)
            || self.onboarding_secure.load(Ordering::SeqCst);
        if want {
            if !self.secure.swap(true, Ordering::SeqCst) {
                SecureScreen::set_secure(&*self.platform, true);
            }
        } else if self.secure.swap(false, Ordering::SeqCst) {
            SecureScreen::set_secure(&*self.platform, false);
        }
    }

    /// Drops the mnemonic preview entropy and its `PREVIEW_MNEMONIC` reason.
    /// Reached only from the cancel IPC (and tests); lock and erase clear
    /// every reason via `clear_all_previews`, and create/import finish
    /// through `finish_preview`.
    fn clear_preview(&self) {
        let _secure = lock(&self.secure_ops);
        let _ops = lock(&self.preview_ops);
        if let Ok(session) = self.session() {
            session.cancel_preview();
        }
        self.preview_active.store(false, Ordering::SeqCst);
        self.release_preview_secure_locked(PREVIEW_MNEMONIC);
    }

    /// Called on foreground: leaves secure-screen mode only once the preview
    /// is confirmed clear.
    fn release_secure_if_idle(&self) {
        let _secure = lock(&self.secure_ops);
        let _ops = lock(&self.preview_ops);
        if !self.preview_active.load(Ordering::SeqCst) {
            self.release_preview_secure_locked(PREVIEW_MNEMONIC);
        }
    }

    /// After a successful commit/import the session has already dropped its
    /// preview; only the shell-side flag and secure-screen reasons remain. The
    /// vault is initialized now, so the onboarding reason ends here too.
    fn finish_preview(&self) {
        let _secure = lock(&self.secure_ops);
        let _ops = lock(&self.preview_ops);
        self.preview_active.store(false, Ordering::SeqCst);
        self.onboarding_secure.store(false, Ordering::SeqCst);
        self.locked_secure.store(false, Ordering::SeqCst);
        self.release_preview_secure_locked(PREVIEW_MNEMONIC);
    }

    fn emit_app_locked(&self, reason: VaultLockReason) {
        self.events.emit_app_locked(AppLockedPayload { reason });
    }

    fn emit_soft_locked(&self) {
        crate::scanner::log_event("vault.lock source=soft");
        self.events.emit_soft_locked(SoftLockedPayload {});
    }
}

/// Maps the contract's lock reason onto the event vocabulary. The shell has no
/// `screen_lock` producer today — a device screen lock reaches the app as a
/// background event — so it is recorded the same way.
fn lock_source(reason: VaultLockReason) -> &'static str {
    match reason {
        VaultLockReason::Manual => "manual",
        VaultLockReason::Timeout => "timeout",
        VaultLockReason::Background | VaultLockReason::ScreenLock => "background",
        _ => "background",
    }
}

/// Thin adapter over the shared lock policy. This is the only place in the
/// shell that holds the elapsed/gate/unlocked inputs; thresholds live in
/// `keel-platform`.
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

struct LifecycleBridge {
    inner: Weak<CoreInner>,
}

impl LifecycleSink for LifecycleBridge {
    fn on_lifecycle_event(&self, event: LifecycleEvent) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        match event {
            LifecycleEvent::ProcessStarted => {}
            LifecycleEvent::Backgrounded { monotonic_ms }
            | LifecycleEvent::ScreenLocked { monotonic_ms } => {
                inner.on_backgrounded(monotonic_ms);
            }
            LifecycleEvent::Foregrounded { monotonic_ms } => {
                // Preserve the Tauri lock-decision channel only; atomically
                // claims elapsed and registers the in-flight decision with
                // native resume. It never authorizes AppState on its own.
                let _ = inner.claim_tauri_resume(monotonic_ms);
            }
            // `ManualLock` currently has no producer: the UI's manual lock goes
            // through the `vault_lock` command, so only this fallback remains.
            _ => {}
        }
    }
}

fn map_push_state(status: PushStatus) -> PushState {
    PushState {
        enabled: status.enabled,
        permission: match status.permission {
            PushPermission::Granted => keel_contracts::push::NotificationPermission::Granted,
            PushPermission::Denied => keel_contracts::push::NotificationPermission::Denied,
            PushPermission::Undetermined => {
                keel_contracts::push::NotificationPermission::Undetermined
            }
            _ => keel_contracts::push::NotificationPermission::Undetermined,
        },
        token_available: status.token_available,
    }
}

/// Platform facts the shared session asks for, taken from the same calls the
/// shell's own status path uses.
struct AndroidSessionEnv {
    platform: Arc<AndroidPlatform>,
}

impl SessionEnv for AndroidSessionEnv {
    fn biometric(&self) -> BiometricSnapshot {
        let (availability, strong) = map_biometric(BiometricVault::status(&*self.platform));
        BiometricSnapshot {
            availability,
            strong,
        }
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    fn push_registration(&self) -> Option<PushRegistration> {
        PushRegistrar::current_token(&*self.platform).map(|token| PushRegistration {
            platform: PushPlatform::Android,
            token: Zeroizing::new(token.as_str().to_owned()),
        })
    }

    fn push_set_enabled<'a>(&'a self, enabled: bool) -> PushEnableFuture<'a> {
        Box::pin(async move {
            PushRegistrar::set_enabled(&*self.platform, enabled)
                .await
                .map_err(error::push_error)
        })
    }

    fn delete_biometric(&self, _blob_ref: &str) -> bool {
        // Android keeps a single keystore alias, so the reference is not
        // addressable; an absent alias still counts as deleted.
        self.platform.delete_biometric_key().is_ok()
    }
}

fn map_biometric(status: BioStatus) -> (BiometricAvailability, bool) {
    match status {
        BioStatus::Unsupported => (BiometricAvailability::Unsupported, false),
        BioStatus::NotEnrolled => (BiometricAvailability::NotEnrolled, false),
        BioStatus::Available { strong } => (BiometricAvailability::Available, strong),
        _ => (BiometricAvailability::Unsupported, false),
    }
}

/// FLAG_SECURE reasons implied by a vault state: `(locked, onboarding)`.
/// Used by `init` and by unlock so both transitions agree: a locked vault keeps
/// the lock screen protected, and an uninitialized vault keeps onboarding
/// (including its plaintext phrase) protected.
fn secure_reasons(state: VaultState) -> (bool, bool) {
    (
        matches!(state, VaultState::Locked),
        matches!(state, VaultState::Uninitialized),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;

    use keel_contracts::error::ErrorCode;
    use keel_contracts::media::{MediaKind, MediaMeta};
    use keel_contracts::messaging::SessionLoginRequest;
    use keel_contracts::CONTRACT_VERSION;
    use keel_core::{Mnemonic, Vault};
    use keel_session::messaging::clock::SystemClock;
    use keel_session::messaging::db::MessageDb;
    use keel_session::messaging::error::{TransportError, UnansweredKind};
    use keel_session::messaging::http::base64url_encode;
    #[cfg(not(target_os = "android"))]
    use keel_session::messaging::tokens::MemoryTokenStore;
    use keel_session::messaging::tokens::TokenError;
    use keel_session::messaging::transport::{HttpResponse, HttpTransport, MockHttp};
    use keel_session::messaging::ws::conn::{WsConnection, WsConnector, WsEvent, WsFuture};
    use keel_session::messaging::MessagingService;
    use zeroize::Zeroizing;

    use crate::clock::TestClock;

    fn elapsed_after(minutes: u64) -> u64 {
        minutes * 60 * 1000
    }

    #[test]
    fn received_file_name_is_deterministic_and_path_safe() {
        assert_eq!(
            received_file_name("abc-12_3", "image/jpeg"),
            "received-abc-12_3.jpg"
        );
        assert_eq!(
            received_file_name("../x y", "audio/mp4"),
            "received-___x_y.m4a"
        );
    }

    #[test]
    fn messages_expired_emits_raw_payload_before_enqueue() {
        let payload = keel_contracts::events::MessagesExpiredPayload {
            message_ids: vec!["m1".into(), "m2".into()],
            media_ids: vec!["abc".into(), "audio-1".into()],
        };
        let order = std::cell::RefCell::new(Vec::new());
        let emitted = std::cell::RefCell::new(None);
        deliver_messages_expired(
            payload.clone(),
            |event, value| {
                order.borrow_mut().push("emit");
                assert_eq!(event, MESSAGES_EXPIRED_EVENT);
                assert_eq!(event, "messages-expired");
                *emitted.borrow_mut() = Some(value);
            },
            |media_ids| {
                order.borrow_mut().push("enqueue");
                assert_eq!(media_ids, payload.media_ids);
            },
        );
        assert_eq!(order.into_inner(), vec!["emit", "enqueue"]);
        assert_eq!(emitted.into_inner(), Some(payload));
    }

    #[test]
    fn open_ready_settings_failure_stays_closed_and_clears_slot() {
        let (dir, inner, _clock, _events) = imported_core("open-ready-settings-fail");
        *lock(&inner.messaging) = None;
        inner.erase_failed.store(true, Ordering::SeqCst);
        let error = match inner.messaging_with_origin(ReadyOrigin::Unlock) {
            Ok(_) => panic!("settings failure fails closed"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            lock(&inner.messaging).is_none(),
            "the messaging slot must be cleared on settings failure"
        );
        inner.erase_failed.store(false, Ordering::SeqCst);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn adopt_confirms_alive_and_materializes_received_copy() {
        let root = temp_dir("adopt-ok");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage file");
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let received = root.join("received");
        let confirmed = AtomicBool::new(false);

        let response = CoreState::adopt_downloaded(
            download_response("abc", "audio/aac", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |media_id, expected| {
                assert_eq!(media_id, "abc");
                let guard = gate.read().expect("nested read under outer guard");
                guard.check_epoch(expected).expect("epoch still current");
                confirmed.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .expect("adopt");
        assert!(confirmed.load(Ordering::SeqCst));
        let target = received.join("received-abc.aac");
        let MediaPayload::Handle { handle } = &response.payload else {
            panic!("expected handle");
        };
        assert_eq!(PathBuf::from(handle.as_str()), target);
        assert!(target.exists());
        assert!(!source.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_confirm_failure_abandons_and_removes_staging_and_target() {
        let root = temp_dir("adopt-confirm-fail");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage file");
        let received = root.join("received");
        let error = CoreState::adopt_downloaded(
            download_response("abc", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |_, _| Err(CommandError::new(ErrorCode::VaultLocked)),
        )
        .expect_err("confirm failure abandons adoption");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(!received.exists(), "must not create the received subtree");
        assert!(!source.exists(), "staging file removed");
        let _ = std::fs::remove_dir_all(&root);

        // A previously existing target must be removed on confirm failure too.
        let root = temp_dir("adopt-confirm-fail-target");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"new").expect("stage file");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let target = received.join("received-abc.jpg");
        std::fs::write(&target, b"old").unwrap();
        assert!(CoreState::adopt_downloaded(
            download_response("abc", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |_, _| Err(CommandError::new(ErrorCode::Internal)),
        )
        .is_err());
        assert!(!source.exists());
        assert!(!target.exists(), "target file removed on confirm failure");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_rejects_unsafe_media_ids_without_touching_received() {
        let root = temp_dir("adopt-unsafe");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let received = root.join("received");
        let confirmed = AtomicBool::new(false);
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage file");
        let error = CoreState::adopt_downloaded(
            download_response("../escape", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |_, _| {
                confirmed.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .expect_err("unsafe id rejected");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!confirmed.load(Ordering::SeqCst));
        assert!(!received.exists());
        assert!(!source.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_and_expiry_cleanup_orders_share_the_per_media_lock() {
        use crate::media::received::cleanup_received_media_ids;
        // Unlink first, then adopt's kernel confirmation fails and it cleans up.
        let root = temp_dir("adopt-unlink-first");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let target = received.join("received-abc.jpg");
        std::fs::write(&target, b"old").unwrap();
        let removed = cleanup_received_media_ids(&received, &gate, epoch, &["abc".into()]);
        assert_eq!(removed.removed, 1);
        assert!(!target.exists());
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage");
        assert!(CoreState::adopt_downloaded(
            download_response("abc", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |_, _| Err(CommandError::new(ErrorCode::Internal)),
        )
        .is_err());
        assert!(!target.exists());
        assert!(!source.exists());
        let _ = std::fs::remove_dir_all(&root);

        // Adopt first, then expiry cleanup removes the landed file.
        let root = temp_dir("adopt-adopt-first");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage");
        let received = root.join("received");
        CoreState::adopt_downloaded(
            download_response("abc", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            epoch,
            |_, _| Ok(()),
        )
        .expect("adopt");
        let target = received.join("received-abc.jpg");
        assert!(target.exists());
        let removed = cleanup_received_media_ids(&received, &gate, epoch, &["abc".into()]);
        assert_eq!(removed.removed, 1);
        assert!(!target.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    struct NoClock;
    impl crate::clock::Clock for NoClock {
        fn sample(&self) -> Option<u64> {
            None
        }
    }

    /// Simulates an in-flight native resume authorization request with the
    /// given number of registered lock decisions and no authorization yet.
    fn stage_pending_native_resume(inner: &CoreInner, decisions: usize) -> u64 {
        let mut state = lock(&inner.app_lifecycle);
        state.native_observed = true;
        state.native_foreground = true;
        state.generation = state.generation.wrapping_add(1);
        state.foreground_authorized = None;
        state.pending_native_authorization = Some(state.generation);
        state.decisions_in_flight = state.decisions_in_flight.saturating_add(decisions);
        state.generation
    }

    #[test]
    fn native_resume_initial_active_and_pause_background_immediately() {
        let (dir, inner, _clock, events) = imported_core("native-app-state");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 0);
        assert_eq!(events.order(), vec!["app-active"]);
        inner.on_native_app_lifecycle("background");
        assert_eq!(events.app_background.load(Ordering::SeqCst), 1);
        assert_eq!(events.order(), vec!["app-active", "app-background"]);
        assert!(!lock(&inner.app_lifecycle).native_foreground);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_native_background_emits_each_time_and_keeps_the_first_timestamp() {
        let (dir, inner, clock, events) = imported_core("native-repeat-background");
        let inner = Arc::new(inner);
        events.clear();
        let boundary_before = inner.login_boundary_gen.load(Ordering::SeqCst);
        let vault_before = inner.vault_status().expect("status").state;

        inner.on_native_app_lifecycle("background");
        assert_eq!(events.app_background.load(Ordering::SeqCst), 1);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert_eq!(*lock(&inner.background_at_ms), Some(clock.now_ms()));
        let first_generation = lock(&inner.app_lifecycle).generation;
        assert!(!lock(&inner.app_lifecycle).native_foreground);
        assert_eq!(
            inner.login_boundary_gen.load(Ordering::SeqCst),
            boundary_before
        );
        assert_eq!(inner.vault_status().expect("status").state, vault_before);

        clock.advance(5_000);
        inner.on_native_app_lifecycle("background");
        inner.on_native_app_lifecycle("background");
        assert_eq!(events.app_background.load(Ordering::SeqCst), 3);
        assert_eq!(
            events.order(),
            vec!["app-background", "app-background", "app-background"],
            "each pause/stop/detach signal still announces background"
        );
        assert_eq!(
            *lock(&inner.background_at_ms),
            Some(0),
            "repeated signals keep the first background timestamp"
        );
        assert_eq!(
            lock(&inner.app_lifecycle).generation,
            first_generation.wrapping_add(2),
            "lifecycle generation still advances on every signal"
        );
        assert_eq!(
            inner.login_boundary_gen.load(Ordering::SeqCst),
            boundary_before,
            "repeated background never advances the login boundary generation"
        );
        assert_eq!(inner.vault_status().expect("status").state, vault_before);

        // The next foreground measures the whole interval from the first
        // background signal, proving duplicates did not shorten it.
        clock.advance(DEFAULT_HARD_LOCK_MS);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("background interval");
        assert_eq!(elapsed, 5_000 + DEFAULT_HARD_LOCK_MS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_event_precedes_app_active_and_pause_during_decision_drops_active() {
        let (dir, inner, clock, events) = imported_core("native-hard-order");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("resume");
        inner.on_native_app_lifecycle("background");
        events.clear();
        clock.advance(DEFAULT_HARD_LOCK_MS);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("background interval");
        let generation = stage_pending_native_resume(&inner, 1);
        assert_eq!(lock(&inner.app_lifecycle).foreground_authorized, None);
        inner.refresh_app_state(false);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        inner.apply_resume_tracked(elapsed, generation, true);
        let order = events.order();
        let tail = &order[order.len() - 2..];
        assert_eq!(tail, &["app-locked", "app-active"][..]);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );

        // Pause while a decision is pending: the background signal wins and
        // the decision completion cannot revive active.
        inner.unlock(PASSWORD).expect("unlock");
        events.clear();
        inner.on_native_app_lifecycle("background");
        clock.advance(DEFAULT_HARD_LOCK_MS);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("background interval");
        let generation = stage_pending_native_resume(&inner, 1);
        inner.refresh_app_state(false);
        inner.on_native_app_lifecycle("background");
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.pending_native_authorization, None);
            assert_eq!(state.foreground_authorized, None);
        }
        let before_completion = events.order();
        assert_eq!(
            before_completion.last(),
            Some(&"app-background"),
            "pause is announced immediately"
        );
        inner.apply_resume_tracked(elapsed, generation, true);
        let after_completion = events.order();
        assert_eq!(
            after_completion.len(),
            before_completion.len() + 1,
            "only the lock event may follow the pause"
        );
        assert_eq!(after_completion.last(), Some(&"app-locked"));
        assert!(!after_completion.contains(&"app-active"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn soft_lock_event_precedes_app_active() {
        let (dir, inner, clock, events) = imported_core("native-soft-order");
        let inner = Arc::new(inner);
        inner.set_soft_lock_gate_for_test(true);
        events.clear();
        inner.on_native_app_lifecycle("background");
        clock.advance(SOFT_LOCK_AFTER_MS);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("background interval");
        let generation = stage_pending_native_resume(&inner, 1);
        inner.refresh_app_state(false);
        inner.apply_resume_tracked(elapsed, generation, true);
        let order = events.order();
        assert_eq!(order, vec!["app-background", "soft-locked", "app-active"]);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decision_in_flight_refresh_never_emits_active() {
        let (dir, inner, _clock, events) = imported_core("native-inflight-refresh");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("background");
        events.clear();
        let generation = stage_pending_native_resume(&inner, 1);
        inner.refresh_app_state(false);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 0);
        // Even a forced replay must fail closed to background while the
        // decision has not finished.
        inner.refresh_app_state(true);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 1);
        inner.apply_resume_tracked(1_000, generation, true);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        assert_eq!(events.order(), vec!["app-background", "app-active"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn elapsed_consumed_by_tauri_channel_still_waits_and_authorizes_native_resume() {
        let (dir, inner, clock, events) = imported_core("native-cross-channel");
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("background");
        events.clear();
        clock.advance(DEFAULT_HARD_LOCK_MS);
        let (elapsed, tauri_generation) = inner
            .register_tauri_resume(clock.now_ms())
            .expect("Tauri channel claims the interval");
        assert_eq!(elapsed, DEFAULT_HARD_LOCK_MS);
        // Native resume finds the timestamp already consumed by the Tauri
        // decision; it registers pending authorization and waits.
        inner.on_native_app_lifecycle("resume");
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.decisions_in_flight, 1);
            assert_eq!(state.foreground_authorized, None);
            assert_eq!(
                state.pending_native_authorization,
                Some(state.generation)
            );
        }
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        // The Tauri decision completes with lock events first, then rechecks
        // native foreground/generation and authorizes the pending resume.
        inner.apply_resume_tracked(elapsed, tauri_generation, false);
        assert_eq!(events.order(), vec!["app-locked", "app-active"]);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.foreground_authorized, Some(state.generation));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn multiple_in_flight_decisions_authorize_only_after_all_complete() {
        let (dir, inner, _clock, events) = imported_core("native-multi-decision");
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("background");
        events.clear();
        let generation = stage_pending_native_resume(&inner, 2);
        inner.refresh_app_state(false);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        inner.apply_resume_tracked(1_000, generation, false);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.decisions_in_flight, 1);
            assert_eq!(state.foreground_authorized, None);
        }
        inner.refresh_app_state(false);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        inner.apply_resume_tracked(1_000, generation, true);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        assert_eq!(events.order(), vec!["app-active"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_state_fails_closed_on_missing_clock_or_status() {
        // Missing clock: lock and never emit active.
        let dir = temp_dir("native-no-clock");
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let events = Arc::new(RecordingSink::default());
        let mut inner = CoreInner::new(
            Arc::new(AndroidPlatform::new()),
            Arc::new(NoClock),
            events.clone(),
            gate,
        );
        inner.data_dir = Ok(dir.clone());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Background]
        );
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Missing status: fail closed to background.
        let events = Arc::new(RecordingSink::default());
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let mut inner = CoreInner::new(
            Arc::new(AndroidPlatform::new()),
            Arc::new(TestClock::new(0)),
            events.clone(),
            gate,
        );
        inner.data_dir = Err(PlatformError::new(
            keel_platform::PlatformErrorCode::Internal,
        ));
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert!(events.app_background.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn app_state_unknown_kind_and_replay_are_fail_closed() {
        let (dir, inner, _clock, events) = imported_core("native-replay");
        let inner = Arc::new(inner);
        events.clear();
        inner.refresh_app_state(true);
        assert_eq!(events.order(), vec!["app-background"]);
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        inner.refresh_app_state(true);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 2);
        inner.on_native_app_lifecycle("unexpected");
        assert_eq!(events.app_background.load(Ordering::SeqCst), 2);
        assert!(!lock(&inner.app_lifecycle).native_foreground);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn core_init_replays_authoritative_state_past_dedupe_and_inflight_fails_closed() {
        let (dir, inner, _clock, events) = imported_core("init-app-replay");
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        events.clear();
        inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.order(),
            vec!["app-active"],
            "init replays active even though the page-load replay already emitted it"
        );

        inner.on_native_app_lifecycle("background");
        events.clear();
        inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.order(),
            vec!["app-background"],
            "init replays background rather than deduping"
        );

        inner.set_soft_lock_gate_for_test(true);
        inner.soft_locked.store(true, Ordering::SeqCst);
        let generation = stage_pending_native_resume(&inner, 1);
        inner.apply_resume_tracked(1_000, generation, true);
        events.clear();
        inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.order(),
            vec!["soft-locked", "app-active"],
            "lock replay precedes the replayed active state"
        );

        inner.set_soft_lock_gate_for_test(false);
        inner.soft_locked.store(false, Ordering::SeqCst);
        let generation = stage_pending_native_resume(&inner, 1);
        events.clear();
        inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.order(),
            vec!["app-background"],
            "an in-flight decision makes init replay fail closed to background"
        );
        inner.apply_resume_tracked(1_000, generation, true);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cold_start_early_resume_replays_active_for_late_listeners_past_dedupe() {
        let (dir, inner, _clock, events) = imported_core("cold-early-resume");
        let inner = Arc::new(inner);
        events.clear();
        // The cold-start resume buffered before setup is applied once the
        // native state is registered.
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.order(), vec!["app-active"]);

        // Page-load/init replays before the JS AppState listeners attach still
        // record the dedupe state even if the emission was dropped.
        events.clear();
        inner.refresh_app_state(true);
        assert_eq!(events.order(), vec!["app-active"]);
        inner.refresh_app_state(false);
        assert_eq!(
            events.order(),
            vec!["app-active"],
            "non-forced refresh remains deduped"
        );

        // The listener-attach replay is forced and resends active past dedupe.
        inner.refresh_app_state(true);
        assert_eq!(events.order(), vec!["app-active", "app-active"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn early_resume_then_background_sequence_fails_closed() {
        let (dir, inner, _clock, events) = imported_core("early-resume-background");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("resume");
        inner.on_native_app_lifecycle("background");
        {
            let state = lock(&inner.app_lifecycle);
            assert!(state.native_observed);
            assert!(!state.native_foreground);
            assert_eq!(state.foreground_authorized, None);
        }
        events.clear();
        inner.refresh_app_state(true);
        assert_eq!(events.order(), vec!["app-background"]);
        inner.refresh_app_state(false);
        assert_eq!(
            events.order(),
            vec!["app-background"],
            "a later non-forced refresh cannot revive active"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tauri_lifecycle_channel_keeps_lock_decision_but_never_emits_app_state() {
        let (dir, inner, _clock, events) = imported_core("tauri-not-authority");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_backgrounded(0);
        let elapsed = inner
            .on_foregrounded(DEFAULT_HARD_LOCK_MS)
            .expect("background interval");
        let generation = inner.begin_resume_decision();
        inner.apply_resume_tracked(elapsed, generation, false);
        assert_eq!(events.order(), vec!["app-locked"]);
        assert_eq!(events.app_active.load(Ordering::SeqCst), 0);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_state_refreshes_on_lock_unlock_and_soft_lock_clear_without_duplicates() {
        let (dir, inner, _clock, events) = imported_core("native-refresh");
        let inner = Arc::new(inner);
        events.clear();
        inner.on_native_app_lifecycle("resume");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 0);
        inner.unlock(PASSWORD).expect("unlock");
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        inner.soft_locked.store(true, Ordering::SeqCst);
        inner.clear_soft_lock();
        assert_eq!(events.app_active.load(Ordering::SeqCst), 1);
        assert_eq!(events.app_background.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_threshold_is_one_hour() {
        assert_eq!(DEFAULT_HARD_LOCK_MS, 3_600_000);
        assert!(elapsed_after(60) >= DEFAULT_HARD_LOCK_MS);
        assert!(elapsed_after(59) < DEFAULT_HARD_LOCK_MS);
    }

    #[test]
    fn soft_lock_threshold_is_two_minutes() {
        assert_eq!(SOFT_LOCK_AFTER_MS, 120_000);
        assert!(elapsed_after(2) >= SOFT_LOCK_AFTER_MS);
        assert!(elapsed_after(1) < SOFT_LOCK_AFTER_MS);
    }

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

    #[test]
    fn logout_clears_only_received_media() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let gate = Arc::new(StorageGate::new(temp_dir("logout-cleanup")));
        // Drain anything an earlier test on this thread left behind.
        let _ = take_current_thread();

        cleanup_after_logout(&gate);

        assert_eq!(
            take_current_thread(),
            vec![CleanupKind::Received],
            "logout must keep drafts and clear only received copies"
        );
    }

    #[test]
    fn lock_clears_drafts_and_received_media() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let gate = Arc::new(StorageGate::new(temp_dir("lock-cleanup")));
        let _ = take_current_thread();

        cleanup_on_lock(&gate);

        assert_eq!(
            take_current_thread(),
            vec![CleanupKind::All],
            "lock must still wipe drafts and received copies"
        );
    }

    #[test]
    fn lock_and_logout_cleanup_skip_while_the_fence_is_busy() {
        use crate::media::test_recording::take_current_thread;
        let gate = Arc::new(StorageGate::new(temp_dir("cleanup-busy")));
        let _ = take_current_thread();

        // A read holder on this thread makes the write side unavailable
        // without waiting: both lock and logout cleanups must skip.
        let read = gate.read().expect("read guard");
        cleanup_on_lock(&gate);
        cleanup_after_logout(&gate);
        drop(read);

        assert!(
            take_current_thread().is_empty(),
            "a busy fence skips the shell cleanup instead of deleting under it"
        );
    }

    #[test]
    fn exit_cleanup_skips_while_the_fence_is_busy() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let (inner, _clock, _events) = test_core_ports(temp_dir("exit-busy"));
        let _ = take_current_thread();

        let read = inner.gate.read().expect("read guard");
        inner.exit_cleanup();
        drop(read);
        assert!(
            take_current_thread().is_empty(),
            "a busy fence skips the exit pass"
        );

        inner.exit_cleanup();
        assert_eq!(take_current_thread(), vec![CleanupKind::All]);
    }

    #[test]
    fn media_cleanup_temp_takes_the_storage_lease_first() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let (inner, _clock, _events) = test_core_ports(temp_dir("temp-lease"));
        let _ = take_current_thread();

        let read = inner.gate.read().expect("read guard");
        let busy = inner.media_cleanup_temp();
        drop(read);
        assert!(busy.is_err(), "the write side refuses while a reader lives");
        assert!(
            take_current_thread().is_empty(),
            "no draft deletion runs before the lease"
        );

        let _ = inner.media_cleanup_temp();
        assert_eq!(
            take_current_thread(),
            vec![CleanupKind::Temp],
            "with the fence free the command reaches the draft cleanup"
        );
    }

    #[test]
    fn startup_draft_sweep_clears_drafts_and_takes_the_lease() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let (inner, _clock, _events) = test_core_ports(temp_dir("startup-drafts"));
        let _ = take_current_thread();

        let read = inner.gate.read().expect("read guard");
        inner.cleanup_drafts_on_startup();
        drop(read);
        assert!(
            take_current_thread().is_empty(),
            "a busy fence skips the startup draft sweep"
        );

        inner.cleanup_drafts_on_startup();
        assert_eq!(
            take_current_thread(),
            vec![CleanupKind::Temp],
            "with the fence free the sweep clears drafts"
        );
    }

    #[test]
    fn a_latched_gate_refuses_the_messaging_build() {
        let inner = test_core(temp_dir("latched-build"));
        {
            let lease = inner.gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }

        // `MessagingService` has no `Debug`, so the assertion goes through
        // `Option`: `.err()` then `expect` keeps the same failure message.
        let error = inner
            .messaging_with_origin(ReadyOrigin::Unlock)
            .err()
            .expect("a latched gate must refuse every build");

        assert_eq!(error.code, ErrorCode::Internal);
    }

    #[test]
    fn a_failed_take_commit_removes_the_staging_file_and_clears_the_state() {
        let (inner, _clock, _events) = test_core_ports(temp_dir("record-commit"));
        let drafts = inner.media_drafts().expect("drafts");
        std::fs::create_dir_all(&drafts).expect("create drafts");
        let staged = drafts.join("stage-test.part");
        std::fs::write(&staged, b"aac").expect("write");
        let epoch = crate::media::capture_storage_epoch(&inner.gate).expect("epoch");
        *inner
            .record_epoch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((epoch, staged.clone()));

        // The host bridge cannot record; the stop path must still fail closed
        // and drop the take instead of leaving staging behind.
        assert!(inner.media_record_stop().is_err());
        assert!(!staged.exists(), "the take is removed");
        assert!(
            inner
                .record_epoch
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_none(),
            "a repeated stop cannot reuse the staging path"
        );
    }

    #[test]
    fn a_take_whose_epoch_moved_never_reaches_drafts() {
        // A lock or erase lands while the recorder runs (the recorder holds no
        // lease): the stop commit must discard the take and leave no draft.
        let root = temp_dir("record-race");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let drafts = root.join("drafts");
        std::fs::create_dir_all(&drafts).expect("create drafts");
        let staged = drafts.join("stage-race.part");
        std::fs::write(&staged, b"aac").expect("write");
        let expected = crate::media::capture_storage_epoch(&gate).expect("epoch");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
        }
        let target = drafts.join("voice-1.m4a");

        assert!(
            crate::media::commit_staged_existing(&gate, &drafts, expected, &staged, &target)
                .is_err(),
            "a moved epoch refuses the commit"
        );
        assert!(!staged.exists(), "the staging file is removed");
        assert!(!target.exists(), "no draft appears");
    }

    #[test]
    fn fail_closed_guard_answers_locked_while_erase_is_latched() {
        use crate::media::test_recording::take_current_thread;
        let (inner, _clock, _events) = test_core_ports(temp_dir("guard-latch"));
        let state = CoreState {
            inner: Arc::new(inner),
        };
        {
            let lease = state.inner.gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }
        let _ = take_current_thread();

        let error = state
            .guard_unlocked(Ok::<(), CommandError>(()))
            .expect_err("a latched gate fails closed");

        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(
            take_current_thread().is_empty(),
            "the erase owns the deletion segment; the guard must not delete"
        );
    }

    fn download_response(media_id: &str, mime: &str, handle: &str) -> MediaDownloadResponse {
        MediaDownloadResponse {
            task_id: "task".into(),
            media_id: media_id.into(),
            meta: MediaMeta {
                kind: MediaKind::Image,
                mime: mime.into(),
                plaintext_size: 3,
                duration_ms: None,
                width: None,
                height: None,
            },
            payload: MediaPayload::Handle {
                handle: handle.into(),
            },
            ciphertext_size: 16,
            ciphertext_sha256: "0".repeat(64),
            plaintext_sha256: None,
            expires_at: 0,
        }
    }

    #[test]
    fn adopt_discards_when_the_epoch_moved() {
        let root = temp_dir("adopt-epoch");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"plain").expect("stage file");
        let started = crate::media::capture_storage_epoch(&gate).expect("epoch");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
        }
        let received = root.join("received");

        let outcome = CoreState::adopt_downloaded(
            download_response("media-1", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            started,
            |_, _| Ok(()),
        );

        assert!(outcome.is_err(), "an epoch mismatch abandons the adoption");
        assert_eq!(outcome.unwrap_err().code, ErrorCode::Internal);
        assert!(!received.exists(), "the subtree is never recreated");
        assert!(!source.exists(), "the staging file is removed on failure");
        let _ = std::fs::remove_dir_all(&root);

        // A previously existing target is also removed on epoch mismatch; the
        // already-existing received directory stays.
        let root = temp_dir("adopt-epoch-target");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"new").expect("stage file");
        let started = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let target = received.join("received-media-1.jpg");
        std::fs::write(&target, b"old").unwrap();
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
        }
        let outcome = CoreState::adopt_downloaded(
            download_response("media-1", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            started,
            |_, _| Ok(()),
        );
        assert_eq!(outcome.expect_err("epoch mismatch").code, ErrorCode::Internal);
        assert!(!source.exists(), "staging removed on epoch mismatch");
        assert!(!target.exists(), "existing target removed on epoch mismatch");
        assert!(received.exists(), "the existing received dir is not removed");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopt_closed_gate_removes_source_and_existing_target_without_creating_received() {
        // No prior received dir: gate.read failure must not create it.
        let root = temp_dir("adopt-gate-closed");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"new").expect("stage file");
        let started = crate::media::capture_storage_epoch(&gate).expect("epoch");
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }
        let received = root.join("received");
        let outcome = CoreState::adopt_downloaded(
            download_response("media-1", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            started,
            |_, _| Ok(()),
        );
        assert_eq!(outcome.expect_err("closed gate").code, ErrorCode::Internal);
        assert!(!source.exists(), "staging removed on closed gate");
        assert!(!received.exists(), "closed gate creates no received dir");
        let _ = std::fs::remove_dir_all(&root);

        // Existing target: closed gate removes it while keeping the dir.
        let root = temp_dir("adopt-gate-closed-target");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let source = root.join("kernel-handle.bin");
        std::fs::write(&source, b"new").expect("stage file");
        let started = crate::media::capture_storage_epoch(&gate).expect("epoch");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let target = received.join("received-media-1.jpg");
        std::fs::write(&target, b"old").unwrap();
        {
            let lease = gate.maintenance_lease().expect("lease");
            lease.set_erase_latched();
        }
        let outcome = CoreState::adopt_downloaded(
            download_response("media-1", "image/jpeg", source.to_str().expect("path")),
            received.clone(),
            &gate,
            started,
            |_, _| Ok(()),
        );
        assert_eq!(outcome.expect_err("closed gate").code, ErrorCode::Internal);
        assert!(!source.exists(), "staging removed on closed gate");
        assert!(!target.exists(), "existing target removed on closed gate");
        assert!(received.exists(), "existing received dir stays");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn password_unlock_builds_messaging_and_opens_the_gate() {
        let (_dir, inner, _clock, _events) = imported_core("unlock-build");
        // Import builds readiness only: onboarding stays offline.
        assert!(!inner
            .session_arc()
            .expect("session")
            .network_gate()
            .is_enabled());
        // The lock closes the generation's database; unlock must rebuild it.
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");

        let status = inner.unlock(PASSWORD).expect("unlock");

        assert!(matches!(status.state, VaultState::Unlocked));
        assert!(
            inner
                .session_arc()
                .expect("session")
                .network_gate()
                .is_enabled(),
            "the same blocking task opens the gate after the build"
        );
        let service = lock(&inner.messaging)
            .as_ref()
            .map(Arc::clone)
            .expect("unlock built the service");
        assert!(service.db().is_open());
    }

    #[test]
    fn init_validation_rejects_bad_input() {
        assert!(validate_init("zh-Hans-CN", "0.1.0").is_ok());
        assert!(validate_init("", "0.1.0").is_err());
        assert!(validate_init("en US", "0.1.0").is_err());
        assert!(validate_init("en-US", "").is_err());
        assert!(validate_init("en-US", "0.1.0\n").is_err());
    }

    #[test]
    fn external_urls_allow_only_http_https_and_mailto() {
        for url in [
            "https://example.com/a?b=1",
            "http://example.com",
            "HTTPS://EXAMPLE.COM",
            "mailto:support@example.com",
        ] {
            assert!(external_url_allowed(url), "{url} should open");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "intent://scan/#Intent;end",
            "market://details?id=x",
            "content://media/1",
            "https:example.com",
            "https://",
            "HTTP://",
            "mailto:",
            "mailto: ",
            "support@example.com",
            "",
            " https://example.com",
            "https://exa mple.com",
        ] {
            assert!(!external_url_allowed(url), "{url} must be rejected");
        }
    }

    #[test]
    fn open_external_maps_rejection_and_platform_failure() {
        let dir = temp_dir("core-open-external");
        let state = CoreState {
            inner: Arc::new(test_core(dir.clone())),
        };
        // An invalid scheme fails before the platform call: the host stub
        // answers Ok(false), so a touched platform would surface as INTERNAL.
        let error = state
            .open_external("javascript:alert(1)".to_string())
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        // An allowed scheme on the host stub reports "nothing opened".
        let error = state
            .open_external("https://example.com".to_string())
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terms_commands_pass_status_and_validate_the_version() {
        use keel_contracts::terms::TERMS_VERSION;

        let dir = temp_dir("core-terms");
        let state = CoreState {
            inner: Arc::new(test_core(dir.clone())),
        };
        // No vault and no record: unaccepted, and nothing was written.
        let status = state.terms_status().expect("status");
        assert_eq!(status.current_version, TERMS_VERSION);
        assert_eq!(status.accepted_version, None);
        assert!(!dir.join(TERMS_FILE).exists());

        let error = state
            .terms_accept(TermsAcceptRequest {
                version: TERMS_VERSION + 1,
                digest: None,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);

        let accepted = state
            .terms_accept(TermsAcceptRequest {
                version: TERMS_VERSION,
                digest: None,
            })
            .expect("accept");
        assert_eq!(accepted.accepted_version, Some(TERMS_VERSION));

        // The record persists for the next process.
        let reopened = TermsStore::open(dir.join(TERMS_FILE)).expect("reopen");
        assert_eq!(
            reopened.status(false, 0).accepted_version,
            Some(TERMS_VERSION)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn terms_accept_write_failure_is_internal_and_changes_nothing() {
        use keel_contracts::terms::TERMS_VERSION;

        let dir = temp_dir("core-terms-ro");
        let state = CoreState {
            inner: Arc::new(test_core(dir.clone())),
        };
        // Root-proof failure injection: terms.json is a directory, so the
        // atomic rename in persist_record fails with EISDIR even
        // under root (a read-only parent directory would not).
        let blocked = dir.join(TERMS_FILE);
        std::fs::create_dir(&blocked).unwrap();

        // Build the store while the path is already not a readable file; an
        // unreadable record opens as "not accepted".
        state.terms_status().expect("status");

        let error = state
            .terms_accept(TermsAcceptRequest {
                version: TERMS_VERSION,
                digest: None,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);

        // The failed write left no record in memory or on disk; the blocking
        // directory is untouched.
        assert_eq!(state.terms_status().expect("status").accepted_version, None);
        assert!(blocked.is_dir());
        // Filesystem snapshot: the atomic-replace temp file was cleaned up
        // (checked before any re-open, since `TermsStore::open` sweeps stale
        // temps itself), and the production read path still reports "not
        // accepted" for the planted directory.
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(".terms-") && name.ends_with(".tmp"))
            })
            .count();
        assert_eq!(leftovers, 0, "atomic-replace temp file left behind");
        let reopened = TermsStore::open(dir.join(TERMS_FILE)).expect("reopen");
        assert_eq!(reopened.status(false, 0).accepted_version, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erasing_account_data_keeps_the_terms_record() {
        use keel_contracts::terms::TERMS_VERSION;

        let (dir, inner, _clock, _events) = imported_core("account-erase-terms");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state
            .terms_accept(TermsAcceptRequest {
                version: TERMS_VERSION,
                digest: None,
            })
            .expect("accept");
        assert!(dir.join(TERMS_FILE).exists());

        // The acceptance is install-level: wiping the account must not force
        // the same user to consent again on the next vault.
        state.inner.erase_local_data().expect("erase");
        assert!(
            dir.join(TERMS_FILE).exists(),
            "the terms record outlives an account erase"
        );
        let reopened = TermsStore::open(dir.join(TERMS_FILE)).expect("reopen");
        assert_eq!(
            reopened.status(false, 0).accepted_version,
            Some(TERMS_VERSION)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn monotonic_clock_never_goes_back() {
        let first = monotonic_ms();
        let second = monotonic_ms();
        assert!(second >= first);
    }

    #[test]
    fn clipboard_never_clears_on_a_stale_or_empty_marker() {
        let state = CoreState {
            inner: Arc::new(test_core(temp_dir("clipboard-mark"))),
        };
        assert_eq!(state.clipboard_mark().expect("mark"), "");
        // An empty mark is refused before the platform is consulted at all.
        assert!(!state.clipboard_clear_if_unchanged("").expect("empty mark"));
        // The iOS "unreadable pasteboard" marker is empty-ish traffic too: it
        // must answer a plain false, never an error and never a clear.
        assert!(!state.clipboard_clear_if_unchanged("0").expect("zero mark"));
        // A non-empty stale mark on the host stub answers false without
        // erroring: the stub never clears.
        assert!(!state
            .clipboard_clear_if_unchanged("deadbeef")
            .expect("stale mark"));
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Records emissions without a Tauri runtime.
    #[derive(Default)]
    struct RecordingSink {
        app_locked: Mutex<Vec<VaultLockReason>>,
        soft_locked: AtomicUsize,
        app_active: AtomicUsize,
        app_background: AtomicUsize,
        push_wake: AtomicUsize,
        order: Mutex<Vec<&'static str>>,
    }

    impl RecordingSink {
        fn order(&self) -> Vec<&'static str> {
            lock(&self.order).clone()
        }

        fn clear(&self) {
            lock(&self.app_locked).clear();
            self.soft_locked.store(0, Ordering::SeqCst);
            self.app_active.store(0, Ordering::SeqCst);
            self.app_background.store(0, Ordering::SeqCst);
            self.push_wake.store(0, Ordering::SeqCst);
            lock(&self.order).clear();
        }
    }

    impl EventSink for RecordingSink {
        fn emit_app_locked(&self, payload: AppLockedPayload) {
            lock(&self.app_locked).push(payload.reason);
            lock(&self.order).push("app-locked");
        }

        fn emit_soft_locked(&self, _payload: SoftLockedPayload) {
            self.soft_locked.fetch_add(1, Ordering::SeqCst);
            lock(&self.order).push("soft-locked");
        }

        fn emit_bio_invalidated(&self, _payload: BioInvalidatedPayload) {}

        fn emit_app_active(&self) {
            self.app_active.fetch_add(1, Ordering::SeqCst);
            lock(&self.order).push("app-active");
        }

        fn emit_app_background(&self) {
            self.app_background.fetch_add(1, Ordering::SeqCst);
            lock(&self.order).push("app-background");
        }

        fn emit_push_wake(&self) {
            self.push_wake.fetch_add(1, Ordering::SeqCst);
            lock(&self.order).push("push-wake");
        }
    }

    fn test_core(data_dir: PathBuf) -> CoreInner {
        test_core_ports(data_dir).0
    }

    fn test_core_ports(data_dir: PathBuf) -> (CoreInner, Arc<TestClock>, Arc<RecordingSink>) {
        let clock = Arc::new(TestClock::new(0));
        let events = Arc::new(RecordingSink::default());
        // One fence per data directory, exactly as `lib.rs` creates it before
        // the core; tests build it at the same point.
        let gate = Arc::new(StorageGate::new(data_dir.clone()));
        let mut inner = CoreInner::new(
            Arc::new(AndroidPlatform::new()),
            clock.clone(),
            events.clone(),
            gate,
        );
        inner.data_dir = Ok(data_dir);
        (inner, clock, events)
    }

    fn test_core_without_storage() -> CoreInner {
        let mut inner = test_core(std::env::temp_dir());
        inner.data_dir = Err(PlatformError::new(
            keel_platform::PlatformErrorCode::Internal,
        ));
        inner
    }

    const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const PASSWORD: &str = "eight8888";

    fn phrase_words() -> Vec<String> {
        PHRASE.split(' ').map(str::to_owned).collect()
    }

    #[test]
    fn init_reports_uninitialized_and_clears_crash_leftovers() {
        let dir = temp_dir("core-init");
        let path = dir.join(KEYSTORE_FILE);
        std::fs::write(&path, b"").unwrap();
        let mut tmp = path.as_os_str().to_owned();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, b"partial").unwrap();

        let inner = test_core(dir.clone());
        let response = inner.init("en-US", "0.1.0").unwrap();

        assert!(matches!(response.vault.state, VaultState::Uninitialized));
        assert_eq!(response.contract_version, CONTRACT_VERSION);
        assert!(response.push.enabled, "core_init reports default enabled=true");
        assert_eq!(
            response.push.permission,
            keel_contracts::push::NotificationPermission::Undetermined
        );
        assert!(!response.push.token_available);
        assert!(!path.exists(), "the empty claim must be removed");
        assert!(!tmp.exists(), "the temp file must be removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_after_import_is_not_uninitialized() {
        let dir = temp_dir("init-after-import");
        let inner = test_core(dir.clone());
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Uninitialized
        );

        let address = inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        assert!(!address.address.is_empty());

        // A second init (Activity recreate reloads the WebView) must see the
        // vault the session just created, not a cached absent state.
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Unlocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_rejects_bad_arguments_before_storage() {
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
    fn validate_mnemonic_needs_no_storage() {
        let inner = test_core_without_storage();
        let response = inner
            .validate_mnemonic(&VaultValidateMnemonicRequest {
                words: vec!["abandon".to_string(); 11],
            })
            .unwrap();
        assert_eq!(
            response.reason,
            keel_contracts::vault::MnemonicValidationReason::WordCount
        );
    }

    #[test]
    fn preview_then_commit_creates_vault() {
        let dir = temp_dir("commit");
        let inner = test_core(dir.clone());
        let preview = inner.begin_preview().unwrap();
        assert!(inner.preview_active.load(Ordering::SeqCst));

        let confirm = [0u8, 1, 2]
            .into_iter()
            .map(|index| keel_contracts::vault::MnemonicConfirmation {
                index,
                word: preview.words[usize::from(index)].clone(),
            })
            .collect();
        let address = inner
            .commit(VaultCommitRequest {
                confirm,
                password: PASSWORD.to_string(),
            })
            .unwrap();

        assert!(!address.address.is_empty());
        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert_eq!(inner.vault_status().unwrap().state, VaultState::Unlocked);
        // The device path that used to regress: a WebView reload after an
        // Activity recreate calls init again.
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Unlocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_env_maps_platform_facts_without_faking_them() {
        let env = AndroidSessionEnv {
            platform: Arc::new(AndroidPlatform::new()),
        };
        assert_eq!(
            env.biometric(),
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        );
        assert!(env.push_state().enabled, "new install defaults enabled=true");
        assert_eq!(
            env.push_state().permission,
            keel_contracts::push::NotificationPermission::Undetermined
        );
        assert!(!env.push_state().token_available);
        // The host stub has no keychain, so deletion must report failure
        // rather than a false success.
        assert!(!env.delete_biometric("ignored"));

        // Pin the mapping helpers the env relies on, not just the stub values.
        assert_eq!(
            map_biometric(BioStatus::Available { strong: true }),
            (BiometricAvailability::Available, true)
        );
        assert_eq!(
            map_biometric(BioStatus::NotEnrolled),
            (BiometricAvailability::NotEnrolled, false)
        );
        let denied = map_push_state(PushStatus {
            enabled: true,
            permission: PushPermission::Denied,
            token_available: false,
        });
        assert!(denied.enabled);
        assert_eq!(
            denied.permission,
            keel_contracts::push::NotificationPermission::Denied
        );
    }

    fn push_core(name: &str) -> (PathBuf, Arc<AndroidPlatform>, CoreState) {
        let dir = temp_dir(name);
        let platform = Arc::new(AndroidPlatform::new());
        let clock = Arc::new(TestClock::new(0));
        let events = Arc::new(RecordingSink::default());
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let mut inner = CoreInner::new(platform.clone(), clock, events, gate);
        inner.data_dir = Ok(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state
            .inner
            .messaging_events
            .set_core(Arc::downgrade(&state.inner));
        (dir, platform, state)
    }

    #[test]
    fn push_registrar_stub_tracks_permission_intent_and_token() {
        let platform = AndroidPlatform::new();
        let status = PushRegistrar::status(&platform);
        assert!(status.enabled, "new install defaults enabled=true");
        assert_eq!(status.permission, PushPermission::Undetermined);
        assert!(!status.token_available);

        platform.set_push_permission_for_test(PushPermission::Denied);
        let denied = tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, true))
            .expect_err("denied permission must fail");
        assert_eq!(denied.code(), PlatformErrorCode::NotificationDenied);
        // Denial is not an app-level close: the intent stays enabled.
        let status = PushRegistrar::status(&platform);
        assert!(status.enabled);
        assert_eq!(status.permission, PushPermission::Denied);

        platform.set_push_permission_for_test(PushPermission::Granted);
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, true))
            .expect("granted permission enables");
        let status = PushRegistrar::status(&platform);
        assert!(status.enabled);
        assert_eq!(status.permission, PushPermission::Granted);
        assert!(!status.token_available);

        platform.set_push_token_for_test(Some("synthetic-stub-token"));
        assert!(PushRegistrar::status(&platform).token_available);

        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, false))
            .expect("disabling persists intent");
        let status = PushRegistrar::status(&platform);
        assert!(!status.enabled);
        assert_eq!(status.permission, PushPermission::Granted);
        // Disabling neither revokes the OS permission nor drops the token:
        // the token stays available for the unregister request.
        assert!(status.token_available);
        let token = PushRegistrar::current_token(&platform).expect("token retained");
        assert_eq!(token.as_str(), "synthetic-stub-token");

        // Erase/wipe reset clears the explicit off marker back to default true
        // without touching permission or token.
        platform.reset_push_intent().expect("reset intent");
        let reset = PushRegistrar::status(&platform);
        assert!(reset.enabled, "reset returns to default enabled=true");
        assert_eq!(reset.permission, PushPermission::Granted);
        assert!(reset.token_available);

        // Explicit re-enable from Disabled requests permission but stays
        // Disabled on denial; a granted prompt writes Enabled.
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, false))
            .expect("disable again");
        platform.set_push_permission_for_test(PushPermission::Denied);
        let denied = tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, true))
            .expect_err("denied re-enable");
        assert_eq!(denied.code(), PlatformErrorCode::NotificationDenied);
        let status = PushRegistrar::status(&platform);
        assert!(
            !status.enabled,
            "denied re-enable keeps explicit Disabled"
        );
        assert!(
            status.token_available,
            "OS token stays readable for unregister while denied/disabled"
        );
        platform.set_push_permission_for_test(PushPermission::Granted);
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&platform, true))
            .expect("granted re-enable");
        assert!(PushRegistrar::status(&platform).enabled);
        assert_eq!(
            platform.push_set_enabled_calls(),
            vec![true, true, false, false, true, true]
        );
    }

    #[test]
    fn push_set_enabled_requires_open_network_gate_when_enabling() {
        let (dir, platform, state) = push_core("push-network-gate");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-gated-token"));
        assert!(
            !state
                .inner
                .session()
                .expect("session")
                .network_enabled(),
            "import leaves the network gate closed"
        );

        let before = state.push_state();
        assert!(before.enabled, "new vault defaults enabled=true");
        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("closed gate rejects enable");
        assert_eq!(error.code, ErrorCode::Network);
        assert!(platform.push_set_enabled_calls().is_empty());
        let after = state.push_state();
        assert_eq!(after.enabled, before.enabled, "closed gate keeps intent");
        assert!(after.enabled);
        assert_eq!(after.permission, before.permission);
        assert_eq!(after.token_available, before.token_available);

        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        let enabled = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect("open gate enables");
        assert!(enabled.enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![true]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_set_enabled_requires_unlocked_vault_and_maps_denied() {
        let (dir, platform, state) = push_core("push-gate");
        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("uninitialized vault is not unlocked");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(platform.push_set_enabled_calls().is_empty());
        assert!(state.push_state().enabled, "default intent is true");

        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        platform.set_push_permission_for_test(PushPermission::Denied);
        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("denied permission");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        assert!(
            state.push_state().enabled,
            "OS denial must not flip the app-level intent"
        );
        assert_eq!(
            state.push_state().permission,
            keel_contracts::push::NotificationPermission::Denied
        );

        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-core-token"));
        let enabled = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect("enabled while unlocked");
        assert!(enabled.enabled);
        assert!(enabled.token_available);
        assert_eq!(platform.push_set_enabled_calls(), vec![true, true]);

        // Locking closes the command gate for both directions without touching
        // the platform intent or token.
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        let error = tauri::async_runtime::block_on(state.set_push_enabled(false))
            .expect_err("locked vault cannot change push intent");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(state.push_state().enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![true, true]);

        state
            .inner
            .session()
            .expect("session")
            .unlock(PASSWORD)
            .expect("unlock");
        assert!(
            !state
                .inner
                .session()
                .expect("session")
                .network_enabled(),
            "unlock alone leaves the gate closed"
        );
        let disabled = tauri::async_runtime::block_on(state.set_push_enabled(false))
            .expect("disable through platform");
        assert!(!disabled.enabled);
        assert!(disabled.token_available);
        assert_eq!(platform.push_set_enabled_calls(), vec![true, true, false]);

        // An explicit user re-enable from Disabled requests permission but
        // stays Disabled on denial; a granted prompt writes Enabled.
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        platform.set_push_permission_for_test(PushPermission::Denied);
        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("denied re-enable");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        assert!(
            !state.push_state().enabled,
            "denied re-enable keeps explicit Disabled"
        );
        assert_eq!(platform.push_set_enabled_calls(), vec![true, true, false, true]);
        platform.set_push_permission_for_test(PushPermission::Granted);
        assert!(
            tauri::async_runtime::block_on(state.set_push_enabled(true))
                .expect("granted re-enable")
                .enabled
        );
        assert_eq!(
            platform.push_set_enabled_calls(),
            vec![true, true, false, true, true]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_env_exposes_push_registration_and_maps_platform_errors() {
        let platform = Arc::new(AndroidPlatform::new());
        let env = AndroidSessionEnv {
            platform: Arc::clone(&platform),
        };
        assert!(env.push_registration().is_none());
        let initial = env.push_state();
        assert!(initial.enabled, "new install defaults enabled=true");
        assert_eq!(
            initial.permission,
            keel_contracts::push::NotificationPermission::Undetermined
        );
        assert!(!initial.token_available);

        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-env-token"));
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*platform, true))
            .expect("enable");
        let registration = env.push_registration().expect("registration");
        assert_eq!(registration.platform, PushPlatform::Android);
        assert_eq!(registration.token.as_str(), "synthetic-env-token");

        // Disabled intent keeps the OS token readable for unregister retries,
        // and no public state/debug output exposes the token.
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*platform, false))
            .expect("disable");
        assert!(env.push_registration().is_some());
        assert!(!format!("{:?}", env.push_state()).contains("synthetic-env-token"));

        platform.set_push_permission_for_test(PushPermission::Denied);
        let error = tauri::async_runtime::block_on(env.push_set_enabled(true))
            .expect_err("denied permission maps");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        assert!(
            !env.push_state().enabled,
            "denied re-enable from Disabled keeps the explicit off state"
        );
        assert_eq!(
            env.push_state().permission,
            keel_contracts::push::NotificationPermission::Denied
        );
        platform.set_push_permission_for_test(PushPermission::Granted);
        tauri::async_runtime::block_on(env.push_set_enabled(true)).expect("granted enables");
        assert!(env.push_state().enabled);
    }

    #[test]
    fn account_erase_resets_the_persisted_push_intent() {
        let (dir, platform, state) = push_core("push-erase");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-erase-token"));
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        let enabled = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect("enable before erase");
        assert!(enabled.enabled);

        // Foreground/token-refresh hooks are internal and never surface the
        // token; the gate is open here so this also exercises the sync path
        // with no logged-in session (no HTTP request can be made).
        tauri::async_runtime::block_on(state.on_push_token_refreshed());

        let disabled = tauri::async_runtime::block_on(state.set_push_enabled(false))
            .expect("explicit off before erase");
        assert!(!disabled.enabled);

        state.inner.erase_local_data().expect("erase");
        let state_after = state.push_state();
        assert!(
            state_after.enabled,
            "erase clears explicit off and returns to default enabled=true"
        );
        assert_eq!(
            state_after.permission,
            keel_contracts::push::NotificationPermission::Granted,
            "erase does not revoke the OS permission"
        );
        assert!(state_after.token_available, "erase keeps the OS token");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_resets_the_persisted_push_intent() {
        const DURESS: &str = "duress12345";
        let (dir, platform, state) = push_core("push-duress");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        state
            .inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-duress-token"));
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        assert!(
            tauri::async_runtime::block_on(state.set_push_enabled(true))
                .expect("enable")
                .enabled
        );
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*platform, false))
            .expect("explicit off before wipe");
        assert!(!state.push_state().enabled);

        let error = state.inner.unlock(DURESS).expect_err("duress wipe");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        let after = state.push_state();
        assert!(
            after.enabled,
            "duress wipe clears explicit off and returns to default enabled=true"
        );
        assert_eq!(
            after.permission,
            keel_contracts::push::NotificationPermission::Granted,
            "duress wipe does not revoke the OS permission"
        );
        assert!(after.token_available, "duress wipe keeps the OS token");
        assert_eq!(
            platform.push_set_enabled_calls(),
            vec![true, false],
            "duress wipe neither prompts nor registers/unregisters via set_enabled"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_resets_the_push_intent_when_the_keystore_is_absent() {
        let (dir, platform, state) = push_core("push-residual");
        std::fs::write(
            dir.join("push-state.json"),
            r#"{"pendingUnregister":true,"registered":true}"#,
        )
        .expect("seed push state");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-residual-token"));
        tauri::async_runtime::block_on(PushRegistrar::set_enabled(&*platform, false))
            .expect("explicit off before interrupted erase");
        assert!(!state.push_state().enabled);
        std::fs::remove_file(dir.join(KEYSTORE_FILE)).expect("simulate interrupted erase");

        state.inner.cleanup_residual_account_data();
        let after = state.push_state();
        assert!(
            after.enabled,
            "residual cleanup clears explicit off and restores default enabled=true"
        );
        assert_eq!(
            after.permission,
            keel_contracts::push::NotificationPermission::Granted
        );
        assert!(after.token_available);
        assert_eq!(
            platform.push_set_enabled_calls(),
            vec![false],
            "residual cleanup neither prompts nor registers through set_enabled"
        );
        let push_state = std::fs::read_to_string(dir.join("push-state.json"))
            .expect("kernel push state persisted");
        assert!(
            push_state.contains(r#""pendingUnregister":false"#)
                && push_state.contains(r#""registered":false"#),
            "residual cleanup clears kernel pending/registered markers: {push_state}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_reconcile_keeps_intent_on_permission_loss_and_explicit_off() {
        let (dir, platform, state) = push_core("push-reconcile");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-reconcile-token"));
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        assert!(
            tauri::async_runtime::block_on(state.set_push_enabled(true))
                .expect("enable")
                .enabled
        );

        // OS permission loss never flips enabled or calls set_enabled(false).
        platform.set_push_permission_for_test(PushPermission::Denied);
        tauri::async_runtime::block_on(state.inner.reconcile_push_foreground());
        let after_loss = state.push_state();
        assert!(after_loss.enabled, "permission loss keeps intent enabled");
        assert_eq!(
            after_loss.permission,
            keel_contracts::push::NotificationPermission::Denied
        );
        assert_eq!(platform.push_set_enabled_calls(), vec![true]);

        // Permission recovery stays enabled and does not prompt/register via
        // the platform set_enabled entry.
        platform.set_push_permission_for_test(PushPermission::Granted);
        tauri::async_runtime::block_on(state.inner.reconcile_push_foreground());
        assert!(state.push_state().enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![true]);

        // An explicit user off is never auto-flipped by foreground reconcile.
        let disabled = tauri::async_runtime::block_on(state.set_push_enabled(false))
            .expect("explicit off");
        assert!(!disabled.enabled);
        tauri::async_runtime::block_on(state.inner.reconcile_push_foreground());
        assert!(!state.push_state().enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![true, false]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn push_test_login(h: &Nl2Harness) -> String {
        let address = h
            .state
            .inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        h.state.inner.network_enable().expect("network gate");
        nl2_push_login(&h.http, &address);
        let status = tauri::async_runtime::block_on(h.state.session_login()).expect("login");
        assert!(status.logged_in);
        address
    }

    fn push_requests_of(http: &MockHttp) -> Vec<String> {
        http.requests()
            .into_iter()
            .filter(|request| request.url.ends_with("/v1/devices/push"))
            .map(|request| {
                String::from_utf8_lossy(request.body.as_deref().unwrap_or(&[])).into_owned()
            })
            .collect()
    }

    fn ok_push_response() -> HttpResponse {
        HttpResponse {
            status: 200,
            body: br#"{"ok":true}"#.to_vec(),
            retry_after_ms: None,
        }
    }

    #[test]
    fn network_enable_does_not_wait_for_push_sync() {
        let h = nl2_import("push-network-enable-async");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);
        push_test_login(&h);
        platform.set_push_token_for_test(Some("synthetic-async-token"));

        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_http = Arc::clone(&gate);
        h.http.push_fn(move |request| {
            let body = String::from_utf8_lossy(request.body.as_deref().unwrap_or(&[]));
            assert!(body.contains(r#""enabled":true"#), "push body: {body}");
            let (lock, wake) = &*gate_for_http;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = wake.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            ok_push_response()
        });

        let release_gate = || {
            let (lock, wake) = &*gate;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.1 = true;
            wake.notify_all();
        };
        let started = Instant::now();
        let (tx, rx) = std::sync::mpsc::channel();
        let enable_state = h.state.clone();
        let enable_thread = std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(enable_state.network_enable());
            let _ = tx.send(result);
        });
        let response = match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(result) => result.expect("enable"),
            Err(_) => {
                release_gate();
                let _ = enable_thread.join();
                panic!("network_enable waited for the background push sync");
            }
        };
        let elapsed = started.elapsed();
        assert!(response.enabled);
        assert!(
            elapsed < Duration::from_secs(1),
            "network_enable must return without awaiting push sync, took {elapsed:?}"
        );
        enable_thread.join().expect("enable thread");

        let entered = nl2_wait_until(Duration::from_secs(1), || {
            let (lock, _) = &*gate;
            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).0
        });
        if !entered {
            release_gate();
            panic!("background push sync should have started");
        }
        release_gate();
        let persisted = nl2_wait_until(Duration::from_secs(2), || {
            std::fs::read_to_string(h.dir.join("push-state.json"))
                .map(|text| text.contains(r#""registered":true"#))
                .unwrap_or(false)
        });
        assert!(persisted, "background push sync should complete");
        let bodies = push_requests_of(&h.http);
        assert_eq!(bodies.len(), 1);
        assert!(bodies[0].contains("synthetic-async-token"));
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn explicit_disable_wins_over_in_flight_push_permission_prompt() {
        let h = nl2_import("push-disable-prompt-race");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);
        push_test_login(&h);
        platform.set_push_token_for_test(Some("synthetic-race-token"));
        platform.set_push_permission_for_test(PushPermission::Undetermined);

        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_hook = Arc::clone(&gate);
        platform.set_push_set_enabled_hook_for_test(Some(Arc::new(move |enabled| {
            if !enabled {
                return;
            }
            let (lock, wake) = &*gate_for_hook;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = wake.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        })));
        // The unregister request from the explicit close.
        h.http.push(200, br#"{"ok":true}"#.to_vec());

        let enable_state = h.state.clone();
        let enable_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(enable_state.set_push_enabled(true))
        });
        let entered = nl2_wait_until(Duration::from_secs(1), || {
            let (lock, _) = &*gate;
            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).0
        });
        assert!(entered, "enable should enter the permission prompt");

        let disable_result = tauri::async_runtime::block_on(h.state.set_push_enabled(false));
        let disabled_while_prompt_open = disable_result
            .as_ref()
            .is_ok_and(|state| !state.enabled)
            && !h.state.push_state().enabled;

        {
            let (lock, wake) = &*gate;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.1 = true;
            wake.notify_all();
        }
        let late = enable_thread
            .join()
            .expect("enable thread")
            .expect("late prompt result returns current state");
        platform.set_push_set_enabled_hook_for_test(None);
        let disabled = disable_result.expect("explicit close during prompt");

        assert!(!disabled.enabled, "explicit close must persist Disabled");
        assert!(
            disabled_while_prompt_open,
            "platform intent must stay Disabled while prompt is open"
        );
        assert!(
            !late.enabled,
            "late prompt callback must not revive an explicitly closed toggle"
        );
        assert!(!h.state.push_state().enabled);
        let bodies = push_requests_of(&h.http);
        assert_eq!(bodies.len(), 1, "only the unregister request may leave: {bodies:?}");
        assert!(bodies[0].contains(r#""enabled":false"#));
        assert!(bodies.iter().all(|body| !body.contains(r#""enabled":true"#)));
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn explicit_disable_waits_for_in_flight_auto_push_sync_and_posts_last() {
        let h = nl2_import("push-disable-auto-race");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);
        push_test_login(&h);
        platform.set_push_token_for_test(Some("synthetic-token-2"));

        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_http = Arc::clone(&gate);
        h.http.push_fn(move |request| {
            let body = String::from_utf8_lossy(request.body.as_deref().unwrap_or(&[]));
            assert!(body.contains(r#""enabled":true"#), "push body: {body}");
            let (lock, wake) = &*gate_for_http;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = wake.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            ok_push_response()
        });
        h.http.push(200, br#"{"ok":true}"#.to_vec());

        let refresh_state = h.state.clone();
        let refresh_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(refresh_state.on_push_token_refreshed());
        });
        let entered = nl2_wait_until(Duration::from_secs(1), || {
            let (lock, _) = &*gate;
            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).0
        });
        assert!(entered, "auto token-refresh sync should reach the push request");

        let disable_state = h.state.clone();
        let disable_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(disable_state.set_push_enabled(false))
        });
        std::thread::sleep(Duration::from_millis(100));
        let blocked_bodies = push_requests_of(&h.http);
        let only_auto_in_flight = blocked_bodies.len() == 1
            && blocked_bodies[0].contains(r#""enabled":true"#)
            && platform.push_set_enabled_calls().iter().all(|call| *call);

        {
            let (lock, wake) = &*gate;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.1 = true;
            wake.notify_all();
        }
        refresh_thread.join().expect("refresh thread");
        assert!(
            only_auto_in_flight,
            "explicit close must wait for the in-flight auto sync (observed {blocked_bodies:?})"
        );
        let disabled = disable_thread
            .join()
            .expect("disable thread")
            .expect("explicit close");
        assert!(!disabled.enabled);

        let bodies = push_requests_of(&h.http);
        assert_eq!(
            bodies.len(),
            2,
            "auto registration then explicit unregister, oldest first: {bodies:?}"
        );
        assert!(bodies[0].contains(r#""enabled":true"#));
        assert!(bodies[1].contains(r#""enabled":false"#));
        assert!(bodies.iter().all(|body| body.contains("synthetic-token-2")));
        assert!(!h.state.push_state().enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![true, false]);
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn push_registrar_no_gms_maps_to_push_unavailable_without_token() {
        let (dir, platform, state) = push_core("push-no-gms");
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import unlocks");
        state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        platform.set_push_permission_for_test(PushPermission::Granted);
        platform.set_push_token_for_test(Some("synthetic-no-gms-token"));
        platform.set_push_available_for_test(false);

        let status = PushRegistrar::status(&*platform);
        assert!(status.enabled, "intent stays default true without GMS");
        assert_eq!(status.permission, PushPermission::Granted);
        assert!(!status.token_available, "no GMS reports no usable token");
        assert!(
            PushRegistrar::current_token(&*platform).is_none(),
            "cached token is hidden when the push platform is unavailable"
        );
        assert!(!state.push_state().token_available);

        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("no GMS enable fails closed");
        assert_eq!(error.code, ErrorCode::PushUnavailable);
        assert!(
            platform.push_set_enabled_calls().is_empty(),
            "no platform registration/prompt when unavailable"
        );
        assert!(state.push_state().enabled, "failed enable keeps intent");

        // Undetermined permission also fails closed before any OS prompt when
        // the platform (GMS/Firebase readiness) is unavailable.
        platform.set_push_permission_for_test(PushPermission::Undetermined);
        let error = tauri::async_runtime::block_on(state.set_push_enabled(true))
            .expect_err("no GMS undetermined enable fails closed");
        assert_eq!(error.code, ErrorCode::PushUnavailable);
        assert!(
            platform.push_set_enabled_calls().is_empty(),
            "no prompt/registration when unavailable"
        );

        // Disabling still persists the app-level intent without GMS.
        let disabled = tauri::async_runtime::block_on(state.set_push_enabled(false))
            .expect("disable persists without GMS");
        assert!(!disabled.enabled);
        assert_eq!(platform.push_set_enabled_calls(), vec![false]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_push_token_refresh_syncs_only_when_conditions_hold_and_never_leaks_token() {
        let h = nl2_import("push-native-refresh");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);

        // Gate closed: the native callback path must not send HTTP.
        platform.set_push_token_for_test(Some("synthetic-native-token-0"));
        tauri::async_runtime::block_on(h.state.on_push_token_refreshed());
        assert!(push_requests_of(&h.http).is_empty());

        // Gate open but logged out: still no push HTTP on token refresh.
        h.state
            .inner
            .session()
            .expect("session")
            .network_enable()
            .expect("gate open");
        tauri::async_runtime::block_on(h.state.on_push_token_refreshed());
        assert!(
            push_requests_of(&h.http).is_empty(),
            "logged-out token refresh must not POST"
        );

        // Log in with no token: login sync cannot register yet, so set the
        // token only after login to model a later FCM onNewToken callback.
        platform.set_push_token_for_test(None);
        push_test_login(&h);
        assert!(push_requests_of(&h.http).is_empty());
        platform.set_push_token_for_test(Some("synthetic-native-token-1"));
        h.http.push(200, br#"{"ok":true}"#.to_vec());
        h.state.on_native_push_token_refreshed();
        assert!(
            nl2_wait_until(Duration::from_secs(2), || {
                push_requests_of(&h.http).len() == 1
            }),
            "native token refresh should register once conditions hold"
        );
        let bodies = push_requests_of(&h.http);
        assert!(bodies[0].contains(r#""enabled":true"#));
        assert!(bodies[0].contains("synthetic-native-token-1"));

        // Explicit disable unregisters; a later refresh with a disabled
        // intent must not send enabled=true or register again.
        h.http.push(200, br#"{"ok":true}"#.to_vec());
        let disabled = tauri::async_runtime::block_on(h.state.set_push_enabled(false))
            .expect("explicit disable");
        assert!(!disabled.enabled);
        assert_eq!(push_requests_of(&h.http).len(), 2);
        platform.set_push_token_for_test(Some("synthetic-native-token-2"));
        h.state.on_native_push_token_refreshed();
        std::thread::sleep(Duration::from_millis(120));
        let after_refresh = push_requests_of(&h.http);
        assert_eq!(
            after_refresh.len(),
            2,
            "disabled intent must not sync on token refresh: {after_refresh:?}"
        );
        assert!(after_refresh.iter().all(|body| !body.contains("synthetic-native-token-2")));

        // No public state/debug output or recorded request debug leaks tokens.
        let state_debug = format!("{:?}", h.state.push_state());
        let request_debug = format!("{:?}", h.http.requests());
        for token in [
            "synthetic-native-token-0",
            "synthetic-native-token-1",
            "synthetic-native-token-2",
        ] {
            assert!(!state_debug.contains(token), "state leaked token");
            assert!(!request_debug.contains(token), "request debug leaked token");
        }
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn native_push_wake_buffers_until_first_init_and_emits_empty_payload_once() {
        let dir = temp_dir("push-wake-native");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let state = CoreState { inner };

        // Two cold-start clicks before core_init collapse to one pending wake.
        state.on_native_push_wake();
        state.on_native_push_wake();
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 0);
        assert!(events.order().iter().all(|event| *event != "push-wake"));

        state.inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.push_wake.load(Ordering::SeqCst),
            1,
            "pending wake flushes once after listeners are ready"
        );
        assert_eq!(
            events.order().iter().filter(|event| **event == "push-wake").count(),
            1
        );

        // Live clicks after init emit once each, never replaying the pending
        // one again.
        state.on_native_push_wake();
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 2);
        state.on_native_push_wake();
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 3);
        assert_eq!(
            std::mem::size_of::<PushWakePayload>(),
            0,
            "push-wake payload is empty {{}}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_disable_completed_before_platform_capture_wins_over_late_enable() {
        let h = nl2_import("push-disable-before-capture");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);
        push_test_login(&h);
        platform.set_push_token_for_test(Some("synthetic-b1-token"));
        platform.set_push_permission_for_test(PushPermission::Undetermined);

        // Block the platform enable call before its controller captures a
        // generation; an explicit disable completes in that window.
        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_hook = Arc::clone(&gate);
        platform.set_push_set_enabled_pre_hook_for_test(Some(Arc::new(move |enabled| {
            if !enabled {
                return;
            }
            let (lock, wake) = &*gate_for_hook;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = wake.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        })));
        // The explicit close's kernel unregister request.
        h.http.push(200, br#"{"ok":true}"#.to_vec());

        let enable_state = h.state.clone();
        let enable_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(enable_state.set_push_enabled(true))
        });
        let entered = nl2_wait_until(Duration::from_secs(1), || {
            let (lock, _) = &*gate;
            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).0
        });
        assert!(
            entered,
            "enable should reach the platform before the controller captures generation"
        );

        let disabled = tauri::async_runtime::block_on(h.state.set_push_enabled(false))
            .expect("explicit close before prompt capture");
        assert!(!disabled.enabled);

        {
            let (lock, wake) = &*gate;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.1 = true;
            wake.notify_all();
        }
        let late = enable_thread
            .join()
            .expect("enable thread")
            .expect("late enable returns current state");
        platform.set_push_set_enabled_pre_hook_for_test(None);

        assert!(!late.enabled, "late enable must not revive explicit close");
        assert!(!h.state.push_state().enabled);
        assert!(
            !PushRegistrar::status(&*platform).enabled,
            "platform intent must be forced back to Disabled under push_lock"
        );
        let bodies = push_requests_of(&h.http);
        assert_eq!(
            bodies.len(),
            1,
            "only the kernel disable unregister may leave: {bodies:?}"
        );
        assert!(bodies[0].contains(r#""enabled":false"#));
        assert!(bodies.iter().all(|body| !body.contains(r#""enabled":true"#)));
        let calls = platform.push_set_enabled_calls();
        assert!(
            calls.last() == Some(&false),
            "force-disable must be the final platform action: {calls:?}"
        );
        assert!(
            calls.iter().filter(|call| !**call).count() >= 2,
            "both explicit disable and force-disable must be recorded: {calls:?}"
        );
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn local_account_delete_waits_for_in_flight_push_sync_before_unregister() {
        let h = nl2_import("push-local-erase-lock");
        let platform = Arc::clone(&h.state.inner.platform);
        platform.set_push_permission_for_test(PushPermission::Granted);
        push_test_login(&h);
        platform.set_push_token_for_test(Some("synthetic-erase-lock-token"));

        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_http = Arc::clone(&gate);
        h.http.push_fn(move |request| {
            let body = String::from_utf8_lossy(request.body.as_deref().unwrap_or(&[]));
            assert!(body.contains(r#""enabled":true"#), "push body: {body}");
            let (lock, wake) = &*gate_for_http;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = wake.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            ok_push_response()
        });
        // Local-only erase's best-effort unregister request after the sync.
        h.http.push(200, br#"{"ok":true}"#.to_vec());

        let refresh_state = h.state.clone();
        let refresh_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(refresh_state.on_push_token_refreshed());
        });
        let entered = nl2_wait_until(Duration::from_secs(1), || {
            let (lock, _) = &*gate;
            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).0
        });
        assert!(entered, "auto refresh should reach the push request");

        let delete_state = h.state.clone();
        let delete_thread = std::thread::spawn(move || {
            tauri::async_runtime::block_on(delete_state.account_delete(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: false,
            }))
        });
        // While the refresh holds push_lock, the local-only erase must wait
        // and must not erase the keystore or issue its unregister early.
        std::thread::sleep(Duration::from_millis(500));
        let waiting_bodies = push_requests_of(&h.http);
        assert!(
            h.dir.join(KEYSTORE_FILE).exists(),
            "local erase must wait for push_lock while sync is in flight"
        );
        assert_eq!(
            waiting_bodies.len(),
            1,
            "only the in-flight registration may exist while delete waits: {waiting_bodies:?}"
        );

        {
            let (lock, wake) = &*gate;
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.1 = true;
            wake.notify_all();
        }
        refresh_thread.join().expect("refresh thread");
        let response = delete_thread
            .join()
            .expect("delete thread")
            .expect("local delete");
        assert_eq!(response, AccountDeleteResponse::default());
        assert!(!h.dir.join(KEYSTORE_FILE).exists());
        let bodies = push_requests_of(&h.http);
        assert_eq!(
            bodies.len(),
            2,
            "registration then local-erase unregister, serialized: {bodies:?}"
        );
        assert!(bodies[0].contains(r#""enabled":true"#));
        assert!(bodies[1].contains(r#""enabled":false"#));
        assert!(bodies
            .iter()
            .all(|body| body.contains("synthetic-erase-lock-token")));
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn duress_unlock_wipes_and_blocks_password_reentry() {
        const DURESS: &str = "duress12345";
        let dir = temp_dir("duress-unlock");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS).unwrap().is_none());
        std::fs::write(dir.join(KEYSTORE_FILE), vault.to_bytes().unwrap()).unwrap();

        let inner = test_core(dir.clone());
        // A duress password is indistinguishable from a wrong one.
        assert_eq!(
            inner.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(!dir.join(KEYSTORE_FILE).exists());
        // No credential survives the wipe: the normal password cannot reopen.
        assert_eq!(
            inner.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );
        assert_eq!(
            inner.vault_status().unwrap().state,
            VaultState::Uninitialized
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Imports a test vault into a core with a steppable clock and a recording
    /// sink, returning the ports so a test can inspect them.
    fn imported_core(name: &str) -> (PathBuf, CoreInner, Arc<TestClock>, Arc<RecordingSink>) {
        let dir = temp_dir(name);
        let (inner, clock, events) = test_core_ports(dir.clone());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        (dir, inner, clock, events)
    }

    #[test]
    fn resume_action_matches_shared_policy() {
        // (elapsed, gate, unlocked, already_soft, expected) — pins the shell
        // adapter to the T2 policy table.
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
    fn resume_action_uses_each_configured_tier() {
        for minutes in [15u64, 60, 240] {
            let hard = minutes * 60_000;
            assert_eq!(
                resume_action(hard - 1, hard, false, true, false),
                LockAction::None,
                "{minutes}-minute tier just below its boundary"
            );
            assert_eq!(
                resume_action(hard, hard, false, true, false),
                LockAction::HardLock,
                "{minutes}-minute tier at its boundary"
            );
            // The soft boundary is fixed and does not move with the tier.
            assert_eq!(
                resume_action(SOFT_LOCK_AFTER_MS, hard, true, true, false),
                LockAction::SoftLock
            );
            assert_eq!(
                resume_action(SOFT_LOCK_AFTER_MS - 1, hard, true, true, false),
                LockAction::None
            );
        }
    }

    fn lock_settings(minutes: u32) -> SettingsUpdateRequest {
        SettingsUpdateRequest {
            patch: keel_contracts::settings::SettingsPatch {
                auto_decrypt: None,
                auto_lock_minutes: Some(minutes),
                message_expiry_secs: None,
                cache_cleanup_interval: None,
            },
        }
    }

    #[test]
    fn a_new_lock_tier_applies_to_the_next_resume() {
        let (dir, inner, _clock, events) = imported_core("lock-tier-live");

        // 240 minutes: a one-hour absence is below the boundary.
        inner.settings_update(lock_settings(240)).expect("update");
        inner.apply_resume(60 * 60_000);
        assert!(lock(&events.app_locked).is_empty());

        // 15 minutes takes effect immediately, same core, same vault.
        inner.settings_update(lock_settings(15)).expect("update");
        inner.apply_resume(15 * 60_000);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_restart_reads_the_persisted_tier() {
        let (dir, first, _clock, _events) = imported_core("lock-tier-restart");
        first.settings_update(lock_settings(240)).expect("persist tier");
        drop(first);

        let (second, _clock, events) = test_core_ports(dir.clone());
        // Only init arms the persisted tier here: the test must stay red if
        // init stops opening the settings store.
        second.init("en-US", "0.2.0").expect("init arms the tier");
        second.unlock(PASSWORD).expect("unlock");
        second.apply_resume(60 * 60_000);
        assert!(
            lock(&events.app_locked).is_empty(),
            "one hour is below the persisted 240-minute tier"
        );
        second.apply_resume(240 * 60_000);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_settings_file_keeps_the_default_tier() {
        let (dir, inner, _clock, events) = imported_core("lock-tier-broken-settings");
        // A directory at the settings path makes the read fail. The store is
        // fail-open by design: an unreadable file falls back to the defaults
        // and `SettingsStore::open` still answers Ok, so the shell must open
        // it normally, see 60 minutes and keep locking. A real open error
        // only comes from an unusable data directory — and init itself fails
        // at `self.session()` before a settings open would ever be reached.
        let settings_path = dir.join(SETTINGS_FILE);
        let _ = std::fs::remove_file(&settings_path);
        std::fs::create_dir(&settings_path).unwrap();

        inner.init("en-US", "0.2.0").expect("init must not fail");
        let store = inner.settings_store().expect("fail-open defaults");
        assert_eq!(
            store.settings_get().auto_lock_minutes,
            keel_contracts::settings::DEFAULT_AUTO_LOCK_MINUTES
        );
        inner.apply_resume(60 * 60_000);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_hard_lock_ms_falls_back_for_an_unknown_tier() {
        let inner = test_core(temp_dir("lock-tier-defensive"));
        inner.sync_hard_lock_ms(99);
        assert_eq!(
            inner.hard_lock_ms.load(Ordering::SeqCst),
            DEFAULT_HARD_LOCK_MS
        );
        inner.sync_hard_lock_ms(240);
        assert_eq!(inner.hard_lock_ms.load(Ordering::SeqCst), 14_400_000);
    }

    #[test]
    fn an_erase_resets_the_lock_tier_to_the_default() {
        let (dir, inner, _clock, events) = imported_core("lock-tier-erase");
        inner.settings_update(lock_settings(240)).expect("tier");
        inner.erase_local_data().expect("erase");

        // The next vault is imported in the same process without reopening
        // settings; the erased account's 240-minute tier must not survive.
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        inner.apply_resume(60 * 60_000);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stepping_clock_drives_resume_decisions() {
        // (elapsed, gate, expected soft emissions, expected app emissions)
        let cases = [
            (119_999u64, true, 0usize, 0usize),
            (120_000, true, 1, 0),
            (3_599_999, true, 1, 0),
            (3_600_000, true, 0, 1),
            (120_000, false, 0, 0),
        ];
        for (elapsed, gate, soft, app) in cases {
            let name = format!("clock-{elapsed}-{gate}");
            let (dir, inner, clock, events) = imported_core(&name);
            inner.set_soft_lock_gate_for_test(gate);

            inner.on_backgrounded(clock.now_ms());
            clock.advance(elapsed);
            let elapsed = inner
                .on_foregrounded(clock.now_ms())
                .expect("a background interval was recorded");
            inner.apply_resume(elapsed);

            assert_eq!(
                events.soft_locked.load(Ordering::SeqCst),
                soft,
                "soft emissions for {name}"
            );
            assert_eq!(
                lock(&events.app_locked).len(),
                app,
                "app-locked emissions for {name}"
            );
            assert_eq!(
                inner.soft_locked.load(Ordering::SeqCst),
                soft == 1,
                "soft_locked flag for {name}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn elapsed_is_claimed_before_the_next_background_event() {
        // Fast foreground→background interleave: each interval must be taken
        // synchronously, so a later background event cannot swallow it. This
        // is the fail-open path the deferred resume used to expose.
        let (inner, clock, _events) = test_core_ports(std::env::temp_dir());

        inner.on_backgrounded(clock.now_ms()); // t0
        clock.advance(30_000); // t1 = t0 + 30s
        let first = inner.take_background_elapsed(clock.now_ms());
        assert_eq!(first, Some(30_000), "first interval is t1 - t0");

        // The next interval starts before the first resume would have run in
        // the old design, where `take` happened inside the blocking task.
        inner.on_backgrounded(clock.now_ms()); // t2 == t1
        clock.advance(10_000); // t3 = t2 + 10s
        let second = inner.take_background_elapsed(clock.now_ms());
        assert_eq!(second, Some(10_000), "second interval is t3 - t2");

        // Neither a stale start (t2 - t0) nor a merged span leaks through.
        assert_ne!(first, Some(40_000));
        assert_ne!(second, Some(40_000));
    }

    #[test]
    fn apply_resume_uses_the_elapsed_captured_at_foreground() {
        // Foreground claims the interval, then a background event lands
        // before the deferred resume executes. The decision must still use
        // the interval captured at foreground time.
        let (dir, inner, clock, events) = imported_core("foreground-then-background");

        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        assert_eq!(elapsed, DEFAULT_HARD_LOCK_MS + 1);

        // New background event before apply_resume runs; it must not change
        // the pending decision.
        inner.on_backgrounded(clock.now_ms());

        inner.apply_resume(elapsed);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_emits_once_with_timeout_reason() {
        let (dir, inner, _clock, events) = imported_core("sink-hard");
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 0);

        // Already locked: the shared policy returns None, so no second event.
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(lock(&events.app_locked).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn soft_lock_respects_gate_and_is_not_repeated() {
        let (dir, inner, _clock, events) = imported_core("sink-soft-off");
        inner.set_soft_lock_gate_for_test(false);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, events) = imported_core("sink-soft-on");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        // The atomic swap keeps a repeated resume from emitting again.
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        assert_eq!(lock(&events.app_locked).len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_wins_over_open_gate_and_soft_lock() {
        let (dir, inner, _clock, events) = imported_core("sink-hard-gate");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);

        inner.apply_resume(DEFAULT_HARD_LOCK_MS);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_reasserts_a_held_soft_lock_once() {
        // A WebView reload after a soft lock must restore the lock screen
        // prompt; the shell-side flag survives the reload in CoreState.
        let dir = temp_dir("init-soft-assert");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        inner.set_soft_lock_gate_for_test(true);
        inner.soft_locked.store(true, Ordering::SeqCst);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_emits_no_soft_lock_when_flag_is_clear() {
        let dir = temp_dir("init-soft-clear");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        inner.set_soft_lock_gate_for_test(true);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_emits_no_soft_lock_when_gate_is_closed() {
        let dir = temp_dir("init-soft-gate-off");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        inner.set_soft_lock_gate_for_test(false);
        inner.soft_locked.store(true, Ordering::SeqCst);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_inits_each_reassert_one_soft_lock() {
        // Activity recreate reloads the WebView, so init can run twice; each
        // call announces the held lock once, never accumulating stale emits.
        let dir = temp_dir("init-soft-twice");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        inner.set_soft_lock_gate_for_test(true);
        inner.soft_locked.store(true, Ordering::SeqCst);

        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_clears_soft_lock_and_init_stays_silent() {
        let (dir, inner, _clock, events) = imported_core("init-after-hard-lock");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);
        assert!(inner.soft_locked.load(Ordering::SeqCst));

        inner.lock_with_reason(VaultLockReason::Timeout).unwrap();
        assert!(
            !inner.soft_locked.load(Ordering::SeqCst),
            "the hard lock resets the soft-lock flag"
        );
        inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(
            events.soft_locked.load(Ordering::SeqCst),
            1,
            "init must not re-assert a soft lock the hard lock cleared"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn successful_unlock_clears_the_soft_lock() {
        let (dir, inner, _clock, events) = imported_core("unlock-clears-soft");
        inner.set_soft_lock_gate_for_test(true);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert!(inner.soft_locked.load(Ordering::SeqCst));
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 1);

        inner.unlock(PASSWORD).unwrap();
        assert!(!inner.soft_locked.load(Ordering::SeqCst));

        // The dedupe state is clear again, so the next soft lock emits.
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert!(inner.soft_locked.load(Ordering::SeqCst));
        assert_eq!(events.soft_locked.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manual_lock_emits_once_only_when_unlocked() {
        let (dir, inner, _clock, events) = imported_core("sink-manual");
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Manual]
        );

        // Already locked: locking again is idempotent and emits nothing.
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        assert_eq!(lock(&events.app_locked).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manual_and_timeout_share_one_path() {
        // The `vault_lock` command and a hard-lock resume must converge on the
        // same `lock_with_reason`: same state and flags, only the reason differs.
        let (manual_dir, manual, _clock, manual_events) = imported_core("shared-path-manual");
        manual.lock_with_reason(VaultLockReason::Manual).unwrap();

        assert_eq!(manual.vault_status().unwrap().state, VaultState::Locked);
        assert!(manual.locked_secure.load(Ordering::SeqCst));
        assert!(manual.secure.load(Ordering::SeqCst));
        assert!(!manual.preview_active.load(Ordering::SeqCst));
        assert_eq!(manual.preview_reasons.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&manual_events.app_locked).as_slice(),
            &[VaultLockReason::Manual]
        );

        let (timeout_dir, timeout, _clock, timeout_events) = imported_core("shared-path-timeout");
        timeout.apply_resume(DEFAULT_HARD_LOCK_MS);

        assert_eq!(timeout.vault_status().unwrap().state, VaultState::Locked);
        assert!(timeout.locked_secure.load(Ordering::SeqCst));
        assert!(timeout.secure.load(Ordering::SeqCst));
        assert!(!timeout.preview_active.load(Ordering::SeqCst));
        assert_eq!(timeout.preview_reasons.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&timeout_events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );

        let _ = std::fs::remove_dir_all(&manual_dir);
        let _ = std::fs::remove_dir_all(&timeout_dir);
    }

    #[test]
    fn manual_lock_with_live_preview() {
        let dir = temp_dir("manual-live-preview");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        // A preview only opens before the vault exists. Start one, then put a
        // locked vault on disk and unlock it, so the manual lock below has a
        // real unlocked → locked transition to announce while the preview is
        // still live. (`Vault::from_bytes` always returns a locked vault, so
        // the unlock cannot be skipped.)
        let _preview = inner.begin_preview().unwrap();
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        std::fs::write(dir.join(KEYSTORE_FILE), vault.to_bytes().unwrap()).unwrap();
        inner.unlock(PASSWORD).unwrap();
        assert!(inner.preview_active.load(Ordering::SeqCst));
        assert_ne!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.secure.load(Ordering::SeqCst));
        // A successful unlock emits nothing; clear explicitly so only the
        // manual lock is under test.
        lock(&events.app_locked).clear();

        inner.lock_with_reason(VaultLockReason::Manual).unwrap();

        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Manual]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_and_mnemonic_reasons_coexist_and_end_independently() {
        let dir = temp_dir("export-reason-coexist");
        let (inner, _clock, _events) = test_core_ports(dir.clone());

        inner.engage_export_preview();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_EXPORT
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        let _preview = inner.begin_preview().unwrap();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_MNEMONIC | PREVIEW_EXPORT
        );

        // Cancelling the mnemonic preview leaves the export reason (and the
        // flag) in place.
        inner.clear_preview();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_EXPORT
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        inner.release_export_preview();
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(!inner.secure.load(Ordering::SeqCst));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_clears_an_export_reason() {
        let (dir, inner, _clock, _events) = imported_core("lock-clears-export");

        inner.engage_export_preview();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_EXPORT
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unlock_leaves_a_lock_cleared_export_reason_dead() {
        let (dir, inner, _clock, _events) = imported_core("unlock-keeps-export-dead");

        inner.engage_export_preview();
        assert!(inner.secure.load(Ordering::SeqCst));

        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        // The lock drops the export reason; only the locked reason holds
        // FLAG_SECURE from here on.
        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.locked_secure.load(Ordering::SeqCst));

        inner.unlock(PASSWORD).expect("unlock");
        // Unlocking must not revive the dead preview or leave the flag held.
        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(!inner.locked_secure.load(Ordering::SeqCst));
        assert!(!inner.secure.load(Ordering::SeqCst));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_now_background_reason() {
        // `CoreState::lock_now` is the clock-failure entry and delegates to
        // `CoreInner::lock_with_reason`, which this drives directly because the
        // test core is built without a Tauri runtime.
        let (dir, inner, _clock, events) = imported_core("lock-now-background");
        inner.lock_with_reason(VaultLockReason::Background).unwrap();

        assert_eq!(inner.vault_status().unwrap().state, VaultState::Locked);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Background]
        );
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_lock_entry_keeps_the_first_reason() {
        // A manual lock followed by a hard-lock resume is idempotent: the
        // second entry sees an already locked vault, so only the first event
        // (manual) survives and the state stays locked.
        let (dir, inner, _clock, events) = imported_core("repeated-lock-entry");
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        inner.apply_resume(DEFAULT_HARD_LOCK_MS);

        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Manual]
        );
        assert_eq!(inner.vault_status().unwrap().state, VaultState::Locked);
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_releases_secure_only_after_the_resume_decision() {
        // Below the soft/hard thresholds there is no lock path, so this
        // isolates the ordering: the event thread must not drop the flag, and
        // the release must wait for `apply_resume`.
        let (dir, inner, clock, events) = imported_core("fg-release-order");
        inner.preview_reasons.store(PREVIEW_MNEMONIC, Ordering::SeqCst);
        inner.preview_active.store(false, Ordering::SeqCst);

        inner.on_backgrounded(clock.now_ms());
        clock.advance(30_000);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");

        assert!(
            inner.preview_reasons.load(Ordering::SeqCst) != 0,
            "the event thread must not release the flag before the decision"
        );
        assert!(lock(&events.app_locked).is_empty());

        inner.apply_resume(elapsed);
        assert!(
            inner.preview_reasons.load(Ordering::SeqCst) == 0,
            "the resume task releases the flag after deciding"
        );
        assert!(lock(&events.app_locked).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lifecycle_bridge_foreground_without_interval_releases_secure_inline() {
        // Cold start: no background interval is pending, so the Foregrounded
        // arm of `LifecycleBridge` must take its early return — release the
        // secure flag on the event thread and schedule no resume task, so no
        // lock decision can follow. This pins the arm itself, not just the
        // `on_foregrounded` helper it delegates to.
        let (dir, inner, _clock, events) = imported_core("bridge-fg-none");
        let inner = Arc::new(inner);
        inner.preview_reasons.store(PREVIEW_MNEMONIC, Ordering::SeqCst);
        inner.secure.store(true, Ordering::SeqCst);
        assert!(lock(&inner.background_at_ms).is_none());

        let bridge = LifecycleBridge {
            inner: Arc::downgrade(&inner),
        };
        keel_platform::LifecycleSink::on_lifecycle_event(
            &bridge,
            LifecycleEvent::Foregrounded { monotonic_ms: 0 },
        );

        assert!(
            inner.preview_reasons.load(Ordering::SeqCst) == 0,
            "the early-return arm releases the flag inline"
        );
        assert!(!inner.secure.load(Ordering::SeqCst));
        assert!(
            lock(&events.app_locked).is_empty(),
            "no interval means no resume decision"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_keeps_secure_while_a_preview_is_live() {
        let dir = temp_dir("bg-keeps-secure");
        let (inner, clock, _events) = test_core_ports(dir.clone());
        let preview = inner.begin_preview().unwrap();
        assert!(inner.preview_active.load(Ordering::SeqCst));
        assert_ne!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.secure.load(Ordering::SeqCst));

        inner.on_backgrounded(clock.now_ms());

        assert!(
            inner.preview_active.load(Ordering::SeqCst),
            "the preview survives background so the returning commit keeps its entropy"
        );
        assert!(
            inner.preview_reasons.load(Ordering::SeqCst) != 0,
            "backgrounding must not release the secure reason"
        );
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "FLAG_SECURE stays up while backgrounded"
        );

        clock.advance(30_000);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        inner.apply_resume(elapsed);
        assert!(inner.preview_active.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));

        let confirm = [0u8, 1, 2]
            .into_iter()
            .map(|index| keel_contracts::vault::MnemonicConfirmation {
                index,
                word: preview.words[usize::from(index)].clone(),
            })
            .collect();
        inner
            .commit(VaultCommitRequest {
                confirm,
                password: PASSWORD.to_string(),
            })
            .expect("the same preview commits after a background trip");
        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert!(!inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninitialized_onboarding_holds_secure_until_import() {
        let dir = temp_dir("onboarding-secure");
        let (inner, clock, _events) = test_core_ports(dir.clone());

        inner.init("en-US", "0.1.0").unwrap();
        assert!(
            inner.onboarding_secure.load(Ordering::SeqCst),
            "the import page must be protected from its first paint"
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        inner.on_backgrounded(clock.now_ms());
        clock.advance(30_000);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        inner.apply_resume(elapsed);

        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "the import page stays protected across background and resume"
        );

        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        assert!(!inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(
            !inner.secure.load(Ordering::SeqCst),
            "a successful import ends the protected onboarding window"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_restores_the_onboarding_secure_window() {
        const DURESS: &str = "duress12345";
        let dir = temp_dir("onboarding-duress-secure");
        let (inner, _clock, _events) = test_core_ports(dir.clone());

        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        assert!(!inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(!inner.secure.load(Ordering::SeqCst));

        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");

        // The duress password is rejected like a wrong one but erases the
        // vault; the UI then falls back to onboarding in the same process.
        let error = inner.unlock(DURESS).expect_err("duress must not unlock");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            inner.vault_status().unwrap().state,
            VaultState::Uninitialized
        );
        assert!(
            inner.onboarding_secure.load(Ordering::SeqCst),
            "the onboarding page must regain FLAG_SECURE after a duress wipe"
        );
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "the returned onboarding page stays protected without a reload"
        );

        // Rebuilding the vault ends the protected onboarding window again.
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        assert!(!inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(!inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disable_duress_turns_the_wipe_password_off() {
        const DURESS: &str = "duress12345";
        let (dir, inner, _clock, _events) = imported_core("duress-disable");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");
        assert!(inner.vault_status().unwrap().duress_enabled);

        let status = inner
            .disable_duress(PasswordRequest {
                password: PASSWORD.to_string(),
            })
            .expect("disable duress");
        assert!(!status.duress_enabled);
        assert!(!inner.vault_status().unwrap().duress_enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disable_duress_requires_the_normal_password() {
        const DURESS: &str = "duress12345";
        let (dir, inner, _clock, _events) = imported_core("duress-disable-wrong");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS.to_string(),
            })
            .expect("enable duress");

        let error = inner
            .disable_duress(PasswordRequest {
                password: DURESS.to_string(),
            })
            .expect_err("the duress password must not disable duress");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(
            inner.vault_status().unwrap().duress_enabled,
            "a failed disable leaves duress enabled"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disable_duress_rejects_an_uninitialized_vault() {
        let dir = temp_dir("duress-disable-uninit");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let error = inner
            .disable_duress(PasswordRequest {
                password: PASSWORD.to_string(),
            })
            .expect_err("an uninitialized vault has no duress password");
        assert_eq!(error.code, ErrorCode::VaultUninitialized);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_resume_keeps_secure_while_a_preview_is_live() {
        let dir = temp_dir("resume-keeps-secure-preview");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let _preview = inner.begin_preview().unwrap();
        assert!(inner.preview_active.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));

        // Below both thresholds the resume decides nothing, so this isolates
        // the secure release: a live preview must keep the flag up.
        inner.apply_resume(0);

        assert!(inner.preview_active.load(Ordering::SeqCst));
        assert_ne!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "a live preview holds FLAG_SECURE through resume"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_lock_event_is_emitted_by_apply_resume_after_foreground_claims() {
        let (dir, inner, clock, events) = imported_core("fg-hard-order");
        inner.preview_reasons.store(PREVIEW_MNEMONIC, Ordering::SeqCst);
        inner.preview_active.store(false, Ordering::SeqCst);

        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");

        // Claiming the interval decides nothing and emits nothing.
        assert_ne!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(lock(&events.app_locked).is_empty());

        inner.apply_resume(elapsed);
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[VaultLockReason::Timeout]
        );
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "the locked vault keeps FLAG_SECURE up through the release"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_foreground_without_a_new_interval_emits_once() {
        let (dir, inner, clock, events) = imported_core("fg-repeat");
        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);

        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        inner.apply_resume(elapsed);
        assert_eq!(lock(&events.app_locked).len(), 1);

        // A second foreground with no fresh background timestamp is not a
        // resume for lock purposes: no decision, no second event.
        assert_eq!(inner.on_foregrounded(clock.now_ms()), None);
        assert_eq!(lock(&events.app_locked).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resume_of_an_already_locked_vault_emits_nothing() {
        let (dir, inner, clock, events) = imported_core("fg-already-locked");
        // Lock through the shell path so the secure reasons match production,
        // then clear the record so only the resume can add to it.
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        lock(&events.app_locked).clear();

        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        inner.apply_resume(elapsed);

        assert!(lock(&events.app_locked).is_empty());
        assert!(
            inner.locked_secure.load(Ordering::SeqCst),
            "a locked vault keeps its secure reason"
        );
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "the resume must not drop FLAG_SECURE for a locked vault"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_unlock_from_unlocked_emits_once_without_duplicates() {
        let (dir, inner, clock, events) = imported_core("unlock-fail-unlocked");
        assert_eq!(inner.vault_status().unwrap().state, VaultState::Unlocked);

        assert_eq!(
            inner.unlock("wrong-pass").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            lock(&events.app_locked).as_slice(),
            &[UNLOCK_FAILURE_LOCK_REASON]
        );
        assert_eq!(inner.vault_status().unwrap().state, VaultState::Locked);

        // Already locked: a second failed attempt and a manual lock emit
        // nothing, so the failure event is not repeated.
        assert_eq!(
            inner.unlock("wrong-pass").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        inner.lock_with_reason(VaultLockReason::Manual).unwrap();

        // Nor does a later hard-lock resume re-emit for the locked vault.
        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("a background interval was recorded");
        inner.apply_resume(elapsed);

        assert_eq!(lock(&events.app_locked).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_unlock_of_a_locked_vault_emits_nothing() {
        let (dir, inner, _clock, events) = imported_core("unlock-fail-locked");
        inner.session().unwrap().lock().unwrap();

        assert_eq!(
            inner.unlock("wrong-pass").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(lock(&events.app_locked).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_lock_and_unlock_commit_a_consistent_secure_flag() {
        // Regression for the stale-flag window: `unlock` used to release
        // `lock_ops` between its session result and `set_locked_secure`, so a
        // `lock_with_reason` that won the scuffle could set the flag and then
        // have it cleared by the unlock's stale `Ok(Unlocked)`. The session
        // result and the flag write now share one `lock_ops` section, so the
        // final flag must always agree with the vault. The barrier maximises
        // overlap and the loop covers both acquisition orders; if the host
        // schedules the threads without landing inside the (now closed) window
        // this pins the invariant over repeated runs rather than proving a
        // particular interleaving occurred.
        for run in 0..8u32 {
            let dir = temp_dir(&format!("race-lock-unlock-{run}"));
            let (inner, _clock, events) = test_core_ports(dir.clone());
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap();
            assert_eq!(inner.vault_status().unwrap().state, VaultState::Unlocked);

            let barrier = Barrier::new(2);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    barrier.wait();
                    let _ = inner.unlock(PASSWORD);
                });
                scope.spawn(|| {
                    barrier.wait();
                    let _ = inner.lock_with_reason(VaultLockReason::Manual);
                });
            });

            let locked = matches!(inner.vault_status().unwrap().state, VaultState::Locked);
            assert_eq!(
                inner.locked_secure.load(Ordering::SeqCst),
                locked,
                "run {run}: locked_secure must match the vault state"
            );
            assert_eq!(
                inner.secure.load(Ordering::SeqCst),
                locked,
                "run {run}: FLAG_SECURE must match the vault state"
            );
            assert_eq!(
                lock(&events.app_locked).len(),
                1,
                "run {run}: the race must emit exactly one app-locked"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn production_sink_without_app_is_a_no_op() {
        let sink = TauriEventSink {
            app: OnceLock::new(),
            gate: Arc::new(StorageGate::new(std::env::temp_dir())),
        };
        // Before attach_app the event is dropped, matching the old
        // `if let Some(app) = self.app.get()` behavior.
        sink.emit_app_locked(AppLockedPayload {
            reason: VaultLockReason::Manual,
        });
        sink.emit_soft_locked(SoftLockedPayload {});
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

    #[test]
    fn default_base_url_follows_the_build_profile() {
        // Each profile compiles only its own literal; the two branch values
        // stay pinned here so a swap or typo fails the test.
        assert_eq!(
            STAGING_MESSAGING_BASE_URL,
            "https://keel-dev-api.dessage.org"
        );
        assert_eq!(PROD_MESSAGING_BASE_URL, "https://keel-api.dessage.org");
        assert_eq!(
            DEFAULT_MESSAGING_BASE_URL,
            if cfg!(debug_assertions) {
                STAGING_MESSAGING_BASE_URL
            } else {
                PROD_MESSAGING_BASE_URL
            }
        );
    }

    #[test]
    fn the_default_base_urls_are_https_relays() {
        // Debug defaults to staging and release to production; both must pass
        // the kernel's https-only rule regardless of build profile.
        for url in [STAGING_MESSAGING_BASE_URL, PROD_MESSAGING_BASE_URL] {
            let checked = http_base_url(url, true);
            assert!(
                checked.is_ok(),
                "default must pass kernel validation: {checked:?}"
            );
            assert!(http_base_url(url, false).is_ok(), "{url} is https");
        }
    }

    #[test]
    fn the_shell_opens_plain_http_only_in_debug() {
        // Only an explicit loopback override may use plaintext, and only in
        // debug; messaging_base_url passes cfg!(debug_assertions) as the
        // allowance.
        const LOOPBACK: &str = "http://127.0.0.1:8787";
        assert_eq!(
            http_base_url(LOOPBACK, cfg!(debug_assertions)).is_ok(),
            cfg!(debug_assertions)
        );
        // Release builds refuse the same plaintext base; this is the rule the
        // config flag above is meant to exercise.
        assert!(http_base_url(LOOPBACK, false).is_err());
    }

    #[test]
    fn https_gate_is_scheme_case_insensitive() {
        for url in [
            "https://keel-dev-api.dessage.org",
            "HTTPS://keel-dev-api.dessage.org",
            "Https://keel-dev-api.dessage.org",
            "hTtPs://keel-dev-api.dessage.org",
        ] {
            assert!(is_https_url(url), "{url} must be treated as https");
        }
        for url in [
            "http://127.0.0.1:8787",
            "wss://keel-dev-api.dessage.org",
            "https:/missing-slash",
            "httpsx://example.org",
        ] {
            assert!(!is_https_url(url), "{url} must not be treated as https");
        }
    }

    /// The schedule probe is process-wide; tests asserting on it must not
    /// interleave.
    static SCHEDULE_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn cache_settings(interval: Option<&str>) -> SettingsUpdateRequest {
        SettingsUpdateRequest {
            patch: keel_contracts::settings::SettingsPatch {
                auto_decrypt: None,
                auto_lock_minutes: None,
                message_expiry_secs: None,
                cache_cleanup_interval: interval.map(str::to_owned),
            },
        }
    }

    #[test]
    fn interval_change_reschedules_and_runs_the_due_check_once() {
        let _guard = lock(&SCHEDULE_TEST_LOCK);
        let _ = schedule_probe::take();
        let dir = temp_dir("cache-interval");
        let inner = test_core(dir.clone());
        let kernel = dir.join(MEDIA_ROOT_DIR).join("kernel");
        std::fs::create_dir_all(&kernel).unwrap();
        std::fs::write(kernel.join("view.bin"), b"view").unwrap();

        let settings = inner
            .settings_update(cache_settings(Some("weekly")))
            .expect("update");
        assert_eq!(
            settings.cache_cleanup_interval,
            CacheCleanupInterval::Weekly
        );
        assert_eq!(schedule_probe::take(), vec!["weekly".to_owned()]);

        // The immediate due check cleared the view cache and recorded the
        // run, so the same moment is no longer due.
        assert!(!kernel.join("view.bin").exists());
        let store = inner.settings_store().unwrap();
        assert!(!store.cleanup_due(SystemClock::new().now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_invalid_interval_is_rejected_without_rescheduling() {
        let _guard = lock(&SCHEDULE_TEST_LOCK);
        let _ = schedule_probe::take();
        let dir = temp_dir("cache-invalid-interval");
        let inner = test_core(dir.clone());
        let error = inner
            .settings_update(cache_settings(Some("yearly")))
            .expect_err("reject");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(
            schedule_probe::take().is_empty(),
            "no reschedule on rejection"
        );
        assert_eq!(
            inner
                .settings_store()
                .unwrap()
                .settings_get()
                .cache_cleanup_interval,
            CacheCleanupInterval::Daily
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_sweeps_cache_and_orphans_but_keeps_drafts() {
        let dir = temp_dir("cache-startup");
        let inner = test_core(dir.clone());
        let kernel = dir.join(MEDIA_ROOT_DIR).join("kernel");
        let received = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_RECEIVED_DIR);
        let drafts = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_DRAFTS_DIR);
        let camera = dir.join(FILES_DIR).join(CAMERA_STAGING_DIR);
        let legacy = dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR);
        for (path, name) in [
            (&kernel, "view.bin"),
            (&received, "received.jpg"),
            (&drafts, "draft.jpg"),
            (&camera, "capture.jpg"),
            (&legacy, "old.jpg"),
        ] {
            std::fs::create_dir_all(path).unwrap();
            std::fs::write(path.join(name), b"x").unwrap();
        }

        // The async pass owns the kernel view cache and the received copies.
        inner.startup_maintenance();

        assert!(
            !kernel.join("view.bin").exists(),
            "kernel view cache cleared"
        );
        assert!(!received.join("received.jpg").exists(), "received cleared");
        assert!(
            camera.join("capture.jpg").exists(),
            "orphan temp belongs to the synchronous fenced sweep"
        );
        assert!(legacy.join("old.jpg").exists());

        // The synchronous, fenced startup sweep removes the orphan trees; the
        // host media port only records the draft pass, so drafts stay.
        inner.cleanup_drafts_on_startup();

        assert!(!camera.join("capture.jpg").exists(), "camera staging swept");
        assert!(!legacy.join("old.jpg").exists(), "legacy tree swept");
        assert!(
            drafts.join("draft.jpg").exists(),
            "runtime drafts are user data and must survive the sweep"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    const DURESS_PASSWORD: &str = "duress12345";

    fn write_file(path: &std::path::Path, bytes: &[u8]) -> PathBuf {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, bytes).unwrap();
        path.to_path_buf()
    }

    #[test]
    fn media_objects_store_is_removed_and_missing_is_success() {
        let dir = temp_dir("media-objects-erase");
        let object = dir.join(MEDIA_OBJECTS_DIR).join("sent").join("media-1.ct");
        write_file(&object, &[1, 2, 3]);
        // Siblings at the data root must survive: only the store is removed.
        let sibling = write_file(&dir.join(MESSAGES_DB_FILE), &[9]);
        let sibling_dir = dir.join("settings-dir");
        let nested = write_file(&sibling_dir.join("keep.json"), b"{}");
        assert!(remove_media_objects_dir(&dir));
        assert!(!dir.join(MEDIA_OBJECTS_DIR).exists());
        assert!(sibling.exists(), "a sibling file must not be touched");
        assert!(nested.exists(), "a sibling directory must not be touched");
        // The erase retries on startup; a missing store must not fail it.
        assert!(remove_media_objects_dir(&dir));
        assert!(sibling.exists());
        assert!(nested.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn messaging_service(inner: &CoreInner, db: PathBuf) -> Arc<MessagingService> {
        // The fenced entrance, like production: a legacy unfenced build would
        // hide the very gate this suite exercises.
        let service = MessagingService::open_ready(
            inner.session_arc().expect("session"),
            db,
            "https://keel-dev-api.dessage.org",
            Arc::new(ReqwestTransport::new().expect("transport")),
            inner.token_store(),
            Arc::new(SystemClock::new()),
            Arc::clone(&inner.gate),
            ReadyOrigin::Unlock,
            LoginBoundary::NewLogin,
            inner.settings_store().expect("settings"),
            Arc::clone(&inner.messaging_events) as Arc<dyn MessagingEventSink>,
        )
        .expect("messaging service");
        Arc::new(service)
    }

    #[test]
    fn erasing_account_data_removes_every_listed_path_and_is_idempotent() {
        let (dir, inner, _clock, _events) = imported_core("account-erase");
        let db = dir.join(MESSAGES_DB_FILE);
        let wal = with_suffix(&db, "-wal");
        let shm = with_suffix(&db, "-shm");
        let journal = with_suffix(&db, "-journal");
        let settings = dir.join(SETTINGS_FILE);
        let keystore = dir.join(KEYSTORE_FILE);
        let cached = messaging_service(&inner, db.clone());
        *lock(&inner.messaging) = Some(Arc::clone(&cached));
        assert!(cached.db().is_open());
        // Close before seeding: the service's background threads (today
        // `keel-media-sweep`) still hold the cached handle, and rewriting a
        // live `-wal`/`-shm` sidecar under SQLite's mmap is a SIGBUS, not a
        // deleted file. A closed handle makes the seeds plain files, and the
        // erase still removes every listed path.
        cached.db().close();
        write_file(&wal, &[7; 4]);
        write_file(&shm, &[8; 4]);
        write_file(&journal, &[9; 4]);
        write_file(&settings, b"{}");
        let temp = write_file(&dir.join(".settings-4242-1.tmp"), b"{}");
        assert!(keystore.exists());
        assert!(
            inner
                .session()
                .expect("session")
                .network_enable()
                .expect("enable")
                .enabled
        );

        inner.erase_local_data().expect("erase");
        assert!(!keystore.exists(), "the keystore must be gone");
        assert!(
            !cached.db().is_open(),
            "the cached SQLite handle stays closed through the erase"
        );
        for path in [&db, &wal, &shm, &journal, &settings, &temp] {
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
        assert!(lock(&inner.settings).is_none());
        assert!(lock(&inner.messaging).is_none());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));

        // A second call is a no-op (the keystore is already absent).
        inner.erase_local_data().expect("idempotent erase");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erasing_account_data_closes_the_cached_messaging_handle() {
        // No WAL seeding: this test exists so "the erase closes the handle"
        // stays covered without the seeds above closing it first.
        let (dir, inner, _clock, _events) = imported_core("account-erase-handle");
        let cached = messaging_service(&inner, dir.join(MESSAGES_DB_FILE));
        *lock(&inner.messaging) = Some(Arc::clone(&cached));
        assert!(cached.db().is_open());

        inner.erase_local_data().expect("erase");
        assert!(
            !cached.db().is_open(),
            "the erase closes the cached SQLite handle before deleting it"
        );
        assert!(lock(&inner.messaging).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erasing_account_data_clears_camera_staging_and_the_legacy_media_tree() {
        let (dir, inner, _clock, _events) = imported_core("erase-shell-media");
        let camera = dir.join(FILES_DIR).join(CAMERA_STAGING_DIR);
        let legacy = dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR);
        write_file(&camera.join("capture.jpg"), b"x");
        write_file(&legacy.join("old.jpg"), b"x");
        let drafts = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_DRAFTS_DIR);
        write_file(&drafts.join("draft.jpg"), b"x");

        inner.erase_local_data().expect("erase");
        assert!(!camera.exists(), "camera staging must not survive an erase");
        assert!(
            !legacy.exists(),
            "the legacy media tree must not survive an erase"
        );

        // The startup sweep still keeps runtime drafts: the erase removal is
        // limited to the two shell trees above and never widens that rule.
        inner.startup_maintenance();
        assert!(
            drafts.join("draft.jpg").exists(),
            "startup maintenance keeps runtime drafts"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_marker_round_trips_on_disk_with_owner_only_mode() {
        let dir = temp_dir("account-delete-marker");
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
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );

        // A directory or symlink at the marker path is suspicious, never
        // followed; removal unlinks the path itself.
        std::fs::create_dir(&path).unwrap();
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(
            inner.remove_account_delete_marker(),
            "an empty directory is removed"
        );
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
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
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
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_rejects_the_duress_password_without_side_effects() {
        let (dir, inner, _clock, _events) = imported_core("delete-duress");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS_PASSWORD.to_string(),
            })
            .expect("duress");
        let keystore = dir.join(KEYSTORE_FILE);

        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: DURESS_PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert!(keystore.exists(), "duress must never erase");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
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
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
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
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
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
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_finish_keeps_the_accepted_marker_when_the_erase_fails() {
        let (dir, inner, _clock, _events) = imported_core("delete-finish-fail");
        let keystore = dir.join(KEYSTORE_FILE);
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
            "the accepted marker survives so the next startup finishes the erase"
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
        assert!(!dir.join(KEYSTORE_FILE).exists());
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
    fn startup_residual_cleanup_only_removes_data_without_a_keystore() {
        let dir = temp_dir("residual-erase");
        let db = dir.join(MESSAGES_DB_FILE);
        let settings = dir.join(SETTINGS_FILE);
        write_file(&db, &[3]);
        write_file(&with_suffix(&db, "-wal"), &[4]);
        write_file(&with_suffix(&db, "-shm"), &[5]);
        write_file(&with_suffix(&db, "-journal"), &[6]);
        write_file(&settings, b"{}");
        // Only regular `.settings-*.tmp` files are swept; a symlink or a
        // directory with the same prefix is left alone.
        let temp = write_file(&dir.join(".settings-321-1.tmp"), b"{}");
        std::fs::create_dir(dir.join(".settings-dir.tmp")).unwrap();
        let sentinel = write_file(&dir.join("sentinel.bin"), b"keep");
        std::os::unix::fs::symlink(&sentinel, dir.join(".settings-link.tmp")).unwrap();

        let inner = test_core(dir.clone());
        inner.cleanup_residual_account_data();
        assert!(!db.exists());
        assert!(!with_suffix(&db, "-wal").exists());
        assert!(!with_suffix(&db, "-shm").exists());
        assert!(!with_suffix(&db, "-journal").exists());
        assert!(!settings.exists());
        assert!(!temp.exists(), "a stale settings temp is swept");
        assert!(
            dir.join(".settings-link.tmp").exists(),
            "the sweep never follows or removes symlinks"
        );
        assert!(dir.join(".settings-dir.tmp").exists());
        assert!(sentinel.exists(), "a symlink target is untouched");
        assert!(!inner.erase_failed.load(Ordering::SeqCst));

        // A live keystore means a real account: nothing is touched.
        let (live_dir, live, _clock, _events) = imported_core("residual-live");
        let live_db = live.data_dir.as_ref().unwrap().join(MESSAGES_DB_FILE);
        write_file(&live_db, &[1]);
        live.cleanup_residual_account_data();
        assert!(live_db.exists(), "a live keystore keeps every file");
        assert!(!live.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&live_dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_residual_cleanup_honours_account_delete_markers() {
        let (dir, inner, _clock, _events) = imported_core("delete-startup-marker");
        let keystore = dir.join(KEYSTORE_FILE);
        let db = dir.join(MESSAGES_DB_FILE);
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
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        // A second startup pass finds no marker and does nothing.
        inner.cleanup_residual_account_data();
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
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
            let keystore = dir.join(KEYSTORE_FILE);
            let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
            plant_suspicious_marker(&inner, &dir, variant);

            inner.cleanup_residual_account_data();
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Suspicious,
                "{name}: a suspicious marker is never parsed"
            );
            assert!(
                inner.erase_failed.load(Ordering::SeqCst),
                "{name}: a live keystore keeps the app latched"
            );
            assert!(keystore.exists(), "{name}: nothing is erased");
            assert!(db.exists(), "{name}: residual data is kept");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn startup_residual_cleanup_recovers_a_suspicious_marker_without_a_keystore() {
        for (name, variant) in [
            ("dir", SuspiciousMarker::Directory),
            ("link", SuspiciousMarker::Symlink),
            ("bad-json", SuspiciousMarker::BadJson),
        ] {
            let dir = temp_dir(&format!("delete-recover-{name}"));
            let inner = test_core(dir.clone());
            std::fs::create_dir_all(&dir).unwrap();
            let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
            let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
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
                assert!(
                    dir.join("sentinel.bin").exists(),
                    "{name}: target untouched"
                );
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
        let inner = test_core(dir.clone());
        // A directory at the database path makes the whitelist sweep incomplete.
        std::fs::create_dir(dir.join(MESSAGES_DB_FILE)).unwrap();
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
    fn the_account_delete_path_bypasses_the_erase_failed_gate() {
        let (dir, inner, _clock, _events) = imported_core("delete-gate-exempt");
        inner.erase_failed.store(true, Ordering::SeqCst);
        assert_eq!(
            inner.messaging().err().map(|error| error.code),
            Some(ErrorCode::Internal),
            "normal commands stay behind the gate"
        );
        drop(
            inner
                .messaging_for_remediation()
                .expect("remediation access"),
        );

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
        assert!(
            marker.is_file(),
            "the directory was replaced by the intent file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_online_retry_with_a_non_empty_marker_directory_stays_blocked() {
        let (dir, inner, _clock, _events) = imported_core("delete-online-nonempty");
        let keystore = dir.join(KEYSTORE_FILE);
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
        assert!(
            keystore.exists(),
            "no request is sent and nothing is erased"
        );
        assert!(
            lock(&inner.messaging).is_none(),
            "the preflight fails before the database is opened"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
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
    fn report_submit_reaches_the_kernel_network_gate() {
        // A service build is fail-closed behind a locked vault, so import
        // first; the network gate stays closed (a fresh core never enabled it),
        // leaving the kernel's own gate as the first answerer.
        let (dir, inner, _clock, _events) = imported_core("report-gate");
        // The shell forwards the typed request to the kernel, whose
        // fail-closed gate answers before any network work when connectivity
        // is off.
        let error =
            tauri::async_runtime::block_on(inner.messaging().expect("service").report_submit(
                keel_contracts::report::ReportSubmitRequest {
                    target: keel_contracts::report::ReportTarget::Peer {
                        peer: "kl1not-a-real-address".to_string(),
                    },
                    category: keel_contracts::report::ReportCategory::Spam,
                    include_plaintext: false,
                },
            ))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Imports a vault on a throwaway data dir so the shell command has an
    /// unlocked session to forward through.
    fn relations_sync_core(name: &str) -> (CoreState, PathBuf) {
        let dir = temp_dir(name);
        let inner = test_core(dir.clone());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        (
            CoreState {
                inner: Arc::new(inner),
            },
            dir,
        )
    }

    /// Installs a logged-in messaging service whose HTTP is a canned mock, so
    /// the command wrapper is exercised without the network. Returns the mock
    /// and the account address (also a valid peer).
    async fn mock_relations_service(inner: &CoreInner) -> (Arc<MockHttp>, String) {
        const FAR_FUTURE: u64 = 4_000_000_000_000;
        let vault = inner.session_arc().expect("session");
        assert!(vault.network_enable().expect("network").enabled);
        let http = Arc::new(MockHttp::new());
        let service = Arc::new(
            MessagingService::open_ready(
                Arc::clone(&vault),
                inner.messaging_db_path().expect("db path"),
                "http://127.0.0.1:8787",
                Arc::clone(&http) as Arc<dyn HttpTransport>,
                Arc::new(MemoryTokenStore::new()),
                Arc::new(SystemClock::new()),
                Arc::clone(&inner.gate),
                ReadyOrigin::Unlock,
                LoginBoundary::NewLogin,
                inner.settings_store().expect("settings"),
                Arc::clone(&inner.messaging_events) as Arc<dyn MessagingEventSink>,
            )
            .expect("service"),
        );
        *lock(&inner.messaging) = Some(Arc::clone(&service));
        // This fixture replaces the production build path and its cached
        // service directly; clear the boundary import left pending so the
        // relations command continues to exercise the cached service.
        inner.login_boundary_gen.store(0, Ordering::SeqCst);
        let address = vault.chat_address().expect("address");
        http.push(
            200,
            format!(
                "{{\"challengeId\":\"challenge-1\",\"challenge\":\"{}\",\
                 \"iat\":1700000000,\"expiresAt\":{FAR_FUTURE},\"purpose\":\"login\"}}",
                base64url_encode(&[0x5A; 32])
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

    #[test]
    fn relations_sync_forwards_the_cursor_and_the_page() {
        tauri::async_runtime::block_on(async {
            let (state, dir) = relations_sync_core("relations-sync-shell");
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
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn relations_sync_maps_transport_failures() {
        tauri::async_runtime::block_on(async {
            let (state, dir) = relations_sync_core("relations-sync-errors");
            let (http, _address) = mock_relations_service(&state.inner).await;
            http.push_error(TransportError::Offline);

            let error = state
                .relations_sync(RelationsSyncRequest { cursor: None })
                .await
                .expect_err("offline");
            assert_eq!(error.code, ErrorCode::Network);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    const NL2_FAR_FUTURE: u64 = 4_000_000_000_000;
    const NL2_CHALLENGE: [u8; 32] = [0x5A; 32];

    #[derive(Default)]
    struct Nl2TokenStore {
        token: Mutex<Option<Zeroizing<String>>>,
        fail_clear: AtomicBool,
    }

    impl Nl2TokenStore {
        fn set_fail_clear(&self, fail: bool) {
            self.fail_clear.store(fail, Ordering::SeqCst);
        }
    }

    impl RefreshTokenStore for Nl2TokenStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            Ok(self
                .token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .as_ref()
                .map(|token| Zeroizing::new(token.to_string())))
        }

        fn store(&self, token: &str) -> Result<(), TokenError> {
            *self
                .token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                Some(Zeroizing::new(token.to_owned()));
            Ok(())
        }

        fn clear(&self) -> Result<(), TokenError> {
            if self.fail_clear.load(Ordering::SeqCst) {
                return Err(TokenError::Storage);
            }
            *self
                .token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            Ok(())
        }
    }

    struct Nl2WsConnector {
        connects: AtomicUsize,
        closes: Arc<AtomicUsize>,
    }

    impl Nl2WsConnector {
        fn new() -> Self {
            Self {
                connects: AtomicUsize::new(0),
                closes: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn connects(&self) -> usize {
            self.connects.load(Ordering::SeqCst)
        }

        fn closes(&self) -> usize {
            self.closes.load(Ordering::SeqCst)
        }
    }

    struct Nl2WsConnection {
        closes: Arc<AtomicUsize>,
        recv_step: usize,
    }

    impl WsConnection for Nl2WsConnection {
        fn send_text<'a>(&'a mut self, _text: String) -> WsFuture<'a, Result<(), TransportError>> {
            Box::pin(async { Ok(()) })
        }

        fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>> {
            let step = self.recv_step;
            self.recv_step += 1;
            Box::pin(async move {
                match step {
                    0 => Some(WsEvent::Text(
                        r#"{"type":"auth_ok","v":1,"data":{"accessExpiresAt":4000000000000}}"#
                            .to_owned(),
                    )),
                    1 => Some(WsEvent::Text(
                        r#"{"type":"resume_done","v":1,"data":{"lastSeq":0,"hasMore":false}}"#
                            .to_owned(),
                    )),
                    _ => std::future::pending::<Option<WsEvent>>().await,
                }
            })
        }

        fn close<'a>(&'a mut self, _code: u16) -> WsFuture<'a, ()> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {})
        }
    }

    impl WsConnector for Nl2WsConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
            self.connects.fetch_add(1, Ordering::SeqCst);
            let closes = Arc::clone(&self.closes);
            Box::pin(async move {
                Ok(Box::new(Nl2WsConnection {
                    closes,
                    recv_step: 0,
                }) as Box<dyn WsConnection>)
            })
        }
    }

    struct Nl2Harness {
        dir: PathBuf,
        state: CoreState,
        http: Arc<MockHttp>,
        tokens: Arc<Nl2TokenStore>,
        ws: Arc<Nl2WsConnector>,
    }

    fn nl2_state(
        name: &str,
    ) -> (
        PathBuf,
        CoreState,
        Arc<MockHttp>,
        Arc<Nl2TokenStore>,
        Arc<Nl2WsConnector>,
    ) {
        let dir = temp_dir(name);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(Nl2TokenStore::default());
        let ws = Arc::new(Nl2WsConnector::new());
        *lock(&inner.test_http) = Some(Arc::clone(&http) as Arc<dyn HttpTransport>);
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);
        *lock(&inner.test_ws) = Some(Arc::clone(&ws) as Arc<dyn WsConnector>);
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let state = CoreState { inner };
        (dir, state, http, tokens, ws)
    }

    fn nl2_import(name: &str) -> Nl2Harness {
        let (dir, state, http, tokens, ws) = nl2_state(name);
        state
            .inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        Nl2Harness {
            dir,
            state,
            http,
            tokens,
            ws,
        }
    }

    fn nl2_wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if condition() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn nl2_expiry_settings(secs: Option<u64>) -> SettingsUpdateRequest {
        SettingsUpdateRequest {
            patch: keel_contracts::settings::SettingsPatch {
                auto_decrypt: None,
                auto_lock_minutes: None,
                message_expiry_secs: Some(secs),
                cache_cleanup_interval: None,
            },
        }
    }

    fn nl2_push_login(http: &MockHttp, address: &str) {
        http.push(
            200,
            format!(
                "{{\"challengeId\":\"challenge-1\",\"challenge\":\"{}\",                 \"iat\":1700000000,\"expiresAt\":{NL2_FAR_FUTURE},\"purpose\":\"login\"}}",
                base64url_encode(&NL2_CHALLENGE)
            )
            .into_bytes(),
        );
        http.push(
            200,
            format!(
                "{{\"address\":\"{address}\",\"accessToken\":\"access-synthetic\",                 \"accessExpiresAt\":{NL2_FAR_FUTURE},\"refreshToken\":\"refresh-synthetic\",                 \"refreshExpiresAt\":{NL2_FAR_FUTURE},\"isNewAccount\":false}}"
            )
            .into_bytes(),
        );
    }

    fn nl2_seed_message(
        db: &MessageDb,
        dir: &std::path::Path,
        peer: &str,
        message_id: &str,
        media_id: Option<&str>,
        local_seq: i64,
        expire_at: Option<i64>,
    ) -> Option<(PathBuf, PathBuf)> {
        let expires = expire_at
            .map(|value| value.to_string())
            .unwrap_or_else(|| "NULL".to_owned());
        let messages_sql = format!(
            "INSERT INTO messages              (id, client_id, direction, peer, kind, status, sent_at, received_at, created_at,               local_seq, envelope, local_blob, nonce, unread, expire_at, deleted_at, exp_checked)              VALUES ('{message_id}', 'client-{message_id}', 1, '{peer}', 1, 'received', 10, 10, 10,               {local_seq}, X'0102', NULL, X'0304', 1, {expires}, NULL, 1);"
        );
        db.with_connection(|connection| {
            connection.execute_batch(&messages_sql)?;
            Ok::<(), keel_session::messaging::db::DbError>(())
        })
        .expect("seed message");
        let media_id = media_id?;
        let relative = format!("recv/{media_id}.ct");
        let media_sql = format!(
            "INSERT INTO media_objects              (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime,               plaintext_size, key_sealed, key_nonce, header, ciphertext_path, ciphertext_size,               chunk_bytes, chunks, direction, created_at)              VALUES ('upload-{media_id}', '{media_id}', '{message_id}', '{peer}', 'att-1', 'media',               'image', 'image/jpeg', 3, X'00', X'00', X'00', '{relative}', 3, 3, 1, 1, 10);"
        );
        db.with_connection(|connection| {
            connection.execute_batch(&media_sql)?;
            Ok::<(), keel_session::messaging::db::DbError>(())
        })
        .expect("seed media");
        let ciphertext = dir.join(MEDIA_OBJECTS_DIR).join(&relative);
        write_file(&ciphertext, &[1, 2, 3]);
        let received = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_RECEIVED_DIR)
            .join(format!("received-{media_id}.jpg"));
        write_file(&received, &[4, 5, 6]);
        Some((ciphertext, received))
    }

    fn nl2_message_alive(db: &MessageDb, message_id: &str) -> bool {
        let sql = format!(
            "SELECT COUNT(*) FROM messages WHERE id = '{message_id}' AND deleted_at IS NULL"
        );
        let count: i64 = db
            .with_connection(|connection| {
                Ok::<i64, keel_session::messaging::db::DbError>(
                    connection.query_row(&sql, [], |row| row.get(0))?,
                )
            })
            .expect("count messages");
        count > 0
    }

    fn nl2_message_content_cleared(db: &MessageDb, message_id: &str) -> bool {
        let sql = format!(
            "SELECT COUNT(*) FROM messages WHERE id = '{message_id}' AND deleted_at IS NOT NULL              AND envelope IS NULL AND local_blob IS NULL AND nonce IS NULL AND unread = 0"
        );
        let count: i64 = db
            .with_connection(|connection| {
                Ok::<i64, keel_session::messaging::db::DbError>(
                    connection.query_row(&sql, [], |row| row.get(0))?,
                )
            })
            .expect("count tombstones");
        count == 1
    }

    fn nl2_media_object_count(db: &MessageDb) -> i64 {
        db.with_connection(|connection| {
            Ok::<i64, keel_session::messaging::db::DbError>(
                connection.query_row("SELECT COUNT(*) FROM media_objects", [], |row| row.get(0))?,
            )
        })
        .expect("count media")
    }

    fn nl2_shutdown(inner: &CoreInner) {
        inner.stop_messaging_ws();
        if let Some(old) = lock(&inner.messaging).take() {
            old.db().close();
            drop(old);
        }
    }

    fn nl2_sink_events(inner: &CoreInner) -> Vec<RecordedSinkEvent> {
        inner.messaging_events.recorded_events()
    }

    fn nl2_assert_expired_event(
        events: &[RecordedSinkEvent],
        message_id: &str,
        media_id: &str,
    ) {
        let expired = events.iter().position(|event| {
            matches!(
                event,
                RecordedSinkEvent::MessagesExpired { message_ids, media_ids }
                    if message_ids == &vec![message_id.to_owned()]
                        && media_ids == &vec![media_id.to_owned()]
            )
        });
        let cleanup = events.iter().position(|event| {
            matches!(
                event,
                RecordedSinkEvent::CleanupEnqueued { media_ids }
                    if media_ids == &vec![media_id.to_owned()]
            )
        });
        let expired = expired.expect("messages-expired delivered through real sink");
        let cleanup = cleanup.expect("received cleanup enqueued after messages-expired");
        assert!(
            expired < cleanup,
            "messages-expired must precede shell cleanup enqueue"
        );
    }

    #[test]
    fn nl2_core_state_new_starts_with_pending_generation() {
        let dir = temp_dir("nl2-core-state-new");
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let state = CoreState::new(Arc::new(AndroidPlatform::new()), gate);
        assert_eq!(state.inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        nl2_shutdown(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nl2_cold_start_consumes_new_login_with_real_sink_and_caches() {
        let (dir, state, _http, _tokens, _ws) = nl2_state("nl2-cold-start");
        let inner = Arc::clone(&state.inner);
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        let vault = inner.session().expect("session");
        vault
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault import");
        let peer = vault.chat_address().expect("address");
        inner
            .settings_update(nl2_expiry_settings(Some(0)))
            .expect("settings");
        let db_path = inner.messaging_db_path().expect("db path");
        let db = MessageDb::open(&db_path).expect("pre-service db");
        let (ciphertext, received) =
            nl2_seed_message(&db, &dir, &peer, "m-old-1", Some("media-old-1"), 1, None)
                .expect("seeded");
        drop(db);

        let service = inner.messaging().expect("first service");
        assert_eq!(
            lock(&inner.open_ready_boundaries).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(service.db().is_open());
        assert!(!ciphertext.exists(), "ciphertext removed by boundary Phase B");
        assert!(nl2_wait_until(Duration::from_secs(2), || !received.exists()));
        assert!(nl2_message_content_cleared(service.db(), "m-old-1"));
        assert_eq!(nl2_media_object_count(service.db()), 0);
        let events = nl2_sink_events(&inner);
        nl2_assert_expired_event(&events, "m-old-1", "media-old-1");

        let again = inner.messaging().expect("cached service");
        assert!(Arc::ptr_eq(&service, &again));
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            1,
            "cache hit must not re-run open_ready"
        );
        drop(again);
        drop(service);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nl2_open_ready_failure_preserves_generation_and_retries_new_login() {
        let (dir, state, _http, _tokens, _ws) = nl2_state("nl2-open-ready-fail");
        let inner = Arc::clone(&state.inner);
        inner
            .session()
            .expect("session")
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault import");
        inner
            .settings_update(nl2_expiry_settings(Some(0)))
            .expect("settings");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 1);

        let lease = inner.gate.maintenance_lease().expect("lease");
        let error = match inner.messaging() {
            Ok(_) => panic!("open_ready fails under lease"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        assert!(lock(&inner.messaging).is_none());
        assert_eq!(
            lock(&inner.open_ready_boundaries).as_slice(),
            &[LoginBoundary::NewLogin]
        );
        drop(lease);

        let service = inner.messaging().expect("retry succeeds");
        assert_eq!(
            lock(&inner.open_ready_boundaries).as_slice(),
            &[LoginBoundary::NewLogin, LoginBoundary::NewLogin]
        );
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(service.db().is_open());
        drop(service);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nl2_cas_race_preserves_new_generation_and_rebuilds_new_login() {
        let harness = nl2_import("nl2-cas-race");
        let inner = Arc::clone(&harness.state.inner);
        assert_ne!(
            inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "import leaves a pending boundary"
        );
        // Consume the import boundary first, then simulate a logout/invalid
        // generation bump landing between open_ready peek and its success CAS.
        let first = inner.messaging().expect("initial service");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        nl2_shutdown(&inner);
        drop(first);
        inner.login_boundary_gen.store(1, Ordering::SeqCst);
        *lock(&inner.test_after_open_ready) = Some(Box::new(|core| {
            core.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        }));
        let raced = inner.messaging().expect("open_ready still returns service");
        assert_eq!(
            inner.login_boundary_gen.load(Ordering::SeqCst),
            2,
            "CAS failure must keep the newer generation"
        );

        let rebuilt = inner.messaging().expect("next access rebuilds");
        assert!(!Arc::ptr_eq(&raced, &rebuilt));
        assert!(!raced.db().is_open(), "stale service database closed");
        assert!(rebuilt.db().is_open());
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let boundaries = lock(&inner.open_ready_boundaries).clone();
        assert!(
            boundaries.len() >= 2 && boundaries.ends_with(&[LoginBoundary::NewLogin]),
            "rebuild after failed CAS must be NewLogin: {boundaries:?}"
        );
        drop(raced);
        drop(rebuilt);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&harness.dir);
    }

    #[test]
    fn nl2_lock_and_background_do_not_advance_generation_and_unlock_resumes() {
        let harness = nl2_import("nl2-lock-resume");
        let inner = Arc::clone(&harness.state.inner);
        let service = inner.messaging().expect("consume import boundary");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        drop(service);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();

        inner.soft_lock_gate_override.store(true, Ordering::SeqCst);
        inner.apply_resume(SOFT_LOCK_AFTER_MS);
        assert!(inner.soft_locked.load(Ordering::SeqCst));
        inner.on_backgrounded(1);
        inner.clear_soft_lock();
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(lock(&inner.open_ready_boundaries).len(), boundaries_before);

        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        inner.unlock(PASSWORD).expect("unlock");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let boundaries = lock(&inner.open_ready_boundaries).clone();
        assert_eq!(boundaries.len(), boundaries_before + 1);
        assert_eq!(boundaries.last(), Some(&LoginBoundary::Resume));
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&harness.dir);
    }

    #[test]
    fn nl2_real_sink_receives_b1_wall_clock_phase_a_events() {
        let harness = nl2_import("nl2-b1-sink");
        let inner = Arc::clone(&harness.state.inner);
        // Consume the import boundary and leave a ready cached service.
        drop(inner.messaging().expect("initial consume"));
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let peer = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        // Seed while no service generation is alive so the startup phase A
        // pass under test is the only thing that can observe and emit the row.
        nl2_shutdown(&inner);
        let db_path = inner.messaging_db_path().expect("db path");
        let db = MessageDb::open(&db_path).expect("db");
        let (ciphertext, received) = nl2_seed_message(
            &db,
            &harness.dir,
            &peer,
            "m-expired-1",
            Some("media-expired-1"),
            1,
            Some(1),
        )
        .expect("seeded");
        drop(db);
        inner.messaging_events.clear_recorded_events();

        let resumed = inner.messaging().expect("resume build");
        let boundaries = lock(&inner.open_ready_boundaries).clone();
        assert_eq!(boundaries.last(), Some(&LoginBoundary::Resume));
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(!ciphertext.exists());
        assert!(nl2_wait_until(Duration::from_secs(2), || !received.exists()));
        assert!(nl2_message_content_cleared(resumed.db(), "m-expired-1"));
        let events = nl2_sink_events(&inner);
        nl2_assert_expired_event(&events, "m-expired-1", "media-expired-1");
        drop(resumed);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&harness.dir);
    }

    async fn nl2_login(h: &Nl2Harness) -> String {
        let address = h
            .state
            .inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        h.state.inner.network_enable().expect("network gate");
        nl2_push_login(&h.http, &address);
        let status = h.state.session_login().await.expect("login");
        assert!(status.logged_in);
        address
    }

    fn nl2_wait_for_ws_connect(h: &Nl2Harness, count: usize) {
        assert!(
            nl2_wait_until(Duration::from_secs(3), || h.ws.connects() >= count),
            "WS connector should have been called {count} time(s)"
        );
    }

    fn nl2_wait_for_ws_close(h: &Nl2Harness, count: usize) {
        assert!(
            nl2_wait_until(Duration::from_secs(3), || h.ws.closes() >= count),
            "old WS task should have closed {count} time(s)"
        );
    }

    #[test]
    fn nl2_real_logout_success_retires_service_and_next_login_cleans_before_network() {
        tauri::async_runtime::block_on(async {
            let h = nl2_import("nl2-logout-success");
            let inner = Arc::clone(&h.state.inner);
            drop(inner.messaging().expect("consume import boundary"));
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            inner
                .settings_update(nl2_expiry_settings(Some(0)))
                .expect("settings");
            let address = inner
                .session()
                .expect("session")
                .chat_address()
                .expect("address");
            inner.network_enable().expect("network gate");
            let service = inner.messaging().expect("cached service");
            let (ciphertext, received) = nl2_seed_message(
                service.db(),
                &h.dir,
                &address,
                "m-logout-1",
                Some("media-logout-1"),
                1,
                None,
            )
            .expect("seeded");
            let temp_plain = write_file(
                &h.dir.join(MEDIA_ROOT_DIR).join("kernel").join("plain.tmp"),
                &[7, 8, 9],
            );
            drop(service);
            nl2_push_login(&h.http, &address);
            let status = h.state.session_login().await.expect("login");
            assert!(status.logged_in);
            nl2_wait_for_ws_connect(&h, 1);
            assert!(nl2_message_alive(&service_db(&inner), "m-logout-1"));

            let old = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("logged-in service");
            inner.messaging_events.clear_recorded_events();
            let response = h.state.session_logout().await.expect("logout");
            assert!(response.logged_out);
            assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert!(lock(&inner.messaging).is_none());
            assert!(!old.db().is_open(), "old database closed on logout");
            assert!(lock(&inner.ws).is_none(), "old WS supervisor stopped");
            nl2_wait_for_ws_close(&h, 1);
            assert!(nl2_wait_until(Duration::from_secs(3), || {
                Arc::strong_count(&old) == 1
            }));
            assert!(nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )));
            drop(old);

            // The message survived logout; the next login's first messaging()
            // runs NewLogin cleanup before the network call, and a failed
            // network login still leaves local data cleared and gen consumed.
            inner.messaging_events.clear_recorded_events();
            h.http.push_error(TransportError::Offline);
            let err = match h.state.session_login().await {
                Ok(_) => panic!("offline login must fail"),
                Err(error) => error,
            };
            assert_eq!(err.code, ErrorCode::Network);
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert_eq!(
                lock(&inner.open_ready_boundaries).last(),
                Some(&LoginBoundary::NewLogin)
            );
            assert!(!ciphertext.exists(), "boundary cleanup removed ciphertext");
            assert!(nl2_wait_until(Duration::from_secs(2), || {
                !received.exists()
            }));
            assert!(!temp_plain.exists(), "kernel temp plaintext cleared");
            let rebuilt = inner.messaging().expect("cached rebuilt service");
            assert!(nl2_message_content_cleared(rebuilt.db(), "m-logout-1"));
            assert_eq!(nl2_media_object_count(rebuilt.db()), 0);
            let events = nl2_sink_events(&inner);
            nl2_assert_expired_event(&events, "m-logout-1", "media-logout-1");
            let boundaries_before_success = lock(&inner.open_ready_boundaries).len();
            drop(rebuilt);
            inner.messaging_events.clear_recorded_events();

            nl2_push_login(&h.http, &address);
            let status = h.state.session_login().await.expect("second login");
            assert!(status.logged_in);
            assert_eq!(
                lock(&inner.open_ready_boundaries).len(),
                boundaries_before_success,
                "successful login reuses the cached service"
            );
            assert!(nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: true }
            )));
            nl2_wait_for_ws_connect(&h, 2);
            let _ = h.state.session_logout().await;
            nl2_wait_for_ws_close(&h, 2);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&h.dir);
        });
    }

    fn service_db(inner: &CoreInner) -> Arc<MessageDb> {
        Arc::clone(lock(&inner.messaging).as_ref().expect("service").db())
    }

    #[test]
    fn nl2_logout_failure_keeps_generation_ws_slot_and_db_until_retry() {
        tauri::async_runtime::block_on(async {
            let h = nl2_import("nl2-logout-failure");
            let inner = Arc::clone(&h.state.inner);
            drop(inner.messaging().expect("consume import boundary"));
            inner
                .settings_update(nl2_expiry_settings(Some(0)))
                .expect("settings");
            let _address = nl2_login(&h).await;
            nl2_wait_for_ws_connect(&h, 1);
            let old = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("logged-in service");
            h.tokens.set_fail_clear(true);
            inner.messaging_events.clear_recorded_events();

            let err = match h.state.session_logout().await {
                Ok(_) => panic!("token clear failure must fail logout"),
                Err(error) => error,
            };
            assert_eq!(err.code, ErrorCode::Internal);
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            let cached = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("slot preserved");
            assert!(Arc::ptr_eq(&old, &cached));
            assert!(old.db().is_open());
            assert!(lock(&inner.ws).is_some(), "WS supervisor stays running");
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(h.ws.closes(), 0, "WS must not be stopped on failed logout");
            assert!(!nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )));
            drop(cached);

            h.tokens.set_fail_clear(false);
            let response = h.state.session_logout().await.expect("retry logout");
            assert!(response.logged_out);
            assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert!(lock(&inner.messaging).is_none());
            assert!(!old.db().is_open());
            nl2_wait_for_ws_close(&h, 1);
            drop(old);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&h.dir);
        });
    }

    #[test]
    fn nl2_forced_invalidation_via_refresh_401_is_rebuilt_with_new_login() {
        tauri::async_runtime::block_on(async {
            let h = nl2_import("nl2-forced-invalidation");
            let inner = Arc::clone(&h.state.inner);
            drop(inner.messaging().expect("consume import boundary"));
            inner
                .settings_update(nl2_expiry_settings(Some(0)))
                .expect("settings");
            let _address = nl2_login(&h).await;
            nl2_wait_for_ws_connect(&h, 1);
            let service = inner.messaging().expect("logged-in service");
            let address = inner
                .session()
                .expect("session")
                .chat_address()
                .expect("address");
            let (ciphertext, received) = nl2_seed_message(
                service.db(),
                &h.dir,
                &address,
                "m-invalidated-1",
                Some("media-invalidated-1"),
                1,
                None,
            )
            .expect("seeded");
            drop(service);
            let old = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("cached service");
            inner.messaging_events.clear_recorded_events();

            // Authenticated request 401 -> refresh 401 -> end_session() emits
            // SessionUpdated{logged_in:false} through the real sink.
            h.http.push(401, b"{}".to_vec());
            h.http.push(401, b"{}".to_vec());
            let err = h
                .state
                .relations_sync(RelationsSyncRequest { cursor: None })
                .await
                .expect_err("refresh 401 ends the session");
            assert_eq!(err.code, ErrorCode::AuthFailed);
            assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert!(lock(&inner.ws).is_none(), "sink stopped the old WS");
            nl2_wait_for_ws_close(&h, 1);
            assert!(nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )));
            // The synchronous sink callback must not lock messaging or close
            // the database; the old service is retired by cache defense.
            assert!(Arc::ptr_eq(
                &old,
                lock(&inner.messaging)
                    .as_ref()
                    .expect("old slot still cached")
            ));
            assert!(old.db().is_open());
            inner.messaging_events.clear_recorded_events();

            let rebuilt = inner.messaging().expect("rebuild NewLogin");
            assert!(!Arc::ptr_eq(&old, &rebuilt));
            assert!(!old.db().is_open(), "cache defense closed old database");
            assert!(rebuilt.db().is_open());
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert_eq!(
                lock(&inner.open_ready_boundaries).last(),
                Some(&LoginBoundary::NewLogin)
            );
            assert!(!ciphertext.exists());
            assert!(nl2_wait_until(Duration::from_secs(2), || {
                !received.exists()
            }));
            assert!(nl2_message_content_cleared(
                rebuilt.db(),
                "m-invalidated-1"
            ));
            assert_eq!(nl2_media_object_count(rebuilt.db()), 0);
            let events = nl2_sink_events(&inner);
            nl2_assert_expired_event(&events, "m-invalidated-1", "media-invalidated-1");
            assert!(nl2_wait_until(Duration::from_secs(3), || {
                Arc::strong_count(&old) == 1
            }));
            drop(old);
            drop(rebuilt);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&h.dir);
        });
    }

    #[test]
    fn nl2_cache_defense_while_locked_never_returns_cached_service() {
        let h = nl2_import("nl2-locked-defense");
        let inner = Arc::clone(&h.state.inner);
        drop(inner.messaging().expect("consume import boundary"));
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let old = inner.messaging().expect("cached service");
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        inner.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        let error = match inner.messaging() {
            Ok(_) => panic!("locked vault must not return cached service"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(lock(&inner.messaging).is_none());
        assert!(!old.db().is_open());
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 1);
        assert_eq!(
            lock(&inner.open_ready_boundaries).last(),
            Some(&LoginBoundary::NewLogin)
        );
        drop(old);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&h.dir);
    }

    #[test]
    fn nl2_transient_refresh_failures_do_not_invalidate_or_cleanup() {
        tauri::async_runtime::block_on(async {
            let h = nl2_import("nl2-transient-failure");
            let inner = Arc::clone(&h.state.inner);
            drop(inner.messaging().expect("consume import boundary"));
            inner
                .settings_update(nl2_expiry_settings(Some(0)))
                .expect("settings");
            let _address = nl2_login(&h).await;
            nl2_wait_for_ws_connect(&h, 1);
            let service = inner.messaging().expect("logged-in service");
            let address = inner
                .session()
                .expect("session")
                .chat_address()
                .expect("address");
            let (ciphertext, received) = nl2_seed_message(
                service.db(),
                &h.dir,
                &address,
                "m-transient-1",
                Some("media-transient-1"),
                1,
                None,
            )
            .expect("seeded");
            drop(service);
            let old = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("cached service");
            inner.messaging_events.clear_recorded_events();

            // Ordinary refresh 5xx.
            h.http.push(401, b"{}".to_vec());
            h.http.push(503, b"{}".to_vec());
            assert!(h
                .state
                .relations_sync(RelationsSyncRequest { cursor: None })
                .await
                .is_err());
            // Ordinary refresh timeout.
            h.http.push(401, b"{}".to_vec());
            h.http.push_error(TransportError::Unanswered {
                kind: UnansweredKind::Timeout,
            });
            assert!(h
                .state
                .relations_sync(RelationsSyncRequest { cursor: None })
                .await
                .is_err());

            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            let cached = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("cached service kept");
            assert!(Arc::ptr_eq(&old, &cached));
            assert!(old.db().is_open());
            assert!(lock(&inner.ws).is_some(), "WS supervisor stays running");
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(h.ws.closes(), 0);
            assert!(nl2_message_alive(old.db(), "m-transient-1"));
            assert!(ciphertext.exists());
            assert!(received.exists());
            assert!(!nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )));
            let boundaries = lock(&inner.open_ready_boundaries).len();
            drop(cached);
            drop(old);
            // Cleanly end the session for teardown.
            if h.state.session_logout().await.is_ok() {
                assert!(lock(&inner.open_ready_boundaries).len() >= boundaries);
            }
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&h.dir);
        });
    }

    #[test]
    fn nl2_erase_and_import_advance_generation_and_rebuild_new_login() {
        let h = nl2_import("nl2-erase-import");
        let inner = Arc::clone(&h.state.inner);
        assert_ne!(
            inner.login_boundary_gen.load(Ordering::SeqCst),
            0,
            "import success leaves a pending generation"
        );
        assert_eq!(
            lock(&inner.open_ready_boundaries).last(),
            Some(&LoginBoundary::NewLogin),
            "import readiness build consumes NewLogin"
        );
        inner.messaging_events.clear_recorded_events();

        inner.erase_local_data().expect("erase succeeds");
        assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert!(lock(&inner.messaging).is_none());
        assert!(!h.dir.join(MESSAGES_DB_FILE).exists());
        assert!(!h.dir.join(SETTINGS_FILE).exists());
        assert!(!h.dir.join(MEDIA_OBJECTS_DIR).exists());
        assert!(
            nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )),
            "erase_credentials emitted through the real sink without deadlock"
        );

        // A new import after the complete erase rebuilds through NewLogin and
        // leaves the next login boundary pending.
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import after erase");
        assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&inner.open_ready_boundaries).last(),
            Some(&LoginBoundary::NewLogin)
        );
        let before = lock(&inner.open_ready_boundaries).len();
        let rebuilt = inner.messaging().expect("first rebuild after import");
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            before + 1,
            "pending import boundary forces one NewLogin rebuild"
        );
        assert_eq!(
            lock(&inner.open_ready_boundaries).last(),
            Some(&LoginBoundary::NewLogin)
        );
        drop(rebuilt);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&h.dir);
    }
}
