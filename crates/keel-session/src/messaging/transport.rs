//! HTTP transport trait and its two implementations.
//!
//! Production uses [`ReqwestTransport`] (rustls); tests use [`MockHttp`] and
//! never touch the network. The trait returns a boxed future so the messaging
//! layer can hold `Arc<dyn HttpTransport>`.

use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

use super::error::{NotSentStage, TransportError, UnansweredKind};

pub type HttpFuture<'a> =
    Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + 'a>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
    Delete,
}

/// Which client and deadline a request uses. Uploads and downloads share the
/// transfer client, which keeps no idle connections: a media transfer is the
/// request most likely to be left sitting on a dead VPN link.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RequestClass {
    #[default]
    Json,
    Upload,
    Download,
}

/// Abort gate for transport retries. Returning `true` stops any further
/// attempts, so cancellation, a closed network gate, or a backgrounded app
/// never replays an upload's ciphertext.
#[derive(Clone, Default)]
pub struct RetryGuard {
    abort: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl RetryGuard {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn from_fn<F>(abort: F) -> Self
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        Self {
            abort: Some(Arc::new(abort)),
        }
    }

    pub fn is_aborted(&self) -> bool {
        self.abort.as_ref().is_some_and(|abort| abort())
    }
}

#[derive(Clone)]
pub struct HttpRequest {
    pub method: HttpMethod,
    pub url: String,
    pub bearer: Option<Zeroizing<String>>,
    pub body: Option<Vec<u8>>,
    /// Extra request headers; values may carry addresses or digests and are
    /// never printed by `Debug`.
    pub headers: Vec<(String, String)>,
    /// Defaults to `application/json` when a body is present.
    pub content_type: Option<String>,
    pub class: RequestClass,
    /// Whole-request deadline override; `None` uses the class default.
    pub deadline: Option<Duration>,
    /// Redirects are followed by default; the reachability probe turns this
    /// off so a 3xx never leaves the configured API host.
    pub follow_redirects: bool,
    /// Retry once on a fresh connection after a transport-class failure. Set
    /// only for requests the server treats as idempotent.
    pub retry_transport_failure: bool,
    /// Optional gate checked before each retry and while waiting out retry
    /// backoff. Media uploads pass task cancellation, the network gate, and
    /// background pause here so a closed gate stops ciphertext replay.
    pub retry_guard: RetryGuard,
}

impl HttpRequest {
    pub fn new(method: HttpMethod, url: String) -> Self {
        Self {
            method,
            url,
            bearer: None,
            body: None,
            headers: Vec::new(),
            content_type: None,
            class: RequestClass::Json,
            deadline: None,
            follow_redirects: true,
            retry_transport_failure: false,
            retry_guard: RetryGuard::none(),
        }
    }
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("class", &self.class)
            .field("follow_redirects", &self.follow_redirects)
            .field("bearer", &self.bearer.as_ref().map(|_| "<redacted>"))
            .field("body", &self.body.as_ref().map(Vec::len))
            .field(
                "headers",
                &self
                    .headers
                    .iter()
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>(),
            )
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    /// `Retry-After` header converted to milliseconds, when present.
    pub retry_after_ms: Option<u64>,
}

impl fmt::Debug for HttpResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpResponse")
            .field("status", &self.status)
            .field("body", &format_args!("<{} bytes>", self.body.len()))
            .field("retry_after_ms", &self.retry_after_ms)
            .finish()
    }
}

pub trait HttpTransport: Send + Sync {
    fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a>;

    /// Drops idle pooled connections so the next request reconnects. Shells
    /// call this when returning to the foreground, where the OS may have
    /// closed sockets while the process was suspended.
    fn reset_connections(&self) {}
}

/// Reqwest-backed transport with two clients: one for JSON API calls and one
/// for media transfers. Each pool can be rebuilt after a transport failure.
/// A third JSON client without redirects serves the reachability probe.
pub struct ReqwestTransport {
    json: RwLock<ClientSlot>,
    transfer: RwLock<ClientSlot>,
    probe: RwLock<ClientSlot>,
}

// Mobile cold handshakes to the relay have been observed at ~4s (DNS + TCP +
// TLS) and can stall past 10s when the network path is degraded; keep enough
// headroom that a single slow connect does not immediately surface as failure.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TCP_KEEPALIVE: Duration = Duration::from_secs(30);
const JSON_READ_TIMEOUT: Duration = Duration::from_secs(15);
const JSON_DEADLINE: Duration = Duration::from_secs(30);
const DOWNLOAD_DEADLINE: Duration = Duration::from_secs(300);
const UPLOAD_BASE_SECONDS: u64 = 60;
const UPLOAD_MAX_SECONDS: u64 = 600;
const UPLOAD_BYTES_PER_SECOND: u64 = 16 * 1024;
/// At most one pool rebuild per window, so a burst of failures cannot churn
/// clients faster than TCP can give up on the dead links.
const REBUILD_COOLDOWN: Duration = Duration::from_secs(5);

