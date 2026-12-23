//! Address-level reporting (Apple 1.2).
//!
//! The IPC target names either a stored message id or a peer address; the
//! kernel resolves evidence from its own store. For a message target it sends
//! the local `sentAt` and — only for inbound rows, where the raw outer
//! envelope is retained — the envelope itself, which the server needs once it
//! has acked and dropped its own copy. Plaintext is attached only when the
//! user opted in, the row is a text message, and decryption succeeds locally.

use keel_contracts::error::CommandError;
use keel_contracts::report::{ReportSubmitRequest, ReportSubmitResponse, ReportTarget};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::rows;
use super::transport::HttpMethod;
use super::{MessagingService, http};

/// Decoded plaintext cap enforced by `POST /v1/report`.
const PLAINTEXT_MAX_BYTES: usize = 16 * 1024;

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
        // The plaintext-option check runs before the network gate so an invalid
        // plaintext option fails closed without probing connectivity. Message
        // existence and peer shape are resolved from local state only after the
        // gate and are never sent as a server probe.
        if !request.plaintext_option_is_valid() {
            return Err(invalid());
        }
        self.require_network()?;

        let body = match &request.target {
            ReportTarget::Message { message_id } => {
                self.message_report_body(message_id, &request)?
            }
            ReportTarget::Peer { peer } => {
                // Strict shape: a peer target carries no sentAt, envelope, or
                // plaintext keys; the server rejects any extra key.
                let (_, canonical) = rows::peer_key(peer)?;
                json!({
                    "target": { "peer": canonical },
                    "category": request.category,
                })
            }
        };

        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/report", Some(&body))
            .await?;
        let accepted: ReportAccepted = http::decode_json(&bytes).map_err(CommandError::from)?;
        Ok(ReportSubmitResponse {
            report_id: accepted.report_id,
            received_at: accepted.received_at,
        })
    }

    /// Evidence body for a live stored message the local address received.
    /// The server only accepts messages this address is the recipient of, so
    /// an outbound or unknown id is rejected locally without a request.
    /// Tombstoned rows and expired-but-uncleaned rows are treated as gone:
    /// they fail closed as `InvalidInput` before plaintext, envelope or network
    /// handling.
    fn message_report_body(
        &self,
        message_id: &str,
        request: &ReportSubmitRequest,
    ) -> Result<Value, CommandError> {
        let row = self.message_row(message_id)?.ok_or_else(invalid)?;
        let now = self.clock.now_ms();
        if row.deleted_at.is_some() || row.expire_at.is_some_and(|expire_at| expire_at <= now) {
            return Err(invalid());
        }
        // Only inbound rows are reportable; outbound rows the server would
        // reject, so refuse them locally.
        if row.direction != rows::DIRECTION_IN {
            return Err(invalid());
        }
        // A plaintext request is invalid for anything but a live text row
        // before evidence is even considered.
        if request.include_plaintext && row.kind != rows::KIND_TEXT {
            return Err(invalid());
        }
        // The local outer envelope is the evidence the server needs once it
        // has dropped its own copy on ack. It is always sent; a live row
        // without one cannot be reported (fail closed as invalid input rather
        // than degrade the target).
        let envelope = row
            .envelope
            .as_deref()
            .filter(|bytes| !bytes.is_empty())
            .ok_or_else(invalid)?;
        let target = json!({
            "messageId": row.id,
            "sentAt": row.sent_at,
            "envelope": http::base64url_encode(envelope),
        });
        let mut body = json!({
            "target": target,
            "category": request.category,
        });

        if request.include_plaintext {
            // Only live text rows reach here; plaintext is attached only when
            // it decrypts locally.
            let text = Zeroizing::new(self.decrypt_row(&row).ok_or_else(invalid)?);
            if text.len() > PLAINTEXT_MAX_BYTES {
                return Err(invalid());
            }
            body["includePlaintext"] = json!(true);
            body["plaintext"] = json!(http::base64url_encode(text.as_bytes()));
        }
        Ok(body)
    }
}
