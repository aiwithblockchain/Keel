//! Push registration sync, gating, and logout unregistration.
//!
//! The kernel never sends a push token to JavaScript, events, logs, or error
//! messages. Tokens only leave the device in the authenticated
//! `POST /v1/devices/push` request body.

use std::fs;
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::push::{NotificationPermission, PushState};
use serde::{Deserialize, Serialize};
use serde_json::json;
use zeroize::Zeroizing;

use crate::messaging::MessagingService;
use crate::messaging::transport::HttpMethod;

const PUSH_ENDPOINT: &str = "/v1/devices/push";
/// Best-effort bound for one push sync attempt (also bounds logout).
const PUSH_HTTP_TIMEOUT: Duration = Duration::from_secs(2);

static PUSH_STATE_TMP: AtomicU64 = AtomicU64::new(0);

/// The platform tag fixed for the build that produced a push token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushPlatform {
    Ios,
    Android,
}

impl PushPlatform {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ios => "ios",
            Self::Android => "android",
        }
    }
}

/// The OS-issued token plus its platform, read from the shell on demand.
///
/// Deliberately has no `Debug` or `Display`: the token must never be printed.
pub struct PushRegistration {
    pub platform: PushPlatform,
    pub token: Zeroizing<String>,
}

struct PushSyncKey {
    platform: PushPlatform,
    token: Zeroizing<String>,
    enabled: bool,
    address: Option<String>,
}

impl PushSyncKey {
    fn new(platform: PushPlatform, token: String, enabled: bool, address: Option<String>) -> Self {
        Self {
            platform,
            token: Zeroizing::new(token),
            enabled,
            address,
        }
    }

