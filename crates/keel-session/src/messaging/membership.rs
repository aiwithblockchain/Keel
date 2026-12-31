//! Membership entitlement commands (StoreKit P3a).
//!
//! The server owns membership state: `GET /v1/membership` is the only read
//! path, and a purchase is confirmed by posting its App Store transaction id
//! to `/v1/membership/appstore`. The kernel forwards verbatim and surfaces
//! the mapped error codes; it never decides entitlement locally.

use std::fmt;

use keel_contracts::error::{CommandError, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::MessagingService;
use super::http;
use super::transport::HttpMethod;

/// Server response for `GET /v1/membership` and `/v1/membership/appstore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipStatus {
    pub active: bool,
    /// Unix milliseconds; `0` when the account has no membership row.
    pub until: u64,
    pub tier: String,
    /// Audit-only purchase channel (`ios` / `web`); empty when never set.
    pub source: String,
    /// Whether the server currently enforces membership for this client's
    /// platform. Missing means `None`, which the client treats like `false`:
    /// no local pre-gate, the server 403 stays the only authority.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enforced: Option<bool>,
    /// Active iOS StoreKit product id; omitted unless active/known/iOS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    /// true=auto-renew on, false=off; omitted when unknown/non-iOS/inactive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_renew: Option<bool>,
    /// Target product id scheduled for the next renewal; omitted unless
    /// active, auto_renew != Some(false), known, and different from productId.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_product_id: Option<String>,
}

/// Server response for `POST /v1/membership/app-account-token`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppAccountTokenResponse {
    pub token: String,
}

impl fmt::Debug for AppAccountTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppAccountTokenResponse")
            .field("token", &"<redacted>")
            .finish()
    }
}

/// Exactly one of the two ids; the kernel rejects neither/both before sending.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStoreVerifyRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_transaction_id: Option<String>,
}

impl fmt::Debug for AppStoreVerifyRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppStoreVerifyRequest")
            .field(
                "transaction_id",
                &self.transaction_id.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "original_transaction_id",
                &self.original_transaction_id.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

/// Server limit on a submitted id (mirrors `server/src/membership.ts`).
const MAX_TRANSACTION_ID_CHARS: usize = 64;
/// Server limit for one read-only ownership-check batch.
const MAX_OWNERSHIP_CHECK_IDS: usize = 4;

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// Read-only server ownership-check request (`POST
/// /v1/membership/appstore/ownership-check`). `Debug` redacts transaction ids.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipCheckRequest {
    pub original_transaction_ids: Vec<String>,
}

impl fmt::Debug for OwnershipCheckRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OwnershipCheckRequest")
            .field("original_transaction_ids", &"<redacted>")
            .finish()
    }
}

/// Server-side ownership verdict for one original transaction id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnershipCheckStatus {
    BoundOther,
    OwnedCurrent,
    Unbound,
}

/// Ownership verdict echoed for one requested original transaction id.
/// `Debug` redacts the transaction id.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipCheckResultItem {
    pub original_transaction_id: String,
    pub status: OwnershipCheckStatus,
}

impl fmt::Debug for OwnershipCheckResultItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OwnershipCheckResultItem")
            .field("original_transaction_id", &"<redacted>")
            .field("status", &self.status)
            .finish()
    }
}

/// Result of the read-only server ownership check. `Debug` redacts ids.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipCheckResult {
    pub results: Vec<OwnershipCheckResultItem>,
}

impl fmt::Debug for OwnershipCheckResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OwnershipCheckResult")
            .field("results", &self.results)
            .finish()
    }
}

impl OwnershipCheckRequest {
    /// Trims and validates the batch exactly like the server: 1–4 numeric ids
    /// of at most 64 ASCII digits. Duplicates are not silently deduplicated;
    /// the server rejects them with `invalid_request`.
    fn validated(mut self) -> Result<Self, CommandError> {
        if self.original_transaction_ids.is_empty()
            || self.original_transaction_ids.len() > MAX_OWNERSHIP_CHECK_IDS
        {
            return Err(invalid_input());
        }
        for id in &mut self.original_transaction_ids {
            let trimmed = id.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_TRANSACTION_ID_CHARS
                || !trimmed.bytes().all(|byte| byte.is_ascii_digit())
            {
                return Err(invalid_input());
            }
            *id = trimmed.to_owned();
        }
        Ok(self)
    }
}

impl AppStoreVerifyRequest {
    /// Trims and validates the id pair; returns the single present id.
    fn validated_id(&self) -> Result<(&'static str, &str), CommandError> {
        let transaction = self.transaction_id.as_deref().map(str::trim);
        let original = self.original_transaction_id.as_deref().map(str::trim);
        let transaction = transaction.filter(|value| !value.is_empty());
        let original = original.filter(|value| !value.is_empty());
        let (key, id) = match (transaction, original) {
            (Some(id), None) => ("transactionId", id),
            (None, Some(id)) => ("originalTransactionId", id),
            _ => return Err(invalid_input()),
        };
        if id.chars().count() > MAX_TRANSACTION_ID_CHARS {
            return Err(invalid_input());
        }
        Ok((key, id))
    }
}

