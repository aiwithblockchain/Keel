//! Messaging MVP contract DTOs (frozen at CONTRACT_VERSION 4, S0a + S0b).
//!
//! Requests and responses use `camelCase` JSON. Message text and previews are
//! local plaintext: `Debug` never prints them, and `message_send` zeroizes its
//! text on drop.

use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::events::WsStatusPayload;
use crate::media::MediaKind;
use crate::settings::deserialize_some;

/// Relationship between this account and a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum Relation {
    None,
    Requested,
    Accepted,
    Rejected,
    Blocked,
}

/// Whether `value` is a 22-character base64url message id (`^[A-Za-z0-9_-]{22}$`).
pub fn is_valid_message_id(value: &str) -> bool {
    value.len() == 22
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Direction of a stored message relative to this account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MessageDirection {
    In,
    Out,
}

/// Local delivery state of a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MessageStatus {
    Sending,
    Sent,
    Delivered,
    Expired,
    Failed,
}

/// Why a locally persisted outgoing row failed. IPC only; the server never
/// produces or serializes this field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MessageFailureKind {
    Network,
    Terminal,
    Blocked,
}

impl MessageKind {
    /// Kinds this client may put into a request; `Unknown` exists only on
    /// inbound message DTOs and must never be sent.
    pub const fn is_sendable(self) -> bool {
        matches!(self, Self::Text | Self::Media)
    }
}

/// Rejects `Unknown` at the `message_send` input boundary. The command table
/// is unchanged; only the payload vocabulary narrows.
fn deserialize_sendable_kind<'de, D>(deserializer: D) -> Result<MessageKind, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let kind = MessageKind::deserialize(deserializer)?;
    if !kind.is_sendable() {
        return Err(serde::de::Error::custom(
            "message_send accepts only the text and media kinds",
        ));
    }
    Ok(kind)
}

/// Message kind accepted by `message_send` in this phase.
///
/// The wire form for known kinds is a bare string, `"text"` / `"media"`. An
/// inner kind this client does not know travels as
/// `{ "kind": "unknown", "innerKind": N }`, so an older client can render an
/// "update the app" row instead of an empty bubble.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum MessageKind {
    #[default]
    Text,
    /// Outer envelope `kind=2`; image/voice is only visible in the encrypted
    /// inner payload.
    Media,
    /// An inner kind this client cannot render. Produced only for inbound
    /// rows; never accepted as a `message_send` input.
    Unknown { inner_kind: u64 },
}

impl Serialize for MessageKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match *self {
            Self::Text => serializer.serialize_str("text"),
            Self::Media => serializer.serialize_str("media"),
            Self::Unknown { inner_kind } => {
                use serde::ser::SerializeStruct;
                let mut state = serializer.serialize_struct("MessageKind", 2)?;
                state.serialize_field("kind", "unknown")?;
                state.serialize_field("innerKind", &inner_kind)?;
                state.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for MessageKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Repr {
            Known(String),
            Unknown(UnknownRepr),
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct UnknownRepr {
            kind: String,
            inner_kind: u64,
        }

        match Repr::deserialize(deserializer)? {
            Repr::Known(name) => match name.as_str() {
                "text" => Ok(Self::Text),
                "media" => Ok(Self::Media),
                other => Err(serde::de::Error::unknown_variant(other, &["text", "media"])),
            },
            Repr::Unknown(repr) => {
                if repr.kind != "unknown" {
                    return Err(serde::de::Error::unknown_variant(
                        &repr.kind,
                        &["text", "media", "unknown"],
                    ));
                }
                Ok(Self::Unknown {
                    inner_kind: repr.inner_kind,
                })
            }
        }
    }
}

/// Server-authoritative delivery state for outgoing messages.
///
/// Used by WS `receipt`, IPC `receipt-updated`, and `POST /v1/messages/status`.
/// Local message rows keep using [`MessageStatus`]; map with
/// [`DeliveryStatus::to_message_status`] and never infer backwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum DeliveryStatus {
    Delivered,
    Undelivered,
    Expired,
}

impl DeliveryStatus {
    /// Fixed mapping: `delivered → delivered`, `undelivered → failed`
    /// (UI shows a generic "not delivered"), `expired → expired`.
    pub const fn to_message_status(self) -> MessageStatus {
        match self {
            Self::Delivered => MessageStatus::Delivered,
            Self::Undelivered => MessageStatus::Failed,
            Self::Expired => MessageStatus::Expired,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkEnableResponse {
    pub enabled: bool,
}

/// Read-only reachability result. Any HTTP response counts as reachable; the
/// probe never decodes a body, so there is no status, code, or payload here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkProbeResponse {
    pub reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
}

/// Why the live WS connection stopped without ending the session.
///
/// `closeCode` is the WS close code; close codes stay outside the IPC error
/// codes. `at` is the local wall-clock time in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionError {
    pub close_code: u16,
    pub at: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    pub logged_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_expires_at: Option<u64>,
    /// Set when a terminal connection failure stopped the live stream while
    /// the session stayed logged in; cleared once a later connection
    /// authenticates.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_error: Option<ConnectionError>,
    /// Latest live-connection state snapshot. The `ws-status` event is the
    /// authoritative live signal; this field only lets a cold read catch up.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<WsStatusPayload>,
}

impl fmt::Debug for SessionStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionStatus")
            .field("address", &self.address.as_ref().map(|_| "<redacted>"))
            .field("logged_in", &self.logged_in)
            .field("access_expires_at", &self.access_expires_at)
            .field("refresh_expires_at", &self.refresh_expires_at)
            .field("connection_error", &self.connection_error)
            .field("connection", &self.connection)
            .finish()
    }
}

/// `session_login` takes no IPC parameters: core requests the challenge and
/// signs it locally, so challenge id and signature never cross the IPC boundary.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionLoginRequest {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogoutResponse {
    pub logged_out: bool,
}

/// One media attachment of a message. The same shape is used when sending
/// (`message_send` references already-uploaded objects) and on the `Message`
/// DTO for bubble rendering. Content keys, secretstream headers, ciphertext
/// hashes and plaintext never appear here.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAttachment {
    pub attachment_id: String,
    pub kind: MediaKind,
    pub mime: String,
    pub plaintext_size: u64,
    /// Main object's `mediaId` from `media_upload`; also the inner `obj`.
    pub media_id: String,
    /// Preview object's `mediaId` (image only), from a `variant:"preview"`
    /// upload. Reserved for compatibility; this client never sets it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_media_id: Option<String>,
    /// Optional display filename from the decrypted inner `atts[].fn`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

