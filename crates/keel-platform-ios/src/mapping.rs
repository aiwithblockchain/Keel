//! Pure mappings and constants shared by the iOS biometric implementation.
//!
//! Everything here is compiled on every host so the tables can be unit-tested
//! without LocalAuthentication or Security.framework.

// Only the tests use these tables off iOS; the FFI modules consume them on iOS.
#![cfg_attr(not(target_os = "ios"), allow(dead_code))]

use keel_platform::PlatformErrorCode;

use crate::BIOMETRIC_BLOB_MARKER;

/// `errSecSuccess` from Security.framework.
pub(crate) const ERR_SEC_SUCCESS: i32 = 0;

/// `errSecItemNotFound` from Security.framework.
pub(crate) const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// `errSecInteractionNotAllowed` from Security.framework: the item exists but
/// cannot be accessed in the current state (for example while locked).
pub(crate) const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

/// `errSecUserCanceled` from Security.framework: the user dismissed an
/// authentication UI raised by a Keychain call.
pub(crate) const ERR_SEC_USER_CANCELED: i32 = -128;

/// `errSecAuthFailed` from Security.framework: authentication failed, for
/// example because a `biometryCurrentSet` ACL was invalidated by an enrollment
/// change. Treated as an invalidated credential so the caller can self-heal.
pub(crate) const ERR_SEC_AUTH_FAILED: i32 = -25293;

/// Classification of an `OSStatus` returned by a Keychain operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeychainStatus {
    Success,
    ItemNotFound,
    InteractionNotAllowed,
    Other,
}

/// Maps a raw `OSStatus` to the only distinctions the biometric code needs.
///
/// The callers interpret these differently: a missing item during the
/// no-prompt existence probe means the key was invalidated, while a missing
/// item during deletion is a successful no-op.
pub(crate) const fn map_keychain_status(status: i32) -> KeychainStatus {
    if status == ERR_SEC_SUCCESS {
        KeychainStatus::Success
    } else if status == ERR_SEC_ITEM_NOT_FOUND {
        KeychainStatus::ItemNotFound
    } else if status == ERR_SEC_INTERACTION_NOT_ALLOWED {
        KeychainStatus::InteractionNotAllowed
    } else {
        KeychainStatus::Other
    }
}

/// Maps an `OSStatus` classified as [`KeychainStatus::Other`].
///
/// A user cancel is reported as such; an authentication failure means the
/// credential itself is unusable, so it is reported as invalidated and the
/// caller may self-heal. Everything else falls back to `fallback`, which each
/// call site picks to stay conservative (never delete or rotate on the doubt).
pub(crate) const fn map_keychain_failure(
    status: i32,
    fallback: PlatformErrorCode,
) -> PlatformErrorCode {
    if status == ERR_SEC_USER_CANCELED {
        PlatformErrorCode::UserCancel
    } else if status == ERR_SEC_AUTH_FAILED {
        PlatformErrorCode::KeyInvalidated
    } else {
        fallback
    }
}

/// Classifies the `OSStatus` of the single authenticated read.
///
/// `None` means the item was read. A user cancel stays a cancel; a missing
/// item or a failed authentication means the credential can no longer back
/// the persisted wrap, so the core may self-heal; an item that cannot be
/// authenticated right now is reported as unavailable and must not be
/// deleted on that doubt; anything else is internal.
pub(crate) const fn read_error(status: i32) -> Option<PlatformErrorCode> {
    if status == ERR_SEC_SUCCESS {
        None
    } else if status == ERR_SEC_USER_CANCELED {
        Some(PlatformErrorCode::UserCancel)
    } else if status == ERR_SEC_AUTH_FAILED || status == ERR_SEC_ITEM_NOT_FOUND {
        Some(PlatformErrorCode::KeyInvalidated)
    } else if status == ERR_SEC_INTERACTION_NOT_ALLOWED {
        Some(PlatformErrorCode::StrongUnavailable)
    } else {
        Some(PlatformErrorCode::Internal)
    }
}

/// What to do after `SecItemAdd` reports a duplicate item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AddAction {
    /// The account is occupied by a credential the current wrap may rely on:
    /// leave it untouched and report that nothing was created.
    Skip,
    /// The account is free (or carries no wrap worth protecting): add the item.
    Create,
}

/// Decides how a duplicate-item add is resolved.
///
/// With `replace_existing` (the vault already has a biometric wrap) an existing
/// item is never rewritten: within one vault's lifetime the MWK does not change,
/// so the item under the same account already holds the correct key. Deleting
/// and re-adding would rotate the credential and invalidate the persisted wrap
/// before the new blob is durable, which the frozen B1 contract forbids
/// (`docs/tech/b1-biometric-kernel.md` §3.1). Without `replace_existing` there
/// is no wrap to protect, so a vanishing item is simply re-added.
pub(crate) const fn decide_add(exists: bool, replace_existing: bool) -> AddAction {
    if exists && replace_existing {
        AddAction::Skip
    } else {
        AddAction::Create
    }
}

