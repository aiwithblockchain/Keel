//! Native iOS navigation/tab bar installation.
//!
//! Mirrors the shared UI's chrome state onto real UINavigationBar/UITabBar
//! views (system Liquid Glass on iOS 26+) through the Objective-C bridge
//! `NativeChromeBridge.mm`. The web side remains the source of truth and
//! fails back to its own chrome whenever the handler is absent.

#[cfg(target_os = "ios")]
mod native {
    extern "C" {
        fn keel_native_chrome_install_bridge();
    }

    pub(super) fn install_bridge() {
        // SAFETY: idempotent native installation; dispatches to the main
        // thread and touches only UIKit/WebKit objects.
        unsafe { keel_native_chrome_install_bridge() }
    }
}

#[cfg(not(target_os = "ios"))]
#[allow(dead_code)]
mod native {
    pub(super) fn install_bridge() {}
}

/// Installs the native chrome handler and overlay. Safe to call more than
/// once; called from the same lifecycle hooks as the theme bridge so a
/// reload or late-attached WebView re-syncs.
pub fn install() {
    native::install_bridge();
}
