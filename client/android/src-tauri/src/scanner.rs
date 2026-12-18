//! Events for the camera scanner.
//!
//! The Kotlin session (`KeelScanner`) owns the camera, the preview surface and
//! the decode loop; it reports back through the `nativeScan*` entry points
//! below and never sends a frame across. This module turns those calls into
//! the `scan-result` / `scan-error` Tauri events the shared UI listens for.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, TryLockError};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const SCAN_RESULT_EVENT: &str = "scan-result";
const SCAN_ERROR_EVENT: &str = "scan-error";

/// Typed like the contract events the rest of the shell emits; tauri derives
/// the JSON itself, so no serialization happens here.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Clone, serde::Serialize)]
struct ScanResultPayload {
    texts: Vec<String>,
}

#[derive(Clone, serde::Serialize)]
struct ScanErrorPayload {
    kind: &'static str,
}

static APP: OnceLock<AppHandle> = OnceLock::new();

/// True between a successful `scan_start` and the start of `scan_stop`.
/// Cleared before the Kotlin teardown runs, so a frame or timeout that loses
/// the race is dropped instead of following a resolved stop.
static ACTIVE: AtomicBool = AtomicBool::new(false);

/// Serializes the barrier check with the publish it guards, so a stop can tell
/// when the one publish already inside it has finished. The barrier itself is
/// *not* gated: `end` closes `ACTIVE` before it ever touches this lock, so a
/// gate that cannot be taken still leaves no way for a new emit to pass.
static GATE: Mutex<()> = Mutex::new(());

// Debug-only re-entrancy tripwire for `GATE`. A `std::sync::Mutex` is not
// reentrant, so a second take from inside the critical section would hang the
// thread (on a device: the main thread, i.e. the app). Debug builds assert
// instead, turning that regression into an immediate panic; release builds
// compile the whole marker away.
#[cfg(debug_assertions)]
thread_local! {
    static IN_GATE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(debug_assertions)]
fn gate_is_held_locally() -> bool {
    IN_GATE.with(|held| held.get())
}

/// Marks the thread as being inside the gate for as long as it lives. Dropping
/// it on unwind keeps the marker correct after a panic.
#[cfg(debug_assertions)]
struct GateReentryGuard(());

#[cfg(debug_assertions)]
impl GateReentryGuard {
    fn enter() -> Self {
        debug_assert!(!gate_is_held_locally(), "GATE re-entered from its own critical section");
        IN_GATE.with(|held| held.set(true));
        Self(())
    }
}

#[cfg(debug_assertions)]
impl Drop for GateReentryGuard {
    fn drop(&mut self) {
        IN_GATE.with(|held| held.set(false));
    }
}

#[cfg(debug_assertions)]
fn assert_gate_not_reentered() {
    debug_assert!(!gate_is_held_locally(), "GATE re-entered from its own critical section");
}

/// The only form in which `GATE` is held. Every acquisition (production and
/// test) goes through [`await_gate`] or [`lock_gate`], which attach the
/// debug-only re-entrancy marker to the lock guard itself; release builds carry
/// no marker or per-lock bookkeeping.
struct GateGuard<'a> {
    #[cfg(debug_assertions)]
    _reentry: GateReentryGuard,
    _gate: MutexGuard<'a, ()>,
}

fn gate_guard(lock: MutexGuard<'_, ()>) -> GateGuard<'_> {
    #[cfg(debug_assertions)]
    let _reentry = GateReentryGuard::enter();
    GateGuard {
        #[cfg(debug_assertions)]
        _reentry,
        _gate: lock,
    }
}

/// The Kotlin session's no-frame window, mirrored here for the event line
/// (`scan.no_frames after_ms=`). Keep equal to `KeelScanner.NO_FRAMES_TIMEOUT_MS`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const NO_FRAMES_MS: u64 = 5000;

/// How long `end` waits for a publish already inside the gate. The only work
/// there is one `app.emit` — normally sub-millisecond; 200 ms is headroom for
/// a busy system while keeping the stop path bounded. On timeout at most that
/// single event can still arrive late; the barrier is already closed.
const STOP_GATE_TIMEOUT: Duration = Duration::from_millis(200);

/// How long a timed-out stop waits before retrying. The timeout root cause is
/// the main thread's pipe being momentarily full; once the main thread is back
/// in its event loop it drains within tens of milliseconds, so a retry from
/// here settles long before a user could ask for anything.
const STOP_RETRY_DELAY: Duration = Duration::from_millis(200);

/// Retries are bounded: a gate that never frees means the shell itself is
/// broken, and an endless worker would only hide that.
const STOP_RETRY_ATTEMPTS: u32 = 5;

/// Session generation. `begin` bumps it; a timed-out stop captures it and its
/// retries abandon as soon as a newer session exists, so a late retry can
/// never close the barrier of the next scan.
static EPOCH: AtomicU64 = AtomicU64::new(0);

/// The vault is locked: no scan may run behind the lock screen. The lock path
/// sets this before it closes the barrier; `begin` reads it under the gate as
/// the guard against a lock racing a start in flight. The authoritative answer
/// is the vault's own state, queried at the `scan_start` boundary.
static VAULT_LOCKED: AtomicBool = AtomicBool::new(false);

/// Bumped by every lock. `scan_start` reads it around its vault query: a lock
/// that lands during the query is detected by the generation moving, so the
/// start fails closed without holding any lock across the (blocking) query.
static LOCK_GEN: AtomicU64 = AtomicU64::new(0);

/// A stop timed out and its in-flight event has not settled. `scan_start`
/// must not bind a new camera over that session.
static SETTLE_PENDING: AtomicBool = AtomicBool::new(false);

/// Only one retry worker at a time.
static RETRYING: AtomicBool = AtomicBool::new(false);

/// One error callback, captured with the session it belongs to. The event and
/// the barrier close are one unit so their order cannot invert: a close that
/// overtook its own event would drop that event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ErrorJob {
    kind: &'static str,
    epoch: u64,
}

/// Small and bounded. Only error/settle jobs live here and the newest one
/// reflects the current session, so a full queue sheds its oldest entry.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const PUBLISH_QUEUE_CAPACITY: usize = 8;

/// Emitted only when the queue could not take an error even after shedding:
/// the UI must still learn that the camera stopped, so the worker re-sends a
/// failure once it can.
const QUEUE_FULL_KIND: &str = "start_failed";

/// The publish queue plus its pending notice, under one mutex. One lock, one
/// predicate, one wait: a notice set while the worker is between its check and
/// its park is impossible to lose.
#[derive(Default)]
struct PublishState {
    queue: VecDeque<ErrorJob>,
    /// Epoch of an error that could not be queued; replayed once the worker can.
    pending_notify: Option<u64>,
}

type SharedQueue = Arc<(Mutex<PublishState>, Condvar)>;

static PUBLISH_QUEUE: OnceLock<Option<SharedQueue>> = OnceLock::new();

