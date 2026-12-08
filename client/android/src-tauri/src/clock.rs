//! Injectable lifecycle clock.
//!
//! The shell reads time only to measure how long the app spent in the
//! background. Routing that read through a trait lets tests step the clock
//! deterministically instead of sleeping, while production keeps using the
//! deep-sleep-aware Android `elapsedRealtime` clock.

use std::sync::Arc;

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use crate::platform::AndroidPlatform;

/// Source of the lifecycle clock, in milliseconds.
pub trait Clock: Send + Sync {
    /// Current lifecycle time, or `None` when the platform clock is
    /// unavailable. This is the only required method so an implementation
    /// cannot silently turn a clock failure into a real `0`.
    fn sample(&self) -> Option<u64>;
}

/// Production clock backed by the Android platform's `elapsedRealtime`.
pub struct PlatformClock {
    platform: Arc<AndroidPlatform>,
}

impl PlatformClock {
    pub fn new(platform: Arc<AndroidPlatform>) -> Self {
        Self { platform }
    }
}

impl Clock for PlatformClock {
    fn sample(&self) -> Option<u64> {
        self.platform.lifecycle_clock_ms().ok()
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
