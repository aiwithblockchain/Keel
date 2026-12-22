/**
 * UI-only session bootstrap.
 *
 * Entering the password unlocks the vault, and that is the sign-in: the kernel
 * session is derived from the unlocked vault, so a missing login token is just
 * a fresh launch. Bootstrap therefore signs in silently whenever the session is
 * not logged in; only a failed login falls back to the Sign in card. Login
 * calls are collapsed to one in flight so a bootstrap retry and a manual tap
 * cannot race two logins.
 */

export function shouldAutoLogin(input: {
  loggedIn: boolean;
  sessionInvalidated?: boolean;
}): boolean {
  return !input.loggedIn && input.sessionInvalidated !== true;
}

/**
 * Terminal close codes that mean this device's session was replaced or
 * revoked. The kernel publishes `ws-status` for them before `end_session`;
 * only these suppress the silent re-login.
 */
export const SESSION_ENDED_CLOSE_CODES = [4401, 4403, 4409] as const;

export function isSessionEndedCode(
  code: number | null | undefined,
): boolean {
  return (
    code !== undefined &&
    code !== null &&
    (SESSION_ENDED_CLOSE_CODES as readonly number[]).includes(code)
  );
}

export interface AutoLoginStatus {
  loggedIn: boolean;
  address?: string;
}

export type AutoLoginOutcome =
  | { outcome: "signed-in"; status: AutoLoginStatus }
  | { outcome: "failed"; code?: string; retryAfterMs?: number }
  | { outcome: "ended" };

/** Signs in a logged-out session; success carries the status, failure a code. */
export async function autoLoginIfNeeded(args: {
  status: () => Promise<AutoLoginStatus>;
  login: () => Promise<AutoLoginStatus>;
  isSessionInvalidated?: () => boolean;
}): Promise<AutoLoginOutcome> {
  if (args.isSessionInvalidated?.() === true) {
    return { outcome: "ended" };
  }
  const current = await args.status();
  if (args.isSessionInvalidated?.() === true) {
    return { outcome: "ended" };
  }
  if (!shouldAutoLogin({ loggedIn: current.loggedIn })) {
    return { outcome: "signed-in", status: current };
  }
  try {
    const result = await args.login();
    return result.loggedIn
      ? { outcome: "signed-in", status: result }
      : { outcome: "failed" };
  } catch (failure) {
    const error = failure as { code?: string; retryAfterMs?: number } | null;
    const code = error?.code;
    if (!code) {
      return { outcome: "failed" };
    }
    return error?.retryAfterMs !== undefined
      ? { outcome: "failed", code, retryAfterMs: error.retryAfterMs }
      : { outcome: "failed", code };
  }
}

/**
 * The RATE_LIMITED cooldown, as an absolute instant. A missing or unusable
 * `retryAfterMs` means the server asked for no wait: the copy stays generic
 * and Retry is not disabled (we never invent a cooldown).
 */
export function rateLimitUntil(
  retryAfterMs: number | undefined,
  nowMs: number,
): number | null {
  if (
    typeof retryAfterMs !== "number" ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs <= 0
  ) {
    return null;
  }
  return nowMs + retryAfterMs;
}

/** Milliseconds left before another attempt is allowed; 0 means retry now. */
export function rateLimitRemaining(
  untilMs: number | null,
  nowMs: number,
): number {
  if (untilMs === null) {
    return 0;
  }
  return Math.max(0, untilMs - nowMs);
}

/** m:ss for the wait copy; whole seconds, rounded up. */
export function rateLimitClock(remainingMs: number): string {
  const total = Math.ceil(Math.max(0, remainingMs) / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** The login rate-limit wait survives screen remounts in this process. */
let loginCooldownUntilMemory: number | null = null;

export function readLoginCooldownUntil(): number | null {
  return loginCooldownUntilMemory;
}

export function rememberLoginCooldownUntil(until: number | null): void {
  loginCooldownUntilMemory = until;
}

/** Concurrent callers share one promise; a settled call can run again. */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (!inFlight) {
      inFlight = run().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}
