//! LocalAuthentication FFI: availability and an authenticated `LAContext`.
//!
//! The whole flow runs on a dedicated worker thread because `LAContext` is not
//! `Send`: it is created, used and released on the same thread. The async
//! caller only awaits a channel.
//!
//! Only the enable path drives its own prompt; there a [`PromptGuard`] lets a
//! dropped future revoke a prompt that is still up. The unlock path hands a
//! fresh, never-evaluated context to `SecItemCopyMatching` and lets
//! Security.framework start the authentication during the read, so no guard
//! applies: dropping that future merely stops the wait.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use block2::RcBlock;
use keel_platform::{BioStatus, PlatformError, PlatformErrorCode};
use objc2::runtime::Bool;
use objc2_foundation::{NSError, NSLocale, NSString};
use objc2_local_authentication::{LAContext, LAPolicy};

use crate::mapping::{PromptOperation, map_la_evaluation_error, prompt_reason};
use crate::{is_strong_biometry_type, map_la_error_code};

/// Upper bound for a single biometric job. `run_biometric_blocking` enforces it
/// with a watchdog: when it expires the command returns `USER_CANCEL` and its
/// permit is released. On the enable path the worker also invalidates its
/// context, so the dialog cannot outlive the command. On the unlock path the
/// prompt is raised by Security.framework and the worker cannot dismiss it; the
/// deadline ends only the wait, and a late result is discarded.
pub(super) const PROMPT_TIMEOUT: Duration = Duration::from_secs(180);

/// How often a waiting worker checks for cancellation. Bounds how long a
/// dropped future can leave a self-driven prompt (the enable path) on screen.
const CANCEL_POLL: Duration = Duration::from_millis(50);

/// Revokes an in-flight prompt when the owning future is dropped.
pub(super) struct PromptGuard {
    cancelled: Arc<AtomicBool>,
}

impl PromptGuard {
    pub(super) fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Clone of the cancellation flag for the worker thread.
    pub(super) fn token(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }
}

impl Drop for PromptGuard {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
}

impl crate::IosPlatform {
    /// Read-only `LABiometryType` lookup for the Settings biometry label.
    ///
    /// Returns `None` unless `canEvaluatePolicy` succeeds (not enrolled,
    /// passcode not set, unsupported hardware and other errors all yield
    /// `None`), so callers degrade to `"none"`/the default platform copy.
    /// `canEvaluatePolicy` never prompts. A fresh context is invalidated
    /// before release so no evaluation state outlives the probe. Raw values
    /// are `LABiometryType` (1 Touch ID, 2 Face ID, 4 Optic ID; 0 none).
    pub fn biometry_type(&self) -> Option<isize> {
        // SAFETY: `LAContext::new` returns a valid retained Objective-C
        // object. Both calls below run on that live context on this thread,
        // and the context is invalidated before it is released at the end of
        // scope.
        unsafe {
            let context = LAContext::new();
            let result =
                context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics);
            let biometry_type = result.ok().map(|()| context.biometryType().0);
            context.invalidate();
            biometry_type
        }
    }
}

/// LocalAuthentication-backed biometric availability check.
///
/// `canEvaluatePolicy:error:` never prompts. A fresh context is invalidated
/// before it is released so no evaluation state outlives the check.
pub(super) fn status() -> BioStatus {
    // SAFETY: `LAContext::new` returns a valid retained Objective-C object.
    // Every method below is called on that live context, and the context is
    // invalidated before it is released at the end of scope.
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

/// Returns the system's first preferred language, or an empty string when the
/// list is unavailable (the caller then falls back to English).
fn preferred_language() -> String {
    NSLocale::preferredLanguages()
        .firstObject()
        .map(|language| language.to_string())
        .unwrap_or_default()
}

/// Localized reason for the keychain-triggered unlock prompt.
///
/// The unlock read sets it on a fresh `LAContext` as `localizedReason`, which
/// is what Security.framework displays when it starts the authentication
/// during `SecItemCopyMatching`.
pub(super) fn unlock_reason() -> String {
    prompt_reason(PromptOperation::Unlock, &preferred_language()).to_owned()
}

/// Runs one biometric prompt and hands the authenticated context to `work`.
///
/// Must run on a worker thread (never the main thread). Returns the mapped
/// evaluation error without running `work` when the user cancels or the
/// hardware refuses. A cancellation through [`PromptGuard`] invalidates the
/// context so the system dialog is dismissed.
pub(super) fn with_authenticated_context<T>(
    operation: PromptOperation,
    cancelled: &AtomicBool,
    work: impl FnOnce(&LAContext) -> Result<T, PlatformError>,
) -> Result<T, PlatformError> {
    let reason = prompt_reason(operation, &preferred_language());
    let policy = LAPolicy::DeviceOwnerAuthenticationWithBiometrics;

    // SAFETY: the context and both NSStrings below are valid Objective-C
    // objects for the duration of the call. The reply block is copied by the
    // framework and only sends the outcome over a channel; it never touches
    // Objective-C objects after this function returns.
    unsafe {
        let context = LAContext::new();
        // Hide the "Use Password…" fallback: this flow allows biometry only.
        // An empty title is the documented way to remove the button.
        let no_fallback = NSString::from_str("");
        context.setLocalizedFallbackTitle(Some(&no_fallback));

        if let Err(error) = context.canEvaluatePolicy_error(policy) {
            context.invalidate();
            return Err(PlatformError::new(map_la_evaluation_error(error.code())));
        }

        let (sender, receiver) = mpsc::sync_channel::<Result<(), isize>>(1);
        let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
            let outcome = if success.as_bool() {
                Ok(())
            } else if error.is_null() {
                // A failure always carries an error; treat a missing one as an
                // unknown evaluation failure.
                Err(0)
            } else {
                // SAFETY: the framework passes a valid NSError for a failure
                // and keeps it alive for the duration of the callback.
                Err((*error).code())
            };
            let _ = sender.send(outcome);
        });

        let localized_reason = NSString::from_str(reason);
        context.evaluatePolicy_localizedReason_reply(policy, &localized_reason, &reply);

        let deadline = Instant::now() + PROMPT_TIMEOUT;
        let evaluation = loop {
            if cancelled.load(Ordering::SeqCst) {
                // Dropped future: revoke the dialog and leave.
                context.invalidate();
                return Err(PlatformError::new(PlatformErrorCode::UserCancel));
            }
            let now = Instant::now();
            if now >= deadline {
                // The OS never answered; do not leave a prompt behind.
                context.invalidate();
                return Err(PlatformError::new(PlatformErrorCode::UserCancel));
            }
            match receiver.recv_timeout(CANCEL_POLL.min(deadline - now)) {
                Ok(outcome) => break outcome,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    context.invalidate();
                    return Err(PlatformError::new(PlatformErrorCode::Internal));
                }
            }
        };

        match evaluation {
            Ok(()) => work(&context),
            Err(code) => {
                context.invalidate();
                Err(PlatformError::new(map_la_evaluation_error(code)))
            }
        }
    }
}
