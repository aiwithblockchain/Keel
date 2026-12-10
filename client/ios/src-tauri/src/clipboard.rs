//! System clipboard read for the import screen's Paste button.
//!
//! The UI calls this only from an explicit user action. On iOS 16+ the first
//! read can raise the system "Allow Paste" prompt; that is expected for a
//! user-initiated paste.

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
    /// A clear never prompts; the cap only keeps a stuck UI thread from
    /// pinning the worker.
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
}

/// Host builds run the shell's unit tests only; there is no pasteboard.
#[cfg(not(target_os = "ios"))]
mod imp {
    pub(super) fn read_clipboard_text() -> Option<String> {
        None
    }

    pub(super) fn clear_clipboard() {}
}
