use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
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

pub struct AndroidPlatform {
    sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
    push_enabled: AtomicBool,
}

impl Default for AndroidPlatform {
    fn default() -> Self {
        Self {
            sink: Mutex::new(None),
            push_enabled: AtomicBool::new(false),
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
        // FCM registration is frozen; report user intent only and never claim a
        // token. The OS notification permission is not queried yet.
        PushStatus {
            enabled: self.push_enabled.load(Ordering::SeqCst),
            permission: PushPermission::Undetermined,
            token_available: false,
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        None
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        if enabled {
            // No FCM token source yet: fail closed instead of pretending push
            // is enabled.
            Err(PlatformError::new(PlatformErrorCode::NotConfigured))
        } else {
            self.push_enabled.store(false, Ordering::SeqCst);
            Ok(())
        }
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
