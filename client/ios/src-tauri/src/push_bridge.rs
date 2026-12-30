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
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use keel_contracts::events::{PushWakePayload, PUSH_WAKE_EVENT};
use keel_contracts::messaging::is_valid_message_id;
use tauri::{AppHandle, Emitter};

/// C-layout mirror of `KeelAppBadgeResetResult` in AppBadgeLedger.h.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct KeelAppBadgeResetResult {
    pub ledger_ok: bool,
    pub display_state: i64,
}

const APP_BADGE_DISPLAY_NOT_REQUESTED: i64 = 0;
const APP_BADGE_DISPLAY_INITIATED: i64 = 1;
const APP_BADGE_DISPLAY_CONFIRMED: i64 = 2;
const APP_BADGE_DISPLAY_FAILED: i64 = 3;

const APP_BADGE_RESET_PENDING_FILE: &str = ".keel-badge-reset.pending";
const APP_BADGE_DISPLAY_PENDING_FILE: &str = ".keel-badge-display.pending";
const APP_BADGE_ACCOUNT_DELETE_LATCH_FILE: &str = ".keel-badge-account-delete.pending";

#[cfg(target_os = "ios")]
mod native {
    use std::ffi::c_char;

    use super::KeelAppBadgeResetResult;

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
        fn keel_app_badge_reset_for_lifecycle() -> KeelAppBadgeResetResult;
        fn keel_app_badge_begin_account_delete() -> bool;
        fn keel_app_badge_mark_inactive() -> bool;
        fn keel_app_badge_write_tombstone_and_bump();
        fn keel_app_badge_cleanup_orphans() -> bool;
        fn keel_app_badge_has_blocking_markers() -> bool;
        fn keel_app_badge_current_generation() -> u64;
        fn keel_app_badge_armed_generation() -> u64;
        fn keel_app_badge_arm_calibration(generation: u64) -> bool;
        fn keel_app_badge_display_reset_resume_icon_only() -> i64;
        fn keel_app_badge_display_reset_note_new_session();
        fn keel_app_badge_display_reset_pending() -> bool;
        fn keel_native_app_badge_sync_state();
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

    pub(super) fn sync_authority_state() {
        // SAFETY: dispatches idempotent main-thread JS injection; takes no
        // pointers and does not acquire the badge ledger lock.
        unsafe { keel_native_app_badge_sync_state() }
    }

    pub(super) fn reset_for_lifecycle() -> KeelAppBadgeResetResult {
        // SAFETY: plain C result struct; the native side synchronizes the
        // ledger/display state and takes no pointers.
        let result = unsafe { keel_app_badge_reset_for_lifecycle() };
        sync_authority_state();
        result
    }

    pub(super) fn begin_account_delete() -> bool {
        // SAFETY: plain C bool; the native side synchronizes its state.
        let result = unsafe { keel_app_badge_begin_account_delete() };
        sync_authority_state();
        result
    }

    pub(super) fn mark_inactive() -> bool {
        // SAFETY: plain C bool; the native side takes the badge lock.
        unsafe { keel_app_badge_mark_inactive() }
    }

    pub(super) fn write_tombstone_and_bump() {
        // SAFETY: plain C call; the native side takes the badge lock.
        unsafe { keel_app_badge_write_tombstone_and_bump() };
        sync_authority_state();
    }

    pub(super) fn cleanup_orphans() -> bool {
        // SAFETY: plain C bool; may bump the generation when it retries reset.
        let result = unsafe { keel_app_badge_cleanup_orphans() };
        sync_authority_state();
        result
    }

    pub(super) fn has_blocking_markers() -> bool {
        // SAFETY: plain C bool; the native side takes the badge lock.
        unsafe { keel_app_badge_has_blocking_markers() }
    }

    pub(super) fn current_generation() -> u64 {
        // SAFETY: atomic read of the native authority generation.
        unsafe { keel_app_badge_current_generation() }
    }

    pub(super) fn armed_generation() -> u64 {
        // SAFETY: atomic read of the native armed generation.
        unsafe { keel_app_badge_armed_generation() }
    }

    pub(super) fn arm_calibration(generation: u64) -> bool {
        // SAFETY: plain C call; the native side synchronizes its state.
        let result = unsafe { keel_app_badge_arm_calibration(generation) };
        sync_authority_state();
        result
    }

    pub(super) fn display_reset_resume_icon_only() -> i64 {
        // SAFETY: plain C call; dispatches icon zero asynchronously to main.
        unsafe { keel_app_badge_display_reset_resume_icon_only() }
    }

    pub(super) fn display_reset_note_new_session() {
        // SAFETY: atomic latch update; no pointers or UI work.
        unsafe { keel_app_badge_display_reset_note_new_session() }
    }

