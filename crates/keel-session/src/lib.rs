//! Platform-agnostic vault session and command semantics.
//!
//! Shells inject platform facts through [`SessionEnv`] and own lifecycle
//! events, biometric prompts, and push registration. Everything in this crate
//! is synchronous; callers run it off their UI thread.

#![forbid(unsafe_code)]

mod store;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use keel_contracts::CONTRACT_VERSION;
use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::push::PushState;
use keel_contracts::vault::{
    BiometricAvailability, MnemonicConfirmation, MnemonicPreviewResponse, VaultAddressResponse,
    VaultCommitRequest, VaultExportMnemonicResponse, VaultExportWalletKeyResponse,
    VaultImportRequest, VaultState, VaultStatus, VaultValidateMnemonicRequest,
    VaultValidateMnemonicResponse,
};
use keel_core::{KeystoreError, Mnemonic, UnlockOutcome, Vault};
use zeroize::Zeroizing;

pub use store::{FileStore, StoreError};

/// Platform facts the shell supplies for status responses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BiometricSnapshot {
    pub availability: BiometricAvailability,
    pub strong: bool,
}

/// Platform state injected into the session.
///
/// Implementations only report values; no platform call happens in the core.
pub trait SessionEnv: Send + Sync {
    fn biometric(&self) -> BiometricSnapshot;
    fn push_state(&self) -> PushState;
    /// Deletes the OS keychain entry for a removed biometric wrap.
    ///
    /// Returns `false` when the entry could not be deleted; a duress wipe then
    /// fails closed. Every shell must implement this explicitly so a shell
    /// that enables biometric unlock cannot silently inherit a no-op: shells
    /// that have not wired biometrics return `true`.
    fn delete_biometric(&self, blob_ref: &str) -> bool;
}

enum Loaded {
    Unloaded,
    Absent,
    Ready(Box<Vault>),
}

/// Vault-side fields of a status response, taken under the vault lock so the
/// snapshot cannot race a concurrent transition. Platform facts are read only
/// after the lock is released.
struct VaultSnapshot {
    state: VaultState,
    duress_enabled: bool,
}

/// Vault operations behind the `vault_*` commands, shared by every shell.
///
/// A `VaultSession` owns one keystore path. Shells must create exactly one
/// session per path per process: a second session would keep its own in-memory
/// copy and could keep unlocking after the first one performed a duress wipe.
pub struct VaultSession {
    store: FileStore,
    env: Arc<dyn SessionEnv>,
    vault: Mutex<Loaded>,
    /// Serializes first-run creation so concurrent commits cannot both pass the
    /// existence check and overwrite each other.
    bootstrap: Mutex<()>,
    /// Entropy of an in-progress create flow; never persisted or logged.
    preview: Mutex<Option<Zeroizing<Vec<u8>>>>,
    /// Set when a duress wipe could not remove the keystore file. Unlock stays
    /// closed for this process so a failed wipe never falls back to the normal
    /// password.
    wipe_failed: AtomicBool,
    /// Advanced by every successful [`lock_with_transition`] while it still
    /// holds the bootstrap mutex. An import that took its snapshot before such
    /// a lock and only reaches bootstrap afterwards is refused, so a queued
    /// create cannot come up unlocked after the app locked.
    lock_generation: AtomicU64,
}

impl VaultSession {
    pub fn new(store: FileStore, env: Arc<dyn SessionEnv>) -> Self {
        Self {
            store,
            env,
            vault: Mutex::new(Loaded::Unloaded),
            bootstrap: Mutex::new(()),
            preview: Mutex::new(None),
            wipe_failed: AtomicBool::new(false),
            lock_generation: AtomicU64::new(0),
        }
    }

    pub fn core_init(
        &self,
        locale: &str,
        app_version: &str,
    ) -> Result<CoreInitResponse, CommandError> {
        validate_init(locale, app_version)?;
        // A creation interrupted by a crash can leave a temp copy or an empty
        // claim behind; clear both before reporting state.
        self.store.cleanup_incomplete();
        Ok(CoreInitResponse {
            contract_version: CONTRACT_VERSION,
            vault: self.status()?,
            push: self.env.push_state(),
        })
    }

