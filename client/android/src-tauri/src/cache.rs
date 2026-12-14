//! Cache stats and cleanup composed for the shell's IPC commands (S7).
//!
//! The kernel owns the decrypted view subtree and the database size; the
//! shell owns its media directories: `received/` display copies (view cache),
//! runtime `drafts/` (user data, measured only) and orphan trees —
//! `camera-staging/` plus the legacy `files/media-tmp` root — that only the
//! startup maintenance pass removes. Everything here is a pure filesystem
//! helper: no vault session, no database open, so the commands work while
//! locked. Roots are canonicalized and must stay inside their whitelist
//! parent; anything else fails closed.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use keel_contracts::cache::{
    CacheCategory, CacheCategoryResult, CacheCategoryStats, CacheClearRequest, CacheClearResponse,
    CacheStatsResponse, CacheUserDataStats,
};
use keel_session::{
    cache_database_bytes, cache_media_objects_bytes, cache_view_clear, cache_view_stats,
};

/// Canonical measurement order, matching `CACHE_CATEGORIES`.
const CATEGORY_ORDER: [CacheCategory; 5] = [
    CacheCategory::ViewCache,
    CacheCategory::Thumbnails,
    CacheCategory::Logs,
    CacheCategory::OrphanTemp,
    CacheCategory::Other,
];

/// One lock for every cache cleanup entry point — the startup sweep, the
/// foreground due check, IPC `cache_clear` and the WorkManager worker — so
/// two triggers never walk the same trees at once. The operations themselves
/// are idempotent, but concurrent enumeration can report false failures.
static CLEANUP_OPS: Mutex<()> = Mutex::new(());

pub(crate) fn lock_cleanup() -> MutexGuard<'static, ()> {
    CLEANUP_OPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Shell-owned cache roots. Each directory is paired with the whitelist root
/// it must canonicalize under; `drafts` is user data and is never cleared by
/// the cache commands.
pub struct ShellCacheDirs {
    pub shell_root: PathBuf,
    pub received: PathBuf,
    pub drafts: PathBuf,
    pub files_root: PathBuf,
    pub camera_staging: PathBuf,
    pub legacy: PathBuf,
}

#[derive(Debug, Clone, Copy, Default)]
struct TreeStats {
    bytes: u64,
    files: u64,
    precise: bool,
}

