import type { CommandError } from "@keel/contracts";

import type { Strings } from "./i18n.ts";

/**
 * Pure validation and error-copy helpers for the vault forms on the settings
 * page. Kept free of React so node tests can cover them directly.
 */

export interface PasswordChangeInput {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export interface DuressEnableInput {
  password: string;
  duressPassword: string;
  confirmPassword: string;
}

export type VaultFormProblem = "tooShort" | "mismatch" | "sameAsPassword";

export const MIN_PASSWORD_LENGTH = 8;

export function validatePasswordChange(
  input: PasswordChangeInput,
): VaultFormProblem | null {
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    return "tooShort";
  }
  if (input.newPassword !== input.confirmPassword) {
    return "mismatch";
  }
  return null;
}

export function validateDuressEnable(
  input: DuressEnableInput,
): VaultFormProblem | null {
  if (input.duressPassword.length < MIN_PASSWORD_LENGTH) {
    return "tooShort";
  }
  if (input.duressPassword === input.password) {
    return "sameAsPassword";
  }
  if (input.duressPassword !== input.confirmPassword) {
    return "mismatch";
  }
  return null;
}

export function vaultFormProblemMessage(
  problem: VaultFormProblem,
  t: Strings,
): string {
  switch (problem) {
    case "tooShort":
      return t.settings.invalidPassword;
    case "mismatch":
      return t.settings.passwordMismatch;
    case "sameAsPassword":
      return t.settings.duressSameAsPassword;
  }
}

/**
 * Maps a command failure from the kernel. The kernel self-checks the password,
 * so AUTH_FAILED means the current password was wrong and INVALID_INPUT covers
 * an under-length new password or one equal to the duress password.
 */
export function vaultCommandError(failure: CommandError, t: Strings): string {
  switch (failure?.code) {
    case "AUTH_FAILED":
      return t.settings.wrongPassword;
    case "INVALID_INPUT":
      return t.settings.invalidPassword;
    default:
      return t.settings.actionFailed;
  }
}