/// Canonical account tag for pending StoreKit entries: SHA-256 of the trimmed,
/// ASCII-lowercased address as 64 lowercase hex characters. The address itself
/// never leaves the device through this helper.
pub fn account_tag(address: &str) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;

    let canonical = address.trim().to_ascii_lowercase();
    let digest = Sha256::digest(canonical.as_bytes());
    let mut tag = String::with_capacity(digest.len() * 2);
    for byte in digest {
        write!(&mut tag, "{byte:02x}").expect("writing to a String cannot fail");
    }
    tag
}

impl MessagingService {
    /// `membership_status {}` — the account's entitlement record.
    pub async fn membership_status(&self) -> Result<MembershipStatus, CommandError> {
        let bytes = self
            .authorized_json(HttpMethod::Get, "/v1/membership", None)
            .await?;
        http::decode_json(&bytes).map_err(CommandError::from)
    }

    /// `membership_app_account_token {}` — the server-issued purchase token.
    pub async fn membership_app_account_token(
        &self,
    ) -> Result<AppAccountTokenResponse, CommandError> {
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/membership/app-account-token", None)
            .await?;
        http::decode_json(&bytes).map_err(CommandError::from)
    }

    /// `membership_submit_appstore { transactionId | originalTransactionId }` —
    /// forwards one transaction id for authoritative server verification and
    /// returns the refreshed entitlement.
    pub async fn membership_submit_appstore(
        &self,
        request: AppStoreVerifyRequest,
    ) -> Result<MembershipStatus, CommandError> {
        let (field, id) = request.validated_id()?;
        let mut body = Map::new();
        body.insert(field.to_owned(), Value::String(id.to_owned()));
        let bytes = self
            .authorized_json(
                HttpMethod::Post,
                "/v1/membership/appstore",
                Some(&Value::Object(body)),
            )
            .await?;
        http::decode_json(&bytes).map_err(CommandError::from)
    }

