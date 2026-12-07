use std::fmt;

/// Stable platform error codes shared by all clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum PlatformErrorCode {
    NoHardware,
    NotEnrolled,
    StrongUnavailable,
    UserCancel,
    /// The OS temporarily rate-limits authentication. The core maps this to
    /// `BIOMETRIC_LOCKOUT` and supplies a retry delay when it knows one.
    Lockout,
    /// The OS invalidated the protected key; the core must fall back to the
    /// password and ask the user to enroll again.
    KeyInvalidated,
    CryptoError,
    /// The user denied the system notification permission.
    NotificationDenied,
    NotConfigured,
    Unsupported,
    Internal,
}

pub const ALL_PLATFORM_ERROR_CODES: [PlatformErrorCode; 11] = [
    PlatformErrorCode::NoHardware,
    PlatformErrorCode::NotEnrolled,
    PlatformErrorCode::StrongUnavailable,
    PlatformErrorCode::UserCancel,
    PlatformErrorCode::Lockout,
    PlatformErrorCode::KeyInvalidated,
    PlatformErrorCode::CryptoError,
    PlatformErrorCode::NotificationDenied,
    PlatformErrorCode::NotConfigured,
    PlatformErrorCode::Unsupported,
    PlatformErrorCode::Internal,
];

impl PlatformErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoHardware => "NO_HARDWARE",
            Self::NotEnrolled => "NOT_ENROLLED",
            Self::StrongUnavailable => "STRONG_UNAVAILABLE",
            Self::UserCancel => "USER_CANCEL",
            Self::Lockout => "LOCKOUT",
            Self::KeyInvalidated => "KEY_INVALIDATED",
            Self::CryptoError => "CRYPTO_ERROR",
            Self::NotificationDenied => "NOTIFICATION_DENIED",
            Self::NotConfigured => "NOT_CONFIGURED",
            Self::Unsupported => "UNSUPPORTED",
            Self::Internal => "INTERNAL",
        }
    }
}

impl fmt::Display for PlatformErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A platform failure carrying a stable code and an optional retry delay.
///
/// Details stay in platform logs; they never cross into the core or the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlatformError {
    code: PlatformErrorCode,
    retry_after_ms: Option<u64>,
}

impl PlatformError {
    pub const fn new(code: PlatformErrorCode) -> Self {
        Self {
            code,
            retry_after_ms: None,
        }
    }

    pub const fn with_retry_after_ms(mut self, retry_after_ms: u64) -> Self {
        self.retry_after_ms = Some(retry_after_ms);
        self
    }

    pub const fn code(self) -> PlatformErrorCode {
        self.code
    }

    pub const fn retry_after_ms(self) -> Option<u64> {
        self.retry_after_ms
    }
}

impl fmt::Display for PlatformError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.code.fmt(f)
    }
}

impl std::error::Error for PlatformError {}
