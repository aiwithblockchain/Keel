//! E3 scanning: the shell-owned camera session, its safety boundary, and the
//! hand-off to the shared UI.
//!
//! Native owns the preview surface and the decoder; frames never cross the IPC
//! boundary. The capture session lives behind [`ScanSession`] (see
//! `scanner/ios.rs`), so the lock, background and erase paths can stop the
//! camera wherever it runs.
//!
//! Two rules shape the stop path, both learned from iOS lifecycle behaviour:
//!
//! * **Stops never block the caller.** `applicationWillResignActive` also fires
//!   for a permission prompt or Control Center, on the main thread; waiting for
//!   a capture session to tear down there would stall the UI. A stop detaches
//!   the session under the lock and tears it down on a worker thread.
//! * **Stops carry a generation.** A resign that was delivered before the user
//!   granted camera access must not kill the session the UI started after
//!   returning to the foreground. Every start takes a new generation; a
//!   teardown only reports a failure (and only really matters) while its
//!   generation is still the newest.
//!
//! Failure channel: `scanStart` never rejects. A start refused before its
//! session was installed answers `false`. Once the session is installed
//! ("entered the start"), a camera that stops delivering reports `no_frames`;
//! every stop the shell itself asked for (background, lock, teardown) is
//! silent. The iOS shell only emits `no_frames`; `start_failed` stays in the
//! shared contract for the other implementations (the Android shell still
//! falls back to it for an unknown kind).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
#[cfg(any(target_os = "ios", test))]
use std::time::Instant;
use std::time::Duration;

use serde::{Serialize, Serializer};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::core::CoreState;

/// Why the camera failed. The iOS shell only produces the frame timeout;
/// `start_failed` stays in the shared contract for the other implementations
/// (the Android shell still falls back to it for an unknown kind).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))] // `NoFrames` comes from the iOS timer
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanErrorKind {
    /// The camera produced no analysis frames within the start window; this is
    /// not "frames arrived but no code decoded".
    NoFrames,
}

/// A running camera session. The AVFoundation implementation owns the capture
/// session, the preview layer and the torch; this trait is what the safety
/// boundaries reach without knowing any of that.
pub trait ScanSession: Send + Sync {
    /// Stops capture, resets the torch and removes the preview surface.
    /// Idempotent: it may run after the UI already stopped the same session.
    fn stop(&self);

    /// Silences the session at once, before the asynchronous teardown starts:
    /// no `scanResult` and no `no_frames` may follow a stop the caller already
    /// resolved. Cheap and synchronous, run on whatever thread stops.
    fn halt(&self) {}

    /// Turns the torch on or off. `false` means the device has no usable torch
    /// or the session is already gone. Reached from `scan_torch`, which the S5
    /// adapter calls; host builds have no production caller.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    fn set_torch(&self, _on: bool) -> bool {
        false
    }
}

/// Where scan events go. Production forwards them to the WebView; tests record
/// them. Payload types are built by the implementation, so this trait stays
/// free of serialization.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))] // driven by the iOS session
pub trait ScanSink: Send + Sync {
    fn scan_result(&self, texts: Vec<String>);
    fn scan_error(&self, kind: ScanErrorKind);
}

/// Event names the shared UI subscribes to (see `PlatformAdapter`). Kebab-case
/// to match the Android shell: the same adapter code listens on both platforms.
pub const SCAN_RESULT_EVENT: &str = "scan-result";
pub const SCAN_ERROR_EVENT: &str = "scan-error";

/// Whole-frame decode output, in decode order. Dedupe, validation (the kernel's
/// `address_validate`) and every user-visible decision belong to the UI.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))] // emitted by the iOS session
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ScanResultPayload {
    pub texts: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ScanErrorPayload {
    pub kind: ScanErrorKind,
}

impl Serialize for ScanErrorKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            ScanErrorKind::NoFrames => serializer.serialize_str("no_frames"),
        }
    }
}

/// Liveness of one session's analysis frames. Holds no AVFoundation object, so
/// the metadata delegate (on its own queue), the timer thread and the stopping
/// thread can all share it.
#[cfg(any(target_os = "ios", test))] // driven by the iOS session; host tests cover the state machine
pub(crate) struct Status {
    state: Mutex<StatusState>,
    settled: Condvar,
    /// When the last analysis frame arrived, in [`now_ms`] units. Zero means
    /// none yet; the start window covers that phase.
    last_frame_ms: AtomicU64,
}

#[cfg(any(target_os = "ios", test))]
#[derive(Default)]
struct StatusState {
    first_frame: bool,
    stopped: bool,
    reported: bool,
}

#[cfg(any(target_os = "ios", test))]
static CLOCK_ORIGIN: OnceLock<Instant> = OnceLock::new();

/// Monotonic milliseconds shared by the frame and watchdog threads.
#[cfg(any(target_os = "ios", test))]
fn now_ms() -> u64 {
    CLOCK_ORIGIN.get_or_init(Instant::now).elapsed().as_millis() as u64
}

