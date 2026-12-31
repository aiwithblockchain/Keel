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
//! It also owns the `pending-membership.json` v1 store: a failed server
//! submission (network/503/timeout/429) is staged there with its local
//! `context`, account hash and retry floor, then replayed with
//! 5s/15s/30s/60s/120s/300s backoff (bounded below by `retryAfterMs`) on
//! startup, app foreground, network-gate open, restore completion, new
//! StoreKit updates and user queries. Every store operation (direct
//! submission, replay loop, account erase) is serialized by a process-wide
//! mutex; writes use a unique `create_new` temp file with mode 0600,
//! `sync_all`, and an atomic rename. StoreKit transactions stay unfinished
//! until their server outcome is recorded (success, permanent rejection, or a
//! durably staged retryable failure), then `keel_storekit_finish` finishes
//! them by transaction or original transaction id.
//!
//! Security notes: the app account token is wrapped in `Zeroizing<String>`,
//! validated as a UUID before it crosses FFI, never logged, and redacted from
//! `Debug` output (Swift's transient String copy is never logged or persisted).
//! Transactions that StoreKit cannot verify never become a `purchased` result.
//! Pending entries hold transaction ids and a SHA-256 account tag (never a
//! token or plaintext address) under `secure/` with owner-only permissions and
//! file protection. Logs carry counts and error classes only.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::io::Write;
use std::pin::Pin;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_session::messaging::clock::{Clock as _, SystemClock};
use keel_session::{AppStoreVerifyRequest, MembershipStatus};
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use zeroize::Zeroizing;

/// Final App Store Connect product ids (2026-12-18); aligned with
/// `packages/contracts/src/membership.ts`, `client/ios/src/membershipConfig.ts`
/// and `gen/apple/Keel.storekit`. Builds may override them through the
/// environment variables below.
const DEFAULT_QUARTERLY_PRODUCT_ID: &str = "keel.membership.quarterly";
const DEFAULT_ANNUAL_PRODUCT_ID: &str = "keel.membership.annual";

/// Staged App Store submissions awaiting server verification.
pub const PENDING_MEMBERSHIP_FILE: &str = "pending-membership.json";

/// Quarantine target for an unreadable `pending-membership.json` (rebuilt as
/// an empty v1 store after the bad file is renamed here).
pub(crate) const PENDING_QUARANTINE_FILE: &str = "pending-membership.corrupt.json";

/// Shell→WebView notification that pending StoreKit transactions may be
/// drainable now (vault unlock / network gate open / new verified update).
pub(crate) const PENDING_TRANSACTIONS_EVENT: &str = "keel:purchases-pending";

/// Retry delays (ms): 5 s → 15 s → 30 s → 60 s → 120 s → 300 s cap.
pub const PENDING_RETRY_DELAYS_MS: [u64; 6] = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

const PENDING_FILE_VERSION: u32 = 1;
/// Conflict hint lifetime (7 days); expired hints are pruned on load/read/write.
pub const CONFLICT_HINT_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const MAX_PRODUCT_ID_CHARS: usize = 100;
const MAX_PRODUCT_IDS: usize = 10;
const MAX_TRANSACTION_ID_CHARS: usize = 64;
#[cfg(any(target_os = "ios", test))]
const MAX_UNFINISHED_SNAPSHOT_IDS: usize = 64;
const MAX_PENDING_SUBMISSIONS: usize = 32;
const REPLAY_EVENT_MIN_INTERVAL_MS: u64 = 2_000;
const SUBMISSION_MIN_INTERVAL_MS: u64 = 6_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS: u64 = 60_000;
const COMPLETED_SUBMISSION_TTL: Duration = Duration::from_secs(600);
/// Short fallback lifetime when the unfinished snapshot cannot be captured.
pub(crate) const SUBMISSION_FALLBACK_TTL_MS: u64 = 120_000;

/// Serializes every read-modify-write of the pending-membership store across
/// the process (direct submissions, replay loops, account erase).
static PENDING_STORE_LOCK: Mutex<()> = Mutex::new(());
/// Distinguishes atomic temp files so concurrent writers can never truncate
/// or rename each other's staging file.
static PENDING_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
/// Incremented under `PENDING_STORE_LOCK` by every full wipe for a data
/// directory so an in-flight direct submission cannot recreate the store
/// after erase/duress/residual cleanup. Keyed by data dir so unrelated test
/// directories never interfere.
static PENDING_WIPE_EPOCHS: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
/// In-memory submission suppression markers keyed by account tag. Batch 2
/// (submit_owned) populates entries; the table is cleared on account switch,
/// logout and full wipe so a stale marker can never leak across identities.
/// Lock order: this table's lock is acquired before `PENDING_STORE_LOCK` and
/// never held across an `.await`.
static SUBMISSION_SUPPRESSION_MARKERS: OnceLock<
    Mutex<HashMap<String, Vec<SubmissionSuppressionMarker>>>,
> = OnceLock::new();
static SUBMISSION_MARKER_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static PURCHASES_APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static PURCHASES_STATE: OnceLock<crate::core::CoreState> = OnceLock::new();
static REPLAY_WAKE: OnceLock<tokio::sync::Notify> = OnceLock::new();
static SUBMISSION_FLIGHT: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static SUBMISSION_PACER: OnceLock<Mutex<HashMap<String, SubmissionPacerState>>> = OnceLock::new();
static SUBMISSION_LAST: OnceLock<Mutex<HashMap<String, LastSubmission>>> = OnceLock::new();
static PACER_ORIGIN: OnceLock<Instant> = OnceLock::new();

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

/// Best-effort renewal preference from verified StoreKit renewal info.
/// Every field is optional: missing or invalid data stays unknown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseRenewalInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_product_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_renew_preference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub will_auto_renew: Option<bool>,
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
        #[serde(rename = "productId", default, skip_serializing_if = "Option::is_none")]
        product_id: Option<String>,
        #[serde(
            rename = "isUpgraded",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        is_upgraded: Option<bool>,
        #[serde(
            rename = "expirationDate",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        expiration_date: Option<i64>,
        #[serde(
            rename = "renewalInfo",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        renewal_info: Option<PurchaseRenewalInfo>,
    },
    Cancelled,
    Pending,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Verified transactions returned by a restore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseRestoreResult {
    pub transaction_ids: Vec<String>,
    pub original_transaction_ids: Vec<String>,
    /// True when the user cancelled the App Store authentication/sync sheet.
    #[serde(default, skip_serializing_if = "is_false")]
    pub cancelled: bool,
}

/// What initiated a pending membership submission (local-only metadata).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PendingMembershipKind {
    Purchase,
    Restore,
    Switch,
}

/// Minimal persisted conflict hint kind; no transaction ids or addresses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictHintKind {
    Purchase,
    Restore,
    Switch,
    Unknown,
}

impl From<PendingMembershipKind> for ConflictHintKind {
    fn from(kind: PendingMembershipKind) -> Self {
        match kind {
            PendingMembershipKind::Purchase => Self::Purchase,
            PendingMembershipKind::Restore => Self::Restore,
            PendingMembershipKind::Switch => Self::Switch,
        }
    }
}

/// Whitelist parser for the private `purchases_record_conflict_hint` command.
pub(crate) fn parse_conflict_hint_kind(raw: &str) -> Option<ConflictHintKind> {
    match raw {
        "purchase" => Some(ConflictHintKind::Purchase),
        "restore" => Some(ConflictHintKind::Restore),
        "switch" => Some(ConflictHintKind::Switch),
        "unknown" => Some(ConflictHintKind::Unknown),
        _ => None,
    }
}

/// One account-bucketed conflict hint. Only the kind and epoch milliseconds
/// are persisted; `Debug` therefore carries no sensitive values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMembershipConflictHint {
    pub kind: ConflictHintKind,
    pub at: u64,
}

impl PendingMembershipConflictHint {
    pub fn is_fresh(&self, now_ms: u64) -> bool {
        now_ms.saturating_sub(self.at) < CONFLICT_HINT_TTL_MS
    }
}

/// Local-only StoreKit audit state for one subscription chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionAuditState {
    Active,
    Grace,
    BillingRetry,
    Expired,
    Revoked,
    Unknown,
}

/// One original-transaction chain reported by the local StoreKit audit.
/// `Debug` redacts the original transaction id.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAuditChain {
    pub original_transaction_id: String,
    pub product_id: String,
    pub state: SubscriptionAuditState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<u64>,
}

impl fmt::Debug for SubscriptionAuditChain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SubscriptionAuditChain")
            .field("original_transaction_id", &"<redacted>")
            .field("product_id", &self.product_id)
            .field("state", &self.state)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("revoked_at_ms", &self.revoked_at_ms)
            .finish()
    }
}

/// Read-only local StoreKit subscription audit result. `Debug` carries no
/// transaction ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAuditResult {
    pub chains: Vec<SubscriptionAuditChain>,
}

/// In-memory submission suppression marker for `submit_owned`. The marker is
/// registered coarsely with the original transaction id before any await, then
/// tightened to the unfinished snapshot transaction ids (or falls back to the
/// original id with a short TTL when the snapshot cannot be captured). After
/// finish it lingers as a tombstone until the first pending drain confirms the
/// snapshot ids are absent (or the next probe cleanup). Never persisted and
/// never logged with ids.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SubmissionSuppressionMarker {
    id: u64,
    original_transaction_id: String,
    snapshot_transaction_ids: Option<BTreeSet<String>>,
    snapshot_failed: bool,
    captured_at_ms: u64,
    fallback_expires_at_ms: Option<u64>,
    tombstone: bool,
    finish_bridge_failed: bool,
}

impl fmt::Debug for SubmissionSuppressionMarker {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SubmissionSuppressionMarker")
            .field("id", &self.id)
            .field("original_transaction_id", &"<redacted>")
            .field(
                "snapshot_transaction_ids",
                &self
                    .snapshot_transaction_ids
                    .as_ref()
                    .map(|ids| format!("<{} ids>", ids.len())),
            )
            .field("snapshot_failed", &self.snapshot_failed)
            .field("captured_at_ms", &self.captured_at_ms)
            .field("fallback_expires_at_ms", &self.fallback_expires_at_ms)
            .field("tombstone", &self.tombstone)
            .field("finish_bridge_failed", &self.finish_bridge_failed)
            .finish()
    }
}

impl SubmissionSuppressionMarker {
    fn new(id: u64, original_transaction_id: String, now_ms: u64) -> Self {
        Self {
            id,
            original_transaction_id,
            snapshot_transaction_ids: None,
            snapshot_failed: false,
            captured_at_ms: now_ms,
            fallback_expires_at_ms: None,
            tombstone: false,
            finish_bridge_failed: false,
        }
    }

    fn is_active(&self, now_ms: u64) -> bool {
        self.fallback_expires_at_ms
            .is_none_or(|expires_at| now_ms < expires_at)
    }

    fn matches_request(&self, request: &AppStoreVerifyRequest, now_ms: u64) -> bool {
        if !self.is_active(now_ms) {
            return false;
        }
        let Ok(normalized) = normalize_submission(request) else {
            return false;
        };
        let marker_original = self.original_transaction_id.as_str();
        match &self.snapshot_transaction_ids {
            // Once the snapshot is available, only its exact transaction ids
            // are suppressed; an original-id-only request must not match.
            Some(ids) => normalized
                .transaction_id
                .as_deref()
                .is_some_and(|transaction_id| ids.contains(transaction_id)),
            None => {
                normalized.original_transaction_id.as_deref() == Some(marker_original)
                    || normalized.transaction_id.as_deref() == Some(marker_original)
            }
        }
    }

    fn matches_pending(
        &self,
        pending: &PendingPurchaseTransaction,
        now_ms: u64,
    ) -> bool {
        if !self.is_active(now_ms) {
            return false;
        }
        match &self.snapshot_transaction_ids {
            Some(ids) => ids.contains(&pending.transaction_id),
            None => {
                pending.original_transaction_id == self.original_transaction_id
                    || pending.transaction_id == self.original_transaction_id
            }
        }
    }

    fn matches_chain_ids(&self, original_transaction_id: &str) -> bool {
        self.original_transaction_id == original_transaction_id
    }

    #[cfg(test)]
    fn fallback_ttl_expired_at(&self, now_ms: u64) -> bool {
        self.fallback_expires_at_ms
            .is_some_and(|expires_at| now_ms >= expires_at)
    }
}

fn suppression_markers(
) -> MutexGuard<'static, HashMap<String, Vec<SubmissionSuppressionMarker>>> {
    SUBMISSION_SUPPRESSION_MARKERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Drops every in-memory suppression marker for one account tag (account
/// switch/logout). Short-lived lock; never held while touching the store.
pub(crate) fn clear_suppression_markers_for_account(account_tag: &str) {
    let normalized = normalize_account_tag(account_tag);
    let mut markers = suppression_markers();
    if let Some(tag) = normalized {
        markers.remove(&tag);
    } else {
        markers.remove(account_tag);
    }
}

/// Drops all in-memory suppression markers (full wipe/erase/duress).
pub(crate) fn clear_all_suppression_markers() {
    suppression_markers().clear();
}

#[cfg(test)]
pub(crate) fn suppression_marker_count_for_tests() -> usize {
    suppression_markers().values().map(Vec::len).sum()
}

#[cfg(test)]
pub(crate) fn insert_suppression_marker_for_tests(account_tag: &str) {
    let key = normalize_account_tag(account_tag).unwrap_or_else(|| account_tag.to_owned());
    let now_ms = SystemClock::new().now_ms();
    suppression_markers()
        .entry(key.clone())
        .or_default()
        .push(SubmissionSuppressionMarker::new(0, key, now_ms));
}

/// Removes staged pending entries for one account. With `Some(snapshot ids)`
/// only entries whose transaction id is in the snapshot set are removed; with
/// `None` (coarse capture window / snapshot failure) matching falls back to
/// `original_transaction_id`. Caller may hold the marker lock (lock order
/// marker table -> pending store).
fn remove_pending_chain_entries_locked(
    data_dir: &Path,
    account_tag: &str,
    original_transaction_id: &str,
    snapshot_transaction_ids: Option<&BTreeSet<String>>,
    now_ms: u64,
) {
    let _guard = pending_lock();
    let mut store = match load_store_locked(data_dir, now_ms) {
        Ok(store) => store,
        Err(_) => {
            crate::core::log_warn("membership pending chain cleanup failed: store unreadable");
            return;
        }
    };
    let mut kept = Vec::with_capacity(store.entries.len());
    let mut removed = false;
    for entry in store.entries.drain(..) {
        let entry_matches = match snapshot_transaction_ids {
            // Snapshot available: only the exact snapshot transaction ids may
            // be removed; a newer same-chain transaction entry stays staged.
            Some(ids) => entry
                .transaction_id
                .as_deref()
                .is_some_and(|id| ids.contains(id)),
            // Coarse capture window / snapshot failure: fall back to original id.
            None => {
                entry.transaction_id.as_deref() == Some(original_transaction_id)
                    || entry.original_transaction_id.as_deref() == Some(original_transaction_id)
            }
        };
        let chain_matches =
            entry.account_tag.as_deref() == Some(account_tag) && entry_matches;
        if chain_matches {
            removed = true;
            if let Some(key) = entry_origin_key(&entry) {
                store.origins.remove(&key);
            }
        } else {
            kept.push(entry);
        }
    }
    store.entries = kept;
    if !removed {
        return;
    }
    if pending_write_locked(
        data_dir,
        &store.entries,
        &store.last_errors,
        &store.origins,
        &store.conflict_hints,
    )
    .is_ok()
    {
        emit_pending_event();
    } else {
        crate::core::log_warn("membership pending chain cleanup write failed");
    }
}

/// Registers a coarse suppression marker synchronously before the snapshot
/// await, cancels any in-flight replay, and removes same-chain staged pending
/// entries under the pending store lock. Returns the marker id.
pub(crate) fn register_submission_marker(
    data_dir: &Path,
    account_tag: &str,
    original_transaction_id: &str,
) -> Option<u64> {
    let tag = normalize_account_tag(account_tag)?;
    let original = original_transaction_id.trim();
    if original.is_empty() || original.chars().count() > MAX_TRANSACTION_ID_CHARS {
        return None;
    }
    let original = original.to_owned();
    cancel_replay("submit_owned");
    let now_ms = SystemClock::new().now_ms();
    let marker_id = SUBMISSION_MARKER_SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let marker = SubmissionSuppressionMarker::new(marker_id, original.clone(), now_ms);
    {
        let mut markers = suppression_markers();
        let bucket = markers.entry(tag.clone()).or_default();
        bucket.retain(|item| {
            item.is_active(now_ms) && !item.matches_chain_ids(&original)
        });
        bucket.push(marker);
        remove_pending_chain_entries_locked(data_dir, &tag, &original, None, now_ms);
    }
    Some(marker_id)
}

/// Tightens the marker to the snapshot transaction ids, or records snapshot
/// failure with the short fallback TTL. A marker cleared by logout/switch/wipe
/// in the meantime is not re-created.
pub(crate) fn update_submission_marker_snapshot(
    data_dir: &Path,
    account_tag: &str,
    marker_id: u64,
    snapshot: Result<Vec<String>, ()>,
) {
    let Some(tag) = normalize_account_tag(account_tag) else {
        return;
    };
    let now_ms = SystemClock::new().now_ms();
    let mut markers = suppression_markers();
    let Some(marker) = markers
        .get_mut(&tag)
        .and_then(|bucket| bucket.iter_mut().find(|item| item.id == marker_id))
    else {
        return;
    };
    let original = marker.original_transaction_id.clone();
    match snapshot {
        Ok(ids) => {
            let ids: BTreeSet<String> = ids.into_iter().collect();
            marker.snapshot_transaction_ids = Some(ids.clone());
            marker.snapshot_failed = false;
            marker.fallback_expires_at_ms = None;
            // Tighten staged-entry cleanup to the snapshot transaction ids too
            // (covers transaction_id-only entries with no original id). Marker
            // lock is still held: lock order markers -> pending store.
            remove_pending_chain_entries_locked(
                data_dir,
                &tag,
                &original,
                Some(&ids),
                now_ms,
            );
        }
        Err(()) => {
            marker.snapshot_failed = true;
            marker.fallback_expires_at_ms =
                Some(now_ms.saturating_add(SUBMISSION_FALLBACK_TTL_MS));
        }
    }
}

/// Marks a finished marker as a tombstone. Returns false if the marker was
/// already cleared by logout/switch/wipe.
pub(crate) fn mark_submission_marker_tombstone(account_tag: &str, marker_id: u64) -> bool {
    let Some(tag) = normalize_account_tag(account_tag) else {
        return false;
    };
    let mut markers = suppression_markers();
    if let Some(marker) = markers
        .get_mut(&tag)
        .and_then(|bucket| bucket.iter_mut().find(|item| item.id == marker_id))
    {
        marker.tombstone = true;
        true
    } else {
        false
    }
}

/// Records that a terminal-outcome finish bridge call failed; the marker is
/// retained by snapshot ids and retried/cleared at the next probe review.
fn mark_submission_marker_finish_failed(account_tag: &str, marker_id: u64) {
    let Some(tag) = normalize_account_tag(account_tag) else {
        return;
    };
    let mut markers = suppression_markers();
    if let Some(marker) = markers
        .get_mut(&tag)
        .and_then(|bucket| bucket.iter_mut().find(|item| item.id == marker_id))
    {
        marker.finish_bridge_failed = true;
    }
}

/// True when an active marker for `account_tag` suppresses this submission.
/// Used by the Tauri wrapper before any side effect and by the shared
/// paced/replay submission paths.
pub(crate) fn submission_suppressed_for(
    account_tag: Option<&str>,
    request: &AppStoreVerifyRequest,
) -> bool {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return false;
    };
    let now_ms = SystemClock::new().now_ms();
    let mut markers = suppression_markers();
    let Some(bucket) = markers.get_mut(&tag) else {
        return false;
    };
    bucket.retain(|item| item.is_active(now_ms));
    let suppressed = bucket
        .iter()
        .any(|item| item.matches_request(request, now_ms));
    if bucket.is_empty() {
        markers.remove(&tag);
    }
    suppressed
}

/// Shared replay-loop pre-check: suppressed items are skipped before any
/// pacer/HTTP/pending-store side effect.
fn replay_submission_suppressed(
    account_tag: Option<&str>,
    request: &AppStoreVerifyRequest,
) -> bool {
    submission_suppressed_for(account_tag, request)
}

/// Filters drained pending transactions through the in-memory suppression
/// markers. Active markers hide matching entries; tombstones hide their ids
/// one last time and are removed once a drain result confirms they are absent.
pub(crate) fn filter_pending_transactions(
    raw: Vec<PendingPurchaseTransaction>,
) -> Vec<PendingPurchaseTransaction> {
    let now_ms = SystemClock::new().now_ms();
    let mut markers = suppression_markers();
    let mut tombstone_hits: HashSet<(String, u64)> = HashSet::new();
    let mut filtered = Vec::with_capacity(raw.len());
    for item in raw {
        let mut suppressed = false;
        for (tag, bucket) in markers.iter() {
            for marker in bucket {
                if marker.matches_pending(&item, now_ms) {
                    suppressed = true;
                    if marker.tombstone {
                        tombstone_hits.insert((tag.clone(), marker.id));
                    }
                    break;
                }
            }
            if suppressed {
                break;
            }
        }
        if !suppressed {
            filtered.push(item);
        }
    }
    for (tag, bucket) in markers.iter_mut() {
        bucket.retain(|marker| {
            if !marker.is_active(now_ms) {
                return false;
            }
            if marker.tombstone {
                return tombstone_hits.contains(&(tag.clone(), marker.id));
            }
            true
        });
    }
    markers.retain(|_, bucket| !bucket.is_empty());
    filtered
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProbeMarkerCleanupAction {
    marker_id: u64,
    identifiers: String,
    kind: FinishTargetKind,
    discard_queued: bool,
}

fn plan_probe_marker_cleanup(account_tag: &str) -> Vec<ProbeMarkerCleanupAction> {
    let Some(tag) = normalize_account_tag(account_tag) else {
        return Vec::new();
    };
    let now_ms = SystemClock::new().now_ms();
    let mut markers = suppression_markers();
    let Some(bucket) = markers.get_mut(&tag) else {
        return Vec::new();
    };
    bucket.retain(|marker| marker.is_active(now_ms));
    let mut actions = Vec::new();
    for marker in bucket.iter() {
        if marker.tombstone {
            match &marker.snapshot_transaction_ids {
                Some(ids) if !ids.is_empty() => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: ids.iter().cloned().collect::<Vec<_>>().join(","),
                    kind: FinishTargetKind::Transaction,
                    discard_queued: true,
                }),
                Some(_) => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: String::new(),
                    kind: FinishTargetKind::Transaction,
                    discard_queued: false,
                }),
                None => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: marker.original_transaction_id.clone(),
                    kind: FinishTargetKind::OriginalTransaction,
                    discard_queued: true,
                }),
            }
        } else if marker.snapshot_failed {
            // Fallback markers must clear the Swift queued store by original id
            // before they are dropped at the next probe review.
            actions.push(ProbeMarkerCleanupAction {
                marker_id: marker.id,
                identifiers: marker.original_transaction_id.clone(),
                kind: FinishTargetKind::OriginalTransaction,
                discard_queued: true,
            });
        } else if marker.finish_bridge_failed {
            match &marker.snapshot_transaction_ids {
                Some(ids) if !ids.is_empty() => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: ids.iter().cloned().collect::<Vec<_>>().join(","),
                    kind: FinishTargetKind::Transaction,
                    discard_queued: true,
                }),
                Some(_) => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: String::new(),
                    kind: FinishTargetKind::Transaction,
                    discard_queued: false,
                }),
                None => actions.push(ProbeMarkerCleanupAction {
                    marker_id: marker.id,
                    identifiers: String::new(),
                    kind: FinishTargetKind::Transaction,
                    discard_queued: false,
                }),
            }
        }
    }
    if bucket.is_empty() {
        markers.remove(&tag);
    }
    actions
}

fn remove_suppression_marker(account_tag: &str, marker_id: u64) {
    let Some(tag) = normalize_account_tag(account_tag) else {
        return;
    };
    let mut markers = suppression_markers();
    if let Some(bucket) = markers.get_mut(&tag) {
        bucket.retain(|marker| marker.id != marker_id);
        if bucket.is_empty() {
            markers.remove(&tag);
        }
    }
}

/// Probe-time cleanup: tombstones re-clear the Swift queued store (or confirm
/// nothing is left to discard) and are removed on success; snapshot-failed
/// fallback markers clear the Swift queued store by original id and are removed
/// only after that discard succeeds. No transaction ids are logged.
pub(crate) async fn cleanup_submission_markers_on_probe(account_tag: Option<&str>) {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return;
    };
    for action in plan_probe_marker_cleanup(&tag) {
        if action.discard_queued {
            if imp::discard_queued(&action.identifiers, action.kind)
                .await
                .is_err()
            {
                crate::core::log_warn(
                    "membership submission marker probe cleanup discard failed",
                );
                continue;
            }
        }
        remove_suppression_marker(&tag, action.marker_id);
    }
}

/// Entitlement the user had before this pending submission (local-only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FromEntitlement {
    Free,
    Plus,
}

/// Who initiated a pending membership submission (local-only; never forwarded
/// to the server). Absent/legacy contexts behave as `Manual`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PendingSubmissionOrigin {
    Auto,
    #[default]
    Manual,
}

/// Local-only metadata passed with `membership_submit_appstore`; never
/// forwarded to the server body. `origin` is persisted only in the store's
/// top-level `origins` map, not inside each entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMembershipContext {
    pub kind: PendingMembershipKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_entitlement: Option<FromEntitlement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<PendingSubmissionOrigin>,
}

/// Stable key for one owned pending submission in the top-level `origins`
/// map. The account tag has a fixed 64-char shape, so the delimited key cannot
/// collide even when an id contains `:`.
fn submission_origin_key(account_tag: &str, request: &AppStoreVerifyRequest) -> Option<String> {
    let (kind, id) = match (
        request.transaction_id.as_deref(),
        request.original_transaction_id.as_deref(),
    ) {
        (Some(id), None) => ("tx", id),
        (None, Some(id)) => ("orig", id),
        _ => return None,
    };
    Some(format!("{account_tag}:{kind}:{id}"))
}

/// Non-sensitive permanent failure code retained per account after its
/// pending entry is cleared. Only these two enum values are ever persisted or
/// returned; no transaction ids, addresses, tokens or server messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PendingMembershipLastError {
    #[serde(rename = "INVALID_INPUT")]
    InvalidInput,
    #[serde(rename = "MEMBERSHIP_CONFLICT")]
    MembershipConflict,
}

/// Read-only summary for first-screen hydration; carries no transaction ids,
/// address or token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMembershipSummary {
    pub pending: bool,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<PendingMembershipKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_entitlement: Option<FromEntitlement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<PendingMembershipLastError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_hint: Option<PendingMembershipConflictHint>,
}

impl PendingMembershipSummary {
    fn empty() -> Self {
        Self {
            pending: false,
            count: 0,
            kind: None,
            product_id: None,
            from_entitlement: None,
            started_at: None,
            retry_after_ms: None,
            last_error: None,
            conflict_hint: None,
        }
    }
}

/// One durable pending submission. `Debug` redacts transaction ids and the
/// account tag so an accidental log never exposes them.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingMembershipEntry {
    pub kind: PendingMembershipKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_transaction_id: Option<String>,
    /// SHA-256 hex of the canonical account address. `None` marks a migrated
    /// v0 entry with no owner: it is inert (never replayed or summarized).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_tag: Option<String>,
    #[serde(default)]
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_entitlement: Option<FromEntitlement>,
    #[serde(default)]
    pub last_attempt_at: u64,
    #[serde(default)]
    pub retry_after_ms: u64,
}

impl fmt::Debug for PendingMembershipEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingMembershipEntry")
            .field("kind", &self.kind)
            .field(
                "transaction_id",
                &self.transaction_id.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "original_transaction_id",
                &self.original_transaction_id.as_ref().map(|_| "<redacted>"),
            )
            .field("account_tag", &self.account_tag.as_ref().map(|_| "<redacted>"))
            .field("started_at", &self.started_at)
            .field("product_id", &self.product_id)
            .field("from_entitlement", &self.from_entitlement)
            .field("last_attempt_at", &self.last_attempt_at)
            .field("retry_after_ms", &self.retry_after_ms)
            .finish()
    }
}

impl PendingMembershipEntry {
    fn request(&self) -> AppStoreVerifyRequest {
        AppStoreVerifyRequest {
            transaction_id: self.transaction_id.clone(),
            original_transaction_id: self.original_transaction_id.clone(),
        }
    }

    fn matches_account(&self, tag: &str) -> bool {
        self.account_tag.as_deref() == Some(tag)
    }
}

fn entry_origin_key(entry: &PendingMembershipEntry) -> Option<String> {
    let account_tag = entry.account_tag.as_deref()?;
    let normalized = normalize_submission(&entry.request()).ok()?;
    submission_origin_key(account_tag, &normalized)
}

/// Minimal context restored for replay from the snapshot taken with the
/// pending list. `auto` keeps its origin; manual/missing stays `None`
/// (legacy manual semantics).
fn replay_context_for_origin(
    entry: &PendingMembershipEntry,
    origin: Option<PendingSubmissionOrigin>,
) -> Option<PendingMembershipContext> {
    if origin != Some(PendingSubmissionOrigin::Auto) {
        return None;
    }
    Some(PendingMembershipContext {
        kind: entry.kind,
        product_id: entry.product_id.clone(),
        from_entitlement: entry.from_entitlement,
        origin: Some(PendingSubmissionOrigin::Auto),
    })
}

/// A pending entry paired with its persisted origin, snapshotted under the
/// same store lock as the entry list so replay never depends on state read
/// after an await.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingReplayItem {
    entry: PendingMembershipEntry,
    origin: Option<PendingSubmissionOrigin>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingStoreFile {
    version: u32,
    entries: Vec<PendingMembershipEntry>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    last_errors: HashMap<String, PendingMembershipLastError>,
    /// Optional top-level origin map keyed by [`submission_origin_key`].
    /// Version stays 1; old parsers ignore unknown top-level keys and old
    /// stores without this map default to manual.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    origins: HashMap<String, PendingSubmissionOrigin>,
    /// Top-level account-tag bucket of recent conflict hints; absent in old
    /// files and omitted when empty. Persisted keys contain only account tags.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    conflict_hints: HashMap<String, PendingMembershipConflictHint>,
}

/// Captured-at-start metadata for recording one submission outcome.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingAttempt<'a> {
    pub account_tag: Option<&'a str>,
    pub context: Option<&'a PendingMembershipContext>,
    pub now_ms: u64,
    pub wipe_epoch: u64,
}

impl Default for PendingAttempt<'_> {
    fn default() -> Self {
        Self {
            account_tag: None,
            context: None,
            now_ms: 0,
            wipe_epoch: 0,
        }
    }
}

/// What a recorded server outcome did to the pending store. `Unchanged` means
/// the store is consistent with the outcome (nothing to remove or already
/// absent); `Staged` means a retryable failure is durably persisted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PendingStoreUpdate {
    Staged,
    Cleared,
    Unchanged,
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

/// Validates the local audit product id list without silently deduplicating
/// (mirrors the Swift bridge's strict `invalid_product` rules): non-empty,
/// configured plan ids only, trimmed, no duplicates.
pub(crate) fn validate_audit_product_ids(
    product_ids: Vec<String>,
) -> Result<Vec<String>, CommandError> {
    if product_ids.is_empty() || product_ids.len() > MAX_PRODUCT_IDS {
        return Err(invalid_input());
    }
    let allowed = resolve_product_ids(None)?;
    let mut seen = HashSet::new();
    let mut validated = Vec::with_capacity(product_ids.len());
    for raw in product_ids {
        let id = raw.trim().to_owned();
        if id.is_empty()
            || id.chars().count() > MAX_PRODUCT_ID_CHARS
            || !allowed.iter().any(|allowed_id| allowed_id == &id)
            || !seen.insert(id.clone())
        {
            return Err(invalid_input());
        }
        validated.push(id);
    }
    Ok(validated)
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

fn pending_quarantine_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(crate::storage::SECURE_DIR)
        .join(PENDING_QUARANTINE_FILE)
}

fn pending_lock() -> MutexGuard<'static, ()> {
    PENDING_STORE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Canonical account tag: 64 lowercase hex characters. Task U's helper
/// produces this shape; the shell only normalizes/validates it.
fn normalize_account_tag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

