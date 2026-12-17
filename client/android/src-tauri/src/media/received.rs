//! Shell-side received display-copy cleanup for expired media.
//!
//! Files live directly under `<dataDir>/media-tmp/shell/received` and are
//! named deterministically from the media id and MIME type. The kernel event
//! carries ids only (no MIME), so cleanup matches the exact stem against the
//! same extension whitelist `mime_extension` uses.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock, Weak};

use keel_session::StorageGate;

/// MIME-to-extension table shared by `mime_extension`, `received_file_name`
/// and the expiry cleanup whitelist. Adding a MIME here automatically adds its
/// extension to cleanup.
pub(crate) const MIME_EXTENSIONS: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("audio/mp4", "m4a"),
    ("audio/aac", "aac"),
];

/// Fallback extension for any MIME outside [`MIME_EXTENSIONS`].
pub(crate) const RECEIVED_FALLBACK_EXTENSION: &str = "bin";

pub(crate) fn mime_extension(mime: &str) -> &'static str {
    MIME_EXTENSIONS
        .iter()
        .find(|(known, _)| *known == mime)
        .map(|(_, extension)| *extension)
        .unwrap_or(RECEIVED_FALLBACK_EXTENSION)
}

/// Every extension a received file can carry, derived from the single MIME
/// mapping above plus the fallback. Order is not significant.
pub(crate) fn received_extension_whitelist() -> Vec<&'static str> {
    let mut extensions: Vec<&'static str> =
        MIME_EXTENSIONS.iter().map(|(_, ext)| *ext).collect();
    if !extensions.contains(&RECEIVED_FALLBACK_EXTENSION) {
        extensions.push(RECEIVED_FALLBACK_EXTENSION);
    }
    extensions
}

/// The filename-safe stem mapping (`ASCII alnum`, `-`, `_` retained; anything
/// else replaced with `_`). Shared by adoption and expiry cleanup.
pub(crate) fn sanitize_media_id(media_id: &str) -> String {
    media_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                character
            } else {
                '_'
            }
        })
        .collect()
}

/// Rejects ids that must never participate in path construction: empty ids,
/// `.`/`..` components, any `..` sequence, path separators and control/NUL
/// characters.
pub(crate) fn safe_media_id(media_id: &str) -> Option<String> {
    if media_id.is_empty()
        || media_id == "."
        || media_id.contains("..")
        || media_id
            .chars()
            .any(|character| character == '/' || character == '\\' || character.is_control())
    {
        return None;
    }
    Some(sanitize_media_id(media_id))
}

/// Deterministic received filename. Callers that must reject unsafe ids
/// validate with [`safe_media_id`] first.
pub(crate) fn received_file_name(media_id: &str, mime: &str) -> String {
    format!(
        "received-{}.{}",
        sanitize_media_id(media_id),
        mime_extension(mime)
    )
}

type ReceivedLock = Arc<Mutex<()>>;

static RECEIVED_LOCKS: OnceLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();

fn received_locks() -> &'static Mutex<HashMap<String, Weak<Mutex<()>>>> {
    RECEIVED_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Per-media mutex shared by adoption and expiry cleanup. The map lock is
/// only held for the lookup/insert; file IO never happens under it.
pub(crate) fn received_lock(media_id: &str) -> ReceivedLock {
    let mut locks = received_locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(existing) = locks.get(media_id).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(media_id.to_owned(), Arc::downgrade(&lock));
    if locks.len() > 128 {
        locks.retain(|_, weak| weak.strong_count() > 0);
    }
    lock
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ReceivedCleanupOutcome {
    pub removed: u32,
    pub failed: u32,
    pub skipped: u32,
}

/// Removes the received display copy for each media id under its per-media
/// lock and the storage read fence. A moved epoch skips the id (lock/startup
/// full cleanup owns the old generation); missing files and missing
/// directories are success. Failures are counted, never thrown, and no path,
/// filename or media id is logged.
pub(crate) fn cleanup_received_media_ids(
    received_dir: &Path,
    gate: &Arc<StorageGate>,
    expected_epoch: u64,
    media_ids: &[String],
) -> ReceivedCleanupOutcome {
    let mut outcome = ReceivedCleanupOutcome::default();
    let extensions = received_extension_whitelist();
    let mut seen: HashSet<&str> = HashSet::new();
    for media_id in media_ids {
        if !seen.insert(media_id.as_str()) {
            continue;
        }
        let Some(safe_id) = safe_media_id(media_id) else {
            outcome.skipped += 1;
            continue;
        };
        let candidates: HashSet<String> = extensions
            .iter()
            .map(|extension| format!("received-{safe_id}.{extension}"))
            .collect();

        let lock = received_lock(media_id);
        let _received_guard = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let guard = match gate.read() {
            Ok(guard) => guard,
            Err(_) => {
                outcome.skipped += 1;
                continue;
            }
        };
        if guard.check_epoch(expected_epoch).is_err() {
            outcome.skipped += 1;
            drop(guard);
            continue;
        }

        // Risk: path-based symlink_metadata/read_dir can race a directory swap
        // by a same-uid actor; the per-media lock, exact allowlisted names and
        // per-entry symlink rejection keep cleanup confined to regular files.
        let metadata = match std::fs::symlink_metadata(received_dir) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                outcome.failed += 1;
                drop(guard);
                continue;
            }
        };
        // Never follow a symlink at the directory itself either.
        if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
            outcome.skipped += 1;
            drop(guard);
            continue;
        }

        let entries = match std::fs::read_dir(received_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                outcome.failed += 1;
                drop(guard);
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                outcome.failed += 1;
                continue;
            };
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            if !candidates.contains(file_name) {
                continue;
            }
            match entry.file_type() {
                Ok(kind) if kind.is_file() && !kind.is_symlink() => {}
                Ok(_) => continue,
                Err(_) => {
                    outcome.failed += 1;
                    continue;
                }
            }
            match std::fs::remove_file(entry.path()) {
                Ok(()) => outcome.removed += 1,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => outcome.failed += 1,
            }
        }
        drop(guard);
        drop(_received_guard);
    }
    outcome
}

