use std::fmt;

use serde::{Deserialize, Serialize};

/// Stable error codes shared with the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[non_exhaustive]
pub enum ErrorCode {
    InvalidInput,
    VaultUninitialized,
    VaultLocked,
    AuthFailed,
    AuthBackoff,
    BiometricUnavailable,
    BiometricCancelled,
    BiometricKeyInvalidated,
    BiometricLockout,
    PushUnavailable,
    NotificationDenied,
    Network,
    MembershipRequired,
    NotFound,
    Forbidden,
    Blocked,
    RateLimited,
    Conflict,
    MediaTooLarge,
    MediaFormatUnsupported,
    MediaExpired,
    MembershipConflict,
    AppstoreUnavailable,
    Internal,
}

pub const ALL_ERROR_CODES: [ErrorCode; 24] = [
    ErrorCode::InvalidInput,
    ErrorCode::VaultUninitialized,
    ErrorCode::VaultLocked,
    ErrorCode::AuthFailed,
    ErrorCode::AuthBackoff,
    ErrorCode::BiometricUnavailable,
    ErrorCode::BiometricCancelled,
    ErrorCode::BiometricKeyInvalidated,
    ErrorCode::BiometricLockout,
    ErrorCode::PushUnavailable,
    ErrorCode::NotificationDenied,
    ErrorCode::Network,
    ErrorCode::MembershipRequired,
    ErrorCode::NotFound,
    ErrorCode::Forbidden,
    ErrorCode::Blocked,
    ErrorCode::RateLimited,
    ErrorCode::Conflict,
    ErrorCode::MediaTooLarge,
    ErrorCode::MediaFormatUnsupported,
    ErrorCode::MediaExpired,
    ErrorCode::MembershipConflict,
    ErrorCode::AppstoreUnavailable,
    ErrorCode::Internal,
];

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "INVALID_INPUT",
            Self::VaultUninitialized => "VAULT_UNINITIALIZED",
            Self::VaultLocked => "VAULT_LOCKED",
            Self::AuthFailed => "AUTH_FAILED",
            Self::AuthBackoff => "AUTH_BACKOFF",
            Self::BiometricUnavailable => "BIOMETRIC_UNAVAILABLE",
            Self::BiometricCancelled => "BIOMETRIC_CANCELLED",
            Self::BiometricKeyInvalidated => "BIOMETRIC_KEY_INVALIDATED",
            Self::BiometricLockout => "BIOMETRIC_LOCKOUT",
            Self::PushUnavailable => "PUSH_UNAVAILABLE",
            Self::NotificationDenied => "NOTIFICATION_DENIED",
            Self::Network => "NETWORK",
            Self::MembershipRequired => "MEMBERSHIP_REQUIRED",
            Self::NotFound => "NOT_FOUND",
            Self::Forbidden => "FORBIDDEN",
            Self::Blocked => "BLOCKED",
            Self::RateLimited => "RATE_LIMITED",
            Self::Conflict => "CONFLICT",
            Self::MediaTooLarge => "MEDIA_TOO_LARGE",
            Self::MediaFormatUnsupported => "MEDIA_FORMAT_UNSUPPORTED",
            Self::MediaExpired => "MEDIA_EXPIRED",
            Self::MembershipConflict => "MEMBERSHIP_CONFLICT",
            Self::AppstoreUnavailable => "APPSTORE_UNAVAILABLE",
            Self::Internal => "INTERNAL",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Error returned by every command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

impl CommandError {
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            message: None,
            retry_after_ms: None,
        }
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.code)
    }
}

impl std::error::Error for CommandError {}
