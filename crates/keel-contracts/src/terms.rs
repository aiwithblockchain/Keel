//! Terms acceptance record (compliance batch stage 3, _meta design
//! `design-terms-acceptance.md`).
//!
//! The acceptance is installation-scoped and stored locally; this module only
//! carries the version constant and the two command DTOs. Bump
//! [`TERMS_VERSION`] on material changes (data use, reporting, account
//! deletion, paid rules); the client requires an exact match.

use serde::{Deserialize, Serialize};

pub const TERMS_VERSION: u32 = 1;

/// `terms_status {}` and the `terms_accept` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TermsStatus {
    pub current_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_version: Option<u32>,
    /// Milliseconds since the Unix epoch; absent until accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<u64>,
    /// Optional SHA-256 of the accepted wording; filled once the copy is final.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

/// `terms_accept { version, digest? }`; a version other than
/// [`TERMS_VERSION`] is `INVALID_INPUT`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TermsAcceptRequest {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn terms_status_uses_camel_case_and_skips_absent_fields() {
        let unaccepted = TermsStatus {
            current_version: TERMS_VERSION,
            accepted_version: None,
            accepted_at: None,
            digest: None,
        };
        assert_eq!(
            serde_json::to_value(&unaccepted).unwrap(),
            json!({ "currentVersion": TERMS_VERSION })
        );

        let accepted = TermsStatus {
            current_version: TERMS_VERSION,
            accepted_version: Some(1),
            accepted_at: Some(1_765_000_000_000),
            digest: Some("sha256:abc".into()),
        };
        assert_eq!(
            serde_json::to_value(&accepted).unwrap(),
            json!({
                "currentVersion": TERMS_VERSION,
                "acceptedVersion": 1,
                "acceptedAt": 1_765_000_000_000i64,
                "digest": "sha256:abc"
            })
        );
    }

    #[test]
    fn terms_accept_request_accepts_an_absent_digest() {
        let bare: TermsAcceptRequest =
            serde_json::from_value(json!({ "version": TERMS_VERSION })).unwrap();
        assert_eq!(bare.digest, None);
        let with_digest: TermsAcceptRequest =
            serde_json::from_value(json!({ "version": TERMS_VERSION, "digest": "sha256:abc" }))
                .unwrap();
        assert_eq!(with_digest.digest.as_deref(), Some("sha256:abc"));
    }
}