// Lines that must survive as acceptance evidence go to logcat through JNI;
// stderr alone only reaches logcat when the device enables
// `log.redirect-stdio`, which the app does not control.
// A frame dropped for a dead session must be silent, so tests assert this
// counter does not move. Thread-local: a parallel test's log cannot touch it.
#[cfg(test)]
thread_local! {
    pub(crate) static LOG_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn logline(level: &str, message: &str) {
    #[cfg(not(target_os = "android"))]
    let _ = level;
    #[cfg(test)]
    LOG_CALLS.with(|calls| calls.set(calls.get() + 1));
    eprintln!("keel: {message}");
    #[cfg(target_os = "android")]
    crate::platform::android::bridge::logcat(level, message);
}

/// One event-vocabulary line. Every device event goes through here so the tag,
/// the level and the channel (JNI `android.util.Log`, tag `keel`) stay in one
/// place; the vocabulary itself is fixed and lives at the call sites.
pub(crate) fn log_event(message: &str) {
    logline("i", message);
}

/// The *attempt* epoch: the value the most recent `begin` bump produced. It is
/// not guaranteed to belong to a live session — a begin refused because the
/// vault is locked still moved the counter. Event lines emitted outside a
/// session call (lock path, stop command) name it as `gen`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn current_epoch() -> u64 {
    EPOCH.load(Ordering::SeqCst)
}

/// The single worker that publishes for main-thread callbacks. Started lazily
/// and lives for the process: it parks on the queue's condvar (no polling) and
/// the Android core has no shutdown hook to join it earlier.
fn publish_queue() -> Option<&'static SharedQueue> {
    PUBLISH_QUEUE.get_or_init(start_publish_worker).as_ref()
}

fn start_publish_worker() -> Option<SharedQueue> {
    let shared: SharedQueue = Arc::new((Mutex::new(PublishState::default()), Condvar::new()));
    let worker = Arc::clone(&shared);
    let spawned = std::thread::Builder::new()
        .name("scan-publish".to_owned())
        .spawn(move || {
            run_publish_worker(&worker, |job| {
                run_error_job(job);
                true
            });
        });
    match spawned {
        Ok(_) => Some(shared),
        Err(error) => {
            logline("e", &format!("publish worker unavailable: {error}"));
            None
        }
    }
}

/// The queue loop. Queue and pending notice live under the same lock, and the
/// wait is a single predicate, so no signal can slip between a check and the
/// park. `handle` returning false stops the loop (tests use it; production
/// never does).
fn run_publish_worker(shared: &SharedQueue, mut handle: impl FnMut(ErrorJob) -> bool) {
    let (lock, cvar) = &**shared;
    loop {
        let job = {
            let mut state = match lock.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            state = match cvar.wait_while(state, |state| {
                state.queue.is_empty() && state.pending_notify.is_none()
            }) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            // Real jobs first, the replayed notice right after, so a stream of
            // fresh errors cannot starve it.
            state.queue.pop_front().or_else(|| {
                state
                    .pending_notify
                    .take()
                    .map(|epoch| ErrorJob {
                        kind: QUEUE_FULL_KIND,
                        epoch,
                    })
            })
        };
        let Some(job) = job else {
            continue;
        };
        if !handle(job) {
            return;
        }
    }
}

/// Queues one error for the worker. False means the queue is unavailable or
/// could not take it even after shedding the oldest entry.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn enqueue_publish(job: ErrorJob) -> bool {
    let Some(shared) = publish_queue() else {
        return false;
    };
    let (lock, cvar) = &**shared;
    let mut state = match lock.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if !push_job(&mut state.queue, job, PUBLISH_QUEUE_CAPACITY) {
        return false;
    }
    cvar.notify_one();
    true
}

/// Drop-oldest enqueue. The `false` arm is unreachable while the capacity is
/// at least one — shedding stops at an empty queue and the push then fits — and
/// is kept as a guard so a future queue change cannot silently lose the notice.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn push_job(queue: &mut VecDeque<ErrorJob>, job: ErrorJob, capacity: usize) -> bool {
    while queue.len() >= capacity {
        if queue.pop_front().is_none() {
            break;
        }
    }
    if queue.len() >= capacity {
        return false;
    }
    queue.push_back(job);
    true
}

/// Routes the main-thread error path: the job is queued for the publish worker
/// with the epoch current at this moment. When it cannot be queued the event is
/// dropped, but the barrier is closed and a failure replay is marked at once —
/// a full queue must never leave the gate open or the UI uninformed.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn route_error(
    kind: &'static str,
    epoch: u64,
    send: impl FnOnce(ErrorJob) -> bool,
    halt: impl FnOnce(u64),
) {
    // 0 is not a session: an error stamped with it is dropped before it reaches
    // the queue or the halt path, so nothing can be published or settled for a
    // session that already ended. A non-zero token still goes through the
    // worker's full epoch comparison.
    if epoch == 0 {
        return;
    }
    if !send(ErrorJob { kind, epoch }) {
        halt(epoch);
    }
}

/// Runs one queued error. Both halves are epoch-guarded: after a new session
/// started, the old error must neither reach the UI nor close the new barrier.
fn run_error_job(job: ErrorJob) {
    run_error_job_with(
        job,
        &EPOCH,
        |kind, job_epoch| {
            let outcome = with_current_epoch(&GATE, &EPOCH, job_epoch, STOP_GATE_TIMEOUT, || {
                if !ACTIVE.load(Ordering::Acquire) {
                    return;
                }
                emit_ungated(SCAN_ERROR_EVENT, ScanErrorPayload { kind });
            });
            if outcome == GateOutcome::Busy {
                logline("w", "scan error dropped: gate busy");
            }
        },
        settle_error_barrier,
    );
}

fn run_error_job_with(
    job: ErrorJob,
    epoch: &AtomicU64,
    emit_error: impl FnOnce(&'static str, u64),
    settle: impl FnOnce(u64),
) {
    if epoch.load(Ordering::SeqCst) != job.epoch {
        return;
    }
    emit_error(job.kind, job.epoch);
    if epoch.load(Ordering::SeqCst) != job.epoch {
        return;
    }
    settle(job.epoch);
}

/// What a gated, epoch-checked action did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GateOutcome {
    Done,
    EpochMoved,
    Busy,
}

/// The one place where an epoch is compared and its action runs in the same
/// GATE critical section. Every epoch-dependent write — barrier close, event
/// publish, pending flag, retry — goes through here, so a check can never be
/// separated from its action by a new `begin`.
fn with_current_epoch(
    gate: &Mutex<()>,
    epoch: &AtomicU64,
    job_epoch: u64,
    wait: Duration,
    act: impl FnOnce(),
) -> GateOutcome {
    match await_gate(gate, wait) {
        Err(_) => GateOutcome::Busy,
        Ok(_gate) => {
            if epoch.load(Ordering::SeqCst) != job_epoch {
                return GateOutcome::EpochMoved;
            }
            // `await_gate` marks the thread as inside GATE for the guard's
            // lifetime; a nested take through `await_gate` or `lock_gate` trips
            // the debug assertion instead of deadlocking.
            act();
            GateOutcome::Done
        }
    }
}

