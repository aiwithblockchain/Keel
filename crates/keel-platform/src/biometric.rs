use std::fmt;

use async_trait::async_trait;
use zeroize::Zeroizing;

use crate::PlatformError;

/// Availability of biometric authentication on this device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BioStatus {
    /// No biometric hardware.
    Unsupported,
    /// Hardware exists but the user has not enrolled.
    NotEnrolled,
    /// Biometrics can be used.
    Available {
        /// Whether strong (class 3) biometrics are available.
        strong: bool,
    },
}

/// Semantically opaque, OS-wrapped ciphertext of the MWK.
///
/// These bytes are the platform's wrapped key material, never MWK plaintext.
/// The byte format belongs to the platform implementation (Android uses
/// `0x01 || iv12 || ct48`); the core only stores and returns it. The bytes are
/// exposed solely for persistence and must never be parsed or logged. Debug
/// output never includes the bytes.
#[derive(PartialEq, Eq)]
pub struct BioBlob(Vec<u8>);

impl BioBlob {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.0
    }
}

impl fmt::Debug for BioBlob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BioBlob")
            .field("len", &self.0.len())
            .finish()
    }
}

/// OS-protected storage for the MWK.
///
/// `wrap` and `unwrap` may present system UI and wait indefinitely for the
/// user. They are async and must never block the platform main thread. If the
/// returned future is dropped (for example on timeout), the implementation
/// must dismiss the system prompt and release any pending OS callbacks.
#[async_trait]
pub trait BiometricVault: Send + Sync {
    /// Returns availability without prompting the user.
    fn status(&self) -> BioStatus;

    /// Wraps the MWK with a key protected by the OS.
    ///
    /// The caller must pass a buffer that zeroizes on drop (for example
    /// `zeroize::Zeroizing<Vec<u8>>`). Implementations must zeroize
    /// transient copies and must not log the MWK or let it reach JavaScript.
    async fn wrap(&self, mwk: &[u8]) -> Result<BioBlob, PlatformError>;

    /// Unwraps the MWK. The returned buffer zeroizes on drop; do not copy it
    /// into longer-lived storage.
    ///
    /// `KEY_INVALIDATED` means the OS invalidated the wrapping key; the core
    /// maps it to `BIOMETRIC_KEY_INVALIDATED`, falls back to the password, and
    /// asks the user to enroll again.
    async fn unwrap(&self, blob: &BioBlob) -> Result<Zeroizing<Vec<u8>>, PlatformError>;

    /// Deletes the OS-protected key material.
    async fn delete(&self) -> Result<(), PlatformError>;
}
