export const COMMANDS = {
  coreInit: "core_init",
  addressValidate: "address_validate",

  vaultStatus: "vault_status",
  vaultPreviewMnemonic: "vault_preview_mnemonic",
  vaultCommit: "vault_commit",
  vaultCancelPreview: "vault_cancel_preview",
  vaultSecretPreviewBegin: "vault_secret_preview_begin",
  vaultSecretPreviewEnd: "vault_secret_preview_end",
  vaultImport: "vault_import",
  vaultValidateMnemonic: "vault_validate_mnemonic",
  vaultUnlock: "vault_unlock",
  vaultUnlockBiometric: "vault_unlock_biometric",
  vaultLock: "vault_lock",
  vaultEnableBiometric: "vault_enable_biometric",
  vaultDisableBiometric: "vault_disable_biometric",
  vaultChangePassword: "vault_change_password",
  vaultEnableDuress: "vault_enable_duress",
  vaultDisableDuress: "vault_disable_duress",
  vaultExportMnemonic: "vault_export_mnemonic",
  vaultExportWalletKey: "vault_export_wallet_key",

  pushStatus: "push_status",
  pushSetEnabled: "push_set_enabled",

  networkEnable: "network_enable",

  settingsGet: "settings_get",
  settingsUpdate: "settings_update",

  termsStatus: "terms_status",
  termsAccept: "terms_accept",

  membershipStatus: "membership_status",
  membershipAppAccountToken: "membership_app_account_token",
  membershipSubmitAppstore: "membership_submit_appstore",

  cacheStatsGet: "cache_stats_get",
  cacheClear: "cache_clear",

  sessionStatus: "session_status",
  sessionLogin: "session_login",
  sessionLogout: "session_logout",

  conversationList: "conversation_list",
  messageList: "message_list",
  messagePeerGet: "message_peer_get",
  messageSend: "message_send",
  messageRetry: "message_retry",
  messageAck: "message_ack",
  conversationMarkRead: "conversation_mark_read",
  conversationPinSet: "conversation_pin_set",
  conversationFoldSet: "conversation_fold_set",
  conversationMarkedUnreadSet: "conversation_marked_unread_set",
  conversationLocalDelete: "conversation_local_delete",
  syncPull: "sync_pull",

  requestList: "request_list",
  requestAccept: "request_accept",
  requestReject: "request_reject",

  blockAdd: "block_add",
  blockRemove: "block_remove",
  blockList: "block_list",

  relationsSync: "relations_sync",

  profileGet: "profile_get",
  profileSet: "profile_set",
  peerProfileGet: "peer_profile_get",
  contactNoteSet: "contact_note_set",

  directoryLookup: "directory_lookup",

  mediaUpload: "media_upload",
  mediaDownload: "media_download",
  mediaAck: "media_ack",
  mediaCancel: "media_cancel",

  reportSubmit: "report_submit",

  accountDelete: "account_delete",
  accountDeleteStatus: "account_delete_status",
  accountDeleteUnlock: "account_delete_unlock",
} as const;

export type CommandName = (typeof COMMANDS)[keyof typeof COMMANDS];
