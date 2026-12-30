//! Block list commands and deferred cleanup-marker resolution.

use std::collections::{BTreeMap, HashMap, HashSet};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::events::RelationUpdatedPayload;
use keel_contracts::messaging::{
    BlockListRequest, BlockListResponse, BlockRemoveResponse, BlockRequest, BlockedAddress,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::json;

use super::MessagingService;
use super::db::{DbError, commit_guarded, guarded_db_error};
use super::events::MessagingEvent;
use super::http;
use super::relations::{RemoteState, canonical_entries};
use super::rows;
use super::transport::HttpMethod;
use super::{
    internal_error, lock_media_ops, log_cleanup_failure, log_temp_delete_failures,
    remove_temp_paths, vault_locked_error,
};

/// Budget for a complete relations walk. At the server's 500-row page size
/// this still covers far more than the documented practical ceiling; exhausting
/// it aborts fail-closed without touching markers.
const MAX_RELATIONS_FULL_SYNC_PAGES: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockedAt {
    blocked_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnblockedAt {
    #[serde(default)]
    unblocked_at: Option<u64>,
}

fn retryable_sync_error() -> CommandError {
    CommandError::new(ErrorCode::Network)
}

fn upsert_local_block_in_tx(
    transaction: &rusqlite::Transaction<'_>,
    peer: &str,
    blocked_at: u64,
    now: u64,
) -> Result<(), rusqlite::Error> {
    transaction.execute(
        "INSERT INTO local_blocks (peer, blocked_at, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(peer) DO UPDATE SET blocked_at = excluded.blocked_at, \
         updated_at = excluded.updated_at",
        rusqlite::params![
            peer,
            i64::try_from(blocked_at).unwrap_or(i64::MAX),
            i64::try_from(now).unwrap_or(i64::MAX)
        ],
    )?;
    Ok(())
}

pub(crate) fn ensure_cleanup_marker_in_tx(
    transaction: &rusqlite::Transaction<'_>,
    peer: &str,
) -> Result<(), rusqlite::Error> {
    transaction.execute(
        "INSERT OR IGNORE INTO block_cleanup_pending (peer, marker_id) \
         VALUES (?1, lower(hex(randomblob(16))))",
        [peer],
    )?;
    Ok(())
}

/// Removes pending/failed local traces of a proven non-accepted exchange
/// while preserving `local_blocks` and clearing the cleanup marker. Returns
/// media metadata so ciphertext files can be removed after commit, or `None`
/// (without deleting anything) when delivered history is present. A delivered
/// outbound row is accepted history; a delivered inbound row is only pending
/// request content when the base relation is `requested`/`rejected`.
#[allow(clippy::type_complexity)]
pub(crate) fn purge_unaccepted_pending_in_tx(
    transaction: &rusqlite::Transaction<'_>,
    peer: &str,
) -> Result<Option<Vec<(Option<String>, Option<String>)>>, rusqlite::Error> {
    let relation: Option<String> = transaction
        .query_row(
            "SELECT relation FROM relations WHERE peer = ?1",
            [peer],
            |row| row.get(0),
        )
        .optional()?;
    let delivered_outbound: i64 = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages \
         WHERE peer = ?1 AND direction = 2 AND status = 'delivered')",
        [peer],
        |row| row.get(0),
    )?;
    if delivered_outbound != 0 {
        return Ok(None);
    }
    if !matches!(relation.as_deref(), Some("requested") | Some("rejected")) {
        let delivered_inbound: i64 = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages \
             WHERE peer = ?1 AND direction = 1 AND status = 'delivered')",
            [peer],
            |row| row.get(0),
        )?;
        if delivered_inbound != 0 {
            return Ok(None);
        }
    }
    let media = {
        let mut statement = transaction
            .prepare("SELECT media_id, ciphertext_path FROM media_objects WHERE peer = ?1")?;
        let rows = statement.query_map([peer], |row| Ok((row.get(0)?, row.get(1)?)))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };
    transaction.execute("DELETE FROM media_objects WHERE peer = ?1", [peer])?;
    transaction.execute("DELETE FROM messages WHERE peer = ?1", [peer])?;
    transaction.execute("DELETE FROM client_id_map WHERE peer = ?1", [peer])?;
    transaction.execute("DELETE FROM conversation_prefs WHERE peer = ?1", [peer])?;
    transaction.execute("DELETE FROM relations WHERE peer = ?1", [peer])?;
    transaction.execute("DELETE FROM block_cleanup_pending WHERE peer = ?1", [peer])?;
    Ok(Some(media))
}

