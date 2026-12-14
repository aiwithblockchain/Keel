//! Access and refresh token storage.
//!
//! The access token only ever lives in memory. The refresh token is persisted
//! through [`RefreshTokenStore`]: S2 ships the in-memory store; the platform
//! keychain / keystore implementation lands in S3/S4.

use std::fmt;
use std::sync::Mutex;

use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};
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

/// A persisted refresh credential: the token plus the identity and expiry it
/// was issued for. Stored as one versioned JSON string inside the platform's
/// refresh-token store, so token and binding can never be written or cleared
/// half-way by separate items.
pub struct RefreshCredential {
    pub token: Zeroizing<String>,
    /// Canonical lowercase `kl1…` of the vault that received the token.
    pub address: String,
    pub refresh_expires_at: u64,
}

impl fmt::Debug for RefreshCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print the token or the address: only the shape.
        f.debug_struct("RefreshCredential")
            .field("token", &"<redacted>")
            .field("address", &"<redacted>")
            .field("refresh_expires_at", &self.refresh_expires_at)
            .finish()
    }
}

const CREDENTIAL_VERSION: u64 = 1;

impl Serialize for RefreshCredential {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("RefreshCredential", 4)?;
        state.serialize_field("v", &CREDENTIAL_VERSION)?;
        state.serialize_field("token", self.token.as_str())?;
        state.serialize_field("address", &self.address)?;
        state.serialize_field("refreshExpiresAt", &self.refresh_expires_at)?;
        state.end()
    }
}

#[derive(Deserialize)]
struct WireCredential {
    v: Option<u64>,
    token: Option<String>,
    address: Option<String>,
    #[serde(rename = "refreshExpiresAt")]
    refresh_expires_at: Option<u64>,
}

/// Outcome of decoding a stored value.
pub enum CredentialState {
    Valid(RefreshCredential),
    /// Not JSON, or version 1 missing fields / wrong types: the value is
    /// unusable and may be cleared (a pre-versioning bare token lands here).
    Legacy,
    /// A version this build does not understand (`v > 1`). Kept untouched so
    /// a downgrade cannot erase a newer install's credential.
    Unsupported,
}

impl RefreshCredential {
    /// Serializes into one buffer that is zeroized on drop. The token is the
    /// only secret; the address is public but never logged either.
    pub fn encode(&self) -> Zeroizing<String> {
        Zeroizing::new(serde_json::to_string(self).expect("credential serializes"))
    }
}

/// Decodes a stored value with the three-way version rule: legacy/corrupt
/// values are clearable, future versions are not.
pub fn decode(encoded: &str) -> CredentialState {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(encoded) else {
        return CredentialState::Legacy;
    };
    // Read the version before any structural parse: a future format that
    // changed a field type must not fail into Legacy and be erased.
    match value.get("v").and_then(serde_json::Value::as_u64) {
        Some(version) if version > CREDENTIAL_VERSION => return CredentialState::Unsupported,
        _ => {}
    }
    let Ok(wire) = serde_json::from_value::<WireCredential>(value) else {
        return CredentialState::Legacy;
    };
    // Wrap immediately so the token is zeroized on drop on every path,
    // including the Legacy and Unsupported outcomes below.
    let token = wire.token.map(Zeroizing::new);
    match wire.v {
        Some(CREDENTIAL_VERSION) => match (token, wire.address, wire.refresh_expires_at) {
            (Some(token), Some(address), Some(refresh_expires_at))
                if !token.is_empty() && !address.is_empty() =>
            {
                CredentialState::Valid(RefreshCredential {
                    token,
                    address,
                    refresh_expires_at,
                })
            }
            _ => CredentialState::Legacy,
        },
        _ => CredentialState::Legacy,
    }
}

pub trait RefreshTokenStore: Send + Sync {
    /// Returns the opaque stored credential (a versioned payload), zeroized on
    /// drop. Callers decode it with [`decode`]; the store never interprets it.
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
