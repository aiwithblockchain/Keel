//! D36: switch for the iOS left-edge back gesture.
//!
//! The shared UI — which owns the history guard entry and knows when a back
//! entry exists and when a horizontal-gesture surface (the media viewer, etc.)
//! is on screen — asks the shell to turn the gesture on or off. The shell
//! installs its own `UIScreenEdgePanGestureRecognizer` on the live web view's
//! window rather than relying on `allowsBackForwardNavigationGestures`: the
//! built-in
//! WKWebView gesture did not fire reliably (synthetic simulator edge swipes
//! never triggered it, and the first swipe after arming could be ignored).
//!
//! The shell keeps no navigation policy of its own: the recognizer mirrors the
//! requested boolean, starts disabled, and stays disabled on every new document
//! so a reload can never resurrect the gesture before the page re-syncs its
//! history. On a completed swipe it only pokes the page's guarded trigger,
//! which consumes the history guard and dispatches the existing back router.
//! Every call is best-effort and idempotent.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

/// Whether the shared UI last asked for the gesture. Starts disabled.
static ENABLED: AtomicBool = AtomicBool::new(false);

/// Temporary diagnostic: one DOM touch probe injection per document.
static DOM_TOUCH_PROBE_CLAIMED: AtomicBool = AtomicBool::new(false);

/// Read-only DOM touch probe for the next D36 diagnostic runs. Listeners are
/// passive and captured at the window, never cancel or alter page behavior,
/// and report only phase/coordinates/counts through the existing
/// `[keel]` console → `shell_log` → `log_line` device-log channel.
#[cfg(target_os = "ios")]
const DOM_TOUCH_PROBE_SCRIPT: &str = r#"(function () {
  try {
    if (window.__keelTouchProbe && window.__keelTouchProbe.installed) {
      return;
    }
    var counts = { start: 0, move: 0, end: 0, cancel: 0 };
    window.__keelTouchProbe = { installed: true, counts: counts };
    function point(e, phase) {
      var list = phase === "end" || phase === "cancel" ? e.changedTouches : e.touches;
      if ((!list || !list.length) && e.changedTouches && e.changedTouches.length) {
        list = e.changedTouches;
      }
      if ((!list || !list.length) && e.touches && e.touches.length) {
        list = e.touches;
      }
      var touch = list && list[0];
      if (!touch) {
        return null;
      }
      return {
        x: Math.round(touch.clientX * 10) / 10,
        y: Math.round(touch.clientY * 10) / 10
      };
    }
    function report(phase, e) {
      try {
        counts[phase] += 1;
        if (phase === "move" && counts[phase] !== 1 && counts[phase] % 5 !== 0) {
          return;
        }
        var p = point(e, phase);
        var x = p ? p.x : -1;
        var y = p ? p.y : -1;
        console.log("[keel] keel-ios: dom-touch phase=" + phase + " x=" + x + " y=" + y + " count=" + counts[phase]);
      } catch (err) {}
    }
    var opts = { passive: true, capture: true };
    window.addEventListener("touchstart", function (e) { report("start", e); }, opts);
    window.addEventListener("touchmove", function (e) { report("move", e); }, opts);
    window.addEventListener("touchend", function (e) { report("end", e); }, opts);
    window.addEventListener("touchcancel", function (e) { report("cancel", e); }, opts);
    console.log("[keel] keel-ios: dom-touch installed");
  } catch (err) {}
})();"#;

/// A new document always starts without the diagnostic probe.
pub fn reset_dom_touch_probe() {
    DOM_TOUCH_PROBE_CLAIMED.store(false, Ordering::SeqCst);
}

/// Injects the read-only DOM touch probe once per document after page load.
/// Best-effort: any failure is swallowed and never affects the page.
pub fn install_dom_touch_probe(app: &AppHandle) {
    #[cfg(target_os = "ios")]
    {
        if DOM_TOUCH_PROBE_CLAIMED.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(window) = app.get_webview_window("main") else {
            DOM_TOUCH_PROBE_CLAIMED.store(false, Ordering::SeqCst);
            crate::log::log_line("keel-ios: warning dom-touch probe webview missing");
            return;
        };
        if window.eval(DOM_TOUCH_PROBE_SCRIPT).is_err() {
            DOM_TOUCH_PROBE_CLAIMED.store(false, Ordering::SeqCst);
            crate::log::log_line("keel-ios: warning dom-touch probe eval failed");
        }
    }
    #[cfg(not(target_os = "ios"))]
    let _ = (app, &DOM_TOUCH_PROBE_CLAIMED);
}

/// `UIGestureRecognizerStateEnded` (UIKit).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const GESTURE_STATE_ENDED: isize = 3;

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
    apply(app, enabled);
}

/// New document (reload or navigation): the SPA history is gone, so the
/// gesture is forced off until the page asks for it again.
pub fn reset_for_new_document(app: &AppHandle) {
    desired_after_new_document();
    apply(app, false);
}

