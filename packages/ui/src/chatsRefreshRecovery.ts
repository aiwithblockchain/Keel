/**
 * Bounded silent-retry policy for conversation-list refresh failures.
 *
 * iOS can return `INTERNAL` while the shell is still applying the foreground
 * unpause to the SQLite background-pause gate (`DbError::Paused` maps to
 * `INTERNAL` in the kernel contract), and `NETWORK` / `VAULT_LOCKED` can land
 * briefly during unlock or reconnect. A cached list must not flash an error
 * card for those transient failures; a cold start without cache retries too,
 * but still surfaces a genuine failure once the bounded attempts are spent.
 */

export const REFRESH_RETRY_DELAYS_MS = [200, 500, 1000, 2000] as const;

export const TRANSIENT_REFRESH_ERROR_CODES = [
  "INTERNAL",
  "NETWORK",
  "VAULT_LOCKED",
] as const;

export type RefreshFailureAction = "retry" | "cached-hint" | "full-error";

export interface RefreshFailureDecision {
  action: RefreshFailureAction;
  code: string;
  delayMs?: number;
  nextAttempt?: number;
}

export function normalizeRefreshErrorCode(code: string | undefined): string {
  return code || "INTERNAL";
}

export function isTransientRefreshError(code: string | undefined): boolean {
  return (TRANSIENT_REFRESH_ERROR_CODES as readonly string[]).includes(
    normalizeRefreshErrorCode(code),
  );
}

export function decideRefreshFailure(input: {
  hasCache: boolean;
  code?: string;
  attempt: number;
}): RefreshFailureDecision {
  const code = normalizeRefreshErrorCode(input.code);
  const attempt =
    Number.isFinite(input.attempt) && input.attempt > 0
      ? Math.floor(input.attempt)
      : 0;
  if (
    isTransientRefreshError(code) &&
    attempt < REFRESH_RETRY_DELAYS_MS.length
  ) {
    return {
      action: "retry",
      code,
      delayMs: REFRESH_RETRY_DELAYS_MS[attempt],
      nextAttempt: attempt + 1,
    };
  }
  return {
    action: input.hasCache ? "cached-hint" : "full-error",
    code,
  };
}
