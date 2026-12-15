//! Kernel-owned view cache: stats, cleanup and database size.
//!
//! Only the kernel `media-tmp/kernel` subtree and the `db`/`-wal`/`-shm`
//! files are measured here; other cache categories belong to the shells. The
//! functions are pure filesystem helpers: they take the message database path
//! and never open the database, the vault, or the network.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use keel_contracts::error::{CommandError, ErrorCode};

use crate::storage::Lease;

/// A measured view cache. `precise` is false when any entry was skipped
/// (symlink, permission error, unknown file type) and the total is a lower
/// bound.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheViewStats {
    pub bytes: u64,
    pub files: u64,
    pub precise: bool,
}

/// Result of clearing the kernel view cache. Files belonging to an in-flight
/// media task are skipped and reported in `skipped_active`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheViewClear {
    pub freed_bytes: u64,
    pub files: u64,
    pub skipped_active: u64,
}

fn active_temp_files() -> &'static Mutex<HashSet<PathBuf>> {
    static ACTIVE: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Marks a kernel temp file as belonging to an in-flight task. The registry is
/// process-wide so the clear helper can skip it without a service handle.
/// Both the raw and the canonical form are kept so release works after the
/// file disappeared.
pub(crate) fn mark_temp_active(path: &Path) {
    let mut active = active_temp_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.insert(path.to_path_buf());
    if let Ok(canonical) = fs::canonicalize(path) {
        active.insert(canonical);
    }
}

/// Drops the in-flight mark once the task no longer owns the file. Removes the
/// raw key and, when the file still exists, its canonical key.
pub(crate) fn mark_temp_idle(path: &Path) {
    let mut active = active_temp_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.remove(path);
    if let Ok(canonical) = fs::canonicalize(path) {
        active.remove(&canonical);
    }
}

fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

fn base_dir(db_path: &Path) -> &Path {
    db_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// Resolves the kernel subtree, rejecting anything that escapes through a
/// symlink or a `..` component. `Ok(None)` means the root does not exist, which
/// is an exact zero; `Err(())` means the path cannot be trusted.
fn validated_kernel_dir(db_path: &Path) -> Result<Option<PathBuf>, ()> {
    let base = fs::canonicalize(base_dir(db_path)).map_err(|_| ())?;
    let media = base.join("media-tmp");
    let kernel = media.join("kernel");
    if !kernel.exists() {
        return Ok(None);
    }
    // `media-tmp` and `kernel` must be real directories: a symlink at either
    // level canonicalizes somewhere else and is rejected outright.
    let canonical_media = fs::canonicalize(&media).map_err(|_| ())?;
    if canonical_media != media {
        return Err(());
    }
    let canonical_kernel = fs::canonicalize(&kernel).map_err(|_| ())?;
    if canonical_kernel != kernel || !canonical_kernel.starts_with(&base) {
        return Err(());
    }
    if let Ok(canonical_db) = fs::canonicalize(db_path)
        && canonical_db.starts_with(&canonical_kernel)
    {
        return Err(());
    }
    Ok(Some(canonical_kernel))
}

fn walk(dir: &Path, stats: &mut CacheViewStats) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            stats.precise = false;
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            stats.precise = false;
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            stats.precise = false;
            continue;
        };
        if file_type.is_symlink() {
            stats.precise = false;
            continue;
        }
        if file_type.is_dir() {
            walk(&entry.path(), stats);
            continue;
        }
        if !file_type.is_file() {
            stats.precise = false;
            continue;
        }
        match entry.metadata() {
            Ok(metadata) => {
                stats.bytes = stats.bytes.saturating_add(metadata.len());
                stats.files += 1;
            }
            Err(_) => stats.precise = false,
        }
    }
}

/// Sums the kernel view cache. A missing root is an exact zero; an untrusted
/// root reports zero with `precise = false`.
pub fn cache_view_stats(db_path: &Path) -> CacheViewStats {
    match validated_kernel_dir(db_path) {
        Ok(Some(dir)) => {
            let mut stats = CacheViewStats {
                bytes: 0,
                files: 0,
                precise: true,
            };
            walk(&dir, &mut stats);
            stats
        }
        Ok(None) => CacheViewStats {
            bytes: 0,
            files: 0,
            precise: true,
        },
        Err(()) => CacheViewStats {
            bytes: 0,
            files: 0,
            precise: false,
        },
    }
}

