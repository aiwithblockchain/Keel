//! Access and refresh token storage.
//!
//! The access token only ever lives in memory. The refresh token is persisted
//! through [`RefreshTokenStore`]: S2 ships the in-memory store; the platform
//! keychain / keystore implementation lands in S3/S4.

use std::fmt;
use std::sync::Mutex;

use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenError {
    /// The platform store refused a read or write.
    Storage,
}

impl fmt::Display for TokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Storage => "token storage failed",
        })
    }
}

impl std::error::Error for TokenError {}

pub trait RefreshTokenStore: Send + Sync {
    /// Returns a copy of the stored refresh token, zeroized on drop.
    fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError>;
    fn store(&self, token: &str) -> Result<(), TokenError>;
    fn clear(&self) -> Result<(), TokenError>;
}

/// Process-local store; a restart loses the refresh token, which is the safe
/// direction for a store that has no platform protection yet.
pub struct MemoryTokenStore {
    token: Mutex<Option<Zeroizing<String>>>,
}

impl MemoryTokenStore {
    pub fn new() -> Self {
        Self {
            token: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Zeroizing<String>>> {
        match self.token.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

impl Default for MemoryTokenStore {
    fn default() -> Self {
        Self::new()
    }
}

impl RefreshTokenStore for MemoryTokenStore {
    fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
        Ok(self
            .lock()
            .as_ref()
            .map(|token| Zeroizing::new(token.to_string())))
    }

    fn store(&self, token: &str) -> Result<(), TokenError> {
        *self.lock() = Some(Zeroizing::new(token.to_owned()));
        Ok(())
    }

    fn clear(&self) -> Result<(), TokenError> {
        *self.lock() = None;
        Ok(())
    }
}

/// Short-lived access token; never logged or persisted.
pub struct AccessToken {
    value: Zeroizing<String>,
    expires_at_ms: u64,
}

impl AccessToken {
    pub fn new(value: String, expires_at_ms: u64) -> Self {
        Self {
            value: Zeroizing::new(value),
            expires_at_ms,
        }
    }

    pub fn value(&self) -> &str {
        &self.value
    }

    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }

    pub fn is_expired(&self, now_ms: u64) -> bool {
        now_ms >= self.expires_at_ms
    }
}

impl fmt::Debug for AccessToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccessToken")
            .field("value", &"<redacted>")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_round_trips_and_clears() {
        let store = MemoryTokenStore::new();
        assert!(store.load().expect("load").is_none());
        store.store("refresh-1").expect("store");
        assert_eq!(
            store.load().expect("load").as_deref().map(String::as_str),
            Some("refresh-1")
        );
        store.store("refresh-2").expect("replace");
        assert_eq!(
            store.load().expect("load").as_deref().map(String::as_str),
            Some("refresh-2")
        );
        store.clear().expect("clear");
        assert!(store.load().expect("load").is_none());
    }

    #[test]
    fn access_token_hides_its_value_and_reports_expiry() {
        let token = AccessToken::new("secret".to_owned(), 1_000);
        assert!(!token.is_expired(999));
        assert!(token.is_expired(1_000));
        let debug = format!("{token:?}");
        assert!(!debug.contains("secret"));
        assert!(debug.contains("<redacted>"));
    }
}
