//! iOS push wake/token glue for the shell.
//!
//! Wired from `lib.rs` during shell setup. The Objective-C
//! bridge (`gen/apple/Sources/keel-ios/PushBridge.mm`) owns the retained
//! UNUserNotificationCenter delegate, the in-memory APNs token and the
//! permission/registration primitives; this module forwards its three signals:
//!
//! * wake -> `push-wake` with the frozen empty payload `{}`. A cold-start wake
//!   is buffered until the WebView page is ready (`on_page_ready`); later
//!   flush calls are gated on that readiness, and `on_page_unload` clears it
//!   for a WebView reload so no wake is consumed before the page/JS listeners
//!   can observe it. Notification payloads are never read.
//! * APNs token refreshed -> the registered shell observer (the core's
//!   `on_push_token_refreshed` sync trigger). The token bytes stay in Rust /
//!   Objective-C and never cross into JS or logs.
//! * Cached OS notification permission changed -> the registered shell
//!   observer (the core's foreground reconcile trigger), so a permission
//!   recovery read asynchronously by the native bridge is registered and a
//!   permission loss is unregistered even when the refresh callback lands
//!   after DidBecomeActive already ran.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use keel_contracts::events::{PushWakePayload, PUSH_WAKE_EVENT};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "ios")]
mod native {
    extern "C" {
        fn keel_push_install_delegate();
        fn keel_push_install_app_delegate_methods();
        fn keel_push_set_wake_handler(handler: Option<extern "C" fn()>);
        fn keel_push_set_token_handler(handler: Option<extern "C" fn()>);
        fn keel_push_set_permission_handler(handler: Option<extern "C" fn()>);
        fn keel_push_refresh_permission();
    }

    pub(super) fn install_delegate() {
        // SAFETY: idempotent early delegate installation; takes no pointers.
        unsafe { keel_push_install_delegate() }
    }

    pub(super) fn install_app_delegate_methods() {
        // SAFETY: dispatches idempotent class_addMethod on the app delegate.
        unsafe { keel_push_install_app_delegate_methods() }
    }

    pub(super) fn set_wake_handler(handler: Option<extern "C" fn()>) {
        // SAFETY: the handler is a 'static Rust function pointer.
        unsafe { keel_push_set_wake_handler(handler) }
    }

    pub(super) fn set_token_handler(handler: Option<extern "C" fn()>) {
        // SAFETY: the handler is a 'static Rust function pointer.
        unsafe { keel_push_set_token_handler(handler) }
    }

    pub(super) fn set_permission_handler(handler: Option<extern "C" fn()>) {
        // SAFETY: the handler is a 'static Rust function pointer.
        unsafe { keel_push_set_permission_handler(handler) }
    }

    pub(super) fn refresh_permission() {
        // SAFETY: schedules the async permission cache refresh; takes no
        // pointers and never blocks.
        unsafe { keel_push_refresh_permission() }
    }
}

#[cfg(not(target_os = "ios"))]
mod native {
    pub(super) fn install_delegate() {}
    pub(super) fn install_app_delegate_methods() {}
    pub(super) fn set_wake_handler(_handler: Option<extern "C" fn()>) {}
    pub(super) fn set_token_handler(_handler: Option<extern "C" fn()>) {}
    pub(super) fn set_permission_handler(_handler: Option<extern "C" fn()>) {}
    pub(super) fn refresh_permission() {}
}

struct WakeState {
    page_ready: bool,
    consumer_ready: bool,
    pending_wake: bool,
}

impl WakeState {
    const fn new() -> Self {
        Self {
            page_ready: false,
            consumer_ready: false,
            pending_wake: false,
        }
    }

    fn on_unload(&mut self) {
        self.page_ready = false;
        self.consumer_ready = false;
    }

    fn on_page_ready(&mut self) -> bool {
        self.page_ready = true;
        self.take_ready_wake()
    }

    fn on_consumer_ready(&mut self) -> bool {
        self.consumer_ready = true;
        self.take_ready_wake()
    }

