//! D36: switch for the iOS WKWebView left-edge back gesture.
//!
//! `WKWebView.allowsBackForwardNavigationGestures` (default NO) lets the system
//! edge-swipe walk the web view's back-forward list. Tauri does not surface
//! the flag, so the shared UI — which owns the history sync and knows when a
//! back entry exists and when a horizontal-gesture surface (the media viewer,
//! etc.) is on screen — asks the shell to turn it on or off.
//!
//! The shell keeps no navigation policy of its own: it mirrors the requested
//! boolean onto the live WKWebView, staying fail-closed (off) at boot and on
//! every new document so a reload can never resurrect the gesture before the
//! page re-syncs its history. Every call is best-effort and idempotent.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

/// Whether the shared UI last asked for the gesture. Starts disabled.
static ENABLED: AtomicBool = AtomicBool::new(false);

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

fn apply(app: &AppHandle, enabled: bool) {
    let Some(window) = app.get_webview_window("main") else {
        crate::log::log_line(
            "keel-ios: warning edge-swipe-back webview window missing",
        );
        return;
    };
    let result = window.with_webview(move |platform| {
        #[cfg(target_os = "ios")]
        // SAFETY: `with_webview` runs this closure on the main thread, where
        // the platform handle is the window's live WKWebView. Although
        // `objc2-web-kit` 0.3.2 only declares the macOS `WKWebView` class
        // (wry vendors its own iOS bindings), the Objective-C selector is the
        // same one wry itself uses to set this flag.
        unsafe {
            let view = platform.inner().cast::<objc2::runtime::AnyObject>();
            if !view.is_null() {
                let view: &objc2::runtime::AnyObject = &*view;
                let _: () = objc2::msg_send![
                    view,
                    setAllowsBackForwardNavigationGestures: enabled
                ];
            }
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
}
