//! Message commands: send, retry, ack, list, inbound apply, and receipt sync.

use std::time::Duration;

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::MessageReceivedPayload;
use keel_contracts::media::MediaKind;
use keel_contracts::messaging::{
    AVATAR_POOL_SIZE, DeliveryStatus, Message, MessageAckRequest, MessageAckResponse,
    MessageAttachment, MessageDirection, MessageFailureKind, MessageKind, MessageListRequest,
    MessageListResponse, MessagePeerGetRequest, MessagePeerGetResponse, MessageRetryRequest,
    MessageRetryResponse, MessageRevealRequest, MessageRevealResponse, MessageSendRequest,
    MessageSendResponse, MessageStatus, Relation, is_valid_message_id,
};
use keel_contracts::settings::is_transmissible_message_expiry_secs;
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

use super::conversations::{deleted_through_server_seq, note_new_activity};
use super::db::{DbError, MESSAGE_COLUMNS, StoredMessage, commit_guarded, guarded_db_error};
use super::http;
use super::media_files::valid_object_id;
use super::profile::validate_nickname;
use super::rows;
use super::transport::HttpMethod;
use super::{MessagingService, internal_error};
use crate::OpenEnvelopeFailure;
use crate::storage::GuardedError;

/// Text plaintext is capped so the padded ciphertext stays under 16 KiB.
const MAX_TEXT_BYTES: usize = 15 * 1024;
const MAX_CLIENT_ID_BYTES: usize = 128;
/// The receipt ledger keeps terminal states for seven days; a failed send can
/// only be reconciled inside that window.
const RECEIPT_LOOKBACK_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// Quarantined frames are kept this long, then purged when the service opens.
pub(crate) const QUARANTINE_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;

/// Server cap on the ciphertext of the first request to a peer (design §1).
/// Only the first request (relation not accepted, no local outbound yet) is
/// capped; accepted conversations stay at 15 KiB.
const FIRST_REQUEST_CT_LIMIT: usize = 4096;
/// AEAD authentication tag added on top of the padded plaintext.
const AEAD_TAG_BYTES: usize = 16;
/// Envelope padding block (mirrors `keel_core::envelope`'s private constant).
const PAD_BLOCK: usize = 256;

/// Whether an inner payload fits the 4 KiB first-request ciphertext cap:
/// `ceil256(2 + inner_len) + 16 <= 4096`. Boundary: 3838 fits, 3839 does not.
pub(crate) fn first_request_fits(inner_len: usize) -> bool {
    let padded = (2 + inner_len).div_ceil(PAD_BLOCK) * PAD_BLOCK;
    padded + AEAD_TAG_BYTES <= FIRST_REQUEST_CT_LIMIT
}

/// First-request size rejection; the message text reaches the UI verbatim
/// through `CommandError.message` (design §1).
fn first_request_too_long() -> CommandError {
    let mut error = CommandError::new(ErrorCode::InvalidInput);
    error.message = Some("消息过长，请缩短后重发（首条请求上限 4 KiB）".to_owned());
    error
}

/// Why a send failed. Only transport-class failures may shadow a server-side
/// success, so only they stay eligible for receipt polling.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FailureKind {
    Network,
    Terminal,
    Blocked,
}

impl FailureKind {
    fn of(error: &CommandError) -> Self {
        match error.code {
            ErrorCode::Network => Self::Network,
            ErrorCode::Blocked => Self::Blocked,
            _ => Self::Terminal,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Terminal => "terminal",
            Self::Blocked => "blocked",
        }
    }
}

fn message_failure_kind(row: &StoredMessage) -> Option<MessageFailureKind> {
    if rows::parse_status(&row.status) != MessageStatus::Failed {
        return None;
    }
    match row.failure_kind.as_deref() {
        Some("network") => Some(MessageFailureKind::Network),
        Some("terminal") => Some(MessageFailureKind::Terminal),
        Some("blocked") => Some(MessageFailureKind::Blocked),
        _ => None,
    }
}

fn media_kind_name(kind: u64) -> Result<&'static str, CommandError> {
    match kind {
        keel_core::envelope::INNER_IMAGE => Ok("image"),
        keel_core::envelope::INNER_VOICE => Ok("voice"),
        _ => Err(internal_error()),
    }
}

/// Frame-derived media checks. `parse_inner` enforces structure; this rejects
/// what it tolerates: an outer kind that is not media, no attachments, empty
/// or duplicate ids, empty mime, zero chunk geometry, and a ciphertext shorter
/// than its header plus tags.
fn valid_media_inner(outer_kind: u8, media: &keel_core::envelope::MediaInner) -> bool {
    use std::collections::HashSet;

    if outer_kind != keel_core::envelope::KIND_MEDIA || media.attachments.is_empty() {
        return false;
    }
    // The main object and its preview share one attachment id and are told
    // apart by the variant, so uniqueness is per (aid, variant).
    let mut variants = HashSet::new();
    let mut media_ids = HashSet::new();
    for attachment in &media.attachments {
        if attachment.variant > 1
            || attachment.attachment_id.is_empty()
            || attachment.attachment_id.len() > 128
            || !valid_object_id(&attachment.media_id)
            || attachment.mime.is_empty()
            || attachment.chunk_bytes == 0
            || attachment.chunks == 0
        {
            return false;
        }
        let overhead = keel_core::media_stream::HEADER_BYTES as u64
            + u64::from(attachment.chunks) * keel_core::media_stream::TAG_BYTES as u64;
        if attachment.ciphertext_size < overhead {
            return false;
        }
        if !variants.insert((attachment.attachment_id.as_str(), attachment.variant))
            || !media_ids.insert(attachment.media_id.as_str())
        {
            return false;
        }
    }
    true
}

/// Why a frame failed terminally: decided by the frame bytes alone, so a
/// replay reproduces it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalReason {
    /// Envelope bytes, address or inner structure are not decodable.
    Malformed,
    /// The frame does not authenticate for this device.
    Undecryptable,
    /// Outer media frame whose inner media metadata is invalid.
    InvalidMedia,
}

impl TerminalReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::Undecryptable => "undecryptable",
            Self::InvalidMedia => "invalid_media",
        }
    }
}

/// Classification of one apply failure. Terminal failures write a placeholder
/// (attributable) or go to quarantine (not attributable); transient failures
/// retry; stop failures mean the local store can no longer accept rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InboundFailure {
    Transient,
    Terminal(TerminalReason),
    Stop,
}

fn db_failure(error: DbError) -> InboundFailure {
    if error.is_transient() {
        InboundFailure::Transient
    } else {
        InboundFailure::Stop
    }
}

/// Guarded counterpart: a fence refusal (stale generation, erase latch, a
/// nested write side) means the service is finished; the frame is retried
/// against the rebuilt service instead of being classified terminal.
fn guarded_db_failure(error: GuardedError<DbError>) -> InboundFailure {
    match error {
        GuardedError::Gate(_) => InboundFailure::Transient,
        GuardedError::Inner(error) => db_failure(error),
    }
}

