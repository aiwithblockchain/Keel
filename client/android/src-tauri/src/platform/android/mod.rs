use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use jni::objects::{JObject, JString, JValue};
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

pub(crate) mod bridge;
pub(crate) mod tls;

/// Stable AndroidKeyStore alias stored as the session's `BioWrap.blob_ref`.
pub const BIO_BLOB_REF: &str = bridge::BIO_BLOB_REF;

/// How long `scan_start` waits for a previously timed-out stop to settle before
/// answering busy. The command worker can afford this; a main-thread wait could
/// not.
const START_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

/// Splits the Kotlin `"status|canRequest"` encoding returned by the
/// notification permission bridge.
fn parse_permission(raw: &str) -> (String, bool) {
    let mut parts = raw.split('|');
    let status = parts.next().unwrap_or("unknown").to_string();
    let can_request = parts.next() == Some("1");
    (status, can_request)
}

/// Why Kotlin refused `start` before a session existed. A missing camera
/// permission is `denied` (an unreadable status fails closed into the same
/// bucket); anything else is `no_camera`, which is also how the shell treats
/// a start that returned false on a device that does have a camera.
fn start_refusal() -> &'static str {
    let denied = bridge::camera_permission()
        .map(|raw| parse_permission(&raw).0 != "granted")
        .unwrap_or(true);
    if denied {
        "denied"
    } else {
        "no_camera"
    }
}

const PUSH_PREFS: &str = "keel.push";
/// Tri-state intent stored as a string: missing = Unset (resolves enabled),
/// `"enabled"` = Enabled, `"disabled"` = Disabled. The unpublished dev build's
/// boolean `enabled` key is ignored on read and removed on write/reset: its
/// `false` could not prove an explicit user close, so it migrates to Unset.
const PUSH_INTENT_KEY: &str = "intent";
const PUSH_INTENT_ENABLED: &str = "enabled";
const PUSH_INTENT_DISABLED: &str = "disabled";
const PUSH_LEGACY_ENABLED_KEY: &str = "enabled";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PushIntent {
    Unset,
    Enabled,
    Disabled,
}

fn push_intent_value(intent: PushIntent) -> Option<&'static str> {
    match intent {
        PushIntent::Unset => None,
        PushIntent::Enabled => Some(PUSH_INTENT_ENABLED),
        PushIntent::Disabled => Some(PUSH_INTENT_DISABLED),
    }
}

fn push_jni_failure() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

fn push_enabled_prefs<'local>(
    env: &mut jni::JNIEnv<'local>,
    context: &JObject<'local>,
) -> Result<JObject<'local>, PlatformError> {
    let name = env
        .new_string(PUSH_PREFS)
        .map_err(|_| push_jni_failure())?;
    let prefs = env
        .call_method(
            context,
            "getSharedPreferences",
            "(Ljava/lang/String;I)Landroid/content/SharedPreferences;",
            &[JValue::Object(&name), JValue::Int(0)],
        )
        .and_then(|value| value.l())
        .map_err(|_| push_jni_failure())?;
    if prefs.is_null() {
        return Err(push_jni_failure());
    }
    Ok(prefs)
}

fn load_push_intent() -> Result<PushIntent, PlatformError> {
    bridge::with_env(|env, context| {
        let prefs = push_enabled_prefs(env, &context)?;
        let key = env
            .new_string(PUSH_INTENT_KEY)
            .map_err(|_| push_jni_failure())?;
        let null = JObject::null();
        let raw = env
            .call_method(
                &prefs,
                "getString",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&key), JValue::Object(&null)],
            )
            .and_then(|value| value.l())
            .map_err(|_| push_jni_failure())?;
        if raw.is_null() {
            return Ok(PushIntent::Unset);
        }
        let intent: String = env
            .get_string(&JString::from(raw))
            .map_err(|_| push_jni_failure())?
            .into();
        match intent.as_str() {
            PUSH_INTENT_ENABLED => Ok(PushIntent::Enabled),
            PUSH_INTENT_DISABLED => Ok(PushIntent::Disabled),
            // Only a missing key is Unset; any other stored value is corrupt
            // and fails closed rather than defaulting to enabled.
            _ => Err(push_jni_failure()),
        }
    })
}

fn load_push_enabled() -> Result<bool, PlatformError> {
    Ok(!matches!(load_push_intent()?, PushIntent::Disabled))
}

