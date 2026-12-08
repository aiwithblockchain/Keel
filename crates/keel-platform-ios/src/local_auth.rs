//! LocalAuthentication FFI: availability and an authenticated `LAContext`.
//!
//! The whole flow runs on a dedicated worker thread because `LAContext` is not
//! `Send`: it is created, evaluated, used for the Keychain read and released on
//! the same thread. The async caller only awaits a channel, and a
//! [`PromptGuard`] allows a dropped future to revoke a prompt that is still up.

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

/// Upper bound for a single prompt. When it expires the context is invalidated
/// so the system dialog cannot outlive the command. The same budget also bounds
/// the Keychain work that runs after the evaluation: `run_biometric_blocking`
/// enforces it across the whole worker job, including the authenticated read.
pub(super) const PROMPT_TIMEOUT: Duration = Duration::from_secs(180);

/// How often a waiting worker checks for cancellation. Bounds how long a
/// dropped future can leave a prompt on screen.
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
