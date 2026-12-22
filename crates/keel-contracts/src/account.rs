//! Account deletion command (App Store 5.1.1(v)).
//!
//! `account_delete` verifies the local password. With `deleteServer=false` it
//! only wipes local data and returns no task (allowed while offline). With
//! `deleteServer=true` the kernel fetches a `purpose=delete` challenge, signs
//! the delete object and submits it. Server acceptance is not completion: the
//! UI stays on the two-stage progress page ("server data is being deleted…"
//! while polling `account_delete_status`, then "local data is being erased…")
//! and only wipes local data after the server reports `done`. Re-login,
//! restore, purchase and back navigation are blocked while deletion is active;
//! there is no 7-day local pending reminder. For `deleteServer=true`, if the
//! network gate is closed before the request is sent (or the request fails),
//! the command returns `NETWORK` without wiping local data and never silently
//! downgrades to local-only; only explicit `deleteServer=false` may wipe local
//! data while offline, keeping the key pair available for a retry otherwise.
//!
//! The response's `taskId` is the server-side deletion task identifier and
//! `nonce` is the canonical base64url nonce (16..=32 bytes) persisted by the
//! client before submission. The first acceptance echoes the request nonce;
//! an idempotent hit on an existing active job returns that job's nonce. A
//! server 2xx response always carries `nonce`; local-only deletion leaves all
//! fields absent.

use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct AccountDeleteRequest {
    pub password: String,
    /// False = local wipe only, no server request and no task id.
    pub delete_server: bool,
}

impl fmt::Debug for AccountDeleteRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccountDeleteRequest")
            .field("password", &"<redacted>")
            .field("delete_server", &self.delete_server)
            .finish()
    }
}

/// Local-only deletion returns every field as `None`; server deletion returns
/// `taskId`, `acceptedAt` and `nonce`, plus `alreadyAccepted` when the server
/// matched an existing active deletion job (in which case `nonce` is that
/// job's nonce).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDeleteResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Server acceptance time, Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub already_accepted: Option<bool>,
    /// Canonical base64url nonce (16..=32 bytes). Echoes the request nonce on
    /// first acceptance; on `alreadyAccepted` carries the matched job's nonce.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
}

/// Polling phase for `account_delete_status` (no request parameters).
/// `none` = no local deletion session; `unconfirmed` is produced only by the
/// kernel when the HTTP status endpoint returns 404.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountDeletePhase {
    None,
    Pending,
    Running,
    Done,
    Failed,
    Unconfirmed,
}

/// Response for `account_delete_status`; `phase` is always present and the
/// optional timestamps/ids are omitted when absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDeleteStatusResponse {
    pub phase: AccountDeletePhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Server acceptance time, Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<u64>,
    /// Last server-side job update, Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
    /// Terminal completion time, Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn delete_request_round_trips_and_redacts_password() {
        let request: AccountDeleteRequest = serde_json::from_value(json!({
            "password": "correct horse battery",
            "deleteServer": true
        }))
        .expect("deserialize");
        assert!(request.delete_server);
        let value = serde_json::to_value(&request).expect("serialize");
        assert_eq!(value["deleteServer"], json!(true));

        let debug = format!("{request:?}");
        assert!(!debug.contains("correct horse battery"));
        assert!(debug.contains("<redacted>"));
        assert!(debug.contains("delete_server: true"));
    }

    #[test]
    fn local_only_response_omits_task_fields() {
        let response = AccountDeleteResponse::default();
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value, json!({}));
        assert_eq!(
            serde_json::from_value::<AccountDeleteResponse>(json!({})).expect("deserialize"),
            response
        );
    }

    #[test]
    fn server_response_round_trips() {
        let response = AccountDeleteResponse {
            task_id: Some("task-1".into()),
            accepted_at: Some(7),
            already_accepted: Some(true),
            nonce: Some("nonce-abc".into()),
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(
            value,
            json!({
                "taskId": "task-1",
                "acceptedAt": 7,
                "alreadyAccepted": true,
                "nonce": "nonce-abc"
            })
        );
        assert_eq!(
            serde_json::from_value::<AccountDeleteResponse>(value).expect("deserialize"),
            response
        );
    }

    #[test]
    fn first_acceptance_response_includes_nonce_without_already_accepted() {
        let response = AccountDeleteResponse {
            task_id: Some("task-2".into()),
            accepted_at: Some(8),
            already_accepted: None,
            nonce: Some("nonce-first".into()),
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(
            value,
            json!({"taskId": "task-2", "acceptedAt": 8, "nonce": "nonce-first"})
        );
        assert!(value.get("alreadyAccepted").is_none());
        assert_eq!(
            serde_json::from_value::<AccountDeleteResponse>(value).expect("deserialize"),
            response
        );
    }

    #[test]
    fn response_omits_nonce_when_absent() {
        let response = AccountDeleteResponse {
            task_id: Some("task-3".into()),
            accepted_at: Some(9),
            already_accepted: None,
            nonce: None,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value, json!({"taskId": "task-3", "acceptedAt": 9}));
        assert!(value.get("nonce").is_none());
    }

    #[test]
    fn delete_phases_serialize_to_expected_lowercase_strings() {
        let pairs = [
            (AccountDeletePhase::None, "none"),
            (AccountDeletePhase::Pending, "pending"),
            (AccountDeletePhase::Running, "running"),
            (AccountDeletePhase::Done, "done"),
            (AccountDeletePhase::Failed, "failed"),
            (AccountDeletePhase::Unconfirmed, "unconfirmed"),
        ];
        for (phase, wire) in pairs {
            assert_eq!(serde_json::to_value(phase).expect("serialize"), json!(wire));
            let decoded: AccountDeletePhase =
                serde_json::from_value(json!(wire)).expect("deserialize");
            assert_eq!(decoded, phase);
        }
        assert!(serde_json::from_value::<AccountDeletePhase>(json!("unknown")).is_err());
    }

    #[test]
    fn status_response_round_trips_with_camel_case_and_omits_absent_fields() {
        let full = AccountDeleteStatusResponse {
            phase: AccountDeletePhase::Done,
            task_id: Some("task-9".into()),
            accepted_at: Some(100),
            updated_at: Some(200),
            completed_at: Some(300),
        };
        let value = serde_json::to_value(&full).expect("serialize");
        assert_eq!(
            value,
            json!({
                "phase": "done",
                "taskId": "task-9",
                "acceptedAt": 100,
                "updatedAt": 200,
                "completedAt": 300
            })
        );
        assert_eq!(
            serde_json::from_value::<AccountDeleteStatusResponse>(value).expect("deserialize"),
            full
        );

        let minimal = AccountDeleteStatusResponse {
            phase: AccountDeletePhase::Pending,
            task_id: None,
            accepted_at: None,
            updated_at: None,
            completed_at: None,
        };
        let minimal_value = serde_json::to_value(&minimal).expect("serialize");
        assert_eq!(minimal_value, json!({"phase": "pending"}));
        assert_eq!(
            serde_json::from_value::<AccountDeleteStatusResponse>(json!({"phase": "pending"}))
                .expect("deserialize"),
            minimal
        );
        assert!(serde_json::from_value::<AccountDeleteStatusResponse>(json!({})).is_err());
    }
}
