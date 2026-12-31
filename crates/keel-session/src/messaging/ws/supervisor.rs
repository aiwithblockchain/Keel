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
    ReceiptUpdatedPayload, RelationUpdatedPayload, RequestUpdatedPayload, WsConnectionState,
    WsStatusPayload,
};
use keel_contracts::ws::{
    WS_CLOSE_AUTH_FAILED, WS_CLOSE_FORBIDDEN, WS_CLOSE_INTERNAL, WS_CLOSE_NORMAL,
    WS_CLOSE_PROTOCOL_ERROR, WS_CLOSE_SESSION_REPLACED, WS_CLOSE_TRY_AGAIN_LATER,
    WS_PROTOCOL_VERSION, WsAckData, WsAuthData, WsClientFrame, WsEmpty, WsMessageData,
    WsReceiptData, WsResumeData, WsServerFrame,
};
use tokio::sync::watch;

use super::conn::{WsConnection, WsEvent};
use super::frame;
use crate::messaging::events::MessagingEvent;
use crate::messaging::messages::{InboundFailure, TerminalReason};
use crate::messaging::{MessagingService, http};

const PING_INTERVAL: Duration = Duration::from_secs(25);
const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);
/// Receipts are not replayed on resume, so the live loop re-polls the status
/// endpoint while idle. Backs off when the poll itself fails.
const RECEIPT_POLL_INTERVAL: Duration = Duration::from_secs(60);
const RECEIPT_POLL_MAX_INTERVAL: Duration = Duration::from_secs(300);
/// Foreground/push wake reconciliation is a liveness probe of the live
/// socket: a healthy server answers a resume with its first frame within a
/// normal round trip, while a dead half-open socket must fail into a reconnect
/// long before the 60 s silence watchdog. Slow mobile networks can push a
/// fresh connection's RTT past several seconds, so leave enough headroom not
/// to tear down a healthy socket.
#[cfg(not(test))]
const WAKE_RECONCILE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const WAKE_RECONCILE_TIMEOUT: Duration = Duration::from_millis(150);

const BACKOFF_SECONDS: [u64; 6] = [1, 2, 4, 8, 16, 30];

#[cfg(test)]
type WsAuthFailedTestHook = std::cell::RefCell<Option<Box<dyn FnOnce(&MessagingService)>>>;

