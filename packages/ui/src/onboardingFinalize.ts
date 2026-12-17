import type { VaultCoreClient } from "./types.ts";

export type PasswordFixResult = "unchanged" | "changed" | "failed";

/**
 * Done → Back → password step Continue after the vault already exists.
 * An unchanged password returns to Done without calling the kernel; a changed
 * password goes through `vaultChangePassword`. Fail closed: a failure or a
 * missing adapter reports "failed" so the step stays on the password page.
 */
export async function applyPasswordFix(
  core: { vaultChangePassword?: VaultCoreClient["vaultChangePassword"] },
  committedPassword: string,
  nextPassword: string,
): Promise<PasswordFixResult> {
  if (nextPassword === committedPassword) {
    return "unchanged";
  }
  if (typeof core.vaultChangePassword !== "function") {
    return "failed";
  }
  try {
    await core.vaultChangePassword({
      oldPassword: committedPassword,
      newPassword: nextPassword,
    });
    return "changed";
  } catch {
    return "failed";
  }
}
