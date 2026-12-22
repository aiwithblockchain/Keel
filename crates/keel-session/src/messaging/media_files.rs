//! Protected on-disk storage for media ciphertext (problem 8, stage 2).
//!
//! The message database is a single `Mutex<Connection>`; storing whole media
//! objects as BLOBs under that lock stalled every other command while a
//! picture uploaded. Ciphertext now lives in files beside the database and the
//! row keeps a relative path. A file holds exactly the per-object AEAD
//! ciphertext (its key stays LSK-sealed in the row), so every read still goes
//! through the same length, SHA-256 and AEAD checks.
//!
//! Layout, relative to the database's parent directory (the same derivation as
//! the kernel's `media-tmp`):
//!
//! - `sent/<upload_id>.ct` — outbound objects kept for retry
//! - `recv/<media_id>.ct` — inbound objects kept for offline history
//! - `tmp/` — in-progress writes (`.part`), same filesystem so rename is atomic
//!
//! The directory stays outside `media-tmp/`: those files are regenerable view
//! caches that the shell and cache clear own, while these are user data with
//! the same lifetime as the database.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use keel_contracts::error::{CommandError, ErrorCode};

use crate::storage::{GateError, GuardedError, StorageGate};

pub(crate) const SENT_DIR: &str = "sent";
pub(crate) const RECV_DIR: &str = "recv";
const TMP_DIR: &str = "tmp";
const SUFFIX: &str = ".ct";
/// Directory name of the protected ciphertext store, beside the database.
/// Shells must use this constant instead of a literal so a kernel-side rename
/// can never silently leave erasure behind.
pub const MEDIA_OBJECTS_DIR: &str = "media-objects";
pub(crate) const MAX_OBJECT_ID_BYTES: usize = 128;
/// Files younger than this are never swept: they may belong to an in-flight
/// write whose database row has not landed yet (design §3).
pub(crate) const ORPHAN_GRACE_MS: u64 = 10 * 60 * 1000;
/// Batched sweep: entries handled under one short write lease, and how long
/// that lease may wait for the fence before the batch is skipped (design
/// §5.4).
const SWEEP_BATCH_SIZE: usize = 128;
const SWEEP_BATCH_TIMEOUT: Duration = Duration::from_millis(250);

/// Outcome of one orphan sweep. `skipped` counts entries that could not be
/// inspected or deleted; the sweep never fails the caller. A batch the round
/// could not lease counts only the entries a leased pass would have acted on,
/// never the live or young ones it never counts. `aborted_epoch` marks the
/// batched variant stopping because the storage epoch moved (an erase or lock
/// won the race); counts before the stop are still reported.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct SweepStats {
    pub deleted: u64,
    pub skipped: u64,
    pub aborted_epoch: bool,
}

fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

/// Whether `value` may become a file name. Both inbound (peer-controlled until
/// the server issues it) and outbound ids must pass before touching a path.
pub(crate) fn valid_object_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_OBJECT_ID_BYTES
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '-' || character == '_'
        })
}

pub(crate) fn sent_rel(upload_id: &str) -> String {
    format!("{SENT_DIR}/{upload_id}{SUFFIX}")
}

pub(crate) fn recv_rel(media_id: &str) -> String {
    format!("{RECV_DIR}/{media_id}{SUFFIX}")
}

#[derive(Debug, Clone)]
pub(crate) struct MediaFiles {
    root: PathBuf,
}

impl MediaFiles {
    /// Derives the store from the message database path so every target uses
    /// the same layout (iOS keeps the database inside `secure/`, Android at the
    /// data root; both get the store next to it).
    pub(crate) fn new(db_path: &Path) -> Self {
        let base = db_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        Self {
            root: base.join(MEDIA_OBJECTS_DIR),
        }
    }

    pub(crate) fn ensure(&self) -> Result<(), CommandError> {
        for dir in [
            self.root.clone(),
            self.root.join(SENT_DIR),
            self.root.join(RECV_DIR),
            self.root.join(TMP_DIR),
        ] {
            fs::create_dir_all(&dir).map_err(|_| internal_error())?;
            if !real_directory(&dir) {
                return Err(internal_error());
            }
            set_private_dir(&dir);
        }
        Ok(())
    }

