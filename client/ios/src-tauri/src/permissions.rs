//! System permission center (P0).
//!
//! Permission checks are platform capabilities, not core commands: the shell
//! registers them, but they never enter the frozen contract command table.
//! `get_permission` only reads OS state and never prompts; `request_permission`
//! is the only call that can show a system dialog.
//!
//! The commands return a flat `(kind, status, supported, canRequest)` tuple,
//! matching the Android shell; the TS adapter rebuilds the contract object.

use keel_platform::BioStatus;

const NOT_DETERMINED: &str = "notDetermined";
const GRANTED: &str = "granted";
const DENIED: &str = "denied";
const RESTRICTED: &str = "restricted";
const UNKNOWN: &str = "unknown";

/// `AVAuthorizationStatus` raw values: 0 not determined, 1 restricted,
/// 2 denied, 3 authorized.
const CAMERA_NOT_DETERMINED: isize = 0;
const CAMERA_AUTHORIZED: isize = 3;

/// `LABiometryType` raw values. Only Face ID and Touch ID have a distinct
/// Settings label; Optic ID and unknown/future types degrade to `"none"`.
const BIOMETRY_TYPE_TOUCH_ID: isize = 1;
const BIOMETRY_TYPE_FACE_ID: isize = 2;

/// Contract-shaped permission state, kept free of serde like the Android
/// shell: it crosses the bridge as a tuple.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionState {
    pub kind: String,
    pub status: &'static str,
    pub supported: bool,
    pub can_request: bool,
}

impl PermissionState {
    pub fn into_tuple(self) -> (String, String, bool, bool) {
        (
            self.kind,
            self.status.to_owned(),
            self.supported,
            self.can_request,
        )
    }
}

fn state(kind: &str, status: &'static str, supported: bool, can_request: bool) -> PermissionState {
    PermissionState {
        kind: kind.to_owned(),
        status,
        supported,
        can_request,
    }
}

fn unsupported(kind: &str) -> PermissionState {
    state(kind, UNKNOWN, false, false)
}

/// Maps the native biometry probe to the contract's modality string.
pub fn biometry_kind_from_type(raw: Option<isize>) -> &'static str {
    match raw {
        Some(BIOMETRY_TYPE_FACE_ID) => "face",
        Some(BIOMETRY_TYPE_TOUCH_ID) => "touch",
        _ => "none",
    }
}

/// Reads the device's biometry modality without prompting. Any failure or
/// unsupported device degrades to `"none"`.
pub fn biometry_kind() -> &'static str {
    biometry_kind_from_type(imp::biometry_type())
}

/// Reads OS permission state. Never prompts.
pub fn get_permission(kind: &str, biometric: BioStatus) -> PermissionState {
    let permission = match kind {
        "notifications" => notification_state(imp::notification_status()),
        "faceId" => face_id_state(biometric),
        // Readable since iOS 9 through CoreTelephony; meaningful only while a
        // cellular path is in use, and there is still no way to prompt for it
        // from inside the app, so the row stays read-only.
        "cellularData" => cellular_data_state(imp::cellular_data_restricted_state()),
        // Read for the scan entry and the media capture panel; prompting is
        // only ever done through `request_permission`.
        "camera" => camera_state(imp::camera_status()),
        // Not part of the first iOS batch; the UI hides unsupported rows.
        _ => unsupported(kind),
    };
    log_change(&permission);
    permission
}

/// `permission.change` for the two permissions the shared log names; the
/// status is the contract string verbatim. Other rows (faceId, cellularData)
/// are local to iOS and never logged.
fn log_change(permission: &PermissionState) {
    if matches!(permission.kind.as_str(), "camera" | "notifications") {
        crate::log::log_line(&format!(
            "permission.change kind={} status={}",
            permission.kind, permission.status
        ));
    }
}

/// Asks the OS. Only notifications and the camera can prompt; `faceId` is
/// settings-managed and never requested here.
pub fn request_permission(kind: &str, biometric: BioStatus) -> PermissionState {
    if kind == "notifications" {
        imp::request_notifications();
    }
    if kind == "camera" {
        imp::request_camera();
    }
    get_permission(kind, biometric)
}

