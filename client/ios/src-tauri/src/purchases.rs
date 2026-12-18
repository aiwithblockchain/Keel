//! StoreKit 2 purchase bridge (StoreKit P5).
//!
//! The server owns entitlement; this module exposes StoreKit results to the
//! UI layer, which orchestrates `app-account-token` and
//! `POST /v1/membership/appstore`. On iOS the heavy lifting lives in
//! `gen/apple/Sources/keel-ios/StoreKitBridge.swift`, called through
//! `@_cdecl` symbols with a single JSON envelope per reply. Non-iOS builds use
//! a compiling stub: `products` returns an empty list and the mutating calls
//! fail closed with `INTERNAL`.
//!
//! It also owns the `pending-membership.json` store: a failed server
//! submission (network/503/timeout) is staged there and replayed with
//! 30s/60s/120s/300s backoff on startup, app foreground and after a restore.
//! Every store operation (direct submission, replay loop, account erase) is
//! serialized by a process-wide mutex; writes use a unique `create_new` temp
//! file with mode 0600, `sync_all`, and an atomic rename. StoreKit transactions
//! stay unfinished until their server outcome is recorded (success, permanent
//! rejection, or a durably staged retryable failure), then `keel_storekit_finish`
//! finishes them by transaction or original transaction id.
//!
//! Security notes: the app account token is wrapped in `Zeroizing<String>`,
//! validated as a UUID before it crosses FFI, never logged, and redacted from
//! `Debug` output (Swift's transient String copy is never logged or persisted).
//! Transactions that StoreKit cannot verify never become a `purchased` result.
//! Pending entries only contain server transaction ids (never tokens) and live
//! under `secure/` with owner-only permissions and file protection.

use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use keel_contracts::error::{CommandError, ErrorCode};
use keel_session::AppStoreVerifyRequest;
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use zeroize::Zeroizing;

/// Final App Store Connect product ids (2026-12-18); aligned with
/// `packages/contracts/src/membership.ts`, `client/ios/src/membershipConfig.ts`
/// and `gen/apple/Keel.storekit`. Builds may override them through the
/// environment variables below.
const DEFAULT_QUARTERLY_PRODUCT_ID: &str = "keel.membership.quarterly";
const DEFAULT_ANNUAL_PRODUCT_ID: &str = "keel.membership.annual";

/// Store manage-subscriptions page (opened through `open_external`).
pub const MANAGE_SUBSCRIPTIONS_URL: &str = "https://apps.apple.com/account/subscriptions";

/// Staged App Store submissions awaiting server verification.
pub const PENDING_MEMBERSHIP_FILE: &str = "pending-membership.json";

/// Shell→WebView notification that pending StoreKit transactions may be
/// drainable now (vault unlock / network gate open / new verified update).
pub(crate) const PENDING_TRANSACTIONS_EVENT: &str = "keel:purchases-pending";

/// Retry delays (ms): 30 s → 60 s → 120 s → 300 s cap.
pub const PENDING_RETRY_DELAYS_MS: [u64; 4] = [30_000, 60_000, 120_000, 300_000];

const MAX_PRODUCT_ID_CHARS: usize = 100;
const MAX_PRODUCT_IDS: usize = 10;
const MAX_TRANSACTION_ID_CHARS: usize = 64;
const MAX_PENDING_SUBMISSIONS: usize = 32;

/// Serializes every read-modify-write of the pending-membership store across
/// the process (direct submissions, replay loops, account erase).
static PENDING_STORE_LOCK: Mutex<()> = Mutex::new(());
/// Distinguishes atomic temp files so concurrent writers can never truncate
/// or rename each other's staging file.
static PENDING_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static REPLAY_GENERATION: AtomicU64 = AtomicU64::new(0);
static PURCHASES_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

const PENDING_TEMP_PREFIX: &str = ".pending-membership-";
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const BRIDGE_CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Product purchase and restore may display a system authentication sheet.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const BRIDGE_INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(600);

fn internal() -> CommandError {
    crate::error::internal()
}

fn invalid_input() -> CommandError {
    crate::error::invalid_input()
}

/// One auto-renewable subscription fetched from StoreKit, matching the shared
/// `PurchaseProduct` contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseProduct {
    pub id: String,
    pub display_price: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub period_unit: PurchasePeriodUnit,
}

/// Subscription billing period. Only the two membership plans are exposed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PurchasePeriodUnit {
    Quarter,
    Year,
}

/// Result of a StoreKit purchase attempt, matching the shared
/// `PurchaseResult` contract (`{result:"purchased"|"cancelled"|"pending"}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "camelCase")]
pub enum PurchaseResult {
    Purchased {
        #[serde(rename = "transactionId")]
        transaction_id: String,
        #[serde(rename = "originalTransactionId")]
        original_transaction_id: String,
    },
    Cancelled,
    Pending,
}

/// Verified transactions returned by a restore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseRestoreResult {
    pub transaction_ids: Vec<String>,
    pub original_transaction_ids: Vec<String>,
}

/// A verified transaction delivered by `Transaction.updates`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPurchaseTransaction {
    pub transaction_id: String,
    pub original_transaction_id: String,
}

/// Validated purchase arguments. `Debug` redacts the token so an accidental
/// format/log never exposes it; the token is zeroized when dropped.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
struct PurchaseArgs {
    product_id: String,
    app_account_token: Zeroizing<String>,
}

impl fmt::Debug for PurchaseArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PurchaseArgs")
            .field("product_id", &self.product_id)
            .field("app_account_token", &"<redacted>")
            .finish()
    }
}

fn validate_product_id(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_PRODUCT_ID_CHARS
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(invalid_input());
    }
    Ok(trimmed.to_owned())
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

fn validate_purchase_args(
    product_id: String,
    app_account_token: Zeroizing<String>,
) -> Result<PurchaseArgs, CommandError> {
    let product_id = validate_product_id(&product_id)?;
    let allowed = resolve_product_ids(None)?;
    if !allowed.iter().any(|id| id == &product_id) {
        return Err(invalid_input());
    }
    let token = app_account_token.trim();
    if !is_uuid(token) {
        return Err(invalid_input());
    }
    Ok(PurchaseArgs {
        product_id,
        app_account_token: Zeroizing::new(token.to_owned()),
    })
}