    pub(super) fn display_reset_pending() -> bool {
        // SAFETY: atomic read of the display reset pending latch.
        unsafe { keel_app_badge_display_reset_pending() }
    }

    #[cfg(test)]
    pub(super) fn reset_test_state() {}

    #[cfg(test)]
    pub(super) fn set_test_blocking_markers(_present: bool) {}
}

#[cfg(not(target_os = "ios"))]
mod native {
    use std::ffi::c_char;

    use super::{KeelAppBadgeResetResult, APP_BADGE_DISPLAY_CONFIRMED};
    #[cfg(test)]
    use std::cell::Cell;

    // Per-test-thread native stand-in state so parallel core tests cannot
    // perturb the badge execution tests.
    #[cfg(test)]
    thread_local! {
        static STUB_GENERATION: Cell<u64> = const { Cell::new(1) };
        static STUB_ARMED: Cell<u64> = const { Cell::new(0) };
        static STUB_MARKERS: Cell<bool> = const { Cell::new(false) };
    }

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
    pub(super) fn sync_authority_state() {}
    pub(super) fn reset_for_lifecycle() -> KeelAppBadgeResetResult {
        KeelAppBadgeResetResult {
            ledger_ok: true,
            display_state: APP_BADGE_DISPLAY_CONFIRMED,
        }
    }
    pub(super) fn begin_account_delete() -> bool {
        true
    }
    pub(super) fn mark_inactive() -> bool {
        true
    }
    pub(super) fn write_tombstone_and_bump() {}
    pub(super) fn cleanup_orphans() -> bool {
        true
    }
    pub(super) fn has_blocking_markers() -> bool {
        #[cfg(test)]
        {
            return STUB_MARKERS.with(Cell::get);
        }
        #[cfg(not(test))]
        {
            false
        }
    }
    pub(super) fn current_generation() -> u64 {
        #[cfg(test)]
        {
            return STUB_GENERATION.with(Cell::get);
        }
        #[cfg(not(test))]
        {
            1
        }
    }
    pub(super) fn armed_generation() -> u64 {
        #[cfg(test)]
        {
            return STUB_ARMED.with(Cell::get);
        }
        #[cfg(not(test))]
        {
            0
        }
    }
    pub(super) fn arm_calibration(generation: u64) -> bool {
        #[cfg(test)]
        {
            if generation == 0
                || STUB_MARKERS.with(Cell::get)
                || generation != STUB_GENERATION.with(Cell::get)
            {
                STUB_ARMED.with(|armed| armed.set(0));
                return false;
            }
            STUB_ARMED.with(|armed| armed.set(generation));
            return true;
        }
        #[cfg(not(test))]
        {
            let _ = generation;
            true
        }
    }
    pub(super) fn display_reset_resume_icon_only() -> i64 {
        APP_BADGE_DISPLAY_CONFIRMED
    }
    pub(super) fn display_reset_note_new_session() {}
    pub(super) fn display_reset_pending() -> bool {
        false
    }

    #[cfg(test)]
    pub(super) fn reset_test_state() {
        STUB_GENERATION.with(|generation| generation.set(1));
        STUB_ARMED.with(|armed| armed.set(0));
        STUB_MARKERS.with(|markers| markers.set(false));
    }

    #[cfg(test)]
    pub(super) fn set_test_blocking_markers(present: bool) {
        STUB_MARKERS.with(|markers| markers.set(present));
    }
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

// Wake callbacks (UNUserNotificationCenter delegate in PushBridge.mm) and
// APNs token callbacks arrive on the main queue; the cached-permission
// callback runs on UNUserNotificationCenter completion handlers, which are
// not guaranteed to be on the main queue. `set_*_hook` registers during shell
// setup. The hook slot (Mutex) and its pending replay flag (AtomicBool) are
// deliberately separate, so route (clone hook, then call/store pending) and
// register (replace hook, then replay pending) are not one atomic step: a
// callback racing registration may see the old/None hook or leave `pending`
// set after the replay check. No event is lost, but a token/permission/wake
// notification can wait until a later `set_*_hook` replay (a route with a
// hook present calls the hook without clearing `pending`). Follow-up
// hardening: guard each hook and its pending flag under one mutex (or route
// and replay while holding the slot lock) so a callback cannot miss a hook
// installed concurrently.
static TOKEN_HOOK: Mutex<Option<TokenHook>> = Mutex::new(None);
static PENDING_TOKEN_REFRESH: AtomicBool = AtomicBool::new(false);
static PERMISSION_HOOK: Mutex<Option<PermissionHook>> = Mutex::new(None);
static PENDING_PERMISSION_CHANGE: AtomicBool = AtomicBool::new(false);
static WAKE_HOOK: Mutex<Option<WakeHook>> = Mutex::new(None);
static PENDING_WAKE_HOOK: AtomicBool = AtomicBool::new(false);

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
static APP_BADGE_OPS_LOCK: Mutex<()> = Mutex::new(());
static APP_BADGE_EPOCH: AtomicU64 = AtomicU64::new(1);
static APP_BADGE_DISPLAY_RESET_ATTEMPTED: AtomicBool = AtomicBool::new(false);

fn lock_app_badge_ops() -> std::sync::MutexGuard<'static, ()> {
    APP_BADGE_OPS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn app_badge_flag_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(name)
}

