//! Shell-side cache stats and cleanup for iOS (S7).
//!
//! The kernel owns the decrypted view subtree and the database size; the
//! shell adds `received/` display copies (regenerable view cache), runtime
//! `drafts/` (user data, measured but never cleared by cache commands) and the
//! orphan drafts found once at startup. Everything here is a pure filesystem
//! helper: no vault session, no database open, so it works while locked.
//!
//! Roots are canonicalized and must resolve exactly to the expected directory
//! under `secure/media-tmp/shell`; symlinks, `..` or an unreadable root fail
//! closed and delete nothing.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::{DRAFTS_DIR, MEDIA_ROOT_DIR, RECEIVED_DIR, SHELL_DIR};
use crate::storage::SECURE_DIR;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TreeStats {
    pub bytes: u64,
    pub files: u64,
    pub precise: bool,
}

/// Result of deleting one shell-owned tree. `ok` is false when the class was
/// skipped or only partially removed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClearOutcome {
    pub freed_bytes: u64,
    pub files: u64,
    pub skipped_active: u64,
    pub ok: bool,
}

/// Draft leftovers captured once at startup, before any runtime draft exists.
/// Only these paths may be removed as `orphanTemp`; drafts created during the
/// app's life are user data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftOrphans {
    pub paths: Vec<PathBuf>,
    pub bytes: u64,
    pub files: u64,
    pub precise: bool,
}

impl Default for DraftOrphans {
    fn default() -> Self {
        Self {
            paths: Vec::new(),
            bytes: 0,
            files: 0,
            // An empty manifest is an exact zero; only an untrusted scan or a
            // failed deletion flips this to false.
            precise: true,
        }
    }
}

fn active_received_files() -> &'static Mutex<HashSet<PathBuf>> {
    static ACTIVE: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Marks a received file the shell is currently materializing; a concurrent
/// cache clear skips it.
pub(crate) fn mark_received_active(path: &Path) {
    let mut active = active_received_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.insert(path.to_path_buf());
    if let Ok(canonical) = fs::canonicalize(path) {
        active.insert(canonical);
    }
}

pub(crate) fn mark_received_idle(path: &Path) {
    let mut active = active_received_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.remove(path);
    if let Ok(canonical) = fs::canonicalize(path) {
        active.remove(&canonical);
    }
}

/// Resolves `<data_dir>/secure/media-tmp/shell/<name>` one level at a time.
/// Every existing level must be a real directory whose canonical path equals
/// the path built from the canonical data directory, so a symlink anywhere on
/// the way fails closed (matching the kernel's per-level rule). Starting from
/// the canonical data directory also absorbs macOS's `/var -> /private/var`
/// prefix. `Ok(None)` means it does not exist yet (an exact zero).
fn validated_shell_dir(data_dir: &Path, name: &str) -> Result<Option<PathBuf>, ()> {
    let mut path = fs::canonicalize(data_dir).map_err(|_| ())?;
    for component in [SECURE_DIR, MEDIA_ROOT_DIR, SHELL_DIR, name] {
        path = path.join(component);
        match fs::symlink_metadata(&path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(());
                }
                if fs::canonicalize(&path).map_err(|_| ())? != path {
                    return Err(());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        }
    }
    Ok(Some(path))
}

fn walk(dir: &Path, stats: &mut TreeStats, paths: Option<&mut Vec<PathBuf>>) {
    let mut paths = paths;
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
            walk(&entry.path(), stats, paths.as_deref_mut());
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
                if let Some(paths) = paths.as_deref_mut() {
                    paths.push(entry.path());
                }
            }
            Err(_) => stats.precise = false,
        }
    }
}

fn measure(dir: Result<Option<PathBuf>, ()>) -> TreeStats {
    match dir {
        Ok(Some(path)) => {
            let mut stats = TreeStats {
                bytes: 0,
                files: 0,
                precise: true,
            };
            walk(&path, &mut stats, None);
            stats
        }
        Ok(None) => TreeStats {
            bytes: 0,
            files: 0,
            precise: true,
        },
        Err(()) => TreeStats {
            bytes: 0,
            files: 0,
            precise: false,
        },
    }
}