/// Uploads must outlast a slow tunnel: 60 s plus one second per 16 KiB of
/// ciphertext, clamped to ten minutes.
fn upload_deadline(ciphertext_bytes: u64) -> Duration {
    let seconds = UPLOAD_BASE_SECONDS
        .saturating_add(ciphertext_bytes / UPLOAD_BYTES_PER_SECOND)
        .min(UPLOAD_MAX_SECONDS);
    Duration::from_secs(seconds)
}

/// The whole-request deadline for a class; JSON ignores the body length.
fn request_deadline(class: RequestClass, body_bytes: usize) -> Duration {
    match class {
        RequestClass::Json => JSON_DEADLINE,
        RequestClass::Upload => upload_deadline(body_bytes as u64),
        RequestClass::Download => DOWNLOAD_DEADLINE,
    }
}

struct ClientSlot {
    client: reqwest::Client,
    generation: u64,
    last_rebuild: Option<Instant>,
}

impl ClientSlot {
    fn new(client: reqwest::Client) -> Self {
        Self {
            client,
            generation: 0,
            last_rebuild: None,
        }
    }
}

fn build_client(
    class: RequestClass,
    follow_redirects: bool,
) -> Result<reqwest::Client, TransportError> {
    let builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .tcp_keepalive(TCP_KEEPALIVE);
    let builder = if follow_redirects {
        builder
    } else {
        builder.redirect(reqwest::redirect::Policy::none())
    };
    let builder = match class {
        RequestClass::Json => builder
            .read_timeout(JSON_READ_TIMEOUT)
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(Duration::from_secs(60)),
        RequestClass::Upload | RequestClass::Download => builder.pool_max_idle_per_host(0),
    };
    builder.build().map_err(|error| {
        log_transport_error("client", &error);
        TransportError::Client
    })
}

/// Temporary diagnostics (2026-12-12): a reqwest failure collapses to NETWORK
/// at the messaging boundary, which hides the underlying TLS/platform-verifier
/// cause. Debug builds only; release prints nothing. The reqwest error's own
/// Display/Debug embed the URL, so only the classification flags and the
/// `source()` chain are logged, and every message goes through
/// [`redact_urls`] — never the URL, headers, bodies, or certificate contents.
fn log_transport_error(context: &str, error: &reqwest::Error) {
    #[cfg(not(debug_assertions))]
    {
        let _ = (context, error);
    }
    #[cfg(debug_assertions)]
    {
        keel_core::log::write(format_args!(
            "[keel-net-diag] {context}: timeout={} connect={} request={} body={} decode={} redirect={} status={} builder={}",
            error.is_timeout(),
            error.is_connect(),
            error.is_request(),
            error.is_body(),
            error.is_decode(),
            error.is_redirect(),
            error.is_status(),
            error.is_builder(),
        ));
        let mut cause = std::error::Error::source(error);
        let mut depth = 0u32;
        while let Some(source) = cause {
            depth += 1;
            let message = redact_urls(&source.to_string());
            if let Some(io) = source.downcast_ref::<std::io::Error>() {
                keel_core::log::write(format_args!(
                    "[keel-net-diag] {context} cause[{depth}] io kind={:?}: {message}",
                    io.kind()
                ));
            } else {
                keel_core::log::write(format_args!(
                    "[keel-net-diag] {context} cause[{depth}]: {message}"
                ));
            }
            cause = std::error::Error::source(source);
        }
    }
}

