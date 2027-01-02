//! AVFoundation behind the scan commands.
//!
//! Threading contract: **every AVFoundation object is created, held and
//! messaged on the main thread only**. They live in a main-thread registry and
//! are addressed by an id; the session slot and the safety boundaries only ever
//! hold [`ScanHandle`], which carries that id plus the app handle and reaches
//! the main thread for every action. The metadata delegate (QR text) and the
//! heartbeat delegate (every video frame) are the two objects AVFoundation
//! itself moves onto their own serial queues; they only touch `Arc<Status>`
//! (and a `Mutex<FrameDiff>`), never the capture session.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker};
use objc2_av_foundation::{
    AVCaptureConnection, AVCaptureDevice, AVCaptureDeviceInput, AVCaptureMetadataOutput,
    AVCaptureMetadataOutputObjectsDelegate, AVCaptureSession, AVCaptureTorchMode,
    AVCaptureVideoDataOutput, AVCaptureVideoDataOutputSampleBufferDelegate,
    AVCaptureVideoPreviewLayer, AVMediaType, AVMediaTypeVideo, AVMetadataMachineReadableCodeObject,
    AVMetadataObject, AVMetadataObjectType, AVMetadataObjectTypeQRCode,
};
use objc2_core_foundation::CGRect;
use objc2_foundation::{NSArray, NSString};
use tauri::{AppHandle, Manager};

use super::{FrameDiff, ScanErrorKind, ScanSession, ScanSink};

unsafe extern "C" {
    fn keel_ios_webview_draws_background_get(view: *const AnyObject, out: *mut bool) -> bool;
    fn keel_ios_webview_draws_background_set(view: *const AnyObject, value: bool) -> bool;
}

/// How long `scan_start` may wait for a previous teardown to finish.
const TEARDOWN_WAIT: Duration = Duration::from_secs(2);
/// The whole start must settle within this budget; the UI shows its retry card
/// when the shell answers `false`.
const TOTAL_BUDGET: Duration = Duration::from_secs(5);
/// The camera must have produced an analysis frame by then, or `no_frames`.
const NO_FRAMES_LIMIT: Duration = Duration::from_secs(5);
/// Bound on a main-thread answer (capability read, torch toggle).
const MAIN_ANSWER_TIMEOUT: Duration = Duration::from_secs(2);

/// Camera support as `(supported, torch)`. Read on the main thread like every
/// other AVFoundation touch.
pub(super) fn capabilities(app: &AppHandle) -> (bool, bool) {
    let (tx, rx) = mpsc::channel();
    run_on_main(app, move || {
        let answer = match default_device() {
            Some(device) => (true, unsafe { device.hasTorch() }),
            None => (false, false),
        };
        let _ = tx.send(answer);
    });
    rx.recv_timeout(MAIN_ANSWER_TIMEOUT)
        .unwrap_or((false, false))
}

/// Torch for the installed session; `false` without one.
pub(super) fn set_torch(on: bool) -> bool {
    match super::active().current_session() {
        Some(session) => session.set_torch(on),
        None => false,
    }
}

/// Starts the camera for the UI. Never reports a failure event by itself: the
/// only failure channel is a refused `false` here (nothing was installed, so
/// the start never "entered"). Once installed, a dead camera reports
/// `no_frames`; every stop the shell asks for is silent.
pub(super) fn start(app: &AppHandle) -> bool {
    let deadline = Instant::now() + TOTAL_BUDGET;
    // A repeat call while a session runs is a success, not a restart.
    if super::active().is_running() {
        log_start("already_running", super::active().generation());
        return true;
    }
    // The overlay owns the permission prompt; by the time this runs the user
    // has answered (or the status is already known).
    if !crate::permissions::camera_granted() {
        log_start("denied", super::active().generation());
        return false;
    }
    let generation = super::active().begin_start();
    if !super::active().wait_for_teardown(TEARDOWN_WAIT) {
        log_start("failed", generation);
        return false;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        log_start("failed", generation);
        return false;
    }
    let (id, status) = match build_on_main(app, remaining) {
        Ok(built) => built,
        Err(failure) => {
            log_start(failure.result(), generation);
            return false;
        }
    };
    let handle: Arc<dyn ScanSession> = Arc::new(ScanHandle {
        id,
        app: app.clone(),
        status: Arc::clone(&status),
    });
    if !super::active().install_if_allowed(generation, Arc::clone(&handle)) {
        // Built but never installed: silence it before the main-thread
        // teardown so the narrow window cannot leak a `scan-result` for a
        // session the caller just reported as refused.
        handle.halt();
        handle.stop();
        log_start("failed", generation);
        return false;
    }
    log_start("ok", generation);
    arm_no_frames_timer(status, handle, generation);
    true
}