/// One-shot camera gate for the shell's own capture paths (media picker,
/// scanner): `true` when access is granted, prompting once when the user has
/// not been asked yet. Media and scanning share this single implementation so
/// the two paths can never disagree about what the OS said.
///
/// An unreadable status also answers `false`: that covers an unknown
/// `AVAuthorizationStatus` and the theoretically unreachable case where the
/// `AVMediaTypeVideo` constant cannot be obtained (iOS always exports it). The
/// caller reports one refusal code (`FORBIDDEN`) either way.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn camera_granted() -> bool {
    match imp::camera_status() {
        Some(CAMERA_AUTHORIZED) => true,
        Some(CAMERA_NOT_DETERMINED) => {
            imp::request_camera();
            imp::camera_status() == Some(CAMERA_AUTHORIZED)
        }
        _ => false,
    }
}

/// Opens the app's page in Settings. The first batch has no per-permission
/// deep link on iOS, so every target lands on the app settings page, which
/// lists Notifications; callers re-read state on resume. `true` means the
/// system accepted the open request, as reported by its completion handler.
pub fn open_settings(_target: Option<&str>) -> bool {
    imp::open_settings()
}

/// Opens a user-facing web or mail link in the system browser. Only the
/// schemes the product actually links to are allowed; everything else fails
/// closed (`false`) and the command turns it into `INVALID_INPUT`.
pub fn open_external_url(url: &str) -> bool {
    if !is_allowed_external_url(url) {
        return false;
    }
    imp::open_external(url)
}

/// Bare scheme whitelist for [`open_external_url`]: `http`, `https`, `mailto`.
/// The scheme must be syntactically valid (RFC 3986) and the URL may not carry
/// whitespace or control characters, so a pasted multi-line value cannot smuggle
/// a second URL past the check.
pub fn is_allowed_external_url(url: &str) -> bool {
    if url.is_empty() || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    let mut chars = scheme.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
        return false;
    }
    matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "mailto"
    )
}

fn notification_state(raw: Option<isize>) -> PermissionState {
    // UNAuthorizationStatus: 0 notDetermined, 1 denied, 2 authorized,
    // 3 provisional (quiet delivery), 4 ephemeral (App Clips). Provisional and
    // ephemeral both grant delivery, so they map to granted; `limited` belongs
    // to partial photo access, not notifications.
    let status = match raw {
        Some(0) => NOT_DETERMINED,
        Some(1) => DENIED,
        Some(2) => GRANTED,
        Some(3) => GRANTED,
        Some(4) => GRANTED,
        _ => UNKNOWN,
    };
    state("notifications", status, true, status == NOT_DETERMINED)
}

/// Maps `CTCellularDataRestrictedState` to the contract status strings.
/// Unknown on devices without a cellular path or before the first data use.
fn cellular_data_state(raw: Option<usize>) -> PermissionState {
    let status = match raw {
        // 0 unknown, 1 restricted, 2 not restricted.
        Some(1) => RESTRICTED,
        Some(2) => GRANTED,
        _ => UNKNOWN,
    };
    state("cellularData", status, true, false)
}

/// Maps `AVAuthorizationStatus` to the contract status strings. The camera row
/// may prompt only while the status is not determined; every other state is
/// recoverable in system settings.
fn camera_state(raw: Option<isize>) -> PermissionState {
    let status = match raw {
        Some(CAMERA_NOT_DETERMINED) => NOT_DETERMINED,
        Some(1) => RESTRICTED,
        Some(2) => DENIED,
        Some(CAMERA_AUTHORIZED) => GRANTED,
        _ => UNKNOWN,
    };
    state("camera", status, true, status == NOT_DETERMINED)
}

fn face_id_state(biometric: BioStatus) -> PermissionState {
    // Face ID has no per-app prompt; enrollment is managed in Settings, so the
    // row is read-only. Not enrolled is "system not set up", not an app-level
    // denial, and unsupported/passcode-not-set is a policy restriction.
    match biometric {
        BioStatus::Available { .. } => state("faceId", GRANTED, true, false),
        BioStatus::NotEnrolled => state("faceId", NOT_DETERMINED, true, false),
        _ => state("faceId", RESTRICTED, true, false),
    }
}

