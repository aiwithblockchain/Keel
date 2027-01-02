use keel_contracts::account::{
    AccountDeleteRequest, AccountDeleteResponse, AccountDeleteStatusResponse,
};
use keel_contracts::address::{AddressValidateRequest, AddressValidateResponse};
use keel_contracts::cache::{CacheClearRequest, CacheClearResponse, CacheStatsResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::media::{
    MediaAckRequest, MediaAckResponse, MediaCancelRequest, MediaCancelResponse,
    MediaDownloadRequest, MediaDownloadResponse, MediaUploadRequest, MediaUploadResponse,
};
use keel_contracts::messaging::{
    BlockListRequest, BlockListResponse, BlockRemoveResponse, BlockRequest, BlockedAddress,
    ContactNoteSetRequest,
    ContactNoteSetResponse, ConversationListResponse, ConversationLocalDeleteResponse,
    ConversationMarkReadResponse, ConversationPreferenceResponse, ConversationSummary,
    DirectoryLookupRequest, DirectoryLookupResponse, MessageAckRequest, MessageAckResponse,
    MessageListRequest, MessageListResponse, MessagePeerGetRequest, MessagePeerGetResponse,
    MessageRevealRequest, MessageRevealResponse, MessageRetryRequest, MessageRetryResponse,
    MessageSendRequest, MessageSendResponse,
    NetworkEnableResponse, NetworkProbeResponse, PeerProfileGetRequest, PeerProfileGetResponse,
    ProfileGetResponse, ProfileSetRequest, ProfileSetResponse, RelationsSyncRequest,
    RelationsSyncResponse, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    RequestRejectResponse, SessionLogoutResponse, SessionStatus, SyncPullRequest, SyncPullResponse,
};
use keel_contracts::push::PushState;
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
use keel_contracts::settings::{Settings, SettingsUpdateRequest};
use keel_contracts::terms::{TermsAcceptRequest, TermsStatus};
use keel_contracts::vault::{
    MnemonicConfirmation, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultImportRequest, VaultLockReason, VaultState, VaultStatus,
    VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_session::{AppAccountTokenResponse, AppStoreVerifyRequest, MembershipStatus};
use tauri::State;

use crate::core::CoreState;

/// Gate wrapper for non-whitelisted commands: a terminal session
/// invalidation marker rejects with VAULT_LOCKED before any platform, media,
/// settings or vault work starts.
fn guard_not_invalidated(state: &State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_not_invalidated()
}

#[tauri::command(rename_all = "camelCase")]
pub async fn core_init(
    state: State<'_, CoreState>,
    locale: String,
    app_version: String,
) -> Result<CoreInitResponse, CommandError> {
    state.init(locale, app_version).await
}

/// Read-only recovery: re-emits the current authoritative AppState after the
/// WebView's AppState listeners have attached. Forced replay bypasses the
/// last-emitted dedupe so an active signal sent before listeners attached is
/// never lost.
#[tauri::command]
pub fn app_state_replay(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.replay_app_state();
    Ok(())
}

#[tauri::command]
pub fn vault_preview_mnemonic(
    state: State<'_, CoreState>,
) -> Result<MnemonicPreviewResponse, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.preview_mnemonic()
}

#[tauri::command]
pub fn vault_cancel_preview(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_invalidation_onboarding()?;
    state.cancel_preview();
    Ok(())
}

#[tauri::command]
pub fn vault_secret_preview_begin(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.secret_preview_begin()
}

#[tauri::command]
pub fn vault_secret_preview_end(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.secret_preview_end();
    Ok(())
}

#[tauri::command]
pub fn clipboard_clear(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state
        .platform()
        .clear_clipboard()
        .map_err(|_| crate::error::internal())
}

/// Reads the system clipboard for the import screen's Paste button. The UI
/// calls this only on an explicit click; null means "nothing usable".
#[tauri::command]
pub fn clipboard_read_text(state: State<'_, CoreState>) -> Result<Option<String>, CommandError> {
    guard_not_invalidated(&state)?;
    state
        .platform()
        .read_clipboard_text()
        .map_err(|_| crate::error::internal())
}

/// Copies a ready image file into the system clipboard as a content URI
/// backed by the shell's clipboard staging directory. Malformed input fails
/// with INVALID_INPUT; an unreadable, empty, oversized or mismatching file
/// and any staging/clipboard failure answer false.
#[tauri::command]
pub async fn clipboard_write_image(
    state: State<'_, CoreState>,
    path: String,
    mime: String,
) -> Result<bool, CommandError> {
    guard_not_invalidated(&state)?;
    let mime =
        crate::clipboard_image::normalize_mime(&mime).ok_or_else(crate::error::invalid_input)?;
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(data_dir) = platform.app_data_dir() else {
            return Ok(false);
        };
        let allowed_root = data_dir
            .join(crate::core::MEDIA_ROOT_DIR)
            .join(crate::core::MEDIA_SHELL_DIR);
        let bytes = match crate::clipboard_image::read_for_clipboard(&path, mime, &allowed_root) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(false),
            Err(()) => return Err(crate::error::invalid_input()),
        };
        Ok(platform
            .write_clipboard_image(&bytes, mime)
            .unwrap_or(false))
    })
    .await
    .map_err(|_| crate::error::internal())?
}

