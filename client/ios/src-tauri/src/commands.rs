use keel_contracts::account::{
    AccountDeleteRequest, AccountDeleteResponse, AccountDeleteStatusResponse,
};
use keel_contracts::address::{AddressValidateRequest, AddressValidateResponse};
use keel_contracts::cache::{CacheClearRequest, CacheClearResponse, CacheStatsResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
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
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
use keel_contracts::push::PushState;
use keel_contracts::settings::{Settings, SettingsUpdateRequest};
use keel_contracts::terms::{TermsAcceptRequest, TermsStatus};
use keel_contracts::vault::{
    MnemonicConfirmation, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultImportRequest, VaultLockReason, VaultState, VaultStatus,
    VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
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
    PurchaseResult, SupersededDecision,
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
/// setting the messaging service uses. A reachable result also drops cached
/// idle pools, which may predate a network path change the probe just proved
/// usable.
#[tauri::command]
pub async fn network_probe(
    state: State<'_, CoreState>,
) -> Result<NetworkProbeResponse, CommandError> {
    let base_url = crate::messaging::messaging_base_url()?;
    let response = keel_session::messaging::probe::network_probe(&base_url).await;
    if response.reachable {
        state.reset_cached_messaging_connections();
    }
    Ok(response)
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
    state.guard_invalidation_onboarding()?;
    state.terms_accept(request)
}

#[tauri::command]
pub async fn membership_status(
    state: State<'_, CoreState>,
) -> Result<MembershipStatus, CommandError> {
    state.guard_command("membership_status")?;
    state.membership_status().await
}

#[tauri::command]
pub async fn membership_app_account_token(
    state: State<'_, CoreState>,
) -> Result<AppAccountTokenResponse, CommandError> {
    state.guard_command("membership_app_account_token")?;
    state.membership_app_account_token().await
}

/// Handles a submission superseded before its HTTP call. Kept separate from
/// the Tauri wrapper so command-level tests cover the fail-closed and staged
/// branches, finish decisions, and the active/invalidated replay gate.
async fn handle_superseded_submission(
    state: &CoreState,
    request: &AppStoreVerifyRequest,
    data_dir: Option<&std::path::Path>,
    account_tag: Option<&str>,
    current_account_tag: Option<&str>,
    context: Option<&PendingMembershipContext>,
    expected_generation: u64,
    wipe_epoch: u64,
    origin_label: &str,
) -> Result<MembershipStatus, CommandError> {
    let generation_changed = crate::purchases::replay_generation() != expected_generation;
    let now_ms = keel_session::messaging::clock::SystemClock::new().now_ms();
    match crate::purchases::record_superseded_submission(
        data_dir,
        request,
        account_tag,
        current_account_tag,
        context,
        now_ms,
        wipe_epoch,
    ) {
        SupersededDecision::FailClosed { reason } => {
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_submit_superseded reason={reason} generation_changed={generation_changed} decision=fail_closed origin={origin_label} record=no_record"
            ));
            Err(CommandError::new(ErrorCode::VaultLocked))
        }
        SupersededDecision::Recorded { outcome, record } => {
            let reason = if generation_changed {
                "generation"
            } else {
                "account"
            };
            if record.is_err() {
                crate::core::log_warn("membership pending store update failed");
            }
            let record_label = match &record {
                Ok(PendingStoreUpdate::Staged) => "staged",
                Ok(PendingStoreUpdate::Cleared) => "cleared",
                Ok(PendingStoreUpdate::Unchanged) => "unchanged",
                Err(_) => "err",
            };
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_submit_superseded reason={reason} decision=record_retryable origin={origin_label} record={record_label}"
            ));
            let finish_outcome: Result<(), CommandError> = Err(outcome.clone());
            let finish = crate::purchases::should_finish_submission(&finish_outcome, &record);
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_finish_decision finish={finish}"
            ));
            if finish {
                crate::purchases::finish_submission(request).await;
            }
            if matches!(record, Ok(PendingStoreUpdate::Staged)) {
                crate::purchases::schedule_replay(state.clone());
            }
            Err(outcome)
        }
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn membership_submit_appstore(
    state: State<'_, CoreState>,
    request: AppStoreVerifyRequest,
    context: Option<PendingMembershipContext>,
) -> Result<MembershipStatus, CommandError> {
    state.guard_command("membership_submit_appstore")?;
    // `context` is shell-local pending metadata only; it is never added to the
    // request body forwarded to the kernel/server. Its `origin` (auto/manual)
    // is used only when recording the outcome below.
    let context = crate::purchases::validate_pending_context(context)?;
    let origin = context
        .as_ref()
        .and_then(|context| context.origin)
        .unwrap_or_default();
    let origin_label = crate::purchases::iap_origin_label(origin);
    let kind_label = match context.as_ref().map(|context| context.kind) {
        Some(crate::purchases::PendingMembershipKind::Purchase) => "purchase",
        Some(crate::purchases::PendingMembershipKind::Restore) => "restore",
        Some(crate::purchases::PendingMembershipKind::Switch) => "switch",
        None => "none",
    };
    crate::log::log_line(&format!(
        "keel-ios: iap stage=rust_submit_begin origin={origin_label} kind={kind_label}"
    ));
    // Capture the account tag, replay generation and wipe epoch when the
    // submission starts so a logout/switch/wipe during the await can never
    // attribute the outcome to a new account or resurrect a wiped store.
    let account_tag = state.current_account_tag().await;
    if crate::purchases::submission_suppressed_for(account_tag.as_deref(), &request) {
        crate::log::log_line("keel-ios: iap stage=rust_submit_suppressed");
        return Err(CommandError::new(ErrorCode::AppstoreUnavailable));
    }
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
        PacedSubmitOutcome::Suppressed => {
            crate::log::log_line("keel-ios: iap stage=rust_submit_suppressed");
            return Err(CommandError::new(ErrorCode::AppstoreUnavailable));
        }
        PacedSubmitOutcome::Superseded => {
            let current_account_tag = state.current_account_tag().await;
            return handle_superseded_submission(
                state.inner(),
                &request,
                data_dir.as_deref(),
                account_tag.as_deref(),
                current_account_tag.as_deref(),
                context.as_ref(),
                expected_generation,
                wipe_epoch,
                origin_label,
            )
            .await;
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
    let record_label = match &record {
        Ok(PendingStoreUpdate::Staged) => "staged",
        Ok(PendingStoreUpdate::Cleared) => "cleared",
        Ok(PendingStoreUpdate::Unchanged) => "unchanged",
        Err(_) => "err",
    };
    let outcome_label = match &outcome {
        Ok(_) => "ok",
        Err(error) if crate::purchases::submission_is_retryable(error) => "retryable",
        Err(_) => "permanent",
    };
    let outcome_code = match &outcome {
        Ok(_) => "OK",
        Err(error) => error.code.as_str(),
    };
    crate::log::log_line(&format!(
        "keel-ios: iap stage=rust_submit_record outcome={outcome_label} code={outcome_code} origin={origin_label} record={record_label}"
    ));
    let finish = crate::purchases::should_finish_submission(&outcome, &record);
    crate::log::log_line(&format!(
        "keel-ios: iap stage=rust_finish_decision finish={finish}"
    ));
    // Finish only after the server outcome is known and the pending store is
    // consistent (entry cleared, or retryable failure durably staged); any
    // store failure leaves the transaction unfinished for StoreKit redelivery.
    if finish {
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
    state.guard_command("purchases_products")?;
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
    if crate::purchases::clear_last_error_and_hint(&data_dir, account_tag.as_deref()).is_err() {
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
    state.guard_command("purchases_purchase")?;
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
    state.guard_command("purchases_restore")?;
    state.ensure_purchases_available()?;
    clear_pending_last_error(state.inner()).await;
    let result = crate::purchases::restore().await?;
    crate::purchases::request_replay(state.inner().clone());
    Ok(result)
}

/// Presents the App Store manage-subscriptions sheet through StoreKit 2.
#[tauri::command]
pub async fn purchases_manage(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_command("purchases_manage")?;
    crate::purchases::manage_subscriptions().await
}

/// Drains verified transactions delivered by `Transaction.updates` (pending
/// approval flow). Leaves them unfinished until the server submission outcome
/// is recorded.
#[tauri::command]
pub async fn purchases_pending_transactions(
    state: State<'_, CoreState>,
) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
    state.guard_command("purchases_pending_transactions")?;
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
    state.guard_command("purchases_pending_membership")?;
    let summary = state.purchases_pending_membership().await?;
    if summary.pending {
        crate::purchases::request_replay(state.inner().clone());
    }
    Ok(summary)
}

/// Read-only ownership preflight; forwards 1–4 original transaction ids to
/// `POST /v1/membership/appstore/ownership-check`. Never logs ids.
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_ownership_check(
    state: State<'_, CoreState>,
    original_transaction_ids: Vec<String>,
) -> Result<keel_session::messaging::membership::OwnershipCheckResult, CommandError> {
    state.guard_command("purchases_ownership_check")?;
    state.ensure_purchases_available()?;
    state.membership_ownership_check(original_transaction_ids).await
}

/// Idempotently records a conflict hint for the current account. Used only by
/// JS paths that bypass the Rust submit wrapper.
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_record_conflict_hint(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(), CommandError> {
    state.guard_command("purchases_record_conflict_hint")?;
    state.ensure_purchases_available()?;
    let kind = crate::purchases::parse_conflict_hint_kind(&kind)
        .ok_or_else(crate::error::invalid_input)?;
    let data_dir = state.app_data_dir()?;
    let wipe_epoch = crate::purchases::pending_wipe_epoch(&data_dir);
    let account_tag = state.current_account_tag().await;
    let current_account_tag = state.current_account_tag_sync();
    crate::purchases::record_conflict_hint_guarded(
        &data_dir,
        account_tag.as_deref(),
        kind,
        wipe_epoch,
        current_account_tag.as_deref(),
    )
}

/// Clears only the current account's conflict hint (never lastErrors) for JS
/// success/no-conflict paths. Best effort: store failures are logged without
/// sensitive values and never block the caller.
#[tauri::command]
pub async fn purchases_clear_conflict_hint(
    state: State<'_, CoreState>,
) -> Result<(), CommandError> {
    state.guard_command("purchases_clear_conflict_hint")?;
    state.ensure_purchases_available()?;
    let Ok(data_dir) = state.app_data_dir() else {
        return Ok(());
    };
    let account_tag = state.current_account_tag().await;
    if crate::purchases::clear_conflict_hint(&data_dir, account_tag.as_deref()).is_err() {
        crate::core::log_warn("membership conflict hint clear failed");
    }
    Ok(())
}

/// Local read-only StoreKit subscription audit. `sync` is true only for an
/// explicit user recheck; results and logs carry no transaction ids.
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_subscription_audit(
    state: State<'_, CoreState>,
    product_ids: Vec<String>,
    sync: bool,
) -> Result<crate::purchases::SubscriptionAuditResult, CommandError> {
    state.guard_command("purchases_subscription_audit")?;
    state.ensure_purchases_available()?;
    let account_tag = state.current_account_tag_sync();
    let result = crate::purchases::subscription_audit(product_ids, sync).await?;
    crate::purchases::cleanup_submission_markers_on_probe(account_tag.as_deref()).await;
    Ok(result)
}

/// Submits an already-owned original transaction chain directly through the
/// kernel membership endpoint. Registers a coarse suppression marker
/// synchronously before any await/HTTP; never writes pending entries or
/// lastErrors (409 writes only the conflict hint).
#[tauri::command(rename_all = "camelCase")]
pub async fn purchases_submit_owned(
    state: State<'_, CoreState>,
    original_transaction_id: String,
) -> Result<MembershipStatus, CommandError> {
    state.guard_command("purchases_submit_owned")?;
    state.ensure_purchases_available()?;
    let account_tag = state
        .current_account_tag_sync()
        .ok_or_else(|| CommandError::new(ErrorCode::AuthFailed))?;
    let data_dir = state.app_data_dir()?;
    crate::purchases::submit_owned(
        state.inner(),
        &data_dir,
        &account_tag,
        original_transaction_id,
    )
    .await
}

#[tauri::command]
pub async fn session_login(state: State<'_, CoreState>) -> Result<SessionStatus, CommandError> {
    state.session_login().await
}

#[tauri::command]
pub async fn session_logout(
    state: State<'_, CoreState>,
) -> Result<SessionLogoutResponse, CommandError> {
    state.guard_command("session_logout")?;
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
pub async fn account_delete_status(
    state: State<'_, CoreState>,
) -> Result<AccountDeleteStatusResponse, CommandError> {
    state.account_delete_status().await
}

#[tauri::command]
pub async fn account_delete_unlock(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultStatus, CommandError> {
    state.account_delete_unlock(password).await
}

#[tauri::command]
pub async fn directory_lookup(
    state: State<'_, CoreState>,
    request: DirectoryLookupRequest,
) -> Result<DirectoryLookupResponse, CommandError> {
    state.guard_command("directory_lookup")?;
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
    if state.command_blocked("address_validate") {
        return AddressValidateResponse {
            valid: false,
            canonical: None,
        };
    }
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
    state.guard_command("message_send")?;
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
    state.guard_command("message_retry")?;
    state.message_retry(request).await
}

#[tauri::command]
pub async fn message_ack(
    state: State<'_, CoreState>,
    request: MessageAckRequest,
) -> Result<MessageAckResponse, CommandError> {
    state.guard_command("message_ack")?;
    state.message_ack(request).await
}

#[tauri::command]
pub async fn message_list(
    state: State<'_, CoreState>,
    request: MessageListRequest,
) -> Result<MessageListResponse, CommandError> {
    state.guard_command("message_list")?;
    state.message_list(request).await
}

#[tauri::command]
pub async fn message_reveal(
    state: State<'_, CoreState>,
    request: MessageRevealRequest,
) -> Result<MessageRevealResponse, CommandError> {
    state.guard_command("message_reveal")?;
    state.message_reveal(request).await
}

#[tauri::command]
pub async fn message_peer_get(
    state: State<'_, CoreState>,
    request: MessagePeerGetRequest,
) -> Result<MessagePeerGetResponse, CommandError> {
    state.guard_command("message_peer_get")?;
    state.message_peer_get(request).await
}

#[tauri::command]
pub async fn conversation_list(
    state: State<'_, CoreState>,
) -> Result<ConversationListResponse, CommandError> {
    state.guard_command("conversation_list")?;
    state.conversation_list().await
}

#[tauri::command]
pub async fn conversation_mark_read(
    state: State<'_, CoreState>,
    address: String,
) -> Result<ConversationMarkReadResponse, CommandError> {
    state.guard_command("conversation_mark_read")?;
    state.conversation_mark_read(address).await
}

#[tauri::command]
pub async fn conversation_pin_set(
    state: State<'_, CoreState>,
    address: String,
    pinned: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    state.guard_command("conversation_pin_set")?;
    state.conversation_pin_set(address, pinned).await
}

#[tauri::command]
pub async fn conversation_fold_set(
    state: State<'_, CoreState>,
    address: String,
    folded: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    state.guard_command("conversation_fold_set")?;
    state.conversation_fold_set(address, folded).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn conversation_marked_unread_set(
    state: State<'_, CoreState>,
    address: String,
    marked_unread: bool,
) -> Result<ConversationPreferenceResponse, CommandError> {
    state.guard_command("conversation_marked_unread_set")?;
    state
        .conversation_marked_unread_set(address, marked_unread)
        .await
}

#[tauri::command]
pub async fn conversation_local_delete(
    state: State<'_, CoreState>,
    address: String,
) -> Result<ConversationLocalDeleteResponse, CommandError> {
    state.guard_command("conversation_local_delete")?;
    state.conversation_local_delete(address).await
}

#[tauri::command]
pub async fn report_submit(
    state: State<'_, CoreState>,
    request: ReportSubmitRequest,
) -> Result<ReportSubmitResponse, CommandError> {
    state.guard_command("report_submit")?;
    state.report_submit(request).await
}

#[tauri::command]
pub async fn sync_pull(
    state: State<'_, CoreState>,
    request: SyncPullRequest,
) -> Result<SyncPullResponse, CommandError> {
    state.guard_command("sync_pull")?;
    state.sync_pull(request).await
}

#[tauri::command]
pub async fn request_list(
    state: State<'_, CoreState>,
) -> Result<RequestListResponse, CommandError> {
    state.guard_command("request_list")?;
    state.request_list().await
}

#[tauri::command]
pub async fn request_accept(
    state: State<'_, CoreState>,
    request: RequestAcceptRequest,
) -> Result<ConversationSummary, CommandError> {
    state.guard_command("request_accept")?;
    state.request_accept(request).await
}

#[tauri::command]
pub async fn request_reject(
    state: State<'_, CoreState>,
    request: RequestRejectRequest,
) -> Result<RequestRejectResponse, CommandError> {
    state.guard_command("request_reject")?;
    state.request_reject(request).await
}

#[tauri::command]
pub async fn block_add(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockedAddress, CommandError> {
    state.guard_command("block_add")?;
    state.block_add(request).await
}

#[tauri::command]
pub async fn block_remove(
    state: State<'_, CoreState>,
    request: BlockRequest,
) -> Result<BlockRemoveResponse, CommandError> {
    state.guard_command("block_remove")?;
    state.block_remove(request).await
}

#[tauri::command]
pub async fn block_list(
    state: State<'_, CoreState>,
    request: Option<BlockListRequest>,
) -> Result<BlockListResponse, CommandError> {
    state.guard_command("block_list")?;
    state.block_list(request.unwrap_or_default()).await
}

#[tauri::command]
pub async fn profile_get(state: State<'_, CoreState>) -> Result<ProfileGetResponse, CommandError> {
    state.guard_command("profile_get")?;
    state.profile_get().await
}

#[tauri::command]
pub async fn profile_set(
    state: State<'_, CoreState>,
    request: ProfileSetRequest,
) -> Result<ProfileSetResponse, CommandError> {
    state.guard_command("profile_set")?;
    state.profile_set(request).await
}

#[tauri::command]
pub async fn peer_profile_get(
    state: State<'_, CoreState>,
    request: PeerProfileGetRequest,
) -> Result<PeerProfileGetResponse, CommandError> {
    state.guard_command("peer_profile_get")?;
    state.peer_profile_get(request).await
}

#[tauri::command]
pub async fn contact_note_set(
    state: State<'_, CoreState>,
    request: ContactNoteSetRequest,
) -> Result<ContactNoteSetResponse, CommandError> {
    state.guard_command("contact_note_set")?;
    state.contact_note_set(request).await
}

#[tauri::command]
pub async fn relations_sync(
    state: State<'_, CoreState>,
    request: RelationsSyncRequest,
) -> Result<RelationsSyncResponse, CommandError> {
    state.guard_command("relations_sync")?;
    state.relations_sync(request).await
}

#[tauri::command]
pub async fn settings_get(state: State<'_, CoreState>) -> Result<Settings, CommandError> {
    state.guard_command("settings_get")?;
    state.settings_get().await
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, CoreState>,
    request: SettingsUpdateRequest,
) -> Result<Settings, CommandError> {
    state.guard_command("settings_update")?;
    state.settings_update(request).await
}

#[tauri::command]
pub async fn cache_stats_get(
    state: State<'_, CoreState>,
) -> Result<CacheStatsResponse, CommandError> {
    state.guard_command("cache_stats_get")?;
    state.cache_stats_get().await
}

#[tauri::command]
pub async fn cache_clear(
    state: State<'_, CoreState>,
    request: CacheClearRequest,
) -> Result<CacheClearResponse, CommandError> {
    state.guard_command("cache_clear")?;
    state.cache_clear(request).await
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
    state.cancel_preview()
}

#[tauri::command]
pub fn vault_secret_preview_begin(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_command("vault_secret_preview_begin")?;
    state.secret_preview_begin()
}

#[tauri::command]
pub fn vault_secret_preview_end(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_command("vault_secret_preview_end")?;
    state.secret_preview_end();
    Ok(())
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
    if matches!(status.state, VaultState::Unlocked) && !state.is_invalidation_active() {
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
    state.guard_command("vault_lock")?;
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
    state.guard_command("vault_enable_duress")?;
    state.enable_duress(request).await
}

#[tauri::command]
pub async fn vault_disable_duress(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.guard_command("vault_disable_duress")?;
    state.disable_duress(request).await
}

#[tauri::command]
pub async fn vault_export_mnemonic(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportMnemonicResponse, CommandError> {
    state.guard_command("vault_export_mnemonic")?;
    state.export_mnemonic(password).await
}

#[tauri::command]
pub async fn vault_enable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.guard_command("vault_enable_biometric")?;
    state.enable_biometric(request).await
}

#[tauri::command]
pub async fn vault_disable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.guard_command("vault_disable_biometric")?;
    state.disable_biometric(request).await
}

#[tauri::command]
pub async fn vault_unlock_biometric(
    state: State<'_, CoreState>,
) -> Result<VaultStatus, CommandError> {
    let status = state.unlock_biometric().await?;
    if matches!(status.state, VaultState::Unlocked) && !state.is_invalidation_active() {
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
    state.guard_command("permission_get")?;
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
    state.guard_command("permission_request")?;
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
    state.guard_command("push_status")?;
    Ok(state.push_state())
}

#[tauri::command]
pub async fn push_set_enabled(
    state: State<'_, CoreState>,
    enabled: bool,
) -> Result<PushState, CommandError> {
    state.guard_command("push_set_enabled")?;
    state.set_push_enabled(enabled).await
}

/// Upper bound for the read-only biometry probe; a wedged LocalAuthentication
/// call must not leave Settings waiting. Failure and timeout both return
/// `"none"`.
const BIOMETRY_KIND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// Reads the device's biometric modality without prompting. Never fails:
/// unsupported, failed and timed-out probes return `"none"`.
#[tauri::command]
pub async fn biometry_kind(state: State<'_, CoreState>) -> Result<String, CommandError> {
    state.guard_command("biometry_kind")?;
    biometry_kind_impl().await
}

async fn biometry_kind_impl() -> Result<String, CommandError> {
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
pub async fn open_app_settings(
    state: State<'_, CoreState>,
    target: Option<String>,
) -> Result<bool, CommandError> {
    state.guard_command("open_app_settings")?;
    tauri::async_runtime::spawn_blocking(move || permissions::open_settings(target.as_deref()))
        .await
        .map_err(|_| crate::error::internal())
}

/// Opens a whitelisted http/https/mailto link in the system browser. Any other
/// scheme fails closed as `INVALID_INPUT` before the OS is asked.
#[tauri::command]
pub async fn open_external(
    state: State<'_, CoreState>,
    url: String,
) -> Result<(), CommandError> {
    state.guard_command("open_external")?;
    open_external_impl(url).await
}

async fn open_external_impl(url: String) -> Result<(), CommandError> {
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
    use keel_session::AppStoreVerifyRequest;

    use crate::core::CoreState;
    use crate::purchases::PendingMembershipContext;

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
            let error = super::open_external_impl(url.to_string())
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "url {url:?}");
        }
    }

    /// Host builds have no browser, so an allowed scheme maps to an internal
    /// failure instead of claiming success.
    #[tokio::test]
    async fn open_external_maps_a_refused_open_to_an_error() {
        let error = super::open_external_impl("https://example.com".to_string())
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
    }

    #[tokio::test]
    async fn biometry_kind_defaults_to_none_when_unavailable() {
        assert_eq!(super::biometry_kind_impl().await.unwrap(), "none");
    }

    fn superseded_test_state(name: &str) -> (std::path::PathBuf, CoreState) {
        let dir = std::env::temp_dir().join(format!(
            "keel-ios-commands-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = CoreState::new(
            Ok(dir.clone()),
            std::sync::Arc::new(keel_session::StorageGate::new(dir.clone())),
        );
        (dir, state)
    }

    fn superseded_test_context() -> PendingMembershipContext {
        PendingMembershipContext {
            kind: crate::purchases::PendingMembershipKind::Purchase,
            product_id: Some("keel.membership.annual".to_owned()),
            from_entitlement: None,
            origin: Some(crate::purchases::PendingSubmissionOrigin::Manual),
        }
    }

    #[test]
    fn superseded_command_fail_closed_leaves_store_untouched() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let (dir, state) = superseded_test_state("superseded-fail-closed");
        let request = AppStoreVerifyRequest {
            transaction_id: Some("tx-secret-fail-closed".to_owned()),
            original_transaction_id: None,
        };
        let context = superseded_test_context();
        let tag = "a".repeat(64);
        let expected_generation = crate::purchases::replay_generation().wrapping_add(1);
        let (result, lines) = crate::log::capture_test_lines(|| {
            tauri::async_runtime::block_on(super::handle_superseded_submission(
                &state,
                &request,
                Some(&dir),
                Some(&tag),
                None,
                Some(&context),
                expected_generation,
                crate::purchases::pending_wipe_epoch(&dir),
                "manual",
            ))
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::VaultLocked);
        assert!(crate::purchases::pending_list(&dir).unwrap().is_empty());
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_submit_superseded"))
        );
        assert!(lines
            .iter()
            .any(|line| line.contains("decision=fail_closed")));
        assert!(lines
            .iter()
            .any(|line| line.contains("reason=account generation_changed=true")));
        assert!(lines.iter().any(|line| line.contains("record=no_record")));
        assert!(lines
            .iter()
            .all(|line| !line.contains("stage=rust_finish_call")));
        assert!(lines
            .iter()
            .all(|line| !line.contains("stage=rust_replay_schedule")));
        assert!(lines
            .iter()
            .all(|line| !line.contains("tx-secret-fail-closed")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_command_record_retryable_stages_pending_and_blocks_background_replay() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let (dir, state) = superseded_test_state("superseded-record-retryable");
        let request = AppStoreVerifyRequest {
            transaction_id: Some("tx-secret-retryable".to_owned()),
            original_transaction_id: None,
        };
        let context = superseded_test_context();
        let tag = "b".repeat(64);
        let expected_generation = crate::purchases::replay_generation().wrapping_add(1);
        let (result, lines) = crate::log::capture_test_lines(|| {
            tauri::async_runtime::block_on(super::handle_superseded_submission(
                &state,
                &request,
                Some(&dir),
                Some(&tag),
                Some(&tag),
                Some(&context),
                expected_generation,
                crate::purchases::pending_wipe_epoch(&dir),
                "manual",
            ))
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::VaultLocked);
        let pending = crate::purchases::pending_list(&dir).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(
            pending[0].transaction_id.as_deref(),
            Some("tx-secret-retryable")
        );
        assert!(lines
            .iter()
            .any(|line| line.contains("decision=record_retryable")));
        assert!(lines.iter().any(|line| line.contains("origin=manual")));
        assert!(lines.iter().any(|line| line.contains("record=staged")));
        assert!(lines
            .iter()
            .any(|line| line.contains("stage=rust_finish_decision finish=true")));
        assert!(lines
            .iter()
            .any(|line| line.contains("stage=rust_replay_schedule skipped=background")));
        assert!(lines.iter().all(|line| {
            !line.contains("stage=rust_replay_schedule") || line.contains("skipped=")
        }));
        assert!(lines
            .iter()
            .all(|line| !line.contains("tx-secret-retryable")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_command_record_retryable_active_schedules_replay() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let (dir, state) = superseded_test_state("superseded-active-schedule");
        state.sync_native_initial_state(true);
        let request = AppStoreVerifyRequest {
            transaction_id: Some("tx-secret-active".to_owned()),
            original_transaction_id: None,
        };
        let context = superseded_test_context();
        let tag = "c".repeat(64);
        let expected_generation = crate::purchases::replay_generation();
        let (result, lines) = crate::log::capture_test_lines(|| {
            tauri::async_runtime::block_on(super::handle_superseded_submission(
                &state,
                &request,
                Some(&dir),
                Some(&tag),
                Some(&tag),
                Some(&context),
                expected_generation,
                crate::purchases::pending_wipe_epoch(&dir),
                "manual",
            ))
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::VaultLocked);
        let pending = crate::purchases::pending_list(&dir).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(lines
            .iter()
            .any(|line| line.contains("stage=rust_replay_schedule")
                && !line.contains("skipped=")));
        assert!(lines
            .iter()
            .any(|line| line.contains("decision=record_retryable")));
        assert!(lines
            .iter()
            .all(|line| !line.contains("tx-secret-active")));
        crate::purchases::cancel_replay("test_active_schedule_cleanup");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn new_purchase_commands_register_twice_and_fail_closed_when_invalidated() {
        let source = include_str!("lib.rs");
        for command in [
            "purchases_subscription_audit",
            "purchases_ownership_check",
            "purchases_submit_owned",
            "purchases_record_conflict_hint",
            "purchases_clear_conflict_hint",
        ] {
            assert_eq!(
                source.matches(&format!("commands::{command},")).count(),
                2,
                "{command} must be registered in both debug and release handlers"
            );
        }
        let (dir, state) = superseded_test_state("new-purchase-command-gates");
        for command in [
            "purchases_subscription_audit",
            "purchases_ownership_check",
            "purchases_submit_owned",
            "purchases_record_conflict_hint",
            "purchases_clear_conflict_hint",
        ] {
            assert!(state.guard_command(command).is_ok());
            assert_eq!(
                state.ensure_purchases_available().unwrap_err().code,
                ErrorCode::VaultLocked,
                "{command} must fail closed while locked/network-closed"
            );
        }
        let marker = crate::session_invalidation::SessionInvalidationMarker::new(None, 4409);
        assert!(crate::session_invalidation::write_session_invalidation_marker_at(
            &crate::session_invalidation::marker_path(&dir),
            &marker
        ));
        for command in [
            "purchases_subscription_audit",
            "purchases_ownership_check",
            "purchases_submit_owned",
            "purchases_record_conflict_hint",
            "purchases_clear_conflict_hint",
        ] {
            assert_eq!(
                state.guard_command(command).unwrap_err().code,
                ErrorCode::VaultLocked,
                "{command} must not be in the invalidation allowlist"
            );
            assert_eq!(
                state.ensure_purchases_available().unwrap_err().code,
                ErrorCode::VaultLocked
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clipboard_write_image_is_registered_and_blocked_by_invalidation() {
        let source = include_str!("lib.rs");
        assert_eq!(
            source.matches("commands::clipboard_write_image,").count(),
            2,
            "clipboard_write_image must be registered in both debug and release handlers"
        );
        let (dir, state) = superseded_test_state("clipboard-write-image-gate");
        assert!(state.guard_command("clipboard_write_image").is_ok());
        let marker = crate::session_invalidation::SessionInvalidationMarker::new(None, 4409);
        assert!(crate::session_invalidation::write_session_invalidation_marker_at(
            &crate::session_invalidation::marker_path(&dir),
            &marker
        ));
        assert_eq!(
            state.guard_command("clipboard_write_image").unwrap_err().code,
            ErrorCode::VaultLocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Debug-only: shifts the lifecycle clock used for resume decisions so a
/// 1-hour background can be simulated. Never registered in release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn debug_advance_clock(state: State<'_, CoreState>, ms: i64) -> Result<(), CommandError> {
    state.guard_command("debug_advance_clock")?;
    state.advance_debug_clock(ms);
    Ok(())
}

/// Clears the system clipboard after the shared mnemonic copy timer. Best
/// effort: the native side may refuse and the UI has nothing to act on.
#[tauri::command]
pub async fn clipboard_clear(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_command("clipboard_clear")?;
    tauri::async_runtime::spawn_blocking(crate::clipboard::clear_clipboard)
        .await
        .map_err(|_| crate::error::internal())
}

/// Reads the system clipboard for the import screen's Paste button. The UI
/// calls this only on an explicit click; null means "nothing usable".
#[tauri::command]
pub async fn clipboard_read_text(
    state: State<'_, CoreState>,
) -> Result<Option<String>, CommandError> {
    state.guard_command("clipboard_read_text")?;
    tauri::async_runtime::spawn_blocking(crate::clipboard::read_clipboard_text)
        .await
        .map_err(|_| crate::error::internal())
}

/// Returns the pasteboard's change marker for the export page's 60-second
/// clear. Read-only: `changeCount` never raises the paste prompt.
#[tauri::command]
pub async fn clipboard_mark(state: State<'_, CoreState>) -> Result<String, CommandError> {
    state.guard_command("clipboard_mark")?;
    tauri::async_runtime::spawn_blocking(crate::clipboard::clipboard_mark)
        .await
        .map_err(|_| crate::error::internal())
}

/// Clears the pasteboard only when its change marker still equals `mark`, so
/// the export timer never wipes text the user copied since.
#[tauri::command]
pub async fn clipboard_clear_if_unchanged(
    state: State<'_, CoreState>,
    mark: String,
) -> Result<bool, CommandError> {
    state.guard_command("clipboard_clear_if_unchanged")?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::clipboard::clipboard_clear_if_unchanged(&mark)
    })
    .await
    .map_err(|_| crate::error::internal())
}

/// Copies a ready image under the shell's media temp tree to the general
/// pasteboard, local-only so it never syncs through Universal Clipboard.
/// Malformed requests fail as `INVALID_INPUT`; an unreadable, empty,
/// oversized or mismatching file and any pasteboard failure answer `false`.
#[tauri::command]
pub async fn clipboard_write_image(
    state: State<'_, CoreState>,
    path: String,
    mime: String,
) -> Result<bool, CommandError> {
    state.guard_command("clipboard_write_image")?;
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::clipboard::write_image(&data_dir, &path, &mime)
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// Saves a base64 PNG (no `data:` prefix) to the system photo library for the
/// Share your address page. Empty or malformed input fails as `INVALID_INPUT`
/// before any UIKit call; a denied photo permission or a failed write answers
/// `false` so the UI shows its failure notice.
#[tauri::command]
pub async fn save_image(
    state: State<'_, CoreState>,
    png_base64: String,
    file_name: String,
) -> Result<bool, CommandError> {
    state.guard_command("save_image")?;
    if !crate::image_save::is_safe_file_name(&file_name) {
        return Err(crate::error::invalid_input());
    }
    let bytes = crate::image_save::decode_png(&png_base64)
        .ok_or_else(crate::error::invalid_input)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::image_save::save_png_bytes_to_photos(bytes)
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
pub fn shell_log(state: State<'_, CoreState>, line: String) {
    if state.command_blocked("shell_log") {
        return;
    }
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
    state.guard_command("media_pick_image")?;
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
    state.guard_command("media_pick_images")?;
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

/// (id, name, image count) of each device album for the in-app picker.
/// First use may prompt for read access to the photo library.
#[tauri::command]
pub async fn media_library_albums(
    state: State<'_, CoreState>,
) -> Result<Vec<(String, String, u32)>, CommandError> {
    state.guard_command("media_library_albums")?;
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::library_albums(&data_dir, &gate)
            .map(|albums| albums.into_iter().map(|album| album.into_tuple()).collect())
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// (items, total, has_more) for one page of the in-app picker grid. Each item
/// is (id, thumb_path, width, height, taken_at); `album_id` "" lists all recent
/// photos, newest first.
#[tauri::command]
pub async fn media_library_list(
    state: State<'_, CoreState>,
    album_id: String,
    offset: u32,
    limit: u32,
) -> Result<(Vec<(String, String, u32, u32, u64)>, u32, bool), CommandError> {
    state.guard_command("media_library_list")?;
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::library_list(&data_dir, &gate, &album_id, offset, limit).map(
            |(items, total, has_more)| {
                (
                    items.into_iter().map(|item| item.into_tuple()).collect(),
                    total,
                    has_more,
                )
            },
        )
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// Cached larger JPEG preview path for one library item.
#[tauri::command]
pub async fn media_library_preview(
    state: State<'_, CoreState>,
    id: String,
) -> Result<String, CommandError> {
    state.guard_command("media_library_preview")?;
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::library_preview(&data_dir, &gate, &id)
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// Copies the selected library items into drafts in selection order: ordered
/// picks plus the count that could not be read.
#[tauri::command]
pub async fn media_library_import(
    state: State<'_, CoreState>,
    ids: Vec<String>,
) -> Result<(Vec<PickedImageTuple>, usize), CommandError> {
    state.guard_command("media_library_import")?;
    state.ensure_unlocked()?;
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::library_import(&data_dir, &gate, &ids).map(|(picks, failed)| {
            (
                picks.into_iter().map(|picked| picked.into_tuple()).collect(),
                failed as usize,
            )
        })
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

/// (path, mime, width, height, size_bytes) of the outgoing JPEG. `original`
/// keeps full resolution at a higher quality for the picker's "Original"
/// toggle.
#[tauri::command]
pub async fn media_image_to_jpeg(
    state: State<'_, CoreState>,
    path: String,
    original: Option<bool>,
) -> Result<(String, String, u32, u32, u64), CommandError> {
    state.guard_command("media_image_to_jpeg")?;
    let started = std::time::Instant::now();
    let data_dir = state.media_data_dir()?;
    let gate = state.storage_gate();
    let original = original.unwrap_or(false);
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::image_to_jpeg(&data_dir, &gate, &path, original).map(|file| file.into_tuple())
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
    state.guard_command("media_record_start")?;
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
    state.guard_command("media_record_stop")?;
    let gate = state.storage_gate();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::media::record_stop(&gate).map(|r| r.into_tuple())
    })
    .await
    .map_err(|_| crate::error::internal())?;
    state.guard_unlocked(result)
}

#[tauri::command]
pub async fn media_record_cancel(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.guard_command("media_record_cancel")?;
    tauri::async_runtime::spawn_blocking(crate::media::record_cancel)
        .await
        .map_err(|_| crate::error::internal())?
}

/// Removes unfinished drafts and returns how many files were deleted. The
/// lease is taken at the CoreState command entry (before `cleanup_ops`), so
/// the delete cannot interleave with a two-phase adopt (design §5.4).
#[tauri::command]
pub async fn media_cleanup_temp(state: State<'_, CoreState>) -> Result<u32, CommandError> {
    state.guard_command("media_cleanup_temp")?;
    state.media_cleanup_temp().await
}

/// Encrypts and uploads one object (main or preview). The plaintext rides as
/// an opaque handle to a shell temp file; the core seals the content key.
#[tauri::command]
pub async fn media_upload(
    state: State<'_, CoreState>,
    request: MediaUploadRequest,
) -> Result<MediaUploadResponse, CommandError> {
    state.guard_command("media_upload")?;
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
    state.guard_command("media_download")?;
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
    state.guard_command("media_ack")?;
    state.media_ack(request).await
}

#[tauri::command]
pub fn media_cancel(
    state: State<'_, CoreState>,
    request: MediaCancelRequest,
) -> Result<MediaCancelResponse, CommandError> {
    state.guard_command("media_cancel")?;
    state.media_cancel(request)
}
