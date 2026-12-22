//! Persistent terminal-session invalidation marker (4401/4403/4409).
//!
//! The marker is a small, strict JSON object stored under `secure/` with the
//! same file protection and backup exclusion as the keystore. Its presence is
//! authoritative for the shell gate: missing means not invalidated; any other
//! shape (valid, corrupt, unreadable, unknown version, invalid close code,
//! symlink or directory) fails closed as invalidated.

use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};

use crate::storage::SECURE_DIR;

pub(crate) const SESSION_INVALIDATION_MARKER_FILE: &str = "session-invalidated.v1.json";
pub(crate) const SESSION_INVALIDATION_CLOSE_CODES: [u16; 3] = [4401, 4403, 4409];
pub(crate) const SESSION_INVALIDATION_TEMP_PREFIX: &str = ".session-invalidated-";
const MAX_MARKER_BYTES: usize = 4096;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SessionInvalidationMarker {
    pub(crate) version: u8,
    pub(crate) account_tag: Option<String>,
    pub(crate) close_code: u16,
}

impl SessionInvalidationMarker {
    pub(crate) fn new(account_tag: Option<String>, close_code: u16) -> Self {
        Self {
            version: 1,
            account_tag,
            close_code,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SessionInvalidationMarkerState {
    Missing,
    Valid(SessionInvalidationMarker),
    Corrupt,
}

impl SessionInvalidationMarkerState {
    pub(crate) fn is_active(&self) -> bool {
        !matches!(self, Self::Missing)
    }

    pub(crate) fn effective_close_code(&self) -> u16 {
        match self {
            Self::Valid(marker) => marker.close_code,
            Self::Missing | Self::Corrupt => 4401,
        }
    }
}

pub(crate) fn is_session_invalidation_close_code(code: u16) -> bool {
    SESSION_INVALIDATION_CLOSE_CODES.contains(&code)
}

pub(crate) fn marker_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(SECURE_DIR)
        .join(SESSION_INVALIDATION_MARKER_FILE)
}

pub(crate) fn session_invalidation_active_at(path: &Path) -> bool {
    read_session_invalidation_marker_at(path).is_active()
}

pub(crate) fn read_session_invalidation_marker_at(
    path: &Path,
) -> SessionInvalidationMarkerState {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            SessionInvalidationMarkerState::Missing
        }
        Err(_) => SessionInvalidationMarkerState::Corrupt,
        Ok(metadata) if !metadata.file_type().is_file() => {
            SessionInvalidationMarkerState::Corrupt
        }
        Ok(_) => match std::fs::read(path) {
            Ok(bytes) => parse_session_invalidation_marker(&bytes)
                .map(SessionInvalidationMarkerState::Valid)
                .unwrap_or(SessionInvalidationMarkerState::Corrupt),
            Err(_) => SessionInvalidationMarkerState::Corrupt,
        },
    }
}

#[derive(Debug)]
struct RawMarker {
    version: u8,
    account_tag: Option<String>,
    close_code: u16,
}

