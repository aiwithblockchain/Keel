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

const SCAN_RESULT_EVENT: &str = "scan-result";
const SCAN_ERROR_EVENT: &str = "scan-error";

/// Typed like the contract events the rest of the shell emits; `emit` derives
/// the JSON itself, so no serialization happens here.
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
/// sets this before it closes the barrier, and `begin` reads it under the gate.
static VAULT_LOCKED: AtomicBool = AtomicBool::new(false);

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

/// Lines that must survive as acceptance evidence go to logcat through JNI;
/// stderr alone only reaches logcat when the device enables
/// `log.redirect-stdio`, which the app does not control.
fn logline(level: &str, message: &str) {
    eprintln!("keel: {message}");
    #[cfg(target_os = "android")]
    crate::platform::android::bridge::logcat(level, message);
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
            logline("e", &format!("scan publish worker unavailable: {error}"));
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
        |kind| emit(SCAN_ERROR_EVENT, ScanErrorPayload { kind }),
        settle_error_barrier,
    );
}

fn run_error_job_with(
    job: ErrorJob,
    epoch: &AtomicU64,
    emit_error: impl FnOnce(&'static str),
    settle: impl FnOnce(u64),
) {
    if epoch.load(Ordering::SeqCst) != job.epoch {
        return;
    }
    emit_error(job.kind);
    if epoch.load(Ordering::SeqCst) != job.epoch {
        return;
    }
    settle(job.epoch);
}

/// Closes the barrier for a just-published error, with the same gate-and-epoch
/// protocol as the retry: take the gate, re-check the epoch inside it, close.
fn settle_error_barrier(job_epoch: u64) {
    if retry_settle(&GATE, &ACTIVE, &EPOCH, job_epoch) {
        SETTLE_PENDING.store(false, Ordering::SeqCst);
        return;
    }
    if EPOCH.load(Ordering::SeqCst) != job_epoch {
        return;
    }
    SETTLE_PENDING.store(true, Ordering::SeqCst);
    logline("e", "scan error barrier settle timed out; retry scheduled");
    schedule_retry(job_epoch);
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
/// left over from an earlier stop abandon. `false` means the gate is still
/// busy: the caller answers busy, the barrier stays closed, and a retry takes
/// over the settle.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn begin() -> bool {
    let epoch = EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let Ok(_gate) = await_gate(&GATE, STOP_GATE_TIMEOUT) else {
        SETTLE_PENDING.store(true, Ordering::SeqCst);
        schedule_retry(epoch);
        return false;
    };
    if VAULT_LOCKED.load(Ordering::SeqCst) {
        // Under the gate: if the lock path set the flag first, this sees it;
        // if this start got the gate first, the lock path's end() closes the
        // session right after. Either interleaving leaves no scan behind a
        // lock screen.
        return false;
    }
    SETTLE_PENDING.store(false, Ordering::SeqCst);
    ACTIVE.store(true, Ordering::Release);
    true
}

/// Marks the vault locked. Called by the lock path before it ends the scan.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn lock_vault() {
    VAULT_LOCKED.store(true, Ordering::SeqCst);
}

/// Clears the vault lock; scan may start again.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn unlock_vault() {
    VAULT_LOCKED.store(false, Ordering::SeqCst);
}

/// True when an earlier stop timed out and has not settled yet.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn stop_pending() -> bool {
    SETTLE_PENDING.load(Ordering::SeqCst)
}

/// Closes the barrier without waiting and without the gate, for an error that
/// could not be queued. Only the session the job belongs to is touched: once a
/// newer session has begun this is a no-op, so a stale error can never close
/// the next scan. The pending notice is set under the queue lock — the same
/// lock the worker checks it under — so the wake-up cannot be lost.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn halt_now(job_epoch: u64) {
    if !halt_for_epoch(&ACTIVE, &EPOCH, job_epoch) {
        return;
    }
    SETTLE_PENDING.store(true, Ordering::SeqCst);
    if let Some(shared) = publish_queue() {
        let (lock, cvar) = &**shared;
        let mut state = match lock.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.pending_notify = Some(job_epoch);
        cvar.notify_one();
    }
    // Without a worker the replay cannot happen; the barrier is still closed
    // and the spawn failure was logged, so only the notice is lost.
    schedule_retry(job_epoch);
}