/// Publishes one decoded frame only while its session is the current one. The
/// frame carries the token `begin` handed the Kotlin session, so a frame from
/// a session that stopped long ago — even one reaching JNI after a new start —
/// is dropped here. Waiting is zero: a busy gate just means a stop is
/// settling, and the next frame is ~100 ms away.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn publish_frame_if_current(
    gate: &Mutex<()>,
    active: &AtomicBool,
    epoch: &AtomicU64,
    token: u64,
    publish: impl FnOnce(),
) -> GateOutcome {
    // 0 is not a session: Kotlin clears the token when it accepts a stop, so a
    // frame late enough to see 0 belongs to nothing and never matches the
    // current epoch. Checked before the gate so that frame neither waits nor
    // queues. A non-zero token still takes the full comparison below — 0 only
    // rules out "the session has ended", it cannot tell one epoch of a live
    // session from another. Dropping is silent on purpose: dozens of these
    // arrive per second during teardown.
    if token == 0 {
        return GateOutcome::EpochMoved;
    }
    with_current_epoch(gate, epoch, token, Duration::ZERO, || {
        if active.load(Ordering::Acquire) {
            publish();
        }
    })
}

/// Closes the barrier for a just-published error, with the same gate-and-epoch
/// protocol as the retry: take the gate, re-check the epoch inside it, close.
fn settle_error_barrier(job_epoch: u64) {
    match with_current_epoch(&GATE, &EPOCH, job_epoch, STOP_GATE_TIMEOUT, || {
        ACTIVE.store(false, Ordering::Release);
    }) {
        GateOutcome::Done => SETTLE_PENDING.store(false, Ordering::SeqCst),
        GateOutcome::EpochMoved => {}
        GateOutcome::Busy => {
            // The gate is still busy; the epoch is only comparable outside it,
            // so a moved epoch wins (the new session keeps its barrier).
            if EPOCH.load(Ordering::SeqCst) != job_epoch {
                return;
            }
            SETTLE_PENDING.store(true, Ordering::SeqCst);
            schedule_retry(job_epoch);
        }
    }
}

/// The scan commands must not interleave: a stop has to wait for an in-flight
/// start, otherwise a late bind could revive a session the caller believes is
/// gone.
static COMMAND: Mutex<()> = Mutex::new(());

pub fn attach(app: AppHandle) {
    let _ = APP.set(app);
}

pub(crate) fn command_lock() -> MutexGuard<'static, ()> {
    match COMMAND.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Called before the Kotlin session starts, so its first frame can already
/// publish. Takes the gate so a start cannot reopen the barrier while a stop's
/// final publish is still inside it. Bumping the epoch first makes any retry
/// left over from an earlier stop abandon. `None` means the vault locked or
/// the gate is still busy: the caller answers busy, the barrier stays closed,
/// and a retry takes over the settle. `Some(epoch)` is the session token Kotlin
/// must echo back on every callback.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn begin() -> Option<u64> {
    let epoch = EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let Ok(_gate) = await_gate(&GATE, STOP_GATE_TIMEOUT) else {
        SETTLE_PENDING.store(true, Ordering::SeqCst);
        schedule_retry(epoch);
        return None;
    };
    if VAULT_LOCKED.load(Ordering::SeqCst) {
        // Secondary guard, under the gate: the command layer already refused a
        // locked vault, but a lock that landed while this start was in flight
        // is caught here. If the lock path set the flag first, this sees it;
        // if this start got the gate first, the lock path's end() closes the
        // session right after. Either interleaving leaves no scan behind a
        // lock screen.
        return None;
    }
    SETTLE_PENDING.store(false, Ordering::SeqCst);
    ACTIVE.store(true, Ordering::Release);
    Some(epoch)
}

/// Marks the vault locked. Called by the lock path before it ends the scan.
/// The generation moves first, so a start that queried the vault just before
/// this lock sees the change and fails closed.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn lock_vault() {
    LOCK_GEN.fetch_add(1, Ordering::Release);
    VAULT_LOCKED.store(true, Ordering::SeqCst);
}

/// Clears the vault lock. Optional fast path for unlock commands; the
/// authoritative correction happens at the `scan_start` boundary.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn unlock_vault() {
    VAULT_LOCKED.store(false, Ordering::SeqCst);
}

/// Current lock generation. `scan_start` samples it before its vault query and
/// compares after: a change means a lock landed while the query ran.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn lock_generation() -> u64 {
    LOCK_GEN.load(Ordering::Acquire)
}

/// True when an earlier stop timed out and has not settled yet.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn stop_pending() -> bool {
    SETTLE_PENDING.load(Ordering::SeqCst)
}

/// Closes the barrier for an error that could not be queued, using the same
/// gate-and-epoch protocol as the retry: take the gate, re-check the epoch
/// inside it, close. A stale halt therefore never touches a newer session.
/// This is the only path that can wait, and only on the main thread, for at
/// most [`STOP_GATE_TIMEOUT`], like `end`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn halt_now(job_epoch: u64) {
    halt_now_with(
        &GATE,
        &EPOCH,
        &ACTIVE,
        &SETTLE_PENDING,
        job_epoch,
        |epoch| {
            // The dropped error must still reach the UI: the worker replays one
            // failure. The notice lives under the queue lock, the one the
            // worker checks it under, so the wake-up cannot be lost. Unrelated
            // to whether the settle succeeded, so it is not in either branch.
            if let Some(shared) = publish_queue() {
                let (lock, cvar) = &**shared;
                let mut state = match lock.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                state.pending_notify = Some(epoch);
                cvar.notify_one();
            }
        },
        |epoch| {
            schedule_retry(epoch);
        },
    );
}

fn halt_now_with(
    gate: &Mutex<()>,
    epoch: &AtomicU64,
    active: &AtomicBool,
    pending: &AtomicBool,
    job_epoch: u64,
    notify: impl FnOnce(u64),
    retry: impl FnOnce(u64),
) {
    // `halt_now` with its state injected, so both branches can be driven in a
    // test: a settled halt clears `pending`, a timed-out one marks it and hands
    // the settle to `retry`. `notify` runs in both — the failure still needs to
    // reach the UI — and not at all when the epoch moved.
    let outcome = with_current_epoch(gate, epoch, job_epoch, STOP_GATE_TIMEOUT, || {
        active.store(false, Ordering::Release);
    });
    if outcome == GateOutcome::EpochMoved {
        // Superseded while waiting for the gate: the new session is untouched.
        return;
    }
    if outcome == GateOutcome::Busy && epoch.load(Ordering::SeqCst) != job_epoch {
        return;
    }
    // A settled halt already closed the barrier: the pending flag means "the
    // last stop timed out and has not settled", so leaving it set would make
    // the next start run an extra stop plus its full settle wait.
    // Lock order: `with_current_epoch` has already returned, so GATE is
    // released before the queue lock is taken below. The worker is the mirror
    // image — it drops its queue guard before calling the handler that takes
    // GATE (see `run_publish_worker`) — so the two locks are never held at the
    // same time and cannot form a cycle.
    notify(job_epoch);
    if outcome == GateOutcome::Done {
        pending.store(false, Ordering::SeqCst);
    } else {
        pending.store(true, Ordering::SeqCst);
        retry(job_epoch);
    }
}

