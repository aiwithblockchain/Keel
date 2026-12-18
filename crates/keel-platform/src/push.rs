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
/// `status` and `current_token` are strictly read-only. `set_enabled(true)` is
/// the only entry allowed to request OS notification permission or trigger
/// platform registration (after the core has checked unlock and the network
/// gate); `set_enabled` is async and a dropped future must cancel any pending
/// system prompt.
///
/// Token refreshes are delivered by the shell through a core API; the core
/// then reads [`PushRegistrar::current_token`]. Tokens never cross into
/// JavaScript.
#[async_trait]
pub trait PushRegistrar: Send + Sync {
    /// Returns the user-intent enabled state and OS permission without
    /// prompting the user, registering, or touching the network.
    ///
    /// A missing/first-read persisted intent (`Unset`) defaults to `true`;
    /// explicit `Enabled` is `true`; only `set_enabled(false)` writes
    /// `Disabled` (`false`), which stays `false` across upgrades until the
    /// user enables it again. A storage read error or corruption fails closed
    /// as `enabled=false` and is never treated as Unset or allowed to
    /// overwrite an explicit Disabled record. Clearing the key back to Unset
    /// is a shell erase/reset action, not `set_enabled`. `token_available`
    /// reflects whether the OS holds a token: normally false on a fresh
    /// install, and it may stay true while disabled or after permission loss
    /// so unregistration can still read `current_token`.
    fn status(&self) -> PushStatus;

    /// Returns the current token without prompting the user.
    ///
    /// The OS-issued token remains readable even when the app-level push
    /// intent is disabled or OS permission is not granted/denied, so the core
    /// can retry unregistering a token after the user turns push off or
    /// permission is lost. Returns `None` only when the OS has not issued a
    /// token or push is unavailable.
    fn current_token(&self) -> Option<PushToken>;

    /// Ensures or disables the app-level push intent.
    ///
    /// The persisted intent is tri-state: missing (`Unset`) resolves to
    /// `true`, explicit `Enabled` is `true`, and only `set_enabled(false)`
    /// writes `Disabled`. `true` keeps `Unset`/`Enabled` as `true`; for a
    /// previously `Disabled` intent it writes `Enabled` only after OS
    /// permission is granted. It requests permission only when `undetermined`,
    /// registers when `granted`, and returns `NOTIFICATION_DENIED` without
    /// registering when `denied` (keeping `Disabled` disabled and
    /// `Unset`/`Enabled` at `true`). When permission is `denied`, iOS must not
    /// call `requestAuthorization` again (only direct users to system
    /// settings); Android 13+ may request once only from a user-initiated
    /// `set_enabled(true)` while the OS still allows a prompt. `false`
    /// persists `Disabled` immediately without revoking OS permission or
    /// clearing the token.
    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError>;
}