/// One line per start attempt: its outcome and generation. No payload and no
/// address ever reach the device log.
fn log_start(result: &str, generation: u64) {
    crate::log::log_line(&format!("scan.start result={result} gen={generation}"));
}

/// The only thing the slot ever holds: an id into the main-thread registry,
/// plus the status the slot halts synchronously on stop.
struct ScanHandle {
    id: u64,
    app: AppHandle,
    status: Arc<super::Status>,
}

impl ScanSession for ScanHandle {
    fn stop(&self) {
        let id = self.id;
        run_on_main(&self.app, move || stop_on_main(id));
    }

    fn halt(&self) {
        // No registry hop: silencing the session must be instantaneous so a
        // resolved `scanStop` cannot be followed by another event.
        self.status.mark_stopped();
    }

    fn set_torch(&self, on: bool) -> bool {
        let id = self.id;
        let (tx, rx) = mpsc::channel();
        run_on_main(&self.app, move || {
            let _ = tx.send(torch_on_main(id, on));
        });
        rx.recv_timeout(MAIN_ANSWER_TIMEOUT).unwrap_or(false)
    }
}

/// Runs `action` on the main thread, inline when already there. Every AV
/// object touch and every WebView layer edit goes through here with only the
/// registry id captured, so no AVFoundation object ever crosses a thread.
fn run_on_main(app: &AppHandle, action: impl FnOnce() + Send + 'static) {
    if MainThreadMarker::new().is_some() {
        action();
    } else if let Err(failure) = app.run_on_main_thread(action) {
        // The app is shutting down or the runtime is gone: the action cannot
        // run, but a silent drop would hide a camera left running.
        crate::log::log_line(&format!(
            "keel-ios: warning scan main-thread hop failed: {failure}"
        ));
    }
}

fn default_device() -> Option<Retained<AVCaptureDevice>> {
    let media_type: &AVMediaType = unsafe { AVMediaTypeVideo }?;
    unsafe { AVCaptureDevice::defaultDeviceWithMediaType(media_type) }
}

// ---- frame heartbeat ------------------------------------------------------

/// Emits `no_frames` when the camera has not delivered a single analysis frame
/// within the window, and again if it goes silent for the same window after
/// the first frame — a frozen preview reads exactly like a dead camera. The
/// window starts when the session is installed (a successful `scanStart`), so a
/// slow start cannot shrink it. After reporting, the session is stopped
/// silently: the failure card must not sit over a camera that keeps running.
/// A halt cancels the watch; the report is checked against the slot first, so
/// it can never surface for a session that is gone or replaced.
fn arm_no_frames_timer(status: Arc<super::Status>, session: Arc<dyn ScanSession>, generation: u64) {
    std::thread::spawn(move || {
        if !status.supervise_no_frames(NO_FRAMES_LIMIT, NO_FRAMES_LIMIT) {
            return;
        }
        let slot = super::active();
        if slot.is_current(&session) {
            let after_ms = NO_FRAMES_LIMIT.as_millis();
            crate::log::log_line(&format!("scan.no_frames after_ms={after_ms} gen={generation}"));
            crate::log::log_line(&format!("scan.error kind=no_frames gen={generation}"));
            super::sink().scan_error(ScanErrorKind::NoFrames);
        }
        // The silent teardown of the watched session is the stop line:
        // `scan.stop source=timeout result=ok gen=<n>`, written only if it is
        // still the installed one.
        slot.stop_if_current(&session, super::StopSource::Timeout);
    });
}

