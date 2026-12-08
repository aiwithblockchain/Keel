#![deny(unsafe_code)]

//! iOS implementation of the shared platform traits.
//!
//! Biometric availability is queried through LocalAuthentication (A2a);
//! `wrap`, `unwrap` and `delete` are still stubs (A2b). Unsafe FFI is
//! confined to the private [`ios_biometrics`] module so every other module
//! stays under `deny(unsafe_code)`.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

/// `LAError` codes relevant to biometric availability.
///
/// Raw values are used so the mapping can be unit-tested on non-iOS hosts,
/// where the LocalAuthentication bindings are not compiled.
#[cfg(any(target_os = "ios", test))]
const LA_ERROR_PASSCODE_NOT_SET: isize = -5;
#[cfg(any(target_os = "ios", test))]
const LA_ERROR_BIOMETRY_NOT_ENROLLED: isize = -7;

/// `LABiometryType` raw values that provide strong (class 3) biometrics.
#[cfg(any(target_os = "ios", test))]
const LABIOMETRY_TYPE_TOUCH_ID: isize = 1;
#[cfg(any(target_os = "ios", test))]
const LABIOMETRY_TYPE_FACE_ID: isize = 2;
#[cfg(any(target_os = "ios", test))]
const LABIOMETRY_TYPE_OPTIC_ID: isize = 4;

/// Maps an `NSError.code` returned by `canEvaluatePolicy:error:` (in
/// `LAErrorDomain`) to a platform status.
///
/// Mirrors Android's `biometricStatus`: states that need user action
/// (biometrics not enrolled, device passcode not set) are reported as
/// `NotEnrolled`; hardware/policy unavailability, lockout and anything
/// unknown are reported as `Unsupported`.
#[cfg(any(target_os = "ios", test))]
fn map_la_error_code(code: isize) -> BioStatus {
    match code {
        LA_ERROR_PASSCODE_NOT_SET | LA_ERROR_BIOMETRY_NOT_ENROLLED => BioStatus::NotEnrolled,
        _ => BioStatus::Unsupported,
    }
}

/// Face ID, Touch ID and Optic ID are strong (class 3) biometrics; `None`
/// and future/unknown types are not treated as strong.
#[cfg(any(target_os = "ios", test))]
fn is_strong_biometry_type(raw: isize) -> bool {
    matches!(
        raw,
        LABIOMETRY_TYPE_TOUCH_ID | LABIOMETRY_TYPE_FACE_ID | LABIOMETRY_TYPE_OPTIC_ID
    )
}

/// LocalAuthentication-backed biometric availability check.
///
/// `LAContext` may be created and queried from any thread; the framework owns
/// prompt presentation when evaluating (and `canEvaluatePolicy:error:` itself
/// never prompts). A fresh context is used per query and invalidated
/// afterwards so no evaluation state outlives the check.
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
mod ios_biometrics {
    use keel_platform::BioStatus;
    use objc2_local_authentication::{LAContext, LAPolicy};

    use super::{is_strong_biometry_type, map_la_error_code};

    pub(super) fn status() -> BioStatus {
        // SAFETY: `LAContext::new` returns a valid retained Objective-C
        // object. Every method below is called on that live context, and the
        // context is invalidated before it is released at the end of scope.
        unsafe {
            let context = LAContext::new();
            let result =
                context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics);
            let status = match result {
                Ok(()) => BioStatus::Available {
                    strong: is_strong_biometry_type(context.biometryType().0),
                },
                Err(error) => map_la_error_code(error.code()),
            };
            context.invalidate();
            status
        }
    }
}

/// iOS platform shell.
#[derive(Default)]
pub struct IosPlatform {
    lifecycle_sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
}

#[async_trait]
impl BiometricVault for IosPlatform {
    fn status(&self) -> BioStatus {
        #[cfg(target_os = "ios")]
        {
            ios_biometrics::status()
        }
        #[cfg(not(target_os = "ios"))]
        {
            BioStatus::Unsupported
        }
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
    use super::{IosPlatform, is_strong_biometry_type, map_la_error_code};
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
    fn reports_unsupported_biometrics_on_non_ios() {
        let platform = IosPlatform::default();
        assert_eq!(BiometricVault::status(&platform), BioStatus::Unsupported);
    }

    #[test]
    fn maps_la_error_codes_like_android() {
        for code in [-5, -7] {
            assert_eq!(
                map_la_error_code(code),
                BioStatus::NotEnrolled,
                "LAError {code} should be NotEnrolled"
            );
        }
        for code in [-6, -8, -9, -10, -11, -12, -13, -14, -1004, 0, 42] {
            assert_eq!(
                map_la_error_code(code),
                BioStatus::Unsupported,
                "LAError {code} should be Unsupported"
            );
        }
    }

    #[test]
    fn only_face_touch_and_optic_id_are_strong() {
        for raw in [1, 2, 4] {
            assert!(is_strong_biometry_type(raw), "type {raw} should be strong");
        }
        for raw in [0, 3, 5, -1] {
            assert!(
                !is_strong_biometry_type(raw),
                "type {raw} should not be strong"
            );
        }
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