#[cfg(any(target_os = "ios", test))]
impl Status {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(StatusState::default()),
            settled: Condvar::new(),
            last_frame_ms: AtomicU64::new(0),
        }
    }

    fn lock(&self) -> MutexGuard<'_, StatusState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Any delegate call counts, empty frame included: an empty frame proves
    /// the camera is delivering, it just sees no code.
    pub(crate) fn mark_frame(&self) {
        self.last_frame_ms.store(now_ms(), Ordering::SeqCst);
        let mut state = self.lock();
        state.first_frame = true;
        self.settled.notify_all();
    }

    /// The synchronous halt: from here on neither the delegate nor the timer
    /// may report anything, whatever is still queued on other threads.
    pub(crate) fn mark_stopped(&self) {
        let mut state = self.lock();
        state.stopped = true;
        self.settled.notify_all();
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.lock().stopped
    }

    /// The last frame's timestamp, for tests that pin the rolling refresh.
    #[cfg(test)]
    pub(crate) fn last_frame_ms(&self) -> u64 {
        self.last_frame_ms.load(Ordering::SeqCst)
    }

    /// Waits for the first frame inside `start_window`, then keeps watching:
    /// a gap of `gap` without any frame after that reports too. Returns `true`
    /// exactly once — the caller emits `no_frames` and stops the session — and
    /// `false` when the session is halted first or the report was already
    /// claimed. Waits on the shared condvar, so a frame or a halt wakes it; no
    /// polling and no extra thread.
    pub(crate) fn supervise_no_frames(&self, start_window: Duration, gap: Duration) -> bool {
        let gap_ms = (gap.as_millis() as u64).max(1);
        let mut state = self.lock();
        // Phase 1: no frame at all since the session was installed.
        let first_deadline = Instant::now() + start_window;
        loop {
            if state.stopped {
                return false;
            }
            if state.first_frame {
                break;
            }
            let now = Instant::now();
            if now >= first_deadline {
                if state.reported {
                    return false;
                }
                state.reported = true;
                return true;
            }
            let (next, _) = self
                .settled
                .wait_timeout(state, first_deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
        // Phase 2: the camera is up; a long silent stretch means it stopped
        // delivering, which looks exactly like a frozen preview to the user.
        loop {
            if state.stopped {
                return false;
            }
            let elapsed = now_ms().saturating_sub(self.last_frame_ms.load(Ordering::SeqCst));
            if elapsed >= gap_ms {
                if state.reported {
                    return false;
                }
                state.reported = true;
                return true;
            }
            let wait = Duration::from_millis(gap_ms - elapsed);
            let (next, _) = self
                .settled
                .wait_timeout(state, wait)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
    }
}

/// Production [`ScanSink`]: emits to the WebView once the app is attached.
pub struct TauriScanSink {
    app: OnceLock<AppHandle>,
}

impl TauriScanSink {
    pub fn new() -> Self {
        Self {
            app: OnceLock::new(),
        }
    }

    pub fn attach(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }
}

impl Default for TauriScanSink {
    fn default() -> Self {
        Self::new()
    }
}

impl ScanSink for TauriScanSink {
    fn scan_result(&self, texts: Vec<String>) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(SCAN_RESULT_EVENT, ScanResultPayload { texts });
        }
    }

    fn scan_error(&self, kind: ScanErrorKind) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(SCAN_ERROR_EVENT, ScanErrorPayload { kind });
        }
    }
}

static SINK: OnceLock<Arc<TauriScanSink>> = OnceLock::new();

/// Attaches the production sink; called once from `run()`.
pub fn attach(app: AppHandle) {
    sink().attach(app);
}

fn sink() -> &'static Arc<TauriScanSink> {
    SINK.get_or_init(|| Arc::new(TauriScanSink::new()))
}

struct SlotState {
    /// Newest start generation. A teardown whose generation is older than this
    /// is stale: a newer start has taken over.
    generation: u64,
    session: Option<Arc<dyn ScanSession>>,
    /// Generation whose teardown is in flight, if any.
    tearing_down: Option<u64>,
    /// Highest generation a stop has landed on. A start that claimed a
    /// generation at or below this may no longer install its session: the app
    /// was backgrounded or locked after that start began, so the camera would
    /// come back up where it must stay off.
    halt_generation: u64,
}

/// Moves the installed session out of the slot, records its generation as
/// tearing down and halts it. `halt` runs while the slot lock is held; it only
/// takes the session's own status lock, which never takes the slot lock, so the
/// two cannot deadlock.
fn detach_session(state: &mut SlotState) -> Option<(Arc<dyn ScanSession>, u64)> {
    let session = state.session.take()?;
    let generation = state.generation;
    state.tearing_down = Some(generation);
    session.halt();
    Some((session, generation))
}

/// Why a silent stop ran. Only the device log names it (`source=`); the UI is
/// never told, because a stop the shell asked for is not a failure.
#[derive(Debug, Clone, Copy)]
pub enum StopSource {
    Ui,
    Lock,
    Background,
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // emitted by the iOS watchdog
    Timeout,
}

impl StopSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ui => "ui",
            Self::Lock => "lock",
            Self::Background => "background",
            Self::Timeout => "timeout",
        }
    }
}

/// The one running session. A named type rather than a bare static so tests can
/// exercise it without sharing the process-wide slot.
pub struct SessionSlot {
    state: Mutex<SlotState>,
    settled: Condvar,
}

