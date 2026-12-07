use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Instant;

use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{
    AppLockedPayload, SoftLockedPayload, APP_LOCKED_EVENT, SOFT_LOCKED_EVENT,
};
use keel_contracts::push::PushState;
use keel_contracts::vault::{BiometricAvailability, VaultLockReason, VaultState, VaultStatus};
use keel_contracts::CONTRACT_VERSION;
use keel_core::{UnlockOutcome, Vault};
use keel_platform::{
    BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError, PushPermission,
    PushRegistrar,
};
use tauri::Emitter;
use zeroize::Zeroizing;

use crate::error;
use crate::platform::AndroidPlatform;

const KEYSTORE_FILE: &str = "keystore.v1";
/// Session soft lock after two minutes in the background (D12, fixed).
pub const SOFT_LOCK_AFTER_MS: u64 = 2 * 60 * 1000;
/// Hard lock default for mobile (D12). Settings wiring will replace this.
pub const DEFAULT_HARD_LOCK_MS: u64 = 60 * 60 * 1000;

#[allow(dead_code)]
static START: OnceLock<Instant> = OnceLock::new();

/// Milliseconds from a process-wide monotonic clock; only differences matter.
#[allow(dead_code)]
pub fn monotonic_ms() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Removes the keystore file; returns false if it is still on disk afterwards.
/// A file that cannot be deleted is truncated first so a restart can never
/// treat it as a valid keystore.
fn wipe_keystore_file(path: &Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => {
            let _ = std::fs::write(path, b"");
            let _ = std::fs::remove_file(path);
            !path.exists()
        }
    }
}

enum LoadedVault {
    Unloaded,
    Absent,
    Ready(Box<Vault>),
}

struct CoreInner {
    platform: Arc<AndroidPlatform>,
    data_dir: Result<PathBuf, PlatformError>,
    app: OnceLock<tauri::AppHandle>,
    vault: Mutex<LoadedVault>,
    background_at_ms: Mutex<Option<u64>>,
    soft_locked: AtomicBool,
    /// Set when a duress wipe could not remove the keystore file. Unlock stays
    /// closed for this process so a failed wipe never falls back to the
    /// normal password.
    wipe_failed: AtomicBool,
    /// Soft lock requires `vault_unlock_biometric`, which is not wired yet;
    /// until it is, firing `soft-locked` would trap the UI behind a gate it
    /// cannot satisfy (D12 stays unimplemented).
    soft_lock_enabled: bool,
}

/// Shared core state owned by the Tauri app.
#[derive(Clone)]
pub struct CoreState {
    inner: Arc<CoreInner>,
}

impl CoreState {
    pub fn new(platform: Arc<AndroidPlatform>) -> Self {
        let data_dir = platform.app_data_dir();
        Self {
            inner: Arc::new(CoreInner {
                platform,
                data_dir,
                app: OnceLock::new(),
                vault: Mutex::new(LoadedVault::Unloaded),
                background_at_ms: Mutex::new(None),
                soft_locked: AtomicBool::new(false),
                wipe_failed: AtomicBool::new(false),
                soft_lock_enabled: false,
            }),
        }
    }

    pub fn attach_app(&self, app: tauri::AppHandle) {
        let _ = self.inner.app.set(app);
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn platform(&self) -> &Arc<AndroidPlatform> {
        &self.inner.platform
    }

    pub fn lifecycle_bridge(&self) -> Arc<dyn LifecycleSink> {
        Arc::new(LifecycleBridge {
            inner: Arc::downgrade(&self.inner),
        })
    }

    pub async fn init(
        &self,
        locale: String,
        app_version: String,
    ) -> Result<CoreInitResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.init(&locale, &app_version))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn status(&self) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.vault_status())
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn unlock(&self, password: String) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || {
            inner.unlock(&password)?;
            inner.vault_status()
        })
        .await
        .map_err(|_| error::internal())?
    }

    pub async fn lock(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.lock_with_reason(reason))
            .await
            .map_err(|_| error::internal())?
    }

    /// Blocking lock used from threads that are already off the async runtime.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn lock_now(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        self.inner.lock_with_reason(reason)
    }

    pub fn push_state(&self) -> PushState {
        self.inner.push_state()
    }

    pub async fn set_push_enabled(&self, enabled: bool) -> Result<PushState, CommandError> {
        PushRegistrar::set_enabled(&*self.inner.platform, enabled)
            .await
            .map_err(error::push_error)?;
        Ok(self.inner.push_state())
    }
}

