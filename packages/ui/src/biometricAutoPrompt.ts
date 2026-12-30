import type { AttemptStore } from "./biometricAttempts.ts";

export type AutoBiometricOutcome =
  | "unlocked"
  | "cancelled"
  | "failed"
  | "lockout"
  | "invalidated"
  | "uninitialized";

export type AutoBiometricPhase =
  | "idle"
  | "waiting"
  | "checking"
  | "prompting"
  | "consumed";

export type AutoBiometricSettleResult = "consumed" | "retryable" | "stale";

export interface AutoBiometricSnapshot {
  phase: AutoBiometricPhase;
  attemptId: number | null;
  consumed: boolean;
  prompting: boolean;
  restored: boolean;
}

export interface AutoBiometricControllerOptions {
  isForeground: () => boolean;
  /** Schedules the stable-active recheck; returns a cancel function. */
  scheduleCheck: (check: () => void) => () => void;
  onPrompt: (attemptId: number) => void;
  onChange?: () => void;
  /** Persistent slot for soft lock; survives remounts/WebView reloads. */
  store?: AttemptStore;
}

/**
 * Pure-ish state machine for automatic biometric prompting.
 *
 * - Never calls onPrompt until the environment is stably foreground.
 * - Sets the attempt flag synchronously before onPrompt.
 * - A cancellation caused by leaving the foreground is retryable and does not
 *   consume the attempt; an in-foreground cancellation is consumed.
 * - Persistent storage keeps a consumed/attempting soft lock from prompting
 *   again after a remount or WebView reload.
 * - No listener/timer ownership lives here beyond the injected check handle.
 */
export class AutoBiometricController {
  private readonly isForeground: () => boolean;
  private readonly scheduleCheck: (check: () => void) => () => void;
  private readonly onPrompt: (attemptId: number) => void;
  private readonly onChange: () => void;
  private readonly store?: AttemptStore;

  private attached = false;
  private enabled = false;
  private key: string | null = null;
  private phase: AutoBiometricPhase = "idle";
  private consumed = false;
  private restored = false;
  private currentAttemptId: number | null = null;
  private nextAttemptId = 0;
  private checkId = 0;
  private cancelScheduled: (() => void) | null = null;
  private leftForegroundDuringPrompt = false;

  constructor(options: AutoBiometricControllerOptions) {
    this.isForeground = options.isForeground;
    this.scheduleCheck = options.scheduleCheck;
    this.onPrompt = options.onPrompt;
    this.onChange = options.onChange ?? (() => undefined);
    this.store = options.store;
  }

  snapshot(): AutoBiometricSnapshot {
    return {
      phase: this.phase,
      attemptId: this.currentAttemptId,
      consumed: this.consumed,
      prompting: this.phase === "prompting",
      restored: this.restored,
    };
  }

  attach(): void {
    this.attached = true;
  }

  configure(enabled: boolean, key: string): void {
    if (!this.attached) {
      return;
    }
    this.enabled = enabled;
    if (this.key !== key) {
      this.cancelPendingCheck();
      this.key = key;
      this.phase = "idle";
      this.currentAttemptId = null;
      this.leftForegroundDuringPrompt = false;
      this.consumed = false;
      this.restored = false;
      const marker = this.store?.read() ?? null;
      if (marker !== null) {
        this.consumed = true;
        this.restored = true;
        this.phase = "consumed";
      }
      this.notify();
    }
    if (!enabled) {
      this.cancelPendingCheck();
      if (this.phase === "waiting" || this.phase === "checking") {
        this.phase = "idle";
        this.notify();
      }
      return;
    }
    if (this.consumed) {
      return;
    }
    if (this.phase === "idle") {
      this.phase = "waiting";
      this.notify();
    }
    this.scheduleIfForeground();
  }