impl fmt::Debug for MessageAttachment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageAttachment")
            .field("attachment_id", &"<id>")
            .field("kind", &self.kind)
            .field("mime", &"<redacted>")
            .field("plaintext_size", &self.plaintext_size)
            .field("media_id", &"<id>")
            .field(
                "preview_media_id",
                &self.preview_media_id.as_ref().map(|_| "<set>"),
            )
            .field("filename", &self.filename.as_ref().map(|_| "<redacted>"))
            .field("duration_ms", &self.duration_ms)
            .field("width", &self.width)
            .field("height", &self.height)
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendRequest {
    pub to: String,
    pub client_id: String,
    #[zeroize(skip)]
    #[serde(deserialize_with = "deserialize_sendable_kind")]
    pub kind: MessageKind,
    /// Text body for `kind:"text"` (required, 1..=MAX_TEXT_BYTES); caption for
    /// `kind:"media"` (optional, same byte cap).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Required and non-empty for `kind:"media"`; absent for `kind:"text"`.
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,
    /// Optional target message id (canonical 22-char base64url) this message
    /// replies to.
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

impl fmt::Debug for MessageSendRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageSendRequest")
            .field("to", &"<redacted>")
            .field("client_id", &"<id>")
            .field("kind", &self.kind)
            .field("text", &self.text.as_ref().map(|_| "<redacted>"))
            .field("attachments", &self.attachments.as_ref().map(Vec::len))
            .field("reply_to", &self.reply_to.as_ref().map(|_| "<id>"))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendResponse {
    pub id: String,
    pub status: MessageStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<u64>,
}

impl fmt::Debug for MessageSendResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageSendResponse")
            .field("id", &"<id>")
            .field("status", &self.status)
            .field("sent_at", &self.sent_at)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRetryRequest {
    pub id: String,
}

impl fmt::Debug for MessageRetryRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageRetryRequest")
            .field("id", &"<id>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRetryResponse {
    pub id: String,
    pub status: MessageStatus,
}

impl fmt::Debug for MessageRetryResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageRetryResponse")
            .field("id", &"<id>")
            .field("status", &self.status)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAckRequest {
    pub ids: Vec<String>,
}

impl fmt::Debug for MessageAckRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageAckRequest")
            .field("ids", &format_args!("<{} ids>", self.ids.len()))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAckResponse {
    pub acked: Vec<String>,
}

impl fmt::Debug for MessageAckResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageAckResponse")
            .field("acked", &format_args!("<{} ids>", self.acked.len()))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePeerGetRequest {
    pub message_id: String,
}

impl fmt::Debug for MessagePeerGetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessagePeerGetRequest")
            .field("message_id", &"<id>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePeerGetResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<Relation>,
}

impl fmt::Debug for MessagePeerGetResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessagePeerGetResponse")
            .field("address", &self.address.as_ref().map(|_| "<redacted>"))
            .field("relation", &self.relation)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageListRequest {
    pub address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    pub limit: u32,
}

impl fmt::Debug for MessageListRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageListRequest")
            .field("address", &"<redacted>")
            .field("before_seq", &self.before_seq)
            .field("limit", &self.limit)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub address: String,
    #[serde(rename = "direction")]
    pub direction: MessageDirection,
    pub status: MessageStatus,
    #[serde(default)]
    pub kind: MessageKind,
    pub sent_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<u64>,
    /// Conversation-local monotonic sequence; the `beforeSeq` page cursor.
    /// IPC only — never part of the server wire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_seq: Option<u64>,
    /// Text body; for media messages this is the optional caption.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Ordered attachment metadata for media messages; never contains keys,
    /// headers or ciphertext.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,
    /// True when auto-decrypt is off: content fields are omitted and must be
    /// obtained through `message_reveal`. Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed: Option<bool>,
    /// True on an inbound row whose frame bytes failed terminally: the core
    /// keeps a placeholder row so the stream advances, and the client renders
    /// a system row instead of content. IPC only; absent everywhere else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undecodable: Option<bool>,
    /// Outgoing rows carry their send idempotency key so the UI can match a
    /// persisted row to its optimistic bubble. IPC only; absent inbound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Failure classification for locally persisted failed rows. IPC only;
    /// omitted for non-failed and legacy rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<MessageFailureKind>,
    /// Unix epoch milliseconds when the server received this outgoing message,
    /// same unit as `sent_at`. IPC only; set only for outgoing rows with
    /// status `sent`/`delivered`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub received_at: Option<u64>,
    /// Target message id (canonical 22-char base64url) this message replies
    /// to. IPC only; present only when decrypted content carried a valid reply
    /// reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

impl fmt::Debug for Message {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Message")
            .field("id", &"<id>")
            .field("address", &"<redacted>")
            .field("direction", &self.direction)
            .field("status", &self.status)
            .field("kind", &self.kind)
            .field("sent_at", &self.sent_at)
            .field("server_seq", &self.server_seq)
            .field("local_seq", &self.local_seq)
            .field("text", &self.text.as_ref().map(|_| "<redacted>"))
            .field("attachments", &self.attachments.as_ref().map(Vec::len))
            .field("sealed", &self.sealed)
            .field("undecodable", &self.undecodable)
            .field("client_id", &self.client_id.as_ref().map(|_| "<set>"))
            .field("failure_kind", &self.failure_kind)
            .field("received_at", &self.received_at)
            .field("reply_to", &self.reply_to.as_ref().map(|_| "<id>"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageListResponse {
    pub messages: Vec<Message>,
    pub has_more: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevealRequest {
    pub address: String,
    pub message_id: String,
}

impl fmt::Debug for MessageRevealRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageRevealRequest")
            .field("address", &"<redacted>")
            .field("message_id", &"<id>")
            .finish()
    }
}

/// Decrypted content for one message. Carries no read/status/timestamp fields,
/// so revealing never changes message state. The text is zeroized on drop.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevealResponse {
    #[zeroize(skip)]
    pub id: String,
    #[zeroize(skip)]
    pub kind: MessageKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,
    /// Target message id (canonical 22-char base64url) this message replies
    /// to, when the inner carried a valid reply reference.
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

impl fmt::Debug for MessageRevealResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageRevealResponse")
            .field("id", &"<id>")
            .field("kind", &self.kind)
            .field("text", &self.text.as_ref().map(|_| "<redacted>"))
            .field("attachments", &self.attachments.as_ref().map(Vec::len))
            .field("reply_to", &self.reply_to.as_ref().map(|_| "<id>"))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub address: String,
    pub unread: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<u64>,
    pub relation: Relation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_preview: Option<String>,
    /// Status of the newest message in the conversation; lets the list show
    /// `failed`/`expired` without opening the chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_status: Option<MessageStatus>,
    /// Peer's nickname from the last message that carried one (kernel-checked).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_nickname: Option<String>,
    /// Effective peer avatar: the id the peer last sent, else the kernel-derived
    /// default. Always present; the UI only renders it.
    pub peer_avatar_id: u32,
    pub peer_avatar_source: AvatarSource,
    /// Local-only note for this peer; never leaves the device.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_note: Option<String>,
    /// Local-only pin preference; mutually exclusive with folded.
    #[serde(default)]
    pub pinned: bool,
    /// Local-only fold preference; mutually exclusive with pinned.
    #[serde(default)]
    pub folded: bool,
    /// Local-only manual unread marker.
    #[serde(default)]
    pub marked_unread: bool,
}

impl fmt::Debug for ConversationSummary {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationSummary")
            .field("address", &"<redacted>")
            .field("unread", &self.unread)
            .field("last_message_at", &self.last_message_at)
            .field("relation", &self.relation)
            .field(
                "last_preview",
                &self.last_preview.as_ref().map(|_| "<redacted>"),
            )
            .field("last_message_status", &self.last_message_status)
            .field(
                "peer_nickname",
                &self.peer_nickname.as_ref().map(|_| "<redacted>"),
            )
            .field("peer_avatar_id", &self.peer_avatar_id)
            .field("peer_avatar_source", &self.peer_avatar_source)
            .field("peer_note", &self.peer_note.as_ref().map(|_| "<redacted>"))
            .field("pinned", &self.pinned)
            .field("folded", &self.folded)
            .field("marked_unread", &self.marked_unread)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationListResponse {
    pub conversations: Vec<ConversationSummary>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMarkReadResponse {
    pub address: String,
    pub unread: u32,
}

impl fmt::Debug for ConversationMarkReadResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationMarkReadResponse")
            .field("address", &"<redacted>")
            .field("unread", &self.unread)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationPinSetRequest {
    pub address: String,
    pub pinned: bool,
}

impl fmt::Debug for ConversationPinSetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationPinSetRequest")
            .field("address", &"<redacted>")
            .field("pinned", &self.pinned)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationFoldSetRequest {
    pub address: String,
    pub folded: bool,
}

impl fmt::Debug for ConversationFoldSetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationFoldSetRequest")
            .field("address", &"<redacted>")
            .field("folded", &self.folded)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMarkedUnreadSetRequest {
    pub address: String,
    pub marked_unread: bool,
}

impl fmt::Debug for ConversationMarkedUnreadSetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationMarkedUnreadSetRequest")
            .field("address", &"<redacted>")
            .field("marked_unread", &self.marked_unread)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationLocalDeleteRequest {
    pub address: String,
}

impl fmt::Debug for ConversationLocalDeleteRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationLocalDeleteRequest")
            .field("address", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationPreferenceResponse {
    pub address: String,
    pub pinned: bool,
    pub folded: bool,
    pub marked_unread: bool,
}

impl fmt::Debug for ConversationPreferenceResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationPreferenceResponse")
            .field("address", &"<redacted>")
            .field("pinned", &self.pinned)
            .field("folded", &self.folded)
            .field("marked_unread", &self.marked_unread)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationLocalDeleteResponse {
    pub address: String,
}

impl fmt::Debug for ConversationLocalDeleteResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationLocalDeleteResponse")
            .field("address", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPullRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// One incremental change. Final field set is frozen in S0b.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChange {
    pub address: String,
    pub server_seq: u64,
    pub id: String,
}

impl fmt::Debug for SyncChange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncChange")
            .field("address", &"<redacted>")
            .field("server_seq", &self.server_seq)
            .field("id", &"<id>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPullResponse {
    pub changes: Vec<SyncChange>,
    pub next_cursor: String,
    pub resync: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRequest {
    pub id: String,
    pub peer: String,
    pub received_at: u64,
    /// Locally decrypted preview of the peer's latest inbound text; filled by
    /// core in memory, never persisted and never part of the server wire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// Message id of the row used for `preview`; filled locally by core, never
    /// part of the server wire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_message_id: Option<String>,
    /// Local spam-filter verdict computed by core from that same preview row.
    #[serde(default)]
    pub filtered: bool,
    /// Nickname carried by that inbound message, if any (kernel-checked).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_nickname: Option<String>,
    /// Effective peer avatar, filled locally by core from the peer profile
    /// snapshot and derived default; never part of the server wire.
    #[serde(default)]
    pub peer_avatar_id: u32,
}

impl fmt::Debug for MessageRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageRequest")
            .field("id", &"<id>")
            .field("peer", &"<redacted>")
            .field("received_at", &self.received_at)
            .field("preview", &self.preview.as_ref().map(|_| "<redacted>"))
            .field(
                "preview_message_id",
                &self.preview_message_id.as_ref().map(|_| "<id>"),
            )
            .field("filtered", &self.filtered)
            .field(
                "peer_nickname",
                &self.peer_nickname.as_ref().map(|_| "<redacted>"),
            )
            .field("peer_avatar_id", &self.peer_avatar_id)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestListResponse {
    pub requests: Vec<MessageRequest>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestAcceptRequest {
    pub peer: String,
}

impl fmt::Debug for RequestAcceptRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RequestAcceptRequest")
            .field("peer", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRejectRequest {
    pub peer: String,
}

impl fmt::Debug for RequestRejectRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RequestRejectRequest")
            .field("peer", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRejectResponse {
    pub blocked_at: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRequest {
    pub address: String,
}

impl fmt::Debug for BlockRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BlockRequest")
            .field("address", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedAddress {
    pub address: String,
    pub blocked_at: u64,
}

impl fmt::Debug for BlockedAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BlockedAddress")
            .field("address", &"<redacted>")
            .field("blocked_at", &self.blocked_at)
            .finish()
    }
}

/// `block_remove` result. The timestamp is absent when the address was not
/// blocked, so the command is idempotent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRemoveResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unblocked_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockListResponse {
    pub blocks: Vec<BlockedAddress>,
}

/// Optional arguments to `block_list`. `localOnly` reads the local cache
/// without touching the network; omitted/false calibrates against `/v1/block`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockListRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_only: Option<bool>,
}

/// One page of `GET /v1/relations` (contract §10.1). `cursor` is the previous
/// response's `next`, passed back verbatim; absent starts from the beginning.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationsSyncRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

impl fmt::Debug for RelationsSyncRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelationsSyncRequest")
            .field("cursor", &self.cursor.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// Result of merging one relations page. `updated` counts the local rows whose
/// state actually changed; `next` is present only while more pages remain.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationsSyncResponse {
    pub updated: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

impl fmt::Debug for RelationsSyncResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelationsSyncResponse")
            .field("updated", &self.updated)
            .field("next", &self.next.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryLookupRequest {
    pub address: String,
}

impl fmt::Debug for DirectoryLookupRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DirectoryLookupRequest")
            .field("address", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryLookupResponse {
    pub address: String,
    pub exists: bool,
    pub suites: Vec<u8>,
}

impl fmt::Debug for DirectoryLookupResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DirectoryLookupResponse")
            .field("address", &"<redacted>")
            .field("exists", &self.exists)
            .field("suites", &self.suites)
            .finish()
    }
}

/// Sender-side status query. At most 200 ids per request.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatusRequest {
    pub ids: Vec<String>,
}

impl fmt::Debug for MessageStatusRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageStatusRequest")
            .field("ids", &format_args!("<{} ids>", self.ids.len()))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatusEntry {
    pub id: String,
    pub status: DeliveryStatus,
}

impl fmt::Debug for MessageStatusEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageStatusEntry")
            .field("id", &"<id>")
            .field("status", &self.status)
            .finish()
    }
}

/// Only messages sent by the caller are returned; other ids are omitted.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatusResponse {
    pub statuses: Vec<MessageStatusEntry>,
}

impl fmt::Debug for MessageStatusResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageStatusResponse")
            .field(
                "statuses",
                &format_args!("<{} entries>", self.statuses.len()),
            )
            .finish()
    }
}

/// Size of the preset avatar pool. The kernel derives default avatars with
/// this fixed modulus and never reads the UI manifest; the UI maps the integer
/// id onto its manifest entries. Expanding the pool beyond this needs a design
/// change (the release gate pins 144).
pub const AVATAR_POOL_SIZE: u32 = 144;

/// Where a profile's effective avatar id came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum AvatarSource {
    /// The user picked this id explicitly.
    Set,
    /// Derived from the canonical address by the kernel.
    Derived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileGetRequest {}

/// This device's own profile as exposed to the UI. `avatar_id` is the stored
/// selection (absent when none), while `effective_avatar_id`/`avatar_source`
/// describe what the UI should render.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileGetResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_id: Option<u32>,
    pub effective_avatar_id: u32,
    pub avatar_source: AvatarSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

impl fmt::Debug for ProfileGetResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProfileGetResponse")
            .field("nickname", &self.nickname.as_ref().map(|_| "<redacted>"))
            .field("avatar_id", &self.avatar_id)
            .field("effective_avatar_id", &self.effective_avatar_id)
            .field("avatar_source", &self.avatar_source)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

/// Wire shape: an absent key leaves the field unchanged, an explicit `null`
/// clears it. `nickname: ""` is `INVALID_INPUT`; an empty note deletes the row.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSetRequest {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some"
    )]
    pub nickname: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some"
    )]
    pub avatar_id: Option<Option<u32>>,
}

