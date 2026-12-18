use std::sync::Arc;

use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::BiometricAvailability;
use keel_platform::{BioStatus, BiometricVault};
use keel_platform_ios::IosPlatform;
#[cfg(target_os = "ios")]
use keel_platform_ios::BIOMETRIC_KEYCHAIN_SERVICE;
use keel_session::{BiometricSnapshot, PushRegistration, SessionEnv};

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

/// Stage A1 platform facts plus the iOS Keychain deletion primitive.
///
/// Biometric availability comes from the platform's LocalAuthentication check;
/// push is still a fixed value.
pub struct IosSessionEnv {
    // Off iOS the field is only a constructor argument; the host stub does not
    // touch Keychain, so silence the never-read warning there.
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
        // Phase A has no iOS push persistence or OS permission bridge yet;
        // with no explicit disabled record the contract default is Unset ->
        // enabled=true, permission is read-only undetermined and no OS token
        // exists yet. Phase B replaces this with PushRegistrar::status.
        PushState {
            enabled: true,
            permission: NotificationPermission::Undetermined,
            token_available: false,
        }
    }

    fn push_registration(&self) -> Option<PushRegistration> {
        // Phase A has no APNs bridge yet; returning None keeps kernel sync
        // read-only until the phase B PushRegistrar supplies the OS token.
        None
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
    fn stage_a1_reports_fixed_platform_facts() {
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
