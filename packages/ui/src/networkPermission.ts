/**
 * Neutral "can't connect" state machine (problem 11 / fix4).
 *
 * It answers only how to present a failed network operation; it never decides
 * whether to log in, never pauses or resumes the outbox, and never writes the
 * database or a diagnostic payload. The UI starts it after unlock, retries on
 * an explicit tap, and silently rechecks once when the app returns from the
 * system settings. Probe results only move this machine; sending resumes only
 * through the existing outbox path.
 *
 * It has no dependency on the session store or the network gate: orchestration
 * lives in `KeelApp`.
 */

export type NetworkPermissionState =
  | "unknown"
  | "ready"
  | "prompting"
  | "probing"
  | "restricted"
  | "blocked";

export interface NetworkPermissionView {
  state: NetworkPermissionState;
  /** The neutral dialog is on screen; the judgment lives in `state`. */
  dialogOpen: boolean;
}

export interface NetworkPermissionDeps {
  /**
   * True when the API host answered at all (including an HTTP error), false
   * when it clearly did not, null when the probe itself could not answer
   * (command error, invoke failure). A null answer never prompts.
   */
  probe(): Promise<boolean | null>;
  /**
   * iOS-only internal signal. `true` = wireless data is restricted, `false` =
   * it is not, `null` = no usable signal (Android, Wi-Fi-only, read failure).
   * Never surfaces as user-visible "permission" wording.
   */
  readRestricted?(): Promise<boolean | null>;
  /**
   * iOS-only first-use signal: true while the OS has not answered the initial
   * wireless-data prompt for Keel. A failed probe during that window cannot
   * conclude the network is blocked; the automatic path records the judgment
   * without opening the dialog or spending its once-per-process prompt. It is
   * re-read once after that judgment: if the answer arrived while the probe
   * was in flight, one silent `active` recheck runs after the attempt releases
   * its in-flight slot. Any error or a missing provider counts as false. On
   * Wi-Fi-only iPads this signal can stay true permanently (environment
   * observation; no shell change): Retry and the foreground recheck still work.
   */
  wirelessPromptPending?(): Promise<boolean>;
  /** Called on every transition into `ready` (drives one bootstrap). */
  onReady?(): void;
  /** Test seam; defaults to `setTimeout`. */
  wait?(ms: number): Promise<void>;
}

/** Settings-return recheck debounce. */
export const APP_ACTIVE_DEBOUNCE_MS = 300;

export interface NetworkPermission {
  subscribe(listener: () => void): () => void;
  getView(): NetworkPermissionView;
  /** Trigger ①: first network need after unlock; auto-opens at most once. */
  start(): Promise<void>;
  /** Trigger ②: the user tapped Retry; a failure may open the dialog again. */
  retry(): Promise<void>;
  /** Trigger ③: back from the system settings; silent, failed states only. */
  onAppActive(): Promise<void>;
  /** A real business request failed with `NETWORK` after a ready state. */
  noteNetworkFailure(): Promise<void>;
  /**
   * Confirms a business success that completed a server round trip. Local
   * session events and login results are never evidence; this does not fire
   * `onReady`.
   */
  markReady(): void;
  /** "Later": closes the dialog without changing the judgment. */
  dismiss(): void;
  /** Lock: forget the current judgment; keep the once-per-process prompt. */
  reset(): void;
}

type Trigger = "auto" | "retry" | "active";

const READY_LISTENERS = new Set<() => void>();
const FAILURE_LISTENERS = new Set<() => void>();

/** Broadcasts "the network is usable again" to screens that own retries. */
export function notifyNetworkReady(): void {
  for (const listener of [...READY_LISTENERS]) {
    listener();
  }
}

export function subscribeNetworkReady(listener: () => void): () => void {
  READY_LISTENERS.add(listener);
  return () => {
    READY_LISTENERS.delete(listener);
  };
}

/**
 * A screen's real request failed with `NETWORK`; `KeelApp` lets the machine
 * re-judge once. The error code itself stays the screen's to present.
 */
export function notifyNetworkFailure(): void {
  for (const listener of [...FAILURE_LISTENERS]) {
    listener();
  }
}

export function subscribeNetworkFailure(listener: () => void): () => void {
  FAILURE_LISTENERS.add(listener);
  return () => {
    FAILURE_LISTENERS.delete(listener);
  };
}

let shared: NetworkPermission | null = null;

/** `KeelApp` owns the instance; screens only reach it through the helpers. */
export function registerNetworkPermission(
  instance: NetworkPermission | null,
): void {
  shared = instance;
}

export type NetworkRetryResult =
  | "ready"
  | "failed"
  | "unknown"
  | "unavailable";

/**
 * A screen's own "Retry" (the in-chat network error page) asks for the same
 * probe the dialog uses; success re-runs that screen's bootstrap through
 * {@link notifyNetworkReady}, failure opens the shared dialog. The result
 * tells a screen how the probe settled so it can refresh once, leave the
 * error page for the dialog, or fall back locally when no probe can answer.
 */
