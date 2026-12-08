use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

/// Minimum password length, counted in Unicode scalar values.
pub const MIN_PASSWORD_CHARS: usize = 8;

/// Vault lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum VaultState {
    Uninitialized,
    Locked,
    Unlocked,
}

/// Biometric availability reported by the platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum BiometricAvailability {
    Unsupported,
    NotEnrolled,
    Available,
}

/// Why the vault locked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum VaultLockReason {
    Manual,
    Timeout,
    Background,
    ScreenLock,
}

/// Single source of truth for vault state in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub state: VaultState,
    pub biometric: BiometricAvailability,
    pub strong_biometric: bool,
    pub has_pattern: bool,
    pub duress_enabled: bool,
    #[serde(default)]
    pub biometric_enabled: bool,
}

/// Request for commands that only need the current password.
#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct PasswordRequest {
    pub password: String,
}

impl fmt::Debug for PasswordRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PasswordRequest")
            .field("password", &"<redacted>")
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MnemonicPreviewResponse {
    pub words: Vec<String>,
}

impl fmt::Debug for MnemonicPreviewResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MnemonicPreviewResponse")
            .field(
                "words",
                &format_args!("<redacted; {} words>", self.words.len()),
            )
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MnemonicConfirmation {
    pub index: u8,
    pub word: String,
}

impl fmt::Debug for MnemonicConfirmation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MnemonicConfirmation")
            .field("index", &self.index)
            .field("word", &"<redacted>")
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultCommitRequest {
    pub password: String,
    pub confirm: Vec<MnemonicConfirmation>,
}

impl fmt::Debug for VaultCommitRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultCommitRequest")
            .field("password", &"<redacted>")
            .field(
                "confirm",
                &format_args!("<redacted; {} entries>", self.confirm.len()),
            )
            .finish()
    }
}

/// Returned by `vault_commit` and `vault_import`.
///
/// The address is safe to show to the user but must not appear in full in
/// logs; `Debug` reports only its length.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultAddressResponse {
    pub address: String,
}

impl fmt::Debug for VaultAddressResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultAddressResponse")
            .field(
                "address",
                &format_args!("<redacted; {} chars>", self.address.chars().count()),
            )
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultImportRequest {
    pub words: Vec<String>,
    pub password: String,
}

