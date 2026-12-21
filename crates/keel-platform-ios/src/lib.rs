#![deny(unsafe_code)]

//! iOS implementation of the shared platform traits.
//!
//! Biometric availability is queried through LocalAuthentication (A2a); the
//! MWK is stored in the Keychain behind a biometric access control object and
//! read back with an authenticated `LAContext` (B1). Unsafe FFI is confined to
//! the private [`local_auth`] and [`keychain`] modules so every other module
//! stays under `deny(unsafe_code)`.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::task::{Context, Poll, Waker};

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

/// Tri-state push intent stored as strings: missing = Unset (resolves
/// enabled), `"enabled"` = Enabled, `"disabled"` = Disabled. Mirrors the
/// Android shell's `keel.push`/`intent` keys under one iOS defaults namespace.
const PUSH_INTENT_KEY: &str = "keel.push.intent";
const PUSH_INTENT_ENABLED: &str = "enabled";
const PUSH_INTENT_DISABLED: &str = "disabled";
/// Unpublished development boolean key; ignored on read and removed on write
/// or reset so a legacy `false` cannot masquerade as an explicit close.
const PUSH_LEGACY_ENABLED_KEY: &str = "keel.push.enabled";

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const PUSH_PERMISSION_GRANTED_RAW: i32 = 2;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const PUSH_PERMISSION_DENIED_RAW: i32 = 1;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const PUSH_PERMISSION_UNDETERMINED_RAW: i32 = 0;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const PUSH_PERMISSION_PROMPT_TIMED_OUT_RAW: i32 = -2;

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

/// Maps the raw `UNAuthorizationStatus` reported by UserNotifications.
///
/// Provisional and ephemeral both allow delivery and map to `Granted`, like
/// the shell's permission center. Any unknown/read-failed raw value is an
/// internal failure so `set_enabled(true)` fails closed rather than prompting.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn map_push_permission_raw(raw: i32) -> Result<PushPermission, PlatformError> {
    match raw {
        PUSH_PERMISSION_UNDETERMINED_RAW => Ok(PushPermission::Undetermined),
        PUSH_PERMISSION_DENIED_RAW => Ok(PushPermission::Denied),
        PUSH_PERMISSION_GRANTED_RAW | 3 | 4 => Ok(PushPermission::Granted),
        _ => Err(PlatformError::new(PlatformErrorCode::Internal)),
    }
}

fn push_internal() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

fn push_notification_denied() -> PlatformError {
    PlatformError::new(PlatformErrorCode::NotificationDenied)
}

/// Tri-state app-level push intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PushIntent {
    Unset,
    Enabled,
    Disabled,
}

impl PushIntent {
    fn value(self) -> Option<&'static str> {
        match self {
            Self::Unset => None,
            Self::Enabled => Some(PUSH_INTENT_ENABLED),
            Self::Disabled => Some(PUSH_INTENT_DISABLED),
        }
    }

    fn enabled(self) -> bool {
        !matches!(self, Self::Disabled)
    }
}

/// Outcome of an explicit notification permission prompt. A timed-out wait
/// leaves the native completion handler alive to update the permission cache
/// later, so the controller keeps a Disabled->Enabled request eligible to
/// settle once that late grant is observed and the shell gates are open.
enum PushPromptOutcome {
    Resolved(PushPermission),
    TimedOut,
}

/// OS-facing operations used by the push intent controller. Native iOS code
/// uses `push_native`; tests inject a deterministic fake.
trait PushBackend: Send + Sync {
    fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError>;
    fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError>;
    /// Non-blocking cached OS permission for synchronous status reads.
    fn cached_permission(&self) -> Result<PushPermission, PlatformError>;
    /// Fresh OS permission read; only valid on the explicit enable worker.
    fn permission(&self) -> Result<PushPermission, PlatformError>;
    /// Requests an asynchronous cache refresh (startup/foreground/registration).
    fn refresh_permission(&self);
    fn request_permission(&self) -> Result<PushPromptOutcome, PlatformError>;
    fn register_remote(&self) -> Result<(), PlatformError>;
    fn current_token(&self) -> Option<PushToken>;
    /// Host-only test hook: sets fresh/cached permission and token in one step.
    #[cfg(not(target_os = "ios"))]
    fn host_set_test_state(
        &self,
        _fresh: PushPermission,
        _cached: PushPermission,
        _token: Option<&str>,
    ) {
    }
    /// Host-only test hook: makes the next prompt return TimedOut.
    #[cfg(not(target_os = "ios"))]
    fn host_set_prompt_timeout(&self, _timeout: bool) {}
}

fn load_intent(backend: &dyn PushBackend) -> Result<PushIntent, PlatformError> {
    let raw = backend.get_string(PUSH_INTENT_KEY)?;
    match raw.as_deref() {
        None => Ok(PushIntent::Unset),
        Some(PUSH_INTENT_ENABLED) => Ok(PushIntent::Enabled),
        Some(PUSH_INTENT_DISABLED) => Ok(PushIntent::Disabled),
        // Only a missing key is Unset; any other stored value is corrupt and
        // fails closed instead of defaulting to enabled.
        Some(_) => Err(push_internal()),
    }
}

fn store_intent(backend: &dyn PushBackend, intent: PushIntent) -> Result<(), PlatformError> {
    let mut removes = vec![PUSH_LEGACY_ENABLED_KEY];
    let puts = match intent.value() {
        Some(value) => vec![(PUSH_INTENT_KEY, value)],
        None => {
            removes.push(PUSH_INTENT_KEY);
            Vec::new()
        }
    };
    backend.apply(&removes, &puts)
}

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

fn owner_cancelled_locked(ops: &PushOps, prompt_id: u64, cancel: Option<&AtomicBool>) -> bool {
    if !is_cancelled(cancel) {
        return false;
    }
    match ops.active_prompt.as_ref() {
        Some(active) if active.id == prompt_id => active.waiters == 0,
        _ => true,
    }
}

#[derive(Default)]
struct PushOps {
    generation: u64,
    next_prompt_id: u64,
    active_prompt: Option<ActivePushPrompt>,
    /// Generation of a timed-out Disabled->Enabled prompt whose late OS grant
    /// may still land. Cleared by disable/reset, a definitive prompt outcome,
    /// a late denial, or after the late grant is applied.
    late_enable_generation: Option<u64>,
}

struct ActivePushPrompt {
    id: u64,
    waiters: usize,
    result: Option<Result<(), PlatformError>>,
}

