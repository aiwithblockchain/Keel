//! Conversation list and read markers, aggregated from the local database.

use keel_contracts::error::CommandError;
use keel_contracts::messaging::{
    ConversationListResponse, ConversationMarkReadResponse, ConversationSummary, Relation,
};

use super::MessagingService;
use super::rows;

impl MessagingService {
    pub fn conversation_list(&self) -> Result<ConversationListResponse, CommandError> {
        self.vault.chat_address()?;
        // A conversation belongs in the main list when the user initiated it
        // (an outbound message exists) or when it is accepted. An inbound-only
        // pending request stays in `request_list`; accepted peers without any
        // local message still show up and sort last. An expired outbound keeps
        // the row so `lastMessageStatus` can show that the request expired.
        // A locally blocked peer is hidden entirely (Apple 1.2); the messages
        // stay in the local database and only the list view drops them.
        let peers: Vec<String> = self
            .db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT peer, MAX(last_at) AS last_at FROM ( \
                       SELECT peer, MAX(sent_at) AS last_at FROM messages \
                       WHERE kind IN (?1, ?2) \
                       GROUP BY peer \
                       HAVING SUM(CASE WHEN direction = ?3 THEN 1 ELSE 0 END) > 0 \
                       UNION ALL \
                       SELECT r.peer, (SELECT MAX(m.sent_at) FROM messages m \
                                       WHERE m.peer = r.peer AND m.kind IN (?1, ?2)) \
                       FROM relations r WHERE r.relation = 'accepted' \
                     ) AS visible \
                     WHERE NOT EXISTS (SELECT 1 FROM relations b \
                                       WHERE b.peer = visible.peer \
                                         AND b.relation = 'blocked') \
                     GROUP BY peer ORDER BY last_at DESC",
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
        self.vault.chat_address()?;
        let (_, peer) = rows::peer_key(address)?;
        self.db
            .with_connection(|connection| {
                connection.execute(
                    "UPDATE messages SET unread = 0 WHERE peer = ?1 AND direction = ?2",
                    rusqlite::params![peer, rows::DIRECTION_IN],
                )?;
                Ok(())
            })
            .map_err(CommandError::from)?;
        Ok(ConversationMarkReadResponse {
            address: peer,
            unread: 0,
        })
    }

    pub(crate) fn conversation_summary(
        &self,
        peer: &str,
    ) -> Result<ConversationSummary, CommandError> {
        // Inbound content is only part of a conversation once it is accepted:
        // pending requests stay in `request_list`, never as unread or preview.
        let relation = self.relation_of(peer)?;
        let inbound_readable = relation == Relation::Accepted;
        let (unread, last_at, last_id) = self
            .db
            .with_connection(|connection| {
                let unread: i64 = if inbound_readable {
                    connection.query_row(
                        "SELECT COALESCE(SUM(CASE WHEN direction = ?2 AND unread = 1 \
                         THEN 1 ELSE 0 END), 0) FROM messages WHERE peer = ?1",
                        rusqlite::params![peer, rows::DIRECTION_IN],
                        |row| row.get(0),
                    )?
                } else {
                    0
                };
                let (last_at, last_id): (Option<i64>, Option<String>) = connection.query_row(
                    "SELECT MAX(sent_at), \
                     (SELECT id FROM messages latest WHERE latest.peer = ?1 \
                      AND (?2 OR latest.direction = ?3) \
                      ORDER BY latest.local_seq DESC LIMIT 1) \
                     FROM messages WHERE peer = ?1 AND (?2 OR direction = ?3)",
                    rusqlite::params![peer, inbound_readable, rows::DIRECTION_OUT],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                Ok((unread, last_at, last_id))
            })
            .map_err(CommandError::from)?;

        let last_row = last_id.and_then(|id| self.stored_by("id", &id).ok().flatten());
        let preview = last_row
            .as_ref()
            .filter(|row| row.inbound_placeholder.is_none())
            .and_then(|row| self.decrypt_row(row));
        let last_status = last_row.as_ref().map(|row| rows::parse_status(&row.status));
        Ok(ConversationSummary {
            address: peer.to_owned(),
            unread: u32::try_from(unread).unwrap_or(0),
            last_message_at: last_at.and_then(|value| u64::try_from(value).ok()),
            relation,
            last_preview: preview,
            last_message_status: last_status,
        })
    }

    pub(crate) fn relation_of(&self, peer: &str) -> Result<Relation, CommandError> {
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
}
