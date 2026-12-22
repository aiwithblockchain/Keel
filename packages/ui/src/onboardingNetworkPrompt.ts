import type {
  NetworkProbeResponse,
  PermissionState,
  PlatformKind,
} from "@keel/contracts";

export type OnboardingNetworkPromptState = "idle" | "intro" | "done";

export type OnboardingNetworkPromptVisibleState = "intro";

export type OnboardingNetworkPromptEntry = "intro" | "proceed";

export type OnboardingNetworkPermissionDecision =
  | "pending"
  | "granted"
  | "restricted"
  | "unavailable";

export const ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS = 1000;

export function onboardingNetworkPromptAvailable(
  kind: PlatformKind,
  probe: (() => Promise<NetworkProbeResponse>) | undefined,
): boolean {
  return kind === "ios" && typeof probe === "function";
}

/**
 * Maps the read-only cellularData permission read to the onboarding entry
 * decision. Only an explicit unanswered state may show the intro card; a
 * granted or restricted/denied answer skips it, and unsupported/failed reads
 * fall back to the local flow without flashing the card.
 */
export function onboardingNetworkPermissionDecision(
  state: PermissionState | null | undefined,
): OnboardingNetworkPermissionDecision {
  if (!state || state.supported !== true) {
    return "unavailable";
  }
  switch (state.status) {
    case "unknown":
    case "notDetermined":
      return "pending";
    case "granted":
      return "granted";
    case "restricted":
    case "denied":
      return "restricted";
    default:
      return "unavailable";
  }
}

export function isOnboardingNetworkPromptVisible(
  state: OnboardingNetworkPromptState,
): state is OnboardingNetworkPromptVisibleState {
  return state === "intro";
}

export interface OnboardingNetworkPromptDeps {
  probe(): Promise<NetworkProbeResponse>;
  /** Read-only OS permission state; never triggers a system prompt. */
  readPermission(): Promise<PermissionState>;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface OnboardingNetworkPromptController {
  getState(): OnboardingNetworkPromptState;
  subscribe(listener: () => void): () => void;
  /**
   * Resolves the first create/import entry without flashing the intro card.
   * `"intro"` means the card is visible and the caller waits for Continue or
   * Later; `"proceed"` means the local flow starts immediately (permission
   * already answered, read failure, or the prompt was already spent).
   */
  requestEntry(): Promise<OnboardingNetworkPromptEntry>;
  continueFromIntro(): void;
  later(): void;
  dispose(): void;
}

export function createOnboardingNetworkPromptController(
  deps: OnboardingNetworkPromptDeps,
): OnboardingNetworkPromptController {
  const setTimer =
    deps.setTimer ??
    ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));
  const listeners = new Set<() => void>();
  let viewState: OnboardingNetworkPromptState = "idle";
  let permissionAttempt: { cancel(): void } | null = null;
  let permissionToken = 0;
  let entryPromise: Promise<OnboardingNetworkPromptEntry> | null = null;

  function publish(next: OnboardingNetworkPromptState): void {
    if (viewState === next) {
      return;
    }
    viewState = next;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function readPermission(): Promise<OnboardingNetworkPermissionDecision> {
    return new Promise((resolve) => {
      let settled = false;
      let timerHandle: unknown = null;
      let timerArmed = false;
      let attempt: { cancel(): void } | null = null;
      const finish = (decision: OnboardingNetworkPermissionDecision) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timerArmed) {
          clearTimer(timerHandle);
          timerHandle = null;
          timerArmed = false;
        }
        if (permissionAttempt === attempt) {
          permissionAttempt = null;
        }
        resolve(decision);
      };
      attempt = {
        cancel() {
          finish("unavailable");
        },
      };
      permissionAttempt = attempt;
      timerHandle = setTimer(
        () => finish("unavailable"),
        ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS,
      );
      timerArmed = true;
      if (settled) {
        clearTimer(timerHandle);
        timerHandle = null;
        timerArmed = false;
      }
      try {
        Promise.resolve(deps.readPermission()).then(
          (state) =>
            finish(onboardingNetworkPermissionDecision(state)),
          () => finish("unavailable"),
        );
      } catch {
        finish("unavailable");
      }
    });
  }

  function cancelPermissionRead(): void {
    permissionToken += 1;
    const attempt = permissionAttempt;
    permissionAttempt = null;
    attempt?.cancel();
    entryPromise = null;
  }

  return {
    getState() {
      return viewState;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    requestEntry() {
      if (viewState === "intro") {
        return Promise.resolve("intro");
      }
      if (viewState !== "idle" || entryPromise) {
        return entryPromise ?? Promise.resolve("proceed");
      }
      const token = permissionToken + 1;
      permissionToken = token;
      const pending = readPermission().then(
        (decision): OnboardingNetworkPromptEntry => {
          if (token !== permissionToken) {
            return "proceed";
          }
          if (decision === "pending") {
            publish("intro");
            return "intro";
          }
          publish("done");
          return "proceed";
        },
      );
      entryPromise = pending;
      void pending.then(
        () => {
          if (entryPromise === pending) {
            entryPromise = null;
          }
        },
        () => {
          if (entryPromise === pending) {
            entryPromise = null;
          }
        },
      );
      return pending;
    },
    continueFromIntro() {
      if (viewState !== "intro") {
        return;
      }
      publish("done");
      try {
        const probe = deps.probe();
        void Promise.resolve(probe).catch(() => undefined);
      } catch {
        // The probe is fire-and-forget; local create/import never waits on it.
      }
    },
    later() {
      if (viewState !== "intro") {
        return;
      }
      publish("done");
    },
    dispose() {
      cancelPermissionRead();
      listeners.clear();
    },
  };
}
