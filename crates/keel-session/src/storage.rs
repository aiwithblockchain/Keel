//! Shared storage fence for the three local channels (design v7 §5.1/§5.7).
//!
//! The shell creates one [`StorageGate`] per data directory before
//! `CoreState::new`/`init` and injects it into every service build, so it
//! outlives service generations: a late task from an old service and a new
//! shell erase share the same fence.
//!
//! Two sides:
//!
//! - **Read side** ([`StorageGate::read`]): held by a writer for one file or
//!   database operation. The guard exposes the epoch observed on entry; the
//!   writer re-checks it before committing and abandons the write when it
//!   moved.
//! - **Write side** ([`Lease`]): held by destructive segments (orphan sweep
//!   batches, kernel view-cache clear, shell cache maintenance, the lock hook,
//!   erase deletions) and by the service build itself. The epoch is bumped
//!   only while the write side is held, so an epoch read under the read side
//!   cannot change until that read side is released.
//!
//! Fixed lock order: `erase_ops → maintenance lease → cleanup_ops → message
//! database`. Never take them in the other direction. Inside the lease only
//! read-only vault state probes (`is_unlocked`, `chat_address`) and the
//! non-blocking lock-hook slot registration (its own mutex, never the vault
//! slot lock) are allowed; every other vault operation — credential erasure,
//! keystore writes — completes outside the fence. Lock-hook firing happens
//! after the vault slot lock is released and before the hook takes its
//! lease, so "lease → vault" (probe) and "vault → lease" (hook) never meet.
//!
//! No fairness guarantee: a writer waits only as long as the single operation
//! in flight, because every lease enters before its segment starts (the door
//! is closed for the whole segment). IPC maintenance uses
//! [`StorageGate::maintenance_lease_timeout`] and skips on timeout; only the
//! lock hook and the erase deletion segment wait unbounded.
//!
//! The erase latch refuses every **new** read and lease acquisition with
//! [`GateError::EraseLatched`]. Erase therefore runs its vault steps
//! *before* latching: credential erasure and the lock hook (which takes its
//! own lease to bump the epoch, close the database and clear the kernel temp)
//! complete first. Only then does the caller take its deletion lease and set
//! the latch while holding it. Setting the latch any earlier would make the
//! hook's lease fail with [`GateError::EraseLatched`], silently skip the
//! epoch bump, and lock the eraser out of its own deletion lease afterwards.
//! The latch is cleared after the deletion succeeded, before the lease is
//! released; a failed deletion leaves it set.
//!
//! A thread that already holds the write side must not take either side
//! again, and a thread that entered as a reader cannot upgrade to the write
//! side; the gate detects both and returns [`GateError::NestedLock`] instead
//! of deadlocking. Destructive code that already holds a [`Lease`] uses the
//! `*_locked` variants, which take the token by parameter instead of
//! re-acquiring.

use std::collections::HashMap;
use std::fmt;
use std::marker::PhantomData;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, ThreadId};
use std::time::{Duration, Instant};

/// One fence per data directory; the shell keeps the sole instance in an
/// `Arc` and passes clones of that `Arc` around. A second gate over the same
/// directory would split the epoch and latch — that is a bug, not a use.
///
/// Not `Clone`, so the tree cannot accidentally hand out a second instance.
pub struct StorageGate {
    data_dir: PathBuf,
    state: Mutex<GateState>,
    wake: Condvar,
    /// Only bumped while the write side is held (see [`Lease::bump_epoch`]).
    epoch: AtomicU64,
    /// Set when an erase starts and failed; while set no new storage may be
    /// created (build entrance checks it under the write side).
    erase_latched: AtomicBool,
}

#[derive(Default)]
struct GateState {
    readers: usize,
    /// Read entries per thread, so a reader that tries to upgrade to the write
    /// side on the same thread is refused instead of deadlocking.
    readers_by_thread: HashMap<ThreadId, u32>,
    writer: Option<ThreadId>,
}

/// Why the fence refused an acquisition or a commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateError {
    /// The current thread already holds the write side, or already entered as
    /// a reader (no upgrade).
    NestedLock,
    /// The erase latch is set: no new storage may be created.
    EraseLatched,
    /// The epoch captured when a write began no longer matches
    /// ([`ReadGuard::check_epoch`]): an erase, lock or destructive segment
    /// won the race and the write must be abandoned.
    EpochChanged { expected: u64, actual: u64 },
}