/// Default product ids, overridable at build time. Quarterly:
/// `KEEL_MEMBERSHIP_QUARTERLY_PRODUCT_ID`; annual:
/// `KEEL_MEMBERSHIP_ANNUAL_PRODUCT_ID` (falling back to the legacy single
/// `KEEL_MEMBERSHIP_PRODUCT_ID`).
fn default_product_ids() -> Vec<String> {
    let quarterly = option_env!("KEEL_MEMBERSHIP_QUARTERLY_PRODUCT_ID")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_QUARTERLY_PRODUCT_ID);
    let annual = option_env!("KEEL_MEMBERSHIP_ANNUAL_PRODUCT_ID")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            option_env!("KEEL_MEMBERSHIP_PRODUCT_ID")
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(DEFAULT_ANNUAL_PRODUCT_ID);
    vec![quarterly.to_owned(), annual.to_owned()]
}

fn resolve_product_ids(product_ids: Option<Vec<String>>) -> Result<Vec<String>, CommandError> {
    let configured = default_product_ids();
    let raw = match product_ids {
        Some(ids) if ids.is_empty() => return Err(invalid_input()),
        Some(ids) => ids,
        None => configured.clone(),
    };
    if raw.len() > MAX_PRODUCT_IDS {
        return Err(invalid_input());
    }
    let mut resolved: Vec<String> = Vec::with_capacity(raw.len());
    for id in raw {
        let id = validate_product_id(&id)?;
        // StoreKit queries and purchases are allowlisted to the configured
        // membership plans; an arbitrary product id never crosses FFI.
        if !configured.contains(&id) {
            return Err(invalid_input());
        }
        if !resolved.contains(&id) {
            resolved.push(id);
        }
    }
    if resolved.is_empty() {
        return Err(invalid_input());
    }
    Ok(resolved)
}

/// A pending submission must carry exactly one trimmed, non-empty id within
/// the server limit. Returns the normalized request.
fn normalize_submission(
    request: &AppStoreVerifyRequest,
) -> Result<AppStoreVerifyRequest, CommandError> {
    let transaction = request
        .transaction_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let original = request
        .original_transaction_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let normalized = match (transaction, original) {
        (Some(id), None) => AppStoreVerifyRequest {
            transaction_id: Some(id.to_owned()),
            original_transaction_id: None,
        },
        (None, Some(id)) => AppStoreVerifyRequest {
            transaction_id: None,
            original_transaction_id: Some(id.to_owned()),
        },
        _ => return Err(invalid_input()),
    };
    let id = normalized
        .transaction_id
        .as_deref()
        .or(normalized.original_transaction_id.as_deref())
        .unwrap_or_default();
    if id.chars().count() > MAX_TRANSACTION_ID_CHARS {
        return Err(invalid_input());
    }
    Ok(normalized)
}

fn same_submission(left: &AppStoreVerifyRequest, right: &AppStoreVerifyRequest) -> bool {
    left.transaction_id == right.transaction_id
        && left.original_transaction_id == right.original_transaction_id
}

pub(crate) fn pending_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(crate::storage::SECURE_DIR)
        .join(PENDING_MEMBERSHIP_FILE)
}

fn pending_lock() -> MutexGuard<'static, ()> {
    PENDING_STORE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Loads staged submissions. A missing file is an empty store; a malformed
/// file fails closed instead of silently dropping a paid transaction.
fn pending_list_locked(
    data_dir: &Path,
) -> Result<Vec<AppStoreVerifyRequest>, CommandError> {
    let path = pending_path(data_dir);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(internal()),
    };
    let raw: Vec<AppStoreVerifyRequest> = serde_json::from_str(&text).map_err(|_| internal())?;
    let mut entries = Vec::with_capacity(raw.len());
    for item in raw {
        let normalized = normalize_submission(&item).map_err(|_| internal())?;
        if !entries.contains(&normalized) && entries.len() < MAX_PENDING_SUBMISSIONS {
            entries.push(normalized);
        }
    }
    Ok(entries)
}

pub(crate) fn pending_list(data_dir: &Path) -> Result<Vec<AppStoreVerifyRequest>, CommandError> {
    let _guard = pending_lock();
    pending_list_locked(data_dir)
}

fn ensure_pending_parent(parent: &Path) -> Result<(), CommandError> {
    if parent.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(parent).map_err(|_| internal())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| internal())?;
    }
    crate::storage::set_file_protection_complete(parent).map_err(|_| internal())?;
    Ok(())
}

fn pending_write_locked(
    data_dir: &Path,
    entries: &[AppStoreVerifyRequest],
) -> Result<(), CommandError> {
    let path = pending_path(data_dir);
    let parent = path.parent().ok_or_else(internal)?;
    ensure_pending_parent(parent)?;
    let text = serde_json::to_vec(entries).map_err(|_| internal())?;
    let sequence = PENDING_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        "{PENDING_TEMP_PREFIX}{}-{sequence}.tmp",
        std::process::id()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&tmp) {
        Ok(file) => file,
        Err(_) => return Err(internal()),
    };
    let written = file.write_all(&text).and_then(|_| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(internal());
    }
    if crate::storage::set_file_protection_complete(&tmp).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(internal());
    }
    if std::fs::rename(&tmp, &path).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(internal());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    let _ = crate::storage::set_file_protection_complete(&path);
    Ok(())
}

fn pending_add_locked(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
) -> Result<(), CommandError> {
    let normalized = normalize_submission(request)?;
    let mut entries = pending_list_locked(data_dir)?;
    if entries
        .iter()
        .any(|entry| same_submission(entry, &normalized))
    {
        return Ok(());
    }
    if entries.len() >= MAX_PENDING_SUBMISSIONS {
        return Err(internal());
    }
    entries.push(normalized);
    pending_write_locked(data_dir, &entries)
}

#[cfg(test)]
pub(crate) fn pending_add(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
) -> Result<(), CommandError> {
    let _guard = pending_lock();
    pending_add_locked(data_dir, request)
}

