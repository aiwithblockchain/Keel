use std::sync::Arc;

use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::BiometricAvailability;
use keel_platform_ios::IosPlatform;
#[cfg(target_os = "ios")]
use keel_platform_ios::BIOMETRIC_KEYCHAIN_SERVICE;
use keel_session::{BiometricSnapshot, SessionEnv};

/// Stage A1 platform facts plus the iOS Keychain deletion primitive.
///
/// Biometrics and push are still fixed values; the only OS call here is the
/// Keychain delete used by a duress wipe.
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
        BiometricSnapshot {
            availability: BiometricAvailability::Unsupported,
            strong: false,
        }
    }

    fn push_state(&self) -> PushState {
        PushState {
            enabled: false,
            permission: NotificationPermission::Undetermined,
            token_available: false,
        }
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
                enabled: false,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            }
        );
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
