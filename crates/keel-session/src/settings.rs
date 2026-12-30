//! Settings file store and the `settings_get` / `settings_update` semantics.
//!
//! One JSON file per data directory, owned by a process-wide single writer:
//! every read-modify-write runs under one mutex and lands through an atomic
//! replace (same-directory temp file, fsync, rename, `0600`). The file holds no
//! addresses, messages or keys; a corrupt file falls back to defaults and is
//! rewritten instead of blocking startup.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::settings::{
    CacheCleanupInterval, DEFAULT_AUTO_DECRYPT_MESSAGES, Settings, SettingsPatch,
    SettingsUpdateRequest, is_valid_auto_lock_minutes, is_valid_message_expiry_secs,
};
use serde::{Deserialize, Serialize};

/// Outcome of a periodic cleanup run, persisted for diagnostics only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupResult {
    Succeeded,
    Partial,
    Failed,
}

impl CleanupResult {
    fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "ok",
            Self::Partial => "partial",
            Self::Failed => "failed",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ok" => Some(Self::Succeeded),
            "partial" => Some(Self::Partial),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

const DAY_MS: u64 = 86_400_000;
const WEEK_MS: u64 = 7 * DAY_MS;
const MONTH_MS: u64 = 30 * DAY_MS;

fn interval_wire(interval: CacheCleanupInterval) -> &'static str {
    match interval {
        CacheCleanupInterval::Daily => "daily",
        CacheCleanupInterval::Weekly => "weekly",
        CacheCleanupInterval::Monthly => "monthly",
        // `non_exhaustive`: an unknown future value is persisted as the default.
        _ => "daily",
    }
}

fn interval_ms(interval: CacheCleanupInterval) -> u64 {
    match interval {
        CacheCleanupInterval::Daily => DAY_MS,
        CacheCleanupInterval::Weekly => WEEK_MS,
        CacheCleanupInterval::Monthly => MONTH_MS,
        _ => DAY_MS,
    }
}

fn internal_error() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn deserialize_some<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileState {
    /// Absent = legacy file, default true; explicit `null`/wrong type is an
    /// invalid field and fails closed.
    #[serde(default, deserialize_with = "deserialize_some")]
    auto_decrypt_messages: Option<Option<bool>>,
    /// Absent = platform default; explicit `null` is an invalid field.
    #[serde(default, deserialize_with = "deserialize_some")]
    auto_lock_minutes: Option<Option<u32>>,
    /// Legal `null` value means disappearing messages are off.
    #[serde(default)]
    message_expiry_secs: Option<u64>,
    /// Absent = daily; explicit `null` is an invalid field.
    #[serde(default, deserialize_with = "deserialize_some")]
    cache_cleanup_interval: Option<Option<String>>,
    /// Unix milliseconds; internal, never exposed to the UI.
    #[serde(default)]
    cache_cleanup_last_run_at: Option<u64>,
    /// `ok|partial|failed`; internal, never exposed to the UI.
    #[serde(default)]
    cache_cleanup_last_result: Option<String>,
}

#[derive(Debug, Clone)]
struct StoreState {
    settings: Settings,
    last_run_at: Option<u64>,
    last_result: Option<CleanupResult>,
    /// Existing settings file could not be read, decoded or validated. The
    /// effective settings force auto-decrypt off and writes are refused until
    /// an `autoDecryptMessages` save succeeds; the file is never auto-rewritten.
    read_failed: bool,
}

/// Serialized settings file. Cloneable through `Arc`; all writers go through
/// the internal mutex and the atomic replace.
pub struct SettingsStore {
    path: PathBuf,
    state: Mutex<StoreState>,
}

