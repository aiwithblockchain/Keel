export const ERROR_CODES = [
  "INVALID_INPUT",
  "VAULT_UNINITIALIZED",
  "VAULT_LOCKED",
  "AUTH_FAILED",
  "AUTH_BACKOFF",
  "BIOMETRIC_UNAVAILABLE",
  "BIOMETRIC_CANCELLED",
  "BIOMETRIC_KEY_INVALIDATED",
  "BIOMETRIC_LOCKOUT",
  "PUSH_UNAVAILABLE",
  "NOTIFICATION_DENIED",
  "NETWORK",
  "MEMBERSHIP_REQUIRED",
  "NOT_FOUND",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface CommandError {
  code: ErrorCode;
  message?: string;
  retryAfterMs?: number;
}