    /// Read-only ownership preflight for 1–4 original transaction ids. The
    /// server verifies Apple's current subscription record and the Keel ledger
    /// without writing business data; this method never logs transaction ids
    /// or the request body.
    pub async fn membership_ownership_check(
        &self,
        original_transaction_ids: Vec<String>,
    ) -> Result<OwnershipCheckResult, CommandError> {
        let request = OwnershipCheckRequest {
            original_transaction_ids,
        }
        .validated()?;
        let mut body = Map::new();
        body.insert(
            "originalTransactionIds".to_owned(),
            Value::Array(
                request
                    .original_transaction_ids
                    .into_iter()
                    .map(Value::String)
                    .collect(),
            ),
        );
        let bytes = self
            .authorized_json(
                HttpMethod::Post,
                "/v1/membership/appstore/ownership-check",
                Some(&Value::Object(body)),
            )
            .await?;
        http::decode_json(&bytes).map_err(CommandError::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(transaction: Option<&str>, original: Option<&str>) -> AppStoreVerifyRequest {
        AppStoreVerifyRequest {
            transaction_id: transaction.map(str::to_owned),
            original_transaction_id: original.map(str::to_owned),
        }
    }

    #[test]
    fn validated_id_requires_exactly_one_present_id() {
        assert_eq!(
            request(None, None).validated_id().unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            request(Some("1"), Some("2"))
                .validated_id()
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            request(Some("   "), Some(""))
                .validated_id()
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn validated_id_trims_and_reports_the_field_name() {
        assert_eq!(
            request(Some(" 2000000123 "), None).validated_id().unwrap(),
            ("transactionId", "2000000123")
        );
        assert_eq!(
            request(Some("  "), Some(" 1000000123 "))
                .validated_id()
                .unwrap(),
            ("originalTransactionId", "1000000123")
        );
    }

    #[test]
    fn validated_id_rejects_ids_over_the_server_limit() {
        let at_limit = "a".repeat(MAX_TRANSACTION_ID_CHARS);
        assert_eq!(
            request(Some(&at_limit), None).validated_id().unwrap(),
            ("transactionId", at_limit.as_str())
        );
        let over = "a".repeat(MAX_TRANSACTION_ID_CHARS + 1);
        assert_eq!(
            request(Some(&over), None).validated_id().unwrap_err().code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            request(None, Some(&over)).validated_id().unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn debug_output_redacts_tokens_and_transaction_ids() {
        let request = request(Some("2000000123"), Some("1000000123"));
        let debug = format!("{request:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("2000000123"));
        assert!(!debug.contains("1000000123"));

        let response = AppAccountTokenResponse {
            token: "token-value".to_owned(),
        };
        let debug = format!("{response:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("token-value"));
    }

    #[test]
    fn membership_status_defaults_enforced_to_none() {
        // An older server omits the field; the client must accept it and keep
        // `None`, which it treats exactly like `false` (no local gate).
        let status: MembershipStatus = serde_json::from_str(
            r#"{"active":true,"until":1700000000000,"tier":"annual","source":"ios"}"#,
        )
        .expect("deserialize");
        assert_eq!(status.enforced, None);
        assert_eq!(status.product_id, None);
        assert_eq!(status.auto_renew, None);
        assert_eq!(status.pending_product_id, None);
        let value = serde_json::to_value(&status).expect("serialize");
        assert!(value.get("enforced").is_none(), "None stays off the wire");
        assert!(value.get("productId").is_none(), "None stays off the wire");
        assert!(value.get("autoRenew").is_none(), "None stays off the wire");
        assert!(
            value.get("pendingProductId").is_none(),
            "None stays off the wire"
        );

        let enforced: MembershipStatus = serde_json::from_str(
            r#"{"active":false,"until":0,"tier":"","source":"","enforced":true}"#,
        )
        .expect("deserialize");
        assert_eq!(enforced.enforced, Some(true));
        let value = serde_json::to_value(&enforced).expect("serialize");
        assert_eq!(value.get("enforced"), Some(&Value::Bool(true)));
    }

    #[test]
    fn account_tag_is_canonical_sha256_hex() {
        assert_eq!(
            account_tag("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(account_tag("0xAbCdEf"), account_tag("0xABCDEF"));
        assert_eq!(account_tag("  AbC  "), account_tag("abc"));
        assert_eq!(account_tag("abc").len(), 64);
        assert!(
            account_tag("abc")
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        );
    }

    #[test]
    fn membership_status_round_trips_optional_plan_metadata() {
        let status: MembershipStatus = serde_json::from_str(
            r#"{"active":true,"until":1700000000000,"tier":"annual","source":"ios","productId":"keel.membership.annual","autoRenew":true,"pendingProductId":"keel.membership.quarterly"}"#,
        )
        .expect("deserialize");
        assert_eq!(status.product_id.as_deref(), Some("keel.membership.annual"));
        assert_eq!(status.auto_renew, Some(true));
        assert_eq!(
            status.pending_product_id.as_deref(),
            Some("keel.membership.quarterly")
        );
        let value = serde_json::to_value(&status).expect("serialize");
        assert_eq!(
            value.get("productId"),
            Some(&Value::String("keel.membership.annual".to_owned()))
        );
        assert_eq!(value.get("autoRenew"), Some(&Value::Bool(true)));
        assert_eq!(
            value.get("pendingProductId"),
            Some(&Value::String("keel.membership.quarterly".to_owned()))
        );
    }
    #[test]
    fn ownership_check_request_validates_and_redacts_ids() {
        let request = OwnershipCheckRequest {
            original_transaction_ids: vec![
                " 2000000123 ".to_owned(),
                "2000000124".to_owned(),
            ],
        };
        let validated = request.clone().validated().unwrap();
        assert_eq!(
            validated.original_transaction_ids,
            vec!["2000000123".to_owned(), "2000000124".to_owned()]
        );
        let debug = format!("{request:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("2000000123"));
        assert!(!debug.contains("2000000124"));

        for ids in [
            vec![],
            vec!["1".to_owned(); MAX_OWNERSHIP_CHECK_IDS + 1],
            vec!["".to_owned()],
            vec!["  ".to_owned()],
            vec!["abc".to_owned()],
            vec!["12x".to_owned()],
            vec!["1".repeat(MAX_TRANSACTION_ID_CHARS + 1)],
        ] {
            let request = OwnershipCheckRequest {
                original_transaction_ids: ids,
            };
            assert_eq!(
                request.validated().unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }
        // Duplicates are forwarded for the server's strict rejection.
        let duplicate = OwnershipCheckRequest {
            original_transaction_ids: vec!["123".to_owned(), "123".to_owned()],
        };
        assert_eq!(duplicate.validated().unwrap().original_transaction_ids.len(), 2);
    }

    #[test]
    fn ownership_check_result_parses_statuses_and_redacts_ids() {
        let result: OwnershipCheckResult = serde_json::from_str(
            r#"{"results":[{"originalTransactionId":"1001","status":"owned_current"},{"originalTransactionId":"1002","status":"bound_other"},{"originalTransactionId":"1003","status":"unbound"}]}"#,
        )
        .expect("deserialize");
        assert_eq!(result.results.len(), 3);
        assert_eq!(result.results[0].status, OwnershipCheckStatus::OwnedCurrent);
        assert_eq!(result.results[1].status, OwnershipCheckStatus::BoundOther);
        assert_eq!(result.results[2].status, OwnershipCheckStatus::Unbound);
        let debug = format!("{result:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("1001"));
        assert!(!debug.contains("1002"));
        assert!(!debug.contains("1003"));
        assert!(serde_json::from_str::<OwnershipCheckResult>(
            r#"{"results":[{"originalTransactionId":"1","status":"mystery"}]}"#
        )
        .is_err());
    }

}
