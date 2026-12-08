//! iOS screen privacy guard: an opaque cover over the whole window while the
//! app is resigning active (app switcher snapshots) or while the screen is
//! being captured during mnemonic preview.
//!
//! Requirements: background/app-switcher snapshots must never show a frame of
//! content, and a captured screen must not show the recovery phrase. Hardware
//! screenshots cannot be intercepted on iOS, so no post-hoc detection is
//! offered.
//!
//! The guard is app-wide (onboarding, locked and unlocked) and fails closed:
//! when the cover cannot be built, the snapshot still happens without it only
//! if UIKit itself is unusable, which is logged.

use std::sync::{Arc, OnceLock};

/// Returns whether the vault is currently showing a mnemonic preview.
pub type PreviewProbe = Arc<dyn Fn() -> bool + Send + Sync>;

static PREVIEW_PROBE: OnceLock<PreviewProbe> = OnceLock::new();

/// Installs the observers once, after the Tauri app is set up. Must be called
/// on the main thread; the work is scheduled onto the main queue regardless.
pub fn install(probe: PreviewProbe) {
    let _ = PREVIEW_PROBE.set(probe);
    imp::install();
}

/// Re-evaluates cover visibility after the preview state changed. Safe to call
/// from any thread: the UIKit work is dispatched to the main queue.
pub fn refresh() {
    imp::refresh();
}

/// Only the iOS implementation reads the probe; the host build keeps the
/// function so the module shape stays identical.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn previewing() -> bool {
    PREVIEW_PROBE.get().map(|probe| probe()).unwrap_or(false)
}

/// The cover policy, kept pure so it is testable off-device.
///
/// `shielded` is set from will-resign-active to did-become-active, so the app
/// switcher snapshot is always taken over the cover. `captured` refuses to show
/// the recovery phrase while the screen is being recorded or mirrored.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn cover_visible(shielded: bool, captured: bool, previewing: bool) -> bool {
    shielded || (captured && previewing)
}

