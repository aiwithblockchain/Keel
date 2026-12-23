//! Device log for the shell. There is no logger crate here: on iOS NSLog puts
//! the line in the device log (`log stream --process Keel`), and host builds
//! fall back to stderr. The format is a fixed `%@` with the text passed as an
//! NSString argument, so forwarded text is never a format string: a `%` in a
//! console line cannot read a missing argument or crash the process.

use std::sync::{Arc, Once};

use keel_session::log::{set_sink, LogSink};

/// Maximum bytes forwarded from one kernel line, matching the shell console
/// channel bound (`commands::shell_log`).
const MAX_KERNEL_LOG_BYTES: usize = 256;

/// Strips control characters and Unicode line separators and truncates on a
/// character boundary, mirroring the console channel's line hygiene. Kernel
/// lines are already redacted and newline-free; this only keeps the
/// `log_line` contract (sanitized, bounded) without adding or rewriting text.
fn sanitize_line(line: &str) -> String {
    let mut cleaned: String = line
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '\u{2028}' && *ch != '\u{2029}')
        .collect();
    let mut end = cleaned.len().min(MAX_KERNEL_LOG_BYTES);
    while !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    cleaned.truncate(end);
    cleaned
}

/// Builds the callback that forwards one already-redacted kernel log line to
/// the shell's device log channel. Kept separate from [`install_kernel_sink`]
/// so tests can install, capture and restore it without consuming the
/// process-wide one-time guard.
pub(crate) fn kernel_sink() -> LogSink {
    Arc::new(|line: &str| {
        let cleaned = sanitize_line(line);
        if !cleaned.is_empty() {
            log_line(&cleaned);
        }
    })
}

/// Installs the shared-kernel log sink once per process, before any kernel
/// service can be built (`CoreState::new` is the single shell entry point).
/// Later calls, including tests constructing more states, are no-ops.
pub(crate) fn install_kernel_sink() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        let _ = set_sink(kernel_sink());
    });
}

/// Writes one line that the caller has already sanitized (no control
/// characters, bounded length).
#[cfg(target_os = "ios")]
pub(crate) fn log_line(message: &str) {
    #[cfg(test)]
    if test_capture::record(message) {
        return;
    }

    use objc2_foundation::NSString;

    unsafe extern "C" {
        fn NSLog(format: *const std::ffi::c_void, ...);
    }

    let format = NSString::from_str("%@");
    let text = NSString::from_str(message);
    // SAFETY: `NSLog` takes an NSString format with one `%@` and exactly one
    // NSString is passed for it.
    unsafe {
        NSLog(
            &*format as *const NSString as *const std::ffi::c_void,
            &*text as *const NSString as *const std::ffi::c_void,
        );
    }
}

/// Host builds (and any non-iOS target) keep the same contract on stderr.
#[cfg(not(target_os = "ios"))]
pub(crate) fn log_line(message: &str) {
    #[cfg(test)]
    if test_capture::record(message) {
        return;
    }
    eprintln!("{message}");
}

/// Test-only, thread-local capture on the existing log channel. Because the
/// kernel invokes the sink synchronously on the writing thread, this observes
/// only the test's own lines and cannot see parallel tests' output.
#[cfg(test)]
mod test_capture {
    use std::cell::RefCell;

    thread_local! {
        static LINES: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
    }

    pub(super) fn record(line: &str) -> bool {
        LINES.with(|lines| match lines.borrow_mut().as_mut() {
            Some(buffer) => {
                buffer.push(line.to_owned());
                true
            }
            None => false,
        })
    }

    pub(super) fn capture<R>(run: impl FnOnce() -> R) -> (R, Vec<String>) {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                LINES.with(|lines| {
                    let _ = lines.borrow_mut().take();
                });
            }
        }

        LINES.with(|lines| *lines.borrow_mut() = Some(Vec::new()));
        let _reset = Reset;
        let value = run();
        let recorded = LINES.with(|lines| lines.borrow_mut().take().unwrap_or_default());
        (value, recorded)
    }
}

