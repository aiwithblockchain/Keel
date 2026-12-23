//! Platform-agnostic vault session and command semantics.
//!
//! Shells inject platform facts through [`SessionEnv`] and own lifecycle
//! events, biometric prompts, and push registration. Everything in this crate
//! is synchronous; callers run it off their UI thread.

#![forbid(unsafe_code)]

mod cache;
mod network;
mod push_registration;
mod settings;
mod store;
mod terms;

pub mod address;
pub mod messaging;
pub mod storage;

/// Shared kernel log sink API, re-exported for shells that depend on this
/// crate (`keel_session::log::set_sink`).
pub use keel_core::log;

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use keel_contracts::CONTRACT_VERSION;
use keel_contracts::account::{AccountDeletePhase, AccountDeleteStatusResponse};
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::NetworkEnableResponse;
use keel_contracts::push::PushState;
use keel_contracts::vault::{
    BiometricAvailability, MnemonicConfirmation, MnemonicPreviewResponse, VaultAddressResponse,
    VaultCommitRequest, VaultExportMnemonicResponse, VaultExportWalletKeyResponse,
    VaultImportRequest, VaultState, VaultStatus, VaultValidateMnemonicRequest,
    VaultValidateMnemonicResponse,
};
use keel_core::{BiometricUnlockOutcome, KeystoreError, Mnemonic, UnlockOutcome, Vault};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// Breakpoint file for the account-delete flow (`secure/account-delete.json`).
///
/// New wire states carry the recovery credentials `address` and canonical
/// `nonce`; only [`AccountDeleteMarker::Confirmed`] permits the local erase.
/// `pending`/`running` are poll phases and are never persisted; `accepted`
/// stays in the waiting state until the server confirms `done` and the shell
/// rewrites the marker to `confirmed` (whose `taskId` is optional because the
/// status endpoint does not return one). Legacy pre-two-phase markers parse
/// into explicit `Legacy*` variants so the shell stays fail-closed without
/// treating them as missing, erasable, or usable for status polling. The
/// kernel never auto-clears a marker or triggers an erase.
/// Wire forms: `{"state":"intent","address":"…","nonce":"…"}`,
/// `{"state":"accepted","address":"…","nonce":"…","taskId":"…","acceptedAt":1}`,
/// `{"state":"confirmed","address":"…","nonce":"…","acceptedAt":1,"updatedAt":2,"completedAt":3}`
/// (`taskId` optional; legacy `{"state":"intent"}` and
/// `{"state":"accepted","taskId":"…","acceptedAt":123}`).
#[derive(Clone, PartialEq, Eq)]
pub enum AccountDeleteMarker {
    Intent {
        address: String,
        nonce: String,
    },
    Accepted {
        address: String,
        nonce: String,
        task_id: String,
        accepted_at: u64,
    },
    Confirmed {
        address: String,
        nonce: String,
        task_id: Option<String>,
        accepted_at: u64,
        updated_at: u64,
        completed_at: Option<u64>,
    },
    LegacyIntent,
    LegacyAccepted {
        task_id: String,
        accepted_at: u64,
    },
}

impl fmt::Debug for AccountDeleteMarker {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Intent { .. } => f
                .debug_struct("Intent")
                .field("address", &"<redacted>")
                .field("nonce", &"<redacted>")
                .finish(),
            Self::Accepted {
                task_id,
                accepted_at,
                ..
            } => f
                .debug_struct("Accepted")
                .field("address", &"<redacted>")
                .field("nonce", &"<redacted>")
                .field("task_id", task_id)
                .field("accepted_at", accepted_at)
                .finish(),
            Self::Confirmed {
                task_id,
                accepted_at,
                updated_at,
                completed_at,
                ..
            } => f
                .debug_struct("Confirmed")
                .field("address", &"<redacted>")
                .field("nonce", &"<redacted>")
                .field("task_id", task_id)
                .field("accepted_at", accepted_at)
                .field("updated_at", updated_at)
                .field("completed_at", completed_at)
                .finish(),
            Self::LegacyIntent => f.write_str("LegacyIntent"),
            Self::LegacyAccepted {
                task_id,
                accepted_at,
            } => f
                .debug_struct("LegacyAccepted")
                .field("task_id", task_id)
                .field("accepted_at", accepted_at)
                .finish(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountDeleteMarkerWire {
    state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accepted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completed_at: Option<u64>,
}

impl AccountDeleteMarker {
    pub fn to_bytes(&self) -> Vec<u8> {
        let wire = match self {
            Self::Intent { address, nonce } => AccountDeleteMarkerWire {
                state: "intent".to_owned(),
                address: Some(address.clone()),
                nonce: Some(nonce.clone()),
                task_id: None,
                accepted_at: None,
                updated_at: None,
                completed_at: None,
            },
            Self::Accepted {
                address,
                nonce,
                task_id,
                accepted_at,
            } => AccountDeleteMarkerWire {
                state: "accepted".to_owned(),
                address: Some(address.clone()),
                nonce: Some(nonce.clone()),
                task_id: Some(task_id.clone()),
                accepted_at: Some(*accepted_at),
                updated_at: None,
                completed_at: None,
            },
            Self::Confirmed {
                address,
                nonce,
                task_id,
                accepted_at,
                updated_at,
                completed_at,
            } => AccountDeleteMarkerWire {
                state: "confirmed".to_owned(),
                address: Some(address.clone()),
                nonce: Some(nonce.clone()),
                task_id: task_id.clone(),
                accepted_at: Some(*accepted_at),
                updated_at: Some(*updated_at),
                completed_at: *completed_at,
            },
            Self::LegacyIntent => AccountDeleteMarkerWire {
                state: "intent".to_owned(),
                address: None,
                nonce: None,
                task_id: None,
                accepted_at: None,
                updated_at: None,
                completed_at: None,
            },
            Self::LegacyAccepted {
                task_id,
                accepted_at,
            } => AccountDeleteMarkerWire {
                state: "accepted".to_owned(),
                address: None,
                nonce: None,
                task_id: Some(task_id.clone()),
                accepted_at: Some(*accepted_at),
                updated_at: None,
                completed_at: None,
            },
        };
        serde_json::to_vec(&wire).expect("marker serialization cannot fail")
    }

    /// Parses the marker bytes; unknown states, malformed combinations, or
    /// missing new-state fields yield `None` so the caller can stay
    /// fail-closed. Legacy wires map to explicit `Legacy*` variants.
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let wire: AccountDeleteMarkerWire = serde_json::from_slice(bytes).ok()?;
        match wire.state.as_str() {
            "intent" => match (
                wire.address,
                wire.nonce,
                wire.task_id,
                wire.accepted_at,
                wire.updated_at,
                wire.completed_at,
            ) {
                (Some(address), Some(nonce), None, None, None, None)
                    if !address.is_empty() && decode_account_delete_nonce(&nonce).is_some() =>
                {
                    Some(Self::Intent { address, nonce })
                }
                (None, None, None, None, None, None) => Some(Self::LegacyIntent),
                _ => None,
            },
            "accepted" => match (
                wire.address,
                wire.nonce,
                wire.task_id,
                wire.accepted_at,
                wire.updated_at,
                wire.completed_at,
            ) {
                (Some(address), Some(nonce), Some(task_id), Some(accepted_at), None, None)
                    if !address.is_empty()
                        && !task_id.is_empty()
                        && decode_account_delete_nonce(&nonce).is_some() =>
                {
                    Some(Self::Accepted {
                        address,
                        nonce,
                        task_id,
                        accepted_at,
                    })
                }
                (None, None, Some(task_id), Some(accepted_at), None, None) => {
                    Some(Self::LegacyAccepted {
                        task_id,
                        accepted_at,
                    })
                }
                _ => None,
            },
            "confirmed" => match (
                wire.address,
                wire.nonce,
                wire.task_id,
                wire.accepted_at,
                wire.updated_at,
                wire.completed_at,
            ) {
                (
                    Some(address),
                    Some(nonce),
                    task_id,
                    Some(accepted_at),
                    Some(updated_at),
                    completed_at,
                ) if !address.is_empty()
                    && task_id.as_deref().is_none_or(|id| !id.is_empty())
                    && decode_account_delete_nonce(&nonce).is_some() =>
                {
                    Some(Self::Confirmed {
                        address,
                        nonce,
                        task_id,
                        accepted_at,
                        updated_at,
                        completed_at,
                    })
                }
                _ => None,
            },
            _ => None,
        }
    }

    /// Maps a legacy marker to the shell-facing local `unconfirmed` status.
    /// Legacy markers carry no recovery credentials, so the shell must not
    /// query the status endpoint, erase local data, or delete the marker.
    /// Returns `None` for new markers, which use the messaging
    /// `account_delete_status` helper.
    pub fn legacy_unconfirmed_status(&self) -> Option<AccountDeleteStatusResponse> {
        match self {
            Self::LegacyAccepted {
                task_id,
                accepted_at,
            } => Some(AccountDeleteStatusResponse {
                phase: AccountDeletePhase::Unconfirmed,
                task_id: Some(task_id.clone()),
                accepted_at: Some(*accepted_at),
                updated_at: None,
                completed_at: None,
            }),
            Self::LegacyIntent => Some(AccountDeleteStatusResponse {
                phase: AccountDeletePhase::Unconfirmed,
                task_id: None,
                accepted_at: None,
                updated_at: None,
                completed_at: None,
            }),
            Self::Intent { .. } | Self::Accepted { .. } | Self::Confirmed { .. } => None,
        }
    }
}

/// Decodes a canonical unpadded base64url account-delete nonce of 16..=32
/// bytes. Non-canonical trailing bits, padding, or out-of-range lengths are
/// rejected.
pub(crate) fn decode_account_delete_nonce(nonce: &str) -> Option<Vec<u8>> {
    let bytes = crate::messaging::http::base64url_decode(nonce)?;
    if !(16..=32).contains(&bytes.len()) {
        return None;
    }
    (crate::messaging::http::base64url_encode(&bytes) == nonce).then_some(bytes)
}

/// Generates a fresh 16-byte account-delete nonce encoded as canonical
/// unpadded base64url.
pub fn generate_account_delete_nonce() -> Result<String, CommandError> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| internal())?;
    Ok(crate::messaging::http::base64url_encode(&nonce))
}

pub use cache::{
    CacheViewClear, CacheViewStats, cache_database_bytes, cache_media_objects_bytes,
    cache_view_clear_locked, cache_view_stats,
};
pub use messaging::media_files::MEDIA_OBJECTS_DIR;
pub use messaging::membership::{AppAccountTokenResponse, AppStoreVerifyRequest, MembershipStatus};
pub use network::NetworkGate;
pub use push_registration::{PushPlatform, PushRegistration};
pub(crate) use push_registration::PushStateStore;
pub use settings::{CleanupResult, SettingsStore};
pub use storage::{GateError, GuardedError, Lease, ReadGuard, StorageGate};
pub use store::{FileStore, StoreError, WipeOutcome};
pub use terms::TermsStore;

/// An inbound envelope opened by [`VaultSession::open_envelope`].
pub struct OpenedEnvelope {
    pub from: String,
    pub sent_at: u64,
    pub kind: u8,
    /// Decrypted inner payload; zeroized on drop and never printed.
    pub inner: Zeroizing<Vec<u8>>,
}

/// Classified failure of [`VaultSession::open_envelope_classified`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenEnvelopeFailure {
    /// Local state (lock, keystore load, IO): retry; the frame says nothing.
    Transient,
    /// The bytes are not a decodable envelope.
    Malformed,
    /// The header names a different sender or recipient than the caller did.
    WrongRecipient,
    /// AEAD, padding or header authentication failed.
    Undecryptable,
}

impl fmt::Debug for OpenedEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OpenedEnvelope")
            .field("from", &"<redacted>")
            .field("sent_at", &self.sent_at)
            .field("kind", &self.kind)
            .field("inner", &"<redacted>")
            .finish()
    }
}

/// Platform facts the shell supplies for status responses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BiometricSnapshot {
    pub availability: BiometricAvailability,
    pub strong: bool,
}

/// Future returned by [`SessionEnv::push_set_enabled`].
pub type PushEnableFuture<'a> =
    Pin<Box<dyn Future<Output = Result<(), CommandError>> + Send + 'a>>;

/// Platform state injected into the session.
///
/// Implementations only report values through `push_state` (read-only, never
/// prompts); `push_state` defaults a missing explicit intent to `true` and
/// maps OS permission without prompting. The one platform write the push flow
/// needs (OS permission/registration plus the persisted app-level intent) goes
/// through [`SessionEnv::push_set_enabled`]. The shell's `PushRegistrar` is the
/// sole source of truth for `PushState`; the kernel never writes it.
pub trait SessionEnv: Send + Sync {
    fn biometric(&self) -> BiometricSnapshot;
    /// Read-only status: default `enabled=true` when no explicit record
    /// exists; OS permission is only read, never prompted.
    fn push_state(&self) -> PushState;
    /// Returns the OS-issued push token and platform for registration sync.
    ///
    /// The shell reads `PushRegistrar::current_token()` and copies its
    /// `as_str()` into `Zeroizing<String>`; a token stays readable while the
    /// app-level intent is disabled or OS permission is not granted so
    /// unregistration can still be retried. The token never crosses into
    /// JavaScript, events, logs, or errors. Every implementation must provide
    /// this explicitly.
    fn push_registration(&self) -> Option<PushRegistration>;
    /// Ensures the app-level intent and handles OS permission/registration.
    ///
    /// The kernel only calls `true` after the vault is unlocked and the
    /// network gate is open, so the platform never prompts or registers while
    /// gated. `true` must call `PushRegistrar::set_enabled(true)`: keep
    /// Unset/Enabled as `true`, write Enabled only after permission is granted
    /// when previously Disabled, request OS permission only when
    /// `undetermined`, register when granted, and return `NOTIFICATION_DENIED`
    /// when denied or already denied. Denial leaves the intent unchanged
    /// (Unset/Enabled stay `true`; Disabled stays `false`) and must not call
    /// `set_enabled(false)`. `false` calls `PushRegistrar::set_enabled(false)`,
    /// persists `enabled=false` immediately, and does not revoke OS permission
    /// or clear the OS token. The default fails closed as `PUSH_UNAVAILABLE`
    /// for shells that have not wired push yet.
    fn push_set_enabled<'a>(&'a self, _enabled: bool) -> PushEnableFuture<'a> {
        Box::pin(async { Err(CommandError::new(ErrorCode::PushUnavailable)) })
    }
    /// Deletes the OS keychain entry for a removed biometric wrap.
    ///
    /// Returns `false` when the entry could not be deleted; a duress wipe then
    /// fails closed. Every shell must implement this explicitly so a shell
    /// that enables biometric unlock cannot silently inherit a no-op: shells
    /// that have not wired biometrics return `true`.
    fn delete_biometric(&self, blob_ref: &str) -> bool;
}

enum Loaded {
    Unloaded,
    Absent,
    Ready(Box<Vault>),
}

/// Why the kernel closed the vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LockSignal {
    /// A normal lock: manual lock, background timeout, or app lock.
    Locked,
    /// A duress unlock erased the vault.
    Wiped,
    /// A terminal session invalidation (4401/4403/4409) forced the vault
    /// locked without erasing it. The keystore, messages, media ciphertext,
    /// drafts, settings and push state stay; session credentials, decrypted
    /// views and the WS snapshot are cleared. No app-locked event is emitted
    /// and the NextLogin cleanup does not run.
    SessionInvalidated,
}

/// A lock-hook signal produced while the vault slot lock was still held.
///
/// [`VaultSession::apply_and_persist_signaled`] runs under the vault slot lock
/// while borrowing `&mut Vault`; firing `LockSignal::Locked` there would run
/// the storage fence write side inside a vault lock (design §5.1). It returns
/// this instead, and the caller fires the signal after the slot guard is
/// dropped.
///
/// Hard ordering (david blocker): the hook takes a maintenance lease, and the
/// four call sites (`enable_biometric_finish`, `change_password`,
/// `enable_duress`, `disable_duress`) use the signalled applier together with
/// that hook change. Keeping an inline "fire inside the slot lock" path
/// alongside it would let "slot → lease" (hook) race "lease → slot" (a build
/// probing the vault under its lease).
#[allow(dead_code)]
pub(crate) struct PendingLockSignal {
    pub(crate) error: CommandError,
    /// `None` when the failure does not require the hook (encoding or apply
    /// errors); the caller still returns `error`.
    pub(crate) signal: Option<LockSignal>,
}

/// Lock-hook notification registered by the messaging layer.
///
/// Contract: never fired while the kernel holds its vault slot lock, and it
/// must not block on the vault or call back into [`VaultSession`]. Blocking on
/// the storage fence is expected — the kernel hook takes the maintenance
/// lease — and is bounded by the single storage operation in flight.
pub type LockHook = Arc<dyn Fn(LockSignal) + Send + Sync>;

/// MWK handed to the shell between the two enable steps.
///
/// Deliberately not `Clone`, never serialized, and zeroized on drop: the shell
/// passes it to the platform wrap and drops it without retaining a copy.
pub struct BiometricTicket {
    mwk: Zeroizing<Vec<u8>>,
    generation: u64,
}

impl BiometricTicket {
    /// Borrows the MWK for the platform wrap. Never log or persist it.
    pub fn mwk(&self) -> &[u8] {
        &self.mwk
    }
}

impl fmt::Debug for BiometricTicket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BiometricTicket(<redacted>)")
    }
}

/// Vault-side fields of a status response, taken under the vault lock so the
/// snapshot cannot race a concurrent transition. Platform facts are read only
/// after the lock is released.
struct VaultSnapshot {
    state: VaultState,
    duress_enabled: bool,
    biometric_enabled: bool,
}

