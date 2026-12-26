#![forbid(unsafe_code)]

//! IPC contract shared by all Keel clients.
//!
//! Requests and responses use `camelCase` JSON fields; command names are
//! `snake_case`; UI event names are `kebab-case`. This crate mirrors the
//! TypeScript package `@keel/contracts`.
//!
//! Secret-bearing request and response types implement [`zeroize::ZeroizeOnDrop`]
//! and hand-written `Debug` output that only reports field counts.

pub mod account;
pub mod address;
pub mod cache;
pub mod commands;
pub mod core;
pub mod error;
pub mod events;
pub mod media;
pub mod messaging;
pub mod push;
pub mod report;
pub mod settings;
pub mod spam_filter;
pub mod terms;
pub mod vault;
pub mod ws;

pub use vault::MIN_PASSWORD_CHARS;

pub const CONTRACT_VERSION: u32 = 16;

#[cfg(test)]
mod tests {
    use crate::commands::COMMANDS;
    use crate::core::CoreInitResponse;
    use crate::error::{ALL_ERROR_CODES, CommandError, ErrorCode};
    use crate::events::{
        APP_LOCKED_EVENT, AppLockedPayload, BIO_INVALIDATED_EVENT, BioInvalidatedCode,
        BioInvalidatedPayload, CONNECTION_ERROR_EVENT, MEDIA_DOWNLOAD_PROGRESS_EVENT,
        MEDIA_UPLOAD_PROGRESS_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGES_EXPIRED_EVENT,
        MediaDownloadProgressPayload, MediaUploadProgressPayload, MessageReceivedPayload,
        MessagesExpiredPayload, PUSH_WAKE_EVENT, PushWakePayload, RECEIPT_UPDATED_EVENT,
        RELATION_UPDATED_EVENT, REQUEST_UPDATED_EVENT, ReceiptUpdatedPayload,
        RelationUpdatedPayload, RequestUpdatedPayload, SESSION_UPDATED_EVENT, SOFT_LOCKED_EVENT,
        SessionUpdatedPayload, SoftLockedPayload, UI_EVENTS, WS_STATUS_EVENT,
    };
    use crate::media::{MediaTaskPhase, MediaTaskStage};
    use crate::messaging::DeliveryStatus;
    use crate::push::{NotificationPermission, PushState};
    use crate::settings::{self, SettingsPatch};
    use crate::vault::{BiometricAvailability, VaultLockReason, VaultState, VaultStatus};
    use serde_json::json;

    #[test]
    fn contract_version_is_current() {
        assert_eq!(super::CONTRACT_VERSION, 16);
    }

    #[test]
    fn terms_and_report_catalogs_are_current() {
        assert_eq!(crate::terms::TERMS_VERSION, 1);
        assert_eq!(
            crate::report::REPORT_CATEGORIES,
            ["spam", "harassment", "csam", "other"]
        );
    }

    #[test]
    fn command_catalog_is_complete() {
        assert_eq!(COMMANDS.len(), 67);
        for name in COMMANDS {
            assert!(!name.is_empty());
        }
    }

    #[test]
    fn error_codes_use_stable_unique_strings() {
        assert_eq!(ALL_ERROR_CODES.len(), 24);

        let mut strings: Vec<_> = ALL_ERROR_CODES.iter().map(|code| code.as_str()).collect();
        strings.sort_unstable();
        strings.dedup();
        assert_eq!(strings.len(), ALL_ERROR_CODES.len());

        for code in ALL_ERROR_CODES {
            let value = serde_json::to_value(code).unwrap();
            assert_eq!(value, json!(code.as_str()));
            assert!(
                code.as_str()
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'),
                "not SCREAMING_SNAKE_CASE: {}",
                code.as_str()
            );
        }
        assert_eq!(
            serde_json::to_value(ErrorCode::BiometricKeyInvalidated).unwrap(),
            json!("BIOMETRIC_KEY_INVALIDATED")
        );
        assert_eq!(
            serde_json::to_value(ErrorCode::BiometricLockout).unwrap(),
            json!("BIOMETRIC_LOCKOUT")
        );
        assert_eq!(
            serde_json::to_value(ErrorCode::Blocked).unwrap(),
            json!("BLOCKED")
        );
    }