#[cfg(target_os = "ios")]
mod imp {
    use std::ptr::NonNull;
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, MainThreadMarker};
    use objc2_av_foundation::{AVCaptureDevice, AVMediaType, AVMediaTypeVideo};
    use objc2_foundation::{NSDictionary, NSString, NSOperationQueue, NSURL};
    use objc2_ui_kit::{
        UIApplication, UIApplicationOpenExternalURLOptionsKey, UIApplicationOpenSettingsURLString,
    };
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNNotificationSettings, UNUserNotificationCenter,
    };

    const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
    /// The authorization prompt waits for the user, so the request may take a
    /// long time; the command runs on a blocking worker, never the UI thread.
    const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

    // The class is looked up by name, so the framework must be linked even
    // though no symbol from it is referenced statically.
    #[link(name = "CoreTelephony", kind = "framework")]
    unsafe extern "C" {}

    pub(super) fn cellular_data_restricted_state() -> Option<usize> {
        // SAFETY: CTCellularData lives in the framework linked above and has
        // no subclassing requirements; `new` returns a +1 instance owned by
        // `Retained`, and `restrictedState` is a readonly NSUInteger property.
        let class = AnyClass::get(c"CTCellularData")?;
        let object: Option<Retained<AnyObject>> = unsafe { msg_send![class, new] };
        let object = object?;
        let state: usize = unsafe { msg_send![&*object, restrictedState] };
        Some(state)
    }

    pub(super) fn notification_status() -> Option<isize> {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: the completion handler receives a live settings object
            // for the duration of the call.
            let status = unsafe { settings.as_ref().authorizationStatus() }.0;
            let _ = tx.send(status);
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(STATUS_TIMEOUT).ok()
    }

    pub(super) fn request_notifications() {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(
            move |granted: Bool, _error: *mut objc2_foundation::NSError| {
                let _ = tx.send(granted.as_bool());
            },
        );
        let options = UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Badge
            | UNAuthorizationOptions::Sound;
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(options, &block);
        // The caller re-reads the settings; waiting here only keeps the
        // command from returning while the prompt is still on screen.
        let _ = rx.recv_timeout(REQUEST_TIMEOUT);
    }

    /// Reads `AVCaptureDevice.authorizationStatus(for: .video)`. Synchronous and
    /// side-effect free: it never shows the system prompt.
    pub(super) fn camera_status() -> Option<isize> {
        // SAFETY: the media type is a framework constant and the status read
        // has no side effects.
        let media_type: &AVMediaType = match unsafe { AVMediaTypeVideo } {
            Some(media_type) => media_type,
            None => {
                // Not reachable on iOS, but if it ever happens the refusal would
                // send the user to Settings where the camera looks allowed, so
                // the log line is the only evidence of the real cause.
                crate::log::log_line(
                    "keel-ios: warning AVMediaTypeVideo unavailable; camera treated as refused",
                );
                return None;
            }
        };
        let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media_type) };
        Some(status.0)
    }

    /// Shows the camera prompt once. The caller re-reads the status afterwards;
    /// waiting here only keeps the command from returning while the prompt is
    /// still on screen.
    pub(super) fn request_camera() {
        let Some(media_type) = (unsafe { AVMediaTypeVideo }) else {
            crate::log::log_line(
                "keel-ios: warning AVMediaTypeVideo unavailable; camera prompt skipped",
            );
            return;
        };
        let (tx, rx) = mpsc::channel();
        let block: RcBlock<dyn Fn(Bool)> = RcBlock::new(move |granted: Bool| {
            let _ = tx.send(granted.as_bool());
        });
        // SAFETY: the block only forwards the grant flag and owns its sender.
        unsafe {
            AVCaptureDevice::requestAccessForMediaType_completionHandler(media_type, &block);
        }
        let _ = rx.recv_timeout(REQUEST_TIMEOUT);
    }

    pub(super) fn open_settings() -> bool {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            if !open_on_main(&tx) {
                let _ = tx.send(false);
            }
        });
        // SAFETY: only the main queue may touch UIKit; the block owns its
        // channel sender and borrows nothing else.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        // The system reports back through its completion handler on the main
        // queue, so the wait happens on this worker thread, never on main.
        rx.recv_timeout(STATUS_TIMEOUT).unwrap_or(false)
    }

    pub(super) fn biometry_type() -> Option<isize> {
        keel_platform_ios::IosPlatform::default().biometry_type()
    }

    pub(super) fn open_external(url: &str) -> bool {
        let (tx, rx) = mpsc::channel();
        let url = url.to_owned();
        let block = RcBlock::new(move || {
            if !open_url_on_main(&url, &tx) {
                let _ = tx.send(false);
            }
        });
        // SAFETY: only the main queue may touch UIKit; the block owns its
        // URL and channel sender and borrows nothing else.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(STATUS_TIMEOUT).unwrap_or(false)
    }

    /// Presents a whitelisted URL on the main thread; the completion handler
    /// reports whether the system accepted it. Returns false when the call
    /// could not be made at all.
    fn open_url_on_main(raw: &str, tx: &mpsc::Sender<bool>) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let app = UIApplication::sharedApplication(mtm);
        let text = NSString::from_str(raw);
        let Some(url) = NSURL::URLWithString(&text) else {
            return false;
        };
        let options = NSDictionary::<UIApplicationOpenExternalURLOptionsKey, AnyObject>::new();
        let tx = tx.clone();
        let completion = RcBlock::new(move |success: Bool| {
            let _ = tx.send(success.as_bool());
        });
        // SAFETY: called on the main thread with an immutable URL and an
        // empty, correctly typed options dictionary; the block owns its
        // sender and is copied by the system for the duration of the call.
        unsafe {
            app.openURL_options_completionHandler(&url, &options, Some(&completion));
        }
        true
    }

    /// Makes the open call on the main thread; its completion handler sends
    /// whether the system accepted the URL. Returns false when the call could
    /// not be made at all (no main-thread marker or no URL).
    fn open_on_main(tx: &mpsc::Sender<bool>) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let app = UIApplication::sharedApplication(mtm);
        // SAFETY: the settings URL is an immutable framework static.
        let raw = unsafe { UIApplicationOpenSettingsURLString };
        let Some(url) = NSURL::URLWithString(raw) else {
            return false;
        };
        let options = NSDictionary::<UIApplicationOpenExternalURLOptionsKey, AnyObject>::new();
        let tx = tx.clone();
        let completion = RcBlock::new(move |success: Bool| {
            let _ = tx.send(success.as_bool());
        });
        // SAFETY: called on the main thread with an immutable URL and an
        // empty, correctly typed options dictionary; the block owns its
        // sender and is copied by the system for the duration of the call.
        unsafe {
            app.openURL_options_completionHandler(&url, &options, Some(&completion));
        }
        true
    }
}

