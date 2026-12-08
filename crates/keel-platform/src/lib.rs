#![forbid(unsafe_code)]

//! Platform capability traits shared by every Keel client.
//!
//! The `keel-core` crate depends only on these abstractions; each client shell
//! provides an implementation backed by its operating system.
//!
//! # Threading
//!
//! `wrap`, `unwrap` and `set_enabled` may present system UI and wait for the
//! user; callers must invoke them from async commands or worker threads, never
//! from the platform main thread. Synchronous methods (`status`,
//! `current_token`, `set_secure`, `set_sink`) may be called on the main thread
//! but must return without blocking; implementations dispatch main-thread work
//! instead of waiting for it.
//!
//! Android implementations must not hold a `JNIEnv` across an `.await`.
//!
//! # Secrets
//!
//! [`BiometricVault::unwrap`] returns the MWK in a [`zeroize::Zeroizing`]
//! buffer. Implementations must zeroize transient copies, and the MWK must
//! never reach JavaScript or logs. [`BioBlob`] is semantically opaque to the
//! core; its bytes exist only for persistence. Push tokens never cross into
//! JavaScript, and [`PushToken`] zeroizes on drop.

mod biometric;
mod error;
mod lifecycle;
mod lock;
mod push;
mod screen;

pub use biometric::{BioBlob, BioStatus, BiometricVault};
pub use error::{ALL_PLATFORM_ERROR_CODES, PlatformError, PlatformErrorCode};
pub use lifecycle::{AppLifecycle, LifecycleEvent, LifecycleSink};
pub use lock::{DEFAULT_HARD_LOCK_MS, LockAction, SOFT_LOCK_AFTER_MS, evaluate_lock};
pub use push::{PushPermission, PushRegistrar, PushStatus, PushToken};
pub use screen::SecureScreen;

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::ZeroizeOnDrop;

    #[test]
    fn platform_error_codes_are_stable_and_unique() {
        assert_eq!(ALL_PLATFORM_ERROR_CODES.len(), 11);

        let mut strings: Vec<_> = ALL_PLATFORM_ERROR_CODES
            .iter()
            .map(|code| code.as_str())
            .collect();
        strings.sort_unstable();
        strings.dedup();
        assert_eq!(strings.len(), ALL_PLATFORM_ERROR_CODES.len());

        for code in ALL_PLATFORM_ERROR_CODES {
            assert!(
                code.as_str()
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'),
                "not SCREAMING_SNAKE_CASE: {}",
                code.as_str()
            );
        }
    }

    #[test]
    fn platform_error_carries_retry_after() {
        let error = PlatformError::new(PlatformErrorCode::Lockout).with_retry_after_ms(30_000);
        assert_eq!(error.code(), PlatformErrorCode::Lockout);
        assert_eq!(error.retry_after_ms(), Some(30_000));
        assert_eq!(
            PlatformError::new(PlatformErrorCode::Internal).retry_after_ms(),
            None
        );
    }

    #[test]
    fn push_token_debug_redacts_and_zeroizes_on_drop() {
        fn assert_zeroize_on_drop<T: ZeroizeOnDrop>() {}
        assert_zeroize_on_drop::<PushToken>();

        let token = PushToken::new("device-token-secret".into());
        let debug = format!("{token:?}");
        assert!(!debug.contains("device-token-secret"));
        assert!(debug.contains("len"));
    }
}
