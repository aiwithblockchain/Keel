import type { NotificationPermission } from "./push.ts";
import type { PurchaseAdapter } from "./membership.ts";
import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
} from "./permissions.ts";
import type {
  VoiceRouteCapabilities,
  VoiceRouteChoice,
  VoiceRouteEvent,
} from "./voiceRoute.ts";

export type PlatformKind = "ios" | "android" | "macos" | "windows";

/** Biometric modality reported by the shell for Settings copy. */
export type BiometryKind = "face" | "touch" | "none";

/**
 * OS application state only. Vault lock state comes from VaultStatus and the
 * app-locked / soft-locked UI events.
 */
export type AppState = "active" | "background";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** `dark: true` means the surface behind the system bars is dark (dark theme
 *  or a fixed dark surface), so the shell renders light icons; `dark: false`
 *  means a light surface and dark icons. */
export interface SystemBarStyle {
  dark: boolean;
}

/**
 * Anchor for the native paste menu presented when an editable field is
 * tapped. All values are viewport-relative CSS pixels: `x/y/width/height`
 * describe the caret (insertion) box so the menu opens next to the cursor,
 * `sourceX/sourceY` the tap point.
 */
export interface PasteMenuAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
  sourceX: number;
  sourceY: number;
}

export interface ScanResultPayload {
  /**
   * Raw whole-frame text, in decode order. Dedupe and the kernel
   * `address_validate` call are orchestrated by the UI; the UI implements no
   * address decoding of its own.
   */
  texts: string[];
}

export interface ScanErrorPayload {
  /**
   * `start_failed`: the camera session never came up.
   * `no_frames`: the shell saw no analysis frame within 5 seconds of a
   * successful `scanStart` (hardware or stream failure). This is not "no code
   * decoded": frames that arrive with no QR in them are a normal scan. Only the
   * shell can time this, since frames never cross into JS. It is also the
   * backstop for a missed `start_failed`: a session that never produces frames
   * still reaches the same failure card.
   *
   * The event set is not uniform across shells. iOS reports only `no_frames`:
   * its start failures are refused before the session exists (`scanStart`
   * answers `false`), so it never emits `start_failed`. Android may still fall
   * back to `start_failed` for an unknown failure. The UI must fail closed on
   * every kind — including a future one it does not know — and must not assume
   * any given kind is ever emitted by a particular shell.
   */
  kind: "start_failed" | "no_frames";
}

export interface PlatformAdapter {
  readonly kind: PlatformKind;

  /**
   * Build-time demo-package switch. Set by a shell only when the bundle was
   * compiled with the demo flag on; absent or undefined means a normal build,
   * so callers must treat anything but `true` as false.
   */
  readonly demoMode?: boolean;

  /**
   * Biometric modality on this device. Optional so existing shells keep
   * compiling; a missing method, a rejection, `"none"` and `"face"` all fall
   * back to the platform default copy (`"face"` = iOS Face ID), while only
   * `"touch"` switches iOS to Touch ID. The literal values are fixed:
   * `"face" | "touch" | "none"`.
   */
  getBiometryKind?(): Promise<BiometryKind>;

  getNotificationPermission(): Promise<NotificationPermission>;
  requestNotificationPermission(): Promise<NotificationPermission>;

  /** Reads OS permission state; never triggers a system prompt. */
  getPermission(kind: PermissionKind): Promise<PermissionState>;

  /**
   * Asks the OS, only from an explicit user gesture or when a feature actually
   * needs the permission. `faceId` is settings-managed and never requested
   * here; unsupported kinds return `supported: false`.
   */
  requestPermission(kind: PermissionKind): Promise<PermissionState>;

  /**
   * Opens this app's system settings page. `true` means the page was opened,
   * not that the permission changed: callers must re-read state on resume.
   */
  openAppSettings(target?: AppSettingsTarget): Promise<boolean>;

  getAppState(): AppState;
  subscribeAppState(listener: (state: AppState) => void): () => void;

  /** Android back button; return true when consumed. No-op on iOS/desktop. */
  subscribeBackButton(handler: () => boolean): () => void;

  /** Receives only the address part of keel://<address>. */
  subscribeDeepLink(handler: (address: string) => void): () => void;

