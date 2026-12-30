//! Conversation list and read markers, aggregated from the local database.

use std::sync::Arc;

use keel_contracts::error::CommandError;
use keel_contracts::messaging::{
    AVATAR_POOL_SIZE, ConversationListResponse, ConversationLocalDeleteResponse,
    ConversationMarkReadResponse, ConversationPreferenceResponse, ConversationSummary, Relation,
};

use super::db::{DbError, MESSAGE_COLUMNS, StoredMessage, commit_guarded, guarded_db_error};
use super::profile::effective_avatar;
use super::rows;
use super::{
    MessagingService, log_cleanup_failure, log_temp_delete_failures, lock_media_ops,
    remove_temp_paths,
};
use crate::storage::GuardedError;

/// Derive the default avatar id for a peer (design §2): the canonical lowercase
/// address UTF-8 → SHA-256 → first 8 bytes big-endian u64 → `% AVATAR_POOL_SIZE`.
/// The kernel never reads the UI manifest; the UI maps the id onto it.
pub(crate) fn derived_avatar_id(address: &str) -> u32 {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(address.to_ascii_lowercase().as_bytes());
    let mut head = [0u8; 8];
    head.copy_from_slice(&digest[..8]);
    (u64::from_be_bytes(head) % u64::from(AVATAR_POOL_SIZE)) as u32
}

const MARK_READ_BACKPARSE_BATCH_ROWS: i64 = 200;
const MARK_READ_BACKPARSE_MAX_BATCHES: usize = 5;

