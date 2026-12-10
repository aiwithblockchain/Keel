//! WebSocket connection abstraction, the tungstenite implementation, and a
//! scripted mock used by the supervisor tests.

use std::future::Future;
use std::pin::Pin;

use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Utf8Bytes;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::super::error::TransportError;

pub type WsFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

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
            let (stream, _response) = tokio_tungstenite::connect_async(url)
                .await
                .map_err(|_| TransportError::Offline)?;
            Ok(Box::new(TungsteniteConnection { stream }) as Box<dyn WsConnection>)
        })
    }
}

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
        events: Mutex<VecDeque<WsEvent>>,
        sent: Mutex<Vec<String>>,
        closed: Mutex<Vec<u16>>,
    }

    impl MockWs {
        pub fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(VecDeque::new()),
                sent: Mutex::new(Vec::new()),
                closed: Mutex::new(Vec::new()),
            })
        }

        pub fn queue(&self, event: WsEvent) {
            self.events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push_back(event);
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
            let event = self
                .0
                .events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front()
                .or(Some(WsEvent::Closed {
                    code: 1000,
                    reason: "script exhausted".into(),
                }));
            Box::pin(async move { event })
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
    }

    impl WsConnector for MockWsConnector {
        fn connect<'a>(
            &'a self,
            _url: String,
        ) -> WsFuture<'a, Result<Box<dyn WsConnection>, TransportError>> {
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