/// Test-only capture of lines written through [`log_line`] on the calling
/// thread. Used by other shell modules to assert diagnostics stay redacted.
#[cfg(test)]
pub(crate) fn capture_test_lines<R>(run: impl FnOnce() -> R) -> (R, Vec<String>) {
    test_capture::capture(run)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    /// Serializes shell tests that replace the process-wide kernel sink.
    /// Other test threads' kernel log lines are not captured (the capture is
    /// thread-local) and are unaffected by the short replacement window.
    static LOG_SINK_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        LOG_SINK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct Restore(Option<LogSink>);

    impl Drop for Restore {
        fn drop(&mut self) {
            match self.0.take() {
                Some(sink) => {
                    let _ = keel_session::log::set_sink(sink);
                }
                None => {
                    let _ = keel_session::log::clear_sink();
                }
            }
        }
    }

    /// Consumes the one-time shell guard and installs the real shell sink,
    /// returning a guard that restores whatever was installed before.
    fn install_for_test() -> Restore {
        install_kernel_sink();
        Restore(keel_session::log::set_sink(kernel_sink()))
    }

    #[test]
    fn kernel_sink_receives_formatted_kernel_lines_after_injection() {
        let _serial = serial();
        let _restore = install_for_test();
        let (_, lines) = test_capture::capture(|| {
            keel_session::log::write(format_args!("keel-messaging: probe={}", 7));
            keel_session::log::write(format_args!(
                "{{\"m\":\"fs.guard\",\"site\":\"b3_4_probe\",\"kind\":\"nested_lease\"}}"
            ));
        });
        assert_eq!(
            lines,
            vec![
                "keel-messaging: probe=7".to_owned(),
                "{\"m\":\"fs.guard\",\"site\":\"b3_4_probe\",\"kind\":\"nested_lease\"}"
                    .to_owned(),
            ],
            "the injected sink reaches log_line with each exact kernel line and no added fields"
        );
    }

    #[test]
    fn kernel_sink_sanitizes_control_characters_and_bounds_length() {
        let _serial = serial();
        let _restore = install_for_test();
        let (_, lines) = test_capture::capture(|| {
            keel_session::log::write(format_args!(
                "keel: line\ninjected\r\u{2028}\u{2029}next"
            ));
            keel_session::log::write(format_args!(""));
            keel_session::log::write(format_args!("{}", "€".repeat(200)));
        });
        assert_eq!(lines.len(), 2, "an empty line is not forwarded");
        assert_eq!(
            lines[0], "keel: lineinjectednext",
            "control characters and Unicode line separators cannot break a log line"
        );
        assert!(
            lines[1].len() <= MAX_KERNEL_LOG_BYTES,
            "forwarded lines stay bounded"
        );
        assert_eq!(
            lines[1].len(),
            255,
            "truncation stops on a character boundary below the byte bound"
        );
        assert!(lines[1].chars().all(|ch| ch == '€'));
    }

    #[test]
    fn kernel_sink_forwards_percent_text_verbatim() {
        let _serial = serial();
        let _restore = install_for_test();
        let probe = "[keel-net-diag] context: 100% %@ %n done";
        let (_, lines) = test_capture::capture(|| {
            keel_session::log::write(format_args!("{probe}"));
        });
        assert_eq!(
            lines,
            vec![probe.to_owned()],
            "forwarded text is not reinterpreted as a format string"
        );
    }

    #[test]
    fn duplicate_injection_replaces_and_install_is_idempotent() {
        let _serial = serial();
        let _restore = install_for_test();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_sink = Arc::clone(&seen);
        let replaced = keel_session::log::set_sink(Arc::new(move |line: &str| {
            seen_sink
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(line.to_owned());
        }));
        assert!(
            replaced.is_some(),
            "a duplicate injection returns the previous sink"
        );
        // The one-time shell installer must not replace the current sink again.
        install_kernel_sink();
        keel_session::log::write(format_args!("keel-messaging: idempotent-probe"));
        assert_eq!(
            *seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-messaging: idempotent-probe".to_owned()],
            "install_kernel_sink is a no-op after the first installation"
        );
    }

    #[test]
    fn cleared_sink_falls_back_without_panicking_and_restores() {
        let _serial = serial();
        let _restore = install_for_test();
        assert!(
            keel_session::log::clear_sink().is_some(),
            "clearing removes the injected shell sink"
        );
        let (_, lines) = test_capture::capture(|| {
            keel_session::log::write(format_args!("keel-log-fallback-probe"));
        });
        assert!(
            lines.is_empty(),
            "uninjected writes use the kernel stderr fallback, not the shell channel"
        );
    }

    #[test]
    fn previous_sink_is_returned_and_can_be_restored() {
        let _serial = serial();
        install_kernel_sink();
        let prior = Arc::new(Mutex::new(Vec::<String>::new()));
        let prior_sink = Arc::clone(&prior);
        let before_prior = keel_session::log::set_sink(Arc::new(move |line: &str| {
            prior_sink
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(line.to_owned());
        }));
        let _restore = Restore(before_prior);
        let previous = keel_session::log::set_sink(kernel_sink());
        assert!(previous.is_some(), "shell sink replaces the active sink");
        let (_, lines) = test_capture::capture(|| {
            keel_session::log::write(format_args!("keel-messaging: shell-sink-probe"));
        });
        assert_eq!(lines, vec!["keel-messaging: shell-sink-probe".to_owned()]);

        let previous = previous.expect("previous sink to restore");
        let _ = keel_session::log::set_sink(previous);
        keel_session::log::write(format_args!("keel-messaging: restored-probe"));
        assert_eq!(
            *prior.lock().unwrap_or_else(|poisoned| poisoned.into_inner()),
            vec!["keel-messaging: restored-probe".to_owned()],
            "the replaced sink is called again once restored"
        );
    }
}
