//! Local incremental sync (`sync_pull`, contract §10). No network: the cursor
//! is the local inbound `server_seq` high-water mark.

use keel_contracts::error::CommandError;
use keel_contracts::messaging::{SyncChange, SyncPullRequest, SyncPullResponse};

use super::MessagingService;
use super::db::{MESSAGE_COLUMNS, StoredMessage, commit_guarded, guarded_db_error};
use super::rows;

impl MessagingService {
    /// Highest inbound `server_seq`. `sync_state` is authoritative: after a
    /// server sequence reset the persisted cursor is lowered on purpose, and a
    /// row MAX would otherwise pull it back up. The row MAX only covers a
    /// database that predates the cursor row.
    pub(crate) fn last_inbound_seq(&self) -> Result<u64, CommandError> {
        self.db
            .with_connection(|connection| {
                let max: Option<i64> = connection.query_row(
                    "SELECT COALESCE(\
                        (SELECT last_applied_seq FROM sync_state WHERE scope = ?1), \
                        (SELECT MAX(server_seq) FROM messages WHERE direction = ?2), \
                        0\
                     )",
                    rusqlite::params![rows::SCOPE_INBOUND, rows::DIRECTION_IN],
                    |row| row.get(0),
                )?;
                Ok(u64::try_from(max.unwrap_or(0)).unwrap_or(0))
            })
            .map_err(CommandError::from)
    }

    /// Detaches the old epoch's inbound rows from the incremental cursor and
    /// lowers the cursor to `last_seq`, in one transaction. History stays; only
    /// its `server_seq` is cleared so it no longer feeds `sync_pull` or pushes
    /// the cursor back up. Returns the number of rows detached.
    pub(crate) fn reset_inbound_cursor(&self, last_seq: u64) -> Result<u64, CommandError> {
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let cleared = transaction.execute(
                    "UPDATE messages SET server_seq = NULL WHERE direction = ?1",
                    rusqlite::params![rows::DIRECTION_IN],
                )?;
                // The old epoch's deletion watermarks cannot apply to the new
                // server sequence space.
                transaction.execute(
                    "UPDATE conversation_prefs SET deleted_through_server_seq = 0",
                    [],
                )?;
                // Direct assignment, no MAX: a reset is the one path that may
                // lower the persisted cursor.
                transaction.execute(
                    "INSERT INTO sync_state (scope, last_applied_seq) VALUES (?1, ?2) \
                     ON CONFLICT(scope) DO UPDATE SET last_applied_seq = excluded.last_applied_seq",
                    rusqlite::params![
                        rows::SCOPE_INBOUND,
                        i64::try_from(last_seq).unwrap_or(i64::MAX)
                    ],
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(u64::try_from(cleared).unwrap_or(0))
            })
            .map_err(|error| guarded_db_error("reset_inbound_cursor", error))
    }

    pub fn sync_pull(&self, request: SyncPullRequest) -> Result<SyncPullResponse, CommandError> {
        let limit = i64::from(request.limit.unwrap_or(100).clamp(1, 500));
        let (cursor, resync) = match request.cursor.as_deref().map(str::parse::<u64>) {
            Some(Ok(cursor)) => (cursor, false),
            // A missing or unparsable cursor means local state was reset.
            _ => (0, true),
        };

        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let stored = self
            .db
            .with_connection(|connection| {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE direction = ?1 AND server_seq IS NOT NULL AND server_seq > ?2 \
                     AND deleted_at IS NULL AND (expire_at IS NULL OR expire_at > ?4) \
                     AND server_seq > COALESCE((SELECT p.deleted_through_server_seq \
                       FROM conversation_prefs p WHERE p.peer = messages.peer), 0) \
                     ORDER BY server_seq ASC LIMIT ?3"
                );
                let mut statement = connection.prepare(&sql)?;
                let iter = statement.query_map(
                    rusqlite::params![
                        rows::DIRECTION_IN,
                        i64::try_from(cursor).unwrap_or(i64::MAX),
                        limit,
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

        let changes: Vec<SyncChange> = stored
            .iter()
            .map(|row| SyncChange {
                address: row.peer.clone(),
                server_seq: row.server_seq.unwrap_or(0),
                id: row.id.clone(),
            })
            .collect();
        let next_cursor = stored
            .last()
            .and_then(|row| row.server_seq)
            .map_or_else(|| cursor.to_string(), |seq| seq.to_string());
        Ok(SyncPullResponse {
            changes,
            next_cursor,
            resync,
        })
    }
}
