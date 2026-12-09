//! Process-local network gate for the messaging stack (P0).
//!
//! The gate is **closed when the process starts** and is opened only by
//! `network_enable`, which the shared UI calls once Home is on screen. Nothing
//! else in the session touches the network, so `core_init`, onboarding, the
//! locked state and background wake-ups can never open a socket or register a
//! push token.
//!
//! ## Fail-closed
//!
//! The gate has exactly one state bit and no fallible reads: `false` is
//! closed. A closed gate makes [`NetworkGate::require_enabled`] return
//! `NETWORK` immediately — S2 call sites must refuse at once, never wait for
//! a connection timeout or treat an unreadable state as open.
//!
//! ## Persistence
//!
//! The state is deliberately **not persisted**: there is no file, so a restart
//! always begins closed. Kernel-side locks (`lock_with_transition`, which also
//! covers timeout and manual locks), duress wipes and a failed wipe all close
//! the gate; a wipe never leaves it open. Only `network_enable` opens it, and
//! only while the vault is unlocked.
//!
//! A soft lock (`LockAction::SoftLock`) is **not** a kernel lock: it is a UI
//! protection layer over an unlocked session, which keeps receiving messages
//! and writing them to local encrypted storage. It never closes the gate;
//! only a hard lock (manual or timeout) or an erasure does.
//!
//! ## S2 integration requirement
//!
//! Every outbound call site (HTTP requests, the WS client, `sync_pull`, push
//! token registration) must call [`NetworkGate::require_enabled`] before it
//! opens a socket or registers with the platform, and return the resulting
//! `NETWORK` error unchanged when the gate is closed. Push registration is
//! ordered **gate first, register second**: while the gate is closed the shell
//! must not register or re-register a token. Shells hand their S2 network
//! client the same gate through [`VaultSession::network_gate`], and run gate
//! changes and push state updates on the same command serialization so the
//! two cannot interleave.
//!
//! `require_enabled` only guards call entry points. On every gate transition
//! to closed (lock, duress wipe, wipe failure) the S2 client must also abort
//! its in-flight work and close the WS actively; otherwise "locked means zero
//! traffic" would not hold for requests already on the wire.
//!
//! [`VaultSession::network_gate`]: crate::VaultSession::network_gate

use std::sync::atomic::{AtomicBool, Ordering};

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::NetworkEnableResponse;

/// Default-closed gate shared by one process.
#[derive(Debug)]
pub struct NetworkGate {
    enabled: AtomicBool,
}

impl NetworkGate {
    pub const fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
        }
    }

    /// Opens the gate (idempotent) and reports the resulting state.
    pub fn enable(&self) -> NetworkEnableResponse {
        self.enabled.store(true, Ordering::SeqCst);
        NetworkEnableResponse { enabled: true }
    }

    /// Closes the gate. Called on every vault lock and duress wipe.
    pub fn disable(&self) {
        self.enabled.store(false, Ordering::SeqCst);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Fail-closed check for every network call site.
    pub fn require_enabled(&self) -> Result<(), CommandError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(CommandError::new(ErrorCode::Network))
        }
    }
}

impl Default for NetworkGate {
    fn default() -> Self {
        Self::new()
    }
}
