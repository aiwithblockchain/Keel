#![forbid(unsafe_code)]

//! Placeholder iOS implementation of the shared platform traits.
//!
//! This crate is currently a stub: no Security.framework or objc2 FFI is
//! linked, and no OS APIs are wired yet. A real implementation will need FFI;
//! at that point revisit `#![forbid(unsafe_code)]` in this crate rather than
//! placing unsafe code elsewhere. The client shell replaces these stubs when
//! the iOS platform layer is implemented.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

/// iOS platform stub.
#[derive(Default)]
pub struct IosPlatform {
    lifecycle_sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
}

#[async_trait]
impl BiometricVault for IosPlatform {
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
impl PushRegistrar for IosPlatform {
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

    async fn set_enabled(&self, _enabled: bool) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }
}

impl SecureScreen for IosPlatform {
    fn set_secure(&self, _secure: bool) {}
}

impl AppLifecycle for IosPlatform {
    fn set_sink(&self, sink: Option<Arc<dyn LifecycleSink>>) {
        match self.lifecycle_sink.lock() {
            Ok(mut slot) => *slot = sink,
            Err(poisoned) => *poisoned.into_inner() = sink,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::IosPlatform;
    use keel_platform::{
        AppLifecycle, BioStatus, BiometricVault, PushPermission, PushRegistrar, PushStatus,
        SecureScreen,
    };

    #[test]
    fn implements_all_platform_traits() {
        fn assert_traits<T: BiometricVault + PushRegistrar + SecureScreen + AppLifecycle>() {}
        assert_traits::<IosPlatform>();
    }

    #[test]
    fn reports_unsupported_biometrics() {
        let platform = IosPlatform::default();
        assert_eq!(BiometricVault::status(&platform), BioStatus::Unsupported);
    }

    #[test]
    fn reports_push_not_configured() {
        let platform = IosPlatform::default();
        assert_eq!(
            PushRegistrar::status(&platform),
            PushStatus {
                enabled: false,
                permission: PushPermission::Undetermined,
                token_available: false,
            }
        );
    }
}