fn store_push_intent(intent: PushIntent) -> Result<(), PlatformError> {
    bridge::with_env(|env, context| {
        let prefs = push_enabled_prefs(env, &context)?;
        let editor = env
            .call_method(
                &prefs,
                "edit",
                "()Landroid/content/SharedPreferences$Editor;",
                &[],
            )
            .and_then(|value| value.l())
            .map_err(|_| push_jni_failure())?;
        let legacy_key = env
            .new_string(PUSH_LEGACY_ENABLED_KEY)
            .map_err(|_| push_jni_failure())?;
        let editor = env
            .call_method(
                &editor,
                "remove",
                "(Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                &[JValue::Object(&legacy_key)],
            )
            .and_then(|value| value.l())
            .map_err(|_| push_jni_failure())?;
        let key = env
            .new_string(PUSH_INTENT_KEY)
            .map_err(|_| push_jni_failure())?;
        let editor = match push_intent_value(intent) {
            Some(value) => {
                let value = env.new_string(value).map_err(|_| push_jni_failure())?;
                env.call_method(
                    &editor,
                    "putString",
                    "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                    &[JValue::Object(&key), JValue::Object(&value)],
                )
                .and_then(|value| value.l())
                .map_err(|_| push_jni_failure())?
            }
            None => env
                .call_method(
                    &editor,
                    "remove",
                    "(Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                    &[JValue::Object(&key)],
                )
                .and_then(|value| value.l())
                .map_err(|_| push_jni_failure())?,
        };
        let committed = env
            .call_method(&editor, "commit", "()Z", &[])
            .map_err(|_| push_jni_failure())?
            .z()
            .map_err(|_| push_jni_failure())?;
        if committed {
            Ok(())
        } else {
            Err(push_jni_failure())
        }
    })
}

fn clear_push_enabled() -> Result<(), PlatformError> {
    store_push_intent(PushIntent::Unset)
}

fn os_push_permission() -> PushPermission {
    match bridge::notification_permission() {
        Ok(raw) => match parse_permission(&raw).0.as_str() {
            "granted" => PushPermission::Granted,
            "denied" => PushPermission::Denied,
            _ => PushPermission::Undetermined,
        },
        Err(_) => PushPermission::Undetermined,
    }
}

#[derive(Default)]
struct PushOps {
    generation: u64,
    next_prompt_id: u64,
    active_prompt: Option<ActivePushPrompt>,
}

struct ActivePushPrompt {
    id: u64,
    waiters: usize,
    result: Option<Result<(), PlatformError>>,
}

struct PushOpsState {
    ops: Mutex<PushOps>,
    wake: Condvar,
}

impl Default for PushOpsState {
    fn default() -> Self {
        Self {
            ops: Mutex::new(PushOps::default()),
            wake: Condvar::new(),
        }
    }
}

