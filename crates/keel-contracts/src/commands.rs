pub const CORE_INIT: &str = "core_init";

pub const VAULT_STATUS: &str = "vault_status";
pub const VAULT_PREVIEW_MNEMONIC: &str = "vault_preview_mnemonic";
pub const VAULT_COMMIT: &str = "vault_commit";
pub const VAULT_CANCEL_PREVIEW: &str = "vault_cancel_preview";
pub const VAULT_IMPORT: &str = "vault_import";
pub const VAULT_UNLOCK: &str = "vault_unlock";
pub const VAULT_UNLOCK_BIOMETRIC: &str = "vault_unlock_biometric";
pub const VAULT_LOCK: &str = "vault_lock";
pub const VAULT_ENABLE_BIOMETRIC: &str = "vault_enable_biometric";
pub const VAULT_DISABLE_BIOMETRIC: &str = "vault_disable_biometric";
pub const VAULT_CHANGE_PASSWORD: &str = "vault_change_password";
pub const VAULT_ENABLE_DURESS: &str = "vault_enable_duress";
pub const VAULT_SET_PATTERN: &str = "vault_set_pattern";
pub const VAULT_VERIFY_PATTERN: &str = "vault_verify_pattern";
pub const VAULT_CLEAR_PATTERN: &str = "vault_clear_pattern";
pub const VAULT_EXPORT_MNEMONIC: &str = "vault_export_mnemonic";
pub const VAULT_EXPORT_WALLET_KEY: &str = "vault_export_wallet_key";

pub const PUSH_STATUS: &str = "push_status";
pub const PUSH_SET_ENABLED: &str = "push_set_enabled";

pub const SETTINGS_GET: &str = "settings_get";
pub const SETTINGS_UPDATE: &str = "settings_update";

pub const COMMANDS: [&str; 22] = [
    CORE_INIT,
    VAULT_STATUS,
    VAULT_PREVIEW_MNEMONIC,
    VAULT_COMMIT,
    VAULT_CANCEL_PREVIEW,
    VAULT_IMPORT,
    VAULT_UNLOCK,
    VAULT_UNLOCK_BIOMETRIC,
    VAULT_LOCK,
    VAULT_ENABLE_BIOMETRIC,
    VAULT_DISABLE_BIOMETRIC,
    VAULT_CHANGE_PASSWORD,
    VAULT_ENABLE_DURESS,
    VAULT_SET_PATTERN,
    VAULT_VERIFY_PATTERN,
    VAULT_CLEAR_PATTERN,
    VAULT_EXPORT_MNEMONIC,
    VAULT_EXPORT_WALLET_KEY,
    PUSH_STATUS,
    PUSH_SET_ENABLED,
    SETTINGS_GET,
    SETTINGS_UPDATE,
];

#[cfg(test)]
mod tests {
    use super::COMMANDS;

    #[test]
    fn command_names_are_unique_and_snake_case() {
        let mut sorted = COMMANDS.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), COMMANDS.len());

        for name in COMMANDS {
            assert!(
                name.bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'),
                "not snake_case: {name}"
            );
        }
    }
}