#[cfg(target_os = "ios")]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::MainThreadMarker;
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSNotificationName, NSObjectProtocol,
        NSOperationQueue,
    };
    use objc2_ui_kit::{
        UIApplication, UIApplicationDidBecomeActiveNotification,
        UIApplicationWillResignActiveNotification, UIColor, UIScreen,
        UIScreenCapturedDidChangeNotification, UIView, UIViewAutoresizing, UIWindow,
    };

    use super::{cover_visible, previewing};

    unsafe extern "C" {
        /// Foundation's variadic log helper; the shell's messages never contain
        /// format specifiers, so each string is safe to pass as the format.
        fn NSLog(format: *const std::ffi::c_void, ...);
    }

    fn log_line(message: &str) {
        use objc2_foundation::NSString;
        let text = NSString::from_str(message);
        // SAFETY: `NSLog` takes an NSString format followed by variadic
        // arguments; the message has no specifiers and none are passed.
        unsafe { NSLog(&*text as *const NSString as *const std::ffi::c_void) };
    }

    thread_local! {
        /// Tokens returned by `addObserverForName:...`; retaining them keeps the
        /// observers alive for the process lifetime.
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(Vec::new()) };
        /// The cover currently attached to the window, if any.
        static COVER: RefCell<Option<Retained<UIView>>> = const { RefCell::new(None) };
        /// Set between will-resign-active and did-become-active.
        static SHIELDED: Cell<bool> = const { Cell::new(false) };
        /// Last evaluated cover visibility, so only transitions are logged.
        static VISIBLE: Cell<bool> = const { Cell::new(false) };
        /// Last evaluated screen-capture state, logged on change.
        static CAPTURED: Cell<bool> = const { Cell::new(false) };
    }

    #[derive(Clone, Copy)]
    enum Handler {
        ResignActive,
        BecomeActive,
        CapturedChanged,
    }

    impl Handler {
        fn label(self) -> &'static str {
            match self {
                Handler::ResignActive => "UIApplicationWillResignActiveNotification",
                Handler::BecomeActive => "UIApplicationDidBecomeActiveNotification",
                Handler::CapturedChanged => "UIScreenCapturedDidChangeNotification",
            }
        }
    }

    pub fn install() {
        let block = RcBlock::new(install_on_main);
        // SAFETY: `mainQueue` is process-wide; the block only runs on the main
        // thread, which is where UIKit state is touched.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    pub fn refresh() {
        let block = RcBlock::new(evaluate);
        // SAFETY: same as `install`; `evaluate` asserts the main thread.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    fn install_on_main() {
        let Some(_mtm) = MainThreadMarker::new() else {
            eprintln!("keel: screen guard skipped outside the main thread");
            return;
        };
        let center = NSNotificationCenter::defaultCenter();
        // SAFETY: the notification name constants are immutable framework
        // statics; reading them copies the reference.
        let resign = unsafe { UIApplicationWillResignActiveNotification };
        let active = unsafe { UIApplicationDidBecomeActiveNotification };
        let captured = unsafe { UIScreenCapturedDidChangeNotification };
        observe(&center, resign, Handler::ResignActive);
        observe(&center, active, Handler::BecomeActive);
        observe(&center, captured, Handler::CapturedChanged);
        // The app may already be backgrounded or captured when setup runs.
        evaluate();
    }

    fn observe(center: &NSNotificationCenter, name: &NSNotificationName, handler: Handler) {
        let block = RcBlock::new(move |_notification: NonNull<NSNotification>| handle(handler));
        // SAFETY: `queue` is nil, so the block runs synchronously on the thread
        // that posts the notification. UIKit posts all three notifications on
        // the main thread, and the snapshot is taken only after
        // willResignActive's observers return, so the cover is attached before
        // the snapshot. `handle` re-checks the main thread and drops the event
        // instead of touching UIKit if it ever arrives elsewhere.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
        };
        OBSERVERS.with(|observers| observers.borrow_mut().push(token));
    }

    fn handle(handler: Handler) {
        let Some(_mtm) = MainThreadMarker::new() else {
            log_line(&format!(
                "keel: screen guard dropped {} outside the main thread",
                handler.label()
            ));
            return;
        };
        // Logged first so the evidence shows the notification and the cover
        // transition inside the same synchronous callback.
        log_line(&format!("keel: screen guard enter {}", handler.label()));
        match handler {
            Handler::ResignActive => SHIELDED.with(|shielded| shielded.set(true)),
            Handler::BecomeActive => SHIELDED.with(|shielded| shielded.set(false)),
            Handler::CapturedChanged => {}
        }
        evaluate();
    }

    /// Single place that decides whether the cover is visible. Fails closed in
    /// the sense that any uncertainty keeps the already-attached cover: the
    /// only way it is removed is a definite "not shielded and not blocked".
    // `UIScreen.isCaptured` is deprecated in favour of the scene trait
    // collection, but the shell is single-scene and this is the API the
    // requirement names; revisit when the shell adopts scenes.
    #[allow(deprecated)]
    fn evaluate() {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let shielded = SHIELDED.with(|shielded| shielded.get());
        let captured = UIScreen::mainScreen(mtm).isCaptured();
        if CAPTURED.replace(captured) != captured {
            log_line(&format!("keel: screen capture state changed to {captured}"));
        }
        let visible = cover_visible(shielded, captured, previewing());
        // Transition-only log; carries no content and is the evidence used by
        // simulator acceptance when the app switcher cannot be captured.
        if VISIBLE.replace(visible) != visible {
            log_line(&format!(
                "keel: screen cover {} (shielded={shielded}, captured={captured})",
                if visible { "shown" } else { "removed" }
            ));
        }
        if visible {
            show(mtm);
        } else {
            hide();
        }
    }

    // `UIApplication.windows` is deprecated in favour of UIWindowScene, but the
    // shell never adopts scenes and the deprecated call still returns the app
    // window; switching would require carrying a UIWindowSceneRef through setup.
    #[allow(deprecated)]
    fn show(mtm: MainThreadMarker) {
        COVER.with(|cover| {
            if cover.borrow().is_some() {
                return;
            }
            let app = UIApplication::sharedApplication(mtm);
            let windows = app.windows();
            // The key window holds the webview; `UIApplication.windows` has no
            // documented order, so fall back to the largest window when no
            // window reports itself as key.
            let mut chosen: Option<Retained<UIWindow>> =
                windows.iter().find(|window| window.isKeyWindow());
            if chosen.is_none() {
                let mut largest: Option<Retained<UIWindow>> = None;
                let mut largest_area = 0.0;
                for window in windows.iter() {
                    let size = window.bounds().size;
                    let area = size.width * size.height;
                    if largest.is_none() || area > largest_area {
                        largest = Some(window);
                        largest_area = area;
                    }
                }
                chosen = largest;
            }
            let Some(window) = chosen else {
                eprintln!("keel: screen guard found no window; snapshot is uncovered");
                return;
            };
            let view = UIView::new(mtm);
            view.setBackgroundColor(Some(&UIColor::blackColor()));
            view.setOpaque(true);
            // Swallow touches while the cover is up: a blind tap must not reach
            // the preview page underneath.
            view.setUserInteractionEnabled(true);
            view.setFrame(window.bounds());
            view.setAutoresizingMask(
                UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight,
            );
            window.addSubview(&view);
            *cover.borrow_mut() = Some(view);
        });
    }

    fn hide() {
        COVER.with(|cover| {
            if let Some(view) = cover.borrow_mut().take() {
                view.removeFromSuperview();
            }
        });
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub fn install() {}

    pub fn refresh() {}
}

#[cfg(test)]
mod tests {
    use super::cover_visible;

    #[test]
    fn the_cover_follows_the_shield_and_capture_rules() {
        assert!(!cover_visible(false, false, false));
        assert!(
            cover_visible(true, false, false),
            "resign-active must always cover, even before the snapshot"
        );
        assert!(cover_visible(true, false, true));
        assert!(
            !cover_visible(false, true, false),
            "capture alone must not cover an ordinary page"
        );
        assert!(
            cover_visible(false, true, true),
            "a captured recovery phrase must be blocked"
        );
    }
}
