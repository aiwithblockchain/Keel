//! Non-Android placeholder so the shell crate compiles and tests on a host.
//!
//! The Android build replaces this module with the JNI-backed implementation.

use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use keel_platform::{
    AppLifecycle, BioBlob, BioStatus, BiometricVault, LifecycleEvent, LifecycleSink, PlatformError,
    PlatformErrorCode, PushPermission, PushRegistrar, PushStatus, PushToken, SecureScreen,
};
use zeroize::Zeroizing;

#[cfg(test)]
#[path = "android/push_intent.rs"]
mod push_intent;

struct StubPush {
    enabled: bool,
    permission: PushPermission,
    token: Option<String>,
    available: bool,
    generation: u64,
    #[cfg(test)]
    set_enabled_calls: Vec<bool>,
}

impl Default for StubPush {
    fn default() -> Self {
        Self {
            enabled: true,
            permission: PushPermission::Undetermined,
            token: None,
            available: true,
            generation: 0,
            #[cfg(test)]
            set_enabled_calls: Vec::new(),
        }
    }
}

#[derive(Default)]
pub struct AndroidPlatform {
    sink: Mutex<Option<Arc<dyn LifecycleSink>>>,
    push: Mutex<StubPush>,
    #[cfg(test)]
    clipboard_text: Mutex<Option<String>>,
    #[cfg(test)]
    clear_notifications_calls: AtomicUsize,
    #[cfg(test)]
    clear_notifications_attempts: AtomicUsize,
    #[cfg(test)]
    clear_notifications_fail: AtomicBool,
    #[cfg(test)]
    clear_notifications_generation: AtomicU64,
    #[cfg(test)]
    clear_notifications_resets: AtomicUsize,
    #[cfg(test)]
    clear_notifications_generation_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    set_enabled_hook: Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>,
    /// Runs before the controller captures its generation, modeling a close
    /// that lands before `request_permission_blocking` starts.
    #[cfg(test)]
    set_enabled_pre_hook: Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>,
}

impl AndroidPlatform {
    fn lock_push(&self) -> std::sync::MutexGuard<'_, StubPush> {
        match self.push.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

#[cfg(test)]
impl AndroidPlatform {
    fn lock_clipboard(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        match self.clipboard_text.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    pub(crate) fn set_clipboard_text_for_test(&self, text: Option<&str>) {
        *self.lock_clipboard() = text.map(str::to_owned);
    }

    pub(crate) fn clipboard_text_for_test(&self) -> Option<String> {
        self.lock_clipboard().clone()
    }

    pub(crate) fn clear_delivered_notifications_calls(&self) -> usize {
        self.clear_notifications_calls.load(Ordering::SeqCst)
    }

    pub(crate) fn clear_delivered_notifications_attempts(&self) -> usize {
        self.clear_notifications_attempts.load(Ordering::SeqCst)
    }

    pub(crate) fn clear_delivered_notifications_resets(&self) -> usize {
        self.clear_notifications_resets.load(Ordering::SeqCst)
    }

    pub(crate) fn bump_clear_delivered_notifications_generation_for_test(&self) {
        self.clear_notifications_generation
            .fetch_add(1, Ordering::SeqCst);
    }

    pub(crate) fn set_clear_delivered_notifications_fail_for_test(&self, fail: bool) {
        self.clear_notifications_fail.store(fail, Ordering::SeqCst);
    }

    pub(crate) fn set_clear_delivered_notifications_generation_hook_for_test(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        let mut slot = match self.clear_notifications_generation_hook.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *slot = hook;
    }

    pub(crate) fn set_push_permission_for_test(&self, permission: PushPermission) {
        self.lock_push().permission = permission;
    }

    pub(crate) fn set_push_token_for_test(&self, token: Option<&str>) {
        self.lock_push().token = token.map(str::to_owned);
    }

    pub(crate) fn set_push_available_for_test(&self, available: bool) {
        self.lock_push().available = available;
    }

    pub(crate) fn push_set_enabled_calls(&self) -> Vec<bool> {
        self.lock_push().set_enabled_calls.clone()
    }

    pub(crate) fn set_push_set_enabled_hook_for_test(
        &self,
        hook: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    ) {
        let mut slot = match self.set_enabled_hook.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *slot = hook;
    }

    pub(crate) fn set_push_set_enabled_pre_hook_for_test(
        &self,
        hook: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    ) {
        let mut slot = match self.set_enabled_pre_hook.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *slot = hook;
    }
}

/// Stable alias used by the Android implementation; kept for cross-platform
/// compilation and static checks.
pub const BIO_BLOB_REF: &str = "keel.mwk.v1";

impl AndroidPlatform {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn app_data_dir(&self) -> Result<PathBuf, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    #[allow(dead_code)]
    pub fn lifecycle_clock_ms(&self) -> Result<u64, PlatformError> {
        Ok(crate::core::monotonic_ms())
    }

