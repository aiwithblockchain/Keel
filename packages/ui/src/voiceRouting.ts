/**
 * Voice message output routing (design: docs/design/voice-output-routing.md
 * §4/§6/§7/§11.1). Pure state and predicates only: no DOM, no React, no audio
 * handles. The shell applies the route; this module decides what the UI shows
 * and which route the shell should hold.
 */

import type {
  ExternalAudioRoute,
  VoiceRoute,
  VoiceRouteChoice,
} from "@keel/contracts";

export type { ExternalAudioRoute, VoiceRoute, VoiceRouteChoice };

export type FormFactor = "handset" | "tablet" | "desktop-web";
export type PlaybackPhase =
  | "idle"
  | "downloading"
  | "starting"
  | "playing"
  | "paused"
  | "ended"
  | "failed";

/** Per-message manual choice; `default` means the private earpiece default. */
export type ManualRoute = "default" | "speaker";

export interface VoiceRouteEnv {
  /** False when the shell cannot control the audio route at all. */
  supported: boolean;
  formFactor: FormFactor;
  hasEarpiece: boolean;
  hasProximity: boolean;
  external: ExternalAudioRoute;
  nearEar: boolean;
  manualRoute: ManualRoute;
  phase: PlaybackPhase;
  /** Shell-reported: false when speaker output is muted (silent/DND/volume 0). */
  audible: boolean;
}

/** Mutable slice carried across attempts for the current voice message. */
export interface VoiceRoutingState {
  manualRoute: ManualRoute;
}

export const INITIAL_VOICE_ROUTING: VoiceRoutingState = {
  manualRoute: "default",
};

export function isActivePhase(phase: PlaybackPhase): boolean {
  return phase === "starting" || phase === "playing";
}

/** Local (non-external) route for a device; external audio overrides later. */
export function deviceRouteChoice(env: VoiceRouteEnv): VoiceRouteChoice {
  if (!env.supported) {
    // Without route control the output stays on the system default ( speaker).
    return "speaker";
  }
  if (env.formFactor !== "handset" || !env.hasEarpiece) {
    return "speaker";
  }
  // Private default: never auto-switch to speaker when leaving the ear.
  if (env.manualRoute !== "speaker") {
    return "earpiece";
  }
  // User chose speaker; cupping the phone to the ear temporarily uses the
  // earpiece and leaving the ear restores the speaker.
  return env.nearEar ? "earpiece" : "speaker";
}

function outputRoute(env: VoiceRouteEnv): VoiceRoute {
  if (env.external !== "none") {
    return "external";
  }
  return deviceRouteChoice(env);
}

/**
 * Effective output route, or null when no audio session should be held
 * (idle, downloading, paused, ended, failed).
 *
 * Priority: external audio > active phase requirement; no earpiece or
 * non-handset device plays through the speaker; handset without external
 * audio uses the manual/default rule above.
 */
export function effectiveRoute(env: VoiceRouteEnv): VoiceRoute | null {
  if (!isActivePhase(env.phase)) {
    return null;
  }
  return outputRoute(env);
}

/** Speaker/earpiece toggle is shown only while audio is active on a handset
 *  with an earpiece and no external audio device. */
export function showRouteToggle(env: VoiceRouteEnv): boolean {
  return (
    env.supported &&
    isActivePhase(env.phase) &&
    env.formFactor === "handset" &&
    env.hasEarpiece &&
    env.external === "none"
  );
}

/** External-route status line is shown while audio is active with external
 *  audio routed; shells without route control still report real external
 *  devices, while supported handset devices without an earpiece stay hidden. */
export function showExternalRouteLine(env: VoiceRouteEnv): boolean {
  if (!isActivePhase(env.phase) || env.external === "none") {
    return false;
  }
  if (!env.supported) {
    return true;
  }
  return env.formFactor === "handset" && env.hasEarpiece;
}

export type ExternalRouteLineKey =
  | "chat.playingThroughHeadphones"
  | "chat.playingThroughBluetooth";

export function externalRouteLineKey(
  external: ExternalAudioRoute,
): ExternalRouteLineKey | null {
  if (external === "wired") {
    return "chat.playingThroughHeadphones";
  }
  if (external === "bluetooth" || external === "car") {
    // v1 copy has two lines only; car shares the Bluetooth line.
    return "chat.playingThroughBluetooth";
  }
  return null;
}

export type RouteToggleLabelKey =
  | "chat.playThroughSpeaker"
  | "chat.playThroughEarpiece";

/** aria-pressed reflects the effective channel, not the stored preference. */
export function routeTogglePressed(env: VoiceRouteEnv): boolean {
  return effectiveRoute(env) === "speaker";
}

/** Label describes the action a tap performs for the current effective route. */
export function routeToggleLabelKey(env: VoiceRouteEnv): RouteToggleLabelKey {
  return effectiveRoute(env) === "speaker"
    ? "chat.playThroughEarpiece"
    : "chat.playThroughSpeaker";
}

/**
 * Proximity sensor runs on a handset with an earpiece, route support, no
 * external audio and during starting/playing, including manual speaker mode,
 * so cupping the phone can blink the screen and temporarily use the earpiece.
 */
export function shouldEnableProximity(env: VoiceRouteEnv): boolean {
  return (
    env.supported &&
    env.hasProximity &&
    env.hasEarpiece &&
    env.formFactor === "handset" &&
    env.external === "none" &&
    isActivePhase(env.phase)
  );
}

/**
 * True when the active output is the speaker and the shell reports it muted,
 * or when a speaker-only device is at idle cold start and muted. Devices
 * without route control are speaker-only regardless of reported hardware, so
 * their cold-start muted hint still appears without any setRoute call.
 * Handset idle/paused states never show the hint.
 */