pub fn measure_received(data_dir: &Path) -> TreeStats {
    measure(validated_shell_dir(data_dir, RECEIVED_DIR))
}

/// Runtime draft size, reported as user data only.
pub fn measure_drafts(data_dir: &Path) -> TreeStats {
    measure(validated_shell_dir(data_dir, DRAFTS_DIR))
}

/// Captures the draft files present at startup. Runs synchronously before the
/// first paint (the directory is small) so a later runtime draft can never be
/// mistaken for a leftover.
pub fn scan_draft_orphans(data_dir: &Path) -> DraftOrphans {
    match validated_shell_dir(data_dir, DRAFTS_DIR) {
        Ok(Some(path)) => {
            let mut stats = TreeStats {
                bytes: 0,
                files: 0,
                precise: true,
            };
            let mut paths = Vec::new();
            walk(&path, &mut stats, Some(&mut paths));
            DraftOrphans {
                paths,
                bytes: stats.bytes,
                files: stats.files,
                precise: stats.precise,
            }
        }
        Ok(None) => DraftOrphans {
            precise: true,
            ..DraftOrphans::default()
        },
        Err(()) => DraftOrphans {
            precise: false,
            ..DraftOrphans::default()
        },
    }
}

fn valid_received_media_id(media_id: &str) -> bool {
    !media_id.is_empty()
        && !media_id.contains("..")
        && !media_id.contains('/')
        && !media_id.contains('\\')
        && !media_id.chars().any(|c| c == '\0' || c.is_control())
}

/// Exact-name deletion for one expired media id under `received/`. The shell
/// has no MIME at expiry time, so it enumerates direct children and removes
/// only regular files named `received-{safe(media_id)}.<ext>` where `<ext>` is
/// in the shared `mime_extension` whitelist and the stem matches exactly.
/// Symlinks and non-regular files are never followed or removed; invalid ids,
/// missing directories and failed unlinks are silent no-ops. Returns the
/// number of files removed.
pub fn cleanup_received_media(data_dir: &Path, media_id: &str) -> u32 {
    if !valid_received_media_id(media_id) {
        return 0;
    }
    let dir = match validated_shell_dir(data_dir, RECEIVED_DIR) {
        Ok(Some(path)) => path,
        Ok(None) | Err(()) => return 0,
    };
    let stem = format!("received-{}", super::safe_media_component(media_id));
    let expected: HashSet<String> = super::received_extension_whitelist()
        .into_iter()
        .map(|extension| format!("{stem}.{extension}"))
        .collect();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let mut removed = 0u32;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.contains("..")
            || name.contains('/')
            || name.contains('\\')
            || name.chars().any(|c| c == '\0' || c.is_control())
        {
            continue;
        }
        if !expected.contains(&name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        if fs::remove_file(entry.path()).is_ok() {
            removed = removed.saturating_add(1);
        }
    }
    removed
}

pub fn clear_received(data_dir: &Path) -> ClearOutcome {
    let dir = match validated_shell_dir(data_dir, RECEIVED_DIR) {
        Ok(Some(path)) => path,
        Ok(None) => {
            return ClearOutcome {
                ok: true,
                ..ClearOutcome::default()
            };
        }
        Err(()) => return ClearOutcome::default(),
    };
    let active = active_received_files()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let mut outcome = ClearOutcome {
        ok: true,
        ..ClearOutcome::default()
    };
    clear_tree(&dir, &active, &mut outcome);
    outcome
}

