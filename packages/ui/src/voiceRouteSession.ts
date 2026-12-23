/**
 * Voice route session controller (design:
 * docs/design/voice-output-routing.md). Pure state/controller: no React, no
 * DOM, no <audio>; it works through the optional voice-route members on
 * PlatformAdapter. The UI owns the <audio> element and forwards its lifecycle
 * here; a shell-reported `suspended` or `interruption` event, or an unexpected
 * <audio> pause during playback (Android system focus loss), reaches the UI
 * through the callbacks below.
 */

import type {
  ExternalAudioRoute,
  PlatformAdapter,
  VoiceRoute,
  VoiceRouteCapabilities,
  VoiceRouteChoice,
  VoiceRouteEvent,
  VoiceRouteFailureReason,
} from "@keel/contracts";
import {
  deviceRouteChoice,
  effectiveRoute,
  endPlayback,
  externalDisconnected,
  externalRouteLineKey,
  failPlayback,
  interruptionToPaused,
  isActivePhase,
  isSpeakerMuted,
  mutedHintKey,
  pausePlayback,
  planRouteToggle,
  resumePlayback,
  routeToggleLabelKey,
  routeTogglePressed,
  shouldEnableProximity,
  showExternalRouteLine,
  showRouteToggle,
  startAttempt,
  suspendPlayback,
  switchMessage,
  type ExternalRouteLineKey,
  type FormFactor,
  type ManualRoute,
  type PlaybackPhase,
  type RouteToggleLabelKey,
  type VoiceMutedHintKey,
  type VoiceRouteEnv,
  type VoiceRoutingState,
  type VoiceRouteFailureKey,
} from "./voiceRouting.ts";

/**
 * Safe default used only when capabilities are missing, malformed or fail to
 * transport. It used to report `desktop-web`; `tablet` is the fixed safe
 * snapshot now. Both are speaker-only by behavior, so only the reported
 * formFactor snapshot value changes.
 */
export const FALLBACK_VOICE_ROUTE_CAPABILITIES: VoiceRouteCapabilities = {
  supported: false,
  formFactor: "tablet",
  hasEarpiece: false,
  hasProximity: false,
  external: "none",
  audible: true,
};

export type VoiceRouteHintKey = VoiceMutedHintKey | VoiceRouteFailureKey;

export type BeginAttemptResult =
  | { ok: true; route: VoiceRoute }
  | { ok: false; hintKey: VoiceRouteHintKey | null };

export interface ToggleRouteResult {
  applied: boolean;
  hintKey: VoiceRouteHintKey | null;
}

export interface VoiceRouteSessionCallbacks {
  onStateChange?: (snapshot: VoiceRouteSnapshot) => void;
  /**
   * Fire-and-forget environment recompute failure hint (external/proximity
   * events). Awaited calls (`beginAttempt`/`toggleRoute`) report failure via
   * their returned hintKey instead, so one failure shows one toast.
   */
  onHint?: (key: VoiceRouteFailureKey) => void;
  /** Interruption began: the UI pauses <audio> and keeps progress. */
  onPauseRequested?: () => void;
  /** Shell suspended playback: the UI stops audio and resets to idle. */
  onSuspended?: () => void;
}

export interface VoiceRouteSnapshot {
  phase: PlaybackPhase;
  manualRoute: ManualRoute;
  supported: boolean;
  formFactor: FormFactor;
  hasEarpiece: boolean;
  hasProximity: boolean;
  external: ExternalAudioRoute;
  nearEar: boolean;
  audible: boolean;
  route: VoiceRoute | null;
  toggleVisible: boolean;
  togglePressed: boolean;
  toggleLabelKey: RouteToggleLabelKey;
  externalLineVisible: boolean;
  externalLineKey: ExternalRouteLineKey | null;
  mutedHintKey: VoiceMutedHintKey | null;
  shieldVisible: boolean;
  proximityEnabled: boolean;
  interrupted: boolean;
  reportedRoute: VoiceRoute | null;
  lastRouteFailure: {
    requested: VoiceRouteChoice;
    reason: VoiceRouteFailureReason;
  } | null;
  env: VoiceRouteEnv;
}