/// Opaque marker of the clipboard text at export time; the export page pairs
/// it with `clipboard_clear_if_unchanged` on its own timer. This command stays
/// behind the terminal invalidation gate.
pub(crate) fn clipboard_mark_impl(state: &CoreState) -> Result<String, CommandError> {
    state.guard_not_invalidated()?;
    state.clipboard_mark()
}

#[tauri::command]
pub fn clipboard_mark(state: State<'_, CoreState>) -> Result<String, CommandError> {
    clipboard_mark_impl(state.inner())
}

/// Clears the clipboard only when its text still matches `mark`; a stale,
/// missing or empty mark leaves the user's clipboard untouched.
///
/// CAS-only invalidation whitelist: allowed while a terminal invalidation
/// marker is active because it only compares/clears the clipboard and never
/// touches the vault, marker, database, messaging service or network.
pub(crate) fn clipboard_clear_if_unchanged_impl(
    state: &CoreState,
    mark: &str,
) -> Result<bool, CommandError> {
    state.clipboard_clear_if_unchanged(mark)
}

#[tauri::command]
pub fn clipboard_clear_if_unchanged(
    state: State<'_, CoreState>,
    mark: String,
) -> Result<bool, CommandError> {
    clipboard_clear_if_unchanged_impl(state.inner(), &mark)
}

/// Reads OS permission state without prompting. Returns a flat tuple because
/// this crate has no direct serde dependency; the TS adapter rebuilds the
/// contracts `PermissionState` object from it.
#[tauri::command]
pub fn permission_get(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    guard_not_invalidated(&state)?;
    Ok(state.platform().permission_state(&kind).into_tuple())
}

#[tauri::command]
pub async fn permission_request(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    guard_not_invalidated(&state)?;
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || platform.request_permission(&kind))
        .await
        .map_err(|_| crate::error::internal())?
        .map(crate::platform::PermissionInfo::into_tuple)
        .map_err(|_| crate::error::internal())
}

/// Scanner support as `(supported, torch)`; read-only and shell-local (it is
/// not part of the shared core contract).
#[tauri::command]
pub fn scan_capabilities(state: State<'_, CoreState>) -> Result<(bool, bool), CommandError> {
    guard_not_invalidated(&state)?;
    Ok(state.platform().scan_capabilities())
}

/// Starts the camera preview and decode session. `false` means the session
/// never began (no activity, camera permission not granted, no camera); a
/// failure after a successful start arrives as a `scan-error` event. A repeat
/// call while a session runs answers `true`.
#[tauri::command]
pub async fn scan_start(state: State<'_, CoreState>) -> Result<bool, CommandError> {
    guard_not_invalidated(&state)?;
    let platform = state.platform().clone();
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Serialised with stop/torch so a stop cannot race a start's bind. The
        // lock is held across one vault load when the status is not cached yet
        // (disk read plus the biometric JNI availability query), so a concurrent
        // stop waits for that — the same bound a cold status read already has.
        let _gate = crate::scanner::command_lock();
        // A scan may not open behind the lock screen. The vault's own state is
        // the authority, and that query may block (vault mutex, disk, biometric
        // JNI), so no lock is held across it. The generation sampled around it
        // detects a lock that lands meanwhile: a lock before the query is seen
        // by the query; a lock between the query and this re-check moved the
        // generation; a lock after the re-check sets the flag that `begin`
        // inspects under the gate, and if `begin` got the gate first the lock
        // path's end() closes the session right after.
        let generation = crate::scanner::lock_generation();
        if !core.vault_unlocked() {
            return Ok(false);
        }
        if core.invalidation_active() {
            return Ok(false);
        }
        if crate::scanner::lock_generation() != generation {
            return Ok(false);
        }
        platform.scan_start()
    })
    .await
    .map_err(|_| crate::error::internal())?
    .map_err(|_| crate::error::internal())
}