impl fmt::Display for GateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NestedLock => f.write_str("storage fence already held by this thread"),
            Self::EraseLatched => f.write_str("storage erase latched: nothing may be created"),
            Self::EpochChanged { expected, actual } => {
                write!(f, "storage epoch moved from {expected} to {actual}")
            }
        }
    }
}

impl std::error::Error for GateError {}

/// Error surface for guarded writes. The fence refusal stays distinguishable
/// from the wrapped operation's own error, so a caller can tell "abandoned
/// because the epoch moved or the latch is set" apart from a real I/O or
/// database failure (design §5.3②/§5.7).
#[derive(Debug)]
pub enum GuardedError<E> {
    /// The fence refused, or the epoch captured on entry no longer matches.
    Gate(GateError),
    /// The wrapped operation failed on its own.
    Inner(E),
}

impl<E> GuardedError<E> {
    pub fn inner(error: E) -> Self {
        Self::Inner(error)
    }
}

impl<E> From<GateError> for GuardedError<E> {
    fn from(error: GateError) -> Self {
        Self::Gate(error)
    }
}

impl<E: fmt::Display> fmt::Display for GuardedError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Gate(error) => error.fmt(f),
            Self::Inner(error) => error.fmt(f),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for GuardedError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Gate(error) => Some(error),
            Self::Inner(error) => Some(error),
        }
    }
}

impl StorageGate {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            state: Mutex::new(GateState::default()),
            wake: Condvar::new(),
            epoch: AtomicU64::new(0),
            erase_latched: AtomicBool::new(false),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Current epoch. Only meaningful as a stable claim while a
    /// [`ReadGuard`] or [`Lease`] is held: a bare atomic read can change on
    /// the next instruction and must never be used as a commit check. Writers
    /// compare through [`ReadGuard::check_epoch`].
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    /// Epoch comparison for the guarded implementations themselves; not a
    /// public commit check. Callers outside a guarded body must hold a
    /// [`ReadGuard`] and use [`ReadGuard::check_epoch`], which is stable for
    /// as long as the guard lives.
    pub(crate) fn check_epoch(&self, expected: u64) -> Result<u64, GateError> {
        let actual = self.epoch();
        if actual == expected {
            Ok(actual)
        } else {
            Err(GateError::EpochChanged { expected, actual })
        }
    }

    pub fn erase_latched(&self) -> bool {
        self.erase_latched.load(Ordering::SeqCst)
    }

    /// Set before the erase deletion segment starts; while set, every new
    /// read and lease acquisition is refused ([`GateError::EraseLatched`]).
    /// The erase caller holds its lease before setting this. Crate-internal:
    /// destructive flows reach it through [`Lease`].
    pub(crate) fn set_erase_latched(&self) {
        self.erase_latched.store(true, Ordering::SeqCst);
    }

    pub(crate) fn clear_erase_latched(&self) {
        self.erase_latched.store(false, Ordering::SeqCst);
    }