fn validate_product_id_allowed(raw: &str) -> Result<String, CommandError> {
    let product_id = validate_product_id(raw)?;
    let allowed = resolve_product_ids(None)?;
    if allowed.iter().any(|id| id == &product_id) {
        Ok(product_id)
    } else {
        Err(invalid_input())
    }
}

/// Validates the local-only context supplied with a submit. The context never
/// crosses into the server request body.
pub(crate) fn validate_pending_context(
    context: Option<PendingMembershipContext>,
) -> Result<Option<PendingMembershipContext>, CommandError> {
    let Some(mut context) = context else {
        return Ok(None);
    };
    if let Some(product_id) = context.product_id.as_deref() {
        context.product_id = Some(validate_product_id_allowed(product_id)?);
    }
    Ok(Some(context))
}

fn infer_pending_kind(request: &AppStoreVerifyRequest) -> PendingMembershipKind {
    if request.original_transaction_id.is_some() {
        PendingMembershipKind::Restore
    } else {
        PendingMembershipKind::Purchase
    }
}

fn same_entry(left: &PendingMembershipEntry, right: &PendingMembershipEntry) -> bool {
    left.transaction_id == right.transaction_id
        && left.original_transaction_id == right.original_transaction_id
        && left.account_tag == right.account_tag
}

fn entry_matches_request(entry: &PendingMembershipEntry, request: &AppStoreVerifyRequest) -> bool {
    same_submission(&entry.request(), request)
}

fn merge_entry(existing: &mut PendingMembershipEntry, incoming: PendingMembershipEntry) {
    if existing.started_at == 0
        || (incoming.started_at != 0 && incoming.started_at < existing.started_at)
    {
        existing.started_at = incoming.started_at;
    }
    if incoming.last_attempt_at > existing.last_attempt_at {
        existing.last_attempt_at = incoming.last_attempt_at;
        existing.retry_after_ms = incoming.retry_after_ms;
    } else if incoming.last_attempt_at == existing.last_attempt_at {
        existing.retry_after_ms = existing.retry_after_ms.max(incoming.retry_after_ms);
    }
    if existing.product_id.is_none() {
        existing.product_id = incoming.product_id;
    }
    if existing.from_entitlement.is_none() {
        existing.from_entitlement = incoming.from_entitlement;
    }
    if existing.account_tag.is_none() {
        existing.account_tag = incoming.account_tag;
    }
}

/// Inserts an entry, merging a same-owner duplicate. Returns false when the
/// entry's class (owned active entries vs inert migrated v0 entries) is
/// already at its 32-entry cap, so full inert legacy data can never block new
/// active submissions from staging.
fn insert_entry(entries: &mut Vec<PendingMembershipEntry>, entry: PendingMembershipEntry) -> bool {
    if let Some(existing) = entries.iter_mut().find(|item| same_entry(item, &entry)) {
        merge_entry(existing, entry);
        return true;
    }
    let owned = entry.account_tag.is_some();
    let count = entries
        .iter()
        .filter(|item| item.account_tag.is_some() == owned)
        .count();
    if count >= MAX_PENDING_SUBMISSIONS {
        return false;
    }
    entries.push(entry);
    true
}

fn normalize_entry(mut entry: PendingMembershipEntry) -> Option<PendingMembershipEntry> {
    let normalized = normalize_submission(&entry.request()).ok()?;
    entry.transaction_id = normalized.transaction_id;
    entry.original_transaction_id = normalized.original_transaction_id;
    if let Some(tag) = entry.account_tag.take() {
        entry.account_tag = Some(normalize_account_tag(&tag)?);
    }
    if let Some(product_id) = entry.product_id.take() {
        entry.product_id = Some(validate_product_id_allowed(&product_id).ok()?);
    }
    Some(entry)
}

/// Parses one v0 array item. Unknown keys (including the two DAF legacy keys)
/// or malformed ids drop the item; valid ids become inert, ownerless entries.
fn parse_v0_item(item: &serde_json::Value, now_ms: u64) -> Option<PendingMembershipEntry> {
    let object = item.as_object()?;
    if object
        .keys()
        .any(|key| key != "transactionId" && key != "originalTransactionId")
    {
        return None;
    }
    let transaction_id = match object.get("transactionId") {
        None => None,
        Some(serde_json::Value::String(value)) => Some(value.clone()),
        Some(_) => return None,
    };
    let original_transaction_id = match object.get("originalTransactionId") {
        None => None,
        Some(serde_json::Value::String(value)) => Some(value.clone()),
        Some(_) => return None,
    };
    let request = normalize_submission(&AppStoreVerifyRequest {
        transaction_id,
        original_transaction_id,
    })
    .ok()?;
    let kind = infer_pending_kind(&request);
    Some(PendingMembershipEntry {
        kind,
        transaction_id: request.transaction_id,
        original_transaction_id: request.original_transaction_id,
        account_tag: None,
        started_at: now_ms,
        product_id: None,
        from_entitlement: None,
        last_attempt_at: 0,
        retry_after_ms: 0,
    })
}

enum PendingParse {
    V1 {
        entries: Vec<PendingMembershipEntry>,
        last_errors: HashMap<String, PendingMembershipLastError>,
        origins: HashMap<String, PendingSubmissionOrigin>,
        conflict_hints: HashMap<String, PendingMembershipConflictHint>,
        dropped: usize,
        conflict_hints_dropped: usize,
    },
    V0 {
        entries: Vec<PendingMembershipEntry>,
        dropped: usize,
    },
    Corrupt,
}

fn parse_pending_text(text: &str, now_ms: u64) -> Result<PendingParse, CommandError> {
    use serde_json::Value;

    let value: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(_) => return Ok(PendingParse::Corrupt),
    };
    match value {
        Value::Array(items) => {
            let mut entries = Vec::new();
            let mut dropped = 0usize;
            for item in &items {
                let Some(entry) = parse_v0_item(item, now_ms) else {
                    dropped += 1;
                    continue;
                };
                if !insert_entry(&mut entries, entry) {
                    dropped += 1;
                }
            }
            Ok(PendingParse::V0 { entries, dropped })
        }
        Value::Object(object) => {
            let version = match object.get("version") {
                Some(Value::Number(number)) => match number.as_u64() {
                    Some(version) => version,
                    None => return Ok(PendingParse::Corrupt),
                },
                _ => return Ok(PendingParse::Corrupt),
            };
            if version != u64::from(PENDING_FILE_VERSION) {
                // A future/unknown schema must not be destroyed; fail closed.
                return Err(internal());
            }
            let Some(items) = object.get("entries").and_then(Value::as_array) else {
                return Ok(PendingParse::Corrupt);
            };
            let mut entries = Vec::new();
            let mut last_errors = HashMap::new();
            let mut origins = HashMap::new();
            let mut conflict_hints = HashMap::new();
            let mut dropped = 0usize;
            let mut conflict_hints_dropped = 0usize;
            for item in items {
                let Ok(entry) = serde_json::from_value::<PendingMembershipEntry>(item.clone())
                else {
                    dropped += 1;
                    continue;
                };
                let Some(entry) = normalize_entry(entry) else {
                    dropped += 1;
                    continue;
                };
                if !insert_entry(&mut entries, entry) {
                    dropped += 1;
                }
            }
            match object.get("lastErrors") {
                None => {}
                Some(Value::Object(map)) => {
                    for (raw_tag, raw_code) in map {
                        let Some(tag) = normalize_account_tag(raw_tag) else {
                            dropped += 1;
                            continue;
                        };
                        let Ok(code) =
                            serde_json::from_value::<PendingMembershipLastError>(raw_code.clone())
                        else {
                            dropped += 1;
                            continue;
                        };
                        last_errors.insert(tag, code);
                    }
                }
                Some(_) => dropped += 1,
            }
            match object.get("origins") {
                None => {}
                Some(Value::Object(map)) => {
                    for (key, raw_origin) in map {
                        if key.is_empty() {
                            dropped += 1;
                            continue;
                        }
                        let Ok(origin) =
                            serde_json::from_value::<PendingSubmissionOrigin>(raw_origin.clone())
                        else {
                            dropped += 1;
                            continue;
                        };
                        origins.insert(key.clone(), origin);
                    }
                }
                Some(_) => dropped += 1,
            }
            match object.get("conflictHints") {
                None => {}
                Some(Value::Object(map)) => {
                    for (raw_tag, raw_hint) in map {
                        let Some(tag) = normalize_account_tag(raw_tag) else {
                            conflict_hints_dropped += 1;
                            continue;
                        };
                        let Ok(hint) =
                            serde_json::from_value::<PendingMembershipConflictHint>(raw_hint.clone())
                        else {
                            conflict_hints_dropped += 1;
                            continue;
                        };
                        if !hint.is_fresh(now_ms) {
                            conflict_hints_dropped += 1;
                            continue;
                        }
                        conflict_hints.insert(tag, hint);
                    }
                }
                Some(_) => conflict_hints_dropped += 1,
            }
            dropped = dropped.saturating_add(conflict_hints_dropped);
            Ok(PendingParse::V1 {
                entries,
                last_errors,
                origins,
                conflict_hints,
                dropped,
                conflict_hints_dropped,
            })
        }
        _ => Ok(PendingParse::Corrupt),
    }
}

fn quarantine_corrupt_locked(data_dir: &Path) -> Result<(), CommandError> {
    let path = pending_path(data_dir);
    let quarantine = pending_quarantine_path(data_dir);
    let parent = path.parent().ok_or_else(internal)?;
    ensure_pending_parent(parent)?;
    match std::fs::remove_file(&quarantine) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(internal()),
    }
    std::fs::rename(&path, &quarantine).map_err(|_| internal())?;
    pending_write_locked(
        data_dir,
        &[],
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
    )?;
    Ok(())
}

/// Loads the pending store under the process mutex. A v0 array is migrated
/// to v1 (valid ids stay inert and ownerless); a corrupt file is renamed to
/// the quarantine path and rebuilt as an empty v1 store. Invalid v1 items,
/// lastErrors or origins entries are dropped and orphan origins are removed,
/// with a count-only log and rewrite.
fn load_store_locked(data_dir: &Path, now_ms: u64) -> Result<PendingStoreFile, CommandError> {
    let empty = || PendingStoreFile {
        version: PENDING_FILE_VERSION,
        entries: Vec::new(),
        last_errors: HashMap::new(),
        origins: HashMap::new(),
        conflict_hints: HashMap::new(),
    };
    let path = pending_path(data_dir);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(empty()),
        Err(_) => return Err(internal()),
    };
    match parse_pending_text(&text, now_ms)? {
        PendingParse::V1 {
            entries,
            last_errors,
            mut origins,
            conflict_hints,
            dropped,
            conflict_hints_dropped: _,
        } => {
            let valid_origins: HashSet<String> =
                entries.iter().filter_map(entry_origin_key).collect();
            let before_origins = origins.len();
            origins.retain(|key, _| valid_origins.contains(key));
            let orphan_origins = before_origins.saturating_sub(origins.len());
            let total_dropped = dropped.saturating_add(orphan_origins);
            if total_dropped > 0 {
                pending_write_locked(
                    data_dir,
                    &entries,
                    &last_errors,
                    &origins,
                    &conflict_hints,
                )?;
                crate::core::log_warn(&format!(
                    "membership pending store dropped {total_dropped} invalid entries"
                ));
            }
            Ok(PendingStoreFile {
                version: PENDING_FILE_VERSION,
                entries,
                last_errors,
                origins,
                conflict_hints,
            })
        }
        PendingParse::V0 { entries, dropped } => {
            pending_write_locked(
                data_dir,
                &entries,
                &HashMap::new(),
                &HashMap::new(),
                &HashMap::new(),
            )?;
            if dropped > 0 {
                crate::core::log_warn(&format!(
                    "membership pending store v0 migration dropped {dropped} invalid entries"
                ));
            }
            Ok(PendingStoreFile {
                version: PENDING_FILE_VERSION,
                entries,
                last_errors: HashMap::new(),
                origins: HashMap::new(),
                conflict_hints: HashMap::new(),
            })
        }
        PendingParse::Corrupt => {
            quarantine_corrupt_locked(data_dir)?;
            crate::core::log_warn("membership pending store corrupt; quarantined and rebuilt empty");
            Ok(empty())
        }
    }
}

fn load_entries_locked(
    data_dir: &Path,
    now_ms: u64,
) -> Result<Vec<PendingMembershipEntry>, CommandError> {
    Ok(load_store_locked(data_dir, now_ms)?.entries)
}

#[cfg(test)]
fn pending_list_at(data_dir: &Path, now_ms: u64) -> Result<Vec<PendingMembershipEntry>, CommandError> {
    let _guard = pending_lock();
    load_entries_locked(data_dir, now_ms)
}

#[cfg(test)]
pub(crate) fn pending_list(data_dir: &Path) -> Result<Vec<PendingMembershipEntry>, CommandError> {
    let now = SystemClock::new().now_ms();
    pending_list_at(data_dir, now)
}

fn pending_list_for_account(
    data_dir: &Path,
    account_tag: &str,
    now_ms: u64,
) -> Result<Vec<PendingReplayItem>, CommandError> {
    let _guard = pending_lock();
    let PendingStoreFile {
        entries, origins, ..
    } = load_store_locked(data_dir, now_ms)?;
    Ok(entries
        .into_iter()
        .filter(|entry| entry.matches_account(account_tag))
        .map(|entry| {
            let origin = entry_origin_key(&entry)
                .and_then(|key| origins.get(&key).copied());
            PendingReplayItem { entry, origin }
        })
        .collect())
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
    entries: &[PendingMembershipEntry],
    last_errors: &HashMap<String, PendingMembershipLastError>,
    origins: &HashMap<String, PendingSubmissionOrigin>,
    conflict_hints: &HashMap<String, PendingMembershipConflictHint>,
) -> Result<(), CommandError> {
    let path = pending_path(data_dir);
    let parent = path.parent().ok_or_else(internal)?;
    ensure_pending_parent(parent)?;
    let now_ms = SystemClock::new().now_ms();
    let conflict_hints: HashMap<_, _> = conflict_hints
        .iter()
        .filter(|(_, hint)| hint.is_fresh(now_ms))
        .map(|(tag, hint)| (tag.clone(), *hint))
        .collect();
    let file = PendingStoreFile {
        version: PENDING_FILE_VERSION,
        entries: entries.to_vec(),
        last_errors: last_errors.clone(),
        origins: origins.clone(),
        conflict_hints,
    };
    let text = serde_json::to_vec(&file).map_err(|_| internal())?;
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

fn pending_kind_priority(kind: PendingMembershipKind) -> u8 {
    match kind {
        PendingMembershipKind::Switch => 0,
        PendingMembershipKind::Restore => 1,
        PendingMembershipKind::Purchase => 2,
    }
}

/// Deterministic tie-break key used only internally for summary selection;
/// never serialized or returned.
fn pending_entry_tiebreak(entry: &PendingMembershipEntry) -> (&str, &str) {
    (
        entry.transaction_id.as_deref().unwrap_or(""),
        entry.original_transaction_id.as_deref().unwrap_or(""),
    )
}

/// Read-only summary for the currently logged-in account. A store read/parse
/// failure is returned (fail closed) rather than reported as `pending:false`;
/// when no account is available the file is left untouched and the summary is
/// empty. The displayed fields come from the earliest `startedAt` matching
/// entry (ties: switch > restore > purchase, then a deterministic key);
/// `retryAfterMs` is the minimum remaining floor across all matching entries.
/// No transaction ids, address or token ever leave this function.
pub(crate) fn pending_membership_summary(
    data_dir: &Path,
    account_tag: Option<&str>,
) -> Result<PendingMembershipSummary, CommandError> {
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    let store = load_store_locked(data_dir, now_ms)?;
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(PendingMembershipSummary::empty());
    };
    let last_error = store.last_errors.get(&tag).copied();
    let conflict_hint = store
        .conflict_hints
        .get(&tag)
        .copied()
        .filter(|hint| hint.is_fresh(now_ms));
    let mut matching: Vec<&PendingMembershipEntry> = store
        .entries
        .iter()
        .filter(|entry| entry.matches_account(&tag))
        .collect();
    if matching.is_empty() {
        return Ok(PendingMembershipSummary {
            last_error,
            conflict_hint,
            ..PendingMembershipSummary::empty()
        });
    }
    matching.sort_by(|left, right| {
        left.started_at
            .cmp(&right.started_at)
            .then_with(|| {
                pending_kind_priority(left.kind).cmp(&pending_kind_priority(right.kind))
            })
            .then_with(|| pending_entry_tiebreak(left).cmp(&pending_entry_tiebreak(right)))
    });
    let first = matching[0];
    let retry_after_ms = matching
        .iter()
        .map(|entry| pending_remaining_retry_ms(entry, now_ms))
        .min()
        .unwrap_or(0);
    Ok(PendingMembershipSummary {
        pending: true,
        count: matching.len(),
        kind: Some(first.kind),
        product_id: first.product_id.clone(),
        from_entitlement: first.from_entitlement,
        started_at: Some(first.started_at),
        retry_after_ms: Some(retry_after_ms),
        last_error,
        conflict_hint,
    })
}

/// Clears the retained permanent failure code for one account (new purchase
/// or restore initiation). Other accounts' codes stay untouched; a missing
/// code is a no-op.
pub(crate) fn clear_last_error(
    data_dir: &Path,
    account_tag: Option<&str>,
) -> Result<(), CommandError> {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(());
    };
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    let mut store = load_store_locked(data_dir, now_ms)?;
    if store.last_errors.remove(&tag).is_some() {
        pending_write_locked(
            data_dir,
            &store.entries,
            &store.last_errors,
            &store.origins,
            &store.conflict_hints,
        )?;
        emit_pending_event();
    }
    Ok(())
}

/// Clears both the retained permanent failure code and the conflict hint for
/// one account under a single store lock. Used only when a new purchase or
/// manual restore flow starts; `membership_submit_appstore` keeps clearing
/// only `lastErrors` via [`clear_last_error`].
pub(crate) fn clear_last_error_and_hint(
    data_dir: &Path,
    account_tag: Option<&str>,
) -> Result<(), CommandError> {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(());
    };
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    let mut store = load_store_locked(data_dir, now_ms)?;
    let cleared_error = store.last_errors.remove(&tag).is_some();
    let cleared_hint = store.conflict_hints.remove(&tag).is_some();
    if cleared_error || cleared_hint {
        pending_write_locked(
            data_dir,
            &store.entries,
            &store.last_errors,
            &store.origins,
            &store.conflict_hints,
        )?;
        emit_pending_event();
    }
    Ok(())
}

/// Deletes only `conflict_hints[tag]` (never entries, `lastErrors`, `origin`
/// or `conflict_hints` of other accounts). Missing file is a no-op that never
/// creates one; a corrupt/unparseable file is never overwritten or
/// quarantined — an error is returned for the caller to log best-effort.
pub(crate) fn clear_conflict_hint(
    data_dir: &Path,
    account_tag: Option<&str>,
) -> Result<(), CommandError> {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(());
    };
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    let path = pending_path(data_dir);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(internal()),
    };
    match parse_pending_text(&text, now_ms)? {
        PendingParse::V1 {
            entries,
            last_errors,
            origins,
            mut conflict_hints,
            conflict_hints_dropped,
            ..
        } => {
            let removed = conflict_hints.remove(&tag).is_some();
            if removed || conflict_hints_dropped > 0 {
                pending_write_locked(
                    data_dir,
                    &entries,
                    &last_errors,
                    &origins,
                    &conflict_hints,
                )?;
                emit_pending_event();
            }
            Ok(())
        }
        PendingParse::V0 { .. } => Ok(()),
        PendingParse::Corrupt => Err(internal()),
    }
}

/// Idempotently writes `conflict_hints[tag] = { kind, at: now }` for paths
/// that bypass `record_submission_outcome` (private JS command). Does not
/// touch entries or `lastErrors`.
#[cfg(test)]
pub(crate) fn record_conflict_hint(
    data_dir: &Path,
    account_tag: Option<&str>,
    kind: ConflictHintKind,
) -> Result<(), CommandError> {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(());
    };
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    write_conflict_hint_locked(data_dir, &tag, kind, now_ms)
}

/// Guarded variant for paths that write a hint after an await: rejects a wipe
/// epoch change or account switch that happened while in flight, so the store
/// is never resurrected and an old account tag hint is never persisted.
pub(crate) fn record_conflict_hint_guarded(
    data_dir: &Path,
    account_tag: Option<&str>,
    kind: ConflictHintKind,
    expected_wipe_epoch: u64,
    current_account_tag: Option<&str>,
) -> Result<(), CommandError> {
    let Some(tag) = account_tag.and_then(normalize_account_tag) else {
        return Ok(());
    };
    let current = current_account_tag.and_then(normalize_account_tag);
    if current.as_deref() != Some(tag.as_str()) {
        return Err(internal());
    }
    let now_ms = SystemClock::new().now_ms();
    let _guard = pending_lock();
    if pending_wipe_epoch(data_dir) != expected_wipe_epoch {
        return Err(internal());
    }
    write_conflict_hint_locked(data_dir, &tag, kind, now_ms)
}

fn write_conflict_hint_locked(
    data_dir: &Path,
    tag: &str,
    kind: ConflictHintKind,
    now_ms: u64,
) -> Result<(), CommandError> {
    let mut store = load_store_locked(data_dir, now_ms)?;
    let hint = PendingMembershipConflictHint {
        kind,
        at: now_ms,
    };
    if store.conflict_hints.get(tag).copied() != Some(hint) {
        store.conflict_hints.insert(tag.to_owned(), hint);
        pending_write_locked(
            data_dir,
            &store.entries,
            &store.last_errors,
            &store.origins,
            &store.conflict_hints,
        )?;
        emit_pending_event();
    }
    Ok(())
}

/// Cancels any in-flight pending replay loop. The caller passes its own
/// source label so the diagnostic line distinguishes background, logout,
/// erase and invalidation instead of labeling every caller as background.
pub(crate) fn cancel_replay(source: &'static str) {
    REPLAY_CONTROL.cancel();
    crate::log::log_line(&replay_cancel_log_line(source, REPLAY_CONTROL.generation()));
}

fn replay_cancel_log_line(source: &'static str, generation: u64) -> String {
    format!(
        "keel-ios: iap stage=rust_replay_cancel source={source} cancel_replay=1 generation={generation}"
    )
}

/// Removes the pending store, its quarantine file and all temp files under the
/// process lock, cancelling any replay loop first. Missing files count as
/// success. Used by account erase/duress wipe/startup residual cleanup so a
/// retired account can never replay a staged transaction under a later login.
pub(crate) fn clear_pending_store(data_dir: &Path) -> Result<(), CommandError> {
    cancel_replay("pending_store_clear");
    // Lock order is marker table -> pending store: release the marker lock
    // before taking the pending store lock.
    clear_all_suppression_markers();
    let _guard = pending_lock();
    {
        let mut epochs = PENDING_WIPE_EPOCHS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let epoch = epochs.entry(data_dir.to_path_buf()).or_insert(0);
        *epoch = epoch.wrapping_add(1);
    }
    let path = pending_path(data_dir);
    let quarantine = pending_quarantine_path(data_dir);
    for target in [&path, &quarantine] {
        match std::fs::remove_file(target) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(internal()),
        }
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

/// Snapshot of the wipe epoch captured when a submission starts. A full wipe
/// increments it under the store lock, so an older in-flight submission can
/// never write the store back after erase/duress/residual cleanup.
pub(crate) fn pending_wipe_epoch(data_dir: &Path) -> u64 {
    PENDING_WIPE_EPOCHS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(data_dir)
        .copied()
        .unwrap_or(0)
}

pub(crate) fn iap_origin_label(origin: PendingSubmissionOrigin) -> &'static str {
    match origin {
        PendingSubmissionOrigin::Auto => "auto",
        PendingSubmissionOrigin::Manual => "manual",
    }
}

fn iap_outcome_label<T>(outcome: &Result<T, CommandError>) -> &'static str {
    match outcome {
        Ok(_) => "ok",
        Err(error) if submission_is_retryable(error) => "retryable",
        Err(_) => "permanent",
    }
}

fn iap_outcome_code<T>(outcome: &Result<T, CommandError>) -> &'static str {
    match outcome {
        Ok(_) => "OK",
        Err(error) => error.code.as_str(),
    }
}

fn iap_record_label(update: &PendingStoreUpdate) -> &'static str {
    match update {
        PendingStoreUpdate::Staged => "staged",
        PendingStoreUpdate::Cleared => "cleared",
        PendingStoreUpdate::Unchanged => "unchanged",
    }
}

