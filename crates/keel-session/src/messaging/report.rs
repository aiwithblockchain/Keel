//! Address-level reporting (Apple 1.2).
//!
//! A report targets one peer address and carries only the selected category.
//! The kernel validates and canonicalizes the peer locally, rejects reporting
//! the local address, and sends nothing beyond `{ peer, category }`.

use keel_contracts::error::CommandError;
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse};
use serde::Deserialize;
use serde_json::json;

use super::rows;
use super::transport::HttpMethod;
use super::{MessagingService, http};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportAccepted {
    report_id: String,
    received_at: u64,
}

fn invalid() -> CommandError {
    CommandError::new(keel_contracts::error::ErrorCode::InvalidInput)
}

impl MessagingService {
    pub async fn report_submit(
        &self,
        request: ReportSubmitRequest,
    ) -> Result<ReportSubmitResponse, CommandError> {
        let (_, canonical) = rows::peer_key(&request.peer)?;
        if canonical == self.vault.chat_address()? {
            return Err(invalid());
        }
        self.require_network()?;

        let body = json!({
            "peer": canonical,
            "category": request.category,
        });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/report", Some(&body))
            .await?;
        let accepted: ReportAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        Ok(ReportSubmitResponse {
            report_id: accepted.report_id,
            received_at: accepted.received_at,
        })
    }
}
