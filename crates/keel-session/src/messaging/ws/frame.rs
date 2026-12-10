//! Frame encoding and validation over `keel_contracts::ws`.
//!
//! The contract owns the wire shapes; this module only serializes client
//! frames, parses server frames, and enforces the protocol version.

use keel_contracts::ws::{WS_PROTOCOL_VERSION, WsClientFrame, WsServerFrame};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    /// Malformed JSON, unknown frame type, or a missing field.
    Invalid,
    /// A frame whose `v` is not [`WS_PROTOCOL_VERSION`].
    Version(u8),
    /// A plaintext `ws://` base that is not a local dev address.
    InsecureBase,
}

pub fn encode_client(frame: &WsClientFrame) -> Result<String, FrameError> {
    serde_json::to_string(frame).map_err(|_| FrameError::Invalid)
}

pub fn parse_server(bytes: &[u8]) -> Result<WsServerFrame, FrameError> {
    let frame: WsServerFrame = serde_json::from_slice(bytes).map_err(|_| FrameError::Invalid)?;
    let version = match &frame {
        WsServerFrame::AuthOk { v, .. }
        | WsServerFrame::Message { v, .. }
        | WsServerFrame::Receipt { v, .. }
        | WsServerFrame::Request { v, .. }
        | WsServerFrame::Relation { v, .. }
        | WsServerFrame::Error { v, .. }
        | WsServerFrame::ResumeDone { v, .. }
        | WsServerFrame::Pong { v, .. } => *v,
    };
    if version != WS_PROTOCOL_VERSION {
        return Err(FrameError::Version(version));
    }
    Ok(frame)
}

/// `https://host` → `wss://host/v1/ws`. Plain `ws://` is only allowed for
/// local dev bases (`localhost`, `127.0.0.0/8`, `[::1]`); every other host
/// must use TLS (contract §9).
pub fn websocket_url(base_url: &str) -> Result<String, FrameError> {
    let trimmed = base_url.trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        Ok(format!("wss://{rest}/v1/ws"))
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        if is_local_host(rest) {
            Ok(format!("ws://{rest}/v1/ws"))
        } else {
            Err(FrameError::InsecureBase)
        }
    } else {
        Ok(format!("{trimmed}/v1/ws"))
    }
}

fn is_local_host(authority: &str) -> bool {
    let authority = authority.split('/').next().unwrap_or_default();
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or_default()
    };
    host == "localhost" || host == "::1" || host.starts_with("127.")
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn vectors() -> Vec<Value> {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../docs/contract/vectors/ws-frames.json"
        ));
        let doc: Value = serde_json::from_str(raw).expect("vectors json");
        doc["frames"].as_array().expect("frames").clone()
    }

    #[test]
    fn every_contract_vector_round_trips_through_the_frame_codec() {
        let mut client = 0;
        let mut server = 0;
        for entry in vectors() {
            let expected = &entry["frame"];
            match entry["direction"].as_str().expect("direction") {
                "client" => {
                    let frame: WsClientFrame =
                        serde_json::from_value(expected.clone()).expect("client frame");
                    let text = encode_client(&frame).expect("encode");
                    let value: Value = serde_json::from_str(&text).expect("json");
                    assert_eq!(&value, expected, "client vector {}", entry["name"]);
                    client += 1;
                }
                "server" => {
                    let bytes = serde_json::to_vec(expected).expect("bytes");
                    let frame = parse_server(&bytes).expect("parse");
                    assert_eq!(
                        serde_json::to_value(&frame).expect("value"),
                        *expected,
                        "server vector {}",
                        entry["name"]
                    );
                    server += 1;
                }
                other => panic!("unknown direction {other}"),
            }
        }
        assert_eq!(client + server, 12);
    }

    #[test]
    fn a_foreign_protocol_version_is_rejected() {
        let bytes = br#"{"type":"pong","v":2,"data":{}}"#;
        assert_eq!(parse_server(bytes), Err(FrameError::Version(2)));
    }

    #[test]
    fn unknown_types_and_malformed_json_are_invalid() {
        assert_eq!(
            parse_server(br#"{"type":"auth_ok","v":1}"#),
            Err(FrameError::Invalid)
        );
        assert_eq!(
            parse_server(br#"{"type":"future_frame","v":1,"data":{}}"#),
            Err(FrameError::Invalid)
        );
        assert_eq!(parse_server(b"not json"), Err(FrameError::Invalid));
    }

    #[test]
    fn websocket_url_switches_scheme_and_rejects_plaintext_remote_hosts() {
        assert_eq!(
            websocket_url("https://api.test"),
            Ok("wss://api.test/v1/ws".into())
        );
        assert_eq!(
            websocket_url("https://api.test/"),
            Ok("wss://api.test/v1/ws".into())
        );
        assert_eq!(
            websocket_url("http://127.0.0.1:8787"),
            Ok("ws://127.0.0.1:8787/v1/ws".into())
        );
        assert_eq!(
            websocket_url("http://localhost:8787"),
            Ok("ws://localhost:8787/v1/ws".into())
        );
        assert_eq!(
            websocket_url("http://[::1]:8787"),
            Ok("ws://[::1]:8787/v1/ws".into())
        );
        assert_eq!(
            websocket_url("http://api.test"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("wss://edge.test"),
            Ok("wss://edge.test/v1/ws".into())
        );
    }
}
