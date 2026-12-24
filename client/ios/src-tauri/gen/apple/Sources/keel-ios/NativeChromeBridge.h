#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Installs the WKWebView script message handler named `keelNativeChrome`
// and the native UIKit navigation/tab bar overlay that mirrors the shared web
// chrome. Safe to call more than once; dispatches to the main thread and
// retries until the main WebView and the shared UI's attach hook exist.
void keel_native_chrome_install_bridge(void);

// Pushes the native badge authority generation and armed state into the page
// (`window.__keelAppBadgeAuthority` + `window.__keelAppBadgeAuthorityChange`).
// Safe to call from any thread; dispatches to the main thread.
void keel_native_app_badge_sync_state(void);

#ifdef __cplusplus
}
#endif
