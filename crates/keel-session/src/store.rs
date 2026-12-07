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
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "keystore storage error: {error}"),
            Self::TooLarge => f.write_str("keystore file is too large"),
        }
    }
}

impl std::error::Error for StoreError {}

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

    pub fn exists(&self) -> bool {
        self.path.exists()
    }

    /// Reads the file; `Ok(None)` means it does not exist yet. Files larger
    /// than the keystore limit are rejected before reading them into memory.
    pub fn load(&self) -> Result<Option<Vec<u8>>, StoreError> {
        let metadata = match std::fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(StoreError::Io(error)),
        };
        if metadata.len() > MAX_KEYSTORE_BYTES as u64 {
            return Err(StoreError::TooLarge);
        }
        std::fs::read(&self.path).map(Some).map_err(StoreError::Io)
    }

    /// Writes through a unique same-directory temp file, fsync, and rename, so
    /// a crash never leaves a half-written keystore behind.
    pub fn save(&self, bytes: &[u8]) -> Result<(), StoreError> {
        let tmp = self.temp_path();
        let result = (|| -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return result.map_err(StoreError::Io);
        }
        // The rename already committed; a failed directory fsync only weakens
        // crash durability, so it is best effort.
        self.sync_parent();
        Ok(())
    }

    /// Removes the file and any temp siblings; returns false if the keystore
    /// is still reachable afterwards. A file that cannot be deleted is
    /// truncated and fsynced first so a restart can never treat it as valid.
    pub fn wipe(&self) -> bool {
        let removed = match std::fs::remove_file(&self.path) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => {
                let truncated = std::fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&self.path)
                    .and_then(|file| file.sync_all())
                    .is_ok();
                if !truncated {
                    return false;
                }
                let _ = std::fs::remove_file(&self.path);
                !self.path.exists()
            }
        };
        self.remove_temp_files();
        if removed {
            self.sync_parent();
        }
        removed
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
