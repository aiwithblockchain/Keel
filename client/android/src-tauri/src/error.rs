use keel_contracts::error::{CommandError, ErrorCode};
use keel_core::KeystoreError;
use keel_platform::{PlatformError, PlatformErrorCode};

pub fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

pub fn keystore_error(error: KeystoreError) -> CommandError {
    match error {
        KeystoreError::InvalidInput | KeystoreError::WeakPassword => invalid_input(),
        KeystoreError::Locked => CommandError::new(ErrorCode::VaultLocked),
        // The keystore file is unreadable, tampered with, or from a newer
        // build; never report this as an uninitialized vault.
        KeystoreError::Corrupt
        | KeystoreError::Destroyed
        | KeystoreError::EncryptFailed
        | KeystoreError::LegacyKeystore
        | KeystoreError::RandomUnavailable
        | KeystoreError::UnsupportedKdf
        | KeystoreError::UnsupportedVersion(_)
        | KeystoreError::Mnemonic(_)
        | KeystoreError::Derive(_)
        | KeystoreError::DuressSameAsPassword => internal(),
        _ => internal(),
    }
}

#[allow(dead_code)]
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
    fn maps_keystore_errors_without_leaking_uninitialized() {
        assert_eq!(
            keystore_error(KeystoreError::Locked).code,
            ErrorCode::VaultLocked
        );
        assert_eq!(
            keystore_error(KeystoreError::Corrupt).code,
            ErrorCode::Internal
        );
        assert_eq!(
            keystore_error(KeystoreError::Destroyed).code,
            ErrorCode::Internal
        );
        assert_eq!(
            keystore_error(KeystoreError::WeakPassword).code,
            ErrorCode::InvalidInput
        );
    }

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
            push_error(PlatformError::new(PlatformErrorCode::NotificationDenied)).code,
            ErrorCode::NotificationDenied
        );
    }
}
