use std::sync::{Arc, Condvar, Mutex};

use keel_platform::{PlatformError, PlatformErrorCode};

/// Tri-state intent stored as a string: missing = Unset (resolves enabled),
/// `"enabled"` = Enabled, `"disabled"` = Disabled. The unpublished dev build's
/// boolean `enabled` key is ignored on read and removed on write/reset: its
/// `false` could not prove an explicit user close, so it migrates to Unset.
const PUSH_INTENT_KEY: &str = "intent";
const PUSH_INTENT_ENABLED: &str = "enabled";
const PUSH_INTENT_DISABLED: &str = "disabled";
const PUSH_LEGACY_ENABLED_KEY: &str = "enabled";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PushIntent {
    Unset,
    Enabled,
    Disabled,
}

impl PushIntent {
    fn value(self) -> Option<&'static str> {
        match self {
            Self::Unset => None,
            Self::Enabled => Some(PUSH_INTENT_ENABLED),
            Self::Disabled => Some(PUSH_INTENT_DISABLED),
        }
    }

    fn enabled(self) -> bool {
        !matches!(self, Self::Disabled)
    }
}

/// Splits the Kotlin `"status|canRequest"` encoding returned by the
/// notification permission bridge.
pub(crate) fn parse_permission(raw: &str) -> (String, bool) {
    let mut parts = raw.split('|');
    let status = parts.next().unwrap_or("unknown").to_string();
    let can_request = parts.next() == Some("1");
    (status, can_request)
}

fn internal_error() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

fn notification_denied() -> PlatformError {
    PlatformError::new(PlatformErrorCode::NotificationDenied)
}

pub(crate) trait PushBackend: Send + Sync {
    fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError>;
    fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError>;
    fn permission_raw(&self) -> Result<String, PlatformError>;
    fn request_permission_raw(&self) -> Result<String, PlatformError>;
}

fn load_intent(backend: &dyn PushBackend) -> Result<PushIntent, PlatformError> {
    let raw = backend.get_string(PUSH_INTENT_KEY)?;
    match raw.as_deref() {
        None => Ok(PushIntent::Unset),
        Some(PUSH_INTENT_ENABLED) => Ok(PushIntent::Enabled),
        Some(PUSH_INTENT_DISABLED) => Ok(PushIntent::Disabled),
        // Only a missing key is Unset; any other stored value is corrupt
        // and fails closed rather than defaulting to enabled.
        Some(_) => Err(internal_error()),
    }
}

fn store_intent(backend: &dyn PushBackend, intent: PushIntent) -> Result<(), PlatformError> {
    let mut removes = vec![PUSH_LEGACY_ENABLED_KEY];
    let puts = match intent.value() {
        Some(value) => vec![(PUSH_INTENT_KEY, value)],
        None => {
            removes.push(PUSH_INTENT_KEY);
            Vec::new()
        }
    };
    backend.apply(&removes, &puts)
}

#[derive(Default)]
struct PushOps {
    generation: u64,
    next_prompt_id: u64,
    active_prompt: Option<ActivePushPrompt>,
}

struct ActivePushPrompt {
    id: u64,
    waiters: usize,
    result: Option<Result<(), PlatformError>>,
}

pub(crate) struct PushIntentController {
    backend: Arc<dyn PushBackend>,
    ops: Mutex<PushOps>,
    wake: Condvar,
}

