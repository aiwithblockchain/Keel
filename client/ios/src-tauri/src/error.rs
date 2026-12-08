use keel_contracts::error::{CommandError, ErrorCode};
use keel_platform::{PlatformError, PlatformErrorCode};

pub fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// Maps a platform biometric failure to the command contract.
///
/// iOS never produces `Lockout` (`LAError.BiometryLockout` is reported as
/// `StrongUnavailable` because only the device passcode clears it), but the
/// variant is still mapped defensively so a future platform change cannot fall
/// through to `INTERNAL`.
pub fn biometric_error(error: PlatformError) -> CommandError {
    let code = match error.code() {
        PlatformErrorCode::UserCancel => ErrorCode::BiometricCancelled,
        PlatformErrorCode::KeyInvalidated => ErrorCode::BiometricKeyInvalidated,
        PlatformErrorCode::NoHardware
        | PlatformErrorCode::NotEnrolled
        | PlatformErrorCode::StrongUnavailable
        | PlatformErrorCode::NotConfigured
        | PlatformErrorCode::Unsupported
        | PlatformErrorCode::Lockout => ErrorCode::BiometricUnavailable,
        PlatformErrorCode::CryptoError | PlatformErrorCode::Internal => ErrorCode::Internal,
        _ => ErrorCode::Internal,
    };
    CommandError {
        code,
        message: None,
        retry_after_ms: error.retry_after_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_internal_and_invalid_input() {
        assert_eq!(internal().code, ErrorCode::Internal);
        assert_eq!(invalid_input().code, ErrorCode::InvalidInput);
        assert!(internal().message.is_none());
        assert!(invalid_input().retry_after_ms.is_none());
    }

    #[test]
    fn maps_biometric_errors() {
        let cases = [
            (PlatformErrorCode::UserCancel, ErrorCode::BiometricCancelled),
            (
                PlatformErrorCode::KeyInvalidated,
                ErrorCode::BiometricKeyInvalidated,
            ),
            (
                PlatformErrorCode::NoHardware,
                ErrorCode::BiometricUnavailable,
            ),
            (
                PlatformErrorCode::NotEnrolled,
                ErrorCode::BiometricUnavailable,
            ),
            (
                PlatformErrorCode::StrongUnavailable,
                ErrorCode::BiometricUnavailable,
            ),
            (
                PlatformErrorCode::NotConfigured,
                ErrorCode::BiometricUnavailable,
            ),
            (
                PlatformErrorCode::Unsupported,
                ErrorCode::BiometricUnavailable,
            ),
            // Defensive: iOS does not produce Lockout, but it must not fall
            // through to INTERNAL if it ever does.
            (PlatformErrorCode::Lockout, ErrorCode::BiometricUnavailable),
            (PlatformErrorCode::CryptoError, ErrorCode::Internal),
            (PlatformErrorCode::Internal, ErrorCode::Internal),
        ];
        for (platform, expected) in cases {
            let mapped = biometric_error(PlatformError::new(platform));
            assert_eq!(mapped.code, expected, "platform {platform:?}");
            assert!(mapped.message.is_none());
        }
    }

    #[test]
    fn biometric_error_keeps_retry_after() {
        let mapped = biometric_error(
            PlatformError::new(PlatformErrorCode::Lockout).with_retry_after_ms(30_000),
        );
        assert_eq!(mapped.retry_after_ms, Some(30_000));
    }
}
