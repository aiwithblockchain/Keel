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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{WsConnectionState, WsStatusPayload};

use crate::{LockSignal, NetworkGate, StorageGate, VaultSession};
use clock::{Clock, SystemClock};
use db::MessageDb;
use events::{MessagingEvent, MessagingEventSink, NoopSink};
use session::SessionState;
use tokens::{MemoryTokenStore, RefreshTokenStore};
use transport::{HttpTransport, ReqwestTransport};
use ws::conn::{TungsteniteConnector, WsConnector};

pub(crate) fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub(crate) fn auth_failed() -> CommandError {
    CommandError::new(ErrorCode::AuthFailed)
}

/// Starts the stage-4 orphan sweep on a background thread. Best-effort by
/// design: when the reference set cannot be read nothing is deleted, and the
/// next unlock simply tries again.
fn start_media_sweep(db: Arc<MessageDb>, files: media_files::MediaFiles, now_ms: u64) {
    let _ = std::thread::Builder::new()
        .name("keel-media-sweep".to_owned())
        .spawn(move || {
            let _ = sweep_media_objects(&db, &files, now_ms);
        });
}

/// Fenced variant of [`start_media_sweep`]: the thread reads the reference set
/// first and then sweeps in batches under short write leases (design §5.4).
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
        eprintln!(
            "{{\"m\":\"media.sweep\",\"deleted\":{},\"skipped\":{},\"aborted\":{}}}",
            stats.deleted, stats.skipped, stats.aborted_epoch as u8
        );
    }
    Some(stats)
}

/// Registers the single messaging lock hook: on a gated service it takes the
/// storage fence write side, bumps the epoch first, then closes the database,
/// clears the kernel temp dir, and on a wipe drops the refresh token; always
/// bumps the session epoch and resets the in-memory session (design §5.4 lock
/// hook row).
///
/// The lease acquisition blocks, which is why the hook is only ever fired
/// after the vault slot lock is released: "slot → lease" must not meet the
/// build's "lease → slot" probe. A legacy service (no gate) keeps the
/// historical behaviour — no lease, no storage-epoch bump — as a transition
/// shim only; P1b deletes the legacy constructors and forbids the no-gate
/// fallback.
///
/// `Locked` keeps the refresh token — it lives in the platform's protected
/// store and the network gate is closed while locked. Only a duress wipe
/// clears it. Decrypted media temp files never survive a lock. Per
/// [`LockHook`](crate::LockHook)'s contract, the hook may block on the storage
/// fence (bounded by one in-flight operation) but never on the vault.
fn register_messaging_lock_hook(
    vault: &VaultSession,
    db: Arc<MessageDb>,
    tokens: Arc<dyn RefreshTokenStore>,
    session: Arc<Mutex<SessionState>>,
    session_epoch: Arc<AtomicU64>,
    media_temp_dir: PathBuf,
    gate: Option<Arc<StorageGate>>,
) {
    vault.register_lock_hook(Arc::new(move |signal: LockSignal| {
        // Taking the write side first is what makes the epoch bump and the
        // close one atomic boundary for late writers (design §5.3①/§5.4).
        // A nested acquisition would mean this thread already holds the
        // fence while locking — a bug; fail closed and keep going.
        let lease = match &gate {
            Some(gate) => match gate.maintenance_lease() {
                Ok(lease) => Some(lease),
                // Under the v7.1 order the erase's own hook ran before the
                // latch and already bumped the epoch; an EraseLatched here
                // can only mean a lock arrived inside the deletion segment,
                // which serializes it.
                Err(crate::storage::GateError::EraseLatched) => {
                    #[cfg(debug_assertions)]
                    eprintln!("{{\"m\":\"lock.hook\",\"note\":\"erase_deletion_in_progress\"}}");
                    None
                }
                Err(_) => {
                    // This thread already holds the fence while locking: a
                    // lock-order bug, not a legitimate erase overlap. Debug
                    // builds make it loud; release fails closed and keeps
                    // going.
                    #[cfg(debug_assertions)]
                    {
                        eprintln!("{{\"m\":\"lock.hook\",\"error\":\"nested_lease\"}}");
                        panic!("lock hook acquired the fence while this thread already held it")
                    }
                    #[cfg(not(debug_assertions))]
                    {
                        None
                    }
                }
            },
            None => None,
        };
        if let Some(lease) = &lease {
            lease.bump_epoch();
        }
        db.close();
        media::clear_temp_dir(&media_temp_dir);
        if matches!(signal, LockSignal::Wiped) {
            let _ = tokens.clear();
        }
        session_epoch.fetch_add(1, Ordering::SeqCst);
        *session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = SessionState::default();
    }));
}