    pub fn status(&self) -> Result<VaultStatus, CommandError> {
        let snapshot = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            snapshot_from(&slot)
        };
        Ok(self.status_from(snapshot))
    }

    /// Fills in platform facts for a vault snapshot.
    ///
    /// Must be called after the vault lock is released: `SessionEnv::biometric`
    /// may reach the platform (JNI on Android), and running it under the vault
    /// mutex would add a session-lock to platform-call lock ordering.
    fn status_from(&self, snapshot: VaultSnapshot) -> VaultStatus {
        let biometric = self.env.biometric();
        VaultStatus {
            state: snapshot.state,
            biometric: biometric.availability,
            strong_biometric: biometric.strong,
            has_pattern: false,
            duress_enabled: snapshot.duress_enabled,
        }
    }

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        if self.store.exists() {
            return Err(invalid_input());
        }
        let mnemonic = Mnemonic::generate().map_err(|_| internal())?;
        let phrase = mnemonic.phrase().map_err(|_| internal())?;
        let words: Vec<String> = phrase.split(' ').map(str::to_owned).collect();
        *self.lock_preview() = Some(Zeroizing::new(mnemonic.entropy().to_vec()));
        Ok(MnemonicPreviewResponse { words })
    }

    /// Drops the previewed entropy; zeroized on drop.
    pub fn cancel_preview(&self) {
        *self.lock_preview() = None;
    }

    pub fn commit(
        &self,
        request: VaultCommitRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let _bootstrap = self.lock_bootstrap();
        if self.store.exists() {
            return Err(invalid_input());
        }
        // Validate against a copy first: a wrong confirmation must not discard
        // the preview, or a retry would need a freshly generated mnemonic.
        let entropy = {
            let preview = self.lock_preview();
            preview
                .as_ref()
                .map(|entropy| Zeroizing::new(entropy.to_vec()))
                .ok_or_else(invalid_input)?
        };
        let mnemonic = Mnemonic::from_entropy(&entropy).map_err(|_| invalid_input())?;
        validate_confirmation(&mnemonic, &request.confirm)?;
        *self.lock_preview() = None;
        self.create_and_persist(&mnemonic, &request.password)
    }

    pub fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        // Snapshot before waiting on bootstrap: a lock that completes while
        // this import is queued must invalidate it, while one that finished
        // before the call leaves the snapshot current.
        let generation = self.lock_generation.load(Ordering::SeqCst);
        self.import_after_snapshot(request, generation)
    }

    /// Test seam: runs `after_snapshot` between the generation snapshot and
    /// the bootstrap mutex so a test can pin the interleaving.
    #[cfg(test)]
    fn import_with_snapshot_hook(
        &self,
        request: VaultImportRequest,
        after_snapshot: impl FnOnce(),
    ) -> Result<VaultAddressResponse, CommandError> {
        let generation = self.lock_generation.load(Ordering::SeqCst);
        after_snapshot();
        self.import_after_snapshot(request, generation)
    }

    fn import_after_snapshot(
        &self,
        request: VaultImportRequest,
        generation: u64,
    ) -> Result<VaultAddressResponse, CommandError> {
        let _bootstrap = self.lock_bootstrap();
        // A lock finished while this import was queued: refuse it before any
        // existence check, parsing, or write, while bootstrap is still held.
        if self.lock_generation.load(Ordering::SeqCst) != generation {
            return Err(invalid_input());
        }
        if self.store.exists() {
            return Err(invalid_input());
        }
        if !(12..=24).contains(&request.words.len()) {
            return Err(invalid_input());
        }
        let phrase = Zeroizing::new(request.words.join(" "));
        let mnemonic = Mnemonic::parse(&phrase).map_err(|_| invalid_input())?;
        self.create_and_persist(&mnemonic, &request.password)
    }

    /// Validates an imported phrase without touching the vault, the store, or
    /// any session lock. User mistakes come back as `reason`; only an internal
    /// failure becomes a command error.
    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        // User mistakes come back as reasons; a parse error on this path can
        // only be an internal fault.
        let reason = keel_core::classify_recovery_phrase(&request.words).map_err(|_| internal())?;
        Ok(VaultValidateMnemonicResponse { reason })
    }

    /// Verifies the password even when the vault is already unlocked: a failed
    /// check locks the vault instead of failing open.
    pub fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        if self.wipe_failed.load(Ordering::SeqCst) {
            return Err(internal());
        }
        let outcome = {
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            match &mut *slot {
                Loaded::Absent => return Err(CommandError::new(ErrorCode::VaultUninitialized)),
                Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
                Loaded::Ready(vault) => vault.unlock(password).map_err(map_keystore)?,
            }
        };

        match outcome {
            UnlockOutcome::Unlocked => self.status(),
            UnlockOutcome::InvalidPassword => Err(CommandError::new(ErrorCode::AuthFailed)),
            UnlockOutcome::Duress => {
                let removed_bio = {
                    let mut slot = self.lock_vault();
                    let removed = match &mut *slot {
                        Loaded::Ready(vault) => vault.take_biometric_blob(),
                        _ => None,
                    };
                    if let Loaded::Ready(vault) = &mut *slot {
                        vault.wipe();
                    }
                    *slot = Loaded::Absent;
                    removed
                };
                self.consume_duress_wipe(removed_bio)?;
                Err(CommandError::new(ErrorCode::AuthFailed))
            }
        }
    }

    /// Destroys the remaining duress credentials and fails closed if either
    /// survives. Both are attempted regardless of the other's result.
    fn consume_duress_wipe(&self, removed_bio: Option<String>) -> Result<(), CommandError> {
        let bio_cleared = match removed_bio {
            Some(blob) => self.env.delete_biometric(&blob),
            None => true,
        };
        *self.lock_preview() = None;
        let store_cleared = self.store.wipe();
        if !bio_cleared || !store_cleared {
            // Fail closed: a wipe that leaves a loadable keystore or a usable
            // biometric key behind must never fall back to the normal password.
            self.wipe_failed.store(true, Ordering::SeqCst);
            return Err(internal());
        }
        Ok(())
    }

    pub fn lock(&self) -> Result<VaultStatus, CommandError> {
        self.lock_with_transition().map(|(status, _)| status)
    }

    /// Locks the vault and reports, in one critical section, whether it was
    /// unlocked beforehand. Shells use the flag to decide whether to emit the
    /// app-locked event without racing a separate [`status`](Self::status) call.
    pub fn lock_with_transition(&self) -> Result<(VaultStatus, bool), CommandError> {
        let (snapshot, was_unlocked) = {
            // Serialize with create-state commit/import so a lock cannot slip
            // between copying the preview entropy and installing the unlocked
            // vault; a manual or background lock may wait for a slow Argon2 run.
            let _bootstrap = self.lock_bootstrap();
            // A locked app must not be able to commit entropy previewed before
            // the lock; drop it before touching the vault.
            *self.lock_preview() = None;
            let mut slot = self.lock_vault();
            self.ensure_loaded(&mut slot)?;
            let was_unlocked = matches!(&*slot, Loaded::Ready(vault) if !vault.is_locked());
            if let Loaded::Ready(vault) = &mut *slot {
                vault.lock();
            }
            let result = (snapshot_from(&slot), was_unlocked);
            // Still holding bootstrap: an import queued across this lock sees
            // the advanced generation when it finally acquires the mutex.
            self.lock_generation.fetch_add(1, Ordering::SeqCst);
            result
        };
        Ok((self.status_from(snapshot), was_unlocked))
    }

    /// Returns the removed biometric blob reference, if any.
    pub fn change_password(
        &self,
        old_password: &str,
        new_password: &str,
    ) -> Result<Option<String>, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &mut *slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => self.apply_and_persist(vault, |vault| {
                vault.change_password(old_password, new_password)
            }),
        }
    }

    /// Returns the removed biometric blob reference, if any.
    pub fn enable_duress(
        &self,
        password: &str,
        duress_password: &str,
    ) -> Result<Option<String>, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &mut *slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => self.apply_and_persist(vault, |vault| {
                vault.enable_duress(password, duress_password)
            }),
        }
    }

    pub fn export_mnemonic(
        &self,
        password: &str,
    ) -> Result<VaultExportMnemonicResponse, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                let phrase = vault.export_mnemonic(password).map_err(map_keystore)?;
                let words: Vec<String> = phrase.split(' ').map(str::to_owned).collect();
                Ok(VaultExportMnemonicResponse { words })
            }
        }
    }

    pub fn export_wallet_key(
        &self,
        password: &str,
    ) -> Result<VaultExportWalletKeyResponse, CommandError> {
        let mut slot = self.lock_vault();
        self.ensure_loaded(&mut slot)?;
        match &*slot {
            Loaded::Absent => Err(CommandError::new(ErrorCode::VaultUninitialized)),
            Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
            Loaded::Ready(vault) => {
                let private_key = vault.export_wallet_key(password).map_err(map_keystore)?;
                Ok(VaultExportWalletKeyResponse {
                    private_key: private_key.to_string(),
                })
            }
        }
    }

    fn create_and_persist(
        &self,
        mnemonic: &Mnemonic,
        password: &str,
    ) -> Result<VaultAddressResponse, CommandError> {
        // Creation returns an unlocked vault, so no second Argon2 run is needed.
        let vault = Vault::create(mnemonic, password).map_err(map_keystore)?;
        self.persist(&vault)?;
        let address = vault.address().map_err(map_keystore)?;
        *self.lock_vault() = Loaded::Ready(Box::new(vault));
        *self.lock_preview() = None;
        self.wipe_failed.store(false, Ordering::SeqCst);
        Ok(VaultAddressResponse { address })
    }

    /// Applies a keystore mutation and persists it. On a write failure the
    /// in-memory vault is restored from the bytes still on disk, so memory and
    /// storage never disagree.
    fn apply_and_persist<T>(
        &self,
        vault: &mut Vault,
        apply: impl FnOnce(&mut Vault) -> Result<T, KeystoreError>,
    ) -> Result<T, CommandError> {
        let before = Zeroizing::new(vault.to_bytes().map_err(map_keystore)?);
        let result = apply(vault).map_err(map_keystore)?;
        let bytes = match vault.to_bytes() {
            Ok(bytes) => Zeroizing::new(bytes),
            Err(error) => {
                *vault = Vault::from_bytes(&before).map_err(map_keystore)?;
                return Err(map_keystore(error));
            }
        };
        if self.store.replace(&bytes).is_err() {
            *vault = Vault::from_bytes(&before).map_err(map_keystore)?;
            return Err(internal());
        }
        Ok(result)
    }

    fn persist(&self, vault: &Vault) -> Result<(), CommandError> {
        let bytes = Zeroizing::new(vault.to_bytes().map_err(map_keystore)?);
        match self.store.create(&bytes) {
            Ok(()) => Ok(()),
            Err(StoreError::Exists) => Err(invalid_input()),
            Err(_) => Err(internal()),
        }
    }

    fn ensure_loaded(&self, slot: &mut Loaded) -> Result<(), CommandError> {
        if !matches!(slot, Loaded::Unloaded) {
            return Ok(());
        }
        match self.store.load().map_err(|error| match error {
            // An oversized file is a bad input, not a storage fault; shells
            // report it as INVALID_INPUT rather than INTERNAL.
            StoreError::TooLarge => invalid_input(),
            _ => internal(),
        })? {
            Some(bytes) => {
                let bytes = Zeroizing::new(bytes);
                let vault = Vault::from_bytes(&bytes).map_err(map_keystore)?;
                *slot = Loaded::Ready(Box::new(vault));
            }
            None => *slot = Loaded::Absent,
        }
        Ok(())
    }

    fn lock_vault(&self) -> MutexGuard<'_, Loaded> {
        match self.vault.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_bootstrap(&self) -> MutexGuard<'_, ()> {
        match self.bootstrap.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_preview(&self) -> MutexGuard<'_, Option<Zeroizing<Vec<u8>>>> {
        match self.preview.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