// ---- metadata delegate ----------------------------------------------------

struct DelegateIvars {
    status: Arc<super::Status>,
    diff: Mutex<FrameDiff>,
}

define_class!(
    // SAFETY: plain NSObject subclass; the delegate method arrives on the
    // metadata output's own serial queue and every ivar is internally
    // synchronized.
    #[unsafe(super(NSObject))]
    #[name = "KeelScanMetadataDelegate"]
    #[ivars = DelegateIvars]
    struct MetadataDelegate;

    unsafe impl NSObjectProtocol for MetadataDelegate {}

    unsafe impl AVCaptureMetadataOutputObjectsDelegate for MetadataDelegate {}

    impl MetadataDelegate {
        #[unsafe(method(captureOutput:didOutputMetadataObjects:fromConnection:))]
        fn did_output(
            &self,
            _output: &AVCaptureMetadataOutput,
            metadata_objects: &NSArray<AVMetadataObject>,
            _connection: &AVCaptureConnection,
        ) {
            // The output is configured for QR only, but another object type is
            // still dropped rather than trusted.
            let texts: Vec<String> = metadata_objects
                .iter()
                .filter_map(|object| {
                    let code = object
                        .downcast::<AVMetadataMachineReadableCodeObject>()
                        .ok()?;
                    // SAFETY: the object came out of a metadata output and was
                    // downcast to the readable-code subclass.
                    let value = unsafe { code.stringValue() }?;
                    Some(value.to_string())
                })
                .collect();
            if self.ivars().status.is_stopped() {
                return;
            }
            let changed = self
                .ivars()
                .diff
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .accept(texts);
            if let Some(texts) = changed {
                super::sink().scan_result(texts);
            }
        }
    }
);

impl MetadataDelegate {
    fn new(status: Arc<super::Status>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars {
            status,
            diff: Mutex::new(FrameDiff::default()),
        });
        // SAFETY: NSObject's init on a fully initialized allocation.
        unsafe { msg_send![super(this), init] }
    }
}

// ---- frame heartbeat delegate ---------------------------------------------

struct HeartbeatIvars {
    status: Arc<super::Status>,
}

define_class!(
    // SAFETY: plain NSObject subclass; the delegate method arrives on the
    // video data output's own serial queue and only touches the atomic status.
    #[unsafe(super(NSObject))]
    #[name = "KeelScanHeartbeatDelegate"]
    #[ivars = HeartbeatIvars]
    struct HeartbeatDelegate;

    unsafe impl NSObjectProtocol for HeartbeatDelegate {}

    unsafe impl AVCaptureVideoDataOutputSampleBufferDelegate for HeartbeatDelegate {}

    impl HeartbeatDelegate {
        // The protocol method is optional and the sample buffer is unused, so
        // the object is taken untyped rather than pulling in CoreMedia here.
        #[unsafe(method(captureOutput:didOutputSampleBuffer:fromConnection:))]
        fn did_output_sample_buffer(
            &self,
            _output: &AnyObject,
            _sample_buffer: &AnyObject,
            _connection: &AnyObject,
        ) {
            self.ivars().status.mark_frame();
        }
    }
);

impl HeartbeatDelegate {
    fn new(status: Arc<super::Status>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(HeartbeatIvars { status });
        // SAFETY: NSObject's init on a fully initialized allocation.
        unsafe { msg_send![super(this), init] }
    }
}

// ---- main-thread session registry -----------------------------------------

/// Everything a running scan owns. Created, held and dropped on the main
/// thread only, so no AVFoundation type has to be `Send`.
struct MainSession {
    /// The window's WKWebView, valid while the main window lives.
    view: *const AnyObject,
    session: Retained<AVCaptureSession>,
    device: Retained<AVCaptureDevice>,
    output: Retained<AVCaptureMetadataOutput>,
    _delegate: Retained<MetadataDelegate>,
    /// Kept alive for as long as the output may deliver on it.
    _queue: DispatchRetained<DispatchQueue>,
    video_output: Retained<AVCaptureVideoDataOutput>,
    _heartbeat: Retained<HeartbeatDelegate>,
    /// Kept alive for as long as the video output may deliver on it.
    _heartbeat_queue: DispatchRetained<DispatchQueue>,
    preview: Option<PreviewAttachment>,
    status: Arc<super::Status>,
}

