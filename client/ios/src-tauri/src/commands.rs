use keel_contracts::account::{AccountDeleteRequest, AccountDeleteResponse};
use keel_contracts::address::{AddressValidateRequest, AddressValidateResponse};
use keel_contracts::cache::{CacheClearRequest, CacheClearResponse, CacheStatsResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::media::{
    MediaAckRequest, MediaAckResponse, MediaCancelRequest, MediaCancelResponse,
    MediaDownloadRequest, MediaDownloadResponse, MediaUploadRequest, MediaUploadResponse,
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
    SessionLogoutResponse, SessionStatus, SyncPullRequest, SyncPullResponse,
};
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
use keel_contracts::push::PushState;
use keel_contracts::settings::{Settings, SettingsUpdateRequest};
use keel_contracts::terms::{TermsAcceptRequest, TermsStatus};
use keel_contracts::vault::{
    MnemonicConfirmation, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultExportWalletKeyResponse, VaultImportRequest, VaultLockReason,
    VaultState, VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_session::messaging::clock::Clock as _;
use keel_session::{AppAccountTokenResponse, AppStoreVerifyRequest, MembershipStatus};
use tauri::State;
use zeroize::Zeroizing;

use crate::core::CoreState;
use crate::permissions;
use crate::purchases::{
    PacedSubmitOutcome, PendingAttempt, PendingMembershipContext, PendingMembershipSummary,
    PendingPurchaseTransaction, PendingStoreUpdate, PurchaseProduct, PurchaseRestoreResult,
    PurchaseResult,
};

/// Bridge payload for `media_pick_image`: path, preview path, mime, width,
/// height, display filename (`null` when the picker provides none).
type PickedImageTuple = (String, String, String, u32, u32, Option<String>);

#[tauri::command(rename_all = "camelCase")]
pub async fn core_init(
    state: State<'_, CoreState>,
    locale: String,
    app_version: String,
) -> Result<CoreInitResponse, CommandError> {
    let response = state.init(locale, app_version).await?;
    // JS init is ready (its event listeners, including the push-wake bridge,
    // are attached): let the shell flush any buffered cold-start wake.
    if let Some(app) = state.app_handle() {
        crate::push_bridge::on_consumer_ready(&app);
    }
    Ok(response)
}

#[tauri::command]
pub async fn network_enable(
    state: State<'_, CoreState>,
) -> Result<NetworkEnableResponse, CommandError> {
    // The gate check takes the vault lock (keystore load on a cold call), so
    // keep it off the async runtime like the other blocking commands.
    let response = state.network_enable().await?;
    if response.enabled {
        // The vault is unlocked and the gate is open: wake the WebView so
        // StoreKit unfinished/pending transactions are drained now.
        crate::purchases::emit_pending_event();
    }
    Ok(response)
}

/// Forwards the kernel's read-only reachability probe. No vault, database or
/// network gate is touched; the base URL comes from the same build-stamped
/// setting the messaging service uses.
#[tauri::command]
pub async fn network_probe() -> Result<NetworkProbeResponse, CommandError> {
    let base_url = crate::messaging::messaging_base_url()?;
    Ok(keel_session::messaging::probe::network_probe(&base_url).await)
}

#[tauri::command]
pub async fn session_status(state: State<'_, CoreState>) -> Result<SessionStatus, CommandError> {
    state.session_status().await
}

#[tauri::command]
pub fn terms_status(state: State<'_, CoreState>) -> Result<TermsStatus, CommandError> {
    state.terms_status()
}

#[tauri::command]
pub fn terms_accept(
    state: State<'_, CoreState>,
    request: TermsAcceptRequest,
) -> Result<TermsStatus, CommandError> {
    state.terms_accept(request)
}

#[tauri::command]
pub async fn membership_status(
    state: State<'_, CoreState>,
) -> Result<MembershipStatus, CommandError> {
    state.membership_status().await
}

#[tauri::command]
pub async fn membership_app_account_token(
    state: State<'_, CoreState>,
) -> Result<AppAccountTokenResponse, CommandError> {
    state.membership_app_account_token().await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn membership_submit_appstore(
    state: State<'_, CoreState>,
    request: AppStoreVerifyRequest,
    context: Option<PendingMembershipContext>,
) -> Result<MembershipStatus, CommandError> {
    // `context` is shell-local pending metadata only; it is never added to the
    // request body forwarded to the kernel/server. Its `origin` (auto/manual)
    // is used only when recording the outcome below.
    let context = crate::purchases::validate_pending_context(context)?;
    // Capture the account tag, replay generation and wipe epoch when the
    // submission starts so a logout/switch/wipe during the await can never
    // attribute the outcome to a new account or resurrect a wiped store.
    let account_tag = state.current_account_tag().await;
    let expected_generation = crate::purchases::replay_generation();
    let data_dir = state.app_data_dir().ok();
    let wipe_epoch = data_dir
        .as_deref()
        .map(crate::purchases::pending_wipe_epoch)
        .unwrap_or(0);
    if let Some(data_dir) = data_dir.as_deref() {
        // Auto submissions may also clear a legacy residual error here; their
        // own permanent failure never writes a new one in
        // `record_submission_outcome`.
        if crate::purchases::clear_last_error(data_dir, account_tag.as_deref()).is_err() {
            crate::core::log_warn("membership pending last error clear failed");
        }
    }
    let outcome = match crate::purchases::submit_appstore_paced(
        state.inner(),
        request.clone(),
        account_tag.as_deref(),
        expected_generation,
    )
    .await
    {
        PacedSubmitOutcome::Done(outcome) => outcome,
        PacedSubmitOutcome::Superseded => {
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
    };
    let record = match data_dir.as_deref() {
        Some(data_dir) => {
            let now_ms = keel_session::messaging::clock::SystemClock::new().now_ms();
            crate::purchases::record_submission_outcome(
                data_dir,
                &request,
                PendingAttempt {
                    account_tag: account_tag.as_deref(),
                    context: context.as_ref(),
                    now_ms,
                    wipe_epoch,
                },
                &outcome,
            )
        }
        None => Err(crate::error::internal()),
    };
    if record.is_err() {
        crate::core::log_warn("membership pending store update failed");
    }
    // Finish only after the server outcome is known and the pending store is
    // consistent (entry cleared, or retryable failure durably staged); any
    // store failure leaves the transaction unfinished for StoreKit redelivery.
    if crate::purchases::should_finish_submission(&outcome, &record) {
        crate::purchases::finish_submission(&request).await;
    }
    if matches!(record, Ok(PendingStoreUpdate::Staged)) {
        crate::purchases::schedule_replay(state.inner().clone());
    }
    outcome
}

/// StoreKit product query. `productIds` is optional; when omitted the shell
/// uses the build-time defaults (aligned with `membershipConfig.ts`).
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_products(
    state: State<'_, CoreState>,
    product_ids: Option<Vec<String>>,
) -> Result<Vec<PurchaseProduct>, CommandError> {
    state.ensure_purchases_available()?;
    crate::purchases::products(product_ids).await
}

/// Clears the retained permanent failure code for the current account when a
/// new purchase/restore flow starts. Best effort: a store failure never blocks
/// the StoreKit flow, and no sensitive data is logged.
async fn clear_pending_last_error(state: &CoreState) {
    let Ok(data_dir) = state.app_data_dir() else {
        return;
    };
    let account_tag = state.current_account_tag().await;
    if crate::purchases::clear_last_error(&data_dir, account_tag.as_deref()).is_err() {
        crate::core::log_warn("membership pending last error clear failed");
    }
}

/// StoreKit purchase with the server-issued app account token. The token is
/// wrapped in `Zeroizing` after IPC, validated before crossing FFI, and never
/// logged; vault lock and the closed network gate fail closed.
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_purchase(
    state: State<'_, CoreState>,
    product_id: String,
    app_account_token: String,
) -> Result<PurchaseResult, CommandError> {
    state.ensure_purchases_available()?;
    clear_pending_last_error(state.inner()).await;
    crate::purchases::purchase(product_id, Zeroizing::new(app_account_token)).await
}

/// `AppStore.sync()` followed by current verified entitlements. A completed
/// restore also kicks any staged membership submissions for replay; returned
/// transactions are finished only after their server submission outcome.
#[tauri::command]
pub async fn purchases_restore(
    state: State<'_, CoreState>,
) -> Result<PurchaseRestoreResult, CommandError> {
    state.ensure_purchases_available()?;
    clear_pending_last_error(state.inner()).await;
    let result = crate::purchases::restore().await?;
    crate::purchases::request_replay(state.inner().clone());
    Ok(result)
}

/// Opens the App Store manage-subscriptions page through `open_external`.
#[tauri::command]
pub async fn purchases_manage() -> Result<(), CommandError> {
    crate::purchases::manage_subscriptions().await
}

/// Drains verified transactions delivered by `Transaction.updates` (pending
/// approval flow). Leaves them unfinished until the server submission outcome
/// is recorded.
#[tauri::command]
pub async fn purchases_pending_transactions(
    state: State<'_, CoreState>,
) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
    state.ensure_purchases_available()?;
    crate::purchases::pending_transactions().await
}

/// Read-only pending-membership summary for first-screen hydration. Does not
/// consume/delete entries and never exposes transaction ids/address/token.
/// A pending answer also pokes the replay loop (user-query trigger).
#[tauri::command]
pub async fn purchases_pending_membership(
    state: State<'_, CoreState>,
) -> Result<PendingMembershipSummary, CommandError> {
    let summary = state.purchases_pending_membership().await?;
    if summary.pending {
        crate::purchases::request_replay(state.inner().clone());
    }
    Ok(summary)
}

#[tauri::command]
pub async fn session_login(state: State<'_, CoreState>) -> Result<SessionStatus, CommandError> {
    state.session_login().await
}

#[tauri::command]
pub async fn session_logout(
    state: State<'_, CoreState>,
) -> Result<SessionLogoutResponse, CommandError> {
    state.session_logout().await
}

#[tauri::command]
pub async fn account_delete(
    state: State<'_, CoreState>,
    request: AccountDeleteRequest,
) -> Result<AccountDeleteResponse, CommandError> {
    state.account_delete(request).await
}

#[tauri::command]
pub async fn directory_lookup(
    state: State<'_, CoreState>,
    request: DirectoryLookupRequest,
) -> Result<DirectoryLookupResponse, CommandError> {
    state.directory_lookup(request).await
}

/// Answers whether an address is a valid mainnet chat address. A malformed
/// address is an answer (`valid: false`), not a command error; `canonical` is
/// the lowercase form and never a display transformation.
#[tauri::command]
pub fn address_validate(request: AddressValidateRequest) -> AddressValidateResponse {
    keel_session::address::validate(&request)
}

/// Debug-only command boundary timing; one JSON line on stderr.
#[cfg(debug_assertions)]
fn profile_command(name: &str, started: std::time::Instant, ok: bool) {
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    crate::log::log_line(&format!(
        "{{\"m\":\"media.prof\",\"op\":\"command\",\"stage\":\"{name}\",\"ms\":{ms:.1},\"ok\":{ok}}}"
    ));
}

#[cfg(not(debug_assertions))]
fn profile_command(_name: &str, _started: std::time::Instant, _ok: bool) {}

#[tauri::command]
pub async fn message_send(
    state: State<'_, CoreState>,
    request: MessageSendRequest,
) -> Result<MessageSendResponse, CommandError> {
    let started = std::time::Instant::now();
    let result = state.message_send(request).await;
    profile_command("message_send", started, result.is_ok());
    result
}

#[tauri::command]
pub async fn message_retry(
    state: State<'_, CoreState>,
    request: MessageRetryRequest,
) -> Result<MessageRetryResponse, CommandError> {
    state.message_retry(request).await
}

#[tauri::command]
pub async fn message_ack(
    state: State<'_, CoreState>,
    request: MessageAckRequest,
) -> Result<MessageAckResponse, CommandError> {
    state.message_ack(request).await
}

#[tauri::command]
pub async fn message_list(
    state: State<'_, CoreState>,
    request: MessageListRequest,
) -> Result<MessageListResponse, CommandError> {
    state.message_list(request).await
}

#[tauri::command]
pub async fn conversation_list(
    state: State<'_, CoreState>,
) -> Result<ConversationListResponse, CommandError> {
    state.conversation_list().await
}

#[tauri::command]
pub async fn conversation_mark_read(
    state: State<'_, CoreState>,
    address: String,
) -> Result<ConversationMarkReadResponse, CommandError> {
    state.conversation_mark_read(address).await
}

#[tauri::command]
pub async fn report_submit(
    state: State<'_, CoreState>,
    request: ReportSubmitRequest,
) -> Result<ReportSubmitResponse, CommandError> {
    state.report_submit(request).await
}

#[tauri::command]
pub async fn sync_pull(
    state: State<'_, CoreState>,
    request: SyncPullRequest,
) -> Result<SyncPullResponse, CommandError> {
    state.sync_pull(request).await
}

#[tauri::command]
pub async fn request_list(
    state: State<'_, CoreState>,
) -> Result<RequestListResponse, CommandError> {
    state.request_list().await
}

#[tauri::command]
pub async fn request_accept(
    state: State<'_, CoreState>,
    request: RequestAcceptRequest,
) -> Result<ConversationSummary, CommandError> {
    state.request_accept(request).await
}

#[tauri::command]
pub async fn request_reject(
    state: State<'_, CoreState>,
    request: RequestRejectRequest,
) -> Result<RequestRejectResponse, CommandError> {
    state.request_reject(request).await
}

#[tauri::command]
pub async fn block_add(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockedAddress, CommandError> {
    state.block_add(request).await
}

#[tauri::command]
pub async fn block_remove(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockRemoveResponse, CommandError> {
    state.block_remove(request).await
}

#[tauri::command]
pub async fn block_list(state: State<'_, CoreState>) -> Result<BlockListResponse, CommandError> {
    state.block_list().await
}

#[tauri::command]
pub async fn profile_get(state: State<'_, CoreState>) -> Result<ProfileGetResponse, CommandError> {
    state.profile_get().await
}

#[tauri::command]
pub async fn profile_set(
    state: State<'_, CoreState>,
    request: ProfileSetRequest,
) -> Result<ProfileSetResponse, CommandError> {
    state.profile_set(request).await
}

#[tauri::command]
pub async fn peer_profile_get(
    state: State<'_, CoreState>,
    request: PeerProfileGetRequest,
) -> Result<PeerProfileGetResponse, CommandError> {
    state.peer_profile_get(request).await
}

#[tauri::command]
pub async fn contact_note_set(
    state: State<'_, CoreState>,
    request: ContactNoteSetRequest,
) -> Result<ContactNoteSetResponse, CommandError> {
    state.contact_note_set(request).await
}

#[tauri::command]
pub async fn relations_sync(
    state: State<'_, CoreState>,
    request: RelationsSyncRequest,
) -> Result<RelationsSyncResponse, CommandError> {
    state.relations_sync(request).await
}

#[tauri::command]
pub async fn settings_get(state: State<'_, CoreState>) -> Result<Settings, CommandError> {
    state.settings_get().await
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, CoreState>,
    request: SettingsUpdateRequest,
) -> Result<Settings, CommandError> {
    state.settings_update(request).await
}

#[tauri::command]
pub async fn cache_stats_get(
    state: State<'_, CoreState>,
) -> Result<CacheStatsResponse, CommandError> {
    state.cache_stats_get().await
}

#[tauri::command]
pub async fn cache_clear(
    state: State<'_, CoreState>,
    request: CacheClearRequest,
) -> Result<CacheClearResponse, CommandError> {
    state.cache_clear(request).await
}

#[tauri::command]
pub fn vault_preview_mnemonic(
    state: State<'_, CoreState>,
) -> Result<MnemonicPreviewResponse, CommandError> {
    state.preview_mnemonic()
}

#[tauri::command]
pub fn vault_cancel_preview(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.cancel_preview()
}

#[tauri::command]
pub fn vault_secret_preview_begin(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.secret_preview_begin();
    Ok(())
}

#[tauri::command]
pub fn vault_secret_preview_end(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.secret_preview_end();
    Ok(())
}

#[tauri::command]
pub fn vault_validate_mnemonic(
    state: State<'_, CoreState>,
    words: Vec<String>,
) -> Result<VaultValidateMnemonicResponse, CommandError> {
    state.validate_mnemonic(VaultValidateMnemonicRequest { words })
}

#[tauri::command]
pub async fn vault_commit(
    state: State<'_, CoreState>,
    password: String,
    confirm: Vec<MnemonicConfirmation>,
) -> Result<VaultAddressResponse, CommandError> {
    state.commit(VaultCommitRequest { password, confirm }).await
}

#[tauri::command]
pub async fn vault_import(
    state: State<'_, CoreState>,
    words: Vec<String>,
    password: String,
) -> Result<VaultAddressResponse, CommandError> {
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
    if matches!(status.state, VaultState::Unlocked) {
        crate::purchases::request_replay(state.inner().clone());
        crate::purchases::emit_pending_event();
    }
    Ok(status)
}

#[tauri::command]
pub async fn vault_lock(
    state: State<'_, CoreState>,
    reason: VaultLockReason,
) -> Result<VaultStatus, CommandError> {
    state.lock(reason).await
}

#[tauri::command]
pub async fn vault_change_password(
    state: State<'_, CoreState>,
    request: VaultChangePasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.change_password(request).await
}

#[tauri::command]
pub async fn vault_enable_duress(
    state: State<'_, CoreState>,
    request: VaultEnableDuressRequest,
) -> Result<VaultStatus, CommandError> {
    state.enable_duress(request).await
}

#[tauri::command]
pub async fn vault_disable_duress(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.disable_duress(request).await
}

#[tauri::command]
pub async fn vault_export_mnemonic(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportMnemonicResponse, CommandError> {
    state.export_mnemonic(password).await
}

#[tauri::command]
pub async fn vault_export_wallet_key(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportWalletKeyResponse, CommandError> {
    state.export_wallet_key(password).await
}

#[tauri::command]
pub async fn vault_enable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.enable_biometric(request).await
}

#[tauri::command]
pub async fn vault_disable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.disable_biometric(request).await
}

#[tauri::command]
pub async fn vault_unlock_biometric(
    state: State<'_, CoreState>,
) -> Result<VaultStatus, CommandError> {
    let status = state.unlock_biometric().await?;
    if matches!(status.state, VaultState::Unlocked) {
        crate::purchases::request_replay(state.inner().clone());
        crate::purchases::emit_pending_event();
    }
    Ok(status)
}

/// Reads OS permission state without prompting. Returns a flat tuple matching
/// the Android shell; the TS adapter rebuilds the contract object.
#[tauri::command]
pub async fn permission_get(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    let biometric = state.permission_biometric();
    tauri::async_runtime::spawn_blocking(move || {
        permissions::get_permission(&kind, biometric).into_tuple()
    })
    .await
    .map_err(|_| crate::error::internal())
}

/// Prompts for camera and microphone. Notifications have one gated prompt
/// entry through `push_set_enabled(true)` (the TS adapter calls that directly),
/// so this command passes `push_capability_available = true` and only re-reads
/// notification state; `faceId` is read-only and never prompted.
#[tauri::command]
pub async fn permission_request(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    let biometric = state.permission_biometric();
    // This shell registers `push_set_enabled` in both handler lists, so the
    // D31-gated push command is always the sole notification prompt entry.
    let push_capability_available = true;
    tauri::async_runtime::spawn_blocking(move || {
        permissions::request_permission(&kind, biometric, push_capability_available).into_tuple()
    })
    .await
    .map_err(|_| crate::error::internal())
}

#[tauri::command]
pub async fn push_status(state: State<'_, CoreState>) -> Result<PushState, CommandError> {
    Ok(state.push_state())
}

#[tauri::command]
pub async fn push_set_enabled(
    state: State<'_, CoreState>,
    enabled: bool,
) -> Result<PushState, CommandError> {
    state.set_push_enabled(enabled).await
}

/// Upper bound for the read-only biometry probe; a wedged LocalAuthentication
/// call must not leave Settings waiting. Failure and timeout both return
/// `"none"`.
const BIOMETRY_KIND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// Reads the device's biometric modality without prompting. Never fails:
/// unsupported, failed and timed-out probes return `"none"`.
#[tauri::command]
pub async fn biometry_kind() -> Result<String, CommandError> {
    let kind = tokio::time::timeout(
        BIOMETRY_KIND_TIMEOUT,
        tauri::async_runtime::spawn_blocking(permissions::biometry_kind),
    )
    .await
    .ok()
    .and_then(|joined| joined.ok())
    .unwrap_or("none");
    Ok(kind.to_owned())
}

/// Opens the target's page in system Settings (`notifications` uses the
/// official iOS 16+ notification-settings URL with app-settings fallback;
/// everything else uses the app settings page). `true` means the page opened,
/// not that the permission changed.
#[tauri::command]
pub async fn open_app_settings(target: Option<String>) -> Result<bool, CommandError> {
    tauri::async_runtime::spawn_blocking(move || permissions::open_settings(target.as_deref()))
        .await
        .map_err(|_| crate::error::internal())
}

/// Opens a whitelisted http/https/mailto link in the system browser. Any other
/// scheme fails closed as `INVALID_INPUT` before the OS is asked.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), CommandError> {
    if !permissions::is_allowed_external_url(&url) {
        return Err(crate::error::invalid_input());
    }
    let opened = tauri::async_runtime::spawn_blocking(move || permissions::open_external_url(&url))
        .await
        .map_err(|_| crate::error::internal())?;
    if opened {
        Ok(())
    } else {
        Err(crate::error::internal())
    }
}

#[cfg(test)]
mod tests {
    use keel_contracts::error::ErrorCode;

    /// A rejected scheme must fail before any OS call.
    #[tokio::test]
    async fn open_external_rejects_non_whitelisted_schemes() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "keel://message/1",
            "https://example.com\nfile:///etc/passwd",
            "//example.com",
            "https",
            "",
        ] {
            let error = super::open_external(url.to_string()).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "url {url:?}");
        }
    }

    /// Host builds have no browser, so an allowed scheme maps to an internal
    /// failure instead of claiming success.
    #[tokio::test]
    async fn open_external_maps_a_refused_open_to_an_error() {
        let error = super::open_external("https://example.com".to_string())
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
    }

    #[tokio::test]
    async fn biometry_kind_defaults_to_none_when_unavailable() {
        assert_eq!(super::biometry_kind().await.unwrap(), "none");
    }
}

/// Debug-only: shifts the lifecycle clock used for resume decisions so a
/// 1-hour background can be simulated. Never registered in release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn debug_advance_clock(state: State<'_, CoreState>, ms: i64) -> Result<(), CommandError> {
    state.advance_debug_clock(ms);
    Ok(())
}