/// Reads the vault-side status fields from a loaded slot.
///
/// Callers must hold the vault lock: the snapshot and any transition it
/// accompanies must come from the same critical section.
fn snapshot_from(slot: &Loaded) -> VaultSnapshot {
    let (state, duress_enabled) = match slot {
        Loaded::Absent => (VaultState::Uninitialized, false),
        Loaded::Unloaded => unreachable!("ensure_loaded sets a state"),
        Loaded::Ready(vault) if vault.is_locked() => (VaultState::Locked, false),
        Loaded::Ready(vault) => (VaultState::Unlocked, vault.has_duress().unwrap_or(false)),
    };
    VaultSnapshot {
        state,
        duress_enabled,
    }
}

fn validate_confirmation(
    mnemonic: &Mnemonic,
    confirm: &[MnemonicConfirmation],
) -> Result<(), CommandError> {
    if confirm.len() != 3 {
        return Err(invalid_input());
    }
    let phrase = mnemonic.phrase().map_err(|_| internal())?;
    let words: Vec<&str> = phrase.split(' ').collect();
    for entry in confirm {
        let expected = words
            .get(usize::from(entry.index))
            .ok_or_else(invalid_input)?;
        if entry.word.trim() != *expected {
            return Err(invalid_input());
        }
    }
    Ok(())
}