impl CoreInner {
    fn init(&self, locale: &str, app_version: &str) -> Result<CoreInitResponse, CommandError> {
        validate_init(locale, app_version)?;
        Ok(CoreInitResponse {
            contract_version: CONTRACT_VERSION,
            vault: self.vault_status()?,
            push: self.push_state(),
        })
    }

    fn keystore_path(&self) -> Result<PathBuf, CommandError> {
        self.data_dir
            .as_ref()
            .map(|dir| dir.join(KEYSTORE_FILE))
            .map_err(|_| error::internal())
    }

    fn ensure_loaded(&self, slot: &mut LoadedVault) -> Result<(), CommandError> {
        if !matches!(slot, LoadedVault::Unloaded) {
            return Ok(());
        }
        let path = self.keystore_path()?;
        match std::fs::read(&path) {
            Ok(bytes) => {
                let vault = Vault::from_bytes(&bytes).map_err(error::keystore_error)?;
                *slot = LoadedVault::Ready(Box::new(vault));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                *slot = LoadedVault::Absent;
            }
            Err(_) => return Err(error::internal()),
        }
        Ok(())
    }

    fn vault_status(&self) -> Result<VaultStatus, CommandError> {
        let (state, duress_enabled) = {
            let mut slot = lock(&self.vault);
            self.ensure_loaded(&mut slot)?;
            match &*slot {
                LoadedVault::Absent => (VaultState::Uninitialized, false),
                LoadedVault::Unloaded => unreachable!("ensure_loaded sets a state"),
                LoadedVault::Ready(vault) if vault.is_locked() => (VaultState::Locked, false),
                LoadedVault::Ready(vault) => {
                    (VaultState::Unlocked, vault.has_duress().unwrap_or(false))
                }
            }
        };

        let (biometric, strong_biometric) = map_biometric(BiometricVault::status(&*self.platform));
        Ok(VaultStatus {
            state,
            biometric,
            strong_biometric,
            has_pattern: false,
            duress_enabled,
        })
    }

    fn push_state(&self) -> PushState {
        let status = PushRegistrar::status(&*self.platform);
        PushState {
            enabled: status.enabled,
            permission: match status.permission {
                PushPermission::Granted => keel_contracts::push::NotificationPermission::Granted,
                PushPermission::Denied => keel_contracts::push::NotificationPermission::Denied,
                PushPermission::Undetermined => {
                    keel_contracts::push::NotificationPermission::Undetermined
                }
                _ => keel_contracts::push::NotificationPermission::Undetermined,
            },
            token_available: status.token_available,
        }
    }

    fn unlock(&self, password: &str) -> Result<(), CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(error::internal());
        }
        let path = self.keystore_path()?;
        let outcome = {
            let mut slot = lock(&self.vault);
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                LoadedVault::Absent => {
                    return Err(CommandError::new(ErrorCode::VaultUninitialized));
                }
                LoadedVault::Unloaded => unreachable!("ensure_loaded sets a state"),
                LoadedVault::Ready(vault) => {
                    if vault.is_locked() {
                        vault.unlock(password).map_err(error::keystore_error)?
                    } else {
                        UnlockOutcome::Unlocked
                    }
                }
            }
        };

        match outcome {
            UnlockOutcome::Unlocked => {
                self.soft_locked.store(false, Ordering::SeqCst);
                Ok(())
            }
            UnlockOutcome::InvalidPassword => Err(CommandError::new(ErrorCode::AuthFailed)),
            UnlockOutcome::Duress => {
                {
                    let mut slot = lock(&self.vault);
                    if let LoadedVault::Ready(vault) = &mut *slot {
                        vault.wipe();
                    }
                    *slot = LoadedVault::Absent;
                }
                let _ = tauri::async_runtime::block_on(BiometricVault::delete(&*self.platform));
                if !wipe_keystore_file(&path) {
                    // Fail closed: a wipe that leaves a loadable keystore behind
                    // must never fall back to the normal password.
                    self.wipe_failed.store(true, Ordering::SeqCst);
                    return Err(error::internal());
                }
                // Docs ask for the normal unlocked UI (with a decoy vault); no
                // decoy exists yet, so degrade to what a wrong password already
                // returns — still indistinguishable to the user.
                Err(CommandError::new(ErrorCode::AuthFailed))
            }
        }
    }

    fn lock_with_reason(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        let was_unlocked = {
            let mut slot = lock(&self.vault);
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                LoadedVault::Ready(vault) => {
                    let was_unlocked = !vault.is_locked();
                    vault.lock();
                    was_unlocked
                }
                _ => false,
            }
        };
        self.soft_locked.store(false, Ordering::SeqCst);
        if was_unlocked {
            self.emit_app_locked(reason);
        }
        self.vault_status()
    }

    fn apply_resume(&self, elapsed_ms: u64) {
        if elapsed_ms >= DEFAULT_HARD_LOCK_MS {
            let _ = self.lock_with_reason(VaultLockReason::Timeout);
        } else if elapsed_ms >= SOFT_LOCK_AFTER_MS
            && self.soft_lock_enabled
            && self.is_unlocked()
            && !self.soft_locked.swap(true, Ordering::SeqCst)
        {
            self.emit_soft_locked();
        }
    }

    fn is_unlocked(&self) -> bool {
        let mut slot = lock(&self.vault);
        if self.ensure_loaded(&mut slot).is_err() {
            return false;
        }
        matches!(&*slot, LoadedVault::Ready(vault) if !vault.is_locked())
    }

    fn emit_app_locked(&self, reason: VaultLockReason) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(APP_LOCKED_EVENT, AppLockedPayload { reason });
        }
    }

    fn emit_soft_locked(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(SOFT_LOCKED_EVENT, SoftLockedPayload {});
        }
    }
}