/// Stops the session and removes the preview surface. Resolves only after the
/// shell has unbound its callbacks, so no scan event follows.
#[tauri::command]
pub async fn scan_stop(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _gate = crate::scanner::command_lock();
        platform.scan_stop()
    })
    .await
    .map_err(|_| crate::error::internal())?
    .map_err(|_| crate::error::internal())
}

/// Switches the torch; `false` means there is no torch or the switch failed.
#[tauri::command]
pub async fn scan_torch(state: State<'_, CoreState>, on: bool) -> Result<bool, CommandError> {
    guard_not_invalidated(&state)?;
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _gate = crate::scanner::command_lock();
        platform.scan_torch(on)
    })
    .await
    .map_err(|_| crate::error::internal())?
    .map_err(|_| crate::error::internal())
}

/// Voice output routing capabilities; a failed read reports speaker-only.
#[tauri::command]
pub async fn voice_route_capabilities() -> crate::voice_route::VoiceRouteCapabilities {
    if crate::core::process_invalidation_active() {
        return crate::voice_route::unsupported_capabilities();
    }
    tauri::async_runtime::spawn_blocking(crate::voice_route::capabilities)
        .await
        .unwrap_or_else(|_| crate::voice_route::unsupported_capabilities())
}

/// Requests a local voice output route. The boolean is the single failure
/// authority; `routeApplied`/`routeFailed` carry the applied route and reason.
#[tauri::command]
pub async fn voice_route_set(route: String) -> bool {
    if crate::core::process_invalidation_active() {
        return false;
    }
    let requested = crate::voice_route::parse_route_choice(&route);
    match tauri::async_runtime::spawn_blocking(move || crate::voice_route::set_route(&route)).await {
        Ok(applied) => applied,
        Err(_) => {
            if let Some(requested) = requested {
                crate::voice_route::publish_failure(
                    requested,
                    crate::voice_route::VoiceRouteFailureReason::Other,
                );
            }
            false
        }
    }
}

#[tauri::command]
pub async fn voice_route_proximity(active: bool) {
    if crate::core::process_invalidation_active() {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || crate::voice_route::set_proximity(active)).await;
}

#[tauri::command]
pub async fn voice_route_release() {
    if crate::core::process_invalidation_active() {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(crate::voice_route::release).await;
}

#[tauri::command]
pub fn open_app_settings(
    state: State<'_, CoreState>,
    target: Option<String>,
) -> Result<bool, CommandError> {
    guard_not_invalidated(&state)?;
    let notifications = target.as_deref() == Some("notifications");
    state
        .platform()
        .open_app_settings(notifications)
        .map_err(|_| crate::error::internal())
}

/// Saves a base64 PNG (without the `data:` prefix) to the device photo
/// library. Empty input fails closed with INVALID_INPUT; the file name is
/// sanitized to a safe basename before it reaches MediaStore.
#[tauri::command]
pub async fn save_image(
    state: State<'_, CoreState>,
    png_base64: String,
    file_name: String,
) -> Result<bool, CommandError> {
    guard_not_invalidated(&state)?;
    if png_base64.trim().is_empty() {
        return Err(crate::error::invalid_input());
    }
    let file_name = crate::platform::sanitize_image_file_name(&file_name);
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || platform.save_image(&png_base64, &file_name))
        .await
        .map_err(|_| crate::error::internal())?
        .map_err(|_| crate::error::internal())
}