type RouteJobOutcome = "applied" | "failed" | "superseded" | "skipped";

type RouteJobSource = "attempt" | "toggle" | "reapply";

interface RouteJob {
  choice: VoiceRouteChoice;
  /** Manual route committed on success (toggle), or null when unchanged. */
  manualTarget: ManualRoute | null;
  source: RouteJobSource;
  notifyHintOnFailure: boolean;
  /** Route epoch captured when the job was queued. */
  epoch: number;
  resolve: (outcome: RouteJobOutcome) => void;
}

const VALID_FORM_FACTORS: FormFactor[] = ["handset", "tablet", "desktop-web"];
const VALID_EXTERNAL: ExternalAudioRoute[] = [
  "none",
  "wired",
  "bluetooth",
  "car",
];

function normalizeCapabilities(
  platform: PlatformAdapter,
  raw: VoiceRouteCapabilities | null | undefined,
): VoiceRouteCapabilities {
  // Only a malformed/transport-failed payload falls back to the safe default;
  // a well-formed supported=false payload keeps the shell's real hardware,
  // external-device and audibility fields.
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.supported !== "boolean" ||
    !VALID_FORM_FACTORS.includes(raw.formFactor) ||
    typeof raw.hasEarpiece !== "boolean" ||
    typeof raw.hasProximity !== "boolean" ||
    !VALID_EXTERNAL.includes(raw.external) ||
    typeof raw.audible !== "boolean"
  ) {
    return { ...FALLBACK_VOICE_ROUTE_CAPABILITIES };
  }
  return {
    // Fail closed: without setVoiceRoute we cannot control the route.
    supported: raw.supported && typeof platform.setVoiceRoute === "function",
    formFactor: raw.formFactor,
    hasEarpiece: raw.hasEarpiece,
    hasProximity: raw.hasProximity,
    external: raw.external,
    audible: raw.audible,
  };
}

export class VoiceRouteSession {
  private readonly platform: PlatformAdapter;
  private readonly callbacks: VoiceRouteSessionCallbacks;
  private caps: VoiceRouteCapabilities = { ...FALLBACK_VOICE_ROUTE_CAPABILITIES };
  private state: VoiceRoutingState = { manualRoute: "default" };
  /** Last manual route the shell confirmed/applied; toggles roll back to it. */
  private confirmedManual: ManualRoute = "default";
  private phase: PlaybackPhase = "idle";
  private external: ExternalAudioRoute = "none";
  private audible = true;
  private nearEar = false;
  private proximityEnabled = false;
  private interrupted = false;
  private reportedRoute: VoiceRoute | null = null;
  private lastRouteFailure: {
    requested: VoiceRouteChoice;
    reason: VoiceRouteFailureReason;
  } | null = null;

  private ready = false;
  private startPromise: Promise<void> | null = null;
  private disposed = false;
  private unsubscribe: (() => void) | null = null;

  /** Bumped by every lifecycle reset/cancel; stale attempt results are dropped. */
  private attemptSeq = 0;
  /** Bumped when lifecycle/external resets supersede in-flight route jobs. */
  private routeEpoch = 0;
  private routeInFlight = false;
  private inFlightJob: RouteJob | null = null;
  private pendingRoute: RouteJob | null = null;
  private latestOutcome: RouteJobOutcome | null = null;
  private latestFailureSource: RouteJobSource | null = null;
  private idleWaiters: Array<() => void> = [];
  private proximitySeq = 0;

  constructor(
    platform: PlatformAdapter,
    callbacks: VoiceRouteSessionCallbacks = {},
  ) {
    this.platform = platform;
    this.callbacks = callbacks;
  }

