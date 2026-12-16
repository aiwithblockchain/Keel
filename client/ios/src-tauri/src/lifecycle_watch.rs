//! iOS foreground watch: dispatches `Foregrounded` on `didBecomeActive`.
//!
//! Tauri maps `Suspended` to `applicationWillResignActive` but `Resumed` only
//! to `applicationWillEnterForeground`. A return from an inactive cover
//! (Control Center, notification shade, app switcher) therefore produced no
//! foreground event at all, and the messaging supervisor stayed stopped until
//! an unrelated trigger (network enable, login, unlock) restarted it.
//!
//! `UIApplicationDidBecomeActiveNotification` fires on every such return, so
//! it is dispatched as `Foregrounded` too. The bridge dedupes: a real
//! background round-trip consumes the background timestamp through
//! `willEnterForeground`, and the extra event then only re-asserts "make sure
//! messaging is running", which is a no-op while the supervisor lives.

/// Installs the observer once, on the main queue. Call after [`crate::core`]'s
/// state is managed so the notification block can look it up.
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
    use objc2_ui_kit::UIApplicationDidBecomeActiveNotification;
    use tauri::{Emitter, Manager};

    use crate::core::CoreState;

    thread_local! {
        /// Tokens returned by `addObserverForName:...`; retaining them keeps the
        /// observer alive for the process lifetime.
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
            crate::log::log_line("keel-ios: foreground watch skipped outside the main thread");
            return;
        };
        let center = NSNotificationCenter::defaultCenter();
        // SAFETY: the notification name constant is an immutable framework
        // static; reading it copies the reference.
        let active = unsafe { UIApplicationDidBecomeActiveNotification };
        let block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            let Some(_mtm) = MainThreadMarker::new() else {
                return;
            };
            // Tell the webview the app is active again. On an inactive-cover
            // return (Control Center, notification shade) `visibilityState`
            // never changes, so this is the UI's only foreground signal there;
            // it is independent of the `LifecycleEvent` dispatch below.
            let _ = app.emit("keel:app-active", ());
            // `try_state` is structurally panic-free: it yields `None` when the
            // state is not managed (teardown, or a callback before `manage()`
            // ran) and the block just returns. No unit test injects that case:
            // this module compiles only for the iOS target, and building a
            // Tauri `AppHandle` with no managed state needs tauri's `test`
            // feature, which this manifest does not enable (out of this batch's
            // scope); the guarantee is verified by inspection in review.
            let Some(state) = app.try_state::<CoreState>() else {
                return;
            };
            // Source marker: the Tauri path logs `willEnterForeground`.
            crate::log::log_line("app.lifecycle state=foreground source=didBecomeActive");
            // Without the sleep-aware clock the event is dropped rather than
            // failed closed: a cover flap must not hard-lock the vault.
            //
            // The pending background timestamp is deliberately kept: keeping
            // it makes the next real foreground measure `elapsed` and possibly
            // lock once more (fail closed), while clearing it here would be
            // fail open (a missed lock), which the project's hard rule does
            // not accept. In practice `sample_clock` is always `Some`.
            if let Some(clock) = state.sample_clock() {
                state.lifecycle_bridge().on_lifecycle_event(
                    keel_platform::LifecycleEvent::Foregrounded {
                        monotonic_ms: clock,
                    },
                );
            }
        });
        // SAFETY: `queue` is nil, so the block runs synchronously on the
        // posting thread; UIKit posts this notification on the main thread.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(active), None, None, &block)
        };
        OBSERVERS.with(|observers| observers.borrow_mut().push(token));
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub fn install(_app: tauri::AppHandle) {}
}
