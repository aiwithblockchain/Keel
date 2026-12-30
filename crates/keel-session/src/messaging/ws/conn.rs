//! WebSocket connection abstraction, the tungstenite implementation, and a
//! scripted mock used by the supervisor tests.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Utf8Bytes;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::super::error::TransportError;

pub type WsFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Whole-connect budget (DNS + TCP + TLS + upgrade). Keeps a stalled cellular
/// path from hanging the supervisor for long before it can retry.
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// DNS must not consume the whole budget and starve the TCP attempts. A DNS
/// lookup that succeeds within 3 s leaves at least 7 s of the 10 s total for
/// racing TCP/TLS/upgrade attempts; a DNS timeout fails fast at 3 s.
const WS_DNS_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WsEvent {
    Text(String),
    Closed {
        code: u16,
        reason: String,
    },
    /// Ping, pong, or binary traffic; the protocol never uses binary.
    Ignored,
}

pub trait WsConnection: Send {
    fn send_text<'a>(&'a mut self, text: String) -> WsFuture<'a, Result<(), TransportError>>;
    /// `None` means the stream ended without a close frame.
    fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>>;
    fn close<'a>(&'a mut self, code: u16) -> WsFuture<'a, ()>;
}

pub trait WsConnector: Send + Sync {
    fn connect<'a>(
        &'a self,
        url: String,
    ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>>;
}

/// Production connector; TLS uses the workspace rustls stack.
#[derive(Default)]
pub struct TungsteniteConnector;

impl TungsteniteConnector {
    pub fn new() -> Self {
        Self
    }
}

impl WsConnector for TungsteniteConnector {
    fn connect<'a>(
        &'a self,
        url: String,
    ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
        Box::pin(async move {
            let started = Instant::now();
            match with_connect_timeout(WS_CONNECT_TIMEOUT, connect_ws(url)).await {
                Ok(stream) => {
                    log_ws_connect("ok", started);
                    Ok(Box::new(TungsteniteConnection { stream }) as Box<dyn WsConnection>)
                }
                Err(stage) => {
                    log_ws_connect(stage, started);
                    Err(TransportError::Offline)
                }
            }
        })
    }
}

async fn with_connect_timeout<F, T>(budget: Duration, future: F) -> Result<T, &'static str>
where
    F: Future<Output = Result<T, &'static str>>,
{
    tokio::time::timeout(budget, future)
        .await
        .map_err(|_| "timeout")?
}

/// Resolves and connects with a bounded budget: the platform resolver may
/// stall during a network-path change, and racing the full TCP+TLS+upgrade
/// handshake for every resolved address keeps one slow address from spending
/// the whole budget while another is healthy.
async fn connect_ws(
    url: String,
) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, &'static str> {
    let request = url.into_client_request().map_err(|_| "url")?;
    let uri = request.uri();
    let host = uri.host().ok_or("url")?.to_owned();
    let port = uri
        .port_u16()
        .or_else(|| match uri.scheme_str() {
            Some("wss") => Some(443),
            Some("ws") => Some(80),
            _ => None,
        })
        .ok_or("url")?;
    let addrs: Vec<SocketAddr> = tokio::time::timeout(
        WS_DNS_TIMEOUT,
        tokio::net::lookup_host((host.as_str(), port)),
    )
    .await
    .map_err(|_| "dns_timeout")?
    .map_err(|_| "dns")?
    .collect();
    connect_any_handshake(request, addrs).await
}

async fn connect_any_handshake(
    request: Request,
    addrs: Vec<SocketAddr>,
) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, &'static str> {
    if addrs.is_empty() {
        return Err("dns_empty");
    }
    let mut attempts = FuturesUnordered::new();
    for addr in addrs {
        let request = request.clone();
        attempts.push(async move {
            let stream = TcpStream::connect(addr).await.map_err(|_| "tcp")?;
            let _ = stream.set_nodelay(true);
            let (stream, _response) =
                tokio_tungstenite::client_async_tls_with_config(request, stream, None, None)
                    .await
                    .map_err(|_| "handshake")?;
            Ok::<_, &'static str>(stream)
        });
    }
    let mut last_error = "tcp";
    while let Some(result) = attempts.next().await {
        match result {
            Ok(stream) => return Ok(stream),
            Err(stage) => last_error = stage,
        }
    }
    Err(last_error)
}

