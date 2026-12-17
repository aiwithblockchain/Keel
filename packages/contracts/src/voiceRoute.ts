/**
 * Voice message output routing contract (design:
 * docs/design/voice-output-routing.md). The shared UI owns the routing state
 * machine and the `<audio>` element; the shell applies the output route and
 * proximity screen blanking, and applies audio focus only where the shell
 * owns it. The shell never touches `<audio>`.
 *
 * Audio-focus ownership differs by platform. On iOS the shell reports
 * `interruption` events. On Android the WebView's Chromium
 * AudioFocusDelegate is the sole system audio-focus holder and the shell
 * neither requests/abandons focus nor emits `interruption`; the UI treats an
 * unexpected `<audio>` pause during `starting`/`playing` (not caused by its
 * own pause paths or lifecycle) as the same interruption transition.
 *
 * Semantics shared by both platforms:
 * - Missing members (or capabilities `supported: false`) mean speaker-only
 *   playback: the UI hides the route toggle and never enables proximity.
 * - While an external audio device is connected, `setVoiceRoute` resolves
 *   `true` and reports `routeApplied` with `route: "external"` and the
 *   `external` kind; it must not answer `false` or emit `routeFailed` merely
 *   because the external device took priority. The Promise is the single
 *   failure authority: a real session/route failure resolves `false` (it never
 *   rejects; a rejection is handled as `false` by the UI) and the UI rolls
 *   back and shows the failure hint once. `routeFailed` is observational /
 *   diagnostic only, emitted solely when a `setVoiceRoute` attempt fails, and
 *   must not drive a second rollback or toast.
 * - External device events have a fixed order. On connect the shell emits
 *   `externalRoute { external: kind }` first, then `routeApplied { route:
 *   "external", external: kind }` — the effective route is external, never a
 *   fallback route. On disconnect it emits `externalRoute { external: "none" }`
 *   first, then `routeApplied { route: handset ? "earpiece" : "speaker",
 *   external: "none" }`. `routeApplied` carries its own `external` field and no
 *   request id; the UI serializes pending route requests so rapid toggles are
 *   applied in order. The UI resets the per-message manual route to `default`
 *   when the external device changes.
 * - Proximity: the UI enables sensing only for a handset with no external
 *   audio during `starting`/`playing` (including manual speaker mode). The
 *   shell debounces near/far (100–150 ms; Android also ignores the first
 *   ~500 ms after enabling), blanks the screen and blocks touches while near,
 *   and restores the screen on far, disable or release; the UI may draw a
 *   fallback overlay. Sensing is not enabled without a sensor or with an
 *   external device connected.
 * - Audibility is best effort: only speaker output with `audible: false`
 *   blocks playback and shows the muted hint; earpiece, headphones and
 *   Bluetooth are never blocked by the ringer/mute state.
 * - `interruption` `began`: the UI pauses, keeps progress and does not
 *   auto-resume; the next resume starts from the default earpiece. `ended`
 *   only clears the interruption flag. Shells that own audio focus (iOS)
 *   report it; where the WebView owns focus (Android) the UI derives the same
 *   transition from an unexpected `<audio>` pause while starting/playing.
 *   Duplicate `began` while already interrupted is idempotent. `suspended`:
 *   the shell has already released audio; the UI stops and resets with no
 *   resume.
 * - `release` is idempotent. It stops output, releases the audio session and
 *   (where the shell holds it) focus, leaves communication mode and disables
 *   proximity, but does not
 *   unregister external-route observation: while subscribed, external-route
 *   events keep arriving (so a Bluetooth/wired device plugged in during pause
 *   is reported before resume). `subscribe` returns an unsubscribe function;
 *   every shell failure fails closed.
 */

export type VoiceRoute = "earpiece" | "speaker" | "external";

/** Local output choices the UI can request from the shell. */
export type VoiceRouteChoice = "earpiece" | "speaker";

export type ExternalAudioRoute = "none" | "wired" | "bluetooth" | "car";

export type VoiceRouteFailureReason =
  | "unavailable"
  | "session"
  | "route"
  | "other";

export interface VoiceRouteCapabilities {
  /** False on shells that do not implement voice routing (speaker only). */
  supported: boolean;
  formFactor: "handset" | "tablet" | "desktop-web";
  hasEarpiece: boolean;
  hasProximity: boolean;
  external: ExternalAudioRoute;
  /**
   * False when the shell reliably knows speaker output is muted (media volume
   * 0 / stream mute). Shells that cannot detect it (e.g. the iOS ringer
   * switch) report nothing and never block playback or show a false hint.
   */
  audible: boolean;
}

export type VoiceRouteEvent =
  | { type: "proximity"; near: boolean }
  | { type: "externalRoute"; external: ExternalAudioRoute }
  | { type: "interruption"; phase: "began" | "ended" }
  | { type: "audibility"; audible: boolean }
  | { type: "suspended" }
  | { type: "routeApplied"; route: VoiceRoute; external: ExternalAudioRoute }
  | {
      type: "routeFailed";
      requested: VoiceRouteChoice;
      reason: VoiceRouteFailureReason;
    };