/// Opens the system picker or camera; the core captures one reference and
/// adopts it into `drafts/` under the storage fence. `None` means the user
/// cancelled. The tuple shape matches `PermissionInfo`'s convention: this crate
/// has no serde dependency, so the TS adapter rebuilds
/// `{ path, previewPath, mime, width, height }`.
#[tauri::command]
pub async fn media_pick_image(
    state: State<'_, CoreState>,
    source: String,
) -> Result<Option<crate::media::PickedMediaTuple>, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_pick_image(source).await
}

/// Library multi-select (up to nine, in selection order). The camera and every
/// other source stay on `media_pick_image`.
#[tauri::command]
pub async fn media_pick_images(
    state: State<'_, CoreState>,
    source: String,
) -> Result<(Vec<crate::media::PickedMediaTuple>, u32), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_pick_images(source).await
}

#[tauri::command]
pub async fn media_image_to_jpeg(
    state: State<'_, CoreState>,
    path: String,
    original: Option<bool>,
) -> Result<(String, String, u32, u32, u64), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_image_to_jpeg(path, original.unwrap_or(false)).await
}

/// (id, name, image count) of each device album for the in-app picker.
#[tauri::command]
pub async fn media_library_albums(
    state: State<'_, CoreState>,
) -> Result<Vec<(String, String, u32)>, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_library_albums().await
}

/// (items, total, has_more) for one page of the picker grid; each item is
/// (id, thumb_path, width, height, taken_at). `album_id` "" lists all recent
/// photos.
#[tauri::command]
pub async fn media_library_list(
    state: State<'_, CoreState>,
    album_id: String,
    offset: u32,
    limit: u32,
) -> Result<(Vec<(String, String, u32, u32, u64)>, u32, bool), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_library_list(album_id, offset, limit).await
}

/// Cached larger JPEG preview path for one library item.
#[tauri::command]
pub async fn media_library_preview(
    state: State<'_, CoreState>,
    id: String,
) -> Result<String, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_library_preview(id).await
}

/// Copies the selected library items into drafts in selection order: ordered
/// picks plus the count that could not be read.
#[tauri::command]
pub async fn media_library_import(
    state: State<'_, CoreState>,
    ids: Vec<String>,
) -> Result<(Vec<crate::media::PickedMediaTuple>, u32), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_library_import(ids).await
}

#[tauri::command]
pub async fn media_record_start(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_record_start().await
}

/// Returns `(path, mime, durationMs, sizeBytes)`.
#[tauri::command]
pub async fn media_record_stop(
    state: State<'_, CoreState>,
) -> Result<(String, String, u64, u64), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_record_stop().await
}

#[tauri::command]
pub async fn media_record_cancel(state: State<'_, CoreState>) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.media_record_cancel().await
}

/// Deletes unfinished temp files; returns how many were removed.
#[tauri::command]
pub async fn media_cleanup_temp(state: State<'_, CoreState>) -> Result<u32, CommandError> {
    guard_not_invalidated(&state)?;
    // Core entry: storage fence first, then cleanup_ops (v7.1 order).
    state.media_cleanup_temp().await
}

/// Encrypts and uploads one object (main or preview). The plaintext rides as
/// an opaque handle to a shell temp file; the core seals the content key.
#[tauri::command]
pub async fn media_upload(
    state: State<'_, CoreState>,
    request: MediaUploadRequest,
) -> Result<MediaUploadResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_upload(request).await
}

/// Downloads, verifies and decrypts into a core-owned temp file. The response
/// carries the opaque handle; content keys never reach the WebView.
#[tauri::command]
pub async fn media_download(
    state: State<'_, CoreState>,
    request: MediaDownloadRequest,
) -> Result<MediaDownloadResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_download(request).await
}

#[tauri::command]
pub async fn media_ack(
    state: State<'_, CoreState>,
    request: MediaAckRequest,
) -> Result<MediaAckResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_ack(request).await
}

/// Flips the upload/download task's cancel flag. Async so the command body
/// (including the messaging-service lookup, which can touch the DB lock) runs
/// on the async runtime instead of the main thread.
#[tauri::command]
pub async fn media_cancel(
    state: State<'_, CoreState>,
    request: MediaCancelRequest,
) -> Result<MediaCancelResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.media_cancel(request)
}

