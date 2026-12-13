/**
 * UI-only session bootstrap.
 *
 * After a vault unlock the app belongs in Chats, not on a second "Sign in"
 * card: the kernel session is derived from the unlocked vault, so a missing
 * login token is normally just a fresh launch. The one exception is a user who
 * chose Log out, which is persisted here so a restart or a re-unlock cannot
 * silently sign them back in. Login calls are collapsed to one in flight so a
 * bootstrap retry and a manual tap cannot race two logins.
 */

export const EXPLICIT_SIGN_OUT_KEY = "keel.session.explicitly-signed-out";

export interface SessionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Missing storage (private mode, quota) reads as "not signed out". */
export function explicitlySignedOut(
  storage: SessionStorage | null,
): boolean {
  if (!storage) {
    return false;
  }
  try {
    return storage.getItem(EXPLICIT_SIGN_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function setExplicitlySignedOut(
  storage: SessionStorage | null,
  value: boolean,
): void {
  if (!storage) {
    return;
  }
  try {
    if (value) {
      storage.setItem(EXPLICIT_SIGN_OUT_KEY, "1");
    } else {
      storage.removeItem(EXPLICIT_SIGN_OUT_KEY);
    }
  } catch {
    // Keep the in-memory decision for this launch; the next launch retries.
  }
}

export function shouldAutoLogin(input: {
  loggedIn: boolean;
  explicitlySignedOut: boolean;
}): boolean {
  return !input.loggedIn && !input.explicitlySignedOut;
}

export type AutoLoginOutcome = "signed-in" | "signed-out" | "failed";

/**
 * Reads the session once and signs in only when the user never logged out.
 * A refused or failed login falls back to the Sign in card; nothing throws.
 */
export async function autoLoginIfNeeded(args: {
  status: () => Promise<{ loggedIn: boolean }>;
  explicitlySignedOut: boolean;
  login: () => Promise<{ loggedIn: boolean }>;
}): Promise<AutoLoginOutcome> {
  const current = await args.status();
  if (
    !shouldAutoLogin({
      loggedIn: current.loggedIn,
      explicitlySignedOut: args.explicitlySignedOut,
    })
  ) {
    return current.loggedIn ? "signed-in" : "signed-out";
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

export function browserSessionStorage(): SessionStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}
