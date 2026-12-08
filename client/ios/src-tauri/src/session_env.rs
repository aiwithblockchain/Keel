use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::BiometricAvailability;
use keel_session::{BiometricSnapshot, SessionEnv};

/// Fixed platform facts for stage A1.
///
/// Biometrics and push are not wired in this stage, so the session only ever
/// sees "unsupported"/"not enabled" values. Every value is a constant, never a
/// call into the OS; the real adapters arrive in a later stage.
pub struct IosSessionEnv;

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

    fn delete_biometric(&self, _blob_ref: &str) -> bool {
        // A1 writes no keychain-backed biometric blob at all: biometric unlock
        // is unsupported here, so this shell never created one and can confirm
        // there is nothing to delete. Once the keychain adapter lands, this
        // must report the real deletion result and return false on any error.
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_a1_reports_fixed_platform_facts() {
        let env = IosSessionEnv;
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
        // A1 never creates a biometric blob, so deletion is a confirmed no-op.
        assert!(IosSessionEnv.delete_biometric("ignored"));
    }
}