fn app_badge_flag_exists(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        // Unreadable/uninspectable state fails closed as pending.
        Err(_) => true,
    }
}

fn app_badge_flag_exists_at(dir: Option<&Path>, name: &str) -> bool {
    dir.map(|dir| app_badge_flag_exists(&app_badge_flag_path(dir, name)))
        .unwrap_or(false)
}

#[cfg(unix)]
fn sync_app_badge_parent_dir(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    std::fs::File::open(parent)
        .and_then(|dir| dir.sync_all())
        .is_ok()
}

#[cfg(not(unix))]
fn sync_app_badge_parent_dir(_path: &Path) -> bool {
    true
}

fn write_app_badge_flag(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let temp = parent.join(format!(
        ".{name}.tmp-{}-{sequence}",
        std::process::id()
    ));
    let written = (|| -> bool {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let Ok(mut file) = options.open(&temp) else {
            return false;
        };
        use std::io::Write;
        if file.write_all(b"1").is_err() || file.sync_all().is_err() {
            return false;
        }
        drop(file);
        if std::fs::rename(&temp, path).is_err() {
            return false;
        }
        sync_app_badge_parent_dir(path)
    })();
    if !written {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

fn clear_app_badge_flag(path: &Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => sync_app_badge_parent_dir(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn set_app_badge_flag_at(dir: Option<&Path>, name: &str, present: bool) -> bool {
    let Some(dir) = dir else {
        return !present;
    };
    let path = app_badge_flag_path(dir, name);
    if present {
        write_app_badge_flag(&path)
    } else {
        clear_app_badge_flag(&path)
    }
}

fn display_state_pending(state: i64, native_pending: bool) -> bool {
    match state {
        APP_BADGE_DISPLAY_CONFIRMED => native_pending,
        APP_BADGE_DISPLAY_NOT_REQUESTED
        | APP_BADGE_DISPLAY_INITIATED
        | APP_BADGE_DISPLAY_FAILED
        | _ => true,
    }
}

fn persist_display_pending(dir: Option<&Path>, state: i64) -> bool {
    let pending = display_state_pending(state, native::display_reset_pending());
    set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, pending)
}

fn reconcile_display_pending_locked(dir: Option<&Path>) {
    let native_pending = native::display_reset_pending();
    if !native_pending && APP_BADGE_DISPLAY_RESET_ATTEMPTED.load(Ordering::SeqCst) {
        let _ = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, false);
        return;
    }
    if native_pending && !app_badge_flag_exists_at(dir, APP_BADGE_DISPLAY_PENDING_FILE) {
        let _ = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, true);
    }
}

/// Reconciles the persisted display-reset pending flag with the async native
/// state. Never clears delivered notifications.
fn resume_display_reset_if_pending_locked(dir: Option<&Path>) -> bool {
    let persisted = app_badge_flag_exists_at(dir, APP_BADGE_DISPLAY_PENDING_FILE);
    let native_pending = native::display_reset_pending();
    if !persisted && !native_pending {
        if APP_BADGE_DISPLAY_RESET_ATTEMPTED.load(Ordering::SeqCst) {
            let _ = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, false);
        }
        return false;
    }
    if APP_BADGE_DISPLAY_RESET_ATTEMPTED.load(Ordering::SeqCst) && !native_pending {
        let _ = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, false);
        return true;
    }
    let state = native::display_reset_resume_icon_only();
    APP_BADGE_DISPLAY_RESET_ATTEMPTED.store(true, Ordering::SeqCst);
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.display_resumes += 1);
    let _ = persist_display_pending(dir, state);
    true
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AppBadgeTestCounts {
    pub resets: u64,
    pub begins: u64,
    pub inactive: u64,
    pub tombstones: u64,
    pub arms: u64,
    pub display_resumes: u64,
    pub notes: u64,
    pub cleanup_orphans: u64,
    pub canceled_resets: u64,
}

