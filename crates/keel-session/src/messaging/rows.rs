//! Shared row helpers: direction/kind constants, id encoding, status names,
//! peer key derivation, and local decryption of stored messages.

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::MessageStatus;

use super::db::{MESSAGE_COLUMNS, StoredMessage, guarded_db_error};
use super::http;
use super::{MessagingService, internal_error};
use zeroize::Zeroizing;

pub(crate) const DIRECTION_IN: i64 = 1;
pub(crate) const DIRECTION_OUT: i64 = 2;
pub(crate) const KIND_TEXT: i64 = 1;
pub(crate) const KIND_MEDIA: i64 = 2;
pub(crate) const SCOPE_INBOUND: &str = "inbound";

pub(crate) fn status_name(status: MessageStatus) -> &'static str {
    match status {
        MessageStatus::Sending => "sending",
        MessageStatus::Sent => "sent",
        MessageStatus::Delivered => "delivered",
        MessageStatus::Expired => "expired",
        _ => "failed",
    }
}

pub(crate) fn parse_status(name: &str) -> MessageStatus {
    match name {
        "sending" => MessageStatus::Sending,
        "sent" => MessageStatus::Sent,
        "delivered" => MessageStatus::Delivered,
        "expired" => MessageStatus::Expired,
        _ => MessageStatus::Failed,
    }
}

/// Wire and IPC form of a message id: base64url without padding.
pub(crate) fn message_id_text(id: &[u8; 16]) -> String {
    http::base64url_encode(id)
}

pub(crate) fn parse_message_id(text: &str) -> Option<[u8; 16]> {
    http::base64url_decode(text)?.try_into().ok()
}

/// Validates a peer address and returns its public key and canonical form.
pub(crate) fn peer_key(address: &str) -> Result<([u8; 33], String), CommandError> {
    let decoded = keel_core::address::decode(address)
        .map_err(|_| CommandError::new(ErrorCode::InvalidInput))?;
    let canonical =
        keel_core::address::encode(&decoded.public_key).map_err(|_| internal_error())?;
    Ok((decoded.public_key, canonical))
}

impl MessagingService {
    /// Decrypts a stored message's text (plaintext never leaves memory).
    pub(crate) fn decrypt_row(&self, row: &StoredMessage) -> Option<String> {
        if row.direction == DIRECTION_OUT {
            let lsk = self.vault.lsk_copy().ok()?;
            let nonce: [u8; keel_core::lsk::NONCE_BYTES] =
                row.nonce.as_ref()?.as_slice().try_into().ok()?;
            let inner = keel_core::lsk::open(&lsk, &nonce, row.local_blob.as_ref()?).ok()?;
            let payload = zeroize::Zeroizing::new(keel_core::envelope::parse_inner(&inner).ok()?);
            return match &*payload {
                keel_core::envelope::InnerPayload::Text(text) => Some(text.clone()),
                _ => None,
            };
        }

        let bytes = row.envelope.as_ref()?;
        let (key, canonical) = peer_key(&row.peer).ok()?;
        let opened = self.vault.open_envelope(&canonical, &key, bytes).ok()?;
        if opened.kind != keel_core::envelope::KIND_TEXT {
            return None;
        }
        let payload =
            zeroize::Zeroizing::new(keel_core::envelope::parse_inner(&opened.inner).ok()?);
        match &*payload {
            keel_core::envelope::InnerPayload::Text(text) => Some(text.clone()),
            _ => None,
        }
    }

    /// Latest locally stored inbound text row and its decrypted text. The id
    /// is returned alongside the plaintext so request previews can be revealed
    /// through `message_reveal` without exposing the text while auto-decrypt is
    /// off. The plaintext is zeroized when dropped.
    pub(crate) fn latest_inbound_preview(&self, peer: &str) -> Option<(String, Zeroizing<String>)> {
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let row = self
            .db
            .with_connection(|connection| {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE peer = ?1 AND direction = ?2 AND kind = ?3 \
                     AND inbound_placeholder IS NULL \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?4) \
                     ORDER BY local_seq DESC LIMIT 1"
                );
                let mut statement = connection.prepare(&sql)?;
                let mut iter = statement.query_map(
                    rusqlite::params![peer, DIRECTION_IN, KIND_TEXT, now],
                    StoredMessage::read,
                )?;
                match iter.next() {
                    Some(row) => Ok(Some(row?)),
                    None => Ok(None),
                }
            })
            .ok()?;
        let row = row?;
        let text = self.decrypt_row(&row)?;
        Some((row.id, Zeroizing::new(text)))
    }

    /// Decrypted text of the peer's latest locally stored inbound text message.
    #[cfg(test)]
    pub(crate) fn latest_inbound_text(&self, peer: &str) -> Option<String> {
        self.latest_inbound_preview(peer).map(|(_, text)| text.to_string())
    }

    /// Encrypts local plaintext with the vault's LSK.
    pub(crate) fn lsk_seal(
        &self,
        plaintext: &[u8],
    ) -> Result<(Vec<u8>, [u8; keel_core::lsk::NONCE_BYTES]), CommandError> {
        let lsk = self.vault.lsk_copy()?;
        keel_core::lsk::seal(&lsk, plaintext).map_err(|_| internal_error())
    }

    /// Decrypts an LSK-sealed local row; the plaintext is zeroized on drop.
    pub(crate) fn lsk_open(
        &self,
        nonce: &[u8],
        sealed: &[u8],
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, CommandError> {
        let nonce: [u8; keel_core::lsk::NONCE_BYTES] =
            nonce.try_into().map_err(|_| internal_error())?;
        let lsk = self.vault.lsk_copy()?;
        keel_core::lsk::open(&lsk, &nonce, sealed).map_err(|_| internal_error())
    }

    /// Writes a base relation (`requested` / `accepted` / `rejected`). Block
    /// state lives in `local_blocks`; the legacy blocked columns stay declared
    /// for old databases but are never read or written non-NULL again.
    pub(crate) fn set_relation(
        &self,
        peer: &str,
        relation: &str,
        _blocked_at: Option<u64>,
        _cooldown_until: Option<u64>,
    ) -> Result<(), CommandError> {
        if relation == "blocked" {
            return Err(internal_error());
        }
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute(
                    "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                     VALUES (?1, ?2, NULL, NULL, ?3) \
                     ON CONFLICT(peer) DO UPDATE SET relation = excluded.relation, \
                     blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
                    rusqlite::params![peer, relation, now as i64],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("set_relation", error))
    }

    /// Number of locally blocked peers, for `relation-updated` payloads.
    pub(crate) fn blocked_count(&self) -> Result<u32, CommandError> {
        self.db
            .with_connection(|connection| {
                let count: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM local_blocks",
                    [],
                    |row| row.get(0),
                )?;
                Ok(u32::try_from(count).unwrap_or(0))
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn has_local_block(&self, peer: &str) -> Result<bool, CommandError> {
        self.db
            .with_connection(|connection| {
                let exists: i64 = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM local_blocks WHERE peer = ?1)",
                    [peer],
                    |row| row.get(0),
                )?;
                Ok(exists != 0)
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn ensure_relation_requested(&self, peer: &str) -> Result<(), CommandError> {
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute(
                    "INSERT INTO relations (peer, relation, updated_at) VALUES (?1, 'requested', ?2) \
                     ON CONFLICT(peer) DO NOTHING",
                    rusqlite::params![peer, now as i64],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("ensure_relation_requested", error))
    }
}
