use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::vault::{
    MnemonicPreviewResponse, VaultAddressResponse, VaultCommitRequest, VaultImportRequest,
    VaultLockReason, VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use keel_platform::PlatformError;
use keel_platform_ios::IosPlatform;
use keel_session::{FileStore, SessionEnv, VaultSession};
use zeroize::Zeroizing;

use crate::error;
use crate::session_env::IosSessionEnv;
use crate::storage::SECURE_DIR;

const KEYSTORE_FILE: &str = "keystore.v1";

/// Mirrors the Android shell: argument errors must win over a missing data
/// directory, so this runs before `session()`.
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

/// Shared kernel state owned by the Tauri app.
struct CoreInner {
    /// Platform primitive shared with [`IosSessionEnv`]; the session uses it
    /// for Keychain deletion during a duress wipe.
    platform: Arc<IosPlatform>,
    /// Resolved once at setup. A failure here makes every command fail closed
    /// with `INTERNAL` instead of panicking.
    data_dir: Result<PathBuf, PlatformError>,
    /// Command semantics shared with the other shells; built lazily because
    /// construction needs the data directory.
    session: OnceLock<VaultSession>,
}

/// Shared core state owned by the Tauri app.
#[derive(Clone)]
pub struct CoreState {
    inner: Arc<CoreInner>,
}

impl CoreState {
    pub fn new(data_dir: Result<PathBuf, PlatformError>) -> Self {
        Self {
            inner: Arc::new(CoreInner {
                // `IosPlatform` exposes `Default` as its constructor.
                platform: Arc::new(IosPlatform::default()),
                data_dir,
                session: OnceLock::new(),
            }),
        }
    }

    /// Mirrors Android: blocking work runs off the async runtime.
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

    pub fn preview_mnemonic(&self) -> Result<MnemonicPreviewResponse, CommandError> {
        self.inner.session()?.preview_mnemonic()
    }

    /// Idempotent: clears the stored preview entropy; a missing data directory
    /// is reported as `INTERNAL` like every other command.
    pub fn cancel_preview(&self) -> Result<(), CommandError> {
        self.inner.session()?.cancel_preview();
        Ok(())
    }

    pub fn validate_mnemonic(
        &self,
        request: VaultValidateMnemonicRequest,
    ) -> Result<VaultValidateMnemonicResponse, CommandError> {
        self.inner.session()?.validate_mnemonic(request)
    }

    pub async fn commit(
        &self,
        request: VaultCommitRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.session()?.commit(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn import(
        &self,
        request: VaultImportRequest,
    ) -> Result<VaultAddressResponse, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.session()?.import(request))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn status(&self) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.vault_status())
            .await
            .map_err(|_| error::internal())?
    }

    /// The password is wrapped in `Zeroizing` before crossing into the blocking
    /// worker, so the owned copy is cleared as soon as the command returns.
    pub async fn unlock(&self, password: String) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        let password = Zeroizing::new(password);
        tauri::async_runtime::spawn_blocking(move || inner.unlock(&password))
            .await
            .map_err(|_| error::internal())?
    }

    pub async fn lock(&self, reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn_blocking(move || inner.lock_with_reason(reason))
            .await
            .map_err(|_| error::internal())?
    }
}

impl CoreInner {
    /// Idempotent: the session is a `OnceLock`, so repeated calls (for example
    /// after a WebView reload) reuse it instead of rebuilding it. Argument
    /// errors run first, so bad input wins over missing storage.
    fn init(&self, locale: &str, app_version: &str) -> Result<CoreInitResponse, CommandError> {
        validate_init(locale, app_version)?;
        self.session()?.core_init(locale, app_version)
    }

    fn vault_status(&self) -> Result<VaultStatus, CommandError> {
        self.session()?.status()
    }

    fn unlock(&self, password: &str) -> Result<VaultStatus, CommandError> {
        self.session()?.unlock(password)
    }

    /// Stage A1 does not consume the unlock→lock transition (no event is
    /// emitted yet), but it still goes through `lock_with_transition` so the
    /// shared session owns the transition semantics.
    fn lock_with_reason(&self, _reason: VaultLockReason) -> Result<VaultStatus, CommandError> {
        self.session()?
            .lock_with_transition()
            .map(|(status, _was_unlocked)| status)
    }

    fn session(&self) -> Result<&VaultSession, CommandError> {
        if let Some(session) = self.session.get() {
            return Ok(session);
        }
        let data_dir = self.data_dir.as_ref().map_err(|_| error::internal())?;
        let path = data_dir.join(SECURE_DIR).join(KEYSTORE_FILE);
        let env: Arc<dyn SessionEnv> = Arc::new(IosSessionEnv::new(self.platform.clone()));
        let _ = self
            .session
            .set(VaultSession::new(FileStore::new(path), env));
        self.session.get().ok_or_else(error::internal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use keel_contracts::error::ErrorCode;
    use keel_contracts::vault::VaultState;
    use keel_platform::PlatformErrorCode;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-ios-core-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn missing_storage() -> Result<PathBuf, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::Internal))
    }

    fn core_inner(data_dir: Result<PathBuf, PlatformError>) -> CoreInner {
        CoreInner {
            platform: Arc::new(IosPlatform::default()),
            data_dir,
            session: OnceLock::new(),
        }
    }

    #[test]
    fn core_init_is_idempotent_and_keeps_the_same_session() {
        let dir = temp_dir("init-idempotent");
        let inner = core_inner(Ok(dir.clone()));

        let first = inner.init("en-US", "0.1.0").unwrap();
        assert!(matches!(first.vault.state, VaultState::Uninitialized));
        let session = inner.session.get().expect("session is built");

        let second = inner.init("en-US", "0.1.0").unwrap();
        assert_eq!(second.contract_version, first.contract_version);
        assert!(matches!(second.vault.state, VaultState::Uninitialized));
        let session_again = inner.session.get().expect("session is built");
        assert!(
            std::ptr::eq(session, session_again),
            "the session must not be rebuilt"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_validates_arguments_through_the_session() {
        let dir = temp_dir("init-arguments");
        let inner = core_inner(Ok(dir.clone()));
        assert_eq!(
            inner.init("", "0.1.0").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            inner.init("en-US", "").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_storage_with_bad_arguments_is_invalid_input() {
        // Argument validation runs before `session()`, so a broken data
        // directory cannot mask an input error as INTERNAL.
        let inner = core_inner(missing_storage());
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
    fn commands_fail_closed_without_storage() {
        let inner = core_inner(missing_storage());
        assert_eq!(inner.vault_status().unwrap_err().code, ErrorCode::Internal);
        assert_eq!(
            inner.init("en-US", "0.1.0").unwrap_err().code,
            ErrorCode::Internal
        );
        assert_eq!(inner.session().err().unwrap().code, ErrorCode::Internal);
    }
}