  getSafeAreaInsets(): SafeAreaInsets;
  subscribeSafeAreaInsets(listener: (insets: SafeAreaInsets) => void): () => void;

  /**
   * Best-effort native chrome sync. Called when the effective theme changes and
   * when a fixed dark surface (scanner overlay, full-screen viewer) opens or
   * closes. Optional so existing shells keep compiling; the UI treats a missing
   * member as a no-op and ignores failures. Idempotent.
   */
  setSystemBars?(style: SystemBarStyle): void;

  /**
   * Best-effort home-screen badge sync. `count` is the raw nonnegative integer
   * (0 clears; never capped or formatted). Optional so shells without a badge
   * API keep compiling; the UI treats a missing member as a no-op and ignores
   * failures. Idempotent.
   */
  setAppBadge?(count: number): void;

  /**
   * iOS-only best-effort toggle for the WKWebView left-edge back gesture.
   * Optional so other shells and older iOS builds keep compiling; the UI
   * treats a missing member as unsupported and ignores failures. Starts
   * disabled after each page load; idempotent.
   */
  setEdgeSwipeBackEnabled?(enabled: boolean): Promise<void>;

  /**
   * Best-effort clipboard wipe while the app is in the foreground. Not every
   * platform can honour it; failures are swallowed by the caller.
   */
  clearClipboard?(): Promise<void>;

  /**
   * Reads plain text from the system clipboard. The UI calls this only from an
   * explicit user gesture (the import screen's Paste button); a null return or
   * a rejection is treated as a failed read. Optional so shells can wire it
   * separately.
   */
  readClipboardText?(): Promise<string | null>;

  /**
   * iOS only: presents the system edit menu with a Paste action anchored at
   * the tapped editable field. The field keeps focus, and choosing Paste runs
   * the platform's standard paste into it (the web page receives the normal
   * input event). Optional so other shells and older builds stay no-ops;
   * failures are swallowed by the caller.
   */
  presentPasteMenu?(anchor: PasteMenuAnchor): void;

  /**
   * Saves a PNG image (base64 without the `data:` prefix) to the device photo
   * library. Optional; a missing method means the shell cannot save images
   * and the UI treats the action as failed. Resolves `true` only after the
   * image was stored.
   */
  saveImageToGallery?(pngBase64: string, fileName: string): Promise<boolean>;

  /**
   * Whether this device and build offer camera scanning at all. Desktop and
   * shells that have not wired scanning answer false; callers treat a missing
   * member as false too.
   */
  scanSupported?(): Promise<boolean>;

  /**
   * Starts the camera and its preview. Never rejects: a start that was entered
   * resolves `true` once the session is up; a shell that can fail after the
   * session is up reports exactly one `scanError` with `kind: "start_failed"`
   * instead. iOS has no post-install start failure today; its refusals are the
   * pre-start `false`. The failure has a single channel, so the UI listens for
   * the event and needs no second path.
   *
   * `false` is reserved for a start refused before it began: unsupported
   * device, no camera, permission not granted, or any other precondition. An
   * already-running session is success, not `false`: the idempotent call
   * resolves `true` without starting a second session. A `false` refusal and a
   * `start_failed` event exclude each other — a shell reports one or the other,
   * never both — and the UI maps both to the same couldn't-start card.
   *
   * The UI hides the Scan entry whenever `scanSupported` is false, so this
   * branch is not normally reached from a user tap. The UI nevertheless maps
   * every `false` to the same retryable start-failure card and never branches
   * on the reason.
   */
  scanStart?(): Promise<boolean>;

  /**
   * Stops the camera, resets the torch and removes the preview surface. Before
   * it resolves the shell has silenced the session synchronously, so no further
   * `scanResult` or `scanError` follows; the UI never resets the torch
   * separately, so this must always do it. Idempotent.
   */
  scanStop?(): Promise<void>;

  /**
   * Whether the device has a usable torch. A missing member is treated as
   * `false`, matching how callers read a missing `scanSupported`.
   */
  scanTorchCapable?(): Promise<boolean>;

  /** `false` means the device has no torch or the call failed. */
  scanSetTorch?(on: boolean): Promise<boolean>;

