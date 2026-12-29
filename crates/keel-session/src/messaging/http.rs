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
use super::transport::{HttpMethod, HttpRequest, HttpTransport, RequestClass, RetryGuard};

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
    request_json_with(transport, method, url, bearer, body, None, false).await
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
    request_json_with(transport, method, url, bearer, body, Some(deadline), false).await
}

/// Same as [`request_json`] for idempotent requests: the transport may retry
/// once on a fresh connection after a transport failure.
pub async fn request_json_retryable(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> Result<Vec<u8>, TransportError> {
    request_json_with(transport, method, url, bearer, body, None, true).await
}

/// Same as [`request_json_with_deadline`] for idempotent requests: the
/// transport may retry once on a fresh connection after a transport failure.
pub async fn request_json_with_deadline_retryable(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
    deadline: Duration,
) -> Result<Vec<u8>, TransportError> {
    request_json_with(transport, method, url, bearer, body, Some(deadline), true).await
}

async fn request_json_with(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<&Value>,
    deadline: Option<Duration>,
    retry_transport_failure: bool,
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
        // GET is idempotent by HTTP semantics; callers of other methods must
        // opt in explicitly.
        retry_transport_failure: retry_transport_failure || matches!(method, HttpMethod::Get),
        retry_guard: RetryGuard::none(),
    };
    let track_membership = is_membership_appstore_url(&request.url);
    let response = match transport.send(request).await {
        Ok(response) => response,
        Err(error) => {
            if track_membership {
                let line =
                    iap_status_log_line(client_platform(), 0, Some(transport_error_class(&error)));
                keel_core::log::write(format_args!("{line}"));
            }
            return Err(error);
        }
    };
    if !(200..=299).contains(&response.status) {
        let (code, body_retry_after) = error_details(&response.body);
        if track_membership {
            let code_label = logged_error_code(response.status, code.as_deref());
            let line = iap_status_log_line(client_platform(), response.status, Some(code_label));
            keel_core::log::write(format_args!("{line}"));
        }
        return Err(TransportError::Server {
            status: response.status,
            code,
            retry_after_ms: body_retry_after.or(response.retry_after_ms),
        });
    }
    if track_membership {
        let line = iap_status_log_line(client_platform(), response.status, None);
        keel_core::log::write(format_args!("{line}"));
    }
    Ok(response.body)
}

/// Only the membership App Store verification response is tracked; the URL is
/// inspected by its fixed path suffix and never logged.
fn is_membership_appstore_url(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or("");
    path.ends_with("/v1/membership/appstore")
}

fn iap_status_log_line(platform: &str, status: u16, code: Option<&str>) -> String {
    match code {
        Some(code) => {
            format!("keel-{platform}: iap stage=http_status status={status} code={code}")
        }
        None => format!("keel-{platform}: iap stage=http_status status={status}"),
    }
}

/// Whitelisted error-code label mirroring the contract mapping; unknown codes
/// collapse to `INTERNAL` so no server text is ever logged.
fn logged_error_code(status: u16, code: Option<&str>) -> &'static str {
    match code {
        Some("invalid_transaction")
        | Some("invalid_request")
        | Some("method_not_allowed")
        | Some("payload_too_large") => "INVALID_INPUT",
        Some("membership_conflict") => "MEMBERSHIP_CONFLICT",
        Some("appstore_unavailable") => "APPSTORE_UNAVAILABLE",
        Some("rate_limited") | Some("mailbox_full") => "RATE_LIMITED",
        Some("unauthorized") => "AUTH_FAILED",
        Some("forbidden") => "FORBIDDEN",
        Some("blocked") => "BLOCKED",
        Some("membership_required") => "MEMBERSHIP_REQUIRED",
        Some("not_found") => "NOT_FOUND",
        Some("conflict") => "CONFLICT",
        Some("upgrade_required") | Some("unavailable") => "NETWORK",
        Some("internal") => "INTERNAL",
        Some(_) => "INTERNAL",
        None => match status {
            401 => "AUTH_FAILED",
            403 => "FORBIDDEN",
            404 => "NOT_FOUND",
            409 => "CONFLICT",
            413 => "INVALID_INPUT",
            426 => "NETWORK",
            429 => "RATE_LIMITED",
            503 => "NETWORK",
            400..=499 => "INVALID_INPUT",
            _ => "INTERNAL",
        },
    }
}

fn transport_error_class(error: &TransportError) -> &'static str {
    match error {
        TransportError::Offline => "offline",
        TransportError::NotSent { .. } => "not_sent",
        TransportError::Unanswered { .. } => "unanswered",
        TransportError::Server { .. } => "server",
        TransportError::Protocol => "protocol",
        TransportError::Client => "client",
    }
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
    request_raw_with_guard(
        transport,
        method,
        url,
        bearer,
        body,
        headers,
        content_type,
        class,
        RetryGuard::none(),
    )
    .await
}

