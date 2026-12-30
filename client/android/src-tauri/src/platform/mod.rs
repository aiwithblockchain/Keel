#[cfg(target_os = "android")]
pub(crate) mod android;
#[cfg(not(target_os = "android"))]
mod stub;

use sha2::Digest as _;

#[cfg(target_os = "android")]
pub use android::AndroidPlatform;
#[cfg(not(target_os = "android"))]
pub use stub::AndroidPlatform;

/// Shell-side mirror of the contracts `PermissionState` (which the contracts
/// crate does not model). The command layer serializes it as a JSON array
/// because this crate has no direct serde dependency; the TS adapter rebuilds
/// the object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionInfo {
    pub kind: String,
    pub status: String,
    pub supported: bool,
    pub can_request: bool,
}

impl PermissionInfo {
    pub fn into_tuple(self) -> (String, String, bool, bool) {
        (self.kind, self.status, self.supported, self.can_request)
    }

    /// Every kind the shell does not expose reports unsupported so the UI
    /// hides its row; the request path echoes the same shape.
    pub fn unsupported(kind: &str) -> Self {
        Self {
            kind: kind.to_string(),
            status: "unknown".to_string(),
            supported: false,
            can_request: false,
        }
    }
}

/// Runtime permissions the Android shell can read and request: notifications,
/// microphone and camera. Photos go through the system picker without a
/// runtime permission, so they no longer occupy a permission row; network is a
/// UI-only open-settings row rather than a runtime permission. faceId and
/// cellularData remain unsupported (the contract enum is retained).
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimePermission {
    Notifications,
    Microphone,
    Camera,
}

/// Maps a contract permission kind onto a shell-supported runtime permission.
/// Unknown kinds stay unsupported instead of being guessed.
#[cfg(any(target_os = "android", test))]
pub(crate) fn runtime_permission(kind: &str) -> Option<RuntimePermission> {
    match kind {
        "notifications" => Some(RuntimePermission::Notifications),
        "microphone" => Some(RuntimePermission::Microphone),
        "camera" => Some(RuntimePermission::Camera),
        _ => None,
    }
}

#[cfg(target_os = "android")]
pub fn refresh_token_load(
) -> Result<Option<zeroize::Zeroizing<String>>, keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_load()
}

/// Opaque change marker for clipboard text. No text (or empty text) has no
/// marker, so an empty mark can never authorize a clear.
pub(crate) fn clipboard_mark_of(text: Option<&str>) -> String {
    match text {
        None => String::new(),
        Some(text) if text.is_empty() => String::new(),
        Some(text) => hex::encode(sha2::Sha256::digest(text.as_bytes())),
    }
}

/// Splits the Kotlin `"supported|torch"` encoding returned by the scan
/// capability bridge. Anything that does not parse reports no support.
///
/// Its only production caller lives in the Android platform module, so the
/// host build (where that module is not compiled) keeps it for the test only.
#[cfg(any(target_os = "android", test))]
pub(crate) fn parse_capabilities(raw: &str) -> (bool, bool) {
    let mut parts = raw.split('|');
    let supported = parts.next() == Some("1");
    let torch = parts.next() == Some("1");
    (supported, torch)
}

/// Maps a raw runtime-permission status onto the TS-facing `PermissionState`.
/// The shell's internal `timedOut` sentinel fails closed to `unknown` so the
/// new status never crosses the contract boundary.
#[cfg(any(target_os = "android", test))]
pub(crate) fn contract_permission_status(status: String, can_request: bool) -> (String, bool) {
    if status == "timedOut" {
        ("unknown".to_string(), false)
    } else {
        (status, can_request)
    }
}

/// Cleans a caller-supplied image file name before it reaches MediaStore.
///
/// Only the base name is kept; every character outside ASCII alphanumerics,
/// `.`, `_` and `-` becomes `_`; leading/trailing punctuation is trimmed; a
/// single `.png` suffix is enforced and the stem is capped at 64 characters.
/// Nothing usable falls back to `keel-qr.png`.
pub(crate) fn sanitize_image_file_name(raw: &str) -> String {
    const FALLBACK: &str = "keel-qr.png";
    const MAX_STEM: usize = 64;
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            cleaned.push(ch);
        } else {
            cleaned.push('_');
        }
    }
    let trimmed = cleaned.trim_matches(|ch| ch == '.' || ch == '_' || ch == '-');
    let stem = if trimmed.len() >= 4
        && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".png")
    {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    };
    let stem = stem.trim_matches(|ch| ch == '.' || ch == '_' || ch == '-');
    if stem.is_empty() {
        return FALLBACK.to_string();
    }
    let mut out: String = stem.chars().take(MAX_STEM).collect();
    out.push_str(".png");
    out
}

#[cfg(test)]
mod tests {
    use super::{
        clipboard_mark_of, contract_permission_status, parse_capabilities, runtime_permission,
        sanitize_image_file_name, RuntimePermission,
    };

    #[test]
    fn image_file_names_are_reduced_to_a_safe_png_basename() {
        assert_eq!(
            sanitize_image_file_name("keel-address-abc123.png"),
            "keel-address-abc123.png"
        );
        assert_eq!(sanitize_image_file_name("../../etc/passwd"), "passwd.png");
        assert_eq!(
            sanitize_image_file_name("C:\\temp\\qr code (1).PNG"),
            "qr_code__1.png"
        );
        assert_eq!(sanitize_image_file_name("qr.png.png"), "qr.png.png");
        assert_eq!(sanitize_image_file_name("qr.jpeg"), "qr.jpeg.png");
        assert_eq!(sanitize_image_file_name(""), "keel-qr.png");
        assert_eq!(sanitize_image_file_name("..."), "keel-qr.png");
        assert_eq!(sanitize_image_file_name("///"), "keel-qr.png");
        assert_eq!(sanitize_image_file_name("二维码.png"), "png.png");
        let long = format!("{}.png", "a".repeat(120));
        assert_eq!(sanitize_image_file_name(&long), format!("{}.png", "a".repeat(64)));
    }

