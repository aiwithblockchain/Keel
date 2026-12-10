//! Frame encoding and validation over `keel_contracts::ws`.
//!
//! The contract owns the wire shapes; this module only serializes client
//! frames, parses server frames, and enforces the protocol version.

use std::net::{Ipv4Addr, Ipv6Addr};

use keel_contracts::ws::{WS_PROTOCOL_VERSION, WsClientFrame, WsServerFrame};
use tokio_tungstenite::tungstenite::http::Uri;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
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

/// Validates a server base URL. `https://` and `wss://` are always accepted;
/// plaintext `http://` only for a loopback dev host when `allow_loopback_http`
/// is set. Any other scheme fails closed (contract §9). The base may carry a
/// path prefix but no query or fragment. Returns the base with trailing
/// slashes removed.
///
/// Public so platform shells can reuse the same check instead of keeping a
/// divergent copy of it.
pub fn validate_base_url(base_url: &str, allow_loopback_http: bool) -> Result<&str, FrameError> {
    let base = base_url.trim_end_matches('/');
    if base.contains('?') || base.contains('#') {
        return Err(FrameError::InsecureBase);
    }
    let (scheme, rest) = base.split_once("://").ok_or(FrameError::InsecureBase)?;
    let (authority, _) = split_authority(rest);
    if scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("wss") {
        if !validate_authority(authority) {
            return Err(FrameError::InsecureBase);
        }
        return Ok(base);
    }
    if scheme.eq_ignore_ascii_case("http")
        && allow_loopback_http
        && loopback_authority(authority).is_some()
    {
        return Ok(base);
    }
    Err(FrameError::InsecureBase)
}

/// The HTTP form of a validated base: a `wss://` base becomes `https://` so a
/// single base serves both transports. Also requires a URL-shaped authority,
/// since a bare IPv6 literal cannot be fetched over HTTP. Public so platform
/// shells can validate and normalize with the same rules.
pub fn http_base_url(base_url: &str, allow_loopback_http: bool) -> Result<String, FrameError> {
    let base = validate_base_url(base_url, allow_loopback_http)?;
    let (scheme, rest) = base.split_once("://").ok_or(FrameError::InsecureBase)?;
    if !validate_authority(split_authority(rest).0) {
        return Err(FrameError::InsecureBase);
    }
    let out = if scheme.eq_ignore_ascii_case("wss") {
        format!("https://{rest}")
    } else {
        base.to_owned()
    };
    out.parse::<Uri>().map_err(|_| FrameError::InsecureBase)?;
    Ok(out)
}

/// `https://host` → `wss://host/v1/ws`; `wss://` bases pass through; plaintext
/// `http://` is only allowed for loopback dev hosts. A bare `::1` host is
/// rewritten to `[::1]`, because the unbracketed form is not a valid URL.
pub(crate) fn websocket_url(base_url: &str) -> Result<String, FrameError> {
    let base = validate_base_url(base_url, true)?;
    let (scheme, rest) = base.split_once("://").ok_or(FrameError::InsecureBase)?;
    let (authority, path) = split_authority(rest);
    let (scheme, authority) =
        if scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("wss") {
            ("wss", authority.to_owned())
        } else {
            // `validate_base_url` only lets plaintext through for loopback.
            let authority = loopback_authority(authority).ok_or(FrameError::InsecureBase)?;
            ("ws", authority)
        };
    let path = if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    };
    let out = format!("{scheme}://{authority}{path}/v1/ws");
    // The connector parses this URL itself; an address it rejects would be
    // retried forever, so refuse it here instead.
    out.parse::<Uri>().map_err(|_| FrameError::InsecureBase)?;
    Ok(out)
}

fn split_authority(rest: &str) -> (&str, &str) {
    match rest.split_once('/') {
        Some((authority, path)) => (authority, path),
        None => (rest, ""),
    }
}

/// Structural check for a `host[:port]` or `[v6][:port]` authority used on the
/// TLS paths: no userinfo, no whitespace or control bytes, no bare IPv6, and a
/// port that fits `u16`.
fn validate_authority(authority: &str) -> bool {
    if authority.is_empty()
        || authority
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte == b' ')
        || authority.contains('@')
    {
        return false;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let Some((host, tail)) = rest.split_once(']') else {
            return false;
        };
        if host.parse::<Ipv6Addr>().is_err() {
            return false;
        }
        return tail.is_empty() || tail.strip_prefix(':').is_some_and(is_port);
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    // Split at the first colon, so a bare IPv6 literal leaves an empty host.
    if host.is_empty() {
        return false;
    }
    port.is_none_or(is_port)
}