/// Whether a failed enable must delete the Keychain item: only a credential
/// created by this attempt may be removed. A re-enable that reused the existing
/// item must leave it in place, because a valid credential may still back the
/// vault's stored wrap.
///
/// Exported so the shell's failure cleanup uses the same rule.
pub const fn should_cleanup(created: bool) -> bool {
    created
}

/// Whether `blob` carries the platform's constant marker.
///
/// The marker is the only thing the core persists for iOS: the MWK itself
/// lives in the Keychain behind a biometric ACL. A blob that does not carry the
/// marker was not produced by this platform (or was corrupted), so unwrapping
/// must fail closed with `CRYPTO_ERROR`.
pub(crate) fn is_blob_marker(blob: &[u8]) -> bool {
    blob == BIOMETRIC_BLOB_MARKER
}

/// Which user-facing operation a biometric prompt belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PromptOperation {
    Enable,
    Unlock,
}

/// Returns the LocalAuthentication reason string for `operation`.
///
/// The system renders it as `<App> is trying to <reason>`, so each string is a
/// verb phrase. The language rule mirrors the shared UI's `resolveLocale`
/// (`packages/ui/src/i18n.ts`): only `zh`, `zh-CN`, `zh-SG` and `zh-Hans*`
/// resolve to Simplified Chinese; every other tag — including `zh-Hant*`,
/// `zh-HK` and `zh-TW` — falls back to English.
pub(crate) fn prompt_reason(operation: PromptOperation, language: &str) -> &'static str {
    let chinese = is_simplified_chinese(language);
    match (operation, chinese) {
        (PromptOperation::Enable, false) => "enable biometric unlock",
        (PromptOperation::Enable, true) => "开启生物识别解锁",
        (PromptOperation::Unlock, false) => "unlock your vault",
        (PromptOperation::Unlock, true) => "解锁保险库",
    }
}

/// Mirrors `resolveLocale` in `packages/ui/src/i18n.ts`.
fn is_simplified_chinese(language: &str) -> bool {
    let value = language.to_ascii_lowercase();
    matches!(value.as_str(), "zh" | "zh-cn" | "zh-sg") || value.starts_with("zh-hans")
}

