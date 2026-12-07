use keel_contracts::core::CoreInitResponse;
use keel_contracts::error::CommandError;
use keel_contracts::push::PushState;
use keel_contracts::vault::{VaultLockReason, VaultStatus};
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
