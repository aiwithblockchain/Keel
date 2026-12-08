#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
mod stub;

#[cfg(target_os = "android")]
pub use android::AndroidPlatform;
#[cfg(not(target_os = "android"))]
pub use stub::AndroidPlatform;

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
            match state.platform().lifecycle_clock_ms() {
                Ok(clock) => {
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
                Err(_) => {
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