/// Maps an `LAError` code from `evaluatePolicy` to a platform error.
///
/// This is deliberately separate from the A2a availability mapping
/// (`map_la_error_code`), which reports [`BioStatus`](keel_platform::BioStatus)
/// and cannot distinguish a user cancel from a hardware failure.
pub(crate) const fn map_la_evaluation_error(code: isize) -> PlatformErrorCode {
    match code {
        // UserCancel, UserFallback, SystemCancel, AppCancel.
        -2 | -3 | -4 | -9 => PlatformErrorCode::UserCancel,
        // PasscodeNotSet, BiometryNotEnrolled.
        -5 | -7 => PlatformErrorCode::NotEnrolled,
        // BiometryNotAvailable.
        -6 => PlatformErrorCode::StrongUnavailable,
        // BiometryLockout. Project decision: iOS reports this as unavailable,
        // not as a timed lockout. Unlike Android, the lockout is lifted only by
        // the device passcode and never recovers on a 30 s timer, so the
        // contract permits iOS to never produce BIOMETRIC_LOCKOUT. The shell
        // still maps `Lockout` defensively.
        -8 => PlatformErrorCode::StrongUnavailable,
        _ => PlatformErrorCode::Internal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_evaluation_errors_by_table() {
        let cases: &[(isize, PlatformErrorCode)] = &[
            (-2, PlatformErrorCode::UserCancel),
            (-3, PlatformErrorCode::UserCancel),
            (-4, PlatformErrorCode::UserCancel),
            (-9, PlatformErrorCode::UserCancel),
            (-5, PlatformErrorCode::NotEnrolled),
            (-7, PlatformErrorCode::NotEnrolled),
            (-6, PlatformErrorCode::StrongUnavailable),
            // Project decision: iOS lockout is reported as unavailable.
            (-8, PlatformErrorCode::StrongUnavailable),
            (-1, PlatformErrorCode::Internal),
            (-1004, PlatformErrorCode::Internal),
            (0, PlatformErrorCode::Internal),
            (42, PlatformErrorCode::Internal),
        ];
        for (code, expected) in cases {
            assert_eq!(
                map_la_evaluation_error(*code),
                *expected,
                "LAError {code} mapped incorrectly"
            );
        }
        // The decision point is pinned: -8 must not become Lockout.
        assert_ne!(
            map_la_evaluation_error(-8),
            PlatformErrorCode::Lockout,
            "iOS lockout must never produce BIOMETRIC_LOCKOUT"
        );
    }

    #[test]
    fn maps_keychain_status() {
        assert_eq!(map_keychain_status(0), KeychainStatus::Success);
        assert_eq!(map_keychain_status(-25300), KeychainStatus::ItemNotFound);
        assert_eq!(
            map_keychain_status(-25308),
            KeychainStatus::InteractionNotAllowed
        );
        for status in [-25299, -25293, -128, -1, 1] {
            assert_eq!(
                map_keychain_status(status),
                KeychainStatus::Other,
                "status {status} should be Other"
            );
        }
    }

    #[test]
    fn maps_other_keychain_failures() {
        let cases: &[(i32, PlatformErrorCode)] = &[
            (-128, PlatformErrorCode::UserCancel),
            (-25293, PlatformErrorCode::KeyInvalidated),
            (-25299, PlatformErrorCode::StrongUnavailable),
            (-34018, PlatformErrorCode::StrongUnavailable),
            (0, PlatformErrorCode::StrongUnavailable),
        ];
        for (status, expected) in cases {
            assert_eq!(
                map_keychain_failure(*status, PlatformErrorCode::StrongUnavailable),
                *expected,
                "status {status} mapped incorrectly"
            );
        }
        // The fallback is the caller's choice and is used for unknown codes.
        assert_eq!(
            map_keychain_failure(-25299, PlatformErrorCode::Internal),
            PlatformErrorCode::Internal
        );
        assert_eq!(
            map_keychain_failure(-128, PlatformErrorCode::Internal),
            PlatformErrorCode::UserCancel
        );
    }

    #[test]
    fn maps_the_read_status_by_table() {
        let cases: &[(i32, Option<PlatformErrorCode>)] = &[
            (0, None),
            (-128, Some(PlatformErrorCode::UserCancel)),
            // An enrollment change invalidates the credential.
            (-25293, Some(PlatformErrorCode::KeyInvalidated)),
            // The item vanished: also a credential the core may self-heal.
            (-25300, Some(PlatformErrorCode::KeyInvalidated)),
            // Not authenticatable right now: unavailable, never deleted.
            (-25308, Some(PlatformErrorCode::StrongUnavailable)),
            // Not one of the classified read codes: must fail closed as
            // internal rather than borrow another status's meaning.
            (-25330, Some(PlatformErrorCode::Internal)),
            (42, Some(PlatformErrorCode::Internal)),
        ];
        for (status, expected) in cases {
            assert_eq!(
                read_error(*status),
                *expected,
                "read status {status} mapped incorrectly"
            );
        }
    }

    #[test]
    fn decides_whether_to_skip_an_existing_keychain_item() {
        // (exists, replace_existing, expected)
        let cases = [
            // Re-enable with the item present: never rewrite it.
            (true, true, AddAction::Skip),
            // Re-enable but the item vanished (e.g. an enrollment change
            // invalidated it): add it back.
            (false, true, AddAction::Create),
            // First enable: nothing worth protecting, add the item.
            (false, false, AddAction::Create),
            // First enable that raced with a reappearing item: retry the add;
            // a second duplicate fails closed.
            (true, false, AddAction::Create),
        ];
        for (exists, replace_existing, expected) in cases {
            assert_eq!(
                decide_add(exists, replace_existing),
                expected,
                "exists={exists} replace_existing={replace_existing}"
            );
        }
    }

    #[test]
    fn only_a_newly_created_credential_is_cleaned_up() {
        assert!(should_cleanup(true));
        assert!(!should_cleanup(false));
    }

    #[test]
    fn recognizes_only_the_blob_marker() {
        assert!(is_blob_marker(b"kc1"));
        assert!(!is_blob_marker(b""));
        assert!(!is_blob_marker(b"kc"));
        assert!(!is_blob_marker(b"kc1\0"));
        assert!(!is_blob_marker(b"0x01iv"));
    }

    #[test]
    fn prompt_reasons_follow_preferred_language() {
        // Same rule as the shared `resolveLocale`: Simplified Chinese tags only.
        for language in ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN", "ZH-HANS"] {
            assert_eq!(
                prompt_reason(PromptOperation::Enable, language),
                "开启生物识别解锁"
            );
            assert_eq!(
                prompt_reason(PromptOperation::Unlock, language),
                "解锁保险库"
            );
        }
        for language in [
            "en",
            "en-US",
            "fr-FR",
            "",
            "z",
            // Traditional Chinese tags fall back to English like the shared UI.
            "zh-Hant",
            "ZH-hant-TW",
            "zh-HK",
            "zh-TW",
        ] {
            assert_eq!(
                prompt_reason(PromptOperation::Enable, language),
                "enable biometric unlock"
            );
            assert_eq!(
                prompt_reason(PromptOperation::Unlock, language),
                "unlock your vault"
            );
        }
    }
}