fn valid_account_tag(tag: &str) -> bool {
    tag.len() == 64
        && tag
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

impl<'de> Deserialize<'de> for RawMarker {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct RawMarkerVisitor;

        impl<'de> Visitor<'de> for RawMarkerVisitor {
            type Value = RawMarker;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a strict session invalidation marker object")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut version: Option<u8> = None;
                let mut account_tag: Option<Option<String>> = None;
                let mut close_code: Option<u16> = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "version" => {
                            if version.is_some() {
                                return Err(de::Error::duplicate_field("version"));
                            }
                            version = Some(map.next_value::<u8>()?);
                        }
                        "accountTag" => {
                            if account_tag.is_some() {
                                return Err(de::Error::duplicate_field("accountTag"));
                            }
                            let value = map.next_value::<serde_json::Value>()?;
                            let parsed = match value {
                                serde_json::Value::Null => None,
                                serde_json::Value::String(tag) if valid_account_tag(&tag) => {
                                    Some(tag)
                                }
                                _ => return Err(de::Error::custom("invalid accountTag")),
                            };
                            account_tag = Some(parsed);
                        }
                        "closeCode" => {
                            if close_code.is_some() {
                                return Err(de::Error::duplicate_field("closeCode"));
                            }
                            close_code = Some(map.next_value::<u16>()?);
                        }
                        _ => {
                            return Err(de::Error::unknown_field(
                                &key,
                                &["version", "accountTag", "closeCode"],
                            ));
                        }
                    }
                }
                let version = version.ok_or_else(|| de::Error::missing_field("version"))?;
                let account_tag =
                    account_tag.ok_or_else(|| de::Error::missing_field("accountTag"))?;
                let close_code = close_code.ok_or_else(|| de::Error::missing_field("closeCode"))?;
                Ok(RawMarker {
                    version,
                    account_tag,
                    close_code,
                })
            }
        }

        deserializer.deserialize_map(RawMarkerVisitor)
    }
}

pub(crate) fn parse_session_invalidation_marker(
    bytes: &[u8],
) -> Option<SessionInvalidationMarker> {
    if bytes.is_empty() || bytes.len() > MAX_MARKER_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return None;
    }
    // The schema never needs escapes; rejecting them keeps the parser strict
    // and the on-disk form canonical.
    if trimmed.contains('\\') {
        return None;
    }
    let raw: RawMarker = serde_json::from_str(trimmed).ok()?;
    if raw.version != 1 || !is_session_invalidation_close_code(raw.close_code) {
        return None;
    }
    Some(SessionInvalidationMarker {
        version: raw.version,
        account_tag: raw.account_tag,
        close_code: raw.close_code,
    })
}

pub(crate) fn serialize_session_invalidation_marker(marker: &SessionInvalidationMarker) -> Vec<u8> {
    let tag = match &marker.account_tag {
        Some(tag) => format!("\"{tag}\""),
        None => "null".to_owned(),
    };
    format!(
        "{{\"version\":{},\"accountTag\":{tag},\"closeCode\":{}}}",
        marker.version, marker.close_code
    )
    .into_bytes()
}

fn next_temp_path(parent: &Path) -> PathBuf {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::SeqCst);
    parent.join(format!(
        "{SESSION_INVALIDATION_TEMP_PREFIX}{}-{seq}.tmp",
        std::process::id()
    ))
}

fn fsync_parent_dir(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return true;
    };
    #[cfg(unix)]
    {
        match std::fs::File::open(parent) {
            Ok(dir) => dir.sync_all().is_ok(),
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        true
    }
}

pub(crate) fn write_session_invalidation_marker_at(
    path: &Path,
    marker: &SessionInvalidationMarker,
) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    let bytes = serialize_session_invalidation_marker(marker);
    let mut tmp = next_temp_path(parent);
    let mut file = {
        let mut opened = None;
        for _ in 0..8 {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&tmp) {
                Ok(file) => {
                    opened = Some(file);
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    tmp = next_temp_path(parent);
                }
                Err(_) => break,
            }
        }
        let Some(file) = opened else {
            return false;
        };
        file
    };
    if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
        drop(file);
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    drop(file);
    if crate::storage::set_file_protection_complete_and_exclude_backup(&tmp).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    if std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    if !fsync_parent_dir(path) {
        return false;
    }
    true
}

pub(crate) fn remove_session_invalidation_marker_at(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
        // A directory at the marker path is Corrupt, never removed or
        // treated as cleared; only the marker file/symlink may be unlinked.
        Ok(metadata) if metadata.is_dir() => false,
        Ok(_) => match std::fs::remove_file(path) {
            Ok(()) => fsync_parent_dir(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        },
    }
}

