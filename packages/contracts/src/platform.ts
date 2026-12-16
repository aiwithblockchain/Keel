import type { NotificationPermission } from "./push.ts";
import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
} from "./permissions.ts";

export type PlatformKind = "ios" | "android" | "macos" | "windows";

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
}
