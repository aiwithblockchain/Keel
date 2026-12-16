//! Device log for the shell. There is no logger crate here: on iOS NSLog puts
//! the line in the device log (`log stream --process Keel`), and host builds
//! fall back to stderr. The format is a fixed `%@` with the text passed as an
//! NSString argument, so forwarded text is never a format string: a `%` in a
//! console line cannot read a missing argument or crash the process.

/// Writes one line that the caller has already sanitized (no control
/// characters, bounded length).
#[cfg(target_os = "ios")]
pub(crate) fn log_line(message: &str) {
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
    eprintln!("{message}");
}