#[cfg(test)]
type BeforeBeginAccountDeleteHook = Box<dyn FnOnce() + Send + 'static>;

#[cfg(test)]
static APP_BADGE_TEST_COUNTS: Mutex<Vec<(PathBuf, AppBadgeTestCounts)>> = Mutex::new(Vec::new());
#[cfg(test)]
static APP_BADGE_TEST_FAIL_RESET: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
#[cfg(test)]
static BEFORE_BEGIN_ACCOUNT_DELETE_HOOK: Mutex<
    Option<(PathBuf, BeforeBeginAccountDeleteHook)>,
> = Mutex::new(None);

#[cfg(test)]
fn set_before_begin_account_delete_hook(
    dir: &Path,
    hook: impl FnOnce() + Send + 'static,
) {
    *BEFORE_BEGIN_ACCOUNT_DELETE_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Some((dir.to_path_buf(), Box::new(hook)));
}

#[cfg(test)]
fn take_before_begin_account_delete_hook(
    dir: Option<&Path>,
) -> Option<BeforeBeginAccountDeleteHook> {
    let mut guard = BEFORE_BEGIN_ACCOUNT_DELETE_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let matches = match (dir, guard.as_ref()) {
        (Some(dir), Some((expected, _))) => dir == expected.as_path(),
        _ => false,
    };
    if matches {
        guard.take().map(|(_, hook)| hook)
    } else {
        None
    }
}

#[cfg(test)]
fn app_badge_test_key(path: Option<&Path>) -> PathBuf {
    path.map(Path::to_path_buf).unwrap_or_default()
}

#[cfg(test)]
fn record_app_badge_count(path: Option<&Path>, update: impl FnOnce(&mut AppBadgeTestCounts)) {
    let key = app_badge_test_key(path);
    let mut guard = APP_BADGE_TEST_COUNTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((_, counts)) = guard.iter_mut().find(|(entry, _)| entry == &key) {
        update(counts);
        return;
    }
    let mut counts = AppBadgeTestCounts::default();
    update(&mut counts);
    guard.push((key, counts));
}

#[cfg(test)]
fn take_app_badge_test_reset_failure(path: Option<&Path>) -> bool {
    let key = app_badge_test_key(path);
    let mut guard = APP_BADGE_TEST_FAIL_RESET
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(position) = guard.iter().position(|entry| entry == &key) {
        guard.remove(position);
        true
    } else {
        false
    }
}

#[cfg(test)]
pub(crate) fn reset_app_badge_test_state_for_path(dir: &Path) {
    let key = dir.to_path_buf();
    let mut counts = APP_BADGE_TEST_COUNTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    counts.retain(|(entry, _)| entry != &key);
    let mut failures = APP_BADGE_TEST_FAIL_RESET
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    failures.retain(|entry| entry != &key);
    *BEFORE_BEGIN_ACCOUNT_DELETE_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    APP_BADGE_DISPLAY_RESET_ATTEMPTED.store(false, Ordering::SeqCst);
    native::reset_test_state();
}

#[cfg(test)]
pub(crate) fn app_badge_test_counts_for_path(dir: &Path) -> AppBadgeTestCounts {
    let key = dir.to_path_buf();
    let guard = APP_BADGE_TEST_COUNTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .iter()
        .find(|(entry, _)| entry == &key)
        .map(|(_, counts)| *counts)
        .unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn set_app_badge_reset_failure_for_test(dir: &Path, fail: bool) {
    let key = dir.to_path_buf();
    let mut guard = APP_BADGE_TEST_FAIL_RESET
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.retain(|entry| entry != &key);
    if fail {
        guard.push(key);
    }
}

pub(crate) fn app_badge_reset_pending(dir: Option<&Path>) -> bool {
    app_badge_flag_exists_at(dir, APP_BADGE_RESET_PENDING_FILE)
}

pub(crate) fn app_badge_account_delete_latched(dir: Option<&Path>) -> bool {
    app_badge_flag_exists_at(dir, APP_BADGE_ACCOUNT_DELETE_LATCH_FILE)
}

pub(crate) fn app_badge_display_pending(dir: Option<&Path>) -> bool {
    app_badge_flag_exists_at(dir, APP_BADGE_DISPLAY_PENDING_FILE)
}

pub(crate) fn app_badge_has_blocking_markers() -> bool {
    native::has_blocking_markers()
}

pub(crate) fn app_badge_blocks_status(dir: Option<&Path>) -> bool {
    app_badge_reset_pending(dir)
        || app_badge_account_delete_latched(dir)
        || native::has_blocking_markers()
}

/// Full lifecycle reset: bumps generation/un-arms, empties the ledger, and
/// initiates icon zero. The persisted ledger-pending flag is cleared only
/// when the native ledger reset succeeded and the flag removal succeeded.
fn reset_app_badge_locked(dir: Option<&Path>, bump_epoch: bool) -> KeelAppBadgeResetResult {
    if bump_epoch {
        APP_BADGE_EPOCH.fetch_add(1, Ordering::SeqCst);
    }
    // Conservatively persist display-pending before the native reset so a
    // process death after the reset cannot leave the icon-zero retry untracked.
    APP_BADGE_DISPLAY_RESET_ATTEMPTED.store(true, Ordering::SeqCst);
    let pre_display_ok = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, true);
    let mut result = native::reset_for_lifecycle();
    #[cfg(test)]
    if take_app_badge_test_reset_failure(dir) {
        result.ledger_ok = false;
        result.display_state = APP_BADGE_DISPLAY_FAILED;
    }
    // Persist the final display state before clearing the ledger pending flag;
    // a failed display write keeps reset pending fail-closed.
    let display_ok = persist_display_pending(dir, result.display_state);
    let mut ledger_ok = result.ledger_ok;
    if ledger_ok {
        if !pre_display_ok
            || !display_ok
            || !set_app_badge_flag_at(dir, APP_BADGE_RESET_PENDING_FILE, false)
        {
            ledger_ok = false;
        }
    }
    if !ledger_ok {
        if !set_app_badge_flag_at(dir, APP_BADGE_RESET_PENDING_FILE, true) {
            crate::log::log_line("keel-ios: app badge reset pending flag could not be persisted");
        }
    }
    result.ledger_ok = ledger_ok;
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.resets += 1);
    result
}

