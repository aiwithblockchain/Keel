//! Local message database (requirements §2.6.1).
//!
//! One SQLite file under the app's data directory. WAL and `secure_delete` are
//! enabled on open; the kernel's lock hook closes the connection and every
//! command fails closed afterwards until the service is rebuilt with an
//! unlocked vault. Inbound rows keep the raw outer envelope; outbound rows hold
//! an LSK-encrypted inner payload, so plaintext never hits the disk. The schema
//! stores metadata only otherwise.

use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard};

use keel_contracts::error::{CommandError, ErrorCode};
use rusqlite::Connection;

use crate::storage::{GateError, GuardedError, ReadGuard, StorageGate};

pub const SCHEMA_VERSION: u32 = 11;

/// Marks the one-shot legacy media cleanup done (v7 migration). Kept as data
/// continuity for databases migrated through v6.
pub(crate) const MEDIA_FILES_SCOPE: &str = "media_files_v1";

const SCHEMA: &str = r#"
CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT,
    direction INTEGER NOT NULL,
    peer TEXT NOT NULL,
    kind INTEGER NOT NULL,
    status TEXT NOT NULL,
    failure_kind TEXT,
    inbound_placeholder TEXT,
    sent_at INTEGER NOT NULL,
    received_at INTEGER,
    created_at INTEGER NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    envelope BLOB,
    local_blob BLOB,
    nonce BLOB,
    unread INTEGER NOT NULL DEFAULT 0,
    exp_secs INTEGER,
    read_at INTEGER,
    expire_at INTEGER,
    deleted_at INTEGER,
    exp_checked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX messages_peer_seq ON messages(peer, local_seq);
