//! Transport failure mapping (contract §2).
//!
//! The HTTP client reports failures as [`TransportError`]; every messaging
//! command exposes only [`CommandError`], so the mapping lives here and is
//! covered by table-driven tests.

use std::fmt;

use keel_contracts::error::{CommandError, ErrorCode};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum NotSentStage {
    /// The host name never resolved.
    Dns,
    /// TCP connect failed.
    Tcp,
    /// TLS setup or certificate validation failed.
    Tls,
    /// The connect attempt hit its deadline.
    ConnectTimeout,
    /// A connect failure whose stage the error text did not reveal.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum UnansweredKind {
    /// The request was written; the answer deadline expired.
    Timeout,
    /// The response body was truncated or unreadable.
    BrokenBody,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum TransportError {
    /// No network; kept for the WS client and canned test failures.
    Offline,
    /// The request never left the device.
    NotSent { stage: NotSentStage },
    /// The request may have reached the server, but no usable answer came back.
    Unanswered { kind: UnansweredKind },
    /// The server answered with one of the stable error codes.
    Server {
        status: u16,
        code: Option<String>,
        retry_after_ms: Option<u64>,
    },
    /// The response body was not the expected shape.
    Protocol,
    /// The HTTP client itself could not be created.
    Client,
}

impl TransportError {
    pub fn server(status: u16, code: Option<&str>, retry_after_ms: Option<u64>) -> Self {
        Self::Server {
            status,
            code: code.map(str::to_owned),
            retry_after_ms,
        }
    }
}

impl From<TransportError> for CommandError {
    fn from(error: TransportError) -> Self {
        match error {
            TransportError::Offline
            | TransportError::NotSent { .. }
            | TransportError::Unanswered { .. } => CommandError::new(ErrorCode::Network),
            TransportError::Protocol => CommandError::new(ErrorCode::Internal),
            TransportError::Client => CommandError::new(ErrorCode::Internal),
            TransportError::Server {
                status,
                code,
                retry_after_ms,
            } => {
                let code = match code.as_deref() {
                    Some(code) => code_error(code),
                    None => status_error(status),
                };
                let mut error = CommandError::new(code);
                if code == ErrorCode::RateLimited || code == ErrorCode::AppstoreUnavailable {
                    error.retry_after_ms = retry_after_ms;
                }
                error
            }
        }
    }
}

fn code_error(code: &str) -> ErrorCode {
    match code {
        "invalid_request" | "method_not_allowed" | "payload_too_large" => ErrorCode::InvalidInput,
        "unauthorized" => ErrorCode::AuthFailed,
        "forbidden" => ErrorCode::Forbidden,
        "blocked" => ErrorCode::Blocked,
        "membership_required" => ErrorCode::MembershipRequired,
        "invalid_transaction" => ErrorCode::InvalidInput,
        "membership_conflict" => ErrorCode::MembershipConflict,
        "appstore_unavailable" => ErrorCode::AppstoreUnavailable,
        "media_too_large" => ErrorCode::MediaTooLarge,
        "media_format_unsupported" => ErrorCode::MediaFormatUnsupported,
        "media_expired" => ErrorCode::MediaExpired,
        "not_found" => ErrorCode::NotFound,
        "conflict" => ErrorCode::Conflict,
        "upgrade_required" | "unavailable" => ErrorCode::Network,
        "rate_limited" | "mailbox_full" => ErrorCode::RateLimited,
        "internal" => ErrorCode::Internal,
        // Unknown server codes are internal faults (contract §2).
        _ => ErrorCode::Internal,
    }
}

fn status_error(status: u16) -> ErrorCode {
    match status {
        400..=499 => match status {
            401 => ErrorCode::AuthFailed,
            403 => ErrorCode::Forbidden,
            404 => ErrorCode::NotFound,
            409 => ErrorCode::Conflict,
            410 => ErrorCode::MediaExpired,
            429 => ErrorCode::RateLimited,
            426 => ErrorCode::Network,
            _ => ErrorCode::InvalidInput,
        },
        503 => ErrorCode::Network,
        500..=599 => ErrorCode::Internal,
        _ => ErrorCode::Internal,
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Offline => f.write_str("offline"),
            Self::NotSent { stage } => {
                let stage = match stage {
                    NotSentStage::Dns => "dns",
                    NotSentStage::Tcp => "tcp",
                    NotSentStage::Tls => "tls",
                    NotSentStage::ConnectTimeout => "connect timeout",
                    NotSentStage::Unknown => "unknown",
                };
                write!(f, "request not sent ({stage})")
            }
            Self::Unanswered { kind } => {
                let kind = match kind {
                    UnansweredKind::Timeout => "timeout",
                    UnansweredKind::BrokenBody => "broken body",
                    UnansweredKind::Unknown => "unknown",
                };
                write!(f, "no answer ({kind})")
            }
            Self::Protocol => f.write_str("protocol error"),
            Self::Client => f.write_str("client setup failed"),
            Self::Server { status, code, .. } => match code {
                Some(code) => write!(f, "server {status} {code}"),
                None => write!(f, "server {status}"),
            },
        }
    }
}

