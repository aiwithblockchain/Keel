use std::sync::Arc;

use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::BiometricAvailability;
use keel_platform::{
    BioStatus, BiometricVault, PushPermission, PushRegistrar, PushStatus,
};
#[cfg(target_os = "ios")]
use keel_platform_ios::BIOMETRIC_KEYCHAIN_SERVICE;
use keel_platform_ios::IosPlatform;
use keel_session::{
    BiometricSnapshot, PushEnableFuture, PushPlatform, PushRegistration, SessionEnv,
};
use zeroize::Zeroizing;

/// Maps the platform availability to the contract's snapshot.
///
/// Only `Available` carries a strength flag; every other state reports `false`
/// so a caller can never mistake "unknown" or "not enrolled" for strong.
fn map_biometric(status: BioStatus) -> BiometricSnapshot {
    match status {
        BioStatus::Available { strong } => BiometricSnapshot {
            availability: BiometricAvailability::Available,
            strong,
        },
        BioStatus::NotEnrolled => BiometricSnapshot {
            availability: BiometricAvailability::NotEnrolled,
            strong: false,
        },
        // `BioStatus` is non-exhaustive: future/unknown states stay unsupported.
        _ => BiometricSnapshot {
            availability: BiometricAvailability::Unsupported,
            strong: false,
        },
    }
}

/// Maps the platform push status onto the frozen contract shape.
pub(crate) fn map_push_state(status: PushStatus) -> PushState {
    let permission = match status.permission {
        PushPermission::Granted => NotificationPermission::Granted,
        PushPermission::Denied => NotificationPermission::Denied,
        PushPermission::Undetermined => NotificationPermission::Undetermined,
        // Non-exhaustive future states stay read-only and cannot register.
        _ => NotificationPermission::Undetermined,
    };
    PushState {
        enabled: status.enabled,
        permission,
        token_available: status.token_available,
    }
}

/// Platform facts plus the iOS Keychain deletion primitive and push bridge.
///
/// Biometric availability comes from the platform's LocalAuthentication check;
/// push state, registration and token reads come from `IosPlatform`'s
/// `PushRegistrar` (the shell's single push source of truth).
pub struct IosSessionEnv {
    // Off iOS the field is only a constructor argument; the host stub does not
    // touch Keychain, so silence the never-read warning there where applicable.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    platform: Arc<IosPlatform>,
}

impl IosSessionEnv {
    pub fn new(platform: Arc<IosPlatform>) -> Self {
        Self { platform }
    }
}

impl SessionEnv for IosSessionEnv {
    fn biometric(&self) -> BiometricSnapshot {
        map_biometric(BiometricVault::status(&*self.platform))
    }

    fn push_state(&self) -> PushState {
        map_push_state(PushRegistrar::status(&*self.platform))
    }

    fn push_registration(&self) -> Option<PushRegistration> {
        PushRegistrar::current_token(&*self.platform).map(|token| PushRegistration {
            platform: PushPlatform::Ios,
            token: Zeroizing::new(token.as_str().to_owned()),
        })
    }

    fn push_set_enabled<'a>(&'a self, enabled: bool) -> PushEnableFuture<'a> {
        Box::pin(async move {
            PushRegistrar::set_enabled(&*self.platform, enabled)
                .await
                .map_err(crate::error::push_error)
        })
    }

    fn delete_biometric(&self, blob_ref: &str) -> bool {
        #[cfg(target_os = "ios")]
        {
            // The service name comes from the platform crate, never a literal.
            self.platform
                .delete_keychain_item(BIOMETRIC_KEYCHAIN_SERVICE, blob_ref)
                .is_ok()
        }
        #[cfg(not(target_os = "ios"))]
        {
            // Host builds do not run the shell. The helper reports
            // `NotConfigured` off iOS, so `is_ok()` would turn a successful
            // no-op into a failure and skew host tests; there is no Keychain
            // here, so deletion is a confirmed success.
            let _ = blob_ref;
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env() -> IosSessionEnv {
        IosSessionEnv::new(Arc::new(IosPlatform::default()))
    }

    #[test]
    fn push_state_and_registration_come_from_platform_registrar() {
        let env = env();
        // Host builds have no LocalAuthentication; the platform reports
        // unsupported, which maps to the contract's unsupported snapshot.
        assert_eq!(
            env.biometric(),
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        );
        assert_eq!(
            env.push_state(),
            PushState {
                enabled: true,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            }
        );
        assert!(env.push_registration().is_none());
    }

    #[tokio::test]
    async fn push_set_enabled_goes_through_platform_registrar() {
        let env = env();
        env.push_set_enabled(false).await.expect("disable");
        assert!(!env.push_state().enabled);
        env.push_set_enabled(true).await.expect("enable");
        let state = env.push_state();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
    }

    #[test]
    fn maps_platform_push_permissions_and_errors() {
        use keel_contracts::error::ErrorCode;
        use keel_platform::{PlatformError, PlatformErrorCode};

        for (raw, expected) in [
            (PushPermission::Granted, NotificationPermission::Granted),
            (PushPermission::Denied, NotificationPermission::Denied),
            (
                PushPermission::Undetermined,
                NotificationPermission::Undetermined,
            ),
        ] {
            let mapped = map_push_state(PushStatus {
                enabled: false,
                permission: raw,
                token_available: true,
            });
            assert_eq!(
                mapped,
                PushState {
                    enabled: false,
                    permission: expected,
                    token_available: true,
                }
            );
        }

        assert_eq!(
            crate::error::push_error(PlatformError::new(PlatformErrorCode::NotificationDenied))
                .code,
            ErrorCode::NotificationDenied
        );
        assert_eq!(
            crate::error::push_error(PlatformError::new(PlatformErrorCode::NotConfigured)).code,
            ErrorCode::PushUnavailable
        );
        assert_eq!(
            crate::error::push_error(PlatformError::new(PlatformErrorCode::Unsupported)).code,
            ErrorCode::PushUnavailable
        );
        assert_eq!(
            crate::error::push_error(PlatformError::new(PlatformErrorCode::Internal)).code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn maps_platform_biometric_status_to_snapshot() {
        let cases = [
            (
                BioStatus::Available { strong: true },
                BiometricSnapshot {
                    availability: BiometricAvailability::Available,
                    strong: true,
                },
            ),
            (
                BioStatus::Available { strong: false },
                BiometricSnapshot {
                    availability: BiometricAvailability::Available,
                    strong: false,
                },
            ),
            (
                BioStatus::NotEnrolled,
                BiometricSnapshot {
                    availability: BiometricAvailability::NotEnrolled,
                    strong: false,
                },
            ),
            (
                BioStatus::Unsupported,
                BiometricSnapshot {
                    availability: BiometricAvailability::Unsupported,
                    strong: false,
                },
            ),
        ];
        for (status, expected) in cases {
            assert_eq!(map_biometric(status), expected, "status {status:?}");
        }
    }

    #[test]
    fn delete_biometric_confirms_there_is_no_blob() {
        let env = env();
        // Host builds have no Keychain; an absent blob is a successful delete.
        #[cfg(not(target_os = "ios"))]
        assert!(env.delete_biometric("blob-ref"));
        // On-device keychain deletion is covered by device tests.
        #[cfg(target_os = "ios")]
        let _ = &env;
    }
}