    fn wake(&mut self, can_emit: bool) -> bool {
        if can_emit && self.page_ready && self.consumer_ready {
            self.pending_wake = false;
            true
        } else {
            self.pending_wake = true;
            false
        }
    }

    fn take_ready_wake(&mut self) -> bool {
        if self.page_ready && self.consumer_ready {
            std::mem::replace(&mut self.pending_wake, false)
        } else {
            false
        }
    }
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static WAKE_STATE: Mutex<WakeState> = Mutex::new(WakeState::new());

static TOKEN_HOOK: Mutex<Option<TokenHook>> = Mutex::new(None);
static PENDING_TOKEN_REFRESH: AtomicBool = AtomicBool::new(false);
static PERMISSION_HOOK: Mutex<Option<PermissionHook>> = Mutex::new(None);
static PENDING_PERMISSION_CHANGE: AtomicBool = AtomicBool::new(false);

fn lock_wake() -> std::sync::MutexGuard<'static, WakeState> {
    WAKE_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn emit_wake(app: &AppHandle) {
    let _ = app.emit(PUSH_WAKE_EVENT, PushWakePayload {});
}

/// Attaches the native push bridge to the Tauri app during `setup`.
///
/// Installs/retains the UNUserNotificationCenter delegate (also installed from
/// `main.mm` before `start_app`), adds the APNs callbacks to the AppDelegate,
/// and hooks the native wake, token and permission signals.
pub(crate) fn attach(app: AppHandle) {
    let _ = APP.set(app);
    native::install_delegate();
    native::install_app_delegate_methods();
    native::set_wake_handler(Some(on_native_wake));
    native::set_token_handler(Some(on_native_token));
    native::set_permission_handler(Some(on_native_permission_changed));
    native::refresh_permission();
}

/// Called when a new WebView page load starts / the page reloads: subsequent
/// wakes buffer again until the new page is ready and its JS listeners report
/// ready through `on_consumer_ready`.
pub(crate) fn on_page_unload() {
    lock_wake().on_unload();
}

/// Called when the WebView page load finishes: marks the page ready, but a
/// cold-start wake stays buffered until `on_consumer_ready` confirms the JS
/// `push-wake` bridge listener is attached.
pub(crate) fn on_page_ready(app: &AppHandle) {
    let should_emit = lock_wake().on_page_ready();
    if should_emit {
        emit_wake(app);
    }
}

/// Called once JS has finished subscribing its event bridge (`core_init`):
/// makes wake delivery immediate and flushes any buffered cold-start wake.
pub(crate) fn on_consumer_ready(app: &AppHandle) {
    let should_emit = lock_wake().on_consumer_ready();
    if should_emit {
        emit_wake(app);
    }
}

type TokenHook = Arc<dyn Fn() + Send + Sync + 'static>;

fn route_token_refresh(hook: Option<&TokenHook>, pending: &AtomicBool) {
    match hook {
        Some(hook) => hook(),
        None => {
            pending.store(true, Ordering::SeqCst);
        }
    }
}

fn replay_pending_token_refresh(hook: Option<&TokenHook>, pending: &AtomicBool) {
    if hook.is_some() && pending.swap(false, Ordering::SeqCst) {
        if let Some(hook) = hook {
            hook();
        }
    }
}

/// Registers the shell's token-refresh handler (the core sync trigger). If an
/// APNs token arrived before the handler was registered, it is replayed once.
pub(crate) fn set_token_refresh_hook(hook: Option<TokenHook>) {
    let current = {
        let mut slot = TOKEN_HOOK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = hook;
        slot.clone()
    };
    replay_pending_token_refresh(current.as_ref(), &PENDING_TOKEN_REFRESH);
}

type PermissionHook = Arc<dyn Fn() + Send + Sync + 'static>;

fn route_permission_change(hook: Option<&PermissionHook>, pending: &AtomicBool) {
    match hook {
        Some(hook) => hook(),
        None => {
            pending.store(true, Ordering::SeqCst);
        }
    }
}

fn replay_pending_permission_change(hook: Option<&PermissionHook>, pending: &AtomicBool) {
    if hook.is_some() && pending.swap(false, Ordering::SeqCst) {
        if let Some(hook) = hook {
            hook();
        }
    }
}

/// Registers the shell's cached-permission-change handler (the core reconcile
/// trigger). If a permission refresh changed the cache before the handler was
/// registered, it is replayed once.
pub(crate) fn set_permission_change_hook(hook: Option<PermissionHook>) {
    let current = {
        let mut slot = PERMISSION_HOOK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = hook;
        slot.clone()
    };
    replay_pending_permission_change(current.as_ref(), &PENDING_PERMISSION_CHANGE);
}

extern "C" fn on_native_wake() {
    // One mutex serializes pending/ready transitions (including reload reset)
    // so a wake cannot be stranded or consumed twice by a concurrent flush.
    let emit_now = {
        let mut state = lock_wake();
        state.wake(APP.get().is_some())
    };
    if emit_now {
        if let Some(app) = APP.get() {
            emit_wake(app);
        }
    }
}

extern "C" fn on_native_token() {
    let hook = TOKEN_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    route_token_refresh(hook.as_ref(), &PENDING_TOKEN_REFRESH);
}

extern "C" fn on_native_permission_changed() {
    let hook = PERMISSION_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    route_permission_change(hook.as_ref(), &PENDING_PERMISSION_CHANGE);
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn wake_buffers_until_page_and_js_consumer_are_ready() {
        let mut state = WakeState::new();
        assert!(!state.wake(true), "no page yet: must buffer");
        assert!(!state.on_page_ready(), "page ready alone must not flush");
        assert!(
            state.on_consumer_ready(),
            "both gates open: buffered wake flushes"
        );
        assert!(!state.take_ready_wake(), "flushed exactly once");
    }

    #[test]
    fn wake_flushes_once_when_both_gates_open() {
        let mut state = WakeState::new();
        assert!(!state.wake(true));
        assert!(!state.on_page_ready());
        assert!(state.on_consumer_ready(), "buffered wake flushes once");
        assert!(!state.take_ready_wake(), "no duplicate flush");
        assert!(state.wake(true), "immediate wake once ready");
        assert!(
            !state.take_ready_wake(),
            "immediate wake left nothing pending"
        );
    }

    #[test]
    fn reload_resets_both_gates_and_buffers_again() {
        let mut state = WakeState::new();
        assert!(!state.wake(false));
        assert!(!state.on_page_ready());
        assert!(state.on_consumer_ready());
        state.on_unload();
        assert!(!state.wake(true), "reloaded page must buffer again");
        assert!(!state.on_page_ready());
        assert!(state.on_consumer_ready(), "new core_init flushes the wake");
    }

    #[test]
    fn page_ready_after_consumer_flushes_only_with_buffered_wake() {
        let mut state = WakeState::new();
        assert!(!state.on_consumer_ready());
        assert!(!state.on_page_ready(), "no buffered wake to flush");
        assert!(!state.wake(false), "no app handle yet: buffer");
        assert!(state.wake(true), "ready pair emits immediately");
    }

    #[test]
    fn token_refresh_before_hook_is_replayed_once() {
        let pending = AtomicBool::new(false);
        let calls = Arc::new(AtomicUsize::new(0));
        route_token_refresh(None, &pending);
        assert!(pending.load(Ordering::SeqCst));
        let hook: TokenHook = {
            let calls = Arc::clone(&calls);
            Arc::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
            })
        };
        replay_pending_token_refresh(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!pending.load(Ordering::SeqCst));
        replay_pending_token_refresh(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "no duplicate replay");
        route_token_refresh(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn permission_change_before_hook_is_replayed_once() {
        let pending = AtomicBool::new(false);
        let calls = Arc::new(AtomicUsize::new(0));
        route_permission_change(None, &pending);
        assert!(pending.load(Ordering::SeqCst));
        let hook: PermissionHook = {
            let calls = Arc::clone(&calls);
            Arc::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
            })
        };
        replay_pending_permission_change(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!pending.load(Ordering::SeqCst));
        replay_pending_permission_change(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "no duplicate replay");
        route_permission_change(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