/// True when the previous session has settled and a new one may begin. A
/// pending stop re-closes the barrier and waits, bounded, for its one in-flight
/// event; false means "still unsettled" and the start must answer busy.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn wait_for_previous_stop(timeout: Duration) -> bool {
    wait_for_previous_stop_state(&GATE, &ACTIVE, &SETTLE_PENDING, timeout)
}

fn wait_for_previous_stop_state(
    gate: &Mutex<()>,
    active: &AtomicBool,
    pending: &AtomicBool,
    timeout: Duration,
) -> bool {
    if !pending.load(Ordering::SeqCst) {
        return true;
    }
    active.store(false, Ordering::Release);
    match await_gate(gate, timeout) {
        Ok(_gate) => {
            active.store(false, Ordering::Release);
            pending.store(false, Ordering::SeqCst);
            true
        }
        Err(_) => false,
    }
}

/// Takes the gate, recovering a poisoned mutex instead of propagating it: the
/// critical section must not be lost to an unrelated panic in a publish.
#[cfg(test)]
fn lock_gate(gate: &Mutex<()>) -> GateGuard<'_> {
    #[cfg(debug_assertions)]
    assert_gate_not_reentered();
    let guard = match gate.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    gate_guard(guard)
}

/// Called before the Kotlin teardown runs; this is the halt barrier. Closes
/// the barrier first and unconditionally, then waits (bounded) for a publish
/// already inside the gate. `Err(waited)` means the gate stayed busy: the
/// barrier is still down, but one event already in flight may arrive late.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn end() -> Result<(), Duration> {
    let epoch = EPOCH.load(Ordering::SeqCst);
    match close_barrier(&GATE, &ACTIVE, STOP_GATE_TIMEOUT) {
        Ok(()) => {
            SETTLE_PENDING.store(false, Ordering::SeqCst);
            Ok(())
        }
        Err(waited) => {
            SETTLE_PENDING.store(true, Ordering::SeqCst);
            let active = ACTIVE.load(Ordering::Acquire);
            // The caller emits the `scan.stop source=timeout result=gate_timeout`
            // line; this path only schedules the settle.
            schedule_retry(epoch);
            if cfg!(debug_assertions) {
                panic!("scanner: stop gate still held after {waited:?} (ACTIVE={active})");
            }
            Err(waited)
        }
    }
}

/// Starts the single retry worker for a stop that timed out. The worker keeps
/// trying until the gate settles, the attempts run out, or a newer session
/// begins (its epoch no longer matches).
fn schedule_retry(epoch: u64) {
    if !claim_retry_slot(&RETRYING) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("scan-stop-retry".to_owned())
        .spawn(move || {
            let (settled, attempts_used) = retry_loop(
                &GATE,
                &ACTIVE,
                &EPOCH,
                epoch,
                STOP_RETRY_DELAY,
                STOP_RETRY_ATTEMPTS,
            );
            if settled {
                SETTLE_PENDING.store(false, Ordering::SeqCst);
            }
            log_event(&format!(
                "scan.stop_retry result={} attempts={attempts_used} gen={epoch}",
                if settled { "settled" } else { "abandoned" },
            ));
            RETRYING.store(false, Ordering::SeqCst);
        });
    if spawned.is_err() {
        RETRYING.store(false, Ordering::SeqCst);
    }
}

/// Claims the single retry worker slot; false when one is already running.
fn claim_retry_slot(retrying: &AtomicBool) -> bool {
    !retrying.swap(true, Ordering::SeqCst)
}

/// Retries a timed-out settle. `(false, n)` means it gave up after `n`
/// attempts — the epoch moved on or the attempts ran out; either way a newer
/// session is left alone.
fn retry_loop(
    gate: &Mutex<()>,
    active: &AtomicBool,
    epoch: &AtomicU64,
    job_epoch: u64,
    delay: Duration,
    attempts: u32,
) -> (bool, u32) {
    for attempt in 1..=attempts {
        std::thread::sleep(delay);
        match with_current_epoch(gate, epoch, job_epoch, STOP_GATE_TIMEOUT, || {
            active.store(false, Ordering::Release);
        }) {
            GateOutcome::Done => return (true, attempt),
            GateOutcome::EpochMoved => return (false, attempt),
            GateOutcome::Busy => {}
        }
    }
    (false, attempts)
}

/// Closes the barrier before waiting on the gate: a timeout must never leave
/// new emits able to pass their check. Taking the gate afterwards only scopes
/// how long a single in-flight event may still arrive.
fn close_barrier(
    gate: &Mutex<()>,
    active: &AtomicBool,
    timeout: Duration,
) -> Result<(), Duration> {
    active.store(false, Ordering::Release);
    let _gate = await_gate(gate, timeout)?;
    // Idempotent: `begin` may have reopened the barrier between the store
    // above and this lock; close it again.
    active.store(false, Ordering::Release);
    Ok(())
}

/// Takes the gate within a bound, recovering a poisoned mutex instead of
/// propagating it. `Err(waited)` reports how long the gate stayed busy. The
/// returned guard carries the debug-only re-entrancy marker for the whole
/// critical section.
fn await_gate(gate: &Mutex<()>, timeout: Duration) -> Result<GateGuard<'_>, Duration> {
    #[cfg(debug_assertions)]
    assert_gate_not_reentered();
    let started = Instant::now();
    loop {
        match gate.try_lock() {
            Ok(guard) => return Ok(gate_guard(guard)),
            Err(TryLockError::Poisoned(poisoned)) => {
                return Ok(gate_guard(poisoned.into_inner()));
            }
            Err(TryLockError::WouldBlock) => {
                let waited = started.elapsed();
                if waited >= timeout {
                    return Err(waited);
                }
                std::thread::sleep(Duration::from_millis(1).min(timeout - waited));
            }
        }
    }
}

/// Whether a session started under `begin` is still wanted. `scan_start`
/// re-checks this after the camera bound: a lock (which stops the camera and
/// closes the barrier) or a completed error path may have landed meanwhile.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn is_active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

/// Emits without touching the gate or the barrier.
///
/// Callers must already hold `GATE` and have checked `ACTIVE` (and the epoch)
/// inside it — that is the whole point: `GATE` is a plain `Mutex`, so taking it
/// again would deadlock. A path outside the critical section must decide first
/// and then enter the gate; it must not add a second one.
fn emit_ungated<T: serde::Serialize + Clone>(event: &'static str, payload: T) {
    if let Some(app) = APP.get() {
        let _ = app.emit(event, payload);
    }
}