#[tauri::command]
pub async fn network_enable(
    state: State<'_, CoreState>,
) -> Result<NetworkEnableResponse, CommandError> {
    state.network_enable().await
}

/// Read-only reachability probe; the shell only forwards it to the kernel.
#[tauri::command]
pub async fn network_probe(
    state: State<'_, CoreState>,
) -> Result<NetworkProbeResponse, CommandError> {
    state.network_probe().await
}

#[tauri::command]
pub async fn session_status(state: State<'_, CoreState>) -> Result<SessionStatus, CommandError> {
    state.session_status().await
}

#[tauri::command]
pub async fn session_login(state: State<'_, CoreState>) -> Result<SessionStatus, CommandError> {
    state.session_login().await
}

#[tauri::command]
pub async fn session_logout(
    state: State<'_, CoreState>,
) -> Result<SessionLogoutResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.session_logout().await
}

#[tauri::command]
pub async fn account_delete(
    state: State<'_, CoreState>,
    request: AccountDeleteRequest,
) -> Result<AccountDeleteResponse, CommandError> {
    state.guard_account_delete()?;
    state.account_delete(request).await
}

#[tauri::command]
pub async fn account_delete_unlock(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultStatus, CommandError> {
    state.account_delete_unlock(password).await
}

#[tauri::command]
pub async fn account_delete_status(
    state: State<'_, CoreState>,
) -> Result<AccountDeleteStatusResponse, CommandError> {
    state.account_delete_status().await
}

#[tauri::command]
pub async fn membership_status(
    state: State<'_, CoreState>,
) -> Result<MembershipStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.membership_status().await
}

#[tauri::command]
pub async fn membership_app_account_token(
    state: State<'_, CoreState>,
) -> Result<AppAccountTokenResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.membership_app_account_token().await
}

#[tauri::command]
pub async fn membership_submit_appstore(
    state: State<'_, CoreState>,
    request: AppStoreVerifyRequest,
) -> Result<MembershipStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.membership_submit_appstore(request).await
}

/// Cache stats and cleanup work while the vault is locked (S7 §4.1).
#[tauri::command]
pub async fn cache_stats_get(
    state: State<'_, CoreState>,
) -> Result<CacheStatsResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.cache_stats_get().await
}

#[tauri::command]
pub async fn cache_clear(
    state: State<'_, CoreState>,
    request: CacheClearRequest,
) -> Result<CacheClearResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.cache_clear(request).await
}

#[tauri::command]
pub async fn settings_get(state: State<'_, CoreState>) -> Result<Settings, CommandError> {
    guard_not_invalidated(&state)?;
    state.settings_get().await
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, CoreState>,
    request: SettingsUpdateRequest,
) -> Result<Settings, CommandError> {
    guard_not_invalidated(&state)?;
    state.settings_update(request).await
}

#[tauri::command]
pub async fn directory_lookup(
    state: State<'_, CoreState>,
    request: DirectoryLookupRequest,
) -> Result<DirectoryLookupResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.directory_lookup(request).await
}

/// Answers whether an address is a valid mainnet chat address. A malformed
/// address is an answer (`valid: false`), not a command error; `canonical` is
/// the lowercase form and never a display transformation.
#[tauri::command]
pub fn address_validate(
    state: State<'_, CoreState>,
    request: AddressValidateRequest,
) -> AddressValidateResponse {
    if state.invalidation_active() {
        return AddressValidateResponse {
            valid: false,
            canonical: None,
        };
    }
    keel_session::address::validate(&request)
}

#[tauri::command]
pub async fn message_send(
    state: State<'_, CoreState>,
    request: MessageSendRequest,
) -> Result<MessageSendResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.message_send(request).await
}

#[tauri::command]
pub async fn message_retry(
    state: State<'_, CoreState>,
    request: MessageRetryRequest,
) -> Result<MessageRetryResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.message_retry(request).await
}

#[tauri::command]
pub async fn message_ack(
    state: State<'_, CoreState>,
    request: MessageAckRequest,
) -> Result<MessageAckResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.message_ack(request).await
}

#[tauri::command]
pub async fn message_list(
    state: State<'_, CoreState>,
    request: MessageListRequest,
) -> Result<MessageListResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.message_list(request).await
}