impl SettingsStore {
    /// Opens the store at `path`. A missing file is created with product
    /// defaults; an existing file that cannot be read, decoded or validated
    /// enters the fail-closed state (`read_failed`, auto-decrypt off) without
    /// blocking startup and without rewriting the file.
    /// `platform_default_auto_lock_minutes` is only used for a missing file.
    pub fn open(
        path: impl Into<PathBuf>,
        platform_default_auto_lock_minutes: u32,
    ) -> Result<Self, CommandError> {
        if !is_valid_auto_lock_minutes(platform_default_auto_lock_minutes) {
            return Err(invalid_input());
        }
        let path = path.into();
        if let Some(dir) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            cleanup_stale_temps(dir);
        }
        let defaults = Settings {
            auto_decrypt_messages: DEFAULT_AUTO_DECRYPT_MESSAGES,
            auto_lock_minutes: platform_default_auto_lock_minutes,
            message_expiry_secs: None,
            cache_cleanup_interval: CacheCleanupInterval::Daily,
        };
        let (state, rewrite) = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<FileState>(&bytes) {
                Ok(file) => match normalize(file, &defaults) {
                    Ok(loaded) => (
                        StoreState {
                            settings: loaded.settings,
                            last_run_at: loaded.last_run_at,
                            last_result: loaded.last_result,
                            read_failed: false,
                        },
                        false,
                    ),
                    Err(()) => (failed_state(&defaults), false),
                },
                Err(_) => (failed_state(&defaults), false),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (default_state(&defaults), true)
            }
            Err(_) => (failed_state(&defaults), false),
        };
        let store = Self {
            path,
            state: Mutex::new(state),
        };
        if rewrite {
            // Only a missing file reaches here; corrupt/failed files stay
            // untouched so a restart keeps failing closed.
            let _ = store.persist_locked(store.lock());
        }
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn lock(&self) -> MutexGuard<'_, StoreState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Effective settings for internal kernel reads. In the fail-closed state
    /// this returns the forced-off auto-decrypt value rather than failing, so
    /// login, sessions and message reads keep working.
    pub fn settings_get(&self) -> Settings {
        self.lock().settings.clone()
    }

    /// IPC `settings_get` source: an unreadable/corrupt settings file returns
    /// `INTERNAL` instead of inventing defaults. UI treats that as auto-decrypt
    /// off (fail-closed).
    pub fn settings_get_result(&self) -> Result<Settings, CommandError> {
        let guard = self.lock();
        if guard.read_failed {
            return Err(internal_error());
        }
        Ok(guard.settings.clone())
    }

    /// Whether message content should be decrypted for lists/previews.
    /// Fail-closed: an unreadable/corrupt settings file reads as `false`.
    pub fn auto_decrypt_messages_enabled(&self) -> bool {
        let guard = self.lock();
        !guard.read_failed && guard.settings.auto_decrypt_messages
    }

    pub fn settings_update(
        &self,
        request: SettingsUpdateRequest,
    ) -> Result<Settings, CommandError> {
        let patch = request.patch;
        let mut guard = self.lock();
        if guard.read_failed && patch.auto_decrypt_messages.is_none() {
            // Only the user retrying an explicit auto-decrypt save may replace a
            // failed settings file; other updates must not rewrite it.
            return Err(internal_error());
        }
        let mut next = guard.clone();
        apply_patch(&mut next.settings, patch)?;
        next.read_failed = false;
        persist_state(&self.path, &next)?;
        *guard = next.clone();
        Ok(next.settings)
    }

    /// True when the periodic cleanup is due. A missing timestamp is due; a
    /// clock that moved backwards behind the last run is due once (§6.3).
    pub fn cleanup_due(&self, now_ms: u64) -> bool {
        let guard = self.lock();
        let Some(last_run_at) = guard.last_run_at else {
            return true;
        };
        if now_ms < last_run_at {
            return true;
        }
        now_ms.saturating_sub(last_run_at) >= interval_ms(guard.settings.cache_cleanup_interval)
    }

    /// Records a completed cleanup run. Fails closed: a failed persist leaves
    /// the in-memory state unchanged so the next check retries.
    pub fn record_cleanup_run(
        &self,
        at_ms: u64,
        result: CleanupResult,
    ) -> Result<(), CommandError> {
        let mut guard = self.lock();
        if guard.read_failed {
            // Never rewrite a corrupt settings file as a side effect of cleanup.
            return Err(internal_error());
        }
        let mut next = guard.clone();
        next.last_run_at = Some(at_ms);
        next.last_result = Some(result);
        persist_state(&self.path, &next)?;
        *guard = next;
        Ok(())
    }

    fn persist_locked(&self, guard: MutexGuard<'_, StoreState>) -> Result<(), CommandError> {
        persist_state(&self.path, &guard)
    }
}

fn default_state(defaults: &Settings) -> StoreState {
    StoreState {
        settings: defaults.clone(),
        last_run_at: None,
        last_result: None,
        read_failed: false,
    }
}