  start(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    let raw: VoiceRouteCapabilities | null = null;
    try {
      if (typeof this.platform.getVoiceRouteCapabilities === "function") {
        raw = await this.platform.getVoiceRouteCapabilities();
      }
    } catch {
      raw = null;
    }
    if (this.disposed) {
      return;
    }
    this.caps = normalizeCapabilities(this.platform, raw);
    this.external = this.caps.external;
    this.audible = this.caps.audible;
    if (typeof this.platform.subscribeVoiceRoute === "function") {
      try {
        const unsubscribe = this.platform.subscribeVoiceRoute((event) => {
          this.handleEvent(event);
        });
        this.unsubscribe =
          typeof unsubscribe === "function" ? unsubscribe : null;
      } catch {
        this.unsubscribe = null;
      }
    }
    this.ready = true;
    this.notify();
  }

  /** Waits for `start()` (starting it if needed); false if disposed/unready. */
  private async ensureReady(): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (!this.startPromise) {
      void this.start();
    }
    if (this.startPromise) {
      await this.startPromise;
    }
    return !this.disposed && this.ready;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "idle";
    this.state = { manualRoute: "default" };
    this.confirmedManual = "default";
    this.nearEar = false;
    this.interrupted = false;
    this.releaseShellAudio();
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // Unsubscribing must stay safe even if the shell handler throws.
      }
    }
    this.resolveIdleWaiters();
  }

  snapshot(): VoiceRouteSnapshot {
    return this.getSnapshot();
  }

  getSnapshot(): VoiceRouteSnapshot {
    const env = this.env();
    const route = effectiveRoute(env);
    const externalLineVisible = showExternalRouteLine(env);
    return {
      phase: this.phase,
      manualRoute: this.state.manualRoute,
      supported: this.caps.supported,
      formFactor: this.caps.formFactor,
      hasEarpiece: this.caps.hasEarpiece,
      hasProximity: this.caps.hasProximity,
      external: this.external,
      nearEar: this.nearEar,
      audible: this.audible,
      route,
      toggleVisible: showRouteToggle(env),
      togglePressed: routeTogglePressed(env),
      toggleLabelKey: routeToggleLabelKey(env),
      externalLineVisible,
      externalLineKey: externalLineVisible
        ? externalRouteLineKey(this.external)
        : null,
      mutedHintKey: mutedHintKey(env),
      shieldVisible:
        this.proximityEnabled &&
        this.nearEar &&
        isActivePhase(this.phase) &&
        route === "earpiece",
      proximityEnabled: this.proximityEnabled,
      interrupted: this.interrupted,
      reportedRoute: this.reportedRoute,
      lastRouteFailure: this.lastRouteFailure,
      env,
    };
  }

  /**
   * Starts a new attempt (new or resumed). Phase enters `starting`
   * synchronously. The caller plays <audio> only after `{ ok: true }`.
   */
  async beginAttempt(options: { resume: boolean }): Promise<BeginAttemptResult> {
    if (this.disposed) {
      return { ok: false, hintKey: null };
    }
    if (!this.ready) {
      if (!(await this.ensureReady())) {
        return { ok: false, hintKey: null };
      }
      if (this.disposed) {
        return { ok: false, hintKey: null };
      }
    }
    // Reject concurrent attempts while one is starting or playing.
    if (this.phase === "starting" || this.phase === "playing") {
      return { ok: false, hintKey: null };
    }
    const myAttempt = ++this.attemptSeq;
    const previousPhase = this.phase;
    this.state = options.resume
      ? resumePlayback(this.state)
      : startAttempt(this.state);
    this.confirmedManual = this.state.manualRoute;
    this.phase = "starting";
    this.nearEar = false;
    this.interrupted = false;
    this.notify();

    const env = this.env();
    if (isSpeakerMuted(env)) {
      this.phase = previousPhase;
      this.notify();
      return { ok: false, hintKey: "chat.voiceMutedHint" };
    }

    this.syncProximity();
    this.notify();

    if (!this.canApplyRoute()) {
      const route = effectiveRoute(this.env()) ?? "speaker";
      return { ok: true, route };
    }

    const choice = deviceRouteChoice(env);
    // Note: setVoiceRoute has no timeout here; the UI (2C) keeps a single
    // in-flight attempt and shell calls are expected to settle promptly.
    const outcome = await this.enqueueRoute({
      choice,
      manualTarget: null,
      source: "attempt",
      notifyHintOnFailure: false,
    });
    if (this.cancelledAttempt(myAttempt)) {
      return { ok: false, hintKey: null };
    }
    if (outcome === "superseded") {
      await this.waitForRouteIdle();
      if (this.cancelledAttempt(myAttempt)) {
        return { ok: false, hintKey: null };
      }
      // Superseded by an environment reapply (external/proximity) that then
      // failed: abort the attempt (its failure hint already came via onHint).
      // Superseded by a user toggle: that toggle owns its own hint; startup
      // continues on the effective route.
      if (
        this.latestOutcome === "failed" &&
        this.latestFailureSource === "reapply"
      ) {
        this.phase = previousPhase;
        this.nearEar = false;
        this.syncProximity();
        this.notify();
        return { ok: false, hintKey: null };
      }
      const route = effectiveRoute(this.env()) ?? "speaker";
      return { ok: true, route };
    }
    if (outcome === "failed") {
      if (this.cancelledAttempt(myAttempt)) {
        return { ok: false, hintKey: null };
      }
      this.phase = previousPhase;
      this.nearEar = false;
      this.syncProximity();
      this.notify();
      return { ok: false, hintKey: "chat.voiceRouteFailed" };
    }
    const route = effectiveRoute(this.env()) ?? "speaker";
    return { ok: true, route };
  }

  private cancelledAttempt(myAttempt: number): boolean {
    return (
      this.disposed ||
      myAttempt !== this.attemptSeq ||
      this.phase !== "starting"
    );
  }

  private invalidateRouteJobs(): void {
    this.routeEpoch += 1;
    // Restore the last shell-confirmed manual state if an optimistic toggle
    // was still in flight (or queued behind another job).
    const hasPendingToggle =
      this.inFlightJob?.source === "toggle" ||
      this.pendingRoute?.source === "toggle";
    if (hasPendingToggle) {
      this.state = { manualRoute: this.confirmedManual };
    }
    if (this.pendingRoute) {
      const pending = this.pendingRoute;
      this.pendingRoute = null;
      pending.resolve("superseded");
    }
  }

  /** UI calls this from <audio>'s play event after a successful attempt. */
  markPlaying(): void {
    if (this.disposed || this.phase !== "starting") {
      return;
    }
    this.phase = "playing";
    this.syncProximity();
    this.notify();
  }

  pause(): void {
    if (this.disposed) {
      return;
    }
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "paused";
    this.state = pausePlayback(this.state);
    this.nearEar = false;
    this.releaseShellAudio();
    this.notify();
  }

  end(): void {
    if (this.disposed) {
      return;
    }
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "ended";
    this.state = endPlayback(this.state);
    this.confirmedManual = "default";
    this.nearEar = false;
    this.interrupted = false;
    this.releaseShellAudio();
    this.notify();
  }

  fail(): void {
    if (this.disposed) {
      return;
    }
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "failed";
    this.state = failPlayback(this.state);
    this.confirmedManual = "default";
    this.nearEar = false;
    this.interrupted = false;
    this.releaseShellAudio();
    this.notify();
  }

  suspend(): void {
    if (this.disposed) {
      return;
    }
    this.resetAndRelease();
  }

  /**
   * The UI observed its `<audio>` element pause outside any UI-initiated
   * pause (for example Chromium suspending playback when another app takes
   * audio focus on Android). Runs the same path as the shell's
   * `interruption began` event. Ignored outside `starting`/`playing`, so
   * user pauses, self-initiated pauseKeep/release, lifecycle resets, iOS
   * shell interruptions that already paused the session, stale async
   * callbacks and duplicate pause events are no-ops.
   */
  handleAudioPaused(): void {
    if (this.disposed) {
      return;
    }
    if (this.phase !== "starting" && this.phase !== "playing") {
      return;
    }
    this.beginInterruption();
  }

  private beginInterruption(): void {
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.interrupted = true;
    this.phase = "paused";
    this.state = interruptionToPaused(this.state);
    this.confirmedManual = "default";
    this.nearEar = false;
    this.releaseShellAudio();
    this.notify();
    this.callbacks.onPauseRequested?.();
  }

  switchMessage(): void {
    if (this.disposed) {
      return;
    }
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "idle";
    this.state = switchMessage(this.state);
    this.confirmedManual = "default";
    this.nearEar = false;
    this.interrupted = false;
    this.releaseShellAudio();
    this.notify();
  }

  /**
   * User tapped the route toggle. Only runs in the visible/effective state;
   * a muted speaker target is blocked without calling the shell. Applied
   * requests go through the serial route queue; failures roll back and
   * return the failure hint (the caller shows it once). Toggling never
   * touches playback progress.
   */
  async toggleRoute(): Promise<ToggleRouteResult> {
    if (this.disposed) {
      return { applied: false, hintKey: null };
    }
    if (!this.ready) {
      if (!(await this.ensureReady())) {
        return { applied: false, hintKey: null };
      }
      if (this.disposed) {
        return { applied: false, hintKey: null };
      }
    }
    const plan = planRouteToggle(this.env(), this.state);
    if (!plan.apply) {
      return { applied: false, hintKey: plan.hintKey };
    }
    const targetManual = plan.state.manualRoute;
    // UI-first: reflect the tap immediately; confirmed state restores on
    // failure (including a superseded predecessor's confirmed route).
    this.state = { manualRoute: targetManual };
    this.notify();
    const outcome = await this.enqueueRoute({
      choice: plan.apply,
      manualTarget: targetManual,
      source: "toggle",
      notifyHintOnFailure: false,
    });
    if (outcome === "applied") {
      return { applied: true, hintKey: null };
    }
    if (outcome === "failed") {
      return { applied: false, hintKey: "chat.voiceRouteFailed" };
    }
    return { applied: false, hintKey: null };
  }

  // --- internals -----------------------------------------------------------

  private env(): VoiceRouteEnv {
    return {
      supported: this.caps.supported,
      formFactor: this.caps.formFactor,
      hasEarpiece: this.caps.hasEarpiece,
      hasProximity: this.caps.hasProximity,
      external: this.external,
      nearEar: this.nearEar,
      manualRoute: this.state.manualRoute,
      phase: this.phase,
      audible: this.audible,
    };
  }

  private canApplyRoute(): boolean {
    return (
      this.caps.supported &&
      this.caps.formFactor === "handset" &&
      typeof this.platform.setVoiceRoute === "function"
    );
  }

  private notify(): void {
    this.callbacks.onStateChange?.(this.getSnapshot());
  }

  private resetAndRelease(): void {
    this.attemptSeq += 1;
    this.invalidateRouteJobs();
    this.phase = "idle";
    this.state = suspendPlayback(this.state);
    this.confirmedManual = "default";
    this.nearEar = false;
    this.interrupted = false;
    this.releaseShellAudio();
    this.notify();
  }

  private releaseShellAudio(): void {
    this.stopProximity();
    if (typeof this.platform.releaseAudio === "function") {
      try {
        const pending = this.platform.releaseAudio();
        if (pending && typeof pending.catch === "function") {
          void pending.catch(() => {});
        }
      } catch {
        // releaseAudio failures must not break UI reset.
      }
    }
  }

  private stopProximity(): void {
    if (this.proximityEnabled) {
      this.disableProximity();
    } else {
      this.nearEar = false;
    }
  }

  private callProximity(active: boolean): void {
    if (typeof this.platform.proximityEnable !== "function") {
      return;
    }
    try {
      const pending = this.platform.proximityEnable(active);
      if (pending && typeof pending.catch === "function") {
        void pending.catch(() => {});
      }
    } catch {
      // Fail closed; proximity remains disabled.
    }
  }

  private disableProximity(): void {
    this.proximitySeq += 1;
    this.proximityEnabled = false;
    this.nearEar = false;
    this.callProximity(false);
  }

  private enableProximity(): void {
    if (typeof this.platform.proximityEnable !== "function") {
      this.proximityEnabled = false;
      this.nearEar = false;
      return;
    }
    const seq = ++this.proximitySeq;
    this.proximityEnabled = true;
    try {
      const pending = this.platform.proximityEnable(true);
      if (pending && typeof pending.then === "function") {
        pending.then(
          () => {},
          () => {
            // Fail closed: a rejected enable leaves the shield/proximity off.
            if (
              this.disposed ||
              seq !== this.proximitySeq ||
              !this.proximityEnabled
            ) {
              return;
            }
            this.proximityEnabled = false;
            this.nearEar = false;
            this.notify();
          },
        );
      }
    } catch {
      this.proximityEnabled = false;
      this.nearEar = false;
    }
  }

  private syncProximity(): void {
    if (this.disposed) {
      return;
    }
    const desired =
      shouldEnableProximity(this.env()) &&
      typeof this.platform.proximityEnable === "function";
    if (desired === this.proximityEnabled) {
      if (!desired) {
        this.nearEar = false;
      }
      return;
    }
    if (desired) {
      this.enableProximity();
    } else {
      this.disableProximity();
    }
  }

  private enqueueRoute(
    job: Omit<RouteJob, "resolve" | "epoch">,
  ): Promise<RouteJobOutcome> {
    if (this.disposed) {
      return Promise.resolve("superseded");
    }
    return new Promise<RouteJobOutcome>((resolve) => {
      if (this.pendingRoute) {
        const superseded = this.pendingRoute;
        this.pendingRoute = null;
        superseded.resolve("superseded");
      }
      this.pendingRoute = { ...job, epoch: this.routeEpoch, resolve };
      void this.pumpQueue();
    });
  }

  private async pumpQueue(): Promise<void> {
    if (this.routeInFlight) {
      return;
    }
    this.routeInFlight = true;
    try {
      while (this.pendingRoute) {
        const job = this.pendingRoute;
        this.pendingRoute = null;
        if (this.disposed || job.epoch !== this.routeEpoch) {
          this.latestOutcome = "superseded";
          this.latestFailureSource = null;
          job.resolve("superseded");
          continue;
        }
        if (!this.canApplyRoute()) {
          this.latestOutcome = "skipped";
          this.latestFailureSource = null;
          job.resolve("skipped");
          continue;
        }
        let applied = false;
        this.inFlightJob = job;
        try {
          const setRoute = this.platform.setVoiceRoute;
          if (typeof setRoute === "function") {
            const answer = await setRoute.call(this.platform, {
              route: job.choice,
            });
            applied = answer === true;
          }
        } catch {
          applied = false;
        } finally {
          if (this.inFlightJob === job) {
            this.inFlightJob = null;
          }
        }
        if (this.disposed || job.epoch !== this.routeEpoch) {
          // A lifecycle/external reset superseded this job while it was in
          // flight: drop its result without rollback, hint or notify.
          this.latestOutcome = "superseded";
          this.latestFailureSource = null;
          job.resolve("superseded");
          continue;
        }
        // A newer intent arrived while this call was pending: the Promise is
        // still the failure authority for its own call, but a superseding
        // target (toggle / external / proximity) decides the final state.
        if (this.pendingRoute) {
          // A newer intent is waiting: if this one did reach the shell, the
          // confirmed manual state follows it so a later failure of the newer
          // toggle rolls back to the last confirmed route.
          if (applied && job.manualTarget !== null) {
            this.confirmedManual = job.manualTarget;
          } else if (!applied && job.source === "toggle") {
            // A failed toggle superseded by a pending reapply/toggle must
            // still drop its optimistic manual choice (a second queued toggle
            // optimistically targets the confirmed route already).
            this.state = { manualRoute: this.confirmedManual };
            this.notify();
          }
          this.latestOutcome = "superseded";
          this.latestFailureSource = null;
          job.resolve("superseded");
          continue;
        }
        if (applied) {
          if (job.manualTarget !== null) {
            this.state = { manualRoute: job.manualTarget };
            this.confirmedManual = job.manualTarget;
          }
          this.latestOutcome = "applied";
          this.latestFailureSource = null;
          this.notify();
          job.resolve("applied");
        } else {
          if (job.source === "toggle") {
            this.state = { manualRoute: this.confirmedManual };
          }
          this.latestOutcome = "failed";
          this.latestFailureSource = job.source;
          if (job.notifyHintOnFailure) {
            this.callbacks.onHint?.("chat.voiceRouteFailed");
          }
          this.notify();
          job.resolve("failed");
        }
      }
    } finally {
      this.routeInFlight = false;
      this.inFlightJob = null;
      if (this.pendingRoute) {
        void this.pumpQueue();
      } else {
        this.resolveIdleWaiters();
      }
    }
  }

  private waitForRouteIdle(): Promise<void> {
    if (!this.routeInFlight && !this.pendingRoute) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveIdleWaiters(): void {
    if ((this.routeInFlight || this.pendingRoute) && !this.disposed) {
      return;
    }
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private reapplyForEnvironmentIfNeeded(
    previousEffective: VoiceRoute | null,
  ): void {
    const nextEffective = effectiveRoute(this.env());
    if (
      isActivePhase(this.phase) &&
      nextEffective !== previousEffective &&
      this.canApplyRoute()
    ) {
      void this.enqueueRoute({
        choice: deviceRouteChoice(this.env()),
        manualTarget: null,
        source: "reapply",
        notifyHintOnFailure: true,
      });
    }
  }

  private handleEvent(event: VoiceRouteEvent): void {
    if (this.disposed || !event || typeof event !== "object") {
      return;
    }
    switch (event.type) {
      case "proximity": {
        if (!this.proximityEnabled) {
          return;
        }
        const previousEffective = effectiveRoute(this.env());
        this.nearEar = event.near === true;
        this.syncProximity();
        this.notify();
        this.reapplyForEnvironmentIfNeeded(previousEffective);
        return;
      }
      case "externalRoute": {
        if (!VALID_EXTERNAL.includes(event.external)) {
          return;
        }
        const previousEffective = effectiveRoute(this.env());
        this.external = event.external;
        this.invalidateRouteJobs();
        this.state = externalDisconnected(this.state);
        this.confirmedManual = "default";
        this.syncProximity();
        this.notify();
        this.reapplyForEnvironmentIfNeeded(previousEffective);
        return;
      }
      case "routeApplied": {
        const previousEffective = effectiveRoute(this.env());
        this.reportedRoute = event.route;
        if (
          VALID_EXTERNAL.includes(event.external) &&
          event.external !== this.external
        ) {
          this.external = event.external;
          this.invalidateRouteJobs();
          this.state = externalDisconnected(this.state);
          this.confirmedManual = "default";
          this.syncProximity();
          this.notify();
          this.reapplyForEnvironmentIfNeeded(previousEffective);
          return;
        }
        this.syncProximity();
        this.notify();
        return;
      }
      case "interruption": {
        if (event.phase === "ended") {
          this.interrupted = false;
          this.notify();
          return;
        }
        if (
          this.phase !== "starting" &&
          this.phase !== "playing" &&
          this.phase !== "paused"
        ) {
          return;
        }
        if (this.interrupted && this.phase === "paused") {
          return;
        }
        this.beginInterruption();
        return;
      }
      case "audibility": {
        this.audible = event.audible === true;
        this.notify();
        return;
      }
      case "suspended": {
        this.resetAndRelease();
        this.callbacks.onSuspended?.();
        return;
      }
      case "routeFailed": {
        // Diagnostic only: the setVoiceRoute Promise already decided the
        // rollback/toast, so this must not trigger another one.
        this.lastRouteFailure = {
          requested: event.requested,
          reason: event.reason,
        };
        this.notify();
        return;
      }
      default:
        return;
    }
  }
}

export function createVoiceRouteSession(
  platform: PlatformAdapter,
  callbacks: VoiceRouteSessionCallbacks = {},
): VoiceRouteSession {
  return new VoiceRouteSession(platform, callbacks);
}