impl PushOpsState {
    fn lock(&self) -> std::sync::MutexGuard<'_, PushOps> {
        match self.ops.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn disable_push_intent(push_ops: &PushOpsState) -> Result<(), PlatformError> {
    // Explicit close lands immediately, even while an OS prompt is in flight:
    // bumping the generation makes that late callback skip writing Enabled.
    let mut ops = push_ops.lock();
    ops.generation = ops.generation.wrapping_add(1);
    let result = store_push_intent(PushIntent::Disabled);
    drop(ops);
    result
}

fn request_push_permission_blocking(push_ops: &PushOpsState) -> Result<(), PlatformError> {
    let mut ops = push_ops.lock();

    if let Some(active) = ops.active_prompt.as_mut() {
        if let Some(result) = active.result {
            return result;
        }
        // A system prompt is already in flight: coalesce this duplicate call
        // into its outcome instead of opening a second dialog.
        active.waiters += 1;
        let prompt_id = active.id;
        loop {
            let Some(active) = ops.active_prompt.as_mut() else {
                return Err(push_jni_failure());
            };
            if active.id != prompt_id {
                return Err(push_jni_failure());
            }
            if let Some(result) = active.result {
                active.waiters -= 1;
                let result = result;
                if active.waiters == 0 {
                    ops.active_prompt = None;
                }
                drop(ops);
                push_ops.wake.notify_all();
                return result;
            }
            ops = match push_ops.wake.wait(ops) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
    }

    let generation = ops.generation;
    let intent = load_push_intent()?;
    let raw = bridge::notification_permission()?;
    let (status, can_request) = parse_permission(&raw);
    match status.as_str() {
        "granted" => {
            // Disabled -> Enabled only after OS permission is actually held.
            return if matches!(intent, PushIntent::Disabled) {
                store_push_intent(PushIntent::Enabled)
            } else {
                Ok(())
            };
        }
        // Android 13+ user-initiated retry while the system still offers a
        // dialog (UI enforces the >=7-day cooldown); permanent denial never
        // prompts again.
        "notDetermined" | "denied" if can_request => {}
        "denied" => return Err(PlatformError::new(PlatformErrorCode::NotificationDenied)),
        _ => return Err(push_jni_failure()),
    }

    let prompt_id = ops.next_prompt_id.wrapping_add(1);
    ops.next_prompt_id = prompt_id;
    ops.active_prompt = Some(ActivePushPrompt {
        id: prompt_id,
        waiters: 0,
        result: None,
    });
    let was_disabled = matches!(intent, PushIntent::Disabled);
    drop(ops);

    let prompt_result = (|| -> Result<(), PlatformError> {
        let raw = bridge::request_notification_permission()?;
        let (status, _) = parse_permission(&raw);
        match status.as_str() {
            "granted" => Ok(()),
            "denied" => Err(PlatformError::new(PlatformErrorCode::NotificationDenied)),
            _ => Err(push_jni_failure()),
        }
    })();

    let mut ops = push_ops.lock();
    let explicit_change_won = ops.generation != generation;
    let mut final_result = prompt_result;
    if !explicit_change_won && final_result.is_ok() && was_disabled {
        // The user explicitly re-enabled from Disabled: only a granted OS
        // prompt writes Enabled. Denial keeps Disabled.
        final_result = store_push_intent(PushIntent::Enabled);
    }
    if let Some(active) = ops.active_prompt.as_mut() {
        if active.id == prompt_id {
            active.result = Some(final_result);
            if active.waiters == 0 {
                ops.active_prompt = None;
            }
        }
    }
    push_ops.wake.notify_all();
    drop(ops);
    final_result
}

pub struct AndroidPlatform {
    sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
    push_ops: Arc<PushOpsState>,
}

impl Default for AndroidPlatform {
    fn default() -> Self {
        Self {
            sink: Mutex::new(None),
            push_ops: Arc::new(PushOpsState::default()),
        }
    }
}

impl AndroidPlatform {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn app_data_dir(&self) -> Result<PathBuf, PlatformError> {
        bridge::app_data_dir()
    }

    pub fn lifecycle_clock_ms(&self) -> Result<u64, PlatformError> {
        bridge::elapsed_realtime_ms()
    }

    pub fn clear_clipboard(&self) -> Result<(), PlatformError> {
        bridge::clear_clipboard()
    }

    pub fn read_clipboard_text(&self) -> Result<Option<String>, PlatformError> {
        bridge::read_clipboard_text()
    }

    pub fn clear_clipboard_if_hash(&self, expected: &str) -> Result<bool, PlatformError> {
        bridge::clear_clipboard_if_hash(expected)
    }

    pub fn refresh_token_load() -> Result<Option<Zeroizing<String>>, PlatformError> {
        bridge::refresh_token_load()
    }

    pub fn refresh_token_store(token: &str) -> Result<(), PlatformError> {
        bridge::refresh_token_store(token)
    }

    pub fn refresh_token_clear() -> Result<(), PlatformError> {
        bridge::refresh_token_clear()
    }

    /// Clears the explicit push intent during an account erase/wipe so the
    /// next vault starts at Unset (resolves enabled). The normal user toggle
    /// goes through `PushRegistrar::set_enabled`; this synchronous path keeps
    /// the OS permission and token intact and invalidates any in-flight prompt.
    pub fn reset_push_intent(&self) -> Result<(), PlatformError> {
        let mut ops = self.push_ops.lock();
        ops.generation = ops.generation.wrapping_add(1);
        let result = clear_push_enabled();
        drop(ops);
        result
    }

    /// Reads OS permission state without prompting. Only notifications and the
    /// camera are exposed today; every other kind is hidden from the UI.
    pub fn permission_state(&self, kind: &str) -> crate::platform::PermissionInfo {
        let raw = match kind {
            "notifications" => bridge::notification_permission(),
            "camera" => bridge::camera_permission(),
            _ => return crate::platform::PermissionInfo::unsupported(kind),
        };
        let (status, can_request) = raw
            .map(|raw| parse_permission(&raw))
            .unwrap_or_else(|_| ("unknown".to_string(), false));
        crate::platform::PermissionInfo {
            kind: kind.to_string(),
            status,
            supported: true,
            can_request,
        }
    }

    /// Asks the OS, blocking the calling worker thread until the system dialog
    /// settles (the command runs on a blocking thread, never the UI thread).
    pub fn request_permission(
        &self,
        kind: &str,
    ) -> Result<crate::platform::PermissionInfo, PlatformError> {
        let raw = match kind {
            "notifications" => bridge::request_notification_permission()?,
            "camera" => bridge::request_camera_permission()?,
            _ => return Ok(crate::platform::PermissionInfo::unsupported(kind)),
        };
        let (status, can_request) = parse_permission(&raw);
        // The log field is whitelisted: the Kotlin bridge is ours, but a
        // free-form status must never reach logcat. The UI keeps the raw value
        // in `PermissionInfo.status`.
        let logged_status = match status.as_str() {
            "granted" | "denied" | "notDetermined" => status.as_str(),
            _ => "unknown",
        };
        // The only permission producer: a prompt that actually ran and changed
        // (or confirmed) the OS state. Plain reads stay silent so polling the
        // settings page cannot flood the log.
        crate::scanner::log_event(&format!(
            "permission.change kind={kind} status={logged_status}",
        ));
        Ok(crate::platform::PermissionInfo {
            kind: kind.to_string(),
            status,
            supported: true,
            can_request,
        })
    }

    /// Scanner support as `(supported, torch)`. Read-only: the bridge reads
    /// camera characteristics and never opens the camera; a failed call
    /// reports no support.
    pub fn scan_capabilities(&self) -> (bool, bool) {
        bridge::scan_capabilities()
            .map(|raw| crate::platform::parse_capabilities(&raw))
            .unwrap_or((false, false))
    }

    /// Starts the camera scanner session. `Ok(true)` means the preview is up;
    /// `Ok(false)` is a refusal before the session began. The event barrier
    /// opens first so the first decoded frame can publish, and is re-checked
    /// once the camera has bound: a lock stops the camera and closes the
    /// barrier without waiting for this call, and that outcome must not be
    /// reported as a running session.
    ///
    /// The re-check depends on the lock path's stop being idempotent — that
    /// stop is what releases a session whose bind raced the lock. Do not drop
    /// the re-check on the assumption that a later `scan_stop` will arrive.
    pub fn scan_start(&self) -> Result<bool, PlatformError> {
        // A stop that timed out leaves one event still settling and a camera
        // stop retried in the background. A new session must not bind over
        // that one: halt it again and wait (bounded) for the settle; when it
        // does not come, answer busy without opening the barrier or touching
        // the camera. This runs on the command worker, so the wait cannot
        // revive the pipe deadlock that a main-thread wait would.
        if crate::scanner::stop_pending() {
            let _ = bridge::scan_stop();
            if !crate::scanner::wait_for_previous_stop(START_SETTLE_TIMEOUT) {
                crate::scanner::log_event(&format!(
                    "scan.start result=busy gen={}",
                    crate::scanner::current_epoch(),
                ));
                return Ok(false);
            }
        }
        let Some(token) = crate::scanner::begin() else {
            // Busy: the previous publish still holds the gate, or the vault
            // locked mid-flight. The barrier is closed and a retry owns the
            // settle; no camera was touched.
            crate::scanner::log_event(&format!(
                "scan.start result=busy gen={}",
                crate::scanner::current_epoch(),
            ));
            return Ok(false);
        };
        let (outcome, result) = match bridge::scan_start(token as i64) {
            Ok(true) => {
                if crate::scanner::is_active() {
                    (Ok(true), "ok")
                } else {
                    // Deterministic: the barrier is already closed, so stop the
                    // camera this call started and answer `false`.
                    let _ = bridge::scan_stop();
                    (Ok(false), "busy")
                }
            }
            Ok(false) => {
                // Kotlin refused before a session existed: the camera
                // permission or the hardware is the only reason it reports.
                let refusal = start_refusal();
                let _ = crate::scanner::end();
                (Ok(false), refusal)
            }
            Err(error) => {
                let _ = crate::scanner::end();
                (Err(error), "failed")
            }
        };
        crate::scanner::log_event(&format!("scan.start result={result} gen={token}"));
        outcome
    }

    /// Stops the session. The barrier closes before the Kotlin teardown runs,
    /// so a frame or timeout that lost the race is dropped here.
    ///
    /// A barrier timeout does not skip the camera stop: the barrier is closed
    /// either way, and leaving the camera running is worse than the one event
    /// that may still be in flight. The command reports `INTERNAL` so the
    /// caller knows the settle was not clean and retries.
    pub fn scan_stop(&self) -> Result<(), PlatformError> {
        let gen = crate::scanner::current_epoch();
        let barrier = crate::scanner::end();
        let stopped = bridge::scan_stop();
        // `timeout` is reserved for the shell's own settle timeout and only
        // pairs with `gate_timeout`; a camera stop failure outranks it because
        // that is what the caller has to act on.
        let (source, result) = match (&stopped, &barrier) {
            (Err(_), _) => ("ui", "camera_error"),
            (Ok(()), Err(_)) => ("timeout", "gate_timeout"),
            (Ok(()), Ok(())) => ("ui", "ok"),
        };
        crate::scanner::log_event(&format!(
            "scan.stop source={source} result={result} gen={gen}",
        ));
        match (barrier, stopped) {
            (Ok(()), Ok(())) => Ok(()),
            (_, Err(error)) => Err(error),
            (Err(_), Ok(())) => Err(PlatformError::new(PlatformErrorCode::Internal)),
        }
    }

    pub fn scan_torch(&self, on: bool) -> Result<bool, PlatformError> {
        bridge::scan_torch(on)
    }

    pub fn open_app_settings(&self, notifications: bool) -> Result<bool, PlatformError> {
        bridge::open_app_settings(notifications)
    }

    pub fn open_external(&self, url: &str) -> Result<bool, PlatformError> {
        bridge::open_external(url)
    }

    /// Synchronous variant used by security-critical paths that already run on a
    /// blocking thread.
    pub fn delete_biometric_key(&self) -> Result<(), PlatformError> {
        bridge::delete_key()
    }

    /// Wraps the MWK, telling the platform whether a wrap already exists.
    ///
    /// `replace_existing == false` lets the platform clear a stale orphan alias
    /// before creating a key; `true` requires the existing key/blob to stay
    /// valid until the new blob is persisted.
    pub async fn wrap_with_mode(
        &self,
        mwk: &[u8],
        replace_existing: bool,
    ) -> Result<BioBlob, PlatformError> {
        bridge::wrap(mwk, replace_existing).await.map(BioBlob::new)
    }

    pub fn dispatch(&self, event: LifecycleEvent) {
        let sink = match self.sink.lock() {
            Ok(slot) => slot.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        if let Some(sink) = sink {
            sink.on_lifecycle_event(event);
        }
    }
}

/// Lets the Activity accept the system back press again after a reload.
pub fn release_back_guard() {
    let _ = bridge::release_back_guard();
}

#[async_trait]
impl BiometricVault for AndroidPlatform {
    fn status(&self) -> BioStatus {
        bridge::biometric_status().unwrap_or(BioStatus::Unsupported)
    }

    async fn wrap(&self, mwk: &[u8]) -> Result<BioBlob, PlatformError> {
        self.wrap_with_mode(mwk, true).await
    }

    async fn unwrap(&self, blob: &BioBlob) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
        bridge::unwrap(blob.as_bytes()).await.map(Zeroizing::new)
    }

    async fn delete(&self) -> Result<(), PlatformError> {
        bridge::delete_key()
    }
}

#[async_trait]
impl PushRegistrar for AndroidPlatform {
    fn status(&self) -> PushStatus {
        // Unset (missing key) and Enabled resolve true; Disabled resolves
        // false; a storage read failure/corrupt value fails closed to false
        // without overwriting the stored state. Only reading happens here: no
        // OS prompt, registration, or network. No FCM token source exists
        // before P1, so `current_token` reports None and `token_available` is
        // false.
        PushStatus {
            enabled: load_push_enabled().unwrap_or(false),
            permission: os_push_permission(),
            token_available: self.current_token().is_some(),
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        // P1 supplies the OS-issued token from FCM; it must stay readable while
        // the app-level intent is disabled or OS permission is unavailable so
        // unregistration retries can use it.
        None
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        // set_enabled(true) is the only entry that may ask the OS for
        // permission/registration; core gates it on unlocked + open network
        // gate. Unset/Enabled stay resolving true even when the OS denies;
        // Disabled becomes Enabled only after permission is actually granted,
        // and stays Disabled on denial. set_enabled(false) persists Disabled
        // immediately without revoking permission or clearing the token. A
        // concurrent prompt is coalesced and an explicit close already on disk
        // wins over any late permission callback. P1 keeps FCM registration
        // behind the same gate.
        let push_ops = Arc::clone(&self.push_ops);
        tauri::async_runtime::spawn_blocking(move || {
            if enabled {
                request_push_permission_blocking(&push_ops)
            } else {
                disable_push_intent(&push_ops)
            }
        })
        .await
        .map_err(|_| PlatformError::new(PlatformErrorCode::Internal))?
    }
}

impl SecureScreen for AndroidPlatform {
    fn set_secure(&self, secure: bool) {
        let _ = bridge::set_secure(secure);
    }
}

impl AppLifecycle for AndroidPlatform {
    fn set_sink(&self, sink: Option<Arc<dyn LifecycleSink>>) {
        match self.sink.lock() {
            Ok(mut slot) => *slot = sink,
            Err(poisoned) => *poisoned.into_inner() = sink,
        }
    }
}
