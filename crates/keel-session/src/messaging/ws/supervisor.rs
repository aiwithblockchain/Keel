//! WS supervisor (contract §9): authenticate, resume from the persisted
//! cursor, apply live frames in order, auto-ack after persistence, recover
//! missed receipts, and reconnect according to the close-code policy.
//!
//! Correctness never depends on the stream: every reconnect resumes from the
//! local high-water mark, so dropped frames are replayed by the server.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use keel_contracts::error::ErrorCode;
use keel_contracts::events::{
    ReceiptUpdatedPayload, RelationUpdatedPayload, RequestUpdatedPayload,
};
use keel_contracts::ws::{
    WS_CLOSE_AUTH_FAILED, WS_CLOSE_FORBIDDEN, WS_CLOSE_NORMAL, WS_CLOSE_PROTOCOL_ERROR,
    WS_CLOSE_SESSION_REPLACED, WS_CLOSE_TRY_AGAIN_LATER, WS_PROTOCOL_VERSION, WsAckData,
    WsAuthData, WsClientFrame, WsEmpty, WsMessageData, WsReceiptData, WsResumeData, WsServerFrame,
};
use tokio::sync::watch;

use super::conn::{WsConnection, WsEvent};
use super::frame;
use crate::messaging::events::MessagingEvent;
use crate::messaging::{MessagingService, http};

const PING_INTERVAL: Duration = Duration::from_secs(25);
const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);
/// Receipts are not replayed on resume, so the live loop re-polls the status
/// endpoint while idle. Backs off when the poll itself fails.
const RECEIPT_POLL_INTERVAL: Duration = Duration::from_secs(60);
const RECEIPT_POLL_MAX_INTERVAL: Duration = Duration::from_secs(300);
const BACKOFF_SECONDS: [u64; 6] = [1, 2, 4, 8, 16, 30];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionEnd {
    Stop,
    Retry,
    /// `error` frame asked for a specific delay (close 4429).
    RetryAfter(u64),
}

enum LiveEnd {
    Gap,
    End(SessionEnd),
}

/// Client heartbeat shared by the auth, resume, and live phases: ping every
/// 25 s and treat 60 s without any frame as a dead connection.
struct Heartbeat {
    ping: tokio::time::Interval,
    deadline: tokio::time::Instant,
}

impl Heartbeat {
    fn new() -> Self {
        Self {
            ping: tokio::time::interval_at(
                tokio::time::Instant::now() + PING_INTERVAL,
                PING_INTERVAL,
            ),
            deadline: tokio::time::Instant::now() + SILENCE_TIMEOUT,
        }
    }
}

/// Periodic status poll used only while the live connection is idle.
struct ReceiptPoll {
    deadline: tokio::time::Instant,
    interval: Duration,
}

impl ReceiptPoll {
    fn new() -> Self {
        Self {
            deadline: tokio::time::Instant::now() + RECEIPT_POLL_INTERVAL,
            interval: RECEIPT_POLL_INTERVAL,
        }
    }

    /// A successful poll resets the interval; a failed one backs off.
    fn record(&mut self, ok: bool) {
        self.interval = if ok {
            RECEIPT_POLL_INTERVAL
        } else {
            (self.interval * 2).min(RECEIPT_POLL_MAX_INTERVAL)
        };
        self.deadline = tokio::time::Instant::now() + self.interval;
    }
}

enum Next {
    Event(WsEvent),
    /// The caller asked the supervisor to stop.
    Shutdown,
    /// 60 s with no frame; reconnect with backoff.
    Silence,
}

