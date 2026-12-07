use std::fmt;

use async_trait::async_trait;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::PlatformError;

/// Notification permission state reported by the OS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum PushPermission {
    Granted,
    Denied,
    Undetermined,
}

/// Current push state for this device.
///
/// The core maps this onto the wire `PushState`; the platform layer does not
/// depend on `keel-contracts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushStatus {
    /// User intent: whether the user has enabled push for this app. This is
    /// not an OS delivery guarantee; delivery also requires
    /// `permission == Granted` and a token.
    pub enabled: bool,
    pub permission: PushPermission,
    pub token_available: bool,
}

/// An OS push token. Debug output never includes the token, and the bytes are
/// zeroized on drop.
pub struct PushToken(String);
impl PushToken {
    pub fn new(token: String) -> Self {
        Self(token)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Hands ownership of the token text to the caller.
    ///
    /// The returned `String` is no longer zeroized by this type.
    pub fn into_string(self) -> String {
        let mut this = std::mem::ManuallyDrop::new(self);
        std::mem::take(&mut this.0)
    }
}

impl Drop for PushToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl ZeroizeOnDrop for PushToken {}

impl fmt::Debug for PushToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushToken")
            .field("len", &self.0.len())
            .finish()
    }
}

/// Registers this device with the platform push service.
///
/// Registering the token with the Keel server belongs to the core, not here.
/// `set_enabled` may request system notification permission and is async; a
/// dropped future must cancel any pending system prompt.
///
/// Token refreshes are delivered by the shell through a core API; the core
/// then reads [`PushRegistrar::current_token`]. Tokens never cross into
/// JavaScript.
#[async_trait]
pub trait PushRegistrar: Send + Sync {
    /// Returns the user-intent enabled state and OS permission without
    /// prompting the user.
    fn status(&self) -> PushStatus;

    /// Returns the current token without prompting the user.
    ///
    /// Returns `None` when push is disabled or no token has been issued yet.
    fn current_token(&self) -> Option<PushToken>;

    /// Enables or disables push delivery for this device.
    ///
    /// Returns `NOTIFICATION_DENIED` when the user rejects the system prompt;
    /// push must remain disabled in that case.
    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError>;
}