fn failed_state(defaults: &Settings) -> StoreState {
    let mut settings = defaults.clone();
    settings.auto_decrypt_messages = false;
    StoreState {
        settings,
        last_run_at: None,
        last_result: None,
        read_failed: true,
    }
}

/// Best-effort removal of temp files a previous process left behind. Without
/// this, a reused pid plus an old `.settings-<pid>-<n>.tmp` makes `create_new`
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
        if name.starts_with(".settings-") && name.ends_with(".tmp") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

struct Loaded {
    settings: Settings,
    last_run_at: Option<u64>,
    last_result: Option<CleanupResult>,
}

/// Validates a decoded file. Missing optional fields take their documented
/// defaults; present but invalid values (including explicit `null` for
/// `autoDecryptMessages`) reject the whole file so it fails closed.
fn normalize(file: FileState, defaults: &Settings) -> Result<Loaded, ()> {
    let auto_decrypt_messages = match file.auto_decrypt_messages {
        None => defaults.auto_decrypt_messages,
        Some(Some(value)) => value,
        Some(None) => return Err(()),
    };
    let auto_lock_minutes = match file.auto_lock_minutes {
        None => defaults.auto_lock_minutes,
        Some(Some(value)) if is_valid_auto_lock_minutes(value) => value,
        Some(_) => return Err(()),
    };
    if !is_valid_message_expiry_secs(file.message_expiry_secs) {
        return Err(());
    }
    let message_expiry_secs = file.message_expiry_secs;
    let cache_cleanup_interval = match file.cache_cleanup_interval {
        None => CacheCleanupInterval::Daily,
        Some(Some(raw)) => CacheCleanupInterval::parse(raw.as_str()).map_err(|_| ())?,
        Some(None) => return Err(()),
    };
    let last_result = match file.cache_cleanup_last_result.as_deref() {
        None => None,
        Some(raw) => Some(CleanupResult::parse(raw).ok_or(())?),
    };
    Ok(Loaded {
        settings: Settings {
            auto_decrypt_messages,
            auto_lock_minutes,
            message_expiry_secs,
            cache_cleanup_interval,
        },
        last_run_at: file.cache_cleanup_last_run_at,
        last_result,
    })
}

fn apply_patch(settings: &mut Settings, patch: SettingsPatch) -> Result<(), CommandError> {
    if let Some(auto_decrypt_messages) = patch.auto_decrypt_messages {
        settings.auto_decrypt_messages = auto_decrypt_messages;
    }
    if let Some(auto_lock_minutes) = patch.auto_lock_minutes {
        if !is_valid_auto_lock_minutes(auto_lock_minutes) {
            return Err(invalid_input());
        }
        settings.auto_lock_minutes = auto_lock_minutes;
    }
    if let Some(message_expiry_secs) = patch.message_expiry_secs {
        if !is_valid_message_expiry_secs(message_expiry_secs) {
            return Err(invalid_input());
        }
        settings.message_expiry_secs = message_expiry_secs;
    }
    if let Some(raw) = patch.cache_cleanup_interval.as_deref() {
        settings.cache_cleanup_interval =
            CacheCleanupInterval::parse(raw).map_err(|_| invalid_input())?;
    }
    Ok(())
}