    /// Atomically writes `bytes` to `relative`: a private temp file, fsync,
    /// rename into place, then a best-effort directory fsync. Any failure
    /// removes the temp file and fails closed; the database row is written by
    /// the caller only after this returned.
    pub(crate) fn store(&self, relative: &str, bytes: &[u8]) -> Result<(), CommandError> {
        let target = self.resolve(relative)?;
        let parent = target.parent().ok_or_else(internal_error)?;
        fs::create_dir_all(parent).map_err(|_| internal_error())?;
        let mut name = [0u8; 12];
        getrandom::fill(&mut name).map_err(|_| internal_error())?;
        let part = self.root.join(TMP_DIR).join(format!("{}.part", hex(&name)));
        let result = (|| -> Result<(), CommandError> {
            let mut file = create_private(&part)?;
            file.write_all(bytes).map_err(|_| internal_error())?;
            file.sync_all().map_err(|_| internal_error())?;
            drop(file);
            if fs::rename(&part, &target).is_err() {
                // Platforms whose rename does not replace an existing target
                // (Windows) get one explicit retry.
                let _ = fs::remove_file(&target);
                fs::rename(&part, &target).map_err(|_| internal_error())?;
            }
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&part);
        }
        result
    }

    /// (P1a) [`store`](Self::store) under the storage fence read
    /// side. The epoch is re-checked *before* `create_dir_all`, so a store
    /// that starts after an erase has bumped the epoch never recreates
    /// `media-objects/` (design §5.3②, david blocker). A mismatch returns
    /// [`GateError::EpochChanged`](crate::storage::GateError::EpochChanged) as
    /// `GuardedError::Gate` and creates nothing; plain I/O failures come back
    /// as `GuardedError::Inner(CommandError)`.
    pub(crate) fn store_guarded(
        &self,
        gate: &StorageGate,
        expected_epoch: u64,
        relative: &str,
        bytes: &[u8],
    ) -> Result<(), GuardedError<CommandError>> {
        let guard = gate.read()?;
        guard.check_epoch(expected_epoch)?;
        self.store(relative, bytes).map_err(GuardedError::Inner)
    }

    pub(crate) fn load(&self, relative: &str) -> Result<Vec<u8>, CommandError> {
        let path = self.resolve(relative)?;
        if !regular_file(&path) {
            return Err(internal_error());
        }
        fs::read(path).map_err(|_| internal_error())
    }

    /// Loads only when the file is present; a row whose file vanished reads as
    /// "no local copy" so inbound objects can fall back to the server.
    pub(crate) fn load_if_present(&self, relative: &str) -> Result<Option<Vec<u8>>, CommandError> {
        if self.exists(relative) {
            self.load(relative).map(Some)
        } else {
            Ok(None)
        }
    }

    pub(crate) fn exists(&self, relative: &str) -> bool {
        self.resolve(relative)
            .map(|path| regular_file(&path))
            .unwrap_or(false)
    }