thread_local! {
    static SESSIONS: RefCell<HashMap<u64, MainSession>> = RefCell::new(HashMap::new());
}

/// Whether a preview layer is attached to the main window's WebView. Main
/// thread only: the registry is thread-local and every insert/detach runs on
/// the main thread.
pub(super) fn preview_active_on_main() -> bool {
    SESSIONS.with(|sessions| !sessions.borrow().is_empty())
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

// ---- preview layer --------------------------------------------------------

/// One view in the WebView's ancestry whose surface was cleared for the
/// preview, with what it looked like before so detach can put it back.
struct ClearedView {
    view: *mut AnyObject,
    was_opaque: bool,
    background: Option<[f64; 4]>,
}

/// Snapshot of a boolean surface property changed for the preview. `original`
/// is only meaningful when `applied` is true (the value was read and the
/// preview's change succeeded); an unreadable or unwritable property is left
/// untouched and never restored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BoolSnapshot {
    original: bool,
    applied: bool,
}

impl BoolSnapshot {
    fn restore_value(self) -> Option<bool> {
        self.applied.then_some(self.original)
    }
}

/// The preview layer plus every surface state it replaced. Main thread only.
struct PreviewAttachment {
    preview: Retained<AVCaptureVideoPreviewLayer>,
    /// WebView → superview → … → window, each cleared and restored in turn.
    cleared: Vec<ClearedView>,
    // WKWebView's inner scroll view is opaque on its own; recorded separately
    // so detach puts its flag and background back too.
    scroll_was_opaque: bool,
    scroll_background: Option<[f64; 4]>,
    // iOS 15+ WebKit paints `underPageBackgroundColor` behind the page; the
    // setter is only present there, so this records whether it was cleared.
    under_page_cleared: bool,
    under_page_background: Option<[f64; 4]>,
    // WebKit's own black base behind the page: WKWebView's `drawsBackground`
    // (KVC, private key) and the inner WKScrollView's `drawsBackground`.
    // `None` means unavailable/untouched; detach restores only applied ones.
    webview_draws_background: Option<BoolSnapshot>,
    scroll_draws_background: Option<BoolSnapshot>,
}

/// Snapshots a color as RGBA so detach can rebuild it; `None` for nil or a
/// color without RGB components (detach then restores clear).
///
/// # Safety
///
/// `color` comes from a background-color getter on the main thread.
unsafe fn snapshot_color(color: *mut AnyObject) -> Option<[f64; 4]> {
    if color.is_null() {
        return None;
    }
    let (mut red, mut green, mut blue, mut alpha) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
    let readable: bool = msg_send![
        color,
        getRed: &mut red as *mut f64 as *mut std::ffi::c_void,
        green: &mut green as *mut f64 as *mut std::ffi::c_void,
        blue: &mut blue as *mut f64 as *mut std::ffi::c_void,
        alpha: &mut alpha as *mut f64 as *mut std::ffi::c_void
    ];
    readable.then_some([red, green, blue, alpha])
}

/// Rebuilds a color from [`snapshot_color`]; an unreadable original falls back
/// to clear, which is as transparent as the nil it stood for.
///
/// # Safety
///
/// Main thread; the returned color is autoreleased like `clearColor`.
unsafe fn restore_color(snapshot: Option<[f64; 4]>) -> *mut AnyObject {
    match snapshot {
        Some([red, green, blue, alpha]) => msg_send![
            objc2::class!(UIColor),
            colorWithRed: red,
            green: green,
            blue: blue,
            alpha: alpha
        ],
        None => msg_send![objc2::class!(UIColor), clearColor],
    }
}