#[cfg(test)]
type BiometricCaptureHook = Box<dyn FnOnce(&VaultSession) + Send>;

/// Vault operations behind the `vault_*` commands, shared by every shell.
///
/// A `VaultSession` owns one keystore path. Shells must create exactly one
/// session per path per process: a second session would keep its own in-memory
/// copy and could keep unlocking after the first one performed a duress wipe.
pub struct VaultSession {
    store: FileStore,
    env: Arc<dyn SessionEnv>,
    vault: Mutex<Loaded>,
    /// Serializes first-run creation so concurrent commits cannot both pass the
    /// existence check and overwrite each other.
    bootstrap: Mutex<()>,
    /// Entropy of an in-progress create flow; never persisted or logged.
    preview: Mutex<Option<Zeroizing<Vec<u8>>>>,
    /// Set when a duress wipe could not remove the keystore file. Unlock stays
    /// closed for this process so a failed wipe never falls back to the normal
    /// password.
    wipe_failed: AtomicBool,
    /// Advanced by every successful [`lock_with_transition`] while it still
    /// holds the bootstrap mutex. An import that took its snapshot before such
    /// a lock and only reaches bootstrap afterwards is refused, so a queued
    /// create cannot come up unlocked after the app locked.
    lock_generation: AtomicU64,
    /// Advanced by every vault transition that invalidates an in-flight
    /// biometric enable or unlock observation. Read and compared only while
    /// the vault lock is held.
    state_generation: AtomicU64,
    /// Serializes biometric state changes across the vault lock: enable
    /// finish, disable, and self-heal all take it first (lock order
    /// `bio_ops` -> vault).
    bio_ops: Mutex<()>,
    /// Default-closed P0 network gate; every lock or duress wipe closes it.
    /// Shared with the S2 network client through [`Self::network_gate`].
    network: Arc<NetworkGate>,
    /// Told when the vault locks or is erased so the messaging layer can close
    /// its local database and drop tokens.
    lock_hook: Mutex<Option<LockHook>>,
    /// Non-sensitive pending push unregister marker and in-memory sync dedupe.
    push: PushStateStore,
    #[cfg(test)]
    biometric_capture_hook: Mutex<Option<BiometricCaptureHook>>,
}

impl VaultSession {
    pub fn new(store: FileStore, env: Arc<dyn SessionEnv>) -> Self {
        let push = PushStateStore::new(store.path().with_file_name("push-state.json"));
        Self {
            store,
            env,
            vault: Mutex::new(Loaded::Unloaded),
            bootstrap: Mutex::new(()),
            preview: Mutex::new(None),
            wipe_failed: AtomicBool::new(false),
            lock_generation: AtomicU64::new(0),
            state_generation: AtomicU64::new(0),
            bio_ops: Mutex::new(()),
            network: Arc::new(NetworkGate::new()),
            lock_hook: Mutex::new(None),
            push,
            #[cfg(test)]
            biometric_capture_hook: Mutex::new(None),
        }
    }

    pub fn core_init(
        &self,
        locale: &str,
        app_version: &str,
    ) -> Result<CoreInitResponse, CommandError> {
        validate_init(locale, app_version)?;
        // A creation interrupted by a crash can leave a temp copy or an empty
        // claim behind; clear both before reporting state.
        self.store.cleanup_incomplete();
        Ok(CoreInitResponse {
            contract_version: CONTRACT_VERSION,
            vault: self.status()?,
            push: self.push_status(),
        })
    }

    /// Current kernel push state: persisted shell intent plus OS permission
    /// and token availability. Never triggers network or platform prompts.
    pub fn push_status(&self) -> PushState {
        self.env.push_state()
    }

    pub(crate) fn push_registration(&self) -> Option<PushRegistration> {
        self.env.push_registration()
    }

    pub(crate) async fn set_push_enabled(&self, enabled: bool) -> Result<(), CommandError> {
        self.env.push_set_enabled(enabled).await
    }

    pub(crate) fn push_store(&self) -> &PushStateStore {
        &self.push
    }

    /// Opens the P0 network gate. The shared UI calls this on every Home
    /// render, after the vault is unlocked; the call is idempotent.
    ///
    /// Fail-closed: while the vault is not unlocked the gate stays shut and
    /// the response reports `enabled: false`, so onboarding or a locked state
    /// can never open the network whatever the caller does. Kernel-side locks
    /// and duress wipes close it; only this call reopens it.
    ///
    /// The unlock check and the store share one vault critical section: the
    /// lock and duress paths close the gate while holding the same lock, so an
    /// enable racing them can never reopen a locked or erased vault.
    pub fn network_enable(&self) -> Result<NetworkEnableResponse, CommandError> {
        let mut slot = self.lock_vault();
        if let Err(error) = self.ensure_loaded(&mut slot) {
            // A vault read failure must not leave a previously open gate on.
            self.network.disable();
            return Err(error);
        }
        if !matches!(&*slot, Loaded::Ready(vault) if !vault.is_locked()) {
            // Keep `{enabled:false}` truthful: a refused enable also closes
            // any stale open state.
            self.network.disable();
            return Ok(NetworkEnableResponse { enabled: false });
        }
        Ok(self.network.enable())
    }

    pub fn network_enabled(&self) -> bool {
        self.network.is_enabled()
    }

    /// Hands the S2 HTTP/WS client the same gate the commands use, so push
    /// registration and messaging requests share one source of truth.
    pub fn network_gate(&self) -> Arc<NetworkGate> {
        Arc::clone(&self.network)
    }

    /// Registers the single messaging lock hook, replacing any previous one.
    ///
    /// See [`LockHook`] for the non-blocking contract.
    pub fn register_lock_hook(&self, hook: LockHook) {
        *self.lock_hook_slot() = Some(hook);
    }

    fn fire_lock_hook(&self, signal: LockSignal) {
        let hook = self.lock_hook_slot().as_ref().map(Arc::clone);
        if let Some(hook) = hook {
            hook(signal);
        }
    }

    /// The communication identity's compressed public key (33 bytes).
    pub fn comm_public_key(&self) -> Result<[u8; 33], CommandError> {
        self.with_unlocked_vault(|vault| Ok(*vault.comm_key().map_err(map_keystore)?.public_key()))
    }

    /// Whether the loaded vault is ready and unlocked. Never triggers a load:
    /// frame-level failure classification must stay a pure state read.
    pub(crate) fn is_unlocked(&self) -> bool {
        matches!(&*self.lock_vault(), Loaded::Ready(vault) if !vault.is_locked())
    }

    /// The vault's canonical chat address.
    pub fn chat_address(&self) -> Result<String, CommandError> {
        self.with_unlocked_vault(|vault| vault.address().map_err(map_keystore))
    }

    /// A copy of the local storage key; zeroized when the caller drops it.
    pub fn lsk_copy(&self) -> Result<Zeroizing<[u8; 32]>, CommandError> {
        self.with_unlocked_vault(|vault| Ok(Zeroizing::new(*vault.lsk().map_err(map_keystore)?)))
    }

    /// Signs the login payload with the communication key (contract §1).
    pub fn sign_login(&self, challenge: &[u8], iat: u64) -> Result<[u8; 64], CommandError> {
        self.with_unlocked_vault(|vault| {
            let key = vault.comm_key().map_err(map_keystore)?;
            keel_core::sign::sign_login(key, challenge, iat).map_err(|_| internal())
        })
    }

    /// Signs the account-deletion payload with the communication key
    /// (contract §2.11.3, G3).
    pub fn sign_account_delete(
        &self,
        challenge: &[u8],
        nonce: &[u8],
    ) -> Result<[u8; 64], CommandError> {
        self.with_unlocked_vault(|vault| {
            let key = vault.comm_key().map_err(map_keystore)?;
            keel_core::sign::sign_account_delete(key, challenge, nonce).map_err(|_| internal())
        })
    }

    /// Seals a message from this vault's address to `to` and returns the
    /// canonical outer envelope bytes. `to_public_key` must be the key encoded
    /// in `to`; callers derive both from the same address.
    pub fn seal_envelope(
        &self,
        to: &str,
        to_public_key: &[u8; 33],
        id: [u8; 16],
        ts: u64,
        kind: u8,
        inner: &[u8],
    ) -> Result<Vec<u8>, CommandError> {
        self.with_unlocked_vault(|vault| {
            let from = vault.address().map_err(map_keystore)?;
            let envelope = keel_core::envelope::seal(
                vault.comm_key().map_err(map_keystore)?,
                &from,
                to,
                to_public_key,
                id,
                ts,
                kind,
                inner,
            )
            .map_err(|_| internal())?;
            Ok(keel_core::envelope::encode(&envelope))
        })
    }

    /// Opens an inbound envelope. The header's `from` must equal `from` and its
    /// `to` must equal this vault's address, so a relay cannot redirect or
    /// re-label a message. Returns the sender address, send time, kind, and the
    /// decrypted inner payload.
    pub fn open_envelope(
        &self,
        from: &str,
        from_public_key: &[u8; 33],
        bytes: &[u8],
    ) -> Result<OpenedEnvelope, CommandError> {
        self.with_unlocked_vault(|vault| {
            let own = vault.address().map_err(map_keystore)?;
            let envelope = keel_core::envelope::decode(bytes).map_err(|_| internal())?;
            if envelope.header.from != from || envelope.header.to != own {
                return Err(internal());
            }
            let (header, plaintext) = keel_core::envelope::open(
                vault.comm_key().map_err(map_keystore)?,
                from_public_key,
                &envelope,
            )
            .map_err(|_| internal())?;
            Ok(OpenedEnvelope {
                from: header.from,
                sent_at: header.ts,
                kind: header.kind,
                inner: plaintext,
            })
        })
    }

