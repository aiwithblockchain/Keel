use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::vault::{
    MnemonicConfirmation, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultExportWalletKeyResponse, VaultImportRequest, VaultLockReason,
    VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use tauri::State;

use crate::core::CoreState;

#[tauri::command(rename_all = "camelCase")]
pub async fn core_init(
    state: State<'_, CoreState>,
    locale: String,
    app_version: String,
) -> Result<CoreInitResponse, CommandError> {
    state.init(locale, app_version).await
}

#[tauri::command]
pub fn vault_preview_mnemonic(
    state: State<'_, CoreState>,
) -> Result<MnemonicPreviewResponse, CommandError> {
    state.preview_mnemonic()
}

#[tauri::command]
pub fn vault_cancel_preview(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state.cancel_preview()
}

#[tauri::command]
pub fn vault_validate_mnemonic(
    state: State<'_, CoreState>,
    words: Vec<String>,
) -> Result<VaultValidateMnemonicResponse, CommandError> {
    state.validate_mnemonic(VaultValidateMnemonicRequest { words })
}

#[tauri::command]
pub async fn vault_commit(
    state: State<'_, CoreState>,
    password: String,
    confirm: Vec<MnemonicConfirmation>,
) -> Result<VaultAddressResponse, CommandError> {
    state.commit(VaultCommitRequest { password, confirm }).await
}

#[tauri::command]
pub async fn vault_import(
    state: State<'_, CoreState>,
    words: Vec<String>,
    password: String,
) -> Result<VaultAddressResponse, CommandError> {
    state.import(VaultImportRequest { words, password }).await
}

#[tauri::command]
pub async fn vault_status(state: State<'_, CoreState>) -> Result<VaultStatus, CommandError> {
    state.status().await
}

#[tauri::command]
pub async fn vault_unlock(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultStatus, CommandError> {
    state.unlock(password).await
}

#[tauri::command]
pub async fn vault_lock(
    state: State<'_, CoreState>,
    reason: VaultLockReason,
) -> Result<VaultStatus, CommandError> {
    state.lock(reason).await
}

#[tauri::command]
pub async fn vault_change_password(
    state: State<'_, CoreState>,
    request: VaultChangePasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.change_password(request).await
}

#[tauri::command]
pub async fn vault_enable_duress(
    state: State<'_, CoreState>,
    request: VaultEnableDuressRequest,
) -> Result<VaultStatus, CommandError> {
    state.enable_duress(request).await
}

#[tauri::command]
pub async fn vault_disable_duress(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.disable_duress(request).await
}

#[tauri::command]
pub async fn vault_export_mnemonic(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportMnemonicResponse, CommandError> {
    state.export_mnemonic(password).await
}

#[tauri::command]
pub async fn vault_export_wallet_key(
    state: State<'_, CoreState>,
    password: String,
) -> Result<VaultExportWalletKeyResponse, CommandError> {
    state.export_wallet_key(password).await
}

#[tauri::command]
pub async fn vault_enable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.enable_biometric(request).await
}

#[tauri::command]
pub async fn vault_disable_biometric(
    state: State<'_, CoreState>,
    request: PasswordRequest,
) -> Result<VaultStatus, CommandError> {
    state.disable_biometric(request).await
}

#[tauri::command]
pub async fn vault_unlock_biometric(
    state: State<'_, CoreState>,
) -> Result<VaultStatus, CommandError> {
    state.unlock_biometric().await
}
