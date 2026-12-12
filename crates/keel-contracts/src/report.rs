//! Address-level reporting (Apple 1.2).
//!
//! A report targets exactly one message or one peer address. Plaintext is
//! never part of this DTO: `includePlaintext` only tells the sender whether the
//! user opted in to attaching the locally decrypted text, which the kernel
//! resolves from its own store. CSAM is a separate highest-priority category
//! on the service side.

use std::fmt;

use serde::de::Error as _;
use serde::ser::SerializeStruct;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum ReportCategory {
    Spam,
    Harassment,
    Csam,
    Other,
}

/// Wire values of [`ReportCategory`], in declaration order.
pub const REPORT_CATEGORIES: [&str; 4] = ["spam", "harassment", "csam", "other"];

/// Exactly one of a message or a peer address.
#[derive(Clone, PartialEq, Eq)]
pub enum ReportTarget {
    /// A stored message; the kernel resolves its `sentAt` locally and, when the
    /// user opts in, attaches decrypted plaintext. The server matches against
    /// its retained metadata and (until ack) its own envelope copy, so no
    /// ciphertext crosses the IPC boundary.
    Message { message_id: String },
    /// The conversation peer, used by the request card and chat menu.
    Peer { peer: String },
}

impl ReportTarget {
    pub fn message_id(&self) -> Option<&str> {
        match self {
            Self::Message { message_id } => Some(message_id),
            Self::Peer { .. } => None,
        }
    }

    pub fn peer(&self) -> Option<&str> {
        match self {
            Self::Peer { peer } => Some(peer),
            Self::Message { .. } => None,
        }
    }
}

impl fmt::Debug for ReportTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Message { .. } => f.write_str("ReportTarget::Message { message_id: <redacted> }"),
            Self::Peer { .. } => f.write_str("ReportTarget::Peer { peer: <redacted> }"),
        }
    }
}

impl Serialize for ReportTarget {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Message { message_id } => {
                let mut state = serializer.serialize_struct("ReportTarget", 1)?;
                state.serialize_field("messageId", message_id)?;
                state.end()
            }
            Self::Peer { peer } => {
                let mut state = serializer.serialize_struct("ReportTarget", 1)?;
                state.serialize_field("peer", peer)?;
                state.end()
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReportTargetWire {
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    peer: Option<String>,
}

impl<'de> Deserialize<'de> for ReportTarget {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let wire = ReportTargetWire::deserialize(deserializer)?;
        match (wire.message_id, wire.peer) {
            (Some(message_id), None) if !message_id.is_empty() => Ok(Self::Message { message_id }),
            (None, Some(peer)) if !peer.is_empty() => Ok(Self::Peer { peer }),
            _ => Err(D::Error::custom(
                "report target needs exactly one non-empty messageId or peer",
            )),
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportSubmitRequest {
    pub target: ReportTarget,
    pub category: ReportCategory,
    #[serde(default)]
    pub include_plaintext: bool,
}

impl ReportSubmitRequest {
    /// Attaching plaintext is only meaningful for a stored message; the core
    /// rejects `true` for a peer-only target with `INVALID_INPUT`.
    pub fn plaintext_option_is_valid(&self) -> bool {
        !self.include_plaintext || matches!(self.target, ReportTarget::Message { .. })
    }
}

impl fmt::Debug for ReportSubmitRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReportSubmitRequest")
            .field("target", &self.target)
            .field("category", &self.category)
            .field("include_plaintext", &self.include_plaintext)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportSubmitResponse {
    pub report_id: String,
    /// Server receipt time, Unix milliseconds.
    pub received_at: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn category_list_matches_enum() {
        let variants = [
            ReportCategory::Spam,
            ReportCategory::Harassment,
            ReportCategory::Csam,
            ReportCategory::Other,
        ];
        assert_eq!(variants.len(), REPORT_CATEGORIES.len());
        for (category, wire) in variants.iter().zip(REPORT_CATEGORIES) {
            assert_eq!(
                serde_json::to_value(category).expect("serialize"),
                json!(wire)
            );
            assert_eq!(
                serde_json::from_value::<ReportCategory>(json!(wire)).expect("deserialize"),
                *category
            );
        }
        assert!(serde_json::from_value::<ReportCategory>(json!("CSAM")).is_err());
    }

    #[test]
    fn target_round_trips_one_key_only() {
        let message: ReportTarget =
            serde_json::from_value(json!({"messageId": "m-1"})).expect("message target");
        assert_eq!(message.message_id(), Some("m-1"));
        assert_eq!(
            serde_json::to_value(&message).expect("serialize"),
            json!({"messageId": "m-1"})
        );

        let peer: ReportTarget = serde_json::from_value(json!({"peer": "kl1abc"})).expect("peer");
        assert_eq!(peer.peer(), Some("kl1abc"));
        assert_eq!(
            serde_json::to_value(&peer).expect("serialize"),
            json!({"peer": "kl1abc"})
        );
    }

    #[test]
    fn target_rejects_both_or_neither() {
        assert!(serde_json::from_value::<ReportTarget>(json!({})).is_err());
        assert!(
            serde_json::from_value::<ReportTarget>(json!({"messageId": "m-1", "peer": "kl1abc"}))
                .is_err()
        );
        assert!(serde_json::from_value::<ReportTarget>(json!({"messageId": ""})).is_err());
        assert!(serde_json::from_value::<ReportTarget>(json!({"peer": ""})).is_err());
        assert!(serde_json::from_value::<ReportTarget>(json!({"message_id": "m-1"})).is_err());
    }

    #[test]
    fn plaintext_is_default_off_and_message_only() {
        let peer: ReportSubmitRequest = serde_json::from_value(json!({
            "target": {"peer": "kl1abc"},
            "category": "spam"
        }))
        .expect("deserialize");
        assert!(!peer.include_plaintext);
        assert!(peer.plaintext_option_is_valid());

        let peer_with_plaintext: ReportSubmitRequest = serde_json::from_value(json!({
            "target": {"peer": "kl1abc"},
            "category": "harassment",
            "includePlaintext": true
        }))
        .expect("DTO itself is well formed");
        assert!(!peer_with_plaintext.plaintext_option_is_valid());

        let message: ReportSubmitRequest = serde_json::from_value(json!({
            "target": {"messageId": "m-1"},
            "category": "csam",
            "includePlaintext": true
        }))
        .expect("deserialize");
        assert!(message.plaintext_option_is_valid());
    }

    #[test]
    fn debug_redacts_targets() {
        let request = ReportSubmitRequest {
            target: ReportTarget::Message {
                message_id: "secret-id".into(),
            },
            category: ReportCategory::Other,
            include_plaintext: false,
        };
        let debug = format!("{request:?}");
        assert!(!debug.contains("secret-id"));
        assert!(debug.contains("<redacted>"));
        assert!(debug.contains("Other"));
    }

    #[test]
    fn response_round_trips() {
        let response = ReportSubmitResponse {
            report_id: "r-1".into(),
            received_at: 7,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value, json!({"reportId": "r-1", "receivedAt": 7}));
        assert_eq!(
            serde_json::from_value::<ReportSubmitResponse>(value).expect("deserialize"),
            response
        );
    }
}