impl MessagingService {
    /// Runs until shutdown (gate closed, logout, or a terminal close code).
    /// The shell spawns this and signals `shutdown` when the vault locks.
    pub async fn run_websocket(&self, mut shutdown: watch::Receiver<bool>) {
        let mut attempt = 0usize;
        let mut auth_retry_used = false;
        loop {
            if *shutdown.borrow() || self.require_network().is_err() {
                return;
            }
            let (end, authenticated) = self.ws_session(&mut shutdown, &mut auth_retry_used).await;
            if authenticated {
                attempt = 0;
            }
            let delay = match end {
                SessionEnd::Stop => return,
                SessionEnd::Retry => backoff_delay(attempt),
                SessionEnd::RetryAfter(ms) => backoff_delay(attempt).max(Duration::from_millis(ms)),
            };
            attempt = attempt.saturating_add(1);
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = shutdown.changed() => return,
            }
        }
    }

    async fn ws_session(
        &self,
        shutdown: &mut watch::Receiver<bool>,
        auth_retry_used: &mut bool,
    ) -> (SessionEnd, bool) {
        let token = match self.access_token_for_ws().await {
            Ok(token) => token,
            Err(error) if error.code == ErrorCode::AuthFailed => {
                self.end_session();
                return (SessionEnd::Stop, false);
            }
            Err(_) => return (SessionEnd::Retry, false),
        };
        let connector = std::sync::Arc::clone(self.ws_connector());
        let url = match frame::websocket_url(self.base_url()) {
            Ok(url) => url,
            // A plaintext non-local base is a configuration error; retrying
            // cannot fix it.
            Err(_) => return (SessionEnd::Stop, false),
        };
        let mut connection = match connector.connect(url).await {
            Ok(connection) => connection,
            Err(_) => return (SessionEnd::Retry, false),
        };

        let auth = WsClientFrame::Auth {
            v: WS_PROTOCOL_VERSION,
            data: WsAuthData {
                access_token: token.as_str().to_owned(),
            },
        };
        if send(&mut *connection, &auth).await.is_err() {
            return (SessionEnd::Retry, false);
        }

        // Wait for `auth_ok`; anything else before it is not usable state.
        let mut heartbeat = Heartbeat::new();
        loop {
            let event = match next_event(&mut *connection, shutdown, &mut heartbeat).await {
                Next::Shutdown => {
                    let _ = connection.close(WS_CLOSE_NORMAL).await;
                    return (SessionEnd::Stop, false);
                }
                Next::Silence => {
                    let _ = connection.close(WS_CLOSE_TRY_AGAIN_LATER).await;
                    return (SessionEnd::Retry, false);
                }
                Next::Event(event) => event,
            };
            match event {
                WsEvent::Ignored => {}
                WsEvent::Closed { code, .. } => {
                    let end = self.close_policy(code, None, auth_retry_used).await;
                    return (end, false);
                }
                WsEvent::Text(text) => match frame::parse_server(text.as_bytes()) {
                    Ok(WsServerFrame::AuthOk { .. }) => break,
                    // The server always sends `error{AUTH_FAILED}` before the
                    // 4401 close; run the same refresh-once policy here.
                    Ok(WsServerFrame::Error { data, .. }) if data.code == ErrorCode::AuthFailed => {
                        let end = self
                            .close_policy(
                                WS_CLOSE_AUTH_FAILED,
                                data.retry_after_ms,
                                auth_retry_used,
                            )
                            .await;
                        return (end, false);
                    }
                    Ok(_) => {}
                    Err(_) => {
                        let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                        return (SessionEnd::Stop, false);
                    }
                },
            }
        }

        *auth_retry_used = false;
        let mut last_applied = match self.last_inbound_seq() {
            Ok(seq) => seq,
            Err(_) => return (SessionEnd::Retry, true),
        };
        if let Err(end) = self
            .resume_until_done(
                &mut *connection,
                shutdown,
                &mut last_applied,
                auth_retry_used,
            )
            .await
        {
            return (end, true);
        }
        self.recover_missed_receipts().await;

        loop {
            match self
                .live_loop(
                    &mut *connection,
                    shutdown,
                    &mut last_applied,
                    auth_retry_used,
                )
                .await
            {
                LiveEnd::Gap => {
                    if let Err(end) = self
                        .resume_until_done(
                            &mut *connection,
                            shutdown,
                            &mut last_applied,
                            auth_retry_used,
                        )
                        .await
                    {
                        return (end, true);
                    }
                    self.recover_missed_receipts().await;
                }
                LiveEnd::End(end) => return (end, true),
            }
        }
    }

    /// Replays from `*last_applied` until the server reports no more pages.
    ///
    /// Replay frames arrive in ascending order and may have holes (acked or
    /// expired rows), so they are applied without gap detection. Frames that
    /// land during a resume are buffered: per page, frames at or below the
    /// page's `lastSeq` are replay and are applied in order; anything above it
    /// is realtime and waits until the whole resume finishes.
    async fn resume_until_done(
        &self,
        connection: &mut dyn WsConnection,
        shutdown: &mut watch::Receiver<bool>,
        last_applied: &mut u64,
        auth_retry_used: &mut bool,
    ) -> Result<(), SessionEnd> {
        let mut heartbeat = Heartbeat::new();
        let mut retry_after_ms = None;
        let mut buffered: Vec<WsMessageData> = Vec::new();
        loop {
            if self.require_network().is_err() {
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return Err(SessionEnd::Stop);
            }
            let resume = WsClientFrame::Resume {
                v: WS_PROTOCOL_VERSION,
                data: WsResumeData {
                    after_seq: *last_applied,
                    limit: None,
                },
            };
            send(connection, &resume)
                .await
                .map_err(|()| SessionEnd::Retry)?;

            loop {
                let event = match next_event(connection, shutdown, &mut heartbeat).await {
                    Next::Shutdown => {
                        let _ = connection.close(WS_CLOSE_NORMAL).await;
                        return Err(SessionEnd::Stop);
                    }
                    Next::Silence => {
                        let _ = connection.close(WS_CLOSE_TRY_AGAIN_LATER).await;
                        return Err(SessionEnd::Retry);
                    }
                    Next::Event(event) => event,
                };
                match event {
                    WsEvent::Ignored => {}
                    WsEvent::Closed { code, .. } => {
                        return Err(self
                            .close_policy(code, retry_after_ms, auth_retry_used)
                            .await);
                    }
                    WsEvent::Text(text) => match frame::parse_server(text.as_bytes()) {
                        Err(_) => {
                            let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                            return Err(SessionEnd::Stop);
                        }
                        Ok(WsServerFrame::Message { data, .. }) => buffered.push(data),
                        Ok(WsServerFrame::ResumeDone { data, .. }) => {
                            buffered.sort_by_key(|message| message.server_seq);
                            let mut realtime = Vec::new();
                            for message in buffered.drain(..) {
                                if message.server_seq <= data.last_seq {
                                    self.apply_message(connection, message, last_applied)
                                        .await?;
                                } else {
                                    realtime.push(message);
                                }
                            }
                            buffered = realtime;
                            if data.has_more {
                                // `last_seq` is the allocated upper bound
                                // (next_seq - 1); paging continues from the
                                // last persisted message instead.
                                break;
                            }
                            for message in buffered.drain(..) {
                                self.apply_message(connection, message, last_applied)
                                    .await?;
                            }
                            *last_applied = (*last_applied).max(data.last_seq);
                            return Ok(());
                        }
                        Ok(WsServerFrame::Receipt { data, .. }) => {
                            self.apply_receipt_frame(data);
                        }
                        Ok(WsServerFrame::Request { data, .. }) => {
                            self.emit(MessagingEvent::RequestUpdated(RequestUpdatedPayload {
                                pending_count: data.pending_count,
                            }));
                        }
                        Ok(WsServerFrame::Relation { data, .. }) => {
                            self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
                                blocked_count: data.blocked_count,
                            }));
                        }
                        Ok(WsServerFrame::Error { data, .. }) => {
                            retry_after_ms = data.retry_after_ms.or(retry_after_ms);
                        }
                        Ok(WsServerFrame::AuthOk { .. } | WsServerFrame::Pong { .. }) => {}
                    },
                }
            }
        }
    }

    async fn live_loop(
        &self,
        connection: &mut dyn WsConnection,
        shutdown: &mut watch::Receiver<bool>,
        last_applied: &mut u64,
        auth_retry_used: &mut bool,
    ) -> LiveEnd {
        let mut ping = tokio::time::interval(PING_INTERVAL);
        ping.tick().await; // the first tick is immediate
        let watchdog = tokio::time::sleep(SILENCE_TIMEOUT);
        tokio::pin!(watchdog);
        let mut retry_after_ms = None;
        let mut poll = ReceiptPoll::new();
        // Kept across iterations so the status request never stalls frame
        // reads, pings, or the silence watchdog while it is in flight.
        let mut receipts: Option<Pin<Box<dyn Future<Output = bool> + Send + '_>>> = None;

        loop {
            if self.require_network().is_err() {
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return LiveEnd::End(SessionEnd::Stop);
            }
            tokio::select! {
                _ = shutdown.changed() => {
                    let _ = connection.close(WS_CLOSE_NORMAL).await;
                    return LiveEnd::End(SessionEnd::Stop);
                }
                _ = &mut watchdog => {
                    let _ = connection.close(WS_CLOSE_TRY_AGAIN_LATER).await;
                    return LiveEnd::End(SessionEnd::Retry);
                }
                ok = async {
                    match receipts.as_mut() {
                        Some(receipts) => receipts.await,
                        None => std::future::pending::<bool>().await,
                    }
                } => {
                    receipts = None;
                    poll.record(ok);
                }
                _ = tokio::time::sleep_until(poll.deadline), if receipts.is_none() => {
                    receipts = Some(Box::pin(self.recover_missed_receipts()));
                }
                _ = ping.tick() => {
                    let ping = WsClientFrame::Ping {
                        v: WS_PROTOCOL_VERSION,
                        data: WsEmpty {},
                    };
                    if send(connection, &ping).await.is_err() {
                        return LiveEnd::End(SessionEnd::Retry);
                    }
                }
                event = connection.recv() => {
                    watchdog
                        .as_mut()
                        .reset(tokio::time::Instant::now() + SILENCE_TIMEOUT);
                    match event {
                        None => return LiveEnd::End(SessionEnd::Retry),
                        Some(WsEvent::Ignored) => {}
                        Some(WsEvent::Closed { code, .. }) => {
                            return LiveEnd::End(
                                self.close_policy(code, retry_after_ms, auth_retry_used)
                                    .await,
                            );
                        }
                        Some(WsEvent::Text(text)) => match frame::parse_server(text.as_bytes()) {
                            Err(_) => {
                                let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                                return LiveEnd::End(SessionEnd::Stop);
                            }
                            Ok(WsServerFrame::Message { data, .. }) => {
                                if data.server_seq <= *last_applied {
                                    // Replayed after a resume already applied it.
                                } else if data.server_seq == *last_applied + 1 {
                                    if let Err(end) = self
                                        .apply_message(connection, data, last_applied)
                                        .await
                                    {
                                        return LiveEnd::End(end);
                                    }
                                } else {
                                    // Gap: resume immediately; the frame is
                                    // replayed by the server in order.
                                    return LiveEnd::Gap;
                                }
                            }
                            Ok(WsServerFrame::Receipt { data, .. }) => {
                                self.apply_receipt_frame(data);
                            }
                            Ok(WsServerFrame::Request { data, .. }) => {
                                self.emit(MessagingEvent::RequestUpdated(RequestUpdatedPayload {
                                    pending_count: data.pending_count,
                                }));
                            }
                            Ok(WsServerFrame::Relation { data, .. }) => {
                                self.emit(MessagingEvent::RelationUpdated(RelationUpdatedPayload {
                                    blocked_count: data.blocked_count,
                                }));
                            }
                            Ok(WsServerFrame::Error { data, .. }) => {
                                retry_after_ms = data.retry_after_ms.or(retry_after_ms);
                            }
                            Ok(
                                WsServerFrame::ResumeDone { .. }
                                | WsServerFrame::Pong { .. }
                                | WsServerFrame::AuthOk { .. },
                            ) => {}
                        },
                    }
                }
            }
        }
    }

    /// Persists first, then advances `last_applied` and acks. A frame that
    /// could not be persisted neither advances the cursor nor gets acked.
    /// Control-kind envelopes are consumed for cursor purposes but are not
    /// stored and are never acked.
    async fn apply_message(
        &self,
        connection: &mut dyn WsConnection,
        data: WsMessageData,
        last_applied: &mut u64,
    ) -> Result<(), SessionEnd> {
        let Some(bytes) = http::base64url_decode(&data.envelope) else {
            let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
            return Err(SessionEnd::Stop);
        };
        let envelope = match keel_core::envelope::decode(&bytes) {
            Ok(envelope) => envelope,
            Err(_) => {
                let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                return Err(SessionEnd::Stop);
            }
        };
        // §9: the frame id must equal the id inside the envelope.
        if crate::messaging::rows::message_id_text(&envelope.header.id) != data.message_id {
            let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
            return Err(SessionEnd::Stop);
        }
        let control = envelope.header.kind == keel_core::envelope::KIND_CONTROL;
        match self.apply_inbound(&bytes, data.server_seq) {
            Ok(Some(payload)) => self.emit(MessagingEvent::MessageReceived(payload)),
            Ok(None) => {}
            Err(error) if error.code == ErrorCode::Network => {
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return Err(SessionEnd::Stop);
            }
            Err(_) => return Err(SessionEnd::Retry),
        }
        *last_applied = (*last_applied).max(data.server_seq);
        if control {
            return Ok(());
        }
        // A lock that landed mid-apply closes the gate; do not ack after it.
        if self.require_network().is_err() {
            let _ = connection.close(WS_CLOSE_NORMAL).await;
            return Err(SessionEnd::Stop);
        }
        let ack = WsClientFrame::Ack {
            v: WS_PROTOCOL_VERSION,
            data: WsAckData {
                ids: vec![data.message_id],
            },
        };
        send(connection, &ack).await.map_err(|()| SessionEnd::Retry)
    }

    fn apply_receipt_frame(&self, data: WsReceiptData) {
        let status = data.status;
        if let Ok(true) = self.apply_receipt(&data.message_id, status) {
            self.emit(MessagingEvent::ReceiptUpdated(ReceiptUpdatedPayload {
                message_id: data.message_id,
                status,
            }));
        }
    }

    /// Receipts are best-effort; the status endpoint fills the gaps after a
    /// resume and periodically while the live connection idles. Only terminal
    /// upgrades are applied, so repeated polls emit nothing new. Returns false
    /// when the poll itself failed, so the caller can back off.
    pub(crate) async fn recover_missed_receipts(&self) -> bool {
        let ids = match self.pending_receipt_ids() {
            Ok(ids) => ids,
            Err(_) => return false,
        };
        if ids.is_empty() {
            return true;
        }
        let Ok(applied) = self.refresh_receipts(&ids).await else {
            return false;
        };
        for (message_id, status) in applied {
            self.emit(MessagingEvent::ReceiptUpdated(ReceiptUpdatedPayload {
                message_id,
                status,
            }));
        }
        true
    }

    async fn close_policy(
        &self,
        code: u16,
        retry_after_ms: Option<u64>,
        auth_retry_used: &mut bool,
    ) -> SessionEnd {
        match code {
            WS_CLOSE_NORMAL | WS_CLOSE_PROTOCOL_ERROR => SessionEnd::Stop,
            WS_CLOSE_FORBIDDEN | WS_CLOSE_SESSION_REPLACED => {
                // Local data is kept; only the login state goes away.
                self.end_session();
                SessionEnd::Stop
            }
            WS_CLOSE_AUTH_FAILED => {
                if *auth_retry_used {
                    self.end_session();
                    return SessionEnd::Stop;
                }
                *auth_retry_used = true;
                if self.recover_auth().await.is_ok() {
                    SessionEnd::Retry
                } else {
                    self.end_session();
                    SessionEnd::Stop
                }
            }
            _ => retry_after_ms.map_or(SessionEnd::Retry, SessionEnd::RetryAfter),
        }
    }
}