fn clear_dir(
    dir: &Path,
    active: &HashSet<PathBuf>,
    result: &mut CacheViewClear,
) -> Result<(), CommandError> {
    for entry in fs::read_dir(dir).map_err(|_| internal_error())? {
        let entry = entry.map_err(|_| internal_error())?;
        let file_type = entry.file_type().map_err(|_| internal_error())?;
        if file_type.is_symlink() {
            // Never follow or delete a link: fail closed without touching it.
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            clear_dir(&path, active, result)?;
            let _ = fs::remove_dir(&path);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            continue;
        };
        if active.contains(&canonical) {
            result.skipped_active += 1;
            continue;
        }
        let len = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        fs::remove_file(&path).map_err(|_| internal_error())?;
        result.freed_bytes = result.freed_bytes.saturating_add(len);
        result.files += 1;
    }
    Ok(())
}

/// Deletes the kernel view cache. Missing files are success (idempotent);
/// files in the in-flight registry are kept and counted. An untrusted root or
/// an unreadable subtree fails closed with `INTERNAL` and deletes nothing from
/// that subtree.
///
/// Crate-internal on purpose (P1b, david): the only public entrance is
/// [`cache_view_clear_locked`], whose [`Lease`] proves the caller holds the
/// storage write side. A public un-leased clear would be an unfenced
/// destructive segment.
pub(crate) fn cache_view_clear(db_path: &Path) -> Result<CacheViewClear, CommandError> {
    let Some(dir) = validated_kernel_dir(db_path).map_err(|_| internal_error())? else {
        return Ok(CacheViewClear::default());
    };
    let active = active_temp_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let mut result = CacheViewClear::default();
    clear_dir(&dir, &active, &mut result)?;
    Ok(result)
}

/// (P1a) [`cache_view_clear`] for callers that already hold the
/// storage fence write side — the lock hook, erase deletion segment, shell
/// maintenance and exit cleanup (design §5.4/§5.7). The [`Lease`] token is
/// proof of the write side, so nothing is re-acquired: taking the fence again
/// on the same thread would be [`crate::storage::GateError::NestedLock`].
/// Acquisition order is fixed — `erase_ops → maintenance lease → cleanup_ops
/// → message database` — so the caller takes the lease *before* calling this,
/// never after. Semantics are identical: missing files succeed, active files
/// are skipped, an untrusted root deletes nothing. Cannot fail with a gate
/// error (the token already proves the write side); only I/O failures surface
/// as `CommandError`. Non-reentrant: do not call the plain
/// [`cache_view_clear`] from inside.
pub fn cache_view_clear_locked(
    lease: &Lease,
    db_path: &Path,
) -> Result<CacheViewClear, CommandError> {
    // The token is proof of the write side; nothing is re-acquired.
    let _ = lease;
    cache_view_clear(db_path)
}

/// Size of the message database including its WAL and shared-memory files.
pub fn cache_database_bytes(db_path: &Path) -> u64 {
    let mut bytes = 0u64;
    let mut push = |path: PathBuf| {
        if let Ok(metadata) = fs::metadata(path) {
            bytes = bytes.saturating_add(metadata.len());
        }
    };
    push(db_path.to_path_buf());
    push(with_suffix(db_path, "-wal"));
    push(with_suffix(db_path, "-shm"));
    bytes
}

