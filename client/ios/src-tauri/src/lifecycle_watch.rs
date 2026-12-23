//! iOS lifecycle watch: authoritative AppState signals and lifecycle dispatch.
//!
//! Observes `UIApplicationWillResignActiveNotification` and
//! `UIApplicationDidBecomeActiveNotification` directly. Inactive covers
//! (Control Center, notification shade, calls, system sheets) and background
//! round-trips both produce the match pair that drives `keel:app-background` /
//! `keel:app-active` and the lock/session bridge. Tauri's `Suspended` /
//! `Resumed` window events are not a second source: `Resumed` only maps
//! `willEnterForeground`, and dual feeding would duplicate signals and could
//! race the lock decision. `keel:app-active` is emitted only after the
//! foreground lock decision and its lock event (`app-locked` / `soft-locked`)
//! have completed.

/// Installs the observers once, on the main queue. Call after [`crate::core`]'s
/// state is managed so the notification blocks can look it up.
pub fn install(app: tauri::AppHandle) {
    imp::install(app);
}

#[cfg(target_os = "ios")]
mod imp {
    use std::cell::RefCell;
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::MainThreadMarker;
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue,
    };
    use objc2_ui_kit::{
        UIApplication, UIApplicationDidBecomeActiveNotification, UIApplicationState,
        UIApplicationWillResignActiveNotification,
    };
    use tauri::Manager;

    use crate::core::CoreState;

    thread_local! {
        /// Tokens returned by `addObserverForName:...`; retaining them keeps the
        /// observers alive for the process lifetime.
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(Vec::new()) };
    }

    pub fn install(app: tauri::AppHandle) {
        let block = RcBlock::new(move || install_on_main(app.clone()));
        // SAFETY: `mainQueue` is process-wide; the block only runs on the main
        // thread, which is where UIKit notification registration belongs.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    fn install_on_main(app: tauri::AppHandle) {
        let Some(_mtm) = MainThreadMarker::new() else {
            crate::log::log_line("keel-ios: lifecycle watch skipped outside the main thread");
            return;
        };
        let center = NSNotificationCenter::defaultCenter();

        let resign_app = app.clone();
        let resign = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            let Some(_mtm) = MainThreadMarker::new() else {
                return;
            };
            on_will_resign_active(resign_app.clone());
        });
        // SAFETY: the notification name constant is an immutable framework
        // static; reading it copies the reference. `queue` is nil, so the
        // block runs synchronously on the posting thread; UIKit posts this
        // notification on the main thread.
        let resign_name = unsafe { UIApplicationWillResignActiveNotification };
        let resign_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(resign_name),
                None,
                None,
                &resign,
            )
        };
        OBSERVERS.with(|observers| observers.borrow_mut().push(resign_token));

        let active_app = app.clone();
        let active = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            let Some(_mtm) = MainThreadMarker::new() else {
                return;
            };
            // Returning to the foreground may attach the scene/WebView after
            // setup's install attempt; re-run the idempotent handler install.
            crate::theme::install();
            // `try_state` is structurally panic-free: it yields `None` when the
            // state is not managed (teardown, or a callback before `manage()`
            // ran) and the block just returns.
            let Some(state) = active_app.try_state::<CoreState>() else {
                return;
            };
            state.handle_native_became_active(active_app.clone());
        });
        // SAFETY: same as above for the didBecomeActive constant and block.
        let active_name = unsafe { UIApplicationDidBecomeActiveNotification };
        let active_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(active_name),
                None,
                None,
                &active,
            )
        };
        OBSERVERS.with(|observers| observers.borrow_mut().push(active_token));

        // Observers are registered before this snapshot, so a transition
        // posted after registration reaches its block and one that fired
        // before registration is captured here. This closes the cold-launch
        // race where didBecomeActive ran while this main-queue install block
        // was still pending, leaving the shell's authoritative state stale
        // for `app_state_get` replay.
        let active = UIApplication::sharedApplication(_mtm).applicationState()
            == UIApplicationState::Active;
        if let Some(state) = app.try_state::<CoreState>() {
            state.handle_native_active_snapshot(active);
            // Emit the current authoritative state too: if the delayed install
            // block runs after the WebView attached its listeners, its snapshot
            // must still reach them; if it runs before, `app_state_get` replay
            // covers the listeners. Payload remains null and only the two
            // AppState events are used.
            state.replay_current_app_state_to(&app);
        }
    }

    fn on_will_resign_active(app: tauri::AppHandle) {
        // No background audio mode: a running recording ends with the
        // background, and a partial draft must not survive. Voice playback
        // releases its session and proximity sensing before anything else
        // (preserved from the old Tauri suspend path, now single-sourced).
        crate::voice_route::suspend_for_background();
        let _ = crate::media::record_cancel();
        let Some(state) = app.try_state::<CoreState>() else {
            return;
        };
        state.handle_native_will_resign_active(app.clone());
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub fn install(_app: tauri::AppHandle) {}
}