/// Reads one frame with the shared heartbeat and silence watchdog; pings are
/// sent from inside so every phase keeps the connection alive.
async fn next_event(
    connection: &mut dyn WsConnection,
    shutdown: &mut watch::Receiver<bool>,
    heartbeat: &mut Heartbeat,
) -> Next {
    loop {
        tokio::select! {
            event = connection.recv() => {
                heartbeat.deadline = tokio::time::Instant::now() + SILENCE_TIMEOUT;
                return match event {
                    Some(event) => Next::Event(event),
                    // The stream ended without a close frame; reconnect.
                    None => Next::Event(WsEvent::Closed {
                        code: WS_CLOSE_TRY_AGAIN_LATER,
                        reason: String::new(),
                    }),
                };
            }
            _ = shutdown.changed() => return Next::Shutdown,
            _ = tokio::time::sleep_until(heartbeat.deadline) => return Next::Silence,
            _ = heartbeat.ping.tick() => {
                let ping = WsClientFrame::Ping {
                    v: WS_PROTOCOL_VERSION,
                    data: WsEmpty {},
                };
                if send(connection, &ping).await.is_err() {
                    return Next::Event(WsEvent::Closed {
                        code: WS_CLOSE_TRY_AGAIN_LATER,
                        reason: String::new(),
                    });
                }
            }
        }
    }
}