pub(crate) struct InvalidationShared {
    pub(crate) pending: std::sync::atomic::AtomicBool,
    pub(crate) cleanup_pending: std::sync::atomic::AtomicBool,
    pub(crate) recovery_epoch: AtomicU64,
    pub(crate) fresh_unlock_verified_epoch: AtomicU64,
    pub(crate) terminal_close_code: std::sync::atomic::AtomicU32,
    pub(crate) force_lock_scheduled: std::sync::atomic::AtomicBool,
    pub(crate) cleanup_retry_scheduled: std::sync::atomic::AtomicBool,
    pub(crate) cleanup_cancel_gen: AtomicU64,
    pub(crate) terminal_epoch: AtomicU64,
    pub(crate) explicit_teardown: std::sync::atomic::AtomicBool,
}

impl InvalidationShared {
    pub(crate) fn new() -> Self {
        Self {
            pending: std::sync::atomic::AtomicBool::new(false),
            cleanup_pending: std::sync::atomic::AtomicBool::new(false),
            recovery_epoch: AtomicU64::new(0),
            fresh_unlock_verified_epoch: AtomicU64::new(0),
            terminal_close_code: std::sync::atomic::AtomicU32::new(0),
            force_lock_scheduled: std::sync::atomic::AtomicBool::new(false),
            cleanup_retry_scheduled: std::sync::atomic::AtomicBool::new(false),
            cleanup_cancel_gen: AtomicU64::new(0),
            terminal_epoch: AtomicU64::new(0),
            explicit_teardown: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub(crate) fn begin_unlock_attempt(&self) -> u64 {
        let attempt_epoch = self.recovery_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.fresh_unlock_verified_epoch.store(0, Ordering::SeqCst);
        attempt_epoch
    }

    pub(crate) fn bump_recovery_epoch(&self) {
        let _ = self
            .recovery_epoch
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |current| {
                Some(current.saturating_add(1))
            });
        self.fresh_unlock_verified_epoch.store(0, Ordering::SeqCst);
    }

    pub(crate) fn cancel_cleanup_retry(&self) {
        self.cleanup_cancel_gen.fetch_add(1, Ordering::SeqCst);
        self.cleanup_retry_scheduled.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn marker_roundtrip_and_strict_parser_shapes() {
        for tag in [
            None,
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned()),
        ] {
            for code in SESSION_INVALIDATION_CLOSE_CODES {
                let marker = SessionInvalidationMarker::new(tag.clone(), code);
                let bytes = serialize_session_invalidation_marker(&marker);
                assert_eq!(parse_session_invalidation_marker(&bytes), Some(marker));
                let text = String::from_utf8(bytes).unwrap();
                assert!(!text.contains("address"));
                assert!(!text.contains("token"));
            }
        }

        let valid = br#"{"version":1,"accountTag":null,"closeCode":4409}"#;
        assert_eq!(
            parse_session_invalidation_marker(valid),
            Some(SessionInvalidationMarker::new(None, 4409))
        );
        let valid_tag =
            br#"  {"version":1,"accountTag":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","closeCode":4403}  "#;
        assert_eq!(
            parse_session_invalidation_marker(valid_tag)
                .unwrap()
                .close_code,
            4403
        );

        for bad in [
            &b""[..],
            b"{}",
            br#"{"version":2,"accountTag":null,"closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"closeCode":4402}"#,
            br#"{"version":1,"closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"closeCode":4409,"extra":1}"#,
            br#"{"version":1,"version":1,"accountTag":null,"closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"accountTag":null,"closeCode":4409}"#,
            br#"{"version":1,"accountTag":"ABC","closeCode":4409}"#,
            br#"{"version":1,"accountTag":"0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef","closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"closeCode":4409"#,
            br#"{"version":1,"accountTag":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n","closeCode":4409}"#,
            br#"{"version":1,"accountTag":null,"closeCode":4409} trailing"#,
        ] {
            assert_eq!(parse_session_invalidation_marker(bad), None, "{bad:?}");
        }
        let escape = b"{\"version\":1,\"accountTag\":null,\"closeCode\":4409}";
        let with_escape = b"{\"version\":1,\"accountTag\":null,\"closeCode\":4409,\"x\":\"\\n\"}";
        assert_eq!(parse_session_invalidation_marker(with_escape), None);
        assert!(parse_session_invalidation_marker(escape).is_some());
        let oversize = vec![b' '; MAX_MARKER_BYTES + 1];
        assert_eq!(parse_session_invalidation_marker(&oversize), None);
        let invalid_utf8 = [0xff, 0xfe];
        assert_eq!(parse_session_invalidation_marker(&invalid_utf8), None);
    }

    #[test]
    fn active_and_effective_close_code_fail_closed() {
        let dir = std::env::temp_dir().join(format!(
            "keel-ios-invalidation-active-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let path = marker_path(&dir);
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Missing
        );
        assert!(!session_invalidation_active_at(&path));
        assert_eq!(
            SessionInvalidationMarkerState::Missing.effective_close_code(),
            4401
        );

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"not json").unwrap();
        assert!(session_invalidation_active_at(&path));
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Corrupt
        );
        assert_eq!(
            SessionInvalidationMarkerState::Corrupt.effective_close_code(),
            4401
        );

        std::fs::write(&path, b"").unwrap();
        assert!(session_invalidation_active_at(&path));
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir_all(&path).unwrap();
        assert!(session_invalidation_active_at(&path));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("missing-target"), &path).unwrap();
            assert!(session_invalidation_active_at(&path));
            let _ = std::fs::remove_file(&path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn marker_write_is_atomic_protected_and_remove_is_idempotent() {
        let dir = std::env::temp_dir().join(format!(
            "keel-ios-invalidation-write-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let path = marker_path(&dir);
        let first = SessionInvalidationMarker::new(
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned()),
            4409,
        );
        assert!(write_session_invalidation_marker_at(&path, &first));
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Valid(first.clone())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let entries: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![SESSION_INVALIDATION_MARKER_FILE.to_owned()]);

        let second = SessionInvalidationMarker::new(None, 4401);
        assert!(write_session_invalidation_marker_at(&path, &second));
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Valid(second)
        );
        assert!(remove_session_invalidation_marker_at(&path));
        assert!(remove_session_invalidation_marker_at(&path));
        assert!(!session_invalidation_active_at(&path));
        // An empty directory at the marker path is corrupt and must fail
        // closed: removal returns false and leaves the directory in place.
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(
            read_session_invalidation_marker_at(&path),
            SessionInvalidationMarkerState::Corrupt
        );
        assert!(!remove_session_invalidation_marker_at(&path));
        assert!(path.is_dir(), "empty directory marker is not removed");
        assert!(session_invalidation_active_at(&path));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalidation_shared_epoch_and_proof_semantics() {
        let shared = InvalidationShared::new();
        let first = shared.begin_unlock_attempt();
        assert_ne!(first, 0);
        assert_eq!(shared.fresh_unlock_verified_epoch.load(Ordering::SeqCst), 0);
        shared
            .fresh_unlock_verified_epoch
            .store(first, Ordering::SeqCst);
        shared.bump_recovery_epoch();
        assert_eq!(shared.fresh_unlock_verified_epoch.load(Ordering::SeqCst), 0);
        let second = shared.begin_unlock_attempt();
        assert!(second > first);
        shared
            .fresh_unlock_verified_epoch
            .store(second, Ordering::SeqCst);
        let cancel_before = shared.cleanup_cancel_gen.load(Ordering::SeqCst);
        shared.cancel_cleanup_retry();
        assert!(shared.cleanup_cancel_gen.load(Ordering::SeqCst) > cancel_before);
        assert!(!shared.cleanup_retry_scheduled.load(Ordering::SeqCst));
    }
}