    /// Best-effort removal; a vanished file is success. Returns false when
    /// the relative path is invalid or the file cannot be deleted so callers
    /// can log the failure and leave cleanup to the orphan sweep.
    pub(crate) fn remove(&self, relative: &str) -> bool {
        let Ok(path) = self.resolve(relative) else {
            return false;
        };
        match fs::remove_file(path) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        }
    }

    /// Deletes stored objects no live row references and stale `*.part`
    /// leftovers (design §3). A file is only removed when it is a regular
    /// file inside a real directory, matches the store's naming, and is older
    /// than [`ORPHAN_GRACE_MS`]. Any untrusted directory aborts the whole run
    /// before a single file is touched; a failed delete is counted and the
    /// sweep continues.
    ///
    /// Unfenced sweep kept for the store's own unit tests: production builds
    /// go through [`sweep_orphans_batched`](Self::sweep_orphans_batched),
    /// which takes a short write lease per batch and re-checks the epoch.
    #[cfg(test)]
    pub(crate) fn sweep_orphans(&self, now_ms: u64, referenced: &HashSet<String>) -> SweepStats {
        let mut stats = SweepStats::default();
        if !real_directory(&self.root) {
            return stats;
        }
        let dirs = [SENT_DIR, RECV_DIR, TMP_DIR];
        for name in dirs {
            if !real_directory(&self.root.join(name)) {
                return SweepStats::default();
            }
        }
        for name in dirs {
            let dir = self.root.join(name);
            let Ok(entries) = fs::read_dir(&dir) else {
                stats.skipped += 1;
                continue;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    stats.skipped += 1;
                    continue;
                };
                match self.sweep_entry(name, entry, now_ms, referenced) {
                    Ok(Some(deleted)) => {
                        if deleted {
                            stats.deleted += 1;
                        }
                    }
                    Ok(None) => {}
                    Err(()) => stats.skipped += 1,
                }
            }
        }
        stats
    }

    /// (P1a) batched orphan sweep (design §5.4, david). The caller
    /// reads the reference set first (no fence); this walks the store in
    /// batches, taking a short write lease per batch and re-checking the epoch
    /// before and after each one. Any epoch change aborts the round, sets
    /// [`SweepStats::aborted_epoch`], and returns what was already counted;
    /// a lease timeout skips that batch, and so does `NestedLock` — a lease
    /// the calling thread already holds is a caller bug, not a reason to
    /// stop, so the files stay for a later round. `EraseLatched` ends the
    /// round: the latch is only set after the erase bumped the epoch, so the
    /// round's generation is gone. Grace and "untrustworthy directory deletes
    /// nothing" rules are unchanged.
    pub(crate) fn sweep_orphans_batched(
        &self,
        gate: &Arc<StorageGate>,
        now_ms: u64,
        referenced: &HashSet<String>,
    ) -> SweepStats {
        let mut stats = SweepStats::default();
        if !real_directory(&self.root) {
            return stats;
        }
        let dirs = [SENT_DIR, RECV_DIR, TMP_DIR];
        for name in dirs {
            if !real_directory(&self.root.join(name)) {
                return SweepStats::default();
            }
        }
        let round_epoch = gate.epoch();
        let mut batch = Vec::with_capacity(SWEEP_BATCH_SIZE);
        for name in dirs {
            let dir = self.root.join(name);
            let Ok(entries) = fs::read_dir(&dir) else {
                stats.skipped += 1;
                continue;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    stats.skipped += 1;
                    continue;
                };
                batch.push((name, entry));
                if batch.len() >= SWEEP_BATCH_SIZE {
                    let round_continues = self.sweep_batch(
                        gate,
                        &mut batch,
                        round_epoch,
                        now_ms,
                        referenced,
                        &mut stats,
                    );
                    if !round_continues {
                        return stats;
                    }
                }
            }
        }
        let _ = self.sweep_batch(
            gate,
            &mut batch,
            round_epoch,
            now_ms,
            referenced,
            &mut stats,
        );
        stats
    }

    /// One batch under a short write lease. Returns `false` when the round must
    /// abort because the epoch moved; a lease timeout, or a lease the calling
    /// thread already holds, skips the batch and leaves its files for the next
    /// round.
    fn sweep_batch(
        &self,
        gate: &Arc<StorageGate>,
        batch: &mut Vec<(&'static str, fs::DirEntry)>,
        round_epoch: u64,
        now_ms: u64,
        referenced: &HashSet<String>,
        stats: &mut SweepStats,
    ) -> bool {
        if batch.is_empty() {
            return true;
        }
        if gate.epoch() != round_epoch {
            stats.aborted_epoch = true;
            return false;
        }
        let lease = match gate.maintenance_lease_timeout(SWEEP_BATCH_TIMEOUT) {
            Ok(Some(lease)) => lease,
            Ok(None) => {
                // The batch is skipped, not aborted: the files stay for a
                // later round. The line keeps a stats-all-zero round from
                // being indistinguishable from a fence-blocked one, under the
                // same debug-only switch as the sweep family's other lines.
                #[cfg(debug_assertions)]
                keel_core::log::write(format_args!(
                    "{{\"m\":\"media.sweep\",\"error\":\"lease_timeout\"}}"
                ));
                return self.skip_batch(gate, batch, round_epoch, now_ms, referenced, stats);
            }
            Err(GateError::NestedLock) => {
                // A lease is already held on this thread: the caller is wrong,
                // the files are not. Keep them for the next sweep, the same
                // rule `settle_stored_object` applies.
                #[cfg(debug_assertions)]
                keel_core::log::write(format_args!(
                    "{{\"m\":\"media.sweep\",\"error\":\"nested_lease\"}}"
                ));
                return self.skip_batch(gate, batch, round_epoch, now_ms, referenced, stats);
            }
            Err(GateError::EraseLatched) => {
                // The latch is set only after the erase bumped the epoch, so
                // the round's generation is gone and the deletion segment
                // owns the tree.
                batch.clear();
                stats.aborted_epoch = true;
                return false;
            }
            // `maintenance_lease_timeout` cannot report one today; if it ever
            // does, the generation moved just as it did above.
            Err(GateError::EpochChanged { .. }) => {
                batch.clear();
                stats.aborted_epoch = true;
                return false;
            }
        };
        for (name, entry) in std::mem::take(batch) {
            match self.sweep_entry(name, entry, now_ms, referenced) {
                Ok(Some(true)) => stats.deleted += 1,
                Ok(Some(false)) | Ok(None) => {}
                Err(()) => stats.skipped += 1,
            }
        }
        let unchanged = lease.epoch() == round_epoch;
        drop(lease);
        if !unchanged {
            stats.aborted_epoch = true;
        }
        unchanged
    }

    /// Handles a batch the round could not lease. Nothing is deleted outside a
    /// lease, so `skipped` counts only the entries a leased pass would have
    /// acted on — an aged orphan it would delete, or an entry it could not
    /// inspect — never a live or young entry, which the normal path does not
    /// count either.
    fn skip_batch(
        &self,
        gate: &Arc<StorageGate>,
        batch: &mut Vec<(&'static str, fs::DirEntry)>,
        round_epoch: u64,
        now_ms: u64,
        referenced: &HashSet<String>,
        stats: &mut SweepStats,
    ) -> bool {
        for (name, entry) in std::mem::take(batch) {
            if matches!(
                self.classify_entry(name, &entry, now_ms, referenced),
                Err(()) | Ok(Some(true))
            ) {
                stats.skipped += 1;
            }
        }
        // Round-level heuristic, not a commit check: it decides whether the
        // round goes on, never what may be written.
        if gate.epoch() != round_epoch {
            stats.aborted_epoch = true;
            return false;
        }
        true
    }

    /// One directory entry: `Ok(Some(true))` deleted, `Ok(Some(false))`
    /// eligible but too young, `Ok(None)` not part of the sweep, `Err` an
    /// entry that could not be inspected or deleted.
    fn sweep_entry(
        &self,
        dir_name: &str,
        entry: fs::DirEntry,
        now_ms: u64,
        referenced: &HashSet<String>,
    ) -> Result<Option<bool>, ()> {
        match self.classify_entry(dir_name, &entry, now_ms, referenced)? {
            Some(true) => {
                fs::remove_file(entry.path()).map_err(|_| ())?;
                Ok(Some(true))
            }
            other => Ok(other),
        }
    }

    /// The read-only half of [`sweep_entry`](Self::sweep_entry): what a leased
    /// pass would do with `entry`, touching metadata only. A skipped batch
    /// calls it with no fence held, so it is a pure metadata read: no write
    /// may ever be added to this path.
    fn classify_entry(
        &self,
        dir_name: &str,
        entry: &fs::DirEntry,
        now_ms: u64,
        referenced: &HashSet<String>,
    ) -> Result<Option<bool>, ()> {
        let file_type = entry.file_type().map_err(|_| ())?;
        if !file_type.is_file() {
            return Err(());
        }
        let name = entry.file_name();
        let name = name.to_str().ok_or(())?;
        let eligible = if dir_name == TMP_DIR {
            name.ends_with(".part")
        } else {
            let Some(id) = name.strip_suffix(SUFFIX) else {
                return Ok(None);
            };
            if !valid_object_id(id) {
                return Ok(None);
            }
            !referenced.contains(&format!("{dir_name}/{name}"))
        };
        if !eligible {
            return Ok(None);
        }
        let metadata = fs::symlink_metadata(entry.path()).map_err(|_| ())?;
        let modified = metadata.modified().map_err(|_| ())?;
        let modified_ms = modified
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ())?
            .as_millis();
        let modified_ms = u64::try_from(modified_ms).unwrap_or(u64::MAX);
        if now_ms.saturating_sub(modified_ms) < ORPHAN_GRACE_MS {
            return Ok(Some(false));
        }
        Ok(Some(true))
    }

    /// Sums the store's regular files (sent, recv and in-progress temp).
    /// `precise` is false when any entry was skipped (symlink, unreadable), so
    /// the total is a lower bound. Missing directories count as zero.
    pub(crate) fn total_bytes(&self) -> (u64, bool) {
        let mut bytes = 0u64;
        let mut precise = true;
        for name in [SENT_DIR, RECV_DIR, TMP_DIR] {
            let dir = self.root.join(name);
            match fs::symlink_metadata(&dir) {
                Ok(metadata) if metadata.file_type().is_dir() => {}
                Ok(_) => {
                    precise = false;
                    continue;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    precise = false;
                    continue;
                }
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                precise = false;
                continue;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    precise = false;
                    continue;
                };
                let Ok(file_type) = entry.file_type() else {
                    precise = false;
                    continue;
                };
                if !file_type.is_file() {
                    precise = false;
                    continue;
                }
                match fs::symlink_metadata(entry.path()) {
                    Ok(metadata) => bytes = bytes.saturating_add(metadata.len()),
                    Err(_) => precise = false,
                }
            }
        }
        (bytes, precise)
    }

    /// Rejects anything outside `sent/` or `recv/` with a well-formed name, so
    /// a corrupted or hostile row cannot escape the store through `..`, an
    /// absolute path or extra segments.
    fn resolve(&self, relative: &str) -> Result<PathBuf, CommandError> {
        let (dir, name) = relative.split_once('/').ok_or_else(internal_error)?;
        if dir != SENT_DIR && dir != RECV_DIR {
            return Err(internal_error());
        }
        let id = name.strip_suffix(SUFFIX).ok_or_else(internal_error)?;
        if !valid_object_id(id) {
            return Err(internal_error());
        }
        Ok(self.root.join(dir).join(name))
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// A stored object must be a regular file. `rename` replaces a symlink rather
/// than following it, but a planted link could redirect a read outside the
/// store, so both lookup paths refuse one.
fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

/// The store's own directories must not be symlinks: `create_dir_all` follows
/// one, so a planted link would redirect every read and write outside the
/// protected location. Checked on every `ensure()`.
fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_dir())
        .unwrap_or(false)
}

