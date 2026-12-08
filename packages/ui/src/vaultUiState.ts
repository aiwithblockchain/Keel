import type { VaultLockReason, VaultState } from "@keel/contracts";

/**
 * The single UI projection of the vault lock state.
 *
 * Every source (core init, status reads, UI events, screen callbacks) is
 * reduced here so a late or duplicate signal cannot leave two competing
 * sources of truth in `KeelApp`.
 */
export type VaultUiLock =
  | { kind: "hard"; reason: VaultLockReason }
  | { kind: "soft" }
  | { kind: "failed"; reason: VaultLockReason };

export interface VaultUiState {
  vault: VaultState;
  lock: VaultUiLock | null;
  /**
   * A soft lock was announced and has not been cleared by an explicit unlock.
   * `VaultStatus` does not carry it, so it must survive status reconciliation.
   */
  softLocked: boolean;
  /**
   * Reason carried by the last `app-locked` event. A status reduction that
   * follows the event uses it so the lock-screen copy keeps `timeout` etc.
   */
  pendingReason: VaultLockReason | null;
}

export const initialVaultUiState: VaultUiState = {
  vault: "locked",
  lock: null,
  softLocked: false,
  pendingReason: null,
};

export type VaultUiAction =
  /** A status snapshot from `coreInit` or `vaultStatus`. */
  | { type: "status"; state: VaultState }
  /** `app-locked` UI event: lock immediately, reason reconciled later. */
  | { type: "app-locked"; reason: VaultLockReason }
  /** `soft-locked` UI event: sticky until an explicit unlock. */
  | { type: "soft-locked" }
  /** The user unlocked (or finished onboarding): clear every lock signal. */
  | { type: "explicit-unlock" }
  /** Move a soft/failed lock to the password screen without clearing soft. */
  | { type: "harden"; fallback: VaultLockReason }
  /** The home screen locked the vault itself, or that attempt failed. */
  | { type: "lock-self"; reason: VaultLockReason; failed: boolean };

function lockReason(lock: VaultUiLock | null): VaultLockReason | null {
  if (lock?.kind === "hard" || lock?.kind === "failed") {
    return lock.reason;
  }
  return null;
}

export function reduceVaultUi(
  state: VaultUiState,
  action: VaultUiAction,
): VaultUiState {
  switch (action.type) {
    case "status":
      return reduceStatus(state, action.state);

    case "app-locked":
      return {
        vault: "locked",
        lock: { kind: "hard", reason: action.reason },
        softLocked: false,
        pendingReason: action.reason,
      };

    case "soft-locked":
      return {
        ...state,
        softLocked: true,
        // Never downgrade a hard/failed lock; only an unlocked vault becomes
        // the soft lock screen.
        lock: state.vault === "unlocked" ? { kind: "soft" } : state.lock,
      };

    case "explicit-unlock":
      return {
        vault: "unlocked",
        lock: null,
        softLocked: false,
        pendingReason: null,
      };

    case "harden":
      return {
        ...state,
        vault: "locked",
        lock: {
          kind: "hard",
          reason: lockReason(state.lock) ?? action.fallback,
        },
      };

    case "lock-self":
      return {
        vault: "locked",
        lock: action.failed
          ? { kind: "failed", reason: action.reason }
          : { kind: "hard", reason: action.reason },
        softLocked: false,
        pendingReason: action.reason,
      };
  }
}

function reduceStatus(state: VaultUiState, status: VaultState): VaultUiState {
  switch (status) {
    case "uninitialized":
      return {
        vault: "uninitialized",
        lock: null,
        softLocked: false,
        pendingReason: null,
      };

    case "locked":
      return {
        vault: "locked",
        lock: {
          kind: "hard",
          // The event reason wins; otherwise keep the reason already shown,
          // and only fall back to "background" when nothing is known.
          reason: state.pendingReason ?? lockReason(state.lock) ?? "background",
        },
        softLocked: false,
        pendingReason: null,
      };

    case "unlocked": {
      // A hard or failed lock is a UI-only decision the core does not model
      // (soft lock is invisible to VaultStatus; a failed vault_lock left the
      // vault unlocked in memory). An `unlocked` snapshot must not downgrade
      // the password/failure screen; only an explicit unlock clears it.
      const lock: VaultUiLock | null =
        state.lock?.kind === "hard" || state.lock?.kind === "failed"
          ? state.lock
          : state.softLocked
            ? { kind: "soft" }
            : null;
      return { ...state, vault: "unlocked", lock };
    }
  }
}

/** Kept as the documented short name for the reducer. */
export const reduce = reduceVaultUi;
