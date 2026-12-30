//! Process-wide log sink for the shared kernel crates.
//!
//! All kernel log lines are already redacted at their call sites; a sink
//! receives the exact line (without a trailing newline) and is called without
//! any log lock held. Shells install their platform channel once; desktop and
//! uninjected builds keep the [`eprintln!`] fallback.
//!
//! Registration replaces any previous sink and returns it, so tests and
//! re-initialisation can restore the previous state. A panicking sink is
//! contained and never propagates to the caller; the line falls back to
//! stderr instead.

use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, RwLock};

/// Callback receiving one already-redacted kernel log line, without a newline.
pub type LogSink = Arc<dyn Fn(&str) + Send + Sync + 'static>;

static SINK: RwLock<Option<LogSink>> = RwLock::new(None);

/// Installs or replaces the process-wide log sink. Returns the previous sink.
pub fn set_sink(sink: LogSink) -> Option<LogSink> {
    let mut guard = SINK
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.replace(sink)
}

/// Removes the process-wide log sink, restoring the stderr fallback. Returns
/// the sink that was installed.
pub fn clear_sink() -> Option<LogSink> {
    let mut guard = SINK
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.take()
}

/// Writes one formatted log line to the installed sink, or to stderr when no
/// sink is registered. The sink is cloned under the lock and invoked after
/// the lock is released; a sink panic is caught and falls back to stderr.
pub fn write(args: fmt::Arguments<'_>) {
    let sink = {
        let guard = SINK.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clone()
    };
    match sink {
        Some(sink) => {
            let line = args.to_string();
            if catch_unwind(AssertUnwindSafe(|| sink(line.as_str()))).is_err() {
                eprintln!("{line}");
            }
        }
        None => eprintln!("{args}"),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn duplicate_registration_replaces_and_clear_restores_fallback() {
        let _serial = serial();
        clear_sink();
        let first = Arc::new(Mutex::new(Vec::<String>::new()));
        let first_sink = Arc::clone(&first);
        assert!(
            set_sink(Arc::new(move |line: &str| {
                first_sink
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(line.to_owned());
            }))
            .is_none()
        );
        write(format_args!("keel-log-first"));
        assert_eq!(
            *first
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-first".to_owned()]
        );

        let second = Arc::new(Mutex::new(Vec::<String>::new()));
        let second_sink = Arc::clone(&second);
        assert!(
            set_sink(Arc::new(move |line: &str| {
                second_sink
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(line.to_owned());
            }))
            .is_some()
        );
        write(format_args!("keel-log-second-{}", 2));
        assert_eq!(
            *first
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-first".to_owned()],
            "the replaced sink is no longer called"
        );
        assert_eq!(
            *second
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-second-2".to_owned()],
            "the sink receives the exact formatted line without added fields"
        );

        assert!(clear_sink().is_some());
        write(format_args!("keel-log-fallback"));
        assert_eq!(
            *second
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-second-2".to_owned()],
            "clearing the sink restores the stderr fallback"
        );
    }

    #[test]
    fn callback_reenters_registration_without_holding_the_log_lock() {
        let _serial = serial();
        clear_sink();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink_seen = Arc::clone(&seen);
        set_sink(Arc::new(move |line: &str| {
            // A write lock acquisition here would deadlock if `write` kept its
            // read lock across the callback.
            let _ = clear_sink();
            sink_seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(line.to_owned());
        }));
        write(format_args!("keel-log-reentrant"));
        assert_eq!(
            *seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-reentrant".to_owned()]
        );
        write(format_args!("keel-log-after-reentrant"));
        assert_eq!(
            *seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-log-reentrant".to_owned()]
        );
    }

    #[test]
    fn callback_panic_is_contained() {
        let _serial = serial();
        clear_sink();
        let hits = Arc::new(AtomicUsize::new(0));
        let sink_hits = Arc::clone(&hits);
        set_sink(Arc::new(move |_line: &str| {
            sink_hits.fetch_add(1, Ordering::SeqCst);
            panic!("log sink failure");
        }));
        write(format_args!("keel-log-panicking-sink"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let after = Arc::new(AtomicUsize::new(0));
        let after_sink = Arc::clone(&after);
        set_sink(Arc::new(move |_line: &str| {
            after_sink.fetch_add(1, Ordering::SeqCst);
        }));
        write(format_args!("keel-log-after-panic"));
        assert_eq!(
            after.load(Ordering::SeqCst),
            1,
            "a later sink still works after a panicking callback"
        );
        clear_sink();
    }

    #[test]
    fn concurrent_writes_reach_the_sink() {
        let _serial = serial();
        clear_sink();
        let count = Arc::new(AtomicUsize::new(0));
        let sink_count = Arc::clone(&count);
        set_sink(Arc::new(move |_line: &str| {
            sink_count.fetch_add(1, Ordering::SeqCst);
        }));
        let mut workers = Vec::new();
        for worker in 0..4 {
            workers.push(std::thread::spawn(move || {
                for line in 0..100 {
                    write(format_args!("keel-log-concurrent-{worker}-{line}"));
                }
            }));
        }
        for worker in workers {
            worker.join().expect("log worker");
        }
        assert_eq!(count.load(Ordering::SeqCst), 400);
        clear_sink();
    }
}