/// Total bytes of the protected media ciphertext store (`media-objects/`
/// beside the database). User data like the database itself: measured for the
/// storage screen, never cleared by the cache commands. Pure filesystem, so
/// it never opens the database or the vault. `precise` is false when any
/// entry was skipped (symlink, unreadable), making the total a lower bound.
pub fn cache_media_objects_bytes(db_path: &Path) -> (u64, bool) {
    crate::messaging::media_files::MediaFiles::new(db_path).total_bytes()
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("keel-cache-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
            let path = self.0.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("parent dir");
            }
            let mut file = fs::File::create(&path).expect("create file");
            file.write_all(bytes).expect("write file");
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn db_path(dir: &TestDir) -> PathBuf {
        dir.path().join("messages.db")
    }

    #[test]
    fn stats_only_counts_the_kernel_subtree() {
        let dir = TestDir::new("stats");
        dir.write("media-tmp/kernel/a.jpg", &[1, 2, 3]);
        dir.write("media-tmp/kernel/b.m4a", &[4; 5]);
        dir.write("media-tmp/shell/received/view.jpg", &[9; 100]);
        let stats = cache_view_stats(&db_path(&dir));
        assert_eq!(stats.bytes, 8);
        assert_eq!(stats.files, 2);
        assert!(stats.precise);
    }

    #[test]
    fn clear_removes_view_cache_and_is_idempotent() {
        let dir = TestDir::new("clear");
        dir.write("media-tmp/kernel/a.jpg", &[1, 2, 3]);
        dir.write("media-tmp/kernel/nested/b.m4a", &[4; 5]);
        dir.write("media-tmp/shell/received/view.jpg", &[9; 100]);

        let cleared = cache_view_clear(&db_path(&dir)).expect("clear");
        assert_eq!(cleared.freed_bytes, 8);
        assert_eq!(cleared.files, 2);
        assert_eq!(cleared.skipped_active, 0);
        assert!(
            dir.path()
                .join("media-tmp/shell/received/view.jpg")
                .exists()
        );

        let again = cache_view_clear(&db_path(&dir)).expect("clear again");
        assert_eq!(again, CacheViewClear::default());
    }

    #[test]
    fn clear_skips_in_flight_temp_files() {
        let dir = TestDir::new("active");
        let active = dir.write("media-tmp/kernel/active.jpg", &[1, 2, 3]);
        dir.write("media-tmp/kernel/idle.jpg", &[4; 5]);
        mark_temp_active(&active);

        let cleared = cache_view_clear(&db_path(&dir)).expect("clear");
        assert_eq!(cleared.skipped_active, 1);
        assert_eq!(cleared.files, 1);
        assert_eq!(cleared.freed_bytes, 5);
        assert!(active.exists(), "in-flight file is kept");

        mark_temp_idle(&active);
        let cleared = cache_view_clear(&db_path(&dir)).expect("clear after task");
        assert_eq!(cleared.files, 1);
        assert!(!active.exists());
    }

    #[test]
    fn missing_kernel_root_is_exact_zero_and_clearable() {
        let dir = TestDir::new("missing");
        let stats = cache_view_stats(&db_path(&dir));
        assert_eq!(stats.bytes, 0);
        assert!(stats.precise);
        assert_eq!(
            cache_view_clear(&db_path(&dir)).expect("clear"),
            CacheViewClear::default()
        );
    }

    #[test]
    fn invalid_base_path_fails_closed() {
        let dir = TestDir::new("invalid-base");
        let db = dir.path().join("missing").join("messages.db");
        let stats = cache_view_stats(&db);
        assert_eq!(stats.bytes, 0);
        assert!(!stats.precise);
        assert!(cache_view_clear(&db).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_kernel_dir_fails_closed() {
        let dir = TestDir::new("symlink-kernel");
        let outside = TestDir::new("symlink-kernel-outside");
        outside.write("victim.jpg", &[7; 11]);
        fs::create_dir_all(dir.path().join("media-tmp")).expect("media dir");
        std::os::unix::fs::symlink(outside.path(), dir.path().join("media-tmp").join("kernel"))
            .expect("symlink");

        let stats = cache_view_stats(&db_path(&dir));
        assert_eq!(stats.bytes, 0);
        assert!(!stats.precise);
        assert!(cache_view_clear(&db_path(&dir)).is_err());
        assert!(outside.path().join("victim.jpg").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_file_inside_kernel_is_never_followed_or_deleted() {
        let dir = TestDir::new("symlink-file");
        let outside = TestDir::new("symlink-file-outside");
        let victim = outside.write("victim.jpg", &[7; 11]);
        dir.write("media-tmp/kernel/real.jpg", &[1, 2]);
        std::os::unix::fs::symlink(&victim, dir.path().join("media-tmp/kernel/link.jpg"))
            .expect("symlink");

        let stats = cache_view_stats(&db_path(&dir));
        assert_eq!(stats.bytes, 2);
        assert_eq!(stats.files, 1);
        assert!(!stats.precise);

        let cleared = cache_view_clear(&db_path(&dir)).expect("clear");
        assert_eq!(cleared.files, 1);
        assert!(victim.exists(), "symlink target is untouched");
    }

    #[test]
    fn database_bytes_include_wal_and_shm() {
        let dir = TestDir::new("db-bytes");
        let db = db_path(&dir);
        dir.write("messages.db", &[0; 10]);
        dir.write("messages.db-wal", &[0; 4]);
        dir.write("messages.db-shm", &[0; 2]);
        assert_eq!(cache_database_bytes(&db), 16);

        fs::remove_file(dir.path().join("messages.db-wal")).expect("remove wal");
        assert_eq!(cache_database_bytes(&db), 12);
        assert_eq!(cache_database_bytes(&dir.path().join("absent.db")), 0);
    }
}