  refreshForeground(): void {
    if (!this.attached) {
      return;
    }
    const foreground = this.isForeground();
    if (this.phase === "prompting") {
      if (!foreground) {
        this.leftForegroundDuringPrompt = true;
      }
      return;
    }
    if (!this.enabled || this.consumed) {
      return;
    }
    if (this.phase === "checking" && !foreground) {
      this.cancelPendingCheck();
      this.phase = "waiting";
      this.notify();
      return;
    }
    if (this.phase === "waiting") {
      this.scheduleIfForeground();
    }
  }

  settle(
    attemptId: number,
    outcome: AutoBiometricOutcome,
  ): AutoBiometricSettleResult {
    if (
      !this.attached ||
      this.phase !== "prompting" ||
      this.currentAttemptId !== attemptId
    ) {
      return "stale";
    }
    const backgroundInterrupted =
      this.leftForegroundDuringPrompt || !this.isForeground();
    this.currentAttemptId = null;
    this.leftForegroundDuringPrompt = false;
    if (outcome === "cancelled" && backgroundInterrupted) {
      // iOS systemCancel/appCancel (and Android CANCELED/TIMEOUT) arrive when
      // a transition leaves the foreground. Do not treat that as the user
      // choosing password: re-arm and prompt again when foreground returns.
      this.phase = "waiting";
      this.consumed = false;
      this.restored = false;
      this.store?.clear();
      this.notify();
      if (this.enabled) {
        this.scheduleIfForeground();
      }
      return "retryable";
    }
    this.phase = "consumed";
    this.consumed = true;
    this.restored = false;
    this.store?.write("consumed");
    this.notify();
    return "consumed";
  }

  consume(): void {
    if (this.phase === "consumed" && this.consumed) {
      this.store?.write("consumed");
      return;
    }
    this.cancelPendingCheck();
    this.currentAttemptId = null;
    this.leftForegroundDuringPrompt = false;
    this.phase = "consumed";
    this.consumed = true;
    this.restored = false;
    this.store?.write("consumed");
    this.notify();
  }

  detach(): void {
    this.attached = false;
    this.cancelPendingCheck();
    if (this.phase === "prompting") {
      // An in-flight prompt from an unmounted/disabled screen must not settle
      // into the restored screen; reattaching starts a fresh check.
      this.currentAttemptId = null;
      this.leftForegroundDuringPrompt = false;
      this.phase = "waiting";
    } else if (this.phase === "checking") {
      this.phase = "waiting";
    }
  }

  private notify(): void {
    this.onChange();
  }

  private cancelPendingCheck(): void {
    this.checkId += 1;
    const cancel = this.cancelScheduled;
    this.cancelScheduled = null;
    cancel?.();
  }

  private scheduleIfForeground(): void {
    if (
      !this.attached ||
      !this.enabled ||
      this.consumed ||
      this.phase !== "waiting" ||
      !this.isForeground()
    ) {
      return;
    }
    this.phase = "checking";
    const id = ++this.checkId;
    const cancel = this.scheduleCheck(() => {
      if (id !== this.checkId) {
        return;
      }
      this.cancelScheduled = null;
      this.finishCheck();
    });
    if (id === this.checkId) {
      this.cancelScheduled = cancel;
    }
    this.notify();
  }

  private finishCheck(): void {
    if (
      !this.attached ||
      !this.enabled ||
      this.consumed ||
      this.phase !== "checking"
    ) {
      return;
    }
    if (!this.isForeground()) {
      this.phase = "waiting";
      this.notify();
      return;
    }
    const attemptId = ++this.nextAttemptId;
    this.currentAttemptId = attemptId;
    this.phase = "prompting";
    this.leftForegroundDuringPrompt = false;
    // Synchronously mark the persistent slot before invoking native so a
    // StrictMode replay, remount or WebView reload cannot prompt twice.
    this.store?.write("attempting");
    this.notify();
    try {
      this.onPrompt(attemptId);
    } catch {
      this.settle(attemptId, "failed");
    }
  }
}
