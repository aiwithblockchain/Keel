#[cfg(target_os = "android")]
pub(crate) mod android;
#[cfg(not(target_os = "android"))]
mod stub;

#[cfg(target_os = "android")]
pub use android::AndroidPlatform;
#[cfg(not(target_os = "android"))]
pub use stub::AndroidPlatform;

/// Shell-side mirror of the contracts `PermissionState` (which the contracts
/// crate does not model). The command layer serializes it as a JSON array
/// because this crate has no direct serde dependency; the TS adapter rebuilds
/// the object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionInfo {
    pub kind: String,
    pub status: String,
    pub supported: bool,
    pub can_request: bool,
}

impl PermissionInfo {
    pub fn into_tuple(self) -> (String, String, bool, bool) {
        (self.kind, self.status, self.supported, self.can_request)
    }

    /// Every kind the shell does not expose reports unsupported so the UI
    /// hides its row; the request path echoes the same shape.
    pub fn unsupported(kind: &str) -> Self {
        Self {
            kind: kind.to_string(),
            status: "unknown".to_string(),
            supported: false,
            can_request: false,
        }
    }
}

#[cfg(target_os = "android")]
pub fn refresh_token_load(
) -> Result<Option<zeroize::Zeroizing<String>>, keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_load()
}

#[cfg(target_os = "android")]
pub fn refresh_token_store(token: &str) -> Result<(), keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_store(token)
}

#[cfg(target_os = "android")]
pub fn refresh_token_clear() -> Result<(), keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_clear()
}

#[cfg(target_os = "android")]
pub use android::BIO_BLOB_REF;
#[cfg(not(target_os = "android"))]
pub use stub::BIO_BLOB_REF;

use tauri::{AppHandle, RunEvent};

/// Lets the Android Activity accept the system back press once the page is up.
#[cfg(target_os = "android")]
pub fn release_back_guard() {
    let _ = android::release_back_guard();
}

#[cfg(not(target_os = "android"))]
pub fn release_back_guard() {}

/// Forwards Tauri's mobile foreground/background events into the platform layer.
pub fn handle_run_event(app: &AppHandle, event: &RunEvent) {
    // A destroyed app must not leave media drafts or received copies behind.
    // The cleanup takes the storage fence with a ~1 s bound: when an erase or
    // a service build holds it the pass is skipped instead of blocking exit —
    // the next launch's startup sweep removes the same residue.
    if let RunEvent::Exit = event {
        use tauri::Manager;
        let state = app.state::<crate::core::CoreState>();
        state.exit_cleanup();
    }

    #[cfg(target_os = "android")]
    {
        use crate::core::CoreState;
        use tauri::{Manager, WindowEvent};

        let backgrounded = match event {
            RunEvent::WindowEvent {
                event: WindowEvent::Suspended,
                ..
            } => Some(true),
            RunEvent::WindowEvent {
                event: WindowEvent::Resumed,
                ..
            } => Some(false),
            _ => None,
        };
        if let Some(backgrounded) = backgrounded {
            use keel_contracts::vault::VaultLockReason;
            let state = app.state::<CoreState>();
            match state.sample_clock() {
                Some(clock) => {
                    let lifecycle = if backgrounded {
                        keel_platform::LifecycleEvent::Backgrounded {
                            monotonic_ms: clock,
                        }
                    } else {
                        keel_platform::LifecycleEvent::Foregrounded {
                            monotonic_ms: clock,
                        }
                    };
                    state.platform().dispatch(lifecycle);
                }
                // Without a deep-sleep-aware clock the lock timeout cannot be
                // evaluated; fail closed instead of mixing clocks.
                None => {
                    let _ = state.lock_now(VaultLockReason::Background);
                }
            }
        }
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, event);
    }
}
