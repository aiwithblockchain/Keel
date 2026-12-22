//! D36: switch for the iOS left-edge back gesture.
//!
//! The shared UI — which owns the history guard entry and knows when a back
//! entry exists and when a horizontal-gesture surface (the media viewer, etc.)
//! is on screen — asks the shell to turn the gesture on or off. The shell
//! installs its own `UIPanGestureRecognizer` on the live web view's window
//! rather than relying on `allowsBackForwardNavigationGestures` or UIKit's
//! `UIScreenEdgePanGestureRecognizer`: the built-in WKWebView gesture did not
//! fire reliably (synthetic simulator edge swipes never triggered it, and the
//! first swipe after arming could be ignored), and the edge recognizer never
//! began under synthetic touches even though a plain pan did. The pan's
//! delegate gates touches to single-finger rightward drags that start within
//! the left edge.
//!
//! The shell keeps no navigation policy of its own: the recognizer mirrors the
//! requested boolean, starts disabled, and stays disabled on every new document
//! so a reload can never resurrect the gesture before the page re-syncs its
//! history. On a completed swipe it only pokes the page's guarded trigger,
//! which consumes the history guard and dispatches the existing back router.
//! Every call is best-effort and idempotent.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, State};

use crate::core::CoreState;

/// Whether the shared UI last asked for the gesture. Starts disabled.
static ENABLED: AtomicBool = AtomicBool::new(false);

/// `UIGestureRecognizerStateEnded` (UIKit).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const GESTURE_STATE_ENDED: isize = 3;

/// Maximum starting x (points) for a touch to count as a left-edge swipe.
const EDGE_START_MAX_X: f64 = 20.0;
/// Minimum rightward travel (points) for a slow edge swipe to count.
const EDGE_SWIPE_MIN_TRANSLATION: f64 = 24.0;
/// Minimum rightward velocity (points/second) for a quick flick.
const EDGE_SWIPE_MIN_VELOCITY: f64 = 500.0;
/// A quick flick needs less travel than a slow drag.
const EDGE_SWIPE_FLICK_MIN_TRANSLATION: f64 = 8.0;

/// Stores the requested state and mirrors it onto the live web view.
///
/// Idempotent and best-effort: a missing window or a failed main-thread hop
/// leaves the stored state in place and is only logged, never surfaced as an
/// error to the page.
pub fn set_enabled(app: &AppHandle, enabled: bool) {
    record_request(enabled);
    #[cfg(target_os = "ios")]
    if !enabled {
        ios::clear_candidate();
    }
    apply(app, enabled);
}

/// New document (reload or navigation): the SPA history is gone, so the
/// gesture is forced off until the page asks for it again.
pub fn reset_for_new_document(app: &AppHandle) {
    desired_after_new_document();
    #[cfg(target_os = "ios")]
    ios::clear_candidate();
    apply(app, false);
}

/// Tauri command behind `PlatformAdapter.setEdgeSwipeBackEnabled`.
#[tauri::command]
pub fn edge_swipe_back_set(app: AppHandle, enabled: bool, state: State<'_, CoreState>) {
    if state.command_blocked("edge_swipe_back_set") {
        return;
    }
    set_enabled(&app, enabled);
}

/// Records the requested state and returns the previous one.
fn record_request(enabled: bool) -> bool {
    ENABLED.swap(enabled, Ordering::SeqCst)
}

/// New-document transition over the stored state; returns the previous one.
fn desired_after_new_document() -> bool {
    record_request(false)
}

/// Current requested state; exposed for tests and diagnostics.
#[cfg_attr(not(test), allow(dead_code))]
fn is_enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// Whether a touch starting at `start_x` lies within the left-edge band.
#[cfg_attr(all(not(target_os = "ios"), not(test)), allow(dead_code))]
fn is_valid_edge_start(start_x: f64) -> bool {
    start_x.is_finite() && start_x >= 0.0 && start_x <= EDGE_START_MAX_X
}

