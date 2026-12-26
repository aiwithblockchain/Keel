//! Message requests: list, accept, reject (reject also blocks).

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::{
    ConversationSummary, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    RequestRejectResponse,
};
use serde::Deserialize;
use serde_json::json;

use super::MessagingService;
use super::blocks::{ensure_cleanup_marker_in_tx, purge_unaccepted_pending_in_tx};
use super::db::{commit_guarded, guarded_db_error};
use super::http;
use super::profile::effective_avatar;
use super::rows;
use super::transport::HttpMethod;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcceptedAt {
    #[allow(dead_code)]
    accepted_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockedAt {
    blocked_at: u64,
}

impl MessagingService {
    pub async fn request_list(&self) -> Result<RequestListResponse, CommandError> {
        self.require_network()?;
        let bytes = self
            .authorized_json(HttpMethod::Get, "/v1/requests", None)
            .await?;
        let auto_decrypt = self.settings_store().auto_decrypt_messages_enabled();
        let mut response: RequestListResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        for request in &mut response.requests {
            let (_, peer) = rows::peer_key(&request.peer)?;
            self.ensure_relation_requested(&peer)?;
            // The filter verdict always comes from the same latest-inbound row
            // as the preview, even when the plaintext itself is withheld.
            let preview = self.latest_inbound_preview(&peer);
            request.filtered = keel_contracts::spam_filter::is_possible_spam(
                preview.as_ref().map(|(_, text)| text.as_str()),
                &keel_contracts::spam_filter::SPAM_FILTER_TABLE,
            );
            request.preview_message_id = preview.as_ref().map(|(id, _)| id.clone());
            request.preview = if auto_decrypt {
                preview.map(|(_, text)| text.to_string())
            } else {
                None
            };
            // Same source as the conversation list: the last-seen peer profile
            // written by inbound messages (design §6).
            let snapshot = self.peer_profile_snapshot(&peer)?;
            let (peer_avatar_id, _) = effective_avatar(snapshot.avatar_id, &peer);
            request.peer_nickname = snapshot.nickname;
            request.peer_avatar_id = peer_avatar_id;
        }
        Ok(response)
    }

    pub async fn request_accept(
        &self,
        request: RequestAcceptRequest,
    ) -> Result<ConversationSummary, CommandError> {
        self.require_network()?;
        let _sync_guard = self.block_sync_guard.lock().await;
        let (_, peer) = rows::peer_key(&request.peer)?;
        let body = json!({});
        let bytes = self
            .authorized_json(
                HttpMethod::Post,
                &format!("/v1/requests/{peer}/accept"),
                Some(&body),
            )
            .await?;
        let _accepted: AcceptedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let accepted = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                let blocked: i64 = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM local_blocks WHERE peer = ?1)",
                    [peer.as_str()],
                    |row| row.get(0),
                )?;
                if blocked != 0 {
                    // A local block overlay wins over a racing accept; keep the
                    // blocked state and marker intact.
                    commit_guarded(transaction, guard, epoch)?;
                    return Ok(false);
                }
                transaction.execute(
                    "INSERT INTO relations (peer, relation, blocked_at, cooldown_until, updated_at) \
                     VALUES (?1, 'accepted', NULL, NULL, ?2) \
                     ON CONFLICT(peer) DO UPDATE SET relation = 'accepted', \
                     blocked_at = NULL, cooldown_until = NULL, updated_at = excluded.updated_at",
                    rusqlite::params![peer, i64::try_from(now).unwrap_or(i64::MAX)],
                )?;
                transaction.execute(
                    "DELETE FROM block_cleanup_pending WHERE peer = ?1",
                    [peer.as_str()],
                )?;
                commit_guarded(transaction, guard, epoch)?;
                Ok(true)
            })
            .map_err(|error| guarded_db_error("request_accept", error))?;
        if !accepted {
            return Err(CommandError::new(ErrorCode::Conflict));
        }
        self.conversation_summary(&peer)
    }

    pub async fn request_reject(
        &self,
        request: RequestRejectRequest,
    ) -> Result<RequestRejectResponse, CommandError> {
        self.require_network()?;
        // Serializes every local_blocks/marker mutation, including block_list
        // calibration and block_remove DELETE, across the network round-trip.
        let _sync_guard = self.block_sync_guard.lock().await;
        let (_, peer) = rows::peer_key(&request.peer)?;
        let body = json!({});
        let bytes = self
            .authorized_json(
                HttpMethod::Post,
                &format!("/v1/requests/{peer}/reject"),
                Some(&body),
            )
            .await?;
        let blocked: BlockedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        let (purged_media, protected) = self
            .db
            .with_connection_guarded(self.gate(), epoch, |connection, guard| {
                let transaction = connection.transaction()?;
                transaction.execute(
                    "INSERT INTO local_blocks (peer, blocked_at, updated_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT(peer) DO UPDATE SET blocked_at = excluded.blocked_at, \
                     updated_at = excluded.updated_at",
                    rusqlite::params![
                        peer,
                        i64::try_from(blocked.blocked_at).unwrap_or(i64::MAX),
                        i64::try_from(now).unwrap_or(i64::MAX)
                    ],
                )?;
                let media = purge_unaccepted_pending_in_tx(&transaction, &peer)?;
                let protected = media.is_none();
                if protected {
                    ensure_cleanup_marker_in_tx(&transaction, &peer)?;
                }
                commit_guarded(transaction, guard, epoch)?;
                Ok((media.unwrap_or_default(), protected))
            })
            .map_err(|error| guarded_db_error("request_reject", error))?;
        self.cleanup_purged_media(purged_media);
        self.emit_relation_updated()?;
        if protected {
            return Err(CommandError::new(ErrorCode::Network));
        }
        Ok(RequestRejectResponse {
            blocked_at: blocked.blocked_at,
        })
    }
}
