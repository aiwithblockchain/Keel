//! JSON request/response helpers shared by the messaging commands.
//!
//! Every request goes through [`request_json`], which maps a non-2xx response
//! to [`TransportError::Server`] using the contract's stable error body and the
//! `Retry-After` header. Token attachment and refresh are the session layer's
//! job.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;
use zeroize::Zeroizing;

use super::error::TransportError;
use super::transport::{HttpMethod, HttpRequest, HttpTransport, RequestClass};

pub fn base64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// Joins a base URL and an absolute path without doubling slashes.
pub fn url_join(base: &str, path: &str) -> String {
    let base = base.trim_end_matches('/');
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// Header carrying the client platform to the server's media membership gate.
const PLATFORM_HEADER: &str = "x-keel-platform";

/// The platform tag for this build. Compile-time only, with no Tauri or
/// platform SDK: the shared crate compiles to "desktop" on every other target.
pub fn client_platform() -> &'static str {
    if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "desktop"
    }
}

/// Adds the platform header unless the caller already set one; the name is
/// compared case-insensitively so a caller-supplied `X-Keel-Platform` wins.
fn append_platform_header(headers: &mut Vec<(String, String)>) {
    let present = headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case(PLATFORM_HEADER));
    if !present {
        headers.push((PLATFORM_HEADER.to_owned(), client_platform().to_owned()));
    }
}

