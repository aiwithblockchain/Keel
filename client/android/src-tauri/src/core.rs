use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Instant;

use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::events::{
    AppLockedPayload, SoftLockedPayload, APP_LOCKED_EVENT, SOFT_LOCKED_EVENT,
};
use keel_contracts::push::PushState;
use keel_contracts::vault::{
    BiometricAvailability, MnemonicPreviewResponse, VaultAddressResponse, VaultCommitRequest,
    VaultImportRequest, VaultLockReason, VaultState, VaultStatus, VaultValidateMnemonicRequest,
    VaultValidateMnemonicResponse,
};
use keel_platform::{
    BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError, PushPermission,
    PushRegistrar, PushStatus, SecureScreen,
};
use keel_session::{BiometricSnapshot, FileStore, SessionEnv, VaultSession};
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

struct CoreInner {
    platform: Arc<AndroidPlatform>,
    data_dir: Result<PathBuf, PlatformError>,
    app: OnceLock<tauri::AppHandle>,
    /// Command semantics shared with the other shells; built lazily because
    /// construction needs the data directory, which may be unavailable.
    session: OnceLock<VaultSession>,
    /// Whether a create-flow preview is live. The words exist only in the
    /// shared session and the WebView; this tracks the secure-screen reason.
    preview_active: AtomicBool,
    /// Serializes the flag change with the session's preview state so a
    /// background event can never leave a live preview with the flag off.
    preview_ops: Mutex<()>,
    /// Whether this core engaged FLAG_SECURE; it never clears a flag another
    /// screen set.
    secure: AtomicBool,
    /// Secure-screen reasons. The flag stays on while either holds, so
    /// finishing a preview must not release the flag for a locked vault.
    preview_secure: AtomicBool,
    locked_secure: AtomicBool,
    background_at_ms: Mutex<Option<u64>>,
    soft_locked: AtomicBool,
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
                session: OnceLock::new(),
                preview_active: AtomicBool::new(false),
                preview_ops: Mutex::new(()),
                secure: AtomicBool::new(false),
                preview_secure: AtomicBool::new(false),
                locked_secure: AtomicBool::new(false),
                background_at_ms: Mutex::new(None),
                soft_locked: AtomicBool::new(false),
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
        tauri::async_runtime::spawn_blocking(move || inner.unlock(&password))
            .await
            .map_err(|_| error::internal())?
    }

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        self.inner.begin_preview()
    }

    /// Idempotent: clears the stored preview entropy and drops FLAG_SECURE.
    pub fn cancel_preview(&self) {
        self.inner.clear_preview();
    }

    /// Read-only phrase check for the import page; never touches the vault.
    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        self.inner.validate_mnemonic(&request)
    }

    pub async fn commit(
        &self,
        request: VaultCommitRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.commit(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.import(request))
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
        // Argument errors must win over a missing data directory: callers
        // relied on INVALID_INPUT before the session owned init.
        validate_init(locale, app_version)?;
        let response = self.session()?.core_init(locale, app_version)?;
        self.set_locked_secure(matches!(response.vault.state, VaultState::Locked));
        Ok(response)
    }

    fn session(&self) -> Result<&VaultSession, CommandError> {
        if let Some(session) = self.session.get() {
            return Ok(session);
        }
        let path = self.keystore_path()?;
        let env: Arc<dyn SessionEnv> = Arc::new(AndroidSessionEnv {
            platform: self.platform.clone(),
        });
        let _ = self
            .session
            .set(VaultSession::new(FileStore::new(path), env));
        self.session.get().ok_or_else(error::internal)
    }

    fn keystore_path(&self) -> Result<PathBuf, CommandError> {
        self.data_dir
            .as_ref()
            .map(|dir| dir.join(KEYSTORE_FILE))
            .map_err(|_| error::internal())
    }

    fn vault_status(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.status()
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    fn begin_preview(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        let _ops = lock(&self.preview_ops);
        let response = self.session()?.preview_mnemonic()?;
        self.preview_active.store(true, Ordering::SeqCst);
        self.engage_preview_secure();
        Ok(response)
    }

    fn commit(&self, request: VaultCommitRequest) -> Result<VaultAddressResponse, CommandError> {
        let address = self.session()?.commit(request)?;
        self.finish_preview();
        Ok(address)
    }

    fn import(&self, request: VaultImportRequest) -> Result<VaultAddressResponse, CommandError> {
        let address = self.session()?.import(request)?;
        self.finish_preview();
        Ok(address)
    }

    fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        match self.session()?.unlock(password) {
            Ok(status) => {
                self.soft_locked.store(false, Ordering::SeqCst);
                self.set_locked_secure(matches!(status.state, VaultState::Locked));
                Ok(status)
            }
            Err(error) => {
                self.reconcile_secure();
                Err(error)
            }
        }
    }

    /// Brings FLAG_SECURE in line with the vault after a failed unlock. A
    /// wrong password leaves it locked; a duress wipe leaves it absent. If the
    /// state cannot be read, keep the flag on rather than fail open.
    fn reconcile_secure(&self) {
        let locked = match self.session().and_then(|session| session.status()) {
            Ok(status) => matches!(status.state, VaultState::Locked),
            Err(_) => true,
        };
        self.set_locked_secure(locked);
    }

    fn lock_with_reason(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        self.clear_preview();
        let was_unlocked = matches!(
            self.session().and_then(|session| session.status()),
            Ok(VaultStatus {
                state: VaultState::Unlocked,
                ..
            })
        );
        let status = self.session()?.lock()?;
        self.soft_locked.store(false, Ordering::SeqCst);
        if was_unlocked {
            self.emit_app_locked(reason);
        }
        self.set_locked_secure(matches!(status.state, VaultState::Locked));
        Ok(status)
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
        matches!(
            self.session().and_then(|session| session.status()),
            Ok(VaultStatus {
                state: VaultState::Unlocked,
                ..
            })
        )
    }

    /// User mistakes come back as a `reason`, never a command error, and the
    /// words are never echoed. This path stays off the session so a missing
    /// data directory cannot turn a normal check into INTERNAL.
    fn validate_mnemonic(
        &self,
        request: &VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        let reason =
            keel_core::classify_recovery_phrase(&request.words).map_err(|_| error::internal())?;
        Ok(VaultValidateMnemonicResponse { reason })
    }

    /// Turns on FLAG_SECURE once. Callers hold the preview lock.
    fn engage_preview_secure(&self) {
        self.preview_secure.store(true, Ordering::SeqCst);
        self.sync_secure();
    }

    /// Drops the preview reason; the lock reason still holds the flag.
    fn release_preview_secure(&self) {
        self.preview_secure.store(false, Ordering::SeqCst);
        self.sync_secure();
    }

    fn set_locked_secure(&self, locked: bool) {
        self.locked_secure.store(locked, Ordering::SeqCst);
        self.sync_secure();
    }

    /// FLAG_SECURE is on while any reason holds; only this core ever clears
    /// the flag it set.
    fn sync_secure(&self) {
        let want =
            self.preview_secure.load(Ordering::SeqCst) || self.locked_secure.load(Ordering::SeqCst);
        if want {
            if !self.secure.swap(true, Ordering::SeqCst) {
                SecureScreen::set_secure(&*self.platform, true);
            }
        } else if self.secure.swap(false, Ordering::SeqCst) {
            SecureScreen::set_secure(&*self.platform, false);
        }
    }

    /// Drops the preview entropy and, if this core engaged it, secure-screen
    /// mode. Called on cancel, successful create/import, lock, and duress wipe.
    fn clear_preview(&self) {
        let _ops = lock(&self.preview_ops);
        if let Ok(session) = self.session() {
            session.cancel_preview();
        }
        self.preview_active.store(false, Ordering::SeqCst);
        self.release_preview_secure();
    }

    /// Drops the preview entropy but leaves FLAG_SECURE up. Used while
    /// backgrounded so a recents snapshot cannot land in the window where the
    /// flag is already off but the DOM still renders the words.
    fn drop_preview_entropy(&self) {
        let _ops = lock(&self.preview_ops);
        if self.preview_active.swap(false, Ordering::SeqCst) {
            if let Ok(session) = self.session() {
                session.cancel_preview();
            }
        }
    }

    /// Called on foreground: leaves secure-screen mode only once the preview
    /// is confirmed clear.
    fn release_secure_if_idle(&self) {
        let _ops = lock(&self.preview_ops);
        if !self.preview_active.load(Ordering::SeqCst) {
            self.release_preview_secure();
        }
    }

    /// After a successful commit/import the session has already dropped its
    /// preview; only the shell-side flag and secure-screen reasons remain.
    fn finish_preview(&self) {
        let _ops = lock(&self.preview_ops);
        self.preview_active.store(false, Ordering::SeqCst);
        self.set_locked_secure(false);
        self.release_preview_secure();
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
                // A recents snapshot could otherwise capture the words. The
                // secure flag stays up until we are foregrounded again.
                inner.drop_preview_entropy();
                let mut background_at = lock(&inner.background_at_ms);
                if background_at.is_none() {
                    *background_at = Some(monotonic_ms);
                }
            }
            LifecycleEvent::Foregrounded { monotonic_ms } => {
                inner.release_secure_if_idle();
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

fn map_push_state(status: PushStatus) -> PushState {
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

/// Platform facts the shared session asks for, taken from the same calls the
/// shell's own status path uses.
struct AndroidSessionEnv {
    platform: Arc<AndroidPlatform>,
}

impl SessionEnv for AndroidSessionEnv {
    fn biometric(&self) -> BiometricSnapshot {
        let (availability, strong) = map_biometric(BiometricVault::status(&*self.platform));
        BiometricSnapshot {
            availability,
            strong,
        }
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    fn delete_biometric(&self, _blob_ref: &str) -> bool {
        // Android keeps a single keystore alias, so the reference is not
        // addressable; an absent alias still counts as deleted.
        self.platform.delete_biometric_key().is_ok()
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

#[cfg(test)]
mod tests {
    use super::*;
    use keel_contracts::error::ErrorCode;
    use keel_contracts::CONTRACT_VERSION;
    use keel_core::{Mnemonic, Vault};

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

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_core(data_dir: PathBuf) -> CoreInner {
        CoreInner {
            platform: Arc::new(AndroidPlatform::new()),
            data_dir: Ok(data_dir),
            app: OnceLock::new(),
            session: OnceLock::new(),
            preview_active: AtomicBool::new(false),
            preview_ops: Mutex::new(()),
            secure: AtomicBool::new(false),
            preview_secure: AtomicBool::new(false),
            locked_secure: AtomicBool::new(false),
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            soft_lock_enabled: false,
        }
    }

    fn test_core_without_storage() -> CoreInner {
        let mut inner = test_core(std::env::temp_dir());
        inner.data_dir = Err(PlatformError::new(
            keel_platform::PlatformErrorCode::Internal,
        ));
        inner
    }

    const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const PASSWORD: &str = "eight8888";

    fn phrase_words() -> Vec<String> {
        PHRASE.split(' ').map(str::to_owned).collect()
    }

    #[test]
    fn init_reports_uninitialized_and_clears_crash_leftovers() {
        let dir = temp_dir("core-init");
        let path = dir.join(KEYSTORE_FILE);
        std::fs::write(&path, b"").unwrap();
        let mut tmp = path.as_os_str().to_owned();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, b"partial").unwrap();

        let inner = test_core(dir.clone());
        let response = inner.init("en-US", "0.1.0").unwrap();

        assert!(matches!(response.vault.state, VaultState::Uninitialized));
        assert_eq!(response.contract_version, CONTRACT_VERSION);
        assert!(!response.push.enabled);
        assert!(!path.exists(), "the empty claim must be removed");
        assert!(!tmp.exists(), "the temp file must be removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_after_import_is_not_uninitialized() {
        let dir = temp_dir("init-after-import");
        let inner = test_core(dir.clone());
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Uninitialized
        );

        let address = inner
            .import(VaultImportRequest {
                words: phrase_words(),
                password: PASSWORD.to_string(),
            })
            .unwrap();
        assert!(!address.address.is_empty());

        // A second init (Activity recreate reloads the WebView) must see the
        // vault the session just created, not a cached absent state.
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Unlocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_rejects_bad_arguments_before_storage() {
        let inner = test_core_without_storage();
        assert_eq!(
            inner.init("", "0.1.0").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            inner.init("en-US", "").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn validate_mnemonic_needs_no_storage() {
        let inner = test_core_without_storage();
        let response = inner
            .validate_mnemonic(&VaultValidateMnemonicRequest {
                words: vec!["abandon".to_string(); 11],
            })
            .unwrap();
        assert_eq!(
            response.reason,
            keel_contracts::vault::MnemonicValidationReason::WordCount
        );
    }

    #[test]
    fn preview_then_commit_creates_vault() {
        let dir = temp_dir("commit");
        let inner = test_core(dir.clone());
        let preview = inner.begin_preview().unwrap();
        assert!(inner.preview_active.load(Ordering::SeqCst));

        let confirm = [0u8, 1, 2]
            .into_iter()
            .map(|index| keel_contracts::vault::MnemonicConfirmation {
                index,
                word: preview.words[usize::from(index)].clone(),
            })
            .collect();
        let address = inner
            .commit(VaultCommitRequest {
                confirm,
                password: PASSWORD.to_string(),
            })
            .unwrap();

        assert!(!address.address.is_empty());
        assert!(!inner.preview_active.load(Ordering::SeqCst));
        assert_eq!(inner.vault_status().unwrap().state, VaultState::Unlocked);
        // The device path that used to regress: a WebView reload after an
        // Activity recreate calls init again.
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap().vault.state,
            VaultState::Unlocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_env_maps_platform_facts_without_faking_them() {
        let env = AndroidSessionEnv {
            platform: Arc::new(AndroidPlatform::new()),
        };
        assert_eq!(
            env.biometric(),
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        );
        assert!(!env.push_state().enabled);
        // The host stub has no keychain, so deletion must report failure
        // rather than a false success.
        assert!(!env.delete_biometric("ignored"));

        // Pin the mapping helpers the env relies on, not just the stub values.
        assert_eq!(
            map_biometric(BioStatus::Available { strong: true }),
            (BiometricAvailability::Available, true)
        );
        assert_eq!(
            map_biometric(BioStatus::NotEnrolled),
            (BiometricAvailability::NotEnrolled, false)
        );
        let denied = map_push_state(PushStatus {
            enabled: true,
            permission: PushPermission::Denied,
            token_available: false,
        });
        assert!(denied.enabled);
        assert_eq!(
            denied.permission,
            keel_contracts::push::NotificationPermission::Denied
        );
    }

    #[test]
    fn duress_unlock_wipes_and_blocks_password_reentry() {
        const DURESS: &str = "duress12345";
        let dir = temp_dir("duress-unlock");
        let mnemonic = Mnemonic::parse(PHRASE).unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS).unwrap().is_none());
        std::fs::write(dir.join(KEYSTORE_FILE), vault.to_bytes().unwrap()).unwrap();

        let inner = test_core(dir.clone());
        // A duress password is indistinguishable from a wrong one.
        assert_eq!(
            inner.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert!(!dir.join(KEYSTORE_FILE).exists());
        // No credential survives the wipe: the normal password cannot reopen.
        assert_eq!(
            inner.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::VaultUninitialized
        );
        assert_eq!(
            inner.vault_status().unwrap().state,
            VaultState::Uninitialized
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