#[cfg(debug_assertions)]
fn log_ws_connect(stage: &str, started: Instant) {
    keel_core::log::write(format_args!(
        "[keel-net-diag] ws connect: stage={stage} elapsed_ms={}",
        started.elapsed().as_millis()
    ));
}

#[cfg(not(debug_assertions))]
fn log_ws_connect(_stage: &str, _started: Instant) {}

struct TungsteniteConnection {
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl WsConnection for TungsteniteConnection {
    fn send_text<'a>(&'a mut self, text: String) -> WsFuture<'a, Result<(), TransportError>> {
        Box::pin(async move {
            use futures_util::SinkExt;
            self.stream
                .send(tokio_tungstenite::tungstenite::Message::Text(text.into()))
                .await
                .map_err(|_| TransportError::Offline)
        })
    }

    fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>> {
        Box::pin(async move {
            use futures_util::StreamExt;
            match self.stream.next().await {
                Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                    Some(WsEvent::Text(text.to_string()))
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(frame))) => {
                    let (code, reason) = frame.map_or((1000, String::new()), |frame| {
                        (u16::from(frame.code), frame.reason.to_string())
                    });
                    Some(WsEvent::Closed { code, reason })
                }
                Some(Ok(_)) => Some(WsEvent::Ignored),
                Some(Err(_)) | None => None,
            }
        })
    }

    fn close<'a>(&'a mut self, code: u16) -> WsFuture<'a, ()> {
        Box::pin(async move {
            use futures_util::SinkExt;
            let frame = CloseFrame {
                code: CloseCode::from(code),
                reason: Utf8Bytes::from_static(""),
            };
            let _ = self
                .stream
                .send(tokio_tungstenite::tungstenite::Message::Close(Some(frame)))
                .await;
            let _ = self.stream.close(None).await;
        })
    }
}

#[cfg(test)]
pub use mock::{MockWs, MockWsConnector};

#[cfg(test)]
mod mock {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use super::*;

    /// Scripted server side of one connection.
    pub struct MockWs {
        events: Mutex<VecDeque<Scheduled>>,
        sent: Mutex<Vec<String>>,
        closed: Mutex<Vec<u16>>,
        hold: Mutex<bool>,
    }

    /// An event that only surfaces once its (tokio) time arrives. Lets a test
    /// keep a connection open and quiet, then answer a later request.
    #[derive(Clone)]
    struct Scheduled {
        at: tokio::time::Instant,
        event: WsEvent,
    }