pub(crate) fn reset_app_badge_for_lifecycle(dir: Option<&Path>) -> KeelAppBadgeResetResult {
    let _guard = lock_app_badge_ops();
    reset_app_badge_locked(dir, true)
}

pub(crate) fn begin_account_delete_app_badge(dir: Option<&Path>) -> bool {
    let _guard = lock_app_badge_ops();
    APP_BADGE_EPOCH.fetch_add(1, Ordering::SeqCst);
    // The app-side latch is written before the shared ledger markers; it is
    // the durable evidence even if the account-delete marker files are lost.
    let latch_ok = set_app_badge_flag_at(dir, APP_BADGE_ACCOUNT_DELETE_LATCH_FILE, true);
    // begin_account_delete initiates display reset as well; persist display
    // pending before the native call and only clear reset pending afterwards.
    APP_BADGE_DISPLAY_RESET_ATTEMPTED.store(true, Ordering::SeqCst);
    let pre_display_ok = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, true);
    #[cfg(test)]
    if let Some(hook) = take_before_begin_account_delete_hook(dir) {
        hook();
    }
    let ledger_ok = native::begin_account_delete();
    #[cfg(test)]
    let ledger_ok = if take_app_badge_test_reset_failure(dir) {
        false
    } else {
        ledger_ok
    };
    let display_ok = set_app_badge_flag_at(dir, APP_BADGE_DISPLAY_PENDING_FILE, true);
    let pending_ok = if ledger_ok && pre_display_ok && display_ok {
        set_app_badge_flag_at(dir, APP_BADGE_RESET_PENDING_FILE, false)
    } else {
        if !set_app_badge_flag_at(dir, APP_BADGE_RESET_PENDING_FILE, true) {
            crate::log::log_line("keel-ios: account-delete badge pending flag could not be persisted");
        }
        false
    };
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.begins += 1);
    latch_ok && ledger_ok && pending_ok
}

pub(crate) fn clear_account_delete_app_badge_latch(dir: Option<&Path>) -> bool {
    let _guard = lock_app_badge_ops();
    set_app_badge_flag_at(dir, APP_BADGE_ACCOUNT_DELETE_LATCH_FILE, false)
}

pub(crate) fn mark_app_badge_inactive(dir: Option<&Path>) -> bool {
    let _ = dir;
    let _guard = lock_app_badge_ops();
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.inactive += 1);
    native::mark_inactive()
}

pub(crate) fn cleanup_orphan_app_badges(dir: Option<&Path>) -> bool {
    let _ = dir;
    let _guard = lock_app_badge_ops();
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.cleanup_orphans += 1);
    native::cleanup_orphans()
}

pub(crate) fn arm_app_badge_calibration(dir: Option<&Path>) -> bool {
    let _guard = lock_app_badge_ops();
    let armed = if app_badge_reset_pending(dir)
        || app_badge_account_delete_latched(dir)
        || native::has_blocking_markers()
    {
        // Rejection must not leave an older generation armed.
        let _ = native::arm_calibration(0);
        false
    } else {
        let generation = native::current_generation();
        if generation == 0 {
            let _ = native::arm_calibration(0);
            false
        } else {
            native::arm_calibration(generation)
        }
    };
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.arms += 1);
    armed
}

