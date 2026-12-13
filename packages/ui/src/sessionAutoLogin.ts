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

export type AutoLoginOutcome = "signed-in" | "signed-out" | "failed";

/** Signs in a logged-out session; a failure falls back to the Sign in card. */
export async function autoLoginIfNeeded(args: {
  status: () => Promise<{ loggedIn: boolean }>;
  login: () => Promise<{ loggedIn: boolean }>;
}): Promise<AutoLoginOutcome> {
  const current = await args.status();
  if (!shouldAutoLogin({ loggedIn: current.loggedIn })) {
    return "signed-in";
  }
  try {
    const result = await args.login();
    return result.loggedIn ? "signed-in" : "failed";
  } catch {
    return "failed";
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
