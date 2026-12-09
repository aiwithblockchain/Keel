#![deny(unsafe_code)]

//! iOS implementation of the shared platform traits.
//!
//! Biometric availability is queried through LocalAuthentication (A2a); the
//! MWK is stored in the Keychain behind a biometric access control object and
//! read back with an authenticated `LAContext` (B1). Unsafe FFI is confined to
//! the private [`local_auth`] and [`keychain`] modules so every other module
//! stays under `deny(unsafe_code)`.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

mod mapping;

/// LocalAuthentication FFI (availability and one authenticated prompt).
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
mod local_auth;

/// Security.framework Keychain FFI for the biometric MWK item.
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
mod keychain;

pub use mapping::should_cleanup;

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

/// Keychain account (and the core's persisted `blob_ref`) for the MWK item.
///
/// The value matches Android's `BIO_BLOB_REF`, so the same vault file keeps a
/// stable reference across platforms.
pub const BIOMETRIC_KEYCHAIN_ACCOUNT: &str = "keel.mwk.v1";

/// The only bytes the core persists for the iOS biometric wrap.
///
/// The MWK itself never leaves the Keychain; the core only stores this constant
/// marker. Length and contents are an on-disk contract.
pub const BIOMETRIC_BLOB_MARKER: &[u8] = b"kc1";

/// Expected MWK length, in bytes.
#[cfg(target_os = "ios")]
const BIOMETRIC_MWK_LEN: usize = 32;

/// Maximum byte length accepted for a Keychain service or account name.
const MAX_KEYCHAIN_NAME_BYTES: usize = 128;