fn validate_init(locale: &str, app_version: &str) -> Result<(), CommandError> {
    let locale_ok = !locale.is_empty()
        && locale.len() <= 35
        && locale
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'));
    let version_ok = !app_version.is_empty()
        && app_version.len() <= 64
        && !app_version.chars().any(char::is_control);
    if locale_ok && version_ok {
        Ok(())
    } else {
        Err(invalid_input())
    }
}

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

fn map_keystore(error: KeystoreError) -> CommandError {
    match error {
        KeystoreError::InvalidInput
        | KeystoreError::WeakPassword
        | KeystoreError::DuressSameAsPassword => invalid_input(),
        // The payload authenticated but the recovered entropy is invalid; this
        // comes from Vault::unlock in keel-core's keystore, and older shells
        // always reported it as INTERNAL.
        KeystoreError::Mnemonic(_) => internal(),
        KeystoreError::WrongPassword => CommandError::new(ErrorCode::AuthFailed),
        KeystoreError::Locked => CommandError::new(ErrorCode::VaultLocked),
        _ => internal(),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use keel_contracts::push::NotificationPermission;
    use keel_contracts::vault::MnemonicValidationReason;
    use keel_core::MnemonicError;
    use keel_core::keystore::MAX_KEYSTORE_BYTES;

    use super::*;

    const PASSWORD: &str = "correct horse battery staple";
    const DURESS: &str = "a different secret phrase";

    struct Env;

    impl SessionEnv for Env {
        fn biometric(&self) -> BiometricSnapshot {
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        }

        fn push_state(&self) -> PushState {
            PushState {
                enabled: false,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            }
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    struct TestDir(PathBuf);

    struct FailBiometricEnv;

    impl SessionEnv for FailBiometricEnv {
        fn biometric(&self) -> BiometricSnapshot {
            Env.biometric()
        }

        fn push_state(&self) -> PushState {
            Env.push_state()
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            false
        }
    }

    /// Records each blob reference passed to [`SessionEnv::delete_biometric`].
    struct RecordingEnv {
        calls: Mutex<Vec<String>>,
        delete_ok: bool,
    }

    impl SessionEnv for RecordingEnv {
        fn biometric(&self) -> BiometricSnapshot {
            Env.biometric()
        }

        fn push_state(&self) -> PushState {
            Env.push_state()
        }

        fn delete_biometric(&self, blob_ref: &str) -> bool {
            self.calls
                .lock()
                .expect("calls lock")
                .push(blob_ref.to_string());
            self.delete_ok
        }
    }

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("keel-session-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn open_session(dir: &TestDir) -> VaultSession {
        VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
        )
    }

    fn words() -> Vec<String> {
        Mnemonic::from_entropy(&[0u8; 16])
            .expect("mnemonic")
            .phrase()
            .expect("phrase")
            .split(' ')
            .map(str::to_owned)
            .collect()
    }

    fn import_words(session: &VaultSession, password: &str) -> VaultAddressResponse {
        session
            .import(VaultImportRequest {
                words: words(),
                password: password.to_string(),
            })
            .expect("import")
    }

    fn confirmations(words: &[String]) -> Vec<MnemonicConfirmation> {
        vec![
            MnemonicConfirmation {
                index: 0,
                word: words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: words[11].clone(),
            },
        ]
    }

    #[test]
    fn core_init_reports_contract_version_and_state() {
        let dir = TestDir::new("init");
        let session = open_session(&dir);
        let response = session.core_init("zh-Hans-CN", "0.1.0").expect("init");
        assert_eq!(response.contract_version, CONTRACT_VERSION);
        assert_eq!(response.vault.state, VaultState::Uninitialized);
        assert_eq!(response.vault.biometric, BiometricAvailability::Unsupported);
        assert!(!response.vault.has_pattern);
        assert!(session.core_init("", "0.1.0").is_err());
    }

    #[test]
    fn core_init_rejects_bad_arguments() {
        let dir = TestDir::new("init-args");
        let session = open_session(&dir);

        let cases: Vec<(String, String, bool)> = vec![
            // Bad locale or version: empty, whitespace, control, non-ASCII.
            ("en-US".to_string(), String::new(), false),
            ("en US".to_string(), "0.1.0".to_string(), false),
            ("en-US".to_string(), "0.1.0\n".to_string(), false),
            ("中文".to_string(), "0.1.0".to_string(), false),
            // The limits are byte counts, so one past each is refused.
            ("a".repeat(36), "0.1.0".to_string(), false),
            ("en-US".to_string(), "0".repeat(65), false),
            // Ordinary values, both length limits, and an underscore locale.
            ("zh-Hans-CN".to_string(), "0.1.0".to_string(), true),
            ("a".repeat(35), "0.1.0".to_string(), true),
            ("en-US".to_string(), "0".repeat(64), true),
            ("zh_Hans".to_string(), "0.1.0".to_string(), true),
        ];

        for (locale, version, accepted) in cases {
            let result = session.core_init(&locale, &version);
            if accepted {
                result.unwrap_or_else(|error| {
                    panic!("expected {locale:?}/{version:?} to be accepted, got {error:?}")
                });
            } else {
                assert_eq!(
                    result.expect_err("expected rejection").code,
                    ErrorCode::InvalidInput,
                    "{locale:?}/{version:?} must be rejected as invalid input"
                );
            }
        }
    }

    #[test]
    fn first_run_flow_persists_and_unlocks() {
        let dir = TestDir::new("first-run");
        let session = open_session(&dir);

        let preview = session.preview_mnemonic().expect("preview");
        assert_eq!(preview.words.len(), 12);
        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        let created = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("commit");
        assert!(created.address.starts_with("keel1"));
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(dir.path().join("keystore.v1").exists());

        session.lock().expect("lock");
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            session.unlock("wrong password value").unwrap_err().code,
            ErrorCode::AuthFailed
        );

        let reloaded = open_session(&dir);
        assert_eq!(reloaded.status().expect("status").state, VaultState::Locked);
        assert_eq!(
            reloaded.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn import_rejects_a_second_vault_and_bad_confirmations() {
        let dir = TestDir::new("import");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        let second = session.import(VaultImportRequest {
            words: words(),
            password: "another good password".to_string(),
        });
        assert_eq!(second.unwrap_err().code, ErrorCode::InvalidInput);

        // A bad confirmation needs its own vault-less session: preview is
        // refused once any vault exists.
        let preview_dir = TestDir::new("import-confirm");
        let preview_session = open_session(&preview_dir);
        let preview = preview_session.preview_mnemonic().expect("preview");
        let wrong = vec![MnemonicConfirmation {
            index: 0,
            word: preview.words[1].clone(),
        }];
        let commit = preview_session.commit(VaultCommitRequest {
            password: PASSWORD.to_string(),
            confirm: wrong,
        });
        assert_eq!(commit.unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[test]
    fn change_password_and_exports_use_the_password() {
        let dir = TestDir::new("change");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let exported = session.export_mnemonic(PASSWORD).expect("mnemonic");
        assert_eq!(exported.words, words());
        let key = session.export_wallet_key(PASSWORD).expect("wallet key");
        assert_eq!(key.private_key.len(), 64);
        assert!(key.private_key.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            session
                .export_mnemonic("wrong password value")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session
                .change_password("wrong password value", "a brand new secret")
                .unwrap_err()
                .code,
            ErrorCode::AuthFailed
        );

        session
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        session.lock().expect("lock");
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.unlock("a brand new secret").expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn a_wrong_confirmation_keeps_the_preview_for_a_retry() {
        let dir = TestDir::new("retry");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        let wrong = vec![
            MnemonicConfirmation {
                index: 0,
                word: "zzzz".to_string(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: wrong,
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );

        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        let created = session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("retry commit");
        assert!(created.address.starts_with("keel1"));
    }

    #[test]
    fn oversized_keystore_reports_invalid_input_not_internal() {
        let dir = TestDir::new("oversized-status");
        let session = open_session(&dir);
        std::fs::write(
            dir.path().join("keystore.v1"),
            vec![0u8; MAX_KEYSTORE_BYTES + 1],
        )
        .expect("write");
        assert_eq!(session.status().unwrap_err().code, ErrorCode::InvalidInput);
    }

    #[test]
    fn file_store_rejects_oversized_files_and_wipes_temp_siblings() {
        let dir = TestDir::new("store");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        std::fs::write(store.path(), vec![0u8; MAX_KEYSTORE_BYTES + 1]).expect("write");
        assert!(matches!(store.load(), Err(StoreError::TooLarge)));
        std::fs::remove_file(store.path()).expect("remove");

        std::fs::write(store.path(), b"keystore").expect("write");
        let sibling = dir.path().join("keystore.v1.tmp.123.0");
        std::fs::write(&sibling, b"partial").expect("sibling");
        assert!(store.wipe());
        assert!(!store.path().exists());
        assert!(!sibling.exists());
    }

    #[test]
    fn change_password_respects_duress_and_wipes_on_duress_unlock() {
        let dir = TestDir::new("duress");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert!(
            session
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );

        assert_eq!(
            session.change_password(PASSWORD, DURESS).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        session
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        session.lock().expect("lock");

        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.unlock("a brand new secret").expect("unlock").state,
            VaultState::Unlocked
        );
        session.lock().expect("lock");

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn file_store_create_never_clobbers_and_replace_overwrites() {
        let dir = TestDir::new("store-create");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        store.create(b"first").expect("create");
        assert!(matches!(store.create(b"second"), Err(StoreError::Exists)));
        assert_eq!(std::fs::read(store.path()).expect("read"), b"first");

        store.replace(b"third").expect("replace");
        assert_eq!(std::fs::read(store.path()).expect("read"), b"third");
    }

    #[test]
    fn file_store_discards_empty_placeholders() {
        let dir = TestDir::new("store-empty");
        let store = FileStore::new(dir.path().join("keystore.v1"));

        std::fs::write(store.path(), b"").expect("write");
        assert!(!store.exists());
        assert!(!store.path().exists());
        assert!(store.load().expect("load").is_none());

        std::fs::write(store.path(), b"").expect("write");
        store.cleanup_incomplete();
        assert!(!store.path().exists());
    }

    #[test]
    fn core_init_clears_crash_leftovers() {
        let dir = TestDir::new("init-cleanup");
        let path = dir.path().join("keystore.v1");
        let tmp = dir.path().join("keystore.v1.tmp.123.0");
        std::fs::write(&path, b"").expect("empty claim");
        std::fs::write(&tmp, b"partial").expect("tmp sibling");

        let session = open_session(&dir);
        let response = session.core_init("en", "0.1.0").expect("init");
        assert_eq!(response.vault.state, VaultState::Uninitialized);
        assert!(!path.exists());
        assert!(!tmp.exists());
    }

    #[test]
    fn concurrent_lock_transition_is_reported_exactly_once() {
        use std::sync::Barrier;

        const THREADS: usize = 8;

        let dir = TestDir::new("lock-concurrent");
        let session = Arc::new(open_session(&dir));
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        let barrier = Arc::new(Barrier::new(THREADS));
        let handles: Vec<_> = (0..THREADS)
            .map(|_| {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    session.lock_with_transition().expect("lock")
                })
            })
            .collect();

        let mut transitions = 0;
        for handle in handles {
            let (status, was_unlocked) = handle.join().expect("join");
            assert_eq!(status.state, VaultState::Locked);
            if was_unlocked {
                transitions += 1;
            }
        }
        // Checking the pre-lock state and locking share one critical section,
        // so exactly one caller can observe the unlocked vault.
        assert_eq!(transitions, 1);

        // Further locks stay idempotent and report no transition.
        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(!was_unlocked);
    }

    #[test]
    fn commit_and_lock_race_never_misses_the_unlock_transition() {
        use std::sync::Barrier;

        const ROUNDS: usize = 8;
        const LOCKS: usize = 7;

        for round in 0..ROUNDS {
            let dir = TestDir::new(&format!("commit-lock-race-{round}"));
            let session = Arc::new(open_session(&dir));
            let preview = session.preview_mnemonic().expect("preview");
            let barrier = Arc::new(Barrier::new(LOCKS + 1));

            let commit_handle = {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                let request = VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: confirmations(&preview.words),
                };
                std::thread::spawn(move || {
                    barrier.wait();
                    session.commit(request)
                })
            };
            let lock_handles: Vec<_> = (0..LOCKS)
                .map(|_| {
                    let session = Arc::clone(&session);
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        session.lock_with_transition().expect("lock")
                    })
                })
                .collect();

            let commit_result = commit_handle.join().expect("commit thread");
            let lock_results: Vec<_> = lock_handles
                .into_iter()
                .map(|handle| handle.join().expect("lock thread"))
                .collect();
            let final_state = session.status().expect("status").state;

            // The hard invariant: a lock that saw the vault still locked must
            // never be followed by an unlocked vault. Creation and locking
            // share the bootstrap mutex, so one of them finishes first.
            if lock_results.iter().any(|(_, was_unlocked)| !was_unlocked) {
                assert_ne!(
                    final_state,
                    VaultState::Unlocked,
                    "round {round}: a lock reported no transition yet the vault ended unlocked"
                );
            }

            match commit_result {
                Ok(_) => {
                    // Commit finished first: it installed the unlocked vault,
                    // so exactly one lock observed the transition, the others
                    // were idempotent, and the vault ends locked.
                    assert_eq!(
                        lock_results
                            .iter()
                            .filter(|(_, was_unlocked)| *was_unlocked)
                            .count(),
                        1,
                        "round {round}: commit won, so exactly one lock must report the transition"
                    );
                    assert_eq!(final_state, VaultState::Locked, "round {round}");
                }
                Err(error) => {
                    // A lock finished first and dropped the preview; the vault
                    // was never created and no lock can report a transition.
                    assert_eq!(error.code, ErrorCode::InvalidInput, "round {round}");
                    assert!(
                        lock_results.iter().all(|(_, was_unlocked)| !was_unlocked),
                        "round {round}: no vault was created, so no lock can report a transition"
                    );
                    assert_eq!(final_state, VaultState::Uninitialized, "round {round}");
                }
            }
        }
    }

    #[test]
    fn lock_after_commit_reports_the_unlock_transition() {
        let dir = TestDir::new("serial-commit-lock");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm: confirmations(&preview.words),
            })
            .expect("commit");

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(was_unlocked);
        assert_eq!(session.status().expect("status").state, VaultState::Locked);
    }

    #[test]
    fn lock_before_commit_drops_the_preview_and_blocks_creation() {
        let dir = TestDir::new("serial-lock-commit");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!was_unlocked);

        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm: confirmations(&preview.words),
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!dir.path().join("keystore.v1").exists());
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
    }

    #[test]
    fn lock_after_import_reports_the_unlock_transition() {
        let dir = TestDir::new("serial-import-lock");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Locked);
        assert!(was_unlocked);
    }

    #[test]
    fn lock_finished_before_import_lets_the_import_create() {
        let dir = TestDir::new("serial-lock-then-import");
        let session = open_session(&dir);

        let (status, was_unlocked) = session.lock_with_transition().expect("lock");
        assert_eq!(status.state, VaultState::Uninitialized);
        assert!(!was_unlocked);

        // The import's generation snapshot is taken after the lock completed,
        // so the (no-op) lock does not invalidate it.
        let created = import_words(&session, PASSWORD);
        assert!(created.address.starts_with("keel1"));
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );
        assert!(dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn lock_queued_behind_import_cannot_leave_an_unlocked_vault() {
        use std::sync::Barrier;

        const ROUNDS: usize = 8;

        for round in 0..ROUNDS {
            let dir = TestDir::new(&format!("import-lock-queued-{round}"));
            let session = Arc::new(open_session(&dir));
            // Hold bootstrap so the import and the lock both queue behind it.
            let hold = session.lock_bootstrap();
            let barrier = Arc::new(Barrier::new(2));

            let import_handle = {
                let session = Arc::clone(&session);
                let barrier = Arc::clone(&barrier);
                let request = VaultImportRequest {
                    words: words(),
                    password: PASSWORD.to_string(),
                };
                std::thread::spawn(move || {
                    // The hook runs after the import's generation snapshot, so
                    // the lock below can never complete before that snapshot.
                    session.import_with_snapshot_hook(request, || {
                        barrier.wait();
                    })
                })
            };
            barrier.wait();

            let lock_handle;
            if round % 2 == 0 {
                // Release bootstrap before queueing the lock: the import
                // acquires it first and must be seen as unlocked.
                drop(hold);
                lock_handle = {
                    let session = Arc::clone(&session);
                    std::thread::spawn(move || session.lock_with_transition().expect("lock"))
                };
            } else {
                // Queue the lock before releasing bootstrap so the two race;
                // either serialization is legal and each has its own hard
                // assertion below.
                lock_handle = {
                    let session = Arc::clone(&session);
                    std::thread::spawn(move || session.lock_with_transition().expect("lock"))
                };
                drop(hold);
            }

            let import_result = import_handle.join().expect("import thread");
            let (status, was_unlocked) = lock_handle.join().expect("lock thread");
            let final_state = session.status().expect("status").state;

            match import_result {
                Ok(_) => {
                    // Reverse consistency: a successful import installed an
                    // unlocked vault, so the queued lock must have observed
                    // the transition and the vault ends locked.
                    assert!(
                        was_unlocked,
                        "round {round}: a successful import must make the lock report the transition"
                    );
                    assert_eq!(status.state, VaultState::Locked, "round {round}");
                    assert_eq!(final_state, VaultState::Locked, "round {round}");
                    assert!(dir.path().join("keystore.v1").exists());
                }
                Err(error) => {
                    // The lock finished after the import's snapshot: the
                    // import must be refused before any existence check,
                    // parsing, or write.
                    assert_eq!(error.code, ErrorCode::InvalidInput, "round {round}");
                    assert!(!was_unlocked, "round {round}");
                    assert_eq!(status.state, VaultState::Uninitialized, "round {round}");
                    assert_eq!(final_state, VaultState::Uninitialized, "round {round}");
                    assert!(
                        !dir.path().join("keystore.v1").exists(),
                        "round {round}: a refused import must not write"
                    );
                }
            }
        }
    }

    #[test]
    fn lock_generation_advances_only_on_successful_transitions() {
        let dir = TestDir::new("lock-generation");
        let session = open_session(&dir);
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 0);

        session.lock_with_transition().expect("lock");
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 1);
        session.lock_with_transition().expect("lock");
        assert_eq!(session.lock_generation.load(Ordering::SeqCst), 2);

        // A lock that fails while loading the vault must not advance it.
        let corrupt_dir = TestDir::new("lock-generation-corrupt");
        let corrupt = open_session(&corrupt_dir);
        std::fs::write(corrupt_dir.path().join("keystore.v1"), b"not a keystore").expect("write");
        assert_eq!(
            corrupt.lock_with_transition().unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(corrupt.lock_generation.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn lock_discards_a_pending_preview() {
        let dir = TestDir::new("lock-preview");
        let session = open_session(&dir);
        let preview = session.preview_mnemonic().expect("preview");
        session.lock().expect("lock");

        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: preview.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: preview.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: preview.words[11].clone(),
            },
        ];
        assert_eq!(
            session
                .commit(VaultCommitRequest {
                    password: PASSWORD.to_string(),
                    confirm,
                })
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert!(!dir.path().join("keystore.v1").exists());

        // Locking cleared the stale entropy, not the create flow itself.
        let fresh = session.preview_mnemonic().expect("preview");
        let confirm = vec![
            MnemonicConfirmation {
                index: 0,
                word: fresh.words[0].clone(),
            },
            MnemonicConfirmation {
                index: 5,
                word: fresh.words[5].clone(),
            },
            MnemonicConfirmation {
                index: 11,
                word: fresh.words[11].clone(),
            },
        ];
        session
            .commit(VaultCommitRequest {
                password: PASSWORD.to_string(),
                confirm,
            })
            .expect("commit after a fresh preview");
    }

    #[test]
    fn preview_is_rejected_once_a_vault_exists() {
        let dir = TestDir::new("preview-exists");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        assert_eq!(
            session.preview_mnemonic().unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn duress_wipe_fails_closed_when_biometric_delete_fails() {
        let dir = TestDir::new("duress-bio-fail");
        let session = VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(FailBiometricEnv),
        );
        import_words(&session, PASSWORD);

        assert_eq!(
            session
                .consume_duress_wipe(Some("bio-ref".to_string()))
                .unwrap_err()
                .code,
            ErrorCode::Internal
        );
        // The keystore file is still destroyed, but the surviving keychain key
        // keeps unlock closed for this process.
        assert!(!dir.path().join("keystore.v1").exists());
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn duress_unlock_deletes_biometric_blob() {
        let dir = TestDir::new("duress-bio-blob");
        let path = dir.path().join("keystore.v1");

        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        assert!(
            vault
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );
        vault.set_biometric_blob_for_test("bio-ref");
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = Arc::new(RecordingEnv {
            calls: Mutex::new(Vec::new()),
            delete_ok: true,
        });
        let session = VaultSession::new(FileStore::new(path.clone()), env.clone());

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            *env.calls.lock().expect("calls"),
            vec!["bio-ref".to_string()]
        );
        assert!(!path.exists());
    }

    #[test]
    fn duress_wipe_failure_still_revokes_key_and_blocks_unlock() {
        let dir = TestDir::new("duress-bio-wipe-fail");
        let path = dir.path().join("keystore.v1");

        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let mut vault = Vault::create(&mnemonic, PASSWORD).expect("create");
        assert!(
            vault
                .enable_duress(PASSWORD, DURESS)
                .expect("enable")
                .is_none()
        );
        vault.set_biometric_blob_for_test("bio-ref");
        std::fs::write(&path, vault.to_bytes().expect("bytes")).expect("write");

        let env = Arc::new(RecordingEnv {
            calls: Mutex::new(Vec::new()),
            delete_ok: true,
        });
        let session = VaultSession::new(FileStore::new(path.clone()), env.clone());

        // Load the vault into memory before making the store un-wipable, so the
        // duress path reaches the wipe branch instead of failing at load.
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );

        std::fs::remove_file(&path).expect("remove");
        std::fs::create_dir(&path).expect("dir");

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(
            *env.calls.lock().expect("calls"),
            vec!["bio-ref".to_string()]
        );
        assert_eq!(
            session.unlock(PASSWORD).unwrap_err().code,
            ErrorCode::Internal
        );
    }

    fn validate(session: &VaultSession, words: Vec<String>) -> MnemonicValidationReason {
        session
            .validate_mnemonic(VaultValidateMnemonicRequest { words })
            .expect("validate")
            .reason
    }

    #[test]
    fn validate_mnemonic_reports_each_reason() {
        let dir = TestDir::new("validate-reasons");
        let session = open_session(&dir);

        assert_eq!(validate(&session, words()), MnemonicValidationReason::Ok);

        let mut short = words();
        short.pop();
        assert_eq!(
            validate(&session, short),
            MnemonicValidationReason::WordCount
        );
        assert_eq!(
            validate(&session, Vec::new()),
            MnemonicValidationReason::WordCount
        );

        let mut unknown = words();
        unknown[0] = "zzzz".to_string();
        assert_eq!(
            validate(&session, unknown),
            MnemonicValidationReason::WordList
        );

        let mut checksum = words();
        checksum[11] = "abandon".to_string();
        assert_eq!(
            validate(&session, checksum),
            MnemonicValidationReason::Checksum
        );
    }

    #[test]
    fn validate_mnemonic_trims_and_lowercases_without_touching_storage() {
        let dir = TestDir::new("validate-normalize");
        let session = open_session(&dir);
        let mut mixed = words();
        mixed[0] = "  ABANDON ".to_string();
        mixed[11] = "\tAbout\t".to_string();

        assert_eq!(validate(&session, mixed), MnemonicValidationReason::Ok);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn validate_mnemonic_never_echoes_words() {
        let request = VaultValidateMnemonicRequest { words: words() };
        let output = format!("{request:?}");
        assert!(!output.contains("abandon"));
        assert!(!output.contains("about"));

        let response = VaultValidateMnemonicResponse {
            reason: MnemonicValidationReason::WordList,
        };
        let output = format!("{response:?}");
        assert!(output.contains("WordList"));
        assert!(!output.contains("abandon"));
    }

    #[test]
    fn unlock_checks_the_password_even_when_already_unlocked() {
        let dir = TestDir::new("unlock-verify");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        assert_eq!(
            session.unlock("wrong password value").unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(session.status().expect("status").state, VaultState::Locked);

        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
        assert_eq!(
            session.unlock(PASSWORD).expect("unlock").state,
            VaultState::Unlocked
        );
    }

    #[test]
    fn duress_password_wipes_even_when_already_unlocked() {
        let dir = TestDir::new("duress-unlocked");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);
        session.enable_duress(PASSWORD, DURESS).expect("enable");
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Unlocked
        );

        assert_eq!(
            session.unlock(DURESS).unwrap_err().code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            session.status().expect("status").state,
            VaultState::Uninitialized
        );
        assert!(!dir.path().join("keystore.v1").exists());
    }

    #[test]
    fn keystore_errors_map_to_command_codes() {
        assert_eq!(
            map_keystore(KeystoreError::WeakPassword).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            map_keystore(KeystoreError::Mnemonic(MnemonicError::UnknownWord)).code,
            ErrorCode::Internal
        );
        assert_eq!(
            map_keystore(KeystoreError::WrongPassword).code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            map_keystore(KeystoreError::DuressSameAsPassword).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            map_keystore(KeystoreError::Locked).code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            map_keystore(KeystoreError::Corrupt).code,
            ErrorCode::Internal
        );
        assert_eq!(
            map_keystore(KeystoreError::Destroyed).code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn corrupt_keystore_reports_internal_not_uninitialized() {
        let dir = TestDir::new("corrupt");
        let session = open_session(&dir);
        std::fs::write(dir.path().join("keystore.v1"), b"not a keystore").expect("write");

        let error = session.status().expect_err("corrupt file must not load");
        assert_eq!(error.code, ErrorCode::Internal);
        assert_ne!(error.code, ErrorCode::VaultUninitialized);
    }

    #[test]
    fn validate_confirmation_trims_rejects_case_and_out_of_bounds_index() {
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        let phrase = mnemonic.phrase().expect("phrase");
        let words: Vec<&str> = phrase.split(' ').collect();
        assert_eq!(words.len(), 12);

        let trimmed = vec![
            MnemonicConfirmation {
                index: 0,
                word: format!("  {} ", words[0]),
            },
            MnemonicConfirmation {
                index: 1,
                word: words[1].to_string(),
            },
            MnemonicConfirmation {
                index: 2,
                word: words[2].to_string(),
            },
        ];
        validate_confirmation(&mnemonic, &trimmed).expect("surrounding spaces are trimmed");

        let mut capitalized = words[0].to_string();
        capitalized.replace_range(..1, &words[0][..1].to_ascii_uppercase());
        let upper = vec![
            MnemonicConfirmation {
                index: 0,
                word: capitalized,
            },
            MnemonicConfirmation {
                index: 1,
                word: words[1].to_string(),
            },
            MnemonicConfirmation {
                index: 2,
                word: words[2].to_string(),
            },
        ];
        assert_eq!(
            validate_confirmation(&mnemonic, &upper).unwrap_err().code,
            ErrorCode::InvalidInput
        );

        // A 12-word phrase only has indices 0..=11; anything above is out of bounds.
        for index in [12, u8::MAX] {
            let out_of_bounds = vec![
                MnemonicConfirmation {
                    index: 0,
                    word: words[0].to_string(),
                },
                MnemonicConfirmation {
                    index: 1,
                    word: words[1].to_string(),
                },
                MnemonicConfirmation {
                    index,
                    word: words[0].to_string(),
                },
            ];
            assert_eq!(
                validate_confirmation(&mnemonic, &out_of_bounds)
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput
            );
        }
    }

    #[cfg(unix)]
    fn assert_owner_only(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)
            .expect("keystore metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "keystore file must stay owner-only");
    }

    #[cfg(not(unix))]
    fn assert_owner_only(_path: &Path) {}

    #[test]
    fn keystore_file_is_owner_only_and_leaves_no_temp_files() {
        let dir = TestDir::new("permissions");
        let session = open_session(&dir);
        import_words(&session, PASSWORD);

        let path = dir.path().join("keystore.v1");
        assert_owner_only(&path);

        session
            .change_password(PASSWORD, "another secret")
            .expect("change password");
        assert_owner_only(&path);

        for entry in std::fs::read_dir(dir.path()).expect("read dir") {
            let name = entry.expect("dir entry").file_name();
            assert!(
                !name.to_string_lossy().starts_with("keystore.v1.tmp"),
                "leftover temp file: {name:?}"
            );
        }
    }

    #[test]
    fn wiping_a_missing_file_is_idempotent() {
        let dir = TestDir::new("wipe-missing");
        let store = FileStore::new(dir.path().join("missing.v1"));

        assert!(store.wipe());
        assert!(!store.path().exists());
        assert!(store.wipe());
    }
}
