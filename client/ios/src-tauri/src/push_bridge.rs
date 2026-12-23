//! iOS push wake/token glue for the shell.
//!
//! Wired from `lib.rs` during shell setup. The Objective-C
//! bridge (`gen/apple/Sources/keel-ios/PushBridge.mm`) owns the retained
//! UNUserNotificationCenter delegate, the in-memory APNs token and the
//! permission/registration primitives; this module forwards its three signals:
//!
//! * wake -> `push-wake` with an optional canonical message id (empty `{}`
//!   when absent). A cold-start wake is buffered until the WebView page is
//!   ready (`on_page_ready`); later flush calls are gated on that readiness,
//!   and `on_page_unload` clears it for a WebView reload so no wake is consumed
//!   before the page/JS listeners can observe it. Only the notification's
//!   `mid` hint is read; content and other userInfo fields are never read or
//!   logged.
//! * APNs token refreshed -> the registered shell observer (the core's
//!   `on_push_token_refreshed` sync trigger). The token bytes stay in Rust /
//!   Objective-C and never cross into JS or logs.
//! * Cached OS notification permission changed -> the registered shell
//!   observer (the core's foreground reconcile trigger), so a permission
//!   recovery read asynchronously by the native bridge is registered and a
//!   permission loss is unregistered even when the refresh callback lands
//!   after DidBecomeActive already ran.

use std::ffi::{c_char, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use keel_contracts::events::{PushWakePayload, PUSH_WAKE_EVENT};
use keel_contracts::messaging::is_valid_message_id;
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "ios")]
mod native {
    use std::ffi::c_char;

    extern "C" {
        fn keel_push_install_delegate();
        fn keel_push_install_app_delegate_methods();
        fn keel_push_set_wake_handler(handler: Option<extern "C" fn(*const c_char)>);
        fn keel_push_set_token_handler(handler: Option<extern "C" fn()>);
        fn keel_push_set_permission_handler(handler: Option<extern "C" fn()>);
        fn keel_push_refresh_permission();
        fn keel_push_delivered_clear_generation() -> u64;
        fn keel_push_update_delivered_clear(
            app_active: bool,
            unlocked: bool,
            gate_ready: bool,
            generation: u64,
        ) -> bool;
        fn keel_push_rearm_delivered_clear();
    }

    pub(super) fn install_delegate() {
        // SAFETY: idempotent early delegate installation; takes no pointers.
        unsafe { keel_push_install_delegate() }
    }

    pub(super) fn install_app_delegate_methods() {
        // SAFETY: dispatches idempotent class_addMethod on the app delegate.
        unsafe { keel_push_install_app_delegate_methods() }
    }

    pub(super) fn set_wake_handler(handler: Option<extern "C" fn(*const c_char)>) {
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

    pub(super) fn delivered_clear_generation() -> u64 {
        // SAFETY: plain C latch read; synchronized in the native bridge.
        unsafe { keel_push_delivered_clear_generation() }
    }

    pub(super) fn update_delivered_clear(
        app_active: bool,
        unlocked: bool,
        gate_ready: bool,
        generation: u64,
    ) -> bool {
        // SAFETY: plain C latch update; the native side synchronizes the state
        // and dispatches the actual clear to the main queue.
        unsafe {
            keel_push_update_delivered_clear(app_active, unlocked, gate_ready, generation)
        }
    }

    pub(super) fn rearm_delivered_clear() {
        // SAFETY: plain C latch reset; no pointers or UI work.
        unsafe { keel_push_rearm_delivered_clear() }
    }
}

#[cfg(not(target_os = "ios"))]
mod native {
    use std::ffi::c_char;

    pub(super) fn install_delegate() {}
    pub(super) fn install_app_delegate_methods() {}
    pub(super) fn set_wake_handler(_handler: Option<extern "C" fn(*const c_char)>) {}
    pub(super) fn set_token_handler(_handler: Option<extern "C" fn()>) {}
    pub(super) fn set_permission_handler(_handler: Option<extern "C" fn()>) {}
    pub(super) fn refresh_permission() {}
    pub(super) fn delivered_clear_generation() -> u64 {
        0
    }
    pub(super) fn update_delivered_clear(
        _app_active: bool,
        _unlocked: bool,
        _gate_ready: bool,
        _generation: u64,
    ) -> bool {
        false
    }
    pub(super) fn rearm_delivered_clear() {}
}

struct WakeState {
    page_ready: bool,
    consumer_ready: bool,
    pending_wake: bool,
    pending_message_id: Option<String>,
}

impl WakeState {
    const fn new() -> Self {
        Self {
            page_ready: false,
            consumer_ready: false,
            pending_wake: false,
            pending_message_id: None,
        }
    }

