mod clipboard;
mod clock;
mod commands;
mod core;
mod error;
mod image_save;
mod keychain;
mod lifecycle_watch;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
mod log;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
mod media;
mod messaging;
mod native_chrome;
mod navigation_gesture;
mod network_watch;
mod permissions;
mod purchases;
mod push_bridge;
mod safe_area;
mod scanner;
mod screen_guard;
mod session_env;
mod session_invalidation;
mod storage;
mod theme;
mod voice_route;

use keel_platform::{PlatformError, PlatformErrorCode};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .setup(|app| {
            // Debug-only: the async runtime worker count follows the cores
            // available, which the media timing probe reports alongside.
            #[cfg(debug_assertions)]
            crate::log::log_line(&format!(
                "{{\"m\":\"media.prof\",\"op\":\"runtime\",\"stage\":\"startup\",\"cores\":{}}}",
                std::thread::available_parallelism()
                    .map(|cores| cores.get())
                    .unwrap_or(0)
            ));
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
            // One storage fence per data directory, created *before* the core
            // state so the startup residual cleanup and every later service
            // build share the same lock and epoch (design §5.7). A failed
            // directory resolution keeps an empty path: no storage can be
            // created anyway, so the handle is never exercised.
            let gate_dir = match &data_dir {
                Ok(dir) => dir.clone(),
                Err(_) => std::path::PathBuf::new(),
            };
            let gate = std::sync::Arc::new(keel_session::StorageGate::new(gate_dir));
            let state = crate::core::CoreState::new(data_dir, gate);
            // Attach first: an accepted account-delete erase during residual
            // cleanup also clears WebView storage when a window exists.
            state.attach_app(app.handle().clone());
            // Push bridge: wake/token signals from the native delegate into
            // the WebView/core. The token hook only spawns async work so the
            // native main-thread callback never blocks or re-enters the kernel.
            crate::push_bridge::attach(app.handle().clone());
            let push_state = state.clone();
            crate::push_bridge::set_token_refresh_hook(Some(std::sync::Arc::new(move || {
                let state = push_state.clone();
                tauri::async_runtime::spawn(async move {
                    state.on_push_token_refreshed().await;
                });
            })));
            let permission_state = state.clone();
            crate::push_bridge::set_permission_change_hook(Some(std::sync::Arc::new(move || {
                let state = permission_state.clone();
                tauri::async_runtime::spawn(async move {
                    state.on_push_permission_refreshed().await;
                });
            })));
            let wake_state = state.clone();
            crate::push_bridge::set_wake_hook(Some(std::sync::Arc::new(move || {
                let state = wake_state.clone();
                tauri::async_runtime::spawn(async move {
                    state.on_push_wake_signal();
                });
            })));
            // A previous account erase may have died after the keystore went
            // but before the database, media or settings did. Clear that
            // whitelisted residue before the first paint.
            state.cleanup_residual_account_data();
            // Snapshot the draft leftovers before the first paint so a runtime
            // draft can never be mistaken for one; the removal itself runs on
            // the background thread below and never blocks the first paint.
            state.capture_startup_orphans();
            // Snapshot shield plus capture blocking while the recovery phrase
            // is on screen. The probe only reads an atomic flag.
            let preview_state = state.clone();
            let maintenance = state.clone();
            let purchases_state = state.clone();
            app.manage(state);
            // `lifecycle_watch` owns the authoritative iOS AppState and
            // foreground/background lifecycle bridge, observing both
            // `UIApplicationWillResignActiveNotification` and
            // `UIApplicationDidBecomeActiveNotification`. Installed before the
            // screen guard so a due hold is armed inside the same
            // notification; the hold shows the cover itself, so the order is
            // a preference and not a correctness requirement.
            lifecycle_watch::install(app.handle().clone());
            // Network path changes invalidate idle keep-alive sockets; drop the
            // cached HTTP pools so the next request connects on the new path.
            network_watch::install(app.handle().clone());
            // Scan events go to the WebView through this sink; attaching here
            // keeps the camera-session module free of Tauri state lookups.
            scanner::attach(app.handle().clone());
            // Start the StoreKit Transaction.updates listener early so pending
            // approvals are observed even before the paywall opens.
            purchases::install(purchases_state);
            // Voice output routing keeps observing external devices while the
            // UI is subscribed; audio session work and proximity events are
            // all dispatched to the main thread inside the module.
            voice_route::attach(app.handle().clone());
            crate::screen_guard::install(std::sync::Arc::new(move || {
                preview_state.is_previewing()
            }));
            tauri::async_runtime::spawn_blocking(move || maintenance.startup_maintenance());
            // First paint can happen before the scene/window hooks fire, so
            // the inset is also pushed on a fixed timer.
            safe_area::start(app.handle().clone());
            // Install the native WKWebView message handler used by
            // PlatformAdapter.setSystemBars (C0: no Tauri command/event).
            theme::install();
            // Native Liquid Glass navigation/tab bars mirror the shared chrome.
            native_chrome::install();
            Ok(())
        })
        // The shared layout pads with env(safe-area-inset-bottom), which is 0
        // in this WKWebView; inject the real inset once the page exists, when
        // the window becomes key (scene activation) and on every layout change
        // (rotation/resize).
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                // A reload/new document has no "push-wake" subscriber yet:
                // buffer wakes again until core_init reports JS listeners ready.
                crate::push_bridge::on_page_unload();
                // The SPA history is gone with the document: keep the system
                // edge-swipe back gesture off until the page asks for it.
                crate::navigation_gesture::reset_for_new_document(webview.app_handle());
                // Install before the document's scripts run so the first
                // setSystemBars post is not lost.
                theme::install();
                native_chrome::install();
            }
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let app = webview.app_handle().clone();
                theme::install();
                native_chrome::install();
                crate::push_bridge::on_page_ready(&app);
                if let Some(window) = app.get_webview_window(webview.label()) {
                    safe_area::apply(&window);
                }
                if let Some(state) = app.try_state::<crate::core::CoreState>() {
                    state.replay_current_app_state_to(&app);
                    state.replay_terminal_ws_status_to(&app);
                }
            }
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
                    | tauri::WindowEvent::Focused(true)
            ) {
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    safe_area::apply(&webview);
                }
                if matches!(event, tauri::WindowEvent::Focused(true)) {
                    theme::install();
                    native_chrome::install();
                }
            }
        });

    // Release builds must not carry the debug clock command at all, so the
    // command list is chosen at compile time rather than filtered by cfg
    // inside `generate_handler!`.
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::core_init,
        core::app_state_get,
        navigation_gesture::edge_swipe_back_set,
        commands::address_validate,
        commands::network_enable,
        commands::network_probe,
        commands::session_status,
        commands::terms_status,
        commands::terms_accept,
        commands::membership_status,
        commands::membership_app_account_token,
        commands::membership_submit_appstore,
        commands::purchases_products,
        commands::purchases_purchase,
        commands::purchases_restore,
        commands::purchases_manage,
        commands::purchases_pending_transactions,
        commands::purchases_pending_membership,
        commands::purchases_subscription_audit,
        commands::purchases_ownership_check,
        commands::purchases_submit_owned,
        commands::purchases_record_conflict_hint,
        commands::purchases_clear_conflict_hint,
        commands::session_login,
        commands::session_logout,
        commands::account_delete,
        commands::account_delete_status,
        commands::account_delete_unlock,
        commands::directory_lookup,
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
        commands::sync_pull,
        commands::report_submit,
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
        commands::settings_get,
        commands::settings_update,
        commands::cache_stats_get,
        commands::cache_clear,
        commands::debug_advance_clock,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::vault_secret_preview_begin,
        commands::vault_secret_preview_end,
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
        commands::permission_get,
        commands::permission_request,
        commands::push_status,
        commands::push_set_enabled,
        commands::biometry_kind,
        scanner::scan_capabilities,
        scanner::scan_start,
        scanner::scan_stop,
        scanner::scan_torch,
        voice_route::voice_route_capabilities,
        voice_route::voice_route_set_route,
        voice_route::voice_route_set_proximity,
        voice_route::voice_route_release,
        commands::open_app_settings,
        commands::open_external,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::clipboard_mark,
        commands::clipboard_clear_if_unchanged,
        commands::clipboard_write_image,
        commands::save_image,
        commands::shell_log,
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
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::core_init,
        core::app_state_get,
        navigation_gesture::edge_swipe_back_set,
        commands::address_validate,
        commands::network_enable,
        commands::network_probe,
        commands::session_status,
        commands::terms_status,
        commands::terms_accept,
        commands::membership_status,
        commands::membership_app_account_token,
        commands::membership_submit_appstore,
        commands::purchases_products,
        commands::purchases_purchase,
        commands::purchases_restore,
        commands::purchases_manage,
        commands::purchases_pending_transactions,
        commands::purchases_pending_membership,
        commands::purchases_subscription_audit,
        commands::purchases_ownership_check,
        commands::purchases_submit_owned,
        commands::purchases_record_conflict_hint,
        commands::purchases_clear_conflict_hint,
        commands::session_login,
        commands::session_logout,
        commands::account_delete,
        commands::account_delete_status,
        commands::account_delete_unlock,
        commands::directory_lookup,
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
        commands::sync_pull,
        commands::report_submit,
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
        commands::settings_get,
        commands::settings_update,
        commands::cache_stats_get,
        commands::cache_clear,
        commands::vault_preview_mnemonic,
        commands::vault_cancel_preview,
        commands::vault_secret_preview_begin,
        commands::vault_secret_preview_end,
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
        commands::permission_get,
        commands::permission_request,
        commands::push_status,
        commands::push_set_enabled,
        commands::biometry_kind,
        scanner::scan_capabilities,
        scanner::scan_start,
        scanner::scan_stop,
        scanner::scan_torch,
        voice_route::voice_route_capabilities,
        voice_route::voice_route_set_route,
        voice_route::voice_route_set_proximity,
        voice_route::voice_route_release,
        commands::open_app_settings,
        commands::open_external,
        commands::clipboard_clear,
        commands::clipboard_read_text,
        commands::clipboard_mark,
        commands::clipboard_clear_if_unchanged,
        commands::clipboard_write_image,
        commands::save_image,
        commands::shell_log,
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
    ]);

    builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // AppState/lifecycle are owned by `lifecycle_watch`; this seam
            // only runs exit cleanup (`RunEvent::Exit`).
            #[cfg(target_os = "ios")]
            handle_run_event(_app, _event);
        });
}

/// Tauri iOS run-event seam. AppState and foreground/background lifecycle are
/// owned by `lifecycle_watch` (native willResignActive/didBecomeActive), so
/// Tauri's `Suspended`/`Resumed` window events are not a second source and do
/// not feed the lifecycle bridge. Only exit cleanup remains here.
#[cfg(target_os = "ios")]
fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    use tauri::Manager;

    if let tauri::RunEvent::Exit = &event {
        // Bounded fence wait (~1 s): a busy fence skips the sweep instead of
        // stalling termination; the next startup sweep removes the leftovers
        // (design §5.4). The shell media and the kernel view cache are cleared
        // inside that one write segment.
        app.state::<crate::core::CoreState>().exit_cleanup();
    }
}
