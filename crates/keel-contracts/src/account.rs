//! Account deletion command (App Store 5.1.1(v)).
//!
//! `account_delete` verifies the local password. With `deleteServer=false` it
//! only wipes local data and returns no task. With `deleteServer=true` the
//! kernel first fetches a `purpose=delete` challenge, signs the delete object
//! and submits it; only after the server accepts does it wipe the local data.
//! If the network gate is already closed the request is never sent and only the
//! local data is wiped. A request that was sent and then failed returns
//! `NETWORK` without wiping, so the key pair stays available for a retry.
//!
//! The response's `taskId` is the server-side deletion task identifier. It is a
//! receipt only: the client never displays it and never polls task status.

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
/// `taskId` and `acceptedAt`, plus `alreadyAccepted` when the server matched an
/// existing deletion job.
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
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(
            value,
            json!({"taskId": "task-1", "acceptedAt": 7, "alreadyAccepted": true})
        );
        assert_eq!(
            serde_json::from_value::<AccountDeleteResponse>(value).expect("deserialize"),
            response
        );
    }
}