/// Whether an edge pan should begin: one finger started at the left edge and
/// the current offset is rightward and horizontal-dominant.
#[cfg_attr(all(not(target_os = "ios"), not(test)), allow(dead_code))]
fn should_begin_edge_pan(
    start_x: f64,
    touch_count: usize,
    delta_x: f64,
    delta_y: f64,
) -> bool {
    is_valid_edge_start(start_x)
        && touch_count == 1
        && delta_x.is_finite()
        && delta_y.is_finite()
        && delta_x > 0.0
        && delta_x > delta_y.abs()
}

/// Whether an ended edge-pan gesture should navigate back: rightward and
/// horizontal-dominant, either dragged far enough or flicked fast enough.
#[cfg_attr(all(not(target_os = "ios"), not(test)), allow(dead_code))]
fn should_trigger_edge_swipe(translation_x: f64, translation_y: f64, velocity_x: f64) -> bool {
    if !(translation_x.is_finite() && translation_y.is_finite() && velocity_x.is_finite()) {
        return false;
    }
    if translation_x <= 0.0 || translation_x <= translation_y.abs() {
        return false;
    }
    translation_x >= EDGE_SWIPE_MIN_TRANSLATION
        || (velocity_x >= EDGE_SWIPE_MIN_VELOCITY
            && translation_x >= EDGE_SWIPE_FLICK_MIN_TRANSLATION)
}

/// Touch-tracking state for one edge-pan candidate: the accepted touch start
/// and whether a multi-touch attempt invalidated it.
#[derive(Default)]
struct EdgeTouchState {
    candidate: Option<(f64, f64)>,
    multi_touch: bool,
}

impl EdgeTouchState {
    /// A Began touch inside the web view. A second finger while the first is
    /// still active fails closed and clears the candidate; `active_touches ==
    /// 0` starts a fresh candidate (clearing any stale tap candidate).
    fn receive_touch(
        &mut self,
        start_x: f64,
        start_y: f64,
        active_touches: usize,
        inside_webview: bool,
    ) -> bool {
        if active_touches > 0 {
            self.candidate = None;
            self.multi_touch = true;
            return false;
        }
        if !inside_webview || !is_valid_edge_start(start_x) || !start_y.is_finite() {
            return false;
        }
        self.multi_touch = false;
        self.candidate = Some((start_x, start_y));
        true
    }

    /// Should the pan begin? Consumes the candidate; any rejection clears it.
    fn should_begin(&mut self, touch_count: usize, current: Option<(f64, f64)>) -> bool {
        let Some((start_x, start_y)) = self.candidate.take() else {
            self.clear();
            return false;
        };
        let allowed = !self.multi_touch
            && touch_count == 1
            && match current {
                Some((x, y)) => {
                    should_begin_edge_pan(start_x, touch_count, x - start_x, y - start_y)
                }
                None => false,
            };
        if !allowed {
            self.clear();
        }
        allowed
    }

    /// Ended: returns whether the gesture may trigger, then clears state.
    /// A multi-touch attempt never triggers even if thresholds were met.
    fn finish(&mut self) -> bool {
        let allowed = !self.multi_touch;
        self.clear();
        allowed
    }

    fn cancel(&mut self) {
        self.clear();
    }

    fn clear(&mut self) {
        self.candidate = None;
        self.multi_touch = false;
    }
}

