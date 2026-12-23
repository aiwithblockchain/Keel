//! iOS screen privacy guard: a cover over the whole window while the app is
//! resigning active (app switcher snapshots) or while the screen is being
//! captured during a mnemonic or export preview.
//!
//! Requirements: background/app-switcher snapshots must never show legible
//! content (an ordinary page is covered by a heavy frosted blur), and a
//! captured screen must not show a recovery phrase or exported key. Hardware
//! screenshots cannot be intercepted on iOS, so no post-hoc detection is
//! offered.
//!
//! The guard is app-wide (onboarding, locked and unlocked) and fails closed:
//! secret previews and the foreground lock hold keep an opaque black cover,
//! and when the cover cannot be built the snapshot still happens without it
//! only if UIKit itself is unusable, which is logged.

use std::sync::{Arc, OnceLock};

/// Returns whether the vault is currently showing a guarded preview
/// (mnemonic or export).
pub type PreviewProbe = Arc<dyn Fn() -> bool + Send + Sync>;

static PREVIEW_PROBE: OnceLock<PreviewProbe> = OnceLock::new();

/// Installs the observers once, after the Tauri app is set up. On iOS a call
/// already on the main thread installs synchronously; otherwise the work is
/// scheduled onto the main queue.
pub fn install(probe: PreviewProbe) {
    let _ = PREVIEW_PROBE.set(probe);
    imp::install();
}

/// Re-evaluates cover visibility after the preview state changed. Safe to call
/// from any thread: the UIKit work is dispatched to the main queue.
pub fn refresh() {
    imp::refresh();
}

/// Confirms the screen guard is installed and live before export plaintext is
/// accepted or released. On iOS this requires the observers to be registered
/// on the main thread, evaluates the cover synchronously on the main thread,
/// and, while the screen is captured, requires an opaque cover attached to a
/// live window. A missing probe/observer/window or failed evaluation returns
/// `false` so the shell fails closed. Host builds mirror the Android test
/// platform stub and report ready.
pub fn confirm_export_guard() -> bool {
    imp::confirm_export_guard()
}

/// Arms the foreground hold and returns its id. Call before the cover is
/// re-evaluated for this return; the shell calls it synchronously in the
/// foreground handler when a lock is due, so the previous page never paints.
/// Safe to call from any thread: it only touches atomics.
pub fn hold() -> u64 {
    imp::hold()
}

/// Releases the hold with `hold_id` and re-evaluates the cover. A newer cycle's
/// hold is left alone, and `delay_ms` keeps the cover up while the WebView
/// paints its lock screen. Safe to call from any thread.
pub fn release(hold_id: u64, delay_ms: u64) {
    imp::release(hold_id, delay_ms);
}

/// Pins the hold with `hold_id` so neither `release` nor the hold fallback
/// can remove the cover. Used when the foreground lock decision fails: the
/// app must stay covered rather than fall back to the previous page.
pub fn keep(hold_id: u64) {
    imp::keep(hold_id);
}

/// Only the iOS implementation reads the probe; the host build keeps the
/// function so the module shape stays identical.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn previewing() -> bool {
    PREVIEW_PROBE.get().map(|probe| probe()).unwrap_or(false)
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn probe_ready() -> bool {
    PREVIEW_PROBE.get().is_some()
}

/// The cover policy, kept pure so it is testable off-device.
///
/// `shielded` is set from will-resign-active to did-become-active, so the app
/// switcher snapshot is always taken over the cover. `holding` bridges the gap
/// between did-become-active and the shell's lock decision: the previous page
/// must not show for the frames the foreground handler needs. `captured`
/// refuses to show the recovery phrase while the screen is being recorded or
/// mirrored.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn cover_visible(
    shielded: bool,
    holding: bool,
    captured: bool,
    previewing: bool,
) -> bool {
    shielded || holding || (captured && previewing)
}

/// Whether the cover must be an opaque black sheet rather than a frost blur.
/// The app switcher over an ordinary page gets the blurred last frame; a
/// guarded secret preview (mnemonic or export) or the foreground lock hold
/// never puts its content into a blur that could be reconstructed.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn cover_opaque(holding: bool, previewing: bool) -> bool {
    holding || previewing
}

/// A release or fallback may clear the hold only when it still owns the
/// current cycle and that cycle has not been kept after a failed decision.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn may_release_hold(current_hold: u64, hold_id: u64, kept_hold: u64) -> bool {
    hold_id != 0 && current_hold == hold_id && kept_hold != hold_id
}