/// Tauri command behind `PlatformAdapter.setEdgeSwipeBackEnabled`.
#[tauri::command]
pub fn edge_swipe_back_set(app: AppHandle, enabled: bool) {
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
    use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_core_foundation::CGPoint;
    use objc2_foundation::NSString;

    use super::{should_trigger_edge_swipe, GESTURE_STATE_ENDED};

    /// `UIRectEdgeLeft` (UIKit).
    const RECT_EDGE_LEFT: usize = 2;

    fn class_name(object: &AnyObject) -> String {
        object.class().name().to_string_lossy().into_owned()
    }

    unsafe fn class_name_ptr(object: *mut AnyObject) -> String {
        if object.is_null() {
            return "nil".to_owned();
        }
        // SAFETY: non-null live Objective-C object supplied by UIKit.
        class_name(&*object)
    }

    static TARGET: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static WEBVIEW: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static RECOGNIZER: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static PROBE_RECOGNIZER: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static ATTACHED_VIEW: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static CHANGED_TICK: AtomicUsize = AtomicUsize::new(0);
    static PROBE_CHANGED_TICK: AtomicUsize = AtomicUsize::new(0);

    /// Changed frames are noisy; log the first and every fifth sample.
    fn should_log_changed(tick: &AtomicUsize) -> bool {
        let count = tick.fetch_add(1, Ordering::Relaxed) + 1;
        count == 1 || count % 5 == 0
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
                    let nil: *mut AnyObject = ptr::null_mut();
                    let translation: CGPoint = msg_send![sender, translationInView: nil];
                    let velocity: CGPoint = msg_send![sender, velocityInView: nil];
                    // Temporary diagnostic for the next D36 simulator/device runs.
                    if state == 1 {
                        CHANGED_TICK.store(0, Ordering::Relaxed);
                    }
                    let should_log = match state {
                        1 | 3 | 4 | 5 => true,
                        2 => should_log_changed(&CHANGED_TICK),
                        _ => false,
                    };
                    if should_log {
                        crate::log::log_line(&format!(
                            "keel-ios: edge state={} tx={:.1} ty={:.1} vx={:.1}",
                            state, translation.x, translation.y, velocity.x
                        ));
                    }
                    if state != GESTURE_STATE_ENDED {
                        return;
                    }
                    crate::log::log_line(&format!(
                        "keel-ios: edge-swipe ended tx={:.1} ty={:.1} vx={:.1}",
                        translation.x, translation.y, velocity.x
                    ));
                    if !should_trigger_edge_swipe(
                        translation.x,
                        translation.y,
                        velocity.x,
                    ) {
                        return;
                    }
                    // The recognizer may sit on the window while the page lives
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

            // Diagnostic-only pan on the same host: proves whether pan touches
            // reach the window at all. It never triggers page navigation.
            #[unsafe(method(handleProbePan:))]
            fn handle_probe_pan(&self, sender: &AnyObject) {
                // SAFETY: UIKit invokes this action on the main thread with the
                // live probe recognizer as the sender.
                unsafe {
                    let state: isize = msg_send![sender, state];
                    if state == 1 {
                        PROBE_CHANGED_TICK.store(0, Ordering::Relaxed);
                    }
                    let should_log = match state {
                        1 | 3 | 4 | 5 => true,
                        2 => should_log_changed(&PROBE_CHANGED_TICK),
                        _ => false,
                    };
                    if !should_log {
                        return;
                    }
                    let nil: *mut AnyObject = ptr::null_mut();
                    let translation: CGPoint = msg_send![sender, translationInView: nil];
                    crate::log::log_line(&format!(
                        "keel-ios: probe state={} tx={:.1} ty={:.1}",
                        state, translation.x, translation.y
                    ));
                }
            }

            // Temporary diagnostic for the next D36 simulator/device runs.
            #[unsafe(method(gestureRecognizerShouldBegin:))]
            fn should_begin(&self, recognizer: &AnyObject) -> bool {
                crate::log::log_line(&format!(
                    "keel-ios: edge should-begin recognizer={}",
                    class_name(recognizer)
                ));
                true
            }

            #[unsafe(method(gestureRecognizer:shouldReceiveTouch:))]
            fn should_receive_touch(
                &self,
                recognizer: &AnyObject,
                touch: &AnyObject,
            ) -> bool {
                // SAFETY: UIKit passes a live UITouch.
                let phase: isize = unsafe { msg_send![touch, phase] };
                crate::log::log_line(&format!(
                    "keel-ios: edge should-receive-touch recognizer={} touch={} phase={}",
                    class_name(recognizer),
                    class_name(touch),
                    phase
                ));
                true
            }

            // Let the WKWebView's scroll pan and content recognizers run
            // together with ours so they cannot prevent the edge swipe.
            #[unsafe(method(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:))]
            fn should_recognize_simultaneously(
                &self,
                recognizer: &AnyObject,
                other: &AnyObject,
            ) -> bool {
                crate::log::log_line(&format!(
                    "keel-ios: edge simultaneous recognizer={} other={}",
                    class_name(recognizer),
                    class_name(other)
                ));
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
        // The window sits above the web view and its scroll view, so the edge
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

            let recognizer_class = objc2::class!(UIScreenEdgePanGestureRecognizer);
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
            // Edge-only start, but page touches keep flowing (no cancels).
            let _: () = msg_send![recognizer, setEdges: RECT_EDGE_LEFT];
            let _: () = msg_send![recognizer, setCancelsTouchesInView: false];
            let _: () = msg_send![recognizer, setDelegate: target_ptr];
            let _: () = msg_send![recognizer, setEnabled: enabled];
            let _: () = msg_send![host, addGestureRecognizer: recognizer];
            // The alloc/init retain is intentionally kept for the process
            // lifetime so the stored pointer stays valid for later apply()
            // calls even if the view is ever rebuilt.
            TARGET.store(target_ptr, Ordering::Release);
            RECOGNIZER.store(recognizer, Ordering::Release);
            ATTACHED_VIEW.store(host, Ordering::Release);
            // Temporary diagnostic probe: a plain pan on the same host shows
            // whether any pan touch reaches the window.
            let probe_class = objc2::class!(UIPanGestureRecognizer);
            let probe_allocated: *mut AnyObject = msg_send![probe_class, alloc];
            if !probe_allocated.is_null() {
                let probe: *mut AnyObject = msg_send![
                    probe_allocated,
                    initWithTarget: target_ptr,
                    action: objc2::sel!(handleProbePan:)
                ];
                if !probe.is_null() {
                    let _: () = msg_send![probe, setCancelsTouchesInView: false];
                    let _: () = msg_send![probe, setDelegate: target_ptr];
                    let _: () = msg_send![probe, setEnabled: true];
                    let _: () = msg_send![host, addGestureRecognizer: probe];
                    PROBE_RECOGNIZER.store(probe, Ordering::Release);
                    crate::log::log_line(&format!(
                        "keel-ios: edge-swipe probe-ready host={}",
                        class_name_ptr(host)
                    ));
                }
            }
            // Temporary diagnostic: proves the device log channel and that the
            // recognizer was installed on this host.
            crate::log::log_line(&format!(
                "keel-ios: edge-swipe ready action=install host={} enabled={} thread_main={}",
                class_name_ptr(host),
                enabled,
                MainThreadMarker::new().is_some()
            ));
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
            let probe = PROBE_RECOGNIZER.load(Ordering::Acquire);
            if !probe.is_null() {
                if !old_host.is_null() {
                    let _: () = msg_send![old_host, removeGestureRecognizer: probe];
                }
                let probe_list: *mut AnyObject = msg_send![host, gestureRecognizers];
                let probe_attached: bool = if probe_list.is_null() {
                    false
                } else {
                    msg_send![probe_list, containsObject: probe]
                };
                if !probe_attached {
                    let _: () = msg_send![host, addGestureRecognizer: probe];
                }
            }
            ATTACHED_VIEW.store(host, Ordering::Release);
        }
        // Temporary diagnostic: mirrors every arm/disarm request on the host
        // currently attached.
        crate::log::log_line(&format!(
            "keel-ios: edge-swipe ready action=apply host={} enabled={} thread_main={}",
            class_name_ptr(host),
            enabled,
            MainThreadMarker::new().is_some()
        ));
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
    fn edge_swipe_trigger_requires_rightward_horizontal_motion() {
        // Slow but long enough drag.
        assert!(should_trigger_edge_swipe(60.0, 12.0, 100.0));
        // Short quick flick.
        assert!(should_trigger_edge_swipe(10.0, 2.0, 800.0));
        // Exactly at the slow threshold.
        assert!(should_trigger_edge_swipe(24.0, 0.0, 0.0));
        // Too short and too slow.
        assert!(!should_trigger_edge_swipe(20.0, 0.0, 100.0));
        // Short travel with a slow velocity stays below the flick bar.
        assert!(!should_trigger_edge_swipe(12.0, 0.0, 450.0));
        // Vertical-dominant drag.
        assert!(!should_trigger_edge_swipe(30.0, 80.0, 200.0));
        // Leftward swipe and leftward-only velocity.
        assert!(!should_trigger_edge_swipe(-40.0, 0.0, -600.0));
        assert!(!should_trigger_edge_swipe(10.0, 0.0, -800.0));
        // Degenerate inputs fail closed.
        assert!(!should_trigger_edge_swipe(f64::NAN, 0.0, 800.0));
        assert!(!should_trigger_edge_swipe(30.0, f64::INFINITY, 800.0));
        assert!(!should_trigger_edge_swipe(30.0, 0.0, f64::NAN));
    }
}