impl fmt::Debug for VaultImportRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultImportRequest")
            .field(
                "words",
                &format_args!("<redacted; {} words>", self.words.len()),
            )
            .field("password", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultLockRequest {
    pub reason: VaultLockReason,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangePasswordRequest {
    pub old_password: String,
    pub new_password: String,
}

impl fmt::Debug for VaultChangePasswordRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultChangePasswordRequest")
            .field("old_password", &"<redacted>")
            .field("new_password", &"<redacted>")
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultEnableDuressRequest {
    pub password: String,
    pub duress_password: String,
}

impl fmt::Debug for VaultEnableDuressRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultEnableDuressRequest")
            .field("password", &"<redacted>")
            .field("duress_password", &"<redacted>")
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportMnemonicResponse {
    pub words: Vec<String>,
}

impl fmt::Debug for VaultExportMnemonicResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultExportMnemonicResponse")
            .field(
                "words",
                &format_args!("<redacted; {} words>", self.words.len()),
            )
            .finish()
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultExportWalletKeyResponse {
    pub private_key: String,
}

impl fmt::Debug for VaultExportWalletKeyResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultExportWalletKeyResponse")
            .field("private_key", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MnemonicValidationReason {
    Ok,
    WordCount,
    WordList,
    Checksum,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultValidateMnemonicRequest {
    pub words: Vec<String>,
}

impl fmt::Debug for VaultValidateMnemonicRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultValidateMnemonicRequest")
            .field(
                "words",
                &format_args!("<redacted; {} words>", self.words.len()),
            )
            .finish()
    }
}

/// Validation result only; never echoes the submitted words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultValidateMnemonicResponse {
    pub reason: MnemonicValidationReason,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_zeroize_on_drop<T: ZeroizeOnDrop>() {}

    #[test]
    fn secret_dtos_are_zeroize_on_drop() {
        assert_zeroize_on_drop::<PasswordRequest>();
        assert_zeroize_on_drop::<MnemonicPreviewResponse>();
        assert_zeroize_on_drop::<MnemonicConfirmation>();
        assert_zeroize_on_drop::<VaultCommitRequest>();
        assert_zeroize_on_drop::<VaultImportRequest>();
        assert_zeroize_on_drop::<VaultValidateMnemonicRequest>();
        assert_zeroize_on_drop::<VaultChangePasswordRequest>();
        assert_zeroize_on_drop::<VaultEnableDuressRequest>();
        assert_zeroize_on_drop::<VaultExportMnemonicResponse>();
        assert_zeroize_on_drop::<VaultExportWalletKeyResponse>();
    }

    #[test]
    fn debug_output_never_contains_secrets() {
        let cases = [
            format!(
                "{:?}",
                PasswordRequest {
                    password: "hunter2".into()
                }
            ),
            format!(
                "{:?}",
                MnemonicPreviewResponse {
                    words: vec!["abandon".into(), "ability".into()],
                }
            ),
            format!(
                "{:?}",
                MnemonicConfirmation {
                    index: 0,
                    word: "abandon".into(),
                }
            ),
            format!(
                "{:?}",
                VaultCommitRequest {
                    password: "hunter2".into(),
                    confirm: vec![MnemonicConfirmation {
                        index: 1,
                        word: "ability".into(),
                    }],
                }
            ),
            format!(
                "{:?}",
                VaultImportRequest {
                    words: vec!["abandon".into()],
                    password: "hunter2".into(),
                }
            ),
            format!(
                "{:?}",
                VaultValidateMnemonicRequest {
                    words: vec!["abandon".into(), "ability".into()],
                }
            ),
            format!(
                "{:?}",
                VaultChangePasswordRequest {
                    old_password: "hunter2".into(),
                    new_password: "hunter3".into(),
                }
            ),
            format!(
                "{:?}",
                VaultEnableDuressRequest {
                    password: "hunter2".into(),
                    duress_password: "duress9".into(),
                }
            ),
            format!(
                "{:?}",
                VaultExportMnemonicResponse {
                    words: vec!["abandon".into(), "ability".into()],
                }
            ),
            format!(
                "{:?}",
                VaultExportWalletKeyResponse {
                    private_key: "0xdeadbeef".into(),
                }
            ),
        ];

        for output in cases {
            assert!(output.contains("<redacted"));
            for secret in [
                "hunter2",
                "hunter3",
                "duress9",
                "abandon",
                "ability",
                "0xdeadbeef",
            ] {
                assert!(!output.contains(secret), "leaked {secret}: {output}");
            }
        }
    }

    #[test]
    fn mnemonic_validation_uses_camel_case_and_never_echoes_words() {
        use serde_json::json;

        let request = VaultValidateMnemonicRequest {
            words: vec!["abandon".into(), "ability".into()],
        };
        let request_value = serde_json::to_value(&request).unwrap();
        assert_eq!(request_value, json!({ "words": ["abandon", "ability"] }));

        let output = format!("{request:?}");
        assert!(output.contains("<redacted"));
        assert!(!output.contains("abandon"));
        assert!(!output.contains("ability"));

        for (reason, expected) in [
            (MnemonicValidationReason::Ok, json!("ok")),
            (MnemonicValidationReason::WordCount, json!("wordCount")),
            (MnemonicValidationReason::WordList, json!("wordList")),
            (MnemonicValidationReason::Checksum, json!("checksum")),
        ] {
            let response = VaultValidateMnemonicResponse { reason };
            let value = serde_json::to_value(response).unwrap();
            assert_eq!(value, json!({ "reason": expected }));
            assert!(!value.to_string().contains("abandon"));
        }
    }

    #[test]
    fn zeroize_clears_secret_fields() {
        let mut request = VaultImportRequest {
            words: vec!["abandon".into(), "ability".into()],
            password: "hunter2".into(),
        };
        request.zeroize();
        assert!(request.words.is_empty());
        assert!(request.password.is_empty());
    }

    #[test]
    fn address_debug_never_prints_the_full_value() {
        let response = VaultAddressResponse {
            address: "keel1qxysecretaddress".into(),
        };
        let output = format!("{response:?}");
        assert!(output.contains("<redacted"));
        assert!(!output.contains("keel1qxysecretaddress"));
    }
}
