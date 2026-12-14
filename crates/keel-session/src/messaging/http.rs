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
    let request = HttpRequest {
        method,
        url,
        bearer: bearer.map(|token| Zeroizing::new(token.to_owned())),
        body,
        headers: Vec::new(),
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
    headers: Vec<(String, String)>,
    content_type: Option<String>,
    class: RequestClass,
) -> Result<Vec<u8>, TransportError> {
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