export function isSpeakerMuted(env: VoiceRouteEnv): boolean {
  if (env.audible) {
    return false;
  }
  if (isActivePhase(env.phase)) {
    return outputRoute(env) === "speaker";
  }
  if (
    env.phase === "idle" &&
    (!env.supported || env.formFactor !== "handset" || !env.hasEarpiece)
  ) {
    return outputRoute(env) === "speaker";
  }
  return false;
}

/** Speaker output that cannot be heard must not advance a fake play state. */
export function canEnterPlaying(env: VoiceRouteEnv): boolean {
  return !isSpeakerMuted(env);
}

export type VoiceMutedHintKey = "chat.voiceMutedHint";

export function mutedHintKey(env: VoiceRouteEnv): VoiceMutedHintKey | null {
  return isSpeakerMuted(env) ? "chat.voiceMutedHint" : null;
}

// --- state transitions -----------------------------------------------------

/**
 * Starting a new attempt (idle unplayed, ended, failed) always resets to the
 * private earpiece default. Resuming a paused clip must use `resumePlayback`.
 */
export function startAttempt(
  _prev: VoiceRoutingState = INITIAL_VOICE_ROUTING,
): VoiceRoutingState {
  return { manualRoute: "default" };
}

/** User tapped the toggle: default <-> speaker. Tapping back to earpiece
 *  lands on `default`, so later near/far transitions stay on earpiece. */
export function toggleManualRoute(state: VoiceRoutingState): VoiceRoutingState {
  return {
    manualRoute: state.manualRoute === "speaker" ? "default" : "speaker",
  };
}

/** Pausing keeps the per-message manual choice for the next resume. */
export function pausePlayback(state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: state.manualRoute };
}

/** Resuming a paused clip keeps the manual choice made for this message. */
export function resumePlayback(state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: state.manualRoute };
}

/** Ended, failed, background/lock and switching messages drop the choice. */
export function endPlayback(_state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: "default" };
}

export function failPlayback(_state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: "default" };
}

/** Background / lock screen / leaving the chat stops and resets routing. */
export function suspendPlayback(_state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: "default" };
}

export function switchMessage(_state: VoiceRoutingState): VoiceRoutingState {
  return { manualRoute: "default" };
}

/** Audio interruption pauses in place; the next resume starts from earpiece. */
export function interruptionToPaused(
  _state: VoiceRoutingState,
): VoiceRoutingState {
  return { manualRoute: "default" };
}

/** External device disconnected: phones fall back to the earpiece default. */
export function externalDisconnected(
  _state: VoiceRoutingState,
): VoiceRoutingState {
  return { manualRoute: "default" };
}

/** Manual route a tap on the toggle should request. Uses the effective
 *  channel: while speaker mode is temporarily earpiece at the ear, tapping
 *  keeps the stored speaker preference instead of cancelling it. */
export function routeToggleTarget(env: VoiceRouteEnv): ManualRoute {
  return effectiveRoute(env) === "speaker" ? "default" : "speaker";
}

export interface RouteTogglePlan {
  state: VoiceRoutingState;
  /** Route to send to the shell, or null when the tap is a no-op. */
  apply: VoiceRouteChoice | null;
  hintKey: VoiceMutedHintKey | null;
}

/**
 * Decide what a tap on the toggle does. The caller must pass
 * `state.manualRoute` identical to `env.manualRoute` (same source of truth).
 * Hidden toggle (external audio, tablet/desktop, non-active phase) is a
 * no-op. Tapping toward the speaker while muted is blocked: manualRoute and
 * button stay unchanged and the muted hint is shown; tapping back to earpiece
 * always applies.
 */
export function planRouteToggle(
  env: VoiceRouteEnv,
  state: VoiceRoutingState,
): RouteTogglePlan {
  if (!showRouteToggle(env)) {
    return { state, apply: null, hintKey: null };
  }
  // Screen is blanked while the phone is at the ear, so this tap is not
  // reachable in practice; keep the default choice unchanged.
  if (env.nearEar && state.manualRoute !== "speaker") {
    return {
      state: { manualRoute: state.manualRoute },
      apply: null,
      hintKey: null,
    };
  }
  const target = routeToggleTarget(env);
  if (target === state.manualRoute) {
    return {
      state: { manualRoute: state.manualRoute },
      apply: null,
      hintKey: null,
    };
  }
  if (target === "speaker") {
    if (!env.audible) {
      return {
        state: { manualRoute: state.manualRoute },
        apply: null,
        hintKey: "chat.voiceMutedHint",
      };
    }
    return {
      state: { manualRoute: "speaker" },
      apply: "speaker",
      hintKey: null,
    };
  }
  return {
    state: { manualRoute: "default" },
    apply: "earpiece",
    hintKey: null,
  };
}

export type VoiceRouteFailureKey = "chat.voiceRouteFailed";

export interface RouteApplyResult {
  state: VoiceRoutingState;
  hintKey: VoiceRouteFailureKey | null;
}

/**
 * Apply a shell route change. A failed apply rolls back to the previous
 * manual route and surfaces the failure hint without touching playback.
 * The caller must keep `env.manualRoute` and `state.manualRoute` on the same
 * source of truth so the rolled-back state matches what the UI renders.
 */
export function resolveRouteApply(
  previous: VoiceRoutingState,
  next: VoiceRoutingState,
  applied: boolean,
): RouteApplyResult {
  if (!applied) {
    return {
      state: { manualRoute: previous.manualRoute },
      hintKey: "chat.voiceRouteFailed",
    };
  }
  return { state: { manualRoute: next.manualRoute }, hintKey: null };
}
