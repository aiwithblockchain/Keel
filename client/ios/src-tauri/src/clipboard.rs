//! System clipboard access: the import screen's Paste button, the mnemonic
//! copy timer, and the export page's "clear only if unchanged" timer.
//!
//! Only the explicit Paste read can raise the system "Allow Paste" prompt;
//! the change-count marker and the clears are read-only / write-only
//! operations the system never asks about.

/// Reads the pasteboard as plain text; `None` when there is nothing usable or
/// the platform has no pasteboard.
pub fn read_clipboard_text() -> Option<String> {
    imp::read_clipboard_text()
}

/// Clears the pasteboard after the shared mnemonic copy timer. Best effort:
/// failures are silent because the UI cannot act on them.
pub fn clear_clipboard() {
    imp::clear_clipboard()
}

/// The pasteboard's current change marker (`UIPasteboard.changeCount` as a
/// decimal string on iOS). Read-only, so it never raises the paste prompt.
/// `"0"` means "no trustworthy marker": the host has no pasteboard, or the
/// main-thread block timed out. The UI skips the clear on it, and the shell
/// rejects an empty or `"0"` mark at the `clipboard_clear_if_unchanged`
/// entry — before any change-count compare, without touching the pasteboard.
pub fn clipboard_mark() -> String {
    imp::clipboard_mark()
}

/// Whether `mark` carries enough information to gate a clear. An empty mark
/// or `"0"` is untrusted (host builds, or a timed-out read); a marker taken
/// right after a copy is always at least `1`.
fn mark_is_trustworthy(mark: &str) -> bool {
    !mark.is_empty() && mark != "0"
}

/// Clears the pasteboard only when its change marker still equals `mark`, so
/// the export timer never wipes text the user copied since. Returns whether
/// the pasteboard was cleared; host builds always return `false`. The normal
/// path never passes `"0"`: [`clipboard_mark`] already told the caller to
/// skip, and an empty or `"0"` mark is rejected here outright even when a
/// caller bypasses the UI.
pub fn clipboard_clear_if_unchanged(mark: &str) -> bool {
    if !mark_is_trustworthy(mark) {
        return false;
    }
    imp::clear_if_unchanged(mark)
}

#[cfg(target_os = "ios")]
mod imp {
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2_foundation::NSOperationQueue;
    use objc2_ui_kit::UIPasteboard;

    /// The "Allow Paste" prompt waits for the user, so the read may take a
    /// while; the command runs on a blocking worker, never the UI thread.
    const READ_TIMEOUT: Duration = Duration::from_secs(60);
    /// A clear or a change-count read never prompts; the cap only keeps a
    /// stuck UI thread from pinning the worker.
    const CLEAR_TIMEOUT: Duration = Duration::from_secs(5);

    pub(super) fn read_clipboard_text() -> Option<String> {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton.
            let text = unsafe { UIPasteboard::generalPasteboard().string() };
            let _ = tx.send(text.map(|text| text.to_string()));
        });
        // SAFETY: iOS presents the paste authorization prompt only when the
        // read starts on the main thread; a worker-thread read is refused with
        // PBErrorDomain 13. The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(READ_TIMEOUT).ok().flatten()
    }

    pub(super) fn clear_clipboard() {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton; a `None`
            // string clears the general pasteboard.
            unsafe { UIPasteboard::generalPasteboard().setString(None) };
            let _ = tx.send(());
        });
        // SAFETY: pasteboard access, like the read path, must start on the
        // main thread. The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        let _ = rx.recv_timeout(CLEAR_TIMEOUT);
    }

    /// A blocked main thread times out to `"0"`, the caller's untrusted
    /// marker: the UI skips the clear on it, and the shell entry rejects an
    /// empty or `"0"` mark before this compare ever runs.
    pub(super) fn clipboard_mark() -> String {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton; reading
            // `changeCount` is a plain property read and never prompts.
            let mark = unsafe { UIPasteboard::generalPasteboard().changeCount() };
            let _ = tx.send(mark.to_string());
        });
        // SAFETY: pasteboard access must start on the main thread, as above.
        // The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(CLEAR_TIMEOUT)
            .unwrap_or_else(|_| "0".to_owned())
    }

    /// The normal path never passes `"0"`: the caller already skipped it.
    pub(super) fn clear_if_unchanged(mark: &str) -> bool {
        let expected = mark.to_owned();
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // The pasteboard is a process-wide singleton; the compare and the
            // clear share one main-thread access, so nothing can change the
            // pasteboard in between.
            let pasteboard = UIPasteboard::generalPasteboard();
            // SAFETY: the pasteboard is a process-wide singleton.
            let unchanged = unsafe { pasteboard.changeCount() }.to_string() == expected;
            if unchanged {
                unsafe { pasteboard.setString(None) };
            }
            let _ = tx.send(unchanged);
        });
        // SAFETY: pasteboard access must start on the main thread, as above.
        // The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(CLEAR_TIMEOUT).unwrap_or(false)
    }
}

/// Host builds run the shell's unit tests only; there is no pasteboard.
#[cfg(not(target_os = "ios"))]
mod imp {
    pub(super) fn read_clipboard_text() -> Option<String> {
        None
    }

    pub(super) fn clear_clipboard() {}

    pub(super) fn clipboard_mark() -> String {
        "0".to_owned()
    }

    pub(super) fn clear_if_unchanged(_mark: &str) -> bool {
        false
    }
}

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;

    /// The host has no pasteboard: the marker is a constant and the
    /// conditional clear never claims a clear.
    #[test]
    fn a_host_build_has_no_clipboard_marker() {
        assert_eq!(clipboard_mark(), "0");
    }

    #[test]
    fn a_host_build_never_clears_the_clipboard() {
        assert!(!clipboard_clear_if_unchanged("0"));
    }

    #[test]
    fn only_a_nonzero_marker_is_trustworthy() {
        assert!(!mark_is_trustworthy(""));
        assert!(!mark_is_trustworthy("0"));
        assert!(mark_is_trustworthy("1"));
        assert!(mark_is_trustworthy("7"));
    }

    #[test]
    fn an_untrusted_marker_is_rejected_before_the_pasteboard() {
        assert!(!clipboard_clear_if_unchanged(""));
        assert!(!clipboard_clear_if_unchanged("0"));
    }
}