struct LifecycleBridge {
    inner: Weak<CoreInner>,
}

impl LifecycleSink for LifecycleBridge {
    fn on_lifecycle_event(&self, event: LifecycleEvent) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        match event {
            LifecycleEvent::ProcessStarted => {}
            LifecycleEvent::Backgrounded { monotonic_ms }
            | LifecycleEvent::ScreenLocked { monotonic_ms } => {
                let mut background_at = lock(&inner.background_at_ms);
                if background_at.is_none() {
                    *background_at = Some(monotonic_ms);
                }
            }
            LifecycleEvent::Foregrounded { monotonic_ms } => {
                let Some(started_at) = lock(&inner.background_at_ms).take() else {
                    return;
                };
                let elapsed = monotonic_ms.saturating_sub(started_at);
                let inner = inner.clone();
                tauri::async_runtime::spawn_blocking(move || inner.apply_resume(elapsed));
            }
            LifecycleEvent::ManualLock { .. } => {
                let _ = inner.lock_with_reason(VaultLockReason::Manual);
            }
            _ => {}
        }
    }
}

fn map_biometric(status: BioStatus) -> (BiometricAvailability, bool) {
    match status {
        BioStatus::Unsupported => (BiometricAvailability::Unsupported, false),
        BioStatus::NotEnrolled => (BiometricAvailability::NotEnrolled, false),
        BioStatus::Available { strong } => (BiometricAvailability::Available, strong),
        _ => (BiometricAvailability::Unsupported, false),
    }
}

fn validate_init(locale: &str, app_version: &str) -> Result<(), CommandError> {
    let locale_ok = !locale.is_empty()
        && locale.len() <= 35
        && locale
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    let version_ok = !app_version.is_empty()
        && app_version.len() <= 64
        && !app_version.chars().any(char::is_control);
    if locale_ok && version_ok {
        Ok(())
    } else {
        Err(error::invalid_input())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn elapsed_after(minutes: u64) -> u64 {
        minutes * 60 * 1000
    }

    #[test]
    fn hard_lock_threshold_is_one_hour() {
        assert_eq!(DEFAULT_HARD_LOCK_MS, 3_600_000);
        assert!(elapsed_after(60) >= DEFAULT_HARD_LOCK_MS);
        assert!(elapsed_after(59) < DEFAULT_HARD_LOCK_MS);
    }

    #[test]
    fn soft_lock_threshold_is_two_minutes() {
        assert_eq!(SOFT_LOCK_AFTER_MS, 120_000);
        assert!(elapsed_after(2) >= SOFT_LOCK_AFTER_MS);
        assert!(elapsed_after(1) < SOFT_LOCK_AFTER_MS);
    }

    #[test]
    fn init_validation_rejects_bad_input() {
        assert!(validate_init("zh-Hans-CN", "0.1.0").is_ok());
        assert!(validate_init("", "0.1.0").is_err());
        assert!(validate_init("en US", "0.1.0").is_err());
        assert!(validate_init("en-US", "").is_err());
        assert!(validate_init("en-US", "0.1.0\n").is_err());
    }

    #[test]
    fn monotonic_clock_never_goes_back() {
        let first = monotonic_ms();
        let second = monotonic_ms();
        assert!(second >= first);
    }

    #[test]
    fn wipe_removes_keystore_file_and_tolerates_missing() {
        let path = std::env::temp_dir().join(format!("keel-wipe-test-{}.tmp", std::process::id()));
        std::fs::write(&path, b"keystore").unwrap();
        assert!(wipe_keystore_file(&path));
        assert!(!path.exists());
        assert!(wipe_keystore_file(&path));
    }
}