    #[test]
    fn runtime_permission_maps_supported_kinds_and_rejects_others() {
        assert_eq!(
            runtime_permission("notifications"),
            Some(RuntimePermission::Notifications)
        );
        assert_eq!(
            runtime_permission("microphone"),
            Some(RuntimePermission::Microphone)
        );
        assert_eq!(
            runtime_permission("camera"),
            Some(RuntimePermission::Camera)
        );
        for kind in [
            "photos",
            "network",
            "faceId",
            "cellularData",
            "",
            "microphone ",
            "Microphone",
        ] {
            assert_eq!(runtime_permission(kind), None, "kind {kind:?} must stay unsupported");
        }
    }

    #[test]
    fn clipboard_mark_is_stable_and_distinguishes_text() {
        let mark = clipboard_mark_of(Some("KL1 test text"));
        assert_eq!(mark, clipboard_mark_of(Some("KL1 test text")));
        assert_eq!(mark.len(), 64, "a full SHA-256 in lowercase hex");
        assert!(mark
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(mark, clipboard_mark_of(Some("KL1 test texT")));
        assert_eq!(clipboard_mark_of(None), "");
        assert_eq!(clipboard_mark_of(Some("")), "");
    }

    #[test]
    fn parse_capabilities_decodes_supported_and_torch_in_order() {
        assert_eq!(parse_capabilities("1|1"), (true, true));
        assert_eq!(parse_capabilities("1|0"), (true, false));
        assert_eq!(parse_capabilities("0|0"), (false, false));
        // A malformed answer is never treated as support.
        assert_eq!(parse_capabilities(""), (false, false));
        assert_eq!(parse_capabilities("garbage"), (false, false));
    }

    #[test]
    fn timed_out_permission_status_stays_unknown_in_the_contract() {
        assert_eq!(
            contract_permission_status("timedOut".to_string(), true),
            ("unknown".to_string(), false)
        );
        assert_eq!(
            contract_permission_status("denied".to_string(), true),
            ("denied".to_string(), true)
        );
        assert_eq!(
            contract_permission_status("granted".to_string(), false),
            ("granted".to_string(), false)
        );
        assert_eq!(
            contract_permission_status("unknown".to_string(), false),
            ("unknown".to_string(), false)
        );
    }
}

#[cfg(target_os = "android")]
pub fn refresh_token_store(token: &str) -> Result<(), keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_store(token)
}

#[cfg(target_os = "android")]
pub fn refresh_token_clear() -> Result<(), keel_platform::PlatformError> {
    android::AndroidPlatform::refresh_token_clear()
}

#[cfg(target_os = "android")]
pub use android::BIO_BLOB_REF;
#[cfg(not(target_os = "android"))]
pub use stub::BIO_BLOB_REF;

use tauri::{AppHandle, RunEvent};

/// Lets the Android Activity accept the system back press once the page is up.
#[cfg(target_os = "android")]
pub fn release_back_guard() {
    let _ = android::release_back_guard();
}

#[cfg(not(target_os = "android"))]
pub fn release_back_guard() {}

/// Forwards Tauri's mobile foreground/background events into the platform layer.
pub fn handle_run_event(app: &AppHandle, event: &RunEvent) {
    // A destroyed app must not leave media drafts or received copies behind.
    // The cleanup takes the storage fence with a ~1 s bound: when an erase or
    // a service build holds it the pass is skipped instead of blocking exit —
    // the next launch's startup sweep removes the same residue.
    if let RunEvent::Exit = event {
        use tauri::Manager;
        let state = app.state::<crate::core::CoreState>();
        state.exit_cleanup();
    }

    #[cfg(target_os = "android")]
    {
        use crate::core::CoreState;
        use tauri::{Manager, WindowEvent};

        let backgrounded = match event {
            RunEvent::WindowEvent {
                event: WindowEvent::Suspended,
                ..
            } => Some(true),
            RunEvent::WindowEvent {
                event: WindowEvent::Resumed,
                ..
            } => Some(false),
            _ => None,
        };
        if let Some(backgrounded) = backgrounded {
            use keel_contracts::vault::VaultLockReason;
            let state = app.state::<CoreState>();
            match state.sample_clock() {
                Some(clock) => {
                    let lifecycle = if backgrounded {
                        keel_platform::LifecycleEvent::Backgrounded {
                            monotonic_ms: clock,
                        }
                    } else {
                        keel_platform::LifecycleEvent::Foregrounded {
                            monotonic_ms: clock,
                        }
                    };
                    state.platform().dispatch(lifecycle);
                    crate::scanner::log_event(if backgrounded {
                        "app.lifecycle state=background"
                    } else {
                        "app.lifecycle state=foreground"
                    });
                }
                // Without a deep-sleep-aware clock the lock timeout cannot be
                // evaluated; fail closed instead of mixing clocks. No lifecycle
                // observation is recorded here — this branch has no usable
                // clock, so writing a state line would be inventing one. The
                // forced lock's `vault.lock source=background` line is the
                // evidence.
                None => {
                    let _ = state.lock_now(VaultLockReason::Background);
                }
            }
        }
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, event);
    }
}
