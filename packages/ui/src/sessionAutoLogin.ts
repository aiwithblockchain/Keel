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

export function shouldAutoLogin(input: { loggedIn: boolean }): boolean {
  return !input.loggedIn;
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
  | { outcome: "failed"; code?: string };

/** Signs in a logged-out session; success carries the status, failure a code. */
export async function autoLoginIfNeeded(args: {
  status: () => Promise<AutoLoginStatus>;
  login: () => Promise<AutoLoginStatus>;
}): Promise<AutoLoginOutcome> {
  const current = await args.status();
  if (!shouldAutoLogin({ loggedIn: current.loggedIn })) {
    return { outcome: "signed-in", status: current };
  }
  try {
    const result = await args.login();
    return result.loggedIn
      ? { outcome: "signed-in", status: result }
      : { outcome: "failed" };
  } catch (failure) {
    const code = (failure as { code?: string } | null)?.code;
    return code ? { outcome: "failed", code } : { outcome: "failed" };
  }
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
