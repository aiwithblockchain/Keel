import { MIN_PASSWORD_CHARS } from "@keel/contracts";

export { MIN_PASSWORD_CHARS };

/** Counts Unicode scalar values, matching the core's `chars().count()`. */
export function passwordLength(password: string): number {
  return Array.from(password).length;
}

export function isPasswordLongEnough(password: string): boolean {
  return passwordLength(password) >= MIN_PASSWORD_CHARS;
}