impl MessagingService {
    pub fn conversation_list(&self) -> Result<ConversationListResponse, CommandError> {
        self.vault.chat_address()?;
        // A conversation belongs in the main list when the user initiated it
        // (an outbound message exists) or when it is accepted. An inbound-only
        // pending request stays in `request_list`; accepted peers without any
        // local message still show up and sort last. An expired or tombstoned
        // outbound keeps the peer row here, but `conversation_summary` filters
        // it out of last-message selection, so the summary reports
        // `lastMessageStatus = None` (B1-3 tolerated fallback) rather than an
        // expired status. A locally blocked peer is hidden entirely (Apple
        // 1.2); the messages stay in the local database and only the list view
        // drops them.
        let peers: Vec<String> = self
            .db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT visible.peer, MAX(visible.last_at) AS last_at FROM ( \
                       SELECT peer, MAX(sent_at) AS last_at FROM messages \
                       WHERE kind IN (?1, ?2) \
                       GROUP BY peer \
                       HAVING SUM(CASE WHEN direction = ?3 THEN 1 ELSE 0 END) > 0 \
                       UNION ALL \
                       SELECT r.peer, (SELECT MAX(m.sent_at) FROM messages m \
                                       WHERE m.peer = r.peer AND m.kind IN (?1, ?2)) \
                       FROM relations r WHERE r.relation = 'accepted' \
                     ) AS visible \
                     LEFT JOIN conversation_prefs p ON p.peer = visible.peer \
                     WHERE NOT EXISTS (SELECT 1 FROM local_blocks b \
                                       WHERE b.peer = visible.peer) \
                       AND p.hidden_at IS NULL \
                     GROUP BY visible.peer ORDER BY last_at DESC",
                )?;
                let iter = statement.query_map(
                    rusqlite::params![rows::KIND_TEXT, rows::KIND_MEDIA, rows::DIRECTION_OUT],
                    |row| row.get(0),
                )?;
                let mut out = Vec::new();
                for row in iter {
                    out.push(row?);
                }
                Ok(out)
            })
            .map_err(CommandError::from)?;

        let mut conversations = Vec::with_capacity(peers.len());
        for peer in peers {
            conversations.push(self.conversation_summary(&peer)?);
        }
        Ok(ConversationListResponse { conversations })
    }

    pub fn conversation_mark_read(
        &self,
        address: &str,
    ) -> Result<ConversationMarkReadResponse, CommandError> {
        if self.db.is_paused() {
            return Err(CommandError::from(DbError::Paused));
        }
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        let epoch = self.storage_epoch();
        let now = self.clock.now_ms();
        let now_i = i64::try_from(now).unwrap_or(i64::MAX);
        // Lazy backparse runs only here (or in the expiry worker's explicit
        // batch): pure readers such as message_list never write. Read
        // candidates and decrypt outside the database lock in bounded batches,
        // capped at `MARK_READ_BACKPARSE_MAX_BATCHES` per call so one read
        // cannot hold an unbounded transaction; any remaining old rows stay
        // `exp_checked = 0` for the next mark_read or the worker. Persist every
        // attempted row plus unread/anchor atomically.
        let mut attempted: Vec<(String, Option<u64>)> = Vec::new();
        let mut cursor: Option<i64> = None;
        for _ in 0..MARK_READ_BACKPARSE_MAX_BATCHES {
            let candidates = self
                .db
                .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                    let sql = format!(
                        "SELECT {MESSAGE_COLUMNS} FROM messages \
                         WHERE peer = ?1 AND direction = ?2 AND deleted_at IS NULL \
                         AND envelope IS NOT NULL AND exp_secs IS NULL \
                         AND expire_at IS NULL AND exp_checked = 0 \
                         AND (?3 IS NULL OR local_seq < ?3) \
                         ORDER BY local_seq DESC LIMIT {MARK_READ_BACKPARSE_BATCH_ROWS}"
                    );
                    let mut statement = connection.prepare(&sql)?;
                    let iter = statement.query_map(
                        rusqlite::params![&peer, rows::DIRECTION_IN, cursor],
                        StoredMessage::read,
                    )?;
                    let mut out = Vec::new();
                    for row in iter {
                        out.push(row?);
                    }
                    Ok(out)
                })
                .map_err(|error| guarded_db_error("conversation_mark_read_candidates", error))?;
            let Some(last) = candidates.last() else {
                break;
            };
            cursor = Some(i64::try_from(last.local_seq).unwrap_or(i64::MAX));
            for row in &candidates {
                attempted.push((row.id.clone(), self.extract_inbound_exp(row)));
            }
        }
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                for (id, exp) in &attempted {
                    if let Some(secs) = exp {
                        let expire_at = now
                            .saturating_add(secs.saturating_mul(1000))
                            .min(i64::MAX as u64);
                        transaction.execute(
                            "UPDATE messages SET exp_checked = 1, exp_secs = ?2, \
                             read_at = COALESCE(read_at, ?3), \
                             expire_at = CASE WHEN expire_at IS NULL THEN ?4 ELSE expire_at END \
                             WHERE id = ?1 AND deleted_at IS NULL AND exp_checked = 0",
                            rusqlite::params![
                                id,
                                i64::try_from(*secs).unwrap_or(i64::MAX),
                                now_i,
                                i64::try_from(expire_at).unwrap_or(i64::MAX)
                            ],
                        )?;
                    } else {
                        transaction.execute(
                            "UPDATE messages SET exp_checked = 1, exp_secs = NULL \
                             WHERE id = ?1 AND deleted_at IS NULL AND exp_checked = 0",
                            [id],
                        )?;
                    }
                }
                transaction.execute(
                    "UPDATE messages SET unread = 0 WHERE peer = ?1 AND direction = ?2",
                    rusqlite::params![&peer, rows::DIRECTION_IN],
                )?;
                transaction.execute(
                    "UPDATE messages SET read_at = COALESCE(read_at, ?2), \
                     expire_at = CASE \
                       WHEN exp_secs > ((?3 - ?2) / 1000) THEN ?3 \
                       ELSE ?2 + exp_secs * 1000 \
                     END \
                     WHERE peer = ?1 AND direction = ?4 AND deleted_at IS NULL \
                     AND expire_at IS NULL AND exp_secs IS NOT NULL",
                    rusqlite::params![&peer, now_i, i64::MAX, rows::DIRECTION_IN],
                )?;
                transaction.execute(
                    "UPDATE conversation_prefs SET marked_unread = 0 WHERE peer = ?1",
                    [&peer],
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("conversation_mark_read", error))?;
        Ok(ConversationMarkReadResponse {
            address: peer,
            unread: 0,
        })
    }

    pub fn conversation_pin_set(
        &self,
        address: &str,
        pinned: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        self.set_conversation_preference(&peer, Some(pinned), None, None)
    }

    pub fn conversation_fold_set(
        &self,
        address: &str,
        folded: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        self.set_conversation_preference(&peer, None, Some(folded), None)
    }

    pub fn conversation_marked_unread_set(
        &self,
        address: &str,
        marked_unread: bool,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        self.set_conversation_preference(&peer, None, None, Some(marked_unread))
    }

    pub fn conversation_local_delete(
        &self,
        address: &str,
    ) -> Result<ConversationLocalDeleteResponse, CommandError> {
        self.conversation_local_delete_with_media_cleanup(address)
            .map(|(response, _)| response)
    }

    pub fn conversation_local_delete_with_media_cleanup(
        &self,
        address: &str,
    ) -> Result<(ConversationLocalDeleteResponse, Vec<String>), CommandError> {
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        let epoch = self.storage_epoch();
        let gate = Arc::clone(self.gate());
        let guard = gate
            .read()
            .map_err(|error| guarded_db_error("conversation_local_delete", GuardedError::Gate(error)))?;
        guard
            .check_epoch(epoch)
            .map_err(|error| guarded_db_error("conversation_local_delete", GuardedError::Gate(error)))?;
        let media_guard = lock_media_ops(&self.media_ops);
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let media = self
            .db
            .with_connection_guarded(&gate, epoch, |connection, inner_guard| {
                use rusqlite::OptionalExtension;
                let transaction = connection.transaction()?;
                let media: Vec<(Option<String>, Option<String>)> = {
                    let mut statement = transaction.prepare(
                        "SELECT media_id, ciphertext_path FROM media_objects WHERE peer = ?1",
                    )?;
                    let iter = statement.query_map([&peer], |row| Ok((row.get(0)?, row.get(1)?)))?;
                    let mut out = Vec::new();
                    for row in iter {
                        out.push(row?);
                    }
                    out
                };
                transaction.execute(
                    "UPDATE messages SET deleted_at = COALESCE(deleted_at, ?2), \
                     envelope = NULL, local_blob = NULL, nonce = NULL, unread = 0, \
                     inbound_placeholder = NULL, failure_kind = NULL \
                     WHERE peer = ?1 AND deleted_at IS NULL",
                    rusqlite::params![&peer, now],
                )?;
                let max_inbound: Option<i64> = transaction.query_row(
                    "SELECT MAX(server_seq) FROM messages \
                     WHERE peer = ?1 AND direction = ?2 AND server_seq IS NOT NULL",
                    rusqlite::params![&peer, rows::DIRECTION_IN],
                    |row| row.get(0),
                )?;
                let existing: Option<i64> = transaction
                    .query_row(
                        "SELECT deleted_through_server_seq FROM conversation_prefs WHERE peer = ?1",
                        [&peer],
                        |row| row.get(0),
                    )
                    .optional()?;
                let watermark = existing.unwrap_or(0).max(max_inbound.unwrap_or(0));
                transaction.execute("DELETE FROM media_objects WHERE peer = ?1", [&peer])?;
                transaction.execute("DELETE FROM client_id_map WHERE peer = ?1", [&peer])?;
                transaction.execute(
                    "INSERT INTO conversation_prefs \
                     (peer, pinned, folded, marked_unread, hidden_at, deleted_through_server_seq) \
                     VALUES (?1, 0, 0, 0, ?2, ?3) \
                     ON CONFLICT(peer) DO UPDATE SET pinned = 0, folded = 0, \
                     marked_unread = 0, hidden_at = excluded.hidden_at, \
                     deleted_through_server_seq = excluded.deleted_through_server_seq",
                    rusqlite::params![&peer, now, watermark],
                )?;
                commit_guarded(transaction, inner_guard, epoch)?;
                Ok(media)
            })
            .map_err(|error| guarded_db_error("conversation_local_delete", error))?;
        let mut media_ids = Vec::new();
        for (media_id, _) in &media {
            if let Some(media_id) = media_id
                && !media_id.is_empty()
                && !media_ids.iter().any(|existing| existing == media_id)
            {
                media_ids.push(media_id.clone());
            }
        }
        let mut temp_paths = Vec::new();
        {
            let mut handles = self
                .media_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (media_id, _) in &media {
                if let Some(media_id) = media_id
                    && let Some(path) = handles.remove(media_id)
                {
                    temp_paths.push(path);
                }
            }
        }
        let mut media_delete_failed = 0usize;
        for (_, relative) in &media {
            if let Some(relative) = relative
                && !self.media_files.remove(relative)
            {
                media_delete_failed += 1;
            }
        }
        let temp_failed = remove_temp_paths(&temp_paths);
        drop(media_guard);
        drop(guard);
        if media_delete_failed > 0 {
            log_cleanup_failure("media_delete_failed", media_delete_failed);
        }
        log_temp_delete_failures(temp_failed);
        Ok((
            ConversationLocalDeleteResponse { address: peer },
            media_ids,
        ))
    }

    fn set_conversation_preference(
        &self,
        peer: &str,
        pinned: Option<bool>,
        folded: Option<bool>,
        marked_unread: Option<bool>,
    ) -> Result<ConversationPreferenceResponse, CommandError> {
        let epoch = self.storage_epoch();
        let values = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                transaction.execute(
                    "INSERT OR IGNORE INTO conversation_prefs (peer) VALUES (?1)",
                    [peer],
                )?;
                if let Some(pinned) = pinned {
                    transaction.execute(
                        "UPDATE conversation_prefs SET pinned = ?2, \
                         folded = CASE WHEN ?2 = 1 THEN 0 ELSE folded END \
                         WHERE peer = ?1",
                        rusqlite::params![peer, pinned as i64],
                    )?;
                }
                if let Some(folded) = folded {
                    transaction.execute(
                        "UPDATE conversation_prefs SET folded = ?2, \
                         pinned = CASE WHEN ?2 = 1 THEN 0 ELSE pinned END \
                         WHERE peer = ?1",
                        rusqlite::params![peer, folded as i64],
                    )?;
                }
                if let Some(marked_unread) = marked_unread {
                    transaction.execute(
                        "UPDATE conversation_prefs SET marked_unread = ?2 WHERE peer = ?1",
                        rusqlite::params![peer, marked_unread as i64],
                    )?;
                }
                let (pinned, folded, marked_unread): (i64, i64, i64) = transaction.query_row(
                    "SELECT pinned, folded, marked_unread FROM conversation_prefs WHERE peer = ?1",
                    [peer],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok((pinned != 0, folded != 0, marked_unread != 0))
            })
            .map_err(|error| guarded_db_error("conversation_preference", error))?;
        Ok(ConversationPreferenceResponse {
            address: peer.to_owned(),
            pinned: values.0,
            folded: values.1,
            marked_unread: values.2,
        })
    }

    fn extract_inbound_exp(&self, row: &StoredMessage) -> Option<u64> {
        let bytes = row.envelope.as_ref()?;
        let (key, canonical) = rows::peer_key(&row.peer).ok()?;
        #[cfg(test)]
        super::note_backparse_decrypt();
        let opened = self.vault.open_envelope(&canonical, &key, bytes).ok()?;
        keel_core::envelope::parse_inner_with_meta(&opened.inner)
            .ok()
            .and_then(|parsed| parsed.exp)
    }

    pub(crate) fn conversation_summary(
        &self,
        peer: &str,
    ) -> Result<ConversationSummary, CommandError> {
        // Inbound content is only part of a conversation once it is accepted:
        // pending requests stay in `request_list`, never as unread or preview.
        let relation = self.effective_relation_of(peer)?;
        let inbound_readable = relation == Relation::Accepted;
        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let (unread, last_at, last_id, pinned, folded, marked_unread) = self
            .db
            .with_connection(|connection| {
                use rusqlite::OptionalExtension;
                let unread: i64 = if inbound_readable {
                    connection.query_row(
                        "SELECT COALESCE(SUM(CASE WHEN direction = ?2 AND unread = 1 \
                         THEN 1 ELSE 0 END), 0) FROM messages WHERE peer = ?1 \
                         AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?3)",
                        rusqlite::params![peer, rows::DIRECTION_IN, now],
                        |row| row.get(0),
                    )?
                } else {
                    0
                };
                let (last_at, last_id): (Option<i64>, Option<String>) = connection.query_row(
                    "SELECT MAX(sent_at), \
                     (SELECT id FROM messages latest WHERE latest.peer = ?1 \
                      AND (?2 OR latest.direction = ?3) \
                      AND latest.deleted_at IS NULL \
                      AND (latest.expire_at IS NULL OR latest.expire_at > ?4) \
                      ORDER BY latest.local_seq DESC LIMIT 1) \
                     FROM messages WHERE peer = ?1 AND (?2 OR direction = ?3) \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?4)",
                    rusqlite::params![peer, inbound_readable, rows::DIRECTION_OUT, now],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let prefs: Option<(i64, i64, i64)> = connection
                    .query_row(
                        "SELECT pinned, folded, marked_unread \
                         FROM conversation_prefs WHERE peer = ?1",
                        [peer],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;
                let (pinned, folded, marked_unread) = prefs.unwrap_or((0, 0, 0));
                Ok((
                    unread,
                    last_at,
                    last_id,
                    pinned != 0,
                    folded != 0,
                    marked_unread != 0,
                ))
            })
            .map_err(CommandError::from)?;

        let last_row = last_id.and_then(|id| self.stored_by("id", &id).ok().flatten());
        // Delayed decrypt: neither conversation_summary nor conversation_list
        // produces plaintext while auto-decrypt is off (or its setting failed
        // closed). The last-message status still comes from metadata only.
        let preview = if self.settings_store().auto_decrypt_messages_enabled() {
            last_row
                .as_ref()
                .filter(|row| row.inbound_placeholder.is_none())
                .and_then(|row| self.decrypt_row(row))
        } else {
            None
        };
        let last_status = last_row.as_ref().map(|row| rows::parse_status(&row.status));

        // Merge the peer's last-seen profile and the local-only note. The
        // effective avatar is the stored selection when still in range, else
        // the kernel-derived default (design §6).
        let snapshot = self.peer_profile_snapshot(peer)?;
        let (peer_avatar_id, peer_avatar_source) = effective_avatar(snapshot.avatar_id, peer);
        Ok(ConversationSummary {
            address: peer.to_owned(),
            unread: u32::try_from(unread).unwrap_or(0),
            last_message_at: last_at.and_then(|value| u64::try_from(value).ok()),
            relation,
            last_preview: preview,
            last_message_status: last_status,
            peer_nickname: snapshot.nickname,
            peer_avatar_id,
            peer_avatar_source,
            peer_note: snapshot.note,
            pinned,
            folded,
            marked_unread,
        })
    }

    /// Base relation from the inferred `relations` cache only. Sending gates
    /// and state transitions must use this; UI/readability uses the effective
    /// overlay in [`Self::effective_relation_of`].
    pub(crate) fn base_relation_of(&self, peer: &str) -> Result<Relation, CommandError> {
        use rusqlite::OptionalExtension;

        let name: Option<String> = self
            .db
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT relation FROM relations WHERE peer = ?1",
                        [peer],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .map_err(CommandError::from)?;
        Ok(match name.as_deref() {
            Some("requested") => Relation::Requested,
            Some("accepted") => Relation::Accepted,
            Some("rejected") => Relation::Rejected,
            Some("blocked") => Relation::Blocked,
            _ => Relation::None,
        })
    }

    /// Effective relation for UI/read paths: a local block overlay is reported
    /// as blocked without touching the base relation or its history.
    pub(crate) fn effective_relation_of(&self, peer: &str) -> Result<Relation, CommandError> {
        if self.has_local_block(peer)? {
            return Ok(Relation::Blocked);
        }
        self.base_relation_of(peer)
    }
}

pub(crate) fn deleted_through_server_seq(
    transaction: &rusqlite::Transaction<'_>,
    peer: &str,
) -> Result<i64, rusqlite::Error> {
    use rusqlite::OptionalExtension;
    Ok(transaction
        .query_row(
            "SELECT deleted_through_server_seq FROM conversation_prefs WHERE peer = ?1",
            [peer],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0))
}

/// Clears local unread marks on new activity. A hidden (locally deleted)
/// conversation returns to the normal group with no preference residue.
pub(crate) fn note_new_activity(
    transaction: &rusqlite::Transaction<'_>,
    peer: &str,
) -> Result<(), rusqlite::Error> {
    transaction.execute(
        "UPDATE conversation_prefs SET pinned = 0, folded = 0, marked_unread = 0, \
         hidden_at = NULL WHERE peer = ?1 AND hidden_at IS NOT NULL",
        [peer],
    )?;
    transaction.execute(
        "UPDATE conversation_prefs SET marked_unread = 0 WHERE peer = ?1",
        [peer],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::derived_avatar_id;
    use keel_contracts::messaging::AVATAR_POOL_SIZE;

    #[test]
    fn derived_avatar_id_matches_fixed_vectors() {
        // Design §2 fixed vectors (independently verified by hashing the
        // canonical address and taking the first 8 big-endian bytes mod 144).
        assert_eq!(
            derived_avatar_id("kl1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqkg3qd0"),
            5
        );
        assert_eq!(
            derived_avatar_id("kl1qyp8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xq7hfd9w"),
            87
        );
        // Result is always inside the pool, even for an arbitrary address.
        assert!(derived_avatar_id("kl1test") < AVATAR_POOL_SIZE);
    }
}