struct CleanupJob {
    received_dir: PathBuf,
    gate: Arc<StorageGate>,
    expected_epoch: u64,
    media_ids: Vec<String>,
}

static CLEANUP_TX: OnceLock<mpsc::Sender<CleanupJob>> = OnceLock::new();

fn cleanup_sender() -> Option<&'static mpsc::Sender<CleanupJob>> {
    CLEANUP_TX.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<CleanupJob>();
        let _ = std::thread::Builder::new()
            .name("keel-received-cleanup".into())
            .spawn(move || {
                while let Ok(job) = receiver.recv() {
                    let outcome = cleanup_received_media_ids(
                        &job.received_dir,
                        &job.gate,
                        job.expected_epoch,
                        &job.media_ids,
                    );
                    if outcome.failed > 0 || outcome.skipped > 0 {
                        // Counts and stage only: never paths, names or media ids.
                        crate::scanner::log_event(&format!(
                            "media.received_cleanup removed={} failed={} skipped={}",
                            outcome.removed, outcome.failed, outcome.skipped
                        ));
                    }
                }
            });
        sender
    });
    CLEANUP_TX.get()
}

/// Queues expiry cleanup without blocking the event callback. A closed queue
/// or failed thread spawn drops the ids; startup/lock/logout full cleanup
/// remains the fallback.
pub(crate) fn enqueue_received_cleanup(
    received_dir: PathBuf,
    gate: Arc<StorageGate>,
    expected_epoch: u64,
    media_ids: Vec<String>,
) {
    if media_ids.is_empty() {
        return;
    }
    if let Some(sender) = cleanup_sender() {
        let _ = sender.send(CleanupJob {
            received_dir,
            gate,
            expected_epoch,
            media_ids,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn epoch_of(gate: &Arc<StorageGate>) -> u64 {
        crate::media::capture_storage_epoch(gate).expect("epoch")
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-received-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn extension_whitelist_matches_mime_extension_values() {
        let expected: HashSet<&str> = ["jpg", "png", "webp", "m4a", "aac", "bin"]
            .into_iter()
            .collect();
        let actual: HashSet<&str> = received_extension_whitelist().into_iter().collect();
        assert_eq!(actual, expected);
        let mapped: HashSet<&str> = MIME_EXTENSIONS.iter().map(|(_, ext)| *ext).collect();
        let mut with_fallback = mapped;
        with_fallback.insert(RECEIVED_FALLBACK_EXTENSION);
        assert_eq!(actual, with_fallback);
        let observed: HashSet<&str> = [
            "image/jpeg",
            "image/png",
            "image/webp",
            "audio/mp4",
            "audio/aac",
            "application/octet-stream",
        ]
        .into_iter()
        .map(mime_extension)
        .collect();
        assert_eq!(observed, expected);
        assert_eq!(mime_extension("audio/aac"), "aac");
        assert_eq!(mime_extension("application/unknown"), "bin");
    }

    #[test]
    fn unsafe_media_ids_are_rejected_and_safe_mapping_matches_filenames() {
        for bad in ["", ".", "..", "../x", "a..b", "a/b", "a\\b", "a\0b", "a\nb"] {
            assert!(safe_media_id(bad).is_none(), "must reject {bad:?}");
        }
        assert_eq!(safe_media_id("abc-12_3").as_deref(), Some("abc-12_3"));
        assert_eq!(
            received_file_name("abc-12_3", "image/jpeg"),
            "received-abc-12_3.jpg"
        );
        assert_eq!(
            safe_media_id("x y").as_deref(),
            Some("x_y"),
            "mapping is shared with received_file_name"
        );
        assert_eq!(received_file_name("../x y", "audio/mp4"), "received-___x_y.m4a");
    }

    #[test]
    fn cleanup_matches_exact_stem_whitelist_and_skips_links() {
        let root = temp_dir("exact");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let files = [
            "received-abc.jpg",
            "received-abc.aac",
            "received-abc.bin",
            "received-abc2.jpg",
            "received-abc.jpg.tmp",
            "received-abc.txt",
        ];
        for name in files {
            std::fs::write(received.join(name), b"x").unwrap();
        }
        let outside = root.join("outside.png");
        std::fs::write(&outside, b"keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, received.join("received-abc.png")).unwrap();
        std::fs::create_dir(received.join("received-abc.m4a")).unwrap();

        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = epoch_of(&gate);
        let outcome = cleanup_received_media_ids(&received, &gate, epoch, &["abc".into()]);
        assert_eq!(outcome.removed, 3);
        assert!(!received.join("received-abc.jpg").exists());
        assert!(!received.join("received-abc.aac").exists());
        assert!(!received.join("received-abc.bin").exists());
        assert!(received.join("received-abc2.jpg").exists());
        assert!(received.join("received-abc.jpg.tmp").exists());
        assert!(received.join("received-abc.txt").exists());
        assert!(received.join("received-abc.m4a").is_dir());
        #[cfg(unix)]
        {
            assert!(received.join("received-abc.png").symlink_metadata().is_ok());
            assert!(outside.exists(), "symlink target must never be followed");
        }
        // Idempotent, and unsafe ids do nothing.
        let again = cleanup_received_media_ids(&received, &gate, epoch, &["abc".into()]);
        assert_eq!(again.removed, 0);
        let unsafe_ids = vec!["../x".to_string(), "a/b".to_string(), "a\0b".to_string()];
        let ignored = cleanup_received_media_ids(&received, &gate, epoch, &unsafe_ids);
        assert_eq!(ignored.removed, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_ignores_missing_and_skips_non_directory_or_symlink_dir() {
        let root = temp_dir("missing");
        let received = root.join("received");
        let gate = Arc::new(StorageGate::new(root.clone()));
        let outcome = cleanup_received_media_ids(
            &received,
            &gate,
            epoch_of(&gate),
            &["abc".into()],
        );
        assert_eq!(outcome, ReceivedCleanupOutcome::default());

        // A regular file at the received path is not a directory: skip safely.
        std::fs::write(&received, b"not a dir").unwrap();
        let outcome =
            cleanup_received_media_ids(&received, &gate, epoch_of(&gate), &["abc".into()]);
        assert_eq!(outcome.removed, 0);
        assert_eq!(outcome.failed, 0);
        #[cfg(unix)]
        {
            // A symlink at the received path is skipped, never followed.
            let real = root.join("real-received");
            std::fs::create_dir_all(&real).unwrap();
            std::fs::write(real.join("received-abc.jpg"), b"keep").unwrap();
            let link = root.join("link-received");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            let outcome =
                cleanup_received_media_ids(&link, &gate, epoch_of(&gate), &["abc".into()]);
            assert_eq!(outcome.removed, 0);
            assert_eq!(outcome.failed, 0);
            assert!(real.join("received-abc.jpg").exists());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_skips_when_the_epoch_moved() {
        let root = temp_dir("epoch");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        std::fs::write(received.join("received-abc.jpg"), b"x").unwrap();
        let gate = Arc::new(StorageGate::new(root.clone()));
        let expected = epoch_of(&gate);
        {
            let lease = gate.maintenance_lease().unwrap();
            lease.bump_epoch();
        }
        let outcome = cleanup_received_media_ids(&received, &gate, expected, &["abc".into()]);
        assert_eq!(outcome.removed, 0);
        assert!(received.join("received-abc.jpg").exists());
        let outcome =
            cleanup_received_media_ids(&received, &gate, epoch_of(&gate), &["abc".into()]);
        assert_eq!(outcome.removed, 1);
        assert!(!received.join("received-abc.jpg").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn per_media_lock_serializes_adopt_and_cleanup_orders() {
        let root = temp_dir("lock-order");
        let received = root.join("received");
        std::fs::create_dir_all(&received).unwrap();
        let gate = Arc::new(StorageGate::new(root.clone()));
        let epoch = epoch_of(&gate);

        // Adopt first: cleanup waits for the lock, then removes the landed file.
        let lock = received_lock("abc");
        let guard = lock.lock().unwrap();
        std::fs::write(received.join("received-abc.jpg"), b"adopted").unwrap();
        let received_thread = received.clone();
        let gate_thread = Arc::clone(&gate);
        let worker = std::thread::spawn(move || {
            cleanup_received_media_ids(&received_thread, &gate_thread, epoch, &["abc".into()])
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        drop(guard);
        let outcome = worker.join().unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!received.join("received-abc.jpg").exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
