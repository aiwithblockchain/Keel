use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::ErrorCode;
use crate::messaging::DeliveryStatus;

/// Protocol version carried in every WebSocket frame.
pub const WS_PROTOCOL_VERSION: u8 = 1;

pub const WS_CLOSE_NORMAL: u16 = 1000;
pub const WS_CLOSE_GOING_AWAY: u16 = 1001;
pub const WS_CLOSE_TRY_AGAIN_LATER: u16 = 1013;
pub const WS_CLOSE_PROTOCOL_ERROR: u16 = 4400;
pub const WS_CLOSE_AUTH_FAILED: u16 = 4401;
pub const WS_CLOSE_FORBIDDEN: u16 = 4403;
pub const WS_CLOSE_AUTH_TIMEOUT: u16 = 4408;
pub const WS_CLOSE_SESSION_REPLACED: u16 = 4409;
pub const WS_CLOSE_RATE_LIMITED: u16 = 4429;
pub const WS_CLOSE_INTERNAL: u16 = 4500;

pub const WS_CLOSE_CODES: [u16; 10] = [
    WS_CLOSE_NORMAL,
    WS_CLOSE_GOING_AWAY,
    WS_CLOSE_TRY_AGAIN_LATER,
    WS_CLOSE_PROTOCOL_ERROR,
    WS_CLOSE_AUTH_FAILED,
    WS_CLOSE_FORBIDDEN,
    WS_CLOSE_AUTH_TIMEOUT,
    WS_CLOSE_SESSION_REPLACED,
    WS_CLOSE_RATE_LIMITED,
    WS_CLOSE_INTERNAL,
];

pub const WS_REQUEST_CHANGES: [&str; 3] = ["created", "accepted", "rejected"];
pub const WS_RELATION_CHANGES: [&str; 2] = ["blocked", "unblocked"];

/// Server may only send these error codes; the wire type accepts all 21.
pub const WS_SERVER_ERROR_CODES: [ErrorCode; 6] = [
    ErrorCode::AuthFailed,
    ErrorCode::Forbidden,
    ErrorCode::Network,
    ErrorCode::RateLimited,
    ErrorCode::Internal,
    ErrorCode::InvalidInput,
];

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct WsAuthData {
    pub access_token: String,
}

impl fmt::Debug for WsAuthData {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsAuthData")
            .field("access_token", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsAckData {
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsResumeData {
    pub after_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsEmpty {}

/// Server confirms authentication; no address or token is echoed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsAuthOkData {
    pub access_expires_at: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsMessageData {
    pub message_id: String,
    pub server_seq: u64,
    /// Outer envelope ciphertext (base64url), never logged.
    pub envelope: String,
    pub received_at: u64,
}

impl fmt::Debug for WsMessageData {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsMessageData")
            .field("message_id", &self.message_id)
            .field("server_seq", &self.server_seq)
            .field("envelope", &"<redacted>")
            .field("received_at", &self.received_at)
            .finish()
    }
}

/// Best-effort delivery receipt. Carries no `serverSeq`: missed receipts are
/// recovered via `POST /v1/messages/status` only; `message_list`/`sync_pull`
/// cover inbound content only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsReceiptData {
    pub message_id: String,
    pub status: DeliveryStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WsRequestChange {
    Created,
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsRequestData {
    pub change: WsRequestChange,
    pub pending_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WsRelationChange {
    Blocked,
    Unblocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsRelationData {
    pub change: WsRelationChange,
    pub blocked_count: u32,
}

/// Error frame; `code` accepts the 21 IPC error codes, but the server only
/// sends [`WS_SERVER_ERROR_CODES`]. `message` must not contain tokens,
/// addresses or plaintext; clients log `code` only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsErrorData {
    pub code: ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsResumeDoneData {
    /// Highest message sequence scanned; `receipt` frames are not replayed.
    pub last_seq: u64,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientFrame {
    Auth { v: u8, data: WsAuthData },
    Ack { v: u8, data: WsAckData },
    Resume { v: u8, data: WsResumeData },
    Ping { v: u8, data: WsEmpty },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerFrame {
    AuthOk { v: u8, data: WsAuthOkData },
    Message { v: u8, data: WsMessageData },
    Receipt { v: u8, data: WsReceiptData },
    Request { v: u8, data: WsRequestData },
    Relation { v: u8, data: WsRelationData },
    Error { v: u8, data: WsErrorData },
    ResumeDone { v: u8, data: WsResumeDoneData },
    Pong { v: u8, data: WsEmpty },
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn close_codes_are_unique_and_expected() {
        assert_eq!(WS_CLOSE_SESSION_REPLACED, 4409);
        assert_eq!(WS_CLOSE_CODES.len(), 10);
        let mut sorted = WS_CLOSE_CODES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), WS_CLOSE_CODES.len());
    }

    #[test]
    fn client_auth_frame_uses_snake_type_and_camel_fields() {
        let frame = WsClientFrame::Auth {
            v: WS_PROTOCOL_VERSION,
            data: WsAuthData {
                access_token: "secret".into(),
            },
        };
        assert_eq!(
            serde_json::to_value(&frame).unwrap(),
            json!({
                "type": "auth",
                "v": 1,
                "data": { "accessToken": "secret" }
            })
        );
        let debug = format!("{frame:?}");
        assert!(!debug.contains("secret"));
    }

    #[test]
    fn message_frame_debug_redacts_envelope() {
        let data = WsMessageData {
            message_id: "m-1".into(),
            server_seq: 7,
            envelope: "ciphertext".into(),
            received_at: 1_700_000_000_000,
        };
        let debug = format!("{data:?}");
        assert!(!debug.contains("ciphertext"));

        let frame = WsServerFrame::Message {
            v: WS_PROTOCOL_VERSION,
            data,
        };
        assert!(!format!("{frame:?}").contains("ciphertext"));
    }

    #[test]
    fn auth_data_zeroizes_on_drop() {
        fn assert_zeroize_on_drop<T: zeroize::ZeroizeOnDrop>() {}
        assert_zeroize_on_drop::<WsAuthData>();
    }

    #[test]
    fn frame_vectors_match_contract_json() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../docs/contract/vectors/ws-frames.json"
        ));
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(doc["version"], WS_PROTOCOL_VERSION);
        let frames = doc["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 12);
        let mut types = Vec::new();
        for entry in frames {
            let direction = entry["direction"].as_str().unwrap();
            let expected = &entry["frame"];
            types.push(expected["type"].as_str().unwrap().to_string());
            let actual = match direction {
                "client" => serde_json::to_value(
                    serde_json::from_value::<WsClientFrame>(expected.clone()).unwrap(),
                )
                .unwrap(),
                "server" => serde_json::to_value(
                    serde_json::from_value::<WsServerFrame>(expected.clone()).unwrap(),
                )
                .unwrap(),
                other => panic!("unknown direction {other}"),
            };
            assert_eq!(&actual, expected, "vector {}", entry["name"]);
        }
        types.sort();
        types.dedup();
        assert_eq!(types.len(), 12);
    }
}