CREATE INDEX messages_server_seq ON messages(server_seq);
CREATE INDEX messages_expire_at ON messages(expire_at);
CREATE TABLE relations (
    peer TEXT PRIMARY KEY NOT NULL,
    relation TEXT NOT NULL,
    blocked_at INTEGER,
    cooldown_until INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE TABLE sync_state (
    scope TEXT PRIMARY KEY NOT NULL,
    last_applied_seq INTEGER NOT NULL
);
CREATE TABLE client_id_map (
    peer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (peer, client_id)
);
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS peer_profiles (
  peer TEXT PRIMARY KEY NOT NULL,
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_notes (
  peer TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_blocks (
    peer TEXT PRIMARY KEY NOT NULL,
    blocked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS block_cleanup_pending (
    peer TEXT PRIMARY KEY NOT NULL,
    marker_id TEXT NOT NULL
);
"#;

/// Profile, peer-profile and contact-note tables (design §3, v8). New installs
/// pick them up from [`SCHEMA`]; every historical migration arm also runs this
/// so a database upgraded from any older version ends up with all three.
const PROFILE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS peer_profiles (
  peer TEXT PRIMARY KEY NOT NULL,
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_notes (
  peer TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL, updated_at INTEGER NOT NULL
);
"#;

/// Per-peer local conversation preferences, hidden/delete tombstone state and
/// the deleted inbound server-sequence watermark (schema v10). New installs
/// and every migration arm create it via [`ensure_conversation_prefs`].
const CONVERSATION_PREFS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS conversation_prefs (
    peer TEXT PRIMARY KEY NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    folded INTEGER NOT NULL DEFAULT 0,
    marked_unread INTEGER NOT NULL DEFAULT 0,
    hidden_at INTEGER,
    deleted_through_server_seq INTEGER NOT NULL DEFAULT 0
);
"#;

/// Per-peer local active block set and deferred cleanup markers (schema v11).
/// `local_blocks` is the local authority for "I blocked this peer"; markers
/// protect pending content until a complete server proof resolves them.
const LOCAL_BLOCKS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS local_blocks (
    peer TEXT PRIMARY KEY NOT NULL,
    blocked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS block_cleanup_pending (
    peer TEXT PRIMARY KEY NOT NULL,
    marker_id TEXT NOT NULL
);
"#;

/// Local media objects (S6). `key_sealed`/`key_nonce` hold the LSK-wrapped
/// per-object content key; v7 keeps the ciphertext only in a protected file
/// named by `ciphertext_path` — the legacy BLOB column is gone.
const MEDIA_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS media_objects (
    upload_id TEXT PRIMARY KEY NOT NULL,
    media_id TEXT UNIQUE,
    message_id TEXT NOT NULL DEFAULT '',
    peer TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    plaintext_size INTEGER NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    key_sealed BLOB NOT NULL,
    key_nonce BLOB NOT NULL,
    header BLOB NOT NULL,
    ciphertext_path TEXT,
    ciphertext_sha256 TEXT,
    ciphertext_size INTEGER NOT NULL,
    plaintext_sha256 TEXT,
    chunk_bytes INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    direction INTEGER NOT NULL,
    accepted_at INTEGER,
    expires_at INTEGER,
    acked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_objects_attachment ON media_objects(peer, attachment_id, variant);
CREATE INDEX IF NOT EXISTS media_objects_message ON media_objects(message_id);
"#;

/// The v2 shape without `acked_at`, used to test the 2→3 migration.
#[cfg(test)]
const MEDIA_SCHEMA_V2: &str = r#"
CREATE TABLE media_objects (
    upload_id TEXT PRIMARY KEY NOT NULL,
    media_id TEXT UNIQUE,
    message_id TEXT NOT NULL DEFAULT '',
    peer TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    plaintext_size INTEGER NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    key_sealed BLOB NOT NULL,
    key_nonce BLOB NOT NULL,
    header BLOB NOT NULL,
    ciphertext BLOB,
    ciphertext_sha256 TEXT,
    ciphertext_size INTEGER NOT NULL,
    plaintext_sha256 TEXT,
    chunk_bytes INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    direction INTEGER NOT NULL,
    accepted_at INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX media_objects_attachment ON media_objects(peer, attachment_id, variant);
CREATE INDEX media_objects_message ON media_objects(message_id);
"#;

/// The v5 shape without `ciphertext_path`, used to test the 5→7 migration.
#[cfg(test)]
const MEDIA_SCHEMA_V5: &str = r#"
CREATE TABLE media_objects (
    upload_id TEXT PRIMARY KEY NOT NULL,
    media_id TEXT UNIQUE,
    message_id TEXT NOT NULL DEFAULT '',
    peer TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    plaintext_size INTEGER NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    key_sealed BLOB NOT NULL,
    key_nonce BLOB NOT NULL,
    header BLOB NOT NULL,
    ciphertext BLOB,
    ciphertext_sha256 TEXT,
    ciphertext_size INTEGER NOT NULL,
    plaintext_sha256 TEXT,
    chunk_bytes INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    direction INTEGER NOT NULL,
    accepted_at INTEGER,
    expires_at INTEGER,
    acked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX media_objects_attachment ON media_objects(peer, attachment_id, variant);
CREATE INDEX media_objects_message ON media_objects(message_id);
"#;
/// The v6 shape: `ciphertext_path` added, legacy `ciphertext` still declared.
/// Used to test the 6→7 migration.
#[cfg(test)]
const MEDIA_SCHEMA_V6: &str = r#"
CREATE TABLE media_objects (
    upload_id TEXT PRIMARY KEY NOT NULL,
    media_id TEXT UNIQUE,
    message_id TEXT NOT NULL DEFAULT '',
    peer TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    plaintext_size INTEGER NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    key_sealed BLOB NOT NULL,
    key_nonce BLOB NOT NULL,
    header BLOB NOT NULL,
    ciphertext BLOB,
    ciphertext_path TEXT,
    ciphertext_sha256 TEXT,
    ciphertext_size INTEGER NOT NULL,
    plaintext_sha256 TEXT,
    chunk_bytes INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    direction INTEGER NOT NULL,
    accepted_at INTEGER,
    expires_at INTEGER,
    acked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX media_objects_attachment ON media_objects(peer, attachment_id, variant);
CREATE INDEX media_objects_message ON media_objects(message_id);
"#;
#[cfg(test)]
const SCHEMA_V3: &str = r#"
CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT,
    direction INTEGER NOT NULL,
    peer TEXT NOT NULL,
    kind INTEGER NOT NULL,
    status TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    received_at INTEGER,
    created_at INTEGER NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    envelope BLOB,
    local_blob BLOB,
    nonce BLOB,
    unread INTEGER NOT NULL DEFAULT 0,
    exp_secs INTEGER,
    read_at INTEGER,
    expire_at INTEGER,
    deleted_at INTEGER,
    exp_checked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX messages_peer_seq ON messages(peer, local_seq);
CREATE INDEX messages_server_seq ON messages(server_seq);
CREATE INDEX messages_expire_at ON messages(expire_at);
CREATE TABLE relations (
    peer TEXT PRIMARY KEY NOT NULL,
    relation TEXT NOT NULL,
    blocked_at INTEGER,
    cooldown_until INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE TABLE sync_state (
    scope TEXT PRIMARY KEY NOT NULL,
    last_applied_seq INTEGER NOT NULL
);
CREATE TABLE client_id_map (
    peer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (peer, client_id)
);
"#;

#[derive(Debug)]
#[non_exhaustive]
pub enum DbError {
    Io(std::io::Error),
    Open(rusqlite::Error),
    Sqlite(rusqlite::Error),
    /// The file was written by a newer build; refuse rather than guess.
    UnsupportedSchema(u32),
    /// The database was closed by the lock hook; the caller must reopen it.
    Closed,
    /// The shell paused background database access (lock screen / iOS file
    /// protection); fail closed without touching SQLite until resumed.
    Paused,
    /// The storage epoch moved between entry and commit; the write was
    /// abandoned. Distinct from [`Closed`](Self::Closed) so a guarded writer
    /// never reports a stale-generation abort as a closed database.
    EpochChanged {
        expected: u64,
        actual: u64,
    },
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "database directory: {error}"),
            Self::Open(error) => write!(f, "database open: {error}"),
            Self::Sqlite(error) => write!(f, "database: {error}"),
            Self::UnsupportedSchema(version) => write!(f, "unsupported schema {version}"),
            Self::Closed => f.write_str("database is closed"),
            Self::Paused => f.write_str("database is paused"),
            Self::EpochChanged { expected, actual } => {
                write!(f, "storage epoch moved from {expected} to {actual}")
            }
        }
    }
}

impl std::error::Error for DbError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            Self::Open(error) | Self::Sqlite(error) => Some(error),
            Self::UnsupportedSchema(_)
            | Self::Closed
            | Self::Paused
            | Self::EpochChanged { .. } => None,
        }
    }
}

impl From<rusqlite::Error> for DbError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<DbError> for CommandError {
    fn from(_error: DbError) -> Self {
        CommandError::new(ErrorCode::Internal)
    }
}

impl DbError {
    /// Whether a frame-level failure may clear on retry. A schema mismatch or
    /// a corrupt file is stable: a placeholder would only bury it, so those
    /// keep the Stop path instead of being quarantined.
    pub(crate) fn is_transient(&self) -> bool {
        match self {
            Self::Closed | Self::Io(_) | Self::Paused => true,
            Self::Open(_) => false,
            Self::Sqlite(error) => !matches!(
                error,
                rusqlite::Error::SqliteFailure(code, _)
                    if matches!(
                        code.code,
                        rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
                    )
            ),
            Self::UnsupportedSchema(_) => false,
            // A stale-generation abort is a fence decision, not a frame
            // fault; retrying the same frame cannot make it transient.
            Self::EpochChanged { .. } => false,
        }
    }
}

#[derive(Default)]
struct PauseState {
    paused: bool,
    active: usize,
}

/// Serializes every database entry against background pause and tracks
/// in-flight operations so `set_paused(true)` can wait for a quiet point
/// before running `wal_checkpoint(TRUNCATE)`. Lock order:
/// pause gate -> StorageGate.read -> database mutex.
struct BackgroundPauseGate {
    state: Mutex<PauseState>,
    wake: Condvar,
}

struct PauseActiveGuard<'a> {
    gate: &'a BackgroundPauseGate,
}

impl BackgroundPauseGate {
    fn new() -> Self {
        Self {
            state: Mutex::new(PauseState::default()),
            wake: Condvar::new(),
        }
    }

    fn enter(&self) -> Result<PauseActiveGuard<'_>, DbError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.paused {
            return Err(DbError::Paused);
        }
        state.active = state.active.saturating_add(1);
        Ok(PauseActiveGuard { gate: self })
    }

    fn is_paused(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .paused
    }

    /// Marks the gate paused and blocks until every in-flight operation has
    /// left. New callers observe paused immediately and fail with
    /// [`DbError::Paused`] instead of joining the wait.
    fn pause_and_wait(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.paused = true;
        while state.active > 0 {
            state = self
                .wake
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn resume(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.paused = false;
        self.wake.notify_all();
    }
}

impl Drop for PauseActiveGuard<'_> {
    fn drop(&mut self) {
        let mut state = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active = state.active.saturating_sub(1);
        if state.active == 0 {
            self.gate.wake.notify_all();
        }
    }
}

/// The messaging database, closed by the kernel lock hook. Once closed it
/// stays closed; commands fail closed until the service is rebuilt.
pub struct MessageDb {
    path: PathBuf,
    connection: Mutex<Option<Connection>>,
    pause: BackgroundPauseGate,
    /// Serializes pause/resume transitions so a resume cannot slip in while
    /// the paused checkpoint is still running.
    pause_transition: Mutex<()>,
}

impl MessageDb {
    /// Opens or creates the database at `path` and applies the schema.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, DbError> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(DbError::Io)?;
        }
        let mut connection = Connection::open(&path).map_err(DbError::Open)?;
        configure(&connection)?;
        migrate(&mut connection)?;
        ensure_quarantine(&mut connection)?;
        reconcile(&connection)?;
        Ok(Self {
            path,
            connection: Mutex::new(Some(connection)),
            pause: BackgroundPauseGate::new(),
            pause_transition: Mutex::new(()),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn is_open(&self) -> bool {
        self.lock().is_some()
    }

    /// Closes the connection; the next [`with_connection`](Self::with_connection)
    /// fails with [`DbError::Closed`]. Idempotent. Does not touch the
    /// background pause gate so the lock hook can never deadlock on it.
    pub fn close(&self) {
        *self.lock() = None;
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.pause.is_paused()
    }

    /// Pauses or resumes all database entry points. Pausing sets the gate
    /// first (new callers fail closed with [`DbError::Paused`]), waits for
    /// every in-flight operation to leave, then runs
    /// `wal_checkpoint(TRUNCATE)` while the database is quiet. The caller must
    /// invoke this off the UI/lifecycle lock; it may block on active work.
    pub(crate) fn set_paused(&self, gate: &StorageGate, paused: bool) {
        let _transition = self
            .pause_transition
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !paused {
            self.pause.resume();
            return;
        }
        self.pause.pause_and_wait();
        // No operation is active now; take the fence read side so the lock
        // hook's write lease/close cannot race this checkpoint. A latched or
        // closed gate simply skips the best-effort checkpoint.
        if let Ok(_guard) = gate.read() {
            let mut connection = self.lock();
            if let Some(connection) = connection.as_mut() {
                let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
            }
        }
    }

    /// Removes quarantined frames created before `cutoff_ms`.
    pub(crate) fn purge_quarantine(&self, cutoff_ms: u64) -> Result<u64, DbError> {
        self.with_connection(|connection| {
            Ok(connection.execute(
                "DELETE FROM inbound_quarantine WHERE created_at < ?1",
                rusqlite::params![i64::try_from(cutoff_ms).unwrap_or(i64::MAX)],
            )? as u64)
        })
    }

    /// Removes every quarantined frame (logout and forced end). Best effort:
    /// the callers ignore failures. Like every writer it runs under the fence
    /// read side, so a lock or erase that already happened fails the delete
    /// closed instead of touching the next generation's database.
    pub(crate) fn clear_quarantine(
        &self,
        gate: &StorageGate,
        expected_epoch: u64,
    ) -> Result<u64, GuardedError<DbError>> {
        self.with_connection_guarded(gate, expected_epoch, |connection, _guard| {
            Ok(connection.execute("DELETE FROM inbound_quarantine", [])? as u64)
        })
    }

    /// [`clear_quarantine`](Self::clear_quarantine) for the lock hook, which
    /// already holds the storage write side and must not re-acquire the fence.
    /// The [`Lease`](crate::storage::Lease) token proves the caller owns the
    /// write side, so the delete runs under the same exclusion as the hook's
    /// epoch bump and database close.
    pub(crate) fn clear_quarantine_locked(
        &self,
        _lease: &crate::storage::Lease,
    ) -> Result<u64, DbError> {
        // The lock hook runs under the write lease and must not touch the
        // pause gate; use direct connection access.
        self.with_connection_locked(|connection| {
            Ok(connection.execute("DELETE FROM inbound_quarantine", [])? as u64)
        })
    }

    /// Every ciphertext path a live row still references, for the stage-4
    /// orphan sweep. Callers must not delete anything when this fails: there
    /// is no safe empty set unless the table is actually empty.
    pub(crate) fn referenced_media_paths(&self) -> Result<HashSet<String>, DbError> {
        let mut out = HashSet::new();
        self.with_connection(|connection| {
            let mut statement = connection.prepare(
                "SELECT ciphertext_path FROM media_objects WHERE ciphertext_path IS NOT NULL",
            )?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                if let Some(path) = row.get::<_, Option<String>>(0)? {
                    out.insert(path);
                }
            }
            Ok(())
        })?;
        Ok(out)
    }

    /// Runs `read` against the open connection. From P1a on this entry is
    /// **read-only by contract**: every statement with a side effect (insert,
    /// update, delete, schema change) must go through
    /// [`with_connection_guarded`](Self::with_connection_guarded). The
    /// implementation phase audits the existing call sites to split readers
    /// from writers (design §5.1). Never take a vault lock, the storage lease
    /// or the fence read side inside the closure: the message database is
    /// last in the fixed lock order, so any acquisition here would invert it.
    ///
    /// Documented exceptions: the build's `purge_quarantine` and the expiry
    /// cleanup Phase A transactions (startup and NextLogin boundary) run
    /// inside a storage write lease (`open_ready` / the maintenance lease),
    /// where taking the fence again would be `NestedLock`; those are the
    /// `*_locked` forms and are safe.
    pub fn with_connection<T>(
        &self,
        read: impl FnOnce(&mut Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let _active = self.pause.enter()?;
        let mut guard = self.lock();
        let connection = guard.as_mut().ok_or(DbError::Closed)?;
        read(connection)
    }

    /// (P1a) explicit read-only entry, same body as
    /// [`with_connection`](Self::with_connection). The implementation-phase
    /// audit moves every pure reader to this name, so a remaining
    /// `with_connection` caller is unambiguously a writer awaiting the guarded
    /// variant.
    #[allow(dead_code)]
    pub(crate) fn with_connection_read<T>(
        &self,
        read: impl FnOnce(&mut Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        self.with_connection(read)
    }

    /// (P1a) runs the writer under the storage fence's read side
    /// and hands the closure the guard captured at entry. The guard is held
    /// for the whole closure — the side-effect operation is covered end to
    /// end — and a transactional closure commits through [`commit_guarded`],
    /// which re-compares the epoch and abandons with [`DbError::EpochChanged`]
    /// (never `Closed`, so a stale-generation abort is not misreported).
    /// `expected_epoch` lets the caller bail out before touching the
    /// connection at all. Lock order: fence read side, then the database
    /// mutex (design §5.1/§5.3①).
    ///
    /// Errors are explicit by class: `GuardedError::Gate(GateError::NestedLock)`
    /// when the calling thread already holds the write side,
    /// `Gate(GateError::EpochChanged { .. })` when `expected_epoch` no longer
    /// matches at entry, and `Inner(DbError)` for the connection itself.
    pub(crate) fn with_connection_guarded<'g, T>(
        &self,
        gate: &'g StorageGate,
        expected_epoch: u64,
        write: impl FnOnce(&mut Connection, &ReadGuard<'g>) -> Result<T, DbError>,
    ) -> Result<T, GuardedError<DbError>> {
        let _active = self.pause.enter().map_err(GuardedError::Inner)?;
        let guard = gate.read()?;
        guard.check_epoch(expected_epoch)?;
        let mut connection = self.lock();
        let conn = connection
            .as_mut()
            .ok_or(GuardedError::Inner(DbError::Closed))?;
        write(conn, &guard).map_err(GuardedError::Inner)
    }

    /// Direct connection access for `*_locked` callers that already hold the
    /// storage write lease (the lock hook). They must not touch the pause gate.
    fn with_connection_locked<T>(
        &self,
        op: impl FnOnce(&mut Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let mut guard = self.lock();
        let connection = guard.as_mut().ok_or(DbError::Closed)?;
        op(connection)
    }

    fn lock(&self) -> MutexGuard<'_, Option<Connection>> {
        match self.connection.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

/// Maps a guarded database failure onto the command boundary.
///
/// Boundary table: `EraseLatched` and `NestedLock` fail closed with
/// `ErrorCode::Internal`; an epoch move — `GateError::EpochChanged` (entry
/// check) or a commit-time `DbError::EpochChanged` arriving as `Inner` — answers
/// `ErrorCode::VaultLocked`, because a lock or erase landed between the
/// command's capture and its write, and the caller's next step is to wait for
/// the same account to unlock, or for that account to be erased. A stale
/// generation is never reported as a closed database and never becomes a
/// "retry the command" answer. `Inner` otherwise keeps the existing
/// `From<DbError>` mapping. The kernel layer keeps the two classes distinct:
/// [`DbError::is_transient`] still returns
/// `false` for `EpochChanged`, so the inbound path classifies a commit-time
/// change as `Stop`, while a fence refusal at entry is `Transient` (the
/// rebuilt service retries the frame).
///
/// `site` names the write point and appears in the debug-build log line for a
/// fence refusal, so a lock-order bug (`nested_lease`) is locatable instead of
/// failing silently behind `INTERNAL`.
pub(crate) fn guarded_db_error(site: &'static str, error: GuardedError<DbError>) -> CommandError {
    match error {
        GuardedError::Gate(error) => {
            #[cfg(debug_assertions)]
            {
                let kind = match &error {
                    GateError::NestedLock => "nested_lease",
                    GateError::EraseLatched => "erase_latched",
                    GateError::EpochChanged { .. } => "epoch_changed",
                };
                keel_core::log::write(format_args!(
                    "{{\"m\":\"db.guard\",\"site\":\"{site}\",\"kind\":\"{kind}\"}}"
                ));
            }
            #[cfg(not(debug_assertions))]
            {
                let _ = (site, &error);
            }
            if matches!(error, GateError::EpochChanged { .. }) {
                super::vault_locked_error()
            } else {
                CommandError::new(ErrorCode::Internal)
            }
        }
        // A commit-time move means the same as the entry check: a lock or
        // erase landed, so the command answers like any locked-vault call.
        GuardedError::Inner(DbError::EpochChanged { .. }) => super::vault_locked_error(),
        GuardedError::Inner(error) => CommandError::from(error),
    }
}

/// Commits a guarded writer transaction after re-comparing the fence
/// generation it started under (design §5.1). The [`ReadGuard`] is alive, so
/// the epoch cannot move while the transaction is open; the comparison makes
/// the contract explicit and keeps a future reordering from committing into a
/// new generation. A mismatch drops the transaction, which rolls it back.
pub(crate) fn commit_guarded(
    transaction: rusqlite::Transaction<'_>,
    guard: &ReadGuard<'_>,
    expected_epoch: u64,
) -> Result<(), DbError> {
    if guard.epoch() != expected_epoch {
        return Err(DbError::EpochChanged {
            expected: expected_epoch,
            actual: guard.epoch(),
        });
    }
    transaction.commit().map_err(DbError::from)
}

impl fmt::Debug for MessageDb {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageDb")
            .field("path", &self.path)
            .field("open", &self.is_open())
            .finish()
    }
}

/// Frames whose envelope could not be attributed to a peer at all. Kept
/// outside the message history: no cursor, no `sync_pull`, no UI. The empty
/// id is a real value, not NULL, so the `(id, server_seq)` key dedupes replays.
pub(crate) const QUARANTINE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS inbound_quarantine (
    id TEXT NOT NULL,
    server_seq INTEGER NOT NULL,
    frame BLOB NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id, server_seq)
);
"#;

/// Column list matching [`StoredMessage::read`], in order.
pub(crate) const MESSAGE_COLUMNS: &str = "id, direction, peer, kind, status, sent_at, server_seq, envelope, local_blob, nonce, local_seq, inbound_placeholder, exp_secs, read_at, expire_at, deleted_at, exp_checked, client_id, failure_kind, received_at";

/// One row of `messages` as the messaging layer reads it.
#[derive(Clone)]
pub(crate) struct StoredMessage {
    pub id: String,
    pub direction: i64,
    pub peer: String,
    pub kind: i64,
    pub status: String,
    pub sent_at: u64,
    pub server_seq: Option<u64>,
    pub envelope: Option<Vec<u8>>,
    pub local_blob: Option<Vec<u8>>,
    pub nonce: Option<Vec<u8>>,
    pub local_seq: u64,
    /// `Some(reason)` on an inbound placeholder row whose frame failed
    /// terminally; such rows are never decrypted for content.
    pub inbound_placeholder: Option<String>,
    pub exp_secs: Option<u64>,
    #[allow(dead_code)]
    pub read_at: Option<u64>,
    pub expire_at: Option<u64>,
    pub deleted_at: Option<u64>,
    #[allow(dead_code)]
    pub exp_checked: bool,
    /// Send idempotency key on outgoing rows; `None` for inbound rows.
    pub client_id: Option<String>,
    /// Local failure classification on failed outgoing rows.
    pub failure_kind: Option<String>,
    /// Server acceptance time in epoch milliseconds from `messages.received_at`
    /// (written only by `mark_sent` on outgoing rows; NULL otherwise).
    pub received_at: Option<u64>,
}

impl fmt::Debug for StoredMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredMessage")
            .field("id", &"<id>")
            .field("direction", &self.direction)
            .field("peer", &"<redacted>")
            .field("kind", &self.kind)
            .field("status", &self.status)
            .field("sent_at", &self.sent_at)
            .field("server_seq", &self.server_seq)
            .field("envelope", &self.envelope.as_ref().map(Vec::len))
            .field("local_blob", &self.local_blob.as_ref().map(Vec::len))
            .field("nonce", &self.nonce.as_ref().map(Vec::len))
            .field("local_seq", &self.local_seq)
            .field("inbound_placeholder", &self.inbound_placeholder)
            .field("exp_secs", &self.exp_secs)
            .field("expire_at", &self.expire_at)
            .field("deleted_at", &self.deleted_at)
            .field("client_id", &self.client_id.as_ref().map(|_| "<id>"))
            .field("failure_kind", &self.failure_kind)
            .field("received_at", &self.received_at)
            .finish()
    }
}

impl StoredMessage {
    pub(crate) fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let unsigned = |index: usize| -> rusqlite::Result<u64> {
            let value: i64 = row.get(index)?;
            Ok(u64::try_from(value).unwrap_or(0))
        };
        Ok(Self {
            id: row.get(0)?,
            direction: row.get(1)?,
            peer: row.get(2)?,
            kind: row.get(3)?,
            status: row.get(4)?,
            sent_at: unsigned(5)?,
            server_seq: row
                .get::<_, Option<i64>>(6)?
                .and_then(|value| u64::try_from(value).ok()),
            envelope: row.get(7)?,
            local_blob: row.get(8)?,
            nonce: row.get(9)?,
            local_seq: unsigned(10)?,
            inbound_placeholder: row.get(11)?,
            exp_secs: row
                .get::<_, Option<i64>>(12)?
                .and_then(|value| u64::try_from(value).ok()),
            read_at: row
                .get::<_, Option<i64>>(13)?
                .and_then(|value| u64::try_from(value).ok()),
            expire_at: row
                .get::<_, Option<i64>>(14)?
                .and_then(|value| u64::try_from(value).ok()),
            deleted_at: row
                .get::<_, Option<i64>>(15)?
                .and_then(|value| u64::try_from(value).ok()),
            exp_checked: row.get::<_, i64>(16)? != 0,
            client_id: row.get(17)?,
            failure_kind: row.get(18)?,
            received_at: row
                .get::<_, Option<i64>>(19)?
                .and_then(|value| u64::try_from(value).ok()),
        })
    }
}

fn configure(connection: &Connection) -> Result<(), DbError> {
    // WAL keeps readers from blocking the writer. The result row is the mode
    // SQLite actually accepted; a `:memory:` database reports "memory".
    connection
        .query_row("PRAGMA journal_mode = WAL", [], |row| {
            row.get::<_, String>(0)
        })
        .map_err(DbError::Sqlite)?;
    // Zero freed pages so deleted messages and envelopes do not linger.
    connection
        .pragma_update(None, "secure_delete", "ON")
        .map_err(DbError::Sqlite)?;
    connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(DbError::Sqlite)?;
    Ok(())
}

/// A process that died mid-send leaves outbound rows in `sending`; they can
/// never complete on their own, so surface them as retryable failures.
fn reconcile(connection: &Connection) -> Result<(), DbError> {
    // A row left `sending` by a crash may still have reached the server, so it
    // fails as a network fault and stays eligible for receipt polling.
    connection
        .execute(
            "UPDATE messages SET status = 'failed', failure_kind = 'network' \
             WHERE direction = 2 AND status = 'sending' AND deleted_at IS NULL",
            [],
        )
        .map_err(DbError::Sqlite)?;
    Ok(())
}

fn migrate(connection: &mut Connection) -> Result<(), DbError> {
    let version: u32 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(DbError::Sqlite)?;
    match version {
        0 => {
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            transaction.execute_batch(SCHEMA).map_err(DbError::Sqlite)?;
            transaction
                .execute_batch(MEDIA_SCHEMA)
                .map_err(DbError::Sqlite)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        1 => {
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            transaction
                .execute_batch(MEDIA_SCHEMA)
                .map_err(DbError::Sqlite)?;
            ensure_failure_kind(&transaction)?;
            ensure_inbound_placeholder(&transaction)?;
            ensure_ciphertext_path(&transaction)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        2 => {
            // v3 adds the local ack marker, so inbound rows start with
            // `acked_at` NULL. Legacy rows still holding a BLOB `ciphertext`
            // are removed later by `upgrade_media_to_v7`.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            transaction
                .execute_batch("ALTER TABLE media_objects ADD COLUMN acked_at INTEGER")
                .map_err(DbError::Sqlite)?;
            ensure_failure_kind(&transaction)?;
            ensure_inbound_placeholder(&transaction)?;
            ensure_ciphertext_path(&transaction)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        3 => {
            // v4 records why a send failed: only `network` failures may hide a
            // server-side success and stay eligible for receipt polling.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_failure_kind(&transaction)?;
            ensure_inbound_placeholder(&transaction)?;
            ensure_ciphertext_path(&transaction)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        4 => {
            // v5 marks inbound placeholder rows whose frame failed terminally.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_inbound_placeholder(&transaction)?;
            ensure_ciphertext_path(&transaction)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        5 => {
            // v6 moves media ciphertext out of the BLOB column into protected
            // files; the column stays declared but is never written again.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_ciphertext_path(&transaction)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        6 => {
            // v7 drops the dead BLOB column. A database that skipped the
            // background purge may still hold BLOB rows: their content is void
            // per Q1=B, so the whole row goes, while metadata-only rows stay.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            upgrade_media_to_v7(&transaction)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        7 => {
            // v8 adds the profile tables (design §3); existing rows are
            // untouched, only the three new tables appear.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_profile_tables(&transaction)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        8 => {
            // v9 adds the expiry/tombstone columns and index; existing rows
            // keep NULLs with exp_checked = 0.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_message_expiry_columns(&transaction)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        9 => {
            // v10 adds local conversation preferences and delete tombstones.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_conversation_prefs(&transaction)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        10 => {
            // v11 splits local blocks out of `relations` and adds deferred
            // cleanup markers. Legacy `blocked` rows migrate into `local_blocks`
            // and keep pending content protected until an authoritative sync.
            let transaction = connection.transaction().map_err(DbError::Sqlite)?;
            ensure_local_blocks_and_migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(DbError::Sqlite)?;
            transaction.commit().map_err(DbError::Sqlite)?;
        }
        SCHEMA_VERSION => {}
        other => return Err(DbError::UnsupportedSchema(other)),
    }
    Ok(())
}

/// `ALTER TABLE` is not idempotent and a half-applied database may already
/// carry the column, so add it only when missing.
fn ensure_failure_kind(connection: &Connection) -> Result<(), DbError> {
    let present = {
        let mut statement = connection
            .prepare("PRAGMA table_info(messages)")
            .map_err(DbError::Sqlite)?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(DbError::Sqlite)?;
        let mut present = false;
        for name in names {
            if name.map_err(DbError::Sqlite)? == "failure_kind" {
                present = true;
                break;
            }
        }
        present
    };
    if !present {
        connection
            .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
            .map_err(DbError::Sqlite)?;
    }
    Ok(())
}

fn ensure_inbound_placeholder(connection: &Connection) -> Result<(), DbError> {
    if !has_column(connection, "inbound_placeholder")? {
        connection
            .execute_batch("ALTER TABLE messages ADD COLUMN inbound_placeholder TEXT")
            .map_err(DbError::Sqlite)?;
    }
    Ok(())
}

/// v6 keeps the ciphertext in a protected file; the relative path lives in a
/// new nullable column. `ALTER TABLE` is not idempotent, so add it only when a
/// half-migrated database is missing it.
fn ensure_ciphertext_path(connection: &Connection) -> Result<(), DbError> {
    if !has_media_column(connection, "ciphertext_path")? {
        connection
            .execute_batch("ALTER TABLE media_objects ADD COLUMN ciphertext_path TEXT")
            .map_err(DbError::Sqlite)?;
    }
    Ok(())
}

/// v8 adds `profile`, `peer_profiles` and `contact_notes` (design §3). New
/// installs get them from [`SCHEMA`]; every migration arm calls this so any
/// historical version converges on the same three tables. Idempotent.
fn ensure_profile_tables(connection: &Connection) -> Result<(), DbError> {
    connection
        .execute_batch(PROFILE_SCHEMA)
        .map_err(DbError::Sqlite)?;
    Ok(())
}

/// v10 adds the per-peer local preference table (pin/fold/marked unread,
/// hidden/delete tombstone, deleted inbound server-sequence watermark).
/// Idempotent so every historical migration arm converges on it.
fn ensure_conversation_prefs(connection: &Connection) -> Result<(), DbError> {
    connection
        .execute_batch(CONVERSATION_PREFS_SCHEMA)
        .map_err(DbError::Sqlite)?;
    Ok(())
}

/// v11 adds `local_blocks` and `block_cleanup_pending` and moves every legacy
/// `relations.relation='blocked'` row out of the base-relation cache. The
/// random marker is an opaque local token; migrated rows can never prove the
/// old pending state is safe to delete, so they wait for a complete sync.
fn ensure_local_blocks_and_migrate(connection: &Connection) -> Result<(), DbError> {
    connection
        .execute_batch(LOCAL_BLOCKS_SCHEMA)
        .map_err(DbError::Sqlite)?;
    connection
        .execute_batch(
            "INSERT OR REPLACE INTO local_blocks (peer, blocked_at, updated_at) \
             SELECT peer, COALESCE(blocked_at, updated_at), updated_at \
             FROM relations WHERE relation = 'blocked'; \
             INSERT OR IGNORE INTO block_cleanup_pending (peer, marker_id) \
             SELECT peer, lower(hex(randomblob(16))) \
             FROM relations WHERE relation = 'blocked'; \
             DELETE FROM relations WHERE relation = 'blocked';",
        )
        .map_err(DbError::Sqlite)?;
    Ok(())
}

/// v9 adds the expiry/tombstone columns and the expiry scan index. Idempotent
/// so a half-applied database and every historical migration arm converge on
/// the same post-condition; existing rows keep NULLs and `exp_checked = 0`.
fn ensure_message_expiry_columns(connection: &Connection) -> Result<(), DbError> {
    for (column, declaration) in [
        ("exp_secs", "exp_secs INTEGER"),
        ("read_at", "read_at INTEGER"),
        ("expire_at", "expire_at INTEGER"),
        ("deleted_at", "deleted_at INTEGER"),
        ("exp_checked", "exp_checked INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !has_column(connection, column)? {
            connection
                .execute_batch(&format!("ALTER TABLE messages ADD COLUMN {declaration}"))
                .map_err(DbError::Sqlite)?;
        }
    }
    connection
        .execute_batch("CREATE INDEX IF NOT EXISTS messages_expire_at ON messages(expire_at)")
        .map_err(DbError::Sqlite)?;
    Ok(())
}

/// v7 retires the legacy BLOB column. Rows that still carry one are void
/// (Q1=B): the whole row is deleted, metadata-only rows stay. The completion
/// marker is rewritten so a database that never ran the v6 background purge
/// reaches the same post-condition. Idempotent: once the column is gone only
/// the marker upsert runs.
fn upgrade_media_to_v7(connection: &Connection) -> Result<(), DbError> {
    if has_media_column(connection, "ciphertext")? {
        connection
            .execute("DELETE FROM media_objects WHERE ciphertext IS NOT NULL", [])
            .map_err(DbError::Sqlite)?;
        connection
            .execute_batch("ALTER TABLE media_objects DROP COLUMN ciphertext")
            .map_err(DbError::Sqlite)?;
    }
    connection
        .execute(
            "INSERT INTO sync_state (scope, last_applied_seq) VALUES (?1, 0) \
             ON CONFLICT(scope) DO UPDATE SET last_applied_seq = excluded.last_applied_seq",
            [MEDIA_FILES_SCOPE],
        )
        .map_err(DbError::Sqlite)?;
    Ok(())
}

fn has_media_column(connection: &Connection, column: &str) -> Result<bool, DbError> {
    let present: i64 = connection
        .query_row(
            "SELECT count(*) FROM pragma_table_info('media_objects') WHERE name = ?1",
            [column],
            |row| row.get(0),
        )
        .map_err(DbError::Sqlite)?;
    Ok(present > 0)
}

/// The quarantine table arrived inside the still-unreleased v5 migration, so a
/// database stamped v5 before this build must pick it up here too.
fn ensure_quarantine(connection: &mut Connection) -> Result<(), DbError> {
    let present: i64 = connection
        .query_row(
            "SELECT count(*) FROM sqlite_master \
             WHERE type = 'table' AND name = 'inbound_quarantine'",
            [],
            |row| row.get(0),
        )
        .map_err(DbError::Sqlite)?;
    if present == 0 {
        connection
            .execute_batch(QUARANTINE_SCHEMA)
            .map_err(DbError::Sqlite)?;
    }
    Ok(())
}

fn has_column(connection: &Connection, column: &str) -> Result<bool, DbError> {
    let mut statement = connection
        .prepare("PRAGMA table_info(messages)")
        .map_err(DbError::Sqlite)?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(DbError::Sqlite)?;
    for name in names {
        if name.map_err(DbError::Sqlite)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use keel_core::Mnemonic;
    use keel_core::envelope;
    use keel_core::keys::comm_key;

    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("keel-db-{}-{name}", std::process::id()));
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
    fn a_guarded_writer_with_a_stale_epoch_never_touches_the_connection() {
        let dir = TestDir::new("guarded-stale-epoch");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        let gate = std::sync::Arc::new(crate::storage::StorageGate::new(dir.path()));
        let stale = gate.epoch();
        let lease = gate.maintenance_lease().expect("lease");
        lease.bump_epoch();
        drop(lease);

        let result = db.with_connection_guarded(&gate, stale, |_, _| -> Result<(), DbError> {
            panic!("the connection must not be touched for a stale epoch")
        });
        assert!(matches!(
            result,
            Err(GuardedError::Gate(
                crate::storage::GateError::EpochChanged { .. }
            ))
        ));
    }

    #[test]
    fn an_epoch_mismatch_answers_vault_locked() {
        // The entry check and the commit-time move mean the same thing: a
        // lock or erase landed, so the command answers as a locked vault and
        // the UI holds the work until the same account unlocks.
        let moved = guarded_db_error(
            "test",
            GuardedError::Gate(crate::storage::GateError::EpochChanged {
                expected: 1,
                actual: 2,
            }),
        );
        assert_eq!(moved.code, ErrorCode::VaultLocked);
        let late = guarded_db_error(
            "test",
            GuardedError::Inner(DbError::EpochChanged {
                expected: 1,
                actual: 2,
            }),
        );
        assert_eq!(late.code, ErrorCode::VaultLocked);
        // A lock-order bug is not a vault state and stays INTERNAL.
        let nested = guarded_db_error(
            "test",
            GuardedError::Gate(crate::storage::GateError::NestedLock),
        );
        assert_eq!(nested.code, ErrorCode::Internal);
    }

    #[test]
    fn a_guarded_writer_reports_the_latch_and_nested_acquisition() {
        let dir = TestDir::new("guarded-gate-errors");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        let gate = std::sync::Arc::new(crate::storage::StorageGate::new(dir.path()));

        {
            let _lease = gate.maintenance_lease().expect("lease");
            let nested = db.with_connection_guarded(&gate, gate.epoch(), |_, _| Ok(()));
            assert!(matches!(
                nested,
                Err(GuardedError::Gate(crate::storage::GateError::NestedLock))
            ));
        }

        gate.set_erase_latched();
        let write = |_: &mut Connection, _: &ReadGuard<'_>| -> Result<(), DbError> {
            panic!("a latched gate must refuse before the connection is touched")
        };
        let latched = db.with_connection_guarded(&gate, gate.epoch(), write);
        assert!(matches!(
            latched,
            Err(GuardedError::Gate(crate::storage::GateError::EraseLatched))
        ));
    }

    #[test]
    fn a_guarded_writer_hands_the_guard_to_the_closure() {
        let dir = TestDir::new("guarded-closure");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        let gate = std::sync::Arc::new(crate::storage::StorageGate::new(dir.path()));
        let epoch = gate.epoch();

        let count = db
            .with_connection_guarded(&gate, epoch, |connection, guard| {
                assert_eq!(guard.epoch(), epoch);
                Ok(
                    connection.query_row("SELECT count(*) FROM media_objects", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .expect("guarded read");
        assert_eq!(count, 0);

        let inner = db
            .with_connection_guarded(&gate, epoch, |_, guard| {
                Err::<(), _>(DbError::EpochChanged {
                    expected: guard.epoch(),
                    actual: guard.epoch() + 1,
                })
            })
            .err();
        assert!(matches!(
            inner,
            Some(GuardedError::Inner(DbError::EpochChanged { .. }))
        ));
    }

    #[test]
    fn opens_with_wal_secure_delete_and_the_full_schema() {
        let dir = TestDir::new("open");
        let path = dir.path().join("messages.db");
        let db = MessageDb::open(&path).expect("open");
        assert!(db.is_open());
        db.with_connection(|connection| {
            let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
            assert_eq!(mode.to_ascii_lowercase(), "wal");

            let secure_delete: i64 =
                connection.query_row("PRAGMA secure_delete", [], |row| row.get(0))?;
            assert_eq!(secure_delete, 1);

            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);

            let tables: i64 = connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                 AND name IN ('messages', 'relations', 'sync_state', 'client_id_map')",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(tables, 4);
            Ok(())
        })
        .expect("schema checks");

        db.close();
        assert!(!db.is_open());
        assert!(matches!(
            db.with_connection(|_| Ok(())),
            Err(DbError::Closed)
        ));
        drop(db);

        // Reopening keeps the migrated schema instead of recreating it.
        let reopened = MessageDb::open(&path).expect("reopen");
        reopened
            .with_connection(|connection| {
                let version: u32 =
                    connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, SCHEMA_VERSION);
                Ok(())
            })
            .expect("version");
    }

    #[test]
    fn reopening_marks_stale_sending_rows_failed() {
        let dir = TestDir::new("reconcile");
        let path = dir.path().join("messages.db");
        let db = MessageDb::open(&path).expect("open");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, deleted_at) \
                 VALUES ('m-sending', 2, 'peer', 1, 'sending', 1, 1, 1, NULL), \
                        ('m-inbound', 1, 'peer', 1, 'sending', 1, 1, 2, NULL), \
                        ('m-tomb-sending', 2, 'peer', 1, 'sending', 1, 1, 3, 77)",
                [],
            )?;
            Ok(())
        })
        .expect("insert");
        drop(db);

        let db = MessageDb::open(&path).expect("reopen");
        let statuses: (String, String, String, Option<String>, Option<i64>) = db
            .with_connection(|connection| {
                Ok((
                    connection.query_row(
                        "SELECT status FROM messages WHERE id = 'm-sending'",
                        [],
                        |row| row.get(0),
                    )?,
                    connection.query_row(
                        "SELECT status FROM messages WHERE id = 'm-inbound'",
                        [],
                        |row| row.get(0),
                    )?,
                    connection.query_row(
                        "SELECT status FROM messages WHERE id = 'm-tomb-sending'",
                        [],
                        |row| row.get(0),
                    )?,
                    connection.query_row(
                        "SELECT failure_kind FROM messages WHERE id = 'm-tomb-sending'",
                        [],
                        |row| row.get(0),
                    )?,
                    connection.query_row(
                        "SELECT deleted_at FROM messages WHERE id = 'm-tomb-sending'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("read");
        assert_eq!(statuses.0, "failed");
        // Inbound rows are never left sending, so only outbound is reconciled.
        assert_eq!(statuses.1, "sending");
        // Tombstoned rows are frozen: reconcile leaves their status untouched.
        assert_eq!(statuses.2, "sending");
        assert_eq!(statuses.3, None);
        assert_eq!(statuses.4, Some(77));
    }

    #[test]
    fn refuses_a_newer_schema() {
        let dir = TestDir::new("schema");
        let path = dir.path().join("messages.db");
        let db = MessageDb::open(&path).expect("open");
        db.with_connection(|connection| {
            connection.pragma_update(None, "user_version", 99u32)?;
            Ok(())
        })
        .expect("bump");
        drop(db);

        assert!(matches!(
            MessageDb::open(&path),
            Err(DbError::UnsupportedSchema(99))
        ));
    }

    #[test]
    fn reopening_a_half_migrated_media_schema_succeeds() {
        let dir = TestDir::new("half-migrate");
        let path = dir.path().join("messages.db");
        {
            // Simulates a crash after creating the media tables but before the
            // version bump: reopening must not fail on the existing tables.
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA).expect("v1 schema");
            connection
                .execute_batch(MEDIA_SCHEMA)
                .expect("media schema");
            connection
                .pragma_update(None, "user_version", 1u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            let media: i64 = connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'media_objects'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(media, 1);
            Ok(())
        })
        .expect("checks");
    }

    #[test]
    fn upgrades_a_v2_library_and_keeps_inbound_rows() {
        let dir = TestDir::new("v2-upgrade");
        let path = dir.path().join("messages.db");
        {
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA).expect("v1 schema");
            connection
                .execute_batch(MEDIA_SCHEMA_V2)
                .expect("v2 media schema");
            connection
                .execute(
                    "INSERT INTO media_objects \
                     (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
                      plaintext_size, key_sealed, key_nonce, header, ciphertext_size, chunk_bytes, \
                      chunks, direction, created_at) \
                     VALUES ('legacy', 'media-old', 'm1', 'kl1peer', 'att-1', 'media', 'image', \
                      'image/jpeg', 3, x'00', x'00', x'00', 43, 1048576, 1, 1, 1)",
                    [],
                )
                .expect("legacy row");
            connection
                .pragma_update(None, "user_version", 2u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            let (present, acked_at): (i64, Option<i64>) = connection.query_row(
                "SELECT count(*), max(acked_at) FROM media_objects WHERE upload_id = 'legacy'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(present, 1, "a metadata-only row keeps its history");
            assert_eq!(acked_at, None);
            assert!(
                !has_media_column(connection, "ciphertext")?,
                "the dead BLOB column is dropped"
            );
            Ok(())
        })
        .expect("checks");
    }

    #[test]
    fn stores_and_reads_back_an_encrypted_envelope() {
        let dir = TestDir::new("envelope");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");

        let sender_mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("sender mnemonic");
        let recipient_mnemonic = Mnemonic::from_entropy(&[0x11u8; 16]).expect("recipient mnemonic");
        let sender = comm_key(&sender_mnemonic).expect("sender");
        let recipient = comm_key(&recipient_mnemonic).expect("recipient");
        let id = [0x42u8; envelope::MESSAGE_ID_BYTES];
        let envelope = envelope::seal(
            &sender,
            "kl1sender",
            "kl1recipient",
            recipient.public_key(),
            id,
            1_700_000_000_000,
            envelope::KIND_TEXT,
            b"hello",
        )
        .expect("seal");
        let bytes = envelope::encode(&envelope);

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, server_seq, envelope, unread) \
                 VALUES (?1, 1, 'kl1sender', 1, 'received', 1, 1, 1, 7, ?2, 0)",
                rusqlite::params![hex::encode(id), &bytes],
            )?;
            Ok(())
        })
        .expect("insert");

        let stored: Vec<u8> = db
            .with_connection(|connection| {
                connection
                    .query_row(
                        "SELECT envelope FROM messages WHERE id = ?1",
                        [hex::encode(id)],
                        |row| row.get(0),
                    )
                    .map_err(DbError::Sqlite)
            })
            .expect("select");
        let decoded = envelope::decode(&stored).expect("decode");
        let (_, plaintext) =
            envelope::open(&recipient, sender.public_key(), &decoded).expect("open");
        assert_eq!(plaintext.as_slice(), b"hello");
    }

    fn has_failure_kind(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM pragma_table_info('messages') WHERE name = 'failure_kind'",
                [],
                |row| row.get::<_, i64>(0),
            )? > 0)
        })
        .expect("column")
    }

    #[test]
    fn migrates_v3_to_v4_adding_failure_kind() {
        let dir = TestDir::new("v3-upgrade");
        let path = dir.path().join("messages.db");
        {
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA_V3).expect("v3 schema");
            connection
                .execute_batch(MEDIA_SCHEMA_V5)
                .expect("media schema");
            connection
                .pragma_update(None, "user_version", 3u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            Ok(())
        })
        .expect("version");
        assert!(has_failure_kind(&db));
        assert!(has_ciphertext_path(&db));
    }

    #[test]
    fn reopening_keeps_the_column() {
        let dir = TestDir::new("v4-reopen");
        let path = dir.path().join("messages.db");
        {
            let db = MessageDb::open(&path).expect("open");
            db.close();
        }

        let db = MessageDb::open(&path).expect("reopen");
        assert!(has_failure_kind(&db));
        assert!(has_inbound_placeholder(&db));
    }

    fn has_inbound_placeholder(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM pragma_table_info('messages') \
                 WHERE name = 'inbound_placeholder'",
                [],
                |row| row.get::<_, i64>(0),
            )? > 0)
        })
        .expect("column")
    }

    #[test]
    fn migrates_v4_to_v5_adding_inbound_placeholder() {
        let dir = TestDir::new("v4-upgrade");
        let path = dir.path().join("messages.db");
        {
            // The v4 shape: v3 plus `failure_kind`, without the placeholder.
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA_V3).expect("v3 schema");
            connection
                .execute_batch(MEDIA_SCHEMA_V5)
                .expect("media schema");
            connection
                .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                .expect("v4 column");
            connection
                .pragma_update(None, "user_version", 4u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            Ok(())
        })
        .expect("version");
        assert!(has_inbound_placeholder(&db));
        assert!(has_ciphertext_path(&db));
        drop(db);

        // Reopening migrates nothing twice and keeps the column.
        let reopened = MessageDb::open(&path).expect("second reopen");
        assert!(has_inbound_placeholder(&reopened));
        assert!(has_ciphertext_path(&reopened));
    }

    fn has_ciphertext_path(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM pragma_table_info('media_objects') \
                 WHERE name = 'ciphertext_path'",
                [],
                |row| row.get::<_, i64>(0),
            )? > 0)
        })
        .expect("column")
    }

    #[test]
    fn migrates_v5_directly_to_v7() {
        let dir = TestDir::new("v5-upgrade");
        let path = dir.path().join("messages.db");
        {
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA).expect("messages schema");
            connection
                .execute_batch(MEDIA_SCHEMA_V5)
                .expect("v5 media schema");
            connection
                .execute(
                    "INSERT INTO media_objects \
                     (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
                      plaintext_size, key_sealed, key_nonce, header, ciphertext, ciphertext_size, \
                      chunk_bytes, chunks, direction, created_at) \
                     VALUES ('legacy', 'media-old', 'm1', 'kl1peer', 'att-1', 'media', 'image', \
                      'image/jpeg', 3, x'00', x'00', x'00', x'010203', 43, 1048576, 1, 1, 1)",
                    [],
                )
                .expect("legacy row");
            connection
                .pragma_update(None, "user_version", 5u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            assert!(has_media_column(connection, "ciphertext_path")?);
            assert!(!has_media_column(connection, "ciphertext")?);
            let rows: i64 = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE upload_id = 'legacy'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(rows, 0, "a content row is void and deleted whole");
            Ok(())
        })
        .expect("checks");
    }

    #[test]
    fn migrates_v6_to_v7_dropping_the_ciphertext_column() {
        let dir = TestDir::new("v6-upgrade");
        let path = dir.path().join("messages.db");
        {
            let connection = Connection::open(&path).expect("open");
            connection.execute_batch(SCHEMA).expect("messages schema");
            connection
                .execute_batch(MEDIA_SCHEMA_V6)
                .expect("v6 media schema");
            for (upload_id, ciphertext) in [
                ("legacy-blob", Some(vec![1u8, 2, 3])),
                ("legacy-meta", None),
                ("file-backed", None),
            ] {
                connection
                    .execute(
                        "INSERT INTO media_objects \
                         (upload_id, media_id, message_id, peer, attachment_id, variant, kind, \
                          mime, plaintext_size, key_sealed, key_nonce, header, ciphertext, \
                          ciphertext_path, ciphertext_size, chunk_bytes, chunks, direction, \
                          created_at) \
                         VALUES (?1, ?1, 'm1', 'kl1peer', 'att-1', 'media', 'image', \
                          'image/jpeg', 3, x'00', x'00', x'00', ?2, 'recv/x.ct', 43, \
                          1048576, 1, 1, 1)",
                        rusqlite::params![upload_id, ciphertext],
                    )
                    .expect("seed row");
            }
            connection
                .pragma_update(None, "user_version", 6u32)
                .expect("version");
        }

        let db = MessageDb::open(&path).expect("reopen");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            assert!(!has_media_column(connection, "ciphertext")?);
            let blob_rows: i64 = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE upload_id = 'legacy-blob'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(blob_rows, 0, "a row that still carried a BLOB is void");
            let meta_rows: i64 = connection.query_row(
                "SELECT count(*) FROM media_objects \
                 WHERE upload_id IN ('legacy-meta', 'file-backed')",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(meta_rows, 2, "metadata-only rows keep their history");
            let marker: i64 = connection.query_row(
                "SELECT count(*) FROM sync_state WHERE scope = ?1",
                [MEDIA_FILES_SCOPE],
                |row| row.get(0),
            )?;
            assert_eq!(marker, 1);
            Ok(())
        })
        .expect("checks");
        drop(db);

        // A second open is a no-op: nothing to drop, version already current.
        let reopened = MessageDb::open(&path).expect("reopen again");
        reopened
            .with_connection(|connection| {
                let version: u32 =
                    connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, SCHEMA_VERSION);
                assert!(!has_media_column(connection, "ciphertext")?);
                Ok(())
            })
            .expect("checks");
    }

    #[test]
    fn a_fresh_schema_has_no_ciphertext_column() {
        let dir = TestDir::new("fresh-v7");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        db.with_connection(|connection| {
            assert!(!has_media_column(connection, "ciphertext")?);
            assert!(has_media_column(connection, "ciphertext_path")?);
            Ok(())
        })
        .expect("checks");
    }

    #[test]
    fn bundled_sqlite_supports_drop_column() {
        let dir = TestDir::new("sqlite-version");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        db.with_connection(|connection| {
            let version: String =
                connection.query_row("SELECT sqlite_version()", [], |row| row.get(0))?;
            let mut parts = version.split('.');
            let major: u32 = parts.next().unwrap_or("0").parse().unwrap_or(0);
            let minor: u32 = parts.next().unwrap_or("0").parse().unwrap_or(0);
            assert!(
                (major, minor) >= (3, 35),
                "DROP COLUMN needs SQLite >= 3.35, bundled is {version}"
            );
            Ok(())
        })
        .expect("checks");
    }

    #[test]
    fn opening_a_v5_database_without_the_quarantine_table_recreates_it() {
        let dir = TestDir::new("quarantine-recreate");
        let path = dir.path().join("messages.db");
        let db = MessageDb::open(&path).expect("open");
        db.close();
        drop(db);

        // Simulate a v5 file that predates the quarantine table (or had it
        // dropped out of band): the version already says 5, so migrate is a
        // no-op and only `ensure_quarantine` can repair it.
        {
            let connection = rusqlite::Connection::open(&path).expect("raw open");
            connection
                .execute_batch("DROP TABLE inbound_quarantine")
                .expect("drop table");
        }

        let reopened = MessageDb::open(&path).expect("reopen");
        reopened
            .with_connection(|connection| {
                let version: u32 =
                    connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, SCHEMA_VERSION);
                let tables: i64 = connection.query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                     AND name = 'inbound_quarantine'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(tables, 1);
                Ok(())
            })
            .expect("repaired schema");
    }

    #[test]
    fn db_failures_classify_transient_vs_fatal() {
        assert!(DbError::Closed.is_transient());
        assert!(DbError::Io(std::io::Error::other("io")).is_transient());
        assert!(!DbError::UnsupportedSchema(9).is_transient());
        let busy = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error {
                code: rusqlite::ErrorCode::DatabaseBusy,
                extended_code: 5,
            },
            None,
        );
        assert!(DbError::Sqlite(busy).is_transient());
        let corrupt = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error {
                code: rusqlite::ErrorCode::DatabaseCorrupt,
                extended_code: 11,
            },
            None,
        );
        assert!(!DbError::Sqlite(corrupt).is_transient());
    }

    fn has_profile_tables(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                 AND name IN ('profile', 'peer_profiles', 'contact_notes')",
                [],
                |row| row.get::<_, i64>(0),
            )? == 3)
        })
        .expect("tables")
    }

    fn has_conversation_prefs_table(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                 AND name = 'conversation_prefs'",
                [],
                |row| row.get::<_, i64>(0),
            )? == 1)
        })
        .expect("table")
    }

    fn has_local_blocks_tables(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                 AND name IN ('local_blocks', 'block_cleanup_pending')",
                [],
                |row| row.get::<_, i64>(0),
            )? == 2)
        })
        .expect("tables")
    }

    #[test]
    fn a_fresh_install_is_v11_with_prefs_expiry_and_local_blocks() {
        let dir = TestDir::new("fresh-v11");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, SCHEMA_VERSION);
            assert_eq!(SCHEMA_VERSION, 11);
            Ok(())
        })
        .expect("version");
        assert!(has_profile_tables(&db));
        assert!(has_conversation_prefs_table(&db));
        assert!(has_expiry_columns(&db));
        assert!(has_local_blocks_tables(&db));
    }

    /// Seeds a database at the exact schema shape of `version`, without the
    /// profile tables (they only appear at v8), so the upgrade path — not the
    /// fresh-install `SCHEMA` — is what creates them.
    fn seed_version(path: &Path, version: u32) {
        let connection = Connection::open(path).expect("open");
        // `SCHEMA_V3` is the messages/relations/sync/client_id_map base without
        // failure_kind or inbound_placeholder; the later columns are added by
        // ALTER for the versions that already had them. Media shapes differ by
        // version. None of these carry the v8 profile tables.
        match version {
            1 => connection.execute_batch(SCHEMA_V3).expect("v1 base"),
            2 => {
                connection.execute_batch(SCHEMA_V3).expect("v2 base");
                connection.execute_batch(MEDIA_SCHEMA_V2).expect("v2 media");
            }
            3 => {
                connection.execute_batch(SCHEMA_V3).expect("v3 base");
                connection.execute_batch(MEDIA_SCHEMA_V5).expect("v3 media");
            }
            4 => {
                connection.execute_batch(SCHEMA_V3).expect("v4 base");
                connection.execute_batch(MEDIA_SCHEMA_V5).expect("v4 media");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                    .expect("v4 column");
            }
            5..=7 => {
                connection.execute_batch(SCHEMA_V3).expect("base");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                    .expect("failure_kind column");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN inbound_placeholder TEXT")
                    .expect("placeholder column");
                match version {
                    5 => connection.execute_batch(MEDIA_SCHEMA_V5).expect("v5 media"),
                    6 => connection.execute_batch(MEDIA_SCHEMA_V6).expect("v6 media"),
                    _ => connection.execute_batch(MEDIA_SCHEMA).expect("v7 media"),
                }
            }
            8 => {
                connection.execute_batch(SCHEMA_V3).expect("base");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                    .expect("failure_kind column");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN inbound_placeholder TEXT")
                    .expect("placeholder column");
                connection.execute_batch(MEDIA_SCHEMA).expect("v8 media");
                connection
                    .execute_batch(PROFILE_SCHEMA)
                    .expect("v8 profiles");
            }
            9 => {
                connection.execute_batch(SCHEMA_V3).expect("base");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                    .expect("failure_kind column");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN inbound_placeholder TEXT")
                    .expect("placeholder column");
                connection.execute_batch(MEDIA_SCHEMA).expect("v9 media");
                connection
                    .execute_batch(PROFILE_SCHEMA)
                    .expect("v9 profiles");
                ensure_message_expiry_columns(&connection).expect("v9 expiry columns");
            }
            10 => {
                connection.execute_batch(SCHEMA_V3).expect("base");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN failure_kind TEXT")
                    .expect("failure_kind column");
                connection
                    .execute_batch("ALTER TABLE messages ADD COLUMN inbound_placeholder TEXT")
                    .expect("placeholder column");
                connection.execute_batch(MEDIA_SCHEMA).expect("v10 media");
                connection
                    .execute_batch(PROFILE_SCHEMA)
                    .expect("v10 profiles");
                ensure_message_expiry_columns(&connection).expect("v10 expiry columns");
                ensure_conversation_prefs(&connection).expect("v10 conversation prefs");
            }
            other => panic!("unexpected seed version {other}"),
        }
        connection
            .pragma_update(None, "user_version", version)
            .expect("version");
    }

    fn has_expiry_columns(db: &MessageDb) -> bool {
        db.with_connection(|connection| {
            let columns: i64 = connection.query_row(
                "SELECT count(*) FROM pragma_table_info('messages') WHERE name IN \
                 ('exp_secs', 'read_at', 'expire_at', 'deleted_at', 'exp_checked')",
                [],
                |row| row.get(0),
            )?;
            let index: i64 = connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'index' \
                 AND name = 'messages_expire_at'",
                [],
                |row| row.get(0),
            )?;
            Ok(columns == 5 && index == 1)
        })
        .expect("expiry schema")
    }

    #[test]
    fn v8_to_v9_keeps_old_rows_untouched_with_exp_checked_zero() {
        let dir = TestDir::new("v8-v9");
        let path = dir.path().join("messages.db");
        seed_version(&path, 8);
        {
            let connection = Connection::open(&path).expect("seed open");
            connection
                .execute(
                    "INSERT INTO messages (id, direction, peer, kind, status, sent_at, \
                     created_at, local_seq, envelope, unread) \
                     VALUES ('old', 1, 'kl1peer', 1, 'delivered', 10, 10, 1, X'01', 1)",
                    [],
                )
                .expect("seed row");
        }
        let db = MessageDb::open(&path).expect("migrate");
        assert!(has_expiry_columns(&db));
        assert!(has_conversation_prefs_table(&db));
        db.with_connection(|connection| {
            let (exp_secs, read_at, expire_at, deleted_at, checked): (
                Option<i64>,
                Option<i64>,
                Option<i64>,
                Option<i64>,
                i64,
            ) = connection.query_row(
                "SELECT exp_secs, read_at, expire_at, deleted_at, exp_checked \
                 FROM messages WHERE id = 'old'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
            assert_eq!(
                (exp_secs, read_at, expire_at, deleted_at),
                (None, None, None, None)
            );
            assert_eq!(checked, 0);
            Ok(())
        })
        .expect("old row");
        drop(db);
        // Reopening is idempotent.
        let reopened = MessageDb::open(&path).expect("reopen");
        assert!(has_expiry_columns(&reopened));
    }

    #[test]
    fn every_historical_version_upgrades_to_v11_with_profile_expiry_and_prefs() {
        for version in 1u32..=10 {
            let dir = TestDir::new(&format!("profile-v{version}"));
            let path = dir.path().join("messages.db");
            seed_version(&path, version);

            let db = MessageDb::open(&path).expect("reopen");
            db.with_connection(|connection| {
                let stamped: u32 =
                    connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(stamped, SCHEMA_VERSION, "v{version} stamps v11");
                Ok(())
            })
            .expect("version");
            assert!(
                has_profile_tables(&db),
                "v{version} upgrade creates profile, peer_profiles and contact_notes"
            );
            assert!(
                has_expiry_columns(&db),
                "v{version} upgrade creates the expiry columns and index"
            );
            assert!(
                has_conversation_prefs_table(&db),
                "v{version} upgrade creates conversation_prefs"
            );
            assert!(
                has_local_blocks_tables(&db),
                "v{version} upgrade creates local_blocks and block_cleanup_pending"
            );
        }
    }

    fn local_blocks_columns(db: &MessageDb, table: &str) -> Vec<String> {
        db.with_connection(|connection| {
            let mut statement =
                connection.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("columns")
    }

    #[test]
    fn v10_to_v11_migrates_legacy_blocks_and_creates_markers_without_since() {
        let dir = TestDir::new("v10-v11");
        let path = dir.path().join("messages.db");
        seed_version(&path, 10);
        {
            let connection = Connection::open(&path).expect("seed open");
            connection
                .execute_batch(
                    "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                     VALUES ('kl1blocked1', 'blocked', 111, 999, 222), \
                            ('kl1blocked2', 'blocked', NULL, NULL, 444), \
                            ('kl1accepted', 'accepted', NULL, NULL, 1), \
                            ('kl1requested', 'requested', NULL, NULL, 2), \
                            ('kl1rejected', 'rejected', NULL, NULL, 3);",
                )
                .expect("seed relations");
        }

        let db = MessageDb::open(&path).expect("migrate");
        assert!(has_local_blocks_tables(&db));
        db.with_connection(|connection| {
            let version: u32 =
                connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, 11);
            Ok(())
        })
        .expect("version");

        let local_blocks: Vec<(String, i64, i64)> = db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT peer, blocked_at, updated_at FROM local_blocks ORDER BY peer",
                )?;
                let rows =
                    statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .expect("local blocks");
        assert_eq!(
            local_blocks,
            vec![
                ("kl1blocked1".to_string(), 111, 222),
                ("kl1blocked2".to_string(), 444, 444),
            ],
            "blocked_at falls back to updated_at, legacy cooldown is dropped"
        );

        let relations: Vec<(String, String)> = db
            .with_connection(|connection| {
                let mut statement =
                    connection.prepare("SELECT peer, relation FROM relations ORDER BY peer")?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .expect("relations");
        assert_eq!(
            relations,
            vec![
                ("kl1accepted".to_string(), "accepted".to_string()),
                ("kl1rejected".to_string(), "rejected".to_string()),
                ("kl1requested".to_string(), "requested".to_string()),
            ],
            "legacy blocked rows leave the base relation cache; others stay"
        );

        let markers: Vec<(String, String)> = db
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT peer, marker_id FROM block_cleanup_pending ORDER BY peer")?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .expect("markers");
        assert_eq!(markers.len(), 2);
        assert_eq!(markers[0].0, "kl1blocked1");
        assert_eq!(markers[1].0, "kl1blocked2");
        assert!(!markers[0].1.is_empty());
        assert_ne!(markers[0].1, markers[1].1);

        assert_eq!(
            local_blocks_columns(&db, "local_blocks"),
            vec!["peer", "blocked_at", "updated_at"],
            "local_blocks has no clock/since column"
        );
        assert_eq!(
            local_blocks_columns(&db, "block_cleanup_pending"),
            vec!["peer", "marker_id"]
        );

        drop(db);
        let reopened = MessageDb::open(&path).expect("reopen");
        let markers_after: Vec<(String, String)> = reopened
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT peer, marker_id FROM block_cleanup_pending ORDER BY peer")?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .expect("markers");
        assert_eq!(markers_after, markers, "reopen keeps marker ids stable");
    }

    #[test]
    fn failed_v11_migration_rolls_back_atomically() {
        let dir = TestDir::new("v10-v11-rollback");
        let path = dir.path().join("messages.db");
        seed_version(&path, 10);
        {
            let connection = Connection::open(&path).expect("seed");
            connection
                .execute(
                    "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                     VALUES ('kl1rollback', 'blocked', 10, NULL, 20)",
                    [],
                )
                .expect("seed relation");
            let transaction = connection.unchecked_transaction().expect("tx");
            ensure_local_blocks_and_migrate(&transaction).expect("helper");
            transaction.rollback().expect("rollback");
        }
        let connection = Connection::open(&path).expect("open");
        let version: u32 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("version");
        assert_eq!(version, 10);
        let tables: i64 = connection
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' \
                 AND name IN ('local_blocks', 'block_cleanup_pending')",
                [],
                |row| row.get(0),
            )
            .expect("tables");
        assert_eq!(tables, 0, "rolled back migration leaves no v11 tables");
        let relation: String = connection
            .query_row(
                "SELECT relation FROM relations WHERE peer = 'kl1rollback'",
                [],
                |row| row.get(0),
            )
            .expect("legacy relation");
        assert_eq!(relation, "blocked");
    }

    #[test]
    fn pause_gate_rejects_entries_and_maps_paused_fail_closed() {
        assert!(DbError::Paused.is_transient());
        assert_eq!(DbError::Paused.to_string(), "database is paused");
        assert_eq!(
            CommandError::from(DbError::Paused).code,
            ErrorCode::Internal
        );
        assert_eq!(
            guarded_db_error("test", GuardedError::Inner(DbError::Paused)).code,
            ErrorCode::Internal
        );

        let dir = TestDir::new("pause-reject");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        let gate = StorageGate::new(dir.path());
        db.set_paused(&gate, true);
        assert!(db.is_paused());

        let mut touched = false;
        let read = db.with_connection(|_| {
            touched = true;
            Ok(())
        });
        assert!(matches!(read, Err(DbError::Paused)));
        assert!(!touched, "paused with_connection must not touch SQLite");

        let read_only = db.with_connection_read(|_| {
            touched = true;
            Ok(())
        });
        assert!(matches!(read_only, Err(DbError::Paused)));
        assert!(!touched, "paused read entry must not touch SQLite");

        let guarded = db.with_connection_guarded(&gate, gate.epoch(), |_, _| {
            touched = true;
            Ok(())
        });
        assert!(matches!(guarded, Err(GuardedError::Inner(DbError::Paused))));
        assert!(!touched, "paused guarded entry must not touch SQLite");

        db.set_paused(&gate, false);
        assert!(!db.is_paused());
        db.with_connection(|_| Ok(())).expect("resumed read");
    }

    #[test]
    fn pause_waits_for_active_connection_then_checkpoints_wal() {
        let dir = TestDir::new("pause-checkpoint");
        let path = dir.path().join("messages.db");
        let wal = dir.path().join("messages.db-wal");
        let db = Arc::new(MessageDb::open(&path).expect("open"));
        let gate = Arc::new(StorageGate::new(dir.path()));
        db.with_connection(|connection| {
            connection.pragma_update(None, "wal_autocheckpoint", 0)?;
            Ok(())
        })
        .expect("disable autocheckpoint");

        let wal_len = || std::fs::metadata(&wal).map(|meta| meta.len()).unwrap_or(0);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let holder_db = Arc::clone(&db);
        let holder = thread::spawn(move || {
            holder_db
                .with_connection(|connection| {
                    connection.execute(
                        "INSERT INTO messages \
                         (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                         VALUES ('paused-row', 2, 'peer', 1, 'sent', 1, 1, 1)",
                        [],
                    )?;
                    entered_tx.send(()).expect("entered");
                    release_rx.recv().expect("release");
                    Ok(())
                })
                .expect("holder write");
        });
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("holder entered");
        assert!(wal_len() > 0, "the write must leave WAL frames");

        let (paused_tx, paused_rx) = mpsc::channel();
        let pauser_db = Arc::clone(&db);
        let pauser_gate = Arc::clone(&gate);
        let pauser = thread::spawn(move || {
            pauser_db.set_paused(&pauser_gate, true);
            paused_tx.send(()).expect("paused");
        });
        let paused_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !db.is_paused() {
            assert!(
                std::time::Instant::now() < paused_deadline,
                "pause did not set the gate"
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert!(
            paused_rx.try_recv().is_err(),
            "pause must block until the active connection leaves"
        );
        assert!(matches!(
            db.with_connection(|_| Ok(())),
            Err(DbError::Paused)
        ));
        assert!(
            wal_len() > 0,
            "checkpoint must be deferred while active work is still running"
        );

        release_tx.send(()).expect("release holder");
        holder.join().expect("join holder");
        paused_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("pause finished after release");
        pauser.join().expect("join pauser");
        assert_eq!(
            wal_len(),
            0,
            "paused checkpoint must truncate the WAL after active work drains"
        );
        assert!(matches!(
            db.with_connection(|_| Ok(())),
            Err(DbError::Paused)
        ));

        db.set_paused(&gate, false);
        let count: i64 = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT COUNT(*) FROM messages WHERE id = 'paused-row'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read after resume");
        assert_eq!(count, 1);
    }

    #[test]
    fn lock_hook_close_and_locked_clear_bypass_pause_gate() {
        let dir = TestDir::new("pause-lock-hook");
        let db = MessageDb::open(dir.path().join("messages.db")).expect("open");
        let gate = Arc::new(StorageGate::new(dir.path()));
        db.set_paused(&gate, true);

        let lease = gate.maintenance_lease().expect("maintenance lease");
        assert_eq!(
            db.clear_quarantine_locked(&lease).expect("locked clear"),
            0,
            "the lock hook's locked clear must not touch the pause gate"
        );
        drop(lease);

        db.close();
        assert!(!db.is_open(), "close must not wait for the pause gate");
        db.set_paused(&gate, false);
        assert!(matches!(
            db.with_connection(|_| Ok(())),
            Err(DbError::Closed)
        ));
    }
}