fn pending_remove_locked(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
) -> Result<(), CommandError> {
    let normalized = normalize_submission(request)?;
    let mut entries = pending_list_locked(data_dir)?;
    let before = entries.len();
    entries.retain(|entry| !same_submission(entry, &normalized));
    if entries.len() == before {
        return Ok(());
    }
    pending_write_locked(data_dir, &entries)
}

#[cfg(test)]
pub(crate) fn pending_remove(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
) -> Result<(), CommandError> {
    let _guard = pending_lock();
    pending_remove_locked(data_dir, request)
}

/// Cancels any in-flight pending replay loop.
pub(crate) fn cancel_replay() {
    REPLAY_GENERATION.fetch_add(1, Ordering::SeqCst);
}

/// Removes the pending store and all of its temp files under the process lock,
/// cancelling any replay loop first. Missing files count as success. Used by
/// account erase/duress wipe so a retired account can never replay a staged
/// transaction under a later login or address.
pub(crate) fn clear_pending_store(data_dir: &Path) -> Result<(), CommandError> {
    cancel_replay();
    let _guard = pending_lock();
    let path = pending_path(data_dir);
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(internal()),
    }
    let Some(parent) = path.parent() else {
        return Err(internal());
    };
    let entries = match std::fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(internal()),
    };
    let mut complete = true;
    for entry in entries {
        let Ok(entry) = entry else {
            complete = false;
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !(name.starts_with(PENDING_TEMP_PREFIX) && name.ends_with(".tmp")) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            complete = false;
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        match std::fs::remove_file(entry.path()) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => complete = false,
        }
    }
    if complete {
        Ok(())
    } else {
        Err(internal())
    }
}

/// Only validation and binding conflicts are permanent; every other failure
/// (network/503/timeout, locked vault, session not ready, rate limit) keeps
/// the transaction staged for a later replay.
pub(crate) fn submission_is_retryable(error: &CommandError) -> bool {
    !matches!(
        error.code,
        ErrorCode::InvalidInput | ErrorCode::MembershipConflict
    )
}

/// Records a server submission outcome in the pending store under the process
/// mutex. A success or a permanent rejection clears any matching entry; a
/// retryable failure stages it. Returns `Ok(true)` only when the transaction
/// is durably staged (and a replay should be scheduled). Any store failure is
/// returned, never silently treated as staged.
pub(crate) fn record_submission_outcome<T>(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
    outcome: &Result<T, CommandError>,
) -> Result<bool, CommandError> {
    let _guard = pending_lock();
    let normalized = normalize_submission(request)?;
    match outcome {
        Ok(_) => {
            pending_remove_locked(data_dir, &normalized)?;
            Ok(false)
        }
        Err(error) if submission_is_retryable(error) => {
            pending_add_locked(data_dir, &normalized)?;
            Ok(true)
        }
        Err(_) => {
            pending_remove_locked(data_dir, &normalized)?;
            Ok(false)
        }
    }
}

/// StoreKit `finish()` policy: finish after a server success, after a
/// permanent rejection, or after a retryable failure has been durably staged.
/// A retryable failure that could not be staged stays unfinished so StoreKit
/// redelivers it through `Transaction.unfinished`/`Transaction.updates`.
pub(crate) fn should_finish_submission<T>(
    outcome: &Result<T, CommandError>,
    staged: bool,
) -> bool {
    match outcome {
        Ok(_) => true,
        Err(error) => !submission_is_retryable(error) || staged,
    }
}

/// Best-effort `keel_storekit_finish` for a submission id (transaction id or
/// original transaction id). Failures are logged without ids and leave the
/// transaction unfinished for later redelivery.
pub(crate) async fn finish_submission(request: &AppStoreVerifyRequest) {
    let Ok(normalized) = normalize_submission(request) else {
        return;
    };
    let Some(id) = normalized
        .transaction_id
        .as_deref()
        .or(normalized.original_transaction_id.as_deref())
    else {
        return;
    };
    if finish_transaction_id(id).await.is_err() {
        crate::core::log_warn("membership store transaction finish failed");
    }
}

/// Backoff delay after `attempt` failed replay passes (0-based), capped at the
/// final 300 s step.
pub(crate) fn pending_retry_delay_ms(attempt: u32) -> u64 {
    let index = (attempt as usize).min(PENDING_RETRY_DELAYS_MS.len() - 1);
    PENDING_RETRY_DELAYS_MS[index]
}

/// Cancels any in-flight pending replay loop (called when the app backgrounds).
pub(crate) fn on_background() {
    cancel_replay();
}

/// Emits the shell→WebView pending-transaction notification when the app
/// handle is attached. Best effort: the WebView also drains on foreground,
/// mount and failed-drain retries.
pub(crate) fn emit_pending_event() {
    if let Some(app) = PURCHASES_APP.get() {
        let _ = app.emit(PENDING_TRANSACTIONS_EVENT, ());
    }
}

#[cfg(target_os = "ios")]
extern "C" fn storekit_updates_available() {
    emit_pending_event();
}

/// Starts (or restarts) the pending submission replay loop. Any earlier loop
/// observes the bumped generation and exits after its current await without
/// touching the store or finishing its transaction; the new loop replays.
pub(crate) fn request_replay(state: crate::core::CoreState) {
    let generation = REPLAY_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(run_pending_replay(state, generation));
}

