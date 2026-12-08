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

/// Keychain service under which the iOS biometric key item is stored.
///
/// Centralized so a later naming decision (B1) only touches this constant.
pub const BIOMETRIC_KEYCHAIN_SERVICE: &str = "com.huaxia.keel.biometric";

/// Maximum byte length accepted for a Keychain service or account name.
const MAX_KEYCHAIN_NAME_BYTES: usize = 128;

/// `errSecItemNotFound` from Security.framework: a missing item is not an
/// error for deletion.
#[cfg(any(target_os = "ios", test))]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[cfg(any(target_os = "ios", test))]
fn is_item_not_found(code: i32) -> bool {
    code == ERR_SEC_ITEM_NOT_FOUND
}

/// Accepts a non-empty UTF-8 name of at most 128 bytes with no control
/// characters. Used for both the service and the account (`blob_ref`).
fn is_valid_keychain_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= MAX_KEYCHAIN_NAME_BYTES && !name.chars().any(char::is_control)
}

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

/// Keychain deletion primitive backed by Security.framework.
///
/// A generic-password item is addressed by class + service + account; the
/// creation-time attributes (`WhenUnlockedThisDeviceOnly`,
/// `biometryCurrentSet`) are not part of the delete query, and no
/// synchronizable attribute is added.
#[cfg(target_os = "ios")]
mod ios_keychain {
    use keel_platform::{PlatformError, PlatformErrorCode};
    use security_framework::passwords::delete_generic_password;

    use super::is_item_not_found;

    pub(super) fn delete_item(service: &str, account: &str) -> Result<(), PlatformError> {
        match delete_generic_password(service, account) {
            Ok(()) => Ok(()),
            // Deleting an item that does not exist is a successful delete.
            Err(error) if is_item_not_found(error.code()) => Ok(()),
            Err(_) => Err(PlatformError::new(PlatformErrorCode::Internal)),
        }
    }
}

/// iOS platform shell.
#[derive(Default)]
pub struct IosPlatform {
    lifecycle_sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
}

impl IosPlatform {
    /// Deletes the biometric key item for `account` (the core's `blob_ref`)
    /// under `service`, normally [`BIOMETRIC_KEYCHAIN_SERVICE`].
    ///
    /// The iOS shell calls this from `IosSessionEnv::delete_biometric`. A
    /// missing item counts as success; any other OSStatus becomes a
    /// `PlatformError` so the shell maps it to `false` (fail closed). Invalid
    /// names are rejected before Keychain is touched.
    pub fn delete_keychain_item(&self, service: &str, account: &str) -> Result<(), PlatformError> {
        if !is_valid_keychain_name(service) || !is_valid_keychain_name(account) {
            return Err(PlatformError::new(PlatformErrorCode::Internal));
        }
        #[cfg(target_os = "ios")]
        {
            ios_keychain::delete_item(service, account)
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
    }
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
    use super::{
        BIOMETRIC_KEYCHAIN_SERVICE, IosPlatform, MAX_KEYCHAIN_NAME_BYTES, is_item_not_found,
        is_strong_biometry_type, is_valid_keychain_name, map_la_error_code,
    };
    use keel_platform::{
        AppLifecycle, BioStatus, BiometricVault, PlatformErrorCode, PushPermission, PushRegistrar,
        PushStatus, SecureScreen,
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
    fn item_not_found_counts_as_a_successful_delete() {
        assert!(is_item_not_found(-25300));
        for code in [0, -25299, -25308, 1] {
            assert!(
                !is_item_not_found(code),
                "code {code} is not item-not-found"
            );
        }
    }

    #[test]
    fn validates_keychain_names() {
        assert!(is_valid_keychain_name(BIOMETRIC_KEYCHAIN_SERVICE));
        assert!(is_valid_keychain_name(&"a".repeat(MAX_KEYCHAIN_NAME_BYTES)));
        assert!(!is_valid_keychain_name(""));
        assert!(!is_valid_keychain_name(
            &"a".repeat(MAX_KEYCHAIN_NAME_BYTES + 1)
        ));
        assert!(!is_valid_keychain_name("line\nbreak"));
        assert!(!is_valid_keychain_name("nul\0byte"));
        assert!(!is_valid_keychain_name("tab\tname"));
    }

    #[test]
    fn delete_keychain_item_rejects_bad_input_before_keychain() {
        let platform = IosPlatform::default();
        for (service, account) in [
            ("", "acct"),
            ("svc", ""),
            ("bad\nservice", "acct"),
            ("svc", "bad\naccount"),
        ] {
            assert_eq!(
                platform
                    .delete_keychain_item(service, account)
                    .map_err(|error| error.code()),
                Err(PlatformErrorCode::Internal),
                "input ({service:?}, {account:?}) should be rejected"
            );
        }
        let too_long = "a".repeat(MAX_KEYCHAIN_NAME_BYTES + 1);
        assert_eq!(
            platform
                .delete_keychain_item("svc", &too_long)
                .map_err(|error| error.code()),
            Err(PlatformErrorCode::Internal)
        );
    }

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn delete_keychain_item_is_stubbed_off_ios() {
        let platform = IosPlatform::default();
        assert_eq!(
            platform
                .delete_keychain_item(BIOMETRIC_KEYCHAIN_SERVICE, "blob-ref")
                .map_err(|error| error.code()),
            Err(PlatformErrorCode::NotConfigured)
        );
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