    #[test]
    fn vault_status_uses_camel_case() {
        let status = VaultStatus {
            state: VaultState::Locked,
            biometric: BiometricAvailability::NotEnrolled,
            strong_biometric: false,
            has_pattern: true,
            duress_enabled: false,
            biometric_enabled: true,
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({
                "state": "locked",
                "biometric": "notEnrolled",
                "strongBiometric": false,
                "hasPattern": true,
                "duressEnabled": false,
                "biometricEnabled": true
            })
        );
    }

    #[test]
    fn settings_patch_distinguishes_absent_and_null() {
        let absent: SettingsPatch = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.message_expiry_secs, None);

        let clear: SettingsPatch =
            serde_json::from_value(json!({"messageExpirySecs": null})).unwrap();
        assert_eq!(clear.message_expiry_secs, Some(None));

        let set: SettingsPatch =
            serde_json::from_value(json!({"messageExpirySecs": 86_400})).unwrap();
        assert_eq!(set.message_expiry_secs, Some(Some(86_400)));
    }

    #[test]
    fn event_names_are_stable_and_complete() {
        assert_eq!(PUSH_WAKE_EVENT, "push-wake");
        assert_eq!(BIO_INVALIDATED_EVENT, "bio-invalidated");
        assert_eq!(APP_LOCKED_EVENT, "app-locked");
        assert_eq!(SOFT_LOCKED_EVENT, "soft-locked");
        assert_eq!(MEDIA_UPLOAD_PROGRESS_EVENT, "media-upload-progress");
        assert_eq!(MEDIA_DOWNLOAD_PROGRESS_EVENT, "media-download-progress");
        assert_eq!(MESSAGE_RECEIVED_EVENT, "message-received");
        assert_eq!(REQUEST_UPDATED_EVENT, "request-updated");
        assert_eq!(RECEIPT_UPDATED_EVENT, "receipt-updated");
        assert_eq!(RELATION_UPDATED_EVENT, "relation-updated");
        assert_eq!(SESSION_UPDATED_EVENT, "session-updated");
        assert_eq!(CONNECTION_ERROR_EVENT, "connection-error");
        assert_eq!(WS_STATUS_EVENT, "ws-status");
        assert_eq!(MESSAGES_EXPIRED_EVENT, "messages-expired");
        assert_eq!(UI_EVENTS.len(), 14);
        assert_eq!(UI_EVENTS[13], MESSAGES_EXPIRED_EVENT);

        let mut sorted = UI_EVENTS.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), UI_EVENTS.len());
    }

    #[test]
    fn media_progress_payloads_use_camel_case() {
        let upload = MediaUploadProgressPayload {
            task_id: "task-1".into(),
            upload_id: "upload-1".into(),
            message_id: Some("msg-1".into()),
            media_id: None,
            phase: MediaTaskPhase::Running,
            stage: None,
            uploaded_bytes: 10,
            total_bytes: Some(100),
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&upload).unwrap(),
            json!({
                "taskId": "task-1",
                "uploadId": "upload-1",
                "messageId": "msg-1",
                "phase": "running",
                "uploadedBytes": 10,
                "totalBytes": 100
            })
        );

        let download = MediaDownloadProgressPayload {
            task_id: "task-2".into(),
            media_id: "media-1".into(),
            phase: MediaTaskPhase::Completed,
            stage: None,
            downloaded_bytes: 100,
            total_bytes: None,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&download).unwrap(),
            json!({
                "taskId": "task-2",
                "mediaId": "media-1",
                "phase": "completed",
                "downloadedBytes": 100,
                "totalBytes": null
            })
        );
    }

    #[test]
    fn media_progress_stage_adds_without_breaking_old_payloads() {
        let upload = MediaUploadProgressPayload {
            task_id: "task-3".into(),
            upload_id: "upload-3".into(),
            message_id: None,
            media_id: None,
            phase: MediaTaskPhase::Running,
            stage: Some(MediaTaskStage::Uploading),
            uploaded_bytes: 0,
            total_bytes: None,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&upload).unwrap()["stage"],
            json!("uploading")
        );
        // A payload from a shell that predates the field still parses.
        let legacy: MediaUploadProgressPayload = serde_json::from_value(json!({
            "taskId": "task-4",
            "uploadId": "upload-4",
            "phase": "running",
            "uploadedBytes": 0,
            "totalBytes": null
        }))
        .unwrap();
        assert_eq!(legacy.stage, None);

        let download = MediaDownloadProgressPayload {
            task_id: "task-5".into(),
            media_id: "media-5".into(),
            phase: MediaTaskPhase::Running,
            stage: Some(MediaTaskStage::Decrypting),
            downloaded_bytes: 0,
            total_bytes: None,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&download).unwrap()["stage"],
            json!("decrypting")
        );
        let legacy_download: MediaDownloadProgressPayload = serde_json::from_value(json!({
            "taskId": "task-6",
            "mediaId": "media-6",
            "phase": "running",
            "downloadedBytes": 0,
            "totalBytes": null
        }))
        .unwrap();
        assert_eq!(legacy_download.stage, None);
    }

    #[test]
    fn messaging_event_payloads_use_camel_case() {
        assert_eq!(
            serde_json::to_value(MessageReceivedPayload {
                message_id: "m-1".into(),
                server_seq: 7,
                unread_count: Some(2),
            })
            .unwrap(),
            json!({ "messageId": "m-1", "serverSeq": 7, "unreadCount": 2 })
        );
        assert_eq!(
            serde_json::to_value(RequestUpdatedPayload { pending_count: 3 }).unwrap(),
            json!({ "pendingCount": 3 })
        );
        assert_eq!(
            serde_json::to_value(ReceiptUpdatedPayload {
                message_id: "m-2".into(),
                status: DeliveryStatus::Delivered,
            })
            .unwrap(),
            json!({ "messageId": "m-2", "status": "delivered" })
        );
        assert_eq!(
            serde_json::to_value(RelationUpdatedPayload { blocked_count: 1 }).unwrap(),
            json!({ "blockedCount": 1 })
        );
        assert_eq!(
            serde_json::to_value(SessionUpdatedPayload {
                logged_in: true,
                access_expires_at: Some(1_765_324_800_000),
            })
            .unwrap(),
            json!({ "loggedIn": true, "accessExpiresAt": 1_765_324_800_000i64 })
        );
        let expired = serde_json::to_value(MessagesExpiredPayload {
            message_ids: vec!["m-1".into(), "m-2".into()],
            media_ids: vec!["media-1".into()],
        })
        .unwrap();
        assert_eq!(
            expired,
            json!({ "messageIds": ["m-1", "m-2"], "mediaIds": ["media-1"] })
        );
        let keys: Vec<_> = expired
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut keys = keys;
        keys.sort_unstable();
        assert_eq!(keys, ["mediaIds", "messageIds"]);
    }

    #[test]
    fn auto_lock_minutes_options_are_valid() {
        assert_eq!(settings::AUTO_LOCK_MINUTES_OPTIONS.len(), 3);
        assert!(settings::AUTO_LOCK_MINUTES_OPTIONS.contains(&settings::DEFAULT_AUTO_LOCK_MINUTES));
        for value in settings::AUTO_LOCK_MINUTES_OPTIONS {
            assert!(settings::is_valid_auto_lock_minutes(value));
        }
        for invalid in [0, 14, 30, 61, 239, 241, 1440] {
            assert!(!settings::is_valid_auto_lock_minutes(invalid));
        }
    }

    #[test]
    fn core_init_response_uses_camel_case() {
        let response = CoreInitResponse {
            contract_version: super::CONTRACT_VERSION,
            vault: VaultStatus {
                state: VaultState::Uninitialized,
                biometric: BiometricAvailability::Unsupported,
                strong_biometric: false,
                has_pattern: false,
                duress_enabled: false,
                biometric_enabled: false,
            },
            push: PushState {
                enabled: false,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            },
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({
                "contractVersion": super::CONTRACT_VERSION,
                "vault": {
                    "state": "uninitialized",
                    "biometric": "unsupported",
                    "strongBiometric": false,
                    "hasPattern": false,
                    "duressEnabled": false,
                    "biometricEnabled": false
                },
                "push": {
                    "enabled": false,
                    "permission": "undetermined",
                    "tokenAvailable": false
                }
            })
        );
    }

    #[test]
    fn command_error_skips_empty_optional_fields() {
        assert_eq!(
            serde_json::to_value(CommandError::new(ErrorCode::AuthFailed)).unwrap(),
            json!({"code": "AUTH_FAILED"})
        );

        let full = CommandError {
            code: ErrorCode::BiometricLockout,
            message: Some("try again later".into()),
            retry_after_ms: Some(30_000),
        };
        assert_eq!(
            serde_json::to_value(&full).unwrap(),
            json!({
                "code": "BIOMETRIC_LOCKOUT",
                "message": "try again later",
                "retryAfterMs": 30_000
            })
        );
    }

    #[test]
    fn bio_invalidated_payload_reuses_the_command_error_code() {
        assert_eq!(
            BioInvalidatedCode::KeyInvalidated.as_str(),
            ErrorCode::BiometricKeyInvalidated.as_str()
        );

        let payload = BioInvalidatedPayload {
            code: BioInvalidatedCode::KeyInvalidated,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({"code": "BIOMETRIC_KEY_INVALIDATED"})
        );
        let decoded: BioInvalidatedPayload =
            serde_json::from_value(json!({"code": "BIOMETRIC_KEY_INVALIDATED"})).unwrap();
        assert_eq!(decoded, payload);
    }

    #[test]
    fn event_payloads_are_stable() {
        assert_eq!(
            serde_json::to_value(AppLockedPayload {
                reason: VaultLockReason::ScreenLock,
            })
            .unwrap(),
            json!({"reason": "screenLock"})
        );
        assert_eq!(
            serde_json::to_value(PushWakePayload { message_id: None }).unwrap(),
            json!({})
        );
        assert_eq!(
            serde_json::to_value(SoftLockedPayload {}).unwrap(),
            json!({})
        );
    }

    #[test]
    fn push_wake_payload_carries_only_a_canonical_message_id() {
        let valid = "QkJCQkJCQkJCQkJCQkJCQg";
        assert_eq!(valid.len(), 22);
        assert_eq!(
            serde_json::to_string(&PushWakePayload { message_id: None }).unwrap(),
            "{}"
        );
        assert_eq!(
            serde_json::to_string(&PushWakePayload {
                message_id: Some(valid.to_string()),
            })
            .unwrap(),
            format!("{{\"messageId\":\"{valid}\"}}")
        );

        let decoded: PushWakePayload = serde_json::from_value(json!({"messageId": valid})).unwrap();
        assert_eq!(decoded.message_id.as_deref(), Some(valid));

        let absent: PushWakePayload = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.message_id, None);
        assert_eq!(serde_json::to_string(&absent).unwrap(), "{}");

        let mut invalid_values = vec![
            String::new(),
            "short".to_string(),
            valid[..21].to_string(),
            format!("{valid}A"),
            "QkJCQkJCQkJCQkJCQkJCQ!".to_string(),
            "QkJCQkJCQkJCQkJCQkJCQ".to_string(),
        ];
        invalid_values.push("!".repeat(22));
        for invalid in invalid_values {
            assert_eq!(
                serde_json::to_value(PushWakePayload {
                    message_id: Some(invalid.clone()),
                })
                .unwrap(),
                json!({}),
                "invalid value must serialize as absent: {invalid}"
            );
            let decoded: PushWakePayload =
                serde_json::from_value(json!({"messageId": invalid})).unwrap();
            assert_eq!(
                decoded.message_id, None,
                "invalid value must decode as absent"
            );
        }

        for invalid in [
            json!(123),
            json!(true),
            json!(null),
            json!(["x"]),
            json!({"x": 1}),
        ] {
            let decoded: PushWakePayload =
                serde_json::from_value(json!({"messageId": invalid})).unwrap();
            assert_eq!(decoded.message_id, None);
        }

        let debug = format!(
            "{:?}",
            PushWakePayload {
                message_id: Some(valid.to_string()),
            }
        );
        assert!(!debug.contains(valid));
        assert!(debug.contains("<redacted>"));
    }
}