async fn run_pending_replay(state: crate::core::CoreState, generation: u64) {
    let mut attempt: u32 = 0;
    loop {
        if REPLAY_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let Ok(data_dir) = state.app_data_dir() else {
            crate::core::log_warn("membership pending replay skipped: data directory unavailable");
            return;
        };
        let pending = match pending_list(&data_dir) {
            Ok(pending) => pending,
            Err(_) => {
                crate::core::log_warn("membership pending replay stopped: store unreadable");
                return;
            }
        };
        if pending.is_empty() {
            return;
        }
        // Strict 30/60/120/300 s schedule before every replay pass, including
        // the first pass after a direct submission staged a retryable failure.
        let delay = pending_retry_delay_ms(attempt);
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if REPLAY_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let pending = match pending_list(&data_dir) {
            Ok(pending) => pending,
            Err(_) => {
                crate::core::log_warn("membership pending replay stopped: store unreadable");
                return;
            }
        };
        if pending.is_empty() {
            return;
        }
        for entry in pending {
            if REPLAY_GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            let outcome = state.membership_submit_appstore(entry.clone()).await;
            // A superseded loop must not record a stale outcome (or finish the
            // transaction) after a newer replay generation took over.
            if REPLAY_GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            let staged = match record_submission_outcome(&data_dir, &entry, &outcome) {
                Ok(staged) => staged,
                Err(_) => {
                    crate::core::log_warn("membership pending store update failed");
                    false
                }
            };
            if should_finish_submission(&outcome, staged) {
                finish_submission(&entry).await;
            }
            if REPLAY_GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
        }
        match pending_list(&data_dir) {
            Ok(left) if left.is_empty() => return,
            Ok(_) => {}
            Err(_) => {
                crate::core::log_warn("membership pending replay stopped: store unreadable");
                return;
            }
        }
        attempt = attempt.saturating_add(1);
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_envelope(text: &str) -> Result<serde_json::Value, CommandError> {
    use serde_json::Value;

    let value: Value = serde_json::from_str(text).map_err(|_| internal())?;
    let ok = value
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or_else(internal)?;
    if ok {
        value.get("data").cloned().ok_or_else(internal)
    } else {
        let code = value
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        Err(CommandError::new(map_bridge_error_code(code)))
    }
}

#[cfg(any(target_os = "ios", test))]
fn map_bridge_error_code(code: &str) -> ErrorCode {
    match code {
        "invalid_token" | "invalid_product" | "invalid_transaction" => ErrorCode::InvalidInput,
        "product_not_found" => ErrorCode::NotFound,
        "verification_failed" => ErrorCode::Forbidden,
        _ => ErrorCode::Internal,
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_finish(data: &serde_json::Value) -> Result<(), CommandError> {
    if data
        .get("finished")
        .and_then(serde_json::Value::as_bool)
        .is_some()
    {
        Ok(())
    } else {
        Err(internal())
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_products(data: &serde_json::Value) -> Result<Vec<PurchaseProduct>, CommandError> {
    let array = data.as_array().ok_or_else(internal)?;
    let mut products = Vec::with_capacity(array.len());
    for item in array {
        let id = item
            .get("id")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(internal)?;
        let display_price = item
            .get("displayPrice")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(internal)?;
        let display_name = item
            .get("displayName")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let period_unit = match item.get("periodUnit").and_then(serde_json::Value::as_str) {
            Some("quarter") => PurchasePeriodUnit::Quarter,
            Some("year") => PurchasePeriodUnit::Year,
            _ => return Err(internal()),
        };
        products.push(PurchaseProduct {
            id: id.to_owned(),
            display_price: display_price.to_owned(),
            display_name,
            period_unit,
        });
    }
    Ok(products)
}

#[cfg(any(target_os = "ios", test))]
fn parse_purchase(data: &serde_json::Value) -> Result<PurchaseResult, CommandError> {
    let result = data
        .get("result")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(internal)?;
    match result {
        "purchased" => {
            let transaction_id = data
                .get("transactionId")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(internal)?;
            let original_transaction_id = data
                .get("originalTransactionId")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(internal)?;
            if transaction_id.chars().count() > MAX_TRANSACTION_ID_CHARS
                || original_transaction_id.chars().count() > MAX_TRANSACTION_ID_CHARS
            {
                return Err(internal());
            }
            Ok(PurchaseResult::Purchased {
                transaction_id: transaction_id.to_owned(),
                original_transaction_id: original_transaction_id.to_owned(),
            })
        }
        "cancelled" => Ok(PurchaseResult::Cancelled),
        "pending" => Ok(PurchaseResult::Pending),
        _ => Err(internal()),
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_transaction_id_list(
    data: &serde_json::Value,
    key: &str,
) -> Result<Vec<String>, CommandError> {
    let array = data
        .get(key)
        .and_then(serde_json::Value::as_array)
        .ok_or_else(internal)?;
    let mut ids = Vec::with_capacity(array.len());
    for item in array {
        let id = item
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(internal)?;
        if id.chars().count() > MAX_TRANSACTION_ID_CHARS {
            return Err(internal());
        }
        ids.push(id.to_owned());
    }
    Ok(ids)
}

#[cfg(any(target_os = "ios", test))]
fn parse_restore(data: &serde_json::Value) -> Result<PurchaseRestoreResult, CommandError> {
    Ok(PurchaseRestoreResult {
        transaction_ids: parse_transaction_id_list(data, "transactionIds")?,
        original_transaction_ids: parse_transaction_id_list(data, "originalTransactionIds")?,
    })
}

#[cfg(any(target_os = "ios", test))]
fn parse_pending(
    data: &serde_json::Value,
) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
    let array = data.as_array().ok_or_else(internal)?;
    let mut items = Vec::with_capacity(array.len());
    for item in array {
        let transaction_id = item
            .get("transactionId")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(internal)?;
        let original_transaction_id = item
            .get("originalTransactionId")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(internal)?;
        if transaction_id.chars().count() > MAX_TRANSACTION_ID_CHARS
            || original_transaction_id.chars().count() > MAX_TRANSACTION_ID_CHARS
        {
            return Err(internal());
        }
        items.push(PendingPurchaseTransaction {
            transaction_id: transaction_id.to_owned(),
            original_transaction_id: original_transaction_id.to_owned(),
        });
    }
    Ok(items)
}

/// Query the store for the configured membership products. `None` uses the
/// build-time default ids; an explicit list must only name those configured
/// plans (validated and deduplicated).
pub async fn products(
    product_ids: Option<Vec<String>>,
) -> Result<Vec<PurchaseProduct>, CommandError> {
    let ids = resolve_product_ids(product_ids)?;
    imp::products(&ids).await
}

/// Buy one configured membership product with the server-issued app account
/// token (zeroized after use; Swift's transient copy is never logged or
/// persisted).
pub async fn purchase(
    product_id: String,
    app_account_token: Zeroizing<String>,
) -> Result<PurchaseResult, CommandError> {
    let args = validate_purchase_args(product_id, app_account_token)?;
    imp::purchase(args).await
}

/// Restore purchases through `AppStore.sync()` and current entitlements.
/// StoreKit transactions stay unfinished until the server outcome for each
/// submitted id is recorded through `keel_storekit_finish`.
pub async fn restore() -> Result<PurchaseRestoreResult, CommandError> {
    imp::restore().await
}

/// Drain verified transactions delivered by `Transaction.updates` (or
/// unfinished at launch). They are not finished here; each is finished after
/// its server submission outcome is recorded.
pub async fn pending_transactions() -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
    imp::pending_transactions().await
}

async fn finish_transaction_id(identifier: &str) -> Result<(), CommandError> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_TRANSACTION_ID_CHARS {
        return Err(invalid_input());
    }
    imp::finish(trimmed).await
}

/// Open the App Store's manage-subscriptions page through the shared
/// external-link whitelist.
pub async fn manage_subscriptions() -> Result<(), CommandError> {
    let opened = tauri::async_runtime::spawn_blocking(|| {
        crate::permissions::open_external_url(MANAGE_SUBSCRIPTIONS_URL)
    })
    .await
    .map_err(|_| internal())?;
    if opened {
        Ok(())
    } else {
        Err(internal())
    }
}

/// Starts the StoreKit `Transaction.updates` listener, wires its verified
/// update notification to the WebView event, and schedules replay of any
/// staged membership submissions (startup path).
pub fn install(state: crate::core::CoreState) {
    if let Some(app) = state.app_handle() {
        let _ = PURCHASES_APP.set(app);
    }
    imp::set_update_callback();
    imp::ensure_listener();
    request_replay(state);
}

#[cfg(target_os = "ios")]
mod imp {
    use std::ffi::{c_char, c_void, CStr, CString};

    use serde_json::Value;
    use tokio::sync::oneshot;

    use super::*;

    type RawCallback = unsafe extern "C" fn(*const c_char, *mut c_void);

    extern "C" {
        fn keel_storekit_products(
            product_ids: *const c_char,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_purchase(
            product_id: *const c_char,
            app_account_token: *const c_char,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_restore(callback: RawCallback, context: *mut c_void);
        fn keel_storekit_pending(callback: RawCallback, context: *mut c_void);
        fn keel_storekit_finish(
            identifier: *const c_char,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_set_update_callback(callback: extern "C" fn());
        fn keel_storekit_ensure_listener();
    }

    /// Heap-owned reply channel. Swift receives its raw pointer as the callback
    /// context and hands it back unchanged; the Rust callback reclaims and
    /// drops it exactly once.
    struct Reply {
        tx: oneshot::Sender<Result<String, ()>>,
    }

    unsafe extern "C" fn reply_callback(payload: *const c_char, context: *mut c_void) {
        if context.is_null() {
            return;
        }
        // SAFETY: context is the Box<Reply> created for this call, and the
        // Swift bridge invokes the callback exactly once with it.
        let reply = Box::from_raw(context.cast::<Reply>());
        let text = if payload.is_null() {
            Err(())
        } else {
            // SAFETY: Swift passes a NUL-terminated UTF-8 C string that stays
            // valid until this callback returns.
            CStr::from_ptr(payload)
                .to_str()
                .map(str::to_owned)
                .map_err(|_| ())
        };
        let _ = reply.tx.send(text);
    }

    /// Bounded wait for one Swift bridge callback. A timed-out call leaves the
    /// heap-allocated `Reply` context owned by Swift until its eventual
    /// callback reclaims it; Rust never frees it after a timeout (no
    /// use-after-free) and only the caller stops waiting.
    async fn bridge_call_with_timeout<F>(
        start: F,
        timeout: Duration,
    ) -> Result<Value, CommandError>
    where
        F: FnOnce(RawCallback, *mut c_void),
    {
        let (tx, rx) = oneshot::channel();
        let context = Box::into_raw(Box::new(Reply { tx })).cast::<c_void>();
        start(reply_callback, context);
        let waited = tokio::time::timeout(timeout, rx)
            .await
            .map_err(|_| CommandError::new(ErrorCode::AppstoreUnavailable))?;
        let text = waited.map_err(|_| internal())?.map_err(|_| internal())?;
        parse_envelope(&text)
    }

    async fn bridge_call<F>(start: F) -> Result<Value, CommandError>
    where
        F: FnOnce(RawCallback, *mut c_void),
    {
        bridge_call_with_timeout(start, BRIDGE_CALL_TIMEOUT).await
    }

    fn c_string(value: &str) -> Result<CString, CommandError> {
        CString::new(value).map_err(|_| invalid_input())
    }

    pub(super) fn set_update_callback() {
        // SAFETY: passes a process-lifetime Rust extern fn pointer; Swift only
        // stores and invokes it, never dereferencing or freeing it.
        unsafe { keel_storekit_set_update_callback(super::storekit_updates_available) };
    }

    pub(super) fn ensure_listener() {
        // SAFETY: takes no arguments; Swift starts the updates task at most
        // once per process.
        unsafe { keel_storekit_ensure_listener() };
    }

    pub(super) async fn products(ids: &[String]) -> Result<Vec<PurchaseProduct>, CommandError> {
        let joined = c_string(&ids.join(","))?;
        let data = bridge_call(move |callback, context| {
            // SAFETY: `joined` stays alive until the extern call returns and
            // Swift copies the C string synchronously before spawning its task.
            unsafe { keel_storekit_products(joined.as_ptr(), callback, context) };
        })
        .await?;
        parse_products(&data)
    }

    pub(super) async fn purchase(args: PurchaseArgs) -> Result<PurchaseResult, CommandError> {
        let product_id = c_string(&args.product_id)?;
        // `app_account_token` is Zeroizing on the Rust side; `CString` and
        // Swift's String copy are transient stack/task copies that are never
        // logged or persisted.
        let token = c_string(args.app_account_token.as_str())?;
        let data = bridge_call_with_timeout(
            move |callback, context| {
                // SAFETY: both C strings stay alive until the extern call
                // returns and Swift copies them synchronously before spawning
                // its task.
                unsafe {
                    keel_storekit_purchase(product_id.as_ptr(), token.as_ptr(), callback, context)
                };
            },
            BRIDGE_INTERACTIVE_TIMEOUT,
        )
        .await?;
        parse_purchase(&data)
    }

    pub(super) async fn restore() -> Result<PurchaseRestoreResult, CommandError> {
        let data = bridge_call_with_timeout(
            |callback, context| {
                // SAFETY: no input pointers; Swift replies through the callback.
                unsafe { keel_storekit_restore(callback, context) };
            },
            BRIDGE_INTERACTIVE_TIMEOUT,
        )
        .await?;
        parse_restore(&data)
    }

    pub(super) async fn pending_transactions(
    ) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
        let data = bridge_call(|callback, context| {
            // SAFETY: no input pointers; Swift replies through the callback.
            unsafe { keel_storekit_pending(callback, context) };
        })
        .await?;
        parse_pending(&data)
    }

    pub(super) async fn finish(identifier: &str) -> Result<(), CommandError> {
        let identifier = c_string(identifier)?;
        let data = bridge_call(move |callback, context| {
            // SAFETY: the C string stays alive until the extern call returns
            // and Swift copies it synchronously.
            unsafe { keel_storekit_finish(identifier.as_ptr(), callback, context) };
        })
        .await?;
        parse_finish(&data)
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    use super::*;

    pub(super) fn set_update_callback() {}

    pub(super) fn ensure_listener() {}

    pub(super) async fn products(ids: &[String]) -> Result<Vec<PurchaseProduct>, CommandError> {
        let _ = ids;
        Ok(Vec::new())
    }

    pub(super) async fn purchase(_args: PurchaseArgs) -> Result<PurchaseResult, CommandError> {
        Err(internal())
    }

    pub(super) async fn restore() -> Result<PurchaseRestoreResult, CommandError> {
        Err(internal())
    }

    pub(super) async fn pending_transactions(
    ) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
        Err(internal())
    }

    pub(super) async fn finish(_identifier: &str) -> Result<(), CommandError> {
        Err(internal())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_product_ids_match_contract_constants() {
        assert_eq!(DEFAULT_QUARTERLY_PRODUCT_ID, "keel.membership.quarterly");
        assert_eq!(DEFAULT_ANNUAL_PRODUCT_ID, "keel.membership.annual");
    }

    #[test]
    fn resolve_product_ids_defaults_dedupes_and_rejects_bad_input() {
        let default = resolve_product_ids(None).unwrap();
        assert_eq!(
            default,
            vec![
                "keel.membership.quarterly".to_owned(),
                "keel.membership.annual".to_owned(),
            ]
        );
        assert_eq!(
            resolve_product_ids(Some(vec![
                " keel.membership.annual ".to_owned(),
                "keel.membership.annual".to_owned(),
                "keel.membership.quarterly".to_owned(),
            ]))
            .unwrap(),
            vec![
                "keel.membership.annual".to_owned(),
                "keel.membership.quarterly".to_owned(),
            ]
        );
        // Only the configured plans are accepted; arbitrary ids fail closed.
        for bad in [
            Some(vec![]),
            Some(vec!["".to_owned()]),
            Some(vec!["bad id".to_owned()]),
            Some(vec!["bad,id".to_owned()]),
            Some(vec!["other.product".to_owned()]),
            Some(vec!["a".repeat(MAX_PRODUCT_ID_CHARS + 1)]),
            Some(vec!["keel.membership.annual".to_owned(); MAX_PRODUCT_IDS + 1]),
        ] {
            assert_eq!(
                resolve_product_ids(bad).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }
    }

    #[test]
    fn purchase_args_validate_uuid_and_redact_token() {
        let token = "123e4567-e89b-12d3-a456-426614174000";
        let args = validate_purchase_args(
            " keel.membership.annual ".to_owned(),
            Zeroizing::new(token.to_owned()),
        )
        .unwrap();
        assert_eq!(args.product_id, "keel.membership.annual");
        assert_eq!(args.app_account_token.as_str(), token);
        let debug = format!("{args:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains(token));

        for bad in [
            "",
            "not-a-uuid",
            "123e4567e89b12d3a456426614174000",
            "123e4567-e89b-12d3-a456-42661417400",
            "123e4567-e89b-12d3-a456-42661417400g",
        ] {
            assert_eq!(
                validate_purchase_args(
                    "keel.membership.annual".to_owned(),
                    Zeroizing::new(bad.to_owned())
                )
                .unwrap_err()
                .code,
                ErrorCode::InvalidInput,
                "token {bad:?}"
            );
        }
        for product in ["", "other.product", "com.huaxia.keel.membership.legacy"] {
            assert_eq!(
                validate_purchase_args(product.to_owned(), Zeroizing::new(token.to_owned()))
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput,
                "product {product:?}"
            );
        }
    }

    #[test]
    fn parses_products_and_rejects_malformed_items() {
        let data: serde_json::Value = serde_json::from_str(
            r#"[
              {"id":"p.q","displayPrice":"$105.99","displayName":"Quarterly","periodUnit":"quarter"},
              {"id":"p.a","displayPrice":"$359.99","periodUnit":"year"}
            ]"#,
        )
        .unwrap();
        let products = parse_products(&data).unwrap();
        assert_eq!(products.len(), 2);
        assert_eq!(products[0].period_unit, PurchasePeriodUnit::Quarter);
        assert_eq!(products[0].display_name.as_deref(), Some("Quarterly"));
        assert_eq!(products[1].period_unit, PurchasePeriodUnit::Year);
        assert_eq!(products[1].display_name, None);

        let bad_period: serde_json::Value =
            serde_json::from_str(r#"[{"id":"p","displayPrice":"$1","periodUnit":"month"}]"#)
                .unwrap();
        assert_eq!(
            parse_products(&bad_period).unwrap_err().code,
            ErrorCode::Internal
        );
        let missing_price: serde_json::Value =
            serde_json::from_str(r#"[{"id":"p","periodUnit":"year"}]"#).unwrap();
        assert_eq!(
            parse_products(&missing_price).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn parses_purchase_results_and_serializes_contract_shape() {
        let purchased = parse_purchase(&serde_json::json!({
            "result": "purchased",
            "transactionId": "2000000123",
            "originalTransactionId": "1000000123"
        }))
        .unwrap();
        assert_eq!(
            purchased,
            PurchaseResult::Purchased {
                transaction_id: "2000000123".to_owned(),
                original_transaction_id: "1000000123".to_owned(),
            }
        );
        let value = serde_json::to_value(&purchased).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "result": "purchased",
                "transactionId": "2000000123",
                "originalTransactionId": "1000000123"
            })
        );
        assert_eq!(
            parse_purchase(&serde_json::json!({"result":"cancelled"})).unwrap(),
            PurchaseResult::Cancelled
        );
        assert_eq!(
            parse_purchase(&serde_json::json!({"result":"pending"})).unwrap(),
            PurchaseResult::Pending
        );
        assert_eq!(
            serde_json::to_value(PurchaseResult::Cancelled).unwrap(),
            serde_json::json!({"result": "cancelled"})
        );
        // A purchased result without ids must fail closed.
        assert_eq!(
            parse_purchase(&serde_json::json!({"result":"purchased"}))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            parse_purchase(&serde_json::json!({"result":"mystery"}))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn parses_restore_and_pending_lists() {
        let restore = parse_restore(&serde_json::json!({
            "transactionIds": ["2", "1"],
            "originalTransactionIds": ["1"]
        }))
        .unwrap();
        assert_eq!(restore.transaction_ids, vec!["2", "1"]);
        assert_eq!(restore.original_transaction_ids, vec!["1"]);
        assert!(parse_restore(&serde_json::json!({})).is_err());

        let pending = parse_pending(&serde_json::json!([
            {"transactionId": "2", "originalTransactionId": "1"}
        ]))
        .unwrap();
        assert_eq!(
            pending,
            vec![PendingPurchaseTransaction {
                transaction_id: "2".to_owned(),
                original_transaction_id: "1".to_owned(),
            }]
        );
        assert_eq!(
            serde_json::to_value(&pending[0]).unwrap(),
            serde_json::json!({"transactionId": "2", "originalTransactionId": "1"})
        );
        assert!(parse_pending(&serde_json::json!([{}])).is_err());
    }

    #[test]
    fn parses_envelope_and_maps_bridge_errors() {
        let data = parse_envelope(r#"{"ok":true,"data":[1,2]}"#).unwrap();
        assert_eq!(data, serde_json::json!([1, 2]));
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"invalid_token"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"product_not_found"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"verification_failed"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"purchase_failed"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"invalid_transaction"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(parse_envelope(r#"{"ok":true}"#).is_err());
        assert!(parse_envelope("not json").is_err());
    }

    #[test]
    fn parses_finish_envelopes() {
        assert!(parse_finish(&serde_json::json!({"finished": true})).is_ok());
        assert!(parse_finish(&serde_json::json!({"finished": false})).is_ok());
        assert_eq!(
            parse_finish(&serde_json::json!({})).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            parse_finish(&serde_json::json!({"finished": "yes"}))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
    }

    #[tokio::test]
    async fn host_stub_returns_empty_products_and_fails_closed() {
        #[cfg(not(target_os = "ios"))]
        {
            assert_eq!(products(None).await.unwrap(), Vec::new());
            let token = "123e4567-e89b-12d3-a456-426614174000";
            assert_eq!(
                purchase(
                    "keel.membership.annual".to_owned(),
                    Zeroizing::new(token.to_owned())
                )
                .await
                .unwrap_err()
                .code,
                ErrorCode::Internal
            );
            assert_eq!(restore().await.unwrap_err().code, ErrorCode::Internal);
            assert_eq!(
                pending_transactions().await.unwrap_err().code,
                ErrorCode::Internal
            );
        }
        // Validation runs before the platform stub on every target.
        assert_eq!(
            purchase("".to_owned(), Zeroizing::new("bad".to_owned()))
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            purchase(
                "other.product".to_owned(),
                Zeroizing::new("123e4567-e89b-12d3-a456-426614174000".to_owned())
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::InvalidInput
        );
    }

    #[tokio::test]
    async fn manage_subscriptions_url_is_whitelisted() {
        assert!(crate::permissions::is_allowed_external_url(
            MANAGE_SUBSCRIPTIONS_URL
        ));
        assert!(MANAGE_SUBSCRIPTIONS_URL.starts_with("https://apps.apple.com/"));
    }

    fn temp_data_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("keel-ios-purchases-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn request(transaction: Option<&str>, original: Option<&str>) -> AppStoreVerifyRequest {
        AppStoreVerifyRequest {
            transaction_id: transaction.map(str::to_owned),
            original_transaction_id: original.map(str::to_owned),
        }
    }

    #[test]
    fn pending_store_lives_under_secure_and_starts_empty() {
        let dir = temp_data_dir("empty");
        assert_eq!(
            pending_path(&dir),
            dir.join(crate::storage::SECURE_DIR)
                .join(PENDING_MEMBERSHIP_FILE)
        );
        assert!(pending_list(&dir).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_add_persists_dedupes_and_removes() {
        let dir = temp_data_dir("add");
        let first = request(Some(" 200 "), None);
        pending_add(&dir, &first).unwrap();
        pending_add(&dir, &first).unwrap();
        pending_add(&dir, &request(None, Some("100"))).unwrap();
        let entries = pending_list(&dir).unwrap();
        assert_eq!(
            entries,
            vec![request(Some("200"), None), request(None, Some("100"))]
        );

        let path = pending_path(&dir);
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            serde_json::json!([
                {"transactionId": "200"},
                {"originalTransactionId": "100"}
            ])
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(file_mode & 0o077, 0, "pending file is owner-only 0600");
            let secure_mode = std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(secure_mode & 0o777, 0o700, "new secure dir is 0700");
        }

        pending_remove(&dir, &request(Some("200"), None)).unwrap();
        assert_eq!(
            pending_list(&dir).unwrap(),
            vec![request(None, Some("100"))]
        );
        // Removing an absent entry is a no-op.
        pending_remove(&dir, &request(Some("200"), None)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_store_fails_closed_on_invalid_input_or_corrupt_file() {
        let dir = temp_data_dir("corrupt");
        for bad in [
            request(None, None),
            request(Some(""), None),
            request(Some("1"), Some("2")),
            request(Some(&"a".repeat(MAX_TRANSACTION_ID_CHARS + 1)), None),
        ] {
            assert_eq!(
                pending_add(&dir, &bad).unwrap_err().code,
                ErrorCode::InvalidInput
            );
            assert_eq!(
                pending_remove(&dir, &bad).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }
        let path = pending_path(&dir);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(pending_list(&dir).unwrap_err().code, ErrorCode::Internal);
        std::fs::write(&path, r#"[{"transactionId":""}]"#).unwrap();
        assert_eq!(pending_list(&dir).unwrap_err().code, ErrorCode::Internal);
        // A store failure must never be reported as a durable staging success.
        let tx = request(Some("200"), None);
        let transient: Result<(), CommandError> = Err(CommandError::new(ErrorCode::Network));
        assert!(record_submission_outcome(&dir, &tx, &transient).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn submission_outcomes_stage_retryable_failures_and_clear_successes() {
        let dir = temp_data_dir("outcomes");
        let tx = request(Some("200"), None);
        let ok: Result<(), CommandError> = Ok(());
        assert_eq!(record_submission_outcome(&dir, &tx, &ok).unwrap(), false);
        assert!(pending_list(&dir).unwrap().is_empty());

        for (code, retryable) in [
            (ErrorCode::Network, true),
            (ErrorCode::AppstoreUnavailable, true),
            (ErrorCode::RateLimited, true),
            (ErrorCode::Internal, true),
            (ErrorCode::VaultLocked, true),
            (ErrorCode::MembershipConflict, false),
            (ErrorCode::InvalidInput, false),
        ] {
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let outcome: Result<(), CommandError> = Err(CommandError::new(code));
            let staged = record_submission_outcome(&dir, &tx, &outcome).unwrap();
            assert_eq!(staged, retryable, "{code:?}");
            assert_eq!(
                pending_list(&dir).unwrap().len(),
                if retryable { 1 } else { 0 }
            );
        }

        // A later success clears the staged entry.
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let failed: Result<(), CommandError> = Err(CommandError::new(ErrorCode::Network));
        assert!(record_submission_outcome(&dir, &tx, &failed).unwrap());
        assert_eq!(pending_list(&dir).unwrap(), vec![tx.clone()]);
        assert!(!record_submission_outcome(&dir, &tx, &ok).unwrap());
        assert!(pending_list(&dir).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_pending_updates_serialize_without_losing_entries_or_temps() {
        let dir = temp_data_dir("concurrent");
        let mut adders = Vec::new();
        for worker in 0..4 {
            let dir = dir.clone();
            adders.push(std::thread::spawn(move || {
                for item in 0..4 {
                    let id = format!("tx-{worker}-{item}");
                    pending_add(&dir, &request(Some(&id), None)).unwrap();
                }
            }));
        }
        for adder in adders {
            adder.join().unwrap();
        }
        let entries = pending_list(&dir).unwrap();
        assert_eq!(entries.len(), 16, "no concurrent add may be lost");

        let mut removers = Vec::new();
        for worker in 0..4 {
            let dir = dir.clone();
            removers.push(std::thread::spawn(move || {
                for item in 0..2 {
                    let id = format!("tx-{worker}-{item}");
                    pending_remove(&dir, &request(Some(&id), None)).unwrap();
                }
            }));
        }
        for remover in removers {
            remover.join().unwrap();
        }
        let left = pending_list(&dir).unwrap();
        assert_eq!(left.len(), 8, "no concurrent remove may be lost");
        for worker in 0..4 {
            for item in 0..4 {
                let id = format!("tx-{worker}-{item}");
                let present = left.iter().any(|entry| {
                    entry.transaction_id.as_deref() == Some(id.as_str())
                });
                assert_eq!(present, item >= 2, "{id}");
            }
        }

        let secure = pending_path(&dir).parent().unwrap().to_path_buf();
        for entry in std::fs::read_dir(&secure).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !(name.starts_with(PENDING_TEMP_PREFIX) && name.ends_with(".tmp")),
                "no staging temp file may survive: {name}"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(pending_path(&dir))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_pending_store_removes_main_and_temp_files() {
        let dir = temp_data_dir("clear");
        pending_add(&dir, &request(Some("200"), None)).unwrap();
        let secure = pending_path(&dir).parent().unwrap().to_path_buf();
        let temp = secure.join(format!("{PENDING_TEMP_PREFIX}123-0.tmp"));
        std::fs::write(&temp, "{}").unwrap();
        clear_pending_store(&dir).unwrap();
        assert!(pending_list(&dir).unwrap().is_empty());
        assert!(!pending_path(&dir).exists());
        assert!(!temp.exists());
        // Missing store counts as success.
        let missing = temp_data_dir("clear-missing");
        clear_pending_store(&missing).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&missing);
    }

    #[test]
    fn finish_policy_waits_for_server_outcome_or_durable_staging() {
        let ok: Result<(), CommandError> = Ok(());
        assert!(should_finish_submission(&ok, false));
        for code in [ErrorCode::MembershipConflict, ErrorCode::InvalidInput] {
            let permanent: Result<(), CommandError> = Err(CommandError::new(code));
            assert!(should_finish_submission(&permanent, false), "{code:?}");
        }
        for code in [
            ErrorCode::Network,
            ErrorCode::AppstoreUnavailable,
            ErrorCode::RateLimited,
            ErrorCode::Internal,
            ErrorCode::VaultLocked,
        ] {
            let retryable: Result<(), CommandError> = Err(CommandError::new(code));
            assert!(!should_finish_submission(&retryable, false), "{code:?}");
            assert!(should_finish_submission(&retryable, true), "{code:?}");
        }
    }

    #[test]
    fn pending_retry_delays_follow_the_30_60_120_300_schedule() {
        assert_eq!(pending_retry_delay_ms(0), 30_000);
        assert_eq!(pending_retry_delay_ms(1), 60_000);
        assert_eq!(pending_retry_delay_ms(2), 120_000);
        assert_eq!(pending_retry_delay_ms(3), 300_000);
        assert_eq!(pending_retry_delay_ms(4), 300_000);
        assert_eq!(pending_retry_delay_ms(u32::MAX), 300_000);
    }
}