/// Sends a JSON request and returns the body of a 2xx response.
pub async fn request_json(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> Result<Vec<u8>, TransportError> {
    request_json_with(transport, method, url, bearer, body, None).await
}

/// Same as [`request_json`] with a whole-request deadline override.
pub async fn request_json_with_deadline(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
    deadline: Duration,
) -> Result<Vec<u8>, TransportError> {
    request_json_with(transport, method, url, bearer, body, Some(deadline)).await
}

async fn request_json_with(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
    deadline: Option<Duration>,
) -> Result<Vec<u8>, TransportError> {
    let body = match body {
        Some(value) => Some(serde_json::to_vec(value).map_err(|_| TransportError::Protocol)?),
        None => None,
    };
    let mut headers = Vec::new();
    append_platform_header(&mut headers);
    let request = HttpRequest {
        method,
        url,
        bearer: bearer.map(|token| Zeroizing::new(token.to_owned())),
        body,
        headers,
        content_type: None,
        class: RequestClass::Json,
        deadline,
        follow_redirects: true,
    };
    let response = transport.send(request).await?;
    if !(200..=299).contains(&response.status) {
        let (code, body_retry_after) = error_details(&response.body);
        return Err(TransportError::Server {
            status: response.status,
            code,
            retry_after_ms: body_retry_after.or(response.retry_after_ms),
        });
    }
    Ok(response.body)
}

/// Sends a raw request (binary body and/or custom headers) and returns the body
/// of a 2xx response.
// The request descriptor is assembled by the caller; keeping the fields flat
// lets both transport paths reuse one signature.
#[allow(clippy::too_many_arguments)]
pub async fn request_raw(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<Vec<u8>>,
    mut headers: Vec<(String, String)>,
    content_type: Option<String>,
    class: RequestClass,
) -> Result<Vec<u8>, TransportError> {
    append_platform_header(&mut headers);
    let request = HttpRequest {
        method,
        url,
        bearer: bearer.map(|token| Zeroizing::new(token.to_owned())),
        body,
        headers,
        content_type,
        class,
        deadline: None,
        follow_redirects: true,
    };
    let response = transport.send(request).await?;
    if !(200..=299).contains(&response.status) {
        let (code, body_retry_after) = error_details(&response.body);
        return Err(TransportError::Server {
            status: response.status,
            code,
            retry_after_ms: body_retry_after.or(response.retry_after_ms),
        });
    }
    Ok(response.body)
}

/// Decodes a JSON body; a shape mismatch is a protocol fault, not a network one.
pub fn decode_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, TransportError> {
    serde_json::from_slice(bytes).map_err(|_| TransportError::Protocol)
}

/// The contract's error body is nested: `{"error":{"code":…,"retryAfterMs":…}}`
/// (server `ApiError.toBody`). Reading the fields off the top level parsed
/// every body successfully while yielding `(None, None)`.
#[derive(serde::Deserialize)]
struct ErrorResponse {
    error: ErrorBody,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    code: Option<String>,
    #[allow(dead_code)]
    message: Option<String>,
    retry_after_ms: Option<u64>,
    #[allow(dead_code)]
    request_id: Option<String>,
}

fn error_details(body: &[u8]) -> (Option<String>, Option<u64>) {
    match serde_json::from_slice::<ErrorResponse>(body) {
        Ok(response) => (response.error.code, response.error.retry_after_ms),
        Err(_) => (None, None),
    }
}

/// Encodes a value as a JSON body for [`request_json`]; `None` when the value
/// cannot be encoded.
pub fn json_body<T: Serialize>(value: &T) -> Option<Value> {
    serde_json::to_value(value).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::transport::MockHttp;

    #[test]
    fn base64url_round_trips_without_padding() {
        assert_eq!(base64url_encode(b"hello"), "aGVsbG8");
        assert_eq!(base64url_decode("aGVsbG8"), Some(b"hello".to_vec()));
        assert_eq!(base64url_decode("aGVsbG8="), None);
        assert!(
            base64url_encode(&[0xFF; 33])
                .chars()
                .all(|c| c != '=' && c != '+')
        );
    }

    #[test]
    fn url_join_handles_trailing_slashes() {
        assert_eq!(
            url_join("https://example.test", "/v1/directory/x"),
            "https://example.test/v1/directory/x"
        );
        assert_eq!(
            url_join("https://example.test/", "/v1/requests"),
            "https://example.test/v1/requests"
        );
    }

    fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn platform_header_count(headers: &[(String, String)]) -> usize {
        headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(PLATFORM_HEADER))
            .count()
    }

    #[test]
    fn client_platform_matches_the_compile_target() {
        // Only one branch runs per target; CI covers the desktop case and the
        // mobile shells compile the other two.
        let expected = if cfg!(target_os = "ios") {
            "ios"
        } else if cfg!(target_os = "android") {
            "android"
        } else {
            "desktop"
        };
        assert_eq!(client_platform(), expected);
    }

    #[test]
    fn append_platform_header_respects_an_existing_name_case_insensitively() {
        let mut headers = Vec::new();
        append_platform_header(&mut headers);
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].0, PLATFORM_HEADER);
        assert_eq!(headers[0].1, client_platform());

        let mut headers = vec![("X-Keel-Platform".to_owned(), "custom".to_owned())];
        append_platform_header(&mut headers);
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].1, "custom");
    }

    #[tokio::test]
    async fn request_json_sends_the_platform_header() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        request_json(
            &mock,
            HttpMethod::Get,
            "https://example.test/v1/membership".into(),
            None,
            None,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        let headers = &requests[0].headers;
        assert_eq!(platform_header_count(headers), 1);
        assert_eq!(
            header_value(headers, PLATFORM_HEADER),
            Some(client_platform())
        );
    }

    #[tokio::test]
    async fn request_raw_sends_the_platform_header() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        request_raw(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/media".into(),
            None,
            Some(vec![1, 2, 3]),
            vec![("X-Keel-To".to_owned(), "kl1secret".to_owned())],
            Some("application/octet-stream".to_owned()),
            RequestClass::Upload,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        let headers = &requests[0].headers;
        assert_eq!(platform_header_count(headers), 1);
        assert_eq!(
            header_value(headers, PLATFORM_HEADER),
            Some(client_platform())
        );
        // The caller's own headers are untouched.
        assert_eq!(header_value(headers, "X-Keel-To"), Some("kl1secret"));
    }

    #[tokio::test]
    async fn request_raw_keeps_a_caller_platform_header_without_duplicating_it() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        request_raw(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/media".into(),
            None,
            None,
            vec![("X-Keel-Platform".to_owned(), "custom".to_owned())],
            None,
            RequestClass::Json,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        let headers = &requests[0].headers;
        assert_eq!(platform_header_count(headers), 1);
        assert_eq!(header_value(headers, PLATFORM_HEADER), Some("custom"));
    }

    #[tokio::test]
    async fn error_bodies_map_to_server_errors() {
        let mock = MockHttp::new();
        // The real server shape (`ApiError.toBody`): nested, not flat.
        mock.push(
            429,
            br#"{"error":{"code":"mailbox_full","retryAfterMs":60000}}"#.to_vec(),
        );
        let error = request_json(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/messages".into(),
            None,
            Some(&serde_json::json!({"to":"x"})),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            TransportError::Server {
                status: 429,
                code: Some("mailbox_full".into()),
                retry_after_ms: Some(60_000),
            }
        );
    }

    #[tokio::test]
    async fn an_envelope_code_overrides_the_status_mapping() {
        // 403 alone maps to FORBIDDEN; only the nested body carries
        // `membership_required`, so this pins the envelope unpacking.
        let mock = MockHttp::new();
        mock.push(
            403,
            br#"{"error":{"code":"membership_required","requestId":"r-1"}}"#.to_vec(),
        );
        let error = request_json(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/messages".into(),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            TransportError::Server {
                status: 403,
                code: Some("membership_required".into()),
                retry_after_ms: None,
            }
        );
    }

    #[tokio::test]
    async fn a_flat_body_falls_back_to_the_status() {
        let mock = MockHttp::new();
        mock.push(403, br#"{"code":"membership_required"}"#.to_vec());
        let error = request_json(
            &mock,
            HttpMethod::Get,
            "https://example.test/v1/messages".into(),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            TransportError::Server {
                status: 403,
                code: None,
                retry_after_ms: None,
            }
        );
    }

    #[tokio::test]
    async fn header_retry_after_is_the_fallback() {
        let mock = MockHttp::new();
        mock.push_response(crate::messaging::transport::HttpResponse {
            status: 503,
            body: Vec::new(),
            retry_after_ms: Some(3_000),
        });
        let error = request_json(
            &mock,
            HttpMethod::Get,
            "https://example.test/v1/requests".into(),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            TransportError::Server {
                status: 503,
                code: None,
                retry_after_ms: Some(3_000),
            }
        );
    }

    #[test]
    fn decode_errors_are_protocol_errors() {
        assert_eq!(
            decode_json::<serde_json::Value>(b"not json").unwrap_err(),
            TransportError::Protocol
        );
    }
}
