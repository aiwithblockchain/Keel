import type { VaultState } from "@keel/contracts";

/**
 * Network gate trigger for Home.
 *
 * The gate itself lives in keel-session and defaults to closed; the shared UI
 * calls `network_enable` on every visit to Home. The core closes the gate on
 * lock, so the UI never disables it. Calls are not latched: leaving Home for
 * Settings and coming back triggers another (idempotent) enable, and duplicate
 * calls for the same visit share one in-flight request.
 */
export interface HomeNetworkGate {
  enterHome(): Promise<void>;
}

export interface NetworkGateVisibility {
  bootReady: boolean;
  vaultState: VaultState;
  locked: boolean;
  screen: "home" | "settings" | "chat" | "requests" | "new";
}

/** Unlock is enough to reopen the gate, whichever page is mounted. */
export function isNetworkGateUnlocked(input: {
  bootReady: boolean;
  vaultState: VaultState;
  locked: boolean;
}): boolean {
  return (
    input.bootReady && input.vaultState === "unlocked" && !input.locked
  );
}

/** Onboarding, the lock screen and boot never open the gate. */
export function isNetworkGateHomeVisible(
  input: NetworkGateVisibility,
): boolean {
  return isNetworkGateUnlocked(input) && input.screen === "home";
}

export function createHomeNetworkGate(
  enable: (() => Promise<unknown>) | undefined,
  onError: (failure: unknown) => void = () => undefined,
): HomeNetworkGate {
  let inFlight: Promise<void> | null = null;
  return {
    enterHome() {
      if (!enable) {
        return Promise.resolve();
      }
      if (inFlight) {
        return inFlight;
      }
      const attempt = enable().then(
        () => undefined,
        (failure) => {
          onError(failure);
        },
      );
      inFlight = attempt;
      void attempt.finally(() => {
        if (inFlight === attempt) {
          inFlight = null;
        }
      });
      return attempt;
    },
  };
}
