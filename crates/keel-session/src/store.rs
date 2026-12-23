//! Keystore file storage shared by the client shells.

use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use keel_core::keystore::MAX_KEYSTORE_BYTES;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Errors returned by [`FileStore`].
#[derive(Debug)]
pub enum StoreError {
    Io(std::io::Error),
    TooLarge,
    /// A keystore already occupies the path; creation never clobbers it.
    Exists,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "keystore storage error: {error}"),
            Self::TooLarge => f.write_str("keystore file is too large"),
            Self::Exists => f.write_str("keystore file already exists"),
        }
    }
}

impl std::error::Error for StoreError {}

/// Outcome of destroying the keystore file.
///
/// `Removed` and `Truncated` both leave no loadable vault behind; `Truncated`
/// means the zero-length placeholder is still on disk (for example because
/// unlinking failed or the fail-closed marker could not be written).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WipeOutcome {
    Removed,
    Truncated,
    Failed,
}

impl WipeOutcome {
    pub fn is_destroyed(self) -> bool {
        !matches!(self, Self::Failed)
    }
}

/// A single keystore file with atomic, owner-only writes.
#[derive(Clone, Debug)]
pub struct FileStore {
    path: PathBuf,
}

impl FileStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// True when a keystore that could hold a vault is on disk.
    ///
    /// A zero-length file is a creation claim interrupted by a crash; it is
    /// removed here and reported absent so it can never be mistaken for an
    /// initialized vault. Any error other than `NotFound` is reported, never
    /// treated as "absent".
    pub fn exists(&self) -> Result<bool, StoreError> {
        match std::fs::metadata(&self.path) {
            Ok(metadata) if metadata.len() == 0 => {
                let _ = std::fs::remove_file(&self.path);
                Ok(false)
            }
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(StoreError::Io(error)),
        }
    }

    /// Reads the file; `Ok(None)` means it does not exist yet. Files larger
    /// than the keystore limit are rejected before reading them into memory.
    /// A zero-length file is discarded and treated as absent.
    pub fn load(&self) -> Result<Option<Vec<u8>>, StoreError> {
        let metadata = match std::fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(StoreError::Io(error)),
        };
        if metadata.len() > MAX_KEYSTORE_BYTES as u64 {
            return Err(StoreError::TooLarge);
        }
        if metadata.len() == 0 {
            let _ = std::fs::remove_file(&self.path);
            return Ok(None);
        }
        std::fs::read(&self.path).map(Some).map_err(StoreError::Io)
    }

    /// Removes artifacts of an interrupted creation: temp siblings and a
    /// zero-length placeholder at the final path.
    pub fn cleanup_incomplete(&self) {
        self.remove_temp_files();
        let empty = std::fs::metadata(&self.path)
            .map(|metadata| metadata.len() == 0)
            .unwrap_or(false);
        if empty {
            let _ = std::fs::remove_file(&self.path);
            self.sync_parent();
        }
    }

    /// Publishes a new keystore without clobbering an existing one.
    ///
    /// The final name is claimed first with `create_new` (which fails
    /// atomically with [`StoreError::Exists`]), then the bytes are written to a
    /// 0600 temp file and renamed over the empty claim. This closes the race
    /// between two creators that both passed an earlier existence check.
    pub fn create(&self, bytes: &[u8]) -> Result<(), StoreError> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let claim = match options.open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(StoreError::Exists);
            }
            Err(error) => return Err(StoreError::Io(error)),
        };
        if let Err(error) = claim.sync_all() {
            // The claim never reached disk; remove it so a retry can claim the
            // name and a restart cannot see it as a valid keystore.
            drop(claim);
            self.remove_claim();
            return Err(StoreError::Io(error));
        }
        drop(claim);
        match self.write_and_rename(bytes) {
            Ok(()) => {
                self.sync_parent();
                Ok(())
            }
            Err(error) => {
                self.remove_claim();
                Err(StoreError::Io(error))
            }
        }
    }

    /// Atomically replaces an existing keystore (password change, duress).
    pub fn replace(&self, bytes: &[u8]) -> Result<(), StoreError> {
        self.write_and_rename(bytes).map_err(StoreError::Io)?;
        // The rename already committed; a failed directory fsync only weakens
        // crash durability, so it is best effort.
        self.sync_parent();
        Ok(())
    }

    /// Writes through a unique same-directory temp file, fsync, and rename, so
    /// a crash never leaves a half-written keystore behind.
    fn write_and_rename(&self, bytes: &[u8]) -> std::io::Result<()> {
        let tmp = self.temp_path();
        let result = (|| -> std::io::Result<()> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }

    /// Drops an empty claim left by a failed [`Self::create`] so a retry can
    /// claim the name again.
    fn remove_claim(&self) {
        let empty = std::fs::metadata(&self.path)
            .map(|metadata| metadata.len() == 0)
            .unwrap_or(false);
        if empty {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// Destroys the keystore file and any temp siblings.
    ///
    /// The file is truncated and fsynced before the unlink so a crash between
    /// the two steps leaves a zero-length placeholder that every reader treats
    /// as absent. `Removed` and `Truncated` both mean the old vault can no
    /// longer load; `Truncated` keeps the synced placeholder on disk.
    pub fn wipe(&self) -> WipeOutcome {
        let truncated = self.truncate_and_sync();
        let outcome = match std::fs::remove_file(&self.path) {
            Ok(()) => WipeOutcome::Removed,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => WipeOutcome::Removed,
            Err(_) if truncated => WipeOutcome::Truncated,
            Err(_) => WipeOutcome::Failed,
        };
        self.remove_temp_files();
        if outcome.is_destroyed() {
            self.sync_parent();
        }
        outcome
    }

    /// Destroys the keystore content but keeps a synced zero-length placeholder
    /// when truncation works, so startup residual cleanup can recognize the
    /// destroyed keystore even without a wipe marker.
    pub fn wipe_keeping_placeholder(&self) -> WipeOutcome {
        let existed_regular = std::fs::symlink_metadata(&self.path)
            .map(|metadata| metadata.file_type().is_file())
            .unwrap_or(false);
        if self.truncate_and_sync() {
            self.remove_temp_files();
            self.sync_parent();
            return WipeOutcome::Truncated;
        }
        let removed = match std::fs::remove_file(&self.path) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        };
        if !removed {
            self.remove_temp_files();
            return WipeOutcome::Failed;
        }
        let outcome = if existed_regular && self.create_zero_length_placeholder() {
            WipeOutcome::Truncated
        } else {
            WipeOutcome::Removed
        };
        self.remove_temp_files();
        self.sync_parent();
        outcome
    }

    fn create_zero_length_placeholder(&self) -> bool {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&self.path) {
            Ok(file) => file.sync_all().is_ok(),
            Err(_) => false,
        }
    }

    fn truncate_and_sync(&self) -> bool {
        let regular = std::fs::symlink_metadata(&self.path)
            .map(|metadata| metadata.file_type().is_file())
            .unwrap_or(false);
        if !regular {
            return false;
        }
        std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&self.path)
            .and_then(|file| file.sync_all())
            .is_ok()
    }

    /// A persistent fail-closed marker beside the keystore.
    ///
    /// Written before a duress wipe touches any credential; while it exists a
    /// restart must not treat the keystore as loadable even if the file
    /// deletion failed. A stat error other than `NotFound` is treated as
    /// "marker present" so a transient failure cannot fall back to a normal
    /// load.
    pub fn wipe_pending(&self) -> bool {
        match std::fs::metadata(self.wipe_marker_path()) {
            Ok(_) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(_) => true,
        }
    }

    /// Creates the marker and fsyncs it before the erase proceeds. An existing
    /// marker counts as already written.
    pub fn mark_wipe_pending(&self) -> Result<(), StoreError> {
        let path = self.wipe_marker_path();
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = match options.open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(()),
            Err(error) => return Err(StoreError::Io(error)),
        };
        file.write_all(b"wipe").map_err(StoreError::Io)?;
        file.sync_all().map_err(StoreError::Io)?;
        drop(file);
        self.sync_parent();
        Ok(())
    }

    /// Clears the marker after the keystore is gone or a new one is published.
    pub fn clear_wipe_marker(&self) {
        if std::fs::remove_file(self.wipe_marker_path()).is_ok() {
            self.sync_parent();
        }
    }

    fn wipe_marker_path(&self) -> PathBuf {
        let name = self
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let marker = format!("{name}.wipe-pending");
        match self.path.parent() {
            Some(parent) => parent.join(marker),
            None => PathBuf::from(marker),
        }
    }

    fn temp_path(&self) -> PathBuf {
        let name = self
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let tmp = format!(
            "{name}.tmp.{}.{}",
            std::process::id(),
            TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        match self.path.parent() {
            Some(parent) => parent.join(tmp),
            None => PathBuf::from(tmp),
        }
    }

    /// Removes temp siblings left behind by an interrupted write.
    ///
    /// A temp name carries the process id and a counter, so there is no known
    /// path to delete directly: leftovers are only discoverable by listing the
    /// parent directory. If that listing fails, crash leftovers stay behind;
    /// an accepted limitation.
    fn remove_temp_files(&self) {
        let Some(parent) = self.path.parent() else {
            return;
        };
        let Some(name) = self
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
        else {
            return;
        };
        let prefix = format!("{name}.tmp");
        let Ok(entries) = std::fs::read_dir(parent) else {
            return;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if file_name.starts_with(&prefix) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    fn sync_parent(&self) {
        #[cfg(unix)]
        if let Some(parent) = self.path.parent()
            && let Ok(dir) = std::fs::File::open(parent)
        {
            let _ = dir.sync_all();
        }
    }
}
