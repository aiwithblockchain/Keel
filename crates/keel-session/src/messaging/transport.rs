//! HTTP transport trait and its two implementations.
//!
//! Production uses [`ReqwestTransport`] (rustls); tests use [`MockHttp`] and
//! never touch the network. The trait returns a boxed future so the messaging
//! layer can hold `Arc<dyn HttpTransport>`.

use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
        }
    }
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("url", &self.url)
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
}

/// Reqwest-backed transport; one client per service, with a request timeout.
pub struct ReqwestTransport {
    client: reqwest::Client,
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
        eprintln!(
            "[keel-net-diag] {context}: timeout={} connect={} request={} body={} decode={} redirect={} status={} builder={}",
            error.is_timeout(),
            error.is_connect(),
            error.is_request(),
            error.is_body(),
            error.is_decode(),
            error.is_redirect(),
            error.is_status(),
            error.is_builder(),
        );
        let mut cause = std::error::Error::source(error);
        let mut depth = 0u32;
        while let Some(source) = cause {
            depth += 1;
            let message = redact_urls(&source.to_string());
            if let Some(io) = source.downcast_ref::<std::io::Error>() {
                eprintln!(
                    "[keel-net-diag] {context} cause[{depth}] io kind={:?}: {message}",
                    io.kind()
                );
            } else {
                eprintln!("[keel-net-diag] {context} cause[{depth}]: {message}");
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
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|error| {
                log_transport_error("client", &error);
                TransportError::Client
            })?;
        Ok(Self { client })
    }
}

impl HttpTransport for ReqwestTransport {
    fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a> {
        Box::pin(async move {
            let method = match request.method {
                HttpMethod::Get => reqwest::Method::GET,
                HttpMethod::Post => reqwest::Method::POST,
                HttpMethod::Delete => reqwest::Method::DELETE,
            };
            let mut builder = self.client.request(method, &request.url);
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
            let response = builder.send().await.map_err(|error| {
                log_transport_error("send", &error);
                classify_request_failure(failure_flags(&error), &failure_chain_text(&error))
            })?;
            let status = response.status().as_u16();
            let retry_after_ms = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_retry_after);
            let body = response
                .bytes()
                .await
                .map_err(|error| {
                    log_transport_error("body", &error);
                    classify_request_failure(failure_flags(&error), &failure_chain_text(&error))
                })?
                .to_vec();
            Ok(HttpResponse {
                status,
                body,
                retry_after_ms,
            })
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
            headers: vec![("X-Keel-To".into(), "keel1secret".into())],
            content_type: None,
        };
        let debug = format!("{request:?}");
        assert!(!debug.contains("super-secret-token"));
        assert!(!debug.contains("keel1secret"));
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
}