/// Single packed atomic state: bit 0 is the pin flag, the upper 63 bits hold
/// the current cycle id (0 means no active hold). Packing both fields into one
/// word lets keep/release/fallback claim a transition with one CAS, so a
/// concurrent pin or a newer hold can never be clobbered by a stale decision.
const HOLD_PIN_BIT: u64 = 1;
const HOLD_ID_SHIFT: u32 = 1;
const HOLD_ID_MASK: u64 = u64::MAX >> HOLD_ID_SHIFT;

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn arm_hold(hold_id: u64) -> u64 {
    hold_id << HOLD_ID_SHIFT
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn hold_id_of(state: u64) -> u64 {
    state >> HOLD_ID_SHIFT
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn is_hold_pinned(state: u64) -> bool {
    state & HOLD_PIN_BIT != 0
}

/// Next state for a `keep(hold_id)` CAS attempt, or `None` when the hold is no
/// longer current or is already pinned.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn keep_transition(current: u64, hold_id: u64) -> Option<u64> {
    if hold_id != 0 && hold_id_of(current) == hold_id && !is_hold_pinned(current) {
        Some(current | HOLD_PIN_BIT)
    } else {
        None
    }
}

/// Next state for a `release`/fallback CAS attempt, or `None` when the hold
/// was superseded, already released, or pinned after a failed decision.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn release_transition(current: u64, hold_id: u64) -> Option<u64> {
    let current_hold = hold_id_of(current);
    let kept_hold = if is_hold_pinned(current) {
        current_hold
    } else {
        0
    };
    if may_release_hold(current_hold, hold_id, kept_hold) {
        Some(0)
    } else {
        None
    }
}

/// Pins `hold_id` with a CAS loop on the packed state. Shared with tests so the
/// settle logic exercised off-device is identical to the iOS runtime's.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn settle_keep(state: &std::sync::atomic::AtomicU64, hold_id: u64) {
    use std::sync::atomic::Ordering;

    let mut current = state.load(Ordering::SeqCst);
    while let Some(next) = keep_transition(current, hold_id) {
        match state.compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return,
            Err(actual) => current = actual,
        }
    }
}

/// Releases `hold_id` with a single CAS on the packed state; returns whether
/// this call won the transition and should re-evaluate the cover.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn settle_release(state: &std::sync::atomic::AtomicU64, hold_id: u64) -> bool {
    use std::sync::atomic::Ordering;

    let current = state.load(Ordering::SeqCst);
    let Some(next) = release_transition(current, hold_id) else {
        return false;
    };
    state
        .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

