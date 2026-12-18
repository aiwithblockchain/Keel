//! Exposes the real bottom safe-area inset to the page as `--keel-safe-bottom`.
//!
//! WKWebView in this shell resolves `env(safe-area-inset-bottom)` to 0, so the
//! shared layout's bottom padding never takes effect and the last in-flow
//! buttons end up inside the home-indicator gesture band, where the system
//! swallows the taps. The shell reads the window's inset on the main thread
//! and injects it as a CSS variable the shared stylesheet can key off.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::Manager;

/// CSS variable carrying the bottom inset in whole pixels.
const VAR: &str = "--keel-safe-bottom";
/// Set on every apply; a delayed re-apply only runs when it is still current.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Injects the current inset, then re-applies after short delays: iOS can
/// report nothing before the first layout, and rotation settles its final
/// value a beat after the resize event.
pub fn apply<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    eval_now(window);
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    std::thread::spawn(move || {
        // Retries cover a launch where the scene or window is not attached
        // yet; a read that still fails keeps whatever the page already has.
        for delay_ms in [400u64, 1500] {
            std::thread::sleep(Duration::from_millis(delay_ms));
            if GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            if let Some(window) = app.get_webview_window(&label) {
                eval_now(&window);
            }
        }
    });
}

/// Timer-based injection that does not depend on page-load or window events.
/// On this iOS stack neither is a reliable first-paint signal: the setup eval
/// can land on `about:blank`, and the real document then replaces it. Each
/// tick reads the inset fresh, so a later tick simply corrects an early one.
pub fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    std::thread::spawn(move || {
        for delay_ms in [300u64, 1000, 2000, 3000, 5000] {
            std::thread::sleep(Duration::from_millis(delay_ms));
            // Look the window up by existing rather than by label: the first
            // ticks can run before it is created.
            if let Some(window) = app.webview_windows().into_values().next() {
                eval_now(&window);
            }
        }
    });
}

/// Maps a native bottom-inset reading to the CSS pixel value to inject.
/// `None` (no window yet or a timed-out read) keeps the previous value
/// untouched; `Some(0.0)` is a real window reporting zero and must write
/// `0px` (for example after rotation).
fn bottom_px(bottom: Option<f64>) -> Option<i64> {
    bottom.map(|value| value.round().max(0.0) as i64)
}

fn eval_now<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    // No scene/window yet or a timed-out read must not clobber a value a
    // previous pass already set; only a real window reporting 0 writes 0.
    let Some(px) = bottom_px(bottom_inset()) else {
        return;
    };
    let _ = window.eval(format!(
        "document.documentElement.style.setProperty('{VAR}', '{px}px')"
    ));
}

#[cfg(target_os = "ios")]
fn bottom_inset() -> Option<f64> {
    imp::bottom_inset()
}

#[cfg(not(target_os = "ios"))]
fn bottom_inset() -> Option<f64> {
    None
}

#[cfg(target_os = "ios")]
mod imp {
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_foundation::NSOperationQueue;
    use objc2_ui_kit::{UIApplication, UIWindowScene};

    const TIMEOUT: Duration = Duration::from_secs(2);

    pub(super) fn bottom_inset() -> Option<f64> {
        if MainThreadMarker::new().is_some() {
            // Tauri's page-load and window-event hooks already run on the main
            // thread; dispatching from here would deadlock on the rendezvous.
            return bottom_on_main();
        }
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            let _ = tx.send(bottom_on_main());
        });
        // SAFETY: UIKit is main-thread only; the block owns its sender and the
        // caller is a worker thread, so waiting here cannot deadlock.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(TIMEOUT).ok().flatten()
    }

    /// Scene-based lookup: `UIApplication::keyWindow` returns nil in a
    /// scene-based app, which is why the first build read 0. Prefers the key
    /// window of any connected window scene, falls back to that scene's first
    /// window, and returns `None` when no window is attached yet.
    fn bottom_on_main() -> Option<f64> {
        let mtm = MainThreadMarker::new()?;
        let app = UIApplication::sharedApplication(mtm);
        let mut fallback = None;
        for scene in app.connectedScenes().iter() {
            let Ok(window_scene) = scene.downcast::<UIWindowScene>() else {
                continue;
            };
            if let Some(key) = window_scene.keyWindow() {
                return Some(key.safeAreaInsets().bottom);
            }
            if fallback.is_none() {
                if let Some(window) = window_scene.windows().iter().next() {
                    fallback = Some(window.safeAreaInsets().bottom);
                }
            }
        }
        fallback
    }
}

#[cfg(test)]
mod tests {
    use super::bottom_px;

    #[test]
    fn bottom_px_keeps_missing_readings_and_writes_real_zero() {
        // No window / timed-out read must leave the existing CSS value alone.
        assert_eq!(bottom_px(None), None);
        // A real window reporting zero after rotation must overwrite the old
        // portrait value with 0px.
        assert_eq!(bottom_px(Some(0.0)), Some(0));
        assert_eq!(bottom_px(Some(34.0)), Some(34));
        assert_eq!(bottom_px(Some(20.6)), Some(21));
        assert_eq!(bottom_px(Some(-3.0)), Some(0));
    }
}