/// Scores a submission superseded before its HTTP call. Only the same
/// logged-in account and the same wipe epoch may stage the retryable failure;
/// anything else stays fail-closed with no store write and no finish.
pub(crate) enum SupersededDecision {
    Recorded {
        outcome: CommandError,
        record: Result<PendingStoreUpdate, CommandError>,
    },
    FailClosed { reason: &'static str },
}

pub(crate) fn record_superseded_submission(
    data_dir: Option<&Path>,
    request: &AppStoreVerifyRequest,
    captured_account_tag: Option<&str>,
    current_account_tag: Option<&str>,
    context: Option<&PendingMembershipContext>,
    now_ms: u64,
    captured_wipe_epoch: u64,
) -> SupersededDecision {
    let Some(dir) = data_dir else {
        return SupersededDecision::FailClosed {
            reason: "data_dir",
        };
    };
    let Some(tag) = captured_account_tag else {
        return SupersededDecision::FailClosed {
            reason: "account_tag",
        };
    };
    if current_account_tag != Some(tag) {
        return SupersededDecision::FailClosed { reason: "account" };
    }
    if pending_wipe_epoch(dir) != captured_wipe_epoch {
        return SupersededDecision::FailClosed {
            reason: "wipe_epoch",
        };
    }
    let error = CommandError::new(ErrorCode::VaultLocked);
    let outcome: Result<MembershipStatus, CommandError> = Err(error.clone());
    let record = record_submission_outcome(
        dir,
        request,
        PendingAttempt {
            account_tag: Some(tag),
            context,
            now_ms,
            wipe_epoch: captured_wipe_epoch,
        },
        &outcome,
    );
    SupersededDecision::Recorded {
        outcome: error,
        record,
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

/// 429 responses always carry a cooldown even when the transport omitted
/// `retryAfterMs`; other errors keep only the server-provided floor.
pub(crate) fn effective_retry_after_ms(error: &CommandError) -> Option<u64> {
    if error.code == ErrorCode::RateLimited {
        Some(error.retry_after_ms.unwrap_or(DEFAULT_RATE_LIMIT_COOLDOWN_MS))
    } else {
        error.retry_after_ms
    }
}

/// Records a server submission outcome under the process mutex. A success or
/// permanent rejection removes matching entries for the captured account tag;
/// a retryable failure stages/updates the entry with `lastAttemptAt` and the
/// server's `retryAfterMs` (clearing a stale floor when the new error has
/// none; 429 without a value uses the default cooldown). Emits
/// `keel:purchases-pending` on every recorded outcome (staging, clear,
/// permanent failure or retry-state update; no sensitive payload). Returns
/// `Ok(Staged)` only when the transaction is durably staged; `Ok(Cleared)` or
/// `Ok(Unchanged)` when the store is consistent with the outcome. Any store
/// failure is returned, never silently treated as success.
pub(crate) fn record_submission_outcome<T>(
    data_dir: &Path,
    request: &AppStoreVerifyRequest,
    attempt: PendingAttempt<'_>,
    outcome: &Result<T, CommandError>,
) -> Result<PendingStoreUpdate, CommandError> {
    let origin_for_log = attempt
        .context
        .and_then(|context| context.origin)
        .unwrap_or_default();
    let log_record = |write: &str| {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_record outcome={} origin={} write={} code={}",
            iap_outcome_label(outcome),
            iap_origin_label(origin_for_log),
            write,
            iap_outcome_code(outcome)
        ));
    };
    let normalized = match normalize_submission(request) {
        Ok(normalized) => normalized,
        Err(error) => {
            log_record("err");
            return Err(error);
        }
    };
    let account_tag = match attempt.account_tag {
        Some(raw) => match normalize_account_tag(raw) {
            Some(tag) => Some(tag),
            None => {
                log_record("err");
                return Err(invalid_input());
            }
        },
        None => None,
    };
    let context = match validate_pending_context(attempt.context.cloned()) {
        Ok(context) => context,
        Err(error) => {
            log_record("err");
            return Err(error);
        }
    };
    let origin = context
        .as_ref()
        .and_then(|context| context.origin)
        .unwrap_or_default();
    let Some(account_tag) = account_tag else {
        // No logged-in session identity: never create an unowned entry and
        // never mutate or clear inert migrated v0 entries.
        log_record("unchanged");
        return Ok(PendingStoreUpdate::Unchanged);
    };
    let origin_key = match submission_origin_key(&account_tag, &normalized) {
        Some(key) => key,
        None => {
            log_record("err");
            return Err(internal());
        }
    };
    let _guard = pending_lock();
    if pending_wipe_epoch(data_dir) != attempt.wipe_epoch {
        // A full wipe happened while the request was in flight; never
        // resurrect the store for a retired account.
        log_record("err");
        return Err(internal());
    }
    let mut store = match load_store_locked(data_dir, attempt.now_ms) {
        Ok(store) => store,
        Err(error) => {
            log_record("err");
            return Err(error);
        }
    };
    let owner_matches = |entry: &PendingMembershipEntry| {
        entry.account_tag.as_deref() == Some(account_tag.as_str())
            && entry_matches_request(entry, &normalized)
    };
    let update = match outcome {
        Ok(_) => {
            let before = store.entries.len();
            store.entries.retain(|entry| !owner_matches(entry));
            let removed = store.entries.len() != before;
            let cleared_error = store.last_errors.remove(&account_tag).is_some();
            let cleared_origin = store.origins.remove(&origin_key).is_some();
            let update = if removed || cleared_error || cleared_origin {
                if let Err(error) = pending_write_locked(
                    data_dir,
                    &store.entries,
                    &store.last_errors,
                    &store.origins,
                    &store.conflict_hints,
                ) {
                    log_record("err");
                    return Err(error);
                }
                PendingStoreUpdate::Cleared
            } else {
                PendingStoreUpdate::Unchanged
            };
            update
        }
        Err(error) if submission_is_retryable(error) => {
            let retry_after_ms = effective_retry_after_ms(error).unwrap_or(0);
            if let Some(existing) = store.entries.iter_mut().find(|entry| owner_matches(entry)) {
                existing.last_attempt_at = attempt.now_ms;
                existing.retry_after_ms = retry_after_ms;
                if let Some(context) = &context {
                    existing.kind = context.kind;
                    existing.product_id = context.product_id.clone();
                    existing.from_entitlement = context.from_entitlement;
                }
            } else {
                let active_count = store
                    .entries
                    .iter()
                    .filter(|entry| entry.account_tag.is_some())
                    .count();
                if active_count >= MAX_PENDING_SUBMISSIONS {
                    log_record("err");
                    return Err(internal());
                }
                let kind = context
                    .as_ref()
                    .map(|context| context.kind)
                    .unwrap_or_else(|| infer_pending_kind(&normalized));
                store.entries.push(PendingMembershipEntry {
                    kind,
                    transaction_id: normalized.transaction_id.clone(),
                    original_transaction_id: normalized.original_transaction_id.clone(),
                    account_tag: Some(account_tag.clone()),
                    started_at: attempt.now_ms,
                    product_id: context.as_ref().and_then(|context| context.product_id.clone()),
                    from_entitlement: context
                        .as_ref()
                        .and_then(|context| context.from_entitlement),
                    last_attempt_at: attempt.now_ms,
                    retry_after_ms,
                });
            }
            store.origins.insert(origin_key, origin);
            if let Err(error) = pending_write_locked(
                data_dir,
                &store.entries,
                &store.last_errors,
                &store.origins,
                &store.conflict_hints,
            ) {
                log_record("err");
                return Err(error);
            }
            PendingStoreUpdate::Staged
        }
        Err(error) => {
            let before = store.entries.len();
            store.entries.retain(|entry| !owner_matches(entry));
            let removed = store.entries.len() != before;
            let cleared_origin = store.origins.remove(&origin_key).is_some();
            let update = match error.code {
                ErrorCode::MembershipConflict => {
                    // Every origin (auto replay, JS submit, PLUS switch) writes
                    // only the minimal per-account hint and never lastErrors.
                    let kind = context
                        .as_ref()
                        .map(|context| ConflictHintKind::from(context.kind))
                        .unwrap_or(ConflictHintKind::Unknown);
                    let hint = PendingMembershipConflictHint {
                        kind,
                        at: attempt.now_ms,
                    };
                    let hint_changed = store.conflict_hints.get(&account_tag).copied() != Some(hint);
                    if hint_changed {
                        store.conflict_hints.insert(account_tag.clone(), hint);
                    }
                    if removed || cleared_origin || hint_changed {
                        if let Err(error) = pending_write_locked(
                            data_dir,
                            &store.entries,
                            &store.last_errors,
                            &store.origins,
                            &store.conflict_hints,
                        ) {
                            log_record("err");
                            return Err(error);
                        }
                        PendingStoreUpdate::Cleared
                    } else {
                        PendingStoreUpdate::Unchanged
                    }
                }
                ErrorCode::InvalidInput => {
                    if origin == PendingSubmissionOrigin::Auto {
                        // Background auto-drain failures must never become a
                        // user-visible retained error; still clear the pending entry.
                        if removed || cleared_origin {
                            if let Err(error) = pending_write_locked(
                                data_dir,
                                &store.entries,
                                &store.last_errors,
                                &store.origins,
                                &store.conflict_hints,
                            ) {
                                log_record("err");
                                return Err(error);
                            }
                            PendingStoreUpdate::Cleared
                        } else {
                            PendingStoreUpdate::Unchanged
                        }
                    } else {
                        let previous = store
                            .last_errors
                            .insert(account_tag.clone(), PendingMembershipLastError::InvalidInput);
                        if removed || previous != Some(PendingMembershipLastError::InvalidInput) || cleared_origin {
                            if let Err(error) = pending_write_locked(
                                data_dir,
                                &store.entries,
                                &store.last_errors,
                                &store.origins,
                                &store.conflict_hints,
                            ) {
                                log_record("err");
                                return Err(error);
                            }
                            PendingStoreUpdate::Cleared
                        } else {
                            PendingStoreUpdate::Unchanged
                        }
                    }
                }
                _ => {
                    log_record("err");
                    return Err(internal());
                }
            };
            update
        }
    };
    emit_pending_event();
    log_record(iap_record_label(&update));
    Ok(update)
}

/// StoreKit `finish()` policy: finish after a server success, after a
/// permanent rejection, or after a retryable failure has been durably staged.
/// Any store failure (including clearing an existing entry after success or a
/// permanent rejection) leaves the transaction unfinished so StoreKit
/// redelivers it and the store converges; a retryable failure that could not
/// be staged likewise stays unfinished.
pub(crate) fn should_finish_submission<T>(
    outcome: &Result<T, CommandError>,
    record: &Result<PendingStoreUpdate, CommandError>,
) -> bool {
    match outcome {
        Ok(_) => record.is_ok(),
        Err(error) if !submission_is_retryable(error) => record.is_ok(),
        Err(_) => matches!(record, Ok(PendingStoreUpdate::Staged)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FinishTargetKind {
    Transaction,
    OriginalTransaction,
}

impl FinishTargetKind {
    #[cfg(any(target_os = "ios", test))]
    fn bridge_code(self) -> i32 {
        match self {
            Self::Transaction => 0,
            Self::OriginalTransaction => 1,
        }
    }
}

/// Identifier and target kind passed to `keel_storekit_finish`: an exact
/// transaction id when present, otherwise the original transaction id
/// (restore submits original ids only).
fn finish_target_id(request: &AppStoreVerifyRequest) -> Option<(String, FinishTargetKind)> {
    let normalized = normalize_submission(request).ok()?;
    if let Some(id) = normalized.transaction_id {
        return Some((id, FinishTargetKind::Transaction));
    }
    normalized
        .original_transaction_id
        .map(|id| (id, FinishTargetKind::OriginalTransaction))
}

/// Best-effort `keel_storekit_finish` for a submission id (transaction id or
/// original transaction id). Failures are logged without ids and leave the
/// transaction unfinished for later redelivery.
pub(crate) async fn finish_submission(request: &AppStoreVerifyRequest) {
    let Some((id, kind)) = finish_target_id(request) else {
        return;
    };
    if finish_transaction_id(&id, kind).await.is_err() {
        crate::log::log_line("keel-ios: iap stage=rust_finish_call result=err");
        crate::core::log_warn("membership store transaction finish failed");
    } else {
        crate::log::log_line("keel-ios: iap stage=rust_finish_call result=ok");
    }
}

/// Backoff delay after `attempt` failed replay passes (0-based), capped at the
/// final 300 s step.
pub(crate) fn pending_retry_delay_ms(attempt: u32) -> u64 {
    let index = (attempt as usize).min(PENDING_RETRY_DELAYS_MS.len() - 1);
    PENDING_RETRY_DELAYS_MS[index]
}

/// Remaining floor from a persisted server `retryAfterMs`, relative to the
/// persisted `lastAttemptAt` (cold-start safe).
pub(crate) fn pending_remaining_retry_ms(entry: &PendingMembershipEntry, now_ms: u64) -> u64 {
    if entry.retry_after_ms == 0 {
        return 0;
    }
    let elapsed = now_ms.saturating_sub(entry.last_attempt_at);
    entry.retry_after_ms.saturating_sub(elapsed)
}

/// Delay before the next replay pass. Strategy backoff is capped at 300 s;
/// the server retry floor is never truncated. Event-triggered passes skip the
/// strategy tier but keep the retry floor and a 2 s minimum interval.
/// `apply_strategy` is false only for a floor re-wait after a pass deadline
/// has already served the strategy tier for the current attempt.
pub(crate) fn pending_replay_wait_ms(
    attempt: u32,
    retry_remaining_ms: u64,
    event_trigger: bool,
    since_last_pass_ms: Option<u64>,
    apply_strategy: bool,
) -> u64 {
    let strategy = if event_trigger || !apply_strategy {
        0
    } else {
        pending_retry_delay_ms(attempt)
    };
    let event_floor = if event_trigger {
        REPLAY_EVENT_MIN_INTERVAL_MS.saturating_sub(since_last_pass_ms.unwrap_or(u64::MAX))
    } else {
        0
    };
    strategy.max(retry_remaining_ms).max(event_floor)
}

/// Minimum remaining server retry floor across pending entries (0 when any
/// entry is due now or carries no floor).
#[cfg(test)]
fn pending_min_remaining_retry_ms(entries: &[PendingMembershipEntry], now_ms: u64) -> u64 {
    entries
        .iter()
        .map(|entry| pending_remaining_retry_ms(entry, now_ms))
        .min()
        .unwrap_or(0)
}

/// Entries whose own server retry floor has expired at `now_ms`.
#[cfg(test)]
fn due_pending_entries(
    entries: Vec<PendingMembershipEntry>,
    now_ms: u64,
) -> Vec<PendingMembershipEntry> {
    entries
        .into_iter()
        .filter(|entry| pending_remaining_retry_ms(entry, now_ms) == 0)
        .collect()
}

fn pending_replay_items_min_remaining_retry_ms(
    items: &[PendingReplayItem],
    now_ms: u64,
) -> u64 {
    items
        .iter()
        .map(|item| pending_remaining_retry_ms(&item.entry, now_ms))
        .min()
        .unwrap_or(0)
}

fn due_pending_replay_items(
    items: Vec<PendingReplayItem>,
    now_ms: u64,
) -> Vec<PendingReplayItem> {
    items
        .into_iter()
        .filter(|item| pending_remaining_retry_ms(&item.entry, now_ms) == 0)
        .collect()
}

/// Cancels any in-flight pending replay loop (called when the app backgrounds).
pub(crate) fn on_background() {
    cancel_replay("background");
}

/// Emits the shell→WebView pending-transaction notification when the app
/// handle is attached. Best effort: the WebView also drains on foreground,
/// mount and failed-drain retries.
pub(crate) fn emit_pending_event() {
    #[cfg(test)]
    PENDING_EVENT_COUNT.fetch_add(1, Ordering::SeqCst);
    if let Some(app) = PURCHASES_APP.get() {
        let _ = app.emit(PENDING_TRANSACTIONS_EVENT, ());
    }
}

#[cfg(test)]
static PENDING_EVENT_COUNT: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
pub(crate) fn pending_event_count_for_tests() -> u64 {
    PENDING_EVENT_COUNT.load(Ordering::SeqCst)
}

#[cfg(target_os = "ios")]
extern "C" fn storekit_updates_available() {
    crate::log::log_line("keel-ios: iap stage=rust_updates_event");
    if let Some(state) = PURCHASES_STATE.get() {
        request_replay(state.clone());
    }
    emit_pending_event();
}

/// Single-flight replay coordinator. `generation` is bumped only by
/// cancellation (background/logout/erase); event triggers coalesce through
/// `request_seq` and wake the one worker instead of spawning a second loop.
struct ReplayControl {
    generation: AtomicU64,
    request_seq: AtomicU64,
    event_trigger: AtomicBool,
    reset_strategy: AtomicBool,
    running: AtomicBool,
}

impl ReplayControl {
    const fn new() -> Self {
        Self {
            generation: AtomicU64::new(0),
            request_seq: AtomicU64::new(0),
            event_trigger: AtomicBool::new(false),
            reset_strategy: AtomicBool::new(false),
            running: AtomicBool::new(false),
        }
    }

    fn cancel(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        wake_replay();
    }

    fn request_event(&self) {
        self.event_trigger.store(true, Ordering::SeqCst);
        self.reset_strategy.store(true, Ordering::SeqCst);
        self.request_seq.fetch_add(1, Ordering::SeqCst);
        wake_replay();
    }

    fn schedule(&self) {
        self.reset_strategy.store(true, Ordering::SeqCst);
        self.request_seq.fetch_add(1, Ordering::SeqCst);
        wake_replay();
    }

    fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    fn request_seq(&self) -> u64 {
        self.request_seq.load(Ordering::SeqCst)
    }

    fn has_pending_signal(&self) -> bool {
        self.event_trigger.load(Ordering::SeqCst) || self.reset_strategy.load(Ordering::SeqCst)
    }

    fn take_event_trigger(&self) -> bool {
        self.event_trigger.swap(false, Ordering::SeqCst)
    }

    fn take_reset_strategy(&self) -> bool {
        self.reset_strategy.swap(false, Ordering::SeqCst)
    }

    fn begin_worker(&self) -> bool {
        self.running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    fn finish_worker(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
}

static REPLAY_CONTROL: ReplayControl = ReplayControl::new();

fn wake_replay() {
    REPLAY_WAKE
        .get_or_init(tokio::sync::Notify::new)
        .notify_one();
}

/// Current replay generation. Submissions capture it before waiting on the
/// pacer and re-check before the HTTP call so a logout/switch/background
/// cancellation cannot send an old account's transaction with new credentials.
pub(crate) fn replay_generation() -> u64 {
    REPLAY_CONTROL.generation()
}

fn start_replay_worker(state: crate::core::CoreState) {
    let generation = REPLAY_CONTROL.generation();
    start_replay_worker_at(state, generation);
}

fn spawn_replay_worker(state: crate::core::CoreState, generation: u64) {
    tauri::async_runtime::spawn(run_pending_replay(state, generation));
}

fn replay_start_block_reason(
    state: &crate::core::CoreState,
    control: &ReplayControl,
    generation: u64,
) -> Option<&'static str> {
    if let Some(reason) = replay_block_reason(state) {
        return Some(reason);
    }
    if control.generation() != generation {
        return Some("generation");
    }
    None
}

fn start_replay_worker_at_with<F>(
    state: &crate::core::CoreState,
    generation: u64,
    control: &ReplayControl,
    spawn: F,
) -> bool
where
    F: FnOnce(crate::core::CoreState, u64),
{
    if let Some(reason) = replay_start_block_reason(state, control, generation) {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_replay_worker skipped={reason}"
        ));
        return false;
    }
    if control.begin_worker() {
        if let Some(reason) = replay_start_block_reason(state, control, generation) {
            control.finish_worker();
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_replay_worker skipped={reason}"
            ));
            return false;
        }
        spawn(state.clone(), generation);
        return true;
    }
    false
}

fn start_replay_worker_at(state: crate::core::CoreState, generation: u64) {
    start_replay_worker_at_with(&state, generation, &REPLAY_CONTROL, spawn_replay_worker);
}

#[cfg(test)]
pub(crate) static REPLAY_TEST_LOCK: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

/// Event-triggered replay: foreground, network-gate open, restore completion,
/// new StoreKit update or user query. Coalesces with an in-flight worker,
/// resets the strategy tier and wakes the loop without cancelling it. A
/// background or invalidated shell must not start a worker; the event is
/// re-raised by the next foreground/network trigger.
pub(crate) fn request_replay(state: crate::core::CoreState) {
    if let Some(reason) = replay_block_reason(&state) {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_replay_request skipped={reason}"
        ));
        return;
    }
    #[cfg(test)]
    state.record_replay_request_for_test();
    REPLAY_CONTROL.request_event();
    start_replay_worker(state);
}

/// Schedule replay after a direct submission staged a retryable failure. The
/// first pass waits the 5 s strategy step (or the server retry floor), not an
/// immediate event retry. A background or invalidated shell must not start a
/// new replay worker: the staged entry waits for the next foreground/event
/// trigger, and the generation captured before the check closes the race with
/// a concurrent background cancellation.
fn replay_block_reason(state: &crate::core::CoreState) -> Option<&'static str> {
    if state.current_app_state() != "active" {
        Some("background")
    } else if state.is_invalidation_active() {
        Some("invalidated")
    } else if state.is_account_delete_marker_active() {
        Some("account_delete")
    } else {
        None
    }
}

pub(crate) fn schedule_replay(state: crate::core::CoreState) {
    let generation = REPLAY_CONTROL.generation();
    if let Some(reason) = replay_block_reason(&state) {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_replay_schedule skipped={reason}"
        ));
        return;
    }
    if REPLAY_CONTROL.generation() != generation {
        crate::log::log_line(
            "keel-ios: iap stage=rust_replay_schedule skipped=generation",
        );
        return;
    }
    crate::log::log_line("keel-ios: iap stage=rust_replay_schedule");
    REPLAY_CONTROL.schedule();
    start_replay_worker_at(state, generation);
}

fn restart_replay_worker_if_requested_with<F>(
    state: &crate::core::CoreState,
    seen_seq: u64,
    control: &ReplayControl,
    spawn: F,
) where
    F: FnOnce(crate::core::CoreState, u64),
{
    if control.request_seq() == seen_seq {
        return;
    }
    if let Some(reason) = replay_block_reason(state) {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_replay_restart skipped={reason}"
        ));
        return;
    }
    let generation = control.generation();
    start_replay_worker_at_with(state, generation, control, spawn);
}

fn restart_replay_worker_if_requested(state: &crate::core::CoreState, seen_seq: u64) {
    restart_replay_worker_if_requested_with(
        state,
        seen_seq,
        &REPLAY_CONTROL,
        spawn_replay_worker,
    );
}

async fn run_pending_replay(state: crate::core::CoreState, generation: u64) {
    let seen_seq = run_pending_replay_loop(&state, generation).await;
    REPLAY_CONTROL.finish_worker();
    restart_replay_worker_if_requested(&state, seen_seq);
}

async fn run_pending_replay_loop(
    state: &crate::core::CoreState,
    generation: u64,
) -> u64 {
    let mut attempt: u32 = 0;
    let mut apply_strategy = true;
    let mut last_pass_at: Option<Instant> = None;
    let mut seen_seq = REPLAY_CONTROL.request_seq();
    loop {
        if REPLAY_CONTROL.generation() != generation {
            return seen_seq;
        }
        if let Some(reason) = replay_block_reason(state) {
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_replay_loop stopped={reason}"
            ));
            return seen_seq;
        }
        let event = REPLAY_CONTROL.take_event_trigger();
        let reset = REPLAY_CONTROL.take_reset_strategy();
        if event || reset {
            attempt = 0;
            apply_strategy = true;
        }
        let seq = REPLAY_CONTROL.request_seq();
        seen_seq = seq;
        let Ok(data_dir) = state.app_data_dir() else {
            crate::core::log_warn("membership pending replay skipped: data directory unavailable");
            return seen_seq;
        };
        let Some(account_tag) = state.current_account_tag().await else {
            // Locked/logged out: nonmatching entries stay untouched on disk.
            return seen_seq;
        };
        if REPLAY_CONTROL.generation() != generation {
            return seen_seq;
        }
        if REPLAY_CONTROL.request_seq() != seq || REPLAY_CONTROL.has_pending_signal() {
            continue;
        }
        let now_wall = SystemClock::new().now_ms();
        let pending = match pending_list_for_account(&data_dir, &account_tag, now_wall) {
            Ok(pending) => pending,
            Err(_) => {
                crate::core::log_warn("membership pending replay stopped: store unreadable");
                return seen_seq;
            }
        };
        if pending.is_empty() {
            return seen_seq;
        }
        let retry_remaining = pending_replay_items_min_remaining_retry_ms(&pending, now_wall);
        let since_last_pass = last_pass_at.map(|at| {
            u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX)
        });
        let wait_ms =
            pending_replay_wait_ms(attempt, retry_remaining, event, since_last_pass, apply_strategy);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
        let mut recompute = false;
        loop {
            if REPLAY_CONTROL.generation() != generation {
                return seen_seq;
            }
            if REPLAY_CONTROL.request_seq() != seq || REPLAY_CONTROL.has_pending_signal() {
                recompute = true;
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline - now;
            let _ = tokio::time::timeout(
                remaining,
                REPLAY_WAKE.get_or_init(tokio::sync::Notify::new).notified(),
            )
            .await;
        }
        if REPLAY_CONTROL.generation() != generation {
            return seen_seq;
        }
        if recompute {
            apply_strategy = true;
            continue;
        }
        if REPLAY_CONTROL.request_seq() != seq || REPLAY_CONTROL.has_pending_signal() {
            apply_strategy = true;
            continue;
        }
        // Refetch after the wait: the store or retry deadlines may have moved.
        let now_wall = SystemClock::new().now_ms();
        let pending = match pending_list_for_account(&data_dir, &account_tag, now_wall) {
            Ok(pending) => pending,
            Err(_) => {
                crate::core::log_warn("membership pending replay stopped: store unreadable");
                return seen_seq;
            }
        };
        if pending.is_empty() {
            return seen_seq;
        }
        let retry_remaining = pending_replay_items_min_remaining_retry_ms(&pending, now_wall);
        if retry_remaining > 0 {
            // A newer entry or clock movement pushed the floor out; re-wait
            // only for the remaining floor (the strategy tier for this pass
            // was already served) without counting a failed pass.
            apply_strategy = false;
            continue;
        }
        apply_strategy = true;
        let pass_started = Instant::now();
        last_pass_at = Some(pass_started);
        for item in due_pending_replay_items(pending, now_wall) {
            if REPLAY_CONTROL.generation() != generation
                || replay_block_reason(state).is_some()
            {
                return seen_seq;
            }
            let PendingReplayItem { entry, origin } = item;
            let request = entry.request();
            let wipe_epoch = pending_wipe_epoch(&data_dir);
            // Snapshot the origin with the pending list and build the replay
            // context before any await; never consult store/marker state after
            // a concurrent direct submission may have cleared the entry.
            let replay_context = replay_context_for_origin(&entry, origin);
            if replay_submission_suppressed(entry.account_tag.as_deref(), &request) {
                crate::log::log_line(
                    "keel-ios: iap stage=rust_replay_submit skipped=suppressed",
                );
                continue;
            }
            let outcome = match submit_appstore_paced(
                state,
                request.clone(),
                entry.account_tag.as_deref(),
                generation,
            )
            .await
            {
                PacedSubmitOutcome::Done(outcome) => outcome,
                PacedSubmitOutcome::Superseded => return seen_seq,
                PacedSubmitOutcome::Suppressed => continue,
            };
            // A superseded loop must not record a stale outcome (or finish the
            // transaction) after a newer replay generation took over.
            if REPLAY_CONTROL.generation() != generation {
                return seen_seq;
            }
            let now_wall = SystemClock::new().now_ms();
            let record = record_submission_outcome(
                &data_dir,
                &request,
                PendingAttempt {
                    account_tag: entry.account_tag.as_deref(),
                    context: replay_context.as_ref(),
                    now_ms: now_wall,
                    wipe_epoch,
                },
                &outcome,
            );
            if record.is_err() {
                crate::core::log_warn("membership pending store update failed");
            }
            let record_label = match &record {
                Ok(update) => iap_record_label(update),
                Err(_) => "err",
            };
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_replay_submit origin={} outcome={} record={} code={}",
                iap_origin_label(origin.unwrap_or_default()),
                iap_outcome_label(&outcome),
                record_label,
                iap_outcome_code(&outcome)
            ));
            if should_finish_submission(&outcome, &record) {
                finish_submission(&request).await;
            }
            if REPLAY_CONTROL.generation() != generation {
                return seen_seq;
            }
        }
        attempt = attempt.saturating_add(1);
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct SubmissionPacerState {
    last_post_at_ms: Option<u64>,
    cooldown_until_ms: u64,
}

fn pacer_wait_ms(state: &SubmissionPacerState, now_ms: u64) -> u64 {
    let interval_wait = state
        .last_post_at_ms
        .map(|last| {
            last.saturating_add(SUBMISSION_MIN_INTERVAL_MS)
                .saturating_sub(now_ms)
        })
        .unwrap_or(0);
    let cooldown_wait = state.cooldown_until_ms.saturating_sub(now_ms);
    interval_wait.max(cooldown_wait)
}

fn pacer_record_post(state: &mut SubmissionPacerState, now_ms: u64) {
    state.last_post_at_ms = Some(now_ms);
}

fn pacer_record_rate_limit(state: &mut SubmissionPacerState, now_ms: u64, retry_after_ms: u64) {
    state.cooldown_until_ms = state
        .cooldown_until_ms
        .max(now_ms.saturating_add(retry_after_ms));
}

fn pacer_now_ms() -> u64 {
    let origin = PACER_ORIGIN.get_or_init(Instant::now);
    u64::try_from(origin.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Completed submission cached per account + transaction id for in-flight
/// overlap dedupe (purchase result, restore and Transaction.updates drain all
/// funnel here). A map keyed by the dedupe key prevents an interleaved
/// submission for another transaction from evicting an overlapping waiter.
struct LastSubmission {
    outcome: Result<MembershipStatus, CommandError>,
    completed_at: Instant,
}

#[derive(Debug)]
pub(crate) enum PacedSubmitOutcome {
    Done(Result<MembershipStatus, CommandError>),
    /// A logout/switch/background/wipe cancelled this submission while it was
    /// waiting on the pacer; no HTTP request was sent and the caller must not
    /// record/finish it.
    Superseded,
    /// A submit_owned suppression marker covers this request; the call is
    /// skipped before any HTTP or pending-store side effect.
    Suppressed,
}

fn submission_dedupe_key(
    account_tag: Option<&str>,
    request: &AppStoreVerifyRequest,
) -> Option<String> {
    let normalized = normalize_submission(request).ok()?;
    let (kind, id) = match (
        normalized.transaction_id.as_deref(),
        normalized.original_transaction_id.as_deref(),
    ) {
        (Some(id), None) => ("t", id),
        (None, Some(id)) => ("o", id),
        _ => return None,
    };
    Some(format!("{}|{kind}|{id}", account_tag.unwrap_or("")))
}

fn reuse_last_submission(
    last: &HashMap<String, LastSubmission>,
    key: &str,
    requested_at: Instant,
) -> Option<Result<MembershipStatus, CommandError>> {
    let last = last.get(key)?;
    if last.completed_at >= requested_at {
        Some(last.outcome.clone())
    } else {
        None
    }
}

fn store_last_submission(
    last: &mut HashMap<String, LastSubmission>,
    key: String,
    outcome: Result<MembershipStatus, CommandError>,
    completed_at: Instant,
) {
    last.insert(
        key,
        LastSubmission {
            outcome,
            completed_at,
        },
    );
    last.retain(|_, item| {
        completed_at.saturating_duration_since(item.completed_at) <= COMPLETED_SUBMISSION_TTL
    });
}

async fn submission_is_live(
    state: &crate::core::CoreState,
    expected_generation: u64,
    account_tag: Option<&str>,
) -> bool {
    if REPLAY_CONTROL.generation() != expected_generation
        || replay_block_reason(state).is_some()
    {
        return false;
    }
    state.current_account_tag().await.as_deref() == account_tag
}

#[cfg(test)]
pub(crate) fn pacer_delay_next_for_test(account_tag: &str, wait_ms: u64) {
    let now = pacer_now_ms();
    let mut map = SUBMISSION_PACER
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = map.entry(account_tag.to_owned()).or_default();
    entry.cooldown_until_ms = entry.cooldown_until_ms.max(now.saturating_add(wait_ms));
}

/// Shared per-account pacer for direct submissions and replay: at most one
/// POST in flight, at least ~6 s between POSTs (≤10/min) and a global 429
/// cooldown. Overlapping submissions for the same account + transaction id
/// (purchase/restore vs Transaction.updates drain) reuse the in-flight result
/// instead of posting twice. The account key is the SHA-256 account tag
/// (non-sensitive). Before sending, after any pacer wait, the submission
/// re-checks that the replay generation and logged-in account tag still match
/// the values captured when it started; otherwise it returns `Superseded`
/// without sending an HTTP request.
pub(crate) async fn submit_appstore_paced(
    state: &crate::core::CoreState,
    request: AppStoreVerifyRequest,
    account_tag: Option<&str>,
    expected_generation: u64,
) -> PacedSubmitOutcome {
    if submission_suppressed_for(account_tag, &request) {
        crate::log::log_line("keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms=0 suppressed=1");
        return PacedSubmitOutcome::Suppressed;
    }
    let requested_at = Instant::now();
    let dedupe_key = submission_dedupe_key(account_tag, &request);
    let flight = SUBMISSION_FLIGHT
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if !submission_is_live(state, expected_generation, account_tag).await {
        crate::log::log_line(
            "keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms=0 generation_ok=false",
        );
        drop(flight);
        return PacedSubmitOutcome::Superseded;
    }
    if let Some(dedupe_key) = dedupe_key.as_deref() {
        let guard = SUBMISSION_LAST
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(outcome) = reuse_last_submission(&guard, dedupe_key, requested_at) {
            crate::log::log_line(
                "keel-ios: iap stage=rust_paced dedupe_hit=true wait_ms=0 generation_ok=true",
            );
            drop(guard);
            drop(flight);
            return PacedSubmitOutcome::Done(outcome);
        }
    }
    let key = account_tag.unwrap_or("").to_owned();
    let mut waited_ms = 0u64;
    loop {
        let now = pacer_now_ms();
        let wait = {
            let map = SUBMISSION_PACER
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            pacer_wait_ms(map.get(&key).unwrap_or(&SubmissionPacerState::default()), now)
        };
        if wait == 0 {
            break;
        }
        waited_ms = waited_ms.saturating_add(wait);
        tokio::time::sleep(Duration::from_millis(wait)).await;
        if !submission_is_live(state, expected_generation, account_tag).await {
            crate::log::log_line(&format!(
                "keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms={waited_ms} generation_ok=false"
            ));
            drop(flight);
            return PacedSubmitOutcome::Superseded;
        }
    }
    if !submission_is_live(state, expected_generation, account_tag).await {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms={waited_ms} generation_ok=false"
        ));
        drop(flight);
        return PacedSubmitOutcome::Superseded;
    }
    if submission_suppressed_for(account_tag, &request) {
        crate::log::log_line(&format!(
            "keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms={waited_ms} suppressed=1"
        ));
        drop(flight);
        return PacedSubmitOutcome::Suppressed;
    }
    crate::log::log_line(&format!(
        "keel-ios: iap stage=rust_paced dedupe_hit=false wait_ms={waited_ms} generation_ok=true"
    ));
    {
        let mut map = SUBMISSION_PACER
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pacer_record_post(map.entry(key.clone()).or_default(), pacer_now_ms());
    }
    let outcome = state.membership_submit_appstore(request).await;
    let (outcome_code, retry_ms) = match &outcome {
        Ok(_) => ("OK", 0),
        Err(error) => (
            error.code.as_str(),
            effective_retry_after_ms(error).unwrap_or(0),
        ),
    };
    crate::log::log_line(&format!(
        "keel-ios: iap stage=rust_http_outcome code={outcome_code} retry_ms={retry_ms}"
    ));
    if let Err(error) = &outcome {
        if error.code == ErrorCode::RateLimited {
            let retry_after_ms =
                effective_retry_after_ms(error).unwrap_or(DEFAULT_RATE_LIMIT_COOLDOWN_MS);
            let now = pacer_now_ms();
            let mut map = SUBMISSION_PACER
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            pacer_record_rate_limit(map.entry(key).or_default(), now, retry_after_ms);
        }
    }
    if let Some(dedupe_key) = dedupe_key {
        let mut guard = SUBMISSION_LAST
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        store_last_submission(&mut guard, dedupe_key, outcome.clone(), Instant::now());
    }
    drop(flight);
    PacedSubmitOutcome::Done(outcome)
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
        "products_failed" | "audit_failed" | "audit_cancelled" => {
            ErrorCode::AppstoreUnavailable
        }
        "no_active_scene" | "manage_failed" => ErrorCode::AppstoreUnavailable,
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
fn parse_optional_product_id(value: Option<&serde_json::Value>) -> Option<String> {
    value
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| validate_product_id_allowed(raw).ok())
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
            let product_id = parse_optional_product_id(data.get("productId"));
            let is_upgraded = data.get("isUpgraded").and_then(serde_json::Value::as_bool);
            let expiration_date = data
                .get("expirationDate")
                .and_then(serde_json::Value::as_i64)
                .filter(|value| *value > 0);
            let renewal_info = data.get("renewalInfo").and_then(|value| {
                let object = value.as_object()?;
                let info = PurchaseRenewalInfo {
                    current_product_id: parse_optional_product_id(object.get("currentProductId")),
                    auto_renew_preference: parse_optional_product_id(
                        object.get("autoRenewPreference"),
                    ),
                    will_auto_renew: object
                        .get("willAutoRenew")
                        .and_then(serde_json::Value::as_bool),
                };
                (info.current_product_id.is_some()
                    || info.auto_renew_preference.is_some()
                    || info.will_auto_renew.is_some())
                .then_some(info)
            });
            Ok(PurchaseResult::Purchased {
                transaction_id: transaction_id.to_owned(),
                original_transaction_id: original_transaction_id.to_owned(),
                product_id,
                is_upgraded,
                expiration_date,
                renewal_info,
            })
        }
        "cancelled" => Ok(PurchaseResult::Cancelled),
        "pending" => Ok(PurchaseResult::Pending),
        _ => Err(internal()),
    }
}

#[cfg(any(target_os = "ios", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PurchaseVerificationFlags {
    product_known: bool,
    product_matches_target: bool,
    is_upgraded: Option<bool>,
    expiration_known: bool,
    renewal_found: bool,
    renewal_current_matches_target: bool,
    renewal_preference_matches_target: bool,
    will_auto_renew: Option<bool>,
}

#[cfg(any(target_os = "ios", test))]
fn purchase_verification_flags(
    target_product_id: &str,
    result: &PurchaseResult,
) -> PurchaseVerificationFlags {
    match result {
        PurchaseResult::Purchased {
            product_id,
            is_upgraded,
            expiration_date,
            renewal_info,
            ..
        } => PurchaseVerificationFlags {
            product_known: product_id.is_some(),
            product_matches_target: product_id.as_deref() == Some(target_product_id),
            is_upgraded: *is_upgraded,
            expiration_known: expiration_date.is_some(),
            renewal_found: renewal_info.is_some(),
            renewal_current_matches_target: renewal_info
                .as_ref()
                .and_then(|info| info.current_product_id.as_deref())
                == Some(target_product_id),
            renewal_preference_matches_target: renewal_info
                .as_ref()
                .and_then(|info| info.auto_renew_preference.as_deref())
                == Some(target_product_id),
            will_auto_renew: renewal_info.as_ref().and_then(|info| info.will_auto_renew),
        },
        PurchaseResult::Cancelled | PurchaseResult::Pending => PurchaseVerificationFlags {
            product_known: false,
            product_matches_target: false,
            is_upgraded: None,
            expiration_known: false,
            renewal_found: false,
            renewal_current_matches_target: false,
            renewal_preference_matches_target: false,
            will_auto_renew: None,
        },
    }
}

#[cfg(any(target_os = "ios", test))]
fn bool_log_label(value: bool) -> &'static str {
    if value {
        "true"
    } else {
        "false"
    }
}

#[cfg(any(target_os = "ios", test))]
fn optional_bool_log_label(value: Option<bool>) -> &'static str {
    match value {
        Some(true) => "true",
        Some(false) => "false",
        None => "unknown",
    }
}

#[cfg(any(target_os = "ios", test))]
fn purchase_result_label(result: &PurchaseResult) -> &'static str {
    match result {
        PurchaseResult::Purchased { .. } => "purchased",
        PurchaseResult::Cancelled => "cancelled",
        PurchaseResult::Pending => "pending",
    }
}