#[cfg(any(target_os = "ios", test))]
fn is_item_not_found(code: i32) -> bool {
    code == mapping::ERR_SEC_ITEM_NOT_FOUND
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

/// Runs a blocking biometric job on a dedicated worker thread.
///
/// `LAContext` is not `Send`, so the whole prompt + Keychain flow must stay on
/// one thread; the async caller only awaits a result channel.
///
/// The enable path drives the prompt itself and passes a
/// [`local_auth::PromptGuard`] token, so a dropped future revokes it. The
/// unlock path hands a fresh, never-evaluated context to
/// `SecItemCopyMatching` and lets Security.framework start the authentication
/// during the read; the worker cannot dismiss that prompt, so dropping its
/// future only stops the wait.
///
/// The whole job is bounded by [`local_auth::PROMPT_TIMEOUT`]. A watchdog
/// thread reports `USER_CANCEL` and sets the cancellation flag at the
/// deadline, so the command always returns and its `bio_ops` permit is
/// released even if the worker is stuck inside a system call. The worker
/// thread itself cannot be interrupted mid-call; it exits (and revokes any
/// prompt it still polls) when the call returns. The watchdog bounds only the
/// wait: an enable that times out may leave the Keychain item this attempt
/// created behind; the next enable deletes before creating
/// (`replace_existing == false`) and self-heals.
#[cfg(target_os = "ios")]
async fn run_biometric_blocking<T, F>(
    cancelled: Arc<std::sync::atomic::AtomicBool>,
    job: F,
) -> Result<T, PlatformError>
where
    T: Send + 'static,
    F: FnOnce(&std::sync::atomic::AtomicBool) -> Result<T, PlatformError> + Send + 'static,
{
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::RecvTimeoutError;

    let (sender, mut receiver) = futures_channel::mpsc::channel::<Result<T, PlatformError>>(1);
    let finished = Arc::new(AtomicBool::new(false));

    std::thread::Builder::new()
        .name("keel-biometric".to_owned())
        .spawn({
            let cancelled = Arc::clone(&cancelled);
            let finished = Arc::clone(&finished);
            let mut sender = sender.clone();
            move || {
                // A panicking job must still resolve the command; report INTERNAL.
                let outcome =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job(&cancelled)))
                        .unwrap_or_else(|_| Err(PlatformError::new(PlatformErrorCode::Internal)));
                finished.store(true, Ordering::SeqCst);
                let _ = sender.try_send(outcome);
            }
        })
        .map_err(|_| PlatformError::new(PlatformErrorCode::Internal))?;

    let (stop, stopped) = std::sync::mpsc::channel::<()>();
    std::thread::Builder::new()
        .name("keel-biometric-deadline".to_owned())
        .spawn({
            let cancelled = Arc::clone(&cancelled);
            let finished = Arc::clone(&finished);
            let mut sender = sender.clone();
            move || match stopped.recv_timeout(local_auth::PROMPT_TIMEOUT) {
                Ok(()) | Err(RecvTimeoutError::Disconnected) => {}
                Err(RecvTimeoutError::Timeout) => {
                    if !finished.load(Ordering::SeqCst) {
                        // Report a cancel so the command returns and the
                        // `bio_ops` permit is released. The worker may still be
                        // inside the system call, and a prompt it raised can
                        // stay on screen; its eventual result is discarded.
                        cancelled.store(true, Ordering::SeqCst);
                        let _ =
                            sender.try_send(Err(PlatformError::new(PlatformErrorCode::UserCancel)));
                    }
                }
            }
        })
        .map_err(|_| PlatformError::new(PlatformErrorCode::Internal))?;

    // Our own clone would keep the channel open if both helper threads died
    // without sending, so drop it before waiting.
    drop(sender);
    let outcome = receiver.recv().await;
    // Release the watchdog as soon as the worker answered.
    drop(stop);
    outcome.unwrap_or_else(|_| Err(PlatformError::new(PlatformErrorCode::Internal)))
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
            keychain::delete_item(service, account)
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
    }

    /// Synchronous delete of the fixed biometric item, for fail-closed cleanup
    /// paths that already run on a blocking thread.
    pub fn delete_biometric_key(&self) -> Result<(), PlatformError> {
        #[cfg(target_os = "ios")]
        {
            keychain::delete_item(BIOMETRIC_KEYCHAIN_SERVICE, BIOMETRIC_KEYCHAIN_ACCOUNT)
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
    }

    /// Wraps the MWK, telling the platform whether a wrap already exists.
    ///
    /// The returned flag says whether this call created the Keychain item; the
    /// core uses it to clean up only a credential this attempt created.
    ///
    /// `replace_existing == false` (first enable) clears a stale orphan item
    /// before prompting; a failed delete fails closed with `INTERNAL` so the
    /// new credential is never created next to an unknown old one.
    ///
    /// `replace_existing == true` never deletes an existing item: within one
    /// vault's lifetime the MWK does not change, so an item under the same
    /// account already holds the correct key. Rotating it would invalidate the
    /// wrap the vault still has persisted (frozen B1 contract §3.1).
    pub async fn wrap_with_mode(
        &self,
        mwk: &[u8],
        replace_existing: bool,
    ) -> Result<(BioBlob, bool), PlatformError> {
        #[cfg(target_os = "ios")]
        {
            use crate::mapping::PromptOperation;

            // Copy into a zeroizing buffer before the thread hop; the borrow
            // cannot cross the async boundary.
            let mwk = Zeroizing::new(mwk.to_vec());
            let guard = local_auth::PromptGuard::new();
            let result = run_biometric_blocking(guard.token(), move |cancelled| {
                if !replace_existing {
                    keychain::delete_item(BIOMETRIC_KEYCHAIN_SERVICE, BIOMETRIC_KEYCHAIN_ACCOUNT)?;
                }
                local_auth::with_authenticated_context(
                    PromptOperation::Enable,
                    cancelled,
                    |_context| {
                        keychain::add_item(
                            BIOMETRIC_KEYCHAIN_SERVICE,
                            BIOMETRIC_KEYCHAIN_ACCOUNT,
                            mwk,
                            replace_existing,
                        )
                    },
                )
            })
            .await;
            drop(guard);
            result.map(|created| (BioBlob::new(BIOMETRIC_BLOB_MARKER.to_vec()), created))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (mwk, replace_existing);
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
    }
}

#[async_trait]
impl BiometricVault for IosPlatform {
    fn status(&self) -> BioStatus {
        #[cfg(target_os = "ios")]
        {
            local_auth::status()
        }
        #[cfg(not(target_os = "ios"))]
        {
            BioStatus::Unsupported
        }
    }

    async fn wrap(&self, mwk: &[u8]) -> Result<BioBlob, PlatformError> {
        self.wrap_with_mode(mwk, true)
            .await
            .map(|(blob, _created)| blob)
    }

    async fn unwrap(&self, blob: &BioBlob) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
        #[cfg(target_os = "ios")]
        {
            if !mapping::is_blob_marker(blob.as_bytes()) {
                return Err(PlatformError::new(PlatformErrorCode::CryptoError));
            }
            // One read, one system prompt: the query names the item and asks
            // for the data, and the fresh context handed to it is
            // authenticated by Security.framework during this call.
            //
            // No existence probe precedes the read: a query against this ACL
            // without interaction is always refused with
            // errSecInteractionNotAllowed. The read does not rely on the
            // reuse behavior of a pre-evaluated context.
            //
            // The context is never evaluated, so the app cannot invalidate it
            // to dismiss the prompt; only the user can cancel (USER_CANCEL).
            // The blocking runner's deadline still ends the command, not the
            // prompt, and reports USER_CANCEL with the late result discarded.
            let reason = local_auth::unlock_reason();
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            run_biometric_blocking(cancelled, move |_cancelled| {
                let mwk = keychain::copy_item(
                    BIOMETRIC_KEYCHAIN_SERVICE,
                    BIOMETRIC_KEYCHAIN_ACCOUNT,
                    &reason,
                )?;
                // `mwk` is already zeroizing, so the length-check failure path
                // clears the plaintext too.
                if mwk.len() != BIOMETRIC_MWK_LEN {
                    return Err(PlatformError::new(PlatformErrorCode::CryptoError));
                }
                Ok(mwk)
            })
            .await
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = blob;
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
    }

    async fn delete(&self) -> Result<(), PlatformError> {
        #[cfg(target_os = "ios")]
        {
            self.delete_biometric_key()
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        }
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
        BIOMETRIC_BLOB_MARKER, BIOMETRIC_KEYCHAIN_ACCOUNT, BIOMETRIC_KEYCHAIN_SERVICE, IosPlatform,
        MAX_KEYCHAIN_NAME_BYTES, is_item_not_found, is_strong_biometry_type,
        is_valid_keychain_name, map_la_error_code,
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
    fn biometric_keychain_names_are_stable() {
        // Pins the on-disk contract shared with the core's blob_ref.
        assert_eq!(BIOMETRIC_KEYCHAIN_SERVICE, "com.huaxia.keel.biometric");
        assert_eq!(BIOMETRIC_KEYCHAIN_ACCOUNT, "keel.mwk.v1");
        assert_eq!(BIOMETRIC_BLOB_MARKER, b"kc1");
        assert!(is_valid_keychain_name(BIOMETRIC_KEYCHAIN_ACCOUNT));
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
        assert_eq!(
            platform
                .delete_biometric_key()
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