#[cfg(target_os = "ios")]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2::AnyThread;
    use objc2::MainThreadMarker;
    use objc2::MainThreadOnly;
    use objc2_core_image::{CIContext, CIFilter, CIImage};
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSNotificationName, NSNumber,
        NSObjectNSKeyValueCoding, NSObjectProtocol, NSOperationQueue, NSString,
    };
    use objc2_ui_kit::{
        UIApplication, UIApplicationDidBecomeActiveNotification,
        UIApplicationWillResignActiveNotification, UIColor, UIGraphicsImageRenderer,
        UIGraphicsImageRendererContext, UIGraphicsImageRendererFormat, UIImage, UIImageView,
        UIScreen, UIScreenCapturedDidChangeNotification, UIView, UIViewAutoresizing,
        UIViewContentMode, UIWindow,
    };

    use super::{
        arm_hold, cover_opaque, cover_visible, hold_id_of, previewing, probe_ready, settle_keep,
        settle_release, HOLD_ID_MASK,
    };
    use crate::log::log_line;

    struct Cover {
        view: Retained<UIView>,
        opaque: bool,
    }

    thread_local! {
        /// Tokens returned by `addObserverForName:...`; retaining them keeps the
        /// observers alive for the process lifetime.
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(Vec::new()) };
        /// The cover currently attached to the window, if any.
        static COVER: RefCell<Option<Cover>> = const { RefCell::new(None) };
        /// Set between will-resign-active and did-become-active.
        static SHIELDED: Cell<bool> = const { Cell::new(false) };
        /// Last evaluated cover visibility, so only transitions are logged.
        static VISIBLE: Cell<bool> = const { Cell::new(false) };
        /// Last evaluated screen-capture state, logged on change.
        static CAPTURED: Cell<bool> = const { Cell::new(false) };
    }

    /// Set only after the main thread registered the notification observers.
    /// Export begin/confirmation read this fail-closed: an uninstalled or
    /// not-yet-installed guard must never accept plaintext.
    static INSTALLED: AtomicBool = AtomicBool::new(false);

    /// Packed hold state: 0 while no foreground hold is active; otherwise the
    /// id of the cycle that owns it plus the keep pin bit. Atomic: the shell
    /// arms the hold from the lifecycle thread, which may not be the main
    /// thread, and keep/release/fallback settle against it with a single CAS.
    static HOLD_STATE: AtomicU64 = AtomicU64::new(0);
    /// Monotonic source for hold ids; never 0.
    static NEXT_GEN: AtomicU64 = AtomicU64::new(1);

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
        if MainThreadMarker::new().is_some() {
            install_on_main();
            return;
        }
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

    /// Synchronous protection-layer confirmation for export begin/start/finish.
    /// On the main thread it evaluates directly; off-main it dispatches to the
    /// main queue (never while holding the core preview mutex) and waits with a
    /// bounded timeout. Any failure/timeout returns `false`.
    pub fn confirm_export_guard() -> bool {
        if !probe_ready() || !INSTALLED.load(Ordering::SeqCst) {
            return false;
        }
        if MainThreadMarker::new().is_some() {
            return confirm_export_guard_on_main();
        }
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            let _ = tx.send(confirm_export_guard_on_main());
        });
        // SAFETY: same as `refresh`; the block only reads UIKit on the main
        // thread and sends the boolean through the channel.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
    }

    #[allow(deprecated)]
    fn confirm_export_guard_on_main() -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        evaluate();
        if !previewing() {
            return false;
        }
        let windows = UIApplication::sharedApplication(mtm).windows();
        if windows.is_empty() {
            log_line("keel: export guard confirmation failed: no live window");
            return false;
        }
        let captured = CAPTURED.with(|captured| captured.get());
        if captured && !COVER.with(|cover| cover.borrow().is_some()) {
            log_line("keel: export guard confirmation failed: captured window uncovered");
            return false;
        }
        true
    }

    /// Arms a hold and returns its id. A lock decision is the only reason to
    /// keep the cover past did-become-active; the fallback bounds a dropped
    /// release so a stuck cover can never trap the user.
    pub fn hold() -> u64 {
        let hold_id = loop {
            let candidate = NEXT_GEN.fetch_add(1, Ordering::SeqCst) & HOLD_ID_MASK;
            if candidate != 0 {
                break candidate;
            }
        };
        // One store replaces both the previous cycle and any pin on it.
        HOLD_STATE.store(arm_hold(hold_id), Ordering::SeqCst);
        schedule_hold_fallback(hold_id);
        // Show the cover here rather than relying on the become-active
        // observer: the two foreground sources are separate observers and
        // their relative order is not documented, so the hold must not depend
        // on it.
        if MainThreadMarker::new().is_some() {
            evaluate();
        } else {
            refresh();
        }
        hold_id
    }

    pub fn release(hold_id: u64, delay_ms: u64) {
        if delay_ms == 0 {
            queue_release(hold_id);
            return;
        }
        // A lock decision wants the WebView to paint the lock screen first;
        // sleep off the main thread and then queue the release.
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            queue_release(hold_id);
        });
    }

    pub fn keep(hold_id: u64) {
        settle_keep(&HOLD_STATE, hold_id);
    }

    fn queue_release(hold_id: u64) {
        let block = RcBlock::new(move || release_on_main(hold_id));
        // SAFETY: same as `install`; the block only touches the hold id and
        // UIKit state on the main thread.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    const HOLD_FALLBACK_MS: u64 = 3_000;

    fn schedule_hold_fallback(hold_id: u64) {
        // Reuses the release path so the log and the checks are one place.
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(HOLD_FALLBACK_MS));
            queue_release(hold_id);
        });
    }

    fn release_on_main(hold_id: u64) {
        if settle_release(&HOLD_STATE, hold_id) {
            evaluate();
        }
    }

    fn install_on_main() {
        let Some(_mtm) = MainThreadMarker::new() else {
            crate::log::log_line("keel: screen guard skipped outside the main thread");
            return;
        };
        if INSTALLED.load(Ordering::SeqCst) {
            return;
        }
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
        INSTALLED.store(true, Ordering::SeqCst);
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
            Handler::ResignActive => {
                SHIELDED.with(|shielded| shielded.set(true));
                // A new background interval supersedes any pending hold; the
                // next foreground arms its own if a lock is due.
                HOLD_STATE.store(0, Ordering::SeqCst);
            }
            // The shell's foreground handler arms the hold (and owns the
            // release); this observer only drops the shield.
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
        let holding = hold_id_of(HOLD_STATE.load(Ordering::SeqCst)) != 0;
        let captured = UIScreen::mainScreen(mtm).isCaptured();
        if CAPTURED.replace(captured) != captured {
            log_line(&format!("keel: screen capture state changed to {captured}"));
        }
        let previewing = previewing();
        let visible = cover_visible(shielded, holding, captured, previewing);
        let opaque = cover_opaque(holding, previewing);
        // Transition-only log; carries no content and is the evidence used by
        // simulator acceptance when the app switcher cannot be captured.
        if VISIBLE.replace(visible) != visible {
            log_line(&format!(
                "keel: screen cover {} (shielded={shielded}, holding={holding}, captured={captured}, style={})",
                if visible { "shown" } else { "removed" },
                if opaque { "opaque" } else { "blur" }
            ));
        }
        if visible {
            show(mtm, opaque);
        } else {
            hide();
        }
    }

    // `UIApplication.windows` is deprecated in favour of UIWindowScene, but the
    // shell never adopts scenes and the deprecated call still returns the app
    // window; switching would require carrying a UIWindowSceneRef through setup.
    #[allow(deprecated)]
    fn show(mtm: MainThreadMarker, opaque: bool) {
        let current = COVER.with(|cover| cover.borrow().as_ref().map(|cover| cover.opaque));
        if current == Some(opaque) {
            return;
        }
        if current.is_some() {
            COVER.with(|cover| {
                if let Some(existing) = cover.borrow_mut().take() {
                    existing.view.removeFromSuperview();
                }
            });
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
            crate::log::log_line("keel: screen guard found no window; snapshot is uncovered");
            return;
        };
        let view: Retained<UIView> = if opaque {
            opaque_cover(mtm)
        } else {
            match blurred_cover(mtm, &window) {
                Some(view) => view,
                None => {
                    log_line("keel: screen guard blur capture failed; using opaque cover");
                    opaque_cover(mtm)
                }
            }
        };
        // Swallow touches while the cover is up: a blind tap must not reach
        // the preview page underneath.
        view.setUserInteractionEnabled(true);
        view.setFrame(window.bounds());
        view.setAutoresizingMask(
            UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight,
        );
        window.addSubview(&view);
        COVER.with(|cover| *cover.borrow_mut() = Some(Cover { view, opaque }));
    }

    fn hide() {
        COVER.with(|cover| {
            if let Some(existing) = cover.borrow_mut().take() {
                existing.view.removeFromSuperview();
            }
        });
    }

    fn opaque_cover(mtm: MainThreadMarker) -> Retained<UIView> {
        let view = UIView::new(mtm);
        view.setBackgroundColor(Some(&UIColor::blackColor()));
        view.setOpaque(true);
        view
    }

    /// Renders the current window at 1x, blurs it with Core Image, and returns
    /// an image view for the cover. The system's app switcher snapshot renders
    /// `UIVisualEffectView` backdrops as a flat material colour, so the blur
    /// has to be baked into pixels before the snapshot is taken.
    fn blurred_cover(
        mtm: MainThreadMarker,
        window: &Retained<UIWindow>,
    ) -> Option<Retained<UIView>> {
        let bounds = window.bounds();
        if bounds.size.width <= 0.0 || bounds.size.height <= 0.0 {
            return None;
        }
        let format = UIGraphicsImageRendererFormat::preferredFormat();
        format.setOpaque(true);
        format.setScale(1.0);
        let renderer = UIGraphicsImageRenderer::initWithSize_format(
            UIGraphicsImageRenderer::alloc(),
            bounds.size,
            &format,
        );
        let source_window = window.clone();
        let draw: RcBlock<dyn Fn(NonNull<UIGraphicsImageRendererContext>)> =
            RcBlock::new(move |_context: NonNull<UIGraphicsImageRendererContext>| {
                // SAFETY: runs on the main thread inside the renderer's
                // synchronous drawing pass; the window is retained.
                let _ = source_window
                    .drawViewHierarchyInRect_afterScreenUpdates(bounds, false);
            });
        // SAFETY: the renderer consumes the block synchronously before this
        // function continues.
        let captured = unsafe { renderer.imageWithActions(RcBlock::as_ptr(&draw)) };
        // SAFETY: CGImage copies what it needs; the retained object is valid.
        let cg_image = unsafe { captured.CGImage() }?;
        // SAFETY: the Core Image objects are used on this thread only.
        unsafe {
            let ci_image = CIImage::imageWithCGImage(&cg_image);
            let extent = ci_image.extent();
            let clamped = ci_image.imageByClampingToExtent();
            let filter = CIFilter::filterWithName(&NSString::from_str("CIGaussianBlur"))?;
            let radius = NSNumber::numberWithDouble(16.0);
            let image_any: &AnyObject = clamped.as_ref();
            let radius_any: &AnyObject = radius.as_ref();
            filter.setValue_forKey(Some(image_any), &NSString::from_str("inputImage"));
            filter.setValue_forKey(Some(radius_any), &NSString::from_str("inputRadius"));
            let blurred = filter.outputImage()?;
            let cropped = blurred.imageByCroppingToRect(extent);
            let context = CIContext::context();
            let blurred_cg = context.createCGImage_fromRect(&cropped, extent)?;
            let image = UIImage::imageWithCGImage(&blurred_cg);
            let image_view = UIImageView::initWithImage(UIImageView::alloc(mtm), Some(&image));
            image_view.setContentMode(UIViewContentMode::ScaleAspectFill);
            Some(image_view.into_super())
        }
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub fn install() {}

    pub fn refresh() {}

    pub fn confirm_export_guard() -> bool {
        true
    }

    pub fn hold() -> u64 {
        0
    }

    pub fn release(_hold_id: u64, _delay_ms: u64) {}

    pub fn keep(_hold_id: u64) {}
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{
        arm_hold, cover_opaque, cover_visible, hold_id_of, is_hold_pinned, keep_transition,
        may_release_hold, release_transition, settle_keep, settle_release,
    };

    #[test]
    fn the_cover_follows_the_shield_and_capture_rules() {
        assert!(
            !cover_visible(false, false, false, false),
            "ordinary page without shield, hold or captured preview must stay uncovered"
        );
        assert!(
            cover_visible(true, false, false, false),
            "resign-active must always cover, even before the snapshot"
        );
        assert!(cover_visible(true, false, false, true));
        assert!(cover_visible(true, false, true, false));
        assert!(cover_visible(true, false, true, true));
        assert!(
            !cover_visible(false, false, true, false),
            "capture alone must not cover an ordinary page"
        );
        assert!(
            cover_visible(false, false, true, true),
            "a captured recovery phrase must be blocked"
        );
        assert!(
            !cover_visible(false, false, false, true),
            "an uncaptured preview must not be covered by the capture rule"
        );
    }

    #[test]
    fn an_ordinary_app_switcher_snapshot_is_blurred_while_secrets_stay_opaque() {
        assert!(
            !cover_opaque(false, false),
            "ordinary page in the app switcher gets the blurred last frame"
        );
        assert!(
            cover_opaque(true, false),
            "foreground lock hold must stay opaque"
        );
        assert!(
            cover_opaque(false, true),
            "mnemonic/export preview must stay opaque even in the app switcher"
        );
        assert!(cover_opaque(true, true));
    }

    #[test]
    fn an_invalidated_unlocked_page_without_shield_hold_or_preview_is_not_covered() {
        // Regression for the 4409 lock/session-ended screen: the black cover
        // stays off when no shield, hold or captured preview is active.
        assert!(!cover_visible(false, false, false, false));
    }

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn host_confirmation_mirrors_the_platform_stub() {
        assert!(super::confirm_export_guard());
    }

    #[test]
    fn a_kept_hold_survives_release_and_fallback() {
        assert!(may_release_hold(7, 7, 0), "a normal hold releases once");
        assert!(
            !may_release_hold(7, 7, 7),
            "a kept hold must survive release and the bounded fallback"
        );
        assert!(
            !may_release_hold(8, 7, 0),
            "a stale release must not clear a newer hold"
        );
    }

    #[test]
    fn a_foreground_hold_covers_until_the_lock_decision_lands() {
        // did-become-active with the shield already cleared: the previous page
        // must not show while the shell decides whether to lock.
        assert!(cover_visible(false, true, false, false));
        // Probe order is free: the hold outranks the capture rule.
        assert!(cover_visible(false, true, true, false));
        // A capture of an ordinary page still does not cover on its own.
        assert!(!cover_visible(false, false, true, false));
    }

    #[test]
    fn a_keep_that_wins_before_a_queued_release_cannot_be_clobbered_by_it() {
        let state = AtomicU64::new(arm_hold(7));
        // A queued release/fallback reads the unpinned hold and prepares its
        // update. keep(7) then pins the hold before the release CAS runs.
        let stale = state.load(Ordering::SeqCst);
        let planned = release_transition(stale, 7).expect("unpinned hold was releasable");
        settle_keep(&state, 7);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));

        // The stale release update no longer matches the packed state, so its
        // single CAS fails and the pinned cover stays up.
        assert!(state
            .compare_exchange(stale, planned, Ordering::SeqCst, Ordering::SeqCst)
            .is_err());
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 7);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));

        // Both the delayed release and the bounded fallback go through
        // settle_release and must also decline.
        assert!(!settle_release(&state, 7));
        assert!(!settle_release(&state, 7));
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 7);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));
    }

    #[test]
    fn a_release_that_lands_first_is_not_re_pinned_by_keep() {
        let state = AtomicU64::new(arm_hold(7));
        assert!(settle_release(&state, 7));
        assert_eq!(state.load(Ordering::SeqCst), 0);

        // A late keep for the released hold is a no-op.
        assert!(keep_transition(state.load(Ordering::SeqCst), 7).is_none());
        settle_keep(&state, 7);
        assert_eq!(state.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_new_hold_clears_the_pin_and_ignores_stale_release_and_keep() {
        let state = AtomicU64::new(arm_hold(7));
        let stale_unpinned = state.load(Ordering::SeqCst);
        let stale_release = release_transition(stale_unpinned, 7).unwrap();
        let stale_keep = keep_transition(stale_unpinned, 7).unwrap();

        // A new hold replaces the whole packed state, clearing any old pin.
        settle_keep(&state, 7);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));
        state.store(arm_hold(8), Ordering::SeqCst);
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 8);
        assert!(!is_hold_pinned(state.load(Ordering::SeqCst)));

        // Neither a stale release/fallback nor a stale keep for hold 7 may
        // touch the new hold 8.
        assert!(state
            .compare_exchange(
                stale_unpinned,
                stale_release,
                Ordering::SeqCst,
                Ordering::SeqCst
            )
            .is_err());
        assert!(state
            .compare_exchange(stale_unpinned, stale_keep, Ordering::SeqCst, Ordering::SeqCst)
            .is_err());
        assert!(!settle_release(&state, 7));
        settle_keep(&state, 7);
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 8);
        assert!(!is_hold_pinned(state.load(Ordering::SeqCst)));

        // The new hold can be kept and then protects itself from release; a
        // following hold clears that pin.
        settle_keep(&state, 8);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));
        assert!(!settle_release(&state, 8));
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 8);
        state.store(arm_hold(9), Ordering::SeqCst);
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 9);
        assert!(!is_hold_pinned(state.load(Ordering::SeqCst)));
        assert!(settle_release(&state, 9));
        assert_eq!(state.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn resign_active_clears_the_pin_and_blocks_in_flight_keep_or_release() {
        let state = AtomicU64::new(arm_hold(7));
        let stale_unpinned = state.load(Ordering::SeqCst);
        let stale_keep = keep_transition(stale_unpinned, 7).unwrap();
        settle_keep(&state, 7);
        assert!(is_hold_pinned(state.load(Ordering::SeqCst)));

        // ResignActive clears the hold and its pin in one store.
        state.store(0, Ordering::SeqCst);
        assert!(state
            .compare_exchange(
                stale_unpinned,
                stale_keep,
                Ordering::SeqCst,
                Ordering::SeqCst
            )
            .is_err());
        assert!(!settle_release(&state, 7));
        settle_keep(&state, 7);
        assert_eq!(state.load(Ordering::SeqCst), 0);

        // The next hold starts unpinned.
        state.store(arm_hold(8), Ordering::SeqCst);
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 8);
        assert!(!is_hold_pinned(state.load(Ordering::SeqCst)));
    }

    #[test]
    fn a_keep_racing_a_new_hold_cannot_pin_the_new_cycle() {
        let state = AtomicU64::new(arm_hold(7));
        let stale = state.load(Ordering::SeqCst);
        let keep_planned = keep_transition(stale, 7).unwrap();
        state.store(arm_hold(8), Ordering::SeqCst);

        assert!(state
            .compare_exchange(stale, keep_planned, Ordering::SeqCst, Ordering::SeqCst)
            .is_err());
        assert_eq!(hold_id_of(state.load(Ordering::SeqCst)), 8);
        assert!(!is_hold_pinned(state.load(Ordering::SeqCst)));
        assert!(keep_transition(state.load(Ordering::SeqCst), 7).is_none());
    }
}