/// Clears the system clipboard after the shared mnemonic copy timer. Best
/// effort: the native side may refuse and the UI has nothing to act on.
#[tauri::command]
pub async fn clipboard_clear() -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(crate::clipboard::clear_clipboard)
        .await
        .map_err(|_| crate::error::internal())
}

/// Reads the system clipboard for the import screen's Paste button. The UI
/// calls this only on an explicit click; null means "nothing usable".
#[tauri::command]
pub async fn clipboard_read_text() -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(crate::clipboard::read_clipboard_text)
        .await
        .map_err(|_| crate::error::internal())
}

/// Returns the pasteboard's change marker for the export page's 60-second
/// clear. Read-only: `changeCount` never raises the paste prompt.
#[tauri::command]
pub async fn clipboard_mark() -> Result<String, CommandError> {
    tauri::async_runtime::spawn_blocking(crate::clipboard::clipboard_mark)
        .await
        .map_err(|_| crate::error::internal())
}

/// Clears the pasteboard only when its change marker still equals `mark`, so
/// the export timer never wipes text the user copied since.
#[tauri::command]
pub async fn clipboard_clear_if_unchanged(mark: String) -> Result<bool, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::clipboard::clipboard_clear_if_unchanged(&mark)
    })
    .await
    .map_err(|_| crate::error::internal())
}