pub(crate) fn note_new_session_and_resume_display_app_badge(dir: Option<&Path>) {
    let _guard = lock_app_badge_ops();
    APP_BADGE_EPOCH.fetch_add(1, Ordering::SeqCst);
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.notes += 1);
    native::display_reset_note_new_session();
    let _ = resume_display_reset_if_pending_locked(dir);
}

pub(crate) fn resume_app_badge_display_if_pending(dir: Option<&Path>) -> bool {
    let _guard = lock_app_badge_ops();
    reconcile_display_pending_locked(dir);
    resume_display_reset_if_pending_locked(dir)
}

pub(crate) fn retry_app_badge_on_foreground(dir: Option<&Path>) {
    let _guard = lock_app_badge_ops();
    let mut did_reset = false;
    if !app_badge_account_delete_latched(dir) && app_badge_reset_pending(dir) {
        let result = reset_app_badge_locked(dir, true);
        did_reset = true;
        if !result.ledger_ok {
            crate::log::log_line("keel-ios: app badge foreground reset pending");
        }
    }
    reconcile_display_pending_locked(dir);
    if !did_reset {
        let _ = resume_display_reset_if_pending_locked(dir);
    }
}

// Called synchronously from the kernel session event sink, which must stay
// lock-free with respect to messaging/DB locks. The epoch bump, tombstone
// write and pending-flag write therefore run without APP_BADGE_OPS_LOCK and
// are not atomic with the lock_app_badge_ops() paths (e.g. a foreground reset
// or note-new-session can interleave between them); the spawned worker
// re-checks the epoch under the lock and cancels stale work, and the pending
// flag is written fail-closed before it starts. Follow-up hardening:
// serialize the synchronous portion through a dedicated queue/actor so epoch,
// tombstone and flag are published as one ordered step.
pub(crate) fn handle_session_invalidated_app_badge(dir: Option<&Path>) {
    let epoch = APP_BADGE_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    #[cfg(test)]
    record_app_badge_count(dir, |counts| counts.tombstones += 1);
    // Minimal synchronous fail-closed invalidation; the full reset is
    // delivered asynchronously off the kernel event sink.
    native::write_tombstone_and_bump();
    let _ = set_app_badge_flag_at(dir, APP_BADGE_RESET_PENDING_FILE, true);
    let path_owned = dir.map(Path::to_path_buf);
    let _ = std::thread::Builder::new()
        .name("keel-badge-reset".into())
        .spawn(move || {
            let _guard = lock_app_badge_ops();
            if APP_BADGE_EPOCH.load(Ordering::SeqCst) != epoch {
                #[cfg(test)]
                record_app_badge_count(path_owned.as_deref(), |counts| {
                    counts.canceled_resets += 1;
                });
                return;
            }
            let _ = reset_app_badge_locked(path_owned.as_deref(), true);
        });
}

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

type WakeHook = Arc<dyn Fn() + Send + Sync + 'static>;

fn route_wake_hook(hook: Option<&WakeHook>, pending: &AtomicBool) {
    match hook {
        Some(hook) => hook(),
        None => {
            pending.store(true, Ordering::SeqCst);
        }
    }
}

fn replay_pending_wake_hook(hook: Option<&WakeHook>, pending: &AtomicBool) {
    if hook.is_some() && pending.swap(false, Ordering::SeqCst) {
        if let Some(hook) = hook {
            hook();
        }
    }
}

/// Registers the shell's wake handler (the core WS nudge). A tap that arrived
/// before setup finished is replayed once.
pub(crate) fn set_wake_hook(hook: Option<WakeHook>) {
    let current = {
        let mut slot = WAKE_HOOK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = hook;
        slot.clone()
    };
    replay_pending_wake_hook(current.as_ref(), &PENDING_WAKE_HOOK);
}

