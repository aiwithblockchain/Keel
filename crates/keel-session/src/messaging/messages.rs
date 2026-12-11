//! Message commands: send, retry, ack, list, inbound apply, and receipt sync.

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::{MessageReceivedPayload, RelationUpdatedPayload};
use keel_contracts::messaging::{
    DeliveryStatus, Message, MessageAckRequest, MessageAckResponse, MessageDirection, MessageKind,
    MessageListRequest, MessageListResponse, MessageRetryRequest, MessageRetryResponse,
    MessageSendRequest, MessageSendResponse, MessageStatus, Relation,
};
use serde::Deserialize;
use serde_json::json;

use super::db::{MESSAGE_COLUMNS, StoredMessage};
use super::events::MessagingEvent;
use super::http;
use super::rows;
use super::transport::HttpMethod;
use super::{MessagingService, internal_error};

/// Text plaintext is capped so the padded ciphertext stays under 16 KiB.
const MAX_TEXT_BYTES: usize = 15 * 1024;
const MAX_CLIENT_ID_BYTES: usize = 128;

fn invalid() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

fn not_found() -> CommandError {
    CommandError::new(ErrorCode::NotFound)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendAccepted {
    id: String,
    server_seq: u64,
    received_at: u64,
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
#[allow(dead_code)]
struct StatusResponse {
    statuses: Vec<StatusEntry>,
}

impl MessagingService {
    pub async fn message_send(
        &self,
        request: MessageSendRequest,
    ) -> Result<MessageSendResponse, CommandError> {
        self.require_network()?;
        if !matches!(request.kind, MessageKind::Text) || request.attachments.is_some() {
            // Media send lands in the S6 kernel step; fail closed until then so
            // a media request can never degrade into a caption-only text row.
            return Err(invalid());
        }
        let text = request.text.as_deref().unwrap_or_default();
        if text.is_empty() || text.len() > MAX_TEXT_BYTES {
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
        // A repeated clientId is the same logical send: report the stored row.
        // §6.1 scopes the idempotency key to `(from, to)`.
        if let Some((id, status, sent_at)) = self.client_send(&peer, &request.client_id)? {
            return Ok(MessageSendResponse {
                id,
                status,
                sent_at: Some(sent_at),
            });
        }

        let now = self.clock.now_ms();
        let id_bytes = keel_core::envelope::random_message_id().map_err(|_| internal_error())?;
        let id = rows::message_id_text(&id_bytes);
        let inner = keel_core::envelope::text_inner(text);
        let (local_blob, nonce) = self.lsk_seal(&inner)?;
        self.insert_outgoing(&id, &request.client_id, &peer, now, &local_blob, &nonce)?;

        match self.deliver(&peer, &peer_key, &id_bytes, now, &inner).await {
            Ok((server_seq, received_at)) => {
                self.mark_sent(&id, server_seq, received_at)?;
                self.mark_request_if_new(&peer)?;
                Ok(MessageSendResponse {
                    id,
                    status: MessageStatus::Sent,
                    sent_at: Some(now),
                })
            }
            Err(error) => {
                let _ = self.mark_failed(&id);
                Err(error)
            }
        }
    }

    pub async fn message_retry(
        &self,
        request: MessageRetryRequest,
    ) -> Result<MessageRetryResponse, CommandError> {
        self.require_network()?;
        let row = self.message_row(&request.id)?.ok_or_else(not_found)?;
        if row.direction != rows::DIRECTION_OUT {
            return Err(not_found());
        }
        let current = rows::parse_status(&row.status);
        if matches!(current, MessageStatus::Delivered | MessageStatus::Expired) {
            return Ok(MessageRetryResponse {
                id: row.id,
                status: current,
            });
        }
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
        match self.deliver(&peer, &peer_key, &id_bytes, now, &inner).await {
            Ok((server_seq, received_at)) => {
                self.mark_sent(&row.id, server_seq, received_at)?;
                self.mark_request_if_new(&peer)?;
                Ok(MessageRetryResponse {
                    id: row.id,
                    status: MessageStatus::Sent,
                })
            }
            Err(error) => {
                let _ = self.mark_failed(&row.id);
                Err(error)
            }
        }
    }

    /// The first outbound message to a peer starts a request; record that
    /// locally so the sender's UI shows it as pending. A previous request that
    /// settled as `rejected` returns to pending once a send succeeds again
    /// (e.g. the peer lifted their block). Accepted or blocked relations are
    /// left alone. A later `delivered` receipt promotes a stale `requested`
    /// to `accepted`.
    fn mark_request_if_new(&self, peer: &str) -> Result<(), CommandError> {
        if matches!(self.relation_of(peer)?, Relation::None | Relation::Rejected) {
            self.set_relation(peer, "requested", None, None)?;
            self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
                blocked_count: self.blocked_count()?,
            }));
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
        let inbound_readable = self.relation_of(&peer)? == Relation::Accepted;
        let limit = i64::from(request.limit);
        let before = request.before_seq.map(|value| value as i64);
        let mut stored = self
            .db
            .with_connection(|connection| {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE peer = ?1 AND kind = ?2 AND (?3 IS NULL OR local_seq < ?3) \
                     AND (?5 OR direction = ?6) \
                     ORDER BY local_seq DESC LIMIT ?4"
                );
                let mut statement = connection.prepare(&sql)?;
                let iter = statement.query_map(
                    rusqlite::params![
                        peer,
                        rows::KIND_TEXT,
                        before,
                        limit + 1,
                        inbound_readable,
                        rows::DIRECTION_OUT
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

        let messages = stored
            .iter()
            .map(|row| Message {
                id: row.id.clone(),
                address: row.peer.clone(),
                direction: if row.direction == rows::DIRECTION_IN {
                    MessageDirection::In
                } else {
                    MessageDirection::Out
                },
                status: rows::parse_status(&row.status),
                kind: if row.kind == i64::from(keel_core::envelope::KIND_MEDIA) {
                    MessageKind::Media
                } else {
                    MessageKind::Text
                },
                sent_at: row.sent_at,
                server_seq: row.server_seq,
                local_seq: Some(row.local_seq),
                text: self.decrypt_row(row),
                // Attachment metadata for media rows is filled in the S6 kernel
                // step; text rows never carry attachments.
                attachments: None,
            })
            .collect();
        Ok(MessageListResponse { messages, has_more })
    }

    /// Applies an inbound envelope: decrypts, stores the raw envelope, and
    /// advances the inbound cursor in the same transaction. Returns the event
    /// payload when a new row was inserted.
    pub fn apply_inbound(
        &self,
        envelope_bytes: &[u8],
        server_seq: u64,
    ) -> Result<Option<MessageReceivedPayload>, CommandError> {
        let envelope = keel_core::envelope::decode(envelope_bytes).map_err(|_| internal_error())?;
        if envelope.header.kind == keel_core::envelope::KIND_CONTROL {
            // Control frames carry acks for the server, not user-visible rows.
            return Ok(None);
        }
        let (from_key, from) = rows::peer_key(&envelope.header.from)?;
        let opened = self.vault.open_envelope(&from, &from_key, envelope_bytes)?;
        let id = rows::message_id_text(&envelope.header.id);
        let now = self.clock.now_ms();

        let inserted = self
            .db
            .with_connection(|connection| {
                let transaction = connection.transaction()?;
                let local_seq: i64 = transaction.query_row(
                    "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                    [],
                    |row| row.get(0),
                )?;
                let changed = transaction.execute(
                    "INSERT OR IGNORE INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                      server_seq, envelope, unread) \
                     VALUES (?1, 1, ?2, ?3, 'delivered', ?4, ?5, ?6, ?7, ?8, 1)",
                    rusqlite::params![
                        id,
                        from,
                        i64::from(opened.kind),
                        i64::try_from(opened.sent_at).unwrap_or(i64::MAX),
                        i64::try_from(now).unwrap_or(i64::MAX),
                        local_seq,
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        envelope_bytes
                    ],
                )?;
                if changed > 0 {
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, updated_at) \
                         VALUES (?1, 'requested', ?2) ON CONFLICT(peer) DO NOTHING",
                        rusqlite::params![from, i64::try_from(now).unwrap_or(i64::MAX)],
                    )?;
                    transaction.execute(
                        "INSERT INTO sync_state (scope, last_applied_seq) VALUES (?1, ?2) \
                         ON CONFLICT(scope) DO UPDATE SET \
                         last_applied_seq = MAX(last_applied_seq, excluded.last_applied_seq)",
                        rusqlite::params![
                            rows::SCOPE_INBOUND,
                            i64::try_from(server_seq).unwrap_or(i64::MAX)
                        ],
                    )?;
                }
                transaction.commit()?;
                Ok(changed > 0)
            })
            .map_err(CommandError::from)?;

        if !inserted {
            return Ok(None);
        }
        Ok(Some(MessageReceivedPayload {
            message_id: id,
            server_seq,
            unread_count: None,
        }))
    }

    /// Applies one receipt frame. Delivery states are terminal: an outgoing
    /// row never leaves `delivered`/`expired`, and a repeated state is a no-op.
    pub(crate) fn apply_receipt(
        &self,
        id: &str,
        status: DeliveryStatus,
    ) -> Result<bool, CommandError> {
        let target = rows::status_name(status.to_message_status());
        let changed = self
            .db
            .with_connection(|connection| {
                Ok(connection.execute(
                    "UPDATE messages SET status = ?2 WHERE id = ?1 \
                     AND status NOT IN ('delivered', 'expired') AND status != ?2",
                    rusqlite::params![id, target],
                )? > 0)
            })
            .map_err(CommandError::from)?;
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
    /// the sender's UI stops showing a pending request.
    fn promote_request_accepted(&self, id: &str) -> Result<(), CommandError> {
        use rusqlite::OptionalExtension;

        let peer: Option<String> = self
            .db
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT peer FROM messages WHERE id = ?1 AND direction = ?2",
                        rusqlite::params![id, rows::DIRECTION_OUT],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .map_err(CommandError::from)?;
        let Some(peer) = peer else {
            return Ok(());
        };
        if self.relation_of(&peer)? != Relation::Requested {
            return Ok(());
        }
        self.set_relation(&peer, "accepted", None, None)?;
        self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
            blocked_count: self.blocked_count()?,
        }));
        Ok(())
    }

    /// An `undelivered` first request is terminal: the server will never
    /// deliver it. Settle the local relation so the list stops showing a
    /// pending request; the generic "not delivered" copy keeps a rejection
    /// indistinguishable from any other non-delivery.
    fn settle_request_undelivered(&self, id: &str) -> Result<(), CommandError> {
        use rusqlite::OptionalExtension;

        let peer: Option<String> = self
            .db
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT peer FROM messages WHERE id = ?1 AND direction = ?2",
                        rusqlite::params![id, rows::DIRECTION_OUT],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .map_err(CommandError::from)?;
        let Some(peer) = peer else {
            return Ok(());
        };
        if self.relation_of(&peer)? != Relation::Requested {
            return Ok(());
        }
        self.set_relation(&peer, "rejected", None, None)?;
        self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
            blocked_count: self.blocked_count()?,
        }));
        Ok(())
    }

    /// Outgoing ids still waiting for a terminal receipt, oldest first: a
    /// backlog above the window must not starve the rows closest to expiry.
    pub(crate) fn pending_receipt_ids(&self) -> Result<Vec<String>, CommandError> {
        self.db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT id FROM messages WHERE direction = 2 \
                     AND status IN ('sending', 'sent') ORDER BY local_seq ASC LIMIT 200",
                )?;
                let iter = statement.query_map([], |row| row.get(0))?;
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
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        self.require_network()?;
        let body = json!({ "ids": ids });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/messages/status", Some(&body))
            .await?;
        let response: StatusResponse = http::decode_json(&bytes).map_err(CommandError::from)?;

        let mut applied = Vec::new();
        for entry in response.statuses {
            if self.apply_receipt(&entry.id, entry.status)? {
                applied.push((entry.id, entry.status));
            }
        }
        Ok(applied)
    }

    async fn deliver(
        &self,
        peer: &str,
        peer_key: &[u8; 33],
        id: &[u8; 16],
        ts: u64,
        inner: &[u8],
    ) -> Result<(u64, u64), CommandError> {
        let wire = self.vault.seal_envelope(
            peer,
            peer_key,
            *id,
            ts,
            keel_core::envelope::KIND_TEXT,
            inner,
        )?;
        let body = json!({ "envelope": http::base64url_encode(&wire) });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/messages", Some(&body))
            .await?;
        let accepted: SendAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        if accepted.id != rows::message_id_text(id) {
            return Err(internal_error());
        }
        Ok((accepted.server_seq, accepted.received_at))
    }

    fn insert_outgoing(
        &self,
        id: &str,
        client_id: &str,
        peer: &str,
        sent_at: u64,
        local_blob: &[u8],
        nonce: &[u8],
    ) -> Result<(), CommandError> {
        self.db
            .with_connection(|connection| {
                let transaction = connection.transaction()?;
                let local_seq: i64 = transaction.query_row(
                    "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                    [],
                    |row| row.get(0),
                )?;
                transaction.execute(
                    "INSERT INTO messages \
                     (id, client_id, direction, peer, kind, status, sent_at, created_at, \
                      local_seq, local_blob, nonce, unread) \
                     VALUES (?1, ?2, 2, ?3, ?4, 'sending', ?5, ?5, ?6, ?7, ?8, 0)",
                    rusqlite::params![
                        id,
                        client_id,
                        peer,
                        rows::KIND_TEXT,
                        i64::try_from(sent_at).unwrap_or(i64::MAX),
                        local_seq,
                        local_blob,
                        nonce
                    ],
                )?;
                transaction.execute(
                    "INSERT INTO client_id_map (peer, client_id, message_id) \
                     VALUES (?1, ?2, ?3)",
                    rusqlite::params![peer, client_id, id],
                )?;
                transaction.commit()?;
                Ok(())
            })
            .map_err(CommandError::from)
    }

    /// Moves a row to `sent`; terminal delivery states never move back.
    fn mark_sent(&self, id: &str, server_seq: u64, received_at: u64) -> Result<(), CommandError> {
        self.db
            .with_connection(|connection| {
                connection.execute(
                    "UPDATE messages SET status = 'sent', server_seq = ?2, received_at = ?3 \
                     WHERE id = ?1 AND status NOT IN ('delivered', 'expired')",
                    rusqlite::params![
                        id,
                        i64::try_from(server_seq).unwrap_or(i64::MAX),
                        i64::try_from(received_at).unwrap_or(i64::MAX)
                    ],
                )?;
                Ok(())
            })
            .map_err(CommandError::from)
    }

    /// Local send/retry failure; never downgrades an already accepted row.
    fn mark_failed(&self, id: &str) -> Result<(), CommandError> {
        self.db
            .with_connection(|connection| {
                connection.execute(
                    "UPDATE messages SET status = 'failed' WHERE id = ?1 \
                     AND status IN ('sending', 'failed')",
                    [id],
                )?;
                Ok(())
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

    fn message_row(&self, id: &str) -> Result<Option<StoredMessage>, CommandError> {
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
