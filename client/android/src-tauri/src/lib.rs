mod cache;
mod clipboard_image;
mod clock;
mod commands;
mod core;
mod error;
#[cfg(any(target_os = "android", test))]
mod lifecycle_queue;
mod log;
mod media;
mod platform;
mod scanner;
mod voice_route;

use std::sync::Arc;

use keel_platform::AppLifecycle;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Every reqwest HTTPS client shares rustls-platform-verifier, which needs
    // the JVM/context before its first use. A failure keeps TLS closed; the
    // messaging service refuses https base URLs instead of panicking later.
    #[cfg(target_os = "android")]
    if let Err(detail) = platform::android::tls::init_rustls_platform_verifier() {
        // Never route this through the ndk-context logger: the usual failure
        // is the missing context itself. Rust's Android stderr goes to logcat
        // without touching JNI, so this path cannot panic again.
        eprintln!("keel: rustls platform verifier init failed: {detail}");
    }
    let builder = tauri::Builder::default()
        .on_page_load(|webview, payload| {
            // The Activity swallows back while a recreate/restore reloads the
            // WebView; release it once the page is up.
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                platform::release_back_guard();
                // A fresh page missed earlier AppState signals; replay the
                // authoritative state through the same internal events.
                if let Some(state) = webview.app_handle().try_state::<core::CoreState>() {
                    state.replay_app_state();
                }
            }
        })
        .setup(|app| {
            let platform = Arc::new(platform::AndroidPlatform::new());
            // One storage fence per data directory, created before the core so
            // the startup residual sweep and every later service build share
            // the same epoch and latch (design v7 §5.1).
            let gate = core::CoreState::new_storage_gate(&platform);
            let state = core::CoreState::new(platform.clone(), gate);
            state.attach_app(app.handle().clone());
            #[cfg(target_os = "android")]
            {
                // A cold start can resume the Activity before Rust reaches
                // setup; the bridge buffers that early signal and drains it
                // here in order. If nothing arrived early, ask Kotlin to
                // replay the authoritative foreground state on the main
                // thread as a fail-closed catch-up.
                let had_early_lifecycle =
                    platform::android::bridge::set_lifecycle_state(state.clone());
                if !had_early_lifecycle {
                    // Failure keeps AppState fail-closed background; later
                    // real lifecycle callbacks still deliver once registered.
                    let _ = platform::android::bridge::request_initial_lifecycle_replay();
                }
                // Register native push callbacks and drain any early FCM
                // token-refresh/click signals (cold start wake stays buffered
                // in core until the first core_init).
                platform::android::bridge::attach_push(state.clone());
            }
            scanner::attach(app.handle().clone());
            voice_route::attach(app.handle().clone());
            // A previous account erase may have died after the keystore went
            // but before the database, media or settings did. Clear that
            // whitelisted residue before the first paint, under the same gate.
            state.cleanup_residual_account_data();
            // Drafts from a killed process can never be sent. The sweep runs
            // synchronously here — before commands or the WebView exist — on
            // the storage write side (design §5.5); the rest of the startup
            // cache maintenance stays async below.
            state.cleanup_drafts_on_startup();
            platform.set_sink(Some(state.lifecycle_bridge()));
            platform.dispatch(keel_platform::LifecycleEvent::ProcessStarted);
            app.manage(state.clone());
            // Startup cache sweep and WorkManager arming run off the main
            // thread; neither needs an unlocked vault (design §6.1).
            state.spawn_startup_tasks();
            Ok(())
        });

    // Release builds must not carry the debug clock command at all, so the
    // command list is chosen at compile time rather than filtered by cfg
    // inside `generate_handler!`.
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::core_init,
        commands::app_state_replay,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::vault_secret_preview_begin,
        commands::vault_secret_preview_end,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::clipboard_write_image,
        commands::clipboard_mark,
        commands::clipboard_clear_if_unchanged,
        commands::permission_get,
        commands::permission_request,
        commands::scan_capabilities,
        commands::scan_start,
        commands::scan_stop,
        commands::scan_torch,
        commands::voice_route_capabilities,
        commands::voice_route_set,
        commands::voice_route_proximity,
        commands::voice_route_release,
        commands::open_app_settings,
        commands::save_image,
        commands::media_pick_image,
        commands::media_pick_images,
        commands::media_library_albums,
        commands::media_library_list,
        commands::media_library_preview,
        commands::media_library_import,
        commands::media_image_to_jpeg,
        commands::media_record_start,
        commands::media_record_stop,
        commands::media_record_cancel,
        commands::media_cleanup_temp,
        commands::media_upload,
        commands::media_download,
        commands::media_ack,
        commands::media_cancel,
        commands::network_enable,
        commands::network_probe,
        commands::session_status,
        commands::session_login,
        commands::session_logout,
        commands::account_delete,
        commands::account_delete_unlock,
        commands::account_delete_status,
        commands::membership_status,
        commands::membership_app_account_token,
        commands::membership_submit_appstore,
        commands::cache_stats_get,
        commands::cache_clear,
        commands::settings_get,
        commands::settings_update,
        commands::directory_lookup,
        commands::address_validate,
        commands::message_send,
        commands::message_retry,
        commands::message_ack,
        commands::message_list,
        commands::message_reveal,
        commands::message_peer_get,
        commands::conversation_list,
        commands::conversation_mark_read,
        commands::conversation_pin_set,
        commands::conversation_fold_set,
        commands::conversation_marked_unread_set,
        commands::conversation_local_delete,
        commands::report_submit,
        commands::sync_pull,
        commands::request_list,
        commands::request_accept,
        commands::request_reject,
        commands::block_add,
        commands::block_remove,
        commands::block_list,
        commands::profile_get,
        commands::profile_set,
        commands::peer_profile_get,
        commands::contact_note_set,
        commands::relations_sync,
        commands::open_external,
        commands::terms_status,
        commands::terms_accept,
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
        commands::app_state_replay,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::vault_secret_preview_begin,
        commands::vault_secret_preview_end,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::clipboard_write_image,
        commands::clipboard_mark,
        commands::clipboard_clear_if_unchanged,
        commands::permission_get,
        commands::permission_request,
        commands::scan_capabilities,
        commands::scan_start,
        commands::scan_stop,
        commands::scan_torch,
        commands::voice_route_capabilities,
        commands::voice_route_set,
        commands::voice_route_proximity,
        commands::voice_route_release,
        commands::open_app_settings,
        commands::save_image,
        commands::media_pick_image,
        commands::media_pick_images,
        commands::media_library_albums,
        commands::media_library_list,
        commands::media_library_preview,
        commands::media_library_import,
        commands::media_image_to_jpeg,
        commands::media_record_start,
        commands::media_record_stop,
        commands::media_record_cancel,
        commands::media_cleanup_temp,
        commands::media_upload,
        commands::media_download,
        commands::media_ack,
        commands::media_cancel,
        commands::network_enable,
        commands::network_probe,
        commands::session_status,
        commands::session_login,
        commands::session_logout,
        commands::account_delete,
        commands::account_delete_unlock,
        commands::account_delete_status,
        commands::membership_status,
        commands::membership_app_account_token,
        commands::membership_submit_appstore,
        commands::cache_stats_get,
        commands::cache_clear,
        commands::settings_get,
        commands::settings_update,
        commands::directory_lookup,
        commands::address_validate,
        commands::message_send,
        commands::message_retry,
        commands::message_ack,
        commands::message_list,
        commands::message_reveal,
        commands::message_peer_get,
        commands::conversation_list,
        commands::conversation_mark_read,
        commands::conversation_pin_set,
        commands::conversation_fold_set,
        commands::conversation_marked_unread_set,
        commands::conversation_local_delete,
        commands::report_submit,
        commands::sync_pull,
        commands::request_list,
        commands::request_accept,
        commands::request_reject,
        commands::block_add,
        commands::block_remove,
        commands::block_list,
        commands::profile_get,
        commands::profile_set,
        commands::peer_profile_get,
        commands::contact_note_set,
        commands::relations_sync,
        commands::open_external,
        commands::terms_status,
        commands::terms_accept,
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