/// [`request_raw`] with a retry abort gate carried into the transport.
#[allow(clippy::too_many_arguments)]
pub async fn request_raw_with_guard(
    transport: &dyn HttpTransport,
    method: HttpMethod,
    url: String,
    bearer: Option<&str>,
    body: Option<Vec<u8>>,
    mut headers: Vec<(String, String)>,
    content_type: Option<String>,
    class: RequestClass,
    retry_guard: RetryGuard,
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
        // Downloads are GETs and uploads are idempotent on (owner, upload_id):
        // replaying either after a transport failure is safe.
        retry_transport_failure: matches!(
            class,
            RequestClass::Upload | RequestClass::Download
        ) || matches!(method, HttpMethod::Get),
        retry_guard,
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
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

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
    async fn get_requests_are_retryable_but_post_is_not_by_default() {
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
        mock.push(200, b"{}".to_vec());
        request_json(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/report".into(),
            None,
            None,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        assert!(requests[0].retry_transport_failure);
        assert!(!requests[1].retry_transport_failure);
    }

    #[tokio::test]
    async fn retryable_deadline_requests_opt_post_in() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        request_json_with_deadline_retryable(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/messages/status".into(),
            None,
            None,
            Duration::from_secs(15),
        )
        .await
        .expect("response");
        assert!(mock.requests()[0].retry_transport_failure);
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
    async fn request_raw_marks_uploads_and_downloads_retryable() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        request_raw(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/media".into(),
            None,
            Some(vec![1, 2, 3]),
            Vec::new(),
            Some("application/octet-stream".to_owned()),
            RequestClass::Upload,
        )
        .await
        .expect("response");
        mock.push(200, b"{}".to_vec());
        request_raw(
            &mock,
            HttpMethod::Get,
            "https://example.test/v1/media/object".into(),
            None,
            None,
            Vec::new(),
            None,
            RequestClass::Download,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        assert!(requests[0].retry_transport_failure);
        assert!(requests[1].retry_transport_failure);
    }

    #[tokio::test]
    async fn request_raw_with_guard_attaches_the_retry_guard() {
        let mock = MockHttp::new();
        mock.push(200, b"{}".to_vec());
        let closed = Arc::new(AtomicBool::new(false));
        let guard_closed = Arc::clone(&closed);
        let guard = RetryGuard::from_fn(move || guard_closed.load(Ordering::SeqCst));
        request_raw_with_guard(
            &mock,
            HttpMethod::Post,
            "https://example.test/v1/media".into(),
            None,
            Some(vec![1, 2, 3]),
            Vec::new(),
            Some("application/octet-stream".to_owned()),
            RequestClass::Upload,
            guard,
        )
        .await
        .expect("response");
        let requests = mock.requests();
        assert!(!requests[0].retry_guard.is_aborted());
        closed.store(true, Ordering::SeqCst);
        assert!(requests[0].retry_guard.is_aborted());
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

    #[test]
    fn membership_appstore_diagnostics_match_path_and_whitelist_codes() {
        assert!(is_membership_appstore_url(
            "https://example.test/v1/membership/appstore"
        ));
        assert!(is_membership_appstore_url(
            "https://example.test/v1/membership/appstore?x=1"
        ));
        assert!(!is_membership_appstore_url(
            "https://example.test/v1/membership/appstore/other"
        ));
        assert!(!is_membership_appstore_url(
            "https://example.test/v1/membership/status"
        ));
        assert_eq!(
            logged_error_code(400, Some("invalid_transaction")),
            "INVALID_INPUT"
        );
        assert_eq!(
            logged_error_code(409, Some("membership_conflict")),
            "MEMBERSHIP_CONFLICT"
        );
        assert_eq!(
            logged_error_code(503, Some("appstore_unavailable")),
            "APPSTORE_UNAVAILABLE"
        );
        assert_eq!(logged_error_code(400, Some("secret raw text")), "INTERNAL");
        assert_eq!(logged_error_code(403, Some("blocked")), "BLOCKED");
        assert_eq!(logged_error_code(403, Some("forbidden")), "FORBIDDEN");
        assert_eq!(logged_error_code(403, None), "FORBIDDEN");
        assert_eq!(logged_error_code(400, None), "INVALID_INPUT");
        assert_eq!(logged_error_code(429, None), "RATE_LIMITED");
        assert_eq!(transport_error_class(&TransportError::Offline), "offline");
        assert_eq!(transport_error_class(&TransportError::Protocol), "protocol");
    }

    #[test]
    fn iap_http_status_line_keeps_ios_format_and_follows_platform() {
        assert_eq!(
            iap_status_log_line("ios", 0, Some("offline")),
            "keel-ios: iap stage=http_status status=0 code=offline"
        );
        assert_eq!(
            iap_status_log_line("ios", 400, Some("INVALID_INPUT")),
            "keel-ios: iap stage=http_status status=400 code=INVALID_INPUT"
        );
        assert_eq!(
            iap_status_log_line("ios", 200, None),
            "keel-ios: iap stage=http_status status=200"
        );
        assert_eq!(
            iap_status_log_line("android", 503, Some("APPSTORE_UNAVAILABLE")),
            "keel-android: iap stage=http_status status=503 code=APPSTORE_UNAVAILABLE"
        );
        assert_eq!(
            iap_status_log_line("desktop", 200, None),
            "keel-desktop: iap stage=http_status status=200"
        );
        assert_eq!(
            iap_status_log_line(client_platform(), 200, None),
            format!(
                "keel-{}: iap stage=http_status status=200",
                client_platform()
            )
        );
    }
}