#[tauri::command]
pub async fn message_reveal(
    state: State<'_, CoreState>,
    request: MessageRevealRequest,
) -> Result<MessageRevealResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.message_reveal(request).await
}

#[tauri::command]
pub async fn message_peer_get(
    state: State<'_, CoreState>,
    request: MessagePeerGetRequest,
) -> Result<MessagePeerGetResponse, CommandError> {
    message_peer_get_impl(&state, request).await
}

pub(crate) async fn message_peer_get_impl(
    state: &CoreState,
    request: MessagePeerGetRequest,
) -> Result<MessagePeerGetResponse, CommandError> {
    state.guard_not_invalidated()?;
    state.message_peer_get(request).await
}

#[tauri::command]
pub async fn conversation_list(
    state: State<'_, CoreState>,
) -> Result<ConversationListResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.conversation_list().await
}

#[tauri::command]
pub async fn conversation_mark_read(
    state: State<'_, CoreState>,
    address: String,
) -> Result<ConversationMarkReadResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.conversation_mark_read(address).await
}

#[tauri::command]
pub async fn conversation_pin_set(
    state: State<'_, CoreState>,
    address: String,
    pinned: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.conversation_pin_set(address, pinned).await
}

#[tauri::command]
pub async fn conversation_fold_set(
    state: State<'_, CoreState>,
    address: String,
    folded: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.conversation_fold_set(address, folded).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn conversation_marked_unread_set(
    state: State<'_, CoreState>,
    address: String,
    marked_unread: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state
        .conversation_marked_unread_set(address, marked_unread)
        .await
}

#[tauri::command]
pub async fn conversation_local_delete(
    state: State<'_, CoreState>,
    address: String,
) -> Result<ConversationLocalDeleteResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.conversation_local_delete(address).await
}

#[tauri::command]
pub async fn report_submit(
    state: State<'_, CoreState>,
    request: ReportSubmitRequest,
) -> Result<ReportSubmitResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.report_submit(request).await
}

#[tauri::command]
pub async fn sync_pull(
    state: State<'_, CoreState>,
    request: SyncPullRequest,
) -> Result<SyncPullResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.sync_pull(request).await
}

#[tauri::command]
pub async fn request_list(
    state: State<'_, CoreState>,
) -> Result<RequestListResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.request_list().await
}

#[tauri::command]
pub async fn request_accept(
    state: State<'_, CoreState>,
    request: RequestAcceptRequest,
) -> Result<ConversationSummary, CommandError> {
    guard_not_invalidated(&state)?;
    state.request_accept(request).await
}

#[tauri::command]
pub async fn request_reject(
    state: State<'_, CoreState>,
    request: RequestRejectRequest,
) -> Result<RequestRejectResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.request_reject(request).await
}

#[tauri::command]
pub async fn block_add(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockedAddress, CommandError> {
    guard_not_invalidated(&state)?;
    state.block_add(request).await
}

#[tauri::command]
pub async fn block_remove(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockRemoveResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.block_remove(request).await
}

#[tauri::command]
pub async fn block_list(
    state: State<'_, CoreState>,
    request: Option<BlockListRequest>,
) -> Result<BlockListResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.block_list(request).await
}

#[tauri::command]
pub async fn profile_get(
    state: State<'_, CoreState>,
) -> Result<ProfileGetResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.profile_get().await
}

#[tauri::command]
pub async fn profile_set(
    state: State<'_, CoreState>,
    request: ProfileSetRequest,
) -> Result<ProfileSetResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.profile_set(request).await
}

#[tauri::command]
pub async fn peer_profile_get(
    state: State<'_, CoreState>,
    request: PeerProfileGetRequest,
) -> Result<PeerProfileGetResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.peer_profile_get(request).await
}

#[tauri::command]
pub async fn contact_note_set(
    state: State<'_, CoreState>,
    request: ContactNoteSetRequest,
) -> Result<ContactNoteSetResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.contact_note_set(request).await
}

#[tauri::command]
pub async fn relations_sync(
    state: State<'_, CoreState>,
    request: RelationsSyncRequest,
) -> Result<RelationsSyncResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.relations_sync(request).await
}

