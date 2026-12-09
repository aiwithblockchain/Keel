use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::messaging::NetworkEnableResponse;
use keel_contracts::push::PushState;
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
    state.cancel_preview();
    Ok(())
}

#[tauri::command]
pub fn clipboard_clear(state: State<'_, CoreState>) -> Result<(), CommandError> {
    state
        .platform()
        .clear_clipboard()
        .map_err(|_| crate::error::internal())
}

/// Reads the system clipboard for the import screen's Paste button. The UI
/// calls this only on an explicit click; null means "nothing usable".
#[tauri::command]
pub fn clipboard_read_text(state: State<'_, CoreState>) -> Result<Option<String>, CommandError> {
    state
        .platform()
        .read_clipboard_text()
        .map_err(|_| crate::error::internal())
}

/// Reads OS permission state without prompting. Returns a flat tuple because
/// this crate has no direct serde dependency; the TS adapter rebuilds the
/// contracts `PermissionState` object from it.
#[tauri::command]
pub fn permission_get(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    Ok(state.platform().permission_state(&kind).into_tuple())
}

#[tauri::command]
pub async fn permission_request(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    let platform = state.platform().clone();
    tauri::async_runtime::spawn_blocking(move || platform.request_permission(&kind))
        .await
        .map_err(|_| crate::error::internal())?
        .map(crate::platform::PermissionInfo::into_tuple)
        .map_err(|_| crate::error::internal())
}

#[tauri::command]
pub fn open_app_settings(
    state: State<'_, CoreState>,
    target: Option<String>,
) -> Result<bool, CommandError> {
    let notifications = target.as_deref() == Some("notifications");
    state
        .platform()
        .open_app_settings(notifications)
        .map_err(|_| crate::error::internal())
}

#[tauri::command]
pub async fn network_enable(
    state: State<'_, CoreState>,
) -> Result<NetworkEnableResponse, CommandError> {
    state.network_enable().await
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

#[tauri::command]
pub async fn push_status(state: State<'_, CoreState>) -> Result<PushState, CommandError> {
    Ok(state.push_state())
}

#[tauri::command]
pub async fn push_set_enabled(
    state: State<'_, CoreState>,
    enabled: bool,
) -> Result<PushState, CommandError> {
    state.set_push_enabled(enabled).await
}

/// Debug-only: shifts the lifecycle clock used for resume decisions so a
/// 1-hour background can be simulated. Never registered in release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn debug_advance_clock(state: State<'_, CoreState>, ms: i64) -> Result<(), CommandError> {
    state.advance_debug_clock(ms);
    Ok(())
}
