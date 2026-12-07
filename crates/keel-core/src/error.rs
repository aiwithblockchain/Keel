use std::fmt;

/// Domain error shared by the core's public services.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    /// Input failed validation.
    InvalidInput,
    /// The local vault is locked.
    Locked,
    /// A required capability or resource is unavailable.
    Unavailable,
    /// An unexpected internal failure.
    Internal,
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::InvalidInput => "invalid input",
            Self::Locked => "locked",
            Self::Unavailable => "unavailable",
            Self::Internal => "internal error",
        };
        f.write_str(message)
    }
}

impl std::error::Error for CoreError {}