#[cfg(any(target_os = "ios", test))]
fn purchase_verification_log_line(target_product_id: &str, result: &PurchaseResult) -> String {
    let flags = purchase_verification_flags(target_product_id, result);
    format!(
        "keel-ios: iap stage=rust_purchase_verified result={} product_known={} product_matches_target={} is_upgraded={} expiration_known={} renewal_found={} renewal_current_is_target={} renewal_preference_is_target={} will_auto_renew={}",
        purchase_result_label(result),
        bool_log_label(flags.product_known),
        bool_log_label(flags.product_matches_target),
        optional_bool_log_label(flags.is_upgraded),
        bool_log_label(flags.expiration_known),
        bool_log_label(flags.renewal_found),
        bool_log_label(flags.renewal_current_matches_target),
        bool_log_label(flags.renewal_preference_matches_target),
        optional_bool_log_label(flags.will_auto_renew),
    )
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
    let cancelled = match data.get("cancelled") {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::Bool(value)) => *value,
        Some(_) => return Err(internal()),
    };
    Ok(PurchaseRestoreResult {
        transaction_ids: parse_transaction_id_list(data, "transactionIds")?,
        original_transaction_ids: parse_transaction_id_list(data, "originalTransactionIds")?,
        cancelled,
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

#[cfg(any(target_os = "ios", test))]
fn parse_optional_audit_millis(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<Option<u64>, CommandError> {
    match object.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(internal),
        Some(_) => Err(internal()),
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_subscription_audit_state(raw: &str) -> Option<SubscriptionAuditState> {
    match raw {
        "active" => Some(SubscriptionAuditState::Active),
        "grace" => Some(SubscriptionAuditState::Grace),
        "billing_retry" => Some(SubscriptionAuditState::BillingRetry),
        "expired" => Some(SubscriptionAuditState::Expired),
        "revoked" => Some(SubscriptionAuditState::Revoked),
        "unknown" => Some(SubscriptionAuditState::Unknown),
        _ => None,
    }
}

#[cfg(any(target_os = "ios", test))]
fn parse_subscription_audit(
    data: &serde_json::Value,
) -> Result<SubscriptionAuditResult, CommandError> {
    let chains = data
        .get("chains")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(internal)?;
    if chains.len() > 4 {
        return Err(internal());
    }
    let mut seen = HashSet::new();
    let mut parsed = Vec::with_capacity(chains.len());
    for item in chains {
        let object = item.as_object().ok_or_else(internal)?;
        let original_transaction_id = object
            .get("originalTransactionId")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| {
                !value.is_empty() && value.chars().count() <= MAX_TRANSACTION_ID_CHARS
            })
            .ok_or_else(internal)?;
        if !seen.insert(original_transaction_id.to_owned()) {
            return Err(internal());
        }
        let product_id = object
            .get("productId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(internal)?;
        let product_id = validate_product_id_allowed(product_id).map_err(|_| internal())?;
        let state = object
            .get("state")
            .and_then(serde_json::Value::as_str)
            .and_then(parse_subscription_audit_state)
            .ok_or_else(internal)?;
        parsed.push(SubscriptionAuditChain {
            original_transaction_id: original_transaction_id.to_owned(),
            product_id,
            state,
            expires_at_ms: parse_optional_audit_millis(object, "expiresAtMs")?,
            revoked_at_ms: parse_optional_audit_millis(object, "revokedAtMs")?,
        });
    }
    Ok(SubscriptionAuditResult { chains: parsed })
}

#[cfg(any(target_os = "ios", test))]
fn parse_unfinished_snapshot(
    data: &serde_json::Value,
) -> Result<Vec<String>, CommandError> {
    let array = data.as_array().ok_or_else(internal)?;
    if array.len() > MAX_UNFINISHED_SNAPSHOT_IDS {
        return Err(internal());
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::with_capacity(array.len());
    for item in array {
        let id = item
            .as_str()
            .map(str::trim)
            .filter(|value| {
                !value.is_empty() && value.chars().count() <= MAX_TRANSACTION_ID_CHARS
            })
            .ok_or_else(internal)?;
        if !seen.insert(id.to_owned()) {
            return Err(internal());
        }
        ids.push(id.to_owned());
    }
    Ok(ids)
}

#[cfg(any(target_os = "ios", test))]
fn parse_discard_queued(data: &serde_json::Value) -> Result<u64, CommandError> {
    data.get("discarded")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(internal)
}

type BridgeFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

trait SubmitOwnedBridge {
    fn submit<'a>(
        &'a self,
        request: AppStoreVerifyRequest,
    ) -> BridgeFuture<'a, Result<MembershipStatus, CommandError>>;
    fn snapshot<'a>(
        &'a self,
        original_transaction_id: String,
    ) -> BridgeFuture<'a, Result<Vec<String>, CommandError>>;
    fn finish<'a>(
        &'a self,
        identifier: String,
        kind: FinishTargetKind,
    ) -> BridgeFuture<'a, Result<(), CommandError>>;
    fn discard<'a>(
        &'a self,
        identifiers: String,
        kind: FinishTargetKind,
    ) -> BridgeFuture<'a, Result<u64, CommandError>>;
    /// Current account tag at 409 hint-write time, used to reject stale
    /// in-flight writes after logout/switch.
    fn current_account_tag(&self) -> Option<String>;
}

struct ProductionSubmitOwnedBridge<'a> {
    state: &'a crate::core::CoreState,
}

impl SubmitOwnedBridge for ProductionSubmitOwnedBridge<'_> {
    fn submit<'a>(
        &'a self,
        request: AppStoreVerifyRequest,
    ) -> BridgeFuture<'a, Result<MembershipStatus, CommandError>> {
        Box::pin(async move { self.state.membership_submit_appstore(request).await })
    }

    fn snapshot<'a>(
        &'a self,
        original_transaction_id: String,
    ) -> BridgeFuture<'a, Result<Vec<String>, CommandError>> {
        Box::pin(async move { imp::unfinished_snapshot(&original_transaction_id).await })
    }

    fn finish<'a>(
        &'a self,
        identifier: String,
        kind: FinishTargetKind,
    ) -> BridgeFuture<'a, Result<(), CommandError>> {
        Box::pin(async move { finish_transaction_id(&identifier, kind).await })
    }

    fn discard<'a>(
        &'a self,
        identifiers: String,
        kind: FinishTargetKind,
    ) -> BridgeFuture<'a, Result<u64, CommandError>> {
        Box::pin(async move { imp::discard_queued(&identifiers, kind).await })
    }

    fn current_account_tag(&self) -> Option<String> {
        self.state.current_account_tag_sync()
    }
}

enum SubmitOwnedSnapshot {
    Ids(Vec<String>),
    Failed,
}

async fn finish_and_discard_submit_owned<B: SubmitOwnedBridge>(
    bridge: &B,
    account_tag: &str,
    marker_id: u64,
    original_transaction_id: &str,
    snapshot: &SubmitOwnedSnapshot,
) {
    match snapshot {
        SubmitOwnedSnapshot::Ids(ids) => {
            if ids.is_empty() {
                mark_submission_marker_tombstone(account_tag, marker_id);
                return;
            }
            let mut ids = ids.clone();
            ids.sort();
            let mut all_finished = true;
            for id in &ids {
                if bridge
                    .finish(id.clone(), FinishTargetKind::Transaction)
                    .await
                    .is_err()
                {
                    all_finished = false;
                    mark_submission_marker_finish_failed(account_tag, marker_id);
                    crate::core::log_warn("membership submit owned finish failed");
                }
            }
            if !all_finished {
                return;
            }
            if bridge
                .discard(ids.join(","), FinishTargetKind::Transaction)
                .await
                .is_err()
            {
                crate::core::log_warn("membership submit owned queued discard failed");
            }
            mark_submission_marker_tombstone(account_tag, marker_id);
        }
        SubmitOwnedSnapshot::Failed => {
            if bridge
                .finish(
                    original_transaction_id.to_owned(),
                    FinishTargetKind::OriginalTransaction,
                )
                .await
                .is_err()
            {
                mark_submission_marker_finish_failed(account_tag, marker_id);
                crate::core::log_warn("membership submit owned fallback finish failed");
                return;
            }
            if bridge
                .discard(
                    original_transaction_id.to_owned(),
                    FinishTargetKind::OriginalTransaction,
                )
                .await
                .is_err()
            {
                crate::core::log_warn("membership submit owned queued discard failed");
            }
            mark_submission_marker_tombstone(account_tag, marker_id);
        }
    }
}

async fn run_submit_owned<B: SubmitOwnedBridge>(
    bridge: &B,
    data_dir: &Path,
    account_tag: &str,
    original_transaction_id: String,
) -> Result<MembershipStatus, CommandError> {
    let tag = normalize_account_tag(account_tag).ok_or_else(invalid_input)?;
    let request = normalize_submission(&AppStoreVerifyRequest {
        transaction_id: None,
        original_transaction_id: Some(original_transaction_id),
    })?;
    let original_id = request
        .original_transaction_id
        .clone()
        .ok_or_else(invalid_input)?;
    let wipe_epoch = pending_wipe_epoch(data_dir);
    let Some(marker_id) = register_submission_marker(data_dir, &tag, &original_id) else {
        return Err(invalid_input());
    };
    let snapshot = match bridge.snapshot(original_id.clone()).await {
        Ok(ids) => {
            update_submission_marker_snapshot(data_dir, &tag, marker_id, Ok(ids.clone()));
            SubmitOwnedSnapshot::Ids(ids)
        }
        Err(_) => {
            crate::core::log_warn(
                "membership submit owned unfinished snapshot failed; using fallback",
            );
            update_submission_marker_snapshot(data_dir, &tag, marker_id, Err(()));
            SubmitOwnedSnapshot::Failed
        }
    };
    let outcome = bridge.submit(request).await;
    if let Err(error) = &outcome {
        if error.code == ErrorCode::MembershipConflict {
            let current_tag = bridge.current_account_tag();
            if record_conflict_hint_guarded(
                data_dir,
                Some(&tag),
                ConflictHintKind::Purchase,
                wipe_epoch,
                current_tag.as_deref(),
            )
            .is_err()
            {
                crate::core::log_warn("membership conflict hint write skipped or failed");
            }
        }
    }
    let finish_allowed = match &outcome {
        Ok(_) => true,
        Err(error) => matches!(
            error.code,
            ErrorCode::MembershipConflict | ErrorCode::InvalidInput
        ),
    };
    if finish_allowed {
        finish_and_discard_submit_owned(
            bridge,
            &tag,
            marker_id,
            &original_id,
            &snapshot,
        )
        .await;
    }
    outcome
}

/// Submit an already-owned original transaction chain directly through the
/// kernel membership endpoint. The marker is registered synchronously before
/// any await/HTTP call; only server success, permanent MEMBERSHIP_CONFLICT or
/// permanent INVALID_INPUT finishes the snapshot transactions.
pub(crate) async fn submit_owned(
    state: &crate::core::CoreState,
    data_dir: &Path,
    account_tag: &str,
    original_transaction_id: String,
) -> Result<MembershipStatus, CommandError> {
    let bridge = ProductionSubmitOwnedBridge { state };
    let result =
        run_submit_owned(&bridge, data_dir, account_tag, original_transaction_id).await;
    // Resuming unrelated pending entries after the unconditional cancel_replay
    // at marker registration: submitOwned's own chain remains suppressed.
    request_replay(state.clone());
    result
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

/// Local read-only StoreKit subscription audit. `sync` is true only for an
/// explicit user recheck; results contain no transaction ids in logs/Debug.
pub(crate) async fn subscription_audit(
    product_ids: Vec<String>,
    sync: bool,
) -> Result<SubscriptionAuditResult, CommandError> {
    let product_ids = validate_audit_product_ids(product_ids)?;
    imp::subscription_audit(&product_ids, sync).await
}

/// Drain verified transactions delivered by `Transaction.updates` (or
/// unfinished at launch). They are not finished here; each is finished after
/// its server submission outcome is recorded. Results are filtered through the
/// in-memory submission suppression markers.
pub async fn pending_transactions() -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
    let raw = imp::pending_transactions().await?;
    Ok(filter_pending_transactions(raw))
}

async fn finish_transaction_id(
    identifier: &str,
    kind: FinishTargetKind,
) -> Result<(), CommandError> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_TRANSACTION_ID_CHARS {
        return Err(invalid_input());
    }
    imp::finish(trimmed, kind).await
}

/// Presents the App Store system manage-subscriptions sheet via StoreKit 2.
pub async fn manage_subscriptions() -> Result<(), CommandError> {
    imp::manage_subscriptions().await
}

/// Starts the StoreKit `Transaction.updates` listener, wires its verified
/// update notification to the WebView event, and schedules replay of any
/// staged membership submissions (startup path).
pub fn install(state: crate::core::CoreState) {
    if let Some(app) = state.app_handle() {
        let _ = PURCHASES_APP.set(app);
    }
    let _ = PURCHASES_STATE.set(state.clone());
    imp::set_update_callback();
    imp::ensure_listener();
    request_replay(state);
}

