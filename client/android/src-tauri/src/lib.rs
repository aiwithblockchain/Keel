mod clock;
mod commands;
mod core;
mod error;
mod platform;

use std::sync::Arc;

use keel_platform::AppLifecycle;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .on_page_load(|_webview, payload| {
            // The Activity swallows back while a recreate/restore reloads the
            // WebView; release it once the page is up.
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                platform::release_back_guard();
            }
        })
        .setup(|app| {
            let platform = Arc::new(platform::AndroidPlatform::new());
            let state = core::CoreState::new(platform.clone());
            state.attach_app(app.handle().clone());
            platform.set_sink(Some(state.lifecycle_bridge()));
            platform.dispatch(keel_platform::LifecycleEvent::ProcessStarted);
            app.manage(state);
            Ok(())
        });

    // Release builds must not carry the debug clock command at all, so the
    // command list is chosen at compile time rather than filtered by cfg
    // inside `generate_handler!`.
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::core_init,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::permission_get,
        commands::permission_request,
        commands::open_app_settings,
        commands::network_enable,
        commands::vault_validate_mnemonic,
        commands::vault_commit,
        commands::vault_import,
        commands::vault_status,
        commands::vault_unlock,
        commands::vault_lock,
        commands::vault_change_password,
        commands::vault_enable_duress,
        commands::vault_disable_duress,
        commands::vault_export_mnemonic,
        commands::vault_export_wallet_key,
        commands::vault_enable_biometric,
        commands::vault_disable_biometric,
        commands::vault_unlock_biometric,
        commands::push_status,
        commands::push_set_enabled,
        commands::debug_advance_clock,
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::core_init,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::permission_get,
        commands::permission_request,
        commands::open_app_settings,
        commands::network_enable,
        commands::vault_validate_mnemonic,
        commands::vault_commit,
        commands::vault_import,
        commands::vault_status,
        commands::vault_unlock,
        commands::vault_lock,
        commands::vault_change_password,
        commands::vault_enable_duress,
        commands::vault_disable_duress,
        commands::vault_export_mnemonic,
        commands::vault_export_wallet_key,
        commands::vault_enable_biometric,
        commands::vault_disable_biometric,
        commands::vault_unlock_biometric,
        commands::push_status,
        commands::push_set_enabled,
    ]);

    builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| platform::handle_run_event(app, &event));
}
