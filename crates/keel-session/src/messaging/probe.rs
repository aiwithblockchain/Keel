//! Read-only reachability probe for the "cannot connect" UX.
//!
//! The probe answers one question only: can this device reach the configured
//! API host right now? It never touches the vault, the messaging database, the
//! network gate, the event sink, or the outbox. Any HTTP response (including
//! 4xx/5xx) proves reachability; only a transport-layer failure, timeout, DNS
//! error or TLS error reads as unreachable. The probe does not follow
//! redirects, so it never leaves the configured host.

use std::time::{Duration, Instant};

use keel_contracts::messaging::NetworkProbeResponse;

use super::http::url_join;
use super::transport::{HttpMethod, HttpRequest, HttpTransport, RequestClass, ReqwestTransport};

/// Whole-request deadline; the UX treats a timeout as unreachable. Cold
/// cellular handshakes to the relay can take several seconds, so leave headroom
/// instead of misreading a slow network as offline.
pub const PROBE_DEADLINE: Duration = Duration::from_secs(10);

/// Public read-only server probe. Kept outside `MessagingService` on purpose:
/// the caller may be locked or between logins, and the probe must not open a
/// database or consult the session.
pub async fn network_probe(base_url: &str) -> NetworkProbeResponse {
    let transport = match ReqwestTransport::new() {
        Ok(transport) => transport,
        Err(_) => {
            return NetworkProbeResponse {
                reachable: false,
                latency_ms: None,
            };
        }
    };
    probe_with(&transport, base_url).await
}

/// Injectable form used by the tests. The transport's base URL and TLS/proxy
/// configuration come from the same builder as the business JSON client; only
/// the redirect policy differs.
async fn probe_with(transport: &dyn HttpTransport, base_url: &str) -> NetworkProbeResponse {
    let started = Instant::now();
    let mut request = HttpRequest::new(HttpMethod::Get, url_join(base_url, "/v1/health"));
    request.class = RequestClass::Json;
    request.deadline = Some(PROBE_DEADLINE);
    request.follow_redirects = false;

    let reachable = transport.send(request).await.is_ok();
    let latency_ms = latency_ms(started);
    let response = NetworkProbeResponse {
        reachable,
        latency_ms,
    };
    // Diagnostics only; the URL, headers and body are never logged.
    #[cfg(debug_assertions)]
    keel_core::log::write(format_args!(
        "[keel-net-probe] reachable={} latency_ms={:?}",
        response.reachable, response.latency_ms
    ));
    response
}

/// Latency is a debug diagnostic only; release builds never expose it.
#[cfg(debug_assertions)]
fn latency_ms(started: Instant) -> Option<u64> {
    Some(started.elapsed().as_millis() as u64)
}

#[cfg(not(debug_assertions))]
fn latency_ms(_started: Instant) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::error::{NotSentStage, TransportError, UnansweredKind};

    #[test]
    fn deadline_leaves_room_for_slow_cellular_cold_handshakes() {
        assert!(
            PROBE_DEADLINE >= Duration::from_secs(10),
            "a 5s deadline misreads slow cellular cold handshakes as unreachable"
        );
    }

    #[tokio::test]
    async fn any_http_status_counts_as_reachable() {
        for status in [200, 204, 301, 400, 404, 405, 500, 503] {
            let mock = MockTransport::new(Ok(status));
            let response = probe_with(&mock, "https://api.test").await;
            assert!(response.reachable, "status {status}");
            assert_eq!(
                response.latency_ms.is_some(),
                cfg!(debug_assertions),
                "status {status}"
            );

            let request = mock.last_request();
            assert_eq!(request.method, HttpMethod::Get);
            assert_eq!(request.url, "https://api.test/v1/health");
            assert_eq!(request.class, RequestClass::Json);
            assert_eq!(request.deadline, Some(PROBE_DEADLINE));
            assert!(!request.follow_redirects);
            assert!(request.bearer.is_none());
            assert!(request.body.is_none());
            assert!(request.headers.is_empty());
        }
    }

    #[tokio::test]
    async fn transport_failures_are_unreachable() {
        for error in [
            TransportError::NotSent {
                stage: NotSentStage::Dns,
            },
            TransportError::NotSent {
                stage: NotSentStage::Tls,
            },
            TransportError::Unanswered {
                kind: UnansweredKind::Timeout,
            },
            TransportError::Offline,
        ] {
            let mock = MockTransport::new(Err(error));
            let response = probe_with(&mock, "https://api.test").await;
            assert!(!response.reachable);
            assert_eq!(response.latency_ms.is_some(), cfg!(debug_assertions));
        }
    }

    #[tokio::test]
    async fn a_trailing_slash_does_not_double_the_separator() {
        let mock = MockTransport::new(Ok(200));
        let _ = probe_with(&mock, "https://api.test/").await;
        assert_eq!(mock.last_request().url, "https://api.test/v1/health");
    }

    use std::sync::Mutex;

    struct MockTransport {
        reply: Mutex<Option<Result<u16, TransportError>>>,
        requests: Mutex<Vec<HttpRequest>>,
    }

    impl MockTransport {
        fn new(reply: Result<u16, TransportError>) -> Self {
            Self {
                reply: Mutex::new(Some(reply)),
                requests: Mutex::new(Vec::new()),
            }
        }

        fn last_request(&self) -> HttpRequest {
            self.requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .last()
                .cloned()
                .expect("probe request")
        }
    }

    impl HttpTransport for MockTransport {
        fn send<'a>(&'a self, request: HttpRequest) -> super::super::transport::HttpFuture<'a> {
            Box::pin(async move {
                self.requests
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(request);
                match self
                    .reply
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take()
                    .expect("single reply")
                {
                    Ok(status) => Ok(super::super::transport::HttpResponse {
                        status,
                        body: Vec::new(),
                        retry_after_ms: None,
                    }),
                    Err(error) => Err(error),
                }
            })
        }
    }
}