/// One sweep pass. `None` means the reference set could not be read; without
/// it nothing may be deleted, so the whole round is cancelled.
fn sweep_media_objects(
    db: &MessageDb,
    files: &media_files::MediaFiles,
    now_ms: u64,
) -> Option<media_files::SweepStats> {
    let referenced = db.referenced_media_paths().ok()?;
    let stats = files.sweep_orphans(now_ms, &referenced);
    #[cfg(debug_assertions)]
    if stats.deleted > 0 || stats.skipped > 0 {
        eprintln!(
            "{{\"m\":\"media.sweep\",\"deleted\":{},\"skipped\":{}}}",
            stats.deleted, stats.skipped
        );
    }
    Some(stats)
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
    events: Arc<dyn MessagingEventSink>,
    base_url: String,
    session: Arc<Mutex<SessionState>>,
    /// Serializes token refresh across HTTP requests and the WS supervisor.
    refresh_guard: tokio::sync::Mutex<()>,
    /// Core-owned directory for decrypted media temp files; wiped on lock and
    /// on service construction.
    media_temp_dir: PathBuf,
    /// Protected ciphertext store beside the database (problem 8, stage 2).
    media_files: media_files::MediaFiles,
    /// Per-task cancellation flags for `media_cancel`.
    media_tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Latest temp file per mediaId, replaced on a fresh download.
    media_handles: Mutex<HashMap<String, PathBuf>>,
    /// Latest live-connection state, written just before each `ws-status`
    /// emit so `session_status` can seed a cold UI. Snapshot lock only: never
    /// held across database, vault or event-sink work.
    ws_status: Mutex<Option<WsStatusPayload>>,
    /// Bumped whenever the session is forgotten (logout, forced end, wipe,
    /// lock hook). A credential writer captures it before its network call and
    /// refuses to commit after a bump, so a late response cannot resurrect a
    /// cleared session.
    session_epoch: Arc<AtomicU64>,
    /// Storage fence injected by the shell (design §5.7). `None` only for
    /// services built through the legacy constructors below; the P1a entry
    /// [`open_ready`](Self::open_ready) always carries one.
    gate: Option<Arc<StorageGate>>,
}

impl MessagingService {
    /// Opens (or creates) the local database at `db_path` and registers the
    /// lock hook: any kernel lock closes the database and forgets the in-memory
    /// login state; only a duress wipe also clears the refresh token.
    ///
    /// Legacy path without a storage fence; build through
    /// [`open_ready`](Self::open_ready) instead. Deleted in P1b.
    #[deprecated(note = "build through MessagingService::open_ready; deleted in P1b")]
    pub fn new(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
    ) -> Result<Self, CommandError> {
        let transport = ReqwestTransport::new()?;
        Self::assemble_legacy(
            vault,
            db_path,
            base_url,
            Arc::new(transport),
            Arc::new(MemoryTokenStore::new()),
            Arc::new(SystemClock::new()),
        )
    }

    /// Same as [`new`](Self::new) with an injected transport (tests).
    ///
    /// Legacy path without a storage fence; deleted in P1b.
    #[deprecated(note = "build through MessagingService::open_ready; deleted in P1b")]
    pub fn with_transport(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
        http: Arc<dyn HttpTransport>,
    ) -> Result<Self, CommandError> {
        Self::assemble_legacy(
            vault,
            db_path,
            base_url,
            http,
            Arc::new(MemoryTokenStore::new()),
            Arc::new(SystemClock::new()),
        )
    }

