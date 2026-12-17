//! Message requests: list, accept, reject (reject also blocks).

use keel_contracts::error::CommandError;
use keel_contracts::messaging::{
    ConversationSummary, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    RequestRejectResponse,
};
use serde::Deserialize;
use serde_json::json;

use super::MessagingService;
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
        let mut response: RequestListResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        for request in &mut response.requests {
            let (_, peer) = rows::peer_key(&request.peer)?;
            self.ensure_relation_requested(&peer)?;
            request.preview = self.latest_inbound_text(&peer);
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
        self.set_relation(&peer, "accepted", None, None)?;
        self.conversation_summary(&peer)
    }

    pub async fn request_reject(
        &self,
        request: RequestRejectRequest,
    ) -> Result<RequestRejectResponse, CommandError> {
        self.require_network()?;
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
        self.set_relation(&peer, "blocked", Some(blocked.blocked_at), None)?;
        Ok(RequestRejectResponse {
            blocked_at: blocked.blocked_at,
        })
    }
}
