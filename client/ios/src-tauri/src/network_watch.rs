//! iOS network path watch: drops idle HTTP pools when connectivity changes.
//!
//! `nw_path_monitor` reports interface and path changes while the app is in
//! the foreground. Keep-alive sockets opened on the previous path can hang
//! until the read timeout when the path changes underneath them; rebuilding
//! the transport pools on a satisfied path update makes the next request open
//! a fresh connection.

pub fn install(app: tauri::AppHandle) {
    imp::install(app);
}

#[cfg(target_os = "ios")]
mod imp {
    use std::ffi::c_void;
    use std::ptr::NonNull;

    use block2::RcBlock;
    use dispatch2::{DispatchObject, DispatchQueue};
    use objc2::runtime::AnyObject;
    use tauri::Manager;

    use crate::core::CoreState;

    /// `nw_path_status_satisfied` from Network.framework.
    const NW_PATH_STATUS_SATISFIED: u32 = 1;

    #[link(name = "Network", kind = "framework")]
    unsafe extern "C" {
        fn nw_path_monitor_create() -> *mut c_void;
        fn nw_path_monitor_set_update_handler(
            monitor: *mut c_void,
            update_handler: *mut c_void,
        );
        fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *mut c_void);
        fn nw_path_monitor_start(monitor: *mut c_void);
        fn nw_path_get_status(path: *mut c_void) -> u32;
    }

    pub fn install(app: tauri::AppHandle) {
        let queue = DispatchQueue::new("org.dessage.keel.network-path", None);
        let handler = RcBlock::new(move |path: NonNull<AnyObject>| {
            let satisfied =
                unsafe { nw_path_get_status(path.as_ptr().cast()) } == NW_PATH_STATUS_SATISFIED;
            if !satisfied {
                return;
            }
            let Some(state) = app.try_state::<CoreState>() else {
                return;
            };
            state.reset_cached_messaging_connections();
            crate::log::log_line("keel-ios: network path changed; HTTP pools reset");
        });
        // SAFETY: the Network framework C API copies the update block and
        // retains the dispatch queue; the block only reads the path status
        // and touches thread-safe Tauri state. The monitor, queue and block
        // are leaked on purpose so they stay alive for the process lifetime.
        unsafe {
            let monitor = nw_path_monitor_create();
            if monitor.is_null() {
                return;
            }
            nw_path_monitor_set_update_handler(monitor, RcBlock::as_ptr(&handler).cast());
            nw_path_monitor_set_queue(
                monitor,
                DispatchObject::as_raw(&*queue).as_ptr().cast(),
            );
            nw_path_monitor_start(monitor);
        }
        crate::log::log_line("keel-ios: network path watch installed");
        std::mem::forget(queue);
        std::mem::forget(handler);
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub fn install(_app: tauri::AppHandle) {}
}