/// Hard limit for a forwarded console line; device log entries stay short and
/// a runaway string cannot flood the log.
const SHELL_LOG_MAX_BYTES: usize = 256;

/// Receives `[keel]` console lines from the Web layer (`main.tsx`), which is
/// the only channel since WKWebView's console never reaches the device log.
/// The shim already sends only the first string argument; the shell re-checks
/// the prefix, strips control characters and the Unicode line separators
/// (a log viewer may render U+2028/U+2029 as a line break, letting a crafted
/// line look like a separate log entry), and truncates on a character
/// boundary. Errors are swallowed on purpose: a log forward must never affect
/// the caller.
#[tauri::command]
pub fn shell_log(line: String) {
    let cleaned: String = line
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '\u{2028}' && *ch != '\u{2029}')
        .collect();
    if !cleaned.starts_with("[keel]") {
        return;
    }
    let mut end = cleaned.len().min(SHELL_LOG_MAX_BYTES);
    while !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    crate::log::log_line(&cleaned[..end]);
}

/// (path, preview_path, mime, width, height, filename); null means the user
/// cancelled. `filename` is display metadata only and serializes as `null`
/// for camera or unnamed picks.
#[tauri::command]
pub async fn media_pick_image(
    state: State<'_, CoreState>,
    source: String,
) -> Result<Option<PickedImageTuple>, CommandError> {
    // Never open the system picker/camera over a locked app.
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::pick_image(&data_dir, &gate, &source)
            .map(|picked| picked.map(|p| p.into_tuple()))
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// Library multi-select: ordered picks plus the count that could not be read.
/// Each pick carries its own optional display filename in the 6-tuple.
#[tauri::command]
pub async fn media_pick_images(
    state: State<'_, CoreState>,
    source: String,
) -> Result<(Vec<PickedImageTuple>, usize), CommandError> {
    // Never open the system picker over a locked app.
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::pick_images(&data_dir, gate, &source).map(|(picks, failed)| {
            (
                picks.into_iter().map(|picked| picked.into_tuple()).collect(),
                failed,
            )
        })
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// (path, mime, width, height, size_bytes) of the outgoing JPEG.
#[tauri::command]
pub async fn media_image_to_jpeg(
    state: State<'_, CoreState>,
    path: String,
) -> Result<(String, String, u32, u32, u64), CommandError> {
    let started = std::time::Instant::now();
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::image_to_jpeg(&data_dir, &gate, &path).map(|file| file.into_tuple())
    })
    .await
    .map_err(|_| crate::error::internal())?;
    // Record the outcome the caller sees, not a result a lock gate may reject.
    let result = state.guard_unlocked(result);
    profile_command("media_image_to_jpeg", started, result.is_ok());
    result
}

