//! Messaging wiring for the iOS shell.
//!
//! The committed `Info.ios.plist` carries `KeelMessagingBaseURL` as the
//! `$(KEEL_MESSAGING_BASE_URL)` placeholder; Xcode expands it from the
//! `.xcconfig` selected by the build configuration (Debug defaults to staging,
//! `https://keel-dev-api.dessage.org`; release uses production), and the shell
//! reads the value back from the app bundle. When the bundle is not stamped,
//! Debug falls back to the simulator's host loopback; release builds fail
//! closed without an https value. Remote plaintext http is rejected by the
//! pre-build rule.

use keel_contracts::error::CommandError;
use keel_session::messaging::http_base_url;

/// Fallback for `KeelMessagingBaseURL` when the bundle is not stamped (host and
/// simulator checks), and the explicit local-loopback override for debugging.
/// It is not the Debug default: Debug builds take the staging https URL from
/// `Debug.xcconfig`. The iOS simulator shares the host loopback, so `wrangler
/// dev` on the default port is reachable without any forwarding.
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub(crate) const DEBUG_MESSAGING_BASE_URL: &str = "http://127.0.0.1:8787";

/// Reads the build-stamped URL from the app bundle. An empty or missing entry
/// reads as "not configured".
#[cfg(target_os = "ios")]
fn bundle_base_url() -> Option<String> {
    use objc2_foundation::{NSBundle, NSString};

    let key = NSString::from_str("KeelMessagingBaseURL");
    let value = NSBundle::mainBundle().objectForInfoDictionaryKey(&key)?;
    let text = value.downcast::<NSString>().ok()?.to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Host builds (checks, tests) have no bundle; the release path then stays
/// unconfigured, exactly like an unstamped iOS release build.
#[cfg(not(target_os = "ios"))]
fn bundle_base_url() -> Option<String> {
    None
}

/// Validated messaging base URL. Release builds accept only `https://`/`wss://`
/// and stay closed unless the plist carries a value; debug builds fall back to
/// the loopback default and additionally allow loopback `http://`. The kernel
/// owns the URL rules; the shell only picks the value and fails closed on
/// rejection.
pub(crate) fn messaging_base_url() -> Result<String, CommandError> {
    let configured = bundle_base_url();
    #[cfg(debug_assertions)]
    let configured = configured.or_else(|| Some(DEBUG_MESSAGING_BASE_URL.to_owned()));
    let Some(url) = configured else {
        crate::core::log_warn("messaging base URL is not configured; messaging stays closed");
        return Err(crate::error::internal());
    };
    match http_base_url(&url, cfg!(debug_assertions)) {
        Ok(url) => Ok(url),
        Err(_) => {
            crate::core::log_warn("messaging base URL is invalid; messaging stays closed");
            Err(crate::error::internal())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_debug_default_is_loopback_http() {
        // Accepted only by debug builds; release must refuse plaintext.
        assert!(http_base_url(DEBUG_MESSAGING_BASE_URL, true).is_ok());
        assert!(http_base_url(DEBUG_MESSAGING_BASE_URL, false).is_err());
    }

    #[test]
    #[cfg(debug_assertions)]
    fn an_unstamped_bundle_falls_back_to_the_debug_default() {
        // The host has no bundle; debug builds still resolve the loopback URL.
        let url = messaging_base_url().expect("debug fallback");
        assert_eq!(url, DEBUG_MESSAGING_BASE_URL);
    }
}