    /// Classified form of [`open_envelope`](Self::open_envelope): local state
    /// failures (lock, keystore load, IO) are `Transient`; only failures the
    /// frame bytes decide are terminal.
    pub(crate) fn open_envelope_classified(
        &self,
        from: &str,
        from_public_key: &[u8; 33],
        bytes: &[u8],
    ) -> Result<OpenedEnvelope, OpenEnvelopeFailure> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)
            .map_err(|_| OpenEnvelopeFailure::Transient)?;
        match &*slot {
            Loaded::Absent => Err(OpenEnvelopeFailure::Transient),
            Loaded::Ready(vault) if !vault.is_locked() => {
                let own = vault
                    .address()
                    .map_err(|_| OpenEnvelopeFailure::Transient)?;
                let envelope = keel_core::envelope::decode(bytes)
                    .map_err(|_| OpenEnvelopeFailure::Malformed)?;
                if envelope.header.from != from || envelope.header.to != own {
                    return Err(OpenEnvelopeFailure::WrongRecipient);
                }
                let (header, plaintext) = keel_core::envelope::open(
                    vault
                        .comm_key()
                        .map_err(|_| OpenEnvelopeFailure::Transient)?,
                    from_public_key,
                    &envelope,
                )
                .map_err(|_| OpenEnvelopeFailure::Undecryptable)?;
                Ok(OpenedEnvelope {
                    from: header.from,
                    sent_at: header.ts,
                    kind: header.kind,
                    inner: plaintext,
                })
            }
            _ => Err(OpenEnvelopeFailure::Transient),
        }
    }

    fn with_unlocked_vault<T>(
        &self,
        read: impl FnOnce(&Vault) -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Ready(vault) if !vault.is_locked() => read(vault),
            _ => Err(CommandError::new(ErrorCode::VaultLocked)),
        }
    }

    pub fn status(&self) -> Result<VaultStatus, CommandError> {
        let snapshot = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            self.snapshot_from(&slot)
        };
        Ok(self.status_from(snapshot))
    }

    /// Fills in platform facts for a vault snapshot.
    ///
    /// Must be called after the vault lock is released: `SessionEnv::biometric`
    /// may reach the platform (JNI on Android), and running it under the vault
    /// mutex would add a session-lock to platform-call lock ordering.
    fn status_from(&self, snapshot: VaultSnapshot) -> VaultStatus {
        let biometric = self.env.biometric();
        VaultStatus {
            state: snapshot.state,
            biometric: biometric.availability,
            strong_biometric: biometric.strong,
            has_pattern: false,
            duress_enabled: snapshot.duress_enabled,
            biometric_enabled: snapshot.biometric_enabled,
        }
    }

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        if self.store.exists().map_err(|_| internal())? {
            return Err(invalid_input());
        }
        let mnemonic = Mnemonic::generate().map_err(|_| internal())?;
        let phrase = mnemonic.phrase().map_err(|_| internal())?;
        let words: Vec<String> = phrase.split(' ').map(str::to_owned).collect();
        *self.lock_preview() = Some(Zeroizing::new(mnemonic.entropy().to_vec()));
        Ok(MnemonicPreviewResponse { words })
    }

    /// Drops the previewed entropy; zeroized on drop.
    pub fn cancel_preview(&self) {
        *self.lock_preview() = None;
    }

    pub fn commit(
        &self,
        request: VaultCommitRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let _bootstrap = self.lock_bootstrap();
        if self.store.exists().map_err(|_| internal())? {
            return Err(invalid_input());
        }
        // Validate against a copy first: a wrong confirmation must not discard
        // the preview, or a retry would need a freshly generated mnemonic.
        let entropy = {
            let preview = self.lock_preview();
            preview
                .as_ref()
                .map(|entropy| Zeroizing::new(entropy.to_vec()))
                .ok_or_else(invalid_input)?
        };
        let mnemonic = Mnemonic::from_entropy(&entropy).map_err(|_| invalid_input())?;
        validate_confirmation(&mnemonic, &request.confirm)?;
        self.create_and_persist(&mnemonic, &request.password)
    }

    pub fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        // Snapshot before waiting on bootstrap: a lock that completes while
        // this import is queued must invalidate it, while one that finished
        // before the call leaves the snapshot current.
        let generation = self.lock_generation.load(Ordering::SeqCst);
        self.import_after_snapshot(request, generation)
    }

    /// Test seam: runs `after_snapshot` between the generation snapshot and
    /// the bootstrap mutex so a test can pin the interleaving.
    #[cfg(test)]
    fn import_with_snapshot_hook(
        &self,
        request: VaultImportRequest,
        after_snapshot: impl FnOnce(),
    ) -> Result<VaultAddressResponse, CommandError> {
        let generation = self.lock_generation.load(Ordering::SeqCst);
        after_snapshot();
        self.import_after_snapshot(request, generation)
    }

    fn import_after_snapshot(
        &self,
        request: VaultImportRequest,
        generation: u64,
    ) -> Result<VaultAddressResponse, CommandError> {
        let _bootstrap = self.lock_bootstrap();
        // A lock finished while this import was queued: refuse it before any
        // existence check, parsing, or write, while bootstrap is still held.
        if self.lock_generation.load(Ordering::SeqCst) != generation {
            return Err(invalid_input());
        }
        if self.store.exists().map_err(|_| internal())? {
            return Err(invalid_input());
        }
        if !(12..=24).contains(&request.words.len()) {
            return Err(invalid_input());
        }
        let phrase = Zeroizing::new(request.words.join(" "));
        let mnemonic = Mnemonic::parse(&phrase).map_err(|_| invalid_input())?;
        self.create_and_persist(&mnemonic, &request.password)
    }

    /// Validates an imported phrase without touching the vault, the store, or
    /// any session lock. User mistakes come back as `reason`; only an internal
    /// failure becomes a command error.
    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        // User mistakes come back as reasons; a parse error on this path can
        // only be an internal fault.
        let reason = keel_core::classify_recovery_phrase(&request.words).map_err(|_| internal())?;
        Ok(VaultValidateMnemonicResponse { reason })
    }

    /// Whether a failed wipe left this process fail-closed.
    ///
    /// Shells use this alongside the on-disk keystore check so a duress branch
    /// still runs its full local erase when both the marker and the file wipe
    /// failed.
    pub fn wipe_failed(&self) -> bool {
        self.wipe_failed.load(Ordering::SeqCst)
    }

    /// Verifies the password even when the vault is already unlocked: a failed
    /// check locks the vault instead of failing open.
    pub fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let outcome = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => vault.unlock(password).map_err(map_keystore)?,
            }
        };

        match outcome {
            UnlockOutcome::Unlocked => self.status(),
            UnlockOutcome::InvalidPassword => Err(CommandError::new(ErrorCode::AuthFailed)),
            UnlockOutcome::Duress => {
                let removed_bio = {
                    let mut slot = self.lock_vault();
                    // Same critical section as `network_enable`: the vault is
                    // erased below, so the gate must be closed before the lock
                    // is released.
                    self.network.disable();
                    let removed = match &mut *slot {
                        Loaded::Ready(vault) => vault.take_biometric_blob(),
                        _ => None,
                    };
                    if let Loaded::Ready(vault) = &mut *slot {
                        vault.wipe();
                    }
                    *slot = Loaded::Absent;
                    // The transition that makes the vault unloadable also
                    // invalidates any in-flight biometric enable.
                    self.state_generation.fetch_add(1, Ordering::SeqCst);
                    removed
                };
                self.fire_lock_hook(LockSignal::Wiped);
                self.consume_duress_wipe(removed_bio)?;
                Err(CommandError::new(ErrorCode::AuthFailed))
            }
        }
    }

    /// Destroys the remaining duress credentials and fails closed if either
    /// survives. Both are attempted regardless of the other's result.
    fn consume_duress_wipe(&self, removed_bio: Option<String>) -> Result<(), CommandError> {
        // A wipe ends the session: no later request may leave the device.
        self.network.disable();
        // Duress/residual wipe clears push bookkeeping; the shell clears the
        // platform intent key back to Unset (default enabled=true) without
        // prompting/registering and keeps OS permission/token.
        self.push.set_pending_unregister(false);
        self.push.set_registered(false);
        self.push.clear_last_success();
        *self.lock_preview() = None;
        self.destroy_vault_credentials(removed_bio)
    }

    /// Destroys the keystore and its biometric wrap with the fail-closed marker
    /// protocol shared by duress and explicit account deletion.
    ///
    /// The marker is attempted first and retried once. The keystore is always
    /// destroyed regardless of the marker result; without a persisted marker a
    /// synced zero-length placeholder is kept when possible so startup residual
    /// cleanup recognizes the destroyed keystore. The biometric blob is deleted
    /// only when the keystore is already destroyed or the marker is persisted.
    /// The marker is cleared only after every credential is gone.
    fn destroy_vault_credentials(&self, removed_bio: Option<String>) -> Result<(), CommandError> {
        let mut marker_persisted = self.store.mark_wipe_pending().is_ok();
        if !marker_persisted {
            marker_persisted = self.store.mark_wipe_pending().is_ok();
        }
        let outcome = if marker_persisted {
            self.store.wipe()
        } else {
            self.store.wipe_keeping_placeholder()
        };
        let bio_allowed = outcome.is_destroyed() || marker_persisted;
        let bio_cleared = match removed_bio {
            Some(blob) if bio_allowed => self.env.delete_biometric(&blob),
            Some(_) => false,
            None => true,
        };
        if !outcome.is_destroyed() || !bio_cleared {
            // Fail closed: a wipe that leaves a loadable keystore or a usable
            // biometric key behind must never fall back to the normal password.
            self.wipe_failed.store(true, Ordering::SeqCst);
            return Err(internal());
        }
        self.store.clear_wipe_marker();
        Ok(())
    }

    /// Explicit account-deletion erase of the local credentials.
    ///
    /// This is the only force-delete entry. Only the account-delete flow and
    /// the startup residual cleanup of a persisted wipe marker may call it;
    /// unlock, create, import and login never reach it and keep reporting a
    /// parse failure instead of deleting the keystore.
    ///
    /// Mirrors the duress path: the network gate closes first, then the
    /// keystore, the biometric Keychain item and the mnemonic preview are
    /// destroyed and the vault reads `Absent`. A store wipe that fails latches
    /// `wipe_failed` so an unlock can never fall back to the old password.
    /// Unlike the duress path this is an ordinary user action; it does not
    /// touch persisted messages, media or settings, which the shell erases.
    /// A failed pre-load (a leftover marker beside a live keystore, or a
    /// corrupt keystore) does not abort the erase: the biometric blob is
    /// simply unavailable and the file is still wiped.
    /// The shared marker protocol deletes the blob only once the keystore is
    /// destroyed or the marker is persisted, and keeps a zero-length
    /// placeholder when no marker could be written.
    /// Idempotent once the vault is absent.
    pub fn erase_vault_credentials(&self) -> Result<(), CommandError> {
        self.network.disable();
        // Local erase clears the pending unregister marker and registered
        // hint; the shell resets the platform intent to its default enabled
        // state without prompting or registering and keeps OS permission/token.
        self.push.set_pending_unregister(false);
        self.push.set_registered(false);
        self.push.clear_last_success();
        let removed_bio = {
            let mut slot = self.lock_vault();
            let loaded = self.ensure_loaded(&mut slot).is_ok();
            let removed = if loaded {
                match &mut *slot {
                    Loaded::Absent => None,
                    Loaded::Ready(vault) => {
                        let removed = vault.take_biometric_blob();
                        vault.wipe();
                        removed
                    }
                    Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                }
            } else {
                None
            };
            *slot = Loaded::Absent;
            self.state_generation.fetch_add(1, Ordering::SeqCst);
            removed
        };
        self.fire_lock_hook(LockSignal::Wiped);
        *self.lock_preview() = None;
        self.destroy_vault_credentials(removed_bio)
    }

    /// Verifies the password for the account-delete flow without changing any
    /// state. The duress password is rejected exactly like a wrong password:
    /// this is the single duress decision point for deletion, and it must never
    /// trigger the duress wipe or return anything but `AUTH_FAILED`.
    pub fn verify_delete_password(&self, password: &str) -> Result<(), CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            // `verify_password` only attempts the normal password wraps
            // (AAD_PASSWORD); the duress wrap opens under a different AAD, so
            // the duress password falls through to `WrongPassword` here.
            Loaded::Ready(vault) => vault
                .verify_password(password)
                .map_err(map_delete_password_error),
        }
    }

    /// Unlocks the vault for the account-delete flow using only the normal
    /// password. A duress or wrong password is `AUTH_FAILED` and never triggers
    /// the duress wipe, a lock, or any network/push/marker side effect.
    pub fn unlock_for_delete(&self, password: &str) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let snapshot = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) if vault.is_locked() => {
                    vault
                        .unlock_normal(password)
                        .map_err(map_delete_password_error)?;
                }
                Loaded::Ready(vault) => {
                    vault
                        .verify_password(password)
                        .map_err(map_delete_password_error)?;
                }
            }
            self.snapshot_from(&slot)
        };
        Ok(self.status_from(snapshot))
    }

    pub fn lock(&self) -> Result<VaultStatus, CommandError> {
        self.lock_with_transition().map(|(status, _)| status)
    }

    /// Locks the vault and reports, in one critical section, whether it was
    /// unlocked beforehand. Shells use the flag to decide whether to emit the
    /// app-locked event without racing a separate [`status`](Self::status) call.
    pub fn lock_with_transition(&self) -> Result<(VaultStatus, bool), CommandError> {
        self.lock_with_signal(LockSignal::Locked)
    }

    /// Locks the vault for a terminal session invalidation (4401/4403/4409)
    /// without erasing the keystore or any local data.
    ///
    /// Uses the same serialized transition as [`lock_with_transition`]:
    /// closes the network gate before and under the vault lock, drops the
    /// mnemonic preview, locks the loaded vault while preserving its keystore,
    /// advances `lock_generation`/`state_generation` on a successful
    /// transition, and fires [`LockSignal::SessionInvalidated`] after the
    /// vault/bootstrap locks are released so the messaging hook clears the
    /// refresh token, in-memory session, WS snapshot, quarantine, database and
    /// kernel decrypted views while keeping messages, media ciphertext,
    /// drafts, settings and push state. It does not run the NextLogin cleanup
    /// and emits no event; shells must not emit app-locked for this path.
    ///
    /// Returns the post-lock vault status and whether the vault was unlocked
    /// beforehand, identical to [`lock_with_transition`]. Errors are the same
    /// as [`lock_with_transition`] (for example `INTERNAL` when the keystore
    /// cannot be loaded); the hook still runs on error so credentials and
    /// decrypted views fail closed. Repeated calls are idempotent.
    pub fn lock_session_invalidated(&self) -> Result<(VaultStatus, bool), CommandError> {
        self.lock_with_signal(LockSignal::SessionInvalidated)
    }

    fn lock_with_signal(&self, signal: LockSignal) -> Result<(VaultStatus, bool), CommandError> {
        let result = self.lock_transition_inner();
        // The vault lock and bootstrap mutexes are released here: the hook can
        // close the messaging database without running under either lock.
        self.fire_lock_hook(signal);
        result
    }

    fn lock_transition_inner(&self) -> Result<(VaultStatus, bool), CommandError> {
        // A locked app must not keep sending: close the gate before any vault
        // work so an in-flight S2 request is refused from here on.
        self.network.disable();
        let (snapshot, was_unlocked) = {
            // Serialize with create-state commit/import so a lock cannot slip
            // between copying the preview entropy and installing the unlocked
            // vault; a manual or background lock may wait for a slow Argon2 run.
            let _bootstrap = self.lock_bootstrap();
            // A locked app must not be able to commit entropy previewed before
            // the lock; drop it before touching the vault.
            *self.lock_preview() = None;
            let mut slot = self.lock_vault();
            // Close again while holding the same lock `network_enable` takes:
            // an enable that already passed its unlock check cannot store
            // `true` after this point, so a lock never leaves the gate open.
            self.network.disable();
            self.ensure_loaded(&mut slot)?;
            let was_unlocked = matches!(&*slot, Loaded::Ready(vault) if !vault.is_locked());
            if let Loaded::Ready(vault) = &mut *slot {
                vault.lock();
            }
            // Close once more after the vault transition, still holding the
            // vault lock: a concurrent `network_enable` that passed its
            // unlock check can never store `true` past this point.
            self.network.disable();
            let result = (self.snapshot_from(&slot), was_unlocked);
            // Still holding bootstrap: an import queued across this lock sees
            // the advanced generation when it finally acquires the mutex.
            self.lock_generation.fetch_add(1, Ordering::SeqCst);
            self.state_generation.fetch_add(1, Ordering::SeqCst);
            result
        };
        Ok((self.status_from(snapshot), was_unlocked))
    }

    /// First enable step: verifies the password and hands the MWK to the shell.
    ///
    /// The shell wraps it with the platform key and calls
    /// [`enable_biometric_finish`](Self::enable_biometric_finish) with the
    /// resulting blob. The ticket is invalidated by any state transition
    /// between the two calls.
    pub fn enable_biometric_begin(&self, password: &str) -> Result<BiometricTicket, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        // The platform may reach JNI on Android; never call it under the lock.
        let biometric = self.env.biometric();
        if biometric.availability != BiometricAvailability::Available || !biometric.strong {
            return Err(CommandError::new(ErrorCode::BiometricUnavailable));
        }
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &mut *slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                let mwk = vault
                    .export_mwk_for_biometric(password)
                    .map_err(map_keystore)?;
                let generation = self.state_generation.load(Ordering::SeqCst);
                Ok(BiometricTicket { mwk, generation })
            }
        }
    }

    /// Second enable step: installs the platform-produced wrap and persists it.
    pub fn enable_biometric_finish(
        &self,
        ticket: BiometricTicket,
        blob_ref: &str,
        blob: &[u8],
    ) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let _bio_ops = self.lock_bio_ops();
        let (snapshot, old_ref) = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            let applied = match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => {
                    if vault.is_locked() {
                        return Err(CommandError::new(ErrorCode::VaultLocked));
                    }
                    if self.state_generation.load(Ordering::SeqCst) != ticket.generation {
                        return Err(invalid_input());
                    }
                    self.apply_and_persist_signaled(vault, |vault| {
                        vault.install_biometric_wrap(blob_ref, blob)
                    })
                }
            };
            match applied {
                Ok(old_ref) => (self.snapshot_from(&slot), old_ref),
                Err(pending) => {
                    drop(slot);
                    if let Some(signal) = pending.signal {
                        self.fire_lock_hook(signal);
                    }
                    return Err(pending.error);
                }
            }
        };
        if let Some(old) = old_ref
            && old != blob_ref
        {
            // Best effort: the file no longer references the old credential.
            let _ = self.env.delete_biometric(&old);
        }
        Ok(self.status_from(snapshot))
    }

    /// Disables biometric unlock: delete the OS credential first, then remove
    /// the wrap from the file.
    pub fn disable_biometric(&self, password: &str) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let _bio_ops = self.lock_bio_ops();

        // phase 1: verify and capture the credential reference.
        let (removed_ref, phase1_snapshot) = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            let removed = match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => {
                    if vault.is_locked() {
                        return Err(CommandError::new(ErrorCode::VaultLocked));
                    }
                    vault.verify_password(password).map_err(map_keystore)?;
                    let removed = vault.biometric_ref().map(str::to_owned);
                    // Cancel an in-flight enable even when there is nothing to
                    // remove: it must not install a wrap after this call.
                    self.state_generation.fetch_add(1, Ordering::SeqCst);
                    removed
                }
            };
            (removed, self.snapshot_from(&slot))
        };
        let Some(removed_ref) = removed_ref else {
            return Ok(self.status_from(phase1_snapshot));
        };

        // phase 2: delete the OS credential without holding the vault lock.
        let deleted = self.env.delete_biometric(&removed_ref);
        let snapshot = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            // The generation advances whatever the OS outcome: an enable that
            // began after phase 1 must not land either way.
            self.state_generation.fetch_add(1, Ordering::SeqCst);
            if !deleted {
                // The credential is still usable, so leave the wrap in place.
                return Err(internal());
            }
            match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => {
                    if let Some(_blob_ref) = vault.take_biometric_blob() {
                        // Removal is already committed in memory; the write is
                        // best effort and a failure must not roll it back.
                        self.state_generation.fetch_add(1, Ordering::SeqCst);
                        if let Ok(bytes) = vault.to_bytes() {
                            let _ = self.store.replace(&bytes);
                        }
                    }
                }
            }
            self.snapshot_from(&slot)
        };
        Ok(self.status_from(snapshot))
    }

    /// Unlocks with a platform-unwrapped MWK.
    ///
    /// A failed decrypt means the OS credential no longer matches the file;
    /// the wrap is removed from memory (and best-effort from disk) so the user
    /// falls back to the password. The result stays `BIOMETRIC_KEY_INVALIDATED`
    /// either way.
    pub fn unlock_biometric(&self, mwk: Zeroizing<Vec<u8>>) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let (unlocked, captured) = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => match vault.unlock_with_mwk(&mwk).map_err(map_keystore)? {
                    BiometricUnlockOutcome::Unlocked => (true, None),
                    BiometricUnlockOutcome::InvalidBiometric => {
                        let captured = vault.biometric_ref().map(str::to_owned).map(|blob_ref| {
                            (blob_ref, self.state_generation.load(Ordering::SeqCst))
                        });
                        (false, captured)
                    }
                },
            }
        };
        drop(mwk);
        if unlocked {
            return self.status();
        }

        let Some((captured_ref, captured_generation)) = captured else {
            return Err(CommandError::new(ErrorCode::BiometricKeyInvalidated));
        };
        #[cfg(test)]
        {
            // Pins the interleaving between capturing and re-locking.
            let hook = self
                .biometric_capture_hook
                .lock()
                .expect("biometric capture hook lock")
                .take();
            if let Some(hook) = hook {
                hook(self);
            }
        }
        let _bio_ops = self.lock_bio_ops();
        let removed = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                // A concurrent duress wipe already removed everything.
                Loaded::Absent => None,
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => {
                    let unchanged = self.state_generation.load(Ordering::SeqCst)
                        == captured_generation
                        && vault.biometric_ref() == Some(captured_ref.as_str());
                    if !unchanged {
                        None
                    } else if let Some(blob_ref) = vault.take_biometric_blob() {
                        // Self-heal uses a plain replace, not the signalled
                        // applier: no mutation runs, so no restore is needed.
                        // a failed write must not restore the dead wrap.
                        self.state_generation.fetch_add(1, Ordering::SeqCst);
                        let after_removal = self.state_generation.load(Ordering::SeqCst);
                        if let Ok(bytes) = vault.to_bytes() {
                            let _ = self.store.replace(&bytes);
                        }
                        Some((blob_ref, after_removal))
                    } else {
                        None
                    }
                }
            }
        };
        if let Some((blob_ref, after_removal)) = removed
            && self.state_generation.load(Ordering::SeqCst) == after_removal
        {
            // Only delete while no later transition installed a new wrap. The
            // attempt itself advances the generation so an enable that starts
            // right after cannot have its fresh wrap deleted by this call.
            let _ = self.env.delete_biometric(&blob_ref);
            self.state_generation.fetch_add(1, Ordering::SeqCst);
        }
        Err(CommandError::new(ErrorCode::BiometricKeyInvalidated))
    }

    /// Drops a wrap the platform reported as invalidated, without a password.
    ///
    /// Same self-heal semantics as [`unlock_biometric`](Self::unlock_biometric)
    /// but reports the resulting status instead of an error.
    pub fn discard_biometric(&self) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let _bio_ops = self.lock_bio_ops();
        let (snapshot, removed) = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            let removed = match &mut *slot {
                Loaded::Absent => None,
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => {
                    if let Some(blob_ref) = vault.take_biometric_blob() {
                        self.state_generation.fetch_add(1, Ordering::SeqCst);
                        let after_removal = self.state_generation.load(Ordering::SeqCst);
                        if let Ok(bytes) = vault.to_bytes() {
                            let _ = self.store.replace(&bytes);
                        }
                        Some((blob_ref, after_removal))
                    } else {
                        None
                    }
                }
            };
            (self.snapshot_from(&slot), removed)
        };
        if let Some((blob_ref, after_removal)) = removed
            && self.state_generation.load(Ordering::SeqCst) == after_removal
        {
            let _ = self.env.delete_biometric(&blob_ref);
            self.state_generation.fetch_add(1, Ordering::SeqCst);
        }
        Ok(self.status_from(snapshot))
    }

    /// The persisted platform blob, for the shell to unwrap and pass to
    /// [`unlock_biometric`](Self::unlock_biometric). `None` while the wipe
    /// latch is set.
    pub fn biometric_blob(&self) -> Result<Option<Vec<u8>>, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        Ok(match &*slot {
            Loaded::Absent => None,
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => vault.biometric_blob().map(<[u8]>::to_vec),
        })
    }

    /// Whether the keystore file carries a biometric wrap. This is the soft
    /// lock gate input, not a statement that biometrics are usable now.
    pub fn biometric_enabled(&self) -> bool {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return false;
        }
        let mut slot = self.lock_vault();
        if self.ensure_loaded(&mut slot).is_err() {
            return false;
        }
        matches!(&*slot, Loaded::Ready(vault) if vault.has_biometric())
    }

    /// Returns the removed biometric blob reference, if any.
    pub fn change_password(
        &self,
        old_password: &str,
        new_password: &str,
    ) -> Result<Option<String>, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        let applied = match &mut *slot {
            Loaded::Absent => Err(PendingLockSignal {
                error: CommandError::new(ErrorCode::VaultUninitialized),
                signal: None,
            }),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => self.apply_and_persist_signaled(vault, |vault| {
                vault.change_password(old_password, new_password)
            }),
        };
        drop(slot);
        match applied {
            Ok(removed) => Ok(removed),
            Err(pending) => {
                if let Some(signal) = pending.signal {
                    self.fire_lock_hook(signal);
                }
                Err(pending.error)
            }
        }
    }

    /// Returns the removed biometric blob reference, if any.
    pub fn enable_duress(
        &self,
        password: &str,
        duress_password: &str,
    ) -> Result<Option<String>, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        let applied = match &mut *slot {
            Loaded::Absent => Err(PendingLockSignal {
                error: CommandError::new(ErrorCode::VaultUninitialized),
                signal: None,
            }),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => self.apply_and_persist_signaled(vault, |vault| {
                vault.enable_duress(password, duress_password)
            }),
        };
        drop(slot);
        match applied {
            Ok(removed) => Ok(removed),
            Err(pending) => {
                if let Some(signal) = pending.signal {
                    self.fire_lock_hook(signal);
                }
                Err(pending.error)
            }
        }
    }

    /// Disables the duress password. The biometric wrap is left untouched.
    pub fn disable_duress(&self, password: &str) -> Result<(), CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        let applied = match &mut *slot {
            Loaded::Absent => Err(PendingLockSignal {
                error: CommandError::new(ErrorCode::VaultUninitialized),
                signal: None,
            }),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                self.apply_and_persist_signaled(vault, |vault| vault.disable_duress(password))
            }
        };
        drop(slot);
        match applied {
            Ok(()) => Ok(()),
            Err(pending) => {
                if let Some(signal) = pending.signal {
                    self.fire_lock_hook(signal);
                }
                Err(pending.error)
            }
        }
    }

    pub fn export_mnemonic(
        &self,
        password: &str,
    ) -> Result<VaultExportMnemonicResponse, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                let phrase = vault.export_mnemonic(password).map_err(map_keystore)?;
                let words: Vec<String> = phrase.split(' ').map(str::to_owned).collect();
                Ok(VaultExportMnemonicResponse { words })
            }
        }
    }

    pub fn export_wallet_key(
        &self,
        password: &str,
    ) -> Result<VaultExportWalletKeyResponse, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                let private_key = vault.export_wallet_key(password).map_err(map_keystore)?;
                Ok(VaultExportWalletKeyResponse {
                    private_key: private_key.to_string(),
                })
            }
        }
    }

    fn create_and_persist(
        &self,
        mnemonic: &Mnemonic,
        password: &str,
    ) -> Result<VaultAddressResponse, CommandError> {
        // Creation returns an unlocked vault, so no second Argon2 run is needed.
        let vault = Vault::create(mnemonic, password).map_err(map_keystore)?;
        self.persist(&vault)?;
        let address = vault.address().map_err(map_keystore)?;
        {
            let mut slot = self.lock_vault();
            *slot = Loaded::Ready(Box::new(vault));
            // Publish the new state and invalidate pending enable tickets in
            // the same critical section that installs the vault.
            self.state_generation.fetch_add(1, Ordering::SeqCst);
        }
        *self.lock_preview() = None;
        self.wipe_failed.store(false, Ordering::SeqCst);
        Ok(VaultAddressResponse { address })
    }

    /// Applies a keystore mutation and persists it. On a write failure the
    /// in-memory vault is restored from the bytes still on disk, so memory and
    /// storage never disagree, and the caller gets a [`PendingLockSignal`].
    ///
    /// Why the signal (hard ordering, david blocker): callers run this while
    /// holding the vault slot lock (`lock_vault`), and the lock hook takes the
    /// storage maintenance lease. Firing the hook inside the slot lock would
    /// create the cycle "slot → lease", which meets "lease → slot" from a
    /// build that probes `is_unlocked` under its lease. So the two
    /// persist-failure branches only *return* the signal; the caller drops the
    /// slot lock and then fires it.
    fn apply_and_persist_signaled<T>(
        &self,
        vault: &mut Vault,
        apply: impl FnOnce(&mut Vault) -> Result<T, KeystoreError>,
    ) -> Result<T, PendingLockSignal> {
        let before = match vault.to_bytes() {
            Ok(bytes) => Zeroizing::new(bytes),
            Err(error) => {
                return Err(PendingLockSignal {
                    error: map_keystore(error),
                    signal: None,
                });
            }
        };
        let result = match apply(vault) {
            Ok(result) => result,
            Err(error) => {
                return Err(PendingLockSignal {
                    error: map_keystore(error),
                    signal: None,
                });
            }
        };
        let bytes = match vault.to_bytes() {
            Ok(bytes) => Zeroizing::new(bytes),
            Err(error) => {
                let restored = match Vault::from_bytes(&before) {
                    Ok(restored) => restored,
                    Err(restore) => {
                        return Err(PendingLockSignal {
                            error: map_keystore(restore),
                            signal: None,
                        });
                    }
                };
                *vault = restored;
                // The restored vault is locked; the gate and the messaging
                // database must follow it.
                self.network.disable();
                return Err(PendingLockSignal {
                    error: map_keystore(error),
                    signal: Some(LockSignal::Locked),
                });
            }
        };
        if self.store.replace(&bytes).is_err() {
            let restored = match Vault::from_bytes(&before) {
                Ok(restored) => restored,
                Err(restore) => {
                    return Err(PendingLockSignal {
                        error: map_keystore(restore),
                        signal: None,
                    });
                }
            };
            *vault = restored;
            self.network.disable();
            return Err(PendingLockSignal {
                error: internal(),
                signal: Some(LockSignal::Locked),
            });
        }
        self.state_generation.fetch_add(1, Ordering::SeqCst);
        Ok(result)
    }

    fn persist(&self, vault: &Vault) -> Result<(), CommandError> {
        let bytes = Zeroizing::new(vault.to_bytes().map_err(map_keystore)?);
        // No keystore exists at this point, so a marker is left over from an
        // erased vault. Clear it before writing the new file: the reverse
        // order would leave a published keystore behind a pending-wipe marker
        // if the process died in between.
        if self.store.wipe_pending() {
            self.store.clear_wipe_marker();
        }
        match self.store.create(&bytes) {
            Ok(()) => Ok(()),
            Err(StoreError::Exists) => Err(invalid_input()),
            Err(_) => Err(internal()),
        }
    }

    fn ensure_loaded(&self, slot: &mut Loaded) -> Result<(), CommandError> {
        if !matches!(slot, Loaded::Unloaded) {
            return Ok(());
        }
        if self.store.wipe_pending() {
            if self.store.exists().map_err(|_| internal())? {
                // A marker beside a live keystore means an erase was started
                // but did not complete: never load that file.
                return Err(internal());
            }
            // Marker only: the erase completed but the marker removal did not.
            self.store.clear_wipe_marker();
            *slot = Loaded::Absent;
            return Ok(());
        }
        match self.store.load().map_err(|error| match error {
            // An oversized file is a bad input, not a storage fault; shells
            // report it as INVALID_INPUT rather than INTERNAL.
            StoreError::TooLarge => invalid_input(),
            _ => internal(),
        })? {
            Some(bytes) => {
                let bytes = Zeroizing::new(bytes);
                let vault = Vault::from_bytes(&bytes).map_err(map_keystore)?;
                *slot = Loaded::Ready(Box::new(vault));
            }
            None => *slot = Loaded::Absent,
        }
        Ok(())
    }

    /// Reads the vault-side status fields from a loaded slot.
    ///
    /// Callers must hold the vault lock: the snapshot and any transition it
    /// accompanies must come from the same critical section.
    fn snapshot_from(&self, slot: &Loaded) -> VaultSnapshot {
        let (state, duress_enabled, biometric_enabled) = match slot {
            Loaded::Absent => (VaultState::Uninitialized, false, false),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) if vault.is_locked() => {
                (VaultState::Locked, false, vault.has_biometric())
            }
            Loaded::Ready(vault) => (
                VaultState::Unlocked,
                vault.has_duress().unwrap_or(false),
                vault.has_biometric(),
            ),
        };
        VaultSnapshot {
            state,
            duress_enabled,
            biometric_enabled: biometric_enabled && !self.wipe_failed.load(Ordering::SeqCst),
        }
    }

    fn lock_vault(&self) -> MutexGuard<'_, Loaded> {
        match self.vault.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_bootstrap(&self) -> MutexGuard<'_, ()> {
        match self.bootstrap.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_hook_slot(&self) -> MutexGuard<'_, Option<LockHook>> {
        match self.lock_hook.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_bio_ops(&self) -> MutexGuard<'_, ()> {
        match self.bio_ops.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_preview(&self) -> MutexGuard<'_, Option<Zeroizing<Vec<u8>>>> {
        match self.preview.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn validate_confirmation(
    mnemonic: &Mnemonic,
    confirm: &[MnemonicConfirmation],
) -> Result<(), CommandError> {
    if confirm.len() != 3 {
        return Err(invalid_input());
    }
    let phrase = mnemonic.phrase().map_err(|_| internal())?;
    let words: Vec<&str> = phrase.split(' ').collect();
    for entry in confirm {
        let expected = words
            .get(usize::from(entry.index))
            .ok_or_else(invalid_input)?;
        if entry.word.trim() != *expected {
            return Err(invalid_input());
        }
    }
    Ok(())
}