/// Inserts the preview layer beneath the WebView and clears every opaque
/// surface between the window and the page, so the camera shows through where
/// the page paints nothing:
///
/// * the whole ancestor chain from the WebView up to the window, which the
///   shell paints with the launch/theme background (dynamic launch colour or
///   `setSystemBars`): every view gets `opaque = false` and
///   `backgroundColor = clear`;
/// * the WebView's inner scroll view: WebKit gives it its own opaque
///   background that no ancestor clearing can reach;
/// * `underPageBackgroundColor` (iOS 15+): WebKit paints it behind page
///   content regardless of `opaque`;
/// * WebKit's own black base: WKWebView's `drawsBackground` (KVC helper with
///   `@try/@catch`) and the inner scroll view's `drawsBackground`, both
///   snapshotted before being turned off and restored only if applied.
///
/// The layer goes into the outermost non-window view's layer (the window root
/// view) at index 0: above that view's own background and below every subview,
/// the WebView included. Snapshots are taken first, the layer is inserted,
/// and the surfaces are cleared as the final step, only through `guard` so the
/// theme bridge already sees the preview during the clear.
///
/// # Safety
///
/// Must run on the main thread with the window's live WKWebView, with `guard`
/// raised on the main thread.
unsafe fn insert_preview(
    view: &AnyObject,
    session: &AVCaptureSession,
    guard: &super::PreviewAttachGuard,
) -> PreviewAttachment {
    let clear: *mut AnyObject = msg_send![objc2::class!(UIColor), clearColor];

    // Walk up from the WebView and stop at the window. A scene-based
    // UIWindow can have a system-private superview; walking past it would
    // clear (and later restore) framework internals, so the window itself is
    // cleared and is the last entry. The outermost non-window view below it
    // is the container to insert into: its layer paints above its own (now
    // clear) background and below all of its subviews.
    let mut cleared: Vec<ClearedView> = Vec::new();
    let mut host_view = view as *const AnyObject as *mut AnyObject;
    let mut cursor = host_view;
    while !cursor.is_null() {
        let was_opaque: bool = msg_send![cursor, isOpaque];
        let raw_background: *mut AnyObject = msg_send![cursor, backgroundColor];
        let background = snapshot_color(raw_background);
        cleared.push(ClearedView {
            view: cursor,
            was_opaque,
            background,
        });
        let is_window: bool = msg_send![cursor, isKindOfClass: objc2::class!(UIWindow)];
        if is_window {
            break;
        }
        host_view = cursor;
        let parent: *mut AnyObject = msg_send![cursor, superview];
        cursor = parent;
    }

    let scroll: *mut AnyObject = msg_send![view, scrollView];
    let mut scroll_was_opaque = false;
    let mut scroll_background = None;
    if !scroll.is_null() {
        scroll_was_opaque = msg_send![scroll, isOpaque];
        let raw_scroll_background: *mut AnyObject = msg_send![scroll, backgroundColor];
        scroll_background = snapshot_color(raw_scroll_background);
    }

    let mut under_page_cleared = false;
    let mut under_page_background = None;
    let under_page_setter = objc2::sel!(setUnderPageBackgroundColor:);
    let responds: bool = msg_send![view, respondsToSelector: under_page_setter];
    if responds {
        let raw_under_page: *mut AnyObject = msg_send![view, underPageBackgroundColor];
        under_page_background = snapshot_color(raw_under_page);
        under_page_cleared = true;
    }

    // Portrait-only and full screen: the window bounds are the final preview
    // frame and are non-zero once the window is on screen. Without a window
    // (never in practice) fall back to the host view's own bounds.
    let window: *mut AnyObject = msg_send![view, window];
    let host_layer: *mut AnyObject = msg_send![host_view, layer];
    let bounds: CGRect = if window.is_null() {
        let host_bounds: CGRect = msg_send![host_view, bounds];
        host_bounds
    } else {
        let window_bounds: CGRect = msg_send![window, bounds];
        window_bounds
    };
    let preview = AVCaptureVideoPreviewLayer::initWithSession(
        AVCaptureVideoPreviewLayer::alloc(),
        session,
    );
    let frame = CGRect {
        origin: bounds.origin,
        size: bounds.size,
    };
    let _: () = msg_send![&*preview, setFrame: frame];
    // The overlay draws its own framing; fill the screen behind it.
    let gravity = NSString::from_str("AVLayerVideoGravityResizeAspectFill");
    let _: () = msg_send![&*preview, setVideoGravity: &*gravity];
    let sublayer = &*preview;
    let _: () = msg_send![host_layer, insertSublayer: sublayer, atIndex: 0u32];

    // Clearing is the last step and runs under the attach guard, so a
    // `keelSystemBars` repaint can never land on transparent surfaces.
    let mut webview_draws_background = None;
    let mut scroll_draws_background = None;
    let view_ptr = view as *const AnyObject;
    guard.clear_surfaces(|| unsafe {
        for cleared in &cleared {
            let target: &AnyObject = &*cleared.view;
            let _: () = msg_send![target, setOpaque: false];
            let _: () = msg_send![target, setBackgroundColor: clear];
        }
        if !scroll.is_null() {
            let _: () = msg_send![scroll, setOpaque: false];
            let _: () = msg_send![scroll, setBackgroundColor: clear];
        }
        if under_page_cleared {
            let _: () = msg_send![view, setUnderPageBackgroundColor: clear];
        }
        // WKWebView keeps a black base of its own; turn it off through the
        // guarded KVC helper. Unknown key / failure leaves it untouched.
        let mut original = false;
        if keel_ios_webview_draws_background_get(view_ptr, &mut original) {
            let applied = keel_ios_webview_draws_background_set(view_ptr, false);
            webview_draws_background = Some(BoolSnapshot { original, applied });
            if !applied {
                crate::log::log_line(
                    "keel-ios: warning webview drawsBackground set unavailable",
                );
            }
        } else {
            crate::log::log_line("keel-ios: warning webview drawsBackground KVC unavailable");
        }
        // The inner WKScrollView paints its own base as well. The property is
        // a plain BOOL; probe both accessors so a missing selector can never
        // crash, and record the original before turning it off.
        if !scroll.is_null() {
            let can_read: bool =
                msg_send![scroll, respondsToSelector: objc2::sel!(drawsBackground)];
            let can_write: bool =
                msg_send![scroll, respondsToSelector: objc2::sel!(setDrawsBackground:)];
            if can_read && can_write {
                let original: bool = msg_send![scroll, drawsBackground];
                let _: () = msg_send![scroll, setDrawsBackground: false];
                scroll_draws_background = Some(BoolSnapshot {
                    original,
                    applied: true,
                });
            } else {
                crate::log::log_line(
                    "keel-ios: warning scrollView drawsBackground unavailable",
                );
            }
        }
    });

    PreviewAttachment {
        preview,
        cleared,
        scroll_was_opaque,
        scroll_background,
        under_page_cleared,
        under_page_background,
        webview_draws_background,
        scroll_draws_background,
    }
}