/// Replaces any `http://…` / `https://…` run up to whitespace or `)` with a
/// placeholder. Message text can be logged; URLs never are. Compiled in
/// release too so `cargo test --release` can exercise it.
#[cfg_attr(not(debug_assertions), allow(dead_code))]
fn redact_urls(text: &str) -> String {
    fn next_scheme(text: &str) -> Option<usize> {
        match (text.find("http://"), text.find("https://")) {
            (Some(http), Some(https)) => Some(http.min(https)),
            (http, https) => http.or(https),
        }
    }

    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = next_scheme(rest) {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let end = after
            .find(|c: char| c.is_whitespace() || c == ')')
            .unwrap_or(after.len());
        out.push_str("<redacted-url>");
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FailureFlags {
    connect: bool,
    timeout: bool,
    body: bool,
    decode: bool,
}

fn failure_flags(error: &reqwest::Error) -> FailureFlags {
    FailureFlags {
        connect: error.is_connect(),
        timeout: error.is_timeout(),
        body: error.is_body(),
        decode: error.is_decode(),
    }
}

/// Lower-cased Display text of every source, for Dns/Tls stage heuristics.
/// The top-level reqwest error is skipped: its text may carry the URL.
fn failure_chain_text(error: &reqwest::Error) -> String {
    let mut text = String::new();
    let mut cause = std::error::Error::source(error);
    while let Some(source) = cause {
        text.push_str(&source.to_string().to_ascii_lowercase());
        text.push('\n');
        cause = std::error::Error::source(source);
    }
    text
}

/// A connect failure never reached the server; anything else may have, so it
/// must not be reported as "never sent".
fn classify_request_failure(flags: FailureFlags, chain: &str) -> TransportError {
    if flags.connect {
        if flags.timeout {
            return TransportError::NotSent {
                stage: NotSentStage::ConnectTimeout,
            };
        }
        return TransportError::NotSent {
            stage: not_sent_stage(chain),
        };
    }
    if flags.timeout {
        return TransportError::Unanswered {
            kind: UnansweredKind::Timeout,
        };
    }
    if flags.body || flags.decode {
        return TransportError::Unanswered {
            kind: UnansweredKind::BrokenBody,
        };
    }
    TransportError::Unanswered {
        kind: UnansweredKind::Unknown,
    }
}

/// Uploads may be retried more than once: the mobile path can flap for tens of
/// seconds, and a connect timeout burns 15 s per attempt inside the upload
/// deadline.
const UPLOAD_MAX_TRANSPORT_RETRIES: u32 = 3;

/// Small pause before replaying an idempotent request on a fresh connection.
const TRANSPORT_RETRY_BACKOFF: Duration = Duration::from_millis(250);

/// How often retry backoff polls the abort gate so a closed gate stops the
/// wait promptly instead of sleeping out the whole interval.
const RETRY_GUARD_POLL_INTERVAL: Duration = Duration::from_millis(20);

fn transport_retry_limit(request: &HttpRequest) -> u32 {
    if !request.retry_transport_failure {
        return 0;
    }
    match request.class {
        RequestClass::Upload => UPLOAD_MAX_TRANSPORT_RETRIES,
        RequestClass::Json | RequestClass::Download => 1,
    }
}

/// Only transport-class failures may be retried on a rebuilt pool: a server
/// refusal or protocol fault is final and must not be replayed. A `NotSent`
/// failure is retried only for recoverable connect stages; TLS certificate,
/// permanent DNS, and unattributed connect failures fail closed.
fn should_retry_transport_failure(
    request: &HttpRequest,
    error: &TransportError,
    retries_done: u32,
) -> bool {
    if request.retry_guard.is_aborted() {
        return false;
    }
    retries_done < transport_retry_limit(request)
        && match error {
            TransportError::NotSent { stage } => {
                matches!(*stage, NotSentStage::Tcp | NotSentStage::ConnectTimeout)
            }
            TransportError::Unanswered { .. } => true,
            _ => false,
        }
}

async fn wait_for_retry_backoff(delay: Duration, guard: &RetryGuard) -> bool {
    let deadline = tokio::time::Instant::now() + delay;
    loop {
        if guard.is_aborted() {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return true;
        }
        let step = (deadline - now).min(RETRY_GUARD_POLL_INTERVAL);
        tokio::time::sleep(step).await;
    }
}

/// Stage attribution only; the error is already known to be a connect failure.
/// Unrecognised text falls back to `Unknown` rather than guessing `Tcp`.
fn not_sent_stage(chain: &str) -> NotSentStage {
    if chain.contains("dns error")
        || chain.contains("dns")
        || chain.contains("lookup")
        || chain.contains("resolve")
        || chain.contains("nodename")
    {
        NotSentStage::Dns
    } else if chain.contains("invalid peer certificate")
        || chain.contains("certificate")
        || chain.contains("tls")
        || chain.contains("handshake")
    {
        NotSentStage::Tls
    } else if chain.contains("tcp") || chain.contains("connection refused") {
        NotSentStage::Tcp
    } else {
        NotSentStage::Unknown
    }
}

impl ReqwestTransport {
    pub fn new() -> Result<Self, TransportError> {
        Ok(Self {
            json: RwLock::new(ClientSlot::new(build_client(RequestClass::Json, true)?)),
            transfer: RwLock::new(ClientSlot::new(build_client(RequestClass::Upload, true)?)),
            probe: RwLock::new(ClientSlot::new(build_client(RequestClass::Json, false)?)),
        })
    }

    fn slot(&self, class: RequestClass, follow_redirects: bool) -> &RwLock<ClientSlot> {
        // The probe is the only caller that turns redirects off; it is always a
        // JSON GET, so the probe slot is built from the JSON class.
        if !follow_redirects {
            debug_assert!(matches!(class, RequestClass::Json));
            return &self.probe;
        }
        match class {
            RequestClass::Json => &self.json,
            RequestClass::Upload | RequestClass::Download => &self.transfer,
        }
    }

    /// Clones the handle so no lock is held across an await.
    fn client(&self, class: RequestClass, follow_redirects: bool) -> reqwest::Client {
        self.slot(class, follow_redirects)
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .client
            .clone()
    }

    /// Rebuilds every client pool, discarding idle connections that may have
    /// died while the app was suspended. Unlike `after_failure`, this always
    /// runs and resets the rebuild cooldown so an immediate failure does not
    /// churn clients again.
    fn reset_pools(&self) {
        let now = Instant::now();
        for (slot, class, follow_redirects) in [
            (&self.json, RequestClass::Json, true),
            (&self.transfer, RequestClass::Upload, true),
            (&self.probe, RequestClass::Json, false),
        ] {
            let Ok(client) = build_client(class, follow_redirects) else {
                continue;
            };
            let mut slot = slot
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.client = client;
            slot.generation += 1;
            slot.last_rebuild = Some(now);
        }
    }

    /// A transport failure means pooled connections may be dead: rebuild that
    /// class's client. Server and protocol errors keep the pool. A rebuild that
    /// itself fails keeps the old client rather than dropping the transport.
    fn after_failure(
        &self,
        class: RequestClass,
        follow_redirects: bool,
        error: &TransportError,
        now: Instant,
    ) {
        if !matches!(
            error,
            TransportError::NotSent { .. } | TransportError::Unanswered { .. }
        ) {
            return;
        }
        let mut slot = self
            .slot(class, follow_redirects)
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(last) = slot.last_rebuild
            && now.duration_since(last) < REBUILD_COOLDOWN
        {
            return;
        }
        let Ok(client) = build_client(class, follow_redirects) else {
            return;
        };
        slot.client = client;
        slot.generation += 1;
        slot.last_rebuild = Some(now);
    }

    #[cfg(test)]
    fn generation(&self, class: RequestClass, follow_redirects: bool) -> u64 {
        self.slot(class, follow_redirects)
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .generation
    }

    async fn send_once(
        &self,
        request: &HttpRequest,
        timeout: Duration,
    ) -> Result<HttpResponse, (reqwest::Error, &'static str)> {
        let method = match request.method {
            HttpMethod::Get => reqwest::Method::GET,
            HttpMethod::Post => reqwest::Method::POST,
            HttpMethod::Delete => reqwest::Method::DELETE,
        };
        let mut builder = self
            .client(request.class, request.follow_redirects)
            .request(method, &request.url);
        if let Some(bearer) = &request.bearer {
            builder = builder.bearer_auth(bearer.as_str());
        }
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = &request.body {
            let content_type = request
                .content_type
                .as_deref()
                .unwrap_or("application/json");
            builder = builder
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(body.clone());
        }
        let response = builder
            .timeout(timeout)
            .send()
            .await
            .map_err(|error| (error, "send"))?;
        let status = response.status().as_u16();
        let retry_after_ms = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_retry_after);
        let body = response
            .bytes()
            .await
            .map_err(|error| (error, "body"))?
            .to_vec();
        Ok(HttpResponse {
            status,
            body,
            retry_after_ms,
        })
    }
}

async fn send_with_retries<'a, F>(
    request: &'a HttpRequest,
    mut attempt: F,
) -> Result<HttpResponse, TransportError>
where
    F: FnMut(Duration) -> HttpFuture<'a> + Send,
{
    let deadline = request.deadline.unwrap_or_else(|| {
        request_deadline(request.class, request.body.as_ref().map_or(0, Vec::len))
    });
    let started = Instant::now();
    let mut retries_done = 0u32;
    loop {
        if request.retry_guard.is_aborted() {
            return Err(TransportError::Offline);
        }
        let remaining = deadline
            .checked_sub(started.elapsed())
            .unwrap_or(Duration::ZERO);
        match attempt(remaining).await {
            Ok(response) => return Ok(response),
            Err(error) => {
                let remaining = deadline.saturating_sub(started.elapsed());
                if !should_retry_transport_failure(request, &error, retries_done)
                    || remaining <= TRANSPORT_RETRY_BACKOFF
                {
                    return Err(error);
                }
                if !wait_for_retry_backoff(TRANSPORT_RETRY_BACKOFF, &request.retry_guard).await
                    || request.retry_guard.is_aborted()
                {
                    return Err(error);
                }
                if deadline.saturating_sub(started.elapsed()).is_zero() {
                    return Err(error);
                }
                retries_done += 1;
                #[cfg(debug_assertions)]
                keel_core::log::write(format_args!(
                    "[keel-net-diag] retry after transport failure on fresh connection"
                ));
            }
        }
    }
}