export async function retryNetworkPermission(): Promise<NetworkRetryResult> {
  const machine = shared;
  if (!machine) {
    return "unavailable";
  }
  try {
    await machine.retry();
  } catch {
    return "unknown";
  }
  const { state } = machine.getView();
  if (state === "ready") {
    return "ready";
  }
  if (state === "restricted" || state === "blocked" || state === "prompting") {
    return "failed";
  }
  return "unknown";
}

/**
 * A confirmed server round trip: network is usable and a pending probe is
 * void. Local session events and login results are never evidence, and this
 * does not trigger `onReady`.
 */
export function markNetworkReady(): void {
  shared?.markReady();
}

export function createNetworkPermission(
  deps: NetworkPermissionDeps,
): NetworkPermission {
  const wait =
    deps.wait ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const listeners = new Set<() => void>();
  let view: NetworkPermissionView = { state: "unknown", dialogOpen: false };
  // Spent once per process: only the first automatic check may open the
  // dialog. A user tap on Retry may always open it again.
  let autoPrompted = false;
  // The internal judgment behind an open dialog; `prompting` never survives
  // the dialog, so "Later" restores the judgment it was based on.
  let judgment: "restricted" | "blocked" | null = null;
  let inFlight: Promise<void> | null = null;
  // A lock invalidates whatever a run in flight was about to publish.
  let generation = 0;

  function publish(state: NetworkPermissionState, dialogOpen: boolean): void {
    if (view.state === state && view.dialogOpen === dialogOpen) {
      return;
    }
    view = { state, dialogOpen };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  async function readRestricted(): Promise<boolean | null> {
    if (!deps.readRestricted) {
      return null;
    }
    try {
      return await deps.readRestricted();
    } catch {
      return null;
    }
  }

  async function readWirelessPromptPending(): Promise<boolean> {
    if (!deps.wirelessPromptPending) {
      return false;
    }
    try {
      return await deps.wirelessPromptPending();
    } catch {
      return false;
    }
  }

  function run(trigger: Trigger): Promise<void> {
    if (inFlight) {
      return inFlight;
    }
    const gen = generation;
    const auto = trigger === "auto";
    const openOnFailure = trigger === "retry" || (auto && !autoPrompted);
    // Unlock never prompts before the probe settles; only an explicit failed
    // judgment opens the dialog.
    publish("probing", false);
    let recheckAfterFlight = false;
    let attempt: Promise<void> = Promise.resolve();
    attempt = (async () => {
      const [restricted, reachable, promptPending] = await Promise.all([
        readRestricted(),
        deps.probe().catch(() => null),
        readWirelessPromptPending(),
      ]);
      if (gen !== generation) {
        return;
      }
      if (reachable === null) {
        // The probe could not answer: no conclusion, no dialog.
        publish("unknown", false);
        return;
      }
      if (reachable) {
        publish("ready", false);
        deps.onReady?.();
        return;
      }
      const failed: "restricted" | "blocked" =
        restricted === true ? "restricted" : "blocked";
      judgment = failed;
      if (auto && promptPending) {
        // The first-use wireless-data prompt may still be waiting for an
        // answer: a failed probe is not a conclusion. Stay silent and keep
        // the once-per-process automatic dialog unspent.
        publish(failed, false);
        // Re-read once: if the user answered while the probe was in flight,
        // schedule one silent recheck after this attempt releases inFlight.
        const stillPending = await readWirelessPromptPending();
        if (gen === generation && !stillPending) {
          recheckAfterFlight = true;
        }
        return;
      }
      if (trigger === "active" || !openOnFailure) {
        // Silent recheck: refresh the judgment, never reopen the dialog.
        publish(failed, false);
        return;
      }
      if (auto) {
        autoPrompted = true;
      }
      publish("prompting", true);
    })()
      .finally(() => {
        if (inFlight === attempt) {
          inFlight = null;
        }
      })
      .then(async () => {
        // Runs after finally released inFlight. Same-generation and reentry-
        // safe: reset() invalidates the generation, and run("active") joins an
        // already in-flight attempt instead of stacking another probe.
        if (recheckAfterFlight && gen === generation) {
          recheckAfterFlight = false;
          await run("active");
        }
      });
    inFlight = attempt;
    return attempt;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getView() {
      return view;
    },
    start() {
      if (view.state === "ready" || view.state === "prompting") {
        return inFlight ?? Promise.resolve();
      }
      return run("auto");
    },
    retry() {
      return run("retry");
    },
    async onAppActive() {
      if (view.state !== "restricted" && view.state !== "blocked") {
        return;
      }
      await wait(APP_ACTIVE_DEBOUNCE_MS);
      if (view.state !== "restricted" && view.state !== "blocked") {
        return;
      }
      await run("active");
    },
    noteNetworkFailure() {
      if (view.state === "ready" || view.state === "unknown") {
        return run("auto");
      }
      return inFlight ?? Promise.resolve();
    },
    markReady() {
      // Only a confirmed server round trip reaches here; it outranks a probe
      // still in flight and never fires onReady.
      generation += 1;
      inFlight = null;
      judgment = null;
      publish("ready", false);
    },
    dismiss() {
      if (view.dialogOpen) {
        publish(judgment ?? "blocked", false);
      }
    },
    reset() {
      generation += 1;
      inFlight = null;
      judgment = null;
      publish("unknown", false);
    },
  };
}
