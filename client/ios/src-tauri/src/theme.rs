//! Native system-bar and window-background bridge installation.
//!
//! C0 keeps the runtime channel free of Tauri commands/events: the shared UI
//! posts `{ dark }` synchronously through the WKWebView script message handler
//! `window.webkit.messageHandlers.keelSystemBars`. The Objective-C bridge
//! (`ThemeBridge.mm`) installs that handler on the main window's WebView and
//! owns the status-bar/window-background work. While the scanner preview is
//! attached it owns the transparent window surfaces, so only the status bar
//! icon style is updated and the scanner's snapshot/restore stays intact.

#[cfg(target_os = "ios")]
mod native {
    extern "C" {
        fn keel_theme_install_bridge();
    }

    pub(super) fn install_bridge() {
        // SAFETY: idempotent native installation; dispatches to the main
        // thread and touches only UIKit/WebKit objects.
        unsafe { keel_theme_install_bridge() }
    }
}

#[cfg(not(target_os = "ios"))]
#[allow(dead_code)]
mod native {
    pub(super) fn install_bridge() {}
}

/// Installs the native WKWebView message handler used by
/// `PlatformAdapter.setSystemBars`. Safe to call more than once; called from
/// setup, page load, window focus and foreground activation, and the native
/// bridge keeps retrying until the main WebView exists.
pub fn install() {
    native::install_bridge();
}

/// Queried by `ThemeBridge.mm` on the main thread while handling a message.
/// The scanner preview registry is main-thread-only thread-local state.
#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn keel_ios_theme_preview_active() -> bool {
    crate::scanner::preview_active_on_main()
}
