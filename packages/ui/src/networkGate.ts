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
  /** Manual retry after the automatic backoff schedule gave up. */
  retry(): Promise<void>;
}

export type NetworkGateStatus = "pending" | "failed" | "ready";

/** Short backoff before each automatic retry; three retries, then manual. */
export const NETWORK_GATE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export interface NetworkGateOptions {
  /** Test seam; defaults to {@link NETWORK_GATE_RETRY_DELAYS_MS}. */
  retryDelaysMs?: readonly number[];
  /** Test seam; defaults to `setTimeout`. */
  wait?: (ms: number) => Promise<void>;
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
  onStatus: (status: NetworkGateStatus) => void = () => undefined,
  options: NetworkGateOptions = {},
): HomeNetworkGate {
  const delays = options.retryDelaysMs ?? NETWORK_GATE_RETRY_DELAYS_MS;
  const wait =
    options.wait ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  let inFlight: Promise<void> | null = null;

  // Only `network_enable` is retried; nothing here touches the permission
  // center or triggers a system permission prompt again.
  function run(): Promise<void> {
    if (!enable) {
      return Promise.resolve();
    }
    const attempt = (async () => {
      onStatus("pending");
      let lastFailure: unknown = null;
      for (let index = 0; ; index += 1) {
        try {
          await enable();
          onStatus("ready");
          return;
        } catch (failure) {
          lastFailure = failure;
          // Surface the manual entry on the first failure; the backoff below
          // keeps retrying in the background without hiding it again.
          if (index === 0) {
            onStatus("failed");
          }
        }
        if (index >= delays.length) {
          break;
        }
        await wait(delays[index]);
      }
      onError(lastFailure);
    })();
    inFlight = attempt;
    void attempt.finally(() => {
      if (inFlight === attempt) {
        inFlight = null;
      }
    });
    return attempt;
  }

  return {
    enterHome() {
      return inFlight ?? run();
    },
    retry() {
      return inFlight ?? run();
    },
  };
}