  /**
   * Emits decoded text only; frames never cross this boundary. The UI
   * subscribes before calling `scanStart`, and the shell stops emitting after
   * `scanStop`. A result that arrives before the start or after the stop is
   * dropped by the shell, which keeps only the newest frame — never a queue.
   */
  subscribeScanResult?(
    handler: (payload: ScanResultPayload) => void,
  ): () => void;

  /**
   * `no_frames` means the camera produced no analysis frames at all within 5
   * seconds of a successful start, which is a different failure from "frames
   * arrived but no code decoded". Subscribe before `scanStart`; the shell stops
   * emitting after `scanStop`.
   */
  subscribeScanError?(
    handler: (payload: ScanErrorPayload) => void,
  ): () => void;

  /**
   * Voice output routing (see voiceRoute.ts and
   * docs/design/voice-output-routing.md). A missing member means
   * `supported: false`: speaker-only playback, no route toggle, no proximity.
   * The UI owns the routing state machine and the `<audio>` element; the shell
   * applies routes and proximity screen blanking (and audio focus only where
   * the shell owns it; on Android Chromium is the sole focus holder and the
   * shell emits no `interruption` events), and never touches `<audio>`. All
   * failures fail closed.
   */
  getVoiceRouteCapabilities?(): Promise<VoiceRouteCapabilities>;

  /**
   * Requests a local output route. Resolves `true` when applied (including
   * when an external device is connected: the shell still answers `true` and
   * reports `routeApplied` with `route: "external"` and the `external` kind,
   * never `false`/`routeFailed` for that reason).
   *
   * The Promise is the single failure authority: a real session/route failure
   * resolves `false` (it must not reject; a rejection is treated as `false` by
   * the UI), and the UI rolls back and shows the failure hint once.
   * `routeFailed` is observational/diagnostic only, emitted solely when a
   * `setVoiceRoute` attempt fails, and must not drive a second rollback/toast.
   */
  setVoiceRoute?(input: { route: VoiceRouteChoice }): Promise<boolean>;

  /**
   * Enables or disables proximity sensing. The shell debounces near/far
   * (100–150 ms; Android ignores the first ~500 ms), blanks the screen and
   * blocks touches while near (the UI may draw a fallback overlay), and
   * restores the screen on far, disable or release. The UI enables sensing
   * only for a handset with no external audio during starting/playing
   * (including manual speaker mode).
   */
  proximityEnable?(active: boolean): Promise<void>;

  /**
   * Stops playback output, releases the audio session (and audio focus where
   * the shell holds it), leaves communication mode and disables proximity.
   * Idempotent. It does not unregister external-route observation: while
   * subscribed, external-route events keep arriving (a device plugged in
   * during pause is reported before resume).
   */
  releaseAudio?(): Promise<void>;

  /**
   * Subscribes to route events: `proximity {near}`, `externalRoute {external}`
   * and `routeApplied {route, external}` (always `externalRoute` first, then
   * `routeApplied`: on connect `routeApplied { route: "external", external:
   * kind }`; on disconnect the fallback `routeApplied { route: "earpiece" |
   * "speaker", external: "none" }`; see voiceRoute.ts; the UI resets the
   * manual route to default on external changes), `interruption {phase}`
   * (`began` pauses while keeping progress
   * and never auto-resumes, next resume uses the default earpiece; `ended`
   * only clears the interruption flag; iOS-only today — Android keeps
   * `interruption` in its legacy callback whitelist but emits none because
   * Chromium owns audio focus), `audibility {audible}` (best effort;
   * only speaker output with `audible: false` blocks playback and shows the
   * muted hint; earpiece/headphones/Bluetooth are never blocked),
   * `suspended` (the shell has already released audio; the UI stops and
   * resets with no resume), `routeApplied` and `routeFailed`. Returns an
   * unsubscribe function.
   */
  subscribeVoiceRoute?(
    handler: (event: VoiceRouteEvent) => void,
  ): () => void;

  /**
   * Store purchase surface. Only the iOS shell provides it; Android and
   * desktop leave it absent and the UI hides every purchase entry when
   * missing. Pending-membership summary/context are platform-only additions
   * on PurchaseAdapter; submit context never enters the server request body.
   */
  purchases?: PurchaseAdapter;
}