/// Opens an external web or mail link; the shell rejects every other scheme.
#[tauri::command]
pub fn open_external(state: State<'_, CoreState>, url: String) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.open_external(url)
}

/// `terms_status {}` — the installation's acceptance record.
#[tauri::command]
pub fn terms_status(state: State<'_, CoreState>) -> Result<TermsStatus, CommandError> {
    state.terms_status()
}

/// `terms_accept { version, digest? }` — INVALID_INPUT on a version mismatch.
#[tauri::command]
pub fn terms_accept(
    state: State<'_, CoreState>,
    request: TermsAcceptRequest,
) -> Result<TermsStatus, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.terms_accept(request)
}

#[tauri::command]
pub fn vault_validate_mnemonic(
    state: State<'_, CoreState>,
    words: Vec<String>,
) -> Result<VaultValidateMnemonicResponse, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.validate_mnemonic(VaultValidateMnemonicRequest { words })
}

#[tauri::command]
pub async fn vault_commit(
    state: State<'_, CoreState>,
    password: String,
    confirm: Vec<MnemonicConfirmation>,
) -> Result<VaultAddressResponse, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.commit(VaultCommitRequest { password, confirm }).await
}

#[tauri::command]
pub async fn vault_import(
    state: State<'_, CoreState>,
    words: Vec<String>,
    password: String,
) -> Result<VaultAddressResponse, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.import(VaultImportRequest { words, password }).await
}

#[tauri::command]
pub async fn vault_status(state: State<'_, CoreState>) -> Result<VaultStatus, CommandError> {
    state.status().await
}

#[tauri::command]
pub async fn vault_unlock(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultStatus, CommandError> {
    let status = state.unlock(password).await?;
    if status.state == VaultState::Unlocked && !state.invalidation_active() {
        // Fast path only: the scan boundary re-derives this from the vault, so
        // a missed clear here could not brick scanning. Inside an active
        // invalidation gate only session_login's success tail clears it.
        crate::scanner::unlock_vault();
    }
    Ok(status)
}

#[tauri::command]
pub async fn vault_lock(
    state: State<'_, CoreState>,
    reason: VaultLockReason,
) -> Result<VaultStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.lock(reason).await
}

#[tauri::command]
pub async fn vault_change_password(
    state: State<'_, CoreState>,
    request: VaultChangePasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.guard_invalidation_onboarding()?;
    state.change_password(request).await
}

#[tauri::command]
pub async fn vault_enable_duress(
    state: State<'_, CoreState>,
    request: VaultEnableDuressRequest,
) -> Result<VaultStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.enable_duress(request).await
}

#[tauri::command]
pub async fn vault_disable_duress(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.disable_duress(request).await
}

#[tauri::command]
pub async fn vault_export_mnemonic(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportMnemonicResponse, CommandError> {
    guard_not_invalidated(&state)?;
    state.export_mnemonic(password).await
}

#[tauri::command]
pub async fn vault_enable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.enable_biometric(request).await
}

#[tauri::command]
pub async fn vault_disable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    guard_not_invalidated(&state)?;
    state.disable_biometric(request).await
}

#[tauri::command]
pub async fn vault_unlock_biometric(
    state: State<'_, CoreState>,
) -> Result<VaultStatus, CommandError> {
    let status = state.unlock_biometric().await?;
    if status.state == VaultState::Unlocked && !state.invalidation_active() {
        crate::scanner::unlock_vault();
    }
    Ok(status)
}

#[tauri::command]
pub async fn push_status(state: State<'_, CoreState>) -> Result<PushState, CommandError> {
    guard_not_invalidated(&state)?;
    Ok(state.push_state())
}

#[tauri::command]
pub async fn push_set_enabled(
    state: State<'_, CoreState>,
    enabled: bool,
) -> Result<PushState, CommandError> {
    guard_not_invalidated(&state)?;
    state.set_push_enabled(enabled).await
}

/// Debug-only: shifts the lifecycle clock used for resume decisions so a
/// 1-hour background can be simulated. Never registered in release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn debug_advance_clock(state: State<'_, CoreState>, ms: i64) -> Result<(), CommandError> {
    guard_not_invalidated(&state)?;
    state.advance_debug_clock(ms);
    Ok(())
}