/// Host builds run the shell's unit tests only; no OS permission APIs exist.
#[cfg(not(target_os = "ios"))]
mod imp {
    pub(super) fn notification_status() -> Option<isize> {
        None
    }

    pub(super) fn cellular_data_restricted_state() -> Option<usize> {
        None
    }

    pub(super) fn request_notifications() {}

    pub(super) fn camera_status() -> Option<isize> {
        None
    }

    pub(super) fn biometry_type() -> Option<isize> {
        None
    }

    pub(super) fn request_camera() {}

    pub(super) fn open_settings() -> bool {
        false
    }

    pub(super) fn open_external(_url: &str) -> bool {
        // No system browser on host builds; the command maps this to an error.
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_kinds_are_unsupported_rows() {
        for kind in ["photos", "microphone", "mystery"] {
            assert_eq!(
                get_permission(kind, BioStatus::Unsupported),
                PermissionState {
                    kind: kind.to_owned(),
                    status: UNKNOWN,
                    supported: false,
                    can_request: false,
                },
                "kind {kind}"
            );
        }
    }

    #[test]
    #[cfg(not(target_os = "ios"))]
    fn cellular_data_is_informational() {
        assert_eq!(
            get_permission("cellularData", BioStatus::Unsupported),
            PermissionState {
                kind: "cellularData".to_owned(),
                status: UNKNOWN,
                supported: true,
                can_request: false,
            }
        );
    }

    #[test]
    fn cellular_data_status_mapping() {
        let cases = [
            (None, UNKNOWN),
            (Some(0), UNKNOWN),
            (Some(1), RESTRICTED),
            (Some(2), GRANTED),
        ];
        for (raw, expected) in cases {
            let mapped = cellular_data_state(raw);
            assert_eq!(mapped.status, expected, "raw {raw:?}");
            assert!(mapped.supported);
            assert!(!mapped.can_request);
        }
    }

    #[test]
    fn notification_status_mapping() {
        let cases = [
            (0, NOT_DETERMINED, true),
            (1, DENIED, false),
            (2, GRANTED, false),
            (3, GRANTED, false),
            (4, GRANTED, false),
        ];
        for (raw, status, can_request) in cases {
            let mapped = notification_state(Some(raw));
            assert_eq!(mapped.status, status, "raw {raw}");
            assert!(mapped.supported);
            assert_eq!(mapped.can_request, can_request, "raw {raw}");
        }
        let failed = notification_state(None);
        assert_eq!(failed.status, UNKNOWN);
        assert!(!failed.can_request);
    }

    #[test]
    fn face_id_status_mapping() {
        assert_eq!(
            face_id_state(BioStatus::Available { strong: true }).status,
            GRANTED
        );
        // Not enrolled is the system's setup state, not an app-level denial.
        assert_eq!(face_id_state(BioStatus::NotEnrolled).status, NOT_DETERMINED);
        assert_eq!(face_id_state(BioStatus::Unsupported).status, RESTRICTED);
        for status in [
            face_id_state(BioStatus::Available { strong: false }),
            face_id_state(BioStatus::NotEnrolled),
            face_id_state(BioStatus::Unsupported),
        ] {
            assert!(status.supported);
            assert!(!status.can_request);
        }
    }

    #[test]
    fn requests_never_prompt_for_face_id() {
        assert_eq!(
            request_permission("faceId", BioStatus::Available { strong: true }).status,
            GRANTED
        );
    }

    #[test]
    fn biometry_type_maps_to_the_contract_kind() {
        // LABiometryType: 1 Touch ID, 2 Face ID, 4 Optic ID, 0 none.
        let cases = [
            (Some(BIOMETRY_TYPE_FACE_ID), "face"),
            (Some(BIOMETRY_TYPE_TOUCH_ID), "touch"),
            (Some(0), "none"),
            (Some(4), "none"),
            (Some(3), "none"),
            (Some(99), "none"),
            (Some(-1), "none"),
            (None, "none"),
        ];
        for (raw, expected) in cases {
            assert_eq!(
                biometry_kind_from_type(raw),
                expected,
                "raw {raw:?} should map to {expected}"
            );
        }
    }

    #[test]
    #[cfg(not(target_os = "ios"))]
    fn biometry_kind_is_none_on_host() {
        assert_eq!(biometry_kind(), "none");
    }

    #[test]
    fn camera_status_maps_to_the_contract_strings() {
        // AVAuthorizationStatus raw values, plus the unreadable cases.
        for (raw, expected) in [
            (CAMERA_NOT_DETERMINED, NOT_DETERMINED),
            (1, RESTRICTED),
            (2, DENIED),
            (CAMERA_AUTHORIZED, GRANTED),
            (99, UNKNOWN),
        ] {
            assert_eq!(camera_state(Some(raw)).status, expected, "raw {raw}");
        }
        assert_eq!(camera_state(None).status, UNKNOWN);
    }

    #[test]
    fn only_the_not_determined_camera_row_may_prompt() {
        // An unknown status must never offer a prompt: the row stays
        // read-only and points at Settings instead.
        for (raw, can_request) in [
            (Some(CAMERA_NOT_DETERMINED), true),
            (Some(1), false),
            (Some(2), false),
            (Some(CAMERA_AUTHORIZED), false),
            (Some(99), false),
            (None, false),
        ] {
            let row = camera_state(raw);
            assert!(row.supported, "raw {raw:?}");
            assert_eq!(row.can_request, can_request, "raw {raw:?}");
        }
    }

    #[test]
    #[cfg(not(target_os = "ios"))]
    fn camera_is_a_supported_row_even_where_the_status_is_unreadable() {
        // Host builds have no AVFoundation: the row stays visible and unknown
        // rather than disappearing, so the permission center's layout is the
        // same on every platform.
        let row = get_permission("camera", BioStatus::Unsupported);
        assert_eq!(row.status, UNKNOWN);
        assert!(row.supported);
        assert!(!row.can_request);
    }

    #[test]
    fn external_url_whitelist_accepts_web_and_mail_only() {
        for url in [
            "https://example.com/path?q=1#frag",
            "http://example.com",
            "mailto:support@example.org",
            "HTTPS://EXAMPLE.COM",
            "Https://example.com",
        ] {
            assert!(is_allowed_external_url(url), "url {url:?}");
        }
    }

    #[test]
    fn external_url_whitelist_rejects_everything_else() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "tel:+123",
            "keel://message/1",
            "ftp://example.com",
            "//example.com",
            "https",
            "",
            "https://example.com\nfile:///etc/passwd",
            "https://example.com path",
            " https://example.com",
            "1https://example.com",
            "https:",
            "mailto:",
        ] {
            assert!(!is_allowed_external_url(url), "url {url:?}");
        }
    }
}
