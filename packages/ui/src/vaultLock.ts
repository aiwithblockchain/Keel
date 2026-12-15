import type { VaultLockReason } from "@keel/contracts";

/**
 * Locks the vault through the kernel, retrying once: a dropped shell event
 * (or a host without one) must not leave the UI looking unlocked. The caller
 * owns the error copy and whatever UI follows a failure.
 */
export interface VaultLockCore {
  vaultLock(reason: VaultLockReason): Promise<unknown>;
}

export async function lockVault(core: VaultLockCore): Promise<void> {
  try {
    await core.vaultLock("manual");
  } catch {
    await core.vaultLock("manual");
  }
}