impl PushIntentController {
    pub(crate) fn new(backend: Arc<dyn PushBackend>) -> Self {
        Self {
            backend,
            ops: Mutex::new(PushOps::default()),
            wake: Condvar::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PushOps> {
        match self.ops.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Read-only resolved intent. Any storage error or corrupt value fails
    /// closed to `false` without overwriting the stored state.
    pub(crate) fn status_enabled(&self) -> bool {
        load_intent(self.backend.as_ref())
            .map(PushIntent::enabled)
            .unwrap_or(false)
    }

    pub(crate) fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        if enabled {
            self.request_permission_blocking()
        } else {
            self.disable()
        }
    }

    /// Clears the explicit intent back to Unset and invalidates any in-flight
    /// prompt so its late callback cannot write Enabled.
    pub(crate) fn reset_intent(&self) -> Result<(), PlatformError> {
        let mut ops = self.lock();
        ops.generation = ops.generation.wrapping_add(1);
        let result = store_intent(self.backend.as_ref(), PushIntent::Unset);
        drop(ops);
        result
    }

    fn disable(&self) -> Result<(), PlatformError> {
        // Explicit close lands immediately, even while an OS prompt is in
        // flight: bumping the generation makes that late callback skip writing
        // Enabled.
        let mut ops = self.lock();
        ops.generation = ops.generation.wrapping_add(1);
        let result = store_intent(self.backend.as_ref(), PushIntent::Disabled);
        drop(ops);
        result
    }

    fn request_permission_blocking(&self) -> Result<(), PlatformError> {
        let mut ops = self.lock();

        if let Some(active) = ops.active_prompt.as_mut() {
            if let Some(result) = active.result {
                return result;
            }
            // A system prompt is already in flight: coalesce this duplicate
            // call into its outcome instead of opening a second dialog.
            active.waiters += 1;
            let prompt_id = active.id;
            loop {
                let Some(active) = ops.active_prompt.as_mut() else {
                    return Err(internal_error());
                };
                if active.id != prompt_id {
                    return Err(internal_error());
                }
                if let Some(result) = active.result {
                    active.waiters -= 1;
                    if active.waiters == 0 {
                        ops.active_prompt = None;
                    }
                    drop(ops);
                    self.wake.notify_all();
                    return result;
                }
                ops = match self.wake.wait(ops) {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
        }

        let generation = ops.generation;
        let intent = load_intent(self.backend.as_ref())?;
        let raw = self.backend.permission_raw()?;
        let (status, can_request) = parse_permission(&raw);
        match status.as_str() {
            "granted" => {
                // Disabled -> Enabled only after OS permission is held.
                return if matches!(intent, PushIntent::Disabled) {
                    store_intent(self.backend.as_ref(), PushIntent::Enabled)
                } else {
                    Ok(())
                };
            }
            // Android 13+ user-initiated retry while the system still offers a
            // dialog (UI enforces the >=7-day cooldown); permanent denial never
            // prompts again.
            "notDetermined" | "denied" if can_request => {}
            "denied" => return Err(notification_denied()),
            _ => return Err(internal_error()),
        }

        let prompt_id = ops.next_prompt_id.wrapping_add(1);
        ops.next_prompt_id = prompt_id;
        ops.active_prompt = Some(ActivePushPrompt {
            id: prompt_id,
            waiters: 0,
            result: None,
        });
        let was_disabled = matches!(intent, PushIntent::Disabled);
        drop(ops);

        let prompt_result = (|| -> Result<(), PlatformError> {
            let raw = self.backend.request_permission_raw()?;
            let (status, _) = parse_permission(&raw);
            match status.as_str() {
                "granted" => Ok(()),
                "denied" => Err(notification_denied()),
                _ => Err(internal_error()),
            }
        })();

        let mut ops = self.lock();
        let explicit_change_won = ops.generation != generation;
        let mut final_result = prompt_result;
        if !explicit_change_won && final_result.is_ok() && was_disabled {
            // The user explicitly re-enabled from Disabled: only a granted OS
            // prompt writes Enabled. Denial keeps Disabled.
            final_result = store_intent(self.backend.as_ref(), PushIntent::Enabled);
        }
        if let Some(active) = ops.active_prompt.as_mut() {
            if active.id == prompt_id {
                active.result = Some(final_result);
                if active.waiters == 0 {
                    ops.active_prompt = None;
                }
            }
        }
        self.wake.notify_all();
        drop(ops);
        final_result
    }

    #[cfg(test)]
    fn active_waiters(&self) -> Option<usize> {
        self.lock().active_prompt.as_ref().map(|active| active.waiters)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::thread;
    use std::time::{Duration, Instant};

    enum FakeValue {
        Str(String),
        Bool(bool),
    }

    #[derive(Default)]
    struct FakeInner {
        prefs: HashMap<String, FakeValue>,
        read_error: bool,
        apply_fail: bool,
        permission_raw: String,
        prompt_result: String,
        apply_attempts: usize,
        prompt_calls: usize,
        puts_history: Vec<(String, String)>,
    }

    #[derive(Default)]
    struct PromptGate {
        entered: bool,
        block: bool,
        release: bool,
    }

    struct FakeBackend {
        inner: Mutex<FakeInner>,
        gate: Mutex<PromptGate>,
        gate_wake: Condvar,
    }

    impl Default for FakeBackend {
        fn default() -> Self {
            Self {
                inner: Mutex::new(FakeInner {
                    permission_raw: "notDetermined|1".to_string(),
                    prompt_result: "denied|0".to_string(),
                    ..FakeInner::default()
                }),
                gate: Mutex::new(PromptGate::default()),
                gate_wake: Condvar::new(),
            }
        }
    }

    impl FakeBackend {
        fn set_raw_intent(&self, value: Option<&str>) {
            let mut inner = self.inner.lock().unwrap();
            match value {
                Some(value) => {
                    inner.prefs.insert(
                        PUSH_INTENT_KEY.to_string(),
                        FakeValue::Str(value.to_string()),
                    );
                }
                None => {
                    inner.prefs.remove(PUSH_INTENT_KEY);
                }
            }
        }

        fn set_legacy_enabled_bool(&self, value: bool) {
            self.inner
                .lock()
                .unwrap()
                .prefs
                .insert(PUSH_LEGACY_ENABLED_KEY.to_string(), FakeValue::Bool(value));
        }

        fn set_permission_raw(&self, value: &str) {
            self.inner.lock().unwrap().permission_raw = value.to_string();
        }

        fn set_prompt_result(&self, value: &str) {
            self.inner.lock().unwrap().prompt_result = value.to_string();
        }

        fn set_read_error(&self, value: bool) {
            self.inner.lock().unwrap().read_error = value;
        }

        fn set_apply_fail(&self, value: bool) {
            self.inner.lock().unwrap().apply_fail = value;
        }

        fn block_prompt(&self) {
            self.gate.lock().unwrap().block = true;
        }

        fn wait_prompt_started(&self) {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut gate = self.gate.lock().unwrap();
            while !gate.entered {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "permission prompt did not start");
                let (next, _) = self.gate_wake.wait_timeout(gate, remaining).unwrap();
                gate = next;
            }
        }

        fn release_prompt(&self) {
            self.gate.lock().unwrap().release = true;
            self.gate_wake.notify_all();
        }

        fn raw_intent(&self) -> Option<String> {
            let inner = self.inner.lock().unwrap();
            match inner.prefs.get(PUSH_INTENT_KEY) {
                Some(FakeValue::Str(value)) => Some(value.clone()),
                Some(FakeValue::Bool(_)) => panic!("intent must never be stored as a boolean"),
                None => None,
            }
        }

        fn has_legacy_bool(&self) -> bool {
            matches!(
                self.inner
                    .lock()
                    .unwrap()
                    .prefs
                    .get(PUSH_LEGACY_ENABLED_KEY),
                Some(FakeValue::Bool(_))
            )
        }

        fn snapshot(&self) -> Vec<(String, String)> {
            let inner = self.inner.lock().unwrap();
            let mut entries: Vec<_> = inner
                .prefs
                .iter()
                .map(|(key, value)| {
                    let value = match value {
                        FakeValue::Str(value) => format!("s:{value}"),
                        FakeValue::Bool(value) => format!("b:{value}"),
                    };
                    (key.clone(), value)
                })
                .collect();
            entries.sort();
            entries
        }

        fn apply_attempts(&self) -> usize {
            self.inner.lock().unwrap().apply_attempts
        }

        fn prompt_calls(&self) -> usize {
            self.inner.lock().unwrap().prompt_calls
        }

        fn puts_history(&self) -> Vec<(String, String)> {
            self.inner.lock().unwrap().puts_history.clone()
        }
    }

    impl PushBackend for FakeBackend {
        fn get_string(&self, key: &str) -> Result<Option<String>, PlatformError> {
            let inner = self.inner.lock().unwrap();
            if inner.read_error {
                return Err(internal_error());
            }
            match inner.prefs.get(key) {
                None => Ok(None),
                Some(FakeValue::Str(value)) => Ok(Some(value.clone())),
                // Android SharedPreferences.getString throws when the key
                // holds a boolean; surface the same failure.
                Some(FakeValue::Bool(_)) => Err(internal_error()),
            }
        }

        fn apply(&self, removes: &[&str], puts: &[(&str, &str)]) -> Result<(), PlatformError> {
            let mut inner = self.inner.lock().unwrap();
            inner.apply_attempts += 1;
            if inner.apply_fail {
                return Err(internal_error());
            }
            for key in removes {
                inner.prefs.remove(*key);
            }
            for (key, value) in puts {
                inner.puts_history.push(((*key).to_string(), (*value).to_string()));
                inner.prefs.insert(
                    (*key).to_string(),
                    FakeValue::Str((*value).to_string()),
                );
            }
            Ok(())
        }

        fn permission_raw(&self) -> Result<String, PlatformError> {
            Ok(self.inner.lock().unwrap().permission_raw.clone())
        }

        fn request_permission_raw(&self) -> Result<String, PlatformError> {
            let result = {
                let mut inner = self.inner.lock().unwrap();
                inner.prompt_calls += 1;
                inner.prompt_result.clone()
            };
            let mut gate = self.gate.lock().unwrap();
            gate.entered = true;
            self.gate_wake.notify_all();
            while gate.block && !gate.release {
                gate = self.gate_wake.wait(gate).unwrap();
            }
            drop(gate);
            Ok(result)
        }
    }

    fn controller_with(backend: &Arc<FakeBackend>) -> Arc<PushIntentController> {
        let backend: Arc<dyn PushBackend> = backend.clone();
        Arc::new(PushIntentController::new(backend))
    }

    fn wait_for_waiters(controller: &PushIntentController, expected: usize) {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if controller.active_waiters() == Some(expected) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "in-flight prompt did not reach {expected} waiter(s)"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn tri_state_load_store_and_legacy_boolean_are_handled() {
        let backend = Arc::new(FakeBackend::default());
        let controller = controller_with(&backend);

        // Missing key = Unset, resolving enabled=true.
        assert!(controller.status_enabled());

        // The unpublished dev boolean is ignored and fails to an Unset default.
        backend.set_legacy_enabled_bool(false);
        assert!(controller.status_enabled());
        assert!(backend.has_legacy_bool());

        // Explicit disable writes Disabled and removes the legacy key.
        controller.set_enabled(false).expect("disable");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert!(!backend.has_legacy_bool());
        assert!(!controller.status_enabled());

        // Explicit Enabled resolves true.
        backend.set_raw_intent(Some("enabled"));
        assert!(controller.status_enabled());

        // Reset clears the intent key back to Unset and removes legacy state.
        backend.set_legacy_enabled_bool(false);
        controller.reset_intent().expect("reset");
        assert_eq!(backend.raw_intent(), None);
        assert!(!backend.has_legacy_bool());
        assert!(controller.status_enabled());
    }

    #[test]
    fn status_and_enable_fail_closed_on_read_error_and_unknown_value() {
        for (intent, read_error) in [(Some("garbage"), false), (Some("disabled"), true)] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(intent);
            backend.set_read_error(read_error);
            let controller = controller_with(&backend);
            let before = backend.snapshot();

            assert!(!controller.status_enabled());
            assert_eq!(backend.snapshot(), before);
            assert_eq!(backend.apply_attempts(), 0);

            let error = controller
                .set_enabled(true)
                .expect_err("read failure must not prompt or write");
            assert_eq!(error.code(), PlatformErrorCode::Internal);
            assert_eq!(backend.prompt_calls(), 0);
            assert_eq!(backend.apply_attempts(), 0);
            assert_eq!(backend.snapshot(), before);
        }
    }

    #[test]
    fn commit_failure_surfaces_error_and_preserves_stored_state() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_apply_fail(true);
        let controller = controller_with(&backend);
        let before = backend.snapshot();

        assert_eq!(
            controller.set_enabled(false).expect_err("commit failed").code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);

        backend.set_permission_raw("granted|1");
        assert_eq!(
            controller.set_enabled(true).expect_err("commit failed").code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);

        assert_eq!(
            controller.reset_intent().expect_err("commit failed").code(),
            PlatformErrorCode::Internal
        );
        assert_eq!(backend.snapshot(), before);
    }

    #[test]
    fn disabled_explicit_enable_writes_enabled_only_after_grant() {
        // OS permission already held: write Enabled without prompting.
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("granted|1");
        let controller = controller_with(&backend);
        controller.set_enabled(true).expect("granted enable");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 0);

        // Not determined -> system prompt granted: write Enabled.
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("notDetermined|1");
        backend.set_prompt_result("granted|1");
        let controller = controller_with(&backend);
        controller.set_enabled(true).expect("prompt grant");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 1);

        // User-initiated retry after denial when the OS still allows a prompt.
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("denied|1");
        backend.set_prompt_result("granted|1");
        let controller = controller_with(&backend);
        controller.set_enabled(true).expect("retry grant");
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(backend.prompt_calls(), 1);
    }

    #[test]
    fn disabled_explicit_enable_stays_disabled_when_prompt_denied() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("notDetermined|1");
        backend.set_prompt_result("denied|0");
        let controller = controller_with(&backend);
        let error = controller.set_enabled(true).expect_err("denied");
        assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert_eq!(backend.prompt_calls(), 1);
        assert!(!controller.status_enabled());
    }

