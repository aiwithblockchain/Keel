use keel_contracts::error::{CommandError, ErrorCode};
use keel_platform::{PlatformError, PlatformErrorCode};

pub fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// A permission the shell needs was refused (media microphone request).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn forbidden() -> CommandError {
    CommandError::new(ErrorCode::Forbidden)
}

/// Another system dialog owns the single permission slot; nothing was asked.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn conflict() -> CommandError {
    CommandError::new(ErrorCode::Conflict)
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn media_format_unsupported() -> CommandError {
    CommandError::new(ErrorCode::MediaFormatUnsupported)
}

pub fn biometric_error(error: PlatformError) -> CommandError {
    let code = match error.code() {
        PlatformErrorCode::UserCancel => ErrorCode::BiometricCancelled,
        PlatformErrorCode::Lockout => ErrorCode::BiometricLockout,
        PlatformErrorCode::KeyInvalidated => ErrorCode::BiometricKeyInvalidated,
        PlatformErrorCode::NoHardware
        | PlatformErrorCode::NotEnrolled
        | PlatformErrorCode::StrongUnavailable
        | PlatformErrorCode::NotConfigured
        | PlatformErrorCode::Unsupported => ErrorCode::BiometricUnavailable,
        PlatformErrorCode::NotificationDenied => ErrorCode::NotificationDenied,
        PlatformErrorCode::CryptoError | PlatformErrorCode::Internal => ErrorCode::Internal,
        _ => ErrorCode::Internal,
    };
    CommandError {
        code,
        message: None,
        retry_after_ms: error.retry_after_ms(),
    }
}

pub fn push_error(error: PlatformError) -> CommandError {
    let code = match error.code() {
        PlatformErrorCode::NotificationDenied => ErrorCode::NotificationDenied,
        PlatformErrorCode::NotConfigured
        | PlatformErrorCode::Unsupported
        | PlatformErrorCode::NoHardware => ErrorCode::PushUnavailable,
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
    fn maps_biometric_errors() {
        assert_eq!(
            biometric_error(PlatformError::new(PlatformErrorCode::UserCancel)).code,
            ErrorCode::BiometricCancelled
        );
        let lockout = biometric_error(
            PlatformError::new(PlatformErrorCode::Lockout).with_retry_after_ms(30_000),
        );
        assert_eq!(lockout.code, ErrorCode::BiometricLockout);
        assert_eq!(lockout.retry_after_ms, Some(30_000));
        assert_eq!(
            biometric_error(PlatformError::new(PlatformErrorCode::KeyInvalidated)).code,
            ErrorCode::BiometricKeyInvalidated
        );
        assert_eq!(
            biometric_error(PlatformError::new(PlatformErrorCode::NotEnrolled)).code,
            ErrorCode::BiometricUnavailable
        );
    }

    #[test]
    fn maps_push_errors() {
        assert_eq!(
            push_error(PlatformError::new(PlatformErrorCode::NotConfigured)).code,
            ErrorCode::PushUnavailable
        );
        assert_eq!(
            push_error(PlatformError::new(PlatformErrorCode::Unsupported)).code,
            ErrorCode::PushUnavailable
        );
        assert_eq!(
            push_error(PlatformError::new(PlatformErrorCode::NoHardware)).code,
            ErrorCode::PushUnavailable
        );
        assert_eq!(
            push_error(PlatformError::new(PlatformErrorCode::NotificationDenied)).code,
            ErrorCode::NotificationDenied
        );
    }
}
