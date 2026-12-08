//! Injectable lifecycle clock.
//!
//! The shell reads time only to measure how long the app spent in the
//! background, so tests can step the clock deterministically instead of
//! sleeping. Production on iOS uses `mach_continuous_time`, which keeps
//! counting while the system is asleep (unlike `mach_absolute_time` and
//! `std::time::Instant`, which are based on the sleep-pausing monotonic
//! clock). `clock_gettime(CLOCK_MONOTONIC)` was not chosen because its
//! sleep semantics on iOS are less explicit than the continuous-time API.
//!
//! A lock-screen interval must still count while the device is suspended, so
//! a sleep-pausing clock would under-count and leave the vault unlocked.

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

/// Source of the lifecycle clock, in milliseconds.
pub trait Clock: Send + Sync {
    /// Current lifecycle time, or `None` when the platform clock is
    /// unavailable. This is the only required method so an implementation
    /// cannot silently turn a clock failure into a real `0`.
    fn sample(&self) -> Option<u64>;
}

/// Production clock: sleep-inclusive monotonic time.
pub struct PlatformClock;

impl PlatformClock {
    pub fn new() -> Self {
        Self
    }
}

impl Default for PlatformClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for PlatformClock {
    fn sample(&self) -> Option<u64> {
        imp::now_ms()
    }
}

/// iOS implementation. Unsafe FFI is confined to this module.
#[cfg(target_os = "ios")]
mod imp {
    /// `mach_timebase_info_data_t`.
    #[repr(C)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    unsafe extern "C" {
        fn mach_continuous_time() -> u64;
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
    }

    /// Sleep-inclusive monotonic milliseconds.
    ///
    /// `mach_continuous_time` is documented to include time spent asleep, so a
    /// background/lock-screen interval that spans device sleep is measured
    /// correctly. Ticks are converted with the platform timebase.
    pub(super) fn now_ms() -> Option<u64> {
        // SAFETY: both calls are plain C functions from libSystem; the
        // timebase pointer is valid for the duration of the call.
        unsafe {
            let mut info = MachTimebaseInfo { numer: 0, denom: 0 };
            if mach_timebase_info(&mut info) != 0 || info.denom == 0 {
                return None;
            }
            let ticks = mach_continuous_time();
            // ticks * numer / denom = nanoseconds; / 1e6 = milliseconds.
            let ns = u128::from(ticks) * u128::from(info.numer) / u128::from(info.denom);
            u64::try_from(ns / 1_000_000).ok()
        }
    }
}

/// Host fallback for unit-test builds; the shell itself only runs on iOS.
#[cfg(not(target_os = "ios"))]
mod imp {
    use std::sync::OnceLock;
    use std::time::Instant;

    pub(super) fn now_ms() -> Option<u64> {
        static START: OnceLock<Instant> = OnceLock::new();
        let elapsed = START.get_or_init(Instant::now).elapsed();
        u64::try_from(elapsed.as_millis()).ok()
    }
}

/// Deterministic clock for tests; advancing it simulates elapsed time.
#[cfg(test)]
pub struct TestClock(AtomicU64);

#[cfg(test)]
impl TestClock {
    pub fn new(start: u64) -> Self {
        Self(AtomicU64::new(start))
    }

    pub fn advance(&self, ms: u64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }

    /// Test-only read; production code must go through [`Clock::sample`].
    pub fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
impl Clock for TestClock {
    fn sample(&self) -> Option<u64> {
        Some(self.now_ms())
    }
}
