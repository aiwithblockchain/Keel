#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Installs the WKWebView script message handler named `keelNativeChrome`
// and the native UIKit navigation/tab bar overlay that mirrors the shared web
// chrome. Safe to call more than once; dispatches to the main thread and
// retries until the main WebView and the shared UI's attach hook exist.
void keel_native_chrome_install_bridge(void);

#ifdef __cplusplus
}
#endif
