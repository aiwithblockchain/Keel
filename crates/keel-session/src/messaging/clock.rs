//! Time source for messaging TTLs and backoff, injectable for tests.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub trait Clock: Send + Sync {
    /// Wall-clock milliseconds since the Unix epoch; used for timestamps.
    fn now_ms(&self) -> u64;
    /// Milliseconds since this clock was created; used for backoff and TTLs,
    /// so a wall-clock jump cannot shorten or extend a wait.
    fn monotonic_ms(&self) -> u64;
}

pub struct SystemClock {
    origin: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or_default()
    }

    fn monotonic_ms(&self) -> u64 {
        u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_clock_reports_both_scales() {
        let clock = SystemClock::new();
        assert!(clock.now_ms() > 1_700_000_000_000);
        assert!(clock.monotonic_ms() < 60_000);
    }
}