    impl MockWs {
        pub fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(VecDeque::new()),
                sent: Mutex::new(Vec::new()),
                closed: Mutex::new(Vec::new()),
                hold: Mutex::new(false),
            })
        }

        pub fn queue(&self, event: WsEvent) {
            self.queue_after(std::time::Duration::ZERO, event);
        }

        pub fn queue_after(&self, delay: std::time::Duration, event: WsEvent) {
            self.events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push_back(Scheduled {
                    at: tokio::time::Instant::now() + delay,
                    event,
                });
        }

        /// Once the queue drains, keep the connection open instead of closing
        /// with 1000; used by idle-timer tests.
        pub fn hold_open(&self) {
            *self
                .hold
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        }

        pub fn queue_json(&self, value: &serde_json::Value) {
            self.queue(WsEvent::Text(value.to_string()));
        }

        pub fn queue_close(&self, code: u16) {
            self.queue(WsEvent::Closed {
                code,
                reason: String::new(),
            });
        }

        pub fn sent(&self) -> Vec<String> {
            self.sent
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }

        pub fn closed(&self) -> Vec<u16> {
            self.closed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    struct MockWsHandle(Arc<MockWs>);

    impl WsConnection for MockWsHandle {
        fn send_text<'a>(&'a mut self, text: String) -> WsFuture<'a, Result<(), TransportError>> {
            self.0
                .sent
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(text);
            Box::pin(async { Ok(()) })
        }

        fn recv<'a>(&'a mut self) -> WsFuture<'a, Option<WsEvent>> {
            Box::pin(async move {
                loop {
                    let head = self
                        .0
                        .events
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .front()
                        .cloned();
                    match head {
                        Some(scheduled) => {
                            let now = tokio::time::Instant::now();
                            if now < scheduled.at {
                                tokio::time::sleep_until(scheduled.at).await;
                                continue;
                            }
                            return self
                                .0
                                .events
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .pop_front()
                                .map(|scheduled| scheduled.event);
                        }
                        None => {
                            let hold = *self
                                .0
                                .hold
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            if hold {
                                return std::future::pending::<Option<WsEvent>>().await;
                            }
                            return Some(WsEvent::Closed {
                                code: 1000,
                                reason: "script exhausted".into(),
                            });
                        }
                    }
                }
            })
        }

        fn close<'a>(&'a mut self, code: u16) -> WsFuture<'a, ()> {
            self.0
                .closed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(code);
            Box::pin(async {})
        }
    }

    /// Hands out one scripted connection per `connect`, in order.
    #[derive(Default)]
    pub struct MockWsConnector {
        scripts: Mutex<VecDeque<Arc<MockWs>>>,
        connects: std::sync::atomic::AtomicUsize,
    }

    impl MockWsConnector {
        pub fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        pub fn push(&self, script: Arc<MockWs>) {
            self.scripts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push_back(script);
        }

        pub fn connects(&self) -> usize {
            self.connects.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl WsConnector for MockWsConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
            self.connects
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let script = self
                .scripts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front();
            Box::pin(async move {
                script
                    .map(|script| Box::new(MockWsHandle(script)) as Box<dyn WsConnection>)
                    .ok_or(TransportError::Offline)
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_request() -> Request {
        "ws://127.0.0.1/".into_client_request().expect("request")
    }

    #[tokio::test]
    async fn connect_any_handshake_ignores_an_address_stuck_mid_handshake() {
        let healthy = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind healthy");
        let healthy_addr = healthy.local_addr().expect("healthy addr");
        tokio::spawn(async move {
            let (stream, _) = healthy.accept().await.expect("accept healthy");
            let _server = tokio_tungstenite::accept_async(stream)
                .await
                .expect("server handshake");
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stalled");
        let stalled_addr = stalled.local_addr().expect("stalled addr");
        tokio::spawn(async move {
            let (_stream, _) = stalled.accept().await.expect("accept stalled");
            std::future::pending::<()>().await;
        });

        let stream = tokio::time::timeout(
            Duration::from_secs(2),
            connect_any_handshake(test_request(), vec![stalled_addr, healthy_addr]),
        )
        .await
        .expect("the healthy address must win without waiting on the stalled handshake")
        .expect("connect");
        drop(stream);
    }

    #[tokio::test]
    async fn connect_any_handshake_fails_when_no_address_resolved() {
        assert!(
            connect_any_handshake(test_request(), Vec::new())
                .await
                .is_err()
        );
    }

    #[test]
    fn ws_connect_budget_leaves_handshake_room_after_dns_timeout() {
        assert!(
            WS_DNS_TIMEOUT <= Duration::from_secs(3),
            "DNS sub-timeout must stay at or below 3 s"
        );
        let handshake_budget = WS_CONNECT_TIMEOUT.saturating_sub(WS_DNS_TIMEOUT);
        assert!(
            handshake_budget >= Duration::from_secs(7),
            "DNS timeout must leave at least 7 s for TCP/TLS/upgrade, got {handshake_budget:?}"
        );
        assert!(
            WS_CONNECT_TIMEOUT <= Duration::from_secs(12),
            "whole-connect budget must remain bounded"
        );
    }

    #[tokio::test]
    async fn ws_connect_total_budget_still_times_out_a_stalled_connect() {
        let started = Instant::now();
        let stalled = std::future::pending::<Result<(), &'static str>>();
        let error = tokio::time::timeout(
            Duration::from_secs(2),
            with_connect_timeout(Duration::from_millis(100), stalled),
        )
        .await
        .expect("stalled connect must not hang the test");
        assert_eq!(error, Err("timeout"));
        assert!(
            started.elapsed() >= Duration::from_millis(70),
            "the total connect budget must wait for its deadline: {:?}",
            started.elapsed()
        );
    }
}
