import type { VaultLockReason } from "@keel/contracts";

import { clearAllOnWipe } from "./delayedDecrypt/lifecycle.ts";

/**
 * Locks the vault through the kernel, retrying once: a dropped shell event
 * (or a host without one) must not leave the UI looking unlocked. The caller
 * owns the error copy and whatever UI follows a failure.
 */
export interface VaultLockCore {
  vaultLock(reason: VaultLockReason): Promise<unknown>;
}

export async function lockVault(core: VaultLockCore): Promise<void> {
  // Drop cached plaintext before the kernel lock and any lock-screen paint,
  // including when both lock attempts fail and the blocking retry stays up.
  clearAllOnWipe();
  try {
    await core.vaultLock("manual");
  } catch {
    await core.vaultLock("manual");
  }
}
