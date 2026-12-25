//! Address-level reporting (Apple 1.2).
//!
//! A report targets exactly one peer address and carries only the selected
//! category. No message id, envelope, or plaintext is part of this DTO. All
//! four categories are recorded only and handled by the same service-side rules.

use std::fmt;

use serde::{Deserialize, Serialize};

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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportSubmitRequest {
    pub peer: String,
    pub category: ReportCategory,
}

impl fmt::Debug for ReportSubmitRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReportSubmitRequest")
            .field("peer", &"<redacted>")
            .field("category", &self.category)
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
    fn request_round_trips_only_peer_and_category() {
        let request: ReportSubmitRequest =
            serde_json::from_value(json!({"peer": "kl1abc", "category": "spam"}))
                .expect("deserialize");
        assert_eq!(request.peer, "kl1abc");
        assert_eq!(request.category, ReportCategory::Spam);

        let value = serde_json::to_value(&request).expect("serialize");
        assert_eq!(value, json!({"peer": "kl1abc", "category": "spam"}));
        let mut keys: Vec<_> = value
            .as_object()
            .expect("object")
            .keys()
            .cloned()
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["category".to_owned(), "peer".to_owned()]);
    }

    #[test]
    fn request_rejects_legacy_and_unknown_fields() {
        assert!(
            serde_json::from_value::<ReportSubmitRequest>(json!({
                "peer": "kl1abc",
                "category": "spam",
                "includePlaintext": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ReportSubmitRequest>(json!({
                "target": {"peer": "kl1abc"},
                "category": "spam"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ReportSubmitRequest>(json!({
                "peer": "kl1abc",
                "category": "spam",
                "messageId": "m-1"
            }))
            .is_err()
        );
        assert!(serde_json::from_value::<ReportSubmitRequest>(json!({"category": "spam"})).is_err());
        assert!(serde_json::from_value::<ReportSubmitRequest>(json!({"peer": "kl1abc"})).is_err());
    }

    #[test]
    fn debug_redacts_peer() {
        let request = ReportSubmitRequest {
            peer: "secret-peer".into(),
            category: ReportCategory::Other,
        };
        let debug = format!("{request:?}");
        assert!(!debug.contains("secret-peer"));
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
