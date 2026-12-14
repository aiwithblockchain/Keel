//! Terms acceptance store (`terms_status` / `terms_accept`).
//!
//! A standalone `terms.json` beside the other data-dir files, not the vault
//! database: acceptance happens before a vault exists and is installation
//! scoped. Same write discipline as settings — one process-wide mutex, atomic
//! replace (same-directory temp file, fsync, rename, `0600`). A missing or
//! corrupt file means "not accepted" (fail closed); the upgrade path (a vault
//! on disk with no record) backfills the current version silently. The module
//! never touches the network.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::terms::{TERMS_VERSION, TermsAcceptRequest, TermsStatus};
use serde::{Deserialize, Serialize};

fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// Any longer digest cannot be a SHA-256 rendering; the IPC caller must not be
/// able to grow the record without bound.
const MAX_DIGEST_CHARS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    accepted_version: u32,
    accepted_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
}

/// Serialized acceptance record. Cloneable through `Arc`; all writers go
/// through the internal mutex and the atomic replace.
pub struct TermsStore {
    path: PathBuf,
    state: Mutex<Option<Record>>,
}

impl TermsStore {
    /// Opens the store at `path`. A missing or corrupt file is "not accepted";
    /// the file is only written by grandfather backfill or an explicit accept.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, CommandError> {
        let path = path.into();
        if let Some(dir) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            cleanup_stale_temps(dir);
        }
        let state = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Record>(&bytes).ok(),
            Err(_) => None,
        };
        Ok(Self {
            path,
            state: Mutex::new(state),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn lock(&self) -> MutexGuard<'_, Option<Record>> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Reads the recorded status. With a vault on disk but no record (the
    /// upgrade path) the current version is backfilled silently; a failed
    /// backfill leaves the record absent rather than failing the read, so the
    /// UI falls back to the explicit acceptance gate.
    pub fn status(&self, vault_present: bool, now_ms: u64) -> TermsStatus {
        let mut guard = self.lock();
        if guard.is_none() && vault_present {
            let record = Record {
                accepted_version: TERMS_VERSION,
                accepted_at: now_ms,
                digest: None,
            };
            if persist_record(&self.path, &record).is_ok() {
                *guard = Some(record);
            }
        }
        status_of(guard.as_ref())
    }

    /// Records acceptance of the current version. A version other than
    /// [`TERMS_VERSION`] or a digest over [`MAX_DIGEST_CHARS`] is
    /// `INVALID_INPUT`; a failed write is `INTERNAL` and leaves both the file
    /// and the in-memory state untouched.
    pub fn accept(
        &self,
        request: TermsAcceptRequest,
        now_ms: u64,
    ) -> Result<TermsStatus, CommandError> {
        if request.version != TERMS_VERSION {
            return Err(invalid_input());
        }
        if request
            .digest
            .as_deref()
            .is_some_and(|digest| digest.chars().count() > MAX_DIGEST_CHARS)
        {
            return Err(invalid_input());
        }
        let record = Record {
            accepted_version: request.version,
            accepted_at: now_ms,
            digest: request.digest,
        };
        let mut guard = self.lock();
        persist_record(&self.path, &record)?;
        *guard = Some(record.clone());
        Ok(status_of(Some(&record)))
    }
}

fn status_of(record: Option<&Record>) -> TermsStatus {
    TermsStatus {
        current_version: TERMS_VERSION,
        accepted_version: record.map(|record| record.accepted_version),
        accepted_at: record.map(|record| record.accepted_at),
        digest: record.and_then(|record| record.digest.clone()),
    }
}

/// Best-effort removal of temp files a previous process left behind. Without
/// this, a reused pid plus an old `.terms-<pid>-<n>.tmp` makes `create_new`
/// fail forever.
fn cleanup_stale_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with(".terms-") && name.ends_with(".tmp") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn persist_record(path: &Path, record: &Record) -> Result<(), CommandError> {
    let bytes = serde_json::to_vec_pretty(record).map_err(|_| internal_error())?;
    let dir = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir).map_err(|_| internal_error())?;

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let temp = dir.join(format!(
        ".terms-{}-{}.tmp",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let written = write_private_temp(&temp, &bytes)
        .and_then(|_| fs::rename(&temp, path))
        .map_err(|_| internal_error());
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    if written.is_ok() {
        sync_dir(dir);
    }
    written
}

fn write_private_temp(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    set_private_file(path);
    file.write_all(bytes)?;
    file.sync_all()
}

#[cfg(unix)]
fn set_private_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_private_file(_path: &Path) {}

#[cfg(unix)]
fn sync_dir(dir: &Path) {
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("keel-terms-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        fn file(&self) -> PathBuf {
            self.0.join("terms.json")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn accept(
        store: &TermsStore,
        version: u32,
        digest: Option<&str>,
    ) -> Result<TermsStatus, CommandError> {
        store.accept(
            TermsAcceptRequest {
                version,
                digest: digest.map(str::to_owned),
            },
            1_765_000_000_000,
        )
    }

    #[test]
    fn a_fresh_install_is_not_accepted() {
        let dir = TestDir::new("fresh");
        let store = TermsStore::open(dir.file()).expect("open");
        let status = store.status(false, 1_765_000_000_000);
        assert_eq!(status.current_version, TERMS_VERSION);
        assert_eq!(status.accepted_version, None);
        assert_eq!(status.accepted_at, None);
        assert_eq!(status.digest, None);
        assert!(!dir.file().exists(), "reading does not create the file");
    }

    #[test]
    fn acceptance_persists_across_reopen() {
        let dir = TestDir::new("persist");
        let store = TermsStore::open(dir.file()).expect("open");
        let accepted = accept(&store, TERMS_VERSION, Some("sha256:abc")).expect("accept");
        assert_eq!(accepted.accepted_version, Some(TERMS_VERSION));
        assert_eq!(accepted.accepted_at, Some(1_765_000_000_000));
        assert_eq!(accepted.digest.as_deref(), Some("sha256:abc"));

        let reopened = TermsStore::open(dir.file()).expect("reopen");
        let status = reopened.status(false, 9_999);
        assert_eq!(status.accepted_version, Some(TERMS_VERSION));
        assert_eq!(status.accepted_at, Some(1_765_000_000_000));
        assert_eq!(status.digest.as_deref(), Some("sha256:abc"));
    }

    #[test]
    fn an_outdated_version_is_rejected_without_touching_the_file() {
        let dir = TestDir::new("version");
        let store = TermsStore::open(dir.file()).expect("open");
        let error = accept(&store, TERMS_VERSION + 1, None).expect_err("reject version");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(!dir.file().exists());
        assert_eq!(store.status(false, 1).accepted_version, None);
    }

    #[test]
    fn an_oversized_digest_is_rejected_without_touching_the_file() {
        let dir = TestDir::new("digest");
        let store = TermsStore::open(dir.file()).expect("open");
        let too_long = "x".repeat(MAX_DIGEST_CHARS + 1);
        let error = accept(&store, TERMS_VERSION, Some(&too_long)).expect_err("reject digest");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(!dir.file().exists());
        assert_eq!(store.status(false, 1).accepted_version, None);

        let exact = "x".repeat(MAX_DIGEST_CHARS);
        let accepted = accept(&store, TERMS_VERSION, Some(&exact)).expect("accept digest");
        assert_eq!(
            accepted.digest.as_deref().map(str::len),
            Some(MAX_DIGEST_CHARS)
        );
    }

    #[test]
    fn a_corrupt_file_reads_as_not_accepted() {
        let dir = TestDir::new("corrupt");
        fs::write(dir.file(), b"not json").expect("corrupt file");
        let store = TermsStore::open(dir.file()).expect("open");
        let status = store.status(false, 1_765_000_000_000);
        assert_eq!(status.accepted_version, None, "fail closed");
        // Explicit acceptance overwrites the corrupt file.
        accept(&store, TERMS_VERSION, None).expect("accept");
        let reopened = TermsStore::open(dir.file()).expect("reopen");
        assert_eq!(
            reopened.status(false, 0).accepted_version,
            Some(TERMS_VERSION)
        );
    }

    #[test]
    fn a_vault_without_a_record_is_grandfathered_once() {
        let dir = TestDir::new("grandfather");
        let store = TermsStore::open(dir.file()).expect("open");
        let status = store.status(true, 1_765_000_000_123);
        assert_eq!(status.accepted_version, Some(TERMS_VERSION));
        assert_eq!(status.accepted_at, Some(1_765_000_000_123));
        assert_eq!(status.digest, None);

        // The backfill is persisted and a later read keeps its timestamp.
        let reopened = TermsStore::open(dir.file()).expect("reopen");
        let later = reopened.status(true, 1_800_000_000_000);
        assert_eq!(later.accepted_at, Some(1_765_000_000_123));

        // Without a vault the same fresh store never backfills.
        let dir = TestDir::new("no-vault");
        let store = TermsStore::open(dir.file()).expect("open");
        assert_eq!(store.status(false, 5).accepted_version, None);
        assert!(!dir.file().exists());
    }

    #[test]
    fn concurrent_accepts_land_as_one_record() {
        let dir = TestDir::new("concurrent");
        let store = Arc::new(TermsStore::open(dir.file()).expect("open"));
        std::thread::scope(|scope| {
            for worker in 0..4u64 {
                let store = Arc::clone(&store);
                scope.spawn(move || {
                    for _ in 0..25 {
                        store
                            .accept(
                                TermsAcceptRequest {
                                    version: TERMS_VERSION,
                                    digest: Some(format!("sha256:{worker}")),
                                },
                                1_765_000_000_000 + worker,
                            )
                            .expect("accept");
                    }
                });
            }
        });
        // Every write is whole: the persisted record matches the in-memory one.
        let in_memory = store.status(false, 0);
        let reopened = TermsStore::open(dir.file()).expect("reopen");
        let persisted = reopened.status(false, 0);
        assert_eq!(persisted.accepted_version, Some(TERMS_VERSION));
        assert_eq!(persisted.accepted_at, in_memory.accepted_at);
        assert_eq!(persisted.digest, in_memory.digest);
    }

    #[test]
    fn acceptance_never_touches_the_network() {
        // The store has no transport to call: acceptance is a pure file write.
        let dir = TestDir::new("offline");
        let store = TermsStore::open(dir.file()).expect("open");
        accept(&store, TERMS_VERSION, None).expect("accept offline");
        assert_eq!(store.status(false, 0).accepted_version, Some(TERMS_VERSION));
    }

    #[cfg(unix)]
    #[test]
    fn terms_file_is_private_and_leaves_no_temp_files() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = TestDir::new("mode");
        let store = TermsStore::open(dir.file()).expect("open");
        accept(&store, TERMS_VERSION, None).expect("accept");
        let mode = fs::metadata(dir.file())
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let leftovers: Vec<_> = fs::read_dir(&dir.0)
            .expect("dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files: {leftovers:?}");
    }
}