/// Serializes push intent changes and coalesces concurrent permission prompts.
/// Mirrors the Android controller's tri-state and fail-closed semantics.
struct PushIntentController {
    backend: Arc<dyn PushBackend>,
    ops: Mutex<PushOps>,
    wake: Condvar,
    /// Shell authorization guard checked before prompting or registering.
    /// The shell installs it after constructing core state so an erase/duress
    /// reset (vault wiped/locked, erase latched) makes new enable work fail
    /// closed even after the operation captured its close generation.
    enable_guard: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl PushIntentController {
    fn new(backend: Arc<dyn PushBackend>) -> Self {
        Self {
            backend,
            ops: Mutex::new(PushOps::default()),
            wake: Condvar::new(),
            enable_guard: OnceLock::new(),
        }
    }

    fn set_enable_guard(&self, guard: Arc<dyn Fn() -> bool + Send + Sync>) {
        let _ = self.enable_guard.set(guard);
    }

    fn enable_allowed(&self) -> bool {
        self.enable_guard.get().is_none_or(|guard| guard())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PushOps> {
        match self.ops.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Read-only resolved intent. Any storage read failure or corrupt value
    /// fails closed to `false` without overwriting stored state.
    fn status_enabled(&self) -> bool {
        load_intent(self.backend.as_ref())
            .map(PushIntent::enabled)
            .unwrap_or(false)
    }

    /// Read-only cached OS permission for `PushStatus`; unreadable cache
    /// maps to `Undetermined` so no automatic path can register. Never
    /// performs a blocking native read on the synchronous `status()` path.
    fn status_permission(&self) -> PushPermission {
        self.backend
            .cached_permission()
            .unwrap_or(PushPermission::Undetermined)
    }

    fn current_token(&self) -> Option<PushToken> {
        self.backend.current_token()
    }

    fn token_available(&self) -> bool {
        self.current_token().is_some()
    }

    fn refresh_permission(&self) {
        self.backend.refresh_permission();
    }

    #[cfg(test)]
    fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        self.set_enabled_cancellable(enabled, None)
    }

    fn set_enabled_cancellable(
        &self,
        enabled: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<(), PlatformError> {
        if enabled {
            self.request_enable(cancel)
        } else {
            self.disable()
        }
    }

    #[cfg(not(target_os = "ios"))]
    fn host_set_test_state(
        &self,
        fresh: PushPermission,
        cached: PushPermission,
        token: Option<&str>,
    ) {
        self.backend.host_set_test_state(fresh, cached, token);
    }

    #[cfg(not(target_os = "ios"))]
    fn host_set_prompt_timeout(&self, timeout: bool) {
        self.backend.host_set_prompt_timeout(timeout);
    }

    fn cancel_pending(&self) {
        let mut ops = self.lock();
        // Merged waiters still need the prompt outcome persisted and
        // registered: only an unobserved owner cancel invalidates the prompt.
        if ops
            .active_prompt
            .as_ref()
            .is_none_or(|active| active.waiters == 0)
        {
            ops.generation = ops.generation.wrapping_add(1);
            ops.late_enable_generation = None;
        }
        self.wake.notify_all();
        drop(ops);
    }

    /// Clears the explicit intent back to Unset and invalidates any in-flight
    /// prompt so a late callback cannot write Enabled. Used by erase/wipe
    /// paths; never touches OS permission or the cached token.
    fn reset_intent(&self) -> Result<(), PlatformError> {
        let mut ops = self.lock();
        ops.generation = ops.generation.wrapping_add(1);
        ops.late_enable_generation = None;
        let result = store_intent(self.backend.as_ref(), PushIntent::Unset);
        drop(ops);
        result
    }

    fn disable(&self) -> Result<(), PlatformError> {
        let mut ops = self.lock();
        ops.generation = ops.generation.wrapping_add(1);
        ops.late_enable_generation = None;
        let result = store_intent(self.backend.as_ref(), PushIntent::Disabled);
        drop(ops);
        result
    }

    fn finish_prompt_locked(
        &self,
        mut ops: std::sync::MutexGuard<'_, PushOps>,
        prompt_id: u64,
        result: Result<(), PlatformError>,
    ) -> Result<(), PlatformError> {
        let clear = if let Some(active) = ops.active_prompt.as_mut() {
            if active.id == prompt_id {
                active.result = Some(result);
                active.waiters == 0
            } else {
                false
            }
        } else {
            false
        };
        if clear {
            ops.active_prompt = None;
        }
        self.wake.notify_all();
        drop(ops);
        result
    }

    fn finish_prompt(
        &self,
        prompt_id: u64,
        result: Result<(), PlatformError>,
    ) -> Result<(), PlatformError> {
        let ops = self.lock();
        self.finish_prompt_locked(ops, prompt_id, result)
    }

    fn still_current(&self, prompt_id: u64, generation: u64, cancel: Option<&AtomicBool>) -> bool {
        let ops = self.lock();
        ops.generation == generation && !owner_cancelled_locked(&ops, prompt_id, cancel)
    }

    fn request_enable(&self, cancel: Option<&AtomicBool>) -> Result<(), PlatformError> {
        let mut ops = self.lock();
        if !self.enable_allowed() {
            drop(ops);
            return Err(push_internal());
        }

        if let Some(active) = ops.active_prompt.as_mut() {
            if let Some(result) = active.result {
                return result;
            }
            active.waiters += 1;
            let prompt_id = active.id;
            loop {
                if is_cancelled(cancel) {
                    let clear = if let Some(active) = ops.active_prompt.as_mut() {
                        if active.id == prompt_id {
                            active.waiters -= 1;
                            active.waiters == 0 && active.result.is_some()
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if clear {
                        ops.active_prompt = None;
                    }
                    self.wake.notify_all();
                    drop(ops);
                    return Err(push_internal());
                }
                let Some(active) = ops.active_prompt.as_mut() else {
                    return Err(push_internal());
                };
                if active.id != prompt_id {
                    return Err(push_internal());
                }
                if let Some(result) = active.result {
                    active.waiters -= 1;
                    if active.waiters == 0 {
                        ops.active_prompt = None;
                    }
                    drop(ops);
                    self.wake.notify_all();
                    return result;
                }
                ops = match self.wake.wait(ops) {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
        }

        // Claim the active prompt slot before any native read so concurrent
        // enables coalesce and no lock is held across OS calls.
        let prompt_id = ops.next_prompt_id.wrapping_add(1);
        ops.next_prompt_id = prompt_id;
        ops.active_prompt = Some(ActivePushPrompt {
            id: prompt_id,
            waiters: 0,
            result: None,
        });
        let generation = ops.generation;
        drop(ops);

        let intent = match load_intent(self.backend.as_ref()) {
            Ok(intent) => intent,
            Err(error) => return self.finish_prompt(prompt_id, Err(error)),
        };
        if !self.still_current(prompt_id, generation, cancel) {
            return self.finish_prompt(prompt_id, Ok(()));
        }
        let permission = match self.backend.permission() {
            Ok(permission) => permission,
            Err(error) => return self.finish_prompt(prompt_id, Err(error)),
        };

        let mut ops = self.lock();
        if ops.generation != generation || owner_cancelled_locked(&ops, prompt_id, cancel) {
            return self.finish_prompt_locked(ops, prompt_id, Ok(()));
        }
        if !self.enable_allowed() {
            return self.finish_prompt_locked(ops, prompt_id, Err(push_internal()));
        }
        match permission {
            PushPermission::Granted => {
                // Already granted: ensure registration without prompting.
                let mut result = Ok(());
                if matches!(intent, PushIntent::Disabled) {
                    result = store_intent(self.backend.as_ref(), PushIntent::Enabled);
                }
                if result.is_ok() {
                    ops.late_enable_generation = None;
                    result = self.backend.register_remote();
                }
                return self.finish_prompt_locked(ops, prompt_id, result);
            }
            PushPermission::Denied => {
                // iOS denial is permanent for requestAuthorization: never ask
                // again, never register, never flip the stored intent.
                ops.late_enable_generation = None;
                return self.finish_prompt_locked(ops, prompt_id, Err(push_notification_denied()));
            }
            // Undetermined is the only state allowed to present the system
            // prompt, and only from this explicit user-initiated enable path.
            PushPermission::Undetermined => {}
            _ => return self.finish_prompt_locked(ops, prompt_id, Err(push_internal())),
        }
        let was_disabled = matches!(intent, PushIntent::Disabled);
        drop(ops);

        let prompt_outcome = self.backend.request_permission();
        let timed_out = matches!(prompt_outcome, Ok(PushPromptOutcome::TimedOut));
        let denied = matches!(
            prompt_outcome,
            Ok(PushPromptOutcome::Resolved(PushPermission::Denied))
        );
        let mut final_result = match prompt_outcome {
            Ok(PushPromptOutcome::Resolved(PushPermission::Granted)) => Ok(()),
            Ok(PushPromptOutcome::Resolved(PushPermission::Denied)) => {
                Err(push_notification_denied())
            }
            Ok(PushPromptOutcome::Resolved(_)) => Err(push_internal()),
            Ok(PushPromptOutcome::TimedOut) => Err(push_internal()),
            Err(error) => Err(error),
        };

        let mut ops = self.lock();
        let explicit_change_won = ops.generation != generation;
        let cancelled = owner_cancelled_locked(&ops, prompt_id, cancel);
        if cancelled {
            final_result = Ok(());
        }
        if !explicit_change_won && !cancelled {
            if timed_out {
                if was_disabled && self.enable_allowed() {
                    // The native completion handler may still land a grant
                    // after the bounded wait returned. Keep the Disabled->
                    // Enabled request eligible for a later settle without
                    // flipping intent or registering before that grant.
                    ops.late_enable_generation = Some(generation);
                }
            } else {
                if final_result.is_ok() || denied {
                    ops.late_enable_generation = None;
                }
                if final_result.is_ok() {
                    if !self.enable_allowed() {
                        final_result = Err(push_internal());
                    } else {
                        if was_disabled {
                            // Disabled -> Enabled only after the OS grant was observed.
                            final_result =
                                store_intent(self.backend.as_ref(), PushIntent::Enabled);
                        }
                        if final_result.is_ok() {
                            final_result = self.backend.register_remote();
                        }
                    }
                }
            }
        }
        self.finish_prompt_locked(ops, prompt_id, final_result)
    }

    /// Drops a pending late-enable marker once the OS permission is observed
    /// denied or the stored generation moved, even while the shell is locked.
    /// Never writes intent or registers.
    fn clear_late_enable_on_denial(&self) {
        let mut ops = self.lock();
        let Some(generation) = ops.late_enable_generation else {
            return;
        };
        if ops.generation != generation {
            ops.late_enable_generation = None;
            return;
        }
        if matches!(
            self.backend.cached_permission(),
            Ok(PushPermission::Denied)
        ) {
            ops.late_enable_generation = None;
        }
    }

    /// Applies a late OS grant for a timed-out Disabled->Enabled request that
    /// is still current: writes Enabled and triggers OS registration. A late
    /// denial or a superseded generation only clears the marker. Never
    /// prompts; leaves the marker intact while permission is still unknown so
    /// a later reconcile can retry.
    fn settle_late_enable(&self) -> Result<(), PlatformError> {
        let mut ops = self.lock();
        let Some(generation) = ops.late_enable_generation else {
            return Ok(());
        };
        if ops.generation != generation {
            ops.late_enable_generation = None;
            return Ok(());
        }
        let permission = match self.backend.cached_permission() {
            Ok(permission) => permission,
            Err(_) => return Ok(()),
        };
        match permission {
            PushPermission::Granted => {
                if !self.enable_allowed() {
                    return Err(push_internal());
                }
                let intent = load_intent(self.backend.as_ref())?;
                if matches!(intent, PushIntent::Disabled) {
                    store_intent(self.backend.as_ref(), PushIntent::Enabled)?;
                }
                ops.late_enable_generation = None;
                self.backend.register_remote()
            }
            PushPermission::Denied => {
                ops.late_enable_generation = None;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    #[cfg(test)]
    fn active_waiters(&self) -> Option<usize> {
        self.lock()
            .active_prompt
            .as_ref()
            .map(|active| active.waiters)
    }
}

/// Native iOS backend: NSUserDefaults for intent, UserNotifications/UIKit
/// through the Objective-C bridge for permission, registration and token.
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
mod push_native {
    use keel_platform::{PlatformError, PlatformErrorCode, PushPermission, PushToken};
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSString, NSUserDefaults};
    use zeroize::Zeroizing;

    use super::{
        PUSH_PERMISSION_PROMPT_TIMED_OUT_RAW, PushBackend, PushPromptOutcome,
        map_push_permission_raw,
    };

    unsafe extern "C" {
        fn keel_push_permission_status() -> i32;
        fn keel_push_permission_status_blocking() -> i32;
        fn keel_push_refresh_permission();
        fn keel_push_request_permission() -> i32;
        fn keel_push_register_remote() -> i32;
        fn keel_push_copy_token(buffer: *mut u8, capacity: usize) -> usize;
    }

    pub(super) struct IosPushBackend;

    fn internal() -> PlatformError {
        PlatformError::new(PlatformErrorCode::Internal)
    }

    impl PushBackend for IosPushBackend {
        fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError> {
            let defaults = NSUserDefaults::standardUserDefaults();
            let key = NSString::from_str(key);
            let object: Option<Retained<AnyObject>> = defaults.objectForKey(&key);
            match object {
                None => Ok(None),
                Some(object) => {
                    let Some(value) = object.downcast_ref::<NSString>() else {
                        return Err(internal());
                    };
                    Ok(Some(value.to_string()))
                }
            }
        }

        fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError> {
            let defaults = NSUserDefaults::standardUserDefaults();
            for key in removes {
                defaults.removeObjectForKey(&NSString::from_str(key));
            }
            for (key, value) in puts {
                let key = NSString::from_str(key);
                let value = NSString::from_str(value);
                // SAFETY: both arguments are valid NSString property-list
                // objects and NSUserDefaults retains the stored value.
                let _: () = unsafe { msg_send![&*defaults, setObject: &*value, forKey: &*key] };
            }
            Ok(())
        }

        fn cached_permission(&self) -> Result<PushPermission, PlatformError> {
            // SAFETY: returns the atomically updated cached authorization
            // status immediately; no pointers and no blocking.
            let raw = unsafe { keel_push_permission_status() };
            map_push_permission_raw(raw)
        }

        fn permission(&self) -> Result<PushPermission, PlatformError> {
            // SAFETY: worker-only fresh read; returns raw UNAuthorizationStatus
            // or -1 on unavailable/timeout. Never called on the sync status path.
            let raw = unsafe { keel_push_permission_status_blocking() };
            map_push_permission_raw(raw)
        }

        fn refresh_permission(&self) {
            // SAFETY: schedules an asynchronous getNotificationSettings read;
            // takes no pointers and does not block.
            unsafe { keel_push_refresh_permission() }
        }

        fn request_permission(&self) -> Result<PushPromptOutcome, PlatformError> {
            // SAFETY: the bridge function takes no pointers; it waits for the
            // system prompt completion off the main thread and returns granted
            // (2), denied (1), timed out (-2) or an error (-1).
            let raw = unsafe { keel_push_request_permission() };
            if raw == PUSH_PERMISSION_PROMPT_TIMED_OUT_RAW {
                Ok(PushPromptOutcome::TimedOut)
            } else {
                map_push_permission_raw(raw).map(PushPromptOutcome::Resolved)
            }
        }

        fn register_remote(&self) -> Result<(), PlatformError> {
            // SAFETY: the bridge dispatches registerForRemoteNotifications to
            // the main queue and needs no pointers.
            let status = unsafe { keel_push_register_remote() };
            if status == 0 { Ok(()) } else { Err(internal()) }
        }

        fn current_token(&self) -> Option<PushToken> {
            let mut buffer = Zeroizing::new([0u8; 64]);
            // SAFETY: the buffer is valid for `buffer.len()` bytes; the bridge
            // copies at most that many token bytes and returns 0 if empty or
            // larger than the capacity.
            let length = unsafe { keel_push_copy_token(buffer.as_mut_ptr(), buffer.len()) };
            if length == 0 || length > buffer.len() {
                return None;
            }
            use std::fmt::Write as _;
            let mut token = String::with_capacity(length * 2);
            for byte in &buffer[..length] {
                let _ = write!(&mut token, "{byte:02x}");
            }
            Some(PushToken::new(token))
        }
    }
}

#[cfg(not(target_os = "ios"))]
struct HostPushState {
    prefs: std::collections::HashMap<String, String>,
    permission: PushPermission,
    cached_permission: PushPermission,
    token: Option<String>,
    prompt_timeout: bool,
}

#[cfg(not(target_os = "ios"))]
struct HostPushBackend {
    inner: Mutex<HostPushState>,
}

#[cfg(not(target_os = "ios"))]
impl Default for HostPushBackend {
    fn default() -> Self {
        Self {
            inner: Mutex::new(HostPushState {
                prefs: std::collections::HashMap::new(),
                permission: PushPermission::Undetermined,
                cached_permission: PushPermission::Undetermined,
                token: None,
                prompt_timeout: false,
            }),
        }
    }
}

#[cfg(not(target_os = "ios"))]
impl PushBackend for HostPushBackend {
    fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError> {
        Ok(self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .prefs
            .get(key)
            .cloned())
    }

    fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError> {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for key in removes {
            state.prefs.remove(*key);
        }
        for (key, value) in puts {
            state.prefs.insert((*key).to_string(), (*value).to_string());
        }
        Ok(())
    }

    fn cached_permission(&self) -> Result<PushPermission, PlatformError> {
        let state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(state.cached_permission)
    }

    fn permission(&self) -> Result<PushPermission, PlatformError> {
        Ok(self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .permission)
    }

    fn refresh_permission(&self) {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.cached_permission = state.permission;
    }

    fn request_permission(&self) -> Result<PushPromptOutcome, PlatformError> {
        // Host builds have no system dialog; model an accepted prompt so the
        // shell's own unit tests can exercise the enabled path, unless a test
        // asked for the bounded-wait timeout outcome.
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.prompt_timeout {
            return Ok(PushPromptOutcome::TimedOut);
        }
        state.permission = PushPermission::Granted;
        state.cached_permission = PushPermission::Granted;
        Ok(PushPromptOutcome::Resolved(PushPermission::Granted))
    }

    fn register_remote(&self) -> Result<(), PlatformError> {
        Ok(())
    }

    fn current_token(&self) -> Option<PushToken> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .token
            .clone()
            .map(PushToken::new)
    }

    fn host_set_test_state(
        &self,
        fresh: PushPermission,
        cached: PushPermission,
        token: Option<&str>,
    ) {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.permission = fresh;
        state.cached_permission = cached;
        state.token = token.map(str::to_owned);
    }

    fn host_set_prompt_timeout(&self, timeout: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .prompt_timeout = timeout;
    }
}

fn default_push_backend() -> Arc<dyn PushBackend> {
    #[cfg(target_os = "ios")]
    {
        Arc::new(push_native::IosPushBackend)
    }
    #[cfg(not(target_os = "ios"))]
    {
        Arc::new(HostPushBackend::default())
    }
}

struct PushCancelGuard {
    cancel: Arc<AtomicBool>,
    controller: Arc<PushIntentController>,
    armed: bool,
}

impl PushCancelGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PushCancelGuard {
    fn drop(&mut self) {
        if self.armed {
            self.cancel.store(true, Ordering::SeqCst);
            self.controller.cancel_pending();
        }
    }
}

struct PushJobState {
    outcome: Option<Result<(), PlatformError>>,
    waker: Option<Waker>,
}

struct PushEnableTask {
    state: Arc<Mutex<PushJobState>>,
    guard: PushCancelGuard,
}

impl Future for PushEnableTask {
    type Output = Result<(), PlatformError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        let mut state = this
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(outcome) = state.outcome.take() {
            this.guard.disarm();
            return Poll::Ready(outcome);
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl Drop for PushEnableTask {
    fn drop(&mut self) {
        let completed = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .outcome
            .is_some();
        if completed {
            self.guard.disarm();
        }
    }
}

fn spawn_push_enable(
    controller: Arc<PushIntentController>,
    enabled: bool,
) -> Result<PushEnableTask, PlatformError> {
    let cancel = Arc::new(AtomicBool::new(false));
    let worker_controller = Arc::clone(&controller);
    let worker_cancel = Arc::clone(&cancel);
    let state = Arc::new(Mutex::new(PushJobState {
        outcome: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    let mut guard = PushCancelGuard {
        cancel,
        controller,
        armed: true,
    };
    let spawned = std::thread::Builder::new()
        .name("keel-push".to_owned())
        .spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                worker_controller.set_enabled_cancellable(enabled, Some(worker_cancel.as_ref()))
            }))
            .unwrap_or_else(|_| Err(push_internal()));
            let waker = {
                let mut state = worker_state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                state.outcome = Some(outcome);
                state.waker.take()
            };
            if let Some(waker) = waker {
                waker.wake();
            }
        });
    if spawned.is_err() {
        guard.disarm();
        return Err(push_internal());
    }
    Ok(PushEnableTask { state, guard })
}

/// iOS platform shell.
pub struct IosPlatform {
    lifecycle_sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
    push_ops: Arc<PushIntentController>,
}

impl Default for IosPlatform {
    fn default() -> Self {
        Self {
            lifecycle_sink: Mutex::new(None),
            push_ops: Arc::new(PushIntentController::new(default_push_backend())),
        }
    }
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

    /// Clears the explicit push intent back to Unset (resolves enabled) for
    /// local erase/duress/residual cleanup. Never revokes OS permission or
    /// clears the cached APNs token; invalidates any in-flight permission
    /// prompt so a late callback cannot write Enabled.
    pub fn reset_push_intent(&self) -> Result<(), PlatformError> {
        self.push_ops.reset_intent()
    }

    /// Requests an asynchronous refresh of the cached OS notification
    /// permission (used at startup/foreground without blocking any caller).
    pub fn refresh_push_permission(&self) {
        self.push_ops.refresh_permission();
    }

    /// Installs the shell's enable guard: the platform checks it while
    /// holding its push ops lock before prompting or registering, so a vault
    /// erase/duress reset blocks stale enable work that already passed the
    /// shell's close-generation check. Once installed, it cannot be replaced.
    pub fn set_push_enable_guard(&self, guard: Arc<dyn Fn() -> bool + Send + Sync>) {
        self.push_ops.set_enable_guard(guard);
    }

    /// Host-only test hook for exercising permission recovery and token
    /// registration through the core without a native OS bridge.
    #[cfg(not(target_os = "ios"))]
    #[doc(hidden)]
    pub fn set_host_push_state(
        &self,
        fresh: PushPermission,
        cached: PushPermission,
        token: Option<&str>,
    ) {
        self.push_ops.host_set_test_state(fresh, cached, token);
    }

    #[cfg(not(target_os = "ios"))]
    #[doc(hidden)]
    pub fn set_host_push_prompt_timeout(&self, timeout: bool) {
        self.push_ops.host_set_prompt_timeout(timeout);
    }

    /// Applies a late OS grant to a timed-out Disabled->Enabled request when
    /// it is still current; clears the pending marker on a late denial or a
    /// superseded generation. Never prompts.
    pub fn settle_late_push_enable(&self) -> Result<(), PlatformError> {
        self.push_ops.settle_late_enable()
    }

    /// Clears the pending late-enable marker once OS permission is observed
    /// denied, even while the shell is locked.
    pub fn clear_late_push_enable_on_denial(&self) {
        self.push_ops.clear_late_enable_on_denial();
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
            enabled: self.push_ops.status_enabled(),
            permission: self.push_ops.status_permission(),
            token_available: self.push_ops.token_available(),
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        self.push_ops.current_token()
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        spawn_push_enable(Arc::clone(&self.push_ops), enabled)?.await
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
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use super::{
        BIOMETRIC_BLOB_MARKER, BIOMETRIC_KEYCHAIN_ACCOUNT, BIOMETRIC_KEYCHAIN_SERVICE, IosPlatform,
        MAX_KEYCHAIN_NAME_BYTES, PUSH_INTENT_KEY, PUSH_LEGACY_ENABLED_KEY, PushBackend,
        PushIntentController, PushPromptOutcome, is_item_not_found, is_strong_biometry_type,
        is_valid_keychain_name, map_la_error_code, map_push_permission_raw,
    };
    use keel_platform::{
        AppLifecycle, BioStatus, BiometricVault, PlatformError, PlatformErrorCode, PushPermission,
        PushRegistrar, PushStatus, PushToken, SecureScreen,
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
    fn default_host_push_status_is_contract_default() {
        let platform = IosPlatform::default();
        assert_eq!(
            PushRegistrar::status(&platform),
            PushStatus {
                enabled: true,
                permission: PushPermission::Undetermined,
                token_available: false,
            }
        );
        assert!(PushRegistrar::current_token(&platform).is_none());
    }

    fn internal() -> PlatformError {
        PlatformError::new(PlatformErrorCode::Internal)
    }

    struct FakeInner {
        prefs: HashMap<String, String>,
        read_error: bool,
        apply_fail: bool,
        permission: PushPermission,
        cached_permission: PushPermission,
        permission_error: bool,
        prompt_result: PushPermission,
        prompt_timeout: bool,
        token: Option<String>,
        register_fail: bool,
        apply_attempts: usize,
        prompt_calls: usize,
        register_calls: usize,
        puts_history: Vec<(String, String)>,
    }

    impl Default for FakeInner {
        fn default() -> Self {
            Self {
                prefs: HashMap::new(),
                read_error: false,
                apply_fail: false,
                permission: PushPermission::Undetermined,
                cached_permission: PushPermission::Undetermined,
                permission_error: false,
                prompt_result: PushPermission::Denied,
                prompt_timeout: false,
                token: None,
                register_fail: false,
                apply_attempts: 0,
                prompt_calls: 0,
                register_calls: 0,
                puts_history: Vec::new(),
            }
        }
    }

    #[derive(Default)]
    struct PromptGate {
        entered: bool,
        block: bool,
        release: bool,
    }

    #[derive(Default)]
    struct PermissionGate {
        entered: bool,
        block: bool,
        release: bool,
    }

    struct FakeBackend {
        inner: Mutex<FakeInner>,
        gate: Mutex<PromptGate>,
        gate_wake: Condvar,
        permission_gate: Mutex<PermissionGate>,
        permission_wake: Condvar,
    }

    impl Default for FakeBackend {
        fn default() -> Self {
            Self {
                inner: Mutex::new(FakeInner::default()),
                gate: Mutex::new(PromptGate::default()),
                gate_wake: Condvar::new(),
                permission_gate: Mutex::new(PermissionGate::default()),
                permission_wake: Condvar::new(),
            }
        }
    }

    impl FakeBackend {
        fn lock(&self) -> std::sync::MutexGuard<'_, FakeInner> {
            self.inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }

        fn set_raw_intent(&self, value: Option<&str>) {
            let mut inner = self.lock();
            match value {
                Some(value) => {
                    inner
                        .prefs
                        .insert(PUSH_INTENT_KEY.to_string(), value.to_string());
                }
                None => {
                    inner.prefs.remove(PUSH_INTENT_KEY);
                }
            }
        }

        fn set_legacy_enabled_bool(&self, value: bool) {
            self.lock()
                .prefs
                .insert(PUSH_LEGACY_ENABLED_KEY.to_string(), value.to_string());
        }

        fn set_permission(&self, permission: PushPermission) {
            let mut inner = self.lock();
            inner.permission = permission;
            inner.cached_permission = permission;
        }

        fn set_fresh_permission(&self, permission: PushPermission) {
            self.lock().permission = permission;
        }

        fn set_cached_permission(&self, permission: PushPermission) {
            self.lock().cached_permission = permission;
        }

        fn set_permission_error(&self, value: bool) {
            self.lock().permission_error = value;
        }

        fn set_prompt_result(&self, result: PushPermission) {
            self.lock().prompt_result = result;
        }

        fn set_prompt_timeout(&self, timeout: bool) {
            self.lock().prompt_timeout = timeout;
        }

        fn set_token(&self, token: Option<&str>) {
            self.lock().token = token.map(str::to_owned);
        }

        fn set_register_fail(&self, value: bool) {
            self.lock().register_fail = value;
        }

        fn set_read_error(&self, value: bool) {
            self.lock().read_error = value;
        }

        fn set_apply_fail(&self, value: bool) {
            self.lock().apply_fail = value;
        }

        fn block_prompt(&self) {
            self.gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .block = true;
        }

        fn wait_prompt_started(&self) {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut gate = self
                .gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while !gate.entered {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "permission prompt did not start");
                let (next, _) = self.gate_wake.wait_timeout(gate, remaining).unwrap();
                gate = next;
            }
        }

        fn release_prompt(&self) {
            self.gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .release = true;
            self.gate_wake.notify_all();
        }

        fn block_permission_read(&self) {
            self.permission_gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .block = true;
        }

        fn wait_permission_read_started(&self) {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut gate = self
                .permission_gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while !gate.entered {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "permission read did not start");
                let (next, _) = self.permission_wake.wait_timeout(gate, remaining).unwrap();
                gate = next;
            }
        }

        fn release_permission_read(&self) {
            self.permission_gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .release = true;
            self.permission_wake.notify_all();
        }

        fn raw_intent(&self) -> Option<String> {
            self.lock().prefs.get(PUSH_INTENT_KEY).cloned()
        }

        fn has_legacy_bool(&self) -> bool {
            self.lock().prefs.contains_key(PUSH_LEGACY_ENABLED_KEY)
        }

        fn snapshot(&self) -> Vec<(String, String)> {
            let mut entries: Vec<_> = self
                .lock()
                .prefs
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            entries.sort();
            entries
        }

        fn apply_attempts(&self) -> usize {
            self.lock().apply_attempts
        }

        fn prompt_calls(&self) -> usize {
            self.lock().prompt_calls
        }

        fn register_calls(&self) -> usize {
            self.lock().register_calls
        }

        fn puts_history(&self) -> Vec<(String, String)> {
            self.lock().puts_history.clone()
        }
    }

    impl PushBackend for FakeBackend {
        fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError> {
            let inner = self.lock();
            if inner.read_error {
                return Err(internal());
            }
            Ok(inner.prefs.get(key).cloned())
        }

        fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError> {
            let mut inner = self.lock();
            inner.apply_attempts += 1;
            if inner.apply_fail {
                return Err(internal());
            }
            for key in removes {
                inner.prefs.remove(*key);
            }
            for (key, value) in puts {
                inner
                    .puts_history
                    .push(((*key).to_string(), (*value).to_string()));
                inner.prefs.insert((*key).to_string(), (*value).to_string());
            }
            Ok(())
        }

        fn cached_permission(&self) -> Result<PushPermission, PlatformError> {
            let inner = self.lock();
            if inner.permission_error {
                return Err(internal());
            }
            Ok(inner.cached_permission)
        }

        fn permission(&self) -> Result<PushPermission, PlatformError> {
            let result = {
                let inner = self.lock();
                if inner.permission_error {
                    Err(internal())
                } else {
                    Ok(inner.permission)
                }
            };
            let mut gate = self
                .permission_gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gate.entered = true;
            self.permission_wake.notify_all();
            while gate.block && !gate.release {
                gate = self
                    .permission_wake
                    .wait(gate)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            drop(gate);
            result
        }

        fn refresh_permission(&self) {
            let mut inner = self.lock();
            if !inner.permission_error {
                inner.cached_permission = inner.permission;
            }
        }

        fn request_permission(&self) -> Result<PushPromptOutcome, PlatformError> {
            let (result, timed_out) = {
                let mut inner = self.lock();
                inner.prompt_calls += 1;
                (inner.prompt_result, inner.prompt_timeout)
            };
            let mut gate = self
                .gate
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gate.entered = true;
            self.gate_wake.notify_all();
            while gate.block && !gate.release {
                gate = self.gate_wake.wait(gate).unwrap_or_else(|p| p.into_inner());
            }
            drop(gate);
            if timed_out {
                return Ok(PushPromptOutcome::TimedOut);
            }
            self.lock().cached_permission = result;
            Ok(PushPromptOutcome::Resolved(result))
        }

        fn register_remote(&self) -> Result<(), PlatformError> {
            let mut inner = self.lock();
            inner.register_calls += 1;
            if inner.register_fail {
                return Err(internal());
            }
            Ok(())
        }

        fn current_token(&self) -> Option<PushToken> {
            self.lock().token.clone().map(PushToken::new)
        }
    }

    fn controller_with(backend: &Arc<FakeBackend>) -> Arc<PushIntentController> {
        let backend: Arc<dyn PushBackend> = backend.clone();
        Arc::new(PushIntentController::new(backend))
    }

    fn platform_with(backend: &Arc<FakeBackend>) -> IosPlatform {
        let backend: Arc<dyn PushBackend> = backend.clone();
        IosPlatform {
            lifecycle_sink: Mutex::new(None),
            push_ops: Arc::new(PushIntentController::new(backend)),
        }
    }

    fn wait_for_prompt_clear(controller: &PushIntentController) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while controller.active_waiters().is_some() {
            assert!(
                Instant::now() < deadline,
                "in-flight prompt did not clear after future drop"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn wait_for_waiters(controller: &PushIntentController, expected: usize) {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if controller.active_waiters() == Some(expected) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "in-flight prompt did not reach {expected} waiter(s)"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn tri_state_load_store_and_legacy_boolean_are_handled() {
        let backend = Arc::new(FakeBackend::default());
        let controller = controller_with(&backend);

        assert!(controller.status_enabled());
        backend.set_legacy_enabled_bool(false);
        assert!(controller.status_enabled());
        assert!(backend.has_legacy_bool());

        controller.set_enabled(false).expect("disable");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert!(!backend.has_legacy_bool());
        assert!(!controller.status_enabled());

        backend.set_raw_intent(Some("enabled"));
        assert!(controller.status_enabled());

        backend.set_legacy_enabled_bool(false);
        controller.reset_intent().expect("reset");
        assert_eq!(backend.raw_intent(), None);
        assert!(!backend.has_legacy_bool());
        assert!(controller.status_enabled());
    }

    #[test]
    fn status_and_enable_fail_closed_on_read_error_and_unknown_value() {
        for (intent, read_error) in [(Some("garbage"), false), (Some("disabled"), true)] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(intent);
            backend.set_read_error(read_error);
            let controller = controller_with(&backend);
            let before = backend.snapshot();

            assert!(!controller.status_enabled());
            assert_eq!(backend.snapshot(), before);
            assert_eq!(backend.apply_attempts(), 0);

            let error = controller
                .set_enabled(true)
                .expect_err("read failure must not prompt or write");
            assert_eq!(error.code(), PlatformErrorCode::Internal);
            assert_eq!(backend.prompt_calls(), 0);
            assert_eq!(backend.register_calls(), 0);
            assert_eq!(backend.apply_attempts(), 0);
            assert_eq!(backend.snapshot(), before);
        }
    }

    #[test]
    fn commit_failure_surfaces_error_and_preserves_stored_state() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_apply_fail(true);
        let controller = controller_with(&backend);
        let before = backend.snapshot();

        assert_eq!(
            controller
                .set_enabled(false)
                .expect_err("commit failed")
                .code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);

        backend.set_permission(PushPermission::Granted);
        assert_eq!(
            controller
                .set_enabled(true)
                .expect_err("commit failed")
                .code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);
        assert_eq!(backend.register_calls(), 0);

        assert_eq!(
            controller.reset_intent().expect_err("commit failed").code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);
    }

    #[test]
    fn granted_enable_ensures_registration_without_prompt() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Granted);
        let controller = controller_with(&backend);

        controller.set_enabled(true).expect("granted enable");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 0);
        assert_eq!(backend.register_calls(), 1);

        // Unset stays Unset (no explicit write) but still ensures registration.
        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Granted);
        let controller = controller_with(&backend);
        controller.set_enabled(true).expect("unset ensure");
        assert_eq!(backend.raw_intent(), None);
        assert_eq!(backend.prompt_calls(), 0);
        assert_eq!(backend.register_calls(), 1);
    }

    #[test]
    fn disabled_enable_writes_enabled_only_after_grant_and_denied_keeps_intent() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Granted);
        let controller = controller_with(&backend);
        controller.set_enabled(true).expect("prompt grant");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 1);

        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Denied);
        let controller = controller_with(&backend);
        let error = controller.set_enabled(true).expect_err("denied");
        assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 0);
        assert!(!controller.status_enabled());

        for initial in [None, Some("enabled")] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(initial);
            backend.set_permission(PushPermission::Undetermined);
            backend.set_prompt_result(PushPermission::Denied);
            let controller = controller_with(&backend);
            let error = controller.set_enabled(true).expect_err("denied");
            assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
            assert_eq!(backend.raw_intent().as_deref(), initial);
            assert!(controller.status_enabled());
            assert_eq!(backend.prompt_calls(), 1);
            assert_eq!(backend.register_calls(), 0);
        }
    }

    #[test]
    fn permanent_denial_never_prompts_or_registers_and_preserves_intent() {
        for initial in [None, Some("enabled"), Some("disabled")] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(initial);
            backend.set_permission(PushPermission::Denied);
            let controller = controller_with(&backend);
            let before = backend.snapshot();

            let error = controller.set_enabled(true).expect_err("permanent denial");
            assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
            assert_eq!(backend.prompt_calls(), 0);
            assert_eq!(backend.register_calls(), 0);
            assert_eq!(backend.apply_attempts(), 0);
            assert_eq!(backend.snapshot(), before);
            assert_eq!(controller.status_enabled(), initial != Some("disabled"));
        }
    }

    #[test]
    fn malformed_permission_state_and_registration_failure_fail_closed() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_error(true);
        let controller = controller_with(&backend);
        let before = backend.snapshot();

        let error = controller.set_enabled(true).expect_err("malformed state");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(controller.status_permission(), PushPermission::Undetermined);
        assert_eq!(backend.prompt_calls(), 0);
        assert_eq!(backend.apply_attempts(), 0);
        assert_eq!(backend.snapshot(), before);

        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Granted);
        backend.set_register_fail(true);
        let controller = controller_with(&backend);
        let error = controller
            .set_enabled(true)
            .expect_err("registration failed");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 1);
    }

    #[test]
    fn maps_raw_authorization_status() {
        assert_eq!(map_push_permission_raw(0), Ok(PushPermission::Undetermined));
        assert_eq!(map_push_permission_raw(1), Ok(PushPermission::Denied));
        for raw in [2, 3, 4] {
            assert_eq!(map_push_permission_raw(raw), Ok(PushPermission::Granted));
        }
        for raw in [-1, 5, 99] {
            assert_eq!(
                map_push_permission_raw(raw).map_err(|error| error.code()),
                Err(PlatformErrorCode::Internal)
            );
        }
    }

    #[test]
    fn timed_out_disabled_enable_settles_late_grant_without_reprompting() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_timeout(true);
        let controller = controller_with(&backend);

        let error = controller
            .set_enabled(true)
            .expect_err("bounded wait timeout");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 0);

        backend.set_permission(PushPermission::Granted);
        controller.settle_late_enable().expect("late grant settles");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 1);

        controller.settle_late_enable().expect("settled marker is gone");
        assert_eq!(backend.register_calls(), 1);
    }

    #[test]
    fn timed_out_disabled_enable_retry_granted_path_clears_marker() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_timeout(true);
        let controller = controller_with(&backend);

        controller
            .set_enabled(true)
            .expect_err("bounded wait timeout");
        backend.set_permission(PushPermission::Granted);
        controller.set_enabled(true).expect("retry sees granted");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 1);

        controller.settle_late_enable().expect("marker cleared");
        assert_eq!(backend.register_calls(), 1);
    }

    #[test]
    fn timed_out_disabled_enable_late_denial_clears_marker_without_enabling() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_timeout(true);
        let controller = controller_with(&backend);

        let error = controller
            .set_enabled(true)
            .expect_err("bounded wait timeout");
        assert_eq!(error.code(), PlatformErrorCode::Internal);

        backend.set_permission(PushPermission::Denied);
        controller.settle_late_enable().expect("late denial clears");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.register_calls(), 0);

        // A later Settings grant is not a late grant for this prompt: the
        // explicit Disabled intent must stay untouched.
        backend.set_permission(PushPermission::Granted);
        controller.settle_late_enable().expect("marker cleared");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.register_calls(), 0);
    }

    #[test]
    fn timed_out_disabled_enable_ignores_late_grant_after_disable_reset_or_cancel() {
        for action in ["disable", "reset", "cancel"] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(Some("disabled"));
            backend.set_permission(PushPermission::Undetermined);
            backend.set_prompt_timeout(true);
            let controller = controller_with(&backend);
            controller
                .set_enabled(true)
                .expect_err("bounded wait timeout");

            match action {
                "disable" => controller.set_enabled(false).expect("explicit close"),
                "reset" => controller.reset_intent().expect("reset"),
                _ => controller.cancel_pending(),
            }
            backend.set_permission(PushPermission::Granted);
            controller.settle_late_enable().expect("settle");
            if action == "reset" {
                assert_eq!(backend.raw_intent(), None);
            } else {
                assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
            }
            assert_eq!(
                backend.register_calls(),
                0,
                "{action} must win over a late grant"
            );
            assert!(
                !backend
                    .puts_history()
                    .iter()
                    .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
                "{action} must not write Enabled after a late grant"
            );
        }
    }

    #[test]
    fn timed_out_unset_enable_does_not_arm_late_enable_marker() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_timeout(true);
        let controller = controller_with(&backend);

        controller
            .set_enabled(true)
            .expect_err("bounded wait timeout");
        backend.set_permission(PushPermission::Granted);
        controller.settle_late_enable().expect("settle");
        assert_eq!(backend.raw_intent(), None);
        assert_eq!(backend.register_calls(), 0);
    }

    #[test]
    fn concurrent_enable_requests_coalesce_into_one_prompt() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Granted);
        backend.block_prompt();
        let controller = controller_with(&backend);

        let first = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_prompt_started();
        let second = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        wait_for_waiters(&controller, 1);
        assert_eq!(backend.prompt_calls(), 1);

        backend.release_prompt();
        first.join().unwrap().expect("first enable");
        second.join().unwrap().expect("second enable");
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 1);
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(controller.active_waiters(), None);
    }

    #[test]
    fn explicit_disable_and_reset_win_over_late_permission_grant() {
        for reset in [false, true] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(Some("disabled"));
            backend.set_permission(PushPermission::Undetermined);
            backend.set_prompt_result(PushPermission::Granted);
            backend.block_prompt();
            let controller = controller_with(&backend);

            let pending = {
                let controller = Arc::clone(&controller);
                thread::spawn(move || controller.set_enabled(true))
            };
            backend.wait_prompt_started();
            if reset {
                controller.reset_intent().expect("reset");
            } else {
                controller.set_enabled(false).expect("explicit close");
            }

            backend.release_prompt();
            pending.join().unwrap().expect("late callback result");
            if reset {
                assert_eq!(backend.raw_intent(), None);
            } else {
                assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
            }
            assert_eq!(backend.register_calls(), 0);
            assert!(
                !backend
                    .puts_history()
                    .iter()
                    .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
                "late callback must not write Enabled after explicit close/reset"
            );
        }
    }

    #[test]
    fn registrar_status_and_token_are_read_only_and_keep_token_after_disable() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_token(Some("aabbcc"));
        backend.set_permission(PushPermission::Denied);
        backend.set_raw_intent(Some("disabled"));
        let platform = platform_with(&backend);

        let status = PushRegistrar::status(&platform);
        assert_eq!(
            status,
            PushStatus {
                enabled: false,
                permission: PushPermission::Denied,
                token_available: true,
            }
        );
        let token = PushRegistrar::current_token(&platform).expect("token");
        assert_eq!(token.as_str(), "aabbcc");
        assert_eq!(backend.prompt_calls(), 0);
        assert_eq!(backend.apply_attempts(), 0);
        assert_eq!(backend.register_calls(), 0);

        platform.reset_push_intent().expect("reset");
        assert_eq!(backend.raw_intent(), None);
        assert_eq!(
            PushRegistrar::current_token(&platform)
                .expect("token retained")
                .as_str(),
            "aabbcc"
        );
    }

    #[test]
    fn status_reads_cached_permission_without_waiting_for_native_read_and_refreshes() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_cached_permission(PushPermission::Denied);
        backend.set_fresh_permission(PushPermission::Granted);
        backend.block_permission_read();
        let controller = controller_with(&backend);

        let enable = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_permission_read_started();

        let (sender, receiver) = std::sync::mpsc::channel();
        let status_controller = Arc::clone(&controller);
        let status_thread = thread::spawn(move || {
            let _ = sender.send(status_controller.status_permission());
        });
        let observed = receiver.recv_timeout(Duration::from_secs(1));
        backend.release_permission_read();
        enable.join().unwrap().expect("enable finishes");
        status_thread.join().unwrap();

        assert_eq!(
            observed.expect("status must not block on the native permission read"),
            PushPermission::Denied
        );
        // The worker used the fresh Granted read and registered, while the
        // synchronous status cache stays unchanged until a refresh lands.
        assert_eq!(backend.register_calls(), 1);
        assert_eq!(controller.status_permission(), PushPermission::Denied);

        controller.refresh_permission();
        assert_eq!(controller.status_permission(), PushPermission::Granted);
    }

    #[test]
    fn disable_does_not_wait_for_blocked_permission_read() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Granted);
        backend.block_permission_read();
        let controller = controller_with(&backend);

        let enable = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_permission_read_started();

        let (sender, receiver) = std::sync::mpsc::channel();
        let disable_controller = Arc::clone(&controller);
        thread::spawn(move || {
            let _ = sender.send(disable_controller.set_enabled(false));
        });
        let disabled = receiver.recv_timeout(Duration::from_secs(1));
        backend.release_permission_read();
        enable.join().unwrap().expect("late enable result");
        disabled
            .expect("disable must not wait for the blocked permission read")
            .expect("disable ok");

        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.register_calls(), 0);
        assert!(
            !backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
            "explicit disable during a blocked permission read must win"
        );
    }

    #[test]
    fn dropped_enable_future_cancels_late_permission_grant() {
        use std::task::{Context, Poll, Waker};

        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Granted);
        backend.block_prompt();
        let platform = platform_with(&backend);

        let mut future = PushRegistrar::set_enabled(&platform, true);
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert!(matches!(future.as_mut().poll(&mut cx), Poll::Pending));
        backend.wait_prompt_started();
        drop(future);
        backend.release_prompt();
        wait_for_prompt_clear(&platform.push_ops);

        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.register_calls(), 0);
        assert!(
            !backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
            "dropped future must not write Enabled after the late grant"
        );
    }

    #[test]
    fn dropped_enable_initiator_with_merged_waiter_still_enables_and_registers() {
        use std::task::{Context, Poll, Waker};

        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission(PushPermission::Undetermined);
        backend.set_prompt_result(PushPermission::Granted);
        backend.block_prompt();
        let platform = platform_with(&backend);

        let mut initiator = PushRegistrar::set_enabled(&platform, true);
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert!(matches!(initiator.as_mut().poll(&mut cx), Poll::Pending));
        backend.wait_prompt_started();

        let mut waiter = PushRegistrar::set_enabled(&platform, true);
        assert!(matches!(waiter.as_mut().poll(&mut cx), Poll::Pending));
        wait_for_waiters(&platform.push_ops, 1);
        drop(initiator);

        backend.release_prompt();
        let deadline = Instant::now() + Duration::from_secs(2);
        let outcome = loop {
            if let Poll::Ready(result) = waiter.as_mut().poll(&mut cx) {
                break result;
            }
            assert!(
                Instant::now() < deadline,
                "merged waiter did not complete after the prompt closed"
            );
            thread::sleep(Duration::from_millis(5));
        };
        outcome.expect("merged waiter succeeds");
        wait_for_prompt_clear(&platform.push_ops);

        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.register_calls(), 1);
        assert!(
            backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
            "merged waiter must still write Enabled after the initiator drops"
        );
    }

    #[test]
    fn enable_guard_blocks_register_before_and_after_permission_read() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Granted);
        let platform = platform_with(&backend);
        let allowed = Arc::new(AtomicBool::new(false));
        let gate = Arc::clone(&allowed);
        platform.set_push_enable_guard(Arc::new(move || gate.load(Ordering::SeqCst)));

        let error = platform
            .push_ops
            .set_enabled(true)
            .expect_err("closed guard must refuse before reading permission");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(backend.register_calls(), 0);
        assert_eq!(backend.raw_intent(), None);
        allowed.store(true, Ordering::SeqCst);
        platform
            .push_ops
            .set_enabled(true)
            .expect("open guard allows enable");
        assert_eq!(backend.register_calls(), 1);

        // The guard is rechecked while holding the ops lock after the fresh
        // permission read, closing a reset that lands while that read blocked.
        let backend = Arc::new(FakeBackend::default());
        backend.set_permission(PushPermission::Granted);
        backend.block_permission_read();
        let platform = Arc::new(platform_with(&backend));
        let allowed = Arc::new(AtomicBool::new(true));
        let gate = Arc::clone(&allowed);
        platform.set_push_enable_guard(Arc::new(move || gate.load(Ordering::SeqCst)));
        let worker_platform = Arc::clone(&platform);
        let enable = thread::spawn(move || worker_platform.push_ops.set_enabled(true));
        backend.wait_permission_read_started();
        allowed.store(false, Ordering::SeqCst);
        backend.release_permission_read();
        let error = enable.join().unwrap().expect_err("reset guard wins");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(backend.register_calls(), 0);
        assert!(
            !backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == "enabled"),
            "blocked reset must not write Enabled or register"
        );
    }
}
