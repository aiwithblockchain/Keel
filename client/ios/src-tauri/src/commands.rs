use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::messaging::NetworkEnableResponse;
use keel_contracts::vault::{
    MnemonicConfirmation, MnemonicPreviewResponse, PasswordRequest, VaultAddressResponse,
    VaultChangePasswordRequest, VaultCommitRequest, VaultEnableDuressRequest,
    VaultExportMnemonicResponse, VaultExportWalletKeyResponse, VaultImportRequest, VaultLockReason,
    VaultStatus, VaultValidateMnemonicRequest, VaultValidateMnemonicResponse,
};
use tauri::State;

use crate::core::CoreState;
use crate::permissions;

#[tauri::command(rename_all = "camelCase")]
pub async fn core_init(
    state: State<'_, CoreState>,
    locale: String,
    app_version: String,
) -> Result<CoreInitResponse, CommandError> {
    state.init(locale, app_version).await
}

#[tauri::command]
pub async fn network_enable(
    state: State<'_, CoreState>,
) -> Result<NetworkEnableResponse, CommandError> {
    // The gate check takes the vault lock (keystore load on a cold call), so
    // keep it off the async runtime like the other blocking commands.
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.network_enable())
        .await
        .map_err(|_| crate::error::internal())?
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

/// Reads OS permission state without prompting. Returns a flat tuple matching
/// the Android shell; the TS adapter rebuilds the contract object.
#[tauri::command]
pub async fn permission_get(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    let biometric = state.permission_biometric();
    tauri::async_runtime::spawn_blocking(move || {
        permissions::get_permission(&kind, biometric).into_tuple()
    })
    .await
    .map_err(|_| crate::error::internal())
}

/// Prompts for the kinds that can ask (notifications only); every other kind
/// returns its read-only state.
#[tauri::command]
pub async fn permission_request(
    state: State<'_, CoreState>,
    kind: String,
) -> Result<(String, String, bool, bool), CommandError> {
    let biometric = state.permission_biometric();
    tauri::async_runtime::spawn_blocking(move || {
        permissions::request_permission(&kind, biometric).into_tuple()
    })
    .await
    .map_err(|_| crate::error::internal())
}

/// Opens the app's page in system Settings. `true` means the page opened, not
/// that the permission changed.
#[tauri::command]
pub async fn open_app_settings(target: Option<String>) -> Result<bool, CommandError> {
    tauri::async_runtime::spawn_blocking(move || permissions::open_settings(target.as_deref()))
        .await
        .map_err(|_| crate::error::internal())
}

/// Reads the system clipboard for the import screen's Paste button. The UI
/// calls this only on an explicit click; null means "nothing usable".
#[tauri::command]
pub async fn clipboard_read_text() -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(crate::clipboard::read_clipboard_text)
        .await
        .map_err(|_| crate::error::internal())
}