#[cfg(test)]
thread_local! {
    static WS_AUTH_FAILED_TEST_HOOK: WsAuthFailedTestHook = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn set_ws_auth_failed_test_hook(hook: Box<dyn FnOnce(&MessagingService)>) {
    WS_AUTH_FAILED_TEST_HOOK.with(|slot| *slot.borrow_mut() = Some(hook));
}

#[cfg(test)]
fn run_ws_auth_failed_test_hook(service: &MessagingService) {
    WS_AUTH_FAILED_TEST_HOOK.with(|slot| {
        if let Some(hook) = slot.borrow_mut().take() {
            hook(service);
        }
    });
}

/// Idle reconciliation: while the live connection is quiet (pongs excluded),
/// re-run resume so a silently dropped server frame is recovered without a
/// reconnect. Jittered like the backoff.
#[cfg(not(test))]
const RECONCILE_INTERVAL: Duration = Duration::from_secs(120);
/// Unit tests keep the mechanism on real time but shortened; the production
/// value above is the one shipped.
#[cfg(test)]
const RECONCILE_INTERVAL: Duration = Duration::from_millis(250);
/// Consecutive retryable sessions without progress before the supervisor
/// drops from the short backoff to a slow retry cadence. Authentication alone
/// is not progress: a frame that can never be applied would otherwise
/// reconnect forever at the short backoff. The supervisor never gives up on
/// its own — an outage that outlives the short backoff (roughly two minutes
/// across eight attempts) still
/// recovers when the network returns, and a frame that can never be applied
/// keeps hitting the upgrade limiter only at this bounded, low rate. Only the
/// gate or a terminal close ends the run.
#[cfg(not(test))]
const MAX_FAILED_SESSIONS: usize = 8;
#[cfg(test)]
const MAX_FAILED_SESSIONS: usize = 3;
/// Retry cadence once the short backoff is exhausted. Equal to the backoff
/// cap, and pinned explicitly so the long-run rate stays bounded even if the
/// backoff table changes; jitter keeps clients that went offline together
/// from reconnecting in lockstep.
#[cfg(not(test))]
const SLOW_RETRY_INTERVAL: Duration = Duration::from_secs(30);
#[cfg(test)]
const SLOW_RETRY_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionEnd {
    /// No auto-reconnect for this run; carries the close code reported to the
    /// UI. Lock-driven stops close 1000 and may be suppressed by the shell.
    Stop(u16),
    /// A terminal close whose Stopped `ws-status` was already published before
    /// the session was cleared, so the UI sees the close code before
    /// `session-updated`. The run stops without publishing it again.
    StopNotified(u16),
    Retry,
    /// `error` frame asked for a specific delay (close 4429).
    RetryAfter(u64),
}

enum LiveEnd {
    Gap,
    /// The connection was idle long enough to reconcile via a resume.
    Reconcile,
    /// A foreground/push wake asked the live session to resume immediately.
    WakeReconcile,
    End(SessionEnd),
}

/// Client heartbeat shared by the auth, resume, and live phases: ping every
/// 25 s and treat 60 s without any frame as a dead connection.
struct Heartbeat {
    ping: tokio::time::Interval,
    deadline: tokio::time::Instant,
    timeout: Duration,
}

impl Heartbeat {
    fn new() -> Self {
        Self::with_timeout(SILENCE_TIMEOUT)
    }

    fn with_timeout(timeout: Duration) -> Self {
        Self {
            ping: tokio::time::interval_at(
                tokio::time::Instant::now() + PING_INTERVAL,
                PING_INTERVAL,
            ),
            deadline: tokio::time::Instant::now() + timeout,
            timeout,
        }
    }

    /// Arms the silence window for the next wait. Callers invoke this only
    /// after finishing work for the previous frame, so slow frame application
    /// or replay handling is never charged against the next frame's timeout.
    fn arm(&mut self) {
        self.deadline = tokio::time::Instant::now() + self.timeout;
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
    pub async fn run_websocket(&self, shutdown: watch::Receiver<bool>) {
        let (wake_tx, wake) = watch::channel(0u64);
        self.run_websocket_with_wake(shutdown, wake).await;
        drop(wake_tx);
    }

    /// Like [`Self::run_websocket`], but a foreground wake interrupts the
    /// reconnect backoff and starts the next attempt immediately. Wakes
    /// covered by a completed resume are cleared; unconsumed wakes still
    /// interrupt backoff.
    pub async fn run_websocket_with_wake(
        &self,
        mut shutdown: watch::Receiver<bool>,
        mut wake: watch::Receiver<u64>,
    ) {
        let mut attempt = 0usize;
        let mut failed_sessions = 0usize;
        let mut slow_retry = false;
        let mut auth_retry_used = false;
        loop {
            if *shutdown.borrow() || self.require_network().is_err() {
                // Leaving without a terminal close publishes nothing (a
                // lock-driven stop is expected), but the snapshot must not keep
                // claiming a connection: a cold `session_status` would report
                // it forever.
                self.forget_ws_status();
                return;
            }
            let (end, progressed) = self
                .ws_session(&mut shutdown, &mut wake, &mut auth_retry_used)
                .await;
            if progressed {
                // Only a session that completed its resume (or persisted a
                // frame) resets the backoff: authentication alone proves
                // nothing about the inbound path, and resetting on it turns a
                // frame that can never be applied into a one-second reconnect
                // storm against the upgrade rate limiter.
                attempt = 0;
                failed_sessions = 0;
                slow_retry = false;
            }
            let mut delay = match end {
                // Terminal for this run. A lock-driven stop closes 1000 and is
                // expected; the shell may suppress showing it as an error.
                SessionEnd::Stop(close_code) => {
                    self.publish_stopped(close_code);
                    return;
                }
                // The policy already published the Stopped status before it
                // cleared the session; a second emit could race the UI's
                // logout handling and would show the stop twice.
                SessionEnd::StopNotified(_) => return,
                SessionEnd::Retry => {
                    // A dropped session usually means the network path changed;
                    // idle HTTP connections from before the drop may be dead.
                    self.transport().reset_connections();
                    backoff_delay(attempt)
                }
                SessionEnd::RetryAfter(ms) => {
                    self.transport().reset_connections();
                    backoff_delay(attempt).max(Duration::from_millis(ms))
                }
            };
            // A wake that arrived while the session was connecting,
            // authenticating, resuming, or recovering receipts was not
            // covered by a completed resume. Reconnect immediately instead of
            // sleeping through the backoff (which can be up to slow retry).
            if matches!(wake.has_changed(), Ok(true)) {
                wake.borrow_and_update();
                attempt = 0;
                failed_sessions = 0;
                slow_retry = false;
                keel_core::log::write(format_args!(
                    "keel-messaging: reconnect woken by foreground"
                ));
                let status = WsStatusPayload {
                    state: WsConnectionState::Disconnected,
                    attempt: Some(0),
                    retry_in_ms: None,
                    close_code: None,
                };
                self.record_ws_status(status);
                self.emit(MessagingEvent::WsStatus(status));
                continue;
            }
            if !progressed {
                failed_sessions = failed_sessions.saturating_add(1);
                if failed_sessions >= MAX_FAILED_SESSIONS && !slow_retry {
                    // The short backoff is exhausted (typical of an outage
                    // longer than ~2 min). Keep retrying at a low rate instead
                    // of stopping for good: the supervisor must recover on
                    // its own once the network returns.
                    slow_retry = true;
                    keel_core::log::write(format_args!(
                        "keel-messaging: supervisor entering slow retry after {failed_sessions} sessions without progress"
                    ));
                }
            }
            if slow_retry {
                // A fixed low-rate cadence, not `max(backoff, slow)`: the
                // short backoff keeps escalating during the outage and must
                // not stretch the interval past the cap. A server-requested
                // longer delay is still honored.
                let slow = slow_retry_delay();
                delay = match end {
                    SessionEnd::RetryAfter(ms) => slow.max(Duration::from_millis(ms)),
                    _ => slow,
                };
            }
            keel_core::log::write(format_args!(
                "keel-messaging: reconnect attempt={attempt} delay_ms={} progressed={progressed}",
                delay.as_millis()
            ));
            let status = WsStatusPayload {
                state: WsConnectionState::Disconnected,
                attempt: Some(u32::try_from(attempt).unwrap_or(u32::MAX)),
                retry_in_ms: Some(u64::try_from(delay.as_millis()).unwrap_or(u64::MAX)),
                close_code: None,
            };
            self.record_ws_status(status);
            self.emit(MessagingEvent::WsStatus(status));
            attempt = attempt.saturating_add(1);
            let mut wake_open = true;
            let sleep = tokio::time::sleep(delay);
            tokio::pin!(sleep);
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        // Same as the loop-top exit: nothing is published, but no
                        // pending-retry snapshot may outlive the run.
                        self.forget_ws_status();
                        return;
                    }
                    changed = wake.changed(), if wake_open => {
                        if changed.is_err() {
                            // The shell dropped its sender; keep waiting for the
                            // backoff without spinning on a closed channel.
                            wake_open = false;
                            continue;
                        }
                        attempt = 0;
                        failed_sessions = 0;
                        slow_retry = false;
                        keel_core::log::write(format_args!(
                            "keel-messaging: reconnect woken by foreground"
                        ));
                        let status = WsStatusPayload {
                            state: WsConnectionState::Disconnected,
                            attempt: Some(0),
                            retry_in_ms: None,
                            close_code: None,
                        };
                        self.record_ws_status(status);
                        self.emit(MessagingEvent::WsStatus(status));
                        break;
                    }
                    _ = &mut sleep => {
                        break;
                    }
                }
            }
        }
    }

    async fn ws_session(
        &self,
        shutdown: &mut watch::Receiver<bool>,
        wake: &mut watch::Receiver<u64>,
        auth_retry_used: &mut bool,
    ) -> (SessionEnd, bool) {
        let token = match self.access_token_for_ws().await {
            Ok(token) => token,
            Err(error) if error.code == ErrorCode::AuthFailed => {
                // `refresh_inner` 401 already published stopped(4401) and ended
                // the session; local credential failures have no terminal stop
                // yet, so publish/end once here (same order as the close path).
                #[cfg(test)]
                run_ws_auth_failed_test_hook(self);
                if self.publish_terminal_stop_once(WS_CLOSE_AUTH_FAILED) {
                    self.end_session();
                }
                return (SessionEnd::StopNotified(WS_CLOSE_AUTH_FAILED), false);
            }
            Err(error) => {
                keel_core::log::write(format_args!(
                    "keel-messaging: no ws access token ({:?}); retrying",
                    error.code
                ));
                return (SessionEnd::Retry, false);
            }
        };
        let connector = std::sync::Arc::clone(self.ws_connector());
        let url = match frame::websocket_url(self.base_url()) {
            Ok(url) => url,
            // A plaintext non-local base is a configuration error; retrying
            // cannot fix it.
            Err(_) => return (SessionEnd::Stop(WS_CLOSE_INTERNAL), false),
        };
        let connect = connector.connect(url);
        tokio::pin!(connect);
        let connected = tokio::select! {
            biased;
            _ = shutdown.changed() => {
                keel_core::log::write(format_args!(
                    "keel-messaging: ws connect cancelled by stop"
                ));
                return (SessionEnd::Stop(WS_CLOSE_NORMAL), false);
            }
            result = &mut connect => result,
        };
        let mut connection = match connected {
            Ok(connection) => connection,
            Err(error) => {
                keel_core::log::write(format_args!(
                    "keel-messaging: ws connect failed ({error:?}); retrying"
                ));
                return (SessionEnd::Retry, false);
            }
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
                    return (SessionEnd::Stop(WS_CLOSE_NORMAL), false);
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
                    Ok(WsServerFrame::AuthOk { .. }) => {
                        keel_core::log::write(format_args!("keel-messaging: auth_ok"));
                        // A live connection proves the last recorded failure
                        // no longer applies.
                        self.clear_connection_error();
                        let status = WsStatusPayload {
                            state: WsConnectionState::Connected,
                            attempt: None,
                            retry_in_ms: None,
                            close_code: None,
                        };
                        self.record_ws_status(status);
                        self.emit(MessagingEvent::WsStatus(status));
                        break;
                    }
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
                        // A client-detected protocol violation closes 4400 and
                        // takes the same terminal policy as a server 4400.
                        let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                        let end = self
                            .close_policy(WS_CLOSE_PROTOCOL_ERROR, None, auth_retry_used)
                            .await;
                        return (end, false);
                    }
                },
            }
        }

        *auth_retry_used = false;
        let mut last_applied = match self.last_inbound_seq() {
            Ok(seq) => seq,
            Err(error) => {
                // No cursor, no resume: log it, since this looks identical to
                // "never sent a resume" from the server side.
                keel_core::log::write(format_args!(
                    "keel-messaging: cursor read failed ({:?}); resume skipped",
                    error.code
                ));
                return (SessionEnd::Retry, false);
            }
        };
        let start_cursor = last_applied;
        if let Err(end) = self
            .resume_until_done(
                &mut *connection,
                shutdown,
                &mut last_applied,
                auth_retry_used,
                SILENCE_TIMEOUT,
            )
            .await
        {
            // Still progress if this session persisted some frames before it
            // failed; otherwise the backoff must keep escalating.
            return (end, last_applied > start_cursor);
        }
        // A wake that landed during connect/auth/resume is covered by this
        // completed resume. Clear it before receipt recovery so a wake that
        // lands during recovery is not swallowed and can trigger a reconcile.
        // Known residual: a wake landing after resume_done was processed but
        // before this borrow is cleared as covered; the window is tiny and
        // left unchanged as tech debt.
        wake.borrow_and_update();
        self.recover_missed_receipts().await;

        loop {
            let end = self
                .live_loop(
                    &mut *connection,
                    shutdown,
                    wake,
                    &mut last_applied,
                    auth_retry_used,
                )
                .await;
            // Completing auth and resume is not progress: a live frame that
            // can never be applied must still escalate the backoff and hit
            // the no-progress limit. Only a persisted frame (cursor moved)
            // resets it.
            let timeout = match end {
                LiveEnd::WakeReconcile => WAKE_RECONCILE_TIMEOUT,
                LiveEnd::Gap | LiveEnd::Reconcile => SILENCE_TIMEOUT,
                LiveEnd::End(end) => return (end, last_applied > start_cursor),
            };
            if let Err(end) = self
                .resume_until_done(
                    &mut *connection,
                    shutdown,
                    &mut last_applied,
                    auth_retry_used,
                    timeout,
                )
                .await
            {
                return (end, last_applied > start_cursor);
            }
            // Only a completed resume covers wakes that landed during it.
            // Clear them before receipt recovery so wakes arriving during
            // recovery remain pending and still trigger a reconcile.
            // Known residual: the same tiny resume_done-to-borrow window as
            // the initial resume above; left unchanged as tech debt.
            wake.borrow_and_update();
            self.recover_missed_receipts().await;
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
        timeout: Duration,
    ) -> Result<(), SessionEnd> {
        let mut heartbeat = Heartbeat::with_timeout(timeout);
        let mut retry_after_ms = None;
        let mut buffered: Vec<WsMessageData> = Vec::new();
        loop {
            if self.require_network().is_err() {
                keel_core::log::write(format_args!(
                    "keel-messaging: network gate closed; session ends before resume"
                ));
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return Err(SessionEnd::Stop(WS_CLOSE_NORMAL));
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
                        return Err(SessionEnd::Stop(WS_CLOSE_NORMAL));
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
                            // Same terminal policy as an inbound 4400.
                            let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                            return Err(self
                                .close_policy(WS_CLOSE_PROTOCOL_ERROR, None, auth_retry_used)
                                .await);
                        }
                        Ok(WsServerFrame::Message { data, .. }) => {
                            if data.server_seq <= *last_applied + 1 {
                                // Contiguous replay is applied as it arrives, so
                                // a connection cut before `resume_done` keeps
                                // the progress (and the acks) instead of
                                // re-buffering everything. Duplicates are
                                // deduplicated by id inside `apply_message`.
                                self.apply_message(connection, data, last_applied).await?;
                            } else {
                                buffered.push(data);
                            }
                        }
                        Ok(WsServerFrame::ResumeDone { data, .. }) => {
                            keel_core::log::write(format_args!(
                                "keel-messaging: resume_done lastSeq={} hasMore={}",
                                data.last_seq, data.has_more
                            ));
                            // A final page whose upper bound sits below the
                            // persisted cursor means the server's sequence
                            // space was replaced (fresh database). Detach the
                            // old epoch before applying this page so the
                            // replayed frames keep their server_seq.
                            let reset = !data.has_more && data.last_seq < *last_applied;
                            if reset {
                                self.reset_inbound_cursor(data.last_seq)
                                    .map_err(|_| SessionEnd::Retry)?;
                                *last_applied = data.last_seq;
                            }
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
                            if reset {
                                // Re-resume from the lowered cursor: the new
                                // epoch may already hold rows at or below the
                                // reset point that this page did not carry.
                                break;
                            }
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
        wake: &mut watch::Receiver<u64>,
        last_applied: &mut u64,
        auth_retry_used: &mut bool,
    ) -> LiveEnd {
        let mut ping = tokio::time::interval(PING_INTERVAL);
        ping.tick().await; // the first tick is immediate
        let watchdog = tokio::time::sleep(SILENCE_TIMEOUT);
        tokio::pin!(watchdog);
        let mut wake_open = true;
        // Idle reconciliation timer: reset by meaningful traffic, never by
        // pongs, so a quiet connection still re-runs resume once per interval.
        let mut reconcile = Box::pin(tokio::time::sleep(reconcile_interval()));
        let mut retry_after_ms = None;
        let mut poll = ReceiptPoll::new();
        // Kept across iterations so the status request never stalls frame
        // reads, pings, or the silence watchdog while it is in flight.
        let mut receipts: Option<Pin<Box<dyn Future<Output = bool> + Send + '_>>> = None;

        loop {
            if self.require_network().is_err() {
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return LiveEnd::End(SessionEnd::Stop(WS_CLOSE_NORMAL));
            }
            tokio::select! {
                _ = shutdown.changed() => {
                    let _ = connection.close(WS_CLOSE_NORMAL).await;
                    return LiveEnd::End(SessionEnd::Stop(WS_CLOSE_NORMAL));
                }
                // A foreground/push wake on a live session resumes in place so
                // newly persisted messages land immediately. The short
                // reconcile timeout turns a dead half-open socket into a
                // reconnect instead of waiting for the 60 s silence watchdog.
                changed = wake.changed(), if wake_open => {
                    match changed {
                        Ok(()) => return LiveEnd::WakeReconcile,
                        Err(_) => wake_open = false,
                    }
                }
                _ = &mut watchdog => {
                    let _ = connection.close(WS_CLOSE_TRY_AGAIN_LATER).await;
                    return LiveEnd::End(SessionEnd::Retry);
                }
                _ = &mut reconcile => {
                    return LiveEnd::Reconcile;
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
                    // Known residual (same class as the next_event fix): the
                    // watchdog is reset when the frame arrives, before its
                    // handler runs, so a handler slower than SILENCE_TIMEOUT
                    // can still expire the watchdog. Tracked as tech debt; do
                    // not change the behavior here.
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
                        Some(WsEvent::Text(text)) => {
                            let parsed = frame::parse_server(text.as_bytes());
                            // Any meaningful frame resets the idle timer; pongs
                            // answer our own ping and must not hide a quiet feed.
                            if !matches!(parsed, Ok(WsServerFrame::Pong { .. })) {
                                reconcile
                                    .as_mut()
                                    .reset(tokio::time::Instant::now() + reconcile_interval());
                            }
                            match parsed {
                            Err(_) => {
                                // Same terminal policy as an inbound 4400.
                                let _ = connection.close(WS_CLOSE_PROTOCOL_ERROR).await;
                                let end = self
                                    .close_policy(WS_CLOSE_PROTOCOL_ERROR, None, auth_retry_used)
                                    .await;
                                return LiveEnd::End(end);
                            }
                            Ok(WsServerFrame::Message { data, .. }) => {
                                if data.server_seq > *last_applied + 1 {
                                    // Gap: resume immediately; the frame is
                                    // replayed by the server in order.
                                    return LiveEnd::Gap;
                                }
                                // Applies both the next sequence and anything
                                // the cursor already covers: `resume_done` moves
                                // the cursor to the allocated upper bound and the
                                // server may deliver its replay after it, so a
                                // frame must never be dropped on the cursor
                                // alone — persist-and-dedupe by id and ack, or
                                // sync_state never advances and the server keeps
                                // the message unacked (the B device pattern).
                                if let Err(end) =
                                    self.apply_message(connection, data, last_applied).await
                                {
                                    return LiveEnd::End(end);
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
                            }
                        }
                    }
                }
            }
        }
    }

    /// Persists first, then advances `last_applied` and acks. A frame that
    /// could not be persisted neither advances the cursor nor gets acked.
    /// Control-kind envelopes are consumed for cursor purposes but are not
    /// stored and are never acked.
    ///
    /// A frame whose bytes cannot even yield a message id (base64 or decode
    /// failure, or a frame/envelope id mismatch) is quarantined: the cursor
    /// still advances and the stream continues, but it is never acked because
    /// its id cannot be trusted. 4400 stays reserved for JSON/protocol-level
    /// violations, which are caught before this point.
    async fn apply_message(
        &self,
        connection: &mut dyn WsConnection,
        data: WsMessageData,
        last_applied: &mut u64,
    ) -> Result<(), SessionEnd> {
        let bytes = match http::base64url_decode(&data.envelope) {
            Some(bytes) => bytes,
            None => {
                log_inbound_failure(&data, "envelope not base64url");
                return self
                    .quarantine_frame(
                        connection,
                        data.server_seq,
                        data.envelope.as_bytes(),
                        TerminalReason::Malformed,
                        last_applied,
                    )
                    .await;
            }
        };
        let envelope = match keel_core::envelope::decode(&bytes) {
            Ok(envelope) => envelope,
            Err(_) => {
                log_inbound_failure(&data, "envelope decode");
                return self
                    .quarantine_frame(
                        connection,
                        data.server_seq,
                        &bytes,
                        TerminalReason::Malformed,
                        last_applied,
                    )
                    .await;
            }
        };
        // §9: the frame id must equal the id inside the envelope.
        if crate::messaging::rows::message_id_text(&envelope.header.id) != data.message_id {
            log_inbound_failure(&data, "frame/envelope id mismatch");
            return self
                .quarantine_frame(
                    connection,
                    data.server_seq,
                    &bytes,
                    TerminalReason::Malformed,
                    last_applied,
                )
                .await;
        }
        let control = envelope.header.kind == keel_core::envelope::KIND_CONTROL;
        match self.apply_inbound_classified(&bytes, data.server_seq) {
            Ok(Some(payload)) => self.emit(MessagingEvent::MessageReceived(payload)),
            Ok(None) => {}
            Err(InboundFailure::Transient) => {
                // The frame may yet apply (locked vault, DB busy): keep the
                // cursor before it and let the reconnect backoff escalate.
                log_inbound_failure(&data, "apply transient");
                return Err(SessionEnd::Retry);
            }
            Err(InboundFailure::Stop) => {
                log_inbound_failure(&data, "apply stop");
                let _ = connection.close(WS_CLOSE_NORMAL).await;
                return Err(SessionEnd::Stop(WS_CLOSE_INTERNAL));
            }
            Err(InboundFailure::Terminal(reason)) => {
                // Unattributable frame (no trustworthy peer): quarantine it
                // instead of writing a placeholder.
                log_inbound_failure(&data, "apply terminal unattributed");
                return self
                    .quarantine_frame(connection, data.server_seq, &bytes, reason, last_applied)
                    .await;
            }
        }
        *last_applied = (*last_applied).max(data.server_seq);
        if control {
            return Ok(());
        }
        // A lock that landed mid-apply closes the gate; do not ack after it.
        if self.require_network().is_err() {
            let _ = connection.close(WS_CLOSE_NORMAL).await;
            return Err(SessionEnd::Stop(WS_CLOSE_NORMAL));
        }
        let ack = WsClientFrame::Ack {
            v: WS_PROTOCOL_VERSION,
            data: WsAckData {
                ids: vec![data.message_id],
            },
        };
        send(connection, &ack).await.map_err(|()| SessionEnd::Retry)
    }

    /// Persists an unattributable frame to the quarantine table and advances
    /// the cursor. No ack is ever sent: the id could not be trusted.
    async fn quarantine_frame(
        &self,
        connection: &mut dyn WsConnection,
        server_seq: u64,
        frame: &[u8],
        reason: TerminalReason,
        last_applied: &mut u64,
    ) -> Result<(), SessionEnd> {
        match self.record_quarantined_frame(server_seq, frame, reason) {
            Ok(_) => {
                *last_applied = (*last_applied).max(server_seq);
                Ok(())
            }
            Err(failure) => {
                let end = quarantine_session_end(failure);
                if matches!(end, SessionEnd::Stop(_)) {
                    let _ = connection.close(WS_CLOSE_NORMAL).await;
                }
                Err(end)
            }
        }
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
        let end = match code {
            // A server restart closes 1000; retry with backoff.
            WS_CLOSE_NORMAL => SessionEnd::Retry,
            // Contract §9: 4400 is terminal for this run. Report it and stop;
            // tokens, address and local data stay, so the shell's next
            // foreground/unlock/login starts a fresh run. Never auto-reconnect.
            WS_CLOSE_PROTOCOL_ERROR => {
                self.record_connection_error(code);
                SessionEnd::Stop(code)
            }
            WS_CLOSE_FORBIDDEN | WS_CLOSE_SESSION_REPLACED => {
                // Order matters: the UI must learn the close code from
                // `ws-status` before the logout event removes the session it
                // would otherwise read it from.
                if self.publish_terminal_stop_once(code) {
                    // Local data is kept; only the login state goes away.
                    self.end_session();
                }
                SessionEnd::StopNotified(code)
            }
            WS_CLOSE_AUTH_FAILED => {
                if *auth_retry_used {
                    if self.publish_terminal_stop_once(code) {
                        self.end_session();
                    }
                    SessionEnd::StopNotified(code)
                } else {
                    *auth_retry_used = true;
                    match self.recover_auth().await {
                        Ok(()) => SessionEnd::Retry,
                        Err(_) if self.terminal_stop_code() == Some(code) => {
                            // `refresh_inner` 401 already published stopped(4401)
                            // and ended the session; do not repeat either.
                            SessionEnd::StopNotified(code)
                        }
                        Err(_) if self.require_network().is_err() => {
                            // Lock/network gate closed mid-refresh:
                            // `refresh_inner` ended the session without a 4401
                            // terminal stop; never fabricate one here.
                            SessionEnd::StopNotified(code)
                        }
                        Err(error) if error.code == ErrorCode::AuthFailed => {
                            // The credential itself is dead (refresh 401 is
                            // handled above; local invalid/legacy credentials
                            // land here): the session is over.
                            if self.publish_terminal_stop_once(code) {
                                self.end_session();
                            }
                            SessionEnd::StopNotified(code)
                        }
                        Err(_) => {
                            // A transient refresh failure (timeout, offline,
                            // 5xx) proves nothing about the credential. Keep the
                            // session and retry with backoff instead of turning
                            // a network blip into a terminal 4401.
                            *auth_retry_used = false;
                            self.discard_access_token();
                            SessionEnd::Retry
                        }
                    }
                }
            }
            _ => retry_after_ms.map_or(SessionEnd::Retry, SessionEnd::RetryAfter),
        };
        keel_core::log::write(format_args!(
            "keel-messaging: ws close code={code} -> {end:?}"
        ));
        end
    }
}

/// Reads one frame with the shared heartbeat and silence watchdog; pings are
/// sent from inside so every phase keeps the connection alive.
async fn next_event(
    connection: &mut dyn WsConnection,
    shutdown: &mut watch::Receiver<bool>,
    heartbeat: &mut Heartbeat,
) -> Next {
    // Arm the deadline only when we begin waiting for the next frame, after
    // the caller has finished applying the previous one. Processing time must
    // not consume the frame-arrival timeout.
    heartbeat.arm();
    loop {
        tokio::select! {
            event = connection.recv() => {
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
    // Minimal wire diagnostics: the frame type, plus afterSeq for resume.
    // Pings are skipped to keep the steady-state log quiet.
    match frame {
        WsClientFrame::Auth { .. } => {
            keel_core::log::write(format_args!("keel-messaging: send auth"));
        }
        WsClientFrame::Resume { data, .. } => {
            keel_core::log::write(format_args!(
                "keel-messaging: send resume afterSeq={}",
                data.after_seq
            ));
        }
        WsClientFrame::Ack { data, .. } => {
            keel_core::log::write(format_args!(
                "keel-messaging: send ack count={}",
                data.ids.len()
            ));
        }
        WsClientFrame::Ping { .. } => {}
    }
    let text = frame::encode_client(frame).map_err(|_| ())?;
    connection.send_text(text).await.map_err(|_| ())
}

fn backoff_delay(attempt: usize) -> Duration {
    let base_seconds = BACKOFF_SECONDS[attempt.min(BACKOFF_SECONDS.len() - 1)];
    let base_ms = base_seconds.saturating_mul(1_000);
    Duration::from_millis(base_ms.saturating_add(jitter_ms(base_ms)))
}

/// Slow retry cadence, jittered like the backoff so supervisor instances that
/// went offline together do not reconnect in lockstep.
fn slow_retry_delay() -> Duration {
    let base_ms = SLOW_RETRY_INTERVAL.as_millis() as u64;
    Duration::from_millis(base_ms.saturating_add(jitter_ms(base_ms)))
}

fn reconcile_interval() -> Duration {
    let base_ms = RECONCILE_INTERVAL.as_millis() as u64;
    Duration::from_millis(base_ms.saturating_add(jitter_ms(base_ms)))
}

/// Diagnostics without plaintext: frame id, sequence and a coarse reason. The
/// kernel has no logging dependency, so these go through the injected sink
/// (`keel_core::log`) and fall back to stderr like the shells' own warnings.
fn log_inbound_failure(data: &WsMessageData, reason: &str) {
    keel_core::log::write(format_args!(
        "keel-messaging: inbound frame failed id={} seq={} reason={reason}",
        data.message_id, data.server_seq
    ));
}

/// A failed quarantine write: a transient or frame-shaped failure keeps the
/// cursor before the frame and reconnects; a fatal store failure stops.
fn quarantine_session_end(failure: InboundFailure) -> SessionEnd {
    match failure {
        InboundFailure::Stop => SessionEnd::Stop(WS_CLOSE_INTERNAL),
        InboundFailure::Transient | InboundFailure::Terminal(_) => SessionEnd::Retry,
    }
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
    use std::time::Duration;

    use keel_contracts::events::{WsConnectionState, WsStatusPayload};
    use keel_contracts::messaging::{
        MessageKind, MessageListRequest, SessionLoginRequest, SessionStatus, SyncPullRequest,
    };
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::keys::comm_key;
    use keel_core::{KeyPair, Mnemonic, envelope};
    use serde_json::{Value, json};

    use super::super::conn::{MockWs, MockWsConnector, WsConnector, WsEvent};
    use super::{Heartbeat, Next, SessionEnd, backoff_delay, next_event, quarantine_session_end};
    use crate::StorageGate;
    use crate::messaging::MessagingService;
    use crate::messaging::ReadyOrigin;
    use crate::messaging::clock::SystemClock;
    use crate::messaging::error::TransportError;
    use crate::messaging::events::MessagingEvent;
    use crate::messaging::http;
    use crate::messaging::messages::{InboundFailure, TerminalReason};
    use crate::messaging::tokens::{MemoryTokenStore, RefreshTokenStore};
    use crate::messaging::transport::{
        HttpFuture, HttpRequest, HttpResponse, HttpTransport, MockHttp,
    };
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

        fn push_registration(&self) -> Option<crate::PushRegistration> {
            None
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
        /// Survives [`restart`] the way a platform Keychain/Keystore would:
        /// the restarted process still holds the refresh token.
        tokens: Arc<MemoryTokenStore>,
        /// One fence per data directory; [`restart`] must reuse it so the
        /// rebuilt service still sees the same storage generation.
        gate: Arc<StorageGate>,
        _dir: TestDir,
    }

    fn harness(name: &str, network: bool) -> Harness {
        harness_with_connector(name, network, None)
    }

    fn harness_with_connector(
        name: &str,
        network: bool,
        connector: Option<Arc<dyn super::super::conn::WsConnector>>,
    ) -> Harness {
        let http = Arc::new(MockHttp::new());
        harness_with_transport(
            name,
            network,
            Arc::clone(&http),
            Arc::clone(&http) as Arc<dyn HttpTransport>,
            connector,
        )
    }

    fn harness_with_transport(
        name: &str,
        network: bool,
        http: Arc<MockHttp>,
        transport: Arc<dyn HttpTransport>,
        connector: Option<Arc<dyn super::super::conn::WsConnector>>,
    ) -> Harness {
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
        let ws = MockWsConnector::new();
        let events = Collector::new();
        let tokens = Arc::new(MemoryTokenStore::new());
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            transport,
            Arc::clone(&tokens) as Arc<dyn crate::messaging::tokens::RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&gate),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::clone(&events) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service")
        .with_ws_connector(
            connector
                .unwrap_or_else(|| Arc::clone(&ws) as Arc<dyn super::super::conn::WsConnector>),
        );
        Harness {
            vault,
            service,
            http,
            ws,
            events,
            tokens,
            gate,
            _dir: dir,
        }
    }

    struct GatedStatusHttp {
        inner: Arc<MockHttp>,
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }

    impl HttpTransport for GatedStatusHttp {
        fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a> {
            let inner = Arc::clone(&self.inner);
            let entered = Arc::clone(&self.entered);
            let release = Arc::clone(&self.release);
            Box::pin(async move {
                if request.url.ends_with("/v1/messages/status") {
                    entered.notify_one();
                    release.notified().await;
                }
                inner.send(request).await
            })
        }
    }

    /// What a process restart leaves behind: the old database connection is
    /// closed and a fresh service opens the same files.
    struct Restarted {
        service: MessagingService,
        ws: Arc<MockWsConnector>,
        events: Arc<Collector>,
    }

    fn restart(harness: &Harness) -> Restarted {
        harness.service.db().close();
        let http = Arc::new(MockHttp::new());
        // The new process has no in-memory access token; the surviving refresh
        // token mints one before the first WS handshake.
        http.push(
            200,
            credentials(&own_address(harness), "access-restarted", "refresh-1"),
        );
        let ws = MockWsConnector::new();
        let events = Collector::new();
        let service = MessagingService::open_ready(
            Arc::clone(&harness.vault),
            harness._dir.path().join("messages.db"),
            "https://api.test",
            Arc::clone(&http) as Arc<dyn crate::messaging::transport::HttpTransport>,
            Arc::clone(&harness.tokens) as Arc<dyn crate::messaging::tokens::RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&harness.gate),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(harness._dir.path().join("settings.json"), 60)
                    .expect("settings"),
            ),
            Arc::clone(&events) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service")
        .with_ws_connector(Arc::clone(&ws) as Arc<dyn super::super::conn::WsConnector>);
        Restarted {
            service,
            ws,
            events,
        }
    }

    fn peer() -> (KeyPair, String) {
        let key =
            comm_key(&Mnemonic::from_entropy(&PEER_MNEMONIC).expect("mnemonic")).expect("comm");
        let address = keel_core::address::of_key(&key).expect("address");
        (key, address)
    }

    fn own_address(harness: &Harness) -> String {
        harness.vault.chat_address().expect("own address")
    }

    fn credentials(address: &str, access: &str, refresh: &str) -> Vec<u8> {
        json!({
            "address": address,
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
        harness.http.push(
            200,
            credentials(&own_address(harness), "access-1", "refresh-1"),
        );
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

    /// A well-formed frame sealed to the wrong recipient key: decoding and the
    /// id check pass, decryption can never succeed on this device. This is the
    /// poison class that leaves the cursor before the frame.
    fn poison_frame(harness: &Harness, id: [u8; 16], seq: u64) -> Value {
        let (peer_key, peer_address) = peer();
        let own = harness.vault.chat_address().expect("own");
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            peer_key.public_key(),
            id,
            1_700_000_111_000,
            envelope::KIND_TEXT,
            &envelope::text_inner("poison"),
        )
        .expect("seal poison");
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

    fn inbound_media_frame(harness: &Harness, id: [u8; 16], seq: u64) -> Value {
        let (peer_key, peer_address) = peer();
        let own = harness.vault.chat_address().expect("own");
        let own_public = harness.vault.comm_public_key().expect("own key");
        let attachment = envelope::InnerAttachment {
            attachment_id: "att-1".into(),
            variant: 0,
            media_id: "obj-1".into(),
            content_key: [0x0A; 32],
            header: vec![0x0B; keel_core::media_stream::HEADER_BYTES],
            ciphertext_size: keel_core::media_stream::HEADER_BYTES as u64 + 100,
            plaintext_sha256: None,
            mime: "image/jpeg".into(),
            width: Some(1),
            height: Some(1),
            duration_ms: None,
            filename: None,
            chunk_bytes: 4096,
            chunks: 1,
        };
        let inner = envelope::media_inner(envelope::INNER_IMAGE, None, &[attachment]);
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_111_000,
            envelope::KIND_MEDIA,
            &inner,
        )
        .expect("seal media");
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

    /// Stops the supervisor after `delay` so tests that end with a retryable
    /// close (1000/1013/4429) do not loop forever waiting for a script.
    fn shutdown_after(delay: Duration) -> tokio::sync::watch::Receiver<bool> {
        let (sender, receiver) = tokio::sync::watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = sender.send(true);
        });
        receiver
    }

    async fn wait_for_status(
        harness: &Harness,
        after_event: usize,
        mut predicate: impl FnMut(&WsStatusPayload) -> bool,
    ) -> WsStatusPayload {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let events = harness.events.events();
            if let Some(payload) = events
                .iter()
                .skip(after_event)
                .filter_map(|event| match event {
                    MessagingEvent::WsStatus(payload) if predicate(payload) => Some(*payload),
                    _ => None,
                })
                .next()
            {
                return payload;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for ws-status"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn assert_woken_without_backoff(harness: &Harness) {
        let statuses: Vec<WsStatusPayload> = harness
            .events
            .events()
            .into_iter()
            .filter_map(|event| match event {
                MessagingEvent::WsStatus(payload) => Some(payload),
                _ => None,
            })
            .collect();
        assert!(
            statuses.iter().any(|status| {
                status.state == WsConnectionState::Disconnected
                    && status.attempt == Some(0)
                    && status.retry_in_ms.is_none()
            }),
            "pending wake must bypass backoff with a no-delay status: {statuses:?}"
        );
    }

    /// Seeds the persisted inbound cursor plus one old-epoch inbound row,
    /// which is what a server that replaced its sequence space trips over.
    fn seed_inbound_state(harness: &Harness, cursor: u64) {
        let (_, peer) = peer();
        harness
            .service
            .db()
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq, server_seq) \
                     VALUES ('old-inbound', 1, ?1, 1, 'delivered', 1, 1, 1, ?2)",
                    rusqlite::params![peer, i64::try_from(cursor).unwrap_or(i64::MAX)],
                )?;
                connection.execute(
                    "INSERT INTO sync_state (scope, last_applied_seq) VALUES ('inbound', ?1)",
                    rusqlite::params![i64::try_from(cursor).unwrap_or(i64::MAX)],
                )?;
                Ok(())
            })
            .expect("seed");
    }

    fn accept_peer(harness: &Harness) {
        let (_, peer) = peer();
        harness
            .service
            .db()
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO relations (peer, relation, updated_at) \
                     VALUES (?1, 'accepted', 1) \
                     ON CONFLICT(peer) DO UPDATE SET relation = 'accepted'",
                    rusqlite::params![peer],
                )?;
                Ok(())
            })
            .expect("accept");
    }

    fn acks(script: &MockWs) -> Vec<String> {
        sent_frames(script)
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
            .collect()
    }

    fn resumes(script: &MockWs) -> Vec<u64> {
        sent_frames(script)
            .iter()
            .filter(|frame| frame["type"] == "resume")
            .map(|frame| frame["data"]["afterSeq"].as_u64().expect("afterSeq"))
            .collect()
    }

    /// The contract of the first two frames of every connection: after
    /// `auth_ok`, a `resume` carrying the persisted cursor follows.
    fn assert_auth_then_resume(script: &MockWs, first_after_seq: u64) {
        let frames = sent_frames(script);
        let types: Vec<&str> = frames
            .iter()
            .map(|frame| frame["type"].as_str().expect("type"))
            .filter(|kind| *kind != "ping")
            .collect();
        assert!(
            types.starts_with(&["auth", "resume"]),
            "auth_ok must be followed by a resume, got {types:?}"
        );
        assert_eq!(
            resumes(script).first().copied(),
            Some(first_after_seq),
            "the first resume uses the persisted cursor"
        );
    }

    fn message_received_count(events: &Collector) -> usize {
        events
            .events()
            .iter()
            .filter(|event| matches!(event, MessagingEvent::MessageReceived(_)))
            .count()
    }

    fn cursor(service: &MessagingService) -> Option<i64> {
        service
            .db()
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT last_applied_seq FROM sync_state WHERE scope = 'inbound'",
                        [],
                        |row| row.get(0),
                    )
                    .ok())
            })
            .expect("cursor")
    }

    fn old_row_server_seq(service: &MessagingService) -> Option<i64> {
        service
            .db()
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT server_seq FROM messages WHERE id = 'old-inbound'",
                        [],
                        |row| row.get(0),
                    )
                    .ok())
            })
            .expect("old row")
    }

    fn inbound_rows(service: &MessagingService) -> i64 {
        service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT count(*) FROM messages WHERE direction = 1",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("count")
    }

    fn placeholder_reason(service: &MessagingService, id: &str) -> Option<String> {
        use rusqlite::OptionalExtension;
        service
            .db()
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT inbound_placeholder FROM messages WHERE id = ?1",
                        rusqlite::params![id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten())
            })
            .expect("placeholder")
    }

    fn quarantine_rows(service: &MessagingService) -> Vec<(i64, String)> {
        service
            .db()
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT server_seq, reason FROM inbound_quarantine ORDER BY server_seq",
                )?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .expect("quarantine rows")
    }

    fn quarantine_frame_bytes(service: &MessagingService, seq: i64) -> Option<Vec<u8>> {
        use rusqlite::OptionalExtension;
        service
            .db()
            .with_connection(|connection| {
                Ok(connection
                    .query_row(
                        "SELECT frame FROM inbound_quarantine WHERE server_seq = ?1",
                        rusqlite::params![seq],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .expect("quarantine frame")
    }

    fn media_rows(service: &MessagingService) -> i64 {
        service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT count(*) FROM media_objects WHERE direction = 1",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("media count")
    }

    fn auth_ok() -> Value {
        json!({
            "type": "auth_ok", "v": 1, "data": {"accessExpiresAt": FAR_FUTURE},
        })
    }

    fn resume_done(last_seq: u64) -> Value {
        json!({
            "type": "resume_done", "v": 1, "data": {"lastSeq": last_seq, "hasMore": false},
        })
    }

    fn resume_page(last_seq: u64, has_more: bool) -> Value {
        json!({
            "type": "resume_done", "v": 1,
            "data": {"lastSeq": last_seq, "hasMore": has_more},
        })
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
                reply_to: None,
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

        // A 1000 close now reconnects; stop the run once the script is done.
        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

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
            .filter(|event| {
                !matches!(
                    event,
                    MessagingEvent::SessionUpdated(_) | MessagingEvent::WsStatus(_)
                )
            })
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

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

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

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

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
    async fn a_frame_id_that_differs_from_the_envelope_id_is_quarantined() {
        let harness = harness("id-mismatch", true);
        login(&harness).await;

        let mut frame = inbound_frame(&harness, [0x61; 16], 1);
        frame["data"]["messageId"] = json!(http::base64url_encode(&[0x62; 16]));

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_json(&frame);
        script.queue_json(&inbound_frame(&harness, [0x63; 16], 2));
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(
            harness.ws.connects(),
            1,
            "an unattributable frame never reconnects"
        );
        assert_eq!(
            acks(&script),
            vec![http::base64url_encode(&[0x63; 16])],
            "the mismatched frame is never acked; the next one is"
        );
        assert_eq!(cursor(&harness.service), Some(2), "the stream continues");
        assert_eq!(inbound_rows(&harness.service), 1, "no placeholder row");
        assert_eq!(
            quarantine_rows(&harness.service),
            vec![(1, "malformed".to_string())]
        );
    }

    #[tokio::test]
    async fn a_frame_with_a_non_base64_envelope_is_quarantined_without_an_ack() {
        let harness = harness("not-base64", true);
        login(&harness).await;

        let mut frame = inbound_frame(&harness, [0x71; 16], 1);
        frame["data"]["envelope"] = json!("not*base64!");

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_json(&frame);
        script.queue_json(&inbound_frame(&harness, [0x72; 16], 2));
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(harness.ws.connects(), 1);
        assert_eq!(acks(&script), vec![http::base64url_encode(&[0x72; 16])]);
        assert_eq!(cursor(&harness.service), Some(2));
        assert_eq!(
            quarantine_rows(&harness.service),
            vec![(1, "malformed".to_string())]
        );
        assert_eq!(
            quarantine_frame_bytes(&harness.service, 1).as_deref(),
            Some(b"not*base64!".as_slice()),
            "the raw text is kept for later inspection"
        );
    }

    #[tokio::test]
    async fn a_frame_whose_envelope_does_not_decode_is_quarantined() {
        let harness = harness("undecodable-envelope", true);
        login(&harness).await;
        let garbage = b"this is not a sealed envelope";

        let mut frame = inbound_frame(&harness, [0x81; 16], 1);
        frame["data"]["envelope"] = json!(http::base64url_encode(garbage));

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_json(&frame);
        script.queue_json(&inbound_frame(&harness, [0x82; 16], 2));
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(harness.ws.connects(), 1);
        assert_eq!(acks(&script), vec![http::base64url_encode(&[0x82; 16])]);
        assert_eq!(cursor(&harness.service), Some(2));
        assert_eq!(
            quarantine_rows(&harness.service),
            vec![(1, "malformed".to_string())]
        );
        assert_eq!(
            quarantine_frame_bytes(&harness.service, 1).as_deref(),
            Some(garbage.as_slice()),
            "the decoded bytes are kept"
        );
    }

    #[tokio::test]
    async fn a_replayed_quarantined_frame_is_stored_once() {
        let harness = harness("quarantine-replay", true);
        login(&harness).await;

        let mut first = inbound_frame(&harness, [0x91; 16], 1);
        first["data"]["envelope"] = json!("%%%");
        let mut second = first.clone();
        second["data"]["messageId"] = json!(http::base64url_encode(&[0x92; 16]));

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_json(&first);
        script.queue_json(&second);
        script.queue_json(&inbound_frame(&harness, [0x93; 16], 2));
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(harness.ws.connects(), 1);
        assert_eq!(acks(&script), vec![http::base64url_encode(&[0x93; 16])]);
        assert_eq!(cursor(&harness.service), Some(2));
        assert_eq!(
            quarantine_rows(&harness.service),
            vec![(1, "malformed".to_string())],
            "the same sequence is quarantined only once"
        );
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

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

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
        assert_eq!(
            cursor(&harness.service),
            Some(1),
            "consuming a control frame persists the cursor"
        );
    }

    #[tokio::test]
    async fn a_consumed_control_frame_survives_a_restart() {
        let harness = harness("control-restart", true);
        login(&harness).await;
        let (peer_key, peer_address) = peer();
        let own = harness.vault.chat_address().expect("own");
        let own_public = harness.vault.comm_public_key().expect("own key");
        let id = [0x64; 16];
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

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.queue_json(&frame);
        first.hold_open();
        harness.ws.push(Arc::clone(&first));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;
        assert_eq!(cursor(&harness.service), Some(1));
        assert!(acks(&first).is_empty());

        let restarted = restart(&harness);
        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.hold_open();
        restarted.ws.push(Arc::clone(&second));
        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(
            resumes(&second),
            vec![1],
            "a restart resumes past the consumed control frame"
        );
    }

    #[tokio::test]
    async fn a_failed_quarantine_write_retries_without_an_ack() {
        let harness = harness("quarantine-busy", true);
        login(&harness).await;

        let mut frame = inbound_frame(&harness, [0xA9; 16], 1);
        frame["data"]["envelope"] = json!("%%%");

        // A second connection holds the write lock, so the quarantine insert
        // fails with SQLITE_BUSY: a transient store failure, not a bad frame.
        let other =
            rusqlite::Connection::open(harness.service.db().path()).expect("second connection");
        other.execute_batch("BEGIN IMMEDIATE").expect("write lock");

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_json(&frame);
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        // The transient failure retries; stop during the backoff sleep so the
        // test does not need a second scripted connection.
        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(400)))
            .await;
        other.execute_batch("ROLLBACK").expect("release");

        assert_eq!(
            harness.ws.connects(),
            1,
            "the failure is retried, not closed"
        );
        assert!(
            acks(&script).is_empty(),
            "the unattributable frame is never acked"
        );
        assert_eq!(
            cursor(&harness.service),
            None,
            "a failed quarantine must not advance the cursor"
        );
        assert!(quarantine_rows(&harness.service).is_empty());
    }

    /// An outage longer than the short backoff exhausts the no-progress limit
    /// (3 under test, 8 in production). The supervisor must keep retrying at
    /// the slow cadence and recover by itself when the network returns.
    #[tokio::test]
    async fn a_long_outage_still_reconnects_once_the_network_returns() {
        let harness = harness("slow-retry", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        // No scripts queued: every connect fails with Offline, exactly like a
        // dead network, so the supervisor climbs the backoff into slow retry.
        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let recovery = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            // One connect past the limit proves the slow cadence, not a stop.
            while harness.ws.connects() < 4 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "supervisor stopped after the no-progress limit"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let script = MockWs::new();
            script.queue_json(&auth_ok());
            script.queue_json(&resume_done(16));
            script.queue_json(&inbound_frame(&harness, [0xB1; 16], 17));
            script.hold_open();
            harness.ws.push(Arc::clone(&script));
            while resumes(&script).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no resume after the network returned"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            while acks(&script).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no delivery after the network returned"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = sender.send(true);
            script
        };
        let ((), script) = tokio::join!(run, recovery);

        assert_eq!(
            resumes(&script),
            vec![16],
            "the recovered session resumes from the persisted cursor"
        );
        assert_eq!(
            acks(&script),
            vec![http::base64url_encode(&[0xB1; 16])],
            "the frame after the cursor is applied and acked once"
        );
        assert_eq!(
            cursor(&harness.service),
            Some(17),
            "the cursor advances, never regresses"
        );
    }

    /// In slow-retry mode the cadence is the slow interval, but a server
    /// `retryAfterMs` longer than it still wins. A 4429 close carries the
    /// error frame's 1 s request, which is four test-slow intervals.
    #[tokio::test]
    async fn slow_retry_honors_a_longer_retry_after() {
        let harness = harness("slow-retry-after", true);
        login(&harness).await;

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let watch = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
            // Exhaust the no-progress limit first (connects 1–3 have no
            // script and fail offline).
            while harness.ws.connects() < 3 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "the supervisor stopped before slow retry"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let limited = MockWs::new();
            limited.queue_json(&auth_ok());
            limited.queue_json(&resume_done(0));
            limited.queue_json(&json!({
                "type": "error", "v": 1,
                "data": {"code": "RATE_LIMITED", "retryAfterMs": 1000u64},
            }));
            limited.queue_close(4429);
            harness.ws.push(Arc::clone(&limited));

            let next = MockWs::new();
            next.queue_json(&auth_ok());
            next.queue_json(&resume_done(0));
            next.hold_open();
            harness.ws.push(Arc::clone(&next));

            while harness.ws.connects() < 4 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no slow-retry connect"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let rate_limited_at = tokio::time::Instant::now();
            while harness.ws.connects() < 5 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no reconnect after the rate limit"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let elapsed = tokio::time::Instant::now() - rate_limited_at;
            while resumes(&next).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no resume after the rate limit"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = sender.send(true);
            (elapsed, next)
        };
        let ((), (elapsed, next)) = tokio::join!(run, watch);

        assert!(
            elapsed >= Duration::from_millis(900),
            "tokio timers do not fire early; the server's 1 s wins over the 250 ms slow cadence: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(2_000),
            "the reconnect happens once the server delay elapses: {elapsed:?}"
        );
        assert_eq!(resumes(&next), vec![0], "the recovered session resumes");
    }

    /// A session that persisted a frame is progress: the next reconnect must
    /// use the first backoff step (1 s), not the escalated one.
    #[tokio::test]
    async fn progress_resets_the_backoff() {
        let harness = harness("backoff-reset", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.queue_json(&inbound_frame(&harness, [0xC1; 16], 1));
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(1));
        second.hold_open();
        harness.ws.push(Arc::clone(&second));

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let watch = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            while harness.ws.connects() < 1 {
                assert!(tokio::time::Instant::now() < deadline, "no first connect");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let first_connect = tokio::time::Instant::now();
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no reconnect after a session with progress"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let elapsed = tokio::time::Instant::now() - first_connect;
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no resume on the reset connection"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = sender.send(true);
            elapsed
        };
        let ((), elapsed) = tokio::join!(run, watch);

        assert_eq!(cursor(&harness.service), Some(1), "the frame made progress");
        assert!(
            elapsed < Duration::from_millis(1_800),
            "progress resets the backoff to its first step, got {elapsed:?}"
        );
        assert_eq!(
            resumes(&second),
            vec![1],
            "the reset connection resumes from the persisted cursor"
        );
    }

    #[test]
    fn quarantine_failures_map_to_retry_and_stop() {
        assert_eq!(
            quarantine_session_end(InboundFailure::Transient),
            SessionEnd::Retry
        );
        assert_eq!(
            quarantine_session_end(InboundFailure::Terminal(TerminalReason::Malformed)),
            SessionEnd::Retry
        );
        assert_eq!(
            quarantine_session_end(InboundFailure::Stop),
            SessionEnd::Stop(keel_contracts::ws::WS_CLOSE_INTERNAL),
            "a fatal store failure stops instead of reconnecting forever"
        );
    }

    #[tokio::test]
    async fn a_4401_close_refreshes_once_and_reconnects() {
        let harness = harness("4401", true);
        login(&harness).await;
        harness.http.push(
            200,
            credentials(&own_address(&harness), "access-2", "refresh-2"),
        );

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

        // The first 4401 costs one backoff (>=1 s) before the refresh
        // reconnect; stop once the second connection has been exercised.
        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let stopper = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no post-refresh resume"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = sender.send(true);
        };
        let ((), ()) = tokio::join!(run, stopper);

        let requests = harness.http.requests();
        assert_eq!(requests.len(), 3, "challenge, verify, refresh");
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        let frames = sent_frames(&second);
        assert_eq!(frames[0]["data"]["accessToken"].as_str(), Some("access-2"));
        assert!(harness.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_4401_close_with_transient_refresh_failure_retries_without_logging_out() {
        let harness = harness("4401-refresh-transient", true);
        login(&harness).await;
        // The forced refresh hits a flaky link; the next attempt succeeds.
        harness.http.push_error(TransportError::Offline);
        harness.http.push(
            200,
            credentials(&own_address(&harness), "access-2", "refresh-2"),
        );

        let first = MockWs::new();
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

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let stopper = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no post-recovery resume"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = sender.send(true);
        };
        let ((), ()) = tokio::join!(run, stopper);

        let requests = harness.http.requests();
        assert_eq!(
            requests.len(),
            4,
            "challenge, verify, failed refresh, successful refresh"
        );
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        assert_eq!(requests[3].url, "https://api.test/v1/auth/refresh");
        let frames = sent_frames(&second);
        assert_eq!(frames[0]["data"]["accessToken"].as_str(), Some("access-2"));
        assert!(
            harness.service.session_status().expect("status").logged_in,
            "a transient refresh failure must not log the session out"
        );
        assert_eq!(harness.service.terminal_stop_code(), None);
        assert!(
            !harness.events.events().iter().any(|event| matches!(
                event,
                MessagingEvent::WsStatus(payload)
                    if payload.state == WsConnectionState::Stopped
                        && payload.close_code == Some(4401)
            )),
            "a transient refresh failure must not publish a terminal 4401 stop"
        );
    }

    #[tokio::test]
    async fn a_second_4401_close_stops_and_logs_out() {
        let harness = harness("4401-twice", true);
        login(&harness).await;
        // The first 4401 refreshes once; the second has no retry left.
        harness.http.push(
            200,
            credentials(&own_address(&harness), "access-2", "refresh-2"),
        );

        let first = MockWs::new();
        first.queue_close(4401);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_close(4401);
        harness.ws.push(Arc::clone(&second));

        let (_sender, receiver) = tokio::sync::watch::channel(false);
        tokio::time::timeout(
            Duration::from_secs(10),
            harness.service.run_websocket(receiver),
        )
        .await
        .expect("the supervisor must stop after the second 4401");

        assert_eq!(harness.ws.connects(), 2, "the second 4401 never reconnects");
        assert!(
            !harness.service.session_status().expect("status").logged_in,
            "the retry budget is spent and the session ends"
        );
        let requests = harness.http.requests();
        assert_eq!(requests.len(), 3, "challenge, verify, exactly one refresh");
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        // The retry budget is spent: the terminal 4401 must publish its status
        // before the logout event so the UI can map it to "signed out
        // elsewhere", same as 4403/4409.
        let events = harness.events.events();
        let status_at = terminal_status_at(&events, 4401);
        let logout_at = logout_at(&events);
        assert!(
            status_at < logout_at,
            "ws-status must precede session-updated (status at {status_at}, logout at {logout_at})"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(4401)
                ))
                .count(),
            1,
            "the terminal stop is published exactly once"
        );
    }

    /// Position of the terminal Stopped status for `code` in the recorded
    /// events; the UI must see it before the logout event.
    fn terminal_status_at(events: &[MessagingEvent], code: u16) -> usize {
        events
            .iter()
            .position(|event| {
                matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(code)
                )
            })
            .expect("a terminal ws-status")
    }

    fn logout_at(events: &[MessagingEvent]) -> usize {
        events
            .iter()
            .position(|event| {
                matches!(
                    event,
                    MessagingEvent::SessionUpdated(payload) if !payload.logged_in
                )
            })
            .expect("a logout event")
    }

    fn assert_single_4401_stop_before_logout(events: &[MessagingEvent]) {
        let status_at = terminal_status_at(events, 4401);
        let logout_at = logout_at(events);
        assert!(
            status_at < logout_at,
            "ws-status stopped(4401) must precede session-updated (status at {status_at}, logout at {logout_at})"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(4401)
                ))
                .count(),
            1,
            "stopped(4401) is published exactly once"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| {
                    matches!(event, MessagingEvent::SessionUpdated(payload) if !payload.logged_in)
                })
                .count(),
            1,
            "session-updated loggedIn:false is emitted exactly once"
        );
    }

    #[tokio::test]
    async fn a_4401_close_with_refresh_401_publishes_stopped_once_before_logout() {
        let harness = harness("4401-refresh-401", true);
        login(&harness).await;
        harness
            .http
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());

        let first = MockWs::new();
        first.queue_close(4401);
        harness.ws.push(Arc::clone(&first));

        let (_sender, receiver) = tokio::sync::watch::channel(false);
        tokio::time::timeout(
            Duration::from_secs(10),
            harness.service.run_websocket(receiver),
        )
        .await
        .expect("the supervisor stops after refresh 401");

        assert_eq!(harness.ws.connects(), 1, "refresh 401 never reconnects");
        assert!(!harness.service.session_status().expect("status").logged_in);
        assert_eq!(harness.service.terminal_stop_code(), Some(4401));
        let requests = harness.http.requests();
        assert_eq!(requests.len(), 3, "challenge, verify, one refresh");
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        assert_single_4401_stop_before_logout(&harness.events.events());
    }

    #[tokio::test]
    async fn ws_access_token_refresh_401_publishes_stopped_once_before_logout() {
        let harness = harness("ws-token-refresh-401", true);
        login(&harness).await;
        // Drop the in-memory access token so the handshake refreshes first.
        *harness
            .service
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Default::default();
        harness
            .http
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());

        let (_sender, receiver) = tokio::sync::watch::channel(false);
        tokio::time::timeout(
            Duration::from_secs(10),
            harness.service.run_websocket(receiver),
        )
        .await
        .expect("the supervisor stops after handshake refresh 401");

        assert_eq!(harness.ws.connects(), 0, "no WS connect after refresh 401");
        assert!(!harness.service.session_status().expect("status").logged_in);
        assert_eq!(harness.service.terminal_stop_code(), Some(4401));
        let requests = harness.http.requests();
        assert_eq!(requests.len(), 3, "challenge, verify, one refresh");
        assert_eq!(requests[2].url, "https://api.test/v1/auth/refresh");
        assert_single_4401_stop_before_logout(&harness.events.events());
    }

    #[tokio::test]
    async fn http_401_refresh_401_publishes_stopped_once_before_logout() {
        let harness = harness("http-refresh-401", true);
        login(&harness).await;
        harness
            .http
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());
        harness
            .http
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());

        let error = harness
            .service
            .authorized_json(
                crate::messaging::transport::HttpMethod::Get,
                "/v1/directory/x",
                None,
            )
            .await
            .expect_err("refresh 401 fails the request");
        assert_eq!(error.code, keel_contracts::error::ErrorCode::AuthFailed);
        assert!(!harness.service.session_status().expect("status").logged_in);
        assert_eq!(harness.service.terminal_stop_code(), Some(4401));
        let requests = harness.http.requests();
        assert_eq!(
            requests.len(),
            4,
            "challenge, verify, business 401, refresh 401"
        );
        assert_eq!(requests[2].url, "https://api.test/v1/directory/x");
        assert_eq!(requests[3].url, "https://api.test/v1/auth/refresh");
        assert_single_4401_stop_before_logout(&harness.events.events());
    }

    #[tokio::test]
    async fn ws_local_credential_failure_publishes_stopped_once_before_logout() {
        let harness = harness("ws-legacy-401", true);
        harness
            .tokens
            .store("refresh-1")
            .expect("store legacy token");
        let (_sender, receiver) = tokio::sync::watch::channel(false);
        tokio::time::timeout(
            Duration::from_secs(10),
            harness.service.run_websocket(receiver),
        )
        .await
        .expect("the supervisor stops on local credential failure");

        assert_eq!(harness.ws.connects(), 0);
        assert!(!harness.service.session_status().expect("status").logged_in);
        assert_eq!(harness.service.terminal_stop_code(), Some(4401));
        assert!(
            harness.http.requests().is_empty(),
            "local credential failure never hits the network"
        );
        assert_single_4401_stop_before_logout(&harness.events.events());
    }

    #[tokio::test]
    async fn ws_auth_failed_after_concurrent_terminal_stop_does_not_end_twice() {
        let harness = harness("ws-authfailed-race", true);
        harness
            .tokens
            .store("refresh-1")
            .expect("store legacy token");
        // Simulate a concurrent terminal chain (e.g. HTTP refresh 401) claiming
        // terminal_stop and ending the session before this branch publishes.
        super::set_ws_auth_failed_test_hook(Box::new(|service| {
            assert!(service.publish_terminal_stop_once(4401));
            service.end_session();
        }));
        let (_sender, receiver) = tokio::sync::watch::channel(false);
        tokio::time::timeout(
            Duration::from_secs(10),
            harness.service.run_websocket(receiver),
        )
        .await
        .expect("the supervisor stops on local credential failure");

        assert_eq!(harness.ws.connects(), 0);
        assert_eq!(harness.service.terminal_stop_code(), Some(4401));
        assert_single_4401_stop_before_logout(&harness.events.events());
        assert_eq!(
            harness.events.events().len(),
            2,
            "only the concurrent chain's stopped status and logout are emitted"
        );
    }

    #[tokio::test]
    async fn a_4403_close_logs_out_and_stops() {
        let harness = harness("4403", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_close(4403);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert_eq!(harness.ws.connects(), 1, "4403 never reconnects");
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(harness.service.tokens().load().expect("tokens").is_none());

        // The UI reads the close code from ws-status, so it must arrive before
        // the logout event clears the session it would read the code from.
        let events = harness.events.events();
        let status_at = terminal_status_at(&events, 4403);
        let logout_at = logout_at(&events);
        assert!(
            status_at < logout_at,
            "ws-status must precede session-updated (status at {status_at}, logout at {logout_at})"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(4403)
                ))
                .count(),
            1,
            "the terminal stop is published exactly once"
        );
    }

    #[tokio::test]
    async fn a_4400_close_stops_without_ending_the_session() {
        let harness = harness("4400", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let script = MockWs::new();
        script.queue_close(4400);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert_eq!(harness.ws.connects(), 1, "4400 never auto-reconnects");
        let status = harness.service.session_status().expect("status");
        assert!(status.logged_in, "the session survives a 4400");
        assert_eq!(
            status.connection_error.map(|error| error.close_code),
            Some(4400),
            "the status carries the close code"
        );
        assert!(
            harness.service.tokens().load().expect("tokens").is_some(),
            "tokens are kept"
        );
        assert_eq!(cursor(&harness.service), Some(16), "local data stays");
        let events = harness.events.events();
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::ConnectionError(payload) if payload.close_code == 4400
                ))
                .count(),
            1,
            "the shell is told once"
        );
        assert!(
            events.iter().all(|event| !matches!(
                event,
                MessagingEvent::SessionUpdated(payload) if !payload.logged_in
            )),
            "no logout event follows the 4400"
        );
        // 4400 keeps the old path (the run publishes its own stop); reordering
        // the logged-out codes must not double-publish or drop this one.
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(4400)
                ))
                .count(),
            1,
            "the 4400 stop is published exactly once"
        );
    }

    #[tokio::test]
    async fn a_non_json_auth_frame_closes_4400_and_stops_without_logging_out() {
        let harness = harness("4400-parse", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue(WsEvent::Text("not json".into()));
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert_eq!(
            harness.ws.connects(),
            1,
            "a client-side 4400 never reconnects"
        );
        let status = harness.service.session_status().expect("status");
        assert!(
            status.logged_in,
            "the session survives a protocol violation"
        );
        assert_eq!(
            status.connection_error.map(|error| error.close_code),
            Some(4400)
        );
        assert!(
            harness.events.events().iter().all(|event| !matches!(
                event,
                MessagingEvent::SessionUpdated(payload) if !payload.logged_in
            )),
            "no logout event follows the client-side 4400"
        );
    }

    #[tokio::test]
    async fn a_4400_close_during_the_live_feed_stops_without_logging_out() {
        let harness = harness("4400-live", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(16));
        script.queue_close(4400);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert_eq!(harness.ws.connects(), 1, "a live 4400 never reconnects");
        let status = harness.service.session_status().expect("status");
        assert!(status.logged_in, "the session survives the close");
        assert_eq!(
            status.connection_error.map(|error| error.close_code),
            Some(4400)
        );
        assert!(harness.service.tokens().load().expect("tokens").is_some());
    }

    #[tokio::test]
    async fn a_manual_restart_after_4400_resumes_from_the_persisted_cursor() {
        let harness = harness("4400-restart", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(16));
        first.queue_close(4400);
        harness.ws.push(Arc::clone(&first));
        harness.service.run_websocket(shutdown()).await;

        let status = harness.service.session_status().expect("status");
        assert!(status.logged_in);
        assert_eq!(
            status.connection_error.map(|error| error.close_code),
            Some(4400)
        );

        // The shell restarts the supervisor on the next foreground/unlock.
        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(16));
        second.queue_close(1000);
        harness.ws.push(Arc::clone(&second));
        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(harness.ws.connects(), 2);
        assert_auth_then_resume(&second, 16);
        let status = harness.service.session_status().expect("status");
        assert!(status.logged_in);
        assert!(
            status.connection_error.is_none(),
            "a fresh authenticated connection clears the error"
        );
    }

    #[tokio::test]
    async fn a_4409_close_logs_out_and_never_reconnects() {
        let harness = harness("4409", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_close(4409);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        assert_eq!(harness.ws.connects(), 1);
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);

        // Replaced-session close: same ordering contract as 4403.
        let events = harness.events.events();
        let status_at = terminal_status_at(&events, 4409);
        let logout_at = logout_at(&events);
        assert!(
            status_at < logout_at,
            "ws-status must precede session-updated (status at {status_at}, logout at {logout_at})"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    MessagingEvent::WsStatus(payload)
                        if payload.state == WsConnectionState::Stopped
                            && payload.close_code == Some(4409)
                ))
                .count(),
            1,
            "the terminal stop is published exactly once"
        );
    }

    #[tokio::test]
    async fn ws_status_events_report_connecting_losing_and_stopping() {
        let harness = harness("ws-status", true);
        login(&harness).await;

        // First session reaches auth_ok, then the server restarts (1000).
        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));
        // The retry meets a protocol error, which is terminal for this run.
        let second = MockWs::new();
        second.queue_close(4400);
        harness.ws.push(Arc::clone(&second));

        harness.service.run_websocket(shutdown()).await;

        let statuses: Vec<WsStatusPayload> = harness
            .events
            .events()
            .into_iter()
            .filter_map(|event| match event {
                MessagingEvent::WsStatus(payload) => Some(payload),
                _ => None,
            })
            .collect();
        assert_eq!(statuses.len(), 3, "one event per transition: {statuses:?}");
        assert_eq!(statuses[0].state, WsConnectionState::Connected);
        assert_eq!(statuses[1].state, WsConnectionState::Disconnected);
        assert_eq!(statuses[1].attempt, Some(0), "first reconnect attempt");
        assert!(
            statuses[1].retry_in_ms.unwrap_or(0) > 0,
            "a backoff delay is reported: {statuses:?}"
        );
        assert_eq!(statuses[2].state, WsConnectionState::Stopped);
        assert_eq!(statuses[2].close_code, Some(4400));
    }

    #[tokio::test]
    async fn a_shutdown_drops_the_pending_retry_snapshot() {
        let harness = harness("ws-status-snapshot", true);
        login(&harness).await;
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "a service that never emitted a status has no snapshot"
        );

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        // Ends during the backoff sleep: connected and disconnected were
        // emitted, stopped was not. The run exits on shutdown, so the pending
        // "disconnected, retrying" snapshot is dropped with it — nothing is
        // retrying once the supervisor is gone, and a cold status must not
        // advertise a retry that will never happen. (The mirroring guarantee
        // for a terminal stop is covered by the test below.)
        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert!(
            harness.events.events().into_iter().any(|event| matches!(
                event,
                MessagingEvent::WsStatus(WsStatusPayload {
                    state: WsConnectionState::Disconnected,
                    ..
                })
            )),
            "the run still reports the transition before it exits"
        );
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "a shutdown must not leave a pending-retry snapshot behind"
        );
    }

    #[tokio::test]
    async fn session_status_mirrors_a_terminal_ws_status_event() {
        let harness = harness("ws-status-stopped-snapshot", true);
        login(&harness).await;
        let script = MockWs::new();
        script.queue_close(4400);
        harness.ws.push(Arc::clone(&script));

        harness.service.run_websocket(shutdown()).await;

        let snapshot = harness
            .service
            .session_status()
            .expect("status")
            .connection
            .expect("a terminal stop keeps its snapshot");
        let emitted = harness
            .events
            .events()
            .into_iter()
            .find_map(|event| match event {
                MessagingEvent::WsStatus(payload)
                    if payload.state == WsConnectionState::Stopped =>
                {
                    Some(payload)
                }
                _ => None,
            })
            .expect("stopped event");
        assert_eq!(snapshot, emitted);
    }

    #[tokio::test]
    async fn a_new_service_reports_no_connection_snapshot() {
        let harness = harness("ws-status-empty", true);
        login(&harness).await;
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "nothing was emitted yet"
        );
    }

    #[tokio::test]
    async fn shutdown_during_backoff_never_reconnects() {
        let harness = harness("shutdown-backoff", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let stopper = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&script).is_empty() {
                assert!(tokio::time::Instant::now() < deadline, "no first resume");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // The 1000 close follows the resume immediately; stop while the
            // supervisor is in its backoff sleep.
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = sender.send(true);
        };
        let ((), ()) = tokio::join!(run, stopper);

        assert_eq!(harness.ws.connects(), 1);
    }

    #[tokio::test]
    async fn a_lower_resume_bound_resets_the_cursor_and_redelivers() {
        let harness = harness("reset", true);
        login(&harness).await;
        seed_inbound_state(&harness, 58);
        accept_peer(&harness);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        // The server replaced its sequence space: the final page end sits far
        // below the persisted cursor.
        script.queue_json(&resume_done(3));
        script.queue_json(&inbound_frame(&harness, [0x71; 16], 1));
        script.queue_json(&inbound_frame(&harness, [0x72; 16], 2));
        script.queue_json(&inbound_frame(&harness, [0x73; 16], 3));
        script.queue_json(&resume_done(3));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(resumes(&script), vec![58, 3], "re-resume from the reset");
        assert_eq!(cursor(&harness.service), Some(3));
        assert_eq!(
            old_row_server_seq(&harness.service),
            None,
            "old epoch rows leave the incremental cursor"
        );
        assert_eq!(
            inbound_rows(&harness.service),
            4,
            "old history plus three new rows"
        );
        assert_eq!(message_received_count(&harness.events), 3);
        assert_eq!(
            acks(&script),
            vec![
                http::base64url_encode(&[0x71; 16]),
                http::base64url_encode(&[0x72; 16]),
                http::base64url_encode(&[0x73; 16]),
            ]
        );

        // sync_pull: the old cursor yields nothing and is not pushed back up.
        let stale = harness
            .service
            .sync_pull(SyncPullRequest {
                cursor: Some("58".into()),
                limit: Some(100),
            })
            .expect("pull");
        assert!(stale.changes.is_empty());
        assert_eq!(stale.next_cursor, "58");

        let fresh = harness
            .service
            .sync_pull(SyncPullRequest {
                cursor: Some("0".into()),
                limit: Some(100),
            })
            .expect("pull");
        assert_eq!(fresh.changes.len(), 3);
        assert_eq!(fresh.next_cursor, "3");
    }

    #[tokio::test]
    async fn a_replayed_page_after_a_reset_is_deduplicated_but_still_acked() {
        let harness = harness("reset-dedupe", true);
        login(&harness).await;
        seed_inbound_state(&harness, 58);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(3));
        for _ in 0..2 {
            script.queue_json(&inbound_frame(&harness, [0x71; 16], 1));
            script.queue_json(&inbound_frame(&harness, [0x72; 16], 2));
            script.queue_json(&inbound_media_frame(&harness, [0x74; 16], 3));
        }
        script.queue_json(&resume_done(3));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(
            inbound_rows(&harness.service),
            4,
            "duplicates never insert again"
        );
        assert_eq!(
            media_rows(&harness.service),
            1,
            "media metadata is deduplicated"
        );
        assert_eq!(
            message_received_count(&harness.events),
            3,
            "one event per message"
        );
        assert_eq!(acks(&script).len(), 6, "every replayed frame is acked");
        assert_eq!(cursor(&harness.service), Some(3));
    }

    #[tokio::test]
    async fn a_final_page_at_or_above_the_cursor_keeps_the_cursor() {
        let harness = harness("no-reset", true);
        login(&harness).await;
        seed_inbound_state(&harness, 58);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(58));
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(60));
        second.queue_close(1000);
        harness.ws.push(Arc::clone(&second));

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let stopper = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while resumes(&second).is_empty() {
                assert!(tokio::time::Instant::now() < deadline, "no second resume");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // Let the higher-but-not-reset page be consumed before stopping.
            tokio::time::sleep(Duration::from_millis(100)).await;
            let _ = sender.send(true);
        };
        let ((), ()) = tokio::join!(run, stopper);

        assert_eq!(resumes(&first), vec![58]);
        assert_eq!(resumes(&second), vec![58]);
        assert_eq!(cursor(&harness.service), Some(58));
        assert_eq!(old_row_server_seq(&harness.service), Some(58));
    }

    #[tokio::test]
    async fn an_idle_live_connection_reconciles_with_a_periodic_resume() {
        let harness = harness("idle", true);
        login(&harness).await;

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(0));
        // Answer the reconcile resume; arriving after the timer fired leaves
        // the first resume, then the idle resume, then this quiet done.
        script.queue_after(
            super::RECONCILE_INTERVAL + Duration::from_millis(150),
            super::super::conn::WsEvent::Text(resume_done(0).to_string()),
        );
        script.hold_open();
        harness.ws.push(Arc::clone(&script));

        let (sender, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        let watcher = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&script).len() < 2 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "no reconcile resume"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // Back in live after the empty page: no hot loop.
            tokio::time::sleep(Duration::from_millis(150)).await;
            assert_eq!(resumes(&script).len(), 2, "reconcile does not spin");
            let _ = sender.send(true);
        };
        let ((), ()) = tokio::join!(run, watcher);

        assert_eq!(resumes(&script), vec![0, 0]);
    }

    #[tokio::test]
    async fn history_paging_is_unaffected_by_the_reset() {
        let harness = harness("reset-paging", true);
        login(&harness).await;
        seed_inbound_state(&harness, 58);
        accept_peer(&harness);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(3));
        script.queue_json(&inbound_frame(&harness, [0x71; 16], 1));
        script.queue_json(&inbound_frame(&harness, [0x72; 16], 2));
        script.queue_json(&inbound_frame(&harness, [0x73; 16], 3));
        script.queue_json(&resume_done(3));
        script.queue_close(1000);
        harness.ws.push(Arc::clone(&script));

        harness
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        let full = harness
            .service
            .message_list(MessageListRequest {
                address: peer().1,
                before_seq: None,
                limit: 10,
            })
            .expect("list");
        let ids: Vec<&str> = full
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect();
        assert_eq!(
            ids,
            vec![
                "old-inbound",
                http::base64url_encode(&[0x71; 16]).as_str(),
                http::base64url_encode(&[0x72; 16]).as_str(),
                http::base64url_encode(&[0x73; 16]).as_str(),
            ]
        );
        assert_eq!(
            full.messages[0].server_seq, None,
            "old epoch row, kept local"
        );
        assert_eq!(full.messages[3].server_seq, Some(3));

        let older = harness
            .service
            .message_list(MessageListRequest {
                address: peer().1,
                before_seq: Some(3),
                limit: 10,
            })
            .expect("page");
        let older_ids: Vec<&str> = older
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect();
        assert_eq!(
            older_ids,
            vec!["old-inbound", http::base64url_encode(&[0x71; 16]).as_str()]
        );

        let tail = harness
            .service
            .message_list(MessageListRequest {
                address: peer().1,
                before_seq: None,
                limit: 2,
            })
            .expect("tail");
        assert!(tail.has_more);
        assert_eq!(tail.messages.len(), 2);
        assert_eq!(tail.messages[1].id, http::base64url_encode(&[0x73; 16]));
    }

    #[tokio::test]
    async fn a_cold_start_keeps_the_persisted_cursor_until_the_reset_repairs_it() {
        let harness = harness("cold-start", true);
        login(&harness).await;
        seed_inbound_state(&harness, 58);

        // "Process restart": the persisted cursor reads back unchanged, so a
        // restart alone never heals an epoch mismatch (§1 A is what repairs it).
        let restarted = restart(&harness);
        assert_eq!(restarted.service.last_inbound_seq().expect("cursor"), 58);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(3));
        script.queue_json(&inbound_frame(&harness, [0x81; 16], 1));
        script.queue_json(&inbound_frame(&harness, [0x82; 16], 2));
        script.queue_json(&inbound_frame(&harness, [0x83; 16], 3));
        script.queue_json(&resume_done(3));
        script.queue_close(1000);
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_auth_then_resume(&script, 58);
        assert_eq!(
            resumes(&script),
            vec![58, 3],
            "the cold start resumes from the stale persisted cursor, then resets"
        );
        assert_eq!(cursor(&restarted.service), Some(3));
        assert_eq!(old_row_server_seq(&restarted.service), None);
        assert_eq!(inbound_rows(&restarted.service), 4);
        assert_eq!(message_received_count(&restarted.events), 3);
    }

    /// R9 (the B device scenario): six messages are waiting server-side while
    /// the persisted cursor sits at 16. A restart must resume from 16, apply
    /// and ack every replay frame, persist sync_state=22, and the next
    /// connection must ask from 22.
    #[tokio::test]
    async fn a_restart_with_the_server_ahead_backfills_from_the_persisted_cursor() {
        let harness = harness("resume-ahead", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);
        assert_eq!(restarted.service.last_inbound_seq().expect("cursor"), 16);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        for (index, seq) in (17u64..=22).enumerate() {
            first.queue_json(&inbound_frame(&harness, [0x91 + index as u8; 16], seq));
        }
        first.queue_json(&resume_done(22));
        first.queue_close(1000);
        restarted.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(22));
        second.queue_close(4403);
        restarted.ws.push(Arc::clone(&second));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_secs(3)))
            .await;

        assert_auth_then_resume(&first, 16);
        assert_eq!(
            resumes(&first),
            vec![16],
            "the restart resumes from the persisted cursor"
        );
        assert_auth_then_resume(&second, 22);
        assert_eq!(
            resumes(&second),
            vec![22],
            "the next connection asks from the applied cursor"
        );
        assert_eq!(cursor(&restarted.service), Some(22));
        assert_eq!(
            restarted.service.last_inbound_seq().expect("cursor"),
            22,
            "the applied cursor is persisted for the next start"
        );
        assert_eq!(inbound_rows(&restarted.service), 7, "old row plus 17..22");
        assert_eq!(message_received_count(&restarted.events), 6);
        assert_eq!(acks(&first).len(), 6, "every replay frame is acked");
    }

    /// R9 (interrupted): the connection dies mid-resume after a contiguous
    /// prefix. That prefix must already be persisted and acked, and the next
    /// connection must resume from it rather than from 16 again.
    #[tokio::test]
    async fn an_interrupted_resume_keeps_the_applied_prefix() {
        let harness = harness("resume-interrupted", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&inbound_frame(&harness, [0x91; 16], 17));
        first.queue_json(&inbound_frame(&harness, [0x92; 16], 18));
        first.queue_close(1013);
        restarted.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        for (index, seq) in (19u64..=22).enumerate() {
            second.queue_json(&inbound_frame(&harness, [0x93 + index as u8; 16], seq));
        }
        second.queue_json(&resume_done(22));
        second.queue_close(4403);
        restarted.ws.push(Arc::clone(&second));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_secs(3)))
            .await;

        assert_auth_then_resume(&first, 16);
        assert_eq!(resumes(&first), vec![16]);
        assert_auth_then_resume(&second, 18);
        assert_eq!(
            resumes(&second),
            vec![18],
            "the reconnect resumes from the applied prefix"
        );
        assert_eq!(cursor(&restarted.service), Some(22));
        assert_eq!(inbound_rows(&restarted.service), 7);
        assert_eq!(message_received_count(&restarted.events), 6);
        assert_eq!(acks(&first).len(), 2, "the prefix is acked before the cut");
        assert_eq!(acks(&second).len(), 4);
    }

    /// R9 (poison): a frame that can never be decrypted is frame-derived and
    /// terminal. It must become a placeholder, the cursor must advance, the
    /// frame must be acked, and the connection must stay up.
    #[tokio::test]
    async fn a_poison_frame_becomes_a_placeholder_and_the_stream_continues() {
        let harness = harness("poison", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);
        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&poison_frame(&harness, [0xA1; 16], 17));
        script.hold_open();
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(
            restarted.ws.connects(),
            1,
            "a terminal frame never reconnects"
        );
        assert_eq!(
            resumes(&script),
            vec![16],
            "resume starts at the persisted cursor"
        );
        assert_eq!(
            acks(&script),
            vec![http::base64url_encode(&[0xA1; 16])],
            "an attributable terminal frame is acked"
        );
        assert_eq!(cursor(&restarted.service), Some(17), "the cursor advances");
        assert_eq!(
            inbound_rows(&restarted.service),
            2,
            "the seeded row plus the placeholder"
        );
        assert_eq!(
            placeholder_reason(&restarted.service, &http::base64url_encode(&[0xA1; 16])).as_deref(),
            Some("undecryptable")
        );
        assert_eq!(message_received_count(&restarted.events), 1);
        assert!(
            restarted
                .service
                .session_status()
                .expect("status")
                .logged_in,
            "a terminal frame is not a logout"
        );
    }

    /// R9 (poison): frames before the poison and the poison itself are all
    /// persisted (the latter as a placeholder) and acked; the cursor covers
    /// both and the stream keeps going.
    #[tokio::test]
    async fn a_poison_frame_after_good_frames_keeps_the_prefix_and_continues() {
        let harness = harness("poison-prefix", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);
        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&inbound_frame(&harness, [0xB1; 16], 17));
        script.queue_json(&poison_frame(&harness, [0xB2; 16], 18));
        script.hold_open();
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(restarted.ws.connects(), 1);
        assert_eq!(resumes(&script), vec![16]);
        assert_eq!(
            acks(&script),
            vec![
                http::base64url_encode(&[0xB1; 16]),
                http::base64url_encode(&[0xB2; 16]),
            ]
        );
        assert_eq!(cursor(&restarted.service), Some(18));
        assert_eq!(
            inbound_rows(&restarted.service),
            3,
            "seeded row, good frame, placeholder"
        );
        assert_eq!(
            placeholder_reason(&restarted.service, &http::base64url_encode(&[0xB2; 16])).as_deref(),
            Some("undecryptable")
        );
        assert_eq!(message_received_count(&restarted.events), 2);
    }

    /// R9 (poison, live): the poison frame arrives *after* a completed resume
    /// (the B signature). It is still a placeholder: the stream continues, the
    /// cursor advances and nothing reconnects.
    #[tokio::test]
    async fn a_live_poison_frame_does_not_stop_the_session() {
        let harness = harness("poison-live", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);
        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(16));
        script.queue_json(&poison_frame(&harness, [0xC1; 16], 17));
        script.hold_open();
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_eq!(restarted.ws.connects(), 1);
        assert_auth_then_resume(&script, 16);
        assert_eq!(acks(&script), vec![http::base64url_encode(&[0xC1; 16])]);
        assert_eq!(cursor(&restarted.service), Some(17));
        assert_eq!(
            inbound_rows(&restarted.service),
            2,
            "the seeded row plus the placeholder"
        );
        assert_eq!(
            placeholder_reason(&restarted.service, &http::base64url_encode(&[0xC1; 16])).as_deref(),
            Some("undecryptable")
        );
    }

    /// R9 (ordering): the B signature — `resume_done` moves the cursor to the
    /// allocated upper bound and the replay frames arrive afterwards. Frames
    /// the cursor covers must still be persisted, deduplicated and acked.
    #[tokio::test]
    async fn replay_frames_delivered_after_resume_done_are_still_applied() {
        let harness = harness("resume-after-done", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(22));
        for (index, seq) in (17u64..=22).enumerate() {
            first.queue_json(&inbound_frame(&harness, [0x91 + index as u8; 16], seq));
        }
        first.queue_close(1000);
        restarted.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(22));
        second.queue_close(4403);
        restarted.ws.push(Arc::clone(&second));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_secs(3)))
            .await;

        assert_auth_then_resume(&first, 16);
        assert_eq!(cursor(&restarted.service), Some(22));
        assert_eq!(inbound_rows(&restarted.service), 7, "old row plus 17..22");
        assert_eq!(message_received_count(&restarted.events), 6);
        assert_eq!(
            acks(&first).len(),
            6,
            "frames behind the cursor are still acked"
        );
        assert_auth_then_resume(&second, 22);
        assert_eq!(
            resumes(&second),
            vec![22],
            "the next connection asks from the applied cursor"
        );
    }

    /// R9 (paged): a truncated first page reports the allocated upper bound;
    /// the next resume must continue from the last applied message.
    #[tokio::test]
    async fn a_paged_backfill_after_restart_applies_every_page() {
        let harness = harness("resume-ahead-paged", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&inbound_frame(&harness, [0x91; 16], 17));
        script.queue_json(&resume_page(19, true));
        script.queue_json(&inbound_frame(&harness, [0x92; 16], 18));
        script.queue_json(&inbound_frame(&harness, [0x93; 16], 19));
        script.queue_json(&resume_done(19));
        script.queue_close(1000);
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_auth_then_resume(&script, 16);
        assert_eq!(resumes(&script), vec![16, 17]);
        assert_eq!(cursor(&restarted.service), Some(19));
        assert_eq!(inbound_rows(&restarted.service), 4);
        assert_eq!(message_received_count(&restarted.events), 3);
        assert_eq!(acks(&script).len(), 3);
    }

    /// The B-device pattern: the persisted cursor is the last *applied* row;
    /// a page whose upper bound is ahead but carries no rows only moves the
    /// in-memory cursor, so sync_state stays put and the next start re-asks.
    #[tokio::test]
    async fn an_empty_page_upper_bound_never_advances_the_persisted_cursor() {
        let harness = harness("resume-empty-page", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let restarted = restart(&harness);

        let script = MockWs::new();
        script.queue_json(&auth_ok());
        script.queue_json(&resume_done(19));
        script.queue_close(1000);
        restarted.ws.push(Arc::clone(&script));

        restarted
            .service
            .run_websocket(shutdown_after(Duration::from_millis(150)))
            .await;

        assert_auth_then_resume(&script, 16);
        assert_eq!(resumes(&script), vec![16]);
        assert_eq!(
            cursor(&restarted.service),
            Some(16),
            "sync_state tracks applied rows, not the allocated upper bound"
        );
        assert_eq!(
            restarted.service.last_inbound_seq().expect("cursor"),
            16,
            "a later start resumes from the same place"
        );
    }

    /// R9 (always): every accepted connection sends `resume{afterSeq:persisted}`
    /// — the first connection, a reconnect after a retryable close, and the one
    /// after a terminal close; R8 covers the fresh-process restart.
    #[tokio::test]
    async fn every_connection_resumes_from_the_persisted_cursor() {
        let harness = harness("resume-always", true);
        login(&harness).await;
        seed_inbound_state(&harness, 16);

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(16));
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(16));
        second.queue_close(1000);
        harness.ws.push(Arc::clone(&second));

        let third = MockWs::new();
        third.queue_json(&auth_ok());
        third.queue_json(&resume_done(16));
        third.queue_close(4403);
        harness.ws.push(Arc::clone(&third));

        harness.service.run_websocket(shutdown()).await;

        for script in [&first, &second, &third] {
            assert_auth_then_resume(script, 16);
        }
        assert_eq!(harness.ws.connects(), 3);
        assert_eq!(cursor(&harness.service), Some(16));
    }

    #[tokio::test]
    async fn the_gate_closed_before_start_never_connects() {
        let harness = harness("gate", false);
        harness.service.run_websocket(shutdown()).await;
        assert!(harness.http.requests().is_empty());
        assert_eq!(
            harness.ws.connects(),
            0,
            "a closed gate (lock/duress/offline) must not dial"
        );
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
        assert!(harness.events.events().iter().all(|event| matches!(
            event,
            MessagingEvent::SessionUpdated(_) | MessagingEvent::WsStatus(_)
        )));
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

    #[tokio::test]
    async fn foreground_wake_cancels_backoff_and_reconnects_immediately() {
        let harness = harness("wake-backoff", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(0));
        second.hold_open();
        harness.ws.push(Arc::clone(&second));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let backoff = wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected
                    && status.attempt == Some(0)
                    && status.retry_in_ms.is_some()
            })
            .await;
            assert!(
                backoff.retry_in_ms.unwrap_or(0) >= 900,
                "the first backoff is roughly one second: {backoff:?}"
            );

            let woke_at = tokio::time::Instant::now();
            wake.send_modify(|value| *value = value.wrapping_add(1));
            let reconnect_deadline = tokio::time::Instant::now() + Duration::from_millis(500);
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconnect_deadline,
                    "wake did not cancel the backoff"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let elapsed = woke_at.elapsed();

            let resume_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < resume_deadline,
                    "no resume after the woken reconnect"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
            elapsed
        };
        let ((), elapsed) = tokio::join!(run, driver);

        assert!(
            elapsed < Duration::from_millis(500),
            "wake reconnects before the 1 s backoff: {elapsed:?}"
        );
        let statuses: Vec<WsStatusPayload> = harness
            .events
            .events()
            .into_iter()
            .filter_map(|event| match event {
                MessagingEvent::WsStatus(payload) => Some(payload),
                _ => None,
            })
            .collect();
        assert!(
            statuses.iter().any(|status| {
                status.state == WsConnectionState::Disconnected
                    && status.attempt == Some(0)
                    && status.retry_in_ms.is_none()
            }),
            "wake publishes attempt 0 without a retry delay: {statuses:?}"
        );
        assert!(resumes(&second).contains(&0));
    }

    #[tokio::test]
    async fn foreground_wake_during_live_session_reconciles_without_second_socket() {
        let harness = harness("wake-live", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.queue_after(
            Duration::from_millis(500),
            WsEvent::Closed {
                code: 1000,
                reason: String::new(),
            },
        );
        harness.ws.push(Arc::clone(&first));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let live_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&first).is_empty() {
                assert!(
                    tokio::time::Instant::now() < live_deadline,
                    "no live session to wake during"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // A wake during a live session resumes in place: the server sees
            // a second resume on the same socket, never a second connection.
            wake.send_modify(|value| *value = value.wrapping_add(1));
            let reconcile_deadline = tokio::time::Instant::now() + Duration::from_millis(400);
            while resumes(&first).len() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconcile_deadline,
                    "wake did not resume the live session in place"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            first.queue_json(&resume_done(0));
            wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected && status.attempt == Some(0)
            })
            .await;
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(
                harness.ws.connects(),
                1,
                "a wake during the live session must not open a second socket"
            );
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);
    }

    #[tokio::test]
    async fn foreground_wake_on_silent_socket_reconnects_after_short_timeout() {
        let harness = harness("wake-live-dead", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        first.hold_open();
        harness.ws.push(Arc::clone(&first));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let live_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&first).is_empty() {
                assert!(
                    tokio::time::Instant::now() < live_deadline,
                    "no live session to wake during"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let woke_at = tokio::time::Instant::now();
            wake.send_modify(|value| *value = value.wrapping_add(1));
            let reconcile_deadline = tokio::time::Instant::now() + Duration::from_millis(400);
            while resumes(&first).len() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconcile_deadline,
                    "wake did not send a resume to probe the live socket"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // The silent socket never answers the resume; the wake reconcile
            // timeout must fail it into a reconnect long before 60 s.
            let reconnect_deadline = woke_at + Duration::from_secs(3);
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconnect_deadline,
                    "a dead socket after wake must reconnect promptly"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);
    }

    #[tokio::test]
    async fn foreground_wake_resets_slow_retry() {
        let harness = harness("wake-slow-retry", true);
        login(&harness).await;

        // No scripts: each connect fails offline. After the test limit (3),
        // the supervisor enters the 250 ms slow-retry cadence.
        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let slow = wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected
                    && status.attempt == Some(2)
                    && status.retry_in_ms.is_some_and(|ms| ms < 1000)
            })
            .await;
            assert!(
                slow.retry_in_ms.unwrap_or(0) < 1000,
                "expected the slow-retry cadence before waking: {slow:?}"
            );

            let before_wake = harness.events.events().len();
            wake.send_modify(|value| *value = value.wrapping_add(1));
            let reset = wait_for_status(&harness, before_wake, |status| {
                status.state == WsConnectionState::Disconnected
                    && status.attempt == Some(0)
                    && status.retry_in_ms.is_some_and(|ms| ms >= 1000)
            })
            .await;
            assert!(
                reset.retry_in_ms.unwrap_or(0) >= 1000,
                "wake must reset slow retry back to the short backoff: {reset:?}"
            );
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);
    }

    #[tokio::test]
    async fn foreground_wake_after_shutdown_never_reconnects() {
        let harness = harness("wake-after-shutdown", true);
        login(&harness).await;

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected && status.attempt == Some(0)
            })
            .await;
            // Both signals are ready in the same backoff select; shutdown must
            // win and the wake must never reconnect.
            let _ = shutdown.send(true);
            wake.send_modify(|value| *value = value.wrapping_add(1));
        };
        tokio::join!(run, driver);
        tokio::time::sleep(Duration::from_millis(100)).await;

        assert_eq!(
            harness.ws.connects(),
            1,
            "a wake after shutdown must not reconnect"
        );
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "shutdown drops the pending-retry snapshot"
        );
    }

    #[tokio::test]
    async fn foreground_wake_never_bypasses_closed_network_gate() {
        let harness = harness("wake-gate-closed", true);
        login(&harness).await;

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected && status.attempt == Some(0)
            })
            .await;
            harness.vault.lock().expect("lock closes the network gate");
            wake.send_modify(|value| *value = value.wrapping_add(1));
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert_eq!(
            harness.ws.connects(),
            1,
            "wake must not dial through a closed network gate"
        );
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "gate-closed exit drops the pending-retry snapshot"
        );
    }

    #[tokio::test]
    async fn dropped_wake_sender_does_not_spin_or_skip_backoff() {
        let harness = harness("wake-sender-drop", true);
        login(&harness).await;

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        drop(wake);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            wait_for_status(&harness, 0, |status| {
                status.state == WsConnectionState::Disconnected && status.attempt == Some(0)
            })
            .await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert_eq!(
                harness.ws.connects(),
                1,
                "a dropped wake sender must not busy-loop into a reconnect"
            );
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);
    }

    #[tokio::test]
    async fn foreground_wake_during_auth_failure_reconnects_without_backoff() {
        let harness = harness("wake-auth-failure", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(0));
        second.hold_open();
        harness.ws.push(Arc::clone(&second));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        // Pending before the auth failure, so scheduling delay cannot move
        // the wake after the backoff decision and let a broken supervisor
        // pass by taking the normal backoff wake path.
        wake.send_modify(|value| *value = value.wrapping_add(1));
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let reconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconnect_deadline,
                    "wake during auth failure never reconnected"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let resume_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < resume_deadline,
                    "no resume after the woken reconnect"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert_woken_without_backoff(&harness);
        assert!(resumes(&second).contains(&0));
    }

    #[tokio::test]
    async fn foreground_wake_during_failed_resume_reconnects_without_backoff() {
        let harness = harness("wake-resume-failure", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_close(1000);
        harness.ws.push(Arc::clone(&first));

        let second = MockWs::new();
        second.queue_json(&auth_ok());
        second.queue_json(&resume_done(0));
        second.hold_open();
        harness.ws.push(Arc::clone(&second));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        // Pending before the resume fails; see the auth-failure test above.
        wake.send_modify(|value| *value = value.wrapping_add(1));
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let reconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconnect_deadline,
                    "wake during failed resume never reconnected"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let second_resume_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while resumes(&second).is_empty() {
                assert!(
                    tokio::time::Instant::now() < second_resume_deadline,
                    "no resume after the woken reconnect"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert!(resumes(&first).contains(&0));
        assert_woken_without_backoff(&harness);
        assert!(resumes(&second).contains(&0));
    }

    #[tokio::test]
    async fn foreground_wake_covered_by_successful_resume_does_not_resume_again() {
        let harness = harness("wake-covered-resume", true);
        login(&harness).await;

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        for _ in 0..4 {
            first.queue_json(&json!({
                "type": "request",
                "v": 1,
                "data": {"change": "created", "pendingCount": 2},
            }));
        }
        // If the covered wake were not cleared, the redundant reconcile
        // would consume this second response and send another resume.
        first.queue_json(&resume_done(0));
        first.hold_open();
        harness.ws.push(Arc::clone(&first));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        // Pending before the resume completes, so the completed resume must
        // cover and clear it.
        wake.send_modify(|value| *value = value.wrapping_add(1));
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let live_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                let live = harness
                    .events
                    .events()
                    .iter()
                    .filter(|event| {
                        matches!(
                            event,
                            MessagingEvent::RequestUpdated(payload) if payload.pending_count == 2
                        )
                    })
                    .count();
                if live >= 4 {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < live_deadline,
                    "live loop never processed the post-resume frames"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // Give a wrongly pending wake branch every chance to run without
            // advancing the 250 ms idle reconcile timer.
            for _ in 0..16 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                resumes(&first),
                vec![0],
                "a wake covered by the completed resume must not resume again"
            );
            assert_eq!(harness.ws.connects(), 1);
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);
    }

    #[tokio::test]
    async fn foreground_wake_during_receipt_recovery_is_not_swallowed() {
        let http = Arc::new(MockHttp::new());
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let transport: Arc<dyn HttpTransport> = Arc::new(GatedStatusHttp {
            inner: Arc::clone(&http),
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
        });
        let harness = harness_with_transport(
            "wake-receipt-recovery",
            true,
            Arc::clone(&http),
            transport,
            None,
        );
        login(&harness).await;

        // A pending outbound row makes the post-resume receipt recovery issue
        // the gated status request.
        let (_, peer) = peer();
        harness
            .service
            .db()
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                     VALUES ('pending-receipt', 2, ?1, 1, 'sent', 1, 1, 1)",
                    rusqlite::params![peer],
                )?;
                Ok(())
            })
            .expect("seed pending receipt");
        harness
            .http
            .push(200, json!({ "statuses": [] }).to_string().into_bytes());

        let first = MockWs::new();
        first.queue_json(&auth_ok());
        first.queue_json(&resume_done(0));
        // Keep meaningful traffic flowing faster than the 250 ms idle
        // reconcile interval so a swallowed wake cannot be mistaken for an
        // idle reconcile during the observation window.
        for index in 1..=100u64 {
            first.queue_after(
                Duration::from_millis(50 * index),
                WsEvent::Text(
                    json!({
                        "type": "request",
                        "v": 1,
                        "data": {"change": "created", "pendingCount": 2},
                    })
                    .to_string(),
                ),
            );
        }
        first.hold_open();
        harness.ws.push(Arc::clone(&first));

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            tokio::time::timeout(Duration::from_secs(2), entered.notified())
                .await
                .expect("receipt recovery did not start");
            wake.send_modify(|value| *value = value.wrapping_add(1));
            release.notify_one();
            let reconcile_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
            while resumes(&first).len() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconcile_deadline,
                    "wake during receipt recovery was swallowed"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert_eq!(
            harness.ws.connects(),
            1,
            "the wake reconciles on the existing socket"
        );
    }

    #[tokio::test]
    async fn next_event_excludes_slow_frame_processing_from_timeout() {
        let script = MockWs::new();
        script.queue(WsEvent::Text("first".into()));
        script.hold_open();
        let connector = MockWsConnector::new();
        connector.push(Arc::clone(&script));
        let mut connection = connector
            .connect("ws://test".into())
            .await
            .expect("mock connect");
        let (_shutdown_tx, mut shutdown) = tokio::sync::watch::channel(false);
        let mut heartbeat = Heartbeat::with_timeout(Duration::from_millis(500));

        let first = next_event(&mut *connection, &mut shutdown, &mut heartbeat).await;
        assert!(matches!(first, Next::Event(WsEvent::Text(_))));

        // Simulate apply_message/replay page handling taking longer than the
        // frame-arrival timeout: when the next wait begins, the previous
        // deadline is already expired. The old implementation would return
        // Silence immediately; the fixed one re-arms a fresh 500 ms window.
        heartbeat.deadline = tokio::time::Instant::now();
        script.queue_after(Duration::from_millis(100), WsEvent::Text("second".into()));
        let second = next_event(&mut *connection, &mut shutdown, &mut heartbeat).await;
        assert!(
            matches!(second, Next::Event(WsEvent::Text(_))),
            "slow frame processing must not expire the next frame timeout"
        );
    }

    #[tokio::test]
    async fn next_event_ping_tick_does_not_extend_silence_deadline() {
        let script = MockWs::new();
        script.hold_open();
        let connector = MockWsConnector::new();
        connector.push(Arc::clone(&script));
        let mut connection = connector
            .connect("ws://test".into())
            .await
            .expect("mock connect");
        let (_shutdown_tx, mut shutdown) = tokio::sync::watch::channel(false);
        let mut heartbeat = Heartbeat::with_timeout(Duration::from_millis(100));
        heartbeat.ping = tokio::time::interval(Duration::from_millis(25));

        let next = tokio::time::timeout(
            Duration::from_secs(2),
            next_event(&mut *connection, &mut shutdown, &mut heartbeat),
        )
        .await
        .expect("ping ticks must not keep a silent socket alive forever");
        assert!(matches!(next, Next::Silence));
        assert!(
            sent_frames(&script)
                .iter()
                .any(|frame| frame["type"] == "ping"),
            "the test must exercise at least one ping tick"
        );
    }

    #[tokio::test]
    async fn next_event_times_out_on_truly_silent_socket() {
        let script = MockWs::new();
        script.hold_open();
        let connector = MockWsConnector::new();
        connector.push(Arc::clone(&script));
        let mut connection = connector
            .connect("ws://test".into())
            .await
            .expect("mock connect");
        let (_shutdown_tx, mut shutdown) = tokio::sync::watch::channel(false);
        let mut heartbeat = Heartbeat::with_timeout(Duration::from_millis(80));

        let started = tokio::time::Instant::now();
        let next = tokio::time::timeout(
            Duration::from_secs(2),
            next_event(&mut *connection, &mut shutdown, &mut heartbeat),
        )
        .await
        .expect("next_event should return on silence");
        assert!(
            matches!(next, Next::Silence),
            "a silent socket must still hit the silence timeout"
        );
        assert!(
            started.elapsed() >= Duration::from_millis(50),
            "silence timeout must wait for the armed interval: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn foreground_wake_during_connect_failure_reconnects_without_backoff() {
        let harness = harness("wake-connect-failure", true);
        login(&harness).await;

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        // No scripts: connect fails offline. The wake is already pending when
        // the first connect failure returns.
        wake.send_modify(|value| *value = value.wrapping_add(1));
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let reconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while harness.ws.connects() < 2 {
                assert!(
                    tokio::time::Instant::now() < reconnect_deadline,
                    "wake during connect failure never reconnected"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert_woken_without_backoff(&harness);
    }

    #[tokio::test]
    async fn foreground_wake_during_token_failure_reconnects_without_backoff() {
        let harness = harness("wake-token-failure", true);
        login(&harness).await;
        harness.service.discard_access_token();
        for _ in 0..2 {
            harness
                .http
                .push(500, br#"{"error":{"code":"internal"}}"#.to_vec());
        }

        let (shutdown, receiver) = tokio::sync::watch::channel(false);
        let (wake, wake_rx) = tokio::sync::watch::channel(0u64);
        // The access token was discarded, so both attempts fail in
        // access_token_for_ws before dialing. The wake is pending for the
        // first failure.
        wake.send_modify(|value| *value = value.wrapping_add(1));
        let run = harness.service.run_websocket_with_wake(receiver, wake_rx);
        let driver = async {
            let retry_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                let refreshes = harness
                    .http
                    .requests()
                    .iter()
                    .filter(|request| request.url.ends_with("/v1/auth/refresh"))
                    .count();
                if refreshes >= 2 {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < retry_deadline,
                    "wake during token failure never retried the session"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = shutdown.send(true);
        };
        tokio::join!(run, driver);

        assert_woken_without_backoff(&harness);
        assert_eq!(
            harness.ws.connects(),
            0,
            "token failure happens before dialing"
        );
    }

    struct HangingConnector;

    impl super::super::conn::WsConnector for HangingConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> super::super::conn::WsFuture<
            'a,
            Result<Box<dyn super::super::conn::WsConnection>, TransportError>,
        > {
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn shutdown_cancels_an_in_flight_ws_connect() {
        let harness =
            harness_with_connector("connect-cancel", true, Some(Arc::new(HangingConnector)));
        login(&harness).await;

        let (stop, receiver) = tokio::sync::watch::channel(false);
        let run = harness.service.run_websocket(receiver);
        tokio::pin!(run);
        tokio::select! {
            _ = &mut run => panic!("supervisor should still be waiting on connect"),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
        }
        let _ = stop.send(true);
        tokio::time::timeout(Duration::from_secs(2), &mut run)
            .await
            .expect("stop must interrupt an in-flight connect");
    }
}
