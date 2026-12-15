//! Block list commands.

use keel_contracts::error::CommandError;
use keel_contracts::messaging::{
    BlockListResponse, BlockRemoveResponse, BlockRequest, BlockedAddress,
};
use serde::Deserialize;
use serde_json::json;

use super::MessagingService;
use super::db::guarded_db_error;
use super::http;
use super::rows;
use super::transport::HttpMethod;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockedAt {
    blocked_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnblockedAt {
    unblocked_at: Option<u64>,
    cooldown_until: Option<u64>,
}

impl MessagingService {
    pub async fn block_add(&self, request: BlockRequest) -> Result<BlockedAddress, CommandError> {
        self.require_network()?;
        let (_, peer) = rows::peer_key(&request.address)?;
        let body = json!({});
        let bytes = self
            .authorized_json(HttpMethod::Post, &format!("/v1/block/{peer}"), Some(&body))
            .await?;
        let blocked: BlockedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        self.set_relation(&peer, "blocked", Some(blocked.blocked_at), None)?;
        Ok(BlockedAddress {
            address: peer,
            blocked_at: blocked.blocked_at,
            cooldown_until: None,
        })
    }

    pub async fn block_remove(
        &self,
        request: BlockRequest,
    ) -> Result<BlockRemoveResponse, CommandError> {
        self.require_network()?;
        let (_, peer) = rows::peer_key(&request.address)?;
        let bytes = self
            .authorized_json(HttpMethod::Delete, &format!("/v1/block/{peer}"), None)
            .await?;
        let unblocked: UnblockedAt = http::decode_json(&bytes).map_err(CommandError::from)?;
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute("DELETE FROM relations WHERE peer = ?1", [peer.as_str()])?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("block_remove", error))?;
        Ok(BlockRemoveResponse {
            unblocked_at: unblocked.unblocked_at,
            cooldown_until: unblocked.cooldown_until,
        })
    }

    pub async fn block_list(&self) -> Result<BlockListResponse, CommandError> {
        self.require_network()?;
        let bytes = self
            .authorized_json(HttpMethod::Get, "/v1/block", None)
            .await?;
        http::decode_json(&bytes).map_err(CommandError::from)
    }
}
