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
    CacheCleanupInterval, Settings, SettingsPatch, SettingsUpdateRequest,
    is_valid_auto_lock_minutes, is_valid_message_expiry_secs,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileState {
    #[serde(default)]
    auto_decrypt: bool,
    #[serde(default)]
    auto_lock_minutes: Option<u32>,
    #[serde(default)]
    message_expiry_secs: Option<u64>,
    #[serde(default)]
    cache_cleanup_interval: Option<String>,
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
}

/// Serialized settings file. Cloneable through `Arc`; all writers go through
/// the internal mutex and the atomic replace.
pub struct SettingsStore {
    path: PathBuf,
    state: Mutex<StoreState>,
}

impl SettingsStore {
    /// Opens the store at `path`. The file is created with defaults when it is
    /// missing, unreadable or unparsable; `platform_default_auto_lock_minutes`
    /// is only used for those defaults, an existing file always wins.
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
            auto_decrypt: false,
            auto_lock_minutes: platform_default_auto_lock_minutes,
            message_expiry_secs: None,
            cache_cleanup_interval: CacheCleanupInterval::Daily,
        };
        let (state, rewrite) = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<FileState>(&bytes) {
                Ok(file) => {
                    let loaded = normalize(file, &defaults);
                    (
                        StoreState {
                            settings: loaded.settings,
                            last_run_at: loaded.last_run_at,
                            last_result: loaded.last_result,
                        },
                        loaded.rewrite,
                    )
                }
                Err(_) => (default_state(&defaults), true),
            },
            Err(_) => (default_state(&defaults), true),
        };
        let store = Self {
            path,
            state: Mutex::new(state),
        };
        if rewrite {
            // Corrupt or missing settings must not block startup: keep the
            // defaults in memory and rewrite best-effort.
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

    pub fn settings_get(&self) -> Settings {
        self.lock().settings.clone()
    }

    pub fn settings_update(
        &self,
        request: SettingsUpdateRequest,
    ) -> Result<Settings, CommandError> {
        let patch = request.patch;
        let mut guard = self.lock();
        let mut next = guard.clone();
        apply_patch(&mut next.settings, patch)?;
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
    rewrite: bool,
}

fn normalize(file: FileState, defaults: &Settings) -> Loaded {
    let mut rewrite = false;
    let auto_lock_minutes = match file.auto_lock_minutes {
        Some(value) if is_valid_auto_lock_minutes(value) => value,
        Some(_) => {
            rewrite = true;
            defaults.auto_lock_minutes
        }
        None => defaults.auto_lock_minutes,
    };
    let message_expiry_secs = if is_valid_message_expiry_secs(file.message_expiry_secs) {
        file.message_expiry_secs
    } else {
        rewrite = true;
        None
    };
    let cache_cleanup_interval = match file.cache_cleanup_interval.as_deref() {
        None => CacheCleanupInterval::Daily,
        Some(raw) => CacheCleanupInterval::parse(raw).unwrap_or_else(|_| {
            rewrite = true;
            CacheCleanupInterval::Daily
        }),
    };
    let last_result = match file.cache_cleanup_last_result.as_deref() {
        None => None,
        Some(raw) => match CleanupResult::parse(raw) {
            Some(result) => Some(result),
            None => {
                rewrite = true;
                None
            }
        },
    };
    Loaded {
        settings: Settings {
            auto_decrypt: file.auto_decrypt,
            auto_lock_minutes,
            message_expiry_secs,
            cache_cleanup_interval,
        },
        last_run_at: file.cache_cleanup_last_run_at,
        last_result,
        rewrite,
    }
}

fn apply_patch(settings: &mut Settings, patch: SettingsPatch) -> Result<(), CommandError> {
    if let Some(auto_decrypt) = patch.auto_decrypt {
        settings.auto_decrypt = auto_decrypt;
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
        auto_decrypt: state.settings.auto_decrypt,
        auto_lock_minutes: Some(state.settings.auto_lock_minutes),
        message_expiry_secs: state.settings.message_expiry_secs,
        cache_cleanup_interval: Some(
            interval_wire(state.settings.cache_cleanup_interval).to_owned(),
        ),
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
            auto_decrypt: None,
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
        let settings = store.settings_get();
        assert!(!settings.auto_decrypt);
        assert_eq!(settings.auto_lock_minutes, 60);
        assert_eq!(settings.message_expiry_secs, None);
        assert_eq!(settings.cache_cleanup_interval, CacheCleanupInterval::Daily);

        let raw = fs::read_to_string(dir.file()).expect("settings file");
        assert!(raw.contains("\"autoLockMinutes\": 60"));
        assert!(raw.contains("\"cacheCleanupInterval\": \"daily\""));

        let reopened = SettingsStore::open(dir.file(), 240).expect("reopen");
        assert_eq!(reopened.settings_get(), settings, "file wins over defaults");
    }

    #[test]
    fn update_persists_and_patch_semantics_hold() {
        let dir = TestDir::new("update");
        let store = SettingsStore::open(dir.file(), 60).expect("open");

        let mut set = patch();
        set.auto_decrypt = Some(true);
        set.message_expiry_secs = Some(Some(86_400));
        set.cache_cleanup_interval = Some("weekly".to_owned());
        let updated = update(&store, set).expect("update");
        assert!(updated.auto_decrypt);
        assert_eq!(updated.message_expiry_secs, Some(86_400));
        assert_eq!(updated.cache_cleanup_interval, CacheCleanupInterval::Weekly);

        // `null` clears messageExpirySecs; absent leaves it unchanged.
        let mut clear = patch();
        clear.message_expiry_secs = Some(None);
        let cleared = update(&store, clear).expect("clear expiry");
        assert_eq!(cleared.message_expiry_secs, None);
        assert!(cleared.auto_decrypt);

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
    fn persisted_invalid_expiry_normalizes_to_off_and_rewrites() {
        let dir = TestDir::new("normalize-expiry");
        fs::write(
            dir.file(),
            br#"{"autoDecrypt":true,"autoLockMinutes":60,"messageExpirySecs":3600}"#,
        )
        .expect("legacy invalid expiry");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert_eq!(store.settings_get().message_expiry_secs, None);
        let raw = fs::read_to_string(dir.file()).expect("rewritten");
        assert!(raw.contains("\"messageExpirySecs\": null"));

        for valid in [0u64, 86_400, 259_200, 604_800] {
            fs::write(
                dir.file(),
                format!(
                    r#"{{"autoDecrypt":true,"autoLockMinutes":60,"messageExpirySecs":{valid}}}"#
                ),
            )
            .expect("valid expiry");
            let store = SettingsStore::open(dir.file(), 60).expect("open");
            assert_eq!(
                store.settings_get().message_expiry_secs,
                Some(valid),
                "persisted {valid} must be preserved, not normalized to null"
            );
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
    fn corrupt_file_falls_back_to_defaults_and_is_rewritten() {
        let dir = TestDir::new("corrupt");
        fs::write(dir.file(), b"not json").expect("corrupt file");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let settings = store.settings_get();
        assert_eq!(settings.auto_lock_minutes, 60);
        assert_eq!(settings.cache_cleanup_interval, CacheCleanupInterval::Daily);
        let raw = fs::read_to_string(dir.file()).expect("rewritten");
        assert!(serde_json::from_str::<serde_json::Value>(&raw).is_ok());

        // Invalid values inside an otherwise valid document are defaults too.
        fs::write(
            dir.file(),
            br#"{"autoDecrypt":true,"autoLockMinutes":42,"cacheCleanupInterval":"yearly"}"#,
        )
        .expect("invalid values");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        assert_eq!(store.settings_get().auto_lock_minutes, 60);
        assert_eq!(
            store.settings_get().cache_cleanup_interval,
            CacheCleanupInterval::Daily
        );
        let raw = fs::read_to_string(dir.file()).expect("rewritten");
        assert!(!raw.contains("yearly"));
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

        let mut set = patch();
        set.auto_decrypt = Some(true);
        update(&store, set).expect("update");
        let raw = fs::read_to_string(dir.file()).expect("file");
        assert!(!raw.contains("lockTimeoutSecs"));
        assert!(raw.contains("\"autoLockMinutes\": 60"));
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
                        auto.auto_decrypt = Some(true);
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
        assert!(settings.auto_decrypt);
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
        set.auto_decrypt = Some(true);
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
        set.auto_decrypt = Some(true);
        update(&store, set).expect("update");
        assert_eq!(mode(&dir.file()), 0o600, "atomic replacement is private");
    }

    #[cfg(unix)]
    #[test]
    fn failed_write_keeps_the_previous_file() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = TestDir::new("write-failure");
        let store = SettingsStore::open(dir.file(), 60).expect("open");
        let before = fs::read(dir.file()).expect("file");

        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).expect("read-only");
        let mut set = patch();
        set.auto_decrypt = Some(true);
        let result = update(&store, set);
        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).expect("writable");

        assert!(result.is_err(), "write fails closed");
        assert!(!store.settings_get().auto_decrypt, "memory unchanged");
        assert_eq!(fs::read(dir.file()).expect("file"), before);
    }
}