extern "C" fn on_native_wake(message_id: *const c_char) {
    let message_id = wake_message_id_from_native(message_id);
    // The tap/foreground push proves a message is waiting on the server: nudge
    // the supervisor before any WebView routing so a live socket resumes now.
    let hook = WAKE_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    route_wake_hook(hook.as_ref(), &PENDING_WAKE_HOOK);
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
    use std::time::{Duration, Instant};

    use super::*;

    const VALID_MID: &str = "QkJCQkJCQkJCQkJCQkJCQg";
    const OTHER_MID: &str = "AAAAAAAAAAAAAAAAAAAAAA";

    static BADGE_TEST_SERIAL: Mutex<()> = Mutex::new(());
    static BADGE_TEMP_SEQUENCE: AtomicUsize = AtomicUsize::new(1);

    fn lock_badge_test_serial() -> std::sync::MutexGuard<'static, ()> {
        BADGE_TEST_SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct TempBadgeDir(PathBuf);

    impl TempBadgeDir {
        fn new(name: &str) -> Self {
            let sequence = BADGE_TEMP_SEQUENCE.fetch_add(1, Ordering::SeqCst);
            let mut path = std::env::temp_dir();
            path.push(format!(
                "keel-badge-test-{}-{}-{}",
                std::process::id(),
                name,
                sequence
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create real temp badge dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempBadgeDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn wait_for_badge_count(
        dir: &Path,
        timeout: Duration,
        read: impl Fn(AppBadgeTestCounts) -> u64,
    ) -> AppBadgeTestCounts {
        let deadline = Instant::now() + timeout;
        loop {
            let counts = app_badge_test_counts_for_path(dir);
            if read(counts) > 0 {
                return counts;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for badge background task"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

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
    fn badge_reset_failure_keeps_pending_and_recovers_on_retry() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("reset-failure");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);

        set_app_badge_reset_failure_for_test(dir, true);
        let failed = reset_app_badge_for_lifecycle(Some(dir));
        assert!(!failed.ledger_ok);
        assert_eq!(failed.display_state, APP_BADGE_DISPLAY_FAILED);
        assert!(app_badge_reset_pending(Some(dir)));
        assert!(app_badge_display_pending(Some(dir)));
        assert!(app_badge_blocks_status(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).resets, 1);

        let recovered = reset_app_badge_for_lifecycle(Some(dir));
        assert!(recovered.ledger_ok);
        assert_eq!(recovered.display_state, APP_BADGE_DISPLAY_CONFIRMED);
        assert!(!app_badge_reset_pending(Some(dir)));
        assert!(!app_badge_display_pending(Some(dir)));
        assert!(!app_badge_blocks_status(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).resets, 2);
    }

    #[test]
    fn badge_account_delete_writes_latch_before_native_and_failure_keeps_it() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("account-delete-latch");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);
        let latch_path = dir.join(APP_BADGE_ACCOUNT_DELETE_LATCH_FILE);
        let display_path = dir.join(APP_BADGE_DISPLAY_PENDING_FILE);

        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_RESET_PENDING_FILE,
            true
        ));
        let latch_seen = Arc::new(AtomicBool::new(false));
        let display_seen = Arc::new(AtomicBool::new(false));
        let latch_for_hook = Arc::clone(&latch_seen);
        let display_for_hook = Arc::clone(&display_seen);
        let latch_path_for_hook = latch_path.clone();
        let display_path_for_hook = display_path.clone();
        set_before_begin_account_delete_hook(dir, move || {
            latch_for_hook.store(latch_path_for_hook.exists(), Ordering::SeqCst);
            display_for_hook.store(display_path_for_hook.exists(), Ordering::SeqCst);
        });
        assert!(begin_account_delete_app_badge(Some(dir)));
        assert!(latch_seen.load(Ordering::SeqCst), "latch must exist before native begin");
        assert!(display_seen.load(Ordering::SeqCst), "display pending must exist before native begin");
        assert!(app_badge_account_delete_latched(Some(dir)));
        assert!(app_badge_display_pending(Some(dir)));
        assert!(!app_badge_reset_pending(Some(dir)));
        assert!(app_badge_blocks_status(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).begins, 1);

        assert!(clear_account_delete_app_badge_latch(Some(dir)));
        set_app_badge_reset_failure_for_test(dir, true);
        let latch_seen_failure = Arc::new(AtomicBool::new(false));
        let latch_for_hook = Arc::clone(&latch_seen_failure);
        set_before_begin_account_delete_hook(dir, move || {
            latch_for_hook.store(latch_path.exists(), Ordering::SeqCst);
        });
        assert!(!begin_account_delete_app_badge(Some(dir)));
        assert!(
            latch_seen_failure.load(Ordering::SeqCst),
            "latch must still be written before a failing native begin"
        );
        assert!(app_badge_account_delete_latched(Some(dir)));
        assert!(app_badge_reset_pending(Some(dir)));
        assert!(app_badge_blocks_status(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).begins, 2);
    }

    #[test]
    fn badge_display_pending_resumes_icon_only_across_restart() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("display-resume");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);
        let ops_guard = lock_app_badge_ops();
        assert!(!APP_BADGE_DISPLAY_RESET_ATTEMPTED.load(Ordering::SeqCst));

        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_DISPLAY_PENDING_FILE,
            true
        ));
        assert!(app_badge_display_pending(Some(dir)));

        // Simulated fresh process: persisted flag remains, in-memory attempted
        // latch starts false. The first resume must call native icon-only.
        reconcile_display_pending_locked(Some(dir));
        assert!(resume_display_reset_if_pending_locked(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).display_resumes, 1);
        assert!(!app_badge_display_pending(Some(dir)));

        // Converged flag is not retried again.
        reconcile_display_pending_locked(Some(dir));
        assert!(!resume_display_reset_if_pending_locked(Some(dir)));
        assert_eq!(app_badge_test_counts_for_path(dir).display_resumes, 1);
        drop(ops_guard);
    }

    #[test]
    fn badge_epoch_cancels_stale_invalidation_reset() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("epoch-cancel");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);

        let ops_guard = lock_app_badge_ops();
        handle_session_invalidated_app_badge(Some(dir));
        assert_eq!(app_badge_test_counts_for_path(dir).tombstones, 1);
        assert!(app_badge_reset_pending(Some(dir)));
        APP_BADGE_EPOCH.fetch_add(1, Ordering::SeqCst);
        drop(ops_guard);

        let counts = wait_for_badge_count(dir, Duration::from_secs(5), |counts| {
            counts.canceled_resets
        });
        assert_eq!(counts.canceled_resets, 1);
        assert_eq!(counts.resets, 0, "stale epoch must not run a full reset");
        assert!(app_badge_reset_pending(Some(dir)));
    }

    #[test]
    fn badge_arm_rejection_clears_previously_armed_generation() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("arm-reject");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);

        assert!(arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 1);

        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_RESET_PENDING_FILE,
            true
        ));
        assert!(!arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 0);
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_RESET_PENDING_FILE,
            false
        ));

        assert!(arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 1);
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_ACCOUNT_DELETE_LATCH_FILE,
            true
        ));
        assert!(!arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 0);
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_ACCOUNT_DELETE_LATCH_FILE,
            false
        ));

        assert!(arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 1);
        native::set_test_blocking_markers(true);
        assert!(!arm_app_badge_calibration(Some(dir)));
        assert_eq!(native::armed_generation(), 0);
        native::set_test_blocking_markers(false);
        assert_eq!(app_badge_test_counts_for_path(dir).arms, 6);
    }

    #[test]
    fn badge_blocks_status_reflects_pending_latch_and_markers() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("blocks-status");
        let dir = temp.path();
        reset_app_badge_test_state_for_path(dir);

        assert!(!app_badge_blocks_status(Some(dir)));
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_RESET_PENDING_FILE,
            true
        ));
        assert!(app_badge_blocks_status(Some(dir)));
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_RESET_PENDING_FILE,
            false
        ));
        assert!(!app_badge_blocks_status(Some(dir)));

        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_ACCOUNT_DELETE_LATCH_FILE,
            true
        ));
        assert!(app_badge_blocks_status(Some(dir)));
        assert!(set_app_badge_flag_at(
            Some(dir),
            APP_BADGE_ACCOUNT_DELETE_LATCH_FILE,
            false
        ));
        assert!(!app_badge_blocks_status(Some(dir)));

        native::set_test_blocking_markers(true);
        assert!(app_badge_has_blocking_markers());
        assert!(app_badge_blocks_status(Some(dir)));
        assert!(app_badge_blocks_status(None));
        native::set_test_blocking_markers(false);
        assert!(!app_badge_blocks_status(Some(dir)));
        assert!(!app_badge_blocks_status(None));
    }

    #[test]
    fn badge_reset_without_state_directory_fails_closed() {
        let _serial = lock_badge_test_serial();
        let temp = TempBadgeDir::new("missing-state-dir");
        reset_app_badge_test_state_for_path(temp.path());
        let result = reset_app_badge_for_lifecycle(None);
        assert!(!result.ledger_ok, "missing state dir must be fail-closed");
        assert!(!app_badge_reset_pending(None));
        assert!(app_badge_display_pending(None) == false);
    }

    #[test]
    fn wake_before_hook_is_replayed_once() {
        let pending = AtomicBool::new(false);
        let calls = Arc::new(AtomicUsize::new(0));
        route_wake_hook(None, &pending);
        assert!(pending.load(Ordering::SeqCst));
        let hook: WakeHook = {
            let calls = Arc::clone(&calls);
            Arc::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
            })
        };
        replay_pending_wake_hook(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!pending.load(Ordering::SeqCst));
        replay_pending_wake_hook(Some(&hook), &pending);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "no duplicate replay");
        route_wake_hook(Some(&hook), &pending);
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