    pub fn clear_clipboard(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    pub fn clear_delivered_notifications(
        &self,
        expected_generation: u64,
    ) -> Result<bool, PlatformError> {
        #[cfg(test)]
        {
            self.clear_notifications_attempts
                .fetch_add(1, Ordering::SeqCst);
            if self.clear_notifications_generation.load(Ordering::SeqCst) != expected_generation {
                return Ok(false);
            }
            self.clear_notifications_calls
                .fetch_add(1, Ordering::SeqCst);
            return Ok(!self.clear_notifications_fail.load(Ordering::SeqCst));
        }
        #[cfg(not(test))]
        {
            let _ = expected_generation;
            Ok(true)
        }
    }

    pub fn notification_clear_generation(&self) -> Result<u64, PlatformError> {
        #[cfg(test)]
        {
            let generation = self.clear_notifications_generation.load(Ordering::SeqCst);
            let hook = match self.clear_notifications_generation_hook.lock() {
                Ok(guard) => guard.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            };
            if let Some(hook) = hook {
                hook();
            }
            return Ok(generation);
        }
        #[cfg(not(test))]
        {
            Ok(0)
        }
    }

    pub fn reset_notification_clear_generation(&self) -> Result<(), PlatformError> {
        #[cfg(test)]
        {
            self.clear_notifications_generation
                .fetch_add(1, Ordering::SeqCst);
            self.clear_notifications_resets
                .fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }

    pub fn read_clipboard_text(&self) -> Result<Option<String>, PlatformError> {
        #[cfg(test)]
        {
            return Ok(self.lock_clipboard().clone());
        }
        #[cfg(not(test))]
        {
            Ok(None)
        }
    }

    pub fn clear_clipboard_if_hash(&self, expected: &str) -> Result<bool, PlatformError> {
        #[cfg(test)]
        {
            if expected.is_empty() {
                return Ok(false);
            }
            let mut clipboard = self.lock_clipboard();
            let matches = clipboard.as_deref().is_some_and(|text| {
                !text.is_empty()
                    && crate::platform::clipboard_mark_of(Some(text)) == expected
            });
            if matches {
                *clipboard = None;
            }
            return Ok(matches);
        }
        #[cfg(not(test))]
        {
            let _ = expected;
            Ok(false)
        }
    }

    pub fn permission_state(&self, kind: &str) -> crate::platform::PermissionInfo {
        crate::platform::PermissionInfo::unsupported(kind)
    }

    pub fn request_permission(
        &self,
        kind: &str,
    ) -> Result<crate::platform::PermissionInfo, PlatformError> {
        Ok(crate::platform::PermissionInfo::unsupported(kind))
    }

    pub fn open_app_settings(&self, _notifications: bool) -> Result<bool, PlatformError> {
        Ok(false)
    }

    /// Scanner support as `(supported, torch)`.
    pub fn scan_capabilities(&self) -> (bool, bool) {
        (false, false)
    }

    /// No camera on the host build; a start is always refused.
    pub fn scan_start(&self) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn scan_stop(&self) -> Result<(), PlatformError> {
        Ok(())
    }

    pub fn scan_torch(&self, _on: bool) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn open_external(&self, _url: &str) -> Result<bool, PlatformError> {
        Ok(false)
    }

    /// Host builds have no photo library; saving always fails closed.
    pub fn save_image(
        &self,
        _png_base64: &str,
        _file_name: &str,
    ) -> Result<bool, PlatformError> {
        Ok(false)
    }

    /// Host builds have no clipboard image staging; copying always answers
    /// "not copied".
    pub fn write_clipboard_image(&self, _bytes: &[u8], _mime: &str) -> Result<bool, PlatformError> {
        Ok(false)
    }

    pub fn delete_biometric_key(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    pub fn reset_push_intent(&self) -> Result<(), PlatformError> {
        let mut push = self.lock_push();
        push.enabled = true;
        push.generation = push.generation.wrapping_add(1);
        Ok(())
    }

    pub fn settle_late_push_enable(&self) -> Result<(), PlatformError> {
        Ok(())
    }

    pub fn clear_late_push_enable_on_denial(&self) {}

    pub async fn wrap_with_mode(
        &self,
        _mwk: &[u8],
        _replace_existing: bool,
    ) -> Result<BioBlob, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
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

#[async_trait]
impl BiometricVault for AndroidPlatform {
    fn status(&self) -> BioStatus {
        BioStatus::Unsupported
    }

    async fn wrap(&self, _mwk: &[u8]) -> Result<BioBlob, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    async fn unwrap(&self, _blob: &BioBlob) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }

    async fn delete(&self) -> Result<(), PlatformError> {
        Err(PlatformError::new(PlatformErrorCode::NotConfigured))
    }
}

#[async_trait]
impl PushRegistrar for AndroidPlatform {
    fn status(&self) -> PushStatus {
        let push = self.lock_push();
        PushStatus {
            enabled: push.enabled,
            permission: push.permission,
            token_available: push.available && push.token.is_some(),
        }
    }

    fn current_token(&self) -> Option<PushToken> {
        let push = self.lock_push();
        if !push.available {
            return None;
        }
        push.token.clone().map(PushToken::new)
    }

    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        // Model a device without usable GMS/Firebase: enabling fails closed as
        // Unsupported (mapped to PUSH_UNAVAILABLE), while disabling still
        // persists the app-level intent so unregister can retry.
        if enabled && !self.lock_push().available {
            return Err(PlatformError::new(PlatformErrorCode::Unsupported));
        }
        #[cfg(test)]
        let pre_hook = match self.set_enabled_pre_hook.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        #[cfg(test)]
        if let Some(pre_hook) = pre_hook {
            pre_hook(enabled);
        }
        let started_generation = self.lock_push().generation;
        #[cfg(test)]
        let hook = match self.set_enabled_hook.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        #[cfg(test)]
        if let Some(hook) = hook {
            hook(enabled);
        }
        let mut push = self.lock_push();
        #[cfg(test)]
        push.set_enabled_calls.push(enabled);
        if !enabled {
            push.enabled = false;
            push.generation = push.generation.wrapping_add(1);
            return Ok(());
        }
        if push.generation != started_generation {
            // Model the platform controller's late-callback rule: an explicit
            // close landed while the prompt was open, so the callback must not
            // write Enabled back even if the user granted permission.
            if push.permission == PushPermission::Undetermined {
                push.permission = PushPermission::Granted;
            }
            return Ok(());
        }
        match push.permission {
            PushPermission::Granted => {
                push.enabled = true;
                Ok(())
            }
            PushPermission::Undetermined => {
                // The host stub has no system dialog. Model an accepted prompt
                // so tests can exercise the enabled path; tests that need a
                // denial set the permission to Denied explicitly.
                push.permission = PushPermission::Granted;
                push.enabled = true;
                Ok(())
            }
            // Denial never flips the intent: Unset/Enabled stay true and an
            // explicit Disabled stays false.
            PushPermission::Denied => {
                Err(PlatformError::new(PlatformErrorCode::NotificationDenied))
            }
            _ => Err(PlatformError::new(PlatformErrorCode::Internal)),
        }
    }
}

impl SecureScreen for AndroidPlatform {
    fn set_secure(&self, _secure: bool) {}
}

impl AppLifecycle for AndroidPlatform {
    fn set_sink(&self, sink: Option<Arc<dyn LifecycleSink>>) {
        match self.sink.lock() {
            Ok(mut slot) => *slot = sink,
            Err(poisoned) => *poisoned.into_inner() = sink,
        }
    }
}