/// Returns the authority in URL form when it is a loopback dev host, rewriting
/// a bare `::1` into `[::1]`; `None` for every other host.
fn loopback_authority(authority: &str) -> Option<String> {
    // Userinfo is never part of a local dev base, and a spoofed prefix like
    // `127.0.0.1:8787@evil.com` would otherwise hide the real host.
    if authority.contains('@') {
        return None;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        if !tail.is_empty() && !tail.strip_prefix(':').is_some_and(is_port) {
            return None;
        }
        return host
            .parse::<Ipv6Addr>()
            .ok()
            .filter(Ipv6Addr::is_loopback)
            .map(|_| authority.to_owned());
    }
    // Unbracketed IPv6: only the loopback shorthand, with an optional port.
    if authority == "::1" {
        return Some("[::1]".to_owned());
    }
    if let Some(port) = authority.strip_prefix("::1:") {
        return is_port(port).then(|| format!("[::1]:{port}"));
    }
    // Everything else is `host` or `host:port`; anything that does not parse
    // as a loopback IPv4 literal (including `127.0.0.1.evil.com`) is rejected.
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    if let Some(port) = port
        && !is_port(port)
    {
        return None;
    }
    if let Ok(address) = host.parse::<Ipv4Addr>() {
        return address.is_loopback().then(|| authority.to_owned());
    }
    (host == "localhost").then(|| authority.to_owned())
}