    /// Read side for one file or database operation.
    pub fn read(&self) -> Result<ReadGuard<'_>, GateError> {
        let me = thread::current().id();
        let mut state = self.state();
        loop {
            if self.erase_latched.load(Ordering::SeqCst) {
                return Err(GateError::EraseLatched);
            }
            if state.writer == Some(me) {
                return Err(GateError::NestedLock);
            }
            if state.writer.is_none() {
                state.readers = state.readers.saturating_add(1);
                *state.readers_by_thread.entry(me).or_insert(0) += 1;
                return Ok(ReadGuard {
                    gate: self,
                    epoch: self.epoch.load(Ordering::SeqCst),
                    _not_send: PhantomData,
                });
            }
            state = self.wait(state);
        }
    }

    /// Write side for a destructive segment or a service build. Blocks until
    /// the fence is free.
    ///
    /// No fairness: while this thread waits, a reader that arrives earlier may
    /// still win; the wait is bounded only by the single operation in flight,
    /// because every destructive segment takes the lease *before* it starts.
    /// The lock hook and the erase deletion segment are the only unbounded
    /// callers; IPC maintenance uses [`Self::maintenance_lease_timeout`] and
    /// skips its work on `Ok(None)` (design §5.4).
    pub fn maintenance_lease(self: &Arc<Self>) -> Result<Lease, GateError> {
        let me = thread::current().id();
        let mut state = self.state();
        loop {
            if self.erase_latched.load(Ordering::SeqCst) {
                return Err(GateError::EraseLatched);
            }
            if state.writer == Some(me) || state.readers_by_thread.contains_key(&me) {
                return Err(GateError::NestedLock);
            }
            if state.writer.is_none() && state.readers == 0 {
                state.writer = Some(me);
                return Ok(Lease {
                    gate: Arc::clone(self),
                    _not_send: PhantomData,
                });
            }
            state = self.wait(state);
        }
    }

    /// Bounded variant for exit and fail-closed paths: `Ok(None)` on timeout,
    /// and the caller skips its cleanup (design §5.4/§5.7). Timeout is
    /// expressed **only** as `Ok(None)`: it never enters the command boundary
    /// and is never mapped to a `CommandError`; there is no `TimedOut`
    /// variant to misreport it as "storage broken". The shells own that
    /// policy: a command that cannot get the lease in time (the `cache_clear`
    /// maintenance path) maps `Ok(None)` to `INTERNAL` at its own boundary,
    /// inside the shell, never here.
    pub fn maintenance_lease_timeout(
        self: &Arc<Self>,
        timeout: Duration,
    ) -> Result<Option<Lease>, GateError> {
        let me = thread::current().id();
        let deadline = Instant::now() + timeout;
        let mut state = self.state();
        loop {
            if self.erase_latched.load(Ordering::SeqCst) {
                return Err(GateError::EraseLatched);
            }
            if state.writer == Some(me) || state.readers_by_thread.contains_key(&me) {
                return Err(GateError::NestedLock);
            }
            if state.writer.is_none() && state.readers == 0 {
                state.writer = Some(me);
                return Ok(Some(Lease {
                    gate: Arc::clone(self),
                    _not_send: PhantomData,
                }));
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            let (next, _) = self
                .wake
                .wait_timeout(state, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
    }

    fn state(&self) -> MutexGuard<'_, GateState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn wait<'a>(&self, state: MutexGuard<'a, GateState>) -> MutexGuard<'a, GateState> {
        self.wake
            .wait(state)
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn release_read(&self) {
        let me = thread::current().id();
        let mut state = self.state();
        state.readers = state.readers.saturating_sub(1);
        if let Some(count) = state.readers_by_thread.get_mut(&me) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.readers_by_thread.remove(&me);
            }
        }
        if state.readers == 0 {
            self.wake.notify_all();
        }
    }
}

/// Read-side guard: one file or database operation, with the epoch it began
/// under. Dropping it lets a waiting destructive segment proceed.
///
/// Deliberately `!Send`: a guard may only be dropped on the thread that took
/// it, so the per-thread reader bookkeeping stays accurate and a reader can
/// never carry its entry into a `Lease` on another thread.
pub struct ReadGuard<'a> {
    gate: &'a StorageGate,
    epoch: u64,
    _not_send: PhantomData<*const ()>,
}

impl ReadGuard<'_> {
    /// Epoch captured at acquisition. Compare it again before any commit; a
    /// change means an erase or lock won the race and the write must abandon.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Commit check for writers: `Ok` when the fence epoch still equals
    /// `expected`, otherwise [`GateError::EpochChanged`]. Stable by type:
    /// while this guard is alive the epoch cannot move, so a compiler-visible
    /// guard is the only way to make the comparison meaningful.
    pub fn check_epoch(&self, expected: u64) -> Result<u64, GateError> {
        self.gate.check_epoch(expected)
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        self.gate.release_read();
    }
}

/// Write-side token, deliberately not `Clone` and `!Send`. Holding it proves
/// the caller may run destructive work and bump the epoch; the `*_locked` APIs
/// take it by reference instead of re-acquiring the fence.
///
/// Non-reentrant: while a `Lease` is held on this thread, taking the fence
/// again through any API (`read`, `maintenance_lease`,
/// `maintenance_lease_timeout`) returns [`GateError::NestedLock`], and a
/// thread that entered as a reader cannot upgrade to a lease at all; call the
/// `*_locked` variant with this token instead. Acquisition order is fixed —
/// `erase_ops → maintenance lease → cleanup_ops → message database` — so a
/// caller takes the lease *before* touching `cleanup_ops` work, never after.
/// Inside the lease only read-only vault state probes and the non-blocking
/// lock-hook slot registration are allowed.
pub struct Lease {
    gate: Arc<StorageGate>,
    _not_send: PhantomData<*const ()>,
}