/// Removes the preview layer and restores every surface `insert_preview`
/// changed, so later pages see the WebView and its host window as before.
///
/// # Safety
///
/// Must run on the main thread with the same WKWebView `insert_preview` saw.
unsafe fn detach_preview(view: &AnyObject, attachment: PreviewAttachment) {
    let _: () = msg_send![&*attachment.preview, removeFromSuperlayer];
    for cleared in &attachment.cleared {
        let target: &AnyObject = &*cleared.view;
        let restored = restore_color(cleared.background);
        let _: () = msg_send![target, setBackgroundColor: restored];
        let _: () = msg_send![target, setOpaque: cleared.was_opaque];
    }
    let scroll: *mut AnyObject = msg_send![view, scrollView];
    if !scroll.is_null() {
        let restored = restore_color(attachment.scroll_background);
        let _: () = msg_send![scroll, setBackgroundColor: restored];
        let _: () = msg_send![scroll, setOpaque: attachment.scroll_was_opaque];
    }
    if attachment.under_page_cleared {
        let restored = restore_color(attachment.under_page_background);
        let _: () = msg_send![view, setUnderPageBackgroundColor: restored];
    }
    if let Some(original) = attachment
        .webview_draws_background
        .and_then(BoolSnapshot::restore_value)
    {
        if !keel_ios_webview_draws_background_set(view, original) {
            crate::log::log_line("keel-ios: warning webview drawsBackground restore failed");
        }
    }
    if let Some(original) = attachment
        .scroll_draws_background
        .and_then(BoolSnapshot::restore_value)
    {
        let scroll: *mut AnyObject = msg_send![view, scrollView];
        if !scroll.is_null() {
            let can_read: bool =
                msg_send![scroll, respondsToSelector: objc2::sel!(drawsBackground)];
            let can_write: bool =
                msg_send![scroll, respondsToSelector: objc2::sel!(setDrawsBackground:)];
            if can_read && can_write {
                let _: () = msg_send![scroll, setDrawsBackground: original];
            } else {
                crate::log::log_line(
                    "keel-ios: warning scrollView drawsBackground restore unavailable",
                );
            }
        }
    }
}