    #[test]
    fn permanent_denial_returns_notification_denied_without_prompting() {
        for initial in [None, Some("disabled")] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(initial);
            backend.set_permission_raw("denied|0");
            let controller = controller_with(&backend);
            let before = backend.snapshot();

            let error = controller.set_enabled(true).expect_err("permanent denial");
            assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
            assert_eq!(backend.prompt_calls(), 0);
            assert_eq!(backend.apply_attempts(), 0);
            assert_eq!(backend.snapshot(), before);
            assert_eq!(controller.status_enabled(), initial != Some("disabled"));
        }
    }

    #[test]
    fn unset_and_enabled_keep_intent_on_denial() {
        for initial in [None, Some("enabled")] {
            let backend = Arc::new(FakeBackend::default());
            backend.set_raw_intent(initial);
            backend.set_permission_raw("notDetermined|1");
            backend.set_prompt_result("denied|0");
            let controller = controller_with(&backend);

            let error = controller.set_enabled(true).expect_err("denied");
            assert_eq!(error.code(), PlatformErrorCode::NotificationDenied);
            assert_eq!(backend.raw_intent().as_deref(), initial);
            assert!(controller.status_enabled());
            assert_eq!(backend.prompt_calls(), 1);
        }
    }

    #[test]
    fn malformed_permission_state_fails_closed_without_prompting() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("garbage");
        let controller = controller_with(&backend);
        let before = backend.snapshot();

        let error = controller.set_enabled(true).expect_err("malformed state");
        assert_eq!(error.code(), PlatformErrorCode::Internal);
        assert_eq!(backend.prompt_calls(), 0);
        assert_eq!(backend.apply_attempts(), 0);
        assert_eq!(backend.snapshot(), before);
    }

    #[test]
    fn concurrent_enable_requests_coalesce_into_one_prompt() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("notDetermined|1");
        backend.set_prompt_result("granted|1");
        backend.block_prompt();
        let controller = controller_with(&backend);

        let first = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_prompt_started();
        let second = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        wait_for_waiters(&controller, 1);
        assert_eq!(backend.prompt_calls(), 1);

        backend.release_prompt();
        first.join().unwrap().expect("first enable");
        second.join().unwrap().expect("second enable");
        assert_eq!(backend.prompt_calls(), 1);
        assert_eq!(backend.raw_intent().as_deref(), Some("enabled"));
        assert_eq!(controller.active_waiters(), None);
    }

    #[test]
    fn explicit_disable_wins_over_late_permission_grant() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("notDetermined|1");
        backend.set_prompt_result("granted|1");
        backend.block_prompt();
        let controller = controller_with(&backend);

        let pending = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_prompt_started();
        controller.set_enabled(false).expect("explicit close");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));

        backend.release_prompt();
        pending.join().unwrap().expect("late callback result");
        assert_eq!(backend.raw_intent().as_deref(), Some("disabled"));
        assert!(
            !backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == PUSH_INTENT_ENABLED),
            "late callback must not write Enabled after explicit close"
        );
    }

    #[test]
    fn reset_wins_over_late_permission_grant() {
        let backend = Arc::new(FakeBackend::default());
        backend.set_raw_intent(Some("disabled"));
        backend.set_permission_raw("notDetermined|1");
        backend.set_prompt_result("granted|1");
        backend.block_prompt();
        let controller = controller_with(&backend);

        let pending = {
            let controller = Arc::clone(&controller);
            thread::spawn(move || controller.set_enabled(true))
        };
        backend.wait_prompt_started();
        controller.reset_intent().expect("reset");

        backend.release_prompt();
        pending.join().unwrap().expect("late callback result");
        assert_eq!(backend.raw_intent(), None);
        assert!(
            !backend
                .puts_history()
                .iter()
                .any(|(key, value)| key == PUSH_INTENT_KEY && value == PUSH_INTENT_ENABLED),
            "late callback must not write Enabled after reset"
        );
    }
}