/// Checks the barrier and runs `f` in one critical section with
/// [`close_barrier`]. A no-op when the barrier is closed. Never call this from
/// inside another `GATE` critical section (see [`emit_ungated`]).
#[cfg(test)]
fn publish<F: FnOnce()>(gate: &Mutex<()>, active: &AtomicBool, f: F) {
    let _gate = lock_gate(gate);
    if !active.load(Ordering::Acquire) {
        return;
    }
    f();
}

// Called by KeelScanner on its analysis thread with the texts decoded from one
// frame. Only the texts cross; the frame itself is closed in Kotlin.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelScanner_nativeScanResult(
    mut env: jni::JNIEnv<'_>,
    _this: jni::objects::JObject<'_>,
    texts: jni::objects::JObjectArray<'_>,
    token: jni::sys::jlong,
) {
    // 0 = this callback belongs to no live session (Kotlin clears the token
    // when it accepts a stop), so it is dropped here before the array is even
    // walked. This only rules out "the session has ended"; a non-zero token
    // still goes through the full epoch comparison in
    // `publish_frame_if_current`, which is where the tested policy lives.
    if token == 0 {
        return;
    }
    let length = match env.get_array_length(&texts) {
        Ok(length) if length >= 0 => length as usize,
        _ => {
            // Never return to the JVM with a pending exception.
            let _ = env.exception_clear();
            return;
        }
    };
    let mut decoded = Vec::with_capacity(length);
    for index in 0..length {
        let Ok(item) = env.get_object_array_element(&texts, index as i32) else {
            let _ = env.exception_clear();
            return;
        };
        if item.is_null() {
            continue;
        }
        let js = jni::objects::JString::from(item);
        let Ok(text) = env.get_string(&js) else {
            let _ = env.exception_clear();
            return;
        };
        decoded.push(String::from(text));
    }
    // Analysis thread. The frame carries the token `begin` handed the session,
    // so a frame whose session already stopped — even one that reaches JNI
    // after a new start — is dropped without waiting; the next frame is about
    // 100 ms away, so dropping costs nothing.
    publish_frame_if_current(&GATE, &ACTIVE, &EPOCH, token as u64, move || {
        emit_ungated(SCAN_RESULT_EVENT, ScanResultPayload { texts: decoded });
    });
}

