use std::path::Path;

use keel_platform::{PlatformError, PlatformErrorCode};

/// Subdirectory of the app data root that holds the keystore.
pub const SECURE_DIR: &str = "secure";

fn internal() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

/// Creates the app data root. Missing parents are created too; an existing
/// directory must not be reported as a failure.
pub fn ensure_data_dir(data_dir: &Path) -> Result<(), PlatformError> {
    imp::ensure_dir(data_dir, false)
}

/// Creates `<data_dir>/secure` with `NSFileProtectionComplete` and the backup
/// exclusion bit on iOS. The protection is applied to the directory itself,
/// not to the data root. Existing directories are re-tagged, never rejected.
pub fn ensure_secure_dir(data_dir: &Path) -> Result<(), PlatformError> {
    imp::ensure_dir(&data_dir.join(SECURE_DIR), true)
}

/// Tags one file with `NSFileProtectionComplete`. Directory attributes apply
/// only to files created after they are set, so every media file a shell
/// command creates is tagged explicitly.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn set_file_protection_complete(path: &Path) -> Result<(), PlatformError> {
    imp::protect_file(path)
}

/// Tags one shell-owned file with `NSFileProtectionComplete` and excludes it
/// from iCloud backup. Used for the session-invalidation marker and its temp
/// file before publishing.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn set_file_protection_complete_and_exclude_backup(
    path: &Path,
) -> Result<(), PlatformError> {
    imp::protect_and_exclude_file(path)
}

/// Host builds (unit tests) only create the directory; the iOS-specific
/// attributes are compiled out.
#[cfg(not(target_os = "ios"))]
mod imp {
    use std::path::Path;

    use keel_platform::PlatformError;

    use super::internal;

    pub(super) fn ensure_dir(dir: &Path, _protect: bool) -> Result<(), PlatformError> {
        std::fs::create_dir_all(dir).map_err(|_| internal())
    }

    #[allow(dead_code)]
    pub(super) fn protect_file(_path: &Path) -> Result<(), PlatformError> {
        Ok(())
    }

    #[allow(dead_code)]
    pub(super) fn protect_and_exclude_file(_path: &Path) -> Result<(), PlatformError> {
        Ok(())
    }
}

/// Creates the directory through `NSFileManager` so the file-protection class
/// and backup exclusion can be set in the same pass.
#[cfg(target_os = "ios")]
mod imp {
    use std::path::Path;

    use keel_platform::PlatformError;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{
        NSDictionary, NSFileAttributeKey, NSFileManager, NSFileProtectionComplete,
        NSFileProtectionKey, NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL,
    };

    use super::internal;

    pub(super) fn ensure_dir(dir: &Path, protect: bool) -> Result<(), PlatformError> {
        let path = NSString::from_str(&dir.to_string_lossy());
        let manager = NSFileManager::defaultManager();
        if protect {
            let attributes = protection_attributes();
            // SAFETY: `path` is a valid NSString and `attributes` is a valid
            // file-attribute dictionary; the API contract matches the binding.
            unsafe {
                manager
                    .createDirectoryAtPath_withIntermediateDirectories_attributes_error(
                        &path,
                        true,
                        Some(&attributes),
                    )
                    .map_err(|_| internal())?;
            }
            // `createDirectory...` leaves an already-existing directory
            // untouched, so tag it explicitly to cover restarts and upgrades.
            // Note: directory attributes only apply to files created after
            // this (new files inherit the class); they do not retroactively
            // re-tag existing files. A future data migration must call
            // `setAttributes` on each existing file individually.
            // SAFETY: same contracts as above.
            unsafe {
                manager
                    .setAttributes_ofItemAtPath_error(&attributes, &path)
                    .map_err(|_| internal())?;
            }
            exclude_from_backup(&path)?;
        } else {
            // SAFETY: `path` is a valid NSString; no attribute dictionary is
            // needed to create the data root.
            unsafe {
                manager
                    .createDirectoryAtPath_withIntermediateDirectories_attributes_error(
                        &path, true, None,
                    )
                    .map_err(|_| internal())?;
            }
        }
        Ok(())
    }

    fn protection_attributes() -> Retained<NSDictionary<NSFileAttributeKey, AnyObject>> {
        // SAFETY: these are framework-provided immutable static strings.
        let value: &AnyObject = unsafe { NSFileProtectionComplete };
        let key: &NSFileAttributeKey = unsafe { NSFileProtectionKey };
        NSDictionary::from_slices(&[key], &[value])
    }

    pub(super) fn protect_file(path: &Path) -> Result<(), PlatformError> {
        let text = NSString::from_str(&path.to_string_lossy());
        let attributes = protection_attributes();
        // SAFETY: the path names a file the shell just created and the
        // attributes are the same framework constants used for directories.
        unsafe {
            NSFileManager::defaultManager()
                .setAttributes_ofItemAtPath_error(&attributes, &text)
                .map_err(|_| internal())
        }
    }

    pub(super) fn protect_and_exclude_file(path: &Path) -> Result<(), PlatformError> {
        protect_file(path)?;
        let text = NSString::from_str(&path.to_string_lossy());
        exclude_from_backup(&text)
    }

    fn exclude_from_backup(path: &NSString) -> Result<(), PlatformError> {
        let url = NSURL::fileURLWithPath(path);
        let excluded = NSNumber::numberWithBool(true);
        let value: &AnyObject = &excluded;
        // SAFETY: `NSURLIsExcludedFromBackupKey` expects an NSNumber boolean and
        // the URL points at the directory that was just created.
        unsafe {
            url.setResourceValue_forKey_error(Some(value), NSURLIsExcludedFromBackupKey)
                .map_err(|_| internal())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("keel-ios-storage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ensure_data_dir_accepts_an_existing_directory() {
        let dir = temp_dir("existing");
        assert!(ensure_data_dir(&dir).is_ok(), "first call must succeed");
        assert!(
            ensure_data_dir(&dir).is_ok(),
            "an existing directory must not fail"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_file_protection_helper_is_a_no_op() {
        let dir = temp_dir("protect-exclude");
        let path = dir.join("marker.tmp");
        std::fs::write(&path, b"{}").unwrap();
        assert!(set_file_protection_complete_and_exclude_backup(&path).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_data_dir_creates_missing_parents() {
        let root = temp_dir("missing-parents");
        let nested = root.join("a").join("b");
        assert!(ensure_data_dir(&nested).is_ok());
        assert!(nested.is_dir());
        let _ = std::fs::remove_dir_all(&root);
    }
}