/// Advances the inbound high-water mark inside an open transaction. Every
/// consumed frame (stored, duplicate, placeholder, quarantine, control) runs
/// this, so a crash can never replay a frame the client already handled.
fn advance_inbound_cursor(
    transaction: &rusqlite::Transaction<'_>,
    server_seq: u64,
) -> Result<(), rusqlite::Error> {
    transaction.execute(
        "INSERT INTO sync_state (scope, last_applied_seq) VALUES (?1, ?2) \
         ON CONFLICT(scope) DO UPDATE SET \
         last_applied_seq = MAX(last_applied_seq, excluded.last_applied_seq)",
        rusqlite::params![
            rows::SCOPE_INBOUND,
            i64::try_from(server_seq).unwrap_or(i64::MAX)
        ],
    )?;
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

fn attachment_plaintext_size(attachment: &keel_core::envelope::InnerAttachment) -> u64 {
    attachment.ciphertext_size.saturating_sub(
        keel_core::media_stream::HEADER_BYTES as u64
            + u64::from(attachment.chunks) * keel_core::media_stream::TAG_BYTES as u64,
    )
}

fn attachments_from_media(media: &keel_core::envelope::MediaInner) -> Vec<MessageAttachment> {
    let kind = match media.kind {
        keel_core::envelope::INNER_IMAGE => MediaKind::Image,
        keel_core::envelope::INNER_VOICE => MediaKind::Voice,
        _ => return Vec::new(),
    };
    let mut out: Vec<MessageAttachment> = media
        .attachments
        .iter()
        .filter(|attachment| attachment.variant == 0)
        .map(|attachment| MessageAttachment {
            attachment_id: attachment.attachment_id.clone(),
            kind,
            mime: attachment.mime.clone(),
            plaintext_size: attachment_plaintext_size(attachment),
            media_id: attachment.media_id.clone(),
            preview_media_id: None,
            filename: attachment.filename.clone(),
            duration_ms: attachment.duration_ms.map(u64::from),
            width: attachment.width,
            height: attachment.height,
        })
        .collect();
    for preview in media
        .attachments
        .iter()
        .filter(|attachment| attachment.variant == 1)
    {
        if let Some(main) = out
            .iter_mut()
            .find(|main| main.attachment_id == preview.attachment_id)
        {
            main.preview_media_id = Some(preview.media_id.clone());
        }
    }
    out
}

fn invalid() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn not_found() -> CommandError {
    CommandError::new(ErrorCode::NotFound)
}

/// Decrypted presentation fields for one stored row. `Debug` never prints the
/// text or the reply target id.
struct ContentFields {
    kind: MessageKind,
    text: Option<String>,
    attachments: Option<Vec<MessageAttachment>>,
    reply_to: Option<String>,
}

impl std::fmt::Debug for ContentFields {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContentFields")
            .field("kind", &self.kind)
            .field("text", &self.text.as_ref().map(|_| "<redacted>"))
            .field("attachments", &self.attachments.as_ref().map(Vec::len))
            .field("reply_to", &self.reply_to.as_ref().map(|_| "<id>"))
            .finish()
    }
}

