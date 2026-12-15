//! Relation-state bootstrap sync (`GET /v1/relations`, contract §10.1).
//!
//! The local `relations` table is an inferred cache; this command aligns it
//! with the server's authoritative state one page at a time. The merge only
//! ever upgrades: `accepted`/`blocked` are never downgraded and no local row is
//! deleted.

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::{RelationsSyncRequest, RelationsSyncResponse};
use serde::Deserialize;

use super::MessagingService;
use super::db::{commit_guarded, guarded_db_error};
use super::http;
use super::rows;
use super::transport::HttpMethod;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelationsPage {
    relations: Vec<RemoteRelation>,
    #[serde(default)]
    next: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteRelation {
    peer: String,
    state: RemoteState,
    /// Diagnostic only; the merge never depends on it.
    #[allow(dead_code)]
    updated_at: u64,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum RemoteState {
    Accepted,
    Rejected,
    RequestedIn,
    RequestedOut,
}

fn invalid() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// The cursor is an opaque canonical peer address; accepting only bech32
/// characters keeps it safe to place in the query string unchanged.
fn valid_cursor(cursor: &str) -> bool {
    cursor.len() <= 96
        && cursor
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
}

impl MessagingService {
    pub async fn relations_sync(
        &self,
        request: RelationsSyncRequest,
    ) -> Result<RelationsSyncResponse, CommandError> {
        self.require_network()?;
        let cursor = request.cursor.as_deref().filter(|value| !value.is_empty());
        if let Some(cursor) = cursor
            && !valid_cursor(cursor)
        {
            return Err(invalid());
        }
        let path = match cursor {
            Some(cursor) => format!("/v1/relations?cursor={cursor}"),
            None => "/v1/relations".to_owned(),
        };
        let bytes = self.authorized_json(HttpMethod::Get, &path, None).await?;
        let page: RelationsPage = http::decode_json(&bytes).map_err(CommandError::from)?;
        // Canonicalize before the transaction: an invalid address must abort
        // the page before anything is written.
        let mut entries = Vec::with_capacity(page.relations.len());
        for remote in &page.relations {
            let (_, peer) = rows::peer_key(&remote.peer)?;
            entries.push((peer, remote.state));
        }
        let updated = self.merge_relations_page(&entries)?;
        Ok(RelationsSyncResponse {
            updated,
            next: page.next.filter(|next| !next.is_empty()),
        })
    }

    /// Applies one page in a single transaction. Any failure rolls the whole
    /// page back, so a retry starts from unchanged local state.
    fn merge_relations_page(&self, entries: &[(String, RemoteState)]) -> Result<u32, CommandError> {
        use rusqlite::OptionalExtension;

        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let mut updated = 0u32;
                for (peer, state) in entries {
                    let current: Option<String> = transaction
                        .query_row(
                            "SELECT relation FROM relations WHERE peer = ?1",
                            [peer.as_str()],
                            |row| row.get(0),
                        )
                        .optional()?;
                    let next = match (state, current.as_deref()) {
                        // Blocked is local and authoritative: never downgraded.
                        (RemoteState::Accepted, Some("blocked")) => None,
                        (RemoteState::Accepted, Some("accepted")) => None,
                        (RemoteState::Accepted, _) => Some("accepted"),
                        // The cache does not distinguish request direction.
                        (RemoteState::RequestedIn | RemoteState::RequestedOut, None) => {
                            Some("requested")
                        }
                        (RemoteState::Rejected, None | Some("requested")) => Some("rejected"),
                        _ => None,
                    };
                    let Some(relation) = next else {
                        continue;
                    };
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, updated_at) VALUES (?1, ?2, ?3) \
                         ON CONFLICT(peer) DO UPDATE SET relation = excluded.relation, \
                         updated_at = excluded.updated_at",
                        rusqlite::params![peer, relation, i64::try_from(now).unwrap_or(i64::MAX)],
                    )?;
                    updated = updated.saturating_add(1);
                }
                commit_guarded(transaction, guard, epoch)?;
                Ok(updated)
            })
            .map_err(|error| guarded_db_error("merge_relations_page", error))
    }
}