    fn on_unload(&mut self) {
        self.page_ready = false;
        self.consumer_ready = false;
    }

    fn on_page_ready(&mut self) -> Option<Option<String>> {
        self.page_ready = true;
        self.take_ready_wake()
    }

    fn on_consumer_ready(&mut self) -> Option<Option<String>> {
        self.consumer_ready = true;
        self.take_ready_wake()
    }

    fn wake(&mut self, can_emit: bool, message_id: Option<String>) -> Option<Option<String>> {
        if can_emit && self.page_ready && self.consumer_ready {
            self.pending_wake = false;
            let pending_message_id = self.pending_message_id.take();
            Some(message_id.or(pending_message_id))
        } else {
            self.pending_wake = true;
            if message_id.is_some() {
                self.pending_message_id = message_id;
            }
            None
        }
    }

    fn take_ready_wake(&mut self) -> Option<Option<String>> {
        if self.page_ready && self.consumer_ready && self.pending_wake {
            self.pending_wake = false;
            Some(self.pending_message_id.take())
        } else {
            None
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

fn emit_wake(app: &AppHandle, message_id: Option<String>) {
    let _ = app.emit(PUSH_WAKE_EVENT, PushWakePayload { message_id });
}

fn wake_message_id_from_native(message_id: *const c_char) -> Option<String> {
    if message_id.is_null() {
        return None;
    }
    // SAFETY: the native callback contract guarantees either NULL or a
    // NUL-terminated string that stays valid while the callback runs.
    let text = unsafe { CStr::from_ptr(message_id) }.to_str().ok()?;
    is_valid_message_id(text).then(|| text.to_owned())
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

/// Reads the delivered-notification clear latch generation before evaluating
/// the gate; a rearm in between makes the later update stale and ignored.
pub(crate) fn delivered_clear_generation() -> u64 {
    native::delivered_clear_generation()
}

/// Updates the native delivered-notification clear latch. A ready entry
/// (active + unlocked + gate ready) schedules one clear; staying ready does
/// not clear again. Only a fixed event name is logged, never notification
/// content, message ids or tokens.
pub(crate) fn update_delivered_clear(
    app_active: bool,
    unlocked: bool,
    gate_ready: bool,
    generation: u64,
) {
    if native::update_delivered_clear(app_active, unlocked, gate_ready, generation) {
        crate::log::log_line("keel-ios: push delivered clear");
    }
}

#[cfg(test)]
thread_local! {
    static TEST_REARM_COUNT: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn reset_rearm_count_for_test() {
    TEST_REARM_COUNT.with(|count| count.set(0));
}

#[cfg(test)]
pub(crate) fn rearm_count_for_test() -> u64 {
    TEST_REARM_COUNT.with(|count| count.get())
}

/// Re-arms the delivered-notification clear latch (background, lock, soft
/// lock, erase, invalidation, successful logout) so the next ready entry
/// clears once.
pub(crate) fn rearm_delivered_clear() {
    #[cfg(test)]
    TEST_REARM_COUNT.with(|count| count.set(count.get() + 1));
    native::rearm_delivered_clear();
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
    if let Some(message_id) = lock_wake().on_page_ready() {
        emit_wake(app, message_id);
    }
}

/// Called once JS has finished subscribing its event bridge (`core_init`):
/// makes wake delivery immediate and flushes any buffered cold-start wake.
pub(crate) fn on_consumer_ready(app: &AppHandle) {
    if let Some(message_id) = lock_wake().on_consumer_ready() {
        emit_wake(app, message_id);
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

extern "C" fn on_native_wake(message_id: *const c_char) {
    let message_id = wake_message_id_from_native(message_id);
    // One mutex serializes pending/ready transitions (including reload reset)
    // so a wake cannot be stranded or consumed twice by a concurrent flush.
    let ready = {
        let mut state = lock_wake();
        state.wake(APP.get().is_some(), message_id)
    };
    if let Some(message_id) = ready {
        if let Some(app) = APP.get() {
            emit_wake(app, message_id);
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
    use std::ffi::CString;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    const VALID_MID: &str = "QkJCQkJCQkJCQkJCQkJCQg";
    const OTHER_MID: &str = "AAAAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn wake_buffers_until_page_and_js_consumer_are_ready() {
        let mut state = WakeState::new();
        assert_eq!(
            state.wake(true, Some(VALID_MID.to_string())),
            None,
            "no page yet: must buffer"
        );
        assert_eq!(
            state.on_page_ready(),
            None,
            "page ready alone must not flush"
        );
        assert_eq!(
            state.on_consumer_ready(),
            Some(Some(VALID_MID.to_string())),
            "both gates open: buffered wake flushes with its message id"
        );
        assert_eq!(state.take_ready_wake(), None, "flushed exactly once");
    }

    #[test]
    fn wake_flushes_once_when_both_gates_open() {
        let mut state = WakeState::new();
        assert_eq!(state.wake(true, None), None);
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(
            state.on_consumer_ready(),
            Some(None),
            "buffered wake flushes once without a message id"
        );
        assert_eq!(state.take_ready_wake(), None, "no duplicate flush");
        assert_eq!(
            state.wake(true, None),
            Some(None),
            "immediate wake once ready"
        );
        assert_eq!(
            state.take_ready_wake(),
            None,
            "immediate wake left nothing pending"
        );
    }

    #[test]
    fn reload_resets_both_gates_and_buffers_again() {
        let mut state = WakeState::new();
        assert_eq!(state.wake(false, Some(VALID_MID.to_string())), None);
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(state.on_consumer_ready(), Some(Some(VALID_MID.to_string())));
        state.on_unload();
        assert_eq!(
            state.wake(true, Some(OTHER_MID.to_string())),
            None,
            "reloaded page must buffer again"
        );
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(
            state.on_consumer_ready(),
            Some(Some(OTHER_MID.to_string())),
            "new core_init flushes the wake"
        );
    }

    #[test]
    fn page_ready_after_consumer_flushes_only_with_buffered_wake() {
        let mut state = WakeState::new();
        assert_eq!(state.on_consumer_ready(), None);
        assert_eq!(state.on_page_ready(), None, "no buffered wake to flush");
        assert_eq!(state.wake(false, None), None, "no app handle yet: buffer");
        assert_eq!(
            state.wake(true, None),
            Some(None),
            "ready pair emits immediately"
        );
    }

    #[test]
    fn multiple_buffered_wakes_keep_latest_valid_message_id() {
        let mut state = WakeState::new();
        assert_eq!(state.wake(true, Some(VALID_MID.to_string())), None);
        assert_eq!(state.wake(true, Some(OTHER_MID.to_string())), None);
        assert_eq!(state.wake(true, None), None);
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(
            state.on_consumer_ready(),
            Some(Some(OTHER_MID.to_string())),
            "latest valid id wins and a later id-less wake keeps it"
        );
        assert_eq!(state.take_ready_wake(), None);
    }

    #[test]
    fn late_ready_wake_keeps_a_previously_buffered_message_id() {
        let mut state = WakeState::new();
        assert_eq!(state.on_consumer_ready(), None);
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(state.wake(false, Some(VALID_MID.to_string())), None);
        assert_eq!(
            state.wake(true, None),
            Some(Some(VALID_MID.to_string())),
            "a wake that becomes emittable keeps the latest buffered id"
        );
        assert_eq!(state.take_ready_wake(), None);
    }

    #[test]
    fn ready_wake_without_message_id_emits_empty_payload() {
        let mut state = WakeState::new();
        assert_eq!(state.on_consumer_ready(), None);
        assert_eq!(state.on_page_ready(), None);
        assert_eq!(state.wake(true, None), Some(None));
        assert_eq!(state.take_ready_wake(), None);
        assert_eq!(
            serde_json::to_string(&PushWakePayload { message_id: None }).unwrap(),
            "{}"
        );
        assert_eq!(
            serde_json::to_string(&PushWakePayload {
                message_id: Some(VALID_MID.to_string()),
            })
            .unwrap(),
            format!("{{\"messageId\":\"{VALID_MID}\"}}")
        );
    }

    #[test]
    fn native_wake_callback_parses_only_a_22_char_base64url_message_id() {
        assert_eq!(wake_message_id_from_native(std::ptr::null()), None);
        for raw in [
            String::new(),
            "short".to_string(),
            VALID_MID[..21].to_string(),
            format!("{VALID_MID}A"),
            "QkJCQkJCQkJCQkJCQkJCQ!".to_string(),
        ] {
            let value = CString::new(raw).expect("c string");
            assert_eq!(wake_message_id_from_native(value.as_ptr()), None);
        }
        let invalid_utf8 = CString::new(vec![0xFFu8, b'a']).expect("c string");
        assert_eq!(wake_message_id_from_native(invalid_utf8.as_ptr()), None);
        let valid = CString::new(VALID_MID).expect("c string");
        assert_eq!(
            wake_message_id_from_native(valid.as_ptr()),
            Some(VALID_MID.to_string())
        );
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