impl MessagingService {
    pub async fn block_add(&self, request: BlockRequest) -> Result<BlockedAddress, CommandError> {
        self.require_network()?;
        let _sync_guard = self.block_sync_guard.lock().await;
        let (_, peer) = rows::peer_key(&request.address)?;
        let body = json!({});
        let bytes = self
            .authorized_json(HttpMethod::Post, &format!("/v1/block/{peer}"), Some(&body))
            .await?;
        let blocked: BlockedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let needs_resolution = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                upsert_local_block_in_tx(&transaction, &peer, blocked.blocked_at, now)?;
                let base: Option<String> = transaction
                    .query_row(
                        "SELECT relation FROM relations WHERE peer = ?1",
                        [peer.as_str()],
                        |row| row.get(0),
                    )
                    .optional()?;
                if base.as_deref() != Some("accepted") {
                    ensure_cleanup_marker_in_tx(&transaction, &peer)?;
                }
                let marker: i64 = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM block_cleanup_pending WHERE peer = ?1)",
                    [peer.as_str()],
                    |row| row.get(0),
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(marker != 0)
            })
            .map_err(|error| guarded_db_error("block_add", error))?;
        self.emit_relation_updated()?;
        if needs_resolution {
            // Best effort: a failed resolution keeps the marker and never
            // rolls back the server-confirmed block_add.
            if let Ok(pre) = self.fetch_block_snapshot().await {
                let _ = self.resolve_markers_with_snapshot(&pre, None).await;
            }
        }
        Ok(BlockedAddress {
            address: peer,
            blocked_at: blocked.blocked_at,
        })
    }

    pub async fn block_remove(
        &self,
        request: BlockRequest,
    ) -> Result<BlockRemoveResponse, CommandError> {
        self.require_network()?;
        let _sync_guard = self.block_sync_guard.lock().await;
        let (_, peer) = rows::peer_key(&request.address)?;
        if self.has_marker(&peer)? {
            let pre = self.fetch_block_snapshot().await?;
            self.resolve_markers_with_snapshot(&pre, Some(peer.as_str()))
                .await?;
            if self.has_marker(&peer)? {
                return Err(retryable_sync_error());
            }
        }
        let bytes = self
            .authorized_json(HttpMethod::Delete, &format!("/v1/block/{peer}"), None)
            .await?;
        let unblocked: UnblockedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                transaction.execute("DELETE FROM local_blocks WHERE peer = ?1", [peer.as_str()])?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("block_remove", error))?;
        self.emit_relation_updated()?;
        Ok(BlockRemoveResponse {
            unblocked_at: unblocked.unblocked_at,
        })
    }

    pub async fn block_list(
        &self,
        request: BlockListRequest,
    ) -> Result<BlockListResponse, CommandError> {
        if request.local_only == Some(true) {
            self.vault.chat_address()?;
            return Ok(BlockListResponse {
                blocks: self.read_local_blocks()?,
            });
        }
        self.require_network()?;
        let _sync_guard = self.block_sync_guard.lock().await;
        let pre = self.fetch_block_snapshot().await?;
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let has_marker = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let existing: Vec<String> = {
                    let mut statement =
                        transaction.prepare("SELECT peer FROM local_blocks ORDER BY peer")?;
                    let rows = statement.query_map([], |row| row.get(0))?;
                    let mut out = Vec::new();
                    for row in rows {
                        out.push(row?);
                    }
                    out
                };
                for (peer, blocked_at) in &pre {
                    upsert_local_block_in_tx(&transaction, peer, *blocked_at, now)?;
                    let base: Option<String> = transaction
                        .query_row(
                            "SELECT relation FROM relations WHERE peer = ?1",
                            [peer.as_str()],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if base.as_deref() != Some("accepted") {
                        ensure_cleanup_marker_in_tx(&transaction, peer)?;
                    }
                }
                for peer in &existing {
                    if pre.contains_key(peer) {
                        continue;
                    }
                    let marker: i64 = transaction.query_row(
                        "SELECT EXISTS(SELECT 1 FROM block_cleanup_pending WHERE peer = ?1)",
                        [peer.as_str()],
                        |row| row.get(0),
                    )?;
                    if marker == 0 {
                        transaction
                            .execute("DELETE FROM local_blocks WHERE peer = ?1", [peer.as_str()])?;
                    }
                }
                let any_marker: i64 = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM block_cleanup_pending)",
                    [],
                    |row| row.get(0),
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(any_marker != 0)
            })
            .map_err(|error| guarded_db_error("block_list", error))?;
        if has_marker {
            self.resolve_markers_with_snapshot(&pre, None).await?;
        }
        Ok(BlockListResponse {
            blocks: self.read_local_blocks()?,
        })
    }

    /// Runs the v4 complete-sync protocol against a pre-sync `/v1/block`
    /// snapshot: page through all relations, re-fetch `/v1/block`, and resolve
    /// only markers frozen at entry whose identity is still unchanged. Any
    /// failure leaves markers, protection locks, and pending content intact.
    /// `preserve_inactive_local_block` keeps only that peer's inactive lock
    /// until its caller's follow-up DELETE succeeds; other inactive locks clear.
    async fn resolve_markers_with_snapshot(
        &self,
        pre: &BTreeMap<String, u64>,
        preserve_inactive_local_block: Option<&str>,
    ) -> Result<(), CommandError> {
        let frozen = self.read_markers()?;
        if frozen.is_empty() {
            return Ok(());
        }
        let frozen_peers: HashSet<&str> = frozen.iter().map(|(peer, _)| peer.as_str()).collect();
        let mut observed: HashMap<String, RemoteState> = HashMap::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors: HashSet<String> = HashSet::new();
        let mut pages = 0usize;
        loop {
            if self.gate.epoch() != self.storage_epoch() || !self.vault.is_unlocked() {
                return Err(vault_locked_error());
            }
            let page = self.fetch_relations_page(cursor.as_deref()).await?;
            let entries = canonical_entries(&page)?;
            for (peer, state) in &entries {
                if frozen_peers.contains(peer.as_str()) {
                    observed.insert(peer.clone(), *state);
                }
            }
            self.merge_relations_page(&entries)?;
            pages = pages.saturating_add(1);
            let next = page.next.filter(|next| !next.is_empty());
            match next {
                None => break,
                Some(next) => {
                    if pages >= MAX_RELATIONS_FULL_SYNC_PAGES {
                        return Err(retryable_sync_error());
                    }
                    if next.len() > 96
                        || !next
                            .chars()
                            .all(|character| character.is_ascii_alphanumeric())
                        || !seen_cursors.insert(next.clone())
                    {
                        return Err(retryable_sync_error());
                    }
                    cursor = Some(next);
                }
            }
        }
        let post = self.fetch_block_snapshot().await?;
        let mut plan = Vec::with_capacity(frozen.len());
        for (peer, marker_id) in &frozen {
            let active = match (pre.get(peer).copied(), post.get(peer).copied()) {
                (None, None) => false,
                (Some(before), Some(after)) if before == after => true,
                _ => return Err(retryable_sync_error()),
            };
            plan.push((
                peer.clone(),
                marker_id.clone(),
                active,
                observed.get(peer).copied(),
            ));
        }

        let now = i64::try_from(self.clock.now_ms()).unwrap_or(i64::MAX);
        let epoch = self.storage_epoch();
        let purged_media = self
            .db
            .with_connection_guarded(
                self.gate(),
                epoch,
                |connection, guard| -> Result<Option<Vec<_>>, DbError> {
                    let transaction = connection.transaction()?;
                    let mut media_rows = Vec::new();
                    for (peer, marker_id, active, remote_state) in &plan {
                        let current: Option<String> = transaction
                            .query_row(
                                "SELECT marker_id FROM block_cleanup_pending WHERE peer = ?1",
                                [peer.as_str()],
                                |row| row.get(0),
                            )
                            .optional()?;
                        if current.as_deref() != Some(marker_id.as_str()) {
                            continue;
                        }
                        match remote_state {
                            Some(RemoteState::Accepted | RemoteState::RequestedIn | RemoteState::RequestedOut) => {
                                // Base relation was merged above; keep all content.
                                transaction.execute(
                                    "DELETE FROM block_cleanup_pending WHERE peer = ?1",
                                    [peer.as_str()],
                                )?;
                                if !*active && preserve_inactive_local_block != Some(peer.as_str()) {
                                    transaction.execute(
                                        "DELETE FROM local_blocks WHERE peer = ?1",
                                        [peer.as_str()],
                                    )?;
                                }
                            }
                            Some(RemoteState::Rejected) | None => {
                                if *active {
                                    match purge_unaccepted_pending_in_tx(&transaction, peer)? {
                                        Some(media) => media_rows.extend(media),
                                        None => return Ok(None),
                                    }
                                } else {
                                    let current_relation: Option<String> = transaction
                                        .query_row(
                                            "SELECT relation FROM relations WHERE peer = ?1",
                                            [peer.as_str()],
                                            |row| row.get(0),
                                        )
                                        .optional()?;
                                    match remote_state {
                                        Some(RemoteState::Rejected)
                                            if !matches!(
                                                current_relation.as_deref(),
                                                Some("accepted") | Some("rejected")
                                            ) => {
                                                transaction.execute(
                                                    "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                                                     VALUES (?1, 'rejected', NULL, NULL, ?2) \
                                                     ON CONFLICT(peer) DO UPDATE SET relation = 'rejected', \
                                                     blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
                                                    rusqlite::params![peer, now],
                                                )?;
                                            }
                                        None => {
                                            if matches!(
                                                current_relation.as_deref(),
                                                Some("requested") | Some("rejected")
                                            ) {
                                                transaction.execute(
                                                    "DELETE FROM relations WHERE peer = ?1",
                                                    [peer.as_str()],
                                                )?;
                                            }
                                        }
                                        _ => {}
                                    }
                                    transaction.execute(
                                        "DELETE FROM block_cleanup_pending WHERE peer = ?1",
                                        [peer.as_str()],
                                    )?;
                                    if preserve_inactive_local_block != Some(peer.as_str()) {
                                        transaction.execute(
                                            "DELETE FROM local_blocks WHERE peer = ?1",
                                            [peer.as_str()],
                                        )?;
                                    }
                                }
                            }
                        }
                    }
                    commit_guarded(transaction, guard, epoch)?;
                    Ok(Some(media_rows))
                },
            )
            .map_err(|error| guarded_db_error("resolve_block_markers", error))?;
        let Some(purged_media) = purged_media else {
            return Err(retryable_sync_error());
        };
        self.cleanup_purged_media(purged_media);
        Ok(())
    }

    async fn fetch_block_snapshot(&self) -> Result<BTreeMap<String, u64>, CommandError> {
        let bytes = self
            .authorized_json(HttpMethod::Get, "/v1/block", None)
            .await?;
        let response: BlockListResponse = http::decode_json(&bytes).map_err(CommandError::from)?;
        let mut snapshot = BTreeMap::new();
        for block in response.blocks {
            let (_, peer) = rows::peer_key(&block.address)?;
            if let Some(existing) = snapshot.insert(peer, block.blocked_at)
                && existing != block.blocked_at
            {
                return Err(internal_error());
            }
        }
        Ok(snapshot)
    }

    fn read_local_blocks(&self) -> Result<Vec<BlockedAddress>, CommandError> {
        self.db
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT peer, blocked_at FROM local_blocks ORDER BY peer")?;
                let rows = statement.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })?;
                let mut out = Vec::new();
                for row in rows {
                    let (peer, blocked_at) = row?;
                    out.push(BlockedAddress {
                        address: peer,
                        blocked_at: u64::try_from(blocked_at).unwrap_or(0),
                    });
                }
                Ok(out)
            })
            .map_err(CommandError::from)
    }

    fn read_markers(&self) -> Result<Vec<(String, String)>, CommandError> {
        self.db
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT peer, marker_id FROM block_cleanup_pending ORDER BY peer")?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                Ok(out)
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn has_marker(&self, peer: &str) -> Result<bool, CommandError> {
        self.db
            .with_connection(|connection| {
                let exists: i64 = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM block_cleanup_pending WHERE peer = ?1)",
                    [peer],
                    |row| row.get(0),
                )?;
                Ok(exists != 0)
            })
            .map_err(CommandError::from)
    }

    pub(crate) fn emit_relation_updated(&self) -> Result<(), CommandError> {
        self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
            blocked_count: self.blocked_count()?,
        }));
        Ok(())
    }

    pub(crate) fn cleanup_purged_media(&self, media: Vec<(Option<String>, Option<String>)>) {
        if media.is_empty() {
            return;
        }
        let _guard = lock_media_ops(&self.media_ops);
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
        drop(_guard);
        let temp_failed = remove_temp_paths(&temp_paths);
        if media_delete_failed > 0 {
            log_cleanup_failure("media_delete_failed", media_delete_failed);
        }
        log_temp_delete_failures(temp_failed);
    }
}