/// Resolves `dir` under `root`. `Ok(None)` means the root or the directory
/// does not exist yet (an exact zero); `Err(())` means the path cannot be
/// trusted (symlink or escape) and the caller must fail closed.
///
/// The root itself may be reached through a symlink (test temp dirs), so the
/// check compares canonical paths: the directory must resolve to exactly the
/// canonical root plus its own final component.
fn validated_dir(root: &Path, dir: &Path) -> Result<Option<PathBuf>, ()> {
    if !root.exists() {
        return Ok(None);
    }
    let canonical_root = match fs::canonicalize(root) {
        Ok(path) => path,
        // Vanished since the existence check: an exact zero (§6.2).
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !dir.exists() {
        return Ok(None);
    }
    let Some(name) = dir.file_name() else {
        return Err(());
    };
    let canonical = match fs::canonicalize(dir) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if canonical != canonical_root.join(name) {
        return Err(());
    }
    Ok(Some(canonical))
}

fn walk(dir: &Path, stats: &mut TreeStats) {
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

fn measure(root: &Path, dir: &Path) -> TreeStats {
    match validated_dir(root, dir) {
        Ok(Some(path)) => {
            let mut stats = TreeStats {
                precise: true,
                ..TreeStats::default()
            };
            walk(&path, &mut stats);
            stats
        }
        Ok(None) => TreeStats {
            precise: true,
            ..TreeStats::default()
        },
        Err(()) => TreeStats::default(),
    }
}

fn clear_inside(dir: &Path, freed: &mut u64, files: &mut u64) -> std::io::Result<()> {
    // Concurrency-safe idempotence (§6.2): a subtree or file that vanished
    // since enumeration counts as already cleaned, not as a failure.
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if file_type.is_symlink() {
            // Never follow or delete a link: fail closed without touching it.
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            clear_inside(&path, freed, files)?;
            let _ = fs::remove_dir(&path);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let len = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
        *freed = freed.saturating_add(len);
        *files += 1;
    }
    Ok(())
}

/// Deletes one whitelisted tree. Returns `(bytes, files, ok)`; an untrusted
/// root deletes nothing and reports `ok = false`.
fn clear_tree(root: &Path, dir: &Path) -> (u64, u64, bool) {
    let target = match validated_dir(root, dir) {
        Ok(Some(path)) => path,
        Ok(None) => return (0, 0, true),
        Err(()) => return (0, 0, false),
    };
    let mut freed = 0u64;
    let mut files = 0u64;
    let ok = clear_inside(&target, &mut freed, &mut files).is_ok();
    (freed, files, ok)
}

fn in_scope(request: &CacheClearRequest, id: CacheCategory) -> bool {
    match &request.scopes {
        None => true,
        Some(scopes) => scopes.contains(&id),
    }
}

/// Outcome of the one startup sweep (design §6.1): view cache plus orphan
/// temp. Counts only; no paths, so callers may log it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MaintenanceOutcome {
    pub freed_bytes: u64,
    pub files: u64,
    /// False when any whitelist check or removal failed; the sweep still
    /// removed everything it could.
    pub ok: bool,
}

/// The single startup pass: clears the kernel view subtree, the shell
/// received copies and the orphan trees (`camera-staging/` and the legacy
/// `files/media-tmp` root). Runtime drafts are the existing Kotlin startup
/// sweep's job; cache commands never touch them.
pub fn startup_maintenance(db_path: &Path, dirs: &ShellCacheDirs) -> MaintenanceOutcome {
    let mut outcome = MaintenanceOutcome {
        ok: true,
        ..MaintenanceOutcome::default()
    };
    let mut add = |freed: u64, files: u64, ok: bool| {
        outcome.freed_bytes = outcome.freed_bytes.saturating_add(freed);
        outcome.files = outcome.files.saturating_add(files);
        outcome.ok = outcome.ok && ok;
    };
    match cache_view_clear(db_path) {
        Ok(cleared) => add(cleared.freed_bytes, cleared.files, true),
        Err(_) => add(0, 0, false),
    }
    let (freed, files, ok) = clear_tree(&dirs.shell_root, &dirs.received);
    add(freed, files, ok);
    let (freed, files, ok) = clear_tree(&dirs.files_root, &dirs.camera_staging);
    add(freed, files, ok);
    let (freed, files, ok) = clear_tree(&dirs.files_root, &dirs.legacy);
    add(freed, files, ok);
    outcome
}

/// Measures the kernel view cache and database plus the shell trees.
/// `received/` is part of the view cache, `camera-staging/` and the legacy
/// root are orphan temp, and runtime `drafts/` is reported as user data.
pub fn stats(db_path: &Path, dirs: &ShellCacheDirs, measured_at: u64) -> CacheStatsResponse {
    let view = cache_view_stats(db_path);
    let received = measure(&dirs.shell_root, &dirs.received);
    let orphan_staging = measure(&dirs.files_root, &dirs.camera_staging);
    let orphan_legacy = measure(&dirs.files_root, &dirs.legacy);
    let drafts = measure(&dirs.shell_root, &dirs.drafts);
    // User data like the database: measured for the storage screen only, never
    // cleared by the cache commands. A skipped entry makes the total a lower
    // bound (symlink, unreadable).
    let (media_bytes, media_precise) = cache_media_objects_bytes(db_path);

    let view_bytes = view.bytes.saturating_add(received.bytes);
    let view_files = view.files.saturating_add(received.files);
    let orphan_bytes = orphan_staging.bytes.saturating_add(orphan_legacy.bytes);
    let orphan_files = orphan_staging.files.saturating_add(orphan_legacy.files);

    let categories: Vec<CacheCategoryStats> = CATEGORY_ORDER
        .into_iter()
        .map(|id| match id {
            CacheCategory::ViewCache => CacheCategoryStats {
                id,
                bytes: view_bytes,
                file_count: Some(view_files),
            },
            CacheCategory::OrphanTemp => CacheCategoryStats {
                id,
                bytes: orphan_bytes,
                file_count: Some(orphan_files),
            },
            _ => CacheCategoryStats {
                id,
                bytes: 0,
                file_count: None,
            },
        })
        .collect();
    CacheStatsResponse {
        // Sum the rows so the total can never disagree with the breakdown.
        total_bytes: categories
            .iter()
            .fold(0u64, |sum, row| sum.saturating_add(row.bytes)),
        categories,
        user_data: CacheUserDataStats {
            database_bytes: cache_database_bytes(db_path),
            media_objects_bytes: media_bytes,
            draft_bytes: drafts.bytes,
        },
        precise: view.precise
            && received.precise
            && orphan_staging.precise
            && orphan_legacy.precise
            && media_precise,
        measured_at,
    }
}

/// Clears the requested regenerable categories: the kernel view subtree and
/// the shell `received/` display copies. Runtime drafts, received ciphertext
/// and the database are never touched; orphan temp belongs to startup
/// maintenance (design §6.2). Kernel in-flight files are skipped and counted.
pub fn clear(
    db_path: &Path,
    dirs: &ShellCacheDirs,
    request: &CacheClearRequest,
) -> CacheClearResponse {
    let mut results = Vec::new();
    let mut freed_bytes = 0u64;
    let mut skipped_active = 0u64;
    if in_scope(request, CacheCategory::ViewCache) {
        let mut ok = true;
        let mut view_freed = 0u64;
        let mut view_files = 0u64;
        match cache_view_clear(db_path) {
            Ok(cleared) => {
                view_freed = view_freed.saturating_add(cleared.freed_bytes);
                view_files = view_files.saturating_add(cleared.files);
                skipped_active = skipped_active.saturating_add(cleared.skipped_active);
            }
            // Untrusted kernel root: skip that subtree, keep the shell part.
            Err(_) => ok = false,
        }
        let (received_freed, received_files, received_ok) =
            clear_tree(&dirs.shell_root, &dirs.received);
        view_freed = view_freed.saturating_add(received_freed);
        view_files = view_files.saturating_add(received_files);
        ok = ok && received_ok;
        freed_bytes = freed_bytes.saturating_add(view_freed);
        results.push(CacheCategoryResult {
            id: CacheCategory::ViewCache,
            freed_bytes: view_freed,
            file_count: view_files,
            ok,
        });
    }
    CacheClearResponse {
        freed_bytes,
        results,
        skipped_active,
    }
}

/// WorkManager entry point (design §6.1/§9): the periodic job clears only the
/// kernel view subtree. It loads no vault, opens no database, reads no
/// settings and touches no shell directory, so it is safe in a process the
/// system started for work alone. Returns whether the clear succeeded.
#[cfg(target_os = "android")]
mod android_worker {
    use std::path::PathBuf;

    use jni::objects::{JClass, JObject, JString};
    use jni::sys::jboolean;
    use jni::JNIEnv;

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_com_huaxia_keel_KeelCacheWorker_nativeRunKernelCleanup(
        mut env: JNIEnv<'_>,
        _class: JClass<'_>,
        context: JObject<'_>,
    ) -> jboolean {
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let Ok(dir) = data_dir(&mut env, &context) else {
                return false;
            };
            // Same lock as the IPC and startup paths (§6.1).
            let _guard = super::lock_cleanup();
            keel_session::cache_view_clear(&dir.join(crate::core::MESSAGES_DB_FILE)).is_ok()
        }))
        .unwrap_or(false);
        jboolean::from(ok)
    }

    fn data_dir(env: &mut JNIEnv<'_>, context: &JObject<'_>) -> Result<PathBuf, ()> {
        let file = env
            .call_method(context, "getDataDir", "()Ljava/io/File;", &[])
            .and_then(|value| value.l())
            .map_err(|_| ())?;
        let path = env
            .call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[])
            .and_then(|value| value.l())
            .map_err(|_| ())?;
        let path: String = env.get_string(&JString::from(path)).map_err(|_| ())?.into();
        Ok(PathBuf::from(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use keel_session::MEDIA_OBJECTS_DIR;

    fn root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-cache-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Mirrors the core's layout: `<data>/media-tmp/{kernel,shell/{drafts,
    /// received}}` plus `<files>/{camera-staging,media-tmp}`.
    fn shell_dirs(root: &Path) -> ShellCacheDirs {
        let data = root.join("data");
        let shell = data.join("media-tmp").join("shell");
        let files = root.join("files");
        for dir in [&shell, &files] {
            fs::create_dir_all(dir).unwrap();
        }
        ShellCacheDirs {
            received: shell.join("received"),
            drafts: shell.join("drafts"),
            shell_root: shell,
            camera_staging: files.join("camera-staging"),
            legacy: files.join("media-tmp"),
            files_root: files,
        }
    }

    fn put(dir: &Path, name: &str, bytes: usize) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(name), vec![0u8; bytes]).unwrap();
    }

    fn db_path(root: &Path) -> PathBuf {
        root.join("data").join("messages.db")
    }

    fn row(stats: &CacheStatsResponse, id: CacheCategory) -> &CacheCategoryStats {
        stats
            .categories
            .iter()
            .find(|row| row.id == id)
            .expect("category row")
    }

    /// Puts kernel view (5), received (7), drafts (3), camera staging (4), a
    /// legacy file (6) and a media ciphertext object (11) under the test root.
    fn populate(root: &Path, dirs: &ShellCacheDirs) -> PathBuf {
        let db = db_path(root);
        put(
            &db.parent().unwrap().join("media-tmp").join("kernel"),
            "view.bin",
            5,
        );
        put(&dirs.received, "received.bin", 7);
        put(&dirs.drafts, "draft.bin", 3);
        put(&dirs.camera_staging, "capture.bin", 4);
        put(&dirs.legacy, "legacy.bin", 6);
        put(
            &db.parent().unwrap().join(MEDIA_OBJECTS_DIR).join("sent"),
            "media.ct",
            11,
        );
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        fs::write(&db, vec![0u8; 16]).unwrap();
        db
    }

    #[test]
    fn stats_sum_kernel_and_shell_trees() {
        let root = root("stats");
        let dirs = shell_dirs(&root);
        let db = populate(&root, &dirs);

        let stats = stats(&db, &dirs, 7);

        // View cache = kernel 5 + received 7; orphans = camera 4 + legacy 6.
        assert_eq!(row(&stats, CacheCategory::ViewCache).bytes, 12);
        assert_eq!(row(&stats, CacheCategory::ViewCache).file_count, Some(2));
        assert_eq!(row(&stats, CacheCategory::OrphanTemp).bytes, 10);
        assert_eq!(row(&stats, CacheCategory::Thumbnails).bytes, 0);
        assert_eq!(row(&stats, CacheCategory::Logs).bytes, 0);
        assert_eq!(stats.total_bytes, 22);
        assert_eq!(stats.user_data.database_bytes, 16);
        assert_eq!(stats.user_data.draft_bytes, 3);
        // The media ciphertext store is user data: measured, never a category.
        assert_eq!(stats.user_data.media_objects_bytes, 11);
        assert_eq!(stats.total_bytes, 22);
        assert!(stats.precise);
        assert_eq!(stats.measured_at, 7);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_removes_view_cache_but_keeps_drafts_and_orphans() {
        let root = root("clear");
        let dirs = shell_dirs(&root);
        let db = populate(&root, &dirs);

        let response = clear(&db, &dirs, &CacheClearRequest::default());

        assert_eq!(response.freed_bytes, 12);
        assert_eq!(response.skipped_active, 0);
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, CacheCategory::ViewCache);
        assert!(response.results[0].ok);
        assert_eq!(response.results[0].freed_bytes, 12);
        assert_eq!(response.results[0].file_count, 2);
        assert!(!dirs.received.join("received.bin").exists());
        // Runtime drafts are user data and in-flight-safe; orphan temp is
        // startup maintenance's job.
        assert!(dirs.drafts.join("draft.bin").exists());
        assert!(dirs.camera_staging.join("capture.bin").exists());
        assert!(dirs.legacy.join("legacy.bin").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_honours_scopes() {
        let root = root("scopes");
        let dirs = shell_dirs(&root);
        let db = populate(&root, &dirs);

        let response = clear(
            &db,
            &dirs,
            &CacheClearRequest {
                scopes: Some(vec![CacheCategory::Thumbnails]),
            },
        );

        assert!(response.results.is_empty());
        assert_eq!(response.freed_bytes, 0);
        assert!(dirs.received.join("received.bin").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn startup_maintenance_clears_view_and_orphans_but_keeps_drafts() {
        let root = root("startup");
        let dirs = shell_dirs(&root);
        let db = populate(&root, &dirs);

        let outcome = startup_maintenance(&db, &dirs);

        assert!(outcome.ok);
        assert_eq!(outcome.freed_bytes, 22);
        // kernel + received + camera-staging + legacy; draft.bin is kept.
        assert_eq!(outcome.files, 4);
        assert!(!db
            .parent()
            .unwrap()
            .join("media-tmp")
            .join("kernel")
            .join("view.bin")
            .exists());
        assert!(!dirs.received.join("received.bin").exists());
        assert!(!dirs.camera_staging.join("capture.bin").exists());
        assert!(!dirs.legacy.join("legacy.bin").exists());
        assert!(
            dirs.drafts.join("draft.bin").exists(),
            "a process-dead draft sweep belongs to the Kotlin launch path"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_tree_fails_closed() {
        let root = root("symlink");
        let dirs = shell_dirs(&root);
        let db = db_path(&root);
        let outside = root.join("outside");
        put(&outside, "secret.bin", 9);
        std::os::unix::fs::symlink(&outside, &dirs.received).unwrap();
        put(&dirs.drafts, "draft.bin", 3);

        let stats = stats(&db, &dirs, 0);
        assert_eq!(row(&stats, CacheCategory::ViewCache).bytes, 0);
        assert!(!stats.precise, "an untrusted tree is only a lower bound");
        assert_eq!(stats.user_data.draft_bytes, 3);

        let response = clear(&db, &dirs, &CacheClearRequest::default());
        assert!(!response.results[0].ok);
        assert!(outside.join("secret.bin").exists());

        let outcome = startup_maintenance(&db, &dirs);
        assert!(!outcome.ok);
        assert!(outside.join("secret.bin").exists(), "never follow a link");
        assert!(dirs.drafts.join("draft.bin").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_media_store_entry_makes_stats_imprecise() {
        let root = root("media-symlink");
        let dirs = shell_dirs(&root);
        let db = db_path(&root);
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        fs::write(&db, vec![0u8; 16]).unwrap();
        let outside = root.join("outside");
        put(&outside, "secret.ct", 9);
        let sent = db.parent().unwrap().join(MEDIA_OBJECTS_DIR).join("sent");
        fs::create_dir_all(&sent).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.ct"), sent.join("link.ct")).unwrap();

        let stats = stats(&db, &dirs, 0);
        // The link is skipped, so the total stays a lower bound.
        assert_eq!(stats.user_data.media_objects_bytes, 0);
        assert!(
            !stats.precise,
            "a skipped store entry is only a lower bound"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