fn is_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|port| port != 0)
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

    /// Every accepted URL must survive the parse the WS connector performs,
    /// or the supervisor would retry an unusable address forever.
    fn ok(url: &str) -> String {
        use tokio_tungstenite::tungstenite::client::uri_mode;

        let out = websocket_url(url).unwrap_or_else(|error| panic!("{url}: {error:?}"));
        let uri: Uri = out
            .parse()
            .unwrap_or_else(|error| panic!("unparseable {out}: {error}"));
        assert!(uri.host().is_some(), "missing host in {out}");
        assert!(uri_mode(&uri).is_ok(), "not a ws URL: {out}");
        out
    }

    #[test]
    fn websocket_url_switches_scheme_and_rejects_plaintext_remote_hosts() {
        assert_eq!(ok("https://api.test"), "wss://api.test/v1/ws");
        assert_eq!(ok("https://api.test/"), "wss://api.test/v1/ws");
        assert_eq!(ok("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/v1/ws");
        assert_eq!(ok("Http://127.0.0.1:8787"), "ws://127.0.0.1:8787/v1/ws");
        assert_eq!(ok("http://localhost:8787"), "ws://localhost:8787/v1/ws");
        assert_eq!(ok("http://[::1]:8787"), "ws://[::1]:8787/v1/ws");
        assert_eq!(ok("http://[::1]"), "ws://[::1]/v1/ws");
        // A bare IPv6 loopback must come out bracketed or the URL is invalid.
        assert_eq!(ok("http://::1:8787"), "ws://[::1]:8787/v1/ws");
        assert_eq!(ok("http://::1"), "ws://[::1]/v1/ws");
        assert_eq!(ok("wss://edge.test"), "wss://edge.test/v1/ws");
        assert_eq!(ok("HTTPS://api.test"), "wss://api.test/v1/ws");
        assert_eq!(
            websocket_url("http://api.test"),
            Err(FrameError::InsecureBase)
        );
    }

    #[test]
    fn websocket_url_keeps_the_path_and_picks_transport_by_scheme() {
        use tokio_tungstenite::tungstenite::client::uri_mode;
        use tokio_tungstenite::tungstenite::stream::Mode;

        let tls = ok("https://api.test:8443/base");
        assert_eq!(tls, "wss://api.test:8443/base/v1/ws");
        let uri: Uri = tls.parse().expect("tls uri");
        assert!(matches!(uri_mode(&uri), Ok(Mode::Tls)));

        let plain = ok("http://127.0.0.1:8787");
        assert_eq!(plain, "ws://127.0.0.1:8787/v1/ws");
        let uri: Uri = plain.parse().expect("plain uri");
        assert!(matches!(uri_mode(&uri), Ok(Mode::Plain)));
    }

    #[test]
    fn websocket_url_rejects_unrecognized_schemes_and_empty_hosts() {
        // A plaintext `ws://` base must not slip past the guard unchecked.
        assert_eq!(
            websocket_url("ws://evil.com"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("ws://127.0.0.1:8787"),
            Err(FrameError::InsecureBase)
        );
        // Schemes are case-insensitive, so an uppercase scheme is no bypass.
        assert_eq!(
            websocket_url("HTTP://evil.com"),
            Err(FrameError::InsecureBase)
        );
        // Trimming trailing slashes must not turn `http://` into a host.
        assert_eq!(websocket_url("http://"), Err(FrameError::InsecureBase));
        assert_eq!(websocket_url("https://"), Err(FrameError::InsecureBase));
        assert_eq!(
            websocket_url("http:///v1/ws"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(websocket_url("api.test"), Err(FrameError::InsecureBase));
    }

    #[test]
    fn plaintext_local_base_rejects_host_prefix_and_userinfo_spoofing() {
        // `127.` prefix matching would let this resolve to evil.com.
        assert_eq!(
            websocket_url("http://127.0.0.1.evil.com"),
            Err(FrameError::InsecureBase)
        );
        // `127.0.0.1:8787@evil.com` has 127.0.0.1 as userinfo, not the host.
        assert_eq!(
            websocket_url("http://127.0.0.1:8787@evil.com/v1/ws"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("http://localhost.evil.com"),
            Err(FrameError::InsecureBase)
        );
        // Non-loopback addresses and unbracketed IPv6 hosts stay rejected.
        assert_eq!(
            websocket_url("http://192.168.1.10:8787"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("http://[::ffff:127.0.0.1]"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("http://::1.evil.com"),
            Err(FrameError::InsecureBase)
        );
        // A bracketed host must actually parse as IPv6.
        assert_eq!(
            websocket_url("http://[127.0.0.1]"),
            Err(FrameError::InsecureBase)
        );
        // A malformed trailing segment after the port is not a local base.
        assert_eq!(
            websocket_url("http://127.0.0.1:87x87"),
            Err(FrameError::InsecureBase)
        );
        // Ports are ranges, not just digits.
        assert_eq!(
            websocket_url("http://localhost:65536"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("http://localhost:0"),
            Err(FrameError::InsecureBase)
        );
        assert_eq!(
            websocket_url("http://[::1]:65536"),
            Err(FrameError::InsecureBase)
        );
        // Text after the closing bracket is not a port.
        assert_eq!(
            websocket_url("http://[::1]evil.com"),
            Err(FrameError::InsecureBase)
        );
    }

    #[test]
    fn validate_base_url_guards_the_http_entry_too() {
        assert_eq!(
            validate_base_url("https://api.test/", true),
            Ok("https://api.test")
        );
        assert_eq!(
            validate_base_url("http://127.0.0.1:8787", true),
            Ok("http://127.0.0.1:8787")
        );
        // Release builds refuse every plaintext base, loopback included.
        assert_eq!(
            validate_base_url("http://127.0.0.1:8787", false),
            Err(FrameError::InsecureBase)
        );
        for base in [
            "http://api.test",
            "ws://127.0.0.1:8787",
            "127.0.0.1:8787",
            "http://127.0.0.1:8787@evil.com",
            "https://user@api.test",
            "https://::1",
            "https://api.test:99999",
            "https://api.test:0",
            "https://api.test ",
            "https://api.test?x=1",
            "https://api.test#frag",
        ] {
            assert_eq!(
                validate_base_url(base, true),
                Err(FrameError::InsecureBase),
                "expected reject: {base:?}"
            );
        }
        assert_eq!(
            validate_base_url("https://[::1]:8787", true),
            Ok("https://[::1]:8787")
        );
        // The plaintext path still accepts a bare IPv6 literal for the WS
        // side, which rewrites it; the HTTP form refuses it below.
        assert_eq!(
            validate_base_url("http://::1:8787", true),
            Ok("http://::1:8787")
        );
    }

    #[test]
    fn http_base_url_normalizes_wss_and_requires_a_fetchable_authority() {
        assert_eq!(
            http_base_url("wss://api.test/", true),
            Ok("https://api.test".to_owned())
        );
        assert_eq!(
            http_base_url("https://api.test", true),
            Ok("https://api.test".to_owned())
        );
        assert_eq!(
            http_base_url("http://127.0.0.1:8787", true),
            Ok("http://127.0.0.1:8787".to_owned())
        );
        assert_eq!(
            http_base_url("http://[::1]:8787", true),
            Ok("http://[::1]:8787".to_owned())
        );
        for base in ["http://::1:8787", "wss://::1", "http://api.test"] {
            assert_eq!(
                http_base_url(base, true),
                Err(FrameError::InsecureBase),
                "expected reject: {base:?}"
            );
        }
    }
}