impl Lease {
    pub fn epoch(&self) -> u64 {
        self.gate.epoch.load(Ordering::SeqCst)
    }

    /// Increments the epoch (lock hook and erase). Returns the new value.
    /// Epoch bumps happen only while the write side is held, which `Lease`
    /// itself guarantees.
    pub fn bump_epoch(&self) -> u64 {
        self.gate.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn erase_latched(&self) -> bool {
        self.gate.erase_latched()
    }

    pub fn set_erase_latched(&self) {
        self.gate.set_erase_latched();
    }

    pub fn clear_erase_latched(&self) {
        self.gate.clear_erase_latched();
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.writer = None;
        self.gate.wake.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;

    fn gate() -> Arc<StorageGate> {
        let dir = std::env::temp_dir().join(format!("keel-gate-test-{}", std::process::id()));
        Arc::new(StorageGate::new(dir))
    }

    #[test]
    fn a_thread_holding_the_write_side_cannot_take_either_side_again() {
        let gate = gate();
        let lease = gate.maintenance_lease().expect("lease");
        assert_eq!(gate.read().err(), Some(GateError::NestedLock));
        assert_eq!(gate.maintenance_lease().err(), Some(GateError::NestedLock));
        assert_eq!(
            gate.maintenance_lease_timeout(Duration::from_millis(10))
                .err(),
            Some(GateError::NestedLock)
        );
        drop(lease);
        assert!(gate.read().is_ok());
    }

    #[test]
    fn a_reader_cannot_upgrade_to_the_write_side_on_the_same_thread() {
        let gate = gate();
        let guard = gate.read().expect("read");
        assert_eq!(gate.maintenance_lease().err(), Some(GateError::NestedLock));
        assert_eq!(
            gate.maintenance_lease_timeout(Duration::from_millis(10))
                .err(),
            Some(GateError::NestedLock)
        );
        drop(guard);
        assert!(gate.maintenance_lease().is_ok());
    }

    #[test]
    fn the_write_side_excludes_readers_across_threads() {
        let gate = gate();
        let lease = gate.maintenance_lease().expect("lease");
        let (tx, rx) = mpsc::channel();
        let reader = {
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                let guard = gate.read().expect("read");
                tx.send(guard.epoch()).expect("signal");
            })
        };
        assert!(
            rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "a reader acquired the fence while the write side was held"
        );
        drop(lease);
        assert!(rx.recv_timeout(Duration::from_secs(2)).is_ok());
        reader.join().expect("reader");
    }

    #[test]
    fn the_bounded_lease_reports_none_while_another_thread_reads() {
        let gate = gate();
        let (ready_tx, ready_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let holder = {
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                let _guard = gate.read().expect("read");
                ready_tx.send(()).expect("signal");
                let _ = done_rx.recv();
            })
        };
        ready_rx.recv().expect("reader ready");
        assert!(matches!(
            gate.maintenance_lease_timeout(Duration::from_millis(30)),
            Ok(None)
        ));
        done_tx.send(()).expect("release");
        holder.join().expect("holder");
        assert!(matches!(
            gate.maintenance_lease_timeout(Duration::from_millis(50)),
            Ok(Some(_))
        ));
    }

    #[test]
    fn a_bumped_epoch_rejects_the_stale_value() {
        let gate = gate();
        let stale = gate.epoch();
        let lease = gate.maintenance_lease().expect("lease");
        assert_eq!(lease.bump_epoch(), stale + 1);
        drop(lease);
        let guard = gate.read().expect("read");
        assert_eq!(
            guard.check_epoch(stale),
            Err(GateError::EpochChanged {
                expected: stale,
                actual: stale + 1,
            })
        );
        assert_eq!(guard.check_epoch(stale + 1), Ok(stale + 1));
    }

    #[test]
    fn the_latch_refuses_new_readers_and_writers() {
        let gate = gate();
        gate.set_erase_latched();
        assert_eq!(gate.read().err(), Some(GateError::EraseLatched));
        assert_eq!(
            gate.maintenance_lease().err(),
            Some(GateError::EraseLatched)
        );
        assert_eq!(
            gate.maintenance_lease_timeout(Duration::from_millis(10))
                .err(),
            Some(GateError::EraseLatched)
        );
        gate.clear_erase_latched();
        assert!(gate.read().is_ok());
        assert!(gate.maintenance_lease().is_ok());
    }
}