#[cfg(unix)]
fn create_private(path: &Path) -> Result<File, CommandError> {
    use std::os::unix::fs::OpenOptionsExt as _;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| internal_error())
}

#[cfg(not(unix))]
fn create_private(path: &Path) -> Result<File, CommandError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| internal_error())
}

#[cfg(unix)]
fn set_private_dir(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_private_dir(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("keel-media-files-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        fn db_path(&self) -> PathBuf {
            self.0.join("messages.db")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn store(dir: &TestDir) -> MediaFiles {
        let files = MediaFiles::new(&dir.db_path());
        files.ensure().expect("ensure");
        files
    }

    #[test]
    fn guarded_store_rejects_a_stale_epoch_without_creating_directories() {
        let dir = TestDir::new("guarded-store-stale");
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let stale = gate.epoch();
        let lease = gate.maintenance_lease().expect("lease");
        lease.bump_epoch();
        drop(lease);

        let files = MediaFiles::new(&dir.db_path());
        let rel = sent_rel("upload-stale");
        let result = files.store_guarded(&gate, stale, &rel, &[1, 2, 3]);
        assert!(matches!(
            result,
            Err(GuardedError::Gate(
                crate::storage::GateError::EpochChanged { .. }
            ))
        ));
        assert!(!files.exists(&rel));
        assert!(
            !dir.0.join(MEDIA_OBJECTS_DIR).exists(),
            "a rejected store must not recreate the media roots"
        );
    }

    #[test]
    fn guarded_store_reports_the_latch_and_nested_acquisition() {
        let dir = TestDir::new("guarded-store-errors");
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let files = MediaFiles::new(&dir.db_path());
        let rel = sent_rel("upload-errors");

        {
            let _lease = gate.maintenance_lease().expect("lease");
            let nested = files.store_guarded(&gate, gate.epoch(), &rel, &[1]);
            assert!(matches!(
                nested,
                Err(GuardedError::Gate(crate::storage::GateError::NestedLock))
            ));
        }

        gate.set_erase_latched();
        let latched = files.store_guarded(&gate, gate.epoch(), &rel, &[1]);
        assert!(matches!(
            latched,
            Err(GuardedError::Gate(crate::storage::GateError::EraseLatched))
        ));
        assert!(!files.exists(&rel));
        assert!(
            !dir.0.join(MEDIA_OBJECTS_DIR).exists(),
            "a refused store must not create the media roots"
        );
    }

    #[test]
    fn guarded_store_writes_under_a_current_epoch() {
        let dir = TestDir::new("guarded-store-ok");
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let files = store(&dir);
        let rel = sent_rel("upload-ok");
        files
            .store_guarded(&gate, gate.epoch(), &rel, &[9])
            .expect("store");
        assert!(files.exists(&rel));
    }

    #[test]
    fn store_and_load_round_trip() {
        let dir = TestDir::new("round-trip");
        let files = store(&dir);
        let rel = sent_rel("upload-1");
        files.store(&rel, &[1, 2, 3]).expect("store");
        assert!(files.exists(&rel));
        assert_eq!(files.load(&rel).expect("load"), vec![1, 2, 3]);
        files.remove(&rel);
        assert!(!files.exists(&rel));
    }

    #[test]
    fn remove_reports_failures_and_vanished_is_success() {
        let dir = TestDir::new("remove-outcome");
        let files = store(&dir);
        let rel = sent_rel("upload-remove");
        files.store(&rel, &[1, 2, 3]).expect("store");
        assert!(files.remove(&rel));
        assert!(!files.exists(&rel));
        assert!(files.remove(&rel), "a vanished file is success");
        assert!(!files.remove("sent/../recv/x.ct"));

        let blocked = files.root.join(RECV_DIR).join("media-dir.ct");
        fs::create_dir_all(&blocked).expect("dir");
        assert!(!files.remove(&recv_rel("media-dir")));
    }

    #[test]
    fn a_missing_file_is_no_copy_not_an_error() {
        let dir = TestDir::new("missing");
        let files = store(&dir);
        assert_eq!(
            files
                .load_if_present(&recv_rel("media-1"))
                .expect("missing"),
            None
        );
        assert!(files.load(&recv_rel("media-1")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_object_is_never_followed() {
        let dir = TestDir::new("symlink");
        let files = store(&dir);
        let outside = dir.0.join("outside.txt");
        fs::write(&outside, b"secret").expect("outside file");
        let link = files.root.join(RECV_DIR).join("media-1.ct");
        std::os::unix::fs::symlink(&outside, &link).expect("symlink");
        let relative = recv_rel("media-1");
        assert!(!files.exists(&relative));
        assert!(files.load(&relative).is_err());
        assert_eq!(files.load_if_present(&relative).expect("present"), None);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_rejects_a_symlinked_store_directory() {
        let dir = TestDir::new("dir-symlink");
        let files = MediaFiles::new(&dir.db_path());
        let outside = dir.0.join("outside-dir");
        fs::create_dir_all(&outside).expect("outside dir");
        fs::create_dir_all(&files.root).expect("root");
        std::os::unix::fs::symlink(&outside, files.root.join(RECV_DIR)).expect("symlink");
        assert!(files.ensure().is_err());
    }

    #[test]
    fn paths_cannot_escape_the_store() {
        let dir = TestDir::new("escape");
        let files = store(&dir);
        for relative in [
            "",
            "sent/",
            "sent/../recv/x.ct",
            "../x.ct",
            "/etc/passwd",
            "sent/sub/x.ct",
            "sent/x",
            "sent/x.ct.ct",
            "sent//x.ct",
            "other/x.ct",
            "sent/x y.ct",
            "sent/x.ct/extra",
        ] {
            assert!(
                files.load(relative).is_err(),
                "{relative:?} must be rejected"
            );
            assert!(!files.exists(relative));
        }
        assert!(files.store("sent/../recv/x.ct", &[1]).is_err());
    }

    #[test]
    fn object_ids_are_charset_limited() {
        let longest = "x".repeat(MAX_OBJECT_ID_BYTES);
        let too_long = "x".repeat(MAX_OBJECT_ID_BYTES + 1);
        for valid in ["a", "upload-1", "A_b-9", longest.as_str()] {
            assert!(valid_object_id(valid), "{valid:?}");
        }
        for invalid in ["", "a/b", "a b", "a.ct", "é", too_long.as_str()] {
            assert!(!valid_object_id(invalid), "{invalid:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn files_and_directories_are_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = TestDir::new("permissions");
        let files = store(&dir);
        let rel = recv_rel("media-1");
        files.store(&rel, &[9]).expect("store");
        let root = files.root.clone();
        let mode = |path: &Path| fs::metadata(path).expect("metadata").permissions().mode() & 0o777;
        assert_eq!(mode(&root), 0o700);
        assert_eq!(mode(&root.join(RECV_DIR)), 0o700);
        assert_eq!(mode(&root.join(RECV_DIR).join("media-1.ct")), 0o600);
    }

    #[test]
    fn overwrite_replaces_the_object() {
        let dir = TestDir::new("overwrite");
        let files = store(&dir);
        let rel = sent_rel("upload-1");
        files.store(&rel, &[1, 2]).expect("first");
        files.store(&rel, &[3]).expect("second");
        assert_eq!(files.load(&rel).expect("load"), vec![3]);
    }

    fn backdate(path: &Path, ms: u64) {
        let file = File::options().write(true).open(path).expect("open");
        file.set_modified(UNIX_EPOCH + std::time::Duration::from_millis(ms))
            .expect("set mtime");
    }

    fn now_ms() -> u64 {
        let ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("now")
            .as_millis();
        u64::try_from(ms).unwrap_or(u64::MAX)
    }

    #[test]
    fn sweep_removes_only_unreferenced_aged_objects() {
        let dir = TestDir::new("sweep-unreferenced");
        let files = store(&dir);
        let now = now_ms();
        let old = now - ORPHAN_GRACE_MS - 1;
        for (relative, bytes) in [
            ("sent/live.ct", &b"a"[..]),
            ("sent/dead.ct", b"b"),
            ("recv/live.ct", b"c"),
            ("recv/dead.ct", b"d"),
        ] {
            files.store(relative, bytes).expect("store");
            backdate(&files.root.join(relative), old);
        }

        let referenced = HashSet::from(["sent/live.ct".to_owned(), "recv/live.ct".to_owned()]);
        let stats = files.sweep_orphans(now, &referenced);

        assert_eq!(
            stats,
            SweepStats {
                deleted: 2,
                skipped: 0,
                aborted_epoch: false,
            }
        );
        assert!(files.exists("sent/live.ct"));
        assert!(files.exists("recv/live.ct"));
        assert!(!files.exists("sent/dead.ct"));
        assert!(!files.exists("recv/dead.ct"));
    }

    #[test]
    fn sweep_keeps_young_objects_and_clears_only_old_parts() {
        let dir = TestDir::new("sweep-young");
        let files = store(&dir);
        let now = now_ms();
        files.store("sent/young.ct", b"x").expect("store");
        let tmp = files.root.join(TMP_DIR);
        fs::write(tmp.join("old.part"), b"y").expect("old part");
        backdate(&tmp.join("old.part"), now - ORPHAN_GRACE_MS - 1);
        fs::write(tmp.join("young.part"), b"z").expect("young part");

        let stats = files.sweep_orphans(now, &HashSet::new());

        assert_eq!(
            stats,
            SweepStats {
                deleted: 1,
                skipped: 0,
                aborted_epoch: false,
            }
        );
        assert!(
            files.exists("sent/young.ct"),
            "the grace window protects it"
        );
        assert!(!tmp.join("old.part").exists());
        assert!(tmp.join("young.part").exists());
    }

    #[cfg(unix)]
    #[test]
    fn sweep_skips_symlinks_and_aborts_on_a_linked_directory() {
        let dir = TestDir::new("sweep-symlink");
        let files = store(&dir);
        let now = now_ms();
        let outside = dir.0.join("outside.txt");
        fs::write(&outside, b"secret").expect("outside");
        std::os::unix::fs::symlink(&outside, files.root.join(RECV_DIR).join("link.ct"))
            .expect("symlink");
        let stats = files.sweep_orphans(now, &HashSet::new());
        assert!(stats.skipped >= 1, "the link is never followed or deleted");
        assert!(outside.exists());

        let dir = TestDir::new("sweep-linked-dir");
        let files = store(&dir);
        files.store("sent/dead.ct", b"x").expect("store");
        backdate(&files.root.join("sent/dead.ct"), now - ORPHAN_GRACE_MS - 1);
        fs::remove_dir_all(files.root.join(RECV_DIR)).expect("remove recv");
        let outside_dir = dir.0.join("outside-dir");
        fs::create_dir_all(&outside_dir).expect("outside dir");
        std::os::unix::fs::symlink(&outside_dir, files.root.join(RECV_DIR)).expect("dir symlink");

        let stats = files.sweep_orphans(now, &HashSet::new());

        assert_eq!(stats.deleted, 0, "an untrusted layout deletes nothing");
        assert!(files.exists("sent/dead.ct"));
    }

    #[test]
    fn total_bytes_of_a_missing_store_is_an_exact_zero() {
        let dir = TestDir::new("total-bytes-missing");
        let files = MediaFiles::new(&dir.db_path());
        assert_eq!(files.total_bytes(), (0, true));
    }

    #[test]
    fn total_bytes_sums_regular_files() {
        let dir = TestDir::new("total-bytes");
        let files = store(&dir);
        files.store("sent/a.ct", &[1, 2, 3]).expect("store");
        files.store("recv/b.ct", &[4; 5]).expect("store");
        fs::write(files.root.join(TMP_DIR).join("c.part"), b"12").expect("part");
        assert_eq!(files.total_bytes(), (10, true));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                dir.0.join("outside"),
                files.root.join(SENT_DIR).join("link.ct"),
            )
            .expect("symlink");
            let (bytes, precise) = files.total_bytes();
            assert_eq!(bytes, 10);
            assert!(!precise, "a skipped entry makes the total a lower bound");
        }
    }

    /// A lease already held on this thread is a caller bug, not an epoch
    /// move: the batch is skipped (files kept), the round goes on, and
    /// `skipped` counts only the entries a leased pass would have acted on.
    #[test]
    fn a_nested_lease_skips_the_batch_and_counts_only_what_it_would_have_handled() {
        let dir = TestDir::new("sweep-nested");
        let files = store(&dir);
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let now = now_ms();
        let old = now - ORPHAN_GRACE_MS - 1;
        files.store("sent/dead.ct", b"b").expect("store");
        backdate(&files.root.join("sent/dead.ct"), old);
        files.store("sent/live.ct", b"a").expect("store");
        backdate(&files.root.join("sent/live.ct"), old);
        files.store("sent/young.ct", b"c").expect("store");
        let referenced = HashSet::from(["sent/live.ct".to_owned()]);

        let lease = gate.maintenance_lease().expect("lease");
        let stats = files.sweep_orphans_batched(&gate, now, &referenced);
        drop(lease);

        assert!(
            !stats.aborted_epoch,
            "a nested lease is a caller bug, not an epoch move"
        );
        assert_eq!(stats.deleted, 0);
        assert_eq!(
            stats.skipped, 1,
            "only the aged orphan the pass would have deleted"
        );
        assert!(
            files.exists("sent/dead.ct"),
            "the files stay for the next sweep"
        );
        assert!(files.exists("sent/live.ct"));
        assert!(files.exists("sent/young.ct"));
    }

    /// A lease timeout skips the batch the same way a nested one does: nothing
    /// is deleted, the round goes on, and `skipped` counts the aged orphan
    /// only — a live or young entry was never counted by a leased pass.
    #[test]
    fn a_timed_out_batch_counts_only_what_it_would_have_handled() {
        let dir = TestDir::new("sweep-timeout");
        let files = store(&dir);
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let now = now_ms();
        files.store("sent/dead.ct", b"b").expect("store");
        backdate(&files.root.join("sent/dead.ct"), now - ORPHAN_GRACE_MS - 1);
        files.store("sent/young.ct", b"c").expect("store");
        let referenced = HashSet::from(["sent/live.ct".to_owned()]);

        let holder = Arc::clone(&gate);
        let (acquired, acquired_rx) = std::sync::mpsc::channel();
        let (release, released_rx) = std::sync::mpsc::channel();
        let held = std::thread::spawn(move || {
            let lease = holder.maintenance_lease().expect("lease");
            acquired.send(()).expect("signal");
            released_rx.recv().expect("release");
            drop(lease);
        });
        acquired_rx.recv().expect("the holder owns the write side");
        let stats = files.sweep_orphans_batched(&gate, now, &referenced);
        release.send(()).expect("release");
        held.join().expect("holder");

        assert!(!stats.aborted_epoch);
        assert_eq!(stats.deleted, 0);
        assert_eq!(
            stats.skipped, 1,
            "only the aged orphan the pass would have deleted"
        );
        assert!(files.exists("sent/dead.ct"));
        assert!(files.exists("sent/young.ct"));
    }

    /// More entries than one batch: skipping the first batch under a nested
    /// lease must not end the round, so the next batch is visited and counted
    /// too.
    #[test]
    fn a_skipped_batch_continues_with_the_next_one() {
        let dir = TestDir::new("sweep-skip-continues");
        let files = store(&dir);
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let now = now_ms();
        let old = now - ORPHAN_GRACE_MS - 1;
        let orphans = SWEEP_BATCH_SIZE + 2;
        for index in 0..orphans {
            let relative = format!("sent/orphan-{index}.ct");
            files.store(&relative, b"x").expect("store");
            backdate(&files.root.join(relative.as_str()), old);
        }

        let lease = gate.maintenance_lease().expect("lease");
        let stats = files.sweep_orphans_batched(&gate, now, &HashSet::new());
        drop(lease);

        assert!(!stats.aborted_epoch);
        assert_eq!(stats.deleted, 0);
        assert_eq!(
            stats.skipped, orphans as u64,
            "both batches are visited and counted"
        );
        for index in 0..orphans {
            assert!(files.exists(&format!("sent/orphan-{index}.ct")));
        }
    }

    /// The erase latch is only set after the erase bumped the epoch, so the
    /// round's generation is gone: it ends at once and deletes nothing.
    #[test]
    fn an_erase_latch_ends_the_round_without_deleting() {
        let dir = TestDir::new("sweep-latched");
        let files = store(&dir);
        let gate = Arc::new(StorageGate::new(dir.db_path()));
        let now = now_ms();
        files.store("sent/dead.ct", b"b").expect("store");
        backdate(&files.root.join("sent/dead.ct"), now - ORPHAN_GRACE_MS - 1);

        gate.set_erase_latched();
        let stats = files.sweep_orphans_batched(&gate, now, &HashSet::new());

        assert!(
            stats.aborted_epoch,
            "the epoch already moved with the latch"
        );
        assert_eq!(stats.deleted, 0);
        assert_eq!(stats.skipped, 0, "nothing is inspected once the round ends");
        assert!(files.exists("sent/dead.ct"));
    }
}
