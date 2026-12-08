use std::io::Write;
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
use keel_contracts::vault::{
    BiometricAvailability, MnemonicConfirmation, MnemonicPreviewResponse, VaultAddressResponse,
    VaultCommitRequest, VaultImportRequest, VaultLockReason, VaultState, VaultStatus,
    VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_contracts::CONTRACT_VERSION;
use keel_core::{KeystoreError, Mnemonic, UnlockOutcome, Vault};
use keel_platform::{
    BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError, PushPermission,
    PushRegistrar, SecureScreen,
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

/// Verifies the three confirmation words against the previewed array.
///
/// The contract does not state the index basis; this shell treats `index` as a
/// 0-based position in the `vault_preview_mnemonic` word array.
fn validate_confirmation(
    words: &[String],
    confirm: &[MnemonicConfirmation],
) -> Result<(), CommandError> {
    if confirm.len() != 3 {
        return Err(error::invalid_input());
    }
    for entry in confirm {
        let expected = words
            .get(usize::from(entry.index))
            .ok_or_else(error::invalid_input)?;
        if entry.word.trim() != expected {
            return Err(error::invalid_input());
        }
    }
    Ok(())
}

fn create_error(error: KeystoreError) -> CommandError {
    match error {
        KeystoreError::InvalidInput | KeystoreError::WeakPassword | KeystoreError::Mnemonic(_) => {
            crate::error::invalid_input()
        }
        other => crate::error::keystore_error(other),
    }
}

/// Product password floor, taken from the shared core so the two cannot drift.
fn validate_password(password: &str) -> Result<(), CommandError> {
    if password.chars().count() < keel_core::keystore::MIN_PASSWORD_CHARS {
        Err(error::invalid_input())
    } else {
        Ok(())
    }
}

/// Writes the keystore atomically and without clobbering an existing file.
///
/// The final name is claimed first with `create_new` (which fails atomically
/// with `AlreadyExists`), then the bytes are written to a 0600 temp file and
/// renamed over the empty claim. Android app-data SELinux blocks `hard_link`,
/// so this is the no-clobber publish available there.
fn persist_keystore(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut claim = std::fs::OpenOptions::new();
    claim.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        claim.mode(0o600);
    }
    let claimed = claim.open(path)?;
    claimed.sync_all()?;
    drop(claimed);

    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let result = (|| -> std::io::Result<()> {
        let _ = std::fs::remove_file(&tmp);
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
        std::fs::rename(&tmp, path)?;
        if let Some(parent) = path.parent() {
            // Best effort by design: the data file is fsynced and the rename
            // is atomic; if the directory fsync fails we keep the commit rather
            // than report INTERNAL for a file that already carries the bytes.
            let _ = std::fs::File::open(parent).and_then(|dir| dir.sync_all());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
        // Drop the empty claim so the caller can retry.
        if std::fs::metadata(path)
            .map(|meta| meta.len() == 0)
            .unwrap_or(false)
        {
            let _ = std::fs::remove_file(path);
        }
    }
    result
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

/// Revokes every credential a duress wipe must destroy: the keystore file and
/// the OS keychain key. Both are attempted even if the other fails, and the
/// result is false when either credential could survive.
fn wipe_duress_credentials(
    path: &Path,
    delete_biometric_key: impl FnOnce() -> Result<(), PlatformError>,
) -> bool {
    let file_gone = wipe_keystore_file(path);
    let key_gone = delete_biometric_key().is_ok();
    file_gone && key_gone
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
    /// Words of an in-progress create flow; never persisted or logged.
    preview: Mutex<Option<Zeroizing<Vec<String>>>>,
    /// Whether this core engaged FLAG_SECURE; it never clears a flag another
    /// screen set.
    secure: AtomicBool,
    /// Secure-screen reasons. The flag stays on while either holds, so
    /// finishing a preview must not release the flag for a locked vault.
    preview_secure: AtomicBool,
    locked_secure: AtomicBool,
    /// Serializes commit/import so the existence check and publish are atomic.
    create: Mutex<()>,
    background_at_ms: Mutex<Option<u64>>,
    soft_locked: AtomicBool,
    /// Set when a duress wipe could not revoke the keystore file or the
    /// biometric key. Unlock stays closed for this process so a failed wipe
    /// never falls back to the normal password.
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
                preview: Mutex::new(None),
                secure: AtomicBool::new(false),
                preview_secure: AtomicBool::new(false),
                locked_secure: AtomicBool::new(false),
                create: Mutex::new(()),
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

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        if self.inner.keystore_path()?.exists() {
            return Err(error::invalid_input());
        }
        let mnemonic = Mnemonic::generate().map_err(|_| error::internal())?;
        let phrase = mnemonic.phrase().map_err(|_| error::internal())?;
        let words: Vec<String> = phrase.split(' ').map(str::to_owned).collect();
        {
            // Hold the preview lock across both steps so a concurrent
            // background event can never leave a stored preview with the
            // secure flag off.
            let mut preview = lock(&self.inner.preview);
            self.inner.engage_preview_secure();
            *preview = Some(Zeroizing::new(words.clone()));
        }
        Ok(MnemonicPreviewResponse { words })
    }

    /// Idempotent: clears the stored words (zeroizing them) and drops FLAG_SECURE.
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
        tauri::async_runtime::spawn_blocking(move || inner.commit(&request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.import(&request))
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
        // A crashed create can leave the temp copy or an empty claim behind.
        if let Ok(path) = self.keystore_path() {
            let mut tmp = path.as_os_str().to_owned();
            tmp.push(".tmp");
            let _ = std::fs::remove_file(PathBuf::from(tmp));
            if std::fs::metadata(&path)
                .map(|meta| meta.len() == 0)
                .unwrap_or(false)
            {
                let _ = std::fs::remove_file(&path);
            }
        }
        let vault = self.vault_status()?;
        self.set_locked_secure(matches!(vault.state, VaultState::Locked));
        Ok(CoreInitResponse {
            contract_version: CONTRACT_VERSION,
            vault,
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
            Ok(bytes) if bytes.is_empty() => {
                // Zero-length file: our create_new claim interrupted by a
                // crash. It cannot be a valid keystore, so discard it here too
                // in case core_init has not run yet.
                let _ = std::fs::remove_file(&path);
                *slot = LoadedVault::Absent;
            }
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

    fn commit(&self, request: &VaultCommitRequest) -> Result<VaultAddressResponse, CommandError> {
        let _guard = lock(&self.create);
        let path = self.keystore_path()?;
        if path.exists() {
            return Err(error::invalid_input());
        }
        let words = {
            let preview = lock(&self.preview);
            preview
                .as_ref()
                .map(|words| Zeroizing::new(words.to_vec()))
                .ok_or_else(error::invalid_input)?
        };
        validate_confirmation(&words, &request.confirm)?;
        let phrase = Zeroizing::new(words.join(" "));
        self.create_and_persist(&phrase, &request.password, &path)
    }

    fn import(&self, request: &VaultImportRequest) -> Result<VaultAddressResponse, CommandError> {
        let _guard = lock(&self.create);
        let path = self.keystore_path()?;
        if path.exists() {
            return Err(error::invalid_input());
        }
        if !(12..=24).contains(&request.words.len()) {
            return Err(error::invalid_input());
        }
        let phrase = Zeroizing::new(request.words.join(" "));
        self.create_and_persist(&phrase, &request.password, &path)
    }

    fn create_and_persist(
        &self,
        phrase: &str,
        password: &str,
        path: &Path,
    ) -> Result<VaultAddressResponse, CommandError> {
        validate_password(password)?;
        let mnemonic = Mnemonic::parse(phrase).map_err(|_| error::invalid_input())?;
        // `Vault::create` returns an already-unlocked vault, so no second
        // Argon2 pass is needed before reading the address.
        let mut vault = Vault::create(&mnemonic, password).map_err(create_error)?;
        drop(mnemonic);
        let address = vault.address().map_err(|_| error::internal())?;
        let bytes = Zeroizing::new(vault.to_bytes().map_err(create_error)?);
        match persist_keystore(path, bytes.as_slice()) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                vault.wipe();
                return Err(error::invalid_input());
            }
            Err(_) => {
                vault.wipe();
                return Err(error::internal());
            }
        }
        *lock(&self.vault) = LoadedVault::Ready(Box::new(vault));
        self.set_locked_secure(false);
        self.clear_preview();
        Ok(VaultAddressResponse { address })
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
                    // Always verify, even if the vault is still unlocked in
                    // memory: a failed lock must not turn any password into a
                    // way back in.
                    vault.unlock(password).map_err(error::keystore_error)?
                }
            }
        };

        match outcome {
            UnlockOutcome::Unlocked => {
                self.soft_locked.store(false, Ordering::SeqCst);
                self.set_locked_secure(false);
                Ok(())
            }
            UnlockOutcome::InvalidPassword => {
                // A failed unlock leaves the vault locked; keep FLAG_SECURE in
                // step even when the hard lock was entered via the soft path.
                self.set_locked_secure(true);
                Err(CommandError::new(ErrorCode::AuthFailed))
            }
            UnlockOutcome::Duress => {
                {
                    let mut slot = lock(&self.vault);
                    if let LoadedVault::Ready(vault) = &mut *slot {
                        vault.wipe();
                    }
                    *slot = LoadedVault::Absent;
                }
                self.clear_preview();
                self.set_locked_secure(false);
                if !wipe_duress_credentials(&path, || self.platform.delete_biometric_key()) {
                    // Fail closed: a wipe that leaves a loadable keystore or a
                    // usable biometric key behind must never fall back to the
                    // normal password.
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
        self.clear_preview();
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
        let status = self.vault_status()?;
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
        let mut slot = lock(&self.vault);
        if self.ensure_loaded(&mut slot).is_err() {
            return false;
        }
        matches!(&*slot, LoadedVault::Ready(vault) if !vault.is_locked())
    }

    /// Mirrors the shared session's classification: user mistakes are a
    /// `reason`, never a command error, and the words are never echoed.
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

    /// Drops any previewed words and, if this core engaged it, secure-screen
    /// mode. Called on cancel, successful create/import, lock, and duress wipe.
    fn clear_preview(&self) {
        let mut preview = lock(&self.preview);
        *preview = None;
        self.release_preview_secure();
    }

    /// Drops the words but leaves FLAG_SECURE up. Used while backgrounded so a
    /// recents snapshot cannot land in the window where the flag is already
    /// off but the DOM still renders the words.
    fn clear_preview_words(&self) {
        *lock(&self.preview) = None;
    }

    /// Called on foreground: leaves secure-screen mode only once the preview
    /// is confirmed clear.
    fn release_secure_if_idle(&self) {
        let preview = lock(&self.preview);
        if preview.is_none() {
            self.release_preview_secure();
        }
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
                inner.clear_preview_words();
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

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn duress_wipe_deletes_biometric_key() {
        let dir = temp_dir("duress-key");
        let path = dir.join(KEYSTORE_FILE);
        std::fs::write(&path, b"keystore").unwrap();
        let mut calls = 0;
        assert!(wipe_duress_credentials(&path, || {
            calls += 1;
            Ok(())
        }));
        assert_eq!(calls, 1);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_fails_closed_when_key_deletion_fails() {
        use keel_platform::PlatformErrorCode;

        let dir = temp_dir("duress-key-fail");
        let path = dir.join(KEYSTORE_FILE);
        std::fs::write(&path, b"keystore").unwrap();
        assert!(!wipe_duress_credentials(&path, || {
            Err(PlatformError::new(PlatformErrorCode::Internal))
        }));
        assert!(!path.exists(), "the file must still be wiped");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duress_wipe_still_revokes_key_when_file_wipe_fails() {
        let dir = temp_dir("duress-file-fail");
        let mut calls = 0;
        assert!(!wipe_duress_credentials(&dir, || {
            calls += 1;
            Ok(())
        }));
        assert_eq!(calls, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn test_core(data_dir: PathBuf) -> CoreInner {
        CoreInner {
            platform: Arc::new(AndroidPlatform::new()),
            data_dir: Ok(data_dir),
            app: OnceLock::new(),
            vault: Mutex::new(LoadedVault::Unloaded),
            preview: Mutex::new(None),
            secure: AtomicBool::new(false),
            preview_secure: AtomicBool::new(false),
            locked_secure: AtomicBool::new(false),
            create: Mutex::new(()),
            background_at_ms: Mutex::new(None),
            soft_locked: AtomicBool::new(false),
            wipe_failed: AtomicBool::new(false),
            soft_lock_enabled: false,
        }
    }

    #[test]
    fn duress_unlock_fails_closed_when_the_key_cannot_be_deleted() {
        const PASSWORD: &str = "password123";
        const DURESS: &str = "duress12345";
        let dir = temp_dir("duress-unlock");
        let mnemonic = Mnemonic::parse(
            "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        )
        .unwrap();
        let mut vault = Vault::create(&mnemonic, PASSWORD).unwrap();
        assert!(vault.enable_duress(PASSWORD, DURESS).unwrap().is_none());
        let bytes = vault.to_bytes().unwrap();
        std::fs::write(dir.join(KEYSTORE_FILE), &bytes).unwrap();

        // The host platform cannot touch AndroidKeyStore, which is exactly the
        // failure the duress path must treat as a failed wipe.
        let inner = test_core(dir.clone());
        let failure = inner.unlock(DURESS).expect_err("key deletion must fail");
        assert_eq!(failure.code, ErrorCode::Internal);
        assert!(inner.wipe_failed.load(Ordering::SeqCst));
        assert!(!dir.join(KEYSTORE_FILE).exists());
        // The normal password must not reopen anything after the wipe.
        assert_eq!(
            inner.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn confirmation_requires_three_exact_zero_based_words() {
        let words: Vec<String> = ["abandon", "about", "zoo"]
            .iter()
            .map(|word| word.to_string())
            .collect();
        let valid = [
            MnemonicConfirmation {
                index: 0,
                word: " abandon ".to_string(),
            },
            MnemonicConfirmation {
                index: 2,
                word: "zoo".to_string(),
            },
            MnemonicConfirmation {
                index: 1,
                word: "about".to_string(),
            },
        ];
        assert!(validate_confirmation(&words, &valid).is_ok());
        assert!(validate_confirmation(&words, &valid[..2]).is_err());

        let wrong_case = [
            MnemonicConfirmation {
                index: 2,
                word: "Zoo".to_string(),
            },
            MnemonicConfirmation {
                index: 0,
                word: "abandon".to_string(),
            },
            MnemonicConfirmation {
                index: 1,
                word: "about".to_string(),
            },
        ];
        assert!(validate_confirmation(&words, &wrong_case).is_err());

        let out_of_range = [
            MnemonicConfirmation {
                index: 3,
                word: "abandon".to_string(),
            },
            MnemonicConfirmation {
                index: 0,
                word: "abandon".to_string(),
            },
            MnemonicConfirmation {
                index: 1,
                word: "about".to_string(),
            },
        ];
        assert!(validate_confirmation(&words, &out_of_range).is_err());
    }

    #[test]
    fn create_errors_map_to_invalid_input() {
        use keel_core::MnemonicError;
        assert_eq!(
            create_error(KeystoreError::WeakPassword).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            create_error(KeystoreError::Mnemonic(MnemonicError::UnknownWord)).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            create_error(KeystoreError::RandomUnavailable).code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn persist_publishes_once_with_owner_only_mode() {
        let dir = std::env::temp_dir().join(format!("keel-persist-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("keystore.v1");
        persist_keystore(&path, b"first").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert!(!dir.join("keystore.v1.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let clobber = persist_keystore(&path, b"second").unwrap_err();
        assert_eq!(clobber.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert!(!dir.join("keystore.v1.tmp").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn password_floor_is_eight_characters() {
        assert!(validate_password("1234567").is_err());
        assert!(validate_password("12345678").is_ok());
        assert!(validate_password("123456789").is_ok());
    }
}