/// Closes the barrier only while `job_epoch` is still the current session.
fn halt_for_epoch(active: &AtomicBool, epoch: &AtomicU64, job_epoch: u64) -> bool {
    if epoch.load(Ordering::SeqCst) != job_epoch {
        return false;
    }
    active.store(false, Ordering::Release);
    true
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
fn lock_gate(gate: &Mutex<()>) -> MutexGuard<'_, ()> {
    match gate.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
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
            logline(
                "e",
                &format!(
                    "scan barrier closed, gate busy for {waited:?} (ACTIVE={active}); \
                     at most one in-flight scan event may still arrive"
                ),
            );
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
            let settled = retry_loop(
                &GATE,
                &ACTIVE,
                &EPOCH,
                epoch,
                STOP_RETRY_DELAY,
                STOP_RETRY_ATTEMPTS,
            );
            if settled {
                SETTLE_PENDING.store(false, Ordering::SeqCst);
                logline("i", "scan stop retry settled after an earlier gate timeout");
            } else {
                logline(
                    "e",
                    &format!(
                        "scan stop retry abandoned (epoch {epoch} superseded or \
                         {STOP_RETRY_ATTEMPTS} attempts exhausted)"
                    ),
                );
            }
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

/// Retries a timed-out settle. False means it gave up — the epoch moved on or
/// the attempts ran out; either way a newer session is left alone.
fn retry_loop(
    gate: &Mutex<()>,
    active: &AtomicBool,
    epoch: &AtomicU64,
    job_epoch: u64,
    delay: Duration,
    attempts: u32,
) -> bool {
    for _ in 0..attempts {
        std::thread::sleep(delay);
        if epoch.load(Ordering::SeqCst) != job_epoch {
            return false;
        }
        if retry_settle(gate, active, epoch, job_epoch) {
            return true;
        }
        if epoch.load(Ordering::SeqCst) != job_epoch {
            return false;
        }
    }
    false
}

/// One retry step: takes the gate, re-checks the epoch *inside* it (a new
/// session may have started while this waited), and only then closes the
/// barrier. Closing without that check would kill the new session.
fn retry_settle(
    gate: &Mutex<()>,
    active: &AtomicBool,
    epoch: &AtomicU64,
    job_epoch: u64,
) -> bool {
    let Ok(_gate) = await_gate(gate, STOP_GATE_TIMEOUT) else {
        return false;
    };
    if epoch.load(Ordering::SeqCst) != job_epoch {
        return false;
    }
    active.store(false, Ordering::Release);
    true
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
/// propagating it. `Err(waited)` reports how long the gate stayed busy.
fn await_gate(gate: &Mutex<()>, timeout: Duration) -> Result<MutexGuard<'_, ()>, Duration> {
    let started = Instant::now();
    loop {
        match gate.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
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

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn emit<T: serde::Serialize + Clone>(event: &'static str, payload: T) {
    publish(&GATE, &ACTIVE, || {
        if let Some(app) = APP.get() {
            let _ = app.emit(event, payload);
        }
    });
}

/// Checks the barrier and runs `publish` in one critical section with
/// [`close_barrier`]. A no-op when the barrier is closed.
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
) {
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
    emit(SCAN_RESULT_EVENT, ScanResultPayload { texts: decoded });
}

// Called by KeelScanner on the main thread when the session fails after a
// successful start.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelScanner_nativeScanError(
    mut env: jni::JNIEnv<'_>,
    _this: jni::objects::JObject<'_>,
    kind: jni::objects::JString<'_>,
) {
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
    // This callback runs on the main thread. Publishing here would take the
    // gate and, with a full event pipe, rebuild the deadlock the stop path
    // just removed. The job carries this session's epoch so a worker that runs
    // it after a new start drops it entirely; the env is not touched after the
    // kind string is read.
    let epoch = EPOCH.load(Ordering::SeqCst);
    route_error(kind, epoch, enqueue_publish, halt_now);
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use super::{
        begin, claim_retry_slot, close_barrier, command_lock, end, halt_for_epoch, is_active,
        publish, push_job, retry_loop, route_error, run_error_job_with, run_publish_worker,
        schedule_retry, wait_for_previous_stop_state, ErrorJob, PublishState, SharedQueue,
        QUEUE_FULL_KIND,
    };

    #[test]
    fn the_event_barrier_toggles_with_begin_and_end() {
        // The barrier is process-global; serialize with the scan commands so a
        // parallel test cannot observe it mid-toggle.
        let _gate = command_lock();
        assert!(begin());
        assert!(is_active());
        assert!(end().is_ok());
        assert!(!is_active());
    }

    #[test]
    fn an_emit_after_end_is_dropped() {
        let gate = Mutex::new(());
        let active = AtomicBool::new(false);
        let mut published = 0;
        publish(&gate, &active, || published += 1);
        assert_eq!(published, 0);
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
            scope.spawn(|| {
                let _gate = gate.lock().unwrap();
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
            scope.spawn(|| {
                let _gate = gate.lock().unwrap();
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

            assert!(retry.join().unwrap(), "the retry settles once the gate frees");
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

        assert!(!retry_loop(&gate, &active, &epoch, 0, Duration::from_millis(1), 3));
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
            scope.spawn(|| {
                let _gate = gate.lock().unwrap();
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
            |kind| order.borrow_mut().push(format!("emit:{kind}")),
            |job_epoch| order.borrow_mut().push(format!("settle:{job_epoch}")),
        );
        assert_eq!(*order.borrow(), vec!["emit:no_frames", "settle:3"]);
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
            |_| emitted += 1,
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
        let active = AtomicBool::new(true);
        let epoch = AtomicU64::new(5);

        assert!(!halt_for_epoch(&active, &epoch, 4));
        assert!(
            active.load(Ordering::Acquire),
            "a halt from an older session must not close the new one",
        );

        assert!(halt_for_epoch(&active, &epoch, 5));
        assert!(!active.load(Ordering::Acquire));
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
    fn a_locked_vault_refuses_a_new_session() {
        // Uses the process-global barrier/gate, like the toggle test.
        let _gate = command_lock();

        super::lock_vault();
        assert!(!begin(), "a start behind a locked vault must refuse");
        assert!(!is_active(), "a refused start must leave the barrier closed");

        super::unlock_vault();
        assert!(begin());
        assert!(is_active());
        assert!(end().is_ok());
    }
}
