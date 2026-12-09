export const COMMANDS = {
  coreInit: "core_init",

  vaultStatus: "vault_status",
  vaultPreviewMnemonic: "vault_preview_mnemonic",
  vaultCommit: "vault_commit",
  vaultCancelPreview: "vault_cancel_preview",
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

  settingsGet: "settings_get",
  settingsUpdate: "settings_update",

  mediaUpload: "media_upload",
  mediaDownload: "media_download",
  mediaAck: "media_ack",
  mediaCancel: "media_cancel",
} as const;

export type CommandName = (typeof COMMANDS)[keyof typeof COMMANDS];