async fn send(connection: &mut dyn WsConnection, frame: &WsClientFrame) -> Result<(), ()> {
    let text = frame::encode_client(frame).map_err(|_| ())?;
    connection.send_text(text).await.map_err(|_| ())
}

fn backoff_delay(attempt: usize) -> Duration {
    let base_seconds = BACKOFF_SECONDS[attempt.min(BACKOFF_SECONDS.len() - 1)];
    let base_ms = base_seconds.saturating_mul(1_000);
    Duration::from_millis(base_ms.saturating_add(jitter_ms(base_ms)))
}

/// Up to 25% extra so reconnecting clients do not synchronize.
fn jitter_ms(base_ms: u64) -> u64 {
    let mut bytes = [0u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        return 0;
    }
    let value = u64::from(u32::from_le_bytes(bytes));
    value % (base_ms / 4).max(1)
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use keel_contracts::messaging::{MessageKind, SessionLoginRequest, SessionStatus};
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::keys::comm_key;
    use keel_core::{KeyPair, Mnemonic, envelope};
    use serde_json::{Value, json};

    use super::super::conn::{MockWs, MockWsConnector};
    use super::backoff_delay;
    use crate::messaging::MessagingService;
    use crate::messaging::error::TransportError;
    use crate::messaging::events::MessagingEvent;
    use crate::messaging::http;
    use crate::messaging::transport::{HttpRequest, HttpResponse, MockHttp};
    use crate::store::FileStore;
    use crate::{BiometricSnapshot, SessionEnv, VaultSession};

    const PASSWORD: &str = "correct horse battery staple";
    const FAR_FUTURE: u64 = 4_000_000_000_000;
    const PEER_MNEMONIC: [u8; 16] = [0x22; 16];

    struct Env;

    impl SessionEnv for Env {
        fn biometric(&self) -> BiometricSnapshot {
            BiometricSnapshot {
                availability: BiometricAvailability::Unsupported,
                strong: false,
            }
        }

        fn push_state(&self) -> PushState {
            PushState {
                enabled: false,
                permission: NotificationPermission::Undetermined,
                token_available: false,
            }
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("keel-msg-ws-{}-{name}", std::process::id()));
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

    #[derive(Default)]
    struct Collector(Mutex<Vec<MessagingEvent>>);

    impl Collector {
        fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn events(&self) -> Vec<MessagingEvent> {
            self.0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    impl crate::messaging::events::MessagingEventSink for Collector {
        fn emit(&self, event: MessagingEvent) {
            self.0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(event);
        }
    }

    struct Harness {
        vault: Arc<VaultSession>,
        service: MessagingService,
        http: Arc<MockHttp>,
        ws: Arc<MockWsConnector>,
        events: Arc<Collector>,
        _dir: TestDir,
    }

    fn harness(name: &str, network: bool) -> Harness {
        let dir = TestDir::new(name);
        let vault = Arc::new(VaultSession::new(
            FileStore::new(dir.path().join("keystore.v1")),
            Arc::new(Env),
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
        if network {
            assert!(vault.network_enable().expect("enable").enabled);
        }
        let http = Arc::new(MockHttp::new());
        let ws = MockWsConnector::new();
        let events = Collector::new();
        let service = MessagingService::with_transport(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::clone(&http) as Arc<dyn crate::messaging::transport::HttpTransport>,
        )
        .expect("service")
        .with_ws_connector(Arc::clone(&ws) as Arc<dyn super::super::conn::WsConnector>)
        .with_event_sink(
            Arc::clone(&events) as Arc<dyn crate::messaging::events::MessagingEventSink>
        );
        Harness {
            vault,
            service,
            http,
            ws,
            events,
            _dir: dir,
        }
    }

    fn peer() -> (KeyPair, String) {
        let key =
            comm_key(&Mnemonic::from_entropy(&PEER_MNEMONIC).expect("mnemonic")).expect("comm");
        let address = keel_core::address::of_key(&key).expect("address");
        (key, address)
    }

    fn credentials(access: &str, refresh: &str) -> Vec<u8> {
        json!({
            "address": "keel1me",
            "accessToken": access,
            "accessExpiresAt": FAR_FUTURE,
            "refreshToken": refresh,
            "refreshExpiresAt": FAR_FUTURE,
            "isNewAccount": false,
        })
        .to_string()
        .into_bytes()
    }

    async fn login(harness: &Harness) -> SessionStatus {
        harness.http.push(
            200,
            json!({
                "challengeId": "challenge-1",
                "challenge": http::base64url_encode(&[0x5A; 32]),
                "iat": 1_700_000_000u64,
                "expiresAt": FAR_FUTURE,
                "purpose": "login",
            })
            .to_string()
            .into_bytes(),
        );
        harness.http.push(200, credentials("access-1", "refresh-1"));
        harness
            .service
            .session_login(SessionLoginRequest {})
            .await
            .expect("login")
    }

    fn accepted() -> impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static {
        |request| {
            let body: Value =
                serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
            let wire = http::base64url_decode(body["envelope"].as_str().expect("envelope"))
                .expect("base64url");
            let envelope = envelope::decode(&wire).expect("envelope decode");
            HttpResponse {
                status: 202,
                body: json!({
                    "id": http::base64url_encode(&envelope.header.id),
                    "serverSeq": 5u64,
                    "receivedAt": 100u64,
                })
                .to_string()
                .into_bytes(),
                retry_after_ms: None,
            }
        }
    }

    fn inbound_frame(harness: &Harness, id: [u8; 16], seq: u64) -> Value {
        let (peer_key, peer_address) = peer();
        let own = harness.vault.chat_address().expect("own");
        let own_public = harness.vault.comm_public_key().expect("own key");
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_111_000,
            envelope::KIND_TEXT,
            &envelope::text_inner("ws hi"),
        )
        .expect("seal");
        json!({
            "type": "message",
            "v": 1,
            "data": {
                "messageId": http::base64url_encode(&id),
                "serverSeq": seq,
                "envelope": http::base64url_encode(&envelope::encode(&sealed)),
                "receivedAt": 1_700_000_112_000u64,
            }
        })
    }

    fn sent_frames(script: &MockWs) -> Vec<Value> {
        script
            .sent()
            .iter()
            .map(|text| serde_json::from_str(text).expect("sent json"))
            .collect()
    }

    fn shutdown() -> tokio::sync::watch::Receiver<bool> {
        let (sender, receiver) = tokio::sync::watch::channel(false);
        // Dropping the sender makes `changed()` resolve immediately, which
        // would end every session before it could read a scripted frame.
        std::mem::forget(sender);
        receiver
    }

    #[tokio::test]
    async fn authenticates_resumes_and_applies_live_frames_in_order() {
        let harness = harness("live", true);
        login(&harness).await;
        harness.http.push_fn(accepted());
        let sent = harness
            .service
            .message_send(keel_contracts::messaging::MessageSendRequest {
                to: peer().1,
                client_id: "client-1".into(),
                kind: MessageKind::Text,
                text: Some("hello".into()),
                attachments: None,
            })
            .await
            .expect("send");
        // Missed-receipt recovery after the resume.
        harness
            .http
            .push(200, json!({"statuses": []}).to_string().into_bytes());
        // The send above already emitted its own relation update; only events
        // from the websocket session belong to the sequence below.
        let baseline = harness.events.events().len();

        let script = MockWs::new();
        script.queue_json(&json!({
            "type": "auth_ok",
            "v": 1,
            "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        script.queue_json(&json!({
            "type": "resume_done",
            "v": 1,
            "data": {"lastSeq": 7, "hasMore": false},
        }));
        script.queue_json(&inbound_frame(&harness, [0x33; 16], 8));
        script.queue_json(&json!({
            "type": "receipt",
            "v": 1,
            "data": {"messageId": sent.id, "status": "delivered"},
        }));
        script.queue_json(&json!({
            "type": "request",
            "v": 1,
            "data": {"change": "created", "pendingCount": 2},
        }));
        script.queue_json(&json!({
            "type": "relation",
            "v": 1,
            "data": {"change": "blocked", "blockedCount": 1},
        }));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let frames = sent_frames(&script);
        // Heartbeat pings are timing-dependent (and the test binary may be
        // starved on a loaded machine), so assert on the protocol frames only.
        let types: Vec<&str> = frames
            .iter()
            .map(|frame| frame["type"].as_str().expect("type"))
            .filter(|kind| *kind != "ping")
            .collect();
        assert_eq!(types, vec!["auth", "resume", "ack"]);
        let resume = frames
            .iter()
            .find(|frame| frame["type"] == "resume")
            .expect("resume");
        assert_eq!(resume["data"]["afterSeq"], 0);
        let ack = frames
            .iter()
            .find(|frame| frame["type"] == "ack")
            .expect("ack");
        assert_eq!(
            ack["data"]["ids"][0].as_str(),
            Some(http::base64url_encode(&[0x33; 16]).as_str())
        );
        let auth = frames
            .iter()
            .find(|frame| frame["type"] == "auth")
            .expect("auth");
        assert_eq!(auth["data"]["accessToken"].as_str(), Some("access-1"));

        let events: Vec<MessagingEvent> = harness
            .events
            .events()
            .into_iter()
            .skip(baseline)
            .filter(|event| !matches!(event, MessagingEvent::SessionUpdated(_)))
            .collect();
        assert!(matches!(
            events[0],
            MessagingEvent::MessageReceived(ref payload) if payload.server_seq == 8
        ));
        // The delivered receipt also promotes the pending request, so the
        // acceptance relation update lands before the receipt event itself.
        assert!(matches!(
            events[1],
            MessagingEvent::RelationUpdated(ref payload) if payload.blocked_count == 0
        ));
        assert!(matches!(
            events[2],
            MessagingEvent::ReceiptUpdated(ref payload)
                if payload.message_id == sent.id && payload.status == keel_contracts::messaging::DeliveryStatus::Delivered
        ));
        assert!(matches!(
            events[3],
            MessagingEvent::RequestUpdated(ref payload) if payload.pending_count == 2
        ));
        assert!(matches!(
            events[4],
            MessagingEvent::RelationUpdated(ref payload) if payload.blocked_count == 1
        ));

        let listed = harness
            .service
            .message_list(keel_contracts::messaging::MessageListRequest {
                address: peer().1,
                before_seq: None,
                limit: 10,
            })
            .expect("list");
        assert_eq!(listed.messages.len(), 2, "outgoing copy plus inbound");
        // `message_list` pages by `local_seq` and returns ascending (old → new):
        // the outgoing row was inserted first, the inbound row second.
        assert_eq!(
            listed.messages[0].direction,
            keel_contracts::messaging::MessageDirection::Out
        );
        assert_eq!(
            listed.messages[1].direction,
            keel_contracts::messaging::MessageDirection::In
        );
        assert_eq!(listed.messages[1].server_seq, Some(8));
    }

    #[tokio::test]
    async fn a_sequence_gap_resumes_from_the_last_applied_seq() {
        let harness = harness("gap", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_json(&json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 7, "hasMore": false},
        }));
        script.queue_json(&inbound_frame(&harness, [0x44; 16], 9));
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 9, "hasMore": false},
        }));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let frames = sent_frames(&script);
        let resumes: Vec<u64> = frames
            .iter()
            .filter(|frame| frame["type"] == "resume")
            .map(|frame| frame["data"]["afterSeq"].as_u64().expect("afterSeq"))
            .collect();
        assert_eq!(resumes, vec![0, 7]);
        assert!(
            !harness
                .events
                .events()
                .iter()
                .any(|event| matches!(event, MessagingEvent::MessageReceived(_))),
            "the gapped frame is not applied"
        );
    }

    #[tokio::test]
    async fn truncated_pages_resume_from_the_last_applied_message() {
        let harness = harness("pages", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_json(&json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        script.queue_json(&inbound_frame(&harness, [0x51; 16], 1));
        script.queue_json(&inbound_frame(&harness, [0x52; 16], 2));
        script.queue_json(&inbound_frame(&harness, [0x53; 16], 3));
        // Realtime frame arriving while the resume is still paging: it must
        // stay buffered until the resume finishes, not jump the replay.
        script.queue_json(&inbound_frame(&harness, [0x5A; 16], 10));
        // `lastSeq` is the allocated upper bound (next_seq - 1), past the rows
        // this truncated page carried; paging must not jump to it.
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 5, "hasMore": true},
        }));
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 6, "hasMore": false},
        }));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let frames = sent_frames(&script);
        let resumes: Vec<u64> = frames
            .iter()
            .filter(|frame| frame["type"] == "resume")
            .map(|frame| frame["data"]["afterSeq"].as_u64().expect("afterSeq"))
            .collect();
        assert_eq!(resumes, vec![0, 3]);
        let acks: Vec<String> = frames
            .iter()
            .filter(|frame| frame["type"] == "ack")
            .flat_map(|frame| {
                frame["data"]["ids"]
                    .as_array()
                    .expect("ids")
                    .iter()
                    .map(|id| id.as_str().expect("id").to_owned())
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(
            acks,
            vec![
                http::base64url_encode(&[0x51; 16]),
                http::base64url_encode(&[0x52; 16]),
                http::base64url_encode(&[0x53; 16]),
                http::base64url_encode(&[0x5A; 16]),
            ]
        );
    }

    #[tokio::test]
    async fn a_frame_id_that_differs_from_the_envelope_id_is_a_protocol_error() {
        let harness = harness("id-mismatch", true);
        login(&harness).await;

        let mut frame = inbound_frame(&harness, [0x61; 16], 1);
        frame["data"]["messageId"] = json!(http::base64url_encode(&[0x62; 16]));

        let script = MockWs::new();
        script.queue_json(&json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 0, "hasMore": false},
        }));
        script.queue_json(&frame);
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let frames = sent_frames(&script);
        assert!(
            frames.iter().all(|frame| frame["type"] != "ack"),
            "a mismatched frame must never be acked"
        );
        let rows: i64 = harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))?)
            })
            .expect("count");
        assert_eq!(rows, 0);
    }

    #[tokio::test]
    async fn control_envelopes_advance_the_cursor_without_being_acked() {
        let harness = harness("control-frame", true);
        login(&harness).await;
        let (peer_key, peer_address) = peer();
        let own = harness.vault.chat_address().expect("own");
        let own_public = harness.vault.comm_public_key().expect("own key");
        let id = [0x63; 16];
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_111_000,
            envelope::KIND_CONTROL,
            &envelope::ack_inner(&[[0x01; 16]]),
        )
        .expect("seal");
        let frame = json!({
            "type": "message",
            "v": 1,
            "data": {
                "messageId": http::base64url_encode(&id),
                "serverSeq": 1u64,
                "envelope": http::base64url_encode(&envelope::encode(&sealed)),
                "receivedAt": 100u64,
            }
        });

        let script = MockWs::new();
        script.queue_json(&json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        script.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 0, "hasMore": false},
        }));
        script.queue_json(&frame);
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let frames = sent_frames(&script);
        assert!(
            frames.iter().all(|frame| frame["type"] != "ack"),
            "control frames are not user messages and must not be acked"
        );
        let rows: i64 = harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))?)
            })
            .expect("count");
        assert_eq!(rows, 0);
    }

    #[tokio::test]
    async fn a_4401_close_refreshes_once_and_reconnects() {
        let harness = harness("4401", true);
        login(&harness).await;
        harness.http.push(200, credentials("access-2", "refresh-2"));

        let first = MockWs::new();
        // The server sends `error{AUTH_FAILED}` first, then closes 4401.
        first.queue_json(&json!({
            "type": "error", "v": 1, "data": {"code": "AUTH_FAILED"},
        }));
        first.queue_close(4401);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        }));
        second.queue_json(&json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": 0, "hasMore": false},
        }));
        second.queue_close(1000);
        harness.ws.push(Arc::clone(&second));

        harness.service.run_websocket(shutdown()).await;

        let requests = harness.http.requests();
        assert_eq!(requests.len(), 3, "challenge, verify, refresh");
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        let frames = sent_frames(&second);
        assert_eq!(frames[0]["data"]["accessToken"].as_str(), Some("access-2"));
        assert!(harness.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_4403_close_logs_out_and_stops() {
        let harness = harness("4403", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_close(4403);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(harness.service.tokens().load().expect("tokens").is_none());
    }

    #[tokio::test]
    async fn a_4400_close_never_reconnects() {
        let harness = harness("4400", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_close(4400);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert!(harness.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn the_gate_closed_before_start_never_connects() {
        let harness = harness("gate", false);
        harness.service.run_websocket(shutdown()).await;
        assert!(harness.http.requests().is_empty());
    }

    #[test]
    fn backoff_follows_the_contract_table_with_jitter() {
        let bases = [1_000u64, 2_000, 4_000, 8_000, 16_000, 30_000];
        for (attempt, base) in bases.iter().enumerate() {
            let delay = backoff_delay(attempt).as_millis() as u64;
            assert!(
                (*base..base + base / 4).contains(&delay),
                "attempt {attempt}"
            );
        }
        let capped = backoff_delay(99).as_millis() as u64;
        assert!((30_000..30_000 + 7_500).contains(&capped));
    }

    #[tokio::test]
    async fn an_offline_connect_retries_then_stops_on_shutdown() {
        let harness = harness("offline", true);
        login(&harness).await;
        // No scripted connection: the connector reports offline.
        let (tx, rx) = tokio::sync::watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            let _ = tx.send(true);
        });
        harness.service.run_websocket(rx).await;
        assert!(
            harness
                .events
                .events()
                .iter()
                .all(|event| matches!(event, MessagingEvent::SessionUpdated(_)))
        );
        assert_eq!(harness.http.requests().len(), 2, "no HTTP on WS retry");
    }

    #[tokio::test]
    async fn receipt_poll_backs_off_then_resets() {
        let mut poll = super::ReceiptPoll::new();
        assert_eq!(poll.interval, super::RECEIPT_POLL_INTERVAL);
        poll.record(false);
        assert_eq!(poll.interval, super::RECEIPT_POLL_INTERVAL * 2);
        poll.record(false);
        assert_eq!(poll.interval, super::RECEIPT_POLL_INTERVAL * 4);
        for _ in 0..10 {
            poll.record(false);
        }
        assert_eq!(poll.interval, super::RECEIPT_POLL_MAX_INTERVAL);
        poll.record(true);
        assert_eq!(poll.interval, super::RECEIPT_POLL_INTERVAL);
    }

    #[tokio::test]
    async fn a_transport_level_connect_error_is_retryable() {
        // Covered by the offline test above; this pins the error identity the
        // mock returns when its script queue runs dry.
        let ws = MockWsConnector::new();
        let connector: Arc<dyn super::super::conn::WsConnector> = ws;
        assert!(matches!(
            connector.connect("ws://test".into()).await,
            Err(TransportError::Offline)
        ));
    }
}