fn outer_kind(row: &StoredMessage) -> MessageKind {
    if row.kind == i64::from(keel_core::envelope::KIND_MEDIA) {
        MessageKind::Media
    } else {
        MessageKind::Text
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendAccepted {
    id: String,
    server_seq: u64,
    received_at: u64,
}

/// Outcome of one delivery attempt, after transport-error reconciliation.
enum Delivery {
    /// The server accepted the envelope (`202`).
    Accepted { seq: u64, received_at: u64 },
    /// The receipt ledger already knows this id; no resend was needed.
    Settled { status: DeliveryStatus },
}

fn parse_send_accepted(bytes: &[u8], id_text: &str) -> Result<Delivery, CommandError> {
    let accepted: SendAccepted = http::decode_json(bytes).map_err(CommandError::from)?;
    if accepted.id != id_text {
        return Err(internal_error());
    }
    Ok(Delivery::Accepted {
        seq: accepted.server_seq,
        received_at: accepted.received_at,
    })
}

#[derive(Deserialize)]
struct AckAccepted {
    acked: Vec<String>,
}

#[derive(Deserialize)]
#[allow(dead_code)] // wired to the WS supervisor in S2-5
struct StatusEntry {
    id: String,
    status: DeliveryStatus,
}

#[derive(Deserialize)]
struct StatusResponse {
    statuses: Vec<StatusEntry>,
}

impl MessagingService {
    pub async fn message_send(
        &self,
        request: MessageSendRequest,
    ) -> Result<MessageSendResponse, CommandError> {
        self.require_network()?;
        // `Unknown` is an inbound-only value; a request may only carry the
        // kinds this client can actually produce.
        if !request.kind.is_sendable() {
            return Err(invalid());
        }
        if request.client_id.is_empty() || request.client_id.len() > MAX_CLIENT_ID_BYTES {
            return Err(invalid());
        }
        let own = self.vault.chat_address()?;
        let (peer_key, peer) = rows::peer_key(&request.to)?;
        if peer == own {
            return Err(invalid());
        }
        let text = request.text.as_deref().unwrap_or_default();
        if text.len() > MAX_TEXT_BYTES {
            return Err(invalid());
        }
        // A repeated clientId is the same logical send: non-failed rows are
        // reported as stored. A failed row is retried in place through the
        // same delivery path so no duplicate local row is created.
        if let Some((id, status, sent_at)) = self.client_send(&peer, &request.client_id)? {
            if status != MessageStatus::Failed {
                return Ok(MessageSendResponse {
                    id,
                    status,
                    sent_at: Some(sent_at),
                });
            }
            let row = self.message_row(&id)?.ok_or_else(not_found)?;
            let check_now = self.clock.now_ms();
            if row.deleted_at.is_some()
                || row
                    .expire_at
                    .is_some_and(|expire_at| expire_at <= check_now)
            {
                return Err(not_found());
            }
            let status = self.resend_stored_row(&row).await?;
            return Ok(MessageSendResponse {
                id: row.id,
                status,
                sent_at: Some(row.sent_at),
            });
        }
        // Reply target validation runs after idempotency dedupe and before
        // expiry/profile capture or inner construction. A stored failed row
        // was already resent above and is never re-validated.
        let reply_to = match request.reply_to.as_deref() {
            Some(raw) => Some(self.validate_reply_target(
                raw,
                &peer,
                self.clock.now_ms(),
            )?),
            None => None,
        };
        // New-message only: snapshot the setting after (peer, clientId) dedupe
        // and before building the inner payload; retries reuse the stored row.
        let expiry_secs = self
            .settings_store()
            .settings_get()
            .message_expiry_secs
            .filter(|value| is_transmissible_message_expiry_secs(*value));
        // Read the sender profile once at send time (design §1: sent-time value,
        // not enqueue-time). The same fields go on both text and media inners.
        let profile = self.outgoing_profile_fields()?;
        let (kind, inner, media_ids) = match request.kind {
            MessageKind::Text => {
                if text.is_empty() || request.attachments.is_some() {
                    return Err(invalid());
                }
                (
                    keel_core::envelope::KIND_TEXT,
                    Zeroizing::new(keel_core::envelope::text_inner_with_reply(
                        text,
                        profile.as_ref(),
                        expiry_secs,
                        reply_to.as_ref(),
                    )),
                    Vec::new(),
                )
            }
            // `Unknown` was rejected by the `is_sendable` check above. The
            // wildcard is required because the enum is `#[non_exhaustive]`; a
            // future kind lands here and is refused rather than sent.
            MessageKind::Media => {
                // Media is only sendable once the relation is accepted. The
                // 4 KiB first-request judgment below structurally covers media
                // (by inner length), but it can never fire for one: accepted
                // conversations stay at the 15 KiB text budget.
                if self.base_relation_of(&peer)? != Relation::Accepted {
                    return Err(invalid());
                }
                let attachments = request.attachments.as_deref().ok_or_else(invalid)?;
                let (kind_code, inner_atts, media_ids) =
                    self.media_attachments_for_send(&peer, attachments)?;
                let inner_atts = Zeroizing::new(inner_atts);
                let caption = (!text.is_empty()).then_some(text);
                (
                    keel_core::envelope::KIND_MEDIA,
                    keel_core::envelope::media_inner_with_reply(
                        kind_code,
                        caption,
                        &inner_atts,
                        profile.as_ref(),
                        expiry_secs,
                        reply_to.as_ref(),
                    ),
                    media_ids,
                )
            }
            _ => return Err(invalid()),
        };
        // The server caps the first request to a peer (relation not accepted and
        // no local outbound yet) at 4 KiB ciphertext. Judged after idempotency
        // dedupe and before enqueue, so an over-long request is never stored.
        // Deliberate: a second message to a peer that is still not accepted is
        // NOT size-checked here; the server's rate limiting is the backstop for
        // that case (the 4 KiB cap only covers the genuine first request).
        if self.base_relation_of(&peer)? != Relation::Accepted
            && !self.has_outbound(&peer)?
            && !first_request_fits(inner.len())
        {
            return Err(first_request_too_long());
        }
        let now = self.clock.now_ms();
        let id_bytes = keel_core::envelope::random_message_id().map_err(|_| internal_error())?;
        let id = rows::message_id_text(&id_bytes);
        let (local_blob, nonce) = self.lsk_seal(&inner)?;
        self.insert_outgoing(
            &id,
            &request.client_id,
            &peer,
            now,
            i64::from(kind),
            &local_blob,
            &nonce,
            expiry_secs,
            &media_ids,
        )?;

        match self
            .deliver(&peer, &peer_key, &id_bytes, now, kind, &inner, &media_ids)
            .await
            .and_then(|delivery| self.settle_delivery(&id, &peer, delivery))
        {
            Ok(status) => Ok(MessageSendResponse {
                id,
                status,
                sent_at: Some(now),
            }),
            Err(error) => {
                let _ = self.mark_failed(&id, FailureKind::of(&error));
                Err(error)
            }
        }
    }

    pub async fn message_retry(
        &self,
        request: MessageRetryRequest,
    ) -> Result<MessageRetryResponse, CommandError> {
        let row = self.message_row(&request.id)?.ok_or_else(not_found)?;
        if row.direction != rows::DIRECTION_OUT {
            return Err(not_found());
        }
        let check_now = self.clock.now_ms();
        if row.deleted_at.is_some()
            || row
                .expire_at
                .is_some_and(|expire_at| expire_at <= check_now)
        {
            return Err(not_found());
        }
        self.require_network()?;
        let current = rows::parse_status(&row.status);
        if matches!(current, MessageStatus::Delivered | MessageStatus::Expired) {
            return Ok(MessageRetryResponse {
                id: row.id,
                status: current,
            });
        }
        let status = self.resend_stored_row(&row).await?;
        Ok(MessageRetryResponse { id: row.id, status })
    }

    /// Re-delivers an existing local row after clearing its previous failure
    /// classification. Shared by `message_retry` and a repeated `message_send`
    /// whose `clientId` maps to a failed row.
    async fn resend_stored_row(&self, row: &StoredMessage) -> Result<MessageStatus, CommandError> {
        let id_bytes = rows::parse_message_id(&row.id).ok_or_else(internal_error)?;
        let (peer_key, peer) = rows::peer_key(&row.peer)?;
        let lsk = self.vault.lsk_copy()?;
        let nonce: [u8; keel_core::lsk::NONCE_BYTES] = row
            .nonce
            .as_ref()
            .and_then(|bytes| bytes.as_slice().try_into().ok())
            .ok_or_else(internal_error)?;
        let inner = keel_core::lsk::open(
            &lsk,
            &nonce,
            row.local_blob.as_deref().ok_or_else(internal_error)?,
        )
        .map_err(|_| internal_error())?;

        let now = self.clock.now_ms();
        let kind = if row.kind == i64::from(keel_core::envelope::KIND_MEDIA) {
            keel_core::envelope::KIND_MEDIA
        } else {
            keel_core::envelope::KIND_TEXT
        };
        let parsed = keel_core::envelope::parse_inner_with_meta(&inner)
            .ok()
            .map(Zeroizing::new);
        let media_ids = match parsed.as_deref().map(|parsed| &parsed.payload) {
            Some(keel_core::envelope::InnerPayload::Media(media)) => media
                .attachments
                .iter()
                .map(|attachment| attachment.media_id.clone())
                .collect(),
            _ => Vec::new(),
        };
        // The row is being resent: the previous classification no longer
        // applies, so a network failure now may re-enter the receipt poll.
        self.mark_resending(&row.id)?;
        match self
            .deliver(&peer, &peer_key, &id_bytes, now, kind, &inner, &media_ids)
            .await
            .and_then(|delivery| self.settle_delivery(&row.id, &peer, delivery))
        {
            Ok(status) => Ok(status),
            Err(error) => {
                let _ = self.mark_failed(&row.id, FailureKind::of(&error));
                Err(error)
            }
        }
    }

    /// Validates a reply target without touching network or auto-decrypt
    /// settings. Every rejection is `INVALID_INPUT`; no id is logged.
    fn validate_reply_target(
        &self,
        raw: &str,
        request_peer: &str,
        now: u64,
    ) -> Result<[u8; keel_core::envelope::MESSAGE_ID_BYTES], CommandError> {
        let target_id = rows::parse_message_id(raw).ok_or_else(invalid)?;
        if rows::message_id_text(&target_id) != raw {
            return Err(invalid());
        }
        let canonical = rows::message_id_text(&target_id);
        let row = self.stored_by("id", &canonical)?.ok_or_else(invalid)?;
        let (_, target_peer) = rows::peer_key(&row.peer).map_err(|_| invalid())?;
        if target_peer != request_peer {
            return Err(invalid());
        }
        if row.deleted_at.is_some()
            || row.inbound_placeholder.is_some()
            || row.expire_at.is_some_and(|expire_at| expire_at <= now)
            || rows::parse_status(&row.status) == MessageStatus::Expired
        {
            return Err(invalid());
        }
        if row.kind != i64::from(keel_core::envelope::KIND_TEXT)
            && row.kind != i64::from(keel_core::envelope::KIND_MEDIA)
        {
            return Err(invalid());
        }
        let parsed = self.open_row_inner_meta(&row).ok_or_else(invalid)?;
        let consistent = match &parsed.payload {
            keel_core::envelope::InnerPayload::Text(_) => {
                row.kind == i64::from(keel_core::envelope::KIND_TEXT)
            }
            keel_core::envelope::InnerPayload::Media(_) => {
                row.kind == i64::from(keel_core::envelope::KIND_MEDIA)
            }
            _ => false,
        };
        if !consistent {
            return Err(invalid());
        }
        Ok(target_id)
    }

    /// Applies a delivery outcome to the row and its request relation; returns
    /// the sender-facing status. A terminal receipt that is not `delivered`
    /// stays an error so the bubble never flips to a success it did not get.
    fn settle_delivery(
        &self,
        id: &str,
        peer: &str,
        delivery: Delivery,
    ) -> Result<MessageStatus, CommandError> {
        match delivery {
            Delivery::Accepted { seq, received_at } => {
                if self.mark_sent(id, seq, received_at)? {
                    self.mark_request_if_new(peer)?;
                }
                Ok(MessageStatus::Sent)
            }
            // `apply_receipt` already wrote the terminal row state and, for a
            // first message, the relation.
            Delivery::Settled { status } => match status {
                DeliveryStatus::Delivered => Ok(MessageStatus::Delivered),
                _ => Err(CommandError::new(ErrorCode::Network)),
            },
        }
    }

    /// The first outbound message to a peer starts a request; record that
    /// locally so the sender's UI shows it as pending. A previous request that
    /// settled as `rejected` returns to pending once a send succeeds again
    /// (e.g. the peer lifted their block). Accepted or blocked relations are
    /// left alone. A later `delivered` receipt promotes a stale `requested`
    /// to `accepted`.
    fn mark_request_if_new(&self, peer: &str) -> Result<(), CommandError> {
        use rusqlite::OptionalExtension;

        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let epoch = self.storage_epoch();
        let changed = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let blocked: i64 = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM local_blocks WHERE peer = ?1)",
                    [peer],
                    |row| row.get(0),
                )?;
                let base: Option<String> = transaction
                    .query_row(
                        "SELECT relation FROM relations WHERE peer = ?1",
                        [peer],
                        |row| row.get(0),
                    )
                    .optional()?;
                if blocked == 0 && matches!(base.as_deref(), None | Some("rejected")) {
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                         VALUES (?1, 'requested', NULL, NULL, ?2) \
                         ON CONFLICT(peer) DO UPDATE SET relation = 'requested', \
                         blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
                        rusqlite::params![peer, now],
                    )?;
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(true);
                }
                commit_guarded(transaction, guard, epoch)?;
                Ok(false)
            })
            .map_err(|error| guarded_db_error("mark_request_if_new", error))?;
        if changed {
            self.emit_relation_updated()?;
        }
        Ok(())
    }

    pub async fn message_ack(
        &self,
        request: MessageAckRequest,
    ) -> Result<MessageAckResponse, CommandError> {
        self.require_network()?;
        if request.ids.is_empty() || request.ids.len() > 200 {
            return Err(invalid());
        }
        for id in &request.ids {
            if rows::parse_message_id(id).is_none() {
                return Err(invalid());
            }
        }
        let body = json!({ "ids": request.ids });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/ack", Some(&body))
            .await?;
        let response: AckAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        Ok(MessageAckResponse {
            acked: response.acked,
        })
    }

    /// Local pagination by the conversation-local monotonic sequence; returns
    /// the page in ascending order with text decrypted in memory.
    ///
    /// Inbound rows are only readable once the relationship is accepted: an
    /// unaccepted request's content belongs to `request_list`, not the chat.
    pub fn message_list(
        &self,
        request: MessageListRequest,
    ) -> Result<MessageListResponse, CommandError> {
        let (_, peer) = rows::peer_key(&request.address)?;
        if request.limit == 0 || request.limit > 200 {
            return Err(invalid());
        }
        let inbound_readable = self.effective_relation_of(&peer)? == Relation::Accepted;
        let limit = i64::from(request.limit);
        let before = request.before_seq.map(|value| value as i64);
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let mut stored = self
            .db
            .with_connection(|connection| {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE peer = ?1 AND kind IN (?2, ?3) AND (?4 IS NULL OR local_seq < ?4) \
                     AND (?6 OR direction = ?7) \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?8) \
                     ORDER BY local_seq DESC LIMIT ?5"
                );
                let mut statement = connection.prepare(&sql)?;
                let iter = statement.query_map(
                    rusqlite::params![
                        peer,
                        rows::KIND_TEXT,
                        rows::KIND_MEDIA,
                        before,
                        limit + 1,
                        inbound_readable,
                        rows::DIRECTION_OUT,
                        now
                    ],
                    StoredMessage::read,
                )?;
                let mut out = Vec::new();
                for row in iter {
                    out.push(row?);
                }
                Ok(out)
            })
            .map_err(CommandError::from)?;

        let has_more = stored.len() > usize::try_from(limit).unwrap_or(usize::MAX);
        stored.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        stored.reverse();

        let auto_decrypt = self.settings_store().auto_decrypt_messages_enabled();
        let messages = stored
            .iter()
            .map(|row| {
                // Placeholder rows stay system notices; every other row is
                // sealed when delayed decrypt is active, and no content
                // decryption happens for it here.
                let sealed = !auto_decrypt && row.inbound_placeholder.is_none();
                let content = if sealed {
                    ContentFields {
                        kind: outer_kind(row),
                        text: None,
                        attachments: None,
                        reply_to: None,
                    }
                } else {
                    self.message_content(row)
                };
                let status = rows::parse_status(&row.status);
                // `receivedAt` is exposed only for outgoing rows the server
                // accepted (sent/delivered); inbound rows and rows that fell
                // back to sending/failed/expired never surface a stale column.
                let received_at = if row.direction == rows::DIRECTION_OUT
                    && matches!(status, MessageStatus::Sent | MessageStatus::Delivered)
                {
                    row.received_at
                } else {
                    None
                };
                Ok(Message {
                    id: row.id.clone(),
                    address: row.peer.clone(),
                    direction: if row.direction == rows::DIRECTION_IN {
                        MessageDirection::In
                    } else {
                        MessageDirection::Out
                    },
                    status,
                    kind: content.kind,
                    sent_at: row.sent_at,
                    server_seq: row.server_seq,
                    local_seq: Some(row.local_seq),
                    text: content.text,
                    attachments: content.attachments,
                    sealed: sealed.then_some(true),
                    undecodable: row.inbound_placeholder.is_some().then_some(true),
                    client_id: row.client_id.clone(),
                    failure_kind: message_failure_kind(row),
                    received_at,
                    reply_to: content.reply_to,
                })
            })
            .collect::<Result<Vec<_>, CommandError>>()?;
        Ok(MessageListResponse { messages, has_more })
    }

    /// Decrypts exactly one stored message for a delayed-decrypt tap.
    ///
    /// Validates the vault is unlocked and the peer relationship scope before
    /// looking the row up:
    /// - `accepted`: inbound and outbound stored rows are revealable;
    /// - `requested`: only the peer's current latest inbound text row (the
    ///   `previewMessageId` row used by `request_list`) is revealable;
    /// - blocked or any other relation: `NOT_FOUND`.
    ///
    /// Every non-eligible row (wrong peer, deleted, expired, placeholder,
    /// unknown id, non-preview request row) returns `NOT_FOUND` without
    /// revealing whether a message exists. Read-only: no database writes, no
    /// read/status/timestamp changes and no logging.
    pub fn message_reveal(
        &self,
        request: MessageRevealRequest,
    ) -> Result<MessageRevealResponse, CommandError> {
        if !self.vault.is_unlocked() {
            return Err(super::vault_locked_error());
        }
        let (_, peer) = rows::peer_key(&request.address)?;
        if !is_valid_message_id(&request.message_id) {
            return Err(invalid());
        }
        let relation = self.effective_relation_of(&peer)?;
        let requested_preview_only = match relation {
            Relation::Accepted => false,
            Relation::Requested => {
                // Request cards may reveal only the single inbound text row
                // whose preview they show; everything else stays hidden.
                let Some((preview_id, _)) = self.latest_inbound_preview(&peer) else {
                    return Err(not_found());
                };
                if preview_id != request.message_id {
                    return Err(not_found());
                }
                true
            }
            _ => return Err(not_found()),
        };
        let Some(row) = self.stored_by("id", &request.message_id)? else {
            return Err(not_found());
        };
        let (_, row_peer) = rows::peer_key(&row.peer).map_err(|_| not_found())?;
        let eligible_kind = if requested_preview_only {
            row.direction == rows::DIRECTION_IN && row.kind == rows::KIND_TEXT
        } else {
            row.kind == rows::KIND_TEXT || row.kind == rows::KIND_MEDIA
        };
        if row_peer != peer
            || !eligible_kind
            || row.deleted_at.is_some()
            || row.inbound_placeholder.is_some()
        {
            return Err(not_found());
        }
        let now = self.clock.now_ms();
        if row.expire_at.is_some_and(|expire_at| expire_at <= now) {
            return Err(not_found());
        }
        // A lock racing the read must still fail closed rather than return
        // content decrypted with an about-to-be-dropped key.
        if !self.vault.is_unlocked() {
            return Err(super::vault_locked_error());
        }
        let content = self.message_content(&row);
        Ok(MessageRevealResponse {
            id: row.id,
            kind: content.kind,
            text: content.text,
            attachments: content.attachments,
            reply_to: content.reply_to,
        })
    }

    /// Local-only lookup from a live message id to its peer and current
    /// relation. Never reads message content, timestamps or attachment
    /// metadata, and never touches the network.
    pub fn message_peer_get(
        &self,
        request: MessagePeerGetRequest,
    ) -> Result<MessagePeerGetResponse, CommandError> {
        if !self.vault.is_unlocked() {
            return Err(super::vault_locked_error());
        }
        if !is_valid_message_id(&request.message_id) {
            return Err(invalid());
        }
        let epoch = self.storage_epoch();
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let peer: Option<String> = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                use rusqlite::OptionalExtension;

                Ok(connection
                    .query_row(
                        "SELECT peer FROM messages WHERE id = ?1 \
                         AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?2) \
                         LIMIT 1",
                        rusqlite::params![request.message_id, now],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .map_err(|error| guarded_db_error("message_peer_get", error))?;
        let Some(peer) = peer else {
            return Ok(MessagePeerGetResponse {
                address: None,
                relation: None,
            });
        };
        let relation = self.effective_relation_of(&peer)?;
        Ok(MessagePeerGetResponse {
            address: Some(peer),
            relation: Some(relation),
        })
    }

    /// Kind, text body/caption and attachment metadata for one stored row.
    ///
    /// The kind comes from the inner payload: the stored column holds the
    /// *outer* envelope kind (1/2), so an inner type this client does not know
    /// (`t: 99`) is only visible here. Unknown rows keep their envelope and row
    /// but expose no content and never trigger a download.
    fn message_content(&self, row: &StoredMessage) -> ContentFields {
        let empty = |kind| ContentFields {
            kind,
            text: None,
            attachments: None,
            reply_to: None,
        };
        if row.inbound_placeholder.is_some() {
            // Placeholder rows are never decrypted and retain only their
            // outer text/media kind.
            return empty(outer_kind(row));
        }
        let Some(parsed) = self.open_row_inner_meta(row) else {
            // An undecryptable row falls back to its stored outer kind.
            return empty(outer_kind(row));
        };
        let reply_to = parsed
            .reply_to
            .as_ref()
            .map(rows::message_id_text);
        match &parsed.payload {
            keel_core::envelope::InnerPayload::Text(text) => ContentFields {
                kind: MessageKind::Text,
                text: Some(text.clone()),
                attachments: None,
                reply_to,
            },
            keel_core::envelope::InnerPayload::Media(media) => ContentFields {
                kind: MessageKind::Media,
                text: media.caption.clone(),
                attachments: Some(attachments_from_media(media)),
                reply_to,
            },
            keel_core::envelope::InnerPayload::Unsupported(inner_kind) => {
                empty(MessageKind::Unknown {
                    inner_kind: *inner_kind,
                })
            }
            _ => empty(outer_kind(row)),
        }
    }

    fn open_row_inner_meta(
        &self,
        row: &StoredMessage,
    ) -> Option<Zeroizing<keel_core::envelope::ParsedInner>> {
        if row.direction == rows::DIRECTION_OUT {
            let lsk = self.vault.lsk_copy().ok()?;
            let nonce: [u8; keel_core::lsk::NONCE_BYTES] =
                row.nonce.as_ref()?.as_slice().try_into().ok()?;
            let inner = keel_core::lsk::open(&lsk, &nonce, row.local_blob.as_ref()?).ok()?;
            return keel_core::envelope::parse_inner_with_meta(&inner)
                .ok()
                .map(Zeroizing::new);
        }
        let bytes = row.envelope.as_ref()?;
        let (key, canonical) = rows::peer_key(&row.peer).ok()?;
        let opened = self.vault.open_envelope(&canonical, &key, bytes).ok()?;
        keel_core::envelope::parse_inner_with_meta(&opened.inner)
            .ok()
            .map(Zeroizing::new)
    }

    /// Applies an inbound envelope: decrypts, stores the raw envelope, and
    /// advances the inbound cursor in the same transaction. Returns the event
    /// payload when a new row was inserted.
    ///
    /// Terminal frame failures keep the public `CommandError` shape for
    /// existing callers; the WS supervisor uses the classified variant below.
    pub fn apply_inbound(
        &self,
        envelope_bytes: &[u8],
        server_seq: u64,
    ) -> Result<Option<MessageReceivedPayload>, CommandError> {
        self.apply_inbound_classified(envelope_bytes, server_seq)
            .map_err(|_| internal_error())
    }

    /// Inbound replay precheck: a tombstoned or already-expired (even if not
    /// cleaned yet) id is consumed without decrypting or touching profiles.
    fn inbound_replay_is_dead(&self, id: &str) -> Result<bool, InboundFailure> {
        use rusqlite::OptionalExtension;
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        self.db
            .with_connection(|connection| {
                let row: Option<(Option<i64>, Option<i64>)> = connection
                    .query_row(
                        "SELECT deleted_at, expire_at FROM messages WHERE id = ?1",
                        [id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                Ok(match row {
                    Some((deleted_at, expire_at)) => {
                        deleted_at.is_some() || expire_at.is_some_and(|value| value <= now)
                    }
                    None => false,
                })
            })
            .map_err(db_failure)
    }

    /// Consumes a control frame: the cursor is persisted (so a restart never
    /// replays it) with no message row, and the frame is never acked.
    ///
    /// Deliberate behavior change: while the vault is locked (closed database)
    /// or the database is busy, a control frame is no longer silently consumed
    /// but classifies as Transient → Retry; after a lock the network gate is
    /// closed, so the session ends as Stop. Harmless: retrying a control frame
    /// only repeats a cursor advance.
    fn consume_control_frame(&self, server_seq: u64) -> Result<(), InboundFailure> {
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                advance_inbound_cursor(&transaction, server_seq)?;
                commit_guarded(transaction, guard, epoch)
            })
            .map_err(guarded_db_failure)
    }

    /// Classified apply used by the WS supervisor. A terminal, attributable
    /// frame failure writes a placeholder row in the same transaction as the
    /// cursor advance; an unattributable one is returned for quarantine.
    pub(crate) fn apply_inbound_classified(
        &self,
        envelope_bytes: &[u8],
        server_seq: u64,
    ) -> Result<Option<MessageReceivedPayload>, InboundFailure> {
        let envelope = keel_core::envelope::decode(envelope_bytes)
            .map_err(|_| InboundFailure::Terminal(TerminalReason::Malformed))?;
        if envelope.header.kind == keel_core::envelope::KIND_CONTROL {
            // Control frames carry acks for the server, not user-visible rows.
            // They are still consumed: the cursor is persisted so a restart
            // never replays one, and they are never acknowledged.
            return self.consume_control_frame(server_seq).map(|()| None);
        }
        // A locked vault says nothing about the frame: never a placeholder.
        if !self.vault.is_unlocked() {
            return Err(InboundFailure::Transient);
        }
        let id = rows::message_id_text(&envelope.header.id);
        if self.inbound_replay_is_dead(&id)? {
            return self.consume_control_frame(server_seq).map(|()| None);
        }
        let (from_key, from) = rows::peer_key(&envelope.header.from)
            .map_err(|_| InboundFailure::Terminal(TerminalReason::Malformed))?;
        let opened = match self
            .vault
            .open_envelope_classified(&from, &from_key, envelope_bytes)
        {
            Ok(opened) => opened,
            // Local state, not the frame: retry and never mark it.
            Err(OpenEnvelopeFailure::Transient) => return Err(InboundFailure::Transient),
            Err(OpenEnvelopeFailure::Malformed) => {
                return Err(InboundFailure::Terminal(TerminalReason::Malformed));
            }
            Err(OpenEnvelopeFailure::WrongRecipient | OpenEnvelopeFailure::Undecryptable) => {
                return self.store_placeholder(
                    envelope_bytes,
                    &envelope,
                    &from,
                    server_seq,
                    TerminalReason::Undecryptable,
                );
            }
        };
        let now = self.clock.now_ms();

        let (payload, profile, exp) =
            match keel_core::envelope::parse_inner_with_meta(&opened.inner) {
                // Wrap the decoded plaintext (text body / media caption and content
                // keys) so it is zeroized on drop like every other decrypted buffer;
                // `InnerPayload` itself is unchanged and still matches as before.
                Ok(keel_core::envelope::ParsedInner {
                    payload,
                    profile,
                    exp,
                    ..
                }) => (Zeroizing::new(payload), profile, exp),
                Err(_) => {
                    // A broken inner on a media frame is media metadata gone bad;
                    // on a text frame it is a malformed payload.
                    let reason = if envelope.header.kind == keel_core::envelope::KIND_MEDIA {
                        TerminalReason::InvalidMedia
                    } else {
                        TerminalReason::Malformed
                    };
                    return self.store_placeholder(
                        envelope_bytes,
                        &envelope,
                        &from,
                        server_seq,
                        reason,
                    );
                }
            };
        let media = match &*payload {
            keel_core::envelope::InnerPayload::Media(media) => Some(media),
            _ => None,
        };
        // An inner kind this client knows is not a bad frame; invalid media
        // metadata on a media frame is.
        if let Some(media) = &media
            && !valid_media_inner(envelope.header.kind, media)
        {
            return self.store_placeholder(
                envelope_bytes,
                &envelope,
                &from,
                server_seq,
                TerminalReason::InvalidMedia,
            );
        }
        let media_kind = media
            .as_ref()
            .map(|media| media_kind_name(media.kind))
            .transpose()
            .map_err(|_| InboundFailure::Terminal(TerminalReason::InvalidMedia))?;
        // Peer profile carried by this frame. Only text/media frames yield one
        // (`None` = nothing to update). Invalid fields are dropped individually:
        // a bad nickname loses just the nickname, an out-of-pool `a` is ignored.
        let profile_update: Option<(Option<String>, Option<i64>)> = profile.map(|fields| {
            let nickname = fields
                .nickname
                .as_deref()
                .and_then(|raw| validate_nickname(raw).ok());
            let avatar = fields
                .avatar_id
                .filter(|id| *id < AVATAR_POOL_SIZE)
                .map(i64::from);
            (nickname, avatar)
        });
        // Seal attachment keys before taking the database mutex: command code
        // must never take the vault lock while holding it.
        let mut sealed_avatars = Vec::new();
        if let Some(media) = &media {
            for attachment in &media.attachments {
                let (sealed, nonce) = self
                    .lsk_seal(&attachment.content_key[..])
                    .map_err(|_| InboundFailure::Transient)?;
                sealed_avatars.push((sealed, nonce));
            }
        }

        let epoch = self.storage_epoch();
        let inserted = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let seq = i64::try_from(server_seq).unwrap_or(i64::MAX);
                if seq <= deleted_through_server_seq(&transaction, &from)? {
                    advance_inbound_cursor(&transaction, server_seq)?;
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(false);
                }
                let local_seq: i64 = transaction.query_row(
                    "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                    [],
                    |row| row.get(0),
                )?;
                let changed = transaction.execute(
                    "INSERT OR IGNORE INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                      server_seq, envelope, unread, exp_secs, exp_checked) \
                     VALUES (?1, 1, ?2, ?3, 'delivered', ?4, ?5, ?6, ?7, ?8, 1, ?9, 1)",
                    rusqlite::params![
                        id,
                        from,
                        i64::from(opened.kind),
                        i64::try_from(opened.sent_at).unwrap_or(i64::MAX),
                        i64::try_from(now).unwrap_or(i64::MAX),
                        local_seq,
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        envelope_bytes,
                        exp.map(|value| i64::try_from(value).unwrap_or(i64::MAX))
                    ],
                )?;
                if changed > 0 {
                    if let (Some(kind), Some(media)) = (media_kind, &media) {
                        for (attachment, (sealed, nonce)) in
                            media.attachments.iter().zip(sealed_avatars)
                        {
                            let plaintext_size = attachment.ciphertext_size.saturating_sub(
                                keel_core::media_stream::HEADER_BYTES as u64
                                    + u64::from(attachment.chunks)
                                        * keel_core::media_stream::TAG_BYTES as u64,
                            );
                            let sha = attachment.plaintext_sha256.map(|bytes| hex_lower(&bytes));
                            let media_id = &attachment.media_id;
                            transaction.execute(
                                "INSERT OR IGNORE INTO media_objects \
                                 (upload_id, media_id, message_id, peer, attachment_id, variant, \
                                  kind, mime, plaintext_size, duration_ms, width, height, \
                                  key_sealed, key_nonce, header, ciphertext_sha256, \
                                  ciphertext_size, plaintext_sha256, chunk_bytes, chunks, \
                                  direction, accepted_at, expires_at, created_at) \
                                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, \
                                  ?13, ?14, ?15, NULL, ?16, ?17, ?18, ?19, 1, NULL, NULL, ?20)",
                                rusqlite::params![
                                    &media_id,
                                    &media_id,
                                    &id,
                                    &from,
                                    attachment.attachment_id,
                                    if attachment.variant == 0 {
                                        "media"
                                    } else {
                                        "preview"
                                    },
                                    kind,
                                    attachment.mime,
                                    i64::try_from(plaintext_size).unwrap_or(i64::MAX),
                                    attachment.duration_ms.map(i64::from),
                                    attachment.width.map(i64::from),
                                    attachment.height.map(i64::from),
                                    &sealed,
                                    &nonce[..],
                                    attachment.header,
                                    i64::try_from(attachment.ciphertext_size).unwrap_or(i64::MAX),
                                    sha,
                                    i64::from(attachment.chunk_bytes),
                                    i64::from(attachment.chunks),
                                    i64::try_from(now).unwrap_or(i64::MAX),
                                ],
                            )?;
                        }
                    }
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, updated_at) \
                         VALUES (?1, 'requested', ?2) ON CONFLICT(peer) DO NOTHING",
                        rusqlite::params![from, i64::try_from(now).unwrap_or(i64::MAX)],
                    )?;
                    note_new_activity(&transaction, &from)?;
                }
                // Upsert the peer's last-seen profile in the same transaction.
                // `updated_at` is the message `sent_at`; a strictly newer frame
                // wins, so out-of-order or replayed frames never clobber a newer
                // value. An absent field is a real null (the sender has none).
                if let Some((nickname, avatar_id)) = profile_update {
                    transaction.execute(
                        "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) \
                         VALUES (?1, ?2, ?3, ?4) \
                         ON CONFLICT(peer) DO UPDATE SET nickname = excluded.nickname, \
                         avatar_id = excluded.avatar_id, updated_at = excluded.updated_at \
                         WHERE excluded.updated_at > peer_profiles.updated_at",
                        rusqlite::params![
                            from,
                            nickname,
                            avatar_id,
                            i64::try_from(opened.sent_at).unwrap_or(i64::MAX)
                        ],
                    )?;
                }
                // Every consumed frame advances the cursor; a duplicate id
                // (changed=0) in particular backfills an externally rewound
                // cursor instead of leaving it behind the frame.
                advance_inbound_cursor(&transaction, server_seq)?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(changed > 0)
            })
            .map_err(guarded_db_failure)?;

        if !inserted {
            return Ok(None);
        }
        Ok(Some(MessageReceivedPayload {
            message_id: id,
            server_seq,
            unread_count: None,
        }))
    }

    /// Keeps an inbound placeholder for a terminal, frame-derived failure. The
    /// row is written with the cursor advance in one transaction; no relation
    /// is created, `unread` stays 0, and the raw envelope is kept so the row
    /// never decrypts into content.
    fn store_placeholder(
        &self,
        envelope_bytes: &[u8],
        envelope: &keel_core::envelope::Envelope,
        peer: &str,
        server_seq: u64,
        reason: TerminalReason,
    ) -> Result<Option<MessageReceivedPayload>, InboundFailure> {
        let id = rows::message_id_text(&envelope.header.id);
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let inserted = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let seq = i64::try_from(server_seq).unwrap_or(i64::MAX);
                if seq <= deleted_through_server_seq(&transaction, peer)? {
                    advance_inbound_cursor(&transaction, server_seq)?;
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(false);
                }
                let local_seq: i64 = transaction.query_row(
                    "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                    [],
                    |row| row.get(0),
                )?;
                let changed = transaction.execute(
                    "INSERT OR IGNORE INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                      server_seq, envelope, unread, inbound_placeholder, exp_checked) \
                     VALUES (?1, 1, ?2, ?3, 'delivered', ?4, ?5, ?6, ?7, ?8, 0, ?9, 1)",
                    rusqlite::params![
                        id,
                        peer,
                        i64::from(envelope.header.kind),
                        // An undecryptable frame's header time is unauthenticated:
                        // clamp the placeholder to now so it cannot reorder history.
                        i64::try_from(now).unwrap_or(i64::MAX),
                        i64::try_from(now).unwrap_or(i64::MAX),
                        local_seq,
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        envelope_bytes,
                        reason.as_str()
                    ],
                )?;
                // A replayed placeholder is still a consumed frame: backfill
                // the cursor the same way as a fresh one.
                advance_inbound_cursor(&transaction, server_seq)?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(changed > 0)
            })
            .map_err(guarded_db_failure)?;
        Ok(inserted.then_some(MessageReceivedPayload {
            message_id: id,
            server_seq,
            unread_count: None,
        }))
    }

    /// Keeps a frame that cannot be attributed to any peer. The row and the
    /// cursor advance commit together; an empty id (never NULL) keeps replays
    /// of the same `server_seq` deduplicated. Callers never ack these frames.
    pub(crate) fn record_quarantined_frame(
        &self,
        server_seq: u64,
        frame: &[u8],
        reason: TerminalReason,
    ) -> Result<bool, InboundFailure> {
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let inserted = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let changed = transaction.execute(
                    "INSERT OR IGNORE INTO inbound_quarantine \
                     (id, server_seq, frame, reason, created_at) VALUES ('', ?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        frame,
                        reason.as_str(),
                        i64::try_from(now).unwrap_or(i64::MAX)
                    ],
                )?;
                // The cursor advances even when the row was already stored: the
                // frame has been handled once and must not be replayed forever.
                advance_inbound_cursor(&transaction, server_seq)?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(changed > 0)
            })
            .map_err(guarded_db_failure)?;
        Ok(inserted)
    }

    /// Drops quarantined frames past the retention window. Test-only: the
    /// production sweep runs at service construction (`db.purge_quarantine`).
    #[cfg(test)]
    pub(crate) fn purge_expired_quarantine(&self) -> Result<u64, CommandError> {
        let cutoff = self.clock.now_ms().saturating_sub(QUARANTINE_RETENTION_MS);
        self.db.purge_quarantine(cutoff).map_err(CommandError::from)
    }

    /// Applies one receipt frame. Delivery states are terminal: an outgoing
    /// row never leaves `delivered`/`expired`, and a repeated state is a no-op.
    pub(crate) fn apply_receipt(
        &self,
        id: &str,
        status: DeliveryStatus,
    ) -> Result<bool, CommandError> {
        let target = rows::status_name(status.to_message_status());
        let epoch = self.storage_epoch();
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let changed = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                // A ledger answer is final: mark the kind terminal so the row
                // leaves the receipt poll even when its status was already
                // `failed` and does not change. Tombstoned or locally expired
                // rows are frozen: no status move, no resurrection.
                connection.execute(
                    "UPDATE messages SET failure_kind = 'terminal' WHERE id = ?1 \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?2) \
                     AND status NOT IN ('delivered', 'expired')",
                    rusqlite::params![id, now],
                )?;
                Ok(connection.execute(
                    "UPDATE messages SET status = ?2 WHERE id = ?1 \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?3) \
                     AND status NOT IN ('delivered', 'expired') AND status != ?2",
                    rusqlite::params![id, target, now],
                )? > 0)
            })
            .map_err(|error| guarded_db_error("apply_receipt", error))?;
        // Terminal relation effects do not depend on the row's local status:
        // a row already marked `failed` still settles the request when the
        // server reports its terminal receipt. Both helpers check the
        // relation themselves, so this is idempotent.
        match status {
            DeliveryStatus::Delivered => self.promote_request_accepted(id)?,
            DeliveryStatus::Undelivered => self.settle_request_undelivered(id)?,
            _ => {}
        }
        Ok(changed)
    }

    /// The server answers the first message with `delivered` once the peer
    /// accepts the request (contract §9); mirror that in the local relation so
    /// the sender's UI stops showing a pending request. `none` also qualifies:
    /// a receipt proves the server took a first message even when the failed
    /// send never got to mark the request locally.
    fn promote_request_accepted(&self, id: &str) -> Result<(), CommandError> {
        self.settle_request_relation(id, "accepted")
    }

    /// An `undelivered` first request is terminal: the server will never
    /// deliver it. Settle the local relation so the list stops showing a
    /// pending request; the generic "not delivered" copy keeps a rejection
    /// indistinguishable from any other non-delivery. `none` also qualifies,
    /// for the same reason as [`Self::promote_request_accepted`].
    fn settle_request_undelivered(&self, id: &str) -> Result<(), CommandError> {
        self.settle_request_relation(id, "rejected")
    }

    /// Applies a terminal receipt to the local request relation in one guarded
    /// transaction so the local-block guard, base check and write cannot
    /// interleave with a concurrent purge.
    fn settle_request_relation(
        &self,
        id: &str,
        next_relation: &'static str,
    ) -> Result<(), CommandError> {
        use rusqlite::OptionalExtension;

        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let epoch = self.storage_epoch();
        let changed = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let peer: Option<String> = transaction
                    .query_row(
                        "SELECT peer FROM messages WHERE id = ?1 AND direction = ?2 \
                         AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?3)",
                        rusqlite::params![id, rows::DIRECTION_OUT, now],
                        |row| row.get(0),
                    )
                    .optional()?;
                let Some(peer) = peer else {
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(false);
                };
                let blocked: i64 = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM local_blocks WHERE peer = ?1)",
                    [peer.as_str()],
                    |row| row.get(0),
                )?;
                let base: Option<String> = transaction
                    .query_row(
                        "SELECT relation FROM relations WHERE peer = ?1",
                        [peer.as_str()],
                        |row| row.get(0),
                    )
                    .optional()?;
                if blocked == 0 && matches!(base.as_deref(), None | Some("requested")) {
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                         VALUES (?1, ?2, NULL, NULL, ?3) \
                         ON CONFLICT(peer) DO UPDATE SET relation = excluded.relation, \
                         blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
                        rusqlite::params![peer, next_relation, now],
                    )?;
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(true);
                }
                commit_guarded(transaction, guard, epoch)?;
                Ok(false)
            })
            .map_err(|error| guarded_db_error("settle_request_relation", error))?;
        if changed {
            self.emit_relation_updated()?;
        }
        Ok(())
    }

    /// Outgoing ids still waiting for a terminal receipt, oldest first: a
    /// backlog above the window must not starve the rows closest to expiry.
    /// Rows whose send failed on a network fault also qualify for up to seven
    /// days — the envelope may have been accepted without an answer — while
    /// terminal failures are final and never polled.
    pub(crate) fn pending_receipt_ids(&self) -> Result<Vec<String>, CommandError> {
        let now = self.clock.now_ms();
        let cutoff = now.saturating_sub(RECEIPT_LOOKBACK_MS);
        let cutoff = i64::try_from(cutoff).unwrap_or(i64::MAX);
        let now = i64::try_from(now).unwrap_or(i64::MAX);
        self.db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT id FROM ( \
                       SELECT id, local_seq, 0 AS priority FROM messages \
                       WHERE direction = 2 AND status IN ('sending', 'sent') \
                         AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?2) \
                       UNION ALL \
                       SELECT id, local_seq, 1 AS priority FROM messages \
                       WHERE direction = 2 AND status = 'failed' \
                         AND failure_kind = 'network' AND sent_at >= ?1 \
                         AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?2) \
                     ) ORDER BY priority ASC, local_seq ASC LIMIT 200",
                )?;
                let iter = statement.query_map(rusqlite::params![cutoff, now], |row| row.get(0))?;
                let mut out = Vec::new();
                for row in iter {
                    out.push(row?);
                }
                Ok(out)
            })
            .map_err(CommandError::from)
    }

    /// Fetches server-authoritative delivery states for outgoing ids and
    /// applies terminal upgrades only.
    pub(crate) async fn refresh_receipts(
        &self,
        ids: &[String],
    ) -> Result<Vec<(String, DeliveryStatus)>, CommandError> {
        let statuses = self.fetch_statuses(ids).await?;
        let mut applied = Vec::new();
        for (id, status) in statuses {
            if self.apply_receipt(&id, status)? {
                applied.push((id, status));
            }
        }
        Ok(applied)
    }

    /// Queries the receipt ledger for `ids`. Success also proves the server is
    /// reachable right now, which the send reconcile relies on.
    async fn fetch_statuses(
        &self,
        ids: &[String],
    ) -> Result<Vec<(String, DeliveryStatus)>, CommandError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        self.require_network()?;
        let body = json!({ "ids": ids });
        let bytes = self
            .authorized_json_retryable_with_deadline(
                HttpMethod::Post,
                "/v1/messages/status",
                Some(&body),
                Some(Duration::from_secs(15)),
            )
            .await?;
        let response: StatusResponse = http::decode_json(&bytes).map_err(CommandError::from)?;
        Ok(response
            .statuses
            .into_iter()
            .map(|entry| (entry.id, entry.status))
            .collect())
    }

    #[allow(clippy::too_many_arguments)]
    async fn deliver(
        &self,
        peer: &str,
        peer_key: &[u8; 33],
        id: &[u8; 16],
        ts: u64,
        kind: u8,
        inner: &[u8],
        media_ids: &[String],
    ) -> Result<Delivery, CommandError> {
        let wire = self
            .vault
            .seal_envelope(peer, peer_key, *id, ts, kind, inner)?;
        let mut body = json!({ "envelope": http::base64url_encode(&wire) });
        if kind == keel_core::envelope::KIND_MEDIA {
            body["mediaIds"] = json!(media_ids);
        }
        let id_text = rows::message_id_text(id);
        let send_error = match self
            .authorized_json(HttpMethod::Post, "/v1/messages", Some(&body))
            .await
        {
            Ok(bytes) => return parse_send_accepted(&bytes, &id_text),
            // Only transport-class failures (mapped to NETWORK) may have left
            // the server with an accepted envelope and no answer. A server
            // refusal is final and must never trigger a reconcile.
            Err(error) if error.code == ErrorCode::Network => error,
            Err(error) => return Err(error),
        };

        // The envelope may have been taken even though no answer came back:
        // ask the receipt ledger before failing the row.
        match self.fetch_statuses(std::slice::from_ref(&id_text)).await {
            Ok(statuses) => {
                if let Some(status) = statuses
                    .into_iter()
                    .find(|(entry_id, _)| entry_id == &id_text)
                    .map(|(_, status)| status)
                {
                    self.apply_receipt(&id_text, status)?;
                    return Ok(Delivery::Settled { status });
                }
                // Reachable and absent: resend the same envelope once. The
                // server dedupes by message id, so this cannot double-deliver.
                let bytes = self
                    .authorized_json(HttpMethod::Post, "/v1/messages", Some(&body))
                    .await?;
                parse_send_accepted(&bytes, &id_text)
            }
            // Still unreachable: fail without spending a resend.
            Err(_) => Err(send_error),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_outgoing(
        &self,
        id: &str,
        client_id: &str,
        peer: &str,
        sent_at: u64,
        kind: i64,
        local_blob: &[u8],
        nonce: &[u8],
        exp_secs: Option<u64>,
        media_ids: &[String],
    ) -> Result<(), CommandError> {
        let epoch = self.storage_epoch();
        let expire_at = exp_secs
            .map(|secs| sent_at.saturating_add(secs.saturating_mul(1000)))
            .map(|value| i64::try_from(value).unwrap_or(i64::MAX));
        let exp_secs = exp_secs.map(|value| i64::try_from(value).unwrap_or(i64::MAX));
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                use rusqlite::OptionalExtension;
                let transaction = connection.transaction()?;
                let local_seq: i64 = transaction.query_row(
                    "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                    [],
                    |row| row.get(0),
                )?;
                transaction.execute(
                    "INSERT INTO messages \
                     (id, client_id, direction, peer, kind, status, sent_at, created_at, \
                      local_seq, local_blob, nonce, unread, exp_secs, expire_at, exp_checked) \
                     VALUES (?1, ?2, 2, ?3, ?4, 'sending', ?5, ?5, ?6, ?7, ?8, 0, ?9, ?10, 1)",
                    rusqlite::params![
                        id,
                        client_id,
                        peer,
                        kind,
                        i64::try_from(sent_at).unwrap_or(i64::MAX),
                        local_seq,
                        local_blob,
                        nonce,
                        exp_secs,
                        expire_at
                    ],
                )?;
                transaction.execute(
                    "INSERT INTO client_id_map (peer, client_id, message_id) \
                     VALUES (?1, ?2, ?3)",
                    rusqlite::params![peer, client_id, id],
                )?;
                for media_id in media_ids {
                    let row: Option<(String, i64, Option<i64>)> = transaction
                        .query_row(
                            "SELECT m.peer, m.direction, \
                             (SELECT 1 FROM messages x WHERE x.id = m.message_id AND x.id <> ?2) \
                             FROM media_objects m WHERE m.media_id = ?1",
                            rusqlite::params![media_id, id],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        )
                        .optional()?;
                    let Some((media_peer, direction, claimed)) = row else {
                        return Err(DbError::Sqlite(rusqlite::Error::QueryReturnedNoRows));
                    };
                    if media_peer != peer || direction != rows::DIRECTION_OUT || claimed.is_some() {
                        return Err(DbError::Sqlite(rusqlite::Error::QueryReturnedNoRows));
                    }
                    let changed = transaction.execute(
                        "UPDATE media_objects SET message_id = ?2 WHERE media_id = ?1",
                        rusqlite::params![media_id, id],
                    )?;
                    if changed != 1 {
                        return Err(DbError::Sqlite(rusqlite::Error::QueryReturnedNoRows));
                    }
                }
                note_new_activity(&transaction, peer)?;
                commit_guarded(transaction, guard, epoch)
            })
            .map_err(|error| guarded_db_error("insert_outgoing", error))
    }

    /// Moves a row to `sent`; terminal delivery states never move back.
    fn mark_sent(&self, id: &str, server_seq: u64, received_at: u64) -> Result<bool, CommandError> {
        let epoch = self.storage_epoch();
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                Ok(connection.execute(
                    "UPDATE messages SET status = 'sent', server_seq = ?2, received_at = ?3 \
                     WHERE id = ?1 AND deleted_at IS NULL \
                     AND (expire_at IS NULL OR expire_at > ?4) \
                     AND status NOT IN ('delivered', 'expired')",
                    rusqlite::params![
                        id,
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        i64::try_from(received_at).unwrap_or(i64::MAX),
                        now
                    ],
                )? > 0)
            })
            .map_err(|error| guarded_db_error("mark_sent", error))
    }

    /// Clears the previous failure classification before a resend. A failed
    /// row also moves to `sending` in the same transaction so a crash or
    /// cancellation before delivery never leaves a failed row with a NULL
    /// kind (startup reconcile turns `sending` into a pollable network fault).
    fn mark_resending(&self, id: &str) -> Result<(), CommandError> {
        let epoch = self.storage_epoch();
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute(
                    "UPDATE messages SET \
                     status = CASE WHEN status = 'failed' THEN 'sending' ELSE status END, \
                     failure_kind = NULL WHERE id = ?1 \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?2)",
                    rusqlite::params![id, now],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("mark_resending", error))
    }

    /// Local send/retry failure; never downgrades an already accepted row and
    /// never reclassifies one the receipt ledger already settled as terminal.
    fn mark_failed(&self, id: &str, kind: FailureKind) -> Result<(), CommandError> {
        let epoch = self.storage_epoch();
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute(
                    "UPDATE messages SET status = 'failed', failure_kind = ?2 WHERE id = ?1 \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?3) \
                     AND status IN ('sending', 'failed') \
                     AND COALESCE(failure_kind, '') != 'terminal'",
                    rusqlite::params![id, kind.as_str(), now],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("mark_failed", error))
    }

    /// Whether any outbound message to `peer` already exists. Scopes the 4 KiB
    /// first-request cap to genuinely first sends.
    fn has_outbound(&self, peer: &str) -> Result<bool, CommandError> {
        self.db
            .with_connection(|connection| {
                let exists: i64 = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM messages WHERE peer = ?1 AND direction = ?2)",
                    rusqlite::params![peer, rows::DIRECTION_OUT],
                    |row| row.get(0),
                )?;
                Ok(exists != 0)
            })
            .map_err(CommandError::from)
    }

    /// Existing send for `(peer, clientId)` (contract §6.1 scope).
    fn client_send(
        &self,
        peer: &str,
        client_id: &str,
    ) -> Result<Option<(String, MessageStatus, u64)>, CommandError> {
        self.db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT m.id, m.status, m.sent_at FROM client_id_map c \
                     JOIN messages m ON m.id = c.message_id \
                     WHERE c.peer = ?1 AND c.client_id = ?2",
                )?;
                let mut rows = statement.query(rusqlite::params![peer, client_id])?;
                match rows.next()? {
                    Some(row) => {
                        let status: String = row.get(1)?;
                        let sent_at: i64 = row.get(2)?;
                        Ok(Some((
                            row.get(0)?,
                            rows::parse_status(&status),
                            u64::try_from(sent_at).unwrap_or(0),
                        )))
                    }
                    None => Ok(None),
                }
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn message_row(&self, id: &str) -> Result<Option<StoredMessage>, CommandError> {
        self.stored_by("id", id)
    }

    pub(crate) fn stored_by(
        &self,
        column: &str,
        value: &str,
    ) -> Result<Option<StoredMessage>, CommandError> {
        let sql = format!("SELECT {MESSAGE_COLUMNS} FROM messages WHERE {column} = ?1");
        self.db
            .with_connection(|connection| {
                let mut statement = connection.prepare(&sql)?;
                let mut rows = statement.query([value])?;
                match rows.next()? {
                    Some(row) => Ok(Some(StoredMessage::read(row)?)),
                    None => Ok(None),
                }
            })
            .map_err(CommandError::from)
    }
}