#[tauri::command]
pub async fn media_record_start(state: State<'_, CoreState>) -> Result<(), CommandError> {
    // A locked app must not start the microphone or show its prompt.
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result =
        tauri::async_runtime::spawn_blocking(move || crate::media::record_start(&data_dir, &gate))
            .await
            .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// (path, mime, duration_ms, size_bytes).
#[tauri::command]
pub async fn media_record_stop(
    state: State<'_, CoreState>,
) -> Result<(String, String, u64, u64), CommandError> {
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::record_stop(&gate).map(|r| r.into_tuple())
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

#[tauri::command]
pub async fn media_record_cancel() -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(crate::media::record_cancel)
        .await
        .map_err(|_| crate::error::internal())?
}

/// Removes unfinished drafts and returns how many files were deleted. The
/// lease is taken at the CoreState command entry (before `cleanup_ops`), so
/// the delete cannot interleave with a two-phase adopt (design §5.4).
#[tauri::command]
pub async fn media_cleanup_temp(state: State<'_, CoreState>) -> Result<u32, CommandError> {
    state.media_cleanup_temp().await
}

/// Encrypts and uploads one object (main or preview). The plaintext rides as
/// an opaque handle to a shell temp file; the core seals the content key.
#[tauri::command]
pub async fn media_upload(
    state: State<'_, CoreState>,
    request: MediaUploadRequest,
) -> Result<MediaUploadResponse, CommandError> {
    let started = std::time::Instant::now();
    let result = state.media_upload(request).await;
    profile_command("media_upload", started, result.is_ok());
    result
}

/// Downloads, verifies and decrypts into a core-owned temp file, then moves
/// the plaintext into the shell's `received/` subtree.
#[tauri::command]
pub async fn media_download(
    state: State<'_, CoreState>,
    request: MediaDownloadRequest,
) -> Result<MediaDownloadResponse, CommandError> {
    let started = std::time::Instant::now();
    let result = state.media_download(request).await;
    profile_command("media_download", started, result.is_ok());
    result
}

#[tauri::command]
pub async fn media_ack(
    state: State<'_, CoreState>,
    request: MediaAckRequest,
) -> Result<MediaAckResponse, CommandError> {
    state.media_ack(request).await
}

#[tauri::command]
pub fn media_cancel(
    state: State<'_, CoreState>,
    request: MediaCancelRequest,
) -> Result<MediaCancelResponse, CommandError> {
    state.media_cancel(request)
}