// ---- build, stop, torch (main thread only) --------------------------------

/// Why a session could not be built. The distinction only feeds the
/// `scan.start` log: the UI answers `false` either way.
enum BuildFailure {
    NoCamera,
    Failed,
}

impl BuildFailure {
    fn result(&self) -> &'static str {
        match self {
            Self::NoCamera => "no_camera",
            Self::Failed => "failed",
        }
    }
}

/// Builds, starts and registers a session, entirely on the main thread.
fn build_on_main(
    app: &AppHandle,
    budget: Duration,
) -> Result<(u64, Arc<super::Status>), BuildFailure> {
    let window = app
        .get_webview_window("main")
        .ok_or(BuildFailure::Failed)?;
    let (tx, rx) = mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel_in = Arc::clone(&cancelled);
    window
        .with_webview(move |platform| {
            if cancel_in.load(Ordering::SeqCst) {
                return;
            }
            // SAFETY: the callback runs on the main thread, where the platform
            // handle exposes the live WKWebView for this window.
            let view = platform.inner().cast::<AnyObject>();
            let built = unsafe { build_session(view) };
            if let Err(err) = tx.send(built) {
                // The caller gave up while this ran: nothing will ever stop it
                // through the slot, so stop it here.
                if let Ok((id, _)) = err.0 {
                    stop_on_main(id);
                }
            }
        })
        .ok()
        .ok_or(BuildFailure::Failed)?;
    match rx.recv_timeout(budget) {
        Ok(built) => built,
        Err(_) => {
            cancelled.store(true, Ordering::SeqCst);
            // The hop may still be queued: if it lands, it must not leave a
            // camera running with nobody holding its id.
            let app = app.clone();
            std::thread::spawn(move || {
                if let Ok(Ok((id, _))) = rx.recv_timeout(Duration::from_secs(10)) {
                    run_on_main(&app, move || stop_on_main(id));
                }
            });
            Err(BuildFailure::Failed)
        }
    }
}

/// # Safety
///
/// Must run on the main thread with the window's live WKWebView.
unsafe fn build_session(
    view: *const AnyObject,
) -> Result<(u64, Arc<super::Status>), BuildFailure> {
    // The guard is raised before any device setup and before `insert_preview`
    // clears a surface; every early return below drops it, and on success the
    // registry entry keeps the preview active once the guard is gone.
    super::with_preview_attaching(|guard| unsafe { build_session_attaching(view, guard) })
}