    /// Full constructor: transports, refresh-token store and clock are
    /// injected. Platform shells pass an OS-backed [`RefreshTokenStore`]
    /// (Keystore / Keychain); tests pass the in-memory one.
    ///
    /// The base URL is validated once here so neither HTTP nor WS can carry a
    /// bearer token to a plaintext remote host: `https`/`wss` always (a `wss`
    /// base is stored as `https` so one base serves both transports), plain
    /// `http` only for a loopback host in debug builds.
    ///
    /// Legacy path without a storage fence; callers must not route writes
    /// through it (a missing gate fails closed). Deleted in P1b.
    #[deprecated(note = "build through MessagingService::open_ready; deleted in P1b")]
    pub fn with_stores(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
        http: Arc<dyn HttpTransport>,
        tokens: Arc<dyn RefreshTokenStore>,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, CommandError> {
        Self::assemble_legacy(vault, db_path, base_url, http, tokens, clock)
    }

    /// Validates the base URL and builds the legacy (ungated) service. Kept
    /// off the deprecated constructors so they never call each other.
    fn assemble_legacy(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
        http: Arc<dyn HttpTransport>,
        tokens: Arc<dyn RefreshTokenStore>,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, CommandError> {
        let base_url: String = base_url.into();
        let base_url = ws::frame::http_base_url(&base_url, cfg!(debug_assertions))
            .map_err(|_| CommandError::new(ErrorCode::InvalidInput))?;
        Self::assemble(vault, db_path.into(), base_url, http, tokens, clock, None)
    }

    /// Shared body of every construction entrance: opens (and migrates) the
    /// database, ensures the media roots, prepares the kernel temp dir,
    /// registers the lock hook and queues the orphan sweep.
    ///
    /// `gate == Some` means the caller holds the storage fence write side and
    /// has re-checked the vault `Unlocked` (only [`open_ready`] passes this);
    /// `None` is the deprecated legacy path.
    fn assemble(
        vault: Arc<VaultSession>,
        db_path: PathBuf,
        base_url: String,
        http: Arc<dyn HttpTransport>,
        tokens: Arc<dyn RefreshTokenStore>,
        clock: Arc<dyn Clock>,
        gate: Option<Arc<StorageGate>>,
    ) -> Result<Self, CommandError> {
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

        register_messaging_lock_hook(
            &vault,
            Arc::clone(&db),
            Arc::clone(&tokens),
            Arc::clone(&session),
            Arc::clone(&session_epoch),
            media_temp_dir.clone(),
            gate.clone(),
        );

        match &gate {
            Some(gate) => start_media_sweep_guarded(
                Arc::clone(&db),
                media_files.clone(),
                Arc::clone(gate),
                clock.now_ms(),
            ),
            None => {
                // A service constructed while the vault is still locked/absent
                // must not keep the message database open.
                if vault.chat_address().is_err() {
                    db.close();
                } else {
                    // Stage 4: reclaim objects no live row references
                    // (replaced pending rows, crash leftovers) and stale
                    // `*.part` files.
                    start_media_sweep(Arc::clone(&db), media_files.clone(), clock.now_ms());
                }
            }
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
            events: Arc::new(NoopSink),
            base_url,
            session,
            refresh_guard: tokio::sync::Mutex::new(()),
            media_temp_dir,
            media_files,
            media_tasks: Mutex::new(HashMap::new()),
            media_handles: Mutex::new(HashMap::new()),
            ws_status: Mutex::new(None),
            session_epoch,
            gate,
        })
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
    /// fallback) must go through this entry, never through
    /// [`with_stores`](Self::with_stores), otherwise an erase deletion segment
    /// can be followed by a late rebuild (design §5.2, david blocker).
    ///
    /// Acquisition order: `erase_ops` (when the caller holds it) → this
    /// method's write lease → `cleanup_ops`; the lease is always taken before
    /// the sweep or view-cache work it guards. Errors are explicit by class:
    /// `EraseLatched` when the latch is set and `NestedLock` when the calling
    /// thread already holds the write side (bounded lease variants return
    /// `Ok(None)` on timeout, never an error). `EraseLatched` and
    /// `EpochChanged` surface as a fail-closed [`ErrorCode::Internal`] command
    /// error; a missing gate also fails closed — a guarded write never falls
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
            Some(gate),
        )?;
        // A lock that landed between the first probe and the hook
        // registration would otherwise leave this service with an open
        // database behind a locked vault; fail closed.
        if !vault_probe.is_unlocked() {
            service.db().close();
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        drop(lease);
        Ok(service)
    }

    /// The storage fence this service was built under, when it was built
    /// through [`open_ready`](Self::open_ready).
    pub fn gate(&self) -> Option<&Arc<StorageGate>> {
        self.gate.as_ref()
    }

    /// (P1a) fail-closed gate accessor for write paths. A service built
    /// through a legacy constructor has no fence, and its writers must error
    /// rather than fall back to the unfenced implementation (design §5.7).
    ///
    /// P1a is a **lazy increment**: the guarded variants exist and the build
    /// / hook / sweep paths use them, but the media and database write chains
    /// are wired in P1b together with the shells' `open_ready` switch and
    /// `stage_tests` gate injection. Legacy construction is only the
    /// transition shim — P1b deletes those constructors and forbids any
    /// no-gate fallback for writes.
    #[allow(dead_code)]
    pub(crate) fn require_gate(&self) -> Result<&Arc<StorageGate>, CommandError> {
        self.gate
            .as_ref()
            .ok_or_else(|| CommandError::new(ErrorCode::Internal))
    }

    pub fn db(&self) -> &Arc<MessageDb> {
        &self.db
    }

    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.clock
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
    pub fn with_event_sink(mut self, sink: Arc<dyn MessagingEventSink>) -> Self {
        self.events = sink;
        self
    }

    pub(crate) fn emit(&self, event: MessagingEvent) {
        self.events.emit(event);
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
mod tests {
    // P1b deletes the legacy constructors; remove this allow with them.
    #![allow(deprecated)]

    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::Mnemonic;

    use super::*;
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

        let service = MessagingService::new(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://127.0.0.1:1",
        )
        .expect("db");
        service.tokens().store("refresh-token").expect("store");
        assert!(service.db().is_open());
        assert!(service.tokens().load().expect("load").is_some());
        // Legacy construction carries no gate: the hook keeps its historical
        // behaviour (no lease, no storage-epoch bump) and still closes the db.
        assert!(service.gate().is_none());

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
    fn with_stores_uses_the_injected_refresh_store() {
        let dir = TestDir::new("stores");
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

        let store = Arc::new(MemoryTokenStore::new());
        let service = MessagingService::with_stores(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(crate::messaging::transport::MockHttp::new()),
            Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
            Arc::new(clock::SystemClock::new()),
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
        )
        .expect("service");
        assert!(service.gate().is_some());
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
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let service = MessagingService::new(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "wss://api.test/",
        )
        .expect("service");
        assert_eq!(service.base_url(), "https://api.test");
    }

    #[test]
    fn an_insecure_base_url_is_rejected_before_the_database_opens() {
        let dir = TestDir::new("insecure-base");
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let error = match MessagingService::new(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "http://api.example.test",
        ) {
            Ok(_) => panic!("plaintext remote base must be rejected"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(!dir.path().join("messages.db").exists());
    }

    #[test]
    fn a_service_built_while_locked_does_not_keep_the_database_open() {
        let dir = TestDir::new("constructed-locked");
        let session = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        ));
        let service = MessagingService::new(
            Arc::clone(&session),
            dir.path().join("messages.db"),
            "https://api.test",
        )
        .expect("construct");
        assert!(!service.db().is_open());
    }
}
