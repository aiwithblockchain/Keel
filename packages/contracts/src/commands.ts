export const COMMANDS = {
  coreInit: "core_init",

  vaultStatus: "vault_status",
  vaultPreviewMnemonic: "vault_preview_mnemonic",
  vaultCommit: "vault_commit",
  vaultCancelPreview: "vault_cancel_preview",
  vaultImport: "vault_import",
  vaultUnlock: "vault_unlock",
  vaultUnlockBiometric: "vault_unlock_biometric",
  vaultLock: "vault_lock",
  vaultEnableBiometric: "vault_enable_biometric",
  vaultDisableBiometric: "vault_disable_biometric",
  vaultChangePassword: "vault_change_password",
  vaultEnableDuress: "vault_enable_duress",
  vaultSetPattern: "vault_set_pattern",
  vaultVerifyPattern: "vault_verify_pattern",
  vaultClearPattern: "vault_clear_pattern",
  vaultExportMnemonic: "vault_export_mnemonic",
  vaultExportWalletKey: "vault_export_wallet_key",

  pushStatus: "push_status",
  pushSetEnabled: "push_set_enabled",

  settingsGet: "settings_get",
  settingsUpdate: "settings_update",
} as const;

export type CommandName = (typeof COMMANDS)[keyof typeof COMMANDS];
