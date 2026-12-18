#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Installs the WKWebView script message handler named `keelSystemBars`
// (window.webkit.messageHandlers.keelSystemBars.postMessage({ dark })).
// Idempotent; dispatches to the main queue and retries (fast, then slowly)
// until the main window's WKWebView exists; lifecycle code calls it again on
// page load, window focus and foreground activation. Does not add a Tauri
// command or event.
void keel_theme_install_bridge(void);

#ifdef __cplusplus
}
#endif
