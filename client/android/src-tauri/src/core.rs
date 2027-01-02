use std::path::{Path, PathBuf};
use std::fs::OpenOptions;
use std::io::Write as _;
#[cfg(debug_assertions)]
use std::sync::atomic::AtomicI64;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use keel_contracts::account::{
    AccountDeletePhase, AccountDeleteRequest, AccountDeleteResponse, AccountDeleteStatusResponse,
};
use keel_contracts::cache::{CacheClearRequest, CacheClearResponse, CacheStatsResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{
    AppLockedPayload, BioInvalidatedCode, BioInvalidatedPayload, SoftLockedPayload,
    APP_LOCKED_EVENT, BIO_INVALIDATED_EVENT, CONNECTION_ERROR_EVENT, MEDIA_DOWNLOAD_PROGRESS_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGES_EXPIRED_EVENT, PUSH_WAKE_EVENT,
    RECEIPT_UPDATED_EVENT, RELATION_UPDATED_EVENT, REQUEST_UPDATED_EVENT, SESSION_UPDATED_EVENT,
    SOFT_LOCKED_EVENT, WS_STATUS_EVENT, WsConnectionState, WsStatusPayload,
};
use keel_contracts::events::PushWakePayload;
use keel_contracts::media::{
    MediaAckRequest, MediaAckResponse, MediaCancelRequest, MediaCancelResponse,
    MediaDownloadRequest, MediaDownloadResponse, MediaPayload, MediaPlaintextSource,
    MediaUploadRequest, MediaUploadResponse,
};
use keel_contracts::messaging::{
    BlockListRequest, BlockListResponse, BlockRemoveResponse, BlockRequest, BlockedAddress,
    ContactNoteSetRequest,
    ContactNoteSetResponse, ConversationListResponse, ConversationLocalDeleteResponse,
    ConversationMarkReadResponse, ConversationPreferenceResponse, ConversationSummary,
    DirectoryLookupRequest, DirectoryLookupResponse, MessageAckRequest,
    MessageAckResponse, MessageListRequest, MessageListResponse, MessagePeerGetRequest,
    MessagePeerGetResponse, MessageRevealRequest, MessageRevealResponse, MessageRetryRequest,
    MessageRetryResponse, MessageSendRequest, MessageSendResponse, NetworkEnableResponse,
    NetworkProbeResponse, PeerProfileGetRequest, PeerProfileGetResponse, ProfileGetResponse,
    ProfileSetRequest, ProfileSetResponse, RelationsSyncRequest, RelationsSyncResponse,
    RequestAcceptRequest, RequestListResponse, RequestRejectRequest, RequestRejectResponse,
    SessionLoginRequest, SessionLogoutResponse, SessionStatus, SyncPullRequest, SyncPullResponse,
    is_valid_message_id,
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
    VaultExportMnemonicResponse, VaultImportRequest, VaultLockReason,
    VaultState, VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_platform::{
    evaluate_lock, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, LockAction,
    PlatformError, PlatformErrorCode, PushPermission, PushRegistrar, PushStatus,
};
use keel_session::messaging::clock::{Clock as _, SystemClock};
use keel_session::messaging::error::TransportError;
use keel_session::messaging::events::{MessagingEvent, MessagingEventSink};
use keel_session::messaging::http;
use keel_session::messaging::membership::account_tag;
use keel_session::messaging::session::AccountDeleteAccepted;
#[cfg(not(target_os = "android"))]
use keel_session::messaging::tokens::MemoryTokenStore;
use keel_session::messaging::tokens::{
    decode as decode_refresh_credential, CredentialState, RefreshCredential, RefreshTokenStore,
};
#[cfg(target_os = "android")]
use keel_session::messaging::tokens::TokenError;
use keel_session::messaging::transport::{
    HttpMethod, HttpRequest, HttpTransport, ReqwestTransport,
};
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
use zeroize::{Zeroize, Zeroizing};

use crate::clock::{Clock, PlatformClock};
use crate::error;
use crate::media::received::received_file_name;
use crate::platform::{AndroidPlatform, BIO_BLOB_REF};

/// Android's FLAG_SECURE bridge is result-bearing; the shared trait stays
/// void for portability. The shell calls this checked path so a failed or
/// unconfirmed window flag update fails closed instead of being swallowed.
trait CheckedSecureScreen {
    fn apply_secure_checked(&self, secure: bool) -> Result<(), PlatformError>;
}

#[cfg(target_os = "android")]
impl CheckedSecureScreen for AndroidPlatform {
    fn apply_secure_checked(&self, secure: bool) -> Result<(), PlatformError> {
        self.set_secure_checked(secure)
    }
}

#[cfg(not(target_os = "android"))]
impl CheckedSecureScreen for AndroidPlatform {
    fn apply_secure_checked(&self, _secure: bool) -> Result<(), PlatformError> {
        Ok(())
    }
}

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
/// Per-account terminal-session invalidation marker (4401/4403/4409).
const SESSION_INVALIDATED_MARKER_FILE: &str = "session-invalidated.v1.json";
/// Persistent "WebView storage still owes a clear" marker. Written before the
/// keystore is destroyed so a crash or a failed WebView clear stays visible
/// across restarts until the WebView-ready pass verifies the clear.
const WEBVIEW_CLEAR_PENDING_FILE: &str = "webview-clear-pending.v1";
/// Durable physical WebView-directory scrub state owned by MainActivity before
/// WebView creation. Independent of the JS readback-clear marker above.
const WEBVIEW_DISK_SCRUB_FILE: &str = "webview-disk-scrub.v1";
const SESSION_INVALIDATION_CLOSE_CODES: [u16; 3] = [4401, 4403, 4409];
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
/// already happened, or the caller must submit the signed server request via
/// the ordinary service or the delete-dedicated direct TLS transport while a
/// 4409 invalidation gate is active.
/// Why the shell is running the shared local erase. Account deletion and a
/// duress wipe remove the same full data list; the reason only names the path
/// in diagnostics and keeps the two entry points explicit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EraseReason {
    AccountDelete,
    Duress,
}

impl EraseReason {
    fn label(self) -> &'static str {
        match self {
            Self::AccountDelete => "account erase",
            Self::Duress => "duress wipe",
        }
    }
}

enum AccountDeleteOutcome {
    Local(AccountDeleteResponse),
    Online {
        service: Arc<MessagingService>,
        address: String,
        nonce: String,
    },
    Direct {
        address: String,
        nonce: String,
    },
}

impl std::fmt::Debug for AccountDeleteOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Local(response) => f.debug_tuple("Local").field(response).finish(),
            Self::Online { .. } => f.write_str("Online(<service>)"),
            Self::Direct { .. } => f.write_str("Direct"),
        }
    }
}

enum AccountDeleteStatusStep {
    Immediate(AccountDeleteStatusResponse),
    Query {
        address: String,
        nonce: String,
        known_task_id: Option<String>,
    },
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectRefreshResponse {
    address: String,
    access_token: String,
    refresh_token: String,
    refresh_expires_at: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectDeleteChallenge {
    challenge_id: String,
    challenge: String,
    purpose: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectDeleteAccepted {
    task_id: String,
    accepted_at: u64,
    #[serde(default)]
    already_accepted: Option<bool>,
    #[serde(default)]
    nonce: Option<String>,
}

fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn canonical_delete_nonce(nonce: &str) -> Option<Vec<u8>> {
    let bytes = http::base64url_decode(nonce)?;
    if !(16..=32).contains(&bytes.len()) || http::base64url_encode(&bytes) != nonce {
        return None;
    }
    Some(bytes)
}

async fn direct_account_delete_request(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: String,
) -> Result<Vec<u8>, CommandError> {
    let mut request = HttpRequest::new(method, url);
    request.bearer = bearer.map(|token| Zeroizing::new(token.to_owned()));
    request.body = Some(body.into_bytes());
    request.headers.push((
        "x-keel-platform".to_owned(),
        http::client_platform().to_owned(),
    ));
    let response = transport
        .send(request)
        .await
        .map_err(CommandError::from)?;
    if !(200..=299).contains(&response.status) {
        return Err(CommandError::from(TransportError::server(
            response.status,
            None,
            response.retry_after_ms,
        )));
    }
    Ok(response.body)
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
/// Strict on-disk shape of the session-invalidation marker. Only the
/// canonical account tag hash and the terminal close code are persisted.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionInvalidationMarker {
    version: u8,
    account_tag: Option<String>,
    close_code: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SessionInvalidationMarkerState {
    Missing,
    Valid(SessionInvalidationMarker),
    Corrupt,
}

impl SessionInvalidationMarkerState {
    fn is_active(&self) -> bool {
        !matches!(self, Self::Missing)
    }
}

fn is_valid_account_tag(tag: &str) -> bool {
    tag.len() == 64
        && tag
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn parse_session_invalidation_marker(bytes: &[u8]) -> SessionInvalidationMarkerState {
    if bytes.len() > 4096 {
        return SessionInvalidationMarkerState::Corrupt;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return SessionInvalidationMarkerState::Corrupt;
    };
    let Some(body) = text.trim().strip_prefix('{').and_then(|s| s.strip_suffix('}')) else {
        return SessionInvalidationMarkerState::Corrupt;
    };
    if body.contains('\\') {
        return SessionInvalidationMarkerState::Corrupt;
    }
    let mut version: Option<u8> = None;
    let mut account_tag_seen = false;
    let mut account_tag: Option<String> = None;
    let mut close_code: Option<u16> = None;
    for field in body.split(',') {
        let field = field.trim();
        if field.is_empty() {
            return SessionInvalidationMarkerState::Corrupt;
        }
        let Some((key, value)) = field.split_once(':') else {
            return SessionInvalidationMarkerState::Corrupt;
        };
        let key = key.trim();
        let Some(key) = key
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
        else {
            return SessionInvalidationMarkerState::Corrupt;
        };
        let value = value.trim();
        match key {
            "version" => {
                if version.is_some() {
                    return SessionInvalidationMarkerState::Corrupt;
                }
                let Ok(parsed) = value.parse::<u8>() else {
                    return SessionInvalidationMarkerState::Corrupt;
                };
                version = Some(parsed);
            }
            "accountTag" => {
                if account_tag_seen {
                    return SessionInvalidationMarkerState::Corrupt;
                }
                account_tag_seen = true;
                if value == "null" {
                    account_tag = None;
                } else {
                    let Some(tag) = value
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                    else {
                        return SessionInvalidationMarkerState::Corrupt;
                    };
                    if !is_valid_account_tag(tag) {
                        return SessionInvalidationMarkerState::Corrupt;
                    }
                    account_tag = Some(tag.to_owned());
                }
            }
            "closeCode" => {
                if close_code.is_some() {
                    return SessionInvalidationMarkerState::Corrupt;
                }
                let Ok(parsed) = value.parse::<u16>() else {
                    return SessionInvalidationMarkerState::Corrupt;
                };
                close_code = Some(parsed);
            }
            _ => return SessionInvalidationMarkerState::Corrupt,
        }
    }
    let (Some(version), Some(close_code)) = (version, close_code) else {
        return SessionInvalidationMarkerState::Corrupt;
    };
    if version != 1 || !account_tag_seen || !SESSION_INVALIDATION_CLOSE_CODES.contains(&close_code) {
        return SessionInvalidationMarkerState::Corrupt;
    }
    SessionInvalidationMarkerState::Valid(SessionInvalidationMarker {
        version,
        account_tag,
        close_code,
    })
}

fn read_session_invalidation_marker_at(path: &Path) -> SessionInvalidationMarkerState {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            SessionInvalidationMarkerState::Missing
        }
        Err(_) => SessionInvalidationMarkerState::Corrupt,
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return SessionInvalidationMarkerState::Corrupt;
            }
            match std::fs::read(path) {
                Ok(bytes) => parse_session_invalidation_marker(&bytes),
                Err(_) => SessionInvalidationMarkerState::Corrupt,
            }
        }
    }
}

/// Read-only fail-closed marker probe: a present marker is active even when
/// corrupt, unreadable or an I/O error occurred; only a missing path is
/// inactive. Never takes the vault, database or network locks.
fn session_invalidation_active_at(path: &Path) -> bool {
    read_session_invalidation_marker_at(path).is_active()
}

fn fsync_parent_dir(path: &Path) -> bool {
    #[cfg(unix)]
    {
        let Some(parent) = path.parent() else {
            return false;
        };
        match std::fs::File::open(parent) {
            Ok(dir) => dir.sync_all().is_ok(),
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        true
    }
}

fn serialize_session_invalidation_marker(marker: &SessionInvalidationMarker) -> Vec<u8> {
    let tag = match &marker.account_tag {
        Some(tag) => format!("\"{tag}\""),
        None => "null".to_owned(),
    };
    format!(
        "{{\"version\":{},\"accountTag\":{},\"closeCode\":{}}}",
        marker.version, tag, marker.close_code
    )
    .into_bytes()
}

fn write_session_invalidation_marker_at(
    path: &Path,
    marker: &SessionInvalidationMarker,
) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".session-invalidated-{}-{seq}.tmp",
        std::process::id()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&tmp) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let bytes = serialize_session_invalidation_marker(marker);
    let ok = file.write_all(&bytes).is_ok()
        && file.sync_all().is_ok()
        && {
            drop(file);
            set_private_file(&tmp);
            std::fs::rename(&tmp, path).is_ok()
        };
    if !ok {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    fsync_parent_dir(path)
}

fn remove_session_invalidation_marker_at(path: &Path) -> bool {
    let removed = match std::fs::remove_file(path) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    };
    removed && fsync_parent_dir(path)
}

/// Read-only fail-closed probe for the persistent WebView-clear marker: any
/// existing entry (including a corrupt/unreadable one) counts as pending.
fn webview_clear_pending_at(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

fn write_webview_clear_pending_at(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".webview-clear-{}-{seq}.tmp",
        std::process::id()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&tmp) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let ok = file.write_all(b"1").is_ok()
        && file.sync_all().is_ok()
        && {
            drop(file);
            set_private_file(&tmp);
            std::fs::rename(&tmp, path).is_ok()
        };
    if !ok {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    fsync_parent_dir(path)
}

fn remove_webview_clear_pending_at(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
        Ok(metadata) if metadata.is_dir() => false,
        Ok(_) => {
            let removed = match std::fs::remove_file(path) {
                Ok(()) => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => false,
            };
            removed && fsync_parent_dir(path)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WebviewDiskScrubState {
    Missing,
    Armed,
    Required,
    Failed,
    Success,
    Invalid,
}

impl WebviewDiskScrubState {
    fn wire(self) -> Option<&'static [u8]> {
        match self {
            Self::Missing => None,
            Self::Armed => Some(b"armed"),
            Self::Required => Some(b"required"),
            Self::Failed => Some(b"required failed"),
            Self::Success => Some(b"required success"),
            Self::Invalid => None,
        }
    }

    fn is_valid_present(self) -> bool {
        matches!(
            self,
            Self::Armed | Self::Required | Self::Failed | Self::Success
        )
    }
}

fn webview_disk_scrub_state_at(path: &Path) -> WebviewDiskScrubState {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return WebviewDiskScrubState::Missing;
        }
        Err(_) => return WebviewDiskScrubState::Invalid,
    };
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return WebviewDiskScrubState::Invalid;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return WebviewDiskScrubState::Invalid;
    };
    match String::from_utf8_lossy(&bytes).trim() {
        "armed" => WebviewDiskScrubState::Armed,
        "required" => WebviewDiskScrubState::Required,
        "required failed" => WebviewDiskScrubState::Failed,
        "required success" => WebviewDiskScrubState::Success,
        _ => WebviewDiskScrubState::Invalid,
    }
}

fn write_webview_disk_scrub_state_at(path: &Path, state: WebviewDiskScrubState) -> bool {
    let Some(bytes) = state.wire() else {
        return false;
    };
    let Some(parent) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".webview-disk-scrub-{}-{seq}.tmp",
        std::process::id()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&tmp) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let ok = file.write_all(bytes).is_ok()
        && file.sync_all().is_ok()
        && {
            drop(file);
            set_private_file(&tmp);
            std::fs::rename(&tmp, path).is_ok()
        };
    if !ok {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    fsync_parent_dir(path)
}

fn remove_webview_disk_scrub_at(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
        Ok(metadata) if metadata.is_dir() => false,
        Ok(_) => match std::fs::remove_file(path) {
            Ok(()) => fsync_parent_dir(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        },
    }
}

/// Kotlin uses the same strict predicate before removing app_webview. Only a
/// missing path or a regular zero-length file proves the keystore is gone.
fn webview_keystore_destroyed_at(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Ok(metadata) => {
            metadata.file_type().is_file()
                && !metadata.file_type().is_symlink()
                && metadata.len() == 0
        }
        Err(_) => false,
    }
}

/// Process-wide shell invalidation bookkeeping shared by the event sink and
/// core state. It holds no secrets and never persists the address.
#[derive(Debug, Default)]
struct InvalidationShared {
    /// Terminal invalidation observed in memory (marker write may have failed).
    pending: AtomicBool,
    /// Received-only cleanup owed or failed; session_login must not proceed.
    cleanup_pending: AtomicBool,
    /// Whether the first received-only cleanup pass has been attempted since
    /// the invalidation gate became active (cold start included).
    cleanup_attempted: AtomicBool,
    /// Advances on every explicit unlock attempt, lock/wipe/erase/invalidate
    /// and new-vault commit/import; old fresh-unlock proofs stop matching.
    recovery_epoch: AtomicU64,
    /// Epoch of the last explicit unlock success while the gate was active.
    fresh_unlock_verified_epoch: AtomicU64,
    /// Terminal close code observed in memory (0 = none), used when the
    /// marker cannot be read/written.
    terminal_close_code: AtomicU32,
    /// Single retry task already scheduled.
    retry_scheduled: AtomicBool,
    /// Single async forced-lock task already scheduled.
    force_lock_scheduled: AtomicBool,
}

impl InvalidationShared {
    fn bump_epoch(&self) -> u64 {
        let epoch = self.recovery_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.fresh_unlock_verified_epoch.store(0, Ordering::SeqCst);
        epoch
    }
}

/// Paths needed for the shared received-only cleanup. `startup_maintenance`
/// clears the kernel view cache, the shell `received/` tree and clipboard
/// staging only.
struct InvalidationCleanupContext {
    db_path: PathBuf,
    dirs: crate::cache::ShellCacheDirs,
}

fn shell_cache_dirs_from(data: &Path, files: &Path) -> crate::cache::ShellCacheDirs {
    let shell = data.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR);
    crate::cache::ShellCacheDirs {
        received: shell.join(MEDIA_RECEIVED_DIR),
        drafts: shell.join(MEDIA_DRAFTS_DIR),
        shell_root: shell,
        camera_staging: files.join(CAMERA_STAGING_DIR),
        clipboard_staging: files.join(CLIPBOARD_STAGING_DIR),
        legacy: files.join(LEGACY_FILES_MEDIA_DIR),
        files_root: files.to_path_buf(),
    }
}

fn platform_files_dir(data_dir: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        crate::platform::android::bridge::files_dir().ok()
    }
    #[cfg(not(target_os = "android"))]
    {
        Some(data_dir.join(FILES_DIR))
    }
}

fn cleanup_context_for(data_dir: Option<&Path>) -> Option<InvalidationCleanupContext> {
    let data = data_dir?;
    let files = platform_files_dir(data)?;
    Some(InvalidationCleanupContext {
        db_path: data.join(MESSAGES_DB_FILE),
        dirs: shell_cache_dirs_from(data, &files),
    })
}

/// Shared received-only cleanup for every marker-active path: lease first,
/// then `cleanup_ops`, then kernel view cache + shell `received/` only.
fn run_received_only_cleanup(
    gate: &Arc<StorageGate>,
    context: Option<&InvalidationCleanupContext>,
    lease_timeout: Duration,
) -> bool {
    let Some(context) = context else {
        log_warn("received-only cleanup skipped: cleanup paths unavailable");
        return false;
    };
    match gate.maintenance_lease_timeout(lease_timeout) {
        Ok(Some(lease)) => {
            let _guard = crate::cache::lock_cleanup();
            let outcome = crate::cache::startup_maintenance(&lease, &context.db_path, &context.dirs);
            let ok = outcome.ok;
            drop(_guard);
            drop(lease);
            if !ok {
                log_warn("received-only cleanup incomplete");
            }
            ok
        }
        Ok(None) => {
            log_warn("received-only cleanup skipped: storage fence busy");
            false
        }
        Err(_) => {
            log_warn("received-only cleanup skipped: storage fence unavailable");
            false
        }
    }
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
pub(crate) const MEDIA_ROOT_DIR: &str = "media-tmp";
pub(crate) const MEDIA_SHELL_DIR: &str = "shell";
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
/// Clipboard image copies stage here through FileProvider; like received
/// copies it is a plaintext export cleared on lock/logout/exit/invalidation,
/// startup maintenance, cache clear and erase.
const CLIPBOARD_STAGING_DIR: &str = "clipboard-staging";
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
    /// Notification-click wake with an optional canonical 22-char message id;
    /// never carries push content or addresses.
    fn emit_push_wake(&self, message_id: Option<&str>);
    /// Production implementations store the app handle; tests ignore it.
    fn set_app(&self, _app: tauri::AppHandle) {}
}

pub(crate) fn normalize_push_message_id(message_id: Option<String>) -> Option<String> {
    message_id.filter(|value| is_valid_message_id(value))
}

pub(crate) fn normalize_push_mid(raw: &str) -> Option<String> {
    if raw.is_empty() {
        None
    } else {
        normalize_push_message_id(Some(raw.to_owned()))
    }
}

/// Stops the camera barrier silently for a forced invalidation: no
/// `app-locked` event and no ordinary lock cleanup.
fn stop_scanner_for_invalidation() {
    // The barrier closes before the camera stops: `end` is an atomic write
    // plus a bounded wait for the one publish that may be in flight, so a
    // successful return means no `scan-result` / `scan-error` can follow,
    // while the stop itself may block on the main thread for up to its
    // timeout. A timeout here only logs: the camera still has to stop. The
    // stop is idempotent (a no-op when nothing scans). This path does not
    // take the scan command lock — it may itself run on the main thread
    // that a blocked start is waiting for.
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
}

/// Production [`EventSink`]: emits to the WebView once the app is attached.
pub struct TauriEventSink {
    app: OnceLock<tauri::AppHandle>,
    /// The process fence, shared with the core: every hard lock clears the
    /// shell trees on the storage write side (design §5.5).
    gate: Arc<StorageGate>,
    /// Marker path used to decide whether a lock lands inside an active
    /// invalidation gate (received-only cleanup) or ordinary lock cleanup.
    invalidation_marker_path: Option<PathBuf>,
    invalidation: Option<Arc<InvalidationShared>>,
    cleanup_context: Option<InvalidationCleanupContext>,
}

impl EventSink for TauriEventSink {
    fn emit_app_locked(&self, payload: AppLockedPayload) {
        // Every hard lock (manual, timeout, duress, background) funnels through
        // here; unfinished drafts and received display copies must not outlive
        // the unlocked state, except inside an active invalidation gate where
        // drafts are preserved and only received/view cache is cleared.
        stop_scanner_for_invalidation();
        let active = self
            .invalidation_marker_path
            .as_deref()
            .is_some_and(session_invalidation_active_at)
            || self
                .invalidation
                .as_ref()
                .is_some_and(|state| state.pending.load(Ordering::SeqCst));
        if active {
            let ok = run_received_only_cleanup(
                &self.gate,
                self.cleanup_context.as_ref(),
                Duration::from_millis(CLEANUP_LEASE_MS),
            );
            if let Some(state) = &self.invalidation {
                state.cleanup_attempted.store(true, Ordering::SeqCst);
                state.cleanup_pending.store(!ok, Ordering::SeqCst);
            }
        } else {
            cleanup_on_lock(&self.gate, false, self.cleanup_context.as_ref());
        }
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

    fn emit_push_wake(&self, message_id: Option<&str>) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(
                PUSH_WAKE_EVENT,
                PushWakePayload {
                    message_id: message_id.map(str::to_owned),
                },
            );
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

/// Per-service event sink bound to the shell `service_generation` at build
/// time. Stale generations drop every event before any lock or recording.
struct ServiceMessagingSink {
    shared: Arc<TauriMessagingSink>,
    generation: u64,
}

impl MessagingEventSink for ServiceMessagingSink {
    fn emit(&self, event: MessagingEvent) {
        self.shared.emit_for_generation(self.generation, event);
    }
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

    fn service_sink(self: &Arc<Self>, generation: u64) -> Arc<dyn MessagingEventSink> {
        Arc::new(ServiceMessagingSink {
            shared: Arc::clone(self),
            generation,
        })
    }

    fn emit_for_generation(&self, generation: u64, event: MessagingEvent) {
        let Some(core) = self.core.get().and_then(Weak::upgrade) else {
            return;
        };
        // First step, lock-free: a sink from an old service generation drops
        // every event, including terminal statuses, before recording/forwarding.
        if generation != core.service_generation.load(Ordering::SeqCst) {
            return;
        }
        #[cfg(test)]
        self.record_event(&event);
        // Terminal invalidation is observed synchronously without taking the
        // messaging slot lock or touching the database: memory pending plus
        // the durable marker are written before the event is forwarded.
        if let MessagingEvent::WsStatus(payload) = &event {
            if matches!(payload.state, WsConnectionState::Stopped) {
                if let Some(code) = payload.close_code {
                    if SESSION_INVALIDATION_CLOSE_CODES.contains(&code) {
                        core.begin_terminal_invalidation(code);
                    }
                }
            }
        }
        // A logout or forced invalidation invalidates the shell generation
        // immediately, without taking the messaging slot lock or touching the
        // database: the kernel emits this from `erase_credentials` while the
        // shell's erase path already holds `messaging`. The cache-hit defense
        // retires the old slot on the next service access.
        if let MessagingEvent::SessionUpdated(payload) = &event {
            if !payload.logged_in {
                core.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
                core.stop_messaging_ws();
                if core.invalidation.pending.load(Ordering::SeqCst) {
                    core.schedule_force_invalidate_lock();
                }
            }
        }
        self.forward_event(event);
    }

    fn forward_event(&self, event: MessagingEvent) {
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


/// The running WS supervisor for the current messaging generation.
struct MessagingWs {
    shutdown: watch::Sender<bool>,
    wake: watch::Sender<u64>,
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

const MESSAGING_FOREGROUND_RESUME_TIMEOUT: Duration = Duration::from_secs(5);

struct BackgroundPauseWorkerContext {
    slot: Arc<Mutex<Option<Arc<MessagingService>>>>,
    desired: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    pause_ops: Arc<Mutex<()>>,
    applied_generation: Arc<AtomicU64>,
    progress: Arc<Mutex<()>>,
    wake: Arc<Condvar>,
    #[cfg(test)]
    applications: Arc<Mutex<Vec<bool>>>,
    #[cfg(test)]
    apply_hook: Arc<Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>>,
}

/// Serial background worker for kernel messaging pause transitions. The
/// kernel's pause path may wait on active DB work and checkpoint WAL, so it
/// never runs on the lifecycle/UI thread or while holding the messaging slot
/// lock. Each wake reconciles the latest desired value and cached service,
/// so a stale transition cannot overwrite a newer request.
fn run_background_pause_worker(
    receiver: Receiver<()>,
    context: BackgroundPauseWorkerContext,
) {
    let mut last_generation = 0u64;
    let mut last_service: Weak<MessagingService> = Weak::new();
    loop {
        loop {
            let generation_snapshot = context.generation.load(Ordering::SeqCst);
            let service = {
                let slot = lock(&context.slot);
                slot.as_ref().cloned()
            };
            let same_service = match (&service, last_service.upgrade()) {
                (Some(current), Some(previous)) => Arc::ptr_eq(current, &previous),
                (None, None) => true,
                _ => false,
            };
            if generation_snapshot == last_generation && same_service {
                break;
            }
            if let Some(service) = service {
                let _ops = lock(&context.pause_ops);
                let paused = context.desired.load(Ordering::SeqCst);
                #[cfg(test)]
                {
                    let hook = lock(&context.apply_hook).clone();
                    if let Some(hook) = hook {
                        hook(paused);
                    }
                    lock(&context.applications).push(paused);
                }
                service.set_background_paused(paused);
                last_service = Arc::downgrade(&service);
            } else {
                last_service = Weak::new();
            }
            {
                let _progress = lock(&context.progress);
                context
                    .applied_generation
                    .fetch_max(generation_snapshot, Ordering::SeqCst);
                context.wake.notify_all();
            }
            last_generation = generation_snapshot;
        }
        if receiver.recv().is_err() {
            break;
        }
    }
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
    messaging: Arc<Mutex<Option<Arc<MessagingService>>>>,
    /// Serializes service builds/retirements while `open_ready` runs and
    /// while a freshly built service is paused before entering the cache.
    messaging_build_ops: Mutex<()>,
    /// WS supervisor for the current messaging generation; a rebuilt service
    /// gets a fresh one. Stopped on lock and logout. Shared with the
    /// supervisor task, which clears its own slot when the loop ends without
    /// needing the whole `CoreInner`.
    ws: Arc<Mutex<Option<MessagingWs>>>,
    /// Kernel messaging events → Tauri events (shared emitter state; each
    /// service gets a generation-bound [`ServiceMessagingSink`]).
    messaging_events: Arc<TauriMessagingSink>,
    /// Active messaging service generation. Independent of
    /// `login_boundary_gen`; every new build/logout/erase/duress/forced
    /// invalidation advances it, while login reuse keeps it.
    service_generation: AtomicU64,
    /// 0 = no pending login boundary; non-zero = generation waiting for a
    /// NewLogin `open_ready` to consume. Monotonic across logout, forced
    /// invalidation, account erase and import.
    login_boundary_gen: AtomicU64,
    /// Shared terminal invalidation gate/proof/cleanup bookkeeping.
    invalidation: Arc<InvalidationShared>,
    /// Canonical account tag hash cached in memory only (never the address).
    current_account_tag: Mutex<Option<String>>,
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
    /// Non-zero owner generation for the current ready edge (0 = not ready).
    /// CAS 0→generation+1 elects one clearer; stale attempts may only clear
    /// their own owner via compare_exchange(owner, 0), never a newer edge.
    notifications_ready_generation: AtomicU64,
    /// Advanced by every notification-clear reset; a clear captures it before
    /// eligibility and rechecks after CAS under `notifications_clear_gate`.
    notifications_generation: AtomicU64,
    /// Dedicated gate serializing reset publication with the platform clear
    /// call; never taken while holding `app_lifecycle` or `lock_ops`.
    notifications_clear_gate: Mutex<()>,
    pending_push_wake: AtomicBool,
    pending_push_message_id: Mutex<Option<String>>,
    /// Serializes `ui_ready` publication, pending flush and live emission so a
    /// click arriving during init cannot overtake the buffered cold-start wake.
    push_wake_serial: Mutex<()>,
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
    /// Bumped whenever the export preview ends, is cleared by lock/erase, or
    /// starts a new interval. Export derivation captures it before PBKDF2 and
    /// rechecks it under `secure_ops` before releasing plaintext.
    preview_generation: AtomicU64,
    /// Bumped on every shell lock transition so an export interrupted by a
    /// lock can report VAULT_LOCKED instead of a generic FORBIDDEN.
    lock_generation: AtomicU64,
    locked_secure: AtomicBool,
    /// Holds FLAG_SECURE while the vault is uninitialized and the onboarding
    /// pages can paint plaintext (the import phrase in particular) that a
    /// recents snapshot would otherwise capture.
    onboarding_secure: AtomicBool,
    background_at_ms: Mutex<Option<u64>>,
    soft_locked: AtomicBool,
    app_lifecycle: Mutex<AppLifecycleState>,
    /// Desired background pause for the kernel messaging service (upload
    /// retry guard and expiry worker). Kept on the shell so a service built
    /// while backgrounded inherits the closed gate.
    messaging_background_paused: Arc<AtomicBool>,
    /// Monotonic desired-state generation advanced on every pause/resume
    /// request change; the background worker converges to the latest value.
    messaging_background_generation: Arc<AtomicU64>,
    /// Serializes kernel pause transitions and fresh-service pause adoption
    /// off the lifecycle/lock path.
    messaging_background_pause_ops: Arc<Mutex<()>>,
    /// Lazily started serial pause worker; dropping the sender on CoreInner
    /// drop wakes and stops the worker.
    messaging_background_worker_sender: Mutex<Option<Sender<()>>>,
    /// Latest pause/resume generation reconciled with the kernel messaging
    /// gate (or reconciled with no cached service). Foreground reads compare it
    /// with `messaging_background_generation` so a resuming app never queries
    /// the kernel's still-paused database gate.
    messaging_background_applied_generation: Arc<AtomicU64>,
    /// Wait gate for foreground reads awaiting reconciliation; separate from
    /// `messaging_background_pause_ops` so waiters never block pause applies.
    messaging_background_pause_progress: Arc<Mutex<()>>,
    messaging_background_pause_wake: Arc<Condvar>,
    /// Hard-lock threshold mirrored from the persisted settings (minutes →
    /// ms). Read once per resume decision so a settings change cannot split
    /// one evaluation between two thresholds.
    hard_lock_ms: AtomicU64,
    /// Shell-side latch held while only the persistent WebView-clear marker
    /// remains. Startup residual cleanup completes the other deletions and
    /// keeps `erase_failed` set until the WebView-ready pass clears and
    /// verifies WebView storage, removes the marker and releases the latch.
    webview_clear_only_hold: AtomicBool,
    /// An account erase that left residue behind must not be followed by a new
    /// vault or any messaging work in the same process; only a complete erase
    /// (or an accepted-marker startup pass) lifts it.
    erase_failed: AtomicBool,
    /// Serializes shell-side erase runs.
    erase_ops: Mutex<()>,
    /// Test-only count of WebView browsing-data clear calls. Host tests have no
    /// Tauri app handle, so this records that the shared erase reached it.
    #[cfg(test)]
    webview_clear_calls: AtomicU32,
    /// Test-only failure injection for the WebView storage clear.
    #[cfg(test)]
    fail_webview_clear: AtomicBool,
    /// Host tests have no real Tauri WebView window. Test fixtures that model
    /// an available WebView opt in explicitly instead of treating a missing
    /// app/window as a successful clear by default.
    #[cfg(test)]
    test_webview_clear_without_app: AtomicBool,
    #[cfg(test)]
    fail_write_webview_disk_scrub: AtomicBool,
    #[cfg(test)]
    fail_remove_webview_disk_scrub: AtomicBool,
    #[cfg(test)]
    fail_remove_account_delete_marker: AtomicBool,
    /// Active take for the shell recorder: the epoch captured at start and the
    /// staging file the recorder writes into. Cleared by stop and cancel.
    record_epoch: Mutex<Option<(u64, PathBuf)>>,
    /// Set once the Tauri app is attached; used for the fail-closed WebView
    /// browsing-data clear during an account erase and its WebView-ready
    /// retry.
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
    #[cfg(test)]
    fail_reset_push_intent: AtomicBool,
    #[cfg(test)]
    fail_erase_vault_credentials: AtomicBool,
    #[cfg(test)]
    panic_account_delete_unlock_worker: AtomicBool,
    #[cfg(test)]
    fail_secure_set: AtomicBool,
    #[cfg(test)]
    fail_secure_clear: AtomicBool,
    #[cfg(test)]
    secure_calls: Mutex<Vec<bool>>,
    #[cfg(test)]
    export_test_hook: Mutex<Option<Box<dyn FnOnce(&CoreInner) + Send>>>,
    #[cfg(test)]
    notifications_reset_before_cas: AtomicBool,
    #[cfg(test)]
    notifications_reset_after_cas: AtomicBool,
    #[cfg(test)]
    notifications_after_cas_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// Test-only trace of every `set_messaging_background_paused` call.
    #[cfg(test)]
    background_paused_calls: Mutex<Vec<bool>>,
    /// Test-only trace of every pause value actually applied to a kernel
    /// service (worker or synchronous fail-closed fallback).
    #[cfg(test)]
    background_pause_applications: Arc<Mutex<Vec<bool>>>,
    /// Test-only hook invoked after reading the latest pause value and before
    /// applying it to the kernel service.
    #[cfg(test)]
    background_pause_apply_hook: Arc<Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>>,
    /// Test-only failure injection for spawning the background worker.
    #[cfg(test)]
    fail_background_worker_spawn: AtomicBool,
    /// Test-only override for the foreground resume wait timeout.
    #[cfg(test)]
    foreground_messaging_resume_timeout: Mutex<Option<Duration>>,
    /// Test-only count of foreground readers currently blocked on the
    /// unpause Condvar; lets tests prove waiters parked without sleeping.
    #[cfg(test)]
    foreground_resume_waiters: AtomicU32,
    /// Test-only hook invoked after the desired pause swap and before the
    /// generation bump inside the store critical section.
    #[cfg(test)]
    background_pause_store_hook: Arc<Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>>,
    /// Test-only trace of the pause value applied to each fresh service build.
    #[cfg(test)]
    service_build_background_paused: Mutex<Vec<bool>>,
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
///
/// `received_only` now always goes through `cache::startup_maintenance`
/// (kernel view cache + shell `received/` tree + clipboard staging) so drafts,
/// camera staging and orphan trees are never touched. Returns true when the
/// pass ran and reported ok; busy/unavailable/failed paths return false for
/// fail-closed callers.
fn cleanup_shell_under_lease(
    gate: &Arc<StorageGate>,
    received_only: bool,
    context: Option<&InvalidationCleanupContext>,
) -> bool {
    if received_only {
        return run_received_only_cleanup(gate, context, Duration::from_millis(CLEANUP_LEASE_MS));
    }
    match gate.maintenance_lease_timeout(Duration::from_millis(CLEANUP_LEASE_MS)) {
        Ok(Some(lease)) => {
            crate::media::cleanup_all_best_effort();
            drop(lease);
            true
        }
        Ok(None) => {
            log_warn("shell cleanup skipped: storage fence busy");
            false
        }
        Err(_) => {
            log_warn("shell cleanup skipped: storage fence unavailable");
            false
        }
    }
}

/// Explicit logout keeps drafts — they belong to the next session — and clears
/// only regenerable view cache/received copies and clipboard staging via the
/// shared helper.
fn cleanup_after_logout(
    gate: &Arc<StorageGate>,
    context: Option<&InvalidationCleanupContext>,
) -> bool {
    cleanup_shell_under_lease(gate, true, context)
}

/// Ordinary lock cleanup: inactive paths still clear drafts together with
/// received copies and clipboard staging; inside an active invalidation gate
/// only received copies, clipboard staging and the view cache are cleared.
fn cleanup_on_lock(
    gate: &Arc<StorageGate>,
    active: bool,
    context: Option<&InvalidationCleanupContext>,
) {
    let _ = cleanup_shell_under_lease(gate, active, context);
}

/// The process-wide storage fence. `lib.rs` creates it during setup; the
/// WorkManager JNI entry can run in a process where setup never ran, so it
/// asks for this singleton instead of fencing the same directory twice.
static PROCESS_STORAGE_GATE: OnceLock<Arc<StorageGate>> = OnceLock::new();

/// Latest core for commands that cannot take Tauri `State` (async non-Result
/// commands such as voice routing). Used only for the read-only marker probe.
static PROCESS_INVALIDATION_CORE: Mutex<Option<Weak<CoreInner>>> = Mutex::new(None);

pub(crate) fn process_invalidation_active() -> bool {
    lock(&PROCESS_INVALIDATION_CORE)
        .as_ref()
        .and_then(Weak::upgrade)
        .is_some_and(|inner| inner.session_invalidation_active())
}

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
        let data_dir = platform.app_data_dir().ok();
        let invalidation = Arc::new(InvalidationShared::default());
        let events: Arc<dyn EventSink> = Arc::new(TauriEventSink {
            app: OnceLock::new(),
            gate: Arc::clone(&gate),
            invalidation_marker_path: data_dir
                .as_ref()
                .map(|dir| dir.join(SESSION_INVALIDATED_MARKER_FILE)),
            invalidation: Some(Arc::clone(&invalidation)),
            cleanup_context: cleanup_context_for(data_dir.as_deref()),
        });
        let state = Self {
            inner: Arc::new(CoreInner::new(platform, clock, events, gate, invalidation)),
        };
        state
            .inner
            .messaging_events
            .set_core(Arc::downgrade(&state.inner));
        *lock(&PROCESS_INVALIDATION_CORE) = Some(Arc::downgrade(&state.inner));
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
        self.inner.finish_pending_webview_clear();
        self.inner.refresh_app_state(true);
        if self.inner.session_invalidation_active() {
            self.inner.retry_invalidation_cleanup_once();
            self.inner.replay_invalidation_ws_status();
            self.inner.schedule_invalidation_cleanup_retry();
        }
    }

    /// Read-only invalidation gate probe used by command wrappers and the
    /// scanner fast paths.
    pub(crate) fn invalidation_active(&self) -> bool {
        self.inner.session_invalidation_active()
    }

    /// Rejects every non-whitelisted command while a terminal session
    /// invalidation marker is active. Never runs cleanup or takes vault/DB
    /// locks.
    pub(crate) fn guard_not_invalidated(&self) -> Result<(), CommandError> {
        if self.invalidation_active() {
            Err(CommandError::new(ErrorCode::VaultLocked))
        } else {
            Ok(())
        }
    }

    /// Onboarding-only commands stay available inside the gate while the
    /// vault is uninitialized and no account-delete session exists; every
    /// other state fails closed.
    pub(crate) fn guard_invalidation_onboarding(&self) -> Result<(), CommandError> {
        if matches!(
            self.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(_) | AccountDeleteMarkerState::Suspicious
        ) {
            return Err(CommandError::new(ErrorCode::Forbidden));
        }
        if !self.invalidation_active() {
            return Ok(());
        }
        match self.inner.vault_status() {
            Ok(status) if matches!(status.state, VaultState::Uninitialized) => Ok(()),
            _ => Err(CommandError::new(ErrorCode::VaultLocked)),
        }
    }

    /// Ruling 4: while a 4409 gate is active, account_delete is allowed only
    /// with a valid deletion marker and an unlocked vault; no marker is
    /// FORBIDDEN and a suspicious marker stays INTERNAL. Outside the gate the
    /// command keeps its ordinary password-checked path.
    pub(crate) fn guard_account_delete(&self) -> Result<(), CommandError> {
        if !self.invalidation_active() {
            return Ok(());
        }
        match self.inner.read_account_delete_marker() {
            AccountDeleteMarkerState::Suspicious => Err(error::internal()),
            AccountDeleteMarkerState::Missing => {
                Err(CommandError::new(ErrorCode::Forbidden))
            }
            AccountDeleteMarkerState::Valid(_) => {
                if self.inner.vault_unlocked() {
                    Ok(())
                } else {
                    Err(CommandError::new(ErrorCode::VaultLocked))
                }
            }
        }
    }

    /// Deletion-recovery unlock preflight. A valid deletion marker is required
    /// regardless of whether the 4409 gate is active; a suspicious marker
    /// latches the erase failure, and a missing marker is forbidden.
    pub(crate) fn guard_account_delete_unlock(&self) -> Result<(), CommandError> {
        match self.inner.read_account_delete_marker() {
            AccountDeleteMarkerState::Suspicious => {
                self.inner.erase_failed.store(true, Ordering::SeqCst);
                Err(error::internal())
            }
            AccountDeleteMarkerState::Missing => {
                Err(CommandError::new(ErrorCode::Forbidden))
            }
            AccountDeleteMarkerState::Valid(_) => Ok(()),
        }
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
        let response = tauri::async_runtime::spawn_blocking(move || inner.init(&locale, &app_version))
            .await
            .map_err(|_| error::internal())??;
        if self.inner.session_invalidation_active() {
            self.inner.schedule_invalidation_cleanup_retry();
        }
        Ok(response)
    }

    /// Opens the P0 network gate. The shared UI calls this on every Home
    /// visit; the kernel stays closed (and returns `enabled: false`) whenever
    /// the vault is not unlocked, so a locked caller cannot open it.
    pub async fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        if self.inner.session_invalidation_active() {
            return Ok(NetworkEnableResponse { enabled: false });
        }
        let inner = self.inner.clone();
        let response = tauri::async_runtime::spawn_blocking(move || inner.network_enable())
            .await
            .map_err(|_| error::internal())??;
        // Home is the first point where the gate is open; a supervisor started
        // earlier would have seen a closed gate and exited at once, so the WS
        // is (re)connected here. Idempotent per Home visit.
        if response.enabled {
            self.inner.reset_cached_messaging_connections();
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
        let response = keel_session::messaging::probe::network_probe(&base_url).await;
        if response.reachable {
            self.inner.reset_cached_messaging_connections();
        }
        Ok(response)
    }

    /// Drops cached idle HTTP pools; called on foreground wake, network gate
    /// open and a reachable probe so the next request opens a fresh connection.
    pub(crate) fn reset_cached_messaging_connections(&self) {
        self.inner.reset_cached_messaging_connections();
    }

    pub async fn status(&self) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.vault_status())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn session_status(&self) -> Result<SessionStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // Terminal invalidation is authoritative and must never open the
            // messaging database. A corrupt/unreadable marker still gates,
            // with synthetic closeCode 4401 and without deleting the marker.
            // An uninitialized vault keeps the ordinary logged-out shape
            // without a synthetic stopped close code.
            if inner.session_invalidation_active() {
                if inner.vault_is_uninitialized() {
                    return Ok(CoreInner::logged_out_session_status());
                }
                if let Some(status) = inner.synthetic_invalidation_status() {
                    return Ok(status);
                }
            }
            // Rhea B1: the shared UI awaits sessionStatus right after
            // coreInit; a cold-start locked/uninitialized vault with no cached
            // service answers logged-out instead of opening storage.
            if !inner.is_unlocked() && lock(&inner.messaging).is_none() {
                return Ok(CoreInner::logged_out_session_status());
            }
            let service = inner.messaging()?;
            service.session_status()
        })
        .await
        .map_err(|_| error::internal())?
    }

    pub async fn session_login(&self) -> Result<SessionStatus, CommandError> {
        let preflight_inner = self.inner.clone();
        let gate_active = match tauri::async_runtime::spawn_blocking(move || {
            preflight_inner.session_login_preflight()
        })
        .await
        {
            Ok(result) => result?,
            Err(_) => {
                self.relock_after_invalidation_login_failure().await;
                return Err(error::internal());
            }
        };
        // Preflight has passed: only now may the service/database open.
        let service = match self.inner.messaging() {
            Ok(service) => service,
            Err(error) => {
                if gate_active {
                    self.relock_after_invalidation_login_failure().await;
                }
                return Err(error);
            }
        };
        if gate_active {
            // The gate blocked after_unlock_ready from opening the kernel
            // network gate; session_login is the only place that reopens it.
            let enable_inner = self.inner.clone();
            let enable = match tauri::async_runtime::spawn_blocking(move || {
                enable_inner.network_enable_for_session_login()
            })
            .await
            {
                Ok(result) => result,
                Err(_) => {
                    self.relock_after_invalidation_login_failure().await;
                    return Err(error::internal());
                }
            };
            match enable {
                Ok(response) if response.enabled => {}
                Ok(_) => {
                    self.relock_after_invalidation_login_failure().await;
                    return Err(CommandError::new(ErrorCode::VaultLocked));
                }
                Err(error) => {
                    self.relock_after_invalidation_login_failure().await;
                    return Err(error);
                }
            }
        }
        let login_result = {
            // Kernel login syncs push registration internally; serialize it
            // with every other push command/sync.
            let _push_guard = self.inner.push_lock.lock().await;
            self.inner.settle_late_push_enable();
            service.session_login(SessionLoginRequest {}).await
        };
        let status = match login_result {
            Ok(status) => status,
            Err(error) => {
                if gate_active {
                    self.relock_after_invalidation_login_failure().await;
                }
                return Err(error);
            }
        };
        if gate_active {
            let finish_inner = self.inner.clone();
            let finished = match tauri::async_runtime::spawn_blocking(move || {
                finish_inner.finish_invalidation_login()
            })
            .await
            {
                Ok(result) => result,
                Err(_) => {
                    self.relock_after_invalidation_login_failure().await;
                    return Err(error::internal());
                }
            };
            if let Err(error) = finished {
                self.relock_after_invalidation_login_failure().await;
                return Err(error);
            }
            // Gate cleared, marker deleted and cleanup complete: only now
            // clear the background pause, start the WS supervisor and release
            // the scanner fast path.
            self.inner.clear_messaging_background_paused_for_unlock();
            self.inner.start_messaging_ws(service);
            crate::scanner::unlock_vault();
            Ok(status)
        } else {
            let active_inner = self.inner.clone();
            let became_active = tauri::async_runtime::spawn_blocking(move || {
                active_inner.session_invalidation_active()
            })
            .await
            .map_err(|_| error::internal())?;
            if became_active {
                self.relock_after_invalidation_login_failure().await;
                return Err(CommandError::new(ErrorCode::VaultLocked));
            }
            self.inner.update_current_account_tag();
            // Tokens are in place: start the supervisor for this generation.
            self.inner.start_messaging_ws(service);
            Ok(status)
        }
    }

    async fn relock_after_invalidation_login_failure(&self) {
        let inner = self.inner.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            inner.fail_invalidation_login_attempt();
        })
        .await;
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
            self.inner.reset_notifications_ready();
            // Signing out ends the unlocked session; drafts stay for the next
            // session, only received display copies go. The deletion is a
            // write-lock segment (design §5.4), so it runs off the async
            // worker with a bounded fence wait. Explicit logout is a marker
            // clear hook (invalidation memory/epoch/tag reset too).
            let inner = self.inner.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = inner.clear_session_invalidation_state();
                inner.invalidation.bump_epoch();
                inner.clear_current_account_tag();
                let context = inner.invalidation_cleanup_context();
                let _ = cleanup_after_logout(&inner.gate, context.as_ref());
            })
            .await;
        }
        result
    }

    /// Removes data an interrupted account erase left behind. Call before the
    /// first paint; it never touches a live keystore.
    pub fn cleanup_residual_account_data(&self) {
        self.inner.cleanup_residual_account_data();
    }

    /// `account_delete`: verify the password, persist/reuse the deletion
    /// session, submit the signed G3 deletion when requested, and erase local
    /// data only for explicit local-only or confirmed server completion.
    pub async fn account_delete(
        &self,
        request: AccountDeleteRequest,
    ) -> Result<AccountDeleteResponse, CommandError> {
        // The local-only path synchronously sends the best-effort push
        // unregister before erasing credentials. Serialize the preflight with
        // every other push/HTTP path so a concurrent sync cannot register or
        // race that unregister; the online preflight only writes its marker and
        // returns the submission path, so the lock is not held across the
        // delete HTTP.
        let push_lock = Arc::clone(&self.inner.push_lock);
        let inner = self.inner.clone();
        let _push_guard = push_lock.lock().await;
        let outcome =
            tauri::async_runtime::spawn_blocking(move || inner.account_delete_begin(request))
                .await
                .map_err(|_| error::internal())??;
        drop(_push_guard);
        match outcome {
            AccountDeleteOutcome::Local(response) => Ok(response),
            AccountDeleteOutcome::Online {
                service,
                address,
                nonce,
            } => {
                let accepted = service.delete_account(&nonce).await?;
                let inner = self.inner.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    inner.account_delete_finish(address, accepted)
                })
                .await
                .map_err(|_| error::internal())?
            }
            AccountDeleteOutcome::Direct { address, nonce } => {
                let accepted = self
                    .account_delete_submit_direct(address.clone(), nonce)
                    .await?;
                let inner = self.inner.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    inner.account_delete_finish(address, accepted)
                })
                .await
                .map_err(|_| error::internal())?
            }
        }
    }

    /// `account_delete_unlock`: deletion-gated password unlock. It accepts
    /// only the normal vault password and never runs the duress wipe or the
    /// ordinary post-unlock scanner/network/messaging/notification side
    /// effects.
    pub async fn account_delete_unlock(
        &self,
        password: String,
    ) -> Result<VaultStatus, CommandError> {
        self.guard_account_delete_unlock()?;
        let attempt_epoch = self.inner.invalidation.bump_epoch();
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || {
            inner.account_delete_unlock_with_attempt_epoch(&password, attempt_epoch)
        })
        .await
        .map_err(|_| {
            self.inner.stop_messaging_ws();
            error::internal()
        })?
    }

    /// `account_delete_status`: lockable, DB/service-free polling of the
    /// persisted deletion session. `done` writes Confirmed and runs phase two
    /// (local erase) in the same call; `Confirmed` retries only the local erase.
    pub async fn account_delete_status(
        &self,
    ) -> Result<AccountDeleteStatusResponse, CommandError> {
        let inner = self.inner.clone();
        let step = tauri::async_runtime::spawn_blocking(move || {
            inner.account_delete_status_local()
        })
        .await
        .map_err(|_| error::internal())??;
        let (address, nonce, known_task_id) = match step {
            AccountDeleteStatusStep::Immediate(response) => return Ok(response),
            AccountDeleteStatusStep::Query {
                address,
                nonce,
                known_task_id,
            } => (address, nonce, known_task_id),
        };
        let (base_url, transport) = self.inner.account_delete_http()?;
        let response = keel_session::messaging::session::account_delete_status(
            &*transport,
            &base_url,
            &address,
            &nonce,
            known_task_id.as_deref(),
        )
        .await?;
        if !matches!(response.phase, AccountDeletePhase::Done) {
            return Ok(response);
        }
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            inner.account_delete_confirm_done(address, nonce, response)
        })
        .await
        .map_err(|_| error::internal())?
    }

    /// Direct TLS delete submission used only while a 4409 gate is active:
    /// refreshes the stored refresh credential, fetches a delete challenge,
    /// signs it with the unlocked vault key, and submits the delete request
    /// without opening the network gate, messaging service, DB or WS.
    async fn account_delete_submit_direct(
        &self,
        address: String,
        nonce: String,
    ) -> Result<AccountDeleteAccepted, CommandError> {
        let inner = self.inner.clone();
        let session = inner.session_arc()?;
        let vault_address = session.chat_address()?;
        if vault_address != address {
            return Err(error::internal());
        }
        let (base_url, transport) = inner.account_delete_http()?;
        let token_store = inner.token_store();
        let expected_address = vault_address.clone();
        let (refresh_token, prior_encoded) = tauri::async_runtime::spawn_blocking(move || {
            let encoded = token_store
                .load()
                .map_err(|_| error::internal())?
                .ok_or_else(|| CommandError::new(ErrorCode::AuthFailed))?;
            match decode_refresh_credential(encoded.as_str()) {
                CredentialState::Valid(credential) => {
                    let now = SystemClock::new().now_ms();
                    if credential.address != expected_address
                        || credential.refresh_expires_at <= now
                    {
                        let _ = token_store.clear();
                        return Err(CommandError::new(ErrorCode::AuthFailed));
                    }
                    Ok((credential.token, encoded.as_str().to_owned()))
                }
                _ => {
                    let _ = token_store.clear();
                    Err(CommandError::new(ErrorCode::AuthFailed))
                }
            }
        })
        .await
        .map_err(|_| error::internal())??;

        let refresh_url = http::url_join(&base_url, "/v1/auth/refresh");
        let refresh_body = format!(
            "{{\"refreshToken\":\"{}\"}}",
            json_escape(refresh_token.as_str())
        );
        let refresh_bytes = match direct_account_delete_request(
            &*transport,
            HttpMethod::Post,
            refresh_url,
            None,
            refresh_body,
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(error) => {
                if error.code == ErrorCode::AuthFailed {
                    let _ = inner.token_store().clear();
                }
                return Err(error);
            }
        };
        let refreshed: DirectRefreshResponse =
            http::decode_json(&refresh_bytes).map_err(CommandError::from)?;
        if refreshed.address != vault_address
            || refreshed.access_token.is_empty()
            || refreshed.refresh_token.is_empty()
        {
            return Err(CommandError::new(ErrorCode::AuthFailed));
        }
        let new_credential = RefreshCredential {
            token: Zeroizing::new(refreshed.refresh_token.clone()),
            address: vault_address.clone(),
            refresh_expires_at: refreshed.refresh_expires_at,
        };
        let encoded_new = new_credential.encode();
        let token_store = inner.token_store();
        let prior = prior_encoded;
        tauri::async_runtime::spawn_blocking(move || {
            let current = token_store.load().map_err(|_| error::internal())?;
            if current.as_deref().map(String::as_str) != Some(prior.as_str()) {
                return Err(CommandError::new(ErrorCode::AuthFailed));
            }
            token_store
                .store(encoded_new.as_str())
                .map_err(|_| error::internal())
        })
        .await
        .map_err(|_| error::internal())??;

        let public_key = session.comm_public_key()?;
        let pk = http::base64url_encode(&public_key);
        let challenge_body = format!("{{\"pk\":\"{}\",\"purpose\":\"delete\"}}", pk);
        let challenge_url = http::url_join(&base_url, "/v1/auth/challenge");
        let challenge_bytes = direct_account_delete_request(
            &*transport,
            HttpMethod::Post,
            challenge_url,
            None,
            challenge_body,
        )
        .await?;
        let challenge: DirectDeleteChallenge =
            http::decode_json(&challenge_bytes).map_err(CommandError::from)?;
        if challenge.purpose != "delete" {
            return Err(error::internal());
        }
        let challenge_bytes =
            http::base64url_decode(&challenge.challenge).ok_or_else(error::internal)?;
        if challenge_bytes.len() != 32 {
            return Err(error::internal());
        }
        let nonce_bytes = canonical_delete_nonce(&nonce)
            .ok_or_else(|| CommandError::new(ErrorCode::InvalidInput))?;
        let signature = session.sign_account_delete(&challenge_bytes, &nonce_bytes)?;
        let delete_body = format!(
            "{{\"challengeId\":\"{}\",\"nonce\":\"{}\",\"sig\":\"{}\"}}",
            json_escape(&challenge.challenge_id),
            json_escape(&nonce),
            http::base64url_encode(&signature),
        );
        let delete_url = http::url_join(&base_url, "/v1/account/delete");
        let delete_bytes = direct_account_delete_request(
            &*transport,
            HttpMethod::Post,
            delete_url,
            Some(refreshed.access_token.as_str()),
            delete_body,
        )
        .await?;
        let accepted: DirectDeleteAccepted = http::decode_json(&delete_bytes)
            .map_err(|_| CommandError::new(ErrorCode::InvalidInput))?;
        if accepted.task_id.is_empty() {
            return Err(CommandError::new(ErrorCode::InvalidInput));
        }
        let server_nonce = accepted
            .nonce
            .ok_or_else(|| CommandError::new(ErrorCode::InvalidInput))?;
        if canonical_delete_nonce(&server_nonce).is_none() {
            return Err(CommandError::new(ErrorCode::InvalidInput));
        }
        Ok(AccountDeleteAccepted {
            task_id: accepted.task_id,
            accepted_at: accepted.accepted_at,
            already_accepted: accepted.already_accepted,
            nonce: server_nonce,
        })
    }

    /// Forwards the typed report to the kernel, whose fail-closed network gate
    /// answers before any request when connectivity is closed.
    pub async fn report_submit(
        &self,
        request: ReportSubmitRequest,
    ) -> Result<ReportSubmitResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.report_submit(request).await
    }

    pub async fn membership_status(&self) -> Result<MembershipStatus, CommandError> {
        let service = self.foreground_messaging().await?;
        service.membership_status().await
    }

    pub async fn membership_app_account_token(
        &self,
    ) -> Result<AppAccountTokenResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.membership_app_account_token().await
    }

    pub async fn membership_submit_appstore(
        &self,
        request: AppStoreVerifyRequest,
    ) -> Result<MembershipStatus, CommandError> {
        let service = self.foreground_messaging().await?;
        service.membership_submit_appstore(request).await
    }

    /// Starts the startup sweep and arms the periodic job off the main
    /// thread; the first screen never waits on either. Safe while locked.
    pub fn spawn_startup_tasks(&self) {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            inner.startup_maintenance();
            inner.schedule_periodic_cleanup();
            inner.schedule_invalidation_cleanup_retry();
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
        self.inner.schedule_invalidation_cleanup_retry();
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
        original: bool,
    ) -> Result<(String, String, u32, u32, u64), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            inner.media_image_to_jpeg(&path, original)
        })
        .await
        .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(crate::media::ImageFile::into_tuple)
    }

    pub async fn media_library_albums(
        &self,
    ) -> Result<Vec<(String, String, u32)>, CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_library_albums())
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result).map(|albums| {
            albums
                .into_iter()
                .map(crate::media::LibraryAlbum::into_tuple)
                .collect()
        })
    }

    pub async fn media_library_list(
        &self,
        album_id: String,
        offset: u32,
        limit: u32,
    ) -> Result<(Vec<(String, String, u32, u32, u64)>, u32, bool), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            inner.media_library_list(&album_id, offset, limit)
        })
        .await
        .map_err(|_| error::internal())?;
        self.guard_unlocked(result).map(|(items, total, has_more)| {
            (
                items
                    .into_iter()
                    .map(crate::media::LibraryItem::into_tuple)
                    .collect(),
                total,
                has_more,
            )
        })
    }

    pub async fn media_library_preview(&self, id: String) -> Result<String, CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_library_preview(&id))
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
    }

    pub async fn media_library_import(
        &self,
        ids: Vec<String>,
    ) -> Result<(Vec<crate::media::PickedMediaTuple>, u32), CommandError> {
        let inner = self.inner.clone();
        let result = tauri::async_runtime::spawn_blocking(move || inner.media_library_import(&ids))
            .await
            .map_err(|_| error::internal())?;
        self.guard_unlocked(result)
            .map(crate::media::PickedImages::into_tuple)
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
        tauri::async_runtime::spawn_blocking(move || {
            inner.settings_store()?.settings_get_result()
        })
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

    /// Runs a blocking messaging command off the async runtime after waiting
    /// for any pending foreground unpause. All messaging reads/writes share
    /// this path so a foreground command cannot hit `DbError::Paused` while
    /// the lifecycle worker is still unpausing SQLite.
    async fn with_foreground_messaging<T, F>(&self, operation: F) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<MessagingService>) -> Result<T, CommandError> + Send + 'static,
    {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn_blocking(move || {
            let service = inner.foreground_messaging()?;
            operation(service)
        })
        .await
        .map_err(|_| error::internal())?
    }

    /// Async-kernel variant of [`Self::with_foreground_messaging`]: resolves
    /// the foreground-ready service on the blocking pool, then lets the
    /// command await its kernel network/database work on the async runtime.
    async fn foreground_messaging(&self) -> Result<Arc<MessagingService>, CommandError> {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn_blocking(move || inner.foreground_messaging())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn directory_lookup(
        &self,
        request: DirectoryLookupRequest,
    ) -> Result<DirectoryLookupResponse, CommandError> {
        let service = self.foreground_messaging().await?;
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
        let service = self.foreground_messaging().await?;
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
        // The invalidation gate runs before the ordinary vault guard and
        // never triggers fail_closed_cleanup (drafts must survive).
        if self.guard_not_invalidated().is_err() {
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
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
    /// trees only, it is not an erase. Inside an active invalidation gate the
    /// pass is received-only and never deletes drafts.
    fn fail_closed_cleanup(&self) {
        if self.inner.session_invalidation_active() {
            let context = self.inner.invalidation_cleanup_context();
            let ok = run_received_only_cleanup(
                &self.inner.gate,
                context.as_ref(),
                Duration::from_millis(CLEANUP_LEASE_MS),
            );
            self.inner
                .invalidation
                .cleanup_attempted
                .store(true, Ordering::SeqCst);
            self.inner
                .invalidation
                .cleanup_pending
                .store(!ok, Ordering::SeqCst);
        } else {
            cleanup_shell_under_lease(&self.inner.gate, false, None);
        }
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
            let service = self.foreground_messaging().await?;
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
            let service = self.foreground_messaging().await?;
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
        let service = self.foreground_messaging().await?;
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
        let service = self.foreground_messaging().await?;
        service.message_retry(request).await
    }

    pub async fn message_ack(
        &self,
        request: MessageAckRequest,
    ) -> Result<MessageAckResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.message_ack(request).await
    }

    pub async fn message_list(
        &self,
        request: MessageListRequest,
    ) -> Result<MessageListResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.message_list(request))
            .await
    }

    pub async fn message_reveal(
        &self,
        request: MessageRevealRequest,
    ) -> Result<MessageRevealResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.message_reveal(request))
            .await
    }

    pub async fn message_peer_get(
        &self,
        request: MessagePeerGetRequest,
    ) -> Result<MessagePeerGetResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.message_peer_get(request))
            .await
    }

    pub async fn conversation_list(&self) -> Result<ConversationListResponse, CommandError> {
        self.with_foreground_messaging(|service| service.conversation_list())
            .await
    }

    pub async fn conversation_mark_read(
        &self,
        address: String,
    ) -> Result<ConversationMarkReadResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.conversation_mark_read(&address))
            .await
    }

    pub async fn conversation_pin_set(
        &self,
        address: String,
        pinned: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.with_foreground_messaging(move |service| {
            service.conversation_pin_set(&address, pinned)
        })
        .await
    }

    pub async fn conversation_fold_set(
        &self,
        address: String,
        folded: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.with_foreground_messaging(move |service| {
            service.conversation_fold_set(&address, folded)
        })
        .await
    }

    pub async fn conversation_marked_unread_set(
        &self,
        address: String,
        marked_unread: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.with_foreground_messaging(move |service| {
            service.conversation_marked_unread_set(&address, marked_unread)
        })
        .await
    }

    pub async fn conversation_local_delete(
        &self,
        address: String,
    ) -> Result<ConversationLocalDeleteResponse, CommandError> {
        let (response, media_ids) = self
            .with_foreground_messaging(move |service| {
                service.conversation_local_delete_with_media_cleanup(&address)
            })
            .await?;
        if !media_ids.is_empty() {
            if let Some((dir, gate, epoch)) = self.inner.received_cleanup_context() {
                crate::media::received::enqueue_received_cleanup(dir, gate, epoch, media_ids);
            }
        }
        Ok(response)
    }

    pub async fn sync_pull(
        &self,
        request: SyncPullRequest,
    ) -> Result<SyncPullResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.sync_pull(request))
            .await
    }

    pub async fn request_list(&self) -> Result<RequestListResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.request_list().await
    }

    pub async fn request_accept(
        &self,
        request: RequestAcceptRequest,
    ) -> Result<ConversationSummary, CommandError> {
        let service = self.foreground_messaging().await?;
        service.request_accept(request).await
    }

    pub async fn request_reject(
        &self,
        request: RequestRejectRequest,
    ) -> Result<RequestRejectResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.request_reject(request).await
    }

    pub async fn block_add(&self, request: BlockRequest) -> Result<BlockedAddress, CommandError> {
        let service = self.foreground_messaging().await?;
        service.block_add(request).await
    }

    pub async fn block_remove(
        &self,
        request: BlockRequest,
    ) -> Result<BlockRemoveResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.block_remove(request).await
    }

    pub async fn block_list(
        &self,
        request: Option<BlockListRequest>,
    ) -> Result<BlockListResponse, CommandError> {
        let service = self.foreground_messaging().await?;
        service.block_list(request.unwrap_or_default()).await
    }

    /// This device's own profile. Synchronous DB read on the blocking pool.
    pub async fn profile_get(&self) -> Result<ProfileGetResponse, CommandError> {
        self.with_foreground_messaging(|service| service.profile_get())
            .await
    }

    /// Applies a partial profile update and echoes the stored profile.
    pub async fn profile_set(
        &self,
        request: ProfileSetRequest,
    ) -> Result<ProfileSetResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.profile_set(request))
            .await
    }

    /// A peer's stored nickname/avatar plus the local note, by canonical
    /// address.
    pub async fn peer_profile_get(
        &self,
        request: PeerProfileGetRequest,
    ) -> Result<PeerProfileGetResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.peer_profile_get(request))
            .await
    }

    /// Sets or clears the local note for a peer; never leaves the device.
    pub async fn contact_note_set(
        &self,
        request: ContactNoteSetRequest,
    ) -> Result<ContactNoteSetResponse, CommandError> {
        self.with_foreground_messaging(move |service| service.contact_note_set(request))
            .await
    }

    pub async fn relations_sync(
        &self,
        request: RelationsSyncRequest,
    ) -> Result<RelationsSyncResponse, CommandError> {
        let service = self.foreground_messaging().await?;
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
        let status = store.accept(request, SystemClock::new().now_ms())?;
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            inner.maybe_clear_delivered_notifications("terms_accept");
        });
        Ok(status)
    }

    pub async fn unlock(&self, password: String) -> Result<VaultStatus, CommandError> {
        // Every explicit unlock attempt invalidates any older fresh-unlock
        // proof before the blocking attempt starts; this attempt's epoch is
        // captured once and passed through so the inner step never re-bumps.
        let attempt_epoch = self.inner.invalidation.bump_epoch();
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            inner.unlock_with_attempt_epoch(&password, attempt_epoch)
        })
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

    /// Idempotent on success: marks an export screen as showing a secret and
    /// confirms FLAG_SECURE on the live window. A failed platform apply rolls
    /// the export reason back and returns an error so the UI never believes
    /// the screen is protected when it is not.
    pub fn secret_preview_begin(&self) -> Result<(), CommandError> {
        self.inner.engage_export_preview()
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
        tauri::async_runtime::spawn_blocking(move || {
            let guard = inner.export_preview_start()?;
            #[cfg(test)]
            if let Some(hook) = lock(&inner.export_test_hook).take() {
                hook(&inner);
            }
            let result = inner.session()?.export_mnemonic(&password);
            inner.finish_export_preview(guard, result, wipe_export_mnemonic)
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
        let attempt_epoch = self.inner.invalidation.bump_epoch();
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
            unlock_inner.unlock_biometric_with_attempt_epoch(mwk, attempt_epoch)
        })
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
        if self.inner.session_invalidation_active() {
            return;
        }
        let inner = self.inner.clone();
        let unlocked = tauri::async_runtime::spawn_blocking(move || {
            !inner.session_invalidation_active() && inner.vault_unlocked()
        })
        .await
        .unwrap_or(false);
        if !unlocked || self.inner.session_invalidation_active() {
            return;
        }
        if let Ok(service) = self.inner.messaging() {
            let _push_guard = self.inner.push_lock.lock().await;
            if self.inner.session_invalidation_active() {
                return;
            }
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

    /// Native callback for a notification click. Emits `push-wake` with an
    /// optional canonical message id immediately once the UI is ready; before
    /// first `core_init` it buffers one pending wake carrying the latest valid
    /// id that `init` flushes after the listeners exist.
    #[allow(dead_code)]
    pub(crate) fn on_native_push_wake(&self, message_id: Option<String>) {
        self.inner.on_push_wake(message_id);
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

const WEBVIEW_CLEAR_SCRIPT: &str = r#"(() => {
  window.__keelWebviewErase = 0;
  (async () => {
    let failed = false;
    try {
      localStorage.clear();
      sessionStorage.clear();
      if (localStorage.length !== 0 || sessionStorage.length !== 0) failed = true;
    } catch (_) { failed = true; }
    try {
      if (window.indexedDB) {
        if (typeof indexedDB.databases !== "function") {
          failed = true;
        } else {
          const dbs = await indexedDB.databases();
          for (const info of dbs) {
            if (!info || !info.name) continue;
            await new Promise((resolve) => {
              let done = false;
              const finish = (ok) => {
                if (!ok) failed = true;
                if (!done) { done = true; resolve(); }
              };
              try {
                const req = indexedDB.deleteDatabase(info.name);
                req.onsuccess = () => finish(true);
                req.onerror = () => finish(false);
                req.onblocked = () => finish(false);
              } catch (_) { finish(false); }
            });
          }
          const left = await indexedDB.databases();
          if (left.length !== 0) failed = true;
        }
      }
    } catch (_) { failed = true; }
    try {
      if (window.caches) {
        if (typeof caches.keys !== "function") {
          failed = true;
        } else {
          const keys = await caches.keys();
          for (const key of keys) {
            if (!(await caches.delete(key))) failed = true;
          }
          const left = await caches.keys();
          if (left.length !== 0) failed = true;
        }
      }
    } catch (_) { failed = true; }
    window.__keelWebviewErase = failed ? 2 : 1;
  })();
  return true;
})()"#;

fn webview_eval_with_timeout<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    js: &str,
    timeout: Duration,
) -> Result<Option<String>, ()> {
    let (tx, rx) = std::sync::mpsc::channel();
    if window
        .eval_with_callback(js, move |result| {
            let _ = tx.send(result);
        })
        .is_err()
    {
        return Err(());
    }
    match rx.recv_timeout(timeout) {
        Ok(result) => Ok(Some(result)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(None),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err(()),
    }
}

fn clear_webview_storage<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> bool {
    let started = match webview_eval_with_timeout(
        window,
        WEBVIEW_CLEAR_SCRIPT,
        Duration::from_secs(2),
    ) {
        Ok(Some(value)) => value,
        Ok(None) | Err(()) => return false,
    };
    if started.trim() != "true" {
        return false;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        match webview_eval_with_timeout(
            window,
            "window.__keelWebviewErase",
            remaining.min(Duration::from_secs(1)),
        ) {
            Ok(Some(value)) => match value.trim() {
                "1" => return true,
                "2" => return false,
                "0" => {}
                _ => return false,
            },
            // A single poll callback timeout does not fail the clear: the
            // async script may still be deleting IndexedDB entries, so keep
            // polling until the bounded total deadline.
            Ok(None) => {}
            Err(()) => return false,
        }
        std::thread::sleep(Duration::from_millis(25));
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
        invalidation: Arc<InvalidationShared>,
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
            messaging: Arc::new(Mutex::new(None)),
            messaging_build_ops: Mutex::new(()),
            ws: Arc::new(Mutex::new(None)),
            messaging_events: Arc::new(TauriMessagingSink {
                app: OnceLock::new(),
                core: OnceLock::new(),
                #[cfg(test)]
                recorded: Mutex::new(Vec::new()),
            }),
            service_generation: AtomicU64::new(0),
            login_boundary_gen: AtomicU64::new(1),
            invalidation,
            current_account_tag: Mutex::new(None),
            preview_active: AtomicBool::new(false),
            preview_ops: Mutex::new(()),
            secure_ops: Mutex::new(()),
            lock_ops: Mutex::new(()),
            push_lock: Arc::new(AsyncMutex::new(())),
            push_close_gen: AtomicU64::new(0),
            ui_ready: AtomicBool::new(false),
            notifications_ready_generation: AtomicU64::new(0),
            notifications_generation: AtomicU64::new(0),
            notifications_clear_gate: Mutex::new(()),
            pending_push_wake: AtomicBool::new(false),
            pending_push_message_id: Mutex::new(None),
            push_wake_serial: Mutex::new(()),
            bio_ops: Arc::new(BioOpsGate::new()),
            secure: AtomicBool::new(false),
            preview_reasons: AtomicU8::new(0),
            preview_generation: AtomicU64::new(0),
            lock_generation: AtomicU64::new(0),
            locked_secure: AtomicBool::new(false),
            onboarding_secure: AtomicBool::new(false),
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            app_lifecycle: Mutex::new(AppLifecycleState::default()),
            messaging_background_paused: Arc::new(AtomicBool::new(false)),
            messaging_background_generation: Arc::new(AtomicU64::new(0)),
            messaging_background_pause_ops: Arc::new(Mutex::new(())),
            messaging_background_worker_sender: Mutex::new(None),
            messaging_background_applied_generation: Arc::new(AtomicU64::new(0)),
            messaging_background_pause_progress: Arc::new(Mutex::new(())),
            messaging_background_pause_wake: Arc::new(Condvar::new()),
            hard_lock_ms: AtomicU64::new(DEFAULT_HARD_LOCK_MS),
            webview_clear_only_hold: AtomicBool::new(false),
            erase_failed: AtomicBool::new(false),
            erase_ops: Mutex::new(()),
            #[cfg(test)]
            webview_clear_calls: AtomicU32::new(0),
            #[cfg(test)]
            fail_webview_clear: AtomicBool::new(false),
            #[cfg(test)]
            test_webview_clear_without_app: AtomicBool::new(false),
            #[cfg(test)]
            fail_write_webview_disk_scrub: AtomicBool::new(false),
            #[cfg(test)]
            fail_remove_webview_disk_scrub: AtomicBool::new(false),
            #[cfg(test)]
            fail_remove_account_delete_marker: AtomicBool::new(false),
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
            #[cfg(test)]
            fail_reset_push_intent: AtomicBool::new(false),
            #[cfg(test)]
            fail_erase_vault_credentials: AtomicBool::new(false),
            #[cfg(test)]
            panic_account_delete_unlock_worker: AtomicBool::new(false),
            #[cfg(test)]
            fail_secure_set: AtomicBool::new(false),
            #[cfg(test)]
            fail_secure_clear: AtomicBool::new(false),
            #[cfg(test)]
            secure_calls: Mutex::new(Vec::new()),
            #[cfg(test)]
            export_test_hook: Mutex::new(None),
            #[cfg(test)]
            notifications_reset_before_cas: AtomicBool::new(false),
            #[cfg(test)]
            notifications_reset_after_cas: AtomicBool::new(false),
            #[cfg(test)]
            notifications_after_cas_hook: Mutex::new(None),
            #[cfg(test)]
            background_paused_calls: Mutex::new(Vec::new()),
            #[cfg(test)]
            background_pause_applications: Arc::new(Mutex::new(Vec::new())),
            #[cfg(test)]
            background_pause_apply_hook: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            fail_background_worker_spawn: AtomicBool::new(false),
            #[cfg(test)]
            foreground_messaging_resume_timeout: Mutex::new(None),
            #[cfg(test)]
            foreground_resume_waiters: AtomicU32::new(0),
            #[cfg(test)]
            background_pause_store_hook: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            service_build_background_paused: Mutex::new(Vec::new()),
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
        let _ = self.finish_pending_webview_clear();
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
        let (mut locked_secure, onboarding_secure) = secure_reasons(response.vault.state);
        // A gate-active explicit unlock is proof-only and keeps FLAG_SECURE on
        // until session_login succeeds; a page reload must not release it.
        if matches!(response.vault.state, VaultState::Unlocked)
            && self.session_invalidation_active()
        {
            locked_secure = true;
        }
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
        self.mark_ui_ready_and_flush_push_wake();
        self.maybe_clear_delivered_notifications("init");
        // Terminal invalidation hydration: run the first received-only pass
        // and replay the synthetic stopped status after listeners exist so the
        // third screen is driven without a visible flash of AppTabs.
        if self.session_invalidation_active() {
            let _ = self.retry_invalidation_cleanup_once();
            self.replay_invalidation_ws_status();
        }
        Ok(response)
    }

    fn mark_ui_ready_and_flush_push_wake(&self) {
        let _serial = lock(&self.push_wake_serial);
        self.ui_ready.store(true, Ordering::SeqCst);
        self.flush_pending_push_wake_locked();
    }

    fn on_push_wake(&self, message_id: Option<String>) {
        let mid = normalize_push_message_id(message_id);
        let _serial = lock(&self.push_wake_serial);
        if self.session_invalidation_active() {
            self.discard_pending_push_wake_locked();
            return;
        }
        if self.ui_ready.load(Ordering::SeqCst) {
            if !self.session_invalidation_active() {
                self.events.emit_push_wake(mid.as_deref());
            }
        } else {
            let mut pending_mid = lock(&self.pending_push_message_id);
            if mid.is_some() {
                *pending_mid = mid;
            }
            self.pending_push_wake.store(true, Ordering::SeqCst);
        }
        // A notification click/foreground push means the server already holds
        // a message this device has not applied yet: nudge the supervisor so a
        // live connection resumes now (and a backoff reconnects now) instead
        // of waiting for the silence watchdog or the next reconcile. Run after
        // routing the UI event so pool rebuilds never delay the click handler.
        self.wake_messaging_ws();
    }

    fn flush_pending_push_wake(&self) {
        let _serial = lock(&self.push_wake_serial);
        self.flush_pending_push_wake_locked();
    }

    fn flush_pending_push_wake_locked(&self) {
        if self.session_invalidation_active() {
            self.discard_pending_push_wake_locked();
            return;
        }
        let pending = self.pending_push_wake.swap(false, Ordering::SeqCst);
        let message_id = lock(&self.pending_push_message_id).take();
        if !pending {
            return;
        }
        if self.session_invalidation_active() {
            return;
        }
        self.events.emit_push_wake(message_id.as_deref());
    }

    fn discard_pending_push_wake_locked(&self) {
        self.pending_push_wake.store(false, Ordering::SeqCst);
        *lock(&self.pending_push_message_id) = None;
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

    fn reset_push_intent_for_cleanup(&self) -> Result<(), PlatformError> {
        #[cfg(test)]
        if self.fail_reset_push_intent.load(Ordering::SeqCst) {
            return Err(PlatformError::new(PlatformErrorCode::Internal));
        }
        self.platform.reset_push_intent()
    }

    fn erase_vault_credentials_for_cleanup(&self) -> bool {
        #[cfg(test)]
        if self.fail_erase_vault_credentials.load(Ordering::SeqCst) {
            return false;
        }
        match self.session_arc() {
            Ok(session) => session.erase_vault_credentials().is_ok(),
            Err(_) => false,
        }
    }

    /// Opens the settings file on first use. A missing file uses the mobile
    /// defaults; an unreadable/corrupt file stays non-blocking and fails closed
    /// for auto-decrypt inside `SettingsStore::open`. This never touches the
    /// vault or the database. Any open — including a lazy one before `init` —
    /// re-arms the hard-lock threshold.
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
            clipboard_staging: files.join(CLIPBOARD_STAGING_DIR),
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
        if self.account_delete_marker_blocks_cleanup() {
            log_warn("startup draft sweep skipped: account-delete marker active");
            return;
        }
        // Inside an active invalidation gate drafts, camera staging and
        // orphan trees must survive; clipboard staging clears with the
        // received copies. Cold start runs only the shared received-only
        // maintenance and records cleanup_pending on failure.
        if self.session_invalidation_active() {
            if !self.retry_invalidation_cleanup_once() {
                log_warn("startup received-only cleanup incomplete");
            }
            return;
        }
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
        if self.account_delete_marker_blocks_cleanup() {
            log_warn("cache startup maintenance skipped: account-delete marker active");
            return;
        }
        let active = self.session_invalidation_active();
        let Ok(lease) = self.gate.maintenance_lease() else {
            if active && !self.invalidation.cleanup_attempted.load(Ordering::SeqCst) {
                self.invalidation
                    .cleanup_attempted
                    .store(true, Ordering::SeqCst);
                self.invalidation
                    .cleanup_pending
                    .store(true, Ordering::SeqCst);
            }
            log_warn("cache startup maintenance skipped: storage fence unavailable");
            return;
        };
        let _guard = crate::cache::lock_cleanup();
        let (Ok(db_path), Ok(dirs)) = (self.messaging_db_path(), self.shell_cache_dirs()) else {
            if active && !self.invalidation.cleanup_attempted.load(Ordering::SeqCst) {
                self.invalidation
                    .cleanup_attempted
                    .store(true, Ordering::SeqCst);
                self.invalidation
                    .cleanup_pending
                    .store(true, Ordering::SeqCst);
            }
            return;
        };
        let outcome = crate::cache::startup_maintenance(&lease, &db_path, &dirs);
        if active
            && (!self.invalidation.cleanup_attempted.load(Ordering::SeqCst)
                || self.invalidation.cleanup_pending.load(Ordering::SeqCst))
        {
            self.invalidation
                .cleanup_attempted
                .store(true, Ordering::SeqCst);
            self.invalidation
                .cleanup_pending
                .store(!outcome.ok, Ordering::SeqCst);
        }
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
        if self.account_delete_marker_blocks_cleanup() {
            log_warn("exit cleanup skipped: account-delete marker active");
            return;
        }
        match self
            .gate
            .maintenance_lease_timeout(Duration::from_millis(EXIT_CLEANUP_LEASE_MS))
        {
            Ok(Some(lease)) => {
                // Both branches take lease then cleanup_ops in the fixed order.
                let _guard = crate::cache::lock_cleanup();
                if self.session_invalidation_active() {
                    let (Ok(db_path), Ok(dirs)) =
                        (self.messaging_db_path(), self.shell_cache_dirs())
                    else {
                        log_warn("exit cleanup skipped: paths unavailable; marker preserved");
                        drop(_guard);
                        drop(lease);
                        return;
                    };
                    let outcome = crate::cache::startup_maintenance(&lease, &db_path, &dirs);
                    if !outcome.ok {
                        log_warn("exit cleanup: received-only maintenance incomplete");
                    }
                } else {
                    // Kernel view cache through the locked entry: the lease is
                    // the proof of the write side, so nothing is re-acquired.
                    if let Ok(db_path) = self.messaging_db_path() {
                        let _ = keel_session::cache_view_clear_locked(&lease, &db_path);
                    }
                    if crate::media::cleanup_all().is_err() {
                        log_warn("exit cleanup: shell media could not be cleared");
                    }
                }
                drop(_guard);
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

    fn media_image_to_jpeg(
        &self,
        path: &str,
        original: bool,
    ) -> Result<crate::media::ImageFile, CommandError> {
        let drafts = self.media_drafts()?;
        crate::media::image_to_jpeg(&self.gate, &drafts, path, original)
    }

    fn media_library_albums(&self) -> Result<Vec<crate::media::LibraryAlbum>, CommandError> {
        crate::media::library_albums()
    }

    fn media_library_list(
        &self,
        album_id: &str,
        offset: u32,
        limit: u32,
    ) -> Result<(Vec<crate::media::LibraryItem>, u32, bool), CommandError> {
        crate::media::library_list(album_id, offset, limit)
    }

    fn media_library_preview(&self, id: &str) -> Result<String, CommandError> {
        crate::media::library_preview(id)
    }

    fn media_library_import(
        &self,
        ids: &[String],
    ) -> Result<crate::media::PickedImages, CommandError> {
        let drafts = self.media_drafts()?;
        crate::media::library_import(&self.gate, &drafts, ids)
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
        if self.account_delete_marker_blocks_cleanup() {
            return;
        }
        // Terminal invalidation owns its own received-only cleanup/retry; the
        // periodic due check must not run or take the cleanup fence.
        if self.session_invalidation_active() {
            return;
        }
        // Fixed order: storage write side, then `cleanup_ops` (design §5.4).
        let Ok(lease) = self.gate.maintenance_lease() else {
            log_warn("cache cleanup skipped: storage fence unavailable");
            return;
        };
        let _guard = crate::cache::lock_cleanup();
        if self.session_invalidation_active() {
            return;
        }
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

    fn session_invalidation_marker_path(&self) -> Option<PathBuf> {
        self.data_dir
            .as_ref()
            .ok()
            .map(|dir| dir.join(SESSION_INVALIDATED_MARKER_FILE))
    }

    fn session_invalidation_marker_state(&self) -> SessionInvalidationMarkerState {
        match self.session_invalidation_marker_path() {
            Some(path) => read_session_invalidation_marker_at(&path),
            None => SessionInvalidationMarkerState::Missing,
        }
    }

    /// Marker existence (including corrupt/unreadable/I/O errors) or an
    /// in-memory pending invalidation makes the gate active. Read-only: never
    /// takes vault, database or network locks.
    fn session_invalidation_active(&self) -> bool {
        self.invalidation.pending.load(Ordering::SeqCst)
            || self.session_invalidation_marker_state().is_active()
    }

    fn invalidation_cleanup_context(&self) -> Option<InvalidationCleanupContext> {
        cleanup_context_for(self.data_dir.as_ref().ok().map(|dir| dir.as_path()))
    }

    fn run_invalidation_received_cleanup(&self, lease_timeout: Duration) -> bool {
        let context = self.invalidation_cleanup_context();
        run_received_only_cleanup(&self.gate, context.as_ref(), lease_timeout)
    }

    fn marker_for_terminal_close(&self, close_code: u16) -> SessionInvalidationMarker {
        SessionInvalidationMarker {
            version: 1,
            account_tag: lock(&self.current_account_tag).clone(),
            close_code,
        }
    }

    /// Called synchronously from the messaging sink on an active terminal
    /// stopped event: memory pending first, then the durable marker. No
    /// messaging slot lock or database access.
    fn begin_terminal_invalidation(&self, close_code: u16) {
        self.reset_notifications_ready();
        self.invalidation.pending.store(true, Ordering::SeqCst);
        self.invalidation
            .terminal_close_code
            .store(close_code as u32, Ordering::SeqCst);
        self.invalidation.bump_epoch();
        let marker = self.marker_for_terminal_close(close_code);
        let write_needed = match self.session_invalidation_marker_state() {
            SessionInvalidationMarkerState::Valid(existing) => existing != marker,
            SessionInvalidationMarkerState::Missing
            | SessionInvalidationMarkerState::Corrupt => true,
        };
        if write_needed {
            match self.session_invalidation_marker_path() {
                Some(path) => {
                    if !write_session_invalidation_marker_at(&path, &marker) {
                        log_warn("session invalidation marker could not be persisted");
                    }
                }
                None => log_warn("session invalidation marker path unavailable"),
            }
        }
    }

    fn schedule_force_invalidate_lock(self: &Arc<Self>) {
        if self
            .invalidation
            .force_lock_scheduled
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            let Some(core) = weak.upgrade() else {
                return;
            };
            let task_core = Arc::clone(&core);
            let _ = tauri::async_runtime::spawn_blocking(move || {
                // A successful login can clear the gate before this task runs;
                // never lock an already recovered session.
                if task_core.session_invalidation_active() {
                    let result = task_core.force_invalidate_lock();
                    if let Err(error) = result {
                        log_warn(&format!(
                            "forced invalidation lock failed ({:?}); gate stays fail-closed",
                            error.code
                        ));
                        task_core
                            .invalidation
                            .cleanup_pending
                            .store(true, Ordering::SeqCst);
                    }
                }
                task_core
                    .invalidation
                    .force_lock_scheduled
                    .store(false, Ordering::SeqCst);
            })
            .await;
        });
    }

    /// Force-locks for a terminal 4401/4403/4409 session. Reuses the kernel's
    /// dedicated invalidation transition and never emits `app-locked` or runs
    /// ordinary draft-deleting cleanup.
    fn force_invalidate_lock(&self) -> Result<VaultStatus, CommandError> {
        self.reset_notifications_ready();
        let result = {
            let _ops = lock(&self.lock_ops);
            if !self.session_invalidation_active() {
                return self.session()?.status();
            }
            self.invalidation.pending.store(true, Ordering::SeqCst);
            self.invalidation.bump_epoch();
            self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
            let result = self
                .session()
                .and_then(|session| session.lock_session_invalidated());
            self.soft_locked.store(false, Ordering::SeqCst);
            // Keep FLAG_SECURE on even if the kernel reports an error: the
            // invalidation gate remains fail-closed until explicit recovery.
            self.set_locked_secure(true);
            result
        };
        stop_scanner_for_invalidation();
        let _ = crate::voice_route::release();
        crate::voice_route::set_proximity(false);
        {
            let _build_ops = lock(&self.messaging_build_ops);
            self.stop_messaging_ws();
            if let Some(old) = lock(&self.messaging).take() {
                old.db().close();
                drop(old);
            }
        }
        self.service_generation.fetch_add(1, Ordering::SeqCst);
        self.clear_all_previews();
        self.refresh_app_state(false);
        let ok = self.run_invalidation_received_cleanup(Duration::from_millis(CLEANUP_LEASE_MS));
        self.invalidation
            .cleanup_attempted
            .store(true, Ordering::SeqCst);
        self.invalidation
            .cleanup_pending
            .store(!ok, Ordering::SeqCst);
        match result {
            Ok((status, _)) => Ok(status),
            Err(error) => Err(error),
        }
    }

    fn invalidation_cleanup_needed(&self) -> bool {
        self.session_invalidation_active()
            && (self.invalidation.cleanup_pending.load(Ordering::SeqCst)
                || !self.invalidation.cleanup_attempted.load(Ordering::SeqCst))
    }

    fn retry_invalidation_cleanup_once(&self) -> bool {
        if !self.session_invalidation_active() {
            return true;
        }
        if self.invalidation.cleanup_attempted.load(Ordering::SeqCst)
            && !self.invalidation.cleanup_pending.load(Ordering::SeqCst)
        {
            return true;
        }
        let ok = self.run_invalidation_received_cleanup(Duration::from_millis(CLEANUP_LEASE_MS));
        self.invalidation
            .cleanup_attempted
            .store(true, Ordering::SeqCst);
        self.invalidation
            .cleanup_pending
            .store(!ok, Ordering::SeqCst);
        ok
    }

    fn schedule_invalidation_cleanup_retry(self: &Arc<Self>) {
        if !self.invalidation_cleanup_needed() {
            return;
        }
        if self
            .invalidation
            .retry_scheduled
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn_blocking(move || {
            const DELAYS_MS: [u64; 6] = [500, 1_000, 2_000, 4_000, 8_000, 10_000];
            let mut attempt = 0usize;
            loop {
                let Some(core) = weak.upgrade() else {
                    break;
                };
                if !core.invalidation_cleanup_needed() {
                    break;
                }
                let delay = DELAYS_MS[attempt.min(DELAYS_MS.len() - 1)];
                std::thread::sleep(Duration::from_millis(delay));
                if !core.invalidation_cleanup_needed() {
                    break;
                }
                if core.retry_invalidation_cleanup_once() {
                    break;
                }
                attempt += 1;
            }
            if let Some(core) = weak.upgrade() {
                core.invalidation
                    .retry_scheduled
                    .store(false, Ordering::SeqCst);
                if core.invalidation_cleanup_needed() {
                    core.schedule_invalidation_cleanup_retry();
                }
            }
        });
    }

    fn clear_invalidation_memory(&self) {
        self.invalidation.pending.store(false, Ordering::SeqCst);
        self.invalidation
            .terminal_close_code
            .store(0, Ordering::SeqCst);
        self.invalidation
            .cleanup_pending
            .store(false, Ordering::SeqCst);
        self.invalidation
            .cleanup_attempted
            .store(false, Ordering::SeqCst);
    }

    /// Removes the marker and clears memory invalidation state only after the
    /// file is gone. Returns false (fail-closed) when removal fails.
    fn clear_session_invalidation_state(&self) -> bool {
        let Some(path) = self.session_invalidation_marker_path() else {
            return false;
        };
        if !remove_session_invalidation_marker_at(&path) {
            return false;
        }
        self.clear_invalidation_memory();
        true
    }

    fn vault_is_uninitialized(&self) -> bool {
        matches!(
            self.vault_status(),
            Ok(VaultStatus {
                state: VaultState::Uninitialized,
                ..
            })
        )
    }

    fn logged_out_session_status() -> SessionStatus {
        SessionStatus {
            address: None,
            logged_in: false,
            access_expires_at: None,
            refresh_expires_at: None,
            connection_error: None,
            connection: None,
        }
    }

    fn synthetic_invalidation_status(&self) -> Option<SessionStatus> {
        if !self.session_invalidation_active() {
            return None;
        }
        // An uninitialized vault (onboarding) is never represented as a
        // terminal stopped session; the marker stays active for onboarding
        // gating only and must not be deleted.
        if self.vault_is_uninitialized() {
            return None;
        }
        let close_code = match self.session_invalidation_marker_state() {
            SessionInvalidationMarkerState::Valid(marker) => marker.close_code,
            SessionInvalidationMarkerState::Corrupt => 4401,
            SessionInvalidationMarkerState::Missing => {
                let pending = self.invalidation.terminal_close_code.load(Ordering::SeqCst) as u16;
                if SESSION_INVALIDATION_CLOSE_CODES.contains(&pending) {
                    pending
                } else {
                    4401
                }
            }
        };
        Some(SessionStatus {
            address: None,
            logged_in: false,
            access_expires_at: None,
            refresh_expires_at: None,
            connection_error: None,
            connection: Some(WsStatusPayload {
                state: WsConnectionState::Stopped,
                attempt: None,
                retry_in_ms: None,
                close_code: Some(close_code),
            }),
        })
    }

    fn replay_invalidation_ws_status(&self) {
        let Some(status) = self.synthetic_invalidation_status() else {
            return;
        };
        if let (Some(app), Some(connection)) = (self.app.get(), status.connection) {
            let _ = app.emit(WS_STATUS_EVENT, connection);
        }
    }

    fn update_current_account_tag(&self) {
        let tag = self
            .session()
            .and_then(|session| session.chat_address())
            .ok()
            .map(|address| account_tag(&address));
        *lock(&self.current_account_tag) = tag;
    }

    fn clear_current_account_tag(&self) {
        *lock(&self.current_account_tag) = None;
    }

    fn fresh_unlock_proof_epoch(&self) -> Option<u64> {
        let epoch = self.invalidation.recovery_epoch.load(Ordering::SeqCst);
        let verified = self
            .invalidation
            .fresh_unlock_verified_epoch
            .load(Ordering::SeqCst);
        (verified != 0 && verified == epoch).then_some(verified)
    }

    fn fresh_unlock_proof_valid(&self) -> bool {
        self.fresh_unlock_proof_epoch().is_some()
    }

    /// Consumes only the proof validated by the caller's attempt epoch; a
    /// concurrent attempt that already wrote a newer proof must keep it.
    /// Returns whether this call actually consumed the proof.
    fn consume_fresh_unlock_proof(&self, expected_epoch: u64) -> bool {
        let verified = self
            .invalidation
            .fresh_unlock_verified_epoch
            .load(Ordering::SeqCst);
        verified != 0
            && verified == expected_epoch
            && self
                .invalidation
                .fresh_unlock_verified_epoch
                .compare_exchange(verified, 0, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
    }

    fn consume_current_fresh_unlock_proof(&self) {
        if let Some(epoch) = self.fresh_unlock_proof_epoch() {
            self.consume_fresh_unlock_proof(epoch);
        }
    }

    fn session_login_preflight(&self) -> Result<bool, CommandError> {
        // Ruling 4: any valid or suspicious account-delete marker blocks
        // session_login before kernel/network/WS. On an active 4409 gate use
        // the same proof-consume + relock rejection path and keep both markers.
        if matches!(
            self.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(_) | AccountDeleteMarkerState::Suspicious
        ) {
            self.consume_current_fresh_unlock_proof();
            if self.session_invalidation_active() {
                let _ = self.force_invalidate_lock();
            }
            return Err(CommandError::new(ErrorCode::Forbidden));
        }
        if !self.session_invalidation_active() {
            return Ok(false);
        }
        if self.invalidation_cleanup_needed() {
            let _ = self.retry_invalidation_cleanup_once();
        }
        if self.invalidation_cleanup_needed() {
            self.consume_current_fresh_unlock_proof();
            let _ = self.force_invalidate_lock();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        let Some(proof_epoch) = self.fresh_unlock_proof_epoch() else {
            self.consume_current_fresh_unlock_proof();
            let _ = self.force_invalidate_lock();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        };
        if let SessionInvalidationMarkerState::Valid(marker) =
            self.session_invalidation_marker_state()
        {
            if let Some(expected) = marker.account_tag.as_deref() {
                if lock(&self.current_account_tag).as_deref() != Some(expected) {
                    self.consume_fresh_unlock_proof(proof_epoch);
                    let _ = self.force_invalidate_lock();
                    return Err(CommandError::new(ErrorCode::Forbidden));
                }
            }
        }
        if !self.consume_fresh_unlock_proof(proof_epoch) {
            let _ = self.force_invalidate_lock();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        // Gate-active recovery must fail closed on stale credentials before
        // the caller can build a NewLogin service: a leftover refresh token
        // would let open_ready(NewLogin) clean local messages before the server
        // verifies this login. A failed clear keeps the marker/gate, relocks
        // and returns INTERNAL without opening the service or network.
        if self.token_store().clear().is_err() {
            let _ = self.force_invalidate_lock();
            return Err(error::internal());
        }
        Ok(true)
    }

    fn network_enable_for_session_login(&self) -> Result<NetworkEnableResponse, CommandError> {
        self.session()?.network_enable()
    }

    /// Post-login checks for a gated login: tag binding, cleanup completion,
    /// and the atomic marker delete. Any failure keeps the marker and lets the
    /// caller relock without starting the supervisor.
    fn finish_invalidation_login(&self) -> Result<(), CommandError> {
        let outcome = {
            let _ops = lock(&self.lock_ops);
            if !self.session_invalidation_active() || !self.is_unlocked() {
                Err(CommandError::new(ErrorCode::VaultLocked))
            } else {
                let mismatch = match self.session_invalidation_marker_state() {
                    SessionInvalidationMarkerState::Valid(marker) => {
                        match marker.account_tag.as_deref() {
                            Some(expected) => {
                                lock(&self.current_account_tag).as_deref() != Some(expected)
                            }
                            None => false,
                        }
                    }
                    _ => false,
                };
                if mismatch {
                    Err(CommandError::new(ErrorCode::Forbidden))
                } else if self.invalidation_cleanup_needed() {
                    Err(CommandError::new(ErrorCode::VaultLocked))
                } else if !self.clear_session_invalidation_state() {
                    Err(error::internal())
                } else {
                    self.invalidation.bump_epoch();
                    // Recovery login is the only gate-active path that releases
                    // the forced-invalidation FLAG_SECURE reason. Preview and
                    // onboarding reasons still hold the flag independently.
                    self.set_locked_secure(false);
                    Ok(())
                }
            }
        };
        if outcome.is_ok() {
            self.update_current_account_tag();
            self.maybe_clear_delivered_notifications("session_login");
        }
        outcome
    }

    fn fail_invalidation_login_attempt(&self) {
        self.consume_current_fresh_unlock_proof();
        let _ = self.force_invalidate_lock();
    }

    /// Returns the messaging service, rebuilding it after a lock closed its
    /// database. While the vault stays locked a cached instance is reused:
    /// every command fails closed on the vault check without reopening the DB.
    fn messaging(&self) -> Result<Arc<MessagingService>, CommandError> {
        self.ensure_erase_settled()?;
        if self.account_delete_marker_blocks_cleanup() {
            return Err(error::forbidden());
        }
        self.messaging_with_origin(ReadyOrigin::Unlock)
    }

    /// Drops cached idle HTTP pools. Sockets opened before a network change
    /// can hang until the read timeout; rebuilding the pools makes the next
    /// request open a fresh connection.
    fn reset_cached_messaging_connections(&self) {
        let service = {
            let slot = lock(&self.messaging);
            slot.as_ref().cloned()
        };
        if let Some(service) = service {
            service.transport().reset_connections();
        }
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
        let _build_ops = lock(&self.messaging_build_ops);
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
        // A new build supersedes the previous generation: stop its supervisor,
        // advance the active generation and bind a per-service sink so every
        // late event from the old service is dropped lock-free.
        self.stop_messaging_ws();
        let generation = self.service_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let events: Arc<dyn MessagingEventSink> = self.messaging_events.service_sink(generation);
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
                {
                    let background_paused =
                        self.messaging_background_paused.load(Ordering::SeqCst);
                    lock(&self.service_build_background_paused).push(background_paused);
                }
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
        // The rebuilt service may need to wait for active DB work/checkpoint
        // while adopting the background pause; release the slot lock first.
        drop(slot);
        self.cache_rebuilt_service_with_background_pause(&service);
        Ok(service)
    }

    fn apply_messaging_background_pause_to_service(
        &self,
        service: &MessagingService,
        paused: bool,
    ) {
        #[cfg(test)]
        {
            let hook = lock(&self.background_pause_apply_hook).clone();
            if let Some(hook) = hook {
                hook(paused);
            }
            lock(&self.background_pause_applications).push(paused);
        }
        service.set_background_paused(paused);
    }

    /// Must be called under `app_lifecycle` when the lifecycle is the race
    /// authority, so the desired value and the authorization check share one
    /// critical section.
    fn store_messaging_background_paused_locked(&self, paused: bool) -> bool {
        // Desired state, generation and the waiter wakeup are published under
        // the same progress lock readers take, so a reader can never observe
        // the swapped desired value with the pre-bump generation and treat a
        // still-paused kernel gate as resumed.
        let _progress = lock(&self.messaging_background_pause_progress);
        let previous = self
            .messaging_background_paused
            .swap(paused, Ordering::SeqCst);
        #[cfg(test)]
        {
            let hook = lock(&self.background_pause_store_hook).clone();
            if let Some(hook) = hook {
                hook(paused);
            }
        }
        if previous != paused {
            self.messaging_background_generation
                .fetch_add(1, Ordering::SeqCst);
            self.messaging_background_pause_wake.notify_all();
            true
        } else {
            false
        }
    }

    /// Records that the latest pause/resume generation was reconciled with the
    /// kernel gate and wakes foreground readers waiting for resume.
    fn record_messaging_background_applied(&self, generation: u64) {
        let _progress = lock(&self.messaging_background_pause_progress);
        self.messaging_background_applied_generation
            .fetch_max(generation, Ordering::SeqCst);
        self.messaging_background_pause_wake.notify_all();
    }

    fn foreground_messaging_resume_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = *lock(&self.foreground_messaging_resume_timeout) {
            return timeout;
        }
        MESSAGING_FOREGROUND_RESUME_TIMEOUT
    }

    /// Waits until the kernel messaging gate reflects the latest foreground
    /// request. Returns false when the desired state is paused (background or
    /// lock took over) or reconciliation does not finish in time; callers fail
    /// closed on false instead of observing the kernel's paused gate.
    fn wait_for_foreground_messaging_resume(&self) -> bool {
        let deadline = Instant::now() + self.foreground_messaging_resume_timeout();
        let mut progress = lock(&self.messaging_background_pause_progress);
        loop {
            if self.messaging_background_paused.load(Ordering::SeqCst) {
                return false;
            }
            let generation = self.messaging_background_generation.load(Ordering::SeqCst);
            if self
                .messaging_background_applied_generation
                .load(Ordering::SeqCst)
                >= generation
            {
                return !self.messaging_background_paused.load(Ordering::SeqCst);
            }
            let now = Instant::now();
            if now >= deadline {
                log_warn("foreground messaging unpause wait timed out");
                return false;
            }
            #[cfg(test)]
            self.foreground_resume_waiters.fetch_add(1, Ordering::SeqCst);
            let wait_result = self
                .messaging_background_pause_wake
                .wait_timeout(progress, deadline - now);
            #[cfg(test)]
            self.foreground_resume_waiters.fetch_sub(1, Ordering::SeqCst);
            let (next, _) = match wait_result {
                Ok(result) => result,
                Err(poisoned) => poisoned.into_inner(),
            };
            progress = next;
        }
    }

    /// Common foreground entry for messaging commands: waits for a pending
    /// foreground unpause before touching the database, and fails closed when
    /// a background pause is desired or the worker cannot settle.
    fn foreground_messaging(&self) -> Result<Arc<MessagingService>, CommandError> {
        if !self.wait_for_foreground_messaging_resume() {
            return Err(error::internal());
        }
        self.messaging()
    }

    fn wake_or_spawn_background_pause_worker(&self) -> bool {
        let mut sender_guard = lock(&self.messaging_background_worker_sender);
        if let Some(sender) = sender_guard.as_ref() {
            if sender.send(()).is_ok() {
                return true;
            }
            *sender_guard = None;
        }
        #[cfg(test)]
        if self.fail_background_worker_spawn.load(Ordering::SeqCst) {
            return false;
        }
        let (sender, receiver) = std::sync::mpsc::channel();
        let context = BackgroundPauseWorkerContext {
            slot: Arc::clone(&self.messaging),
            desired: Arc::clone(&self.messaging_background_paused),
            generation: Arc::clone(&self.messaging_background_generation),
            pause_ops: Arc::clone(&self.messaging_background_pause_ops),
            applied_generation: Arc::clone(&self.messaging_background_applied_generation),
            progress: Arc::clone(&self.messaging_background_pause_progress),
            wake: Arc::clone(&self.messaging_background_pause_wake),
            #[cfg(test)]
            applications: Arc::clone(&self.background_pause_applications),
            #[cfg(test)]
            apply_hook: Arc::clone(&self.background_pause_apply_hook),
        };
        match std::thread::Builder::new()
            .name("keel-bg-pause".to_owned())
            .spawn(move || run_background_pause_worker(receiver, context))
        {
            Ok(_handle) => {
                *sender_guard = Some(sender);
                true
            }
            Err(_) => false,
        }
    }

    fn apply_messaging_background_pause_synchronously(&self) {
        let _ops = lock(&self.messaging_background_pause_ops);
        let generation_snapshot = self.messaging_background_generation.load(Ordering::SeqCst);
        let service = {
            let slot = lock(&self.messaging);
            slot.as_ref().cloned()
        };
        let paused = self.messaging_background_paused.load(Ordering::SeqCst);
        if let Some(service) = service {
            self.apply_messaging_background_pause_to_service(&service, paused);
        }
        self.record_messaging_background_applied(generation_snapshot);
    }

    fn publish_messaging_background_pause_request(&self, paused: bool, changed: bool) {
        #[cfg(test)]
        lock(&self.background_paused_calls).push(paused);
        #[cfg(not(test))]
        let _ = paused;
        let has_worker = lock(&self.messaging_background_worker_sender).is_some();
        if !changed && !has_worker {
            return;
        }
        if !self.wake_or_spawn_background_pause_worker() {
            log_warn("background pause worker unavailable; applying pause synchronously");
            self.apply_messaging_background_pause_synchronously();
        }
    }

    /// Sets the desired background pause and delivers it to the serial worker.
    /// The kernel call never runs on the caller's lifecycle/UI thread.
    fn set_messaging_background_paused(&self, paused: bool) {
        let changed = self.store_messaging_background_paused_locked(paused);
        self.publish_messaging_background_pause_request(paused, changed);
    }

    /// Clears the background pause only when native foreground authorization
    /// is currently complete. Backgrounding remains winning across a race
    /// because the check and desired-state write share `app_lifecycle`.
    fn clear_messaging_background_paused_for_authorized_foreground(&self) {
        let changed = {
            let state = lock(&self.app_lifecycle);
            let authorized = state.decisions_in_flight == 0
                && state.native_observed
                && state.native_foreground
                && state.foreground_authorized == Some(state.generation);
            if !authorized {
                return;
            }
            self.store_messaging_background_paused_locked(false)
        };
        self.publish_messaging_background_pause_request(false, changed);
    }

    /// Clears the pause for unlock/new-vault/session-login paths unless the
    /// native lifecycle explicitly reports background.
    fn clear_messaging_background_paused_for_unlock(&self) {
        let changed = {
            let state = lock(&self.app_lifecycle);
            let explicitly_backgrounded = state.native_observed && !state.native_foreground;
            if explicitly_backgrounded {
                return;
            }
            self.store_messaging_background_paused_locked(false)
        };
        self.publish_messaging_background_pause_request(false, changed);
    }

    /// Adopts a freshly built service without holding the messaging slot lock
    /// across the kernel pause/checkpoint wait. The new service is asserted to
    /// the latest desired state before it becomes visible in the cache, and
    /// rechecked after publication while `pause_ops` still excludes the worker.
    fn cache_rebuilt_service_with_background_pause(&self, service: &Arc<MessagingService>) {
        let _ops = lock(&self.messaging_background_pause_ops);
        let mut applied = false;
        loop {
            let generation_snapshot = self.messaging_background_generation.load(Ordering::SeqCst);
            let desired = self.messaging_background_paused.load(Ordering::SeqCst);
            if desired == applied {
                self.record_messaging_background_applied(generation_snapshot);
                break;
            }
            self.apply_messaging_background_pause_to_service(service, desired);
            applied = desired;
            self.record_messaging_background_applied(generation_snapshot);
            if self.messaging_background_paused.load(Ordering::SeqCst) == applied {
                break;
            }
        }
        self.stop_messaging_ws();
        {
            let mut slot = lock(&self.messaging);
            *slot = Some(Arc::clone(service));
        }
        loop {
            let generation_snapshot = self.messaging_background_generation.load(Ordering::SeqCst);
            let desired = self.messaging_background_paused.load(Ordering::SeqCst);
            if desired == applied {
                self.record_messaging_background_applied(generation_snapshot);
                break;
            }
            self.apply_messaging_background_pause_to_service(service, desired);
            applied = desired;
            self.record_messaging_background_applied(generation_snapshot);
            if self.messaging_background_paused.load(Ordering::SeqCst) == applied {
                break;
            }
        }
    }

    /// Retires the current service generation after a successful logout:
    /// stop the supervisor, drop and close the cached service, then advance
    /// the login boundary so the next build runs the NewLogin path.
    fn retire_messaging_generation(&self) {
        let _build_ops = lock(&self.messaging_build_ops);
        self.stop_messaging_ws();
        if let Some(old) = lock(&self.messaging).take() {
            old.db().close();
            drop(old);
        }
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        self.service_generation.fetch_add(1, Ordering::SeqCst);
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
        let (wake, wake_receiver) = watch::channel(0u64);
        let mine = shutdown.clone();
        // The task only needs the slot itself to clear its own entry after a
        // terminal close; the rest of the core stays out of its closure.
        let slot_shared = Arc::clone(&self.ws);
        let task = tauri::async_runtime::spawn(async move {
            service
                .run_websocket_with_wake(receiver, wake_receiver)
                .await;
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
            wake,
            _task: task,
        });
    }

    /// Interrupts the supervisor's reconnect backoff after a foreground edge.
    /// Guarded so a lock, closed network gate or terminal invalidation never
    /// wakes a dead session.
    fn wake_messaging_ws(&self) {
        if self.session_invalidation_active() || !self.vault_unlocked() {
            return;
        }
        let Ok(session) = self.session() else {
            return;
        };
        if !session.network_enabled() {
            return;
        }
        self.reset_cached_messaging_connections();
        if let Some(ws) = lock(&self.ws).as_ref() {
            ws.wake.send_modify(|value| *value = value.wrapping_add(1));
        }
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

    /// Any valid or suspicious account-delete marker keeps local data
    /// untouched and blocks startup/background destructive cleanup until the
    /// two-phase flow completes.
    fn account_delete_marker_blocks_cleanup(&self) -> bool {
        matches!(
            self.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(_) | AccountDeleteMarkerState::Suspicious
        )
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
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join(format!(
            ".account-delete-{}-{seq}.tmp",
            std::process::id()
        ));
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
        if !fsync_parent_dir(&path) {
            return Err(error::internal());
        }
        Ok(())
    }

    /// Removes the marker so the remediation entry can unblock the app. A
    /// regular file or symlink is unlinked (never followed); a directory is
    /// removed only when empty, so a non-empty or failing path stays latched.
    /// Absent counts as success.
    fn remove_account_delete_marker(&self) -> bool {
        #[cfg(test)]
        if self
            .fail_remove_account_delete_marker
            .load(Ordering::SeqCst)
        {
            return false;
        }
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
    /// false) or persist/reuse the intent marker and hand back the submission
    /// path. Only an explicit local-only request or a confirmed server
    /// completion may erase local data.
    fn account_delete_begin(
        &self,
        request: AccountDeleteRequest,
    ) -> Result<AccountDeleteOutcome, CommandError> {
        let marker_state = self.read_account_delete_marker();
        let invalidation_active = self.session_invalidation_active();
        if invalidation_active {
            match &marker_state {
                AccountDeleteMarkerState::Suspicious => {
                    log_warn("account delete: suspicious marker blocks retry");
                    return Err(error::internal());
                }
                AccountDeleteMarkerState::Missing => {
                    return Err(CommandError::new(ErrorCode::Forbidden));
                }
                AccountDeleteMarkerState::Valid(_) => {
                    if !self.vault_unlocked() {
                        return Err(CommandError::new(ErrorCode::VaultLocked));
                    }
                }
            }
        }
        // Deliberately no `ensure_erase_settled` here: this command is the
        // remediation entry, and an incomplete or suspicious erase is exactly
        // what it repairs. Every other entry stays behind the gate.
        let session = self.session_arc()?;
        session.verify_delete_password(&request.password)?;

        if !request.delete_server {
            match marker_state {
                AccountDeleteMarkerState::Suspicious => {
                    log_warn("account delete: suspicious marker blocks local-only delete");
                    return Err(error::internal());
                }
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. })
                | AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted { .. }) => {
                    return Err(CommandError::new(ErrorCode::InvalidInput));
                }
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. }) => {
                    self.erase_confirmed_local()?;
                    return Ok(AccountDeleteOutcome::Local(AccountDeleteResponse::default()));
                }
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
                | AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent)
                | AccountDeleteMarkerState::Missing => {
                    if session.network_enabled() {
                        // Local-only erase still owes the same bounded best-effort
                        // push unregister as logout before the credentials
                        // disappear; a failure or closed gate never blocks the erase.
                        if let Ok(service) = self.messaging_for_remediation() {
                            service.push_unregister_before_local_erase();
                        }
                    }
                    self.erase_local_data(EraseReason::AccountDelete)?;
                    return Ok(AccountDeleteOutcome::Local(AccountDeleteResponse::default()));
                }
            }
        }

        let (address, nonce) = match marker_state {
            AccountDeleteMarkerState::Suspicious => {
                log_warn("account delete: suspicious marker blocks online delete");
                return Err(error::internal());
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed {
                nonce,
                task_id,
                accepted_at,
                ..
            }) => {
                self.erase_confirmed_local()?;
                return Ok(AccountDeleteOutcome::Local(AccountDeleteResponse {
                    task_id,
                    accepted_at: Some(accepted_at),
                    already_accepted: Some(true),
                    nonce: Some(nonce),
                }));
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce }) => {
                if session.chat_address()? != address {
                    log_warn("account delete: intent marker address does not match the vault");
                    return Err(error::internal());
                }
                (address, nonce)
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address, nonce, ..
            }) => {
                if session.chat_address()? != address {
                    log_warn("account delete: accepted marker address does not match the vault");
                    return Err(error::internal());
                }
                (address, nonce)
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent)
            | AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted { .. })
            | AccountDeleteMarkerState::Missing => {
                let address = session.chat_address()?;
                let nonce = keel_session::generate_account_delete_nonce()?;
                self.write_account_delete_marker(&AccountDeleteMarker::Intent {
                    address: address.clone(),
                    nonce: nonce.clone(),
                })?;
                (address, nonce)
            }
        };
        if !invalidation_active && !session.network_enabled() {
            return Err(CommandError::new(ErrorCode::Network));
        }
        if invalidation_active {
            Ok(AccountDeleteOutcome::Direct { address, nonce })
        } else {
            let service = self.messaging_for_remediation()?;
            Ok(AccountDeleteOutcome::Online {
                service,
                address,
                nonce,
            })
        }
    }

    /// Runs after a 2xx. The accepted marker is published before returning;
    /// the local erase happens only after the server reports `done`.
    fn account_delete_finish(
        &self,
        address: String,
        accepted: AccountDeleteAccepted,
    ) -> Result<AccountDeleteResponse, CommandError> {
        self.write_account_delete_marker(&AccountDeleteMarker::Accepted {
            address,
            nonce: accepted.nonce.clone(),
            task_id: accepted.task_id.clone(),
            accepted_at: accepted.accepted_at,
        })?;
        Ok(AccountDeleteResponse {
            task_id: Some(accepted.task_id),
            accepted_at: Some(accepted.accepted_at),
            already_accepted: accepted.already_accepted,
            nonce: Some(accepted.nonce),
        })
    }

    fn erase_confirmed_local(&self) -> Result<(), CommandError> {
        self.erase_local_data(EraseReason::AccountDelete)
    }

    fn complete_confirmed_account_delete(
        &self,
        task_id: Option<String>,
        accepted_at: u64,
        updated_at: u64,
        completed_at: Option<u64>,
    ) -> Result<AccountDeleteStatusResponse, CommandError> {
        self.erase_confirmed_local()?;
        Ok(AccountDeleteStatusResponse {
            phase: AccountDeletePhase::Done,
            task_id,
            accepted_at: Some(accepted_at),
            updated_at: Some(updated_at),
            completed_at,
        })
    }

    fn account_delete_status_local(&self) -> Result<AccountDeleteStatusStep, CommandError> {
        match self.read_account_delete_marker() {
            AccountDeleteMarkerState::Missing => Ok(AccountDeleteStatusStep::Immediate(
                AccountDeleteStatusResponse {
                    phase: AccountDeletePhase::None,
                    task_id: None,
                    accepted_at: None,
                    updated_at: None,
                    completed_at: None,
                },
            )),
            AccountDeleteMarkerState::Suspicious => {
                log_warn("account delete status: suspicious marker; staying fail-closed");
                Err(error::internal())
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent) => {
                Ok(AccountDeleteStatusStep::Immediate(
                    AccountDeleteStatusResponse {
                        phase: AccountDeletePhase::Unconfirmed,
                        task_id: None,
                        accepted_at: None,
                        updated_at: None,
                        completed_at: None,
                    },
                ))
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted {
                task_id,
                accepted_at,
            }) => Ok(AccountDeleteStatusStep::Immediate(
                AccountDeleteStatusResponse {
                    phase: AccountDeletePhase::Unconfirmed,
                    task_id: Some(task_id),
                    accepted_at: Some(accepted_at),
                    updated_at: None,
                    completed_at: None,
                },
            )),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed {
                task_id,
                accepted_at,
                updated_at,
                completed_at,
                ..
            }) => Ok(AccountDeleteStatusStep::Immediate(
                self.complete_confirmed_account_delete(
                    task_id,
                    accepted_at,
                    updated_at,
                    completed_at,
                )?,
            )),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce }) => {
                Ok(AccountDeleteStatusStep::Query {
                    address,
                    nonce,
                    known_task_id: None,
                })
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address,
                nonce,
                task_id,
                ..
            }) => Ok(AccountDeleteStatusStep::Query {
                address,
                nonce,
                known_task_id: Some(task_id),
            }),
        }
    }

    fn account_delete_confirm_done(
        &self,
        address: String,
        nonce: String,
        response: AccountDeleteStatusResponse,
    ) -> Result<AccountDeleteStatusResponse, CommandError> {
        let accepted_at = response.accepted_at.ok_or_else(error::internal)?;
        let updated_at = response.updated_at.ok_or_else(error::internal)?;
        self.write_account_delete_marker(&AccountDeleteMarker::Confirmed {
            address,
            nonce,
            task_id: response.task_id.clone(),
            accepted_at,
            updated_at,
            completed_at: response.completed_at,
        })?;
        self.complete_confirmed_account_delete(
            response.task_id,
            accepted_at,
            updated_at,
            response.completed_at,
        )
    }

    /// Direct TLS transport for account-delete status/submit while the vault
    /// is locked or a 4409 gate is active: no vault, token, network gate,
    /// messaging service, database or WS is opened here.
    fn account_delete_http(&self) -> Result<(String, Arc<dyn HttpTransport>), CommandError> {
        let base_url = self.messaging_base_url()?;
        #[cfg(target_os = "android")]
        if is_https_url(&base_url) && !crate::platform::android::tls::tls_ready() {
            log_warn("TLS verifier unavailable; account delete HTTP stays closed");
            return Err(error::internal());
        }
        #[cfg(test)]
        let injected = lock(&self.test_http).clone();
        #[cfg(not(test))]
        let injected: Option<Arc<dyn HttpTransport>> = None;
        let transport: Arc<dyn HttpTransport> = match injected {
            Some(http) => http,
            None => match ReqwestTransport::new() {
                Ok(http) => Arc::new(http),
                Err(_) => {
                    log_warn("account delete HTTP transport unavailable");
                    return Err(error::internal());
                }
            },
        };
        Ok((base_url, transport))
    }

    /// Account-deletion erase, shell side. The caller must have verified the
    /// password and, when requested, submitted the signed server request.
    ///
    /// A persistent WebView-clear marker is written before the keystore is
    /// destroyed, so every erase path (duress, local-only and server-confirmed)
    /// leaves restartable evidence. The WebView clear is fail-closed: until it
    /// succeeds and is verified, `erase_failed` and the marker stay set and a
    /// restart's WebView-ready pass finishes it.
    fn has_erase_continuation_evidence(&self, keystore: &Path) -> bool {
        self.erase_failed.load(Ordering::SeqCst)
            || self.webview_clear_pending()
            || self.webview_disk_scrub_state().is_valid_present()
            || with_suffix(keystore, ".wipe-pending").exists()
            || matches!(
                self.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. })
            )
    }

    fn webview_clear_pending_path(&self) -> Option<PathBuf> {
        self.data_dir
            .as_ref()
            .ok()
            .map(|dir| dir.join(WEBVIEW_CLEAR_PENDING_FILE))
    }

    fn webview_clear_pending(&self) -> bool {
        self.webview_clear_pending_path()
            .is_some_and(|path| webview_clear_pending_at(&path))
    }

    fn write_webview_clear_pending(&self) -> bool {
        match self.webview_clear_pending_path() {
            Some(path) => write_webview_clear_pending_at(&path),
            None => false,
        }
    }

    fn remove_webview_clear_pending(&self) -> bool {
        match self.webview_clear_pending_path() {
            Some(path) => remove_webview_clear_pending_at(&path),
            None => false,
        }
    }

    fn webview_disk_scrub_path(&self) -> Option<PathBuf> {
        self.data_dir
            .as_ref()
            .ok()
            .map(|dir| dir.join(WEBVIEW_DISK_SCRUB_FILE))
    }

    fn webview_disk_scrub_state(&self) -> WebviewDiskScrubState {
        self.webview_disk_scrub_path()
            .map_or(WebviewDiskScrubState::Invalid, |path| {
                webview_disk_scrub_state_at(&path)
            })
    }

    fn write_webview_disk_scrub_state(&self, state: WebviewDiskScrubState) -> bool {
        #[cfg(test)]
        if self.fail_write_webview_disk_scrub.load(Ordering::SeqCst) {
            return false;
        }
        match self.webview_disk_scrub_path() {
            Some(path) => write_webview_disk_scrub_state_at(&path, state),
            None => false,
        }
    }

    fn remove_webview_disk_scrub(&self) -> bool {
        #[cfg(test)]
        if self.fail_remove_webview_disk_scrub.load(Ordering::SeqCst) {
            return false;
        }
        match self.webview_disk_scrub_path() {
            Some(path) => remove_webview_disk_scrub_at(&path),
            None => false,
        }
    }

    /// Persist the physical-scrub obligation before a keystore wipe. A live
    /// keystore keeps an existing Armed/Required/Failed obligation unchanged;
    /// only Missing/Success writes Armed. Armed still requires the strict
    /// destroyed check before Kotlin may delete WebView data.
    fn arm_webview_disk_scrub_before_keystore_wipe(&self) -> bool {
        let state = self.webview_disk_scrub_state();
        if state == WebviewDiskScrubState::Invalid {
            return false;
        }
        let Ok(keystore) = self.keystore_path() else {
            return false;
        };
        if webview_keystore_destroyed_at(&keystore) {
            return self.advance_webview_disk_scrub_for_destroyed_keystore();
        }
        match state {
            // Never downgrade or rewrite an already durable obligation.
            WebviewDiskScrubState::Armed
            | WebviewDiskScrubState::Required
            | WebviewDiskScrubState::Failed => true,
            WebviewDiskScrubState::Missing | WebviewDiskScrubState::Success => {
                self.write_webview_disk_scrub_state(WebviewDiskScrubState::Armed)
            }
            WebviewDiskScrubState::Invalid => false,
        }
    }

    /// Promote missing/armed only under an explicit erase obligation. An
    /// invalid/corrupt marker is never evidence and is never rewritten.
    fn advance_webview_disk_scrub_for_destroyed_keystore(&self) -> bool {
        let Ok(keystore) = self.keystore_path() else {
            return false;
        };
        if !webview_keystore_destroyed_at(&keystore) {
            return false;
        }
        match self.webview_disk_scrub_state() {
            WebviewDiskScrubState::Success
            | WebviewDiskScrubState::Required
            | WebviewDiskScrubState::Failed => true,
            WebviewDiskScrubState::Armed | WebviewDiskScrubState::Missing => {
                self.write_webview_disk_scrub_state(WebviewDiskScrubState::Required)
            }
            WebviewDiskScrubState::Invalid => false,
        }
    }

    /// Remove stale WebView markers beside a live vault. A pending required /
    /// failed disk obligation (a vault may have been created after an erase)
    /// and an invalid marker are preserved; only stale JS pending and
    /// armed/success disk markers are removed.
    fn cleanup_stale_live_webview_markers(
        &self,
        dir: &Path,
        pending_webview_clear: bool,
        disk_state: WebviewDiskScrubState,
    ) -> bool {
        let _ = remove_temp_files(dir, ".webview-clear-");
        let _ = remove_temp_files(dir, ".webview-disk-scrub-");
        if matches!(
            disk_state,
            WebviewDiskScrubState::Armed | WebviewDiskScrubState::Success
        ) && !self.remove_webview_disk_scrub()
        {
            return false;
        }
        !pending_webview_clear || self.remove_webview_clear_pending()
    }

    fn webview_disk_scrub_succeeded(&self) -> bool {
        self.webview_disk_scrub_state() == WebviewDiskScrubState::Success
    }

    fn erase_local_data(&self, reason: EraseReason) -> Result<(), CommandError> {
        let label = reason.label();
        let _guard = lock(&self.erase_ops);
        // Physical-scrub evidence must be durable before any credential, JS or
        // file may be destroyed. A failed arm aborts without changing them.
        if !self.arm_webview_disk_scrub_before_keystore_wipe() {
            log_warn(&format!(
                "{label}: WebView disk-scrub obligation could not be persisted"
            ));
            self.erase_failed.store(true, Ordering::SeqCst);
            self.webview_clear_only_hold.store(false, Ordering::SeqCst);
            self.refresh_app_state(false);
            return Err(error::internal());
        }
        self.reset_notifications_ready();
        self.invalidation.bump_epoch();
        // Stay blocked from the first step; only a fully complete erase may
        // lift the block (and a restart retries whatever failed).
        self.erase_failed.store(true, Ordering::SeqCst);
        self.webview_clear_only_hold.store(false, Ordering::SeqCst);
        // Durable WebView-clear evidence must exist before the keystore is
        // destroyed (or a `.wipe-pending` marker is consumed), otherwise a
        // crash or a failed WebView clear would be invisible after restart.
        let pending_written = self.write_webview_clear_pending();
        if !pending_written {
            log_warn(&format!(
                "{label}: WebView-clear pending marker could not be persisted"
            ));
        }
        let session = self.session_arc()?;
        // Close the gate first: no new request may start, and the kernel
        // discards anything that was already in flight.
        session.network_gate().disable();
        let build_ops_guard = lock(&self.messaging_build_ops);
        self.stop_messaging_ws();
        if let Some(service) = lock(&self.messaging).as_ref() {
            service.erase_credentials();
            // Close the SQLite handle explicitly before the file disappears:
            // an open connection could recreate -wal/-shm during removal.
            service.db().close();
        }
        let kernel = {
            #[cfg(test)]
            if self.fail_erase_vault_credentials.load(Ordering::SeqCst) {
                Err(error::internal())
            } else {
                session.erase_vault_credentials()
            }
            #[cfg(not(test))]
            session.erase_vault_credentials()
        };
        if kernel.is_err() {
            log_warn(&format!("{label}: keystore wipe failed; unlock stays closed"));
        }
        // Only a confirmed destroyed keystore owes the Required transition; a
        // live keystore returns false from advance without a write failure.
        let disk_scrub_persisted = match self.keystore_path() {
            Ok(keystore) if webview_keystore_destroyed_at(&keystore) => {
                let persisted = self.advance_webview_disk_scrub_for_destroyed_keystore();
                if !persisted {
                    log_warn(&format!(
                        "{label}: WebView disk-scrub obligation could not be persisted"
                    ));
                }
                persisted
            }
            _ => true,
        };
        *lock(&self.messaging) = None;
        drop(build_ops_guard);
        // The erased account must never reuse a cached generation: the next
        // build is a NewLogin boundary that also retires any stale slot.
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        self.service_generation.fetch_add(1, Ordering::SeqCst);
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
        // flag, its entropy and every preview reason go together. The vault
        // is now uninitialized, so raise the onboarding reason before
        // dropping previews: FLAG_SECURE must stay on without a blink while
        // the UI returns to the create/import screen.
        let onboarding_secure_ok = self.set_onboarding_secure(true);
        if !onboarding_secure_ok {
            log_warn(&format!(
                "{label}: FLAG_SECURE could not be raised for onboarding"
            ));
        }
        self.clear_all_previews();

        let mut complete =
            kernel.is_ok() && pending_written && onboarding_secure_ok && disk_scrub_persisted;
        let Ok(dir) = self.data_dir.as_ref() else {
            self.erase_failed.store(true, Ordering::SeqCst);
            return Err(error::internal());
        };
        // Credential erasure completes outside the fence: the refresh-token
        // store and the biometric keystore are platform stores, not directory
        // operations, and a keystore write inside the lease is forbidden by the
        // lock order (design §5.1).
        if self.token_store().clear().is_err() {
            log_warn(&format!("{label}: refresh token could not be cleared"));
            complete = false;
        }
        if self.platform.reset_push_intent().is_err() {
            log_warn(&format!("{label}: push intent could not be cleared"));
            complete = false;
        }
        // Host builds have no biometric Keystore port (a NotConfigured stub),
        // so only a device failure counts here.
        #[cfg(target_os = "android")]
        if self.platform.delete_biometric_key().is_err() {
            log_warn(&format!("{label}: biometric key could not be cleared"));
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
                log_warn(&format!(
                    "{label}: storage fence unavailable; staying fail-closed"
                ));
                self.erase_failed.store(true, Ordering::SeqCst);
                return Err(error::internal());
            }
        };
        lease.set_erase_latched();
        // Fixed order: erase_ops -> maintenance lease -> cleanup_ops. Every
        // cleanup path takes the write side before this lock, never the reverse.
        let _cleanup = crate::cache::lock_cleanup();
        if crate::media::cleanup_all().is_err() {
            log_warn(&format!("{label}: shell media could not be cleared"));
            complete = false;
        }
        if !remove_media_objects_dir(dir) {
            log_warn(&format!(
                "{label}: media ciphertext store could not be cleared"
            ));
            complete = false;
        }
        // The kernel and Kotlin media cleanups cover media-tmp; camera staging,
        // clipboard staging (filesDir) and the legacy files-tree media root
        // hold user images too and must not survive the erase in this process.
        if let Ok(dirs) = self.shell_cache_dirs() {
            for path in [&dirs.camera_staging, &dirs.legacy] {
                if let Err(error) = std::fs::remove_dir_all(path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        log_warn(&format!(
                            "{label}: {} could not be removed",
                            path.display()
                        ));
                        complete = false;
                    }
                }
            }
            if let Err(error) = std::fs::remove_dir_all(&dirs.clipboard_staging) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log_warn(&format!(
                        "{label}: clipboard_staging could not be removed"
                    ));
                    complete = false;
                }
            }
        } else {
            log_warn(&format!("{label}: shell media roots are unavailable"));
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
            log_warn(&format!(
                "{label}: a stale settings temp file could not be removed"
            ));
            complete = false;
        } else if removed_temps > 0 {
            log_warn(&format!("{label}: stale settings temp files removed"));
        }
        let (removed_marker_temps, marker_temps_ok) = remove_temp_files(dir, ".account-delete-");
        if !marker_temps_ok {
            log_warn(&format!(
                "{label}: a stale account-delete temp file could not be removed"
            ));
            complete = false;
        } else if removed_marker_temps > 0 {
            log_warn(&format!(
                "{label}: stale account-delete temp files removed"
            ));
        }
        let (removed_webview_temps, webview_temps_ok) = remove_temp_files(dir, ".webview-clear-");
        if !webview_temps_ok {
            log_warn(&format!(
                "{label}: a stale webview-clear temp file could not be removed"
            ));
            complete = false;
        } else if removed_webview_temps > 0 {
            log_warn(&format!(
                "{label}: stale webview-clear temp files removed"
            ));
        }
        // Logical erase completes after the JS clear is verified. The
        // physical disk marker stays untouched until Kotlin verifies the
        // next cold-start scrub; it never blocks same-process onboarding.
        // Accepted limitation: a new vault created before that cold start may
        // lose non-sensitive WebView UI prefs to the retained Required scrub;
        // its keystore, core DB and message data are never touched.
        let other_complete = complete;
        // Clear WebView app storage before deciding whether the erase
        // completed: a failure must keep the pending marker, shell latch and
        // storage latch set so the WebView-ready pass can retry after restart.
        let webview_cleared = self.clear_webview_data();
        if !webview_cleared {
            complete = false;
        }
        // Explicit erase is a marker clear hook, but only after every other
        // deletion succeeded. Remove the stronger account marker first so a
        // failure preserves both it and the 4409 marker/latch.
        if complete
            && reason == EraseReason::AccountDelete
            && !self.remove_account_delete_marker()
        {
            log_warn(&format!(
                "{label}: account delete marker could not be removed"
            ));
            complete = false;
        }
        if complete {
            if let Some(marker_path) = self.session_invalidation_marker_path() {
                if !remove_session_invalidation_marker_at(&marker_path) {
                    log_warn(&format!(
                        "{label}: session invalidation marker could not be removed"
                    ));
                    complete = false;
                }
            } else {
                complete = false;
            }
            if complete {
                let (removed_inv_temps, inv_temps_ok) =
                    remove_temp_files(dir, ".session-invalidated-");
                if !inv_temps_ok {
                    log_warn(&format!(
                        "{label}: a stale invalidation marker temp file could not be removed"
                    ));
                    complete = false;
                } else if removed_inv_temps > 0 {
                    log_warn(&format!(
                        "{label}: stale invalidation marker temp files removed"
                    ));
                }
            }
            if complete
                && self.webview_disk_scrub_succeeded()
                && !self.remove_webview_disk_scrub()
            {
                log_warn(&format!(
                    "{label}: WebView disk-scrub marker could not be removed"
                ));
                complete = false;
            }
            if complete && !self.remove_webview_clear_pending() {
                log_warn(&format!(
                    "{label}: WebView-clear pending marker could not be removed"
                ));
                complete = false;
            }
        } else {
            log_warn(&format!(
                "{label}: incomplete; session invalidation marker preserved"
            ));
        }
        let webview_only_hold = other_complete
            && !webview_cleared
            && !complete
            && self.webview_clear_pending();
        self.webview_clear_only_hold
            .store(webview_only_hold, Ordering::SeqCst);
        if complete {
            // Clear the latch before releasing the write side: the process may
            // build storage again only after a fully complete erase.
            lease.clear_erase_latched();
        } else if disk_scrub_persisted
            && matches!(
                self.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. })
            )
        {
            // Confirmed server deletion stays retryable in-process via
            // account_delete_status; the shell erase_failed latch and both
            // markers remain set until a complete phase two succeeds. A
            // WebView-only hold likewise keeps erase_failed and the pending
            // marker until the WebView-ready pass clears and verifies it. If
            // the disk-scrub obligation failed to persist after the keystore
            // was destroyed, keep the storage latch until cold start.
            lease.clear_erase_latched();
        }
        drop(_cleanup);
        drop(lease);
        // A failure anywhere above keeps this process fail-closed (and the
        // latch set): a new vault must not be minted on top of the residue.
        // A restart's startup sweep retries the deletions.
        self.erase_failed.store(!complete, Ordering::SeqCst);
        if complete {
            self.clear_invalidation_memory();
            self.invalidation.bump_epoch();
            self.clear_current_account_tag();
        }
        self.refresh_app_state(false);
        if complete {
            Ok(())
        } else {
            Err(error::internal())
        }
    }

    /// Clears the WebView browsing data and app storage (localStorage,
    /// sessionStorage, IndexedDB and CacheStorage). Returns false on any
    /// dispatch or verification failure so the erase stays fail-closed.
    ///
    /// wry's Android `clear_all_browsing_data` only removes legacy
    /// `webview.db`/`webviewCache.db` and clears cache/history/form data; it
    /// does not clear `CookieManager`. Keel's WebView does not write cookies
    /// (no `document.cookie`/`setCookie`/`CookieManager` in shell or UI), and
    /// device acceptance still checks that no WebView cookie persists across
    /// an erase.
    fn clear_webview_data(&self) -> bool {
        #[cfg(test)]
        {
            self.webview_clear_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_webview_clear.load(Ordering::SeqCst) {
                return false;
            }
            if self.app.get().is_none() {
                return self
                    .test_webview_clear_without_app
                    .load(Ordering::SeqCst);
            }
        }
        let Some(app) = self.app.get() else {
            log_warn("account erase: no app handle for WebView clear");
            return false;
        };
        let Some(window) = app.get_webview_window("main") else {
            log_warn("account erase: no webview window for WebView clear");
            return false;
        };
        let mut ok = true;
        if window.clear_all_browsing_data().is_err() {
            log_warn("account erase: WebView browsing data could not be cleared");
            ok = false;
        }
        if !clear_webview_storage(&window) {
            log_warn("account erase: WebView localStorage/IndexedDB/cache could not be cleared");
            ok = false;
        }
        ok
    }

    /// Startup pass for an interrupted erase: when the keystore file is
    /// **absent or zero-length**, remove the whitelisted account data an
    /// earlier erase may have left behind. Runs before the first paint.
    ///
    /// An unreadable, non-empty damaged or otherwise suspicious keystore keeps
    /// every file for the user to resolve, so a damaged vault can never
    /// silently lose messages; a zero-length file is already destroyed and
    /// continues the interrupted cleanup.
    fn cleanup_residual_account_data(&self) {
        let Ok(dir) = self.data_dir.as_ref() else {
            return;
        };
        let keystore = dir.join(KEYSTORE_FILE);
        // An uninitialized vault behind an active invalidation marker is the
        // onboarding path: the marker, drafts and any other user residue must
        // survive until explicit onboarding recovery clears the gate. Only a
        // genuine erase continuation, or the suspicious-marker no-keystore
        // anti-deadlock exception, may pass through.
        let suspicious_without_keystore = matches!(
            self.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        ) && matches!(
            std::fs::symlink_metadata(&keystore),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        );
        if self.session_invalidation_active()
            && !self.has_erase_continuation_evidence(&keystore)
            && self.vault_is_uninitialized()
            && !suspicious_without_keystore
        {
            log_warn(
                "residual cleanup skipped: invalidation gate active on uninitialized vault",
            );
            return;
        }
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
        let mut preserve_4409_marker = false;
        let mut suspicious_live_wipe = false;
        let keystore_meta_before = std::fs::symlink_metadata(&keystore);
        let keystore_missing_before = matches!(
            &keystore_meta_before,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        );
        let keystore_destroyed_before = keystore_missing_before
            || matches!(
                &keystore_meta_before,
                Ok(metadata)
                    if !metadata.file_type().is_symlink()
                        && !metadata.is_dir()
                        && metadata.len() == 0
            );
        let pending_webview_clear = self.webview_clear_pending();
        let wipe_pending_before = with_suffix(&keystore, ".wipe-pending").exists();
        let disk_scrub_state_before = self.webview_disk_scrub_state();
        let disk_marker_present = disk_scrub_state_before.is_valid_present();
        let keystore_live_regular_before = matches!(
            &keystore_meta_before,
            Ok(metadata)
                if !metadata.file_type().is_symlink()
                    && !metadata.is_dir()
                    && metadata.len() > 0
        );
        if disk_scrub_state_before == WebviewDiskScrubState::Invalid {
            // A corrupt/unreadable/non-regular disk marker is never evidence,
            // never rewritten, promoted or removed. Keep everything untouched
            // and fail closed until it is repaired.
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn(
                "residual cleanup: invalid WebView disk-scrub marker; staying fail-closed",
            );
            return;
        }
        match self.read_account_delete_marker() {
            AccountDeleteMarkerState::Suspicious => match keystore_meta_before {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    clear_marker_after_cleanup = true;
                    preserve_4409_marker = true;
                }
                _ if wipe_pending_before => {
                    // A persisted wipe marker is real evidence of an interrupted
                    // erase. Retry the wipe but keep the suspicious account
                    // marker and 4409 gate fail-closed.
                    preserve_4409_marker = true;
                    suspicious_live_wipe = true;
                }
                _ => {
                    self.erase_failed.store(true, Ordering::SeqCst);
                    log_warn("account delete marker suspicious; account creation stays blocked");
                    return;
                }
            },
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. }) => {
                if self.erase_local_data(EraseReason::AccountDelete).is_err() {
                    log_warn(
                        "confirmed account delete: local erase incomplete; staying fail-closed",
                    );
                    return;
                }
            }
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
            | AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. })
            | AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent)
            | AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted { .. }) => {
                // Only Confirmed may start an erase. A real pending WebView
                // clear, `.wipe-pending`, or a recognized disk marker beside a
                // strictly destroyed keystore proves an erase already ran and
                // must finish instead of deadlocking on a non-confirmed marker.
                if keystore_destroyed_before
                    && (pending_webview_clear || wipe_pending_before || disk_marker_present)
                {
                    clear_marker_after_cleanup = true;
                } else if keystore_live_regular_before && wipe_pending_before {
                    // A live vault with `.wipe-pending` is a real interrupted
                    // wipe, not stale WebView evidence. Keep its markers and
                    // continue to the wipe retry below.
                    clear_marker_after_cleanup = true;
                } else {
                    if keystore_live_regular_before
                        && (pending_webview_clear || disk_marker_present)
                    {
                        log_warn(
                            "residual cleanup: removing stale WebView markers beside a live keystore",
                        );
                        if !self.cleanup_stale_live_webview_markers(
                            dir,
                            pending_webview_clear,
                            disk_scrub_state_before,
                        ) {
                            self.erase_failed.store(true, Ordering::SeqCst);
                            log_warn(
                                "residual cleanup: stale WebView marker could not be removed; staying fail-closed",
                            );
                        } else {
                            self.webview_clear_only_hold.store(false, Ordering::SeqCst);
                        }
                    }
                    log_warn(
                        "account delete marker is not confirmed; residual cleanup skipped",
                    );
                    return;
                }
            }
            AccountDeleteMarkerState::Missing => {}
        }
        // Failures before the whitelist sweep starts must survive the
        // suspicious-marker success branch below: a cleanup that could not
        // clear push state is not complete and may not lift the latch or
        // remove the marker.
        let mut latched = suspicious_live_wipe;
        let wipe_pending = with_suffix(&keystore, ".wipe-pending").exists();
        let keystore_metadata = std::fs::symlink_metadata(&keystore);
        match &keystore_metadata {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                log_warn("residual cleanup skipped: keystore could not be inspected");
                return;
            }
            Ok(metadata) if metadata.file_type().is_symlink() => {
                log_warn("residual cleanup skipped: keystore path is a symlink");
                return;
            }
            Ok(metadata) if metadata.is_dir() => {
                log_warn("residual cleanup skipped: keystore path is not a file");
                return;
            }
            Ok(metadata) if metadata.len() == 0 => {}
            Ok(_) => {
                // A live keystore without a wipe marker is a real account:
                // never write a WebView-clear todo for a normal startup.
                if !wipe_pending && !clear_marker_after_cleanup {
                    if pending_webview_clear || disk_marker_present {
                        // A stale WebView marker left beside a live vault is
                        // safe to remove and must not latch normal startup.
                        log_warn(
                            "residual cleanup: removing stale WebView markers beside a live keystore",
                        );
                        if !self.cleanup_stale_live_webview_markers(
                            dir,
                            pending_webview_clear,
                            disk_scrub_state_before,
                        ) {
                            self.erase_failed.store(true, Ordering::SeqCst);
                            log_warn(
                                "residual cleanup: stale WebView marker could not be removed; staying fail-closed",
                            );
                        } else {
                            self.webview_clear_only_hold.store(false, Ordering::SeqCst);
                        }
                    } else {
                        log_warn("residual cleanup skipped: keystore is not empty");
                    }
                    return;
                }
            }
        }
        // Confirmed startup deletion may have completed inside
        // erase_local_data and removed both WebView markers. Refresh the JS
        // snapshot after that branch, then freeze the disk obligation before
        // this sweep writes a fresh JS pending marker. A first run with no
        // real erase evidence and a missing keystore must stay N/A.
        let pending_webview_clear = self.webview_clear_pending();
        let disk_state_now = self.webview_disk_scrub_state();
        let disk_scrub_required = pending_webview_clear
            || wipe_pending
            || clear_marker_after_cleanup
            || disk_state_now.is_valid_present();
        if disk_scrub_required && disk_state_now == WebviewDiskScrubState::Invalid {
            // Never rewrite or promote an invalid/corrupt marker. Keep the
            // real evidence and fence fail-closed until it is repaired.
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn(
                "residual cleanup: invalid WebView disk-scrub marker with erase evidence; staying fail-closed",
            );
            return;
        }
        if pending_webview_clear {
            // A pending WebView clear is resumable erase evidence: stay
            // fail-closed until cleanup or the WebView-ready pass verifies it.
            self.erase_failed.store(true, Ordering::SeqCst);
        }
        if wipe_pending && !self.arm_webview_disk_scrub_before_keystore_wipe() {
            log_warn(
                "residual cleanup: WebView disk-scrub obligation could not be persisted",
            );
            self.erase_failed.store(true, Ordering::SeqCst);
            return;
        }
        // Persist the WebView-clear todo only after confirming this is an
        // erase continuation, and before any keystore wipe or file deletion
        // in this sweep so a crash or failed WebView clear stays visible
        // across restarts. A no-evidence missing-keystore sweep writes none.
        if disk_scrub_required && !self.write_webview_clear_pending() {
            log_warn("residual cleanup: WebView-clear pending marker could not be persisted");
            self.erase_failed.store(true, Ordering::SeqCst);
            latched = true;
        }
        // A persisted wipe marker proves an erase started and did not finish.
        // Retrying it here is the only force-delete entry outside the account
        // flow; regular vault operations keep refusing to load that keystore.
        if wipe_pending {
            // A wipe attempt starts the next vault from disabled even if the
            // retry fails closed.
            if self.reset_push_intent_for_cleanup().is_err() {
                log_warn("residual cleanup: push intent could not be cleared");
                self.erase_failed.store(true, Ordering::SeqCst);
                latched = true;
            }
            let retried = self.erase_vault_credentials_for_cleanup();
            if !retried {
                log_warn("residual cleanup: keystore wipe retry failed; staying fail-closed");
                self.erase_failed.store(true, Ordering::SeqCst);
                return;
            }
        }
        let keystore_gone = match std::fs::symlink_metadata(&keystore) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    log_warn("residual cleanup skipped: keystore path is a symlink");
                    return;
                } else if metadata.is_dir() {
                    log_warn("residual cleanup skipped: keystore path is not a file");
                    return;
                } else if metadata.len() == 0 {
                    // A zero-length keystore is already destroyed; finish the
                    // interrupted erase instead of leaving every file behind.
                    if !remove_file_best_effort(&keystore) {
                        log_warn(
                            "residual cleanup: empty keystore could not be removed; staying fail-closed",
                        );
                        self.erase_failed.store(true, Ordering::SeqCst);
                        return;
                    }
                    log_warn("residual cleanup: empty keystore treated as destroyed");
                    true
                } else {
                    log_warn("residual cleanup skipped: keystore is not empty");
                    return;
                }
            }
            Err(_) => {
                log_warn("residual cleanup skipped: keystore could not be inspected");
                return;
            }
        };
        if keystore_gone {
            // Persist the physical-scrub obligation before any marker or
            // WebView clear can run; a failed write stays fail-closed.
            if disk_scrub_required
                && !self.advance_webview_disk_scrub_for_destroyed_keystore()
            {
                log_warn(
                    "residual cleanup: WebView disk-scrub obligation could not be persisted; staying fail-closed",
                );
                self.erase_failed.store(true, Ordering::SeqCst);
                return;
            }
            // The keystore is absent (first run or interrupted erase):
            // no vault may inherit an earlier push intent, pending
            // unregister marker or registered hint.
            if self.reset_push_intent_for_cleanup().is_err() {
                log_warn("residual cleanup: push intent could not be cleared");
                self.erase_failed.store(true, Ordering::SeqCst);
                latched = true;
            }
            if !self.erase_vault_credentials_for_cleanup() {
                log_warn("residual cleanup: kernel push state could not be cleared");
                self.erase_failed.store(true, Ordering::SeqCst);
                latched = true;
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
        let _cleanup = crate::cache::lock_cleanup();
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
        let (removed_webview_temps, webview_temps_ok) =
            remove_temp_files(dir, ".webview-clear-");
        removed += removed_webview_temps;
        if !webview_temps_ok {
            complete = false;
        }
        let other_complete = complete;
        // Fresh missing/zero keystore with no real continuation evidence owes
        // no WebView clear. A setup-stage clear failure (no ready document or
        // window) must not latch a brand-new install. Accepted limitation: a
        // same-process new vault after erase may still have its non-sensitive
        // WebView UI prefs scrubbed on the next cold start while Required is
        // retained; keystore, DB and message data stay intact.
        let fresh_without_evidence = !disk_scrub_required && keystore_gone;
        let webview_cleared = if fresh_without_evidence {
            true
        } else {
            self.clear_webview_data()
        };
        if !webview_cleared {
            complete = false;
        }
        // Residual erase is an explicit erase continuation, except the
        // suspicious-marker no-keystore recovery path must leave the 4409
        // marker untouched, and an incomplete/latched cleanup or a failed
        // WebView clear must preserve it fail-closed. Residual preserves 4409
        // only for this recovery cold start: the retained disk marker is still
        // valid continuation evidence, so a later cold start with the account
        // marker now Missing may clear 4409 as a normal erase continuation.
        // Remove the stronger account marker before 4409 so an account-marker
        // failure preserves both.
        let mut account_marker_cleared = !clear_marker_after_cleanup;
        if clear_marker_after_cleanup && complete && !latched && webview_cleared {
            if self.remove_account_delete_marker() {
                account_marker_cleared = true;
            } else {
                log_warn("residual cleanup: account delete marker could not be removed");
                complete = false;
            }
        }
        if preserve_4409_marker {
            log_warn(
                "residual cleanup: suspicious account-delete recovery leaves 4409 marker untouched",
            );
        } else if complete && !latched {
            if let Some(marker_path) = self.session_invalidation_marker_path() {
                if marker_path.exists() {
                    removed += 1;
                }
                if !remove_session_invalidation_marker_at(&marker_path) {
                    complete = false;
                }
            } else {
                complete = false;
            }
            let (removed_inv_temps, inv_temps_ok) =
                remove_temp_files(dir, ".session-invalidated-");
            removed += removed_inv_temps;
            if !inv_temps_ok {
                complete = false;
            }
        } else {
            log_warn(
                "residual cleanup incomplete; session invalidation marker preserved",
            );
        }
        // Disk marker is removed only after account cleanup succeeded and
        // only once Kotlin verified physical success; it is deleted before
        // the JS pending marker so a disk deletion failure preserves JS
        // evidence as well. A pending required/failed marker is retained.
        if complete
            && !latched
            && webview_cleared
            && account_marker_cleared
            && self.webview_disk_scrub_state() == WebviewDiskScrubState::Success
            && !self.remove_webview_disk_scrub()
        {
            log_warn("residual cleanup: WebView disk-scrub marker could not be removed");
            complete = false;
        }
        if complete
            && !latched
            && webview_cleared
            && account_marker_cleared
            && !self.remove_webview_clear_pending()
        {
            log_warn("residual cleanup: WebView-clear pending marker could not be removed");
            complete = false;
        }
        let webview_only_hold = other_complete
            && !webview_cleared
            && !latched
            && self.webview_clear_pending();
        if complete && !latched {
            // Clear the latch before releasing the write side; a failure keeps
            // it set, so nothing may build storage on the residue.
            lease.clear_erase_latched();
        } else if webview_only_hold {
            // Other residue is gone; release the kernel fence so the
            // WebView-ready pass can acquire a maintenance lease. The shell
            // erase_failed latch and pending marker remain set until then.
            lease.clear_erase_latched();
        }
        drop(_cleanup);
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
            if complete && !latched && webview_cleared && account_marker_cleared {
                self.webview_clear_only_hold.store(false, Ordering::SeqCst);
                self.erase_failed.store(false, Ordering::SeqCst);
                self.clear_invalidation_memory();
                self.invalidation.bump_epoch();
                self.clear_current_account_tag();
                self.service_generation.fetch_add(1, Ordering::SeqCst);
                self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
                log_warn("account delete marker cleared after residual cleanup");
            } else if webview_only_hold {
                self.webview_clear_only_hold.store(true, Ordering::SeqCst);
                self.erase_failed.store(true, Ordering::SeqCst);
                log_warn(
                    "account delete marker cleanup awaits WebView-ready clear; account creation stays blocked",
                );
            } else {
                self.webview_clear_only_hold.store(false, Ordering::SeqCst);
                self.erase_failed.store(true, Ordering::SeqCst);
                log_warn(
                    "account delete marker remediation incomplete; account creation stays blocked",
                );
            }
            return;
        }
        if webview_only_hold {
            // Other residue is gone, but the WebView clear is still owed:
            // keep the shell latch and pending marker until the WebView-ready
            // pass clears and verifies WebView storage.
            self.webview_clear_only_hold.store(true, Ordering::SeqCst);
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn(
                "residual cleanup complete except WebView clear; awaiting WebView-ready pass",
            );
        } else if !complete || latched {
            // Residue is still reachable: no new vault may be created on it.
            self.webview_clear_only_hold.store(false, Ordering::SeqCst);
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn("residual cleanup incomplete; account creation stays blocked");
        } else {
            self.webview_clear_only_hold.store(false, Ordering::SeqCst);
            self.erase_failed.store(false, Ordering::SeqCst);
            self.clear_invalidation_memory();
            self.invalidation.bump_epoch();
            self.clear_current_account_tag();
            self.service_generation.fetch_add(1, Ordering::SeqCst);
            self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// WebView-ready pass for a pending WebView clear left by an erase that
    /// could not run or verify the WebView clear (including cold-start
    /// confirmed deletion, whose residual sweep runs before the WebView
    /// exists). Runs from the page-load Finished replay and the first frontend
    /// init; clears and verifies WebView storage first, then removes the
    /// pending (and any Confirmed/suspicious/Intent/Accepted) markers and only
    /// then lifts the shell latch. Any failure keeps the latch and marker
    /// fail-closed.
    fn finish_pending_webview_clear(&self) -> bool {
        let _guard = lock(&self.erase_ops);
        if !self.webview_clear_pending() {
            return true;
        }
        if !self.webview_clear_only_hold.load(Ordering::SeqCst) {
            log_warn(
                "pending WebView clear: residual cleanup has not settled; staying fail-closed",
            );
            return false;
        }
        if self.gate.erase_latched() {
            log_warn(
                "pending WebView clear: storage fence latched; staying fail-closed",
            );
            return false;
        }
        if !self.clear_webview_data() {
            log_warn(
                "pending WebView clear: WebView storage could not be cleared; staying fail-closed",
            );
            return false;
        }
        let lease = match self.gate.maintenance_lease() {
            Ok(lease) => lease,
            Err(_) => {
                log_warn(
                    "pending WebView clear: storage fence unavailable; staying fail-closed",
                );
                return false;
            }
        };
        let _cleanup = crate::cache::lock_cleanup();
        let Ok(dir) = self.data_dir.as_ref() else {
            return false;
        };
        if !self.webview_clear_pending() {
            return false;
        }
        let disk_state = self.webview_disk_scrub_state();
        if disk_state == WebviewDiskScrubState::Invalid {
            self.erase_failed.store(true, Ordering::SeqCst);
            log_warn(
                "pending WebView clear: invalid disk-scrub marker; staying fail-closed",
            );
            return false;
        }
        if webview_keystore_destroyed_at(&dir.join(KEYSTORE_FILE))
            && !self.advance_webview_disk_scrub_for_destroyed_keystore()
        {
            log_warn(
                "pending WebView clear: disk-scrub obligation could not be persisted; staying fail-closed",
            );
            self.erase_failed.store(true, Ordering::SeqCst);
            return false;
        }
        let account_marker = self.read_account_delete_marker();
        let suspicious_recovery =
            matches!(account_marker, AccountDeleteMarkerState::Suspicious);
        let mut ok = true;
        if !matches!(account_marker, AccountDeleteMarkerState::Missing)
            && !self.remove_account_delete_marker()
        {
            ok = false;
        }
        if !suspicious_recovery && ok {
            if let Some(marker_path) = self.session_invalidation_marker_path() {
                if !remove_session_invalidation_marker_at(&marker_path) {
                    ok = false;
                }
            } else {
                ok = false;
            }
            let (_, inv_temps_ok) = remove_temp_files(dir, ".session-invalidated-");
            if !inv_temps_ok {
                ok = false;
            }
        }
        let (_, webview_temps_ok) = remove_temp_files(dir, ".webview-clear-");
        if !webview_temps_ok {
            ok = false;
        }
        if ok
            && disk_state == WebviewDiskScrubState::Success
            && !self.remove_webview_disk_scrub()
        {
            ok = false;
        }
        if ok && !self.remove_webview_clear_pending() {
            ok = false;
        }
        if !ok {
            log_warn("pending WebView clear: marker recheck failed; staying fail-closed");
            return false;
        }
        self.webview_clear_only_hold.store(false, Ordering::SeqCst);
        self.erase_failed.store(false, Ordering::SeqCst);
        self.clear_invalidation_memory();
        self.invalidation.bump_epoch();
        self.clear_current_account_tag();
        self.service_generation.fetch_add(1, Ordering::SeqCst);
        self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        drop(_cleanup);
        drop(lease);
        self.refresh_app_state(false);
        true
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
        if self.session_invalidation_active() {
            return Ok(NetworkEnableResponse { enabled: false });
        }
        let response = self.session()?.network_enable()?;
        if response.enabled {
            self.maybe_clear_delivered_notifications("network_enable");
        }
        Ok(response)
    }

    fn terms_gate_visible(&self) -> bool {
        let Ok(store) = self.terms_store() else {
            return true;
        };
        let vault_present = self
            .keystore_path()
            .map(|path| path.exists())
            .unwrap_or(false);
        let status = store.status(vault_present, SystemClock::new().now_ms());
        status
            .accepted_version
            .is_some_and(|accepted| accepted < status.current_version)
    }

    fn native_foreground_authorized(&self) -> bool {
        let state = lock(&self.app_lifecycle);
        state.native_observed
            && state.native_foreground
            && state.decisions_in_flight == 0
            && state.foreground_authorized == Some(state.generation)
    }

    fn notifications_clear_eligible(&self) -> bool {
        if !self.ui_ready.load(Ordering::SeqCst)
            || self.soft_locked.load(Ordering::SeqCst)
            || !self.native_foreground_authorized()
            || self.session_invalidation_active()
            || self.account_delete_marker_blocks_cleanup()
            || self.terms_gate_visible()
            || !self.vault_unlocked()
        {
            return false;
        }
        self.session()
            .map(|session| session.network_enabled())
            .unwrap_or(false)
    }

    fn maybe_clear_delivered_notifications(&self, reason: &str) {
        let generation = self.notifications_generation.load(Ordering::SeqCst);
        let owner = generation.wrapping_add(1);
        if !self.notifications_clear_eligible() {
            self.reset_notifications_ready();
            return;
        }
        #[cfg(test)]
        if self
            .notifications_reset_before_cas
            .swap(false, Ordering::SeqCst)
        {
            self.reset_notifications_ready();
        }
        if self
            .notifications_ready_generation
            .compare_exchange(0, owner, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        #[cfg(test)]
        if self
            .notifications_reset_after_cas
            .swap(false, Ordering::SeqCst)
        {
            self.reset_notifications_ready();
        }
        #[cfg(test)]
        {
            let hook = {
                let mut slot = match self.notifications_after_cas_hook.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                slot.take()
            };
            if let Some(hook) = hook {
                hook();
            }
        }
        let result = {
            let _gate = lock(&self.notifications_clear_gate);
            if self.notifications_generation.load(Ordering::SeqCst) != generation {
                let _ = self.notifications_ready_generation.compare_exchange(
                    owner,
                    0,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
                return;
            }
            let shell_generation = match self.platform.notification_clear_generation() {
                Ok(generation) => generation,
                Err(_) => {
                    let _ = self.notifications_ready_generation.compare_exchange(
                        owner,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                    crate::scanner::log_event(&format!(
                        "notifications.clear reason={reason} result=failed"
                    ));
                    return;
                }
            };
            match self
                .platform
                .clear_delivered_notifications(shell_generation)
            {
                Ok(true) => "ok",
                Ok(false) => {
                    if self.platform.notification_clear_generation().ok() != Some(shell_generation)
                    {
                        let _ = self.notifications_ready_generation.compare_exchange(
                            owner,
                            0,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        );
                    }
                    "failed"
                }
                Err(_) => "failed",
            }
        };
        crate::scanner::log_event(&format!(
            "notifications.clear reason={reason} result={result}"
        ));
    }

    #[cfg(test)]
    fn set_notifications_after_cas_hook_for_test(&self, hook: Option<Arc<dyn Fn() + Send + Sync>>) {
        *lock(&self.notifications_after_cas_hook) = hook;
    }

    fn reset_notifications_ready(&self) {
        let _gate = lock(&self.notifications_clear_gate);
        self.notifications_ready_generation
            .store(0, Ordering::SeqCst);
        self.notifications_generation.fetch_add(1, Ordering::SeqCst);
        let _ = self.platform.reset_notification_clear_generation();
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

    /// Shared tail for a newly created/imported vault: clear the invalidation
    /// marker (only a successful clear releases the scanner fast path), bump
    /// the recovery epoch and build messaging readiness when the gate is gone.
    fn finish_new_vault(&self) -> Result<(), CommandError> {
        self.invalidation.bump_epoch();
        if !self.clear_session_invalidation_state() {
            log_warn("new vault marker clear failed; invalidation gate stays active");
            self.set_locked_secure(true);
            return Err(error::internal());
        }
        self.invalidation.bump_epoch();
        self.update_current_account_tag();
        crate::scanner::unlock_vault();
        self.clear_messaging_background_paused_for_unlock();
        if self
            .messaging_with_origin(ReadyOrigin::CommitOrImport)
            .is_err()
        {
            log_warn("messaging build after new vault failed; messaging stays closed");
        }
        Ok(())
    }

    fn commit(&self, request: VaultCommitRequest) -> Result<VaultAddressResponse, CommandError> {
        let _erase = lock(&self.erase_ops);
        self.ensure_erase_settled()?;
        self.invalidation.bump_epoch();
        let address = self.session()?.commit(request)?;
        self.finish_preview();
        // Design v7.1: onboarding builds readiness only — no network gate, no
        // WS; onboarding stays offline until Home's `network_enable`. A build
        // failure must not fail a vault that now exists; a marker clear
        // failure is fail-closed and does fail the command.
        let finished = self.finish_new_vault();
        self.refresh_app_state(false);
        finished?;
        Ok(address)
    }

    fn import(&self, request: VaultImportRequest) -> Result<VaultAddressResponse, CommandError> {
        let _erase = lock(&self.erase_ops);
        self.ensure_erase_settled()?;
        self.invalidation.bump_epoch();
        let address = self.session()?.import(request)?;
        self.finish_preview();
        // Same as `commit`: readiness only, no gate, no WS.
        let finished = self.finish_new_vault();
        if finished.is_ok() {
            // A successful import leaves a fresh login boundary pending: the
            // readiness build above may have consumed the previous one, and
            // the next service access must still pass through NewLogin.
            self.login_boundary_gen.fetch_add(1, Ordering::SeqCst);
        }
        self.refresh_app_state(false);
        finished?;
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

    fn unlock_biometric_with_attempt_epoch(
        &self,
        mwk: Zeroizing<Vec<u8>>,
        attempt_epoch: u64,
    ) -> Result<VaultStatus, CommandError> {
        let (was_unlocked, outcome, locked_secure, gate_active, _wiped) = {
            let _ops = lock(&self.lock_ops);
            let was_unlocked = self.is_unlocked();
            let had_vault = self
                .data_dir
                .as_ref()
                .is_ok_and(|dir| dir.join(KEYSTORE_FILE).exists());
            let outcome = self
                .session()
                .and_then(|session| session.unlock_biometric(mwk));
            let gate_active = self.session_invalidation_active();
            let wipe_failed = self
                .session()
                .map(|session| session.wipe_failed())
                .unwrap_or(false);
            let (mut locked_secure, onboarding_secure, vault_wiped) = match &outcome {
                Ok(status) => {
                    self.soft_locked.store(false, Ordering::SeqCst);
                    let (locked, onboarding) = secure_reasons(status.state);
                    (locked, onboarding, false)
                }
                Err(_) => self.vault_secure_fail_closed(),
            };
            let wiped = had_vault && (vault_wiped || wipe_failed);
            if matches!(&outcome, Ok(status) if matches!(status.state, VaultState::Unlocked)) {
                if gate_active {
                    // The invalidation gate keeps FLAG_SECURE on even though
                    // the vault is unlocked; only session_login clears it.
                    locked_secure = true;
                    if self.invalidation.recovery_epoch.load(Ordering::SeqCst) == attempt_epoch
                    {
                        self.invalidation
                            .fresh_unlock_verified_epoch
                            .store(attempt_epoch, Ordering::SeqCst);
                    }
                }
                self.update_current_account_tag();
            }
            // Turn a reason on before clearing the other so FLAG_SECURE never
            // blinks off in the middle of a state transition.
            self.set_onboarding_secure(onboarding_secure);
            self.set_locked_secure(locked_secure);
            if wiped {
                self.handle_duress_wipe_shell();
            }
            (was_unlocked, outcome, locked_secure, gate_active, wiped)
        };
        match outcome {
            Ok(status) => {
                if !gate_active {
                    self.after_unlock_ready(&status);
                }
                self.refresh_app_state(false);
                if matches!(status.state, VaultState::Unlocked) {
                    self.maybe_clear_delivered_notifications("unlock_biometric");
                }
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

    /// Shell-side state after a duress wipe: keep the notification/WS/preview
    /// teardown and run the same full local erase list as account deletion
    /// (reason Duress) under the caller's `lock_ops` critical section.
    fn handle_duress_wipe_shell(&self) {
        self.reset_notifications_ready();
        self.clear_current_account_tag();
        self.clear_all_previews();
        self.stop_messaging_ws();
        if self.erase_local_data(EraseReason::Duress).is_err() {
            log_warn("duress wipe: local erase incomplete; erase stays latched");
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
        // Inside an active invalidation gate the explicit unlock records only
        // the fresh-unlock proof: no service build, no kernel network_enable,
        // no WS, no push sync, no NextLogin/WebView cleanup and no marker
        // deletion. session_login performs those after its own preflight.
        if self.session_invalidation_active() {
            return;
        }
        self.clear_messaging_background_paused_for_unlock();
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
        let attempt_epoch = self.invalidation.bump_epoch();
        self.unlock_with_attempt_epoch(password, attempt_epoch)
    }

    fn unlock_with_attempt_epoch(
        &self,
        password: &str,
        attempt_epoch: u64,
    ) -> Result<VaultStatus, CommandError> {
        // Read the pre-attempt state, run the attempt, and commit the secure
        // flag under one shell lock: a concurrent `lock_with_reason` must not
        // slip between any two of them. Otherwise an unlock holding a stale
        // `Ok(Unlocked)` could clear the flag that a lock which won the race
        // just set. The session clears the in-memory key before checking the
        // password, so any failure leaves the vault locked.
        let (was_unlocked, outcome, locked_secure, gate_active, wiped) = {
            let _ops = lock(&self.lock_ops);
            let was_unlocked = self.is_unlocked();
            let had_vault = self
                .data_dir
                .as_ref()
                .is_ok_and(|dir| dir.join(KEYSTORE_FILE).exists());
            let outcome = self.session().and_then(|session| session.unlock(password));
            let gate_active = self.session_invalidation_active();
            let wipe_failed = self
                .session()
                .map(|session| session.wipe_failed())
                .unwrap_or(false);
            // Derive the flags from this attempt's own session result while
            // still under `lock_ops`; a failed state read fails closed.
            let (mut locked_secure, onboarding_secure, vault_wiped) = match &outcome {
                Ok(status) => {
                    // Drop the soft lock inside this same critical section, so
                    // init's re-assert can never announce after a success.
                    self.soft_locked.store(false, Ordering::SeqCst);
                    let (locked, onboarding) = secure_reasons(status.state);
                    (locked, onboarding, false)
                }
                Err(_) => self.vault_secure_fail_closed(),
            };
            let wiped = had_vault && (vault_wiped || wipe_failed);
            if matches!(&outcome, Ok(status) if matches!(status.state, VaultState::Unlocked)) {
                if gate_active {
                    // Explicit unlock under the invalidation gate records the
                    // fresh-unlock proof only and keeps FLAG_SECURE on.
                    locked_secure = true;
                    if self.invalidation.recovery_epoch.load(Ordering::SeqCst) == attempt_epoch
                    {
                        self.invalidation
                            .fresh_unlock_verified_epoch
                            .store(attempt_epoch, Ordering::SeqCst);
                    }
                }
                self.update_current_account_tag();
            }
            // A duress unlock wipes the vault and reports AUTH_FAILED; the
            // status turns uninitialized and the UI falls back to onboarding
            // in the same process, without a reload or `init`. Apply the same
            // rule as `init` so that page (and its plaintext phrase) stays
            // under FLAG_SECURE. Turn the onboarding reason on before clearing
            // the lock reason so the flag never blinks off mid-transition.
            self.set_onboarding_secure(onboarding_secure);
            self.set_locked_secure(locked_secure);
            if wiped {
                self.handle_duress_wipe_shell();
            }
            (was_unlocked, outcome, locked_secure, gate_active, wiped)
        };
        match outcome {
            Ok(status) => {
                if !gate_active {
                    self.after_unlock_ready(&status);
                }
                self.refresh_app_state(false);
                if matches!(status.state, VaultState::Unlocked) {
                    self.maybe_clear_delivered_notifications("unlock");
                }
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

    fn account_delete_unlock_with_attempt_epoch(
        &self,
        password: &str,
        attempt_epoch: u64,
    ) -> Result<VaultStatus, CommandError> {
        #[cfg(test)]
        if self
            .panic_account_delete_unlock_worker
            .load(Ordering::SeqCst)
        {
            panic!("test-only account_delete_unlock worker panic");
        }
        // Same lock_ops ordering as the ordinary unlock so a concurrent
        // lock_with_reason and this attempt cannot overwrite each other's
        // secure flag or state. The kernel method rejects duress/wrong
        // passwords without wiping, locking or touching deletion markers, so
        // this path never enters the duress-wipe shell cleanup branch.
        let (was_unlocked, outcome, locked_secure) = {
            let _ops = lock(&self.lock_ops);
            // Re-read the deletion marker under the same lock that commits the
            // unlock: a marker removed or tampered after the command guard must
            // still fail closed without touching the vault.
            match self.read_account_delete_marker() {
                AccountDeleteMarkerState::Suspicious => {
                    self.erase_failed.store(true, Ordering::SeqCst);
                    return Err(error::internal());
                }
                AccountDeleteMarkerState::Missing => {
                    return Err(CommandError::new(ErrorCode::Forbidden));
                }
                AccountDeleteMarkerState::Valid(_) => {}
            }
            let was_unlocked = self.is_unlocked();
            let outcome = self
                .session()
                .and_then(|session| session.unlock_for_delete(password));
            let gate_active = self.session_invalidation_active();
            let (mut locked_secure, onboarding_secure) = match &outcome {
                Ok(status) => {
                    self.soft_locked.store(false, Ordering::SeqCst);
                    secure_reasons(status.state)
                }
                Err(_) => {
                    let (locked, onboarding, _wiped) = self.vault_secure_fail_closed();
                    (locked, onboarding)
                }
            };
            if matches!(&outcome, Ok(status) if matches!(status.state, VaultState::Unlocked)) {
                if gate_active {
                    locked_secure = true;
                    if self.invalidation.recovery_epoch.load(Ordering::SeqCst) == attempt_epoch
                    {
                        self.invalidation
                            .fresh_unlock_verified_epoch
                            .store(attempt_epoch, Ordering::SeqCst);
                    }
                }
                self.update_current_account_tag();
            }
            self.set_onboarding_secure(onboarding_secure);
            self.set_locked_secure(locked_secure);
            (was_unlocked, outcome, locked_secure)
        };
        match outcome {
            Ok(status) => {
                if matches!(status.state, VaultState::Unlocked) {
                    // Clear the desired pause flag and cached service state,
                    // but deliberately no after_unlock_ready, scanner unlock,
                    // network enable, messaging build/WS start or notification
                    // clear here.
                    self.clear_messaging_background_paused_for_unlock();
                }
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
            // Every lock advances the recovery epoch and invalidates any old
            // fresh-unlock proof; an active invalidation marker is preserved.
            self.invalidation.bump_epoch();
            let gate_active = self.session_invalidation_active();
            let (status, was_unlocked) = self.session()?.lock_with_transition()?;
            self.lock_generation.fetch_add(1, Ordering::SeqCst);
            self.soft_locked.store(false, Ordering::SeqCst);
            self.set_locked_secure(
                matches!(status.state, VaultState::Locked) || gate_active,
            );
            (status, was_unlocked)
        };
        if was_unlocked {
            self.emit_app_locked(reason);
            crate::scanner::log_event(&format!("vault.lock source={}", lock_source(reason)));
        }
        self.reset_notifications_ready();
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
                self.reset_notifications_ready();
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
        let was_active = state.last_emitted_active == Some(true);
        state.last_emitted_active = Some(want_active);
        if want_active {
            self.events.emit_app_active();
        } else {
            self.events.emit_app_background();
        }
        drop(state);
        if want_active && !was_active {
            self.wake_messaging_ws();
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
        let (should_refresh, authorized_foreground) = {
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
            let authorized_foreground = state.decisions_in_flight == 0
                && state.native_observed
                && state.native_foreground
                && state.foreground_authorized == Some(state.generation);
            // The native channel always reconciles its own foreground state;
            // the Tauri channel only speaks when it just promoted a pending
            // native authorization, never on its own authority.
            (native_channel || promoted, authorized_foreground)
        };
        if authorized_foreground {
            self.clear_messaging_background_paused_for_authorized_foreground();
        }
        if should_refresh {
            self.refresh_app_state(false);
        }
        self.maybe_clear_delivered_notifications("resume");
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
        if self.session_invalidation_active() {
            return;
        }
        self.platform.clear_late_push_enable_on_denial();
        if self.session_invalidation_active() || !self.vault_unlocked() {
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
        if self.session_invalidation_active() {
            return;
        }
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
        let changed = {
            let mut state = lock(&self.app_lifecycle);
            state.native_observed = true;
            state.native_foreground = false;
            state.foreground_authorized = None;
            state.pending_native_authorization = None;
            state.generation = state.generation.wrapping_add(1);
            state.last_emitted_active = Some(false);
            let changed = self.store_messaging_background_paused_locked(true);
            self.events.emit_app_background();
            changed
        };
        self.publish_messaging_background_pause_request(true, changed);
        self.reset_notifications_ready();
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
        if self.invalidation_cleanup_needed() {
            let core = Arc::clone(self);
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = core.retry_invalidation_cleanup_once();
                core.schedule_invalidation_cleanup_retry();
            });
        }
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
            self.clear_messaging_background_paused_for_authorized_foreground();
            self.release_secure_if_idle();
            self.refresh_app_state(false);
            self.spawn_push_foreground_reconcile();
            let clear_inner = Arc::clone(self);
            tauri::async_runtime::spawn_blocking(move || {
                clear_inner.maybe_clear_delivered_notifications("resume");
            });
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

    /// Export-reason entry: sets the bit and confirms the live window flag
    /// before returning Ok. A platform failure rolls the bit back and leaves
    /// the caller with an error instead of a false sense of protection.
    fn engage_export_preview(&self) -> Result<(), CommandError> {
        let _ops = lock(&self.secure_ops);
        let was_set =
            self.preview_reasons.fetch_or(PREVIEW_EXPORT, Ordering::SeqCst) & PREVIEW_EXPORT != 0;
        if self.apply_platform_secure(true).is_err() {
            log_warn("export preview: FLAG_SECURE could not be enabled; rolling back");
            self.secure.store(false, Ordering::SeqCst);
            self.preview_reasons.fetch_and(!PREVIEW_EXPORT, Ordering::SeqCst);
            self.preview_generation.fetch_add(1, Ordering::SeqCst);
            let _ = self.sync_secure_locked();
            return Err(error::internal());
        }
        self.secure.store(true, Ordering::SeqCst);
        if !was_set {
            self.preview_generation.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }

    /// Idempotent export-reason exit; other reasons keep the flag on.
    fn release_export_preview(&self) {
        let _ops = lock(&self.secure_ops);
        self.release_preview_secure_locked(PREVIEW_EXPORT);
    }

    /// Pre-derivation export gate: the export reason must be live and
    /// FLAG_SECURE confirmed on the live window. Returns the preview/lock
    /// generations captured without holding `secure_ops` during PBKDF2.
    fn export_preview_start(&self) -> Result<(u64, u64), CommandError> {
        let _ops = lock(&self.secure_ops);
        let active = self.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT != 0;
        if !active || !self.secure.load(Ordering::SeqCst) {
            return Err(CommandError::new(ErrorCode::Forbidden));
        }
        if self.apply_platform_secure(true).is_err() {
            self.secure.store(false, Ordering::SeqCst);
            log_warn("export: FLAG_SECURE confirmation failed; export refused");
            return Err(CommandError::new(ErrorCode::Forbidden));
        }
        Ok((
            self.preview_generation.load(Ordering::SeqCst),
            self.lock_generation.load(Ordering::SeqCst),
        ))
    }

    /// Post-derivation export gate: rechecks the export reason, preview
    /// generation and live FLAG_SECURE under the same lock before plaintext
    /// leaves the shell. On any mismatch the derived value is zeroized.
    fn finish_export_preview<T>(
        &self,
        guard: (u64, u64),
        result: Result<T, CommandError>,
        wipe: impl FnOnce(T),
    ) -> Result<T, CommandError> {
        let (generation, lock_generation) = guard;
        let _ops = lock(&self.secure_ops);
        let active = self.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT != 0;
        let same_generation = self.preview_generation.load(Ordering::SeqCst) == generation;
        let secure_on = self.secure.load(Ordering::SeqCst);
        let platform_ok = if active && same_generation && secure_on {
            match self.apply_platform_secure(true) {
                Ok(()) => true,
                Err(_) => {
                    self.secure.store(false, Ordering::SeqCst);
                    false
                }
            }
        } else {
            false
        };
        if !active || !same_generation || !secure_on || !platform_ok {
            if let Ok(response) = result {
                wipe(response);
            }
            let locked = self.lock_generation.load(Ordering::SeqCst) != lock_generation;
            return Err(CommandError::new(if locked {
                ErrorCode::VaultLocked
            } else {
                ErrorCode::Forbidden
            }));
        }
        result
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
        let previous = self.preview_reasons.fetch_and(!reason, Ordering::SeqCst);
        if reason == PREVIEW_EXPORT && previous & PREVIEW_EXPORT != 0 {
            self.preview_generation.fetch_add(1, Ordering::SeqCst);
        }
        self.sync_secure_locked();
    }

    /// Drops every preview reason (lock and erase paths). The caller holds
    /// `secure_ops`.
    fn clear_all_previews_locked(&self) {
        let previous = self.preview_reasons.swap(0, Ordering::SeqCst);
        if previous & PREVIEW_EXPORT != 0 {
            self.preview_generation.fetch_add(1, Ordering::SeqCst);
        }
        self.sync_secure_locked();
    }

    fn set_locked_secure(&self, locked: bool) {
        let _ops = lock(&self.secure_ops);
        self.locked_secure.store(locked, Ordering::SeqCst);
        self.sync_secure_locked();
    }

    fn set_onboarding_secure(&self, onboarding: bool) -> bool {
        let _ops = lock(&self.secure_ops);
        self.onboarding_secure.store(onboarding, Ordering::SeqCst);
        self.sync_secure_locked()
    }

    fn apply_platform_secure(&self, secure: bool) -> Result<(), PlatformError> {
        #[cfg(test)]
        {
            lock(&self.secure_calls).push(secure);
            if secure && self.fail_secure_set.load(Ordering::SeqCst) {
                return Err(PlatformError::new(PlatformErrorCode::Internal));
            }
            if !secure && self.fail_secure_clear.load(Ordering::SeqCst) {
                return Err(PlatformError::new(PlatformErrorCode::Internal));
            }
        }
        self.platform.apply_secure_checked(secure)
    }

    /// FLAG_SECURE is on while any reason holds; only this core ever clears
    /// the flag it set. Reading every reason and applying the decision happen
    /// in one `secure_ops` critical section, so two reasons changing
    /// concurrently cannot lose a release or a hold. The cached `secure` bit
    /// changes only after the platform confirms the window flag operation.
    fn sync_secure_locked(&self) -> bool {
        let want = self.preview_reasons.load(Ordering::SeqCst) != 0
            || self.locked_secure.load(Ordering::SeqCst)
            || self.onboarding_secure.load(Ordering::SeqCst);
        if want {
            if self.secure.load(Ordering::SeqCst) {
                return true;
            }
            match self.apply_platform_secure(true) {
                Ok(()) => {
                    self.secure.store(true, Ordering::SeqCst);
                    true
                }
                Err(_) => {
                    log_warn("secure screen: FLAG_SECURE could not be enabled");
                    false
                }
            }
        } else if self.secure.load(Ordering::SeqCst) {
            match self.apply_platform_secure(false) {
                Ok(()) => {
                    self.secure.store(false, Ordering::SeqCst);
                    true
                }
                Err(_) => {
                    log_warn("secure screen: FLAG_SECURE could not be cleared");
                    false
                }
            }
        } else {
            true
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
                inner.set_messaging_background_paused(true);
                inner.on_backgrounded(monotonic_ms);
            }
            LifecycleEvent::Foregrounded { monotonic_ms } => {
                // Preserve the Tauri lock-decision channel only; atomically
                // claims elapsed and registers the in-flight decision with
                // native resume. It never authorizes AppState on its own.
                let _ = inner.claim_tauri_resume(monotonic_ms);
                if inner.invalidation_cleanup_needed() {
                    let core = Arc::clone(&inner);
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        let _ = core.retry_invalidation_cleanup_once();
                        core.schedule_invalidation_cleanup_retry();
                    });
                }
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

fn wipe_export_mnemonic(mut response: VaultExportMnemonicResponse) {
    response.zeroize();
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
    use keel_session::messaging::transport::{HttpMethod, HttpResponse, HttpTransport, MockHttp};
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
            Arc::new(InvalidationShared::default()),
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
            Arc::new(InvalidationShared::default()),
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
        let dir = temp_dir("logout-cleanup");
        let shell = dir.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR);
        let received = shell.join(MEDIA_RECEIVED_DIR);
        let drafts = shell.join(MEDIA_DRAFTS_DIR);
        let staging = dir.join(FILES_DIR).join(CAMERA_STAGING_DIR);
        let clipboard = dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR);
        write_file(&received.join("received.jpg"), b"r");
        write_file(&drafts.join("draft.jpg"), b"d");
        write_file(&staging.join("staging.jpg"), b"s");
        write_file(&clipboard.join("keel-clip.jpg"), b"c");
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let context = cleanup_context_for(Some(&dir)).expect("cleanup context");

        cleanup_after_logout(&gate, Some(&context));

        assert!(!received.join("received.jpg").exists(), "received copies go");
        assert!(
            !clipboard.join("keel-clip.jpg").exists(),
            "clipboard staging is a plaintext export and goes with received copies"
        );
        assert!(drafts.join("draft.jpg").exists(), "drafts must survive logout");
        assert!(
            staging.join("staging.jpg").exists(),
            "camera staging must survive logout"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_clears_drafts_and_received_media() {
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let gate = Arc::new(StorageGate::new(temp_dir("lock-cleanup")));
        let _ = take_current_thread();

        cleanup_on_lock(&gate, false, None);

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
        cleanup_on_lock(&gate, false, None);
        cleanup_after_logout(&gate, None);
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
        state.inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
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

    #[test]
    fn clipboard_clear_is_cas_only_whitelist_while_invalidation_active() {
        let dir = temp_dir("clipboard-invalidation-whitelist");
        let _address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.invalidation_active());

        state
            .platform()
            .set_clipboard_text_for_test(Some("KL1 export secret"));
        let mark = state.clipboard_mark().expect("mark");
        assert_eq!(mark.len(), 64, "full lowercase SHA-256 marker");

        // Empty and mismatched marks never authorize a clear.
        assert!(!crate::commands::clipboard_clear_if_unchanged_impl(&state, "")
            .expect("empty mark"));
        assert!(!crate::commands::clipboard_clear_if_unchanged_impl(&state, "deadbeef")
            .expect("mismatch"));
        assert_eq!(
            state.platform().clipboard_text_for_test().as_deref(),
            Some("KL1 export secret")
        );

        // Matching mark clears; the command stays allowed under 4409.
        assert!(crate::commands::clipboard_clear_if_unchanged_impl(&state, &mark)
            .expect("matching mark"));
        assert_eq!(state.platform().clipboard_text_for_test(), None);

        // Other protected commands remain behind the invalidation gate.
        assert_eq!(
            crate::commands::clipboard_mark_impl(&state)
                .expect_err("clipboard_mark stays protected")
                .code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            state
                .guard_not_invalidated()
                .expect_err("protected command gate")
                .code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            state
                .guard_unlocked(Ok::<(), CommandError>(()))
                .expect_err("unlocked command gate")
                .code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            state
                .guard_invalidation_onboarding()
                .expect_err("onboarding command gate")
                .code,
            ErrorCode::VaultLocked
        );

        // The vault and the 4409 marker are untouched by the clipboard CAS.
        assert!(dir.join(KEYSTORE_FILE).exists());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(state.invalidation_active());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clipboard_clear_if_unchanged_normal_state_keeps_cas_behavior() {
        let dir = temp_dir("clipboard-normal-cas");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(!state.invalidation_active());
        state
            .platform()
            .set_clipboard_text_for_test(Some("KL1 normal clipboard"));
        let mark = state.clipboard_mark().expect("mark");

        assert!(!crate::commands::clipboard_clear_if_unchanged_impl(&state, "")
            .expect("empty mark"));
        assert!(!crate::commands::clipboard_clear_if_unchanged_impl(&state, "deadbeef")
            .expect("mismatch"));
        assert_eq!(
            state.platform().clipboard_text_for_test().as_deref(),
            Some("KL1 normal clipboard")
        );
        assert!(crate::commands::clipboard_clear_if_unchanged_impl(&state, &mark)
            .expect("matching mark"));
        assert_eq!(state.platform().clipboard_text_for_test(), None);
        assert_eq!(
            crate::commands::clipboard_mark_impl(&state).expect("mark command"),
            ""
        );
        let _ = std::fs::remove_dir_all(&dir);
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
        push_wake_mids: Mutex<Vec<Option<String>>>,
        push_wake_hook: Mutex<Option<Arc<dyn Fn(Option<&str>) + Send + Sync>>>,
        order: Mutex<Vec<&'static str>>,
    }

    impl RecordingSink {
        fn order(&self) -> Vec<&'static str> {
            lock(&self.order).clone()
        }

        fn push_wake_mids(&self) -> Vec<Option<String>> {
            lock(&self.push_wake_mids).clone()
        }

        fn set_push_wake_hook(&self, hook: Option<Arc<dyn Fn(Option<&str>) + Send + Sync>>) {
            *lock(&self.push_wake_hook) = hook;
        }

        fn clear(&self) {
            lock(&self.app_locked).clear();
            self.soft_locked.store(0, Ordering::SeqCst);
            self.app_active.store(0, Ordering::SeqCst);
            self.app_background.store(0, Ordering::SeqCst);
            self.push_wake.store(0, Ordering::SeqCst);
            lock(&self.push_wake_mids).clear();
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

        fn emit_push_wake(&self, message_id: Option<&str>) {
            let hook = lock(&self.push_wake_hook).clone();
            if let Some(hook) = hook {
                hook(message_id);
            }
            self.push_wake.fetch_add(1, Ordering::SeqCst);
            lock(&self.push_wake_mids).push(message_id.map(str::to_owned));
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
            Arc::new(InvalidationShared::default()),
        );
        inner.data_dir = Ok(data_dir);
        inner
            .test_webview_clear_without_app
            .store(true, Ordering::SeqCst);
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
        let mut inner = CoreInner::new(
            platform.clone(),
            clock,
            events,
            gate,
            Arc::new(InvalidationShared::default()),
        );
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

        state.inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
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
    fn native_push_wake_buffers_latest_mid_until_first_init_and_emits_once() {
        let dir = temp_dir("push-wake-native");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let state = CoreState { inner };
        let first = "QkJCQkJCQkJCQkJCQkJCQg";
        let second = "AAAAAAAAAAAAAAAAAAAAAA";

        // Cold-start clicks collapse to one pending wake carrying the latest
        // valid mid; a later no-mid wake does not erase it.
        state.on_native_push_wake(Some(first.to_string()));
        state.on_native_push_wake(None);
        state.on_native_push_wake(Some(second.to_string()));
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 0);
        assert!(events.order().iter().all(|event| *event != "push-wake"));

        state.inner.init("en-US", "0.1.0").expect("init");
        assert_eq!(
            events.push_wake.load(Ordering::SeqCst),
            1,
            "pending wake flushes once after listeners are ready"
        );
        assert_eq!(
            events.push_wake_mids(),
            vec![Some(second.to_string())],
            "pending wake carries the latest valid message id"
        );
        assert_eq!(
            events
                .order()
                .iter()
                .filter(|event| **event == "push-wake")
                .count(),
            1
        );

        // Live clicks after init emit once each, never replaying the pending
        // one again; absent or malformed ids degrade to refresh-only.
        state.on_native_push_wake(None);
        state.on_native_push_wake(Some(first.to_string()));
        state.on_native_push_wake(Some("not-a-valid-mid".to_string()));
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 4);
        assert_eq!(
            events.push_wake_mids(),
            vec![
                Some(second.to_string()),
                None,
                Some(first.to_string()),
                None,
            ]
        );
        assert_eq!(normalize_push_mid(""), None);
        assert_eq!(normalize_push_mid(first), Some(first.to_string()));
        assert_eq!(normalize_push_mid("short"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_wake_serializes_init_flush_before_live_click() {
        let dir = temp_dir("push-wake-serial");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        let old_mid = "A".repeat(22);
        let new_mid = "B".repeat(22);
        inner.on_push_wake(Some(old_mid.clone()));
        assert!(inner.pending_push_wake.load(Ordering::SeqCst));

        let gate = Arc::new((Mutex::new(0u8), Condvar::new()));
        let hook_gate = Arc::clone(&gate);
        let hook_mid = old_mid.clone();
        let hook: Arc<dyn Fn(Option<&str>) + Send + Sync> = Arc::new(move |mid: Option<&str>| {
            if mid != Some(hook_mid.as_str()) {
                return;
            }
            let (state, wake) = &*hook_gate;
            let mut phase = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *phase = 1;
            wake.notify_all();
            while *phase < 2 {
                phase = wake
                    .wait(phase)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        });
        events.set_push_wake_hook(Some(hook));

        let init_inner = Arc::clone(&inner);
        let init_thread = std::thread::spawn(move || {
            init_inner.mark_ui_ready_and_flush_push_wake();
        });
        {
            let (state, wake) = &*gate;
            let mut phase = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while *phase < 1 {
                phase = wake
                    .wait(phase)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        }

        let live_inner = Arc::clone(&inner);
        let live_mid = new_mid.clone();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let live_thread = std::thread::spawn(move || {
            let _ = started_tx.send(());
            live_inner.on_push_wake(Some(live_mid));
        });
        started_rx.recv().expect("live click started");
        std::thread::sleep(std::time::Duration::from_millis(20));
        {
            let (state, wake) = &*gate;
            let mut phase = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *phase = 2;
            wake.notify_all();
        }
        init_thread.join().expect("init thread");
        live_thread.join().expect("live thread");

        assert_eq!(
            events.push_wake_mids(),
            vec![Some(old_mid), Some(new_mid)],
            "buffered wake must emit before a live click arriving during init flush"
        );
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn message_reveal_command_forwards_to_kernel_and_enforces_vault_lock() {
        let (dir, inner, _clock, _events) = imported_core("message-reveal-missing");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let error = tauri::async_runtime::block_on(state.message_reveal(
            MessageRevealRequest {
                address: test_peer_address(0x2A),
                message_id: "QkJCQkJCQkJCQkJCQkJCQg".to_owned(),
            },
        ))
        .expect_err("no relation returns kernel NOT_FOUND");
        assert_eq!(error.code, ErrorCode::NotFound);
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("message-reveal-locked");
        let _address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let error = tauri::async_runtime::block_on(state.message_reveal(
            MessageRevealRequest {
                address: test_peer_address(0x2A),
                message_id: "QkJCQkJCQkJCQkJCQkJCQg".to_owned(),
            },
        ))
        .expect_err("locked vault rejects message_reveal");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn message_peer_get_command_rejects_locked_vault() {
        let dir = temp_dir("message-peer-get-locked");
        let _address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let err = tauri::async_runtime::block_on(crate::commands::message_peer_get_impl(
            &state,
            MessagePeerGetRequest {
                message_id: "A".repeat(22),
            },
        ))
        .expect_err("locked vault rejects message_peer_get");
        assert_eq!(err.code, ErrorCode::VaultLocked);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn message_peer_get_command_rejects_invalidated_session_before_service() {
        let (dir, state, inner, _http, _tokens, _ws, _address) =
            invalidation_login_fixture("message-peer-get-invalidated", None, 4409);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("proof unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        let err = tauri::async_runtime::block_on(crate::commands::message_peer_get_impl(
            &state,
            MessagePeerGetRequest {
                message_id: "A".repeat(22),
            },
        ))
        .expect_err("invalidated session rejects message_peer_get");
        assert_eq!(err.code, ErrorCode::VaultLocked);
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn message_peer_get_command_returns_empty_for_missing_message() {
        let (dir, inner, _clock, _events) = imported_core("message-peer-get-missing");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(crate::commands::message_peer_get_impl(
            &state,
            MessagePeerGetRequest {
                message_id: "A".repeat(22),
            },
        ))
        .expect("unlocked message_peer_get");
        assert!(response.address.is_none());
        assert!(response.relation.is_none());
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

    fn test_peer_address(entropy: u8) -> String {
        let mnemonic = Mnemonic::from_entropy(&[entropy; 16]).expect("peer mnemonic");
        let key = keel_core::keys::comm_key(&mnemonic).expect("peer comm key");
        keel_core::address::of_key(&key).expect("peer address")
    }

    #[test]
    fn conversation_preference_commands_forward_to_messaging() {
        let (dir, inner, _clock, _events) = imported_core("conversation-prefs-forward");
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let peer = test_peer_address(0x2A);
        let state = CoreState {
            inner: Arc::clone(&inner),
        };

        let pinned = tauri::async_runtime::block_on(
            state.conversation_pin_set(peer.clone(), true),
        )
        .expect("pin");
        assert_eq!(pinned.address, peer);
        assert!(pinned.pinned && !pinned.folded && !pinned.marked_unread);

        let marked = tauri::async_runtime::block_on(
            state.conversation_marked_unread_set(peer.clone(), true),
        )
        .expect("marked unread");
        assert_eq!(marked.address, peer);
        assert!(marked.pinned && !marked.folded && marked.marked_unread);

        let folded = tauri::async_runtime::block_on(
            state.conversation_fold_set(peer.clone(), true),
        )
        .expect("fold");
        assert_eq!(folded.address, peer);
        assert!(!folded.pinned && folded.folded && folded.marked_unread);

        let deleted = tauri::async_runtime::block_on(
            state.conversation_local_delete(peer.clone()),
        )
        .expect("local delete");
        assert_eq!(deleted.address, peer);

        let invalid = tauri::async_runtime::block_on(
            state.conversation_pin_set("not-an-address".to_owned(), true),
        )
        .expect_err("invalid address rejected");
        assert_eq!(invalid.code, ErrorCode::InvalidInput);

        clear_messaging_slot(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn conversation_local_delete_cleans_received_media_for_peer_only() {
        let (dir, inner, _clock, _events) = imported_core("conversation-delete-media");
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let peer = test_peer_address(0x2A);
        let other = test_peer_address(0x2B);
        let plain = test_peer_address(0x2C);
        let link_peer = test_peer_address(0x2F);
        let db_path = inner.messaging_db_path().expect("db path");
        let db = MessageDb::open(&db_path).expect("seed db");
        let (_, received) = nl2_seed_message(
            &db,
            &dir,
            &peer,
            "m-delete-a",
            Some("media-delete-a"),
            1,
            None,
        )
        .expect("seed peer media");
        let (_, other_received) = nl2_seed_message(
            &db,
            &dir,
            &other,
            "m-delete-b",
            Some("media-delete-b"),
            2,
            None,
        )
        .expect("seed other media");
        assert!(
            nl2_seed_message(&db, &dir, &plain, "m-delete-plain", None, 3, None).is_none()
        );
        let (_, link_received) = nl2_seed_message(
            &db,
            &dir,
            &link_peer,
            "m-delete-link",
            Some("media-delete-link"),
            4,
            None,
        )
        .expect("seed link peer media");
        drop(db);
        assert!(received.exists());
        assert!(other_received.exists());
        assert!(link_received.exists());
        #[cfg(unix)]
        let (link_target, link_entry) = {
            let target = write_file(&dir.join("outside-received-target.png"), b"keep");
            let entry = dir
                .join(MEDIA_ROOT_DIR)
                .join(MEDIA_SHELL_DIR)
                .join(MEDIA_RECEIVED_DIR)
                .join("received-media-delete-link.png");
            std::os::unix::fs::symlink(&target, &entry).expect("symlink");
            (target, entry)
        };

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let deleted = tauri::async_runtime::block_on(
            state.conversation_local_delete(peer.clone()),
        )
        .expect("local delete");
        assert_eq!(deleted.address, peer);
        assert!(
            nl2_wait_until(Duration::from_secs(2), || !received.exists()),
            "peer received copy must be removed"
        );
        assert!(other_received.exists(), "other peer received copy preserved");

        let service = inner.messaging().expect("service");
        assert!(!nl2_message_alive(service.db(), "m-delete-a"));
        assert!(nl2_message_alive(service.db(), "m-delete-b"));

        let plain_deleted = tauri::async_runtime::block_on(
            state.conversation_local_delete(plain.clone()),
        )
        .expect("delete without media ids");
        assert_eq!(plain_deleted.address, plain);
        assert!(!nl2_message_alive(service.db(), "m-delete-plain"));

        let link_deleted = tauri::async_runtime::block_on(
            state.conversation_local_delete(link_peer.clone()),
        )
        .expect("delete link peer");
        assert_eq!(link_deleted.address, link_peer);
        assert!(
            nl2_wait_until(Duration::from_secs(2), || !link_received.exists()),
            "regular received copy removed"
        );
        #[cfg(unix)]
        {
            assert!(link_target.exists(), "symlink target untouched");
            assert!(
                link_entry.symlink_metadata().is_ok(),
                "symlink entry neither followed nor removed"
            );
        }
        assert!(!nl2_message_alive(service.db(), "m-delete-link"));

        clear_messaging_slot(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn conversation_local_delete_cleanup_failures_do_not_fail_committed_delete() {
        let (dir, inner, _clock, _events) = imported_core("conversation-delete-media-failures");
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let peer_fail = test_peer_address(0x2D);
        let peer_epoch = test_peer_address(0x2E);
        let db_path = inner.messaging_db_path().expect("db path");
        let db = MessageDb::open(&db_path).expect("seed db");
        let (_, fail_received) = nl2_seed_message(
            &db,
            &dir,
            &peer_fail,
            "m-delete-fail",
            Some("media-delete-fail"),
            1,
            None,
        )
        .expect("seed fail peer");
        let (_, epoch_received) = nl2_seed_message(
            &db,
            &dir,
            &peer_epoch,
            "m-delete-epoch",
            Some("media-delete-epoch"),
            2,
            None,
        )
        .expect("seed epoch peer");
        drop(db);
        let received_dir = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_RECEIVED_DIR);
        let state = CoreState {
            inner: Arc::clone(&inner),
        };

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let original = std::fs::metadata(&received_dir)
                .expect("received metadata")
                .permissions();
            std::fs::set_permissions(&received_dir, std::fs::Permissions::from_mode(0o500))
                .expect("read-only received");
            let enforced = std::fs::write(received_dir.join("probe.tmp"), b"x").is_err();
            if enforced {
                let deleted = tauri::async_runtime::block_on(
                    state.conversation_local_delete(peer_fail.clone()),
                )
                .expect("delete despite cleanup failure");
                assert_eq!(deleted.address, peer_fail);
                let flush = temp_dir("conversation-delete-flush");
                let sentinel = flush.join("received-sentinel.jpg");
                std::fs::write(&sentinel, b"x").expect("sentinel");
                let epoch = crate::media::capture_storage_epoch(&inner.gate).expect("epoch");
                crate::media::received::enqueue_received_cleanup(
                    flush.clone(),
                    Arc::clone(&inner.gate),
                    epoch,
                    vec!["sentinel".to_owned()],
                );
                assert!(nl2_wait_until(Duration::from_secs(2), || !sentinel.exists()));
                let service = inner.messaging().expect("service");
                assert!(!nl2_message_alive(service.db(), "m-delete-fail"));
                assert!(fail_received.exists(), "failed cleanup leaves the received copy");
                let _ = std::fs::remove_dir_all(&flush);
            } else {
                let _ = tauri::async_runtime::block_on(
                    state.conversation_local_delete(peer_fail.clone()),
                )
                .expect("delete");
            }
            std::fs::set_permissions(&received_dir, original).expect("restore permissions");
        }
        #[cfg(not(unix))]
        {
            let _ = tauri::async_runtime::block_on(
                state.conversation_local_delete(peer_fail.clone()),
            )
            .expect("delete");
        }

        let media_lock = crate::media::received::received_lock("media-delete-epoch");
        let guard = media_lock.lock().expect("media lock");
        let deleted = tauri::async_runtime::block_on(
            state.conversation_local_delete(peer_epoch.clone()),
        )
        .expect("delete despite cleanup epoch move");
        assert_eq!(deleted.address, peer_epoch);
        {
            let lease = inner.gate.maintenance_lease().expect("lease");
            lease.bump_epoch();
        }
        drop(guard);
        let flush = temp_dir("conversation-delete-epoch-flush");
        let sentinel = flush.join("received-sentinel.jpg");
        std::fs::write(&sentinel, b"x").expect("sentinel");
        let epoch = crate::media::capture_storage_epoch(&inner.gate).expect("epoch");
        crate::media::received::enqueue_received_cleanup(
            flush.clone(),
            Arc::clone(&inner.gate),
            epoch,
            vec!["sentinel".to_owned()],
        );
        assert!(nl2_wait_until(Duration::from_secs(2), || !sentinel.exists()));
        let service = inner.messaging().expect("service");
        assert!(!nl2_message_alive(service.db(), "m-delete-epoch"));
        assert!(epoch_received.exists(), "moved epoch leaves the received copy");
        let _ = std::fs::remove_dir_all(&flush);

        clear_messaging_slot(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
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
                auto_decrypt_messages: None,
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
        // A directory at the settings path makes the read fail. The store does
        // not block startup: the unreadable file enters the fail-closed
        // auto-decrypt state (effective false, IPC settings_get INTERNAL) while
        // keeping the default 60-minute hard-lock tier, so the shell must open
        // it normally and keep locking. A real open error only comes from an
        // unusable data directory — and init itself fails at `self.session()`
        // before a settings open would ever be reached.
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
    fn settings_get_reports_internal_for_corrupt_file_and_recovers() {
        let dir = temp_dir("settings-corrupt-ipc");
        let path = dir.join(SETTINGS_FILE);
        let corrupt = br#"{"autoDecryptMessages":true,"autoLockMinutes":null}"#;
        std::fs::write(&path, corrupt).unwrap();
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let error = tauri::async_runtime::block_on(state.settings_get())
            .expect_err("corrupt settings must reach IPC as INTERNAL");
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(std::fs::read(&path).unwrap(), corrupt);
        let recovered = tauri::async_runtime::block_on(state.settings_update(
            SettingsUpdateRequest {
                patch: keel_contracts::settings::SettingsPatch {
                    auto_decrypt_messages: Some(true),
                    auto_lock_minutes: None,
                    message_expiry_secs: None,
                    cache_cleanup_interval: None,
                },
            },
        ))
        .expect("explicit autoDecryptMessages save recovers");
        assert!(recovered.auto_decrypt_messages);
        let settings = tauri::async_runtime::block_on(state.settings_get())
            .expect("recovered settings");
        assert!(settings.auto_decrypt_messages);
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
        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");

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

        inner.engage_export_preview().expect("export preview");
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
    fn export_commands_require_an_active_export_preview() {
        let (dir, inner, _clock, _events) = imported_core("export-requires-preview");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );

        assert_eq!(
            tauri::async_runtime::block_on(state.export_mnemonic(PASSWORD.to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked,
            "a rejected export must not change the vault state"
        );

        state.secret_preview_begin().expect("preview begin");
        assert_ne!(
            state.inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
            0
        );
        state.secret_preview_end();
        assert_eq!(
            state.inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
            0
        );

        assert_eq!(
            tauri::async_runtime::block_on(state.export_mnemonic(PASSWORD.to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );

        // A locked vault still refuses without the export preview.
        state
            .inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(
            tauri::async_runtime::block_on(state.export_mnemonic(PASSWORD.to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_preview_begin_failure_rolls_back_reason_and_blocks_exports() {
        let (dir, inner, _clock, _events) = imported_core("export-begin-fail");
        inner.fail_secure_set.store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.secret_preview_begin().unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            state.inner.preview_reasons.load(Ordering::SeqCst),
            0,
            "a failed platform apply rolls the export reason back"
        );
        assert!(!state.inner.secure.load(Ordering::SeqCst));
        assert_eq!(*lock(&state.inner.secure_calls), vec![true]);
        assert_eq!(
            tauri::async_runtime::block_on(state.export_mnemonic(PASSWORD.to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_results_are_zeroized_and_rejected_when_preview_is_invalidated() {
        #[derive(Clone, Copy)]
        enum Invalidation {
            PreviewEnd,
            ClearAll,
            Lock,
        }
        for (name, invalidation) in [
            ("preview-end", Invalidation::PreviewEnd),
            ("clear-all", Invalidation::ClearAll),
            ("lock", Invalidation::Lock),
        ] {
            let dir = temp_dir(&format!("export-invalidate-{name}"));
            let inner = test_core(dir.clone());
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .expect("import");
            inner.engage_export_preview().expect("export preview");
            let guard = inner.export_preview_start().expect("export guard");
            match invalidation {
                Invalidation::PreviewEnd => inner.release_export_preview(),
                Invalidation::ClearAll => inner.clear_all_previews(),
                Invalidation::Lock => {
                    inner
                        .lock_with_reason(VaultLockReason::Manual)
                        .expect("lock");
                }
            }
            let wiped = AtomicBool::new(false);
            let response = VaultExportMnemonicResponse {
                words: phrase_words(),
            };
            let error = inner
                .finish_export_preview(guard, Ok(response), |response| {
                    wipe_export_mnemonic(response);
                    wiped.store(true, Ordering::SeqCst);
                })
                .expect_err("invalidated preview must reject plaintext");
            assert_eq!(
                error.code,
                if matches!(invalidation, Invalidation::Lock) {
                    ErrorCode::VaultLocked
                } else {
                    ErrorCode::Forbidden
                },
                "{name}"
            );
            assert!(wiped.load(Ordering::SeqCst), "{name}: result zeroized");
            let _ = std::fs::remove_dir_all(&dir);
        }

        // The wipe helpers actually clear the secret strings.
        let mut mnemonic = VaultExportMnemonicResponse {
            words: phrase_words(),
        };
        zeroize::Zeroize::zeroize(&mut mnemonic);
        assert!(mnemonic.words.iter().all(|word| word.is_empty()));
    }

    #[test]
    fn export_commands_reject_when_preview_is_invalidated_mid_derivation() {
        #[derive(Clone, Copy)]
        enum Invalidation {
            PreviewEnd,
            ClearAll,
            Lock,
        }
        for (name, invalidation) in [
            ("preview-end", Invalidation::PreviewEnd),
            ("clear-all", Invalidation::ClearAll),
            ("lock", Invalidation::Lock),
        ] {
            let (dir, inner, _clock, _events) =
                imported_core(&format!("export-mid-{name}"));
            let state = CoreState {
                inner: Arc::new(inner),
            };
            state.secret_preview_begin().expect("export preview");
            *lock(&state.inner.export_test_hook) = Some(Box::new(move |inner| match invalidation {
                Invalidation::PreviewEnd => inner.release_export_preview(),
                Invalidation::ClearAll => inner.clear_all_previews(),
                Invalidation::Lock => {
                    inner
                        .lock_with_reason(VaultLockReason::Manual)
                        .expect("lock");
                }
            }));
            let error = tauri::async_runtime::block_on(
                state.export_mnemonic(PASSWORD.to_string()),
            )
            .expect_err("invalidated preview must reject mnemonic");
            assert_eq!(
                error.code,
                if matches!(invalidation, Invalidation::Lock) {
                    ErrorCode::VaultLocked
                } else {
                    ErrorCode::Forbidden
                },
                "{name}"
            );
            assert_eq!(
                state.inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
                0
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn export_preview_survives_background_and_foreground_but_hard_lock_clears_it() {
        let (dir, inner, clock, _events) = imported_core("export-background");
        inner.engage_export_preview().expect("export preview");
        assert_ne!(
            inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
            0
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        inner.on_backgrounded(clock.now_ms());
        assert_ne!(
            inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
            0,
            "background must not clear the export reason"
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        assert_eq!(*lock(&inner.secure_calls), vec![true]);

        clock.advance(30_000);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("background interval");
        inner.apply_resume(elapsed);
        assert_ne!(
            inner.preview_reasons.load(Ordering::SeqCst) & PREVIEW_EXPORT,
            0,
            "foreground without lock keeps the export reason"
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(
            !lock(&inner.secure_calls).contains(&false),
            "background/foreground must not clear FLAG_SECURE"
        );

        inner.on_backgrounded(clock.now_ms());
        clock.advance(DEFAULT_HARD_LOCK_MS + 1);
        let elapsed = inner
            .on_foregrounded(clock.now_ms())
            .expect("hard-lock interval");
        inner.apply_resume(elapsed);
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "hard lock clears previews but locked_secure keeps FLAG_SECURE"
        );
        assert!(
            !lock(&inner.secure_calls).contains(&false),
            "the locked reason must not clear the flag"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_preview_reasons_coexist_end_idempotently_and_clear_on_erase() {
        let dir = temp_dir("export-reasons-matrix");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.engage_export_preview().expect("export preview");
        let _preview = inner.begin_preview().expect("mnemonic preview");
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_MNEMONIC | PREVIEW_EXPORT
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        inner.release_export_preview();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_MNEMONIC
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        inner.release_export_preview();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_MNEMONIC,
            "explicit end is idempotent"
        );
        assert!(inner.secure.load(Ordering::SeqCst));

        // release_secure_if_idle only owns the mnemonic reason.
        inner.clear_preview();
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(!inner.secure.load(Ordering::SeqCst));
        inner.engage_export_preview().expect("export preview");
        inner.preview_active.store(false, Ordering::SeqCst);
        inner.release_secure_if_idle();
        assert_eq!(
            inner.preview_reasons.load(Ordering::SeqCst),
            PREVIEW_EXPORT,
            "release_secure_if_idle must not release the export reason"
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);

        // Account erase clears every preview reason.
        let (dir, inner, _clock, _events) = imported_core("export-reasons-erase");
        inner.engage_export_preview().expect("export preview");
        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(!inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);

        // A failed platform clear keeps the flag fail-closed and an
        // idempotent end retries the clear once the platform recovers.
        let (dir, inner, _clock, _events) = imported_core("export-clear-failure");
        inner.engage_export_preview().expect("export preview");
        inner.fail_secure_clear.store(true, Ordering::SeqCst);
        inner.release_export_preview();
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(
            inner.secure.load(Ordering::SeqCst),
            "an unconfirmed clear keeps the flag state fail-closed"
        );
        inner.fail_secure_clear.store(false, Ordering::SeqCst);
        inner.release_export_preview();
        assert!(!inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_clears_an_export_reason() {
        let (dir, inner, _clock, _events) = imported_core("lock-clears-export");

        inner.engage_export_preview().expect("export preview");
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

        inner.engage_export_preview().expect("export preview");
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
            invalidation_marker_path: None,
            invalidation: None,
            cleanup_context: None,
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
                auto_decrypt_messages: None,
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
        let clipboard = dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR);
        let legacy = dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR);
        for (path, name) in [
            (&kernel, "view.bin"),
            (&received, "received.jpg"),
            (&drafts, "draft.jpg"),
            (&camera, "capture.jpg"),
            (&clipboard, "keel-clip.jpg"),
            (&legacy, "old.jpg"),
        ] {
            std::fs::create_dir_all(path).unwrap();
            std::fs::write(path.join(name), b"x").unwrap();
        }

        // The async pass owns the kernel view cache, the received copies and
        // the clipboard staging copy.
        inner.startup_maintenance();

        assert!(
            !kernel.join("view.bin").exists(),
            "kernel view cache cleared"
        );
        assert!(!received.join("received.jpg").exists(), "received cleared");
        assert!(
            !clipboard.join("keel-clip.jpg").exists(),
            "clipboard staging clears with the received copies"
        );
        assert!(
            camera.join("capture.jpg").exists(),
            "orphan temp belongs to the synchronous fenced sweep"
        );
        assert!(legacy.join("old.jpg").exists());

        // The synchronous, fenced startup sweep removes the orphan trees; the
        // host media port only records the draft pass, so drafts stay.
        inner.cleanup_drafts_on_startup();

        assert!(!camera.join("capture.jpg").exists(), "camera staging swept");
        assert!(
            !clipboard.join("keel-clip.jpg").exists(),
            "clipboard staging swept"
        );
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
            inner.messaging_events.service_sink(inner.service_generation.load(Ordering::SeqCst)),
        )
        .expect("messaging service");
        Arc::new(service)
    }

    #[test]
    fn clear_all_previews_preserves_locked_and_onboarding_secure_reasons() {
        let dir = temp_dir("clear-previews-secure-reasons");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.set_locked_secure(true);
        inner.set_onboarding_secure(true);
        inner
            .preview_reasons
            .store(PREVIEW_MNEMONIC | PREVIEW_EXPORT, Ordering::SeqCst);
        assert!(inner.secure.load(Ordering::SeqCst));
        inner.clear_all_previews();
        assert_eq!(inner.preview_reasons.load(Ordering::SeqCst), 0);
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(!lock(&inner.secure_calls).contains(&false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_clear_script_clears_local_storage_indexed_db_and_cache() {
        for needle in [
            "localStorage.clear()",
            "sessionStorage.clear()",
            "indexedDB.databases()",
            "indexedDB.deleteDatabase(",
            "caches.keys()",
            "caches.delete(",
            "__keelWebviewErase",
            "failed ? 2 : 1",
        ] {
            assert!(
                WEBVIEW_CLEAR_SCRIPT.contains(needle),
                "webview clear script missing {needle}"
            );
        }
    }

    #[test]
    fn erase_webview_clear_failure_latches_and_keeps_onboarding_secure() {
        let (dir, inner, _clock, _events) = imported_core("erase-webview-fail");
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("WebView clear failure must fail closed");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(
            inner.gate.erase_latched(),
            "a WebView clear failure keeps the storage erase latch set"
        );
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 1);
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(
            inner.webview_clear_pending(),
            "a failed WebView clear must persist restartable evidence"
        );
        assert!(
            inner.webview_clear_only_hold.load(Ordering::SeqCst),
            "the WebView-only hold arms the WebView-ready retry"
        );
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        // A same-process retry is refused by the retained storage latch
        // (`maintenance_lease` fails closed); a restart's residual cleanup
        // keeps the pending marker and shell latch until the WebView-ready
        // pass clears and verifies WebView storage.
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_only_webview_failure_survives_restart_until_webview_ready() {
        let (dir, inner, _clock, _events) = imported_core("local-webview-restart");
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        let error = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: false,
            })
            .expect_err("WebView clear failure must fail the local-only delete");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.webview_clear_pending());
        assert!(!dir.join(KEYSTORE_FILE).exists());
        drop(inner);

        // Restart: residual cleanup completes the file sweep but must keep
        // the latch and pending marker until the WebView-ready pass succeeds.
        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        restarted.cleanup_residual_account_data();
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert!(restarted.webview_clear_only_hold.load(Ordering::SeqCst));
        assert_eq!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "vault creation stays rejected before WebView clear succeeds"
        );
        assert_eq!(
            restarted
                .commit(VaultCommitRequest {
                    confirm: Vec::new(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );

        // A failing WebView-ready attempt stays fail-closed.
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        assert!(!restarted.finish_pending_webview_clear());
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );

        restarted.fail_webview_clear.store(false, Ordering::SeqCst);
        assert!(restarted.finish_pending_webview_clear());
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.webview_clear_only_hold.load(Ordering::SeqCst));
        restarted
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault creation is released after WebView clear succeeds");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_webview_failure_survives_restart_until_webview_ready() {
        let dir = temp_dir("duress-webview-restart");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS_PASSWORD).unwrap().is_none());
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        assert_eq!(
            inner.unlock(DURESS_PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.webview_clear_pending());
        assert!(!dir.join(KEYSTORE_FILE).exists());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        restarted.cleanup_residual_account_data();
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert!(restarted.webview_clear_only_hold.load(Ordering::SeqCst));
        assert_eq!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );

        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        assert!(!restarted.finish_pending_webview_clear());
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));

        restarted.fail_webview_clear.store(false, Ordering::SeqCst);
        assert!(restarted.finish_pending_webview_clear());
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        restarted
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault creation is released after duress WebView clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn confirmed_webview_failure_keeps_markers_and_restart_finishes_it() {
        let (dir, inner, _clock, _events) = imported_core("confirmed-webview-restart");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Confirmed {
                address,
                nonce,
                task_id: Some("task-webview".into()),
                accepted_at: 10,
                updated_at: 20,
                completed_at: Some(30),
            })
            .expect("confirmed");
        write_marker_file(&dir, None, 4409);
        clear_messaging_slot(&inner);
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        let mock = Arc::new(MockHttp::new());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            tauri::async_runtime::block_on(state.account_delete_status())
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(state.inner.webview_clear_pending());
        assert!(matches!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. })
        ));
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(mock.requests().is_empty());
        drop(state);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        restarted.cleanup_residual_account_data();
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert!(matches!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. })
        ));
        assert_eq!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );

        restarted.fail_webview_clear.store(false, Ordering::SeqCst);
        assert!(restarted.finish_pending_webview_clear());
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        restarted
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault creation is released after confirmed WebView clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn onboarding_secure_platform_failure_keeps_erase_incomplete() {
        let (dir, inner, _clock, _events) = imported_core("erase-secure-fail");
        inner.fail_secure_set.store(true, Ordering::SeqCst);
        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("FLAG_SECURE failure must keep the erase incomplete");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.webview_clear_pending());
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(!inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_vault_startup_twice_never_writes_webview_marker_or_latches() {
        let (dir, inner, _clock, _events) = imported_core("live-vault-startup-twice");
        inner.cleanup_residual_account_data();
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert!(inner.ensure_erase_settled().is_ok());
        assert!(inner.settings_store().is_ok());
        assert!(inner.messaging().is_ok());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();
        assert!(
            !restarted.webview_clear_pending(),
            "normal live-vault startup must not leave a WebView-clear marker"
        );
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        assert!(restarted.ensure_erase_settled().is_ok());
        assert!(restarted.settings_store().is_ok());
        assert_ne!(
            restarted.messaging().err().map(|error| error.code),
            Some(ErrorCode::Internal),
            "messaging must not be refused by the erase gate"
        );
        assert_ne!(
            restarted
                .commit(VaultCommitRequest {
                    confirm: Vec::new(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "commit must not be refused by the erase gate"
        );
        assert_ne!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "import must not be refused by the erase gate"
        );

        // A stale marker left beside a live vault is removed safely.
        assert!(restarted.write_webview_clear_pending());
        restarted.cleanup_residual_account_data();
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        assert!(restarted.ensure_erase_settled().is_ok());

        // The same stale cleanup must not disturb a pending Intent marker.
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        restarted
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: "addr-test".into(),
                nonce,
            })
            .expect("intent");
        assert!(restarted.write_webview_clear_pending());
        restarted.cleanup_residual_account_data();
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(matches!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn intent_webview_failure_survives_restart_and_recovers() {
        let (dir, inner, _clock, _events) = imported_core("intent-webview-restart");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address,
                nonce,
            })
            .expect("intent");
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        let error = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: false,
            })
            .expect_err("WebView clear failure must fail the local-only delete");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert!(inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(matches!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
        ));
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        restarted.cleanup_residual_account_data();
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert!(restarted.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(
            matches!(
                restarted.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
            ),
            "Intent marker stays until WebView clear succeeds"
        );
        assert_eq!(
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );

        assert!(!restarted.finish_pending_webview_clear());
        assert!(restarted.webview_clear_pending());
        assert!(restarted.erase_failed.load(Ordering::SeqCst));
        assert!(matches!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
        ));

        restarted.fail_webview_clear.store(false, Ordering::SeqCst);
        assert!(restarted.finish_pending_webview_clear());
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        restarted
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("recovery flow is available after the WebView clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_intent_or_accepted_webview_failure_survives_restart_and_recovers() {
        for variant in ["intent", "accepted"] {
            let dir = temp_dir(&format!("duress-{variant}-webview-restart"));
            let mnemonic = Mnemonic::parse(PHRASE).unwrap();
            let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
            assert!(vault.enable_duress(PASSWORD, DURESS_PASSWORD).unwrap().is_none());
            write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
            let (inner, _clock, _events) = test_core_ports(dir.clone());
            let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
            let marker = if variant == "intent" {
                AccountDeleteMarker::Intent {
                    address: "addr-test".into(),
                    nonce,
                }
            } else {
                AccountDeleteMarker::Accepted {
                    address: "addr-test".into(),
                    nonce,
                    task_id: "task-webview".into(),
                    accepted_at: 7,
                }
            };
            inner.write_account_delete_marker(&marker).expect("marker");
            inner.fail_webview_clear.store(true, Ordering::SeqCst);
            let error = inner.unlock(DURESS_PASSWORD).expect_err("duress wipe");
            assert_eq!(error.code, ErrorCode::AuthFailed);
            assert!(!dir.join(KEYSTORE_FILE).exists());
            assert!(inner.webview_clear_pending());
            assert!(inner.erase_failed.load(Ordering::SeqCst));
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(marker.clone()),
                "{variant}: duress erase keeps the marker until clear succeeds"
            );
            drop(inner);

            let (restarted, _clock, _events) = test_core_ports(dir.clone());
            restarted.fail_webview_clear.store(true, Ordering::SeqCst);
            restarted.cleanup_residual_account_data();
            assert!(restarted.webview_clear_pending());
            assert!(restarted.erase_failed.load(Ordering::SeqCst));
            assert!(restarted.webview_clear_only_hold.load(Ordering::SeqCst));
            assert_eq!(
                restarted.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(marker.clone()),
                "{variant}: marker stays while WebView clear fails"
            );
            assert_eq!(
                restarted
                    .import(VaultImportRequest {
                        words: phrase_words(),
                        password: PASSWORD.to_string(),
                    })
                    .unwrap_err()
                    .code,
                ErrorCode::Internal
            );

            assert!(!restarted.finish_pending_webview_clear());
            assert!(restarted.webview_clear_pending());
            assert!(restarted.erase_failed.load(Ordering::SeqCst));

            restarted.fail_webview_clear.store(false, Ordering::SeqCst);
            assert!(restarted.finish_pending_webview_clear());
            assert!(!restarted.webview_clear_pending());
            assert!(!restarted.erase_failed.load(Ordering::SeqCst));
            assert_eq!(
                restarted.read_account_delete_marker(),
                AccountDeleteMarkerState::Missing,
                "{variant}: marker is cleared after the WebView clear succeeds"
            );
            restarted
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .expect("recovery flow is available after the WebView clear");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn duress_webview_clear_failure_latches_without_overriding_auth_failed() {
        let dir = temp_dir("duress-webview-fail");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS_PASSWORD).unwrap().is_none());
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.fail_webview_clear.store(true, Ordering::SeqCst);

        let error = inner.unlock(DURESS_PASSWORD).expect_err("duress wipe");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 1);
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(inner.webview_clear_pending());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        let _ = std::fs::remove_dir_all(&dir);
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

        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
        assert!(
            inner.webview_clear_calls.load(Ordering::SeqCst) >= 1,
            "the shared erase reaches the WebView browsing-data clear"
        );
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
        assert!(!inner.webview_clear_pending());

        // A second call is a no-op (the keystore is already absent).
        inner.erase_local_data(EraseReason::AccountDelete).expect("idempotent erase");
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

        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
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
        let clipboard = dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR);
        let legacy = dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR);
        write_file(&camera.join("capture.jpg"), b"x");
        write_file(&clipboard.join("keel-clip.jpg"), b"x");
        write_file(&legacy.join("old.jpg"), b"x");
        let drafts = dir
            .join(MEDIA_ROOT_DIR)
            .join(MEDIA_SHELL_DIR)
            .join(MEDIA_DRAFTS_DIR);
        write_file(&drafts.join("draft.jpg"), b"x");

        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
        assert!(!camera.exists(), "camera staging must not survive an erase");
        assert!(
            !clipboard.exists(),
            "clipboard staging must not survive an erase"
        );
        assert!(
            !legacy.exists(),
            "the legacy media tree must not survive an erase"
        );

        // The startup sweep still keeps runtime drafts: the erase removal is
        // limited to the three shell trees above and never widens that rule.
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

        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        let intent = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: nonce.clone(),
        };
        inner
            .write_account_delete_marker(&intent)
            .expect("intent");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(intent)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let accepted = AccountDeleteMarker::Accepted {
            address: "addr-test".into(),
            nonce: nonce.clone(),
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
        let confirmed = AccountDeleteMarker::Confirmed {
            address: "addr-test".into(),
            nonce,
            task_id: Some("task-1".into()),
            accepted_at: 7,
            updated_at: 8,
            completed_at: Some(9),
        };
        inner
            .write_account_delete_marker(&confirmed)
            .expect("confirmed");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(confirmed)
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
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: "stale-address".into(),
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("stale intent");
        let outcome = inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: false,
            })
            .expect("delete");
        let response = match outcome {
            AccountDeleteOutcome::Local(response) => response,
            AccountDeleteOutcome::Online { .. } | AccountDeleteOutcome::Direct { .. } => {
                panic!("local delete must not go online")
            }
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
        assert!(
            inner.onboarding_secure.load(Ordering::SeqCst),
            "local-only delete returns to onboarding under FLAG_SECURE"
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_pending());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_online_offline_returns_network_without_erasing_locally() {
        let (dir, inner, _clock, _events) = imported_core("delete-offline");
        assert!(!inner.session().expect("session").network_enabled());
        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Network
        );
        assert!(dir.join(KEYSTORE_FILE).exists(), "offline must not erase");
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        let expected_address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let first_nonce = match inner.read_account_delete_marker() {
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce }) => {
                assert_eq!(address, expected_address);
                assert!(canonical_delete_nonce(&nonce).is_some());
                nonce
            }
            other => panic!("offline must persist Intent before returning NETWORK: {other:?}"),
        };
        // A second offline retry reuses the persisted nonce and still never
        // downgrades to a local erase.
        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Network
        );
        assert!(matches!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce })
                if address == expected_address && nonce == first_nonce
        ));
        assert!(dir.join(KEYSTORE_FILE).exists());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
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
    fn account_delete_finish_writes_accepted_without_erasing() {
        let (dir, inner, _clock, _events) = imported_core("delete-finish");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        let response = inner
            .account_delete_finish(
                address.clone(),
                AccountDeleteAccepted {
                    task_id: "task-1".into(),
                    accepted_at: 7,
                    already_accepted: Some(true),
                    nonce: nonce.clone(),
                },
            )
            .expect("finish");
        assert_eq!(
            response,
            AccountDeleteResponse {
                task_id: Some("task-1".into()),
                accepted_at: Some(7),
                already_accepted: Some(true),
                nonce: Some(nonce.clone()),
            }
        );
        assert!(
            dir.join(KEYSTORE_FILE).exists(),
            "acceptance must not erase local data"
        );
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-1".into(),
                accepted_at: 7,
            })
        );

        // A repeated acceptance (alreadyAccepted replay) is idempotent.
        let replay = inner
            .account_delete_finish(
                address,
                AccountDeleteAccepted {
                    task_id: "task-1".into(),
                    accepted_at: 7,
                    already_accepted: Some(true),
                    nonce,
                },
            )
            .expect("replay");
        assert_eq!(replay.task_id.as_deref(), Some("task-1"));
        assert!(dir.join(KEYSTORE_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_finish_keeps_existing_state_when_marker_write_fails() {
        let (dir, inner, _clock, _events) = imported_core("delete-finish-fail");
        let marker = inner.account_delete_marker_path().expect("marker path");
        std::fs::create_dir(&marker).unwrap();
        write_file(&marker.join("leftover.bin"), b"x");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");

        assert_eq!(
            inner
                .account_delete_finish(
                    address,
                    AccountDeleteAccepted {
                        task_id: "task-1".into(),
                        accepted_at: 7,
                        already_accepted: None,
                        nonce,
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(dir.join(KEYSTORE_FILE).exists(), "nothing is erased");
        assert!(marker.is_dir(), "the unclearable marker path is left alone");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_accepted_marker_is_reused_without_erasing_or_sending() {
        let (dir, inner, _clock, _events) = imported_core("delete-accepted-local");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-9".into(),
                accepted_at: 42,
            })
            .expect("accepted");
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
            .expect("the accepted marker is reused for the retry");
        match outcome {
            AccountDeleteOutcome::Online {
                address: out_address,
                nonce: out_nonce,
                ..
            } => {
                assert_eq!(out_address, address);
                assert_eq!(out_nonce, nonce);
            }
            AccountDeleteOutcome::Local(_) | AccountDeleteOutcome::Direct { .. } => {
                panic!("an accepted marker must not erase locally before done")
            }
        }
        assert!(dir.join(KEYSTORE_FILE).exists(), "no early local erase");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address,
                nonce,
                task_id: "task-9".into(),
                accepted_at: 42,
            })
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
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

        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce: nonce.clone(),
            })
            .expect("intent");
        inner.cleanup_residual_account_data();
        assert!(keystore.exists(), "an intent marker never erases by itself");
        assert!(db.exists());
        assert!(matches!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { .. })
        ));

        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-1".into(),
                accepted_at: 7,
            })
            .expect("accepted");
        inner.cleanup_residual_account_data();
        assert!(
            keystore.exists(),
            "accepted alone never erases before server done"
        );
        assert!(db.exists());
        assert!(matches!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. })
        ));
        assert!(!inner.erase_failed.load(Ordering::SeqCst));

        inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task".into(),
                accepted_at: 6,
            })
            .expect("legacy accepted");
        inner.cleanup_residual_account_data();
        assert!(keystore.exists(), "legacy accepted stays fail-closed");
        assert!(db.exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task".into(),
                accepted_at: 6,
            })
        );

        inner
            .write_account_delete_marker(&AccountDeleteMarker::Confirmed {
                address,
                nonce,
                task_id: Some("task-1".into()),
                accepted_at: 7,
                updated_at: 8,
                completed_at: Some(9),
            })
            .expect("confirmed");
        inner.cleanup_residual_account_data();
        assert!(!keystore.exists(), "confirmed erases at startup");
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
            assert!(
                !inner.gate.erase_latched(),
                "{name}: a complete residual cleanup releases the storage erase latch"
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
        assert!(matches!(outcome, AccountDeleteOutcome::Online { .. }));
        let expected_address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        assert!(matches!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce })
                if address == expected_address && !nonce.is_empty()
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_suspicious_marker_fails_closed_without_clearing() {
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
        let boundaries_before = lock(&inner.open_ready_boundaries).len();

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
        assert!(marker.is_dir(), "suspicious marker must not be cleared");
        assert!(dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            boundaries_before,
            "suspicious marker fails before opening a service"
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
        let peer = test_peer_address(0x2A);
        // The shell forwards the typed request to the kernel, whose local
        // validation accepts a valid non-self peer and then its fail-closed
        // network gate answers before any network work when connectivity is
        // off.
        let error =
            tauri::async_runtime::block_on(inner.messaging().expect("service").report_submit(
                keel_contracts::report::ReportSubmitRequest {
                    peer,
                    category: keel_contracts::report::ReportCategory::Spam,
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
                inner.messaging_events.service_sink(inner.service_generation.load(Ordering::SeqCst)),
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

    #[test]
    fn block_list_forwards_optional_request_and_local_only() {
        tauri::async_runtime::block_on(async {
            let (state, dir) = relations_sync_core("block-list-shell");
            let (http, _address) = mock_relations_service(&state.inner).await;
            let peer = test_peer_address(0x2B);
            let snapshot =
                format!("{{\"blocks\":[{{\"address\":\"{peer}\",\"blockedAt\":111}}]}}");
            let expected = vec![BlockedAddress {
                address: peer,
                blocked_at: 111,
            }];
            let before = http.requests().len();

            for request in [
                None,
                Some(BlockListRequest::default()),
                Some(BlockListRequest {
                    local_only: Some(false),
                }),
            ] {
                http.push(200, snapshot.clone().into_bytes());
                http.push(200, b"{\"relations\":[]}".to_vec());
                http.push(200, snapshot.clone().into_bytes());
                let start = http.requests().len();
                let response = state.block_list(request).await.expect("network list");
                assert_eq!(response.blocks, expected);
                let requests = http.requests();
                assert_eq!(requests.len(), start + 3);
                assert_eq!(requests[start].method, HttpMethod::Get);
                assert!(
                    requests[start].url.ends_with("/v1/block"),
                    "default block_list must sync with /v1/block: {}",
                    requests[start].url
                );
                assert_eq!(requests[start + 1].method, HttpMethod::Get);
                assert!(
                    requests[start + 1].url.ends_with("/v1/relations"),
                    "marker resolution must fetch relations after the pre-sync snapshot: {}",
                    requests[start + 1].url
                );
                assert_eq!(requests[start + 2].method, HttpMethod::Get);
                assert!(
                    requests[start + 2].url.ends_with("/v1/block"),
                    "marker resolution must re-fetch the block snapshot: {}",
                    requests[start + 2].url
                );
            }
            assert_eq!(http.requests().len(), before + 9);

            let after_network = http.requests().len();
            let local = state
                .block_list(Some(BlockListRequest {
                    local_only: Some(true),
                }))
                .await
                .expect("local list");
            assert_eq!(local.blocks, expected);
            assert_eq!(
                http.requests().len(),
                after_network,
                "localOnly must not touch the network"
            );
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

    fn nl2_write_expiry_settings(dir: &Path, secs: u64) {
        let value = format!(
            r#"{{"autoDecryptMessages":true,"autoLockMinutes":60,"messageExpirySecs":{secs}}}"#
        );
        write_file(&dir.join(SETTINGS_FILE), value.as_bytes());
    }

    fn nl2_store_valid_credential(tokens: &Nl2TokenStore, address: &str) {
        let credential = RefreshCredential {
            token: Zeroizing::new("refresh-synthetic-old".to_owned()),
            address: address.to_owned(),
            refresh_expires_at: NL2_FAR_FUTURE,
        };
        tokens
            .store(credential.encode().as_str())
            .expect("store synthetic credential");
    }

    fn nl2_token_present(tokens: &Nl2TokenStore) -> bool {
        tokens.load().expect("load synthetic token").is_some()
    }

    fn nl2_open_message_db(inner: &CoreInner) -> MessageDb {
        MessageDb::open(inner.messaging_db_path().expect("db path")).expect("open message db")
    }

    fn nl2_seed_one(
        db: &MessageDb,
        dir: &Path,
        peer: &str,
        message_id: &str,
        media_id: &str,
        local_seq: i64,
    ) -> (PathBuf, PathBuf) {
        nl2_seed_message(db, dir, peer, message_id, Some(media_id), local_seq, None)
            .expect("seed message")
    }

    fn nl2_locked_cold_state(
        name: &str,
    ) -> (
        PathBuf,
        CoreState,
        Arc<CoreInner>,
        Arc<MockHttp>,
        Arc<Nl2TokenStore>,
        Arc<Nl2WsConnector>,
        String,
    ) {
        let (dir, state, http, tokens, ws) = nl2_state(name);
        let address = locked_vault_fixture(&dir);
        let inner = Arc::clone(&state.inner);
        (dir, state, inner, http, tokens, ws, address)
    }

    fn nl2_gate_fixture(
        name: &str,
        close_code: u16,
    ) -> (
        PathBuf,
        CoreState,
        Arc<CoreInner>,
        Arc<MockHttp>,
        Arc<Nl2TokenStore>,
        Arc<Nl2WsConnector>,
        String,
    ) {
        let (dir, state, inner, http, tokens, ws, address) = nl2_locked_cold_state(name);
        write_marker_file(&dir, Some(&account_tag(&address)), close_code);
        nl2_write_expiry_settings(&dir, 0);
        nl2_store_valid_credential(&tokens, &address);
        (dir, state, inner, http, tokens, ws, address)
    }

    fn nl2_assert_no_auth_requests(http: &MockHttp) {
        for request in http.requests() {
            assert!(
                !request.url.contains("/v1/auth/challenge")
                    && !request.url.contains("/v1/auth/verify")
                    && !request.url.contains("/v1/auth/login"),
                "unexpected auth login request: {}",
                request.url
            );
        }
    }

    fn nl2_assert_no_expired_events(inner: &CoreInner) {
        assert!(!nl2_sink_events(inner).iter().any(|event| matches!(
            event,
            RecordedSinkEvent::MessagesExpired { .. }
        )));
    }

    fn nl2_assert_message_cleaned(
        inner: &CoreInner,
        db: &MessageDb,
        message_id: &str,
        media_id: &str,
        ciphertext: &Path,
        received: &Path,
    ) {
        assert!(!ciphertext.exists(), "ciphertext removed");
        assert!(
            nl2_wait_until(Duration::from_secs(2), || !received.exists()),
            "received copy removed"
        );
        assert!(nl2_message_content_cleared(db, message_id));
        assert_eq!(nl2_media_object_count(db), 0);
        nl2_assert_expired_event(&nl2_sink_events(inner), message_id, media_id);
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
                auto_decrypt_messages: None,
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
        let (dir, state, http, _tokens, _ws) = nl2_state("nl2-cold-start");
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
        // NextLogin(0) cleanup is deferred to an explicit successful login;
        // open_ready only consumes the boundary and keeps local data.
        assert!(ciphertext.exists(), "open_ready must not run NextLogin cleanup");
        assert!(received.exists());
        assert!(nl2_message_alive(service.db(), "m-old-1"));
        assert_eq!(nl2_media_object_count(service.db()), 1);
        assert!(!nl2_sink_events(&inner).iter().any(|event| matches!(
            event,
            RecordedSinkEvent::MessagesExpired { .. }
        )));

        let again = inner.messaging().expect("cached service");
        assert!(Arc::ptr_eq(&service, &again));
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            1,
            "cache hit must not re-run open_ready"
        );
        drop(again);

        // Successful login runs the deferred NextLogin cleanup before Ok.
        inner.network_enable().expect("network gate");
        nl2_push_login(&http, &peer);
        let status = tauri::async_runtime::block_on(state.session_login()).expect("login");
        assert!(status.logged_in);
        assert!(!ciphertext.exists(), "deferred cleanup removed ciphertext");
        assert!(nl2_wait_until(Duration::from_secs(2), || !received.exists()));
        assert!(nl2_message_content_cleared(service.db(), "m-old-1"));
        assert_eq!(nl2_media_object_count(service.db()), 0);
        let events = nl2_sink_events(&inner);
        nl2_assert_expired_event(&events, "m-old-1", "media-old-1");
        drop(service);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nl2_cold_start_valid_credential_clears_once_without_login_network() {
        tauri::async_runtime::block_on(async {
            let (dir, state, inner, http, tokens, _ws, address) =
                nl2_locked_cold_state("nl2-cold-valid-cred");
            nl2_write_expiry_settings(&dir, 0);
            nl2_store_valid_credential(&tokens, &address);
            let (ciphertext, received) = {
                let db = nl2_open_message_db(&inner);
                nl2_seed_one(&db, &dir, &address, "m-cold-1", "media-cold-1", 1)
            };
            inner.messaging_events.clear_recorded_events();
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 1);

            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("cold unlock");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert_eq!(
                lock(&inner.open_ready_boundaries).as_slice(),
                &[LoginBoundary::NewLogin]
            );
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert!(
                nl2_token_present(&tokens),
                "local cleanup keeps the stored credential"
            );

            let service = inner.messaging().expect("cached service");
            assert_eq!(
                lock(&inner.open_ready_boundaries).len(),
                1,
                "cache hit must not rerun open_ready or consume another CAS"
            );
            nl2_assert_message_cleaned(
                &inner,
                service.db(),
                "m-cold-1",
                "media-cold-1",
                &ciphertext,
                &received,
            );
            nl2_assert_no_auth_requests(&http);
            drop(service);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn nl2_same_process_lock_unlock_resume_keeps_new_messages() {
        tauri::async_runtime::block_on(async {
            let (dir, state, inner, http, tokens, _ws, address) =
                nl2_locked_cold_state("nl2-resume-keeps");
            nl2_write_expiry_settings(&dir, 0);
            nl2_store_valid_credential(&tokens, &address);
            let (old_cipher, old_received) = {
                let db = nl2_open_message_db(&inner);
                nl2_seed_one(&db, &dir, &address, "m-old-1", "media-old-1", 1)
            };
            inner.messaging_events.clear_recorded_events();
            state
                .unlock(PASSWORD.to_string())
                .await
                .expect("cold unlock");
            let service = inner.messaging().expect("cold-start service");
            nl2_assert_message_cleaned(
                &inner,
                service.db(),
                "m-old-1",
                "media-old-1",
                &old_cipher,
                &old_received,
            );
            inner.messaging_events.clear_recorded_events();

            let (new_cipher, new_received) =
                nl2_seed_one(service.db(), &dir, &address, "m-new-1", "media-new-1", 2);
            drop(service);
            inner
                .lock_with_reason(VaultLockReason::Manual)
                .expect("manual lock");
            assert!(
                nl2_token_present(&tokens),
                "ordinary lock keeps the refresh credential"
            );

            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("resume unlock");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert_eq!(
                lock(&inner.open_ready_boundaries).as_slice(),
                &[LoginBoundary::NewLogin, LoginBoundary::Resume]
            );
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            let resumed = inner.messaging().expect("resumed service");
            assert!(nl2_message_alive(resumed.db(), "m-new-1"));
            assert_eq!(nl2_media_object_count(resumed.db()), 1);
            assert!(new_cipher.exists(), "Resume keeps ciphertext");
            assert!(new_received.exists(), "Resume keeps the received copy");
            nl2_assert_no_expired_events(&inner);
            nl2_assert_no_auth_requests(&http);
            drop(resumed);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn nl2_gate_active_valid_credential_clears_stale_token_and_defers_cleanup() {
        tauri::async_runtime::block_on(async {
            for close_code in [4409u16, 4401, 4403] {
                let (dir, state, inner, http, tokens, _ws, address) =
                    nl2_gate_fixture(&format!("nl2-gate-{close_code}"), close_code);
                let marker_path = invalidation_marker_path_for(&dir);
                let (ciphertext, received) = {
                    let db = nl2_open_message_db(&inner);
                    nl2_seed_one(&db, &dir, &address, "m-gate-1", "media-gate-1", 1)
                };
                inner.messaging_events.clear_recorded_events();

                let unlocked = state
                    .unlock(PASSWORD.to_string())
                    .await
                    .expect("gate unlock");
                assert!(matches!(unlocked.state, VaultState::Unlocked));
                assert!(inner.session_invalidation_active());
                assert!(
                    lock(&inner.messaging).is_none(),
                    "gate unlock must not build a service"
                );
                assert!(lock(&inner.open_ready_boundaries).is_empty());
                assert!(inner.fresh_unlock_proof_valid());
                assert!(
                    nl2_token_present(&tokens),
                    "unlock alone keeps the stale token"
                );
                {
                    let db = nl2_open_message_db(&inner);
                    assert!(nl2_message_alive(&db, "m-gate-1"));
                }

                http.push_error(TransportError::Offline);
                let err = state
                    .session_login()
                    .await
                    .expect_err("offline login must fail");
                assert_eq!(err.code, ErrorCode::Network, "close_code={close_code}");
                assert!(
                    !nl2_token_present(&tokens),
                    "stale token cleared before network verification"
                );
                assert!(inner.session_invalidation_active());
                assert!(marker_path.exists(), "marker preserved");
                assert_eq!(
                    inner.vault_status().expect("status").state,
                    VaultState::Locked
                );
                assert!(lock(&inner.messaging).is_none());
                assert!(!inner.fresh_unlock_proof_valid());
                assert_eq!(
                    lock(&inner.open_ready_boundaries).last(),
                    Some(&LoginBoundary::NewLogin)
                );
                assert!(
                    ciphertext.exists(),
                    "offline failure must keep the message ciphertext"
                );
                {
                    let db = nl2_open_message_db(&inner);
                    assert!(nl2_message_alive(&db, "m-gate-1"));
                    assert_eq!(nl2_media_object_count(&db), 1);
                }
                nl2_assert_no_expired_events(&inner);

                let unlocked = state
                    .unlock(PASSWORD.to_string())
                    .await
                    .expect("fresh unlock for online login");
                assert!(matches!(unlocked.state, VaultState::Unlocked));
                assert!(inner.fresh_unlock_proof_valid());
                assert!(lock(&inner.messaging).is_none());

                nl2_push_login(&http, &address);
                let status = state
                    .session_login()
                    .await
                    .expect("online recovery login");
                assert!(status.logged_in, "close_code={close_code}");
                assert!(!inner.session_invalidation_active());
                assert!(!marker_path.exists(), "marker removed after login");
                assert_eq!(
                    inner.vault_status().expect("status").state,
                    VaultState::Unlocked
                );
                assert!(nl2_token_present(&tokens), "new credential stored");
                let service = inner.messaging().expect("rebuilt service");
                nl2_assert_message_cleaned(
                    &inner,
                    service.db(),
                    "m-gate-1",
                    "media-gate-1",
                    &ciphertext,
                    &received,
                );
                drop(service);
                nl2_shutdown(&inner);
                let _ = std::fs::remove_dir_all(&dir);
            }
        });
    }

    #[test]
    fn nl2_gate_active_token_clear_failure_blocks_without_cleanup() {
        tauri::async_runtime::block_on(async {
            let (dir, state, inner, http, tokens, _ws, address) =
                nl2_gate_fixture("nl2-gate-clear-fail", 4409);
            let marker_path = invalidation_marker_path_for(&dir);
            let (ciphertext, _received) = {
                let db = nl2_open_message_db(&inner);
                nl2_seed_one(&db, &dir, &address, "m-fail-1", "media-fail-1", 1)
            };
            inner.messaging_events.clear_recorded_events();
            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("gate unlock");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert!(inner.fresh_unlock_proof_valid());
            tokens.set_fail_clear(true);

            let err = state
                .session_login()
                .await
                .expect_err("clear failure must block login");
            assert_eq!(err.code, ErrorCode::Internal);
            assert!(
                http.requests().is_empty(),
                "no network request before token clear succeeds"
            );
            assert!(lock(&inner.messaging).is_none(), "no service build");
            assert!(lock(&inner.open_ready_boundaries).is_empty());
            assert!(inner.session_invalidation_active());
            assert!(marker_path.exists(), "marker preserved");
            assert_eq!(
                inner.vault_status().expect("status").state,
                VaultState::Locked
            );
            assert!(!inner.fresh_unlock_proof_valid(), "proof consumed");
            assert!(
                nl2_token_present(&tokens),
                "persistent clear failure keeps the token"
            );
            assert!(ciphertext.exists());
            {
                let db = nl2_open_message_db(&inner);
                assert!(nl2_message_alive(&db, "m-fail-1"));
                assert_eq!(nl2_media_object_count(&db), 1);
            }
            nl2_assert_no_expired_events(&inner);

            let retry = state
                .session_login()
                .await
                .expect_err("a fresh unlock is required");
            assert_eq!(retry.code, ErrorCode::VaultLocked);
            assert!(lock(&inner.messaging).is_none());
            assert!(lock(&inner.open_ready_boundaries).is_empty());
            assert!(marker_path.exists());
            assert!(nl2_token_present(&tokens));
            {
                let db = nl2_open_message_db(&inner);
                assert!(nl2_message_alive(&db, "m-fail-1"));
            }

            tokens.set_fail_clear(false);
            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("fresh unlock after failure");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert!(inner.fresh_unlock_proof_valid());
            assert!(
                lock(&inner.messaging).is_none(),
                "unlock under the gate still does not build"
            );
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn nl2_cold_start_nonzero_and_corrupt_settings_skip_cleanup() {
        tauri::async_runtime::block_on(async {
            let (dir, state, inner, http, tokens, _ws, address) =
                nl2_locked_cold_state("nl2-cold-nonzero");
            nl2_write_expiry_settings(&dir, 3600);
            nl2_store_valid_credential(&tokens, &address);
            let (ciphertext, received) = {
                let db = nl2_open_message_db(&inner);
                nl2_seed_one(&db, &dir, &address, "m-nonzero-1", "media-nonzero-1", 1)
            };
            inner.messaging_events.clear_recorded_events();
            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("cold unlock");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert_eq!(
                lock(&inner.open_ready_boundaries).as_slice(),
                &[LoginBoundary::NewLogin]
            );
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            let service = inner.messaging().expect("service");
            assert!(nl2_message_alive(service.db(), "m-nonzero-1"));
            assert_eq!(nl2_media_object_count(service.db()), 1);
            assert!(ciphertext.exists());
            assert!(received.exists());
            assert!(nl2_token_present(&tokens));
            nl2_assert_no_expired_events(&inner);
            nl2_assert_no_auth_requests(&http);
            drop(service);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&dir);

            let (dir, state, inner, http, tokens, _ws, address) =
                nl2_locked_cold_state("nl2-cold-corrupt");
            let corrupt = br#"{"autoDecryptMessages":true,"autoLockMinutes":null}"#;
            let settings_path = write_file(&dir.join(SETTINGS_FILE), corrupt);
            nl2_store_valid_credential(&tokens, &address);
            let (ciphertext, received) = {
                let db = nl2_open_message_db(&inner);
                nl2_seed_one(&db, &dir, &address, "m-corrupt-1", "media-corrupt-1", 1)
            };
            inner.messaging_events.clear_recorded_events();
            let unlocked = state
                .unlock(PASSWORD.to_string())
                .await
                .expect("cold unlock with corrupt settings");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert_eq!(
                lock(&inner.open_ready_boundaries).as_slice(),
                &[LoginBoundary::NewLogin]
            );
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            assert!(
                inner
                    .settings_store()
                    .expect("settings store")
                    .settings_get_result()
                    .is_err(),
                "corrupt settings remain fail-closed"
            );
            let service = inner.messaging().expect("service");
            assert!(nl2_message_alive(service.db(), "m-corrupt-1"));
            assert_eq!(nl2_media_object_count(service.db()), 1);
            assert!(ciphertext.exists());
            assert!(received.exists());
            assert!(nl2_token_present(&tokens));
            nl2_assert_no_expired_events(&inner);
            nl2_assert_no_auth_requests(&http);
            assert_eq!(
                std::fs::read(&settings_path).expect("read settings"),
                corrupt
            );
            drop(service);
            nl2_shutdown(&inner);
            let _ = std::fs::remove_dir_all(&dir);
        });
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
            let _temp_plain = write_file(
                &h.dir.join(MEDIA_ROOT_DIR).join("kernel").join("plain.tmp"),
                &[7, 8, 9],
            );
            drop(service);
            nl2_push_login(&h.http, &address);
            let status = h.state.session_login().await.expect("login");
            assert!(status.logged_in);
            nl2_wait_for_ws_connect(&h, 1);
            // Deferred NextLogin(0) cleanup runs on successful login.
            assert!(!ciphertext.exists(), "login cleanup removed ciphertext");
            assert!(nl2_wait_until(Duration::from_secs(2), || {
                !received.exists()
            }));
            assert!(nl2_message_content_cleared(
                &service_db(&inner),
                "m-logout-1"
            ));
            assert_eq!(nl2_media_object_count(&service_db(&inner)), 0);
            let events = nl2_sink_events(&inner);
            nl2_assert_expired_event(&events, "m-logout-1", "media-logout-1");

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

            // Seed fresh data after logout: a failed network login builds the
            // NewLogin service but must NOT run deferred cleanup (no verified
            // credentials), so local data survives the failed attempt.
            std::thread::sleep(Duration::from_millis(50));
            let db_path = inner.messaging_db_path().expect("db path");
            let db = MessageDb::open(&db_path).expect("db for seed");
            let (ciphertext2, received2) = nl2_seed_message(
                &db,
                &h.dir,
                &address,
                "m-after-logout",
                Some("media-after-logout"),
                1,
                None,
            )
            .expect("seeded2");
            drop(db);
            let _temp_plain2 = write_file(
                &h.dir.join(MEDIA_ROOT_DIR).join("kernel").join("plain2.tmp"),
                &[1, 2],
            );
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
            assert!(ciphertext2.exists(), "failed login must not clean up");
            assert!(received2.exists());
            let rebuilt = inner.messaging().expect("cached rebuilt service");
            assert!(nl2_message_alive(rebuilt.db(), "m-after-logout"));
            assert_eq!(nl2_media_object_count(rebuilt.db()), 1);
            assert!(!nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::MessagesExpired { .. }
            )));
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
            assert!(!ciphertext2.exists(), "successful login cleaned ciphertext");
            assert!(nl2_wait_until(Duration::from_secs(2), || {
                !received2.exists()
            }));
            assert!(nl2_message_content_cleared(
                &service_db(&inner),
                "m-after-logout"
            ));
            assert_eq!(nl2_media_object_count(&service_db(&inner)), 0);
            let events = nl2_sink_events(&inner);
            nl2_assert_expired_event(&events, "m-after-logout", "media-after-logout");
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

            // Authenticated request 401 -> refresh 401 -> stopped(4401) then
            // SessionUpdated{logged_in:false}: the sink writes the marker and
            // schedules the forced invalidation lock.
            h.http.push(401, b"{}".to_vec());
            h.http.push(401, b"{}".to_vec());
            let err = h
                .state
                .relations_sync(RelationsSyncRequest { cursor: None })
                .await
                .expect_err("refresh 401 ends the session");
            assert_eq!(err.code, ErrorCode::AuthFailed);
            assert!(
                inner.session_invalidation_active(),
                "terminal stopped activates the gate synchronously"
            );
            let marker_path = inner
                .session_invalidation_marker_path()
                .expect("marker path");
            match read_session_invalidation_marker_at(&marker_path) {
                SessionInvalidationMarkerState::Valid(marker) => {
                    assert_eq!(marker.close_code, 4401);
                    assert!(marker.account_tag.is_some());
                }
                other => panic!("expected valid marker, got {other:?}"),
            }
            assert!(nl2_wait_until(Duration::from_secs(3), || {
                lock(&inner.messaging).is_none()
            }));
            assert!(!old.db().is_open(), "forced lock closed the old database");
            assert!(lock(&inner.ws).is_none(), "old WS supervisor stopped");
            nl2_wait_for_ws_close(&h, 1);
            assert!(nl2_sink_events(&inner).iter().any(|event| matches!(
                event,
                RecordedSinkEvent::SessionUpdated { logged_in: false }
            )));
            assert_eq!(
                inner.vault_status().expect("status").state,
                VaultState::Locked
            );
            // Message/media ciphertext survive; only the received display
            // copy and view cache are cleared.
            assert!(ciphertext.exists(), "ciphertext preserved by force lock");
            assert!(nl2_wait_until(Duration::from_secs(2), || {
                !received.exists()
            }));
            let db_path = inner.messaging_db_path().expect("db path");
            {
                let db = MessageDb::open(&db_path).expect("read db after force lock");
                assert!(nl2_message_alive(&db, "m-invalidated-1"));
                assert_eq!(nl2_media_object_count(&db), 1);
            }

            let status = h.state.session_status().await.expect("synthetic status");
            assert!(!status.logged_in);
            assert!(status.address.is_none());
            let connection = status.connection.expect("synthetic stopped");
            assert!(matches!(connection.state, WsConnectionState::Stopped));
            assert_eq!(connection.close_code, Some(4401));

            // Explicit unlock under the active gate records only the fresh
            // proof: no service build, no network gate, no WS, no marker clear.
            let unlocked = h
                .state
                .unlock(PASSWORD.to_string())
                .await
                .expect("explicit unlock");
            assert!(matches!(unlocked.state, VaultState::Unlocked));
            assert!(inner.session_invalidation_active());
            assert!(lock(&inner.messaging).is_none());
            assert!(!inner.session().expect("session").network_enabled());
            assert!(lock(&inner.ws).is_none());
            assert!(marker_path.exists(), "unlock must not delete the marker");
            let status = h
                .state
                .session_status()
                .await
                .expect("synthetic after unlock");
            assert_eq!(status.connection.expect("stopped").close_code, Some(4401));

            // session_login preflight passes, opens the kernel gate, runs the
            // deferred NextLogin cleanup and clears the marker only at the tail.
            inner.messaging_events.clear_recorded_events();
            nl2_push_login(&h.http, &address);
            let status = h.state.session_login().await.expect("recovery login");
            assert!(status.logged_in);
            assert!(!inner.session_invalidation_active());
            assert!(!marker_path.exists(), "marker removed on login success");
            assert_eq!(
                inner.vault_status().expect("status").state,
                VaultState::Unlocked
            );
            assert!(lock(&inner.ws).is_some(), "WS starts after marker clear");
            assert!(!ciphertext.exists(), "deferred cleanup removed ciphertext");
            let rebuilt = lock(&inner.messaging)
                .as_ref()
                .cloned()
                .expect("rebuilt service");
            assert!(!Arc::ptr_eq(&old, &rebuilt));
            assert!(nl2_message_content_cleared(
                rebuilt.db(),
                "m-invalidated-1"
            ));
            assert_eq!(nl2_media_object_count(rebuilt.db()), 0);
            let events = nl2_sink_events(&inner);
            nl2_assert_expired_event(&events, "m-invalidated-1", "media-invalidated-1");
            assert_eq!(
                lock(&inner.open_ready_boundaries).last(),
                Some(&LoginBoundary::NewLogin)
            );
            assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
            drop(rebuilt);
            drop(old);
            let _ = h.state.session_logout().await;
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

        inner.erase_local_data(EraseReason::AccountDelete).expect("erase succeeds");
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

    fn invalidation_marker_path_for(dir: &Path) -> PathBuf {
        dir.join(SESSION_INVALIDATED_MARKER_FILE)
    }

    fn write_marker_file(dir: &Path, tag: Option<&str>, close_code: u16) {
        let marker = SessionInvalidationMarker {
            version: 1,
            account_tag: tag.map(str::to_owned),
            close_code,
        };
        assert!(
            write_session_invalidation_marker_at(
                &invalidation_marker_path_for(dir),
                &marker
            ),
            "marker write"
        );
    }

    fn seed_invalidation_media(dir: &Path) -> (PathBuf, PathBuf, PathBuf, PathBuf, PathBuf) {
        let shell = dir.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR);
        let received = write_file(&shell.join(MEDIA_RECEIVED_DIR).join("received.jpg"), b"r");
        let draft = write_file(&shell.join(MEDIA_DRAFTS_DIR).join("draft.jpg"), b"d");
        let view = write_file(
            &dir.join(MEDIA_ROOT_DIR).join("kernel").join("view.tmp"),
            b"v",
        );
        let staging = write_file(
            &dir.join(FILES_DIR).join(CAMERA_STAGING_DIR).join("stage.jpg"),
            b"s",
        );
        let legacy = write_file(
            &dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR).join("legacy.jpg"),
            b"l",
        );
        (received, draft, view, staging, legacy)
    }

    fn locked_vault_fixture(dir: &Path) -> String {
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        let address = vault.address().unwrap();
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        address
    }

    #[test]
    fn invalidation_marker_parse_is_strict_and_fail_closed() {
        let valid_null = br#"{"version":1,"accountTag":null,"closeCode":4409}"#;
        assert_eq!(
            parse_session_invalidation_marker(valid_null),
            SessionInvalidationMarkerState::Valid(SessionInvalidationMarker {
                version: 1,
                account_tag: None,
                close_code: 4409,
            })
        );
        let tag = "a".repeat(64);
        let valid_tag = format!(
            "{{\"version\":1,\"accountTag\":\"{tag}\",\"closeCode\":4401}}"
        );
        assert_eq!(
            parse_session_invalidation_marker(valid_tag.as_bytes()),
            SessionInvalidationMarkerState::Valid(SessionInvalidationMarker {
                version: 1,
                account_tag: Some(tag.clone()),
                close_code: 4401,
            })
        );
        for bad in [
            br#"{"version":2,"accountTag":null,"closeCode":4409}"#.as_slice(),
            br#"{"version":1,"accountTag":null,"closeCode":4400}"#,
            br#"{"version":1,"accountTag":null,"closeCode":"4409"}"#,
            br#"{"version":1,"accountTag":null,"closeCode":4409,"extra":1}"#,
            br#"{"version":1,"closeCode":4409}"#,
            br#"{"version":1,"accountTag":"ABC","closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"accountTag":null,"closeCode":4409}"#,
            b"not json",
            b"",
        ] {
            assert_eq!(
                parse_session_invalidation_marker(bad),
                SessionInvalidationMarkerState::Corrupt,
                "must fail closed: {:?}",
                String::from_utf8_lossy(bad)
            );
        }
    }

    #[test]
    fn invalidation_marker_read_write_is_private_atomic_and_fail_closed() {
        let dir = temp_dir("marker-io");
        let path = invalidation_marker_path_for(&dir);
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Missing
        );
        assert!(!session_invalidation_active_at(&path));

        write_marker_file(&dir, None, 4403);
        assert!(session_invalidation_active_at(&path));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "marker must be owner-only");
        }
        assert!(matches!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Valid(SessionInvalidationMarker {
                close_code: 4403,
                ..
            })
        ));
        // No temp files remain after a successful write.
        assert!(!dir
            .read_dir()
            .unwrap()
            .any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".session-invalidated-")));

        // Symlink and directory shapes are corrupt/active, never followed.
        let target = write_file(&dir.join("target.json"), &serialize_session_invalidation_marker(
            &SessionInvalidationMarker {
                version: 1,
                account_tag: None,
                close_code: 4409,
            },
        ));
        let link = dir.join("link-marker.json");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(
            read_session_invalidation_marker_at(&link),
            SessionInvalidationMarkerState::Corrupt
        );
        assert!(session_invalidation_active_at(&link));
        let dir_marker = dir.join("dir-marker");
        std::fs::create_dir_all(&dir_marker).unwrap();
        assert_eq!(
            read_session_invalidation_marker_at(&dir_marker),
            SessionInvalidationMarkerState::Corrupt
        );
        assert!(session_invalidation_active_at(&dir_marker));

        std::fs::write(&path, b"corrupt").unwrap();
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Corrupt
        );
        assert!(session_invalidation_active_at(&path));
        assert!(remove_session_invalidation_marker_at(&path));
        assert!(!path.exists());
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Missing
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn exit_cleanup_active_marker_keeps_drafts_and_clears_received_and_view() {
        let dir = temp_dir("exit-active");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let (received, draft, view, staging, _legacy) = seed_invalidation_media(&dir);
        let clipboard = write_file(
            &dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR).join("keel-clip.jpg"),
            b"c",
        );
        write_marker_file(&dir, None, 4409);

        inner.exit_cleanup();
        assert!(!received.exists(), "received copy cleared under valid marker");
        assert!(!view.exists(), "kernel view cache cleared under valid marker");
        assert!(
            !clipboard.exists(),
            "clipboard staging cleared under valid marker"
        );
        assert!(draft.exists(), "drafts preserved under active marker");
        assert!(staging.exists(), "camera staging preserved under active marker");
        assert!(invalidation_marker_path_for(&dir).exists());

        // Corrupt marker is equally active and preserved.
        std::fs::write(invalidation_marker_path_for(&dir), b"corrupt").unwrap();
        let (received2, draft2, view2, _, _) = seed_invalidation_media(&dir);
        inner.exit_cleanup();
        assert!(!received2.exists());
        assert!(!view2.exists());
        assert!(draft2.exists());
        assert_eq!(
            std::fs::read(invalidation_marker_path_for(&dir)).unwrap(),
            b"corrupt",
            "corrupt marker must not be auto-deleted"
        );

        // Missing marker restores ordinary cleanup_all behavior.
        std::fs::remove_file(invalidation_marker_path_for(&dir)).unwrap();
        use crate::media::test_recording::{take_current_thread, CleanupKind};
        let _ = take_current_thread();
        let (_received3, _draft3, view3, _, _) = seed_invalidation_media(&dir);
        inner.exit_cleanup();
        assert!(!view3.exists());
        assert_eq!(take_current_thread(), vec![CleanupKind::All]);

        // Busy fence skips the active pass and preserves everything.
        write_marker_file(&dir, None, 4409);
        let (received4, draft4, view4, _, _) = seed_invalidation_media(&dir);
        let read = inner.gate.read().expect("read guard");
        inner.exit_cleanup();
        drop(read);
        assert!(received4.exists());
        assert!(view4.exists());
        assert!(draft4.exists());
        assert!(invalidation_marker_path_for(&dir).exists());
        inner.exit_cleanup();
        assert!(!received4.exists());
        assert!(!view4.exists());
        assert!(draft4.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cold_start_with_marker_skips_draft_sweep_and_preserves_orphans() {
        let dir = temp_dir("startup-marker");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let (received, draft, view, staging, legacy) = seed_invalidation_media(&dir);
        let clipboard = write_file(
            &dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR).join("keel-clip.jpg"),
            b"c",
        );
        write_marker_file(&dir, None, 4409);

        inner.cleanup_drafts_on_startup();
        assert!(!received.exists(), "received-only pass clears received");
        assert!(!view.exists(), "received-only pass clears kernel view cache");
        assert!(
            !clipboard.exists(),
            "received-only pass clears clipboard staging"
        );
        assert!(draft.exists(), "drafts preserved on cold start with marker");
        assert!(staging.exists(), "camera staging preserved");
        assert!(legacy.exists(), "legacy orphan media preserved");
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(inner.invalidation.cleanup_attempted.load(Ordering::SeqCst));
        assert!(!inner.invalidation.cleanup_pending.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn emit_app_locked_inside_marker_gate_preserves_drafts() {
        let dir = temp_dir("emit-lock-marker");
        let (received, draft, view, staging, _) = seed_invalidation_media(&dir);
        write_marker_file(&dir, None, 4409);
        let gate = Arc::new(StorageGate::new(dir.clone()));
        let invalidation = Arc::new(InvalidationShared::default());
        let sink = TauriEventSink {
            app: OnceLock::new(),
            gate: Arc::clone(&gate),
            invalidation_marker_path: Some(invalidation_marker_path_for(&dir)),
            invalidation: Some(Arc::clone(&invalidation)),
            cleanup_context: cleanup_context_for(Some(&dir)),
        };
        sink.emit_app_locked(AppLockedPayload {
            reason: VaultLockReason::Manual,
        });
        assert!(!received.exists());
        assert!(!view.exists());
        assert!(draft.exists());
        assert!(staging.exists());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(invalidation.cleanup_attempted.load(Ordering::SeqCst));
        assert!(!invalidation.cleanup_pending.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn guard_not_invalidated_precedes_vault_guard_without_cleanup() {
        let dir = temp_dir("guard-invalidated");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let (received, draft, view, _, _) = seed_invalidation_media(&dir);
        let clipboard = write_file(
            &dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR).join("keel-clip.jpg"),
            b"c",
        );
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.guard_not_invalidated().is_err());
        let err = state
            .guard_unlocked(Ok::<(), CommandError>(()))
            .expect_err("active gate rejects");
        assert_eq!(err.code, ErrorCode::VaultLocked);
        assert!(received.exists(), "guard must not run fail_closed cleanup");
        assert!(view.exists());
        assert!(draft.exists());
        assert!(clipboard.exists());

        state.fail_closed_cleanup();
        assert!(!received.exists());
        assert!(!view.exists());
        assert!(
            !clipboard.exists(),
            "fail-closed cleanup also clears clipboard staging"
        );
        assert!(draft.exists(), "fail-closed cleanup is received-only");
        assert!(invalidation_marker_path_for(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn onboarding_guard_allows_only_uninitialized_under_marker() {
        let dir = temp_dir("onboarding-marker");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.guard_invalidation_onboarding().is_ok());
        assert!(state.guard_not_invalidated().is_err());
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("onboarding-marker-locked");
        let _address = locked_vault_fixture(&dir);
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.guard_invalidation_onboarding().is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_preserves_marker_and_drafts_on_uninitialized_gate() {
        let dir = temp_dir("residual-uninitialized-marker");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let (received, draft, view, staging, _) = seed_invalidation_media(&dir);
        write_marker_file(&dir, None, 4409);
        inner.cleanup_residual_account_data();
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(draft.exists(), "drafts survive uninitialized + marker active");
        assert!(staging.exists());
        assert!(received.exists());
        assert!(view.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_status_cold_start_short_circuits_and_synthesizes_invalidation() {
        // Cold-start locked vault with no cached service and no marker.
        let dir = temp_dir("session-status-locked");
        let address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let status = tauri::async_runtime::block_on(state.session_status()).expect("status");
        assert!(!status.logged_in);
        assert!(status.address.is_none());
        assert!(status.access_expires_at.is_none());
        assert!(status.refresh_expires_at.is_none());
        assert!(status.connection_error.is_none());
        assert!(status.connection.is_none());
        assert!(lock(&state.inner.messaging).is_none());
        assert!(!dir.join(MESSAGES_DB_FILE).exists());

        // Valid marker on a locked vault preserves the original close code.
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let status = tauri::async_runtime::block_on(state.session_status()).expect("status");
        assert!(!status.logged_in);
        assert!(status.address.is_none());
        let connection = status.connection.expect("synthetic stopped");
        assert!(matches!(connection.state, WsConnectionState::Stopped));
        assert_eq!(connection.close_code, Some(4409));
        assert!(invalidation_marker_path_for(&dir).exists());

        // Corrupt marker synthesizes 4401 and never deletes the marker.
        std::fs::write(invalidation_marker_path_for(&dir), b"broken").unwrap();
        let status = tauri::async_runtime::block_on(state.session_status()).expect("status");
        assert_eq!(status.connection.expect("stopped").close_code, Some(4401));
        assert_eq!(
            std::fs::read(invalidation_marker_path_for(&dir)).unwrap(),
            b"broken"
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Uninitialized + active marker: ordinary logged-out shape, no
        // synthetic stopped, marker kept, onboarding init succeeds.
        let dir = temp_dir("session-status-uninit");
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let status = tauri::async_runtime::block_on(state.session_status()).expect("status");
        assert!(!status.logged_in);
        assert!(status.connection.is_none());
        assert!(status.address.is_none());
        assert!(state.inner.synthetic_invalidation_status().is_none());
        assert!(state.invalidation_active());
        let init = tauri::async_runtime::block_on(state.init("en-US".into(), "0.1.0".into()))
            .expect("init");
        assert!(matches!(init.vault.state, VaultState::Uninitialized));
        assert!(invalidation_marker_path_for(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_unlock_under_invalidation_gate_records_proof_only() {
        let dir = temp_dir("unlock-gate");
        let address = locked_vault_fixture(&dir);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        let state = CoreState {
            inner: Arc::clone(&inner),
        };

        let epoch_before = inner.invalidation.recovery_epoch.load(Ordering::SeqCst);
        let status = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(status.state, VaultState::Unlocked));
        assert_eq!(
            inner.invalidation.recovery_epoch.load(Ordering::SeqCst),
            epoch_before + 1,
            "one explicit attempt bumps the recovery epoch exactly once"
        );
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            epoch_before + 1,
            "success records the captured attempt epoch without re-bumping"
        );
        assert!(inner.session_invalidation_active());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(lock(&inner.messaging).is_none(), "no service build under gate");
        assert!(!inner.session().expect("session").network_enabled());
        assert!(lock(&inner.ws).is_none());
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst), "FLAG_SECURE stays on");
        inner.init("en-US", "0.1.0").expect("init under gate");
        assert!(
            inner.locked_secure.load(Ordering::SeqCst),
            "page-load init must not release gate FLAG_SECURE"
        );
        assert!(inner.secure.load(Ordering::SeqCst));
        assert!(inner.fresh_unlock_proof_valid());
        assert_eq!(
            lock(&inner.current_account_tag).clone(),
            Some(account_tag(&address))
        );

        // A failed explicit attempt invalidates the old proof; the gate and
        // FLAG_SECURE remain active.
        let epoch_before_failure = inner.invalidation.recovery_epoch.load(Ordering::SeqCst);
        let err = tauri::async_runtime::block_on(state.unlock("wrong-pass".to_string()))
            .expect_err("wrong password");
        assert_eq!(err.code, ErrorCode::AuthFailed);
        assert_eq!(
            inner.invalidation.recovery_epoch.load(Ordering::SeqCst),
            epoch_before_failure + 1,
            "failed attempt bumps once"
        );
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            0
        );
        assert!(!inner.fresh_unlock_proof_valid());
        assert!(inner.session_invalidation_active());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_during_unlock_attempt_window_invalidates_proof() {
        let dir = temp_dir("unlock-lock-window");
        let address = locked_vault_fixture(&dir);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        let attempt_epoch = inner.invalidation.bump_epoch();
        assert_eq!(
            inner.invalidation.recovery_epoch.load(Ordering::SeqCst),
            attempt_epoch
        );
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock during prompt window");
        assert!(inner.invalidation.recovery_epoch.load(Ordering::SeqCst) > attempt_epoch);
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            0
        );
        let status = inner
            .unlock_with_attempt_epoch(PASSWORD, attempt_epoch)
            .expect("late unlock after lock");
        assert!(matches!(status.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            0,
            "an attempt interrupted by a lock bump must not write proof"
        );
        assert!(!inner.fresh_unlock_proof_valid());
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_unlock_attempts_preserve_newer_proof_and_consume_only_expected() {
        let dir = temp_dir("unlock-concurrent-proof");
        let address = locked_vault_fixture(&dir);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        let attempt_a = inner.invalidation.bump_epoch();
        let attempt_b = inner.invalidation.bump_epoch();
        let status_b = inner
            .unlock_with_attempt_epoch(PASSWORD, attempt_b)
            .expect("newer unlock");
        assert!(matches!(status_b.state, VaultState::Unlocked));
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            attempt_b
        );
        let status_a = inner
            .unlock_with_attempt_epoch(PASSWORD, attempt_a)
            .expect("older unlock finishes late");
        assert!(matches!(status_a.state, VaultState::Unlocked));
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            attempt_b,
            "an older attempt cannot overwrite the newer proof"
        );
        assert!(inner.fresh_unlock_proof_valid());

        let attempt_c = inner.invalidation.bump_epoch();
        let status_c = inner
            .unlock_with_attempt_epoch(PASSWORD, attempt_c)
            .expect("newest unlock");
        assert!(matches!(status_c.state, VaultState::Unlocked));
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            attempt_c
        );
        assert!(
            !inner.consume_fresh_unlock_proof(attempt_b),
            "an old preflight consume must not consume a newer proof"
        );
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            attempt_c,
            "an old preflight consume must not clear a newer proof"
        );
        assert!(inner.fresh_unlock_proof_valid());
        assert!(inner.consume_fresh_unlock_proof(attempt_c));
        assert_eq!(
            inner
                .invalidation
                .fresh_unlock_verified_epoch
                .load(Ordering::SeqCst),
            0
        );
        assert!(!inner.fresh_unlock_proof_valid());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_and_foreground_paths_skip_while_invalidation_active() {
        let (dir, state, inner, _http, _tokens, _ws, _address) =
            invalidation_login_fixture("active-push-skip", None, 4409);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.open_ready_boundaries).is_empty());

        tauri::async_runtime::block_on(state.on_push_token_refreshed());
        assert!(
            lock(&inner.messaging).is_none(),
            "push token refresh must not build a service under the gate"
        );
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        assert!(lock(&inner.ws).is_none());

        tauri::async_runtime::block_on(inner.reconcile_push_foreground());
        assert!(
            lock(&inner.messaging).is_none(),
            "foreground reconcile must not build a service under the gate"
        );
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        assert!(lock(&inner.ws).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_wake_and_cleanup_if_due_skip_while_invalidation_active() {
        let dir = temp_dir("active-wake-cleanup");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        write_marker_file(&dir, None, 4409);
        let valid_mid = "QkJCQkJCQkJCQkJCQkJCQg";
        inner.ui_ready.store(true, Ordering::SeqCst);
        inner.on_push_wake(Some(valid_mid.to_string()));
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 0);
        assert!(!inner.pending_push_wake.load(Ordering::SeqCst));
        assert_eq!(*lock(&inner.pending_push_message_id), None);
        inner.ui_ready.store(false, Ordering::SeqCst);
        inner.pending_push_wake.store(true, Ordering::SeqCst);
        *lock(&inner.pending_push_message_id) = Some(valid_mid.to_string());
        inner.flush_pending_push_wake();
        assert_eq!(events.push_wake.load(Ordering::SeqCst), 0);
        assert!(!inner.pending_push_wake.load(Ordering::SeqCst));
        assert_eq!(*lock(&inner.pending_push_message_id), None);

        let view = dir.join(MEDIA_ROOT_DIR).join("kernel").join("view.bin");
        std::fs::create_dir_all(view.parent().unwrap()).unwrap();
        std::fs::write(&view, b"v").unwrap();
        assert!(inner
            .settings_store()
            .unwrap()
            .cleanup_due(SystemClock::new().now_ms()));
        inner.cleanup_if_due();
        assert!(view.exists(), "active gate skips cleanup_if_due");
        assert!(inner
            .settings_store()
            .unwrap()
            .cleanup_due(SystemClock::new().now_ms()));

        std::fs::remove_file(invalidation_marker_path_for(&dir)).unwrap();
        inner.cleanup_if_due();
        assert!(!view.exists(), "inactive due check clears the view cache");
        assert!(!inner
            .settings_store()
            .unwrap()
            .cleanup_due(SystemClock::new().now_ms()));
        inner.ui_ready.store(true, Ordering::SeqCst);
        inner.on_push_wake(None);
        assert_eq!(
            events.push_wake.load(Ordering::SeqCst),
            1,
            "inactive push wake still emits"
        );
        assert_eq!(events.push_wake_mids(), vec![None]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn force_invalidate_lock_never_emits_app_locked_and_preserves_drafts() {
        let (dir, inner, _clock, events) = imported_core("force-invalidate");
        let (received, draft, view, staging, _) = seed_invalidation_media(&dir);
        let clipboard = write_file(
            &dir.join(FILES_DIR).join(CLIPBOARD_STAGING_DIR).join("keel-clip.jpg"),
            b"c",
        );
        inner.messaging_events.clear_recorded_events();
        inner.begin_terminal_invalidation(4409);
        let marker_path = invalidation_marker_path_for(&dir);
        match read_session_invalidation_marker_at(&marker_path) {
            SessionInvalidationMarkerState::Valid(marker) => {
                assert_eq!(marker.close_code, 4409);
                assert!(marker.account_tag.is_some());
            }
            other => panic!("expected valid marker, got {other:?}"),
        }
        let before_boundary = inner.login_boundary_gen.load(Ordering::SeqCst);
        let before_generation = inner.service_generation.load(Ordering::SeqCst);
        let status = inner.force_invalidate_lock().expect("force lock");
        assert!(matches!(status.state, VaultState::Locked));
        assert!(lock(&events.app_locked).is_empty(), "no app-locked event");
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(!received.exists(), "received display copy cleared");
        assert!(!view.exists(), "view cache cleared");
        assert!(!clipboard.exists(), "clipboard staging cleared");
        assert!(draft.exists(), "drafts preserved");
        assert!(staging.exists(), "camera staging preserved");
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert_ne!(inner.login_boundary_gen.load(Ordering::SeqCst), before_boundary);
        assert!(inner.service_generation.load(Ordering::SeqCst) > before_generation);
        assert!(inner.invalidation.cleanup_attempted.load(Ordering::SeqCst));
        assert!(!inner.invalidation.cleanup_pending.load(Ordering::SeqCst));
        let synthetic = inner.synthetic_invalidation_status().expect("stopped");
        assert_eq!(synthetic.connection.expect("connection").close_code, Some(4409));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stop_scanner_for_invalidation_ends_live_scan_without_cleanup_or_app_locked() {
        let _command = crate::scanner::command_lock();
        crate::scanner::unlock_vault();
        assert!(crate::scanner::begin().is_some());
        assert!(crate::scanner::is_active());
        let dir = temp_dir("scanner-invalidation-stop");
        let (inner, _clock, events) = test_core_ports(dir.clone());
        let (received, draft, view, staging, _) = seed_invalidation_media(&dir);
        write_marker_file(&dir, None, 4409);
        stop_scanner_for_invalidation();
        assert!(!crate::scanner::is_active());
        assert!(lock(&events.app_locked).is_empty());
        assert!(received.exists());
        assert!(view.exists());
        assert!(draft.exists(), "stop helper must not delete drafts");
        assert!(staging.exists(), "stop helper must not delete camera staging");
        assert!(invalidation_marker_path_for(&dir).exists());
        let _ = inner;
        let _ = std::fs::remove_dir_all(&dir);
        crate::scanner::unlock_vault();
    }

    fn invalidation_login_fixture(
        name: &str,
        marker_tag: Option<&str>,
        marker_close_code: u16,
    ) -> (
        PathBuf,
        CoreState,
        Arc<CoreInner>,
        Arc<MockHttp>,
        Arc<Nl2TokenStore>,
        Arc<Nl2WsConnector>,
        String,
    ) {
        let (dir, state, http, tokens, ws) = nl2_state(name);
        let address = locked_vault_fixture(&dir);
        write_marker_file(&dir, marker_tag, marker_close_code);
        let inner = Arc::clone(&state.inner);
        (dir, state, inner, http, tokens, ws, address)
    }

    #[test]
    fn session_login_requires_fresh_proof_and_consumes_it() {
        let (dir, state, inner, _http, _tokens, _ws, _address) =
            invalidation_login_fixture("login-no-proof", None, 4409);
        let err = tauri::async_runtime::block_on(state.session_login())
            .expect_err("no fresh proof");
        assert_eq!(err.code, ErrorCode::VaultLocked);
        assert!(inner.session_invalidation_active());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        assert!(!inner.session().expect("session").network_enabled());
        assert!(lock(&inner.ws).is_none());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_login_preflight_tag_mismatch_is_forbidden_without_kernel() {
        let other_tag = "a".repeat(64);
        let (dir, state, inner, _http, _tokens, _ws, _address) =
            invalidation_login_fixture("login-tag-mismatch", Some(&other_tag), 4409);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.fresh_unlock_proof_valid());
        let err = tauri::async_runtime::block_on(state.session_login())
            .expect_err("tag mismatch");
        assert_eq!(err.code, ErrorCode::Forbidden);
        assert!(invalidation_marker_path_for(&dir).exists());
        match read_session_invalidation_marker_at(&invalidation_marker_path_for(&dir)) {
            SessionInvalidationMarkerState::Valid(marker) => {
                assert_eq!(marker.account_tag.as_deref(), Some(other_tag.as_str()));
            }
            other => panic!("expected preserved marker, got {other:?}"),
        }
        assert!(!inner.fresh_unlock_proof_valid(), "proof consumed");
        assert!(lock(&inner.messaging).is_none(), "no service build");
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        assert!(!inner.session().expect("session").network_enabled());
        assert!(lock(&inner.ws).is_none());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_login_success_clears_marker_only_at_tail_and_starts_ws() {
        let (dir, state, inner, http, _tokens, ws, address) =
            invalidation_login_fixture("login-success", None, 4409);
        // Replace the fixture's null tag with the real account tag.
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        assert!(lock(&inner.messaging).is_none());
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst), "gate keeps FLAG_SECURE");

        nl2_push_login(&http, &address);
        let status = tauri::async_runtime::block_on(state.session_login())
            .expect("recovery login");
        assert!(status.logged_in);
        assert!(!inner.session_invalidation_active());
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(
            !inner.locked_secure.load(Ordering::SeqCst),
            "recovery login releases the invalidation lock reason"
        );
        assert!(!inner.secure.load(Ordering::SeqCst), "FLAG_SECURE released");
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(inner.session().expect("session").network_enabled());
        assert!(lock(&inner.messaging).is_some());
        assert!(lock(&inner.ws).is_some());
        assert!(nl2_wait_until(Duration::from_secs(3), || ws.connects() >= 1));
        assert!(!inner.fresh_unlock_proof_valid(), "proof consumed");
        assert_eq!(
            lock(&inner.open_ready_boundaries).last(),
            Some(&LoginBoundary::NewLogin)
        );
        assert_eq!(inner.login_boundary_gen.load(Ordering::SeqCst), 0);
        let normal = tauri::async_runtime::block_on(state.session_status())
            .expect("normal status after recovery");
        assert!(normal.logged_in);
        let _ = tauri::async_runtime::block_on(state.session_logout());
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_login_marker_delete_failure_relocks_and_returns_internal() {
        let (dir, state, inner, http, _tokens, ws, address) =
            invalidation_login_fixture("login-delete-fail", None, 4409);
        let marker_path = invalidation_marker_path_for(&dir);
        std::fs::remove_file(&marker_path).unwrap();
        std::fs::create_dir_all(marker_path.join("child")).unwrap();
        write_file(&marker_path.join("child").join("keep"), b"k");
        assert!(inner.session_invalidation_active());
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.fresh_unlock_proof_valid());
        nl2_push_login(&http, &address);
        let err = tauri::async_runtime::block_on(state.session_login())
            .expect_err("marker delete fails");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(inner.session_invalidation_active());
        assert!(marker_path.exists(), "marker directory preserved");
        assert!(marker_path.join("child").join("keep").exists());
        assert!(!inner.fresh_unlock_proof_valid());
        assert!(inner.locked_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.ws).is_none());
        assert_eq!(ws.connects(), 0, "WS never started on failed tail");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finish_invalidation_login_rechecks_marker_tag_after_kernel_login() {
        let dir = temp_dir("login-post-tag");
        let address = locked_vault_fixture(&dir);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let status = inner.unlock(PASSWORD).expect("explicit unlock");
        assert!(matches!(status.state, VaultState::Unlocked));
        assert!(inner.fresh_unlock_proof_valid());
        let other_tag = "b".repeat(64);
        write_marker_file(&dir, Some(&other_tag), 4409);
        let err = inner
            .finish_invalidation_login()
            .expect_err("post-check mismatch");
        assert_eq!(err.code, ErrorCode::Forbidden);
        match read_session_invalidation_marker_at(&invalidation_marker_path_for(&dir)) {
            SessionInvalidationMarkerState::Valid(marker) => {
                assert_eq!(marker.account_tag.as_deref(), Some(other_tag.as_str()));
            }
            other => panic!("expected preserved marker, got {other:?}"),
        }
        inner.fail_invalidation_login_attempt();
        assert!(!inner.fresh_unlock_proof_valid());
        assert!(inner.session_invalidation_active());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn new_vault_import_clears_marker_or_fails_closed() {
        // Clearable marker: import clears it and releases the gate.
        let dir = temp_dir("import-clears-marker");
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!inner.session_invalidation_active());
        assert!(lock(&inner.messaging).is_some());
        let _ = std::fs::remove_dir_all(&dir);

        // Unremovable marker (directory): import fails closed and keeps gate.
        let dir = temp_dir("import-marker-fail");
        let marker_path = invalidation_marker_path_for(&dir);
        std::fs::create_dir_all(marker_path.join("child")).unwrap();
        write_file(&marker_path.join("child").join("keep"), b"k");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let err = inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect_err("marker clear failure fails closed");
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(inner.session_invalidation_active());
        assert!(marker_path.join("child").join("keep").exists());
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.open_ready_boundaries).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn erase_and_duress_clear_marker_and_advance_generation() {
        let (dir, inner, _clock, _events) = imported_core("erase-marker");
        write_marker_file(&dir, None, 4409);
        let before = inner.service_generation.load(Ordering::SeqCst);
        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!inner.session_invalidation_active());
        assert!(inner.service_generation.load(Ordering::SeqCst) > before);
        assert!(lock(&inner.current_account_tag).is_none());
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("duress-marker");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, "duress12345").unwrap().is_none());
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let before = inner.service_generation.load(Ordering::SeqCst);
        let err = inner.unlock("duress12345").expect_err("duress wipe");
        assert_eq!(err.code, ErrorCode::AuthFailed);
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!inner.session_invalidation_active());
        assert!(inner.service_generation.load(Ordering::SeqCst) > before);
        assert!(lock(&inner.current_account_tag).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_cold_start_without_messaging_clears_full_local_data() {
        let dir = temp_dir("duress-cold-start-full-erase");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS_PASSWORD).unwrap().is_none());
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let wal = write_file(&with_suffix(&db, "-wal"), &[2]);
        let shm = write_file(&with_suffix(&db, "-shm"), &[3]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let media_object = write_file(
            &dir.join(MEDIA_OBJECTS_DIR).join("sent").join("media.ct"),
            &[4],
        );
        let camera = write_file(
            &dir.join(FILES_DIR)
                .join(CAMERA_STAGING_DIR)
                .join("capture.jpg"),
            &[5],
        );
        let clipboard = write_file(
            &dir.join(FILES_DIR)
                .join(CLIPBOARD_STAGING_DIR)
                .join("keel-clip.jpg"),
            &[7],
        );
        let legacy = write_file(
            &dir.join(FILES_DIR).join(LEGACY_FILES_MEDIA_DIR).join("old.jpg"),
            &[6],
        );
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-duress-refresh").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);
        assert!(
            lock(&inner.messaging).is_none(),
            "cold start has no MessagingService"
        );

        let error = inner.unlock(DURESS_PASSWORD).expect_err("duress wipe");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(
            lock(&inner.messaging).is_none(),
            "cold-start duress must not build a MessagingService"
        );
        assert!(
            tokens.load().expect("token load").is_none(),
            "shell erase clears the token store without a MessagingService lock hook"
        );
        assert!(!dir.join(KEYSTORE_FILE).exists());
        for path in [
            &db,
            &wal,
            &shm,
            &settings,
            &media_object,
            &camera,
            &clipboard,
            &legacy,
        ] {
            assert!(!path.exists(), "{} must be gone", path.display());
        }
        assert!(!dir.join(MEDIA_OBJECTS_DIR).exists());
        assert!(lock(&inner.settings).is_none());
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            1,
            "the shared erase reaches the WebView browsing-data clear"
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_pending());
        assert!(!inner.gate.erase_latched());
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "the physical scrub obligation stays for the next cold start"
        );
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("same-process onboarding continues while disk scrub is pending");
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_shell_erase_failure_latches_without_overriding_unlock_error() {
        let dir = temp_dir("duress-shell-erase-fail");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS_PASSWORD).unwrap().is_none());
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-fail-clear").expect("seed token");
        tokens.set_fail_clear(true);
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        let error = inner.unlock(DURESS_PASSWORD).expect_err("duress wipe");
        assert_eq!(
            error.code,
            ErrorCode::AuthFailed,
            "shell erase failure must not replace the kernel AUTH_FAILED"
        );
        assert!(
            inner.erase_failed.load(Ordering::SeqCst),
            "token clear failure keeps the erase latch set"
        );
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert!(!db.exists(), "other cleanup still runs");
        assert!(inner.onboarding_secure.load(Ordering::SeqCst));
        assert!(inner.secure.load(Ordering::SeqCst));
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
        assert_eq!(
            inner
                .commit(VaultCommitRequest {
                    confirm: Vec::new(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninitialized_unlock_does_not_run_duress_erase_or_latch() {
        let dir = temp_dir("uninitialized-unlock-no-duress");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let media_object = write_file(
            &dir.join(MEDIA_OBJECTS_DIR).join("sent").join("media.ct"),
            &[4],
        );
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-uninitialized-refresh").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);
        assert!(!dir.join(KEYSTORE_FILE).exists());

        let error = inner.unlock(PASSWORD).expect_err("uninitialized vault");
        assert_eq!(error.code, ErrorCode::VaultUninitialized);
        let error = inner
            .unlock_biometric_with_attempt_epoch(Zeroizing::new(vec![0u8; 32]), 0)
            .expect_err("uninitialized biometric vault");
        assert_eq!(error.code, ErrorCode::VaultUninitialized);

        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);
        assert!(
            tokens.load().expect("token load").is_some(),
            "an uninitialized unlock must not clear the token store"
        );
        for path in [&db, &settings, &media_object] {
            assert!(path.exists(), "{} must survive", path.display());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wipe_failed_unlock_still_runs_duress_shell_erase() {
        let dir = temp_dir("wipe-failed-shell-erase");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-wipe-failed-refresh").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        std::fs::remove_file(dir.join(KEYSTORE_FILE)).unwrap();
        std::fs::create_dir(dir.join(KEYSTORE_FILE)).unwrap();
        let session = inner.session().expect("session");
        assert_eq!(
            session
                .erase_vault_credentials()
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(session.wipe_failed());

        let error = inner.unlock(PASSWORD).expect_err("wipe_failed must fail closed");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!db.exists(), "the duress shell erase still removes messages DB");
        assert!(!settings.exists(), "the duress shell erase still removes settings");
        assert!(tokens.load().expect("token load").is_none());
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 1);
        assert!(
            inner.erase_failed.load(Ordering::SeqCst),
            "the undeletable keystore directory keeps the erase latch set"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cold_start_wipe_pending_with_live_keystore_residual_cleanup_finishes_erase() {
        let dir = temp_dir("cold-start-wipe-pending-residual");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        let keystore = write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let wipe_pending = write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let media_object = write_file(
            &dir.join(MEDIA_OBJECTS_DIR).join("sent").join("media.ct"),
            &[4],
        );
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-cold-start-refresh").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        assert_eq!(
            inner
                .vault_status()
                .expect_err("a wipe marker beside a live keystore must not load")
                .code,
            ErrorCode::Internal
        );
        inner.cleanup_residual_account_data();

        assert!(!keystore.exists());
        assert!(!wipe_pending.exists());
        for path in [&db, &settings, &media_object] {
            assert!(!path.exists(), "{} must be gone", path.display());
        }
        assert!(!dir.join(MEDIA_OBJECTS_DIR).exists());
        assert!(tokens.load().expect("token load").is_none());
        assert!(inner.webview_clear_calls.load(Ordering::SeqCst) >= 1);
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_requires_webview_clear_before_releasing_latch() {
        let dir = temp_dir("residual-webview-fail");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        seed_legacy_webview_pending(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.fail_webview_clear.store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();
        assert!(!db.exists(), "other residual files are still removed");
        assert!(!settings.exists());
        assert!(inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.webview_clear_only_hold.load(Ordering::SeqCst));
        assert_eq!(
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "vault creation stays blocked until the WebView clear succeeds"
        );
        assert!(!inner.finish_pending_webview_clear());
        assert!(inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));

        inner.fail_webview_clear.store(false, Ordering::SeqCst);
        assert!(inner.finish_pending_webview_clear());
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "logical WebView clear releases creation while physical scrub waits for cold start"
        );
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault creation is released after WebView clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn seed_legacy_webview_pending(dir: &Path) {
        assert!(write_webview_clear_pending_at(
            &dir.join(WEBVIEW_CLEAR_PENDING_FILE)
        ));
    }

    fn seed_disk_scrub_state(dir: &Path, state: WebviewDiskScrubState) {
        assert!(write_webview_disk_scrub_state_at(
            &dir.join(WEBVIEW_DISK_SCRUB_FILE),
            state,
        ));
    }

    fn disk_scrub_state_in(dir: &Path) -> WebviewDiskScrubState {
        webview_disk_scrub_state_at(&dir.join(WEBVIEW_DISK_SCRUB_FILE))
    }

    #[test]
    fn webview_disk_scrub_fresh_missing_keystore_without_evidence_is_na() {
        let dir = temp_dir("disk-scrub-fresh-missing");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        inner
            .test_webview_clear_without_app
            .store(false, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            0,
            "fresh missing without evidence must not invoke WebView clear"
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert!(inner.ensure_erase_settled().is_ok());
        assert!(inner.settings_store().is_ok());
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("same Core can import on the first fresh start");
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-fresh-zero");
        let keystore = write_file(&dir.join(KEYSTORE_FILE), &[]);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.fail_webview_clear.store(true, Ordering::SeqCst);
        inner
            .test_webview_clear_without_app
            .store(false, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert!(!keystore.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert!(inner.ensure_erase_settled().is_ok());
        assert!(inner.settings_store().is_ok());
        let preview = inner.begin_preview().expect("preview");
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
            .expect("same Core can commit on the first fresh start");
        assert!(!address.address.is_empty());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-fresh-restart");
        let (first, _clock, _events) = test_core_ports(dir.clone());
        first.fail_webview_clear.store(true, Ordering::SeqCst);
        first
            .test_webview_clear_without_app
            .store(false, Ordering::SeqCst);
        first.cleanup_residual_account_data();
        assert!(!first.erase_failed.load(Ordering::SeqCst));
        drop(first);
        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.fail_webview_clear.store(true, Ordering::SeqCst);
        restarted
            .test_webview_clear_without_app
            .store(false, Ordering::SeqCst);
        restarted.cleanup_residual_account_data();
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!restarted.webview_clear_pending());
        assert_eq!(restarted.webview_clear_calls.load(Ordering::SeqCst), 0);
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_legacy_accepted_pending_migrates_and_finishes() {
        let dir = temp_dir("disk-scrub-legacy-accepted");
        let marker = AccountDeleteMarker::Accepted {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            task_id: "task-disk".into(),
            accepted_at: 7,
        };
        write_marker_file(&dir, None, 4409);
        seed_legacy_webview_pending(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&marker)
            .expect("accepted marker");

        inner.cleanup_residual_account_data();

        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "legacy pending with a destroyed keystore creates the disk obligation"
        );
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing,
            "logical cleanup removes the account marker before exposing JS/disk state"
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        drop(inner);

        // Next cold start: Kotlin has physically scrubbed and written Success.
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();

        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_live_and_corrupt_evidence_do_not_migrate() {
        let dir = temp_dir("disk-scrub-live-stale");
        let keystore = write_file(&dir.join(KEYSTORE_FILE), b"not-empty");
        write_marker_file(&dir, None, 4409);
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Armed);
        let marker = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&marker)
            .expect("intent marker");

        inner.cleanup_residual_account_data();

        assert!(keystore.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));

        let suspicious_dir = temp_dir("disk-scrub-suspicious");
        let suspicious_keystore = write_file(&suspicious_dir.join(KEYSTORE_FILE), b"live");
        let account_path = suspicious_dir.join(ACCOUNT_DELETE_MARKER_FILE);
        std::fs::create_dir(&account_path).unwrap();
        write_marker_file(&suspicious_dir, None, 4409);
        seed_legacy_webview_pending(&suspicious_dir);
        seed_disk_scrub_state(&suspicious_dir, WebviewDiskScrubState::Armed);
        let (suspicious, _clock, _events) = test_core_ports(suspicious_dir.clone());

        suspicious.cleanup_residual_account_data();

        assert!(suspicious_keystore.exists());
        assert!(account_path.is_dir());
        assert!(invalidation_marker_path_for(&suspicious_dir).exists());
        assert!(suspicious.webview_clear_pending());
        assert_eq!(
            disk_scrub_state_in(&suspicious_dir),
            WebviewDiskScrubState::Armed,
            "corrupt evidence must not be promoted or deleted by migration"
        );
        assert!(suspicious.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&suspicious_dir);
    }

    #[test]
    fn webview_disk_scrub_wipe_and_suspicious_create_required() {
        for variant in ["wipe", "suspicious"] {
            let dir = temp_dir(&format!("disk-scrub-{variant}-migration"));
            if variant == "wipe" {
                let keystore = dir.join(KEYSTORE_FILE);
                write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
            } else {
                std::fs::create_dir(dir.join(ACCOUNT_DELETE_MARKER_FILE)).unwrap();
            }
            let (inner, _clock, _events) = test_core_ports(dir.clone());

            inner.cleanup_residual_account_data();

            assert_eq!(
                disk_scrub_state_in(&dir),
                WebviewDiskScrubState::Required,
                "{variant}: real erase evidence migrates after strict keystore destruction"
            );
            assert!(!inner.erase_failed.load(Ordering::SeqCst));
            assert!(!inner.gate.erase_latched());
            if variant == "suspicious" {
                assert!(!dir.join(ACCOUNT_DELETE_MARKER_FILE).exists());
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn webview_disk_scrub_finish_logical_success_and_order() {
        let dir = temp_dir("disk-scrub-finish-required");
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.webview_clear_only_hold.store(true, Ordering::SeqCst);
        inner.erase_failed.store(true, Ordering::SeqCst);

        assert!(inner.finish_pending_webview_clear());
        assert!(!inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-finish-disk-order");
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.webview_clear_only_hold.store(true, Ordering::SeqCst);
        inner
            .fail_remove_webview_disk_scrub
            .store(true, Ordering::SeqCst);
        assert!(!inner.finish_pending_webview_clear());
        assert!(inner.webview_clear_pending(), "JS marker survives disk removal failure");
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Success);

        inner
            .fail_remove_webview_disk_scrub
            .store(false, Ordering::SeqCst);
        assert!(inner.finish_pending_webview_clear());
        assert!(!inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-finish-invalid");
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        write_file(&dir.join(WEBVIEW_DISK_SCRUB_FILE), b"corrupt");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.webview_clear_only_hold.store(true, Ordering::SeqCst);
        inner.erase_failed.store(true, Ordering::SeqCst);
        assert!(!inner.finish_pending_webview_clear());
        assert!(inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Invalid);
        assert_eq!(
            std::fs::read(dir.join(WEBVIEW_DISK_SCRUB_FILE)).unwrap(),
            b"corrupt"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_explicit_erase_keeps_required() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-explicit-erase");

        inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect("same-process erase succeeds with logical WebView clear");

        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_same_process_local_and_confirmed_keep_required() {
        for variant in ["local", "confirmed"] {
            let (dir, inner, _clock, _events) =
                imported_core(&format!("disk-scrub-same-process-{variant}"));
            if variant == "confirmed" {
                let address = inner
                    .session()
                    .expect("session")
                    .chat_address()
                    .expect("address");
                inner
                    .write_account_delete_marker(&AccountDeleteMarker::Confirmed {
                        address,
                        nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
                        task_id: Some("task-disk".into()),
                        accepted_at: 10,
                        updated_at: 20,
                        completed_at: Some(30),
                    })
                    .expect("confirmed marker");
            }
            let outcome = inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: variant == "confirmed",
                })
                .expect("same-process erase");
            assert!(matches!(outcome, AccountDeleteOutcome::Local(_)), "{variant}");
            assert!(!dir.join(KEYSTORE_FILE).exists(), "{variant}");
            assert_eq!(
                disk_scrub_state_in(&dir),
                WebviewDiskScrubState::Required,
                "{variant}: required marker stays for the next cold start"
            );
            assert!(!inner.webview_clear_pending(), "{variant}");
            assert!(!inner.erase_failed.load(Ordering::SeqCst), "{variant}");
            assert!(!inner.gate.erase_latched(), "{variant}");
            assert_eq!(
                inner.vault_status().expect("status").state,
                VaultState::Uninitialized,
                "{variant}: back to onboarding"
            );
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .expect("same-process next step is allowed");
            assert_eq!(
                disk_scrub_state_in(&dir),
                WebviewDiskScrubState::Required,
                "{variant}: new vault creation does not delete the disk obligation"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn webview_disk_scrub_live_required_is_preserved_and_success_is_cleaned() {
        let dir = temp_dir("disk-scrub-live-required");
        let keystore = write_file(&dir.join(KEYSTORE_FILE), b"new-vault");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.cleanup_residual_account_data();
        assert!(keystore.exists());
        assert!(db.exists(), "live-vault cleanup must not remove the core DB");
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);
        drop(inner);

        let dir = temp_dir("disk-scrub-live-success");
        let keystore = write_file(&dir.join(KEYSTORE_FILE), b"new-vault");
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner.cleanup_residual_account_data();
        assert!(keystore.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_required_survives_failed_second_erase_before_keystore_wipe() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-second-erase-fail");
        inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect("first erase");
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("same-process new vault");
        let keystore = dir.join(KEYSTORE_FILE);
        assert!(keystore.exists());
        inner
            .fail_erase_vault_credentials
            .store(true, Ordering::SeqCst);

        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("second erase fails before keystore wipe");

        assert_eq!(error.code, ErrorCode::Internal);
        assert!(keystore.exists(), "pre-destroy failure keeps the live keystore");
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "second erase must not downgrade the first erase obligation"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.gate.erase_latched());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();

        assert!(keystore.exists());
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "restart keeps Required for the live new vault"
        );
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_wipe_pending_with_intent_migrates_without_js_pending() {
        for marker in [
            AccountDeleteMarker::Intent {
                address: "addr-test".into(),
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            },
            AccountDeleteMarker::Accepted {
                address: "addr-test".into(),
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
                task_id: "task-wipe".into(),
                accepted_at: 8,
            },
            AccountDeleteMarker::LegacyIntent,
            AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task-wipe".into(),
                accepted_at: 9,
            },
        ] {
            let dir = temp_dir("disk-scrub-wipe-intent-destroyed");
            let keystore = dir.join(KEYSTORE_FILE);
            write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
            let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
            write_marker_file(&dir, None, 4409);
            let (inner, _clock, _events) = test_core_ports(dir.clone());
            inner
                .write_account_delete_marker(&marker)
                .expect("account marker");

            inner.cleanup_residual_account_data();

            assert!(!keystore.exists());
            assert!(!with_suffix(&keystore, ".wipe-pending").exists());
            assert!(!db.exists());
            assert!(!inner.webview_clear_pending());
            assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Missing
            );
            assert!(!inner.erase_failed.load(Ordering::SeqCst));
            assert!(!inner.gate.erase_latched());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn webview_disk_scrub_live_wipe_pending_preserves_markers_until_retry() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-live-wipe");
        let keystore = dir.join(KEYSTORE_FILE);
        let wipe_pending = write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        write_marker_file(&dir, None, 4409);
        let intent = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        inner
            .write_account_delete_marker(&intent)
            .expect("intent marker");
        inner.fail_erase_vault_credentials.store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert!(keystore.exists(), "failed wipe keeps the live keystore");
        assert!(wipe_pending.exists());
        assert!(db.exists(), "failed wipe returns before the cleanup sweep");
        assert!(inner.webview_clear_pending(), "real JS marker is not stale-cleaned");
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "failed wipe retry must not downgrade Required to Armed"
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(intent)
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));

        inner.fail_erase_vault_credentials.store(false, Ordering::SeqCst);
        inner.cleanup_residual_account_data();

        assert!(!keystore.exists());
        assert!(!wipe_pending.exists());
        assert!(!db.exists());
        assert!(!inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_strict_destroyed_success_continuation() {
        for variant in ["missing", "zero"] {
            let dir = temp_dir(&format!("disk-scrub-destroyed-success-{variant}"));
            let keystore = if variant == "zero" {
                write_file(&dir.join(KEYSTORE_FILE), &[])
            } else {
                dir.join(KEYSTORE_FILE)
            };
            let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
            seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
            let (inner, _clock, _events) = test_core_ports(dir.clone());

            inner.cleanup_residual_account_data();

            assert!(!keystore.exists(), "{variant}");
            assert!(!db.exists(), "{variant}");
            assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
            assert!(!inner.webview_clear_pending());
            assert!(!inner.erase_failed.load(Ordering::SeqCst));
            assert!(!inner.gate.erase_latched());
            assert!(inner.webview_clear_calls.load(Ordering::SeqCst) >= 1);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn webview_disk_scrub_account_marker_failure_preserves_evidence_and_recovers() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-account-fail");
        let marker = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        inner
            .write_account_delete_marker(&marker)
            .expect("intent marker");
        write_marker_file(&dir, None, 4409);
        inner
            .fail_remove_account_delete_marker
            .store(true, Ordering::SeqCst);

        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("account marker removal failure fails closed");

        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "account marker failure preserves the 4409 marker too"
        );
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.gate.erase_latched());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(
            !invalidation_marker_path_for(&dir).exists(),
            "restart clears both account and 4409 markers after recovery"
        );
        assert!(!restarted.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_cleanup_and_finish_preserve_4409_on_account_failure() {
        let dir = temp_dir("disk-scrub-cleanup-account-order");
        write_marker_file(&dir, None, 4409);
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        let marker = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&marker)
            .expect("intent marker");
        inner
            .fail_remove_account_delete_marker
            .store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.gate.erase_latched());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-finish-account-order");
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Required);
        let invalidation_dir = invalidation_marker_path_for(&dir);
        std::fs::create_dir(&invalidation_dir).unwrap();
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: "addr-test".into(),
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("intent marker");
        inner.webview_clear_only_hold.store(true, Ordering::SeqCst);
        inner.erase_failed.store(true, Ordering::SeqCst);

        assert!(!inner.finish_pending_webview_clear());

        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing,
            "finish removes the account marker first"
        );
        assert!(invalidation_dir.is_dir(), "4409 removal failure preserves it");
        assert!(inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Required);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_disk_marker_removed_before_js_pending() {
        let dir = temp_dir("disk-scrub-delete-order");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        seed_legacy_webview_pending(&dir);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .fail_remove_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert!(!db.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Success);
        assert!(
            inner.webview_clear_pending(),
            "JS pending survives a failed disk-marker removal"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.gate.erase_latched());
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_invalid_markers_never_promote_or_delete() {
        for variant in ["empty", "corrupt", "symlink", "directory"] {
            let dir = temp_dir(&format!("disk-scrub-invalid-{variant}"));
            let marker = dir.join(WEBVIEW_DISK_SCRUB_FILE);
            let target = dir.join("marker-target");
            match variant {
                "empty" => {
                    write_file(&marker, b"");
                }
                "corrupt" => {
                    write_file(&marker, b"not-a-state");
                }
                "symlink" => {
                    write_file(&target, b"required");
                    std::os::unix::fs::symlink(&target, &marker).unwrap();
                }
                "directory" => {
                    std::fs::create_dir(&marker).unwrap();
                    write_file(&marker.join("child"), b"keep");
                }
                _ => unreachable!(),
            }
            let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
            seed_legacy_webview_pending(&dir);
            let (inner, _clock, _events) = test_core_ports(dir.clone());

            inner.cleanup_residual_account_data();

            assert!(db.exists(), "{variant}: nothing is deleted");
            assert!(inner.webview_clear_pending(), "{variant}");
            assert_eq!(
                webview_disk_scrub_state_at(&marker),
                WebviewDiskScrubState::Invalid,
                "{variant}"
            );
            assert!(inner.erase_failed.load(Ordering::SeqCst), "{variant}");
            assert!(
                !inner.advance_webview_disk_scrub_for_destroyed_keystore(),
                "{variant}: invalid marker is never promoted"
            );
            assert_eq!(
                webview_disk_scrub_state_at(&marker),
                WebviewDiskScrubState::Invalid,
                "{variant}: marker shape/content preserved"
            );
            match variant {
                "symlink" => {
                    assert!(std::fs::symlink_metadata(&marker)
                        .unwrap()
                        .file_type()
                        .is_symlink());
                    assert_eq!(std::fs::read(&target).unwrap(), b"required");
                }
                "directory" => {
                    assert!(marker.is_dir());
                    assert_eq!(std::fs::read(marker.join("child")).unwrap(), b"keep");
                }
                "empty" => assert_eq!(std::fs::read(&marker).unwrap(), b""),
                _ => assert_eq!(std::fs::read(&marker).unwrap(), b"not-a-state"),
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn webview_disk_scrub_arm_failure_does_not_destroy_credentials_or_data() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-arm-fail-erase");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("failed disk arm aborts the erase");

        assert_eq!(error.code, ErrorCode::Internal);
        assert!(dir.join(KEYSTORE_FILE).exists());
        assert!(db.exists());
        assert!(settings.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!inner.webview_clear_pending());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("disk-scrub-arm-fail-cleanup");
        let keystore = dir.join(KEYSTORE_FILE);
        let wipe_pending = write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        seed_legacy_webview_pending(&dir);
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert!(keystore.exists());
        assert!(wipe_pending.exists());
        assert!(db.exists());
        assert!(inner.webview_clear_pending());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("disk-scrub-arm-preserve");
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);
        for state in [
            WebviewDiskScrubState::Armed,
            WebviewDiskScrubState::Required,
            WebviewDiskScrubState::Failed,
        ] {
            seed_disk_scrub_state(&dir, state);
            assert!(
                inner.arm_webview_disk_scrub_before_keystore_wipe(),
                "{state:?}: existing live obligation is preserved without rewriting"
            );
            assert_eq!(disk_scrub_state_in(&dir), state);
        }
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        assert!(
            !inner.arm_webview_disk_scrub_before_keystore_wipe(),
            "Success on a live keystore still needs to write Armed"
        );
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Success
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_erase_advance_failure_preserves_armed_and_recovers() {
        let (dir, inner, _clock, _events) = imported_core("disk-scrub-erase-advance-fail");
        let marker = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        inner
            .write_account_delete_marker(&marker)
            .expect("intent marker");
        write_marker_file(&dir, None, 4409);
        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Armed);
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        let error = inner
            .erase_local_data(EraseReason::AccountDelete)
            .expect_err("failed Required write after keystore destruction fails closed");

        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            !dir.join(KEYSTORE_FILE).exists(),
            "the wipe destroyed the keystore before advance failed"
        );
        assert!(
            !db.exists(),
            "the erase reached the deletion sweep after arm and wipe"
        );
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Armed,
            "failed Required write leaves the durable Armed obligation intact"
        );
        assert!(
            inner.webview_clear_pending(),
            "JS pending survives the disk-scrub write failure"
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker),
            "account delete evidence survives"
        );
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "4409 marker survives"
        );
        assert!(inner.webview_clear_calls.load(Ordering::SeqCst) >= 1);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(
            inner.gate.erase_latched(),
            "storage latch stays set until cold-start recovery"
        );
        assert_eq!(
            inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal,
            "same-process vault creation stays blocked"
        );
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();

        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required,
            "cold-start recovery promotes Armed to Required"
        );
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!restarted.webview_clear_pending());
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        drop(restarted);

        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        let (after_scrub, _clock, _events) = test_core_ports(dir.clone());
        after_scrub.cleanup_residual_account_data();

        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!after_scrub.webview_clear_pending());
        assert!(!after_scrub.erase_failed.load(Ordering::SeqCst));
        assert!(!after_scrub.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_advance_failure_preserves_legacy_and_suspicious_evidence() {
        let dir = temp_dir("disk-scrub-advance-fail-legacy");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let marker = AccountDeleteMarker::Accepted {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            task_id: "task-advance-fail".into(),
            accepted_at: 10,
        };
        write_marker_file(&dir, None, 4409);
        seed_legacy_webview_pending(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&marker)
            .expect("accepted marker");
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(
            inner.webview_clear_pending(),
            "legacy JS pending survives a failed Required write"
        );
        assert!(dir.join(WEBVIEW_CLEAR_PENDING_FILE).is_file());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker),
            "account delete evidence survives"
        );
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "4409 marker survives"
        );
        assert!(db.exists(), "residual sweep must not start");
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            0,
            "failed Required write must not reach WebView clear"
        );
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();

        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required
        );
        assert!(!restarted.webview_clear_pending());
        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!db.exists());
        assert!(restarted.webview_clear_calls.load(Ordering::SeqCst) >= 1);
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        drop(restarted);

        seed_disk_scrub_state(&dir, WebviewDiskScrubState::Success);
        let (after_scrub, _clock, _events) = test_core_ports(dir.clone());
        after_scrub.cleanup_residual_account_data();
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(!after_scrub.webview_clear_pending());
        assert!(!after_scrub.erase_failed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("disk-scrub-advance-fail-suspicious");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let account_path = dir.join(ACCOUNT_DELETE_MARKER_FILE);
        std::fs::create_dir(&account_path).unwrap();
        write_marker_file(&dir, None, 4409);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        inner.cleanup_residual_account_data();

        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(account_path.is_dir());
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "4409 marker survives"
        );
        assert!(db.exists(), "residual sweep must not start");
        assert!(settings.exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(
            inner.webview_clear_pending(),
            "JS pending written before the failed Required write survives"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            0,
            "failed Required write must not reach WebView clear"
        );
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        drop(inner);

        let (restarted, _clock, _events) = test_core_ports(dir.clone());
        restarted.cleanup_residual_account_data();

        assert_eq!(
            restarted.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "suspicious no-keystore recovery still preserves 4409"
        );
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required
        );
        assert!(!restarted.webview_clear_pending());
        assert!(!db.exists());
        assert!(!settings.exists());
        assert!(restarted.webview_clear_calls.load(Ordering::SeqCst) >= 1);
        assert!(!restarted.erase_failed.load(Ordering::SeqCst));
        assert!(!restarted.gate.erase_latched());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_disk_scrub_finish_advance_failure_stays_fail_closed() {
        let dir = temp_dir("disk-scrub-finish-advance-fail");
        let marker = AccountDeleteMarker::Intent {
            address: "addr-test".into(),
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        write_marker_file(&dir, None, 4409);
        seed_legacy_webview_pending(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        inner
            .write_account_delete_marker(&marker)
            .expect("intent marker");
        inner.webview_clear_only_hold.store(true, Ordering::SeqCst);
        inner
            .fail_write_webview_disk_scrub
            .store(true, Ordering::SeqCst);

        assert!(!inner.finish_pending_webview_clear());

        assert!(
            inner.webview_clear_calls.load(Ordering::SeqCst) >= 1,
            "WebView clear may run before the obligation check"
        );
        assert!(inner.webview_clear_pending(), "JS pending survives");
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker),
            "account delete evidence survives"
        );
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(disk_scrub_state_in(&dir), WebviewDiskScrubState::Missing);
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(inner.webview_clear_only_hold.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());

        inner
            .fail_write_webview_disk_scrub
            .store(false, Ordering::SeqCst);
        assert!(inner.finish_pending_webview_clear());

        assert!(!inner.webview_clear_pending());
        assert_eq!(
            disk_scrub_state_in(&dir),
            WebviewDiskScrubState::Required
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.webview_clear_only_hold.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn cold_start_wipe_pending_residual_wipe_failure_then_unlock_runs_duress_shell_erase() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("cold-start-wipe-pending-fail");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        let keystore = write_file(&dir.join(KEYSTORE_FILE), &vault.to_bytes().unwrap());
        let wipe_pending = write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-cold-start-fail-refresh").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        std::fs::set_permissions(&keystore, std::fs::Permissions::from_mode(0o400))
            .expect("read-only keystore");
        std::fs::set_permissions(&wipe_pending, std::fs::Permissions::from_mode(0o400))
            .expect("read-only wipe marker");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500))
            .expect("read-only app dir");
        let enforced = std::fs::write(dir.join("probe.tmp"), b"x").is_err();
        assert!(
            enforced,
            "the read-only app dir must block writes to enforce the residual wipe failure"
        );
        inner.cleanup_residual_account_data();
        assert!(
            inner.session().expect("session").wipe_failed(),
            "a failed residual credential wipe latches kernel wipe_failed"
        );
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        assert!(keystore.exists());
        assert!(
            db.exists(),
            "a failed residual retry returns before the shell cleanup sweep"
        );
        assert!(tokens.load().expect("token load").is_some());
        assert_eq!(inner.webview_clear_calls.load(Ordering::SeqCst), 0);

        let error = inner.unlock(PASSWORD).expect_err("wipe_failed fails closed");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            tokens.load().expect("token load").is_none(),
            "had_vault && wipe_failed enters the duress shell erase"
        );
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            1,
            "the duress shell erase reaches the WebView clear"
        );
        assert!(
            db.exists(),
            "the read-only app dir blocks file deletion in this fixture"
        );
        assert!(settings.exists());
        assert!(inner.erase_failed.load(Ordering::SeqCst));
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .expect("restore app dir");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_continues_past_a_zero_length_keystore() {
        let dir = temp_dir("residual-empty-keystore");
        let keystore = write_file(&dir.join(KEYSTORE_FILE), b"");
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        let wal = write_file(&with_suffix(&db, "-wal"), &[2]);
        let shm = write_file(&with_suffix(&db, "-shm"), &[3]);
        let settings = write_file(&dir.join(SETTINGS_FILE), b"{}");
        let media_object = write_file(
            &dir.join(MEDIA_OBJECTS_DIR).join("sent").join("media.ct"),
            &[4],
        );
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let tokens = Arc::new(Nl2TokenStore::default());
        tokens.store("synthetic-residual-token").expect("seed token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        inner.cleanup_residual_account_data();
        assert!(!keystore.exists(), "the destroyed empty keystore is removed");
        for path in [&db, &wal, &shm, &settings, &media_object] {
            assert!(!path.exists(), "{} must be gone", path.display());
        }
        assert!(!dir.join(MEDIA_OBJECTS_DIR).exists());
        assert!(tokens.load().expect("token load").is_none());
        assert_eq!(
            inner.webview_clear_calls.load(Ordering::SeqCst),
            0,
            "fresh keystore without continuation evidence must not call WebView clear"
        );
        assert!(!inner.webview_clear_pending());
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(!inner.gate.erase_latched());
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("a new vault can be created after residual cleanup");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn commit_and_import_serialize_with_erase_ops() {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let dir = temp_dir("import-serializes-erase");
        let inner = Arc::new(test_core(dir.clone()));
        let guard = lock(&inner.erase_ops);
        let worker = Arc::clone(&inner);
        let handle = std::thread::spawn(move || {
            let _ = started_tx.send(());
            let result = worker.import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            });
            let _ = done_tx.send(result.map(|_| ()));
        });
        started_rx.recv().expect("worker started");
        assert!(
            done_rx.recv_timeout(Duration::from_millis(100)).is_err(),
            "import must wait for erase_ops"
        );
        drop(guard);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("import completes")
            .expect("import succeeds");
        handle.join().expect("worker joins");
        let _ = std::fs::remove_dir_all(&dir);

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let dir = temp_dir("commit-serializes-erase");
        let inner = Arc::new(test_core(dir.clone()));
        let preview = inner.begin_preview().expect("preview");
        let confirm = [0u8, 1, 2]
            .into_iter()
            .map(|index| keel_contracts::vault::MnemonicConfirmation {
                index,
                word: preview.words[usize::from(index)].clone(),
            })
            .collect();
        let guard = lock(&inner.erase_ops);
        let worker = Arc::clone(&inner);
        let handle = std::thread::spawn(move || {
            let _ = started_tx.send(());
            let result = worker.commit(VaultCommitRequest {
                confirm,
                password: PASSWORD.to_string(),
            });
            let _ = done_tx.send(result.map(|_| ()));
        });
        started_rx.recv().expect("worker started");
        assert!(
            done_rx.recv_timeout(Duration::from_millis(100)).is_err(),
            "commit must wait for erase_ops"
        );
        drop(guard);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("commit completes")
            .expect("commit succeeds");
        handle.join().expect("worker joins");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_join_error_stops_messaging_ws() {
        let (dir, inner, _clock, _events) = imported_core("delete-unlock-join-error");
        let inner = Arc::new(inner);
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address,
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("marker");
        let (shutdown, receiver) = watch::channel(false);
        let (wake, _wake_receiver) = watch::channel(0u64);
        let task = tauri::async_runtime::spawn(async {});
        *lock(&inner.ws) = Some(MessagingWs {
            shutdown,
            wake,
            _task: task,
        });
        inner
            .panic_account_delete_unlock_worker
            .store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let error = tauri::async_runtime::block_on(
            state.account_delete_unlock(PASSWORD.to_string()),
        )
        .expect_err("worker panic maps to INTERNAL");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            lock(&inner.ws).is_none(),
            "the join-error branch must stop the WS supervisor"
        );
        assert!(
            *receiver.borrow(),
            "the WS supervisor receives the shutdown signal"
        );
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Unlocked,
            "the failed worker must not mutate the vault"
        );
        drop(state);
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }


    fn clear_messaging_slot(inner: &CoreInner) {
        if let Some(old) = lock(&inner.messaging).take() {
            old.db().close();
            drop(old);
        }
    }

    #[test]
    fn account_delete_local_only_respects_marker_rules() {
        // Accepted / LegacyAccepted reject local-only without erasing.
        for legacy in [false, true] {
            let name = if legacy {
                "delete-local-legacy-accepted"
            } else {
                "delete-local-accepted"
            };
            let (dir, inner, _clock, _events) = imported_core(name);
            let marker = if legacy {
                AccountDeleteMarker::LegacyAccepted {
                    task_id: "task-1".into(),
                    accepted_at: 7,
                }
            } else {
                AccountDeleteMarker::Accepted {
                    address: inner
                        .session()
                        .expect("session")
                        .chat_address()
                        .expect("address"),
                    nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
                    task_id: "task-1".into(),
                    accepted_at: 7,
                }
            };
            inner.write_account_delete_marker(&marker).expect("marker");
            assert_eq!(
                inner
                    .account_delete_begin(AccountDeleteRequest {
                        password: PASSWORD.to_string(),
                        delete_server: false,
                    })
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput
            );
            assert!(dir.join(KEYSTORE_FILE).exists());
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(marker)
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // LegacyIntent and Confirmed are allowed explicit local-only erases.
        for (name, marker) in [
            ("delete-local-legacy-intent", AccountDeleteMarker::LegacyIntent),
            (
                "delete-local-confirmed",
                AccountDeleteMarker::Confirmed {
                    address: "addr".into(),
                    nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
                    task_id: None,
                    accepted_at: 7,
                    updated_at: 8,
                    completed_at: Some(9),
                },
            ),
        ] {
            let (dir, inner, _clock, _events) = imported_core(name);
            inner.write_account_delete_marker(&marker).expect("marker");
            let outcome = inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: false,
                })
                .expect("local-only erase");
            assert!(matches!(outcome, AccountDeleteOutcome::Local(_)));
            assert!(!dir.join(KEYSTORE_FILE).exists());
            assert_eq!(
                inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Missing
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // Suspicious stays fail-closed and untouched.
        let (dir, inner, _clock, _events) = imported_core("delete-local-suspicious");
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: false,
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(marker.is_dir());
        assert!(dir.join(KEYSTORE_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_legacy_markers_are_local_unconfirmed() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-legacy");
        let mock = Arc::new(MockHttp::new());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyIntent)
            .expect("legacy intent");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("legacy intent status");
        assert_eq!(response.phase, AccountDeletePhase::Unconfirmed);
        assert_eq!(response.task_id, None);
        assert_eq!(response.accepted_at, None);
        assert_eq!(response.updated_at, None);
        assert_eq!(response.completed_at, None);
        assert!(mock.requests().is_empty(), "legacy must not touch the network");
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent)
        );
        assert!(dir.join(KEYSTORE_FILE).exists());

        state
            .inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task".into(),
                accepted_at: 55,
            })
            .expect("legacy accepted");
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("legacy accepted status");
        assert_eq!(response.phase, AccountDeletePhase::Unconfirmed);
        assert_eq!(response.task_id.as_deref(), Some("legacy-task"));
        assert_eq!(response.accepted_at, Some(55));
        assert_eq!(response.updated_at, None);
        assert_eq!(response.completed_at, None);
        assert!(mock.requests().is_empty());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task".into(),
                accepted_at: 55,
            })
        );
        assert!(dir.join(KEYSTORE_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_polls_locked_without_service_and_preserves_marker() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-locked");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-9".into(),
                accepted_at: 7,
            })
            .expect("accepted");
        clear_messaging_slot(&inner);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        let mock = Arc::new(MockHttp::new());
        mock.push(
            200,
            br#"{"status":"pending","acceptedAt":10,"updatedAt":20}"#.to_vec(),
        );
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("status while locked");
        assert_eq!(response.phase, AccountDeletePhase::Pending);
        assert_eq!(response.task_id.as_deref(), Some("task-9"));
        assert_eq!(response.accepted_at, Some(10));
        assert_eq!(response.updated_at, Some(20));
        let requests = mock.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, HttpMethod::Post);
        assert!(requests[0].url.ends_with("/v1/account/delete/status"));
        assert!(requests[0].bearer.is_none());
        let body = String::from_utf8(requests[0].body.clone().unwrap_or_default()).unwrap();
        assert!(body.contains(&address));
        assert!(body.contains(&nonce));
        assert!(body.contains("\"address\""));
        assert!(body.contains("\"nonce\""));
        assert_eq!(lock(&state.inner.open_ready_boundaries).len(), boundaries_before);
        assert!(lock(&state.inner.messaging).is_none());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address,
                nonce,
                task_id: "task-9".into(),
                accepted_at: 7,
            })
        );
        assert!(dir.join(KEYSTORE_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_done_writes_confirmed_erases_and_clears_both_markers() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-done");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-9".into(),
                accepted_at: 7,
            })
            .expect("accepted");
        write_marker_file(&dir, None, 4409);
        write_file(&dir.join(SETTINGS_FILE), br#"{"theme":"dark"}"#);
        clear_messaging_slot(&inner);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        let mock = Arc::new(MockHttp::new());
        mock.push(
            200,
            br#"{"status":"done","acceptedAt":10,"updatedAt":20,"completedAt":30}"#.to_vec(),
        );
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("status done");
        assert_eq!(response.phase, AccountDeletePhase::Done);
        assert_eq!(response.task_id.as_deref(), Some("task-9"));
        assert_eq!(response.accepted_at, Some(10));
        assert_eq!(response.updated_at, Some(20));
        assert_eq!(response.completed_at, Some(30));
        assert_eq!(mock.requests().len(), 1);
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert!(!dir.join(MESSAGES_DB_FILE).exists());
        assert!(!dir.join(SETTINGS_FILE).exists());
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(
            state.inner.onboarding_secure.load(Ordering::SeqCst),
            "server-confirmed delete returns to onboarding under FLAG_SECURE"
        );
        assert!(state.inner.secure.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_done_from_intent_uses_optional_task_id() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-intent-done");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce: nonce.clone(),
            })
            .expect("intent");
        clear_messaging_slot(&inner);
        let mock = Arc::new(MockHttp::new());
        mock.push(
            200,
            br#"{"status":"done","acceptedAt":10,"updatedAt":20}"#.to_vec(),
        );
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("intent done");
        assert_eq!(response.phase, AccountDeletePhase::Done);
        assert_eq!(response.task_id, None);
        assert_eq!(response.accepted_at, Some(10));
        assert_eq!(response.updated_at, Some(20));
        assert_eq!(response.completed_at, None);
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_confirmed_failure_keeps_markers_and_retries_locally() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-confirmed-retry");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Confirmed {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: Some("task-9".into()),
                accepted_at: 10,
                updated_at: 20,
                completed_at: Some(30),
            })
            .expect("confirmed");
        write_marker_file(&dir, None, 4409);
        clear_messaging_slot(&inner);
        // Force the local erase to fail after the keystore wipe by making the
        // database path an unremovable non-empty directory.
        let db = dir.join(MESSAGES_DB_FILE);
        let _ = std::fs::remove_file(&db);
        std::fs::create_dir(&db).unwrap();
        write_file(&db.join("blocker.bin"), b"x");
        let mock = Arc::new(MockHttp::new());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let error = tauri::async_runtime::block_on(state.account_delete_status())
            .expect_err("erase failure");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(matches!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Confirmed { .. })
        ));
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "failed erase keeps both markers"
        );
        assert!(
            state.inner.webview_clear_pending(),
            "failed erase keeps the WebView-clear pending marker"
        );
        assert!(mock.requests().is_empty(), "no server poll for Confirmed");

        std::fs::remove_dir_all(&db).unwrap();
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("local retry succeeds");
        assert_eq!(response.phase, AccountDeletePhase::Done);
        assert_eq!(response.task_id.as_deref(), Some("task-9"));
        assert_eq!(response.accepted_at, Some(10));
        assert_eq!(response.updated_at, Some(20));
        assert_eq!(response.completed_at, Some(30));
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(!state.inner.webview_clear_pending());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(mock.requests().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_under_4409_gate_uses_marker_guard_and_direct_begin() {
        // Valid marker + unlocked vault + 4409 gate: allowed, no service/DB/WS.
        let (dir, inner, _clock, _events) = imported_core("delete-gate-direct-begin");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce: nonce.clone(),
            })
            .expect("intent");
        write_marker_file(&dir, None, 4409);
        clear_messaging_slot(&inner);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.guard_account_delete().is_ok());
        let outcome = state
            .inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("direct preflight");
        match outcome {
            AccountDeleteOutcome::Direct {
                address: out_address,
                nonce: out_nonce,
            } => {
                assert_eq!(out_address, address);
                assert_eq!(out_nonce, nonce);
            }
            other => panic!("expected Direct under 4409, got {other:?}"),
        }
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(lock(&state.inner.messaging).is_none());
        assert!(!state.inner.session().expect("session").network_enabled());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce: nonce.clone(),
            })
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Missing marker under 4409: FORBIDDEN.
        let (dir, inner, _clock, _events) = imported_core("delete-gate-missing");
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_account_delete().unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state
                .inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Locked vault + valid marker under 4409: VAULT_LOCKED.
        let (dir, inner, _clock, _events) = imported_core("delete-gate-locked");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address,
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("intent");
        write_marker_file(&dir, None, 4409);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_account_delete().unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            state
                .inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::VaultLocked
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Suspicious marker under 4409: INTERNAL, marker untouched.
        let (dir, inner, _clock, _events) = imported_core("delete-gate-suspicious");
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_account_delete().unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(marker.is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_under_4409_rejects_duress_and_resumes_with_normal_password() {
        let (dir, inner, _clock, _events) = imported_core("delete-unlock-4409");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS_PASSWORD.to_string(),
            })
            .expect("duress");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        let marker = AccountDeleteMarker::Intent {
            address: address.clone(),
            nonce: nonce.clone(),
        };
        inner
            .write_account_delete_marker(&marker)
            .expect("intent");
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        clear_messaging_slot(&inner);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let keystore = dir.join(KEYSTORE_FILE);
        let wipe_pending = with_suffix(&keystore, ".wipe-pending");
        assert!(keystore.exists());
        assert!(!wipe_pending.exists());
        let state = CoreState {
            inner: Arc::new(inner),
        };

        let error = tauri::async_runtime::block_on(
            state.account_delete_unlock(DURESS_PASSWORD.to_string()),
        )
        .expect_err("duress must not unlock");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        assert!(keystore.exists(), "duress must never erase");
        assert!(!wipe_pending.exists(), "duress must not start a wipe");
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker.clone())
        );
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(lock(&state.inner.messaging).is_none());
        assert!(lock(&state.inner.ws).is_none());
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(!state.inner.session().expect("session").network_enabled());

        let error = tauri::async_runtime::block_on(
            state.account_delete_unlock("wrong-password".to_string()),
        )
        .expect_err("wrong password must fail");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        assert!(keystore.exists());
        assert!(!wipe_pending.exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker.clone())
        );

        let status = tauri::async_runtime::block_on(
            state.account_delete_unlock(PASSWORD.to_string()),
        )
        .expect("normal password unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(status.duress_enabled, "duress credentials must survive");
        assert!(keystore.exists());
        assert!(!wipe_pending.exists());
        assert_eq!(
            state.inner.platform.clear_delivered_notifications_attempts(),
            0,
            "deletion unlock must not clear delivered notifications"
        );
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(state.inner.locked_secure.load(Ordering::SeqCst));
        assert!(state.inner.secure.load(Ordering::SeqCst));
        assert!(state.inner.fresh_unlock_proof_valid());
        assert!(!state.inner.session().expect("session").network_enabled());
        assert!(lock(&state.inner.messaging).is_none());
        assert!(lock(&state.inner.ws).is_none());
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(state.guard_account_delete().is_ok());
        let outcome = state
            .inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("direct preflight after unlock");
        match outcome {
            AccountDeleteOutcome::Direct {
                address: out_address,
                nonce: out_nonce,
            } => {
                assert_eq!(out_address, address);
                assert_eq!(out_nonce, nonce);
            }
            other => panic!("expected Direct under 4409, got {other:?}"),
        }
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_without_4409_unlocks_locked_vault_with_valid_marker() {
        let (dir, inner, _clock, _events) = imported_core("delete-unlock-no-gate");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS_PASSWORD.to_string(),
            })
            .expect("duress");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        let marker = AccountDeleteMarker::Intent {
            address,
            nonce,
        };
        inner
            .write_account_delete_marker(&marker)
            .expect("intent");
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        clear_messaging_slot(&inner);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let state = CoreState {
            inner: Arc::new(inner),
        };

        let error = tauri::async_runtime::block_on(
            state.account_delete_unlock(DURESS_PASSWORD.to_string()),
        )
        .expect_err("duress must not unlock");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        assert!(dir.join(KEYSTORE_FILE).exists());
        assert!(!with_suffix(&dir.join(KEYSTORE_FILE), ".wipe-pending").exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker.clone())
        );
        assert!(!invalidation_marker_path_for(&dir).exists());

        let status = tauri::async_runtime::block_on(
            state.account_delete_unlock(PASSWORD.to_string()),
        )
        .expect("normal password unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(status.duress_enabled);
        assert!(!with_suffix(&dir.join(KEYSTORE_FILE), ".wipe-pending").exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        assert!(!state.inner.locked_secure.load(Ordering::SeqCst));
        assert!(!state.inner.secure.load(Ordering::SeqCst));
        assert!(!state.inner.session().expect("session").network_enabled());
        assert!(lock(&state.inner.messaging).is_none());
        assert!(lock(&state.inner.ws).is_none());
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(state.guard_account_delete().is_ok());
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_requires_valid_marker_and_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("delete-unlock-missing");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_account_delete_unlock().unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            tauri::async_runtime::block_on(
                state.account_delete_unlock(PASSWORD.to_string())
            )
            .unwrap_err()
            .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("delete-unlock-suspicious");
        let marker_path = inner.account_delete_marker_path().expect("marker path");
        std::fs::create_dir(&marker_path).unwrap();
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_account_delete_unlock().unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(marker_path.is_dir());
        assert_eq!(
            tauri::async_runtime::block_on(
                state.account_delete_unlock(PASSWORD.to_string())
            )
            .unwrap_err()
            .code,
            ErrorCode::Internal
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(dir.join(KEYSTORE_FILE).exists());
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("delete-unlock-absent");
        let inner = test_core(dir.clone());
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: "addr-test".into(),
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("marker");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            tauri::async_runtime::block_on(
                state.account_delete_unlock(PASSWORD.to_string())
            )
            .unwrap_err()
            .code,
            ErrorCode::VaultUninitialized
        );
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Uninitialized
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_concurrent_lock_and_repeated_attempts_never_wipe() {
        for run in 0..4u32 {
            let (dir, inner, _clock, _events) =
                imported_core(&format!("delete-unlock-race-{run}"));
            inner
                .enable_duress(VaultEnableDuressRequest {
                    password: PASSWORD.to_string(),
                    duress_password: DURESS_PASSWORD.to_string(),
                })
                .expect("duress");
            let address = inner
                .session()
                .expect("session")
                .chat_address()
                .expect("address");
            let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
            let marker = AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce,
            };
            inner
                .write_account_delete_marker(&marker)
                .expect("intent");
            write_marker_file(&dir, Some(&account_tag(&address)), 4409);
            inner
                .lock_with_reason(VaultLockReason::Manual)
                .expect("lock");
            let state = CoreState {
                inner: Arc::new(inner),
            };

            let barrier = Barrier::new(2);
            std::thread::scope(|scope| {
                let barrier = &barrier;
                let unlock_state = state.clone();
                scope.spawn(move || {
                    barrier.wait();
                    let _ = tauri::async_runtime::block_on(
                        unlock_state.account_delete_unlock(PASSWORD.to_string()),
                    );
                });
                let lock_state = state.clone();
                scope.spawn(move || {
                    barrier.wait();
                    let _ = lock_state
                        .inner
                        .lock_with_reason(VaultLockReason::Manual);
                });
            });

            assert!(dir.join(KEYSTORE_FILE).exists(), "run {run}: never erased");
            assert!(
                !with_suffix(&dir.join(KEYSTORE_FILE), ".wipe-pending").exists(),
                "run {run}: no wipe was started"
            );
            assert_eq!(
                state.inner.read_account_delete_marker(),
                AccountDeleteMarkerState::Valid(marker.clone())
            );
            assert!(invalidation_marker_path_for(&dir).exists());
            assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
            let status = state.inner.vault_status().expect("status");
            assert!(matches!(
                status.state,
                VaultState::Locked | VaultState::Unlocked
            ));
            assert!(
                state.inner.locked_secure.load(Ordering::SeqCst),
                "run {run}: gate keeps the lock reason"
            );
            assert!(state.inner.secure.load(Ordering::SeqCst));
            if matches!(status.state, VaultState::Unlocked) {
                state
                    .inner
                    .lock_with_reason(VaultLockReason::Manual)
                    .expect("lock before repeated attempts");
            }

            for _ in 0..2 {
                let error = tauri::async_runtime::block_on(
                    state.account_delete_unlock(DURESS_PASSWORD.to_string()),
                )
                .expect_err("duress must fail");
                assert_eq!(error.code, ErrorCode::AuthFailed);
                assert!(dir.join(KEYSTORE_FILE).exists());
                assert_eq!(
                    state.inner.read_account_delete_marker(),
                    AccountDeleteMarkerState::Valid(marker.clone())
                );
                assert!(invalidation_marker_path_for(&dir).exists());
            }
            let status = tauri::async_runtime::block_on(
                state.account_delete_unlock(PASSWORD.to_string()),
            )
            .expect("normal unlock");
            assert_eq!(status.state, VaultState::Unlocked);
            assert!(dir.join(KEYSTORE_FILE).exists());
            drop(state);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn account_delete_unlock_rejects_duress_while_unlocked_without_locking_or_erasing() {
        let (dir, inner, _clock, events) = imported_core("delete-unlock-unlocked-duress");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS_PASSWORD.to_string(),
            })
            .expect("duress");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let marker = AccountDeleteMarker::Intent {
            address,
            nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
        };
        inner
            .write_account_delete_marker(&marker)
            .expect("intent");
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked
        );

        let error = tauri::async_runtime::block_on(
            state.account_delete_unlock(DURESS_PASSWORD.to_string()),
        )
        .expect_err("duress must fail");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert_eq!(
            state.inner.vault_status().expect("status").state,
            VaultState::Unlocked,
            "a rejected deletion unlock must leave an unlocked vault unlocked"
        );
        let keystore = dir.join(KEYSTORE_FILE);
        assert!(keystore.exists());
        assert!(!with_suffix(&keystore, ".wipe-pending").exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(marker)
        );
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(!state.inner.locked_secure.load(Ordering::SeqCst));
        assert!(!state.inner.soft_locked.load(Ordering::SeqCst));
        assert!(
            lock(&events.app_locked).is_empty(),
            "AUTH_FAILED must not emit app-locked"
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_unlock_is_registered_in_both_handlers() {
        let lib = include_str!("lib.rs");
        assert_eq!(
            lib.matches("commands::account_delete_unlock,").count(),
            2,
            "debug and release handlers must both register account_delete_unlock"
        );
        let commands = include_str!("commands.rs");
        assert!(commands.contains("pub async fn account_delete_unlock("));
    }

    #[test]
    fn message_reveal_is_registered_in_both_handlers() {
        let lib = include_str!("lib.rs");
        assert_eq!(
            lib.matches("commands::message_reveal,").count(),
            2,
            "debug and release handlers must both register message_reveal"
        );
        let commands = include_str!("commands.rs");
        assert!(commands.contains("pub async fn message_reveal("));
    }

    #[test]
    fn account_delete_direct_under_4409_submits_via_tls_without_service() {
        let (dir, inner, _clock, _events) = imported_core("delete-direct-tls");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address: address.clone(),
                nonce: nonce.clone(),
            })
            .expect("intent");
        write_marker_file(&dir, None, 4409);
        clear_messaging_slot(&inner);
        let tokens = Arc::new(MemoryTokenStore::new());
        let credential = RefreshCredential {
            token: Zeroizing::new("refresh-1".into()),
            address: address.clone(),
            refresh_expires_at: 4_000_000_000_000,
        };
        tokens.store(credential.encode().as_str()).expect("token");
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);
        let mock = Arc::new(MockHttp::new());
        let refresh_body = format!(
            "{{\"address\":\"{}\",\"accessToken\":\"access-1\",\"accessExpiresAt\":4000000000000,\"refreshToken\":\"refresh-2\",\"refreshExpiresAt\":4000000000000}}",
            address
        );
        mock.push(200, refresh_body.into_bytes());
        let challenge = base64url_encode(&[9u8; 32]);
        let challenge_body = format!(
            "{{\"challengeId\":\"ch-1\",\"challenge\":\"{}\",\"purpose\":\"delete\"}}",
            challenge
        );
        mock.push(200, challenge_body.into_bytes());
        let delete_body = format!(
            "{{\"taskId\":\"task-direct\",\"acceptedAt\":123,\"nonce\":\"{}\"}}",
            nonce
        );
        mock.push(200, delete_body.into_bytes());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete(
            AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            },
        ))
        .expect("direct delete acceptance");
        assert_eq!(response.task_id.as_deref(), Some("task-direct"));
        assert_eq!(response.accepted_at, Some(123));
        assert_eq!(response.already_accepted, None);
        assert_eq!(response.nonce.as_deref(), Some(nonce.as_str()));
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address,
                nonce: nonce.clone(),
                task_id: "task-direct".into(),
                accepted_at: 123,
            })
        );
        assert!(dir.join(KEYSTORE_FILE).exists(), "acceptance must not erase");
        assert!(invalidation_marker_path_for(&dir).exists());
        assert!(!state.inner.session().expect("session").network_enabled());
        assert!(lock(&state.inner.messaging).is_none());
        assert_eq!(
            lock(&state.inner.open_ready_boundaries).len(),
            boundaries_before,
            "direct delete must not open a messaging service/DB"
        );
        let requests = mock.requests();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].url.ends_with("/v1/auth/refresh"));
        assert!(requests[0].bearer.is_none());
        assert!(requests[1].url.ends_with("/v1/auth/challenge"));
        assert!(requests[1].bearer.is_none());
        assert!(requests[2].url.ends_with("/v1/account/delete"));
        assert_eq!(
            requests[2].bearer.as_deref().map(String::as_str),
            Some("access-1")
        );
        let refreshed = tokens.load().expect("load").expect("stored");
        assert!(refreshed.contains("refresh-2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_online_acceptance_survives_4409_lock_race() {
        let (dir, inner, _clock, _events) = imported_core("delete-4409-race");
        let inner = Arc::new(inner);
        inner.messaging_events.set_core(Arc::downgrade(&inner));
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        assert!(inner
            .session()
            .expect("session")
            .network_enable()
            .expect("network enable")
            .enabled);
        let http = Arc::new(MockHttp::new());
        let tokens = Arc::new(MemoryTokenStore::new());
        let credential = RefreshCredential {
            token: Zeroizing::new("refresh-old".to_owned()),
            address: address.clone(),
            refresh_expires_at: 4_000_000_000_000,
        };
        tokens.store(credential.encode().as_str()).expect("credential");
        *lock(&inner.test_http) = Some(Arc::clone(&http) as Arc<dyn HttpTransport>);
        *lock(&inner.test_tokens) = Some(Arc::clone(&tokens) as Arc<dyn RefreshTokenStore>);

        let challenge = base64url_encode(&[0x5A; 32]);
        http.push(
            200,
            format!(
                "{{\"challengeId\":\"delete-race\",\"challenge\":\"{challenge}\",\
                 \"purpose\":\"delete\"}}"
            )
            .into_bytes(),
        );
        http.push(
            200,
            format!(
                "{{\"address\":\"{address}\",\"accessToken\":\"access-1\",\
                 \"accessExpiresAt\":4000000000000,\"refreshToken\":\"refresh-1\",\
                 \"refreshExpiresAt\":4000000000000,\"isNewAccount\":false}}"
            )
            .into_bytes(),
        );
        let server_nonce = keel_session::generate_account_delete_nonce().expect("server nonce");
        let inner_for_hook = Arc::clone(&inner);
        let nonce_for_hook = server_nonce.clone();
        http.push_fn(move |request| {
            assert!(
                request.url.ends_with("/v1/account/delete"),
                "unexpected request {}",
                request.url
            );
            let generation = inner_for_hook
                .service_generation
                .load(Ordering::SeqCst);
            inner_for_hook
                .messaging_events
                .service_sink(generation)
                .emit(MessagingEvent::WsStatus(WsStatusPayload {
                    state: WsConnectionState::Stopped,
                    attempt: None,
                    retry_in_ms: None,
                    close_code: Some(4409),
                }));
            inner_for_hook
                .force_invalidate_lock()
                .expect("4409 force lock");
            HttpResponse {
                status: 200,
                body: format!(
                    "{{\"taskId\":\"task-race\",\"acceptedAt\":456,\
                     \"alreadyAccepted\":false,\"nonce\":\"{nonce_for_hook}\"}}"
                )
                .into_bytes(),
                retry_after_ms: None,
            }
        });
        http.push(
            200,
            br#"{"status":"pending","acceptedAt":456,"updatedAt":457}"#.to_vec(),
        );

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete(
            AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            },
        ))
        .expect("accepted delete must survive the 4409 lock");
        assert_eq!(response.task_id.as_deref(), Some("task-race"));
        assert_eq!(response.accepted_at, Some(456));
        assert_eq!(response.already_accepted, Some(false));
        assert_eq!(response.nonce.as_deref(), Some(server_nonce.as_str()));
        assert!(state.inner.session_invalidation_active());
        assert!(matches!(
            state.inner.vault_status().expect("status").state,
            VaultState::Locked
        ));
        assert!(!state.inner.session().expect("session").network_enabled());
        match state.inner.read_account_delete_marker() {
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address: marker_address,
                nonce,
                task_id,
                accepted_at,
            }) => {
                assert_eq!(marker_address, address);
                assert_eq!(nonce, server_nonce);
                assert_eq!(task_id, "task-race");
                assert_eq!(accepted_at, 456);
            }
            other => panic!("4409 race must persist Accepted, got {other:?}"),
        }
        assert!(
            dir.join(KEYSTORE_FILE).exists(),
            "4409 race acceptance must not erase local data"
        );
        assert!(!state.inner.erase_failed.load(Ordering::SeqCst));

        let status = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("status query after 4409 acceptance");
        assert_eq!(status.phase, AccountDeletePhase::Pending);
        assert_eq!(status.task_id.as_deref(), Some("task-race"));
        assert_eq!(status.accepted_at, Some(456));
        let requests = http.requests();
        assert_eq!(requests.len(), 4);
        assert!(requests[3].url.ends_with("/v1/account/delete/status"));
        assert!(requests[3].bearer.is_none());
        assert!(matches!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted { .. })
        ));
        match state.inner.account_delete_status_local().expect("status local") {
            AccountDeleteStatusStep::Query {
                address: query_address,
                nonce: query_nonce,
                known_task_id,
            } => {
                assert_eq!(query_address, address);
                assert_eq!(query_nonce, server_nonce);
                assert_eq!(known_task_id.as_deref(), Some("task-race"));
            }
            _ => panic!("expected Query after 4409 acceptance"),
        }
        clear_messaging_slot(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_marker_online_retry_writes_new_intent_before_offline_return() {
        let (dir, inner, _clock, _events) = imported_core("delete-legacy-retry-offline");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyAccepted {
                task_id: "legacy-task".into(),
                accepted_at: 55,
            })
            .expect("legacy accepted");
        assert!(!inner.session().expect("session").network_enabled());
        assert_eq!(
            inner
                .account_delete_begin(AccountDeleteRequest {
                    password: PASSWORD.to_string(),
                    delete_server: true,
                })
                .unwrap_err()
                .code,
            ErrorCode::Network
        );
        let expected_address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        match inner.read_account_delete_marker() {
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Intent { address, nonce }) => {
                assert_eq!(address, expected_address);
                assert!(canonical_delete_nonce(&nonce).is_some());
            }
            other => panic!("legacy retry must write a new Intent marker: {other:?}"),
        }
        assert!(dir.join(KEYSTORE_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_marker_blocks_messaging_but_not_network_enable() {
        let (dir, inner, _clock, _events) = imported_core("delete-messaging-block");
        clear_messaging_slot(&inner);
        inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyIntent)
            .expect("marker");
        let mock = Arc::new(MockHttp::new());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();

        let enabled = inner.network_enable().expect("network enable");
        assert!(enabled.enabled, "network_enable still opens the gate");
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            boundaries_before,
            "network_enable must not build a service"
        );
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.ws).is_none());
        assert!(mock.requests().is_empty(), "no push HTTP may run");

        let messaging_error = match inner.messaging() {
            Ok(_) => panic!("ordinary messaging must be blocked by the account-delete marker"),
            Err(error) => error,
        };
        assert_eq!(
            messaging_error.code,
            ErrorCode::Forbidden,
            "ordinary messaging is blocked by the account-delete marker"
        );
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(lock(&inner.messaging).is_none());
        assert!(lock(&inner.ws).is_none());
        assert!(mock.requests().is_empty());

        let service = inner
            .messaging_for_remediation()
            .expect("account-delete remediation bypasses the marker block");
        drop(service);
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_marker_blocks_session_login_and_onboarding_whitelist() {
        let (dir, inner, _clock, _events) = imported_core("delete-session-login-block");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::LegacyIntent)
            .expect("marker");
        clear_messaging_slot(&inner);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        assert_eq!(
            inner.session_login_preflight().unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            boundaries_before
        );
        assert!(lock(&inner.messaging).is_none());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::LegacyIntent)
        );
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            state.guard_invalidation_onboarding().unwrap_err().code,
            ErrorCode::Forbidden
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn suspicious_marker_recovery_without_keystore_leaves_4409_marker_untouched() {
        let dir = temp_dir("delete-suspicious-keep-4409");
        let inner = test_core(dir.clone());
        let db = write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        write_marker_file(&dir, None, 4409);
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        inner.cleanup_residual_account_data();
        assert!(!inner.erase_failed.load(Ordering::SeqCst));
        assert!(
            !inner.gate.erase_latched(),
            "complete recovery releases the storage erase latch"
        );
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!db.exists(), "residual cleanup still clears account data");
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "suspicious recovery must not remove the 4409 marker"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }


    #[test]
    fn suspicious_marker_recovery_stays_latched_when_push_intent_reset_fails() {
        let dir = temp_dir("delete-suspicious-reset-push-fail");
        let inner = test_core(dir.clone());
        write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        write_marker_file(&dir, None, 4409);
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        inner.fail_reset_push_intent.store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state.inner.invalidation.pending.store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .terminal_close_code
            .store(4409, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_pending
            .store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_attempted
            .store(true, Ordering::SeqCst);
        let epoch_before = state
            .inner
            .invalidation
            .recovery_epoch
            .load(Ordering::SeqCst);
        state.inner.cleanup_residual_account_data();
        assert!(
            state.inner.erase_failed.load(Ordering::SeqCst),
            "a failed push-intent reset must keep the app latched"
        );
        assert!(state.inner.invalidation.pending.load(Ordering::SeqCst));
        assert_eq!(
            state
                .inner
                .invalidation
                .terminal_close_code
                .load(Ordering::SeqCst),
            4409
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_pending
                .load(Ordering::SeqCst)
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_attempted
                .load(Ordering::SeqCst)
        );
        assert_eq!(
            state
                .inner
                .invalidation
                .recovery_epoch
                .load(Ordering::SeqCst),
            epoch_before,
            "the invalidation success branch must not run"
        );
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(marker.is_dir());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(
            state.guard_invalidation_onboarding().unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state
                .inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            state
                .inner
                .commit(VaultCommitRequest {
                    confirm: Vec::new(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn suspicious_marker_recovery_stays_latched_when_kernel_push_state_clear_fails() {
        let dir = temp_dir("delete-suspicious-clear-kernel-fail");
        let inner = test_core(dir.clone());
        write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        write_marker_file(&dir, None, 4409);
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        inner
            .fail_erase_vault_credentials
            .store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state.inner.invalidation.pending.store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .terminal_close_code
            .store(4409, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_pending
            .store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_attempted
            .store(true, Ordering::SeqCst);
        let epoch_before = state
            .inner
            .invalidation
            .recovery_epoch
            .load(Ordering::SeqCst);
        state.inner.cleanup_residual_account_data();
        assert!(
            state.inner.erase_failed.load(Ordering::SeqCst),
            "a failed kernel push-state clear must keep the app latched"
        );
        assert!(state.inner.invalidation.pending.load(Ordering::SeqCst));
        assert_eq!(
            state
                .inner
                .invalidation
                .terminal_close_code
                .load(Ordering::SeqCst),
            4409
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_pending
                .load(Ordering::SeqCst)
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_attempted
                .load(Ordering::SeqCst)
        );
        assert_eq!(
            state
                .inner
                .invalidation
                .recovery_epoch
                .load(Ordering::SeqCst),
            epoch_before,
            "the invalidation success branch must not run"
        );
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(marker.is_dir());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(
            state.guard_invalidation_onboarding().unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            state
                .inner
                .import(VaultImportRequest {
                    words: phrase_words(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            state
                .inner
                .commit(VaultCommitRequest {
                    confirm: Vec::new(),
                    password: PASSWORD.to_string(),
                })
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn suspicious_marker_recovery_stays_latched_when_wipe_pending_reset_fails() {
        let dir = temp_dir("delete-suspicious-wipe-reset-fail");
        let inner = test_core(dir.clone());
        write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        write_marker_file(&dir, None, 4409);
        let keystore = dir.join(KEYSTORE_FILE);
        write_file(&with_suffix(&keystore, ".wipe-pending"), b"wipe");
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        inner.fail_reset_push_intent.store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state.inner.invalidation.pending.store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .terminal_close_code
            .store(4409, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_pending
            .store(true, Ordering::SeqCst);
        state
            .inner
            .invalidation
            .cleanup_attempted
            .store(true, Ordering::SeqCst);
        let epoch_before = state
            .inner
            .invalidation
            .recovery_epoch
            .load(Ordering::SeqCst);
        state.inner.cleanup_residual_account_data();
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(state.inner.invalidation.pending.load(Ordering::SeqCst));
        assert_eq!(
            state
                .inner
                .invalidation
                .terminal_close_code
                .load(Ordering::SeqCst),
            4409
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_pending
                .load(Ordering::SeqCst)
        );
        assert!(
            state
                .inner
                .invalidation
                .cleanup_attempted
                .load(Ordering::SeqCst)
        );
        assert_eq!(
            state
                .inner
                .invalidation
                .recovery_epoch
                .load(Ordering::SeqCst),
            epoch_before,
            "the invalidation success branch must not run"
        );
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Suspicious
        );
        assert!(marker.is_dir());
        assert!(invalidation_marker_path_for(&dir).exists());
        assert_eq!(
            state
                .inner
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
    fn residual_cleanup_preserves_4409_marker_when_latched() {
        let dir = temp_dir("residual-4409-latched");
        let inner = test_core(dir.clone());
        write_file(&dir.join(MESSAGES_DB_FILE), &[1]);
        write_marker_file(&dir, None, 4409);
        inner.erase_failed.store(true, Ordering::SeqCst);
        inner.fail_reset_push_intent.store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state.inner.cleanup_residual_account_data();
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(state.inner.gate.erase_latched());
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "a latched cleanup must preserve the 4409 marker"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn residual_cleanup_preserves_4409_marker_when_incomplete() {
        let dir = temp_dir("residual-4409-incomplete");
        let inner = test_core(dir.clone());
        std::fs::create_dir(dir.join(MESSAGES_DB_FILE)).unwrap();
        write_marker_file(&dir, None, 4409);
        inner.erase_failed.store(true, Ordering::SeqCst);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        state.inner.cleanup_residual_account_data();
        assert!(state.inner.erase_failed.load(Ordering::SeqCst));
        assert!(state.inner.gate.erase_latched());
        assert!(
            invalidation_marker_path_for(&dir).exists(),
            "an incomplete cleanup must preserve the 4409 marker"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_preserves_account_delete_marker_and_status_works_without_vault() {
        let (dir, inner, _clock, _events) = imported_core("delete-duress-preserve");
        inner
            .enable_duress(VaultEnableDuressRequest {
                password: PASSWORD.to_string(),
                duress_password: DURESS_PASSWORD.to_string(),
            })
            .expect("duress");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-duress".into(),
                accepted_at: 7,
            })
            .expect("accepted");
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(
            inner.unlock(DURESS_PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: "task-duress".into(),
                accepted_at: 7,
            })
        );
        let mock = Arc::new(MockHttp::new());
        mock.push(
            200,
            br#"{"status":"pending","acceptedAt":10,"updatedAt":20}"#.to_vec(),
        );
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        let response = tauri::async_runtime::block_on(state.account_delete_status())
            .expect("status after duress wipe");
        assert_eq!(response.phase, AccountDeletePhase::Pending);
        assert_eq!(response.task_id.as_deref(), Some("task-duress"));
        assert_eq!(mock.requests().len(), 1);
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Valid(AccountDeleteMarker::Accepted {
                address,
                nonce,
                task_id: "task-duress".into(),
                accepted_at: 7,
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_status_suspicious_marker_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("delete-status-suspicious");
        let marker = inner.account_delete_marker_path().expect("path");
        std::fs::create_dir(&marker).unwrap();
        let mock = Arc::new(MockHttp::new());
        *lock(&inner.test_http) = Some(Arc::clone(&mock) as Arc<dyn HttpTransport>);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert_eq!(
            tauri::async_runtime::block_on(state.account_delete_status())
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(marker.is_dir());
        assert!(mock.requests().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_delete_confirmed_under_4409_erases_and_clears_both_markers() {
        let (dir, inner, _clock, _events) = imported_core("delete-gate-confirmed");
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        let nonce = keel_session::generate_account_delete_nonce().expect("nonce");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Confirmed {
                address: address.clone(),
                nonce: nonce.clone(),
                task_id: Some("task-9".into()),
                accepted_at: 10,
                updated_at: 20,
                completed_at: Some(30),
            })
            .expect("confirmed");
        write_marker_file(&dir, None, 4409);
        let state = CoreState {
            inner: Arc::new(inner),
        };
        assert!(state.guard_account_delete().is_ok());
        let outcome = state
            .inner
            .account_delete_begin(AccountDeleteRequest {
                password: PASSWORD.to_string(),
                delete_server: true,
            })
            .expect("confirmed local erase");
        match outcome {
            AccountDeleteOutcome::Local(response) => {
                assert_eq!(response.task_id.as_deref(), Some("task-9"));
                assert_eq!(response.accepted_at, Some(10));
                assert_eq!(response.already_accepted, Some(true));
                assert_eq!(response.nonce.as_deref(), Some(nonce.as_str()));
            }
            other => panic!("expected Local, got {other:?}"),
        }
        assert!(!dir.join(KEYSTORE_FILE).exists());
        assert_eq!(
            state.inner.read_account_delete_marker(),
            AccountDeleteMarkerState::Missing
        );
        assert!(!invalidation_marker_path_for(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn authorize_native_foreground(inner: &Arc<CoreInner>) {
        let generation = stage_pending_native_resume(inner, 1);
        inner.apply_resume_tracked(0, generation, true);
    }

    #[test]
    fn clear_notifications_requires_ready_rising_edge_and_clears_on_new_entry() {
        let (dir, inner, clock, _events) = imported_core("clear-ready-edge");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();

        inner.maybe_clear_delivered_notifications("init");
        assert_eq!(calls(), 0, "ui_ready is still false");
        inner.ui_ready.store(true, Ordering::SeqCst);
        inner.maybe_clear_delivered_notifications("init");
        assert_eq!(calls(), 0, "no native foreground authority yet");
        authorize_native_foreground(&inner);
        assert_eq!(calls(), 0, "network gate is still closed");

        let enabled = inner.network_enable().expect("network gate");
        assert!(enabled.enabled);
        assert_eq!(calls(), 1);
        inner.maybe_clear_delivered_notifications("resume");
        inner.maybe_clear_delivered_notifications("network_enable");
        let enabled = inner.network_enable().expect("network gate again");
        assert!(enabled.enabled);
        assert_eq!(
            calls(),
            1,
            "repeated evaluation within one ready edge must not clear again"
        );

        inner.on_native_app_lifecycle("background");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        inner.maybe_clear_delivered_notifications("background");
        assert_eq!(calls(), 1);
        let elapsed = inner.on_foregrounded(clock.now_ms()).expect("elapsed");
        let generation = stage_pending_native_resume(&inner, 1);
        inner.apply_resume_tracked(elapsed, generation, true);
        assert_eq!(
            calls(),
            2,
            "background to foreground forms a new ready edge"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_skips_soft_lock_and_hard_lock_until_unlock() {
        let (dir, inner, clock, _events) = imported_core("clear-locks");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.set_soft_lock_gate_for_test(true);
        inner.on_native_app_lifecycle("background");
        clock.advance(SOFT_LOCK_AFTER_MS);
        let elapsed = inner.on_foregrounded(clock.now_ms()).expect("elapsed");
        let generation = stage_pending_native_resume(&inner, 1);
        inner.apply_resume_tracked(elapsed, generation, true);
        assert!(inner.soft_locked.load(Ordering::SeqCst));
        assert_eq!(calls(), 1, "soft lock keeps the lock screen protected");
        inner.unlock(PASSWORD).expect("unlock after soft lock");
        assert!(!inner.soft_locked.load(Ordering::SeqCst));
        assert_eq!(calls(), 2, "unlock after soft lock forms a new ready edge");

        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        inner.maybe_clear_delivered_notifications("locked");
        assert_eq!(calls(), 2);
        inner.unlock(PASSWORD).expect("unlock after hard lock");
        assert_eq!(calls(), 3, "unlock after hard lock forms a new ready edge");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_blocks_on_invalidation_and_delete_markers() {
        let (dir, inner, _clock, _events) = imported_core("clear-gates");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.reset_notifications_ready();
        write_marker_file(&dir, None, 4409);
        inner.maybe_clear_delivered_notifications("invalidation");
        assert_eq!(calls(), 1);
        std::fs::remove_file(invalidation_marker_path_for(&dir)).unwrap();
        inner.maybe_clear_delivered_notifications("invalidation_cleared");
        assert_eq!(calls(), 2);

        inner.reset_notifications_ready();
        std::fs::write(dir.join(ACCOUNT_DELETE_MARKER_FILE), b"x").unwrap();
        inner.maybe_clear_delivered_notifications("delete_gate");
        assert_eq!(calls(), 2);
        std::fs::remove_file(dir.join(ACCOUNT_DELETE_MARKER_FILE)).unwrap();
        inner.maybe_clear_delivered_notifications("delete_gate_cleared");
        assert_eq!(calls(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_blocks_on_terms_gate_until_accepted() {
        let (dir, inner, _clock, _events) = imported_core("clear-terms");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        std::fs::write(
            dir.join(TERMS_FILE),
            br#"{"acceptedVersion":0,"acceptedAt":1}"#,
        )
        .unwrap();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 0, "outdated terms keep the gate closed");

        let store = inner.terms_store().expect("terms store");
        store
            .accept(
                TermsAcceptRequest {
                    version: keel_contracts::terms::TERMS_VERSION,
                    digest: None,
                },
                2,
            )
            .expect("accept current terms");
        inner.maybe_clear_delivered_notifications("terms_accept");
        assert_eq!(calls(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_failure_is_best_effort_and_retries_on_next_edge() {
        let (dir, inner, clock, _events) = imported_core("clear-failure");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner
            .platform
            .set_clear_delivered_notifications_fail_for_test(true);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);
        inner.maybe_clear_delivered_notifications("retry_same_edge");
        assert_eq!(calls(), 1, "failure must not retry within the same edge");

        inner.on_native_app_lifecycle("background");
        inner
            .platform
            .set_clear_delivered_notifications_fail_for_test(false);
        let elapsed = inner.on_foregrounded(clock.now_ms()).expect("elapsed");
        let generation = stage_pending_native_resume(&inner, 1);
        inner.apply_resume_tracked(elapsed, generation, true);
        assert_eq!(calls(), 2, "the next rising edge retries after failure");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_after_4409_session_login_gate_clears() {
        let (dir, state, inner, http, _tokens, _ws, address) =
            invalidation_login_fixture("clear-4409-login", None, 4409);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 0);

        nl2_push_login(&http, &address);
        let status = tauri::async_runtime::block_on(state.session_login()).expect("recovery login");
        assert!(status.logged_in);
        assert!(!inner.session_invalidation_active());
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let resets = inner.platform.clear_delivered_notifications_resets();
        tauri::async_runtime::block_on(state.session_logout()).expect("logout");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert_eq!(
            inner.platform.clear_delivered_notifications_calls(),
            1,
            "real logout reset must not clear notifications"
        );
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_onboarding_and_locked_vault_never_clear() {
        let dir = temp_dir("clear-onboarding");
        let inner = Arc::new(test_core(dir.clone()));
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.maybe_clear_delivered_notifications("onboarding");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 0);
        assert_eq!(inner.platform.clear_delivered_notifications_attempts(), 0);
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("clear-locked-vault");
        let inner = Arc::new(inner);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.maybe_clear_delivered_notifications("locked_vault");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 0);
        assert_eq!(inner.platform.clear_delivered_notifications_attempts(), 0);
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_real_reset_hooks_do_not_call_platform() {
        let (dir, inner, _clock, _events) = imported_core("clear-reset-erase");
        let inner = Arc::new(inner);
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let resets = inner.platform.clear_delivered_notifications_resets();
        inner.erase_local_data(EraseReason::AccountDelete).expect("erase");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);
        inner.maybe_clear_delivered_notifications("after_erase");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("clear-reset-duress");
        let inner = Arc::new(inner);
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let resets = inner.platform.clear_delivered_notifications_resets();
        inner.handle_duress_wipe_shell();
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);
        let _ = std::fs::remove_dir_all(&dir);

        let (dir, inner, _clock, _events) = imported_core("clear-reset-invalidation");
        let inner = Arc::new(inner);
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let resets = inner.platform.clear_delivered_notifications_resets();
        inner.begin_terminal_invalidation(4409);
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);
        inner.maybe_clear_delivered_notifications("after_invalidation");
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        let resets = inner.platform.clear_delivered_notifications_resets();
        let _ = inner.force_invalidate_lock().expect("force lock");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert_eq!(inner.platform.clear_delivered_notifications_calls(), 1);
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_reset_between_evaluation_and_cas_skips_platform() {
        let (dir, inner, _clock, _events) = imported_core("clear-reset-before-cas");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.reset_notifications_ready();
        let resets = inner.platform.clear_delivered_notifications_resets();
        let attempts = inner.platform.clear_delivered_notifications_attempts();
        inner
            .notifications_reset_before_cas
            .store(true, Ordering::SeqCst);
        inner.maybe_clear_delivered_notifications("reset_before_cas");
        assert_eq!(calls(), 1, "stale edge must not call platform");
        assert_eq!(
            inner.platform.clear_delivered_notifications_attempts(),
            attempts,
            "platform clear must be skipped entirely"
        );
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);

        inner.maybe_clear_delivered_notifications("new_edge_after_before_cas");
        assert_eq!(calls(), 2, "next new edge still clears once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_reset_after_cas_before_platform_skips_platform() {
        let (dir, inner, _clock, _events) = imported_core("clear-reset-after-cas");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.reset_notifications_ready();
        let resets = inner.platform.clear_delivered_notifications_resets();
        let attempts = inner.platform.clear_delivered_notifications_attempts();
        inner
            .notifications_reset_after_cas
            .store(true, Ordering::SeqCst);
        inner.maybe_clear_delivered_notifications("reset_after_cas");
        assert_eq!(calls(), 1, "stale CAS must not call platform");
        assert_eq!(
            inner.platform.clear_delivered_notifications_attempts(),
            attempts,
            "platform clear must be skipped entirely"
        );
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        assert!(inner.platform.clear_delivered_notifications_resets() > resets);

        inner.maybe_clear_delivered_notifications("new_edge_after_after_cas");
        assert_eq!(calls(), 2, "next new edge still clears once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_stale_owner_does_not_clear_new_edge_ready() {
        let (dir, inner, _clock, _events) = imported_core("clear-aba-owner");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.reset_notifications_ready();
        let old_generation = inner.notifications_generation.load(Ordering::SeqCst);
        let old_owner = old_generation.wrapping_add(1);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = std::sync::Mutex::new(entered_tx);
        let release_rx = std::sync::Mutex::new(release_rx);
        inner.set_notifications_after_cas_hook_for_test(Some(Arc::new(move || {
            let _ = entered_tx
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .send(());
            let _ = release_rx
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .recv();
        })));
        let old_inner = Arc::clone(&inner);
        let old_thread = std::thread::spawn(move || {
            old_inner.maybe_clear_delivered_notifications("stale_old_edge");
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("old edge paused after CAS");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            old_owner,
            "old edge owns ready before reset"
        );

        inner.reset_notifications_ready();
        let new_generation = inner.notifications_generation.load(Ordering::SeqCst);
        let new_owner = new_generation.wrapping_add(1);
        inner.maybe_clear_delivered_notifications("new_edge_after_reset");
        assert_eq!(calls(), 2, "new edge clears once");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            new_owner,
            "new edge owns ready"
        );

        release_tx.send(()).expect("release old edge");
        old_thread.join().expect("old edge thread");
        assert_eq!(calls(), 2, "stale old edge must not call platform");
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            new_owner,
            "stale owner cleanup must not overwrite new ready"
        );
        inner.maybe_clear_delivered_notifications("same_new_edge");
        assert_eq!(calls(), 2, "same rising edge must not clear again");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_notifications_shell_generation_mismatch_skips_cancel_all() {
        let (dir, inner, _clock, _events) = imported_core("clear-shell-generation");
        let inner = Arc::new(inner);
        let calls = || inner.platform.clear_delivered_notifications_calls();
        inner.ui_ready.store(true, Ordering::SeqCst);
        authorize_native_foreground(&inner);
        inner.network_enable().expect("network gate");
        assert_eq!(calls(), 1);

        inner.reset_notifications_ready();
        let platform = Arc::clone(&inner.platform);
        inner
            .platform
            .set_clear_delivered_notifications_generation_hook_for_test(Some(Arc::new(
                move || {
                    platform.bump_clear_delivered_notifications_generation_for_test();
                },
            )));
        let attempts = inner.platform.clear_delivered_notifications_attempts();
        inner.maybe_clear_delivered_notifications("shell_generation_changed");
        assert_eq!(calls(), 1, "shell generation mismatch must skip cancelAll");
        assert_eq!(
            inner.platform.clear_delivered_notifications_attempts(),
            attempts + 1,
            "platform execute-check was entered once"
        );
        assert_eq!(
            inner.notifications_ready_generation.load(Ordering::SeqCst),
            0
        );
        inner
            .platform
            .set_clear_delivered_notifications_generation_hook_for_test(None);
        inner.maybe_clear_delivered_notifications("new_edge_after_shell_reset");
        assert_eq!(calls(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn install_dummy_ws(inner: &CoreInner) -> watch::Receiver<u64> {
        let (shutdown, _shutdown_rx) = watch::channel(false);
        let (wake, wake_rx) = watch::channel(0u64);
        let task = tauri::async_runtime::spawn(async {});
        *lock(&inner.ws) = Some(MessagingWs {
            shutdown,
            wake,
            _task: task,
        });
        wake_rx
    }

    #[test]
    fn foreground_edge_wakes_messaging_ws_only_when_eligible() {
        let (dir, inner, _clock, _events) = imported_core("wake-foreground-edge");
        let inner = Arc::new(inner);
        // Cache the service generation so the foreground push reconcile cannot
        // rebuild it (a rebuild stops the supervisor slot under test).
        drop(inner.messaging().expect("cached service"));
        let mut wake_rx = install_dummy_ws(&inner);

        // Gate closed: becoming active and a direct wake both stay silent.
        inner.on_native_app_lifecycle("resume");
        assert_eq!(
            lock(&inner.app_lifecycle).last_emitted_active,
            Some(true)
        );
        assert!(!wake_rx.has_changed().expect("wake receiver alive"));
        inner.wake_messaging_ws();
        assert!(
            !wake_rx.has_changed().expect("wake receiver alive"),
            "a closed network gate must block the wake"
        );

        inner.network_enable().expect("network gate");
        inner.on_native_app_lifecycle("background");
        assert_eq!(
            lock(&inner.app_lifecycle).last_emitted_active,
            Some(false)
        );
        inner.on_native_app_lifecycle("resume");
        assert!(
            nl2_wait_until(Duration::from_secs(2), || {
                wake_rx.has_changed().unwrap_or(false)
            }),
            "background to foreground with an unlocked vault and open gate wakes the supervisor"
        );
        assert_eq!(*wake_rx.borrow_and_update(), 1);

        // Repeated active refreshes and repeated foreground signals do not
        // wake again.
        inner.refresh_app_state(false);
        inner.on_native_app_lifecycle("resume");
        assert!(
            !wake_rx.has_changed().expect("wake receiver alive"),
            "an already-active edge must not wake again"
        );
        assert_eq!(*wake_rx.borrow(), 1);

        // A locked vault blocks the wake even if a stale slot were present.
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        let locked_wake_rx = install_dummy_ws(&inner);
        inner.wake_messaging_ws();
        assert!(
            !locked_wake_rx.has_changed().expect("wake receiver alive"),
            "a locked vault must not wake the supervisor"
        );

        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_wake_wakes_messaging_ws_when_eligible() {
        let (dir, inner, _clock, _events) = imported_core("wake-push-click");
        let inner = Arc::new(inner);
        drop(inner.messaging().expect("cached service"));
        let mut wake_rx = install_dummy_ws(&inner);
        inner.ui_ready.store(true, Ordering::SeqCst);

        // A closed network gate keeps the push wake from reaching the supervisor.
        inner.on_push_wake(None);
        assert!(
            !wake_rx.has_changed().expect("wake receiver alive"),
            "a closed network gate must block the push wake"
        );

        inner.network_enable().expect("network gate");
        inner.on_push_wake(Some("QkJCQkJCQkJCQkJCQkJCQg".to_string()));
        assert!(
            wake_rx.has_changed().expect("wake receiver alive"),
            "a notification click wakes the supervisor to resume"
        );
        assert_eq!(*wake_rx.borrow_and_update(), 1);

        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_resume_without_background_interval_wakes_once() {
        let (dir, inner, _clock, _events) = imported_core("wake-resume-no-interval");
        let inner = Arc::new(inner);
        drop(inner.messaging().expect("cached service"));
        inner.network_enable().expect("network gate");
        let mut wake_rx = install_dummy_ws(&inner);

        inner.on_native_app_lifecycle("resume");
        assert!(wake_rx.has_changed().expect("wake receiver alive"));
        assert_eq!(*wake_rx.borrow_and_update(), 1);

        inner.on_native_app_lifecycle("resume");
        assert!(
            !wake_rx.has_changed().expect("wake receiver alive"),
            "a repeated resume without a background edge must not wake again"
        );
        assert_eq!(*wake_rx.borrow(), 1);

        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terminal_invalidation_blocks_messaging_ws_wake() {
        let (dir, inner, _clock, _events) = imported_core("wake-invalidation");
        let inner = Arc::new(inner);
        inner.network_enable().expect("network gate");
        let wake_rx = install_dummy_ws(&inner);
        inner.begin_terminal_invalidation(4409);
        inner.wake_messaging_ws();
        assert!(
            !wake_rx.has_changed().expect("wake receiver alive"),
            "terminal invalidation must block the wake"
        );

        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct WakeWsConnector {
        connects: AtomicUsize,
    }

    impl WakeWsConnector {
        fn new() -> Self {
            Self {
                connects: AtomicUsize::new(0),
            }
        }

        fn connects(&self) -> usize {
            self.connects.load(Ordering::SeqCst)
        }
    }

    struct WakeWsConnection {
        index: usize,
        recv_step: usize,
    }

    impl WsConnection for WakeWsConnection {
        fn send_text<'a>(&'a mut self, _text: String) -> WsFuture<'a, Result<(), TransportError>> {
            Box::pin(async { Ok(()) })
        }

        fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>> {
            let step = self.recv_step;
            self.recv_step += 1;
            let index = self.index;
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
                    2 if index == 0 => Some(WsEvent::Closed {
                        code: 1000,
                        reason: String::new(),
                    }),
                    _ => std::future::pending::<Option<WsEvent>>().await,
                }
            })
        }

        fn close<'a>(&'a mut self, _code: u16) -> WsFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    impl WsConnector for WakeWsConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
            let index = self.connects.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                Ok(Box::new(WakeWsConnection {
                    index,
                    recv_step: 0,
                }) as Box<dyn WsConnection>)
            })
        }
    }

    #[test]
    fn start_messaging_ws_uses_wake_capable_supervisor() {
        let (dir, state, http, _tokens, _default_ws) = nl2_state("wake-start-ws");
        let inner = Arc::clone(&state.inner);
        let wake_ws = Arc::new(WakeWsConnector::new());
        *lock(&inner.test_ws) = Some(Arc::clone(&wake_ws) as Arc<dyn WsConnector>);
        let vault = inner.session().expect("session");
        vault
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("vault import");
        let address = vault.chat_address().expect("address");
        inner.network_enable().expect("network gate");
        nl2_push_login(&http, &address);
        let status = tauri::async_runtime::block_on(state.session_login()).expect("login");
        assert!(status.logged_in);
        assert!(nl2_wait_until(Duration::from_secs(2), || {
            wake_ws.connects() >= 1
        }));

        let backoff = || {
            inner
                .messaging()
                .ok()
                .and_then(|service| service.session_status().ok())
                .and_then(|status| status.connection)
                .is_some_and(|connection| {
                    connection.state == WsConnectionState::Disconnected
                        && connection.attempt == Some(0)
                        && connection.retry_in_ms.is_some()
                })
        };
        assert!(
            nl2_wait_until(Duration::from_secs(2), backoff),
            "the scripted close 1000 enters backoff"
        );

        let before = wake_ws.connects();
        inner.wake_messaging_ws();
        assert!(
            nl2_wait_until(Duration::from_millis(500), || {
                wake_ws.connects() > before
            }),
            "foreground wake must reconnect before the roughly one second backoff"
        );

        let _ = tauri::async_runtime::block_on(state.session_logout());
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_background_pause_is_idempotent_and_unknown_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-background");
        let inner = Arc::new(inner);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        lock(&inner.background_paused_calls).clear();

        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);

        inner.on_native_app_lifecycle("background");
        inner.on_native_app_lifecycle("malformed-future-signal");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, true, true],
            "repeated and unknown lifecycle signals stay paused"
        );
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_foreground_authorization_clears_pause() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-foreground");
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        lock(&inner.background_paused_calls).clear();

        let generation = stage_pending_native_resume(&inner, 1);
        inner.apply_resume_tracked(0, generation, true);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[false]);
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.foreground_authorized, Some(state.generation));
            assert_eq!(state.decisions_in_flight, 0);
        }

        // The inline native-resume branch with no interval clears only after
        // the same authorization checks pass.
        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        lock(&inner.background_paused_calls).clear();
        *lock(&inner.background_at_ms) = None;
        inner.on_native_app_lifecycle("resume");
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[false]);
        {
            let state = lock(&inner.app_lifecycle);
            assert!(state.native_foreground);
            assert_eq!(state.foreground_authorized, Some(state.generation));
            assert_eq!(state.pending_native_authorization, None);
            assert_eq!(state.decisions_in_flight, 0);
        }
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_background_during_resume_decision_stays_paused() {
        let (dir, inner, clock, _events) = imported_core("bg-gate-decision-race");
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("background");
        clock.advance(1_000);
        let elapsed = inner.on_foregrounded(clock.now_ms()).expect("interval");
        let generation = stage_pending_native_resume(&inner, 1);

        lock(&inner.background_paused_calls).clear();
        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);
        {
            let state = lock(&inner.app_lifecycle);
            assert!(!state.native_foreground);
            assert_eq!(state.pending_native_authorization, None);
            assert_eq!(state.foreground_authorized, None);
        }

        inner.apply_resume_tracked(elapsed, generation, true);
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "background during an in-flight resume decision must win"
        );
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true],
            "stale decision completion must not add an unpause"
        );
        assert_eq!(lock(&inner.app_lifecycle).decisions_in_flight, 0);
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_clock_unavailable_fail_closed_keeps_pause() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-no-clock");
        let mut inner = inner;
        inner.clock = Arc::new(NoClock);
        let inner = Arc::new(inner);
        lock(&inner.background_paused_calls).clear();

        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);

        inner.on_native_app_lifecycle("resume");
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "clock-unavailable resume fail-closed must not clear pause"
        );
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);
        {
            let state = lock(&inner.app_lifecycle);
            assert_eq!(state.foreground_authorized, None);
            assert_eq!(state.pending_native_authorization, None);
        }
        assert_eq!(
            inner.vault_status().expect("status").state,
            VaultState::Locked
        );
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_lifecycle_bridge_pauses_and_foreground_alone_does_not_clear() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-bridge");
        let inner = Arc::new(inner);
        let bridge = LifecycleBridge {
            inner: Arc::downgrade(&inner),
        };
        lock(&inner.background_paused_calls).clear();

        keel_platform::LifecycleSink::on_lifecycle_event(
            &bridge,
            LifecycleEvent::Backgrounded { monotonic_ms: 10 },
        );
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);
        assert_eq!(*lock(&inner.background_at_ms), Some(10));

        keel_platform::LifecycleSink::on_lifecycle_event(
            &bridge,
            LifecycleEvent::Foregrounded { monotonic_ms: 20 },
        );
        assert!(
            nl2_wait_until(Duration::from_secs(2), || {
                let decisions = lock(&inner.app_lifecycle).decisions_in_flight;
                decisions == 0 && lock(&inner.background_at_ms).is_none()
            }),
            "Tauri-channel resume decision completes"
        );
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "Foregrounded alone is not an authorization source"
        );
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);

        keel_platform::LifecycleSink::on_lifecycle_event(
            &bridge,
            LifecycleEvent::ScreenLocked { monotonic_ms: 30 },
        );
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, true]
        );
        assert_eq!(*lock(&inner.background_at_ms), Some(30));
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_unlock_clears_pause_when_foreground() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-unlock");
        let inner = Arc::new(inner);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        clear_messaging_slot(&inner);
        lock(&inner.background_paused_calls).clear();
        inner.set_messaging_background_paused(true);
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);

        let status = inner.unlock(PASSWORD).expect("unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false]
        );
        assert_eq!(
            lock(&inner.service_build_background_paused).last(),
            Some(&false),
            "service built by unlock inherits the cleared pause"
        );
        assert!(lock(&inner.messaging).is_some());
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_new_vault_commit_and_import_clear_pause() {
        let dir = temp_dir("bg-gate-commit");
        let inner = test_core(dir.clone());
        inner.set_messaging_background_paused(true);
        let preview = inner.begin_preview().unwrap();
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
            .expect("commit");
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false]
        );
        assert_eq!(
            lock(&inner.service_build_background_paused).last(),
            Some(&false)
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("bg-gate-import");
        let inner = test_core(dir.clone());
        inner.set_messaging_background_paused(true);
        inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .expect("import");
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false]
        );
        assert_eq!(
            lock(&inner.service_build_background_paused).last(),
            Some(&false)
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_session_login_gate_active_clears_after_success() {
        let (dir, state, inner, http, _tokens, ws, address) =
            invalidation_login_fixture("bg-gate-session-login", None, 4409);
        write_marker_file(&dir, Some(&account_tag(&address)), 4409);
        inner.set_messaging_background_paused(true);
        let unlocked = tauri::async_runtime::block_on(state.unlock(PASSWORD.to_string()))
            .expect("explicit unlock");
        assert!(matches!(unlocked.state, VaultState::Unlocked));
        assert!(inner.session_invalidation_active());
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "gate-blocked unlock must leave the pause in place"
        );

        nl2_push_login(&http, &address);
        let status = tauri::async_runtime::block_on(state.session_login())
            .expect("gate-active login");
        assert!(status.logged_in);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false]
        );
        assert!(lock(&inner.ws).is_some());
        assert!(nl2_wait_until(Duration::from_secs(3), || ws.connects() >= 1));
        let _ = tauri::async_runtime::block_on(state.session_logout());
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_unlock_while_explicitly_backgrounded_stays_paused() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-unlock-bg");
        let inner = Arc::new(inner);
        inner
            .lock_with_reason(VaultLockReason::Manual)
            .expect("lock");
        clear_messaging_slot(&inner);
        lock(&inner.background_paused_calls).clear();
        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));

        let status = inner.unlock(PASSWORD).expect("unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "unlock while explicitly backgrounded must not clear pause"
        );
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);
        assert_eq!(
            lock(&inner.service_build_background_paused).last(),
            Some(&true),
            "rebuilt service inherits the background pause"
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_first_open_ready_inherits_pause() {
        let dir = temp_dir("bg-gate-first-open-ready");
        let _address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        assert!(lock(&inner.service_build_background_paused).is_empty());

        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        let status = inner.unlock(PASSWORD).expect("unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert_eq!(
            lock(&inner.service_build_background_paused).as_slice(),
            &[true],
            "first open_ready after background inherits paused"
        );
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(lock(&inner.background_paused_calls).as_slice(), &[true]);
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_account_delete_unlock_clears_pause_without_starting_messaging() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-delete-unlock");
        let inner = Arc::new(inner);
        let address = inner
            .session()
            .expect("session")
            .chat_address()
            .expect("address");
        inner
            .write_account_delete_marker(&AccountDeleteMarker::Intent {
                address,
                nonce: keel_session::generate_account_delete_nonce().expect("nonce"),
            })
            .expect("marker");
        lock(&inner.background_paused_calls).clear();
        inner.set_messaging_background_paused(true);
        let boundaries_before = lock(&inner.open_ready_boundaries).len();
        let state = CoreState {
            inner: Arc::clone(&inner),
        };

        let status = tauri::async_runtime::block_on(
            state.account_delete_unlock(PASSWORD.to_string()),
        )
        .expect("delete unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false]
        );
        assert_eq!(
            lock(&inner.open_ready_boundaries).len(),
            boundaries_before,
            "account delete unlock must not build messaging"
        );
        assert!(!inner.session().expect("session").network_enabled());
        assert!(lock(&inner.ws).is_none());
        assert_eq!(
            inner.platform.clear_delivered_notifications_attempts(),
            0
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct BackgroundPauseHookState {
        block_first: bool,
        first_value: Option<bool>,
        entered: bool,
        released: bool,
        calls: Vec<bool>,
    }

    struct BackgroundPauseHookControl {
        state: Mutex<BackgroundPauseHookState>,
        wake: Condvar,
    }

    impl BackgroundPauseHookControl {
        fn new() -> Self {
            Self {
                state: Mutex::new(BackgroundPauseHookState {
                    block_first: true,
                    first_value: None,
                    entered: false,
                    released: false,
                    calls: Vec::new(),
                }),
                wake: Condvar::new(),
            }
        }

        fn install(inner: &CoreInner) -> Arc<Self> {
            let control = Arc::new(Self::new());
            let hook_control = Arc::clone(&control);
            *lock(&inner.background_pause_apply_hook) = Some(Arc::new(move |paused| {
                let mut state = lock(&hook_control.state);
                state.calls.push(paused);
                if state.block_first {
                    state.block_first = false;
                    state.first_value = Some(paused);
                    state.entered = true;
                    hook_control.wake.notify_all();
                    while !state.released {
                        state = match hook_control.wake.wait(state) {
                            Ok(guard) => guard,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                    }
                }
            }));
            control
        }

        fn wait_entered(&self) -> bool {
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut state = lock(&self.state);
            loop {
                if state.entered {
                    return true;
                }
                let now = Instant::now();
                if now >= deadline {
                    return false;
                }
                let (next, timeout) = match self.wake.wait_timeout(state, deadline - now) {
                    Ok(result) => result,
                    Err(poisoned) => poisoned.into_inner(),
                };
                state = next;
                if timeout.timed_out() && !state.entered {
                    return false;
                }
            }
        }

        fn release(&self) {
            let mut state = lock(&self.state);
            state.released = true;
            self.wake.notify_all();
        }

        fn first_value(&self) -> Option<bool> {
            lock(&self.state).first_value
        }

        fn calls(&self) -> Vec<bool> {
            lock(&self.state).calls.clone()
        }
    }

    fn wait_background_pause_worker_converged(inner: &CoreInner, expected: bool) -> bool {
        nl2_wait_until(Duration::from_secs(3), || {
            let desired_generation = inner.messaging_background_generation.load(Ordering::SeqCst);
            let applied_generation = inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst);
            if applied_generation < desired_generation
                || inner.messaging_background_paused.load(Ordering::SeqCst) != expected
            {
                return false;
            }
            let applications = lock(&inner.background_pause_applications);
            applications.last().copied() == Some(expected)
        })
    }

    #[test]
    fn background_gate_worker_latest_true_then_false_wins() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-worker-true-false");
        let inner = Arc::new(inner);
        lock(&inner.background_paused_calls).clear();
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);

        inner.set_messaging_background_paused(true);
        assert!(control.wait_entered(), "worker blocks in first pause apply");
        assert_eq!(control.first_value(), Some(true));
        assert!(
            lock(&inner.background_pause_applications).is_empty(),
            "worker is blocked before recording the first apply"
        );

        inner.set_messaging_background_paused(false);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        control.release();
        assert!(
            wait_background_pause_worker_converged(&inner, false),
            "worker converges to the latest unpaused request"
        );
        {
            let applications = lock(&inner.background_pause_applications);
            assert_eq!(applications.as_slice(), &[true, false]);
        }
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(
            lock(&inner.background_pause_applications).last().copied(),
            Some(false),
            "older paused request must not overwrite a newer unpause"
        );
        assert_eq!(control.calls(), vec![true, false]);
        *lock(&inner.background_pause_apply_hook) = None;
        clear_messaging_slot(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_worker_latest_false_then_true_wins() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-worker-false-true");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(
            wait_background_pause_worker_converged(&inner, true),
            "initial pause reaches the worker"
        );
        lock(&inner.background_paused_calls).clear();
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);

        inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in first unpause apply");
        assert_eq!(control.first_value(), Some(false));
        assert!(
            lock(&inner.background_pause_applications).is_empty(),
            "worker is blocked before recording the first apply"
        );

        inner.set_messaging_background_paused(true);
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        control.release();
        assert!(
            wait_background_pause_worker_converged(&inner, true),
            "worker converges to the latest paused request"
        );
        {
            let applications = lock(&inner.background_pause_applications);
            assert_eq!(applications.as_slice(), &[false, true]);
        }
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(
            lock(&inner.background_pause_applications).last().copied(),
            Some(true),
            "older unpause request must not overwrite a newer pause"
        );
        assert_eq!(control.calls(), vec![false, true]);
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_worker_spawn_failure_applies_synchronously_fail_closed() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-worker-spawn-fail");
        let inner = Arc::new(inner);
        lock(&inner.background_paused_calls).clear();
        lock(&inner.background_pause_applications).clear();
        inner
            .fail_background_worker_spawn
            .store(true, Ordering::SeqCst);

        inner.set_messaging_background_paused(true);
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert!(
            lock(&inner.messaging_background_worker_sender).is_none(),
            "failed worker spawn must not retain a sender"
        );
        assert_eq!(
            lock(&inner.background_pause_applications).as_slice(),
            &[true],
            "spawn failure applies the pause synchronously fail-closed"
        );
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            1,
            "synchronous fallback records the applied generation"
        );

        inner.set_messaging_background_paused(false);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert!(
            lock(&inner.messaging_background_worker_sender).is_none(),
        );
        assert_eq!(
            lock(&inner.background_pause_applications).as_slice(),
            &[true, false],
            "spawn failure applies the unpause synchronously as well"
        );
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            2,
            "synchronous unpause records the applied generation"
        );
        assert!(
            inner.wait_for_foreground_messaging_resume(),
            "foreground read proceeds after synchronous unpause"
        );

        inner.set_messaging_background_paused(true);
        inner.set_messaging_background_paused(true);
        assert_eq!(
            lock(&inner.background_pause_applications).as_slice(),
            &[true, false, true],
            "unchanged repeated requests do not repeat kernel transitions"
        );
        assert_eq!(
            lock(&inner.background_paused_calls).as_slice(),
            &[true, false, true, true]
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_open_ready_inherits_without_slot_lock_or_unpaused_window() {
        let dir = temp_dir("bg-gate-open-ready-slot");
        let _address = locked_vault_fixture(&dir);
        let (inner, _clock, _events) = test_core_ports(dir.clone());
        let inner = Arc::new(inner);
        inner.on_native_app_lifecycle("background");
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert!(lock(&inner.messaging_background_worker_sender).is_some());
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);

        let unlock_inner = Arc::clone(&inner);
        let handle = std::thread::spawn(move || unlock_inner.unlock(PASSWORD));
        assert!(
            control.wait_entered(),
            "builder blocks while adopting the inherited pause"
        );
        assert_eq!(control.first_value(), Some(true));
        assert!(
            nl2_wait_until(Duration::from_secs(2), || inner.messaging
                .try_lock()
                .is_ok()),
            "builder must not hold the messaging slot lock while pausing"
        );
        assert!(
            lock(&inner.messaging).is_none(),
            "fresh service is not published before its inherited pause applies"
        );
        assert!(
            lock(&inner.background_pause_applications).is_empty(),
            "blocked builder has not completed the pause apply yet"
        );

        control.release();
        let status = handle.join().expect("unlock thread").expect("unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert_eq!(
            lock(&inner.service_build_background_paused).last(),
            Some(&true),
            "first build recorded the background desired state"
        );
        assert_eq!(
            lock(&inner.background_pause_applications).last(),
            Some(&true),
            "fresh service was paused before publication"
        );
        assert!(
            lock(&inner.messaging).is_some(),
            "service is cached after the inherited pause applied"
        );
        assert!(
            inner.messaging_background_paused.load(Ordering::SeqCst),
            "background desired state stays paused after first build"
        );
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_gate_destroy_background_then_resume_recovers_via_worker() {
        let (dir, inner, _clock, _events) = imported_core("bg-gate-destroy-resume");
        let inner = Arc::new(inner);
        lock(&inner.background_paused_calls).clear();
        lock(&inner.background_pause_applications).clear();

        inner.on_native_app_lifecycle("background");
        assert!(
            wait_background_pause_worker_converged(&inner, true),
            "background from detach pauses the cached service via worker"
        );
        assert_eq!(
            lock(&inner.background_pause_applications).last().copied(),
            Some(true)
        );

        inner.on_native_app_lifecycle("resume");
        assert!(
            nl2_wait_until(Duration::from_secs(3), || {
                let state = lock(&inner.app_lifecycle);
                state.decisions_in_flight == 0
                    && state.foreground_authorized == Some(state.generation)
                    && !inner.messaging_background_paused.load(Ordering::SeqCst)
            }),
            "resume authorization clears the desired pause"
        );
        assert!(
            wait_background_pause_worker_converged(&inner, false),
            "resume clears the cached service pause via worker"
        );
        assert_eq!(
            lock(&inner.background_pause_applications).last().copied(),
            Some(false)
        );
        assert_eq!(
            lock(&inner.background_paused_calls).last().copied(),
            Some(false)
        );
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn spawn_foreground_command(
        state: CoreState,
        operation: impl FnOnce(CoreState) -> Result<(), CommandError> + Send + 'static,
    ) -> (
        std::sync::mpsc::Receiver<()>,
        std::thread::JoinHandle<Result<(), CommandError>>,
    ) {
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let result = operation(state);
            let _ = done_tx.send(());
            result
        });
        (done_rx, handle)
    }

    #[test]
    fn foreground_messaging_resume_reads_wait_for_pending_unpause() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-reads-wait");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&inner, true));
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);

        inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in unpause apply");
        assert_eq!(control.first_value(), Some(false));
        assert!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst)
                < inner.messaging_background_generation.load(Ordering::SeqCst),
            "unpause is still pending before the hook is released"
        );

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let conversation_state = state.clone();
        let (conversation_done, conversation_rx) = std::sync::mpsc::channel();
        let conversation_reader = std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(conversation_state.conversation_list());
            let _ = conversation_done.send(());
            result
        });
        let message_state = state.clone();
        let (message_done, message_rx) = std::sync::mpsc::channel();
        let message_reader = std::thread::spawn(move || {
            let result =
                tauri::async_runtime::block_on(message_state.message_list(MessageListRequest {
                    address: test_peer_address(0x2A),
                    before_seq: None,
                    limit: 20,
                }));
            let _ = message_done.send(());
            result
        });
        let reveal_state = state.clone();
        let (reveal_done, reveal_rx) = std::sync::mpsc::channel();
        let reveal_reader = std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(reveal_state.message_reveal(
                MessageRevealRequest {
                    address: test_peer_address(0x2A),
                    message_id: "QkJCQkJCQkJCQkJCQkJCQg".to_owned(),
                },
            ));
            let _ = reveal_done.send(());
            result
        });
        let peer_state = state.clone();
        let (peer_done, peer_rx) = std::sync::mpsc::channel();
        let peer_reader = std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(peer_state.message_peer_get(
                MessagePeerGetRequest {
                    message_id: "A".repeat(22),
                },
            ));
            let _ = peer_done.send(());
            result
        });
        assert!(
            nl2_wait_until(Duration::from_secs(3), || {
                inner.foreground_resume_waiters.load(Ordering::SeqCst) == 4
            }),
            "all four readers park on the unpause condvar"
        );
        assert!(conversation_rx.try_recv().is_err(), "conversation_list waits for unpause");
        assert!(message_rx.try_recv().is_err(), "message_list waits for unpause");
        assert!(reveal_rx.try_recv().is_err(), "message_reveal waits for unpause");
        assert!(peer_rx.try_recv().is_err(), "message_peer_get waits for unpause");

        control.release();
        conversation_reader
            .join()
            .expect("conversation reader")
            .expect("conversation_list succeeds after unpause");
        message_reader
            .join()
            .expect("message reader")
            .expect("message_list succeeds after unpause");
        let reveal_result = reveal_reader.join().expect("reveal reader");
        let reveal_error = match reveal_result {
            Ok(_) => panic!("missing message stays not found after unpause"),
            Err(error) => error,
        };
        assert_eq!(reveal_error.code, ErrorCode::NotFound);
        let peer_response = peer_reader
            .join()
            .expect("peer reader")
            .expect("message_peer_get succeeds after unpause");
        assert!(peer_response.address.is_none());
        assert!(wait_background_pause_worker_converged(&inner, false));
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_background_desired_fails_closed_without_waiting() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-background");
        let inner = Arc::new(inner);
        let control = BackgroundPauseHookControl::install(&inner);
        inner.set_messaging_background_paused(true);
        assert!(control.wait_entered(), "worker blocks inside pause apply");

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let started = Instant::now();
        assert!(!inner.wait_for_foreground_messaging_resume());
        let error = tauri::async_runtime::block_on(state.conversation_list())
            .expect_err("backgrounded read fails closed");
        assert_eq!(error.code, ErrorCode::Internal);
        let send_error = tauri::async_runtime::block_on(state.message_send(MessageSendRequest {
            to: test_peer_address(0x2A),
            client_id: "fg-resume-background-send".to_owned(),
            kind: keel_contracts::messaging::MessageKind::Text,
            text: Some("hello".to_owned()),
            attachments: None,
            reply_to: None,
        }))
        .map(|_| ())
        .expect_err("backgrounded send fails closed");
        assert_eq!(send_error.code, ErrorCode::Internal);
        let mark_error =
            tauri::async_runtime::block_on(state.conversation_mark_read(test_peer_address(0x2B)))
                .map(|_| ())
                .expect_err("backgrounded mark_read fails closed");
        assert_eq!(mark_error.code, ErrorCode::Internal);
        let request_error = tauri::async_runtime::block_on(state.request_list())
            .map(|_| ())
            .expect_err("backgrounded request_list fails closed");
        assert_eq!(request_error.code, ErrorCode::Internal);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "backgrounded commands return without waiting for the blocked worker"
        );

        control.release();
        assert!(wait_background_pause_worker_converged(&inner, true));
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_background_takeover_exits_wait_and_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-takeover");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&inner, true));
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);
        inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in unpause apply");
        assert_eq!(control.first_value(), Some(false));

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let result = tauri::async_runtime::block_on(state.conversation_list());
            let _ = done_tx.send(());
            result
        });
        assert!(
            nl2_wait_until(Duration::from_secs(3), || {
                inner.foreground_resume_waiters.load(Ordering::SeqCst) == 1
            }),
            "reader parks on the unpause condvar while unpause is pending"
        );
        assert!(done_rx.try_recv().is_err(), "reader waits while unpause is pending");

        inner.set_messaging_background_paused(true);
        assert!(
            done_rx.recv_timeout(Duration::from_millis(500)).is_ok(),
            "background takeover wakes the waiting reader before the worker finishes"
        );
        let error = reader
            .join()
            .expect("reader")
            .expect_err("background takeover fails closed");
        assert_eq!(error.code, ErrorCode::Internal);

        control.release();
        assert!(wait_background_pause_worker_converged(&inner, true));
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_times_out_and_fails_closed() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-timeout");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&inner, true));
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);
        inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in unpause apply");
        *lock(&inner.foreground_messaging_resume_timeout) = Some(Duration::from_millis(100));

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let started = Instant::now();
        let error = tauri::async_runtime::block_on(state.conversation_list())
            .expect_err("timed out resume fails closed");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(started.elapsed() >= Duration::from_millis(50));
        assert!(started.elapsed() < Duration::from_secs(3));
        let send_started = Instant::now();
        let send_error = tauri::async_runtime::block_on(state.message_send(MessageSendRequest {
            to: test_peer_address(0x2A),
            client_id: "fg-resume-timeout-send".to_owned(),
            kind: keel_contracts::messaging::MessageKind::Text,
            text: Some("hello".to_owned()),
            attachments: None,
            reply_to: None,
        }))
        .map(|_| ())
        .expect_err("timed out send fails closed");
        assert_eq!(send_error.code, ErrorCode::Internal);
        assert!(send_started.elapsed() >= Duration::from_millis(50));

        control.release();
        assert!(wait_background_pause_worker_converged(&inner, false));
        *lock(&inner.foreground_messaging_resume_timeout) = None;
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_records_generation_without_cached_service() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-no-service");
        let inner = Arc::new(inner);
        clear_messaging_slot(&inner);
        inner.set_messaging_background_paused(true);
        assert!(nl2_wait_until(Duration::from_secs(3), || {
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst)
                >= inner.messaging_background_generation.load(Ordering::SeqCst)
                && inner.messaging_background_paused.load(Ordering::SeqCst)
        }));
        assert!(!inner.wait_for_foreground_messaging_resume());

        inner.set_messaging_background_paused(false);
        assert!(nl2_wait_until(Duration::from_secs(3), || {
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst)
                >= inner.messaging_background_generation.load(Ordering::SeqCst)
                && !inner.messaging_background_paused.load(Ordering::SeqCst)
        }));
        assert!(inner.wait_for_foreground_messaging_resume());
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_expanded_commands_wait_before_kernel() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-expanded");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&inner, true));
        lock(&inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&inner);
        inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in unpause apply");
        assert_eq!(control.first_value(), Some(false));

        let state = CoreState {
            inner: Arc::clone(&inner),
        };
        let (mark_read_done, mark_read) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.conversation_mark_read(test_peer_address(0x2A)))
                .map(|_| ())
        });
        let (pin_done, pin) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(
                state.conversation_pin_set(test_peer_address(0x2B), true),
            )
            .map(|_| ())
        });
        let (sync_done, sync) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.sync_pull(SyncPullRequest {
                cursor: None,
                limit: Some(10),
            }))
            .map(|_| ())
        });
        let (profile_done, profile) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.profile_get()).map(|_| ())
        });
        let (block_done, block) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.block_list(Some(BlockListRequest {
                local_only: Some(true),
            })))
            .map(|_| ())
        });
        let (send_done, send) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.message_send(MessageSendRequest {
                to: test_peer_address(0x2C),
                client_id: "fg-resume-expanded-send".to_owned(),
                kind: keel_contracts::messaging::MessageKind::Text,
                text: Some("hello".to_owned()),
                attachments: None,
                reply_to: None,
            }))
            .map(|_| ())
        });
        let (ack_done, ack) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.message_ack(MessageAckRequest {
                ids: vec!["QkJCQkJCQkJCQkJCQkJCQg".to_owned()],
            }))
            .map(|_| ())
        });
        let (request_done, request) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.request_list()).map(|_| ())
        });

        assert!(
            nl2_wait_until(Duration::from_secs(3), || {
                inner.foreground_resume_waiters.load(Ordering::SeqCst) == 8
            }),
            "all eight commands park on the unpause condvar"
        );
        for (done, label) in [
            (&mark_read_done, "conversation_mark_read"),
            (&pin_done, "conversation_pin_set"),
            (&sync_done, "sync_pull"),
            (&profile_done, "profile_get"),
            (&block_done, "block_list"),
            (&send_done, "message_send"),
            (&ack_done, "message_ack"),
            (&request_done, "request_list"),
        ] {
            assert!(done.try_recv().is_err(), "{label} waits for unpause");
        }

        control.release();
        mark_read
            .join()
            .expect("mark_read thread")
            .expect("conversation_mark_read succeeds after unpause");
        pin.join()
            .expect("pin thread")
            .expect("conversation_pin_set succeeds after unpause");
        sync.join()
            .expect("sync thread")
            .expect("sync_pull succeeds after unpause");
        profile
            .join()
            .expect("profile thread")
            .expect("profile_get succeeds after unpause");
        block
            .join()
            .expect("block thread")
            .expect("block_list succeeds after unpause");
        let send_error = send
            .join()
            .expect("send thread")
            .expect_err("closed network gate answers NETWORK, not INTERNAL");
        assert_eq!(send_error.code, ErrorCode::Network);
        let ack_error = ack
            .join()
            .expect("ack thread")
            .expect_err("closed network gate answers NETWORK, not INTERNAL");
        assert_eq!(ack_error.code, ErrorCode::Network);
        let request_error = request
            .join()
            .expect("request thread")
            .expect_err("closed network gate answers NETWORK, not INTERNAL");
        assert_eq!(request_error.code, ErrorCode::Network);
        assert!(wait_background_pause_worker_converged(&inner, false));
        *lock(&inner.background_pause_apply_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_request_list_succeeds_after_unpause() {
        let (state, dir) = relations_sync_core("fg-resume-request-list");
        let (http, _address) = tauri::async_runtime::block_on(mock_relations_service(&state.inner));
        http.push(200, b"{\"requests\":[]}".to_vec());

        state.inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&state.inner, true));
        lock(&state.inner.background_pause_applications).clear();
        let control = BackgroundPauseHookControl::install(&state.inner);
        state.inner.set_messaging_background_paused(false);
        assert!(control.wait_entered(), "worker blocks in unpause apply");

        let (done_rx, handle) = spawn_foreground_command(state.clone(), |state| {
            tauri::async_runtime::block_on(state.request_list()).map(|_| ())
        });
        assert!(
            nl2_wait_until(Duration::from_secs(3), || {
                state.inner.foreground_resume_waiters.load(Ordering::SeqCst) == 1
            }),
            "request_list parks on the unpause condvar"
        );
        assert!(done_rx.try_recv().is_err(), "request_list waits for unpause");

        control.release();
        handle
            .join()
            .expect("request thread")
            .expect("request_list succeeds after unpause");
        assert!(wait_background_pause_worker_converged(&state.inner, false));
        *lock(&state.inner.background_pause_apply_hook) = None;
        nl2_shutdown(&state.inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_store_publishes_desired_and_generation_atomically() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-store-atomic");
        let inner = Arc::new(inner);
        inner.set_messaging_background_paused(true);
        assert!(wait_background_pause_worker_converged(&inner, true));
        let paused_generation = inner.messaging_background_generation.load(Ordering::SeqCst);
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            paused_generation
        );

        let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let hook_gate = Arc::clone(&gate);
        *lock(&inner.background_pause_store_hook) = Some(Arc::new(move |_paused| {
            let (state, wake) = &*hook_gate;
            let mut state = lock(state);
            state.0 = true;
            wake.notify_all();
            while !state.1 {
                state = match wake.wait(state) {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
        }));

        let toggler = Arc::clone(&inner);
        let toggle = std::thread::spawn(move || {
            toggler.set_messaging_background_paused(false);
        });
        {
            let (state, wake) = &*gate;
            let mut state = lock(state);
            let deadline = Instant::now() + Duration::from_secs(3);
            while !state.0 {
                let now = Instant::now();
                assert!(now < deadline, "store hook entered");
                state = match wake.wait_timeout(state, deadline - now) {
                    Ok((guard, _)) => guard,
                    Err(poisoned) => poisoned.into_inner().0,
                };
            }
        }
        // The P1 interleaving is materialized: desired already swapped to
        // false, generation not yet bumped, and the kernel gate still paused.
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            inner.messaging_background_generation.load(Ordering::SeqCst),
            paused_generation
        );
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            paused_generation
        );

        let waiter_inner = Arc::clone(&inner);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let resumed = waiter_inner.wait_for_foreground_messaging_resume();
            let _ = done_tx.send(resumed);
        });
        assert!(
            done_rx.recv_timeout(Duration::from_millis(120)).is_err(),
            "reader blocks on the store progress lock instead of seeing the torn pair"
        );
        assert_eq!(
            inner.foreground_resume_waiters.load(Ordering::SeqCst),
            0,
            "reader cannot reach the condvar while the store holds the progress lock"
        );

        {
            let (state, wake) = &*gate;
            let mut state = lock(state);
            state.1 = true;
            wake.notify_all();
        }
        toggle.join().expect("toggler thread");
        assert!(
            done_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("waiter finishes after the unpause is applied"),
            "reader returns true only after the worker unpaused the database"
        );
        waiter.join().expect("waiter thread");
        assert!(wait_background_pause_worker_converged(&inner, false));
        *lock(&inner.background_pause_store_hook) = None;
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreground_messaging_resume_sync_fallback_without_service_records_generation() {
        let (dir, inner, _clock, _events) = imported_core("fg-resume-sync-no-service");
        let inner = Arc::new(inner);
        clear_messaging_slot(&inner);
        inner
            .fail_background_worker_spawn
            .store(true, Ordering::SeqCst);

        inner.set_messaging_background_paused(true);
        assert!(inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            inner.messaging_background_generation.load(Ordering::SeqCst)
        );
        assert!(!inner.wait_for_foreground_messaging_resume());

        inner.set_messaging_background_paused(false);
        assert!(!inner.messaging_background_paused.load(Ordering::SeqCst));
        assert_eq!(
            inner
                .messaging_background_applied_generation
                .load(Ordering::SeqCst),
            inner.messaging_background_generation.load(Ordering::SeqCst)
        );
        assert!(lock(&inner.messaging_background_worker_sender).is_none());
        let started = Instant::now();
        assert!(inner.wait_for_foreground_messaging_resume());
        assert!(started.elapsed() < Duration::from_millis(500));
        nl2_shutdown(&inner);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
