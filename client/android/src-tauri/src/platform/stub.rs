//! Non-Android placeholder so the shell crate compiles and tests on a host.
//!
//! The Android build replaces this module with the JNI-backed implementation.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

#[derive(Default)]
pub struct AndroidPlatform {
    sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
}

/// Stable alias used by the Android implementation; kept for cross-platform
/// compilation and static checks.
pub const BIO_BLOB_REF: &str = "keel.mwk.v1";

impl AndroidPlatform {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn app_data_dir(&self) -> Result<PathBuf, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    #[allow(dead_code)]
    pub fn lifecycle_clock_ms(&self) -> Result<u64, PlatformError> {
        Ok(crate::core::monotonic_ms())
    }

    pub fn clear_clipboard(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    pub fn read_clipboard_text(&self) -> Result<Option<String>, PlatformError> {
        Ok(None)
    }

    pub fn clear_clipboard_if_hash(&self, _expected: &str) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn permission_state(&self, kind: &str) -> crate::platform::PermissionInfo {
        crate::platform::PermissionInfo::unsupported(kind)
    }

    pub fn request_permission(
        &self,
        kind: &str,
    ) -> Result<crate::platform::PermissionInfo, PlatformError> {
        Ok(crate::platform::PermissionInfo::unsupported(kind))
    }

    pub fn open_app_settings(&self, _notifications: bool) -> Result<bool, PlatformError> {
        Ok(false)
    }

    /// Scanner support as `(supported, torch)`.
    pub fn scan_capabilities(&self) -> (bool, bool) {
        (false, false)
    }

    /// No camera on the host build; a start is always refused.
    pub fn scan_start(&self) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn scan_stop(&self) -> Result<(), PlatformError> {
        Ok(())
    }

    pub fn scan_torch(&self, _on: bool) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn open_external(&self, _url: &str) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn delete_biometric_key(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    pub async fn wrap_with_mode(
        &self,
        _mwk: &[u8],
        _replace_existing: bool,
    ) -> Result<BioBlob, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    pub fn dispatch(&self, event: LifecycleEvent) {
        let sink = match self.sink.lock() {
            Ok(slot) => slot.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        if let Some(sink) = sink {
            sink.on_lifecycle_event(event);
        }
    }
}

#[async_trait]
impl BiometricVault for AndroidPlatform {
    fn status(&self) -> BioStatus {
        BioStatus::Unsupported
    }

    async fn wrap(&self, _mwk: &[u8]) -> Result<BioBlob, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    async fn unwrap(&self, _blob: &BioBlob) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    async fn delete(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }
}

#[async_trait]
impl PushRegistrar for AndroidPlatform {
    fn status(&self) -> PushStatus {
        PushStatus {
            enabled: false,
            permission: PushPermission::Undetermined,
            token_available: false,
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        None
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        if enabled {
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        } else {
            Ok(())
        }
    }
}

impl SecureScreen for AndroidPlatform {
    fn set_secure(&self, _secure: bool) {}
}

impl AppLifecycle for AndroidPlatform {
    fn set_sink(&self, sink: Option<Arc<dyn LifecycleSink>>) {
        match self.sink.lock() {
            Ok(mut slot) => *slot = sink,
            Err(poisoned) => *poisoned.into_inner() = sink,
        }
    }
}
