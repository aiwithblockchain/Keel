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

use super::error::TransportError;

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

impl ReqwestTransport {
    pub fn new() -> Result<Self, TransportError> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| TransportError::Client)?;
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
                if error.is_timeout() {
                    TransportError::Timeout
                } else {
                    TransportError::Offline
                }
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
                .map_err(|_| TransportError::Offline)?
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
}
