use std::fmt;

use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::ErrorCode;
use crate::media::{MediaTaskPhase, MediaTaskStage};
use crate::messaging::{DeliveryStatus, is_valid_message_id};
use crate::vault::VaultLockReason;

pub const PUSH_WAKE_EVENT: &str = "push-wake";
pub const BIO_INVALIDATED_EVENT: &str = "bio-invalidated";
pub const APP_LOCKED_EVENT: &str = "app-locked";
pub const SOFT_LOCKED_EVENT: &str = "soft-locked";
pub const MEDIA_UPLOAD_PROGRESS_EVENT: &str = "media-upload-progress";
pub const MEDIA_DOWNLOAD_PROGRESS_EVENT: &str = "media-download-progress";
pub const MESSAGE_RECEIVED_EVENT: &str = "message-received";
pub const REQUEST_UPDATED_EVENT: &str = "request-updated";
pub const RECEIPT_UPDATED_EVENT: &str = "receipt-updated";
pub const RELATION_UPDATED_EVENT: &str = "relation-updated";
pub const SESSION_UPDATED_EVENT: &str = "session-updated";
pub const CONNECTION_ERROR_EVENT: &str = "connection-error";
pub const WS_STATUS_EVENT: &str = "ws-status";
pub const MESSAGES_EXPIRED_EVENT: &str = "messages-expired";

pub const UI_EVENTS: [&str; 14] = [
    PUSH_WAKE_EVENT,
    BIO_INVALIDATED_EVENT,
    APP_LOCKED_EVENT,
    SOFT_LOCKED_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT,
    MEDIA_DOWNLOAD_PROGRESS_EVENT,
    MESSAGE_RECEIVED_EVENT,
    REQUEST_UPDATED_EVENT,
    RECEIPT_UPDATED_EVENT,
    RELATION_UPDATED_EVENT,
    SESSION_UPDATED_EVENT,
    CONNECTION_ERROR_EVENT,
    WS_STATUS_EVENT,
    MESSAGES_EXPIRED_EVENT,
];

/// Notification-tap hint for the UI. Carries an optional canonical 22-char
/// base64url message id; absent or malformed values are treated as absent.
#[derive(Clone, PartialEq, Eq)]
pub struct PushWakePayload {
    pub message_id: Option<String>,
}

impl fmt::Debug for PushWakePayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushWakePayload")
            .field(
                "message_id",
                &self.message_id.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

impl Serialize for PushWakePayload {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        use serde::ser::SerializeStruct;

        let message_id = self
            .message_id
            .as_deref()
            .filter(|value| is_valid_message_id(value));
        let mut state =
            serializer.serialize_struct("PushWakePayload", usize::from(message_id.is_some()))?;
        if let Some(message_id) = message_id {
            state.serialize_field("messageId", message_id)?;
        }
        state.end()
    }
}

impl<'de> Deserialize<'de> for PushWakePayload {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            #[serde(default, deserialize_with = "deserialize_message_id")]
            message_id: Option<String>,
        }

        let wire = Wire::deserialize(deserializer)?;
        Ok(Self {
            message_id: wire.message_id,
        })
    }
}

fn deserialize_message_id<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    struct MessageIdVisitor;

    impl<'de> Visitor<'de> for MessageIdVisitor {
        type Value = Option<String>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("an optional canonical message id")
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(is_valid_message_id(value).then(|| value.to_owned()))
        }

        fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(is_valid_message_id(&value).then_some(value))
        }

        fn visit_none<E>(self) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: Deserializer<'de>,
        {
            deserializer.deserialize_any(self)
        }

        fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_bytes<E>(self, _value: &[u8]) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_byte_buf<E>(self, _value: Vec<u8>) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(None)
        }

        fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            while sequence.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }

    deserializer.deserialize_any(MessageIdVisitor)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftLockedPayload {}

/// Why the OS-protected biometric key can no longer be used.
///
/// Serialized with the same stable string as the matching command error code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BioInvalidatedCode {
    KeyInvalidated,
}

impl BioInvalidatedCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KeyInvalidated => ErrorCode::BiometricKeyInvalidated.as_str(),
        }
    }
}

const BIO_INVALIDATED_CODE_VARIANTS: [&str; 1] = [ErrorCode::BiometricKeyInvalidated.as_str()];

impl Serialize for BioInvalidatedCode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for BioInvalidatedCode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        if value == Self::KeyInvalidated.as_str() {
            Ok(Self::KeyInvalidated)
        } else {
            Err(serde::de::Error::unknown_variant(
                &value,
                &BIO_INVALIDATED_CODE_VARIANTS,
            ))
        }
    }
}

impl fmt::Display for BioInvalidatedCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BioInvalidatedPayload {
    pub code: BioInvalidatedCode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLockedPayload {
    pub reason: VaultLockReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadProgressPayload {
    pub task_id: String,
    pub upload_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    pub phase: MediaTaskPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<MediaTaskStage>,
    pub uploaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::error::CommandError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadProgressPayload {
    pub task_id: String,
    pub media_id: String,
    pub phase: MediaTaskPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<MediaTaskStage>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::error::CommandError>,
}

/// New message persisted by core; carries identifiers only, never plaintext.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageReceivedPayload {
    pub message_id: String,
    pub server_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_count: Option<u32>,
}

/// Messages were tombstoned locally after expiry; carries identifiers only,
/// never addresses, plaintext, keys, paths or timestamps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagesExpiredPayload {
    pub message_ids: Vec<String>,
    pub media_ids: Vec<String>,
}

/// Pending request count changed; UI refetches `request_list`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestUpdatedPayload {
    pub pending_count: u32,
}

/// Delivery receipt for an outgoing message; requestor results also arrive here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptUpdatedPayload {
    pub message_id: String,
    pub status: DeliveryStatus,
}

/// Block list changed; carries a count only, never an address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationUpdatedPayload {
    pub blocked_count: u32,
}

/// Login state changed (logout, session replaced, token expiry).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUpdatedPayload {
    pub logged_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_expires_at: Option<u64>,
}

/// The live connection's state as the supervisor sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WsConnectionState {
    Connected,
    Disconnected,
    Stopped,
}

/// Connection state snapshot for `ws-status` and `SessionStatus.connection`.
///
/// `attempt` and `retryInMs` are set on `Disconnected` (number of failed
/// attempts so far; delay before the next one), `closeCode` on `Stopped`.
/// Carries no URL, token or address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsStatusPayload {
    pub state: WsConnectionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_in_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub close_code: Option<u16>,
}

/// The live connection stopped and the client will not auto-reconnect; the
/// session and local data are kept. Carries the close code only.
pub use crate::messaging::ConnectionError as ConnectionErrorPayload;
