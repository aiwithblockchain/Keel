//! Relation-state bootstrap sync (`GET /v1/relations`, contract §10.1).
//!
//! The local `relations` table caches only base relations
//! (`requested`/`accepted`/`rejected`); own blocks live in `local_blocks` and
//! cleanup markers in `block_cleanup_pending`. Legacy `blocked` rows are
//! migrated out and never written here. The merge only upgrades base state:
//! `accepted` is never downgraded; requested overrides stale rejected/none;
//! rejected overrides none/requested; no base row is deleted.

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
pub(crate) struct RelationsPage {
    pub(crate) relations: Vec<RemoteRelation>,
    #[serde(default)]
    pub(crate) next: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteRelation {
    pub(crate) peer: String,
    pub(crate) state: RemoteState,
    /// Diagnostic only; the merge never depends on it.
    #[allow(dead_code)]
    updated_at: u64,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteState {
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
    pub(crate) async fn fetch_relations_page(
        &self,
        cursor: Option<&str>,
    ) -> Result<RelationsPage, CommandError> {
        self.require_network()?;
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
        http::decode_json(&bytes).map_err(CommandError::from)
    }

    pub async fn relations_sync(
        &self,
        request: RelationsSyncRequest,
    ) -> Result<RelationsSyncResponse, CommandError> {
        let cursor = request.cursor.as_deref().filter(|value| !value.is_empty());
        let page = self.fetch_relations_page(cursor).await?;
        // Canonicalize before the transaction: an invalid address must abort
        // the page before anything is written.
        let entries = canonical_entries(&page)?;
        let updated = self.merge_relations_page(&entries)?;
        Ok(RelationsSyncResponse {
            updated,
            next: page.next.filter(|next| !next.is_empty()),
        })
    }

    /// Applies one page in a single transaction. Any failure rolls the whole
    /// page back, so a retry starts from unchanged local state.
    pub(crate) fn merge_relations_page(
        &self,
        entries: &[(String, RemoteState)],
    ) -> Result<u32, CommandError> {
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
                        (RemoteState::Accepted, Some("accepted")) => None,
                        (RemoteState::Accepted, _) => Some("accepted"),
                        // Requested overrides stale rejected/none but never
                        // downgrades an authoritative accepted relation.
                        (RemoteState::RequestedIn | RemoteState::RequestedOut, Some("accepted")) => {
                            None
                        }
                        (RemoteState::RequestedIn | RemoteState::RequestedOut, Some("requested")) => {
                            None
                        }
                        (RemoteState::RequestedIn | RemoteState::RequestedOut, _) => {
                            Some("requested")
                        }
                        // Rejected wins over none/requested, not accepted.
                        (RemoteState::Rejected, Some("accepted")) => None,
                        (RemoteState::Rejected, Some("rejected")) => None,
                        (RemoteState::Rejected, _) => Some("rejected"),
                    };
                    let Some(relation) = next else {
                        continue;
                    };
                    transaction.execute(
                        "INSERT INTO relations (peer, relation, updated_at) VALUES (?1, ?2, ?3) \
                         ON CONFLICT(peer) DO UPDATE SET relation = excluded.relation, \
                         blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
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

pub(crate) fn canonical_entries(
    page: &RelationsPage,
) -> Result<Vec<(String, RemoteState)>, CommandError> {
    let mut entries = Vec::with_capacity(page.relations.len());
    for remote in &page.relations {
        let (_, peer) = rows::peer_key(&remote.peer)?;
        entries.push((peer, remote.state));
    }
    Ok(entries)
}
