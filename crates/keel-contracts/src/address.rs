//! Chat address validation DTOs (E3).
//!
//! The command answers a question, so a malformed address is an ordinary
//! answer (`valid: false`), never a `CommandError`. `canonical` is the kernel's
//! normalized form (lowercase bech32m); display casing belongs to the UI.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressValidateRequest {
    pub address: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressValidateResponse {
    pub valid: bool,
    /// The canonical lowercase address; `null` whenever `valid` is false.
    pub canonical: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_uses_camel_case() {
        let request: AddressValidateRequest =
            serde_json::from_value(json!({ "address": "kl1abc" })).expect("deserialize");
        assert_eq!(request.address, "kl1abc");
        assert!(serde_json::from_value::<AddressValidateRequest>(json!({})).is_err());
    }

    #[test]
    fn an_invalid_answer_carries_a_null_canonical() {
        let response = AddressValidateResponse {
            valid: false,
            canonical: None,
        };
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({ "valid": false, "canonical": null })
        );

        let valid = AddressValidateResponse {
            valid: true,
            canonical: Some("kl1lower".into()),
        };
        assert_eq!(
            serde_json::to_value(valid).unwrap(),
            json!({ "valid": true, "canonical": "kl1lower" })
        );
    }
}