fn apply(app: &AppHandle, enabled: bool) {
    let Some(window) = app.get_webview_window("main") else {
        crate::log::log_line(
            "keel-ios: warning edge-swipe-back webview window missing",
        );
        return;
    };
    let result = window.with_webview(move |platform| {
        #[cfg(target_os = "ios")]
        {
            let view = platform.inner().cast::<objc2::runtime::AnyObject>();
            // SAFETY: `with_webview` runs this closure on the main thread, where
            // the platform handle is the window's live WKWebView.
            unsafe { ios::apply_to_webview(view, enabled) };
        }
        #[cfg(not(target_os = "ios"))]
        let _ = (platform, enabled);
    });
    if result.is_err() {
        crate::log::log_line(
            "keel-ios: warning edge-swipe-back webview hop failed",
        );
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use std::ptr;
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::sync::Mutex;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_core_foundation::CGPoint;
    use objc2_foundation::NSString;

    use super::{should_trigger_edge_swipe, EdgeTouchState, GESTURE_STATE_ENDED};

    const GESTURE_STATE_CANCELLED: isize = 4;
    const GESTURE_STATE_FAILED: isize = 5;

    static TARGET: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static WEBVIEW: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static RECOGNIZER: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static ATTACHED_VIEW: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());

    /// Starting point (window coordinates) of the touch accepted for the
    /// current edge-pan candidate and whether multi-touch invalidated it.
    static TOUCH_STATE: Mutex<EdgeTouchState> = Mutex::new(EdgeTouchState {
        candidate: None,
        multi_touch: false,
    });

    fn lock_touch_state() -> std::sync::MutexGuard<'static, EdgeTouchState> {
        TOUCH_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn clear_candidate() {
        lock_touch_state().clear();
    }

    /// SAFETY: `recognizer` and `touch` must be the live UIKit objects passed
    /// to `gestureRecognizer:shouldReceiveTouch:` on the main thread.
    unsafe fn evaluate_should_receive_touch(
        recognizer: &AnyObject,
        touch: &AnyObject,
    ) -> bool {
        let phase: isize = msg_send![touch, phase];
        if phase != 0 {
            return false;
        }
        let active_touches: usize = msg_send![recognizer, numberOfTouches];
        let webview = WEBVIEW.load(Ordering::Acquire);
        let inside_webview = if webview.is_null() {
            false
        } else {
            let touch_view: *mut AnyObject = msg_send![touch, view];
            if touch_view.is_null() {
                false
            } else {
                let is_descendant: bool =
                    msg_send![touch_view, isDescendantOfView: webview];
                is_descendant
            }
        };
        let nil: *mut AnyObject = ptr::null_mut();
        let location: CGPoint = msg_send![touch, locationInView: nil];
        lock_touch_state().receive_touch(
            location.x,
            location.y,
            active_touches,
            inside_webview,
        )
    }

    struct EdgeSwipeTargetIvars;

    define_class!(
        // SAFETY: NSObject subclass; UIKit sends the action on the main thread
        // and the object holds no state of its own.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "KeelEdgeSwipeTarget"]
        #[ivars = EdgeSwipeTargetIvars]
        struct EdgeSwipeTarget;

        unsafe impl NSObjectProtocol for EdgeSwipeTarget {}

        impl EdgeSwipeTarget {
            #[unsafe(method(handleEdgePan:))]
            fn handle_edge_pan(&self, sender: &AnyObject) {
                // SAFETY: UIKit invokes this action on the main thread with the
                // live recognizer as the sender.
                unsafe {
                    let state: isize = msg_send![sender, state];
                    if state != GESTURE_STATE_ENDED {
                        if state == GESTURE_STATE_CANCELLED
                            || state == GESTURE_STATE_FAILED
                        {
                            lock_touch_state().cancel();
                        }
                        return;
                    }
                    if !lock_touch_state().finish() {
                        return;
                    }
                    let nil: *mut AnyObject = ptr::null_mut();
                    let translation: CGPoint = msg_send![sender, translationInView: nil];
                    let velocity: CGPoint = msg_send![sender, velocityInView: nil];
                    if !should_trigger_edge_swipe(
                        translation.x,
                        translation.y,
                        velocity.x,
                    ) {
                        return;
                    }
                    // The recognizer sits on the window while the page lives
                    // in the WKWebView; evaluate against the live web view.
                    let view = WEBVIEW.load(Ordering::Acquire);
                    if view.is_null() {
                        return;
                    }
                    let script = NSString::from_str(
                        "window.__keelEdgeSwipeBack ? window.__keelEdgeSwipeBack() : false",
                    );
                    let completion: *mut AnyObject = ptr::null_mut();
                    // Fire-and-forget: the page callback checks the guard state
                    // and is a no-op when the UI is not armed.
                    let _: () = msg_send![
                        view,
                        evaluateJavaScript: &*script,
                        completionHandler: completion
                    ];
                }
            }

            // Only accept a single finger that starts within the left-edge
            // band of the web view. Anything else is left to WKScrollView and
            // the system gestures untouched.
            #[unsafe(method(gestureRecognizer:shouldReceiveTouch:))]
            fn should_receive_touch(
                &self,
                recognizer: &AnyObject,
                touch: &AnyObject,
            ) -> bool {
                // SAFETY: UIKit passes a live UITouch on the main thread.
                unsafe { evaluate_should_receive_touch(recognizer, touch) }
            }

            // Begin only for the accepted edge candidate when it stays a
            // single-finger, rightward, horizontal-dominant drag.
            #[unsafe(method(gestureRecognizerShouldBegin:))]
            fn should_begin(&self, recognizer: &AnyObject) -> bool {
                // SAFETY: UIKit calls this delegate on the main thread with the
                // live recognizer.
                unsafe {
                    let touch_count: usize = msg_send![recognizer, numberOfTouches];
                    let nil: *mut AnyObject = ptr::null_mut();
                    let current: CGPoint = msg_send![recognizer, locationInView: nil];
                    lock_touch_state().should_begin(
                        touch_count,
                        Some((current.x, current.y)),
                    )
                }
            }

            // Let the WKWebView's scroll pan and content recognizers run
            // together with ours so they cannot prevent the edge swipe.
            #[unsafe(method(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:))]
            fn should_recognize_simultaneously(
                &self,
                _recognizer: &AnyObject,
                _other: &AnyObject,
            ) -> bool {
                true
            }
        }
    );

    impl EdgeSwipeTarget {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = mtm.alloc::<Self>().set_ivars(EdgeSwipeTargetIvars);
            // SAFETY: NSObject's init on a fully initialized allocation.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// Installs (once) or toggles the shell-side edge recognizer on the live
    /// web view's window. Must run on the main thread.
    pub(super) unsafe fn apply_to_webview(view: *mut AnyObject, enabled: bool) {
        if view.is_null() {
            return;
        }
        // The built-in WKWebView gesture stays off: one swipe must only ever
        // reach the page through this recognizer (never pop twice).
        let _: () = msg_send![view, setAllowsBackForwardNavigationGestures: false];
        WEBVIEW.store(view, Ordering::Release);
        if !enabled {
            clear_candidate();
        }
        // The window sits above the web view and its scroll view, so the pan
        // recognizer is not starved by WKWebView's own touch recognizers. No
        // fallback host: when the window is not attached yet we stay fail-closed
        // and let a later setEnabled call install once it exists.
        let window: *mut AnyObject = msg_send![view, window];
        if window.is_null() {
            return;
        }
        let host = window;

        let existing = RECOGNIZER.load(Ordering::Acquire);
        if existing.is_null() {
            let Some(mtm) = MainThreadMarker::new() else {
                crate::log::log_line(
                    "keel-ios: warning edge-swipe-back not on main thread",
                );
                return;
            };
            let target = EdgeSwipeTarget::new(mtm);
            // SAFETY: UIKit's gesture recognizer does not retain its target or
            // delegate; this single object lives for the process lifetime so
            // both pointers can never dangle.
            let target_ptr = Retained::as_ptr(&target).cast_mut().cast::<AnyObject>();
            std::mem::forget(target);

            let recognizer_class = objc2::class!(UIPanGestureRecognizer);
            let allocated: *mut AnyObject = msg_send![recognizer_class, alloc];
            if allocated.is_null() {
                crate::log::log_line(
                    "keel-ios: warning edge-swipe-back recognizer alloc failed",
                );
                return;
            }
            let recognizer: *mut AnyObject = msg_send![
                allocated,
                initWithTarget: target_ptr,
                action: objc2::sel!(handleEdgePan:)
            ];
            if recognizer.is_null() {
                return;
            }
            // One finger only; delegate gates the left-edge start and
            // direction. Page touches keep flowing (no cancels, no delay).
            let _: () = msg_send![recognizer, setMinimumNumberOfTouches: 1usize];
            let _: () = msg_send![recognizer, setMaximumNumberOfTouches: 1usize];
            let _: () = msg_send![recognizer, setCancelsTouchesInView: false];
            let _: () = msg_send![recognizer, setDelaysTouchesBegan: false];
            let _: () = msg_send![recognizer, setDelegate: target_ptr];
            let _: () = msg_send![recognizer, setEnabled: enabled];
            let _: () = msg_send![host, addGestureRecognizer: recognizer];
            // The alloc/init retain is intentionally kept for the process
            // lifetime so the stored pointer stays valid for later apply()
            // calls even if the view is ever rebuilt.
            TARGET.store(target_ptr, Ordering::Release);
            RECOGNIZER.store(recognizer, Ordering::Release);
            ATTACHED_VIEW.store(host, Ordering::Release);
            return;
        }

        let _: () = msg_send![existing, setEnabled: enabled];
        let old_host = ATTACHED_VIEW.load(Ordering::Acquire);
        if old_host != host {
            if !old_host.is_null() {
                let _: () = msg_send![old_host, removeGestureRecognizer: existing];
            }
            let list: *mut AnyObject = msg_send![host, gestureRecognizers];
            let already_attached: bool = if list.is_null() {
                false
            } else {
                msg_send![list, containsObject: existing]
            };
            if !already_attached {
                let _: () = msg_send![host, addGestureRecognizer: existing];
            }
            ATTACHED_VIEW.store(host, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desired_state_starts_disabled_and_clears_on_new_document() {
        // Single test owns the process-wide flag so parallel tests cannot
        // interleave their transitions.
        assert!(!is_enabled());
        assert!(!record_request(true));
        assert!(is_enabled());
        // A new document always clears an enabled request.
        assert!(desired_after_new_document());
        assert!(!is_enabled());
        assert!(!desired_after_new_document());
        assert!(!record_request(true));
        assert!(record_request(false));
        assert!(!is_enabled());
        // Repeated requests are idempotent.
        assert!(!record_request(false));
        assert!(!is_enabled());
    }

    #[test]
    fn edge_start_accepts_only_left_edge_finite_points() {
        assert!(is_valid_edge_start(0.0));
        assert!(is_valid_edge_start(12.5));
        assert!(is_valid_edge_start(20.0));
        assert!(!is_valid_edge_start(20.0001));
        assert!(!is_valid_edge_start(21.0));
        assert!(!is_valid_edge_start(-0.1));
        assert!(!is_valid_edge_start(f64::NAN));
        assert!(!is_valid_edge_start(f64::INFINITY));
        assert!(!is_valid_edge_start(f64::NEG_INFINITY));
    }

    #[test]
    fn edge_pan_begin_requires_single_finger_rightward_horizontal_from_edge() {
        // Left-edge start with a rightward horizontal-dominant offset.
        assert!(should_begin_edge_pan(12.0, 1, 30.0, 5.0));
        assert!(should_begin_edge_pan(20.0, 1, 1.0, 0.0));
        assert!(should_begin_edge_pan(0.0, 1, 0.5, -0.2));
        // Start outside the edge band.
        assert!(!should_begin_edge_pan(20.0001, 1, 30.0, 0.0));
        assert!(!should_begin_edge_pan(21.0, 1, 30.0, 0.0));
        assert!(!should_begin_edge_pan(-1.0, 1, 30.0, 0.0));
        assert!(!should_begin_edge_pan(f64::NAN, 1, 30.0, 0.0));
        // Multi-touch or missing touches fail closed.
        assert!(!should_begin_edge_pan(10.0, 0, 30.0, 0.0));
        assert!(!should_begin_edge_pan(10.0, 2, 30.0, 0.0));
        // Zero/leftward motion and vertical dominance are rejected.
        assert!(!should_begin_edge_pan(10.0, 1, 0.0, 0.0));
        assert!(!should_begin_edge_pan(10.0, 1, -5.0, 0.0));
        assert!(!should_begin_edge_pan(10.0, 1, 10.0, 10.0));
        assert!(!should_begin_edge_pan(10.0, 1, 5.0, 10.0));
        assert!(!should_begin_edge_pan(10.0, 1, 10.0, -10.0));
        // Non-finite deltas fail closed.
        assert!(!should_begin_edge_pan(10.0, 1, 10.0, f64::NAN));
        assert!(!should_begin_edge_pan(10.0, 1, f64::INFINITY, 0.0));
        assert!(!should_begin_edge_pan(10.0, 1, 10.0, f64::NEG_INFINITY));
    }

    #[test]
    fn edge_touch_state_handles_multi_touch_cancel_and_tap_reset() {
        let mut state = EdgeTouchState::default();

        // First finger at the left edge is accepted and begins with a rightward
        // horizontal drag.
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(state.should_begin(1, Some((40.0, 302.0))));
        assert!(state.finish());

        // A second finger while the first is active fails closed and clears the
        // candidate; Ended must not trigger even if thresholds were met.
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(!state.receive_touch(10.0, 300.0, 1, true));
        assert!(!state.should_begin(1, Some((40.0, 300.0))));
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(!state.receive_touch(10.0, 300.0, 1, true));
        assert!(!state.finish());

        // Cancel clears candidate and multi-touch state.
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(!state.receive_touch(10.0, 300.0, 1, true));
        state.cancel();
        assert!(!state.should_begin(1, Some((40.0, 300.0))));
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(state.should_begin(1, Some((40.0, 300.0))));
        assert!(state.finish());

        // A fresh first finger (numberOfTouches == 0) resets a stale tap
        // candidate and the multi-touch flag.
        assert!(state.receive_touch(5.0, 300.0, 0, true)); // tap never begins
        assert!(state.receive_touch(2.0, 300.0, 0, true));
        assert!(state.should_begin(1, Some((30.0, 300.0))));
        assert!(state.finish());

        // Out-of-edge / non-finite / non-webview starts are rejected.
        assert!(!state.receive_touch(20.0001, 300.0, 0, true));
        assert!(!state.receive_touch(21.0, 300.0, 0, true));
        assert!(!state.receive_touch(-1.0, 300.0, 0, true));
        assert!(!state.receive_touch(f64::NAN, 300.0, 0, true));
        assert!(!state.receive_touch(10.0, f64::NAN, 0, true));
        assert!(!state.receive_touch(10.0, 300.0, 0, false));
        // Boundary x == 20 is accepted.
        assert!(state.receive_touch(20.0, 300.0, 0, true));
        assert!(state.should_begin(1, Some((20.5, 300.0))));
        assert!(state.finish());
    }

    #[test]
    fn edge_swipe_trigger_requires_rightward_horizontal_motion() {
        // Slow but long enough drag.
        assert!(should_trigger_edge_swipe(60.0, 12.0, 100.0));
        // Short quick flick.
        assert!(should_trigger_edge_swipe(10.0, 2.0, 800.0));
        // Exactly at the slow threshold.
        assert!(should_trigger_edge_swipe(24.0, 0.0, 0.0));
        // Just below the flick travel threshold even with high velocity.
        assert!(!should_trigger_edge_swipe(7.9, 0.0, 800.0));
        // Too short and too slow.
        assert!(!should_trigger_edge_swipe(20.0, 0.0, 100.0));
        // Short travel with a slow velocity stays below the flick bar.
        assert!(!should_trigger_edge_swipe(12.0, 0.0, 450.0));
        // Vertical-dominant drag.
        assert!(!should_trigger_edge_swipe(30.0, 80.0, 200.0));
        // Diagonal tie is not horizontal-dominant.
        assert!(!should_trigger_edge_swipe(30.0, 30.0, 800.0));
        // Leftward swipe and leftward-only velocity.
        assert!(!should_trigger_edge_swipe(-40.0, 0.0, -600.0));
        assert!(!should_trigger_edge_swipe(10.0, 0.0, -800.0));
        // Degenerate inputs fail closed.
        assert!(!should_trigger_edge_swipe(f64::NAN, 0.0, 800.0));
        assert!(!should_trigger_edge_swipe(f64::INFINITY, 0.0, 800.0));
        assert!(!should_trigger_edge_swipe(30.0, f64::INFINITY, 800.0));
        assert!(!should_trigger_edge_swipe(30.0, 0.0, f64::NAN));
        assert!(!should_trigger_edge_swipe(30.0, 0.0, f64::INFINITY));
    }
}