impl HttpTransport for ReqwestTransport {
    fn reset_connections(&self) {
        self.reset_pools();
    }

    fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a> {
        Box::pin(async move {
            let request = &request;
            send_with_retries(request, move |remaining| {
                Box::pin(async move {
                    match self.send_once(request, remaining).await {
                        Ok(response) => Ok(response),
                        Err((error, context)) => {
                            log_transport_error(context, &error);
                            let error = classify_request_failure(
                                failure_flags(&error),
                                &failure_chain_text(&error),
                            );
                            self.after_failure(
                                request.class,
                                request.follow_redirects,
                                &error,
                                Instant::now(),
                            );
                            Err(error)
                        }
                    }
                })
            })
            .await
        })
    }
}

/// Contract: `Retry-After` is whole seconds.
fn parse_retry_after(text: &str) -> Option<u64> {
    text.trim()
        .parse::<u64>()
        .ok()
        .map(|seconds| seconds.saturating_mul(1_000))
}

/// Canned responses and a request log for tests and later stage tests.
pub struct MockHttp {
    responses: Mutex<VecDeque<MockReply>>,
    requests: Mutex<Vec<HttpRequest>>,
}

type Responder = Arc<dyn Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync>;

enum MockReply {
    Fixed(Result<HttpResponse, TransportError>),
    Dynamic(Responder),
}

