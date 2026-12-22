import type { AppState, NetworkProbeResponse, PlatformKind } from "@keel/contracts";

export type OnboardingNetworkPromptState =
  | "idle"
  | "intro"
  | "probing"
  | "reachable"
  | "unreachable"
  | "dismissed";

export type OnboardingNetworkPromptVisibleState =
  | "intro"
  | "probing"
  | "unreachable";

export const ONBOARDING_NETWORK_PROBE_DEADLINE_MS = 5000;
export const ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS = 300;

export function onboardingNetworkPromptAvailable(
  kind: PlatformKind,
  probe: (() => Promise<NetworkProbeResponse>) | undefined,
): boolean {
  return kind === "ios" && typeof probe === "function";
}

export function isOnboardingNetworkPromptVisible(
  state: OnboardingNetworkPromptState,
): state is OnboardingNetworkPromptVisibleState {
  return state === "intro" || state === "probing" || state === "unreachable";
}

export interface OnboardingNetworkPromptDeps {
  probe(): Promise<NetworkProbeResponse>;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface OnboardingNetworkPromptController {
  getState(): OnboardingNetworkPromptState;
  subscribe(listener: () => void): () => void;
  requestIntro(): boolean;
  continueFromIntro(): void;
  retry(): void;
  later(): void;
  onAppState(state: AppState): void;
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
  let lastAppState: AppState | null = null;
  let currentAttempt: { cancel(): void } | null = null;
  let debounceTimer: unknown = null;
  let debounceArmed = false;

  function publish(next: OnboardingNetworkPromptState): void {
    if (viewState === next) {
      return;
    }
    viewState = next;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function clearDebounce(): void {
    if (debounceArmed) {
      clearTimer(debounceTimer);
      debounceTimer = null;
      debounceArmed = false;
    }
  }

  function cancelAttempt(): void {
    const attempt = currentAttempt;
    currentAttempt = null;
    attempt?.cancel();
  }

  function finishAttempt(
    attempt: { cancel(): void },
    reachable: boolean,
  ): void {
    if (currentAttempt !== attempt) {
      return;
    }
    currentAttempt = null;
    if (viewState === "probing") {
      publish(reachable ? "reachable" : "unreachable");
      return;
    }
    if (viewState === "unreachable" && reachable) {
      publish("reachable");
    }
  }

  function launchProbe(): void {
    if (currentAttempt) {
      return;
    }
    let settled = false;
    let timerHandle: unknown = null;
    let timerArmed = false;
    let resolveOutcome: ((reachable: boolean) => void) | null = null;
    const outcome = new Promise<boolean>((resolve) => {
      resolveOutcome = resolve;
    });
    const clearDeadline = () => {
      if (timerArmed) {
        clearTimer(timerHandle);
        timerHandle = null;
        timerArmed = false;
      }
    };
    const settle = (reachable: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearDeadline();
      resolveOutcome?.(reachable);
    };
    const attempt = {
      cancel() {
        if (settled) {
          return;
        }
        settled = true;
        clearDeadline();
        resolveOutcome?.(false);
      },
    };
    currentAttempt = attempt;
    timerHandle = setTimer(
      () => settle(false),
      ONBOARDING_NETWORK_PROBE_DEADLINE_MS,
    );
    timerArmed = true;
    if (settled) {
      clearDeadline();
    }
    try {
      const probe = deps.probe();
      Promise.resolve(probe).then(
        (response) => settle(response?.reachable === true),
        () => settle(false),
      );
    } catch {
      settle(false);
    }
    void outcome.then((reachable) => finishAttempt(attempt, reachable));
  }

  function runVisibleProbe(): void {
    clearDebounce();
    publish("probing");
    launchProbe();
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
    requestIntro() {
      if (viewState !== "idle") {
        return false;
      }
      publish("intro");
      return true;
    },
    continueFromIntro() {
      if (viewState !== "intro") {
        return;
      }
      runVisibleProbe();
    },
    retry() {
      if (viewState !== "unreachable") {
        return;
      }
      runVisibleProbe();
    },
    later() {
      if (!isOnboardingNetworkPromptVisible(viewState)) {
        return;
      }
      cancelAttempt();
      clearDebounce();
      publish("dismissed");
    },
    onAppState(appState) {
      if (appState === "background") {
        lastAppState = "background";
        clearDebounce();
        return;
      }
      const wasBackground = lastAppState === "background";
      lastAppState = "active";
      if (!wasBackground || viewState !== "unreachable") {
        return;
      }
      clearDebounce();
      debounceTimer = setTimer(() => {
        debounceTimer = null;
        debounceArmed = false;
        if (viewState !== "unreachable" || currentAttempt) {
          return;
        }
        launchProbe();
      }, ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS);
      debounceArmed = true;
    },
    dispose() {
      cancelAttempt();
      clearDebounce();
      listeners.clear();
      lastAppState = null;
    },
  };
}