// Called by KeelScanner on the main thread when the session fails after a
// successful start.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelScanner_nativeScanError(
    mut env: jni::JNIEnv<'_>,
    _this: jni::objects::JObject<'_>,
    kind: jni::objects::JString<'_>,
    token: jni::sys::jlong,
) {
    // 0 = no live session: dropped before the kind is read, so nothing can be
    // queued or halted for a session that already ended. As with the frame
    // entry this is only the ended-session rule; `route_error` repeats it and
    // the worker still does the full epoch comparison for a non-zero token.
    if token == 0 {
        return;
    }
    let kind = match env.get_string(&kind) {
        Ok(kind) => String::from(kind),
        Err(_) => {
            // Called on the main thread; a pending exception here would take
            // the UI thread down with it.
            let _ = env.exception_clear();
            return;
        }
    };
    // Only the two contract kinds exist; anything else fails closed to the
    // start failure, which the UI already renders as the retryable card.
    let kind = if kind == "no_frames" { "no_frames" } else { "start_failed" };
    // Event lines name the session by the token it was started with; the
    // vocabulary has no other fields, so nothing else is added here.
    log_event(&format!("scan.error kind={kind} gen={token}"));
    if kind == "no_frames" {
        log_event(&format!("scan.no_frames after_ms={NO_FRAMES_MS} gen={token}"));
    }
    // This callback runs on the main thread. Publishing here would take the
    // gate and, with a full event pipe, rebuild the deadlock the stop path
    // just removed. The job carries the token of the session that reported it,
    // so a queued error from an older session is dropped entirely; the env is
    // not touched after the kind string is read.
    route_error(kind, token as u64, enqueue_publish, halt_now);
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use super::{
        begin, claim_retry_slot, close_barrier, command_lock, end, halt_now_with, is_active, publish,
        publish_frame_if_current, push_job, retry_loop, route_error, run_error_job_with,
        run_publish_worker, schedule_retry, wait_for_previous_stop_state,
        with_current_epoch, ErrorJob, GateOutcome, PublishState, SharedQueue, QUEUE_FULL_KIND,
    };

    #[test]
    fn the_event_barrier_toggles_with_begin_and_end() {
        // The barrier is process-global; serialize with the scan commands so a
        // parallel test cannot observe it mid-toggle.
        let _gate = command_lock();
        assert!(begin().is_some());
        assert!(is_active());
        assert!(end().is_ok());
        assert!(!is_active());
    }

    #[test]
    fn a_publish_after_end_is_dropped() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(false);
        let mut published = 0;
        publish(&gate, &active, || published += 1);
        assert_eq!(published, 0);
    }

    #[test]
    fn an_ungated_emit_does_not_take_the_gate() {
        let _command = command_lock();
        // Hold GATE on the test thread; an emit that took it again would block
        // here forever (Rust mutexes are not reentrant), so a timeout is the
        // red signal. The guard drops on panic, so the worker can finish and a
        // regression fails this test instead of wedging the suite.
        let guard = match super::GATE.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            super::emit_ungated(
                super::SCAN_RESULT_EVENT,
                super::ScanResultPayload { texts: Vec::new() },
            );
            let _ = done_tx.send(());
        });
        let finished = done_rx.recv_timeout(Duration::from_millis(200)).is_ok();
        drop(guard);
        assert!(
            finished,
            "emit_ungated must not take GATE; a reentrant take blocks the emit",
        );
        worker.join().unwrap();
    }

    #[test]
    fn end_waits_for_a_publish_already_inside_the_gate() {
        let gate = Arc::new(Mutex::new(()));
        let active = Arc::new(AtomicBool::new(true));
        let published = Arc::new(AtomicBool::new(false));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (done_tx, done_rx) = mpsc::channel::<Result<(), Duration>>();

        let worker_gate = Arc::clone(&gate);
        let worker_active = Arc::clone(&active);
        let worker_published = Arc::clone(&published);
        let worker = std::thread::spawn(move || {
            publish(&worker_gate, &worker_active, || {
                started_tx.send(()).unwrap();
                let _ = release_rx.recv();
                worker_published.store(true, Ordering::SeqCst);
            });
        });
        started_rx.recv().unwrap();

        let closer_gate = Arc::clone(&gate);
        let closer_active = Arc::clone(&active);
        let closer = std::thread::spawn(move || {
            let result = close_barrier(&closer_gate, &closer_active, Duration::from_secs(5));
            done_tx.send(result).unwrap();
        });

        // The publish holds the gate, so the wait cannot finish. Drop the gate
        // from `publish` and this returns instantly, failing here.
        assert!(
            done_rx.recv_timeout(Duration::from_millis(20)).is_err(),
            "close_barrier must not return while a publish is inside the gate",
        );
        // The waiting does not delay the barrier itself: new emits are already
        // dropped while the stop is still settling.
        assert!(
            !active.load(Ordering::Acquire),
            "the barrier must close before the gate wait",
        );

        release_tx.send(()).unwrap();
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        worker.join().unwrap();
        closer.join().unwrap();

        assert!(published.load(Ordering::SeqCst));
        assert!(!active.load(Ordering::Acquire));
    }

    #[test]
    fn a_gate_timeout_still_closes_the_barrier() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _gate = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            let waited = close_barrier(&gate, &active, Duration::from_millis(20)).unwrap_err();
            assert!(waited >= Duration::from_millis(20));
            assert!(
                !active.load(Ordering::Acquire),
                "a gate timeout must still leave the barrier closed",
            );

            release_tx.send(()).unwrap();
        });

        // Once the gate frees up, the closed barrier still drops a new emit.
        let mut published = 0;
        publish(&gate, &active, || published += 1);
        assert_eq!(published, 0);
    }

    #[test]
    fn a_publish_started_after_end_is_dropped() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        close_barrier(&gate, &active, Duration::from_millis(20)).unwrap();
        let mut published = 0;
        publish(&gate, &active, || published += 1);
        assert_eq!(published, 0);
    }

    #[test]
    fn a_timed_out_stop_retries_until_the_gate_is_released() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(false);
        let epoch = AtomicU64::new(0);
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _gate = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            // A publish is inside the gate, so this stop times out.
            assert!(close_barrier(&gate, &active, Duration::from_millis(5)).is_err());

            let retry =
                scope.spawn(|| retry_loop(&gate, &active, &epoch, 0, Duration::from_millis(10), 20));
            std::thread::sleep(Duration::from_millis(35));
            release_tx.send(()).unwrap();

            let (settled, _) = retry.join().unwrap();
            assert!(settled, "the retry settles once the gate frees");
        });

        assert!(!active.load(Ordering::Acquire));
    }

    #[test]
    fn a_retry_abandons_when_a_new_session_begins() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        // A newer session already bumped the epoch: this retry belongs to the
        // old one and must leave the new barrier alone.
        let epoch = AtomicU64::new(1);

        assert!(!retry_loop(&gate, &active, &epoch, 0, Duration::from_millis(1), 3).0);
        assert!(
            active.load(Ordering::Acquire),
            "a late retry must not close the new session's barrier",
        );
    }

    #[test]
    fn only_one_retry_worker_claims_the_slot() {
        let retrying = AtomicBool::new(false);
        assert!(claim_retry_slot(&retrying));
        assert!(!claim_retry_slot(&retrying));
        retrying.store(false, Ordering::SeqCst);
        assert!(claim_retry_slot(&retrying));
    }

    #[test]
    fn a_timed_out_stop_schedules_a_retry_that_settles() {
        // Touches the process-global state, so it serializes with the scan
        // commands like the toggle test does.
        let _gate = command_lock();
        super::EPOCH.store(7, Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        super::SETTLE_PENDING.store(true, Ordering::SeqCst);

        schedule_retry(7);

        let deadline = Instant::now() + Duration::from_secs(2);
        while super::SETTLE_PENDING.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }

        assert!(
            !super::SETTLE_PENDING.load(Ordering::SeqCst),
            "the scheduled retry must settle the pending stop",
        );
        assert!(!super::ACTIVE.load(Ordering::Acquire));
    }

    #[test]
    fn an_unsettled_stop_keeps_the_next_start_busy() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let pending = AtomicBool::new(true);
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _gate = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            assert!(
                !wait_for_previous_stop_state(&gate, &active, &pending, Duration::from_millis(10)),
                "an unsettled previous stop must keep the start busy",
            );
            assert!(
                !active.load(Ordering::Acquire),
                "busy must leave the barrier closed",
            );
            assert!(pending.load(Ordering::SeqCst));

            release_tx.send(()).unwrap();
        });
    }

    #[test]
    fn a_settled_previous_stop_lets_the_next_start_begin() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let pending = AtomicBool::new(true);

        assert!(wait_for_previous_stop_state(
            &gate,
            &active,
            &pending,
            Duration::from_millis(50),
        ));
        assert!(!pending.load(Ordering::SeqCst));
        assert!(!active.load(Ordering::Acquire));
    }

    #[test]
    fn an_error_is_published_before_the_barrier_closes() {
        use std::cell::RefCell;
        let epoch = AtomicU64::new(3);
        let order = RefCell::new(Vec::new());
        run_error_job_with(
            ErrorJob {
                kind: "no_frames",
                epoch: 3,
            },
            &epoch,
            |kind, _job_epoch| order.borrow_mut().push(format!("emit:{kind}")),
            |job_epoch| order.borrow_mut().push(format!("settle:{job_epoch}")),
        );
        assert_eq!(*order.borrow(), vec!["emit:no_frames", "settle:3"]);
    }

    #[test]
    fn a_stale_error_never_reaches_publish() {
        let epoch = AtomicU64::new(3);
        let active = AtomicBool::new(true);
        let gate = Mutex::new(());
        let mut published = 0;
        let mut settled = 0;
        run_error_job_with(
            ErrorJob {
                kind: "no_frames",
                epoch: 3,
            },
            &epoch,
            |_kind, job_epoch| {
                // A new session begins after the outer check but before the
                // event reaches the gate: B1's window.
                epoch.fetch_add(1, Ordering::SeqCst);
                let outcome = with_current_epoch(&gate, &epoch, job_epoch, Duration::ZERO, || {
                    published += 1;
                });
                assert_eq!(outcome, GateOutcome::EpochMoved);
            },
            |_| settled += 1,
        );
        assert_eq!(published, 0, "a superseded error must not reach the UI");
        assert_eq!(settled, 0, "nor close the new session's barrier");
        assert!(active.load(Ordering::Acquire));
    }

    #[test]
    fn with_current_epoch_skips_act_when_the_epoch_moved() {
        let gate = Mutex::new(());
        let epoch = AtomicU64::new(2);
        let mut acted = 0;

        let outcome = with_current_epoch(&gate, &epoch, 1, Duration::ZERO, || acted += 1);

        assert_eq!(outcome, GateOutcome::EpochMoved);
        assert_eq!(acted, 0, "a stale job must not run its action");
    }

    #[test]
    fn a_frame_from_an_old_session_is_dropped() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let epoch = AtomicU64::new(5);
        let mut published = 0;

        // A frame from session 4 reaches JNI after session 5 began.
        let outcome = publish_frame_if_current(&gate, &active, &epoch, 4, || published += 1);
        assert_eq!(outcome, GateOutcome::EpochMoved);
        assert_eq!(published, 0);

        let outcome = publish_frame_if_current(&gate, &active, &epoch, 5, || published += 1);
        assert_eq!(outcome, GateOutcome::Done);
        assert_eq!(published, 1);
    }

    #[test]
    fn a_frame_publish_never_waits_for_a_busy_gate() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let epoch = AtomicU64::new(5);
        let mut published = 0;
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _guard = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            let outcome = publish_frame_if_current(&gate, &active, &epoch, 5, || published += 1);
            assert_eq!(outcome, GateOutcome::Busy, "a busy gate drops the frame");
            assert_eq!(published, 0);

            release_tx.send(()).unwrap();
        });
    }

    #[test]
    fn a_frame_from_no_session_is_dropped_before_the_gate() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(true);
        let epoch = AtomicU64::new(5);
        let mut published = 0;
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _guard = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            let logs_before = super::LOG_CALLS.with(|calls| calls.get());
            let outcome = publish_frame_if_current(&gate, &active, &epoch, 0, || published += 1);

            // A held gate would answer Busy if the zero check came after the
            // gate; it answers EpochMoved instead only when the drop precedes it.
            assert_eq!(outcome, GateOutcome::EpochMoved, "a dead-session frame never waits");
            assert_eq!(published, 0);
            assert_eq!(
                super::LOG_CALLS.with(|calls| calls.get()),
                logs_before,
                "dropping frame after frame must not log",
            );
            release_tx.send(()).unwrap();
        });
    }

    #[test]
    fn a_zero_token_error_never_reaches_the_queue_or_halt() {
        let mut queued = 0;
        let mut halted = 0;

        route_error(
            "start_failed",
            0,
            |_| {
                queued += 1;
                true
            },
            |_| halted += 1,
        );

        assert_eq!((queued, halted), (0, 0), "token 0 is dropped before send or halt");
    }

    #[test]
    fn a_real_error_job_does_not_reenter_the_gate() {
        // The production path, no injected emit: its act runs inside the GATE
        // critical section, so a gate-taking emit would trip the debug
        // reentrancy assertion (or deadlock in release).
        let _command = command_lock();
        super::EPOCH.store(41, Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        super::SETTLE_PENDING.store(false, Ordering::SeqCst);
        let (done_tx, done_rx) = mpsc::channel::<()>();

        let worker = std::thread::spawn(move || {
            super::run_error_job(ErrorJob {
                kind: "no_frames",
                epoch: 41,
            });
            let _ = done_tx.send(());
        });
        let finished = done_rx.recv_timeout(Duration::from_millis(200)).is_ok();
        super::ACTIVE.store(false, Ordering::Release);
        super::SETTLE_PENDING.store(false, Ordering::SeqCst);
        // Assert before join: in release the debug tripwire is compiled out, so
        // a deadlocked worker would otherwise hang the suite instead of failing
        // at the 200 ms bound.
        assert!(
            finished,
            "run_error_job's act already holds GATE and must not take it again",
        );
        assert!(worker.join().is_ok(), "the worker thread must not panic");
    }

    #[test]
    fn a_real_frame_publish_does_not_reenter_the_gate() {
        // The production combination: publish_frame_if_current's act calls the
        // ungated emitter while the gate is already held.
        let _command = command_lock();
        super::EPOCH.store(42, Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        let (done_tx, done_rx) = mpsc::channel::<()>();

        let worker = std::thread::spawn(move || {
            super::publish_frame_if_current(&super::GATE, &super::ACTIVE, &super::EPOCH, 42, || {
                super::emit_ungated(
                    super::SCAN_RESULT_EVENT,
                    super::ScanResultPayload { texts: Vec::new() },
                );
            });
            let _ = done_tx.send(());
        });
        let finished = done_rx.recv_timeout(Duration::from_millis(200)).is_ok();
        super::ACTIVE.store(false, Ordering::Release);
        // Assert before join so a release-mode regression fails at the 200 ms
        // bound instead of waiting forever on the deadlocked worker.
        assert!(
            finished,
            "a frame publish must emit without taking GATE again",
        );
        assert!(worker.join().is_ok(), "the worker thread must not panic");
    }

    #[test]
    fn a_settled_halt_clears_pending_but_still_notifies() {
        let gate = Mutex::new(());
        let epoch = AtomicU64::new(7);
        let active = AtomicBool::new(true);
        let pending = AtomicBool::new(true);
        let mut notified = None;
        let mut retried = None;

        halt_now_with(
            &gate,
            &epoch,
            &active,
            &pending,
            7,
            |job_epoch| notified = Some(job_epoch),
            |job_epoch| retried = Some(job_epoch),
        );

        assert!(!active.load(Ordering::Acquire), "the barrier is closed");
        assert!(
            !pending.load(Ordering::SeqCst),
            "a settled halt must not leave the stop pending: the next start would pay for it",
        );
        assert_eq!(notified, Some(7), "the UI must still learn the session failed");
        assert_eq!(retried, None);
    }

    #[test]
    fn a_halt_that_cannot_settle_marks_pending_and_retries() {
        let gate = Mutex::new(());
        let epoch = AtomicU64::new(7);
        let active = AtomicBool::new(true);
        let pending = AtomicBool::new(false);
        let mut notified = None;
        let mut retried = None;
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            let gate_ref = &gate;
            scope.spawn(move || {
                let _guard = gate_ref.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            halt_now_with(
                &gate,
                &epoch,
                &active,
                &pending,
                7,
                |job_epoch| notified = Some(job_epoch),
                |job_epoch| retried = Some(job_epoch),
            );
            release_tx.send(()).unwrap();

            assert!(
                active.load(Ordering::Acquire),
                "a halt that never took the gate cannot close the barrier",
            );
            assert!(pending.load(Ordering::SeqCst), "the settle is still owed");
            assert_eq!(notified, Some(7));
            assert_eq!(retried, Some(7), "the retry owns the settle now");
        });
    }

    #[test]
    fn a_settled_halt_leaves_no_pending_stop() {
        // Process-global barrier and flag, like the toggle test. The notify is
        // injected so this cannot start the global publish worker (its replay
        // would settle asynchronously and race the next test).
        let _command = command_lock();
        let epoch = super::EPOCH.load(Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        super::SETTLE_PENDING.store(true, Ordering::SeqCst);
        let mut notified = None;
        let mut retried = None;

        halt_now_with(
            &super::GATE,
            &super::EPOCH,
            &super::ACTIVE,
            &super::SETTLE_PENDING,
            epoch,
            |job_epoch| notified = Some(job_epoch),
            |job_epoch| retried = Some(job_epoch),
        );

        assert!(!super::is_active(), "the barrier is closed");
        assert!(
            !super::stop_pending(),
            "a settled halt must not leave a pending stop: the next scan_start would \
             run an extra bridge::scan_stop and wait out START_SETTLE_TIMEOUT",
        );
        assert_eq!(notified, Some(epoch), "the UI still needs the failure replay");
        assert_eq!(retried, None);
    }

    #[test]
    fn a_busy_halt_marks_the_stop_pending() {
        let _command = command_lock();
        let epoch = super::EPOCH.load(Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        super::SETTLE_PENDING.store(false, Ordering::SeqCst);
        let mut notified = None;
        let mut retried = None;
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _guard = super::GATE.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            halt_now_with(
                &super::GATE,
                &super::EPOCH,
                &super::ACTIVE,
                &super::SETTLE_PENDING,
                epoch,
                |job_epoch| notified = Some(job_epoch),
                |job_epoch| retried = Some(job_epoch),
            );
            release_tx.send(()).unwrap();
        });

        assert!(super::stop_pending(), "the settle is still owed");
        assert!(
            super::is_active(),
            "a halt that never took the gate cannot close the barrier",
        );
        assert_eq!(notified, Some(epoch), "the UI still needs the failure replay");
        assert_eq!(retried, Some(epoch), "the retry owns the settle now");

        super::ACTIVE.store(false, Ordering::Release);
        super::SETTLE_PENDING.store(false, Ordering::SeqCst);
    }

    #[test]
    fn a_busy_halt_schedules_a_retry_that_settles() {
        let _command = command_lock();
        let epoch = super::EPOCH.load(Ordering::SeqCst);
        super::ACTIVE.store(true, Ordering::Release);
        super::SETTLE_PENDING.store(false, Ordering::SeqCst);
        super::RETRYING.store(false, Ordering::SeqCst);
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _guard = super::GATE.lock().unwrap();
                held_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
            held_rx.recv().unwrap();

            // Real retry thread and its global flags; the notify is injected as
            // a no-op because the production one lazily starts the global
            // publish worker, whose replay settles asynchronously and would
            // race the next test. That wiring is covered by the injected
            // notify assertions instead.
            halt_now_with(
                &super::GATE,
                &super::EPOCH,
                &super::ACTIVE,
                &super::SETTLE_PENDING,
                epoch,
                |_| {},
                schedule_retry,
            );
            release_tx.send(()).unwrap();
        });

        assert!(
            super::RETRYING.load(Ordering::SeqCst),
            "the retry worker owns the settle now",
        );

        // Let the retry finish so its flags cannot leak into another test.
        let deadline = Instant::now() + Duration::from_secs(3);
        while super::RETRYING.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!super::RETRYING.load(Ordering::SeqCst), "the retry settled");
        assert!(!super::stop_pending(), "and cleared the pending flag");
        super::ACTIVE.store(false, Ordering::Release);
    }

    #[test]
    fn a_delayed_error_is_dropped_once_a_new_session_begins() {
        let epoch = AtomicU64::new(4);
        let mut emitted = 0;
        let mut settled = 0;
        run_error_job_with(
            ErrorJob {
                kind: "no_frames",
                epoch: 3,
            },
            &epoch,
            |_, _| emitted += 1,
            |_| settled += 1,
        );
        assert_eq!(emitted, 0, "the old session's error must not reach the UI");
        assert_eq!(settled, 0, "the new session's barrier must stay open");
    }

    #[test]
    fn a_full_queue_keeps_the_newest_job() {
        let mut queue = VecDeque::new();
        let first = ErrorJob {
            kind: "no_frames",
            epoch: 1,
        };
        let second = ErrorJob {
            kind: "start_failed",
            epoch: 2,
        };
        let third = ErrorJob {
            kind: "no_frames",
            epoch: 3,
        };
        assert!(push_job(&mut queue, first, 2));
        assert!(push_job(&mut queue, second, 2));
        assert!(push_job(&mut queue, third, 2));
        assert_eq!(queue.len(), 2);
        assert_eq!(queue.front(), Some(&second), "the oldest job is shed");
        assert_eq!(queue.back(), Some(&third), "the newest job is kept");
    }

    #[test]
    fn a_queue_that_cannot_take_a_job_is_reported() {
        // Unreachable with a non-zero capacity; the guard is what keeps a
        // future queue change from silently losing the notice.
        let mut queue = VecDeque::new();
        let job = ErrorJob {
            kind: "start_failed",
            epoch: 1,
        };
        assert!(!push_job(&mut queue, job, 0));
    }

    #[test]
    fn a_job_that_cannot_be_queued_closes_the_barrier() {
        let mut halted_with = None;
        route_error("start_failed", 1, |_| false, |job_epoch| {
            halted_with = Some(job_epoch);
        });
        assert_eq!(
            halted_with,
            Some(1),
            "a dropped error must still close its own session's barrier",
        );
    }

    #[test]
    fn a_stale_halt_leaves_the_new_session_open() {
        // Uses the process-global barrier and gate, like the toggle test.
        let _gate = command_lock();
        super::ACTIVE.store(true, Ordering::Release);
        let stale = super::EPOCH.load(Ordering::SeqCst).wrapping_sub(1);

        super::halt_now(stale);

        assert!(
            super::ACTIVE.load(Ordering::Acquire),
            "a halt from an older session must not close the new one",
        );
        super::ACTIVE.store(false, Ordering::Release);
    }

    #[test]
    fn a_pending_notice_wakes_a_waiting_worker() {
        let shared: SharedQueue = Arc::new((Mutex::new(PublishState::default()), Condvar::new()));
        let (tx, rx) = mpsc::channel::<ErrorJob>();
        let worker_shared = Arc::clone(&shared);
        let worker = std::thread::spawn(move || {
            run_publish_worker(&worker_shared, |job| {
                tx.send(job).unwrap();
                false
            });
        });

        // Signal exactly like `halt_now`: the notice lives in the same state
        // the worker waits on, so it cannot land between a check and the park.
        let (lock, cvar) = &*shared;
        {
            let mut state = lock.lock().unwrap();
            state.pending_notify = Some(9);
            cvar.notify_one();
        }

        let job = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("a parked worker must wake for a pending notice");
        assert_eq!(job.kind, QUEUE_FULL_KIND);
        assert_eq!(job.epoch, 9);
        worker.join().unwrap();
    }

    #[test]
    fn a_first_start_after_unlock_succeeds() {
        // Uses the process-global flag and gate, like the toggle test.
        let _gate = command_lock();

        super::lock_vault();
        assert!(
            begin().is_none(),
            "a start behind a locked vault must refuse"
        );
        assert!(!is_active());

        super::unlock_vault();
        assert!(
            begin().is_some(),
            "the first start after unlock must succeed"
        );
        assert!(is_active());
        assert!(end().is_ok());
    }

    #[test]
    fn a_lock_bumps_the_generation() {
        let _gate = command_lock();
        let before = super::lock_generation();
        super::lock_vault();
        assert_ne!(
            super::lock_generation(),
            before,
            "a lock must move the generation the start boundary compares",
        );
        super::unlock_vault();
    }
}