fn validate_init(locale: &str, app_version: &str) -> Result<(), CommandError> {
    let locale_ok = !locale.is_empty()
        && locale.len() <= 35
        && locale
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'));
    let version_ok = !app_version.is_empty()
        && app_version.len() <= 64
        && !app_version.chars().any(char::is_control);
    if locale_ok && version_ok {
        Ok(())
    } else {
        Err(invalid_input())
    }
}

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

fn map_delete_password_error(error: KeystoreError) -> CommandError {
    match error {
        KeystoreError::WrongPassword => CommandError::new(ErrorCode::AuthFailed),
        other => map_keystore(other),
    }
}

fn map_keystore(error: KeystoreError) -> CommandError {
    match error {
        KeystoreError::InvalidInput
        | KeystoreError::WeakPassword
        | KeystoreError::DuressSameAsPassword => invalid_input(),
        // The payload authenticated but the recovered entropy is invalid; this
        // comes from Vault::unlock in keel-core's keystore, and older shells
        // always reported it as INTERNAL.
        KeystoreError::Mnemonic(_) => internal(),
        KeystoreError::WrongPassword => CommandError::new(ErrorCode::AuthFailed),
        KeystoreError::Locked => CommandError::new(ErrorCode::VaultLocked),
        KeystoreError::BiometricNotEnabled => CommandError::new(ErrorCode::BiometricUnavailable),
        KeystoreError::DuressEnabled => invalid_input(),
        _ => internal(),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use keel_contracts::push::NotificationPermission;
    use keel_contracts::vault::MnemonicValidationReason;
    use keel_core::MnemonicError;
    use keel_core::keystore::MAX_KEYSTORE_BYTES;

    use super::*;

    const PASSWORD: &str = "correct horse battery staple";
    const DURESS: &str = "a different secret phrase";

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

        fn push_registration(&self) -> Option<PushRegistration> {
            None
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    struct TestDir(PathBuf);

    struct FailBiometricEnv;

    impl SessionEnv for FailBiometricEnv {
        fn biometric(&self) -> BiometricSnapshot {
            Env.biometric()
        }

        fn push_state(&self) -> PushState {
            Env.push_state()
        }

        fn push_registration(&self) -> Option<PushRegistration> {
            None
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            false
        }
    }

    /// Records each blob reference passed to [`SessionEnv::delete_biometric`].
    struct RecordingEnv {
        calls: Mutex<Vec<String>>,
        delete_ok: bool,
    }

    impl SessionEnv for RecordingEnv {
        fn biometric(&self) -> BiometricSnapshot {
            Env.biometric()
        }

        fn push_state(&self) -> PushState {
            Env.push_state()
        }

        fn push_registration(&self) -> Option<PushRegistration> {
            None
        }

        fn delete_biometric(&self, blob_ref: &str) -> bool {
            self.calls
                .lock()
                .expect("calls lock")
                .push(blob_ref.to_string());
            self.delete_ok
        }
    }

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("keel-session-{}-{name}", std::process::id()));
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

    fn open_session(dir: &TestDir) -> VaultSession {
        VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        )
    }

    fn words() -> Vec<String> {
        Mnemonic::from_entropy(&[0u8; 16])
            .expect("mnemonic")
            .phrase()
            .expect("phrase")
            .split(' ')
            .map(str::to_owned)
            .collect()
    }

    fn import_words(session: &VaultSession, password: &str) -> VaultAddressResponse {
        session
            .import(VaultImportRequest {
                words: words(),
                password: password.to_string(),
            })
            .expect("import")
    }

    fn confirmations(words: &[String]) -> Vec<MnemonicConfirmation> {
        vec![
            MnemonicConfirmation {
                index: 0,
                word: words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: words[11].clone(),
            },
        ]
    }

    #[test]
    fn core_init_reports_contract_version_and_state() {
        let dir = TestDir::new("init");
        let session = open_session(&dir);
        let response = session.core_init("zh-Hans-CN", "0.1.0").expect("init");
        assert_eq!(response.contract_version, CONTRACT_VERSION);
        assert_eq!(response.vault.state, VaultState::Uninitialized);
        assert_eq!(response.vault.biometric, BiometricAvailability::Unsupported);
        assert!(!response.vault.has_pattern);
        assert!(session.core_init("", "0.1.0").is_err());
    }

    #[test]
    fn network_gate_starts_closed_and_opens_only_on_request() {
        let dir = TestDir::new("network-gate");
        let session = open_session(&dir);
        assert!(!session.network_enabled(), "a fresh process starts offline");
        assert_eq!(
            session.network_gate().require_enabled().unwrap_err().code,
            ErrorCode::Network
        );

        // Onboarding has no vault yet: the command must not open the gate.
        let response = session.network_enable().expect("enable on empty vault");
        assert!(!response.enabled, "no vault means no network");

        import_words(&session, "gatepass1");
        let response = session.network_enable().expect("enable");
        assert!(response.enabled);
        assert!(session.network_enabled());
        assert!(session.network_gate().require_enabled().is_ok());
        // The gate handed to the network client is the same one.
        assert!(session.network_gate().is_enabled());

        // A locked vault refuses to open the gate, fail-closed.
        session.lock().expect("lock");
        let response = session.network_enable().expect("enable while locked");
        assert!(!response.enabled, "a locked vault must stay offline");
        assert!(!session.network_enabled());
    }

    #[test]
    fn lock_closes_the_network_gate() {
        let dir = TestDir::new("network-gate-lock");
        let session = open_session(&dir);
        import_words(&session, "lockpass1");
        assert!(session.network_enable().expect("enable").enabled);

        session.lock().expect("lock");
        assert!(
            !session.network_enabled(),
            "a lock must stop outbound traffic"
        );
        assert_eq!(
            session.network_gate().require_enabled().unwrap_err().code,
            ErrorCode::Network
        );
    }

    #[test]
    fn duress_wipe_closes_the_network_gate() {
        let dir = TestDir::new("network-gate-duress");
        let session = open_session(&dir);
        import_words(&session, "duresspass1");
        session
            .enable_duress("duresspass1", "duresspass2")
            .expect("enable duress");
        assert!(session.network_enable().expect("enable").enabled);

        assert_eq!(
            session.unlock("duresspass2").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(
            !session.network_enabled(),
            "a duress wipe must stop all traffic"
        );
    }

    #[test]
    fn lock_hook_reports_locked_and_wiped() {
        let dir = TestDir::new("lock-hook-signal");
        let session = open_session(&dir);
        import_words(&session, "hookpass1");
        session
            .enable_duress("hookpass1", "hookpass2")
            .expect("enable duress");

        let signals = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&signals);
        session.register_lock_hook(Arc::new(move |signal| {
            captured.lock().expect("signals").push(signal);
        }));

        session.lock().expect("lock");
        assert_eq!(*signals.lock().expect("signals"), vec![LockSignal::Locked]);

        assert_eq!(
            session.unlock("hookpass2").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            signals.lock().expect("signals").as_slice(),
            &[LockSignal::Locked, LockSignal::Wiped]
        );
    }

    #[test]
    fn lock_session_invalidated_locks_vault_preserves_keystore_and_signals() {
        let dir = TestDir::new("lock-session-invalidated");
        let session = open_session(&dir);
        let address = import_words(&session, "invalidpass1").address;
        assert!(session.network_enable().expect("enable").enabled);

        let signals = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&signals);
        session.register_lock_hook(Arc::new(move |signal| {
            captured.lock().expect("signals").push(signal);
        }));

        let lock_generation = session.lock_generation.load(Ordering::SeqCst);
        let state_generation = session.state_generation.load(Ordering::SeqCst);
        let (status, was_unlocked) = session
            .lock_session_invalidated()
            .expect("session-invalidated lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(was_unlocked);
        assert!(!session.network_enabled());
        assert_eq!(
            session.chat_address().unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            session.lock_generation.load(Ordering::SeqCst),
            lock_generation + 1
        );
        assert_eq!(
            session.state_generation.load(Ordering::SeqCst),
            state_generation + 1
        );
        assert_eq!(
            *signals.lock().expect("signals"),
            vec![LockSignal::SessionInvalidated]
        );

        // Repeated calls stay idempotent and report no transition the second time.
        let (status, was_unlocked) = session
            .lock_session_invalidated()
            .expect("second session-invalidated lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(!was_unlocked);
        assert_eq!(
            signals.lock().expect("signals").as_slice(),
            &[
                LockSignal::SessionInvalidated,
                LockSignal::SessionInvalidated
            ]
        );

        // The keystore was locked, not wiped: the same password still opens it.
        assert!(dir.path().join("keystore.v1").exists());
        assert_eq!(
            session.unlock("invalidpass1").expect("unlock").state,
            VaultState::Unlocked
        );
        assert_eq!(session.chat_address().expect("address"), address);
    }

    #[test]
    fn lock_session_invalidated_discards_a_pending_preview() {
        let dir = TestDir::new("lock-session-invalidated-preview");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        let signals = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&signals);
        session.register_lock_hook(Arc::new(move |signal| {
            captured.lock().expect("signals").push(signal);
        }));

        let (status, was_unlocked) = session
            .lock_session_invalidated()
            .expect("session-invalidated lock");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!was_unlocked);
        assert_eq!(
            *signals.lock().expect("signals"),
            vec![LockSignal::SessionInvalidated]
        );

        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm,
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn lock_session_invalidated_still_signals_on_a_corrupt_keystore() {
        let dir = TestDir::new("lock-session-invalidated-corrupt");
        let session = open_session(&dir);
        std::fs::write(dir.path().join("keystore.v1"), b"not a keystore").expect("write");
        let signals = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&signals);
        session.register_lock_hook(Arc::new(move |signal| {
            captured.lock().expect("signals").push(signal);
        }));

        assert_eq!(
            session.lock_session_invalidated().unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(!session.network_enabled());
        assert_eq!(
            *signals.lock().expect("signals"),
            vec![LockSignal::SessionInvalidated]
        );
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn exposes_identity_material_only_while_unlocked() {
        let dir = TestDir::new("identity-access");
        let session = open_session(&dir);
        let address = import_words(&session, "identitypass1").address;

        let public_key = session.comm_public_key().expect("public key");
        assert!(matches!(public_key[0], 0x02 | 0x03));
        assert_eq!(session.chat_address().expect("address"), address);
        assert_eq!(session.lsk_copy().expect("lsk").len(), 32);

        let challenge = [0xABu8; 32];
        let iat = 1_700_000_000_000;
        let signature = session.sign_login(&challenge, iat).expect("sign");
        assert!(keel_core::sign::verify_login(
            &public_key,
            &challenge,
            iat,
            &signature
        ));

        session.lock().expect("lock");
        assert_eq!(
            session.comm_public_key().unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            session.chat_address().unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert_eq!(session.lsk_copy().unwrap_err().code, ErrorCode::VaultLocked);
        assert_eq!(
            session.sign_login(&challenge, iat).unwrap_err().code,
            ErrorCode::VaultLocked
        );
    }

    #[test]
    fn a_lock_never_loses_to_a_concurrent_enable() {
        use std::sync::atomic::AtomicBool;

        const ROUNDS: usize = 8;

        for round in 0..ROUNDS {
            let dir = TestDir::new(&format!("network-race-{round}"));
            let session = Arc::new(open_session(&dir));
            import_words(&session, "racepass1");
            assert!(session.network_enable().expect("enable").enabled);

            let stop = Arc::new(AtomicBool::new(false));
            let enabler = {
                let session = Arc::clone(&session);
                let stop = Arc::clone(&stop);
                std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        // Before the lock this may legally open the gate; from
                        // the first lock on the vault is locked, so every call
                        // must be refused. Yield each pass: without it the
                        // tight loop starves the lock thread's mutex wait and
                        // the case takes minutes instead of seconds.
                        let _ = session.network_enable();
                        std::thread::yield_now();
                    }
                })
            };

            session.lock_with_transition().expect("lock");
            stop.store(true, Ordering::Relaxed);
            enabler.join().expect("enabler");

            // A lock that returned must have closed the gate: no enable that
            // observed `unlocked` may store `true` after it.
            assert!(
                !session.network_enabled(),
                "round {round}: a lock lost to a concurrent enable"
            );
        }
    }

    #[test]
    fn core_init_rejects_bad_arguments() {
        let dir = TestDir::new("init-args");
        let session = open_session(&dir);

        let cases: Vec<(String, String, bool)> = vec![
            // Bad locale or version: empty, whitespace, control, non-ASCII.
            ("en-US".to_string(), String::new(), false),
            ("en US".to_string(), "0.1.0".to_string(), false),
            ("en-US".to_string(), "0.1.0\n".to_string(), false),
            ("中文".to_string(), "0.1.0".to_string(), false),
            // The limits are byte counts, so one past each is refused.
            ("a".repeat(36), "0.1.0".to_string(), false),
            ("en-US".to_string(), "0".repeat(65), false),
            // Ordinary values, both length limits, and an underscore locale.
            ("zh-Hans-CN".to_string(), "0.1.0".to_string(), true),
            ("a".repeat(35), "0.1.0".to_string(), true),
            ("en-US".to_string(), "0".repeat(64), true),
            ("zh_Hans".to_string(), "0.1.0".to_string(), true),
        ];

        for (locale, version, accepted) in cases {
            let result = session.core_init(&locale, &version);
            if accepted {
                result.unwrap_or_else(|error| {
                    panic!("expected {locale:?}/{version:?} to be accepted, got {error:?}")
                });
            } else {
                assert_eq!(
                    result.expect_err("expected rejection").code,
                    ErrorCode::InvalidInput,
                    "{locale:?}/{version:?} must be rejected as invalid input"
                );
            }
        }
    }

    #[test]
    fn first_run_flow_persists_and_unlocks() {
        let dir = TestDir::new("first-run");
        let session = open_session(&dir);

        let preview = session.preview_mnemonic().expect("preview");
        assert_eq!(preview.words.len(), 12);
        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        let created = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("commit");
        assert!(created.address.starts_with("kl1"));
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(dir.path().join("keystore.v1").exists());

        session.lock().expect("lock");
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            session.unlock("wrong password value").unwrap_err().code,
            ErrorCode::AuthFailed
        );

        let reloaded = open_session(&dir);
        assert_eq!(reloaded.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            reloaded.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn erase_vault_credentials_removes_the_keystore_and_is_idempotent() {
        let dir = TestDir::new("erase-credentials");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert!(session.network_enable().expect("enable").enabled);
        assert!(dir.path().join("keystore.v1").exists());

        session.erase_vault_credentials().expect("erase");
        assert!(!dir.path().join("keystore.v1").exists());
        assert!(
            !session.network_enabled(),
            "the erase closes the network gate"
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );

        session
            .erase_vault_credentials()
            .expect("a second erase is a no-op");
        let restarted = open_session(&dir);
        assert_eq!(
            restarted.status().expect("status").state,
            VaultState::Uninitialized
        );
    }

    #[test]
    fn erase_removes_the_keystore_even_when_it_cannot_be_loaded() {
        let dir = TestDir::new("erase-unloadable");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.store.mark_wipe_pending().expect("marker");
        drop(session);

        // The marker beside a live keystore makes ensure_loaded fail; the
        // erase must still remove the file instead of returning early.
        let restarted = open_session(&dir);
        assert_eq!(restarted.status().unwrap_err().code, ErrorCode::Internal);

        restarted.erase_vault_credentials().expect("erase");
        assert!(!dir.path().join("keystore.v1").exists());
        assert!(
            !dir.path().join("keystore.v1.wipe-pending").exists(),
            "a completed erase clears the marker"
        );
        assert_eq!(
            restarted.status().expect("status").state,
            VaultState::Uninitialized
        );
        restarted
            .erase_vault_credentials()
            .expect("a second erase is a no-op");
    }

    #[test]
    fn a_failed_keystore_wipe_latches_the_session_closed() {
        let dir = TestDir::new("erase-failure");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        let keystore = dir.path().join("keystore.v1");
        std::fs::remove_file(&keystore).expect("remove fixture file");
        std::fs::create_dir(&keystore).expect("make the wipe fail");

        assert_eq!(
            session.erase_vault_credentials().unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(session.wipe_failed());
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal,
            "a failed erase must never fall back to the normal password"
        );
        assert!(
            dir.path().join("keystore.v1.wipe-pending").exists(),
            "the fail-closed marker stays beside the unusable path"
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_unmarkable_erase_keeps_the_biometric_blob_when_the_wipe_fails() {
        let dir = TestDir::new("erase-unmarkable");
        let env = StrongRecordingEnv::new(false);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        assert_eq!(
            session.biometric_blob().expect("blob"),
            Some(BIO_BLOB.to_vec())
        );

        // Neither the marker nor the keystore can be created, truncated or removed.
        let keystore = dir.path().join("keystore.v1");
        std::fs::remove_file(&keystore).expect("remove fixture file");
        std::fs::create_dir(&keystore).expect("make the wipe fail");
        set_dir_mode(dir.path(), 0o500);
        let error = session.erase_vault_credentials().unwrap_err();
        set_dir_mode(dir.path(), 0o700);

        assert_eq!(error.code, ErrorCode::Internal);
        assert!(keystore.exists());
        assert!(
            !dir.path().join("keystore.v1.wipe-pending").exists(),
            "the marker could not be written"
        );
        assert!(
            env.calls().is_empty(),
            "without a marker the blob must survive the failed wipe"
        );
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal,
            "the failed erase still latches the session closed"
        );
    }

    #[test]
    fn delete_password_check_rejects_duress_without_erasing() {
        let dir = TestDir::new("delete-duress");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("duress");
        let keystore = dir.path().join("keystore.v1");

        assert_eq!(
            session.verify_delete_password(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed,
            "the duress password must be treated exactly like a wrong one"
        );
        assert!(keystore.exists(), "the delete check never erases");
        assert!(
            !dir.path().join("keystore.v1.wipe-pending").exists(),
            "the delete check never writes a wipe marker"
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked,
            "the rejected duress password does not lock or wipe the vault"
        );

        session
            .verify_delete_password(PASSWORD)
            .expect("the normal password passes");
        assert_eq!(
            session
                .verify_delete_password("wrong password")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );

        // The duress wipe still belongs to the unlock path alone.
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        let _ = session.unlock(DURESS);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
    }

    #[test]
    fn unlock_for_delete_uses_only_normal_password_without_duress_side_effects() {
        let dir = TestDir::new("unlock-for-delete-duress");
        let session = open_session(&dir);
        let address = import_words(&session, PASSWORD).address;
        session.enable_duress(PASSWORD, DURESS).expect("duress");
        let keystore = dir.path().join("keystore.v1");
        let keystore_before = std::fs::read(&keystore).expect("keystore bytes");
        session.push_store().set_pending_unregister(true);
        session.push_store().set_registered(true);
        let push_path = dir.path().join("push-state.json");
        let push_before = std::fs::read(&push_path).expect("push state");
        assert!(session.network_enable().expect("network").enabled);

        session.lock().expect("lock");
        assert!(!session.network_enabled());
        let state_generation = session.state_generation.load(Ordering::SeqCst);

        assert_eq!(
            session.unlock_for_delete(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed,
            "duress must be rejected like a wrong password"
        );
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            std::fs::read(&keystore).expect("keystore bytes"),
            keystore_before,
            "the rejected duress password must not alter the keystore"
        );
        assert!(
            !dir.path().join("keystore.v1.wipe-pending").exists(),
            "the rejected duress password must not write a wipe marker"
        );
        assert_eq!(
            std::fs::read(&push_path).expect("push state"),
            push_before,
            "push bookkeeping must not change"
        );
        assert!(session.push_store().pending_unregister());
        assert!(session.push_store().registered());
        assert_eq!(
            session.state_generation.load(Ordering::SeqCst),
            state_generation
        );
        assert!(!session.network_enabled());
        assert_eq!(session.biometric_blob().expect("biometric blob"), None);

        assert_eq!(
            session
                .unlock_for_delete("wrong password value")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            std::fs::read(&keystore).expect("keystore bytes"),
            keystore_before
        );

        let status = session
            .unlock_for_delete(PASSWORD)
            .expect("normal delete unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(status.duress_enabled);
        assert_eq!(session.chat_address().expect("address"), address);

        // The ordinary unlock path still wipes on the duress password.
        session.lock().expect("lock");
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!keystore.exists());
    }

    #[test]
    fn unlock_for_delete_keeps_an_unlocked_vault_and_gate_on_duress() {
        let dir = TestDir::new("unlock-for-delete-unlocked");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("duress");
        assert!(session.network_enable().expect("network").enabled);
        session.push_store().set_pending_unregister(true);
        session.push_store().set_registered(true);
        let push_path = dir.path().join("push-state.json");
        let push_before = std::fs::read(&push_path).expect("push state");
        let keystore = dir.path().join("keystore.v1");
        let keystore_before = std::fs::read(&keystore).expect("keystore bytes");
        let state_generation = session.state_generation.load(Ordering::SeqCst);

        assert_eq!(
            session.unlock_for_delete(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked,
            "an already unlocked vault must not be locked by a rejected delete unlock"
        );
        assert!(
            session.network_enabled(),
            "the rejected delete unlock must not close the network gate"
        );
        assert_eq!(
            std::fs::read(&keystore).expect("keystore bytes"),
            keystore_before
        );
        assert!(!dir.path().join("keystore.v1.wipe-pending").exists());
        assert_eq!(std::fs::read(&push_path).expect("push state"), push_before);
        assert_eq!(
            session.state_generation.load(Ordering::SeqCst),
            state_generation
        );

        assert_eq!(
            session
                .unlock_for_delete("wrong password value")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(session.network_enabled());
    }

    #[test]
    fn unlock_for_delete_rejects_wrong_password_without_touching_biometric_blob() {
        let dir = TestDir::new("unlock-for-delete-biometric");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        let blob_before = session
            .biometric_blob()
            .expect("blob")
            .expect("biometric blob present");
        let keystore = dir.path().join("keystore.v1");
        let keystore_before = std::fs::read(&keystore).expect("keystore bytes");
        session.lock().expect("lock");

        assert_eq!(
            session
                .unlock_for_delete("wrong password value")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            session.biometric_blob().expect("blob"),
            Some(blob_before),
            "the biometric wrap must survive a rejected delete unlock"
        );
        assert!(
            env.calls().is_empty(),
            "the delete unlock must not delete the OS biometric credential"
        );
        assert_eq!(
            std::fs::read(&keystore).expect("keystore bytes"),
            keystore_before
        );
        assert!(!dir.path().join("keystore.v1.wipe-pending").exists());

        let status = session
            .unlock_for_delete(PASSWORD)
            .expect("normal delete unlock");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(status.biometric_enabled);
    }

    #[test]
    fn unlock_for_delete_maps_absent_and_wipe_failed() {
        let dir = TestDir::new("unlock-for-delete-absent");
        let session = open_session(&dir);
        assert_eq!(
            session.unlock_for_delete(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );

        import_words(&session, PASSWORD);
        session.wipe_failed.store(true, Ordering::SeqCst);
        assert_eq!(
            session.unlock_for_delete(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn account_delete_marker_round_trips_new_states_and_rejects_malformed_wires() {
        const NONCE: &str = "AAECAwQFBgcICQoLDA0ODw";
        const ADDRESS: &str = "kl1qtestaddress";
        let markers = [
            AccountDeleteMarker::Intent {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
            },
            AccountDeleteMarker::Accepted {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: "task-1".to_owned(),
                accepted_at: 1_700_000_000_000,
            },
            AccountDeleteMarker::Confirmed {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: Some("task-1".to_owned()),
                accepted_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_500,
                completed_at: Some(1_700_000_001_000),
            },
            AccountDeleteMarker::Confirmed {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: Some("task-1".to_owned()),
                accepted_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_500,
                completed_at: None,
            },
            AccountDeleteMarker::Confirmed {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: None,
                accepted_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_500,
                completed_at: Some(1_700_000_001_000),
            },
        ];
        for marker in markers {
            assert_eq!(
                AccountDeleteMarker::from_bytes(&marker.to_bytes()),
                Some(marker)
            );
        }

        // Legacy wires stay explicit and fail-closed; old intent cannot
        // impersonate a new address+nonce intent.
        let legacy_intent = br#"{"state":"intent"}"#;
        assert_eq!(
            AccountDeleteMarker::from_bytes(legacy_intent),
            Some(AccountDeleteMarker::LegacyIntent)
        );
        assert_eq!(
            AccountDeleteMarker::LegacyIntent.to_bytes(),
            legacy_intent.as_slice()
        );
        let legacy_accepted = br#"{"state":"accepted","taskId":"t","acceptedAt":123}"#;
        assert_eq!(
            AccountDeleteMarker::from_bytes(legacy_accepted),
            Some(AccountDeleteMarker::LegacyAccepted {
                task_id: "t".to_owned(),
                accepted_at: 123,
            })
        );
        assert_eq!(
            AccountDeleteMarker::LegacyAccepted {
                task_id: "t".to_owned(),
                accepted_at: 123,
            }
            .to_bytes(),
            legacy_accepted.as_slice()
        );

        // Only Confirmed is erasable; every other variant (including legacy)
        // must not permit the local erase.
        for (wire, erasable) in [
            (
                br#"{"state":"intent","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw"}"#
                    .as_slice(),
                false,
            ),
            (
                br#"{"state":"accepted","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t","acceptedAt":123}"#
                    .as_slice(),
                false,
            ),
            (
                br#"{"state":"confirmed","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t","acceptedAt":123,"updatedAt":124}"#
                    .as_slice(),
                true,
            ),
            (
                br#"{"state":"confirmed","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","acceptedAt":123,"updatedAt":124}"#
                    .as_slice(),
                true,
            ),
            (legacy_intent.as_slice(), false),
            (legacy_accepted.as_slice(), false),
        ] {
            let marker = AccountDeleteMarker::from_bytes(wire).expect("valid marker");
            assert_eq!(
                matches!(marker, AccountDeleteMarker::Confirmed { .. }),
                erasable
            );
        }

        // Malformed or incomplete new wires never fall back to a legacy
        // variant and never become a new intent.
        for bad in [
            br#"{"state":"bogus"}"#.as_slice(),
            br#"{"state":"intent","address":"kl1qtestaddress"}"#.as_slice(),
            br#"{"state":"intent","nonce":"AAECAwQFBgcICQoLDA0ODw"}"#.as_slice(),
            br#"{"state":"intent","address":"","nonce":"AAECAwQFBgcICQoLDA0ODw"}"#.as_slice(),
            br#"{"state":"intent","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODx"}"#
                .as_slice(),
            br#"{"state":"intent","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t"}"#
                .as_slice(),
            br#"{"state":"accepted","taskId":"t"}"#.as_slice(),
            br#"{"state":"accepted","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t"}"#
                .as_slice(),
            br#"{"state":"accepted","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"","acceptedAt":123}"#
                .as_slice(),
            br#"{"state":"accepted","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t","acceptedAt":123,"updatedAt":124}"#
                .as_slice(),
            br#"{"state":"confirmed","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t","acceptedAt":123}"#
                .as_slice(),
            br#"{"state":"confirmed","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"","acceptedAt":123,"updatedAt":124}"#
                .as_slice(),
            br#"{"state":"confirmed","address":"kl1qtestaddress","nonce":"AAECAwQFBgcICQoLDA0ODw","taskId":"t","acceptedAt":123,"updatedAt":124,"extra":1}"#
                .as_slice(),
            b"not json",
        ] {
            assert_eq!(
                AccountDeleteMarker::from_bytes(bad),
                None,
                "malformed marker must fail closed: {}",
                String::from_utf8_lossy(bad)
            );
        }

        // Debug never prints the address or nonce in clear.
        for marker in [
            AccountDeleteMarker::Intent {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
            },
            AccountDeleteMarker::Accepted {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: "task-1".to_owned(),
                accepted_at: 123,
            },
            AccountDeleteMarker::Confirmed {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: Some("task-1".to_owned()),
                accepted_at: 123,
                updated_at: 124,
                completed_at: Some(125),
            },
            AccountDeleteMarker::Confirmed {
                address: ADDRESS.to_owned(),
                nonce: NONCE.to_owned(),
                task_id: None,
                accepted_at: 123,
                updated_at: 124,
                completed_at: Some(125),
            },
        ] {
            let debug = format!("{marker:?}");
            assert!(!debug.contains(ADDRESS), "address leaked: {debug}");
            assert!(!debug.contains(NONCE), "nonce leaked: {debug}");
            assert!(debug.contains("<redacted>"), "missing redaction: {debug}");
        }
    }

    #[test]
    fn account_delete_legacy_markers_map_to_local_unconfirmed_status() {
        let legacy_intent =
            AccountDeleteMarker::from_bytes(br#"{"state":"intent"}"#).expect("legacy intent");
        assert_eq!(legacy_intent, AccountDeleteMarker::LegacyIntent);
        assert!(!matches!(
            legacy_intent,
            AccountDeleteMarker::Confirmed { .. }
        ));
        assert_eq!(
            legacy_intent.legacy_unconfirmed_status(),
            Some(AccountDeleteStatusResponse {
                phase: AccountDeletePhase::Unconfirmed,
                task_id: None,
                accepted_at: None,
                updated_at: None,
                completed_at: None,
            })
        );

        let legacy_accepted = AccountDeleteMarker::from_bytes(
            br#"{"state":"accepted","taskId":"t","acceptedAt":123}"#,
        )
        .expect("legacy accepted");
        assert_eq!(
            legacy_accepted,
            AccountDeleteMarker::LegacyAccepted {
                task_id: "t".to_owned(),
                accepted_at: 123,
            }
        );
        assert!(!matches!(
            legacy_accepted,
            AccountDeleteMarker::Confirmed { .. }
        ));
        assert_eq!(
            legacy_accepted.legacy_unconfirmed_status(),
            Some(AccountDeleteStatusResponse {
                phase: AccountDeletePhase::Unconfirmed,
                task_id: Some("t".to_owned()),
                accepted_at: Some(123),
                updated_at: None,
                completed_at: None,
            })
        );

        const NONCE: &str = "AAECAwQFBgcICQoLDA0ODw";
        for marker in [
            AccountDeleteMarker::Intent {
                address: "kl1qtestaddress".to_owned(),
                nonce: NONCE.to_owned(),
            },
            AccountDeleteMarker::Accepted {
                address: "kl1qtestaddress".to_owned(),
                nonce: NONCE.to_owned(),
                task_id: "task-1".to_owned(),
                accepted_at: 123,
            },
            AccountDeleteMarker::Confirmed {
                address: "kl1qtestaddress".to_owned(),
                nonce: NONCE.to_owned(),
                task_id: None,
                accepted_at: 123,
                updated_at: 124,
                completed_at: None,
            },
        ] {
            assert_eq!(marker.legacy_unconfirmed_status(), None);
        }
    }

    #[test]
    fn account_delete_confirmed_without_task_id_serializes_and_reparses() {
        const NONCE: &str = "AAECAwQFBgcICQoLDA0ODw";
        let intent = AccountDeleteMarker::Intent {
            address: "kl1qtestaddress".to_owned(),
            nonce: NONCE.to_owned(),
        };
        let AccountDeleteMarker::Intent { address, nonce } = intent else {
            panic!("intent marker");
        };
        // A lost acceptance response leaves the marker at Intent while the
        // server may already be done; the status endpoint has no taskId, so
        // the shell builds Confirmed with task_id = None.
        let confirmed = AccountDeleteMarker::Confirmed {
            address,
            nonce,
            task_id: None,
            accepted_at: 100,
            updated_at: 200,
            completed_at: Some(300),
        };
        let bytes = confirmed.to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("marker json");
        assert_eq!(value["state"], "confirmed");
        assert!(value.get("taskId").is_none());
        assert_eq!(
            AccountDeleteMarker::from_bytes(&bytes),
            Some(confirmed.clone())
        );

        let mut null_task_id = value;
        null_task_id["taskId"] = serde_json::Value::Null;
        let null_bytes = serde_json::to_vec(&null_task_id).expect("marker json");
        assert_eq!(
            AccountDeleteMarker::from_bytes(&null_bytes),
            Some(confirmed),
            "wire taskId null maps to None"
        );
    }

    #[test]
    fn account_delete_nonce_generation_and_canonical_validation() {
        let generated = generate_account_delete_nonce().expect("nonce");
        let decoded = decode_account_delete_nonce(&generated).expect("canonical generated nonce");
        assert_eq!(decoded.len(), 16);
        assert_ne!(
            generate_account_delete_nonce().expect("second nonce"),
            generated,
            "generated nonces must not repeat"
        );

        let bytes_32 = [0xABu8; 32];
        let nonce_32 = crate::messaging::http::base64url_encode(&bytes_32);
        assert_eq!(
            decode_account_delete_nonce(&nonce_32),
            Some(bytes_32.to_vec())
        );
        for bad in [
            String::new(),
            "AAECAwQFBgcICQoLDA0OD".to_owned(),
            "AAECAwQFBgcICQoLDA0ODw==".to_owned(),
            "AAECAwQFBgcICQoLDA0ODx".to_owned(),
            crate::messaging::http::base64url_encode(&[0xABu8; 15]),
            crate::messaging::http::base64url_encode(&[0xABu8; 33]),
        ] {
            assert_eq!(
                decode_account_delete_nonce(&bad),
                None,
                "invalid nonce must be rejected"
            );
        }
    }

    #[test]
    fn import_rejects_a_second_vault_and_bad_confirmations() {
        let dir = TestDir::new("import");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        let second = session.import(VaultImportRequest {
            words: words(),
            password: "another good password".to_string(),
        });
        assert_eq!(second.unwrap_err().code, ErrorCode::InvalidInput);

        // A bad confirmation needs its own vault-less session: preview is
        // refused once any vault exists.
        let preview_dir = TestDir::new("import-confirm");
        let preview_session = open_session(&preview_dir);
        let preview = preview_session.preview_mnemonic().expect("preview");
        let wrong = vec![MnemonicConfirmation {
            index: 0,
            word: preview.words[1].clone(),
        }];
        let commit = preview_session.commit(VaultCommitRequest {
            password: PASSWORD.to_string(),
            confirm: wrong,
        });
        assert_eq!(commit.unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[test]
    fn change_password_and_exports_use_the_password() {
        let dir = TestDir::new("change");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let exported = session.export_mnemonic(PASSWORD).expect("mnemonic");
        assert_eq!(exported.words, words());
        let key = session.export_wallet_key(PASSWORD).expect("wallet key");
        assert_eq!(key.private_key.len(), 64);
        assert!(key.private_key.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            session
                .export_mnemonic("wrong password value")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session
                .change_password("wrong password value", "a brand new secret")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );

        session
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        session.lock().expect("lock");
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.unlock("a brand new secret").expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn a_wrong_confirmation_keeps_the_preview_for_a_retry() {
        let dir = TestDir::new("retry");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        let wrong = vec![
            MnemonicConfirmation {
                index: 0,
                word: "zzzz".to_string(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: wrong,
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );

        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        let created = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("retry commit");
        assert!(created.address.starts_with("kl1"));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_commit_keeps_the_preview_for_a_retry() {
        let dir = TestDir::new("commit-write-fail-preview");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        let confirm = || {
            vec![
                MnemonicConfirmation {
                    index: 0,
                    word: preview.words[0].clone(),
                },
                MnemonicConfirmation {
                    index: 5,
                    word: preview.words[5].clone(),
                },
                MnemonicConfirmation {
                    index: 11,
                    word: preview.words[11].clone(),
                },
            ]
        };

        set_dir_mode(dir.path(), 0o500);
        let error = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm: confirm(),
            })
            .unwrap_err();
        set_dir_mode(dir.path(), 0o700);

        // The write failed, so the previewed entropy must survive for a retry.
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!dir.path().join("keystore.v1").exists());
        let created = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm: confirm(),
            })
            .expect("retry commit");
        assert!(created.address.starts_with("kl1"));
    }

    #[test]
    fn oversized_keystore_reports_invalid_input_not_internal() {
        let dir = TestDir::new("oversized-status");
        let session = open_session(&dir);
        std::fs::write(
            dir.path().join("keystore.v1"),
            vec![0u8; MAX_KEYSTORE_BYTES + 1],
        )
        .expect("write");
        assert_eq!(session.status().unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[test]
    fn file_store_rejects_oversized_files_and_wipes_temp_siblings() {
        let dir = TestDir::new("store");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        std::fs::write(store.path(), vec![0u8; MAX_KEYSTORE_BYTES + 1]).expect("write");
        assert!(matches!(store.load(), Err(StoreError::TooLarge)));
        std::fs::remove_file(store.path()).expect("remove");

        std::fs::write(store.path(), b"keystore").expect("write");
        let sibling = dir.path().join("keystore.v1.tmp.123.0");
        std::fs::write(&sibling, b"partial").expect("sibling");
        assert_eq!(store.wipe(), WipeOutcome::Removed);
        assert!(!store.path().exists());
        assert!(!sibling.exists());
    }

    #[cfg(unix)]
    #[test]
    fn file_store_wipe_truncates_before_unlink_when_unlink_fails() {
        let dir = TestDir::new("store-wipe-truncated");
        let store = FileStore::new(dir.path().join("keystore.v1"));
        std::fs::write(store.path(), b"secret").expect("write");

        set_dir_mode(dir.path(), 0o500);
        let outcome = store.wipe();
        set_dir_mode(dir.path(), 0o700);

        assert_eq!(outcome, WipeOutcome::Truncated);
        assert!(store.path().exists(), "the placeholder stays when unlink fails");
        assert_eq!(
            std::fs::metadata(store.path()).expect("metadata").len(),
            0,
            "the content must be truncated and synced first"
        );
        assert!(store.load().expect("load").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn file_store_wipe_keeping_placeholder_leaves_a_synced_zero_length_file() {
        let dir = TestDir::new("store-wipe-placeholder");
        let store = FileStore::new(dir.path().join("keystore.v1"));
        std::fs::write(store.path(), b"secret").expect("write");

        assert_eq!(store.wipe_keeping_placeholder(), WipeOutcome::Truncated);
        assert_eq!(
            std::fs::metadata(store.path()).expect("metadata").len(),
            0
        );
        assert_eq!(store.wipe(), WipeOutcome::Removed);
        assert!(!store.path().exists());
    }

    #[test]
    fn change_password_respects_duress_and_wipes_on_duress_unlock() {
        let dir = TestDir::new("duress");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert!(
            session
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );

        assert_eq!(
            session.change_password(PASSWORD, DURESS).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        session
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        session.lock().expect("lock");

        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.unlock("a brand new secret").expect("unlock").state,
            VaultState::Unlocked
        );
        session.lock().expect("lock");

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn file_store_create_never_clobbers_and_replace_overwrites() {
        let dir = TestDir::new("store-create");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        store.create(b"first").expect("create");
        assert!(matches!(store.create(b"second"), Err(StoreError::Exists)));
        assert_eq!(std::fs::read(store.path()).expect("read"), b"first");

        store.replace(b"third").expect("replace");
        assert_eq!(std::fs::read(store.path()).expect("read"), b"third");
    }

    #[test]
    fn file_store_discards_empty_placeholders() {
        let dir = TestDir::new("store-empty");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        std::fs::write(store.path(), b"").expect("write");
        assert!(!store.exists().expect("exists"));
        assert!(!store.path().exists());
        assert!(store.load().expect("load").is_none());

        std::fs::write(store.path(), b"").expect("write");
        store.cleanup_incomplete();
        assert!(!store.path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn file_store_exists_reports_io_errors_instead_of_absent() {
        let dir = TestDir::new("store-exists-error");
        let blocker = dir.path().join("not-a-dir");
        std::fs::write(&blocker, b"file").expect("write");
        let store = FileStore::new(blocker.join("keystore.v1"));

        // ENOTDIR must surface as an error, never as "no keystore".
        assert!(matches!(store.exists(), Err(StoreError::Io(_))));
    }

    #[cfg(unix)]
    #[test]
    fn file_store_wipe_pending_fails_closed_on_stat_errors() {
        let dir = TestDir::new("store-wipe-pending-error");
        let blocker = dir.path().join("not-a-dir");
        std::fs::write(&blocker, b"file").expect("write");
        let store = FileStore::new(blocker.join("keystore.v1"));

        // An unreadable marker path counts as pending, never as absent.
        assert!(store.wipe_pending());
    }

    #[test]
    fn core_init_clears_crash_leftovers() {
        let dir = TestDir::new("init-cleanup");
        let path = dir.path().join("keystore.v1");
        let tmp = dir.path().join("keystore.v1.tmp.123.0");
        std::fs::write(&path, b"").expect("empty claim");
        std::fs::write(&tmp, b"partial").expect("tmp sibling");

        let session = open_session(&dir);
        let response = session.core_init("en", "0.1.0").expect("init");
        assert_eq!(response.vault.state, VaultState::Uninitialized);
        assert!(!path.exists());
        assert!(!tmp.exists());
    }

    #[test]
    fn concurrent_lock_transition_is_reported_exactly_once() {
        use std::sync::Barrier;

        const THREADS: usize = 8;

        let dir = TestDir::new("lock-concurrent");
        let session = Arc::new(open_session(&dir));
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        let barrier = Arc::new(Barrier::new(THREADS));
        let handles: Vec<_> = (0..THREADS)
            .map(|_| {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    session.lock_with_transition().expect("lock")
                })
            })
            .collect();

        let mut transitions = 0;
        for handle in handles {
            let (status, was_unlocked) = handle.join().expect("join");
            assert_eq!(status.state, VaultState::Locked);
            if was_unlocked {
                transitions += 1;
            }
        }
        // Checking the pre-lock state and locking share one critical section,
        // so exactly one caller can observe the unlocked vault.
        assert_eq!(transitions, 1);

        // Further locks stay idempotent and report no transition.
        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(!was_unlocked);
    }

    #[test]
    fn commit_and_lock_race_never_misses_the_unlock_transition() {
        use std::sync::Barrier;

        const ROUNDS: usize = 8;
        const LOCKS: usize = 7;

        for round in 0..ROUNDS {
            let dir = TestDir::new(&format!("commit-lock-race-{round}"));
            let session = Arc::new(open_session(&dir));
            let preview = session.preview_mnemonic().expect("preview");
            let barrier = Arc::new(Barrier::new(LOCKS + 1));

            let commit_handle = {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                let request = VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: confirmations(&preview.words),
                };
                std::thread::spawn(move || {
                    barrier.wait();
                    session.commit(request)
                })
            };
            let lock_handles: Vec<_> = (0..LOCKS)
                .map(|_| {
                    let session = Arc::clone(&session);
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        session.lock_with_transition().expect("lock")
                    })
                })
                .collect();

            let commit_result = commit_handle.join().expect("commit thread");
            let lock_results: Vec<_> = lock_handles
                .into_iter()
                .map(|handle| handle.join().expect("lock thread"))
                .collect();
            let final_state = session.status().expect("status").state;

            // The hard invariant: a lock that saw the vault still locked must
            // never be followed by an unlocked vault. Creation and locking
            // share the bootstrap mutex, so one of them finishes first.
            if lock_results.iter().any(|(_, was_unlocked)| !was_unlocked) {
                assert_ne!(
                    final_state,
                    VaultState::Unlocked,
                    "round {round}: a lock reported no transition yet the vault ended unlocked"
                );
            }

            match commit_result {
                Ok(_) => {
                    // Commit finished first: it installed the unlocked vault,
                    // so exactly one lock observed the transition, the others
                    // were idempotent, and the vault ends locked.
                    assert_eq!(
                        lock_results
                            .iter()
                            .filter(|(_, was_unlocked)| *was_unlocked)
                            .count(),
                        1,
                        "round {round}: commit won, so exactly one lock must report the transition"
                    );
                    assert_eq!(final_state, VaultState::Locked, "round {round}");
                }
                Err(error) => {
                    // A lock finished first and dropped the preview; the vault
                    // was never created and no lock can report a transition.
                    assert_eq!(error.code, ErrorCode::InvalidInput, "round {round}");
                    assert!(
                        lock_results.iter().all(|(_, was_unlocked)| !was_unlocked),
                        "round {round}: no vault was created, so no lock can report a transition"
                    );
                    assert_eq!(final_state, VaultState::Uninitialized, "round {round}");
                }
            }
        }
    }

    #[test]
    fn lock_after_commit_reports_the_unlock_transition() {
        let dir = TestDir::new("serial-commit-lock");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm: confirmations(&preview.words),
            })
            .expect("commit");

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(was_unlocked);
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
    }

    #[test]
    fn lock_before_commit_drops_the_preview_and_blocks_creation() {
        let dir = TestDir::new("serial-lock-commit");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!was_unlocked);

        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: confirmations(&preview.words),
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!dir.path().join("keystore.v1").exists());
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
    }

    #[test]
    fn lock_after_import_reports_the_unlock_transition() {
        let dir = TestDir::new("serial-import-lock");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(was_unlocked);
    }

    #[test]
    fn lock_finished_before_import_lets_the_import_create() {
        let dir = TestDir::new("serial-lock-then-import");
        let session = open_session(&dir);

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!was_unlocked);

        // The import's generation snapshot is taken after the lock completed,
        // so the (no-op) lock does not invalidate it.
        let created = import_words(&session, PASSWORD);
        assert!(created.address.starts_with("kl1"));
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn lock_queued_behind_import_cannot_leave_an_unlocked_vault() {
        use std::sync::Barrier;

        const ROUNDS: usize = 8;

        for round in 0..ROUNDS {
            let dir = TestDir::new(&format!("import-lock-queued-{round}"));
            let session = Arc::new(open_session(&dir));
            // Hold bootstrap so the import and the lock both queue behind it.
            let hold = session.lock_bootstrap();
            let barrier = Arc::new(Barrier::new(2));

            let import_handle = {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                let request = VaultImportRequest {
                    words: words(),
                    password: PASSWORD.to_string(),
                };
                std::thread::spawn(move || {
                    // The hook runs after the import's generation snapshot, so
                    // the lock below can never complete before that snapshot.
                    session.import_with_snapshot_hook(request, || {
                        barrier.wait();
                    })
                })
            };
            barrier.wait();

            let lock_handle;
            if round % 2 == 0 {
                // Release bootstrap before queueing the lock: the import
                // acquires it first and must be seen as unlocked.
                drop(hold);
                lock_handle = {
                    let session = Arc::clone(&session);
                    std::thread::spawn(move || session.lock_with_transition().expect("lock"))
                };
            } else {
                // Queue the lock before releasing bootstrap so the two race;
                // either serialization is legal and each has its own hard
                // assertion below.
                lock_handle = {
                    let session = Arc::clone(&session);
                    std::thread::spawn(move || session.lock_with_transition().expect("lock"))
                };
                drop(hold);
            }

            let import_result = import_handle.join().expect("import thread");
            let (status, was_unlocked) = lock_handle.join().expect("lock thread");
            let final_state = session.status().expect("status").state;

            match import_result {
                Ok(_) => {
                    // Reverse consistency: a successful import installed an
                    // unlocked vault, so the queued lock must have observed
                    // the transition and the vault ends locked.
                    assert!(
                        was_unlocked,
                        "round {round}: a successful import must make the lock report the transition"
                    );
                    assert_eq!(status.state, VaultState::Locked, "round {round}");
                    assert_eq!(final_state, VaultState::Locked, "round {round}");
                    assert!(dir.path().join("keystore.v1").exists());
                }
                Err(error) => {
                    // The lock finished after the import's snapshot: the
                    // import must be refused before any existence check,
                    // parsing, or write.
                    assert_eq!(error.code, ErrorCode::InvalidInput, "round {round}");
                    assert!(!was_unlocked, "round {round}");
                    assert_eq!(status.state, VaultState::Uninitialized, "round {round}");
                    assert_eq!(final_state, VaultState::Uninitialized, "round {round}");
                    assert!(
                        !dir.path().join("keystore.v1").exists(),
                        "round {round}: a refused import must not write"
                    );
                }
            }
        }
    }

    #[test]
    fn lock_generation_advances_only_on_successful_transitions() {
        let dir = TestDir::new("lock-generation");
        let session = open_session(&dir);
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 0);

        session.lock_with_transition().expect("lock");
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 1);
        session.lock_with_transition().expect("lock");
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 2);

        // A lock that fails while loading the vault must not advance it.
        let corrupt_dir = TestDir::new("lock-generation-corrupt");
        let corrupt = open_session(&corrupt_dir);
        std::fs::write(corrupt_dir.path().join("keystore.v1"), b"not a keystore").expect("write");
        assert_eq!(
            corrupt.lock_with_transition().unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(corrupt.lock_generation.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn lock_discards_a_pending_preview() {
        let dir = TestDir::new("lock-preview");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        session.lock().expect("lock");

        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm,
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!dir.path().join("keystore.v1").exists());

        // Locking cleared the stale entropy, not the create flow itself.
        let fresh = session.preview_mnemonic().expect("preview");
        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: fresh.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: fresh.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: fresh.words[11].clone(),
            },
        ];
        session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("commit after a fresh preview");
    }

    #[test]
    fn preview_is_rejected_once_a_vault_exists() {
        let dir = TestDir::new("preview-exists");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        assert_eq!(
            session.preview_mnemonic().unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn duress_wipe_fails_closed_when_biometric_delete_fails() {
        let dir = TestDir::new("duress-bio-fail");
        let session = VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(FailBiometricEnv),
        );
        import_words(&session, PASSWORD);

        assert_eq!(
            session
                .consume_duress_wipe(Some("bio-ref".to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        // The keystore file is still destroyed, but the surviving keychain key
        // keeps unlock closed for this process.
        assert!(!dir.path().join("keystore.v1").exists());
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn import_after_a_failed_wipe_clears_the_latch() {
        let dir = TestDir::new("wipe-latch-reset");
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        vault.set_biometric_blob_for_test("bio-ref", &[0x01; 61]);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let session = VaultSession::new(FileStore::new(path.clone()), Arc::new(FailBiometricEnv));
        // The wipe did not complete (the OS credential survived), so the call
        // fails closed with INTERNAL instead of reporting the duress outcome.
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::Internal
        );
        // The keystore is gone but the OS credential survived: fail closed.
        assert!(!path.exists());
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );

        // Publishing a new vault clears the latch for this process.
        import_words(&session, PASSWORD);
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn duress_unlock_deletes_biometric_blob() {
        let dir = TestDir::new("duress-bio-blob");
        let path = dir.path().join("keystore.v1");

        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        assert!(
            vault
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );
        vault.set_biometric_blob_for_test("bio-ref", &[0x01; 61]);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = Arc::new(RecordingEnv {
            calls: Mutex::new(Vec::new()),
            delete_ok: true,
        });
        let session = VaultSession::new(FileStore::new(path.clone()), env.clone());

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            *env.calls.lock().expect("calls"),
            vec!["bio-ref".to_string()]
        );
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn duress_wipe_without_marker_keeps_zero_length_placeholder_and_deletes_bio() {
        let dir = TestDir::new("duress-marker-fail-placeholder");
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        vault.set_biometric_blob_for_test("bio-ref", &[0x01; 61]);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = Arc::new(RecordingEnv {
            calls: Mutex::new(Vec::new()),
            delete_ok: true,
        });
        let session = VaultSession::new(FileStore::new(path.clone()), env.clone());

        // The directory refuses the marker, but the keystore file itself can
        // still be truncated and synced.
        set_dir_mode(dir.path(), 0o500);
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        set_dir_mode(dir.path(), 0o700);

        assert_eq!(*env.calls.lock().expect("calls"), vec!["bio-ref".to_string()]);
        assert!(!session.wipe_failed());
        assert!(
            !dir.path().join("keystore.v1.wipe-pending").exists(),
            "the marker could not be written"
        );
        assert!(path.exists(), "the zero-length placeholder stays for startup");
        assert_eq!(std::fs::metadata(&path).expect("metadata").len(), 0);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized,
            "the old vault must no longer be loadable"
        );
    }

    #[test]
    fn disable_duress_turns_off_the_wipe_password() {
        let dir = TestDir::new("disable-duress");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("enable");
        assert!(session.status().expect("status").duress_enabled);

        session.disable_duress(PASSWORD).expect("disable");
        assert!(!session.status().expect("status").duress_enabled);

        session.lock().expect("lock");
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
        session.lock().expect("lock");
        // The former duress password is now just a wrong password: it must not
        // wipe the vault or unlock it.
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
        assert!(dir.path().join("keystore.v1").exists());

        // The change is persisted, not only held in the in-memory vault.
        let restarted = open_session(&dir);
        assert_eq!(
            restarted.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            restarted.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn disable_duress_without_duress_is_idempotent() {
        let dir = TestDir::new("disable-duress-idempotent");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        session.disable_duress(PASSWORD).expect("first disable");
        session.disable_duress(PASSWORD).expect("second disable");
        assert!(!session.status().expect("status").duress_enabled);
    }

    #[cfg(unix)]
    #[test]
    fn disable_duress_write_failure_rolls_back_and_locks() {
        let dir = TestDir::new("disable-duress-write-fail");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("enable");
        assert!(session.network_enable().expect("enable network").enabled);

        set_dir_mode(dir.path(), 0o500);
        let error = session.disable_duress(PASSWORD).unwrap_err();
        set_dir_mode(dir.path(), 0o700);

        // The failed write restores the vault from disk, which leaves it locked.
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        // A restored locked vault must also close the gate: no traffic may
        // keep flowing under a lock the UI never saw.
        assert!(
            !session.network_enabled(),
            "a rollback to a locked vault must close the gate"
        );
        // The persisted file still carries duress.
        let restarted = open_session(&dir);
        restarted.unlock(PASSWORD).expect("unlock");
        assert!(restarted.status().expect("status").duress_enabled);
    }

    #[test]
    fn disable_duress_requires_the_normal_password() {
        let dir = TestDir::new("disable-duress-wrong");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("enable");

        assert_eq!(
            session.disable_duress("wrong password").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.disable_duress(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(session.status().expect("status").duress_enabled);
    }

    #[test]
    fn disable_duress_rejects_an_uninitialized_vault() {
        let dir = TestDir::new("disable-duress-absent");
        let session = open_session(&dir);
        assert_eq!(
            session.disable_duress(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );
    }

    #[test]
    fn disable_duress_keeps_the_biometric_wrap() {
        let dir = TestDir::new("disable-duress-bio");
        let env = StrongRecordingEnv::new(true);
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        vault.set_biometric_blob_for_test("bio-ref", &BIO_BLOB);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let session = VaultSession::new(FileStore::new(path), env.clone());
        session.unlock(PASSWORD).expect("unlock");
        session.disable_duress(PASSWORD).expect("disable");

        assert!(!session.status().expect("status").duress_enabled);
        assert!(session.biometric_enabled());
        assert!(env.calls().is_empty());
    }

    #[test]
    fn duress_wipe_failure_still_revokes_key_and_blocks_unlock() {
        let dir = TestDir::new("duress-bio-wipe-fail");
        let path = dir.path().join("keystore.v1");

        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        assert!(
            vault
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );
        vault.set_biometric_blob_for_test("bio-ref", &[0x01; 61]);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = Arc::new(RecordingEnv {
            calls: Mutex::new(Vec::new()),
            delete_ok: true,
        });
        let session = VaultSession::new(FileStore::new(path.clone()), env.clone());

        // Load the vault into memory before making the store un-wipable, so the
        // duress path reaches the wipe branch instead of failing at load.
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );

        std::fs::remove_file(&path).expect("remove");
        std::fs::create_dir(&path).expect("dir");

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            *env.calls.lock().expect("calls"),
            vec!["bio-ref".to_string()]
        );
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    fn validate(session: &VaultSession, words: Vec<String>) -> MnemonicValidationReason {
        session
            .validate_mnemonic(VaultValidateMnemonicRequest { words })
            .expect("validate")
            .reason
    }

    #[test]
    fn validate_mnemonic_reports_each_reason() {
        let dir = TestDir::new("validate-reasons");
        let session = open_session(&dir);

        assert_eq!(validate(&session, words()), MnemonicValidationReason::Ok);

        let mut short = words();
        short.pop();
        assert_eq!(
            validate(&session, short),
            MnemonicValidationReason::WordCount
        );
        assert_eq!(
            validate(&session, Vec::new()),
            MnemonicValidationReason::WordCount
        );

        let mut unknown = words();
        unknown[0] = "zzzz".to_string();
        assert_eq!(
            validate(&session, unknown),
            MnemonicValidationReason::WordList
        );

        let mut checksum = words();
        checksum[11] = "abandon".to_string();
        assert_eq!(
            validate(&session, checksum),
            MnemonicValidationReason::Checksum
        );
    }

    #[test]
    fn validate_mnemonic_trims_and_lowercases_without_touching_storage() {
        let dir = TestDir::new("validate-normalize");
        let session = open_session(&dir);
        let mut mixed = words();
        mixed[0] = "  ABANDON ".to_string();
        mixed[11] = "\tAbout\t".to_string();

        assert_eq!(validate(&session, mixed), MnemonicValidationReason::Ok);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn validate_mnemonic_never_echoes_words() {
        let request = VaultValidateMnemonicRequest { words: words() };
        let output = format!("{request:?}");
        assert!(!output.contains("abandon"));
        assert!(!output.contains("about"));

        let response = VaultValidateMnemonicResponse {
            reason: MnemonicValidationReason::WordList,
        };
        let output = format!("{response:?}");
        assert!(output.contains("WordList"));
        assert!(!output.contains("abandon"));
    }

    #[test]
    fn unlock_checks_the_password_even_when_already_unlocked() {
        let dir = TestDir::new("unlock-verify");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        assert_eq!(
            session.unlock("wrong password value").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(session.status().expect("status").state, VaultState::Locked);

        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn duress_password_wipes_even_when_already_unlocked() {
        let dir = TestDir::new("duress-unlocked");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("enable");
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn keystore_errors_map_to_command_codes() {
        assert_eq!(
            map_keystore(KeystoreError::WeakPassword).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            map_keystore(KeystoreError::Mnemonic(MnemonicError::UnknownWord)).code,
            ErrorCode::Internal
        );
        assert_eq!(
            map_keystore(KeystoreError::WrongPassword).code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            map_keystore(KeystoreError::DuressSameAsPassword).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            map_keystore(KeystoreError::Locked).code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            map_keystore(KeystoreError::Corrupt).code,
            ErrorCode::Internal
        );
        assert_eq!(
            map_keystore(KeystoreError::Destroyed).code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn corrupt_keystore_reports_internal_not_uninitialized() {
        let dir = TestDir::new("corrupt");
        let session = open_session(&dir);
        std::fs::write(dir.path().join("keystore.v1"), b"not a keystore").expect("write");

        let error = session.status().expect_err("corrupt file must not load");
        assert_eq!(error.code, ErrorCode::Internal);
        assert_ne!(error.code, ErrorCode::VaultUninitialized);
    }

    #[test]
    fn validate_confirmation_trims_rejects_case_and_out_of_bounds_index() {
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let phrase = mnemonic.phrase().expect("phrase");
        let words: Vec<&str> = phrase.split(' ').collect();
        assert_eq!(words.len(), 12);

        let trimmed = vec![
            MnemonicConfirmation {
                index: 0,
                word: format!("  {} ", words[0]),
            },
            MnemonicConfirmation {
                index: 1,
                word: words[1].to_string(),
            },
            MnemonicConfirmation {
                index: 2,
                word: words[2].to_string(),
            },
        ];
        validate_confirmation(&mnemonic, &trimmed).expect("surrounding spaces are trimmed");

        let mut capitalized = words[0].to_string();
        capitalized.replace_range(..1, &words[0][..1].to_ascii_uppercase());
        let upper = vec![
            MnemonicConfirmation {
                index: 0,
                word: capitalized,
            },
            MnemonicConfirmation {
                index: 1,
                word: words[1].to_string(),
            },
            MnemonicConfirmation {
                index: 2,
                word: words[2].to_string(),
            },
        ];
        assert_eq!(
            validate_confirmation(&mnemonic, &upper).unwrap_err().code,
            ErrorCode::InvalidInput
        );

        // A 12-word phrase only has indices 0..=11; anything above is out of bounds.
        for index in [12, u8::MAX] {
            let out_of_bounds = vec![
                MnemonicConfirmation {
                    index: 0,
                    word: words[0].to_string(),
                },
                MnemonicConfirmation {
                    index: 1,
                    word: words[1].to_string(),
                },
                MnemonicConfirmation {
                    index,
                    word: words[0].to_string(),
                },
            ];
            assert_eq!(
                validate_confirmation(&mnemonic, &out_of_bounds)
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput
            );
        }
    }

    #[cfg(unix)]
    fn assert_owner_only(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)
            .expect("keystore metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "keystore file must stay owner-only");
    }

    #[cfg(not(unix))]
    fn assert_owner_only(_path: &Path) {}

    #[test]
    fn keystore_file_is_owner_only_and_leaves_no_temp_files() {
        let dir = TestDir::new("permissions");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let path = dir.path().join("keystore.v1");
        assert_owner_only(&path);

        session
            .change_password(PASSWORD, "another secret")
            .expect("change password");
        assert_owner_only(&path);

        for entry in std::fs::read_dir(dir.path()).expect("read dir") {
            let name = entry.expect("dir entry").file_name();
            assert!(
                !name.to_string_lossy().starts_with("keystore.v1.tmp"),
                "leftover temp file: {name:?}"
            );
        }
    }

    #[test]
    fn wiping_a_missing_file_is_idempotent() {
        let dir = TestDir::new("wipe-missing");
        let store = FileStore::new(dir.path().join("missing.v1"));

        assert_eq!(store.wipe(), WipeOutcome::Removed);
        assert!(!store.path().exists());
        assert_eq!(store.wipe(), WipeOutcome::Removed);
    }

    const BIO_BLOB: [u8; 61] = [0x01; 61];

    struct StrongRecordingEnv {
        calls: Mutex<Vec<String>>,
        delete_ok: bool,
    }

    impl StrongRecordingEnv {
        fn new(delete_ok: bool) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                delete_ok,
            })
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().expect("calls").clone()
        }
    }

    impl SessionEnv for StrongRecordingEnv {
        fn biometric(&self) -> BiometricSnapshot {
            BiometricSnapshot {
                availability: BiometricAvailability::Available,
                strong: true,
            }
        }

        fn push_state(&self) -> PushState {
            Env.push_state()
        }

        fn push_registration(&self) -> Option<PushRegistration> {
            None
        }

        fn delete_biometric(&self, blob_ref: &str) -> bool {
            self.calls.lock().expect("calls").push(blob_ref.to_string());
            self.delete_ok
        }
    }

    fn strong_session(dir: &TestDir, env: &Arc<StrongRecordingEnv>) -> VaultSession {
        VaultSession::new(FileStore::new(dir.path().join("keystore.v1")), env.clone())
    }

    fn enable_biometric(session: &VaultSession, password: &str) -> Zeroizing<Vec<u8>> {
        let ticket = session.enable_biometric_begin(password).expect("begin");
        let mwk = Zeroizing::new(ticket.mwk().to_vec());
        session
            .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
            .expect("finish");
        mwk
    }

    #[test]
    fn enable_persists_wrap_and_status_reports_it() {
        let dir = TestDir::new("bio-enable");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);

        let mwk = enable_biometric(&session, PASSWORD);
        let status = session.status().expect("status");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(status.biometric_enabled);
        assert_eq!(
            session.biometric_blob().expect("blob"),
            Some(BIO_BLOB.to_vec())
        );
        assert!(env.calls().is_empty());

        let restarted = strong_session(&dir, &StrongRecordingEnv::new(true));
        assert_eq!(
            restarted.status().expect("status").state,
            VaultState::Locked
        );
        assert!(restarted.biometric_enabled());
        let unlocked = restarted.unlock_biometric(mwk).expect("unlock");
        assert_eq!(unlocked.state, VaultState::Unlocked);
        assert!(unlocked.biometric_enabled);
    }

    #[test]
    fn enable_rejects_unavailable_uninitialized_wrong_password_and_locked() {
        let dir = TestDir::new("bio-enable-reject");
        let weak = open_session(&dir);
        import_words(&weak, PASSWORD);
        assert_eq!(
            weak.enable_biometric_begin(PASSWORD).unwrap_err().code,
            ErrorCode::BiometricUnavailable
        );

        let env = StrongRecordingEnv::new(true);
        let strong_dir = TestDir::new("bio-enable-reject-strong");
        let session = strong_session(&strong_dir, &env);
        assert_eq!(
            session.enable_biometric_begin(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );
        import_words(&session, PASSWORD);
        assert_eq!(
            session
                .enable_biometric_begin("wrong password")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        session.lock().expect("lock");
        assert_eq!(
            session.enable_biometric_begin(PASSWORD).unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert!(env.calls().is_empty());
    }

    #[test]
    fn enable_ticket_is_invalidated_by_state_transitions() {
        let dir = TestDir::new("bio-enable-cancel");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);

        // A lock between the steps rejects the finish.
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        session.lock().expect("lock");
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::VaultLocked
        );
        assert!(env.calls().is_empty());

        // A password change between the steps rejects the finish.
        session.unlock(PASSWORD).expect("unlock");
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        session
            .change_password(PASSWORD, "another secret")
            .expect("change password");
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(env.calls().is_empty());

        // A disable between the steps rejects the finish even without a wrap.
        let ticket = session
            .enable_biometric_begin("another secret")
            .expect("begin");
        session
            .disable_biometric("another secret")
            .expect("disable");
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(env.calls().is_empty());
    }

    #[test]
    fn enable_keeps_the_same_ref_and_deletes_the_replaced_one() {
        let dir = TestDir::new("bio-enable-ref");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);

        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        session
            .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
            .expect("finish");
        assert!(env.calls().is_empty());

        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        session
            .enable_biometric_finish(ticket, "bio-ref-2", &BIO_BLOB)
            .expect("finish");
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);

        // A failed OS deletion never fails the main operation.
        let dir = TestDir::new("bio-enable-ref-delete-fail");
        let env = StrongRecordingEnv::new(false);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        let status = session
            .enable_biometric_finish(ticket, "bio-ref-2", &BIO_BLOB)
            .expect("finish");
        assert!(status.biometric_enabled);
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);
    }

    #[test]
    fn disable_without_a_wrap_is_idempotent_and_cancels_enable() {
        let dir = TestDir::new("bio-disable-idempotent");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);

        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        let status = session.disable_biometric(PASSWORD).expect("disable");
        assert!(!status.biometric_enabled);
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(env.calls().is_empty());
        assert_eq!(
            session
                .disable_biometric("wrong password")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
    }

    #[test]
    fn disable_requires_an_unlocked_vault() {
        let dir = TestDir::new("bio-disable-locked");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        session.lock().expect("lock");

        assert_eq!(
            session.disable_biometric(PASSWORD).unwrap_err().code,
            ErrorCode::VaultLocked
        );
        assert!(env.calls().is_empty());
    }

    #[test]
    fn disable_delete_failure_keeps_the_wrap() {
        let dir = TestDir::new("bio-disable-delete-fail");
        let env = StrongRecordingEnv::new(false);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);

        assert_eq!(
            session.disable_biometric(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
        // The credential is still usable, so the wrap stays in memory and on
        // disk.
        assert!(session.biometric_enabled());
        assert!(session.biometric_blob().expect("blob").is_some());
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);
        let restarted = strong_session(&dir, &StrongRecordingEnv::new(true));
        assert!(restarted.biometric_enabled());
    }

    #[test]
    fn disable_phase_two_bump_cancels_an_in_flight_enable() {
        let dir = TestDir::new("bio-disable-phase2-bump");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);

        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        session.disable_biometric(PASSWORD).expect("disable");
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }

    #[cfg(unix)]
    fn set_dir_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(path).expect("dir metadata").permissions();
        permissions.set_mode(mode);
        std::fs::set_permissions(path, permissions).expect("set dir mode");
    }

    #[cfg(unix)]
    #[test]
    fn disable_write_failure_still_reports_disabled() {
        let dir = TestDir::new("bio-disable-write-fail");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        let path = dir.path().join("keystore.v1");

        set_dir_mode(dir.path(), 0o500);
        let status = session.disable_biometric(PASSWORD).expect("disable");
        set_dir_mode(dir.path(), 0o700);

        // Removal is committed in memory; the failed write is best effort.
        assert!(!status.biometric_enabled);
        assert!(!session.biometric_enabled());
        assert_eq!(session.biometric_blob().expect("blob"), None);
        let on_disk = std::fs::read(&path).expect("read");
        let persisted = Vault::from_bytes(&on_disk).expect("parse");
        assert!(persisted.has_biometric());
    }

    #[test]
    fn unlock_biometric_wrong_mwk_self_heals_once() {
        let dir = TestDir::new("bio-self-heal");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        session.lock().expect("lock");

        let error = session
            .unlock_biometric(Zeroizing::new(vec![0u8; 32]))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::BiometricKeyInvalidated);
        assert!(!session.biometric_enabled());
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);

        let restarted = strong_session(&dir, &StrongRecordingEnv::new(true));
        assert!(!restarted.biometric_enabled());
        // The normal password still works.
        let status = restarted.unlock(PASSWORD).expect("password unlock");
        assert_eq!(status.state, VaultState::Unlocked);
    }

    #[test]
    fn unlock_biometric_skips_delete_when_a_transition_intervened() {
        let dir = TestDir::new("bio-self-heal-skip");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        session.lock().expect("lock");

        *session.biometric_capture_hook.lock().expect("hook lock") =
            Some(Box::new(|session: &VaultSession| {
                session.state_generation.fetch_add(1, Ordering::SeqCst);
            }));

        let error = session
            .unlock_biometric(Zeroizing::new(vec![0u8; 32]))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::BiometricKeyInvalidated);
        // The removal was skipped: memory and file still carry the wrap.
        assert!(session.biometric_enabled());
        assert!(env.calls().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn unlock_biometric_write_failure_keeps_memory_disabled() {
        let dir = TestDir::new("bio-self-heal-write-fail");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        session.lock().expect("lock");

        let path = dir.path().join("keystore.v1");
        set_dir_mode(dir.path(), 0o500);
        let error = session
            .unlock_biometric(Zeroizing::new(vec![0u8; 32]))
            .unwrap_err();
        set_dir_mode(dir.path(), 0o700);

        assert_eq!(error.code, ErrorCode::BiometricKeyInvalidated);
        // No rollback: the in-memory wrap stays removed even though the write
        // failed, and the dead key was still deleted.
        assert!(!session.biometric_enabled());
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);
        let on_disk = std::fs::read(&path).expect("read");
        let persisted = Vault::from_bytes(&on_disk).expect("parse");
        assert!(persisted.has_biometric());
    }

    #[cfg(unix)]
    #[test]
    fn enable_finish_write_failure_rolls_back_to_the_previous_state() {
        // First enable fails: the vault stays disabled and locked.
        let dir = TestDir::new("bio-enable-write-fail-first");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        set_dir_mode(dir.path(), 0o500);
        let error = session
            .enable_biometric_finish(ticket, "bio-ref", &BIO_BLOB)
            .unwrap_err();
        set_dir_mode(dir.path(), 0o700);
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!session.biometric_enabled());
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert!(env.calls().is_empty());

        // Reinstall fails: the previous wrap is restored.
        let dir = TestDir::new("bio-enable-write-fail-reinstall");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");
        set_dir_mode(dir.path(), 0o500);
        let error = session
            .enable_biometric_finish(ticket, "bio-ref-2", &BIO_BLOB)
            .unwrap_err();
        set_dir_mode(dir.path(), 0o700);
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(session.biometric_enabled());
        assert!(session.biometric_blob().expect("blob").is_some());
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        // The old credential is not deleted when the write failed.
        assert!(env.calls().is_empty());
    }

    #[test]
    fn self_heal_bump_rejects_a_previous_enable_ticket() {
        let dir = TestDir::new("bio-self-heal-ticket");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);
        let ticket = session.enable_biometric_begin(PASSWORD).expect("begin");

        session.lock().expect("lock");
        let _ = session
            .unlock_biometric(Zeroizing::new(vec![0u8; 32]))
            .unwrap_err();
        assert!(!session.biometric_enabled());
        session.unlock(PASSWORD).expect("unlock");

        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref-2", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!session.biometric_enabled());
    }

    #[test]
    fn duress_wipe_rejects_a_previous_enable_ticket() {
        let dir = TestDir::new("bio-wipe-ticket");
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        vault.set_biometric_blob_for_test("bio-ref", &BIO_BLOB);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = StrongRecordingEnv::new(true);
        let session = VaultSession::new(FileStore::new(path), env.clone());
        session.unlock(PASSWORD).expect("password unlock");
        // Duress is already enabled, so `begin` is refused by design. Build the
        // stale ticket directly to exercise the generation fence after the wipe.
        let ticket = BiometricTicket {
            mwk: Zeroizing::new(vec![0u8; 32]),
            generation: session.state_generation.load(Ordering::SeqCst),
        };
        let before = session.state_generation.load(Ordering::SeqCst);

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(session.state_generation.load(Ordering::SeqCst) > before);
        assert_eq!(
            session
                .enable_biometric_finish(ticket, "bio-ref-2", &BIO_BLOB)
                .unwrap_err()
                .code,
            ErrorCode::VaultUninitialized
        );
        // Only the wiped wrap was deleted; the rejected new ref never was.
        assert_eq!(env.calls(), vec!["bio-ref".to_string()]);
    }

    #[test]
    fn import_bumps_state_generation() {
        let dir = TestDir::new("bio-generation-import");
        let session = open_session(&dir);
        assert_eq!(session.state_generation.load(Ordering::SeqCst), 0);
        import_words(&session, PASSWORD);
        assert!(session.state_generation.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn wipe_latch_disables_biometric_paths() {
        let dir = TestDir::new("bio-wipe-latch");
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        vault.set_biometric_blob_for_test("bio-ref", &BIO_BLOB);
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let session = VaultSession::new(FileStore::new(path), Arc::new(FailBiometricEnv));
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(!session.biometric_enabled());
        assert_eq!(session.biometric_blob().expect("blob"), None);
        assert_eq!(
            session
                .unlock_biometric(Zeroizing::new(vec![0u8; 32]))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        assert_eq!(
            session.enable_biometric_begin(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn status_reports_biometric_enabled_across_states() {
        let dir = TestDir::new("bio-status");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);

        let status = session.status().expect("status");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!status.biometric_enabled);

        import_words(&session, PASSWORD);
        let status = session.status().expect("status");
        assert_eq!(status.state, VaultState::Unlocked);
        assert!(!status.biometric_enabled);

        enable_biometric(&session, PASSWORD);
        assert!(session.status().expect("status").biometric_enabled);

        session.lock().expect("lock");
        let status = session.status().expect("status");
        assert_eq!(status.state, VaultState::Locked);
        assert!(status.biometric_enabled);
    }

    #[test]
    fn enable_duress_maps_a_wrong_password_to_auth_failed() {
        let dir = TestDir::new("duress-auth-failed");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        assert_eq!(
            session
                .enable_duress("wrong password value", DURESS)
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert!(!session.status().expect("status").duress_enabled);
    }

    #[test]
    fn change_password_and_enable_duress_clear_the_wrap() {
        let dir = TestDir::new("bio-cross");
        let env = StrongRecordingEnv::new(true);
        let session = strong_session(&dir, &env);
        import_words(&session, PASSWORD);
        enable_biometric(&session, PASSWORD);

        let removed = session
            .change_password(PASSWORD, "another secret")
            .expect("change password");
        assert_eq!(removed.as_deref(), Some("bio-ref"));
        assert!(!session.status().expect("status").biometric_enabled);
        // The session never deletes the OS key itself; the shell does.
        assert!(env.calls().is_empty());

        enable_biometric(&session, "another secret");
        assert_eq!(
            session
                .change_password("wrong password", "third secret")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert!(session.biometric_enabled());

        let removed = session
            .enable_duress("another secret", DURESS)
            .expect("duress");
        assert_eq!(removed.as_deref(), Some("bio-ref"));
        assert!(!session.status().expect("status").biometric_enabled);
    }

    #[test]
    fn wipe_marker_beside_a_keystore_refuses_unlock() {
        let dir = TestDir::new("bio-wipe-marker-refuse");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.store.mark_wipe_pending().expect("marker");

        let restarted = open_session(&dir);
        // A marker beside a live keystore means the erase did not complete.
        assert_eq!(restarted.status().unwrap_err().code, ErrorCode::Internal);
        assert_eq!(
            restarted.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            restarted.biometric_blob().unwrap_err().code,
            ErrorCode::Internal
        );
        // The marker is retained so the refusal survives a restart.
        assert!(restarted.store.wipe_pending());

        // create/import refuse naturally because the keystore still exists.
        let request = VaultImportRequest {
            words: words(),
            password: PASSWORD.to_string(),
        };
        assert_eq!(
            restarted.import(request).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert!(restarted.store.wipe_pending());
    }

    #[test]
    fn marker_only_is_cleared_and_allows_create() {
        let dir = TestDir::new("bio-wipe-marker-only");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        // Simulate a completed erase whose marker removal was interrupted.
        std::fs::remove_file(dir.path().join("keystore.v1")).expect("remove");
        session.store.mark_wipe_pending().expect("marker");

        let restarted = open_session(&dir);
        let status = restarted.status().expect("status");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!restarted.store.wipe_pending());
        assert_eq!(
            restarted.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );

        // Create clears the marker and publishes a fresh keystore.
        import_words(&restarted, PASSWORD);
        assert!(!restarted.store.wipe_pending());
        assert!(dir.path().join("keystore.v1").exists());
        assert_eq!(
            restarted.status().expect("status").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn successful_duress_wipe_clears_the_marker() {
        let dir = TestDir::new("bio-marker-duress");
        let path = dir.path().join("keystore.v1");
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        vault.enable_duress(PASSWORD, DURESS).expect("duress");
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let session = VaultSession::new(FileStore::new(path.clone()), Arc::new(Env));
        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(!session.wipe_failed());
        assert!(!path.exists());
        assert!(!dir.path().join("keystore.v1.wipe-pending").exists());
    }

    #[test]
    fn open_envelope_classified_treats_local_state_as_transient() {
        let dir = TestDir::new("open-classified");
        let session = open_session(&dir);
        let bytes = [0xFFu8; 4];
        let key = [0u8; 33];

        // Uninitialized vault: local state, never a frame verdict.
        assert_eq!(
            session
                .open_envelope_classified("kl1peer", &key, &bytes)
                .map(|_| ()),
            Err(OpenEnvelopeFailure::Transient)
        );

        import_words(&session, PASSWORD);
        // An unlocked vault decides this one on the bytes alone.
        assert_eq!(
            session
                .open_envelope_classified("kl1peer", &key, &bytes)
                .map(|_| ()),
            Err(OpenEnvelopeFailure::Malformed)
        );

        // Locked again: transient, whatever the bytes say.
        let _ = session.lock();
        assert_eq!(
            session
                .open_envelope_classified("kl1peer", &key, &bytes)
                .map(|_| ()),
            Err(OpenEnvelopeFailure::Transient)
        );
    }
}