#[cfg(target_os = "ios")]
mod imp {
    use std::ffi::{c_char, c_int, c_void, CStr, CString};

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
        fn keel_storekit_manage_subscriptions(callback: RawCallback, context: *mut c_void);
        fn keel_storekit_pending(callback: RawCallback, context: *mut c_void);
        fn keel_storekit_finish(
            identifier: *const c_char,
            target_kind: c_int,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_subscription_audit(
            product_ids: *const c_char,
            sync: c_int,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_unfinished_snapshot(
            original_transaction_id: *const c_char,
            callback: RawCallback,
            context: *mut c_void,
        );
        fn keel_storekit_discard_queued(
            identifiers: *const c_char,
            target_kind: c_int,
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
        let result = parse_purchase(&data)?;
        crate::log::log_line(&purchase_verification_log_line(&args.product_id, &result));
        Ok(result)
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

    pub(super) async fn manage_subscriptions() -> Result<(), CommandError> {
        bridge_call_with_timeout(
            |callback, context| {
                // SAFETY: no input pointers; Swift replies through the callback.
                unsafe { keel_storekit_manage_subscriptions(callback, context) };
            },
            BRIDGE_INTERACTIVE_TIMEOUT,
        )
        .await?;
        Ok(())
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

    pub(super) async fn finish(
        identifier: &str,
        kind: FinishTargetKind,
    ) -> Result<(), CommandError> {
        let identifier = c_string(identifier)?;
        let target_kind = kind.bridge_code();
        let data = bridge_call(move |callback, context| {
            // SAFETY: the C string stays alive until the extern call returns
            // and Swift copies it synchronously.
            unsafe {
                keel_storekit_finish(identifier.as_ptr(), target_kind, callback, context)
            };
        })
        .await?;
        parse_finish(&data)
    }

    pub(super) async fn subscription_audit(
        product_ids: &[String],
        sync: bool,
    ) -> Result<SubscriptionAuditResult, CommandError> {
        let joined = c_string(&product_ids.join(","))?;
        let sync_raw: c_int = i32::from(sync);
        let timeout = if sync {
            BRIDGE_INTERACTIVE_TIMEOUT
        } else {
            BRIDGE_CALL_TIMEOUT
        };
        let data = bridge_call_with_timeout(
            move |callback, context| {
                // SAFETY: `joined` stays alive until the extern call returns and
                // Swift copies the C string synchronously.
                unsafe {
                    keel_storekit_subscription_audit(
                        joined.as_ptr(),
                        sync_raw,
                        callback,
                        context,
                    )
                };
            },
            timeout,
        )
        .await?;
        parse_subscription_audit(&data)
    }

    pub(super) async fn unfinished_snapshot(
        original_transaction_id: &str,
    ) -> Result<Vec<String>, CommandError> {
        let original = c_string(original_transaction_id)?;
        let data = bridge_call(move |callback, context| {
            // SAFETY: the C string stays alive until the extern call returns
            // and Swift copies it synchronously.
            unsafe {
                keel_storekit_unfinished_snapshot(original.as_ptr(), callback, context)
            };
        })
        .await?;
        parse_unfinished_snapshot(&data)
    }

    pub(super) async fn discard_queued(
        identifiers: &str,
        kind: FinishTargetKind,
    ) -> Result<u64, CommandError> {
        let joined = c_string(identifiers)?;
        let target_kind = kind.bridge_code();
        let data = bridge_call(move |callback, context| {
            // SAFETY: the C string stays alive until the extern call returns
            // and Swift copies it synchronously.
            unsafe {
                keel_storekit_discard_queued(
                    joined.as_ptr(),
                    target_kind,
                    callback,
                    context,
                )
            };
        })
        .await?;
        parse_discard_queued(&data)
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

    pub(super) async fn manage_subscriptions() -> Result<(), CommandError> {
        Err(internal())
    }

    pub(super) async fn pending_transactions(
    ) -> Result<Vec<PendingPurchaseTransaction>, CommandError> {
        Err(internal())
    }

    pub(super) async fn finish(
        _identifier: &str,
        _kind: FinishTargetKind,
    ) -> Result<(), CommandError> {
        Err(internal())
    }

    pub(super) async fn subscription_audit(
        _product_ids: &[String],
        _sync: bool,
    ) -> Result<SubscriptionAuditResult, CommandError> {
        Err(internal())
    }

    pub(super) async fn unfinished_snapshot(
        _original_transaction_id: &str,
    ) -> Result<Vec<String>, CommandError> {
        Err(internal())
    }

    pub(super) async fn discard_queued(
        _identifiers: &str,
        _kind: FinishTargetKind,
    ) -> Result<u64, CommandError> {
        Err(internal())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use keel_session::messaging::membership::account_tag;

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
                product_id: None,
                is_upgraded: None,
                expiration_date: None,
                renewal_info: None,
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
        let enriched = parse_purchase(&serde_json::json!({
            "result": "purchased",
            "transactionId": "2000000123",
            "originalTransactionId": "1000000123",
            "productId": "keel.membership.annual",
            "isUpgraded": false,
            "expirationDate": 1_700_000_000_000i64,
            "renewalInfo": {
                "currentProductId": "keel.membership.annual",
                "autoRenewPreference": "keel.membership.quarterly",
                "willAutoRenew": true
            }
        }))
        .unwrap();
        assert_eq!(
            enriched,
            PurchaseResult::Purchased {
                transaction_id: "2000000123".to_owned(),
                original_transaction_id: "1000000123".to_owned(),
                product_id: Some("keel.membership.annual".to_owned()),
                is_upgraded: Some(false),
                expiration_date: Some(1_700_000_000_000i64),
                renewal_info: Some(PurchaseRenewalInfo {
                    current_product_id: Some("keel.membership.annual".to_owned()),
                    auto_renew_preference: Some("keel.membership.quarterly".to_owned()),
                    will_auto_renew: Some(true),
                }),
            }
        );
        assert_eq!(
            serde_json::to_value(&enriched).unwrap(),
            serde_json::json!({
                "result": "purchased",
                "transactionId": "2000000123",
                "originalTransactionId": "1000000123",
                "productId": "keel.membership.annual",
                "isUpgraded": false,
                "expirationDate": 1_700_000_000_000i64,
                "renewalInfo": {
                    "currentProductId": "keel.membership.annual",
                    "autoRenewPreference": "keel.membership.quarterly",
                    "willAutoRenew": true
                }
            })
        );
        // Unknown product ids and malformed optional fields stay unknown.
        let lenient = parse_purchase(&serde_json::json!({
            "result": "purchased",
            "transactionId": "2000000123",
            "originalTransactionId": "1000000123",
            "productId": "other.product",
            "isUpgraded": "yes",
            "expirationDate": 0,
            "renewalInfo": {
                "currentProductId": "other.product",
                "autoRenewPreference": 42,
                "willAutoRenew": "true"
            }
        }))
        .unwrap();
        assert_eq!(
            lenient,
            PurchaseResult::Purchased {
                transaction_id: "2000000123".to_owned(),
                original_transaction_id: "1000000123".to_owned(),
                product_id: None,
                is_upgraded: None,
                expiration_date: None,
                renewal_info: None,
            }
        );
        assert_eq!(
            parse_purchase(&serde_json::json!({
                "result": "purchased",
                "transactionId": "2000000123",
                "originalTransactionId": "1000000123",
                "renewalInfo": "unverified"
            }))
            .unwrap(),
            PurchaseResult::Purchased {
                transaction_id: "2000000123".to_owned(),
                original_transaction_id: "1000000123".to_owned(),
                product_id: None,
                is_upgraded: None,
                expiration_date: None,
                renewal_info: None,
            }
        );

        let flags = purchase_verification_flags("keel.membership.quarterly", &enriched);
        assert_eq!(
            flags,
            PurchaseVerificationFlags {
                product_known: true,
                product_matches_target: false,
                is_upgraded: Some(false),
                expiration_known: true,
                renewal_found: true,
                renewal_current_matches_target: false,
                renewal_preference_matches_target: true,
                will_auto_renew: Some(true),
            }
        );
        let log_line = purchase_verification_log_line("keel.membership.quarterly", &enriched);
        assert!(log_line.contains("stage=rust_purchase_verified result=purchased"));
        assert!(log_line.contains("product_matches_target=false"));
        assert!(log_line.contains("renewal_preference_is_target=true"));
        assert!(!log_line.contains("2000000123"));
        assert!(!log_line.contains("1000000123"));
        assert!(!log_line.contains("keel.membership"));
        assert_eq!(
            purchase_verification_flags("keel.membership.annual", &purchased),
            PurchaseVerificationFlags {
                product_known: false,
                product_matches_target: false,
                is_upgraded: None,
                expiration_known: false,
                renewal_found: false,
                renewal_current_matches_target: false,
                renewal_preference_matches_target: false,
                will_auto_renew: None,
            }
        );
        assert_eq!(
            purchase_verification_flags("keel.membership.annual", &PurchaseResult::Cancelled),
            PurchaseVerificationFlags {
                product_known: false,
                product_matches_target: false,
                is_upgraded: None,
                expiration_known: false,
                renewal_found: false,
                renewal_current_matches_target: false,
                renewal_preference_matches_target: false,
                will_auto_renew: None,
            }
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
        assert!(!restore.cancelled);
        assert_eq!(
            serde_json::to_value(&restore).unwrap(),
            serde_json::json!({
                "transactionIds": ["2", "1"],
                "originalTransactionIds": ["1"]
            })
        );
        let cancelled = parse_restore(&serde_json::json!({
            "transactionIds": [],
            "originalTransactionIds": [],
            "cancelled": true
        }))
        .unwrap();
        assert!(cancelled.cancelled);
        assert!(cancelled.transaction_ids.is_empty());
        assert!(cancelled.original_transaction_ids.is_empty());
        assert_eq!(
            serde_json::to_value(&cancelled).unwrap(),
            serde_json::json!({
                "transactionIds": [],
                "originalTransactionIds": [],
                "cancelled": true
            })
        );
        assert!(parse_restore(&serde_json::json!({})).is_err());
        assert_eq!(
            parse_restore(&serde_json::json!({
                "transactionIds": [],
                "originalTransactionIds": [],
                "cancelled": "yes"
            }))
            .unwrap_err()
            .code,
            ErrorCode::Internal
        );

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
            parse_envelope(r#"{"ok":false,"error":{"code":"no_active_scene"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::AppstoreUnavailable
        );
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"manage_failed"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::AppstoreUnavailable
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

    #[test]
    fn finish_target_uses_transaction_id_else_original_id() {
        let transaction = AppStoreVerifyRequest {
            transaction_id: Some(" tx-1 ".to_owned()),
            original_transaction_id: None,
        };
        assert_eq!(
            finish_target_id(&transaction),
            Some(("tx-1".to_owned(), FinishTargetKind::Transaction))
        );
        let original = AppStoreVerifyRequest {
            transaction_id: None,
            original_transaction_id: Some("orig-1".to_owned()),
        };
        assert_eq!(
            finish_target_id(&original),
            Some(("orig-1".to_owned(), FinishTargetKind::OriginalTransaction))
        );
        let both = AppStoreVerifyRequest {
            transaction_id: Some("tx-1".to_owned()),
            original_transaction_id: Some("orig-1".to_owned()),
        };
        assert_eq!(finish_target_id(&both), None);
        let blank = AppStoreVerifyRequest {
            transaction_id: Some("   ".to_owned()),
            original_transaction_id: None,
        };
        assert_eq!(finish_target_id(&blank), None);
        assert_eq!(FinishTargetKind::Transaction.bridge_code(), 0);
        assert_eq!(FinishTargetKind::OriginalTransaction.bridge_code(), 1);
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
                manage_subscriptions().await.unwrap_err().code,
                ErrorCode::Internal
            );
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

    #[test]
    fn manage_subscriptions_has_no_external_url_path() {
        let source = include_str!("purchases.rs");
        let legacy_url = format!(
            "{}{}",
            ["https://apps.apple", "com"].join("."),
            ["/account", "/subscriptions"].join("/")
        );
        let legacy_const = ["MANAGE", "SUBSCRIPTIONS", "URL"].join("_");
        let legacy_open = ["open_external", "url"].join("_");
        assert!(!source.contains(&legacy_url));
        assert!(!source.contains(&legacy_const));
        assert!(!source.contains(&legacy_open));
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

    fn test_tag(hex_char: char) -> String {
        hex_char.to_string().repeat(64)
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, bytes).unwrap();
    }

    fn retry_error(code: ErrorCode, retry_after_ms: Option<u64>) -> CommandError {
        CommandError {
            code,
            message: None,
            retry_after_ms,
        }
    }

    fn record_retryable(
        dir: &Path,
        req: &AppStoreVerifyRequest,
        tag: Option<&str>,
        context: Option<&PendingMembershipContext>,
        now_ms: u64,
        error: CommandError,
    ) -> Result<bool, CommandError> {
        let outcome: Result<(), CommandError> = Err(error);
        let update = record_submission_outcome(
            dir,
            req,
            PendingAttempt {
                account_tag: tag,
                context,
                now_ms,
                wipe_epoch: pending_wipe_epoch(&dir),
            },
            &outcome,
        )?;
        Ok(matches!(update, PendingStoreUpdate::Staged))
    }

    fn record_success(
        dir: &Path,
        req: &AppStoreVerifyRequest,
        tag: Option<&str>,
        now_ms: u64,
    ) -> Result<bool, CommandError> {
        let outcome: Result<(), CommandError> = Ok(());
        let update = record_submission_outcome(
            dir,
            req,
            PendingAttempt {
                account_tag: tag,
                context: None,
                now_ms,
                wipe_epoch: pending_wipe_epoch(&dir),
            },
            &outcome,
        )?;
        Ok(matches!(update, PendingStoreUpdate::Staged))
    }

    fn record_permanent(
        dir: &Path,
        req: &AppStoreVerifyRequest,
        tag: Option<&str>,
        now_ms: u64,
        code: ErrorCode,
    ) -> Result<PendingStoreUpdate, CommandError> {
        record_permanent_with_context(dir, req, tag, None, now_ms, code)
    }

    fn record_permanent_with_context(
        dir: &Path,
        req: &AppStoreVerifyRequest,
        tag: Option<&str>,
        context: Option<&PendingMembershipContext>,
        now_ms: u64,
        code: ErrorCode,
    ) -> Result<PendingStoreUpdate, CommandError> {
        let outcome: Result<(), CommandError> = Err(CommandError::new(code));
        record_submission_outcome(
            dir,
            req,
            PendingAttempt {
                account_tag: tag,
                context,
                now_ms,
                wipe_epoch: pending_wipe_epoch(dir),
            },
            &outcome,
        )
    }

    fn pending_context(origin: Option<PendingSubmissionOrigin>) -> PendingMembershipContext {
        PendingMembershipContext {
            kind: PendingMembershipKind::Restore,
            product_id: None,
            from_entitlement: None,
            origin,
        }
    }

    #[test]
    fn origin_contract_defaults_to_manual_and_is_not_persisted() {
        // Older union builds omit `origin`; missing/manual are equivalent.
        let legacy: PendingMembershipContext =
            serde_json::from_str(r#"{"kind":"restore"}"#).unwrap();
        assert_eq!(legacy.origin, None);
        assert_eq!(
            legacy.origin.unwrap_or_default(),
            PendingSubmissionOrigin::Manual
        );
        let auto: PendingMembershipContext =
            serde_json::from_str(r#"{"kind":"restore","origin":"auto"}"#).unwrap();
        assert_eq!(auto.origin, Some(PendingSubmissionOrigin::Auto));
        let manual: PendingMembershipContext =
            serde_json::from_str(r#"{"kind":"restore","origin":"manual"}"#).unwrap();
        assert_eq!(manual.origin, Some(PendingSubmissionOrigin::Manual));
        assert!(serde_json::from_str::<PendingMembershipContext>(
            r#"{"kind":"restore","origin":"other"}"#
        )
        .is_err());

        let omitted = serde_json::to_string(&legacy).unwrap();
        assert!(!omitted.contains("origin"));
        let with_origin = serde_json::to_string(&auto).unwrap();
        assert!(with_origin.contains("\"origin\":\"auto\""));

        let validated =
            validate_pending_context(Some(auto.clone())).unwrap().unwrap();
        assert_eq!(validated.origin, Some(PendingSubmissionOrigin::Auto));
    }

    #[test]
    fn auto_permanent_failure_clears_pending_without_retaining_last_error() {
        for code in [ErrorCode::InvalidInput, ErrorCode::MembershipConflict] {
            let dir = temp_data_dir(&format!("auto-permanent-{code:?}"));
            let tag = test_tag('a');
            let tx = request(Some("tx-auto-409"), None);
            let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));
            let now = SystemClock::new().now_ms();

            // Auto failure with no staged entry: INVALID_INPUT stays a no-op;
            // MEMBERSHIP_CONFLICT writes only the per-account conflict hint.
            let first = record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                Some(&auto_ctx),
                now,
                code,
            )
            .unwrap();
            if code == ErrorCode::MembershipConflict {
                assert_eq!(first, PendingStoreUpdate::Cleared);
            } else {
                assert_eq!(first, PendingStoreUpdate::Unchanged);
            }
            let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
            assert!(!summary.pending);
            assert_eq!(summary.last_error, None);
            if code == ErrorCode::MembershipConflict {
                assert_eq!(
                    summary.conflict_hint,
                    Some(PendingMembershipConflictHint {
                        kind: ConflictHintKind::Restore,
                        at: now,
                    })
                );
            } else {
                assert_eq!(summary.conflict_hint, None);
            }

            // Auto retryable staging followed by a permanent failure clears
            // the entry and still finishes the transaction, with no retained
            // lastError.
            assert!(record_retryable(
                &dir,
                &tx,
                Some(&tag),
                Some(&auto_ctx),
                now + 1,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap());
            assert_eq!(pending_list_at(&dir, now + 1).unwrap().len(), 1);
            let record = record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                Some(&auto_ctx),
                now + 2,
                code,
            )
            .unwrap();
            assert_eq!(record, PendingStoreUpdate::Cleared);
            assert!(pending_list_at(&dir, now + 2).unwrap().is_empty());
            let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
            assert!(!summary.pending);
            assert_eq!(summary.count, 0);
            assert_eq!(summary.last_error, None);
            if code == ErrorCode::MembershipConflict {
                assert_eq!(
                    summary.conflict_hint,
                    Some(PendingMembershipConflictHint {
                        kind: ConflictHintKind::Restore,
                        at: now + 2,
                    })
                );
            }
            let raw = std::fs::read_to_string(pending_path(&dir)).unwrap();
            assert!(!raw.contains("lastErrors"));
            assert!(!raw.contains("MEMBERSHIP_CONFLICT"));
            assert!(!raw.contains("INVALID_INPUT"));
            assert!(!raw.contains("tx-auto-409"));
            if code == ErrorCode::MembershipConflict {
                assert!(raw.contains("conflictHints"));
            } else {
                assert!(!raw.contains("conflictHints"));
            }
            let outcome: Result<(), CommandError> = Err(CommandError::new(code));
            assert!(should_finish_submission(&outcome, &Ok(record)));
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn auto_failure_leaves_other_account_last_error_and_clears_legacy_residual() {
        let dir = temp_data_dir("auto-error-isolation");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));
        let now = SystemClock::new().now_ms();

        // B's manual 409 writes only B's hint (never lastErrors); A's auto
        // 409 writes A's hint without touching B's bucket.
        assert_eq!(
            record_permanent(
                &dir,
                &request(Some("tx-b"), None),
                Some(&tag_b),
                now,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &request(Some("tx-a"), None),
                Some(&tag_a),
                Some(&auto_ctx),
                now + 1,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(summary_b.last_error, None);
        assert_eq!(
            summary_b.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Unknown,
                at: now,
            })
        );
        let summary_a = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(summary_a.last_error, None);
        assert_eq!(
            summary_a.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Restore,
                at: now + 1,
            })
        );

        // A legacy residual INVALID_INPUT lastError is cleared by
        // clear_last_error without touching B's conflict hint.
        assert_eq!(
            record_permanent(
                &dir,
                &request(Some("tx-b-invalid"), None),
                Some(&tag_b),
                now + 2,
                ErrorCode::InvalidInput,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_b))
                .unwrap()
                .last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        clear_last_error(&dir, Some(&tag_b)).unwrap();
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(summary_b.last_error, None);
        assert_eq!(
            summary_b.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Unknown,
                at: now,
            })
        );

        // An auto failure with no new conflict state never writes lastErrors.
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &request(Some("tx-b"), None),
                Some(&tag_b),
                Some(&auto_ctx),
                now + 3,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(summary_b.last_error, None);
        assert_eq!(
            summary_b.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Restore,
                at: now + 3,
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manual_and_legacy_permanent_failures_still_retain_last_error() {
        for (origin, label) in [
            (Some(PendingSubmissionOrigin::Manual), "manual"),
            (None, "legacy-omitted"),
        ] {
            let dir = temp_data_dir(&format!("manual-last-error-{label}"));
            let tag = test_tag('a');
            let tx = request(Some("tx-manual-409"), None);
            let ctx = pending_context(origin);
            let now = SystemClock::new().now_ms();
            assert!(record_retryable(
                &dir,
                &tx,
                Some(&tag),
                Some(&ctx),
                now,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap());
            assert_eq!(
                record_permanent_with_context(
                    &dir,
                    &tx,
                    Some(&tag),
                    Some(&ctx),
                    now + 1,
                    ErrorCode::MembershipConflict,
                )
                .unwrap(),
                PendingStoreUpdate::Cleared
            );
            assert!(pending_list_at(&dir, now + 1).unwrap().is_empty());
            let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
            assert!(!summary.pending);
            assert_eq!(summary.last_error, None);
            assert_eq!(
                summary.conflict_hint,
                Some(PendingMembershipConflictHint {
                    kind: ConflictHintKind::Restore,
                    at: now + 1,
                })
            );
            let raw: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap())
                    .unwrap();
            assert!(raw.get("lastErrors").is_none());
            assert!(raw.get("conflictHints").is_some());

            // INVALID_INPUT still retains the existing lastError behavior.
            assert_eq!(
                record_permanent_with_context(
                    &dir,
                    &tx,
                    Some(&tag),
                    Some(&ctx),
                    now + 2,
                    ErrorCode::InvalidInput,
                )
                .unwrap(),
                PendingStoreUpdate::Cleared
            );
            let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
            assert_eq!(
                summary.last_error,
                Some(PendingMembershipLastError::InvalidInput)
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn auto_success_and_retryable_paths_do_not_regress() {
        let dir = temp_data_dir("auto-success-retry");
        let tag = test_tag('a');
        let tx = request(Some("tx-auto"), None);
        let origin_key = submission_origin_key(&tag, &tx).unwrap();
        let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&auto_ctx),
            1_000,
            retry_error(ErrorCode::RateLimited, Some(60_000)),
        )
        .unwrap());
        let items = pending_list_for_account(&dir, &tag, 1_000).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].entry.retry_after_ms, 60_000);
        assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Auto));
        let replay_ctx =
            replay_context_for_origin(&items[0].entry, items[0].origin).unwrap();
        assert_eq!(replay_ctx.origin, Some(PendingSubmissionOrigin::Auto));
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert_eq!(raw["origins"][&origin_key], "auto");
        assert!(raw["entries"][0].get("origin").is_none());

        // A later retryable auto replay updates the floor without adding an
        // error and keeps the persisted auto origin.
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&replay_ctx),
            2_000,
            retry_error(ErrorCode::RateLimited, Some(90_000)),
        )
        .unwrap());
        let items = pending_list_for_account(&dir, &tag, 2_000).unwrap();
        assert_eq!(items[0].entry.retry_after_ms, 90_000);
        assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Auto));
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag))
                .unwrap()
                .last_error,
            None
        );

        // Success clears both the entry and its persisted origin.
        assert_eq!(
            record_success(&dir, &tx, Some(&tag), 3_000).unwrap(),
            false
        );
        assert!(pending_list_at(&dir, 3_000).unwrap().is_empty());
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("origins").is_none());
        assert!(pending_list_for_account(&dir, &tag, 3_000).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replay_context_preserves_auto_origin_only_for_auto_staged_entries() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("replay-origin");
        let tag = test_tag('a');
        let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));
        let manual_ctx = pending_context(Some(PendingSubmissionOrigin::Manual));
        let auto_tx = request(Some("tx-auto"), None);
        let manual_tx = request(Some("tx-manual"), None);
        assert!(record_retryable(
            &dir,
            &auto_tx,
            Some(&tag),
            Some(&auto_ctx),
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert!(record_retryable(
            &dir,
            &manual_tx,
            Some(&tag),
            Some(&manual_ctx),
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        let items = pending_list_for_account(&dir, &tag, 1_000).unwrap();
        let auto_item = items
            .iter()
            .find(|item| item.entry.transaction_id.as_deref() == Some("tx-auto"))
            .unwrap();
        let manual_item = items
            .iter()
            .find(|item| item.entry.transaction_id.as_deref() == Some("tx-manual"))
            .unwrap();
        assert_eq!(auto_item.origin, Some(PendingSubmissionOrigin::Auto));
        assert_eq!(manual_item.origin, Some(PendingSubmissionOrigin::Manual));
        let replay_ctx =
            replay_context_for_origin(&auto_item.entry, auto_item.origin).unwrap();
        assert_eq!(replay_ctx.origin, Some(PendingSubmissionOrigin::Auto));
        assert!(replay_context_for_origin(&manual_item.entry, manual_item.origin).is_none());

        // Replaying the auto entry into a permanent 409 writes only the
        // conflict hint (no lastError) and removes its persisted origin.
        let now = SystemClock::new().now_ms();
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &auto_tx,
                Some(&tag),
                Some(&replay_ctx),
                now,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(
            summary.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Restore,
                at: now,
            })
        );
        let raw = std::fs::read_to_string(pending_path(&dir)).unwrap();
        assert!(!raw.contains(&submission_origin_key(&tag, &auto_tx).unwrap()));
        assert!(raw.contains(&submission_origin_key(&tag, &manual_tx).unwrap()));

        // A manual replay overwrites only the hint (kind unknown) and its
        // origin is removed; lastErrors stays absent.
        let manual_replay =
            replay_context_for_origin(&manual_item.entry, manual_item.origin);
        assert!(manual_replay.is_none());
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &manual_tx,
                Some(&tag),
                manual_replay.as_ref(),
                now + 1,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(
            summary.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Unknown,
                at: now + 1,
            })
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("origins").is_none());
        clear_pending_store(&dir).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persisted_auto_origin_survives_restart_for_replay_permanent_failures() {
        for code in [ErrorCode::InvalidInput, ErrorCode::MembershipConflict] {
            let dir = temp_data_dir(&format!("restart-origin-{code:?}"));
            let tag = test_tag('a');
            let tx = request(Some("tx-restart"), None);
            let key = submission_origin_key(&tag, &tx).unwrap();
            let entry = PendingMembershipEntry {
                kind: PendingMembershipKind::Restore,
                transaction_id: Some("tx-restart".to_owned()),
                original_transaction_id: None,
                account_tag: Some(tag.clone()),
                started_at: 1_000,
                product_id: None,
                from_entitlement: None,
                last_attempt_at: 1_000,
                retry_after_ms: 0,
            };
            let mut origins = HashMap::new();
            origins.insert(key.clone(), PendingSubmissionOrigin::Auto);
            write_file(
                &pending_path(&dir),
                &serde_json::to_vec(&PendingStoreFile {
                    version: 1,
                    entries: vec![entry],
                    last_errors: HashMap::new(),
                    origins,
                    conflict_hints: HashMap::new(),
                })
                .unwrap(),
            );

            // Fresh load (no in-memory marker) snapshots auto from the store.
            let items = pending_list_for_account(&dir, &tag, 2_000).unwrap();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Auto));
            let replay_ctx =
                replay_context_for_origin(&items[0].entry, items[0].origin).unwrap();
            assert_eq!(replay_ctx.origin, Some(PendingSubmissionOrigin::Auto));

            assert_eq!(
                record_permanent_with_context(
                    &dir,
                    &tx,
                    Some(&tag),
                    Some(&replay_ctx),
                    2_000,
                    code,
                )
                .unwrap(),
                PendingStoreUpdate::Cleared
            );
            assert!(pending_list_at(&dir, 2_000).unwrap().is_empty());
            let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
            assert!(!summary.pending);
            assert_eq!(summary.last_error, None);
            let raw: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap())
                    .unwrap();
            assert!(raw.get("lastErrors").is_none());
            assert!(raw.get("origins").is_none());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn legacy_store_without_origins_keeps_manual_replay_last_error() {
        let dir = temp_data_dir("legacy-origin");
        let tag = test_tag('a');
        // 0.3.37-shaped v1 JSON: no origins map, no entry origin field.
        let legacy = format!(
            r#"{{"version":1,"entries":[{{"kind":"restore","transactionId":"tx-old","accountTag":"{tag}","startedAt":1000}}]}}"#
        );
        write_file(&pending_path(&dir), legacy.as_bytes());
        let tx = request(Some("tx-old"), None);
        let items = pending_list_for_account(&dir, &tag, 2_000).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].origin, None);
        let replay_ctx = replay_context_for_origin(&items[0].entry, items[0].origin);
        assert!(replay_ctx.is_none());

        let now = SystemClock::new().now_ms();
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                replay_ctx.as_ref(),
                now,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert!(pending_list_at(&dir, now).unwrap().is_empty());
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(
            summary.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Unknown,
                at: now,
            })
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("lastErrors").is_none());
        assert_eq!(raw["conflictHints"][&tag]["kind"], "unknown");
        assert!(raw.get("origins").is_none());
        assert!(!raw.to_string().contains("tx-old"));

        // Unknown top-level keys are ignored by both old and new parsers.
        let unknown = format!(
            r#"{{"version":1,"entries":[],"origins":{{}},"futureTopLevel":true}}"#
        );
        assert!(matches!(
            parse_pending_text(&unknown, 1).unwrap(),
            PendingParse::V1 { .. }
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_replay_after_direct_auto_clear_uses_snapshot_origin_without_last_error() {
        let dir = temp_data_dir("auto-race");
        let tag = test_tag('a');
        let tx = request(Some("tx-race"), None);
        let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&auto_ctx),
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        // Replay snapshots the item+origin before its await.
        let items = pending_list_for_account(&dir, &tag, 1_500).unwrap();
        assert_eq!(items.len(), 1);
        let replay_ctx =
            replay_context_for_origin(&items[0].entry, items[0].origin).unwrap();
        assert_eq!(replay_ctx.origin, Some(PendingSubmissionOrigin::Auto));

        // Direct auto submission records the same 409 first and clears the
        // entry/origin while writing the hint; the replay then gets the
        // cached 409 and refreshes the same hint bucket (no lastError).
        let now = SystemClock::new().now_ms();
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                Some(&auto_ctx),
                now,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert!(pending_list_at(&dir, now).unwrap().is_empty());
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                Some(&replay_ctx),
                now,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Unchanged
        );
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(
            summary.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Restore,
                at: now,
            })
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("lastErrors").is_none());
        assert!(raw.get("origins").is_none());
        assert!(raw.get("conflictHints").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn origins_are_cleaned_on_terminal_paths_quarantine_and_orphan_load() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("origin-cleanup");
        let tag = test_tag('a');
        let tx = request(Some("tx-clean"), None);
        let key = submission_origin_key(&tag, &tx).unwrap();
        let auto_ctx = pending_context(Some(PendingSubmissionOrigin::Auto));

        // Success removes the origin map.
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&auto_ctx),
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert!(std::fs::read_to_string(pending_path(&dir)).unwrap().contains("\"origins\""));
        assert!(!record_success(&dir, &tx, Some(&tag), 2_000).unwrap());
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("origins").is_none());

        // Manual permanent failure removes the origin map too.
        let manual_ctx = pending_context(Some(PendingSubmissionOrigin::Manual));
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&manual_ctx),
            2_500,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &tx,
                Some(&tag),
                Some(&manual_ctx),
                3_000,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("origins").is_none());

        // Full wipe removes the file (and origins).
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&auto_ctx),
            3_500,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        clear_pending_store(&dir).unwrap();
        assert!(!pending_path(&dir).exists());

        // Corrupt quarantine rebuilds an empty store with no origins.
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag),
            Some(&auto_ctx),
            4_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        write_file(&pending_path(&dir), b"not json");
        assert!(pending_list_at(&dir, 4_500).unwrap().is_empty());
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("origins").is_none());
        assert!(raw.get("lastErrors").is_none());

        // Orphan origins (and invalid values) are removed on load while the
        // valid entry's origin survives; the rewritten store drops orphans.
        let entry = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("tx-clean".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag.clone()),
            started_at: 5_000,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: 5_000,
            retry_after_ms: 0,
        };
        let mut origins = HashMap::new();
        origins.insert(key.clone(), PendingSubmissionOrigin::Auto);
        origins.insert("orphan-key".to_owned(), PendingSubmissionOrigin::Auto);
        origins.insert(format!("{tag}:tx:missing"), PendingSubmissionOrigin::Manual);
        write_file(
            &pending_path(&dir),
            &serde_json::to_vec(&PendingStoreFile {
                version: 1,
                entries: vec![entry],
                last_errors: HashMap::new(),
                origins,
                conflict_hints: HashMap::new(),
            })
            .unwrap(),
        );
        let items = pending_list_for_account(&dir, &tag, 5_000).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Auto));
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        let raw_origins = raw["origins"].as_object().unwrap();
        assert_eq!(raw_origins.len(), 1);
        assert_eq!(raw_origins.get(&key).and_then(|v| v.as_str()), Some("auto"));

        // Invalid origin values are dropped and counted by the parser.
        let invalid = format!(
            r#"{{"version":1,"entries":[],"origins":{{"{key}":"bogus","":"auto"}}}}"#
        );
        match parse_pending_text(&invalid, 1).unwrap() {
            PendingParse::V1 {
                origins, dropped, ..
            } => {
                assert!(origins.is_empty());
                assert_eq!(dropped, 2);
            }
            _ => panic!("expected v1 parse"),
        }
        let _ = std::fs::remove_dir_all(&dir);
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
    fn account_tag_is_canonical_sha256_hex() {
        let lower = account_tag("0xAbCdEf");
        let upper = account_tag("0xABCDEF");
        assert_eq!(lower, upper);
        assert_eq!(lower.len(), 64);
        assert!(lower.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(
            account_tag("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn v0_migration_keeps_valid_ids_inert_and_drops_old_or_invalid_keys() {
        let dir = temp_data_dir("v0-migration");
        let path = pending_path(&dir);
        let v0 = r#"[
            {"transactionId":" 200 "},
            {"originalTransactionId":"100"},
            {"transactionId":"300","originalTransactionId":"400"},
            {"transactionId":""},
            {"transaction_id":"daf-old-1"},
            {"original_transaction_id":"daf-old-2"},
            {"transactionId":"500","extra":true},
            "not-an-object"
        ]"#;
        write_file(&path, v0.as_bytes());
        let parsed = parse_pending_text(v0, 777).unwrap();
        match parsed {
            PendingParse::V0 { entries, dropped } => {
                assert_eq!(dropped, 6, "invalid/DAF/overflow items are counted");
                assert_eq!(entries.len(), 2);
                assert!(entries.iter().all(|entry| entry.account_tag.is_none()));
                assert!(entries.iter().all(|entry| entry.started_at == 777));
                assert_eq!(entries[0].kind, PendingMembershipKind::Purchase);
                assert_eq!(entries[1].kind, PendingMembershipKind::Restore);
            }
            _ => panic!("expected v0 parse"),
        }

        let entries = pending_list_at(&dir, 777).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].transaction_id.as_deref(), Some("200"));
        assert_eq!(entries[1].original_transaction_id.as_deref(), Some("100"));
        assert!(entries.iter().all(|entry| entry.account_tag.is_none()));
        let rewritten: PendingStoreFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(rewritten.version, 1);
        assert_eq!(rewritten.entries.len(), 2);

        // Ownerless v0 entries are inert: never summarized or removed by a
        // different account's submission outcome.
        let tag_a = test_tag('a');
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(!summary.pending);
        assert_eq!(summary.count, 0);
        assert!(pending_list_for_account(&dir, &tag_a, 1_000).unwrap().is_empty());
        assert!(!record_success(&dir, &request(Some("200"), None), Some(&tag_a), 1_000).unwrap());
        // A submission without a logged-in account neither stages an unowned
        // entry nor touches the inert v0 entries.
        assert!(!record_retryable(
            &dir,
            &request(Some("200"), None),
            None,
            None,
            1_000,
            retry_error(ErrorCode::Network, None),
        )
        .unwrap());
        assert!(!record_success(&dir, &request(Some("200"), None), None, 1_000).unwrap());
        let entries = pending_list_at(&dir, 1_000).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|entry| entry.account_tag.is_none()));
        assert!(entries.iter().all(|entry| entry.last_attempt_at == 0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_store_is_quarantined_and_rebuilt_empty_v1() {
        let dir = temp_data_dir("corrupt-quarantine");
        let path = pending_path(&dir);
        let quarantine = pending_quarantine_path(&dir);
        write_file(&path, b"not json");
        assert!(pending_list_at(&dir, 100).unwrap().is_empty());
        assert_eq!(std::fs::read(&quarantine).unwrap(), b"not json");
        let rebuilt: PendingStoreFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(rebuilt.version, 1);
        assert!(rebuilt.entries.is_empty());

        // A second corrupt file replaces the quarantine; valid v1 entries are
        // preserved while malformed v1 items are dropped and counted.
        write_file(&path, br#"{"version":1,"entries":"bad"}"#);
        assert!(pending_list_at(&dir, 200).unwrap().is_empty());
        assert_eq!(
            std::fs::read(&quarantine).unwrap(),
            br#"{"version":1,"entries":"bad"}"#
        );

        write_file(
            &path,
            br#"{"version":1,"entries":[
                {"kind":"purchase","transactionId":"keep","accountTag":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","startedAt":1},
                {"kind":"purchase","transactionId":"bad-product","productId":"other.product"},
                {"kind":"purchase","transactionId":"bad-tag","accountTag":"short"},
                {"kind":"restore","originalTransactionId":"keep-orig","accountTag":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
            ]}"#,
        );
        let entries = pending_list_at(&dir, 300).unwrap();
        assert_eq!(entries.len(), 2);
        let cleaned: PendingStoreFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(cleaned.entries.len(), 2);

        // A future/unknown schema is not destroyed; loading fails closed.
        write_file(&path, br#"{"version":2,"entries":[]}"#);
        assert_eq!(
            pending_list_at(&dir, 400).unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"version\":2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_context_is_validated_and_persisted_without_server_fields() {
        let dir = temp_data_dir("context");
        let tag_a = test_tag('a');
        let ctx = PendingMembershipContext {
            kind: PendingMembershipKind::Switch,
            product_id: Some(" keel.membership.annual ".to_owned()),
            from_entitlement: Some(FromEntitlement::Plus),
            origin: None,
        };
        let validated = validate_pending_context(Some(ctx.clone())).unwrap().unwrap();
        assert_eq!(validated.product_id.as_deref(), Some("keel.membership.annual"));
        for bad in [
            PendingMembershipContext {
                kind: PendingMembershipKind::Purchase,
                product_id: Some("".to_owned()),
                from_entitlement: None,
                origin: None,
            },
            PendingMembershipContext {
                kind: PendingMembershipKind::Purchase,
                product_id: Some("other.product".to_owned()),
                from_entitlement: None,
                origin: None,
            },
        ] {
            assert_eq!(
                validate_pending_context(Some(bad)).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }

        let err = retry_error(ErrorCode::Network, None);
        assert!(record_retryable(
            &dir,
            &request(Some("tx-secret-200"), None),
            Some(&tag_a),
            Some(&ctx),
            1_000,
            err.clone(),
        )
        .unwrap());
        let entries = pending_list_at(&dir, 1_000).unwrap();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry.kind, PendingMembershipKind::Switch);
        assert_eq!(entry.product_id.as_deref(), Some("keel.membership.annual"));
        assert_eq!(entry.from_entitlement, Some(FromEntitlement::Plus));
        assert_eq!(entry.account_tag.as_deref(), Some(tag_a.as_str()));
        assert_eq!(entry.started_at, 1_000);
        assert_eq!(entry.last_attempt_at, 1_000);

        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert_eq!(raw["version"], 1);
        assert_eq!(raw["entries"][0]["kind"], "switch");
        assert_eq!(raw["entries"][0]["productId"], "keel.membership.annual");
        assert_eq!(raw["entries"][0]["fromEntitlement"], "plus");
        assert_eq!(raw["entries"][0]["startedAt"], 1_000);
        assert_eq!(raw["entries"][0]["lastAttemptAt"], 1_000);
        assert_eq!(raw["entries"][0]["retryAfterMs"], 0);
        assert_eq!(raw["entries"][0]["transactionId"], "tx-secret-200");
        assert!(raw["entries"][0].get("originalTransactionId").is_none());
        // Origin is local metadata only and is never persisted in the entry.
        assert!(raw["entries"][0].get("origin").is_none());

        // Without context the kind is inferred from the id shape.
        assert!(record_retryable(
            &dir,
            &request(None, Some("orig-300")),
            Some(&tag_a),
            None,
            2_000,
            err.clone(),
        )
        .unwrap());
        let entries = pending_list_at(&dir, 2_000).unwrap();
        let inferred = entries
            .iter()
            .find(|entry| entry.original_transaction_id.as_deref() == Some("orig-300"))
            .unwrap();
        assert_eq!(inferred.kind, PendingMembershipKind::Restore);
        assert_eq!(inferred.product_id, None);
        assert_eq!(inferred.from_entitlement, None);

        // Context validation applies to record as well; bad tag/request fail.
        let bad_ctx = PendingMembershipContext {
            kind: PendingMembershipKind::Purchase,
            product_id: Some("other.product".to_owned()),
            from_entitlement: None,
            origin: None,
        };
        assert_eq!(
            record_retryable(
                &dir,
                &request(Some("tx-bad"), None),
                Some(&tag_a),
                Some(&bad_ctx),
                3_000,
                err.clone(),
            )
            .unwrap_err()
            .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            record_retryable(
                &dir,
                &request(Some("tx-bad"), None),
                Some("short"),
                None,
                3_000,
                err.clone(),
            )
            .unwrap_err()
            .code,
            ErrorCode::InvalidInput
        );
        for bad in [
            request(None, None),
            request(Some(""), None),
            request(Some("1"), Some("2")),
            request(Some(&"a".repeat(MAX_TRANSACTION_ID_CHARS + 1)), None),
        ] {
            assert_eq!(
                record_retryable(&dir, &bad, Some(&tag_a), None, 3_000, err.clone())
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput
            );
        }

        // A retryable retry with new context updates metadata but keeps the
        // original startedAt.
        let retry_ctx = PendingMembershipContext {
            kind: PendingMembershipKind::Purchase,
            product_id: Some("keel.membership.quarterly".to_owned()),
            from_entitlement: Some(FromEntitlement::Free),
            origin: None,
        };
        assert!(record_retryable(
            &dir,
            &request(Some("tx-secret-200"), None),
            Some(&tag_a),
            Some(&retry_ctx),
            4_000,
            err,
        )
        .unwrap());
        let entries = pending_list_at(&dir, 4_000).unwrap();
        let updated = entries
            .iter()
            .find(|entry| entry.transaction_id.as_deref() == Some("tx-secret-200"))
            .unwrap();
        assert_eq!(updated.kind, PendingMembershipKind::Purchase);
        assert_eq!(updated.product_id.as_deref(), Some("keel.membership.quarterly"));
        assert_eq!(updated.from_entitlement, Some(FromEntitlement::Free));
        assert_eq!(updated.started_at, 1_000);
        assert_eq!(updated.last_attempt_at, 4_000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retry_after_and_last_attempt_persist_and_stale_floor_clears() {
        let dir = temp_data_dir("retry-persist");
        let tag_a = test_tag('a');
        let tx = request(Some("tx-retry"), None);
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag_a),
            None,
            1_000,
            retry_error(ErrorCode::AppstoreUnavailable, Some(60_000)),
        )
        .unwrap());
        let entry = pending_list_at(&dir, 1_000).unwrap().remove(0);
        assert_eq!(entry.last_attempt_at, 1_000);
        assert_eq!(entry.retry_after_ms, 60_000);

        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag_a),
            None,
            2_000,
            retry_error(ErrorCode::RateLimited, Some(90_000)),
        )
        .unwrap());
        let entry = pending_list_at(&dir, 2_000).unwrap().remove(0);
        assert_eq!(entry.last_attempt_at, 2_000);
        assert_eq!(entry.retry_after_ms, 90_000);

        // A later error without retryAfterMs clears the stale floor.
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag_a),
            None,
            3_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        let entry = pending_list_at(&dir, 3_000).unwrap().remove(0);
        assert_eq!(entry.last_attempt_at, 3_000);
        assert_eq!(entry.retry_after_ms, 0);

        // A 429 without a transport retryAfterMs persists the default cooldown.
        assert!(record_retryable(
            &dir,
            &tx,
            Some(&tag_a),
            None,
            4_000,
            CommandError::new(ErrorCode::RateLimited),
        )
        .unwrap());
        let entry = pending_list_at(&dir, 4_000).unwrap().remove(0);
        assert_eq!(entry.last_attempt_at, 4_000);
        assert_eq!(entry.retry_after_ms, DEFAULT_RATE_LIMIT_COOLDOWN_MS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retry_wait_is_max_of_strategy_and_retry_floor_with_cold_start_remaining() {
        assert_eq!(pending_retry_delay_ms(0), 5_000);
        assert_eq!(pending_retry_delay_ms(1), 15_000);
        assert_eq!(pending_retry_delay_ms(2), 30_000);
        assert_eq!(pending_retry_delay_ms(3), 60_000);
        assert_eq!(pending_retry_delay_ms(4), 120_000);
        assert_eq!(pending_retry_delay_ms(5), 300_000);
        assert_eq!(pending_retry_delay_ms(6), 300_000);
        assert_eq!(pending_retry_delay_ms(u32::MAX), 300_000);

        let mut entry = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("tx".to_owned()),
            original_transaction_id: None,
            account_tag: Some(test_tag('a')),
            started_at: 1_000,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: 1_000,
            retry_after_ms: 60_000,
        };
        assert_eq!(pending_remaining_retry_ms(&entry, 1_000), 60_000);
        assert_eq!(pending_remaining_retry_ms(&entry, 11_000), 50_000);
        assert_eq!(pending_remaining_retry_ms(&entry, 61_000), 0);
        assert_eq!(pending_remaining_retry_ms(&entry, 500), 60_000);
        entry.retry_after_ms = 0;
        assert_eq!(pending_remaining_retry_ms(&entry, 1_000), 0);

        // Strategy rhythm and server floor (503 60s / 429 values, no cap).
        assert_eq!(pending_replay_wait_ms(0, 0, false, None, true), 5_000);
        assert_eq!(pending_replay_wait_ms(1, 0, false, None, true), 15_000);
        assert_eq!(pending_replay_wait_ms(5, 0, false, None, true), 300_000);
        assert_eq!(pending_replay_wait_ms(0, 60_000, false, None, true), 60_000);
        assert_eq!(pending_replay_wait_ms(5, 700_000, false, None, true), 700_000);
        // Cold start: remaining = 60000 - (11000 - 1000) = 50000.
        let remaining = pending_remaining_retry_ms(
            &PendingMembershipEntry {
                last_attempt_at: 1_000,
                retry_after_ms: 60_000,
                ..entry.clone()
            },
            11_000,
        );
        assert_eq!(pending_replay_wait_ms(0, remaining, false, None, true), 50_000);
        // A floor re-wait after the strategy tier was already served must not
        // stack the 300 s strategy delay again.
        assert_eq!(pending_replay_wait_ms(5, 1, false, None, false), 1);
        assert_eq!(pending_replay_wait_ms(0, 10_000, false, None, false), 10_000);
        // Event trigger skips the strategy tier, keeps the retry floor and a
        // 2 s minimum interval since the last pass.
        assert_eq!(pending_replay_wait_ms(5, 0, true, None, true), 0);
        assert_eq!(pending_replay_wait_ms(5, 0, true, Some(0), true), 2_000);
        assert_eq!(pending_replay_wait_ms(5, 0, true, Some(1_999), true), 1);
        assert_eq!(pending_replay_wait_ms(5, 0, true, Some(2_000), true), 0);
        assert_eq!(pending_replay_wait_ms(5, 60_000, true, Some(0), true), 60_000);

        // Multiple entries with different floors: wait for the earliest due
        // floor and submit only entries whose own floor has expired.
        let mut second = entry.clone();
        second.transaction_id = Some("tx-2".to_owned());
        second.last_attempt_at = 1_000;
        second.retry_after_ms = 60_000;
        entry.last_attempt_at = 1_000;
        entry.retry_after_ms = 10_000;
        let entries = vec![entry.clone(), second];
        assert_eq!(pending_min_remaining_retry_ms(&entries, 1_000), 10_000);
        assert!(due_pending_entries(entries.clone(), 1_000).is_empty());
        let at_ten = due_pending_entries(entries.clone(), 11_000);
        assert_eq!(at_ten.len(), 1);
        assert_eq!(at_ten[0].transaction_id.as_deref(), Some("tx"));
        let at_sixty = due_pending_entries(entries, 61_000);
        assert_eq!(at_sixty.len(), 2);
    }

    #[test]
    fn pending_summary_filters_by_account_is_read_only_and_omits_ids() {
        let dir = temp_data_dir("summary");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let now_ms = SystemClock::new().now_ms();
        let entry_a1 = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("tx-secret-200".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag_a.clone()),
            started_at: 100,
            product_id: Some("keel.membership.annual".to_owned()),
            from_entitlement: Some(FromEntitlement::Free),
            last_attempt_at: now_ms,
            retry_after_ms: 60_000,
        };
        let entry_a2 = PendingMembershipEntry {
            kind: PendingMembershipKind::Restore,
            transaction_id: None,
            original_transaction_id: Some("orig-secret-100".to_owned()),
            account_tag: Some(tag_a.clone()),
            started_at: 200,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: now_ms,
            retry_after_ms: 90_000,
        };
        let entry_b = PendingMembershipEntry {
            kind: PendingMembershipKind::Switch,
            transaction_id: Some("tx-b-secret".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag_b.clone()),
            started_at: 50,
            product_id: Some("keel.membership.quarterly".to_owned()),
            from_entitlement: Some(FromEntitlement::Plus),
            last_attempt_at: now_ms,
            retry_after_ms: 0,
        };
        write_file(
            &pending_path(&dir),
            &serde_json::to_vec(&PendingStoreFile {
                version: 1,
                entries: vec![entry_a1.clone(), entry_a2.clone(), entry_b.clone()],
                last_errors: HashMap::new(),
                origins: HashMap::new(),
                conflict_hints: HashMap::new(),
            })
            .unwrap(),
        );
        let before = std::fs::read(pending_path(&dir)).unwrap();

        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(summary.pending);
        assert_eq!(summary.count, 2);
        assert_eq!(summary.kind, Some(PendingMembershipKind::Purchase));
        assert_eq!(summary.product_id.as_deref(), Some("keel.membership.annual"));
        assert_eq!(summary.from_entitlement, Some(FromEntitlement::Free));
        assert_eq!(summary.started_at, Some(100));
        let retry = summary.retry_after_ms.unwrap();
        assert!(retry > 50_000 && retry <= 60_000, "minimum remaining retry floor {retry}");
        let json = serde_json::to_string(&summary).unwrap();
        assert!(!json.contains("tx-secret-200"));
        assert!(!json.contains("orig-secret-100"));
        assert!(!json.contains("tx-b-secret"));
        assert!(!json.contains(&tag_a));
        assert!(!json.contains("tx-b-secret"));

        // Read-only: repeated queries leave the file and all entries intact.
        let _ = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(std::fs::read(pending_path(&dir)).unwrap(), before);
        assert_eq!(pending_list_at(&dir, now_ms).unwrap().len(), 3);

        // No current account -> empty summary, file retained.
        let anonymous = pending_membership_summary(&dir, None).unwrap();
        assert!(!anonymous.pending);
        assert_eq!(anonymous.count, 0);
        assert_eq!(std::fs::read(pending_path(&dir)).unwrap(), before);
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert!(summary_b.pending);
        assert_eq!(summary_b.count, 1);
        assert_eq!(summary_b.kind, Some(PendingMembershipKind::Switch));
        assert_eq!(summary_b.retry_after_ms, Some(0));

        // A store read failure fails closed instead of reporting false.
        std::fs::remove_file(pending_path(&dir)).unwrap();
        std::fs::create_dir(pending_path(&dir)).unwrap();
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn summary_orders_by_started_at_then_switch_restore_purchase_and_min_retry() {
        let dir = temp_data_dir("summary-order");
        let tag_a = test_tag('a');
        let entry = |kind: PendingMembershipKind,
                     tx: &str,
                     started_at: u64,
                     last_attempt_at: u64,
                     retry_after_ms: u64| PendingMembershipEntry {
            kind,
            transaction_id: Some(tx.to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag_a.clone()),
            started_at,
            product_id: Some("keel.membership.annual".to_owned()),
            from_entitlement: Some(FromEntitlement::Free),
            last_attempt_at,
            retry_after_ms,
        };
        let write = |entries: Vec<PendingMembershipEntry>| {
            write_file(
                &pending_path(&dir),
                &serde_json::to_vec(&PendingStoreFile {
                    version: 1,
                    entries,
                    last_errors: HashMap::new(),
                    origins: HashMap::new(),
                    conflict_hints: HashMap::new(),
                })
                .unwrap(),
            );
        };

        // Same startedAt: switch beats restore beats purchase.
        write(vec![
            entry(PendingMembershipKind::Purchase, "tx-p", 10, 10, 60_000),
            entry(PendingMembershipKind::Restore, "tx-r", 10, 10, 30_000),
            entry(PendingMembershipKind::Switch, "tx-s", 10, 10, 0),
        ]);
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(summary.kind, Some(PendingMembershipKind::Switch));
        assert_eq!(summary.count, 3);
        assert_eq!(summary.retry_after_ms, Some(0), "min remaining wait is 0");

        // Earliest startedAt wins over a later switch.
        let now = SystemClock::new().now_ms();
        write(vec![
            entry(PendingMembershipKind::Switch, "tx-s", 20, now - 10, 120_000),
            entry(PendingMembershipKind::Purchase, "tx-p", 10, now - 10, 60_000),
        ]);
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(summary.kind, Some(PendingMembershipKind::Purchase));
        assert_eq!(summary.started_at, Some(10));
        let retry = summary.retry_after_ms.unwrap();
        assert!(retry > 50_000 && retry <= 60_000, "min floor {retry}");

        // Expired floors count as 0 and are never returned raw.
        write(vec![
            entry(PendingMembershipKind::Purchase, "tx-p", 10, 1, 60_000),
            entry(PendingMembershipKind::Restore, "tx-r", 20, 2, 90_000),
        ]);
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(summary.retry_after_ms, Some(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn submission_outcomes_clear_success_permanent_only_for_owner_and_stage_retryable() {
        let dir = temp_data_dir("outcomes");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let tx = request(Some("tx-1"), None);
        let orig = request(None, Some("orig-1"));
        assert!(!record_success(&dir, &tx, Some(&tag_a), 1_000).unwrap());
        assert!(pending_list_at(&dir, 1_000).unwrap().is_empty());

        for (code, retryable) in [
            (ErrorCode::Network, true),
            (ErrorCode::AppstoreUnavailable, true),
            (ErrorCode::RateLimited, true),
            (ErrorCode::Internal, true),
            (ErrorCode::VaultLocked, true),
            (ErrorCode::MembershipConflict, false),
            (ErrorCode::InvalidInput, false),
        ] {
            let clean = temp_data_dir(&format!("outcome-{code:?}"));
            let outcome: Result<(), CommandError> = Err(CommandError::new(code));
            let update = record_submission_outcome(
                &clean,
                &tx,
                PendingAttempt {
                    account_tag: Some(&tag_a),
                    context: None,
                    now_ms: 1_000,
                    wipe_epoch: pending_wipe_epoch(&clean),
                },
                &outcome,
            )
            .unwrap();
            assert_eq!(
                update,
                if retryable {
                    PendingStoreUpdate::Staged
                } else {
                    PendingStoreUpdate::Cleared
                },
                "{code:?}"
            );
            assert_eq!(
                pending_list_at(&clean, 1_000).unwrap().len(),
                if retryable { 1 } else { 0 }
            );
            let _ = std::fs::remove_dir_all(&clean);
        }

        // Stage three entries across two accounts.
        let err = CommandError::new(ErrorCode::Network);
        assert!(record_retryable(&dir, &tx, Some(&tag_a), None, 1_000, err.clone()).unwrap());
        assert!(record_retryable(&dir, &orig, Some(&tag_a), None, 1_000, err.clone()).unwrap());
        assert!(record_retryable(
            &dir,
            &request(Some("tx-b"), None),
            Some(&tag_b),
            None,
            1_000,
            err.clone(),
        )
        .unwrap());

        // A success attributed to another account must not remove A's entry.
        assert!(!record_success(&dir, &tx, Some(&tag_b), 2_000).unwrap());
        assert_eq!(pending_list_at(&dir, 2_000).unwrap().len(), 3);

        // Success for A's transaction removes only that entry.
        assert!(!record_success(&dir, &tx, Some(&tag_a), 2_000).unwrap());
        let left = pending_list_at(&dir, 2_000).unwrap();
        assert_eq!(left.len(), 2);
        assert!(left.iter().any(|entry| entry.original_transaction_id.as_deref() == Some("orig-1")));
        assert!(left.iter().any(|entry| entry.transaction_id.as_deref() == Some("tx-b")));

        // Permanent rejection removes only the matching entry; others stay.
        let permanent: Result<(), CommandError> =
            Err(CommandError::new(ErrorCode::MembershipConflict));
        assert_eq!(
            record_submission_outcome(
                &dir,
                &orig,
                PendingAttempt {
                    account_tag: Some(&tag_a),
                    context: None,
                    now_ms: 3_000,
                    wipe_epoch: pending_wipe_epoch(&dir),
                },
                &permanent,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let left = pending_list_at(&dir, 3_000).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].transaction_id.as_deref(), Some("tx-b"));
        assert!(!record_success(
            &dir,
            &request(Some("tx-b"), None),
            Some(&tag_b),
            4_000
        )
        .unwrap());
        assert!(pending_list_at(&dir, 4_000).unwrap().is_empty());

        // Store failure is an error, never a durable staging success.
        let broken = temp_data_dir("outcome-store-broken");
        std::fs::create_dir_all(pending_path(&broken)).unwrap();
        let transient: Result<(), CommandError> = Err(CommandError::new(ErrorCode::Network));
        assert!(record_submission_outcome(
            &broken,
            &tx,
            PendingAttempt {
                account_tag: Some(&tag_a),
                context: None,
                now_ms: 5_000,
                wipe_epoch: pending_wipe_epoch(&broken),
            },
            &transient,
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&broken);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn permanent_failures_retain_non_sensitive_last_error_after_clearing_pending() {
        let dir = temp_data_dir("last-error");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let tx_a = request(Some("tx-secret-a"), None);
        let tx_b = request(None, Some("orig-secret-b"));

        // Stage A's entry, then reject it permanently: the entry is cleared
        // but the summary still reports the non-sensitive failure code.
        assert!(record_retryable(
            &dir,
            &tx_a,
            Some(&tag_a),
            None,
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert_eq!(
            record_permanent(&dir, &tx_a, Some(&tag_a), 2_000, ErrorCode::InvalidInput).unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert!(pending_list_at(&dir, 2_000).unwrap().is_empty());
        let summary_a = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(!summary_a.pending);
        assert_eq!(summary_a.count, 0);
        assert_eq!(
            summary_a.last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        let json_a = serde_json::to_string(&summary_a).unwrap();
        assert!(json_a.contains("\"lastError\":\"INVALID_INPUT\""));
        assert!(!json_a.contains("tx-secret-a"));
        assert!(!json_a.contains(&tag_a));
        assert!(!json_a.contains("address"));
        assert!(!json_a.contains("token"));

        // Persisted file holds only the enum value keyed by account hash; no
        // transaction id remains after the entry was cleared.
        let raw = std::fs::read_to_string(pending_path(&dir)).unwrap();
        assert!(raw.contains("\"lastErrors\""));
        assert!(raw.contains("\"INVALID_INPUT\""));
        assert!(!raw.contains("tx-secret-a"));
        assert!(!raw.contains("address"));
        assert!(!raw.contains("token"));

        // Another account's 409 clears its own pending entry and writes only
        // its own conflictHint; A's INVALID_INPUT lastError is untouched.
        let now_b = SystemClock::new().now_ms();
        assert!(record_retryable(
            &dir,
            &tx_b,
            Some(&tag_b),
            None,
            now_b,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert_eq!(
            record_permanent(
                &dir,
                &tx_b,
                Some(&tag_b),
                now_b + 1,
                ErrorCode::MembershipConflict
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert!(pending_list_at(&dir, now_b + 1).unwrap().is_empty());
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert!(!summary_b.pending);
        assert_eq!(summary_b.count, 0);
        assert_eq!(summary_b.last_error, None);
        assert_eq!(
            summary_b.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Unknown,
                at: now_b + 1,
            })
        );
        let json_b = serde_json::to_string(&summary_b).unwrap();
        assert!(json_b.contains("\"conflictHint\""));
        assert!(!json_b.contains("lastError"));
        assert!(!json_b.contains("orig-secret-b"));
        assert!(!json_b.contains(&tag_b));
        assert!(!json_b.contains("address"));
        assert!(!json_b.contains("token"));
        let tag_c = test_tag('c');
        let summary_c = pending_membership_summary(&dir, Some(&tag_c)).unwrap();
        assert_eq!(summary_c.last_error, None);
        assert_eq!(summary_c.conflict_hint, None);
        let json_c = serde_json::to_string(&summary_c).unwrap();
        assert!(!json_c.contains("lastError"));
        assert!(!json_c.contains("conflictHint"));
        assert!(!json_c.contains("INVALID_INPUT"));
        assert!(!json_c.contains("MEMBERSHIP_CONFLICT"));
        assert!(!json_c.contains("tx-secret-a"));
        assert!(!json_c.contains(&tag_a));
        assert!(!json_c.contains(&tag_b));
        assert_eq!(
            pending_membership_summary(&dir, None)
                .unwrap()
                .last_error,
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn last_error_clears_on_new_initiation_success_account_isolation_and_wipe() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("last-error-clear");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let tx_a = request(Some("tx-a"), None);

        let set_a = |now_ms| {
            assert_eq!(
                record_permanent(&dir, &tx_a, Some(&tag_a), now_ms, ErrorCode::InvalidInput)
                    .unwrap(),
                PendingStoreUpdate::Cleared
            );
        };

        // New purchase initiation clears the current account's INVALID_INPUT
        // code; clearing MEMBERSHIP_CONFLICT (restore) behaves the same, and
        // neither touches another account's code.
        set_a(1_000);
        assert_eq!(
            record_permanent(
                &dir,
                &request(Some("tx-b"), None),
                Some(&tag_b),
                1_500,
                ErrorCode::MembershipConflict,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        clear_last_error(&dir, Some(&tag_b)).unwrap();
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_b))
                .unwrap()
                .last_error,
            None
        );
        clear_last_error(&dir, None).unwrap();
        clear_last_error(&dir, Some("not-a-tag")).unwrap();
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );

        clear_last_error(&dir, Some(&tag_a)).unwrap();
        let cleared = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(cleared.last_error, None);
        let raw = std::fs::read_to_string(pending_path(&dir)).unwrap();
        assert!(!raw.contains("lastErrors"));
        assert!(!raw.contains("INVALID_INPUT"));

        // A successful submission clears the retained code too.
        set_a(2_000);
        assert!(!record_success(&dir, &tx_a, Some(&tag_a), 2_500).unwrap());
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .last_error,
            None
        );

        // Full wipe (erase/delete/duress/startup residual) removes the code.
        set_a(3_000);
        clear_pending_store(&dir).unwrap();
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .last_error,
            None
        );
        assert!(!pending_path(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_last_error_entries_are_dropped_and_counted() {
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let text = format!(
            r#"{{"version":1,"entries":[],"lastErrors":{{"{tag_a}":"INVALID_INPUT","bad":"INVALID_INPUT","{tag_b}":"OTHER"}}}}"#
        );
        match parse_pending_text(&text, 1).unwrap() {
            PendingParse::V1 {
                entries,
                last_errors,
                origins,
                dropped,
                ..
            } => {
                assert!(entries.is_empty());
                assert_eq!(dropped, 2);
                assert!(origins.is_empty());
                assert_eq!(
                    last_errors.get(&tag_a),
                    Some(&PendingMembershipLastError::InvalidInput)
                );
                assert!(!last_errors.contains_key(&tag_b));
            }
            _ => panic!("expected v1 parse"),
        }
    }

    #[test]
    fn pending_store_caps_at_32_entries_and_keeps_old_entries_without_ttl() {
        let dir = temp_data_dir("cap-ttl");
        let tag_a = test_tag('a');
        let err = CommandError::new(ErrorCode::Network);
        for index in 0..MAX_PENDING_SUBMISSIONS {
            let id = format!("tx-{index}");
            assert!(record_retryable(
                &dir,
                &request(Some(&id), None),
                Some(&tag_a),
                None,
                1_000,
                err.clone(),
            )
            .unwrap());
        }
        let overflow = record_retryable(
            &dir,
            &request(Some("tx-overflow"), None),
            Some(&tag_a),
            None,
            1_000,
            err.clone(),
        );
        assert_eq!(overflow.unwrap_err().code, ErrorCode::Internal);
        assert_eq!(pending_list_at(&dir, 1_000).unwrap().len(), 32);

        // No 7-day TTL: very old entries survive and still summarize.
        let now_ms = 10_000_000_000_u64;
        assert_eq!(pending_list_at(&dir, now_ms).unwrap().len(), 32);
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(summary.pending);
        assert_eq!(summary.count, 32);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_output_and_summary_redact_transaction_ids_and_account_tag() {
        let tag_a = test_tag('a');
        let entry = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("tx-secret-200".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag_a.clone()),
            started_at: 1,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: 2,
            retry_after_ms: 3,
        };
        let debug = format!("{entry:?}");
        assert!(!debug.contains("tx-secret-200"));
        assert!(!debug.contains(&tag_a));
        assert!(debug.contains("<redacted>"));
        let summary = PendingMembershipSummary {
            pending: true,
            count: 1,
            kind: Some(PendingMembershipKind::Purchase),
            product_id: None,
            from_entitlement: None,
            started_at: Some(1),
            retry_after_ms: None,
            last_error: None,
            conflict_hint: None,
        };
        let json = serde_json::to_string(&summary).unwrap();
        assert!(!json.contains("tx-secret-200"));
        assert!(!json.contains(&tag_a));
        assert!(!json.contains("address"));
        assert!(!json.contains("token"));
    }

    #[test]
    fn concurrent_pending_updates_serialize_without_losing_entries_or_temps() {
        let dir = temp_data_dir("concurrent");
        let tag_a = test_tag('a');
        let mut adders = Vec::new();
        for worker in 0..4 {
            let dir = dir.clone();
            let tag = tag_a.clone();
            adders.push(std::thread::spawn(move || {
                for item in 0..4 {
                    let id = format!("tx-{worker}-{item}");
                    assert!(record_retryable(
                        &dir,
                        &request(Some(&id), None),
                        Some(&tag),
                        None,
                        1_000,
                        CommandError::new(ErrorCode::Network),
                    )
                    .unwrap());
                }
            }));
        }
        for adder in adders {
            adder.join().unwrap();
        }
        assert_eq!(pending_list_at(&dir, 1_000).unwrap().len(), 16);

        let mut removers = Vec::new();
        for worker in 0..4 {
            let dir = dir.clone();
            let tag = tag_a.clone();
            removers.push(std::thread::spawn(move || {
                for item in 0..2 {
                    let id = format!("tx-{worker}-{item}");
                    assert!(!record_success(&dir, &request(Some(&id), None), Some(&tag), 2_000)
                        .unwrap());
                }
            }));
        }
        for remover in removers {
            remover.join().unwrap();
        }
        let left = pending_list_at(&dir, 2_000).unwrap();
        assert_eq!(left.len(), 8, "no concurrent remove may be lost");
        for worker in 0..4 {
            for item in 0..4 {
                let id = format!("tx-{worker}-{item}");
                let present = left
                    .iter()
                    .any(|entry| entry.transaction_id.as_deref() == Some(id.as_str()));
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
            let secure_mode = std::fs::metadata(&secure).unwrap().permissions().mode();
            assert_eq!(secure_mode & 0o777, 0o700);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_pending_store_removes_main_quarantine_and_temp_files() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("clear");
        let tag_a = test_tag('a');
        assert!(record_retryable(
            &dir,
            &request(Some("tx-200"), None),
            Some(&tag_a),
            None,
            1_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        let secure = pending_path(&dir).parent().unwrap().to_path_buf();
        let quarantine = pending_quarantine_path(&dir);
        let temp = secure.join(format!("{PENDING_TEMP_PREFIX}123-0.tmp"));
        std::fs::write(&quarantine, b"corrupt").unwrap();
        std::fs::write(&temp, b"{}").unwrap();
        clear_pending_store(&dir).unwrap();
        assert!(pending_list(&dir).unwrap().is_empty());
        assert!(!pending_path(&dir).exists());
        assert!(!quarantine.exists());
        assert!(!temp.exists());
        // Missing store counts as success.
        let missing = temp_data_dir("clear-missing");
        clear_pending_store(&missing).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&missing);
    }

    #[test]
    fn wipe_epoch_blocks_in_flight_record_after_clear() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("wipe-epoch");
        let tag_a = test_tag('a');
        let tx = request(Some("tx-wipe-race"), None);
        let epoch = pending_wipe_epoch(&dir);
        clear_pending_store(&dir).unwrap();
        let outcome: Result<(), CommandError> = Err(CommandError::new(ErrorCode::Network));
        let record = record_submission_outcome(
            &dir,
            &tx,
            PendingAttempt {
                account_tag: Some(&tag_a),
                context: None,
                now_ms: 1_000,
                wipe_epoch: epoch,
            },
            &outcome,
        );
        assert!(record.is_err(), "stale wipe epoch must reject the write");
        assert!(
            !pending_path(&dir).exists(),
            "a wiped store must not be recreated by an in-flight submission"
        );
        assert!(!should_finish_submission(&outcome, &record));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn full_v0_inert_entries_do_not_block_new_active_staging() {
        let dir = temp_data_dir("v0-full");
        let items: Vec<serde_json::Value> = (0..MAX_PENDING_SUBMISSIONS)
            .map(|index| serde_json::json!({"transactionId": format!("old-{index}")}))
            .collect();
        write_file(
            &pending_path(&dir),
            serde_json::to_vec(&items).unwrap().as_slice(),
        );
        let migrated = pending_list_at(&dir, 1_000).unwrap();
        assert_eq!(migrated.len(), MAX_PENDING_SUBMISSIONS);
        assert!(migrated.iter().all(|entry| entry.account_tag.is_none()));

        let tag_a = test_tag('a');
        assert!(record_retryable(
            &dir,
            &request(Some("new-active"), None),
            Some(&tag_a),
            None,
            2_000,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        let entries = pending_list_at(&dir, 2_000).unwrap();
        assert_eq!(entries.len(), MAX_PENDING_SUBMISSIONS + 1);
        assert_eq!(
            entries.iter().filter(|entry| entry.account_tag.is_some()).count(),
            1
        );
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_a))
                .unwrap()
                .count,
            1
        );

        // The active quota is still 32; a 33rd active entry is rejected.
        for index in 0..(MAX_PENDING_SUBMISSIONS - 1) {
            assert!(record_retryable(
                &dir,
                &request(Some(&format!("active-{index}")), None),
                Some(&tag_a),
                None,
                2_000,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap());
        }
        let overflow = record_retryable(
            &dir,
            &request(Some("active-overflow"), None),
            Some(&tag_a),
            None,
            2_000,
            CommandError::new(ErrorCode::Network),
        );
        assert_eq!(overflow.unwrap_err().code, ErrorCode::Internal);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_same_account_and_epoch_stages_manual_retryable_pending() {
        let dir = temp_data_dir("superseded-same");
        let tag = test_tag('a');
        let req = request(Some("tx-superseded"), None);
        let ctx = PendingMembershipContext {
            kind: PendingMembershipKind::Purchase,
            product_id: Some(DEFAULT_ANNUAL_PRODUCT_ID.to_owned()),
            from_entitlement: Some(FromEntitlement::Free),
            origin: Some(PendingSubmissionOrigin::Manual),
        };
        let epoch = pending_wipe_epoch(&dir);
        let now_ms = 1_700_000_000_000u64;
        let decision = record_superseded_submission(
            Some(&dir),
            &req,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            now_ms,
            epoch,
        );
        let (outcome, record) = match decision {
            SupersededDecision::Recorded { outcome, record } => (outcome, record),
            SupersededDecision::FailClosed { .. } => panic!("expected recorded"),
        };
        assert_eq!(outcome.code, ErrorCode::VaultLocked);
        assert!(submission_is_retryable(&outcome));
        assert_eq!(record.unwrap(), PendingStoreUpdate::Staged);
        let outcome_result: Result<(), CommandError> = Err(outcome.clone());
        assert!(should_finish_submission(
            &outcome_result,
            &Ok(PendingStoreUpdate::Staged)
        ));
        let entries = pending_list_at(&dir, now_ms).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].transaction_id.as_deref(), Some("tx-superseded"));
        assert_eq!(entries[0].account_tag.as_deref(), Some(tag.as_str()));
        assert_eq!(entries[0].kind, PendingMembershipKind::Purchase);
        assert_eq!(
            entries[0].product_id.as_deref(),
            Some(DEFAULT_ANNUAL_PRODUCT_ID)
        );
        assert_eq!(entries[0].from_entitlement, Some(FromEntitlement::Free));
        let items = pending_list_for_account(&dir, &tag, now_ms).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Manual));
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert!(summary.pending);
        assert_eq!(summary.count, 1);
        assert_eq!(summary.last_error, None);

        // Repeating the superseded outcome updates the same entry, never
        // duplicating it, and re-stages the manual origin.
        let later_ms = now_ms + 5_000;
        let decision2 = record_superseded_submission(
            Some(&dir),
            &req,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            later_ms,
            epoch,
        );
        assert!(matches!(
            decision2,
            SupersededDecision::Recorded {
                record: Ok(PendingStoreUpdate::Staged),
                ..
            }
        ));
        let entries = pending_list_at(&dir, later_ms).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].last_attempt_at, later_ms);

        // A manual replay keeps manual semantics: a permanent 400 clears the
        // entry and retains INVALID_INPUT as lastError for the UI.
        let items = pending_list_for_account(&dir, &tag, later_ms).unwrap();
        assert_eq!(items.len(), 1);
        let replay_ctx = replay_context_for_origin(&items[0].entry, items[0].origin);
        assert!(replay_ctx.is_none());
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &req,
                Some(&tag),
                replay_ctx.as_ref(),
                later_ms + 1_000,
                ErrorCode::InvalidInput,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        assert!(pending_list_at(&dir, later_ms + 1_000).unwrap().is_empty());
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert!(!summary.pending);
        assert_eq!(summary.last_error, Some(PendingMembershipLastError::InvalidInput));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_auto_origin_replay_permanent_keeps_last_error_silent() {
        let dir = temp_data_dir("superseded-auto");
        let tag = test_tag('a');
        let req = request(Some("tx-auto-superseded"), None);
        let ctx = PendingMembershipContext {
            kind: PendingMembershipKind::Purchase,
            product_id: None,
            from_entitlement: Some(FromEntitlement::Free),
            origin: Some(PendingSubmissionOrigin::Auto),
        };
        let epoch = pending_wipe_epoch(&dir);
        let decision = record_superseded_submission(
            Some(&dir),
            &req,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            1_000,
            epoch,
        );
        assert!(matches!(
            decision,
            SupersededDecision::Recorded {
                record: Ok(PendingStoreUpdate::Staged),
                ..
            }
        ));
        let items = pending_list_for_account(&dir, &tag, 1_000).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].origin, Some(PendingSubmissionOrigin::Auto));
        let replay_ctx = replay_context_for_origin(&items[0].entry, items[0].origin).unwrap();
        assert_eq!(replay_ctx.origin, Some(PendingSubmissionOrigin::Auto));
        assert_eq!(
            record_permanent_with_context(
                &dir,
                &req,
                Some(&tag),
                Some(&replay_ctx),
                2_000,
                ErrorCode::InvalidInput,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert!(!summary.pending);
        assert_eq!(summary.last_error, None, "D46 auto permanent stays silent");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_fails_closed_for_account_change_logout_missing_tag_or_epoch() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("superseded-faq");
        let tag = test_tag('a');
        let other_tag = test_tag('b');
        let req = request(Some("tx-fc"), None);
        let ctx = pending_context(Some(PendingSubmissionOrigin::Manual));
        let epoch = pending_wipe_epoch(&dir);
        for (name, captured, current) in [
            ("missing-captured", None, Some(tag.as_str())),
            ("missing-captured-and-current", None, None),
            ("logged-out", Some(tag.as_str()), None),
            ("account-changed", Some(tag.as_str()), Some(other_tag.as_str())),
        ] {
            let decision = record_superseded_submission(
                Some(&dir),
                &req,
                captured,
                current,
                Some(&ctx),
                1_000,
                epoch,
            );
            assert!(
                matches!(decision, SupersededDecision::FailClosed { .. }),
                "{name}"
            );
            assert!(
                !pending_path(&dir).exists(),
                "{name}: fail-closed must not create the store"
            );
        }
        // Missing data_dir is fail-closed too.
        assert!(matches!(
            record_superseded_submission(
                None,
                &req,
                Some(&tag),
                Some(&tag),
                Some(&ctx),
                1_000,
                epoch
            ),
            SupersededDecision::FailClosed { .. }
        ));

        // A wipe epoch change (clear_pending_store bumps the epoch) is
        // fail-closed: no store write and no finish.
        clear_pending_store(&dir).unwrap();
        let stale_epoch = record_superseded_submission(
            Some(&dir),
            &req,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            1_000,
            epoch,
        );
        assert!(matches!(
            stale_epoch,
            SupersededDecision::FailClosed { .. }
        ));
        assert!(!pending_path(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn superseded_store_failure_or_full_cap_does_not_finish() {
        let ctx = pending_context(Some(PendingSubmissionOrigin::Manual));
        let tag = test_tag('a');

        // Cap 32: a 33rd distinct transaction fails to stage and must not finish.
        let dir = temp_data_dir("superseded-cap");
        let epoch = pending_wipe_epoch(&dir);
        for index in 0..MAX_PENDING_SUBMISSIONS {
            let req = request(Some(&format!("tx-full-{index}")), None);
            assert!(record_retryable(
                &dir,
                &req,
                Some(&tag),
                Some(&ctx),
                1_000,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap());
        }
        let overflow = request(Some("tx-overflow"), None);
        let decision = record_superseded_submission(
            Some(&dir),
            &overflow,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            2_000,
            epoch,
        );
        let (outcome, record) = match decision {
            SupersededDecision::Recorded { outcome, record } => (outcome, record),
            SupersededDecision::FailClosed { .. } => panic!("expected recorded path"),
        };
        assert!(record.is_err());
        let outcome_result: Result<(), CommandError> = Err(outcome);
        assert!(!should_finish_submission(&outcome_result, &record));
        assert_eq!(
            pending_list_at(&dir, 2_000).unwrap().len(),
            MAX_PENDING_SUBMISSIONS
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Write failure: the record errors and the transaction stays unfinished.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = temp_data_dir("superseded-write-fail");
            let epoch = pending_wipe_epoch(&dir);
            let secure = pending_path(&dir).parent().unwrap().to_path_buf();
            std::fs::create_dir_all(&secure).unwrap();
            std::fs::set_permissions(&secure, std::fs::Permissions::from_mode(0o500)).unwrap();
            let req = request(Some("tx-write-fail"), None);
            let decision = record_superseded_submission(
                Some(&dir),
                &req,
                Some(&tag),
                Some(&tag),
                Some(&ctx),
                1_000,
                epoch,
            );
            std::fs::set_permissions(&secure, std::fs::Permissions::from_mode(0o700)).unwrap();
            let (outcome, record) = match decision {
                SupersededDecision::Recorded { outcome, record } => (outcome, record),
                SupersededDecision::FailClosed { .. } => panic!("expected recorded path"),
            };
            assert!(record.is_err());
            let outcome_result: Result<(), CommandError> = Err(outcome);
            assert!(!should_finish_submission(&outcome_result, &record));
            let _ = std::fs::remove_dir_all(&dir);
        }

        // Invalid transaction id: recording fails, nothing is written and the
        // transaction must not be finished.
        let dir = temp_data_dir("superseded-invalid-id");
        let epoch = pending_wipe_epoch(&dir);
        let invalid = request(None, None);
        let decision = record_superseded_submission(
            Some(&dir),
            &invalid,
            Some(&tag),
            Some(&tag),
            Some(&ctx),
            1_000,
            epoch,
        );
        let (outcome, record) = match decision {
            SupersededDecision::Recorded { outcome, record } => (outcome, record),
            SupersededDecision::FailClosed { .. } => panic!("expected recorded path"),
        };
        assert!(record.is_err());
        let outcome_result: Result<(), CommandError> = Err(outcome);
        assert!(!should_finish_submission(&outcome_result, &record));
        assert!(!pending_path(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finish_policy_waits_for_server_outcome_or_durable_staging() {
        let ok: Result<(), CommandError> = Ok(());
        let clean: Result<PendingStoreUpdate, CommandError> = Ok(PendingStoreUpdate::Unchanged);
        let store_failure: Result<PendingStoreUpdate, CommandError> =
            Err(CommandError::new(ErrorCode::Internal));
        assert!(should_finish_submission(&ok, &clean));
        assert!(
            !should_finish_submission(&ok, &store_failure),
            "a success whose entry could not be cleared must stay unfinished"
        );
        for code in [ErrorCode::MembershipConflict, ErrorCode::InvalidInput] {
            let permanent: Result<(), CommandError> = Err(CommandError::new(code));
            assert!(should_finish_submission(&permanent, &clean), "{code:?}");
            assert!(
                !should_finish_submission(&permanent, &store_failure),
                "{code:?}: a permanent failure whose entry could not be cleared must stay unfinished"
            );
        }
        for code in [
            ErrorCode::Network,
            ErrorCode::AppstoreUnavailable,
            ErrorCode::RateLimited,
            ErrorCode::Internal,
            ErrorCode::VaultLocked,
        ] {
            let retryable: Result<(), CommandError> = Err(CommandError::new(code));
            for record in [
                Ok(PendingStoreUpdate::Unchanged),
                Ok(PendingStoreUpdate::Cleared),
            ] {
                assert!(!should_finish_submission(&retryable, &record), "{code:?}");
            }
            assert!(should_finish_submission(
                &retryable,
                &Ok(PendingStoreUpdate::Staged)
            ));
            assert!(!should_finish_submission(&retryable, &store_failure));
        }
    }

    #[cfg(unix)]
    #[test]
    fn store_failure_while_clearing_existing_entry_keeps_transaction_unfinished() {
        use std::os::unix::fs::PermissionsExt;

        for outcome in [
            Ok::<(), CommandError>(()),
            Err::<(), CommandError>(CommandError::new(ErrorCode::MembershipConflict)),
        ] {
            let dir = temp_data_dir("clear-store-failure");
            let tag_a = test_tag('a');
            let tx = request(Some("tx-clear-fail"), None);
            assert!(record_retryable(
                &dir,
                &tx,
                Some(&tag_a),
                None,
                1_000,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap());
            let secure = pending_path(&dir).parent().unwrap().to_path_buf();
            std::fs::set_permissions(&secure, std::fs::Permissions::from_mode(0o500)).unwrap();
            let record = record_submission_outcome(
                &dir,
                &tx,
                PendingAttempt {
                    account_tag: Some(&tag_a),
                    context: None,
                    now_ms: 2_000,
                    wipe_epoch: pending_wipe_epoch(&dir),
                },
                &outcome,
            );
            assert!(record.is_err(), "write failure must be reported");
            assert!(
                !should_finish_submission(&outcome, &record),
                "store failure must leave the transaction unfinished"
            );
            std::fs::set_permissions(&secure, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(pending_list_at(&dir, 2_000).unwrap().len(), 1);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn replay_control_is_single_flight_coalesces_events_and_cancels_by_generation() {
        let control = ReplayControl::new();
        assert_eq!(control.generation(), 0);
        assert_eq!(control.request_seq(), 0);
        assert!(control.begin_worker());
        assert!(!control.begin_worker(), "only one worker may run");

        control.request_event();
        assert_eq!(control.request_seq(), 1);
        assert!(control.has_pending_signal());
        control.request_event();
        assert_eq!(control.request_seq(), 2, "events coalesce into one seq");
        assert!(control.take_event_trigger());
        assert!(control.take_reset_strategy());
        assert!(!control.has_pending_signal());

        control.schedule();
        assert_eq!(control.request_seq(), 3);
        assert!(!control.take_event_trigger());
        assert!(control.take_reset_strategy());

        control.cancel();
        assert_eq!(control.generation(), 1);
        control.finish_worker();
        assert!(control.begin_worker(), "worker restarts after cancellation");
        control.finish_worker();
    }

    #[test]
    fn submission_pacer_enforces_ten_per_minute_and_429_cooldown() {
        let mut state = SubmissionPacerState::default();
        assert_eq!(pacer_wait_ms(&state, 0), 0);
        let mut posts = Vec::new();
        for index in 0..10u64 {
            let now = index * 6_000;
            assert_eq!(pacer_wait_ms(&state, now), 0, "slot {index}");
            pacer_record_post(&mut state, now);
            posts.push(now);
        }
        assert_eq!(posts.len(), 10);
        assert_eq!(pacer_wait_ms(&state, 54_000), 6_000);
        assert_eq!(pacer_wait_ms(&state, 59_999), 1);
        assert_eq!(pacer_wait_ms(&state, 60_000), 0);

        let mut limited = SubmissionPacerState::default();
        pacer_record_post(&mut limited, 1_000);
        pacer_record_rate_limit(&mut limited, 1_000, 60_000);
        assert_eq!(pacer_wait_ms(&limited, 1_000), 60_000);
        assert_eq!(pacer_wait_ms(&limited, 30_000), 31_000);
        assert_eq!(pacer_wait_ms(&limited, 61_000), 0);

        // retryAfterMs is never truncated by the 300 s strategy cap.
        let mut long = SubmissionPacerState::default();
        pacer_record_post(&mut long, 1_000);
        pacer_record_rate_limit(&mut long, 1_000, 700_000);
        assert_eq!(pacer_wait_ms(&long, 200_000), 501_000);

        // A 429 without a transport retryAfterMs still gets a default cooldown.
        assert_eq!(
            effective_retry_after_ms(&CommandError::new(ErrorCode::RateLimited)),
            Some(DEFAULT_RATE_LIMIT_COOLDOWN_MS)
        );
        assert_eq!(
            effective_retry_after_ms(&CommandError::new(ErrorCode::AppstoreUnavailable)),
            None
        );
    }

    #[test]
    fn overlapping_submissions_with_same_transaction_id_reuse_inflight_result() {
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let req = request(Some(" tx-200 "), None);
        let key = submission_dedupe_key(Some(&tag_a), &req).unwrap();
        assert_eq!(
            key,
            submission_dedupe_key(Some(&tag_a), &request(Some("tx-200"), None)).unwrap()
        );
        assert_ne!(
            key,
            submission_dedupe_key(Some(&tag_b), &request(Some("tx-200"), None)).unwrap()
        );
        assert_ne!(
            key,
            submission_dedupe_key(Some(&tag_a), &request(None, Some("tx-200"))).unwrap()
        );
        assert!(submission_dedupe_key(Some(&tag_a), &request(None, None)).is_none());

        let completed_at = Instant::now();
        let status = MembershipStatus {
            active: true,
            until: 123,
            tier: "annual".to_owned(),
            source: "ios".to_owned(),
            enforced: None,
            product_id: None,
            auto_renew: None,
            pending_product_id: None,
        };
        // Interleaved queue: A(K1) completes, B(K2) completes, then C(K1)
        // (which arrived while A was in flight) must still reuse A's result
        // instead of re-posting K1; the per-key map prevents B evicting K1.
        let mut last = HashMap::new();
        store_last_submission(&mut last, key.clone(), Ok(status.clone()), completed_at);
        let key_b = format!("{tag_b}|t|tx-200");
        let completed_b = completed_at + Duration::from_millis(5);
        store_last_submission(&mut last, key_b.clone(), Ok(status.clone()), completed_b);
        // A request that arrived while the POST was in flight reuses its result.
        let reused = reuse_last_submission(&last, &key, completed_at - Duration::from_millis(1))
            .expect("overlap reuse");
        assert_eq!(reused.unwrap(), status);
        assert!(reuse_last_submission(&last, &key, completed_at).is_some());
        // A different account/key never reuses K1.
        assert!(reuse_last_submission(
            &last,
            &format!("{tag_b}|t|tx-200-other"),
            completed_at
        )
        .is_none());
        // K2 remains reusable for its own overlapping waiter too.
        assert!(reuse_last_submission(&last, &key_b, completed_at).is_some());
        // A request that starts after completion posts again.
        assert!(reuse_last_submission(
            &last,
            &key,
            completed_at + Duration::from_millis(1)
        )
        .is_none());
    }

    fn swift_log_call_bodies(source: &str) -> Vec<String> {
        let mut bodies = Vec::new();
        let mut rest = source;
        while let Some(index) = rest.find("iapLog(") {
            let start = index + "iapLog(".len();
            let bytes = rest.as_bytes();
            let mut depth = 1usize;
            let mut in_string = false;
            let mut escaped = false;
            let mut i = start;
            while i < bytes.len() && depth > 0 {
                let byte = bytes[i];
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if byte == b'\\' {
                        escaped = true;
                    } else if byte == b'"' {
                        in_string = false;
                    }
                } else if byte == b'"' {
                    in_string = true;
                } else if byte == b'(' {
                    depth += 1;
                } else if byte == b')' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                i += 1;
            }
            bodies.push(rest[start..i].to_owned());
            rest = &rest[(i + 1).min(rest.len())..];
        }
        bodies
    }

    #[test]
    fn replay_schedule_gate_blocks_background_and_invalidated_states() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("replay-schedule-gate");
        let gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let state = crate::core::CoreState::new(Ok(dir.clone()), gate);
        assert_eq!(replay_block_reason(&state), Some("background"));
        let (_, lines) = crate::log::capture_test_lines(|| schedule_replay(state.clone()));
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_schedule skipped=background")),
            "background schedule must be skipped: {lines:?}"
        );
        assert!(
            lines
                .iter()
                .all(|line| !line.contains("stage=rust_replay_schedule") || line.contains("skipped=")),
            "background schedule must not emit an active schedule line: {lines:?}"
        );

        state.sync_native_initial_state(true);
        assert_eq!(replay_block_reason(&state), None);
        let marker = crate::session_invalidation::SessionInvalidationMarker::new(None, 4409);
        assert!(crate::session_invalidation::write_session_invalidation_marker_at(
            &crate::session_invalidation::marker_path(&dir),
            &marker
        ));
        assert_eq!(replay_block_reason(&state), Some("invalidated"));
        let (_, lines) = crate::log::capture_test_lines(|| schedule_replay(state.clone()));
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_schedule skipped=invalidated")),
            "invalidated schedule must be skipped: {lines:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replay_schedule_gate_blocks_account_delete_marker_and_keeps_pending_entry() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("replay-account-delete-gate");
        let gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let state = crate::core::CoreState::new(Ok(dir.clone()), gate);
        state.sync_native_initial_state(true);
        let tag = test_tag('a');
        let tx = request(Some("tx-marker"), None);
        assert!(
            record_retryable(
                &dir,
                &tx,
                Some(&tag),
                None,
                1_000,
                CommandError::new(ErrorCode::Network),
            )
            .unwrap()
        );
        write_file(
            &dir.join("secure").join("account-delete.json"),
            br#"{"state":"intent","address":"delete-test-address","nonce":"AAAAAAAAAAAAAAAAAAAAAA"}"#,
        );
        assert_eq!(replay_block_reason(&state), Some("account_delete"));

        let control = ReplayControl::new();
        control.generation.store(7, Ordering::SeqCst);
        let started = std::sync::atomic::AtomicU32::new(0);
        let (ok, lines) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 7, &control, |_, _| {
                started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok, "account-delete marker must not start a worker");
        assert_eq!(started.load(Ordering::SeqCst), 0);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_worker skipped=account_delete")),
            "marker start must log skip: {lines:?}"
        );

        let (_, schedule_lines) = crate::log::capture_test_lines(|| schedule_replay(state.clone()));
        assert!(
            schedule_lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_schedule skipped=account_delete")),
            "marker schedule must be skipped: {schedule_lines:?}"
        );
        let (_, request_lines) = crate::log::capture_test_lines(|| request_replay(state.clone()));
        assert!(
            request_lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_request skipped=account_delete")),
            "marker request must be skipped: {request_lines:?}"
        );
        assert_eq!(state.replay_requests_for_test(), 0);

        let items = pending_list_for_account(&dir, &tag, 1_000).unwrap();
        assert_eq!(items.len(), 1, "the pending entry must not be cleared");
        assert_eq!(items[0].entry.transaction_id.as_deref(), Some("tx-marker"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replay_worker_start_and_restart_gate_close_background_race() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("replay-worker-gate");
        let gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let state = crate::core::CoreState::new(Ok(dir.clone()), gate);
        let control = ReplayControl::new();
        control.generation.store(7, Ordering::SeqCst);

        let started = std::sync::atomic::AtomicU32::new(0);
        let (ok, lines) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 7, &control, |_, _| {
                started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok, "background state must not start a worker");
        assert_eq!(started.load(Ordering::SeqCst), 0);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_worker skipped=background")),
            "background start must log skip: {lines:?}"
        );

        let (_, request_lines) =
            crate::log::capture_test_lines(|| request_replay(state.clone()));
        assert!(
            request_lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_request skipped=background")),
            "background request must be skipped: {request_lines:?}"
        );

        state.sync_native_initial_state(true);
        let marker = crate::session_invalidation::SessionInvalidationMarker::new(None, 4409);
        assert!(crate::session_invalidation::write_session_invalidation_marker_at(
            &crate::session_invalidation::marker_path(&dir),
            &marker
        ));
        let invalidated_started = std::sync::atomic::AtomicU32::new(0);
        let (ok, lines) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 7, &control, |_, _| {
                invalidated_started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok, "invalidated state must not start a worker");
        assert_eq!(invalidated_started.load(Ordering::SeqCst), 0);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_worker skipped=invalidated")),
            "invalidated start must log skip: {lines:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_data_dir("replay-worker-active");
        let gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let state = crate::core::CoreState::new(Ok(dir.clone()), gate);
        state.sync_native_initial_state(true);
        let active_control = ReplayControl::new();
        active_control.generation.store(7, Ordering::SeqCst);
        let active_started = std::sync::atomic::AtomicU32::new(0);
        let (ok, _) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 7, &active_control, |_, _| {
                active_started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(ok, "active state must start a worker");
        assert_eq!(active_started.load(Ordering::SeqCst), 1);
        assert!(active_control.running.load(Ordering::SeqCst));
        active_control.finish_worker();

        let mismatch_started = std::sync::atomic::AtomicU32::new(0);
        let (ok, lines) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 6, &active_control, |_, _| {
                mismatch_started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok, "stale generation must not start a worker");
        assert_eq!(mismatch_started.load(Ordering::SeqCst), 0);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_worker skipped=generation")),
            "stale generation start must log skip: {lines:?}"
        );

        // Existing old worker W saw sequence S. A direct submission schedules
        // while a concurrent background cancel bumps generation; W exits and
        // the restart path must not start a post-cancel worker in background.
        let race_control = ReplayControl::new();
        race_control.generation.store(7, Ordering::SeqCst);
        assert!(race_control.begin_worker());
        let seen_seq = race_control.request_seq();
        state.sync_native_initial_state(false);
        race_control.cancel();
        race_control.schedule();
        race_control.finish_worker();
        let restart_started = std::sync::atomic::AtomicU32::new(0);
        let ((), restart_lines) = crate::log::capture_test_lines(|| {
            restart_replay_worker_if_requested_with(
                &state,
                seen_seq,
                &race_control,
                |_, _| {
                    restart_started.fetch_add(1, Ordering::SeqCst);
                },
            )
        });
        assert_eq!(
            restart_started.load(Ordering::SeqCst),
            0,
            "background restart must not start a new worker"
        );
        assert!(
            restart_lines
                .iter()
                .any(|line| line.contains("stage=rust_replay_restart skipped=background")),
            "background restart must log skip: {restart_lines:?}"
        );
        let old_gen_started = std::sync::atomic::AtomicU32::new(0);
        let (ok, _) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 7, &race_control, |_, _| {
                old_gen_started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok);
        assert_eq!(old_gen_started.load(Ordering::SeqCst), 0);
        let new_gen_started = std::sync::atomic::AtomicU32::new(0);
        let (ok, _) = crate::log::capture_test_lines(|| {
            start_replay_worker_at_with(&state, 8, &race_control, |_, _| {
                new_gen_started.fetch_add(1, Ordering::SeqCst);
            })
        });
        assert!(!ok);
        assert_eq!(new_gen_started.load(Ordering::SeqCst), 0);

        // Foreground restart still works after the gate reopens.
        state.sync_native_initial_state(true);
        let seen_active = race_control.request_seq();
        race_control.schedule();
        let active_restart = std::sync::atomic::AtomicU32::new(0);
        crate::log::capture_test_lines(|| {
            restart_replay_worker_if_requested_with(
                &state,
                seen_active,
                &race_control,
                |_, _| {
                    active_restart.fetch_add(1, Ordering::SeqCst);
                },
            )
        });
        assert_eq!(active_restart.load(Ordering::SeqCst), 1);
        assert!(race_control.running.load(Ordering::SeqCst));
        race_control.finish_worker();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancel_replay_logs_caller_source_and_generation() {
        let _guard = REPLAY_TEST_LOCK.blocking_lock();
        let (_, lines) = crate::log::capture_test_lines(|| cancel_replay("logout"));
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with(
            "keel-ios: iap stage=rust_replay_cancel source=logout cancel_replay=1 generation="
        ));
        assert!(replay_cancel_log_line("erase", 42).contains("source=erase"));
    }

    #[test]
    fn rust_iap_logs_redact_sensitive_markers() {
        let _guard = crate::purchases::REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("log-redaction");
        let tag = test_tag('d');
        let tx = "tx-secret-9f8e7d6c";
        let full_address =
            "kl1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqkg3qd0";
        let token = "123e4567-e89b-12d3-a456-426614174000";
        let jws = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature";
        let receipt = "receipt-secret-blob";
        let ctx = pending_context(Some(PendingSubmissionOrigin::Manual));
        let req = request(Some(tx), None);
        let sensitive_error = CommandError {
            code: ErrorCode::Network,
            message: Some(format!("{jws} {token} {full_address} {receipt}")),
            retry_after_ms: None,
        };
        let (record, lines) = crate::log::capture_test_lines(|| {
            record_submission_outcome(
                &dir,
                &req,
                PendingAttempt {
                    account_tag: Some(&tag),
                    context: Some(&ctx),
                    now_ms: 1_000,
                    wipe_epoch: pending_wipe_epoch(&dir),
                },
                &Err::<(), CommandError>(sensitive_error),
            )
        });
        assert_eq!(record.unwrap(), PendingStoreUpdate::Staged);
        assert!(lines.iter().any(|line| line.contains("stage=rust_record")));

        let req2 = request(Some("tx-superseded-secret"), None);
        let (decision, superseded_lines) = crate::log::capture_test_lines(|| {
            record_superseded_submission(
                Some(&dir),
                &req2,
                Some(&tag),
                Some(&tag),
                Some(&ctx),
                2_000,
                pending_wipe_epoch(&dir),
            )
        });
        assert!(matches!(decision, SupersededDecision::Recorded { .. }));
        assert!(
            superseded_lines
                .iter()
                .any(|line| line.contains("stage=rust_record"))
        );

        let gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let state = crate::core::CoreState::new(Ok(dir.clone()), gate);
        let (_, schedule_lines) =
            crate::log::capture_test_lines(|| schedule_replay(state.clone()));
        let (_, request_lines) =
            crate::log::capture_test_lines(|| request_replay(state.clone()));
        let paced_tx = "tx-paced-secret";
        let paced_req = request(Some(paced_tx), None);
        let (paced_outcome, paced_lines) = crate::log::capture_test_lines(|| {
            tauri::async_runtime::block_on(submit_appstore_paced(
                &state,
                paced_req,
                Some(&tag),
                replay_generation().wrapping_add(1),
            ))
        });
        assert!(matches!(paced_outcome, PacedSubmitOutcome::Superseded));
        assert!(
            paced_lines
                .iter()
                .any(|line| line.contains("stage=rust_paced"))
        );
        let cancel_line = replay_cancel_log_line("logout", 42);
        let verified_log = purchase_verification_log_line(
            DEFAULT_ANNUAL_PRODUCT_ID,
            &PurchaseResult::Purchased {
                transaction_id: "tx-verified-secret".to_owned(),
                original_transaction_id: "orig-verified-secret".to_owned(),
                product_id: Some(DEFAULT_ANNUAL_PRODUCT_ID.to_owned()),
                is_upgraded: Some(false),
                expiration_date: Some(1_000),
                renewal_info: Some(PurchaseRenewalInfo {
                    current_product_id: Some(DEFAULT_ANNUAL_PRODUCT_ID.to_owned()),
                    auto_renew_preference: Some(DEFAULT_QUARTERLY_PRODUCT_ID.to_owned()),
                    will_auto_renew: Some(true),
                }),
            },
        );
        assert!(verified_log.contains("stage=rust_purchase_verified"));
        assert!(!verified_log.contains("tx-verified-secret"));
        assert!(!verified_log.contains("orig-verified-secret"));
        assert!(!verified_log.contains("keel.membership"));

        for line in lines
            .iter()
            .chain(superseded_lines.iter())
            .chain(schedule_lines.iter())
            .chain(request_lines.iter())
            .chain(paced_lines.iter())
            .chain(std::iter::once(&cancel_line))
            .chain(std::iter::once(&verified_log))
        {
            for sensitive in [
                tx,
                "tx-superseded-secret",
                paced_tx,
                full_address,
                token,
                jws,
                receipt,
            ] {
                assert!(!line.contains(sensitive), "log leaked {sensitive}: {line}");
            }
            assert!(!line.contains("eyJ"), "log leaked a JWS-like value: {line}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn swift_storekit_logs_do_not_interpolate_sensitive_values() {
        let source =
            include_str!("../gen/apple/Sources/keel-ios/StoreKitBridge.swift");
        assert!(source.contains("NSLog(\"%@\", \"keel-ios: iap \\(message)\")"));
        let bodies = swift_log_call_bodies(source);
        assert!(!bodies.is_empty(), "Swift log calls were not found");
        for forbidden in [
            "transaction.id",
            "transaction.originalID",
            "originalTransactionId",
            "originalTransactionID",
            "\\(originalTransactionID",
            "transactionId",
            "tokenPointer",
            "\\(token",
            "\\(uuid",
            "\\(productId)",
            "\\(identifier",
            "\\(trimmed",
            "receipt",
            "jws",
            "JWS",
            "appAccountToken",
            "localizedDescription",
            "String(describing:",
            "String(reflecting:",
        ] {
            for body in &bodies {
                assert!(
                    !body.contains(forbidden),
                    "Swift log call leaks {forbidden}: {body}"
                );
            }
        }
    }
    #[test]
    fn conflict_hint_kind_whitelist_and_debug_redaction() {
        for (raw, kind) in [
            ("purchase", ConflictHintKind::Purchase),
            ("restore", ConflictHintKind::Restore),
            ("switch", ConflictHintKind::Switch),
            ("unknown", ConflictHintKind::Unknown),
        ] {
            assert_eq!(parse_conflict_hint_kind(raw), Some(kind));
        }
        for raw in ["", "PURCHASE", "other", "manual"] {
            assert_eq!(parse_conflict_hint_kind(raw), None);
        }
        let hint = PendingMembershipConflictHint {
            kind: ConflictHintKind::Purchase,
            at: 42,
        };
        let debug = format!("{hint:?}");
        assert!(debug.contains("Purchase"));
        assert!(debug.contains("42"));
    }

    #[test]
    fn conflict_hint_ttl_is_seven_days_and_purged_on_load_read_write() {
        let now = SystemClock::new().now_ms();
        let fresh = PendingMembershipConflictHint {
            kind: ConflictHintKind::Purchase,
            at: now,
        };
        assert!(fresh.is_fresh(now));
        assert!(fresh.is_fresh(now + CONFLICT_HINT_TTL_MS - 1));
        assert!(!fresh.is_fresh(now + CONFLICT_HINT_TTL_MS));
        let boundary = PendingMembershipConflictHint {
            kind: ConflictHintKind::Restore,
            at: now.saturating_sub(CONFLICT_HINT_TTL_MS),
        };
        assert!(!boundary.is_fresh(now));
        assert_eq!(CONFLICT_HINT_TTL_MS, 7 * 24 * 60 * 60 * 1000);

        let dir = temp_data_dir("hint-ttl");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let expired_at = now - CONFLICT_HINT_TTL_MS - 5_000;
        let store = serde_json::json!({
            "version": 1,
            "entries": [],
            "conflictHints": {
                tag_a.clone(): { "kind": "purchase", "at": expired_at },
                tag_b.clone(): { "kind": "restore", "at": now },
            }
        });
        write_file(&pending_path(&dir), store.to_string().as_bytes());
        let summary_a = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(!summary_a.pending);
        assert_eq!(summary_a.conflict_hint, None);
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw["conflictHints"].get(&tag_a).is_none());
        assert_eq!(raw["conflictHints"][&tag_b]["kind"], "restore");
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert!(!summary_b.pending);
        assert_eq!(
            summary_b.conflict_hint,
            Some(PendingMembershipConflictHint {
                kind: ConflictHintKind::Restore,
                at: now,
            })
        );

        // Old stores without conflictHints parse unchanged and are not rewritten.
        let dir_old = temp_data_dir("hint-old-file");
        let old = br#"{"version":1,"entries":[]}"#;
        write_file(&pending_path(&dir_old), old);
        let summary = pending_membership_summary(&dir_old, Some(&tag_a)).unwrap();
        assert!(!summary.pending);
        assert_eq!(summary.conflict_hint, None);
        assert_eq!(std::fs::read(pending_path(&dir_old)).unwrap(), old.to_vec());
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir_old);
    }

    #[test]
    fn conflict_hint_invalid_entries_are_dropped_and_counted() {
        let tag = test_tag('a');
        let now = SystemClock::new().now_ms();
        let text = format!(
            r#"{{"version":1,"entries":[],"conflictHints":{{"bad":{{"kind":"purchase","at":{now}}},"{tag}":{{"kind":"mystery","at":{now}}}}},"lastErrors":{{"bad":"INVALID_INPUT"}}}}"#
        );
        match parse_pending_text(&text, now).unwrap() {
            PendingParse::V1 {
                conflict_hints,
                conflict_hints_dropped,
                dropped,
                ..
            } => {
                assert!(conflict_hints.is_empty());
                assert_eq!(conflict_hints_dropped, 2);
                assert_eq!(dropped, 3);
            }
            _ => panic!("expected v1 parse"),
        }
        let malformed_map = format!(
            r#"{{"version":1,"entries":[],"conflictHints":["{tag}"]}}"#
        );
        match parse_pending_text(&malformed_map, now).unwrap() {
            PendingParse::V1 {
                conflict_hints_dropped,
                dropped,
                ..
            } => {
                assert_eq!(conflict_hints_dropped, 1);
                assert_eq!(dropped, 1);
            }
            _ => panic!("expected v1 parse"),
        }
    }

    #[test]
    fn record_conflict_hint_is_idempotent_isolated_and_summary_early_return() {
        let _guard = REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("hint-record");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');

        // None/invalid tag is a no-op and creates no file.
        record_conflict_hint(&dir, None, ConflictHintKind::Purchase).unwrap();
        record_conflict_hint(&dir, Some("not-a-tag"), ConflictHintKind::Purchase).unwrap();
        assert!(!pending_path(&dir).exists());

        record_conflict_hint(&dir, Some(&tag_a), ConflictHintKind::Purchase).unwrap();
        assert!(pending_path(&dir).exists());
        assert_eq!(suppression_marker_count_for_tests(), 0);
        // No pending entries: summary must still be pending:false + hint.
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert!(!summary.pending);
        assert_eq!(summary.count, 0);
        let hint = summary.conflict_hint.expect("hint");
        assert_eq!(hint.kind, ConflictHintKind::Purchase);
        assert!(hint.is_fresh(SystemClock::new().now_ms()));
        let json = serde_json::to_string(&summary).unwrap();
        assert!(json.contains("\"pending\":false"));
        assert!(json.contains("\"conflictHint\""));
        assert!(!json.contains(&tag_a));
        assert!(!json.contains("tx-"));

        // Another account is isolated.
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag_b))
                .unwrap()
                .conflict_hint,
            None
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        let object = raw["conflictHints"].as_object().unwrap();
        assert_eq!(object.len(), 1);
        assert!(object.contains_key(&tag_a));
        assert!(raw.get("lastErrors").is_none());

        // Repeating the same kind keeps one bucket and leaves lastErrors alone.
        record_permanent(
            &dir,
            &request(Some("tx-secret-hint"), None),
            Some(&tag_a),
            SystemClock::new().now_ms(),
            ErrorCode::InvalidInput,
        )
        .unwrap();
        record_conflict_hint(&dir, Some(&tag_a), ConflictHintKind::Purchase).unwrap();
        record_conflict_hint(&dir, Some(&tag_a), ConflictHintKind::Purchase).unwrap();
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(
            summary.last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        assert_eq!(
            summary.conflict_hint.map(|hint| hint.kind),
            Some(ConflictHintKind::Purchase)
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert_eq!(raw["conflictHints"].as_object().unwrap().len(), 1);
        assert!(!raw.to_string().contains("tx-secret-hint"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_conflict_hint_only_removes_target_bucket_and_is_strict_on_missing_or_corrupt() {
        let dir_missing = temp_data_dir("hint-clear-missing");
        let tag = test_tag('a');
        clear_conflict_hint(&dir_missing, Some(&tag)).unwrap();
        clear_conflict_hint(&dir_missing, None).unwrap();
        assert!(!pending_path(&dir_missing).exists());
        assert!(!pending_path(&dir_missing).parent().unwrap().exists());
        clear_conflict_hint(&dir_missing, Some("not-a-tag")).unwrap();
        assert!(!pending_path(&dir_missing).exists());
        let _ = std::fs::remove_dir_all(&dir_missing);

        let dir_corrupt = temp_data_dir("hint-clear-corrupt");
        let corrupt = b"{broken";
        write_file(&pending_path(&dir_corrupt), corrupt);
        let error = clear_conflict_hint(&dir_corrupt, Some(&tag)).unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(
            std::fs::read(pending_path(&dir_corrupt)).unwrap(),
            corrupt.to_vec()
        );
        assert!(!pending_quarantine_path(&dir_corrupt).exists());
        let _ = std::fs::remove_dir_all(&dir_corrupt);

        let dir_future = temp_data_dir("hint-clear-future");
        let future = br#"{"version":2,"entries":[]}"#;
        write_file(&pending_path(&dir_future), future);
        let error = clear_conflict_hint(&dir_future, Some(&tag)).unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(
            std::fs::read(pending_path(&dir_future)).unwrap(),
            future.to_vec()
        );
        let _ = std::fs::remove_dir_all(&dir_future);

        let dir = temp_data_dir("hint-clear-only");
        let tag_b = test_tag('b');
        let now = SystemClock::new().now_ms();
        let entry = serde_json::json!({
            "kind": "purchase",
            "transactionId": "tx-keep-entry",
            "accountTag": tag.clone(),
            "startedAt": now,
            "lastAttemptAt": now,
            "retryAfterMs": 0,
        });
        let store = serde_json::json!({
            "version": 1,
            "entries": [entry],
            "lastErrors": { tag.clone(): "INVALID_INPUT" },
            "conflictHints": {
                tag.clone(): { "kind": "purchase", "at": now },
                tag_b.clone(): { "kind": "restore", "at": now },
            }
        });
        write_file(&pending_path(&dir), store.to_string().as_bytes());
        clear_conflict_hint(&dir, Some(&tag)).unwrap();
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw["conflictHints"].get(&tag).is_none());
        assert_eq!(raw["conflictHints"][&tag_b]["kind"], "restore");
        assert_eq!(raw["lastErrors"][&tag], "INVALID_INPUT");
        assert_eq!(raw["entries"].as_array().unwrap().len(), 1);
        assert_eq!(raw["entries"][0]["transactionId"], "tx-keep-entry");
        // Clearing an absent tag does not rewrite the file.
        let before = std::fs::read(pending_path(&dir)).unwrap();
        clear_conflict_hint(&dir, Some(&test_tag('c'))).unwrap();
        assert_eq!(std::fs::read(pending_path(&dir)).unwrap(), before);
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(
            summary_b.conflict_hint.map(|hint| hint.kind),
            Some(ConflictHintKind::Restore)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_last_error_and_hint_clears_both_persists_hint_only_and_emits_event() {
        let _guard = REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("clear-both");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        let now = SystemClock::new().now_ms();
        let store = serde_json::json!({
            "version": 1,
            "entries": [],
            "lastErrors": { tag_a.clone(): "INVALID_INPUT" },
            "conflictHints": {
                tag_a.clone(): { "kind": "purchase", "at": now },
                tag_b.clone(): { "kind": "restore", "at": now },
            }
        });
        write_file(&pending_path(&dir), store.to_string().as_bytes());
        // clear_last_error keeps its narrow lastErrors-only meaning.
        clear_last_error(&dir, Some(&tag_a)).unwrap();
        let summary = pending_membership_summary(&dir, Some(&tag_a)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(
            summary.conflict_hint.map(|hint| hint.kind),
            Some(ConflictHintKind::Purchase)
        );
        // clear_last_error_and_hint removes both for A and leaves B alone.
        let before_events = pending_event_count_for_tests();
        clear_last_error_and_hint(&dir, Some(&tag_a)).unwrap();
        assert!(pending_event_count_for_tests() > before_events);
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("lastErrors").is_none());
        assert!(raw["conflictHints"].get(&tag_a).is_none());
        assert_eq!(raw["conflictHints"][&tag_b]["kind"], "restore");

        // Hint-only removal (no lastErrors change) still persists and emits.
        let before_raw = std::fs::read(pending_path(&dir)).unwrap();
        let before_events = pending_event_count_for_tests();
        clear_last_error_and_hint(&dir, Some(&tag_b)).unwrap();
        assert!(pending_event_count_for_tests() > before_events);
        let after_raw = std::fs::read(pending_path(&dir)).unwrap();
        assert_ne!(after_raw, before_raw);
        let summary_b = pending_membership_summary(&dir, Some(&tag_b)).unwrap();
        assert_eq!(summary_b.conflict_hint, None);

        // No-op paths never write.
        let before_raw = std::fs::read(pending_path(&dir)).unwrap();
        clear_last_error_and_hint(&dir, Some(&tag_b)).unwrap();
        clear_last_error_and_hint(&dir, None).unwrap();
        clear_last_error_and_hint(&dir, Some("not-a-tag")).unwrap();
        assert_eq!(std::fs::read(pending_path(&dir)).unwrap(), before_raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn suppression_markers_clear_on_account_switch_and_full_wipe() {
        let _guard = REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("markers");
        let tag_a = test_tag('a');
        let tag_b = test_tag('b');
        clear_all_suppression_markers();
        insert_suppression_marker_for_tests(&tag_a);
        insert_suppression_marker_for_tests(&tag_b);
        assert_eq!(suppression_marker_count_for_tests(), 2);
        clear_suppression_markers_for_account(&tag_a);
        assert_eq!(suppression_marker_count_for_tests(), 1);
        insert_suppression_marker_for_tests(&tag_a);
        clear_pending_store(&dir).unwrap();
        assert_eq!(suppression_marker_count_for_tests(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn fake_membership_status() -> MembershipStatus {
        MembershipStatus {
            active: true,
            until: 123,
            tier: "annual".to_owned(),
            source: "ios".to_owned(),
            enforced: None,
            product_id: None,
            auto_renew: None,
            pending_product_id: None,
        }
    }

    struct FakeSubmitOwnedBridge {
        snapshot: Mutex<Option<Result<Vec<String>, CommandError>>>,
        submit: Mutex<Option<Result<MembershipStatus, CommandError>>>,
        finish_results: Mutex<std::collections::VecDeque<Result<(), CommandError>>>,
        discard_fail: bool,
        pause_snapshot: bool,
        pause_submit: bool,
        snapshot_started: tokio::sync::Notify,
        snapshot_release: tokio::sync::Notify,
        submit_started: tokio::sync::Notify,
        submit_release: tokio::sync::Notify,
        snapshot_calls: Mutex<Vec<String>>,
        submit_calls: Mutex<Vec<AppStoreVerifyRequest>>,
        finish_calls: Mutex<Vec<(String, FinishTargetKind)>>,
        discard_calls: Mutex<Vec<(String, FinishTargetKind)>>,
        current_account_tag: Mutex<Option<String>>,
    }

    impl FakeSubmitOwnedBridge {
        fn new(
            snapshot: Result<Vec<String>, CommandError>,
            submit: Result<MembershipStatus, CommandError>,
        ) -> Self {
            Self {
                snapshot: Mutex::new(Some(snapshot)),
                submit: Mutex::new(Some(submit)),
                finish_results: Mutex::new(std::collections::VecDeque::new()),
                discard_fail: false,
                pause_snapshot: false,
                pause_submit: false,
                snapshot_started: tokio::sync::Notify::new(),
                snapshot_release: tokio::sync::Notify::new(),
                submit_started: tokio::sync::Notify::new(),
                submit_release: tokio::sync::Notify::new(),
                snapshot_calls: Mutex::new(Vec::new()),
                submit_calls: Mutex::new(Vec::new()),
                finish_calls: Mutex::new(Vec::new()),
                discard_calls: Mutex::new(Vec::new()),
                current_account_tag: Mutex::new(None),
            }
        }

        fn set_current_account_tag(&self, tag: Option<&str>) {
            *self
                .current_account_tag
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = tag.map(str::to_owned);
        }
    }

    impl SubmitOwnedBridge for FakeSubmitOwnedBridge {
        fn submit<'a>(
            &'a self,
            request: AppStoreVerifyRequest,
        ) -> BridgeFuture<'a, Result<MembershipStatus, CommandError>> {
            Box::pin(async move {
                self.submit_calls
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(request);
                if self.pause_submit {
                    self.submit_started.notify_one();
                    self.submit_release.notified().await;
                }
                self.submit
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take()
                    .unwrap_or_else(|| Err(internal()))
            })
        }

        fn snapshot<'a>(
            &'a self,
            original_transaction_id: String,
        ) -> BridgeFuture<'a, Result<Vec<String>, CommandError>> {
            Box::pin(async move {
                self.snapshot_calls
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(original_transaction_id);
                if self.pause_snapshot {
                    self.snapshot_started.notify_one();
                    self.snapshot_release.notified().await;
                }
                self.snapshot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take()
                    .unwrap_or_else(|| Err(internal()))
            })
        }

        fn finish<'a>(
            &'a self,
            identifier: String,
            kind: FinishTargetKind,
        ) -> BridgeFuture<'a, Result<(), CommandError>> {
            Box::pin(async move {
                self.finish_calls
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push((identifier, kind));
                self.finish_results
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .pop_front()
                    .unwrap_or(Ok(()))
            })
        }

        fn discard<'a>(
            &'a self,
            identifiers: String,
            kind: FinishTargetKind,
        ) -> BridgeFuture<'a, Result<u64, CommandError>> {
            Box::pin(async move {
                self.discard_calls
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push((identifiers, kind));
                if self.discard_fail {
                    Err(internal())
                } else {
                    Ok(0)
                }
            })
        }

        fn current_account_tag(&self) -> Option<String> {
            self.current_account_tag
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    #[test]
    fn subscription_audit_validation_parse_and_error_mapping() {
        let default = vec![
            DEFAULT_QUARTERLY_PRODUCT_ID.to_owned(),
            DEFAULT_ANNUAL_PRODUCT_ID.to_owned(),
        ];
        assert_eq!(validate_audit_product_ids(default.clone()).unwrap(), default);
        let trimmed = vec![
            format!(" {DEFAULT_ANNUAL_PRODUCT_ID} "),
            DEFAULT_QUARTERLY_PRODUCT_ID.to_owned(),
        ];
        assert_eq!(
            validate_audit_product_ids(trimmed).unwrap(),
            vec![
                DEFAULT_ANNUAL_PRODUCT_ID.to_owned(),
                DEFAULT_QUARTERLY_PRODUCT_ID.to_owned()
            ]
        );
        for invalid in [
            vec![],
            vec![DEFAULT_ANNUAL_PRODUCT_ID.to_owned(); 2],
            vec!["".to_owned()],
            vec!["other.product".to_owned()],
        ] {
            assert_eq!(
                validate_audit_product_ids(invalid).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }

        let parsed = parse_subscription_audit(&serde_json::json!({
            "chains": [
                {
                    "originalTransactionId": "2000000001",
                    "productId": DEFAULT_ANNUAL_PRODUCT_ID,
                    "state": "active",
                    "expiresAtMs": 1700000000000u64
                },
                {
                    "originalTransactionId": "2000000002",
                    "productId": DEFAULT_QUARTERLY_PRODUCT_ID,
                    "state": "revoked",
                    "revokedAtMs": 1700000000001u64
                },
                {
                    "originalTransactionId": "2000000003",
                    "productId": DEFAULT_ANNUAL_PRODUCT_ID,
                    "state": "billing_retry"
                },
                {
                    "originalTransactionId": "2000000004",
                    "productId": DEFAULT_ANNUAL_PRODUCT_ID,
                    "state": "unknown"
                }
            ]
        }))
        .expect("audit parse");
        assert_eq!(parsed.chains.len(), 4);
        assert_eq!(parsed.chains[0].state, SubscriptionAuditState::Active);
        assert_eq!(parsed.chains[0].expires_at_ms, Some(1_700_000_000_000));
        assert_eq!(parsed.chains[1].state, SubscriptionAuditState::Revoked);
        assert_eq!(parsed.chains[1].revoked_at_ms, Some(1_700_000_000_001));
        assert_eq!(parsed.chains[2].state, SubscriptionAuditState::BillingRetry);
        assert_eq!(parsed.chains[3].state, SubscriptionAuditState::Unknown);
        let debug = format!("{parsed:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("2000000001"));
        let json = serde_json::to_value(&parsed).unwrap();
        assert_eq!(json["chains"][0]["originalTransactionId"], "2000000001");
        assert_eq!(json["chains"][2]["productId"], DEFAULT_ANNUAL_PRODUCT_ID);
        assert!(json["chains"][2].get("expiresAtMs").is_none());
        assert_eq!(
            parse_subscription_audit_state("grace"),
            Some(SubscriptionAuditState::Grace)
        );
        assert_eq!(
            parse_subscription_audit_state("expired"),
            Some(SubscriptionAuditState::Expired)
        );
        assert_eq!(parse_subscription_audit_state("mystery"), None);

        for bad in [
            serde_json::json!({"chains": "bad"}),
            serde_json::json!({"chains": [1]}),
            serde_json::json!({"chains": [{"originalTransactionId": "1", "productId": "other", "state": "active"}]}),
            serde_json::json!({"chains": [{"originalTransactionId": "1", "productId": DEFAULT_ANNUAL_PRODUCT_ID, "state": "mystery"}]}),
            serde_json::json!({"chains": [{"originalTransactionId": "1", "productId": DEFAULT_ANNUAL_PRODUCT_ID, "state": "active", "expiresAtMs": -1}]}),
            serde_json::json!({"chains": [
                {"originalTransactionId": "1", "productId": DEFAULT_ANNUAL_PRODUCT_ID, "state": "active"},
                {"originalTransactionId": "1", "productId": DEFAULT_ANNUAL_PRODUCT_ID, "state": "expired"}
            ]}),
            serde_json::json!({"chains": (1..=5).map(|i| serde_json::json!({
                "originalTransactionId": i.to_string(),
                "productId": DEFAULT_ANNUAL_PRODUCT_ID,
                "state": "active"
            })).collect::<Vec<_>>() }),
        ] {
            assert_eq!(
                parse_subscription_audit(&bad).unwrap_err().code,
                ErrorCode::Internal
            );
        }

        assert_eq!(
            parse_unfinished_snapshot(&serde_json::json!(["2", "1"])).unwrap(),
            vec!["2".to_owned(), "1".to_owned()]
        );
        assert!(parse_unfinished_snapshot(&serde_json::json!([])).unwrap().is_empty());
        assert!(parse_unfinished_snapshot(&serde_json::json!(["1", "1"])).is_err());
        assert!(parse_unfinished_snapshot(&serde_json::json!(["",])).is_err());
        let at_limit: Vec<String> = (0..MAX_UNFINISHED_SNAPSHOT_IDS)
            .map(|index| index.to_string())
            .collect();
        assert_eq!(
            parse_unfinished_snapshot(&serde_json::json!(at_limit))
                .unwrap()
                .len(),
            MAX_UNFINISHED_SNAPSHOT_IDS
        );
        let over_limit: Vec<String> = (0..=MAX_UNFINISHED_SNAPSHOT_IDS)
            .map(|index| index.to_string())
            .collect();
        assert_eq!(
            parse_unfinished_snapshot(&serde_json::json!(over_limit))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            parse_discard_queued(&serde_json::json!({"discarded": 2})).unwrap(),
            2
        );
        assert!(parse_discard_queued(&serde_json::json!({})).is_err());

        for code in ["products_failed", "audit_failed", "audit_cancelled"] {
            let text = format!(r#"{{"ok":false,"error":{{"code":"{code}"}}}}"#);
            assert_eq!(
                parse_envelope(&text).unwrap_err().code,
                ErrorCode::AppstoreUnavailable,
                "{code}"
            );
        }
        assert_eq!(
            parse_envelope(r#"{"ok":false,"error":{"code":"invalid_product"}}"#)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }

    #[tokio::test]
    async fn subscription_audit_host_stub_fails_closed_after_validation() {
        let ids = vec![DEFAULT_ANNUAL_PRODUCT_ID.to_owned()];
        #[cfg(not(target_os = "ios"))]
        assert_eq!(
            subscription_audit(ids.clone(), false).await.unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            subscription_audit(Vec::new(), false).await.unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[tokio::test]
    async fn submit_owned_success_exact_finish_discard_and_tombstone() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-success");
        let tag = test_tag('a');
        let bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000003".to_owned(), "2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        let result = run_submit_owned(
            &bridge,
            &dir,
            &tag,
            " 2000000001 ".to_owned(),
        )
        .await
        .expect("submit owned success");
        assert_eq!(result, fake_membership_status());
        assert_eq!(
            bridge.snapshot_calls.lock().unwrap().clone(),
            vec!["2000000001".to_owned()]
        );
        let submits = bridge.submit_calls.lock().unwrap().clone();
        assert_eq!(submits.len(), 1);
        assert_eq!(submits[0].transaction_id, None);
        assert_eq!(
            submits[0].original_transaction_id.as_deref(),
            Some("2000000001")
        );
        assert_eq!(
            bridge.finish_calls.lock().unwrap().clone(),
            vec![
                ("2000000002".to_owned(), FinishTargetKind::Transaction),
                ("2000000003".to_owned(), FinishTargetKind::Transaction),
            ]
        );
        assert_eq!(
            bridge.discard_calls.lock().unwrap().clone(),
            vec![(
                "2000000002,2000000003".to_owned(),
                FinishTargetKind::Transaction
            )]
        );
        assert!(!pending_path(&dir).exists());
        assert_eq!(suppression_marker_count_for_tests(), 1);
        let old_tx = PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        let new_tx = PendingPurchaseTransaction {
            transaction_id: "2000000099".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        // Tombstone filters the finished snapshot id one last time; the next
        // drain containing only a new same-chain transaction is not suppressed
        // and drops the tombstone.
        assert!(filter_pending_transactions(vec![old_tx.clone()]).is_empty());
        assert_eq!(suppression_marker_count_for_tests(), 1);
        assert_eq!(
            filter_pending_transactions(vec![new_tx.clone()]),
            vec![new_tx.clone()]
        );
        assert_eq!(suppression_marker_count_for_tests(), 0);
        // A tombstone is also removed by an empty confirmation drain.
        let bridge2 = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        run_submit_owned(&bridge2, &dir, &tag, "2000000001".to_owned())
            .await
            .expect("second submit");
        assert!(filter_pending_transactions(vec![old_tx.clone()]).is_empty());
        assert_eq!(suppression_marker_count_for_tests(), 1);
        assert!(filter_pending_transactions(Vec::new()).is_empty());
        assert_eq!(suppression_marker_count_for_tests(), 0);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_409_writes_hint_and_finishes_but_keeps_last_errors() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-409");
        let tag = test_tag('a');
        let other_tag = test_tag('b');
        let now = SystemClock::new().now_ms();
        // Same-chain staged entry and lastError are seeded; another chain stays.
        assert!(record_retryable(
            &dir,
            &request(None, Some("2000000001")),
            Some(&tag),
            Some(&pending_context(Some(PendingSubmissionOrigin::Manual))),
            now,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert!(record_retryable(
            &dir,
            &request(Some("2000000002"), None),
            Some(&tag),
            None,
            now,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert!(record_retryable(
            &dir,
            &request(Some("other-tx"), None),
            Some(&tag),
            None,
            now,
            CommandError::new(ErrorCode::Network),
        )
        .unwrap());
        assert_eq!(
            record_permanent(
                &dir,
                &request(Some("invalid-tx"), None),
                Some(&tag),
                now,
                ErrorCode::InvalidInput,
            )
            .unwrap(),
            PendingStoreUpdate::Cleared
        );
        let bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Err(CommandError::new(ErrorCode::MembershipConflict)),
        );
        bridge.set_current_account_tag(Some(&tag));
        let error = run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
            .await
            .expect_err("conflict");
        assert_eq!(error.code, ErrorCode::MembershipConflict);
        // Registration removed only the same-chain staged entry.
        let entries = pending_list(&dir).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].transaction_id.as_deref(), Some("other-tx"));
        // 409 wrote only the purchase hint; INVALID_INPUT lastError survives.
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(
            summary.last_error,
            Some(PendingMembershipLastError::InvalidInput)
        );
        assert_eq!(
            summary.conflict_hint.map(|hint| hint.kind),
            Some(ConflictHintKind::Purchase)
        );
        assert_eq!(
            pending_membership_summary(&dir, Some(&other_tag))
                .unwrap()
                .conflict_hint,
            None
        );
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(pending_path(&dir)).unwrap()).unwrap();
        assert!(raw.get("conflictHints").is_some());
        assert!(raw["lastErrors"].get(&tag).is_some());
        assert_eq!(
            bridge.finish_calls.lock().unwrap().clone(),
            vec![("2000000002".to_owned(), FinishTargetKind::Transaction)]
        );
        assert_eq!(
            bridge.discard_calls.lock().unwrap().clone(),
            vec![(
                "2000000002".to_owned(),
                FinishTargetKind::Transaction
            )]
        );
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_invalid_input_finishes_without_hint_or_pending_writes() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-invalid");
        let tag = test_tag('a');
        let bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Err(CommandError::new(ErrorCode::InvalidInput)),
        );
        let error = run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
            .await
            .expect_err("invalid input");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(
            bridge.finish_calls.lock().unwrap().clone(),
            vec![("2000000002".to_owned(), FinishTargetKind::Transaction)]
        );
        assert_eq!(bridge.discard_calls.lock().unwrap().len(), 1);
        assert!(!pending_path(&dir).exists());
        let summary = pending_membership_summary(&dir, Some(&tag)).unwrap();
        assert_eq!(summary.last_error, None);
        assert_eq!(summary.conflict_hint, None);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_retryable_and_exceptional_errors_never_finish_or_write() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let tag = test_tag('a');
        for (idx, code) in [
            ErrorCode::RateLimited,
            ErrorCode::AppstoreUnavailable,
            ErrorCode::Network,
            ErrorCode::AuthFailed,
            ErrorCode::Internal,
            ErrorCode::VaultLocked,
        ]
        .into_iter()
        .enumerate()
        {
            clear_all_suppression_markers();
            let dir = temp_data_dir(&format!("submit-owned-retry-{idx}"));
            let bridge = FakeSubmitOwnedBridge::new(
                Ok(vec!["2000000002".to_owned()]),
                Err(CommandError::new(code)),
            );
            let error = run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
                .await
                .expect_err("retryable");
            assert_eq!(error.code, code);
            assert!(bridge.finish_calls.lock().unwrap().is_empty(), "{code:?}");
            assert!(bridge.discard_calls.lock().unwrap().is_empty(), "{code:?}");
            assert!(!pending_path(&dir).exists(), "{code:?}");
            assert_eq!(suppression_marker_count_for_tests(), 1);
            // Marker keeps suppressing the snapshot id, not a new chain tx.
            let old_tx = PendingPurchaseTransaction {
                transaction_id: "2000000002".to_owned(),
                original_transaction_id: "2000000001".to_owned(),
            };
            assert!(filter_pending_transactions(vec![old_tx]).is_empty());
            assert_eq!(suppression_marker_count_for_tests(), 1);
            let new_tx = PendingPurchaseTransaction {
                transaction_id: "2000000099".to_owned(),
                original_transaction_id: "2000000001".to_owned(),
            };
            assert_eq!(
                filter_pending_transactions(vec![new_tx.clone()]),
                vec![new_tx]
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
        clear_all_suppression_markers();
    }

    #[tokio::test]
    async fn submit_owned_snapshot_failure_uses_original_fallback_with_ttl() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-fallback");
        let tag = test_tag('a');
        let bridge = FakeSubmitOwnedBridge::new(
            Err(CommandError::new(ErrorCode::Internal)),
            Ok(fake_membership_status()),
        );
        run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
            .await
            .expect("fallback success");
        assert_eq!(
            bridge.finish_calls.lock().unwrap().clone(),
            vec![(
                "2000000001".to_owned(),
                FinishTargetKind::OriginalTransaction
            )]
        );
        assert_eq!(
            bridge.discard_calls.lock().unwrap().clone(),
            vec![(
                "2000000001".to_owned(),
                FinishTargetKind::OriginalTransaction
            )]
        );
        {
            let markers = suppression_markers();
            let marker = markers.get(&tag).unwrap().first().unwrap();
            assert!(marker.snapshot_failed);
            assert!(marker.tombstone);
            let expires_at = marker.fallback_expires_at_ms.expect("fallback ttl");
            assert!(expires_at >= marker.captured_at_ms + SUBMISSION_FALLBACK_TTL_MS);
            assert!(marker.is_active(expires_at - 1));
            assert!(!marker.is_active(expires_at));
            assert!(marker.fallback_ttl_expired_at(expires_at));
        }
        let pending = PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        assert!(filter_pending_transactions(vec![pending]).is_empty());
        let actions = plan_probe_marker_cleanup(&tag);
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].identifiers, "2000000001");
        assert_eq!(actions[0].kind, FinishTargetKind::OriginalTransaction);
        assert!(actions[0].discard_queued);
        // Host stub discard fails closed: tombstone is retained for retry.
        cleanup_submission_markers_on_probe(Some(&tag)).await;
        assert_eq!(suppression_marker_count_for_tests(), 1);
        clear_all_suppression_markers();

        // A snapshot-failed fallback marker without a finish (retryable
        // error) stays active until the next probe review first clears the
        // Swift queued store by original id (discard_queued=true) and only
        // then drops the marker. Host stub discard fails closed, so the
        // marker remains until a successful bridge discard.
        let bridge_retry = FakeSubmitOwnedBridge::new(
            Err(CommandError::new(ErrorCode::Internal)),
            Err(CommandError::new(ErrorCode::RateLimited)),
        );
        run_submit_owned(&bridge_retry, &dir, &tag, "2000000001".to_owned())
            .await
            .expect_err("retryable fallback");
        {
            let markers = suppression_markers();
            let marker = markers.get(&tag).unwrap().first().unwrap();
            assert!(marker.snapshot_failed);
            assert!(!marker.tombstone);
            assert!(marker.fallback_expires_at_ms.is_some());
        }
        assert!(filter_pending_transactions(vec![PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        }])
        .is_empty());
        let actions = plan_probe_marker_cleanup(&tag);
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].identifiers, "2000000001");
        assert_eq!(actions[0].kind, FinishTargetKind::OriginalTransaction);
        assert!(actions[0].discard_queued);
        cleanup_submission_markers_on_probe(Some(&tag)).await;
        assert_eq!(suppression_marker_count_for_tests(), 1);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_marker_coarse_to_snapshot_window_and_concurrent_paths() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-window");
        let tag = test_tag('a');
        // Pause at snapshot: coarse marker (originalID) is active.
        let mut fake = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        fake.pause_snapshot = true;
        fake.pause_submit = true;
        let bridge = std::sync::Arc::new(fake);
        let task_bridge = std::sync::Arc::clone(&bridge);
        let task_dir = dir.clone();
        let task_tag = tag.clone();
        let handle = tokio::spawn(async move {
            run_submit_owned(
                task_bridge.as_ref(),
                &task_dir,
                &task_tag,
                "2000000001".to_owned(),
            )
            .await
        });
        bridge.snapshot_started.notified().await;
        let original_request = request(None, Some("2000000001"));
        assert!(submission_suppressed_for(Some(&tag), &original_request));
        assert!(!submission_suppressed_for(Some(&test_tag('b')), &original_request));
        assert!(bridge.finish_calls.lock().unwrap().is_empty());
        assert!(bridge.discard_calls.lock().unwrap().is_empty());
        let pending_old = PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        let pending_new = PendingPurchaseTransaction {
            transaction_id: "2000000099".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        // Coarse window filters the same chain result layer.
        assert!(filter_pending_transactions(vec![pending_old.clone()]).is_empty());
        // Concurrent paced submission is suppressed before touching state.
        let dummy_gate = std::sync::Arc::new(keel_session::StorageGate::new(dir.clone()));
        let dummy_state = crate::core::CoreState::new(Ok(dir.clone()), dummy_gate);
        let paced = submit_appstore_paced(
            &dummy_state,
            original_request.clone(),
            Some(&tag),
            replay_generation(),
        )
        .await;
        assert!(matches!(paced, PacedSubmitOutcome::Suppressed));
        // Replay loop pre-check uses the same marker and skips without side
        // effects (no pending store/lastErrors writes).
        assert!(replay_submission_suppressed(Some(&tag), &original_request));
        assert!(!replay_submission_suppressed(
            Some(&tag),
            &request(Some("2000000099"), None)
        ));
        assert!(!pending_path(&dir).exists());
        bridge.snapshot_release.notify_one();
        // Wait until submit is in flight; marker is now tightened to the
        // snapshot id set.
        bridge.submit_started.notified().await;
        // Snapshot tightened: originalID-only requests no longer match.
        assert!(!submission_suppressed_for(Some(&tag), &original_request));
        assert!(submission_suppressed_for(
            Some(&tag),
            &request(Some("2000000002"), None)
        ));
        assert!(!submission_suppressed_for(
            Some(&tag),
            &request(Some("2000000099"), None)
        ));
        assert!(filter_pending_transactions(vec![pending_old.clone()]).is_empty());
        assert_eq!(
            filter_pending_transactions(vec![pending_new.clone()]),
            vec![pending_new]
        );
        bridge.submit_release.notify_one();
        let result = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("task timeout")
            .expect("join")
            .expect("submit owned");
        assert_eq!(result, fake_membership_status());
        assert_eq!(bridge.finish_calls.lock().unwrap().len(), 1);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_bridge_errors_keep_marker_or_tombstone() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-bridge-errors");
        let tag = test_tag('a');

        // Finish bridge error: marker stays active (not tombstone), no discard.
        let bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        bridge
            .finish_results
            .lock()
            .unwrap()
            .push_back(Err(CommandError::new(ErrorCode::Internal)));
        run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
            .await
            .expect("status despite finish error");
        assert_eq!(bridge.finish_calls.lock().unwrap().len(), 1);
        assert!(bridge.discard_calls.lock().unwrap().is_empty());
        {
            let markers = suppression_markers();
            let marker = markers.get(&tag).unwrap().first().unwrap();
            assert!(!marker.tombstone);
            assert!(marker.finish_bridge_failed);
        }
        let actions = plan_probe_marker_cleanup(&tag);
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].identifiers, "2000000002");
        assert_eq!(actions[0].kind, FinishTargetKind::Transaction);
        assert!(actions[0].discard_queued);
        let old_tx = PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        };
        assert!(filter_pending_transactions(vec![old_tx.clone()]).is_empty());
        clear_all_suppression_markers();

        // Discard bridge error: finish succeeded, marker becomes a tombstone
        // and filters queued output until a drain confirms absence.
        let mut bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        bridge.discard_fail = true;
        run_submit_owned(&bridge, &dir, &tag, "2000000001".to_owned())
            .await
            .expect("status despite discard error");
        assert_eq!(bridge.discard_calls.lock().unwrap().len(), 1);
        {
            let markers = suppression_markers();
            let marker = markers.get(&tag).unwrap().first().unwrap();
            assert!(marker.tombstone);
        }
        assert!(filter_pending_transactions(vec![old_tx.clone()]).is_empty());
        assert_eq!(suppression_marker_count_for_tests(), 1);
        assert!(filter_pending_transactions(Vec::new()).is_empty());
        assert_eq!(suppression_marker_count_for_tests(), 0);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_invalid_id_rejects_before_marker_or_bridge() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-invalid-id");
        let tag = test_tag('a');
        let bridge = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Ok(fake_membership_status()),
        );
        let error = run_submit_owned(&bridge, &dir, &tag, "   ".to_owned())
            .await
            .expect_err("blank id");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(suppression_marker_count_for_tests(), 0);
        assert!(bridge.snapshot_calls.lock().unwrap().is_empty());
        assert!(bridge.submit_calls.lock().unwrap().is_empty());
        let too_long = "1".repeat(MAX_TRANSACTION_ID_CHARS + 1);
        let error = run_submit_owned(&bridge, &dir, &tag, too_long)
            .await
            .expect_err("too long");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(suppression_marker_count_for_tests(), 0);
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn record_conflict_hint_guarded_rejects_epoch_or_account_mismatch_without_writing() {
        let _guard = REPLAY_TEST_LOCK.blocking_lock();
        let dir = temp_data_dir("conflict-hint-guarded");
        let tag = test_tag('a');
        let other = test_tag('b');
        let epoch = pending_wipe_epoch(&dir);
        assert_eq!(
            record_conflict_hint_guarded(&dir, Some(&tag), ConflictHintKind::Purchase, epoch, None)
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert!(!pending_path(&dir).exists());
        assert_eq!(
            record_conflict_hint_guarded(
                &dir,
                Some(&tag),
                ConflictHintKind::Purchase,
                epoch,
                Some(&other),
            )
            .unwrap_err()
            .code,
            ErrorCode::Internal
        );
        assert!(!pending_path(&dir).exists());
        record_conflict_hint_guarded(
            &dir,
            Some(&tag),
            ConflictHintKind::Purchase,
            epoch,
            Some(&tag),
        )
        .expect("guarded write");
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag))
                .unwrap()
                .conflict_hint
                .map(|hint| hint.kind),
            Some(ConflictHintKind::Purchase)
        );
        clear_pending_store(&dir).unwrap();
        assert!(!pending_path(&dir).exists());
        let new_epoch = pending_wipe_epoch(&dir);
        assert_ne!(epoch, new_epoch);
        assert_eq!(
            record_conflict_hint_guarded(
                &dir,
                Some(&tag),
                ConflictHintKind::Purchase,
                epoch,
                Some(&tag),
            )
            .unwrap_err()
            .code,
            ErrorCode::Internal
        );
        assert!(!pending_path(&dir).exists());
        record_conflict_hint_guarded(
            &dir,
            Some(&tag),
            ConflictHintKind::Purchase,
            new_epoch,
            Some(&tag),
        )
        .expect("guarded write after wipe");
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag))
                .unwrap()
                .conflict_hint
                .map(|hint| hint.kind),
            Some(ConflictHintKind::Purchase)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_snapshot_tightening_keeps_new_same_chain_entry_and_original_only_rejected() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-snapshot-tighten");
        let tag = test_tag('c');
        let now = SystemClock::new().now_ms();
        let marker_id =
            register_submission_marker(&dir, &tag, "2000000001").expect("marker");
        // Entries staged after coarse registration: one snapshot tx id and a
        // newer same-chain transaction id with the same original id.
        let snapshot_entry = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("2000000002".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag.clone()),
            started_at: now,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: now,
            retry_after_ms: 0,
        };
        let new_entry = PendingMembershipEntry {
            kind: PendingMembershipKind::Purchase,
            transaction_id: Some("2000000099".to_owned()),
            original_transaction_id: None,
            account_tag: Some(tag.clone()),
            started_at: now,
            product_id: None,
            from_entitlement: None,
            last_attempt_at: now,
            retry_after_ms: 0,
        };
        pending_write_locked(
            &dir,
            &[snapshot_entry, new_entry.clone()],
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
        )
        .unwrap();
        update_submission_marker_snapshot(
            &dir,
            &tag,
            marker_id,
            Ok(vec!["2000000002".to_owned()]),
        );
        let entries = pending_list(&dir).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].transaction_id.as_deref(), Some("2000000099"));
        // Snapshot set tightened: originalID-only requests and new chain tx do
        // not match; only the snapshot transaction id is suppressed.
        assert!(!submission_suppressed_for(
            Some(&tag),
            &request(None, Some("2000000001"))
        ));
        assert!(submission_suppressed_for(
            Some(&tag),
            &request(Some("2000000002"), None)
        ));
        assert!(!submission_suppressed_for(
            Some(&tag),
            &request(Some("2000000099"), None)
        ));
        let suppressed = filter_pending_transactions(vec![PendingPurchaseTransaction {
            transaction_id: "2000000002".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        }]);
        assert!(suppressed.is_empty());
        let kept = filter_pending_transactions(vec![PendingPurchaseTransaction {
            transaction_id: "2000000099".to_owned(),
            original_transaction_id: "2000000001".to_owned(),
        }]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].transaction_id, "2000000099");
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn submit_owned_409_in_flight_wipe_or_account_change_skips_hint_write() {
        let _guard = REPLAY_TEST_LOCK.lock().await;
        clear_all_suppression_markers();
        let tag = test_tag('a');
        let other = test_tag('b');

        // Case 1: wipe/logout during HTTP in-flight increments the wipe epoch;
        // the 409 hint write must not recreate the deleted pending store even
        // though the bridge still reports the old tag.
        let dir = temp_data_dir("submit-owned-409-wipe");
        let mut fake = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Err(CommandError::new(ErrorCode::MembershipConflict)),
        );
        fake.pause_submit = true;
        fake.set_current_account_tag(Some(&tag));
        let bridge = std::sync::Arc::new(fake);
        let task_bridge = std::sync::Arc::clone(&bridge);
        let task_dir = dir.clone();
        let task_tag = tag.clone();
        let handle = tokio::spawn(async move {
            run_submit_owned(
                task_bridge.as_ref(),
                &task_dir,
                &task_tag,
                "2000000001".to_owned(),
            )
            .await
        });
        bridge.submit_started.notified().await;
        clear_pending_store(&dir).unwrap();
        assert!(!pending_path(&dir).exists());
        bridge.submit_release.notify_one();
        let error = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("task timeout")
            .expect("join")
            .expect_err("conflict");
        assert_eq!(error.code, ErrorCode::MembershipConflict);
        assert!(!pending_path(&dir).exists());
        assert_eq!(
            pending_membership_summary(&dir, Some(&tag))
                .unwrap()
                .conflict_hint,
            None
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Case 2: account logout/switch during HTTP in-flight (same wipe
        // epoch) must skip writing the old tag's hint.
        clear_all_suppression_markers();
        let dir = temp_data_dir("submit-owned-409-switch");
        let mut fake = FakeSubmitOwnedBridge::new(
            Ok(vec!["2000000002".to_owned()]),
            Err(CommandError::new(ErrorCode::MembershipConflict)),
        );
        fake.pause_submit = true;
        fake.set_current_account_tag(Some(&tag));
        let bridge = std::sync::Arc::new(fake);
        let task_bridge = std::sync::Arc::clone(&bridge);
        let task_dir = dir.clone();
        let task_tag = tag.clone();
        let handle = tokio::spawn(async move {
            run_submit_owned(
                task_bridge.as_ref(),
                &task_dir,
                &task_tag,
                "2000000001".to_owned(),
            )
            .await
        });
        bridge.submit_started.notified().await;
        bridge.set_current_account_tag(Some(&other));
        bridge.submit_release.notify_one();
        let error = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("task timeout")
            .expect("join")
            .expect_err("conflict");
        assert_eq!(error.code, ErrorCode::MembershipConflict);
        assert!(!pending_path(&dir).exists());
        clear_all_suppression_markers();
        let _ = std::fs::remove_dir_all(&dir);
    }

}