/// # Safety
///
/// Same contract as [`build_session`]; `guard` is the attach guard raised for
/// this build and must still be alive.
unsafe fn build_session_attaching(
    view: *const AnyObject,
    guard: &super::PreviewAttachGuard,
) -> Result<(u64, Arc<super::Status>), BuildFailure> {
    let view = &*view;
    let device = default_device().ok_or(BuildFailure::NoCamera)?;
    let session = AVCaptureSession::new();
    let input = AVCaptureDeviceInput::deviceInputWithDevice_error(&device)
        .map_err(|_| BuildFailure::Failed)?;
    if !session.canAddInput(&input) {
        return Err(BuildFailure::Failed);
    }
    session.addInput(&input);
    let output = AVCaptureMetadataOutput::new();
    if !session.canAddOutput(&output) {
        return Err(BuildFailure::Failed);
    }
    session.addOutput(&output);
    // Object types can only be set once the output is attached.
    let available = output.availableMetadataObjectTypes();
    if !available
        .iter()
        .any(|kind| kind.isEqualToString(AVMetadataObjectTypeQRCode))
    {
        return Err(BuildFailure::Failed);
    }
    let types: Retained<NSArray<AVMetadataObjectType>> =
        NSArray::from_slice(&[AVMetadataObjectTypeQRCode]);
    output.setMetadataObjectTypes(Some(&types));

    let queue = DispatchQueue::new("org.dessage.keel.scan.metadata", None);
    let status = Arc::new(super::Status::new());
    let delegate = MetadataDelegate::new(Arc::clone(&status));
    output.setMetadataObjectsDelegate_queue(
        Some(ProtocolObject::from_ref(&*delegate)),
        Some(&queue),
    );

    let video_output = AVCaptureVideoDataOutput::new();
    if !session.canAddOutput(&video_output) {
        return Err(BuildFailure::Failed);
    }
    session.addOutput(&video_output);
    let heartbeat_queue = DispatchQueue::new("org.dessage.keel.scan.heartbeat", None);
    let heartbeat = HeartbeatDelegate::new(Arc::clone(&status));
    video_output.setSampleBufferDelegate_queue(
        Some(ProtocolObject::from_ref(&*heartbeat)),
        Some(&heartbeat_queue),
    );
    // Frames arriving while the queue is busy are dropped; the heartbeat only
    // needs the latest one.
    unsafe { video_output.setAlwaysDiscardsLateVideoFrames(true) };

    let attachment = insert_preview(view, &session, guard);
    session.startRunning();
    if !session.isRunning() {
        detach_preview(view, attachment);
        return Err(BuildFailure::Failed);
    }

    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    SESSIONS.with(|sessions| {
        sessions.borrow_mut().insert(
            id,
            MainSession {
                view,
                session,
                device,
                output,
                _delegate: delegate,
                _queue: queue,
                video_output,
                _heartbeat: heartbeat,
                _heartbeat_queue: heartbeat_queue,
                preview: Some(attachment),
                status: Arc::clone(&status),
            },
        );
    });
    Ok((id, status))
}

/// Tears a registered session down. Main thread only; idempotent because the
/// registry entry only exists once.
fn stop_on_main(id: u64) {
    let entry = SESSIONS.with(|sessions| sessions.borrow_mut().remove(&id));
    let Some(entry) = entry else {
        return;
    };
    entry.status.mark_stopped();
    unsafe {
        if entry.device.hasTorch() && entry.device.isTorchAvailable() {
            if entry.device.lockForConfiguration().is_ok() {
                entry.device.setTorchMode(AVCaptureTorchMode::Off);
                entry.device.unlockForConfiguration();
            }
        }
        entry.session.stopRunning();
        // A frame already in flight must not reach the UI after the stop.
        entry.output.setMetadataObjectsDelegate_queue(None, None);
        entry.video_output.setSampleBufferDelegate_queue(None, None);
    }
    if let Some(attachment) = entry.preview {
        // SAFETY: main thread; the view pointer was taken on this thread.
        unsafe { detach_preview(&*entry.view, attachment) };
    }
}

/// Main thread only.
fn torch_on_main(id: u64, on: bool) -> bool {
    SESSIONS.with(|sessions| {
        let sessions = sessions.borrow();
        let Some(entry) = sessions.get(&id) else {
            return false;
        };
        unsafe {
            if !entry.device.hasTorch() || !entry.device.isTorchAvailable() {
                return false;
            }
            if entry.device.lockForConfiguration().is_err() {
                return false;
            }
            entry
                .device
                .setTorchMode(if on { AVCaptureTorchMode::On } else { AVCaptureTorchMode::Off });
            entry.device.unlockForConfiguration();
        }
        true
    })
}