fn clear_tree(dir: &Path, active: &HashSet<PathBuf>, outcome: &mut ClearOutcome) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            outcome.ok = false;
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            outcome.ok = false;
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            outcome.ok = false;
            continue;
        };
        if file_type.is_symlink() {
            // Never follow or delete a link.
            outcome.ok = false;
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            clear_tree(&path, active, outcome);
            let _ = fs::remove_dir(&path);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            outcome.ok = false;
            continue;
        };
        if active.contains(&canonical) {
            outcome.skipped_active += 1;
            continue;
        }
        let len = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        if fs::remove_file(&path).is_err() {
            outcome.ok = false;
            continue;
        }
        outcome.freed_bytes = outcome.freed_bytes.saturating_add(len);
        outcome.files += 1;
    }
}

/// Removes the startup-captured orphan drafts. Only manifest paths that still
/// resolve inside `drafts/` are deleted; surviving failures stay in the
/// manifest for the next attempt. Runtime drafts are never considered here.
pub fn clear_draft_orphans(data_dir: &Path, orphans: &mut DraftOrphans) -> ClearOutcome {
    let drafts = match validated_shell_dir(data_dir, DRAFTS_DIR) {
        Ok(Some(path)) => path,
        Ok(None) => {
            orphans.paths.clear();
            orphans.bytes = 0;
            orphans.files = 0;
            return ClearOutcome {
                ok: true,
                ..ClearOutcome::default()
            };
        }
        // No trustworthy drafts root: delete nothing and keep the manifest.
        Err(()) => return ClearOutcome::default(),
    };
    let mut outcome = ClearOutcome {
        ok: true,
        ..ClearOutcome::default()
    };
    let mut survivors = Vec::new();
    for path in orphans.paths.drain(..) {
        if !path.exists() {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            outcome.ok = false;
            survivors.push(path);
            continue;
        };
        if !canonical.starts_with(&drafts) || !canonical.is_file() {
            outcome.ok = false;
            survivors.push(path);
            continue;
        }
        let len = fs::metadata(&canonical).map(|meta| meta.len()).unwrap_or(0);
        if fs::remove_file(&canonical).is_err() {
            outcome.ok = false;
            survivors.push(path);
            continue;
        }
        outcome.freed_bytes = outcome.freed_bytes.saturating_add(len);
        outcome.files += 1;
    }
    orphans.paths = survivors;
    orphans.bytes = 0;
    orphans.files = 0;
    let mut stats = TreeStats {
        bytes: 0,
        files: 0,
        precise: true,
    };
    for path in &orphans.paths {
        match fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => {
                orphans.bytes = orphans.bytes.saturating_add(metadata.len());
                orphans.files += 1;
                stats.bytes = stats.bytes.saturating_add(metadata.len());
                stats.files += 1;
            }
            _ => {
                stats.precise = false;
            }
        }
    }
    orphans.precise = orphans.precise && stats.precise && outcome.ok;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("keel-ios-cache-{name}-{}", std::process::id()));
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
                fs::create_dir_all(parent).expect("parent");
            }
            let mut file = fs::File::create(&path).expect("file");
            file.write_all(bytes).expect("write");
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn received(root: &TestDir, name: &str, bytes: &[u8]) -> PathBuf {
        root.write(&format!("secure/media-tmp/shell/received/{name}"), bytes)
    }

    fn draft(root: &TestDir, name: &str, bytes: &[u8]) -> PathBuf {
        root.write(&format!("secure/media-tmp/shell/drafts/{name}"), bytes)
    }

    #[test]
    fn stats_separate_received_from_drafts() {
        let root = TestDir::new("measure");
        received(&root, "a.jpg", &[1, 2, 3]);
        draft(&root, "d.jpg", &[4; 5]);
        assert_eq!(
            measure_received(root.path()),
            TreeStats {
                bytes: 3,
                files: 1,
                precise: true
            }
        );
        assert_eq!(
            measure_drafts(root.path()),
            TreeStats {
                bytes: 5,
                files: 1,
                precise: true
            }
        );
    }

    #[test]
    fn clear_received_keeps_drafts_and_is_idempotent() {
        let root = TestDir::new("clear-received");
        received(&root, "a.jpg", &[1, 2, 3]);
        let kept = draft(&root, "d.jpg", &[4; 5]);
        let outcome = clear_received(root.path());
        assert_eq!(outcome.freed_bytes, 3);
        assert_eq!(outcome.files, 1);
        assert!(outcome.ok);
        assert!(kept.exists());
        assert_eq!(
            clear_received(root.path()),
            ClearOutcome {
                ok: true,
                ..ClearOutcome::default()
            }
        );
    }

    #[test]
    fn clear_received_skips_active_files() {
        let root = TestDir::new("clear-active");
        let active = received(&root, "active.jpg", &[1, 2, 3]);
        received(&root, "idle.jpg", &[4; 5]);
        mark_received_active(&active);
        let outcome = clear_received(root.path());
        assert_eq!(outcome.skipped_active, 1);
        assert_eq!(outcome.files, 1);
        assert!(active.exists());
        mark_received_idle(&active);
        let outcome = clear_received(root.path());
        assert_eq!(outcome.files, 1);
        assert!(!active.exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_received_dir_fails_closed() {
        let root = TestDir::new("symlink-received");
        let outside = TestDir::new("symlink-received-outside");
        let victim = outside.write("victim.jpg", &[7; 11]);
        fs::create_dir_all(root.path().join("secure/media-tmp/shell")).expect("shell");
        std::os::unix::fs::symlink(
            outside.path(),
            root.path().join("secure/media-tmp/shell/received"),
        )
        .expect("symlink");
        let stats = measure_received(root.path());
        assert_eq!(stats.bytes, 0);
        assert!(!stats.precise);
        assert!(!clear_received(root.path()).ok);
        assert!(victim.exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_shell_dir_fails_closed() {
        let root = TestDir::new("symlink-shell");
        let outside = TestDir::new("symlink-shell-outside");
        let victim = outside.write("received/victim.jpg", &[7; 11]);
        fs::create_dir_all(root.path().join("secure/media-tmp")).expect("media-tmp");
        std::os::unix::fs::symlink(outside.path(), root.path().join("secure/media-tmp/shell"))
            .expect("symlink");

        let stats = measure_received(root.path());
        assert_eq!(stats.bytes, 0);
        assert!(!stats.precise);
        assert!(!measure_drafts(root.path()).precise);
        assert!(!clear_received(root.path()).ok);
        assert!(victim.exists(), "the symlink target is untouched");
    }

    #[test]
    fn orphan_scan_only_captures_startup_files() {
        let root = TestDir::new("orphans");
        let leftover = draft(&root, "old.jpg", &[1, 2, 3]);
        let mut orphans = scan_draft_orphans(root.path());
        assert_eq!(orphans.files, 1);
        assert_eq!(orphans.bytes, 3);
        // macOS 上 /var 是指向 /private/var 的符号链接，扫描返回 canonical
        // 路径；两侧统一 canonicalize 后再比较。
        let expected = std::fs::canonicalize(&leftover).expect("canonical leftover");
        assert_eq!(orphans.paths, vec![expected]);
        assert!(orphans.precise);

        let runtime = draft(&root, "new.jpg", &[4; 5]);
        let outcome = clear_draft_orphans(root.path(), &mut orphans);
        assert_eq!(outcome.files, 1);
        assert!(!leftover.exists(), "the startup leftover goes");
        assert!(runtime.exists(), "a runtime draft is user data");
        assert!(orphans.paths.is_empty());
        assert_eq!(orphans.bytes, 0);
    }

    #[test]
    fn orphan_clear_tolerates_entries_deleted_externally() {
        let root = TestDir::new("orphans-gone");
        let leftover = draft(&root, "old.jpg", &[1, 2, 3]);
        let mut orphans = scan_draft_orphans(root.path());
        assert_eq!(orphans.files, 1);
        fs::remove_file(&leftover).expect("external delete");

        let outcome = clear_draft_orphans(root.path(), &mut orphans);
        assert!(outcome.ok, "a missing entry is success");
        assert_eq!(outcome.files, 0);
        assert!(orphans.paths.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn orphan_scan_skips_symlinks() {
        let root = TestDir::new("orphans-symlink");
        let outside = TestDir::new("orphans-symlink-outside");
        let victim = outside.write("victim.jpg", &[7; 11]);
        let drafts = root.path().join("secure/media-tmp/shell/drafts");
        fs::create_dir_all(&drafts).expect("drafts");
        std::os::unix::fs::symlink(&victim, drafts.join("link.jpg")).expect("symlink");
        let orphans = scan_draft_orphans(root.path());
        assert_eq!(orphans.files, 0);
        assert!(!orphans.precise);
        assert!(victim.exists());
    }

    #[test]
    fn cleanup_received_media_removes_only_exact_stem_and_whitelisted_extensions() {
        let root = TestDir::new("received-media");
        for name in [
            "received-media-1.jpg",
            "received-media-1.png",
            "received-media-1.webp",
            "received-media-1.m4a",
            "received-media-1.aac",
            "received-media-1.bin",
        ] {
            received(&root, name, &[1, 2, 3]);
        }
        let keep = [
            "received-media-2.jpg",     // different id
            "received-media-1.jpg.bak", // extra suffix
            "received-media-1.tar.jpg", // extra stem segment
            "received-media-1.mp4",     // extension outside whitelist
            "received-media-10.jpg",    // prefix collision: id + extra digit
        ];
        for name in keep {
            received(&root, name, &[4; 2]);
        }
        assert_eq!(cleanup_received_media(root.path(), "media-1"), 6);
        for name in keep {
            assert!(
                root.path()
                    .join("secure/media-tmp/shell/received")
                    .join(name)
                    .exists(),
                "{name} must not be touched"
            );
        }
        // Idempotent and missing entries are silent no-ops.
        assert_eq!(cleanup_received_media(root.path(), "media-1"), 0);
        assert_eq!(cleanup_received_media(root.path(), "missing"), 0);
        // abc vs abc2 exact stem collision.
        received(&root, "received-abc.jpg", &[1]);
        received(&root, "received-abc2.jpg", &[1]);
        assert_eq!(cleanup_received_media(root.path(), "abc"), 1);
        assert!(root
            .path()
            .join("secure/media-tmp/shell/received/received-abc2.jpg")
            .exists());
        // Invalid ids remove nothing.
        for id in ["", "..", "../media-1", "a/b", "a\\b", "a\0b", "a\nb"] {
            assert_eq!(cleanup_received_media(root.path(), id), 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_received_media_ignores_symlinks_and_directories() {
        let root = TestDir::new("received-media-symlink");
        let outside = TestDir::new("received-media-outside");
        let victim = outside.write("victim.jpg", &[7; 11]);
        received(&root, "received-media-1.jpg", &[1]);
        let received_dir = root.path().join("secure/media-tmp/shell/received");
        std::os::unix::fs::symlink(&victim, received_dir.join("received-media-1.png"))
            .expect("symlink");
        fs::create_dir(received_dir.join("received-media-1.webp")).expect("dir");
        assert_eq!(cleanup_received_media(root.path(), "media-1"), 1);
        assert!(victim.exists(), "symlink target untouched");
        assert!(!received_dir.join("received-media-1.jpg").exists());
        assert!(received_dir
            .join("received-media-1.png")
            .symlink_metadata()
            .is_ok());
        assert!(received_dir.join("received-media-1.webp").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_received_media_respects_received_root_symlink_fail_closed() {
        let root = TestDir::new("received-media-root-link");
        let outside = TestDir::new("received-media-root-outside");
        let victim = outside.write("received-media-1.jpg", &[7]);
        fs::create_dir_all(root.path().join("secure/media-tmp/shell")).expect("shell");
        std::os::unix::fs::symlink(
            outside.path(),
            root.path().join("secure/media-tmp/shell/received"),
        )
        .expect("symlink");
        assert_eq!(cleanup_received_media(root.path(), "media-1"), 0);
        assert!(victim.exists());
    }
}
