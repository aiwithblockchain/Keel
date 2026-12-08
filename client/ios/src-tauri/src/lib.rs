mod commands;
mod core;
mod error;
mod session_env;
mod storage;

use keel_platform::{PlatformError, PlatformErrorCode};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // Resolve the data directory once. If it cannot be resolved or its
            // directories cannot be created, keep the failure in the state so
            // every command fails closed with INTERNAL instead of panicking.
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|_| PlatformError::new(PlatformErrorCode::Internal))
                .and_then(|dir| {
                    storage::ensure_data_dir(&dir)?;
                    storage::ensure_secure_dir(&dir)?;
                    Ok(dir)
                });
            app.manage(core::CoreState::new(data_dir));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::core_init,
            commands::vault_preview_mnemonic,
            commands::vault_cancel_preview,
            commands::vault_validate_mnemonic,
            commands::vault_commit,
            commands::vault_import,
            commands::vault_status,
            commands::vault_unlock,
            commands::vault_lock,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