#[cfg(test)]
mod content_fields_debug_tests {
    use super::*;

    #[test]
    fn content_fields_debug_redacts_text_attachments_and_reply_id() {
        let reply_id = "q6urq6urq6urq6urq6urqw";
        let fields = ContentFields {
            kind: MessageKind::Media,
            text: Some("secret caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-secret".into(),
                kind: MediaKind::Image,
                mime: "image/secret-mime".into(),
                plaintext_size: 99,
                media_id: "media-secret".into(),
                preview_media_id: Some("preview-secret".into()),
                filename: Some("secret-file.jpg".into()),
                duration_ms: None,
                width: None,
                height: None,
            }]),
            reply_to: Some(reply_id.into()),
        };
        let debug = format!("{fields:?}");
        for forbidden in [
            "secret caption",
            "att-secret",
            "image/secret-mime",
            "media-secret",
            "preview-secret",
            "secret-file.jpg",
            reply_id,
        ] {
            assert!(!debug.contains(forbidden), "leaked {forbidden}: {debug}");
        }
        assert!(debug.contains("kind: Media"), "{debug}");
        assert!(debug.contains("text: Some(\"<redacted>\")"), "{debug}");
        assert!(debug.contains("attachments: Some(1)"), "{debug}");
        assert!(debug.contains("reply_to: Some(\"<id>\")"), "{debug}");
    }
}
