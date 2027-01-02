use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use jni::objects::{JObject, JString, JValue};
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

mod push_intent;
use push_intent::{parse_permission, PushBackend, PushIntentController};

use crate::platform::{runtime_permission, RuntimePermission};

const PUSH_PREFS: &str = "keel.push";

pub(crate) mod bridge;
pub(crate) mod tls;

/// Stable AndroidKeyStore alias stored as the session's `BioWrap.blob_ref`.
pub const BIO_BLOB_REF: &str = bridge::BIO_BLOB_REF;

/// How long `scan_start` waits for a previously timed-out stop to settle before
/// answering busy. The command worker can afford this; a main-thread wait could
/// not.
const START_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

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

struct AndroidPushBackend;

impl PushBackend for AndroidPushBackend {
    fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError> {
        bridge::with_env(|env, context| {
            let prefs = push_enabled_prefs(env, &context)?;
            let key = env.new_string(key).map_err(|_| push_jni_failure())?;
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
                return Ok(None);
            }
            let value: String = env
                .get_string(&JString::from(raw))
                .map_err(|_| push_jni_failure())?
                .into();
            Ok(Some(value))
        })
    }

    fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError> {
        bridge::with_env(|env, context| {
            let prefs = push_enabled_prefs(env, &context)?;
            let mut editor = env
                .call_method(
                    &prefs,
                    "edit",
                    "()Landroid/content/SharedPreferences$Editor;",
                    &[],
                )
                .and_then(|value| value.l())
                .map_err(|_| push_jni_failure())?;
            for key in removes {
                let key = env.new_string(*key).map_err(|_| push_jni_failure())?;
                editor = env
                    .call_method(
                        &editor,
                        "remove",
                        "(Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                        &[JValue::Object(&key)],
                    )
                    .and_then(|value| value.l())
                    .map_err(|_| push_jni_failure())?;
            }
            for (key, value) in puts {
                let key = env.new_string(*key).map_err(|_| push_jni_failure())?;
                let value = env.new_string(*value).map_err(|_| push_jni_failure())?;
                editor = env
                    .call_method(
                        &editor,
                        "putString",
                        "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                        &[JValue::Object(&key), JValue::Object(&value)],
                    )
                    .and_then(|value| value.l())
                    .map_err(|_| push_jni_failure())?;
            }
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

    fn permission_raw(&self) -> Result<String, PlatformError> {
        bridge::notification_permission()
    }

    fn request_permission_raw(&self) -> Result<String, PlatformError> {
        bridge::request_notification_permission()
    }

    fn register_remote(&self) -> Result<(), PlatformError> {
        bridge::push_ensure_registered()
    }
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

pub struct AndroidPlatform {
    sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
    push_ops: Arc<PushIntentController>,
}

impl Default for AndroidPlatform {
    fn default() -> Self {
        Self {
            sink: Mutex::new(None),
            push_ops: Arc::new(PushIntentController::new(Arc::new(
                AndroidPushBackend,
            ))),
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

    /// Applies FLAG_SECURE and returns Ok only after Kotlin confirms the live
    /// window carries (or has cleared) the flag. Used by the shell's secure
    /// gate; the void trait adapter below keeps the shared portability trait.
    pub fn set_secure_checked(&self, secure: bool) -> Result<(), PlatformError> {
        bridge::set_secure(secure)
    }

    pub fn lifecycle_clock_ms(&self) -> Result<u64, PlatformError> {
        bridge::elapsed_realtime_ms()
    }

    pub fn clear_clipboard(&self) -> Result<(), PlatformError> {
        bridge::clear_clipboard()
    }

    pub fn clear_delivered_notifications(
        &self,
        expected_generation: u64,
    ) -> Result<bool, PlatformError> {
        bridge::clear_delivered_notifications(expected_generation)
    }

    pub fn notification_clear_generation(&self) -> Result<u64, PlatformError> {
        bridge::notification_clear_generation()
    }

    pub fn reset_notification_clear_generation(&self) -> Result<(), PlatformError> {
        bridge::reset_notification_clear_generation()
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
        self.push_ops.reset_intent()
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

    /// Reads OS permission state without prompting. Only notifications, the
    /// microphone, and the camera are exposed today; every other kind is hidden
    /// from the UI.
    pub fn permission_state(&self, kind: &str) -> crate::platform::PermissionInfo {
        let raw = match runtime_permission(kind) {
            Some(RuntimePermission::Notifications) => bridge::notification_permission(),
            Some(RuntimePermission::Microphone) => bridge::microphone_permission(),
            Some(RuntimePermission::Camera) => bridge::camera_permission(),
            None => return crate::platform::PermissionInfo::unsupported(kind),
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
        let raw = match runtime_permission(kind) {
            Some(RuntimePermission::Notifications) => bridge::request_notification_permission()?,
            Some(RuntimePermission::Microphone) => bridge::request_microphone_permission()?,
            Some(RuntimePermission::Camera) => bridge::request_camera_permission()?,
            None => return Ok(crate::platform::PermissionInfo::unsupported(kind)),
        };
        let (status, can_request) = parse_permission(&raw);
        let (status, can_request) =
            crate::platform::contract_permission_status(status, can_request);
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

    pub fn save_image(
        &self,
        png_base64: &str,
        file_name: &str,
    ) -> Result<bool, PlatformError> {
        bridge::save_image(png_base64, file_name)
    }

    pub fn write_clipboard_image(&self, bytes: &[u8], mime: &str) -> Result<bool, PlatformError> {
        bridge::write_clipboard_image(bytes, mime)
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
        // OS prompt, registration, or network. `current_token` is the cached
        // OS-issued FCM token and stays readable while disabled/permission is
        // lost so unregistration retries can use it.
        PushStatus {
            enabled: self.push_ops.status_enabled(),
            permission: os_push_permission(),
            token_available: self.current_token().is_some(),
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        // Strictly read-only: Kotlin returns the cached FCM token without
        // prompting or registering, or null on no GMS/no token/failure.
        bridge::push_current_token()
            .ok()
            .flatten()
            .filter(|token| !token.is_empty())
            .map(PushToken::new)
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        // set_enabled(true) is the only entry that may ask the OS for
        // permission/registration; core gates it on unlocked + open network
        // gate. Unset/Enabled stay resolving true even when the OS denies;
        // Disabled becomes Enabled only after permission is actually granted,
        // and stays Disabled on denial. set_enabled(false) persists Disabled
        // immediately without revoking permission or clearing the token. A
        // concurrent prompt is coalesced and an explicit close already on disk
        // wins over any late permission callback. No GMS/Firebase readiness
        // maps to Unsupported (PUSH_UNAVAILABLE) without prompting or
        // registering; FCM token acquisition starts only after an enable
        // actually landed.
        let push_ops = Arc::clone(&self.push_ops);
        tauri::async_runtime::spawn_blocking(move || {
            if enabled && !bridge::push_available().unwrap_or(false) {
                return Err(PlatformError::new(PlatformErrorCode::Unsupported));
            }
            push_ops.set_enabled(enabled)?;
            if enabled && push_ops.status_enabled() {
                // Token fetch is asynchronous and fail-soft; a JNI error only
                // leaves token_available false until the next sync trigger.
                let _ = bridge::push_ensure_registered();
            }
            Ok(())
        })
        .await
        .map_err(|_| PlatformError::new(PlatformErrorCode::Internal))?
    }
}

impl SecureScreen for AndroidPlatform {
    fn set_secure(&self, secure: bool) {
        if self.set_secure_checked(secure).is_err() {
            crate::core::log_warn("secure screen: FLAG_SECURE update was not confirmed");
        }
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
