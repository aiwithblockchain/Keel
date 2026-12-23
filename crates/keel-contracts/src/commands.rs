pub const CORE_INIT: &str = "core_init";

pub const ADDRESS_VALIDATE: &str = "address_validate";

pub const VAULT_STATUS: &str = "vault_status";
pub const VAULT_PREVIEW_MNEMONIC: &str = "vault_preview_mnemonic";
pub const VAULT_COMMIT: &str = "vault_commit";
pub const VAULT_CANCEL_PREVIEW: &str = "vault_cancel_preview";
pub const VAULT_SECRET_PREVIEW_BEGIN: &str = "vault_secret_preview_begin";
pub const VAULT_SECRET_PREVIEW_END: &str = "vault_secret_preview_end";
pub const VAULT_IMPORT: &str = "vault_import";
pub const VAULT_VALIDATE_MNEMONIC: &str = "vault_validate_mnemonic";
pub const VAULT_UNLOCK: &str = "vault_unlock";
pub const VAULT_UNLOCK_BIOMETRIC: &str = "vault_unlock_biometric";
pub const VAULT_LOCK: &str = "vault_lock";
pub const VAULT_ENABLE_BIOMETRIC: &str = "vault_enable_biometric";
pub const VAULT_DISABLE_BIOMETRIC: &str = "vault_disable_biometric";
pub const VAULT_CHANGE_PASSWORD: &str = "vault_change_password";
pub const VAULT_ENABLE_DURESS: &str = "vault_enable_duress";
pub const VAULT_DISABLE_DURESS: &str = "vault_disable_duress";
pub const VAULT_EXPORT_MNEMONIC: &str = "vault_export_mnemonic";
pub const VAULT_EXPORT_WALLET_KEY: &str = "vault_export_wallet_key";

pub const PUSH_STATUS: &str = "push_status";
pub const PUSH_SET_ENABLED: &str = "push_set_enabled";

pub const NETWORK_ENABLE: &str = "network_enable";

pub const SETTINGS_GET: &str = "settings_get";
pub const SETTINGS_UPDATE: &str = "settings_update";

pub const TERMS_STATUS: &str = "terms_status";
pub const TERMS_ACCEPT: &str = "terms_accept";

pub const MEMBERSHIP_STATUS: &str = "membership_status";
pub const MEMBERSHIP_APP_ACCOUNT_TOKEN: &str = "membership_app_account_token";
pub const MEMBERSHIP_SUBMIT_APPSTORE: &str = "membership_submit_appstore";

pub const CACHE_STATS_GET: &str = "cache_stats_get";
pub const CACHE_CLEAR: &str = "cache_clear";

pub const SESSION_STATUS: &str = "session_status";
pub const SESSION_LOGIN: &str = "session_login";
pub const SESSION_LOGOUT: &str = "session_logout";

pub const CONVERSATION_LIST: &str = "conversation_list";
pub const MESSAGE_LIST: &str = "message_list";
pub const MESSAGE_PEER_GET: &str = "message_peer_get";
pub const MESSAGE_SEND: &str = "message_send";
pub const MESSAGE_RETRY: &str = "message_retry";
pub const MESSAGE_ACK: &str = "message_ack";
pub const CONVERSATION_MARK_READ: &str = "conversation_mark_read";
pub const CONVERSATION_PIN_SET: &str = "conversation_pin_set";
pub const CONVERSATION_FOLD_SET: &str = "conversation_fold_set";
pub const CONVERSATION_MARKED_UNREAD_SET: &str = "conversation_marked_unread_set";
pub const CONVERSATION_LOCAL_DELETE: &str = "conversation_local_delete";
pub const SYNC_PULL: &str = "sync_pull";

pub const REQUEST_LIST: &str = "request_list";
pub const REQUEST_ACCEPT: &str = "request_accept";
pub const REQUEST_REJECT: &str = "request_reject";