impl SessionSlot {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SlotState {
                generation: 0,
                session: None,
                tearing_down: None,
                halt_generation: 0,
            }),
            settled: Condvar::new(),
        }
    }

    /// Claims the next generation. Called before a start waits for a previous
    /// teardown: a stop delivered earlier must not report a failure for the
    /// session this start is about to create.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_start`
    pub fn begin_start(&self) -> u64 {
        let mut state = self.lock();
        state.generation += 1;
        state.generation
    }

    /// Waits until no teardown is in flight, up to `timeout`. Returns `false`
    /// when the camera is still being torn down, so the caller can refuse the
    /// start instead of leaving a half-open session behind.
    ///
    /// The wait happens **outside** the lock (the condvar releases it), so a
    /// teardown that needs the lock to settle can never deadlock against it.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_start`
    pub fn wait_for_teardown(&self, timeout: Duration) -> bool {
        let mut state = self.lock();
        if state.tearing_down.is_none() {
            return true;
        }
        let deadline = std::time::Instant::now() + timeout;
        while state.tearing_down.is_some() {
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = self
                .settled
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
        true
    }

    /// Installs the freshly started session unless a stop landed after
    /// `generation` was claimed. Returns `false` when the install was refused;
    /// the caller then stops the session it built itself and answers a refused
    /// start.
    ///
    /// A session already in the slot is handed to a worker to stop, but the
    /// install replaces it at once: for the short window until AVFoundation
    /// finishes the older session, two capture sessions exist and their preview
    /// layers overlap before the old one's teardown removes it.
    ///
    /// The caller passes an already built (and running) session: under the lock
    /// this only compares and replaces, so no system call ever runs while the
    /// slot is held.
    ///
    /// An install is also refused while any teardown is in flight, which is
    /// what keeps `tearing_down` single-writer: a stop can only record it when
    /// a session is installed, so no second stop can ever overwrite it, and an
    /// old worker can only ever compare against its own generation.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_start`
    pub fn install_if_allowed(&self, generation: u64, session: Arc<dyn ScanSession>) -> bool {
        let previous = {
            let mut state = self.lock();
            if state.tearing_down.is_some() || state.halt_generation >= generation {
                return false;
            }
            state.session.replace(session)
        };
        if let Some(previous) = previous {
            previous.halt();
            std::thread::spawn(move || previous.stop());
        }
        true
    }

    /// Whether a session is installed right now.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_start`
    pub fn is_running(&self) -> bool {
        self.lock().session.is_some()
    }

    /// The installed session, for command paths that need to reach it (torch).
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_torch`
    pub fn current_session(&self) -> Option<Arc<dyn ScanSession>> {
        self.lock().session.as_ref().map(Arc::clone)
    }

    /// Whether `expected` is still the installed session. The no-frames
    /// watchdog checks this before reporting, so a report can never surface
    /// after its session was replaced or stopped.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by the iOS timer
    pub fn is_current(&self, expected: &Arc<dyn ScanSession>) -> bool {
        self.lock()
            .session
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, expected))
    }

    /// The one detach path: raises the barrier, detaches, and — when the caller
    /// named a source — writes the single `scan.stop` line before the teardown
    /// worker starts. A stop with nothing installed only raises the barrier and
    /// returns silently; `on_stopped` runs after a real teardown completes and
    /// only when no newer start has taken over in the meantime.
    ///
    /// Every call also raises the halt barrier, session or not, so a start
    /// still between its claim and its install cannot bring the camera back up
    /// after the app was backgrounded or locked.
    ///
    /// The session is halted under the lock, before this returns: a `scanStop`
    /// that resolved must not be followed by another event, even though the
    /// teardown itself runs asynchronously.
    ///
    /// Never blocks: the caller is the main thread on a resign or the lock path.
    fn stop_with(
        self: &Arc<Self>,
        source: Option<StopSource>,
        on_stopped: impl FnOnce() + Send + 'static,
    ) {
        let detached = {
            let mut state = self.lock();
            // An in-flight preview attach owns its guard until `build_session`
            // unwinds; this barrier makes that build's install fail, and its
            // stop then removes the registry entry and detaches the preview.
            state.halt_generation = state.generation;
            // Nothing was running: a stray stop must stay silent, or a user who
            // never opened the scanner would get a failure card.
            detach_session(&mut state)
        };
        if let Some((session, generation)) = detached {
            if let Some(source) = source {
                crate::log::log_line(&format!(
                    "scan.stop source={} result=ok gen={generation}",
                    source.as_str()
                ));
            }
            self.spawn_teardown(session, generation, on_stopped);
        }
    }

    /// Stops the installed session only if `expected` is still the one there,
    /// silently. The no-frames timer uses this so a late report cannot tear
    /// down a newer session that replaced the one it was watching.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by the iOS timer
    pub fn stop_if_current(self: &Arc<Self>, expected: &Arc<dyn ScanSession>, source: StopSource) {
        let detached = {
            let mut state = self.lock();
            match state.session.as_ref() {
                Some(current) if Arc::ptr_eq(current, expected) => {}
                _ => return,
            }
            state.halt_generation = state.generation;
            detach_session(&mut state)
        };
        if let Some((session, generation)) = detached {
            crate::log::log_line(&format!(
                "scan.stop source={} result=ok gen={generation}",
                source.as_str()
            ));
            self.spawn_teardown(session, generation, || {});
        }
    }

    /// Moves the session out of the lock and tears it down on a worker.
    fn spawn_teardown(
        self: &Arc<Self>,
        session: Arc<dyn ScanSession>,
        generation: u64,
        on_stopped: impl FnOnce() + Send + 'static,
    ) {
        let slot = Arc::clone(self);
        std::thread::spawn(move || {
            session.stop();
            let still_current = {
                let mut state = slot.lock();
                if state.tearing_down == Some(generation) {
                    state.tearing_down = None;
                }
                state.generation == generation
            };
            slot.settled.notify_all();
            if still_current {
                on_stopped();
            }
        });
    }

    /// Stops without reporting anything: the lock, erase and shutdown paths.
    pub fn stop_silently(self: &Arc<Self>, source: StopSource) {
        self.stop_with(Some(source), || {});
    }

    /// The newest start generation, for the device log's `gen=` on a refused
    /// start that never claimed one.
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))] // used by `scan_start`
    pub fn generation(&self) -> u64 {
        self.lock().generation
    }

    fn lock(&self) -> MutexGuard<'_, SlotState> {
        // A poisoned mutex means a teardown panicked; the camera still has to
        // stop next time, so the poison is cleared rather than propagated.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for SessionSlot {
    fn default() -> Self {
        Self::new()
    }
}

static ACTIVE: std::sync::OnceLock<Arc<SessionSlot>> = std::sync::OnceLock::new();
static VAULT_LOCKED: AtomicBool = AtomicBool::new(false);
static LOCK_GEN: AtomicU64 = AtomicU64::new(0);

/// Serializes host tests that touch the process-global scanner lock flag so a
/// concurrent core test cannot race a lock/unlock transition assertion.
#[cfg(test)]
static TEST_SERIAL: Mutex<()> = Mutex::new(());
#[cfg(test)]
thread_local! {
    static TEST_SERIAL_HELD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) struct ScannerTestSerial {
    guard: Option<MutexGuard<'static, ()>>,
    owns_serial: bool,
}

#[cfg(test)]
impl Drop for ScannerTestSerial {
    fn drop(&mut self) {
        if self.owns_serial {
            TEST_SERIAL_HELD.with(|held| held.set(false));
            self.guard = None;
        }
    }
}

#[cfg(test)]
pub(crate) fn test_serial() -> ScannerTestSerial {
    if TEST_SERIAL_HELD.with(|held| held.get()) {
        return ScannerTestSerial {
            guard: None,
            owns_serial: false,
        };
    }
    let guard = TEST_SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    TEST_SERIAL_HELD.with(|held| held.set(true));
    ScannerTestSerial {
        guard: Some(guard),
        owns_serial: true,
    }
}

fn with_test_serial<R>(action: impl FnOnce() -> R) -> R {
    #[cfg(test)]
    {
        let _serial = test_serial();
        action()
    }
    #[cfg(not(test))]
    {
        action()
    }
}

/// Locks scanner starts/torch for a vault lock or invalidation. Callers stop
/// any running session silently as part of the same transition.
pub fn lock_vault() {
    with_test_serial(|| {
        LOCK_GEN.fetch_add(1, Ordering::SeqCst);
        VAULT_LOCKED.store(true, Ordering::SeqCst);
    });
}

/// Clears the scanner lock after a normal unlock or a successful re-login.
pub fn unlock_vault() {
    with_test_serial(|| {
        VAULT_LOCKED.store(false, Ordering::SeqCst);
    });
}

pub fn is_locked() -> bool {
    VAULT_LOCKED.load(Ordering::SeqCst)
}

/// The process-wide slot the commands and safety boundaries share.
pub fn active() -> &'static Arc<SessionSlot> {
    ACTIVE.get_or_init(|| Arc::new(SessionSlot::new()))
}

/// Raised from the start of a preview attach until the session registry owns
/// the preview (or the attach rolls back). Main thread only in production, but
/// atomic so the guard's release is visible to any caller of
/// [`preview_active_on_main`].
static PREVIEW_ATTACHING: AtomicBool = AtomicBool::new(false);

fn preview_attaching() -> bool {
    PREVIEW_ATTACHING.load(Ordering::SeqCst)
}

/// Main-thread guard for the in-flight part of a preview attach. It is raised
/// before any device setup or window-surface clear and lowered on every exit
/// (error, failed start, timeout cleanup, panicked build or hand-off), so the
/// theme bridge never paints over a half-built preview and regains the
/// background as soon as the attach is over.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) struct PreviewAttachGuard {
    raised: bool,
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
impl PreviewAttachGuard {
    pub(crate) fn begin() -> Self {
        let previously = PREVIEW_ATTACHING.swap(true, Ordering::SeqCst);
        debug_assert!(!previously, "overlapping preview attach guards");
        let _ = previously;
        Self { raised: true }
    }

    pub(crate) fn is_raised(&self) -> bool {
        self.raised && preview_attaching()
    }

    /// Runs the window-surface clearing step with the guard already visible to
    /// [`preview_active_on_main`], so a theme repaint can never land between
    /// the guard and the clear.
    pub(crate) fn clear_surfaces<R>(&self, clear: impl FnOnce() -> R) -> R {
        debug_assert!(self.is_raised());
        clear()
    }
}

impl Drop for PreviewAttachGuard {
    fn drop(&mut self) {
        if self.raised {
            PREVIEW_ATTACHING.store(false, Ordering::SeqCst);
        }
    }
}

/// Runs `build` with the preview attach guard raised. The iOS build path and
/// the host tests share this wrapper: the guard is visible before `build` runs
/// and is released on return, error and unwind.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn with_preview_attaching<R>(build: impl FnOnce(&PreviewAttachGuard) -> R) -> R {
    let guard = PreviewAttachGuard::begin();
    build(&guard)
}

/// Whether a scanner preview layer is attached to the main window right now,
/// including an attach that is still being built or cleared on the main
/// thread. Main thread only in production: the iOS preview registry is
/// thread-local and every attach/detach runs on the main thread.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn preview_active_on_main() -> bool {
    preview_attaching() || imp::preview_active_on_main()
}

/// Stops the camera for a boundary that must not report anything to the UI
/// (background, lock, erase, shutdown). Never blocks the caller.
///
/// This is the only silent stop; the slot's only reporting channel is the
/// callback a caller hands to `stop_with`, and this path
/// passes an empty one, so a stop we asked for can never surface as
/// `scan-error`. `source` only labels the device log.
pub fn stop_silently(source: StopSource) {
    active().stop_silently(source);
}

// ---- commands ------------------------------------------------------------

#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "ios")]
use self::ios as imp;

#[cfg(not(target_os = "ios"))]
mod imp {
    /// Host builds carry no capture framework; every command answers as on a
    /// device without a camera, which is also what the UI does with it.
    pub(super) fn capabilities(_app: &tauri::AppHandle) -> (bool, bool) {
        (false, false)
    }

    pub(super) fn start(_app: &tauri::AppHandle) -> bool {
        false
    }

    pub(super) fn set_torch(_on: bool) -> bool {
        false
    }

    pub(super) fn preview_active_on_main() -> bool {
        false
    }
}

/// Scanner support as `(supported, torch)`, matching the Android shell's flat
/// tuple. Read-only and shell-local: it is not part of the shared core contract.
#[tauri::command]
pub fn scan_capabilities(
    app: tauri::AppHandle,
    state: State<'_, CoreState>,
) -> (bool, bool) {
    if state.command_blocked("scan_capabilities") || is_locked() {
        return (false, false);
    }
    imp::capabilities(&app)
}

/// Serializes start attempts: a second `scan_start` waits for the first, then
/// re-reads the slot — already running answers `true`, a failed first attempt
/// is retried by the same call rather than by a third one.
static START_GATE: Mutex<()> = Mutex::new(());

/// Starts the camera. `true` means a session is up (a repeat call while one
/// runs answers `true` again); `false` means the start was refused before its
/// session was installed. Never rejects; an installed session that later fails
/// reports `scan-error` instead. Blocks off the async runtime: camera setup and
/// the bounded teardown wait are not async work.
#[tauri::command]
pub async fn scan_start(app: tauri::AppHandle) -> bool {
    let (blocked, core) = {
        let state = app.state::<CoreState>();
        (
            state.command_blocked("scan_start") || is_locked(),
            state.inner().clone(),
        )
    };
    if blocked {
        return false;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if core.command_blocked("scan_start") || is_locked() {
            return false;
        }
        let _gate = START_GATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if is_locked() {
            return false;
        }
        let started = imp::start(&app);
        if started && is_locked() {
            stop_silently(StopSource::Lock);
            return false;
        }
        started
    })
    .await
    .unwrap_or(false)
}

/// Stops the camera silently: the overlay is going away, so no event follows.
#[tauri::command]
pub fn scan_stop(state: State<'_, CoreState>) {
    if state.command_blocked("scan_stop") {
        return;
    }
    active().stop_silently(StopSource::Ui);
}

/// Torch for the installed session. `false` means no torch, no session, or a
/// failed configuration call.
#[tauri::command]
pub async fn scan_torch(on: bool, app: tauri::AppHandle) -> bool {
    if app.state::<CoreState>().command_blocked("scan_torch") || is_locked() {
        return false;
    }
    tauri::async_runtime::spawn_blocking(move || imp::set_torch(on))
        .await
        .unwrap_or(false)
}

/// Emits only when the decoded set changed: the camera re-reports the same
/// codes on every frame, and the UI must not see that noise. Order inside the
/// frame does not matter for the comparison. Wired to the capture session with
/// the `scan-result` event.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))] // driven by the iOS session
#[derive(Debug, Default)]
pub struct FrameDiff {
    last: Option<Vec<String>>,
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
impl FrameDiff {
    /// Returns the frame's texts when they differ from the previous frame.
    /// The caller emits them as `scan-result`.
    pub fn accept(&mut self, texts: Vec<String>) -> Option<Vec<String>> {
        let mut normalised = texts.clone();
        normalised.sort();
        if self.last.as_deref() == Some(normalised.as_slice()) {
            return None;
        }
        self.last = Some(normalised);
        Some(texts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    struct FakeSession {
        stops: AtomicUsize,
        halts: AtomicUsize,
        /// Which thread ran `halt`, so a test can tell the synchronous caller
        /// apart from the teardown worker.
        halt_thread: Mutex<Option<std::thread::ThreadId>>,
        /// When set, `stop()` blocks until the test releases it. The receiver is
        /// behind a lock so the double satisfies the slot's `Send + Sync`.
        gate: Option<Mutex<mpsc::Receiver<()>>>,
    }

    impl FakeSession {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                stops: AtomicUsize::new(0),
                halts: AtomicUsize::new(0),
                halt_thread: Mutex::new(None),
                gate: None,
            })
        }

        fn gated() -> (Arc<Self>, mpsc::Sender<()>) {
            let (tx, rx) = mpsc::channel();
            (
                Arc::new(Self {
                    stops: AtomicUsize::new(0),
                    halts: AtomicUsize::new(0),
                    halt_thread: Mutex::new(None),
                    gate: Some(Mutex::new(rx)),
                }),
                tx,
            )
        }
    }

    impl ScanSession for FakeSession {
        fn stop(&self) {
            if let Some(gate) = &self.gate {
                let gate = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let _ = gate.recv();
            }
            self.stops.fetch_add(1, Ordering::SeqCst);
        }

        fn halt(&self) {
            *self
                .halt_thread
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                Some(std::thread::current().id());
            self.halts.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn a_stop_halts_the_session_before_the_teardown_finishes() {
        let slot = Arc::new(SessionSlot::new());
        let (session, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));
        slot.stop_with(None, || {});
        // `scanStop` must not be followed by another event: the halt is
        // synchronous even though the teardown runs on a worker.
        assert_eq!(session.halts.load(Ordering::SeqCst), 1);
        assert_eq!(session.stops.load(Ordering::SeqCst), 0);
        // And it ran on the caller, not on the teardown worker.
        assert_eq!(
            *session
                .halt_thread
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            Some(std::thread::current().id())
        );
        release.send(()).unwrap();
        assert!(slot.wait_for_teardown(Duration::from_secs(2)));
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_silent_stop_reports_nothing() {
        let slot = Arc::new(SessionSlot::new());
        let session = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));
        // The slot's only reporting channel is the callback `stop_with`
        // takes, and this path passes an empty one by construction: the
        // background and lock stops can never surface a scan-error.
        slot.stop_silently(StopSource::Background);
        assert_eq!(session.halts.load(Ordering::SeqCst), 1);
        assert!(slot.wait_for_teardown(Duration::from_secs(2)));
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
        assert!(!slot.is_running());
    }

    #[test]
    fn installing_a_new_session_halts_the_previous_one() {
        let slot = Arc::new(SessionSlot::new());
        let first = FakeSession::new();
        let second = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), first.clone()));
        assert!(slot.install_if_allowed(slot.begin_start(), second.clone()));
        assert_eq!(first.halts.load(Ordering::SeqCst), 1);
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(first.stops.load(Ordering::SeqCst), 1);
        assert_eq!(second.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_late_no_frames_stop_leaves_a_newer_session_alone() {
        let slot = Arc::new(SessionSlot::new());
        let first = FakeSession::new();
        let second = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), first.clone()));
        let watched: Arc<dyn ScanSession> = first.clone();
        assert!(slot.install_if_allowed(slot.begin_start(), second.clone()));

        // The timer for the first session fires after the second took over.
        slot.stop_if_current(&watched, StopSource::Timeout);
        assert!(slot.is_running());
        assert_eq!(second.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_halted_status_suppresses_the_no_frames_report() {
        let status = Status::new();
        status.mark_stopped();
        assert!(!status.supervise_no_frames(
            Duration::from_millis(5),
            Duration::from_millis(5)
        ));
        assert!(status.is_stopped());
    }

    #[test]
    fn the_start_window_without_a_frame_reports_no_frames() {
        // The rolling gap is long on purpose: only the start window can fire.
        let status = Status::new();
        assert!(status.supervise_no_frames(Duration::from_millis(10), Duration::from_secs(30)));
    }

    #[test]
    fn a_rolling_gap_after_a_first_frame_reports_no_frames() {
        let status = Status::new();
        status.mark_frame();
        assert!(status.supervise_no_frames(
            Duration::from_millis(5),
            Duration::from_millis(20)
        ));
    }

    #[test]
    fn rolling_frames_keep_the_watchdog_quiet() {
        let status = Arc::new(Status::new());
        status.mark_frame();
        let before = status.last_frame_ms();
        let watched = Arc::clone(&status);
        let watchdog = std::thread::spawn(move || {
            watched.supervise_no_frames(Duration::from_millis(20), Duration::from_millis(200))
        });
        // Six hundred milliseconds of frames at 20 ms intervals: if the rolling
        // refresh were broken, the 200 ms gap would fire mid-loop and the join
        // below would come back `true`.
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(20));
            status.mark_frame();
        }
        assert!(status.last_frame_ms() > before);
        status.mark_stopped();
        assert!(!watchdog.join().unwrap());
    }

    #[test]
    fn a_first_frame_ends_the_start_window_without_a_report() {
        let status = Status::new();
        status.mark_frame();
        status.mark_stopped();
        assert!(!status.supervise_no_frames(
            Duration::from_millis(5),
            Duration::from_millis(200)
        ));
    }

    #[test]
    fn the_no_frames_report_is_claimed_once() {
        let status = Status::new();
        assert!(status.supervise_no_frames(
            Duration::from_millis(5),
            Duration::from_millis(5)
        ));
        assert!(!status.supervise_no_frames(
            Duration::from_millis(5),
            Duration::from_millis(5)
        ));
    }

    #[test]
    fn only_the_installed_session_counts_as_current() {
        let slot = Arc::new(SessionSlot::new());
        let first = FakeSession::new();
        let second = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), first.clone()));
        let watched: Arc<dyn ScanSession> = first.clone();
        assert!(slot.is_current(&watched));
        assert!(slot.install_if_allowed(slot.begin_start(), second.clone()));
        assert!(!slot.is_current(&watched));
    }

    #[test]
    fn a_stop_returns_before_the_teardown_finishes() {
        let slot = Arc::new(SessionSlot::new());
        let (session, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));
        // The gate is still held: stop_with must not wait for it.
        let (tx, rx) = mpsc::channel();
        slot.stop_with(None, move || {
            let _ = tx.send(());
        });
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        assert_eq!(session.stops.load(Ordering::SeqCst), 0);
        // While tearing down, a start must wait and time out.
        assert!(!slot.wait_for_teardown(Duration::from_millis(50)));
        release.send(()).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
        assert!(slot.wait_for_teardown(Duration::from_millis(50)));
    }

    #[test]
    fn a_stop_is_silent_when_nothing_was_running() {
        let slot = Arc::new(SessionSlot::new());
        let called = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&called);
        slot.stop_with(None, move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(called.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_stop_that_a_newer_start_overtook_reports_nothing() {
        let slot = Arc::new(SessionSlot::new());
        let (session, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));
        let called = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&called);
        slot.stop_with(None, move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        // The user returns and a new start claims a generation first.
        let generation = slot.begin_start();
        assert!(generation > 1);
        release.send(()).unwrap();
        // The old teardown finishes, but the failure belongs to nobody.
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(called.load(Ordering::SeqCst), 0);
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn installing_over_a_running_session_stops_the_old_one() {
        let slot = Arc::new(SessionSlot::new());
        let first = FakeSession::new();
        let second = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), first.clone()));
        assert!(slot.install_if_allowed(slot.begin_start(), second.clone()));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(first.stops.load(Ordering::SeqCst), 1);
        assert_eq!(second.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_stop_after_the_start_was_claimed_refuses_the_install() {
        let slot = Arc::new(SessionSlot::new());
        let generation = slot.begin_start();
        // The app backgrounds while the start is still between its claim and
        // its install: the camera must not come back up behind the System UI.
        slot.stop_silently(StopSource::Background);
        let session = FakeSession::new();
        assert!(!slot.install_if_allowed(generation, session.clone()));
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(session.stops.load(Ordering::SeqCst), 0);

        // Returning to the foreground, the UI starts over on a newer
        // generation, which the earlier stop no longer halts.
        let retry = slot.begin_start();
        assert!(slot.wait_for_teardown(Duration::from_millis(50)));
        assert!(slot.install_if_allowed(retry, session.clone()));
    }

    #[test]
    fn a_second_stop_during_a_teardown_does_not_touch_the_in_flight_one() {
        let slot = Arc::new(SessionSlot::new());
        let (session, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));

        let (tx, rx) = mpsc::channel();
        slot.stop_with(None, move || {
            let _ = tx.send(());
        });
        // A second stop arrives while the first teardown is still blocked.
        let (tx2, rx2) = mpsc::channel();
        slot.stop_with(None, move || {
            let _ = tx2.send(());
        });

        // The in-flight marker still names the first stop: a start must keep
        // waiting, and the second stop must not report anything of its own.
        assert!(!slot.wait_for_teardown(Duration::from_millis(50)));
        assert!(rx2.recv_timeout(Duration::from_millis(20)).is_err());

        release.send(()).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        // The original worker cleared its own marker on completion.
        assert!(slot.wait_for_teardown(Duration::from_secs(1)));
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn an_install_is_refused_while_a_teardown_is_in_flight() {
        let slot = Arc::new(SessionSlot::new());
        let (old, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), old.clone()));
        slot.stop_with(None, || {}); // teardown in flight, worker blocked

        // A start that came up during the teardown cannot install: the marker
        // stays single-writer and the camera stays off.
        let generation = slot.begin_start();
        let new = FakeSession::new();
        assert!(!slot.install_if_allowed(generation, new.clone()));
        assert_eq!(new.stops.load(Ordering::SeqCst), 0);

        release.send(()).unwrap();
        assert!(slot.wait_for_teardown(Duration::from_secs(2)));
        // Once the teardown settled, the same generation may install.
        assert!(slot.install_if_allowed(generation, new.clone()));
        assert_eq!(old.stops.load(Ordering::SeqCst), 1);
        assert_eq!(new.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_stop_before_any_start_does_not_block_the_first_start() {
        let slot = Arc::new(SessionSlot::new());
        // The app is backgrounded before the user ever opened the scanner.
        slot.stop_silently(StopSource::Background);
        // `begin_start` must claim a generation above the halt barrier, or the
        // first start would be refused forever after one stray stop.
        let generation = slot.begin_start();
        let session = FakeSession::new();
        assert!(slot.install_if_allowed(generation, session.clone()));
        assert!(slot.wait_for_teardown(Duration::from_millis(50)));
        assert_eq!(session.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_stop_between_the_wait_and_the_install_refuses_the_start() {
        let slot = Arc::new(SessionSlot::new());
        let (old, release) = FakeSession::gated();
        assert!(slot.install_if_allowed(slot.begin_start(), old.clone()));
        slot.stop_with(None, || {});
        // The next start claims a generation and waits out the teardown.
        let generation = slot.begin_start();
        release.send(()).unwrap();
        assert!(slot.wait_for_teardown(Duration::from_secs(2)));

        // The app leaves the foreground in the gap before the install: the
        // camera must not come up behind a backgrounded app.
        slot.stop_silently(StopSource::Background);
        let session = FakeSession::new();
        assert!(!slot.install_if_allowed(generation, session.clone()));
        assert_eq!(session.stops.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_stop_after_the_install_tears_the_session_down() {
        let slot = Arc::new(SessionSlot::new());
        let session = FakeSession::new();
        assert!(slot.install_if_allowed(slot.begin_start(), session.clone()));
        let (tx, rx) = mpsc::channel();
        slot.stop_with(None, move || {
            let _ = tx.send(());
        });
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(session.stops.load(Ordering::SeqCst), 1);
        assert!(slot.wait_for_teardown(Duration::from_secs(1)));
        // The halt barrier must not keep the stop from doing its job.
        assert!(!slot.is_running());
    }

    #[test]
    fn the_same_frame_is_reported_once() {
        let mut diff = FrameDiff::default();
        assert_eq!(
            diff.accept(vec!["kl1a".into()]),
            Some(vec!["kl1a".to_string()])
        );
        assert_eq!(diff.accept(vec!["kl1a".into()]), None);
        // Order inside the frame is noise, not a change.
        assert_eq!(
            diff.accept(vec!["kl1b".into(), "kl1a".into()]),
            Some(vec!["kl1b".to_string(), "kl1a".to_string()])
        );
        assert_eq!(diff.accept(vec!["kl1a".into(), "kl1b".into()]), None);
        // The codes leaving the frame is a change too: the UI times its
        // in-place tracking from the empty frame.
        assert_eq!(diff.accept(Vec::new()), Some(Vec::new()));
        assert_eq!(diff.accept(Vec::new()), None);
    }

    #[test]
    fn lock_vault_unlock_vault_state_and_generation_are_processed() {
        let _serial = test_serial();
        unlock_vault();
        assert!(!is_locked());
        let generation = LOCK_GEN.load(Ordering::SeqCst);
        lock_vault();
        assert!(is_locked());
        assert_eq!(LOCK_GEN.load(Ordering::SeqCst), generation + 1);
        // A second lock is still idempotent on the lock state but advances the
        // generation so an in-flight start sees a newer fence.
        lock_vault();
        assert!(is_locked());
        assert_eq!(LOCK_GEN.load(Ordering::SeqCst), generation + 2);
        unlock_vault();
        assert!(!is_locked());
        assert_eq!(LOCK_GEN.load(Ordering::SeqCst), generation + 2);
        lock_vault();
        assert!(is_locked());
        unlock_vault();
        assert!(!is_locked());
    }

    #[test]
    fn preview_attach_guard_is_visible_as_soon_as_build_starts() {
        let _serial = test_serial();
        assert!(!preview_active_on_main());
        // `build_session` runs inside this wrapper: ThemeBridge logs and
        // repaints query `preview_active_on_main`, which must already be true
        // at the very start of the build, before any surface is cleared.
        let visible_at_start = with_preview_attaching(|_guard| preview_active_on_main());
        assert!(visible_at_start);
        assert!(!preview_active_on_main());
    }

    #[test]
    fn preview_attach_guard_is_released_on_failure_and_unwind() {
        let _serial = test_serial();
        assert!(!preview_active_on_main());
        // A failed build returns through `?`/`Err`; the guard must not linger
        // and keep ThemeBridge from restoring the background.
        let result: Result<(), &'static str> = with_preview_attaching(|guard| {
            guard.clear_surfaces(|| {});
            Err("camera unavailable")
        });
        assert!(result.is_err());
        assert!(!preview_active_on_main());

        // A panicked build unwinds through the same Drop path.
        let panicked = std::panic::catch_unwind(|| {
            with_preview_attaching(|_guard| -> () { panic!("build failed") })
        });
        assert!(panicked.is_err());
        assert!(!preview_active_on_main());
    }

    #[test]
    fn preview_attach_guard_is_raised_before_surfaces_are_cleared() {
        let _serial = test_serial();
        let mut events = Vec::new();
        let result: Result<(), &'static str> = with_preview_attaching(|guard| {
            events.push(("guard", preview_active_on_main()));
            // `insert_preview` clears ancestors, scroll view and under-page
            // background only through this guarded step, as its last action.
            guard.clear_surfaces(|| {
                events.push(("clear", preview_active_on_main()));
            });
            Ok(())
        });
        assert!(result.is_ok());
        assert_eq!(events, vec![("guard", true), ("clear", true)]);
        assert!(!preview_active_on_main());
    }

    /// `ios.rs` only compiles for iOS, so its detach guards are pinned here:
    /// a failed WebView restore must log a fixed warning, and the scroll-view
    /// restore probes both accessors before messaging it (never crash on a
    /// missing selector). Only snapshots that were applied are restored.
    #[test]
    fn detach_preview_restore_guards_draws_background_and_scroll_view() {
        let source = include_str!("scanner/ios.rs");
        let detach = source
            .split("unsafe fn detach_preview")
            .nth(1)
            .expect("detach_preview exists")
            .split("// ---- build, stop, torch")
            .next()
            .expect("detach_preview ends before build section");
        assert!(detach.contains("if !keel_ios_webview_draws_background_set(view, original)"));
        assert!(detach.contains("keel-ios: warning webview drawsBackground restore failed"));
        assert!(detach.contains("respondsToSelector: objc2::sel!(drawsBackground)"));
        assert!(detach.contains("respondsToSelector: objc2::sel!(setDrawsBackground:)"));
        assert!(detach.contains("keel-ios: warning scrollView drawsBackground restore unavailable"));
        assert!(detach.contains("BoolSnapshot::restore_value"));
        assert!(detach.contains("keel_ios_webview_draws_background_set(view, original)"));
        assert!(detach.contains("msg_send![scroll, setDrawsBackground: original]"));
    }
}