impl MockHttp {
    pub fn new() -> Self {
        Self {
            responses: Mutex::new(VecDeque::new()),
            requests: Mutex::new(Vec::new()),
        }
    }

    pub fn push(&self, status: u16, body: Vec<u8>) {
        self.push_response(HttpResponse {
            status,
            body,
            retry_after_ms: None,
        });
    }

    pub fn push_response(&self, response: HttpResponse) {
        self.responses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_back(MockReply::Fixed(Ok(response)));
    }

    pub fn push_error(&self, error: TransportError) {
        self.responses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_back(MockReply::Fixed(Err(error)));
    }

    /// Answers using the request itself, e.g. echoing an id parsed from it.
    pub fn push_fn(&self, respond: impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static) {
        self.responses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_back(MockReply::Dynamic(Arc::new(move |request| {
                Ok(respond(request))
            })));
    }

    /// Requests seen so far, oldest first.
    pub fn requests(&self) -> Vec<HttpRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl Default for MockHttp {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpTransport for MockHttp {
    fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a> {
        Box::pin(async move {
            let recorded = request.clone();
            self.requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(request);
            match self
                .responses
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front()
            {
                Some(MockReply::Fixed(result)) => result,
                Some(MockReply::Dynamic(respond)) => respond(&recorded),
                None => Err(TransportError::Offline),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn retry_after_header_is_seconds() {
        assert_eq!(parse_retry_after("60"), Some(60_000));
        assert_eq!(parse_retry_after(" 5 "), Some(5_000));
        assert_eq!(parse_retry_after("junk"), None);
    }

    #[test]
    fn request_debug_never_prints_the_token() {
        let request = HttpRequest {
            method: HttpMethod::Get,
            url: "https://example.test/v1/requests".into(),
            bearer: Some(Zeroizing::new("super-secret-token".to_owned())),
            body: None,
            headers: vec![("X-Keel-To".into(), "kl1secret".into())],
            content_type: None,
            class: RequestClass::Json,
            deadline: None,
            follow_redirects: true,
            retry_transport_failure: false,
            retry_guard: RetryGuard::none(),
        };
        let debug = format!("{request:?}");
        assert!(!debug.contains("super-secret-token"));
        assert!(!debug.contains("kl1secret"));
        assert!(debug.contains("<redacted>"));
    }

    #[tokio::test]
    async fn mock_records_requests_and_returns_canned_responses() {
        let mock = MockHttp::new();
        mock.push(202, b"{}".to_vec());
        let response = mock
            .send(HttpRequest::new(
                HttpMethod::Post,
                "https://example.test/v1/messages".into(),
            ))
            .await
            .expect("response");
        assert_eq!(response.status, 202);
        assert_eq!(mock.requests().len(), 1);

        // An exhausted mock fails closed instead of hanging.
        assert_eq!(
            mock.send(HttpRequest::new(
                HttpMethod::Get,
                "https://example.test/v1/requests".into(),
            ))
            .await
            .unwrap_err(),
            TransportError::Offline
        );
    }

    fn flags(connect: bool, timeout: bool, body: bool, decode: bool) -> FailureFlags {
        FailureFlags {
            connect,
            timeout,
            body,
            decode,
        }
    }

    #[test]
    fn only_idempotent_transport_failures_are_retried_once() {
        let mut request = HttpRequest::new(HttpMethod::Get, "https://example.test/x".into());
        request.retry_transport_failure = true;
        let timeout = TransportError::Unanswered {
            kind: UnansweredKind::Timeout,
        };
        let connect_timeout = TransportError::NotSent {
            stage: NotSentStage::ConnectTimeout,
        };
        assert!(should_retry_transport_failure(&request, &timeout, 0));
        assert!(should_retry_transport_failure(
            &request,
            &connect_timeout,
            0
        ));
        assert!(!should_retry_transport_failure(&request, &timeout, 1));
        assert!(!should_retry_transport_failure(
            &request,
            &TransportError::server(503, None, None),
            0
        ));
        assert!(!should_retry_transport_failure(
            &request,
            &TransportError::Protocol,
            0
        ));

        request.retry_transport_failure = false;
        assert!(!should_retry_transport_failure(&request, &timeout, 0));

        let mut upload = HttpRequest::new(HttpMethod::Post, "https://example.test/v1/media".into());
        upload.class = RequestClass::Upload;
        upload.retry_transport_failure = true;
        assert!(should_retry_transport_failure(
            &upload,
            &connect_timeout,
            UPLOAD_MAX_TRANSPORT_RETRIES - 1
        ));
        assert!(!should_retry_transport_failure(
            &upload,
            &connect_timeout,
            UPLOAD_MAX_TRANSPORT_RETRIES
        ));
    }

    fn upload_request() -> HttpRequest {
        let mut request =
            HttpRequest::new(HttpMethod::Post, "https://example.test/v1/media".into());
        request.class = RequestClass::Upload;
        request.retry_transport_failure = true;
        request
    }

    #[test]
    fn only_recoverable_not_sent_stages_are_retried() {
        let upload = upload_request();
        for stage in [NotSentStage::Tcp, NotSentStage::ConnectTimeout] {
            assert!(
                should_retry_transport_failure(
                    &upload,
                    &TransportError::NotSent { stage },
                    0
                ),
                "{stage:?} is a recoverable connect stage"
            );
        }
        for stage in [
            NotSentStage::Dns,
            NotSentStage::Tls,
            NotSentStage::Unknown,
        ] {
            assert!(
                !should_retry_transport_failure(
                    &upload,
                    &TransportError::NotSent { stage },
                    0
                ),
                "{stage:?} must fail closed without replaying the body"
            );
        }
        assert!(should_retry_transport_failure(
            &upload,
            &TransportError::Unanswered {
                kind: UnansweredKind::Timeout
            },
            0
        ));
        assert!(should_retry_transport_failure(
            &upload,
            &TransportError::Unanswered {
                kind: UnansweredKind::BrokenBody
            },
            0
        ));
        assert!(!should_retry_transport_failure(
            &upload,
            &TransportError::server(503, None, None),
            0
        ));
        assert!(!should_retry_transport_failure(
            &upload,
            &TransportError::Protocol,
            0
        ));
    }

    #[tokio::test]
    async fn upload_retry_gates_stop_retries_after_cancel_network_or_background() {
        for gate in ["cancel", "network", "background"] {
            let closed = Arc::new(AtomicBool::new(false));
            let mut request = upload_request();
            let guard_closed = Arc::clone(&closed);
            request.retry_guard = RetryGuard::from_fn(move || guard_closed.load(Ordering::SeqCst));
            let attempts = Arc::new(AtomicUsize::new(0));
            let attempt_count = Arc::clone(&attempts);
            let close_in_attempt = Arc::clone(&closed);
            let started = Instant::now();
            let error = send_with_retries(&request, move |_remaining| {
                let attempt_count = Arc::clone(&attempt_count);
                let close_in_attempt = Arc::clone(&close_in_attempt);
                Box::pin(async move {
                    attempt_count.fetch_add(1, Ordering::SeqCst);
                    close_in_attempt.store(true, Ordering::SeqCst);
                    Err(TransportError::NotSent {
                        stage: NotSentStage::Tcp,
                    })
                })
            })
            .await
            .unwrap_err();
            assert_eq!(
                error,
                TransportError::NotSent {
                    stage: NotSentStage::Tcp
                },
                "{gate}"
            );
            assert_eq!(
                attempts.load(Ordering::SeqCst),
                1,
                "{gate} gate must stop before replaying the upload"
            );
            assert!(
                started.elapsed() < TRANSPORT_RETRY_BACKOFF,
                "{gate} gate must not sleep through backoff"
            );
        }
    }

    #[tokio::test]
    async fn retry_backoff_wait_stops_when_gate_closes() {
        let checks = Arc::new(AtomicUsize::new(0));
        let guard_checks = Arc::clone(&checks);
        let guard =
            RetryGuard::from_fn(move || guard_checks.fetch_add(1, Ordering::SeqCst) >= 1);
        let started = Instant::now();
        let completed = wait_for_retry_backoff(TRANSPORT_RETRY_BACKOFF, &guard).await;
        assert!(
            !completed,
            "closed gate must interrupt backoff instead of waiting it out"
        );
        assert!(
            started.elapsed() < TRANSPORT_RETRY_BACKOFF,
            "backoff abort must be prompt: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn aborted_upload_guard_skips_all_attempts() {
        let mut request = upload_request();
        request.retry_guard = RetryGuard::from_fn(|| true);
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempt_count = Arc::clone(&attempts);
        let error = send_with_retries(&request, move |_remaining| {
            let attempt_count = Arc::clone(&attempt_count);
            Box::pin(async move {
                attempt_count.fetch_add(1, Ordering::SeqCst);
                Ok(HttpResponse {
                    status: 200,
                    body: Vec::new(),
                    retry_after_ms: None,
                })
            })
        })
        .await
        .unwrap_err();
        assert_eq!(error, TransportError::Offline);
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn recoverable_upload_failures_retry_with_backoff() {
        let request = upload_request();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempt_count = Arc::clone(&attempts);
        let started = Instant::now();
        let response = send_with_retries(&request, move |_remaining| {
            let attempt_count = Arc::clone(&attempt_count);
            Box::pin(async move {
                let attempt = attempt_count.fetch_add(1, Ordering::SeqCst);
                match attempt {
                    0 => Err(TransportError::NotSent {
                        stage: NotSentStage::Tcp,
                    }),
                    1 => Err(TransportError::NotSent {
                        stage: NotSentStage::ConnectTimeout,
                    }),
                    _ => Ok(HttpResponse {
                        status: 200,
                        body: b"ok".to_vec(),
                        retry_after_ms: None,
                    }),
                }
            })
        })
        .await
        .expect("third attempt succeeds");
        assert_eq!(response.status, 200);
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        assert!(
            started.elapsed() >= Duration::from_millis(450),
            "two retries must each wait out the small backoff: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn upload_transport_retries_stop_at_the_limit() {
        let request = upload_request();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempt_count = Arc::clone(&attempts);
        let started = Instant::now();
        let error = send_with_retries(&request, move |_remaining| {
            let attempt_count = Arc::clone(&attempt_count);
            Box::pin(async move {
                attempt_count.fetch_add(1, Ordering::SeqCst);
                Err(TransportError::Unanswered {
                    kind: UnansweredKind::Timeout,
                })
            })
        })
        .await
        .unwrap_err();
        assert_eq!(
            error,
            TransportError::Unanswered {
                kind: UnansweredKind::Timeout
            }
        );
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            UPLOAD_MAX_TRANSPORT_RETRIES as usize + 1
        );
        assert!(
            started.elapsed() >= Duration::from_millis(700),
            "three retries must each wait out the small backoff: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn permanent_not_sent_failures_never_replay_the_upload() {
        for stage in [
            NotSentStage::Tls,
            NotSentStage::Dns,
            NotSentStage::Unknown,
        ] {
            let request = upload_request();
            let attempts = Arc::new(AtomicUsize::new(0));
            let attempt_count = Arc::clone(&attempts);
            let started = Instant::now();
            let error = send_with_retries(&request, move |_remaining| {
                let attempt_count = Arc::clone(&attempt_count);
                Box::pin(async move {
                    attempt_count.fetch_add(1, Ordering::SeqCst);
                    Err(TransportError::NotSent { stage })
                })
            })
            .await
            .unwrap_err();
            assert_eq!(error, TransportError::NotSent { stage });
            assert_eq!(
                attempts.load(Ordering::SeqCst),
                1,
                "{stage:?} must not be retried"
            );
            assert!(
                started.elapsed() < TRANSPORT_RETRY_BACKOFF,
                "{stage:?} must not enter retry backoff"
            );
        }
    }

    #[test]
    fn connect_timeout_is_never_sent() {
        assert_eq!(
            classify_request_failure(flags(true, true, false, false), ""),
            TransportError::NotSent {
                stage: NotSentStage::ConnectTimeout
            }
        );
    }

    #[test]
    fn read_timeout_is_unanswered() {
        assert_eq!(
            classify_request_failure(flags(false, true, false, false), ""),
            TransportError::Unanswered {
                kind: UnansweredKind::Timeout
            }
        );
    }

    #[test]
    fn connect_failure_without_timeout_is_never_sent() {
        assert_eq!(
            classify_request_failure(flags(true, false, false, false), "connection refused"),
            TransportError::NotSent {
                stage: NotSentStage::Tcp
            }
        );
    }

    #[test]
    fn unattributed_connect_failure_is_unknown() {
        assert_eq!(
            classify_request_failure(flags(true, false, false, false), "something odd"),
            TransportError::NotSent {
                stage: NotSentStage::Unknown
            }
        );
    }

    #[test]
    fn body_failure_is_unanswered_broken_body() {
        assert_eq!(
            classify_request_failure(flags(false, false, true, false), ""),
            TransportError::Unanswered {
                kind: UnansweredKind::BrokenBody
            }
        );
        assert_eq!(
            classify_request_failure(flags(false, false, false, true), ""),
            TransportError::Unanswered {
                kind: UnansweredKind::BrokenBody
            }
        );
    }

    #[test]
    fn unclassified_errors_never_claim_not_sent() {
        assert_eq!(
            classify_request_failure(flags(false, false, false, false), "mystery"),
            TransportError::Unanswered {
                kind: UnansweredKind::Unknown
            }
        );
    }

    #[test]
    fn dns_and_tls_text_heuristics() {
        assert_eq!(
            classify_request_failure(
                flags(true, false, false, false),
                "dns error: failed to lookup address information",
            ),
            TransportError::NotSent {
                stage: NotSentStage::Dns
            }
        );
        // Platform resolvers do not always name DNS: glibc says "nodename".
        assert_eq!(
            classify_request_failure(
                flags(true, false, false, false),
                "getaddrinfo: nodename nor servname provided, or not known",
            ),
            TransportError::NotSent {
                stage: NotSentStage::Dns
            }
        );
        assert_eq!(
            classify_request_failure(
                flags(true, false, false, false),
                "invalid peer certificate: bad encoding",
            ),
            TransportError::NotSent {
                stage: NotSentStage::Tls
            }
        );
    }

    #[test]
    fn redact_urls_strips_both_schemes() {
        assert_eq!(
            redact_urls("a http://one.test/x b https://two.test/y c"),
            "a <redacted-url> b <redacted-url> c"
        );
    }

    #[test]
    fn redact_urls_stops_at_a_right_paren() {
        assert_eq!(
            redact_urls("for url (https://keel-dev-api.dessage.org/v1/health) now"),
            "for url (<redacted-url>) now"
        );
    }

    #[test]
    fn redact_urls_keeps_plain_text() {
        assert_eq!(
            redact_urls("invalid peer certificate: NotValidForName"),
            "invalid peer certificate: NotValidForName"
        );
    }

    #[test]
    fn upload_deadline_scales_and_clamps() {
        assert_eq!(upload_deadline(0), Duration::from_secs(60));
        // 1.66 MiB of ciphertext: 106 s of transfer plus the 60 s base.
        assert_eq!(upload_deadline(1_740_441), Duration::from_secs(166));
        assert_eq!(upload_deadline(10 * 1024 * 1024), Duration::from_secs(600));
    }

    #[test]
    fn json_requests_use_the_json_deadline() {
        let request = HttpRequest::new(HttpMethod::Get, "https://example.test/x".into());
        assert_eq!(request.class, RequestClass::Json);
        assert_eq!(request.deadline, None);
        assert_eq!(
            request_deadline(RequestClass::Json, 5 * 1024 * 1024),
            Duration::from_secs(30)
        );
    }

    #[test]
    fn download_uses_the_transfer_cap() {
        assert_eq!(
            request_deadline(RequestClass::Download, 0),
            Duration::from_secs(300)
        );
    }

    #[test]
    fn pool_is_discarded_after_a_transport_failure() {
        let transport = ReqwestTransport::new().expect("client");
        let t0 = Instant::now();
        transport.after_failure(
            RequestClass::Json,
            true,
            &TransportError::NotSent {
                stage: NotSentStage::Tcp,
            },
            t0,
        );
        assert_eq!(transport.generation(RequestClass::Json, true), 1);
        // The transfer pool is independent.
        assert_eq!(transport.generation(RequestClass::Download, true), 0);
    }

    #[test]
    fn a_second_failure_inside_the_cooldown_keeps_one_rebuild() {
        let transport = ReqwestTransport::new().expect("client");
        let t0 = Instant::now();
        let failure = TransportError::Unanswered {
            kind: UnansweredKind::Timeout,
        };
        transport.after_failure(RequestClass::Upload, true, &failure, t0);
        transport.after_failure(
            RequestClass::Upload,
            true,
            &failure,
            t0 + Duration::from_secs(1),
        );
        assert_eq!(transport.generation(RequestClass::Upload, true), 1);
        transport.after_failure(
            RequestClass::Upload,
            true,
            &failure,
            t0 + Duration::from_secs(6),
        );
        assert_eq!(transport.generation(RequestClass::Upload, true), 2);
    }

    #[test]
    fn explicit_reset_discards_every_idle_pool() {
        let transport = ReqwestTransport::new().expect("client");
        transport.reset_connections();
        assert_eq!(transport.generation(RequestClass::Json, true), 1);
        assert_eq!(transport.generation(RequestClass::Upload, true), 1);
        assert_eq!(transport.generation(RequestClass::Json, false), 1);
    }

    #[test]
    fn server_errors_keep_the_pool() {
        let transport = ReqwestTransport::new().expect("client");
        let t0 = Instant::now();
        for error in [
            TransportError::server(503, None, None),
            TransportError::Protocol,
            TransportError::Client,
        ] {
            transport.after_failure(RequestClass::Json, true, &error, t0);
        }
        assert_eq!(transport.generation(RequestClass::Json, true), 0);
    }
}