pub const BLOCK_ADD: &str = "block_add";
pub const BLOCK_REMOVE: &str = "block_remove";
pub const BLOCK_LIST: &str = "block_list";

pub const RELATIONS_SYNC: &str = "relations_sync";

pub const PROFILE_GET: &str = "profile_get";
pub const PROFILE_SET: &str = "profile_set";
pub const PEER_PROFILE_GET: &str = "peer_profile_get";
pub const CONTACT_NOTE_SET: &str = "contact_note_set";

pub const DIRECTORY_LOOKUP: &str = "directory_lookup";

pub const MEDIA_UPLOAD: &str = "media_upload";
pub const MEDIA_DOWNLOAD: &str = "media_download";
pub const MEDIA_ACK: &str = "media_ack";
pub const MEDIA_CANCEL: &str = "media_cancel";

pub const REPORT_SUBMIT: &str = "report_submit";

pub const ACCOUNT_DELETE: &str = "account_delete";
pub const ACCOUNT_DELETE_STATUS: &str = "account_delete_status";
pub const ACCOUNT_DELETE_UNLOCK: &str = "account_delete_unlock";

pub const COMMANDS: [&str; 67] = [
    CORE_INIT,
    ADDRESS_VALIDATE,
    VAULT_STATUS,
    VAULT_PREVIEW_MNEMONIC,
    VAULT_COMMIT,
    VAULT_CANCEL_PREVIEW,
    VAULT_SECRET_PREVIEW_BEGIN,
    VAULT_SECRET_PREVIEW_END,
    VAULT_IMPORT,
    VAULT_VALIDATE_MNEMONIC,
    VAULT_UNLOCK,
    VAULT_UNLOCK_BIOMETRIC,
    VAULT_LOCK,
    VAULT_ENABLE_BIOMETRIC,
    VAULT_DISABLE_BIOMETRIC,
    VAULT_CHANGE_PASSWORD,
    VAULT_ENABLE_DURESS,
    VAULT_DISABLE_DURESS,
    VAULT_EXPORT_MNEMONIC,
    VAULT_EXPORT_WALLET_KEY,
    PUSH_STATUS,
    PUSH_SET_ENABLED,
    NETWORK_ENABLE,
    SETTINGS_GET,
    SETTINGS_UPDATE,
    TERMS_STATUS,
    TERMS_ACCEPT,
    MEMBERSHIP_STATUS,
    MEMBERSHIP_APP_ACCOUNT_TOKEN,
    MEMBERSHIP_SUBMIT_APPSTORE,
    CACHE_STATS_GET,
    CACHE_CLEAR,
    SESSION_STATUS,
    SESSION_LOGIN,
    SESSION_LOGOUT,
    CONVERSATION_LIST,
    MESSAGE_LIST,
    MESSAGE_PEER_GET,
    MESSAGE_SEND,
    MESSAGE_RETRY,
    MESSAGE_ACK,
    CONVERSATION_MARK_READ,
    CONVERSATION_PIN_SET,
    CONVERSATION_FOLD_SET,
    CONVERSATION_MARKED_UNREAD_SET,
    CONVERSATION_LOCAL_DELETE,
    SYNC_PULL,
    REQUEST_LIST,
    REQUEST_ACCEPT,
    REQUEST_REJECT,
    BLOCK_ADD,
    BLOCK_REMOVE,
    BLOCK_LIST,
    RELATIONS_SYNC,
    PROFILE_GET,
    PROFILE_SET,
    PEER_PROFILE_GET,
    CONTACT_NOTE_SET,
    DIRECTORY_LOOKUP,
    MEDIA_UPLOAD,
    MEDIA_DOWNLOAD,
    MEDIA_ACK,
    MEDIA_CANCEL,
    REPORT_SUBMIT,
    ACCOUNT_DELETE,
    ACCOUNT_DELETE_STATUS,
    ACCOUNT_DELETE_UNLOCK,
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
