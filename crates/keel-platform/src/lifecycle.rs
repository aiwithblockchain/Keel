use std::sync::Arc;

/// A lifecycle transition reported by the platform shell.
///
/// `monotonic_ms` is milliseconds from a platform-selected monotonic clock
/// (Android `elapsedRealtime`); only differences are meaningful.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum LifecycleEvent {
    /// The process started.
    ProcessStarted,
    /// The app became active.
    Foregrounded { monotonic_ms: u64 },
    /// The app left the foreground.
    Backgrounded { monotonic_ms: u64 },
    /// The device screen locked.
    ScreenLocked { monotonic_ms: u64 },
    /// The user locked the app from within the UI. Currently unused: manual lock
    /// goes through the shell's `vault_lock` command, not a lifecycle event.
    /// Retained as reserved; revisit at Phase 4 contract cleanup.
    ManualLock { monotonic_ms: u64 },
}

/// Receives lifecycle events without blocking.
pub trait LifecycleSink: Send + Sync {
    /// Called on the platform's event thread; return immediately and forward
    /// blocking work to an async channel.
    fn on_lifecycle_event(&self, event: LifecycleEvent);
}

/// Source of platform lifecycle events.
pub trait AppLifecycle: Send + Sync {
    /// Installs or clears the sink. Must return quickly.
    fn set_sink(&self, sink: Option<Arc<dyn LifecycleSink>>);
}