fn persist_state(path: &Path, state: &StoreState) -> Result<(), CommandError> {
    let file_state = FileState {
        auto_decrypt_messages: Some(Some(state.settings.auto_decrypt_messages)),
        auto_lock_minutes: Some(Some(state.settings.auto_lock_minutes)),
        message_expiry_secs: state.settings.message_expiry_secs,
        cache_cleanup_interval: Some(Some(
            interval_wire(state.settings.cache_cleanup_interval).to_owned(),
        )),
        cache_cleanup_last_run_at: state.last_run_at,
        cache_cleanup_last_result: state.last_result.map(|result| result.as_str().to_owned()),
    };
    let bytes = serde_json::to_vec_pretty(&file_state).map_err(|_| internal_error())?;
    let dir = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir).map_err(|_| internal_error())?;

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let temp = dir.join(format!(
        ".settings-{}-{}.tmp",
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
                std::env::temp_dir().join(format!("keel-settings-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        fn file(&self) -> PathBuf {
            self.0.join("settings.json")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn patch() -> SettingsPatch {
        SettingsPatch {
            auto_decrypt_messages: None,
            auto_lock_minutes: None,
            message_expiry_secs: None,
            cache_cleanup_interval: None,
        }
    }

    fn update(store: &SettingsStore, patch: SettingsPatch) -> Result<Settings, CommandError> {
        store.settings_update(SettingsUpdateRequest { patch })
    }

    #[test]
    fn missing_file_is_created_with_defaults_and_reopens() {
        let dir = TestDir::new("defaults");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let settings = store.settings_get_result().expect("readable");
        assert!(settings.auto_decrypt_messages);
        assert!(store.auto_decrypt_messages_enabled());
        assert_eq!(settings.auto_lock_minutes, 60);
        assert_eq!(settings.message_expiry_secs, None);
        assert_eq!(settings.cache_cleanup_interval, CacheCleanupInterval::Daily);

        let raw = fs::read_to_string(dir.file()).expect("settings file");
        assert!(raw.contains("\"autoDecryptMessages\": true"));
        assert!(!raw.contains("\"autoDecrypt\""));
        assert!(raw.contains("\"autoLockMinutes\": 60"));
        assert!(raw.contains("\"cacheCleanupInterval\": \"daily\""));

        let reopened = SettingsStore::open(dir.file(), 240).expect("reopen");
        assert_eq!(reopened.settings_get(), settings, "file wins over defaults");
    }

    #[test]
    fn legacy_auto_decrypt_key_is_ignored_and_missing_new_key_defaults_true() {
        let dir = TestDir::new("legacy-auto");
        fs::write(
            dir.file(),
            br#"{"autoDecrypt":false,"autoLockMinutes":60,"messageExpirySecs":null}"#,
        )
        .expect("legacy file");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert!(
            store.settings_get().auto_decrypt_messages,
            "old autoDecrypt:false is ignored; missing new key is the default true"
        );
        assert!(store.settings_get_result().is_ok());
        assert!(store.auto_decrypt_messages_enabled());
    }

    #[test]
    fn update_persists_and_patch_semantics_hold() {
        let dir = TestDir::new("update");
        let store = SettingsStore::open(dir.file(), 60).expect("open");

        let mut set = patch();
        set.auto_decrypt_messages = Some(false);
        set.message_expiry_secs = Some(Some(86_400));
        set.cache_cleanup_interval = Some("weekly".to_owned());
        let updated = update(&store, set).expect("update");
        assert!(!updated.auto_decrypt_messages);
        assert_eq!(updated.message_expiry_secs, Some(86_400));
        assert_eq!(updated.cache_cleanup_interval, CacheCleanupInterval::Weekly);
        assert!(!store.auto_decrypt_messages_enabled());

        // `null` clears messageExpirySecs; absent leaves it unchanged.
        let mut clear = patch();
        clear.message_expiry_secs = Some(None);
        let cleared = update(&store, clear).expect("clear expiry");
        assert_eq!(cleared.message_expiry_secs, None);
        assert!(!cleared.auto_decrypt_messages);

        let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
        assert_eq!(reopened.settings_get(), cleared);
    }

    #[test]
    fn invalid_values_are_rejected_without_touching_state_or_file() {
        let dir = TestDir::new("invalid");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let before = fs::read(dir.file()).expect("file");

        let mut interval = patch();
        interval.cache_cleanup_interval = Some("yearly".to_owned());
        let error = update(&store, interval).expect_err("reject interval");
        assert_eq!(error.code, ErrorCode::InvalidInput);

        let mut auto = patch();
        auto.auto_lock_minutes = Some(42);
        let error = update(&store, auto).expect_err("reject auto-lock minutes");
        assert_eq!(error.code, ErrorCode::InvalidInput);

        for invalid in [1u64, 3_600, 86_401, u64::MAX] {
            let mut expiry = patch();
            expiry.message_expiry_secs = Some(Some(invalid));
            let error = update(&store, expiry).expect_err("reject expiry");
            assert_eq!(error.code, ErrorCode::InvalidInput);
        }

        assert_eq!(fs::read(dir.file()).expect("file"), before);
        assert_eq!(
            store.settings_get().cache_cleanup_interval,
            CacheCleanupInterval::Daily
        );
    }

    #[test]
    fn persisted_invalid_fields_fail_closed_and_file_is_not_rewritten() {
        let dir = TestDir::new("invalid-persisted");
        let original =
            br#"{"autoDecryptMessages":true,"autoLockMinutes":60,"messageExpirySecs":3600}"#;
        fs::write(dir.file(), original).expect("invalid expiry");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert!(!store.settings_get().auto_decrypt_messages);
        assert!(!store.auto_decrypt_messages_enabled());
        let error = store.settings_get_result().expect_err("fail-closed read");
        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(
            fs::read(dir.file()).expect("file"),
            original,
            "not rewritten"
        );

        let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
        assert!(!reopened.auto_decrypt_messages_enabled());
        assert_eq!(
            reopened.settings_get_result().unwrap_err().code,
            ErrorCode::Internal
        );

        for valid in [0u64, 86_400, 259_200, 604_800] {
            fs::write(
                dir.file(),
                format!(
                    r#"{{"autoDecryptMessages":true,"autoLockMinutes":60,"messageExpirySecs":{valid}}}"#
                ),
            )
            .expect("valid expiry");
            let store = SettingsStore::open(dir.file(), 60).expect("open");
            assert_eq!(
                store.settings_get().message_expiry_secs,
                Some(valid),
                "persisted {valid} must be preserved, not normalized to null"
            );
            assert!(store.settings_get().auto_decrypt_messages);
            assert!(store.settings_get_result().is_ok());
        }
    }

    #[test]
    fn next_login_and_three_day_expiry_are_accepted_and_preserved() {
        let dir = TestDir::new("next-login-and-3d");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        for valid in [0u64, 259_200] {
            let mut set = patch();
            set.message_expiry_secs = Some(Some(valid));
            let updated = update(&store, set).expect("accept expiry");
            assert_eq!(
                updated.message_expiry_secs,
                Some(valid),
                "message_expiry_secs={valid} must be kept as-is"
            );
            assert_eq!(store.settings_get().message_expiry_secs, Some(valid));
            let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
            assert_eq!(
                reopened.settings_get().message_expiry_secs,
                Some(valid),
                "persisted {valid} must survive reopen without normalization"
            );
        }
    }

    #[test]
    fn corrupt_file_fails_closed_without_rewriting_and_recovers_on_explicit_save() {
        let dir = TestDir::new("corrupt");
        let corrupt = b"not json";
        fs::write(dir.file(), corrupt).expect("corrupt file");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let settings = store.settings_get();
        assert!(!settings.auto_decrypt_messages);
        assert!(!store.auto_decrypt_messages_enabled());
        assert_eq!(
            store.settings_get_result().expect_err("failed read").code,
            ErrorCode::Internal
        );
        assert_eq!(
            fs::read(dir.file()).expect("file"),
            corrupt,
            "not rewritten"
        );
        assert_eq!(
            store.settings_get().auto_lock_minutes,
            60,
            "non-security defaults remain usable"
        );

        // Other-field updates are rejected without rewriting or clearing the flag.
        let mut other = patch();
        other.auto_lock_minutes = Some(240);
        assert_eq!(
            update(&store, other).expect_err("rejected").code,
            ErrorCode::Internal
        );
        assert_eq!(fs::read(dir.file()).expect("file"), corrupt);
        assert!(!store.auto_decrypt_messages_enabled());

        // Cleanup bookkeeping must not rewrite the corrupt file either.
        assert_eq!(
            store
                .record_cleanup_run(1_000, CleanupResult::Succeeded)
                .expect_err("cleanup record rejected")
                .code,
            ErrorCode::Internal
        );
        assert_eq!(fs::read(dir.file()).expect("file"), corrupt);

        // A combined retry patch with an invalid sibling field is rejected as
        // a whole with INVALID_INPUT and keeps the failed state/file.
        let mut combined = patch();
        combined.auto_decrypt_messages = Some(true);
        combined.auto_lock_minutes = Some(42);
        assert_eq!(
            update(&store, combined).expect_err("invalid sibling").code,
            ErrorCode::InvalidInput
        );
        assert_eq!(fs::read(dir.file()).expect("file"), corrupt);
        assert!(!store.auto_decrypt_messages_enabled());
        assert!(!store.settings_get().auto_decrypt_messages);

        // Reopen still fails closed (no fail-open after restart).
        let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
        assert!(!reopened.auto_decrypt_messages_enabled());
        assert_eq!(
            reopened.settings_get_result().unwrap_err().code,
            ErrorCode::Internal
        );

        // Explicit autoDecryptMessages save writes a valid file and recovers.
        let mut recover = patch();
        recover.auto_decrypt_messages = Some(true);
        let recovered = update(&store, recover).expect("recover");
        assert!(recovered.auto_decrypt_messages);
        assert!(store.auto_decrypt_messages_enabled());
        assert!(store.settings_get_result().is_ok());
        let raw = fs::read_to_string(dir.file()).expect("rewritten");
        assert!(serde_json::from_str::<serde_json::Value>(&raw).is_ok());
        assert!(raw.contains("\"autoDecryptMessages\": true"));
        let restarted = SettingsStore::open(dir.file(), 60).expect("restart");
        assert!(restarted.settings_get().auto_decrypt_messages);
        assert!(restarted.settings_get_result().is_ok());
    }

    #[test]
    fn wrong_typed_or_null_auto_decrypt_field_fails_closed() {
        for (name, raw) in [
            ("wrong-type", br#"{"autoDecryptMessages":"yes"}"#.as_slice()),
            ("null", br#"{"autoDecryptMessages":null}"#.as_slice()),
            (
                "invalid-other",
                br#"{"autoDecryptMessages":true,"autoLockMinutes":42,"cacheCleanupInterval":"yearly"}"#
                    .as_slice(),
            ),
        ] {
            let dir = TestDir::new(name);
            fs::write(dir.file(), raw).expect("file");
            let store = SettingsStore::open(dir.file(), 60).expect("open");
            assert!(!store.auto_decrypt_messages_enabled(), "{name}");
            assert_eq!(
                store.settings_get_result().unwrap_err().code,
                ErrorCode::Internal,
                "{name}"
            );
            assert_eq!(fs::read(dir.file()).expect("file"), raw, "{name}");
        }
    }

    #[test]
    fn sibling_fields_explicit_null_fail_closed_without_rewriting() {
        for (name, raw) in [
            (
                "null-lock-with-true",
                br#"{"autoDecryptMessages":true,"autoLockMinutes":null}"#.as_slice(),
            ),
            ("null-lock-only", br#"{"autoLockMinutes":null}"#.as_slice()),
            (
                "null-interval",
                br#"{"autoDecryptMessages":true,"cacheCleanupInterval":null}"#.as_slice(),
            ),
        ] {
            let dir = TestDir::new(name);
            fs::write(dir.file(), raw).expect("file");
            let store = SettingsStore::open(dir.file(), 60).expect("open");
            assert!(!store.auto_decrypt_messages_enabled(), "{name}");
            assert!(!store.settings_get().auto_decrypt_messages, "{name}");
            assert_eq!(
                store.settings_get_result().unwrap_err().code,
                ErrorCode::Internal,
                "{name}"
            );
            assert_eq!(
                fs::read(dir.file()).expect("file"),
                raw,
                "{name}: not rewritten"
            );
            let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
            assert!(!reopened.auto_decrypt_messages_enabled(), "{name}: restart");
            assert_eq!(
                reopened.settings_get_result().unwrap_err().code,
                ErrorCode::Internal,
                "{name}: restart"
            );
            assert_eq!(
                fs::read(dir.file()).expect("file"),
                raw,
                "{name}: restart file"
            );
        }
    }

    #[test]
    fn unreadable_settings_enters_fail_closed_without_rewriting() {
        let dir = TestDir::new("unreadable");
        fs::create_dir_all(dir.file()).expect("settings path is a directory");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert!(!store.auto_decrypt_messages_enabled());
        assert_eq!(
            store.settings_get_result().unwrap_err().code,
            ErrorCode::Internal
        );
        assert!(dir.file().is_dir(), "failed path left untouched");
    }

    #[test]
    fn legacy_lock_timeout_key_is_ignored_and_dropped_on_next_write() {
        let dir = TestDir::new("legacy-lock");
        fs::write(
            dir.file(),
            br#"{"autoDecrypt":false,"lockTimeoutSecs":300}"#,
        )
        .expect("legacy file");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert_eq!(
            store.settings_get().auto_lock_minutes,
            60,
            "unknown legacy key leaves the default in place"
        );
        assert!(store.settings_get().auto_decrypt_messages);

        let mut set = patch();
        set.auto_decrypt_messages = Some(false);
        update(&store, set).expect("update");
        let raw = fs::read_to_string(dir.file()).expect("file");
        assert!(!raw.contains("lockTimeoutSecs"));
        assert!(!raw.contains("\"autoDecrypt\""));
        assert!(raw.contains("\"autoLockMinutes\": 60"));
        assert!(raw.contains("\"autoDecryptMessages\": false"));
    }

    #[test]
    fn concurrent_updates_do_not_lose_writes() {
        let dir = TestDir::new("concurrent");
        let store = Arc::new(SettingsStore::open(dir.file(), 60).expect("open"));
        std::thread::scope(|scope| {
            for worker in 0..4u64 {
                let store = Arc::clone(&store);
                scope.spawn(move || {
                    for _ in 0..25 {
                        let mut auto = patch();
                        auto.auto_decrypt_messages = Some(true);
                        store
                            .settings_update(SettingsUpdateRequest { patch: auto })
                            .expect("auto update");
                        let mut expiry = patch();
                        expiry.message_expiry_secs =
                            Some(Some(if worker % 2 == 0 { 86_400 } else { 604_800 }));
                        store
                            .settings_update(SettingsUpdateRequest { patch: expiry })
                            .expect("expiry update");
                    }
                });
            }
        });
        let settings = store.settings_get();
        assert!(settings.auto_decrypt_messages);
        let expiry = settings.message_expiry_secs.expect("expiry written");
        assert!([86_400, 604_800].contains(&expiry));

        let reopened = SettingsStore::open(dir.file(), 240).expect("reopen");
        assert_eq!(reopened.settings_get(), settings);
    }

    #[test]
    fn cleanup_due_uses_interval_and_clock_rollback() {
        let dir = TestDir::new("due");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert!(store.cleanup_due(0), "missing timestamp is due");

        store
            .record_cleanup_run(1_000_000, CleanupResult::Succeeded)
            .expect("record");
        assert!(!store.cleanup_due(1_000_000 + DAY_MS - 1));
        assert!(store.cleanup_due(1_000_000 + DAY_MS));
        assert!(
            store.cleanup_due(500),
            "a clock that moved backwards is due once"
        );

        let mut weekly = patch();
        weekly.cache_cleanup_interval = Some("weekly".to_owned());
        update(&store, weekly).expect("weekly");
        store
            .record_cleanup_run(10_000_000, CleanupResult::Partial)
            .expect("record");
        assert!(!store.cleanup_due(10_000_000 + DAY_MS));
        assert!(store.cleanup_due(10_000_000 + WEEK_MS));

        let reopened = SettingsStore::open(dir.file(), 60).expect("reopen");
        assert!(
            !reopened.cleanup_due(10_000_000 + WEEK_MS - 1),
            "last run survives restart"
        );
    }

    #[test]
    fn successful_write_leaves_no_temp_files() {
        let dir = TestDir::new("atomic");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let mut set = patch();
        set.auto_decrypt_messages = Some(false);
        update(&store, set).expect("update");
        let leftovers: Vec<_> = fs::read_dir(&dir.0)
            .expect("dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files: {leftovers:?}");
    }

    #[cfg(unix)]
    #[test]
    fn settings_file_is_private() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = TestDir::new("mode");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let mode = |path: &Path| fs::metadata(path).expect("metadata").permissions().mode() & 0o777;
        assert_eq!(mode(&dir.file()), 0o600, "created file is private");

        let mut set = patch();
        set.auto_decrypt_messages = Some(false);
        update(&store, set).expect("update");
        assert_eq!(mode(&dir.file()), 0o600, "atomic replacement is private");
    }

    #[cfg(unix)]
    #[test]
    fn failed_write_keeps_the_previous_file_and_state() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = TestDir::new("write-failure");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let mut off = patch();
        off.auto_decrypt_messages = Some(false);
        update(&store, off).expect("off");
        let before = fs::read(dir.file()).expect("file");

        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).expect("read-only");
        let mut set = patch();
        set.auto_decrypt_messages = Some(true);
        let result = update(&store, set);
        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).expect("writable");

        assert!(result.is_err(), "write fails closed");
        assert!(
            !store.settings_get().auto_decrypt_messages,
            "memory unchanged"
        );
        assert_eq!(fs::read(dir.file()).expect("file"), before);
    }
}
