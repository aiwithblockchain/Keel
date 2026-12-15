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

use crate::{LockSignal, NetworkGate, VaultSession};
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
}

impl MessagingService {
    /// Opens (or creates) the local database at `db_path` and registers the
    /// lock hook: any kernel lock closes the database and forgets the in-memory
    /// login state; only a duress wipe also clears the refresh token.
    pub fn new(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
    ) -> Result<Self, CommandError> {
        let transport = ReqwestTransport::new()?;
        Self::with_transport(vault, db_path, base_url, Arc::new(transport))
    }

    /// Same as [`new`](Self::new) with an injected transport (tests).
    pub fn with_transport(
        vault: Arc<VaultSession>,
        db_path: impl Into<PathBuf>,
        base_url: impl Into<String>,
        http: Arc<dyn HttpTransport>,
    ) -> Result<Self, CommandError> {
        Self::with_stores(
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
    pub fn with_stores(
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
        let db = Arc::new(MessageDb::open(db_path)?);
        // Quarantined poison frames age out after 7 days; best-effort here.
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

        let hook_db = Arc::clone(&db);
        let hook_tokens = Arc::clone(&tokens);
        let hook_session = Arc::clone(&session);
        let hook_epoch = Arc::clone(&session_epoch);
        let hook_temp = media_temp_dir.clone();
        // `Locked` closes the database and drops the in-memory session but
        // keeps the refresh token: it lives in the platform's protected store
        // and the network gate is closed while locked. Only a duress wipe
        // clears it. Decrypted media temp files never survive a lock.
        vault.register_lock_hook(Arc::new(move |signal: LockSignal| {
            hook_db.close();
            media::clear_temp_dir(&hook_temp);
            if matches!(signal, LockSignal::Wiped) {
                let _ = hook_tokens.clear();
            }
            hook_epoch.fetch_add(1, Ordering::SeqCst);
            *hook_session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = SessionState::default();
        }));

        // A service constructed while the vault is still locked/absent must
        // not keep the message database open.
        if vault.chat_address().is_err() {
            db.close();
        } else {
            // Stage 4: reclaim objects no live row references (replaced
            // pending rows, crash leftovers) and stale `*.part` files.
            start_media_sweep(Arc::clone(&db), media_files.clone(), clock.now_ms());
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
        })
    }

    pub fn vault(&self) -> &Arc<VaultSession> {
        &self.vault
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