impl std::error::Error for TransportError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn mapped(error: TransportError) -> CommandError {
        error.into()
    }

    #[test]
    fn maps_the_contract_status_table() {
        assert_eq!(
            mapped(TransportError::server(400, Some("invalid_request"), None)).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            mapped(TransportError::server(401, Some("unauthorized"), None)).code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            mapped(TransportError::server(403, Some("forbidden"), None)).code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            mapped(TransportError::server(403, Some("blocked"), None)).code,
            ErrorCode::Blocked
        );
        assert_eq!(
            mapped(TransportError::server(403, None, None)).code,
            ErrorCode::Forbidden,
            "a bare 403 never guesses blocked"
        );
        assert_eq!(
            mapped(TransportError::server(403, Some("mystery"), None)).code,
            ErrorCode::Internal
        );
        assert_eq!(
            mapped(TransportError::server(
                403,
                Some("membership_required"),
                None
            ))
            .code,
            ErrorCode::MembershipRequired
        );
        assert_eq!(
            mapped(TransportError::server(404, Some("not_found"), None)).code,
            ErrorCode::NotFound
        );
        assert_eq!(
            mapped(TransportError::server(409, Some("conflict"), None)).code,
            ErrorCode::Conflict
        );
        assert_eq!(
            mapped(TransportError::server(413, Some("payload_too_large"), None)).code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            mapped(TransportError::server(426, Some("upgrade_required"), None)).code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::server(503, Some("unavailable"), None)).code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::server(500, Some("internal"), None)).code,
            ErrorCode::Internal
        );
    }

    #[test]
    fn rate_limits_carry_the_retry_delay() {
        let error = mapped(TransportError::server(
            429,
            Some("mailbox_full"),
            Some(60_000),
        ));
        assert_eq!(error.code, ErrorCode::RateLimited);
        assert_eq!(error.retry_after_ms, Some(60_000));
    }

    #[test]
    fn unknown_codes_map_to_internal_and_transport_failures_to_network() {
        assert_eq!(
            mapped(TransportError::server(400, Some("mystery_code"), None)).code,
            ErrorCode::Internal
        );
        assert_eq!(mapped(TransportError::Offline).code, ErrorCode::Network);
        assert_eq!(mapped(TransportError::Protocol).code, ErrorCode::Internal);
    }

    #[test]
    fn not_sent_and_unanswered_map_to_network() {
        assert_eq!(
            mapped(TransportError::NotSent {
                stage: NotSentStage::Dns,
            })
            .code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::NotSent {
                stage: NotSentStage::ConnectTimeout,
            })
            .code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::Unanswered {
                kind: UnansweredKind::Timeout,
            })
            .code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::Unanswered {
                kind: UnansweredKind::BrokenBody,
            })
            .code,
            ErrorCode::Network
        );
        assert_eq!(
            mapped(TransportError::Unanswered {
                kind: UnansweredKind::Unknown,
            })
            .code,
            ErrorCode::Network
        );
    }

    #[test]
    fn membership_codes_map_and_keep_the_retry_delay() {
        assert_eq!(
            mapped(TransportError::server(
                400,
                Some("invalid_transaction"),
                None
            ))
            .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            mapped(TransportError::server(
                409,
                Some("membership_conflict"),
                None
            ))
            .code,
            ErrorCode::MembershipConflict
        );
        let error = mapped(TransportError::server(
            503,
            Some("appstore_unavailable"),
            Some(30_000),
        ));
        assert_eq!(error.code, ErrorCode::AppstoreUnavailable);
        assert_eq!(error.retry_after_ms, Some(30_000));
        // Only rate-limited and App Store outages carry the delay.
        let error = mapped(TransportError::server(
            503,
            Some("unavailable"),
            Some(30_000),
        ));
        assert_eq!(error.code, ErrorCode::Network);
        assert_eq!(error.retry_after_ms, None);
    }

    #[test]
    fn status_fallback_ignores_the_body() {
        assert_eq!(
            mapped(TransportError::server(429, None, Some(1_000))).code,
            ErrorCode::RateLimited
        );
        assert_eq!(
            mapped(TransportError::server(502, None, None)).code,
            ErrorCode::Internal
        );
    }
}