    fn matches(&self, other: &Self) -> bool {
        self.platform == other.platform
            && self.token.as_str() == other.token.as_str()
            && self.enabled == other.enabled
            && self.address == other.address
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PushStateFile {
    #[serde(default)]
    pending_unregister: bool,
    /// Non-sensitive flag: whether this install last succeeded registering
    /// `enabled:true` with the server. Used to decide whether a permission
    /// loss must send `{enabled:false}`.
    #[serde(default)]
    registered: bool,
}

struct PushStoreState {
    pending_unregister: bool,
    registered: bool,
    /// In-memory dedupe only; the token is never persisted here.
    last_success: Option<PushSyncKey>,
}

pub(crate) struct PushStateStore {
    path: PathBuf,
    state: Mutex<PushStoreState>,
}

impl PushStateStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        // Missing means a clean first run. Any unreadable/corrupt marker fails
        // closed as pending so a device retries unregistration.
        let (pending_unregister, registered) = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<PushStateFile>(&bytes) {
                Ok(file) => (file.pending_unregister, file.registered),
                Err(_) => (true, false),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (false, false),
            Err(_) => (true, false),
        };
        Self {
            path,
            state: Mutex::new(PushStoreState {
                pending_unregister,
                registered,
                last_success: None,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PushStoreState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn pending_unregister(&self) -> bool {
        self.lock().pending_unregister
    }

    pub(crate) fn registered(&self) -> bool {
        self.lock().registered
    }

    fn persist_state(&self, state: &PushStoreState) {
        let file = PushStateFile {
            pending_unregister: state.pending_unregister,
            registered: state.registered,
        };
        match serde_json::to_vec(&file) {
            Ok(bytes) => {
                if let Err(error) = self.persist(&bytes) {
                    // Sanitized warning: never include the path or any payload.
                    keel_core::log::write(format_args!(
                        "keel-push: warning state persist failed kind={:?}",
                        error.kind()
                    ));
                }
            }
            Err(_) => {
                keel_core::log::write(format_args!("keel-push: warning state encode failed"));
            }
        }
    }

    pub(crate) fn set_pending_unregister(&self, pending: bool) {
        let mut state = self.lock();
        if state.pending_unregister == pending {
            return;
        }
        state.pending_unregister = pending;
        self.persist_state(&state);
    }

    pub(crate) fn set_registered(&self, registered: bool) {
        let mut state = self.lock();
        if state.registered == registered {
            return;
        }
        state.registered = registered;
        self.persist_state(&state);
    }

    fn persist(&self, bytes: &[u8]) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let suffix = PUSH_STATE_TMP.fetch_add(1, Ordering::Relaxed);
        let tmp = self.path.with_file_name(format!(
            "push-state.json.tmp-{}-{suffix}",
            std::process::id()
        ));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| -> std::io::Result<()> {
            let mut file = options.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &self.path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    fn last_success_matches(&self, key: &PushSyncKey) -> bool {
        self.lock()
            .last_success
            .as_ref()
            .is_some_and(|last| last.matches(key))
    }

    fn record_success(&self, key: PushSyncKey) {
        self.lock().last_success = Some(key);
    }

    pub(crate) fn clear_last_success(&self) {
        self.lock().last_success = None;
    }
}

impl MessagingService {
    /// Read-only push state (`push_status`): persisted shell intent plus OS
    /// permission/token availability. Never touches the network.
    pub fn push_status(&self) -> PushState {
        self.vault().push_status()
    }

    /// `push_set_enabled { enabled }`.
    ///
    /// Requires an unlocked vault. Enabling requires an open network gate and
    /// returns `NETWORK` immediately otherwise: it never persists/changes the
    /// intent, requests OS permission, calls platform registration, or sends
    /// HTTP. With the gate open, enabling calls the platform ensure path:
    /// `undetermined` permission asks the OS, granted registers, and denial
    /// returns `NOTIFICATION_DENIED` while the app intent stays `true` for
    /// Unset/Enabled (`permission=denied`; `token_available` stays true when
    /// the OS still holds a token). Disabling does not require the network: it
    /// persists `enabled=false` through the platform (keeping OS
    /// permission/token), then best-effort unregisters, leaving a persisted
    /// pending marker when offline or gated so a later trigger retries it.
    /// The kernel never writes `PushState` itself.
    pub async fn push_set_enabled(&self, enabled: bool) -> Result<PushState, CommandError> {
        if !self.vault().is_unlocked() {
            return Err(CommandError::new(ErrorCode::VaultLocked));
        }
        if enabled && self.require_network().is_err() {
            return Err(CommandError::new(ErrorCode::Network));
        }
        if let Err(error) = self.vault().set_push_enabled(enabled).await {
            if enabled && error.code == ErrorCode::NotificationDenied {
                // Denial does not flip the app-level intent; if a prior
                // registration exists and a token is still obtainable,
                // best-effort unregister so the server stops delivering.
                let _ = tokio::time::timeout(PUSH_HTTP_TIMEOUT, self.sync_push_once(false)).await;
            }
            return Err(error);
        }
        if enabled {
            self.vault().push_store().clear_last_success();
            // The explicit platform ensure already ran above; this sync only
            // unregisters pending or registers a token that is available.
            let _ = tokio::time::timeout(PUSH_HTTP_TIMEOUT, self.sync_push_complete(false)).await;
        } else {
            self.push_handle_disabled().await;
        }
        Ok(self.push_status())
    }

    /// Shell callback for an OS token refresh (APNs/FCM). Never returns a
    /// token and never fails the caller; registration happens only when the
    /// app intent is enabled, OS permission is granted, the user is logged in,
    /// and the network gate is open. A disabled app with a pending unregister
    /// sends only `{enabled:false}` with the refreshed token; `enabled=true`
    /// with permission not granted unregisters a prior registration instead
    /// of registering. No request is made when conditions are unmet.
    pub async fn on_push_token_refreshed(&self) {
        let _ = tokio::time::timeout(PUSH_HTTP_TIMEOUT, self.sync_push_complete(true)).await;
    }

    /// Trigger an idempotent registration/unregistration sync (login,
    /// network gate opening, foreground resume, permission recovery, token
    /// refresh). Never prompts for OS permission and never registers while the
    /// gate is closed or permission is not granted.
    pub async fn sync_push_registration(&self) {
        let _ = tokio::time::timeout(PUSH_HTTP_TIMEOUT, self.sync_push_complete(true)).await;
    }

    async fn sync_push_complete(&self, ensure_platform: bool) {
        if !self.vault().is_unlocked() {
            return;
        }
        let store = self.vault().push_store();
        let had_pending = store.pending_unregister();
        self.sync_push_once(ensure_platform).await;
        let state = self.push_status();
        if had_pending
            && !store.pending_unregister()
            && state.enabled
            && matches!(state.permission, NotificationPermission::Granted)
        {
            self.sync_push_once(ensure_platform).await;
        }
    }

    async fn sync_push_once(&self, ensure_platform: bool) {
        if !self.vault().is_unlocked() {
            return;
        }
        let store = self.vault().push_store();

        if store.pending_unregister() {
            let Some(registration) = self.vault().push_registration() else {
                // The token is no longer obtainable: nothing can be sent.
                store.set_pending_unregister(false);
                store.set_registered(false);
                return;
            };
            if self.require_network().is_err() || self.push_logged_in().is_none() {
                return;
            }
            if self.push_post(false, &registration).await.is_ok() {
                store.set_pending_unregister(false);
                store.set_registered(false);
                store.clear_last_success();
            }
            // The unregister path never sends `enabled:true`; the caller
            // re-runs registration only after pending is clear and permission
            // is granted.
            return;
        }

        let state = self.push_status();
        if !state.enabled {
            return;
        }
        if !matches!(state.permission, NotificationPermission::Granted) {
            if let Some(registration) = self.vault().push_registration() {
                self.push_handle_permission_unavailable(&registration, store)
                    .await;
            }
            return;
        }
        if !state.token_available {
            if ensure_platform && self.require_network().is_ok() {
                // Auto paths may ask the platform to ensure OS registration
                // only when permission is already granted and no token exists
                // yet; this never prompts for permission. Registration is
                // asynchronous: there is no token to POST yet, so return and
                // let the platform's token callback trigger the next sync via
                // `on_push_token_refreshed`.
                let _ = self.vault().set_push_enabled(true).await;
            }
            return;
        }
        if self.require_network().is_err() {
            return;
        }
        let Some(status) = self.push_logged_in() else {
            return;
        };
        let Some(registration) = self.vault().push_registration() else {
            return;
        };
        let key = PushSyncKey::new(
            registration.platform,
            registration.token.as_str().to_owned(),
            true,
            status.address,
        );
        if store.last_success_matches(&key) {
            return;
        }
        if self.push_post(true, &registration).await.is_ok() {
            store.set_pending_unregister(false);
            store.set_registered(true);
            store.record_success(key);
        }
    }

    /// Permission is not granted while the app-level intent stays `true`.
    /// A device that previously registered (or had a pending unregister)
    /// stops server delivery with `{enabled:false}`; failures or a closed gate
    /// persist `pending_unregister` for later retry. The app intent is never
    /// changed here.
    async fn push_handle_permission_unavailable(
        &self,
        registration: &PushRegistration,
        store: &PushStateStore,
    ) {
        if !store.registered() && !store.pending_unregister() {
            return;
        }
        if self.require_network().is_err() || self.push_logged_in().is_none() {
            store.set_pending_unregister(true);
            return;
        }
        if self.push_post(false, registration).await.is_ok() {
            store.set_pending_unregister(false);
            store.set_registered(false);
            store.clear_last_success();
        } else {
            store.set_pending_unregister(true);
        }
    }

    async fn push_handle_disabled(&self) {
        let Some(registration) = self.vault().push_registration() else {
            let store = self.vault().push_store();
            store.set_pending_unregister(false);
            store.set_registered(false);
            store.clear_last_success();
            return;
        };
        let store = self.vault().push_store();
        store.clear_last_success();
        if self.require_network().is_err() || self.push_logged_in().is_none() {
            store.set_pending_unregister(true);
            return;
        }
        let sent = matches!(
            tokio::time::timeout(PUSH_HTTP_TIMEOUT, self.push_post(false, &registration)).await,
            Ok(Ok(()))
        );
        store.set_pending_unregister(!sent);
        if sent {
            store.set_registered(false);
        }
    }

    async fn push_post(
        &self,
        enabled: bool,
        registration: &PushRegistration,
    ) -> Result<(), CommandError> {
        self.push_post_with(enabled, registration, true).await
    }

    /// Logout path: never refresh and never wait on `refresh_guard`, which
    /// the caller already holds; a 401 is abandoned as a bounded failure.
    async fn push_post_no_refresh(
        &self,
        enabled: bool,
        registration: &PushRegistration,
    ) -> Result<(), CommandError> {
        self.push_post_with(enabled, registration, false).await
    }

    async fn push_post_with(
        &self,
        enabled: bool,
        registration: &PushRegistration,
        allow_refresh: bool,
    ) -> Result<(), CommandError> {
        self.require_network()?;
        // The JSON body is a request-lifetime copy (matching every other JSON
        // command); it is never logged or persisted and is dropped after the
        // request. The stored/returned token copies stay zeroized.
        let body = json!({
            "platform": registration.platform.as_str(),
            "token": registration.token.as_str(),
            "enabled": enabled,
        });
        if allow_refresh {
            self.authorized_json(HttpMethod::Post, PUSH_ENDPOINT, Some(&body))
                .await
                .map(|_| ())
        } else {
            self.authorized_json_no_refresh(HttpMethod::Post, PUSH_ENDPOINT, Some(&body))
                .await
                .map(|_| ())
        }
    }

    fn push_logged_in(&self) -> Option<keel_contracts::messaging::SessionStatus> {
        let status = self.session_status().ok()?;
        status.logged_in.then_some(status)
    }

    /// Best-effort unregister before explicit logout clears the session.
    ///
    /// `session_logout` is synchronous and runs off the async runtime; a
    /// short-lived worker runtime bounds the request so offline/failed HTTP
    /// never blocks logout. Failures leave the local logout untouched.
    pub(crate) fn push_unregister_before_logout(&self) {
        let _ = self.push_unregister_best_effort_blocking(true);
    }

    /// Best-effort unregister before a local erase (local-only account delete
    /// or reset entry). The shell must call this while the network gate is
    /// still open and before clearing credentials; the bounded request never
    /// blocks the erase, and failure or a closed gate leaves the known
    /// residual handled by later service-side/login cleanup.
    pub fn push_unregister_before_local_erase(&self) {
        let _ = self.push_unregister_best_effort_blocking(false);
    }

    /// Reset kernel push bookkeeping after a local erase: clear the
    /// `pending_unregister` marker, the registered hint, and the in-memory
    /// dedupe. The shell separately resets the platform intent to its default
    /// (clearing any explicit disabled record so `enabled` returns to `true`)
    /// without prompting or registering and without revoking OS permission or
    /// clearing the OS token. The kernel never calls `set_enabled(true)` here
    /// because that entry is reserved for permission/registration requests.
    pub fn reset_push_after_local_erase(&self) {
        let store = self.vault().push_store();
        store.set_pending_unregister(false);
        store.set_registered(false);
        store.clear_last_success();
    }

    fn push_unregister_best_effort_blocking(&self, require_fresh_access: bool) -> bool {
        if !self.vault().is_unlocked() || self.require_network().is_err() {
            return false;
        }
        let Ok(status) = self.session_status() else {
            return false;
        };
        if !status.logged_in {
            return false;
        }
        // Logout callers hold `refresh_guard`; align with the same freshness
        // skew `authorized_json` uses. A near-expiry token is skipped instead
        // of attempting a refresh that would wait on the guard we own.
        if require_fresh_access
            && !status
                .access_expires_at
                .is_some_and(|expires_at| self.access_is_fresh(expires_at))
        {
            return false;
        }
        let Some(registration) = self.vault().push_registration() else {
            return false;
        };
        let completed = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        return false;
                    };
                    runtime.block_on(async {
                        // Logout must never refresh or touch `refresh_guard`
                        // (held by the caller); 401/expired tokens abandon
                        // the bounded unregister.
                        let result = if require_fresh_access {
                            tokio::time::timeout(
                                PUSH_HTTP_TIMEOUT,
                                self.push_post_no_refresh(false, &registration),
                            )
                            .await
                        } else {
                            tokio::time::timeout(
                                PUSH_HTTP_TIMEOUT,
                                self.push_post(false, &registration),
                            )
                            .await
                        };
                        matches!(result, Ok(Ok(())))
                    })
                })
                .join()
                .unwrap_or(false)
        });
        if completed {
            let store = self.vault().push_store();
            store.set_pending_unregister(false);
            store.set_registered(false);
            store.clear_last_success();
        }
        completed
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use keel_contracts::error::ErrorCode;
    use keel_contracts::messaging::SessionLoginRequest;
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::Mnemonic;
    use serde_json::{Value, json};
    use zeroize::Zeroizing;

    use super::*;
    use crate::messaging::LoginBoundary;
    use crate::messaging::clock::Clock;
    use crate::messaging::clock::SystemClock;
    use crate::messaging::error::TransportError;
    use crate::messaging::events::{MessagingEvent, MessagingEventSink};
    use crate::messaging::http;
    use crate::messaging::tokens::{MemoryTokenStore, RefreshTokenStore};
    use crate::messaging::transport::{HttpRequest, HttpTransport, MockHttp};
    use crate::store::FileStore;
    use crate::{
        BiometricSnapshot, PushEnableFuture, SessionEnv, SettingsStore, StorageGate, VaultSession,
    };

    const PASSWORD: &str = "correct horse battery staple";
    const CHALLENGE: [u8; 32] = [0x5A; 32];
    const IAT: u64 = 1_700_000_000;
    const FAR_FUTURE: u64 = 4_000_000_000_000;
    const TOKEN: &str = "device-token-0123456789abcdef";
    const TOKEN_NEW: &str = "device-token-fedcba9876543210";

    struct FakePushState {
        platform: PushPlatform,
        enabled: bool,
        permission: NotificationPermission,
        token: Option<String>,
        fail_enable_with: Option<ErrorCode>,
        set_calls: Vec<bool>,
    }

    struct FakePushEnv {
        inner: Mutex<FakePushState>,
    }

    impl FakePushEnv {
        fn new(platform: PushPlatform) -> Arc<Self> {
            Arc::new(Self {
                inner: Mutex::new(FakePushState {
                    platform,
                    enabled: true,
                    permission: NotificationPermission::Undetermined,
                    token: None,
                    fail_enable_with: None,
                    set_calls: Vec::new(),
                }),
            })
        }

        fn set_token(&self, token: Option<&str>) {
            self.inner.lock().expect("fake push").token = token.map(str::to_owned);
        }

        fn fail_enable_with(&self, code: ErrorCode) {
            self.inner.lock().expect("fake push").fail_enable_with = Some(code);
        }

        fn calls(&self) -> Vec<bool> {
            self.inner.lock().expect("fake push").set_calls.clone()
        }

        /// Simulates the shell's local-erase reset of the platform intent:
        /// clear the explicit disabled record (back to default `true`) while
        /// preserving OS permission/token, with no prompt, registration, or
        /// new `set_enabled` call.
        fn reset_default(&self) {
            self.inner.lock().expect("fake push").enabled = true;
        }
    }

    impl SessionEnv for FakePushEnv {
        fn biometric(&self) -> BiometricSnapshot {
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        }

        fn push_state(&self) -> PushState {
            let inner = self.inner.lock().expect("fake push");
            PushState {
                enabled: inner.enabled,
                permission: inner.permission,
                token_available: inner.token.is_some(),
            }
        }

        fn push_registration(&self) -> Option<PushRegistration> {
            let inner = self.inner.lock().expect("fake push");
            inner.token.as_ref().map(|token| PushRegistration {
                platform: inner.platform,
                token: Zeroizing::new(token.clone()),
            })
        }

        fn push_set_enabled<'a>(&'a self, enabled: bool) -> PushEnableFuture<'a> {
            Box::pin(async move {
                let mut inner = self.inner.lock().expect("fake push");
                inner.set_calls.push(enabled);
                if !enabled {
                    inner.enabled = false;
                    return Ok(());
                }
                let was_disabled = !inner.enabled;
                match inner.fail_enable_with {
                    Some(ErrorCode::NotificationDenied) => {
                        inner.enabled = !was_disabled;
                        inner.permission = NotificationPermission::Denied;
                        return Err(CommandError::new(ErrorCode::NotificationDenied));
                    }
                    Some(code) => return Err(CommandError::new(code)),
                    None => {}
                }
                match inner.permission {
                    NotificationPermission::Undetermined => {
                        inner.permission = NotificationPermission::Granted;
                        inner.enabled = true;
                        Ok(())
                    }
                    NotificationPermission::Denied => {
                        // Denial never turns an explicit Disabled into enabled;
                        // Unset/Enabled keep `enabled=true` (the app intent).
                        inner.enabled = !was_disabled;
                        Err(CommandError::new(ErrorCode::NotificationDenied))
                    }
                    NotificationPermission::Granted => {
                        inner.enabled = true;
                        Ok(())
                    }
                    _ => {
                        inner.enabled = !was_disabled;
                        Err(CommandError::new(ErrorCode::NotificationDenied))
                    }
                }
            })
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    #[derive(Default)]
    struct RecordingSink {
        events: Mutex<Vec<String>>,
    }

    impl RecordingSink {
        fn debug_log(&self) -> String {
            self.events.lock().expect("events").join("\n")
        }
    }

    impl MessagingEventSink for RecordingSink {
        fn emit(&self, event: MessagingEvent) {
            self.events
                .lock()
                .expect("events")
                .push(format!("{event:?}"));
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "keel-push-registration-{}-{name}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Harness {
        vault: Arc<VaultSession>,
        service: MessagingService,
        mock: Arc<MockHttp>,
        env: Arc<FakePushEnv>,
        sink: Arc<RecordingSink>,
        address: String,
        dir: TestDir,
    }

    fn harness(name: &str, enable_network: bool, platform: PushPlatform) -> Harness {
        let dir = TestDir::new(name);
        let env = FakePushEnv::new(platform);
        let vault = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::clone(&env) as Arc<dyn SessionEnv>,
        ));
        let words = Mnemonic::from_entropy(&[0u8; 16])
            .expect("mnemonic")
            .phrase()
            .expect("phrase")
            .split(' ')
            .map(str::to_owned)
            .collect();
        vault
            .import(VaultImportRequest {
                words,
                password: PASSWORD.to_string(),
            })
            .expect("import");
        if enable_network {
            assert!(vault.network_enable().expect("enable").enabled);
        }
        let address = vault.chat_address().expect("address");
        let mock = Arc::new(MockHttp::new());
        let sink = Arc::new(RecordingSink::default());
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::clone(&mock) as Arc<dyn HttpTransport>,
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            gate,
            crate::messaging::ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings")),
            Arc::clone(&sink) as Arc<dyn MessagingEventSink>,
        )
        .expect("service");
        Harness {
            vault,
            service,
            mock,
            env,
            sink,
            address,
            dir,
        }
    }

    fn challenge_body() -> Vec<u8> {
        json!({
            "challengeId": "challenge-1",
            "challenge": http::base64url_encode(&CHALLENGE),
            "iat": IAT,
            "expiresAt": FAR_FUTURE,
            "purpose": "login",
        })
        .to_string()
        .into_bytes()
    }

    fn credentials_body(address: &str) -> Vec<u8> {
        credentials_body_full(address, "access-1", "refresh-1", FAR_FUTURE)
    }

    fn credentials_body_with_access_expiry(address: &str, access_expires_at: u64) -> Vec<u8> {
        credentials_body_full(address, "access-1", "refresh-1", access_expires_at)
    }

    fn credentials_body_full(
        address: &str,
        access_token: &str,
        refresh_token: &str,
        access_expires_at: u64,
    ) -> Vec<u8> {
        json!({
            "address": address,
            "accessToken": access_token,
            "accessExpiresAt": access_expires_at,
            "refreshToken": refresh_token,
            "refreshExpiresAt": FAR_FUTURE,
            "isNewAccount": false,
        })
        .to_string()
        .into_bytes()
    }

    fn ok_body() -> Vec<u8> {
        br#"{"ok":true}"#.to_vec()
    }

    impl Harness {
        async fn login(&self) {
            self.mock.push(200, challenge_body());
            self.mock.push(200, credentials_body(&self.address));
            let status = self
                .service
                .session_login(SessionLoginRequest {})
                .await
                .expect("login");
            assert!(status.logged_in);
        }

        fn push_requests(&self) -> Vec<HttpRequest> {
            self.mock
                .requests()
                .into_iter()
                .filter(|request| request.url.ends_with(PUSH_ENDPOINT))
                .collect()
        }

        fn state_path(&self) -> PathBuf {
            self.dir.path().join("push-state.json")
        }
    }

    fn body_of(request: &HttpRequest) -> Value {
        serde_json::from_slice(request.body.as_deref().expect("body")).expect("json body")
    }

    fn push_requests_from(mock: &MockHttp) -> Vec<HttpRequest> {
        mock.requests()
            .into_iter()
            .filter(|request| request.url.ends_with(PUSH_ENDPOINT))
            .collect()
    }

    fn open_service(
        vault: Arc<VaultSession>,
        dir: &Path,
        mock: Arc<MockHttp>,
        tokens: Arc<dyn RefreshTokenStore>,
    ) -> MessagingService {
        let sink = Arc::new(RecordingSink::default());
        MessagingService::open_ready(
            vault,
            dir.join("messages.db"),
            "https://api.test",
            mock as Arc<dyn HttpTransport>,
            tokens,
            Arc::new(SystemClock::new()),
            Arc::new(StorageGate::new(dir.join("storage"))),
            crate::messaging::ReadyOrigin::CommitOrImport,
            LoginBoundary::Resume,
            Arc::new(SettingsStore::open(dir.join("settings.json"), 60).expect("settings")),
            sink as Arc<dyn MessagingEventSink>,
        )
        .expect("service")
    }

    #[tokio::test]
    async fn gate_closed_enable_returns_network_and_default_state_is_read_only() {
        let h = harness("gate-closed", false, PushPlatform::Ios);

        // New install/vault defaults to enabled=true, with permission only
        // read: push_status and core_init never prompt, register, or send HTTP.
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Undetermined);
        assert!(!state.token_available);
        let init = h.vault.core_init("en", "0.1.0").expect("core init");
        assert!(init.push.enabled);
        assert_eq!(init.push.permission, NotificationPermission::Undetermined);
        assert!(!init.push.token_available);
        assert!(h.env.calls().is_empty());
        assert!(!h.state_path().exists());
        assert!(h.mock.requests().is_empty());

        h.env.set_token(Some(TOKEN));
        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("gate closed must refuse enabling");
        assert_eq!(error.code, ErrorCode::Network);
        assert!(h.env.calls().is_empty());
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Undetermined);
        assert!(state.token_available);
        assert!(!h.state_path().exists());
        assert!(h.mock.requests().is_empty());

        // Default enabled=true never registers or sends HTTP while permission
        // is undetermined, even across sync/token-refresh triggers.
        h.service.on_push_token_refreshed().await;
        h.service.sync_push_registration().await;
        assert!(h.mock.requests().is_empty());
        assert!(h.env.calls().is_empty());
        assert_eq!(
            h.service.push_status().permission,
            NotificationPermission::Undetermined
        );

        // Opening the gate alone still neither prompts nor registers.
        assert!(h.vault.network_enable().expect("enable").enabled);
        h.service.sync_push_registration().await;
        assert!(h.push_requests().is_empty());
        assert!(h.env.calls().is_empty());
        // Explicit ensure with the gate open requests permission; once granted
        // the platform is called and still no HTTP leaves without a login.
        let state = h.service.push_set_enabled(true).await.expect("enable");
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true]);
        assert!(h.push_requests().is_empty());
    }

    #[tokio::test]
    async fn explicit_disabled_record_stays_false_and_is_never_flipped_true() {
        let h = harness("explicit-false", true, PushPlatform::Ios);
        {
            let mut inner = h.env.inner.lock().expect("fake push");
            inner.enabled = false;
            inner.permission = NotificationPermission::Granted;
        }
        h.env.set_token(Some(TOKEN));
        h.login().await;
        h.service.on_push_token_refreshed().await;
        h.service.sync_push_registration().await;
        assert!(h.push_requests().is_empty());
        assert!(h.env.calls().is_empty());
        let state = h.service.push_status();
        assert!(!state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
    }

    #[tokio::test]
    async fn explicit_disabled_enable_denied_stays_false_and_granted_enables() {
        let h = harness("disabled-enable-denied", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.env.inner.lock().expect("fake push").enabled = false;
        h.env.fail_enable_with(ErrorCode::NotificationDenied);
        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("denied permission must fail");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        let state = h.service.push_status();
        assert!(!state.enabled);
        assert_eq!(state.permission, NotificationPermission::Denied);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true]);
        assert!(h.push_requests().is_empty());
        assert!(!h.service.vault().push_store().pending_unregister());

        let granted = harness("disabled-enable-granted", true, PushPlatform::Ios);
        granted.login().await;
        granted.env.set_token(Some(TOKEN));
        {
            let mut inner = granted.env.inner.lock().expect("fake push");
            inner.enabled = false;
            inner.permission = NotificationPermission::Granted;
        }
        granted.mock.push(200, ok_body());
        let state = granted
            .service
            .push_set_enabled(true)
            .await
            .expect("enable");
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert_eq!(granted.env.calls(), vec![true]);
        let requests = granted.push_requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(body_of(&requests[0])["enabled"], true);
        assert_eq!(body_of(&requests[0])["token"], TOKEN);
    }

    #[tokio::test]
    async fn duress_wipe_clears_pending_and_registered_markers() {
        let h = harness("duress-push", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.service.vault().push_store().set_pending_unregister(true);
        h.service.vault().push_store().set_registered(true);
        h.vault
            .enable_duress(PASSWORD, "a different secret phrase")
            .expect("enable duress");
        let error = h
            .vault
            .unlock("a different secret phrase")
            .expect_err("duress wipe");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(!h.service.vault().push_store().pending_unregister());
        assert!(!h.service.vault().push_store().registered());
        // Even logged in with an OS token, duress never sends a network
        // unregister or touches the platform registrar.
        assert!(h.push_requests().is_empty());
        assert_eq!(h.mock.requests().len(), 2);
        assert!(h.env.calls().is_empty());
    }

    #[tokio::test]
    async fn second_login_after_verify_reposts_enabled_true() {
        let h = harness("relogin-verify", true, PushPlatform::Ios);
        h.env.set_token(Some(TOKEN));
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;

        for attempt in 0..2 {
            h.mock.push(200, challenge_body());
            h.mock.push(200, credentials_body(&h.address));
            h.mock.push(200, ok_body());
            assert!(
                h.service
                    .session_login(SessionLoginRequest {})
                    .await
                    .expect("login")
                    .logged_in
            );
            let requests = h.push_requests();
            assert_eq!(requests.len(), attempt + 1);
            let body = body_of(requests.last().expect("push request"));
            assert_eq!(body["platform"], "ios");
            assert_eq!(body["token"], TOKEN);
            assert_eq!(body["enabled"], true);
        }
    }

    #[tokio::test]
    async fn registered_survives_restart_and_permission_loss_unregisters() {
        let dir = TestDir::new("restart-permission-loss");
        let first_env = FakePushEnv::new(PushPlatform::Ios);
        first_env.set_token(Some(TOKEN));
        first_env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        let first_vault = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::clone(&first_env) as Arc<dyn SessionEnv>,
        ));
        let words = Mnemonic::from_entropy(&[0u8; 16])
            .expect("mnemonic")
            .phrase()
            .expect("phrase")
            .split(' ')
            .map(str::to_owned)
            .collect();
        first_vault
            .import(VaultImportRequest {
                words,
                password: PASSWORD.to_string(),
            })
            .expect("import");
        assert!(first_vault.network_enable().expect("enable").enabled);
        let address = first_vault.chat_address().expect("address");
        let mock = Arc::new(MockHttp::new());
        let tokens: Arc<dyn RefreshTokenStore> = Arc::new(MemoryTokenStore::new());
        let first = open_service(
            Arc::clone(&first_vault),
            dir.path(),
            Arc::clone(&mock),
            Arc::clone(&tokens),
        );
        mock.push(200, challenge_body());
        mock.push(200, credentials_body(&address));
        mock.push(200, ok_body());
        first
            .session_login(SessionLoginRequest {})
            .await
            .expect("login");
        assert_eq!(push_requests_from(&mock).len(), 1);
        assert!(first_vault.push_store().registered());
        drop(first);
        drop(first_vault);

        // New process: the persisted `registered` hint survives even though
        // in-memory dedupe is empty and OS permission is now denied.
        let second_env = FakePushEnv::new(PushPlatform::Ios);
        second_env.set_token(Some(TOKEN));
        second_env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        let second_vault = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::clone(&second_env) as Arc<dyn SessionEnv>,
        ));
        assert!(second_vault.push_store().registered());
        second_vault.unlock(PASSWORD).expect("unlock");
        assert!(second_vault.network_enable().expect("enable").enabled);
        let second = open_service(
            Arc::clone(&second_vault),
            dir.path(),
            Arc::clone(&mock),
            Arc::clone(&tokens),
        );
        mock.push(
            200,
            credentials_body_full(&address, "access-2", "refresh-2", FAR_FUTURE),
        );
        mock.push(200, ok_body());
        second.sync_push_registration().await;

        let requests = push_requests_from(&mock);
        assert_eq!(requests.len(), 2);
        let body = body_of(&requests[1]);
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["token"], TOKEN);
        assert_eq!(body["enabled"], false);
        assert_eq!(
            requests[1].bearer.as_ref().map(|token| token.as_str()),
            Some("access-2")
        );
        assert!(!second_vault.push_store().registered());
        assert!(!second_vault.push_store().pending_unregister());
        assert!(second_env.calls().is_empty());
    }

    #[test]
    fn state_persist_failure_logs_sanitized_warning() {
        let _serial = crate::messaging::LOG_SINK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = TestDir::new("persist-warn");
        let blocker = dir.path().join("blocked");
        std::fs::write(&blocker, b"not a directory").expect("blocker");
        struct Restore(Option<keel_core::log::LogSink>);
        impl Drop for Restore {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(sink) => {
                        keel_core::log::set_sink(sink);
                    }
                    None => {
                        keel_core::log::clear_sink();
                    }
                }
            }
        }
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured = Arc::clone(&lines);
        let previous = keel_core::log::set_sink(Arc::new(move |line: &str| {
            if line.contains("keel-push: warning state persist failed") {
                captured
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(line.to_owned());
            }
        }));
        let _restore = Restore(previous);
        let store = PushStateStore::new(blocker.join("push-state.json"));
        // Reading the blocked path fails closed to pending=true; flipping it
        // triggers a persist that must fail and emit the sanitized warning.
        assert!(store.pending_unregister());
        store.set_pending_unregister(false);
        let lines = lines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(lines.len(), 1, "one sanitized warning: {lines:?}");
        assert!(
            lines[0].contains("kind="),
            "warning has safe kind: {}",
            lines[0]
        );
        assert!(
            !lines[0].contains("push-state"),
            "no path in warning: {}",
            lines[0]
        );
    }

    #[tokio::test]
    async fn login_after_gate_open_registers_then_token_refresh_reregisters() {
        let h = harness("login-register", false, PushPlatform::Android);
        h.env.set_token(Some(TOKEN));
        assert!(h.vault.network_enable().expect("enable").enabled);
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        assert_eq!(h.env.calls(), vec![true]);
        assert!(h.mock.requests().is_empty());

        h.mock.push(200, challenge_body());
        h.mock.push(200, credentials_body(&h.address));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .session_login(SessionLoginRequest {})
                .await
                .expect("login")
                .logged_in
        );

        let requests = h.mock.requests();
        assert_eq!(requests.len(), 3);
        let push = &requests[2];
        assert_eq!(push.method, HttpMethod::Post);
        assert_eq!(push.url, "https://api.test/v1/devices/push");
        assert_eq!(
            push.bearer.as_ref().map(|token| token.as_str()),
            Some("access-1")
        );
        let body = body_of(push);
        assert_eq!(body["platform"], "android");
        assert_eq!(body["token"], TOKEN);
        assert_eq!(body["enabled"], true);
        assert_eq!(body.as_object().expect("object").len(), 3);

        // Same token/address/enabled is deduplicated in memory.
        h.service.on_push_token_refreshed().await;
        h.service.sync_push_registration().await;
        assert_eq!(h.push_requests().len(), 1);

        // A refreshed token registers again.
        h.env.set_token(Some(TOKEN_NEW));
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        let pushes = h.push_requests();
        assert_eq!(pushes.len(), 2);
        let body = body_of(&pushes[1]);
        assert_eq!(body["platform"], "android");
        assert_eq!(body["token"], TOKEN_NEW);
        assert_eq!(body["enabled"], true);
        assert_eq!(
            pushes[0].bearer.as_ref().map(|t| t.as_str()),
            Some("access-1")
        );
    }

    #[tokio::test]
    async fn disable_offline_persists_pending_and_retries_until_success() {
        let h = harness("disable-offline", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );

        assert_eq!(body_of(&h.push_requests()[0])["enabled"], true);

        h.mock.push_error(TransportError::Offline);
        let state = h.service.push_set_enabled(false).await.expect("disable");
        assert!(!state.enabled);
        assert!(h.service.vault().push_store().pending_unregister());
        let file: PushStateFile =
            serde_json::from_slice(&std::fs::read(h.state_path()).expect("state file"))
                .expect("state json");
        assert!(file.pending_unregister);
        let requests = h.push_requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[1])["enabled"], false);

        h.mock.push(200, ok_body());
        h.service.sync_push_registration().await;
        assert!(!h.service.vault().push_store().pending_unregister());
        let file: PushStateFile =
            serde_json::from_slice(&std::fs::read(h.state_path()).expect("state file"))
                .expect("state json");
        assert!(!file.pending_unregister);
        let requests = h.push_requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(body_of(&requests[2])["enabled"], false);
        assert_eq!(body_of(&requests[2])["token"], TOKEN);

        // Cleared pending does not send again while disabled.
        h.service.sync_push_registration().await;
        assert_eq!(h.push_requests().len(), 3);
    }

    #[tokio::test]
    async fn disable_gate_closed_persists_pending_and_next_login_retries() {
        let h = harness("disable-gated", false, PushPlatform::Ios);
        h.env.set_token(Some(TOKEN));
        {
            let mut inner = h.env.inner.lock().expect("fake push");
            inner.enabled = true;
            inner.permission = NotificationPermission::Granted;
        }

        let state = h.service.push_set_enabled(false).await.expect("disable");
        assert!(!state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![false]);
        assert!(h.service.vault().push_store().pending_unregister());
        assert!(h.mock.requests().is_empty());
        assert!(h.state_path().exists());

        // The pending marker survives a fresh session over the same data dir.
        let reloaded = VaultSession::new(
            FileStore::new(h.dir.path().join("keystore.v1")),
            FakePushEnv::new(PushPlatform::Ios) as Arc<dyn SessionEnv>,
        );
        assert!(reloaded.push_store().pending_unregister());

        assert!(h.vault.network_enable().expect("enable").enabled);
        h.mock.push(200, challenge_body());
        h.mock.push(200, credentials_body(&h.address));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .session_login(SessionLoginRequest {})
                .await
                .expect("login")
                .logged_in
        );

        let requests = h.push_requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(body_of(&requests[0])["enabled"], false);
        assert_eq!(body_of(&requests[0])["token"], TOKEN);
        assert!(!h.service.vault().push_store().pending_unregister());
    }

    #[tokio::test]
    async fn disable_calls_platform_false_and_keeps_permission_and_token() {
        let h = harness("disable-keeps-os", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );

        h.mock.push(200, ok_body());
        let state = h.service.push_set_enabled(false).await.expect("disable");
        assert!(!state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true, false]);
        assert!(h.service.vault().push_registration().is_some());
        assert!(!h.service.vault().push_store().pending_unregister());

        let requests = h.push_requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[0])["enabled"], true);
        assert_eq!(body_of(&requests[1])["enabled"], false);
        assert_eq!(body_of(&requests[1])["token"], TOKEN);
    }

    #[tokio::test]
    async fn token_refresh_while_disabled_never_posts_enabled_true() {
        let h = harness("refresh-disabled", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        assert_eq!(h.push_requests().len(), 1);

        h.mock.push_error(TransportError::Offline);
        assert!(
            !h.service
                .push_set_enabled(false)
                .await
                .expect("disable")
                .enabled
        );
        assert!(h.service.vault().push_store().pending_unregister());
        assert_eq!(h.push_requests().len(), 2);
        assert_eq!(body_of(&h.push_requests()[1])["enabled"], false);

        // A refreshed token while disabled and pending sends only the
        // unregister payload with the new token.
        h.env.set_token(Some(TOKEN_NEW));
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        let requests = h.push_requests();
        assert_eq!(requests.len(), 3);
        let last = body_of(&requests[2]);
        assert_eq!(last["platform"], "ios");
        assert_eq!(last["token"], TOKEN_NEW);
        assert_eq!(last["enabled"], false);
        assert!(!h.service.vault().push_store().pending_unregister());

        // Disabled with no pending marker: a refresh sends nothing.
        h.env.set_token(Some("device-token-zzzzzzzzzzzzzzzz"));
        h.service.on_push_token_refreshed().await;
        assert_eq!(h.push_requests().len(), 3);
    }

    #[tokio::test]
    async fn token_refresh_requires_all_registration_conditions() {
        let h = harness("refresh-conditions", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        {
            let mut inner = h.env.inner.lock().expect("fake push");
            inner.permission = NotificationPermission::Granted;
            inner.enabled = false;
        }
        h.service.on_push_token_refreshed().await;
        assert!(h.push_requests().is_empty());

        // Enabled + denied before any registration: no request, no marker.
        {
            let mut inner = h.env.inner.lock().expect("fake push");
            inner.permission = NotificationPermission::Denied;
            inner.enabled = true;
        }
        h.service.on_push_token_refreshed().await;
        assert!(h.push_requests().is_empty());
        assert!(!h.service.vault().push_store().pending_unregister());

        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        h.vault.network_gate().disable();
        h.service.on_push_token_refreshed().await;
        assert!(h.push_requests().is_empty());

        assert!(h.vault.network_enable().expect("enable").enabled);
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        assert_eq!(h.push_requests().len(), 1);
        assert_eq!(body_of(&h.push_requests()[0])["enabled"], true);

        // With a prior registration, a refresh while permission is denied
        // unregisters instead of posting enabled:true.
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        assert_eq!(h.push_requests().len(), 2);
        assert_eq!(body_of(&h.push_requests()[1])["enabled"], false);
        assert!(h.service.push_status().enabled);

        // Permission recovery lets the next trigger register enabled:true.
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        assert_eq!(h.push_requests().len(), 3);
        assert_eq!(body_of(&h.push_requests()[2])["enabled"], true);

        let logged_out = harness("refresh-logged-out", true, PushPlatform::Ios);
        logged_out.env.set_token(Some(TOKEN));
        logged_out.env.inner.lock().expect("fake push").permission =
            NotificationPermission::Granted;
        logged_out.service.on_push_token_refreshed().await;
        assert!(logged_out.mock.requests().is_empty());
        assert!(h.env.calls().is_empty());
        assert!(logged_out.env.calls().is_empty());
    }

    #[tokio::test]
    async fn permission_loss_unregisters_and_recovery_registers() {
        let h = harness("permission-transition", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        assert!(h.service.vault().push_store().registered());
        assert_eq!(h.push_requests().len(), 1);

        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        h.mock.push(200, ok_body());
        h.service.sync_push_registration().await;
        let requests = h.push_requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[1])["enabled"], false);
        assert_eq!(body_of(&requests[1])["token"], TOKEN);
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Denied);
        assert!(state.token_available);
        assert!(!h.service.vault().push_store().registered());
        assert!(!h.service.vault().push_store().pending_unregister());

        h.service.sync_push_registration().await;
        assert_eq!(h.push_requests().len(), 2);

        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        h.mock.push(200, ok_body());
        h.service.sync_push_registration().await;
        let requests = h.push_requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(body_of(&requests[2])["enabled"], true);
        assert_eq!(body_of(&requests[2])["token"], TOKEN);
        assert!(h.service.vault().push_store().registered());
        assert_eq!(h.env.calls(), vec![true]);
    }

    #[tokio::test]
    async fn permission_loss_offline_or_gated_persists_pending_then_unregisters() {
        let h = harness("permission-loss-offline", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );

        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        h.mock.push_error(TransportError::Offline);
        h.service.sync_push_registration().await;
        assert!(h.service.vault().push_store().pending_unregister());
        assert_eq!(h.push_requests().len(), 2);
        assert_eq!(body_of(&h.push_requests()[1])["enabled"], false);

        h.mock.push(200, ok_body());
        h.service.sync_push_registration().await;
        let requests = h.push_requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(body_of(&requests[2])["enabled"], false);
        assert!(!h.service.vault().push_store().pending_unregister());
        assert!(!h.service.vault().push_store().registered());
        assert!(h.service.push_status().enabled);

        let g = harness("permission-loss-gated", true, PushPlatform::Ios);
        g.login().await;
        g.env.set_token(Some(TOKEN));
        g.mock.push(200, ok_body());
        assert!(
            g.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        g.env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        g.vault.network_gate().disable();
        g.service.sync_push_registration().await;
        assert!(g.service.vault().push_store().pending_unregister());
        assert_eq!(g.push_requests().len(), 1);
        assert!(g.mock.requests().len() == 3);

        assert!(g.vault.network_enable().expect("enable").enabled);
        g.mock.push(200, ok_body());
        g.service.sync_push_registration().await;
        let requests = g.push_requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[1])["enabled"], false);
        assert!(!g.service.vault().push_store().pending_unregister());
        assert!(g.service.push_status().enabled);
        assert_eq!(g.env.calls(), vec![true]);
    }

    #[tokio::test]
    async fn local_erase_online_unregisters_then_resets_platform_and_pending() {
        let h = harness("erase-online", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        h.mock.push_error(TransportError::Offline);
        assert!(
            !h.service
                .push_set_enabled(false)
                .await
                .expect("disable")
                .enabled
        );
        assert!(h.service.vault().push_store().pending_unregister());

        h.mock.push(200, ok_body());
        h.service.push_unregister_before_local_erase();
        let requests = h.push_requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(body_of(&requests[2])["enabled"], false);
        assert_eq!(body_of(&requests[2])["token"], TOKEN);
        assert!(!h.service.vault().push_store().pending_unregister());

        // Simulate shell platform reset (clear explicit disabled record ->
        // default true) and kernel cleanup: OS permission/token are kept and
        // the reset neither prompts nor registers or sends HTTP.
        h.service.vault().push_store().set_pending_unregister(true);
        h.service.vault().push_store().set_registered(true);
        h.env.reset_default();
        h.service.reset_push_after_local_erase();
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true, false]);
        assert!(!h.service.vault().push_store().pending_unregister());
        assert!(!h.service.vault().push_store().registered());
        assert!(h.service.vault().push_registration().is_some());
        assert_eq!(h.push_requests().len(), 3);

        // The vault erase path also clears pending and registered markers.
        h.service.vault().push_store().set_pending_unregister(true);
        h.service.vault().push_store().set_registered(true);
        h.service
            .vault()
            .erase_vault_credentials()
            .expect("erase vault");
        assert!(!h.service.vault().push_store().pending_unregister());
        assert!(!h.service.vault().push_store().registered());
        let file: PushStateFile =
            serde_json::from_slice(&std::fs::read(h.state_path()).expect("state file"))
                .expect("state json");
        assert!(!file.pending_unregister);
        assert!(!file.registered);
        assert_eq!(h.push_requests().len(), 3);
    }

    #[tokio::test]
    async fn local_erase_gate_closed_and_offline_do_not_send_or_block_reset() {
        let h = harness("erase-gated", false, PushPlatform::Ios);
        h.env.set_token(Some(TOKEN));
        {
            let mut inner = h.env.inner.lock().expect("fake push");
            inner.enabled = true;
            inner.permission = NotificationPermission::Granted;
        }
        assert!(
            !h.service
                .push_set_enabled(false)
                .await
                .expect("disable")
                .enabled
        );
        assert!(h.service.vault().push_store().pending_unregister());
        assert_eq!(h.env.calls(), vec![false]);

        h.service.push_unregister_before_local_erase();
        assert!(h.mock.requests().is_empty());

        h.env.reset_default();
        h.service.reset_push_after_local_erase();
        assert_eq!(h.env.calls(), vec![false]);
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Granted);
        assert!(state.token_available);
        assert!(!h.service.vault().push_store().pending_unregister());
        let file: PushStateFile =
            serde_json::from_slice(&std::fs::read(h.state_path()).expect("state file"))
                .expect("state json");
        assert!(!file.pending_unregister);
        assert!(h.mock.requests().is_empty());

        // Online but the unregister request fails: bounded failure does not
        // block the reset and leaves no pending marker behind.
        let offline = harness("erase-offline", true, PushPlatform::Ios);
        offline.login().await;
        offline.env.set_token(Some(TOKEN));
        offline.mock.push_error(TransportError::Offline);
        offline.service.push_unregister_before_local_erase();
        assert_eq!(offline.push_requests().len(), 1);
        assert_eq!(body_of(&offline.push_requests()[0])["enabled"], false);
        offline.service.reset_push_after_local_erase();
        let state = offline.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Undetermined);
        assert!(state.token_available);
        assert!(!offline.service.vault().push_store().pending_unregister());
        assert!(offline.env.calls().is_empty());
    }

    #[tokio::test]
    async fn auto_sync_ensures_platform_registration_when_granted_without_token() {
        let h = harness("auto-ensure", true, PushPlatform::Ios);
        h.login().await;
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        h.service.sync_push_registration().await;
        assert_eq!(h.env.calls(), vec![true]);
        assert!(h.push_requests().is_empty());
        assert_eq!(
            h.service.push_status().permission,
            NotificationPermission::Granted
        );

        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        h.service.on_push_token_refreshed().await;
        let requests = h.push_requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(body_of(&requests[0])["enabled"], true);
        assert_eq!(h.env.calls(), vec![true]);

        let disabled = harness("auto-ensure-disabled", true, PushPlatform::Ios);
        disabled.login().await;
        {
            let mut inner = disabled.env.inner.lock().expect("fake push");
            inner.enabled = false;
            inner.permission = NotificationPermission::Granted;
        }
        disabled.service.sync_push_registration().await;
        assert!(disabled.env.calls().is_empty());
        assert!(disabled.push_requests().is_empty());
    }

    #[tokio::test]
    async fn re_enable_with_pending_unregister_sends_false_before_true() {
        let h = harness("re-enable-pending", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        h.mock.push_error(TransportError::Offline);
        assert!(
            !h.service
                .push_set_enabled(false)
                .await
                .expect("disable")
                .enabled
        );
        assert!(h.service.vault().push_store().pending_unregister());

        h.mock.push(200, ok_body());
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("re-enable")
                .enabled
        );
        assert!(!h.service.vault().push_store().pending_unregister());
        let requests = h.push_requests();
        assert_eq!(requests.len(), 4);
        assert_eq!(body_of(&requests[2])["enabled"], false);
        assert_eq!(body_of(&requests[2])["token"], TOKEN);
        assert_eq!(body_of(&requests[3])["enabled"], true);
        assert_eq!(body_of(&requests[3])["token"], TOKEN);
        assert_eq!(h.env.calls(), vec![true, false, true]);
    }

    #[tokio::test]
    async fn logout_online_unregisters_before_clearing_the_session() {
        let h = harness("logout-online", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());

        let response = h.service.session_logout().expect("logout");
        assert!(response.logged_out);
        let requests = h.push_requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].url, "https://api.test/v1/devices/push");
        assert_eq!(
            requests[0].bearer.as_ref().map(|token| token.as_str()),
            Some("access-1")
        );
        let body = body_of(&requests[0]);
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["token"], TOKEN);
        assert_eq!(body["enabled"], false);
        assert!(h.service.tokens().load().expect("tokens").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
        assert!(!format!("{:?}", requests[0]).contains(TOKEN));
    }

    #[tokio::test]
    async fn logout_offline_failure_does_not_block_local_logout() {
        let h = harness("logout-offline", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push_error(TransportError::Offline);

        let response = h.service.session_logout().expect("logout");
        assert!(response.logged_out);
        assert_eq!(h.push_requests().len(), 1);
        assert!(h.service.tokens().load().expect("tokens").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn logout_near_expiry_skips_unregister_without_waiting_for_refresh() {
        let h = harness("logout-near-expiry", true, PushPlatform::Ios);
        let now = SystemClock::new().now_ms();
        h.mock.push(200, challenge_body());
        h.mock.push(
            200,
            credentials_body_with_access_expiry(&h.address, now.saturating_add(5_000)),
        );
        h.service
            .session_login(SessionLoginRequest {})
            .await
            .expect("login");
        h.env.set_token(Some(TOKEN));
        let started = std::time::Instant::now();
        let response = h.service.session_logout().expect("logout");
        assert!(response.logged_out);
        // Near-expiry (inside the 30s ACCESS_SKEW_MS window) is treated as
        // stale: logout abandons without refreshing or waiting on the guard.
        assert!(h.push_requests().is_empty());
        assert_eq!(h.mock.requests().len(), 2);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "logout must not wait on refresh_guard: {:?}",
            started.elapsed()
        );
        assert!(h.service.tokens().load().expect("tokens").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn logout_401_unregister_abandons_without_refresh_or_waiting() {
        let h = harness("logout-401", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());
        let started = std::time::Instant::now();
        let response = h.service.session_logout().expect("logout");
        assert!(response.logged_out);
        assert_eq!(h.push_requests().len(), 1);
        let requests = h.mock.requests();
        assert_eq!(requests.len(), 3);
        assert!(
            requests
                .iter()
                .all(|request| !request.url.ends_with("/v1/auth/refresh"))
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "logout must not wait on refresh_guard after 401: {:?}",
            started.elapsed()
        );
        assert!(h.service.tokens().load().expect("tokens").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
        assert!(!format!("{:?}", h.push_requests()).contains(TOKEN));
    }

    #[tokio::test]
    async fn permission_denied_returns_notification_denied_and_keeps_enabled_true() {
        let h = harness("permission-denied", true, PushPlatform::Ios);
        h.env.fail_enable_with(ErrorCode::NotificationDenied);

        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("denied permission must fail");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Denied);
        assert!(!state.token_available);
        assert_eq!(h.env.calls(), vec![true]);
        assert!(!h.service.vault().push_store().pending_unregister());
        assert!(h.mock.requests().is_empty());

        // An already-denied permission still returns NOTIFICATION_DENIED with
        // the intent staying true; a pre-existing OS token remains readable
        // for unregister but the platform is never set_enabled(false).
        h.env.set_token(Some(TOKEN));
        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("already denied must still fail");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        assert!(error.message.as_deref().unwrap_or("").find(TOKEN).is_none());
        assert!(!format!("{error:?}").contains(TOKEN));
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Denied);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true, true]);
        assert!(h.mock.requests().is_empty());
    }

    #[tokio::test]
    async fn enable_with_denied_permission_keeps_intent_and_unregisters_prior_registration() {
        let h = harness("enable-denied-prior", true, PushPlatform::Ios);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        h.mock.push(200, ok_body());
        assert!(
            h.service
                .push_set_enabled(true)
                .await
                .expect("enable")
                .enabled
        );
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Denied;
        h.mock.push(200, ok_body());

        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("permission denied must fail");
        assert_eq!(error.code, ErrorCode::NotificationDenied);
        let requests = h.push_requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[1])["enabled"], false);
        let state = h.service.push_status();
        assert!(state.enabled);
        assert_eq!(state.permission, NotificationPermission::Denied);
        assert!(state.token_available);
        assert_eq!(h.env.calls(), vec![true, true]);
        assert!(!h.service.vault().push_store().registered());
        assert!(!h.service.vault().push_store().pending_unregister());
    }

    #[tokio::test]
    async fn push_set_enabled_requires_an_unlocked_vault() {
        let h = harness("locked", true, PushPlatform::Ios);
        h.env.set_token(Some(TOKEN));
        h.vault.lock().expect("lock");

        let error = h
            .service
            .push_set_enabled(true)
            .await
            .expect_err("locked vault must refuse");
        assert_eq!(error.code, ErrorCode::VaultLocked);
        assert!(h.env.calls().is_empty());
        assert!(h.mock.requests().is_empty());
    }

    #[tokio::test]
    async fn token_never_appears_in_errors_events_or_http_debug() {
        let h = harness("token-privacy", true, PushPlatform::Android);
        h.login().await;
        h.env.set_token(Some(TOKEN));
        let error_body =
            format!(r#"{{"error":{{"code":"internal","message":"{TOKEN}"}}}}"#).into_bytes();
        h.mock.push(500, error_body.clone());
        h.mock.push(500, error_body);
        h.env.inner.lock().expect("fake push").permission = NotificationPermission::Granted;
        h.env.inner.lock().expect("fake push").enabled = true;
        h.service.sync_push_registration().await;

        // Force a returned error path with the token in the body; it must stay
        // out of the mapped error, request Debug, and events.
        let registration = h.env.push_registration().expect("registration");
        let error = h
            .service
            .push_post(true, &registration)
            .await
            .expect_err("server error must map");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(!format!("{error:?}").contains(TOKEN));
        assert!(error.message.as_deref().unwrap_or("").find(TOKEN).is_none());

        let requests = h.mock.requests();
        assert!(requests.len() >= 2);
        for request in &requests {
            assert!(!format!("{request:?}").contains(TOKEN));
        }
        assert!(!h.sink.debug_log().contains(TOKEN));
    }
}