impl fmt::Debug for ProfileSetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProfileSetRequest")
            .field("nickname", &self.nickname.as_ref().map(|_| "<redacted>"))
            .field("avatar_id", &self.avatar_id)
            .finish()
    }
}

/// `profile_set` answers with the same shape as `profile_get`.
pub type ProfileSetResponse = ProfileGetResponse;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerProfileGetRequest {
    pub peer: String,
}

impl fmt::Debug for PeerProfileGetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PeerProfileGetRequest")
            .field("peer", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerProfileGetResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_id: Option<u32>,
    pub effective_avatar_id: u32,
    pub avatar_source: AvatarSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl fmt::Debug for PeerProfileGetResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PeerProfileGetResponse")
            .field("nickname", &self.nickname.as_ref().map(|_| "<redacted>"))
            .field("avatar_id", &self.avatar_id)
            .field("effective_avatar_id", &self.effective_avatar_id)
            .field("avatar_source", &self.avatar_source)
            .field("note", &self.note.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// `note` absent keeps the stored note; `null` or an empty string deletes it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactNoteSetRequest {
    pub peer: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some"
    )]
    pub note: Option<Option<String>>,
}

impl fmt::Debug for ContactNoteSetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContactNoteSetRequest")
            .field("peer", &"<redacted>")
            .field("note", &self.note.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactNoteSetResponse {
    pub peer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

impl fmt::Debug for ContactNoteSetResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContactNoteSetResponse")
            .field("peer", &"<redacted>")
            .field("note", &self.note.as_ref().map(|_| "<redacted>"))
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SECRET_MESSAGE_ID: &str = "QkJCQkJCQkJCQkJCQkJCQg";
    const SECRET_MESSAGE_ID_2: &str = "YWJjZGVmZ2hpamtsbW5vcA";
    const SECRET_ADDRESS: &str = "kl1secretpeeraddress";
    const SECRET_PEER: &str = "kl1secretpeer";
    const SECRET_TEXT: &str = "secret message text";
    const SECRET_NICKNAME: &str = "secret nickname";
    const SECRET_NOTE: &str = "secret local note";
    const SECRET_ATTACHMENT_ID: &str = "secret-attachment-id";
    const SECRET_MEDIA_ID: &str = "secret-media-id";
    const SECRET_PREVIEW_MEDIA_ID: &str = "secret-preview-media-id";
    const SECRET_FILE_NAME: &str = "secret-filename.jpg";
    const SECRET_MIME: &str = "image/secret-mime";

    /// Asserts a `Debug` rendering contains none of `secrets` and still carries
    /// the expected redaction placeholders.
    fn assert_debug_redacted(label: &str, debug: &str, secrets: &[&str], placeholders: &[&str]) {
        for secret in secrets {
            assert!(
                !debug.contains(secret),
                "{label} Debug leaked {secret:?}: {debug}"
            );
        }
        for placeholder in placeholders {
            assert!(
                debug.contains(placeholder),
                "{label} Debug missing {placeholder:?}: {debug}"
            );
        }
    }

    #[test]
    fn message_send_uses_camel_case_and_redacts_text() {
        let request = MessageSendRequest {
            to: "keel1peer".to_string(),
            client_id: "c1".to_string(),
            kind: MessageKind::Text,
            text: Some("hello".to_string()),
            attachments: None,
            reply_to: None,
        };
        let value = serde_json::to_value(&request).expect("serialize");
        assert_eq!(
            value,
            json!({ "to": "keel1peer", "clientId": "c1", "kind": "text", "text": "hello" })
        );
        let debug = format!("{request:?}");
        assert!(!debug.contains("hello"));
        assert!(!debug.contains("keel1peer"));
    }

    #[test]
    fn media_message_send_carries_attachment_refs_without_keys() {
        let request = MessageSendRequest {
            to: "keel1peer".to_string(),
            client_id: "c1".to_string(),
            kind: MessageKind::Media,
            text: Some("caption".to_string()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".to_string(),
                kind: MediaKind::Image,
                mime: "image/jpeg".to_string(),
                plaintext_size: 12,
                media_id: "media-1".to_string(),
                preview_media_id: Some("media-2".to_string()),
                filename: None,
                duration_ms: None,
                width: Some(640),
                height: Some(480),
            }]),
            reply_to: None,
        };
        let value = serde_json::to_value(&request).expect("serialize");
        assert_eq!(value["kind"], json!("media"));
        assert_eq!(value["text"], json!("caption"));
        assert_eq!(value["attachments"][0]["attachmentId"], json!("att-1"));
        assert_eq!(value["attachments"][0]["kind"], json!("image"));
        assert_eq!(value["attachments"][0]["mediaId"], json!("media-1"));
        assert_eq!(value["attachments"][0]["previewMediaId"], json!("media-2"));
        assert_eq!(value["attachments"][0]["plaintextSize"], json!(12));
        // Keys, headers, hashes and plaintext are never part of this DTO.
        let object = value["attachments"][0]
            .as_object()
            .expect("attachment object");
        for field in ["k", "hdr", "sha", "bytes"] {
            assert!(!object.contains_key(field));
        }

        let debug = format!("{request:?}");
        assert!(!debug.contains("caption"));
        assert!(!debug.contains("image/jpeg"));
        // The request Debug is count-only: attachment count is shown, the
        // opaque attachment/media ids are not.
        assert!(debug.contains("attachments: Some(1)"));
        assert!(!debug.contains("att-1"));
        assert!(!debug.contains("media-1"));
    }

    #[test]
    fn message_local_seq_is_an_optional_ipc_cursor() {
        let without: Message = serde_json::from_value(json!({
            "id": "m1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "sentAt": 1,
            "serverSeq": 2,
        }))
        .expect("decode without cursor");
        assert!(without.local_seq.is_none());
        // Unset means absent, so the field never leaks onto the server wire.
        assert!(
            serde_json::to_value(&without)
                .expect("encode")
                .get("localSeq")
                .is_none()
        );

        let with_cursor: Message = serde_json::from_value(json!({
            "id": "m1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "sentAt": 1,
            "localSeq": 7,
        }))
        .expect("decode with cursor");
        assert_eq!(with_cursor.local_seq, Some(7));
        assert_eq!(
            serde_json::to_value(&with_cursor).expect("encode")["localSeq"],
            json!(7)
        );
    }

    #[test]
    fn message_and_conversation_redact_plaintext() {
        let message = Message {
            id: "m1".to_string(),
            address: "keel1peer".to_string(),
            direction: MessageDirection::In,
            status: MessageStatus::Delivered,
            kind: MessageKind::Text,
            sent_at: 1,
            server_seq: Some(2),
            local_seq: Some(3),
            text: Some("secret text".to_string()),
            attachments: None,
            sealed: None,
            undecodable: None,
            client_id: None,
            failure_kind: None,
            received_at: None,
            reply_to: None,
        };
        let debug = format!("{message:?}");
        assert!(!debug.contains("secret text"));
        assert!(!debug.contains("keel1peer"));

        let conversation = ConversationSummary {
            address: "keel1peer".to_string(),
            unread: 1,
            last_message_at: Some(3),
            relation: Relation::Accepted,
            last_preview: Some("preview text".to_string()),
            last_message_status: Some(MessageStatus::Expired),
            peer_nickname: Some("secret nickname".to_string()),
            peer_avatar_id: 7,
            peer_avatar_source: AvatarSource::Derived,
            peer_note: Some("note text".to_string()),
            pinned: true,
            folded: false,
            marked_unread: true,
        };
        let debug = format!("{conversation:?}");
        assert!(!debug.contains("preview text"));
        assert!(!debug.contains("keel1peer"));
        assert!(!debug.contains("secret nickname"));
        assert!(!debug.contains("note text"));
        assert!(debug.contains("pinned: true"));
        assert!(debug.contains("marked_unread: true"));
    }

    #[test]
    fn conversation_preferences_serialize_camel_case_and_default_false() {
        assert_eq!(
            serde_json::to_value(ConversationPreferenceResponse {
                address: "keel1peer".into(),
                pinned: true,
                folded: false,
                marked_unread: true,
            })
            .unwrap(),
            json!({
                "address": "keel1peer",
                "pinned": true,
                "folded": false,
                "markedUnread": true,
            })
        );
        assert_eq!(
            serde_json::to_value(ConversationPinSetRequest {
                address: "keel1peer".into(),
                pinned: true,
            })
            .unwrap(),
            json!({ "address": "keel1peer", "pinned": true })
        );
        assert_eq!(
            serde_json::to_value(ConversationFoldSetRequest {
                address: "keel1peer".into(),
                folded: true,
            })
            .unwrap(),
            json!({ "address": "keel1peer", "folded": true })
        );
        assert_eq!(
            serde_json::to_value(ConversationMarkedUnreadSetRequest {
                address: "keel1peer".into(),
                marked_unread: true,
            })
            .unwrap(),
            json!({ "address": "keel1peer", "markedUnread": true })
        );
        assert_eq!(
            serde_json::to_value(ConversationLocalDeleteRequest {
                address: "keel1peer".into(),
            })
            .unwrap(),
            json!({ "address": "keel1peer" })
        );
        assert_eq!(
            serde_json::to_value(ConversationLocalDeleteResponse {
                address: "keel1peer".into(),
            })
            .unwrap(),
            json!({ "address": "keel1peer" })
        );

        let summary = ConversationSummary {
            address: "keel1peer".into(),
            unread: 0,
            last_message_at: None,
            relation: Relation::Accepted,
            last_preview: None,
            last_message_status: None,
            peer_nickname: None,
            peer_avatar_id: 0,
            peer_avatar_source: AvatarSource::Derived,
            peer_note: None,
            pinned: false,
            folded: false,
            marked_unread: false,
        };
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(value["pinned"], json!(false));
        assert_eq!(value["folded"], json!(false));
        assert_eq!(value["markedUnread"], json!(false));

        let legacy: ConversationSummary = serde_json::from_value(json!({
            "address": "keel1peer",
            "unread": 0,
            "relation": "accepted",
            "peerAvatarId": 0,
            "peerAvatarSource": "derived",
        }))
        .unwrap();
        assert!(!legacy.pinned);
        assert!(!legacy.folded);
        assert!(!legacy.marked_unread);
    }

    #[test]
    fn status_snapshots_use_camel_case() {
        let status = SessionStatus {
            address: None,
            logged_in: false,
            access_expires_at: Some(10),
            refresh_expires_at: None,
            connection_error: None,
            connection: None,
        };
        assert_eq!(
            serde_json::to_value(&status).expect("serialize"),
            json!({ "loggedIn": false, "accessExpiresAt": 10 })
        );
        let failed = SessionStatus {
            address: None,
            logged_in: true,
            access_expires_at: None,
            refresh_expires_at: None,
            connection_error: Some(ConnectionError {
                close_code: 4400,
                at: 7,
            }),
            connection: None,
        };
        assert_eq!(
            serde_json::to_value(&failed).expect("serialize"),
            json!({
                "loggedIn": true,
                "connectionError": { "closeCode": 4400, "at": 7 }
            })
        );
    }

    #[test]
    fn message_send_zeroizes_text() {
        let mut request = MessageSendRequest {
            to: "keel1peer".to_string(),
            client_id: "c1".to_string(),
            kind: MessageKind::Text,
            text: Some("leave no trace".to_string()),
            attachments: None,
            reply_to: Some(SECRET_MESSAGE_ID.to_string()),
        };
        request.zeroize();
        assert!(request.text.as_deref().is_none_or(str::is_empty));
        // `reply_to` is `#[zeroize(skip)]`: the id is not plaintext and stays.
        assert_eq!(request.reply_to.as_deref(), Some(SECRET_MESSAGE_ID));
    }

    #[test]
    fn address_bearing_dtos_redact_debug() {
        let secret = "keel1secretaddress";
        let requests: Vec<String> = vec![
            format!(
                "{:?}",
                MessageListRequest {
                    address: secret.into(),
                    before_seq: None,
                    limit: 20,
                }
            ),
            format!(
                "{:?}",
                ConversationMarkReadResponse {
                    address: secret.into(),
                    unread: 0,
                }
            ),
            format!(
                "{:?}",
                ConversationPinSetRequest {
                    address: secret.into(),
                    pinned: true,
                }
            ),
            format!(
                "{:?}",
                ConversationFoldSetRequest {
                    address: secret.into(),
                    folded: false,
                }
            ),
            format!(
                "{:?}",
                ConversationMarkedUnreadSetRequest {
                    address: secret.into(),
                    marked_unread: true,
                }
            ),
            format!(
                "{:?}",
                ConversationLocalDeleteRequest {
                    address: secret.into(),
                }
            ),
            format!(
                "{:?}",
                ConversationPreferenceResponse {
                    address: secret.into(),
                    pinned: false,
                    folded: true,
                    marked_unread: false,
                }
            ),
            format!(
                "{:?}",
                ConversationLocalDeleteResponse {
                    address: secret.into(),
                }
            ),
            format!(
                "{:?}",
                SyncChange {
                    address: secret.into(),
                    server_seq: 1,
                    id: "m1".into(),
                }
            ),
            format!(
                "{:?}",
                MessageRequest {
                    id: "m1".into(),
                    peer: secret.into(),
                    received_at: 1,
                    preview: Some(secret.into()),
                    preview_message_id: None,
                    filtered: false,
                    peer_nickname: Some(secret.into()),
                    peer_avatar_id: 7,
                }
            ),
            format!(
                "{:?}",
                RequestAcceptRequest {
                    peer: secret.into(),
                }
            ),
            format!(
                "{:?}",
                RequestRejectRequest {
                    peer: secret.into(),
                }
            ),
            format!(
                "{:?}",
                BlockRequest {
                    address: secret.into(),
                }
            ),
            format!(
                "{:?}",
                BlockedAddress {
                    address: secret.into(),
                    blocked_at: 1,
                }
            ),
            format!(
                "{:?}",
                DirectoryLookupRequest {
                    address: secret.into(),
                }
            ),
            format!(
                "{:?}",
                DirectoryLookupResponse {
                    address: secret.into(),
                    exists: true,
                    suites: vec![1],
                }
            ),
            format!(
                "{:?}",
                SessionStatus {
                    address: Some(secret.into()),
                    logged_in: true,
                    access_expires_at: None,
                    refresh_expires_at: None,
                    connection_error: None,
                    connection: None,
                }
            ),
        ];
        for debug in requests {
            assert!(!debug.contains(secret), "{debug}");
            assert!(debug.contains("<redacted>"), "{debug}");
        }

        let login = SessionLoginRequest {};
        assert_eq!(serde_json::to_value(&login).unwrap(), serde_json::json!({}));
    }

    #[test]
    fn message_request_preview_is_optional() {
        let plain = MessageRequest {
            id: "m1".into(),
            peer: "p".into(),
            received_at: 1,
            preview: None,
            preview_message_id: None,
            filtered: false,
            peer_nickname: None,
            peer_avatar_id: 0,
        };
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            json!({
                "id": "m1",
                "peer": "p",
                "receivedAt": 1,
                "filtered": false,
                "peerAvatarId": 0
            })
        );
        let with_preview = MessageRequest {
            preview: Some("hi".into()),
            preview_message_id: Some("m1".into()),
            filtered: true,
            peer_avatar_id: 7,
            ..plain
        };
        assert_eq!(
            serde_json::to_value(&with_preview).unwrap(),
            json!({
                "id": "m1",
                "peer": "p",
                "receivedAt": 1,
                "preview": "hi",
                "previewMessageId": "m1",
                "filtered": true,
                "peerAvatarId": 7
            })
        );
    }

    #[test]
    fn message_request_avatar_defaults_for_server_wire_and_redacts_debug() {
        let parsed: MessageRequest =
            serde_json::from_value(json!({ "id": "m1", "peer": "kl1peer", "receivedAt": 1 }))
                .expect("server wire without peerAvatarId");
        assert_eq!(parsed.peer_avatar_id, 0);
        assert_eq!(parsed.preview_message_id, None);
        assert!(!parsed.filtered);
        let debug = format!("{parsed:?}");
        assert!(!debug.contains("kl1peer"));
        assert!(debug.contains("peer_avatar_id"));
        let filled = MessageRequest {
            peer_avatar_id: 42,
            ..parsed
        };
        assert_eq!(
            serde_json::to_value(&filled).unwrap()["peerAvatarId"],
            json!(42)
        );
    }

    #[test]
    fn message_attachment_filename_is_optional_and_redacted() {
        let with_name = MessageAttachment {
            attachment_id: "att-1".into(),
            kind: MediaKind::Image,
            mime: "image/jpeg".into(),
            plaintext_size: 3,
            media_id: "media-1".into(),
            preview_media_id: None,
            filename: Some("holiday photo.jpg".into()),
            duration_ms: None,
            width: Some(64),
            height: Some(48),
        };
        let value = serde_json::to_value(&with_name).expect("serialize");
        assert_eq!(value["filename"], json!("holiday photo.jpg"));
        let debug = format!("{with_name:?}");
        assert!(!debug.contains("holiday photo.jpg"));
        assert!(debug.contains("<redacted>"));

        let without = MessageAttachment {
            filename: None,
            ..with_name
        };
        let value = serde_json::to_value(&without).expect("serialize");
        assert!(value.get("filename").is_none());
    }

    #[test]
    fn block_remove_omits_absent_timestamps() {
        let empty = BlockRemoveResponse { unblocked_at: None };
        assert_eq!(serde_json::to_value(&empty).expect("serialize"), json!({}));

        let unblocked = BlockRemoveResponse {
            unblocked_at: Some(10),
        };
        assert_eq!(
            serde_json::to_value(&unblocked).expect("serialize"),
            json!({ "unblockedAt": 10 })
        );
        let blocked = BlockedAddress {
            address: "kl1example".into(),
            blocked_at: 42,
        };
        let value = serde_json::to_value(&blocked).expect("serialize");
        assert_eq!(value, json!({ "address": "kl1example", "blockedAt": 42 }));
        assert!(value.get("cooldownUntil").is_none());
    }

    #[test]
    fn block_list_request_defaults_and_serializes_local_only() {
        let default = BlockListRequest::default();
        assert_eq!(
            serde_json::to_value(&default).expect("serialize"),
            json!({})
        );
        let decoded: BlockListRequest = serde_json::from_value(json!({})).expect("decode");
        assert_eq!(decoded.local_only, None);
        let local = BlockListRequest {
            local_only: Some(true),
        };
        assert_eq!(
            serde_json::to_value(&local).expect("serialize"),
            json!({ "localOnly": true })
        );
        let network = BlockListRequest {
            local_only: Some(false),
        };
        assert_eq!(
            serde_json::to_value(&network).expect("serialize"),
            json!({ "localOnly": false })
        );
    }

    #[test]
    fn message_failure_kind_is_optional_and_serializes_lowercase() {
        let base = Message {
            id: "m1".into(),
            address: "peer".into(),
            direction: MessageDirection::Out,
            status: MessageStatus::Failed,
            kind: MessageKind::Text,
            sent_at: 1,
            server_seq: None,
            local_seq: Some(1),
            text: Some("hi".into()),
            attachments: None,
            sealed: None,
            undecodable: None,
            client_id: Some("c1".into()),
            failure_kind: None,
            received_at: None,
            reply_to: None,
        };
        assert!(
            serde_json::to_value(&base)
                .unwrap()
                .get("failureKind")
                .is_none()
        );
        let blocked = Message {
            failure_kind: Some(MessageFailureKind::Blocked),
            ..base
        };
        assert_eq!(
            serde_json::to_value(&blocked).unwrap()["failureKind"],
            json!("blocked")
        );
        for (kind, text) in [
            (MessageFailureKind::Network, "network"),
            (MessageFailureKind::Terminal, "terminal"),
            (MessageFailureKind::Blocked, "blocked"),
        ] {
            assert_eq!(serde_json::to_value(kind).unwrap(), json!(text));
        }
    }

    #[test]
    fn message_status_dtos_use_camel_case_and_fixed_mapping() {
        let request = MessageStatusRequest {
            ids: vec!["m-1".into()],
        };
        assert_eq!(
            serde_json::to_value(&request).expect("serialize"),
            json!({ "ids": ["m-1"] })
        );

        let response = MessageStatusResponse {
            statuses: vec![
                MessageStatusEntry {
                    id: "m-1".into(),
                    status: DeliveryStatus::Delivered,
                },
                MessageStatusEntry {
                    id: "m-2".into(),
                    status: DeliveryStatus::Undelivered,
                },
                MessageStatusEntry {
                    id: "m-3".into(),
                    status: DeliveryStatus::Expired,
                },
            ],
        };
        assert_eq!(
            serde_json::to_value(&response).expect("serialize"),
            json!({
                "statuses": [
                    { "id": "m-1", "status": "delivered" },
                    { "id": "m-2", "status": "undelivered" },
                    { "id": "m-3", "status": "expired" }
                ]
            })
        );

        assert_eq!(
            DeliveryStatus::Delivered.to_message_status(),
            MessageStatus::Delivered
        );
        assert_eq!(
            DeliveryStatus::Undelivered.to_message_status(),
            MessageStatus::Failed
        );
        assert_eq!(
            DeliveryStatus::Expired.to_message_status(),
            MessageStatus::Expired
        );
    }

    #[test]
    fn message_kind_round_trips_known_strings() {
        for (kind, name) in [(MessageKind::Text, "text"), (MessageKind::Media, "media")] {
            assert_eq!(serde_json::to_value(kind).expect("serialize"), json!(name));
            assert_eq!(
                serde_json::from_value::<MessageKind>(json!(name)).expect("deserialize"),
                kind
            );
        }
    }

    #[test]
    fn message_kind_round_trips_unknown_object() {
        let kind = MessageKind::Unknown { inner_kind: 99 };
        assert_eq!(
            serde_json::to_value(kind).expect("serialize"),
            json!({ "kind": "unknown", "innerKind": 99 })
        );
        assert_eq!(
            serde_json::from_value::<MessageKind>(json!({
                "kind": "unknown",
                "innerKind": 99
            }))
            .expect("deserialize"),
            kind
        );
    }

    #[test]
    fn message_kind_untagged_boundary() {
        // `inner_kind` mirrors the core's `Unsupported(u64)`. JSON numbers are
        // exact up to 2^53-1; both ends must round-trip without truncation.
        for inner_kind in [0u64, (1u64 << 53) - 1] {
            let kind = MessageKind::Unknown { inner_kind };
            let value = serde_json::to_value(kind).expect("serialize");
            assert_eq!(value, json!({ "kind": "unknown", "innerKind": inner_kind }));
            assert_eq!(
                serde_json::from_value::<MessageKind>(value).expect("deserialize"),
                kind
            );
        }
    }

    #[test]
    fn message_kind_round_trips_inside_message_dto() {
        let message = Message {
            id: "m-unknown".into(),
            address: "keel1peer".into(),
            direction: MessageDirection::In,
            status: MessageStatus::Delivered,
            kind: MessageKind::Unknown { inner_kind: 99 },
            sent_at: 1,
            server_seq: Some(7),
            local_seq: Some(3),
            text: None,
            attachments: None,
            sealed: None,
            undecodable: None,
            client_id: None,
            failure_kind: None,
            received_at: None,
            reply_to: None,
        };
        let value = serde_json::to_value(&message).expect("serialize");
        assert_eq!(value["kind"], json!({ "kind": "unknown", "innerKind": 99 }));
        let decoded: Message = serde_json::from_value(value).expect("deserialize");
        assert_eq!(decoded, message);
    }

    #[test]
    fn message_kind_accepts_legacy_json() {
        // Before S6.5 every DTO carried the kind as a bare string; old
        // persisted/serialized payloads must keep deserializing.
        let message: Message = serde_json::from_value(json!({
            "id": "m-1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "kind": "media",
            "sentAt": 1,
        }))
        .expect("legacy message");
        assert_eq!(message.kind, MessageKind::Media);
    }

    #[test]
    fn undecodable_is_absent_unless_true() {
        let base = Message {
            id: "m-1".into(),
            address: "keel1peer".into(),
            direction: MessageDirection::In,
            status: MessageStatus::Delivered,
            kind: MessageKind::Text,
            sent_at: 1,
            server_seq: Some(2),
            local_seq: Some(3),
            text: None,
            attachments: None,
            sealed: None,
            undecodable: None,
            client_id: None,
            failure_kind: None,
            received_at: None,
            reply_to: None,
        };
        let plain = serde_json::to_value(&base).expect("serialize");
        assert!(plain.get("undecodable").is_none(), "{plain}");
        // Payloads from before the field existed keep deserializing.
        let legacy: Message = serde_json::from_value(plain).expect("legacy");
        assert_eq!(legacy.undecodable, None);

        let placeholder = Message {
            undecodable: Some(true),
            ..base
        };
        let value = serde_json::to_value(&placeholder).expect("serialize");
        assert_eq!(value["undecodable"], json!(true));
        let decoded: Message = serde_json::from_value(value).expect("decode");
        assert_eq!(decoded, placeholder);
    }

    #[test]
    fn message_kind_rejects_malformed_unknown() {
        for value in [
            // Missing innerKind.
            json!({ "kind": "unknown" }),
            // innerKind of the wrong type.
            json!({ "kind": "unknown", "innerKind": "99" }),
            // Unknown-shaped object with a known discriminator.
            json!({ "kind": "media", "innerKind": 1 }),
            // Neither a known string nor an unknown object.
            json!(42),
        ] {
            assert!(
                serde_json::from_value::<MessageKind>(value.clone()).is_err(),
                "{value} must not deserialize"
            );
        }
    }

    #[test]
    fn message_send_request_rejects_unknown_kind() {
        // `Unknown` is an inbound-only value: the send input must refuse it.
        let request = json!({
            "to": "keel1peer",
            "clientId": "c1",
            "kind": { "kind": "unknown", "innerKind": 99 },
            "text": "hello",
        });
        assert!(serde_json::from_value::<MessageSendRequest>(request).is_err());

        for kind in [json!("text"), json!("media")] {
            let request = json!({
                "to": "keel1peer",
                "clientId": "c1",
                "kind": kind,
                "text": "hello",
            });
            assert!(
                serde_json::from_value::<MessageSendRequest>(request).is_ok(),
                "{kind} must stay sendable"
            );
        }
    }

    #[test]
    fn profile_set_wire_distinguishes_absent_from_null() {
        let unchanged: ProfileSetRequest = serde_json::from_value(json!({})).unwrap();
        assert_eq!(unchanged.nickname, None);
        assert_eq!(unchanged.avatar_id, None);
        assert_eq!(serde_json::to_value(&unchanged).unwrap(), json!({}));

        let cleared: ProfileSetRequest =
            serde_json::from_value(json!({ "nickname": null, "avatarId": null })).unwrap();
        assert_eq!(cleared.nickname, Some(None));
        assert_eq!(cleared.avatar_id, Some(None));
        // `Some(None)` serializes as an explicit `null` so the core can tell
        // "clear" from "leave unchanged"; a `None` key is omitted entirely.
        assert_eq!(
            serde_json::to_value(&cleared).unwrap(),
            json!({ "nickname": null, "avatarId": null })
        );
        assert!(
            serde_json::to_value(&unchanged)
                .unwrap()
                .get("nickname")
                .is_none()
        );

        let set: ProfileSetRequest =
            serde_json::from_value(json!({ "nickname": "hi", "avatarId": 7 })).unwrap();
        assert_eq!(set.nickname, Some(Some("hi".to_string())));
        assert_eq!(set.avatar_id, Some(Some(7)));

        let note_clear: ContactNoteSetRequest =
            serde_json::from_value(json!({ "peer": "p", "note": null })).unwrap();
        assert_eq!(note_clear.note, Some(None));
        let note_absent: ContactNoteSetRequest =
            serde_json::from_value(json!({ "peer": "p" })).unwrap();
        assert_eq!(note_absent.note, None);
    }

    #[test]
    fn profile_responses_redact_nickname_and_note() {
        let own = ProfileGetResponse {
            nickname: Some("my nick".to_string()),
            avatar_id: None,
            effective_avatar_id: 65,
            avatar_source: AvatarSource::Derived,
            updated_at: Some(1),
        };
        assert_eq!(own.effective_avatar_id, 65);
        let debug = format!("{own:?}");
        assert!(!debug.contains("my nick"));
        assert!(debug.contains("Derived"));

        let peer = PeerProfileGetResponse {
            nickname: Some("peer nick".to_string()),
            avatar_id: Some(7),
            effective_avatar_id: 7,
            avatar_source: AvatarSource::Set,
            note: Some("local note".to_string()),
        };
        let debug = format!("{peer:?}");
        assert!(!debug.contains("peer nick"));
        assert!(!debug.contains("local note"));
    }

    #[test]
    fn profile_wire_uses_camel_case_and_avatar_source_strings() {
        let own = ProfileGetResponse {
            nickname: Some("nick".to_string()),
            avatar_id: Some(3),
            effective_avatar_id: 3,
            avatar_source: AvatarSource::Set,
            updated_at: Some(9),
        };
        assert_eq!(
            serde_json::to_value(&own).unwrap(),
            json!({
                "nickname": "nick",
                "avatarId": 3,
                "effectiveAvatarId": 3,
                "avatarSource": "set",
                "updatedAt": 9,
            })
        );
        let derived = ProfileGetResponse {
            nickname: None,
            avatar_id: None,
            avatar_source: AvatarSource::Derived,
            updated_at: None,
            ..own
        };
        assert_eq!(
            serde_json::to_value(&derived).unwrap(),
            json!({
                "effectiveAvatarId": 3,
                "avatarSource": "derived",
            })
        );
    }

    #[test]
    fn avatar_pool_size_is_pinned() {
        // The release gate pins 144 (96 emoji + 48 scenery); expanding it needs
        // a design change because default avatars derive with this modulus.
        assert_eq!(AVATAR_POOL_SIZE, 144);
    }

    #[test]
    fn message_peer_get_uses_camel_case_and_omits_missing_fields() {
        let valid = "QkJCQkJCQkJCQkJCQkJCQg";
        let request = MessagePeerGetRequest {
            message_id: valid.to_string(),
        };
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"messageId": valid})
        );
        let decoded: MessagePeerGetRequest =
            serde_json::from_value(json!({"messageId": valid})).unwrap();
        assert_eq!(decoded, request);

        let empty = MessagePeerGetResponse {
            address: None,
            relation: None,
        };
        assert_eq!(serde_json::to_value(&empty).unwrap(), json!({}));

        let blocked = MessagePeerGetResponse {
            address: Some("kl1peer".to_string()),
            relation: Some(Relation::Blocked),
        };
        assert_eq!(
            serde_json::to_value(&blocked).unwrap(),
            json!({"address": "kl1peer", "relation": "blocked"})
        );
        let decoded: MessagePeerGetResponse =
            serde_json::from_value(json!({"address": "kl1peer", "relation": "blocked"})).unwrap();
        assert_eq!(decoded, blocked);

        for relation in [
            Relation::None,
            Relation::Requested,
            Relation::Accepted,
            Relation::Rejected,
        ] {
            let value = serde_json::to_value(MessagePeerGetResponse {
                address: Some("kl1peer".to_string()),
                relation: Some(relation),
            })
            .unwrap();
            assert_eq!(value["relation"], serde_json::to_value(relation).unwrap());
        }
    }

    #[test]
    fn message_id_requires_22_base64url_chars() {
        assert!(is_valid_message_id("QkJCQkJCQkJCQkJCQkJCQg"));
        assert!(is_valid_message_id("AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(is_valid_message_id("abcdefghijklmnopqrstuv"));
        assert!(is_valid_message_id("abcDEF0123_-abcdefghij"));
        for invalid in [
            "",
            "QkJCQkJCQkJCQkJCQkJCQ",
            "QkJCQkJCQkJCQkJCQkJCQgA",
            "QkJCQkJCQkJCQkJCQkJCQ!",
            "QkJCQkJCQkJCQkJCQkJCQ=",
        ] {
            assert!(
                !is_valid_message_id(invalid),
                "accepted invalid id: {invalid}"
            );
        }
    }

    #[test]
    fn sealed_flag_is_absent_unless_true() {
        let base: Message = serde_json::from_value(json!({
            "id": "m-1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "kind": "text",
            "sentAt": 1,
        }))
        .expect("message");
        assert_eq!(base.sealed, None);
        let plain = serde_json::to_value(&base).expect("serialize");
        assert!(plain.get("sealed").is_none(), "{plain}");
        let sealed: Message = serde_json::from_value(json!({
            "id": "m-1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "kind": "media",
            "sentAt": 1,
            "sealed": true,
        }))
        .expect("sealed message");
        assert_eq!(sealed.sealed, Some(true));
        assert!(sealed.text.is_none());
        assert!(sealed.attachments.is_none());
        assert_eq!(
            serde_json::to_value(&sealed).expect("serialize")["sealed"],
            json!(true)
        );
    }

    #[test]
    fn message_reveal_dtos_use_camel_case_and_redact_plaintext() {
        let request = MessageRevealRequest {
            address: "keel1secretpeer".into(),
            message_id: "m1".into(),
        };
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"address": "keel1secretpeer", "messageId": "m1"})
        );
        let debug = format!("{request:?}");
        assert!(!debug.contains("keel1secretpeer"));
        assert!(debug.contains("<redacted>"));

        let response = MessageRevealResponse {
            id: "m1".into(),
            kind: MessageKind::Text,
            text: Some("secret reveal".into()),
            attachments: None,
            reply_to: None,
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({"id": "m1", "kind": "text", "text": "secret reveal"})
        );
        let debug = format!("{response:?}");
        assert!(!debug.contains("secret reveal"));
        assert!(debug.contains("<redacted>"));
        let minimal: MessageRevealResponse =
            serde_json::from_value(json!({"id": "m1", "kind": "media"})).expect("minimal");
        assert_eq!(minimal.kind, MessageKind::Media);
        assert!(minimal.text.is_none());
        assert!(minimal.attachments.is_none());
        let unknown: MessageRevealResponse = serde_json::from_value(
            json!({"id": "m1", "kind": {"kind": "unknown", "innerKind": 99}}),
        )
        .expect("unknown kind");
        assert_eq!(unknown.kind, MessageKind::Unknown { inner_kind: 99 });
    }

    #[test]
    fn message_received_at_and_reply_to_are_optional_camel_case() {
        let plain: Message = serde_json::from_value(json!({
            "id": "m1",
            "address": "keel1peer",
            "direction": "in",
            "status": "delivered",
            "sentAt": 1,
        }))
        .expect("decode without receivedAt/replyTo");
        assert_eq!(plain.received_at, None);
        assert_eq!(plain.reply_to, None);
        let value = serde_json::to_value(&plain).expect("serialize");
        assert!(value.get("receivedAt").is_none(), "{value}");
        assert!(value.get("replyTo").is_none(), "{value}");

        let with_fields: Message = serde_json::from_value(json!({
            "id": "m1",
            "address": "keel1peer",
            "direction": "out",
            "status": "sent",
            "sentAt": 1,
            "receivedAt": 1_700_000_000_000u64,
            "replyTo": SECRET_MESSAGE_ID,
        }))
        .expect("decode with receivedAt/replyTo");
        assert_eq!(with_fields.received_at, Some(1_700_000_000_000));
        assert_eq!(with_fields.reply_to.as_deref(), Some(SECRET_MESSAGE_ID));
        let value = serde_json::to_value(&with_fields).expect("serialize");
        assert_eq!(value["receivedAt"], json!(1_700_000_000_000u64));
        assert_eq!(value["replyTo"], json!(SECRET_MESSAGE_ID));
    }

    #[test]
    fn message_send_request_reply_to_is_optional_camel_case() {
        let text_request = MessageSendRequest {
            to: "keel1peer".into(),
            client_id: "c1".into(),
            kind: MessageKind::Text,
            text: Some("hello".into()),
            attachments: None,
            reply_to: None,
        };
        let value = serde_json::to_value(&text_request).expect("serialize");
        assert!(value.get("replyTo").is_none(), "{value}");
        let decoded: MessageSendRequest = serde_json::from_value(json!({
            "to": "keel1peer",
            "clientId": "c1",
            "kind": "text",
            "text": "hello",
        }))
        .expect("decode without replyTo");
        assert_eq!(decoded.reply_to, None);

        let text_reply = MessageSendRequest {
            to: "keel1peer".into(),
            client_id: "c1".into(),
            kind: MessageKind::Text,
            text: Some("hello".into()),
            attachments: None,
            reply_to: Some(SECRET_MESSAGE_ID.into()),
        };
        assert_eq!(
            serde_json::to_value(&text_reply).expect("serialize")["replyTo"],
            json!(SECRET_MESSAGE_ID)
        );
        let decoded: MessageSendRequest = serde_json::from_value(json!({
            "to": "keel1peer",
            "clientId": "c1",
            "kind": "text",
            "text": "hello",
            "replyTo": SECRET_MESSAGE_ID,
        }))
        .expect("decode with replyTo");
        assert_eq!(decoded.reply_to.as_deref(), Some(SECRET_MESSAGE_ID));

        let media_reply = MessageSendRequest {
            to: "keel1peer".into(),
            client_id: "c2".into(),
            kind: MessageKind::Media,
            text: None,
            attachments: None,
            reply_to: Some(SECRET_MESSAGE_ID_2.into()),
        };
        let value = serde_json::to_value(&media_reply).expect("serialize");
        assert_eq!(value["replyTo"], json!(SECRET_MESSAGE_ID_2));
    }

    #[test]
    fn message_reveal_response_reply_to_is_optional_camel_case() {
        let minimal: MessageRevealResponse =
            serde_json::from_value(json!({ "id": "m1", "kind": "text" }))
                .expect("decode without replyTo");
        assert_eq!(minimal.reply_to, None);
        let value = serde_json::to_value(&minimal).expect("serialize");
        assert!(value.get("replyTo").is_none(), "{value}");

        let with_reply: MessageRevealResponse = serde_json::from_value(json!({
            "id": "m1",
            "kind": "text",
            "replyTo": SECRET_MESSAGE_ID,
        }))
        .expect("decode with replyTo");
        assert_eq!(with_reply.reply_to.as_deref(), Some(SECRET_MESSAGE_ID));
        assert_eq!(
            serde_json::to_value(&with_reply).expect("serialize")["replyTo"],
            json!(SECRET_MESSAGE_ID)
        );
    }

    #[test]
    fn message_reveal_response_zeroize_skips_reply_to() {
        let mut response = MessageRevealResponse {
            id: "m1".into(),
            kind: MessageKind::Text,
            text: Some("leave no trace".into()),
            attachments: None,
            reply_to: Some(SECRET_MESSAGE_ID.into()),
        };
        response.zeroize();
        assert!(response.text.as_deref().is_none_or(str::is_empty));
        // `reply_to` is `#[zeroize(skip)]`: the id is not plaintext and stays.
        assert_eq!(response.reply_to.as_deref(), Some(SECRET_MESSAGE_ID));
    }

    #[test]
    fn debug_redaction_matrix_covers_sensitive_messaging_dtos() {
        let attachment = MessageAttachment {
            attachment_id: SECRET_ATTACHMENT_ID.into(),
            kind: MediaKind::Image,
            mime: SECRET_MIME.into(),
            plaintext_size: 9,
            media_id: SECRET_MEDIA_ID.into(),
            preview_media_id: Some(SECRET_PREVIEW_MEDIA_ID.into()),
            filename: Some(SECRET_FILE_NAME.into()),
            duration_ms: Some(1_500),
            width: Some(64),
            height: Some(48),
        };

        let message = Message {
            id: SECRET_MESSAGE_ID.into(),
            address: SECRET_ADDRESS.into(),
            direction: MessageDirection::Out,
            status: MessageStatus::Sent,
            kind: MessageKind::Text,
            sent_at: 1,
            server_seq: Some(2),
            local_seq: Some(3),
            text: Some(SECRET_TEXT.into()),
            attachments: Some(vec![attachment.clone()]),
            sealed: None,
            undecodable: None,
            client_id: Some(SECRET_MESSAGE_ID_2.into()),
            failure_kind: None,
            received_at: Some(1_700_000_000_000),
            reply_to: Some(SECRET_MESSAGE_ID.into()),
        };
        let message_absent = Message {
            id: SECRET_MESSAGE_ID.into(),
            address: SECRET_ADDRESS.into(),
            direction: MessageDirection::In,
            status: MessageStatus::Delivered,
            kind: MessageKind::Text,
            sent_at: 1,
            server_seq: None,
            local_seq: None,
            text: None,
            attachments: None,
            sealed: None,
            undecodable: None,
            client_id: None,
            failure_kind: None,
            received_at: None,
            reply_to: None,
        };
        let text_send = MessageSendRequest {
            to: SECRET_PEER.into(),
            client_id: SECRET_MESSAGE_ID.into(),
            kind: MessageKind::Text,
            text: Some(SECRET_TEXT.into()),
            attachments: None,
            reply_to: Some(SECRET_MESSAGE_ID_2.into()),
        };
        let media_send = MessageSendRequest {
            to: SECRET_PEER.into(),
            client_id: SECRET_MESSAGE_ID.into(),
            kind: MessageKind::Media,
            text: Some(SECRET_TEXT.into()),
            attachments: Some(vec![attachment.clone()]),
            reply_to: None,
        };

        #[allow(clippy::type_complexity)]
        let cases: Vec<(&str, String, &[&str], &[&str])> = vec![
            (
                "Message",
                format!("{message:?}"),
                &[
                    SECRET_MESSAGE_ID,
                    SECRET_MESSAGE_ID_2,
                    SECRET_ADDRESS,
                    SECRET_TEXT,
                    SECRET_ATTACHMENT_ID,
                    SECRET_MEDIA_ID,
                ],
                &[
                    "id: \"<id>\"",
                    "client_id: Some(\"<set>\")",
                    "reply_to: Some(\"<id>\")",
                    "received_at: Some(1700000000000)",
                    "attachments: Some(1)",
                ],
            ),
            (
                "Message with absent optionals",
                format!("{message_absent:?}"),
                &[SECRET_MESSAGE_ID, SECRET_ADDRESS],
                &[
                    "id: \"<id>\"",
                    "client_id: None",
                    "reply_to: None",
                    "received_at: None",
                ],
            ),
            (
                "MessageSendRequest text",
                format!("{text_send:?}"),
                &[
                    SECRET_PEER,
                    SECRET_MESSAGE_ID,
                    SECRET_MESSAGE_ID_2,
                    SECRET_TEXT,
                ],
                &[
                    "to: \"<redacted>\"",
                    "client_id: \"<id>\"",
                    "reply_to: Some(\"<id>\")",
                    "text: Some(\"<redacted>\")",
                ],
            ),
            (
                "MessageSendRequest media",
                format!("{media_send:?}"),
                &[
                    SECRET_PEER,
                    SECRET_MESSAGE_ID,
                    SECRET_ATTACHMENT_ID,
                    SECRET_MEDIA_ID,
                    SECRET_TEXT,
                ],
                &["attachments: Some(1)", "reply_to: None"],
            ),
            (
                "MessageSendResponse",
                format!(
                    "{:?}",
                    MessageSendResponse {
                        id: SECRET_MESSAGE_ID.into(),
                        status: MessageStatus::Sent,
                        sent_at: Some(5),
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["id: \"<id>\"", "status: Sent", "sent_at: Some(5)"],
            ),
            (
                "MessageRetryRequest",
                format!(
                    "{:?}",
                    MessageRetryRequest {
                        id: SECRET_MESSAGE_ID.into(),
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["id: \"<id>\""],
            ),
            (
                "MessageRetryResponse",
                format!(
                    "{:?}",
                    MessageRetryResponse {
                        id: SECRET_MESSAGE_ID.into(),
                        status: MessageStatus::Failed,
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["id: \"<id>\"", "status: Failed"],
            ),
            (
                "MessageAckRequest",
                format!(
                    "{:?}",
                    MessageAckRequest {
                        ids: vec![SECRET_MESSAGE_ID.into(), SECRET_MESSAGE_ID_2.into()],
                    }
                ),
                &[SECRET_MESSAGE_ID, SECRET_MESSAGE_ID_2],
                &["ids: <2 ids>"],
            ),
            (
                "MessageAckResponse",
                format!(
                    "{:?}",
                    MessageAckResponse {
                        acked: vec![SECRET_MESSAGE_ID.into()],
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["acked: <1 ids>"],
            ),
            (
                "MessagePeerGetRequest",
                format!(
                    "{:?}",
                    MessagePeerGetRequest {
                        message_id: SECRET_MESSAGE_ID.into(),
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["message_id: \"<id>\""],
            ),
            (
                "MessagePeerGetResponse",
                format!(
                    "{:?}",
                    MessagePeerGetResponse {
                        address: Some(SECRET_ADDRESS.into()),
                        relation: Some(Relation::Blocked),
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: Some(\"<redacted>\")", "relation: Some(Blocked)"],
            ),
            (
                "MessagePeerGetResponse absent",
                format!(
                    "{:?}",
                    MessagePeerGetResponse {
                        address: None,
                        relation: None,
                    }
                ),
                &[],
                &["address: None", "relation: None"],
            ),
            (
                "MessageListRequest",
                format!(
                    "{:?}",
                    MessageListRequest {
                        address: SECRET_ADDRESS.into(),
                        before_seq: Some(4),
                        limit: 20,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\"", "limit: 20"],
            ),
            (
                "MessageRevealRequest",
                format!(
                    "{:?}",
                    MessageRevealRequest {
                        address: SECRET_ADDRESS.into(),
                        message_id: SECRET_MESSAGE_ID.into(),
                    }
                ),
                &[SECRET_ADDRESS, SECRET_MESSAGE_ID],
                &["address: \"<redacted>\"", "message_id: \"<id>\""],
            ),
            (
                "MessageRevealResponse",
                format!(
                    "{:?}",
                    MessageRevealResponse {
                        id: SECRET_MESSAGE_ID.into(),
                        kind: MessageKind::Text,
                        text: Some(SECRET_TEXT.into()),
                        attachments: Some(vec![attachment.clone()]),
                        reply_to: Some(SECRET_MESSAGE_ID_2.into()),
                    }
                ),
                &[
                    SECRET_MESSAGE_ID,
                    SECRET_MESSAGE_ID_2,
                    SECRET_TEXT,
                    SECRET_ATTACHMENT_ID,
                    SECRET_MEDIA_ID,
                ],
                &[
                    "id: \"<id>\"",
                    "text: Some(\"<redacted>\")",
                    "attachments: Some(1)",
                    "reply_to: Some(\"<id>\")",
                ],
            ),
            (
                "MessageAttachment",
                format!("{attachment:?}"),
                &[
                    SECRET_ATTACHMENT_ID,
                    SECRET_MEDIA_ID,
                    SECRET_PREVIEW_MEDIA_ID,
                    SECRET_MIME,
                    SECRET_FILE_NAME,
                ],
                &[
                    "attachment_id: \"<id>\"",
                    "media_id: \"<id>\"",
                    "preview_media_id: Some(\"<set>\")",
                    "filename: Some(\"<redacted>\")",
                    "mime: \"<redacted>\"",
                ],
            ),
            (
                "SyncChange",
                format!(
                    "{:?}",
                    SyncChange {
                        address: SECRET_ADDRESS.into(),
                        server_seq: 8,
                        id: SECRET_MESSAGE_ID.into(),
                    }
                ),
                &[SECRET_ADDRESS, SECRET_MESSAGE_ID],
                &["address: \"<redacted>\"", "id: \"<id>\""],
            ),
            (
                "MessageRequest",
                format!(
                    "{:?}",
                    MessageRequest {
                        id: SECRET_MESSAGE_ID.into(),
                        peer: SECRET_PEER.into(),
                        received_at: 9,
                        preview: Some(SECRET_TEXT.into()),
                        preview_message_id: Some(SECRET_MESSAGE_ID_2.into()),
                        filtered: true,
                        peer_nickname: Some(SECRET_NICKNAME.into()),
                        peer_avatar_id: 7,
                    }
                ),
                &[
                    SECRET_MESSAGE_ID,
                    SECRET_MESSAGE_ID_2,
                    SECRET_PEER,
                    SECRET_TEXT,
                    SECRET_NICKNAME,
                ],
                &[
                    "id: \"<id>\"",
                    "preview_message_id: Some(\"<id>\")",
                    "peer: \"<redacted>\"",
                    "preview: Some(\"<redacted>\")",
                    "peer_nickname: Some(\"<redacted>\")",
                ],
            ),
            (
                "RequestAcceptRequest",
                format!(
                    "{:?}",
                    RequestAcceptRequest {
                        peer: SECRET_PEER.into(),
                    }
                ),
                &[SECRET_PEER],
                &["peer: \"<redacted>\""],
            ),
            (
                "RequestRejectRequest",
                format!(
                    "{:?}",
                    RequestRejectRequest {
                        peer: SECRET_PEER.into(),
                    }
                ),
                &[SECRET_PEER],
                &["peer: \"<redacted>\""],
            ),
            (
                "BlockRequest",
                format!(
                    "{:?}",
                    BlockRequest {
                        address: SECRET_ADDRESS.into(),
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "BlockedAddress",
                format!(
                    "{:?}",
                    BlockedAddress {
                        address: SECRET_ADDRESS.into(),
                        blocked_at: 11,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\"", "blocked_at: 11"],
            ),
            (
                "DirectoryLookupRequest",
                format!(
                    "{:?}",
                    DirectoryLookupRequest {
                        address: SECRET_ADDRESS.into(),
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "DirectoryLookupResponse",
                format!(
                    "{:?}",
                    DirectoryLookupResponse {
                        address: SECRET_ADDRESS.into(),
                        exists: true,
                        suites: vec![1],
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "SessionStatus",
                format!(
                    "{:?}",
                    SessionStatus {
                        address: Some(SECRET_ADDRESS.into()),
                        logged_in: true,
                        access_expires_at: Some(14),
                        refresh_expires_at: None,
                        connection_error: None,
                        connection: None,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: Some(\"<redacted>\")", "logged_in: true"],
            ),
            (
                "ConversationSummary",
                format!(
                    "{:?}",
                    ConversationSummary {
                        address: SECRET_ADDRESS.into(),
                        unread: 1,
                        last_message_at: Some(3),
                        relation: Relation::Accepted,
                        last_preview: Some(SECRET_TEXT.into()),
                        last_message_status: Some(MessageStatus::Delivered),
                        peer_nickname: Some(SECRET_NICKNAME.into()),
                        peer_avatar_id: 7,
                        peer_avatar_source: AvatarSource::Derived,
                        peer_note: Some(SECRET_NOTE.into()),
                        pinned: false,
                        folded: false,
                        marked_unread: false,
                    }
                ),
                &[SECRET_ADDRESS, SECRET_TEXT, SECRET_NICKNAME, SECRET_NOTE],
                &[
                    "address: \"<redacted>\"",
                    "last_preview: Some(\"<redacted>\")",
                    "peer_nickname: Some(\"<redacted>\")",
                    "peer_note: Some(\"<redacted>\")",
                ],
            ),
            (
                "ConversationMarkReadResponse",
                format!(
                    "{:?}",
                    ConversationMarkReadResponse {
                        address: SECRET_ADDRESS.into(),
                        unread: 1,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationPinSetRequest",
                format!(
                    "{:?}",
                    ConversationPinSetRequest {
                        address: SECRET_ADDRESS.into(),
                        pinned: true,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationFoldSetRequest",
                format!(
                    "{:?}",
                    ConversationFoldSetRequest {
                        address: SECRET_ADDRESS.into(),
                        folded: true,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationMarkedUnreadSetRequest",
                format!(
                    "{:?}",
                    ConversationMarkedUnreadSetRequest {
                        address: SECRET_ADDRESS.into(),
                        marked_unread: true,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationLocalDeleteRequest",
                format!(
                    "{:?}",
                    ConversationLocalDeleteRequest {
                        address: SECRET_ADDRESS.into(),
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationPreferenceResponse",
                format!(
                    "{:?}",
                    ConversationPreferenceResponse {
                        address: SECRET_ADDRESS.into(),
                        pinned: false,
                        folded: true,
                        marked_unread: false,
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "ConversationLocalDeleteResponse",
                format!(
                    "{:?}",
                    ConversationLocalDeleteResponse {
                        address: SECRET_ADDRESS.into(),
                    }
                ),
                &[SECRET_ADDRESS],
                &["address: \"<redacted>\""],
            ),
            (
                "MessageStatusRequest",
                format!(
                    "{:?}",
                    MessageStatusRequest {
                        ids: vec![SECRET_MESSAGE_ID.into(), SECRET_MESSAGE_ID_2.into()],
                    }
                ),
                &[SECRET_MESSAGE_ID, SECRET_MESSAGE_ID_2],
                &["ids: <2 ids>"],
            ),
            (
                "MessageStatusEntry",
                format!(
                    "{:?}",
                    MessageStatusEntry {
                        id: SECRET_MESSAGE_ID.into(),
                        status: DeliveryStatus::Delivered,
                    }
                ),
                &[SECRET_MESSAGE_ID],
                &["id: \"<id>\"", "status: Delivered"],
            ),
            (
                "MessageStatusResponse",
                format!(
                    "{:?}",
                    MessageStatusResponse {
                        statuses: vec![
                            MessageStatusEntry {
                                id: SECRET_MESSAGE_ID.into(),
                                status: DeliveryStatus::Delivered,
                            },
                            MessageStatusEntry {
                                id: SECRET_MESSAGE_ID_2.into(),
                                status: DeliveryStatus::Undelivered,
                            },
                        ],
                    }
                ),
                &[SECRET_MESSAGE_ID, SECRET_MESSAGE_ID_2],
                &["statuses: <2 entries>"],
            ),
            (
                "ProfileGetResponse",
                format!(
                    "{:?}",
                    ProfileGetResponse {
                        nickname: Some(SECRET_NICKNAME.into()),
                        avatar_id: Some(3),
                        effective_avatar_id: 3,
                        avatar_source: AvatarSource::Set,
                        updated_at: Some(12),
                    }
                ),
                &[SECRET_NICKNAME],
                &["nickname: Some(\"<redacted>\")", "avatar_id: Some(3)"],
            ),
            (
                "ProfileSetRequest",
                format!(
                    "{:?}",
                    ProfileSetRequest {
                        nickname: Some(Some(SECRET_NICKNAME.into())),
                        avatar_id: Some(Some(3)),
                    }
                ),
                &[SECRET_NICKNAME],
                &["nickname: Some(\"<redacted>\")", "avatar_id: Some(Some(3))"],
            ),
            (
                "PeerProfileGetRequest",
                format!(
                    "{:?}",
                    PeerProfileGetRequest {
                        peer: SECRET_PEER.into(),
                    }
                ),
                &[SECRET_PEER],
                &["peer: \"<redacted>\""],
            ),
            (
                "PeerProfileGetResponse",
                format!(
                    "{:?}",
                    PeerProfileGetResponse {
                        nickname: Some(SECRET_NICKNAME.into()),
                        avatar_id: Some(7),
                        effective_avatar_id: 7,
                        avatar_source: AvatarSource::Set,
                        note: Some(SECRET_NOTE.into()),
                    }
                ),
                &[SECRET_NICKNAME, SECRET_NOTE],
                &[
                    "nickname: Some(\"<redacted>\")",
                    "note: Some(\"<redacted>\")",
                ],
            ),
            (
                "ContactNoteSetRequest",
                format!(
                    "{:?}",
                    ContactNoteSetRequest {
                        peer: SECRET_PEER.into(),
                        note: Some(Some(SECRET_NOTE.into())),
                    }
                ),
                &[SECRET_PEER, SECRET_NOTE],
                &["peer: \"<redacted>\"", "note: Some(\"<redacted>\")"],
            ),
            (
                "ContactNoteSetResponse",
                format!(
                    "{:?}",
                    ContactNoteSetResponse {
                        peer: SECRET_PEER.into(),
                        note: Some(SECRET_NOTE.into()),
                        updated_at: Some(13),
                    }
                ),
                &[SECRET_PEER, SECRET_NOTE],
                &["peer: \"<redacted>\"", "note: Some(\"<redacted>\")"],
            ),
        ];

        assert!(
            cases.len() >= 40,
            "sensitive DTO matrix must stay exhaustive: {}",
            cases.len()
        );
        for (label, debug, secrets, placeholders) in cases {
            assert_debug_redacted(label, &debug, secrets, placeholders);
        }
    }
}
